// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import Testing
@testable import OrvletEngine

/// Row 1693: guided output on the DSpark route — the matcher advances over accepted tokens, a
/// grammar-rejected draft ends the verified prefix, and sampled verification still follows the
/// target distribution (masked by the grammar). No model weights are involved.
struct NativeDSparkGrammarRow1693Tests {
  /// `{"a": 1}` in one-token pieces: 0 `{`, 1 `"`, 2 `a`, 3 `"`, 4 `:`, 5 `1`, 6 `}`, 7 `x`.
  private static let pieces: [[UInt8]] = [
    Array("{" .utf8), Array("\"".utf8), Array("a".utf8), Array("\"".utf8), Array(":".utf8),
    Array("1".utf8), Array("}".utf8), Array("x".utf8),
  ]

  private func grammar() throws -> NativeDSparkStructuredGrammar {
    let schema = try StructuredSchema(json: Data(#"""
      {"type":"object","properties":{"a":{"type":"integer"}},"required":["a"],"additionalProperties":false}
      """#.utf8))
    let pieces = Self.pieces
    return NativeDSparkStructuredGrammar(matcher: StructuredOutputMatcher(schema: schema), tokenBytes: { id in
      id < pieces.count ? pieces[id] : []
    })
  }

  @Test func theMatcherAcceptsAPrefixAndRejectsAWrongByte() throws {
    let grammar = try grammar()
    #expect(grammar.allows(0), "an object may open")
    grammar.advance(0)
    #expect(grammar.allows(1), "a key must open with a quote")
    grammar.advance(1)
    #expect(grammar.allows(2), "the declared key's first letter is allowed")
    #expect(!grammar.allows(7), "x is not the declared key")
    #expect(!grammar.allows(0), "a second object cannot open inside a key")
    #expect(!grammar.canEnd, "an incomplete document may not stop")
  }

  @Test func rollbackRestoresTheExactMatcherState() throws {
    let grammar = try grammar()
    for token in [0, 1, 2] { grammar.advance(token) }
    let beforeRejection = grammar.allows(3)
    grammar.advance(7) // ignored: x is not allowed at a key
    #expect(grammar.allows(3) == beforeRejection, "a rejected token leaves the state unchanged")
    grammar.rollback(1)
    #expect(grammar.allows(2), "after rolling back the key's letter, that letter is allowed again")
    #expect(!grammar.allows(7), "and the state did not silently reset to the start")
    grammar.advance(2)
    #expect(grammar.allows(3), "the closing quote follows the matched key")
  }

  @Test func aGrammarRejectedDraftEndsTheVerifiedPrefix() throws {
    let grammar = try grammar()
    // The answer opens the object and the key; the draft then proposes `x`, which the key cannot
    // contain, so the prefix ends there and the correction is sampled from the allowed tokens.
    for token in [0, 1] { grammar.advance(token) }
    let draft = [2, 7, 3]
    let sampling = NativeDSparkSampling(temperature: 1)
    let logits: [[Float]] = [
      [0, 0, 0, 0, 0, 0, 0, 0],
      [0, 0, 0, 0, 0, 0, 0, -8], // `x` is unlikely but its row still exists
      [0, 0, 0, 0, 0, 0, 0, 0],
      [0, 0, 0, 0, 0, 0, 0, 0],
    ]
    let outcome = try NativeDSparkVerifier.sampled(
      draft: draft, draftProbabilities: Array(repeating: Array(repeating: 0.125, count: 8), count: draft.count),
      targetLogits: logits, sampling: sampling,
      random: NativeDSparkRandom(seed: 1693), position: 0, grammar: grammar)
    #expect(outcome.accepted == 1, "the `a` is accepted; the `x` ends the verified prefix")
    #expect(outcome.grammarStopped)
    #expect(outcome.emitted == [2, outcome.next])
    // Tokens 1 and 3 are both a closing quote, the only byte a matched key may continue with.
    #expect(outcome.next == 1 || outcome.next == 3)
  }

  @Test func sampledVerificationFollowsTheTargetDistribution() throws {
    // One draft token drawn from q; the emitted token must follow the target p, not q.
    let target: [Float] = [log(0.1), log(0.2), log(0.3), log(0.4)]
    let draftProbability = [0.4, 0.3, 0.2, 0.1]
    var counts = [Int](repeating: 0, count: 4)
    let draws = 40_000
    for seed in 0 ..< draws {
      // The draft really is drawn from q, as the acceptance rule assumes.
      let random = NativeDSparkRandom(seed: UInt64(seed))
      let draft = random.sample(draftProbability, position: 0, draw: 2)
      let outcome = try NativeDSparkVerifier.sampled(
        draft: [draft], draftProbabilities: [draftProbability], targetLogits: [target, target],
        sampling: NativeDSparkSampling(temperature: 1), random: random, position: 0)
      counts[outcome.emitted[0]] += 1
    }
    let expected = [0.1, 0.2, 0.3, 0.4]
    for (index, share) in expected.enumerated() {
      let observed = Double(counts[index]) / Double(draws)
      #expect(abs(observed - share) < 0.01, "token \(index): observed \(observed), expected \(share)")
    }
  }

  @Test func theGrammarMasksTheEmittedDistribution() throws {
    // A grammar that allows only tokens 2 and 3 renormalises the target over them.
    final class OnlyTwoAndThree: NativeDSparkGrammar {
      private var allowed = true
      func allows(_ token: Int) -> Bool { allowed && (token == 2 || token == 3) }
      func advance(_ token: Int) { allowed = true }
      func rollback(_ count: Int) { allowed = true }
    }
    let grammar = OnlyTwoAndThree()
    let target: [Float] = [log(0.1), log(0.2), log(0.3), log(0.4)]
    var counts = [Int](repeating: 0, count: 4)
    let draws = 20_000
    // The draft distribution is masked by the grammar too (as `draftSampled` does), so the
    // acceptance ratio is over the same restricted support as the target.
    let draftProbability = NativeDSparkVerifier.masked([0.4, 0.3, 0.2, 0.1], grammar)
    for seed in 0 ..< draws {
      let random = NativeDSparkRandom(seed: UInt64(seed))
      let draft = random.sample(draftProbability, position: 0, draw: 2)
      let outcome = try NativeDSparkVerifier.sampled(
        draft: [draft], draftProbabilities: [draftProbability], targetLogits: [target, target],
        sampling: NativeDSparkSampling(temperature: 1), random: random,
        position: 0, grammar: grammar)
      counts[outcome.emitted[0]] += 1
    }
    #expect(counts[0] == 0 && counts[1] == 0)
    // 0.3 / 0.7 and 0.4 / 0.7.
    #expect(abs(Double(counts[2]) / Double(draws) - 3.0 / 7.0) < 0.02)
    #expect(abs(Double(counts[3]) / Double(draws) - 4.0 / 7.0) < 0.02)
  }

  @Test func aGuidedRequestIsAdmittedAndASeededGuidedRequestIsRefused() {
    #expect(NativeDSparkGeneration.refusal(.test(text: "hi", format: .jsonObject)) == nil)
    var seeded = LocalInferenceRequest.test(text: "hi", format: .jsonObject)
    seeded.sampling.seed = 7
    #expect(NativeDSparkGeneration.refusal(seeded)?.contains("seeded") == true)
    #expect(NativeDSparkGeneration.refusal(.test(text: "hi", format: nil)) == nil)
  }
}

extension LocalInferenceRequest {
  fileprivate static func test(text: String, format: LocalResponseFormat?) -> LocalInferenceRequest {
    var request = LocalInferenceRequest(
      messages: [LocalChatMessage(role: .user, content: text)], tools: [], toolChoice: .none, parallelTools: false)
    request.responseFormat = format
    return request
  }
}
