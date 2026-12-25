// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import MLXLLM
import MLXLMCommon
import MLXNN
import Testing
@testable import OrvletEngine

@Suite struct NativeErnie55MoeTests {
  /// Exact official `baidu/ERNIE-5.5-Flash-Preview` config geometry (43 layers: 37 HCA + 6 MLA-DSA).
  private static let officialConfigJSON = """
  {
    "activation_situ_beta": 4.0,
    "activation_situ_linear_beta": 25.0,
    "add_full_attention_sink_bias": true,
    "architectures": ["Ernie5_5_MoeForCausalLM"],
    "attention_bias": false,
    "compress_ratios": [
      128,128,128,128,128,128,128,-2,
      128,128,128,128,128,128,-2,
      128,128,128,128,128,128,-2,
      128,128,128,128,128,128,-2,
      128,128,128,128,128,128,-2,
      128,128,128,128,128,128,-2
    ],
    "compress_rope_theta": 160000.0,
    "enable_hyper_connections": true,
    "first_k_dense_replace": 1,
    "hc_eps": 1e-06,
    "hc_mult": 4,
    "hc_sinkhorn_iters": 20,
    "head_dim": 512,
    "hidden_act": "situ",
    "hidden_size": 4096,
    "hybrid_mla_attention": "mqa_dsa",
    "hybrid_mla_kv_lora_rank": 512,
    "hybrid_mla_num_attention_heads": 64,
    "hybrid_mla_num_key_value_heads": 64,
    "hybrid_mla_q_lora_rank": 1024,
    "hybrid_mla_qk_nope_head_dim": 192,
    "hybrid_mla_qk_rope_head_dim": 64,
    "hybrid_mla_v_head_dim": 256,
    "index_head_dim": 128,
    "index_n_heads": 64,
    "index_topk": 2048,
    "intermediate_size": 14336,
    "kv_lora_rank": 512,
    "latent_moe_use_norm": true,
    "max_position_embeddings": 1048576,
    "model_type": "ernie5_5_moe",
    "moe_intermediate_size": 2048,
    "moe_latent_size": 2048,
    "moe_split_feature_routing": true,
    "multimax": "lm_head",
    "n_group": 1,
    "n_routed_experts": 512,
    "n_shared_experts": 1,
    "norm_topk_prob": true,
    "num_attention_heads": 64,
    "num_experts_per_tok": 10,
    "num_hidden_layers": 43,
    "num_key_value_heads": 1,
    "o_groups": 8,
    "o_lora_rank": 1024,
    "q_lora_rank": 1024,
    "qk_nope_head_dim": 448,
    "qk_rope_head_dim": 64,
    "qk_norm_type": "per_head",
    "rms_norm_eps": 1e-06,
    "rope_scaling": {
      "beta_fast": 32,
      "beta_slow": 1,
      "factor": 16,
      "original_max_position_embeddings": 65536,
      "type": "yarn"
    },
    "rope_theta": 8000000,
    "routed_scaling_factor": 3.0,
    "routed_scaling_factor_learnable": true,
    "scoring_func": "sigmoid",
    "sliding_window": 128,
    "tie_word_embeddings": false,
    "topk_group": 1,
    "use_gated_attn": true,
    "use_qk_norm": true,
    "use_vha_attention": true,
    "vocab_size": 201216
  }
  """

