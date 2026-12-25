// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import MLXLMCommon
import MLXNN
import Testing
@testable import OrvletEngine

private final class OriginalTextPrediction1066Target: Module, LanguageModel, KVCacheDimensionProvider {
  var kvHeads: [Int] { [1] }
  func prepare(_ input: LMInput, cache: [KVCache], state: LMOutput.State?, prefill: PrefillParameters) throws -> PrepareResult {
    .tokens(input.text)
  }
  func callAsFunction(_ inputs: MLXArray, cache: [KVCache]?) -> MLXArray {
    let tokens = inputs.asArray(Int.self)
    if let first = cache?.first, !tokens.isEmpty {
      let values = MLXArray.zeros([1, 1, tokens.count, 1])
      _ = first.update(keys: values, values: values)
    }
    var logits = [Float](repeating: -100, count: tokens.count * 16)
    for (index, token) in tokens.enumerated() { logits[index * 16 + (token == 1 ? 2 : 1)] = 100 }
    return MLXArray(logits, [1, tokens.count, 16])
  }
}

@Suite(.serialized) struct OriginalTextPrediction1066Tests {
  private func parse(_ prediction: Any, anthropic: Bool = false) throws -> LocalInferenceRequest {
    try LocalAPIRequest(body: JSONSerialization.data(withJSONObject: [
      "model": "fixture", "messages": [["role": "user", "content": "Rewrite the region."]],
      "max_tokens": 8, "temperature": 0, "prediction": prediction,
    ]), anthropic: anthropic).inference
  }

