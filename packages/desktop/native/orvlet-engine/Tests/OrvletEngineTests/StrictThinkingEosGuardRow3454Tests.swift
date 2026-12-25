// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Row 3454 strict-thinking EOS guard: pure-CPU tests covering both the decision primitive
// (`StrictThinkingEosGuard.evaluate`, mirroring `evaluateStrictThinkingEosGuard` in
// `packages/shared/src/dec2026-audit-hardening.ts`) and its live decoding binding via
// `--strict-thinking`, `strict_thinking`, and `NativeReasoningBudgetLoopProcessorRow1703`.

import Foundation
import MLX
import Testing

@testable import OrvletEngine

@Suite(.serialized)
struct StrictThinkingEosGuardRow3454Tests {
  private func state(inside: Bool = true, generated: Int = 0, max: Int? = nil,
    eos: Bool = false, strict: Bool = true) -> StrictThinkingEosGuard.State {
    StrictThinkingEosGuard.State(
      insideThinkBlock: inside, thinkingTokensGenerated: generated,
      maxThinkingTokens: max, candidateIsEos: eos, strictThinking: strict)
  }

  @Test func outsideThinkBlockNeverSuppresses() {
    let verdict = StrictThinkingEosGuard.evaluate(state(inside: false, generated: 99, max: 10, eos: true))
    #expect(verdict == .init(suppressEos: false, forceCloseThinkTag: false, reason: "Outside think block."))
  }

  @Test func strictThinkingBlocksPrematureEos() {
    let verdict = StrictThinkingEosGuard.evaluate(state(eos: true))
    #expect(verdict.suppressEos && verdict.forceCloseThinkTag)
    #expect(verdict.reason.contains("--strict-thinking"))
  }

  @Test func nonStrictThinkingAllowsEosInsideBlock() {
    let verdict = StrictThinkingEosGuard.evaluate(state(eos: true, strict: false))
    #expect(!verdict.suppressEos && !verdict.forceCloseThinkTag)
    #expect(verdict.reason == "Continue thinking.")
  }

  @Test func thinkingBudgetForcesCloseAndSuppressesEos() {
    let verdict = StrictThinkingEosGuard.evaluate(state(generated: 128, max: 128, eos: true))
    #expect(verdict.suppressEos && verdict.forceCloseThinkTag)
    #expect(verdict.reason.contains("128/128"))
  }

  @Test func thinkingBudgetForcesCloseWithoutSuppressingNonEos() {
    let verdict = StrictThinkingEosGuard.evaluate(state(generated: 200, max: 128, eos: false))
    #expect(!verdict.suppressEos && verdict.forceCloseThinkTag)
  }

  @Test func zeroOrMissingBudgetDoesNotForceClose() {
    #expect(!StrictThinkingEosGuard.evaluate(state(generated: 999, max: 0)).forceCloseThinkTag)
    #expect(!StrictThinkingEosGuard.evaluate(state(generated: 999, max: nil)).forceCloseThinkTag)
  }

  // MARK: - CLI Flag & Request Option Parsing

