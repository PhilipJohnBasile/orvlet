// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Architecture follows Xiaomi MiMo-V2-Flash (`mlx_lm/models/mimo_v2_flash.py`).

import Foundation
import MLX
import MLXLLM
import MLXLMCommon
import MLXNN

// MARK: - Configuration

/// Validated configuration for `mimo_v2_flash` (Xiaomi MiMo-V2-Flash) hybrid
/// sliding-window / full-attention MoE checkpoints.
struct NativeMiMoV2FlashConfiguration: Codable, Sendable {
  let modelType: String
  let numExpertsPerTok: Int
  let hybridLayerPattern: [Int]
  let moeLayerFreq: [Int]
  let addSwaAttentionSinkBias: Bool
  let addFullAttentionSinkBias: Bool
  let slidingWindowSize: Int
  let vocabularySize: Int
  let hiddenSize: Int
  let intermediateSize: Int
  let moeIntermediateSize: Int
  let hiddenLayers: Int
  let attentionHeads: Int
  let kvHeads: Int
  let nSharedExperts: Int?
  let nRoutedExperts: Int?
  let routedScalingFactor: Float?
  let topkMethod: String
  let scoringFunc: String
  let normTopkProb: Bool
  let nGroup: Int
  let topkGroup: Int
  let maxPositionEmbeddings: Int
  let layernormEpsilon: Float
  let ropeTheta: Float
  let swaRopeTheta: Float
  let swaAttentionHeads: Int
  let swaKvHeads: Int
  let headDim: Int
  let vHeadDim: Int
  let swaHeadDim: Int
  let swaVHeadDim: Int
  let partialRotaryFactor: Float
  let attentionValueScale: Float?

  var hasSlidingLayers: Bool { hybridLayerPattern.contains(1) }
  var hasFullLayers: Bool { hybridLayerPattern.contains(0) }

