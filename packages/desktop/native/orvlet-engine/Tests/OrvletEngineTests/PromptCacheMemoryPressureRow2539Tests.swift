// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

// Run with: node packages/desktop/scripts/run-orvlet-engine-swift.mjs test --filter PromptCacheMemoryPressureRow2539Tests
// specs/orvlet-engine-cache-and-reasoning.md, "RAM prefix cache and memory pressure" (row 2539).

import Foundation
import Testing
@testable import OrvletEngine

@Suite(.serialized) struct PromptCacheMemoryPressureRow2539Tests {
  private final class Spare: @unchecked Sendable {
    private let lock = NSLock(); private var value: UInt64
    init(_ value: UInt64) { self.value = value }
    var bytes: UInt64 { get { lock.withLock { value } } set { lock.withLock { value = newValue } } }
  }

  @Test func theRamTierGrowsOnlyIntoSpareMemoryAndReturnsItOnAWarning() {
    let spare = Spare(1 << 40)
    let governor = EngineGovernor(budget: NativeMemoryBudget(physical: 64 << 30, recommended: 48 << 30),
      observeSystem: false, systemAvailable: { spare.bytes })
    let store = NativePromptReuse()
    let id = governor.addPressureReleaser { store.releaseForMemoryPressure().bytes }
    defer { governor.removePressureReleaser(id) }
    let tokens = Array(0..<64)
    CacheAndReasoningTests.turn(store, PromptCachePartition(key: "a", salt: nil), tokens, governor: governor)
    CacheAndReasoningTests.turn(store, PromptCachePartition(key: "b", salt: nil), tokens, governor: governor)
    let held = store.retainedMemoryBytes { UInt64($0) * 1024 }.values.reduce(0, +)
    #expect(store.retainedMemoryBytes { _ in 0 }.count == 2 && held > 0)

    // No spare memory: a new entry is refused (older ones are evicted to try, then it is dropped).
    spare.bytes = 0
    CacheAndReasoningTests.turn(store, PromptCachePartition(key: "c", salt: nil), tokens, governor: governor)
    #expect(store.retainedMemoryBytes { _ in 0 }[PromptCachePartition(key: "c", salt: nil)] == nil)

    // Refill with spare available, then inject a pressure warning.
    spare.bytes = 1 << 40
    CacheAndReasoningTests.turn(store, PromptCachePartition(key: "d", salt: nil), tokens, governor: governor)
    let before = store.retainedMemoryBytes { _ in 0 }.values.reduce(0, +)
    #expect(before > 0)
    var warning = NativeSystemConditions(thermalState: 0, lowPowerMode: false)
    warning.memoryPressure = 1
    governor.record(warning)
    #expect(store.retainedMemoryBytes { _ in 0 }.isEmpty)
    let status = governor.promptCachePressureRelease
    #expect(status.releases == 1 && status.lastReleasedBytes == before && status.lastLevel == 1 && status.lastAt != nil)
    #expect(governor.reservedBytes == 0)

    // A normal event releases nothing.
    governor.record(NativeSystemConditions(thermalState: 0, lowPowerMode: false))
    #expect(governor.promptCachePressureRelease.releases == 1)
  }
}
