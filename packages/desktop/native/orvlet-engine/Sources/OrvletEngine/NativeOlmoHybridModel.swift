// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import MLXLLM
import MLXLMCommon
import MLXNN

// Native MLX Swift decoder for OLMo-Hybrid (`olmo_hybrid`), grounded in
// `mlx_lm/models/olmo_hybrid.py` and `mlx_lm/models/gated_delta.py`
// (`specs/orvlet-engine-row3339-recurrent-hybrid-decoders.md`).

struct NativeOlmoHybridConfiguration: Codable, Sendable {
  let modelType: String
  let hiddenSize: Int
  let intermediateSize: Int
  let numHiddenLayers: Int
  let numAttentionHeads: Int
  let numKeyValueHeads: Int
  let headDim: Int
  let rmsNormEps: Float
  let layerNormEpsilon: Float
  let vocabularySize: Int
  let maxPositionEmbeddings: Int
  let linearNumKeyHeads: Int
  let linearNumValueHeads: Int
  let linearKeyHeadDim: Int
  let linearValueHeadDim: Int
  let linearConvKernelDim: Int
  let linearAllowNegEigval: Bool
  let tieWordEmbeddings: Bool
  let attentionBias: Bool
  let ropeTheta: Float?
  let ropeScaling: [String: StringOrNumber]?
  let layerTypes: [String]

  init(from decoder: Decoder) throws {
    let top = try decoder.container(keyedBy: AnyCodingKey.self)
    let c: KeyedDecodingContainer<AnyCodingKey> = top.contains(AnyCodingKey("text_config"))
      ? try top.nestedContainer(keyedBy: AnyCodingKey.self, forKey: AnyCodingKey("text_config"))
      : top

    modelType = try c.decodeIfPresent(String.self, forKey: AnyCodingKey("model_type"))
      ?? (try top.decodeIfPresent(String.self, forKey: AnyCodingKey("model_type")))
      ?? "olmo_hybrid"
    hiddenSize = try c.decode(Int.self, forKey: AnyCodingKey("hidden_size"))
    intermediateSize = try c.decode(Int.self, forKey: AnyCodingKey("intermediate_size"))
    numHiddenLayers = try c.decode(Int.self, forKey: AnyCodingKey("num_hidden_layers"))
    numAttentionHeads = try c.decode(Int.self, forKey: AnyCodingKey("num_attention_heads"))
    numKeyValueHeads = try c.decodeIfPresent(Int.self, forKey: AnyCodingKey("num_key_value_heads"))
      ?? numAttentionHeads
    headDim = try c.decodeIfPresent(Int.self, forKey: AnyCodingKey("head_dim"))
      ?? (hiddenSize / max(1, numAttentionHeads))
    rmsNormEps = try c.decodeIfPresent(Float.self, forKey: AnyCodingKey("rms_norm_eps")) ?? 1e-6
    layerNormEpsilon = try c.decodeIfPresent(Float.self, forKey: AnyCodingKey("layer_norm_epsilon"))
      ?? 1e-5
    vocabularySize = try c.decodeIfPresent(Int.self, forKey: AnyCodingKey("vocab_size"))
      ?? (try top.decode(Int.self, forKey: AnyCodingKey("vocab_size")))
    maxPositionEmbeddings = try c.decodeIfPresent(
      Int.self, forKey: AnyCodingKey("max_position_embeddings")) ?? 32_768
    linearNumKeyHeads = try c.decode(Int.self, forKey: AnyCodingKey("linear_num_key_heads"))
    linearNumValueHeads = try c.decode(Int.self, forKey: AnyCodingKey("linear_num_value_heads"))
    linearKeyHeadDim = try c.decode(Int.self, forKey: AnyCodingKey("linear_key_head_dim"))
    linearValueHeadDim = try c.decode(Int.self, forKey: AnyCodingKey("linear_value_head_dim"))
    linearConvKernelDim = try c.decodeIfPresent(
      Int.self, forKey: AnyCodingKey("linear_conv_kernel_dim")) ?? 4
    linearAllowNegEigval = try c.decodeIfPresent(
      Bool.self, forKey: AnyCodingKey("linear_allow_neg_eigval")) ?? false
    tieWordEmbeddings = try c.decodeIfPresent(
      Bool.self, forKey: AnyCodingKey("tie_word_embeddings")) ?? false
    attentionBias = try c.decodeIfPresent(Bool.self, forKey: AnyCodingKey("attention_bias")) ?? false

    let ropeParams = try? c.decodeIfPresent(
      [String: StringOrNumber].self, forKey: AnyCodingKey("rope_parameters"))
    if let paramTheta = ropeParams?["rope_theta"]?.asFloat() {
      ropeTheta = paramTheta
    } else if c.contains(AnyCodingKey("rope_theta")) {
      ropeTheta = try c.decodeIfPresent(Float.self, forKey: AnyCodingKey("rope_theta"))
    } else {
      ropeTheta = 10_000.0
    }
    ropeScaling = try c.decodeIfPresent(
      [String: StringOrNumber].self, forKey: AnyCodingKey("rope_scaling"))

    if let explicit = try c.decodeIfPresent([String].self, forKey: AnyCodingKey("layer_types")),
      explicit.count == numHiddenLayers {
      layerTypes = explicit
    } else {
      layerTypes = (0..<numHiddenLayers).map {
        ($0 % 4 == 3) ? "full_attention" : "linear_attention"
      }
    }

    guard vocabularySize > 0, hiddenSize > 0, intermediateSize > 0, numHiddenLayers > 0,
      numAttentionHeads > 0, numKeyValueHeads > 0, headDim > 0,
      linearNumKeyHeads > 0, linearNumValueHeads > 0, linearKeyHeadDim > 0, linearValueHeadDim > 0,
      linearConvKernelDim > 0,
      linearNumValueHeads % linearNumKeyHeads == 0
    else {
      throw DecodingError.dataCorrupted(
        DecodingError.Context(
          codingPath: c.codingPath,
          debugDescription: "Invalid OLMo-Hybrid configuration dimensions"))
    }
  }
}

