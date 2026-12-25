// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import Testing
@testable import OrvletEngine

/// Row 2210: a structured-output request with thinking on runs its reasoning unconstrained and
/// starts the JSON matcher at the closing reasoning delimiter
/// (specs/orvlet-engine-structured-output.md, "Thinking and structured output").
@Suite(.serialized) struct NativeStructuredThinkingRow2210Tests {
  private static let schema = #"{"type":"object","properties":{},"additionalProperties":false}"#

  private static func processor(gated: Bool) throws -> NativeTokenProcessor {
    let schema = try StructuredSchema(json: Data(schema.utf8))
    // `{` = 0, `}` = 1, space = 2.
    let vocabulary = StructuredOutputVocabulary(kind: .byteLevel,
      tokenBytes: [[0x7b], [0x7d], [0x20]], structuralMarkers: false)
    return NativeTokenProcessor(
      constraint: .init(matcher: StructuredOutputMatcher(schema: schema), vocabulary: vocabulary,
        schemaKey: "row2210"),
      endTokens: [2], topLogprobs: nil, reasoningGate: .init(ends: [[99]]), gated: gated,
      tokenBytes: { id in [[0x7b], [0x7d], [0x20], [UInt8(ascii: "a")]][min(id, 3)] })
  }

  static func allFinite(_ values: [Float]) -> Bool { values.allSatisfy { $0.isFinite } }

  @Test func aThinkingRequestIsAdmittedWithStructuredOutput() throws {
    let body: [String: Any] = [
      "messages": [["role": "user", "content": "Return an object."]],
      "enable_thinking": true,
      "response_format": ["type": "json_object"],
    ]
    let parsed = try LocalAPIRequest(body: JSONSerialization.data(withJSONObject: body), anthropic: false)
    #expect(parsed.inference.thinking == true)
    #expect(parsed.inference.responseFormat != nil)
    #expect(parsed.inference.policyInstruction == "Think step by step first, and after thinking respond only with a JSON object.")
  }

  @Test func theReasoningSpanPassesThroughAndTheMatcherStartsAfterTheClosingDelimiter() throws {
    let processor = try Self.processor(gated: true)
    let row = MLXArray([Float(0), 0, 0])
    let before = processor.process(logits: row).asArray(Float.self)
    #expect(Self.allFinite(before))

    // Reasoning tokens do not advance the matcher.
    processor.didSample(token: MLXArray([Int32(42)]))
    let stillFree = processor.process(logits: row).asArray(Float.self)
    #expect(Self.allFinite(stillFree))

    // The closing delimiter closes the gate; the next row is masked to the JSON initial state.
    processor.didSample(token: MLXArray([Int32(99)]))
    let masked = processor.process(logits: row).asArray(Float.self)
    #expect(masked[0].isFinite)      // `{`
    #expect(masked[1] == -.infinity) // `}` before any key/value

    // `{` advances the matcher: an empty object may now close.
    processor.didSample(token: MLXArray([Int32(0)]))
    let afterOpen = processor.process(logits: row).asArray(Float.self)
    #expect(afterOpen[1].isFinite)
  }

  @Test func withoutAPromptThatOpenedReasoningTheConstraintAppliesFromTheFirstToken() throws {
    let processor = try Self.processor(gated: false)
    let masked = processor.process(logits: MLXArray([Float(0), 0, 0])).asArray(Float.self)
    #expect(masked[0].isFinite)
    #expect(masked[1] == -.infinity)
  }

  @Test func theGateSurvivesACopyForSpeculativeReplay() throws {
    let processor = try Self.processor(gated: true)
    let copy = processor.copy()
    copy.didSample(token: MLXArray([Int32(99)]))
    let originalStillFree = processor.process(logits: MLXArray([Float(0), 0, 0])).asArray(Float.self)
    #expect(Self.allFinite(originalStillFree))
    let copiedMasked = copy.process(logits: MLXArray([Float(0), 0, 0])).asArray(Float.self)
    #expect(copiedMasked[1] == -.infinity)
  }
}
