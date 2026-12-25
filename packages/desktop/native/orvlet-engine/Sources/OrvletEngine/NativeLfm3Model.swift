// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Native MLX Swift implementation of LiquidAI LFM3 (`model_type: "lfm3"`,
// `specs/orvlet-engine-lfm3-gguf-row2459.md`):
// - Hybrid 24-layer stack mixing depthwise causal ShortConv (`conv`, L_cache=7),
//   head-gated global GQA (`full_attention`, partial RoPE over the first half of
//   head frequencies with full-head frequency spacing), and head-gated sliding-window
//   GQA (`sliding_attention`, window=256, rope_theta=10_000).
// - Optional sandwich RMSNorm (`post_operator_norm`, `post_ffn_norm`) when
//   `use_sandwich_norm` is true.
// - Weight sanitization unwraps `language_model.` prefixes (used by MLX-VLM / LiquidAI
//   LFM3 MLX checkpoints such as `LiquidAI--LFM3-1.7B-MLX-8bit`) and normalizes
//   depthwise conv1d layouts.

import Foundation
import MLX
import MLXLLM
import MLXLMCommon
import MLXNN

// MARK: - Registration

enum NativeLfm3ArchitectureRegistration {
  private static let registration = Task {
    if await !LLMTypeRegistry.shared.contains("lfm3") {
      await LLMTypeRegistry.shared.registerModelType("lfm3") { data in
        Lfm3Model(try Lfm3Configuration.decode(from: data))
      }
    }
    ChatConventionsRegistry.shared.register(Lfm3ConventionsResolver())
  }

  static func register() async { await registration.value }
}

private struct Lfm3ConventionsResolver: ChatConventionsResolving {
  func toolCallFormat(modelId: String, modelType: String) -> ToolCallFormat? {
    modelType.lowercased() == "lfm3" ? .qwen35 : nil
  }

  func reasoningConfig(modelId: String, modelType: String) -> ReasoningConfig? {
    modelType.lowercased() == "lfm3" ? .thinkTagsWithEnableThinking : nil
  }
}

// MARK: - Configuration

struct Lfm3Configuration: Equatable, Sendable {
  let vocabSize: Int
  let hiddenSize: Int
  let intermediateSize: Int
  let hiddenLayers: Int
  let attentionHeads: Int
  let kvHeads: Int
  let headDim: Int
  let normEps: Float
  let convBias: Bool
  let convLCache: Int
  let slidingWindow: Int
  let useSandwichNorm: Bool
  let tieWordEmbeddings: Bool
  let maxPositionEmbeddings: Int
  let layerTypes: [String]
  let fullRopeTheta: Float
  let fullPartialRotaryFactor: Float
  let slidingRopeTheta: Float
  let slidingPartialRotaryFactor: Float

  static func invalid(_ msg: String) -> CoreFailure { CoreFailure(code: "invalid_model", message: msg) }