private final class NativeOlmoHybridRMSNormGated: Module {
  @ParameterInfo(key: "weight") var weight: MLXArray
  let eps: Float

  init(hiddenSize: Int, eps: Float) {
    self._weight.wrappedValue = MLXArray.ones([hiddenSize])
    self.eps = eps
  }

  func callAsFunction(_ x: MLXArray, gate: MLXArray) -> MLXArray {
    let normed = MLXFast.rmsNorm(x, weight: weight, eps: eps)
    // Matches `mlx_lm/models/activations.py` `precise_swiglu(x, gate, normed)`.
    return (silu(gate.asType(.float32)) * normed.asType(.float32)).asType(x.dtype)
  }
}

enum NativeOlmoHybridMath {
  /// L2-normalizes q/k and folds `head_k_dim^-0.5` readout scale into q,
  /// matching `mlx_lm/models/gated_delta.py` `normalize_qk`.
  static func normalizeQK(
    _ q: MLXArray, _ k: MLXArray, invScale: Float, eps: Float = 1e-6
  ) -> (MLXArray, MLXArray) {
    let rmsEps = eps * invScale * invScale
    let ones = MLXArray.ones([q.dim(-1)], dtype: q.dtype)
    let qNorm = (invScale * invScale) * MLXFast.rmsNorm(q, weight: ones, eps: rmsEps)
    let kNorm = invScale * MLXFast.rmsNorm(k, weight: ones, eps: rmsEps)
    return (qNorm, kNorm)
  }

