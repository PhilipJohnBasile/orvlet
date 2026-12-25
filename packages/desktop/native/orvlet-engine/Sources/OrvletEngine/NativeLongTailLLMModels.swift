// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Native MLX Swift decoders for Row 3340 (`specs/orvlet-engine-longtail-llms.md`):
// All 18 non-Raon long-tail families (19 registered `model_type` strings):
// - On-disk checkpoint families (8):
//   `internlm3`, `minicpm3`, `youtu_llm`, `mellum`, `exaone`, `olmo`, `nemotron`, `k2_horizon`
// - Additional `mlx_lm` / `mlx_vlm` families (10):
//   `telechat3`, `klear`, `afm7`, `nemotron_nas` (`nemotron-nas`), `dbrx`, `phi3small`,
//   `phixtral`, `talkie`, `hrm_text`, `xing4_0`

import Foundation
import MLX
import MLXLLM
import MLXLMCommon
import MLXNN

// MARK: - Shared Helpers, Dynamic NTK RoPE & Norms

private func ltInt(_ dict: [String: Any], _ key: String) -> Int? {
  if let i = dict[key] as? Int { return i }
  if let n = dict[key] as? NSNumber, !(dict[key] is Bool) { return n.intValue }
  return nil
}

private func ltFloat(_ dict: [String: Any], _ key: String) -> Float? {
  if let f = dict[key] as? Float { return f }
  if let d = dict[key] as? Double { return Float(d) }
  if let n = dict[key] as? NSNumber, !(dict[key] is Bool) { return n.floatValue }
  return nil
}

private func ltBool(_ dict: [String: Any], _ key: String) -> Bool? {
  dict[key] as? Bool
}

private func ltStringOrNumberDict(_ raw: [String: Any]?) -> [String: StringOrNumber]? {
  guard let raw, !raw.isEmpty else { return nil }
  guard let data = try? JSONSerialization.data(withJSONObject: raw),
    let decoded = try? JSONDecoder().decode([String: StringOrNumber].self, from: data)
  else { return nil }
  return decoded
}

private func ltJSONDict(_ data: Data) throws -> [String: Any] {
  guard let root = try JSONSerialization.jsonObject(with: data) as? [String: Any] else {
    throw DecodingError.dataCorrupted(.init(codingPath: [], debugDescription: "Expected JSON object"))
  }
  return (root["text_config"] as? [String: Any]) ?? root
}

/// Dynamic NTK scaling RoPE matching `mlx_lm.models.rope_utils.DynamicNTKScalingRoPE`
/// (required for `internlm3`, absent from pinned `mlx-swift-lm`'s `initializeRope`).
final class NativeLongTailDynamicNTKScalingRoPE: Module, OffsetLayer, ArrayOffsetLayer {
  let dims: Int
  let maxPositionEmbeddings: Int
  let traditional: Bool
  let base: Float
  let factor: Float

  init(dims: Int, maxPositionEmbeddings: Int, traditional: Bool, base: Float, factor: Float) {
    self.dims = dims
    self.maxPositionEmbeddings = max(1, maxPositionEmbeddings)
    self.traditional = traditional
    self.base = base
    self.factor = factor
    super.init()
  }

  private func adjustedBase(seqLen: Int) -> Float {
    let effLen = max(seqLen, maxPositionEmbeddings)
    return base * pow(
      (factor * Float(effLen) / Float(maxPositionEmbeddings)) - (factor - 1.0),
      Float(dims) / Float(max(2, dims - 2)))
  }

  func callAsFunction(_ x: MLXArray, offset: Int = 0) -> MLXArray {
    let scaledBase = adjustedBase(seqLen: x.dim(-2) + offset)
    return MLXFast.RoPE(
      x, dimensions: dims, traditional: traditional, base: scaledBase, scale: 1.0, offset: offset)
  }

  func callAsFunction(_ x: MLXArray, offset: MLXArray) -> MLXArray {
    let off = Int(offset.max().item(Int32.self))
    let scaledBase = adjustedBase(seqLen: x.dim(-2) + off)
    return MLXFast.RoPE(
      x, dimensions: dims, traditional: traditional, base: scaledBase, scale: 1.0, offset: offset)
  }
}

private func ltInitializeRope(
  dims: Int,
  base: Float,
  traditional: Bool,
  scalingConfig: [String: StringOrNumber]?,
  maxPositionEmbeddings: Int?
) -> RoPELayer {
  if let cfg = scalingConfig,
    case .string(let ropeType) = (cfg["type"] ?? cfg["rope_type"]),
    ropeType == "dynamic"
  {
    let factor = cfg["factor"]?.asFloat() ?? 1.0
    return NativeLongTailDynamicNTKScalingRoPE(
      dims: dims,
      maxPositionEmbeddings: maxPositionEmbeddings ?? 2048,
      traditional: traditional,
      base: base,
      factor: factor)
  }
  return initializeRope(
    dims: dims, base: base, traditional: traditional,
    scalingConfig: scalingConfig, maxPositionEmbeddings: maxPositionEmbeddings)
}

/// K2 Horizon grouped RMSNorm (`k2_horizon_mlx.py` `GroupRMSNorm`).
final class NativeGroupRMSNorm: Module {
  let groups: Int
  let eps: Float
  @ModuleInfo(key: "weight") var weight: MLXArray

  init(dims: Int, eps: Float, groups: Int) {
    self.groups = max(1, groups)
    self.eps = eps
    self._weight.wrappedValue = MLXArray.ones([dims])
    super.init()
  }

  func callAsFunction(_ x: MLXArray) -> MLXArray {
    let u = x.reshaped(Array(x.shape.dropLast()) + [groups, -1])
    let ones = MLXArray.ones([u.dim(-1)], dtype: u.dtype)
    let normed = MLXFast.rmsNorm(u, weight: ones, eps: eps)
    return weight * normed.flattened(start: -2, end: -1)
  }
}

/// Nemotron 1P LayerNorm (`weight + 1`, with bias), matching `mlx_lm.models.nemotron.NemotronLayerNorm1P`.
final class NativeNemotronLayerNorm1P: Module {
  let eps: Float
  @ModuleInfo(key: "weight") var weight: MLXArray
  @ModuleInfo(key: "bias") var bias: MLXArray

  init(dims: Int, eps: Float) {
    self.eps = eps
    self._weight.wrappedValue = MLXArray.zeros([dims])
    self._bias.wrappedValue = MLXArray.zeros([dims])
    super.init()
  }

  func callAsFunction(_ x: MLXArray) -> MLXArray {
    MLXFast.layerNorm(x, weight: weight + Float(1.0), bias: bias, eps: eps)
  }
}

/// Weightless LayerNorm (`nn.LayerNorm(dims, affine=False)` / `OlmoLayerNorm`).
private func ltWeightlessLayerNorm(_ x: MLXArray, eps: Float = 1e-5) -> MLXArray {
  MLXFast.layerNorm(x.asType(.float32), weight: nil, bias: nil, eps: eps).asType(x.dtype)
}

/// Weightless RMSNorm (`mx.fast.rms_norm(x, None, eps)`).
private func ltWeightlessRMSNorm(_ x: MLXArray, eps: Float) -> MLXArray {
  MLXFast.rmsNorm(x, weight: MLXArray.ones([x.dim(-1)], dtype: x.dtype), eps: eps)
}

/// Shared SwiGLU MLP with standard `gate_proj` / `up_proj` / `down_proj` keys.
final class NativeLTSwiGLUMLP: Module {
  @ModuleInfo(key: "gate_proj") var gateProj: Linear
  @ModuleInfo(key: "down_proj") var downProj: Linear
  @ModuleInfo(key: "up_proj") var upProj: Linear

  init(hiddenSize: Int, intermediateSize: Int, bias: Bool = false) {
    self._gateProj.wrappedValue = Linear(hiddenSize, intermediateSize, bias: bias)
    self._downProj.wrappedValue = Linear(intermediateSize, hiddenSize, bias: bias)
    self._upProj.wrappedValue = Linear(hiddenSize, intermediateSize, bias: bias)
    super.init()
  }

  func callAsFunction(_ x: MLXArray) -> MLXArray {
    downProj(silu(gateProj(x)) * upProj(x))
  }
}

/// SwitchMLP (`fc1` -> GELU(approx: precise) -> `fc2`) matching `mlx_lm.models.switch_layers.SwitchMLP`.
final class NativeSwitchMLP: Module {
  @ModuleInfo(key: "fc1") var fc1: SwitchLinear
  @ModuleInfo(key: "fc2") var fc2: SwitchLinear

  init(inputDims: Int, hiddenDims: Int, numExperts: Int, bias: Bool = false) {
    self._fc1.wrappedValue = SwitchLinear(
      inputDims: inputDims, outputDims: hiddenDims, numExperts: numExperts, bias: bias)
    self._fc2.wrappedValue = SwitchLinear(
      inputDims: hiddenDims, outputDims: inputDims, numExperts: numExperts, bias: bias)
    super.init()
  }

  func callAsFunction(_ x: MLXArray, _ indices: MLXArray) -> MLXArray {
    var xExp = x.expandedDimensions(axes: [-2, -3])
    let stopped = stopGradient(indices)
    let doSort = stopped.size >= 64
    var idx = stopped
    var invOrder: MLXArray? = nil
    if doSort {
      (xExp, idx, invOrder) = gatherSort(x: xExp, indices: stopped)
    }
    var h = fc1(xExp, idx, sortedIndices: doSort)
    h = geluApproximate(h)
    var out = fc2(h, idx, sortedIndices: doSort)
    if let invOrder {
      out = scatterUnsort(x: out, invOrder: invOrder, shape: stopped.shape)
    }
    return out.squeezed(axis: -2)
  }
}

// MARK: - 1. InternLM3 (`internlm3`) & 9. TeleChat3 (`telechat3`)

public struct NativeStandardGQAConfiguration: Sendable {
  public let modelType: String
  public let hiddenSize: Int
  public let numHiddenLayers: Int
  public let intermediateSize: Int
  public let numAttentionHeads: Int
  public let numKeyValueHeads: Int
  public let headDim: Int
  public let rmsNormEps: Float
  public let vocabSize: Int
  public let attentionBias: Bool
  public let mlpBias: Bool
  public let maxPositionEmbeddings: Int
  public let ropeTheta: Float
  public let ropeTraditional: Bool
  public let ropeScaling: [String: StringOrNumber]?
  public let tieWordEmbeddings: Bool

  public init(data: Data, defaultModelType: String) throws {
    let d = try ltJSONDict(data)
    self.modelType = (d["model_type"] as? String) ?? defaultModelType
    self.hiddenSize = ltInt(d, "hidden_size") ?? 4096
    self.numHiddenLayers = ltInt(d, "num_hidden_layers") ?? 32
    self.intermediateSize = ltInt(d, "intermediate_size") ?? 10240
    self.numAttentionHeads = ltInt(d, "num_attention_heads") ?? 32
    self.numKeyValueHeads = ltInt(d, "num_key_value_heads") ?? self.numAttentionHeads
    self.headDim = ltInt(d, "head_dim") ?? (self.hiddenSize / max(1, self.numAttentionHeads))
    self.rmsNormEps = ltFloat(d, "rms_norm_eps") ?? 1e-5
    self.vocabSize = ltInt(d, "vocab_size") ?? 128512
    self.attentionBias = ltBool(d, "qkv_bias") ?? ltBool(d, "attention_bias") ?? false
    self.mlpBias = ltBool(d, "bias") ?? ltBool(d, "mlp_bias") ?? false
    self.maxPositionEmbeddings = ltInt(d, "max_position_embeddings") ?? 32768
    self.ropeTheta = ltFloat(d, "rope_theta") ?? 10000.0
    self.ropeTraditional = ltBool(d, "rope_traditional") ?? false
    self.ropeScaling = ltStringOrNumberDict(d["rope_scaling"] as? [String: Any])
    self.tieWordEmbeddings = ltBool(d, "tie_word_embeddings") ?? false
  }
}

final class NativeStandardGQAAttention: Module {
  let nHeads: Int
  let nKVHeads: Int
  let headDim: Int
  let scale: Float

  @ModuleInfo(key: "q_proj") var qProj: Linear
  @ModuleInfo(key: "k_proj") var kProj: Linear
  @ModuleInfo(key: "v_proj") var vProj: Linear
  @ModuleInfo(key: "o_proj") var oProj: Linear
  let rope: RoPELayer

  init(_ config: NativeStandardGQAConfiguration) {
    self.nHeads = config.numAttentionHeads
    self.nKVHeads = config.numKeyValueHeads
    self.headDim = config.headDim
    self.scale = pow(Float(headDim), -0.5)
    self._qProj.wrappedValue = Linear(config.hiddenSize, nHeads * headDim, bias: config.attentionBias)
    self._kProj.wrappedValue = Linear(config.hiddenSize, nKVHeads * headDim, bias: config.attentionBias)
    self._vProj.wrappedValue = Linear(config.hiddenSize, nKVHeads * headDim, bias: config.attentionBias)
    self._oProj.wrappedValue = Linear(nHeads * headDim, config.hiddenSize, bias: config.attentionBias)
    self.rope = ltInitializeRope(
      dims: headDim, base: config.ropeTheta, traditional: config.ropeTraditional,
      scalingConfig: config.ropeScaling, maxPositionEmbeddings: config.maxPositionEmbeddings)
    super.init()
  }

  func callAsFunction(
    _ x: MLXArray, mask: MLXFast.ScaledDotProductAttentionMaskMode, cache: KVCache?
  ) -> MLXArray {
    let B = x.dim(0), L = x.dim(1)
    var q = qProj(x).reshaped([B, L, nHeads, headDim]).transposed(0, 2, 1, 3)
    var k = kProj(x).reshaped([B, L, nKVHeads, headDim]).transposed(0, 2, 1, 3)
    var v = vProj(x).reshaped([B, L, nKVHeads, headDim]).transposed(0, 2, 1, 3)
    if let cache {
      q = rope(q, offset: cache.offset)
      k = rope(k, offset: cache.offset)
      (k, v) = cache.update(keys: k, values: v)
    } else {
      q = rope(q, offset: 0)
      k = rope(k, offset: 0)
    }
    let out = MLXFast.scaledDotProductAttention(
      queries: q, keys: k, values: v, scale: scale, mask: mask
    ).transposed(0, 2, 1, 3).reshaped([B, L, -1])
    return oProj(out)
  }
}

final class NativeStandardGQABlock: Module {
  @ModuleInfo(key: "self_attn") var selfAttn: NativeStandardGQAAttention
  @ModuleInfo(key: "mlp") var mlp: NativeLTSwiGLUMLP
  @ModuleInfo(key: "input_layernorm") var inputLayerNorm: RMSNorm
  @ModuleInfo(key: "post_attention_layernorm") var postAttentionLayerNorm: RMSNorm

  init(_ config: NativeStandardGQAConfiguration) {
    self._selfAttn.wrappedValue = NativeStandardGQAAttention(config)
    self._mlp.wrappedValue = NativeLTSwiGLUMLP(
      hiddenSize: config.hiddenSize, intermediateSize: config.intermediateSize, bias: config.mlpBias)
    self._inputLayerNorm.wrappedValue = RMSNorm(dimensions: config.hiddenSize, eps: config.rmsNormEps)
    self._postAttentionLayerNorm.wrappedValue = RMSNorm(dimensions: config.hiddenSize, eps: config.rmsNormEps)
    super.init()
  }

  func callAsFunction(
    _ x: MLXArray, mask: MLXFast.ScaledDotProductAttentionMaskMode, cache: KVCache?
  ) -> MLXArray {
    let h = x + selfAttn(inputLayerNorm(x), mask: mask, cache: cache)
    return h + mlp(postAttentionLayerNorm(h))
  }
}

final class NativeStandardGQAInnerModel: Module {
  @ModuleInfo(key: "embed_tokens") var embedTokens: Embedding
  let layers: [NativeStandardGQABlock]
  let norm: RMSNorm

  init(_ config: NativeStandardGQAConfiguration) {
    self._embedTokens.wrappedValue = Embedding(embeddingCount: config.vocabSize, dimensions: config.hiddenSize)
    self.layers = (0 ..< config.numHiddenLayers).map { _ in NativeStandardGQABlock(config) }
    self.norm = RMSNorm(dimensions: config.hiddenSize, eps: config.rmsNormEps)
    super.init()
  }

  func callAsFunction(_ inputs: MLXArray, cache: [KVCache]?) -> MLXArray {
    var h = embedTokens(inputs)
    let mask = createAttentionMask(h: h, cache: cache?.first)
    for (i, layer) in layers.enumerated() {
      let c = (cache != nil && i < cache!.count) ? cache![i] : nil
      h = layer(h, mask: mask, cache: c)
    }
    return norm(h)
  }
}

/// Shared native decoder for `internlm3` (with `DynamicNTKScalingRoPE`) and `telechat3` (with `telechat3-yarn`).
public final class NativeStandardGQAModel: Module, LLMModel, KVCacheDimensionProvider {
  public let config: NativeStandardGQAConfiguration
  public let vocabularySize: Int
  public let kvHeads: [Int]

  @ModuleInfo(key: "model") var model: NativeStandardGQAInnerModel
  @ModuleInfo(key: "lm_head") var lmHead: Linear?

  public init(_ config: NativeStandardGQAConfiguration) {
    self.config = config
    self.vocabularySize = config.vocabSize
    self.kvHeads = Array(repeating: config.numKeyValueHeads, count: config.numHiddenLayers)
    self._model.wrappedValue = NativeStandardGQAInnerModel(config)
    self._lmHead.wrappedValue = config.tieWordEmbeddings ? nil : Linear(config.hiddenSize, config.vocabSize, bias: false)
    super.init()
  }

  public func callAsFunction(_ inputs: MLXArray, cache: [KVCache]?) -> MLXArray {
    let out = model(inputs, cache: cache)
    if let lmHead { return lmHead(out) }
    return model.embedTokens.asLinear(out)
  }

  public func newCache(parameters: GenerateParameters?) -> [KVCache] {
    (0 ..< config.numHiddenLayers).map { _ in KVCacheSimple() }
  }

  public var loraLayers: [Module] { model.layers }

  public func sanitize(weights: [String: MLXArray]) -> [String: MLXArray] {
    var w = weights.filter { !$0.key.contains("inv_freq") }
    if config.tieWordEmbeddings {
      w.removeValue(forKey: "lm_head.weight")
      w.removeValue(forKey: "lm_head.scales")
      w.removeValue(forKey: "lm_head.biases")
    }
    return w
  }
}

// MARK: - 2. MiniCPM3 (`minicpm3`)

public struct NativeMiniCPM3Configuration: Sendable {
  public let modelType: String
  public let hiddenSize: Int
  public let dimModelBase: Int
  public let numHiddenLayers: Int
  public let intermediateSize: Int
  public let numAttentionHeads: Int
  public let rmsNormEps: Float
  public let vocabSize: Int
  public let numKeyValueHeads: Int
  public let qLoraRank: Int
  public let qkNopeHeadDim: Int
  public let qkRopeHeadDim: Int
  public let kvLoraRank: Int
  public let scaleDepth: Float
  public let scaleEmb: Float
  public let maxPositionEmbeddings: Int
  public let attentionBias: Bool
  public let ropeTheta: Float
  public let ropeTraditional: Bool
  public let ropeScaling: [String: StringOrNumber]?
  public let tieWordEmbeddings: Bool

  public init(data: Data) throws {
    let d = try ltJSONDict(data)
    self.modelType = (d["model_type"] as? String) ?? "minicpm3"
    self.hiddenSize = ltInt(d, "hidden_size") ?? 2560
    self.dimModelBase = ltInt(d, "dim_model_base") ?? 256
    self.numHiddenLayers = ltInt(d, "num_hidden_layers") ?? 62
    self.intermediateSize = ltInt(d, "intermediate_size") ?? 6400
    self.numAttentionHeads = ltInt(d, "num_attention_heads") ?? 40
    self.rmsNormEps = ltFloat(d, "rms_norm_eps") ?? 1e-5
    self.vocabSize = ltInt(d, "vocab_size") ?? 73448
    self.numKeyValueHeads = ltInt(d, "num_key_value_heads") ?? self.numAttentionHeads
    self.qLoraRank = ltInt(d, "q_lora_rank") ?? 768
    self.qkNopeHeadDim = ltInt(d, "qk_nope_head_dim") ?? 64
    self.qkRopeHeadDim = ltInt(d, "qk_rope_head_dim") ?? 32
    self.kvLoraRank = ltInt(d, "kv_lora_rank") ?? 256
    self.scaleDepth = ltFloat(d, "scale_depth") ?? 1.4
    self.scaleEmb = ltFloat(d, "scale_emb") ?? 12.0
    self.maxPositionEmbeddings = ltInt(d, "max_position_embeddings") ?? 32768
    self.attentionBias = ltBool(d, "attention_bias") ?? false
    self.ropeTheta = ltFloat(d, "rope_theta") ?? 1_000_000.0
    self.ropeTraditional = ltBool(d, "rope_traditional") ?? false
    self.ropeScaling = ltStringOrNumberDict(d["rope_scaling"] as? [String: Any])
    self.tieWordEmbeddings = ltBool(d, "tie_word_embeddings") ?? false
  }
}

final class NativeMiniCPM3Attention: Module {
  let numHeads: Int
  let qkNopeHeadDim: Int
  let qkRopeHeadDim: Int
  let kvLoraRank: Int
  let vHeadDim: Int
  let qHeadDim: Int
  let softmaxScale: Float

  @ModuleInfo(key: "q_a_proj") var qAProj: Linear
  @ModuleInfo(key: "q_a_layernorm") var qALayerNorm: RMSNorm
  @ModuleInfo(key: "q_b_proj") var qBProj: Linear
  @ModuleInfo(key: "kv_a_proj_with_mqa") var kvAProjWithMQA: Linear
  @ModuleInfo(key: "kv_a_layernorm") var kvALayerNorm: RMSNorm
  @ModuleInfo(key: "kv_b_proj") var kvBProj: Linear
  @ModuleInfo(key: "o_proj") var oProj: Linear
  let rope: RoPELayer

  init(_ config: NativeMiniCPM3Configuration) {
    self.numHeads = config.numAttentionHeads
    self.qkNopeHeadDim = config.qkNopeHeadDim
    self.qkRopeHeadDim = config.qkRopeHeadDim
    self.kvLoraRank = config.kvLoraRank
    self.vHeadDim = config.hiddenSize / max(1, config.numAttentionHeads)
    self.qHeadDim = qkNopeHeadDim + qkRopeHeadDim
    self.softmaxScale = pow(Float(qHeadDim), -0.5)

    self._qAProj.wrappedValue = Linear(config.hiddenSize, config.qLoraRank, bias: config.attentionBias)
    self._qALayerNorm.wrappedValue = RMSNorm(dimensions: config.qLoraRank)
    self._qBProj.wrappedValue = Linear(config.qLoraRank, numHeads * qHeadDim, bias: false)
    self._kvAProjWithMQA.wrappedValue = Linear(config.hiddenSize, kvLoraRank + qkRopeHeadDim, bias: config.attentionBias)
    self._kvALayerNorm.wrappedValue = RMSNorm(dimensions: kvLoraRank)
    self._kvBProj.wrappedValue = Linear(kvLoraRank, numHeads * (qkNopeHeadDim + vHeadDim), bias: false)
    self._oProj.wrappedValue = Linear(numHeads * vHeadDim, config.hiddenSize, bias: config.attentionBias)

    if let rs = config.ropeScaling {
      let origMax = rs["original_max_position_embeddings"]?.asInt() ?? 4096
      let shortF = rs["short_factor"]?.asFloats() ?? [1.0]
      let longF = rs["long_factor"]?.asFloats() ?? [1.0]
      self.rope = SuScaledRoPE(
        dimensions: qkRopeHeadDim, base: config.ropeTheta,
        maxPositionEmbeddings: config.maxPositionEmbeddings,
        originalMaxPositionEmbeddings: origMax,
        shortFactor: shortF, longFactor: longF)
    } else {
      self.rope = RoPE(dimensions: qkRopeHeadDim, traditional: config.ropeTraditional, base: config.ropeTheta)
    }
    super.init()
  }

  func callAsFunction(
    _ x: MLXArray, mask: MLXFast.ScaledDotProductAttentionMaskMode, cache: KVCache?
  ) -> MLXArray {
    let B = x.dim(0), L = x.dim(1)
    let q = qBProj(qALayerNorm(qAProj(x))).reshaped([B, L, numHeads, qHeadDim]).transposed(0, 2, 1, 3)
    let qNope = q[.ellipsis, 0 ..< qkNopeHeadDim]
    var qPe = q[.ellipsis, qkNopeHeadDim...]

    let compKV = kvAProjWithMQA(x)
    let latent = compKV[.ellipsis, 0 ..< kvLoraRank]
    var kPe = compKV[.ellipsis, kvLoraRank...].reshaped([B, L, 1, qkRopeHeadDim]).transposed(0, 2, 1, 3)

    let kv = kvBProj(kvALayerNorm(latent)).reshaped([B, L, numHeads, qkNopeHeadDim + vHeadDim]).transposed(0, 2, 1, 3)
    let kNope = kv[.ellipsis, 0 ..< qkNopeHeadDim]
    var values = kv[.ellipsis, qkNopeHeadDim...]

    if let cache {
      qPe = rope(qPe, offset: cache.offset)
      kPe = rope(kPe, offset: cache.offset)
    } else {
      qPe = rope(qPe, offset: 0)
      kPe = rope(kPe, offset: 0)
    }

    let kPeBroad = broadcast(kPe, to: [B, numHeads, L, qkRopeHeadDim])
    let queries = concatenated([qNope, qPe], axis: -1)
    var keys = concatenated([kNope, kPeBroad], axis: -1)
    if let cache {
      (keys, values) = cache.update(keys: keys, values: values)
    }

    let out = MLXFast.scaledDotProductAttention(
      queries: queries, keys: keys, values: values, scale: softmaxScale, mask: mask
    ).transposed(0, 2, 1, 3).reshaped([B, L, -1])
    return oProj(out)
  }
}

