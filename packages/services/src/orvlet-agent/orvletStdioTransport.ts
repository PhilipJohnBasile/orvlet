import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { StringDecoder } from "node:string_decoder";
import { Emitter } from "@orvlet/rpc";
import type { OrvletProtocolMessage } from "@orvlet/shared";
import { orvletProtocolMessageSchema } from "@orvlet/shared";
import { createServiceLogger } from "#src/logger/serviceLogger.js";
import type {
  OrvletProtocolTransport,
  OrvletProtocolTransportClosedEvent,
} from "./orvletProtocolTransport.js";
import {
  captureProcessGroupSnapshotAsync,
  captureProcessTreeSnapshotAsync,
  createProcessTableLoader,
  terminateProcessTree,
  terminateProcessTreeAndWait,
} from "#src/process/processTreeTerminator.js";
import type { ProcessTreeSnapshot } from "#src/process/processTreeTerminator.js";
import { AgentStderrCollector } from "./agentStderrCollector.js";

interface OrvletStdioTransportOptions {
  onStderrLine?: (line: string) => void;
  ownedProcessGroupId?: number;
}

const STDIO_EOF_EXIT_WAIT_MS = 1_800;
const DISPOSE_STDERR_DRAIN_MS = 3_250;
const E2E_COVERAGE_STDIO_EOF_EXIT_WAIT_MS = 5_000;
const PROCESS_TREE_FORCE_AFTER_MS = 2_000;
const processTreeLogger = createServiceLogger("orvlet-agent-process-tree");

export class OrvletStdioTransport implements OrvletProtocolTransport {
  readonly kind = "stdio" as const;

  private readonly messageEmitter = new Emitter<OrvletProtocolMessage>();
  private readonly closeEmitter = new Emitter<OrvletProtocolTransportClosedEvent>();
  private readonly stderrCollector: AgentStderrCollector;
  private readonly stdoutDecoder = new StringDecoder("utf8");
  private stdoutBuffer = "";
  private stdoutFlushed = false;
  private readersDisposed = false;
  private disposed = false;
  private closed = false;
  private disposeAndWaitPromise: Promise<void> | undefined;
  private cleanupProcessTreeSnapshot: ProcessTreeSnapshot | undefined;
  private cleanupAttemptCount = 0;

  readonly onMessage = this.messageEmitter.event;
  readonly onClose = this.closeEmitter.event;

  constructor(
    private readonly child: ChildProcessWithoutNullStreams,
    private readonly options?: OrvletStdioTransportOptions,
  ) {
    this.stderrCollector = new AgentStderrCollector(child.stderr, options?.onStderrLine);

    // Orvlet Protocol stdio The boundary is recognized LF. Node readline sets U+2028/U+2029
    // As a transition, the model text contains these characters will be legally JSON The string is cut into half a string.
    child.stdout.on("data", this.handleStdoutData);
    child.stdout.once("end", this.handleStdoutEnd);
    child.stdout.once("close", this.handleStdoutEnd);
    child.stdin.on("error", (error) => this.handleStreamError("stdin", error));
    child.stdout.on("error", (error) => this.handleStreamError("stdout", error));
    child.once("exit", (code, signal) => {
      this.fireClose({ code, signal });
      this.disposeReaders();
      void this.waitForStderrDrain();
    });
    child.once("error", (error) => {
      this.fireClose({ reason: error.message });
      this.disposeReaders();
      void this.waitForStderrDrain();
    });
  }

  async send(message: OrvletProtocolMessage): Promise<void> {
    if (this.disposed || this.closed || this.child.killed || !this.child.stdin.writable) {
      throw new Error("Orvlet agent stdio transport is closed");
    }
    const frame = `${JSON.stringify(message)}\n`;
    await new Promise<void>((resolve, reject) => {
      this.child.stdin.write(frame, (error) => {
        if (error) {
          reject(error);
          return;
        }
        resolve();
      });
    });
  }

  dispose(): void {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    this.disposeLocalResources();
    void this.stderrCollector.waitForDrain(DISPOSE_STDERR_DRAIN_MS);
    if (!this.hasChildExited()) {
      // Windows and POSIX down agent wrapper may continue to lift runtime/MCP the child process,
      // only kill The father’s process will leave the future process or short-term lock workspace cwd.
      const ownedProcessGroupId = this.options?.ownedProcessGroupId;
      terminateProcessTree(this.child, ownedProcessGroupId ? { ownedProcessGroupId } : {});
    }
  }

