// One pseudo-terminal session: output buffering, waits, log file and stop (specs/interactive-terminals.md).

import { appendFile, mkdir } from "node:fs/promises";
import { dirname } from "node:path";
import type {
  InteractiveTerminalOutput,
  InteractiveTerminalStatus,
  InteractiveTerminalWait,
} from "@orvlet/contracts";
import type { PtyProcess } from "./node-pty-loader.js";
import { TerminalTextCleaner } from "./terminal-text.js";

export const TERMINAL_UNREAD_BUFFER_BYTES = 1024 * 1024;
export const TERMINAL_RESULT_MAX_BYTES = 16 * 1024;
export const TERMINAL_LOG_MAX_BYTES = 8 * 1024 * 1024;
export const TERMINAL_QUIET_MS = 400;
export const TERMINAL_TAIL_BYTES = 4 * 1024;
const MATCH_WINDOW_CHARS = 64 * 1024;

export interface TerminalSessionLimits {
  unreadBufferBytes: number;
  resultMaxBytes: number;
  logMaxBytes: number;
  quietMs: number;
}

export const DEFAULT_TERMINAL_SESSION_LIMITS: TerminalSessionLimits = {
  unreadBufferBytes: TERMINAL_UNREAD_BUFFER_BYTES,
  resultMaxBytes: TERMINAL_RESULT_MAX_BYTES,
  logMaxBytes: TERMINAL_LOG_MAX_BYTES,
  quietMs: TERMINAL_QUIET_MS,
};

export interface TerminalExit {
  status: Exclude<InteractiveTerminalStatus, "running">;
  exitCode?: number;
  signal?: string;
  completedAt: Date;
}

interface Waiter {
  pattern?: RegExp;
  settle: () => void;
  onData: () => void;
}

export interface InteractiveTerminalSessionOptions {
  terminalId: string;
  sessionId: string;
  command: string;
  pty: PtyProcess;
  startedAt: Date;
  outputPath?: string;
  limits?: Partial<TerminalSessionLimits>;
  onExit: (exit: TerminalExit, reportedToCaller: boolean) => void;
  onActivity?: () => void;
}

/**
 * Owns the unread output of one PTY and the waits of tool calls. Stopping the process group is the
 * adapter's job (it knows the watcher); this class only reports the exit.
 */
export class InteractiveTerminalSession {
  readonly terminalId: string;
  readonly sessionId: string;
  readonly command: string;
  readonly startedAt: Date;
  readonly outputPath?: string;
  readonly pid: number;

  private readonly pty: PtyProcess;
  private readonly limits: TerminalSessionLimits;
  private readonly cleaner = new TerminalTextCleaner();
  private readonly waiters = new Set<Waiter>();
  private unread = "";
  private unreadBytes = 0;
  private droppedBytes = 0;
  private totalBytes = 0;
  private tail = "";
  private logBytes = 0;
  private logClosed = false;
  private logQueue: Promise<void> = Promise.resolve();
  private lastOutputAt = 0;
  private exitState?: TerminalExit;
  private stopRequested = false;
  private readonly onExitCallback: InteractiveTerminalSessionOptions["onExit"];
  private readonly onActivity?: () => void;

  constructor(options: InteractiveTerminalSessionOptions) {
    this.terminalId = options.terminalId;
    this.sessionId = options.sessionId;
    this.command = options.command;
    this.startedAt = options.startedAt;
    this.outputPath = options.outputPath;
    this.pty = options.pty;
    this.pid = options.pty.pid;
    this.limits = { ...DEFAULT_TERMINAL_SESSION_LIMITS, ...options.limits };
    this.onExitCallback = options.onExit;
    this.onActivity = options.onActivity;
    if (this.outputPath) {
      const path = this.outputPath;
      this.logQueue = mkdir(dirname(path), { recursive: true }).then(
        () => appendFile(path, ""),
        () => {
          this.logClosed = true;
        },
      );
    }
    options.pty.onData((data) => this.handleData(data));
    options.pty.onExit((event) => this.handleExit(event.exitCode, event.signal));
  }

  get running(): boolean {
    return this.exitState === undefined;
  }

  get exit(): TerminalExit | undefined {
    return this.exitState;
  }

