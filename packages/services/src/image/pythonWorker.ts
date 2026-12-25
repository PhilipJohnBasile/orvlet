// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import { spawn } from "node:child_process";
import { constants } from "node:fs";
import { access, lstat, readFile, realpath, stat } from "node:fs/promises";
import { createHash } from "node:crypto";
import { dirname, isAbsolute, join, resolve, sep } from "node:path";

const PROXY_ENV_KEYS = [
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "ALL_PROXY",
  "NO_PROXY",
  "http_proxy",
  "https_proxy",
  "all_proxy",
  "no_proxy",
] as const;

const MAX_STDOUT_BYTES = 2 << 20;
const MAX_STDERR_BYTES = 16 * 1024;
const TERMINATE_GRACE_MS = 3_000;

export class ImageWorkerCancelledError extends Error {
  constructor(message = "Image worker cancelled.") {
    super(message);
    this.name = "ImageWorkerCancelledError";
  }
}

export class ImageWorkerError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "ImageWorkerError";
  }
}

export function buildOfflinePythonEnv(baseEnv: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const { NODE_OPTIONS: _nodeOptions, ...rest } = baseEnv;
  const env: NodeJS.ProcessEnv = {
    ...rest,
    HF_HUB_OFFLINE: "1",
    TRANSFORMERS_OFFLINE: "1",
    DIFFUSERS_OFFLINE: "1",
    HF_HUB_DISABLE_TELEMETRY: "1",
    PYTHONDONTWRITEBYTECODE: "1",
    PYTHONUNBUFFERED: "1",
  };
  for (const key of PROXY_ENV_KEYS) delete env[key];
  return env;
}

export async function assertContainedExistingFile(targetPath: string, allowedRoot: string | undefined, label: string): Promise<string> {
  if (!isAbsolute(targetPath) || targetPath.includes("\0")) {
    throw new ImageWorkerError("invalid-path", `${label} must be an absolute path.`);
  }
  const resolved = await realpath(targetPath).catch(() => {
    throw new ImageWorkerError("missing-file", `${label} does not exist: ${targetPath}`);
  });
  const info = await stat(resolved).catch(() => null);
  if (!info?.isFile()) {
    throw new ImageWorkerError("invalid-file", `${label} is not a file: ${targetPath}`);
  }
  if (allowedRoot) {
    const rootReal = await realpath(allowedRoot);
    if (resolved !== rootReal && !resolved.startsWith(`${rootReal}${sep}`)) {
      throw new ImageWorkerError("path-outside-root", `${label} escapes allowed workspace root: ${targetPath}`);
    }
  }
  return resolved;
}

async function resolveRealpathWithMissingTail(dirPath: string): Promise<string> {
  const parts: string[] = [];
  let current = resolve(dirPath);
  for (;;) {
    try {
      const real = await realpath(current);
      return parts.length > 0 ? join(real, ...parts.reverse()) : real;
    } catch {
      const parent = dirname(current);
      if (parent === current) return resolve(dirPath);
      const base = current.slice(parent.length).replace(/^[/\\]+/u, "");
      if (base) parts.push(base);
      current = parent;
    }
  }
}

export async function assertContainedOutputPath(targetPath: string, allowedRoot: string | undefined, label: string): Promise<string> {
  if (!isAbsolute(targetPath) || targetPath.includes("\0")) {
    throw new ImageWorkerError("invalid-path", `${label} must be an absolute path.`);
  }
  const existingLink = await lstat(targetPath).catch(() => null);
  if (existingLink?.isSymbolicLink()) {
    const resolvedTarget = await realpath(targetPath).catch(() => resolve(targetPath));
    if (allowedRoot) {
      const rootReal = await realpath(allowedRoot);
      if (resolvedTarget !== rootReal && !resolvedTarget.startsWith(`${rootReal}${sep}`)) {
        throw new ImageWorkerError("path-outside-root", `${label} symlink escapes allowed workspace root: ${targetPath}`);
      }
    }
  }
  const parentReal = await resolveRealpathWithMissingTail(dirname(targetPath));
  if (allowedRoot) {
    const rootReal = await realpath(allowedRoot);
    if (parentReal !== rootReal && !parentReal.startsWith(`${rootReal}${sep}`)) {
      throw new ImageWorkerError("path-outside-root", `${label} parent escapes allowed workspace root: ${targetPath}`);
    }
  }
  return join(parentReal, targetPath.split(sep).pop() ?? targetPath);
}

