// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Rows 2013, 2296, 2616 (specs/qwen4-exp-architecture.md): the qwen4_exp native MTP head.

import Foundation
import MLX
import MLXNN
import Testing
@testable import OrvletEngine

@Suite(.serialized) struct NativeQwen4ExpMTPRow2296Tests {
  init() { MetalLibraryAnchor.register }

  static func config(
    mtp: Int = 1, ple: Bool = false, mtpBlock: [String: Any]? = nil,
    extraText: [String: Any] = [:]
  ) throws -> NativeQwen4ExpContract {
    var text: [String: Any] = [
      "model_type": "qwen4_exp_text", "dtype": "float32", "mamba_ssm_dtype": "float32",
      "hidden_size": 64, "num_hidden_layers": 2, "num_attention_heads": 4,
      "num_key_value_heads": 2, "head_dim": 16, "linear_num_key_heads": 2,
      "linear_num_value_heads": 4, "linear_key_head_dim": 32, "linear_value_head_dim": 16,
      "linear_conv_kernel_dim": 4, "num_experts": 8, "num_experts_per_tok": 2,
      "moe_intermediate_size": 32, "shared_expert_intermediate_size": 32,
      "rms_norm_eps": 1e-6, "vocab_size": 64, "max_position_embeddings": 4096,
      "hc_count": 4, "hc_lowrank": 8, "layer_types": ["linear_attention", "full_attention"],
      "indexer_n_heads": 2, "indexer_kv_heads": 1, "indexer_head_dim": 16,
      "indexer_budget": 8, "indexer_compress_ratio": 4, "output_gate_type": "sigmoid",
      "eos_token_id": 7, "mtp_num_hidden_layers": mtp,
      "rope_parameters": [
        "rope_type": "default", "rope_theta": 10_000, "partial_rotary_factor": 0.5,
        "mrope_section": [2, 1, 1], "mrope_interleaved": true,
      ],
    ]
    if let mtpBlock { text["mtp"] = mtpBlock }
    if ple {
      text["ple_layer_ids"] = [1]
      text["ple_embed_dim"] = 64
      text["ple_conv_kernel_size"] = 3
      text["ngram_size"] = 3
      text["heads_per_ngram"] = 2
      text["ngram_vocab_size_base"] = 101
      text["make_ngram_vocab_size_divisible_by"] = 128
      text["split_ngram_parts"] = 2
      text["seed"] = 1234
    } else {
      // The contract requires an explicit declaration; an empty list is PLE off, so the model needs
      // no table source and the MTP tests stay about the head.
      text["ple_layer_ids"] = [Int]()
    }
    for (k, v) in extraText { text[k] = v }
    let root: [String: Any] = [
      "model_type": "qwen4_exp", "architectures": ["Qwen4ExpForConditionalGeneration"],
      "tie_word_embeddings": false, "text_config": text,
    ]
    return try NativeQwen4ExpContract(data: JSONSerialization.data(withJSONObject: root))
  }

