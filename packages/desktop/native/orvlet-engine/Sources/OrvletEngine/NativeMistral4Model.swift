// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Native MLX Swift implementations for Row 3337 (`specs/orvlet-engine-mistral4-row3337.md`):
// - `mistral4`: Absorbed MLA + Llama-4 query scale + YaRN mscale + grouped softmax MoE
//   (grounded in `mlx_lm.models.mistral4` and `mlx_lm.models.ministral3`).
// - `mistral_large4` / `mistral_large4_text`: MLA + LeRoPE + SoftmaxScaling + KV layer sharing +
//   DSA sparse Indexer + grouped softmax MoE + final_logit_softcapping + native `params.json`
//   (grounded in `mlx_vlm.models.mistral_large4`).
// - `mistral_large3`: Absorbed MLA + unbiased sigmoid `noaux_tc` MoE (`n_group == 1` safe) +
//   native `params.json` & Mistral key sanitization (grounded in `mlx_vlm.models.mistral_large3`
//   and `mlx_vlm.models.deepseek_v3.language`).

import Foundation
import MLX
import MLXLLM
import MLXLMCommon
import MLXNN

// MARK: - Shared Absorbed MLA MultiLinear & Helpers

/// Per-head batched linear projection `[numHeads, outputDims, inputDims]` used by absorbed MLA
/// (`embed_q` and `unembed_out`), matching `mlx_lm.models.mla.MultiLinear`.
open class NativeAbsorbedMultiLinear: Module, Quantizable {
  public let inputDims: Int
  public let outputDims: Int
  public let numHeads: Int
  @ModuleInfo(key: "weight") public var weight: MLXArray

  public init(inputDims: Int, outputDims: Int, numHeads: Int) {
    self.inputDims = inputDims
    self.outputDims = outputDims
    self.numHeads = numHeads
    let scale = sqrt(1.0 / Float(max(1, inputDims)))
    self._weight.wrappedValue = MLXRandom.uniform(
      low: -scale, high: scale, [numHeads, outputDims, inputDims])
    super.init()
  }

  public init(inputDims: Int, outputDims: Int, numHeads: Int, weight: MLXArray) {
    self.inputDims = inputDims
    self.outputDims = outputDims
    self.numHeads = numHeads
    self._weight.wrappedValue = weight
    super.init()
  }

  open func callAsFunction(_ x: MLXArray, transpose: Bool = true) -> MLXArray {
    if transpose {
      return matmul(x, weight.swappedAxes(-1, -2))
    }
    return matmul(x, weight)
  }

  public func toQuantized(groupSize: Int = 64, bits: Int = 4, mode: QuantizationMode) -> Module {
    NativeQuantizedAbsorbedMultiLinear(self, groupSize: groupSize, bits: bits, mode: mode)
  }
}

/// Affine/MXFP quantized counterpart of `NativeAbsorbedMultiLinear`, matching
/// `mlx_lm.models.mla.QuantizedMultiLinear`.
public final class NativeQuantizedAbsorbedMultiLinear: NativeAbsorbedMultiLinear, Quantized {
  @ModuleInfo(key: "scales") public var scales: MLXArray
  @ModuleInfo(key: "biases") public var biases: MLXArray?
  public let groupSize: Int
  public let bits: Int
  public let mode: QuantizationMode

  public init(
    _ other: NativeAbsorbedMultiLinear,
    groupSize: Int = 64,
    bits: Int = 4,
    mode: QuantizationMode = .affine
  ) {
    self.groupSize = groupSize
    self.bits = bits
    self.mode = mode
    let (qWeight, qScales, qBiases) = MLX.quantized(
      other.weight, groupSize: groupSize, bits: bits, mode: mode)
    self._scales.wrappedValue = qScales
    self._biases.wrappedValue = qBiases
    super.init(
      inputDims: other.inputDims, outputDims: other.outputDims, numHeads: other.numHeads,
      weight: qWeight)
    self.freeze()
  }

  public override func callAsFunction(_ x: MLXArray, transpose: Bool = true) -> MLXArray {
    quantizedMM(
      x, weight, scales: scales, biases: biases,
      transpose: transpose, groupSize: groupSize, bits: bits, mode: mode)
  }
}

/// Folds YaRN's `mscale_all_dim` squared factor into an attention scale, matching
/// `mlx_lm.models.rope_utils.apply_yarn_mscale`.
private func mistralApplyYarnMscale(
  _ scale: Float, scalingConfig: [String: StringOrNumber]?
) -> Float {
  guard let scalingConfig else { return scale }
  let ropeType: String
  if case .string(let s) = (scalingConfig["type"] ?? scalingConfig["rope_type"]) {
    ropeType = s
  } else {
    ropeType = "default"
  }
  let mscaleAllDim = scalingConfig["mscale_all_dim"]?.asFloat() ?? 0
  let factor = scalingConfig["factor"]?.asFloat() ?? 1
  if ropeType == "default" || mscaleAllDim == 0 || factor <= 1 {
    return scale
  }
  let s = 0.1 * mscaleAllDim * log(factor) + 1.0
  return scale * s * s
}

/// Llama-4 / Ministral-3 / Mistral-4 log-floor attention query scaling (`_get_llama_4_attn_scale`).
private func mistral4Llama4AttnScale(
  size: Int, offset: Int, beta: Float, originalMaxPositionEmbeddings: Int
) -> MLXArray {
  let pos = (MLXArray(Int32(0) ..< Int32(size)) + Int32(offset)).asType(.float32)
  let scaling = Float(1.0) + beta * log(Float(1.0) + floor(pos / Float(max(1, originalMaxPositionEmbeddings))))
  return scaling.expandedDimensions(axis: -1)
}

/// Absorbs `kv_b_proj` (unquantized or affine-quantized) into `embed_q` (`[H, kv_lora_rank,
/// qk_nope_head_dim]`) and `unembed_out` (`[H, v_head_dim, kv_lora_rank]`).
private func absorbMLAKvBProj(
  in weights: inout [String: MLXArray],
  attnPrefix: String,
  numHeads: Int,
  qkNopeHeadDim: Int,
  vHeadDim: Int,
  kvLoraRank: Int
) {
  let weightKey = "\(attnPrefix).kv_b_proj.weight"
  guard var w = weights.removeValue(forKey: weightKey) else { return }
  let quantized = weights["\(attnPrefix).kv_b_proj.scales"] != nil
  let headDim = qkNopeHeadDim + vHeadDim
  var bits = 4
  var groupSize = 64

  if quantized {
    let scales = weights.removeValue(forKey: "\(attnPrefix).kv_b_proj.scales")!
    let biases = weights.removeValue(forKey: "\(attnPrefix).kv_b_proj.biases")
    bits = (w.dim(-1) * 32) / max(1, kvLoraRank)
    groupSize = max(1, kvLoraRank / max(1, scales.dim(-1)))
    w = MLX.dequantized(w, scales: scales, biases: biases, groupSize: groupSize, bits: bits, mode: .affine)
  }

  let reshaped = w.reshaped([numHeads, headDim, -1])
  let wk = contiguous(reshaped[0..., 0 ..< qkNopeHeadDim, 0...].swappedAxes(-1, -2))
  let wv = contiguous(reshaped[0..., qkNopeHeadDim..., 0...])

  if quantized {
    let (wkQ, wkS, wkB) = MLX.quantized(wk, groupSize: groupSize, bits: bits, mode: .affine)
    let (wvQ, wvS, wvB) = MLX.quantized(wv, groupSize: groupSize, bits: bits, mode: .affine)
    weights["\(attnPrefix).embed_q.weight"] = wkQ
    weights["\(attnPrefix).embed_q.scales"] = wkS
    if let wkB { weights["\(attnPrefix).embed_q.biases"] = wkB }
    weights["\(attnPrefix).unembed_out.weight"] = wvQ
    weights["\(attnPrefix).unembed_out.scales"] = wvS
    if let wvB { weights["\(attnPrefix).unembed_out.biases"] = wvB }
  } else {
    weights["\(attnPrefix).embed_q.weight"] = wk
    weights["\(attnPrefix).unembed_out.weight"] = wv
  }
}

/// Remaps compressed-tensors int4 `weight_packed` / `weight_shape` / `weight_scale` keys into
/// MLX affine `weight` / `scales` / `biases` keys.
private func remapPackedInt4Weights(_ weights: [String: MLXArray]) -> [String: MLXArray] {
  var result: [String: MLXArray] = [:]
  result.reserveCapacity(weights.count)
  for (k, v) in weights {
    if k.hasSuffix("weight_shape") {
      let base = String(k.dropLast("weight_shape".count))
      if let packed = weights[base + "weight_packed"], let s = weights[base + "weight_scale"] {
        result[base + "weight"] = packed.view(dtype: .uint32)
        result[base + "scales"] = s
        result[base + "biases"] = Float(-8.0) * s
      }
    } else if !k.hasSuffix("weight_scale") && !k.hasSuffix("weight_packed") {
      result[k] = v
    }
  }
  return result
}

private func parseStringOrNumberDict(_ raw: [String: Any]?) -> [String: StringOrNumber]? {
  guard let raw, !raw.isEmpty else { return nil }
  guard let data = try? JSONSerialization.data(withJSONObject: raw),
    let decoded = try? JSONDecoder().decode([String: StringOrNumber].self, from: data)
  else { return nil }
  return decoded
}

private func jsonInt(_ dict: [String: Any], _ key: String) -> Int? {
  if let i = dict[key] as? Int { return i }
  if let n = dict[key] as? NSNumber, !(dict[key] is Bool) { return n.intValue }
  return nil
}

private func jsonFloat(_ dict: [String: Any], _ key: String) -> Float? {
  if let f = dict[key] as? Float { return f }
  if let d = dict[key] as? Double { return Float(d) }
  if let n = dict[key] as? NSNumber, !(dict[key] is Bool) { return n.floatValue }
  return nil
}

private func jsonBool(_ dict: [String: Any], _ key: String) -> Bool? {
  dict[key] as? Bool
}

// MARK: - 1. Mistral 4 (`mistral4`)

public struct NativeMistral4Configuration: Codable, Sendable {
  public let modelType: String
  public let vocabSize: Int
  public let hiddenSize: Int
  public let intermediateSize: Int
  public let moeIntermediateSize: Int
  public let numHiddenLayers: Int
  public let numAttentionHeads: Int
  public let numKeyValueHeads: Int
  public let nSharedExperts: Int?
  public let nRoutedExperts: Int?
  public let routedScalingFactor: Float
  public let kvLoraRank: Int
  public let qLoraRank: Int?
  public let normTopkProb: Bool
  public let maxPositionEmbeddings: Int
  public let rmsNormEps: Float
  public let topkGroup: Int
  public let numExpertsPerTok: Int
  public let firstKDenseReplace: Int
  public let nGroup: Int
  public let qkRopeHeadDim: Int
  public let qkNopeHeadDim: Int
  public let vHeadDim: Int
  public let headDim: Int
  public let qkHeadDim: Int
  public let ropeTheta: Float
  public let tieWordEmbeddings: Bool
  public let ropeInterleave: Bool
  public let attentionBias: Bool
  public let ropeScaling: [String: StringOrNumber]?
  public let ropeParameters: [String: StringOrNumber]?