  /// Exact gated delta rule recurrence with optional `allowNegEigval` (`beta in [0, 2]`),
  /// matching `mlx_lm/models/gated_delta.py` `gated_delta_update` / `gated_delta_ops`.
  static func gatedDeltaUpdate(
    q: MLXArray,
    k: MLXArray,
    v: MLXArray,
    a: MLXArray,
    b: MLXArray,
    aLog: MLXArray,
    dtBias: MLXArray,
    state: MLXArray?,
    mask: MLXArray?,
    allowNegEigval: Bool
  ) -> (MLXArray, MLXArray) {
    var beta = sigmoid(b)
    if allowNegEigval {
      beta = beta * Float(2.0)
    }
    let g = exp(-exp(aLog.asType(.float32)) * softplus(a + dtBias))

    let B = q.dim(0)
    let T = q.dim(1)
    let Hk = q.dim(2)
    let Dk = q.dim(3)
    let Hv = v.dim(2)
    let Dv = v.dim(3)

    var currentState = state?.asType(.float32) ?? MLXArray.zeros([B, Hv, Dv, Dk], dtype: .float32)
    let repeatFactor = Hv / Hk
    let qRep = repeatFactor > 1 ? MLX.repeated(q, count: repeatFactor, axis: -2) : q
    let kRep = repeatFactor > 1 ? MLX.repeated(k, count: repeatFactor, axis: -2) : k

    var ys: [MLXArray] = []
    ys.reserveCapacity(T)
    for t in 0..<T {
      let qt = qRep[0..., t, 0..., 0...]
      let kt = kRep[0..., t, 0..., 0...]
      let vt = v[0..., t, 0..., 0...]
      let gt = g[0..., t, 0...]
      let bt = beta[0..., t, 0...]

      let oldState = currentState
      currentState = currentState * gt[.ellipsis, .newAxis, .newAxis]
      let kvMem = (currentState * kt[.ellipsis, .newAxis, 0...]).sum(axis: -1)
      let delta = (vt - kvMem) * bt[.ellipsis, .newAxis]
      currentState = currentState + kt[.ellipsis, .newAxis, 0...] * delta[.ellipsis, .newAxis]
      let yt = (currentState * qt[.ellipsis, .newAxis, 0...]).sum(axis: -1).asType(q.dtype)

      if let mask {
        let mt = mask[0..., t].reshaped(B, 1, 1, 1)
        currentState = which(mt, currentState, oldState)
      }
      ys.append(yt)
    }
    return (stacked(ys, axis: 1), currentState)
  }
}

private final class NativeOlmoHybridGatedDeltaNet: Module {
  let numVHeads: Int
  let numKHeads: Int
  let headKDim: Int
  let headVDim: Int
  let keyDim: Int
  let valueDim: Int
  let convKernelSize: Int
  let allowNegEigval: Bool

  @ModuleInfo(key: "q_proj") var qProj: Linear
  @ModuleInfo(key: "k_proj") var kProj: Linear
  @ModuleInfo(key: "v_proj") var vProj: Linear
  @ModuleInfo(key: "a_proj") var aProj: Linear
  @ModuleInfo(key: "b_proj") var bProj: Linear
  @ModuleInfo(key: "g_proj") var gProj: Linear
  @ModuleInfo(key: "o_proj") var oProj: Linear

  @ModuleInfo(key: "q_conv1d") var qConv1d: Conv1d
  @ModuleInfo(key: "k_conv1d") var kConv1d: Conv1d
  @ModuleInfo(key: "v_conv1d") var vConv1d: Conv1d

  @ParameterInfo(key: "A_log") var aLog: MLXArray
  @ParameterInfo(key: "dt_bias") var dtBias: MLXArray
  @ModuleInfo(key: "o_norm") var oNorm: NativeOlmoHybridRMSNormGated

