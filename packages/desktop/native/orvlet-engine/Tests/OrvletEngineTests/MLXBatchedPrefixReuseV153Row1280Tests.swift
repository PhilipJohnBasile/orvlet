// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import Testing
@testable import OrvletEngine

/// Model-backed acceptance for row 1280: two concurrent requests in the same explicitly shared
/// cache partition clone a completed prefix, while the continuous MLX driver batches their decode.
/// This test never downloads models; set ORVLET_ENGINE_TEST_MODEL_HOME to a local model cache.
@Suite(.serialized) struct MLXBatchedPrefixReuseV153Row1280Tests {
  init() { MetalLibraryAnchor.register }

  private static let modelRepository = "mlx-community/Qwen3-0.6B-4bit"
  private static let sharedSystemPrompt = (1...24).map {
    "Rule \($0): answer in clear English and explain the reasoning in concrete terms."
  }.joined(separator: " ")

  private func host(home: String) -> EngineModelHost {
    var options = EngineOptions()
    options.home = home
    return EngineModelHost(governor: EngineGovernor(observeSystem: false), options: options)
  }

  private func modelID(_ host: EngineModelHost) async -> String? {
    await host.models().first { $0.kind == "chat" && $0.format == "mlx"
      && ($0.id == Self.modelRepository || $0.id.hasPrefix(Self.modelRepository + "/")) }?.id
  }

  private func request(_ user: String, partition: String) -> LocalInferenceRequest {
    var request = LocalInferenceRequest(
      messages: [
        .init(role: .system, content: Self.sharedSystemPrompt),
        .init(role: .user, content: user),
      ],
      tools: [], toolChoice: .none, parallelTools: false, maxTokens: 128, temperature: 0)
    request.cachePartition = PromptCachePartition(key: "row1280-\(partition)", salt: nil)
    return request
  }

  @Test func concurrentSiblingRequestsReuseTheSharedPrefixAndMatchColdOutput() async throws {
    guard let home = ProcessInfo.processInfo.environment["ORVLET_ENGINE_TEST_MODEL_HOME"] else {
      print("skipped: set ORVLET_ENGINE_TEST_MODEL_HOME with \(Self.modelRepository)")
      return
    }
    let batchHost = host(home: home)
    let serialHost = host(home: home)
    guard let batchModel = await modelID(batchHost), let serialModel = await modelID(serialHost) else {
      print("skipped: \(Self.modelRepository) must already exist in ORVLET_ENGINE_TEST_MODEL_HOME")
      await batchHost.shutdown()
      await serialHost.shutdown()
      return
    }

    do {
      _ = try await batchHost.load(batchModel,
        profile: NativeLoadProfile(context: .tokens(4096), parallel: 2))
      _ = try await serialHost.load(serialModel, profile: NativeLoadProfile(context: .tokens(4096)))

      // Seed one eligible shared partition. Its sibling requests may clone the completed prefix;
      // distinct cache partitions must never reuse one another's prefix state.
      _ = try await batchHost.complete(model: batchModel,
        request: request("List several common hand tools and explain one use for each.", partition: "shared-session"))

      let branchB = request("Explain how a bicycle hand pump works, step by step.", partition: "shared-session")
      let branchC = request("Explain how a kitchen thermometer measures temperature, step by step.", partition: "shared-session")
      let coldB = try await serialHost.complete(model: serialModel,
        request: request("Explain how a bicycle hand pump works, step by step.", partition: "serial-b"))
      let coldC = try await serialHost.complete(model: serialModel,
        request: request("Explain how a kitchen thermometer measures temperature, step by step.", partition: "serial-c"))

      let batched = try await withThrowingTaskGroup(of: (Int, LocalChatCompletion).self) { group in
        group.addTask { (0, try await batchHost.complete(model: batchModel, request: branchB)) }
        group.addTask { (1, try await batchHost.complete(model: batchModel, request: branchC)) }
        var results = Array<LocalChatCompletion?>(repeating: nil, count: 2)
        for try await (index, result) in group { results[index] = result }
        return try results.map { try #require($0) }
      }

      #expect(batched[0].cachedPromptTokens >= 32,
        "the first concurrent branch reuses the proven shared prefix")
      #expect(batched[1].cachedPromptTokens >= 32,
        "the second concurrent branch reuses the same prefix from an independent cache clone")
      #expect(batched[0].text == coldB.text, "prefix reuse preserves deterministic output for branch B")
      #expect(batched[1].text == coldC.text, "prefix reuse preserves deterministic output for branch C")

      let isolated = try await batchHost.complete(model: batchModel,
        request: request("Describe how a rain gauge collects water.", partition: "isolated-session"))
      #expect(isolated.cachedPromptTokens == 0,
        "a distinct cache partition cannot reuse the shared-session prefix")

      var batching = await batchHost.status().batching
      for _ in 0..<120 where (batching?.sharedSteps ?? 0) == 0 {
        try await Task.sleep(for: .milliseconds(10))
        batching = await batchHost.status().batching
      }
      let finalBatching = try #require(batching)
      #expect(finalBatching.peak >= 2, "at least two MLX rows shared one decode step")
      #expect(finalBatching.sharedSteps > 0, "the driver recorded an actual shared model forward")

      await batchHost.shutdown()
      await serialHost.shutdown()
    } catch {
      await batchHost.shutdown()
      await serialHost.shutdown()
      throw error
    }
  }
}