  public init(data: Data) throws {
    guard let root = try JSONSerialization.jsonObject(with: data) as? [String: Any] else {
      throw DecodingError.dataCorrupted(.init(codingPath: [], debugDescription: "Expected JSON object"))
    }
    let dict = (root["text_config"] as? [String: Any]) ?? root
    func reqInt(_ key: String) throws -> Int {
      guard let v = jsonInt(dict, key) else {
        throw DecodingError.dataCorrupted(.init(codingPath: [], debugDescription: "Missing mistral4 field: \(key)"))
      }
      return v
    }

    self.modelType = (dict["model_type"] as? String) ?? (root["model_type"] as? String) ?? "mistral4"
    self.vocabSize = try reqInt("vocab_size")
    self.hiddenSize = try reqInt("hidden_size")
    self.intermediateSize = try reqInt("intermediate_size")
    self.moeIntermediateSize = jsonInt(dict, "moe_intermediate_size") ?? self.intermediateSize
    self.numHiddenLayers = try reqInt("num_hidden_layers")
    self.numAttentionHeads = try reqInt("num_attention_heads")
    self.numKeyValueHeads = jsonInt(dict, "num_key_value_heads") ?? self.numAttentionHeads
    self.nSharedExperts = jsonInt(dict, "n_shared_experts")
    self.nRoutedExperts = jsonInt(dict, "n_routed_experts")
    self.routedScalingFactor = jsonFloat(dict, "routed_scaling_factor") ?? 1.0
    self.kvLoraRank = try reqInt("kv_lora_rank")
    self.qLoraRank = jsonInt(dict, "q_lora_rank")
    self.normTopkProb = jsonBool(dict, "norm_topk_prob") ?? true
    self.maxPositionEmbeddings = jsonInt(dict, "max_position_embeddings") ?? 131_072
    self.rmsNormEps = jsonFloat(dict, "rms_norm_eps") ?? 1e-6
    self.topkGroup = jsonInt(dict, "topk_group") ?? 1
    self.numExpertsPerTok = jsonInt(dict, "num_experts_per_tok") ?? 4
    self.firstKDenseReplace = jsonInt(dict, "first_k_dense_replace") ?? 0
    self.nGroup = jsonInt(dict, "n_group") ?? 1
    self.qkRopeHeadDim = try reqInt("qk_rope_head_dim")
    self.qkNopeHeadDim = try reqInt("qk_nope_head_dim")
    self.vHeadDim = try reqInt("v_head_dim")
    self.qkHeadDim = jsonInt(dict, "qk_head_dim") ?? (self.qkNopeHeadDim + self.qkRopeHeadDim)
    self.headDim = jsonInt(dict, "head_dim") ?? (self.qkNopeHeadDim + self.qkRopeHeadDim)
    self.tieWordEmbeddings = jsonBool(dict, "tie_word_embeddings") ?? jsonBool(root, "tie_word_embeddings") ?? false
    self.ropeInterleave = jsonBool(dict, "rope_interleave") ?? true
    self.attentionBias = jsonBool(dict, "attention_bias") ?? false

    let rawRopeParams = parseStringOrNumberDict(dict["rope_parameters"] as? [String: Any])
    let rawRopeScaling = parseStringOrNumberDict(dict["rope_scaling"] as? [String: Any])
    self.ropeParameters = rawRopeParams
    if let rawRopeParams {
      self.ropeTheta = rawRopeParams["rope_theta"]?.asFloat() ?? jsonFloat(dict, "rope_theta") ?? 10000.0
      self.ropeScaling = rawRopeParams
    } else {
      self.ropeTheta = jsonFloat(dict, "rope_theta") ?? 10000.0
      self.ropeScaling = rawRopeScaling
    }
  }
}

final class NativeMistral4MLP: Module {
  @ModuleInfo(key: "gate_proj") var gateProj: Linear
  @ModuleInfo(key: "down_proj") var downProj: Linear
  @ModuleInfo(key: "up_proj") var upProj: Linear

  init(hiddenSize: Int, intermediateSize: Int) {
    self._gateProj.wrappedValue = Linear(hiddenSize, intermediateSize, bias: false)
    self._downProj.wrappedValue = Linear(intermediateSize, hiddenSize, bias: false)
    self._upProj.wrappedValue = Linear(hiddenSize, intermediateSize, bias: false)
    super.init()
  }

  func callAsFunction(_ x: MLXArray) -> MLXArray {
    downProj(silu(gateProj(x)) * upProj(x))
  }
}

final class NativeMistral4Attention: Module {
  let config: NativeMistral4Configuration
  let numHeads: Int
  let qLoraRank: Int?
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
  @ModuleInfo(key: "embed_q") var embedQ: NativeAbsorbedMultiLinear
  @ModuleInfo(key: "unembed_out") var unembedOut: NativeAbsorbedMultiLinear
  @ModuleInfo(key: "o_proj") var oProj: Linear
  let rope: OffsetLayer

  init(_ config: NativeMistral4Configuration) {
    self.config = config
    self.numHeads = config.numAttentionHeads
    self.qLoraRank = config.qLoraRank
    self.qkRopeHeadDim = config.qkRopeHeadDim
    self.kvLoraRank = config.kvLoraRank
    self.vHeadDim = config.vHeadDim
    self.qkNopeHeadDim = config.qkNopeHeadDim
    self.qHeadDim = config.qkNopeHeadDim + config.qkRopeHeadDim
    self.scale = mistralApplyYarnMscale(
      pow(Float(self.qHeadDim), -0.5), scalingConfig: config.ropeParameters)

    if let rank = config.qLoraRank {
      self._qProj.wrappedValue = nil
      self._qAProj.wrappedValue = Linear(config.hiddenSize, rank, bias: config.attentionBias)
      self._qALayerNorm.wrappedValue = RMSNorm(dimensions: rank, eps: 1e-6)
      self._qBProj.wrappedValue = Linear(rank, numHeads * qHeadDim, bias: false)
    } else {
      self._qProj.wrappedValue = Linear(config.hiddenSize, numHeads * qHeadDim, bias: false)
      self._qAProj.wrappedValue = nil
      self._qALayerNorm.wrappedValue = nil
      self._qBProj.wrappedValue = nil
    }

    self._kvAProjWithMQA.wrappedValue = Linear(
      config.hiddenSize, kvLoraRank + qkRopeHeadDim, bias: config.attentionBias)
    self._kvALayerNorm.wrappedValue = RMSNorm(dimensions: kvLoraRank, eps: 1e-6)
    self._embedQ.wrappedValue = NativeAbsorbedMultiLinear(
      inputDims: qkNopeHeadDim, outputDims: kvLoraRank, numHeads: numHeads)
    self._unembedOut.wrappedValue = NativeAbsorbedMultiLinear(
      inputDims: kvLoraRank, outputDims: vHeadDim, numHeads: numHeads)
    self._oProj.wrappedValue = Linear(numHeads * vHeadDim, config.hiddenSize, bias: config.attentionBias)

    self.rope = initializeRope(
      dims: qkRopeHeadDim,
      base: config.ropeTheta,
      traditional: config.ropeInterleave,
      scalingConfig: config.ropeParameters,
      maxPositionEmbeddings: config.maxPositionEmbeddings)
    super.init()
  }

  func callAsFunction(
    _ x: MLXArray, attnScale: MLXArray, mask: MLXFast.ScaledDotProductAttentionMaskMode, cache: KVCache?
  ) -> MLXArray {
    let B = x.dim(0)
    let L = x.dim(1)

    var q: MLXArray
    if let qA = qAProj, let qNorm = qALayerNorm, let qB = qBProj {
      q = qB(qNorm(qA(x)))
    } else {
      q = qProj!(x)
    }
    q = q.reshaped([B, L, numHeads, qHeadDim]).transposed(0, 2, 1, 3)
    var qNope = q[.ellipsis, 0 ..< qkNopeHeadDim]
    var qRope = q[.ellipsis, qkNopeHeadDim...]

    let compressedKV = kvAProjWithMQA(x)
    let kLatentRaw = compressedKV[.ellipsis, 0 ..< kvLoraRank]
    var kRope = compressedKV[.ellipsis, kvLoraRank...]
      .reshaped([B, L, 1, qkRopeHeadDim]).transposed(0, 2, 1, 3)
    var kvLatent = kvALayerNorm(kLatentRaw).expandedDimensions(axis: 1)

    let offset = cache?.offset ?? 0
    qRope = rope(qRope, offset: offset)
    kRope = rope(kRope, offset: offset)

    qNope = qNope * attnScale
    qRope = qRope * attnScale

    if let cache {
      (kvLatent, kRope) = cache.update(keys: kvLatent, values: kRope)
    }

    var output: MLXArray
    if L == 1 {
      var peScores = matmul(qRope * scale, kRope.swappedAxes(-1, -2))
      if case .array(let maskArr) = mask {
        let minVal = MLXArray(-Float.greatestFiniteMagnitude, dtype: peScores.dtype)
        peScores = MLX.where(maskArr, peScores, minVal)
      }
      output = MLXFast.scaledDotProductAttention(
        queries: embedQ(qNope),
        keys: kvLatent,
        values: kvLatent,
        scale: scale,
        mask: .array(peScores))
      output = unembedOut(output)
    } else {
      let kNope = embedQ(kvLatent, transpose: false)
      let v = unembedOut(kvLatent)
      let kRopeBroad = broadcast(kRope, to: [B, numHeads, kRope.dim(2), qkRopeHeadDim])
      output = MLXFast.scaledDotProductAttention(
        queries: concatenated([qNope, qRope], axis: -1),
        keys: concatenated([kNope, kRopeBroad], axis: -1),
        values: v,
        scale: scale,
        mask: mask)
    }

    output = output.transposed(0, 2, 1, 3).reshaped([B, L, -1])
    return oProj(output)
  }
}

final class NativeMistral4MoE: Module {
  let config: NativeMistral4Configuration
  let topK: Int
  let nGroup: Int
  let topkGroup: Int
  let routedScalingFactor: Float
  let normTopkProb: Bool

  @ModuleInfo(key: "switch_mlp") var switchMLP: SwitchGLU
  @ModuleInfo(key: "gate") var gate: Linear
  @ModuleInfo(key: "shared_experts") var sharedExperts: NativeMistral4MLP?

  init(_ config: NativeMistral4Configuration) {
    self.config = config
    self.topK = config.numExpertsPerTok
    self.nGroup = config.nGroup
    self.topkGroup = config.topkGroup
    self.routedScalingFactor = config.routedScalingFactor
    self.normTopkProb = config.normTopkProb

    let routed = config.nRoutedExperts ?? 0
    self._switchMLP.wrappedValue = SwitchGLU(
      inputDims: config.hiddenSize, hiddenDims: config.moeIntermediateSize, numExperts: routed)
    self._gate.wrappedValue = Linear(config.hiddenSize, routed, bias: false)
    if let shared = config.nSharedExperts, shared > 0 {
      self._sharedExperts.wrappedValue = NativeMistral4MLP(
        hiddenSize: config.hiddenSize, intermediateSize: config.moeIntermediateSize * shared)
    } else {
      self._sharedExperts.wrappedValue = nil
    }
    super.init()
  }

  func callAsFunction(_ x: MLXArray) -> MLXArray {
    let scores = softmax(gate(x).asType(.float32), axis: -1)
    let scoresForChoice: MLXArray
    if nGroup > 1 {
      var grouped = scores.reshaped(Array(scores.shape.dropLast()) + [nGroup, -1])
      let top2 = sorted(grouped, axis: -1)[.ellipsis, (-2)...]
      let groupScores = top2.sum(axis: -1, keepDims: true)
      let dropK = nGroup - topkGroup
      if dropK > 0 {
        let groupIdx = argPartition(groupScores, kth: dropK - 1, axis: -2)[.ellipsis, 0 ..< dropK, 0...]
        grouped = putAlong(grouped, stopGradient(groupIdx), values: MLXArray(Float(0.0)), axis: -2)
      }
      scoresForChoice = grouped.flattened(start: -2, end: -1)
    } else {
      scoresForChoice = scores
    }

    let inds = stopGradient(argPartition(-scoresForChoice, kth: topK - 1, axis: -1)[.ellipsis, 0 ..< topK])
    var selectedScores = takeAlong(scores, inds, axis: -1)
    if normTopkProb {
      selectedScores = selectedScores / (selectedScores.sum(axis: -1, keepDims: true) + Float(1e-20))
    }
    selectedScores = selectedScores * routedScalingFactor

    var y = switchMLP(x, inds)
    y = (y * selectedScores.expandedDimensions(axis: -1)).sum(axis: -2).asType(y.dtype)
    if let sharedExperts {
      y = y + sharedExperts(x)
    }
    return y
  }
}

final class NativeMistral4DecoderLayer: Module {
  @ModuleInfo(key: "self_attn") var selfAttn: NativeMistral4Attention
  @ModuleInfo(key: "mlp") var mlp: Module
  @ModuleInfo(key: "input_layernorm") var inputLayerNorm: RMSNorm
  @ModuleInfo(key: "post_attention_layernorm") var postAttentionLayerNorm: RMSNorm

  init(_ config: NativeMistral4Configuration, layerIdx: Int) {
    self._selfAttn.wrappedValue = NativeMistral4Attention(config)
    if let routed = config.nRoutedExperts, routed > 0, layerIdx >= config.firstKDenseReplace {
      self._mlp.wrappedValue = NativeMistral4MoE(config)
    } else {
      self._mlp.wrappedValue = NativeMistral4MLP(
        hiddenSize: config.hiddenSize, intermediateSize: config.intermediateSize)
    }
    self._inputLayerNorm.wrappedValue = RMSNorm(dimensions: config.hiddenSize, eps: config.rmsNormEps)
    self._postAttentionLayerNorm.wrappedValue = RMSNorm(dimensions: config.hiddenSize, eps: config.rmsNormEps)
    super.init()
  }

