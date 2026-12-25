// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import MLXLMCommon
import MLXNN
import Testing
@testable import OrvletEngine

@Suite(.serialized) struct NativeDCCDTests {
  private static let schema = #"{"type":"object","properties":{"x":{"type":"integer"}},"required":["x"],"additionalProperties":false}"#

  @Test func modeDefaultsToDirectAndValidatesTheOptIn() throws {
    func parse(_ extra: [String: Any]) throws -> LocalInferenceRequest {
      let request = ["messages": [["role": "user", "content": "Return JSON."]],
        "response_format": ["type": "json_object"]].merging(extra) { _, new in new }
      return try LocalAPIRequest(body: JSONSerialization.data(withJSONObject: request), anthropic: false).inference
    }
    #expect(try parse([:]) == parse(["constrained_mode": "direct"]))
    let draft = try parse(["constrained_mode": "draft-conditioned"])
    #expect(draft.constrainedMode == .draftConditioned && draft.draftMaxTokens == 128)
    #expect(try parse(["constrained_mode": "draft-conditioned", "draft_max_tokens": 7]).draftMaxTokens == 7)
    #expect(throws: LocalAPIInputError.self) { try parse(["constrained_mode": "unknown"]) }
    #expect(throws: LocalAPIInputError.self) { try parse(["draft_max_tokens": 0]) }
    #expect(throws: LocalAPIInputError.self) {
      try parse(["constrained_mode": "draft-conditioned", "response_format": ["type": "text"]])
    }
  }

  @Test func anEmittedTransitionCueIsForwardedExactlyOnce() throws {
    var prefillCount = 0, steps: [[Int]] = []
    var draft = [8, 9, 0].makeIterator(), answer = [1, 2, 3, 5].makeIterator()
    let result = try NativeDraftConditionedDecoding.decode(cueTokens: [8, 9], endTokens: [5],
      draftLimit: 8, answerLimit: 8, prefill: { prefillCount += 1 },
      advance: { steps.append($0) }, sample: { phase in
        try #require(phase == .draft ? draft.next() : answer.next())
      })
    #expect(prefillCount == 1)
    #expect(steps == [[8], [9], [1], [2], [3]])
    #expect(result.answer == [1, 2, 3])
    #expect(result.usage.dccdKvPrefixReused)
  }

  @Test func productionLoopKeepsOneLiveCacheAndMasksTheAnswer() async throws {
    MetalLibraryAnchor.register
    let model = DCCDProbeModel()
    let context = ModelContext(configuration: ModelConfiguration(id: "dccd-fixture"), model: model,
      processor: DCCDInput(), tokenizer: DCCDTokenizer())
    let vocabulary = StructuredOutputVocabulary(kind: .byteLevel,
      tokenBytes: DCCDTokenizer.pieces.map { Array($0.utf8) }, structuralMarkers: false)
    var request = LocalInferenceRequest(messages: [.init(role: .user, content: "Return the number 7.")],
      tools: [], toolChoice: .none, parallelTools: false, maxTokens: 8, temperature: 0)
    request.responseFormat = .jsonSchema(schema: Self.schema)
    request.constrainedMode = .draftConditioned
    let snapshots = LockedBox<[String]>([])
    let completion = try await NativeDraftConditionedDecoding.generate(context: context, request: request,
      contextLimit: 32, vocabulary: vocabulary, kvCacheConfiguration: nil, onPromptProgress: nil,
      onSnapshot: { snapshots.value = [ $0 ] })
    #expect(completion.text == #"{"x":7}"#)
    #expect(request.responseFormat?.validate(text: completion.text) == true)
    #expect(snapshots.value == [completion.text])
    #expect(model.prepareCount == 1)
    #expect(model.offsets == [0, 2, 3, 4, 5, 6, 7])
    #expect(model.forwarded == [6, 7, 0, 8, 9, 1, 2, 3])
    #expect(completion.dccdUsage == .init(dccdDraftTokens: 1, dccdConstrainedTokens: 3, dccdKvPrefixReused: true))
    #expect(completion.openAIUsageWithDCCD()["dccdKvPrefixReused"] as? Bool == true)
  }
}

private struct DCCDInput: UserInputProcessor {
  func prepare(input: UserInput) async throws -> LMInput { LMInput(tokens: MLXArray([Int32(6), 7])) }
}

private struct DCCDTokenizer: Tokenizer {
  static let pieces = ["draft", "{", #""x":7"#, "}", "invalid", "<eos>", "prompt", "user", "\n", "Final JSON:\n"]

  func encode(text: String, addSpecialTokens: Bool) -> [Int] { [8, 9] }
  func decode(tokenIds: [Int], skipSpecialTokens: Bool) -> String { tokenIds.map { Self.pieces[$0] }.joined() }
  func convertTokenToId(_ token: String) -> Int? { Self.pieces.firstIndex(of: token) }
  func convertIdToToken(_ id: Int) -> String? { Self.pieces[id] }
  var bosToken: String? { nil }
  var eosToken: String? { "<eos>" }
  var unknownToken: String? { nil }
  func applyChatTemplate(messages: [[String: any Sendable]], tools: [[String: any Sendable]]?,
    additionalContext: [String: any Sendable]?) throws -> [Int] { [6, 7] }
}

private final class DCCDProbeModel: Module, LanguageModel, KVCacheDimensionProvider {
  private(set) var prepareCount = 0
  private(set) var forwarded: [Int] = []
  private(set) var offsets: [Int] = []
  var kvHeads: [Int] { [1] }

  func prepare(_ input: LMInput, cache: [KVCache], state: LMOutput.State?,
    prefill: PrefillParameters) throws -> PrepareResult {
    prepareCount += 1
    return .tokens(input.text)
  }

  func callAsFunction(_ input: MLXArray, cache: [KVCache]?) -> MLXArray {
    let tokens = input.asArray(Int.self)
    offsets.append(cache?.first?.offset ?? -1)
    forwarded += tokens
    let zeros = MLXArray.zeros([1, 1, tokens.count, 1])
    _ = cache?.first?.update(keys: zeros, values: zeros)
    var scores = [Float](repeating: -100, count: tokens.count * 10)
    for (row, token) in tokens.enumerated() {
      let best: Int
      switch token {
      case 7: best = 0
      case 0, 3: best = 5
      case 9: best = 1
      case 1: best = 2
      case 2: best = 3
      default: best = 4
      }
      scores[row * 10 + best] = 10
      if [9, 1, 2].contains(token) { scores[row * 10 + 4] = 20 }
    }
    return MLXArray(scores, [1, tokens.count, 10])
  }
}
