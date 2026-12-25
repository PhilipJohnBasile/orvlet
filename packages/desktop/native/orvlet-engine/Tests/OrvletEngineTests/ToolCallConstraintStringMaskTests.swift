// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import Testing
@testable import OrvletEngine

/// The device-side string mask (specs/orvlet-engine-structured-output.md, "Mask cost") allows
/// exactly the ids the vocabulary walk allows, inside strings of a union not yet decided, inside a
/// bounded string, and everywhere else in the call.
@Suite struct ToolCallConstraintStringMaskTests {
  init() { MetalLibraryAnchor.register }

  static let union = ToolCallConstraintTests.tool("AnswerCard", #"{"type":"object","additionalProperties":false,"required":["card"],"properties":{"card":{"anyOf":[{"type":"object","additionalProperties":false,"required":["label","type"],"properties":{"label":{"type":"string"},"type":{"const":"whatif"}}},{"type":"object","additionalProperties":false,"required":["label","type"],"properties":{"label":{"type":"string","maxLength":6},"type":{"const":"career"}}}]}}}"#, strict: true)

  @Test func deviceStringMaskEqualsTheVocabularyWalk() throws {
    let size = ToolCallConstraintTests.tokenBytes.count
    let logits = MLXArray.zeros([1, size], dtype: .float32)
    for call in [
      #"<function=AnswerCard><parameter=card>{"label": "a \"q\" b", "type": "whatif"}</parameter></function>"#,
      #"<function=AnswerCard><parameter=card>{"label": "abcdef", "type": "career"}</parameter></function>"#,
    ] {
      let processor = try #require(ToolCallConstraintTests.make([Self.union], parser: "qwen3_5"))
      processor.observe(ToolCallConstraintTests.opener)
      var stringSteps = 0
      for id in ToolCallConstraintTests.ids(call) + [ToolCallConstraintTests.closer] {
        let expected = try #require(processor.allowedNext(vocabularySize: size))
        if case .call(let state) = processor.phase, processor.envelope.plainStringBudget(state) != nil { stringSteps += 1 }
        let mask = processor.process(logits: logits)
        let values = mask.reshaped(-1).asArray(Float.self)
        let actual = Set(values.indices.filter { values[$0] == 0 })
        #expect(actual == expected, "\(call) before \(id)")
        processor.observe(id)
      }
      #expect(stringSteps > 5 && processor.completedCalls == 1 && !processor.deadEnd)
    }
  }
}
