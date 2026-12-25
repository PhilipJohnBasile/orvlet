// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import MLXLLM
import MLXLMCommon
import MLXNN

// Native MLX Swift decoder for RWKV-7 (`rwkv7`), grounded in
// `mlx_lm/models/rwkv7.py` (`specs/orvlet-engine-row3339-recurrent-hybrid-decoders.md`).

struct NativeRwkv7Configuration: Codable, Sendable {
  let modelType: String
  let vocabularySize: Int
  let hiddenSize: Int
  let intermediateSize: Int
  let normEps: Float
  let headDim: Int
  let numHiddenLayers: Int
  let aLowRankDim: Int
  let vLowRankDim: Int
  let gateLowRankDim: Int
  let decayLowRankDim: Int
  let tieWordEmbeddings: Bool

  init(from decoder: Decoder) throws {
    let top = try decoder.container(keyedBy: AnyCodingKey.self)
    let c: KeyedDecodingContainer<AnyCodingKey> = top.contains(AnyCodingKey("text_config"))
      ? try top.nestedContainer(keyedBy: AnyCodingKey.self, forKey: AnyCodingKey("text_config"))
      : top

    modelType = try c.decodeIfPresent(String.self, forKey: AnyCodingKey("model_type"))
      ?? (try top.decodeIfPresent(String.self, forKey: AnyCodingKey("model_type")))
      ?? "rwkv7"
    vocabularySize = try c.decodeIfPresent(Int.self, forKey: AnyCodingKey("vocab_size"))
      ?? (try top.decode(Int.self, forKey: AnyCodingKey("vocab_size")))
    hiddenSize = try c.decode(Int.self, forKey: AnyCodingKey("hidden_size"))
    intermediateSize = try c.decode(Int.self, forKey: AnyCodingKey("intermediate_size"))
    normEps = try c.decodeIfPresent(Float.self, forKey: AnyCodingKey("norm_eps")) ?? 1e-5
    headDim = try c.decodeIfPresent(Int.self, forKey: AnyCodingKey("head_dim")) ?? 64
    numHiddenLayers = try c.decode(Int.self, forKey: AnyCodingKey("num_hidden_layers"))
    aLowRankDim = try c.decode(Int.self, forKey: AnyCodingKey("a_low_rank_dim"))
    vLowRankDim = try c.decode(Int.self, forKey: AnyCodingKey("v_low_rank_dim"))
    gateLowRankDim = try c.decode(Int.self, forKey: AnyCodingKey("gate_low_rank_dim"))
    decayLowRankDim = try c.decode(Int.self, forKey: AnyCodingKey("decay_low_rank_dim"))
    tieWordEmbeddings = try c.decodeIfPresent(
      Bool.self, forKey: AnyCodingKey("tie_word_embeddings")) ?? false

    guard vocabularySize > 0, hiddenSize > 0, intermediateSize > 0, headDim > 0,
      hiddenSize % headDim == 0, numHiddenLayers > 0,
      aLowRankDim > 0, vLowRankDim > 0, gateLowRankDim > 0, decayLowRankDim > 0
    else {
      throw DecodingError.dataCorrupted(
        DecodingError.Context(
          codingPath: c.codingPath,
          debugDescription: "Invalid RWKV-7 configuration dimensions"))
    }
  }
}

private final class NativeRwkv7ActivationPlaceholder: Module {}

private final class NativeRwkv7LayerNormPerHead: Module {
  @ParameterInfo(key: "weight") var weight: MLXArray
  @ParameterInfo(key: "bias") var bias: MLXArray
  let eps: Float

  init(headDim: Int, numHeads: Int, eps: Float) {
    self._weight.wrappedValue = MLXArray.zeros([numHeads, headDim])
    self._bias.wrappedValue = MLXArray.zeros([numHeads, headDim])
    self.eps = eps
  }

  func callAsFunction(_ x: MLXArray) -> MLXArray {
    weight * MLXFast.layerNorm(x, weight: nil, bias: nil, eps: eps) + bias
  }
}

private enum NativeRwkv7Activation {
  case identity
  case sigmoid
  case tanh
  case relu

