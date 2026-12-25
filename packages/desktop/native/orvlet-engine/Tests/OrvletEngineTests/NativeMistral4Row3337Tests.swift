// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Pure-CPU parity and contract tests for Row 3337 (`specs/orvlet-engine-mistral4-row3337.md`):
// `mistral4`, `mistral_large4` / `mistral_large4_text`, and `mistral_large3`.

import Foundation
import MLX
import MLXLLM
import MLXLMCommon
import MLXNN
import Testing
@testable import OrvletEngine

@Suite struct NativeMistral4Row3337Tests {
  private static func lcgTensor(shape: [Int], seed: UInt32) -> MLXArray {
    let count = shape.reduce(1, *)
    var state = seed
    var vals = [Float]()
    vals.reserveCapacity(count)
    for _ in 0 ..< count {
      state = state &* 1_664_525 &+ 1_013_904_223
      let v = Float(state >> 8) / Float(1 << 24) * 0.2 - 0.1
      vals.append(v)
    }
    return MLXArray(vals, shape)
  }

  private static func fillDeterministic(_ model: Module, baseSeed: UInt32) throws -> Int {
    let flat = model.parameters().flattened().sorted { $0.0 < $1.0 }
    var updates: [String: MLXArray] = [:]
    let normSuffixes = [
      "norm.weight", "layernorm.weight", "ln_1.weight", "ln_2.weight", "ln_f.weight",
      ".ssmax_scaling.b",
    ]
    for (idx, (key, value)) in flat.enumerated() {
      var tensor = lcgTensor(shape: value.shape, seed: baseSeed &+ UInt32(idx) &* 997)
      if normSuffixes.contains(where: { key.hasSuffix($0) }) {
        tensor = tensor + Float(1.0)
      }
      updates[key] = tensor
    }
    try model.update(parameters: ModuleParameters.unflattened(updates), verify: .all)
    eval(model)
    return flat.count
  }

  private static func assertClose(_ actual: [Float], _ expected: [Float], tol: Float = 1e-4, _ label: String) {
    #expect(actual.count == expected.count, "\(label): count mismatch \(actual.count) vs \(expected.count)")
    var maxDiff: Float = 0
    for (a, e) in zip(actual, expected) {
      maxDiff = max(maxDiff, abs(a - e))
    }
    #expect(maxDiff <= tol, "\(label): maxDiff \(maxDiff) > \(tol); actual=\(actual) expected=\(expected)")
  }

