// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import MLXLMCommon
import Testing

@testable import OrvletEngine

@Suite(.serialized) struct SharedPromptPrefixTreeTests {
  /// Locates MLX's Metal library when this suite runs in its own test process.
  init() { MetalLibraryAnchor.register }

  private let identity = "model/upstream/balanced-boundary-v3"

  private func candidate(
    _ partition: PromptCachePartition, tokens: [Int], chunks: [Int],
    governor: EngineGovernor, identity: String? = nil
  ) throws -> SharedPromptCacheCandidate {
    let cache = KVCacheSimple()
    _ = cache.update(
      keys: MLXArray.zeros([1, 1, tokens.count, 4]),
      values: MLXArray.zeros([1, 1, tokens.count, 4]))
    let lease = try governor.reserveModelMemory(
      NativeMemoryEstimate(cacheBytes: UInt64(tokens.count) * 1024, overheadBytes: 0),
      job: UUID().uuidString)
    let schedule = NativePromptSchedule(chunks)
    let boundary = NativePromptBoundaryRow(MLXArray.zeros([1, 1, 16]), schedule: schedule)
    return SharedPromptCacheCandidate(
      identity: identity ?? self.identity, partition: partition,
      tokens: tokens, cache: [cache], boundary: boundary, lease: lease)
  }