  init(from decoder: Decoder) throws {
    let c = try decoder.container(keyedBy: AnyCodingKey.self)

    func decodeFloat(_ keys: String..., fallback: Float? = nil) throws -> Float {
      for key in keys {
        let codingKey = AnyCodingKey(key)
        if let v = try c.decodeIfPresent(Float.self, forKey: codingKey) { return v }
        if let v = try c.decodeIfPresent(Int.self, forKey: codingKey) { return Float(v) }
      }
      if let fallback { return fallback }
      throw CoreFailure(code: "invalid_input", message: "MiMo-V2-Flash config is missing \(keys.first ?? "field").")
    }

    func decodeOptionalFloat(_ key: String) throws -> Float? {
      let codingKey = AnyCodingKey(key)
      guard c.contains(codingKey) else { return nil }
      if (try? c.decodeNil(forKey: codingKey)) == true { return nil }
      if let v = try c.decodeIfPresent(Float.self, forKey: codingKey) { return v }
      if let v = try c.decodeIfPresent(Int.self, forKey: codingKey) { return Float(v) }
      throw CoreFailure(code: "invalid_input", message: "MiMo-V2-Flash config has invalid numeric \(key).")
    }

    func requirePositive(_ value: Int, _ name: String) throws -> Int {
      guard value > 0, value <= 1_048_576 else {
        throw CoreFailure(code: "invalid_input", message: "MiMo-V2-Flash requires positive \(name), got \(value).")
      }
      return value
    }

    modelType = try c.decodeIfPresent(String.self, forKey: AnyCodingKey("model_type")) ?? "mimo_v2_flash"
    vocabularySize = try requirePositive(
      try c.decode(Int.self, forKey: AnyCodingKey("vocab_size")), "vocab_size")
    hiddenSize = try requirePositive(
      try c.decode(Int.self, forKey: AnyCodingKey("hidden_size")), "hidden_size")
    hiddenLayers = try requirePositive(
      try c.decode(Int.self, forKey: AnyCodingKey("num_hidden_layers")), "num_hidden_layers")
    intermediateSize = try requirePositive(
      try c.decodeIfPresent(Int.self, forKey: AnyCodingKey("intermediate_size")) ?? (hiddenSize * 4),
      "intermediate_size")
    attentionHeads = try requirePositive(
      try c.decode(Int.self, forKey: AnyCodingKey("num_attention_heads")), "num_attention_heads")
    kvHeads = try requirePositive(
      try c.decodeIfPresent(Int.self, forKey: AnyCodingKey("num_key_value_heads")) ?? attentionHeads,
      "num_key_value_heads")

    let fallbackHeadDim = max(1, hiddenSize / attentionHeads)
    headDim = try requirePositive(
      try c.decodeIfPresent(Int.self, forKey: AnyCodingKey("head_dim")) ?? fallbackHeadDim, "head_dim")
    vHeadDim = try requirePositive(
      try c.decodeIfPresent(Int.self, forKey: AnyCodingKey("v_head_dim")) ?? headDim, "v_head_dim")

    swaAttentionHeads = try requirePositive(
      try c.decodeIfPresent(Int.self, forKey: AnyCodingKey("swa_num_attention_heads")) ?? attentionHeads,
      "swa_num_attention_heads")
    swaKvHeads = try requirePositive(
      try c.decodeIfPresent(Int.self, forKey: AnyCodingKey("swa_num_key_value_heads")) ?? kvHeads,
      "swa_num_key_value_heads")
    swaHeadDim = try requirePositive(
      try c.decodeIfPresent(Int.self, forKey: AnyCodingKey("swa_head_dim")) ?? headDim,
      "swa_head_dim")
    swaVHeadDim = try requirePositive(
      try c.decodeIfPresent(Int.self, forKey: AnyCodingKey("swa_v_head_dim")) ?? swaHeadDim,
      "swa_v_head_dim")

    slidingWindowSize = try requirePositive(
      try c.decodeIfPresent(Int.self, forKey: AnyCodingKey("sliding_window_size"))
        ?? (try c.decodeIfPresent(Int.self, forKey: AnyCodingKey("sliding_window")))
        ?? 128,
      "sliding_window_size")
    maxPositionEmbeddings = try requirePositive(
      try c.decodeIfPresent(Int.self, forKey: AnyCodingKey("max_position_embeddings")) ?? 4096,
      "max_position_embeddings")

    layernormEpsilon = try decodeFloat("layernorm_epsilon", "rms_norm_eps", fallback: 1e-5)
    guard layernormEpsilon.isFinite, layernormEpsilon > 0 else {
      throw CoreFailure(code: "invalid_input", message: "MiMo-V2-Flash requires positive layernorm_epsilon.")
    }

    ropeTheta = try decodeFloat("rope_theta", fallback: 10_000.0)
    swaRopeTheta = try decodeFloat("swa_rope_theta", fallback: ropeTheta)
    partialRotaryFactor = try decodeFloat("partial_rotary_factor", fallback: 1.0)
    guard ropeTheta.isFinite, ropeTheta > 0, swaRopeTheta.isFinite, swaRopeTheta > 0,
      partialRotaryFactor.isFinite, partialRotaryFactor > 0, partialRotaryFactor <= 1.0
    else {
      throw CoreFailure(code: "invalid_input", message: "MiMo-V2-Flash has invalid RoPE parameters.")
    }

    attentionValueScale = try decodeOptionalFloat("attention_value_scale")
    if let scale = attentionValueScale, !scale.isFinite {
      throw CoreFailure(code: "invalid_input", message: "MiMo-V2-Flash attention_value_scale must be finite.")
    }

    addSwaAttentionSinkBias =
      try c.decodeIfPresent(Bool.self, forKey: AnyCodingKey("add_swa_attention_sink_bias")) ?? false
    addFullAttentionSinkBias =
      try c.decodeIfPresent(Bool.self, forKey: AnyCodingKey("add_full_attention_sink_bias")) ?? false

    let pattern =
      try c.decodeIfPresent([Int].self, forKey: AnyCodingKey("hybrid_layer_pattern"))
      ?? Array(repeating: 0, count: hiddenLayers)
    guard pattern.count == hiddenLayers, pattern.allSatisfy({ $0 == 0 || $0 == 1 }) else {
      throw CoreFailure(
        code: "invalid_input",
        message: "MiMo-V2-Flash hybrid_layer_pattern must match num_hidden_layers (\(hiddenLayers)) with 0/1 entries.")
    }
    hybridLayerPattern = pattern

    let freq =
      try c.decodeIfPresent([Int].self, forKey: AnyCodingKey("moe_layer_freq"))
      ?? Array(repeating: 1, count: hiddenLayers)
    guard freq.count == hiddenLayers, freq.allSatisfy({ $0 == 0 || $0 == 1 }) else {
      throw CoreFailure(
        code: "invalid_input",
        message: "MiMo-V2-Flash moe_layer_freq must match num_hidden_layers (\(hiddenLayers)) with 0/1 entries.")
    }
    moeLayerFreq = freq

    guard attentionHeads.isMultiple(of: kvHeads), swaAttentionHeads.isMultiple(of: swaKvHeads) else {
      throw CoreFailure(code: "invalid_input", message: "MiMo-V2-Flash GQA heads must be divisible by KV heads.")
    }

    let fullRotary = Int(Float(headDim) * partialRotaryFactor)
    let swaRotary = Int(Float(swaHeadDim) * partialRotaryFactor)
    guard fullRotary > 0, fullRotary <= headDim, fullRotary.isMultiple(of: 2),
      !hybridLayerPattern.contains(1) || (swaRotary > 0 && swaRotary <= swaHeadDim && swaRotary.isMultiple(of: 2))
    else {
      throw CoreFailure(code: "invalid_input", message: "MiMo-V2-Flash rotary dimensions must be positive even integers.")
    }

    nSharedExperts = try c.decodeIfPresent(Int.self, forKey: AnyCodingKey("n_shared_experts"))
    if let shared = nSharedExperts, shared <= 0 {
      throw CoreFailure(code: "invalid_input", message: "MiMo-V2-Flash n_shared_experts must be positive when set.")
    }
    nRoutedExperts = try c.decodeIfPresent(Int.self, forKey: AnyCodingKey("n_routed_experts"))
    routedScalingFactor = try decodeOptionalFloat("routed_scaling_factor")
    if let factor = routedScalingFactor, !factor.isFinite {
      throw CoreFailure(code: "invalid_input", message: "MiMo-V2-Flash routed_scaling_factor must be finite.")
    }

    numExpertsPerTok = try c.decodeIfPresent(Int.self, forKey: AnyCodingKey("num_experts_per_tok")) ?? 1
    moeIntermediateSize = try requirePositive(
      try c.decodeIfPresent(Int.self, forKey: AnyCodingKey("moe_intermediate_size")) ?? intermediateSize,
      "moe_intermediate_size")
    topkMethod = try c.decodeIfPresent(String.self, forKey: AnyCodingKey("topk_method")) ?? "noaux_tc"
    scoringFunc = try c.decodeIfPresent(String.self, forKey: AnyCodingKey("scoring_func")) ?? "sigmoid"
    normTopkProb = try c.decodeIfPresent(Bool.self, forKey: AnyCodingKey("norm_topk_prob")) ?? true
    nGroup = try c.decodeIfPresent(Int.self, forKey: AnyCodingKey("n_group")) ?? 1
    topkGroup = try c.decodeIfPresent(Int.self, forKey: AnyCodingKey("topk_group")) ?? 1

    if moeLayerFreq.contains(1) {
      guard let routed = nRoutedExperts, routed > 0,
        numExpertsPerTok > 0, numExpertsPerTok <= routed,
        nGroup > 0, routed.isMultiple(of: nGroup),
        topkGroup > 0, topkGroup <= nGroup,
        topkMethod == "noaux_tc", scoringFunc == "sigmoid"
      else {
        throw CoreFailure(code: "invalid_input", message: "MiMo-V2-Flash MoE routing configuration is invalid.")
      }
    }
  }
}

