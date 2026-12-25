// One DAP conversation (a root or child session): state, output ring and the start handshake
// (specs/debugging.md "Client protocol").

import type { Socket } from "node:net";
import type { DebugSessionState, DebugSessionSummary, DebugStopLocation } from "@orvlet/contracts";
import type { DapAdapterSpec } from "./adapters.js";
import { DapRequestError, type DapConnection } from "./connection.js";
import type { AdapterProcess } from "./transport.js";

export const OUTPUT_RING_BYTES = 64 * 1024;
const TEARDOWN_REQUEST_MS = 1_500;
const LATE_INITIALIZED_MS = 2_000;

export interface DapSessionInit {
  id: string;
  adapter: DapAdapterSpec;
  startKind: "launch" | "attach";
  connection: DapConnection;
  parent?: DapSession;
  process?: AdapterProcess;
  socket?: Socket;
  /** Loopback port of a TCP adapter; child sessions connect to it. */
  port?: number;
  program?: string;
}

/** Listener for facts the manager tracks across the tree. */
export type DapSessionSignal = (session: DapSession, kind: "stopped" | "ended") => void;

export class DapSession {
  readonly id: string;
  readonly adapter: DapAdapterSpec;
  readonly startKind: "launch" | "attach";
  readonly connection: DapConnection;
  readonly parent: DapSession | undefined;
  readonly process: AdapterProcess | undefined;
  readonly socket: Socket | undefined;
  readonly port: number | undefined;
  readonly program: string | undefined;
  readonly children: DapSession[] = [];
  capabilities: Record<string, unknown> = {};
  state: DebugSessionState = "starting";
  stop: DebugStopLocation | undefined;
  exitCode: number | undefined;
  endMessage: string | undefined;
  private initializedSeen = false;
  private readonly initializedWaiters = new Set<() => void>();
  private outputText = "";
  private outputTotal = 0;
  private outputReadAt = 0;
  private closing = false;
  /** The connection dropped while the session was live (a crash, not a normal end). */
  private droppedWhileLive = false;

  constructor(init: DapSessionInit, signal: DapSessionSignal) {
    this.id = init.id;
    this.adapter = init.adapter;
    this.startKind = init.startKind;
    this.connection = init.connection;
    this.parent = init.parent;
    this.process = init.process;
    this.socket = init.socket;
    this.port = init.port;
    this.program = init.program;
    const connection = init.connection;
    connection.onEvent("initialized", () => {
      this.initializedSeen = true;
      for (const waiter of this.initializedWaiters) waiter();
    });
    connection.onEvent("stopped", (body) => {
      this.state = "stopped";
      this.stop = {
        reason: typeof body.reason === "string" ? body.reason : "paused",
        ...(typeof body.description === "string" ? { description: body.description } : {}),
        ...(typeof body.threadId === "number" ? { threadId: body.threadId } : {}),
      };
      signal(this, "stopped");
    });
    connection.onEvent("continued", () => {
      if (this.state === "terminated") return;
      this.state = "running";
      this.stop = undefined;
    });
    connection.onEvent("exited", (body) => {
      if (typeof body.exitCode === "number") this.exitCode = body.exitCode;
    });
    connection.onEvent("terminated", () => this.markEnded(signal));
    connection.onEvent("output", (body) => {
      if (body.category === "telemetry" || typeof body.output !== "string") return;
      this.appendOutput(body.output);
    });
    connection.onClose((error) => {
      if (!this.closing && this.state !== "terminated") {
        this.droppedWhileLive = true;
        this.endMessage = this.process && !this.process.running ? `The debug adapter ${this.process.describeExit()}` : error.message;
      }
      this.markEnded(signal);
    });
    this.process?.onExit(() => {
      // stdout often closes before the exit status is known; the exit status is the better reason.
      if (this.droppedWhileLive || (!this.closing && this.state !== "terminated")) this.endMessage = `The debug adapter ${this.process!.describeExit()}`;
      this.connection.close(new Error(this.endMessage ?? "The debug adapter exited"));
    });
  }

  get live(): boolean {
    return this.state !== "terminated";
  }

  /** Current length of the output stream; used to capture output of one action. */
  get outputMark(): number {
    return this.outputTotal;
  }

  outputSince(mark: number, maxBytes: number): string {
    const startOfRing = this.outputTotal - this.outputText.length;
    const text = this.outputText.slice(Math.max(0, mark - startOfRing));
    return text.length > maxBytes ? `…${text.slice(-maxBytes)}` : text;
  }

  /** Output since the previous call of this method. */
  readNewOutput(): { text: string; dropped: boolean } {
    const startOfRing = this.outputTotal - this.outputText.length;
    const dropped = this.outputReadAt < startOfRing;
    const text = this.outputText.slice(Math.max(0, this.outputReadAt - startOfRing));
    this.outputReadAt = this.outputTotal;
    return { text, dropped };
  }

  request(command: string, args: unknown, deadline: number, signal?: AbortSignal): Promise<Record<string, unknown>> {
    return this.connection.request(command, args, { timeoutMs: deadline - Date.now(), ...(signal ? { signal } : {}) });
  }

