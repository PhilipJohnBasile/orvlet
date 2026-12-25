// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import MLX
import MLXLMCommon
import MLXNN
import Testing
@testable import OrvletEngine

private final class PromptLookupVerifierParity587Target: Module, LanguageModel, KVCacheDimensionProvider {
  private let vocabularySize = 16
  var kvHeads: [Int] { [1] }

  func prepare(_ input: LMInput, cache: [KVCache], state: LMOutput.State?,
    prefill: PrefillParameters) throws -> PrepareResult {
    .tokens(input.text)
  }

  func callAsFunction(_ inputs: MLXArray, cache: [KVCache]?) -> MLXArray {
    let tokens = inputs.asArray(Int.self)
    if let first = cache?.first, !tokens.isEmpty {
      let values = MLXArray.zeros([1, 1, tokens.count, 1])
      _ = first.update(keys: values, values: values)
    }
    var logits = [Float](repeating: -100, count: tokens.count * vocabularySize)
    for (index, token) in tokens.enumerated() {
      logits[index * vocabularySize + (token == 1 ? 2 : 1)] = 100
    }
    return MLXArray(logits, [1, tokens.count, vocabularySize])
  }
}

@Suite(.serialized) struct PromptLookupVerifierParity587Tests {
  @Test func aSingleRepeatedTokenDoesNotCountAsTheSpecifiedNgram() {
    // The row-556 contract sets the minimum lookup window to two tokens.
    #expect(PromptLookupDraftPlan.lookup(in: [1, 4, 2, 3, 4], maximum: 4) == nil)
    #expect(PromptLookupDraftPlan.lookup(in: [1, 4, 2, 1, 4], maximum: 4) == [2, 1, 4])
  }

  @Test func prefillIndexesThePromptAndRunsNoDraftModel() throws {
    MetalLibraryAnchor.register
    let prompt = Array(repeating: [1, 2, 3, 1, 2, 3, 4], count: 64).flatMap { $0 }
    let parameters = GenerateParameters(maxTokens: 9, temperature: 0, seed: 42)
    var iterator = try NativePromptLookupIterator.prepare(input: LMInput(tokens: MLXArray(prompt.map(Int32.init))),
      model: PromptLookupVerifierParity587Target(), cache: [KVCacheSimple()], index: PromptLookupDraftIndex(history: prompt),
      parameters: parameters, components: .init())
    #expect(iterator.index.tokens == prompt)
    #expect(iterator.speculativeDecodingTelemetry == nil, "nothing is reported before a round runs")
    var tokens = [Int]()
    while let token = iterator.next() { tokens.append(token) }
    #expect(tokens.count == 9)
    let telemetry = try #require(iterator.speculativeDecodingTelemetry)
    #expect(telemetry.draftModelCallCount == 0)
    #expect(iterator.index.tokens == prompt + tokens)
  }

  @Test func targetGreedyOutputIsStableAcrossPartialSpeculationRounds() throws {
    MetalLibraryAnchor.register
    let prompts = [
      [1, 2, 1, 2, 1], // The lookup's alternating proposal is accepted.
      [7, 8, 9], // No suffix recurs until the output repeats itself.
      [1, 2, 3, 1, 2], // The first proposal [3, 1, 2] is rejected at its first token.
    ]

    for prompt in prompts {
      let input = LMInput(tokens: MLXArray(prompt.map(Int32.init)))
      for maximum in [1, 2, 3, 4, 5, 7, 9] {
        let parameters = GenerateParameters(maxTokens: maximum, temperature: 0, seed: 42)
        var ordinary = try TokenIterator(input: input, model: PromptLookupVerifierParity587Target(),
          cache: [KVCacheSimple()], parameters: parameters)
        var expected = [Int]()
        while let token = ordinary.next() { expected.append(token) }

        var speculative = try NativePromptLookupIterator.prepare(input: input, model: PromptLookupVerifierParity587Target(),
          cache: [KVCacheSimple()], index: PromptLookupDraftIndex(history: prompt), parameters: parameters, components: .init())
        var actual = [Int]()
        while let token = speculative.next() { actual.append(token) }

        #expect(actual == expected, "prompt=\(prompt), maxTokens=\(maximum)")
        #expect(actual.count == maximum, "prompt=\(prompt), maxTokens=\(maximum)")
        let telemetry = try #require(speculative.speculativeDecodingTelemetry)
        #expect(telemetry.acceptedDraftTokenCount + telemetry.rejectedDraftTokenCount == telemetry.draftTokenCount)
        #expect(telemetry.targetModelCallCount <= maximum, "never more target forwards than emitted tokens")
      }
    }
  }
}
