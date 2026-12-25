// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import Testing
@testable import OrvletEngine

/// GLM-5.3-Flash MTP head admission (specs/mtp-head-admission-rows-2010-2013.md): the head is one
/// extra decoder block at `layers.<num_hidden_layers>` with its own fusion norms and a
/// `shared_head.norm`, not a `mtp.*` namespace.
@Suite struct MTPHeadAdmissionRow2011Tests {
  static let hidden = 16

  static func config() -> [String: Any] {
    ["model_type": "glm5_next",
      "text_config": ["model_type": "glm5_next_text", "hidden_size": hidden, "vocab_size": 32,
        "num_hidden_layers": 2, "num_nextn_predict_layers": 1, "n_routed_experts": 2,
        "num_attention_heads": 2, "num_key_value_heads": 2, "head_dim": 8,
        "kv_lora_rank": 32, "qk_rope_head_dim": 0]]
  }

  static func head() -> [String: (String, [Int])] {
    let prefix = "model.language_model.layers.2."
    var tensors: [String: (String, [Int])] = [
      prefix + "enorm.weight": ("BF16", [hidden]),
      prefix + "hnorm.weight": ("BF16", [hidden]),
      prefix + "eh_proj.weight": ("BF16", [hidden, 2 * hidden]),
      prefix + "input_layernorm.weight": ("BF16", [hidden]),
      prefix + "post_attention_layernorm.weight": ("BF16", [hidden]),
      prefix + "self_attn.q_a_proj.weight": ("U32", [hidden, hidden / 8]),
      prefix + "self_attn.q_a_proj.scales": ("BF16", [hidden, hidden / 32]),
      prefix + "self_attn.q_a_proj.biases": ("BF16", [hidden, hidden / 32]),
      prefix + "self_attn.q_a_layernorm.weight": ("BF16", [hidden]),
      prefix + "self_attn.q_b_proj.weight": ("U32", [16, hidden / 8]),
      prefix + "self_attn.kv_a_proj_with_mqa.weight": ("U32", [hidden / 2, hidden / 8]),
      prefix + "self_attn.kv_a_layernorm.weight": ("BF16", [hidden / 2]),
      prefix + "self_attn.kv_b_proj.weight": ("U32", [16 * 2, hidden / 16]),
      prefix + "self_attn.o_proj.weight": ("U32", [hidden, 16 / 8]),
      prefix + "self_attn.indexer.wk.weight": ("BF16", [8, hidden]),
      prefix + "self_attn.indexer.wq_b.weight": ("BF16", [8, hidden]),
      prefix + "self_attn.indexer.weights_proj.weight": ("BF16", [1, hidden]),
      prefix + "self_attn.indexer.k_norm.weight": ("BF16", [8]),
      prefix + "self_attn.indexer.k_norm.bias": ("BF16", [8]),
      prefix + "self_attn.indexer.index_kpool_compress_ape": ("BF16", [8]),
      prefix + "self_attn.indexer.index_kpool_compress_gate": ("BF16", [8]),
      prefix + "mlp.gate.weight": ("BF16", [2, hidden]),
      prefix + "mlp.gate.e_score_correction_bias": ("F32", [2]),
      prefix + "mlp.shared_experts.gate_proj.weight": ("BF16", [2 * hidden, hidden]),
      prefix + "mlp.shared_experts.up_proj.weight": ("BF16", [2 * hidden, hidden]),
      prefix + "mlp.shared_experts.down_proj.weight": ("BF16", [hidden, 2 * hidden]),
      prefix + "shared_head.norm.weight": ("BF16", [hidden]),
    ]
    for expert in 0 ..< 2 {
      tensors[prefix + "mlp.experts.\(expert).gate_proj.weight"] = ("BF16", [2 * hidden, hidden])
      tensors[prefix + "mlp.experts.\(expert).up_proj.weight"] = ("BF16", [2 * hidden, hidden])
      tensors[prefix + "mlp.experts.\(expert).down_proj.weight"] = ("BF16", [hidden, 2 * hidden])
    }
    return tensors
  }

  @Test func headIsTheExtraLayerAndIsComplete() throws {
    let plan = try NativeMTPHeadAdmission.plan(configuration: Self.config(), tensors: Self.head())
    #expect(plan?.complete == true)
    #expect(plan?.blocks.map(\.index) == [2])
    #expect(plan?.tensors.count == 31)
    // MLA caches its shared latent, not per-head K/V.
    #expect(plan?.cacheBytesPerToken == 32 * 4)
  }

  @Test func missingSharedHeadNormIsNamed() throws {
    var tensors = Self.head()
    tensors.removeValue(forKey: "model.language_model.layers.2.shared_head.norm.weight")
    let plan = try NativeMTPHeadAdmission.plan(configuration: Self.config(), tensors: tensors)
    #expect(plan?.missing == ["model.language_model.layers.2.shared_head.norm.weight"])
    #expect(throws: CoreFailure.self) { _ = try NativeMTPHeadAdmission.requireComplete(plan!) }
  }

  @Test func quantizedCompanionsCountTowardsTheFootprint() throws {
    // The plan prices stored payload bytes, so a header-only call (no `bytes`) reports zero. Every
    // tensor here carries 8 bytes except the enlarged scale companion.
    let names = Self.head()
    let base = Dictionary(uniqueKeysWithValues: names.keys.map { ($0, 8) })
    let small = try #require(try NativeMTPHeadAdmission.plan(
      configuration: Self.config(), tensors: names, bytes: base))
    #expect(small.residentBytes > 0)
    var tensors = names
    let name = "model.language_model.layers.2.self_attn.q_a_proj.scales"
    tensors[name] = ("BF16", [64, 64])
    let extra = 64 * 64 * 2
    var bytes = base
    bytes[name] = 8 + extra
    let large = try #require(try NativeMTPHeadAdmission.plan(
      configuration: Self.config(), tensors: tensors, bytes: bytes))
    #expect(large.residentBytes - small.residentBytes == extra)
  }

  @Test func blockAtTheTrunkWidthIsNotAHead() throws {
    // A pack whose config declares no next-token layer has no plan, so it keeps loading as today.
    var config = Self.config()
    config["text_config"] = ["model_type": "glm5_next_text", "hidden_size": Self.hidden,
      "vocab_size": 32, "num_hidden_layers": 2, "n_routed_experts": 2]
    #expect(try NativeMTPHeadAdmission.plan(configuration: config, tensors: Self.head()) == nil)
  }
}
