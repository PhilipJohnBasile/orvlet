// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import MLXLLM
import MLXLMCommon
import MLXNN
import Testing
@testable import OrvletEngine

/// Expert-combine precision parity (specs/orvlet-engine-flint-combine-precision-row-2130.md). Rapid-MLX traced its
/// Flint divergence from an independent reference to whether the normalized routing weights are rounded to bfloat16
/// before the weighted sum. The Engine follows rec (rounded); this measures both choices against rec's tokens.
@Suite(.serialized) struct NativeFlintCombinePrecisionRow2130Tests {
  init() { MetalLibraryAnchor.register }

  @Test func theTwoCombinesDifferByTheRoundingOfTheWeightsOnly() throws {
    let config = try NativeFlintConfiguration(data: NativeFlintArchitectureRow2036Tests.data(["hidden_size": 8, "num_experts": 4,
      "num_experts_per_tok": 3, "moe_intermediate_size": 8, "shared_expert_intermediate_size": 8, "num_attention_heads": 1,
      "num_key_value_heads": 1, "head_dim": 64]))
    MLXRandom.seed(11)
    let block = NativeFlintSparse(config)
    var randomized: [String: MLXArray] = [:]
    for (key, value) in block.parameters().flattened() {
      randomized[key] = MLXRandom.normal(value.shape) * (key.hasSuffix("gate.weight") ? 1.5 : 0.5)
    }
    try block.update(parameters: ModuleParameters.unflattened(randomized.mapValues { $0.asType(.bfloat16) }), verify: [])
    let input = (MLXRandom.normal([1, 16, 8]) * 2).asType(.bfloat16)
    block.combineInFloat32 = false
    let rounded = block(input).asType(.float32)
    block.combineInFloat32 = true
    let exact = block(input).asType(.float32)
    let difference = abs(rounded - exact).max().item(Float.self)
    #expect(difference > 0, "the rounding must change something")
    #expect(difference < 0.1 * abs(exact).max().item(Float.self), "and only at rounding scale: \(difference)")
  }

  @Test(.enabled(if: NativeFlintLongContextRow2037Tests.folder != nil), .flintCheckpoint)
  func recsRoundedCombineAgreesWithRecAtLeastAsWellAsFloat32() async throws {
    let directory = URL(fileURLWithPath: try #require(NativeFlintLongContextRow2037Tests.folder))
    let fixture = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent()
      .appendingPathComponent("fixtures/flint-greedy-reference.row2036.json")
    let root = try #require(try JSONSerialization.jsonObject(with: Data(contentsOf: fixture)) as? [String: Any])
    let cases = try #require(root["cases"] as? [[String: Any]])
    await NativeQwenArchitectureRegistration.register()
    let container = try await LLMModelFactory.shared.loadContainer(from: directory, using: NativeMLXTokenizerLoader())
    var scores: [Bool: Int] = [:]
    var total = 0
    for float32 in [false, true] {
      for item in cases {
        let ids = try #require(item["inputIds"] as? [Int])
        let expected = try #require(item["greedy"] as? [Int])
        let matches: Int = try await container.perform { context in
          let model = try #require(context.model as? NativeFlintModel)
          model.quantizesFullAttentionKV = false
          model.setExpertCombineInFloat32(float32)
          let cache = try model.newCache(parameters: nil)
          var logits = model(LMInput.Text(tokens: MLXArray(ids.map(Int32.init))[.newAxis, .ellipsis]), cache: cache, state: nil).logits
          var count = 0
          for token in expected {
            if argMax(logits[0, -1], axis: -1).item(Int.self) == token { count += 1 }
            logits = model(LMInput.Text(tokens: MLXArray([Int32(token)])[.newAxis, .ellipsis]), cache: cache, state: nil).logits
          }
          model.setExpertCombineInFloat32(false)
          return count
        }
        scores[float32, default: 0] += matches
        if !float32 { total += expected.count }
      }
    }
    print("FLINT_COMBINE rounded=\(scores[false] ?? 0)/\(total) float32=\(scores[true] ?? 0)/\(total)")
    #expect(Double(scores[false] ?? 0) >= 0.94 * Double(total))
    #expect(Double(scores[true] ?? 0) >= 0.9 * Double(total), "the float32 combine stays a usable variant")
    #expect((scores[false] ?? 0) >= (scores[true] ?? 0) - 3, "rec's rounded combine must not agree with rec materially worse")
  }
}
