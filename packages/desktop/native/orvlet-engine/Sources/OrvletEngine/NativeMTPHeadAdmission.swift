// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation

/// MTP (multi-token prediction) head admission for the native model families (parity rows 2010,
/// 2011, 2013). These checkpoints ship a next-token head that the model graphs do not build, and
/// today those tensors are dropped: a checkpoint with a half-present or wrongly-shaped head loads
/// and silently decodes without it. This planner reads the safetensors headers, proves the head is
/// complete and its geometry matches the trunk, prices it, and names every missing tensor. It does
/// not draft: building the MLX block and the Metal drafting pass is the next step, and the plan is
/// the input that step needs.
///
/// Layouts, read from the published checkpoints on 2026-10-30:
///
/// - **nemotron_h** (`nvidia/NVIDIA-Nemotron-3.5-Lightning-30B-A3B-NVFP4`): `mtp.layers.<i>.*` with a
///   `mtp_layers_block_type` list naming each block (`attention`, `moe`). Block 0 owns the embedding
///   and hidden fusions (`enorm`, `hnorm`, `eh_proj`); each block owns `norm` and a `mixer`.
/// - **glm5_next** (`zai-org/GLM-5.3-Flash`): the head is one extra decoder block at
///   `model.language_model.layers.<num_hidden_layers>.*` plus its `shared_head.norm.weight`; there is
///   no `mtp.` prefix in that checkpoint.
/// - **qwen4_exp** (`Qwen/Qwen3.8-Flash-Next`): `mtp.*` with `fc_hidden`/`fc_embedding`, the two
///   zero-centred pre-fusion norms, one `layers.0` block and `hyper_connection_mixer`.
///
/// Foundation only, so the planner compiles and runs under plain `swiftc`.
enum NativeMTPHeadAdmission {
  enum Family: String, Sendable, CaseIterable {
    case nemotronH = "nemotron_h"
    case glm5Next = "glm5_next"
    case qwen4Exp = "qwen4_exp"
  }

  struct Geometry: Sendable, Equatable {
    var family: Family
    var hiddenSize: Int
    var vocabularySize: Int
    var headCount: Int
    var keyValueHeads: Int
    var headDimension: Int
    var expertCount: Int
    var expertsPerToken: Int
    var intermediateSize: Int
    var hyperConnections: Int
  }

  struct Block: Sendable, Equatable {
    var index: Int
    var kind: String
  }

  struct Plan: Sendable {
    var family: Family
    var geometry: Geometry
    var blocks: [Block]
    /// Every tensor the head needs, sorted.
    var tensors: [String]
    /// Head tensors the checkpoint does not contain, sorted. Empty means the head is complete.
    var missing: [String]
    /// Bytes the head's weights occupy as stored (quantized bytes when the pack is quantized).
    var residentBytes: Int
    /// Key/value bytes one served token adds to the head's own cache, in the trunk's compute dtype.
    var cacheBytesPerToken: Int
    /// Candidate tokens one head pass can propose before the target has to verify. A single-layer
    /// MTP head proposes one.
    var proposals: Int
    var complete: Bool { missing.isEmpty }
  }

  /// The native family this config declares. `text_config` or `llm_config` is where multimodal packs keep it.
  static func family(_ configuration: [String: Any]) -> Family? {
    let text = (configuration["text_config"] as? [String: Any])
      ?? (configuration["llm_config"] as? [String: Any]) ?? configuration
    for candidate in [configuration["model_type"] as? String, text["model_type"] as? String] {
      guard let candidate else { continue }
      if let family = Family(rawValue: candidate) { return family }
      if candidate == "nemotron_h_omni" { return .nemotronH }
      // `glm5_next_text` and `qwen4_exp_text` are the text halves of the same checkpoints.
      if candidate == "glm5_next_text" { return .glm5Next }
      if candidate == "qwen4_exp_text" { return .qwen4Exp }
    }
    return nil
  }

