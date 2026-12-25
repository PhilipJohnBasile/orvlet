// The interactive CLI owns the opt-in status script (specs/tui.md, "User script").
import { isSafeModeEnv } from "@orvlet/shared/safe-mode";
import { spawn } from "node:child_process";
import { stripVTControlCharacters } from "node:util";
import type {
  TuiStatusLineScriptInput,
  TuiStatusLineScriptResult,
  TuiStatusLineScriptRunner,
} from "@orvlet/contracts";
import {
  attachParentDeathWatchdog,
  wrapWithParentDeathWatchdog,
} from "@orvlet/shared/parent-death-watchdog";
import { tuiStatusLineScriptSchema } from "./tui-preferences/file.js";

const ENVIRONMENT_KEYS = [
  "PATH",
  "HOME",
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  "TERM",
  "TMPDIR",
  "SHELL",
  "USER",
  "LOGNAME",
] as const;
const EXECUTION_LIMIT_MS = 1_000;
const STDOUT_LIMIT = 8_192;
const STDERR_LIMIT = 2_048;
const INPUT_LIMIT = 16_384;

export function statusScriptEnvironment(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return Object.fromEntries(
    ENVIRONMENT_KEYS.flatMap((key) => (env[key] === undefined ? [] : [[key, env[key]]])),
  );
}

/** Never let output control the terminal or turn one status row into multiple rows. */
export function sanitizeStatusScriptOutput(output: string): string {
  return stripVTControlCharacters(output)
    .split(/\r?\n/, 1)[0]!
    .replace(/[\p{Cc}\u061c\u200e\u200f\u2028\u2029\u202a-\u202e\u2066-\u2069]/gu, "");
}

function encodeInput(input: TuiStatusLineScriptInput): string {
  const text = (value: unknown, maximum = 512) =>
    typeof value === "string" ? value.slice(0, maximum) : "";
  const count = (value: unknown) =>
    typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
  // Explicit projection prevents future caller fields from disclosing conversation content.
  const projected: TuiStatusLineScriptInput = {
    version: 1,
    workspaceDirectory: text(input.workspaceDirectory, 4096),
    model: text(input.model),
    effort: text(input.effort),
    mode: text(input.mode),
    busy: input.busy === true,
    approvalsWaiting: count(input.approvalsWaiting) ?? 0,
    contextUsed: count(input.contextUsed),
    contextWindow: count(input.contextWindow),
    sessionCost: count(input.sessionCost),
    branch: text(input.branch),
  };
  const encoded = `${JSON.stringify(projected)}\n`;
  if (Buffer.byteLength(encoded) > INPUT_LIMIT)
    throw new Error("Status metadata exceeds its size limit");
  return encoded;
}

export interface TuiStatusScriptSession {
  run: TuiStatusLineScriptRunner;
  dispose(): Promise<void>;
}

export function createTuiStatusScriptSession(options: {
  cwd: string;
  env: NodeJS.ProcessEnv;
}): TuiStatusScriptSession {
  let disposed = false;
  let revision = 0;
  let active: AbortController | undefined;
  let tail: Promise<unknown> = Promise.resolve();
  const env = statusScriptEnvironment(options.env);
  // Safe mode (specs/safe-mode.md) runs no status script; the status line says so.
  const safeMode = isSafeModeEnv(options.env);
  const run: TuiStatusLineScriptRunner = (argv, input, signal) => {
    if (safeMode) return Promise.resolve({ status: "error", reason: "off in safe mode" });
    const admitted = ++revision;
    active?.abort();
    const task = tail.then(async (): Promise<TuiStatusLineScriptResult> => {
      if (disposed || signal.aborted || admitted !== revision) return { status: "cancelled" };
      const checked = tuiStatusLineScriptSchema.safeParse(argv);
      if (!checked.success) return { status: "error", reason: "invalid command" };
      let encoded: string;
      try {
        encoded = encodeInput(input);
      } catch {
        return { status: "error", reason: "metadata too large" };
      }
      const controller = new AbortController();
      active = controller;
      const abort = () => controller.abort();
      signal.addEventListener("abort", abort, { once: true });
      try {
        return await execute(checked.data, encoded, options.cwd, env, controller.signal);
      } finally {
        signal.removeEventListener("abort", abort);
        if (active === controller) active = undefined;
      }
    });
    tail = task.catch(() => undefined);
    return task;
  };
  return {
    run,
    async dispose() {
      disposed = true;
      ++revision;
      active?.abort();
      await tail;
    },
  };
}

function execute(
  argv: [string, ...string[]],
  input: string,
  cwd: string,
  env: NodeJS.ProcessEnv,
  signal: AbortSignal,
): Promise<TuiStatusLineScriptResult> {
  return new Promise((resolve) => {
    // The fixed wrapper uses exec "$@"; user arguments are never interpreted as shell code.
    // Zero watchdog grace also reaps descendants promptly when the short-lived script exits.
    const wrapped = wrapWithParentDeathWatchdog(argv[0], argv.slice(1), { graceSeconds: 0 });
    const child = spawn(wrapped.file, [...wrapped.args], {
      cwd,
      env,
      detached: true,
      shell: false,
      stdio: ["pipe", "pipe", "pipe", "pipe"],
    });
    attachParentDeathWatchdog(child);
    let stdout = Buffer.alloc(0);
    let stderrBytes = 0;
    let outcome: TuiStatusLineScriptResult | undefined;
    let killTimer: ReturnType<typeof setTimeout> | undefined;
    const kill = (kind: NodeJS.Signals) => {
      if (!child.pid) return;
      try {
        process.kill(-child.pid, kind);
      } catch {
        /* The owned process group has already ended. */
      }
    };
    const stop = (result: TuiStatusLineScriptResult) => {
      if (outcome) return;
      outcome = result;
      kill("SIGTERM");
      killTimer = setTimeout(() => kill("SIGKILL"), 150);
    };
    const abort = () => stop({ status: "cancelled" });
    const deadline = setTimeout(
      () => stop({ status: "error", reason: "timed out" }),
      EXECUTION_LIMIT_MS,
    );
    signal.addEventListener("abort", abort, { once: true });
    child.stdout!.on("data", (chunk: Buffer) => {
      if (outcome) return;
      if (stdout.length + chunk.length > STDOUT_LIMIT)
        stop({ status: "error", reason: "output limit exceeded" });
      else stdout = Buffer.concat([stdout, chunk]);
    });
    child.stderr!.on("data", (chunk: Buffer) => {
      stderrBytes += chunk.length;
      if (stderrBytes > STDERR_LIMIT)
        stop({ status: "error", reason: "error output limit exceeded" });
    });
    // An executable may close stdin without consuming metadata. EPIPE is not an uncaught error.
    child.stdin!.on("error", () => undefined);
    child.once("error", () => {
      outcome ??= { status: "error", reason: "could not start" };
    });
    child.once("close", (code) => {
      clearTimeout(deadline);
      clearTimeout(killTimer);
      signal.removeEventListener("abort", abort);
      (child.stdio[3] as { destroy?(): void } | null)?.destroy?.();
      resolve(
        outcome ??
          (code === 0
            ? { status: "ok", text: sanitizeStatusScriptOutput(stdout.toString("utf8")) }
            : { status: "error", reason: "command failed" }),
      );
    });
    if (signal.aborted) abort();
    child.stdin!.end(input);
  });
}
