// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLXLMCommon
import Testing
@testable import OrvletEngine

/// Row 2607: a requested context that does not fit at the load's prefill step is kept by lowering
/// the step, not the context (specs/orvlet-engine-autofit-prefill-step-row-2607.md).
@Suite(.serialized) struct AutofitPrefillStepRow2607Tests {
  init() { MetalLibraryAnchor.register }

  static var home: String? { ProcessInfo.processInfo.environment["ORVLET_ENGINE_TEST_MODEL_HOME"] }
  static let model = "mlx-community/Qwen3-0.6B-4bit"

  @Test func loadTriesSmallerStepsBeforeLoweringOrRefusingAContext() throws {
    let cache = KVCacheCost(bytesPerToken: 2_000)
    let chunks = NativeMLXPhasePricing.loadChunkCandidates(preferredChunk: 2048)
    #expect(chunks == [2048, 1024, 512, 256, 128, 64, 32])
    func working(_ chunk: Int) -> UInt64 { UInt64(chunk) * 1_000_000 }
    let kv = try cache.bytes(tokens: 8192)

    // A budget that holds 8192 tokens at the 512 step but not at 1024.
    let fit = try NativeContextFit.chooseFitting(
      requested: .tokens(8192), trainedTokens: 32_768, cache: cache, chunks: chunks,
      workingBytes: working, availableBytes: working(512) + kv + 1)
    #expect(fit.contextTokens == 8192, "the requested context is kept")
    #expect(fit.prefillStepTokens == 512, "the first step that fits is reported")

    // Automatic settles a context at the smaller step instead of refusing below its minimum.
    let automatic = try NativeContextFit.chooseFitting(
      requested: .automatic, trainedTokens: 32_768, cache: cache, chunks: chunks,
      workingBytes: working, availableBytes: working(512) + kv + 1)
    #expect(automatic.contextTokens == 8192 && automatic.prefillStepTokens == 512)

    // A context no step can hold is still refused, and the refusal comes from the smallest step.
    #expect(throws: CoreFailure.self) {
      _ = try NativeContextFit.chooseFitting(
        requested: .tokens(16_384), trainedTokens: 32_768, cache: cache, chunks: chunks,
        workingBytes: working, availableBytes: working(32) + kv + 1)
    }

    // No phase pricing keeps the library default and its first-fit behavior.
    let plain = try NativeContextFit.chooseFitting(
      requested: .tokens(8192), trainedTokens: 32_768, cache: cache,
      chunks: [PrefillParameters.defaultStepSize], workingBytes: { _ in 0 },
      availableBytes: kv + 1)
    #expect(plain.contextTokens == 8192)
    #expect(plain.prefillStepTokens == PrefillParameters.defaultStepSize)
  }

  @Test func realLoadKeepsARequestedContextByReducingThePrefillStep() async throws {
    guard let home = Self.home else { print("skipped: ORVLET_ENGINE_TEST_MODEL_HOME not set"); return }
    var options = EngineOptions(); options.home = home
    let governor = EngineGovernor(observeSystem: false)
    let host = EngineModelHost(governor: governor, options: options)
    guard let entry = await host.models().first(where: { $0.id == Self.model }) else {
      print("skipped: \(Self.model) is not installed"); return
    }
    guard let inspected = try? await LocalMLXModel.inspect(entry.location),
      let geometry = inspected.cacheGeometry else {
      print("skipped: \(Self.model) has no inspectable cache geometry"); return
    }
    let root = (try? Data(contentsOf: entry.location.appendingPathComponent("config.json")))
      .flatMap { try? JSONSerialization.jsonObject(with: $0) as? [String: Any] }
    guard let text = root.flatMap({ ($0["text_config"] as? [String: Any]) ?? $0 }),
      let hidden = text["hidden_size"] as? Int, let intermediate = text["intermediate_size"] as? Int,
      let vocabulary = text["vocab_size"] as? Int, let heads = text["num_attention_heads"] as? Int,
      let kvHeads = text["num_key_value_heads"] as? Int, let headDim = text["head_dim"] as? Int else {
      print("skipped: \(Self.model) config is not the expected Qwen3 geometry"); return
    }
    let pricing = NativeMLXPhasePricing(
      hiddenSize: hidden, intermediateSize: intermediate,
      attentionWidth: (heads + 2 * kvHeads) * headDim, vocabularySize: vocabulary)
    let cache = geometry.cost(.float16)
    let kv = try cache.bytes(tokens: 8192)
    let wide = try pricing.workingBytes(chunk: 512)
    let narrow = try pricing.workingBytes(chunk: 256)
    #expect(wide > narrow + (64 << 20), "a smaller step prices meaningfully less working memory")
    // Resident weights plus their fixed overhead, the full 8192-token cache, and the 256 step's
    // working memory. The 512 step needs more than this budget's spare bytes.
    let resident = inspected.weightsBytes + (512 << 20)
    let limit = resident + kv + narrow + (48 << 20)
    governor.configureWiredLimit(bytes: limit)
    let status = try await host.load(entry.id, profile: .init(context: .tokens(8192)))
    #expect(status.model?.contextTokens == 8192, "the requested context is kept, not lowered")
    let step = try #require(status.model?.prefillChunk)
    #expect(step < 512 && step >= 32, "the app is told the reduced prefill step (\(step))")
    #expect(step == 256, "the first step whose working memory fits is chosen")
    let text_ = "Remember the animal. " + String(repeating: "The red fox runs across the green field. ", count: 600)
      + "What animal appears in the list? Reply in one word."
    let answer = try await host.complete(model: entry.id,
      messages: [.init(role: .user, content: text_)], maxTokens: 8, temperature: 0)
    #expect(answer.promptTokens > 4096 && answer.promptTokens <= 8192)
    #expect(!answer.text.isEmpty)
    print("row2607: context=\(status.model?.contextTokens ?? 0) step=\(step) prompt=\(answer.promptTokens) output=\(answer.text.prefix(24))")
    await host.shutdown()
  }
}