export async function fileSha256(path: string): Promise<string> {
  return createHash("sha256").update(await readFile(path)).digest("hex");
}

export async function assertExecutablePython(pythonPath: string): Promise<string> {
  if (!isAbsolute(pythonPath)) {
    throw new ImageWorkerError("invalid-python", `Python executable must be an absolute path: ${pythonPath}`);
  }
  const info = await stat(pythonPath).catch(() => null);
  if (!info?.isFile()) {
    throw new ImageWorkerError("missing-python", `Python executable not found: ${pythonPath}`);
  }
  await access(pythonPath, constants.X_OK).catch(() => {
    throw new ImageWorkerError("missing-python", `Python executable is not executable: ${pythonPath}`);
  });
  return pythonPath;
}

export interface PythonJsonlResult {
  code: number | null;
  events: Array<Record<string, unknown>>;
  stderr: string;
}

export async function runIsolatedPythonWorker(input: {
  pythonPath: string;
  scriptPath: string;
  args: readonly string[];
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  signal?: AbortSignal;
  onEvent?: (event: Record<string, unknown>) => void;
}): Promise<PythonJsonlResult> {
  if (input.signal?.aborted) throw new ImageWorkerCancelledError();
  await assertExecutablePython(input.pythonPath);
  await access(input.scriptPath, constants.R_OK).catch(() => {
    throw new ImageWorkerError("missing-worker-script", `Worker script not found: ${input.scriptPath}`);
  });

  const child = spawn(input.pythonPath, ["-I", input.scriptPath, ...input.args], {
    detached: true,
    shell: false,
    windowsHide: true,
    stdio: ["ignore", "pipe", "pipe"],
    env: input.env ?? buildOfflinePythonEnv(),
  });

  const events: Array<Record<string, unknown>> = [];
  let stdoutBytes = 0;
  let pending = "";
  let stderr = "";
  let cancelled = false;
  let timedOut = false;

  const killGroup = (sig: NodeJS.Signals) => {
    if (child.pid === undefined) return;
    try {
      process.kill(-child.pid, sig);
    } catch {
      // already exited
    }
  };
  const stop = () => {
    killGroup("SIGTERM");
    setTimeout(() => killGroup("SIGKILL"), TERMINATE_GRACE_MS).unref();
  };
  const onAbort = () => {
    cancelled = true;
    stop();
  };
  input.signal?.addEventListener("abort", onAbort, { once: true });
  const timer = setTimeout(() => {
    timedOut = true;
    stop();
  }, input.timeoutMs ?? 600_000);

  const flushLine = (line: string) => {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{")) return;
    try {
      const parsed = JSON.parse(trimmed) as Record<string, unknown>;
      events.push(parsed);
      input.onEvent?.(parsed);
    } catch {
      // non-JSON output
    }
  };

  child.stdout.on("data", (chunk: Buffer) => {
    if (stdoutBytes >= MAX_STDOUT_BYTES) return;
    stdoutBytes += chunk.byteLength;
    pending += chunk.toString("utf8");
    let nl = pending.indexOf("\n");
    while (nl >= 0) {
      flushLine(pending.slice(0, nl));
      pending = pending.slice(nl + 1);
      nl = pending.indexOf("\n");
    }
  });

  child.stderr.on("data", (chunk: Buffer) => {
    stderr = (stderr + chunk.toString("utf8")).slice(-MAX_STDERR_BYTES);
  });

  const code = await new Promise<number | null>((resolvePromise, rejectPromise) => {
    child.once("error", (err) => rejectPromise(new ImageWorkerError("spawn-failed", `Failed to spawn Python: ${err.message}`)));
    child.once("close", (exitCode) => resolvePromise(exitCode));
  }).finally(() => {
    clearTimeout(timer);
    input.signal?.removeEventListener("abort", onAbort);
    killGroup("SIGKILL");
  });

  if (pending.trim()) flushLine(pending);
  if (cancelled) throw new ImageWorkerCancelledError();
  if (timedOut) throw new ImageWorkerError("timeout", "Image worker timed out and was terminated.");
  return { code, events, stderr };
}
