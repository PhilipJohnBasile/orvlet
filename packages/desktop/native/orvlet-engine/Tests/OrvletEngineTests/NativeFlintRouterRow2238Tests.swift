// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import MLXLLM
import MLXLMCommon
import MLXNN
import Testing
@testable import OrvletEngine

/// Router top-6 tie-break parity with rec (specs/orvlet-engine-flint-router-row-2238.md). The tie-free selection and the
/// "same rule" structure run anywhere; the real-gate comparison is opt-in (`ORVLET_ENGINE_TEST_FLINT_FOLDER`).
@Suite(.serialized) struct NativeFlintRouterRow2238Tests {
  init() { MetalLibraryAnchor.register }

  @Test func routingPicksTheHighestBiasedScoresAndNormalizesTheirUnbiasedWeights() throws {
    let config = try NativeFlintConfiguration(data: NativeFlintArchitectureRow2036Tests.data(["hidden_size": 2, "num_experts": 5,
      "num_experts_per_tok": 2, "moe_intermediate_size": 1, "shared_expert_intermediate_size": 1, "num_attention_heads": 1,
      "num_key_value_heads": 1, "head_dim": 64]))
    let block = NativeFlintSparse(config)
    // Expert logits for x = [1, 0]: 0, 1, 2, 3, 4. A bias of -10 on expert 4 removes it from the choice only.
    try block.update(parameters: ModuleParameters.unflattened([
      "gate.weight": MLXArray([Float(0), 0, 1, 0, 2, 0, 3, 0, 4, 0]).reshaped(5, 2),
      "gate.expert_bias": MLXArray([Float(0), 0, 0, 0, -10]),
    ]), verify: [])
    let (indices, weights) = block.route(MLXArray([Float(1), 0]).reshaped(1, 1, 2))
    #expect(Set(indices.asArray(Int32.self)) == [2, 3])
    let sigmoid3 = 1 / (1 + Foundation.exp(-3.0)), sigmoid2 = 1 / (1 + Foundation.exp(-2.0))
    let total = sigmoid3 + sigmoid2
    let expected: [Int32: Float] = [3: Float(sigmoid3 / total), 2: Float(sigmoid2 / total)]
    for (index, weight) in zip(indices.asArray(Int32.self), weights.asArray(Float.self)) { #expect(abs(weight - expected[index]!) < 1e-5) }
  }

  @Test(.enabled(if: NativeFlintLongContextRow2037Tests.folder != nil), .flintCheckpoint)
  func theEngineSelectsRecsExpertsOnThousandTokensWithTies() async throws {
    let directory = URL(fileURLWithPath: try #require(NativeFlintLongContextRow2037Tests.folder))
    let fixture = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent()
      .appendingPathComponent("fixtures/flint-router-reference.row2238.json")
    let root = try #require(try JSONSerialization.jsonObject(with: Data(contentsOf: fixture)) as? [String: Any])
    let expected = try #require(root["selected"] as? [[Int]])
    let tokens = try #require(root["tokens"] as? Int), ties = try #require(root["tiesAtBoundary"] as? Int)
    #expect(tokens == 1000 && ties >= 20, "the reference must contain ties at the selection boundary")
    await NativeQwenArchitectureRegistration.register()
    let container = try await LLMModelFactory.shared.loadContainer(from: directory, using: NativeMLXTokenizerLoader())
    let produced: [[Int]] = try await container.perform { context in
      let model = try #require(context.model as? NativeFlintModel)
      var rows: [Float] = []
      rows.reserveCapacity(tokens * 2048)
      for t in 0..<tokens {
        for d in 0..<2048 {
          let level: Int = (t * 31 + d * 17 + (t / 7) * d) % 7
          rows.append(Float(level - 3) / 2)
        }
      }
      let input = MLXArray(rows).reshaped(1, tokens, 2048).asType(.bfloat16)
      let selected = try #require(model.routingIndices(layer: 2, input: input))
      let flat = selected.asArray(Int32.self)
      return (0..<tokens).map { Array(flat[($0 * 6)..<($0 * 6 + 6)]).map(Int.init).sorted() }
    }
    let different = (0..<tokens).filter { produced[$0] != expected[$0] }
    print("FLINT_ROUTER differing tokens \(different.count) of \(tokens), ties at boundary \(ties)")
    #expect(different.isEmpty, "tokens routed differently from rec: \(different.prefix(10))")
  }
}