  @Test func samePartitionReusesOnlyTheLongestScheduleProvedPrefixAndGetsAnIndependentCache()
    throws
  {
    let governor = EngineGovernor(observeSystem: false)
    let tree = SharedPromptPrefixTree()
    let partition = PromptCachePartition(key: "branch-scope", salt: nil)
    let parentTokens = Array(1...9)
    let childTokens = Array(1...8) + [99, 100]
    let source = try candidate(
      partition, tokens: parentTokens, chunks: [4, 4, 1], governor: governor)
    let sourceAdmission = tree.begin(partition: partition, ownerLocal: true)
    #expect(tree.publish(sourceAdmission, identity: identity, partition: partition, main: source))

    let childAdmission = tree.begin(partition: partition, ownerLocal: true)
    let reused = tree.take(
      childAdmission, identity: identity, partition: partition, prompt: childTokens,
      schedule: NativePromptSchedule([4, 4, 2]))
    #expect(reused?.tokens == 8)
    #expect(
      (reused?.boundary.map { _ in true } ?? false) == false,
      "partial reuse must prefill the suffix from a proved chunk boundary")
    let sourceBefore = source.cache[0].state[0].asData(access: .copy).data
    _ = reused?.cache[0].update(
      keys: MLXArray.ones([1, 1, 1, 4]), values: MLXArray.ones([1, 1, 1, 4]))
    #expect(
      source.cache[0].state[0].asData(access: .copy).data == sourceBefore,
      "a branch write must not mutate the parent leaf")
    #expect(source.cache[0].offset == 9)
  }

  @Test func aDistinctPartitionStaysColdEvenWhenModelAndPromptMatch() throws {
    let governor = EngineGovernor(observeSystem: false)
    let tree = SharedPromptPrefixTree()
    let sourcePartition = PromptCachePartition(key: "isolated-source", salt: nil)
    let targetPartition = PromptCachePartition(key: "isolated-target", salt: nil)
    let tokens = Array(1...9)
    let source = try candidate(
      sourcePartition, tokens: tokens, chunks: [4, 4, 1], governor: governor)
    #expect(
      tree.publish(
        tree.begin(partition: sourcePartition, ownerLocal: true), identity: identity,
        partition: sourcePartition, main: source))

    let result = tree.take(
      tree.begin(partition: targetPartition, ownerLocal: true), identity: identity,
      partition: targetPartition, prompt: tokens, schedule: NativePromptSchedule([4, 4, 1]))
    #expect(result?.tokens == nil)
    #expect(
      tree.branchCount == 1, "a miss in one partition must not consume another partition's leaf")
  }

  @Test func exactSharedPromptCanReplayItsCopiedBoundaryButDifferentIdentityAndCallerCannotReadIt()
    throws
  {
    let governor = EngineGovernor(observeSystem: false)
    let tree = SharedPromptPrefixTree()
    let sourcePartition = PromptCachePartition(key: "same-prompt-scope", salt: nil)
    let tokens = Array(1...9)
    let source = try candidate(
      sourcePartition, tokens: tokens, chunks: [4, 4, 1], governor: governor)
    #expect(
      tree.publish(
        tree.begin(partition: sourcePartition, ownerLocal: true), identity: identity,
        partition: sourcePartition, main: source))

    let local = tree.begin(partition: sourcePartition, ownerLocal: true)
    #expect(
      tree.take(
        local, identity: identity, partition: sourcePartition, prompt: tokens,
        schedule: NativePromptSchedule([4, 4, 1]))?.boundary.map { _ in true } ?? false)
    #expect(
      tree.take(
        local, identity: identity, partition: sourcePartition, prompt: tokens,
        schedule: NativePromptSchedule([3, 3, 3]))?.tokens == nil,
      "an exact token match still requires the same recorded prefill schedule")
    #expect(
      tree.take(
        local, identity: identity, partition: sourcePartition, prompt: tokens,
        schedule: nil)?.tokens == nil,
      "an unknown consumer schedule cannot replay a shared boundary")
    #expect(
      tree.take(
        local, identity: "another-model", partition: sourcePartition, prompt: tokens,
        schedule: NativePromptSchedule([4, 4, 1]))?.tokens == nil)
    let remote = tree.begin(partition: sourcePartition, ownerLocal: false)
    #expect(
      tree.take(
        remote, identity: identity, partition: sourcePartition, prompt: tokens,
        schedule: NativePromptSchedule([4, 4, 1]))?.tokens == nil)
  }

  @Test func incompatibleSchedulesNeverReuseEvenWhenTheTokenPrefixMatches() throws {
    let governor = EngineGovernor(observeSystem: false)
    let tree = SharedPromptPrefixTree()
    let sourcePartition = PromptCachePartition(key: "schedule-scope", salt: nil)
    let tokens = Array(1...10)
    let source = try candidate(
      sourcePartition, tokens: tokens, chunks: [4, 4, 2], governor: governor)
    #expect(
      tree.publish(
        tree.begin(partition: sourcePartition, ownerLocal: true), identity: identity,
        partition: sourcePartition, main: source))

    let reused = tree.take(
      tree.begin(partition: sourcePartition, ownerLocal: true), identity: identity,
      partition: sourcePartition, prompt: Array(1...11), schedule: NativePromptSchedule([5, 4, 2]))
    #expect(reused?.tokens == nil)
  }

  @Test func pairedLookupRequiresBothCompatibleBranchesAndEqualReusedTokenCounts() throws {
    let governor = EngineGovernor(observeSystem: false)
    let tree = SharedPromptPrefixTree()
    let sourcePartition = PromptCachePartition(key: "paired-scope", salt: nil)
    let tokens = Array(1...9)
    let main = try candidate(
      sourcePartition, tokens: tokens, chunks: [4, 4, 1], governor: governor)
    let draft = try candidate(
      sourcePartition, tokens: tokens, chunks: [4, 4, 1], governor: governor,
      identity: identity)
    let admission = tree.begin(partition: sourcePartition, ownerLocal: true)
    #expect(
      tree.publish(
        admission, identity: identity, partition: sourcePartition, main: main, draft: draft))
    let target = tree.begin(partition: sourcePartition, ownerLocal: true)
    let paired = tree.takePaired(
      target, identity: identity, partition: sourcePartition,
      prompt: Array(1...8) + [90, 91], mainSchedule: NativePromptSchedule([4, 4, 2]),
      draftSchedule: NativePromptSchedule([4, 4, 2]))
    #expect(
      paired?.tokens == 8 && paired?.main.first?.offset == 8 && paired?.draft.first?.offset == 8)

    let unpaired = SharedPromptPrefixTree()
    #expect(
      unpaired.publish(
        unpaired.begin(partition: sourcePartition, ownerLocal: true), identity: identity,
        partition: sourcePartition, main: main))
    #expect(
      unpaired.takePaired(
        unpaired.begin(partition: sourcePartition, ownerLocal: true), identity: identity,
        partition: sourcePartition, prompt: Array(1...8) + [90, 91],
        mainSchedule: NativePromptSchedule([4, 4, 2]),
        draftSchedule: NativePromptSchedule([4, 4, 2]))?.tokens == nil)
  }

  @Test func clearEpochFencesPublishingAndRemovesTheSourceBranch() throws {
    let governor = EngineGovernor(observeSystem: false)
    let tree = SharedPromptPrefixTree()
    let parent = PromptCachePartition(key: "clear-parent", salt: nil)
    let child = PromptCachePartition(key: "clear-child", salt: nil)
    let tokens = Array(1...9)
    let stale = try candidate(child, tokens: tokens, chunks: [4, 4, 1], governor: governor)
    let staleAdmission = tree.begin(partition: child, ownerLocal: true)
    tree.clear()
    #expect(!tree.publish(staleAdmission, identity: identity, partition: child, main: stale))

    let source = try candidate(parent, tokens: tokens, chunks: [4, 4, 1], governor: governor)
    #expect(
      tree.publish(
        tree.begin(partition: parent, ownerLocal: true), identity: identity,
        partition: parent, main: source))
    tree.clear(parent)
    #expect(
      tree.take(
        tree.begin(partition: parent, ownerLocal: true), identity: identity, partition: parent,
        prompt: tokens, schedule: NativePromptSchedule([4, 4, 1]))?.tokens == nil)
  }

  @Test func boundedTreeEvictsTheLeastRecentlyUsedBranch() throws {
    let governor = EngineGovernor(observeSystem: false)
    let tree = SharedPromptPrefixTree()
    var candidates: [SharedPromptCacheCandidate] = []
    for index in 0..<SharedPromptPrefixTree.maximumBranches {
      let partition = PromptCachePartition(key: "branch-\(index)", salt: nil)
      let source = try candidate(
        partition, tokens: [index + 1, 2, 3, 4], chunks: [2, 2], governor: governor)
      #expect(
        tree.publish(
          tree.begin(partition: partition, ownerLocal: true), identity: identity,
          partition: partition, main: source))
      candidates.append(source)
    }
    let recentlyUsedPartition = PromptCachePartition(key: "branch-0", salt: nil)
    #expect(
      tree.take(
        tree.begin(partition: recentlyUsedPartition, ownerLocal: true), identity: identity,
        partition: recentlyUsedPartition, prompt: [1, 2, 3, 99],
        schedule: NativePromptSchedule([2, 2]))?.tokens == 2)
    let newestPartition = PromptCachePartition(
      key: "branch-\(SharedPromptPrefixTree.maximumBranches)", salt: nil)
    let newest = try candidate(
      newestPartition, tokens: [SharedPromptPrefixTree.maximumBranches + 1, 2, 3, 4],
      chunks: [2, 2], governor: governor)
    #expect(
      tree.publish(
        tree.begin(partition: newestPartition, ownerLocal: true), identity: identity,
        partition: newestPartition, main: newest))
    candidates.append(newest)
    #expect(candidates.count == SharedPromptPrefixTree.maximumBranches + 1)
    #expect(tree.branchCount == SharedPromptPrefixTree.maximumBranches)
    let recentlyUsed = tree.take(
      tree.begin(partition: recentlyUsedPartition, ownerLocal: true), identity: identity,
      partition: recentlyUsedPartition, prompt: [1, 2, 3, 99],
      schedule: NativePromptSchedule([2, 2]))
    #expect(recentlyUsed?.tokens == 2)
    let leastRecentPartition = PromptCachePartition(key: "branch-1", salt: nil)
    let evictedLeastRecent = tree.take(
      tree.begin(partition: leastRecentPartition, ownerLocal: true), identity: identity,
      partition: leastRecentPartition, prompt: [2, 2, 3, 99],
      schedule: NativePromptSchedule([2, 2]))
    #expect(evictedLeastRecent?.tokens == nil)
  }

  @Test func branchIndexDoesNotKeepAnEvictedCacheOrItsReservationAlive() throws {
    let governor = EngineGovernor(observeSystem: false)
    let tree = SharedPromptPrefixTree()
    let partition = PromptCachePartition(key: "weak-branch", salt: nil)
    var source: SharedPromptCacheCandidate? = try candidate(
      partition, tokens: [1, 2, 3, 4], chunks: [4], governor: governor)
    #expect(
      tree.publish(
        tree.begin(partition: partition, ownerLocal: true), identity: identity,
        partition: partition, main: source))
    #expect(governor.reservedBytes > 0)

    source = nil
    #expect(tree.branchCount == 0)
    #expect(governor.reservedBytes == 0)
  }
}