  func apply(_ x: MLXArray) -> MLXArray {
    switch self {
    case .identity: return x
    case .sigmoid: return MLX.sigmoid(x)
    case .tanh: return MLX.tanh(x)
    case .relu: return MLXNN.relu(x)
    }
  }
}

private final class NativeRwkv7LoRA: Module {
  private let activation: NativeRwkv7Activation

  // Parameter layout matches `mlx_lm/models/rwkv7.py`: `lora.0` (input linear),
  // `lora.1` (parameterless activation), `lora.2` (output linear).
  @ModuleInfo(key: "lora") var lora: [Module]

  init(
    inputDim: Int,
    outputDim: Int,
    lowRankDim: Int,
    bias: Bool = true,
    activation: NativeRwkv7Activation = .tanh
  ) {
    let first = Linear(inputDim, lowRankDim, bias: false)
    let second = Linear(lowRankDim, outputDim, bias: bias)
    self.activation = activation
    self._lora.wrappedValue = [first, NativeRwkv7ActivationPlaceholder(), second]
  }

  func callAsFunction(_ x: MLXArray) -> MLXArray {
    let projIn = lora[0] as! Linear
    let projOut = lora[2] as! Linear
    return projOut(activation.apply(projIn(x)))
  }
}

private enum NativeRwkv7Math {
  static func tokenShift(_ x: MLXArray, state: MLXArray?) -> MLXArray {
    let B = x.dim(0)
    let L = x.dim(1)
    let D = x.dim(2)
    let s = state ?? MLXArray.zeros([B, 1, D], dtype: x.dtype)
    if L == 1 {
      return s
    }
    return concatenated([s, x[0..., ..<(L - 1), 0...]], axis: 1)
  }

  static func l2Norm(_ x: MLXArray) -> MLXArray {
    let norm = sqrt((x * x).sum(axis: -1, keepDims: true))
    return x / MLX.maximum(norm, MLXArray(Float(1e-7)))
  }

  static func relu2(_ x: MLXArray) -> MLXArray {
    let r = relu(x)
    return r * r
  }

  static func wkv7Ops(
    r: MLXArray, w: MLXArray, k: MLXArray, v: MLXArray, a: MLXArray, b: MLXArray,
    state: MLXArray?, numHeads: Int, headDim: Int
  ) -> (MLXArray, MLXArray) {
    let B = r.dim(0)
    let L = r.dim(1)
    var currentState = state ?? MLXArray.zeros([B, numHeads, headDim, headDim], dtype: r.dtype)
    var ys: [MLXArray] = []
    ys.reserveCapacity(L)
    for t in 0..<L {
      let rt = r[0..., t, 0..., 0...]
      let wt = w[0..., t, 0..., 0...]
      let kt = k[0..., t, 0..., 0...]
      let vt = v[0..., t, 0..., 0...]
      let at = a[0..., t, 0..., 0...]
      let bt = b[0..., t, 0..., 0...]

      let sab = matmul(matmul(currentState, at[.ellipsis, .newAxis]), bt[.ellipsis, .newAxis, 0...])
      currentState = currentState * wt[0..., 0..., .newAxis, 0...]
        + matmul(vt[.ellipsis, .newAxis], kt[.ellipsis, .newAxis, 0...])
        + sab
      let yt = matmul(currentState, rt[.ellipsis, .newAxis])
      ys.append(yt)
    }
    let y = stacked(ys, axis: 1).asType(r.dtype)
    return (y, currentState)
  }
}

private final class NativeRwkv7ChannelMixing: Module {
  @ModuleInfo(key: "key") var key: Linear
  @ModuleInfo(key: "value") var value: Linear
  @ParameterInfo(key: "x_k") var xK: MLXArray

  init(_ args: NativeRwkv7Configuration) {
    self._key.wrappedValue = Linear(args.hiddenSize, args.intermediateSize, bias: false)
    self._value.wrappedValue = Linear(args.intermediateSize, args.hiddenSize, bias: false)
    self._xK.wrappedValue = MLXArray.zeros([args.hiddenSize])
  }

