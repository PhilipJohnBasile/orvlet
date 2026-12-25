import { execFile } from "node:child_process";
import type {
  ResourceUsageGpuMemoryDevice,
  ResourceUsageGpuMemorySnapshot,
  ResourceUsageGpuMemoryUnavailableReason,
} from "@orvlet/shared";
import { resourceUsageGpuMemorySnapshotSchema } from "@orvlet/shared";

const IOREG_PATH = "/usr/sbin/ioreg";
const IOREG_TIMEOUT_MS = 900;
const IOREG_MAX_BUFFER_BYTES = 1024 * 1024;
const GPU_MEMORY_SOURCE = "macos-agx-ioregistry-best-effort" as const;

interface AppleGpuRecord {
  className: string;
  block: string;
}

export interface ResourceManagerGpuMemoryOptions {
  platform?: NodeJS.Platform;
  signal?: AbortSignal;
  readIoreg?: (signal?: AbortSignal) => Promise<string>;
  now?: () => number;
}

function unavailableSnapshot(
  sampledAt: number,
  reason: ResourceUsageGpuMemoryUnavailableReason,
): ResourceUsageGpuMemorySnapshot {
  return resourceUsageGpuMemorySnapshotSchema.parse({
    status: "unavailable",
    sampledAt,
    source: null,
    sharedSystemCapacityBytes: null,
    unavailableReason: reason,
    devices: [],
  });
}

function readIoreg(signal?: AbortSignal): Promise<string> {
  signal?.throwIfAborted();
  return new Promise((resolve, reject) => {
    execFile(
      IOREG_PATH,
      ["-r", "-d", "1", "-c", "AGXAccelerator", "-l", "-w", "0"],
      {
        encoding: "utf8",
        maxBuffer: IOREG_MAX_BUFFER_BYTES,
        timeout: IOREG_TIMEOUT_MS,
        ...(signal ? { signal } : {}),
      },
      (error, stdout) => {
        if (error) reject(error);
        else resolve(stdout);
      },
    );
  });
}

function readPropertyString(block: string, name: string): string | null {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
  const match = block.match(new RegExp(`^\\s*"${escaped}"\\s*=\\s*"([^"\\r\\n]+)"\\s*$`, "mu"));
  return match?.[1]?.trim() || null;
}

function readPropertyInteger(block: string, name: string): number | null {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
  const match = block.match(
    new RegExp(`^\\s*"${escaped}"\\s*=\\s*(0x[0-9a-f]+|[0-9]+)\\s*$`, "imu"),
  );
  if (!match?.[1]) return null;
  try {
    const value = BigInt(match[1]);
    if (value < 0n || value > BigInt(Number.MAX_SAFE_INTEGER)) return null;
    return Number(value);
  } catch {
    return null;
  }
}

function readStatisticInteger(
  statistics: string,
  name: string,
): { value: number | null; invalid: boolean } {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
  const match = statistics.match(new RegExp(`"${escaped}"\\s*=\\s*([^,\\n}\\r]+)`, "iu"));
  if (!match?.[1]) return { value: null, invalid: false };
  const raw = match[1].trim();
  if (!/^(?:0x[0-9a-f]+|[0-9]+)$/iu.test(raw)) return { value: null, invalid: true };
  try {
    const value = BigInt(raw);
    if (value < 0n || value > BigInt(Number.MAX_SAFE_INTEGER))
      return { value: null, invalid: true };
    return { value: Number(value), invalid: false };
  } catch {
    return { value: null, invalid: true };
  }
}

function appleGpuRecords(output: string): AppleGpuRecord[] {
  const headers = [...output.matchAll(/^\+-o\s+\S+\s+<class\s+([^,>]+)[^\n]*$/gmu)];
  return headers.map((header, index) => {
    const start = header.index ?? 0;
    const nextStart = headers[index + 1]?.index ?? output.length;
    return {
      className: header[1]?.trim() ?? "",
      block: output.slice(start, nextStart),
    };
  });
}

function unavailableDevice(
  reason: ResourceUsageGpuMemoryUnavailableReason,
  details: Partial<Pick<ResourceUsageGpuMemoryDevice, "deviceId" | "model" | "coreCount">> = {},
): ResourceUsageGpuMemoryDevice {
  return {
    status: "unavailable",
    deviceId: details.deviceId ?? null,
    model: details.model ?? null,
    coreCount: details.coreCount ?? null,
    activeBytes: null,
    allocatedBytes: null,
    unavailableReason: reason,
  };
}

function snapshotStatus(
  devices: ResourceUsageGpuMemoryDevice[],
): ResourceUsageGpuMemorySnapshot["status"] {
  const availableCount = devices.filter((device) => device.status === "available").length;
  if (availableCount === 0) return "unavailable";
  if (availableCount < devices.length) return "partial";
  return "available";
}