  @Test func theHeadIsBuiltOnlyWhenRequestedAndDeclared() throws {
    // Trunk loads drop mtp.* by default (single owner: NativeMTPModel owns the draft head).
    let trunkOnly = try NativeQwen4ExpModel(Self.config(mtp: 1))
    #expect(trunkOnly.mtp == nil)

    let with = try NativeQwen4ExpModel(Self.config(mtp: 1), includeMTP: true)
    #expect(with.mtp != nil)
    #expect(with.mtp?.layers.count == 1)
    #expect(with.mtp?.embeddingProjector.weight.shape == [64, 64])
    #expect(with.mtp?.hiddenProjector.weight.shape == [64, 64])
    #expect(with.mtp?.outputMixer.norm.weight.shape == [256])

    let without = try NativeQwen4ExpModel(Self.config(mtp: 0), includeMTP: true)
    #expect(without.mtp == nil)
    #expect(without.mtpLogits(
      embedding: MLXArray.zeros([1, 64]), hidden: MLXArray.zeros([1, 256]), tokens: nil, cache: nil) == nil)
  }

  @Test func mtpWeightsAreKeptUnderTheHeadNamespaceAndDroppedWithoutOne() throws {
    let with = try NativeQwen4ExpModel(Self.config(mtp: 1), includeMTP: true)
    let fusedGateUp = MLXArray.ones([8, 64, 64], dtype: .float32)
    let weights: [String: MLXArray] = [
      "model.mtp.fc_hidden.weight": MLXArray.zeros([64, 64]),
      "language_model.mtp.pre_fc_norm_hidden.weight": MLXArray.ones([256]),
      "model.language_model.mtp.layers.0.self_attn.q_proj.weight": MLXArray.zeros([128, 64]),
      "mtp.layers.0.mlp.experts.gate_up_proj": fusedGateUp,
      "mtp.layers.0.mlp.experts.down_proj": MLXArray.zeros([8, 64, 32]),
    ]
    let kept = with.sanitize(weights: weights)
    #expect(kept["mtp.fc_hidden.weight"]?.shape == [64, 64])
    #expect(kept["mtp.pre_fc_norm_hidden.weight"]?.shape == [256])
    #expect(kept["mtp.layers.0.self_attn.q_proj.weight"]?.shape == [128, 64])
    #expect(kept["mtp.layers.0.mlp.switch_mlp.gate_proj.weight"]?.shape == [8, 32, 64])
    #expect(kept["mtp.layers.0.mlp.switch_mlp.up_proj.weight"]?.shape == [8, 32, 64])
    #expect(kept["mtp.layers.0.mlp.switch_mlp.down_proj.weight"]?.shape == [8, 64, 32])
    #expect(!NativeQwen4ExpModel.isDropped("model.mtp.fc_hidden.weight", keepsMTP: true))
    #expect(NativeQwen4ExpModel.isDropped("model.mtp.fc_hidden.weight"))

    // Drafter sanitizer normalizes the same prefixes and splits fused HF experts.
    let drafter = NativeQwen4ExpMTPDraftModel(try Self.config(mtp: 1))
    let drafterKept = drafter.sanitize(weights: weights)
    #expect(drafterKept["mtp.fc_hidden.weight"]?.shape == [64, 64])
    #expect(drafterKept["mtp.layers.0.mlp.switch_mlp.gate_proj.weight"]?.shape == [8, 32, 64])

    // Default trunk drops all mtp.* tensors.
    let trunk = try NativeQwen4ExpModel(Self.config(mtp: 1))
    let dropped = trunk.sanitize(weights: weights)
    #expect(dropped.isEmpty)
  }

  @Test func theHeadProducesFiniteLogitsAndUsesMTPOutputMixerAndPerStreamHiddenFusion() throws {
    let model = try NativeQwen4ExpModel(Self.config(mtp: 1), includeMTP: true)
    let mtp = try #require(model.mtp)
    let tokens = MLXArray([Int32(3), Int32(7), Int32(11)])
    let embedding = MLXArray.ones([3, 64]) * 0.1
    let first = MLXArray.ones([3, 256]) * 0.2
    // Distinct stream values verify per-stream fc_hidden fusion preserves stream differences.
    let streamDiff = concatenated([
      MLXArray.ones([3, 64]) * 0.4,
      MLXArray.ones([3, 64]) * -0.2,
      MLXArray.ones([3, 64]) * 0.1,
      MLXArray.ones([3, 64]) * -0.3,
    ], axis: -1)
    let a = mtp.logits(embedding: embedding, hidden: first, tokens: tokens, cache: nil, head: model.head)
    let b = mtp.logits(embedding: embedding, hidden: streamDiff, tokens: tokens, cache: nil, head: model.head)
    eval(a, b)
    #expect(a.shape == [3, 64])
    #expect(a.asArray(Float.self).allSatisfy { $0.isFinite })
    #expect(a.asArray(Float.self) != b.asArray(Float.self), "the head reads per-stream hidden state")

    // Changing the head's own output mixer changes logits (it is the output mixdown, not trunk.mixer).
    let before = a.asArray(Float.self)
    try mtp.outputMixer.norm.update(
      parameters: ModuleParameters.unflattened(["weight": MLXArray.ones([256]) * 2.5]), verify: [.all])
    let after = mtp.logits(embedding: embedding, hidden: first, tokens: tokens, cache: nil, head: model.head)
    eval(after)
    #expect(after.asArray(Float.self) != before)

    let proposal = mtp.propose(embedding: embedding, hidden: first, tokens: tokens, cache: nil, head: model.head)
    #expect(proposal.shape == [1])
    #expect((0..<64).contains(proposal.asArray(Int32.self)[0]))

    // The model-level convenience routes to the same head.
    let routed = try #require(model.mtpLogits(embedding: embedding, hidden: first, tokens: tokens, cache: nil))
    #expect(routed.shape == [3, 64])
    #expect(routed.asArray(Float.self) == after.asArray(Float.self))
  }

  @Test func mtpConfigMetadataParsesAndValidates() throws {
    let withBlock = try Self.config(
      mtp: 1,
      mtpBlock: [
        "hybrid": true, "layer_types": ["full_attention"],
        "mtp_use_hidden_state_from_layer": NSNull(),
        "num_hidden_layers": 1, "rope_theta": 5_000_000,
      ])
    #expect(withBlock.mtpLayers == 1)
    #expect(withBlock.mtpRotary.theta == 5_000_000)

    let fromNextn = try Self.config(mtp: 0, extraText: ["num_nextn_predict_layers": 2])
    #expect(fromNextn.mtpLayers == 2)

    #expect(throws: CoreFailure.self) {
      _ = try Self.config(mtp: 1, extraText: ["mtp_use_dedicated_embeddings": true])
    }
    #expect(throws: CoreFailure.self) {
      _ = try Self.config(mtp: 1, mtpBlock: ["num_hidden_layers": 2])
    }
    #expect(throws: CoreFailure.self) {
      _ = try Self.config(mtp: 1, mtpBlock: ["layer_types": ["linear_attention"]])
    }
  }
}