  func callAsFunction(_ x: MLXArray, cache: NativeRecurrentArraysCache?) -> MLXArray {
    let L = x.dim(1)
    let state = cache?[2]
    let xPrev = NativeRwkv7Math.tokenShift(x, state: state)
    let xx = x + (xPrev - x) * xK
    if let cache {
      cache[2] = MLX.contiguous(x[0..., (L - 1)..., 0...])
    }
    return value(NativeRwkv7Math.relu2(key(xx)))
  }
}

private final class NativeRwkv7TimeMixing: Module {
  let layerIdx: Int
  let hiddenSize: Int
  let headDim: Int
  let numHeads: Int

  @ParameterInfo(key: "x_r") var xR: MLXArray
  @ParameterInfo(key: "x_w") var xW: MLXArray
  @ParameterInfo(key: "x_k") var xK: MLXArray
  @ParameterInfo(key: "x_v") var xV: MLXArray
  @ParameterInfo(key: "x_a") var xA: MLXArray
  @ParameterInfo(key: "x_g") var xG: MLXArray

  @ParameterInfo(key: "k_k") var kK: MLXArray
  @ParameterInfo(key: "k_a") var kA: MLXArray
  @ParameterInfo(key: "r_k") var rK: MLXArray

  @ModuleInfo(key: "r_proj") var rProj: Linear
  @ModuleInfo(key: "k_proj") var kProj: Linear
  @ModuleInfo(key: "v_proj") var vProj: Linear
  @ModuleInfo(key: "o_proj") var oProj: Linear

  @ModuleInfo(key: "g_norm") var gNorm: NativeRwkv7LayerNormPerHead

  @ModuleInfo(key: "w_lora") var wLora: NativeRwkv7LoRA
  @ModuleInfo(key: "v_lora") var vLora: NativeRwkv7LoRA?
  @ModuleInfo(key: "a_lora") var aLora: NativeRwkv7LoRA
  @ModuleInfo(key: "g_lora") var gLora: NativeRwkv7LoRA

  init(_ args: NativeRwkv7Configuration, layerIdx: Int) {
    self.layerIdx = layerIdx
    self.hiddenSize = args.hiddenSize
    self.headDim = args.headDim
    self.numHeads = hiddenSize / headDim

    self._xR.wrappedValue = MLXArray.zeros([1, 1, hiddenSize])
    self._xW.wrappedValue = MLXArray.zeros([1, 1, hiddenSize])
    self._xK.wrappedValue = MLXArray.zeros([1, 1, hiddenSize])
    self._xV.wrappedValue = MLXArray.zeros([1, 1, hiddenSize])
    self._xA.wrappedValue = MLXArray.zeros([1, 1, hiddenSize])
    self._xG.wrappedValue = MLXArray.zeros([1, 1, hiddenSize])

    self._kK.wrappedValue = MLXArray.zeros([numHeads, headDim])
    self._kA.wrappedValue = MLXArray.zeros([numHeads, headDim])
    self._rK.wrappedValue = MLXArray.zeros([numHeads, headDim])

    self._rProj.wrappedValue = Linear(hiddenSize, hiddenSize, bias: false)
    self._kProj.wrappedValue = Linear(hiddenSize, hiddenSize, bias: false)
    self._vProj.wrappedValue = Linear(hiddenSize, hiddenSize, bias: false)
    self._oProj.wrappedValue = Linear(hiddenSize, hiddenSize, bias: false)

    self._gNorm.wrappedValue = NativeRwkv7LayerNormPerHead(
      headDim: headDim, numHeads: numHeads, eps: 64e-5)

    self._wLora.wrappedValue = NativeRwkv7LoRA(
      inputDim: hiddenSize, outputDim: hiddenSize,
      lowRankDim: args.decayLowRankDim, bias: true, activation: .tanh)
    if layerIdx > 0 {
      self._vLora.wrappedValue = NativeRwkv7LoRA(
        inputDim: hiddenSize, outputDim: hiddenSize,
        lowRankDim: args.vLowRankDim, bias: true, activation: .identity)
    }
    self._aLora.wrappedValue = NativeRwkv7LoRA(
      inputDim: hiddenSize, outputDim: hiddenSize,
      lowRankDim: args.aLowRankDim, bias: true, activation: .identity)
    self._gLora.wrappedValue = NativeRwkv7LoRA(
      inputDim: hiddenSize, outputDim: hiddenSize,
      lowRankDim: args.gateLowRankDim, bias: false, activation: .sigmoid)
  }