final class NativeMiniCPM3DecoderLayer: Module {
  let residualScale: Float
  @ModuleInfo(key: "self_attn") var selfAttn: NativeMiniCPM3Attention
  @ModuleInfo(key: "mlp") var mlp: NativeLTSwiGLUMLP
  @ModuleInfo(key: "input_layernorm") var inputLayerNorm: RMSNorm
  @ModuleInfo(key: "post_attention_layernorm") var postAttentionLayerNorm: RMSNorm

  init(_ config: NativeMiniCPM3Configuration) {
    self.residualScale = config.scaleDepth / sqrt(Float(config.numHiddenLayers))
    self._selfAttn.wrappedValue = NativeMiniCPM3Attention(config)
    self._mlp.wrappedValue = NativeLTSwiGLUMLP(
      hiddenSize: config.hiddenSize, intermediateSize: config.intermediateSize)
    self._inputLayerNorm.wrappedValue = RMSNorm(dimensions: config.hiddenSize, eps: config.rmsNormEps)
    self._postAttentionLayerNorm.wrappedValue = RMSNorm(dimensions: config.hiddenSize, eps: config.rmsNormEps)
    super.init()
  }

  func callAsFunction(
    _ x: MLXArray, mask: MLXFast.ScaledDotProductAttentionMaskMode, cache: KVCache?
  ) -> MLXArray {
    let h = x + selfAttn(inputLayerNorm(x), mask: mask, cache: cache) * residualScale
    return h + mlp(postAttentionLayerNorm(h)) * residualScale
  }
}

final class NativeMiniCPM3InnerModel: Module {
  let config: NativeMiniCPM3Configuration
  @ModuleInfo(key: "embed_tokens") var embedTokens: Embedding
  let layers: [NativeMiniCPM3DecoderLayer]
  let norm: RMSNorm

  init(_ config: NativeMiniCPM3Configuration) {
    self.config = config
    self._embedTokens.wrappedValue = Embedding(embeddingCount: config.vocabSize, dimensions: config.hiddenSize)
    self.layers = (0 ..< config.numHiddenLayers).map { _ in NativeMiniCPM3DecoderLayer(config) }
    self.norm = RMSNorm(dimensions: config.hiddenSize, eps: config.rmsNormEps)
    super.init()
  }

  func callAsFunction(_ inputs: MLXArray, cache: [KVCache]?) -> MLXArray {
    var h = embedTokens(inputs) * config.scaleEmb
    let mask = createAttentionMask(h: h, cache: cache?.first)
    for (i, layer) in layers.enumerated() {
      let c = (cache != nil && i < cache!.count) ? cache![i] : nil
      h = layer(h, mask: mask, cache: c)
    }
    return norm(h)
  }
}

public final class NativeMiniCPM3Model: Module, LLMModel, KVCacheDimensionProvider {
  public let config: NativeMiniCPM3Configuration
  public let vocabularySize: Int
  public let kvHeads: [Int]

  @ModuleInfo(key: "model") var model: NativeMiniCPM3InnerModel
  @ModuleInfo(key: "lm_head") var lmHead: Linear?

  public init(_ config: NativeMiniCPM3Configuration) {
    self.config = config
    self.vocabularySize = config.vocabSize
    self.kvHeads = Array(repeating: config.numAttentionHeads, count: config.numHiddenLayers)
    self._model.wrappedValue = NativeMiniCPM3InnerModel(config)
    self._lmHead.wrappedValue = config.tieWordEmbeddings ? nil : Linear(config.hiddenSize, config.vocabSize, bias: false)
    super.init()
  }

  public func callAsFunction(_ inputs: MLXArray, cache: [KVCache]?) -> MLXArray {
    let out = model(inputs, cache: cache)
    if let lmHead {
      let widthScale = Float(config.hiddenSize) / Float(max(1, config.dimModelBase))
      return lmHead(out / widthScale)
    }
    return model.embedTokens.asLinear(out)
  }

  public func newCache(parameters: GenerateParameters?) -> [KVCache] {
    (0 ..< config.numHiddenLayers).map { _ in KVCacheSimple() }
  }

  public var loraLayers: [Module] { model.layers }

  public func sanitize(weights: [String: MLXArray]) -> [String: MLXArray] {
    var w = weights.filter { !$0.key.contains("inv_freq") }
    if config.tieWordEmbeddings {
      w.removeValue(forKey: "lm_head.weight")
      w.removeValue(forKey: "lm_head.scales")
      w.removeValue(forKey: "lm_head.biases")
    }
    return w
  }
}

// MARK: - 3. Youtu-LLM (`youtu_llm`)

public struct NativeYoutuLLMConfiguration: Sendable {
  public let modelType: String
  public let vocabSize: Int
  public let hiddenSize: Int
  public let intermediateSize: Int
  public let numHiddenLayers: Int
  public let numAttentionHeads: Int
  public let numKeyValueHeads: Int
  public let kvLoraRank: Int
  public let qLoraRank: Int?
  public let qkRopeHeadDim: Int
  public let vHeadDim: Int
  public let qkNopeHeadDim: Int
  public let maxPositionEmbeddings: Int
  public let rmsNormEps: Float
  public let ropeTheta: Float
  public let ropeTraditional: Bool
  public let ropeScaling: [String: StringOrNumber]?
  public let attentionBias: Bool
  public let mlpBias: Bool
  public let tieWordEmbeddings: Bool

  public init(data: Data) throws {
    let d = try ltJSONDict(data)
    self.modelType = (d["model_type"] as? String) ?? "youtu_llm"
    self.vocabSize = ltInt(d, "vocab_size") ?? 128256
    self.hiddenSize = ltInt(d, "hidden_size") ?? 2048
    self.intermediateSize = ltInt(d, "intermediate_size") ?? 6144
    self.numHiddenLayers = ltInt(d, "num_hidden_layers") ?? 32
    self.numAttentionHeads = ltInt(d, "num_attention_heads") ?? 16
    self.numKeyValueHeads = ltInt(d, "num_key_value_heads") ?? self.numAttentionHeads
    self.kvLoraRank = ltInt(d, "kv_lora_rank") ?? 512
    self.qLoraRank = ltInt(d, "q_lora_rank")
    self.qkRopeHeadDim = ltInt(d, "qk_rope_head_dim") ?? 64
    self.vHeadDim = ltInt(d, "v_head_dim") ?? 128
    self.qkNopeHeadDim = ltInt(d, "qk_nope_head_dim") ?? 128
    self.maxPositionEmbeddings = ltInt(d, "max_position_embeddings") ?? 131072
    self.rmsNormEps = ltFloat(d, "rms_norm_eps") ?? 1e-6
    self.ropeTheta = ltFloat(d, "rope_theta") ?? 1_600_000.0
    self.ropeTraditional = ltBool(d, "rope_interleave") ?? ltBool(d, "rope_traditional") ?? true
    self.ropeScaling = ltStringOrNumberDict(d["rope_scaling"] as? [String: Any])
    self.attentionBias = ltBool(d, "attention_bias") ?? false
    self.mlpBias = ltBool(d, "mlp_bias") ?? false
    self.tieWordEmbeddings = ltBool(d, "tie_word_embeddings") ?? true
  }
}

final class NativeYoutuLLMAttention: Module {
  let numHeads: Int
  let qkRopeHeadDim: Int
  let kvLoraRank: Int
  let vHeadDim: Int
  let qkNopeHeadDim: Int
  let qHeadDim: Int
  let scale: Float

  @ModuleInfo(key: "q_proj") var qProj: Linear?
  @ModuleInfo(key: "q_a_proj") var qAProj: Linear?
  @ModuleInfo(key: "q_a_layernorm") var qALayerNorm: RMSNorm?
  @ModuleInfo(key: "q_b_proj") var qBProj: Linear?
  @ModuleInfo(key: "kv_a_proj_with_mqa") var kvAProjWithMQA: Linear
  @ModuleInfo(key: "kv_a_layernorm") var kvALayerNorm: RMSNorm
  @ModuleInfo(key: "kv_b_proj") var kvBProj: Linear
  @ModuleInfo(key: "o_proj") var oProj: Linear
  let rope: RoPELayer

  init(_ config: NativeYoutuLLMConfiguration) {
    self.numHeads = config.numAttentionHeads
    self.qkRopeHeadDim = config.qkRopeHeadDim
    self.kvLoraRank = config.kvLoraRank
    self.vHeadDim = config.vHeadDim
    self.qkNopeHeadDim = config.qkNopeHeadDim
    self.qHeadDim = qkNopeHeadDim + qkRopeHeadDim
    self.scale = pow(Float(qHeadDim), -0.5)

    if let rank = config.qLoraRank {
      self._qProj.wrappedValue = nil
      self._qAProj.wrappedValue = Linear(config.hiddenSize, rank, bias: config.attentionBias)
      self._qALayerNorm.wrappedValue = RMSNorm(dimensions: rank, eps: config.rmsNormEps)
      self._qBProj.wrappedValue = Linear(rank, numHeads * qHeadDim, bias: false)
    } else {
      self._qProj.wrappedValue = Linear(config.hiddenSize, numHeads * qHeadDim, bias: false)
      self._qAProj.wrappedValue = nil
      self._qALayerNorm.wrappedValue = nil
      self._qBProj.wrappedValue = nil
    }
    self._kvAProjWithMQA.wrappedValue = Linear(config.hiddenSize, kvLoraRank + qkRopeHeadDim, bias: config.attentionBias)
    self._kvALayerNorm.wrappedValue = RMSNorm(dimensions: kvLoraRank, eps: config.rmsNormEps)
    self._kvBProj.wrappedValue = Linear(kvLoraRank, numHeads * (qkNopeHeadDim + vHeadDim), bias: false)
    self._oProj.wrappedValue = Linear(numHeads * vHeadDim, config.hiddenSize, bias: config.attentionBias)
    self.rope = ltInitializeRope(
      dims: qkRopeHeadDim, base: config.ropeTheta, traditional: config.ropeTraditional,
      scalingConfig: config.ropeScaling, maxPositionEmbeddings: config.maxPositionEmbeddings)
    super.init()
  }

  func callAsFunction(
    _ x: MLXArray, mask: MLXFast.ScaledDotProductAttentionMaskMode, cache: KVCache?
  ) -> MLXArray {
    let B = x.dim(0), L = x.dim(1)
    let qRaw = (qAProj != nil) ? qBProj!(qALayerNorm!(qAProj!(x))) : qProj!(x)
    let q = qRaw.reshaped([B, L, numHeads, qHeadDim]).transposed(0, 2, 1, 3)
    let qNope = q[.ellipsis, 0 ..< qkNopeHeadDim]
    var qPe = q[.ellipsis, qkNopeHeadDim...]

    let compKV = kvAProjWithMQA(x)
    let latent = compKV[.ellipsis, 0 ..< kvLoraRank]
    var kPe = compKV[.ellipsis, kvLoraRank...].reshaped([B, L, 1, qkRopeHeadDim]).transposed(0, 2, 1, 3)
    let kv = kvBProj(kvALayerNorm(latent)).reshaped([B, L, numHeads, qkNopeHeadDim + vHeadDim]).transposed(0, 2, 1, 3)
    let kNope = kv[.ellipsis, 0 ..< qkNopeHeadDim]
    var values = kv[.ellipsis, qkNopeHeadDim...]

    var keys: MLXArray
    if let cache {
      qPe = rope(qPe, offset: cache.offset)
      kPe = repeated(rope(kPe, offset: cache.offset), count: numHeads, axis: 1)
      (keys, values) = cache.update(keys: concatenated([kNope, kPe], axis: -1), values: values)
    } else {
      qPe = rope(qPe, offset: 0)
      kPe = repeated(rope(kPe, offset: 0), count: numHeads, axis: 1)
      keys = concatenated([kNope, kPe], axis: -1)
    }
    let queries = concatenated([qNope, qPe], axis: -1)
    let out = MLXFast.scaledDotProductAttention(
      queries: queries, keys: keys, values: values, scale: scale, mask: mask
    ).transposed(0, 2, 1, 3).reshaped([B, L, -1])
    return oProj(out)
  }
}

final class NativeYoutuLLMDecoderLayer: Module {
  @ModuleInfo(key: "self_attn") var selfAttn: NativeYoutuLLMAttention
  @ModuleInfo(key: "mlp") var mlp: NativeLTSwiGLUMLP
  @ModuleInfo(key: "input_layernorm") var inputLayerNorm: RMSNorm
  @ModuleInfo(key: "post_attention_layernorm") var postAttentionLayerNorm: RMSNorm

  init(_ config: NativeYoutuLLMConfiguration) {
    self._selfAttn.wrappedValue = NativeYoutuLLMAttention(config)
    self._mlp.wrappedValue = NativeLTSwiGLUMLP(
      hiddenSize: config.hiddenSize, intermediateSize: config.intermediateSize, bias: config.mlpBias)
    self._inputLayerNorm.wrappedValue = RMSNorm(dimensions: config.hiddenSize, eps: config.rmsNormEps)
    self._postAttentionLayerNorm.wrappedValue = RMSNorm(dimensions: config.hiddenSize, eps: config.rmsNormEps)
    super.init()
  }

  func callAsFunction(
    _ x: MLXArray, mask: MLXFast.ScaledDotProductAttentionMaskMode, cache: KVCache?
  ) -> MLXArray {
    let h = x + selfAttn(inputLayerNorm(x), mask: mask, cache: cache)
    return h + mlp(postAttentionLayerNorm(h))
  }
}

final class NativeYoutuLLMInnerModel: Module {
  @ModuleInfo(key: "embed_tokens") var embedTokens: Embedding
  let layers: [NativeYoutuLLMDecoderLayer]
  let norm: RMSNorm

  init(_ config: NativeYoutuLLMConfiguration) {
    self._embedTokens.wrappedValue = Embedding(embeddingCount: config.vocabSize, dimensions: config.hiddenSize)
    self.layers = (0 ..< config.numHiddenLayers).map { _ in NativeYoutuLLMDecoderLayer(config) }
    self.norm = RMSNorm(dimensions: config.hiddenSize, eps: config.rmsNormEps)
    super.init()
  }

  func callAsFunction(_ inputs: MLXArray, cache: [KVCache]?) -> MLXArray {
    var h = embedTokens(inputs)
    let mask = createAttentionMask(h: h, cache: cache?.first)
    for (i, layer) in layers.enumerated() {
      let c = (cache != nil && i < cache!.count) ? cache![i] : nil
      h = layer(h, mask: mask, cache: c)
    }
    return norm(h)
  }
}

public final class NativeYoutuLLMModel: Module, LLMModel, KVCacheDimensionProvider {
  public let config: NativeYoutuLLMConfiguration
  public let vocabularySize: Int
  public let kvHeads: [Int]

  @ModuleInfo(key: "model") var model: NativeYoutuLLMInnerModel
  @ModuleInfo(key: "lm_head") var lmHead: Linear?

  public init(_ config: NativeYoutuLLMConfiguration) {
    self.config = config
    self.vocabularySize = config.vocabSize
    self.kvHeads = Array(repeating: config.numAttentionHeads, count: config.numHiddenLayers)
    self._model.wrappedValue = NativeYoutuLLMInnerModel(config)
    self._lmHead.wrappedValue = config.tieWordEmbeddings ? nil : Linear(config.hiddenSize, config.vocabSize, bias: false)
    super.init()
  }

  public func callAsFunction(_ inputs: MLXArray, cache: [KVCache]?) -> MLXArray {
    let out = model(inputs, cache: cache)
    if let lmHead { return lmHead(out) }
    return model.embedTokens.asLinear(out)
  }

  public func newCache(parameters: GenerateParameters?) -> [KVCache] {
    (0 ..< config.numHiddenLayers).map { _ in KVCacheSimple() }
  }

  public var loraLayers: [Module] { model.layers }

  public func sanitize(weights: [String: MLXArray]) -> [String: MLXArray] {
    var w = weights.filter { !$0.key.contains("inv_freq") }
    if config.tieWordEmbeddings {
      w.removeValue(forKey: "lm_head.weight")
      w.removeValue(forKey: "lm_head.scales")
      w.removeValue(forKey: "lm_head.biases")
    }
    return w
  }
}

// MARK: - 4. Mellum (`mellum`)

public struct NativeMellumConfiguration: Sendable {
  public let modelType: String
  public let hiddenSize: Int
  public let numHiddenLayers: Int
  public let intermediateSize: Int
  public let numAttentionHeads: Int
  public let numKeyValueHeads: Int
  public let headDim: Int
  public let numExperts: Int
  public let numExpertsPerTok: Int
  public let moeIntermediateSize: Int
  public let rmsNormEps: Float
  public let vocabSize: Int
  public let tieWordEmbeddings: Bool
  public let maxPositionEmbeddings: Int
  public let normTopkProb: Bool
  public let slidingWindow: Int
  public let layerTypes: [String]
  public let ropeParametersByLayerType: [String: [String: StringOrNumber]]
  public let defaultRopeTheta: Float

  public init(data: Data) throws {
    let d = try ltJSONDict(data)
    self.modelType = (d["model_type"] as? String) ?? "mellum"
    self.hiddenSize = ltInt(d, "hidden_size") ?? 2304
    self.numHiddenLayers = ltInt(d, "num_hidden_layers") ?? 28
    self.intermediateSize = ltInt(d, "intermediate_size") ?? 7168
    self.numAttentionHeads = ltInt(d, "num_attention_heads") ?? 32
    self.numKeyValueHeads = ltInt(d, "num_key_value_heads") ?? 4
    self.headDim = ltInt(d, "head_dim") ?? (self.hiddenSize / max(1, self.numAttentionHeads))
    self.numExperts = ltInt(d, "num_experts") ?? 64
    self.numExpertsPerTok = ltInt(d, "num_experts_per_tok") ?? 8
    self.moeIntermediateSize = ltInt(d, "moe_intermediate_size") ?? 896
    self.rmsNormEps = ltFloat(d, "rms_norm_eps") ?? 1e-6
    self.vocabSize = ltInt(d, "vocab_size") ?? 98304
    self.tieWordEmbeddings = ltBool(d, "tie_word_embeddings") ?? false
    self.maxPositionEmbeddings = ltInt(d, "max_position_embeddings") ?? 131072
    self.normTopkProb = ltBool(d, "norm_topk_prob") ?? true
    self.slidingWindow = ltInt(d, "sliding_window") ?? 1024
    self.layerTypes = (d["layer_types"] as? [String]) ?? Array(repeating: "full_attention", count: self.numHiddenLayers)
    self.defaultRopeTheta = ltFloat(d, "rope_theta") ?? 500_000.0

    var byType: [String: [String: StringOrNumber]] = [:]
    if let rp = d["rope_parameters"] as? [String: Any] {
      for (k, v) in rp {
        if let sub = v as? [String: Any], let parsed = ltStringOrNumberDict(sub) {
          byType[k] = parsed
        }
      }
    }
    self.ropeParametersByLayerType = byType
  }
}

final class NativeMellumAttention: Module {
  let nHeads: Int
  let nKVHeads: Int
  let headDim: Int
  let scale: Float

  @ModuleInfo(key: "q_proj") var qProj: Linear
  @ModuleInfo(key: "k_proj") var kProj: Linear
  @ModuleInfo(key: "v_proj") var vProj: Linear
  @ModuleInfo(key: "o_proj") var oProj: Linear
  @ModuleInfo(key: "q_norm") var qNorm: RMSNorm
  @ModuleInfo(key: "k_norm") var kNorm: RMSNorm
  let rope: RoPELayer

  init(_ config: NativeMellumConfiguration, layerIdx: Int) {
    self.nHeads = config.numAttentionHeads
    self.nKVHeads = config.numKeyValueHeads
    self.headDim = config.headDim
    self.scale = pow(Float(headDim), -0.5)

    self._qProj.wrappedValue = Linear(config.hiddenSize, nHeads * headDim, bias: false)
    self._kProj.wrappedValue = Linear(config.hiddenSize, nKVHeads * headDim, bias: false)
    self._vProj.wrappedValue = Linear(config.hiddenSize, nKVHeads * headDim, bias: false)
    self._oProj.wrappedValue = Linear(nHeads * headDim, config.hiddenSize, bias: false)
    self._qNorm.wrappedValue = RMSNorm(dimensions: headDim, eps: config.rmsNormEps)
    self._kNorm.wrappedValue = RMSNorm(dimensions: headDim, eps: config.rmsNormEps)

    let layerType = layerIdx < config.layerTypes.count ? config.layerTypes[layerIdx] : "full_attention"
    if var params = config.ropeParametersByLayerType[layerType] {
      let base = params["rope_theta"]?.asFloat() ?? config.defaultRopeTheta
      let ropeType: String
      if case .string(let s) = (params["rope_type"] ?? params["type"]) {
        ropeType = s
      } else {
        ropeType = "default"
      }
      if ropeType == "default" || ropeType == "linear" {
        self.rope = ltInitializeRope(
          dims: headDim, base: base, traditional: false, scalingConfig: nil,
          maxPositionEmbeddings: config.maxPositionEmbeddings)
      } else {
        params["type"] = .string(ropeType)
        self.rope = ltInitializeRope(
          dims: headDim, base: base, traditional: false, scalingConfig: params,
          maxPositionEmbeddings: config.maxPositionEmbeddings)
      }
    } else {
      self.rope = RoPE(dimensions: headDim, traditional: false, base: config.defaultRopeTheta)
    }
    super.init()
  }

  func callAsFunction(
    _ x: MLXArray, mask: MLXFast.ScaledDotProductAttentionMaskMode, cache: KVCache?
  ) -> MLXArray {
    let B = x.dim(0), L = x.dim(1)
    var q = qNorm(qProj(x).reshaped([B, L, nHeads, headDim])).transposed(0, 2, 1, 3)
    var k = kNorm(kProj(x).reshaped([B, L, nKVHeads, headDim])).transposed(0, 2, 1, 3)
    var v = vProj(x).reshaped([B, L, nKVHeads, headDim]).transposed(0, 2, 1, 3)
    if let cache {
      q = rope(q, offset: cache.offset)
      k = rope(k, offset: cache.offset)
      (k, v) = cache.update(keys: k, values: v)
    } else {
      q = rope(q, offset: 0)
      k = rope(k, offset: 0)
    }
    let out = MLXFast.scaledDotProductAttention(
      queries: q, keys: k, values: v, scale: scale, mask: mask
    ).transposed(0, 2, 1, 3).reshaped([B, L, -1])
    return oProj(out)
  }
}

final class NativeMellumSparseMoeBlock: Module {
  let topK: Int
  let normTopkProb: Bool
  @ModuleInfo(key: "gate") var gate: Linear
  @ModuleInfo(key: "switch_mlp") var switchMLP: SwitchGLU

  init(_ config: NativeMellumConfiguration) {
    self.topK = config.numExpertsPerTok
    self.normTopkProb = config.normTopkProb
    self._gate.wrappedValue = Linear(config.hiddenSize, config.numExperts, bias: false)
    self._switchMLP.wrappedValue = SwitchGLU(
      inputDims: config.hiddenSize, hiddenDims: config.moeIntermediateSize, numExperts: config.numExperts)
    super.init()
  }

  func callAsFunction(_ x: MLXArray) -> MLXArray {
    let gates = softmax(gate(x), axis: -1, precise: true)
    let inds = stopGradient(argPartition(gates, kth: -topK, axis: -1)[.ellipsis, (-topK)...])
    var scores = takeAlong(gates, inds, axis: -1)
    if normTopkProb {
      scores = scores / scores.sum(axis: -1, keepDims: true)
    }
    let y = switchMLP(x, inds)
    return (y * scores.expandedDimensions(axis: -1)).sum(axis: -2)
  }
}

final class NativeMellumDecoderLayer: Module {
  @ModuleInfo(key: "self_attn") var selfAttn: NativeMellumAttention
  @ModuleInfo(key: "mlp") var mlp: NativeMellumSparseMoeBlock
  @ModuleInfo(key: "input_layernorm") var inputLayerNorm: RMSNorm
  @ModuleInfo(key: "post_attention_layernorm") var postAttentionLayerNorm: RMSNorm

  init(_ config: NativeMellumConfiguration, layerIdx: Int) {
    self._selfAttn.wrappedValue = NativeMellumAttention(config, layerIdx: layerIdx)
    self._mlp.wrappedValue = NativeMellumSparseMoeBlock(config)
    self._inputLayerNorm.wrappedValue = RMSNorm(dimensions: config.hiddenSize, eps: config.rmsNormEps)
    self._postAttentionLayerNorm.wrappedValue = RMSNorm(dimensions: config.hiddenSize, eps: config.rmsNormEps)
    super.init()
  }

  func callAsFunction(
    _ x: MLXArray, mask: MLXFast.ScaledDotProductAttentionMaskMode, cache: KVCache?
  ) -> MLXArray {
    let h = x + selfAttn(inputLayerNorm(x), mask: mask, cache: cache)
    return h + mlp(postAttentionLayerNorm(h))
  }
}

final class NativeMellumInnerModel: Module {
  let config: NativeMellumConfiguration
  let firstFullIdx: Int
  let firstSlidingIdx: Int?
  @ModuleInfo(key: "embed_tokens") var embedTokens: Embedding
  let layers: [NativeMellumDecoderLayer]
  let norm: RMSNorm

  init(_ config: NativeMellumConfiguration) {
    self.config = config
    self.firstFullIdx = config.layerTypes.firstIndex(of: "full_attention") ?? 0
    self.firstSlidingIdx = config.layerTypes.firstIndex(of: "sliding_attention")
    self._embedTokens.wrappedValue = Embedding(embeddingCount: config.vocabSize, dimensions: config.hiddenSize)
    self.layers = (0 ..< config.numHiddenLayers).map { NativeMellumDecoderLayer(config, layerIdx: $0) }
    self.norm = RMSNorm(dimensions: config.hiddenSize, eps: config.rmsNormEps)
    super.init()
  }

