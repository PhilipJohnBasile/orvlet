// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import Testing
@testable import OrvletEngine

/// MTP head admission (specs/mtp-head-admission-rows-2010-2013.md): the planner names a missing head
/// tensor instead of letting the load path drop it, and stays out of the way when a pack has no head.
@Suite struct MTPHeadAdmissionRow2010Tests {
  static let hidden = 16

  static func config() -> [String: Any] {
    ["model_type": "nemotron_h", "hidden_size": hidden, "vocab_size": 32,
      "num_attention_heads": 2, "num_key_value_heads": 2, "head_dim": 8,
      "n_routed_experts": 2, "n_shared_experts": 1, "num_experts_per_tok": 1,
      "mtp_layers_block_type": ["attention", "moe"], "num_nextn_predict_layers": 1]
  }

  static func tensor(_ name: String, _ shape: [Int] = [hidden], dtype: String = "BF16") -> (String, [Int]) {
    (dtype, shape)
  }

  static func head() -> [String: (String, [Int])] {
    var tensors: [String: (String, [Int])] = [
      "mtp.layers.0.norm.weight": tensor("norm"),
      "mtp.layers.0.enorm.weight": tensor("enorm"),
      "mtp.layers.0.hnorm.weight": tensor("hnorm"),
      "mtp.layers.0.eh_proj.weight": tensor("eh", [hidden, 2 * hidden]),
      "mtp.layers.0.mixer.q_proj.weight": tensor("q", [16, hidden]),
      "mtp.layers.0.mixer.k_proj.weight": tensor("k", [16, hidden]),
      "mtp.layers.0.mixer.v_proj.weight": tensor("v", [16, hidden]),
      "mtp.layers.0.mixer.o_proj.weight": tensor("o", [hidden, 16]),
      "mtp.layers.1.norm.weight": tensor("norm1"),
      "mtp.layers.1.final_layernorm.weight": tensor("final"),
      "mtp.layers.1.mixer.gate.weight": tensor("gate", [2, hidden]),
      "mtp.layers.1.mixer.gate.e_score_correction_bias": tensor("bias", [2], dtype: "F32"),
      "mtp.layers.1.mixer.shared_experts.up_proj.weight": tensor("up", [2 * hidden, hidden]),
      "mtp.layers.1.mixer.shared_experts.down_proj.weight": tensor("down", [hidden, 2 * hidden]),
    ]
    for expert in 0 ..< 2 {
      tensors["mtp.layers.1.mixer.experts.\(expert).up_proj.weight"] = tensor("eu", [2 * hidden, hidden])
      tensors["mtp.layers.1.mixer.experts.\(expert).down_proj.weight"] = tensor("ed", [hidden, 2 * hidden])
    }
    return tensors
  }

  @Test func completeHeadPlans() throws {
    let plan = try NativeMTPHeadAdmission.plan(configuration: Self.config(), tensors: Self.head())
    #expect(plan?.complete == true)
    #expect(plan?.tensors.count == 18)
    #expect(plan?.blocks.map(\.kind) == ["attention", "moe"])
    #expect(plan?.cacheBytesPerToken == 2 * 8 * 2 * 2)
    #expect(plan?.proposals == 1)
  }

  @Test func missingTensorIsNamed() throws {
    var tensors = Self.head()
    tensors.removeValue(forKey: "mtp.layers.1.mixer.experts.1.down_proj.weight")
    let plan = try NativeMTPHeadAdmission.plan(configuration: Self.config(), tensors: tensors)
    #expect(plan?.complete == false)
    #expect(plan?.missing == ["mtp.layers.1.mixer.experts.1.down_proj.weight"])
    #expect(throws: CoreFailure.self) { _ = try NativeMTPHeadAdmission.requireComplete(plan!) }
  }

  @Test func packWithoutHeadIsUntouched() throws {
    let plan = try NativeMTPHeadAdmission.plan(configuration: Self.config(), tensors: [:])
    #expect(plan == nil)
  }

  @Test func unrelatedFamilyAndUnknownBlockAreRefused() {
    #expect(NativeMTPHeadAdmission.family(["model_type": "qwen3"]) == nil)
    var config = Self.config()
    config["mtp_layers_block_type"] = ["attention", "conv"]
    #expect(throws: CoreFailure.self) {
      _ = try NativeMTPHeadAdmission.plan(configuration: config, tensors: Self.head())
    }
  }
}
