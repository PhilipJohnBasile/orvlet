// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Run with: pnpm exec tsx --test packages/shared/test/appleSiliconHardwareProfile.test.ts

import assert from "node:assert/strict";
import test from "node:test";
import {
  APPLE_SILICON_GIB,
  buildOrvletEngineHardwareEnv,
  clampSpeculativeDraftTokens,
  classifyAppleSiliconMemoryTier,
  isMoE8EFastPathPreserved,
  parseAppleSiliconBrandString,
  resolveAppleSiliconHardwareProfile,
  resolvePreferMetalIO,
} from "../src/apple-silicon-hardware-profile.js";
import { enrichDoctorHardwareFacts, readDoctorHardwareFacts } from "../src/doctor-hardware.js";

const GIB = APPLE_SILICON_GIB;

test("brand string parser handles M1-M# generations, tiers, annotations, and unknown CPUs", () => {
  assert.deepEqual(parseAppleSiliconBrandString("Apple M1"), {
    generation: {
      kind: "m1",
      identifier: "m1",
      displayName: "M1",
      generationNumber: 1,
      isAppleSilicon: true,
      isApple9OrNewer: false,
      isApple10OrNewer: false,
    },
    tier: "base",
  });

  const m5Max = parseAppleSiliconBrandString("Apple M5 Max (40-core GPU)");
  assert.equal(m5Max.generation.kind, "m5");
  assert.equal(m5Max.generation.identifier, "m5");
  assert.equal(m5Max.generation.isApple10OrNewer, true);
  assert.equal(m5Max.tier, "max");

  const m6Max = parseAppleSiliconBrandString("Apple M6 Max");
  assert.equal(m6Max.generation.kind, "mNext");
  assert.equal(m6Max.generation.identifier, "m6");
  assert.equal(m6Max.generation.generationNumber, 6);
  assert.equal(m6Max.generation.isApple10OrNewer, true);
  assert.equal(m6Max.tier, "max");

  const m7Ultra = parseAppleSiliconBrandString("M7 Ultra");
  assert.equal(m7Ultra.generation.kind, "mNext");
  assert.equal(m7Ultra.generation.identifier, "m7");
  assert.equal(m7Ultra.tier, "ultra");

  const customSuffix = parseAppleSiliconBrandString("Apple M5 Custom");
  assert.equal(customSuffix.generation.identifier, "m5");
  assert.equal(customSuffix.tier, "unknown");

  for (const invalid of ["", "Intel(R) Core(TM) i9-9980HK", "Apple A18 Pro", "AMD EPYC 9654", "Apple M0"]) {
    const parsed = parseAppleSiliconBrandString(invalid);
    assert.equal(parsed.generation.kind, "unknown");
    assert.equal(parsed.generation.isAppleSilicon, false);
    assert.equal(parsed.tier, "unknown");
  }
});