  func callAsFunction(_ inputs: MLXArray, cache: [KVCache]?) -> MLXArray {
    var h = embedTokens(inputs)
    let fullCache = (cache != nil && firstFullIdx < cache!.count) ? cache![firstFullIdx] : nil
    let fullMask = createAttentionMask(h: h, cache: fullCache)
    let slidingMask: MLXFast.ScaledDotProductAttentionMaskMode
    if let sIdx = firstSlidingIdx {
      let sCache = (cache != nil && sIdx < cache!.count) ? cache![sIdx] : nil
      slidingMask = createAttentionMask(h: h, cache: sCache, windowSize: config.slidingWindow)
    } else {
      slidingMask = fullMask
    }
    for (i, layer) in layers.enumerated() {
      let c = (cache != nil && i < cache!.count) ? cache![i] : nil
      let isFull = i < config.layerTypes.count ? config.layerTypes[i] == "full_attention" : true
      h = layer(h, mask: isFull ? fullMask : slidingMask, cache: c)
    }
    return norm(h)
  }
}

public final class NativeMellumModel: Module, LLMModel, KVCacheDimensionProvider {
  public let config: NativeMellumConfiguration
  public let vocabularySize: Int
  public let kvHeads: [Int]

  @ModuleInfo(key: "model") var model: NativeMellumInnerModel
  @ModuleInfo(key: "lm_head") var lmHead: Linear?

  public init(_ config: NativeMellumConfiguration) {
    self.config = config
    self.vocabularySize = config.vocabSize
    self.kvHeads = Array(repeating: config.numKeyValueHeads, count: config.numHiddenLayers)
    self._model.wrappedValue = NativeMellumInnerModel(config)
    self._lmHead.wrappedValue = config.tieWordEmbeddings ? nil : Linear(config.hiddenSize, config.vocabSize, bias: false)
    super.init()
  }

  public func callAsFunction(_ inputs: MLXArray, cache: [KVCache]?) -> MLXArray {
    let out = model(inputs, cache: cache)
    if let lmHead { return lmHead(out) }
    return model.embedTokens.asLinear(out)
  }

  public func newCache(parameters: GenerateParameters?) -> [KVCache] {
    (0 ..< config.numHiddenLayers).map { i -> KVCache in
      let t = i < config.layerTypes.count ? config.layerTypes[i] : "full_attention"
      if t == "sliding_attention" {
        return RotatingKVCache(maxSize: config.slidingWindow, keep: 0)
      }
      return KVCacheSimple()
    }
  }

  public var loraLayers: [Module] { model.layers }

  public func sanitize(weights: [String: MLXArray]) -> [String: MLXArray] {
    var w = weights.filter { !$0.key.contains("inv_freq") }
    if config.tieWordEmbeddings {
      w.removeValue(forKey: "lm_head.weight")
      w.removeValue(forKey: "lm_head.scales")
      w.removeValue(forKey: "lm_head.biases")
    }
    for l in 0 ..< config.numHiddenLayers {
      let prefix = "model.layers.\(l)"
      for proj in ["up_proj", "down_proj", "gate_proj"] {
        for suffix in ["weight", "scales", "biases"] {
          if w["\(prefix).mlp.experts.0.\(proj).\(suffix)"] != nil {
            var stacked: [MLXArray] = []
            stacked.reserveCapacity(config.numExperts)
            for e in 0 ..< config.numExperts {
              if let t = w.removeValue(forKey: "\(prefix).mlp.experts.\(e).\(proj).\(suffix)") {
                stacked.append(t)
              }
            }
            if stacked.count == config.numExperts {
              w["\(prefix).mlp.switch_mlp.\(proj).\(suffix)"] = MLX.stacked(stacked, axis: 0)
            }
          }
        }
      }
    }
    return w
  }
}

// MARK: - 5. EXAONE 3.x (`exaone`)

public struct NativeExaoneConfiguration: Sendable {
  public let modelType: String
  public let hiddenSize: Int
  public let numLayers: Int
  public let intermediateSize: Int
  public let numAttentionHeads: Int
  public let numKeyValueHeads: Int
  public let headDim: Int
  public let vocabSize: Int
  public let ropeTheta: Float
  public let layerNormEpsilon: Float
  public let maxPositionEmbeddings: Int?
  public let ropeTraditional: Bool
  public let ropeScaling: [String: StringOrNumber]?
  public let tieWordEmbeddings: Bool
  public let attentionBias: Bool
  public let mlpBias: Bool

  public init(data: Data) throws {
    let d = try ltJSONDict(data)
    self.modelType = (d["model_type"] as? String) ?? "exaone"
    self.hiddenSize = ltInt(d, "hidden_size") ?? 2560
    self.numLayers = ltInt(d, "num_layers") ?? ltInt(d, "num_hidden_layers") ?? 30
    self.intermediateSize = ltInt(d, "intermediate_size") ?? 7168
    self.numAttentionHeads = ltInt(d, "num_attention_heads") ?? 32
    self.numKeyValueHeads = ltInt(d, "num_key_value_heads") ?? self.numAttentionHeads
    self.headDim = ltInt(d, "head_dim") ?? (self.hiddenSize / max(1, self.numAttentionHeads))
    self.vocabSize = ltInt(d, "vocab_size") ?? 102400
    self.ropeTheta = ltFloat(d, "rope_theta") ?? 1_000_000.0
    self.layerNormEpsilon = ltFloat(d, "layer_norm_epsilon") ?? ltFloat(d, "rms_norm_eps") ?? 1e-5
    self.maxPositionEmbeddings = ltInt(d, "max_position_embeddings")
    self.ropeTraditional = ltBool(d, "rope_traditional") ?? false
    self.ropeScaling = ltStringOrNumberDict(d["rope_scaling"] as? [String: Any])
    self.tieWordEmbeddings = ltBool(d, "tie_word_embeddings") ?? true
    self.attentionBias = ltBool(d, "attention_bias") ?? false
    self.mlpBias = ltBool(d, "mlp_bias") ?? false
  }
}

final class NativeExaoneAttentionModule: Module {
  let nHeads: Int
  let nKVHeads: Int
  let headDim: Int
  let scale: Float

  @ModuleInfo(key: "q_proj") var qProj: Linear
  @ModuleInfo(key: "k_proj") var kProj: Linear
  @ModuleInfo(key: "v_proj") var vProj: Linear
  @ModuleInfo(key: "out_proj") var outProj: Linear
  let rope: RoPELayer

  init(_ config: NativeExaoneConfiguration) {
    self.nHeads = config.numAttentionHeads
    self.nKVHeads = config.numKeyValueHeads
    self.headDim = config.headDim
    self.scale = pow(Float(headDim), -0.5)
    self._qProj.wrappedValue = Linear(config.hiddenSize, nHeads * headDim, bias: config.attentionBias)
    self._kProj.wrappedValue = Linear(config.hiddenSize, nKVHeads * headDim, bias: config.attentionBias)
    self._vProj.wrappedValue = Linear(config.hiddenSize, nKVHeads * headDim, bias: config.attentionBias)
    self._outProj.wrappedValue = Linear(nHeads * headDim, config.hiddenSize, bias: config.attentionBias)
    self.rope = ltInitializeRope(
      dims: headDim, base: config.ropeTheta, traditional: config.ropeTraditional,
      scalingConfig: config.ropeScaling, maxPositionEmbeddings: config.maxPositionEmbeddings)
    super.init()
  }

  func callAsFunction(
    _ x: MLXArray, mask: MLXFast.ScaledDotProductAttentionMaskMode, cache: KVCache?
  ) -> MLXArray {
    let B = x.dim(0), L = x.dim(1), D = x.dim(2)
    var q = qProj(x).reshaped([B, L, nHeads, headDim]).transposed(0, 2, 1, 3)
    var k = kProj(x).reshaped([B, L, nKVHeads, headDim]).transposed(0, 2, 1, 3)
    var v = vProj(x).reshaped([B, L, nKVHeads, headDim]).transposed(0, 2, 1, 3)
    if let cache {
      q = rope(q, offset: cache.offset)
      k = rope(k, offset: cache.offset)
      (k, v) = cache.update(keys: k, values: v)
    } else {
      q = rope(q, offset: 0)
      k = rope(k, offset: 0)
    }
    let out = MLXFast.scaledDotProductAttention(
      queries: q, keys: k, values: v, scale: scale, mask: mask
    ).transposed(0, 2, 1, 3).reshaped([B, L, D])
    return outProj(out)
  }
}

final class NativeExaoneAttentionWrapper: Module {
  @ModuleInfo(key: "attention") var attention: NativeExaoneAttentionModule

  init(_ config: NativeExaoneConfiguration) {
    self._attention.wrappedValue = NativeExaoneAttentionModule(config)
    super.init()
  }
}

final class NativeExaoneMLP: Module {
  @ModuleInfo(key: "c_fc_0") var cFc0: Linear
  @ModuleInfo(key: "c_fc_1") var cFc1: Linear
  @ModuleInfo(key: "c_proj") var cProj: Linear

  init(_ config: NativeExaoneConfiguration) {
    self._cFc0.wrappedValue = Linear(config.hiddenSize, config.intermediateSize, bias: config.mlpBias)
    self._cFc1.wrappedValue = Linear(config.hiddenSize, config.intermediateSize, bias: config.mlpBias)
    self._cProj.wrappedValue = Linear(config.intermediateSize, config.hiddenSize, bias: config.mlpBias)
    super.init()
  }

  func callAsFunction(_ x: MLXArray) -> MLXArray {
    cProj(silu(cFc0(x)) * cFc1(x))
  }
}

final class NativeExaoneBlock: Module {
  @ModuleInfo(key: "ln_1") var ln1: RMSNorm
  @ModuleInfo(key: "attn") var attn: NativeExaoneAttentionWrapper
  @ModuleInfo(key: "ln_2") var ln2: RMSNorm
  @ModuleInfo(key: "mlp") var mlp: NativeExaoneMLP

  init(_ config: NativeExaoneConfiguration) {
    self._ln1.wrappedValue = RMSNorm(dimensions: config.hiddenSize, eps: config.layerNormEpsilon)
    self._attn.wrappedValue = NativeExaoneAttentionWrapper(config)
    self._ln2.wrappedValue = RMSNorm(dimensions: config.hiddenSize, eps: config.layerNormEpsilon)
    self._mlp.wrappedValue = NativeExaoneMLP(config)
    super.init()
  }

  func callAsFunction(
    _ x: MLXArray, mask: MLXFast.ScaledDotProductAttentionMaskMode, cache: KVCache?
  ) -> MLXArray {
    let h = x + attn.attention(ln1(x), mask: mask, cache: cache)
    return h + mlp(ln2(h))
  }
}

final class NativeExaoneTransformer: Module {
  @ModuleInfo(key: "wte") var wte: Embedding
  @ModuleInfo(key: "h") var h: [NativeExaoneBlock]
  @ModuleInfo(key: "ln_f") var lnF: RMSNorm

  init(_ config: NativeExaoneConfiguration) {
    self._wte.wrappedValue = Embedding(embeddingCount: config.vocabSize, dimensions: config.hiddenSize)
    self._h.wrappedValue = (0 ..< config.numLayers).map { _ in NativeExaoneBlock(config) }
    self._lnF.wrappedValue = RMSNorm(dimensions: config.hiddenSize, eps: config.layerNormEpsilon)
    super.init()
  }

  func callAsFunction(_ inputs: MLXArray, cache: [KVCache]?) -> MLXArray {
    var hidden = wte(inputs)
    let mask = createAttentionMask(h: hidden, cache: cache?.first)
    for (i, layer) in h.enumerated() {
      let c = (cache != nil && i < cache!.count) ? cache![i] : nil
      hidden = layer(hidden, mask: mask, cache: c)
    }
    return lnF(hidden)
  }
}

public final class NativeExaoneModel: Module, LLMModel, KVCacheDimensionProvider {
  public let config: NativeExaoneConfiguration
  public let vocabularySize: Int
  public let kvHeads: [Int]

  @ModuleInfo(key: "transformer") var transformer: NativeExaoneTransformer
  @ModuleInfo(key: "lm_head") var lmHead: Linear?

  public init(_ config: NativeExaoneConfiguration) {
    self.config = config
    self.vocabularySize = config.vocabSize
    self.kvHeads = Array(repeating: config.numKeyValueHeads, count: config.numLayers)
    self._transformer.wrappedValue = NativeExaoneTransformer(config)
    self._lmHead.wrappedValue = config.tieWordEmbeddings ? nil : Linear(config.hiddenSize, config.vocabSize, bias: false)
    super.init()
  }

  public func callAsFunction(_ inputs: MLXArray, cache: [KVCache]?) -> MLXArray {
    let out = transformer(inputs, cache: cache)
    if let lmHead { return lmHead(out) }
    return transformer.wte.asLinear(out)
  }

  public func newCache(parameters: GenerateParameters?) -> [KVCache] {
    (0 ..< config.numLayers).map { _ in KVCacheSimple() }
  }

  public var loraLayers: [Module] { transformer.h }

  public func sanitize(weights: [String: MLXArray]) -> [String: MLXArray] {
    var w = weights.filter { !$0.key.contains("inv_freq") }
    if config.tieWordEmbeddings {
      w.removeValue(forKey: "lm_head.weight")
      w.removeValue(forKey: "lm_head.scales")
      w.removeValue(forKey: "lm_head.biases")
    }
    return w
  }
}

// MARK: - 6. OLMo (`olmo`, dual HF OlmoForCausalLM + legacy ai2-olmo)

public struct NativeOlmoConfiguration: Sendable {
  public let isLegacyAI2: Bool
  public let modelType: String
  public let hiddenSize: Int
  public let numHiddenLayers: Int
  public let intermediateSize: Int
  public let numAttentionHeads: Int
  public let numKeyValueHeads: Int
  public let vocabSize: Int
  public let embeddingSize: Int
  public let ropeTheta: Float
  public let ropeTraditional: Bool
  public let clipQKV: Float?
  public let tieWordEmbeddings: Bool
  public let attentionBias: Bool

  public init(data: Data) throws {
    let d = try ltJSONDict(data)
    self.modelType = (d["model_type"] as? String) ?? "olmo"
    let legacy = (d["d_model"] != nil && d["hidden_size"] == nil)
    self.isLegacyAI2 = legacy
    if legacy {
      let dModel = ltInt(d, "d_model") ?? 2048
      let mlpRatio = ltInt(d, "mlp_ratio") ?? 4
      self.hiddenSize = dModel
      self.numHiddenLayers = ltInt(d, "n_layers") ?? 16
      self.intermediateSize = ltInt(d, "mlp_hidden_size") ?? (mlpRatio * dModel)
      self.numAttentionHeads = ltInt(d, "n_heads") ?? 16
      self.numKeyValueHeads = self.numAttentionHeads
      self.vocabSize = ltInt(d, "vocab_size") ?? 50304
      self.embeddingSize = ltInt(d, "embedding_size") ?? self.vocabSize
      self.ropeTheta = ltFloat(d, "rope_theta") ?? 10000.0
      self.ropeTraditional = ltBool(d, "rope_traditional") ?? false
      self.clipQKV = ltFloat(d, "clip_qkv")
      self.tieWordEmbeddings = ltBool(d, "weight_tying") ?? false
      self.attentionBias = false
    } else {
      self.hiddenSize = ltInt(d, "hidden_size") ?? 2048
      self.numHiddenLayers = ltInt(d, "num_hidden_layers") ?? 16
      self.intermediateSize = ltInt(d, "intermediate_size") ?? 8192
      self.numAttentionHeads = ltInt(d, "num_attention_heads") ?? 16
      self.numKeyValueHeads = ltInt(d, "num_key_value_heads") ?? self.numAttentionHeads
      self.vocabSize = ltInt(d, "vocab_size") ?? 50304
      self.embeddingSize = self.vocabSize
      self.ropeTheta = ltFloat(d, "rope_theta") ?? 10000.0
      self.ropeTraditional = ltBool(d, "rope_traditional") ?? false
      self.clipQKV = ltFloat(d, "clip_qkv")
      self.tieWordEmbeddings = ltBool(d, "tie_word_embeddings") ?? true
      self.attentionBias = ltBool(d, "attention_bias") ?? false
    }
  }
}

final class NativeOlmoHFAttention: Module {
  let nHeads: Int
  let nKVHeads: Int
  let headDim: Int
  let scale: Float
  let clipQKV: Float?

  @ModuleInfo(key: "q_proj") var qProj: Linear
  @ModuleInfo(key: "k_proj") var kProj: Linear
  @ModuleInfo(key: "v_proj") var vProj: Linear
  @ModuleInfo(key: "o_proj") var oProj: Linear
  let rope: RoPE

  init(_ config: NativeOlmoConfiguration) {
    self.nHeads = config.numAttentionHeads
    self.nKVHeads = config.numKeyValueHeads
    self.headDim = config.hiddenSize / max(1, config.numAttentionHeads)
    self.scale = pow(Float(headDim), -0.5)
    self.clipQKV = config.clipQKV
    self._qProj.wrappedValue = Linear(config.hiddenSize, nHeads * headDim, bias: config.attentionBias)
    self._kProj.wrappedValue = Linear(config.hiddenSize, nKVHeads * headDim, bias: config.attentionBias)
    self._vProj.wrappedValue = Linear(config.hiddenSize, nKVHeads * headDim, bias: config.attentionBias)
    self._oProj.wrappedValue = Linear(nHeads * headDim, config.hiddenSize, bias: config.attentionBias)
    self.rope = RoPE(dimensions: headDim, traditional: config.ropeTraditional, base: config.ropeTheta)
    super.init()
  }

  func callAsFunction(
    _ x: MLXArray, mask: MLXFast.ScaledDotProductAttentionMaskMode, cache: KVCache?
  ) -> MLXArray {
    let B = x.dim(0), L = x.dim(1)
    var q = qProj(x), k = kProj(x), v = vProj(x)
    if let c = clipQKV {
      q = clip(q, min: -c, max: c)
      k = clip(k, min: -c, max: c)
      v = clip(v, min: -c, max: c)
    }
    q = q.reshaped([B, L, nHeads, headDim]).transposed(0, 2, 1, 3)
    k = k.reshaped([B, L, nKVHeads, headDim]).transposed(0, 2, 1, 3)
    v = v.reshaped([B, L, nKVHeads, headDim]).transposed(0, 2, 1, 3)
    if let cache {
      q = rope(q, offset: cache.offset)
      k = rope(k, offset: cache.offset)
      (k, v) = cache.update(keys: k, values: v)
    } else {
      q = rope(q, offset: 0)
      k = rope(k, offset: 0)
    }
    let out = MLXFast.scaledDotProductAttention(
      queries: q, keys: k, values: v, scale: scale, mask: mask
    ).transposed(0, 2, 1, 3).reshaped([B, L, -1])
    return oProj(out)
  }
}

final class NativeOlmoHFDecoderLayer: Module {
  @ModuleInfo(key: "self_attn") var selfAttn: NativeOlmoHFAttention
  @ModuleInfo(key: "mlp") var mlp: NativeLTSwiGLUMLP

  init(_ config: NativeOlmoConfiguration) {
    self._selfAttn.wrappedValue = NativeOlmoHFAttention(config)
    self._mlp.wrappedValue = NativeLTSwiGLUMLP(
      hiddenSize: config.hiddenSize, intermediateSize: config.intermediateSize)
    super.init()
  }

  func callAsFunction(
    _ x: MLXArray, mask: MLXFast.ScaledDotProductAttentionMaskMode, cache: KVCache?
  ) -> MLXArray {
    let h = x + selfAttn(ltWeightlessLayerNorm(x), mask: mask, cache: cache)
    return h + mlp(ltWeightlessLayerNorm(h))
  }
}

final class NativeOlmoHFInnerModel: Module {
  @ModuleInfo(key: "embed_tokens") var embedTokens: Embedding
  let layers: [NativeOlmoHFDecoderLayer]

  init(_ config: NativeOlmoConfiguration) {
    self._embedTokens.wrappedValue = Embedding(embeddingCount: config.vocabSize, dimensions: config.hiddenSize)
    self.layers = (0 ..< config.numHiddenLayers).map { _ in NativeOlmoHFDecoderLayer(config) }
    super.init()
  }

  func callAsFunction(_ inputs: MLXArray, cache: [KVCache]?) -> MLXArray {
    var h = embedTokens(inputs)
    let mask = createAttentionMask(h: h, cache: cache?.first)
    for (i, layer) in layers.enumerated() {
      let c = (cache != nil && i < cache!.count) ? cache![i] : nil
      h = layer(h, mask: mask, cache: c)
    }
    return ltWeightlessLayerNorm(h)
  }
}

/// HF `OlmoForCausalLM` decoder (matching `allenai--OLMo-1B-hf` and `transformers/models/olmo`).
public final class NativeOlmoHFModel: Module, LLMModel, KVCacheDimensionProvider {
  public let config: NativeOlmoConfiguration
  public let vocabularySize: Int
  public let kvHeads: [Int]

  @ModuleInfo(key: "model") var model: NativeOlmoHFInnerModel
  @ModuleInfo(key: "lm_head") var lmHead: Linear?

  public init(_ config: NativeOlmoConfiguration) {
    self.config = config
    self.vocabularySize = config.vocabSize
    self.kvHeads = Array(repeating: config.numKeyValueHeads, count: config.numHiddenLayers)
    self._model.wrappedValue = NativeOlmoHFInnerModel(config)
    self._lmHead.wrappedValue = config.tieWordEmbeddings ? nil : Linear(config.hiddenSize, config.vocabSize, bias: false)
    super.init()
  }

  public func callAsFunction(_ inputs: MLXArray, cache: [KVCache]?) -> MLXArray {
    let out = model(inputs, cache: cache)
    if let lmHead { return lmHead(out) }
    return model.embedTokens.asLinear(out)
  }

  public func newCache(parameters: GenerateParameters?) -> [KVCache] {
    (0 ..< config.numHiddenLayers).map { _ in KVCacheSimple() }
  }

  public var loraLayers: [Module] { model.layers }

  public func sanitize(weights: [String: MLXArray]) -> [String: MLXArray] {
    var w = weights.filter { !$0.key.contains("inv_freq") }
    if config.tieWordEmbeddings {
      w.removeValue(forKey: "lm_head.weight")
      w.removeValue(forKey: "lm_head.scales")
      w.removeValue(forKey: "lm_head.biases")
    }
    return w
  }
}

// Legacy `ai2-olmo` (`mlx_vlm.models.olmo.language`)
final class NativeOlmoLegacyBlock: Module {
  let nHeads: Int
  let headDim: Int
  let scale: Float

  @ModuleInfo(key: "ff_proj") var ffProj: Linear
  @ModuleInfo(key: "ff_out") var ffOut: Linear
  @ModuleInfo(key: "att_proj") var attProj: Linear
  @ModuleInfo(key: "attn_out") var attnOut: Linear
  let rope: RoPE

  init(_ config: NativeOlmoConfiguration) {
    self.nHeads = config.numAttentionHeads
    let dim = config.hiddenSize
    self.headDim = dim / max(1, nHeads)
    self.scale = pow(Float(headDim), -0.5)
    self._ffProj.wrappedValue = Linear(dim, config.intermediateSize, bias: false)
    self._ffOut.wrappedValue = Linear(config.intermediateSize / 2, dim, bias: false)
    self._attProj.wrappedValue = Linear(dim, 3 * dim, bias: false)
    self._attnOut.wrappedValue = Linear(dim, dim, bias: false)
    self.rope = RoPE(dimensions: headDim, traditional: config.ropeTraditional, base: config.ropeTheta)
    super.init()
  }

  func callAsFunction(
    _ x: MLXArray, mask: MLXFast.ScaledDotProductAttentionMaskMode, cache: KVCache?
  ) -> MLXArray {
    let B = x.dim(0), L = x.dim(1), D = x.dim(2)
    let qkv = attProj(ltWeightlessLayerNorm(x)).split(parts: 3, axis: -1)
    var q = qkv[0].reshaped([B, L, nHeads, headDim]).transposed(0, 2, 1, 3)
    var k = qkv[1].reshaped([B, L, nHeads, headDim]).transposed(0, 2, 1, 3)
    var v = qkv[2].reshaped([B, L, nHeads, headDim]).transposed(0, 2, 1, 3)
    if let cache {
      q = rope(q, offset: cache.offset)
      k = rope(k, offset: cache.offset)
      (k, v) = cache.update(keys: k, values: v)
    } else {
      q = rope(q, offset: 0)
      k = rope(k, offset: 0)
    }
    let attnOutVec = MLXFast.scaledDotProductAttention(
      queries: q, keys: k, values: v, scale: scale, mask: mask
    ).transposed(0, 2, 1, 3).reshaped([B, L, D])
    let h = x + attnOut(attnOutVec)
    let ffParts = ffProj(ltWeightlessLayerNorm(h)).split(parts: 2, axis: -1)
    // Legacy OLMo applies SwiGLU as silu(second) * first.
    return h + ffOut(silu(ffParts[1]) * ffParts[0])
  }
}

final class NativeOlmoLegacyTransformer: Module {
  let weightTying: Bool
  @ModuleInfo(key: "wte") var wte: Embedding
  @ModuleInfo(key: "blocks") var blocks: [NativeOlmoLegacyBlock]
  @ModuleInfo(key: "ff_out") var ffOut: Linear?

  init(_ config: NativeOlmoConfiguration) {
    self.weightTying = config.tieWordEmbeddings
    self._wte.wrappedValue = Embedding(embeddingCount: config.embeddingSize, dimensions: config.hiddenSize)
    self._blocks.wrappedValue = (0 ..< config.numHiddenLayers).map { _ in NativeOlmoLegacyBlock(config) }
    self._ffOut.wrappedValue = config.tieWordEmbeddings ? nil : Linear(config.hiddenSize, config.embeddingSize, bias: false)
    super.init()
  }

