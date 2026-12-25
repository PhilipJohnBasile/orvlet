// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import MLXLMCommon
import Testing
@testable import OrvletEngine

/// Rows 3083 and 3084: early-close guidance at the thinking budget and the fuzzy word-level loop guard.
@Suite struct ReasoningEarlyCloseRows3083To3084Tests {
  typealias Proc = NativeReasoningBudgetLoopProcessorRow1703
  typealias Guidance = ReasoningEarlyCloseGuidanceRow3083
  typealias Fuzzy = FuzzyReasoningLoopDetectorRow3084

  @Test func guidanceIsKnownOnlyForQwenTemplates() {
    #expect(Guidance.guidance(modelName: "Qwen3.6-35B", modelTypeName: "Qwen3Model") != nil)
    #expect(Guidance.guidance(modelName: "llama-3", modelTypeName: "LlamaModel") == nil)
  }

  @Test func planLowersTheBudgetOrLeavesItUnenforcedWithoutRejecting() {
    // R = 10. Plenty of room: enforced as stated.
    #expect(Guidance.plan(budget: 50, capacity: 100, required: 10) == .enforced(budget: 50))
    // C > R but C - budget < R: lowered to C - R.
    #expect(Guidance.plan(budget: 95, capacity: 100, required: 10) == .lowered(budget: 90))
    #expect(Guidance.plan(budget: 91, capacity: 100, required: 10) == .lowered(budget: 90))
    #expect(Guidance.plan(budget: 90, capacity: 100, required: 10) == .enforced(budget: 90))
    // C <= R: nothing is enforced or inserted.
    #expect(Guidance.plan(budget: 5, capacity: 10, required: 10) == .unenforced)
    #expect(Guidance.plan(budget: 5, capacity: 3, required: 10) == .unenforced)
  }

  @Test func guidanceThenCloseAreForcedOnceAndNotCounted() {
    // guidance = [31, 32], close = [7]
    let processor = Proc(thinkingBudget: 3, loopGuard: false, forcedCloseTokens: [31, 32, 7], startTokens: [], endTokens: [7],
      startsInsideThinking: true, guidanceTokenCount: 2)
    processor.observe(1); processor.observe(2); processor.observe(3)
    #expect(processor.closedBy == "thinking_budget")
    func forced() -> Int {
      argMax(processor.process(logits: MLXArray([Float](repeating: 0, count: 64), [1, 64])), axis: -1).item(Int.self)
    }
    #expect(forced() == 31)
    processor.observe(31)
    #expect(forced() == 32)
    processor.observe(32)
    #expect(forced() == 7)
    processor.observe(7)
    // After the span the processor no longer forces anything and the thinking count is the model's own.
    #expect(argMax(processor.process(logits: MLXArray([Float](repeating: 0, count: 64), [1, 64])), axis: -1).item(Int.self) == 0)
    #expect(processor.modelThinkingTokens == 3)
  }

  @Test func aNaturalCloseBeatsTheBudgetBoundary() {
    let processor = Proc(thinkingBudget: 3, loopGuard: false, forcedCloseTokens: [31, 7], startTokens: [], endTokens: [7],
      startsInsideThinking: true, guidanceTokenCount: 1)
    processor.observe(1); processor.observe(2); processor.observe(7)
    #expect(processor.closedBy == nil)
  }

  // MARK: Row 3084

  private static let passage = "we check the edge case again and then compare it with the first plan"

  private func words(_ count: Int, prefix: String) -> String {
    (0..<count).map { "\(prefix)\($0)" }.joined(separator: " ")
  }

  @Test func wordSplittingFoldsAsciiCaseAndKeepsPunctuation() {
    #expect(Fuzzy.units("Hello, World! 42") == ["hello", ",", "world", "!", "42"])
    #expect(Fuzzy.units("naïve café") == ["naïve", "café"])
  }

  @Test func detectorFiresOnAThreeTimesRepeatedPassageAtQuarterCoverage() {
    // 1,500 unique words, then the 14-word passage 40 times: far more than 25% of the last 2,000.
    let repeated = (0..<40).map { _ in Self.passage }.joined(separator: " ")
    let text = words(1_500, prefix: "u") + " " + repeated
    let finding = Fuzzy.check(text)
    #expect(finding != nil)
    #expect((finding?.coverage ?? 0) >= 0.25)
  }

  @Test func detectorIgnoresATwiceRepeatedRecapAndShortThinking() {
    let recap = words(1_900, prefix: "v") + " " + Self.passage + " " + words(30, prefix: "x") + " " + Self.passage
    #expect(Fuzzy.check(recap) == nil)
    #expect(Fuzzy.check(Self.passage) == nil)
    // Three repeats cover well under a quarter of the window.
    let three = words(1_900, prefix: "w") + " " + (0..<3).map { _ in Self.passage }.joined(separator: " ")
    #expect(Fuzzy.check(three) == nil)
  }

