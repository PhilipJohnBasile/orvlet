// One `ssh` process per connection to a runner (specs/cloud-environment-profiles.md,
// "Connections"). BatchMode: never a password or host-key prompt; OpenSSH checks host keys.

import { spawn } from "node:child_process";
import type { RunnerEnvironment } from "./profiles.js";

export const SSH_CONNECTION_FAILED_EXIT_CODE = 255;
export const SSH_CONNECT_TIMEOUT_SECONDS = 15;

/**
 * Options that win over the user's SSH configuration (the first value OpenSSH obtains wins): no
 * prompts, host keys always checked and never written, no forwarding and no local command, and a
 * dead connection noticed (specs/cloud-environment-profiles.md, "Connections").
 */
export const HARDENING_OPTIONS: readonly string[] = [
  "BatchMode=yes",
  `ConnectTimeout=${SSH_CONNECT_TIMEOUT_SECONDS}`,
  "ServerAliveInterval=15",
  "ServerAliveCountMax=4",
  "StrictHostKeyChecking=yes",
  "UpdateHostKeys=no",
  "ForwardAgent=no",
  "ForwardX11=no",
  "ClearAllForwardings=yes",
  "PermitLocalCommand=no",
];

/** Everything before the remote command: options, `--`, then the destination. */
export function sshArguments(environment: RunnerEnvironment): string[] {
  return [
    // No terminal: output bytes stay exact and stderr stays separate.
    "-T",
    ...HARDENING_OPTIONS.flatMap((option) => ["-o", option]),
    ...(environment.port === undefined ? [] : ["-p", String(environment.port)]),
    ...(environment.identityFile ? ["-i", environment.identityFile] : []),
    ...(environment.sshConfigFile ? ["-F", environment.sshConfigFile] : []),
    "--",
    environment.host,
  ];
}

export interface RemoteRunOptions {
  /** The command the runner's login shell runs (`sh -s`, or a `cat` redirection). */
  remoteCommand: string;
  /** Written to the ssh process's standard input, then closed. */
  input?: string | Buffer;
  timeoutMs?: number;
  signal?: AbortSignal;
  /** Bytes kept per stream (the end is kept); unlimited when absent. */
  maxBytes?: number;
  onStdout?: (chunk: Buffer) => void;
  onStderr?: (chunk: Buffer) => void;
  /** Keep standard output as bytes (downloads). */
  binaryStdout?: boolean;
  /** Stop the connection when standard output grows past this many bytes (`exceeded`). */
  stdoutLimitBytes?: number;
  sshProgram?: string;
  env?: NodeJS.ProcessEnv;
}

export interface RemoteRunResult {
  exitCode: number | null;
  stdout: string;
  stdoutBytes?: Buffer;
  stderr: string;
  timedOut: boolean;
  cancelled: boolean;
  /** Standard output passed `stdoutLimitBytes` and the connection was stopped. */
  exceeded?: boolean;
  durationMs: number;
  droppedStdoutBytes: number;
  droppedStderrBytes: number;
}

class TailBuffer {
  private chunks: Buffer[] = [];
  private size = 0;
  dropped = 0;

  constructor(private readonly max: number | undefined) {}

  push(chunk: Buffer): void {
    this.chunks.push(chunk);
    this.size += chunk.length;
    if (this.max === undefined) return;
    while (this.size > this.max && this.chunks.length > 0) {
      const first = this.chunks[0]!;
      const excess = this.size - this.max;
      if (first.length <= excess) {
        this.chunks.shift();
        this.size -= first.length;
        this.dropped += first.length;
      } else {
        this.chunks[0] = first.subarray(excess);
        this.size -= excess;
        this.dropped += excess;
      }
    }
  }

  bytes(): Buffer {
    return Buffer.concat(this.chunks);
  }
}

/** Runs one ssh connection to the environment's host. Never throws for a failed command. */
export function runOnRunner(environment: RunnerEnvironment, options: RemoteRunOptions): Promise<RemoteRunResult> {
  const started = Date.now();
  return new Promise((resolve, reject) => {
    const child = spawn(options.sshProgram ?? "ssh", [...sshArguments(environment), options.remoteCommand], {
      stdio: ["pipe", "pipe", "pipe"],
      env: options.env ?? process.env,
    });
    const stdout = new TailBuffer(options.maxBytes);
    const stderr = new TailBuffer(options.maxBytes);
    let timedOut = false;
    let cancelled = false;
    let killTimer: NodeJS.Timeout | undefined;
    const stop = () => {
      if (child.exitCode !== null || child.signalCode !== null) return;
      child.kill("SIGTERM");
      killTimer = setTimeout(() => child.kill("SIGKILL"), 2_000);
      killTimer.unref();
    };
    const timer =
      options.timeoutMs === undefined
        ? undefined
        : setTimeout(() => {
            timedOut = true;
            stop();
          }, options.timeoutMs);
    const onAbort = () => {
      cancelled = true;
      stop();
    };
    if (options.signal?.aborted) onAbort();
    else options.signal?.addEventListener("abort", onAbort, { once: true });
    let stdoutTotal = 0;
    let exceeded = false;
    child.stdout.on("data", (chunk: Buffer) => {
      stdoutTotal += chunk.length;
      if (options.stdoutLimitBytes !== undefined && stdoutTotal > options.stdoutLimitBytes) {
        if (!exceeded) {
          exceeded = true;
          stop();
        }
        return;
      }
      stdout.push(chunk);
      options.onStdout?.(chunk);
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr.push(chunk);
      options.onStderr?.(chunk);
    });
    child.stdin.on("error", () => {
      // The runner closed the connection before reading everything; the exit code says why.
    });
    child.on("error", (error) => {
      if (timer) clearTimeout(timer);
      options.signal?.removeEventListener("abort", onAbort);
      reject(new Error(`Could not start ssh: ${error.message}`));
    });
    child.on("close", (code) => {
      if (timer) clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
      options.signal?.removeEventListener("abort", onAbort);
      const stdoutBytes = stdout.bytes();
      resolve({
        exitCode: code,
        stdout: options.binaryStdout ? "" : stdoutBytes.toString("utf8"),
        ...(options.binaryStdout ? { stdoutBytes } : {}),
        stderr: stderr.bytes().toString("utf8"),
        timedOut,
        cancelled,
        ...(exceeded ? { exceeded } : {}),
        durationMs: Date.now() - started,
        droppedStdoutBytes: stdout.dropped,
        droppedStderrBytes: stderr.dropped,
      });
    });
    child.stdin.end(options.input ?? "");
  });
}

/** Runs a POSIX sh script on the runner (`sh -s`, the script on standard input). */
export function runScriptOnRunner(
  environment: RunnerEnvironment,
  script: string,
  options: Omit<RemoteRunOptions, "remoteCommand" | "input"> = {},
): Promise<RemoteRunResult> {
  return runOnRunner(environment, { ...options, remoteCommand: "sh -s", input: script });
}

/** The connection failed (as opposed to the remote command failing with its own code). */
export function describeConnectionFailure(result: RemoteRunResult): string {
  const detail = result.stderr.trim().split("\n").slice(-3).join(" ").trim();
  return `Could not connect to the runner${detail ? `: ${detail}` : "."}`;
}