  func callAsFunction(_ inputs: MLXArray, cache: [KVCache]?) -> MLXArray {
    var h = wte(inputs)
    let mask = createAttentionMask(h: h, cache: cache?.first)
    for (i, block) in blocks.enumerated() {
      let c = (cache != nil && i < cache!.count) ? cache![i] : nil
      h = block(h, mask: mask, cache: c)
    }
    h = ltWeightlessLayerNorm(h)
    if let ffOut { return ffOut(h) }
    return wte.asLinear(h)
  }
}

final class NativeOlmoLegacyContainer: Module {
  @ModuleInfo(key: "transformer") var transformer: NativeOlmoLegacyTransformer
  init(_ config: NativeOlmoConfiguration) {
    self._transformer.wrappedValue = NativeOlmoLegacyTransformer(config)
    super.init()
  }
  func callAsFunction(_ inputs: MLXArray, cache: [KVCache]?) -> MLXArray {
    transformer(inputs, cache: cache)
  }
}

public final class NativeOlmoLegacyModel: Module, LLMModel, KVCacheDimensionProvider {
  public let config: NativeOlmoConfiguration
  public let vocabularySize: Int
  public let kvHeads: [Int]

  @ModuleInfo(key: "model") var model: NativeOlmoLegacyContainer

  public init(_ config: NativeOlmoConfiguration) {
    self.config = config
    self.vocabularySize = config.embeddingSize
    self.kvHeads = Array(repeating: config.numAttentionHeads, count: config.numHiddenLayers)
    self._model.wrappedValue = NativeOlmoLegacyContainer(config)
    super.init()
  }

  public func callAsFunction(_ inputs: MLXArray, cache: [KVCache]?) -> MLXArray {
    model(inputs, cache: cache)
  }

  public func newCache(parameters: GenerateParameters?) -> [KVCache] {
    (0 ..< config.numHiddenLayers).map { _ in KVCacheSimple() }
  }

  public var loraLayers: [Module] { model.transformer.blocks }
}

// MARK: - 7. Nemotron (`nemotron`)

public struct NativeNemotronConfiguration: Sendable {
  public let modelType: String
  public let hiddenSize: Int
  public let numHiddenLayers: Int
  public let intermediateSize: Int
  public let numAttentionHeads: Int
  public let numKeyValueHeads: Int
  public let headDim: Int
  public let normEps: Float
  public let vocabSize: Int
  public let attentionBias: Bool
  public let mlpBias: Bool
  public let partialRotaryFactor: Float
  public let ropeTheta: Float
  public let ropeTraditional: Bool
  public let ropeScaling: [String: StringOrNumber]?
  public let tieWordEmbeddings: Bool

  public init(data: Data) throws {
    let d = try ltJSONDict(data)
    self.modelType = (d["model_type"] as? String) ?? "nemotron"
    self.hiddenSize = ltInt(d, "hidden_size") ?? 3072
    self.numHiddenLayers = ltInt(d, "num_hidden_layers") ?? 32
    self.intermediateSize = ltInt(d, "intermediate_size") ?? 9216
    self.numAttentionHeads = ltInt(d, "num_attention_heads") ?? 24
    self.numKeyValueHeads = ltInt(d, "num_key_value_heads") ?? 8
    self.headDim = ltInt(d, "head_dim") ?? ltInt(d, "kv_channels") ?? (self.hiddenSize / max(1, self.numAttentionHeads))
    self.normEps = ltFloat(d, "norm_eps") ?? ltFloat(d, "rms_norm_eps") ?? 1e-5
    self.vocabSize = ltInt(d, "vocab_size") ?? 256000
    self.attentionBias = ltBool(d, "attention_bias") ?? false
    self.mlpBias = ltBool(d, "mlp_bias") ?? false
    self.partialRotaryFactor = ltFloat(d, "partial_rotary_factor") ?? 0.5
    self.ropeTheta = ltFloat(d, "rope_theta") ?? 10000.0
    self.ropeTraditional = ltBool(d, "rope_traditional") ?? false
    self.ropeScaling = ltStringOrNumberDict(d["rope_scaling"] as? [String: Any])
    self.tieWordEmbeddings = ltBool(d, "tie_word_embeddings") ?? false
  }
}

final class NativeNemotronAttention: Module {
  let nHeads: Int
  let nKVHeads: Int
  let headDim: Int
  let scale: Float

  @ModuleInfo(key: "q_proj") var qProj: Linear
  @ModuleInfo(key: "k_proj") var kProj: Linear
  @ModuleInfo(key: "v_proj") var vProj: Linear
  @ModuleInfo(key: "o_proj") var oProj: Linear
  let rope: RoPE

  init(_ config: NativeNemotronConfiguration) {
    self.nHeads = config.numAttentionHeads
    self.nKVHeads = config.numKeyValueHeads
    self.headDim = config.headDim
    self.scale = pow(Float(headDim), -0.5)
    self._qProj.wrappedValue = Linear(config.hiddenSize, nHeads * headDim, bias: config.attentionBias)
    self._kProj.wrappedValue = Linear(config.hiddenSize, nKVHeads * headDim, bias: config.attentionBias)
    self._vProj.wrappedValue = Linear(config.hiddenSize, nKVHeads * headDim, bias: config.attentionBias)
    self._oProj.wrappedValue = Linear(nHeads * headDim, config.hiddenSize, bias: config.attentionBias)

    var ropeScale: Float = 1.0
    if let rs = config.ropeScaling,
      case .string("linear") = (rs["type"] ?? rs["rope_type"]),
      let factor = rs["factor"]?.asFloat(), factor != 0
    {
      ropeScale = 1.0 / factor
    }
    self.rope = RoPE(
      dimensions: Int(config.partialRotaryFactor * Float(headDim)),
      traditional: config.ropeTraditional, base: config.ropeTheta, scale: ropeScale)
    super.init()
  }

  func callAsFunction(
    _ x: MLXArray, mask: MLXFast.ScaledDotProductAttentionMaskMode, cache: KVCache?
  ) -> MLXArray {
    let B = x.dim(0), L = x.dim(1)
    var q = qProj(x).reshaped([B, L, nHeads, headDim]).transposed(0, 2, 1, 3)
    var k = kProj(x).reshaped([B, L, nKVHeads, headDim]).transposed(0, 2, 1, 3)
    var v = vProj(x).reshaped([B, L, nKVHeads, headDim]).transposed(0, 2, 1, 3)
    if let cache {
      q = rope(q, offset: cache.offset)
      k = rope(k, offset: cache.offset)
      (k, v) = cache.update(keys: k, values: v)
    } else {
      q = rope(q, offset: 0)
      k = rope(k, offset: 0)
    }
    let out = MLXFast.scaledDotProductAttention(
      queries: q, keys: k, values: v, scale: scale, mask: mask
    ).transposed(0, 2, 1, 3).reshaped([B, L, -1])
    return oProj(out)
  }
}

final class NativeNemotronMLP: Module {
  @ModuleInfo(key: "down_proj") var downProj: Linear
  @ModuleInfo(key: "up_proj") var upProj: Linear

  init(_ config: NativeNemotronConfiguration) {
    self._downProj.wrappedValue = Linear(config.intermediateSize, config.hiddenSize, bias: config.mlpBias)
    self._upProj.wrappedValue = Linear(config.hiddenSize, config.intermediateSize, bias: config.mlpBias)
    super.init()
  }

  func callAsFunction(_ x: MLXArray) -> MLXArray {
    let r = relu(upProj(x))
    return downProj(r * r)
  }
}

final class NativeNemotronDecoderLayer: Module {
  @ModuleInfo(key: "self_attn") var selfAttn: NativeNemotronAttention
  @ModuleInfo(key: "mlp") var mlp: NativeNemotronMLP
  @ModuleInfo(key: "input_layernorm") var inputLayerNorm: NativeNemotronLayerNorm1P
  @ModuleInfo(key: "post_attention_layernorm") var postAttentionLayerNorm: NativeNemotronLayerNorm1P

  init(_ config: NativeNemotronConfiguration) {
    self._selfAttn.wrappedValue = NativeNemotronAttention(config)
    self._mlp.wrappedValue = NativeNemotronMLP(config)
    self._inputLayerNorm.wrappedValue = NativeNemotronLayerNorm1P(dims: config.hiddenSize, eps: config.normEps)
    self._postAttentionLayerNorm.wrappedValue = NativeNemotronLayerNorm1P(dims: config.hiddenSize, eps: config.normEps)
    super.init()
  }

  func callAsFunction(
    _ x: MLXArray, mask: MLXFast.ScaledDotProductAttentionMaskMode, cache: KVCache?
  ) -> MLXArray {
    let h = x + selfAttn(inputLayerNorm(x), mask: mask, cache: cache)
    return h + mlp(postAttentionLayerNorm(h))
  }
}

final class NativeNemotronInnerModel: Module {
  @ModuleInfo(key: "embed_tokens") var embedTokens: Embedding
  let layers: [NativeNemotronDecoderLayer]
  let norm: NativeNemotronLayerNorm1P

  init(_ config: NativeNemotronConfiguration) {
    self._embedTokens.wrappedValue = Embedding(embeddingCount: config.vocabSize, dimensions: config.hiddenSize)
    self.layers = (0 ..< config.numHiddenLayers).map { _ in NativeNemotronDecoderLayer(config) }
    self.norm = NativeNemotronLayerNorm1P(dims: config.hiddenSize, eps: config.normEps)
    super.init()
  }

  func callAsFunction(_ inputs: MLXArray, cache: [KVCache]?) -> MLXArray {
    var h = embedTokens(inputs)
    let mask = createAttentionMask(h: h, cache: cache?.first)
    for (i, layer) in layers.enumerated() {
      let c = (cache != nil && i < cache!.count) ? cache![i] : nil
      h = layer(h, mask: mask, cache: c)
    }
    return norm(h)
  }
}

public final class NativeNemotronModel: Module, LLMModel, KVCacheDimensionProvider {
  public let config: NativeNemotronConfiguration
  public let vocabularySize: Int
  public let kvHeads: [Int]

  @ModuleInfo(key: "model") var model: NativeNemotronInnerModel
  @ModuleInfo(key: "lm_head") var lmHead: Linear?

  public init(_ config: NativeNemotronConfiguration) {
    self.config = config
    self.vocabularySize = config.vocabSize
    self.kvHeads = Array(repeating: config.numKeyValueHeads, count: config.numHiddenLayers)
    self._model.wrappedValue = NativeNemotronInnerModel(config)
    self._lmHead.wrappedValue = config.tieWordEmbeddings ? nil : Linear(config.hiddenSize, config.vocabSize, bias: false)
    super.init()
  }

  public func callAsFunction(_ inputs: MLXArray, cache: [KVCache]?) -> MLXArray {
    let out = model(inputs, cache: cache)
    if let lmHead { return lmHead(out) }
    return model.embedTokens.asLinear(out)
  }

  public func newCache(parameters: GenerateParameters?) -> [KVCache] {
    (0 ..< config.numHiddenLayers).map { _ in KVCacheSimple() }
  }

  public var loraLayers: [Module] { model.layers }
}

// MARK: - 8. K2 Horizon (`k2_horizon`)

public struct NativeK2HorizonConfiguration: Sendable {
  public let modelType: String
  public let hiddenSize: Int
  public let numHiddenLayers: Int
  public let intermediateSize: Int
  public let numAttentionHeads: Int
  public let numKeyValueHeads: Int
  public let headDim: Int
  public let rmsNormEps: Float
  public let vocabSize: Int
  public let maxPositionEmbeddings: Int?
  public let ropeTheta: Float
  public let ropeTraditional: Bool
  public let ropeScaling: [String: StringOrNumber]?
  public let tieWordEmbeddings: Bool
  public let attentionBias: Bool
  public let mlpBias: Bool
  public let layernormNumGroups: Int
  public let queryKeyNorm: Bool
  public let attentionGateFunc: String?
  public let slidingWindow: Int?
  public let layerTypes: [String]

  public init(data: Data) throws {
    let d = try ltJSONDict(data)
    self.modelType = (d["model_type"] as? String) ?? "k2_horizon"
    self.hiddenSize = ltInt(d, "hidden_size") ?? 2560
    self.numHiddenLayers = ltInt(d, "num_hidden_layers") ?? 36
    self.intermediateSize = ltInt(d, "intermediate_size") ?? 10240
    self.numAttentionHeads = ltInt(d, "num_attention_heads") ?? 32
    self.numKeyValueHeads = ltInt(d, "num_key_value_heads") ?? self.numAttentionHeads
    self.headDim = ltInt(d, "head_dim") ?? (self.hiddenSize / max(1, self.numAttentionHeads))
    self.rmsNormEps = ltFloat(d, "rms_norm_eps") ?? 1e-6
    self.vocabSize = ltInt(d, "vocab_size") ?? 250624
    self.maxPositionEmbeddings = ltInt(d, "max_position_embeddings")
    let rp = d["rope_parameters"] as? [String: Any]
    self.ropeTheta = ltFloat(d, "rope_theta") ?? (rp.flatMap { ltFloat($0, "rope_theta") }) ?? 10_000_000.0
    self.ropeTraditional = ltBool(d, "rope_traditional") ?? false
    self.ropeScaling = ltStringOrNumberDict(d["rope_scaling"] as? [String: Any])
    self.tieWordEmbeddings = ltBool(d, "tie_word_embeddings") ?? false
    self.attentionBias = ltBool(d, "attention_bias") ?? false
    self.mlpBias = ltBool(d, "mlp_bias") ?? false
    self.layernormNumGroups = ltInt(d, "layernorm_num_groups") ?? 2
    self.queryKeyNorm = ltBool(d, "query_key_norm") ?? false
    self.attentionGateFunc = d["attention_gate_func"] as? String
    self.slidingWindow = ltInt(d, "sliding_window")
    self.layerTypes = (d["layer_types"] as? [String]) ?? Array(repeating: "full_attention", count: self.numHiddenLayers)
  }
}

final class NativeK2HorizonAttention: Module {
  let nHeads: Int
  let nKVHeads: Int
  let headDim: Int
  let scale: Float
  let gateFunc: String?

  @ModuleInfo(key: "q_proj") var qProj: Linear
  @ModuleInfo(key: "k_proj") var kProj: Linear
  @ModuleInfo(key: "v_proj") var vProj: Linear
  @ModuleInfo(key: "o_proj") var oProj: Linear
  @ModuleInfo(key: "gate_proj") var gateProj: Linear?
  @ModuleInfo(key: "q_norm") var qNorm: NativeGroupRMSNorm?
  @ModuleInfo(key: "k_norm") var kNorm: NativeGroupRMSNorm?
  let rope: RoPELayer

  init(_ config: NativeK2HorizonConfiguration) {
    self.nHeads = config.numAttentionHeads
    self.nKVHeads = config.numKeyValueHeads
    self.headDim = config.headDim
    self.scale = pow(Float(headDim), -0.5)
    self.gateFunc = config.attentionGateFunc

    self._qProj.wrappedValue = Linear(config.hiddenSize, nHeads * headDim, bias: config.attentionBias)
    self._kProj.wrappedValue = Linear(config.hiddenSize, nKVHeads * headDim, bias: config.attentionBias)
    self._vProj.wrappedValue = Linear(config.hiddenSize, nKVHeads * headDim, bias: config.attentionBias)
    self._oProj.wrappedValue = Linear(nHeads * headDim, config.hiddenSize, bias: config.attentionBias)
    self._gateProj.wrappedValue = config.attentionGateFunc != nil
      ? Linear(config.hiddenSize, nHeads * headDim, bias: false) : nil
    if config.queryKeyNorm {
      self._qNorm.wrappedValue = NativeGroupRMSNorm(dims: nHeads * headDim, eps: config.rmsNormEps, groups: nHeads)
      self._kNorm.wrappedValue = NativeGroupRMSNorm(dims: nKVHeads * headDim, eps: config.rmsNormEps, groups: nKVHeads)
    } else {
      self._qNorm.wrappedValue = nil
      self._kNorm.wrappedValue = nil
    }
    self.rope = ltInitializeRope(
      dims: headDim, base: config.ropeTheta, traditional: config.ropeTraditional,
      scalingConfig: config.ropeScaling, maxPositionEmbeddings: config.maxPositionEmbeddings)
    super.init()
  }

  func callAsFunction(
    _ x: MLXArray, mask: MLXFast.ScaledDotProductAttentionMaskMode, cache: KVCache?
  ) -> MLXArray {
    let B = x.dim(0), L = x.dim(1)
    let qRaw = qNorm?(qProj(x)) ?? qProj(x)
    let kRaw = kNorm?(kProj(x)) ?? kProj(x)
    var q = qRaw.reshaped([B, L, nHeads, headDim]).transposed(0, 2, 1, 3)
    var k = kRaw.reshaped([B, L, nKVHeads, headDim]).transposed(0, 2, 1, 3)
    var v = vProj(x).reshaped([B, L, nKVHeads, headDim]).transposed(0, 2, 1, 3)
    let offset = cache?.offset ?? 0
    q = rope(q, offset: offset)
    k = rope(k, offset: offset)
    if let cache {
      (k, v) = cache.update(keys: k, values: v)
    }
    var out = MLXFast.scaledDotProductAttention(
      queries: q, keys: k, values: v, scale: scale, mask: mask
    ).transposed(0, 2, 1, 3)
    if let gateProj, let gf = gateFunc {
      let gRaw = gateProj(x).reshaped([B, L, nHeads, headDim])
      let g = (gf == "silu") ? silu(gRaw) : (softplus(gRaw * log(Float(2.0))) / log(Float(2.0)))
      out = out * g
    }
    return oProj(out.reshaped([B, L, -1]))
  }
}

final class NativeK2HorizonBlock: Module {
  let useSliding: Bool
  @ModuleInfo(key: "self_attn") var selfAttn: NativeK2HorizonAttention
  @ModuleInfo(key: "mlp") var mlp: NativeLTSwiGLUMLP
  @ModuleInfo(key: "input_layernorm") var inputLayerNorm: NativeGroupRMSNorm
  @ModuleInfo(key: "post_attention_layernorm") var postAttentionLayerNorm: NativeGroupRMSNorm

  init(_ config: NativeK2HorizonConfiguration, useSliding: Bool) {
    self.useSliding = useSliding
    self._selfAttn.wrappedValue = NativeK2HorizonAttention(config)
    self._mlp.wrappedValue = NativeLTSwiGLUMLP(
      hiddenSize: config.hiddenSize, intermediateSize: config.intermediateSize, bias: config.mlpBias)
    self._inputLayerNorm.wrappedValue = NativeGroupRMSNorm(
      dims: config.hiddenSize, eps: config.rmsNormEps, groups: config.layernormNumGroups)
    self._postAttentionLayerNorm.wrappedValue = NativeGroupRMSNorm(
      dims: config.hiddenSize, eps: config.rmsNormEps, groups: config.layernormNumGroups)
    super.init()
  }

  func callAsFunction(
    _ x: MLXArray, mask: MLXFast.ScaledDotProductAttentionMaskMode, cache: KVCache?
  ) -> MLXArray {
    let h = x + selfAttn(inputLayerNorm(x), mask: mask, cache: cache)
    return h + mlp(postAttentionLayerNorm(h))
  }
}

final class NativeK2HorizonInnerModel: Module {
  let config: NativeK2HorizonConfiguration
  let faIdx: Int
  let swaIdx: Int?
  @ModuleInfo(key: "embed_tokens") var embedTokens: Embedding
  let layers: [NativeK2HorizonBlock]
  let norm: NativeGroupRMSNorm

  init(_ config: NativeK2HorizonConfiguration) {
    self.config = config
    let builtLayers = (0 ..< config.numHiddenLayers).map { i in
      let sliding = i < config.layerTypes.count && config.layerTypes[i] == "sliding_attention"
      return NativeK2HorizonBlock(config, useSliding: sliding)
    }
    self.layers = builtLayers
    self.faIdx = builtLayers.firstIndex(where: { !$0.useSliding }) ?? 0
    self.swaIdx = builtLayers.firstIndex(where: { $0.useSliding })
    self._embedTokens.wrappedValue = Embedding(embeddingCount: config.vocabSize, dimensions: config.hiddenSize)
    self.norm = NativeGroupRMSNorm(
      dims: config.hiddenSize, eps: config.rmsNormEps, groups: config.layernormNumGroups)
    super.init()
  }

  func callAsFunction(_ inputs: MLXArray, cache: [KVCache]?) -> MLXArray {
    var h = embedTokens(inputs)
    let faCache = (cache != nil && faIdx < cache!.count) ? cache![faIdx] : nil
    let faMask = createAttentionMask(h: h, cache: faCache)
    let swaMask: MLXFast.ScaledDotProductAttentionMaskMode
    if let swaIdx, let win = config.slidingWindow {
      let sCache = (cache != nil && swaIdx < cache!.count) ? cache![swaIdx] : nil
      swaMask = createAttentionMask(h: h, cache: sCache, windowSize: win)
    } else {
      swaMask = faMask
    }
    for (i, layer) in layers.enumerated() {
      let c = (cache != nil && i < cache!.count) ? cache![i] : nil
      h = layer(h, mask: layer.useSliding ? swaMask : faMask, cache: c)
    }
    return norm(h)
  }
}

public final class NativeK2HorizonModel: Module, LLMModel, KVCacheDimensionProvider {
  public let config: NativeK2HorizonConfiguration
  public let vocabularySize: Int
  public let kvHeads: [Int]

  @ModuleInfo(key: "model") var model: NativeK2HorizonInnerModel
  @ModuleInfo(key: "lm_head") var lmHead: Linear?

  public init(_ config: NativeK2HorizonConfiguration) {
    self.config = config
    self.vocabularySize = config.vocabSize
    self.kvHeads = Array(repeating: config.numKeyValueHeads, count: config.numHiddenLayers)
    self._model.wrappedValue = NativeK2HorizonInnerModel(config)
    self._lmHead.wrappedValue = config.tieWordEmbeddings ? nil : Linear(config.hiddenSize, config.vocabSize, bias: false)
    super.init()
  }

  public func callAsFunction(_ inputs: MLXArray, cache: [KVCache]?) -> MLXArray {
    let out = model(inputs, cache: cache)
    if let lmHead { return lmHead(out) }
    return model.embedTokens.asLinear(out)
  }

  public func newCache(parameters: GenerateParameters?) -> [KVCache] {
    model.layers.map { layer -> KVCache in
      if layer.useSliding, let win = config.slidingWindow {
        return RotatingKVCache(maxSize: win, keep: 0)
      }
      return KVCacheSimple()
    }
  }

  public var loraLayers: [Module] { model.layers }

  public func sanitize(weights: [String: MLXArray]) -> [String: MLXArray] {
    var w = weights.filter { !$0.key.contains("rotary_emb.inv_freq") }
    if config.tieWordEmbeddings {
      w.removeValue(forKey: "lm_head.weight")
      w.removeValue(forKey: "lm_head.scales")
      w.removeValue(forKey: "lm_head.biases")
    }
    return w
  }
}

// MARK: - 10. Klear (`klear`)

public struct NativeKlearConfiguration: Sendable {
  public let modelType: String
  public let hiddenSize: Int
  public let numHiddenLayers: Int
  public let intermediateSize: Int
  public let numAttentionHeads: Int
  public let numKeyValueHeads: Int
  public let attentionBias: Bool
  public let mlpOnlyLayers: [Int]
  public let numExperts: Int
  public let numExpertsPerTok: Int
  public let decoderSparseStep: Int
  public let nSharedExperts: Int
  public let moeIntermediateSize: Int
  public let rmsNormEps: Float
  public let vocabSize: Int
  public let ropeTheta: Float
  public let maxPositionEmbeddings: Int
  public let normTopkProb: Bool

  public init(data: Data) throws {
    let d = try ltJSONDict(data)
    self.modelType = (d["model_type"] as? String) ?? "klear"
    self.hiddenSize = ltInt(d, "hidden_size") ?? 2048
    self.numHiddenLayers = ltInt(d, "num_hidden_layers") ?? 24
    self.intermediateSize = ltInt(d, "intermediate_size") ?? 6144
    self.numAttentionHeads = ltInt(d, "num_attention_heads") ?? 16
    self.numKeyValueHeads = ltInt(d, "num_key_value_heads") ?? 4
    self.attentionBias = ltBool(d, "attention_bias") ?? false
    self.mlpOnlyLayers = (d["mlp_only_layers"] as? [Int]) ?? []
    self.numExperts = ltInt(d, "num_experts") ?? 64
    self.numExpertsPerTok = ltInt(d, "num_experts_per_tok") ?? 4
    self.decoderSparseStep = max(1, ltInt(d, "decoder_sparse_step") ?? 1)
    self.nSharedExperts = ltInt(d, "n_shared_experts") ?? 1
    self.moeIntermediateSize = ltInt(d, "moe_intermediate_size") ?? 1024
    self.rmsNormEps = ltFloat(d, "rms_norm_eps") ?? 1e-6
    self.vocabSize = ltInt(d, "vocab_size") ?? 151936
    self.ropeTheta = ltFloat(d, "rope_theta") ?? 10000.0
    self.maxPositionEmbeddings = ltInt(d, "max_position_embeddings") ?? 32768
    self.normTopkProb = ltBool(d, "norm_topk_prob") ?? true
  }
}

final class NativeKlearAttention: Module {
  let nHeads: Int
  let nKVHeads: Int
  let headDim: Int
  let scale: Float

  @ModuleInfo(key: "q_proj") var qProj: Linear
  @ModuleInfo(key: "k_proj") var kProj: Linear
  @ModuleInfo(key: "v_proj") var vProj: Linear
  @ModuleInfo(key: "o_proj") var oProj: Linear
  @ModuleInfo(key: "q_norm") var qNorm: RMSNorm
  @ModuleInfo(key: "k_norm") var kNorm: RMSNorm
  let rope: RoPE