  static func decode(from data: Data) throws -> Self {
    guard let root = try JSONSerialization.jsonObject(with: data) as? [String: Any] else {
      throw invalid("LFM3 config.json is not a JSON object.")
    }
    let c = (root["text_config"] as? [String: Any]) ?? root
    func reqInt(_ key: String) throws -> Int {
      guard let v = (c[key] as? Int) ?? (root[key] as? Int), v > 0 else {
        throw invalid("LFM3 config.json lacks positive '\(key)'.")
      }
      return v
    }
    func optInt(_ key: String) -> Int? { (c[key] as? Int) ?? (root[key] as? Int) }
    func optBool(_ key: String, _ fallback: Bool) -> Bool {
      (c[key] as? Bool) ?? (root[key] as? Bool) ?? fallback
    }
    func optFloat(_ dict: [String: Any]?, _ key: String, _ fallback: Float) -> Float {
      if let n = dict?[key] as? NSNumber, CFGetTypeID(n) != CFBooleanGetTypeID() { return n.floatValue }
      return fallback
    }

    let vocabSize = try reqInt("vocab_size")
    let hiddenSize = try reqInt("hidden_size")
    let intermediateSize = try reqInt("intermediate_size")
    let hiddenLayers = try reqInt("num_hidden_layers")
    let attentionHeads = try reqInt("num_attention_heads")
    let kvHeads = optInt("num_key_value_heads") ?? attentionHeads
    let headDim = optInt("head_dim") ?? (hiddenSize / max(1, attentionHeads))
    let normEps = optFloat(c, "norm_eps", optFloat(c, "rms_norm_eps", 1e-5))
    let convBias = optBool("conv_bias", false)
    let convLCache = optInt("conv_L_cache") ?? 7
    let slidingWindow = optInt("sliding_window") ?? 256
    let useSandwichNorm = optBool("use_sandwich_norm", true)
    let tieWordEmbeddings = optBool("tie_word_embeddings", true)
    let maxPositionEmbeddings = optInt("max_position_embeddings") ?? 262_144

    let defaultLayerTypes: [String] = [
      "conv", "conv", "full_attention", "conv", "sliding_attention", "conv",
      "full_attention", "conv", "sliding_attention", "conv", "full_attention", "conv",
      "sliding_attention", "conv", "full_attention", "conv", "sliding_attention", "conv",
      "full_attention", "conv", "sliding_attention", "conv", "full_attention", "conv",
    ]
    let layerTypes: [String]
    if let explicit = (c["layer_types"] as? [String]) ?? (root["layer_types"] as? [String]) {
      layerTypes = explicit
    } else if hiddenLayers <= defaultLayerTypes.count {
      layerTypes = Array(defaultLayerTypes.prefix(hiddenLayers))
    } else {
      throw invalid("LFM3 config.json must declare 'layer_types' for \(hiddenLayers) layers.")
    }

    let validTypes: Set<String> = ["conv", "full_attention", "sliding_attention"]
    guard layerTypes.count == hiddenLayers,
      layerTypes.allSatisfy(validTypes.contains),
      kvHeads > 0, attentionHeads.isMultiple(of: kvHeads),
      headDim > 0, headDim.isMultiple(of: 2),
      convLCache >= 1, slidingWindow >= 1
    else {
      throw invalid("LFM3 config.json has invalid layer_types, head geometry, conv_L_cache, or sliding_window.")
    }

    let ropeParams = (c["rope_parameters"] as? [String: Any]) ?? (root["rope_parameters"] as? [String: Any])
    let baseTheta = optFloat(ropeParams, "rope_theta", optFloat(c, "rope_theta", 1_000_000.0))
    let fullParams = (ropeParams?["full_attention"] as? [String: Any]) ?? ropeParams
    let slidingParams = (ropeParams?["sliding_attention"] as? [String: Any]) ?? ropeParams

    let fullRopeTheta = optFloat(fullParams, "rope_theta", baseTheta)
    let fullPartialRotaryFactor = optFloat(fullParams, "partial_rotary_factor", 0.5)
    let slidingRopeTheta = optFloat(slidingParams, "rope_theta", 10_000.0)
    let slidingPartialRotaryFactor = optFloat(slidingParams, "partial_rotary_factor", 1.0)

    let fullRotatedPairs = Int(fullPartialRotaryFactor * Float(headDim)) / 2
    let slidingRotatedPairs = Int(slidingPartialRotaryFactor * Float(headDim)) / 2
    guard (1...(headDim / 2)).contains(fullRotatedPairs),
      (1...(headDim / 2)).contains(slidingRotatedPairs)
    else {
      throw invalid("LFM3 config.json declares an invalid partial_rotary_factor.")
    }

    return Self(
      vocabSize: vocabSize,
      hiddenSize: hiddenSize,
      intermediateSize: intermediateSize,
      hiddenLayers: hiddenLayers,
      attentionHeads: attentionHeads,
      kvHeads: kvHeads,
      headDim: headDim,
      normEps: normEps,
      convBias: convBias,
      convLCache: convLCache,
      slidingWindow: slidingWindow,
      useSandwichNorm: useSandwichNorm,
      tieWordEmbeddings: tieWordEmbeddings,
      maxPositionEmbeddings: maxPositionEmbeddings,
      layerTypes: layerTypes,
      fullRopeTheta: fullRopeTheta,
      fullPartialRotaryFactor: fullPartialRotaryFactor,
      slidingRopeTheta: slidingRopeTheta,
      slidingPartialRotaryFactor: slidingPartialRotaryFactor
    )
  }
}

// MARK: - Partial-Frequency Fused RoPE

/// LFM3 partial RoPE rotates pairs `(j, j + head_dim/2)` for `j < rotatedPairs` using
/// full-head frequency spacing `theta^(-2j / head_dim)` and leaves the remaining pairs
/// unrotated (`inv_freq = 0`, i.e. period `+infinity` in `MLXFast.RoPE`).
private struct Lfm3RoPE {
  let headDim: Int
  let theta: Float
  let periods: MLXArray?

