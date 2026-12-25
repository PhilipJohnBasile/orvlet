// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import MLXLMCommon
import Testing
@testable import OrvletEngine

@Suite(.serialized) struct SamplingProcessorTests {
  private func request(_ key: String, _ value: Any) throws -> LocalAPIRequest {
    let body: [String: Any] = ["messages": [["role": "user", "content": "hello"]], key: value]
    return try LocalAPIRequest(body: JSONSerialization.data(withJSONObject: body), anthropic: false)
  }

  @Test func integralSamplingFieldsRejectFractionsAndBooleans() throws {
    for key in ["top_k", "seed"] {
      for value: Any in [true, false, "1", 1.5, -1] {
        #expect(throws: (any Error).self) { try request(key, value) }
      }
    }
    #expect(try request("top_k", 0).inference.sampling.topK == 0)
    #expect(try request("top_k", 100_000).inference.sampling.topK == 100_000)
    #expect(try request("seed", UInt32.max).inference.sampling.seed == UInt64(UInt32.max))
  }

  @Test func ggufBoundaryCarriesAllValidatedSamplingValuesAndOmitsAbsentOnes() throws {
    #expect(NativeAPIGeneration.ggufSampling(LocalSampling()).isEmpty)
    var sampling = LocalSampling()
    sampling.topP = 0.8; sampling.topK = 12; sampling.minP = 0.15; sampling.seed = 42
    sampling.repetitionPenalty = 1.5; sampling.presencePenalty = -0.5; sampling.frequencyPenalty = 0.75
    let json = try #require(JSONSerialization.jsonObject(with:
      JSONSerialization.data(withJSONObject: NativeAPIGeneration.ggufSampling(sampling))) as? [String: NSNumber])
    #expect(json.count == 7)
    #expect(json["top_p"]?.doubleValue == 0.8)
    #expect(json["top_k"]?.intValue == 12)
    #expect(json["min_p"]?.doubleValue == 0.15)
    #expect(json["seed"]?.uint64Value == 42)
    #expect(json["repetition_penalty"]?.doubleValue == 1.5)
    #expect(json["presence_penalty"]?.doubleValue == -0.5)
    #expect(json["frequency_penalty"]?.doubleValue == 0.75)
  }

  @Test func cachedSuffixNeverReplacesFullPenaltyHistoryAndCopiesAreIndependent() throws {
    MetalLibraryAnchor.register
    var processor = FullPromptPenaltyProcessor(
      processor: FrequencyPenaltyContext(frequencyPenalty: 2, frequencyContextSize: 20), tokens: [1, 1, 2])
    processor.prompt(MLXArray([2]))
    let logits = MLXArray.zeros([1, 4])
    #expect(processor.process(logits: logits).asArray(Float.self) == [0, -4, -2, 0])
    processor.didSample(token: MLXArray([1]))
    var copy = processor.copy()
    copy.didSample(token: MLXArray([2]))
    #expect(processor.process(logits: logits).asArray(Float.self) == [0, -6, -2, 0])
    #expect(copy.process(logits: logits).asArray(Float.self) == [0, -6, -4, 0])
  }

  @Test func sharedPipelineSeedsFreshHistoriesWithoutDoublingPenalties() throws {
    MetalLibraryAnchor.register
    let original = GenerateParameters(temperature: 0.5, topP: 0.8, topK: 7,
      frequencyPenalty: 2, seed: 42)
    let pipeline = NativeSamplingPipeline(parameters: original, promptTokens: [1, 1, 2])
    #expect(pipeline.parameters.frequencyPenalty == nil)
    #expect(pipeline.parameters.temperature == original.temperature)
    #expect(pipeline.parameters.topK == original.topK)
    #expect(pipeline.parameters.seed == original.seed)
    var first = try #require(pipeline.components.logitProcessor(parameters: pipeline.parameters))
    var second = try #require(pipeline.components.logitProcessor(parameters: pipeline.parameters))
    first.prompt(MLXArray([2])); second.prompt(MLXArray([2]))
    let logits = MLXArray.zeros([1, 4])
    #expect(first.process(logits: logits).asArray(Float.self) == [0, -4, -2, 0])
    first.didSample(token: MLXArray([1]))
    #expect(second.process(logits: logits).asArray(Float.self) == [0, -4, -2, 0])
    var proposal = first.copy()
    proposal.didSample(token: MLXArray([2]))
    #expect(first.process(logits: logits).asArray(Float.self) == [0, -6, -2, 0])
    #expect(proposal.process(logits: logits).asArray(Float.self) == [0, -6, -4, 0])
  }

  @Test func penaltyRequestsRetainSpeculativeToolRouting() throws {
    let body: [String: Any] = ["messages": [["role": "user", "content": "Use lookup."]],
      "tools": [["type": "function", "function": ["name": "lookup", "parameters": ["type": "object"]]]],
      "repetition_penalty": 1.5, "presence_penalty": 0.5, "frequency_penalty": 0.75]
    var request = try LocalAPIRequest(body: JSONSerialization.data(withJSONObject: body), anthropic: false).inference
    #expect(NativeSpeculativeGeneration.accepts(request))
    request.logprobs = 1
    #expect(!NativeSpeculativeGeneration.accepts(request))
  }
}