  init(_ config: NativeKlearConfiguration) {
    self.nHeads = config.numAttentionHeads
    self.nKVHeads = config.numKeyValueHeads
    self.headDim = config.hiddenSize / max(1, nHeads)
    self.scale = pow(Float(headDim), -0.5)
    self._qProj.wrappedValue = Linear(config.hiddenSize, nHeads * headDim, bias: config.attentionBias)
    self._kProj.wrappedValue = Linear(config.hiddenSize, nKVHeads * headDim, bias: config.attentionBias)
    self._vProj.wrappedValue = Linear(config.hiddenSize, nKVHeads * headDim, bias: config.attentionBias)
    self._oProj.wrappedValue = Linear(nHeads * headDim, config.hiddenSize, bias: config.attentionBias)
    self._qNorm.wrappedValue = RMSNorm(dimensions: headDim, eps: config.rmsNormEps)
    self._kNorm.wrappedValue = RMSNorm(dimensions: headDim, eps: config.rmsNormEps)
    self.rope = RoPE(dimensions: headDim, traditional: false, base: config.ropeTheta)
    super.init()
  }

  func callAsFunction(
    _ x: MLXArray, mask: MLXFast.ScaledDotProductAttentionMaskMode, cache: KVCache?
  ) -> MLXArray {
    let B = x.dim(0), L = x.dim(1)
    var q = qNorm(qProj(x).reshaped([B, L, nHeads, headDim])).transposed(0, 2, 1, 3)
    var k = kNorm(kProj(x).reshaped([B, L, nKVHeads, headDim])).transposed(0, 2, 1, 3)
    var v = vProj(x).reshaped([B, L, nKVHeads, headDim]).transposed(0, 2, 1, 3)
    if let cache {
      q = rope(q, offset: cache.offset)
      k = rope(k, offset: cache.offset)
      (k, v) = cache.update(keys: k, values: v)
    } else {
      q = rope(q, offset: 0)
      k = rope(k, offset: 0)
    }
    let out = MLXFast.scaledDotProductAttention(
      queries: q, keys: k, values: v, scale: scale, mask: mask
    ).transposed(0, 2, 1, 3).reshaped([B, L, -1])
    return oProj(out)
  }
}

final class NativeKlearSparseMoeBlock: Module {
  let normTopkProb: Bool
  let topK: Int

  @ModuleInfo(key: "gate") var gate: Linear
  @ModuleInfo(key: "experts") var experts: SwitchGLU
  @ModuleInfo(key: "shared_experts") var sharedExperts: NativeLTSwiGLUMLP
  @ModuleInfo(key: "coefficient") var coefficient: Linear
  @ModuleInfo(key: "expert_bias") var expertBias: MLXArray

  init(_ config: NativeKlearConfiguration) {
    self.normTopkProb = config.normTopkProb
    self.topK = config.numExpertsPerTok
    self._gate.wrappedValue = Linear(config.hiddenSize, config.numExperts, bias: false)
    self._experts.wrappedValue = SwitchGLU(
      inputDims: config.hiddenSize, hiddenDims: config.moeIntermediateSize, numExperts: config.numExperts)
    self._sharedExperts.wrappedValue = NativeLTSwiGLUMLP(
      hiddenSize: config.hiddenSize, intermediateSize: config.moeIntermediateSize * config.nSharedExperts)
    self._coefficient.wrappedValue = Linear(config.hiddenSize, 2, bias: true)
    self._expertBias.wrappedValue = MLXArray.zeros([config.numExperts], dtype: .float32)
    super.init()
  }

  func callAsFunction(_ x: MLXArray) -> MLXArray {
    let routingWeights = sigmoid(gate(x).asType(.float32))
    let biased = routingWeights + expertBias.reshaped([1, 1, -1])
    let inds = stopGradient(argPartition(-biased, kth: topK - 1, axis: -1)[.ellipsis, 0 ..< topK])
    var scores = takeAlong(routingWeights, inds, axis: -1)
    if normTopkProb {
      scores = scores / scores.sum(axis: -1, keepDims: true)
    }
    scores = scores.asType(x.dtype)
    let yExperts = (experts(x, inds) * scores.expandedDimensions(axis: -1)).sum(axis: -2)
    let coef = softmax(coefficient(x), axis: -1, precise: true)
    let shared = sharedExperts(x)
    return yExperts * coef[.ellipsis, 0 ..< 1] + shared * coef[.ellipsis, 1...]
  }
}

final class NativeKlearDecoderLayer: Module {
  @ModuleInfo(key: "self_attn") var selfAttn: NativeKlearAttention
  @ModuleInfo(key: "mlp") var mlp: Module
  @ModuleInfo(key: "input_layernorm") var inputLayerNorm: RMSNorm
  @ModuleInfo(key: "post_attention_layernorm") var postAttentionLayerNorm: RMSNorm

  init(_ config: NativeKlearConfiguration, layerIdx: Int) {
    self._selfAttn.wrappedValue = NativeKlearAttention(config)
    if !config.mlpOnlyLayers.contains(layerIdx),
      config.numExperts > 0, (layerIdx + 1) % config.decoderSparseStep == 0
    {
      self._mlp.wrappedValue = NativeKlearSparseMoeBlock(config)
    } else {
      self._mlp.wrappedValue = NativeLTSwiGLUMLP(
        hiddenSize: config.hiddenSize, intermediateSize: config.intermediateSize)
    }
    self._inputLayerNorm.wrappedValue = RMSNorm(dimensions: config.hiddenSize, eps: config.rmsNormEps)
    self._postAttentionLayerNorm.wrappedValue = RMSNorm(dimensions: config.hiddenSize, eps: config.rmsNormEps)
    super.init()
  }

  func callAsFunction(
    _ x: MLXArray, mask: MLXFast.ScaledDotProductAttentionMaskMode, cache: KVCache?
  ) -> MLXArray {
    let h = x + selfAttn(inputLayerNorm(x), mask: mask, cache: cache)
    let normed = postAttentionLayerNorm(h)
    let mlpOut = (mlp as? NativeKlearSparseMoeBlock)?(normed) ?? (mlp as! NativeLTSwiGLUMLP)(normed)
    return h + mlpOut
  }
}

final class NativeKlearInnerModel: Module {
  @ModuleInfo(key: "embed_tokens") var embedTokens: Embedding
  let layers: [NativeKlearDecoderLayer]
  let norm: RMSNorm

  init(_ config: NativeKlearConfiguration) {
    self._embedTokens.wrappedValue = Embedding(embeddingCount: config.vocabSize, dimensions: config.hiddenSize)
    self.layers = (0 ..< config.numHiddenLayers).map { NativeKlearDecoderLayer(config, layerIdx: $0) }
    self.norm = RMSNorm(dimensions: config.hiddenSize, eps: config.rmsNormEps)
    super.init()
  }

  func callAsFunction(_ inputs: MLXArray, cache: [KVCache]?) -> MLXArray {
    var h = embedTokens(inputs)
    let mask = createAttentionMask(h: h, cache: cache?.first)
    for (i, layer) in layers.enumerated() {
      let c = (cache != nil && i < cache!.count) ? cache![i] : nil
      h = layer(h, mask: mask, cache: c)
    }
    return norm(h)
  }
}

public final class NativeKlearModel: Module, LLMModel, KVCacheDimensionProvider {
  public let config: NativeKlearConfiguration
  public let vocabularySize: Int
  public let kvHeads: [Int]

  @ModuleInfo(key: "model") var model: NativeKlearInnerModel
  @ModuleInfo(key: "lm_head") var lmHead: Linear

  public init(_ config: NativeKlearConfiguration) {
    self.config = config
    self.vocabularySize = config.vocabSize
    self.kvHeads = Array(repeating: config.numKeyValueHeads, count: config.numHiddenLayers)
    self._model.wrappedValue = NativeKlearInnerModel(config)
    self._lmHead.wrappedValue = Linear(config.hiddenSize, config.vocabSize, bias: false)
    super.init()
  }

  public func callAsFunction(_ inputs: MLXArray, cache: [KVCache]?) -> MLXArray {
    lmHead(model(inputs, cache: cache))
  }

  public func newCache(parameters: GenerateParameters?) -> [KVCache] {
    (0 ..< config.numHiddenLayers).map { _ in KVCacheSimple() }
  }

  public var loraLayers: [Module] { model.layers }

  public func sanitize(weights: [String: MLXArray]) -> [String: MLXArray] {
    var w = weights
    for l in 0 ..< config.numHiddenLayers {
      let prefix = "model.layers.\(l).mlp.experts"
      for proj in ["gate_proj", "up_proj", "down_proj"] {
        for suffix in ["weight", "scales", "biases"] {
          if w["\(prefix).0.\(proj).\(suffix)"] != nil {
            var stacked: [MLXArray] = []
            for e in 0 ..< config.numExperts {
              if let t = w.removeValue(forKey: "\(prefix).\(e).\(proj).\(suffix)") {
                stacked.append(t)
              }
            }
            if stacked.count == config.numExperts {
              w["\(prefix).\(proj).\(suffix)"] = MLX.stacked(stacked, axis: 0)
            }
          }
        }
      }
    }
    return w
  }
}

// MARK: - 11. AFM7 (`afm7`)

public struct NativeAFM7Configuration: Sendable {
  public let modelType: String
  public let vocabSize: Int
  public let hiddenDim: Int
  public let numLayers: Int
  public let numKVReuseLayers: Int
  public let numHeads: Int
  public let numKVHeads: Int
  public let hiddenDimScaleFactor: Float
  public let ropeTheta: Float
  public let rmsNormEps: Float

  public init(data: Data) throws {
    let d = try ltJSONDict(data)
    self.modelType = (d["model_type"] as? String) ?? "afm7"
    self.vocabSize = ltInt(d, "vocab_size") ?? 49152
    self.hiddenDim = ltInt(d, "hidden_dim") ?? ltInt(d, "hidden_size") ?? 2048
    self.numLayers = ltInt(d, "num_layers") ?? ltInt(d, "num_hidden_layers") ?? 24
    self.numKVReuseLayers = ltInt(d, "num_kv_reuse_layers") ?? 0
    self.numHeads = ltInt(d, "num_heads") ?? ltInt(d, "num_attention_heads") ?? 16
    self.numKVHeads = ltInt(d, "num_kv_heads") ?? ltInt(d, "num_key_value_heads") ?? self.numHeads
    self.hiddenDimScaleFactor = ltFloat(d, "hidden_dim_scale_factor") ?? 3.25
    self.ropeTheta = ltFloat(d, "rope_theta") ?? 50000.0
    self.rmsNormEps = ltFloat(d, "rms_norm_eps") ?? 1e-5
  }
}

private func afm7Fake8BitQuant(_ x: MLXArray, scale: MLXArray) -> MLXArray {
  let q = clip(round(x.asType(.float32) / scale), min: Float(-128), max: Float(127))
  return (q * scale).asType(x.dtype)
}

final class NativeAFM7Attention: Module {
  let nHeads: Int
  let nKVHeads: Int
  let headDim: Int
  let scale: Float

  @ModuleInfo(key: "qkv_proj") var qkvProj: Linear
  @ModuleInfo(key: "out_proj") var outProj: Linear
  @ModuleInfo(key: "q_norm") var qNorm: RMSNorm
  @ModuleInfo(key: "k_norm") var kNorm: RMSNorm
  @ModuleInfo(key: "quant_key_scale") var quantKeyScale: MLXArray
  @ModuleInfo(key: "quant_value_scale") var quantValueScale: MLXArray
  let rope: RoPE

  init(_ config: NativeAFM7Configuration) {
    let dim = config.hiddenDim
    self.nHeads = config.numHeads
    self.nKVHeads = config.numKVHeads
    self.headDim = dim / max(1, nHeads)
    self.scale = pow(Float(headDim), -0.5)
    self._qkvProj.wrappedValue = Linear(dim, (nHeads + 2 * nKVHeads) * headDim, bias: false)
    self._outProj.wrappedValue = Linear(dim, dim, bias: false)
    self._qNorm.wrappedValue = RMSNorm(dimensions: headDim)
    self._kNorm.wrappedValue = RMSNorm(dimensions: headDim)
    self._quantKeyScale.wrappedValue = MLXArray(Float(1.0))
    self._quantValueScale.wrappedValue = MLXArray(Float(1.0))
    self.rope = RoPE(dimensions: headDim, traditional: true, base: config.ropeTheta)
    super.init()
  }

  func callAsFunction(
    _ x: MLXArray, mask: MLXFast.ScaledDotProductAttentionMaskMode, cache: KVCache?
  ) -> (MLXArray, MLXArray, MLXArray) {
    let B = x.dim(0), L = x.dim(1)
    let qkv = qkvProj(x)
    let qEnd = nHeads * headDim
    let kEnd = qEnd + nKVHeads * headDim
    var q = qkv[.ellipsis, 0 ..< qEnd].reshaped([B, L, nHeads, headDim]).transposed(0, 2, 1, 3)
    var k = qkv[.ellipsis, qEnd ..< kEnd].reshaped([B, L, nKVHeads, headDim]).transposed(0, 2, 1, 3)
    var v = qkv[.ellipsis, kEnd...].reshaped([B, L, nKVHeads, headDim]).transposed(0, 2, 1, 3)

    let offset = cache?.offset ?? 0
    q = qNorm(rope(q, offset: offset))
    k = kNorm(rope(k, offset: offset))
    k = afm7Fake8BitQuant(k, scale: quantKeyScale)
    v = afm7Fake8BitQuant(v, scale: quantValueScale)
    if let cache {
      (k, v) = cache.update(keys: k, values: v)
    }

    let out = MLXFast.scaledDotProductAttention(
      queries: q, keys: k, values: v, scale: scale, mask: mask
    ).transposed(0, 2, 1, 3).reshaped([B, L, -1])
    return (outProj(out), k, v)
  }
}

final class NativeAFM7KVReuseAttention: Module {
  let nHeads: Int
  let headDim: Int
  let scale: Float

  @ModuleInfo(key: "q_proj") var qProj: Linear
  @ModuleInfo(key: "out_proj") var outProj: Linear
  @ModuleInfo(key: "q_norm") var qNorm: RMSNorm
  let rope: RoPE

  init(_ config: NativeAFM7Configuration) {
    let dim = config.hiddenDim
    self.nHeads = config.numHeads
    self.headDim = dim / max(1, nHeads)
    self.scale = pow(Float(headDim), -0.5)
    self._qProj.wrappedValue = Linear(dim, dim, bias: false)
    self._outProj.wrappedValue = Linear(dim, dim, bias: false)
    self._qNorm.wrappedValue = RMSNorm(dimensions: headDim)
    self.rope = RoPE(dimensions: headDim, traditional: true, base: config.ropeTheta)
    super.init()
  }

  func callAsFunction(
    _ x: MLXArray, keys: MLXArray, values: MLXArray, mask: MLXFast.ScaledDotProductAttentionMaskMode
  ) -> MLXArray {
    let B = x.dim(0), L = x.dim(1), S = keys.dim(2)
    var q = qProj(x).reshaped([B, L, nHeads, headDim]).transposed(0, 2, 1, 3)
    q = qNorm(rope(q, offset: S - L))
    let out = MLXFast.scaledDotProductAttention(
      queries: q, keys: keys, values: values, scale: scale, mask: mask
    ).transposed(0, 2, 1, 3).reshaped([B, L, -1])
    return outProj(out)
  }
}

final class NativeAFM7Block: Module {
  @ModuleInfo(key: "self_attn") var selfAttn: NativeAFM7Attention
  @ModuleInfo(key: "mlp") var mlp: NativeLTSwiGLUMLP
  @ModuleInfo(key: "input_layernorm") var inputLayerNorm: RMSNorm
  @ModuleInfo(key: "post_attention_layernorm") var postAttentionLayerNorm: RMSNorm

  init(_ config: NativeAFM7Configuration) {
    let inter = Int(Float(config.hiddenDim) * config.hiddenDimScaleFactor)
    self._selfAttn.wrappedValue = NativeAFM7Attention(config)
    self._mlp.wrappedValue = NativeLTSwiGLUMLP(hiddenSize: config.hiddenDim, intermediateSize: inter)
    self._inputLayerNorm.wrappedValue = RMSNorm(dimensions: config.hiddenDim, eps: config.rmsNormEps)
    self._postAttentionLayerNorm.wrappedValue = RMSNorm(dimensions: config.hiddenDim, eps: config.rmsNormEps)
    super.init()
  }

  func callAsFunction(
    _ x: MLXArray, mask: MLXFast.ScaledDotProductAttentionMaskMode, cache: KVCache?
  ) -> (MLXArray, MLXArray, MLXArray) {
    let (r, k, v) = selfAttn(inputLayerNorm(x), mask: mask, cache: cache)
    let h = x + r
    return (h + mlp(postAttentionLayerNorm(h)), k, v)
  }
}

final class NativeAFM7KVReuseBlock: Module {
  @ModuleInfo(key: "self_attn") var selfAttn: NativeAFM7KVReuseAttention
  @ModuleInfo(key: "mlp") var mlp: NativeLTSwiGLUMLP
  @ModuleInfo(key: "input_layernorm") var inputLayerNorm: RMSNorm
  @ModuleInfo(key: "post_attention_layernorm") var postAttentionLayerNorm: RMSNorm

  init(_ config: NativeAFM7Configuration) {
    let inter = Int(Float(config.hiddenDim) * config.hiddenDimScaleFactor)
    self._selfAttn.wrappedValue = NativeAFM7KVReuseAttention(config)
    self._mlp.wrappedValue = NativeLTSwiGLUMLP(hiddenSize: config.hiddenDim, intermediateSize: inter)
    self._inputLayerNorm.wrappedValue = RMSNorm(dimensions: config.hiddenDim, eps: config.rmsNormEps)
    self._postAttentionLayerNorm.wrappedValue = RMSNorm(dimensions: config.hiddenDim, eps: config.rmsNormEps)
    super.init()
  }

  func callAsFunction(
    _ x: MLXArray, keys: MLXArray, values: MLXArray, mask: MLXFast.ScaledDotProductAttentionMaskMode
  ) -> MLXArray {
    let h = x + selfAttn(inputLayerNorm(x), keys: keys, values: values, mask: mask)
    return h + mlp(postAttentionLayerNorm(h))
  }
}

final class NativeAFM7InnerModel: Module {
  @ModuleInfo(key: "embedding") var embedding: Embedding
  @ModuleInfo(key: "layers") var layers: [NativeAFM7Block]
  @ModuleInfo(key: "kv_reuse_layers") var kvReuseLayers: [NativeAFM7KVReuseBlock]
  @ModuleInfo(key: "output_norm") var outputNorm: RMSNorm

  init(_ config: NativeAFM7Configuration) {
    let owned = max(1, config.numLayers - config.numKVReuseLayers)
    self._embedding.wrappedValue = Embedding(embeddingCount: config.vocabSize, dimensions: config.hiddenDim)
    self._layers.wrappedValue = (0 ..< owned).map { _ in NativeAFM7Block(config) }
    self._kvReuseLayers.wrappedValue = (0 ..< max(0, config.numKVReuseLayers)).map { _ in NativeAFM7KVReuseBlock(config) }
    self._outputNorm.wrappedValue = RMSNorm(dimensions: config.hiddenDim, eps: config.rmsNormEps)
    super.init()
  }

  func callAsFunction(_ inputs: MLXArray, cache: [KVCache]?) -> MLXArray {
    var h = embedding(inputs)
    let mask = createAttentionMask(h: h, cache: cache?.first)
    var lastK: MLXArray? = nil
    var lastV: MLXArray? = nil
    for (i, layer) in layers.enumerated() {
      let c = (cache != nil && i < cache!.count) ? cache![i] : nil
      (h, lastK, lastV) = layer(h, mask: mask, cache: c)
    }
    if let k = lastK, let v = lastV {
      for reuseLayer in kvReuseLayers {
        h = reuseLayer(h, keys: k, values: v, mask: mask)
      }
    }
    return outputNorm(h)
  }
}

public final class NativeAFM7Model: Module, LLMModel, KVCacheDimensionProvider {
  public let config: NativeAFM7Configuration
  public let vocabularySize: Int
  public let kvHeads: [Int]

  @ModuleInfo(key: "model") var model: NativeAFM7InnerModel

  public init(_ config: NativeAFM7Configuration) {
    self.config = config
    self.vocabularySize = config.vocabSize
    let owned = max(1, config.numLayers - config.numKVReuseLayers)
    self.kvHeads = Array(repeating: config.numKVHeads, count: owned)
    self._model.wrappedValue = NativeAFM7InnerModel(config)
    super.init()
  }

  public func callAsFunction(_ inputs: MLXArray, cache: [KVCache]?) -> MLXArray {
    model.embedding.asLinear(model(inputs, cache: cache))
  }

  public func newCache(parameters: GenerateParameters?) -> [KVCache] {
    (0 ..< model.layers.count).map { _ in KVCacheSimple() }
  }

  public var loraLayers: [Module] { model.layers + model.kvReuseLayers }
}

// MARK: - 12. Nemotron-NAS (`nemotron_nas`, `nemotron-nas`)

public struct NativeNemotronNASBlockConfig: Sendable {
  public let attnNoOp: Bool
  public let attnReplaceWithLinear: Bool
  public let nHeadsInGroup: Int?
  public let ffnNoOp: Bool
  public let ffnReplaceWithLinear: Bool
  public let ffnMult: Double?
}

public struct NativeNemotronNASConfiguration: Sendable {
  public let modelType: String
  public let hiddenSize: Int
  public let numHiddenLayers: Int
  public let numAttentionHeads: Int
  public let rmsNormEps: Float
  public let vocabSize: Int
  public let blockConfigs: [NativeNemotronNASBlockConfig]
  public let hiddenAct: String
  public let attentionBias: Bool
  public let mlpBias: Bool
  public let ropeTheta: Float
  public let ropeScaling: [String: StringOrNumber]?
  public let maxPositionEmbeddings: Int
  public let tieWordEmbeddings: Bool

  public init(data: Data) throws {
    let d = try ltJSONDict(data)
    self.modelType = (d["model_type"] as? String) ?? "nemotron-nas"
    self.hiddenSize = ltInt(d, "hidden_size") ?? 8192
    self.numHiddenLayers = ltInt(d, "num_hidden_layers") ?? 80
    self.numAttentionHeads = ltInt(d, "num_attention_heads") ?? 64
    self.rmsNormEps = ltFloat(d, "rms_norm_eps") ?? 1e-5
    self.vocabSize = ltInt(d, "vocab_size") ?? 128256
    self.hiddenAct = (d["hidden_act"] as? String) ?? "silu"
    self.attentionBias = ltBool(d, "attention_bias") ?? false
    self.mlpBias = ltBool(d, "mlp_bias") ?? false
    self.ropeTheta = ltFloat(d, "rope_theta") ?? 500_000.0
    self.ropeScaling = ltStringOrNumberDict(d["rope_scaling"] as? [String: Any])
    self.maxPositionEmbeddings = ltInt(d, "max_position_embeddings") ?? 131072
    self.tieWordEmbeddings = ltBool(d, "tie_word_embeddings") ?? false

    var parsed: [NativeNemotronNASBlockConfig] = []
    if let arr = d["block_configs"] as? [[String: Any]] {
      for entry in arr {
        let a = entry["attention"] as? [String: Any] ?? [:]
        let f = entry["ffn"] as? [String: Any] ?? [:]
        let aNoOp = ltBool(a, "no_op") ?? false
        let aLin = ltBool(a, "replace_with_linear") ?? false
        let fNoOp = ltBool(f, "no_op") ?? false
        let fLin = ltBool(f, "replace_with_linear") ?? false
        let fMult: Double? = (fNoOp || fLin) ? nil : (f["ffn_mult"] as? NSNumber)?.doubleValue
        parsed.append(NativeNemotronNASBlockConfig(
          attnNoOp: aNoOp, attnReplaceWithLinear: aLin,
          nHeadsInGroup: (aNoOp || aLin) ? nil : ltInt(a, "n_heads_in_group"),
          ffnNoOp: fNoOp, ffnReplaceWithLinear: fLin, ffnMult: fMult))
      }
    }
    self.blockConfigs = parsed
  }
}

private func nemotronNASIntermediateSize(ffnMult: Double, hiddenSize: Int) -> Int {
  let rounded = (ffnMult * 1_000_000.0).rounded() / 1_000_000.0
  let raw = Int(2.0 * rounded * Double(hiddenSize) / 3.0)
  let rem = raw % 256
  return rem == 0 ? raw : raw + (256 - rem)
}

final class NativeNemotronNASLinearReplacement: Module {
  @ModuleInfo(key: "linear") var linear: Linear
  init(hiddenSize: Int, bias: Bool) {
    self._linear.wrappedValue = Linear(hiddenSize, hiddenSize, bias: bias)
    super.init()
  }
  func callAsFunction(_ x: MLXArray) -> MLXArray { linear(x) }
}

final class NativeNemotronNASAttention: Module {
  let nHeads: Int
  let nKVHeads: Int
  let headDim: Int
  let scale: Float

  @ModuleInfo(key: "q_proj") var qProj: Linear
  @ModuleInfo(key: "k_proj") var kProj: Linear
  @ModuleInfo(key: "v_proj") var vProj: Linear
  @ModuleInfo(key: "o_proj") var oProj: Linear
  let rope: RoPELayer

  init(_ config: NativeNemotronNASConfiguration, nHeadsInGroup: Int) {
    self.nHeads = config.numAttentionHeads
    self.nKVHeads = max(1, nHeads / max(1, nHeadsInGroup))
    self.headDim = config.hiddenSize / max(1, nHeads)
    self.scale = pow(Float(headDim), -0.5)
    self._qProj.wrappedValue = Linear(config.hiddenSize, nHeads * headDim, bias: config.attentionBias)
    self._kProj.wrappedValue = Linear(config.hiddenSize, nKVHeads * headDim, bias: config.attentionBias)
    self._vProj.wrappedValue = Linear(config.hiddenSize, nKVHeads * headDim, bias: config.attentionBias)
    self._oProj.wrappedValue = Linear(nHeads * headDim, config.hiddenSize, bias: config.attentionBias)
    self.rope = ltInitializeRope(
      dims: headDim, base: config.ropeTheta, traditional: false,
      scalingConfig: config.ropeScaling, maxPositionEmbeddings: config.maxPositionEmbeddings)
    super.init()
  }