  /// Miniature 2-layer hybrid config: layer 0 = HCA (ratio 2, window 2) + Dense SiTU MLP;
  /// layer 1 = MLA-DSA (-2, window 2, index_topk 2) + 4-expert top-2 Split-Feature Latent-MoE.
  private static let miniConfigJSON = """
  {
    "model_type": "ernie5_5_moe",
    "vocab_size": 32,
    "hidden_size": 16,
    "num_hidden_layers": 2,
    "num_attention_heads": 4,
    "num_key_value_heads": 1,
    "head_dim": 8,
    "q_lora_rank": 8,
    "kv_lora_rank": 8,
    "qk_nope_head_dim": 4,
    "qk_rope_head_dim": 4,
    "o_groups": 2,
    "o_lora_rank": 4,
    "sliding_window": 2,
    "compress_ratios": [2, -2],
    "hybrid_mla_num_attention_heads": 4,
    "hybrid_mla_q_lora_rank": 8,
    "hybrid_mla_kv_lora_rank": 8,
    "hybrid_mla_qk_nope_head_dim": 4,
    "hybrid_mla_qk_rope_head_dim": 4,
    "hybrid_mla_v_head_dim": 6,
    "index_n_heads": 2,
    "index_head_dim": 8,
    "index_topk": 2,
    "max_position_embeddings": 256,
    "rope_theta": 10000.0,
    "compress_rope_theta": 10000.0,
    "rope_scaling": {
      "factor": 2,
      "original_max_position_embeddings": 64,
      "beta_fast": 32,
      "beta_slow": 1,
      "type": "yarn"
    },
    "rms_norm_eps": 1e-6,
    "enable_hyper_connections": true,
    "hc_mult": 4,
    "hc_sinkhorn_iters": 20,
    "hc_eps": 1e-6,
    "intermediate_size": 24,
    "moe_intermediate_size": 12,
    "moe_latent_size": 8,
    "n_routed_experts": 4,
    "n_shared_experts": 1,
    "num_experts_per_tok": 2,
    "first_k_dense_replace": 1,
    "routed_scaling_factor": 3.0,
    "routed_scaling_factor_learnable": true,
    "moe_split_feature_routing": true,
    "latent_moe_use_norm": true,
    "norm_topk_prob": true,
    "scoring_func": "sigmoid",
    "n_group": 1,
    "topk_group": 1,
    "hidden_act": "situ",
    "activation_situ_beta": 4.0,
    "activation_situ_linear_beta": 25.0,
    "use_qk_norm": true,
    "qk_norm_type": "per_head",
    "use_vha_attention": true,
    "vha_rank": 2,
    "use_gated_attn": true,
    "add_full_attention_sink_bias": true,
    "multimax": "lm_head",
    "tie_word_embeddings": false
  }
  """

  @Test func admitsOfficialConfigAndRefusesInvalidVariants() throws {
    let config = try JSONDecoder.json5().decode(
      NativeErnie55MoeConfiguration.self, from: Data(Self.officialConfigJSON.utf8))
    #expect(config.numHiddenLayers == 43)
    #expect(config.hiddenSize == 4096)
    #expect(config.vocabSize == 201_216)
    #expect(config.hcMult == 4)
    #expect(config.hcSinkhornIters == 20)
    #expect(config.nRoutedExperts == 512)
    #expect(config.numExpertsPerTok == 10)
    #expect(config.moeLatentSize == 2048)
    #expect(config.vhaRank == 16)

    let dsaLayers = (0..<config.numHiddenLayers).filter { config.isDSALayer($0) }
    #expect(dsaLayers == [7, 14, 21, 28, 35, 42])
    let hcaLayers = (0..<config.numHiddenLayers).filter { !config.isDSALayer($0) }
    #expect(hcaLayers.count == 37)

    // Fail-closed checks: unsupported activation, non-power-of-two indexer width, invalid o_groups.
    let badAct = Self.miniConfigJSON.replacingOccurrences(of: #""hidden_act": "situ""#, with: #""hidden_act": "silu""#)
    #expect(throws: CoreFailure.self) {
      _ = try JSONDecoder.json5().decode(NativeErnie55MoeConfiguration.self, from: Data(badAct.utf8))
    }
    let badIdxDim = Self.miniConfigJSON.replacingOccurrences(of: #""index_head_dim": 8"#, with: #""index_head_dim": 12"#)
    #expect(throws: CoreFailure.self) {
      _ = try JSONDecoder.json5().decode(NativeErnie55MoeConfiguration.self, from: Data(badIdxDim.utf8))
    }
    let badOGroups = Self.miniConfigJSON.replacingOccurrences(of: #""o_groups": 2"#, with: #""o_groups": 3"#)
    #expect(throws: CoreFailure.self) {
      _ = try JSONDecoder.json5().decode(NativeErnie55MoeConfiguration.self, from: Data(badOGroups.utf8))
    }
  }