// MARK: - Attention & MoE Layers

private func mimoAttentionWithSinks(
  queries: MLXArray,
  keys: MLXArray,
  values: MLXArray,
  cache: KVCache?,
  scale: Float,
  mask: MLXFast.ScaledDotProductAttentionMaskMode,
  sinks: MLXArray?
) -> MLXArray {
  guard let cache else {
    return MLXFast.scaledDotProductAttention(
      queries: queries, keys: keys, values: values, scale: scale, mask: mask, sinks: sinks)
  }
  if let attentionCache = cache as? KVCacheAttentionProtocol, sinks == nil {
    return attentionCache.updateAndAttend(
      queries: queries, keys: keys, values: values, scale: scale, mask: mask)
  } else if let quantized = cache as? QuantizedKVCacheProtocol {
    guard sinks == nil else {
      NativeForwardFailureLatch.recordCurrent(
        code: "invalid_input",
        message: "MiMo-V2-Flash quantized KV cache cannot execute layers with attention sinks.")
      return MLXArray.zeros([queries.dim(0), queries.dim(1), queries.dim(2), values.dim(3)], dtype: queries.dtype)
    }
    let (qk, qv) = quantized.updateQuantized(keys: keys, values: values)
    return quantizedScaledDotProductAttention(
      queries: queries, quantizedKeys: qk, quantizedValues: qv, scale: scale, mask: mask,
      groupSize: quantized.groupSize, bits: quantized.bits, mode: quantized.mode)
  } else {
    let (cachedKeys, cachedValues) = cache.update(keys: keys, values: values)
    return MLXFast.scaledDotProductAttention(
      queries: queries, keys: cachedKeys, values: cachedValues, scale: scale, mask: mask, sinks: sinks)
  }
}