  func callAsFunction(
    _ x: MLXArray, mask: MLXFast.ScaledDotProductAttentionMaskMode, cache: KVCache?
  ) -> MLXArray {
    let B = x.dim(0), L = x.dim(1)
    var q = qProj(x).reshaped([B, L, nHeads, headDim]).transposed(0, 2, 1, 3)
    var k = kProj(x).reshaped([B, L, nKVHeads, headDim]).transposed(0, 2, 1, 3)
    var v = vProj(x).reshaped([B, L, nKVHeads, headDim]).transposed(0, 2, 1, 3)
    if let cache {
      q = rope(q, offset: cache.offset)
      k = rope(k, offset: cache.offset)
      (k, v) = cache.update(keys: k, values: v)
    } else {
      q = rope(q, offset: 0)
      k = rope(k, offset: 0)
    }
    let out = MLXFast.scaledDotProductAttention(
      queries: q, keys: k, values: v, scale: scale, mask: mask
    ).transposed(0, 2, 1, 3).reshaped([B, L, -1])
    return oProj(out)
  }
}

final class NativeNemotronNASMLP: Module {
  let actName: String
  @ModuleInfo(key: "gate_proj") var gateProj: Linear
  @ModuleInfo(key: "down_proj") var downProj: Linear
  @ModuleInfo(key: "up_proj") var upProj: Linear

  init(_ config: NativeNemotronNASConfiguration, ffnMult: Double) {
    self.actName = config.hiddenAct
    let inter = nemotronNASIntermediateSize(ffnMult: ffnMult, hiddenSize: config.hiddenSize)
    self._gateProj.wrappedValue = Linear(config.hiddenSize, inter, bias: config.mlpBias)
    self._downProj.wrappedValue = Linear(inter, config.hiddenSize, bias: config.mlpBias)
    self._upProj.wrappedValue = Linear(config.hiddenSize, inter, bias: config.mlpBias)
    super.init()
  }

  func callAsFunction(_ x: MLXArray) -> MLXArray {
    let g = gateProj(x)
    let act: MLXArray
    switch actName {
    case "relu": act = relu(g)
    case "gelu": act = gelu(g)
    case "gelu_new", "gelu_fast": act = geluApproximate(g)
    default: act = silu(g)
    }
    return downProj(act * upProj(x))
  }
}

final class NativeNemotronNASBlock: Module {
  let hasSelfAttn: Bool
  let isTrueAttention: Bool
  @ModuleInfo(key: "input_layernorm") var inputLayerNorm: RMSNorm?
  @ModuleInfo(key: "self_attn") var selfAttn: Module?
  @ModuleInfo(key: "post_attention_layernorm") var postAttentionLayerNorm: RMSNorm?
  @ModuleInfo(key: "mlp") var mlp: Module?

  init(_ config: NativeNemotronNASConfiguration, blockConfig: NativeNemotronNASBlockConfig) {
    self.hasSelfAttn = !blockConfig.attnNoOp
    self.isTrueAttention = !blockConfig.attnNoOp && !blockConfig.attnReplaceWithLinear
    if blockConfig.attnNoOp {
      self._inputLayerNorm.wrappedValue = nil
      self._selfAttn.wrappedValue = nil
    } else if blockConfig.attnReplaceWithLinear {
      self._inputLayerNorm.wrappedValue = RMSNorm(dimensions: config.hiddenSize, eps: config.rmsNormEps)
      self._selfAttn.wrappedValue = NativeNemotronNASLinearReplacement(
        hiddenSize: config.hiddenSize, bias: config.attentionBias)
    } else {
      self._inputLayerNorm.wrappedValue = RMSNorm(dimensions: config.hiddenSize, eps: config.rmsNormEps)
      self._selfAttn.wrappedValue = NativeNemotronNASAttention(
        config, nHeadsInGroup: blockConfig.nHeadsInGroup ?? 1)
    }

    if blockConfig.ffnNoOp {
      self._postAttentionLayerNorm.wrappedValue = nil
      self._mlp.wrappedValue = nil
    } else if blockConfig.ffnReplaceWithLinear {
      self._postAttentionLayerNorm.wrappedValue = RMSNorm(dimensions: config.hiddenSize, eps: config.rmsNormEps)
      self._mlp.wrappedValue = NativeNemotronNASLinearReplacement(
        hiddenSize: config.hiddenSize, bias: config.mlpBias)
    } else {
      self._postAttentionLayerNorm.wrappedValue = RMSNorm(dimensions: config.hiddenSize, eps: config.rmsNormEps)
      self._mlp.wrappedValue = NativeNemotronNASMLP(config, ffnMult: blockConfig.ffnMult ?? 1.0)
    }
    super.init()
  }

  func callAsFunction(
    _ x: MLXArray, mask: MLXFast.ScaledDotProductAttentionMaskMode, cache: KVCache?
  ) -> MLXArray {
    var out = x
    if let norm = inputLayerNorm, let attn = selfAttn {
      let h = norm(out)
      if let realAttn = attn as? NativeNemotronNASAttention {
        out = out + realAttn(h, mask: mask, cache: cache)
      } else if let lin = attn as? NativeNemotronNASLinearReplacement {
        out = out + lin(h)
      }
    }
    if let norm = postAttentionLayerNorm, let mlp {
      let h = norm(out)
      if let realMLP = mlp as? NativeNemotronNASMLP {
        out = out + realMLP(h)
      } else if let lin = mlp as? NativeNemotronNASLinearReplacement {
        out = out + lin(h)
      }
    }
    return out
  }
}

final class NativeNemotronNASInnerModel: Module {
  @ModuleInfo(key: "embed_tokens") var embedTokens: Embedding
  let layers: [NativeNemotronNASBlock]
  let norm: RMSNorm
  let firstTrueAttnCacheIdx: Int?

  init(_ config: NativeNemotronNASConfiguration) {
    self._embedTokens.wrappedValue = Embedding(embeddingCount: config.vocabSize, dimensions: config.hiddenSize)
    let built = (0 ..< config.numHiddenLayers).map { i -> NativeNemotronNASBlock in
      let bc = i < config.blockConfigs.count
        ? config.blockConfigs[i]
        : NativeNemotronNASBlockConfig(
            attnNoOp: false, attnReplaceWithLinear: false, nHeadsInGroup: 1,
            ffnNoOp: false, ffnReplaceWithLinear: false, ffnMult: 1.0)
      return NativeNemotronNASBlock(config, blockConfig: bc)
    }
    self.layers = built
    var idx = 0
    var firstIdx: Int? = nil
    for layer in built {
      if layer.hasSelfAttn {
        if layer.isTrueAttention && firstIdx == nil { firstIdx = idx }
        idx += 1
      }
    }
    self.firstTrueAttnCacheIdx = firstIdx
    self.norm = RMSNorm(dimensions: config.hiddenSize, eps: config.rmsNormEps)
    super.init()
  }

  func callAsFunction(_ inputs: MLXArray, cache: [KVCache]?) -> MLXArray {
    var h = embedTokens(inputs)
    let refCache = (cache != nil && firstTrueAttnCacheIdx != nil && firstTrueAttnCacheIdx! < cache!.count)
      ? cache![firstTrueAttnCacheIdx!] : cache?.first
    let mask = createAttentionMask(h: h, cache: refCache)
    var cacheIdx = 0
    for layer in layers {
      let c: KVCache?
      if layer.hasSelfAttn {
        c = (cache != nil && cacheIdx < cache!.count) ? cache![cacheIdx] : nil
        cacheIdx += 1
      } else {
        c = nil
      }
      h = layer(h, mask: mask, cache: c)
    }
    return norm(h)
  }
}

public final class NativeNemotronNASModel: Module, LLMModel, KVCacheDimensionProvider {
  public let config: NativeNemotronNASConfiguration
  public let vocabularySize: Int
  public let kvHeads: [Int]

  @ModuleInfo(key: "model") var model: NativeNemotronNASInnerModel
  @ModuleInfo(key: "lm_head") var lmHead: Linear?

  public init(_ config: NativeNemotronNASConfiguration) {
    self.config = config
    self.vocabularySize = config.vocabSize
    let inner = NativeNemotronNASInnerModel(config)
    self._model.wrappedValue = inner
    self.kvHeads = inner.layers.compactMap { layer -> Int? in
      guard layer.hasSelfAttn else { return nil }
      return (layer.selfAttn as? NativeNemotronNASAttention)?.nKVHeads ?? 1
    }
    self._lmHead.wrappedValue = config.tieWordEmbeddings ? nil : Linear(config.hiddenSize, config.vocabSize, bias: false)
    super.init()
  }

  public func callAsFunction(_ inputs: MLXArray, cache: [KVCache]?) -> MLXArray {
    let out = model(inputs, cache: cache)
    if let lmHead { return lmHead(out) }
    return model.embedTokens.asLinear(out)
  }

  public func newCache(parameters: GenerateParameters?) -> [KVCache] {
    model.layers.filter(\.hasSelfAttn).map { _ in KVCacheSimple() }
  }

  public var loraLayers: [Module] { model.layers }

  public func sanitize(weights: [String: MLXArray]) -> [String: MLXArray] {
    var w = weights
    if config.tieWordEmbeddings {
      w.removeValue(forKey: "lm_head.weight")
      w.removeValue(forKey: "lm_head.scales")
      w.removeValue(forKey: "lm_head.biases")
    }
    return w
  }
}

// MARK: - 13. DBRX (`dbrx`)

public struct NativeDBRXConfiguration: Sendable {
  public let modelType: String
  public let vocabSize: Int
  public let dModel: Int
  public let nLayers: Int
  public let nHeads: Int
  public let kvNHeads: Int
  public let clipQKV: Float
  public let ropeTheta: Float
  public let ffnHiddenSize: Int
  public let moeNumExperts: Int
  public let moeTopK: Int

  public init(data: Data) throws {
    let d = try ltJSONDict(data)
    self.modelType = (d["model_type"] as? String) ?? "dbrx"
    self.vocabSize = ltInt(d, "vocab_size") ?? 100352
    self.dModel = ltInt(d, "d_model") ?? 6144
    self.nLayers = ltInt(d, "n_layers") ?? 40
    self.nHeads = ltInt(d, "n_heads") ?? 48
    let attn = d["attn_config"] as? [String: Any] ?? [:]
    let ffn = d["ffn_config"] as? [String: Any] ?? [:]
    self.kvNHeads = ltInt(attn, "kv_n_heads") ?? 8
    self.clipQKV = ltFloat(attn, "clip_qkv") ?? 8.0
    self.ropeTheta = ltFloat(attn, "rope_theta") ?? 500_000.0
    self.ffnHiddenSize = ltInt(ffn, "ffn_hidden_size") ?? 10752
    self.moeNumExperts = ltInt(ffn, "moe_num_experts") ?? 16
    self.moeTopK = ltInt(ffn, "moe_top_k") ?? 4
  }
}

final class NativeDBRXAttention: Module {
  let numHeads: Int
  let dModel: Int
  let headDim: Int
  let numKVHeads: Int
  let clipQKV: Float
  let scale: Float

  @ModuleInfo(key: "Wqkv") var wqkv: Linear
  @ModuleInfo(key: "out_proj") var outProj: Linear
  let rope: RoPE

  init(_ config: NativeDBRXConfiguration) {
    self.numHeads = config.nHeads
    self.dModel = config.dModel
    self.headDim = config.dModel / max(1, config.nHeads)
    self.numKVHeads = config.kvNHeads
    self.clipQKV = config.clipQKV
    self.scale = pow(Float(headDim), -0.5)
    self._wqkv.wrappedValue = Linear(dModel, (numKVHeads * 2 + numHeads) * headDim, bias: false)
    self._outProj.wrappedValue = Linear(dModel, dModel, bias: false)
    self.rope = RoPE(dimensions: headDim, traditional: false, base: config.ropeTheta)
    super.init()
  }

  func callAsFunction(
    _ x: MLXArray, mask: MLXFast.ScaledDotProductAttentionMaskMode, cache: KVCache?
  ) -> MLXArray {
    let B = x.dim(0), L = x.dim(1)
    let qkv = clip(wqkv(x), min: -clipQKV, max: clipQKV)
    let kEnd = dModel + headDim * numKVHeads
    var q = qkv[.ellipsis, 0 ..< dModel].reshaped([B, L, numHeads, headDim]).transposed(0, 2, 1, 3)
    var k = qkv[.ellipsis, dModel ..< kEnd].reshaped([B, L, numKVHeads, headDim]).transposed(0, 2, 1, 3)
    var v = qkv[.ellipsis, kEnd...].reshaped([B, L, numKVHeads, headDim]).transposed(0, 2, 1, 3)
    if let cache {
      q = rope(q, offset: cache.offset)
      k = rope(k, offset: cache.offset)
      (k, v) = cache.update(keys: k, values: v)
    } else {
      q = rope(q, offset: 0)
      k = rope(k, offset: 0)
    }
    let out = MLXFast.scaledDotProductAttention(
      queries: q, keys: k, values: v, scale: scale, mask: mask
    ).transposed(0, 2, 1, 3).reshaped([B, L, -1])
    return outProj(out)
  }
}

final class NativeDBRXNormAttnNorm: Module {
  @ModuleInfo(key: "norm_1") var norm1: LayerNorm
  @ModuleInfo(key: "norm_2") var norm2: LayerNorm
  @ModuleInfo(key: "attn") var attn: NativeDBRXAttention

  init(_ config: NativeDBRXConfiguration) {
    self._norm1.wrappedValue = LayerNorm(dimensions: config.dModel, bias: false)
    self._norm2.wrappedValue = LayerNorm(dimensions: config.dModel, bias: false)
    self._attn.wrappedValue = NativeDBRXAttention(config)
    super.init()
  }

  func callAsFunction(
    _ x: MLXArray, mask: MLXFast.ScaledDotProductAttentionMaskMode, cache: KVCache?
  ) -> (MLXArray, MLXArray) {
    let h = attn(norm1(x), mask: mask, cache: cache)
    let resid = h + x
    return (resid, norm2(resid))
  }
}

final class NativeDBRXExpertMLP: Module {
  @ModuleInfo(key: "v1") var v1: Linear
  @ModuleInfo(key: "w1") var w1: Linear
  @ModuleInfo(key: "w2") var w2: Linear

  init(dModel: Int, ffnDim: Int) {
    self._v1.wrappedValue = Linear(dModel, ffnDim, bias: false)
    self._w1.wrappedValue = Linear(dModel, ffnDim, bias: false)
    self._w2.wrappedValue = Linear(ffnDim, dModel, bias: false)
    super.init()
  }

  func callAsFunction(_ x: MLXArray) -> MLXArray {
    w2(silu(w1(x)) * v1(x))
  }
}

final class NativeDBRXRouter: Module {
  @ModuleInfo(key: "layer") var layer: Linear
  init(dModel: Int, numExperts: Int) {
    self._layer.wrappedValue = Linear(dModel, numExperts, bias: false)
    super.init()
  }
  func callAsFunction(_ x: MLXArray) -> MLXArray { layer(x) }
}

final class NativeDBRXSparseMoeBlock: Module {
  let numExpertsPerTok: Int
  @ModuleInfo(key: "router") var router: NativeDBRXRouter
  @ModuleInfo(key: "experts") var experts: [NativeDBRXExpertMLP]

  init(_ config: NativeDBRXConfiguration) {
    self.numExpertsPerTok = config.moeTopK
    self._router.wrappedValue = NativeDBRXRouter(dModel: config.dModel, numExperts: config.moeNumExperts)
    self._experts.wrappedValue = (0 ..< config.moeNumExperts).map { _ in
      NativeDBRXExpertMLP(dModel: config.dModel, ffnDim: config.ffnHiddenSize)
    }
    super.init()
  }

  func callAsFunction(_ x: MLXArray) -> MLXArray {
    let origShape = x.shape
    let flat = x.reshaped([-1, origShape.last!])
    let gates = softmax(router(flat).asType(.float32), axis: -1)
    let inds = stopGradient(argPartition(-gates, kth: numExpertsPerTok - 1, axis: -1)[0..., 0 ..< numExpertsPerTok])
    var scores = takeAlong(gates, inds, axis: -1)
    scores = (scores / scores.sum(axis: -1, keepDims: true)).asType(flat.dtype)

    let tokens = flat.dim(0)
    let indValues = inds.asType(.int32).asArray(Int32.self)
    var rows: [MLXArray] = []
    rows.reserveCapacity(tokens)
    for t in 0 ..< tokens {
      let xt = flat[t]
      let st = scores[t]
      var expertOuts: [MLXArray] = []
      expertOuts.reserveCapacity(numExpertsPerTok)
      for k in 0 ..< numExpertsPerTok {
        let e = Int(indValues[t * numExpertsPerTok + k])
        expertOuts.append(experts[e](xt))
      }
      let stacked = MLX.stacked(expertOuts, axis: -1)
      rows.append((stacked * st).sum(axis: -1))
    }
    return MLX.stacked(rows, axis: 0).reshaped(origShape)
  }
}

final class NativeDBRXBlock: Module {
  @ModuleInfo(key: "ffn") var ffn: NativeDBRXSparseMoeBlock
  @ModuleInfo(key: "norm_attn_norm") var normAttnNorm: NativeDBRXNormAttnNorm

  init(_ config: NativeDBRXConfiguration) {
    self._ffn.wrappedValue = NativeDBRXSparseMoeBlock(config)
    self._normAttnNorm.wrappedValue = NativeDBRXNormAttnNorm(config)
    super.init()
  }

  func callAsFunction(
    _ x: MLXArray, mask: MLXFast.ScaledDotProductAttentionMaskMode, cache: KVCache?
  ) -> MLXArray {
    let (r, h) = normAttnNorm(x, mask: mask, cache: cache)
    return ffn(h) + r
  }
}

final class NativeDBRXTransformer: Module {
  @ModuleInfo(key: "wte") var wte: Embedding
  @ModuleInfo(key: "blocks") var blocks: [NativeDBRXBlock]
  @ModuleInfo(key: "norm_f") var normF: LayerNorm

  init(_ config: NativeDBRXConfiguration) {
    self._wte.wrappedValue = Embedding(embeddingCount: config.vocabSize, dimensions: config.dModel)
    self._blocks.wrappedValue = (0 ..< config.nLayers).map { _ in NativeDBRXBlock(config) }
    self._normF.wrappedValue = LayerNorm(dimensions: config.dModel, bias: false)
    super.init()
  }

  func callAsFunction(_ inputs: MLXArray, cache: [KVCache]?) -> MLXArray {
    var h = wte(inputs)
    let mask = createAttentionMask(h: h, cache: cache?.first)
    for (i, block) in blocks.enumerated() {
      let c = (cache != nil && i < cache!.count) ? cache![i] : nil
      h = block(h, mask: mask, cache: c)
    }
    return normF(h)
  }
}

public final class NativeDBRXModel: Module, LLMModel, KVCacheDimensionProvider {
  public let config: NativeDBRXConfiguration
  public let vocabularySize: Int
  public let kvHeads: [Int]

  @ModuleInfo(key: "transformer") var transformer: NativeDBRXTransformer
  @ModuleInfo(key: "lm_head") var lmHead: Linear

  public init(_ config: NativeDBRXConfiguration) {
    self.config = config
    self.vocabularySize = config.vocabSize
    self.kvHeads = Array(repeating: config.kvNHeads, count: config.nLayers)
    self._transformer.wrappedValue = NativeDBRXTransformer(config)
    self._lmHead.wrappedValue = Linear(config.dModel, config.vocabSize, bias: false)
    super.init()
  }

  public func callAsFunction(_ inputs: MLXArray, cache: [KVCache]?) -> MLXArray {
    lmHead(transformer(inputs, cache: cache))
  }

  public func newCache(parameters: GenerateParameters?) -> [KVCache] {
    (0 ..< config.nLayers).map { _ in KVCacheSimple() }
  }

  public var loraLayers: [Module] { transformer.blocks }

  public func sanitize(weights: [String: MLXArray]) -> [String: MLXArray] {
    let pattern = "experts.mlp"
    var newWeights: [String: MLXArray] = [:]
    for (k, v) in weights {
      if k.contains(pattern) {
        let splits = v.split(parts: config.moeNumExperts, axis: 0)
        for (e, sv) in splits.enumerated() {
          let dest = k.replacingOccurrences(of: ".mlp", with: ".\(e)") + ".weight"
          newWeights[dest] = k.hasSuffix("w2") ? sv.transposed() : sv
        }
      } else {
        newWeights[k] = v
      }
    }
    return newWeights
  }
}

// MARK: - 14. Phi-3-Small (`phi3small`)

public struct NativePhi3SmallConfiguration: Sendable {
  public let modelType: String
  public let hiddenSize: Int
  public let denseAttentionEveryNLayers: Int
  public let ffIntermediateSize: Int
  public let gegeluLimit: Float
  public let numHiddenLayers: Int
  public let numAttentionHeads: Int
  public let layerNormEpsilon: Float
  public let vocabSize: Int
  public let numKeyValueHeads: Int
  public let mupAttnMultiplier: Float
  public let mupUseScaling: Bool
  public let mupEmbeddingMultiplier: Float
  public let mupWidthMultiplier: Float
  public let ropeEmbeddingBase: Float
  public let ropePositionScale: Float
  public let blocksparseBlockSize: Int
  public let blocksparseNumLocalBlocks: Int
  public let blocksparseVertStride: Int

  public init(data: Data) throws {
    let d = try ltJSONDict(data)
    self.modelType = (d["model_type"] as? String) ?? "phi3small"
    self.hiddenSize = ltInt(d, "hidden_size") ?? 4096
    self.denseAttentionEveryNLayers = max(1, ltInt(d, "dense_attention_every_n_layers") ?? 2)
    self.ffIntermediateSize = ltInt(d, "ff_intermediate_size") ?? 14336
    self.gegeluLimit = ltFloat(d, "gegelu_limit") ?? 20.0
    self.numHiddenLayers = ltInt(d, "num_hidden_layers") ?? 32
    self.numAttentionHeads = ltInt(d, "num_attention_heads") ?? 32
    self.layerNormEpsilon = ltFloat(d, "layer_norm_epsilon") ?? 1e-5
    self.vocabSize = ltInt(d, "vocab_size") ?? 100352
    self.numKeyValueHeads = ltInt(d, "num_key_value_heads") ?? 8
    self.mupAttnMultiplier = ltFloat(d, "mup_attn_multiplier") ?? 1.0
    self.mupUseScaling = ltBool(d, "mup_use_scaling") ?? true
    self.mupEmbeddingMultiplier = ltFloat(d, "mup_embedding_multiplier") ?? 10.0
    self.mupWidthMultiplier = ltFloat(d, "mup_width_multiplier") ?? 8.0
    self.ropeEmbeddingBase = ltFloat(d, "rope_embedding_base") ?? 1_000_000.0
    self.ropePositionScale = ltFloat(d, "rope_position_scale") ?? 1.0
    self.blocksparseBlockSize = ltInt(d, "blocksparse_block_size") ?? 64
    self.blocksparseNumLocalBlocks = ltInt(d, "blocksparse_num_local_blocks") ?? 16
    self.blocksparseVertStride = max(1, ltInt(d, "blocksparse_vert_stride") ?? 8)
  }
}

private func phi3SmallGegelu(_ x: MLXArray, limit: Float) -> MLXArray {
  var aGelu = x[.ellipsis, .stride(from: 0, by: 2)]
  var aLinear = x[.ellipsis, .stride(from: 1, by: 2)]
  aGelu = MLX.where(isInf(aGelu), aGelu, minimum(aGelu, MLXArray(limit, dtype: aGelu.dtype)))
  aLinear = MLX.where(isInf(aLinear), aLinear, clip(aLinear, min: -limit, max: limit))
  let outGelu = aGelu * sigmoid(Float(1.702) * aGelu)
  return outGelu * (aLinear + Float(1.0))
}

final class NativePhi3SmallAttention: Module {
  let nHeads: Int
  let nKVHeads: Int
  let nQPerKV: Int
  let headDim: Int
  let scale: Float
  let blockSparse: Bool
  let blockSize: Int
  let numLocalBlocks: Int
  let vertStride: Int

  @ModuleInfo(key: "query_key_value") var queryKeyValue: Linear
  @ModuleInfo(key: "dense") var dense: Linear
  let rope: RoPE

  init(_ config: NativePhi3SmallConfiguration, layerIdx: Int) {
    let dim = config.hiddenSize
    self.nHeads = config.numAttentionHeads
    self.nKVHeads = config.numKeyValueHeads
    self.nQPerKV = max(1, nHeads / max(1, nKVHeads))
    self.headDim = dim / max(1, nHeads)
    self._queryKeyValue.wrappedValue = Linear(dim, (nHeads + 2 * nKVHeads) * headDim, bias: true)
    self._dense.wrappedValue = Linear(dim, dim, bias: true)
    let normFactor = config.mupUseScaling
      ? Float(headDim) / config.mupAttnMultiplier
      : sqrt(Float(headDim))
    self.scale = 1.0 / normFactor
    self.rope = RoPE(
      dimensions: headDim, traditional: false,
      base: config.ropeEmbeddingBase, scale: config.ropePositionScale)
    self.blockSparse = (layerIdx % config.denseAttentionEveryNLayers == 0)
    self.blockSize = config.blocksparseBlockSize
    self.numLocalBlocks = config.blocksparseNumLocalBlocks
    self.vertStride = config.blocksparseVertStride
    super.init()
  }

