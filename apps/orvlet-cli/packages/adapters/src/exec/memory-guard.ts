// Memory cap for agent-run shell commands (specs/command-sandbox.md, "Shell memory limit"; row 1845).
// Opt-in: a limit in MB stops a command whose process tree grows past it, and idle background
// commands are stopped when the machine is under memory pressure. Both end with a notice.

import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { freemem, totalmem } from "node:os";
import { readFile } from "node:fs/promises";

const execFileAsync = promisify(execFile);

export const MEMORY_SAMPLE_INTERVAL_MS = 2_000;
/** A background command that wrote nothing for this long counts as idle. */
export const IDLE_BACKGROUND_MS = 5 * 60_000;
export const MEMORY_PRESSURE_CHECK_MS = 30_000;
/** Free memory below this share of the total counts as pressure. */
export const MEMORY_PRESSURE_FREE_SHARE = 0.1;

export type ProcessTreeRssSampler = (rootPid: number) => Promise<number | undefined>;

/** Parses `ps -axo pid=,ppid=,rss=` and sums the RSS (KiB) of the root and its descendants, in MB. */
export function sumTreeRssMb(table: string, rootPid: number): number | undefined {
  const children = new Map<number, number[]>();
  const rss = new Map<number, number>();
  for (const line of table.split("\n")) {
    const match = /^\s*(\d+)\s+(\d+)\s+(\d+)\s*$/u.exec(line);
    if (!match) continue;
    const pid = Number(match[1]);
    const parent = Number(match[2]);
    rss.set(pid, Number(match[3]));
    children.set(parent, [...(children.get(parent) ?? []), pid]);
  }
  if (!rss.has(rootPid)) return undefined;
  let kib = 0;
  const seen = new Set<number>();
  const queue = [rootPid];
  while (queue.length > 0) {
    const pid = queue.pop()!;
    if (seen.has(pid)) continue;
    seen.add(pid);
    kib += rss.get(pid) ?? 0;
    queue.push(...(children.get(pid) ?? []));
  }
  return kib / 1024;
}

/** The default sampler: the process table from `ps` (POSIX); undefined when it cannot be read. */
export const sampleProcessTreeRssMb: ProcessTreeRssSampler = async (rootPid) => {
  if (process.platform === "win32") return undefined;
  try {
    const { stdout } = await execFileAsync("ps", ["-axo", "pid=,ppid=,rss="], { timeout: 1_500, maxBuffer: 8 * 1024 * 1024 });
    return sumTreeRssMb(stdout, rootPid);
  } catch {
    return undefined;
  }
};

export interface MemoryGuardHandle {
  stop(): void;
}

/**
 * Samples the command's process tree and calls `onExceeded` once with the observed MB when it is
 * above `limitMb`. A sample that cannot be taken is skipped (the guard never kills on a guess).
 */
export function startMemoryGuard(options: {
  rootPid: number;
  limitMb: number;
  onExceeded: (usedMb: number) => void;
  sample?: ProcessTreeRssSampler;
  intervalMs?: number;
}): MemoryGuardHandle {
  const sample = options.sample ?? sampleProcessTreeRssMb;
  let running = false;
  let done = false;
  const timer = setInterval(() => {
    if (running || done) return;
    running = true;
    void sample(options.rootPid)
      .then((usedMb) => {
        if (done || usedMb === undefined || usedMb <= options.limitMb) return;
        done = true;
        clearInterval(timer);
        options.onExceeded(usedMb);
      })
      .catch(() => undefined)
      .finally(() => {
        running = false;
      });
  }, options.intervalMs ?? MEMORY_SAMPLE_INTERVAL_MS);
  timer.unref?.();
  return {
    stop() {
      done = true;
      clearInterval(timer);
    },
  };
}

/**
 * Starts the guard for a request that asked for a memory limit (row 1845), or returns undefined.
 * `onExceeded` gets the notice for the transcript.
 */
export function startRequestMemoryGuard(input: {
  limitMb: number | undefined;
  pid: number | undefined;
  options?: { sample?: ProcessTreeRssSampler; sampleIntervalMs?: number } | undefined;
  onExceeded: (notice: string) => void;
}): MemoryGuardHandle | undefined {
  if (input.limitMb === undefined || input.limitMb <= 0 || input.pid === undefined) return undefined;
  const limitMb = input.limitMb;
  return startMemoryGuard({
    rootPid: input.pid,
    limitMb,
    ...(input.options?.sample ? { sample: input.options.sample } : {}),
    ...(input.options?.sampleIntervalMs ? { intervalMs: input.options.sampleIntervalMs } : {}),
    onExceeded: (usedMb) => input.onExceeded(memoryLimitNotice(usedMb, limitMb)),
  });
}

/** The result of a command the guard stopped: failed, with the notice as its error. */
export function memoryStoppedResult<T extends { status: string; cancelled: boolean; error?: unknown }>(result: T, notice: string): T {
  return { ...result, status: "failed", cancelled: false, error: { type: "memory_limit", message: notice } };
}

export function memoryLimitNotice(usedMb: number, limitMb: number): string {
  return `Command stopped: its processes used ${Math.round(usedMb)} MB of memory, over the ${limitMb} MB limit set in Settings > Command sandbox. Reduce parallelism (for example make -j2) or ask the user to raise the limit.`;
}

export const IDLE_REAP_NOTICE =
  "Background command stopped: it had written no output for 5 minutes and this Mac is low on memory (Settings > Command sandbox > Shell memory limit). Start it again when it is needed.";

/** Whether free memory is low: `memory_pressure` on macOS, MemAvailable on Linux, the OS counters elsewhere. */
export async function isMemoryPressureHigh(): Promise<boolean> {
  try {
    if (process.platform === "darwin") {
      const { stdout } = await execFileAsync("/usr/bin/memory_pressure", ["-Q"], { timeout: 3_000 });
      const free = /free percentage:\s*(\d+)%/iu.exec(stdout);
      if (free) return Number(free[1]) < MEMORY_PRESSURE_FREE_SHARE * 100;
    } else if (process.platform === "linux") {
      const meminfo = await readFile("/proc/meminfo", "utf8");
      const available = /MemAvailable:\s+(\d+) kB/u.exec(meminfo);
      const total = /MemTotal:\s+(\d+) kB/u.exec(meminfo);
      if (available && total) return Number(available[1]) / Number(total[1]) < MEMORY_PRESSURE_FREE_SHARE;
    }
  } catch {
    // fall through to the counters
  }
  return freemem() / totalmem() < MEMORY_PRESSURE_FREE_SHARE;
}
