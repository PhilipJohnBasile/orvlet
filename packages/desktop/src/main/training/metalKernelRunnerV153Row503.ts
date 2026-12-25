import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import {
  METAL_KERNEL_MAX_DIAGNOSTIC_CHARACTERS,
  METAL_KERNEL_MAX_RESULT_CHARACTERS,
  type MetalKernelRunResult,
} from "@orvlet/shared/train-and-export";

/**
 * Runs the Engine's one-shot `metal-kernel` command for Train → Custom Metal kernel
 * (specs/mlx-custom-metal-kernels-v153-row-1268.md, "App entry"). It owns one child process at a
 * time, a minimal environment, cancellation (SIGTERM, then SIGKILL) and a hard wall-clock cap. The
 * Engine command owns request validation, the kernel's own deadline and its isolated GPU worker.
 */
export const METAL_KERNEL_HARD_TIMEOUT_MS = 11 * 60_000;
export const METAL_KERNEL_KILL_GRACE_MS = 5_000;

export type MetalKernelSpawn = (executable: string, args: readonly string[], env: Record<string, string>) => ChildProcessWithoutNullStreams;

export interface MetalKernelRunnerOptions {
  readonly engineExecutable: string | null;
  readonly env: NodeJS.ProcessEnv;
  readonly spawnProcess?: MetalKernelSpawn;
  readonly hardTimeoutMs?: number;
  readonly killGraceMs?: number;
  readonly now?: () => number;
}

export interface MetalKernelRunner {
  active(): boolean;
  run(input: { readonly requestId: string; readonly callerId: number; readonly request: string; readonly signal?: AbortSignal }): Promise<MetalKernelRunResult>;
  /** Requests cancellation; false when no run with this id belongs to this caller. */
  cancel(requestId: string, callerId: number): boolean;
  dispose(): Promise<void>;
}

const defaultSpawn: MetalKernelSpawn = (executable, args, env) =>
  spawn(executable, [...args], { env, stdio: ["pipe", "pipe", "pipe"], windowsHide: true });

class Capture {
  #text = "";
  truncated = false;
  constructor(private readonly limit: number) {}
  push(chunk: Buffer | string) {
    if (this.#text.length >= this.limit) {
      this.truncated = true;
      return;
    }
    const next = this.#text + chunk.toString("utf8");
    if (next.length > this.limit) {
      this.#text = next.slice(0, this.limit);
      this.truncated = true;
    } else this.#text = next;
  }
  get text() {
    return this.#text;
  }
}

export function createMetalKernelRunner(options: MetalKernelRunnerOptions): MetalKernelRunner {
  const now = options.now ?? Date.now;
  const spawnProcess = options.spawnProcess ?? defaultSpawn;
  const hardTimeoutMs = options.hardTimeoutMs ?? METAL_KERNEL_HARD_TIMEOUT_MS;
  const killGraceMs = options.killGraceMs ?? METAL_KERNEL_KILL_GRACE_MS;
  let current: { readonly requestId: string; readonly callerId: number; readonly stop: (reason: "cancelled" | "timed_out") => void; readonly done: Promise<unknown> } | undefined;

  return {
    active: () => current !== undefined,
    cancel(requestId, callerId) {
      if (!current || current.requestId !== requestId || current.callerId !== callerId) return false;
      current.stop("cancelled");
      return true;
    },
    async dispose() {
      const running = current;
      if (!running) return;
      running.stop("cancelled");
      await running.done.catch(() => undefined);
    },
    async run(input) {
      if (!options.engineExecutable) throw new Error("This build does not include the Orvlet Engine, which runs Metal kernels.");
      if (current) throw new Error("A Metal kernel is already running. Wait for it to finish or cancel it.");
      const executable = options.engineExecutable;
      const startedAt = now();
      // No HOME and no credentials: a developer kernel never reads or writes the Engine's pipeline cache.
      const env: Record<string, string> = { PATH: options.env.PATH ?? "/usr/bin:/bin" };
      if (options.env.TMPDIR) env.TMPDIR = options.env.TMPDIR;
      const child = spawnProcess(executable, ["metal-kernel"], env);
      const result = new Capture(METAL_KERNEL_MAX_RESULT_CHARACTERS);
      const diagnostics = new Capture(METAL_KERNEL_MAX_DIAGNOSTIC_CHARACTERS);
      child.stdout.on("data", (chunk: Buffer) => result.push(chunk));
      child.stderr.on("data", (chunk: Buffer) => diagnostics.push(chunk));
      child.stdin.on("error", () => undefined);
      let stopReason: "cancelled" | "timed_out" | undefined;
      let killTimer: NodeJS.Timeout | undefined;
      const stop = (reason: "cancelled" | "timed_out") => {
        if (stopReason !== undefined || child.exitCode !== null || child.signalCode !== null) return;
        stopReason = reason;
        child.kill("SIGTERM");
        killTimer = setTimeout(() => child.kill("SIGKILL"), killGraceMs);
        killTimer.unref();
      };
      const hardTimer = setTimeout(() => stop("timed_out"), hardTimeoutMs);
      hardTimer.unref();
      const onAbort = () => stop("cancelled");
      if (input.signal?.aborted) onAbort();
      else input.signal?.addEventListener("abort", onAbort, { once: true });

      const done = new Promise<MetalKernelRunResult>((resolve) => {
        const finish = (exitCode: number | null, signal: NodeJS.Signals | null, spawnError?: Error) => {
          clearTimeout(hardTimer);
          if (killTimer) clearTimeout(killTimer);
          input.signal?.removeEventListener("abort", onAbort);
          if (spawnError) diagnostics.push(`${diagnostics.text ? "\n" : ""}Could not start the Engine: ${spawnError.message}`);
          const completed = !stopReason && !spawnError && exitCode === 0 && result.text.trim().length > 0;
          const status: MetalKernelRunResult["status"] = stopReason
            ?? (completed ? "completed" : exitCode === 124 ? "timed_out" : "failed");
          resolve({
            requestId: input.requestId,
            status,
            exitCode,
            signal,
            elapsedMs: Math.max(0, now() - startedAt),
            resultJson: status === "completed" ? result.text.trim() : "",
            resultTruncated: status === "completed" && result.truncated,
            diagnostics: diagnostics.text,
            diagnosticsTruncated: diagnostics.truncated,
          });
        };
        child.once("error", (error) => finish(null, null, error));
        child.once("close", (code, signal) => finish(code, signal));
      });
      current = { requestId: input.requestId, callerId: input.callerId, stop, done };
      child.stdin.end(input.request);
      return done.finally(() => {
        current = undefined;
      });
    },
  };
}