  @Test func verifiesExactCPUMathPrimitivesAgainstReference() {
    Device.withDefaultDevice(.cpu) {
      // 1. SiTU-GLU (`beta=4.0, linear_beta=25.0`, bounded by <= 100.0).
      let g = MLXArray([Float(-3.0), -0.5, 0.0, 1.5, 20.0])
      let u = MLXArray([Float(-40.0), -2.0, 0.5, 3.0, 100.0])
      let situActual = NativeErnie55MoeMath.situGLU(gate: g, up: u, beta: 4.0, linearBeta: 25.0)
        .asArray(Float.self)
      let situExpected: [Float] = [2.7762957, 0.3747873, 0.0, 3.4990268, 99.9238586]
      for (a, e) in zip(situActual, situExpected) {
        #expect(abs(a - e) < 1e-4, "SiTU mismatch: actual=\(a) expected=\(e)")
      }

      // 2. Multimax (all 4 regions: linear low, linear high, quadratic low, quadratic high).
      let logits = MLXArray([Float(-5.0), -1.0, 0.5, 3.0, 8.0])
      let ranges = MLXArray([Float(-2.0), 2.0, -3.0, 4.0])
      let ts = MLXArray([Float(0.5), -0.25, 0.1, -0.05])
      let mmActual = NativeErnie55MoeMath.multimax(logits, ranges: ranges, ts: ts).asArray(Float.self)
      let mmExpected: [Float] = [-3.1, -1.0, 0.5, 2.75, 5.7]
      for (a, e) in zip(mmActual, mmExpected) {
        #expect(abs(a - e) < 1e-5, "Multimax mismatch: actual=\(a) expected=\(e)")
      }

      // 3. Split-feature sigmoid routing (`sigmoid(l0) + sigmoid(l1)`, bias selection-only, per-expert scale).
      let xR = MLXArray([Float(0.5), -0.3, 0.8, -0.2], [1, 4])
      let w0 = MLXArray([Float(1.0), 0.0, -1.0, 0.5, -0.5, 1.0, 0.2, 0.0,
                         0.2, 0.3, 0.4, 0.5, -1.0, -1.0, 0.0, 0.2], [4, 4])
      let w1 = MLXArray([Float(0.1), 0.8, 0.2, -0.4, 0.9, -0.2, 0.7, 0.1,
                         -0.3, 0.1, -0.5, 0.6, 0.4, 0.5, 0.6, 0.7], [4, 4])
      let bias = MLXArray([Float(0.0), 0.5, -0.3, 0.8])
      let scale = MLXArray([Float(2.5), 3.0, 3.5, 4.0])
      let routed = NativeErnie55MoeMath.splitFeatureRoute(
        x: xR, weight0: w0, weight1: w1, bias: bias, scale: scale, topK: 2, renormalize: true)
      let rIds = routed.indices.asArray(Int32.self)
      let rWeights = routed.weights.asArray(Float.self)
      let routedPairs = Dictionary(uniqueKeysWithValues: zip(rIds, rWeights))
      #expect(Set(rIds) == Set([1, 3]))
      #expect(abs((routedPairs[3] ?? 0) - 1.901036) < 1e-5)
      #expect(abs((routedPairs[1] ?? 0) - 1.574223) < 1e-5)

      // 4. mHC RMS factor places `rms_eps` OUTSIDE `sqrt` (`1 / (sqrt(mean) + rms_eps)`),
      // separating it from `rsqrt(mean + rms_eps)` at large `rms_eps = 0.5`, and Sinkhorn comb is doubly stochastic.
      let residual = MLXArray([Float](repeating: 0, count: 16).enumerated().map { idx, _ in
        Float((idx % 5) - 2) * 0.4
      }, [1, 1, 4, 4])
      let fn = MLXArray((0..<(24 * 16)).map { Float(($0 % 7) - 3) * 0.05 }, [24, 16])
      let hcScale = MLXArray([Float(1.0), 1.0, 1.0])
      let hcBase = MLXArray([Float](repeating: 0.05, count: 24))
      let res = NativeErnie55MoeMath.mhcPre(
        residual: residual, fn: fn, scale: hcScale, base: hcBase,
        rmsEps: 0.5, hcEps: 1e-6, postAlpha: 2.0, iters: 20)
      let comb = res.comb.reshaped(4, 4)
      let rowSums = comb.sum(axis: -1).asArray(Float.self)
      let colSums = comb.sum(axis: -2).asArray(Float.self)
      for s in rowSums + colSums {
        #expect(abs(s - 1.0) < 1e-4, "Sinkhorn matrix must be doubly stochastic, got sum=\(s)")
      }
      // Verify `rms_eps` outside sqrt differs from inside sqrt (`NativeDeepseekV4Math.hcPreGraph`).
      let wrongInside = NativeDeepseekV4Math.hcPreGraph(
        x: residual, fn: fn, base: hcBase, scale: hcScale, eps: 1e-6, iters: 20, normEps: 0.5)
      let postDiff = abs(res.post - wrongInside.post).max().item(Float.self)
      #expect(postDiff > 1e-3, "ERNIE 5.5 mHC must keep rms_eps outside sqrt (diff=\(postDiff))")

      // 5. VHA PostMix `M = I + V @ U^T`: zero U/V is exact identity; non-zero mixes heads exactly.
      let o = MLXArray([Float(1), 2, 3, 4, 5, 6], [1, 1, 3, 2])
      let vhaU = MLXArray([Float(1), 0, 2, 1, 0, -1], [3, 2])
      let vhaV = MLXArray([Float(0.5), 0.25, -0.5, 0.5, 0.25, 0.0], [3, 2])
      let mixed = NativeErnie55MoeMath.vhaPostMix(o: o, u: vhaU, v: vhaV)
      let m = MLXArray.eye(3, dtype: .float32) + matmul(vhaV, vhaU.transposed())
      let expectedMix = matmul(m, o)
      #expect(abs(mixed - expectedMix).max().item(Float.self) < 1e-6)

      // 6. Orthonormal Walsh-Hadamard transform is an involution `H(H(x)) == x` and norm-preserving on D=128.
      let vec128 = MLXArray((0..<128).map { Float($0 % 11) - 5.0 }, [1, 128])
      let h1 = NativeErnie55MoeMath.orthonormalWalshHadamard(vec128)
      let h2 = NativeErnie55MoeMath.orthonormalWalshHadamard(h1)
      #expect(abs(h2 - vec128).max().item(Float.self) < 1e-4)
      let normIn = (vec128 * vec128).sum().item(Float.self)
      let normOut = (h1 * h1).sum().item(Float.self)
      #expect(abs(normIn - normOut) < 1e-3)

      // 7. Leading NeoX split-half partial RoPE leaves trailing dimensions untouched.
      let qIdx = MLXArray([Float(1), 2, 3, 4, 9, 10, 11, 12], [1, 1, 1, 8])
      let cosT = MLXArray([Float(0.0), 1.0], [1, 1, 1, 2])
      let sinT = MLXArray([Float(1.0), 0.0], [1, 1, 1, 2])
      let rot = NativeErnie55MoeMath.applyLeadingNeoXPartialRoPE(qIdx, cos: cosT, sin: sinT, dimensions: 4)
        .asArray(Float.self)
      // Pair (0, 2): (1*0 - 3*1, 1*1 + 3*0) = (-3, 1); Pair (1, 3): (2*1 - 4*0, 2*0 + 4*1) = (2, 4); tail unchanged.
      let rotExpected: [Float] = [-3, 2, 1, 4, 9, 10, 11, 12]
      for (a, e) in zip(rot, rotExpected) {
        #expect(abs(a - e) < 1e-6)
      }
    }
  }