  private func blockSparseMask(qLen: Int, kvLen: Int) -> MLXArray {
    let kvBlocks = (kvLen + blockSize - 1) / blockSize
    let qBlocks = (qLen + blockSize - 1) / blockSize
    let qPos = MLXArray(Int32(kvBlocks - qBlocks) ..< Int32(kvBlocks)).reshaped([1, qBlocks, 1])
    let kPos = MLXArray(Int32(0) ..< Int32(kvBlocks)).reshaped([1, 1, kvBlocks])
    let vertMod = (
      MLXArray(Int32(0) ..< Int32(kvBlocks)).reshaped([1, kvBlocks])
        + MLXArray(Int32(1) ... Int32(nHeads)).reshaped([nHeads, 1])
    ) % Int32(vertStride)
    let vertStrided = (vertMod .== Int32(0)).expandedDimensions(axis: 1)
    let blockMask = (qPos .>= kPos) .&& (((qPos - kPos) .< Int32(numLocalBlocks)) .|| vertStrided)
    let shaped = blockMask.reshaped([nKVHeads, nQPerKV, qBlocks, kvBlocks])
    let denseMask = repeated(repeated(shaped, count: blockSize, axis: -1), count: blockSize, axis: -2)
    let qStart = denseMask.dim(-2) - qLen
    return denseMask[.ellipsis, qStart..., 0 ..< kvLen]
  }

  func callAsFunction(
    _ x: MLXArray, mask: MLXFast.ScaledDotProductAttentionMaskMode, cache: KVCache?
  ) -> MLXArray {
    let B = x.dim(0), L = x.dim(1)
    let qkv = queryKeyValue(x).reshaped([B, L, nKVHeads, nQPerKV + 2, headDim])
    var q = qkv[.ellipsis, 0 ..< nQPerKV, 0...].flattened(start: -3, end: -2).transposed(0, 2, 1, 3)
    var k = qkv[.ellipsis, nQPerKV, 0...].transposed(0, 2, 1, 3)
    var v = qkv[.ellipsis, nQPerKV + 1, 0...].transposed(0, 2, 1, 3)
    if let cache {
      q = rope(q, offset: cache.offset)
      k = rope(k, offset: cache.offset)
      (k, v) = cache.update(keys: k, values: v)
    } else {
      q = rope(q, offset: 0)
      k = rope(k, offset: 0)
    }

    let out: MLXArray
    if blockSparse {
      let qScaled = (q * scale).reshaped([B, nKVHeads, nQPerKV, L, headDim])
      let kExp = k.expandedDimensions(axis: 2)
      let vExp = v.expandedDimensions(axis: 2)
      let denseMask = blockSparseMask(qLen: L, kvLen: k.dim(-2))
      var scores = matmul(qScaled, kExp.swappedAxes(-1, -2))
      if case .array(let m) = mask {
        if m.dtype == .bool {
          scores = MLX.where(m, scores, MLXArray(-Float.infinity, dtype: scores.dtype))
        } else {
          scores = scores + m
        }
      }
      scores = scores + MLX.where(
        denseMask, MLXArray(Float(0), dtype: scores.dtype), MLXArray(-Float.infinity, dtype: scores.dtype))
      let probs = softmax(scores, axis: -1, precise: true)
      out = matmul(probs, vExp).reshaped([B, nHeads, L, headDim])
    } else {
      out = MLXFast.scaledDotProductAttention(queries: q, keys: k, values: v, scale: scale, mask: mask)
    }
    return dense(out.transposed(0, 2, 1, 3).reshaped([B, L, -1]))
  }
}

final class NativePhi3SmallMLP: Module {
  let limit: Float
  @ModuleInfo(key: "up_proj") var upProj: Linear
  @ModuleInfo(key: "down_proj") var downProj: Linear

  init(_ config: NativePhi3SmallConfiguration) {
    self.limit = config.gegeluLimit
    self._upProj.wrappedValue = Linear(config.hiddenSize, 2 * config.ffIntermediateSize, bias: true)
    self._downProj.wrappedValue = Linear(config.ffIntermediateSize, config.hiddenSize, bias: true)
    super.init()
  }

  func callAsFunction(_ x: MLXArray) -> MLXArray {
    downProj(phi3SmallGegelu(upProj(x), limit: limit))
  }
}

final class NativePhi3SmallBlock: Module {
  @ModuleInfo(key: "self_attn") var selfAttn: NativePhi3SmallAttention
  @ModuleInfo(key: "mlp") var mlp: NativePhi3SmallMLP
  @ModuleInfo(key: "input_layernorm") var inputLayerNorm: LayerNorm
  @ModuleInfo(key: "post_attention_layernorm") var postAttentionLayerNorm: LayerNorm

  init(_ config: NativePhi3SmallConfiguration, layerIdx: Int) {
    self._selfAttn.wrappedValue = NativePhi3SmallAttention(config, layerIdx: layerIdx)
    self._mlp.wrappedValue = NativePhi3SmallMLP(config)
    self._inputLayerNorm.wrappedValue = LayerNorm(dimensions: config.hiddenSize, eps: config.layerNormEpsilon)
    self._postAttentionLayerNorm.wrappedValue = LayerNorm(dimensions: config.hiddenSize, eps: config.layerNormEpsilon)
    super.init()
  }

  func callAsFunction(
    _ x: MLXArray, mask: MLXFast.ScaledDotProductAttentionMaskMode, cache: KVCache?
  ) -> MLXArray {
    let h = x + selfAttn(inputLayerNorm(x), mask: mask, cache: cache)
    return h + mlp(postAttentionLayerNorm(h))
  }
}

final class NativePhi3SmallInnerModel: Module {
  let mupEmbeddingMultiplier: Float
  @ModuleInfo(key: "embed_tokens") var embedTokens: Embedding
  let layers: [NativePhi3SmallBlock]
  @ModuleInfo(key: "final_layernorm") var finalLayerNorm: LayerNorm

  init(_ config: NativePhi3SmallConfiguration) {
    self.mupEmbeddingMultiplier = config.mupEmbeddingMultiplier
    self._embedTokens.wrappedValue = Embedding(embeddingCount: config.vocabSize, dimensions: config.hiddenSize)
    self.layers = (0 ..< config.numHiddenLayers).map { NativePhi3SmallBlock(config, layerIdx: $0) }
    self._finalLayerNorm.wrappedValue = LayerNorm(dimensions: config.hiddenSize, eps: config.layerNormEpsilon)
    super.init()
  }

  func callAsFunction(_ inputs: MLXArray, cache: [KVCache]?) -> MLXArray {
    var h = embedTokens(inputs)
    if mupEmbeddingMultiplier != 0 {
      h = mupEmbeddingMultiplier * h
    }
    let mask = createAttentionMask(h: h, cache: cache?.first, returnArray: true)
    for (i, layer) in layers.enumerated() {
      let c = (cache != nil && i < cache!.count) ? cache![i] : nil
      h = layer(h, mask: mask, cache: c)
    }
    return finalLayerNorm(h)
  }
}

public final class NativePhi3SmallModel: Module, LLMModel, KVCacheDimensionProvider {
  public let config: NativePhi3SmallConfiguration
  public let vocabularySize: Int
  public let kvHeads: [Int]
  private let dummyTokenizerIds: [Int32]

  @ModuleInfo(key: "model") var model: NativePhi3SmallInnerModel

  public init(_ config: NativePhi3SmallConfiguration) {
    self.config = config
    self.vocabularySize = config.vocabSize
    self.kvHeads = Array(repeating: config.numKeyValueHeads, count: config.numHiddenLayers)
    let allDummy = [100256, 100258, 100259, 100260, 100264, 100265] + Array(100267 ..< 100352)
    self.dummyTokenizerIds = allDummy.filter { $0 < config.vocabSize }.map(Int32.init)
    self._model.wrappedValue = NativePhi3SmallInnerModel(config)
    super.init()
  }

  public func callAsFunction(_ inputs: MLXArray, cache: [KVCache]?) -> MLXArray {
    var out = model.embedTokens.asLinear(model(inputs, cache: cache))
    if config.mupWidthMultiplier != 0 {
      out = out / config.mupWidthMultiplier
    }
    if !dummyTokenizerIds.isEmpty {
      out[.ellipsis, MLXArray(dummyTokenizerIds)] = MLXArray(-Float.infinity, dtype: out.dtype)
    }
    return out
  }

  public func newCache(parameters: GenerateParameters?) -> [KVCache] {
    (0 ..< config.numHiddenLayers).map { _ in KVCacheSimple() }
  }

  public var loraLayers: [Module] { model.layers }

  public func sanitize(weights: [String: MLXArray]) -> [String: MLXArray] {
    weights.filter { !$0.key.contains("self_attn.rotary_emb.inv_freq") }
  }
}

// MARK: - 15. Phixtral (`phixtral`)

public struct NativePhixtralConfiguration: Sendable {
  public let modelType: String
  public let numVocab: Int
  public let modelDim: Int
  public let numHeads: Int
  public let numLayers: Int
  public let rotaryDim: Int
  public let numExpertsPerTok: Int
  public let numLocalExperts: Int

  public init(data: Data) throws {
    let d = try ltJSONDict(data)
    self.modelType = (d["model_type"] as? String) ?? "phixtral"
    self.numVocab = ltInt(d, "num_vocab") ?? ltInt(d, "vocab_size") ?? 51200
    self.modelDim = ltInt(d, "model_dim") ?? ltInt(d, "hidden_size") ?? 2560
    self.numHeads = ltInt(d, "num_heads") ?? ltInt(d, "num_attention_heads") ?? 32
    self.numLayers = ltInt(d, "num_layers") ?? ltInt(d, "num_hidden_layers") ?? 32
    self.rotaryDim = ltInt(d, "rotary_dim") ?? 32
    self.numExpertsPerTok = ltInt(d, "num_experts_per_tok") ?? 2
    self.numLocalExperts = ltInt(d, "num_local_experts") ?? 4
  }
}

final class NativePhixtralAttention: Module {
  let numHeads: Int
  let headDim: Int
  let scale: Float

  @ModuleInfo(key: "Wqkv") var wqkv: Linear
  @ModuleInfo(key: "out_proj") var outProj: Linear
  let rope: RoPE

  init(dims: Int, numHeads: Int, rotaryDim: Int) {
    self.numHeads = numHeads
    self.headDim = dims / max(1, numHeads)
    self.scale = pow(Float(headDim), -0.5)
    self._wqkv.wrappedValue = Linear(dims, 3 * dims, bias: true)
    self._outProj.wrappedValue = Linear(dims, dims, bias: true)
    self.rope = RoPE(dimensions: rotaryDim, traditional: false)
    super.init()
  }

  func callAsFunction(
    _ x: MLXArray, mask: MLXFast.ScaledDotProductAttentionMaskMode, cache: KVCache?
  ) -> MLXArray {
    let B = x.dim(0), L = x.dim(1)
    let parts = wqkv(x).split(parts: 3, axis: -1)
    var q = parts[0].reshaped([B, L, numHeads, headDim]).transposed(0, 2, 1, 3)
    var k = parts[1].reshaped([B, L, numHeads, headDim]).transposed(0, 2, 1, 3)
    var v = parts[2].reshaped([B, L, numHeads, headDim]).transposed(0, 2, 1, 3)
    if let cache {
      q = rope(q, offset: cache.offset)
      k = rope(k, offset: cache.offset)
      (k, v) = cache.update(keys: k, values: v)
    } else {
      q = rope(q, offset: 0)
      k = rope(k, offset: 0)
    }
    let out = MLXFast.scaledDotProductAttention(
      queries: q.asType(.float32), keys: k, values: v, scale: scale, mask: mask
    ).asType(v.dtype).transposed(0, 2, 1, 3).reshaped([B, L, -1])
    return outProj(out)
  }
}

final class NativePhixtralMOE: Module {
  let topK: Int
  @ModuleInfo(key: "switch_mlp") var switchMLP: NativeSwitchMLP
  @ModuleInfo(key: "gate") var gate: Linear

  init(_ config: NativePhixtralConfiguration, dim: Int, hiddenDim: Int) {
    self.topK = config.numExpertsPerTok
    self._switchMLP.wrappedValue = NativeSwitchMLP(
      inputDims: dim, hiddenDims: hiddenDim, numExperts: config.numLocalExperts, bias: true)
    self._gate.wrappedValue = Linear(config.modelDim, config.numLocalExperts, bias: false)
    super.init()
  }

  func callAsFunction(_ x: MLXArray) -> MLXArray {
    let gates = gate(x)
    let inds = stopGradient(argPartition(-gates, kth: topK - 1, axis: -1)[.ellipsis, 0 ..< topK])
    let scores = softmax(takeAlong(gates, inds, axis: -1), axis: -1, precise: true)
    let y = switchMLP(x, inds)
    return (y * scores.expandedDimensions(axis: -1)).sum(axis: -2)
  }
}

final class NativePhixtralParallelBlock: Module {
  @ModuleInfo(key: "mixer") var mixer: NativePhixtralAttention
  @ModuleInfo(key: "ln") var ln: LayerNorm
  @ModuleInfo(key: "moe") var moe: NativePhixtralMOE

  init(_ config: NativePhixtralConfiguration) {
    let dims = config.modelDim
    self._mixer.wrappedValue = NativePhixtralAttention(
      dims: dims, numHeads: config.numHeads, rotaryDim: config.rotaryDim)
    self._ln.wrappedValue = LayerNorm(dimensions: dims)
    self._moe.wrappedValue = NativePhixtralMOE(config, dim: dims, hiddenDim: dims * 4)
    super.init()
  }

  func callAsFunction(
    _ x: MLXArray, mask: MLXFast.ScaledDotProductAttentionMaskMode, cache: KVCache?
  ) -> MLXArray {
    let h = ln(x)
    return mixer(h, mask: mask, cache: cache) + moe(h) + x
  }
}

final class NativePhixtralEmbd: Module {
  @ModuleInfo(key: "wte") var wte: Embedding
  init(_ config: NativePhixtralConfiguration) {
    self._wte.wrappedValue = Embedding(embeddingCount: config.numVocab, dimensions: config.modelDim)
    super.init()
  }
  func callAsFunction(_ x: MLXArray) -> MLXArray { wte(x) }
}

final class NativePhixtralDecoder: Module {
  @ModuleInfo(key: "embd") var embd: NativePhixtralEmbd
  @ModuleInfo(key: "h") var h: [NativePhixtralParallelBlock]

  init(_ config: NativePhixtralConfiguration) {
    self._embd.wrappedValue = NativePhixtralEmbd(config)
    self._h.wrappedValue = (0 ..< config.numLayers).map { _ in NativePhixtralParallelBlock(config) }
    super.init()
  }

  func callAsFunction(_ inputs: MLXArray, cache: [KVCache]?) -> MLXArray {
    var x = embd(inputs)
    let mask = createAttentionMask(h: x, cache: cache?.first)
    for (i, layer) in h.enumerated() {
      let c = (cache != nil && i < cache!.count) ? cache![i] : nil
      x = layer(x, mask: mask, cache: c)
    }
    return x
  }
}

final class NativePhixtralOutputHead: Module {
  @ModuleInfo(key: "ln") var ln: LayerNorm
  @ModuleInfo(key: "linear") var linear: Linear

  init(_ config: NativePhixtralConfiguration) {
    self._ln.wrappedValue = LayerNorm(dimensions: config.modelDim)
    self._linear.wrappedValue = Linear(config.modelDim, config.numVocab, bias: true)
    super.init()
  }

  func callAsFunction(_ x: MLXArray) -> MLXArray { linear(ln(x)) }
}

public final class NativePhixtralModel: Module, LLMModel, KVCacheDimensionProvider {
  public let config: NativePhixtralConfiguration
  public let vocabularySize: Int
  public let kvHeads: [Int]

  @ModuleInfo(key: "transformer") var transformer: NativePhixtralDecoder
  @ModuleInfo(key: "lm_head") var lmHead: NativePhixtralOutputHead

  public init(_ config: NativePhixtralConfiguration) {
    self.config = config
    self.vocabularySize = config.numVocab
    self.kvHeads = Array(repeating: config.numHeads, count: config.numLayers)
    self._transformer.wrappedValue = NativePhixtralDecoder(config)
    self._lmHead.wrappedValue = NativePhixtralOutputHead(config)
    super.init()
  }

  public func callAsFunction(_ inputs: MLXArray, cache: [KVCache]?) -> MLXArray {
    lmHead(transformer(inputs, cache: cache))
  }

  public func newCache(parameters: GenerateParameters?) -> [KVCache] {
    (0 ..< config.numLayers).map { _ in KVCacheSimple() }
  }

  public var loraLayers: [Module] { transformer.h }

  public func sanitize(weights: [String: MLXArray]) -> [String: MLXArray] {
    var w = weights
    guard w["transformer.h.0.moe.mlp.0.fc1.weight"] != nil else { return w }
    for l in 0 ..< config.numLayers {
      let prefix = "transformer.h.\(l)"
      for proj in ["fc1", "fc2"] {
        for suffix in ["weight", "scales", "biases", "bias"] {
          if w["\(prefix).moe.mlp.0.\(proj).\(suffix)"] != nil {
            var stacked: [MLXArray] = []
            for e in 0 ..< config.numLocalExperts {
              if let t = w.removeValue(forKey: "\(prefix).moe.mlp.\(e).\(proj).\(suffix)") {
                stacked.append(t)
              }
            }
            if stacked.count == config.numLocalExperts {
              w["\(prefix).moe.switch_mlp.\(proj).\(suffix)"] = MLX.stacked(stacked, axis: 0)
            }
          }
        }
      }
    }
    return w
  }
}

// MARK: - 16. Talkie (`talkie`)

public struct NativeTalkieConfiguration: Sendable {
  public let modelType: String
  public let hiddenSize: Int
  public let numHiddenLayers: Int
  public let numAttentionHeads: Int
  public let headDim: Int
  public let intermediateSize: Int
  public let vocabSize: Int
  public let ropeTheta: Float
  public let maxPositionEmbeddings: Int
  public let rmsNormEps: Float

  public init(data: Data) throws {
    let d = try ltJSONDict(data)
    self.modelType = (d["model_type"] as? String) ?? "talkie"
    self.hiddenSize = ltInt(d, "hidden_size") ?? 5120
    self.numHiddenLayers = ltInt(d, "num_hidden_layers") ?? 40
    self.numAttentionHeads = ltInt(d, "num_attention_heads") ?? 40
    self.headDim = ltInt(d, "head_dim") ?? (self.hiddenSize / max(1, self.numAttentionHeads))
    self.intermediateSize = ltInt(d, "intermediate_size") ?? 13696
    self.vocabSize = ltInt(d, "vocab_size") ?? 65540
    self.ropeTheta = ltFloat(d, "rope_theta") ?? 1_000_000.0
    self.maxPositionEmbeddings = ltInt(d, "max_position_embeddings") ?? 2048
    self.rmsNormEps = ltFloat(d, "rms_norm_eps") ?? 1.1920928955078125e-07
  }
}

final class NativeTalkieHeadGain: Module {
  @ModuleInfo(key: "head_g") var headG: MLXArray
  init(nHead: Int) {
    self._headG.wrappedValue = MLXArray.ones([nHead])
    super.init()
  }
  func callAsFunction(_ x: MLXArray) -> MLXArray {
    x * headG.asType(x.dtype).reshaped([1, -1, 1, 1])
  }
}

final class NativeTalkieActGain: Module {
  @ModuleInfo(key: "a_g") var aG: MLXArray
  init(initValue: Float = 1.0) {
    self._aG.wrappedValue = MLXArray([initValue], [1])
    super.init()
  }
  func callAsFunction(_ x: MLXArray) -> MLXArray {
    x * aG.asType(x.dtype)
  }
}

final class NativeTalkieWeightGain: Module {
  @ModuleInfo(key: "w_g") var wG: MLXArray
  override init() {
    self._wG.wrappedValue = MLXArray.ones([1])
    super.init()
  }
  func callAsFunction(_ x: MLXArray) -> MLXArray {
    x * wG.asType(x.dtype)
  }
}

final class NativeTalkieAttention: Module {
  let nHeads: Int
  let headDim: Int
  let scale: Float
  let eps: Float
  private let _ropeFreqs: MLXArray

  @ModuleInfo(key: "attn_query") var attnQuery: Linear
  @ModuleInfo(key: "attn_key") var attnKey: Linear
  @ModuleInfo(key: "attn_value") var attnValue: Linear
  @ModuleInfo(key: "attn_resid") var attnResid: Linear
  @ModuleInfo(key: "head_gain") var headGain: NativeTalkieHeadGain

  init(_ config: NativeTalkieConfiguration) {
    let dim = config.hiddenSize
    self.nHeads = config.numAttentionHeads
    self.headDim = config.headDim
    self.scale = pow(Float(headDim), -0.5)
    self.eps = config.rmsNormEps
    let projDim = nHeads * headDim
    self._attnQuery.wrappedValue = Linear(dim, projDim, bias: false)
    self._attnKey.wrappedValue = Linear(dim, projDim, bias: false)
    self._attnValue.wrappedValue = Linear(dim, projDim, bias: false)
    self._attnResid.wrappedValue = Linear(projDim, dim, bias: false)
    self._headGain.wrappedValue = NativeTalkieHeadGain(nHead: nHeads)
    self._ropeFreqs = -pow(
      MLXArray(config.ropeTheta),
      MLXArray(stride(from: 0, to: headDim, by: 2)).asType(.float32) / Float(headDim))
    super.init()
  }

  func callAsFunction(
    _ x: MLXArray, mask: MLXFast.ScaledDotProductAttentionMaskMode, cache: KVCache?
  ) -> MLXArray {
    let B = x.dim(0), L = x.dim(1)
    var q = attnQuery(x).reshaped([B, L, nHeads, headDim]).transposed(0, 2, 1, 3)
    var k = attnKey(x).reshaped([B, L, nHeads, headDim]).transposed(0, 2, 1, 3)
    var v = attnValue(x).reshaped([B, L, nHeads, headDim]).transposed(0, 2, 1, 3)

    let offset = cache?.offset ?? 0
    q = MLXFast.RoPE(q, dimensions: headDim, traditional: false, base: nil, scale: 1.0, offset: offset, freqs: _ropeFreqs)
    k = MLXFast.RoPE(k, dimensions: headDim, traditional: false, base: nil, scale: 1.0, offset: offset, freqs: _ropeFreqs)

    q = headGain(ltWeightlessRMSNorm(q, eps: eps))
    k = ltWeightlessRMSNorm(k, eps: eps)

    if let cache {
      (k, v) = cache.update(keys: k, values: v)
    }
    let out = MLXFast.scaledDotProductAttention(
      queries: q, keys: k, values: v, scale: scale, mask: mask
    ).transposed(0, 2, 1, 3).reshaped([B, L, -1])
    return attnResid(out)
  }
}

final class NativeTalkieMLP: Module {
  @ModuleInfo(key: "mlp_gate") var mlpGate: Linear
  @ModuleInfo(key: "mlp_linear") var mlpLinear: Linear
  @ModuleInfo(key: "mlp_resid") var mlpResid: Linear

  init(_ config: NativeTalkieConfiguration) {
    self._mlpGate.wrappedValue = Linear(config.hiddenSize, config.intermediateSize, bias: false)
    self._mlpLinear.wrappedValue = Linear(config.hiddenSize, config.intermediateSize, bias: false)
    self._mlpResid.wrappedValue = Linear(config.intermediateSize, config.hiddenSize, bias: false)
    super.init()
  }

  func callAsFunction(_ x: MLXArray) -> MLXArray {
    mlpResid(silu(mlpGate(x)) * mlpLinear(x))
  }
}

final class NativeTalkieBlock: Module {
  let eps: Float
  @ModuleInfo(key: "attn") var attn: NativeTalkieAttention
  @ModuleInfo(key: "attn_gain") var attnGain: NativeTalkieActGain
  @ModuleInfo(key: "mlp") var mlp: NativeTalkieMLP
  @ModuleInfo(key: "mlp_gain") var mlpGain: NativeTalkieActGain
  @ModuleInfo(key: "embed_skip") var embedSkip: NativeTalkieActGain

  init(_ config: NativeTalkieConfiguration) {
    let gainInit = pow(Float(2 * config.numHiddenLayers), -0.5)
    self.eps = config.rmsNormEps
    self._attn.wrappedValue = NativeTalkieAttention(config)
    self._attnGain.wrappedValue = NativeTalkieActGain(initValue: gainInit)
    self._mlp.wrappedValue = NativeTalkieMLP(config)
    self._mlpGain.wrappedValue = NativeTalkieActGain(initValue: gainInit)
    self._embedSkip.wrappedValue = NativeTalkieActGain(initValue: 0.0)
    super.init()
  }

  func callAsFunction(
    eX: MLXArray, _ x: MLXArray, mask: MLXFast.ScaledDotProductAttentionMaskMode, cache: KVCache?
  ) -> MLXArray {
    var h = x + attnGain(attn(ltWeightlessRMSNorm(x, eps: eps), mask: mask, cache: cache))
    h = h + mlpGain(mlp(ltWeightlessRMSNorm(h, eps: eps)))
    return h + embedSkip(eX)
  }
}

final class NativeTalkieInnerModel: Module {
  let eps: Float
  @ModuleInfo(key: "embed") var embed: Embedding
  @ModuleInfo(key: "blocks") var blocks: [NativeTalkieBlock]

  init(_ config: NativeTalkieConfiguration) {
    self.eps = config.rmsNormEps
    self._embed.wrappedValue = Embedding(embeddingCount: config.vocabSize, dimensions: config.hiddenSize)
    self._blocks.wrappedValue = (0 ..< config.numHiddenLayers).map { _ in NativeTalkieBlock(config) }
    super.init()
  }

  func callAsFunction(_ inputs: MLXArray, cache: [KVCache]?) -> MLXArray {
    var h = ltWeightlessRMSNorm(embed(inputs), eps: eps)
    let eX = h
    let mask = createAttentionMask(h: h, cache: cache?.first)
    for (i, block) in blocks.enumerated() {
      let c = (cache != nil && i < cache!.count) ? cache![i] : nil
      h = block(eX: eX, h, mask: mask, cache: c)
    }
    return ltWeightlessRMSNorm(h, eps: eps)
  }
}

public final class NativeTalkieModel: Module, LLMModel, KVCacheDimensionProvider {
  public let config: NativeTalkieConfiguration
  public let vocabularySize: Int
  public let kvHeads: [Int]

