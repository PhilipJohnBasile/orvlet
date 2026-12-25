// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import MLXLLM
import MLXLMCommon
import MLXNN

// Native MLX Swift decoder for RecurrentGemma / Griffin (`recurrent_gemma`),
// grounded in `mlx_lm/models/recurrent_gemma.py`
// (`specs/orvlet-engine-row3339-recurrent-hybrid-decoders.md`).

struct NativeRecurrentGemmaConfiguration: Codable, Sendable {
  let modelType: String
  let attentionBias: Bool
  let conv1dWidth: Int
  let hiddenSize: Int
  let intermediateSize: Int
  let logitsSoftCap: Float
  let numAttentionHeads: Int
  let numHiddenLayers: Int
  let numKeyValueHeads: Int
  let rmsNormEps: Float
  let ropeTheta: Float
  let attentionWindowSize: Int
  let vocabularySize: Int
  let embeddingsScaleBySqrtDim: Bool
  let blockTypes: [String]
  let tieWordEmbeddings: Bool

  init(from decoder: Decoder) throws {
    let top = try decoder.container(keyedBy: AnyCodingKey.self)
    let c: KeyedDecodingContainer<AnyCodingKey> = top.contains(AnyCodingKey("text_config"))
      ? try top.nestedContainer(keyedBy: AnyCodingKey.self, forKey: AnyCodingKey("text_config"))
      : top

    modelType = try c.decodeIfPresent(String.self, forKey: AnyCodingKey("model_type"))
      ?? (try top.decodeIfPresent(String.self, forKey: AnyCodingKey("model_type")))
      ?? "recurrent_gemma"
    attentionBias = try c.decodeIfPresent(Bool.self, forKey: AnyCodingKey("attention_bias")) ?? false
    conv1dWidth = try c.decodeIfPresent(Int.self, forKey: AnyCodingKey("conv1d_width")) ?? 4
    hiddenSize = try c.decode(Int.self, forKey: AnyCodingKey("hidden_size"))
    intermediateSize = try c.decode(Int.self, forKey: AnyCodingKey("intermediate_size"))
    logitsSoftCap = try c.decodeIfPresent(Float.self, forKey: AnyCodingKey("logits_soft_cap")) ?? 0.0
    numAttentionHeads = try c.decode(Int.self, forKey: AnyCodingKey("num_attention_heads"))
    numHiddenLayers = try c.decode(Int.self, forKey: AnyCodingKey("num_hidden_layers"))
    numKeyValueHeads = try c.decodeIfPresent(Int.self, forKey: AnyCodingKey("num_key_value_heads"))
      ?? 1
    rmsNormEps = try c.decodeIfPresent(Float.self, forKey: AnyCodingKey("rms_norm_eps")) ?? 1e-6
    ropeTheta = try c.decodeIfPresent(Float.self, forKey: AnyCodingKey("rope_theta")) ?? 10_000.0
    attentionWindowSize = try c.decodeIfPresent(
      Int.self, forKey: AnyCodingKey("attention_window_size")) ?? 2048
    vocabularySize = try c.decodeIfPresent(Int.self, forKey: AnyCodingKey("vocab_size"))
      ?? (try top.decode(Int.self, forKey: AnyCodingKey("vocab_size")))
    embeddingsScaleBySqrtDim = try c.decodeIfPresent(
      Bool.self, forKey: AnyCodingKey("embeddings_scale_by_sqrt_dim")) ?? true
    tieWordEmbeddings = try c.decodeIfPresent(
      Bool.self, forKey: AnyCodingKey("tie_word_embeddings")) ?? false

    let explicitBlocks = try c.decodeIfPresent([String].self, forKey: AnyCodingKey("block_types"))
      ?? (try c.decodeIfPresent([String].self, forKey: AnyCodingKey("_block_types")))
    blockTypes = (explicitBlocks?.isEmpty == false)
      ? explicitBlocks!
      : ["recurrent", "recurrent", "attention"]

    guard vocabularySize > 0, hiddenSize > 0, intermediateSize >= 2, numHiddenLayers > 0,
      numAttentionHeads > 0, hiddenSize % numAttentionHeads == 0,
      conv1dWidth > 0, attentionWindowSize > 0
    else {
      throw DecodingError.dataCorrupted(
        DecodingError.Context(
          codingPath: c.codingPath,
          debugDescription: "Invalid RecurrentGemma configuration dimensions"))
    }
  }
}

