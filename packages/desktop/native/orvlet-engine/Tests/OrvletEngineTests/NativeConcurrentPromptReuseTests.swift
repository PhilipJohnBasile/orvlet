// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import MLXLMCommon
import Testing
@testable import OrvletEngine

@Suite(.serialized) struct NativeConcurrentPromptReuseTests {
  init() { MetalLibraryAnchor.register }
  private let identity = "model/upstream/shared-remainder:4"

  private func cache(_ count: Int) -> [KVCache] {
    let value = KVCacheSimple()
    _ = value.update(keys: MLXArray.zeros([1, 1, count, 4]), values: MLXArray.zeros([1, 1, count, 4]))
    return [value]
  }

  private func boundary(_ chunks: [Int]) throws -> NativePromptBoundaryRow {
    try #require(NativePromptBoundaryRow(MLXArray.zeros([1, 1, 16]), schedule: NativePromptSchedule(chunks)))
  }

  private func reserve(_ governor: EngineGovernor) -> (Int, UInt64) throws -> NativeMemoryLease {
    { bytes, row in
      try governor.reserveModelMemory(NativeMemoryEstimate(cacheBytes: UInt64(bytes) * 2, overheadBytes: row),
        job: UUID().uuidString)
    }
  }

  private func seed(_ store: NativePromptReuse, _ partition: PromptCachePartition,
    governor: EngineGovernor) throws {
    let admission = try #require(store.beginBatch(partition: partition, ownerLocal: true))
    #expect(store.takeBatch(admission: admission, key: identity, prompt: Array(1...10),
      schedule: NativePromptSchedule([4, 4, 2])) == nil)
    #expect(store.publishBatch(admission: admission, key: identity, prompt: Array(1...10),
      cache: cache(12), boundary: try boundary([4, 4, 2]), reserve: reserve(governor)))
    store.finishBatch(admission)
  }

  @Test func siblingAdmissionsCloneOneCompletedPrefixWithoutSupersedingOrAliasing() throws {
    let store = NativePromptReuse(), governor = EngineGovernor(observeSystem: false, systemAvailable: { nil })
    let partition = PromptCachePartition(key: "siblings", salt: nil)
    try seed(store, partition, governor: governor)
    let first = try #require(store.beginBatch(partition: partition, ownerLocal: true))
    let second = try #require(store.beginBatch(partition: partition, ownerLocal: true))
    let prompt = Array(1...8) + [99, 100]
    let left = try #require(store.takeBatch(admission: first, key: identity, prompt: prompt,
      schedule: NativePromptSchedule([4, 4, 2])))
    store.finishBatch(first)
    let right = try #require(store.takeBatch(admission: second, key: identity, prompt: prompt,
      schedule: NativePromptSchedule([4, 4, 2])))
    #expect(left.tokens == 8 && right.tokens == 8)
    let sourceCache = try #require(store.retained(partition)?.cache)
    let before = sourceCache[0].state[0].asData(access: .copy).data
    let other = right.cache[0].state[0].asData(access: .copy).data
    var leftCache = left.cache
    var mutated = leftCache[0].state
    mutated[0][0, 0, 0, 0] = MLXArray(Float(7))
    leftCache[0].state = mutated
    #expect(leftCache[0].state[0][0, 0, 0, 0].item(Float.self) == 7)
    #expect(sourceCache[0].state[0].asData(access: .copy).data == before)
    #expect(right.cache[0].state[0].asData(access: .copy).data == other)
    #expect(sourceCache[0].offset == 10 && right.cache[0].offset == 8)
    let stats = store.stats(enabled: true) { UInt64($0) }
    #expect(stats.hits == 2 && stats.reusedTokens == 16 && stats.requests == 3)
    #expect(store.publishBatch(admission: second, key: identity, prompt: prompt,
      cache: cache(11), boundary: try boundary([4, 4, 2]), reserve: reserve(governor)))
    store.finishBatch(second)
    _ = store.clear()
    #expect(governor.reservedBytes == 0)
  }

  @Test func clearFencesMatchingRowsWithoutSupersedingAnotherPartition() throws {
    let store = NativePromptReuse(), governor = EngineGovernor(observeSystem: false, systemAvailable: { nil })
    let a = PromptCachePartition(key: "clear-a", salt: nil), b = PromptCachePartition(key: "clear-b", salt: nil)
    try seed(store, a, governor: governor); try seed(store, b, governor: governor)
    let stale = try #require(store.beginBatch(partition: a, ownerLocal: true))
    let other = try #require(store.beginBatch(partition: b, ownerLocal: true))
    _ = store.clear(a)
    #expect(!store.publishBatch(admission: stale, key: identity, prompt: Array(1...10),
      cache: cache(10), boundary: try boundary([4, 4, 2]), reserve: reserve(governor)))
    let fresh = try #require(store.beginBatch(partition: a, ownerLocal: true))
    #expect(store.publishBatch(admission: fresh, key: identity, prompt: Array(1...10),
      cache: cache(10), boundary: try boundary([4, 4, 2]), reserve: reserve(governor)))
    store.finishBatch(stale)
    #expect(store.takeBatch(admission: other, key: identity, prompt: Array(1...10),
      schedule: NativePromptSchedule([4, 4, 2]))?.tokens == 10)
    _ = store.clear()
    #expect(!store.publishBatch(admission: fresh, key: identity, prompt: Array(1...10),
      cache: cache(10), boundary: try boundary([4, 4, 2]), reserve: reserve(governor)))
    #expect(governor.reservedBytes == 0)
  }

  @Test func idleReclamationProtectsActiveRowsAndRefusedRetentionKeepsNoExtraLease() throws {
    let store = NativePromptReuse(), governor = EngineGovernor(observeSystem: false, systemAvailable: { nil })
    let active = PromptCachePartition(key: "active", salt: nil), idle = PromptCachePartition(key: "idle", salt: nil)
    try seed(store, active, governor: governor); try seed(store, idle, governor: governor)
    let admission = try #require(store.beginBatch(partition: active, ownerLocal: true))
    let reclaimed = store.reclaimIdle(excluding: PromptCachePartition(key: "incoming", salt: nil))
    #expect(reclaimed.cleared == 1 && store.retained(active) != nil && store.retained(idle) == nil)
    let retained = governor.reservedBytes
    governor.configureWiredLimit(bytes: retained)
    #expect(!store.publishBatch(admission: admission, key: identity, prompt: Array(1...10),
      cache: cache(10), boundary: try boundary([4, 4, 2]), reserve: reserve(governor)))
    #expect(governor.reservedBytes == retained && store.retained(active) != nil)
    store.finishBatch(admission); _ = store.clear()
    #expect(governor.reservedBytes == 0)
    #expect(store.beginBatch(partition: .default, ownerLocal: true) == nil)
    #expect(store.beginBatch(partition: active, ownerLocal: false) == nil)
  }

  @Test func remainderScheduleMatchesPinnedPreparationAndTheAdmittedCeiling() throws {
    for count in [1, 63, 64, 65, 128, 129, 513] {
      let prefill = PrefillParameters(stepSize: 64, chunking: .remainder)
      var chunks: [Int] = []
      if count > prefill.resolvedStepSize() {
        _ = try prefill.forEachChunk(total: count, reserving: prefill.resolvedStepSize()) { chunks.append($0.count) }
      }
      chunks.append(count - chunks.reduce(0, +))
      let schedule = try #require(NativePromptSchedule.standard(tokens: count, prefill: prefill))
      #expect(schedule.chunks == chunks && schedule.chunks.allSatisfy { $0 <= 64 })
    }
  }
}
