// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Native MLX Swift decoder for Baidu ERNIE 5.5 Flash (`ernie5_5_moe`,
// `Ernie5_5_MoeForCausalLM`, Row 3368).
// Grounded in `baidu/ERNIE-5.5-Flash-Preview` (`config.json`, BF16 safetensors
// headers) and `baidu/vLLM-ERNIE` (`Apache-2.0`, `src/vllm_ernie/models/ernie5_5/`).
// Governing specification: `specs/ernie55-moe-architecture.md`.

import Foundation
import MLX
import MLXLLM
import MLXLMCommon
import MLXNN

// MARK: - Configuration

struct NativeErnie55MoeConfiguration: Codable, Sendable {
  let modelType: String
  let vocabSize: Int
  let hiddenSize: Int
  let numHiddenLayers: Int
  let numAttentionHeads: Int
  let numKeyValueHeads: Int
  let headDim: Int
  let qLoraRank: Int
  let kvLoraRank: Int
  let qkNopeHeadDim: Int
  let qkRopeHeadDim: Int
  let oGroups: Int
  let oLoraRank: Int
  let slidingWindow: Int
  let compressRatios: [Int]

  let hybridMlaNumAttentionHeads: Int
  let hybridMlaQLoraRank: Int
  let hybridMlaKvLoraRank: Int
  let hybridMlaQkNopeHeadDim: Int
  let hybridMlaQkRopeHeadDim: Int
  let hybridMlaVHeadDim: Int

  let indexNHeads: Int
  let indexHeadDim: Int
  let indexTopk: Int

  let maxPositionEmbeddings: Int
  let ropeTheta: Float
  let compressRopeTheta: Float
  let ropeScalingFactor: Double
  let ropeScalingOriginalMax: Int
  let ropeScalingBetaFast: Float
  let ropeScalingBetaSlow: Float

  let rmsNormEps: Float
  let enableHyperConnections: Bool
  let hcMult: Int
  let hcSinkhornIters: Int
  let hcEps: Float

  let intermediateSize: Int
  let moeIntermediateSize: Int
  let moeLatentSize: Int
  let nRoutedExperts: Int
  let nSharedExperts: Int
  let numExpertsPerTok: Int
  let firstKDenseReplace: Int
  let routedScalingFactor: Float
  let routedScalingFactorLearnable: Bool
  let moeSplitFeatureRouting: Bool
  let latentMoeUseNorm: Bool
  let normTopkProb: Bool
  let scoringFunc: String
  let nGroup: Int
  let topkGroup: Int

  let hiddenAct: String
  let activationSituBeta: Float
  let activationSituLinearBeta: Float

  let useQkNorm: Bool
  let qkNormType: String
  let useVhaAttention: Bool
  let vhaRank: Int
  let useGatedAttn: Bool
  let addFullAttentionSinkBias: Bool
  let multimax: String?
  let tieWordEmbeddings: Bool

  init(from decoder: Decoder) throws {
    let c = try decoder.container(keyedBy: AnyCodingKey.self)
    modelType = try c.decodeIfPresent(String.self, forKey: AnyCodingKey("model_type")) ?? "ernie5_5_moe"
    vocabSize = try c.decode(Int.self, forKey: AnyCodingKey("vocab_size"))
    hiddenSize = try c.decode(Int.self, forKey: AnyCodingKey("hidden_size"))
    numHiddenLayers = try c.decode(Int.self, forKey: AnyCodingKey("num_hidden_layers"))
    numAttentionHeads = try c.decode(Int.self, forKey: AnyCodingKey("num_attention_heads"))
    numKeyValueHeads = try c.decodeIfPresent(Int.self, forKey: AnyCodingKey("num_key_value_heads")) ?? 1
    headDim = try c.decodeIfPresent(Int.self, forKey: AnyCodingKey("head_dim")) ?? 512
    qLoraRank = try c.decodeIfPresent(Int.self, forKey: AnyCodingKey("q_lora_rank")) ?? 1024
    kvLoraRank = try c.decodeIfPresent(Int.self, forKey: AnyCodingKey("kv_lora_rank")) ?? 512
    qkRopeHeadDim = try c.decodeIfPresent(Int.self, forKey: AnyCodingKey("qk_rope_head_dim")) ?? 64
    qkNopeHeadDim = try c.decodeIfPresent(Int.self, forKey: AnyCodingKey("qk_nope_head_dim"))
      ?? (headDim - qkRopeHeadDim)
    oGroups = try c.decodeIfPresent(Int.self, forKey: AnyCodingKey("o_groups")) ?? 8
    oLoraRank = try c.decodeIfPresent(Int.self, forKey: AnyCodingKey("o_lora_rank")) ?? 1024
    slidingWindow = try c.decodeIfPresent(Int.self, forKey: AnyCodingKey("sliding_window")) ?? 128
    compressRatios = try c.decodeIfPresent([Int].self, forKey: AnyCodingKey("compress_ratios"))
      ?? Array(repeating: 128, count: numHiddenLayers)

    hybridMlaNumAttentionHeads = try c.decodeIfPresent(
      Int.self, forKey: AnyCodingKey("hybrid_mla_num_attention_heads")) ?? numAttentionHeads
    hybridMlaQLoraRank = try c.decodeIfPresent(
      Int.self, forKey: AnyCodingKey("hybrid_mla_q_lora_rank")) ?? qLoraRank
    hybridMlaKvLoraRank = try c.decodeIfPresent(
      Int.self, forKey: AnyCodingKey("hybrid_mla_kv_lora_rank")) ?? kvLoraRank
    hybridMlaQkNopeHeadDim = try c.decodeIfPresent(
      Int.self, forKey: AnyCodingKey("hybrid_mla_qk_nope_head_dim")) ?? 192
    hybridMlaQkRopeHeadDim = try c.decodeIfPresent(
      Int.self, forKey: AnyCodingKey("hybrid_mla_qk_rope_head_dim")) ?? qkRopeHeadDim
    hybridMlaVHeadDim = try c.decodeIfPresent(
      Int.self, forKey: AnyCodingKey("hybrid_mla_v_head_dim")) ?? 256

    indexNHeads = try c.decodeIfPresent(Int.self, forKey: AnyCodingKey("index_n_heads")) ?? 64
    indexHeadDim = try c.decodeIfPresent(Int.self, forKey: AnyCodingKey("index_head_dim")) ?? 128
    indexTopk = try c.decodeIfPresent(Int.self, forKey: AnyCodingKey("index_topk")) ?? 2048

    maxPositionEmbeddings = try c.decodeIfPresent(
      Int.self, forKey: AnyCodingKey("max_position_embeddings")) ?? 1_048_576
    ropeTheta = try c.decodeIfPresent(Float.self, forKey: AnyCodingKey("rope_theta")) ?? 8_000_000.0
    compressRopeTheta = try c.decodeIfPresent(
      Float.self, forKey: AnyCodingKey("compress_rope_theta")) ?? 160_000.0
    let ropeScaling = try c.decodeIfPresent(
      [String: StringOrNumber].self, forKey: AnyCodingKey("rope_scaling"))
    ropeScalingFactor = Double(ropeScaling?["factor"]?.asFloat() ?? 1.0)
    ropeScalingOriginalMax = Int(ropeScaling?["original_max_position_embeddings"]?.asFloat() ?? 65536)
    ropeScalingBetaFast = ropeScaling?["beta_fast"]?.asFloat() ?? 32.0
    ropeScalingBetaSlow = ropeScaling?["beta_slow"]?.asFloat() ?? 1.0

    rmsNormEps = try c.decodeIfPresent(Float.self, forKey: AnyCodingKey("rms_norm_eps")) ?? 1e-6
    enableHyperConnections = try c.decodeIfPresent(
      Bool.self, forKey: AnyCodingKey("enable_hyper_connections")) ?? true
    hcMult = try c.decodeIfPresent(Int.self, forKey: AnyCodingKey("hc_mult")) ?? 4
    hcSinkhornIters = try c.decodeIfPresent(Int.self, forKey: AnyCodingKey("hc_sinkhorn_iters")) ?? 20
    hcEps = try c.decodeIfPresent(Float.self, forKey: AnyCodingKey("hc_eps")) ?? 1e-6

    intermediateSize = try c.decodeIfPresent(Int.self, forKey: AnyCodingKey("intermediate_size")) ?? 14336
    moeIntermediateSize = try c.decodeIfPresent(Int.self, forKey: AnyCodingKey("moe_intermediate_size")) ?? 2048
    moeLatentSize = try c.decodeIfPresent(Int.self, forKey: AnyCodingKey("moe_latent_size")) ?? 2048
    nRoutedExperts = try c.decodeIfPresent(Int.self, forKey: AnyCodingKey("n_routed_experts")) ?? 512
    nSharedExperts = try c.decodeIfPresent(Int.self, forKey: AnyCodingKey("n_shared_experts")) ?? 1
    numExpertsPerTok = try c.decodeIfPresent(Int.self, forKey: AnyCodingKey("num_experts_per_tok")) ?? 10
    firstKDenseReplace = try c.decodeIfPresent(Int.self, forKey: AnyCodingKey("first_k_dense_replace")) ?? 1
    routedScalingFactor = try c.decodeIfPresent(Float.self, forKey: AnyCodingKey("routed_scaling_factor")) ?? 3.0
    routedScalingFactorLearnable = try c.decodeIfPresent(
      Bool.self, forKey: AnyCodingKey("routed_scaling_factor_learnable")) ?? true
    moeSplitFeatureRouting = try c.decodeIfPresent(
      Bool.self, forKey: AnyCodingKey("moe_split_feature_routing")) ?? true
    latentMoeUseNorm = try c.decodeIfPresent(Bool.self, forKey: AnyCodingKey("latent_moe_use_norm")) ?? true
    normTopkProb = try c.decodeIfPresent(Bool.self, forKey: AnyCodingKey("norm_topk_prob")) ?? true
    scoringFunc = try c.decodeIfPresent(String.self, forKey: AnyCodingKey("scoring_func")) ?? "sigmoid"
    nGroup = try c.decodeIfPresent(Int.self, forKey: AnyCodingKey("n_group")) ?? 1
    topkGroup = try c.decodeIfPresent(Int.self, forKey: AnyCodingKey("topk_group")) ?? 1

    hiddenAct = try c.decodeIfPresent(String.self, forKey: AnyCodingKey("hidden_act")) ?? "situ"
    activationSituBeta = try c.decodeIfPresent(
      Float.self, forKey: AnyCodingKey("activation_situ_beta")) ?? 4.0
    activationSituLinearBeta = try c.decodeIfPresent(
      Float.self, forKey: AnyCodingKey("activation_situ_linear_beta")) ?? 25.0

    useQkNorm = try c.decodeIfPresent(Bool.self, forKey: AnyCodingKey("use_qk_norm")) ?? true
    qkNormType = try c.decodeIfPresent(String.self, forKey: AnyCodingKey("qk_norm_type")) ?? "per_head"
    useVhaAttention = try c.decodeIfPresent(Bool.self, forKey: AnyCodingKey("use_vha_attention")) ?? true
    vhaRank = try c.decodeIfPresent(Int.self, forKey: AnyCodingKey("vha_rank")) ?? 16
    useGatedAttn = try c.decodeIfPresent(Bool.self, forKey: AnyCodingKey("use_gated_attn")) ?? true
    addFullAttentionSinkBias = try c.decodeIfPresent(
      Bool.self, forKey: AnyCodingKey("add_full_attention_sink_bias")) ?? true
    multimax = try c.decodeIfPresent(String.self, forKey: AnyCodingKey("multimax"))
    tieWordEmbeddings = try c.decodeIfPresent(Bool.self, forKey: AnyCodingKey("tie_word_embeddings")) ?? false
    try validate()
  }

