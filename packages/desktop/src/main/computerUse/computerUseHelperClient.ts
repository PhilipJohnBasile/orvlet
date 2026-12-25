import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { COMPUTER_USE_HELPER_PROTOCOL_VERSION } from "@orvlet/shared";

/**
 * Owns the native Computer Use helper process and speaks its line protocol (specs/computer-use.md).
 *
 * The helper is started lazily by the first request and handles requests strictly in order. A
 * request that times out, is cancelled or is stopped by the user terminates the helper: its
 * input queue can no longer be trusted, and the next request starts a fresh one.
 */

export class ComputerUseHelperError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "ComputerUseHelperError";
  }
}

export interface ComputerUseHelperClient {
  /** Diagnostic-only owner label, assigned before the first request. */
  setDiagnosticRole?(role: "agent" | "preview" | "ocr"): void;
  request(method: string, params: Record<string, unknown>, options?: { timeoutMs?: number }): Promise<unknown>;
  /** Kills the helper now; pending requests fail with `code`. Idempotent. */
  terminate(code?: string, message?: string): Promise<void>;
  /** Refuses busy work; idle closure waits for natural exit and both readers reaching EOF. */
  closeIdle(): Promise<"closed" | "busy" | "absent">;
  isRunning(): boolean;
}

export interface ComputerUseHelperClientOptions {
  executablePath: string;
  logger: { info(message: string): void; warn(message: string): void };
  startTimeoutMs?: number;
  defaultTimeoutMs?: number;
  forceKillDelayMs?: number;
  /** Test seam. */
  spawnProcess?: (path: string) => ChildProcessWithoutNullStreams;
}

interface PendingRequest {
  id: number;
  resolve(value: unknown): void;
  reject(error: Error): void;
  timer: ReturnType<typeof setTimeout>;
}

interface RunningHelper {
  diagnosticOrdinal: number;
  child: ChildProcessWithoutNullStreams;
  ready: Promise<void>;
  exited: Promise<void>;
  pending: Map<number, PendingRequest>;
  closed: Promise<void>;
  admittedRequests: number;
  /** Requests are written only after the previous one answered (the helper is serial anyway). */
  queue: Promise<unknown>;
  terminateCode?: { code: string; message: string };
}

/** Largest stdout line accepted; the helper itself caps a response at 32 MiB. */
const MAX_LINE_BYTES = 34 * 1024 * 1024;

let nextDiagnosticOrdinal = 1;

