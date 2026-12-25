// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Pure-CPU unit tests for AppleSiliconHardwareProfile & EngineGPUBufferFileLoader Metal IO wiring
// (strictly 0% GPU execution: zero MTLBuffer allocations, zero command queues, zero compute shaders).

import Foundation
import Testing
@testable import OrvletEngine

@Suite(.serialized)
struct AppleSiliconHardwareProfileTests {
  private let gib = AppleSiliconHardwareProfile.gib

  @Test func m1Base16GBSingleSlotAndConservativeDefaults() {
    let profile = AppleSiliconHardwareProfile.parse(
      brandString: "Apple M1",
      physicalMemoryBytes: 16 * gib,
      recommendedWorkingSetBytes: nil,
      supportsApple10: false,
      supportsMetal4: false,
      gpuCoreCount: 8,
      pCoreCount: 4,
      eCoreCount: 4
    )
    #expect(profile.generation == .m1)
    #expect(profile.tier == .base)
    #expect(profile.memoryTier == .gb16)
    #expect(!profile.isM5Max128GBFlagship)
    #expect(profile.safeWorkingSetCeilingBytes == 12 * gib)
    #expect(profile.reservedSystemBytes == 4 * gib)
    #expect(profile.primaryModelSlotBytes == 11 * gib)
    #expect(profile.pinnedSidecarSlotBytes == 0)
    #expect(profile.warmPrefixCacheBytes == 0)
    #expect(profile.metalScratchReserveBytes == 1 * gib)
    #expect(!profile.preferMetalIOByDefault)
    #expect(!profile.keepCacheInRAM)
    #expect(!profile.supportsApple10NAX)
    #expect(!profile.supportsMoE8EFastPath)
    #expect(profile.prefillChunkSize == 512)
    #expect(profile.speculativeDraftDefaultTokens == 4)
    #expect(profile.speculativeDraftMaxTokens == 6)
    #expect(profile.routing.primaryLLMBackend == .metal3)
    #expect(profile.routing.aneComputeUnit == .cpuAndNeuralEngine)
    #expect(profile.routing.cpuMatrixUnit == .amx)
    #expect(profile.routing.videoToolboxDecodeEnabled)
    #expect(!profile.routing.proResHardwareDecodeSupported)

    let env = profile.recommendedEngineEnvironment()
    #expect(env["ORVLET_ENGINE_METAL_IO"] == "0")
    #expect(env["ORVLET_ENGINE_KEEP_CACHE_IN_RAM"] == "0")
    #expect(env["ORVLET_ENGINE_PREFILL_CHUNK_SIZE"] == "512")
    #expect(env["ORVLET_ENGINE_SPEC_MAX_DRAFT_TOKENS"] == "6")
    #expect(env["ORVLET_ENGINE_ANE_OFFLOAD"] == "1")
    #expect(env["MLX_METAL_RESIDENCY_REFRESH_INTERVAL_MS"] == "1000")
    #expect(env["ORVLET_ENGINE_WIRED_LIMIT_BYTES"] == String(12 * gib))
  }

  @Test func m2Pro32GBCoResidentSidecarAndPreMetalIOMode() {
    let profile = AppleSiliconHardwareProfile.parse(
      brandString: "Apple M2 Pro",
      physicalMemoryBytes: 32 * gib,
      recommendedWorkingSetBytes: 24 * gib,
      supportsApple10: false,
      supportsMetal4: false,
      gpuCoreCount: 19,
      pCoreCount: 8,
      eCoreCount: 4
    )
    #expect(profile.generation == .m2)
    #expect(profile.tier == .pro)
    #expect(profile.memoryTier == .gb32_36)
    #expect(profile.safeWorkingSetCeilingBytes == 24 * gib)
    #expect(profile.primaryModelSlotBytes == 16 * gib)
    #expect(profile.pinnedSidecarSlotBytes == 3 * gib)
    #expect(profile.warmPrefixCacheBytes == 3 * gib)
    #expect(profile.metalScratchReserveBytes == 2 * gib)
    #expect(!profile.preferMetalIOByDefault)
    #expect(profile.keepCacheInRAM)
    #expect(profile.prefillChunkSize == 1024)
    #expect(profile.speculativeDraftDefaultTokens == 4)
    #expect(profile.speculativeDraftMaxTokens == 6)
    #expect(profile.routing.primaryLLMBackend == .metal3)
    #expect(profile.routing.proResHardwareDecodeSupported)
  }