  static func geometry(_ configuration: [String: Any], family: Family) throws -> Geometry {
    let text = (configuration["text_config"] as? [String: Any])
      ?? (configuration["llm_config"] as? [String: Any]) ?? configuration
    func integer(_ keys: [String], _ fallback: Int = 0) -> Int {
      for key in keys {
        if let value = text[key] as? Int { return value }
        if let value = configuration[key] as? Int { return value }
      }
      return fallback
    }
    let hidden = integer(["hidden_size"])
    let vocabulary = integer(["vocab_size"])
    guard hidden > 0, vocabulary > 0 else {
      throw CoreFailure(code: "invalid_model",
        message: "The \(family.rawValue) config does not state hidden_size and vocab_size; the MTP head cannot be sized.")
    }
    let heads = integer(["num_attention_heads"])
    let headDimension = integer(["head_dim"]) > 0
      ? integer(["head_dim"]) : (heads > 0 ? hidden / heads : 0)
    return Geometry(family: family, hiddenSize: hidden, vocabularySize: vocabulary,
      headCount: heads, keyValueHeads: integer(["num_key_value_heads"], heads),
      headDimension: headDimension, expertCount: integer(["n_routed_experts", "num_experts", "num_local_experts"]),
      expertsPerToken: integer(["num_experts_per_tok", "top_k_experts", "moe_top_k"]),
      intermediateSize: integer(["moe_intermediate_size", "intermediate_size"]),
      hyperConnections: integer(["hc_count", "hyper_connections", "n_hyper_connections"], 1))
  }

  /// The head's plan, or nil when the folder declares no head at all.
  static func plan(directory: URL, configuration: [String: Any]) throws -> Plan? {
    guard family(configuration) != nil else { return nil }
    let index = try NativeSafetensorsHeaders.index(in: directory)
    var tensors: [String: (dtype: String, shape: [Int])] = [:]
    var bytes: [String: Int] = [:]
    for (name, pair) in index {
      tensors[name] = (pair.1.dtype, pair.1.shape)
      bytes[name] = pair.1.byteCount
    }
    return try plan(configuration: configuration, tensors: tensors, bytes: bytes)
  }

  /// Header-only planning: `tensors` maps every name in the checkpoint to its dtype and shape, and
  /// `bytes` optionally gives each payload's stored size. A caller without payload sizes still gets
  /// the completeness and geometry checks.
  static func plan(configuration: [String: Any], tensors: [String: (dtype: String, shape: [Int])],
    bytes: [String: Int] = [:]) throws -> Plan?
  {
    guard let family = family(configuration) else { return nil }
    let geometry = try geometry(configuration, family: family)
    switch family {
    case .nemotronH: return try nemotronPlan(configuration, geometry: geometry, tensors: tensors, bytes: bytes)
    case .glm5Next: return try glmPlan(configuration, geometry: geometry, tensors: tensors, bytes: bytes)
    case .qwen4Exp: return try qwenPlan(configuration, geometry: geometry, tensors: tensors, bytes: bytes)
    }
  }

  // MARK: - nemotron_h

