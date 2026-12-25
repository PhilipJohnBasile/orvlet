// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import MLXLMCommon
import MLXNN
import Testing
@testable import OrvletEngine

/// A high-margin, position-independent transition removes numerical drift from this probe.
private final class ReplayTransitionProbe: Module, LanguageModel, KVCacheDimensionProvider {
  let preparedLogits: Bool
  let stochastic: Bool
  var kvHeads: [Int] { [1] }
  init(preparedLogits: Bool, stochastic: Bool = false) { self.preparedLogits = preparedLogits; self.stochastic = stochastic; super.init() }

  func prepare(_ input: LMInput, cache: [KVCache], state: LMOutput.State?,
    prefill: PrefillParameters) throws -> PrepareResult {
    guard preparedLogits else { return .tokens(input.text) }
    return .logits(LMOutput(logits: callAsFunction(input.text.tokens.reshaped([1, -1]), cache: cache)))
  }

  func callAsFunction(_ input: MLXArray, cache: [KVCache]?) -> MLXArray {
    let tokens = input.asArray(Int.self)
    if let entry = cache?.first {
      let values = MLXArray.zeros([1, 1, tokens.count, 1])
      _ = entry.update(keys: values, values: values)
    }
    var scores = [Float](repeating: stochastic ? 0 : -100, count: tokens.count * 16)
    for (row, token) in tokens.enumerated() { scores[row * 16 + ((token + 1) % 16)] = stochastic ? 1 : 100 }
    return MLXArray(scores, [1, tokens.count, 16])
  }
}

private struct ReplayProbeTokenizer: Tokenizer {
  func encode(text: String, addSpecialTokens: Bool) -> [Int] { [] }
  func decode(tokenIds: [Int], skipSpecialTokens: Bool) -> String { tokenIds.map { "\($0) " }.joined() }
  func convertTokenToId(_ token: String) -> Int? { Int(token) }
  func convertIdToToken(_ id: Int) -> String? { String(id) }
  var bosToken: String? { nil }
  var eosToken: String? { nil }
  var unknownToken: String? { nil }
  func applyChatTemplate(messages: [[String: any Sendable]], tools: [[String: any Sendable]]?,
    additionalContext: [String: any Sendable]?) throws -> [Int] { [] }
}

private struct CancelReplayRound: LogitProcessor {
  mutating func prompt(_ prompt: MLXArray) {}
  func process(logits: MLXArray) -> MLXArray { logits }
  mutating func didSample(token: MLXArray) { withUnsafeCurrentTask { $0?.cancel() } }
}

@Suite(.serialized) struct SamplingSpeculativeReplayTests {
  @Test func preparedLogitsHaveAnIndependentSpeculativeEmissionBoundary() throws {
    MetalLibraryAnchor.register
    let input = LMInput(tokens: MLXArray([Int32(3)]))
    let parameters = GenerateParameters(maxTokens: 4, temperature: 0, seed: 42)
    func ordinary(_ prepared: Bool) throws -> [Int] {
      var iterator = try TokenIterator(input: input, model: ReplayTransitionProbe(preparedLogits: prepared),
        cache: [KVCacheSimple()], parameters: parameters)
      var tokens: [Int] = []
      while let token = iterator.next() { tokens.append(token) }
      return tokens
    }
    func speculative(_ prepared: Bool, draftPrepared: Bool? = nil, maximum: Int = 4) throws -> [Int] {
      var parameters = parameters
      parameters.maxTokens = maximum
      var iterator = try SpeculativeTokenIterator(input: input,
        mainModel: ReplayTransitionProbe(preparedLogits: prepared),
        draftModel: ReplayTransitionProbe(preparedLogits: draftPrepared ?? prepared),
        mainCache: [KVCacheSimple()], draftCache: [KVCacheSimple()], parameters: parameters, numDraftTokens: 3)
      var tokens: [Int] = []
      while let token = iterator.next() { tokens.append(token) }
      return tokens
    }
    let ordinaryTokens = try ordinary(false)
    let ordinaryLogits = try ordinary(true)
    let speculativeTokens = try speculative(false)
    let speculativeLogits = try speculative(true)
    #expect(ordinaryTokens == [4, 5, 6, 7])
    #expect(ordinaryLogits == ordinaryTokens)
    #expect(speculativeTokens == ordinaryTokens)
    // The original pinned iterator returned [5, 6, 7, 8]. The prepared-boundary patch must
    // preserve the first token, including its penalty history and max-token accounting.
    #expect(SpeculativeTokenIterator.orvletPreparedLogitsRevision == 2)
    #expect(speculativeLogits == ordinaryTokens)
    #expect(try speculative(true, draftPrepared: false) == ordinaryTokens)
    #expect(try speculative(false, draftPrepared: true) == ordinaryTokens)
    #expect(try speculative(true, maximum: 1) == [4])
    #expect(try speculative(true, maximum: 0).isEmpty)
    let receipt: [String: Any] = ["ordinaryTokens": ordinaryTokens, "ordinaryPreparedLogits": ordinaryLogits,
      "speculativeTokens": speculativeTokens, "speculativePreparedLogits": speculativeLogits,
      "speculativeReplayQualified": speculativeLogits == ordinaryTokens]
    let encoded = try JSONSerialization.data(withJSONObject: receipt, options: [.prettyPrinted, .sortedKeys])
    if let path = ProcessInfo.processInfo.environment["ORVLET_ENGINE_SPECULATIVE_REPLAY_RECEIPT"] {
      try encoded.write(to: URL(fileURLWithPath: path))
    }
    print(String(decoding: encoded, as: UTF8.self))
  }