  init(headDim: Int, theta: Float, partialRotaryFactor: Float) {
    self.headDim = headDim
    self.theta = theta
    let half = headDim / 2
    let rotatedPairs = Int(partialRotaryFactor * Float(headDim)) / 2
    if rotatedPairs >= half {
      self.periods = nil
    } else {
      var values = [Float](repeating: .infinity, count: half)
      for i in 0..<rotatedPairs {
        values[i] = Float(pow(Double(theta), 2.0 * Double(i) / Double(headDim)))
      }
      self.periods = MLXArray(values)
    }
  }

  func callAsFunction(_ x: MLXArray, offset: Int) -> MLXArray {
    if let periods {
      return MLXFast.RoPE(
        x, dimensions: headDim, traditional: false, base: nil, scale: 1.0, offset: offset, freqs: periods
      )
    }
    return MLXFast.RoPE(
      x, dimensions: headDim, traditional: false, base: theta, scale: 1.0, offset: offset
    )
  }
}

// MARK: - Attention, ShortConv & MLP

private final class Lfm3Attention: Module {
  let numHeads: Int
  let kvHeads: Int
  let headDim: Int
  let scale: Float
  let isSliding: Bool

  @ModuleInfo(key: "q_proj") var qProj: Linear
  @ModuleInfo(key: "k_proj") var kProj: Linear
  @ModuleInfo(key: "v_proj") var vProj: Linear
  @ModuleInfo(key: "o_proj") var oProj: Linear
  @ModuleInfo(key: "gate_proj") var gateProj: Linear
  @ModuleInfo(key: "q_norm") var qNorm: RMSNorm
  @ModuleInfo(key: "k_norm") var kNorm: RMSNorm
  private let rope: Lfm3RoPE

  init(_ args: Lfm3Configuration, isSliding: Bool) {
    self.numHeads = args.attentionHeads
    self.kvHeads = args.kvHeads
    self.headDim = args.headDim
    self.scale = pow(Float(headDim), -0.5)
    self.isSliding = isSliding

    self._qProj.wrappedValue = Linear(args.hiddenSize, numHeads * headDim, bias: false)
    self._kProj.wrappedValue = Linear(args.hiddenSize, kvHeads * headDim, bias: false)
    self._vProj.wrappedValue = Linear(args.hiddenSize, kvHeads * headDim, bias: false)
    self._oProj.wrappedValue = Linear(numHeads * headDim, args.hiddenSize, bias: false)
    self._gateProj.wrappedValue = Linear(args.hiddenSize, numHeads, bias: false)
    self._qNorm.wrappedValue = RMSNorm(dimensions: headDim, eps: args.normEps)
    self._kNorm.wrappedValue = RMSNorm(dimensions: headDim, eps: args.normEps)
    self.rope = Lfm3RoPE(
      headDim: headDim,
      theta: isSliding ? args.slidingRopeTheta : args.fullRopeTheta,
      partialRotaryFactor: isSliding ? args.slidingPartialRotaryFactor : args.fullPartialRotaryFactor
    )
  }

  func callAsFunction(
    _ x: MLXArray, mask: MLXFast.ScaledDotProductAttentionMaskMode, cache: KVCache?
  ) -> MLXArray {
    let B = x.dim(0), L = x.dim(1)
    var q = qNorm(qProj(x).reshaped([B, L, numHeads, headDim])).transposed(0, 2, 1, 3)
    var k = kNorm(kProj(x).reshaped([B, L, kvHeads, headDim])).transposed(0, 2, 1, 3)
    let v = vProj(x).reshaped([B, L, kvHeads, headDim]).transposed(0, 2, 1, 3)

    let offset = cache?.offset ?? 0
    q = rope(q, offset: offset)
    k = rope(k, offset: offset)

    let attnOut = attentionWithCacheUpdate(
      queries: q, keys: k, values: v, cache: cache, scale: scale, mask: mask
    )
    .transposed(0, 2, 1, 3)

    let gate = sigmoid(gateProj(x))[.ellipsis, .newAxis]
    return oProj((attnOut * gate).reshaped([B, L, numHeads * headDim]))
  }
}

private final class Lfm3ShortConv: Module {
  let hiddenSize: Int
  let lCache: Int

  @ModuleInfo(key: "conv") var conv: Conv1d
  @ModuleInfo(key: "in_proj") var inProj: Linear
  @ModuleInfo(key: "out_proj") var outProj: Linear

