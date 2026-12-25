// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import CLabGGUF
import Foundation
import Testing
@testable import OrvletEngine

/// Dynamic on-demand vision encoder residency tests (`specs/on-demand-vision-residency.md`):
/// - Policy resolution (`alwaysResident`, `onDemand`, `autoTightFit`) & validation
/// - Text-only turns keep 0 resident vision bytes (`unloaded`)
/// - First image arrival loads vision encoder (`unloaded -> loading -> resident`)
/// - Idle TTL and memory-pressure eviction return to 0 resident bytes & prove reclaimed bytes
/// - Active image turn defers memory-pressure eviction until turn end
/// - Active text KV caches (`NativePromptReuse` on MLX and `warm_slots` / `kept_epoch` via
///   `lab_gguf_model_detach_vision` on GGUF) remain completely uncorrupted across load/evict/reload
/// - Warm reload cycle (`evicted -> loading -> resident`) and `EngineStatus` serialization
@Suite(.serialized) struct EngineOnDemandVisionResidencyTests {
  init() { MetalLibraryAnchor.register }

  private final class CounterBox: @unchecked Sendable {
    private let lock = NSLock()
    private var _mounts = 0
    private var _unmounts = 0
    var mounts: Int { lock.withLock { _mounts } }
    var unmounts: Int { lock.withLock { _unmounts } }
    func recordMount() -> Int { lock.withLock { _mounts += 1; return _mounts } }
    func recordUnmount() { lock.withLock { _unmounts += 1 } }
  }