  func callAsFunction(
    _ x: MLXArray, attnScale: MLXArray, mask: MLXFast.ScaledDotProductAttentionMaskMode, cache: KVCache?
  ) -> MLXArray {
    let r = selfAttn(inputLayerNorm(x), attnScale: attnScale, mask: mask, cache: cache)
    let h = x + r
    let normed = postAttentionLayerNorm(h)
    let mlpOut: MLXArray
    if let moe = mlp as? NativeMistral4MoE {
      mlpOut = moe(normed)
    } else {
      mlpOut = (mlp as! NativeMistral4MLP)(normed)
    }
    return h + mlpOut
  }
}

final class NativeMistral4InnerModel: Module {
  let config: NativeMistral4Configuration
  @ModuleInfo(key: "embed_tokens") var embedTokens: Embedding
  let layers: [NativeMistral4DecoderLayer]
  let norm: RMSNorm

  init(_ config: NativeMistral4Configuration) {
    self.config = config
    self._embedTokens.wrappedValue = Embedding(embeddingCount: config.vocabSize, dimensions: config.hiddenSize)
    self.layers = (0 ..< config.numHiddenLayers).map { NativeMistral4DecoderLayer(config, layerIdx: $0) }
    self.norm = RMSNorm(dimensions: config.hiddenSize, eps: config.rmsNormEps)
    super.init()
  }

  func callAsFunction(_ inputs: MLXArray, cache: [KVCache]?) -> MLXArray {
    var h = embedTokens(inputs)
    let firstCache = cache?.first
    let offset = firstCache?.offset ?? 0
    let mask = createAttentionMask(h: h, cache: firstCache)

    let beta = config.ropeParameters?["llama_4_scaling_beta"]?.asFloat() ?? 0.0
    let origMaxPos = config.ropeParameters?["original_max_position_embeddings"]?.asInt()
      ?? config.maxPositionEmbeddings
    let attnScale = mistral4Llama4AttnScale(
      size: h.dim(1), offset: offset, beta: beta, originalMaxPositionEmbeddings: origMaxPos
    ).asType(h.dtype)

    for (i, layer) in layers.enumerated() {
      let c = (cache != nil && i < cache!.count) ? cache![i] : nil
      h = layer(h, attnScale: attnScale, mask: mask, cache: c)
    }
    return norm(h)
  }
}

public final class NativeMistral4Model: Module, LLMModel, KVCacheDimensionProvider {
  public let config: NativeMistral4Configuration
  public let vocabularySize: Int
  public let kvHeads: [Int]

  @ModuleInfo(key: "model") var model: NativeMistral4InnerModel
  @ModuleInfo(key: "lm_head") var lmHead: Linear?

  public init(_ config: NativeMistral4Configuration) {
    self.config = config
    self.vocabularySize = config.vocabSize
    self.kvHeads = Array(repeating: 1, count: config.numHiddenLayers)
    self._model.wrappedValue = NativeMistral4InnerModel(config)
    if !config.tieWordEmbeddings {
      self._lmHead.wrappedValue = Linear(config.hiddenSize, config.vocabSize, bias: false)
    } else {
      self._lmHead.wrappedValue = nil
    }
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
    var w: [String: MLXArray] = [:]
    w.reserveCapacity(weights.count)
    for (rawKey, v) in weights {
      if rawKey.hasPrefix("vision_tower.") || rawKey.hasPrefix("vision_model.")
        || rawKey.hasPrefix("multi_modal_projector.") || rawKey.hasSuffix("activation_scale")
        || rawKey.contains("rotary_emb.inv_freq")
      {
        continue
      }
      var k = rawKey
      if k.hasPrefix("language_model.") {
        k = String(k.dropFirst("language_model.".count))
      }
      w[k] = v
    }

    w = remapPackedInt4Weights(w)

    if config.tieWordEmbeddings {
      w.removeValue(forKey: "lm_head.weight")
      w.removeValue(forKey: "lm_head.scales")
      w.removeValue(forKey: "lm_head.biases")
    }

    for l in 0 ..< config.numHiddenLayers {
      let prefix = "model.layers.\(l)"

      // Fused gate_up_proj (Mistral4NaiveMoe)
      if let gateUp = w.removeValue(forKey: "\(prefix).mlp.experts.gate_up_proj") {
        let parts = gateUp.split(parts: 2, axis: 1)
        w["\(prefix).mlp.switch_mlp.gate_proj.weight"] = parts[0]
        w["\(prefix).mlp.switch_mlp.up_proj.weight"] = parts[1]
      }
      if let down = w.removeValue(forKey: "\(prefix).mlp.experts.down_proj") {
        w["\(prefix).mlp.switch_mlp.down_proj.weight"] = down
      }

      if let routed = config.nRoutedExperts, routed > 0 {
        for proj in ["gate_proj", "down_proj", "up_proj"] {
          for suffix in ["weight", "scales", "biases"] {
            if w["\(prefix).mlp.experts.0.\(proj).\(suffix)"] != nil {
              var stacked: [MLXArray] = []
              stacked.reserveCapacity(routed)
              for e in 0 ..< routed {
                if let t = w.removeValue(forKey: "\(prefix).mlp.experts.\(e).\(proj).\(suffix)") {
                  stacked.append(t)
                }
              }
              if stacked.count == routed {
                w["\(prefix).mlp.switch_mlp.\(proj).\(suffix)"] = MLX.stacked(stacked, axis: 0)
              }
            }
          }
        }
      }

      absorbMLAKvBProj(
        in: &w,
        attnPrefix: "\(prefix).self_attn",
        numHeads: config.numAttentionHeads,
        qkNopeHeadDim: config.qkNopeHeadDim,
        vHeadDim: config.vHeadDim,
        kvLoraRank: config.kvLoraRank)
    }

    return w
  }
}

// MARK: - 2. Mistral Large 4 (`mistral_large4`, `mistral_large4_text`)

public struct NativeMistralLarge4TextConfiguration: Sendable {
  public let modelType: String
  public let hiddenSize: Int
  public let intermediateSize: Int
  public let moeIntermediateSize: Int
  public let numHiddenLayers: Int
  public let numAttentionHeads: Int
  public let numKeyValueHeads: Int
  public let rmsNormEps: Float
  public let vocabSize: Int
  public let maxPositionEmbeddings: Int
  public let kvLoraRank: Int
  public let qkRopeHeadDim: Int
  public let qkNopeHeadDim: Int
  public let vHeadDim: Int
  public let nRoutedExperts: Int
  public let nSharedExperts: Int
  public let numExpertsPerTok: Int
  public let routedScalingFactor: Float
  public let firstKDenseReplace: Int
  public let nGroup: Int
  public let topkGroup: Int
  public let indexTopk: Int
  public let indexHeadDim: Int
  public let indexNHeads: Int
  public let finalLogitSoftcapping: Float
  public let ropeTheta: Float
  public let ropeFactor: Float
  public let ropeOriginalMaxPositionEmbeddings: Int
  public let ropeBetaFast: Float
  public let ropeBetaSlow: Float
  public let noRopeLayers: [Int]
  public let kvSourceLayers: [Int]
  public let indexerTypes: [String]

  public init(data: Data) throws {
    guard let root = try JSONSerialization.jsonObject(with: data) as? [String: Any] else {
      throw DecodingError.dataCorrupted(.init(codingPath: [], debugDescription: "Expected JSON object"))
    }
    let dict: [String: Any]
    if let textCfg = root["text_config"] as? [String: Any] {
      dict = textCfg
    } else if root["dim"] != nil && root["n_layers"] != nil {
      dict = try Self.normalizeNativeParams(root)
    } else {
      dict = root
    }

    self.modelType = (dict["model_type"] as? String) ?? "mistral_large4_text"
    self.hiddenSize = jsonInt(dict, "hidden_size") ?? 6144
    self.intermediateSize = jsonInt(dict, "intermediate_size") ?? 24576
    self.moeIntermediateSize = jsonInt(dict, "moe_intermediate_size") ?? 6144
    self.numHiddenLayers = jsonInt(dict, "num_hidden_layers") ?? 72
    self.numAttentionHeads = jsonInt(dict, "num_attention_heads") ?? 64
    self.numKeyValueHeads = jsonInt(dict, "num_key_value_heads") ?? self.numAttentionHeads
    self.rmsNormEps = jsonFloat(dict, "rms_norm_eps") ?? 1e-5
    self.vocabSize = jsonInt(dict, "vocab_size") ?? 204800
    self.maxPositionEmbeddings = jsonInt(dict, "max_position_embeddings") ?? 1_048_576
    self.kvLoraRank = jsonInt(dict, "kv_lora_rank") ?? 512
    self.qkRopeHeadDim = jsonInt(dict, "qk_rope_head_dim") ?? 64
    self.qkNopeHeadDim = jsonInt(dict, "qk_nope_head_dim") ?? 64
    self.vHeadDim = jsonInt(dict, "v_head_dim") ?? 128
    self.nRoutedExperts = jsonInt(dict, "n_routed_experts") ?? 128
    self.nSharedExperts = jsonInt(dict, "n_shared_experts") ?? 1
    self.numExpertsPerTok = jsonInt(dict, "num_experts_per_tok") ?? 4
    self.routedScalingFactor = jsonFloat(dict, "routed_scaling_factor") ?? 1.0
    self.firstKDenseReplace = jsonInt(dict, "first_k_dense_replace") ?? 1
    self.nGroup = jsonInt(dict, "n_group") ?? 1
    self.topkGroup = jsonInt(dict, "topk_group") ?? 1
    self.indexTopk = jsonInt(dict, "index_topk") ?? 2048
    self.indexHeadDim = jsonInt(dict, "index_head_dim") ?? 128
    self.indexNHeads = jsonInt(dict, "index_n_heads") ?? 32
    self.finalLogitSoftcapping = jsonFloat(dict, "final_logit_softcapping") ?? 30.0

    let rp = dict["rope_parameters"] as? [String: Any]
    self.ropeTheta = (rp.flatMap { jsonFloat($0, "rope_theta") }) ?? jsonFloat(dict, "rope_theta") ?? 10000.0
    self.ropeFactor = (rp.flatMap { jsonFloat($0, "factor") }) ?? 2048.0
    self.ropeOriginalMaxPositionEmbeddings = (rp.flatMap { jsonInt($0, "original_max_position_embeddings") }) ?? 512
    self.ropeBetaFast = (rp.flatMap { jsonFloat($0, "beta_fast") }) ?? 32.0
    self.ropeBetaSlow = (rp.flatMap { jsonFloat($0, "beta_slow") }) ?? 1.0

    let n = self.numHiddenLayers
    self.noRopeLayers = (dict["no_rope_layers"] as? [Int])
      ?? (0 ..< n).map { ($0 + 1) % 4 != 0 ? 1 : 0 }
    self.kvSourceLayers = (dict["kv_source_layers"] as? [Int]) ?? Array(0 ..< n)
    self.indexerTypes = (dict["indexer_types"] as? [String]) ?? Array(repeating: "full", count: n)

    guard self.noRopeLayers.count == n, self.kvSourceLayers.count == n, self.indexerTypes.count == n else {
      throw DecodingError.dataCorrupted(.init(
        codingPath: [],
        debugDescription: "Mistral Large 4 layer schedule lengths must equal num_hidden_layers (\(n))"))
    }
    for (i, source) in self.kvSourceLayers.enumerated() {
      guard (0 ... i).contains(source), self.kvSourceLayers[source] == source,
        self.noRopeLayers[source] == self.noRopeLayers[i]
      else {
        throw DecodingError.dataCorrupted(.init(
          codingPath: [],
          debugDescription: "Invalid KV source \(source) for Mistral Large 4 layer \(i)"))
      }
    }
  }