private final class NativeRecurrentGemmaRMSNorm: Module, UnaryLayer {
  @ParameterInfo(key: "weight") var weight: MLXArray
  let eps: Float

  init(dimensions: Int, eps: Float = 1e-5) {
    self._weight.wrappedValue = MLXArray.ones([dimensions])
    self.eps = eps
  }

  func callAsFunction(_ x: MLXArray) -> MLXArray {
    MLXFast.rmsNorm(x, weight: Float(1.0) + weight, eps: eps)
  }
}

private final class NativeRecurrentGemmaConv1d: Module {
  @ParameterInfo(key: "weight") var weight: MLXArray
  @ParameterInfo(key: "bias") var bias: MLXArray
  let channels: Int
  let kernelSize: Int

  init(channels: Int, kernelSize: Int) {
    self.channels = channels
    self.kernelSize = kernelSize
    self._weight.wrappedValue = MLXArray.zeros([channels, kernelSize, 1])
    self._bias.wrappedValue = MLXArray.zeros([channels])
  }

  func callAsFunction(_ x: MLXArray, cache: MLXArray?) -> (MLXArray, MLXArray) {
    let B = x.dim(0)
    let C = x.dim(2)
    let k = kernelSize
    let xFull: MLXArray
    if let cache {
      xFull = concatenated([cache, x], axis: 1)
    } else if k > 1 {
      xFull = concatenated([MLXArray.zeros([B, k - 1, C], dtype: x.dtype), x], axis: 1)
    } else {
      xFull = x
    }
    let y = conv1d(xFull, weight, groups: channels) + bias
    let newCache: MLXArray
    if k > 1 {
      let start = xFull.dim(1) - (k - 1)
      newCache = MLX.contiguous(xFull[0..., start..., 0...])
    } else {
      newCache = MLXArray.zeros([B, 0, C], dtype: x.dtype)
    }
    return (y, newCache)
  }
}

private final class NativeRecurrentGemmaRGLRU: Module {
  let width: Int
  let numHeads: Int
  let headDim: Int

  @ParameterInfo(key: "recurrent_param") var recurrentParam: MLXArray
  @ParameterInfo(key: "input_gate_weight") var inputGateWeight: MLXArray
  @ParameterInfo(key: "input_gate_bias") var inputGateBias: MLXArray
  @ParameterInfo(key: "recurrent_gate_weight") var recurrentGateWeight: MLXArray
  @ParameterInfo(key: "recurrent_gate_bias") var recurrentGateBias: MLXArray

  init(width: Int, numHeads: Int) {
    self.width = width
    self.numHeads = numHeads
    self.headDim = width / numHeads

    self._recurrentParam.wrappedValue = MLXArray.zeros([width])
    self._inputGateWeight.wrappedValue = MLXArray.zeros([numHeads, headDim, headDim])
    self._inputGateBias.wrappedValue = MLXArray.zeros([numHeads, headDim])
    self._recurrentGateWeight.wrappedValue = MLXArray.zeros([numHeads, headDim, headDim])
    self._recurrentGateBias.wrappedValue = MLXArray.zeros([numHeads, headDim])
  }

  private func applyBlockLinear(
    _ h: MLXArray, weight: MLXArray, bias: MLXArray, batch: Int, length: Int
  ) -> MLXArray {
    let h4 = h.reshaped(batch, length, numHeads, headDim)
    let projected = matmul(h4.swappedAxes(1, 2), weight).swappedAxes(1, 2) + bias
    return sigmoid(projected.reshaped(batch, length, width))
  }

  private func rnnScan(x: MLXArray, a: MLXArray, h0: MLXArray?) -> (MLXArray, MLXArray) {
    let B = x.dim(0)
    let L = x.dim(1)
    let D = x.dim(2)

    if L == 1 {
      if let h0 {
        let y = a * h0[0..., .newAxis, 0...] + x
        return (y, y[0..., -1, 0...])
      } else {
        return (x, x[0..., 0, 0...])
      }
    }

    var ht = h0 ?? MLXArray.zeros([B, D], dtype: x.dtype)
    var ys: [MLXArray] = []
    ys.reserveCapacity(L)
    for t in 0..<L {
      ht = a[0..., t, 0...] * ht + x[0..., t, 0...]
      ys.append(ht)
    }
    return (stacked(ys, axis: 1), ht)
  }

