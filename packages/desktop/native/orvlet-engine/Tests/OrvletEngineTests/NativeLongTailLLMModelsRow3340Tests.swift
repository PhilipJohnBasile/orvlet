// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Pure-CPU parity and on-disk checkpoint schema tests for Row 3340
// (`specs/orvlet-engine-longtail-llms.md`):
// - Exact Python `mlx_lm` / `mlx_vlm` / `k2_horizon_mlx.py` forward parity (prefill + 1-token
//   decode + full-vs-cached equivalence) for all 18 non-Raon families (19 test cases including
//   both HF and legacy OLMo).
// - Real on-disk checkpoint `config.json` + safetensors header schema verification (metadata-only,
//   zero weight materialization) across local checkpoints under `ORVLET_LOCAL_MODELS_DIR`.

import Foundation
import MLX
import MLXLLM
import MLXLMCommon
import MLXNN
import Testing
@testable import OrvletEngine

@Suite struct NativeLongTailLLMModelsRow3340Tests {
  // MARK: - Deterministic Helpers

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

  private static func fillDeterministic(
    _ model: Module, baseSeed: UInt32, isNemotron: Bool = false
  ) throws -> Int {
    let flat = model.parameters().flattened().sorted { $0.0 < $1.0 }
    var updates: [String: MLXArray] = [:]
    let normSuffixes = [
      "norm.weight", "layernorm.weight", "ln_1.weight", "ln_2.weight", "ln_f.weight",
      "norm_1.weight", "norm_2.weight", "norm_f.weight", "ln.weight",
      "output_norm.weight", "final_layernorm.weight",
    ]
    for (idx, (key, value)) in flat.enumerated() {
      var tensor = lcgTensor(shape: value.shape, seed: baseSeed &+ UInt32(idx) &* 997)
      if normSuffixes.contains(where: { key.hasSuffix($0) }) {
        if !isNemotron {
          tensor = tensor + Float(1.0)
        }
      } else if key.hasSuffix("quant_key_scale") || key.hasSuffix("quant_value_scale") {
        tensor = MLXArray(Float(0.05))
      }
      updates[key] = tensor
    }
    try model.update(parameters: ModuleParameters.unflattened(updates), verify: .all)
    eval(model)
    return flat.count
  }

  private static func assertClose(
    _ actual: [Float], _ expected: [Float], tol: Float = 1e-4, _ label: String
  ) {
    #expect(actual.count == expected.count, "\(label): count mismatch \(actual.count) vs \(expected.count)")
    var maxDiff: Float = 0
    for (a, e) in zip(actual, expected) {
      maxDiff = max(maxDiff, abs(a - e))
    }
    #expect(maxDiff <= tol, "\(label): maxDiff \(maxDiff) > \(tol); actual=\(actual) expected=\(expected)")
  }

  private static func runParityCase(
    modelType: String,
    config: [String: Any],
    seed: UInt32,
    expectedParams: Int,
    expectedPre: [Float],
    expectedDec: [Float],
    isNemotron: Bool = false,
    checkFullEquiv: Bool = true,
    tol: Float = 1e-4
  ) async throws {
    let data = try JSONSerialization.data(withJSONObject: config)
    try await Device.withDefaultDevice(.cpu) {
      let model = try await LLMTypeRegistry.shared.createModel(configuration: data, modelType: modelType)
      let count = try fillDeterministic(model as Module, baseSeed: seed, isNemotron: isNemotron)
      #expect(count == expectedParams, "\(modelType): expected \(expectedParams) params, got \(count)")

      let tokensPre = MLXArray([Int32(1), 5, 12, 3, 7, 2], [1, 6])
      let tokensDec = MLXArray([Int32(9)], [1, 1])
      let tokensFull = MLXArray([Int32(1), 5, 12, 3, 7, 2, 9], [1, 7])

      let cache = try model.newCache(parameters: nil)
      let preLogits = model(tokensPre, cache: cache)
      eval(preLogits)
      let decLogits = model(tokensDec, cache: cache)
      eval(decLogits)

      let preGot = preLogits[0, -1, 0 ..< 8].asArray(Float.self)
      let decGot = decLogits[0, 0, 0 ..< 8].asArray(Float.self)
      assertClose(preGot, expectedPre, tol: tol, "\(modelType) prefill")
      assertClose(decGot, expectedDec, tol: tol, "\(modelType) decode")

      if checkFullEquiv {
        let fullLogits = model(tokensFull, cache: nil)
        eval(fullLogits)
        let fullLast = fullLogits[0, -1, 0 ..< 8].asArray(Float.self)
        assertClose(decGot, fullLast, tol: tol, "\(modelType) decode vs uncached full")
      }
    }
  }

  // MARK: - Registration & ModelFit Coverage