  init(_ args: NativeOlmoHybridConfiguration) {
    self.numVHeads = args.linearNumValueHeads
    self.numKHeads = args.linearNumKeyHeads
    self.headKDim = args.linearKeyHeadDim
    self.headVDim = args.linearValueHeadDim
    self.keyDim = headKDim * numKHeads
    self.valueDim = headVDim * numVHeads
    self.convKernelSize = args.linearConvKernelDim
    self.allowNegEigval = args.linearAllowNegEigval

    self._qProj.wrappedValue = Linear(args.hiddenSize, keyDim, bias: false)
    self._kProj.wrappedValue = Linear(args.hiddenSize, keyDim, bias: false)
    self._vProj.wrappedValue = Linear(args.hiddenSize, valueDim, bias: false)
    self._aProj.wrappedValue = Linear(args.hiddenSize, numVHeads, bias: false)
    self._bProj.wrappedValue = Linear(args.hiddenSize, numVHeads, bias: false)
    self._gProj.wrappedValue = Linear(args.hiddenSize, valueDim, bias: false)
    self._oProj.wrappedValue = Linear(valueDim, args.hiddenSize, bias: false)

    self._qConv1d.wrappedValue = Conv1d(
      inputChannels: keyDim, outputChannels: keyDim, kernelSize: convKernelSize,
      padding: 0, groups: keyDim, bias: false)
    self._kConv1d.wrappedValue = Conv1d(
      inputChannels: keyDim, outputChannels: keyDim, kernelSize: convKernelSize,
      padding: 0, groups: keyDim, bias: false)
    self._vConv1d.wrappedValue = Conv1d(
      inputChannels: valueDim, outputChannels: valueDim, kernelSize: convKernelSize,
      padding: 0, groups: valueDim, bias: false)

    self._aLog.wrappedValue = MLXArray.zeros([numVHeads])
    self._dtBias.wrappedValue = MLXArray.zeros([numVHeads])
    self._oNorm.wrappedValue = NativeOlmoHybridRMSNormGated(
      hiddenSize: headVDim, eps: args.layerNormEpsilon)
  }

  private func applyConv1d(
    _ x: MLXArray, conv: Conv1d, convState: MLXArray?, cache: NativeRecurrentArraysCache?, slot: Int
  ) -> MLXArray {
    let B = x.dim(0)
    let D = x.dim(2)
    let nKeep = convKernelSize - 1
    let padded: MLXArray
    if let convState {
      padded = concatenated([convState, x], axis: 1)
    } else if nKeep > 0 {
      padded = concatenated([MLXArray.zeros([B, nKeep, D], dtype: x.dtype), x], axis: 1)
    } else {
      padded = x
    }
    if let cache {
      if nKeep > 0 {
        let start = padded.dim(1) - nKeep
        cache[slot] = MLX.contiguous(padded[0..., start..., 0...])
      } else {
        cache[slot] = MLXArray.zeros([B, 0, D], dtype: x.dtype)
      }
    }
    return silu(conv(padded))
  }

  func callAsFunction(_ x: MLXArray, mask: MLXArray?, cache: KVCache?) -> MLXArray {
    let B = x.dim(0)
    let S = x.dim(1)
    let arrayCache = cache as? NativeRecurrentArraysCache

    var q = applyConv1d(
      qProj(x), conv: qConv1d, convState: arrayCache?[0], cache: arrayCache, slot: 0)
    var k = applyConv1d(
      kProj(x), conv: kConv1d, convState: arrayCache?[1], cache: arrayCache, slot: 1)
    var v = applyConv1d(
      vProj(x), conv: vConv1d, convState: arrayCache?[2], cache: arrayCache, slot: 2)

    q = q.reshaped(B, S, numKHeads, headKDim)
    k = k.reshaped(B, S, numKHeads, headKDim)
    v = v.reshaped(B, S, numVHeads, headVDim)

    (q, k) = NativeOlmoHybridMath.normalizeQK(
      q, k, invScale: pow(Float(headKDim), -0.5), eps: 1e-6)

    let state = arrayCache?[3]
    let (outRaw, nextState) = NativeOlmoHybridMath.gatedDeltaUpdate(
      q: q, k: k, v: v, a: aProj(x), b: bProj(x),
      aLog: aLog, dtBias: dtBias, state: state, mask: mask,
      allowNegEigval: allowNegEigval
    )

    if let arrayCache {
      arrayCache[3] = nextState
      arrayCache.advance(S)
      arrayCache.offset += S
    }

    let gate = gProj(x).reshaped(-1, headVDim)
    let out = oNorm(outRaw.reshaped(-1, headVDim), gate: gate).reshaped(B, S, valueDim)
    return oProj(out)
  }
}

