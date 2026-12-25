// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import Testing
@testable import OrvletEngine

struct QuantizationPerplexityV153Row1097Tests {
  @Test func uniformLogitsProduceExpectedPerplexity() throws {
    var score = QuantizationPerplexityAccumulator()
    try score.score(logits: [0, 0], targetToken: 0)
    let measured = try score.measurement(corpusRevision: "fixture-v1")
    #expect(measured.scoredTokens == 1)
    #expect(abs(measured.meanNegativeLogLikelihood - log(2)) < 1e-12)
    #expect(abs(measured.perplexity - 2) < 1e-12)
  }

  @Test func largeLogitsUseStableLogSumExp() throws {
    var score = QuantizationPerplexityAccumulator()
    try score.score(logits: [1000, 999], targetToken: 0)
    let measured = try score.measurement(corpusRevision: "fixture-v1")
    #expect(abs(measured.meanNegativeLogLikelihood - log1p(exp(-1))) < 1e-5)
  }

  @Test func maskedNegativeInfinityDoesNotAffectNormalization() throws {
    var score = QuantizationPerplexityAccumulator()
    try score.score(logits: [0, -.infinity, 0], targetToken: 0)
    let measured = try score.measurement(corpusRevision: "fixture-v1")
    #expect(abs(measured.perplexity - 2) < 1e-12)
  }

  @Test func nextTokenAlignmentIncludesChunkBoundariesAndSkipsTheBeginningToken() {
    let tokens = [101, 7, 8, 9, 10]
    #expect(QuantizationPerplexityAccumulator.targetToken(tokens, position: 0) == nil)
    #expect(QuantizationPerplexityAccumulator.targetToken(tokens, position: 1) == 7)
    #expect(QuantizationPerplexityAccumulator.targetToken(tokens, position: 4) == 10)
    #expect(QuantizationPerplexityAccumulator.targetToken(tokens, position: 5) == nil)
  }

  @Test func refusesBadTargetsAndNonfiniteModelOutputs() {
    var score = QuantizationPerplexityAccumulator()
    #expect(throws: (any Error).self) { try score.score(logits: [], targetToken: 0) }
    #expect(throws: (any Error).self) { try score.score(logits: [0, 1], targetToken: 2) }
    #expect(throws: (any Error).self) { try score.score(logits: [.nan, 1], targetToken: 1) }
    #expect(throws: (any Error).self) { try score.score(logits: [0, -.infinity], targetToken: 1) }
    #expect(throws: (any Error).self) { try score.measurement(corpusRevision: "fixture-v1") }
  }
}