  func callAsFunction(
    _ x: MLXArray, vFirst: MLXArray?, cache: NativeRecurrentArraysCache?
  ) -> (MLXArray, MLXArray) {
    let B = x.dim(0)
    let L = x.dim(1)
    let D = x.dim(2)

    let xPrev = NativeRwkv7Math.tokenShift(x, state: cache?[0])
    let xx = xPrev - x

    let xr = x + xx * xR
    let xw = x + xx * xW
    let xk = x + xx * xK
    let xv = x + xx * xV
    let xa = x + xx * xA
    let xg = x + xx * xG

    var key = kProj(xk).reshaped(B, L, numHeads, headDim)
    var value = vProj(xv).reshaped(B, L, numHeads, headDim)
    let receptance = rProj(xr).reshaped(B, L, numHeads, headDim)
    let iclr = sigmoid(aLora(xa)).reshaped(B, L, numHeads, headDim)
    let gate = gLora(xg)

    let nextVFirst: MLXArray
    if layerIdx == 0 {
      nextVFirst = value
    } else {
      let baseVFirst = vFirst ?? value
      let vv = sigmoid(vLora!(xv)).reshaped(B, L, numHeads, headDim)
      value = value + (baseVFirst - value) * vv
      nextVFirst = baseVFirst
    }

    let decaySig = sigmoid(wLora(xw).reshaped(B, L, numHeads, headDim)).asType(.float32)
    let decay = exp(Float(-0.606531) * decaySig).asType(receptance.dtype)
    let kk = NativeRwkv7Math.l2Norm(key * kK)
    key = key * (Float(1.0) + (iclr - Float(1.0)) * kA)
    let a = -kk
    let b = kk * iclr

    let (wkvOut, newState) = NativeRwkv7Math.wkv7Ops(
      r: receptance, w: decay, k: key, v: value, a: a, b: b,
      state: cache?[1], numHeads: numHeads, headDim: headDim
    )
    let normed = gNorm(wkvOut.reshaped(B, L, numHeads, headDim))
    let bonus = (receptance * key * rK).sum(axis: -1, keepDims: true) * value
    let combined = (normed + bonus).reshaped(B, L, D)

    if let cache {
      cache[0] = MLX.contiguous(x[0..., (L - 1)..., 0...])
      cache[1] = newState
    }

    return (oProj(combined * gate), nextVFirst)
  }
}

private final class NativeRwkv7Layer: Module {
  let layerIdx: Int
  @ModuleInfo(key: "pre_norm") var preNorm: LayerNorm?
  @ModuleInfo(key: "attn") var attn: NativeRwkv7TimeMixing
  @ModuleInfo(key: "ffn") var ffn: NativeRwkv7ChannelMixing
  @ModuleInfo(key: "attn_norm") var attnNorm: LayerNorm
  @ModuleInfo(key: "ffn_norm") var ffnNorm: LayerNorm

  init(_ args: NativeRwkv7Configuration, layerIdx: Int) {
    self.layerIdx = layerIdx
    if layerIdx == 0 {
      self._preNorm.wrappedValue = LayerNorm(dimensions: args.hiddenSize, eps: args.normEps)
    }
    self._attn.wrappedValue = NativeRwkv7TimeMixing(args, layerIdx: layerIdx)
    self._ffn.wrappedValue = NativeRwkv7ChannelMixing(args)
    self._attnNorm.wrappedValue = LayerNorm(dimensions: args.hiddenSize, eps: args.normEps)
    self._ffnNorm.wrappedValue = LayerNorm(dimensions: args.hiddenSize, eps: args.normEps)
  }