  @Test func m3Max64GBEnablesApple9MetalIOWithoutApple10NAX() {
    let profile = AppleSiliconHardwareProfile.parse(
      brandString: "Apple M3 Max",
      physicalMemoryBytes: 64 * gib,
      recommendedWorkingSetBytes: nil,
      supportsApple10: false,
      supportsMetal4: true,
      gpuCoreCount: 40,
      pCoreCount: 12,
      eCoreCount: 4
    )
    #expect(profile.generation == .m3)
    #expect(profile.tier == .max)
    #expect(profile.memoryTier == .gb48_64)
    #expect(profile.safeWorkingSetCeilingBytes == 48 * gib)
    #expect(profile.primaryModelSlotBytes == 34 * gib)
    #expect(profile.pinnedSidecarSlotBytes == 4 * gib)
    #expect(profile.warmPrefixCacheBytes == 8 * gib)
    #expect(profile.metalScratchReserveBytes == 2 * gib)
    #expect(profile.preferMetalIOByDefault)
    #expect(profile.supportsMetal4)
    #expect(!profile.supportsApple10NAX)
    #expect(!profile.supportsMoE8EFastPath)
    #expect(profile.routing.primaryLLMBackend == .metal4)
    #expect(profile.routing.cpuMatrixUnit == .amx)
    #expect(profile.speculativeDraftDefaultTokens == 5)
    #expect(profile.speculativeDraftMaxTokens == 8)
  }

  @Test func m4Max128GBShares128GBUMABudgetWithoutM5MaxFlagshipOrNAX() {
    let profile = AppleSiliconHardwareProfile.parse(
      brandString: "Apple M4 Max",
      physicalMemoryBytes: 128 * gib,
      recommendedWorkingSetBytes: 112 * gib,
      supportsApple10: false,
      supportsMetal4: true,
      gpuCoreCount: 40,
      pCoreCount: 12,
      eCoreCount: 4
    )
    #expect(profile.generation == .m4)
    #expect(profile.tier == .max)
    #expect(profile.memoryTier == .gb128)
    #expect(!profile.isM5Max128GBFlagship)
    #expect(profile.safeWorkingSetCeilingBytes == 96 * gib)
    #expect(profile.reservedSystemBytes == 32 * gib)
    #expect(profile.primaryModelSlotBytes == 72 * gib)
    #expect(profile.pinnedSidecarSlotBytes == 4 * gib)
    #expect(profile.warmPrefixCacheBytes == 16 * gib)
    #expect(profile.metalScratchReserveBytes == 4 * gib)
    #expect(profile.preferMetalIOByDefault)
    #expect(!profile.supportsApple10NAX)
    #expect(profile.routing.primaryLLMBackend == .metal4)
    #expect(profile.routing.cpuMatrixUnit == .sme)
    #expect(profile.speculativeDraftDefaultTokens == 5)
    #expect(profile.speculativeDraftMaxTokens == 8)
  }

  @Test func m5Max128GBFlagshipProfileCoResidencyAndAcceleratorRouting() {
    let profile = AppleSiliconHardwareProfile.parse(
      brandString: "Apple M5 Max",
      physicalMemoryBytes: 128 * gib,
      recommendedWorkingSetBytes: 127_926_272_000,
      supportsApple10: true,
      supportsMetal4: true,
      gpuCoreCount: 40,
      pCoreCount: 6,
      eCoreCount: 12
    )
    #expect(profile.generation == .m5)
    #expect(profile.tier == .max)
    #expect(profile.memoryTier == .gb128)
    #expect(profile.isM5Max128GBFlagship)

    // Exact 128 GiB flagship UMA co-residency budget: 96 GiB ceiling (72 + 4 + 16 + 4), 32 GiB OS reserve.
    #expect(profile.physicalMemoryBytes == 128 * gib)
    #expect(profile.safeWorkingSetCeilingBytes == 96 * gib)
    #expect(profile.reservedSystemBytes == 32 * gib)
    #expect(profile.primaryModelSlotBytes == 72 * gib)
    #expect(profile.pinnedSidecarSlotBytes == 4 * gib)
    #expect(profile.warmPrefixCacheBytes == 16 * gib)
    #expect(profile.metalScratchReserveBytes == 4 * gib)
    #expect(
      profile.primaryModelSlotBytes + profile.pinnedSidecarSlotBytes
        + profile.warmPrefixCacheBytes + profile.metalScratchReserveBytes
        == profile.safeWorkingSetCeilingBytes
    )

