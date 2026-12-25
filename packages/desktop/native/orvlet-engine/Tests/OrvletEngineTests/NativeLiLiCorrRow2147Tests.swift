// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import Testing
@testable import OrvletEngine

/// Row 2147: the LiLiCorr capture plan, candidate lattice and dynamic verify depth, proved with a
/// scripted head and target. No Nemotron checkpoint is read.
struct NativeLiLiCorrRow2147Tests {
  private func object(_ overrides: [String: Any] = [:]) -> [String: Any] {
    var config: [String: Any] = [
      "lilicorr_config": [
        "lattice_width": 4, "max_candidates": 32,
        "min_verify_depth": 2, "max_verify_depth": 8,
        "acceptance_window": 8, "capture_layers": [3, 11, 19],
        "conv_group_size": 8, "conv_kernel": 3,
      ]
    ]
    for (key, value) in overrides { config[key] = value }
    return config
  }

  private func configuration() throws -> NativeLiLiCorr.Configuration {
    try NativeLiLiCorr.Configuration.parse(object(), targetLayers: 32)
  }

  @Test func theSyntheticDrafterConfigIsAdmitted() throws {
    let config = try configuration()
    #expect(config.latticeWidth == 4)
    #expect(config.maximumCandidates == 32)
    #expect(config.captureLayers == [3, 11, 19])
    #expect(config.capturePlan.layerIDs == [3, 11, 19])
    #expect(config.capturePlan.groupedConvolutions)
  }