test("M1 16 GB, M2 Pro 32 GB, M3 Max 64 GB, and M4 Max 128 GB match Swift parity", () => {
  const m1 = resolveAppleSiliconHardwareProfile({
    brandString: "Apple M1",
    physicalMemoryBytes: 16 * GIB,
    supportsApple10: false,
    supportsMetal4: false,
    gpuCoreCount: 8,
    pCoreCount: 4,
    eCoreCount: 4,
  });
  assert.equal(m1.generation.identifier, "m1");
  assert.equal(m1.tier, "base");
  assert.equal(m1.memoryTier, "gb16");
  assert.equal(m1.isM5Max128GBFlagship, false);
  assert.equal(m1.safeWorkingSetCeilingBytes, 12 * GIB);
  assert.equal(m1.reservedSystemBytes, 4 * GIB);
  assert.equal(m1.primaryModelSlotBytes, 11 * GIB);
  assert.equal(m1.pinnedSidecarSlotBytes, 0);
  assert.equal(m1.warmPrefixCacheBytes, 0);
  assert.equal(m1.metalScratchReserveBytes, 1 * GIB);
  assert.equal(m1.preferMetalIOByDefault, false);
  assert.equal(m1.keepCacheInRAM, false);
  assert.equal(m1.prefillChunkSize, 512);
  assert.equal(m1.speculativeDraftDefaultTokens, 4);
  assert.equal(m1.speculativeDraftMaxTokens, 6);
  assert.equal(m1.routing.primaryLLMBackend, "metal3");
  assert.equal(m1.routing.cpuMatrixUnit, "amx");
  assert.equal(m1.routing.proResHardwareDecodeSupported, false);

  const m2Pro = resolveAppleSiliconHardwareProfile({
    brandString: "Apple M2 Pro",
    physicalMemoryBytes: 32 * GIB,
    recommendedWorkingSetBytes: 24 * GIB,
    supportsApple10: false,
    supportsMetal4: false,
  });
  assert.equal(m2Pro.memoryTier, "gb32-36");
  assert.equal(m2Pro.safeWorkingSetCeilingBytes, 24 * GIB);
  assert.equal(m2Pro.primaryModelSlotBytes, 16 * GIB);
  assert.equal(m2Pro.pinnedSidecarSlotBytes, 3 * GIB);
  assert.equal(m2Pro.warmPrefixCacheBytes, 3 * GIB);
  assert.equal(m2Pro.metalScratchReserveBytes, 2 * GIB);
  assert.equal(m2Pro.preferMetalIOByDefault, false);
  assert.equal(m2Pro.keepCacheInRAM, true);
  assert.equal(m2Pro.prefillChunkSize, 1024);
  assert.equal(m2Pro.routing.proResHardwareDecodeSupported, true);

  const m3Max = resolveAppleSiliconHardwareProfile({
    brandString: "Apple M3 Max",
    physicalMemoryBytes: 64 * GIB,
    supportsApple10: false,
    supportsMetal4: true,
  });
  assert.equal(m3Max.memoryTier, "gb48-64");
  assert.equal(m3Max.safeWorkingSetCeilingBytes, 48 * GIB);
  assert.equal(m3Max.primaryModelSlotBytes, 34 * GIB);
  assert.equal(m3Max.pinnedSidecarSlotBytes, 4 * GIB);
  assert.equal(m3Max.warmPrefixCacheBytes, 8 * GIB);
  assert.equal(m3Max.metalScratchReserveBytes, 2 * GIB);
  assert.equal(m3Max.preferMetalIOByDefault, true);
  assert.equal(m3Max.supportsMetal4, true);
  assert.equal(m3Max.supportsApple10NAX, false);
  assert.equal(m3Max.routing.primaryLLMBackend, "metal4");
  assert.equal(m3Max.routing.cpuMatrixUnit, "amx");
  assert.equal(m3Max.speculativeDraftDefaultTokens, 5);
  assert.equal(m3Max.speculativeDraftMaxTokens, 8);

  const m4Max128 = resolveAppleSiliconHardwareProfile({
    brandString: "Apple M4 Max",
    physicalMemoryBytes: 128 * GIB,
    recommendedWorkingSetBytes: 112 * GIB,
    supportsApple10: false,
    supportsMetal4: true,
  });
  assert.equal(m4Max128.isM5Max128GBFlagship, false);
  assert.equal(m4Max128.safeWorkingSetCeilingBytes, 96 * GIB);
  assert.equal(m4Max128.primaryModelSlotBytes, 72 * GIB);
  assert.equal(m4Max128.pinnedSidecarSlotBytes, 4 * GIB);
  assert.equal(m4Max128.warmPrefixCacheBytes, 16 * GIB);
  assert.equal(m4Max128.metalScratchReserveBytes, 4 * GIB);
  assert.equal(m4Max128.supportsApple10NAX, false);
  assert.equal(m4Max128.routing.cpuMatrixUnit, "sme");
  assert.equal(m4Max128.speculativeDraftDefaultTokens, 5);
  assert.equal(m4Max128.speculativeDraftMaxTokens, 8);
});

