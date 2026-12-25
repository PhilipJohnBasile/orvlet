// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Pure-CPU Swift unit tests (zero Metal/GPU execution) for rows
// 3382/3393 speculative verification, CoPyro suffix drafting, and
// the SpecArbitrator, mirroring the shared TypeScript reference in
// `packages/shared/src/wave-a3/spec-arbitrator-copyro-and-qwg.ts`.

import Foundation
import Testing
@testable import OrvletEngine

@Suite(.serialized)
struct SpecArbitratorRow3382Tests {

  @Test func greedyVerifyAcceptsArgmaxAndEmitsBonus() throws {
    let draft = [Proposal3382(token: 1, distribution: nil), Proposal3382(token: 2, distribution: nil)]
    let target: [[Double]] = [[0.1, 0.8, 0.1], [0.2, 0.2, 0.6], [0.7, 0.2, 0.1]]
    let result = try verifyBatch3382(draft: draft, target: target, greedy: true) { 0.5 }
    #expect(result.tokens == [1, 2, 0])
    #expect(result.accepted == 2 && result.bonus)
  }

  @Test func greedyVerifyRejectsNonArgmaxWithBestResidual() throws {
    let draft = [Proposal3382(token: 0, distribution: nil)]
    let target: [[Double]] = [[0.1, 0.8, 0.1], [0.7, 0.2, 0.1]]
    let result = try verifyBatch3382(draft: draft, target: target, greedy: true) { 0.5 }
    #expect(result.tokens == [1])
    #expect(result.accepted == 0 && !result.bonus && result.examined == 1)
  }

  @Test func sampledVerifyRejectsImpossibleProposalAndUnnormalizedRows() throws {
    #expect(throws: CoreFailure.self) {
      _ = try verifyBatch3382(
        draft: [Proposal3382(token: 0, distribution: [0.0, 1.0])],
        target: [[0.5, 0.5], [0.5, 0.5]], greedy: false) { 0.5 }
    }
    #expect(throws: CoreFailure.self) {
      _ = try verifyBatch3382(
        draft: [Proposal3382(token: 0, distribution: nil)],
        target: [[0.5, 0.4], [0.5, 0.5]], greedy: true) { 0.5 }
    }
    #expect(throws: CoreFailure.self) {
      _ = try verifyBatch3382(
        draft: [Proposal3382(token: 0, distribution: nil)],
        target: [[0.5, 0.5]], greedy: true) { 0.5 }
    }
  }

  @Test func copySuffixFindsExactEarlierSpan() throws {
    let history = [1, 2, 3, 4, 9, 9, 9, 9, 9, 9, 9, 9, 9, 9, 9, 9, 9, 9, 9, 1, 2, 3, 4]
    let proposals = try copySuffix3382(history: history, ngram: 4, limit: 15)
    #expect(proposals.map(\.token) == [9, 9, 9, 9, 9, 9, 9, 9, 9, 9, 9, 9, 9, 9, 9])
    #expect(try copySuffix3382(history: [1, 2, 3], ngram: 4).isEmpty)
    #expect(throws: CoreFailure.self) { _ = try copySuffix3382(history: history, ngram: 4, limit: 14) }
  }

  @Test func arbitratorPrefersGrammarAndAdvancesCursor() throws {
    let arbitrator = SpecArbitrator3382(seed: [7, 0])
    let grammar = (0..<3).map { Proposal3382(token: $0, distribution: nil) }
    let mtp = (0..<3).map { Proposal3382(token: $0, distribution: [0.34, 0.33, 0.33]) }
    let result = try arbitrator.step(
      cursor: 0,
      candidates: [.grammar: grammar, .MTP: mtp],
      targetRows: { _ in [[0.8, 0.1, 0.1], [0.1, 0.8, 0.1], [0.1, 0.1, 0.8], [0.7, 0.2, 0.1]] },
      greedy: true)
    #expect(result.source == "grammar")
    #expect(result.tokens == [0, 1, 2, 0])
    #expect(result.cursor == 4)
    #expect(arbitrator.telemetry()["grammar"]?.accepted == 3)
    #expect(throws: CoreFailure.self) {
      _ = try arbitrator.step(
        cursor: 0,
        candidates: [.grammar: grammar],
        targetRows: { _ in [[0.8, 0.1, 0.1], [0.1, 0.8, 0.1], [0.1, 0.1, 0.8], [0.7, 0.2, 0.1]] },
        greedy: true)
    }
  }
}