  func callAsFunction(
    _ x: MLXArray, vFirst: MLXArray?, cache: KVCache?
  ) -> (MLXArray, MLXArray) {
    let L = x.dim(1)
    let arrayCache = cache as? NativeRecurrentArraysCache
    var hidden = x
    if layerIdx == 0, let preNorm {
      hidden = preNorm(hidden)
    }
    let (attnOut, nextVFirst) = attn(attnNorm(hidden), vFirst: vFirst, cache: arrayCache)
    let h = hidden + attnOut
    let out = h + ffn(ffnNorm(h), cache: arrayCache)
    if let arrayCache {
      arrayCache.offset += L
    }
    return (out, nextVFirst)
  }
}

final class NativeRwkv7ModelInner: Module {
  @ModuleInfo(key: "embeddings") var embeddings: Embedding
  fileprivate let layers: [NativeRwkv7Layer]
  @ModuleInfo(key: "norm") var norm: LayerNorm

  init(_ args: NativeRwkv7Configuration) {
    self._embeddings.wrappedValue = Embedding(
      embeddingCount: args.vocabularySize, dimensions: args.hiddenSize)
    self.layers = (0..<args.numHiddenLayers).map { NativeRwkv7Layer(args, layerIdx: $0) }
    self._norm.wrappedValue = LayerNorm(dimensions: args.hiddenSize, eps: args.normEps)
  }

  func callAsFunction(_ inputs: MLXArray, cache: [KVCache]?) -> MLXArray {
    var x = embeddings(inputs)
    var vFirst: MLXArray? = nil
    for (idx, layer) in layers.enumerated() {
      let (nextX, nextVFirst) = layer(x, vFirst: vFirst, cache: cache?[idx])
      x = nextX
      vFirst = nextVFirst
    }
    return norm(x)
  }
}

final class NativeRwkv7Model: Module, LLMModel, KVCacheDimensionProvider, LoRAModel {
  let vocabularySize: Int
  let kvHeads: [Int]
  let args: NativeRwkv7Configuration
  let model: NativeRwkv7ModelInner
  @ModuleInfo(key: "lm_head") var lmHead: Linear?

  var loraLayers: [Module] { model.layers }

  init(_ args: NativeRwkv7Configuration) {
    self.args = args
    self.vocabularySize = args.vocabularySize
    self.kvHeads = Array(repeating: 0, count: args.numHiddenLayers)
    self.model = NativeRwkv7ModelInner(args)
    if !args.tieWordEmbeddings {
      self._lmHead.wrappedValue = Linear(args.hiddenSize, args.vocabularySize, bias: false)
    }
  }

  func callAsFunction(_ inputs: MLXArray, cache: [KVCache]?) -> MLXArray {
    let x = model(inputs, cache: cache)
    if let lmHead {
      return lmHead(x)
    }
    return model.embeddings.asLinear(x)
  }

  func sanitize(weights: [String: MLXArray]) -> [String: MLXArray] {
    let numHeads = args.hiddenSize / args.headDim
    var result: [String: MLXArray] = [:]
    result.reserveCapacity(weights.count)
    for (key, value) in weights {
      if args.tieWordEmbeddings && key == "lm_head.weight" { continue }
      if key.contains("k_k") || key.contains("k_a") || key.contains("g_norm") {
        result[key] = value.reshaped(numHeads, args.headDim)
      } else {
        result[key] = value
      }
    }
    return result
  }

  func newCache(parameters: GenerateParameters?) -> [KVCache] {
    (0..<args.numHiddenLayers).map { _ in NativeRecurrentArraysCache(size: 3) }
  }

  func cacheStatus(parameters: GenerateParameters?) throws -> KVCacheStatus {
    let planned: [KVCache] = (0..<args.numHiddenLayers).map { _ in ArraysCache(size: 3) }
    return KVCacheStatus(cache: planned, configuration: parameters?.kvCache, phase: .planned)
  }
}

enum NativeRwkv7ArchitectureRegistration {
  static func register() async {
    if await !LLMTypeRegistry.shared.contains("rwkv7") {
      await LLMTypeRegistry.shared.registerModelType("rwkv7") { data in
        let config = try JSONDecoder.json5().decode(NativeRwkv7Configuration.self, from: data)
        return NativeRwkv7Model(config)
      }
    }
  }
}