  /// Normalizes a Mistral-native `params.json` into the canonical `mistral_large4_text` layout,
  /// matching `mlx_vlm.models.mistral_large4.config.ModelConfig.__post_init__`.
  static func normalizeNativeParams(_ p: [String: Any]) throws -> [String: Any] {
    let required = ["dim", "n_layers", "hidden_dim", "n_heads", "norm_eps", "vocab_size", "moe", "dsa"]
    let missing = required.filter { p[$0] == nil }
    guard missing.isEmpty,
      let nLayers = jsonInt(p, "n_layers"),
      let moe = p["moe"] as? [String: Any],
      let dsa = p["dsa"] as? [String: Any]
    else {
      throw DecodingError.dataCorrupted(.init(
        codingPath: [],
        debugDescription: "Missing native Mistral Large 4 fields: \(missing)"))
    }

    var text = p
    text["model_type"] = "mistral_large4_text"
    let topMap: [(String, String)] = [
      ("dim", "hidden_size"),
      ("hidden_dim", "intermediate_size"),
      ("n_layers", "num_hidden_layers"),
      ("n_heads", "num_attention_heads"),
      ("n_kv_heads", "num_key_value_heads"),
      ("norm_eps", "rms_norm_eps"),
      ("softmax_tanh_gating", "final_logit_softcapping"),
    ]
    for (src, dst) in topMap where p[src] != nil { text[dst] = p[src] }
    if text["num_key_value_heads"] == nil { text["num_key_value_heads"] = p["n_heads"] }

    let moeMap: [(String, String)] = [
      ("num_experts", "n_routed_experts"),
      ("num_shared_experts", "n_shared_experts"),
      ("expert_hidden_dim", "moe_intermediate_size"),
      ("num_experts_per_tok", "num_experts_per_tok"),
      ("num_expert_groups", "n_group"),
      ("num_expert_groups_per_tok", "topk_group"),
      ("routed_scale", "routed_scaling_factor"),
      ("first_k_dense_replace", "first_k_dense_replace"),
    ]
    for (src, dst) in moeMap where moe[src] != nil { text[dst] = moe[src] }

    let dsaMap: [(String, String)] = [
      ("topk", "index_topk"),
      ("head_dim", "index_head_dim"),
      ("n_heads", "index_n_heads"),
    ]
    for (src, dst) in dsaMap where dsa[src] != nil { text[dst] = dsa[src] }

    func expandPattern(_ value: String, choices: Set<String>) throws -> [String] {
      let parts = value.split(separator: ",").map { String($0).trimmingCharacters(in: .whitespaces) }
      guard !parts.isEmpty, parts.count <= nLayers, parts.allSatisfy({ choices.contains($0) }) else {
        throw DecodingError.dataCorrupted(.init(
          codingPath: [], debugDescription: "Invalid Mistral layer pattern: \(value)"))
      }
      return (0 ..< nLayers).map { parts[$0 % parts.count] }
    }

    if let nope = p["nope"] as? String {
      text["no_rope_layers"] = try expandPattern(nope, choices: ["rope", "nope"]).map { $0 == "rope" ? 1 : 0 }
    }
    if let sharing = dsa["sharing"] as? String {
      text["indexer_types"] = try expandPattern(sharing, choices: ["full", "shared"])
    }
    if let kvSharing = p["kv_sharing"] as? [String: Any],
      let srcStr = kvSharing["source_layers_str"] as? String
    {
      text["kv_source_layers"] = srcStr.split(separator: ",").compactMap { Int($0.trimmingCharacters(in: .whitespaces)) }
    }

    let yarn = p["yarn"] as? [String: Any] ?? [:]
    text["rope_parameters"] = [
      "rope_theta": jsonFloat(p, "rope_theta") ?? 10000.0,
      "factor": jsonFloat(yarn, "factor") ?? 1.0,
      "original_max_position_embeddings": jsonInt(yarn, "original_max_position_embeddings")
        ?? jsonInt(p, "max_position_embeddings") ?? 512,
      "beta_fast": jsonFloat(yarn, "beta") ?? 32.0,
      "beta_slow": jsonFloat(yarn, "alpha") ?? 1.0,
    ] as [String: Any]
    return text
  }
}

/// Latent + rotary + DSA indexer cache matching `mlx_vlm.models.mistral_large4.language.LatentCache`.
public final class NativeMistralLarge4LatentCache: KVCache {
  public static let step = 256
  public var keys: MLXArray?
  public var values: MLXArray?
  public var indexKeys: MLXArray?
  public var offset: Int = 0
  public var maxSize: Int? { nil }

  public init() {}

  private func appendBuffer(_ existing: MLXArray?, _ incoming: MLXArray) -> MLXArray {
    let start = offset
    let len = incoming.dim(-2)
    let end = start + len
    var buf: MLXArray
    if let cur = existing, end <= cur.dim(-2) {
      buf = cur
    } else {
      let capacity = ((len + Self.step - 1) / Self.step) * Self.step
      var padShape = incoming.shape
      padShape[padShape.count - 2] = capacity
      let padding = MLXArray.zeros(padShape, dtype: incoming.dtype)
      if let cur = existing {
        buf = concatenated([cur[.ellipsis, 0 ..< start, 0...], padding], axis: -2)
      } else {
        buf = padding
      }
    }
    buf[.ellipsis, start ..< end, 0...] = incoming
    return buf
  }

  public func updateLatent(keys k: MLXArray, values v: MLXArray) -> (MLXArray, MLXArray) {
    let end = offset + k.dim(2)
    self.keys = appendBuffer(self.keys, k)
    self.values = appendBuffer(self.values, v)
    return (self.keys![.ellipsis, 0 ..< end, 0...], self.values![.ellipsis, 0 ..< end, 0...])
  }

  public func updateIndex(_ k: MLXArray) -> MLXArray {
    let end = offset + k.dim(1)
    self.indexKeys = appendBuffer(self.indexKeys, k)
    return self.indexKeys![0..., 0 ..< end, 0...]
  }

  public func advance(_ n: Int) {
    offset += n
  }

  public func makeCausalMask(n: Int) -> MLXArray {
    let rinds = (MLXArray(Int32(0) ..< Int32(n)) + Int32(offset)).expandedDimensions(axis: -1)
    let cinds = MLXArray(Int32(0) ..< Int32(offset + n)).expandedDimensions(axis: 0)
    return (rinds .>= cinds).expandedDimensions(axes: [0, 1])
  }

  // Standard KVCache protocol methods
  public func update(keys: MLXArray, values: MLXArray) -> (MLXArray, MLXArray) {
    let pair = updateLatent(keys: keys, values: values)
    advance(keys.dim(2))
    return pair
  }

  public func innerState() -> [MLXArray] { state }

  public var state: [MLXArray] {
    get {
      var out: [MLXArray] = []
      if let keys { out.append(keys[.ellipsis, 0 ..< offset, 0...]) }
      if let values { out.append(values[.ellipsis, 0 ..< offset, 0...]) }
      if let indexKeys { out.append(indexKeys[.ellipsis, 0 ..< offset, 0...]) }
      return out
    }
    set {
      // Restored via metaState when serialized, or directly as [keys, values, indexKeys?].
      if newValue.count >= 2 {
        keys = newValue[0]
        values = newValue[1]
        indexKeys = newValue.count >= 3 ? newValue[2] : nil
        offset = newValue[0].dim(-2)
      } else if newValue.count == 1 {
        keys = nil
        values = nil
        indexKeys = newValue[0]
        offset = newValue[0].dim(-2)
      } else {
        keys = nil
        values = nil
        indexKeys = nil
        offset = 0
      }
    }
  }

  public var metaState: [String] {
    get {
      ["\(offset)", keys != nil ? "1" : "0", indexKeys != nil ? "1" : "0"]
    }
    set {
      guard newValue.count >= 3, let off = Int(newValue[0]) else { return }
      offset = off
    }
  }

  public var isTrimmable: Bool { true }

  @discardableResult
  public func trim(_ n: Int) -> Int {
    let removed = min(n, offset)
    offset -= removed
    return removed
  }

  public func makeMask(n: Int, windowSize: Int?, returnArray: Bool) -> MLXFast.ScaledDotProductAttentionMaskMode {
    .array(makeCausalMask(n: n))
  }

  public func copy() -> any KVCache {
    let c = NativeMistralLarge4LatentCache()
    c.keys = keys
    c.values = values
    c.indexKeys = indexKeys
    c.offset = offset
    return c
  }
}

/// Learned YaRN RoPE (`LeRoPE`) matching `mlx_vlm.models.mistral_large4.language.LeRoPE`.
final class NativeMistralLarge4LeRoPE: Module {
  private let _invFreq: MLXArray
  @ModuleInfo(key: "alpha") var alpha: MLXArray

  init(_ config: NativeMistralLarge4TextConfiguration) {
    let dim = config.qkRopeHeadDim
    let base = config.ropeTheta
    let factor = config.ropeFactor
    let original = config.ropeOriginalMaxPositionEmbeddings

    func correction(_ rotations: Float) -> Float {
      Float(dim) * log(Float(original) / (rotations * 2 * Float.pi)) / (2 * log(base))
    }

    let low = max(floor(correction(config.ropeBetaFast)), 0)
    let high = min(ceil(correction(config.ropeBetaSlow)), Float(dim - 1))
    let ramp = clip(
      (MLXArray(Int32(0) ..< Int32(dim / 2)).asType(.float32) - low) / max(high - low, 0.001),
      min: Float(0), max: Float(1))
    let inv = pow(MLXArray(base), -MLXArray(stride(from: 0, to: dim, by: 2)).asType(.float32) / Float(dim))
    self._invFreq = inv * ((Float(1.0) - ramp) + ramp / factor)
    self._alpha.wrappedValue = MLXArray.zeros([dim / 2])
    super.init()
  }

  func callAsFunction(_ positions: MLXArray, dtype: DType) -> (MLXArray, MLXArray) {
    let angles = positions.expandedDimensions(axis: -1).asType(.float32)
      * _invFreq * exp(alpha.asType(.float32))
    return (cos(angles).asType(dtype), sin(angles).asType(dtype))
  }
}

/// Mistral interleaved-input-pair to half-split-output rotation (`rotate`).
private func mistralLarge4Rotate(_ x: MLXArray, cos: MLXArray, sin: MLXArray) -> MLXArray {
  let a = x[.ellipsis, .stride(from: 0, by: 2)]
  let b = x[.ellipsis, .stride(from: 1, by: 2)]
  return concatenated([a * cos - b * sin, b * cos + a * sin], axis: -1)
}

/// Per-head log-position query scaling (`SoftmaxScaling`).
final class NativeMistralLarge4SoftmaxScaling: Module {
  @ModuleInfo(key: "s") var s: MLXArray
  @ModuleInfo(key: "b") var b: MLXArray

  init(heads: Int) {
    self._s.wrappedValue = MLXArray.zeros([heads])
    self._b.wrappedValue = MLXArray.ones([heads])
    super.init()
  }

  func callAsFunction(_ q: MLXArray, positions: MLXArray) -> MLXArray {
    let logPos = log(positions.asType(.float32) + Float(1.0)).asType(q.dtype)
    let heads = s.dim(0)
    let scale = s.asType(q.dtype).reshaped([1, heads, 1]) * logPos.expandedDimensions(axis: 1)
      + b.asType(q.dtype).reshaped([1, heads, 1])
    return q * scale.expandedDimensions(axis: -1)
  }
}

/// DSA sparse attention indexer matching `mlx_vlm.models.mistral_large4.language.Indexer`.
final class NativeMistralLarge4Indexer: Module {
  let heads: Int
  let dim: Int
  let ropeDim: Int
  let useRope: Bool
  let topk: Int

  @ModuleInfo(key: "wq_b") var wqB: Linear
  @ModuleInfo(key: "q_input_norm") var qInputNorm: LayerNorm
  @ModuleInfo(key: "k_norm") var kNorm: LayerNorm
  @ModuleInfo(key: "ssmax_scaling") var ssmaxScaling: NativeMistralLarge4SoftmaxScaling
  @ModuleInfo(key: "wk") var wk: Linear
  @ModuleInfo(key: "weights_proj") var weightsProj: Linear

  init(_ config: NativeMistralLarge4TextConfiguration, idx: Int) {
    self.heads = config.indexNHeads
    self.dim = config.indexHeadDim
    self.ropeDim = config.qkRopeHeadDim
    self.useRope = config.noRopeLayers[idx] != 0
    self.topk = config.indexTopk

    self._wqB.wrappedValue = Linear(config.hiddenSize, heads * dim, bias: false)
    self._qInputNorm.wrappedValue = LayerNorm(dimensions: config.hiddenSize, eps: 1e-6)
    self._kNorm.wrappedValue = LayerNorm(dimensions: dim, eps: 1e-6)
    self._ssmaxScaling.wrappedValue = NativeMistralLarge4SoftmaxScaling(heads: heads)
    self._wk.wrappedValue = Linear(config.hiddenSize, dim, bias: false)
    self._weightsProj.wrappedValue = Linear(config.hiddenSize, heads, bias: false)
    super.init()
  }

