// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import CLabGGUF
import Foundation
import Testing
@testable import OrvletEngine

/// Tiered macOS memory-pressure eviction for warm KV pools (`specs/orvlet-engine-context-shift.md`):
/// - `.warning` trims older idle MLX entries (retaining 1 MRU) and evicts stashed GGUF `warm_slots`
///   without bumping `kept_epoch` or disrupting any in-flight turn.
/// - `.critical` aggressively evicts all idle MLX and GGUF warm KV caches, deferring safely when a
///   turn is currently in-flight so no running generation crashes or corrupts state.
@Suite(.serialized) struct MemoryPressureEvictionTests {
  init() { MetalLibraryAnchor.register }

  private static func reserve(_ governor: EngineGovernor) -> (Int, UInt64) throws -> NativeMemoryLease {
    { tokens, rowBytes in
      try governor.reserveModelMemory(
        NativeMemoryEstimate(cacheBytes: UInt64(tokens) * 1024, overheadBytes: rowBytes),
        job: UUID().uuidString
      )
    }
  }

  @Test func warningTrimsOlderIdleMLXEntriesAndCriticalEvictsAllIdleWithoutDisruptingInFlight() {
    let governor = EngineGovernor(observeSystem: false, systemAvailable: { 1 << 40 })
    let store = NativePromptReuse()
    let p1 = PromptCachePartition(key: "oldest", salt: nil)
    let p2 = PromptCachePartition(key: "middle", salt: nil)
    let p3 = PromptCachePartition(key: "newest", salt: nil)
    let inFlight = PromptCachePartition(key: "running", salt: nil)

    CacheAndReasoningTests.turn(store, p1, Array(1...16), governor: governor)
    CacheAndReasoningTests.turn(store, p2, Array(1...24), governor: governor)
    CacheAndReasoningTests.turn(store, p3, Array(1...32), governor: governor)
    #expect(store.retained(p1) != nil && store.retained(p2) != nil && store.retained(p3) != nil)

    // Start an in-flight turn on a separate partition; it must stay untouched.
    let admission = store.begin(partition: inFlight)
    _ = store.take(admission: admission, key: "model/upstream", partition: inFlight, prompt: Array(1...8))

    // Normal pressure is a no-op.
    let normal = store.releaseForMemoryPressure(level: .normal)
    #expect(normal.cleared == 0 && normal.bytes == 0)
    #expect(store.retained(p1) != nil && store.retained(p2) != nil && store.retained(p3) != nil)

    // Warning trims older idle entries (p1, p2) while retaining the 1 most-recently-used idle entry (p3).
    let warning = store.releaseForMemoryPressure(level: .warning)
    #expect(warning.cleared == 2 && warning.bytes > 0)
    #expect(store.retained(p1) == nil && store.retained(p2) == nil)
    #expect(store.retained(p3) != nil, "warning retains the most-recently-used idle entry")

    // The in-flight turn can still stage while warning pressure ran.
    #expect(store.stage(admission: admission, key: "model/upstream", partition: inFlight,
      prompt: Array(1...8), cache: CacheAndReasoningTests.cache(8),
      boundary: CacheAndReasoningTests.boundary(tokens: 8)))

    // Critical evicts all remaining idle entries (p3) without disrupting the staged in-flight partition.
    let critical = store.releaseForMemoryPressure(level: .critical)
    #expect(critical.cleared == 1 && critical.bytes > 0)
    #expect(store.retained(p3) == nil)

    // Finishing the in-flight commit still succeeds cleanly (it was never corrupted).
    #expect(store.commit(reserve: Self.reserve(governor)))
    #expect(store.retained(inFlight) != nil)
  }

  @Test func ggufTrimWarmSlotsEvictsLRUAndZeroesWithoutBumpingKeptEpoch() throws {
    // Null safety.
    var evicted: Int32 = 99
    #expect(lab_gguf_trim_warm_slots(nil, 0, &evicted) == 0 && evicted == 0)

    let model = try #require(lab_gguf_create_empty_for_testing())
    defer { lab_gguf_free(model) }

    #expect(lab_gguf_push_warm_slot_for_testing(model, "p1", 4096, 10))
    #expect(lab_gguf_push_warm_slot_for_testing(model, "p2", 8192, 20))
    #expect(lab_gguf_push_warm_slot_for_testing(model, "p3", 16384, 30))

    var slots: size_t = 0
    var bytes: size_t = 0
    var epochBefore: UInt64 = 0
    lab_gguf_warm_slot_stats_for_testing(model, &slots, &bytes, &epochBefore)
    #expect(slots == 3 && bytes == 4096 + 8192 + 16384)

    // Trim keeping 1 MRU warm slot: evicts p1 (4096) and p2 (8192), keeps p3 (16384), epoch unchanged.
    evicted = 0
    let freedPartial = lab_gguf_trim_warm_slots(model, 1, &evicted)
    #expect(evicted == 2 && freedPartial == 4096 + 8192)
    var epochAfterPartial: UInt64 = 0
    lab_gguf_warm_slot_stats_for_testing(model, &slots, &bytes, &epochAfterPartial)
    #expect(slots == 1 && bytes == 16384)
    #expect(epochAfterPartial == epochBefore, "trimming warm slots never bumps kept_epoch")

    // Trim keeping 0 warm slots (warning tier): evicts remaining slot p3, still does not bump kept_epoch.
    evicted = 0
    let freedAll = lab_gguf_trim_warm_slots(model, 0, &evicted)
    #expect(evicted == 1 && freedAll == 16384)
    var epochAfterAll: UInt64 = 0
    lab_gguf_warm_slot_stats_for_testing(model, &slots, &bytes, &epochAfterAll)
    #expect(slots == 0 && bytes == 0)
    #expect(epochAfterAll == epochBefore)

    // Full release_kept DOES bump kept_epoch.
    _ = lab_gguf_release_kept(model)
    var epochAfterRelease: UInt64 = 0
    lab_gguf_warm_slot_stats_for_testing(model, &slots, &bytes, &epochAfterRelease)
    #expect(epochAfterRelease == epochBefore + 1)
  }

  @Test func hostHandleMemoryPressureTiersEvictionAndDefersSafelyWhileBusy() async throws {
    let governor = EngineGovernor(observeSystem: false, systemAvailable: { 1 << 40 })
    let host = EngineModelHost(governor: governor, options: EngineOptions())
    defer { Task { await host.shutdown() } }

    let engine = await host.engine
    let store = await engine.promptReuseForTesting
    let p1 = PromptCachePartition(key: "conv-1", salt: nil)
    let p2 = PromptCachePartition(key: "conv-2", salt: nil)
    let p3 = PromptCachePartition(key: "conv-3", salt: nil)
    CacheAndReasoningTests.turn(store, p1, Array(1...16), governor: governor)
    CacheAndReasoningTests.turn(store, p2, Array(1...24), governor: governor)
    CacheAndReasoningTests.turn(store, p3, Array(1...32), governor: governor)

    // Seed a tracked kept GGUF lease (owned solely by the engine) to verify warning preserves it
    // and critical evicts/defers it.
    await engine.setGGUFKeptForTesting(
      partition: "default", tokens: 512,
      lease: try governor.reserveModelMemory(NativeMemoryEstimate(cacheBytes: 64 << 20), job: "gguf-kept")
    )

    // Warning trims older MLX entries (p1, p2), keeps newest MLX entry (p3) and keeps active GGUF context.
    let warningReport = await host.handleMemoryPressure(level: .warning)
    #expect(warningReport.level == .warning)
    #expect(warningReport.mlxEntriesEvicted == 2 && warningReport.mlxBytesFreed > 0)
    #expect(!warningReport.ggufKeptEvicted && !warningReport.ggufDeferredClear)
    #expect(store.retained(p1) == nil && store.retained(p2) == nil && store.retained(p3) != nil)
    #expect(await engine.ggufKeptForTesting().tracked)

    // Mark the engine busy (simulating an in-flight turn) before critical pressure arrives.
    await engine.setBusyForTesting(true)
    let busyCritical = await host.handleMemoryPressure(level: .critical)
    #expect(busyCritical.level == .critical)
    #expect(busyCritical.mlxEntriesEvicted == 1, "idle MLX entry is still evicted immediately")
    #expect(busyCritical.ggufDeferredClear && busyCritical.mlxDeferredClear)
    #expect(!busyCritical.ggufKeptEvicted)
    #expect(await engine.ggufKeptForTesting().tracked, "kept GGUF lease is deferred while busy")

    // Once the in-flight operation ends, deferred critical clears run automatically and free the lease.
    await engine.setBusyForTesting(false)
    #expect(!(await engine.ggufKeptForTesting().tracked))
    #expect(store.retainedTokens == 0)
    #expect(governor.reservedBytes == 0)

    // Re-seed idle GGUF kept context and verify critical evicts immediately when idle.
    await engine.setGGUFKeptForTesting(
      partition: "default", tokens: 256,
      lease: try governor.reserveModelMemory(NativeMemoryEstimate(cacheBytes: 32 << 20), job: "gguf-idle")
    )
    let idleCritical = await host.handleMemoryPressure(level: .critical)
    #expect(idleCritical.ggufKeptEvicted && idleCritical.ggufKeptTokensFreed == 256 && idleCritical.ggufKeptBytesFreed == (32 << 20))
    #expect(!(await engine.ggufKeptForTesting().tracked))
    #expect(governor.reservedBytes == 0)
  }

  @Test func governorRecordDispatchesTieredPressureToHostObserver() async throws {
    let governor = EngineGovernor(observeSystem: false, systemAvailable: { 1 << 40 })
    let host = EngineModelHost(governor: governor, options: EngineOptions())
    defer { Task { await host.shutdown() } }

    let engine = await host.engine
    let store = await engine.promptReuseForTesting
    let p1 = PromptCachePartition(key: "first", salt: nil)
    let p2 = PromptCachePartition(key: "second", salt: nil)
    CacheAndReasoningTests.turn(store, p1, Array(1...16), governor: governor)
    CacheAndReasoningTests.turn(store, p2, Array(1...32), governor: governor)

    await engine.setGGUFKeptForTesting(
      partition: "default", tokens: 128,
      lease: try governor.reserveModelMemory(NativeMemoryEstimate(cacheBytes: 16 << 20), job: "gguf-obs")
    )

    // Warning via governor.record trims older MLX entry synchronously and leaves newest MLX + kept GGUF intact.
    governor.record(NativeSystemConditions(memoryPressure: 1, thermalState: 0, lowPowerMode: false))
    #expect(store.retained(p1) == nil && store.retained(p2) != nil)
    #expect(await engine.ggufKeptForTesting().tracked)

    // Critical via governor.record evicts remaining MLX entry synchronously and GGUF kept asynchronously via observer.
    governor.record(NativeSystemConditions(memoryPressure: 2, thermalState: 0, lowPowerMode: false))
    #expect(store.retained(p2) == nil)
    for _ in 0..<50 where await engine.ggufKeptForTesting().tracked {
      try await Task.sleep(for: .milliseconds(10))
    }
    #expect(!(await engine.ggufKeptForTesting().tracked))
    #expect(governor.reservedBytes == 0)
    #expect(governor.promptCachePressureRelease.lastLevel == 2)
    #expect(governor.promptCachePressureRelease.totalReleasedBytes >= (16 << 20))
  }
}
