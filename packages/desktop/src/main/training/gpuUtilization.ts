import { execFile } from "node:child_process";

/**
 * Memory-profiler readings Main takes only while a fine-tune runs (specs/train-and-export.md,
 * "Memory profiler"): the GPU's "Device Utilization %" from IOKit's accelerator statistics
 * (`/usr/sbin/ioreg`) and macOS's available-memory level (`/usr/sbin/sysctl`), each without a shell
 * and with a 2 s limit. A reading that fails returns its reason, which the job keeps.
 */
export type GpuUtilizationSampler = () => Promise<number | undefined | { readonly error: string }>;

const IOREG = "/usr/sbin/ioreg";

/** The highest "Device Utilization %" in `ioreg -c IOAccelerator` output (one entry per GPU). */
export function parseGpuUtilization(text: string): number | undefined {
  let best: number | undefined;
  for (const match of text.matchAll(/"Device Utilization %"\s*=\s*(\d{1,3})/gu)) {
    const value = Number(match[1]);
    if (Number.isFinite(value) && value >= 0 && value <= 100) best = Math.max(best ?? 0, value);
  }
  return best;
}

/** A reading, or why there is none (kept on the job as a profiler failure, specs/train-and-export.md). */
export const sampleGpuUtilization: GpuUtilizationSampler = () =>
  new Promise((resolve) => {
    if (process.platform !== "darwin") return resolve({ error: "GPU utilization is read from IOKit, which exists only on macOS." });
    execFile(IOREG, ["-r", "-d", "1", "-w", "0", "-c", "IOAccelerator"], { timeout: 2000, maxBuffer: 1 << 20, env: {} }, (error, stdout) => {
      if (error) return resolve({ error: `ioreg failed: ${error.killed ? "timed out after 2 s" : error.message}` });
      const value = parseGpuUtilization(String(stdout));
      resolve(value ?? { error: "IOKit published no Device Utilization % for this GPU." });
    });
  });

/** `kern.memorystatus_level`: the percent of memory macOS considers available (memory profiler). */
export function parseAvailableMemoryPercent(text: string): number | undefined {
  const trimmed = text.trim();
  if (!/^\d{1,3}$/u.test(trimmed)) return undefined;
  const value = Number(trimmed);
  return value <= 100 ? value : undefined;
}

export type AvailableMemorySampler = () => Promise<number | { readonly error: string }>;

export const sampleAvailableMemoryPercent: AvailableMemorySampler = () =>
  new Promise((resolve) => {
    if (process.platform !== "darwin") return resolve({ error: "Memory pressure is read from kern.memorystatus_level, which exists only on macOS." });
    execFile("/usr/sbin/sysctl", ["-n", "kern.memorystatus_level"], { timeout: 2000, maxBuffer: 1 << 12, env: {} }, (error, stdout) => {
      if (error) return resolve({ error: `sysctl failed: ${error.killed ? "timed out after 2 s" : error.message}` });
      resolve(parseAvailableMemoryPercent(String(stdout)) ?? { error: "sysctl kern.memorystatus_level returned no percentage." });
    });
  });