    // Metal 4 + Apple10 NAX + moe8e + Metal IO + RAM prefix cache + FM #56 QMV draft caps.
    #expect(profile.supportsApple10)
    #expect(profile.supportsMetal4)
    #expect(profile.supportsApple10NAX)
    #expect(profile.supportsMoE8EFastPath)
    #expect(profile.requiresFrozenQ4SharedExpertForMoE8E)
    #expect(profile.preferMetalIOByDefault)
    #expect(profile.keepCacheInRAM)
    #expect(profile.prefillChunkSize == 1024)
    #expect(profile.speculativeDraftDefaultTokens == 6)
    #expect(profile.speculativeDraftMaxTokens == 12)
    #expect(profile.residencyRefreshIntervalMs == 1000)

    // Heterogeneous routing keeping GPU uncontended for primary decode.
    #expect(profile.routing.primaryLLMBackend == .metal4NAX)
    #expect(profile.routing.aneComputeUnit == .cpuAndNeuralEngine)
    #expect(profile.routing.aneOffloadEnabled)
    #expect(profile.routing.cpuMatrixUnit == .sme2)
    #expect(profile.routing.accelerateCPUEnabled)
    #expect(profile.routing.videoToolboxDecodeEnabled)
    #expect(profile.routing.proResHardwareDecodeSupported)
    #expect(profile.routing.interactiveStreamQoS == .userInteractive)
    #expect(profile.routing.backgroundIndexingQoS == .utility)