  func callAsFunction(_ x: MLXArray, cache: MLXArray?) -> (MLXArray, MLXArray) {
    let B = x.dim(0)
    let L = x.dim(1)

    let gateX = applyBlockLinear(
      x, weight: inputGateWeight, bias: inputGateBias, batch: B, length: L)
    let gateA = applyBlockLinear(
      x, weight: recurrentGateWeight, bias: recurrentGateBias, batch: B, length: L)

    let logA = Float(-8.0) * gateA * softplus(recurrentParam)
    let a = exp(logA)
    let aSquare = exp(Float(2.0) * logA)
    let gatedX = x * gateX

    var multiplier = sqrt(Float(1.0) - aSquare)
    if cache == nil {
      let onesFirst = MLXArray.ones([B, 1, width], dtype: multiplier.dtype)
      if L > 1 {
        multiplier = concatenated([onesFirst, multiplier[0..., 1..., 0...]], axis: 1)
      } else {
        multiplier = onesFirst
      }
    }
    let normalizedX = gatedX * multiplier.asType(x.dtype)
    return rnnScan(x: normalizedX, a: a, h0: cache)
  }
}

private final class NativeRecurrentGemmaRecurrentBlock: Module {
  @ModuleInfo(key: "linear_y") var linearY: Linear
  @ModuleInfo(key: "linear_x") var linearX: Linear
  @ModuleInfo(key: "linear_out") var linearOut: Linear
  @ModuleInfo(key: "conv_1d") var conv1d: NativeRecurrentGemmaConv1d
  @ModuleInfo(key: "rg_lru") var rgLru: NativeRecurrentGemmaRGLRU

  init(width: Int, numHeads: Int, conv1dWidth: Int) {
    self._linearY.wrappedValue = Linear(width, width, bias: true)
    self._linearX.wrappedValue = Linear(width, width, bias: true)
    self._linearOut.wrappedValue = Linear(width, width, bias: true)
    self._conv1d.wrappedValue = NativeRecurrentGemmaConv1d(channels: width, kernelSize: conv1dWidth)
    self._rgLru.wrappedValue = NativeRecurrentGemmaRGLRU(width: width, numHeads: numHeads)
  }

  func callAsFunction(_ x: MLXArray, cache: KVCache?) -> MLXArray {
    let L = x.dim(1)
    let y = geluApproximate(linearY(x))
    let arrayCache = cache as? ArraysCache

    var xb = linearX(x)
    let (convOut, newConv) = conv1d(xb, cache: arrayCache?[0])
    let (lruOut, newH) = rgLru(convOut, cache: arrayCache?[1])
    xb = lruOut

    if let arrayCache {
      arrayCache[0] = newConv
      arrayCache[1] = newH
      arrayCache.offset += L
    }
    return linearOut(xb * y)
  }
}

private final class NativeRecurrentGemmaLocalAttentionBlock: Module {
  let width: Int
  let numHeads: Int
  let headDim: Int
  let scale: Float

  @ModuleInfo(key: "q_proj") var qProj: Linear
  @ModuleInfo(key: "k_proj") var kProj: Linear
  @ModuleInfo(key: "v_proj") var vProj: Linear
  @ModuleInfo(key: "o_proj") var oProj: Linear
  let rope: RoPE

  init(width: Int, numHeads: Int, ropeTheta: Float) {
    self.width = width
    self.numHeads = numHeads
    self.headDim = width / numHeads
    self.scale = pow(Float(headDim), -0.5)

    self._qProj.wrappedValue = Linear(width, width, bias: false)
    self._kProj.wrappedValue = Linear(width, headDim, bias: false)
    self._vProj.wrappedValue = Linear(width, headDim, bias: false)
    self._oProj.wrappedValue = Linear(width, width, bias: true)
    self.rope = RoPE(dimensions: headDim / 2, traditional: false, base: ropeTheta)
  }

