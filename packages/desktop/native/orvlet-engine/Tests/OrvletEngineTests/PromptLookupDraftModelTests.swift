// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import MLX
import MLXLMCommon
import MLXNN
import Testing
@testable import OrvletEngine

private final class AlternatingPromptLookupTarget: Module, LanguageModel, KVCacheDimensionProvider {
  var kvHeads: [Int] { [1] }
  override init() { super.init() }

  func prepare(_ input: LMInput, cache: [KVCache], state: LMOutput.State?,
    prefill: PrefillParameters) throws -> PrepareResult { .tokens(input.text) }

  func callAsFunction(_ inputs: MLXArray, cache: [KVCache]?) -> MLXArray {
    let tokens = inputs.asArray(Int.self)
    if let first = cache?.first {
      let zeros = MLXArray.zeros([1, 1, tokens.count, 1])
      _ = first.update(keys: zeros, values: zeros)
    }
    var scores = [Float](repeating: -100, count: tokens.count * 16)
    for (index, token) in tokens.enumerated() {
      let next = token == 1 ? 2 : 1
      scores[index * 16 + next] = 100
    }
    return MLXArray(scores, [1, tokens.count, 16])
  }
}

/// Answers from the whole cached history: the next token depends on every cached token and on its
/// position, so a cache that keeps a rejected proposal, loses an accepted token or misses the fed
/// scheduled token changes the output.
private final class HistoryDependentPromptLookupTarget: Module, LanguageModel, KVCacheDimensionProvider {
  var kvHeads: [Int] { [1] }
  override init() { super.init() }

  func prepare(_ input: LMInput, cache: [KVCache], state: LMOutput.State?,
    prefill: PrefillParameters) throws -> PrepareResult { .tokens(input.text) }

  func callAsFunction(_ inputs: MLXArray, cache: [KVCache]?) -> MLXArray {
    let tokens = inputs.asArray(Int.self)
    let rows = MLXArray(tokens.map { Float($0) }, [1, 1, tokens.count, 1])
    guard let layer = cache?.first else { preconditionFailure("The fixture needs its cache.") }
    let history = layer.update(keys: rows, values: rows).0.asArray(Float.self).map { Int($0) }
    let start = history.count - tokens.count
    var sum = history.prefix(start).reduce(0, +)
    var scores = [Float](repeating: -100, count: tokens.count * 16)
    for index in tokens.indices {
      sum += history[start + index]
      scores[index * 16 + (sum + start + index) % 5 + 1] = 100
    }
    return MLXArray(scores, [1, tokens.count, 16])
  }
}

/// Overrides the target with a token chosen from how many tokens the chain has recorded, so a chain that
/// records a rejected proposal, misses an emitted token or records one twice changes the output.
private struct CountingBiasProcessor: LogitProcessor {
  var count = 0
  mutating func prompt(_ prompt: MLXArray) {}
  func process(logits: MLXArray) -> MLXArray {
    let chosen = (count * 5) % 7
    return logits + MLXArray((0..<16).map { $0 == chosen ? Float(300) : 0 })
  }
  mutating func didSample(token: MLXArray) { count += 1 }
}

@Suite(.serialized) struct PromptLookupDraftModelTests {
  private func ordinary(_ prompt: [Int], maxTokens: Int, components: GenerationComponents = .init()) throws -> [Int] {
    let parameters = GenerateParameters(maxTokens: maxTokens, temperature: 0, seed: 42)
    var iterator = try TokenIterator(input: LMInput(tokens: MLXArray(prompt.map(Int32.init))),
      model: AlternatingPromptLookupTarget(), cache: [KVCacheSimple()], parameters: parameters, components: components)
    var tokens = [Int]()
    while let token = iterator.next() { tokens.append(token) }
    return tokens
  }

  private func lookup(_ prompt: [Int], maxTokens: Int, components: GenerationComponents = .init())
    throws -> (tokens: [Int], iterator: NativePromptLookupIterator) {
    let parameters = GenerateParameters(maxTokens: maxTokens, temperature: 0, seed: 42)
    var iterator = try NativePromptLookupIterator.prepare(input: LMInput(tokens: MLXArray(prompt.map(Int32.init))),
      model: AlternatingPromptLookupTarget(), cache: [KVCacheSimple()], index: PromptLookupDraftIndex(history: prompt),
      parameters: parameters, components: components)
    var tokens = [Int]()
    while let token = iterator.next() { tokens.append(token) }
    return (tokens, iterator)
  }

