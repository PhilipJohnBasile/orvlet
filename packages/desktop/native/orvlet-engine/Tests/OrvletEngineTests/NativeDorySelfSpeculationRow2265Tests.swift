// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Testing
@testable import OrvletEngine

/// Row 2265: Dory's one-loop draft and full-loop verify, proved on scripted deterministic models.
/// No Dory checkpoint is read.
struct NativeDorySelfSpeculationRow2265Tests {
  private func configuration(
    loops: Int = 4, kvMode: NativeDory.KVMode = .perLoop, maximumDraft: Int = 4
  ) throws -> NativeDorySelfSpeculation.Configuration {
    try NativeDorySelfSpeculation.Configuration(
      verifyLoops: loops, maximumDraft: maximumDraft, promptLookupMinimum: 2, kvMode: kvMode)
  }

  private func target(_ context: [Int]) -> Int {
    (context.reduce(0, +) * 7 + 3) % 97
  }

  private func oneLoopExact(_ context: [Int]) -> Int { target(context) }

  private func oneLoopWrong(_ context: [Int]) -> Int {
    (context.reduce(0, +) * 7 + 41) % 97
  }

  @Test func theLastLoopCacheLayoutIsRefused() {
    #expect(throws: CoreFailure.self) {
      try configuration(kvMode: .lastLoop)
    }
  }

  @Test func atMostEightDraftTokensAreAdmitted() {
    #expect(throws: CoreFailure.self) {
      try configuration(maximumDraft: 9)
    }
    #expect(throws: CoreFailure.self) {
      try configuration(maximumDraft: 0)
    }
  }

  @Test func promptLookupReturnsTheContinuationOfTheSuffix() throws {
    let tokens = NativeDorySelfSpeculation.promptLookup(
      prompt: [1, 2, 3, 4, 5], history: [2, 3], minimum: 2, maximum: 4)
    #expect(tokens == [4, 5])
  }

  @Test func promptLookupDoesNotDraftFromTheSuffixItself() {
    #expect(NativeDorySelfSpeculation.promptLookup(
      prompt: [1, 2, 3], history: [1, 2, 3], minimum: 2, maximum: 4).isEmpty)
  }

  @Test func aDraftFallsBackToTheOneLoopPass() throws {
    let draft = NativeDorySelfSpeculation.draft(
      prompt: [1, 2, 3], history: [9, 9], configuration: try configuration(),
      oneLoop: oneLoopExact)
    var context = [9, 9]
    var expected: [Int] = []
    for _ in 0 ..< 4 {
      let token = oneLoopExact(context)
      expected.append(token)
      context.append(token)
    }
    #expect(draft.source == .oneLoop)
    #expect(draft.tokens == expected)
  }

  @Test func aPartialMatchEmitsTheTargetsMismatchToken() {
    let draft = NativeDorySelfSpeculation.Draft(tokens: [10, 11, 12], source: .oneLoop)
    let history = [5]
    let result = NativeDorySelfSpeculation.verify(
      draft: draft, history: history, target: { context in
        // Accept the first draft token, then disagree on the second.
        context == history ? 10 : 77
      }, maximum: 3)
    #expect(result.accepted == 1)
    #expect(result.emitted == [10, 77])
  }

  @Test func anEmptyDraftStillEmitsTheTargetsNextToken() {
    let result = NativeDorySelfSpeculation.verify(
      draft: .init(tokens: [], source: .oneLoop), history: [1, 2], target: { _ in 42 }, maximum: 4)
    #expect(result.accepted == 0)
    #expect(result.emitted == [42])
  }

  @Test func aOneLoopDraftThatMatchesProducesTheSameReplyFaster() throws {
    var session = NativeDorySelfSpeculation.Session(
      configuration: try configuration(), prompt: [], history: [1, 2, 3],
      target: target, oneLoop: oneLoopExact)
    let generated = session.generate(24)
    let baseline = NativeDorySelfSpeculation.plain(history: [1, 2, 3], count: 24, target: target)
    #expect(generated == baseline)
    #expect(session.tokensPerVerifyPass >= 1.3)
    #expect(session.verifyPasses < 24)
  }

  @Test func aWrongOneLoopDraftStillProducesTheSameReply() throws {
    var session = NativeDorySelfSpeculation.Session(
      configuration: try configuration(), prompt: [], history: [1, 2, 3],
      target: target, oneLoop: oneLoopWrong)
    let generated = session.generate(12)
    let baseline = NativeDorySelfSpeculation.plain(history: [1, 2, 3], count: 12, target: target)
    #expect(generated == baseline)
    #expect(session.verifyPasses == 12)
    #expect(session.tokensPerVerifyPass == 1)
  }

  @Test func aPromptLookupDraftIsVerifiedTheSameWay() throws {
    var session = NativeDorySelfSpeculation.Session(
      configuration: try configuration(), prompt: [7, 8, 9, 10, 11], history: [7, 8],
      target: target, oneLoop: oneLoopWrong)
    let generated = session.generate(10)
    let baseline = NativeDorySelfSpeculation.plain(history: [7, 8], count: 10, target: target)
    #expect(generated == baseline)
  }

  @Test func theConfigurationFollowsTheRequestsLoopCount() throws {
    let dory = try NativeDory.Configuration.parse([
      "model_type": "dory",
      "hidden_size": 256, "num_hidden_layers": 72, "vocab_size": 1000,
      "num_attention_heads": 8, "num_key_value_heads": 2, "head_dim": 32,
      "dory_config": [
        "input_layers": 16, "recurrent_layers": 40, "output_layers": 16,
        "max_loops": 4, "sliding_window": 1024,
      ],
    ])
    let low = try NativeDorySelfSpeculation.Configuration.make(dory: dory, effort: "low", kvMode: .perLoop)
    let high = try NativeDorySelfSpeculation.Configuration.make(dory: dory, effort: "high", kvMode: .perLoop)
    #expect(low.verifyLoops == 1)
    #expect(high.verifyLoops == 4)
    #expect(low.draftLoops == 1)
  }
}