private final class NativeOlmoHybridAttention: Module {
  let numAttentionHeads: Int
  let numKeyValueHeads: Int
  let headDim: Int
  let scale: Float

  @ModuleInfo(key: "q_proj") var qProj: Linear
  @ModuleInfo(key: "k_proj") var kProj: Linear
  @ModuleInfo(key: "v_proj") var vProj: Linear
  @ModuleInfo(key: "o_proj") var oProj: Linear
  @ModuleInfo(key: "q_norm") var qNorm: RMSNorm
  @ModuleInfo(key: "k_norm") var kNorm: RMSNorm

  let rope: RoPELayer?

  init(_ args: NativeOlmoHybridConfiguration) {
    self.numAttentionHeads = args.numAttentionHeads
    self.numKeyValueHeads = args.numKeyValueHeads
    self.headDim = args.headDim
    self.scale = pow(Float(headDim), -0.5)

    let totalQDim = numAttentionHeads * headDim
    let totalKVDim = numKeyValueHeads * headDim
    self._qProj.wrappedValue = Linear(args.hiddenSize, totalQDim, bias: args.attentionBias)
    self._kProj.wrappedValue = Linear(args.hiddenSize, totalKVDim, bias: args.attentionBias)
    self._vProj.wrappedValue = Linear(args.hiddenSize, totalKVDim, bias: args.attentionBias)
    self._oProj.wrappedValue = Linear(totalQDim, args.hiddenSize, bias: args.attentionBias)
    self._qNorm.wrappedValue = RMSNorm(dimensions: totalQDim, eps: args.rmsNormEps)
    self._kNorm.wrappedValue = RMSNorm(dimensions: totalKVDim, eps: args.rmsNormEps)

    if let theta = args.ropeTheta {
      self.rope = initializeRope(
        dims: headDim,
        base: theta,
        traditional: false,
        scalingConfig: args.ropeScaling,
        maxPositionEmbeddings: args.maxPositionEmbeddings
      )
    } else {
      self.rope = nil
    }
  }

  func callAsFunction(
    _ x: MLXArray, mask: MLXFast.ScaledDotProductAttentionMaskMode, cache: KVCache?
  ) -> MLXArray {
    let B = x.dim(0)
    let L = x.dim(1)
    var q = qNorm(qProj(x)).reshaped(B, L, numAttentionHeads, headDim).transposed(0, 2, 1, 3)
    var k = kNorm(kProj(x)).reshaped(B, L, numKeyValueHeads, headDim).transposed(0, 2, 1, 3)
    let v = vProj(x).reshaped(B, L, numKeyValueHeads, headDim).transposed(0, 2, 1, 3)

    if let rope {
      let offset = cache?.ropeOffset
      q = applyRotaryPosition(rope, to: q, offset: offset)
      k = applyRotaryPosition(rope, to: k, offset: offset)
    }

    let output = attentionWithCacheUpdate(
      queries: q, keys: k, values: v, cache: cache, scale: scale, mask: mask
    )
    .transposed(0, 2, 1, 3)
    .reshaped(B, L, -1)
    return oProj(output)
  }
}

private final class NativeOlmoHybridMLP: Module, UnaryLayer {
  @ModuleInfo(key: "gate_proj") var gateProj: Linear
  @ModuleInfo(key: "up_proj") var upProj: Linear
  @ModuleInfo(key: "down_proj") var downProj: Linear