  @Test func verifiesFullMiniatureHybridPrefillDecodeRollbackAndSanitizeOnCPU() throws {
    try Device.withDefaultDevice(.cpu) {
      let config = try JSONDecoder.json5().decode(
        NativeErnie55MoeConfiguration.self, from: Data(Self.miniConfigJSON.utf8))
      let model = NativeErnie55MoeModel(config)

      // Build deterministic raw Hugging Face checkpoint keys (exact `baidu/ERNIE-5.5-Flash-Preview` schema)
      // including `[in, out]` mHC weights, separate `alpha_{pre,post,res}`, unfused `experts.{0..3}.w{1,2,3}`,
      // `linear_o_group_proj`, `softmax_offset`, `vha_postmix_{U,V}`, `mhc_contract.*`, `lm_head.multimax_*`,
      // and bundled `model.mtp.*` draft weights that must be stripped cleanly.
      var seed: UInt64 = 0x55E5_3368
      func detArray(_ shape: [Int], scale: Float = 0.08) -> MLXArray {
        let count = shape.reduce(1, *)
        var vals: [Float] = []
        vals.reserveCapacity(count)
        for _ in 0..<count {
          seed = seed &* 6364136223846793005 &+ 1442695040888963407
          let u = Float(Int32(bitPattern: UInt32(truncatingIfNeeded: seed >> 33))) / Float(Int32.max)
          vals.append(u * scale)
        }
        return MLXArray(vals, shape)
      }

      var raw: [String: MLXArray] = [:]
      raw["model.embed_tokens.weight"] = detArray([32, 16], scale: 0.2)
      raw["lm_head.weight"] = detArray([32, 16], scale: 0.2)
      raw["model.norm.weight"] = MLXArray.ones([16])
      raw["model.lm_head.multimax_ranges"] = MLXArray([Float(-1.5), 1.5, -2.5, 2.5])
      raw["model.lm_head.multimax_ts"] = MLXArray([Float(0.1), -0.1, 0.02, -0.02])
      raw["model.mhc_contract.hc_head_fn"] = detArray([64, 4], scale: 0.05)  // [in, out] HF layout
      raw["model.mhc_contract.hc_head_base"] = detArray([4], scale: 0.05)
      raw["model.mhc_contract.hc_head_scale"] = MLXArray([Float(0.5)])
      // Bundled draft tensor that sanitize must strip.
      raw["model.mtp.0.embed_proj.weight"] = detArray([16, 16])

      for l in 0..<2 {
        let p = "model.layers.\(l)"
        raw["\(p).input_layernorm.weight"] = MLXArray.ones([16])
        raw["\(p).post_attention_layernorm.weight"] = MLXArray.ones([16])
        for hc in ["self_attention_hyper_connection", "mlp_hyper_connection"] {
          raw["\(p).\(hc).mapping_proj.weight"] = detArray([64, 24], scale: 0.05)  // [in, out] HF layout
          raw["\(p).\(hc).bias"] = detArray([24], scale: 0.05)
          raw["\(p).\(hc).alpha_pre"] = MLXArray([Float(0.6)])
          raw["\(p).\(hc).alpha_post"] = MLXArray([Float(0.7)])
          raw["\(p).\(hc).alpha_res"] = MLXArray([Float(0.8)])
        }
      }

      // Layer 0: HCA (ratio 2) + Dense SiTU MLP.
      raw["model.layers.0.self_attn.linear_q_down_proj.weight"] = detArray([8, 16])
      raw["model.layers.0.self_attn.q_layernorm.weight"] = MLXArray.ones([8])
      raw["model.layers.0.self_attn.linear_q_up_proj.weight"] = detArray([32, 8])
      raw["model.layers.0.self_attn.linear_kv_proj.weight"] = detArray([8, 16])
      raw["model.layers.0.self_attn.kv_layernorm.weight"] = MLXArray.ones([8])
      raw["model.layers.0.self_attn.core_attention.attn_sink"] = detArray([4], scale: 0.1)
      raw["model.layers.0.self_attn.core_attention.compressor.linear_wkv.weight"] = detArray([8, 16])
      raw["model.layers.0.self_attn.core_attention.compressor.linear_wgate.weight"] = detArray([8, 16])
      raw["model.layers.0.self_attn.core_attention.compressor.ape"] = detArray([2, 8], scale: 0.05)
      raw["model.layers.0.self_attn.core_attention.compressor.norm.weight"] = MLXArray.ones([8])
      raw["model.layers.0.self_attn.vha_postmix_U"] = detArray([4, 2], scale: 0.1)
      raw["model.layers.0.self_attn.vha_postmix_V"] = detArray([4, 2], scale: 0.1)
      raw["model.layers.0.self_attn.linear_o_group_proj"] = detArray([8, 16])
      raw["model.layers.0.self_attn.gate_proj.weight"] = detArray([8, 8])
      raw["model.layers.0.self_attn.o_proj.weight"] = detArray([16, 8])
      raw["model.layers.0.mlp.gate_proj.weight"] = detArray([24, 16])
      raw["model.layers.0.mlp.up_proj.weight"] = detArray([24, 16])
      raw["model.layers.0.mlp.down_proj.weight"] = detArray([16, 24])

      // Layer 1: MLA-DSA (-2) + Split-Feature Latent-MoE.
      raw["model.layers.1.self_attn.q_a_proj.weight"] = detArray([8, 16])
      raw["model.layers.1.self_attn.q_a_layernorm.weight"] = MLXArray.ones([8])
      raw["model.layers.1.self_attn.q_b_proj.weight"] = detArray([32, 8])
      raw["model.layers.1.self_attn.kv_a_proj_with_mqa.weight"] = detArray([12, 16])
      raw["model.layers.1.self_attn.kv_a_layernorm.weight"] = MLXArray.ones([8])
      raw["model.layers.1.self_attn.kv_b_proj.weight"] = detArray([40, 8])
      raw["model.layers.1.self_attn.gate_proj.weight"] = detArray([24, 8])
      raw["model.layers.1.self_attn.o_proj.weight"] = detArray([16, 24])
      raw["model.layers.1.self_attn.vha_postmix_U"] = detArray([4, 2], scale: 0.1)
      raw["model.layers.1.self_attn.vha_postmix_V"] = detArray([4, 2], scale: 0.1)
      raw["model.layers.1.self_attn.core_attention.softmax_offset"] = detArray([4], scale: 0.1)
      raw["model.layers.1.self_attn.core_attention.indexer.wq_b.weight"] = detArray([16, 8])
      raw["model.layers.1.self_attn.core_attention.indexer.wk.weight"] = detArray([8, 16])
      raw["model.layers.1.self_attn.core_attention.indexer.k_norm.weight"] = MLXArray.ones([8])
      raw["model.layers.1.self_attn.core_attention.indexer.k_norm.bias"] = MLXArray.zeros([8])
      raw["model.layers.1.self_attn.core_attention.indexer.weights_proj.weight"] = detArray([2, 16])
      raw["model.layers.1.block_sparse_moe.gate.weight"] = detArray([4, 16])
      raw["model.layers.1.block_sparse_moe.gate.weight_1"] = detArray([4, 16])
      raw["model.layers.1.block_sparse_moe.gate.routed_scaling_factor_param"] = MLXArray([Float(2.8), 3.0, 3.1, 2.9])
      raw["model.layers.1.block_sparse_moe.e_score_correction_bias"] = detArray([4], scale: 0.05)
      raw["model.layers.1.block_sparse_moe.fc1_latent_proj.weight"] = detArray([8, 16])
      raw["model.layers.1.block_sparse_moe.latent_norm.weight"] = MLXArray.ones([8])
      raw["model.layers.1.block_sparse_moe.fc2_latent_proj.weight"] = detArray([16, 8])
      raw["model.layers.1.block_sparse_moe.shared_experts.w1.weight"] = detArray([12, 16])
      raw["model.layers.1.block_sparse_moe.shared_experts.w3.weight"] = detArray([12, 16])
      raw["model.layers.1.block_sparse_moe.shared_experts.w2.weight"] = detArray([16, 12])
      for e in 0..<4 {
        raw["model.layers.1.block_sparse_moe.experts.\(e).w1.weight"] = detArray([12, 8])
        raw["model.layers.1.block_sparse_moe.experts.\(e).w3.weight"] = detArray([12, 8])
        raw["model.layers.1.block_sparse_moe.experts.\(e).w2.weight"] = detArray([8, 12])
      }

      let sanitized = model.sanitize(weights: raw)
      #expect(!sanitized.keys.contains { $0.hasPrefix("model.mtp.") })
      try model.update(parameters: ModuleParameters.unflattened(sanitized), verify: .all)

      // Prefill 5 tokens (exceeds sliding_window=2 + index_topk=2 so both HCA compressor & DSA indexer top-k execute!),
      // then decode 2 tokens one at a time and compare against a single 7-token uncached forward pass.
      let promptTokens = MLXArray([Int32(1), 5, 11, 3, 19], [1, 5])
      let step1Token = MLXArray([Int32(7)], [1, 1])
      let step2Token = MLXArray([Int32(23)], [1, 1])
      let fullTokens = concatenated([promptTokens, step1Token, step2Token], axis: 1)

      let cache = try model.newCache(parameters: nil)
      #expect(cache[0] is NativeDeepseekV4Cache)
      #expect(cache[1] is NativeErnie55DSACache)

      let prefillLogits = model(promptTokens, cache: cache)
      MLX.eval(prefillLogits)
      #expect(prefillLogits.shape == [1, 5, 32])

      // Verify Universal Prompt Checkpoint capture & bit-exact rollback across hybrid HCA + MLA-DSA caches.
      let plan = try #require(NativeUniversalPromptCheckpoints.Plan.inspect(cache))
      #expect(plan.snapshotPaths.count == 1)    // layer 0 HCA NativeDeepseekV4Cache
      #expect(plan.appendOnlyPaths.count == 1)  // layer 1 MLA-DSA NativeErnie55DSACache

      let snap0 = try #require((cache[0] as? TransactionalPromptLeaf)?.capturePromptSnapshot(at: 5))
      let endCheckpoint = NativeUniversalPromptCheckpoints.Checkpoint(
        position: 5, snapshots: [CachePath(layer: 0, leaf: 0): snap0], pinned: true)

      let decode1 = model(step1Token, cache: cache)
      let decode2 = model(step2Token, cache: cache)
      MLX.eval(decode1, decode2)

      // Compare cached continuation against full 7-token uncached forward pass.
      let fullLogits = model(fullTokens, cache: nil)
      MLX.eval(fullLogits)
      let diff1 = abs(fullLogits[0..., 5..<6, 0...] - decode1).max().item(Float.self)
      let diff2 = abs(fullLogits[0..., 6..<7, 0...] - decode2).max().item(Float.self)
      #expect(diff1 < 1e-4, "Prefill+decode1 parity drift: \(diff1)")
      #expect(diff2 < 1e-4, "Prefill+decode2 parity drift: \(diff2)")

      // Roll back live cache atomically from position 7 -> 5 and re-decode step1 + step2.
      let leafMap = CachePath.map(cache)
      let prep0 = try #require((leafMap[CachePath(layer: 0, leaf: 0)] as? TransactionalPromptLeaf)?
        .prepareRestore(endCheckpoint.snapshots[CachePath(layer: 0, leaf: 0)], at: 5))
      let prep1 = try #require((leafMap[CachePath(layer: 1, leaf: 0)] as? TransactionalPromptLeaf)?
        .prepareRestore(nil, at: 5))
      #expect(prep0.apply())
      #expect(prep1.apply())
      #expect(cache[0].offset == 5)
      #expect(cache[1].offset == 5)