  @Test func preparedRowsPreserveSeededSamplerOrderAndCacheOffsets() throws {
    MetalLibraryAnchor.register
    struct Run: Equatable { let tokens: [Int]; let mainOffset: Int; let draftOffset: Int }
    func run(_ mainPrepared: Bool, _ draftPrepared: Bool, maximum: Int, withProcessor: Bool) throws -> Run {
      let parameters = GenerateParameters(maxTokens: maximum, temperature: 0.8, topP: 0.9,
        frequencyPenalty: withProcessor ? Float(0.2) : nil, seed: 37)
      let mainCache = KVCacheSimple(), draftCache = KVCacheSimple()
      var iterator = try SpeculativeTokenIterator(input: LMInput(tokens: MLXArray([Int32(2), 3])),
        mainModel: ReplayTransitionProbe(preparedLogits: mainPrepared, stochastic: true),
        draftModel: ReplayTransitionProbe(preparedLogits: draftPrepared, stochastic: true),
        mainCache: [mainCache], draftCache: [draftCache], parameters: parameters, numDraftTokens: 3)
      var tokens: [Int] = []
      while let token = iterator.next() { tokens.append(token) }
      return Run(tokens: tokens, mainOffset: mainCache.offset, draftOffset: draftCache.offset)
    }
    for withProcessor in [false, true] {
      for maximum in [1, 2, 4, 17] {
        let baseline = try run(false, false, maximum: maximum, withProcessor: withProcessor)
        for (main, draft) in [(true, true), (true, false), (false, true)] {
          #expect(try run(main, draft, maximum: maximum, withProcessor: withProcessor) == baseline)
        }
      }
    }
  }


  @Test func firstRoundStopAndCancellationFinalizeLookahead() async throws {
    MetalLibraryAnchor.register
    for cancel in [false, true] {
      for (mainPrepared, draftPrepared) in [(false, false), (true, true), (true, false), (false, true)] {
        let mainCache = KVCacheSimple(), draftCache = KVCacheSimple()
        let parameters = GenerateParameters(maxTokens: 16, temperature: 0, seed: 42)
        let components = cancel ? GenerationComponents(logitProcessorFactory: { CancelReplayRound() }) : .init()
        let iterator = try SpeculativeTokenIterator(input: LMInput(tokens: MLXArray([Int32(3)])),
          mainModel: ReplayTransitionProbe(preparedLogits: mainPrepared),
          draftModel: ReplayTransitionProbe(preparedLogits: draftPrepared),
          mainCache: [mainCache], draftCache: [draftCache], parameters: parameters, numDraftTokens: 3,
          components: components)
        let (stream, task) = generateTask(promptTokenCount: 1,
          modelConfiguration: ModelConfiguration(id: "controlled-replay", eosTokenIds: cancel ? [] : [4]),
          tokenizer: ReplayProbeTokenizer(), iterator: iterator)
        var completion: GenerateCompletionInfo?
        for await event in stream { if case .info(let info) = event { completion = info } }
        await task.value
        let info = try #require(completion)
        #expect(info.stopReason == (cancel ? .cancelled : .stop))
        #expect(info.generationTokenCount == (cancel ? 1 : 0))
        // The first returned token is represented in both caches; two unreturned
        // accepted proposals have been removed by the upstream finalizer.
        #expect(mainCache.offset == 2 && draftCache.offset == 2)
      }
    }
  }

}
