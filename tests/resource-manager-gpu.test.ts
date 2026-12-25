// Run with: pnpm exec tsx --test tests/resource-manager-gpu.test.ts
// specs/resource-manager-gpu-row-593.md: real Apple GPU counters stay distinct from shared RAM
// capacity, and unsupported or malformed readings remain explicitly unavailable.
import assert from "node:assert/strict";
import test from "node:test";
import {
  parseAppleGpuMemorySnapshot,
  sampleResourceManagerGpuMemory,
} from "../packages/desktop/src/main/resourceManagerGpuMemory.ts";
import { resourceUsageGpuMemorySnapshotSchema } from "../packages/shared/src/validation.ts";

const GiB = 1024 ** 3;
const sampledAt = 1_800_000_000_000;
const validIoreg = (entryId = "0x100000", active = 1 * GiB, allocated = 5 * GiB) => `
+-o AGXAcceleratorG17X <class AGXAcceleratorG17X, id ${entryId}>
{
  "gpu-core-count" = 40
  "IONameMatched" = "gpu,t6050"
  "model" = "Apple M5 Max"
  "PerformanceStatistics" = {
    "In use system memory" = ${active}
    "Alloc system memory" = ${allocated}
  }
}
`;

function availableSnapshot() {
  return parseAppleGpuMemorySnapshot(validIoreg(), 64 * GiB, sampledAt);
}

test("parses measured Apple GPU counters and uses hardware identity rather than entry address", () => {
  const first = parseAppleGpuMemorySnapshot(validIoreg("0x100000"), 64 * GiB, sampledAt);
  const second = parseAppleGpuMemorySnapshot(validIoreg("0x200000"), 64 * GiB, sampledAt + 1_000);

  assert.equal(first.status, "available");
  assert.equal(first.source, "macos-agx-ioregistry-best-effort");
  assert.equal(first.sampledAt, sampledAt);
  assert.equal(first.sharedSystemCapacityBytes, 64 * GiB);
  assert.deepEqual(first.devices[0], {
    status: "available",
    deviceId: "macos-agx:gpu%2Ct6050:Apple%20M5%20Max:40",
    model: "Apple M5 Max",
    coreCount: 40,
    activeBytes: GiB,
    allocatedBytes: 5 * GiB,
    unavailableReason: null,
  });
  assert.equal(first.devices[0]?.deviceId, second.devices[0]?.deviceId);
  assert.equal(second.sampledAt, sampledAt + 1_000);
});

test("keeps an unavailable GPU beside measured devices as a partial snapshot", () => {
  const output = `${validIoreg("0x100000")}\n+-o AGXAcceleratorG17Y <class AGXAcceleratorG17Y, id 0x200000>\n{\n  "gpu-core-count" = 8\n  "IONameMatched" = "gpu,t6041"\n  "model" = "Apple GPU B"\n}\n`;
  const snapshot = parseAppleGpuMemorySnapshot(output, 64 * GiB, sampledAt);

  assert.equal(snapshot.status, "partial");
  assert.equal(snapshot.unavailableReason, null);
  assert.equal(snapshot.devices.length, 2);
  assert.equal(snapshot.devices[0]?.status, "available");
  assert.equal(snapshot.devices[1]?.status, "unavailable");
  assert.equal(snapshot.devices[1]?.unavailableReason, "metrics-unavailable");
  assert.equal(snapshot.devices[1]?.activeBytes, null);
  assert.equal(snapshot.devices[1]?.allocatedBytes, null);
});

test("missing and ambiguous descriptors or counters never become zero readings", () => {
  const missingIdentity = validIoreg().replace('  "model" = "Apple M5 Max"\n', "");
  const identitySnapshot = parseAppleGpuMemorySnapshot(missingIdentity, 64 * GiB, sampledAt);
  assert.equal(identitySnapshot.status, "unavailable");
  assert.equal(identitySnapshot.devices[0]?.unavailableReason, "device-identity-unavailable");
  assert.equal(identitySnapshot.devices[0]?.activeBytes, null);

  const invalidCoreCount = validIoreg().replace('"gpu-core-count" = 40', '"gpu-core-count" = 0');
  const invalidIdentitySnapshot = parseAppleGpuMemorySnapshot(
    invalidCoreCount,
    64 * GiB,
    sampledAt,
  );
  assert.equal(invalidIdentitySnapshot.status, "unavailable");
  assert.equal(
    invalidIdentitySnapshot.devices[0]?.unavailableReason,
    "device-identity-unavailable",
  );

  const missingCounters = validIoreg().replace(/\s+"PerformanceStatistics"[\s\S]*?\n\}/u, "\n}");
  const metricsSnapshot = parseAppleGpuMemorySnapshot(missingCounters, 64 * GiB, sampledAt);
  assert.equal(metricsSnapshot.status, "unavailable");
  assert.equal(metricsSnapshot.devices[0]?.unavailableReason, "metrics-unavailable");
  assert.equal(metricsSnapshot.devices[0]?.allocatedBytes, null);

  const duplicate = `${validIoreg("0x100000")}\n${validIoreg("0x200000")}`;
  const duplicateSnapshot = parseAppleGpuMemorySnapshot(duplicate, 64 * GiB, sampledAt);
  assert.equal(duplicateSnapshot.status, "unavailable");
  assert.ok(
    duplicateSnapshot.devices.every(
      (device) => device.unavailableReason === "device-identity-unavailable",
    ),
  );
});