test("flagship Apple M5 Max 128 GB profile enforces exact UMA co-residency, NAX moe8e, and env tuning", () => {
  const flagship = resolveAppleSiliconHardwareProfile({
    brandString: "Apple M5 Max",
    physicalMemoryBytes: 128 * GIB,
    recommendedWorkingSetBytes: 127_926_272_000,
    supportsApple10: true,
    supportsMetal4: true,
    gpuCoreCount: 40,
    pCoreCount: 6,
    eCoreCount: 12,
  });

  assert.equal(flagship.isM5Max128GBFlagship, true);
  assert.equal(flagship.generation.identifier, "m5");
  assert.equal(flagship.tier, "max");
  assert.equal(flagship.memoryTier, "gb128");
  assert.equal(flagship.physicalMemoryBytes, 128 * GIB);
  assert.equal(flagship.safeWorkingSetCeilingBytes, 96 * GIB);
  assert.equal(flagship.reservedSystemBytes, 32 * GIB);
  assert.equal(flagship.primaryModelSlotBytes, 72 * GIB);
  assert.equal(flagship.pinnedSidecarSlotBytes, 4 * GIB);
  assert.equal(flagship.warmPrefixCacheBytes, 16 * GIB);
  assert.equal(flagship.metalScratchReserveBytes, 4 * GIB);
  assert.equal(
    flagship.primaryModelSlotBytes +
      flagship.pinnedSidecarSlotBytes +
      flagship.warmPrefixCacheBytes +
      flagship.metalScratchReserveBytes,
    flagship.safeWorkingSetCeilingBytes,
  );

  assert.equal(flagship.supportsApple10, true);
  assert.equal(flagship.supportsMetal4, true);
  assert.equal(flagship.supportsApple10NAX, true);
  assert.equal(flagship.supportsMoE8EFastPath, true);
  assert.equal(flagship.requiresFrozenQ4SharedExpertForMoE8E, true);
  assert.equal(flagship.preferMetalIOByDefault, true);
  assert.equal(flagship.keepCacheInRAM, true);
  assert.equal(flagship.prefillChunkSize, 1024);
  assert.equal(flagship.speculativeDraftDefaultTokens, 6);
  assert.equal(flagship.speculativeDraftMaxTokens, 12);
  assert.equal(flagship.residencyRefreshIntervalMs, 1000);

  assert.deepEqual(flagship.routing, {
    primaryLLMBackend: "metal4-nax",
    aneComputeUnit: "cpuAndNeuralEngine",
    aneOffloadEnabled: true,
    cpuMatrixUnit: "sme2",
    accelerateCPUEnabled: true,
    videoToolboxDecodeEnabled: true,
    proResHardwareDecodeSupported: true,
    interactiveStreamQoS: "userInteractive",
    backgroundIndexingQoS: "utility",
  });

  assert.deepEqual(buildOrvletEngineHardwareEnv(flagship), {
    ORVLET_ENGINE_METAL_IO: "1",
    MLX_METAL_RESIDENCY_REFRESH_INTERVAL_MS: "1000",
    ORVLET_ENGINE_PREFILL_CHUNK_SIZE: "1024",
    ORVLET_ENGINE_SPEC_MAX_DRAFT_TOKENS: "12",
    ORVLET_ENGINE_KEEP_CACHE_IN_RAM: "1",
    ORVLET_ENGINE_ANE_OFFLOAD: "1",
    ORVLET_ENGINE_WIRED_LIMIT_BYTES: "103079215104",
  });
  assert.match(flagship.summaryDescription, /Apple M5 Max \(128 GB Flagship UMA\): 96 GB Metal ceiling/u);
});