export function createComputerUseHelperClient(options: ComputerUseHelperClientOptions): ComputerUseHelperClient {
  let running: RunningHelper | null = null;
  let nextId = 1;
  let diagnosticRole: "unassigned" | "agent" | "preview" | "ocr" = "unassigned";
  const diagnostic = (helper: RunningHelper, request: number, detail: string): void => {
    try {
      options.logger.info(`[computer-use] helper-correlation role=${diagnosticRole} instance=${helper.diagnosticOrdinal} request=${request} ${detail} monotonicMs=${Math.trunc(performance.now())}`);
    } catch {
      // Diagnostics must not affect request admission or public replies.
    }
  };
  let closing = false;
  let idleClose: Promise<"closed"> | undefined;

  const start = (): RunningHelper => {
    const child = options.spawnProcess
      ? options.spawnProcess(options.executablePath)
      : spawn(options.executablePath, [], { stdio: ["pipe", "pipe", "pipe"] });
    const pending = new Map<number, PendingRequest>();
    let readyResolve: () => void = () => {};
    let readyReject: (error: Error) => void = () => {};
    const ready = new Promise<void>((resolve, reject) => {
      readyResolve = resolve;
      readyReject = reject;
    });
    // A failed start must not surface as an unhandled rejection when nobody awaits it yet.
    ready.catch(() => undefined);
    const helper: RunningHelper = {
      child,
      diagnosticOrdinal: nextDiagnosticOrdinal++,
      ready,
      exited: new Promise<void>((resolve) => {
        const finish = (): void => resolve();
        child.once("exit", finish);
        child.once("error", finish);
      }),
      pending,
      closed: new Promise<void>((resolve) => child.once("close", () => resolve())),
      admittedRequests: 0,
      queue: Promise.resolve(),
    };

    const startTimer = setTimeout(() => {
      readyReject(new ComputerUseHelperError("helper_unavailable", "The Computer Use helper did not start in time."));
      void terminateHelper(helper, "helper_unavailable", "The Computer Use helper did not start in time.");
    }, options.startTimeoutMs ?? 5_000);

    let buffered: Buffer[] = [];
    let bufferedBytes = 0;
    const handleLine = (line: string): void => {
      if (!line.trim()) return;
      let message: unknown;
      try {
        message = JSON.parse(line);
      } catch {
        options.logger.warn("[computer-use] helper wrote a line that is not JSON");
        return;
      }
      if (!message || typeof message !== "object") return;
      const record = message as Record<string, unknown>;
      if (record.type === "ready") {
        clearTimeout(startTimer);
        if (record.protocolVersion !== COMPUTER_USE_HELPER_PROTOCOL_VERSION) {
          const text = `The Computer Use helper speaks protocol ${String(record.protocolVersion)}, expected ${COMPUTER_USE_HELPER_PROTOCOL_VERSION}.`;
          readyReject(new ComputerUseHelperError("helper_unavailable", text));
          void terminateHelper(helper, "helper_unavailable", text);
          return;
        }
        options.logger.info(`[computer-use] helper ${String(record.helperVersion)} ready (macOS ${String(record.osVersion)})`);
        readyResolve();
        return;
      }
      if (record.type !== "response" || typeof record.id !== "number") return;
      const request = pending.get(record.id);
      if (!request) return; // Late reply after a timeout: ignored.
      pending.delete(record.id);
      clearTimeout(request.timer);
      if (record.ok === true) {
        request.resolve(record.result);
      } else {
        const error = (record.error ?? {}) as { code?: unknown; message?: unknown };
        request.reject(
          new ComputerUseHelperError(
            typeof error.code === "string" ? error.code : "internal",
            typeof error.message === "string" ? error.message : "The Computer Use helper reported an error.",
          ),
        );
      }
    };

    child.stdout.on("data", (chunk: Buffer) => {
      let start = 0;
      for (let index = chunk.indexOf(10); index !== -1; index = chunk.indexOf(10, start)) {
        buffered.push(chunk.subarray(start, index));
        const line = Buffer.concat(buffered).toString("utf8");
        buffered = [];
        bufferedBytes = 0;
        start = index + 1;
        handleLine(line);
      }
      if (start < chunk.length) {
        buffered.push(chunk.subarray(start));
        bufferedBytes += chunk.length - start;
        if (bufferedBytes > MAX_LINE_BYTES) {
          buffered = [];
          bufferedBytes = 0;
          void terminateHelper(helper, "response_too_large", "The Computer Use helper sent an oversized response.");
        }
      }
    });
    let phaseTail = "";
    let discardPhaseLine = false;
    child.stderr.on("data", (chunk: Buffer) => {
      // Only complete, strictly bounded native phase lines enter the correlation record.
      for (const character of chunk.toString("utf8")) {
        if (character === "\n") {
          if (!discardPhaseLine) {
            const match = /^\[computer-use\] phase request=(\d{1,15}) stage=(request|window|content|image|jpeg|tree) boundary=(begin|end) elapsedMs=(\d{1,15})$/u.exec(phaseTail);
            if (match) diagnostic(helper, Number(match[1]), `stage=${match[2]} boundary=${match[3]} elapsedMs=${match[4]}`);
          }
          phaseTail = "";
          discardPhaseLine = false;
        } else if (!discardPhaseLine) {
          if (phaseTail.length < 256) phaseTail += character;
          else { phaseTail = ""; discardPhaseLine = true; }
        }
      }
      const text = chunk.toString("utf8").trim();
      if (text) options.logger.warn(text.startsWith("[computer-use]") ? text : `[computer-use] ${text}`);
    });
    child.stdin.on("error", () => undefined);
    void helper.exited.then(() => {
      clearTimeout(startTimer);
      const reason = helper.terminateCode ?? {
        code: "helper_unavailable",
        message: "The Computer Use helper exited unexpectedly.",
      };
      readyReject(new ComputerUseHelperError(reason.code, reason.message));
      for (const request of pending.values()) {
        clearTimeout(request.timer);
        request.reject(new ComputerUseHelperError(reason.code, reason.message));
      }
      pending.clear();
      if (running === helper) running = null;
    });
    return helper;
  };

  const terminateHelper = async (helper: RunningHelper, code: string, message: string): Promise<void> => {
    helper.terminateCode ??= { code, message };
    // New requests start a fresh helper at once instead of queueing behind the dying one.
    if (running === helper) running = null;
    if (helper.child.exitCode !== null || helper.child.signalCode !== null) {
      await helper.exited;
      return;
    }
    // Input may be mid-flight: stop it at once rather than asking politely.
    helper.child.kill("SIGKILL");
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      helper.exited,
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, options.forceKillDelayMs ?? 2_000);
      }),
    ]);
    clearTimeout(timer);
  };

  const send = (helper: RunningHelper, method: string, params: Record<string, unknown>, timeoutMs: number): Promise<unknown> =>
    new Promise<unknown>((resolve, reject) => {
      // A request queued behind one that ended the helper (crash, timeout, stop) must not be
      // written to the dead process and wait out its own timeout.
      if (helper.terminateCode || helper.child.exitCode !== null || helper.child.signalCode !== null) {
        const reason = helper.terminateCode ?? {
          code: "helper_unavailable",
          message: "The Computer Use helper exited unexpectedly.",
        };
        reject(new ComputerUseHelperError(reason.code, reason.message));
        return;
      }
      const id = nextId++;
      const timer = setTimeout(() => {
        diagnostic(helper, id, "event=timeout");
        helper.pending.delete(id);
        diagnostic(helper, id, "event=settled");
        reject(new ComputerUseHelperError("timeout", `Computer Use ${method} timed out.`));
        void terminateHelper(helper, "timeout", `Computer Use ${method} timed out.`);
      }, timeoutMs);
      helper.pending.set(id, {
        id,
        resolve(value) { diagnostic(helper, id, "event=settled"); resolve(value); },
        reject(error) { diagnostic(helper, id, "event=settled"); reject(error); },
        timer,
      });
      diagnostic(helper, id, "event=dispatch");
      helper.child.stdin.write(`${JSON.stringify({ id, method, params })}\n`);
    });

  return {
    setDiagnosticRole(role) {
      if (!running && diagnosticRole === "unassigned") diagnosticRole = role;
    },
    async request(method, params, requestOptions) {
      if (closing) throw new ComputerUseHelperError("helper_unavailable", "The Computer Use helper is closing.");
      const helper = running ?? (running = start());
      helper.admittedRequests += 1;
      try {
        await helper.ready;
        const timeoutMs = requestOptions?.timeoutMs ?? options.defaultTimeoutMs ?? 15_000;
        const result = helper.queue.then(
          () => send(helper, method, params, timeoutMs),
          () => send(helper, method, params, timeoutMs),
        );
        helper.queue = result.catch(() => undefined);
        return await result;
      } finally {
        helper.admittedRequests -= 1;
      }
    },
    async closeIdle() {
      if (idleClose) return await idleClose;
      const helper = running;
      if (!helper) {
        closing = true;
        return "absent";
      }
      // Admission includes callers still waiting for ready and work queued behind a response.
      if (helper.admittedRequests !== 0 || helper.pending.size !== 0) return "busy";
      closing = true;
      idleClose = (async () => {
        helper.terminateCode ??= { code: "helper_unavailable", message: "Orvlet is quitting." };
        helper.child.stdin.end();
        await helper.closed;
        if (helper.child.exitCode !== 0 || helper.child.signalCode !== null ||
            !helper.child.stdout.readableEnded || !helper.child.stderr.readableEnded) {
          throw new ComputerUseHelperError("helper_unavailable", "The Computer Use helper did not close naturally with both readers at EOF.");
        }
        return "closed" as const;
      })();
      return await idleClose;
    },
    async terminate(code = "stopped_by_user", message = "The user stopped Computer Use.") {
      const helper = running;
      if (!helper) return;
      await terminateHelper(helper, code, message);
    },
    isRunning: () => running !== null,
  };
}
