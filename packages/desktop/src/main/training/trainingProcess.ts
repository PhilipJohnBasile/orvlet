import { spawn } from "node:child_process";
import { appendFile } from "node:fs/promises";
import {
  attachParentDeathWatchdog,
  withParentDeathWatchdogStdio,
  wrapWithParentDeathWatchdog,
} from "@orvlet/shared/parent-death-watchdog";

/**
 * One Train and export child process (specs/train-and-export.md, "Supervision"): the worker, pip, the
 * GGUF converter or the engine's quantize command. It runs in its own process group behind the
 * parent-death watchdog with a minimal environment; stdout lines go to `onLine`, stderr is appended
 * to the job's log file. `stop` asks politely on stdin (when the child reads it), then sends SIGTERM
 * and SIGKILL to the group, and resolves once the exit is observed.
 */
export interface TrainingProcess {
  readonly pid: number | undefined;
  /** Writes one line to the child's stdin (ignored once it has exited). */
  send(line: string): void;
  /** Resolves with how the child ended. */
  readonly exited: Promise<TrainingProcessExit>;
  /**
   * Ends the child: `request` on stdin first (if given), SIGTERM after `graceMs`, SIGKILL `killMs`
   * later. Resolves after the exit.
   */
  stop(options?: { request?: string; graceMs?: number; killMs?: number }): Promise<TrainingProcessExit>;
}

export interface TrainingProcessExit {
  readonly code: number | null;
  readonly signal: NodeJS.Signals | null;
  /** The child could not be started at all (not executable, missing). */
  readonly spawnError?: string;
}

export type StartTrainingProcess = (options: {
  command: string;
  args: readonly string[];
  cwd?: string;
  env: NodeJS.ProcessEnv;
  logFile?: string;
  onLine?: (line: string) => void;
  /** Longest accepted stdout line (default 64 KiB); a longer line is dropped. Gradient exchange raises it. */
  maxLineBytes?: number;
}) => TrainingProcess;

const MAX_LINE = 64 * 1024;
/** The job log keeps what the child printed; one append per chunk. */
const MAX_LOG_CHUNK = 16 * 1024;

/**
 * The environment every child gets: no inherited Python or proxy variables (nothing here needs the
 * network, except pip, which gets the proxy explicitly), Hugging Face offline.
 */
export function trainingChildEnvironment(base: NodeJS.ProcessEnv, extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    PATH: "/usr/bin:/bin:/usr/sbin:/sbin",
    LANG: base.LANG ?? "en_US.UTF-8",
    HF_HUB_OFFLINE: "1",
    TRANSFORMERS_OFFLINE: "1",
    HF_HUB_DISABLE_TELEMETRY: "1",
    PYTHONNOUSERSITE: "1",
    PYTHONDONTWRITEBYTECODE: "1",
    PYTHONUNBUFFERED: "1",
    ...extra,
  };
  // Test seam (row 2804): tightens the quantized-export loss gate so an acceptance run can show the refusal path.
  if (base.ORVLET_QUANT_EXPORT_TEST_MAX_LOSS_RATIO) env.ORVLET_QUANT_EXPORT_TEST_MAX_LOSS_RATIO = base.ORVLET_QUANT_EXPORT_TEST_MAX_LOSS_RATIO;
  if (base.HOME) env.HOME = base.HOME;
  if (base.TMPDIR) env.TMPDIR = base.TMPDIR;
  return env;
}

export const startTrainingProcess: StartTrainingProcess = (options) => {
  const launch = wrapWithParentDeathWatchdog(options.command, options.args);
  const child = spawn(launch.file, [...launch.args], {
    detached: launch.wrapped,
    env: options.env,
    ...(options.cwd ? { cwd: options.cwd } : {}),
    stdio: (launch.wrapped ? withParentDeathWatchdogStdio(["pipe", "pipe", "pipe"]) : ["pipe", "pipe", "pipe"]) as [
      "pipe",
      "pipe",
      "pipe",
    ],
  });
  if (launch.wrapped) attachParentDeathWatchdog(child);
  let ended: TrainingProcessExit | undefined;
  const exited = new Promise<TrainingProcessExit>((resolve) => {
    child.once("exit", (code, signal) => {
      ended ??= { code, signal };
      resolve(ended);
    });
    child.once("error", (error) => {
      ended ??= { code: null, signal: null, spawnError: error.message };
      resolve(ended);
    });
  });
  child.stdin.on("error", () => {});
  let buffer = "";
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => {
    buffer += chunk;
    let newline = buffer.indexOf("\n");
    while (newline >= 0) {
      const line = buffer.slice(0, newline).trim();
      buffer = buffer.slice(newline + 1);
      if (line) options.onLine?.(line);
      newline = buffer.indexOf("\n");
    }
    // An endless line is dropped rather than buffered without limit.
    if (buffer.length > (options.maxLineBytes ?? MAX_LINE)) buffer = "";
  });
  let logWrite = Promise.resolve();
  const log = (chunk: string) => {
    if (!options.logFile) return;
    const file = options.logFile;
    logWrite = logWrite.then(() => appendFile(file, chunk.slice(-MAX_LOG_CHUNK), { mode: 0o600 }).catch(() => {}));
  };
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", log);

  const signalGroup = (signal: NodeJS.Signals) => {
    if (ended || child.pid === undefined) return;
    try {
      process.kill(launch.wrapped ? -child.pid : child.pid, signal);
    } catch {
      // Already gone.
    }
  };

  return {
    pid: child.pid,
    exited,
    send(line) {
      if (ended || !child.stdin.writable) return;
      child.stdin.write(`${line}\n`);
    },
    async stop({ request, graceMs = 3_000, killMs = 2_000 } = {}) {
      if (ended) return ended;
      if (request) this.send(request);
      // End of input also means stop to the worker.
      child.stdin.end();
      const term = setTimeout(() => signalGroup("SIGTERM"), graceMs);
      const kill = setTimeout(() => signalGroup("SIGKILL"), graceMs + killMs);
      term.unref?.();
      kill.unref?.();
      const result = await exited;
      clearTimeout(term);
      clearTimeout(kill);
      await logWrite;
      return result;
    },
  };
};