  @ModuleInfo(key: "model") var model: NativeTalkieInnerModel
  @ModuleInfo(key: "lm_head") var lmHead: MLXArray
  @ModuleInfo(key: "lm_head_gain") var lmHeadGain: NativeTalkieWeightGain

  public init(_ config: NativeTalkieConfiguration) {
    self.config = config
    self.vocabularySize = config.vocabSize
    self.kvHeads = Array(repeating: config.numAttentionHeads, count: config.numHiddenLayers)
    self._model.wrappedValue = NativeTalkieInnerModel(config)
    self._lmHead.wrappedValue = MLXArray.zeros([config.vocabSize, config.hiddenSize])
    self._lmHeadGain.wrappedValue = NativeTalkieWeightGain()
    super.init()
  }

  public func callAsFunction(_ inputs: MLXArray, cache: [KVCache]?) -> MLXArray {
    let out = model(inputs, cache: cache)
    return lmHeadGain(matmul(out, lmHead.transposed()))
  }

  public func newCache(parameters: GenerateParameters?) -> [KVCache] {
    (0 ..< config.numHiddenLayers).map { _ in KVCacheSimple() }
  }

  public var loraLayers: [Module] { model.blocks }

  public func sanitize(weights: [String: MLXArray]) -> [String: MLXArray] {
    weights.filter { !$0.key.contains("rotary") && !$0.key.hasSuffix("cos") && !$0.key.hasSuffix("sin") }
  }
}

// MARK: - 17. HRM-Text (`hrm_text`)

public struct NativeHrmTextConfiguration: Sendable {
  public let modelType: String
  public let vocabSize: Int
  public let hiddenSize: Int
  public let intermediateSize: Int
  public let numLayersPerStack: Int
  public let totalVirtualLayers: Int
  public let numAttentionHeads: Int
  public let numKeyValueHeads: Int
  public let headDim: Int
  public let maxPositionEmbeddings: Int
  public let rmsNormEps: Float
  public let tieWordEmbeddings: Bool
  public let ropeTheta: Float
  public let attentionBias: Bool
  public let mlpBias: Bool
  public let hCycles: Int
  public let lCycles: Int
  public let embeddingScale: Float

  public init(data: Data) throws {
    let d = try ltJSONDict(data)
    self.modelType = (d["model_type"] as? String) ?? "hrm_text"
    self.vocabSize = ltInt(d, "vocab_size") ?? 151808
    self.hiddenSize = ltInt(d, "hidden_size") ?? 1536
    self.intermediateSize = ltInt(d, "intermediate_size") ?? 4096
    self.numAttentionHeads = ltInt(d, "num_attention_heads") ?? 12
    self.numKeyValueHeads = ltInt(d, "num_key_value_heads") ?? self.numAttentionHeads
    self.headDim = ltInt(d, "head_dim") ?? (self.hiddenSize / max(1, self.numAttentionHeads))
    self.maxPositionEmbeddings = ltInt(d, "max_position_embeddings") ?? 2048
    self.rmsNormEps = ltFloat(d, "rms_norm_eps") ?? 1e-6
    self.tieWordEmbeddings = ltBool(d, "tie_word_embeddings") ?? false
    let rp = d["rope_parameters"] as? [String: Any]
    self.ropeTheta = (rp.flatMap { ltFloat($0, "rope_theta") ?? ltFloat($0, "theta") })
      ?? ltFloat(d, "rope_theta") ?? 10000.0
    self.attentionBias = ltBool(d, "attention_bias") ?? false
    self.mlpBias = ltBool(d, "mlp_bias") ?? false
    self.hCycles = max(1, ltInt(d, "H_cycles") ?? 2)
    self.lCycles = max(1, ltInt(d, "L_cycles") ?? 3)
    let initRange = ltFloat(d, "initializer_range") ?? 0.02
    self.embeddingScale = ltFloat(d, "embedding_scale") ?? (1.0 / max(1e-6, initRange))

    if let perStack = ltInt(d, "num_layers_per_stack") {
      self.numLayersPerStack = perStack
      self.totalVirtualLayers = ltInt(d, "num_hidden_layers") ?? (perStack * hCycles * (lCycles + 1))
    } else {
      let perStack = ltInt(d, "num_hidden_layers") ?? 16
      self.numLayersPerStack = perStack
      self.totalVirtualLayers = perStack * hCycles * (lCycles + 1)
    }
  }
}

private func hrmTextRMSNorm(_ x: MLXArray, eps: Float) -> MLXArray {
  let f32 = x.asType(.float32)
  let out = f32 * rsqrt(mean(f32 * f32, axis: -1, keepDims: true) + eps)
  return out.asType(x.dtype)
}

final class NativeHrmTextAttention: Module {
  let nHeads: Int
  let nKVHeads: Int
  let headDim: Int
  let scale: Float

  @ModuleInfo(key: "q_proj") var qProj: Linear
  @ModuleInfo(key: "k_proj") var kProj: Linear
  @ModuleInfo(key: "v_proj") var vProj: Linear
  @ModuleInfo(key: "o_proj") var oProj: Linear
  @ModuleInfo(key: "gate_proj") var gateProj: Linear
  let rope: RoPE

  init(_ config: NativeHrmTextConfiguration) {
    self.nHeads = config.numAttentionHeads
    self.nKVHeads = config.numKeyValueHeads
    self.headDim = config.headDim
    self.scale = pow(Float(headDim), -0.5)
    let dim = config.hiddenSize
    self._qProj.wrappedValue = Linear(dim, nHeads * headDim, bias: config.attentionBias)
    self._kProj.wrappedValue = Linear(dim, nKVHeads * headDim, bias: config.attentionBias)
    self._vProj.wrappedValue = Linear(dim, nKVHeads * headDim, bias: config.attentionBias)
    self._oProj.wrappedValue = Linear(nHeads * headDim, dim, bias: config.attentionBias)
    self._gateProj.wrappedValue = Linear(dim, nHeads * headDim, bias: config.attentionBias)
    self.rope = RoPE(dimensions: headDim, traditional: false, base: config.ropeTheta)
    super.init()
  }

  func callAsFunction(
    _ x: MLXArray, mask: MLXFast.ScaledDotProductAttentionMaskMode, cache: KVCache?
  ) -> MLXArray {
    let B = x.dim(0), L = x.dim(1)
    var q = qProj(x).reshaped([B, L, nHeads, headDim]).transposed(0, 2, 1, 3)
    var k = kProj(x).reshaped([B, L, nKVHeads, headDim]).transposed(0, 2, 1, 3)
    var v = vProj(x).reshaped([B, L, nKVHeads, headDim]).transposed(0, 2, 1, 3)
    let gate = gateProj(x).reshaped([B, L, nHeads, headDim])

    let offset = cache?.offset ?? 0
    q = rope(q, offset: offset)
    k = rope(k, offset: offset)
    if let cache {
      (k, v) = cache.update(keys: k, values: v)
    }
    var out = MLXFast.scaledDotProductAttention(
      queries: q, keys: k, values: v, scale: scale, mask: mask
    ).transposed(0, 2, 1, 3) * sigmoid(gate)
    out = out.reshaped([B, L, -1])
    return oProj(out)
  }
}

final class NativeHrmTextDecoderLayer: Module {
  let eps: Float
  @ModuleInfo(key: "self_attn") var selfAttn: NativeHrmTextAttention
  @ModuleInfo(key: "mlp") var mlp: NativeLTSwiGLUMLP

  init(_ config: NativeHrmTextConfiguration) {
    self.eps = config.rmsNormEps
    self._selfAttn.wrappedValue = NativeHrmTextAttention(config)
    self._mlp.wrappedValue = NativeLTSwiGLUMLP(
      hiddenSize: config.hiddenSize, intermediateSize: config.intermediateSize, bias: config.mlpBias)
    super.init()
  }

  func callAsFunction(
    _ x: MLXArray, mask: MLXFast.ScaledDotProductAttentionMaskMode, cache: KVCache?
  ) -> MLXArray {
    let h = x + selfAttn(hrmTextRMSNorm(x, eps: eps), mask: mask, cache: cache)
    return h + mlp(hrmTextRMSNorm(h, eps: eps))
  }
}

final class NativeHrmTextStack: Module {
  let eps: Float
  let layers: [NativeHrmTextDecoderLayer]

  init(_ config: NativeHrmTextConfiguration) {
    self.eps = config.rmsNormEps
    self.layers = (0 ..< config.numLayersPerStack).map { _ in NativeHrmTextDecoderLayer(config) }
    super.init()
  }

  func callAsFunction(
    _ x: MLXArray, mask: MLXFast.ScaledDotProductAttentionMaskMode, cacheSlice: [KVCache?]
  ) -> MLXArray {
    var h = x
    for (i, layer) in layers.enumerated() {
      let c = i < cacheSlice.count ? cacheSlice[i] : nil
      h = layer(h, mask: mask, cache: c)
    }
    return hrmTextRMSNorm(h, eps: eps)
  }
}

final class NativeHrmTextInnerModel: Module {
  let config: NativeHrmTextConfiguration
  @ModuleInfo(key: "embed_tokens") var embedTokens: Embedding
  @ModuleInfo(key: "L_module") var lModule: NativeHrmTextStack
  @ModuleInfo(key: "H_module") var hModule: NativeHrmTextStack
  @ModuleInfo(key: "z_L_init") var zLInit: MLXArray

  init(_ config: NativeHrmTextConfiguration) {
    self.config = config
    self._embedTokens.wrappedValue = Embedding(embeddingCount: config.vocabSize, dimensions: config.hiddenSize)
    self._lModule.wrappedValue = NativeHrmTextStack(config)
    self._hModule.wrappedValue = NativeHrmTextStack(config)
    self._zLInit.wrappedValue = MLXArray.zeros([config.hiddenSize])
    super.init()
  }

  func callAsFunction(_ inputs: MLXArray, cache: [KVCache]?) -> MLXArray {
    var hHigh = embedTokens(inputs) * config.embeddingScale
    var hLow = broadcast(zLInit.asType(hHigh.dtype), to: hHigh.shape)
    let firstCache = cache?.first
    let mask = createAttentionMask(h: hHigh, cache: firstCache)
    let n = config.numLayersPerStack
    func slice(_ start: Int) -> [KVCache?] {
      guard let cache else { return Array(repeating: nil, count: n) }
      return (0 ..< n).map { (start + $0) < cache.count ? cache[start + $0] : nil }
    }
    for hIdx in 0 ..< config.hCycles {
      for lIdx in 0 ..< config.lCycles {
        let off = (hIdx * (config.lCycles + 1) + lIdx) * n
        hLow = lModule(hLow + hHigh, mask: mask, cacheSlice: slice(off))
      }
      let off = (hIdx * (config.lCycles + 1) + config.lCycles) * n
      hHigh = hModule(hHigh + hLow, mask: mask, cacheSlice: slice(off))
    }
    return hHigh
  }
}

public final class NativeHrmTextModel: Module, LLMModel, KVCacheDimensionProvider {
  public let config: NativeHrmTextConfiguration
  public let vocabularySize: Int
  public let kvHeads: [Int]

  @ModuleInfo(key: "model") var model: NativeHrmTextInnerModel
  @ModuleInfo(key: "lm_head") var lmHead: Linear?

  public init(_ config: NativeHrmTextConfiguration) {
    self.config = config
    self.vocabularySize = config.vocabSize
    self.kvHeads = Array(repeating: config.numKeyValueHeads, count: config.totalVirtualLayers)
    self._model.wrappedValue = NativeHrmTextInnerModel(config)
    self._lmHead.wrappedValue = config.tieWordEmbeddings ? nil : Linear(config.hiddenSize, config.vocabSize, bias: false)
    super.init()
  }

  public func callAsFunction(_ inputs: MLXArray, cache: [KVCache]?) -> MLXArray {
    let out = model(inputs, cache: cache)
    if let lmHead { return lmHead(out) }
    return model.embedTokens.asLinear(out)
  }

  public func newCache(parameters: GenerateParameters?) -> [KVCache] {
    (0 ..< config.totalVirtualLayers).map { _ in KVCacheSimple() }
  }

  public var loraLayers: [Module] { model.lModule.layers + model.hModule.layers }

  public func sanitize(weights: [String: MLXArray]) -> [String: MLXArray] {
    var sanitized: [String: MLXArray] = [:]
    let qSize = config.numAttentionHeads * config.headDim
    let kvSize = config.numKeyValueHeads * config.headDim
    for (rawKey, v) in weights {
      var k = rawKey
      if k.hasPrefix("language_model.") { k = String(k.dropFirst("language_model.".count)) }
      k = k.replacingOccurrences(of: ".attn.", with: ".self_attn.")
      if k.hasSuffix(".self_attn.gqkv_proj.weight") || k.hasSuffix(".self_attn.gqkv_proj.bias") {
        let isBias = k.hasSuffix(".bias")
        let suffix = isBias ? "bias" : "weight"
        let prefix = String(k.dropLast("gqkv_proj.\(suffix)".count))
        let parts = split(v, indices: [qSize, 2 * qSize, 2 * qSize + kvSize], axis: 0)
        sanitized["\(prefix)gate_proj.\(suffix)"] = parts[0]
        sanitized["\(prefix)q_proj.\(suffix)"] = parts[1]
        sanitized["\(prefix)k_proj.\(suffix)"] = parts[2]
        sanitized["\(prefix)v_proj.\(suffix)"] = parts[3]
      } else if k.hasSuffix(".mlp.gate_up_proj.weight") || k.hasSuffix(".mlp.gate_up_proj.bias") {
        let suffix = k.hasSuffix(".bias") ? "bias" : "weight"
        let prefix = String(k.dropLast("gate_up_proj.\(suffix)".count))
        let parts = v.split(parts: 2, axis: 0)
        sanitized["\(prefix)gate_proj.\(suffix)"] = parts[0]
        sanitized["\(prefix)up_proj.\(suffix)"] = parts[1]
      } else {
        sanitized[k] = v
      }
    }
    return sanitized
  }
}

// MARK: - 18. Xing 4.0 (`xing4_0`)

public struct NativeXing40Configuration: Sendable {
  public let base: NativeMistralLarge3Configuration
  public let hcMult: Int
  public let hcSinkhornIters: Int
  public let hcEps: Float
  public let mhcHResClampMin: Float
  public let mhcHResClampMax: Float

  public init(data: Data) throws {
    self.base = try NativeMistralLarge3Configuration(data: data)
    let d = try ltJSONDict(data)
    self.hcMult = max(1, ltInt(d, "hc_mult") ?? 4)
    self.hcSinkhornIters = max(1, ltInt(d, "hc_sinkhorn_iters") ?? 20)
    self.hcEps = ltFloat(d, "hc_eps") ?? 1e-6
    self.mhcHResClampMin = ltFloat(d, "mhc_h_res_clamp_min") ?? -30.0
    self.mhcHResClampMax = ltFloat(d, "mhc_h_res_clamp_max") ?? 30.0
  }
}

final class NativeXing40HyperConnection: Module {
  let hcMult: Int
  let sinkhornIters: Int
  let hcEps: Float
  let rmsNormEps: Float
  let clampMin: Float
  let clampMax: Float

  @ModuleInfo(key: "hc_fn") var hcFn: MLXArray
  @ModuleInfo(key: "hc_base") var hcBase: MLXArray
  @ModuleInfo(key: "hc_scale") var hcScale: MLXArray

  init(_ config: NativeXing40Configuration) {
    let hc = config.hcMult
    self.hcMult = hc
    self.sinkhornIters = config.hcSinkhornIters
    self.hcEps = config.hcEps
    self.rmsNormEps = config.base.rmsNormEps
    self.clampMin = config.mhcHResClampMin
    self.clampMax = config.mhcHResClampMax
    self._hcFn.wrappedValue = MLXArray.zeros([(2 + hc) * hc, hc * config.base.hiddenSize])
    self._hcBase.wrappedValue = MLXArray.zeros([(2 + hc) * hc])
    self._hcScale.wrappedValue = MLXArray.ones([3])
    super.init()
  }

  func callAsFunction(_ x: MLXArray) -> (MLXArray, MLXArray, MLXArray) {
    let B = x.dim(0), L = x.dim(1), hc = hcMult
    var flat = x.reshaped([B, L, -1]).asType(.float32)
    flat = flat * rsqrt(mean(flat * flat, axis: -1, keepDims: true) + rmsNormEps)
    let mix = matmul(flat.asType(x.dtype), hcFn.asType(x.dtype).transposed()).asType(.float32)

    let preRaw = mix[.ellipsis, 0 ..< hc]
    let postRaw = mix[.ellipsis, hc ..< (2 * hc)]
    let combRaw = mix[.ellipsis, (2 * hc)...]

    let preB = hcBase[0 ..< hc]
    let postB = hcBase[hc ..< (2 * hc)]
    let combB = hcBase[(2 * hc)...].reshaped([hc, hc])

    let pre = sigmoid(preRaw * hcScale[0] + preB)
    let post = Float(2.0) * sigmoid(postRaw * hcScale[1] + postB)
    var comb = combRaw.reshaped([B, L, hc, hc]) * hcScale[2] + combB
    comb = clip(comb, min: clampMin, max: clampMax)
    comb = exp(comb - comb.max(axis: -1, keepDims: true))
    for _ in 0 ..< sinkhornIters {
      comb = comb / (comb.sum(axis: -1, keepDims: true) + hcEps)
      comb = comb / (comb.sum(axis: -2, keepDims: true) + hcEps)
    }
    let collapsed = (pre.expandedDimensions(axis: -1).asType(x.dtype) * x).sum(axis: 2)
    return (post.asType(x.dtype), comb.asType(x.dtype), collapsed)
  }
}

final class NativeXing40DecoderLayer: Module {
  @ModuleInfo(key: "self_attn") var selfAttn: NativeMistralLarge3Attention
  @ModuleInfo(key: "mlp") var mlp: Module
  @ModuleInfo(key: "input_layernorm") var inputLayerNorm: RMSNorm
  @ModuleInfo(key: "post_attention_layernorm") var postAttentionLayerNorm: RMSNorm
  @ModuleInfo(key: "attn_hc") var attnHC: NativeXing40HyperConnection
  @ModuleInfo(key: "ffn_hc") var ffnHC: NativeXing40HyperConnection

  init(_ config: NativeXing40Configuration, layerIdx: Int) {
    let base = config.base
    self._selfAttn.wrappedValue = NativeMistralLarge3Attention(base)
    if let routed = base.nRoutedExperts, routed > 0,
      layerIdx >= base.firstKDenseReplace,
      layerIdx % max(1, base.moeLayerFreq) == 0
    {
      self._mlp.wrappedValue = NativeMistralLarge3MoE(base)
    } else {
      self._mlp.wrappedValue = NativeMistral4MLP(
        hiddenSize: base.hiddenSize, intermediateSize: base.intermediateSize)
    }
    self._inputLayerNorm.wrappedValue = RMSNorm(dimensions: base.hiddenSize, eps: base.rmsNormEps)
    self._postAttentionLayerNorm.wrappedValue = RMSNorm(dimensions: base.hiddenSize, eps: base.rmsNormEps)
    self._attnHC.wrappedValue = NativeXing40HyperConnection(config)
    self._ffnHC.wrappedValue = NativeXing40HyperConnection(config)
    super.init()
  }

  func callAsFunction(_ x: MLXArray, mask: MLXArray?, cache: KVCache?) -> MLXArray {
    let (postA, combA, collapsedA) = attnHC(x)
    let attnOut = selfAttn(inputLayerNorm(collapsedA), mask: mask, cache: cache)
    let mid = postA.expandedDimensions(axis: -1) * attnOut.expandedDimensions(axis: 2) + matmul(combA, x)
    let (postF, combF, collapsedF) = ffnHC(mid)
    let normed = postAttentionLayerNorm(collapsedF)
    let mlpOut = (mlp as? NativeMistralLarge3MoE)?(normed) ?? (mlp as! NativeMistral4MLP)(normed)
    return postF.expandedDimensions(axis: -1) * mlpOut.expandedDimensions(axis: 2) + matmul(combF, mid)
  }
}

final class NativeXing40InnerModel: Module {
  let hcMult: Int
  @ModuleInfo(key: "embed_tokens") var embedTokens: Embedding
  let layers: [NativeXing40DecoderLayer]
  let norm: RMSNorm

  init(_ config: NativeXing40Configuration) {
    self.hcMult = config.hcMult
    self._embedTokens.wrappedValue = Embedding(
      embeddingCount: config.base.vocabSize, dimensions: config.base.hiddenSize)
    self.layers = (0 ..< config.base.numHiddenLayers).map { NativeXing40DecoderLayer(config, layerIdx: $0) }
    self.norm = RMSNorm(dimensions: config.base.hiddenSize, eps: config.base.rmsNormEps)
    super.init()
  }

  func callAsFunction(_ inputs: MLXArray, cache: [KVCache]?) -> MLXArray {
    var h = embedTokens(inputs)
    let maskMode = createAttentionMask(h: h, cache: cache?.first, returnArray: true)
    let boolMask: MLXArray? = {
      if case .array(let arr) = maskMode { return arr }
      return nil
    }()
    h = repeated(h.expandedDimensions(axis: 2), count: hcMult, axis: 2)
    for (i, layer) in layers.enumerated() {
      let c = (cache != nil && i < cache!.count) ? cache![i] : nil
      h = layer(h, mask: boolMask, cache: c)
    }
    return norm(h.mean(axis: 2))
  }
}

public final class NativeXing40Model: Module, LLMModel, KVCacheDimensionProvider {
  public let config: NativeXing40Configuration
  public let vocabularySize: Int
  public let kvHeads: [Int]

  @ModuleInfo(key: "model") var model: NativeXing40InnerModel
  @ModuleInfo(key: "lm_head") var lmHead: Linear

  public init(_ config: NativeXing40Configuration) {
    self.config = config
    self.vocabularySize = config.base.vocabSize
    self.kvHeads = Array(repeating: 1, count: config.base.numHiddenLayers)
    self._model.wrappedValue = NativeXing40InnerModel(config)
    self._lmHead.wrappedValue = Linear(config.base.hiddenSize, config.base.vocabSize, bias: false)
    super.init()
  }

  public func callAsFunction(_ inputs: MLXArray, cache: [KVCache]?) -> MLXArray {
    lmHead(model(inputs, cache: cache))
  }

  public func newCache(parameters: GenerateParameters?) -> [KVCache] {
    (0 ..< config.base.numHiddenLayers).map { _ in KVCacheSimple() }
  }

  public var loraLayers: [Module] { model.layers }

  public func sanitize(weights: [String: MLXArray]) -> [String: MLXArray] {
    let helper = NativeMistralLarge3Model(config.base)
    return helper.sanitize(weights: weights)
  }
}

// MARK: - Registration (all 19 non-Raon long-tail identifiers)

enum NativeLongTailLLMArchitectureRegistration {
  static func register() async {
    await LLMTypeRegistry.shared.registerModelType("internlm3") { data in
      NativeStandardGQAModel(try NativeStandardGQAConfiguration(data: data, defaultModelType: "internlm3"))
    }
    await LLMTypeRegistry.shared.registerModelType("telechat3") { data in
      NativeStandardGQAModel(try NativeStandardGQAConfiguration(data: data, defaultModelType: "telechat3"))
    }
    await LLMTypeRegistry.shared.registerModelType("minicpm3") { data in
      NativeMiniCPM3Model(try NativeMiniCPM3Configuration(data: data))
    }
    await LLMTypeRegistry.shared.registerModelType("youtu_llm") { data in
      NativeYoutuLLMModel(try NativeYoutuLLMConfiguration(data: data))
    }
    await LLMTypeRegistry.shared.registerModelType("mellum") { data in
      NativeMellumModel(try NativeMellumConfiguration(data: data))
    }
    await LLMTypeRegistry.shared.registerModelType("exaone") { data in
      NativeExaoneModel(try NativeExaoneConfiguration(data: data))
    }
    await LLMTypeRegistry.shared.registerModelType("olmo") { data in
      let cfg = try NativeOlmoConfiguration(data: data)
      return cfg.isLegacyAI2 ? NativeOlmoLegacyModel(cfg) : NativeOlmoHFModel(cfg)
    }
    await LLMTypeRegistry.shared.registerModelType("nemotron") { data in
      NativeNemotronModel(try NativeNemotronConfiguration(data: data))
    }
    await LLMTypeRegistry.shared.registerModelType("k2_horizon") { data in
      NativeK2HorizonModel(try NativeK2HorizonConfiguration(data: data))
    }
    await LLMTypeRegistry.shared.registerModelType("klear") { data in
      NativeKlearModel(try NativeKlearConfiguration(data: data))
    }
    await LLMTypeRegistry.shared.registerModelType("afm7") { data in
      NativeAFM7Model(try NativeAFM7Configuration(data: data))
    }
    for nasType in ["nemotron_nas", "nemotron-nas"] {
      await LLMTypeRegistry.shared.registerModelType(nasType) { data in
        NativeNemotronNASModel(try NativeNemotronNASConfiguration(data: data))
      }
    }
    await LLMTypeRegistry.shared.registerModelType("dbrx") { data in
      NativeDBRXModel(try NativeDBRXConfiguration(data: data))
    }
    await LLMTypeRegistry.shared.registerModelType("phi3small") { data in
      NativePhi3SmallModel(try NativePhi3SmallConfiguration(data: data))
    }
    await LLMTypeRegistry.shared.registerModelType("phixtral") { data in
      NativePhixtralModel(try NativePhixtralConfiguration(data: data))
    }
    await LLMTypeRegistry.shared.registerModelType("talkie") { data in
      NativeTalkieModel(try NativeTalkieConfiguration(data: data))
    }
    await LLMTypeRegistry.shared.registerModelType("hrm_text") { data in
      NativeHrmTextModel(try NativeHrmTextConfiguration(data: data))
    }
    await LLMTypeRegistry.shared.registerModelType("xing4_0") { data in
      NativeXing40Model(try NativeXing40Configuration(data: data))
    }
  }
}
