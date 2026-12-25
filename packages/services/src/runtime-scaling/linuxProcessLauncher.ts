// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Out-of-process Linux ProcessLauncher helper (specs/runtime-scaling.md, row 3302):
// avoids libuv `fork()` page-table copy stalls on large Linux Node heaps by delegating
// array-arg subprocess execution to a lightweight long-lived Node helper over IPC, with
// clean fallback to direct `child_process.spawn` on non-Linux hosts or helper failure.
import { spawn, type ChildProcess } from "node:child_process";

export interface ProcessLaunchRequest {
  command: string;
  args: readonly string[];
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  input?: string;
}

export interface ProcessLaunchResult {
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  viaWorker: boolean;
}

interface WorkerRequestMessage {
  type: "exec";
  id: number;
  command: string;
  args: string[];
  cwd?: string;
  env?: Record<string, string>;
  timeoutMs?: number;
  input?: string;
}

type WorkerResponseMessage =
  | { type: "ready" }
  | {
      type: "result";
      id: number;
      exitCode: number | null;
      signal: NodeJS.Signals | null;
      stdout: string;
      stderr: string;
      timedOut: boolean;
      error?: string;
    };

const WORKER_SCRIPT = `
const { spawn } = require("node:child_process");
if (typeof process.send === "function") process.send({ type: "ready" });
process.on("message", (msg) => {
  if (!msg || msg.type !== "exec") return;
  let settled = false;
  let timedOut = false;
  let stdout = "";
  let stderr = "";
  let timer = null;
  const finish = (payload) => {
    if (settled) return;
    settled = true;
    if (timer) clearTimeout(timer);
    if (typeof process.send === "function") process.send({ type: "result", id: msg.id, ...payload });
  };
  let child;
  try {
    child = spawn(msg.command, msg.args || [], {
      cwd: msg.cwd || process.cwd(),
      env: msg.env || process.env,
      shell: false,
      stdio: ["pipe", "pipe", "pipe"],
    });
  } catch (err) {
    finish({ exitCode: null, signal: null, stdout: "", stderr: String(err && err.message || err), timedOut: false, error: String(err && err.message || err) });
    return;
  }
  if (typeof msg.timeoutMs === "number" && msg.timeoutMs > 0) {
    timer = setTimeout(() => {
      timedOut = true;
      try { child.kill("SIGKILL"); } catch {}
    }, msg.timeoutMs);
  }
  child.stdout.on("data", (chunk) => { stdout += chunk.toString("utf8"); });
  child.stderr.on("data", (chunk) => { stderr += chunk.toString("utf8"); });
  child.on("error", (err) => {
    finish({ exitCode: null, signal: null, stdout, stderr: stderr || String(err.message || err), timedOut, error: String(err.message || err) });
  });
  child.on("close", (code, signal) => {
    finish({ exitCode: code, signal, stdout, stderr, timedOut });
  });
  if (typeof msg.input === "string") {
    child.stdin.end(msg.input);
  } else {
    child.stdin.end();
  }
});
`;

function sanitizeEnv(env: NodeJS.ProcessEnv | undefined): Record<string, string> | undefined {
  if (!env) return undefined;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) {
    if (typeof v === "string") out[k] = v;
  }
  return out;
}

export function spawnDirectProcess(request: ProcessLaunchRequest): Promise<ProcessLaunchResult> {
  return new Promise((resolve) => {
    let settled = false;
    let timedOut = false;
    let stdout = "";
    let stderr = "";
    let timer: ReturnType<typeof setTimeout> | null = null;
    const finish = (result: ProcessLaunchResult) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve(result);
    };
    const child = spawn(request.command, [...request.args], {
      cwd: request.cwd ?? process.cwd(),
      env: request.env ?? process.env,
      shell: false,
      stdio: ["pipe", "pipe", "pipe"],
    });
    if (request.timeoutMs && request.timeoutMs > 0) {
      timer = setTimeout(() => {
        timedOut = true;
        try {
          child.kill("SIGKILL");
        } catch {
          // Process already gone.
        }
      }, request.timeoutMs);
      timer.unref?.();
    }
    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });
    child.on("error", (err) => {
      finish({ exitCode: null, signal: null, stdout, stderr: stderr || err.message, timedOut, viaWorker: false });
    });
    child.on("close", (exitCode, signal) => {
      finish({ exitCode, signal, stdout, stderr, timedOut, viaWorker: false });
    });
    if (request.input !== undefined) {
      child.stdin.end(request.input);
    } else {
      child.stdin.end();
    }
  });
}