  func callAsFunction(
    _ x: MLXArray, mask: MLXFast.ScaledDotProductAttentionMaskMode, cache: KVCache?
  ) -> MLXArray {
    let B = x.dim(0)
    let L = x.dim(1)

    var queries = qProj(x).reshaped(B, L, numHeads, headDim).transposed(0, 2, 1, 3)
    var keys = kProj(x).reshaped(B, L, 1, headDim).transposed(0, 2, 1, 3)
    let values = vProj(x).reshaped(B, L, 1, headDim).transposed(0, 2, 1, 3)

    let offset = cache?.ropeOffset
    queries = applyRotaryPosition(rope, to: queries, offset: offset)
    keys = applyRotaryPosition(rope, to: keys, offset: offset)

    let output = attentionWithCacheUpdate(
      queries: queries, keys: keys, values: values, cache: cache, scale: scale, mask: mask
    )
    .transposed(0, 2, 1, 3)
    .reshaped(B, L, -1)
    return oProj(output)
  }
}

private final class NativeRecurrentGemmaMLPBlock: Module, UnaryLayer {
  @ModuleInfo(key: "up_proj") var upProj: Linear
  @ModuleInfo(key: "gate_proj") var gateProj: Linear
  @ModuleInfo(key: "down_proj") var downProj: Linear

  init(width: Int, expandedWidth: Int) {
    let half = expandedWidth / 2
    self._upProj.wrappedValue = Linear(width, half, bias: true)
    self._gateProj.wrappedValue = Linear(width, half, bias: true)
    self._downProj.wrappedValue = Linear(half, width, bias: true)
  }

  func callAsFunction(_ x: MLXArray) -> MLXArray {
    let gate = gateProj(x)
    let up = upProj(x)
    return downProj(geluApproximate(gate) * up)
  }
}

private final class NativeRecurrentGemmaResidualBlock: Module {
  let temporalBlockType: String

  @ModuleInfo(key: "temporal_pre_norm") var temporalPreNorm: NativeRecurrentGemmaRMSNorm
  @ModuleInfo(key: "temporal_block") var temporalBlock: Module
  @ModuleInfo(key: "channel_pre_norm") var channelPreNorm: NativeRecurrentGemmaRMSNorm
  @ModuleInfo(key: "mlp_block") var mlpBlock: NativeRecurrentGemmaMLPBlock

  init(_ args: NativeRecurrentGemmaConfiguration, temporalBlockType: String) {
    self.temporalBlockType = temporalBlockType
    // Matches `mlx_lm/models/recurrent_gemma.py`: pre-norms default to eps = 1e-5.
    self._temporalPreNorm.wrappedValue = NativeRecurrentGemmaRMSNorm(
      dimensions: args.hiddenSize, eps: 1e-5)
    if temporalBlockType == "recurrent" {
      self._temporalBlock.wrappedValue = NativeRecurrentGemmaRecurrentBlock(
        width: args.hiddenSize, numHeads: args.numAttentionHeads, conv1dWidth: args.conv1dWidth)
    } else {
      self._temporalBlock.wrappedValue = NativeRecurrentGemmaLocalAttentionBlock(
        width: args.hiddenSize, numHeads: args.numAttentionHeads, ropeTheta: args.ropeTheta)
    }
    self._channelPreNorm.wrappedValue = NativeRecurrentGemmaRMSNorm(
      dimensions: args.hiddenSize, eps: 1e-5)
    self._mlpBlock.wrappedValue = NativeRecurrentGemmaMLPBlock(
      width: args.hiddenSize, expandedWidth: args.intermediateSize)
  }

  func callAsFunction(
    _ x: MLXArray, mask: MLXFast.ScaledDotProductAttentionMaskMode, cache: KVCache?
  ) -> MLXArray {
    let normed = temporalPreNorm(x)
    let temporalOut: MLXArray
    if let rec = temporalBlock as? NativeRecurrentGemmaRecurrentBlock {
      temporalOut = rec(normed, cache: cache)
    } else if let attn = temporalBlock as? NativeRecurrentGemmaLocalAttentionBlock {
      temporalOut = attn(normed, mask: mask, cache: cache)
    } else {
      temporalOut = normed
    }
    let residual = temporalOut + x
    let channelOut = mlpBlock(channelPreNorm(residual))
    return channelOut + residual
  }
}

final class NativeRecurrentGemmaGriffin: Module {
  let scaleBySqrtDim: Bool
  let windowSize: Int
  let swaIdx: Int?

  @ModuleInfo(key: "embed_tokens") var embedTokens: Embedding
  fileprivate let layers: [NativeRecurrentGemmaResidualBlock]
  @ModuleInfo(key: "final_norm") fileprivate var finalNorm: NativeRecurrentGemmaRMSNorm

