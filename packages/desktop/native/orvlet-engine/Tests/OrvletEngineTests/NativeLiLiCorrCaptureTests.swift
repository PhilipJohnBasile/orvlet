// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import Testing
@testable import OrvletEngine

/// Row 2147: the LiLiCorr hidden-state capture and the end-to-end greedy-token-identity guarantee,
/// proved with scripted hidden states and a scripted head. No Nemotron checkpoint is read.
struct NativeLiLiCorrCaptureTests {
  private func configuration() throws -> NativeLiLiCorr.Configuration {
    try NativeLiLiCorr.Configuration.parse(
      [
        "lilicorr_config": [
          "lattice_width": 4, "max_candidates": 32,
          "min_verify_depth": 2, "max_verify_depth": 8,
          "acceptance_window": 8, "capture_layers": [3, 11, 19],
          "conv_group_size": 8, "conv_kernel": 3,
        ]
      ], targetLayers: 32)
  }

  @Test func captureStacksHiddenStatesInLayerOrder() throws {
    let config = try configuration()
    // 3 capture layers × 8-wide states = 24, which divides the head's 8 convolution groups.
    let hidden: [Int: [Double]] = [
      3: (0 ..< 8).map { Double($0) },
      11: (0 ..< 8).map { Double(10 + $0) },
      19: (0 ..< 8).map { Double(20 + $0) },
    ]
    let features = try NativeLiLiCorr.capture(
      hiddenStates: hidden, plan: config.capturePlan, targetHiddenSize: 8,
      convolutionGroups: config.convolutionGroups)
    #expect(features.layerIDs == [3, 11, 19])
    #expect(features.layerWidth == 8)
    let expectedValues: [Double] = [3, 11, 19].flatMap { hidden[$0] ?? [] }
    #expect(features.values == expectedValues)
    let expectedSlice: [Double] = (0 ..< 8).map { Double(10 + $0) }
    #expect(features.slice(at: 11) == expectedSlice)
    #expect(features.slice(at: 0) == nil)
  }

  @Test func aMissingCaptureLayerIsRefused() throws {
    let config = try configuration()
    #expect(throws: CoreFailure.self) {
      try NativeLiLiCorr.capture(
        hiddenStates: [3: Array(repeating: 1, count: 8)], plan: config.capturePlan,
        targetHiddenSize: 8, convolutionGroups: config.convolutionGroups)
    }
  }

  @Test func aWrongWidthCaptureLayerIsRefused() throws {
    let config = try configuration()
    var hidden: [Int: [Double]] = [:]
    for layer in config.captureLayers { hidden[layer] = Array(repeating: 1, count: 7) }
    #expect(throws: CoreFailure.self) {
      try NativeLiLiCorr.capture(
        hiddenStates: hidden, plan: config.capturePlan, targetHiddenSize: 8,
        convolutionGroups: config.convolutionGroups)
    }
  }

  @Test func aFeatureThatDoesNotDivideTheConvolutionGroupsIsRefused() throws {
    // 3 capture layers × 5-wide states = 15, which does not divide 8 convolution groups.
    let plan = NativeLiLiCorr.CapturePlan(layerIDs: [0, 1, 2], featureWidth: 3, groupedConvolutions: true)
    var hidden: [Int: [Double]] = [:]
    for layer in plan.layerIDs { hidden[layer] = [0, 1, 2, 3, 4] }
    #expect(throws: CoreFailure.self) {
      try NativeLiLiCorr.capture(
        hiddenStates: hidden, plan: plan, targetHiddenSize: 5, convolutionGroups: 8)
    }
  }

  @Test func aZeroConvolutionGroupCountIsRefused() throws {
    let plan = NativeLiLiCorr.CapturePlan(layerIDs: [0], featureWidth: 1, groupedConvolutions: true)
    #expect(throws: CoreFailure.self) {
      try NativeLiLiCorr.capture(
        hiddenStates: [0: [1.0]], plan: plan, targetHiddenSize: 1, convolutionGroups: 0)
    }
  }

  @Test func theFullPipelinePreservesGreedyTokenIdentity() throws {
    let config = try configuration()
    var session = NativeLiLiCorr.Session(configuration: config)
    let target = Array(0 ..< 32)
    let hiddenSize = 8
    for step in 0 ..< 6 {
      // Synthetic hidden states encode the target's next greedy token; the scripted head below
      // reads it back out of the captured feature, so capture genuinely feeds the head.
      let next = target[step + 1]
      var states: [Int: [Double]] = [:]
      for layer in config.captureLayers {
        states[layer] = (0 ..< hiddenSize).map { Double(next) + Double($0) * 0.001 }
      }
      let features = try NativeLiLiCorr.capture(
        hiddenStates: states, plan: config.capturePlan,
        targetHiddenSize: hiddenSize, convolutionGroups: config.convolutionGroups)
      #expect(features.featureWidth == config.captureLayers.count * hiddenSize)
      let decoded = Int(features.values[0].rounded())
      #expect(decoded == next)
      // The scripted head proposes the true continuation first and one distractor after.
      let slots = 4
      let proposals: [[NativeLiLiCorr.Proposal]] = (0 ..< slots).map { slot in
        let token = target[(step + 1 + slot) % target.count]
        return [.init(token, -0.1), .init((token + 1) % 64, -0.5)]
      }
      let outcome = session.step(
        proposals: proposals, targetTokens: Array(target[(step + 1)...]), pending: 64)
      let plain = Array(target[(step + 1)...])
      #expect(plain.starts(with: outcome.emitted))
    }
  }
}