/** Parses the local, undocumented Apple GPU memory fields without treating missing values as zero. */
export function parseAppleGpuMemorySnapshot(
  output: string,
  sharedSystemCapacityBytes: number,
  sampledAt: number,
): ResourceUsageGpuMemorySnapshot {
  const validSampledAt = Number.isSafeInteger(sampledAt) && sampledAt >= 0 ? sampledAt : Date.now();
  if (
    !Number.isSafeInteger(sharedSystemCapacityBytes) ||
    sharedSystemCapacityBytes <= 0 ||
    !Number.isSafeInteger(sampledAt) ||
    sampledAt < 0
  ) {
    return unavailableSnapshot(validSampledAt, "invalid-measurement");
  }

  const records = appleGpuRecords(output);
  if (records.length === 0) {
    return resourceUsageGpuMemorySnapshotSchema.parse({
      status: "unavailable",
      sampledAt,
      source: GPU_MEMORY_SOURCE,
      sharedSystemCapacityBytes: null,
      unavailableReason: output.trim() ? "probe-failed" : "no-supported-device",
      devices: [],
    });
  }
  if (records.length > 16) return unavailableSnapshot(sampledAt, "invalid-measurement");

  const descriptors = records.map(({ block }) => {
    const model = readPropertyString(block, "model");
    const matchName = readPropertyString(block, "IONameMatched");
    const parsedCoreCount = readPropertyInteger(block, "gpu-core-count");
    const coreCount =
      parsedCoreCount !== null && parsedCoreCount > 0 && parsedCoreCount <= 10_000
        ? parsedCoreCount
        : null;
    const deviceId =
      model && matchName && coreCount !== null
        ? `macos-agx:${encodeURIComponent(matchName)}:${encodeURIComponent(model)}:${coreCount}`
        : null;
    return { model, matchName, coreCount, deviceId };
  });
  const duplicateIds = new Set<string>();
  const seenIds = new Set<string>();
  for (const descriptor of descriptors) {
    if (!descriptor.deviceId) continue;
    if (seenIds.has(descriptor.deviceId)) duplicateIds.add(descriptor.deviceId);
    seenIds.add(descriptor.deviceId);
  }

  const devices = records.map(({ className, block }, index): ResourceUsageGpuMemoryDevice => {
    const descriptor = descriptors[index];
    if (!descriptor?.deviceId || !descriptor.model || descriptor.coreCount === null) {
      return unavailableDevice("device-identity-unavailable", {
        model: descriptor?.model,
        coreCount: descriptor?.coreCount,
      });
    }
    if (duplicateIds.has(descriptor.deviceId)) {
      return unavailableDevice("device-identity-unavailable", {
        model: descriptor.model,
        coreCount: descriptor.coreCount,
      });
    }

    const statisticsMatch = block.match(/^\s*"PerformanceStatistics"\s*=\s*\{([\s\S]*?)\}\s*$/mu);
    if (!statisticsMatch?.[1]) {
      return unavailableDevice("metrics-unavailable", descriptor);
    }
    const active = readStatisticInteger(statisticsMatch[1], "In use system memory");
    const allocated = readStatisticInteger(statisticsMatch[1], "Alloc system memory");
    if (active.invalid || allocated.invalid) {
      return unavailableDevice("invalid-measurement", descriptor);
    }
    if (active.value === null || allocated.value === null) {
      return unavailableDevice("metrics-unavailable", descriptor);
    }
    const activeBytes = active.value;
    const allocatedBytes = allocated.value;
    if (
      activeBytes > allocatedBytes ||
      allocatedBytes > sharedSystemCapacityBytes ||
      !className.startsWith("AGXAccelerator")
    ) {
      return unavailableDevice("invalid-measurement", descriptor);
    }
    return {
      status: "available",
      deviceId: descriptor.deviceId,
      model: descriptor.model,
      coreCount: descriptor.coreCount,
      activeBytes,
      allocatedBytes,
      unavailableReason: null,
    };
  });
  const availableCount = devices.filter((device) => device.status === "available").length;
  const status = snapshotStatus(devices);
  const unavailableReason =
    availableCount > 0
      ? null
      : devices.every((device) => device.unavailableReason === "device-identity-unavailable")
        ? "device-identity-unavailable"
        : devices.every((device) => device.unavailableReason === "metrics-unavailable")
          ? "metrics-unavailable"
          : "invalid-measurement";

  return resourceUsageGpuMemorySnapshotSchema.parse({
    status,
    sampledAt,
    source: GPU_MEMORY_SOURCE,
    sharedSystemCapacityBytes,
    unavailableReason,
    devices,
  });
}

/** Samples only when called by the active Resource Manager snapshot path. */
export async function sampleResourceManagerGpuMemory(
  sharedSystemCapacityBytes: number,
  options: ResourceManagerGpuMemoryOptions = {},
): Promise<ResourceUsageGpuMemorySnapshot> {
  const requestedSampledAt = (options.now ?? Date.now)();
  const sampledAt =
    Number.isSafeInteger(requestedSampledAt) && requestedSampledAt >= 0
      ? requestedSampledAt
      : Date.now();
  const platform = options.platform ?? process.platform;
  if (platform !== "darwin") return unavailableSnapshot(sampledAt, "unsupported-platform");
  if (
    !Number.isSafeInteger(requestedSampledAt) ||
    requestedSampledAt < 0 ||
    !Number.isSafeInteger(sharedSystemCapacityBytes) ||
    sharedSystemCapacityBytes <= 0
  ) {
    return unavailableSnapshot(sampledAt, "invalid-measurement");
  }

  options.signal?.throwIfAborted();
  try {
    const output = await (options.readIoreg ?? readIoreg)(options.signal);
    options.signal?.throwIfAborted();
    return parseAppleGpuMemorySnapshot(output, sharedSystemCapacityBytes, sampledAt);
  } catch {
    options.signal?.throwIfAborted();
    return unavailableSnapshot(sampledAt, "probe-failed");
  }
}