  get outputBytes(): number {
    return this.totalBytes;
  }

  get outputTail(): string {
    return this.tail;
  }

  /** The stop the adapter started; the exit is then reported as "stopped". */
  markStopRequested(): void {
    this.stopRequested = true;
  }

  write(data: string): void {
    if (!this.running) throw new Error(`Terminal ${this.terminalId} has already exited.`);
    this.onActivity?.();
    this.pty.write(data);
  }

  /** Resolves with the unread output once the wait condition holds. */
  async waitAndTake(wait: InteractiveTerminalWait): Promise<InteractiveTerminalOutput> {
    this.onActivity?.();
    const pattern = wait.waitFor === undefined ? undefined : new RegExp(wait.waitFor, "u");
    let matched = pattern ? pattern.test(this.matchWindow()) : undefined;
    let timedOut = false;
    if (this.running && !matched && !wait.signal?.aborted) {
      const outcome = await this.waitFor(pattern, wait);
      timedOut = outcome === "timeout";
      if (pattern) matched = outcome === "matched" || pattern.test(this.matchWindow());
    }
    // A result that carries the exit tells the caller; the adapter then skips the notification.
    return this.take({ matched, timedOut: timedOut && this.running });
  }

  /** Resolves when the program exited or after `timeoutMs`; counts as a caller seeing the exit. */
  waitForExit(timeoutMs: number): Promise<boolean> {
    if (!this.running) return Promise.resolve(true);
    return new Promise((resolve) => {
      const waiter: Waiter = {
        settle: () => {
          clearTimeout(timer);
          this.waiters.delete(waiter);
          resolve(true);
        },
        onData: () => undefined,
      };
      const timer = setTimeout(() => {
        this.waiters.delete(waiter);
        resolve(false);
      }, timeoutMs);
      this.waiters.add(waiter);
    });
  }

  /** Output left unread plus the exit status, without waiting. */
  takeNow(): InteractiveTerminalOutput {
    return this.take({ timedOut: false });
  }

  /** Log writes still pending; tests and shutdown await it. */
  flushLog(): Promise<void> {
    return this.logQueue;
  }

  private take(input: { matched?: boolean; timedOut: boolean }): InteractiveTerminalOutput {
    const text = this.unread;
    const textBytes = this.unreadBytes;
    const dropped = this.droppedBytes;
    this.unread = "";
    this.unreadBytes = 0;
    this.droppedBytes = 0;
    const capped = tailByBytes(text, this.limits.resultMaxBytes);
    const exit = this.exitState;
    return {
      terminalId: this.terminalId,
      status: exit ? exit.status : "running",
      output: capped,
      omittedBytes: textBytes - Buffer.byteLength(capped, "utf8"),
      droppedBytes: dropped,
      ...(input.matched === undefined ? {} : { matched: input.matched }),
      timedOut: input.timedOut,
      ...(exit?.exitCode === undefined ? {} : { exitCode: exit.exitCode }),
      ...(exit?.signal === undefined ? {} : { signal: exit.signal }),
      pid: this.pid,
      ...(this.outputPath ? { outputPath: this.outputPath } : {}),
      startedAt: this.startedAt,
      command: this.command,
    };
  }

  private matchWindow(): string {
    return this.unread.length > MATCH_WINDOW_CHARS ? this.unread.slice(-MATCH_WINDOW_CHARS) : this.unread;
  }

  private waitFor(
    pattern: RegExp | undefined,
    wait: InteractiveTerminalWait,
  ): Promise<"matched" | "quiet" | "timeout" | "exited" | "aborted"> {
    return new Promise((resolve) => {
      let quietTimer: NodeJS.Timeout | undefined;
      let settled = false;
      const finish = (outcome: "matched" | "quiet" | "timeout" | "exited" | "aborted") => {
        if (settled) return;
        settled = true;
        clearTimeout(timeoutTimer);
        if (quietTimer) clearTimeout(quietTimer);
        wait.signal?.removeEventListener("abort", onAbort);
        this.waiters.delete(waiter);
        resolve(outcome);
      };
      const armQuiet = () => {
        if (pattern || this.unread.length === 0) return;
        if (quietTimer) clearTimeout(quietTimer);
        const sinceOutput = Date.now() - this.lastOutputAt;
        quietTimer = setTimeout(() => finish("quiet"), Math.max(0, this.limits.quietMs - sinceOutput));
      };
      const onAbort = () => finish("aborted");
      const waiter: Waiter = {
        pattern,
        settle: () => finish("exited"),
        onData: () => {
          if (pattern) {
            if (pattern.test(this.matchWindow())) finish("matched");
            return;
          }
          armQuiet();
        },
      };
      const timeoutTimer = setTimeout(() => finish("timeout"), Math.max(0, wait.timeoutMs));
      wait.signal?.addEventListener("abort", onAbort, { once: true });
      this.waiters.add(waiter);
      armQuiet();
    });
  }