  disposeAndWait(): Promise<void> {
    if (!this.disposeAndWaitPromise) {
      const inFlight = this.disposeAndWaitOnce().finally(() => {
        if (this.disposeAndWaitPromise === inFlight) {
          this.disposeAndWaitPromise = undefined;
        }
      });
      this.disposeAndWaitPromise = inFlight;
    }
    return this.disposeAndWaitPromise;
  }

  waitForStderrDrain(): Promise<void> {
    return this.stderrCollector.waitForDrain();
  }

  private async disposeAndWaitOnce(): Promise<void> {
    if (!this.disposed) {
      this.disposed = true;
      this.disposeLocalResources();
    }
    // stdin EOF Maybe the CLI The root process first goes away, and detached MCP continues to operate.
    // must be issued EOF The former preserved tree members, otherwise the roots are left, the next generation is not able to press after the system is taken over PPID Find it back.
    this.cleanupAttemptCount += 1;
    const cleanupStartedAtMs = Date.now();
    const forceBudgetMs = this.cleanupAttemptCount > 1 ? 0 : PROCESS_TREE_FORCE_AFTER_MS;
    this.cleanupProcessTreeSnapshot ??= await this.captureCleanupSnapshot();
    const processTreeSnapshot = this.cleanupProcessTreeSnapshot;
    if (!this.hasChildExited()) {
      // app-server --stdio The normal exit from the border stdin EOF. Directly killing
      // The process tree, just jumping agent by itself shutdown, It will also give host Fixed and forced to kill the bottom window.
      // Here first request the agreement entrance is naturally ended; short time no response then enter the bottom of the process tree, still guaranteed no remaining sub-process.
      this.requestStdioClose();
      // coverage CLI bundle Uncompressed and complete source map, start/The end is clearly slower than the package.
      // coverage Continue to keep the additional scroll width; the ordinary window cover CLI of 1500ms exit deadline.
      const configuredEofWaitMs =
        process.env.ORVLET_E2E_COVERAGE === "1"
          ? E2E_COVERAGE_STDIO_EOF_EXIT_WAIT_MS
          : STDIO_EOF_EXIT_WAIT_MS;
      await this.waitForChildExit(configuredEofWaitMs);
    }
    // app when closed host We have to wait for the process tree SIGTERM/SIGKILL The run is over;
    // Even the root child has been EOF The output inside the window, also needs to recycle the next generation with a pre-save fast image.
    const terminationResult = await terminateProcessTreeAndWait(this.child, {
      ...(this.options?.ownedProcessGroupId
        ? { ownedProcessGroupId: this.options.ownedProcessGroupId }
        : {}),
      ...(processTreeSnapshot ? { snapshot: processTreeSnapshot } : {}),
      log: processTreeLogger,
      // The previous time cleanup If the report remains, app quit The final test can no longer wait for the complete
      // graceful Window: Direct entrance force, Make sure you fall main to Host withdrawal from the budget.
      forceAfterMs: Math.max(forceBudgetMs - (Date.now() - cleanupStartedAtMs), 0),
    });
    const remainingPids = terminationResult.remainingPids;
    await this.stderrCollector.waitForDrain();
    if (terminationResult.unverifiedProcessGroupId !== undefined) {
      throw new Error(
        `Runtime cleanup could not verify process group ${terminationResult.unverifiedProcessGroupId}.`,
      );
    }
    if (remainingPids.length > 0) {
      // Only write warning Then take cleanup When Success is Getting manager Released immediately ownership,
      // app quit It is not possible to re-work the remains. here the remains are up to failure and keep the fast list for the final re-examination.
      throw new Error(
        `runtime process tree cleanup incomplete; remaining pid=${[...new Set(remainingPids)].join(",")}`,
      );
    }
  }

  private readonly handleStdoutData = (chunk: Buffer | string): void => {
    if (this.closed) {
      return;
    }
    this.stdoutBuffer += typeof chunk === "string" ? chunk : this.stdoutDecoder.write(chunk);
    this.drainStdoutFrames();
  };

