// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import Testing

@testable import OrvletEngine

/// Real-model acceptance for row 1211 (specs/shared-prefix-state-trees-v153-row-1211.md,
/// "Qualification"): a second branch conversation that shares a system prompt with a first branch
/// of the same cache partition, but has no private cache of its own, reuses the first branch's
/// key/value state through the shared prefix tree and still produces the output of a no-cache run.
/// Memory is accounted through the single EngineGovernor.
/// This test never downloads models; set ORVLET_ENGINE_TEST_MODEL_HOME to a home that already holds
/// the model.
@Suite(.serialized) struct SharedPromptPrefixTreeModelTests {
  init() { MetalLibraryAnchor.register }

  private static let repository = "mlx-community/Qwen3-0.6B-4bit"
  private static let system = (1...24).map {
    "Rule \($0): answer in clear English, stay brief, and never invent facts about item \($0)."
  }.joined(separator: " ")
  private static let branchA = "List several common hand tools and explain one use for each."
  private static let branchB = "Explain how a bicycle hand pump works, step by step."

  private func host(home: String, governor: EngineGovernor) -> EngineModelHost {
    var options = EngineOptions()
    options.home = home
    options.promptReuse = true
    return EngineModelHost(governor: governor, options: options)
  }

  private func modelID(_ host: EngineModelHost) async -> String? {
    await host.models().first {
      $0.kind == "chat" && $0.format == "mlx"
        && ($0.id == Self.repository || $0.id.hasPrefix(Self.repository + "/"))
    }?.id
  }

  private func request(_ user: String, partition: String, maxTokens: Int = 24)
    -> LocalInferenceRequest
  {
    var request = LocalInferenceRequest(
      messages: [
        .init(role: .system, content: Self.system), .init(role: .user, content: user),
      ],
      tools: [], toolChoice: .none, parallelTools: false, maxTokens: maxTokens, temperature: 0)
    request.cachePartition = PromptCachePartition(key: "row1211-\(partition)", salt: nil)
    return request
  }

  private func partitionStats(_ host: EngineModelHost, _ key: String) async
    -> PromptCacheStats.Partition?
  {
    let id = PromptCachePartition(key: "row1211-\(key)", salt: nil).id
    return await host.promptCacheStats().partitions.first { $0.id == id }
  }

  private func settle(_ governor: EngineGovernor, to target: UInt64) async throws {
    for _ in 0..<200 where governor.reservedBytes != target {
      try await Task.sleep(for: .milliseconds(25))
    }
  }

  @Test func secondBranchReusesTheFirstBranchPrefixWithAColdPrivateCache() async throws {
    guard let home = ProcessInfo.processInfo.environment["ORVLET_ENGINE_TEST_MODEL_HOME"] else {
      print("skipped: set ORVLET_ENGINE_TEST_MODEL_HOME with \(Self.repository)")
      return
    }
    let governor = EngineGovernor(observeSystem: false)
    let sharedHost = host(home: home, governor: governor)
    let coldGovernor = EngineGovernor(observeSystem: false)
    let coldHost = host(home: home, governor: coldGovernor)
    guard let model = await modelID(sharedHost), let coldModel = await modelID(coldHost) else {
      print("skipped: \(Self.repository) must already exist in ORVLET_ENGINE_TEST_MODEL_HOME")
      await sharedHost.shutdown()
      await coldHost.shutdown()
      return
    }
    do {
      // Two slots select the owner-local shared-tree path (single-slot engines use the private path).
      _ = try await sharedHost.load(
        model, profile: NativeLoadProfile(context: .tokens(4096), parallel: 2))
      // The baseline uses the same batched decode configuration, so only the cache differs.
      _ = try await coldHost.load(
        coldModel, profile: NativeLoadProfile(context: .tokens(4096), parallel: 2))
      let residentBytes = governor.reservedBytes
      #expect(residentBytes > 0, "the resident model holds one governor reservation")

      // No-cache baseline: a fresh partition on a separate engine of the same configuration.
      let baseline = try await coldHost.complete(
        model: coldModel, request: request(Self.branchB, partition: "baseline"))
      #expect(baseline.cachedPromptTokens == 0, "the baseline run is cold")

      // Branch A seeds the partition; it has nothing to reuse.
      let first = try await sharedHost.complete(
        model: model, request: request(Self.branchA, partition: "tree"))
      #expect(first.cachedPromptTokens == 0, "the first branch prefills cold")
      let afterFirst = try #require(await partitionStats(sharedHost, "tree"))
      #expect(afterFirst.retained && afterFirst.requests == 1 && afterFirst.hits == 0)
      let retainedBytes = governor.reservedBytes
      #expect(retainedBytes > residentBytes, "the kept branch cache is reserved in the governor")
      #expect(afterFirst.bytes > 0)

      // Branch B has never run in this partition: its private cache is cold. Only the shared
      // prefix tree can supply the system prompt state.
      let second = try await sharedHost.complete(
        model: model, request: request(Self.branchB, partition: "tree"))
      #expect(second.cachedPromptTokens >= 32, "the second branch reuses the shared system prompt")
      #expect(second.cachedPromptTokens < second.promptTokens, "a suffix is always prefilled")
      #expect(
        second.cachedPromptTokens <= first.promptTokens,
        "reuse never exceeds the tokens the first branch had cached")
      #expect(!second.text.isEmpty)
      #expect(second.text == baseline.text, "prefix reuse preserves the greedy no-cache output")
      #expect(second.promptTokens == baseline.promptTokens)
      let afterSecond = try #require(await partitionStats(sharedHost, "tree"))
      #expect(afterSecond.requests == 2 && afterSecond.hits == 1 && afterSecond.misses == 1)
      #expect(
        afterSecond.reusedTokens == second.cachedPromptTokens,
        "the partition counters report the tokens the branch reused")
      #expect(
        governor.reservedBytes <= retainedBytes * 2,
        "the second branch replaces the kept cache instead of accumulating")

      // A different partition with the same model and prompt never sees the shared state.
      let isolated = try await sharedHost.complete(
        model: model, request: request(Self.branchB, partition: "isolated"))
      #expect(isolated.cachedPromptTokens == 0, "another partition cold-prefills")
      #expect(isolated.text == baseline.text)

      // Eviction: the store keeps at most maximumEntries partitions and the governor follows.
      for index in 0..<NativePromptReuse.maximumEntries + 1 {
        _ = try await sharedHost.complete(
          model: model, request: request(Self.branchA, partition: "fill-\(index)", maxTokens: 4))
      }
      let stats = await sharedHost.promptCacheStats()
      #expect(stats.entries <= NativePromptReuse.maximumEntries)
      let evictedFirstFill = try #require(await partitionStats(sharedHost, "fill-0"))
      #expect(!evictedFirstFill.retained, "the oldest partition was evicted to stay within bounds")
      let held = governor.reservedBytes
      #expect(held > residentBytes)
      #expect(
        held - residentBytes <= UInt64(NativePromptReuse.maximumEntries) * (retainedBytes - residentBytes) * 2,
        "kept cache reservations stay bounded by the entry cap")

      // Clearing releases every kept-cache lease: only the resident model remains reserved.
      _ = try await sharedHost.clearPromptCache(nil)
      try await settle(governor, to: residentBytes)
      #expect(governor.reservedBytes == residentBytes, "clearing returns the governor to the model alone")
      #expect(await sharedHost.promptCacheStats().entries == 0)

      await sharedHost.shutdown()
      await coldHost.shutdown()
    } catch {
      await sharedHost.shutdown()
      await coldHost.shutdown()
      throw error
    }
  }
}