private func mimoGroupExpertSelect(
  gates: MLXArray,
  eScoreCorrectionBias: MLXArray,
  topK: Int,
  nGroup: Int,
  topkGroup: Int,
  routedScalingFactor: Float,
  normTopkProb: Bool
) -> (MLXArray, MLXArray) {
  let originalScores = sigmoid(gates.asType(.float32))
  var scores = originalScores + eScoreCorrectionBias.asType(.float32)

  if nGroup > 1 {
    scores = unflatten(scores, axis: -1, shape: [nGroup, -1])
    let groupScores = top(scores, k: 2, axis: -1).sum(axis: -1, keepDims: true)
    let dropGroups = nGroup - topkGroup
    if dropGroups > 0 {
      let dropIdx = argPartition(groupScores, kth: dropGroups - 1, axis: -2)[.ellipsis, ..<dropGroups, 0...]
      scores = putAlong(scores, stopGradient(dropIdx), values: MLXArray(Float(0.0)), axis: -2)
    }
    scores = flattened(scores, start: -2, end: -1)
  }

  let inds = argPartition(-scores, kth: topK - 1, axis: -1)[.ellipsis, ..<topK]
  var selected = takeAlong(originalScores, inds, axis: -1)
  if topK > 1, normTopkProb {
    let denominator = selected.sum(axis: -1, keepDims: true)
    selected = selected / (denominator + 1e-20)
  }
  selected = selected * routedScalingFactor
  return (inds, selected)
}

final class NativeMiMoV2FlashAttention: Module {
  let isSlidingWindow: Bool
  let hasSinks: Bool
  let scale: Float
  let valueScale: Float?
  let numAttentionHeads: Int
  let numKeyValueHeads: Int
  let headDim: Int
  let vHeadDim: Int
  let rope: RoPE