  init(_ args: Lfm3Configuration) {
    self.hiddenSize = args.hiddenSize
    self.lCache = args.convLCache
    self._conv.wrappedValue = Conv1d(
      inputChannels: hiddenSize,
      outputChannels: hiddenSize,
      kernelSize: lCache,
      groups: hiddenSize,
      bias: args.convBias
    )
    self._inProj.wrappedValue = Linear(hiddenSize, 3 * hiddenSize, bias: args.convBias)
    self._outProj.wrappedValue = Linear(hiddenSize, hiddenSize, bias: args.convBias)
  }

  func callAsFunction(_ x: MLXArray, cache: MambaCache?) -> MLXArray {
    let bcx = inProj(x).split(parts: 3, axis: -1)
    let b = bcx[0], c = bcx[1], v = bcx[2]
    var bx = b * v

    let state = cache?[0] ?? MLXArray.zeros([bx.dim(0), lCache - 1, hiddenSize], dtype: bx.dtype)
    bx = concatenated([state, bx], axis: -2)
    if let cache {
      cache[0] = contiguous(bx[0..., (bx.dim(1) - (lCache - 1))..., 0...])
      cache.advance(v.dim(1))
    }

    let y = c * conv(bx)
    return outProj(y)
  }
}

private final class Lfm3MLP: Module, UnaryLayer {
  @ModuleInfo(key: "w1") var w1: Linear
  @ModuleInfo(key: "w2") var w2: Linear
  @ModuleInfo(key: "w3") var w3: Linear

  init(_ args: Lfm3Configuration) {
    self._w1.wrappedValue = Linear(args.hiddenSize, args.intermediateSize, bias: false)
    self._w2.wrappedValue = Linear(args.intermediateSize, args.hiddenSize, bias: false)
    self._w3.wrappedValue = Linear(args.hiddenSize, args.intermediateSize, bias: false)
  }

  func callAsFunction(_ x: MLXArray) -> MLXArray {
    w2(silu(w1(x)) * w3(x))
  }
}

// MARK: - Decoder Layer & Model

private final class Lfm3DecoderLayer: Module {
  let layerType: String
  var isAttentionLayer: Bool { layerType != "conv" }
  var isSlidingLayer: Bool { layerType == "sliding_attention" }

  @ModuleInfo(key: "self_attn") var attention: Lfm3Attention?
  @ModuleInfo(key: "conv") var conv: Lfm3ShortConv?
  @ModuleInfo(key: "feed_forward") var feedForward: Lfm3MLP
  @ModuleInfo(key: "operator_norm") var operatorNorm: RMSNorm
  @ModuleInfo(key: "post_operator_norm") var postOperatorNorm: RMSNorm?
  @ModuleInfo(key: "ffn_norm") var ffnNorm: RMSNorm
  @ModuleInfo(key: "post_ffn_norm") var postFfnNorm: RMSNorm?

  init(_ args: Lfm3Configuration, layerIdx: Int) {
    let kind = args.layerTypes[layerIdx]
    self.layerType = kind
    if kind == "conv" {
      self._conv.wrappedValue = Lfm3ShortConv(args)
    } else {
      self._attention.wrappedValue = Lfm3Attention(args, isSliding: kind == "sliding_attention")
    }
    self._feedForward.wrappedValue = Lfm3MLP(args)
    self._operatorNorm.wrappedValue = RMSNorm(dimensions: args.hiddenSize, eps: args.normEps)
    self._ffnNorm.wrappedValue = RMSNorm(dimensions: args.hiddenSize, eps: args.normEps)
    if args.useSandwichNorm {
      self._postOperatorNorm.wrappedValue = RMSNorm(dimensions: args.hiddenSize, eps: args.normEps)
      self._postFfnNorm.wrappedValue = RMSNorm(dimensions: args.hiddenSize, eps: args.normEps)
    }
  }

  func callAsFunction(
    _ x: MLXArray, mask: MLXFast.ScaledDotProductAttentionMaskMode, cache: KVCache?
  ) -> MLXArray {
    var opOut: MLXArray
    if let attention {
      opOut = attention(operatorNorm(x), mask: mask, cache: cache)
    } else {
      opOut = conv!(operatorNorm(x), cache: cache as? MambaCache)
    }
    if let postOperatorNorm { opOut = postOperatorNorm(opOut) }
    let h = x + opOut

    var ffnOut = feedForward(ffnNorm(h))
    if let postFfnNorm { ffnOut = postFfnNorm(ffnOut) }
    return h + ffnOut
  }
}

final class Lfm3ModelInner: Module {
  let args: Lfm3Configuration
  @ModuleInfo(key: "embed_tokens") var embedTokens: Embedding
  fileprivate let layers: [Lfm3DecoderLayer]
  @ModuleInfo(key: "embedding_norm") var embeddingNorm: RMSNorm
  private let firstFullIdx: Int?
  private let firstSlidingIdx: Int?

