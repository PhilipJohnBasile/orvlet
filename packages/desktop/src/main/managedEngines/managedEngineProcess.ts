/**
 * Child processes of managed engine installs (specs/managed-engine-installs-row-1631.md): each
 * install step and the engine server run without a shell, in their own process group behind the
 * parent-death watchdog (specs/process-lifecycle.md), with output kept only as a bounded tail.
 */
import { spawn, type ChildProcess, type SpawnOptions } from "node:child_process";
import {
  attachParentDeathWatchdog,
  withParentDeathWatchdogStdio,
  wrapWithParentDeathWatchdog,
} from "@orvlet/shared/parent-death-watchdog";
import { redactManagedEngineLine } from "@orvlet/shared/managed-engine-installs";

const LOG_LINE_MAX_CHARS = 500;
const PARTIAL_LINE_MAX_CHARS = 64 * 1024;

export type SpawnProcess = typeof spawn;

/** A bounded, redacted tail of a process's output lines. */
export class OutputTail {
  private lines: string[] = [];
  constructor(
    private readonly limit = 40,
    /** Receives every redacted line (the operation's full log file). */
    private readonly onLine?: (line: string) => void,
  ) {}
  push(line: string): void {
    const redacted = redactManagedEngineLine(line);
    this.onLine?.(redacted);
    this.lines.push(redacted.length > LOG_LINE_MAX_CHARS ? `${redacted.slice(0, LOG_LINE_MAX_CHARS)}…` : redacted);
    if (this.lines.length > this.limit) this.lines = this.lines.slice(-this.limit);
  }
  snapshot(): string[] {
    return [...this.lines];
  }
  clear(): void {
    this.lines = [];
  }
}

export interface OwnedProcess {
  readonly child: ChildProcess;
  readonly pid: number | undefined;
  /** Resolves with a plain exit description once the process ended (or failed to spawn). */
  readonly exited: Promise<OwnedExit>;
  exit?: OwnedExit;
  /** SIGTERM to its process group, then SIGKILL to the group after `graceMs`. */
  terminate(graceMs: number): Promise<void>;
}

export interface OwnedExit {
  readonly code: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly error?: string;
  readonly description: string;
}

export function startOwnedProcess(
  argv: readonly string[],
  options: {
    readonly cwd?: string;
    readonly env: NodeJS.ProcessEnv;
    readonly onLine?: (line: string, stream: "stdout" | "stderr") => void;
    readonly spawnProcess?: SpawnProcess;
  },
): OwnedProcess {
  const [file, ...args] = argv;
  if (!file || !file.startsWith("/")) throw new Error("A managed engine command must start with an absolute executable.");
  const command = wrapWithParentDeathWatchdog(file, args, { platform: process.platform });
  const child = (options.spawnProcess ?? spawn)(command.file, [...command.args], {
    detached: command.wrapped,
    env: options.env,
    shell: false,
    windowsHide: true,
    ...(options.cwd ? { cwd: options.cwd } : {}),
    stdio: withParentDeathWatchdogStdio(["ignore", "pipe", "pipe"]) as SpawnOptions["stdio"],
  });
  if (command.wrapped) attachParentDeathWatchdog(child);
  let finish!: (exit: OwnedExit) => void;
  const exited = new Promise<OwnedExit>((resolve) => (finish = resolve));
  const owned: OwnedProcess = {
    child,
    pid: child.pid,
    exited,
    terminate: async (graceMs) => {
      if (owned.exit) return;
      signal(child, "SIGTERM", true);
      await within(exited, graceMs);
      if (owned.exit) return;
      signal(child, "SIGKILL", true);
      await within(exited, 2_000);
    },
  };
  for (const [kind, stream] of [["stdout", child.stdout], ["stderr", child.stderr]] as const) {
    let partial = "";
    stream?.setEncoding("utf8");
    stream?.on("data", (chunk: string) => {
      partial += chunk;
      let newline = partial.indexOf("\n");
      while (newline !== -1) {
        options.onLine?.(partial.slice(0, newline).replace(/\r$/u, ""), kind);
        partial = partial.slice(newline + 1);
        newline = partial.indexOf("\n");
      }
      if (partial.length > PARTIAL_LINE_MAX_CHARS) {
        options.onLine?.(partial, kind);
        partial = "";
      }
    });
    stream?.on("end", () => {
      if (partial) options.onLine?.(partial, kind);
      partial = "";
    });
  }
  const settle = (exit: OwnedExit) => {
    if (owned.exit) return;
    owned.exit = exit;
    finish(exit);
  };
  child.once("exit", (code, sig) =>
    settle({ code, signal: sig, description: code !== null ? `exit code ${code}` : `signal ${sig ?? "unknown"}` }),
  );
  child.once("error", (error) =>
    settle({ code: null, signal: null, error: error.message, description: `could not start: ${error.message}` }),
  );
  return owned;
}

export interface StepResult {
  readonly exit: OwnedExit;
  readonly output: string;
}

/**
 * Runs one step to completion. `signal` aborts it (Cancel, quit): the process group ends. The
 * complete output is returned only up to `captureLimit` characters (for `rev-parse`, `--version`).
 */
export async function runOwnedStep(
  argv: readonly string[],
  options: {
    readonly cwd?: string;
    readonly env: NodeJS.ProcessEnv;
    readonly tail: OutputTail;
    readonly signal?: AbortSignal;
    readonly spawnProcess?: SpawnProcess;
    readonly captureLimit?: number;
    readonly captureStdoutOnly?: boolean;
  },
): Promise<StepResult> {
  if (options.signal?.aborted) throw new ManagedEngineCancelled();
  const limit = options.captureLimit ?? 64 * 1024;
  let output = "";
  const owned = startOwnedProcess(argv, {
    env: options.env,
    ...(options.cwd ? { cwd: options.cwd } : {}),
    ...(options.spawnProcess ? { spawnProcess: options.spawnProcess } : {}),
    onLine: (line, stream) => {
      options.tail.push(line);
      if ((!options.captureStdoutOnly || stream === "stdout") && output.length < limit) output += `${line}\n`;
    },
  });
  const abort = () => void owned.terminate(3_000);
  options.signal?.addEventListener("abort", abort, { once: true });
  try {
    const exit = await owned.exited;
    if (options.signal?.aborted) throw new ManagedEngineCancelled();
    return { exit, output };
  } finally {
    options.signal?.removeEventListener("abort", abort);
  }
}

export class ManagedEngineCancelled extends Error {
  constructor() {
    super("The operation was cancelled.");
    this.name = "ManagedEngineCancelled";
  }
}

function signal(child: ChildProcess, name: NodeJS.Signals, group: boolean): void {
  try {
    if (group && child.pid !== undefined) process.kill(-child.pid, name);
    else child.kill(name);
  } catch {
    // Already gone.
  }
}

/** Waits for `promise` or `ms`, whichever comes first, and clears the timer either way. */
export async function within(promise: Promise<unknown>, ms: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([promise, new Promise<void>((resolve) => (timer = setTimeout(resolve, ms)))]);
  } finally {
    clearTimeout(timer);
  }
}