  @ModuleInfo(key: "q_proj") var wq: Linear
  @ModuleInfo(key: "k_proj") var wk: Linear
  @ModuleInfo(key: "v_proj") var wv: Linear
  @ModuleInfo(key: "o_proj") var wo: Linear
  @ParameterInfo(key: "attention_sink_bias") var attentionSinkBias: MLXArray

  init(_ config: NativeMiMoV2FlashConfiguration, isSlidingWindow: Bool) {
    self.isSlidingWindow = isSlidingWindow
    if isSlidingWindow {
      numAttentionHeads = config.swaAttentionHeads
      numKeyValueHeads = config.swaKvHeads
      hasSinks = config.addSwaAttentionSinkBias
      headDim = config.swaHeadDim
      vHeadDim = config.swaVHeadDim
    } else {
      numAttentionHeads = config.attentionHeads
      numKeyValueHeads = config.kvHeads
      hasSinks = config.addFullAttentionSinkBias
      headDim = config.headDim
      vHeadDim = config.vHeadDim
    }
    scale = pow(Float(headDim), -0.5)
    valueScale = config.attentionValueScale

    _wq.wrappedValue = Linear(config.hiddenSize, numAttentionHeads * headDim, bias: false)
    _wk.wrappedValue = Linear(config.hiddenSize, numKeyValueHeads * headDim, bias: false)
    _wv.wrappedValue = Linear(config.hiddenSize, numKeyValueHeads * vHeadDim, bias: false)
    _wo.wrappedValue = Linear(numAttentionHeads * vHeadDim, config.hiddenSize, bias: false)
    _attentionSinkBias.wrappedValue = MLXArray.ones([numAttentionHeads])

    let theta = isSlidingWindow ? config.swaRopeTheta : config.ropeTheta
    let rotaryDims = Int(Float(headDim) * config.partialRotaryFactor)
    rope = RoPE(dimensions: rotaryDims, traditional: false, base: theta)
  }

  func callAsFunction(
    _ x: MLXArray, mask: MLXFast.ScaledDotProductAttentionMaskMode, cache: KVCache?
  ) -> MLXArray {
    let batch = x.dim(0)
    let length = x.dim(1)

    var q = wq(x).reshaped(batch, length, numAttentionHeads, headDim).transposed(0, 2, 1, 3)
    var k = wk(x).reshaped(batch, length, numKeyValueHeads, headDim).transposed(0, 2, 1, 3)
    var v = wv(x).reshaped(batch, length, numKeyValueHeads, vHeadDim).transposed(0, 2, 1, 3)
    if let valueScale {
      v = v * valueScale
    }

    let offset = cache?.ropeOffset
    q = applyRotaryPosition(rope, to: q, offset: offset)
    k = applyRotaryPosition(rope, to: k, offset: offset)

    let output = mimoAttentionWithSinks(
      queries: q, keys: k, values: v, cache: cache, scale: scale, mask: mask,
      sinks: hasSinks ? attentionSinkBias : nil
    )
    .transposed(0, 2, 1, 3)
    .reshaped(batch, length, numAttentionHeads * vHeadDim)

    return wo(output)
  }

  override func updateMissing(
    parameter: String, verify: VerifyUpdate, path: [String], modulePath: [String]
  ) throws {
    if parameter == "attention_sink_bias" {
      // Allow omitted sink bias weights while keeping initialized ones or default bias.
      return
    }
    try super.updateMissing(parameter: parameter, verify: verify, path: path, modulePath: modulePath)
  }
}

final class NativeMiMoV2FlashMLP: Module, UnaryLayer {
  @ModuleInfo(key: "gate_proj") var gateProj: Linear
  @ModuleInfo(key: "up_proj") var upProj: Linear
  @ModuleInfo(key: "down_proj") var downProj: Linear