  @Test func registersAll19LongTailModelTypesInRegistriesAndModelFit() async throws {
    await NativePopularModelFamiliesRegistration.registerAll()

    let allTypes = [
      "internlm3", "minicpm3", "youtu_llm", "mellum", "exaone", "olmo", "nemotron", "k2_horizon",
      "telechat3", "klear", "afm7", "nemotron_nas", "nemotron-nas", "dbrx", "phi3small",
      "phixtral", "talkie", "hrm_text", "xing4_0",
    ]
    for family in allTypes {
      #expect(NativeModelFamilies.language.contains(family), "Missing \(family) in NativeModelFamilies.language")
      #expect(NativeModelFamilies.registered(family), "Missing \(family) in NativeModelFamilies.registered")
      #expect(await LLMTypeRegistry.shared.contains(family), "Missing \(family) in LLMTypeRegistry")
    }

    // Verify special KVCacheGeometry schedules (afm7, nemotron-nas, hrm_text, xing4_0, dbrx, phixtral)
    let afmGeom = try KVCacheGeometry(config: [
      "model_type": "afm7", "vocab_size": 32, "hidden_dim": 16, "num_layers": 10,
      "num_kv_reuse_layers": 4, "num_heads": 2, "num_kv_heads": 1,
    ])
    #expect(afmGeom.fullAttentionLayers == 6 && afmGeom.refusesQuantizedKV == true)

    let nasGeom = try KVCacheGeometry(config: [
      "model_type": "nemotron-nas", "hidden_size": 16, "num_hidden_layers": 3,
      "num_attention_heads": 2, "max_position_embeddings": 128,
      "block_configs": [
        ["attention": ["no_op": false, "replace_with_linear": false, "n_heads_in_group": 2]],
        ["attention": ["no_op": true, "replace_with_linear": false]],
        ["attention": ["no_op": false, "replace_with_linear": true]],
      ],
    ])
    #expect(nasGeom.fullAttentionLayers == 1 && nasGeom.refusesQuantizedKV == true)

    let hrmGeom = try KVCacheGeometry(config: [
      "model_type": "hrm_text", "hidden_size": 16, "num_hidden_layers": 2,
      "num_attention_heads": 2, "num_key_value_heads": 1, "head_dim": 8,
      "max_position_embeddings": 2048, "H_cycles": 2, "L_cycles": 3,
    ])
    #expect(hrmGeom.fullAttentionLayers == 16 && hrmGeom.refusesQuantizedKV == true)

    let xingGeom = try KVCacheGeometry(config: [
      "model_type": "xing4_0", "hidden_size": 16, "num_hidden_layers": 4,
      "num_attention_heads": 2, "num_key_value_heads": 2, "kv_lora_rank": 8,
      "qk_nope_head_dim": 4, "qk_rope_head_dim": 4, "v_head_dim": 4,
      "max_position_embeddings": 128,
    ])
    #expect(xingGeom.sharedLatentBytesPerLayer == UInt64((8 + 4) * 2) && xingGeom.refusesQuantizedKV == true)

    let dbrxGeom = try KVCacheGeometry(config: [
      "model_type": "dbrx", "vocab_size": 32, "d_model": 16, "n_layers": 2, "n_heads": 2,
      "attn_config": ["kv_n_heads": 1, "clip_qkv": 4.0, "rope_theta": 10000.0],
    ])
    #expect(dbrxGeom.fullAttentionLayers == 2 && dbrxGeom.kvHeads == 1 && dbrxGeom.headDim == 8)

    let phixGeom = try KVCacheGeometry(config: [
      "model_type": "phixtral", "num_vocab": 32, "model_dim": 16, "num_heads": 2, "num_layers": 2,
    ])
    #expect(phixGeom.fullAttentionLayers == 2 && phixGeom.kvHeads == 2 && phixGeom.headDim == 8)
  }

  // MARK: - Pure-CPU Python Parity: 8 On-Disk Families (9 cases including dual OLMo)