test("rejects inverted, over-capacity, and unrepresentable counters", () => {
  const inverted = parseAppleGpuMemorySnapshot(
    validIoreg("0x100000", 6 * GiB, 5 * GiB),
    64 * GiB,
    sampledAt,
  );
  const overCapacity = parseAppleGpuMemorySnapshot(
    validIoreg("0x100000", 1 * GiB, 65 * GiB),
    64 * GiB,
    sampledAt,
  );
  const unsafe = parseAppleGpuMemorySnapshot(
    validIoreg("0x100000", 1 * GiB, Number.MAX_SAFE_INTEGER + 1),
    64 * GiB,
    sampledAt,
  );

  for (const snapshot of [inverted, overCapacity, unsafe]) {
    assert.equal(snapshot.status, "unavailable");
    assert.equal(snapshot.devices[0]?.unavailableReason, "invalid-measurement");
    assert.equal(snapshot.devices[0]?.activeBytes, null);
    assert.equal(snapshot.devices[0]?.allocatedBytes, null);
  }
});

test("no device, noisy probe output, and invalid inputs are explicit unavailable states", () => {
  const noDevice = parseAppleGpuMemorySnapshot("", 64 * GiB, sampledAt);
  assert.equal(noDevice.unavailableReason, "no-supported-device");
  const malformed = parseAppleGpuMemorySnapshot(
    "ioreg returned an unrelated service tree",
    64 * GiB,
    sampledAt,
  );
  assert.equal(malformed.unavailableReason, "probe-failed");
  const invalidCapacity = parseAppleGpuMemorySnapshot(validIoreg(), Number.NaN, sampledAt);
  assert.equal(invalidCapacity.unavailableReason, "invalid-measurement");
  assert.ok(Number.isSafeInteger(invalidCapacity.sampledAt));
  const invalidTimestamp = parseAppleGpuMemorySnapshot(validIoreg(), 64 * GiB, -1);
  assert.equal(invalidTimestamp.unavailableReason, "invalid-measurement");
  assert.ok(Number.isSafeInteger(invalidTimestamp.sampledAt));
});

test("runtime schema rejects fabricated and contradictory readings", () => {
  const available = availableSnapshot();
  assert.equal(resourceUsageGpuMemorySnapshotSchema.safeParse(available).success, true);
  const device = available.devices[0]!;

  assert.equal(
    resourceUsageGpuMemorySnapshotSchema.safeParse({
      ...available,
      devices: [{ ...device, activeBytes: null }],
    }).success,
    false,
    "available rows require actual counters",
  );
  assert.equal(
    resourceUsageGpuMemorySnapshotSchema.safeParse({
      ...available,
      devices: [{ ...device, activeBytes: 6 * GiB }],
    }).success,
    false,
    "active memory cannot exceed allocated memory",
  );
  assert.equal(
    resourceUsageGpuMemorySnapshotSchema.safeParse({
      ...available,
      devices: [{ ...device, allocatedBytes: 65 * GiB }],
    }).success,
    false,
    "allocated memory cannot exceed shared system capacity",
  );
  assert.equal(
    resourceUsageGpuMemorySnapshotSchema.safeParse({
      ...available,
      devices: [device, { ...device }],
    }).success,
    false,
    "available device identities must be unique",
  );
  assert.equal(
    resourceUsageGpuMemorySnapshotSchema.safeParse({
      ...available,
      status: "unavailable",
      unavailableReason: "probe-failed",
    }).success,
    false,
    "snapshot status cannot contradict available device readings",
  );
});

test("unsupported platforms do not call the local macOS probe", async () => {
  let probeCalls = 0;
  const snapshot = await sampleResourceManagerGpuMemory(64 * GiB, {
    platform: "linux",
    now: () => sampledAt,
    readIoreg: async () => {
      probeCalls += 1;
      return validIoreg();
    },
  });

  assert.equal(probeCalls, 0);
  assert.equal(snapshot.status, "unavailable");
  assert.equal(snapshot.source, null);
  assert.equal(snapshot.sharedSystemCapacityBytes, null);
  assert.equal(snapshot.unavailableReason, "unsupported-platform");
});

test("sampler returns validated current readings and reports probe errors without stale data", async () => {
  let receivedSignal: AbortSignal | undefined;
  const controller = new AbortController();
  const sampled = await sampleResourceManagerGpuMemory(64 * GiB, {
    platform: "darwin",
    signal: controller.signal,
    now: () => sampledAt,
    readIoreg: async (signal) => {
      receivedSignal = signal;
      return validIoreg();
    },
  });
  assert.equal(receivedSignal, controller.signal);
  assert.equal(sampled.status, "available");
  assert.equal(sampled.sampledAt, sampledAt);

  const failed = await sampleResourceManagerGpuMemory(64 * GiB, {
    platform: "darwin",
    now: () => sampledAt,
    readIoreg: async () => {
      throw new Error("probe denied");
    },
  });
  assert.equal(failed.status, "unavailable");
  assert.equal(failed.unavailableReason, "probe-failed");
  assert.deepEqual(failed.devices, []);
});

test("sampler propagates cancellation instead of returning stale GPU counters", async () => {
  const controller = new AbortController();
  controller.abort(new Error("window sampling stopped"));
  let probeCalls = 0;

  await assert.rejects(
    sampleResourceManagerGpuMemory(64 * GiB, {
      platform: "darwin",
      signal: controller.signal,
      now: () => sampledAt,
      readIoreg: async () => {
        probeCalls += 1;
        return validIoreg();
      },
    }),
  );
  assert.equal(probeCalls, 0);
});