    let env = profile.recommendedEngineEnvironment()
    #expect(env == [
      "ORVLET_ENGINE_METAL_IO": "1",
      "MLX_METAL_RESIDENCY_REFRESH_INTERVAL_MS": "1000",
      "ORVLET_ENGINE_PREFILL_CHUNK_SIZE": "1024",
      "ORVLET_ENGINE_SPEC_MAX_DRAFT_TOKENS": "12",
      "ORVLET_ENGINE_KEEP_CACHE_IN_RAM": "1",
      "ORVLET_ENGINE_ANE_OFFLOAD": "1",
      "ORVLET_ENGINE_WIRED_LIMIT_BYTES": "103079215104",
    ])
    #expect(profile.summaryDescription.contains("128 GB Flagship UMA"))
  }

  @Test func m5Ultra256GBAndFutureM6Max192GBForwardCompatibility() throws {
    let m5Ultra = AppleSiliconHardwareProfile.parse(
      brandString: "Apple M5 Ultra",
      physicalMemoryBytes: 256 * gib,
      recommendedWorkingSetBytes: nil,
      supportsApple10: true,
      supportsMetal4: true,
      gpuCoreCount: 80,
      pCoreCount: 12,
      eCoreCount: 24
    )
    #expect(m5Ultra.generation == .m5)
    #expect(m5Ultra.tier == .ultra)
    #expect(m5Ultra.memoryTier == .gb192Plus)
    #expect(!m5Ultra.isM5Max128GBFlagship)
    #expect(m5Ultra.safeWorkingSetCeilingBytes == 192 * gib)
    #expect(m5Ultra.primaryModelSlotBytes == 148 * gib)
    #expect(m5Ultra.pinnedSidecarSlotBytes == 4 * gib)
    #expect(m5Ultra.warmPrefixCacheBytes == 32 * gib)
    #expect(m5Ultra.metalScratchReserveBytes == 8 * gib)
    #expect(m5Ultra.supportsApple10NAX)
    #expect(m5Ultra.speculativeDraftDefaultTokens == 6)
    #expect(m5Ultra.speculativeDraftMaxTokens == 12)

    let m6Max = AppleSiliconHardwareProfile.parse(
      brandString: "Apple M6 Max",
      physicalMemoryBytes: 192 * gib,
      recommendedWorkingSetBytes: nil,
      supportsApple10: true,
      supportsMetal4: true,
      gpuCoreCount: 44,
      pCoreCount: 8,
      eCoreCount: 12
    )
    #expect(m6Max.generation == .mNext(6))
    #expect(m6Max.generation.identifier == "m6")
    #expect(m6Max.generation.displayName == "M6")
    #expect(m6Max.tier == .max)
    #expect(m6Max.memoryTier == .gb192Plus)
    #expect(!m6Max.isM5Max128GBFlagship)
    #expect(m6Max.safeWorkingSetCeilingBytes == 144 * gib)
    #expect(m6Max.primaryModelSlotBytes == 112 * gib)
    #expect(m6Max.pinnedSidecarSlotBytes == 4 * gib)
    #expect(m6Max.warmPrefixCacheBytes == 24 * gib)
    #expect(m6Max.metalScratchReserveBytes == 4 * gib)
    #expect(m6Max.supportsApple10NAX)
    #expect(m6Max.preferMetalIOByDefault)
    #expect(m6Max.routing.primaryLLMBackend == .metal4NAX)
    #expect(m6Max.routing.cpuMatrixUnit == .sme2)
    #expect(m6Max.speculativeDraftDefaultTokens == 6)
    #expect(m6Max.speculativeDraftMaxTokens == 12)

    // Codable round-trip preserves `.mNext(6)` cleanly.
    let encoded = try JSONEncoder().encode(m6Max)
    let decoded = try JSONDecoder().decode(AppleSiliconHardwareProfile.self, from: encoded)
    #expect(decoded == m6Max)
  }

  @Test func intermediateMemoryTiersConstrainedWorkingSetAndUnknownFallback() {
    let m424 = AppleSiliconHardwareProfile.parse(
      brandString: "Apple M4",
      physicalMemoryBytes: 24 * gib,
      recommendedWorkingSetBytes: nil,
      supportsApple10: false,
      supportsMetal4: true
    )
    #expect(m424.memoryTier == .gb24)
    #expect(m424.safeWorkingSetCeilingBytes == 18 * gib)
    #expect(m424.primaryModelSlotBytes == 13 * gib)
    #expect(m424.pinnedSidecarSlotBytes == 2 * gib)
    #expect(m424.warmPrefixCacheBytes == 2 * gib)
    #expect(m424.prefillChunkSize == 512)

    let m396 = AppleSiliconHardwareProfile.parse(
      brandString: "Apple M3 Max",
      physicalMemoryBytes: 96 * gib,
      recommendedWorkingSetBytes: nil,
      supportsApple10: false,
      supportsMetal4: true
    )
    #expect(m396.memoryTier == .gb96)
    #expect(m396.safeWorkingSetCeilingBytes == 72 * gib)
    #expect(m396.primaryModelSlotBytes == 52 * gib)
    #expect(m396.pinnedSidecarSlotBytes == 4 * gib)
    #expect(m396.warmPrefixCacheBytes == 12 * gib)
    #expect(m396.metalScratchReserveBytes == 4 * gib)

    // Tight recommendedWorkingSetBytes drops optional sidecar/cache before primary slot.
    let tight = AppleSiliconHardwareProfile.parse(
      brandString: "Apple M5 Max",
      physicalMemoryBytes: 128 * gib,
      recommendedWorkingSetBytes: 8 * gib,
      supportsApple10: true,
      supportsMetal4: true
    )
    #expect(tight.safeWorkingSetCeilingBytes == 8 * gib)
    #expect(tight.pinnedSidecarSlotBytes == 0)
    #expect(tight.warmPrefixCacheBytes == 0)
    #expect(!tight.keepCacheInRAM)
    #expect(tight.primaryModelSlotBytes == 7 * gib)
    #expect(tight.metalScratchReserveBytes == 1 * gib)

    let unknown = AppleSiliconHardwareProfile.parse(
      brandString: "Intel(R) Core(TM) i9-9980HK",
      physicalMemoryBytes: 32 * gib,
      recommendedWorkingSetBytes: nil,
      supportsApple10: true,
      supportsMetal4: true
    )
    #expect(unknown.generation == .unknown)
    #expect(unknown.tier == .unknown)
    #expect(!unknown.preferMetalIOByDefault)
    #expect(!unknown.supportsApple10NAX)
    #expect(unknown.routing.primaryLLMBackend == .cpu)
    #expect(unknown.routing.aneComputeUnit == .disabled)
    #expect(!unknown.routing.aneOffloadEnabled)
    #expect(unknown.routing.cpuMatrixUnit == .none)
  }

  @Test func metalIOOverrideSemanticsAndFM56AndFM101Guards() {
    // Unset / blank -> follows hardware default (false on M1/M2, true on M3/M4/M5/M6+).
    #expect(!EngineGPUBufferFileLoader.resolvePreferMetalIO(environment: [:], defaultPreferMetalIO: false))
    #expect(EngineGPUBufferFileLoader.resolvePreferMetalIO(environment: [:], defaultPreferMetalIO: true))
    #expect(EngineGPUBufferFileLoader.resolvePreferMetalIO(
      environment: ["ORVLET_ENGINE_METAL_IO": "   "],
      defaultPreferMetalIO: true
    ))

    // Explicit "0" disables even on M5 Max; explicit "1" forces even on M1.
    #expect(!EngineGPUBufferFileLoader.resolvePreferMetalIO(
      environment: ["ORVLET_ENGINE_METAL_IO": "0"],
      defaultPreferMetalIO: true
    ))
    #expect(EngineGPUBufferFileLoader.resolvePreferMetalIO(
      environment: ["ORVLET_ENGINE_METAL_IO": "1"],
      defaultPreferMetalIO: false
    ))
    #expect(!EngineGPUBufferFileLoader.resolvePreferMetalIO(
      environment: ["ORVLET_ENGINE_METAL_IO": "invalid"],
      defaultPreferMetalIO: true
    ))

    let flagship = AppleSiliconHardwareProfile.parse(
      brandString: "Apple M5 Max",
      physicalMemoryBytes: 128 * gib,
      supportsApple10: true,
      supportsMetal4: true
    )
    // Caller environment overrides win over recommended defaults.
    let overriddenEnv = flagship.recommendedEngineEnvironment(preserving: [
      "ORVLET_ENGINE_METAL_IO": "0",
      "MLX_METAL_RESIDENCY_REFRESH_INTERVAL_MS": "2500",
    ])
    #expect(overriddenEnv["ORVLET_ENGINE_METAL_IO"] == "0")
    #expect(overriddenEnv["MLX_METAL_RESIDENCY_REFRESH_INTERVAL_MS"] == "2500")
    #expect(overriddenEnv["ORVLET_ENGINE_SPEC_MAX_DRAFT_TOKENS"] == "12")

    // FM #56 QMV T=1..16 draft verification cap.
    #expect(flagship.clampSpeculativeDraftTokens(nil) == 6)
    #expect(flagship.clampSpeculativeDraftTokens(4) == 4)
    #expect(flagship.clampSpeculativeDraftTokens(12) == 12)
    #expect(flagship.clampSpeculativeDraftTokens(16) == 12)
    #expect(flagship.clampSpeculativeDraftTokens(0) == 0)

    // FM #101 frozen-Q4 shared_expert rule on Apple10 moe8e.
    #expect(flagship.isMoE8EFastPathPreserved(routedBits: 4, sharedExpertBits: 4))
    #expect(!flagship.isMoE8EFastPathPreserved(routedBits: 4, sharedExpertBits: 8))
    #expect(!flagship.isMoE8EFastPathPreserved(routedBits: 4, sharedExpertBits: 16))
  }

  @Test func detectCurrentReadsLiveHostMetadataWithoutGPUExecution() {
    let live = AppleSiliconHardwareProfile.detectCurrent()
    #expect(live.physicalMemoryBytes > 0)
    #expect(live.safeWorkingSetCeilingBytes > 0)
    #expect(live.safeWorkingSetCeilingBytes <= (live.physicalMemoryBytes / 4) * 3 + 4)
    #expect(
      live.primaryModelSlotBytes + live.pinnedSidecarSlotBytes
        + live.warmPrefixCacheBytes + live.metalScratchReserveBytes
        == live.safeWorkingSetCeilingBytes
    )
    let env = live.recommendedEngineEnvironment()
    #expect(env.count == 7)
    #expect(env["MLX_METAL_RESIDENCY_REFRESH_INTERVAL_MS"] == "1000")
  }

  @Test func wiredLimitResolutionEffectiveFlagsAndFM101LoadPreflight() throws {
    let m5Max = AppleSiliconHardwareProfile.parse(
      brandString: "Apple M5 Max",
      physicalMemoryBytes: 128 * gib,
      supportsApple10: true,
      supportsMetal4: true
    )
    // Wired limit precedence: explicit hello option > env var > 75% safeWorkingSetCeilingBytes (96 GiB).
    #expect(m5Max.resolvedWiredLimitBytes(explicitOptionBytes: Int(64 * gib), environment: [:]) == Int(64 * gib))
    #expect(
      m5Max.resolvedWiredLimitBytes(
        explicitOptionBytes: nil,
        environment: [AppleSiliconHardwareProfile.wiredLimitBytesEnvKey: String(80 * gib)]
      ) == Int(80 * gib)
    )
    #expect(m5Max.resolvedWiredLimitBytes(explicitOptionBytes: nil, environment: [:]) == Int(96 * gib))

    // Every recommended ORVLET_ENGINE_* key is known to EngineEffectiveFlags (zero unknown notices).
    let effective = EngineEffectiveFlags.report(environment: m5Max.recommendedEngineEnvironment())
    #expect(effective.notices.isEmpty, "Unexpected notices: \(effective.notices)")
    #expect(effective.refusals.isEmpty, "Unexpected refusals: \(effective.refusals)")

    // FM #101 load-time preflight: uniform Q4 passes, mixed Q4 routed + Q8/16 shared_expert is refused.
    let uniformQ4MoE: [String: Any] = [
      "num_experts": 128,
      "quantization": [
        "bits": 4,
        "group_size": 64,
        "model.layers.0.mlp.shared_expert.gate_proj": ["bits": 4, "group_size": 64],
        "model.layers.0.mlp.shared_expert.up_proj": ["bits": 4, "group_size": 64],
      ],
    ]
    try NativeDenseMLPFormatPreflight.validate(configuration: uniformQ4MoE, profile: m5Max, environment: [:])

    let mixedQ8SharedMoE: [String: Any] = [
      "num_experts": 128,
      "quantization": [
        "bits": 4,
        "group_size": 64,
        "model.layers.0.mlp.shared_expert.gate_proj": ["bits": 8, "group_size": 64],
        "model.layers.0.mlp.shared_expert.up_proj": ["bits": 8, "group_size": 64],
      ],
    ]
    #expect(throws: CoreFailure.self) {
      try NativeDenseMLPFormatPreflight.validate(configuration: mixedQ8SharedMoE, profile: m5Max, environment: [:])
    }
    // Explicit user override permits the mixed pack.
    try NativeDenseMLPFormatPreflight.validate(
      configuration: mixedQ8SharedMoE,
      profile: m5Max,
      environment: [AppleSiliconHardwareProfile.allowFM101MixedSharedExpertEnvKey: "1"]
    )
    // Non-Apple10 hardware (no moe8e fast path) does not refuse mixed shared_expert.
    let m3Max = AppleSiliconHardwareProfile.parse(
      brandString: "Apple M3 Max",
      physicalMemoryBytes: 64 * gib,
      supportsApple10: false,
      supportsMetal4: true
    )
    try NativeDenseMLPFormatPreflight.validate(configuration: mixedQ8SharedMoE, profile: m3Max, environment: [:])
  }

  @Test func swapUsageTripwireEvictsSidecarFirstAndRefusesNewReservations() throws {
    let currentSwap = LockedBox<UInt64>(100 << 20)
    let governor = EngineGovernor(
      budget: NativeMemoryBudget(physical: 128 * gib, recommended: 96 * gib),
      observeSystem: false,
      systemAvailable: { 64 * self.gib },
      swapUsedProvider: { currentSwap.value },
      swapTripwireThresholdBytes: 16 << 20
    )
    let evictedOrder = LockedBox<[String]>([])
    _ = governor.addLeadingPressureReleaser { _ in
      evictedOrder.value = evictedOrder.value + ["fimSidecar"]
      return 2 * self.gib
    }
    _ = governor.addPressureReleaser { _ in
      evictedOrder.value = evictedOrder.value + ["agentKV"]
      return 1 * self.gib
    }
    // No swap growth: reservation succeeds.
    let initialLease = try governor.reserveModelMemory(.init(weightsBytes: 1 * gib), job: "initial")
    #expect(initialLease.bytes == 1 * gib)

    // Simulate +32 MiB swap growth: tripwire fires, evicts FIM sidecar first, and refuses new admission.
    currentSwap.value = 132 << 20
    #expect(throws: CoreFailure.self) {
      _ = try governor.reserveModelMemory(.init(weightsBytes: 1 * gib), job: "afterSwapGrowth")
    }
    #expect(evictedOrder.value.first == "fimSidecar")
  }
}