  func callAsFunction(
    _ x: MLXArray,
    positions: MLXArray,
    cos: MLXArray,
    sin: MLXArray,
    cache: NativeMistralLarge4LatentCache?,
    causal: MLXArray
  ) -> MLXArray? {
    let b = x.dim(0)
    let t = x.dim(1)
    var k = kNorm(wk(x))
    if useRope {
      let rotated = mistralLarge4Rotate(k[.ellipsis, 0 ..< ropeDim], cos: cos, sin: sin)
      k = ropeDim < dim ? concatenated([rotated, k[.ellipsis, ropeDim...]], axis: -1) : rotated
    }
    if let cache {
      k = cache.updateIndex(k)
    }
    if k.dim(1) <= topk {
      return nil
    }
    var q = wqB(qInputNorm(x)).reshaped([b, t, heads, dim]).transposed(0, 2, 1, 3)
    q = ssmaxScaling(q, positions: positions)
    if useRope {
      let rotated = mistralLarge4Rotate(
        q[.ellipsis, 0 ..< ropeDim],
        cos: cos.expandedDimensions(axis: 1),
        sin: sin.expandedDimensions(axis: 1))
      q = ropeDim < dim ? concatenated([rotated, q[.ellipsis, ropeDim...]], axis: -1) : rotated
    }
    let w = weightsProj(x).transposed(0, 2, 1).asType(.float32) * pow(Float(heads), -0.5)
    let qF32 = q.asType(.float32)
    let kF32 = k.expandedDimensions(axis: 1).swappedAxes(-1, -2).asType(.float32)
    var scores = maximum(matmul(qF32, kF32) * pow(Float(dim), -0.5), Float(0.0))
    scores = (scores * w.expandedDimensions(axis: -1)).sum(axis: 1)
    scores = MLX.where(causal[0..., 0, 0..., 0...], scores, MLXArray(-Float.infinity, dtype: .float32))
    return argPartition(-scores, kth: topk - 1, axis: -1)[.ellipsis, 0 ..< topk]
  }
}

final class NativeMistralLarge4Attention: Module {
  let idx: Int
  let source: Int
  let heads: Int
  let ropeDim: Int
  let nopeDim: Int
  let headDim: Int
  let latentDim: Int
  let valueDim: Int

  @ModuleInfo(key: "wq") var wq: Linear
  @ModuleInfo(key: "wo") var wo: Linear
  @ModuleInfo(key: "wkv_a_with_mqa") var wkvAWithMQA: Linear?
  @ModuleInfo(key: "kv_a_norm") var kvANorm: RMSNorm?
  @ModuleInfo(key: "wkv_b") var wkvB: Linear
  @ModuleInfo(key: "ssmax_scaling") var ssmaxScaling: NativeMistralLarge4SoftmaxScaling
  @ModuleInfo(key: "indexer") var indexer: NativeMistralLarge4Indexer?

  init(_ config: NativeMistralLarge4TextConfiguration, idx: Int) {
    self.idx = idx
    self.source = config.kvSourceLayers[idx]
    self.heads = config.numAttentionHeads
    self.ropeDim = config.noRopeLayers[idx] != 0 ? config.qkRopeHeadDim : 0
    self.nopeDim = config.qkNopeHeadDim + (self.ropeDim == 0 ? config.qkRopeHeadDim : 0)
    self.headDim = self.nopeDim + self.ropeDim
    self.latentDim = config.kvLoraRank
    self.valueDim = config.vHeadDim

    self._wq.wrappedValue = Linear(config.hiddenSize, heads * headDim, bias: false)
    self._wo.wrappedValue = Linear(heads * valueDim, config.hiddenSize, bias: false)
    if self.source == idx {
      self._wkvAWithMQA.wrappedValue = Linear(config.hiddenSize, latentDim + ropeDim, bias: false)
      self._kvANorm.wrappedValue = RMSNorm(dimensions: latentDim, eps: config.rmsNormEps)
    } else {
      self._wkvAWithMQA.wrappedValue = nil
      self._kvANorm.wrappedValue = nil
    }
    self._wkvB.wrappedValue = Linear(latentDim, heads * (nopeDim + valueDim), bias: false)
    self._ssmaxScaling.wrappedValue = NativeMistralLarge4SoftmaxScaling(heads: heads)
    if config.indexerTypes[idx] == "full" {
      self._indexer.wrappedValue = NativeMistralLarge4Indexer(config, idx: idx)
    } else {
      self._indexer.wrappedValue = nil
    }
    super.init()
  }

  private func decodeAttention(
    q: MLXArray, latent inLatent: MLXArray, kr inKR: MLXArray, mask inMask: MLXArray, topk: MLXArray?
  ) -> MLXArray {
    let weight = wkvB.weight.reshaped([heads, nopeDim + valueDim, latentDim])
    var qLatent = matmul(q[.ellipsis, 0 ..< nopeDim], weight[0..., 0 ..< nopeDim, 0...])
    let scale = pow(Float(headDim), -0.5)

    var latent = inLatent
    var kr = inKR
    var mask = inMask
    if let topk {
      let indices = sorted(topk, axis: -1)[0..., 0, 0...]
      let gatherIdx = indices.expandedDimensions(axes: [1, 3])
      latent = takeAlong(latent, gatherIdx, axis: 2)
      kr = takeAlong(kr, gatherIdx, axis: 2)
      mask = takeAlong(mask, indices.expandedDimensions(axes: [1, 2]), axis: -1)
    }

    qLatent = qLatent.asType(.float32)
    latent = latent.asType(.float32)
    kr = kr.asType(.float32)
    let effMask: MLXArray
    if ropeDim > 0 {
      let peScores = matmul(q[.ellipsis, nopeDim...].asType(.float32), kr.swappedAxes(-1, -2)) * scale
      effMask = MLX.where(mask, peScores, MLXArray(-Float.infinity, dtype: .float32))
    } else {
      effMask = mask
    }
    let out = MLXFast.scaledDotProductAttention(
      queries: qLatent, keys: latent, values: latent, scale: scale, mask: .array(effMask)
    ).asType(q.dtype)
    return matmul(out, weight[0..., nopeDim..., 0...].swappedAxes(-1, -2))
  }

  func callAsFunction(
    _ x: MLXArray,
    positions: MLXArray,
    cos: MLXArray,
    sin: MLXArray,
    cache: NativeMistralLarge4LatentCache?,
    shared: inout [Int: (MLXArray, MLXArray)],
    previousTopk: MLXArray?
  ) -> (MLXArray, MLXArray?) {
    let b = x.dim(0)
    let t = x.dim(1)

    var q = wq(x).reshaped([b, t, heads, headDim]).transposed(0, 2, 1, 3)
    if ropeDim > 0 {
      q = concatenated([
        q[.ellipsis, 0 ..< nopeDim],
        mistralLarge4Rotate(
          q[.ellipsis, nopeDim...],
          cos: cos.expandedDimensions(axis: 1),
          sin: sin.expandedDimensions(axis: 1)),
      ], axis: -1)
    }

    var latent: MLXArray
    var kr: MLXArray
    if source == idx {
      let kv = wkvAWithMQA!(x)
      latent = kvANorm!(kv[.ellipsis, 0 ..< latentDim]).expandedDimensions(axis: 1)
      kr = kv[.ellipsis, latentDim...].expandedDimensions(axis: 1)
      if ropeDim > 0 {
        kr = mistralLarge4Rotate(
          kr,
          cos: cos.expandedDimensions(axis: 1),
          sin: sin.expandedDimensions(axis: 1))
      }
      if let cache {
        (latent, kr) = cache.updateLatent(keys: latent, values: kr)
      }
      shared[idx] = (latent, kr)
    } else {
      (latent, kr) = shared[source]!
    }

    q = ssmaxScaling(q, positions: positions)
    var length = latent.dim(2)

    var causal: MLXArray
    if let cache {
      causal = cache.makeCausalMask(n: t)
    } else {
      let rinds = MLXArray(Int32(0) ..< Int32(t)).expandedDimensions(axis: -1)
      let cinds = MLXArray(Int32(0) ..< Int32(t)).expandedDimensions(axis: 0)
      causal = (rinds .>= cinds).expandedDimensions(axes: [0, 1])
    }
    causal = broadcast(causal, to: [b, 1, t, length])

    let topk: MLXArray?
    if let indexer {
      topk = indexer(x, positions: positions, cos: cos, sin: sin, cache: cache, causal: causal)
    } else {
      topk = previousTopk
    }

    let isDecode = (t == 1) && !(wkvB is QuantizedLinear)
    if let topk, !isDecode {
      if t == 1 {
        let indices = sorted(topk, axis: -1)[0..., 0, 0...]
        let gatherIdx = indices.expandedDimensions(axes: [1, 3])
        latent = takeAlong(latent, gatherIdx, axis: 2)
        kr = takeAlong(kr, gatherIdx, axis: 2)
        causal = takeAlong(causal, indices.expandedDimensions(axes: [1, 2]), axis: -1)
        length = latent.dim(2)
      } else {
        var selected = MLXArray.zeros([b, t, length], type: Bool.self)
        selected = putAlong(selected, topk, values: MLXArray(true), axis: -1)
        causal = causal .&& selected.expandedDimensions(axis: 1)
      }
    }

    let out: MLXArray
    if isDecode {
      out = decodeAttention(q: q, latent: latent, kr: kr, mask: causal, topk: topk)
    } else {
      let kv = wkvB(latent).reshaped([b, length, heads, nopeDim + valueDim]).transposed(0, 2, 1, 3)
      let kn = kv[.ellipsis, 0 ..< nopeDim]
      let values = kv[.ellipsis, nopeDim...]
      let keys: MLXArray
      if ropeDim > 0 {
        keys = concatenated([kn, broadcast(kr, to: [b, heads, length, ropeDim])], axis: -1)
      } else {
        keys = kn
      }
      out = MLXFast.scaledDotProductAttention(
        queries: q, keys: keys, values: values,
        scale: pow(Float(headDim), -0.5),
        mask: .array(causal))
    }

    let reshaped = out.transposed(0, 2, 1, 3).reshaped([b, t, -1])
    cache?.advance(t)
    return (wo(reshaped), topk)
  }
}

final class NativeMistralLarge4MLP: Module {
  @ModuleInfo(key: "w1") var w1: Linear
  @ModuleInfo(key: "w3") var w3: Linear
  @ModuleInfo(key: "w2") var w2: Linear

  init(dim: Int, hidden: Int) {
    self._w1.wrappedValue = Linear(dim, hidden, bias: false)
    self._w3.wrappedValue = Linear(dim, hidden, bias: false)
    self._w2.wrappedValue = Linear(hidden, dim, bias: false)
    super.init()
  }

  func callAsFunction(_ x: MLXArray) -> MLXArray {
    w2(silu(w1(x)) * w3(x))
  }
}

final class NativeMistralLarge4Experts: Module {
  @ModuleInfo(key: "w1") var w1: SwitchLinear
  @ModuleInfo(key: "w3") var w3: SwitchLinear
  @ModuleInfo(key: "w2") var w2: SwitchLinear

  init(_ config: NativeMistralLarge4TextConfiguration) {
    let n = config.nRoutedExperts
    let d = config.hiddenSize
    let h = config.moeIntermediateSize
    self._w1.wrappedValue = SwitchLinear(inputDims: d, outputDims: h, numExperts: n, bias: false)
    self._w3.wrappedValue = SwitchLinear(inputDims: d, outputDims: h, numExperts: n, bias: false)
    self._w2.wrappedValue = SwitchLinear(inputDims: h, outputDims: d, numExperts: n, bias: false)
    super.init()
  }

  func callAsFunction(_ x: MLXArray, indices: MLXArray) -> MLXArray {
    var xExp = x.expandedDimensions(axes: [-2, -3])
    let doSort = indices.size >= 32
    var idx = indices
    var invOrder: MLXArray? = nil
    if doSort {
      (xExp, idx, invOrder) = gatherSort(x: xExp, indices: indices)
    }
    let gate = w1(xExp, idx, sortedIndices: doSort)
    let up = w3(xExp, idx, sortedIndices: doSort)
    var out = w2(silu(gate) * up, idx, sortedIndices: doSort)
    if let invOrder {
      out = scatterUnsort(x: out, invOrder: invOrder, shape: indices.shape)
    }
    return out.squeezed(axis: -2)
  }
}

