import { ProgramKernel } from "../run-code/program-runner.js";
import { RUN_CODE_KERNEL_IDLE_MS, RUN_CODE_KERNELS_PER_SESSION } from "./run-code-contracts.js";

export const kernelsBySession = new Map<string, Map<string, ProgramKernel>>();
let kernelSweep: ReturnType<typeof setInterval> | null = null;

function sweepIdleKernels(now = Date.now()): void {
  for (const [session, kernels] of kernelsBySession) {
    for (const [name, kernel] of kernels) {
      if (now - kernel.lastUsed > RUN_CODE_KERNEL_IDLE_MS || !kernel.alive) {
        kernel.end();
        kernels.delete(name);
      }
    }
    if (kernels.size === 0) kernelsBySession.delete(session);
  }
  if (kernelsBySession.size === 0 && kernelSweep) {
    clearInterval(kernelSweep);
    kernelSweep = null;
  }
}

export function kernelFor(sessionId: string, name: string, reset: boolean, create: () => ProgramKernel): ProgramKernel {
  let kernels = kernelsBySession.get(sessionId);
  if (!kernels) {
    kernels = new Map();
    kernelsBySession.set(sessionId, kernels);
  }
  let kernel = kernels.get(name);
  if (kernel && reset) {
    kernel.end();
    kernels.delete(name);
    kernel = undefined;
  }
  if (!kernel) {
    if (kernels.size >= RUN_CODE_KERNELS_PER_SESSION) {
      const oldest = [...kernels.entries()].sort((left, right) => left[1].lastUsed - right[1].lastUsed)[0]!;
      oldest[1].end();
      kernels.delete(oldest[0]);
    }
    kernel = create();
    kernels.set(name, kernel);
  }
  if (!kernelSweep) {
    kernelSweep = setInterval(() => sweepIdleKernels(), 60_000);
    kernelSweep.unref?.();
  }
  return kernel;
}

/** Ends a session's kernels at once (the session closed). */
export function endRunCodeKernelsForSession(sessionId: string): void {
  const kernels = kernelsBySession.get(sessionId);
  if (!kernels) return;
  for (const kernel of kernels.values()) kernel.end();
  kernelsBySession.delete(sessionId);
  sweepIdleKernels();
}

/** Ends every kernel (tests, and a runtime that shuts down). */
export function endAllRunCodeKernels(): void {
  for (const kernels of kernelsBySession.values()) for (const kernel of kernels.values()) kernel.end();
  kernelsBySession.clear();
  sweepIdleKernels();
}