  func validate() throws {
    func fail(_ message: String) -> CoreFailure {
      CoreFailure(code: "invalid_model", message: message)
    }
    guard modelType == "ernie5_5_moe" else {
      throw fail("Unsupported ERNIE 5.5 model_type '\(modelType)'.")
    }
    guard vocabSize > 0, hiddenSize > 0, numHiddenLayers > 0, numAttentionHeads > 0,
      numKeyValueHeads == 1, headDim > 0, qLoraRank > 0, oGroups > 0, oLoraRank > 0,
      slidingWindow > 0, maxPositionEmbeddings > 0
    else {
      throw fail("Invalid ERNIE 5.5 core dimensions.")
    }
    guard compressRatios.count >= numHiddenLayers else {
      throw fail("ERNIE 5.5 compress_ratios length must cover num_hidden_layers.")
    }
    guard (numAttentionHeads * headDim).isMultiple(of: oGroups) else {
      throw fail("ERNIE 5.5 num_attention_heads * head_dim must be divisible by o_groups.")
    }
    guard qkRopeHeadDim > 0, qkRopeHeadDim.isMultiple(of: 2), qkRopeHeadDim <= headDim,
      qkNopeHeadDim + qkRopeHeadDim == headDim
    else {
      throw fail("Invalid ERNIE 5.5 HCA rotary head dimensions.")
    }
    guard hybridMlaNumAttentionHeads > 0, hybridMlaQLoraRank > 0, hybridMlaKvLoraRank > 0,
      hybridMlaQkNopeHeadDim > 0, hybridMlaQkRopeHeadDim > 0,
      hybridMlaQkRopeHeadDim.isMultiple(of: 2), hybridMlaVHeadDim > 0
    else {
      throw fail("Invalid ERNIE 5.5 MLA-DSA head dimensions.")
    }
    guard indexNHeads > 0, indexHeadDim > 0, (indexHeadDim & (indexHeadDim - 1)) == 0,
      hybridMlaQkRopeHeadDim <= indexHeadDim, indexTopk > 0
    else {
      throw fail("Invalid ERNIE 5.5 Lightning Indexer geometry (index_head_dim must be a power of two).")
    }
    guard enableHyperConnections, hcMult >= 1, hcSinkhornIters >= 1, hcEps > 0, rmsNormEps > 0 else {
      throw fail("Invalid ERNIE 5.5 mHC parameters.")
    }
    guard hiddenAct == "situ", activationSituBeta > 0, activationSituLinearBeta > 0 else {
      throw fail("ERNIE 5.5 requires hidden_act == 'situ' with positive beta parameters.")
    }
    guard intermediateSize > 0, moeIntermediateSize > 0, moeLatentSize > 0,
      firstKDenseReplace >= 0, firstKDenseReplace <= numHiddenLayers
    else {
      throw fail("Invalid ERNIE 5.5 MLP/MoE dimensions.")
    }
    if firstKDenseReplace < numHiddenLayers {
      guard nRoutedExperts > 0, numExpertsPerTok > 0, numExpertsPerTok <= nRoutedExperts,
        nSharedExperts >= 0, scoringFunc == "sigmoid", nGroup == 1, topkGroup == 1,
        moeSplitFeatureRouting, routedScalingFactorLearnable
      else {
        throw fail("Invalid ERNIE 5.5 split-feature Latent-MoE configuration.")
      }
    }
    if useVhaAttention {
      guard vhaRank > 0 else {
        throw fail("Invalid ERNIE 5.5 VHA rank.")
      }
    }
  }

  func isDSALayer(_ layerIdx: Int) -> Bool {
    layerIdx < compressRatios.count && compressRatios[layerIdx] <= 0
  }

  func compressRatio(layer: Int) -> Int {
    guard layer < compressRatios.count, compressRatios[layer] > 0 else { return 0 }
    return compressRatios[layer]
  }
}

// MARK: - Pure Math Primitives

/// Pure, GPU-free mathematical primitives for ERNIE 5.5 Flash (`ernie5_5_moe`).
/// Every formula matches `baidu/vLLM-ERNIE` (`Apache-2.0`) bit-for-bit in FP32.
enum NativeErnie55MoeMath {
  /// SiTU-GLU (`SituAndMul` in `vllm`):
  /// `((beta * tanh(g / beta) * sigmoid(g)) * (linearBeta * tanh(u / linearBeta))).asType(dtype)`
  static func situGLU(
    gate: MLXArray, up: MLXArray, beta: Float = 4.0, linearBeta: Float = 25.0
  ) -> MLXArray {
    let g = gate.asType(.float32)
    let u = up.asType(.float32)
    let gAct = (MLXArray(beta) * tanh(g / beta)) * sigmoid(g)
    let uAct = MLXArray(linearBeta) * tanh(u / linearBeta)
    return (gAct * uAct).asType(gate.dtype)
  }

  /// ERNIE 5.5 mHC pre step (`baidu/vLLM-ERNIE` `test_mhc.py` `_mhc_pre_ref`):
  /// Uses `1 / (sqrt(mean(x^2)) + rmsEps)` (`rmsEps` OUTSIDE `sqrt`).
  ///
  /// - Parameters:
  ///   - residual: `(B, L, hcMult, hiddenSize)`
  ///   - fn: `((2 + hcMult) * hcMult, hcMult * hiddenSize)`
  ///   - scale: `(3,)` = `[alpha_pre, alpha_post, alpha_res]`
  ///   - base: `((2 + hcMult) * hcMult,)`
  /// - Returns: `(collapsed: (B, L, hiddenSize), post: (B, L, hcMult), comb: (B, L, hcMult, hcMult))`
  static func mhcPre(
    residual: MLXArray,
    fn: MLXArray,
    scale: MLXArray,
    base: MLXArray,
    rmsEps: Float,
    hcEps: Float,
    postAlpha: Float = 2.0,
    iters: Int = 20
  ) -> (collapsed: MLXArray, post: MLXArray, comb: MLXArray) {
    let b = residual.dim(0)
    let l = residual.dim(1)
    let hc = residual.dim(2)
    let h = residual.dim(3)
    let xFlat = residual.reshaped(b, l, hc * h).asType(.float32)
    let rms = sqrt((xFlat * xFlat).mean(axis: -1, keepDims: true)) + MLXArray(rmsEps)
    let mixes = xFlat.matmul(fn.asType(.float32).transposed()) / rms

    let scaleF = scale.asType(.float32)
    let baseF = base.asType(.float32)
    let pre = sigmoid(mixes[.ellipsis, 0..<hc] * scaleF[0] + baseF[0..<hc]) + MLXArray(hcEps)
    let post = sigmoid(mixes[.ellipsis, hc..<(2 * hc)] * scaleF[1] + baseF[hc..<(2 * hc)]) * MLXArray(postAlpha)

    var comb = (mixes[.ellipsis, (2 * hc)...] * scaleF[2] + baseF[(2 * hc)...])
      .reshaped(b, l, hc, hc)
    comb = softmax(comb, axis: -1, precise: true) + MLXArray(hcEps)
    comb = comb / (comb.sum(axis: -2, keepDims: true) + MLXArray(hcEps))
    for _ in 0..<max(iters - 1, 0) {
      comb = comb / (comb.sum(axis: -1, keepDims: true) + MLXArray(hcEps))
      comb = comb / (comb.sum(axis: -2, keepDims: true) + MLXArray(hcEps))
    }

    let collapsed = (pre.expandedDimensions(axis: -1) * residual.asType(.float32))
      .sum(axis: -2)
      .asType(residual.dtype)
    return (collapsed: collapsed, post: post, comb: comb)
  }

  /// ERNIE 5.5 mHC post expansion:
  /// `out_stream[d] = sum_s comb[s, d] * residual[s] + post[d] * sublayerOut` (`comb^T @ residual + post * out`).
  static func mhcPost(
    out: MLXArray, residual: MLXArray, post: MLXArray, comb: MLXArray
  ) -> MLXArray {
    let combResid = comb.asType(.float32).swappedAxes(-1, -2).matmul(residual.asType(.float32))
    return (
      post.asType(.float32).expandedDimensions(axis: -1)
        * out.asType(.float32).expandedDimensions(axis: -2)
        + combResid
    ).asType(out.dtype)
  }