  init(_ config: NativeMiMoV2FlashConfiguration, hiddenSize: Int? = nil, intermediateSize: Int? = nil) {
    let h = hiddenSize ?? config.hiddenSize
    let m = intermediateSize ?? config.intermediateSize
    _gateProj.wrappedValue = Linear(h, m, bias: false)
    _upProj.wrappedValue = Linear(h, m, bias: false)
    _downProj.wrappedValue = Linear(m, h, bias: false)
  }

  func callAsFunction(_ x: MLXArray) -> MLXArray {
    downProj(silu(gateProj(x)) * upProj(x))
  }
}

final class NativeMiMoV2FlashMoEGate: Module {
  let topK: Int
  let normTopkProb: Bool
  let nRoutedExperts: Int
  let routedScalingFactor: Float
  let nGroup: Int
  let topkGroup: Int

  @ParameterInfo(key: "weight") var weight: MLXArray
  @ParameterInfo(key: "e_score_correction_bias") var eScoreCorrectionBias: MLXArray

  init(_ config: NativeMiMoV2FlashConfiguration) {
    let routed = config.nRoutedExperts ?? 1
    topK = config.numExpertsPerTok
    normTopkProb = config.normTopkProb
    nRoutedExperts = routed
    routedScalingFactor = config.routedScalingFactor ?? 1.0
    nGroup = config.nGroup
    topkGroup = config.topkGroup
    _weight.wrappedValue = MLXArray.zeros([routed, config.hiddenSize])
    _eScoreCorrectionBias.wrappedValue = MLXArray.zeros([routed])
    super.init()
  }

  func callAsFunction(_ x: MLXArray) -> (MLXArray, MLXArray) {
    mimoGroupExpertSelect(
      gates: matmul(x, weight.T),
      eScoreCorrectionBias: eScoreCorrectionBias,
      topK: topK,
      nGroup: nGroup,
      topkGroup: topkGroup,
      routedScalingFactor: routedScalingFactor,
      normTopkProb: normTopkProb
    )
  }
}

final class NativeMiMoV2FlashMoE: Module, UnaryLayer {
  let gate: NativeMiMoV2FlashMoEGate
  @ModuleInfo(key: "switch_mlp") var switchMLP: SwitchGLU
  @ModuleInfo(key: "shared_experts") var sharedExperts: NativeMiMoV2FlashMLP?

  init(_ config: NativeMiMoV2FlashConfiguration) {
    let routed = config.nRoutedExperts ?? 1
    gate = NativeMiMoV2FlashMoEGate(config)
    _switchMLP.wrappedValue = SwitchGLU(
      inputDims: config.hiddenSize,
      hiddenDims: config.moeIntermediateSize,
      numExperts: routed
    )
    if let shared = config.nSharedExperts {
      _sharedExperts.wrappedValue = NativeMiMoV2FlashMLP(
        config, intermediateSize: config.moeIntermediateSize * shared)
    }
    super.init()
  }

  func callAsFunction(_ x: MLXArray) -> MLXArray {
    let (indices, scores) = gate(x)
    var y = switchMLP(x, indices)
    y = weightedExpertSum(y, scores).asType(y.dtype)
    if let sharedExperts {
      y = y + sharedExperts(x)
    }
    return y
  }
}

final class NativeMiMoV2FlashDecoderLayer: Module {
  @ModuleInfo(key: "self_attn") var selfAttn: NativeMiMoV2FlashAttention
  let mlp: UnaryLayer
  let isSlidingWindow: Bool

  @ModuleInfo(key: "input_layernorm") var inputLayerNorm: RMSNorm
  @ModuleInfo(key: "post_attention_layernorm") var postAttentionLayerNorm: RMSNorm