  @Test func onDiskEightFamiliesMatchPythonReferenceOnCPU() async throws {
    await NativePopularModelFamiliesRegistration.registerAll()

    // 1. internlm3 (with DynamicNTKScalingRoPE!)
    // Note: DynamicNTKScalingRoPE recomputes base from total seqLen (6 vs 7), so cached decode
    // with offset=6 uses seqLen=7 (identical to full seqLen=7 for token 7's query, while cached
    // prefix keys used seqLen=6 during prefill -> checkFullEquiv: false when dynamic base shifts).
    try await Self.runParityCase(
      modelType: "internlm3",
      config: [
        "model_type": "internlm3", "hidden_size": 16, "num_hidden_layers": 2, "intermediate_size": 24,
        "num_attention_heads": 2, "num_key_value_heads": 1, "rms_norm_eps": 1e-5, "vocab_size": 32,
        "bias": false, "qkv_bias": false, "max_position_embeddings": 4, "rope_theta": 50_000_000.0,
        "rope_scaling": ["factor": 6.0, "rope_type": "dynamic"] as [String: Any], "tie_word_embeddings": false,
      ],
      seed: 10001, expectedParams: 21,
      expectedPre: [-0.1521945, -0.1986042, 0.2336969, 0.0802487, 0.0753717, -0.4027634, 0.5970115, -0.3393023],
      expectedDec: [-0.1819892, 0.0064308, -0.2689486, 0.0931592, 0.4329463, -0.1218355, 0.1461393, 0.0610214],
      checkFullEquiv: false)

    // 2. minicpm3
    try await Self.runParityCase(
      modelType: "minicpm3",
      config: [
        "model_type": "minicpm3", "hidden_size": 16, "dim_model_base": 8, "num_hidden_layers": 2,
        "intermediate_size": 24, "num_attention_heads": 2, "num_key_value_heads": 2, "rms_norm_eps": 1e-5,
        "vocab_size": 32, "q_lora_rank": 12, "qk_nope_head_dim": 4, "qk_rope_head_dim": 4,
        "kv_lora_rank": 8, "scale_depth": 1.4, "scale_emb": 12.0, "max_position_embeddings": 32,
        "rope_theta": 1_000_000.0, "tie_word_embeddings": false,
        "rope_scaling": [
          "type": "longrope", "original_max_position_embeddings": 32,
          "short_factor": [1.1, 1.5], "long_factor": [1.1, 1.5],
        ] as [String: Any],
      ],
      seed: 11001, expectedParams: 27,
      expectedPre: [0.0530418, -0.1153177, -0.0136162, 0.1293437, 0.1257868, -0.0508977, 0.1927461, -0.0477518],
      expectedDec: [0.1141048, 0.1534524, -0.0052407, 0.0674517, -0.0144879, 0.0609788, -0.028976, -0.0046657])

    // 3. youtu_llm
    try await Self.runParityCase(
      modelType: "youtu_llm",
      config: [
        "model_type": "youtu_llm", "vocab_size": 32, "hidden_size": 16, "intermediate_size": 24,
        "num_hidden_layers": 2, "num_attention_heads": 2, "num_key_value_heads": 2, "kv_lora_rank": 8,
        "q_lora_rank": 12, "qk_rope_head_dim": 4, "qk_nope_head_dim": 4, "v_head_dim": 8,
        "max_position_embeddings": 128, "rms_norm_eps": 1e-6, "rope_theta": 1_600_000.0,
        "rope_traditional": true, "tie_word_embeddings": true,
        "rope_scaling": ["type": "yarn", "factor": 1.0, "mscale_all_dim": 0] as [String: Any],
      ],
      seed: 12001, expectedParams: 26,
      expectedPre: [-0.1559853, 0.2812446, 0.7917162, -0.3475477, 0.1665532, -0.0186304, 0.1588949, 0.3091159],
      expectedDec: [0.0547766, 0.210152, 0.203584, -0.2576655, 0.1816125, 0.0155772, 0.1993334, 0.0820374])

    // 4. mellum
    try await Self.runParityCase(
      modelType: "mellum",
      config: [
        "model_type": "mellum", "hidden_size": 16, "num_hidden_layers": 2, "intermediate_size": 24,
        "num_attention_heads": 2, "num_key_value_heads": 1, "head_dim": 8, "num_experts": 4,
        "num_experts_per_tok": 2, "moe_intermediate_size": 12, "rms_norm_eps": 1e-6, "vocab_size": 32,
        "tie_word_embeddings": false, "max_position_embeddings": 128, "norm_topk_prob": true,
        "sliding_window": 4, "layer_types": ["sliding_attention", "full_attention"],
        "rope_parameters": [
          "full_attention": [
            "rope_type": "yarn", "rope_theta": 500_000.0, "factor": 4.0,
            "original_max_position_embeddings": 8, "beta_fast": 32.0, "beta_slow": 1.0,
          ] as [String: Any],
          "sliding_attention": ["rope_type": "default", "rope_theta": 500_000.0] as [String: Any],
        ] as [String: Any],
      ],
      seed: 13001, expectedParams: 27,
      expectedPre: [-0.2244312, -0.1446183, 0.2408764, 0.2281952, 0.3002744, -0.1175293, -0.1573319, 0.3225361],
      expectedDec: [-0.2679345, -0.0077636, 0.0768108, -0.0247437, 0.3292404, 0.1152737, 0.0652843, 0.3442437])

    // 5. exaone
    try await Self.runParityCase(
      modelType: "exaone",
      config: [
        "model_type": "exaone", "hidden_size": 16, "num_layers": 2, "intermediate_size": 24,
        "num_attention_heads": 2, "num_key_value_heads": 1, "head_dim": 8, "vocab_size": 32,
        "rope_theta": 1_000_000.0, "layer_norm_epsilon": 1e-5, "max_position_embeddings": 128,
        "tie_word_embeddings": true,
        "rope_scaling": [
          "rope_type": "llama3", "factor": 8.0, "low_freq_factor": 1.0, "high_freq_factor": 4.0,
          "original_max_position_embeddings": 32,
        ] as [String: Any],
      ],
      seed: 14001, expectedParams: 20,
      expectedPre: [0.0291778, 0.2082724, 0.811745, -0.3256761, -0.2917959, 0.0058788, 0.1942601, -0.0142278],
      expectedDec: [0.00957, 0.061324, 0.0471279, -0.0014887, 0.3874213, 0.1893815, -0.331932, -0.4676259])

    // 6. nemotron (LayerNorm1P -> isNemotron: true)
    try await Self.runParityCase(
      modelType: "nemotron",
      config: [
        "model_type": "nemotron", "hidden_size": 16, "hidden_act": "relu2", "num_hidden_layers": 2,
        "intermediate_size": 24, "num_attention_heads": 2, "num_key_value_heads": 1, "head_dim": 8,
        "norm_eps": 1e-5, "vocab_size": 32, "max_position_embeddings": 128, "partial_rotary_factor": 0.5,
        "rope_theta": 10000.0, "tie_word_embeddings": false,
      ],
      seed: 15001, expectedParams: 24,
      expectedPre: [0.1846181, -0.257008, 0.4395559, 0.3900332, 0.1060044, -0.2102852, -0.0940672, -0.0186609],
      expectedDec: [0.061577, 0.2144285, 0.322185, -0.1065378, 0.1387669, -0.1708316, 0.1132059, 0.2906293],
      isNemotron: true)

    // 7. k2_horizon (GroupRMSNorm + decoupled head_dim)
    try await Self.runParityCase(
      modelType: "k2_horizon",
      config: [
        "model_type": "k2_horizon", "hidden_size": 16, "num_hidden_layers": 2, "intermediate_size": 24,
        "num_attention_heads": 4, "num_key_value_heads": 2, "head_dim": 8, "rms_norm_eps": 1e-6,
        "vocab_size": 32, "max_position_embeddings": 128, "rope_theta": 10_000_000.0,
        "layernorm_num_groups": 2, "tie_word_embeddings": false,
      ],
      seed: 16001, expectedParams: 21,
      expectedPre: [-0.0425043, 0.0599205, -0.435941, 0.2833996, 0.1088447, 0.0696045, 0.4890673, -0.3194408],
      expectedDec: [-0.159057, 0.1357516, 0.2306115, -0.1806616, 0.2789732, 0.0566036, -0.1011525, -0.0963701])

    // 8a. olmo (legacy ai2-olmo schema)
    try await Self.runParityCase(
      modelType: "olmo",
      config: [
        "model_type": "olmo", "d_model": 16, "n_layers": 2, "mlp_hidden_size": 48, "n_heads": 2,
        "vocab_size": 32, "embedding_size": 32, "rope_theta": 10000.0, "rope_traditional": false,
        "weight_tying": true,
      ],
      seed: 17001, expectedParams: 9,
      expectedPre: [0.3145849, 0.1744686, 0.7772077, 0.0219408, -0.0758781, -0.1927263, 0.2036846, 0.1174627],
      expectedDec: [0.1870384, 0.3213184, -0.4082921, -0.0977251, -0.2969352, -0.050741, -0.0721664, 0.0581025])

    // 8b. olmo (HF OlmoForCausalLM schema matching allenai--OLMo-1B-hf)
    try await Self.runParityCase(
      modelType: "olmo",
      config: [
        "model_type": "olmo", "hidden_size": 16, "num_hidden_layers": 2, "intermediate_size": 24,
        "num_attention_heads": 2, "num_key_value_heads": 2, "vocab_size": 32, "rope_theta": 10000.0,
        "clip_qkv": 0.5, "tie_word_embeddings": true,
      ],
      seed: 17501, expectedParams: 15,
      expectedPre: [0.2558633, 0.2490232, 0.595035, 0.1346051, -0.274731, 0.0553018, 0.3013144, -0.1489938],
      expectedDec: [-0.2279622, -0.2728066, 0.3149959, -0.1180202, -0.5044901, 0.0026394, 0.2573693, -0.4479063])
  }