  /// Final mHC contraction (`model.mhc_contract.*`):
  /// Uses `1 / (sqrt(mean(x^2)) + rmsEps)` (`rmsEps` OUTSIDE `sqrt`).
  static func mhcHeadContract(
    residual: MLXArray,
    fn: MLXArray,
    scale: MLXArray,
    base: MLXArray,
    rmsEps: Float,
    hcEps: Float
  ) -> MLXArray {
    let b = residual.dim(0)
    let l = residual.dim(1)
    let hc = residual.dim(2)
    let h = residual.dim(3)
    let xFlat = residual.reshaped(b, l, hc * h).asType(.float32)
    let rms = sqrt((xFlat * xFlat).mean(axis: -1, keepDims: true)) + MLXArray(rmsEps)
    let mixes = xFlat.matmul(fn.asType(.float32).transposed()) / rms
    let coef = sigmoid(mixes * scale.asType(.float32) + base.asType(.float32)) + MLXArray(hcEps)
    return (coef.expandedDimensions(axis: -1) * residual.asType(.float32))
      .sum(axis: -2)
      .asType(residual.dtype)
  }

  /// VHA PostMix (`o[h] <- sum_g M[h, g] * o[g]` where `M = I + V @ U^T`).
  /// - `o`: `(B, L, H, D)`, `u`: `(H, R)`, `v`: `(H, R)`.
  static func vhaPostMix(o: MLXArray, u: MLXArray, v: MLXArray) -> MLXArray {
    let h = u.dim(0)
    let m = MLXArray.eye(h, dtype: .float32)
      + v.asType(.float32).matmul(u.asType(.float32).transposed())
    return m.matmul(o.asType(.float32)).asType(o.dtype)
  }

  /// Split-feature MoE router (`baidu/vLLM-ERNIE` `moe.py` `split_sigmoid_sum` + `_ernie5_5_routing_torch`):
  /// `scores = sigmoid(x @ w0^T) + sigmoid(x @ w1^T)`, select top-k on `scores + bias`,
  /// optionally renormalize selected unbiased scores, then multiply by per-expert `scale[ids]`.
  static func splitFeatureRoute(
    x: MLXArray,
    weight0: MLXArray,
    weight1: MLXArray,
    bias: MLXArray,
    scale: MLXArray,
    topK: Int,
    renormalize: Bool
  ) -> (indices: MLXArray, weights: MLXArray) {
    let xf = x.asType(.float32)
    let l0 = xf.matmul(weight0.asType(.float32).transposed())
    let l1 = xf.matmul(weight1.asType(.float32).transposed())
    let scores = sigmoid(l0) + sigmoid(l1)
    let sel = scores + bias.asType(.float32)
    let k = min(max(1, topK), scores.dim(-1))
    let indices = argPartition(-sel, kth: k - 1, axis: -1)[.ellipsis, 0..<k].asType(.int32)
    var weights = takeAlong(scores, indices, axis: -1)
    if renormalize {
      let denom = maximum(weights.sum(axis: -1, keepDims: true), MLXArray(Float(1e-20)))
      weights = weights / denom
    }
    let expertScale = scale.asType(.float32)[indices]
    weights = weights * expertScale
    return (indices: indices, weights: weights.asType(.float32))
  }

  /// Orthonormal Walsh-Hadamard transform along the last axis (`H_D / sqrt(D)`), where `D` is a power of two.
  static func orthonormalWalshHadamard(_ x: MLXArray) -> MLXArray {
    let d = x.dim(-1)
    precondition(d > 0 && (d & (d - 1)) == 0, "Walsh-Hadamard transform requires a power-of-two width")
    let origShape = x.shape
    let lead = Array(origShape.dropLast())
    var y = x.asType(.float32)
    var step = 1
    while step < d {
      let groups = d / (2 * step)
      y = y.reshaped(lead + [groups, 2, step])
      let a = y[.ellipsis, 0, 0...]
      let b = y[.ellipsis, 1, 0...]
      y = stacked([a + b, a - b], axis: -2).reshaped(origShape)
      step <<= 1
    }
    return (y * MLXArray(1.0 / sqrt(Float(d)))).asType(x.dtype)
  }

  /// Partial NeoX split-half RoPE on the **leading** `dimensions` of the last axis
  /// (pairs `(i, i + dimensions / 2)`), leaving trailing `D - dimensions` unchanged.
  /// Matches `Ernie5_5Indexer` (`is_neox_style=True`, `partial_rotary_factor = rope_dim / head_dim`).
  static func applyLeadingNeoXPartialRoPE(
    _ x: MLXArray, cos: MLXArray, sin: MLXArray, dimensions: Int
  ) -> MLXArray {
    let d = x.dim(-1)
    precondition(dimensions >= 0 && dimensions <= d && dimensions.isMultiple(of: 2))
    let half = dimensions / 2
    let c = cos.asType(x.dtype)
    let s = sin.asType(x.dtype)
    let x0 = x[.ellipsis, 0..<half]
    let x1 = x[.ellipsis, half..<dimensions]
    let r0 = x0 * c - x1 * s
    let r1 = x0 * s + x1 * c
    if dimensions == d {
      return concatenated([r0, r1], axis: -1)
    }
    let tail = x[.ellipsis, dimensions...]
    return concatenated([r0, r1, tail], axis: -1)
  }

  /// Learned piecewise linear+quadratic logit shaping (`Ernie5_5ParallelLMHead.multimax`).
  static func multimax(_ logits: MLXArray, ranges: MLXArray, ts: MLXArray) -> MLXArray {
    let x = logits.asType(.float32)
    let r = ranges.asType(.float32)
    let t = ts.asType(.float32)
    let zero = MLXArray(Float(0))
    let a = maximum(r[0] - x, zero)
    let b = maximum(x - r[1], zero)
    let c = maximum(r[2] - x, zero)
    let d = maximum(x - r[3], zero)
    return x + t[0] * a + t[1] * b + t[2] * (c * c) + t[3] * (d * d)
  }
}

// MARK: - MLA-DSA Append-Only Rollback Cache

/// Append-only KV + Lightning Indexer key cache for ERNIE 5.5 MLA-DSA layers (`compress_ratios[i] <= 0`).
/// Stores compressed latent `kv_c` `(B, 1, T, kvLoraRank)`, post-RoPE `k_pe` `(B, 1, T, qkRopeHeadDim)`,
/// and post-Hadamard Lightning Indexer keys `indexer_k` `(B, T, indexHeadDim)`.
/// Conforms to `TransactionalPromptLeaf` (`.appendOnly`) in `NativeUniversalPromptCheckpoints.swift`.
final class NativeErnie55DSACache: KVCache {
  private var kvLatent: MLXArray?
  private var kPe: MLXArray?
  private var indexerK: MLXArray?
  private(set) var offset: Int = 0
  var maxSize: Int? { nil }
  var isTrimmable: Bool { true }

  init() {}

  func append(kvC: MLXArray, kPe newKPe: MLXArray, indexerK newIdxK: MLXArray)
    -> (kvC: MLXArray, kPe: MLXArray, indexerK: MLXArray)
  {
    let nextKvC: MLXArray
    let nextKPe: MLXArray
    let nextIdxK: MLXArray
    if let curKvC = kvLatent, let curKPe = kPe, let curIdxK = indexerK, offset > 0 {
      nextKvC = concatenated([curKvC, kvC], axis: 2)
      nextKPe = concatenated([curKPe, newKPe], axis: 2)
      nextIdxK = concatenated([curIdxK, newIdxK], axis: 1)
    } else {
      nextKvC = kvC
      nextKPe = newKPe
      nextIdxK = newIdxK
    }
    kvLatent = nextKvC
    kPe = nextKPe
    indexerK = nextIdxK
    offset = nextKvC.dim(2)
    return (nextKvC, nextKPe, nextIdxK)
  }

  func update(keys: MLXArray, values: MLXArray) -> (MLXArray, MLXArray) {
    (keys, values)
  }

  var state: [MLXArray] {
    get {
      guard let kvLatent, let kPe, let indexerK else { return [] }
      return [kvLatent, kPe, indexerK]
    }
    set {
      if newValue.isEmpty {
        kvLatent = nil
        kPe = nil
        indexerK = nil
        offset = 0
      } else {
        precondition(newValue.count == 3, "NativeErnie55DSACache expects 3 state arrays [kvLatent, kPe, indexerK]")
        kvLatent = newValue[0]
        kPe = newValue[1]
        indexerK = newValue[2]
        offset = newValue[0].dim(2)
      }
    }
  }

  var metaState: [String] {
    get { ["ernie55_dsa_v1", String(offset)] }
    set {
      if newValue.count >= 2, newValue[0] == "ernie55_dsa_v1", let off = Int(newValue[1]) {
        offset = off
      }
    }
  }

  @discardableResult
  func trim(_ n: Int) -> Int {
    guard n > 0, offset > 0 else { return 0 }
    let drop = min(n, offset)
    let keep = offset - drop
    if keep == 0 {
      kvLatent = nil
      kPe = nil
      indexerK = nil
      offset = 0
    } else {
      kvLatent = kvLatent?[0..., 0..., 0..<keep, 0...]
      kPe = kPe?[0..., 0..., 0..<keep, 0...]
      indexerK = indexerK?[0..., 0..<keep, 0...]
      offset = keep
    }
    return drop
  }

  func innerState() -> [MLXArray] {
    [kvLatent, kPe, indexerK].compactMap { $0 }
  }

  func makeMask(n: Int, windowSize: Int?, returnArray: Bool) -> MLXFast.ScaledDotProductAttentionMaskMode {
    n > 1 ? .causal : .none
  }