  init(_ args: Lfm3Configuration) {
    self.args = args
    self._embedTokens.wrappedValue = Embedding(embeddingCount: args.vocabSize, dimensions: args.hiddenSize)
    self.layers = (0..<args.hiddenLayers).map { Lfm3DecoderLayer(args, layerIdx: $0) }
    self._embeddingNorm.wrappedValue = RMSNorm(dimensions: args.hiddenSize, eps: args.normEps)
    self.firstFullIdx = self.layers.firstIndex(where: { $0.layerType == "full_attention" })
    self.firstSlidingIdx = self.layers.firstIndex(where: { $0.layerType == "sliding_attention" })
  }

  func callAsFunction(_ inputs: MLXArray, cache: [KVCache]? = nil) -> MLXArray {
    var h = embedTokens(inputs)
    let fullMask: MLXFast.ScaledDotProductAttentionMaskMode = firstFullIdx.map { idx in
      let c = (cache != nil && idx < cache!.count) ? cache![idx] : nil
      return createAttentionMask(h: h, cache: c)
    } ?? .none
    let slidingMask: MLXFast.ScaledDotProductAttentionMaskMode = firstSlidingIdx.map { idx in
      let c = (cache != nil && idx < cache!.count) ? cache![idx] : nil
      return createAttentionMask(h: h, cache: c, windowSize: args.slidingWindow)
    } ?? .none

    for (i, layer) in layers.enumerated() {
      let layerMask: MLXFast.ScaledDotProductAttentionMaskMode =
        layer.isSlidingLayer ? slidingMask : (layer.isAttentionLayer ? fullMask : .none)
      h = layer(h, mask: layerMask, cache: (cache != nil && i < cache!.count) ? cache![i] : nil)
    }
    return embeddingNorm(h)
  }
}

final class Lfm3Model: Module, LLMModel, KVCacheDimensionProvider, LoRAModel {
  let vocabularySize: Int
  let kvHeads: [Int]
  let model: Lfm3ModelInner
  @ModuleInfo(key: "lm_head") var lmHead: Linear?
  let configuration: Lfm3Configuration

  var loraLayers: [Module] { model.layers }
  var toolCallFormat: ToolCallFormat? { .qwen35 }
  var reasoningConfig: ReasoningConfig? { .thinkTagsWithEnableThinking }

  init(_ args: Lfm3Configuration) {
    self.configuration = args
    self.vocabularySize = args.vocabSize
    self.kvHeads = args.layerTypes.map { $0 == "conv" ? 0 : args.kvHeads }
    self.model = Lfm3ModelInner(args)
    if !args.tieWordEmbeddings {
      self._lmHead.wrappedValue = Linear(args.hiddenSize, args.vocabSize, bias: false)
    }
  }

  func callAsFunction(_ inputs: MLXArray, cache: [KVCache]?) -> MLXArray {
    let out = model(inputs, cache: cache)
    if let lmHead { return lmHead(out) }
    return model.embedTokens.asLinear(out)
  }

  func sanitize(weights: [String: MLXArray]) -> [String: MLXArray] {
    var sanitized: [String: MLXArray] = [:]
    sanitized.reserveCapacity(weights.count)
    for (rawName, rawParam) in weights {
      var name = rawName
      if name.hasPrefix("language_model.") {
        name = String(name.dropFirst("language_model.".count))
      }
      if name.hasPrefix("vision_tower.")
        || name.hasPrefix("vision_model.")
        || name.hasPrefix("multi_modal_projector.")
        || name.hasPrefix("audio_tower.")
        || name.contains("rotary_emb.inv_freq")
      {
        continue
      }
      if configuration.tieWordEmbeddings && name.hasPrefix("lm_head.") {
        continue
      }
      var param = rawParam
      if name.contains("conv.weight"), param.ndim == 3, param.dim(1) == 1, param.dim(2) > 1 {
        param = param.transposed(0, 2, 1)
      }
      sanitized[name] = param
    }
    return sanitized
  }

  func newCache(parameters: GenerateParameters?) throws -> [KVCache] {
    try configuration.layerTypes.map { kind in
      if kind == "conv" {
        return MambaCache()
      }
      return try makeHybridAttentionKVCache(
        parameters: parameters,
        slidingWindow: configuration.slidingWindow,
        usesSlidingWindow: kind == "sliding_attention"
      )
    }
  }
}