  init(_ args: NativeOlmoHybridConfiguration) {
    self._gateProj.wrappedValue = Linear(args.hiddenSize, args.intermediateSize, bias: false)
    self._upProj.wrappedValue = Linear(args.hiddenSize, args.intermediateSize, bias: false)
    self._downProj.wrappedValue = Linear(args.intermediateSize, args.hiddenSize, bias: false)
  }

  func callAsFunction(_ x: MLXArray) -> MLXArray {
    downProj(silu(gateProj(x)) * upProj(x))
  }
}

private final class NativeOlmoHybridLinearLayer: Module {
  @ModuleInfo(key: "linear_attn") var linearAttn: NativeOlmoHybridGatedDeltaNet
  @ModuleInfo(key: "mlp") var mlp: NativeOlmoHybridMLP
  @ModuleInfo(key: "input_layernorm") var inputLayerNorm: RMSNorm
  @ModuleInfo(key: "post_attention_layernorm") var postAttentionLayerNorm: RMSNorm

  init(_ args: NativeOlmoHybridConfiguration) {
    self._linearAttn.wrappedValue = NativeOlmoHybridGatedDeltaNet(args)
    self._mlp.wrappedValue = NativeOlmoHybridMLP(args)
    self._inputLayerNorm.wrappedValue = RMSNorm(dimensions: args.hiddenSize, eps: args.rmsNormEps)
    self._postAttentionLayerNorm.wrappedValue = RMSNorm(
      dimensions: args.hiddenSize, eps: args.rmsNormEps)
  }

  func callAsFunction(_ x: MLXArray, mask: MLXArray?, cache: KVCache?) -> MLXArray {
    let h = x + linearAttn(inputLayerNorm(x), mask: mask, cache: cache)
    return h + mlp(postAttentionLayerNorm(h))
  }
}

private final class NativeOlmoHybridFullAttentionLayer: Module {
  @ModuleInfo(key: "self_attn") var selfAttn: NativeOlmoHybridAttention
  @ModuleInfo(key: "mlp") var mlp: NativeOlmoHybridMLP
  @ModuleInfo(key: "post_attention_layernorm") var postAttentionLayerNorm: RMSNorm
  @ModuleInfo(key: "post_feedforward_layernorm") var postFeedforwardLayerNorm: RMSNorm

  init(_ args: NativeOlmoHybridConfiguration) {
    self._selfAttn.wrappedValue = NativeOlmoHybridAttention(args)
    self._mlp.wrappedValue = NativeOlmoHybridMLP(args)
    self._postAttentionLayerNorm.wrappedValue = RMSNorm(
      dimensions: args.hiddenSize, eps: args.rmsNormEps)
    self._postFeedforwardLayerNorm.wrappedValue = RMSNorm(
      dimensions: args.hiddenSize, eps: args.rmsNormEps)
  }

  func callAsFunction(
    _ x: MLXArray, mask: MLXFast.ScaledDotProductAttentionMaskMode, cache: KVCache?
  ) -> MLXArray {
    // Post-norm residual block matching `FullAttentionDecoderLayer` in `olmo_hybrid.py`.
    let h = x + postAttentionLayerNorm(selfAttn(x, mask: mask, cache: cache))
    return h + postFeedforwardLayerNorm(mlp(h))
  }
}

final class NativeOlmoHybridModelInner: Module {
  @ModuleInfo(key: "embed_tokens") var embedTokens: Embedding
  fileprivate let layers: [Module]
  let norm: RMSNorm
  private let faIdx: Int?
  private let linIdx: Int?

  init(_ args: NativeOlmoHybridConfiguration) {
    self._embedTokens.wrappedValue = Embedding(
      embeddingCount: args.vocabularySize, dimensions: args.hiddenSize)
    self.layers = args.layerTypes.map { lt -> Module in
      lt == "linear_attention"
        ? NativeOlmoHybridLinearLayer(args)
        : NativeOlmoHybridFullAttentionLayer(args)
    }
    self.norm = RMSNorm(dimensions: args.hiddenSize, eps: args.rmsNormEps)
    self.faIdx = args.layerTypes.firstIndex(of: "full_attention")
    self.linIdx = args.layerTypes.firstIndex(of: "linear_attention")
  }