export interface LinuxProcessLauncherOptions {
  platform?: NodeJS.Platform;
  /** Enables the out-of-process worker even off Linux for cross-platform CPU verification. */
  forceWorker?: boolean;
  readyTimeoutMs?: number;
  nodeExecutable?: string;
}

export class LinuxProcessLauncher {
  private readonly useWorker: boolean;
  private readonly readyTimeoutMs: number;
  private readonly nodeExecutable: string;
  private worker: ChildProcess | null = null;
  private readyPromise: Promise<boolean> | null = null;
  private unavailable = false;
  private disposed = false;
  private nextId = 0;
  private readonly pending = new Map<
    number,
    { resolve: (result: ProcessLaunchResult) => void; reject: (error: Error) => void }
  >();

  constructor(options: LinuxProcessLauncherOptions = {}) {
    const platform = options.platform ?? process.platform;
    this.useWorker = options.forceWorker === true || platform === "linux";
    this.readyTimeoutMs = options.readyTimeoutMs ?? 5_000;
    this.nodeExecutable = options.nodeExecutable ?? process.execPath;
  }

  get workerActive(): boolean {
    return this.worker !== null && !this.worker.killed && this.worker.exitCode === null;
  }

  async exec(request: ProcessLaunchRequest): Promise<ProcessLaunchResult> {
    if (!this.useWorker || this.unavailable || this.disposed) {
      return spawnDirectProcess(request);
    }
    const ready = await this.ensureWorker();
    if (!ready || !this.worker || !this.worker.connected) {
      return spawnDirectProcess(request);
    }
    const id = ++this.nextId;
    const message: WorkerRequestMessage = {
      type: "exec",
      id,
      command: request.command,
      args: [...request.args],
      ...(request.cwd ? { cwd: request.cwd } : {}),
      ...(request.env ? { env: sanitizeEnv(request.env) } : {}),
      ...(request.timeoutMs ? { timeoutMs: request.timeoutMs } : {}),
      ...(request.input !== undefined ? { input: request.input } : {}),
    };
    try {
      return await new Promise<ProcessLaunchResult>((resolve, reject) => {
        this.pending.set(id, { resolve, reject });
        this.worker!.send(message, (error) => {
          if (error) {
            this.pending.delete(id);
            reject(error);
          }
        });
      });
    } catch {
      return spawnDirectProcess(request);
    }
  }

  dispose(): void {
    this.disposed = true;
    this.teardownWorker(new Error("ProcessLauncher disposed"));
  }

  private ensureWorker(): Promise<boolean> {
    if (this.workerActive && this.readyPromise) return this.readyPromise;
    if (this.unavailable || this.disposed) return Promise.resolve(false);

    const readyPromise = new Promise<boolean>((resolve) => {
      let settled = false;
      const done = (ok: boolean) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (!ok) {
          this.unavailable = true;
          this.teardownWorker(new Error("ProcessLauncher failed to start"));
        }
        resolve(ok);
      };
      const timer = setTimeout(() => done(false), this.readyTimeoutMs);
      timer.unref?.();

      let child: ChildProcess;
      try {
        child = spawn(this.nodeExecutable, ["-e", WORKER_SCRIPT], {
          stdio: ["ignore", "ignore", "ignore", "ipc"],
        });
      } catch {
        done(false);
        return;
      }
      child.unref?.();
      this.worker = child;

      child.on("message", (raw: unknown) => {
        const msg = raw as WorkerResponseMessage;
        if (msg?.type === "ready") {
          done(true);
          return;
        }
        if (msg?.type === "result") {
          const entry = this.pending.get(msg.id);
          if (!entry) return;
          this.pending.delete(msg.id);
          entry.resolve({
            exitCode: msg.exitCode,
            signal: msg.signal,
            stdout: msg.stdout,
            stderr: msg.stderr,
            timedOut: msg.timedOut,
            viaWorker: true,
          });
        }
      });

      const handleDrop = () => {
        if (!settled) done(false);
        else this.teardownWorker(new Error("ProcessLauncher worker exited"));
      };
      child.once("error", handleDrop);
      child.once("exit", handleDrop);
    });

    this.readyPromise = readyPromise;
    return readyPromise;
  }

  private teardownWorker(reason: Error): void {
    const child = this.worker;
    this.worker = null;
    this.readyPromise = null;
    if (child) {
      try {
        child.kill("SIGKILL");
      } catch {
        // Already exited.
      }
    }
    for (const entry of this.pending.values()) {
      entry.reject(reason);
    }
    this.pending.clear();
  }
}