  // MARK: - Pure-CPU Python Parity: 10 Additional mlx_lm / mlx_vlm Long-Tail Families

  @Test func additionalTenLongTailFamiliesMatchPythonReferenceOnCPU() async throws {
    await NativePopularModelFamiliesRegistration.registerAll()

    // 9. telechat3
    try await Self.runParityCase(
      modelType: "telechat3",
      config: [
        "model_type": "telechat3", "hidden_size": 16, "intermediate_size": 24, "max_position_embeddings": 128,
        "num_attention_heads": 2, "num_hidden_layers": 2, "num_key_value_heads": 1, "rms_norm_eps": 1e-6,
        "vocab_size": 32, "rope_theta": 100_000.0, "tie_word_embeddings": false,
      ],
      seed: 18001, expectedParams: 21,
      expectedPre: [-0.2799699, 0.1222652, 0.3479533, 0.0814667, -0.4362811, 0.031528, -0.0491406, 0.2154967],
      expectedDec: [-0.0742426, -0.1036717, 0.2468144, -0.1944846, -0.3823105, 0.1200225, 0.217357, 0.3725354])

    // 10. klear
    try await Self.runParityCase(
      modelType: "klear",
      config: [
        "model_type": "klear", "hidden_size": 16, "num_hidden_layers": 2, "intermediate_size": 24,
        "num_attention_heads": 2, "attention_bias": false, "mlp_only_layers": [0], "num_experts": 4,
        "num_experts_per_tok": 2, "decoder_sparse_step": 1, "n_shared_experts": 1, "moe_intermediate_size": 12,
        "rms_norm_eps": 1e-6, "vocab_size": 32, "num_key_value_heads": 1, "rope_theta": 10000.0,
        "max_position_embeddings": 128, "norm_topk_prob": true,
      ],
      seed: 19001, expectedParams: 32,
      expectedPre: [0.1351865, 0.08843, 0.0387293, -0.5302187, -0.3873277, 0.1811136, -0.2377536, 0.1689154],
      expectedDec: [0.0457631, -0.0861734, -0.1099611, -0.043866, -0.130722, 0.280327, -0.0702137, -0.014445])

    // 11. afm7
    try await Self.runParityCase(
      modelType: "afm7",
      config: [
        "model_type": "afm7", "vocab_size": 32, "hidden_dim": 16, "num_layers": 3, "num_kv_reuse_layers": 1,
        "num_heads": 2, "num_kv_heads": 1, "hidden_dim_scale_factor": 2.0, "rope_theta": 50000.0, "rms_norm_eps": 1e-5,
      ],
      seed: 20001, expectedParams: 32,
      expectedPre: [-0.2397114, 0.1387739, 0.7512563, 0.2088605, 0.0877551, 0.249407, 0.2309234, 0.108613],
      expectedDec: [-0.3214301, 0.2289332, 0.2412505, 0.1023907, -0.1537901, 0.071313, 0.2567464, 0.114522])

    // 12. nemotron_nas (and verify nemotron-nas alias)
    let nasCfg: [String: Any] = [
      "model_type": "nemotron-nas", "hidden_size": 16, "num_hidden_layers": 3, "num_attention_heads": 2,
      "rms_norm_eps": 1e-5, "vocab_size": 32, "rope_theta": 10000.0, "max_position_embeddings": 128,
      "tie_word_embeddings": false,
      "block_configs": [
        [
          "attention": ["no_op": false, "replace_with_linear": false, "n_heads_in_group": 2] as [String: Any],
          "ffn": ["no_op": false, "replace_with_linear": false, "ffn_mult": 1.0] as [String: Any],
        ],
        [
          "attention": ["no_op": true, "replace_with_linear": false] as [String: Any],
          "ffn": ["no_op": false, "replace_with_linear": true] as [String: Any],
        ],
        [
          "attention": ["no_op": false, "replace_with_linear": false, "n_heads_in_group": 1] as [String: Any],
          "ffn": ["no_op": true, "replace_with_linear": false] as [String: Any],
        ],
      ],
    ]
    try await Self.runParityCase(
      modelType: "nemotron_nas", config: nasCfg, seed: 21001, expectedParams: 19,
      expectedPre: [-0.0415467, -0.1265777, -0.1253817, 0.234873, -0.0610914, -0.1537361, -0.0160813, 0.0024999],
      expectedDec: [0.2681615, -0.1263317, 0.1988683, -0.283884, 0.0757007, -0.0226611, -0.0032055, -0.0394576])

    // 13. dbrx
    try await Self.runParityCase(
      modelType: "dbrx",
      config: [
        "model_type": "dbrx", "vocab_size": 32, "d_model": 16, "n_layers": 2, "n_heads": 2,
        "attn_config": ["kv_n_heads": 1, "clip_qkv": 4.0, "rope_theta": 10000.0] as [String: Any],
        "ffn_config": ["ffn_hidden_size": 12, "moe_num_experts": 4, "moe_top_k": 2] as [String: Any],
      ],
      seed: 22001, expectedParams: 37,
      expectedPre: [0.1901251, 0.4938209, -0.2563704, -0.4480444, 0.0268317, -0.47359, -0.2411923, 0.4630661],
      expectedDec: [0.2648817, -0.1866034, -0.3299025, -0.0342547, 0.1111989, -0.2574025, 0.0901074, 0.0963808])

    // 14. phi3small (block-sparse + dense alternating; boolean causal mask applied via
    // where(mask, scores, -inf) rather than upstream mlx_lm's `scores + bool_mask` which leaks
    // future tokens during prefill and breaks prefill+decode == full equivalence)
    try await Self.runParityCase(
      modelType: "phi3small",
      config: [
        "model_type": "phi3small", "hidden_size": 16, "dense_attention_every_n_layers": 2,
        "ff_intermediate_size": 24, "gegelu_limit": 20.0, "num_hidden_layers": 2,
        "num_attention_heads": 2, "layer_norm_epsilon": 1e-5, "vocab_size": 32,
        "num_key_value_heads": 1, "mup_attn_multiplier": 1.0, "mup_use_scaling": true,
        "mup_embedding_multiplier": 10.0, "mup_width_multiplier": 2.0,
        "rope_embedding_base": 1_000_000.0, "rope_position_scale": 1.0,
        "blocksparse_block_size": 32, "blocksparse_num_local_blocks": 2, "blocksparse_vert_stride": 2,
      ],
      seed: 23001, expectedParams: 27,
      expectedPre: [-0.0915968, -0.0403202, 0.4610857, -0.259325, 0.0335713, 0.0148038, 0.0277872, 0.0875261],
      expectedDec: [0.1114822, -0.1494081, 0.0184879, -0.0119107, 0.1187359, 0.0469731, -0.0279646, 0.0380348])

    // 15. phixtral
    try await Self.runParityCase(
      modelType: "phixtral",
      config: [
        "model_type": "phixtral", "num_vocab": 32, "model_dim": 16, "num_heads": 2,
        "num_layers": 2, "rotary_dim": 4, "num_experts_per_tok": 2, "num_local_experts": 4,
      ],
      seed: 24001, expectedParams: 27,
      expectedPre: [-0.3399895, 0.2997842, -0.3806717, -0.0989154, -0.2008048, 0.0051482, -0.1403972, -0.1743134],
      expectedDec: [-0.3341405, 0.1557192, -0.1696168, -0.1243501, -0.266513, -0.1497119, -0.2747072, -0.2935069])

    // 16. talkie
    try await Self.runParityCase(
      modelType: "talkie",
      config: [
        "model_type": "talkie", "hidden_size": 16, "num_hidden_layers": 2, "num_attention_heads": 2,
        "head_dim": 8, "intermediate_size": 24, "vocab_size": 32, "rope_theta": 1_000_000.0,
        "max_position_embeddings": 128,
      ],
      seed: 25001, expectedParams: 25,
      expectedPre: [0.0050716, -0.0010764, -0.0051682, -0.0116155, -0.0003047, -0.0132453, 0.0144356, -0.0026264],
      expectedDec: [-0.0138828, 0.0102274, 0.000846, -0.0123898, -0.00949, 0.0161296, 0.0048026, 0.0128648])

    // 17. hrm_text
    try await Self.runParityCase(
      modelType: "hrm_text",
      config: [
        "model_type": "hrm_text", "vocab_size": 32, "hidden_size": 16, "intermediate_size": 24,
        "num_hidden_layers": 1, "num_attention_heads": 2, "num_key_value_heads": 1, "head_dim": 8,
        "max_position_embeddings": 128, "rms_norm_eps": 1e-6, "rope_theta": 10000.0,
        "H_cycles": 2, "L_cycles": 2, "L_bp_cycles": [1], "embedding_scale": 4.0, "prefix_lm": false,
        "tie_word_embeddings": false,
      ],
      seed: 26001, expectedParams: 19,
      expectedPre: [-0.207831, 0.1433147, 0.0033305, -0.0369493, 0.1709484, 0.0500755, -0.0202544, 0.0732452],
      expectedDec: [0.3851309, -0.0278507, -0.2349128, 0.4830169, -0.1627111, 0.2271051, 0.1654187, -0.2579679])

    // 18. xing4_0
    try await Self.runParityCase(
      modelType: "xing4_0",
      config: [
        "model_type": "xing4_0", "vocab_size": 32, "hidden_size": 16, "intermediate_size": 24,
        "moe_intermediate_size": 12, "num_hidden_layers": 2, "num_attention_heads": 2, "num_key_value_heads": 2,
        "n_shared_experts": 1, "n_routed_experts": 4, "routed_scaling_factor": 1.0, "kv_lora_rank": 8,
        "q_lora_rank": 12, "norm_topk_prob": true, "max_position_embeddings": 128, "rms_norm_eps": 1e-6,
        "topk_group": 1, "num_experts_per_tok": 2, "first_k_dense_replace": 1, "n_group": 1,
        "qk_rope_head_dim": 4, "qk_nope_head_dim": 4, "v_head_dim": 4, "rope_theta": 10000.0,
        "hc_mult": 2, "hc_sinkhorn_iters": 5, "hc_eps": 1e-6,
        "mhc_h_res_clamp_min": -30.0, "mhc_h_res_clamp_max": 30.0,
      ],
      seed: 27001, expectedParams: 46,
      expectedPre: [0.3565689, 0.1770484, 0.7081727, 0.1853349, 0.1762815, -0.0666569, -0.0695458, -0.0506306],
      expectedDec: [-0.334852, 0.2187849, -0.2259397, -0.1937097, 0.0515329, -0.0825287, 0.2079574, -0.1008919])
  }

