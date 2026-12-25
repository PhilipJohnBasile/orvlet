/**
 * `/doctor` → This Mac (specs/context-and-doctor.md, specs/apple-silicon-hardware-acceleration-m5max.md):
 * hardware facts for running local models, read on this machine only (`os`, and on macOS `sw_vers`,
 * `sysctl` and `pmset`; nothing runs as root and nothing is sent). Node only.
 */
import { execFile } from "node:child_process";
import { cpus, totalmem } from "node:os";
import {
  parseAppleSiliconBrandString,
  resolveAppleSiliconHardwareProfile,
  type AppleSiliconChipGenerationId,
  type AppleSiliconChipTier,
  type AppleSiliconHardwareProfile,
} from "./apple-silicon-hardware-profile.js";
import type { DoctorHardwareFacts } from "./session-doctor-runtime.js";

export interface EnrichedDoctorHardwareFacts extends DoctorHardwareFacts {
  readonly chipGeneration?: AppleSiliconChipGenerationId;
  readonly appleSiliconTier?: AppleSiliconChipTier;
  readonly hardwareAccelerationSummary?: string;
  readonly hardwareProfile?: AppleSiliconHardwareProfile;
}

function run(file: string, args: readonly string[]): Promise<string | undefined> {
  return new Promise((resolve) => {
    execFile(file, [...args], { timeout: 3_000, maxBuffer: 256 * 1024 }, (error, stdout) => {
      resolve(error ? undefined : String(stdout));
    });
  });
}

function parseOsMajor(osVersion: string | undefined): number | undefined {
  const match = /(\d+)(?:\.\d+)?/u.exec(osVersion ?? "");
  if (!match) return undefined;
  const major = Number(match[1]);
  return Number.isInteger(major) && major > 0 ? major : undefined;
}

function parseOptionalInt(raw: string | undefined): number | undefined {
  const trimmed = raw?.trim();
  if (!trimmed) return undefined;
  const parsed = Number(trimmed);
  return Number.isInteger(parsed) && parsed >= 0 ? parsed : undefined;
}

/** `vm.swapusage`: "total = 2048.00M  used = 1024.50M  free = ..." → bytes used. Pure. */
export function parseSwapUsed(output: string | undefined): number | undefined {
  const match = /used\s*=\s*([\d.]+)([KMG])/u.exec(output ?? "");
  if (!match) return undefined;
  const scale = { K: 1024, M: 1024 ** 2, G: 1024 ** 3 }[match[2] as "K" | "M" | "G"];
  return Math.round(Number(match[1]) * scale);
}

/** `pmset -g`: a `lowpowermode 1` line means Low Power Mode is on. Pure. */
export function parseLowPowerMode(output: string | undefined): boolean | undefined {
  const match = /^\s*lowpowermode\s+(\d)/mu.exec(output ?? "");
  return match ? match[1] === "1" : undefined;
}

/** Enriches macOS hardware facts with Apple Silicon generation, tier, and acceleration summary. Pure. */
export function enrichDoctorHardwareFacts(
  facts: DoctorHardwareFacts,
  topology?: { readonly pCoreCount?: number; readonly eCoreCount?: number },
): EnrichedDoctorHardwareFacts {
  if (facts.platform !== "darwin") return { ...facts };
  const parsedBrand = parseAppleSiliconBrandString(facts.chip ?? "");
  if (!facts.appleSilicon && !parsedBrand.generation.isAppleSilicon) {
    return { ...facts };
  }
  const osMajor = parseOsMajor(facts.osVersion);
  const hardwareProfile = resolveAppleSiliconHardwareProfile({
    brandString: facts.chip ?? "",
    physicalMemoryBytes: facts.memoryBytes,
    ...(osMajor !== undefined ? { osMajor } : {}),
    ...(topology?.pCoreCount !== undefined ? { pCoreCount: topology.pCoreCount } : {}),
    ...(topology?.eCoreCount !== undefined ? { eCoreCount: topology.eCoreCount } : {}),
  });
  return {
    ...facts,
    chipGeneration: hardwareProfile.generation.identifier,
    appleSiliconTier: hardwareProfile.tier,
    hardwareAccelerationSummary: hardwareProfile.summaryDescription,
    hardwareProfile,
  };
}

export async function readDoctorHardwareFacts(
  platform: NodeJS.Platform = process.platform,
): Promise<EnrichedDoctorHardwareFacts> {
  const cpu = cpus()[0]?.model?.trim();
  const memoryBytes = totalmem();
  if (platform !== "darwin") {
    return { platform, ...(cpu ? { chip: cpu } : {}), memoryBytes };
  }
  const [productVersion, memoryLevel, swap, power, arm64, perf0Cores, perf1Cores] = await Promise.all([
    run("/usr/bin/sw_vers", ["-productVersion"]),
    run("/usr/sbin/sysctl", ["-n", "kern.memorystatus_level"]),
    run("/usr/sbin/sysctl", ["-n", "vm.swapusage"]),
    run("/usr/bin/pmset", ["-g"]),
    run("/usr/sbin/sysctl", ["-n", "hw.optional.arm64"]),
    run("/usr/sbin/sysctl", ["-n", "hw.perflevel0.physicalcpu"]),
    run("/usr/sbin/sysctl", ["-n", "hw.perflevel1.physicalcpu"]),
  ]);
  const level = Number(memoryLevel?.trim());
  const swapUsed = parseSwapUsed(swap);
  const lowPower = parseLowPowerMode(power);
  const pCoreCount = parseOptionalInt(perf0Cores);
  const eCoreCount = parseOptionalInt(perf1Cores);
  return enrichDoctorHardwareFacts(
    {
      platform,
      ...(cpu ? { chip: cpu } : {}),
      memoryBytes,
      appleSilicon: arm64?.trim() === "1",
      ...(productVersion?.trim() ? { osVersion: `macOS ${productVersion.trim()}` } : {}),
      ...(Number.isFinite(level) && memoryLevel?.trim() ? { memoryFreePercent: level } : {}),
      ...(swapUsed !== undefined ? { swapUsedBytes: swapUsed } : {}),
      ...(lowPower !== undefined ? { lowPowerMode: lowPower } : {}),
    },
    {
      ...(pCoreCount !== undefined ? { pCoreCount } : {}),
      ...(eCoreCount !== undefined ? { eCoreCount } : {}),
    },
  );
}
