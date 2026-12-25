// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import Testing
@testable import OrvletEngine

/// Row 2768: the pure parts of learned per-layer precision (groups, monotone curves, allocation, recipe).
struct LearnedPrecisionRow2768Tests {
  private func curve(_ group: String, weights: Int, _ kl: [Int: Double]) -> EngineLearnedPrecision.Curve {
    .init(group: group, weights: weights, kl: EngineLearnedPrecision.monotone(kl))
  }

  @Test func groupsFollowLayerAndBlock() {
    #expect(EngineLearnedPrecision.groupID("language_model.model.layers.12.mlp.gate_proj") == "layers.12.mlp")
    #expect(EngineLearnedPrecision.groupID("model.layers.3.self_attn.q_proj") == "layers.3.self_attn")
    #expect(EngineLearnedPrecision.groupID("lm_head") == nil)
    #expect(EngineLearnedPrecision.groupID("model.embed_tokens") == nil)
  }

  @Test func curvesNeverRiseWithWidth() {
    let fixed = EngineLearnedPrecision.monotone([3: 0.4, 4: 0.5, 6: 0.1, 8: 0.2])
    #expect(fixed == [3: 0.4, 4: 0.4, 6: 0.1, 8: 0.1])
  }

  @Test func theSensitiveGroupGetsTheWiderWidth() throws {
    // `sensitive` loses a lot at 4 bits; `tolerant` barely changes. Same size. The budget affords one upgrade.
    let curves = [
      curve("layers.0.mlp", weights: 1_000_000, [4: 0.50, 6: 0.01]),
      curve("layers.1.mlp", weights: 1_000_000, [4: 0.02, 6: 0.01]),
    ]
    let budget = (EngineLearnedPrecision.bytes(weights: 1_000_000, bits: 4) + EngineLearnedPrecision.bytes(weights: 1_000_000, bits: 6)) * 8 / 2_000_000
    let plan = try EngineLearnedPrecision.allocate(curves: curves, candidates: [4, 6], budgetBits: budget + 0.001)
    #expect(plan.bitsByGroup == ["layers.0.mlp": 6, "layers.1.mlp": 4])
    #expect(plan.averageBits <= budget + 0.001)
    #expect(abs(plan.predictedKL - 0.03) < 1e-9)
  }

  @Test func theBudgetIsNeverExceededAndAMoreGenerousBudgetNeverHurts() throws {
    var curves: [EngineLearnedPrecision.Curve] = []
    for index in 0..<12 {
      let scale: Double = 1.0 / Double(index + 1)
      let measured: [Int: Double] = [3: 0.9 * scale, 4: 0.3 * scale, 6: 0.05 * scale, 8: 0.01]
      curves.append(curve("layers.\(index).mlp", weights: 500_000 + index * 10_000, measured))
    }
    var previous = Double.infinity
    for budget in [4.0, 4.6, 5.5, 6.5, 8.5] {
      let plan = try EngineLearnedPrecision.allocate(curves: curves, candidates: [3, 4, 6, 8], budgetBits: budget, fixedWeights: 200_000)
      #expect(plan.averageBits <= budget + 1e-9)
      #expect(plan.predictedKL <= previous + 1e-12)
      previous = plan.predictedKL
    }
  }

  @Test func aFloorOverTheBudgetIsRefused() {
    let curves = [curve("layers.0.mlp", weights: 1_000, [4: 0.1, 6: 0.01])]
    #expect(throws: CoreFailure.self) { try EngineLearnedPrecision.allocate(curves: curves, candidates: [4, 6], budgetBits: 3.0) }
  }

  @Test func theRecipeCarriesOneRulePerGroupAndEightBitEnds() throws {
    let plan = EngineLearnedPrecision.Plan(bitsByGroup: ["layers.0.mlp": 6, "layers.1.mlp": 4], averageBits: 5, predictedKL: 0, bytes: 0)
    let document = EngineLearnedPrecision.recipe(plan: plan, narrowest: 4)
    let rules = try #require(document["rules"] as? [[String: Any]])
    #expect(rules.compactMap { $0["pattern"] as? String } == ["*visual*", "*lm_head", "*embed_tokens", "*layers.0.mlp.*", "*layers.1.mlp.*"])
    #expect(rules.first?["keep"] as? Bool == true)
    #expect(rules.dropFirst().map { $0["bits"] as? Int } == [8, 8, 6, 4])
    #expect((document["default"] as? [String: Any])?["bits"] as? Int == 4)
  }
}