final class NativeMistralLarge4MoE: Module {
  let config: NativeMistralLarge4TextConfiguration
  @ModuleInfo(key: "gate") var gate: Linear
  @ModuleInfo(key: "experts") var experts: NativeMistralLarge4Experts
  @ModuleInfo(key: "shared_experts") var sharedExperts: NativeMistralLarge4MLP?

  init(_ config: NativeMistralLarge4TextConfiguration) {
    self.config = config
    self._gate.wrappedValue = Linear(config.hiddenSize, config.nRoutedExperts, bias: false)
    self._experts.wrappedValue = NativeMistralLarge4Experts(config)
    if config.nSharedExperts > 0 {
      self._sharedExperts.wrappedValue = NativeMistralLarge4MLP(
        dim: config.hiddenSize, hidden: config.moeIntermediateSize * config.nSharedExperts)
    } else {
      self._sharedExperts.wrappedValue = nil
    }
    super.init()
  }

  func callAsFunction(_ x: MLXArray) -> MLXArray {
    let logits: MLXArray
    if gate is QuantizedLinear {
      logits = gate(x).asType(.float32)
    } else {
      logits = matmul(x.asType(.float32), gate.weight.transposed().asType(.float32))
    }
    let scores = softmax(logits, axis: -1, precise: true)
    var choice = scores
    if config.nGroup > 1 {
      let grouped = scores.reshaped(Array(scores.shape.dropLast()) + [config.nGroup, -1])
      let groupScores = sorted(grouped, axis: -1)[.ellipsis, (-2)...].sum(axis: -1)
      let groups = argPartition(-groupScores, kth: config.topkGroup - 1, axis: -1)[.ellipsis, 0 ..< config.topkGroup]
      let keep = (MLXArray(Int32(0) ..< Int32(config.nGroup)) .== groups.expandedDimensions(axis: -1)).any(axis: -2)
      let perGroup = scores.dim(-1) / config.nGroup
      choice = MLX.where(repeated(keep, count: perGroup, axis: -1), scores, MLXArray(-Float.infinity, dtype: .float32))
    }

    let topK = config.numExpertsPerTok
    let unsortedInds = argPartition(-choice, kth: topK - 1, axis: -1)[.ellipsis, 0 ..< topK]
    let inds = stopGradient(sorted(unsortedInds, axis: -1))
    var weights = takeAlong(scores, inds, axis: -1)
    weights = weights / (weights.sum(axis: -1, keepDims: true) + Float(1e-20)) * config.routedScalingFactor

    let outputs = experts(x, indices: inds)
    let weighted = (outputs.asType(.float32) * weights.expandedDimensions(axis: -1)).asType(x.dtype)
    var y = weighted[.ellipsis, 0, 0...]
    for i in 1 ..< topK {
      y = y + weighted[.ellipsis, i, 0...]
    }
    if let sharedExperts {
      y = y + sharedExperts(x)
    }
    return y
  }
}

final class NativeMistralLarge4DecoderLayer: Module {
  @ModuleInfo(key: "attention") var attention: NativeMistralLarge4Attention
  @ModuleInfo(key: "attention_norm") var attentionNorm: RMSNorm
  @ModuleInfo(key: "ffn_norm") var ffnNorm: RMSNorm
  @ModuleInfo(key: "feed_forward") var feedForward: Module

  init(_ config: NativeMistralLarge4TextConfiguration, idx: Int) {
    self._attention.wrappedValue = NativeMistralLarge4Attention(config, idx: idx)
    self._attentionNorm.wrappedValue = RMSNorm(dimensions: config.hiddenSize, eps: config.rmsNormEps)
    self._ffnNorm.wrappedValue = RMSNorm(dimensions: config.hiddenSize, eps: config.rmsNormEps)
    if idx < config.firstKDenseReplace {
      self._feedForward.wrappedValue = NativeMistralLarge4MLP(
        dim: config.hiddenSize, hidden: config.intermediateSize)
    } else {
      self._feedForward.wrappedValue = NativeMistralLarge4MoE(config)
    }
    super.init()
  }

  func callAsFunction(
    _ x: MLXArray,
    positions: MLXArray,
    cos: MLXArray,
    sin: MLXArray,
    cache: NativeMistralLarge4LatentCache?,
    shared: inout [Int: (MLXArray, MLXArray)],
    topk: MLXArray?
  ) -> (MLXArray, MLXArray?) {
    let (h, nextTopk) = attention(
      attentionNorm(x), positions: positions, cos: cos, sin: sin,
      cache: cache, shared: &shared, previousTopk: topk)
    let afterAttn = x + h
    let normed = ffnNorm(afterAttn)
    let ffOut: MLXArray
    if let moe = feedForward as? NativeMistralLarge4MoE {
      ffOut = moe(normed)
    } else {
      ffOut = (feedForward as! NativeMistralLarge4MLP)(normed)
    }
    return (afterAttn + ffOut, nextTopk)
  }
}

final class NativeMistralLarge4TextModel: Module {
  let config: NativeMistralLarge4TextConfiguration
  @ModuleInfo(key: "embed_tokens") var embedTokens: Embedding
  let layers: [NativeMistralLarge4DecoderLayer]
  let norm: RMSNorm
  @ModuleInfo(key: "rotary_emb") var rotaryEmb: NativeMistralLarge4LeRoPE

  init(_ config: NativeMistralLarge4TextConfiguration) {
    self.config = config
    self._embedTokens.wrappedValue = Embedding(embeddingCount: config.vocabSize, dimensions: config.hiddenSize)
    self.layers = (0 ..< config.numHiddenLayers).map { NativeMistralLarge4DecoderLayer(config, idx: $0) }
    self.norm = RMSNorm(dimensions: config.hiddenSize, eps: config.rmsNormEps)
    self._rotaryEmb.wrappedValue = NativeMistralLarge4LeRoPE(config)
    super.init()
  }

  func callAsFunction(_ inputs: MLXArray, cache: [KVCache]?) -> MLXArray {
    var x = embedTokens(inputs)
    let b = x.dim(0)
    let t = x.dim(1)
    let offset = cache?.first?.offset ?? 0
    let posRow = maximum(MLXArray(Int32(offset)) + MLXArray(Int32(0) ..< Int32(t)), MLXArray(Int32(0)))
    let positions = broadcast(posRow.expandedDimensions(axis: 0), to: [b, t])
    let (cosVal, sinVal) = rotaryEmb(positions, dtype: x.dtype)

    var shared: [Int: (MLXArray, MLXArray)] = [:]
    var topk: MLXArray? = nil
    for (i, layer) in layers.enumerated() {
      let c = (cache != nil && i < cache!.count) ? (cache![i] as? NativeMistralLarge4LatentCache) : nil
      (x, topk) = layer(
        x, positions: positions, cos: cosVal, sin: sinVal,
        cache: c, shared: &shared, topk: topk)
    }
    return norm(x)
  }
}

public final class NativeMistralLarge4Model: Module, LLMModel, KVCacheDimensionProvider {
  public let config: NativeMistralLarge4TextConfiguration
  public let vocabularySize: Int
  public let kvHeads: [Int]

  @ModuleInfo(key: "model") var model: NativeMistralLarge4TextModel
  @ModuleInfo(key: "lm_head") var lmHead: Linear

  public init(_ config: NativeMistralLarge4TextConfiguration) {
    self.config = config
    self.vocabularySize = config.vocabSize
    self.kvHeads = Array(repeating: 1, count: config.numHiddenLayers)
    self._model.wrappedValue = NativeMistralLarge4TextModel(config)
    self._lmHead.wrappedValue = Linear(config.hiddenSize, config.vocabSize, bias: false)
    super.init()
  }

  public func callAsFunction(_ inputs: MLXArray, cache: [KVCache]?) -> MLXArray {
    let hidden = model(inputs, cache: cache)
    var logits = lmHead(hidden)
    let cap = config.finalLogitSoftcapping
    if cap > 0 {
      logits = tanh(logits / cap) * cap
    }
    return logits
  }

  public func newCache(parameters: GenerateParameters?) -> [KVCache] {
    (0 ..< config.numHiddenLayers).map { _ in NativeMistralLarge4LatentCache() }
  }

  public var loraLayers: [Module] { model.layers }

  public func sanitize(weights: [String: MLXArray]) -> [String: MLXArray] {
    let aliases: [String: String] = [
      "tok_embeddings.weight": "model.embed_tokens.weight",
      "tok_embeddings.scales": "model.embed_tokens.scales",
      "tok_embeddings.biases": "model.embed_tokens.biases",
      "norm.weight": "model.norm.weight",
      "lerope.alpha": "model.rotary_emb.alpha",
      "output.weight": "lm_head.weight",
      "output.scales": "lm_head.scales",
      "output.biases": "lm_head.biases",
    ]

    var sanitized: [String: MLXArray] = [:]
    sanitized.reserveCapacity(weights.count)

    for (rawKey, value) in weights {
      if rawKey.hasPrefix("mtp") || rawKey.hasSuffix(".input_scale")
        || rawKey.hasPrefix("vision_tower.") || rawKey.hasPrefix("vision_encoder.")
        || rawKey.hasPrefix("multi_modal_projector.") || rawKey.hasPrefix("patch_merger.")
        || rawKey.hasPrefix("vision_language_adapter.") || rawKey == "pre_mm_projector_norm.weight"
      {
        continue
      }
      var k = rawKey
      if k.hasPrefix("language_model.") {
        k = String(k.dropFirst("language_model.".count))
      }
      if k.hasPrefix("layers.") {
        let parts = k.split(separator: ".", maxSplits: 2).map(String.init)
        if parts.count == 3 {
          var rest = parts[2]
          if rest.hasPrefix("experts.") || rest.hasPrefix("shared_experts.") || rest.hasPrefix("gate.") {
            rest = "feed_forward." + rest
          }
          k = "model.layers.\(parts[1]).\(rest)"
        }
      } else if let mapped = aliases[k] {
        k = mapped
      }
      sanitized[k] = value
    }

    // Unpack PackedMLP (`gate_up_proj`) and PackedIndexer (`wk_weights_proj`) if present.
    for i in 0 ..< config.numHiddenLayers {
      let prefix = "model.layers.\(i)"
      let mlpPrefix = i < config.firstKDenseReplace
        ? "\(prefix).feed_forward"
        : "\(prefix).feed_forward.shared_experts"
      if let gateUp = sanitized.removeValue(forKey: "\(mlpPrefix).gate_up_proj.weight") {
        let parts = gateUp.split(parts: 2, axis: 0)
        sanitized["\(mlpPrefix).w1.weight"] = parts[0]
        sanitized["\(mlpPrefix).w3.weight"] = parts[1]
      }
      if let wkW = sanitized.removeValue(forKey: "\(prefix).attention.indexer.wk_weights_proj.weight") {
        let splitIdx = config.indexHeadDim
        sanitized["\(prefix).attention.indexer.wk.weight"] = wkW[0 ..< splitIdx, 0...]
        sanitized["\(prefix).attention.indexer.weights_proj.weight"] = wkW[splitIdx..., 0...]
      }
    }

    // Stack unfused per-expert `experts.{e}.{w1,w2,w3}` tensors into `experts.{w1,w2,w3}`.
    for i in config.firstKDenseReplace ..< config.numHiddenLayers {
      let prefix = "model.layers.\(i).feed_forward.experts"
      for proj in ["w1", "w2", "w3"] {
        guard sanitized["\(prefix).0.\(proj).weight"] != nil else { continue }
        for suffix in ["weight", "scales", "biases"] {
          guard sanitized["\(prefix).0.\(proj).\(suffix)"] != nil else { continue }
          var stacked: [MLXArray] = []
          stacked.reserveCapacity(config.nRoutedExperts)
          for e in 0 ..< config.nRoutedExperts {
            if let t = sanitized.removeValue(forKey: "\(prefix).\(e).\(proj).\(suffix)") {
              stacked.append(t)
            }
          }
          if stacked.count == config.nRoutedExperts {
            sanitized["\(prefix).\(proj).\(suffix)"] = MLX.stacked(stacked, axis: 0)
          }
        }
      }
    }

    return sanitized
  }
}

// MARK: - 3. Mistral Large 3 (`mistral_large3`)

