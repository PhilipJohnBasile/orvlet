// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import Testing
@testable import OrvletEngine

/// Row 2362: the top-p cutoff over a router's selected experts.
@Suite(.serialized)
struct NativeExpertTopPRow2362Tests {
  init() { MetalLibraryAnchor.register }

  @Test func parsesOnlyValuesBetweenZeroAndOne() {
    #expect(NativeExpertTopP.parse([:]) == nil)
    #expect(NativeExpertTopP.parse(["ORVLET_ENGINE_EXPERT_TOPP": "1"]) == nil)
    #expect(NativeExpertTopP.parse(["ORVLET_ENGINE_EXPERT_TOPP": "0"]) == nil)
    #expect(NativeExpertTopP.parse(["ORVLET_ENGINE_EXPERT_TOPP": "x"]) == nil)
    #expect(NativeExpertTopP.parse(["ORVLET_ENGINE_EXPERT_TOPP": "0.7"]) == .init(p: 0.7, minimumRoutes: 2))
    #expect(NativeExpertTopP.parse(["ORVLET_ENGINE_EXPERT_TOPP": "0.7", "ORVLET_ENGINE_EXPERT_TOPP_MIN": "3"])?.minimumRoutes == 3)
  }

  @Test func dropsTheWeakTailAndKeepsTheStrongest() {
    // Token 0: one dominant expert; token 1: flat weights. Indices are not sorted by weight.
    let indices = MLXArray([Int32(7), 3, 5, 9, 1, 2, 4, 6]).reshaped(2, 4)
    let scores = MLXArray([Float(0.05), 0.80, 0.10, 0.05, 0.25, 0.25, 0.25, 0.25]).reshaped(2, 4)
    let (newIndices, newScores) = NativeExpertTopP.apply(
      indices: indices, scores: scores, cutoff: .init(p: 0.7, minimumRoutes: 2))
    let idx = newIndices.asArray(Int32.self)
    let sc = newScores.asArray(Float.self)
    // Token 0 keeps experts 3 (0.80) and 5 (0.10): the second is kept only by the minimum of two routes.
    #expect(Set(idx[0..<4]) == [3, 5])
    #expect(abs(sc[0] - 0) < 1e-6 && abs(sc[3] - 0) < 1e-6, "dropped weights are zero")
    #expect(abs(sc[1] - 0.8 * (1.0 / 0.9)) < 1e-5 && abs(sc[2] - 0.1 * (1.0 / 0.9)) < 1e-5, "kept weights are rescaled to the original sum")
    #expect(abs(sc[0..<4].reduce(0, +) - 1.0) < 1e-5)
    // Token 1 is flat: the weight before the fourth expert is 0.75 >= 0.7, so three are kept and one dropped.
    let flat = sc[4..<8]
    #expect(flat.filter { $0 == 0 }.count == 1)
    #expect(abs(flat.reduce(0, +) - 1.0) < 1e-5)
  }

  @Test func neverFetchesAnExpertTheTokenDidNotSelect() {
    let indices = MLXArray([Int32(11), 12, 13, 14, 15, 16]).reshaped(1, 6)
    let scores = MLXArray([Float(0.4), 0.3, 0.1, 0.1, 0.05, 0.05]).reshaped(1, 6)
    let (newIndices, _) = NativeExpertTopP.apply(indices: indices, scores: scores, cutoff: .init(p: 0.5, minimumRoutes: 1))
    #expect(Set(newIndices.asArray(Int32.self)).isSubset(of: [11, 12, 13, 14, 15, 16]))
    #expect(Set(newIndices.asArray(Int32.self)).count < 6)
  }
}