test("M5 Ultra 256 GB, M6 Max 192 GB, intermediate UMA tiers, and constrained working-set clamping", () => {
  const m5Ultra = resolveAppleSiliconHardwareProfile({
    brandString: "Apple M5 Ultra",
    physicalMemoryBytes: 256 * GIB,
  });
  assert.equal(m5Ultra.isM5Max128GBFlagship, false);
  assert.equal(m5Ultra.safeWorkingSetCeilingBytes, 192 * GIB);
  assert.equal(m5Ultra.primaryModelSlotBytes, 148 * GIB);
  assert.equal(m5Ultra.pinnedSidecarSlotBytes, 4 * GIB);
  assert.equal(m5Ultra.warmPrefixCacheBytes, 32 * GIB);
  assert.equal(m5Ultra.metalScratchReserveBytes, 8 * GIB);
  assert.equal(m5Ultra.supportsApple10NAX, true);
  assert.equal(m5Ultra.speculativeDraftDefaultTokens, 6);
  assert.equal(m5Ultra.speculativeDraftMaxTokens, 12);

  const m6Max = resolveAppleSiliconHardwareProfile({
    brandString: "Apple M6 Max",
    physicalMemoryBytes: 192 * GIB,
  });
  assert.equal(m6Max.generation.kind, "mNext");
  assert.equal(m6Max.generation.identifier, "m6");
  assert.equal(m6Max.safeWorkingSetCeilingBytes, 144 * GIB);
  assert.equal(m6Max.primaryModelSlotBytes, 112 * GIB);
  assert.equal(m6Max.pinnedSidecarSlotBytes, 4 * GIB);
  assert.equal(m6Max.warmPrefixCacheBytes, 24 * GIB);
  assert.equal(m6Max.metalScratchReserveBytes, 4 * GIB);
  assert.equal(m6Max.supportsApple10NAX, true);
  assert.equal(m6Max.preferMetalIOByDefault, true);

  assert.equal(classifyAppleSiliconMemoryTier(24 * GIB), "gb24");
  assert.equal(classifyAppleSiliconMemoryTier(36 * GIB), "gb32-36");
  assert.equal(classifyAppleSiliconMemoryTier(48 * GIB), "gb48-64");
  assert.equal(classifyAppleSiliconMemoryTier(96 * GIB), "gb96");

  // macOS 15 host disables Metal 4 & NAX cleanly while keeping Apple9+ Metal IO.
  const macos15M5 = resolveAppleSiliconHardwareProfile({
    brandString: "Apple M5 Max",
    physicalMemoryBytes: 128 * GIB,
    osMajor: 15,
  });
  assert.equal(macos15M5.supportsMetal4, false);
  assert.equal(macos15M5.supportsApple10NAX, false);
  assert.equal(macos15M5.routing.primaryLLMBackend, "metal3");
  assert.equal(macos15M5.preferMetalIOByDefault, true);

  // Tight recommendedWorkingSetBytes drops optional sidecar and warm cache before primary slot.
  const tight = resolveAppleSiliconHardwareProfile({
    brandString: "Apple M5 Max",
    physicalMemoryBytes: 128 * GIB,
    recommendedWorkingSetBytes: 8 * GIB,
  });
  assert.equal(tight.safeWorkingSetCeilingBytes, 8 * GIB);
  assert.equal(tight.pinnedSidecarSlotBytes, 0);
  assert.equal(tight.warmPrefixCacheBytes, 0);
  assert.equal(tight.keepCacheInRAM, false);
  assert.equal(tight.primaryModelSlotBytes, 7 * GIB);
  assert.equal(tight.metalScratchReserveBytes, 1 * GIB);
});