public struct NativeMistralLarge3Configuration: Sendable {
  public let modelType: String
  public let vocabSize: Int
  public let hiddenSize: Int
  public let intermediateSize: Int
  public let moeIntermediateSize: Int
  public let numHiddenLayers: Int
  public let numAttentionHeads: Int
  public let numKeyValueHeads: Int
  public let qLoraRank: Int?
  public let kvLoraRank: Int
  public let qkRopeHeadDim: Int
  public let qkNopeHeadDim: Int
  public let vHeadDim: Int
  public let attentionBias: Bool
  public let nRoutedExperts: Int?
  public let nSharedExperts: Int?
  public let numExpertsPerTok: Int
  public let firstKDenseReplace: Int
  public let moeLayerFreq: Int
  public let routedScalingFactor: Float
  public let normTopkProb: Bool
  public let nGroup: Int
  public let topkGroup: Int
  public let maxPositionEmbeddings: Int
  public let rmsNormEps: Float
  public let ropeTheta: Float
  public let ropeScaling: [String: StringOrNumber]?

  public init(data: Data) throws {
    guard let root = try JSONSerialization.jsonObject(with: data) as? [String: Any] else {
      throw DecodingError.dataCorrupted(.init(codingPath: [], debugDescription: "Expected JSON object"))
    }
    let dict: [String: Any]
    if let textCfg = root["text_config"] as? [String: Any] {
      dict = textCfg
    } else if root["dim"] != nil && root["n_layers"] != nil {
      dict = Self.normalizeNativeParams(root)
    } else {
      dict = root
    }

    self.modelType = (dict["model_type"] as? String) ?? "mistral_large3"
    self.vocabSize = jsonInt(dict, "vocab_size") ?? 131072
    self.hiddenSize = jsonInt(dict, "hidden_size") ?? 7168
    self.intermediateSize = jsonInt(dict, "intermediate_size") ?? 16384
    self.moeIntermediateSize = jsonInt(dict, "moe_intermediate_size") ?? 4096
    self.numHiddenLayers = jsonInt(dict, "num_hidden_layers") ?? 61
    self.numAttentionHeads = jsonInt(dict, "num_attention_heads") ?? 128
    self.numKeyValueHeads = jsonInt(dict, "num_key_value_heads") ?? self.numAttentionHeads
    self.qLoraRank = jsonInt(dict, "q_lora_rank")
    self.kvLoraRank = jsonInt(dict, "kv_lora_rank") ?? 512
    self.qkRopeHeadDim = jsonInt(dict, "qk_rope_head_dim") ?? 64
    self.qkNopeHeadDim = jsonInt(dict, "qk_nope_head_dim") ?? 128
    self.vHeadDim = jsonInt(dict, "v_head_dim") ?? 128
    self.attentionBias = jsonBool(dict, "attention_bias") ?? false
    self.nRoutedExperts = jsonInt(dict, "n_routed_experts")
    self.nSharedExperts = jsonInt(dict, "n_shared_experts")
    self.numExpertsPerTok = jsonInt(dict, "num_experts_per_tok") ?? 4
    self.firstKDenseReplace = jsonInt(dict, "first_k_dense_replace") ?? 3
    self.moeLayerFreq = jsonInt(dict, "moe_layer_freq") ?? 1
    self.routedScalingFactor = jsonFloat(dict, "routed_scaling_factor") ?? 1.0
    self.normTopkProb = jsonBool(dict, "norm_topk_prob") ?? true
    self.nGroup = jsonInt(dict, "n_group") ?? 1
    self.topkGroup = jsonInt(dict, "topk_group") ?? 1
    self.maxPositionEmbeddings = jsonInt(dict, "max_position_embeddings") ?? 294_912
    self.rmsNormEps = jsonFloat(dict, "rms_norm_eps") ?? 1e-6
    self.ropeTheta = jsonFloat(dict, "rope_theta") ?? 10000.0
    self.ropeScaling = parseStringOrNumberDict(dict["rope_scaling"] as? [String: Any])
  }

  /// Translates Mistral Large 3 native `params.json` into canonical fields, matching
  /// `mlx_vlm.models.mistral_large3.config.config_from_params`.
  static func normalizeNativeParams(_ params: [String: Any]) -> [String: Any] {
    let moe = params["moe"] as? [String: Any] ?? [:]
    var text: [String: Any] = [
      "model_type": "mistral_large3",
      "vocab_size": jsonInt(params, "vocab_size") ?? 131072,
      "hidden_size": jsonInt(params, "dim") ?? 7168,
      "intermediate_size": jsonInt(params, "hidden_dim") ?? 16384,
      "moe_intermediate_size": jsonInt(moe, "expert_hidden_dim") ?? 4096,
      "num_hidden_layers": jsonInt(params, "n_layers") ?? 61,
      "num_attention_heads": jsonInt(params, "n_heads") ?? 128,
      "num_key_value_heads": jsonInt(params, "n_kv_heads") ?? jsonInt(params, "n_heads") ?? 128,
      "n_routed_experts": jsonInt(moe, "num_experts") ?? 128,
      "n_shared_experts": jsonInt(moe, "num_shared_experts") ?? 1,
      "num_experts_per_tok": jsonInt(moe, "num_experts_per_tok") ?? 4,
      "first_k_dense_replace": jsonInt(moe, "first_k_dense_replace") ?? 3,
      "kv_lora_rank": jsonInt(params, "kv_lora_rank") ?? 512,
      "qk_nope_head_dim": jsonInt(params, "qk_nope_head_dim") ?? 128,
      "qk_rope_head_dim": jsonInt(params, "qk_rope_head_dim") ?? 64,
      "v_head_dim": jsonInt(params, "v_head_dim") ?? 128,
      "rms_norm_eps": jsonFloat(params, "norm_eps") ?? 1e-6,
      "rope_theta": jsonFloat(params, "rope_theta") ?? 10000.0,
      "max_position_embeddings": jsonInt(params, "max_position_embeddings") ?? 294_912,
    ]
    if let qRank = jsonInt(params, "q_lora_rank") { text["q_lora_rank"] = qRank }
    return text
  }
}

final class NativeMistralLarge3Attention: Module {
  let numHeads: Int
  let qLoraRank: Int?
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
  @ModuleInfo(key: "embed_q") var embedQ: NativeAbsorbedMultiLinear
  @ModuleInfo(key: "unembed_out") var unembedOut: NativeAbsorbedMultiLinear
  @ModuleInfo(key: "o_proj") var oProj: Linear
  let rope: OffsetLayer

  init(_ config: NativeMistralLarge3Configuration) {
    self.numHeads = config.numAttentionHeads
    self.qLoraRank = config.qLoraRank
    self.qkRopeHeadDim = config.qkRopeHeadDim
    self.kvLoraRank = config.kvLoraRank
    self.vHeadDim = config.vHeadDim
    self.qkNopeHeadDim = config.qkNopeHeadDim
    self.qHeadDim = config.qkNopeHeadDim + config.qkRopeHeadDim

    var s = pow(Float(self.qHeadDim), -0.5)
    if let rs = config.ropeScaling,
      let mscaleAllDim = rs["mscale_all_dim"]?.asFloat(), mscaleAllDim != 0,
      let factor = rs["factor"]?.asFloat(), factor > 1
    {
      let m = 0.1 * mscaleAllDim * log(factor) + 1.0
      s = s * m * m
    }
    self.scale = s

    if let rank = config.qLoraRank {
      self._qProj.wrappedValue = nil
      self._qAProj.wrappedValue = Linear(config.hiddenSize, rank, bias: config.attentionBias)
      self._qALayerNorm.wrappedValue = RMSNorm(dimensions: rank, eps: 1e-6)
      self._qBProj.wrappedValue = Linear(rank, numHeads * qHeadDim, bias: false)
    } else {
      self._qProj.wrappedValue = Linear(config.hiddenSize, numHeads * qHeadDim, bias: false)
      self._qAProj.wrappedValue = nil
      self._qALayerNorm.wrappedValue = nil
      self._qBProj.wrappedValue = nil
    }

    self._kvAProjWithMQA.wrappedValue = Linear(
      config.hiddenSize, kvLoraRank + qkRopeHeadDim, bias: config.attentionBias)
    self._kvALayerNorm.wrappedValue = RMSNorm(dimensions: kvLoraRank, eps: 1e-6)
    self._embedQ.wrappedValue = NativeAbsorbedMultiLinear(
      inputDims: qkNopeHeadDim, outputDims: kvLoraRank, numHeads: numHeads)
    self._unembedOut.wrappedValue = NativeAbsorbedMultiLinear(
      inputDims: kvLoraRank, outputDims: vHeadDim, numHeads: numHeads)
    self._oProj.wrappedValue = Linear(numHeads * vHeadDim, config.hiddenSize, bias: config.attentionBias)

    self.rope = initializeRope(
      dims: qkRopeHeadDim,
      base: config.ropeTheta,
      traditional: true,
      scalingConfig: config.ropeScaling,
      maxPositionEmbeddings: config.maxPositionEmbeddings)
    super.init()
  }

  func callAsFunction(_ x: MLXArray, mask: MLXArray?, cache: KVCache?) -> MLXArray {
    let B = x.dim(0)
    let L = x.dim(1)

    var q: MLXArray
    if let qA = qAProj, let qNorm = qALayerNorm, let qB = qBProj {
      q = qB(qNorm(qA(x)))
    } else {
      q = qProj!(x)
    }
    q = q.reshaped([B, L, numHeads, qHeadDim]).transposed(0, 2, 1, 3)
    var qNope = q[.ellipsis, 0 ..< qkNopeHeadDim]
    var qPe = q[.ellipsis, qkNopeHeadDim...]

    let compressedKV = kvAProjWithMQA(x)
    let latentRaw = compressedKV[.ellipsis, 0 ..< kvLoraRank]
    var kPe = compressedKV[.ellipsis, kvLoraRank...]
      .reshaped([B, L, 1, qkRopeHeadDim]).transposed(0, 2, 1, 3)
    var kvLatent = kvALayerNorm(latentRaw).expandedDimensions(axis: 1)

    let offset = cache?.offset ?? 0
    qPe = rope(qPe, offset: offset)
    kPe = rope(kPe, offset: offset)

    if let cache {
      (kvLatent, kPe) = cache.update(keys: kvLatent, values: kPe)
    }

    var peScores = matmul(qPe * scale, kPe.swappedAxes(-1, -2))
    if let mask {
      peScores = MLX.where(mask, peScores, MLXArray(-Float.greatestFiniteMagnitude, dtype: peScores.dtype))
    }

    let k: MLXArray
    let v: MLXArray
    let absorbed = (L == 1)
    if absorbed {
      qNope = embedQ(qNope)
      k = kvLatent
      v = kvLatent
    } else {
      k = embedQ(kvLatent, transpose: false)
      v = unembedOut(kvLatent)
    }

    var output = MLXFast.scaledDotProductAttention(
      queries: qNope, keys: k, values: v, scale: scale, mask: .array(peScores))
    if absorbed {
      output = unembedOut(output)
    }

    output = output.transposed(0, 2, 1, 3).reshaped([B, L, -1])
    return oProj(output)
  }
}

/// Exact `noaux_tc` sigmoid router matching `mlx_vlm.models.deepseek_v3.language.MoEGate`
/// (guards group partitioning behind `if nGroup > 1` and gathers weights from unbiased `origScores`).
final class NativeMistralLarge3MoEGate: Module {
  let topK: Int
  let normTopkProb: Bool
  let nGroup: Int
  let topkGroup: Int
  let routedScalingFactor: Float

  @ModuleInfo(key: "weight") var weight: MLXArray
  @ModuleInfo(key: "e_score_correction_bias") var eScoreCorrectionBias: MLXArray

  init(_ config: NativeMistralLarge3Configuration) {
    self.topK = config.numExpertsPerTok
    self.normTopkProb = config.normTopkProb
    self.nGroup = config.nGroup
    self.topkGroup = config.topkGroup
    self.routedScalingFactor = config.routedScalingFactor
    let routed = config.nRoutedExperts ?? 0
    self._weight.wrappedValue = MLXArray.zeros([routed, config.hiddenSize])
    self._eScoreCorrectionBias.wrappedValue = MLXArray.zeros([routed])
    super.init()
  }