  /// `mtp.layers.<i>` per `mtp_layers_block_type`. The first block owns the embedding/hidden fusion
  /// (`enorm`, `hnorm`, `eh_proj`) and an attention mixer; a `moe` block owns a router, one expert
  /// pair per routed expert and the shared experts.
  static func nemotronPlan(_ configuration: [String: Any], geometry: Geometry,
    tensors: [String: (dtype: String, shape: [Int])], bytes: [String: Int]) throws -> Plan?
  {
    let text = (configuration["text_config"] as? [String: Any])
      ?? (configuration["llm_config"] as? [String: Any]) ?? configuration
    let kinds = text["mtp_layers_block_type"] as? [String] ?? []
    guard !kinds.isEmpty else { return nil }
    guard kinds.count <= 8 else {
      throw CoreFailure(code: "invalid_model",
        message: "The nemotron_h config declares \(kinds.count) MTP blocks; at most 8 are admitted.")
    }
    // `mtp_layers_block_type` describes the blocks inside the head (the published Nemotron pack has
    // two: attention then moe); `num_nextn_predict_layers` counts heads, which is one.
    let heads = text["num_nextn_predict_layers"] as? Int ?? 1
    guard heads >= 1 else {
      throw CoreFailure(code: "invalid_model",
        message: "The nemotron_h config declares mtp_layers_block_type with num_nextn_predict_layers \(heads).")
    }
    let mtpPrefixes = ["mtp.", "language_model.mtp.", "model.mtp.", "model.language_model.mtp."]
    let rootPrefix = mtpPrefixes.first { candidate in
      tensors.keys.contains { $0.hasPrefix(candidate) }
    } ?? "mtp."
    let latentSize = (text["moe_latent_size"] as? Int) ?? (configuration["moe_latent_size"] as? Int) ?? 0
    var required: [String] = []
    var blocks: [Block] = []
    for (index, kind) in kinds.enumerated() {
      let prefix = rootPrefix + "layers.\(index)."
      blocks.append(Block(index: index, kind: kind))
      required.append(prefix + "norm.weight")
      switch kind {
      case "attention":
        for projection in ["q_proj", "k_proj", "v_proj", "o_proj"] {
          required.append(prefix + "mixer." + projection + ".weight")
        }
        if index == 0 {
          required.append(contentsOf: [rootPrefix + "layers.0.enorm.weight", rootPrefix + "layers.0.hnorm.weight",
            rootPrefix + "layers.0.eh_proj.weight"])
        }
      case "moe":
        required.append(prefix + "mixer.gate.weight")
        required.append(prefix + "mixer.gate.e_score_correction_bias")
        if latentSize > 0 {
          required.append(prefix + "mixer.fc1_latent_proj.weight")
          required.append(prefix + "mixer.fc2_latent_proj.weight")
        }
        guard geometry.expertCount > 0 else {
          throw CoreFailure(code: "invalid_model",
            message: "The nemotron_h MTP head has a moe block but the config declares no routed experts.")
        }
        // MLX repacks (such as EigenLabs Nemotron 3.5 Lightning MLX-4bit-mtp) stack routed experts
        // into rank-3 `switch_mlp.{fc1,fc2}.weight` tensors, whereas reference/ModelOpt packs store
        // unfused `experts.<e>.{up_proj,down_proj}.weight` tensors. Admit both layouts cleanly.
        let stackedFC1 = prefix + "mixer.switch_mlp.fc1.weight"
        let stackedFC2 = prefix + "mixer.switch_mlp.fc2.weight"
        if tensors[stackedFC1] != nil || tensors[stackedFC2] != nil {
          required.append(stackedFC1)
          required.append(stackedFC2)
          for name in [stackedFC1, stackedFC2] {
            guard let tensor = tensors[name] else { continue }
            guard tensor.shape.count == 3, tensor.shape[0] == geometry.expertCount else {
              throw CoreFailure(code: "invalid_model",
                message: "nemotron_h MTP stacked expert tensor \(name) has shape \(tensor.shape); expected [\(geometry.expertCount), …, …].")
            }
          }
        } else {
          for expert in 0 ..< geometry.expertCount {
            required.append(prefix + "mixer.experts.\(expert).up_proj.weight")
            required.append(prefix + "mixer.experts.\(expert).down_proj.weight")
          }
        }
        let shared = text["n_shared_experts"] as? Int ?? 1
        for projection in (shared > 0 ? ["up_proj", "down_proj"] : []) {
          required.append(prefix + "mixer.shared_experts." + projection + ".weight")
        }
      default:
        throw CoreFailure(code: "unsupported_format",
          message: "The nemotron_h MTP block \(index) is \(kind); only attention and moe blocks are declared.")
      }
    }
    required.append(rootPrefix + "layers.\(kinds.count - 1).final_layernorm.weight")
    // GQA key and value rows per token, BF16, one cache per attention-bearing block.
    let attentionBlocks = blocks.filter { $0.kind == "attention" }.count
    let cache = attentionBlocks * geometry.keyValueHeads * geometry.headDimension * 2 * 2
    return try finish(family: .nemotronH, geometry: geometry, blocks: blocks,
      required: required, tensors: tensors, bytes: bytes, cacheBytesPerToken: cache)
  }

  // MARK: - glm5_next

