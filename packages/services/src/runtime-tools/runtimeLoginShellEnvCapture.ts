import { execFileSync, spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { accessSync, constants } from "node:fs";
import { prependPathEntries } from "./runtimeToolResolver.js";

const LOGIN_ENV_CAPTURE_PREFIX = "__ORVLET_LOGIN_ENV_START__";
const LOGIN_ENV_CAPTURE_SUFFIX = "__ORVLET_LOGIN_ENV_END__";
const DEFAULT_POSIX_BOOTSTRAP_PATH =
  process.platform === "darwin"
    ? "/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin"
    : "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin";

let cachedLoginShellEnvSnapshot: Record<string, string> | null | undefined;

interface LoginShellExecutionOptions {
  encoding: "utf8";
  windowsHide: boolean;
  timeout: number;
  maxBuffer: number;
  env: NodeJS.ProcessEnv;
  signal?: AbortSignal;
}

export type LoginShellExecutor = (
  shellPath: string,
  shellArgs: string[],
  options: LoginShellExecutionOptions,
) => Promise<string>;

function isExecutableFile(path: string): boolean {
  try {
    accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function resolveShellPathForLoginEnv(baseEnv: NodeJS.ProcessEnv): string | null {
  const candidates = [baseEnv.SHELL, "/bin/zsh", "/bin/bash", "/bin/sh"];
  for (const candidate of candidates) {
    if (candidate && isExecutableFile(candidate)) {
      return candidate;
    }
  }
  return null;
}

export function buildShellBootstrapPath(currentPath: string | undefined): string {
  return prependPathEntries(currentPath, DEFAULT_POSIX_BOOTSTRAP_PATH.split(":"));
}

function buildLoginShellArgs(shellPath: string): string[] {
  const command = `printf '%s\\0' '${LOGIN_ENV_CAPTURE_PREFIX}'; env -0; printf '%s\\0' '${LOGIN_ENV_CAPTURE_SUFFIX}'`;
  return shellPath.endsWith("/zsh") || shellPath.endsWith("/bash")
    ? ["-ilc", command]
    : ["-lc", command];
}

function buildLoginShellExecutionOptions(baseEnv: NodeJS.ProcessEnv): LoginShellExecutionOptions {
  return {
    encoding: "utf8",
    windowsHide: true,
    timeout: 4_000,
    maxBuffer: 2 * 1024 * 1024,
    env: {
      ...baseEnv,
      // The PATH of processes started by the GUI / remote service often does not pass through a login shell.
      // to detect the shell's minimal system PATH, then restore the user's own command paths from profile.
      PATH: buildShellBootstrapPath(baseEnv.PATH),
      TERM: "dumb",
      CI: "1",
    },
  };
}

function killLoginShellProcessTree(child: ChildProcess): void {
  if (child.pid) {
    try {
      process.kill(-child.pid, "SIGKILL");
      return;
    } catch {
      // The process may already be closed; continue to try kill directly, to avoid leaving successor processes behind.
    }
  }
  try {
    child.kill("SIGKILL");
  } catch {
    // Timeout and natural process output may race; without any additional handling, the process is no longer available.
  }
}

const executeLoginShell: LoginShellExecutor = (shellPath, shellArgs, options) =>
  new Promise((resolve, reject) => {
    const child = spawn(shellPath, shellArgs, {
      env: options.env,
      windowsHide: options.windowsHide,
      stdio: ["ignore", "pipe", "pipe"],
      // The login profile may spawn successor processes that inherit stdout/stderr; only killing the shell will release them.
      // execFile always waits for the pipe to close. On POSIX, the independent process group can be terminated as a whole tree at the deadline.
      detached: true,
    });
    let stdout = "";
    let outputBytes = 0;
    let settled = false;

    const killProcessTree = () => {
      killLoginShellProcessTree(child);
      child.stdout.destroy();
      child.stderr.destroy();
    };
    const handleAbort = () => {
      killProcessTree();
      settle(new Error(`login shell environment capture timed out after ${options.timeout}ms`));
    };
    const settle = (error?: Error) => {
      if (settled) return;
      settled = true;
      options.signal?.removeEventListener("abort", handleAbort);
      if (error) reject(error);
      else resolve(stdout);
    };
    const appendOutput = (chunk: Buffer | string, includeInStdout: boolean) => {
      const text = typeof chunk === "string" ? chunk : chunk.toString("utf8");
      outputBytes += Buffer.byteLength(text);
      if (outputBytes > options.maxBuffer) {
        killProcessTree();
        settle(new Error(`login shell environment capture exceeded ${options.maxBuffer} bytes`));
      } else if (includeInStdout) {
        stdout += text;
      }
    };

    child.stdout.on("data", (chunk: Buffer | string) => appendOutput(chunk, true));
    child.stderr.on("data", (chunk: Buffer | string) => appendOutput(chunk, false));
    child.once("error", (error) => settle(error));
    child.once("close", (code, signal) => {
      if (code === 0) settle();
      else {
        settle(
          new Error(
            `login shell environment capture exited with code ${code ?? "null"}, signal ${signal ?? "none"}`,
          ),
        );
      }
    });
    options.signal?.addEventListener("abort", handleAbort, { once: true });
    if (options.signal?.aborted) handleAbort();
  });

function extractCapturedEnvSnapshot(rawOutput: string): Record<string, string> | null {
  const startMarker = `${LOGIN_ENV_CAPTURE_PREFIX}\0`;
  const endMarker = `${LOGIN_ENV_CAPTURE_SUFFIX}\0`;
  const startIndex = rawOutput.lastIndexOf(startMarker);
  const endIndex = rawOutput.lastIndexOf(endMarker);
  if (startIndex < 0 || endIndex <= startIndex) return null;
  return parseNullSeparatedEnvSnapshot(rawOutput.slice(startIndex + startMarker.length, endIndex));
}

function parseNullSeparatedEnvSnapshot(rawOutput: string): Record<string, string> {
  const result: Record<string, string> = {};
  for (const entry of rawOutput.split("\0")) {
    if (!entry) continue;
    const separatorIndex = entry.indexOf("=");
    if (separatorIndex <= 0) continue;
    const key = entry.slice(0, separatorIndex).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
    result[key] = entry.slice(separatorIndex + 1);
  }
  return result;
}

export async function captureLoginShellEnvSnapshot(
  options: {
    baseEnv?: NodeJS.ProcessEnv;
    shellPath?: string | null;
    executeShell?: LoginShellExecutor;
    timeoutMs?: number;
  } = {},
): Promise<Record<string, string> | null> {
  const baseEnv = options.baseEnv ?? process.env;
  if (baseEnv.VITEST) return null;

  const shellPath =
    options.shellPath === undefined ? resolveShellPathForLoginEnv(baseEnv) : options.shellPath;
  if (!shellPath) return null;

  const timeoutMs = options.timeoutMs ?? 4_000;
  const abortController = new AbortController();
  let deadlineTimer: ReturnType<typeof setTimeout> | null = null;
  try {
    const executionPromise = (options.executeShell ?? executeLoginShell)(
      shellPath,
      buildLoginShellArgs(shellPath),
      {
        ...buildLoginShellExecutionOptions(baseEnv),
        timeout: timeoutMs,
        signal: abortController.signal,
      },
    );
    // Node execFile of timeout We are waiting for all the inheritances pipe The descendants are closed.
    // The external deadline Independent settlement API; default executor At the same time passed AbortSignal Kill the whole POSIX The process group.
    const deadlinePromise = new Promise<never>((_resolve, reject) => {
      deadlineTimer = setTimeout(() => {
        abortController.abort();
        reject(new Error(`login shell environment capture timed out after ${timeoutMs}ms`));
      }, timeoutMs);
    });
    const output = await Promise.race([executionPromise, deadlinePromise]);
    return extractCapturedEnvSnapshot(output);
  } catch {
    return null;
  } finally {
    if (deadlineTimer) clearTimeout(deadlineTimer);
  }
}

export function captureLoginShellEnvSnapshotSync(
  baseEnv: NodeJS.ProcessEnv,
): Record<string, string> | null {
  if (cachedLoginShellEnvSnapshot !== undefined) return cachedLoginShellEnvSnapshot;
  if (process.env.VITEST) {
    cachedLoginShellEnvSnapshot = null;
    return cachedLoginShellEnvSnapshot;
  }

  const shellPath = resolveShellPathForLoginEnv(baseEnv);
  if (!shellPath) {
    cachedLoginShellEnvSnapshot = null;
    return cachedLoginShellEnvSnapshot;
  }
  try {
    // compatible with Desktop The synchronization createLocalServices The entrance is compatible fallback Only one complete collection snapshot.
    const output = execFileSync(
      shellPath,
      buildLoginShellArgs(shellPath),
      buildLoginShellExecutionOptions(baseEnv),
    );
    cachedLoginShellEnvSnapshot = extractCapturedEnvSnapshot(output);
  } catch {
    cachedLoginShellEnvSnapshot = null;
  }
  return cachedLoginShellEnvSnapshot;
}