  // MARK: - On-Disk Safetensors Header & Config Schema Parity (Metadata Only, Zero GPU Load)

  /// Reads ONLY the JSON header of every `*.safetensors` shard in `directory` (never loads tensor payloads).
  private static func readSafetensorsHeaderShapes(in directory: URL) throws -> [String: [Int]] {
    let files = try FileManager.default.contentsOfDirectory(at: directory, includingPropertiesForKeys: nil)
      .filter { $0.pathExtension == "safetensors" }
      .sorted { $0.lastPathComponent < $1.lastPathComponent }
    var shapes: [String: [Int]] = [:]
    for file in files {
      let handle = try FileHandle(forReadingFrom: file)
      defer { try? handle.close() }
      guard let lenData = try handle.read(upToCount: 8), lenData.count == 8 else { continue }
      let headerLen = lenData.withUnsafeBytes { $0.load(as: UInt64.self).littleEndian }
      guard let headerData = try handle.read(upToCount: Int(headerLen)),
        let json = try JSONSerialization.jsonObject(with: headerData) as? [String: Any]
      else { continue }
      for (key, value) in json where key != "__metadata__" {
        if let meta = value as? [String: Any], let shape = meta["shape"] as? [Int] {
          shapes[key] = shape
        }
      }
    }
    return shapes
  }