  @Test func registersMistral4FamiliesInRegistriesModelFitAndConventions() async throws {
    await NativePopularModelFamiliesRegistration.registerAll()

    for family in ["mistral4", "mistral_large4", "mistral_large4_text", "mistral_large3"] {
      #expect(NativeModelFamilies.language.contains(family))
      #expect(NativeModelFamilies.registered(family))
      #expect(await LLMTypeRegistry.shared.contains(family))
      #expect(TokenizerRepairs.mistralFamilies.contains(family))
      #expect(ChatConventionsRegistry.shared.toolCallFormat(modelId: "mistralai/\(family)", modelType: family) == .mistral)
    }

    // 1. mistral4 absorbed MLA pricing: (kv_lora_rank + qk_rope_head_dim) * 2 per layer
    let m4Cfg: [String: Any] = [
      "model_type": "mistral4",
      "vocab_size": 131_072,
      "hidden_size": 4096,
      "intermediate_size": 12288,
      "num_hidden_layers": 32,
      "num_attention_heads": 32,
      "num_key_value_heads": 32,
      "kv_lora_rank": 512,
      "qk_nope_head_dim": 128,
      "qk_rope_head_dim": 64,
      "v_head_dim": 128,
      "max_position_embeddings": 262_144,
    ]
    let m4Geom = try KVCacheGeometry(config: m4Cfg)
    #expect(m4Geom.fullAttentionLayers == 32)
    #expect(m4Geom.sharedLatentBytesPerLayer == UInt64((512 + 64) * 2))
    #expect(m4Geom.refusesQuantizedKV == true)
    let m4Ready = await NativeModelReadiness.assess(try JSONSerialization.data(withJSONObject: m4Cfg), hasProcessor: false)
    #expect(m4Ready.loader == .language)

    // 2. mistral_large4 shared KV layers + full indexer pool pricing
    let ml4Cfg: [String: Any] = [
      "model_type": "mistral_large4",
      "text_config": [
        "model_type": "mistral_large4_text",
        "vocab_size": 204_800,
        "hidden_size": 6144,
        "intermediate_size": 24576,
        "num_hidden_layers": 4,
        "num_attention_heads": 64,
        "num_key_value_heads": 64,
        "kv_lora_rank": 512,
        "qk_nope_head_dim": 64,
        "qk_rope_head_dim": 64,
        "v_head_dim": 128,
        "index_head_dim": 128,
        "kv_source_layers": [0, 0, 2, 2],
        "indexer_types": ["full", "shared", "full", "shared"],
        "max_position_embeddings": 1_048_576,
      ] as [String: Any],
    ]
    let ml4Geom = try KVCacheGeometry(config: ml4Cfg)
    #expect(ml4Geom.fullAttentionLayers == 2)  // unique KV source layers {0, 2}
    #expect(ml4Geom.sharedLatentBytesPerLayer == UInt64((512 + 64) * 2))
    #expect(ml4Geom.compressedPoolBytesPerToken == UInt64(2 * 128 * 2))  // 2 full indexers
    #expect(ml4Geom.refusesQuantizedKV == true)
    let ml4Ready = await NativeModelReadiness.assess(try JSONSerialization.data(withJSONObject: ml4Cfg), hasProcessor: false)
    #expect(ml4Ready.loader == .language)

    // 3. mistral_large3 absorbed MLA pricing via Mistral-native params.json fields
    let ml3Params: [String: Any] = [
      "model_type": "mistral_large3",
      "vocab_size": 131_072,
      "dim": 7168,
      "hidden_dim": 16384,
      "n_layers": 61,
      "n_heads": 128,
      "n_kv_heads": 128,
      "q_lora_rank": 1536,
      "kv_lora_rank": 512,
      "qk_nope_head_dim": 128,
      "qk_rope_head_dim": 64,
      "v_head_dim": 128,
      "norm_eps": 1e-6,
      "rope_theta": 10000.0,
      "max_position_embeddings": 294_912,
      "moe": [
        "num_experts": 128, "num_shared_experts": 1, "expert_hidden_dim": 4096,
        "num_experts_per_tok": 4, "first_k_dense_replace": 3,
      ] as [String: Any],
    ]
    let ml3Geom = try KVCacheGeometry(config: ml3Params)
    #expect(ml3Geom.fullAttentionLayers == 61)
    #expect(ml3Geom.sharedLatentBytesPerLayer == UInt64((512 + 64) * 2))
    #expect(ml3Geom.refusesQuantizedKV == true)
    let ml3Ready = await NativeModelReadiness.assess(try JSONSerialization.data(withJSONObject: ml3Params), hasProcessor: false)
    #expect(ml3Ready.loader == .language)
  }