test("Metal IO override semantics, FM #56 QMV draft clamping, and FM #101 frozen-Q4 shared_expert guard", () => {
  assert.equal(resolvePreferMetalIO({}, false), false);
  assert.equal(resolvePreferMetalIO({}, true), true);
  assert.equal(resolvePreferMetalIO({ ORVLET_ENGINE_METAL_IO: "   " }, true), true);
  assert.equal(resolvePreferMetalIO({ ORVLET_ENGINE_METAL_IO: "0" }, true), false);
  assert.equal(resolvePreferMetalIO({ ORVLET_ENGINE_METAL_IO: "1" }, false), true);
  assert.equal(resolvePreferMetalIO({ ORVLET_ENGINE_METAL_IO: "invalid" }, true), false);

  const flagship = resolveAppleSiliconHardwareProfile({
    brandString: "Apple M5 Max",
    physicalMemoryBytes: 128 * GIB,
  });

  const overridden = buildOrvletEngineHardwareEnv(flagship, {
    ORVLET_ENGINE_METAL_IO: "0",
    MLX_METAL_RESIDENCY_REFRESH_INTERVAL_MS: "2500",
  });
  assert.equal(overridden.ORVLET_ENGINE_METAL_IO, "0");
  assert.equal(overridden.MLX_METAL_RESIDENCY_REFRESH_INTERVAL_MS, "2500");
  assert.equal(overridden.ORVLET_ENGINE_SPEC_MAX_DRAFT_TOKENS, "12");

  assert.equal(clampSpeculativeDraftTokens(flagship, undefined), 6);
  assert.equal(clampSpeculativeDraftTokens(flagship, 4), 4);
  assert.equal(clampSpeculativeDraftTokens(flagship, 12), 12);
  assert.equal(clampSpeculativeDraftTokens(flagship, 16), 12);
  assert.equal(clampSpeculativeDraftTokens(flagship, 0), 0);

  assert.equal(isMoE8EFastPathPreserved(flagship, 4, 4), true);
  assert.equal(isMoE8EFastPathPreserved(flagship, 4, 8), false);
  assert.equal(isMoE8EFastPathPreserved(flagship, 4, 16), false);
});

test("doctor-hardware enriches macOS Apple Silicon facts while preserving Linux and Intel behavior", async () => {
  const enrichedM5 = enrichDoctorHardwareFacts(
    {
      platform: "darwin",
      chip: "Apple M5 Max",
      memoryBytes: 128 * GIB,
      appleSilicon: true,
      osVersion: "macOS 27.0",
    },
    { pCoreCount: 6, eCoreCount: 12 },
  );
  assert.equal(enrichedM5.chipGeneration, "m5");
  assert.equal(enrichedM5.appleSiliconTier, "max");
  assert.equal(enrichedM5.hardwareProfile?.isM5Max128GBFlagship, true);
  assert.equal(enrichedM5.hardwareProfile?.pCoreCount, 6);
  assert.equal(enrichedM5.hardwareProfile?.eCoreCount, 12);
  assert.match(enrichedM5.hardwareAccelerationSummary ?? "", /128 GB Flagship UMA/u);

  const intelMac = enrichDoctorHardwareFacts({
    platform: "darwin",
    chip: "Intel(R) Core(TM) i9-9980HK",
    memoryBytes: 32 * GIB,
    appleSilicon: false,
    osVersion: "macOS 15.4",
  });
  assert.equal(intelMac.hardwareProfile, undefined);
  assert.equal(intelMac.chipGeneration, undefined);

  const linuxHost = enrichDoctorHardwareFacts({
    platform: "linux",
    chip: "Neoverse-V2",
    memoryBytes: 64 * GIB,
  });
  assert.equal(linuxHost.hardwareProfile, undefined);

  const liveFacts = await readDoctorHardwareFacts();
  assert.ok(liveFacts.memoryBytes > 0);
  if (process.platform === "darwin" && liveFacts.appleSilicon) {
    assert.ok(liveFacts.hardwareProfile !== undefined);
    assert.ok((liveFacts.hardwareAccelerationSummary ?? "").length > 0);
  }
});