  private handleData(data: string): void {
    this.appendText(this.cleaner.push(data));
  }

  private appendText(text: string): void {
    if (text.length === 0) return;
    const bytes = Buffer.byteLength(text, "utf8");
    this.totalBytes += bytes;
    this.lastOutputAt = Date.now();
    this.unread += text;
    this.unreadBytes += bytes;
    if (this.unreadBytes > this.limits.unreadBufferBytes) {
      const kept = tailByBytes(this.unread, this.limits.unreadBufferBytes);
      const keptBytes = Buffer.byteLength(kept, "utf8");
      this.droppedBytes += this.unreadBytes - keptBytes;
      this.unread = kept;
      this.unreadBytes = keptBytes;
    }
    this.tail = tailByBytes(this.tail + text, TERMINAL_TAIL_BYTES);
    this.appendLog(text, bytes);
    for (const waiter of [...this.waiters]) waiter.onData();
  }

  private appendLog(text: string, bytes: number): void {
    const path = this.outputPath;
    if (!path || this.logClosed) return;
    const room = this.limits.logMaxBytes - this.logBytes;
    let chunk = text;
    if (bytes > room) {
      chunk = `${headByBytes(text, Math.max(0, room))}\n[Log stopped at ${this.limits.logMaxBytes} bytes; later output is not saved.]\n`;
      this.logClosed = true;
    }
    this.logBytes += Math.min(bytes, Math.max(0, room));
    this.logQueue = this.logQueue.then(
      () => appendFile(path, chunk),
      () => undefined,
    ).catch(() => {
      this.logClosed = true;
    });
  }

  private handleExit(exitCode: number, signal: number | undefined): void {
    if (this.exitState) return;
    this.appendText(this.cleaner.flush());
    const signalName = signal ? signalNameOf(signal) : undefined;
    this.exitState = {
      status: this.stopRequested ? "stopped" : "exited",
      ...(Number.isInteger(exitCode) && !(this.stopRequested && signalName) ? { exitCode } : {}),
      ...(signalName ? { signal: signalName } : {}),
      completedAt: new Date(),
    };
    // Callers that are waiting see the exit in their result, so the exit counts as reported.
    const reported = this.waiters.size > 0;
    for (const waiter of [...this.waiters]) waiter.settle();
    this.onExitCallback(this.exitState, reported);
  }
}

export function tailByBytes(text: string, maxBytes: number): string {
  if (Buffer.byteLength(text, "utf8") <= maxBytes) return text;
  const buffer = Buffer.from(text, "utf8");
  let start = buffer.length - maxBytes;
  // Do not start inside a UTF-8 sequence.
  while (start < buffer.length && (buffer[start]! & 0xc0) === 0x80) start += 1;
  return buffer.subarray(start).toString("utf8");
}

function headByBytes(text: string, maxBytes: number): string {
  if (Buffer.byteLength(text, "utf8") <= maxBytes) return text;
  const buffer = Buffer.from(text, "utf8");
  let end = maxBytes;
  while (end > 0 && (buffer[end]! & 0xc0) === 0x80) end -= 1;
  return buffer.subarray(0, end).toString("utf8");
}

const SIGNAL_NAMES: Record<number, string> = {
  1: "SIGHUP",
  2: "SIGINT",
  3: "SIGQUIT",
  6: "SIGABRT",
  9: "SIGKILL",
  13: "SIGPIPE",
  15: "SIGTERM",
};

function signalNameOf(signal: number): string {
  return SIGNAL_NAMES[signal] ?? `signal ${signal}`;
}