  init(_ config: NativeMiMoV2FlashConfiguration, isMoe: Bool, isSlidingWindow: Bool) {
    self.isSlidingWindow = isSlidingWindow
    _selfAttn.wrappedValue = NativeMiMoV2FlashAttention(config, isSlidingWindow: isSlidingWindow)
    self.mlp = isMoe ? NativeMiMoV2FlashMoE(config) : NativeMiMoV2FlashMLP(config)
    _inputLayerNorm.wrappedValue = RMSNorm(dimensions: config.hiddenSize, eps: config.layernormEpsilon)
    _postAttentionLayerNorm.wrappedValue = RMSNorm(dimensions: config.hiddenSize, eps: config.layernormEpsilon)
  }

  func callAsFunction(
    _ x: MLXArray, mask: MLXFast.ScaledDotProductAttentionMaskMode, cache: KVCache?
  ) -> MLXArray {
    let residual = x + selfAttn(inputLayerNorm(x), mask: mask, cache: cache)
    return residual + mlp(postAttentionLayerNorm(residual))
  }
}

final class NativeMiMoV2FlashModelInner: Module {
  @ModuleInfo(key: "embed_tokens") var embedTokens: Embedding
  let layers: [NativeMiMoV2FlashDecoderLayer]
  @ModuleInfo(key: "norm") var norm: RMSNorm

  private let swaIndex: Int?
  private let fullIndex: Int?
  private let slidingWindowSize: Int
  private let hybridLayerPattern: [Int]

  init(_ config: NativeMiMoV2FlashConfiguration) {
    _embedTokens.wrappedValue = Embedding(
      embeddingCount: config.vocabularySize, dimensions: config.hiddenSize)
    layers = (0..<config.hiddenLayers).map { index in
      NativeMiMoV2FlashDecoderLayer(
        config,
        isMoe: config.moeLayerFreq[index] == 1,
        isSlidingWindow: config.hybridLayerPattern[index] == 1)
    }
    _norm.wrappedValue = RMSNorm(dimensions: config.hiddenSize, eps: config.layernormEpsilon)
    swaIndex = config.hybridLayerPattern.firstIndex(of: 1)
    fullIndex = config.hybridLayerPattern.firstIndex(of: 0)
    slidingWindowSize = config.slidingWindowSize
    hybridLayerPattern = config.hybridLayerPattern
  }

  func callAsFunction(_ inputs: MLXArray, cache: [KVCache]?) -> MLXArray {
    var h = embedTokens(inputs)
    let fullMask: MLXFast.ScaledDotProductAttentionMaskMode =
      fullIndex.map { createAttentionMask(h: h, cache: cache?[$0]) } ?? .none
    let swaMask: MLXFast.ScaledDotProductAttentionMaskMode =
      swaIndex.map { createAttentionMask(h: h, cache: cache?[$0], windowSize: slidingWindowSize) } ?? .none

    for (index, layer) in layers.enumerated() {
      let mask = hybridLayerPattern[index] == 1 ? swaMask : fullMask
      h = layer(h, mask: mask, cache: cache?[index])
    }
    return norm(h)
  }
}

// MARK: - Top-level LanguageModel

final class NativeMiMoV2FlashModel: Module, LLMModel, KVCacheDimensionProvider, LoRAModel {
  let modelType: String
  let vocabularySize: Int
  let kvHeads: [Int]
  let model: NativeMiMoV2FlashModelInner
  let configuration: NativeMiMoV2FlashConfiguration

  @ModuleInfo(key: "lm_head") var lmHead: Linear

  var loraLayers: [Module] { model.layers }

  init(_ config: NativeMiMoV2FlashConfiguration) {
    configuration = config
    modelType = config.modelType
    vocabularySize = config.vocabularySize
    kvHeads = config.hybridLayerPattern.map { $0 == 1 ? config.swaKvHeads : config.kvHeads }
    model = NativeMiMoV2FlashModelInner(config)
    _lmHead.wrappedValue = Linear(config.hiddenSize, config.vocabularySize, bias: false)
  }