  func copy() -> any KVCache {
    let dup = NativeErnie55DSACache()
    dup.kvLatent = kvLatent.map(ExactLeafSnapshot.independentContiguous)
    dup.kPe = kPe.map(ExactLeafSnapshot.independentContiguous)
    dup.indexerK = indexerK.map(ExactLeafSnapshot.independentContiguous)
    dup.offset = offset
    return dup
  }
}

// MARK: - HCA Compressor & Attention

final class NativeErnie55Compressor: Module {
  let compressRatio: Int
  let headDim: Int

  @ModuleInfo(key: "wkv") var wkv: Linear
  @ModuleInfo(key: "wgate") var wgate: Linear
  @ParameterInfo(key: "ape") var ape: MLXArray
  @ModuleInfo(key: "norm") var norm: RMSNorm

  init(_ config: NativeErnie55MoeConfiguration, compressRatio: Int) {
    self.compressRatio = compressRatio
    self.headDim = config.headDim
    self._wkv.wrappedValue = Linear(config.hiddenSize, config.headDim, bias: false)
    self._wgate.wrappedValue = Linear(config.hiddenSize, config.headDim, bias: false)
    self._ape.wrappedValue = MLXArray.zeros([compressRatio, config.headDim])
    self._norm.wrappedValue = RMSNorm(dimensions: config.headDim, eps: config.rmsNormEps)
  }

  func callAsFunction(
    _ x: MLXArray,
    rope: NativeDeepseekV4RoPE,
    cache: NativeDeepseekV4Cache?,
    startPos: Int
  ) -> MLXArray {
    let b = x.dim(0)
    let xF = x.asType(.float32)
    var kv = wkv(xF)
    var gate = wgate(xF)
    var poolBase = startPos

    if let cache {
      let (bufKV, bufGate) = cache.getBuffers(.compressor)
      if let bKV = bufKV, bKV.dim(1) > 0, let bGate = bufGate {
        kv = concatenated([bKV, kv], axis: 1)
        gate = concatenated([bGate, gate], axis: 1)
        poolBase -= bKV.dim(1)
      }
      let total = kv.dim(1)
      let usable = (total / compressRatio) * compressRatio
      let tailKV = usable < total ? kv[0..., usable..., 0...] : nil
      let tailGate = usable < total ? gate[0..., usable..., 0...] : nil
      cache.setBuffers(.compressor, kv: tailKV, gate: tailGate)
      kv = kv[0..., 0..<usable, 0...]
      gate = gate[0..., 0..<usable, 0...]
    } else {
      let total = kv.dim(1)
      let usable = (total / compressRatio) * compressRatio
      kv = kv[0..., 0..<usable, 0...]
      gate = gate[0..., 0..<usable, 0...]
    }

    if kv.dim(1) == 0 {
      if let cache, let pooled = cache.getPooled(.compressor) {
        return pooled
      }
      return MLXArray.zeros([b, 0, headDim], dtype: x.dtype)
    }

    let w = kv.dim(1) / compressRatio
    let kvWin = kv.reshaped(b, w, compressRatio, headDim)
    let gateWin = gate.reshaped(b, w, compressRatio, headDim) + ape.asType(.float32)
    let weights = softmax(gateWin.asType(.float32), axis: 2, precise: true)
    var pooled = (kvWin.asType(.float32) * weights).sum(axis: 2)
    pooled = norm(pooled.asType(x.dtype))

    let (cosT, sinT) = rope.cosSin(base: poolBase, count: pooled.dim(1), stride: compressRatio)
    pooled = NativeDeepseekV4Math.applyPartialRoPE(
      pooled,
      cos: cosT.expandedDimensions(axis: 0),
      sin: sinT.expandedDimensions(axis: 0),
      dimensions: rope.dim
    )

    if let cache {
      return cache.appendPooled(.compressor, value: pooled)
    }
    return pooled
  }
}

final class NativeErnie55HCAAttention: Module {
  let config: NativeErnie55MoeConfiguration
  let compressRatio: Int
  let scale: Float

  @ModuleInfo(key: "wq_a") var wqA: Linear
  @ModuleInfo(key: "q_norm") var qNorm: RMSNorm
  @ModuleInfo(key: "wq_b") var wqB: Linear
  @ModuleInfo(key: "wkv") var wkv: Linear
  @ModuleInfo(key: "kv_norm") var kvNorm: RMSNorm
  @ParameterInfo(key: "attn_sink") var attnSink: MLXArray?
  @ModuleInfo(key: "compressor") var compressor: NativeErnie55Compressor?
  @ParameterInfo(key: "vha_u") var vhaU: MLXArray?
  @ParameterInfo(key: "vha_v") var vhaV: MLXArray?
  @ModuleInfo(key: "wo_a") var woA: Linear
  @ModuleInfo(key: "o_gate") var oGate: Linear?
  @ModuleInfo(key: "wo_b") var woB: Linear

  let rope: NativeDeepseekV4RoPE

  init(_ config: NativeErnie55MoeConfiguration, layerIdx: Int) {
    self.config = config
    self.compressRatio = config.compressRatio(layer: layerIdx)
    self.scale = 1.0 / sqrt(Float(config.headDim))
    let totalHeadWidth = config.numAttentionHeads * config.headDim
    let groupFeat = totalHeadWidth / config.oGroups
    let gatedOutDim = config.oGroups * config.oLoraRank

    self._wqA.wrappedValue = Linear(config.hiddenSize, config.qLoraRank, bias: false)
    self._qNorm.wrappedValue = RMSNorm(dimensions: config.qLoraRank, eps: config.rmsNormEps)
    self._wqB.wrappedValue = Linear(config.qLoraRank, totalHeadWidth, bias: false)
    self._wkv.wrappedValue = Linear(config.hiddenSize, config.headDim, bias: false)
    self._kvNorm.wrappedValue = RMSNorm(dimensions: config.headDim, eps: config.rmsNormEps)
    self._attnSink.wrappedValue = config.addFullAttentionSinkBias
      ? MLXArray.zeros([config.numAttentionHeads], dtype: .float32) : nil
    self._compressor.wrappedValue = compressRatio > 0
      ? NativeErnie55Compressor(config, compressRatio: compressRatio) : nil
    if config.useVhaAttention {
      self._vhaU.wrappedValue = MLXArray.zeros([config.numAttentionHeads, config.vhaRank])
      self._vhaV.wrappedValue = MLXArray.zeros([config.numAttentionHeads, config.vhaRank])
    }
    self._woA.wrappedValue = Linear(groupFeat, gatedOutDim, bias: false)
    self._oGate.wrappedValue = config.useGatedAttn
      ? Linear(config.qLoraRank, gatedOutDim, bias: false) : nil
    self._woB.wrappedValue = Linear(gatedOutDim, config.hiddenSize, bias: false)
    self.rope = NativeDeepseekV4RoPE(
      dimensions: config.qkRopeHeadDim,
      theta: config.compressRopeTheta,
      scale: config.ropeScalingFactor,
      originalMaxPosition: config.ropeScalingOriginalMax,
      betaFast: config.ropeScalingBetaFast,
      betaSlow: config.ropeScalingBetaSlow
    )
  }

  func callAsFunction(_ x: MLXArray, cache: KVCache?) -> MLXArray {
    let b = x.dim(0)
    let l = x.dim(1)
    let offset = cache?.offset ?? 0

    let qR = qNorm(wqA(x))
    var q = wqB(qR).reshaped(b, l, config.numAttentionHeads, config.headDim)
    if config.useQkNorm && config.qkNormType == "per_head" {
      q = MLXFast.rmsNorm(
        q, weight: MLXArray.ones([config.headDim], dtype: q.dtype), eps: config.rmsNormEps)
    }
    q = q.transposed(0, 2, 1, 3)

    var kv = kvNorm(wkv(x)).reshaped(b, l, 1, config.headDim).transposed(0, 2, 1, 3)

    let (cosT, sinT) = rope.cosSin(offset: offset, length: l)
    let cosQ = cosT.expandedDimensions(axes: [0, 1])
    let sinQ = sinT.expandedDimensions(axes: [0, 1])
    q = NativeDeepseekV4Math.applyPartialRoPE(q, cos: cosQ, sin: sinQ, dimensions: config.qkRopeHeadDim)
    kv = NativeDeepseekV4Math.applyPartialRoPE(kv, cos: cosQ, sin: sinQ, dimensions: config.qkRopeHeadDim)

    var keys = kv
    if let cache {
      (keys, _) = cache.update(keys: kv, values: kv)
    }
    var fullKV = keys
    let windowLen = fullKV.dim(2)

    var poolMask: MLXArray? = nil
    if let compressor {
      let v4Cache = cache as? NativeDeepseekV4Cache
      let pooledAll = compressor(x, rope: rope, cache: v4Cache, startPos: offset)
      let w = pooledAll.dim(1)
      if w > 0 {
        fullKV = concatenated([fullKV, pooledAll.expandedDimensions(axis: 1)], axis: 2)
        if l > 1 {
          poolMask = NativeDeepseekV4Math.compressedVisibility(
            batch: b, queryLength: l, queryOffset: offset, keyLength: w, ratio: compressRatio)
        }
      }
    }

    let mask: MLXFast.ScaledDotProductAttentionMaskMode
    if l > 1 {
      var winMask = NativeDeepseekV4Math.buildWindowMask(
        batch: b, queries: l, offset: offset, window: config.slidingWindow, keyLength: windowLen)
      if let poolMask {
        winMask = concatenated([winMask, poolMask], axis: -1)
      }
      mask = .array(winMask)
    } else {
      mask = .none
    }

    let attended = MLXFast.scaledDotProductAttention(
      queries: q,
      keys: fullKV,
      values: fullKV,
      scale: scale,
      mask: mask,
      sinks: attnSink?.asType(q.dtype)
    )

    // VHA acts on the head axis `(B, L, H, D)`, then inverse interleaved partial RoPE on the dim axis.
    var o = attended.transposed(0, 2, 1, 3)
    if let vhaU, let vhaV {
      o = NativeErnie55MoeMath.vhaPostMix(o: o, u: vhaU, v: vhaV)
    }
    o = NativeDeepseekV4Math.applyPartialRoPE(
      o.transposed(0, 2, 1, 3),
      cos: cosQ,
      sin: sinQ,
      dimensions: config.qkRopeHeadDim,
      inverse: true
    ).transposed(0, 2, 1, 3).reshaped(b, l, config.numAttentionHeads * config.headDim)

    let groupFeat = (config.numAttentionHeads * config.headDim) / config.oGroups
    let oReshape = o.reshaped(b, l, config.oGroups, groupFeat)
    var oA: MLXArray
    if let qwo = woA as? QuantizedLinear {
      let xT = oReshape.transposed(2, 0, 1, 3)
      let wPacked = qwo.weight.reshaped(config.oGroups, config.oLoraRank, -1).expandedDimensions(axis: 1)
      let wScales = qwo.scales.reshaped(config.oGroups, config.oLoraRank, -1).expandedDimensions(axis: 1)
      let wBiases = qwo.biases?.reshaped(config.oGroups, config.oLoraRank, -1).expandedDimensions(axis: 1)
      let outQ = quantizedMM(
        xT, wPacked, scales: wScales, biases: wBiases,
        transpose: true, groupSize: qwo.groupSize, bits: qwo.bits, mode: qwo.mode)
      oA = outQ.transposed(1, 2, 0, 3).reshaped(b, l, config.oGroups * config.oLoraRank)
    } else {
      let woaW = woA.weight.reshaped(config.oGroups, config.oLoraRank, groupFeat)
      oA = einsum("bsgd,grd->bsgr", oReshape, woaW).reshaped(b, l, config.oGroups * config.oLoraRank)
    }
    if let oGate {
      oA = oA * sigmoid(oGate(qR))
    }
    return woB(oA)
  }
}