  @Test func mistral4MatchesPythonMLXLMAndSanitizesUnquantizedAndQuantizedKvBProj() async throws {
    await NativePopularModelFamiliesRegistration.registerAll()

    let cfg: [String: Any] = [
      "model_type": "mistral4",
      "vocab_size": 32,
      "hidden_size": 16,
      "intermediate_size": 24,
      "moe_intermediate_size": 12,
      "num_hidden_layers": 2,
      "num_attention_heads": 2,
      "num_key_value_heads": 2,
      "n_shared_experts": 1,
      "n_routed_experts": 4,
      "routed_scaling_factor": 1.25,
      "kv_lora_rank": 8,
      "q_lora_rank": 12,
      "norm_topk_prob": true,
      "max_position_embeddings": 64,
      "rms_norm_eps": 1e-6,
      "topk_group": 1,
      "num_experts_per_tok": 2,
      "first_k_dense_replace": 1,
      "n_group": 2,
      "qk_rope_head_dim": 4,
      "qk_nope_head_dim": 4,
      "v_head_dim": 4,
      "tie_word_embeddings": false,
      "rope_parameters": [
        "rope_theta": 10000.0,
        "rope_type": "yarn",
        "factor": 4.0,
        "original_max_position_embeddings": 4,
        "beta_fast": 32.0,
        "beta_slow": 1.0,
        "mscale": 1.0,
        "mscale_all_dim": 1.0,
        "llama_4_scaling_beta": 0.1,
      ] as [String: Any],
    ]
    let data = try JSONSerialization.data(withJSONObject: cfg)

    try await Device.withDefaultDevice(.cpu) {
      let model = try #require(
        try await LLMTypeRegistry.shared.createModel(configuration: data, modelType: "mistral4")
          as? NativeMistral4Model
      )
      let paramCount = try Self.fillDeterministic(model, baseSeed: 5001)
      #expect(paramCount == 33)

      let tokensPre = MLXArray([Int32(1), 5, 12, 3, 7, 2], [1, 6])
      let tokensDec = MLXArray([Int32(9)], [1, 1])
      let tokensFull = MLXArray([Int32(1), 5, 12, 3, 7, 2, 9], [1, 7])

      let cache = model.newCache(parameters: nil)
      let preLogits = model(tokensPre, cache: cache)
      eval(preLogits)
      let decLogits = model(tokensDec, cache: cache)
      eval(decLogits)
      let fullLogits = model(tokensFull, cache: nil)
      eval(fullLogits)

      let preGot = preLogits[0, -1, 0 ..< 8].asArray(Float.self)
      let decGot = decLogits[0, -1, 0 ..< 8].asArray(Float.self)
      let fullLast = fullLogits[0, -1, 0 ..< 8].asArray(Float.self)

      // Exact Python `mlx_lm.models.mistral4` CPU reference logits (MLX_ENABLE_TF32=0, seed 5001).
      Self.assertClose(
        preGot,
        [0.2223389, -0.6553414, -0.0266977, -0.1806128, -0.5226809, 0.0062081, -0.1805927, -0.007888],
        "mistral4 prefill")
      Self.assertClose(
        decGot,
        [0.0461271, -0.2037852, -0.2709721, 0.2075, 0.1469103, -0.1311186, 0.2542452, 0.1893345],
        "mistral4 decode")
      Self.assertClose(decGot, fullLast, tol: 1e-4, "mistral4 absorbed decode vs uncached full")

      // Verify sanitize: kv_b_proj absorption (unquantized), fused gate_up_proj split, prefix stripping.
      var raw: [String: MLXArray] = [
        "vision_tower.dummy": MLXArray.zeros([2]),
        "language_model.model.layers.0.self_attn.kv_b_proj.weight": MLXArray.ones([2 * 8, 8]),
        "language_model.model.layers.1.mlp.experts.gate_up_proj": MLXArray.ones([4, 24, 16]),
        "language_model.model.layers.1.mlp.experts.down_proj": MLXArray.ones([4, 16, 12]),
        "language_model.model.layers.0.self_attn.rotary_emb.inv_freq": MLXArray.zeros([2]),
      ]
      let san = model.sanitize(weights: raw)
      #expect(san["vision_tower.dummy"] == nil)
      #expect(san["model.layers.0.self_attn.rotary_emb.inv_freq"] == nil)
      #expect(san["model.layers.0.self_attn.embed_q.weight"]?.shape == [2, 8, 4])
      #expect(san["model.layers.0.self_attn.unembed_out.weight"]?.shape == [2, 4, 8])
      #expect(san["model.layers.1.mlp.switch_mlp.gate_proj.weight"]?.shape == [4, 12, 16])
      #expect(san["model.layers.1.mlp.switch_mlp.up_proj.weight"]?.shape == [4, 12, 16])
      #expect(san["model.layers.1.mlp.switch_mlp.down_proj.weight"]?.shape == [4, 16, 12])

      // Verify affine-quantized kv_b_proj absorption (group_size 32, 4-bit) -> quantized embed_q/unembed_out.
      let qCfg: [String: Any] = [
        "model_type": "mistral4",
        "vocab_size": 32, "hidden_size": 64, "intermediate_size": 64, "moe_intermediate_size": 64,
        "num_hidden_layers": 1, "num_attention_heads": 2, "num_key_value_heads": 2,
        "n_shared_experts": 1, "n_routed_experts": 2, "routed_scaling_factor": 1.0,
        "kv_lora_rank": 32, "q_lora_rank": 32, "norm_topk_prob": true,
        "max_position_embeddings": 64, "rms_norm_eps": 1e-6, "topk_group": 1,
        "num_experts_per_tok": 1, "first_k_dense_replace": 1, "n_group": 1,
        "qk_rope_head_dim": 32, "qk_nope_head_dim": 32, "v_head_dim": 32,
      ]
      let qModel = NativeMistral4Model(try NativeMistral4Configuration(data: JSONSerialization.data(withJSONObject: qCfg)))
      let kvBWeight = Self.lcgTensor(shape: [2 * 64, 32], seed: 5555)
      let (qW, qS, qB) = MLX.quantized(kvBWeight, groupSize: 32, bits: 4, mode: .affine)
      raw = [
        "model.layers.0.self_attn.kv_b_proj.weight": qW,
        "model.layers.0.self_attn.kv_b_proj.scales": qS,
        "model.layers.0.self_attn.kv_b_proj.biases": qB!,
      ]
      let qSan = qModel.sanitize(weights: raw)
      #expect(qSan["model.layers.0.self_attn.embed_q.weight"]?.shape == [2, 32, 4])
      #expect(qSan["model.layers.0.self_attn.embed_q.scales"]?.shape == [2, 32, 1])
      #expect(qSan["model.layers.0.self_attn.unembed_out.weight"]?.shape == [2, 32, 4])
      #expect(qSan["model.layers.0.self_attn.unembed_out.scales"]?.shape == [2, 32, 1])
    }
  }

  @Test func mistralLarge4MatchesPythonMLXVLMAndParsesNativeParams() async throws {
    await NativePopularModelFamiliesRegistration.registerAll()

    let cfg: [String: Any] = [
      "model_type": "mistral_large4",
      "text_config": [
        "model_type": "mistral_large4_text",
        "hidden_size": 16,
        "intermediate_size": 24,
        "moe_intermediate_size": 12,
        "num_hidden_layers": 3,
        "num_attention_heads": 2,
        "num_key_value_heads": 2,
        "rms_norm_eps": 1e-5,
        "vocab_size": 32,
        "max_position_embeddings": 64,
        "kv_lora_rank": 8,
        "qk_rope_head_dim": 4,
        "qk_nope_head_dim": 4,
        "v_head_dim": 4,
        "n_routed_experts": 4,
        "n_shared_experts": 1,
        "num_experts_per_tok": 2,
        "routed_scaling_factor": 1.1,
        "first_k_dense_replace": 1,
        "n_group": 2,
        "topk_group": 1,
        "index_topk": 4,
        "index_head_dim": 8,
        "index_n_heads": 2,
        "final_logit_softcapping": 30.0,
        "no_rope_layers": [1, 1, 0],
        "kv_source_layers": [0, 0, 2],
        "indexer_types": ["full", "shared", "full"],
        "rope_parameters": [
          "rope_theta": 10000.0,
          "factor": 4.0,
          "original_max_position_embeddings": 8,
          "beta_fast": 32.0,
          "beta_slow": 1.0,
        ] as [String: Any],
      ] as [String: Any],
    ]
    let data = try JSONSerialization.data(withJSONObject: cfg)

    try await Device.withDefaultDevice(.cpu) {
      let model = try #require(
        try await LLMTypeRegistry.shared.createModel(configuration: data, modelType: "mistral_large4")
          as? NativeMistralLarge4Model
      )
      let paramCount = try Self.fillDeterministic(model, baseSeed: 6001)
      #expect(paramCount == 64)

      let tokensPre = MLXArray([Int32(1), 5, 12, 3, 7, 2], [1, 6])
      let tokensDec = MLXArray([Int32(9)], [1, 1])
      let tokensFull = MLXArray([Int32(1), 5, 12, 3, 7, 2, 9], [1, 7])

      let cache = model.newCache(parameters: nil)
      let preLogits = model(tokensPre, cache: cache)
      eval(preLogits)
      let decLogits = model(tokensDec, cache: cache)
      eval(decLogits)
      let fullLogits = model(tokensFull, cache: nil)
      eval(fullLogits)

      let preGot = preLogits[0, -1, 0 ..< 8].asArray(Float.self)
      let decGot = decLogits[0, -1, 0 ..< 8].asArray(Float.self)
      let fullLast = fullLogits[0, -1, 0 ..< 8].asArray(Float.self)

      // Exact Python `mlx_vlm.models.mistral_large4.language` CPU reference logits (seed 6001).
      Self.assertClose(
        preGot,
        [0.0241985, 0.3137711, 0.4295635, -0.1297522, -0.2157196, -0.3234805, -0.1618719, -0.0226597],
        "mistral_large4 prefill")
      Self.assertClose(
        decGot,
        [0.0509184, 0.1046787, 0.2252463, -0.3032351, 0.1011449, 0.1016126, -0.3633174, 0.0579216],
        "mistral_large4 decode")
      Self.assertClose(decGot, fullLast, tol: 1e-4, "mistral_large4 absorbed decode vs full")

      // Verify native params.json decoding and Mistral-native weight key sanitization.
      let nativeParams: [String: Any] = [
        "dim": 16, "hidden_dim": 24, "n_layers": 3, "n_heads": 2, "n_kv_heads": 2,
        "norm_eps": 1e-5, "vocab_size": 32, "kv_lora_rank": 8,
        "qk_rope_head_dim": 4, "qk_nope_head_dim": 4, "v_head_dim": 4,
        "softmax_tanh_gating": 30.0, "nope": "rope,rope,nope",
        "kv_sharing": ["source_layers_str": "0,0,2"],
        "moe": [
          "num_experts": 4, "num_shared_experts": 1, "expert_hidden_dim": 12,
          "num_experts_per_tok": 2, "num_expert_groups": 2, "num_expert_groups_per_tok": 1,
          "routed_scale": 1.1, "first_k_dense_replace": 1,
        ] as [String: Any],
        "dsa": ["topk": 4, "head_dim": 8, "n_heads": 2, "sharing": "full,shared,full"] as [String: Any],
        "yarn": ["factor": 4.0, "original_max_position_embeddings": 8, "beta": 32.0, "alpha": 1.0] as [String: Any],
      ]
      let nativeCfg = try NativeMistralLarge4TextConfiguration(
        data: JSONSerialization.data(withJSONObject: nativeParams))
      #expect(nativeCfg.noRopeLayers == [1, 1, 0])
      #expect(nativeCfg.kvSourceLayers == [0, 0, 2])
      #expect(nativeCfg.indexerTypes == ["full", "shared", "full"])

      var nativeWeights: [String: MLXArray] = [
        "tok_embeddings.weight": MLXArray.zeros([32, 16]),
        "norm.weight": MLXArray.ones([16]),
        "lerope.alpha": MLXArray.zeros([2]),
        "output.weight": MLXArray.zeros([32, 16]),
        "mtp.0.weight": MLXArray.zeros([1]),
        "layers.0.feed_forward.gate_up_proj.weight": MLXArray.ones([48, 16]),
        "layers.0.attention.indexer.wk_weights_proj.weight": MLXArray.ones([10, 16]),
      ]
      for e in 0 ..< 4 {
        nativeWeights["layers.1.experts.\(e).w1.weight"] = MLXArray.ones([12, 16])
        nativeWeights["layers.1.experts.\(e).w3.weight"] = MLXArray.ones([12, 16])
        nativeWeights["layers.1.experts.\(e).w2.weight"] = MLXArray.ones([16, 12])
      }
      let san = model.sanitize(weights: nativeWeights)
      #expect(san["mtp.0.weight"] == nil)
      #expect(san["model.embed_tokens.weight"]?.shape == [32, 16])
      #expect(san["model.rotary_emb.alpha"]?.shape == [2])
      #expect(san["model.layers.0.feed_forward.w1.weight"]?.shape == [24, 16])
      #expect(san["model.layers.0.feed_forward.w3.weight"]?.shape == [24, 16])
      #expect(san["model.layers.0.attention.indexer.wk.weight"]?.shape == [8, 16])
      #expect(san["model.layers.0.attention.indexer.weights_proj.weight"]?.shape == [2, 16])
      #expect(san["model.layers.1.feed_forward.experts.w1.weight"]?.shape == [4, 12, 16])
    }
  }

  @Test func mistralLarge3MatchesPythonMLXVLMAndHandlesSingleGroupMoEAndNativeKeys() async throws {
    await NativePopularModelFamiliesRegistration.registerAll()

    let cfg: [String: Any] = [
      "model_type": "mistral_large3",
      "text_config": [
        "model_type": "mistral_large3",
        "vocab_size": 32,
        "hidden_size": 16,
        "intermediate_size": 24,
        "moe_intermediate_size": 12,
        "num_hidden_layers": 2,
        "num_attention_heads": 2,
        "num_key_value_heads": 2,
        "q_lora_rank": 12,
        "kv_lora_rank": 8,
        "qk_rope_head_dim": 4,
        "qk_nope_head_dim": 4,
        "v_head_dim": 4,
        "n_routed_experts": 4,
        "n_shared_experts": 1,
        "num_experts_per_tok": 2,
        "first_k_dense_replace": 1,
        "moe_layer_freq": 1,
        "routed_scaling_factor": 1.0,
        "topk_method": "noaux_tc",
        "scoring_func": "sigmoid",
        "norm_topk_prob": true,
        "n_group": 1,
        "topk_group": 1,
        "max_position_embeddings": 64,
        "rms_norm_eps": 1e-6,
        "rope_theta": 10000.0,
      ] as [String: Any],
    ]
    let data = try JSONSerialization.data(withJSONObject: cfg)

    try await Device.withDefaultDevice(.cpu) {
      let model = try #require(
        try await LLMTypeRegistry.shared.createModel(configuration: data, modelType: "mistral_large3")
          as? NativeMistralLarge3Model
      )
      let paramCount = try Self.fillDeterministic(model, baseSeed: 7001)
      #expect(paramCount == 34)

      let tokensPre = MLXArray([Int32(1), 5, 12, 3, 7, 2], [1, 6])
      let tokensDec = MLXArray([Int32(9)], [1, 1])
      let tokensFull = MLXArray([Int32(1), 5, 12, 3, 7, 2, 9], [1, 7])

      let cache = model.newCache(parameters: nil)
      let preLogits = model(tokensPre, cache: cache)
      eval(preLogits)
      let decLogits = model(tokensDec, cache: cache)
      eval(decLogits)
      let fullLogits = model(tokensFull, cache: nil)
      eval(fullLogits)

      let preGot = preLogits[0, -1, 0 ..< 8].asArray(Float.self)
      let decGot = decLogits[0, -1, 0 ..< 8].asArray(Float.self)
      let fullLast = fullLogits[0, -1, 0 ..< 8].asArray(Float.self)

      // Exact Python `mlx_vlm.models.mistral_large3` (deepseek_v3/language.py) CPU reference logits (seed 7001).
      Self.assertClose(
        preGot,
        [0.1774592, 0.1043581, 0.1761318, 0.1134554, -0.3393494, 0.1298254, -0.0993207, 0.0094609],
        "mistral_large3 prefill")
      Self.assertClose(
        decGot,
        [0.3670101, -0.5026749, 0.467504, 0.1660663, 0.189213, 0.4764236, 0.0809011, -0.0424765],
        "mistral_large3 decode")
      Self.assertClose(decGot, fullLast, tol: 1e-4, "mistral_large3 absorbed decode vs full")

      // Verify Mistral-native weight key remapping, e_score_correction_bias synthesis, and kv_b_proj absorption.
      var nativeWeights: [String: MLXArray] = [
        "tok_embeddings.weight": MLXArray.zeros([32, 16]),
        "norm.weight": MLXArray.ones([16]),
        "output.weight": MLXArray.zeros([32, 16]),
        "layers.0.attention_norm.weight": MLXArray.ones([16]),
        "layers.0.attention.wkv_b.weight": MLXArray.ones([2 * 8, 8]),
        "layers.0.feed_forward.w1.weight": MLXArray.ones([24, 16]),
        "layers.1.gate.weight": MLXArray.zeros([4, 16]),
        "vision_encoder.patch_conv.weight": MLXArray.zeros([4, 3, 2, 2]),
      ]
      for e in 0 ..< 4 {
        nativeWeights["layers.1.experts.\(e).w1.weight"] = MLXArray.ones([12, 16])
        nativeWeights["layers.1.experts.\(e).w2.weight"] = MLXArray.ones([16, 12])
        nativeWeights["layers.1.experts.\(e).w3.weight"] = MLXArray.ones([12, 16])
      }
      let san = model.sanitize(weights: nativeWeights)
      #expect(san["vision_encoder.patch_conv.weight"] == nil)
      #expect(san["model.embed_tokens.weight"]?.shape == [32, 16])
      #expect(san["model.layers.0.input_layernorm.weight"]?.shape == [16])
      #expect(san["model.layers.0.self_attn.embed_q.weight"]?.shape == [2, 8, 4])
      #expect(san["model.layers.0.self_attn.unembed_out.weight"]?.shape == [2, 4, 8])
      #expect(san["model.layers.0.mlp.gate_proj.weight"]?.shape == [24, 16])
      #expect(san["model.layers.1.mlp.gate.e_score_correction_bias"]?.shape == [4])
      #expect(san["model.layers.1.mlp.switch_mlp.gate_proj.weight"]?.shape == [4, 12, 16])
    }
  }
}
