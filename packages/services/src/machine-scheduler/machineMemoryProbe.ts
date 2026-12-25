// The machine scheduler's memory and swap reading (specs/machine-scheduler.md, "Memory and swap
// guard"): available = free + inactive + speculative pages of `vm_stat`, the same reading the
// coordinator's lane guard uses, plus `vm.swapusage`. One bounded child process each, taken only
// while the queue needs a decision; a reading that fails leaves the last one in place rather than
// admitting work blind.
import { execFile } from "node:child_process";
import os from "node:os";
import { parseSwapUsed } from "@orvlet/shared/doctor-hardware";
import type { MachineMemorySample } from "@orvlet/shared/machine-scheduler";

const PROBE_TIMEOUT_MS = 4_000;

export function parseVmStatAvailable(stdout: string, totalBytes: number): number {
  const pageSize = Number(/page size of (\d+) bytes/u.exec(stdout)?.[1] ?? 16_384);
  const pages = (label: string): number => {
    const match = new RegExp(`^${label}:\\s+(\\d+)\\.`, "mu").exec(stdout);
    return match ? Number(match[1]) : 0;
  };
  const available = (pages("Pages free") + pages("Pages inactive") + pages("Pages speculative")) * pageSize;
  return Math.max(0, Math.min(totalBytes, available));
}

export function parseSwapTotal(output: string | undefined): number {
  const match = /total\s*=\s*([\d.]+)([KMG])/u.exec(output ?? "");
  if (!match) return 0;
  const scale = { K: 1024, M: 1024 ** 2, G: 1024 ** 3 }[match[2] as "K" | "M" | "G"];
  return Math.round(Number(match[1]) * scale);
}

type Exec = (file: string, args: readonly string[]) => Promise<string>;

const defaultExec: Exec = (file, args) =>
  new Promise((resolve) => {
    execFile(file, [...args], { encoding: "utf8", timeout: PROBE_TIMEOUT_MS, maxBuffer: 512 * 1024 }, (error, stdout) => {
      resolve(error ? "" : String(stdout));
    });
  });

export type MachineMemoryProbe = () => Promise<MachineMemorySample>;

/** Reads one sample. Returns undefined only when the available reading itself failed. */
export function createMachineMemoryProbe(options: { exec?: Exec; totalBytes?: number; now?: () => number } = {}): MachineMemoryProbe {
  const exec = options.exec ?? defaultExec;
  const totalBytes = options.totalBytes ?? os.totalmem();
  const now = options.now ?? Date.now;
  return async () => {
    const [vmStat, swap] = await Promise.all([exec("/usr/bin/vm_stat", []), exec("/usr/sbin/sysctl", ["-n", "vm.swapusage"])]);
    if (!/Pages free:/u.test(vmStat)) throw new Error("vm_stat did not report free pages.");
    const availableBytes = parseVmStatAvailable(vmStat, totalBytes);
    return {
      availableBytes,
      totalBytes,
      swapUsedBytes: parseSwapUsed(swap) ?? 0,
      swapTotalBytes: parseSwapTotal(swap),
      sampledAt: now(),
    };
  };
}