// MARK: - MLA-DSA Lightning Indexer & Attention

final class NativeErnie55Indexer: Module {
  let nHeads: Int
  let headDim: Int
  let ropeDim: Int
  let topK: Int
  let window: Int
  let weightsScale: Float

  @ModuleInfo(key: "wq_b") var wqB: Linear
  @ModuleInfo(key: "wk") var wk: Linear
  @ModuleInfo(key: "k_norm") var kNorm: LayerNorm
  @ModuleInfo(key: "weights_proj") var weightsProj: Linear

  init(_ config: NativeErnie55MoeConfiguration) {
    self.nHeads = config.indexNHeads
    self.headDim = config.indexHeadDim
    self.ropeDim = config.hybridMlaQkRopeHeadDim
    self.topK = config.indexTopk
    self.window = config.slidingWindow
    self.weightsScale = 1.0 / sqrt(Float(config.indexHeadDim * config.indexNHeads))
    self._wqB.wrappedValue = Linear(config.hybridMlaQLoraRank, nHeads * headDim, bias: false)
    self._wk.wrappedValue = Linear(config.hiddenSize, headDim, bias: false)
    self._kNorm.wrappedValue = LayerNorm(dimensions: headDim, eps: 1e-6, bias: true)
    self._weightsProj.wrappedValue = Linear(config.hiddenSize, nHeads, bias: false)
  }

  /// Computes post-RoPE, post-Hadamard `(qIdx, kIdx, weights)` for the current step.
  func project(
    x: MLXArray, qC: MLXArray, rope: NativeDeepseekV4RoPE, offset: Int
  ) -> (qIdx: MLXArray, kIdx: MLXArray, weights: MLXArray) {
    let b = x.dim(0)
    let l = x.dim(1)
    let (cosT, sinT) = rope.cosSin(offset: offset, length: l)

    var q = wqB(qC).reshaped(b, l, nHeads, headDim)
    var k = kNorm(wk(x))
    q = NativeErnie55MoeMath.applyLeadingNeoXPartialRoPE(
      q,
      cos: cosT.expandedDimensions(axes: [0, 2]),
      sin: sinT.expandedDimensions(axes: [0, 2]),
      dimensions: ropeDim
    )
    k = NativeErnie55MoeMath.applyLeadingNeoXPartialRoPE(
      k,
      cos: cosT.expandedDimensions(axis: 0),
      sin: sinT.expandedDimensions(axis: 0),
      dimensions: ropeDim
    )
    q = NativeErnie55MoeMath.orthonormalWalshHadamard(q)
    k = NativeErnie55MoeMath.orthonormalWalshHadamard(k)
    let weights = weightsProj(x).asType(.float32) * MLXArray(weightsScale)
    return (qIdx: q, kIdx: k, weights: weights)
  }

  /// Builds the exact `(B, 1, L, totalLen)` boolean visibility mask combining:
  /// - sliding window `[max(0, seqLen - window), seqLen)` (always visible)
  /// - top-`topK` older positions in `[0, max(0, seqLen - window))` scored by
  ///   `sum_h weights[h] * relu(qIdx[h] · kIdx)`
  func visibilityMask(
    qIdx: MLXArray, weights: MLXArray, allKIdx: MLXArray, offset: Int
  ) -> MLXArray {
    let b = qIdx.dim(0)
    let l = qIdx.dim(1)
    let totalLen = allKIdx.dim(1)
    let qPos = MLXArray(Int32(offset)..<Int32(offset + l)).reshaped(1, l, 1)
    let kPos = MLXArray(Int32(0)..<Int32(totalLen)).reshaped(1, 1, totalLen)
    let causal = kPos .<= qPos
    let olderEnd = maximum(qPos + MLXArray(Int32(1)) - MLXArray(Int32(window)), MLXArray(Int32(0)))
    let inWindow = logicalAnd(causal, kPos .>= olderEnd)

    let maxOlderCount = max(0, offset + l - window)
    if maxOlderCount <= topK {
      // Every older position fits within `topK`, so full causal visibility is exact.
      return broadcast(causal.expandedDimensions(axis: 1), to: [b, 1, l, totalLen])
    }

    // Score `(B, L, H, D) x (B, totalLen, D)` -> `(B, L, H, totalLen)`.
    let qF = qIdx.asType(.float32)
    let kF = allKIdx.asType(.float32)
    let dots = einsum("blhd,btd->blht", qF, kF)
    let reluDots = maximum(dots, MLXArray(Float(0)))
    let scores = (reluDots * weights.expandedDimensions(axis: -1)).sum(axis: 2)  // (B, L, totalLen)

    let isOlder = broadcast(kPos .< olderEnd, to: [b, l, totalLen])
    let negInf = MLXArray(-Float.infinity)
    let maskedScores = which(isOlder, scores, negInf)

    let kSelect = min(topK, totalLen)
    let topIndices = argPartition(-maskedScores, kth: kSelect - 1, axis: -1)[.ellipsis, 0..<kSelect]
    let top4 = topIndices.expandedDimensions(axis: -1)
    let keyRange = MLXArray(Int32(0)..<Int32(totalLen)).reshaped(1, 1, 1, totalLen)
    let selected = (top4 .== keyRange).any(axis: -2)
    let olderSelected = logicalAnd(isOlder, selected)
    let visible = logicalOr(broadcast(inWindow, to: [b, l, totalLen]), olderSelected)
    return visible.expandedDimensions(axis: 1)
  }
}

final class NativeErnie55DSAAttention: Module {
  let config: NativeErnie55MoeConfiguration
  let numHeads: Int
  let qkNopeHeadDim: Int
  let qkRopeHeadDim: Int
  let qkHeadDim: Int
  let vHeadDim: Int
  let kvLoraRank: Int
  let scale: Float

  @ModuleInfo(key: "q_a_proj") var qAProj: Linear
  @ModuleInfo(key: "q_a_layernorm") var qALayerNorm: RMSNorm
  @ModuleInfo(key: "q_b_proj") var qBProj: Linear
  @ModuleInfo(key: "kv_a_proj_with_mqa") var kvAProj: Linear
  @ModuleInfo(key: "kv_a_layernorm") var kvALayerNorm: RMSNorm
  @ModuleInfo(key: "kv_b_proj") var kvBProj: Linear
  @ModuleInfo(key: "o_proj") var oProj: Linear
  @ModuleInfo(key: "o_gate") var oGate: Linear?
  @ParameterInfo(key: "vha_u") var vhaU: MLXArray?
  @ParameterInfo(key: "vha_v") var vhaV: MLXArray?
  @ParameterInfo(key: "attn_sink") var attnSink: MLXArray?
  @ModuleInfo(key: "indexer") var indexer: NativeErnie55Indexer

  let rope: NativeDeepseekV4RoPE