  func callAsFunction(_ x: MLXArray) -> (MLXArray, MLXArray) {
    let gates = matmul(x, weight.transposed())
    let origScores = sigmoid(gates.asType(.float32))
    var scores = origScores + eScoreCorrectionBias

    if nGroup > 1 {
      var grouped = scores.reshaped(Array(scores.shape.dropLast()) + [nGroup, -1])
      let top2 = sorted(grouped, axis: -1)[.ellipsis, (-2)...]
      let groupScores = top2.sum(axis: -1, keepDims: true)
      let dropK = nGroup - topkGroup
      if dropK > 0 {
        let groupIdx = argPartition(groupScores, kth: dropK - 1, axis: -2)[.ellipsis, 0 ..< dropK, 0...]
        grouped = putAlong(grouped, stopGradient(groupIdx), values: MLXArray(Float(0.0)), axis: -2)
      }
      scores = grouped.flattened(start: -2, end: -1)
    }

    let inds = stopGradient(argPartition(-scores, kth: topK - 1, axis: -1)[.ellipsis, 0 ..< topK])
    var selected = takeAlong(origScores, inds, axis: -1)
    if topK > 1 && normTopkProb {
      selected = selected / selected.sum(axis: -1, keepDims: true)
    }
    selected = selected * routedScalingFactor
    return (inds, selected)
  }
}

final class NativeMistralLarge3MoE: Module {
  @ModuleInfo(key: "switch_mlp") var switchMLP: SwitchGLU
  @ModuleInfo(key: "gate") var gate: NativeMistralLarge3MoEGate
  @ModuleInfo(key: "shared_experts") var sharedExperts: NativeMistral4MLP?

  init(_ config: NativeMistralLarge3Configuration) {
    let routed = config.nRoutedExperts ?? 0
    self._switchMLP.wrappedValue = SwitchGLU(
      inputDims: config.hiddenSize, hiddenDims: config.moeIntermediateSize, numExperts: routed)
    self._gate.wrappedValue = NativeMistralLarge3MoEGate(config)
    if let shared = config.nSharedExperts, shared > 0 {
      self._sharedExperts.wrappedValue = NativeMistral4MLP(
        hiddenSize: config.hiddenSize, intermediateSize: config.moeIntermediateSize * shared)
    } else {
      self._sharedExperts.wrappedValue = nil
    }
    super.init()
  }

  func callAsFunction(_ x: MLXArray) -> MLXArray {
    let (inds, scores) = gate(x)
    var y = switchMLP(x, inds)
    y = (y * scores.expandedDimensions(axis: -1)).sum(axis: -2).asType(y.dtype)
    if let sharedExperts {
      y = y + sharedExperts(x)
    }
    return y
  }
}

final class NativeMistralLarge3DecoderLayer: Module {
  @ModuleInfo(key: "self_attn") var selfAttn: NativeMistralLarge3Attention
  @ModuleInfo(key: "mlp") var mlp: Module
  @ModuleInfo(key: "input_layernorm") var inputLayerNorm: RMSNorm
  @ModuleInfo(key: "post_attention_layernorm") var postAttentionLayerNorm: RMSNorm

  init(_ config: NativeMistralLarge3Configuration, layerIdx: Int) {
    self._selfAttn.wrappedValue = NativeMistralLarge3Attention(config)
    if let routed = config.nRoutedExperts, routed > 0,
      layerIdx >= config.firstKDenseReplace,
      layerIdx % max(1, config.moeLayerFreq) == 0
    {
      self._mlp.wrappedValue = NativeMistralLarge3MoE(config)
    } else {
      self._mlp.wrappedValue = NativeMistral4MLP(
        hiddenSize: config.hiddenSize, intermediateSize: config.intermediateSize)
    }
    self._inputLayerNorm.wrappedValue = RMSNorm(dimensions: config.hiddenSize, eps: config.rmsNormEps)
    self._postAttentionLayerNorm.wrappedValue = RMSNorm(dimensions: config.hiddenSize, eps: config.rmsNormEps)
    super.init()
  }

  func callAsFunction(_ x: MLXArray, mask: MLXArray?, cache: KVCache?) -> MLXArray {
    let h = x + selfAttn(inputLayerNorm(x), mask: mask, cache: cache)
    let normed = postAttentionLayerNorm(h)
    let mlpOut: MLXArray
    if let moe = mlp as? NativeMistralLarge3MoE {
      mlpOut = moe(normed)
    } else {
      mlpOut = (mlp as! NativeMistral4MLP)(normed)
    }
    return h + mlpOut
  }
}

final class NativeMistralLarge3InnerModel: Module {
  @ModuleInfo(key: "embed_tokens") var embedTokens: Embedding
  let layers: [NativeMistralLarge3DecoderLayer]
  let norm: RMSNorm

  init(_ config: NativeMistralLarge3Configuration) {
    self._embedTokens.wrappedValue = Embedding(embeddingCount: config.vocabSize, dimensions: config.hiddenSize)
    self.layers = (0 ..< config.numHiddenLayers).map { NativeMistralLarge3DecoderLayer(config, layerIdx: $0) }
    self.norm = RMSNorm(dimensions: config.hiddenSize, eps: config.rmsNormEps)
    super.init()
  }

  func callAsFunction(_ inputs: MLXArray, cache: [KVCache]?) -> MLXArray {
    var h = embedTokens(inputs)
    let firstCache = cache?.first
    let maskMode = createAttentionMask(h: h, cache: firstCache, returnArray: true)
    let boolMask: MLXArray?
    if case .array(let arr) = maskMode {
      boolMask = arr
    } else {
      boolMask = nil
    }
    for (i, layer) in layers.enumerated() {
      let c = (cache != nil && i < cache!.count) ? cache![i] : nil
      h = layer(h, mask: boolMask, cache: c)
    }
    return norm(h)
  }
}

public final class NativeMistralLarge3Model: Module, LLMModel, KVCacheDimensionProvider {
  public let config: NativeMistralLarge3Configuration
  public let vocabularySize: Int
  public let kvHeads: [Int]

  @ModuleInfo(key: "model") var model: NativeMistralLarge3InnerModel
  @ModuleInfo(key: "lm_head") var lmHead: Linear

  public init(_ config: NativeMistralLarge3Configuration) {
    self.config = config
    self.vocabularySize = config.vocabSize
    self.kvHeads = Array(repeating: 1, count: config.numHiddenLayers)
    self._model.wrappedValue = NativeMistralLarge3InnerModel(config)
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

  private static let expertProjMap: [String: String] = [
    "w1": "gate_proj", "w2": "down_proj", "w3": "up_proj",
  ]
  private static let attnRenameMap: [String: String] = [
    "attention_norm": "input_layernorm",
    "ffn_norm": "post_attention_layernorm",
    "attention.wq_a": "self_attn.q_a_proj",
    "attention.q_a_norm": "self_attn.q_a_layernorm",
    "attention.wq_b": "self_attn.q_b_proj",
    "attention.wkv_a_with_mqa": "self_attn.kv_a_proj_with_mqa",
    "attention.kv_a_norm": "self_attn.kv_a_layernorm",
    "attention.wkv_b": "self_attn.kv_b_proj",
    "attention.wo": "self_attn.o_proj",
    "gate": "mlp.gate",
  ]

  private static func mapMistralNativeBase(_ base: String) -> String? {
    if base == "tok_embeddings" { return "model.embed_tokens" }
    if base == "norm" { return "model.norm" }
    if base == "output" { return "lm_head" }
    guard base.hasPrefix("layers.") else { return nil }
    let parts = base.split(separator: ".", maxSplits: 2).map(String.init)
    guard parts.count == 3 else { return nil }
    let prefix = "model.layers.\(parts[1])"
    let rest = parts[2]
    if let mapped = attnRenameMap[rest] {
      return "\(prefix).\(mapped)"
    }
    if rest.hasPrefix("experts.") {
      let ep = rest.split(separator: ".").map(String.init)
      if ep.count == 3, let mapped = expertProjMap[ep[2]] {
        return "\(prefix).mlp.experts.\(ep[1]).\(mapped)"
      }
    }
    if rest.hasPrefix("shared_experts.") {
      let sp = rest.split(separator: ".").map(String.init)
      if sp.count == 2, let mapped = expertProjMap[sp[1]] {
        return "\(prefix).mlp.shared_experts.\(mapped)"
      }
    }
    if rest.hasPrefix("feed_forward.") {
      let fp = rest.split(separator: ".").map(String.init)
      if fp.count == 2, let mapped = expertProjMap[fp[1]] {
        return "\(prefix).mlp.\(mapped)"
      }
    }
    return nil
  }

  public func sanitize(weights: [String: MLXArray]) -> [String: MLXArray] {
    var w: [String: MLXArray] = [:]
    w.reserveCapacity(weights.count)

    let mtpPrefix = "model.layers.\(config.numHiddenLayers)."
    for (rawKey, v) in weights {
      if rawKey.hasPrefix("vision_tower.") || rawKey.hasPrefix("vision_encoder.")
        || rawKey.hasPrefix("multi_modal_projector.") || rawKey.hasPrefix("patch_merger.")
        || rawKey.hasPrefix("vision_language_adapter.") || rawKey == "pre_mm_projector_norm.weight"
        || rawKey.contains("rotary_emb.inv_freq")
      {
        continue
      }
      var k = rawKey
      if k.hasPrefix("language_model.") {
        k = String(k.dropFirst("language_model.".count))
      }
      if !k.hasPrefix("model.") && !k.hasPrefix("lm_head.") {
        for suffix in [".scales", ".biases", ".weight"] {
          if k.hasSuffix(suffix) {
            let base = String(k.dropLast(suffix.count))
            if let mapped = Self.mapMistralNativeBase(base) {
              k = mapped + suffix
            }
            break
          }
        }
      }
      if k.hasPrefix(mtpPrefix) { continue }
      w[k] = v
    }

    w = remapPackedInt4Weights(w)

    for l in 0 ..< config.numHiddenLayers {
      let prefix = "model.layers.\(l)"
      if let routed = config.nRoutedExperts, routed > 0,
        l >= config.firstKDenseReplace,
        l % max(1, config.moeLayerFreq) == 0
      {
        let biasKey = "\(prefix).mlp.gate.e_score_correction_bias"
        if w[biasKey] == nil {
          w[biasKey] = MLXArray.zeros([routed])
        }
        for proj in ["gate_proj", "down_proj", "up_proj"] {
          for suffix in ["weight", "scales", "biases"] {
            if w["\(prefix).mlp.experts.0.\(proj).\(suffix)"] != nil {
              var stacked: [MLXArray] = []
              stacked.reserveCapacity(routed)
              for e in 0 ..< routed {
                if let t = w.removeValue(forKey: "\(prefix).mlp.experts.\(e).\(proj).\(suffix)") {
                  stacked.append(t)
                }
              }
              if stacked.count == routed {
                w["\(prefix).mlp.switch_mlp.\(proj).\(suffix)"] = MLX.stacked(stacked, axis: 0)
              }
            }
          }
        }
      }

      absorbMLAKvBProj(
        in: &w,
        attnPrefix: "\(prefix).self_attn",
        numHeads: config.numAttentionHeads,
        qkNopeHeadDim: config.qkNopeHeadDim,
        vHeadDim: config.vHeadDim,
        kvLoraRank: config.kvLoraRank)
    }

    return w
  }
}

// MARK: - Registration & Conventions

private struct NativeMistral4ConventionsResolver: ChatConventionsResolving {
  private static let families: Set<String> = [
    "mistral4", "mistral_large4", "mistral_large4_text", "mistral_large3",
  ]

  func toolCallFormat(modelId: String, modelType: String) -> ToolCallFormat? {
    Self.families.contains(modelType.lowercased()) ? .mistral : nil
  }

  func reasoningConfig(modelId: String, modelType: String) -> ReasoningConfig? { nil }
}

enum NativeMistral4ArchitectureRegistration {
  static func register() async {
    await LLMTypeRegistry.shared.registerModelType("mistral4") { data in
      NativeMistral4Model(try NativeMistral4Configuration(data: data))
    }
    for large4Type in ["mistral_large4", "mistral_large4_text"] {
      await LLMTypeRegistry.shared.registerModelType(large4Type) { data in
        NativeMistralLarge4Model(try NativeMistralLarge4TextConfiguration(data: data))
      }
    }
    await LLMTypeRegistry.shared.registerModelType("mistral_large3") { data in
      NativeMistralLarge3Model(try NativeMistralLarge3Configuration(data: data))
    }
    ChatConventionsRegistry.shared.register(NativeMistral4ConventionsResolver())
  }
}