  @Test func policyResolutionAndValidation() throws {
    let giB: UInt64 = 1024 * 1024 * 1024
    let always = OnDemandVisionResidencyPolicy(mode: .alwaysResident)
    let onDemand = OnDemandVisionResidencyPolicy(mode: .onDemand, idleEvictSeconds: 30)
    let auto = OnDemandVisionResidencyPolicy(mode: .autoTightFit, idleEvictSeconds: 60)

    #expect(try always.validated().mode == .alwaysResident)
    #expect(try onDemand.validated().idleEvictSeconds == 30)
    #expect(try auto.validated().mode == .autoTightFit)

    // Invalid TTL or ratio is refused.
    #expect(throws: CoreFailure.self) {
      _ = try OnDemandVisionResidencyPolicy(mode: .onDemand, idleEvictSeconds: 0.001).validated()
    }
    #expect(throws: CoreFailure.self) {
      _ = try OnDemandVisionResidencyPolicy(mode: .onDemand, idleEvictSeconds: 100_000).validated()
    }
    #expect(throws: CoreFailure.self) {
      _ = try OnDemandVisionResidencyPolicy(mode: .autoTightFit, tightFitHeadroomRatio: 1.2).validated()
    }

    // Zero vision bytes never enables on-demand residency.
    #expect(!onDemand.shouldUseOnDemand(totalModelBytes: 50 * giB, visionWeightsBytes: 0, budgetBytes: 60 * giB))

    // alwaysResident stays resident even when tight.
    #expect(!always.shouldUseOnDemand(totalModelBytes: 58 * giB, visionWeightsBytes: 2 * giB, budgetBytes: 60 * giB))

    // onDemand always enables on-demand even with ample headroom.
    #expect(onDemand.shouldUseOnDemand(totalModelBytes: 10 * giB, visionWeightsBytes: 1 * giB, budgetBytes: 120 * giB))

    // autoTightFit enables on tight-fit models and stays resident when headroom is plentiful.
    #expect(auto.shouldUseOnDemand(totalModelBytes: 52 * giB, visionWeightsBytes: 2 * giB, budgetBytes: 60 * giB),
      "8 GiB remaining on 60 GiB budget (<25% ratio floor) is tight-fit")
    #expect(!auto.shouldUseOnDemand(totalModelBytes: 20 * giB, visionWeightsBytes: 2 * giB, budgetBytes: 120 * giB, availableBytes: 100 * giB),
      "100 GiB remaining on 120 GiB budget has ample headroom")
    #expect(auto.shouldUseOnDemand(totalModelBytes: 20 * giB, visionWeightsBytes: 2 * giB, budgetBytes: 120 * giB, availableBytes: 22 * giB),
      "low live availableBytes triggers autoTightFit")
  }

  @Test func textOnlyTurnsKeepZeroResidentBytesAndLoadOnFirstImageArrival() async throws {
    let visionBytes: UInt64 = 1_536 * 1024 * 1024
    let counters = CounterBox()
    let controller = EngineOnDemandVisionResidencyController<Int>(
      policy: OnDemandVisionResidencyPolicy(mode: .onDemand, idleEvictSeconds: 30),
      effectiveOnDemand: true,
      backend: .mlx,
      visionWeightsBytes: visionBytes,
      mount: {
        counters.recordMount()
      },
      unmount: { _ in
        counters.recordUnmount()
      }
    )

    // Initial state & text-only turns keep 0 resident bytes and perform 0 mounts.
    let before = controller.telemetry
    #expect(before.state == .unloaded)
    #expect(before.residentBytes == 0)
    #expect(before.peakResidentBytes == 0)
    #expect(before.reclaimedBytes == 0)
    #expect(before.loadCount == 0)
    #expect(before.evictionCount == 0)
    #expect(counters.mounts == 0)

    // First image arrival mounts the vision encoder.
    let token = try await controller.beginImageTurn()
    #expect(token == 1)
    let during = controller.telemetry
    #expect(during.state == .resident)
    #expect(during.residentBytes == visionBytes)
    #expect(during.peakResidentBytes == visionBytes)
    #expect(during.loadCount == 1)
    #expect(during.lastReloadLatencyMs != nil && (during.lastReloadLatencyMs ?? -1) >= 0)
    #expect(during.lastUsedAt != nil)

    // Second back-to-back image turn while resident reuses without remounting.
    let token2 = try await controller.beginImageTurn()
    #expect(token2 == 1)
    #expect(controller.telemetry.loadCount == 1)
    controller.endImageTurn()
    controller.endImageTurn()
    controller.shutdown()
  }

  @Test func idleTTLEvictionReclaimsBytesPreservesActiveMLXTextKVCacheAndWarmReloads() async throws {
    let governor = EngineGovernor(observeSystem: false, systemAvailable: { 1 << 40 })
    let textReuse = NativePromptReuse()
    let textPartition = PromptCachePartition(key: "text-chat-session", salt: nil)
    let textTokens = Array(10...41)
    CacheAndReasoningTests.turn(textReuse, textPartition, textTokens, governor: governor)
    guard let initialEntry = textReuse.retained(textPartition) else {
      Issue.record("Expected active text KV cache entry to be seeded")
      return
    }
    #expect(initialEntry.tokens == textTokens)

    let visionBytes: UInt64 = 2 * 1024 * 1024 * 1024
    let counters = CounterBox()
    let controller = EngineOnDemandVisionResidencyController<Int>(
      policy: OnDemandVisionResidencyPolicy(mode: .onDemand, idleEvictSeconds: 0.08),
      effectiveOnDemand: true,
      backend: .mlx,
      visionWeightsBytes: visionBytes,
      mount: { counters.recordMount() },
      unmount: { _ in counters.recordUnmount() }
    )

    // 1. First image turn loads vision encoder.
    let handle1 = try await controller.beginImageTurn()
    #expect(handle1 == 1)
    #expect(controller.telemetry.state == .resident)
    #expect(controller.telemetry.residentBytes == visionBytes)
    controller.endImageTurn()

    // 2. Wait for idle TTL to evict vision encoder back to 0 bytes.
    for _ in 0..<40 where controller.telemetry.state != .evicted {
      try await Task.sleep(for: .milliseconds(25))
    }
    let afterEvict = controller.telemetry
    #expect(afterEvict.state == .evicted)
    #expect(afterEvict.residentBytes == 0)
    #expect(afterEvict.evictionCount == 1)
    #expect(afterEvict.reclaimedBytes == visionBytes)
    #expect(afterEvict.lastEvictionReason == .idleTTL)
    #expect(counters.unmounts == 1)

    // 3. Active text KV cache must be completely untouched across load & idle eviction.
    let retainedAfterEvict = textReuse.retained(textPartition)
    #expect(retainedAfterEvict != nil)
    #expect(retainedAfterEvict?.tokens == textTokens)

    // 4. Subsequent image arrival executes a clean warm reload cycle.
    let handle2 = try await controller.beginImageTurn()
    #expect(handle2 == 2)
    let afterReload = controller.telemetry
    #expect(afterReload.state == .resident)
    #expect(afterReload.residentBytes == visionBytes)
    #expect(afterReload.loadCount == 2)
    #expect(afterReload.evictionCount == 1)
    #expect(afterReload.reclaimedBytes == visionBytes)
    #expect(textReuse.retained(textPartition)?.tokens == textTokens)

    controller.endImageTurn()
    controller.shutdown()
  }

  @Test func memoryPressureEvictsIdleVisionAndDefersDuringActiveImageTurn() async throws {
    let governor = EngineGovernor(observeSystem: false, systemAvailable: { 1 << 40 })
    let engine = NativeMLXEngine(core: governor)
    let store = await engine.promptReuseForTesting
    let activeTextPartition = PromptCachePartition(key: "active-text", salt: nil)
    let textTokens = Array(100...131)
    CacheAndReasoningTests.turn(store, activeTextPartition, textTokens, governor: governor)

    let visionBytes: UInt64 = 1_024 * 1024 * 1024
    let counters = CounterBox()
    let controller = EngineOnDemandVisionResidencyController<Int>(
      policy: OnDemandVisionResidencyPolicy(mode: .autoTightFit, idleEvictSeconds: 60),
      effectiveOnDemand: true,
      backend: .mlx,
      visionWeightsBytes: visionBytes,
      mount: { counters.recordMount() },
      unmount: { _ in counters.recordUnmount() }
    )
    await engine.setVisionResidencyControllerForTesting(controller)

    // Text-only status reports 0 resident vision bytes.
    let unloadedStatus = await engine.status().visionResidency
    #expect(unloadedStatus?.state == .unloaded)
    #expect(unloadedStatus?.residentBytes == 0)

    // Mount vision encoder, finish image turn (now idle and resident).
    _ = try await controller.beginImageTurn()
    controller.endImageTurn()
    #expect(await engine.status().visionResidency?.residentBytes == visionBytes)

    // Warning memory pressure evicts idle vision encoder to 0 bytes while preserving the active text KV entry!
    let warnReport = await engine.handleMemoryPressure(level: .warning)
    #expect(warnReport.visionEncodersEvicted == 1)
    #expect(warnReport.visionBytesFreed == visionBytes)
    #expect(!warnReport.visionDeferredEviction)
    let afterWarn = await engine.status().visionResidency
    #expect(afterWarn?.state == .evicted)
    #expect(afterWarn?.residentBytes == 0)
    #expect(afterWarn?.reclaimedBytes == visionBytes)
    #expect(afterWarn?.lastEvictionReason == .memoryPressureWarning)
    #expect(store.retained(activeTextPartition)?.tokens == textTokens,
      "Active text KV cache must remain intact after warning vision eviction")

    // Reload and keep an image turn ACTIVE when critical pressure arrives -> must defer eviction until turn ends.
    _ = try await controller.beginImageTurn()
    let activeCritReport = await engine.handleMemoryPressure(level: .critical)
    #expect(activeCritReport.visionEncodersEvicted == 0)
    #expect(activeCritReport.visionDeferredEviction)
    #expect(controller.telemetry.state == .resident, "Vision encoder must not be evicted mid-image-turn")
    #expect(controller.telemetry.residentBytes == visionBytes)

    // Ending the active image turn immediately applies the deferred critical eviction.
    controller.endImageTurn()
    let afterDeferred = controller.telemetry
    #expect(afterDeferred.state == .evicted)
    #expect(afterDeferred.residentBytes == 0)
    #expect(afterDeferred.evictionCount == 2)
    #expect(afterDeferred.reclaimedBytes == visionBytes * 2)
    #expect(afterDeferred.lastEvictionReason == .memoryPressureCritical)
    #expect(counters.mounts == 2 && counters.unmounts == 2)

    await engine.setVisionResidencyControllerForTesting(nil)
    controller.shutdown()
  }

  private struct UncheckedPointerBox: @unchecked Sendable {
    let pointer: OpaquePointer
  }

  @Test func ggufMmprojOnDemandDetachPreservesWarmTextKVSlotsAndKeptEpoch() async throws {
    guard let shell = lab_gguf_create_empty_for_testing() else {
      Issue.record("lab_gguf_create_empty_for_testing returned nil")
      return
    }
    defer { lab_gguf_free(shell) }
    let shellBox = UncheckedPointerBox(pointer: shell)

    // Seed active GGUF warm text KV slots in CLabGGUF.
    #expect("text-session-a".withCString { lab_gguf_push_warm_slot_for_testing(shell, $0, 32 * 1024, 128) })
    #expect("text-session-b".withCString { lab_gguf_push_warm_slot_for_testing(shell, $0, 48 * 1024, 192) })
    var slotsBefore: size_t = 0
    var bytesBefore: size_t = 0
    var epochBefore: UInt64 = 0
    lab_gguf_warm_slot_stats_for_testing(shell, &slotsBefore, &bytesBefore, &epochBefore)
    #expect(slotsBefore == 2)
    #expect(bytesBefore == (32 + 48) * 1024)

    let projectorBytes: UInt64 = 640 * 1024 * 1024
    let counters = CounterBox()
    let controller = EngineOnDemandVisionResidencyController<String>(
      policy: OnDemandVisionResidencyPolicy(mode: .onDemand, idleEvictSeconds: 60),
      effectiveOnDemand: true,
      backend: .gguf,
      visionWeightsBytes: projectorBytes,
      mount: {
        let n = counters.recordMount()
        return "mmproj-mount-\(n)"
      },
      unmount: { _ in
        // Exercises the real CLabGGUF detach entry point on the shell model.
        lab_gguf_model_detach_vision(shellBox.pointer)
        counters.recordUnmount()
      }
    )

    // Text-only turns hold 0 mmproj bytes.
    #expect(controller.telemetry.state == .unloaded)
    #expect(controller.telemetry.residentBytes == 0)
    #expect(!lab_gguf_model_has_vision(shell))

    // Image arrival mounts mmproj.
    _ = try await controller.beginImageTurn()
    #expect(controller.telemetry.state == .resident)
    #expect(controller.telemetry.residentBytes == projectorBytes)
    controller.endImageTurn()

    // Eviction calls lab_gguf_model_detach_vision(shell) -> 0 bytes, warm text KV slots & kept_epoch untouched!
    let freed = controller.evictIfIdle(reason: .idleTTL)
    #expect(freed == projectorBytes)
    #expect(controller.telemetry.state == .evicted)
    #expect(controller.telemetry.residentBytes == 0)
    #expect(controller.telemetry.reclaimedBytes == projectorBytes)
    #expect(!lab_gguf_model_has_vision(shell))

    var slotsAfter: size_t = 0
    var bytesAfter: size_t = 0
    var epochAfter: UInt64 = 0
    lab_gguf_warm_slot_stats_for_testing(shell, &slotsAfter, &bytesAfter, &epochAfter)
    #expect(slotsAfter == slotsBefore, "Detaching GGUF mmproj must not drop warm text KV slots")
    #expect(bytesAfter == bytesBefore, "Detaching GGUF mmproj must not shrink or corrupt warm text KV bytes")
    #expect(epochAfter == epochBefore, "Detaching GGUF mmproj must not bump kept_epoch")

    // Warm reload succeeds cleanly.
    let reloaded = try await controller.beginImageTurn()
    #expect(reloaded == "mmproj-mount-2")
    #expect(controller.telemetry.state == .resident)
    #expect(controller.telemetry.loadCount == 2)
    controller.endImageTurn()
    controller.shutdown()
  }

  @Test func engineStatusJSONRoundTripIncludesVisionResidencyTelemetry() throws {
    let telemetry = OnDemandVisionResidencyTelemetry(
      policy: .autoTightFit,
      effectiveOnDemand: true,
      backend: .mlx,
      state: .evicted,
      idleEvictSeconds: 60,
      visionWeightsBytes: 1_200_000_000,
      residentBytes: 0,
      peakResidentBytes: 1_200_000_000,
      reclaimedBytes: 1_200_000_000,
      loadCount: 1,
      evictionCount: 1,
      lastUsedAt: 1_763_680_000,
      lastReloadLatencyMs: 142.5,
      lastEvictionReason: .idleTTL
    )
    var loaded = EngineStatus.LoadedModel(
      id: "mlx/qwen3-vl-test",
      name: "Qwen3-VL Test",
      format: "mlx",
      contextTokens: 32_768,
      trainedContextTokens: 131_072,
      weightsBytes: 16_000_000_000,
      loadedAt: 1_763_679_900,
      loadSeconds: 1.8,
      supportsTools: true
    )
    loaded.visionResidency = telemetry
    let data = try JSONEncoder().encode(loaded)
    let decoded = try JSONDecoder().decode(EngineStatus.LoadedModel.self, from: data)
    #expect(decoded.visionResidency == telemetry)

    // Confirm raw JSON schema matches TypeScript `orvletVisionResidencyTelemetrySchema`.
    let json = try JSONSerialization.jsonObject(with: data) as? [String: Any]
    let vr = json?["visionResidency"] as? [String: Any]
    #expect(vr?["policy"] as? String == "autoTightFit")
    #expect(vr?["effectiveOnDemand"] as? Bool == true)
    #expect(vr?["backend"] as? String == "mlx")
    #expect(vr?["state"] as? String == "evicted")
    #expect(vr?["residentBytes"] as? Int == 0)
    #expect(vr?["reclaimedBytes"] as? Int == 1_200_000_000)
    #expect(vr?["lastEvictionReason"] as? String == "idle_ttl")
  }
}