  /// Derives the expected tensor key -> shape manifest of a lazily-constructed MLX model under
  /// an optional MLX affine quantization recipe without materializing or quantizing any weight data.
  private static func expectedQuantizedManifest(
    for model: Module, quantization: [String: Any]?
  ) -> [String: [Int]] {
    let defaultBits = (quantization?["bits"] as? Int)
    let defaultGroup = (quantization?["group_size"] as? Int)
    let quantizablePaths: Set<String> = Set(
      model.namedModules().compactMap { path, mod in
        (mod is Linear || mod is Embedding || mod is SwitchLinear) ? path : nil
      }
    )

    var manifest: [String: [Int]] = [:]
    for (key, array) in model.parameters().flattened() {
      let shape = array.shape
      if let defaultBits, let defaultGroup, key.hasSuffix(".weight") {
        let modPath = String(key.dropLast(".weight".count))
        if quantizablePaths.contains(modPath) {
          let override = quantization?[modPath] as? [String: Any]
          let bits = (override?["bits"] as? Int) ?? defaultBits
          let group = (override?["group_size"] as? Int) ?? defaultGroup
          let inDim = shape.last!
          if inDim % group == 0 {
            var qShape = shape
            qShape[qShape.count - 1] = (inDim * bits) / 32
            var sShape = shape
            sShape[sShape.count - 1] = inDim / group
            manifest[key] = qShape
            manifest["\(modPath).scales"] = sShape
            manifest["\(modPath).biases"] = sShape
            continue
          }
        }
      }
      manifest[key] = shape
    }
    return manifest
  }