  private readonly handleStdoutEnd = (): void => {
    if (this.stdoutFlushed) {
      return;
    }
    this.stdoutFlushed = true;
    this.stdoutBuffer += this.stdoutDecoder.end();
    const trailing = this.stdoutBuffer;
    this.stdoutBuffer = "";
    if (trailing.length > 0 && !this.closed) {
      this.handleStdoutFrame(trailing);
    }
    this.fireClose({ reason: "stdout_closed" });
  };

  private drainStdoutFrames(): void {
    let newlineIndex = this.stdoutBuffer.indexOf("\n");
    while (newlineIndex >= 0) {
      const frame = this.stdoutBuffer.slice(0, newlineIndex);
      this.stdoutBuffer = this.stdoutBuffer.slice(newlineIndex + 1);
      this.handleStdoutFrame(frame);
      if (this.closed) {
        return;
      }
      newlineIndex = this.stdoutBuffer.indexOf("\n");
    }
  }

  private handleStdoutFrame(frame: string): void {
    const line = frame.endsWith("\r") ? frame.slice(0, -1) : frame;
    if (line.trim().length === 0) {
      return;
    }
    try {
      const parsed = orvletProtocolMessageSchema.parse(JSON.parse(line));
      // The protocol is distributed by a previously synchronized system query process table, telemetry/streaming The summit is blocked
      // Host event loop and give subagent Panel No Output. operation time data plane Only to analyze and transfer;
      // The full process tree survey remains strictly dispose cleanup The border.
      this.messageEmitter.fire(parsed);
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      this.fireClose({ reason: `protocol_parse_error: ${reason}` });
    }
  }

  private handleStreamError(stream: "stdin" | "stdout", error: Error): void {
    // The Distance WSL/SSH agent The second back, host It may still be written in unfinished agreement requests.
    // Node of stdin write Return to Meet reject, but the bottom Socket It will further trigger error If there is no long-term monitoring,
    // orvlet-server It will be due to not being processed EPIPE directly collapsing, UI It is only possible to see the remote connection disconnected rather than the protocol request failed.
    // here to take stream error considered as transport It is closed and stops the continuation to failure agent to write.
    this.fireClose({ reason: `${stream}_error: ${error.message}` });
  }

  private fireClose(event: OrvletProtocolTransportClosedEvent): void {
    if (this.closed) {
      return;
    }
    this.closed = true;
    this.closeEmitter.fire(event);
  }

  private disposeReaders(): void {
    if (this.readersDisposed) {
      return;
    }
    this.readersDisposed = true;
    this.child.stdout.off("data", this.handleStdoutData);
    this.child.stdout.off("end", this.handleStdoutEnd);
    this.child.stdout.off("close", this.handleStdoutEnd);
    this.child.stdout.resume();
  }

  private disposeLocalResources(): void {
    this.disposeReaders();
    this.messageEmitter.dispose();
    this.closeEmitter.dispose();
  }

  private requestStdioClose(): void {
    if (this.child.stdin.destroyed || !this.child.stdin.writable) {
      return;
    }
    try {
      this.child.stdin.once("error", () => undefined);
      this.child.stdin.end();
    } catch {
      // agent Maybe it is right disposeAndWait From the time to the time, stdin Half closed EOF The failure request;
      // Failure should not interrupt the subsequent process, otherwise the closed path may remain runtime The remains.
    }
  }

  private waitForChildExit(timeoutMs: number): Promise<void> {
    if (this.hasChildExited()) {
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const settle = () => {
        if (settled) {
          return;
        }
        settled = true;
        if (timer) {
          clearTimeout(timer);
          timer = undefined;
        }
        this.child.off?.("exit", settle);
        resolve();
      };
      this.child.once("exit", settle);
      timer = setTimeout(settle, timeoutMs);
      timer.unref?.();
    });
  }

  private hasChildExited(): boolean {
    return this.child.exitCode !== null || this.child.signalCode !== null;
  }

  private async captureCleanupSnapshot(): Promise<ProcessTreeSnapshot | undefined> {
    // The live tree and the owned group are looked up in one process table.
    const loadTable = createProcessTableLoader({ log: processTreeLogger });
    const liveTree = this.hasChildExited()
      ? undefined
      : await captureProcessTreeSnapshotAsync(this.child, { log: processTreeLogger }, loadTable);
    if (liveTree) {
      return liveTree;
    }
    const processGroupId = this.options?.ownedProcessGroupId;
    return processGroupId
      ? await captureProcessGroupSnapshotAsync(processGroupId, {}, loadTable)
      : undefined;
  }
}