      let replay1 = model(step1Token, cache: cache)
      let replay2 = model(step2Token, cache: cache)
      MLX.eval(replay1, replay2)
      let rbDiff1 = abs(replay1 - decode1).max().item(Float.self)
      let rbDiff2 = abs(replay2 - decode2).max().item(Float.self)
      #expect(rbDiff1 == 0, "Rollback step1 must be bit-exact, got \(rbDiff1)")
      #expect(rbDiff2 == 0, "Rollback step2 must be bit-exact, got \(rbDiff2)")
    }
  }

  @Test func pricesOfficial43LayerCacheGeometryAndRegistersInLLMTypeRegistry() async throws {
    await NativePopularModelFamiliesRegistration.registerAll()
    #expect(NativeModelFamilies.registered("ernie5_5_moe"))
    #expect(NativeModelFamilies.language.contains("ernie5_5_moe"))
    #expect(await LLMTypeRegistry.shared.contains("ernie5_5_moe"))

    let created = try await LLMTypeRegistry.shared.createModel(
      configuration: Data(Self.miniConfigJSON.utf8), modelType: "ernie5_5_moe")
    #expect(created is NativeErnie55MoeModel)

    let obj = try #require(
      JSONSerialization.jsonObject(with: Data(Self.officialConfigJSON.utf8)) as? [String: Any])
    let geom = try KVCacheGeometry(config: obj)
    #expect(geom.layers == 43)
    #expect(geom.fullAttentionLayers == 6)
    #expect(geom.slidingLayers == 37)
    #expect(geom.slidingWindow == 128)
    let expectedKV: UInt64 = 6912    // 6 * (512 + 64) * 2
    let expectedPool: UInt64 = 1832  // 37 * (512 * 2 / 128) + 6 * (128 * 2)
    #expect(geom.kvBytesPerToken == expectedKV)
    #expect(geom.compressedPoolBytesPerToken == expectedPool)
    #expect(geom.kvBytesPerToken + geom.compressedPoolBytesPerToken == 8744)
    #expect(geom.refusesQuantizedKV == true)
  }
}