  init(_ args: NativeRecurrentGemmaConfiguration) {
    self.scaleBySqrtDim = args.embeddingsScaleBySqrtDim
    self.windowSize = args.attentionWindowSize
    self._embedTokens.wrappedValue = Embedding(
      embeddingCount: args.vocabularySize, dimensions: args.hiddenSize)
    let types = args.blockTypes
    self.layers = (0..<args.numHiddenLayers).map { idx in
      NativeRecurrentGemmaResidualBlock(args, temporalBlockType: types[idx % types.count])
    }
    self._finalNorm.wrappedValue = NativeRecurrentGemmaRMSNorm(
      dimensions: args.hiddenSize, eps: args.rmsNormEps)
    self.swaIdx = self.layers.firstIndex(where: { $0.temporalBlockType != "recurrent" })
  }

  func callAsFunction(_ tokens: MLXArray, cache: [KVCache]?) -> MLXArray {
    var x = embedTokens(tokens)
    if scaleBySqrtDim {
      x = x * sqrt(Float(x.dim(-1)))
    }
    let mask: MLXFast.ScaledDotProductAttentionMaskMode = swaIdx.map {
      createAttentionMask(h: x, cache: cache?[$0], windowSize: windowSize)
    } ?? .none
    for (idx, block) in layers.enumerated() {
      x = block(x, mask: mask, cache: cache?[idx])
    }
    return finalNorm(x)
  }
}

final class NativeRecurrentGemmaModel: Module, LLMModel, KVCacheDimensionProvider, LoRAModel {
  let vocabularySize: Int
  let kvHeads: [Int]
  let args: NativeRecurrentGemmaConfiguration
  let model: NativeRecurrentGemmaGriffin
  @ModuleInfo(key: "lm_head") var lmHead: Linear?

  var loraLayers: [Module] { model.layers }

  init(_ args: NativeRecurrentGemmaConfiguration) {
    self.args = args
    self.vocabularySize = args.vocabularySize
    let types = args.blockTypes
    self.kvHeads = (0..<args.numHiddenLayers).map { idx in
      types[idx % types.count] == "recurrent" ? 0 : 1
    }
    self.model = NativeRecurrentGemmaGriffin(args)
    if !args.tieWordEmbeddings {
      self._lmHead.wrappedValue = Linear(args.hiddenSize, args.vocabularySize, bias: false)
    }
  }

  func callAsFunction(_ inputs: MLXArray, cache: [KVCache]?) -> MLXArray {
    var logits = model(inputs, cache: cache)
    if let lmHead {
      logits = lmHead(logits)
    } else {
      logits = model.embedTokens.asLinear(logits)
    }
    if args.logitsSoftCap > 0 {
      logits = tanh(logits / args.logitsSoftCap) * args.logitsSoftCap
    }
    return logits
  }

  func sanitize(weights: [String: MLXArray]) -> [String: MLXArray] {
    var result: [String: MLXArray] = [:]
    result.reserveCapacity(weights.count)
    let hasExplicitLMHead = weights["lm_head.weight"] != nil || weights["lm_head.scales"] != nil
    if !hasExplicitLMHead || args.tieWordEmbeddings {
      self._lmHead.wrappedValue = nil
    }
    for (key, value) in weights {
      if (args.tieWordEmbeddings || !hasExplicitLMHead) && key.hasPrefix("lm_head.") {
        continue
      }
      if key.contains("conv_1d.weight"), value.ndim == 3, value.dim(2) != 1 {
        result[key] = value.swappedAxes(1, 2)
      } else {
        result[key] = value
      }
    }
    return result
  }

  func newCache(parameters: GenerateParameters?) -> [KVCache] {
    model.layers.map { layer in
      if layer.temporalBlockType == "recurrent" {
        return MambaCache()
      } else {
        return RotatingKVCache(maxSize: args.attentionWindowSize)
      }
    }
  }
}

enum NativeRecurrentGemmaArchitectureRegistration {
  static func register() async {
    if await !LLMTypeRegistry.shared.contains("recurrent_gemma") {
      await LLMTypeRegistry.shared.registerModelType("recurrent_gemma") { data in
        let config = try JSONDecoder.json5().decode(
          NativeRecurrentGemmaConfiguration.self, from: data)
        return NativeRecurrentGemmaModel(config)
      }
    }
  }
}