  func callAsFunction(_ inputs: MLXArray, cache: [KVCache]?) -> MLXArray {
    lmHead(model(inputs, cache: cache))
  }

  /// Dequantizes blockwise FP8 weights (`weight_scale_inv`), stacks per-expert tensors into
  /// `switch_mlp`, and drops `model.mtp*` speculation weights.
  func sanitize(weights: [String: MLXArray]) -> [String: MLXArray] {
    func dequantFP8(_ weight: MLXArray, scaleInv: MLXArray) -> MLXArray {
      let block = 128
      let unpacked = weight.dtype == .uint8 ? fromFP8(weight, dtype: .bfloat16) : weight.asType(.bfloat16)
      guard unpacked.ndim == 2, scaleInv.ndim == 2 else { return unpacked }
      let (rows, cols) = (unpacked.dim(0), unpacked.dim(1))
      let padBottom = max(0, block * scaleInv.dim(0) - rows)
      let padSide = max(0, block * scaleInv.dim(1) - cols)
      var paddedWeight =
        (padBottom > 0 || padSide > 0)
        ? padded(unpacked, widths: [.init((0, padBottom)), .init((0, padSide))])
        : unpacked
      paddedWeight = paddedWeight.reshaped([scaleInv.dim(0), block, scaleInv.dim(1), block])
      let scaled = paddedWeight * scaleInv.asType(.bfloat16)[0..., .newAxis, 0..., .newAxis]
      return scaled.reshaped([scaleInv.dim(0) * block, scaleInv.dim(1) * block])[0..<rows, 0..<cols]
        .asType(.bfloat16)
    }

    var sanitized = [String: MLXArray]()
    for (key, value) in weights where !key.hasPrefix("model.mtp") && !key.contains("rotary_emb.inv_freq") {
      if key.hasSuffix("weight_scale_inv") {
        let weightKey = String(key.dropLast("_scale_inv".count))
        if let weight = weights[weightKey] {
          sanitized[weightKey] = dequantFP8(weight, scaleInv: value)
        }
      } else if sanitized[key] == nil {
        sanitized[key] = value
      }
    }

    if let routed = configuration.nRoutedExperts, routed > 0 {
      for layerIndex in 0..<configuration.hiddenLayers {
        let prefix = "model.layers.\(layerIndex)"
        for proj in ["gate_proj", "down_proj", "up_proj"] {
          for suffix in ["weight", "scales", "biases"] {
            let probe = "\(prefix).mlp.experts.0.\(proj).\(suffix)"
            guard sanitized[probe] != nil else { continue }
            var stackedExperts = [MLXArray]()
            stackedExperts.reserveCapacity(routed)
            var complete = true
            for expertIndex in 0..<routed {
              let expertKey = "\(prefix).mlp.experts.\(expertIndex).\(proj).\(suffix)"
              guard let tensor = sanitized[expertKey] else {
                complete = false
                break
              }
              stackedExperts.append(tensor)
            }
            guard complete else { continue }
            for expertIndex in 0..<routed {
              sanitized.removeValue(forKey: "\(prefix).mlp.experts.\(expertIndex).\(proj).\(suffix)")
            }
            sanitized["\(prefix).mlp.switch_mlp.\(proj).\(suffix)"] = stacked(stackedExperts)
          }
        }
      }
    }

    return sanitized
  }

  func newCache(parameters: GenerateParameters?) throws -> [KVCache] {
    if configuration.addFullAttentionSinkBias && parameters?.kvBits != nil {
      throw CoreFailure(
        code: "invalid_input",
        message: "MiMo-V2-Flash full-attention layers use learned attention sinks and do not support quantized KV caches.")
    }
    return try model.layers.map { layer in
      try makeHybridAttentionKVCache(
        parameters: parameters,
        slidingWindow: configuration.slidingWindowSize,
        usesSlidingWindow: layer.isSlidingWindow)
    }
  }
}