  @Test func lookupChoosesLongestPriorNonOverlappingSuffixAndBoundsCopies() {
    #expect(PromptLookupDraftPlan.lookup(in: [1, 2, 3, 1, 2, 3], maximum: 2) == [1, 2])
    #expect(PromptLookupDraftPlan.lookup(in: [1, 2, 3, 1, 2, 3], maximum: 4) == [1, 2, 3])
    #expect(PromptLookupDraftPlan.lookup(in: [1, 2, 3, 4, 1, 2, 3, 4], maximum: 4) == [1, 2, 3, 4])
    #expect(PromptLookupDraftPlan.lookup(in: [1, 2, 3, 9, 5, 2, 3, 7, 1, 2, 3], maximum: 4) == [9, 5, 2, 3],
      "The longer three-token match beats a newer two-token match.")
    #expect(PromptLookupDraftPlan.lookup(in: [4, 5, 4, 5, 8], maximum: 4) == nil, "No earlier occurrence of the suffix.")
    #expect(PromptLookupDraftPlan.lookup(in: [7, 8, 9], maximum: 4) == nil)
    #expect(PromptLookupDraftPlan.lookup(in: [1, 2, 1, 2], maximum: 0) == nil)
    #expect(PromptLookupDraftPlan.minimumMatchTokens == 2)
  }

  @Test func incrementalIndexMatchesRebuildsAndRemainsBounded() {
    var history = [1, 2, 3, 1, 2]
    var index = PromptLookupDraftIndex(history: history)
    for token in [3, 4, 1, 2, 3, 4, 1, 2, 7, 8, 7, 8, 7] {
      history.append(token)
      index.append([token])
      #expect(index.lookup(maximum: 4) == PromptLookupDraftPlan.lookup(in: history, maximum: 4))
    }

    let longHistory = Array(0..<30_000).map { $0 % 997 }
    var bounded = PromptLookupDraftIndex(history: Array(longHistory.prefix(10_000)))
    bounded.append(Array(longHistory.dropFirst(10_000)))
    #expect(bounded.indexedTokenCount == PromptLookupDraftIndex.maximumIndexedHistoryTokens)
    #expect(bounded.tokens == Array(longHistory.suffix(PromptLookupDraftIndex.maximumIndexedHistoryTokens)))
    #expect(bounded.lookup(maximum: 4) == PromptLookupDraftPlan.lookup(in: longHistory, maximum: 4))
    let rebuilt = PromptLookupDraftIndex(history: longHistory)
    #expect(rebuilt.tokens == bounded.tokens)
  }

  @Test func eligibilityRequiresUnmodifiedGreedyChatSampling() {
    var request = LocalInferenceRequest(messages: [], tools: [], toolChoice: .auto, parallelTools: false)
    request.temperature = 0
    #expect(NativePromptLookupIterator.accepts(request))

    request.rawPrompt = "raw completion"
    #expect(!NativePromptLookupIterator.accepts(request))
    request.rawPrompt = nil
    request.sampling.frequencyPenalty = 0.1
    #expect(!NativePromptLookupIterator.accepts(request))
    request.sampling.frequencyPenalty = nil
    request.sampling.presencePenalty = 0.1
    #expect(!NativePromptLookupIterator.accepts(request))
    request.sampling.presencePenalty = nil
    request.sampling.repetitionPenalty = 1.1
    #expect(!NativePromptLookupIterator.accepts(request))
    request.sampling.repetitionPenalty = nil
    // At temperature 0 top-p, top-k and min-p (a model card's defaults) cannot change an argmax, so they do not exclude the request.
    request.sampling.topP = 0.9
    #expect(NativePromptLookupIterator.accepts(request))
    request.sampling.topP = nil
    request.sampling.topK = 40
    #expect(NativePromptLookupIterator.accepts(request))
    request.sampling.topK = nil
    request.sampling.minP = 0.1
    #expect(NativePromptLookupIterator.accepts(request))
  }

  @Test func indexHoldsOnlyThePromptAndEmittedTokensAfterRejections() throws {
    MetalLibraryAnchor.register
    // [1, 2] recurs with continuation [3, 1, 2]; the target answers 1 after 2, so that proposal is rejected.
    let prompt = [1, 2, 3, 1, 2]
    for maximum in [1, 2, 3, 6, 12] {
      let expected = try ordinary(prompt, maxTokens: maximum)
      let run = try lookup(prompt, maxTokens: maximum)
      #expect(run.tokens == expected, "max=\(maximum)")
      #expect(run.iterator.index.tokens == prompt + run.tokens, "rejected proposals never enter the history, max=\(maximum)")
      if maximum >= 2 {
        let telemetry = try #require(run.iterator.speculativeDecodingTelemetry)
        #expect(telemetry.rejectedDraftTokenCount > 0, "max=\(maximum)")
      }
    }
  }

  @Test func cacheHoldsExactlyTheAcceptedHistoryAcrossRounds() throws {
    MetalLibraryAnchor.register
    var accepted = 0, rejected = 0
    for prompt in [[1, 2, 3, 1, 2], [3, 3, 3, 3, 3], [5, 1, 4, 1, 5, 9, 2, 6]] {
      for maximum in [1, 2, 3, 5, 8, 13, 21, 34, 55] {
        let parameters = GenerateParameters(maxTokens: maximum, temperature: 0, seed: 42)
        let input = LMInput(tokens: MLXArray(prompt.map(Int32.init)))
        var ordinary = try TokenIterator(input: input, model: HistoryDependentPromptLookupTarget(),
          cache: [KVCacheSimple()], parameters: parameters)
        var expected = [Int]()
        while let token = ordinary.next() { expected.append(token) }
        var iterator = try NativePromptLookupIterator.prepare(input: input, model: HistoryDependentPromptLookupTarget(),
          cache: [KVCacheSimple()], index: PromptLookupDraftIndex(history: prompt), parameters: parameters, components: .init())
        var actual = [Int]()
        while let token = iterator.next() { actual.append(token) }
        #expect(actual == expected, "prompt=\(prompt), max=\(maximum)")
        accepted += iterator.speculativeDecodingTelemetry?.acceptedDraftTokenCount ?? 0
        rejected += iterator.speculativeDecodingTelemetry?.rejectedDraftTokenCount ?? 0
      }
    }
    #expect(accepted > 0 && rejected > 0, "accepted=\(accepted), rejected=\(rejected)")
  }

  @Test func slidingWindowVerifiesOnlyWhileItCanRewindExactly() throws {
    MetalLibraryAnchor.register
    let simple = KVCacheSimple()
    #expect(NativePromptLookupIterator.canRewind([simple], after: 10_000))
    let window = RotatingKVCache(maxSize: 8)
    #expect(NativePromptLookupIterator.canRewind([window], after: 7))
    #expect(!NativePromptLookupIterator.canRewind([window], after: 8))
    let rows = MLXArray.zeros([1, 1, 6, 1])
    _ = window.update(keys: rows, values: rows)
    #expect(NativePromptLookupIterator.canRewind([window], after: 1))
    #expect(!NativePromptLookupIterator.canRewind([window], after: 2))
    #expect(!NativePromptLookupIterator.canRewind([simple, window], after: 2), "every layer must rewind exactly")

    // The five-token prompt leaves room for one two-token verification before the eight-token window
    // could wrap; after that every round decodes ordinarily, and the output is unchanged.
    let prompt = [1, 2, 1, 2, 1]
    for maximum in [4, 12, 30] {
      let parameters = GenerateParameters(maxTokens: maximum, temperature: 0, seed: 42)
      let input = LMInput(tokens: MLXArray(prompt.map(Int32.init)))
      var ordinary = try TokenIterator(input: input, model: AlternatingPromptLookupTarget(),
        cache: [RotatingKVCache(maxSize: 8)], parameters: parameters)
      var expected = [Int]()
      while let token = ordinary.next() { expected.append(token) }
      var iterator = try NativePromptLookupIterator.prepare(input: input, model: AlternatingPromptLookupTarget(),
        cache: [RotatingKVCache(maxSize: 8)], index: PromptLookupDraftIndex(history: prompt),
        parameters: parameters, components: .init())
      var actual = [Int]()
      while let token = iterator.next() { actual.append(token) }
      #expect(actual == expected, "max=\(maximum)")
      let telemetry = try #require(iterator.speculativeDecodingTelemetry)
      #expect(telemetry.draftTokenCount == 2 && telemetry.acceptedDraftTokenCount == 2, "max=\(maximum)")
    }
  }

  @Test func greedyOutputMatchesTargetWithAndWithoutPromptLookup() throws {
    MetalLibraryAnchor.register
    let expected = try ordinary([1, 2, 1, 2], maxTokens: 12)
    let run = try lookup([1, 2, 1, 2], maxTokens: 12)

    #expect(run.tokens == expected)
    #expect(Array(run.tokens.prefix(4)) == [1, 2, 1, 2])
    let telemetry = try #require(run.iterator.speculativeDecodingTelemetry)
    #expect(telemetry.draftTokenCount > 0)
    #expect(telemetry.acceptedDraftTokenCount > 0)
    #expect(telemetry.draftModelCallCount == 0, "no draft model runs")
    #expect(telemetry.targetModelCallCount < expected.count, "accepted proposals save target forwards")
  }

  @Test func noMatchMeansNoProposalAndOrdinarySteps() throws {
    MetalLibraryAnchor.register
    // [7, 8] then 1, 2, 1: no history suffix recurs yet, so nothing is guessed.
    let expected = try ordinary([7, 8], maxTokens: 3)
    let run = try lookup([7, 8], maxTokens: 3)
    #expect(run.tokens == expected)
    let telemetry = try #require(run.iterator.speculativeDecodingTelemetry, "a lookup request reports its zero counts")
    #expect(telemetry.draftTokenCount == 0)
    #expect(telemetry.roundCount == 0)
    #expect(telemetry.targetModelCallCount == 2, "the first token comes from the prompt; each later one costs one forward")
    #expect(telemetry.targetVerifiedTokenCount == 2)
  }

  @Test func logitChainSeesExactlyTheEmittedTokens() throws {
    MetalLibraryAnchor.register
    let components = GenerationComponents(logitProcessorFactory: { CountingBiasProcessor() })
    // The chain-driven output repeats with period 7, so later rounds verify proposals. The second prompt
    // ends with [4, 4], which recurs with a wrong continuation, so the first round's first proposal is
    // rejected while the first token is still only scheduled.
    for prompt in [[0, 5, 3], [4, 4, 9, 4, 4]] {
      for maximum in [1, 2, 3, 5, 8, 13, 21, 40] {
        let expected = try ordinary(prompt, maxTokens: maximum, components: components)
        let run = try lookup(prompt, maxTokens: maximum, components: components)
        #expect(run.tokens == expected, "prompt=\(prompt), max=\(maximum)")
        let telemetry = try #require(run.iterator.speculativeDecodingTelemetry)
        if maximum >= 21 { #expect(telemetry.acceptedDraftTokenCount > 0, "prompt=\(prompt), max=\(maximum)") }
        if prompt.first == 4, maximum >= 2 { #expect(telemetry.rejectedDraftTokenCount > 0, "max=\(maximum)") }
      }
    }
  }

  @Test func lookupUsageReportsCountsOnlyAndYieldsToPredictionCounters() {
    var completion = LocalChatCompletion(text: "output", promptTokens: 5, outputTokens: 9)
    #expect(completion.openAIUsage()["speculative_decoding"] == nil, "absence is never acceptance")
    completion.promptLookupUsage = LocalPromptLookupUsage(SpeculativeDecodingTelemetry(roundCount: 3,
      draftTokenCount: 12, acceptedDraftTokenCount: 7, targetModelCallCount: 3, draftModelCallCount: 12,
      targetVerifiedTokenCount: 15, emittedTokenCount: 10))
    let lookup = completion.openAIUsage()["speculative_decoding"] as? [String: Any]
    #expect(Set(lookup?.keys.map { $0 } ?? []) == ["method", "rounds", "proposed_tokens", "accepted_tokens",
      "rejected_tokens", "target_calls", "verified_positions"])
    #expect(lookup?["method"] as? String == "prompt-lookup")
    #expect(lookup?["rounds"] as? Int == 3)
    #expect(lookup?["proposed_tokens"] as? Int == 12)
    #expect(lookup?["accepted_tokens"] as? Int == 7)
    #expect(lookup?["rejected_tokens"] as? Int == 5)
    #expect(lookup?["target_calls"] as? Int == 3)
    #expect(lookup?["verified_positions"] as? Int == 15)
    #expect(completion.openAIUsage()["completion_tokens_details"] == nil)

    completion.predictionUsage = .init(acceptedTokens: 7, rejectedTokens: 5)
    #expect(completion.openAIUsage()["speculative_decoding"] == nil, "only one proposal mechanism reports counters")
    #expect(completion.openAIUsage()["completion_tokens_details"] as? [String: Int]
      == ["accepted_prediction_tokens": 7, "rejected_prediction_tokens": 5])
  }
}
