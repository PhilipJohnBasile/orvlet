// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import Testing
@testable import OrvletEngine

/// Row 1724: MTP reports the target's own log-probabilities and leaves drafted requests with a
/// stateful sampling processor on the ordinary path (specs/orvlet-engine-mtp-speculation.md,
/// "Target log-probabilities and stateful processors").
@Suite(.serialized) struct NativeMTPLogprobRow1724Tests {
  private func request(logprobs: Int? = nil, repetition: Double? = nil,
    presence: Double? = nil, frequency: Double? = nil) -> LocalInferenceRequest {
    var request = LocalInferenceRequest(messages: [.init(role: .user, content: "Write a note.")],
      tools: [], toolChoice: .none, parallelTools: false, temperature: 0)
    request.logprobs = logprobs
    request.sampling.repetitionPenalty = repetition
    request.sampling.presencePenalty = presence
    request.sampling.frequencyPenalty = frequency
    return request
  }

  @Test func unstreamedLogprobsAreAdmittedAndStreamedLogprobsStayOnThePlainPath() {
    #expect(NativeMTPGeneration.accepts(request(logprobs: 2), requiresGreedySampling: false,
      allowLogprobs: true))
    // The stream cannot attach a per-token record to a whole text chunk; the routing site passes
    // false for a streaming request, and the plain path serves it.
    #expect(!NativeMTPGeneration.accepts(request(logprobs: 2), requiresGreedySampling: false,
      allowLogprobs: false))
  }

  @Test func statefulSamplingProcessorsKeepTheOrdinaryTargetPath() {
    #expect(!NativeMTPGeneration.hasStatefulLogitProcessor(request()))
    #expect(NativeMTPGeneration.hasStatefulLogitProcessor(request(repetition: 1.1)))
    #expect(NativeMTPGeneration.hasStatefulLogitProcessor(request(presence: 0.4)))
    #expect(NativeMTPGeneration.hasStatefulLogitProcessor(request(frequency: -0.2)))
    // A present-but-zero penalty is inert and does not change the decoder.
    #expect(!NativeMTPGeneration.hasStatefulLogitProcessor(request(repetition: 0)))

    #expect(!NativeMTPGeneration.accepts(request(repetition: 1.1), requiresGreedySampling: false))
    #expect(!NativeMTPGeneration.accepts(request(presence: 0.4), requiresGreedySampling: false))
    #expect(!NativeMTPGeneration.accepts(request(frequency: 0.4), requiresGreedySampling: false))
    #expect(NativeMTPGeneration.accepts(request(repetition: 0), requiresGreedySampling: false))
    // The log-probability admission itself is unchanged by an inert processor.
    #expect(NativeMTPGeneration.accepts(request(logprobs: 1, repetition: 0),
      requiresGreedySampling: false, allowLogprobs: true))
  }

  @Test func recordsTheTargetRowThatJudgedTheToken() {
    let processor = NativeTokenProcessor(constraint: nil, endTokens: [], topLogprobs: 0,
      tokenBytes: { [UInt8($0)] })
    // A row with three finite scores; the verifier's sample is the middle id.
    let row: [Float] = [0, 3, 1]
    _ = processor.process(logits: MLXArray(row))
    processor.didSample(token: MLXArray([Int32(1)]))
    let records = processor.records(from: 0, upTo: 1)
    #expect(records.count == 1)
    #expect(records[0].bytes == [1])
    let normalizer = log(exp(Float(0)) + exp(Float(3)) + exp(Float(1)))
    #expect(abs(records[0].logprob - Double(Float(3) - normalizer)) < 1e-6)

    // A later row is a different distribution and produces a different record, so the recorder
    // always follows the logits it was handed (the verify row), never a cached draft score.
    let second: [Float] = [0, 0, 4]
    _ = processor.process(logits: MLXArray(second))
    processor.didSample(token: MLXArray([Int32(2)]))
    let both = processor.records(from: 0, upTo: 2)
    #expect(both.count == 2)
    #expect(abs(both[1].logprob - Double(Float(4) - log(exp(Float(0)) + exp(Float(0)) + exp(Float(4))))) < 1e-6)
  }

  @Test func aConstrainedProcessorRecordsTheTargetScoreBeforeItsOwnMask() throws {
    // A vocabulary with no token bytes masks everything (a dead end); the recorder still reads the
    // row it was handed before the mask, which is the contract row 1724 relies on.
    let schema = try StructuredSchema(json: Data(#"{"type":"object","properties":{"a":{"type":"integer"}},"required":["a"]}"#.utf8))
    let matcher = StructuredOutputMatcher(schema: schema)
    let vocabulary = StructuredOutputVocabulary(kind: .byteLevel, tokenBytes: [[], []], structuralMarkers: false)
    let processor = NativeTokenProcessor(
      constraint: .init(matcher: matcher, vocabulary: vocabulary, schemaKey: "row1724"),
      endTokens: [], topLogprobs: 0, tokenBytes: { [UInt8($0)] })
    let row: [Float] = [2, 0, 0]
    _ = processor.process(logits: MLXArray(row))
    processor.didSample(token: MLXArray([Int32(0)]))
    let records = processor.records(from: 0, upTo: 1)
    #expect(records.count == 1)
    #expect(abs(records[0].logprob - Double(Float(2) - log(exp(Float(2)) + exp(Float(0)) + exp(Float(0))))) < 1e-6)
  }
}