  @Test func predictionIsStrictRequestLocalInput() throws {
    let request = try parse(["type": "content", "content": "let value = 1\n"])
    #expect(request.prediction == "let value = 1\n")
    #expect(request.messages.first?.content == "Rewrite the region.", "Prediction is not target prompt content.")
    #expect(NativePromptLookupIterator.accepts(request))
    #expect(NativeSpeculativeGeneration.acceptsPlainText(request), "A compatible loaded draft retains the paired verifier path.")
    let invalid: [Any] = [NSNull(), "text", ["type": "text", "content": "text"],
      ["type": "content", "content": ""], ["type": "content", "content": ["text"]],
      ["type": "content", "content": "text", "extra": true],
      ["type": "content", "content": String(repeating: "a", count: 32_001)],
      ["type": "content", "content": String(repeating: "x\u{0301}\u{0302}\u{0303}", count: 32_000)]]
    for value in invalid { #expect(throws: LocalAPIInputError.self) { _ = try parse(value) } }
    #expect(throws: LocalAPIInputError.self) { _ = try parse(["type": "content", "content": "text"], anthropic: true) }
  }

  @Test func rawCompletionTranslationKeepsThePredictionAndGreedyCompatibilityFence() throws {
    let translated = try CompletionsAPI.translate(["model": "fixture", "prompt": "raw prompt", "temperature": 0,
      "prediction": ["type": "content", "content": "new text"]])
    var request = try LocalAPIRequest(body: JSONSerialization.data(withJSONObject: translated.body), anthropic: false).inference
    request.rawPrompt = translated.prompt
    #expect(request.prediction == "new text")
    #expect(NativePromptLookupIterator.accepts(request))
    request.temperature = 0.5
    #expect(!NativePromptLookupIterator.accepts(request))
    request.temperature = 0
    request.prediction = nil
    #expect(!NativePromptLookupIterator.accepts(request), "Ordinary raw completions keep their existing dispatch.")
  }

  @Test func originalCorpusUsesLongestSuffixWithoutCrossRequestState() throws {
    let corpus = [8, 1, 2, 3, 4, 5, 1, 2, 9, 10]
    let index = PromptLookupDraftIndex(history: [7, 1, 2, 3], prediction: corpus)
    #expect(index.lookup(maximum: 4) == [4, 5, 1, 2], "The longer three-token match beats a newer shorter one.")
    var other = index
    other.append([4, 5])
    #expect(other.lookup(maximum: 4) == [1, 2, 9, 10])
    #expect(index.lookup(maximum: 4) == [4, 5, 1, 2], "Another request's history cannot change this corpus or history.")
    var latest = PromptLookupDraftIndex(history: [1, 2], prediction: corpus)
    #expect(latest.lookup(maximum: 4) == [9, 10], "The latest equal-length corpus occurrence wins.")
    latest.append([9])
    #expect(latest.lookup(maximum: 4) == [10])
    let bounded = PromptLookupDraftIndex(history: [1, 2], prediction: Array(0..<20_000))
    #expect(bounded.predictionTokens.count == 16_384)
    #expect(PromptLookupDraftIndex(history: [1, 2]).predictionTokens.isEmpty)
  }

  private func compare(_ prompt: [Int], corpus: [Int], maximum: Int) throws
    -> (expected: [Int], actual: [Int], telemetry: SpeculativeDecodingTelemetry?) {
    let input = LMInput(tokens: MLXArray(prompt.map(Int32.init)))
    let parameters = GenerateParameters(maxTokens: maximum, temperature: 0, seed: 42)
    var ordinary = try TokenIterator(input: input, model: OriginalTextPrediction1066Target(), cache: [KVCacheSimple()], parameters: parameters)
    var expected = [Int]()
    while let token = ordinary.next() { expected.append(token) }
    var speculative = try NativePromptLookupIterator.prepare(input: input, model: OriginalTextPrediction1066Target(),
      cache: [KVCacheSimple()], index: PromptLookupDraftIndex(history: prompt, prediction: corpus),
      parameters: parameters, components: .init())
    var actual = [Int]()
    while let token = speculative.next() { actual.append(token) }
    return (expected, actual, speculative.speculativeDecodingTelemetry)
  }

  @Test func targetVerifiesCorrectAndWrongOriginalTextProposalsAcrossPartialRounds() throws {
    MetalLibraryAnchor.register
    let prompt = [9, 1, 2, 1]
    for corpus in [[1, 2, 1, 2, 1, 2, 1, 2, 1], [7, 8, 9, 10, 11]] {
      for maximum in [1, 2, 3, 4, 5, 7, 9] {
        let run = try compare(prompt, corpus: corpus, maximum: maximum)
        #expect(run.actual == run.expected, "Wrong proposals never reach final output; corpus=\(corpus), max=\(maximum).")
        let telemetry = try #require(run.telemetry)
        if maximum == 1 {
          // The only token comes from the prompt's logits: nothing is proposed or verified.
          #expect(telemetry.draftTokenCount == 0 && telemetry.targetModelCallCount == 0)
        } else {
          #expect(telemetry.targetModelCallCount > 0)
          if corpus.first == 7 { #expect(telemetry.rejectedDraftTokenCount > 0) }
          else { #expect(telemetry.acceptedDraftTokenCount > 0) }
        }
      }
    }
  }

  @Test func predictionStartIsProposedWhileTheOutputFollowsIt() throws {
    MetalLibraryAnchor.register
    // The prompt shares no n-gram with the prediction; the output begins exactly as predicted.
    let run = try compare([9, 7], corpus: [1, 2, 1, 2, 1, 2, 1, 2], maximum: 5)
    #expect(run.expected == [1, 2, 1, 2, 1])
    #expect(run.actual == run.expected)
    let telemetry = try #require(run.telemetry)
    #expect(telemetry.roundCount == 1, "one round verifies the prediction's first four tokens")
    #expect(telemetry.draftTokenCount == 4 && telemetry.acceptedDraftTokenCount == 4)
    #expect(telemetry.targetModelCallCount == 1)

    let diverged = try compare([9, 7], corpus: [5, 6, 5, 6, 5, 6], maximum: 5)
    #expect(diverged.actual == diverged.expected)
    let counts = try #require(diverged.telemetry)
    #expect(counts.draftTokenCount == 4 && counts.acceptedDraftTokenCount == 0,
      "after the output leaves the prediction's start, only suffix matches are proposed")
  }

  @Test func usageKeepsRealPredictionAndPairedDraftCountersSeparate() {
    var completion = LocalChatCompletion(text: "output", promptTokens: 5, outputTokens: 3, cachedPromptTokens: 2)
    #expect(completion.openAIUsage()["completion_tokens_details"] == nil)
    #expect(completion.openAIUsage()["speculative_decoding"] == nil)
    completion.predictionUsage = .init(acceptedTokens: 7, rejectedTokens: 2)
    #expect(completion.openAIUsage()["completion_tokens_details"] as? [String: Int] == ["accepted_prediction_tokens": 7, "rejected_prediction_tokens": 2])
    #expect(completion.openAIUsage(includePromptCache: false)["prompt_tokens_details"] == nil)
    completion.predictionUsage = nil
    completion.draftUsage = .init(modelID: "fixture-small-draft", acceptedTokens: 5, rejectedTokens: 4)
    let draft = completion.openAIUsage()["speculative_decoding"] as? [String: Any]
    #expect(draft?["method"] as? String == "draft-model")
    #expect(draft?["draft_model_id"] as? String == "fixture-small-draft")
    #expect(draft?["accepted_tokens"] as? Int == 5)
    #expect(draft?["rejected_tokens"] as? Int == 4)
    #expect(completion.openAIUsage()["completion_tokens_details"] == nil)
  }
}