  @Test func aMissingSectionIsRefused() {
    #expect(throws: CoreFailure.self) {
      try NativeLiLiCorr.Configuration.parse(["model_type": "nemotron_h_omni"], targetLayers: 32)
    }
  }

  @Test func aVerifyRangeThatInvertsIsRefused() {
    #expect(throws: CoreFailure.self) {
      try NativeLiLiCorr.Configuration.parse(object([
        "lilicorr_config": [
          "lattice_width": 4, "max_candidates": 32,
          "min_verify_depth": 9, "max_verify_depth": 4,
          "acceptance_window": 8, "capture_layers": [3],
          "conv_group_size": 8, "conv_kernel": 3,
        ]
      ]), targetLayers: 32)
    }
  }

  @Test func captureLayersBeyondTheTargetAreRefused() {
    #expect(throws: CoreFailure.self) {
      try NativeLiLiCorr.Configuration.parse(object([
        "lilicorr_config": [
          "lattice_width": 4, "max_candidates": 32,
          "min_verify_depth": 2, "max_verify_depth": 8,
          "acceptance_window": 8, "capture_layers": [3, 40],
          "conv_group_size": 8, "conv_kernel": 3,
        ]
      ]), targetLayers: 32)
    }
  }

  @Test func captureLayersMustBeSortedAndUnique() {
    #expect(throws: CoreFailure.self) {
      try NativeLiLiCorr.Configuration.parse(object([
        "lilicorr_config": [
          "lattice_width": 4, "max_candidates": 32,
          "min_verify_depth": 2, "max_verify_depth": 8,
          "acceptance_window": 8, "capture_layers": [11, 3],
          "conv_group_size": 8, "conv_kernel": 3,
        ]
      ]), targetLayers: 32)
    }
  }

  @Test func theLatticeOrdersChainsByScoreThenTokens() {
    let chains = NativeLiLiCorr.lattice(
      [
        [.init(5, -0.1), .init(6, -2.0)],
        [.init(7, -0.2), .init(8, -3.0)],
      ], maximumCandidates: 8)
    #expect(chains.count == 4)
    #expect(chains[0].tokens == [5, 7])
    #expect(chains[0].score == -0.30000000000000004)
    #expect(chains[1].tokens == [6, 7])
    #expect(chains.map(\.tokens).contains([6, 7]))
  }

  @Test func theLatticeIsCappedAndAnEmptyHeadDraftsNothing() {
    let proposals: [[NativeLiLiCorr.Proposal]] = [
      [.init(1, -0.1), .init(2, -0.2), .init(3, -0.3)],
      [.init(4, -0.1), .init(5, -0.2), .init(6, -0.3)],
      [.init(7, -0.1), .init(8, -0.2), .init(9, -0.3)],
    ]
    #expect(NativeLiLiCorr.lattice(proposals, maximumCandidates: 5).count == 5)
    #expect(NativeLiLiCorr.lattice([[], [.init(1, 0)]], maximumCandidates: 5).isEmpty)
  }

  @Test func theLongestMatchingChainWinsAndTheMismatchTokenIsEmitted() {
    let chains = [
      NativeLiLiCorr.Chain(tokens: [4, 5, 6], score: -0.1),
      NativeLiLiCorr.Chain(tokens: [4, 5, 9], score: -0.2),
      NativeLiLiCorr.Chain(tokens: [4, 7], score: -0.3),
    ]
    let outcome = NativeLiLiCorr.verify(chains: chains, targetTokens: [4, 5, 9, 12], depth: 3)
    #expect(outcome.accepted == 3)
    #expect(outcome.emitted == [4, 5, 9, 12])
  }

  @Test func verifyEmitsOnlyTheTargetsOwnTokens() {
    let target = [11, 12, 13, 14, 15]
    // A lattice that is wrong at the first slot must still emit the target's token.
    let chains = [NativeLiLiCorr.Chain(tokens: [99, 98], score: -0.1)]
    let outcome = NativeLiLiCorr.verify(chains: chains, targetTokens: target, depth: 1)
    #expect(outcome.accepted == 0)
    #expect(outcome.emitted == [11])
    #expect(target.starts(with: outcome.emitted))
  }

  @Test func verifyDepthIsMonotoneAndBounded() throws {
    let config = try configuration()
    let low = NativeLiLiCorr.verifyDepth(acceptance: 0, pending: 128, configuration: config)
    let middle = NativeLiLiCorr.verifyDepth(acceptance: 0.5, pending: 128, configuration: config)
    let high = NativeLiLiCorr.verifyDepth(acceptance: 1, pending: 128, configuration: config)
    #expect(low == config.minimumVerifyDepth)
    #expect(high == config.maximumVerifyDepth)
    #expect(low <= middle && middle <= high)
    #expect(NativeLiLiCorr.verifyDepth(acceptance: 1, pending: 3, configuration: config) == 3)
    #expect(NativeLiLiCorr.verifyDepth(acceptance: 1, pending: 0, configuration: config) == 0)
  }

  @Test func theAcceptanceWindowDecaysInsteadOfPinningTheDepth() throws {
    var window = NativeLiLiCorr.AcceptanceWindow(capacity: 4)
    for _ in 0 ..< 20 { window.record(accepted: 4, proposed: 4) }
    #expect(window.rate == 1)
    for _ in 0 ..< 20 { window.record(accepted: 0, proposed: 4) }
    #expect(window.rate == 0)
    #expect(window.proposed <= 4)
  }

  @Test func aSessionGrowsItsVerifyDepthAsTheTargetAccepts() throws {
    var session = NativeLiLiCorr.Session(configuration: try configuration())
    let target = (0 ..< 32).map { $0 }
    var first = 0, last = 0
    for step in 0 ..< 12 {
      let proposals: [[NativeLiLiCorr.Proposal]] = (0 ..< 8).map { slot in
        let token = target[(step + 1 + slot) % target.count]
        return [.init(token, -0.1), .init((token + 1) % 64, -0.2)]
      }
      let outcome = session.step(
        proposals: proposals, targetTokens: Array(target[(step + 1)...]), pending: 64)
      if step == 0 { first = outcome.depth }
      last = outcome.depth
      #expect(Array(target[(step + 1)...]).starts(with: outcome.emitted))
    }
    #expect(first <= last)
    #expect(session.window.rate > 0)
  }
}