  @Test func cliFlagParsingAndStripping() throws {
    #expect(try StrictThinkingEosGuard.parse(arguments: []) == false)
    #expect(try StrictThinkingEosGuard.parse(arguments: ["--strict-thinking"]) == true)
    #expect(try StrictThinkingEosGuard.parse(arguments: ["--strict-thinking=true"]) == true)
    #expect(try StrictThinkingEosGuard.parse(arguments: ["--strict-thinking=1"]) == true)
    #expect(try StrictThinkingEosGuard.parse(arguments: ["--strict-thinking=false"]) == false)
    #expect(try StrictThinkingEosGuard.parse(arguments: ["--strict-thinking=0"]) == false)
    #expect(throws: CoreFailure.self) {
      _ = try StrictThinkingEosGuard.parse(arguments: ["--strict-thinking=maybe"])
    }
    #expect(throws: CoreFailure.self) {
      _ = try StrictThinkingEosGuard.parse(arguments: ["--strict-thinking", "--strict-thinking=false"])
    }
    let stripped = StrictThinkingEosGuard.removingFlag(
      from: ["orvlet-engine", "--strict-thinking", "bench", "--model", "qwen", "--strict-thinking=true"])
    #expect(stripped == ["orvlet-engine", "bench", "--model", "qwen"])
  }

  @Test func apiRequestParsesStrictThinkingAndOverridesProcessDefault() throws {
    let previous = StrictThinkingEosGuard.processDefaultEnabled
    defer { StrictThinkingEosGuard.processDefaultEnabled = previous }

    func parse(_ extra: [String: Any]) throws -> LocalInferenceRequest {
      var body: [String: Any] = ["messages": [["role": "user", "content": "hi"]]]
      for (k, v) in extra { body[k] = v }
      let data = try JSONSerialization.data(withJSONObject: body)
      return try LocalAPIRequest(body: data, anthropic: false).inference
    }

    StrictThinkingEosGuard.processDefaultEnabled = true
    let inherited = try parse([:])
    #expect(inherited.strictThinking == nil)
    #expect(inherited.effectiveStrictThinking == true)
    #expect(NativeMTPGeneration.hasStatefulLogitProcessor(inherited))

    let explicitOff = try parse(["strict_thinking": false])
    #expect(explicitOff.strictThinking == false)
    #expect(explicitOff.effectiveStrictThinking == false)

    StrictThinkingEosGuard.processDefaultEnabled = false
    let explicitOn = try parse(["strict_thinking": true])
    #expect(explicitOn.strictThinking == true)
    #expect(explicitOn.effectiveStrictThinking == true)
    #expect(NativeMTPGeneration.hasStatefulLogitProcessor(explicitOn))

    #expect(throws: LocalAPIInputError.self) { _ = try parse(["strict_thinking": NSNull()]) }
    #expect(throws: LocalAPIInputError.self) { _ = try parse(["strict_thinking": "yes"]) }
  }

  // MARK: - Bound Decoding Loop (Pure-CPU)

  @Test func decodingSuppressesPrematureEosForcesCloseAndAllowsPostCloseEos() {
    Device.withDefaultDevice(.cpu) {
      // Vocab: 0..15; EOS = {2, 3}, <think> = [4], </think> = [5, 6] (multi-token close), guidance = [9]
      let proc = NativeReasoningBudgetLoopProcessorRow1703(
        thinkingBudget: nil,
        loopGuard: false,
        forcedCloseTokens: [9, 5, 6],
        startTokens: [4],
        endTokens: [5, 6],
        startsInsideThinking: true,
        guidanceTokenCount: 1,
        outputCapacity: 32,
        strictThinking: true,
        eosTokenIDs: [2, 3],
        promptOpensThink: true
      )

      // Step 1: normal thinking token (7) is top-1; EOS tokens (2, 3) are masked to -inf for stochastic safety.
      var normal = [Float](repeating: 0, count: 16)
      normal[7] = 5.0
      normal[2] = 1.0
      normal[3] = 0.5
      let maskedNormal = proc.process(logits: MLXArray(normal, [1, 16])).asArray(Float.self)
      #expect(maskedNormal[7] == 5.0)
      #expect(maskedNormal[2] == -.infinity)
      #expect(maskedNormal[3] == -.infinity)
      proc.didSample(token: MLXArray([Int32(7)]))

      // Step 2: model attempts premature EOS (token 2) while <think> is still open.
      // Guard blocks EOS, increments counter, and forces multi-token </think> ([5, 6]).
      var prematureEos = [Float](repeating: 0, count: 16)
      prematureEos[2] = 12.0
      prematureEos[8] = 1.0
      let forcedFirst = proc.process(logits: MLXArray(prematureEos, [1, 16])).asArray(Float.self)
      #expect(forcedFirst[5].isFinite)
      #expect(forcedFirst[2] == -.infinity)
      #expect(forcedFirst[8] == -.infinity)
      #expect(proc.blockedPrematureEosCount == 1)
      #expect(proc.closedBy == "strict_thinking_eos_guard")
      proc.didSample(token: MLXArray([Int32(5)]))

      // Step 3: second token of </think> (token 6) is forced.
      let forcedSecond = proc.process(logits: MLXArray(prematureEos, [1, 16])).asArray(Float.self)
      #expect(forcedSecond[6].isFinite)
      #expect(forcedSecond[2] == -.infinity)
      proc.didSample(token: MLXArray([Int32(6)]))

      // Step 4: now outside <think>, answer token (8) and EOS (2) are both permitted freely.
      let postClose = proc.process(logits: MLXArray(prematureEos, [1, 16])).asArray(Float.self)
      #expect(postClose[2] == 12.0)
      #expect(postClose[8] == 1.0)
    }
  }

  @Test func modelOpenedThinkAvoidsFalsePositivesWhenModelAnswersDirectly() {
    Device.withDefaultDevice(.cpu) {
      // Prompt did not open <think>; model answers directly without <think> -> EOS is never masked.
      let direct = NativeReasoningBudgetLoopProcessorRow1703(
        thinkingBudget: nil,
        loopGuard: false,
        forcedCloseTokens: [5],
        startTokens: [4],
        endTokens: [5],
        startsInsideThinking: true,
        outputCapacity: 16,
        strictThinking: true,
        eosTokenIDs: [2],
        promptOpensThink: false
      )
      var eosLogits = [Float](repeating: 0, count: 10)
      eosLogits[2] = 9.0
      let answerStep = direct.process(logits: MLXArray(eosLogits, [1, 10])).asArray(Float.self)
      #expect(answerStep[2] == 9.0)
      #expect(direct.blockedPrematureEosCount == 0)

      // Once the model emits <think> (4), strict-thinking activates and blocks premature EOS (2).
      direct.didSample(token: MLXArray([Int32(4)]))
      let guarded = direct.process(logits: MLXArray(eosLogits, [1, 10])).asArray(Float.self)
      #expect(guarded[5].isFinite && guarded[2] == -.infinity)
      #expect(direct.blockedPrematureEosCount == 1)
      direct.didSample(token: MLXArray([Int32(5)]))

      // After forced </think>, EOS is immediately unmasked.
      let afterClose = direct.process(logits: MLXArray(eosLogits, [1, 10])).asArray(Float.self)
      #expect(afterClose[2] == 9.0)
    }
  }

  @Test func thinkingBudgetAndOutputCapacityGuaranteeFiniteTermination() {
    Device.withDefaultDevice(.cpu) {
      // 1. Thinking budget (2 tokens) forces guidance [9] + close [5], then lets EOS finish cleanly.
      let budgeted = NativeReasoningBudgetLoopProcessorRow1703(
        thinkingBudget: 2,
        loopGuard: false,
        forcedCloseTokens: [9, 5],
        startTokens: [4],
        endTokens: [5],
        startsInsideThinking: true,
        guidanceTokenCount: 1,
        outputCapacity: 20,
        strictThinking: true,
        eosTokenIDs: [2],
        promptOpensThink: true
      )
      var thinkLogits = [Float](repeating: 0, count: 12)
      thinkLogits[7] = 4.0
      for _ in 0..<2 {
        let out = budgeted.process(logits: MLXArray(thinkLogits, [1, 12]))
        let sampled = argMax(out, axis: -1).item(Int.self)
        #expect(sampled == 7)
        budgeted.didSample(token: MLXArray([Int32(sampled)]))
      }
      // Next two steps force guidance (9) and </think> (5) with closedBy == "thinking_budget".
      let g = argMax(budgeted.process(logits: MLXArray(thinkLogits, [1, 12])), axis: -1).item(Int.self)
      #expect(g == 9)
      #expect(budgeted.closedBy == "thinking_budget")
      budgeted.didSample(token: MLXArray([Int32(g)]))
      let close = argMax(budgeted.process(logits: MLXArray(thinkLogits, [1, 12])), axis: -1).item(Int.self)
      #expect(close == 5)
      budgeted.didSample(token: MLXArray([Int32(close)]))

      var eosLogits = [Float](repeating: 0, count: 12)
      eosLogits[2] = 10.0
      let finished = argMax(budgeted.process(logits: MLXArray(eosLogits, [1, 12])), axis: -1).item(Int.self)
      #expect(finished == 2)

      // 2. Output capacity bound: even if a degenerate model alternates <think> and EOS forever,
      // strict-thinking stands down at outputCapacity and terminates in bounded steps.
      let capacity = 6
      let bounded = NativeReasoningBudgetLoopProcessorRow1703(
        thinkingBudget: nil,
        loopGuard: false,
        forcedCloseTokens: [5],
        startTokens: [4],
        endTokens: [5],
        startsInsideThinking: true,
        outputCapacity: capacity,
        strictThinking: true,
        eosTokenIDs: [2],
        promptOpensThink: true
      )
      var generated: [Int] = []
      for step in 0..<20 {
        var logits = [Float](repeating: 0, count: 10)
        // Stubborn model tries to emit EOS on even steps and reopen <think> on odd steps.
        logits[step % 2 == 0 ? 2 : 4] = 8.0
        let out = bounded.process(logits: MLXArray(logits, [1, 10]))
        let tok = argMax(out, axis: -1).item(Int.self)
        generated.append(tok)
        bounded.didSample(token: MLXArray([Int32(tok)]))
        if tok == 2 { break }
      }
      // Must terminate cleanly at or just past outputCapacity (never spinning to 20).
      #expect(generated.last == 2)
      #expect(generated.count <= capacity + 2)
    }
  }
}