  /// The head is one extra decoder block at `layers.<num_hidden_layers>` plus that block's
  /// `shared_head.norm`, not a `mtp.` namespace. It carries its own embedding/hidden fusion
  /// (`enorm`, `hnorm`, `eh_proj`), the trunk's rotary-free MLA with the pooled sparse indexer, and
  /// the routed MoE with shared experts.
  static func glmPlan(_ configuration: [String: Any], geometry: Geometry,
    tensors: [String: (dtype: String, shape: [Int])], bytes: [String: Int]) throws -> Plan?
  {
    let text = configuration["text_config"] as? [String: Any] ?? configuration
    let layerCount = text["num_hidden_layers"] as? Int ?? 0
    let headLayers = text["num_nextn_predict_layers"] as? Int ?? 0
    guard headLayers > 0 else { return nil }
    guard layerCount > 0, headLayers <= 8 else {
      throw CoreFailure(code: "invalid_model",
        message: "The glm5_next config declares \(headLayers) next-token layers over \(layerCount) trunk layers.")
    }
    var required: [String] = []
    var blocks: [Block] = []
    for offset in 0 ..< headLayers {
      let index = layerCount + offset
      let prefix = "model.language_model.layers.\(index)."
      blocks.append(Block(index: index, kind: "decoder"))
      required.append(contentsOf: [
        prefix + "enorm.weight", prefix + "hnorm.weight", prefix + "eh_proj.weight",
        prefix + "input_layernorm.weight", prefix + "post_attention_layernorm.weight",
        prefix + "self_attn.q_a_proj.weight", prefix + "self_attn.q_a_layernorm.weight",
        prefix + "self_attn.q_b_proj.weight", prefix + "self_attn.kv_a_proj_with_mqa.weight",
        prefix + "self_attn.kv_a_layernorm.weight", prefix + "self_attn.kv_b_proj.weight",
        prefix + "self_attn.o_proj.weight",
        prefix + "self_attn.indexer.wk.weight", prefix + "self_attn.indexer.wq_b.weight",
        prefix + "self_attn.indexer.weights_proj.weight", prefix + "self_attn.indexer.k_norm.weight",
        prefix + "self_attn.indexer.k_norm.bias",
        prefix + "self_attn.indexer.index_kpool_compress_ape",
        prefix + "self_attn.indexer.index_kpool_compress_gate",
        prefix + "mlp.gate.weight", prefix + "mlp.gate.e_score_correction_bias",
        prefix + "mlp.shared_experts.gate_proj.weight", prefix + "mlp.shared_experts.up_proj.weight",
        prefix + "mlp.shared_experts.down_proj.weight",
        prefix + "shared_head.norm.weight",
      ])
      guard geometry.expertCount > 0 else {
        throw CoreFailure(code: "invalid_model", message: "The glm5_next MTP head needs n_routed_experts.")
      }
      for expert in 0 ..< geometry.expertCount {
        required.append(prefix + "mlp.experts.\(expert).gate_proj.weight")
        required.append(prefix + "mlp.experts.\(expert).up_proj.weight")
        required.append(prefix + "mlp.experts.\(expert).down_proj.weight")
      }
    }
    // MLA caches the shared kv_a latent (plus any rope dimensions) in F32, once per head layer.
    let latent = (text["kv_lora_rank"] as? Int ?? 0) + (text["qk_rope_head_dim"] as? Int ?? 0)
    return try finish(family: .glm5Next, geometry: geometry, blocks: blocks,
      required: required, tensors: tensors, bytes: bytes,
      cacheBytesPerToken: blocks.count * latent * 4)
  }

  // MARK: - qwen4_exp

