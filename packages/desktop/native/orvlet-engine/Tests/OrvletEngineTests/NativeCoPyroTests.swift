// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import MLXLMCommon
import Testing
@testable import OrvletEngine

@Suite(.serialized) struct NativeCoPyroTests {
  @Test func ranksTheLongestSuffixBeforeTheMostRecentShorterMatch() {
    // Shared rename context [func, oldName, (, arg] followed by the prior edit.
    let prompt = [1, 2, 3, 4, 10, 11, 30, 2, 3, 4, 99, 12, 1, 2, 3]
    var matcher = NativeCoPyroSuffixMatcher(prompt: prompt)
    #expect(matcher.proposed(after: 4, limit: 2) == [10, 11])
    #expect(matcher.proposed(after: 90, limit: 3).isEmpty)
    matcher.append(contentsOf: [4, 10, 11, 5, 7, 6, 2, 3])
    #expect(matcher.proposed(after: 4, limit: 2) == [10, 11])
    matcher.append(contentsOf: [9, 9, 31, 4, 40, 8, 31])
    #expect(matcher.proposed(after: 4, limit: 1) == [40])
    #expect(NativeCoPyroSuffixMatcher.block(anchor: 90, proposals: [], size: 4, mask: 63) == [90, 63, 63, 63])
    #expect(NativeCoPyroSuffixMatcher.block(anchor: 4, proposals: [10, 11], size: 4, mask: 63) == [4, 10, 11, 63])
  }

  @Test func indexedLookupOn16KTokensStaysBelowHalfAMillisecond() {
    let history = [11, 12, 13, 14, 29, 30] + Array(100..<16_475) + [11, 12, 13]
    #expect(history.count == 16_384)
    let matcher = NativeCoPyroSuffixMatcher(prompt: history)
    var timings: [Duration] = []
    var checksum = 0
    for _ in 0..<1000 {
      let start = ContinuousClock.now
      let proposals = matcher.proposed(after: 14, limit: 2)
      timings.append(start.duration(to: .now))
      checksum += proposals.reduce(0, +)
    }
    #expect(checksum == 59000)
    let p95 = timings.sorted()[949]
    #expect(p95 < .microseconds(500))
    print("CoPyro 16K indexed lookup p95: \(p95)")
  }

  @Test func injectedDraftInputsStayBehindTheUnchangedGreedyVerifier() throws {
    MetalLibraryAnchor.register
    let model = try NativeDFlashTests.targetModel()
    // Ensure a two-gram match for every possible first anchor in this vocabulary.
    let prompt = (0..<64).flatMap { [62, $0, 7, 8] } + [62]
    let maximum = 32
    let expected = try NativeDFlashTests.plainGreedy(model, prompt: prompt, count: maximum)
    let config = try NativeDFlashDraftConfiguration.parse(NativeDFlashTests.draftConfig(),
      target: NativeDFlashTests.targetShape)
    let weights = try NativeDFlashDraftWeights(arrays: NativeDFlashTests.randomWeights(config, seed: 11),
      configuration: config)
    let drafter = NativeDFlashDraftRuntime(weights: weights)
    drafter.configureCopyProposals(prompt: prompt, enabled: true)
    let target = try NativeDFlashMLXTarget(model: model, cache: try model.newCache(parameters: nil),
      layerIDs: config.targetLayerIDs)
    var iterator = try NativeDFlashIterator(prompt: prompt, target: target, drafter: drafter,
      temperature: 0, seed: 1, maxTokens: maximum)
    var emitted: [Int] = []
    while let token = iterator.next() { emitted.append(token) }
    #expect(emitted == expected)
    #expect(iterator.targetOffset == iterator.draftContextLength)
    #expect((iterator.speculativeDecodingTelemetry?.rejectedDraftTokenCount ?? 0) > 0)
    let telemetry = try #require(drafter.copyStatistics)
    #expect(telemetry.copyProposalHits > 0 && telemetry.copyProposedTokens > 0)
    #expect(telemetry.copyProposalLookupMs > 0)
  }
}