  private func loopingProcessor(mode: ReasoningLoopMode, capacity: Int?) -> Proc {
    let repeated = words(1_500, prefix: "u") + " " + (0..<40).map { _ in Self.passage }.joined(separator: " ")
    return Proc(thinkingBudget: nil, loopGuard: false, forcedCloseTokens: [31, 7], startTokens: [], endTokens: [7],
      startsInsideThinking: true, guidanceTokenCount: 1, loopMode: mode, outputCapacity: capacity,
      decode: { _ in repeated })
  }

  @Test func concludeCommitsTheSpanAndStopEndsTheRequest() {
    let conclude = loopingProcessor(mode: .conclude, capacity: 5_000)
    for token in 100...611 { conclude.observe(token) }
    #expect(conclude.closedBy == "reasoning_loop")
    #expect(!conclude.stopRequested)
    #expect(conclude.firings.count == 1)
    #expect(argMax(conclude.process(logits: MLXArray([Float](repeating: 0, count: 64), [1, 64])), axis: -1).item(Int.self) == 31)

    let stop = loopingProcessor(mode: .stop, capacity: 5_000)
    for token in 100...611 { stop.observe(token) }
    #expect(stop.stopRequested)

    // Conclude falls back to stop when the span cannot fit.
    let tight = loopingProcessor(mode: .conclude, capacity: 514)
    for token in 100...611 { tight.observe(token) }
    #expect(tight.stopRequested)

    // Off never fires.
    let off = loopingProcessor(mode: .off, capacity: 5_000)
    for token in 100...611 { off.observe(token) }
    #expect(off.closedBy == nil && off.firings.isEmpty)
  }

  @Test func modelOpenedReasoningGateLetsConstrainedLoopConcludeThenMasksJson() throws {
    let schema = try StructuredSchema(json: Data(#"{"type":"object","properties":{"answer":{"type":"string"}},"required":["answer"],"additionalProperties":false}"#.utf8))
    // 0: `{`, 1: `}`, 2: EOS, 3: `"answer":"669"`, 4: `<think>`, 5: `</think>`, 6: guidance, 7: thinking word
    let tokenTable: [[UInt8]] = [
      Array("{".utf8), Array("}".utf8), [], Array(#""answer":"669""#.utf8),
      Array("<think>".utf8), Array("</think>".utf8), Array(" conclude ".utf8), Array(" word ".utf8),
    ]
    let vocabulary = StructuredOutputVocabulary(kind: .byteLevel, tokenBytes: tokenTable, structuralMarkers: false)
    let tokenProcessor = NativeTokenProcessor(
      constraint: .init(matcher: StructuredOutputMatcher(schema: schema), vocabulary: vocabulary, schemaKey: "row3084"),
      endTokens: [2], topLogprobs: nil, reasoningGate: .init(start: [4], ends: [[5]]), gated: false,
      tokenBytes: { id in tokenTable[min(id, tokenTable.count - 1)] })
    let repeated = words(1_500, prefix: "u") + " " + (0..<40).map { _ in Self.passage }.joined(separator: " ")
    let loopProcessor = Proc(thinkingBudget: nil, loopGuard: false, forcedCloseTokens: [6, 5], startTokens: [4], endTokens: [5],
      startsInsideThinking: true, guidanceTokenCount: 1, loopMode: .conclude, outputCapacity: 5_000,
      decode: { _ in repeated })

    func step(_ logits: [Float]) -> [Float] {
      loopProcessor.process(logits: tokenProcessor.process(logits: MLXArray(logits))).asArray(Float.self)
    }
    func sample(_ id: Int) {
      let tok = MLXArray([Int32(id)])
      tokenProcessor.didSample(token: tok)
      loopProcessor.didSample(token: tok)
    }

    // Step 0 (template did not pre-open <think>, as on Qwen3): `<think>` (4) and `{` (0) are allowed; `}` (1) is masked.
    let initial = step([Float](repeating: 0, count: 8))
    #expect(initial[4].isFinite && initial[0].isFinite)
    #expect(initial[1] == -.infinity)

    // Model opens `<think>` (4): reasoning now runs unconstrained while the fuzzy loop detector counts 512 thinking tokens.
    sample(4)
    for _ in 0..<512 {
      let free = step([Float](repeating: 0, count: 8))
      #expect(free.allSatisfy { $0.isFinite })
      sample(7)
    }
    #expect(loopProcessor.closedBy == "reasoning_loop")

    // Conclude forces guidance (6) then `</think>` (5) through the still-open gate.
    let forcedGuidance = step([Float](repeating: 0, count: 8))
    #expect(forcedGuidance[6].isFinite && forcedGuidance[7] == -.infinity)
    sample(6)
    let forcedClose = step([Float](repeating: 0, count: 8))
    #expect(forcedClose[5].isFinite && forcedClose[7] == -.infinity)
    sample(5)

    // Immediately after `</think>`, the JSON schema mask activates from its initial state.
    let postClose = step([Float](repeating: 0, count: 8))
    #expect(postClose[0].isFinite)
    #expect(postClose[1] == -.infinity && postClose[4] == -.infinity && postClose[7] == -.infinity)
    sample(0)
    sample(3)
    sample(1)
    let atEnd = step([Float](repeating: 0, count: 8))
    #expect(atEnd[2].isFinite)
  }
}
