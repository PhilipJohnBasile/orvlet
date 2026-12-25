// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import XCTest
@testable import OrvletEngine

final class Flux2KleinArchitectureRow1414Tests: XCTestCase {
  func testAcceptsKnown4BAnd9BTransformerEncoderPairs() throws {
    let klein4B = try Flux2KleinArchitectureRow1414(
      transformer: transformer(heads: 24, context: 7_680, layers: 5, singles: 20),
      textEncoder: encoder(hidden: 2_560, intermediate: 9_728),
      isDistilled: true)
    XCTAssertEqual(klein4B.capacity, .klein4B)
    XCTAssertTrue(klein4B.isDistilled)

    let klein9B = try Flux2KleinArchitectureRow1414(
      transformer: transformer(heads: 32, context: 12_288, layers: 8, singles: 24),
      textEncoder: encoder(hidden: 4_096, intermediate: 12_288, tied: false),
      isDistilled: false)
    XCTAssertEqual(klein9B.capacity, .klein9B)
    XCTAssertFalse(klein9B.isDistilled)
  }

  func testRefusesArchitectureSubstitutionAndMismatchedPairing() {
    var qwen = encoder(hidden: 2_560, intermediate: 9_728)
    qwen["architectures"] = ["Qwen2ForCausalLM"]
    XCTAssertThrowsError(try Flux2KleinArchitectureRow1414(
      transformer: transformer(heads: 24, context: 7_680, layers: 5, singles: 20),
      textEncoder: qwen,
      isDistilled: true))

    XCTAssertThrowsError(try Flux2KleinArchitectureRow1414(
      transformer: transformer(heads: 32, context: 12_288, layers: 8, singles: 24),
      textEncoder: encoder(hidden: 2_560, intermediate: 9_728),
      isDistilled: true))
  }

  func testRefusesUnsupportedTransformerLayout() {
    var config = transformer(heads: 24, context: 7_680, layers: 5, singles: 20)
    config["axes_dims_rope"] = [16, 48, 32, 32]
    XCTAssertThrowsError(try Flux2KleinArchitectureRow1414(
      transformer: config,
      textEncoder: encoder(hidden: 2_560, intermediate: 9_728),
      isDistilled: true))
  }

  private func transformer(heads: Int, context: Int, layers: Int, singles: Int) -> [String: Any] {
    [
      "_class_name": "Flux2Transformer2DModel",
      "in_channels": 128,
      "out_channels": NSNull(),
      "num_layers": layers,
      "num_single_layers": singles,
      "attention_head_dim": 128,
      "num_attention_heads": heads,
      "joint_attention_dim": context,
      "axes_dims_rope": [32, 32, 32, 32],
      "guidance_embeds": false,
      "mlp_ratio": 3.0,
      "timestep_guidance_channels": 256,
      "eps": 1e-6,
      "patch_size": 1,
      "rope_theta": 2_000,
    ]
  }

  private func encoder(hidden: Int, intermediate: Int, tied: Bool = true) -> [String: Any] {
    [
      "architectures": ["Qwen3ForCausalLM"],
      "model_type": "qwen3",
      "hidden_size": hidden,
      "num_hidden_layers": 36,
      "intermediate_size": intermediate,
      "num_attention_heads": 32,
      "num_key_value_heads": 8,
      "head_dim": 128,
      "vocab_size": 151_936,
      "attention_bias": false,
      "hidden_act": "silu",
      "rms_norm_eps": 1e-6,
      "rope_theta": 1_000_000.0,
      "max_position_embeddings": 40_960,
      "tie_word_embeddings": tied,
      "use_sliding_window": false,
      "rope_scaling": NSNull(),
    ]
  }
}