  init(_ config: NativeErnie55MoeConfiguration) {
    self.config = config
    self.numHeads = config.hybridMlaNumAttentionHeads
    self.qkNopeHeadDim = config.hybridMlaQkNopeHeadDim
    self.qkRopeHeadDim = config.hybridMlaQkRopeHeadDim
    self.qkHeadDim = qkNopeHeadDim + qkRopeHeadDim
    self.vHeadDim = config.hybridMlaVHeadDim
    self.kvLoraRank = config.hybridMlaKvLoraRank
    self.scale = 1.0 / sqrt(Float(qkHeadDim))

    self._qAProj.wrappedValue = Linear(config.hiddenSize, config.hybridMlaQLoraRank, bias: false)
    self._qALayerNorm.wrappedValue = RMSNorm(dimensions: config.hybridMlaQLoraRank, eps: config.rmsNormEps)
    self._qBProj.wrappedValue = Linear(config.hybridMlaQLoraRank, numHeads * qkHeadDim, bias: false)
    self._kvAProj.wrappedValue = Linear(config.hiddenSize, kvLoraRank + qkRopeHeadDim, bias: false)
    self._kvALayerNorm.wrappedValue = RMSNorm(dimensions: kvLoraRank, eps: config.rmsNormEps)
    self._kvBProj.wrappedValue = Linear(kvLoraRank, numHeads * (qkNopeHeadDim + vHeadDim), bias: false)
    self._oProj.wrappedValue = Linear(numHeads * vHeadDim, config.hiddenSize, bias: false)
    self._oGate.wrappedValue = config.useGatedAttn
      ? Linear(config.hybridMlaQLoraRank, numHeads * vHeadDim, bias: false) : nil
    if config.useVhaAttention {
      self._vhaU.wrappedValue = MLXArray.zeros([numHeads, config.vhaRank])
      self._vhaV.wrappedValue = MLXArray.zeros([numHeads, config.vhaRank])
    }
    self._attnSink.wrappedValue = config.addFullAttentionSinkBias
      ? MLXArray.zeros([numHeads], dtype: .float32) : nil
    self._indexer.wrappedValue = NativeErnie55Indexer(config)
    // DSA and its indexer use plain RoPE at `rope_theta` (no YaRN).
    self.rope = NativeDeepseekV4RoPE(
      dimensions: qkRopeHeadDim,
      theta: config.ropeTheta,
      scale: 1.0,
      originalMaxPosition: config.maxPositionEmbeddings
    )
  }

  func callAsFunction(_ x: MLXArray, cache: KVCache?) -> MLXArray {
    let b = x.dim(0)
    let l = x.dim(1)
    let dsaCache = cache as? NativeErnie55DSACache
    let offset = dsaCache?.offset ?? 0

    let qC = qALayerNorm(qAProj(x))
    var q = qBProj(qC).reshaped(b, l, numHeads, qkHeadDim).transposed(0, 2, 1, 3)

    let kvRaw = kvAProj(x)
    let kvSplit = split(kvRaw, indices: [kvLoraRank], axis: -1)
    let kvC = kvALayerNorm(kvSplit[0]).reshaped(b, 1, l, kvLoraRank)
    var kPe = kvSplit[1].reshaped(b, 1, l, qkRopeHeadDim)

    let (cosT, sinT) = rope.cosSin(offset: offset, length: l)
    let cosQ = cosT.expandedDimensions(axes: [0, 1])
    let sinQ = sinT.expandedDimensions(axes: [0, 1])
    q = NativeDeepseekV4Math.applyPartialRoPE(q, cos: cosQ, sin: sinQ, dimensions: qkRopeHeadDim)
    kPe = NativeDeepseekV4Math.applyPartialRoPE(kPe, cos: cosQ, sin: sinQ, dimensions: qkRopeHeadDim)

    let idxProj = indexer.project(x: x, qC: qC, rope: rope, offset: offset)

    let allKvC: MLXArray
    let allKPe: MLXArray
    let allIdxK: MLXArray
    if let dsaCache {
      (allKvC, allKPe, allIdxK) = dsaCache.append(kvC: kvC, kPe: kPe, indexerK: idxProj.kIdx)
    } else {
      allKvC = kvC
      allKPe = kPe
      allIdxK = idxProj.kIdx
    }

    let totalLen = allKvC.dim(2)
    let mask = indexer.visibilityMask(
      qIdx: idxProj.qIdx, weights: idxProj.weights, allKIdx: allIdxK, offset: offset)

    let kvUp = kvBProj(allKvC.squeezed(axis: 1))
      .reshaped(b, totalLen, numHeads, qkNopeHeadDim + vHeadDim)
      .transposed(0, 2, 1, 3)
    let kvUpSplit = split(kvUp, indices: [qkNopeHeadDim], axis: -1)
    let kNope = kvUpSplit[0]
    let v = kvUpSplit[1]
    let kPeBroad = broadcast(allKPe, to: [b, numHeads, totalLen, qkRopeHeadDim])
    let k = concatenated([kNope, kPeBroad], axis: -1)

    let attended = MLXFast.scaledDotProductAttention(
      queries: q,
      keys: k,
      values: v,
      scale: scale,
      mask: .array(mask),
      sinks: attnSink?.asType(q.dtype)
    )

    var o = attended.transposed(0, 2, 1, 3)  // (B, L, H, vHeadDim)
    if let vhaU, let vhaV {
      o = NativeErnie55MoeMath.vhaPostMix(o: o, u: vhaU, v: vhaV)
    }
    var flat = o.reshaped(b, l, numHeads * vHeadDim)
    if let oGate {
      flat = flat * sigmoid(oGate(qC))
    }
    return oProj(flat)
  }
}

// MARK: - SiTU Dense MLP & Split-Feature Latent-MoE

final class NativeErnie55DenseMLP: Module, UnaryLayer {
  let beta: Float
  let linearBeta: Float

  @ModuleInfo(key: "gate_proj") var gateProj: Linear
  @ModuleInfo(key: "up_proj") var upProj: Linear
  @ModuleInfo(key: "down_proj") var downProj: Linear

  init(hiddenSize: Int, intermediateSize: Int, beta: Float, linearBeta: Float) {
    self.beta = beta
    self.linearBeta = linearBeta
    self._gateProj.wrappedValue = Linear(hiddenSize, intermediateSize, bias: false)
    self._upProj.wrappedValue = Linear(hiddenSize, intermediateSize, bias: false)
    self._downProj.wrappedValue = Linear(intermediateSize, hiddenSize, bias: false)
  }

  func callAsFunction(_ x: MLXArray) -> MLXArray {
    downProj(NativeErnie55MoeMath.situGLU(
      gate: gateProj(x), up: upProj(x), beta: beta, linearBeta: linearBeta))
  }
}

final class NativeErnie55SplitFeatureGate: Module {
  let topK: Int
  let normTopkProb: Bool

  @ParameterInfo(key: "weight") var weight: MLXArray
  @ParameterInfo(key: "weight_1") var weight1: MLXArray
  @ParameterInfo(key: "e_score_correction_bias") var bias: MLXArray
  @ParameterInfo(key: "routed_scaling_factor_param") var scale: MLXArray

  init(_ config: NativeErnie55MoeConfiguration) {
    self.topK = config.numExpertsPerTok
    self.normTopkProb = config.normTopkProb
    self._weight.wrappedValue = MLXArray.zeros([config.nRoutedExperts, config.hiddenSize], dtype: .float32)
    self._weight1.wrappedValue = MLXArray.zeros([config.nRoutedExperts, config.hiddenSize], dtype: .float32)
    self._bias.wrappedValue = MLXArray.zeros([config.nRoutedExperts], dtype: .float32)
    self._scale.wrappedValue = MLXArray.full(
      [config.nRoutedExperts], values: MLXArray(config.routedScalingFactor))
  }

  func callAsFunction(_ x: MLXArray) -> (indices: MLXArray, weights: MLXArray) {
    NativeErnie55MoeMath.splitFeatureRoute(
      x: x,
      weight0: weight,
      weight1: weight1,
      bias: bias,
      scale: scale,
      topK: topK,
      renormalize: normTopkProb
    )
  }
}

final class NativeErnie55LatentMoE: Module, UnaryLayer {
  let config: NativeErnie55MoeConfiguration
  let gate: NativeErnie55SplitFeatureGate

  @ModuleInfo(key: "fc1_latent_proj") var fc1LatentProj: Linear
  @ModuleInfo(key: "latent_norm") var latentNorm: RMSNorm?
  @ModuleInfo(key: "fc2_latent_proj") var fc2LatentProj: Linear
  @ModuleInfo(key: "switch_mlp") var switchMLP: SwitchGLU
  @ModuleInfo(key: "shared_experts") var sharedExperts: NativeErnie55DenseMLP?

  init(_ config: NativeErnie55MoeConfiguration) {
    self.config = config
    self.gate = NativeErnie55SplitFeatureGate(config)
    self._fc1LatentProj.wrappedValue = Linear(config.hiddenSize, config.moeLatentSize, bias: false)
    self._latentNorm.wrappedValue = config.latentMoeUseNorm
      ? RMSNorm(dimensions: config.moeLatentSize, eps: config.rmsNormEps) : nil
    self._fc2LatentProj.wrappedValue = Linear(config.moeLatentSize, config.hiddenSize, bias: false)
    self._switchMLP.wrappedValue = SwitchGLU(
      inputDims: config.moeLatentSize,
      hiddenDims: config.moeIntermediateSize,
      numExperts: config.nRoutedExperts,
      bias: false
    )
    if config.nSharedExperts > 0 {
      self._sharedExperts.wrappedValue = NativeErnie55DenseMLP(
        hiddenSize: config.hiddenSize,
        intermediateSize: config.moeIntermediateSize * config.nSharedExperts,
        beta: config.activationSituBeta,
        linearBeta: config.activationSituLinearBeta
      )
    }
  }

  func callAsFunction(_ x: MLXArray) -> MLXArray {
    let (indices, weights) = gate(x)
    let latent = fc1LatentProj(x)
    let routedRaw = routedExperts(latent, indices: indices)
    // Combine experts in FP32 with per-expert weights, then apply latent_norm + fc2_latent_proj.
    let combined = (routedRaw.asType(.float32) * weights.expandedDimensions(axis: -1))
      .sum(axis: -2)
      .asType(x.dtype)
    let normed = latentNorm.map { $0(combined) } ?? combined
    var out = fc2LatentProj(normed).asType(.float32)
    if let sharedExperts {
      out = out + sharedExperts(x).asType(.float32)
    }
    return out.asType(x.dtype)
  }