  summary(): DebugSessionSummary {
    return {
      id: this.id,
      adapter: this.adapter.name,
      ...(this.parent ? { parentId: this.parent.id } : {}),
      childIds: this.children.map((child) => child.id),
      state: this.state,
      request: this.startKind,
      ...(this.program ? { program: this.program } : {}),
      ...(this.stop && this.state === "stopped" ? { stop: { ...this.stop } } : {}),
      ...(this.exitCode === undefined ? {} : { exitCode: this.exitCode }),
      ...(this.endMessage ? { endMessage: this.endMessage } : {}),
    };
  }

  /**
   * initialize → launch/attach (not awaited) → initialized → breakpoints → configurationDone →
   * launch/attach response. Many adapters answer launch only after configurationDone.
   */
  async start(
    args: Record<string, unknown>,
    applyBreakpoints: (session: DapSession, deadline: number, signal?: AbortSignal) => Promise<void>,
    deadline: number,
    signal?: AbortSignal,
  ): Promise<void> {
    this.capabilities = await this.request("initialize", initializeArguments(this.adapter.name), deadline, signal);
    this.connection.supportsCancel = this.capabilities.supportsCancelRequest === true;
    const started = this.request(this.startKind, args, deadline, signal);
    started.catch(() => undefined);
    const initialized = this.waitForInitialized(deadline, signal);
    initialized.catch(() => undefined);
    const outcome = await Promise.race([
      initialized.then(() => "initialized" as const),
      started.then(() => "answered" as const),
    ]);
    if (outcome === "answered" && !this.initializedSeen) {
      // Some adapters answer launch first and send `initialized` right after.
      await this.waitForInitialized(Math.min(deadline, Date.now() + LATE_INITIALIZED_MS), signal).catch(() => undefined);
    }
    if (this.initializedSeen) {
      await applyBreakpoints(this, deadline, signal);
      if (this.capabilities.supportsConfigurationDoneRequest === true) {
        await this.request("configurationDone", {}, deadline, signal);
      }
    }
    await started;
    if (this.state === "starting") this.state = "running";
  }

  /** Ends the adapter side: terminate/disconnect, close the transport, kill the process group. */
  async close(): Promise<void> {
    if (this.closing) return;
    this.closing = true;
    if (!this.connection.closed) {
      const deadline = Date.now() + TEARDOWN_REQUEST_MS;
      const terminateDebuggee = this.startKind === "launch";
      if (terminateDebuggee && this.capabilities.supportsTerminateRequest === true && this.state !== "terminated") {
        await this.request("terminate", {}, deadline).catch(() => undefined);
      }
      await this.request("disconnect", { terminateDebuggee }, Date.now() + TEARDOWN_REQUEST_MS).catch(() => undefined);
      this.connection.close(new Error("The debug session was terminated"));
    }
    this.socket?.destroy();
    await this.process?.kill();
    this.state = "terminated";
  }

  /** Waits (bounded) for the adapter process to exit so its exit status is known. */
  async settle(timeoutMs: number): Promise<void> {
    await this.process?.waitForExit(timeoutMs);
  }

  killNow(): void {
    this.closing = true;
    this.socket?.destroy();
    this.process?.killNow();
  }

  private markEnded(signal: DapSessionSignal): void {
    if (this.state === "terminated") return;
    this.state = "terminated";
    this.stop = undefined;
    signal(this, "ended");
  }

  private appendOutput(text: string): void {
    this.outputTotal += text.length;
    this.outputText += text;
    if (this.outputText.length > OUTPUT_RING_BYTES) this.outputText = this.outputText.slice(-OUTPUT_RING_BYTES);
  }

  private waitForInitialized(deadline: number, signal?: AbortSignal): Promise<void> {
    return new Promise((resolve, reject) => {
      if (this.initializedSeen) {
        resolve();
        return;
      }
      const finish = (error?: Error) => {
        clearTimeout(timer);
        this.initializedWaiters.delete(onInitialized);
        signal?.removeEventListener("abort", onAbort);
        if (error) reject(error);
        else resolve();
      };
      const onInitialized = () => finish();
      const onAbort = () => finish(new DapRequestError("launch", "Starting the debug session was cancelled"));
      const timer = setTimeout(
        () => finish(new DapRequestError("launch", "The debug adapter did not finish initializing in time")),
        Math.max(0, deadline - Date.now()),
      );
      timer.unref?.();
      this.initializedWaiters.add(onInitialized);
      signal?.addEventListener("abort", onAbort, { once: true });
      this.connection.onClose((error) => finish(error));
    });
  }
}

function initializeArguments(adapterId: string): Record<string, unknown> {
  return {
    clientID: "orvlet",
    clientName: "Orvlet",
    adapterID: adapterId,
    locale: "en-US",
    linesStartAt1: true,
    columnsStartAt1: true,
    pathFormat: "path",
    supportsVariableType: true,
    supportsVariablePaging: false,
    supportsRunInTerminalRequest: false,
    supportsStartDebuggingRequest: true,
    supportsProgressReporting: false,
    supportsInvalidatedEvent: false,
    supportsMemoryReferences: false,
  };
}