  @Test func verifiesAllEightOnDiskCheckpointsConfigAndSafetensorsHeaders() async throws {
    await NativePopularModelFamiliesRegistration.registerAll()

    guard let modelsDir = ProcessInfo.processInfo.environment["ORVLET_LOCAL_MODELS_DIR"],
      !modelsDir.isEmpty
    else {
      // Local models directory not configured; skip cleanly.
      return
    }
    let root = URL(fileURLWithPath: modelsDir, isDirectory: true)
    guard FileManager.default.fileExists(atPath: root.path) else {
      // Local models directory not mounted; skip cleanly.
      return
    }

    // Confirm JetBrains--Mellum-4b-base is standard `llama` (already natively supported).
    let mellumBaseCfg = root.appendingPathComponent("JetBrains--Mellum-4b-base/config.json")
    if FileManager.default.fileExists(atPath: mellumBaseCfg.path) {
      let data = try Data(contentsOf: mellumBaseCfg)
      let json = try #require(JSONSerialization.jsonObject(with: data) as? [String: Any])
      #expect((json["model_type"] as? String) == "llama")
      #expect(await NativeModelReadiness.assess(data, hasProcessor: false).loader == .language)
    }

    struct CheckpointSpec {
      let folder: String
      let registeredModelType: String
      let normalizeModelTypeTo: String?
      let dropTiedLmHeadOnDisk: Bool
      let expectedTensorCount: Int
    }

    let specs: [CheckpointSpec] = [
      .init(folder: "mlx-community--internlm3-8b-instruct-4bit", registeredModelType: "internlm3",
            normalizeModelTypeTo: nil, dropTiedLmHeadOnDisk: false, expectedTensorCount: 1111),
      .init(folder: "mlx-community--MiniCPM3-4B-4bit", registeredModelType: "minicpm3",
            normalizeModelTypeTo: nil, dropTiedLmHeadOnDisk: false, expectedTensorCount: 1743),
      .init(folder: "mlx-community--Youtu-LLM-2B-4bit", registeredModelType: "youtu_llm",
            normalizeModelTypeTo: "youtu_llm", dropTiedLmHeadOnDisk: true, expectedTensorCount: 903),
      .init(folder: "mlx-community--Mellum2-12B-A2.5B-Instruct-4bit", registeredModelType: "mellum",
            normalizeModelTypeTo: nil, dropTiedLmHeadOnDisk: false, expectedTensorCount: 791),
      .init(folder: "mlx-community--EXAONE-3.5-2.4B-Instruct-4bit", registeredModelType: "exaone",
            normalizeModelTypeTo: nil, dropTiedLmHeadOnDisk: false, expectedTensorCount: 694),
      .init(folder: "allenai--OLMo-1B-hf", registeredModelType: "olmo",
            normalizeModelTypeTo: nil, dropTiedLmHeadOnDisk: false, expectedTensorCount: 113),
      .init(folder: "abenzerps--K2-Horizon-3.7B-MLX-4bit", registeredModelType: "k2_horizon",
            normalizeModelTypeTo: nil, dropTiedLmHeadOnDisk: false, expectedTensorCount: 835),
      .init(folder: "mlx-community--Nemotron-Mini-4B-Instruct-4bit-mlx", registeredModelType: "nemotron",
            normalizeModelTypeTo: nil, dropTiedLmHeadOnDisk: false, expectedTensorCount: 712),
    ]

    for spec in specs {
      let dir = root.appendingPathComponent(spec.folder, isDirectory: true)
      guard FileManager.default.fileExists(atPath: dir.path) else {
        Issue.record("Expected on-disk checkpoint missing: \(dir.path)")
        continue
      }
      let rawData = try Data(contentsOf: dir.appendingPathComponent("config.json"))
      var cfgDict = try #require(JSONSerialization.jsonObject(with: rawData) as? [String: Any])

      // Verify ModelFit & readiness on the untouched on-disk config.json.
      _ = try KVCacheGeometry(config: cfgDict)
      let rawReadiness = await NativeModelReadiness.assess(rawData, hasProcessor: false)
      #expect(rawReadiness.loader == .language, "\(spec.folder): readiness failed: \(rawReadiness.reason)")

      let modelData: Data
      if let normType = spec.normalizeModelTypeTo {
        cfgDict["model_type"] = normType
        modelData = try JSONSerialization.data(withJSONObject: cfgDict)
        _ = try KVCacheGeometry(config: cfgDict)
        let normReadiness = await NativeModelReadiness.assess(modelData, hasProcessor: false)
        #expect(normReadiness.loader == .language, "\(spec.folder) (\(normType)): \(normReadiness.reason)")
      } else {
        modelData = rawData
      }

      var diskShapes = try Self.readSafetensorsHeaderShapes(in: dir)
      #expect(diskShapes.count == spec.expectedTensorCount,
              "\(spec.folder): expected \(spec.expectedTensorCount) safetensors keys, got \(diskShapes.count)")

      if spec.dropTiedLmHeadOnDisk {
        // Youtu-LLM-2B-4bit sets tie_word_embeddings=true while keeping lm_head.{weight,scales,biases};
        // NativeYoutuLLMModel.sanitize drops them when tied.
        diskShapes.removeValue(forKey: "lm_head.weight")
        diskShapes.removeValue(forKey: "lm_head.scales")
        diskShapes.removeValue(forKey: "lm_head.biases")
      }

      try await Device.withDefaultDevice(.cpu) {
        let model = try await LLMTypeRegistry.shared.createModel(
          configuration: modelData, modelType: spec.registeredModelType)
        let quantCfg = (cfgDict["quantization"] as? [String: Any])
          ?? (cfgDict["quantization_config"] as? [String: Any])
        let expectedShapes = Self.expectedQuantizedManifest(for: model as Module, quantization: quantCfg)

        let missingInModel = Set(diskShapes.keys).subtracting(expectedShapes.keys).sorted()
        let extraInModel = Set(expectedShapes.keys).subtracting(diskShapes.keys).sorted()
        #expect(missingInModel.isEmpty, "\(spec.folder): disk keys missing in Swift model: \(missingInModel.prefix(10))")
        #expect(extraInModel.isEmpty, "\(spec.folder): extra keys in Swift model: \(extraInModel.prefix(10))")

        var shapeMismatches: [String] = []
        for (k, diskShape) in diskShapes {
          if let expShape = expectedShapes[k], expShape != diskShape {
            shapeMismatches.append("\(k): disk=\(diskShape) model=\(expShape)")
          }
        }
        #expect(shapeMismatches.isEmpty, "\(spec.folder): shape mismatches: \(shapeMismatches.prefix(10))")
      }
    }
  }
}