  private func routedExperts(_ latent: MLXArray, indices: MLXArray) -> MLXArray {
    guard let (gateProj, upProj, downProj) = expertProjections() else {
      return MLXArray.zeros(indices.shape + [latent.dim(-1)], dtype: latent.dtype)
    }
    var expanded = MLX.expandedDimensions(latent, axes: [-2, -3])
    let doSort = indices.size >= 64
    var idx = indices
    var invOrder = MLXArray()
    if doSort {
      (expanded, idx, invOrder) = gatherSort(x: expanded, indices: indices)
    }
    let xGate = gateProj(expanded, idx, sortedIndices: doSort)
    let xUp = upProj(expanded, idx, sortedIndices: doSort)
    let act = NativeErnie55MoeMath.situGLU(
      gate: xGate,
      up: xUp,
      beta: config.activationSituBeta,
      linearBeta: config.activationSituLinearBeta
    )
    var out = downProj(act, idx, sortedIndices: doSort)
    if doSort {
      out = scatterUnsort(x: out, invOrder: invOrder, shape: indices.shape)
    }
    return MLX.squeezed(out, axis: -2)
  }

  private func expertProjections() -> (SwitchLinear, SwitchLinear, SwitchLinear)? {
    var found: [String: SwitchLinear] = [:]
    for (name, module) in switchMLP.leafModules().flattened() {
      if let linear = module as? SwitchLinear {
        found[name] = linear
      }
    }
    guard let g = found["gate_proj"], let u = found["up_proj"], let d = found["down_proj"] else {
      return nil
    }
    return (g, u, d)
  }
}

// MARK: - mHC Modules & Decoder Layer

final class NativeErnie55HyperConnection: Module {
  let hcMult: Int
  let hcIters: Int
  let rmsEps: Float
  let hcEps: Float

  @ParameterInfo(key: "fn") var fn: MLXArray
  @ParameterInfo(key: "scale") var scale: MLXArray
  @ParameterInfo(key: "base") var base: MLXArray

  init(_ config: NativeErnie55MoeConfiguration) {
    self.hcMult = config.hcMult
    self.hcIters = config.hcSinkhornIters
    self.rmsEps = config.rmsNormEps
    self.hcEps = config.hcEps
    let mixHc = (2 + config.hcMult) * config.hcMult
    self._fn.wrappedValue = MLXArray.zeros([mixHc, config.hcMult * config.hiddenSize], dtype: .float32)
    self._scale.wrappedValue = MLXArray.zeros([3], dtype: .float32)
    self._base.wrappedValue = MLXArray.zeros([mixHc], dtype: .float32)
  }

  func collapse(_ h: MLXArray) -> (collapsed: MLXArray, post: MLXArray, comb: MLXArray) {
    NativeErnie55MoeMath.mhcPre(
      residual: h, fn: fn, scale: scale, base: base,
      rmsEps: rmsEps, hcEps: hcEps, postAlpha: 2.0, iters: hcIters)
  }

  func expand(out: MLXArray, residual: MLXArray, post: MLXArray, comb: MLXArray) -> MLXArray {
    NativeErnie55MoeMath.mhcPost(out: out, residual: residual, post: post, comb: comb)
  }
}

final class NativeErnie55HyperHead: Module {
  let rmsEps: Float
  let hcEps: Float

  @ParameterInfo(key: "hc_head_fn") var fn: MLXArray
  @ParameterInfo(key: "hc_head_base") var base: MLXArray
  @ParameterInfo(key: "hc_head_scale") var scale: MLXArray

  init(_ config: NativeErnie55MoeConfiguration) {
    self.rmsEps = config.rmsNormEps
    self.hcEps = config.hcEps
    self._fn.wrappedValue = MLXArray.zeros([config.hcMult, config.hcMult * config.hiddenSize], dtype: .float32)
    self._base.wrappedValue = MLXArray.zeros([config.hcMult], dtype: .float32)
    self._scale.wrappedValue = MLXArray.zeros([1], dtype: .float32)
  }

  func reduce(_ h: MLXArray) -> MLXArray {
    NativeErnie55MoeMath.mhcHeadContract(
      residual: h, fn: fn, scale: scale, base: base, rmsEps: rmsEps, hcEps: hcEps)
  }
}

final class NativeErnie55DecoderLayer: Module {
  let isDSA: Bool
  let compressRatio: Int

  @ModuleInfo(key: "self_attn") var selfAttn: Module
  @ModuleInfo(key: "mlp") var mlp: UnaryLayer
  @ModuleInfo(key: "input_layernorm") var inputLayerNorm: RMSNorm
  @ModuleInfo(key: "post_attention_layernorm") var postAttentionLayerNorm: RMSNorm
  @ModuleInfo(key: "attn_hc") var attnHC: NativeErnie55HyperConnection
  @ModuleInfo(key: "ffn_hc") var ffnHC: NativeErnie55HyperConnection

  init(_ config: NativeErnie55MoeConfiguration, layerIdx: Int) {
    self.isDSA = config.isDSALayer(layerIdx)
    self.compressRatio = config.compressRatio(layer: layerIdx)
    if isDSA {
      self._selfAttn.wrappedValue = NativeErnie55DSAAttention(config)
    } else {
      self._selfAttn.wrappedValue = NativeErnie55HCAAttention(config, layerIdx: layerIdx)
    }
    if layerIdx < config.firstKDenseReplace {
      self._mlp.wrappedValue = NativeErnie55DenseMLP(
        hiddenSize: config.hiddenSize,
        intermediateSize: config.intermediateSize,
        beta: config.activationSituBeta,
        linearBeta: config.activationSituLinearBeta
      )
    } else {
      self._mlp.wrappedValue = NativeErnie55LatentMoE(config)
    }
    self._inputLayerNorm.wrappedValue = RMSNorm(dimensions: config.hiddenSize, eps: config.rmsNormEps)
    self._postAttentionLayerNorm.wrappedValue = RMSNorm(dimensions: config.hiddenSize, eps: config.rmsNormEps)
    self._attnHC.wrappedValue = NativeErnie55HyperConnection(config)
    self._ffnHC.wrappedValue = NativeErnie55HyperConnection(config)
  }

  func callAsFunction(_ h: MLXArray, cache: KVCache?) -> MLXArray {
    let preAttn = attnHC.collapse(h)
    let attnIn = inputLayerNorm(preAttn.collapsed)
    let attnOut: MLXArray
    if let dsa = selfAttn as? NativeErnie55DSAAttention {
      attnOut = dsa(attnIn, cache: cache)
    } else if let hca = selfAttn as? NativeErnie55HCAAttention {
      attnOut = hca(attnIn, cache: cache)
    } else {
      attnOut = attnIn
    }
    let afterAttn = attnHC.expand(
      out: attnOut, residual: h, post: preAttn.post, comb: preAttn.comb)

    let preFFN = ffnHC.collapse(afterAttn)
    let ffnOut = mlp(postAttentionLayerNorm(preFFN.collapsed))
    return ffnHC.expand(
      out: ffnOut, residual: afterAttn, post: preFFN.post, comb: preFFN.comb)
  }
}

// MARK: - Top-Level Model

final class NativeErnie55MoeInner: Module {
  let config: NativeErnie55MoeConfiguration
  @ModuleInfo(key: "embed_tokens") var embedTokens: Embedding
  fileprivate let layers: [NativeErnie55DecoderLayer]
  @ModuleInfo(key: "hc_head") var hcHead: NativeErnie55HyperHead
  let norm: RMSNorm

  init(_ config: NativeErnie55MoeConfiguration) {
    self.config = config
    self._embedTokens.wrappedValue = Embedding(
      embeddingCount: config.vocabSize, dimensions: config.hiddenSize)
    self.layers = (0..<config.numHiddenLayers).map {
      NativeErnie55DecoderLayer(config, layerIdx: $0)
    }
    self._hcHead.wrappedValue = NativeErnie55HyperHead(config)
    self.norm = RMSNorm(dimensions: config.hiddenSize, eps: config.rmsNormEps)
  }

  func callAsFunction(_ inputs: MLXArray, cache: [KVCache]?) -> MLXArray {
    let emb = embedTokens(inputs)
    // Broadcast token embeddings to `hc_mult` residual streams `(B, L, hc_mult, H)`.
    var h = broadcast(
      emb.expandedDimensions(axis: 2),
      to: [emb.dim(0), emb.dim(1), config.hcMult, config.hiddenSize]
    )
    for (index, layer) in layers.enumerated() {
      h = layer(h, cache: cache?[index])
    }
    return norm(hcHead.reduce(h))
  }
}

final class NativeErnie55MoeModel: Module, LLMModel, KVCacheDimensionProvider, LoRAModel {
  let config: NativeErnie55MoeConfiguration
  let vocabularySize: Int
  let kvHeads: [Int]
  let model: NativeErnie55MoeInner
  @ModuleInfo(key: "lm_head") var lmHead: Linear?
  @ParameterInfo(key: "multimax_ranges") var multimaxRanges: MLXArray?
  @ParameterInfo(key: "multimax_ts") var multimaxTs: MLXArray?

  var loraLayers: [Module] { model.layers }

  init(_ config: NativeErnie55MoeConfiguration) {
    self.config = config
    self.vocabularySize = config.vocabSize
    self.kvHeads = (0..<config.numHiddenLayers).map {
      config.isDSALayer($0) ? config.hybridMlaNumAttentionHeads : 1
    }
    self.model = NativeErnie55MoeInner(config)
    if !config.tieWordEmbeddings {
      self._lmHead.wrappedValue = Linear(config.hiddenSize, config.vocabSize, bias: false)
    }
    if config.multimax == "lm_head" {
      self._multimaxRanges.wrappedValue = MLXArray.zeros([4], dtype: .float32)
      self._multimaxTs.wrappedValue = MLXArray.zeros([4], dtype: .float32)
    }
  }

  func callAsFunction(_ inputs: MLXArray, cache: [KVCache]?) -> MLXArray {
    let hidden = model(inputs, cache: cache)
    var logits: MLXArray
    if let lmHead {
      logits = NativeDeepseekV4Math.lmHeadFP32(hidden, head: lmHead)
    } else {
      logits = model.embedTokens.asLinear(hidden).asType(.float32)
    }
    if let multimaxRanges, let multimaxTs {
      logits = NativeErnie55MoeMath.multimax(logits, ranges: multimaxRanges, ts: multimaxTs)
    }
    return logits
  }