  func callAsFunction(_ inputs: MLXArray, cache: [KVCache]?) -> MLXArray {
    var h = embedTokens(inputs)
    let faMask: MLXFast.ScaledDotProductAttentionMaskMode = faIdx.map {
      createAttentionMask(h: h, cache: cache?[$0])
    } ?? .none
    let ssmMask: MLXArray? = linIdx.flatMap {
      (cache?[$0] as? NativeRecurrentArraysCache)?.makeSSMMask(length: h.dim(1))
    }

    for (idx, layer) in layers.enumerated() {
      let c = cache?[idx]
      if let fullLayer = layer as? NativeOlmoHybridFullAttentionLayer {
        h = fullLayer(h, mask: faMask, cache: c)
      } else if let linearLayer = layer as? NativeOlmoHybridLinearLayer {
        h = linearLayer(h, mask: ssmMask, cache: c)
      }
    }
    return norm(h)
  }
}

final class NativeOlmoHybridModel: Module, LLMModel, KVCacheDimensionProvider, LoRAModel {
  let vocabularySize: Int
  let kvHeads: [Int]
  let args: NativeOlmoHybridConfiguration
  let model: NativeOlmoHybridModelInner
  @ModuleInfo(key: "lm_head") var lmHead: Linear?

  var loraLayers: [Module] { model.layers }

  init(_ args: NativeOlmoHybridConfiguration) {
    self.args = args
    self.vocabularySize = args.vocabularySize
    self.kvHeads = args.layerTypes.map { $0 == "linear_attention" ? 0 : args.numKeyValueHeads }
    self.model = NativeOlmoHybridModelInner(args)
    if !args.tieWordEmbeddings {
      self._lmHead.wrappedValue = Linear(args.hiddenSize, args.vocabularySize, bias: false)
    }
  }

  func callAsFunction(_ inputs: MLXArray, cache: [KVCache]?) -> MLXArray {
    let out = model(inputs, cache: cache)
    if let lmHead {
      return lmHead(out)
    }
    return model.embedTokens.asLinear(out)
  }

  func sanitize(weights: [String: MLXArray]) -> [String: MLXArray] {
    var result: [String: MLXArray] = [:]
    result.reserveCapacity(weights.count)
    for (key, value) in weights {
      if args.tieWordEmbeddings && key == "lm_head.weight" { continue }
      if key.contains("conv1d.weight"), value.ndim == 3, value.dim(2) != 1 {
        result[key] = value.swappedAxes(1, 2)
      } else {
        result[key] = value
      }
    }
    return result
  }

  func newCache(parameters: GenerateParameters?) -> [KVCache] {
    args.layerTypes.map { lt in
      if lt == "linear_attention" {
        return NativeRecurrentArraysCache(size: 4)
      } else {
        return KVCacheSimple()
      }
    }
  }

  func cacheStatus(parameters: GenerateParameters?) throws -> KVCacheStatus {
    let planned: [KVCache] = args.layerTypes.map { lt in
      lt == "linear_attention" ? ArraysCache(size: 4) : KVCacheSimple()
    }
    return KVCacheStatus(cache: planned, configuration: parameters?.kvCache, phase: .planned)
  }
}

enum NativeOlmoHybridArchitectureRegistration {
  static func register() async {
    if await !LLMTypeRegistry.shared.contains("olmo_hybrid") {
      await LLMTypeRegistry.shared.registerModelType("olmo_hybrid") { data in
        let config = try JSONDecoder.json5().decode(NativeOlmoHybridConfiguration.self, from: data)
        return NativeOlmoHybridModel(config)
      }
    }
  }
}