  /// `mtp.*` (or `language_model.mtp.*` / `model.mtp.*` / `model.language_model.mtp.*`): a hidden
  /// and an embedding fusion projection behind two zero-centred norms, one or more full QSA blocks
  /// over the four hyper-connection streams, and the head's own output mixer. Supports both raw
  /// Hugging Face stacked experts (`mlp.experts.{gate_up_proj,down_proj}`) and MLX-converted
  /// `mlp.switch_mlp.{gate_proj,up_proj,down_proj}.weight` (checking rank 3 and the expert axis).
  static func qwenPlan(_ configuration: [String: Any], geometry: Geometry,
    tensors: [String: (dtype: String, shape: [Int])], bytes: [String: Int]) throws -> Plan?
  {
    let text = configuration["text_config"] as? [String: Any] ?? configuration
    let mtpObject = text["mtp"] as? [String: Any]
    let headLayers =
      (text["mtp_num_hidden_layers"] as? Int)
      ?? (mtpObject?["num_hidden_layers"] as? Int)
      ?? (text["num_nextn_predict_layers"] as? Int)
      ?? (configuration["mtp_num_hidden_layers"] as? Int)
      ?? (configuration["num_nextn_predict_layers"] as? Int)
      ?? 0
    guard headLayers > 0 else { return nil }
    guard headLayers <= 8 else {
      throw CoreFailure(code: "invalid_model",
        message: "The qwen4_exp config declares \(headLayers) MTP layers; at most 8 are admitted.")
    }
    let mtpPrefixes = ["mtp.", "language_model.mtp.", "model.mtp.", "model.language_model.mtp."]
    let rootPrefix = mtpPrefixes.first { candidate in
      tensors.keys.contains { $0.hasPrefix(candidate) }
    } ?? "mtp."
    var required: [String] = [
      rootPrefix + "fc_hidden.weight", rootPrefix + "fc_embedding.weight",
      rootPrefix + "pre_fc_norm_hidden.weight", rootPrefix + "pre_fc_norm_embedding.weight",
      rootPrefix + "hyper_connection_mixer.hc_norm.weight",
      rootPrefix + "hyper_connection_mixer.input_mix_weight_down.weight",
      rootPrefix + "hyper_connection_mixer.input_mix_weight_up.weight",
    ]
    var blocks: [Block] = []
    for index in 0 ..< headLayers {
      let prefix = rootPrefix + "layers.\(index)."
      blocks.append(Block(index: index, kind: "decoder"))
      let switchNames = [
        prefix + "mlp.switch_mlp.gate_proj.weight",
        prefix + "mlp.switch_mlp.up_proj.weight",
        prefix + "mlp.switch_mlp.down_proj.weight",
      ]
      let rawExpertNames = [
        prefix + "mlp.experts.gate_up_proj",
        prefix + "mlp.experts.down_proj",
      ]
      let usesSwitchMLP = switchNames.contains { tensors[$0] != nil }
      let expertNames = usesSwitchMLP ? switchNames : rawExpertNames
      required.append(contentsOf: [
        prefix + "self_attn.q_proj.weight", prefix + "self_attn.k_proj.weight",
        prefix + "self_attn.v_proj.weight", prefix + "self_attn.o_proj.weight",
        prefix + "self_attn.q_norm.weight", prefix + "self_attn.k_norm.weight",
        prefix + "self_attn.indexer.index_qk_proj.weight",
        prefix + "self_attn.indexer.q_layernorm.weight", prefix + "self_attn.indexer.k_layernorm.weight",
        prefix + "mlp.gate.weight", prefix + "mlp.shared_expert.gate_proj.weight",
        prefix + "mlp.shared_expert.up_proj.weight", prefix + "mlp.shared_expert.down_proj.weight",
        prefix + "mlp.shared_expert_gate.weight",
        prefix + "attn_hyper_connection.block_inject_weight.weight",
        prefix + "attn_hyper_connection.hc_norm.weight",
        prefix + "attn_hyper_connection.input_mix_weight_down.weight",
        prefix + "attn_hyper_connection.input_mix_weight_up.weight",
        prefix + "mlp_hyper_connection.block_inject_weight.weight",
        prefix + "mlp_hyper_connection.hc_norm.weight",
        prefix + "mlp_hyper_connection.input_mix_weight_down.weight",
        prefix + "mlp_hyper_connection.input_mix_weight_up.weight",
      ] + expertNames)
      for name in expertNames {
        guard let tensor = tensors[name] else { continue }
        guard tensor.shape.count == 3,
          geometry.expertCount == 0 || tensor.shape[0] == geometry.expertCount
        else {
          throw CoreFailure(code: "invalid_model",
            message: "qwen4_exp MTP expert tensor \(name) has shape \(tensor.shape); expected [\(geometry.expertCount), …, …].")
        }
      }
    }
    // The QSA cache keeps key and value per head per layer, BF16.
    let cache = blocks.count * geometry.keyValueHeads * geometry.headDimension * 2 * 2
    return try finish(family: .qwen4Exp, geometry: geometry, blocks: blocks,
      required: required, tensors: tensors, bytes: bytes, cacheBytesPerToken: cache)
  }

  // MARK: - Shared

  /// Quantization companions that belong to a weight's stored footprint.
  static let companions = [".scales", ".biases", ".weight_scale", ".weight_scale_2", ".weight_scale_inv"]

  static func finish(family: Family, geometry: Geometry, blocks: [Block], required: [String],
    tensors: [String: (dtype: String, shape: [Int])], bytes: [String: Int],
    cacheBytesPerToken: Int) throws -> Plan?
  {
    let unique = Array(Set(required)).sorted()
    // A pack with no head tensor at all keeps loading as it does today; a pack with some of them is
    // a malformed head and must not be dropped silently.
    guard unique.contains(where: { tensors[$0] != nil }) else { return nil }
    let missing = unique.filter { tensors[$0] == nil }
    // A weight's stored footprint includes its quantization companions.
    var resident = 0
    for name in unique {
      for candidate in [name] + companions.map({ name.hasSuffix(".weight") ? String(name.dropLast(7)) + $0 : name + $0 }) {
        resident += bytes[candidate] ?? 0
      }
    }
    return Plan(family: family, geometry: geometry, blocks: blocks, tensors: unique,
      missing: missing, residentBytes: resident, cacheBytesPerToken: cacheBytesPerToken,
      proposals: 1)
  }

  /// Refuses an incomplete head with the tensor names, so a pack that dropped half its head cannot
  /// load and quietly decode without it.
  static func requireComplete(_ plan: Plan) throws -> Plan {
    guard plan.complete else {
      throw CoreFailure(code: "invalid_model",
        message: "The \(plan.family.rawValue) MTP head is incomplete: \(plan.missing.count) tensor(s) missing, first \(plan.missing.prefix(3).joined(separator: ", ")).")
    }
    return plan
  }
}