  func newCache(parameters: GenerateParameters?) throws -> [KVCache] {
    try (0..<config.numHiddenLayers).map { layerIdx in
      if config.isDSALayer(layerIdx) {
        return NativeErnie55DSACache()
      }
      let ratio = config.compressRatio(layer: layerIdx)
      if ratio > 0 {
        return try NativeDeepseekV4Cache(slidingWindow: config.slidingWindow, compressRatio: ratio)
      }
      return RotatingKVCache(maxSize: config.slidingWindow, keep: 0)
    }
  }

  /// Maps raw Hugging Face `baidu/ERNIE-5.5-Flash-Preview` checkpoints (and pre-stacked
  /// MLX checkpoints) into the canonical module parameter layout.
  func sanitize(weights: [String: MLXArray]) -> [String: MLXArray] {
    var src = weights
    var out: [String: MLXArray] = [:]

    // Drop DSpark / MTP draft weights and derived rotary buffers.
    src = src.filter { key, _ in
      if key.hasPrefix("model.mtp.") || key.hasPrefix("mtp.") || key.contains("rotary_emb.inv_freq") {
        return false
      }
      if key.hasPrefix("model.layers.") {
        let rest = key.dropFirst("model.layers.".count)
        if let dot = rest.firstIndex(of: "."), let idx = Int(rest[..<dot]), idx >= config.numHiddenLayers {
          return false
        }
      }
      if config.tieWordEmbeddings && key.hasPrefix("lm_head.") {
        return false
      }
      return true
    }

    // Stack per-layer alpha_{pre,post,res} scalars and unfused experts.
    for layer in 0..<config.numHiddenLayers {
      for (ckptPrefix, destPrefix) in [
        ("model.layers.\(layer).self_attention_hyper_connection", "model.layers.\(layer).attn_hc"),
        ("model.layers.\(layer).mlp_hyper_connection", "model.layers.\(layer).ffn_hc"),
      ] {
        if let pre = src.removeValue(forKey: "\(ckptPrefix).alpha_pre"),
          let post = src.removeValue(forKey: "\(ckptPrefix).alpha_post"),
          let res = src.removeValue(forKey: "\(ckptPrefix).alpha_res")
        {
          out["\(destPrefix).scale"] = concatenated(
            [pre.reshaped([1]), post.reshaped([1]), res.reshaped([1])], axis: 0
          ).asType(.float32)
        }
      }

      if layer >= config.firstKDenseReplace {
        let moePrefix = "model.layers.\(layer).block_sparse_moe."
        for (srcName, dstName) in [("w1", "gate_proj"), ("w3", "up_proj"), ("w2", "down_proj")] {
          for suffix in ["weight", "scales", "biases"] {
            let probe = "\(moePrefix)experts.0.\(srcName).\(suffix)"
            guard src[probe] != nil else { continue }
            var stacked: [MLXArray] = []
            stacked.reserveCapacity(config.nRoutedExperts)
            for e in 0..<config.nRoutedExperts {
              if let tensor = src.removeValue(forKey: "\(moePrefix)experts.\(e).\(srcName).\(suffix)") {
                stacked.append(tensor)
              }
            }
            if stacked.count == config.nRoutedExperts {
              out["model.layers.\(layer).mlp.switch_mlp.\(dstName).\(suffix)"] = MLX.stacked(stacked, axis: 0)
            }
          }
        }
      }
    }

    let mixHc = (2 + config.hcMult) * config.hcMult
    let hcDim = config.hcMult * config.hiddenSize

    for (rawKey, rawVal) in src {
      var key = rawKey
      var val = rawVal

      if key == "model.lm_head.multimax_ranges" {
        out["multimax_ranges"] = val.asType(.float32)
        continue
      }
      if key == "model.lm_head.multimax_ts" {
        out["multimax_ts"] = val.asType(.float32)
        continue
      }
      if key == "model.mhc_contract.hc_head_fn" {
        if val.ndim == 2 && val.dim(0) == hcDim && val.dim(1) == config.hcMult {
          val = val.transposed()
        }
        out["model.hc_head.hc_head_fn"] = val.asType(.float32)
        continue
      }
      if key == "model.mhc_contract.hc_head_base" {
        out["model.hc_head.hc_head_base"] = val.asType(.float32)
        continue
      }
      if key == "model.mhc_contract.hc_head_scale" {
        out["model.hc_head.hc_head_scale"] = val.asType(.float32)
        continue
      }

      // Per-layer mHC mixers (stored in HF checkpoint as [in, out]).
      if key.hasSuffix(".self_attention_hyper_connection.mapping_proj.weight") {
        key = key.replacingOccurrences(of: ".self_attention_hyper_connection.mapping_proj.weight", with: ".attn_hc.fn")
        if val.ndim == 2 && val.dim(0) == hcDim && val.dim(1) == mixHc {
          val = val.transposed()
        }
        out[key] = val.asType(.float32)
        continue
      }
      if key.hasSuffix(".self_attention_hyper_connection.bias") {
        key = key.replacingOccurrences(of: ".self_attention_hyper_connection.bias", with: ".attn_hc.base")
        out[key] = val.asType(.float32)
        continue
      }
      if key.hasSuffix(".mlp_hyper_connection.mapping_proj.weight") {
        key = key.replacingOccurrences(of: ".mlp_hyper_connection.mapping_proj.weight", with: ".ffn_hc.fn")
        if val.ndim == 2 && val.dim(0) == hcDim && val.dim(1) == mixHc {
          val = val.transposed()
        }
        out[key] = val.asType(.float32)
        continue
      }
      if key.hasSuffix(".mlp_hyper_connection.bias") {
        key = key.replacingOccurrences(of: ".mlp_hyper_connection.bias", with: ".ffn_hc.base")
        out[key] = val.asType(.float32)
        continue
      }

      // Attention renames (HCA + MLA-DSA).
      if key.hasSuffix(".self_attn.linear_o_group_proj") {
        key = key.replacingOccurrences(of: ".self_attn.linear_o_group_proj", with: ".self_attn.wo_a.weight")
      } else if key.contains(".self_attn.core_attention.softmax_offset") {
        key = key.replacingOccurrences(of: ".self_attn.core_attention.softmax_offset", with: ".self_attn.attn_sink")
        val = val.asType(.float32)
      } else if key.contains(".self_attn.core_attention.attn_sink") {
        key = key.replacingOccurrences(of: ".self_attn.core_attention.attn_sink", with: ".self_attn.attn_sink")
        val = val.asType(.float32)
      } else {
        key = key
          .replacingOccurrences(of: ".self_attn.core_attention.compressor.linear_wkv.", with: ".self_attn.compressor.wkv.")
          .replacingOccurrences(of: ".self_attn.core_attention.compressor.linear_wgate.", with: ".self_attn.compressor.wgate.")
          .replacingOccurrences(of: ".self_attn.core_attention.compressor.", with: ".self_attn.compressor.")
          .replacingOccurrences(of: ".self_attn.core_attention.indexer.", with: ".self_attn.indexer.")
          .replacingOccurrences(of: ".self_attn.linear_q_down_proj.", with: ".self_attn.wq_a.")
          .replacingOccurrences(of: ".self_attn.q_layernorm.", with: ".self_attn.q_norm.")
          .replacingOccurrences(of: ".self_attn.linear_q_up_proj.", with: ".self_attn.wq_b.")
          .replacingOccurrences(of: ".self_attn.linear_kv_proj.", with: ".self_attn.wkv.")
          .replacingOccurrences(of: ".self_attn.kv_layernorm.", with: ".self_attn.kv_norm.")
          .replacingOccurrences(of: ".self_attn.gate_proj.", with: ".self_attn.o_gate.")
          .replacingOccurrences(of: ".self_attn.vha_postmix_U", with: ".self_attn.vha_u")
          .replacingOccurrences(of: ".self_attn.vha_postmix_V", with: ".self_attn.vha_v")
      }

      // HCA layers use `wo_b` for `o_proj`; DSA layers keep `o_proj`.
      if key.contains(".self_attn.o_proj."), let layerIdx = Self.layerIndex(in: key), !config.isDSALayer(layerIdx) {
        key = key.replacingOccurrences(of: ".self_attn.o_proj.", with: ".self_attn.wo_b.")
      }

      // Latent-MoE renames.
      if key.contains(".block_sparse_moe.") {
        key = key
          .replacingOccurrences(of: ".block_sparse_moe.e_score_correction_bias", with: ".mlp.gate.e_score_correction_bias")
          .replacingOccurrences(of: ".block_sparse_moe.shared_experts.w1.", with: ".mlp.shared_experts.gate_proj.")
          .replacingOccurrences(of: ".block_sparse_moe.shared_experts.w3.", with: ".mlp.shared_experts.up_proj.")
          .replacingOccurrences(of: ".block_sparse_moe.shared_experts.w2.", with: ".mlp.shared_experts.down_proj.")
          .replacingOccurrences(of: ".block_sparse_moe.", with: ".mlp.")
      }

      out[key] = val
    }
    return out
  }

  private static func layerIndex(in key: String) -> Int? {
    guard key.hasPrefix("model.layers.") else { return nil }
    let rest = key.dropFirst("model.layers.".count)
    guard let dot = rest.firstIndex(of: ".") else { return nil }
    return Int(rest[..<dot])
  }
}

// MARK: - Registration

enum NativeErnie55MoeArchitectureRegistration {
  private static let registration = Task {
    if await !LLMTypeRegistry.shared.contains("ernie5_5_moe") {
      await LLMTypeRegistry.shared.registerModelType("ernie5_5_moe") { data in
        let config = try JSONDecoder.json5().decode(NativeErnie55MoeConfiguration.self, from: data)
        return NativeErnie55MoeModel(config)
      }
    }
  }

  static func register() async { await registration.value }
}
