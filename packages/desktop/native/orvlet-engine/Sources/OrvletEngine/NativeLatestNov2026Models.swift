// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Native MLX Swift implementations for the latest November 2026 open-weight models
// (`specs/orvlet-engine-nov2026-models.md`):
// - `aion_instruct` (`microsoft/Aion-1.0-Instruct-2.3B`, MIT): hybrid sliding/full GQA with per-head
//   Q/K RMSNorm and per-layer-type RoPE (YaRN full_attention + default sliding_attention).
// - `sensenova_loop` (`sensenova/SenseNova-Loop-9B`, Apache-2.0): shared-weight looped hybrid
//   linear/full attention decoder with per-visit independent cache slots and FP32 Sinkhorn mHC routing.
// - `maxwell_moe` (`maxwell-model/Maxwell-V1-Flash`, Apache-2.0): 45-layer learned block-sparse GQA + QK RMSNorm +
//   256-expert sigmoid-routed MoE (top-12, expert bias) with shared expert, 512K context.
// - `olala` (`OVHaiLLM/Olala-v1.0-mini-7A1B`, Apache-2.0): 36-layer hybrid Mamba-3 (`M`) + MLA (`V`)
//   MoE (256 experts top-6, 7/36 KV layers), 100K context.
// - `kimi_k3`, `kimi_k31` (`moonshotai/Kimi-K3.1-Pro`): Kimi K3 / K3.1 registration & conventions.

import Foundation
import MLX
import MLXLLM
import MLXLMCommon
import MLXNN

// MARK: - Registration

enum NativeLatestNov2026ArchitectureRegistration {
  static let supportedModelTypes: Set<String> = [
    "aion_instruct",
    "sensenova_loop",
    "maxwell_moe",
    "olala",
    "kimi_k3",
    "kimi_k31",
  ]

  private static let registration = Task {
    if await !LLMTypeRegistry.shared.contains("aion_instruct") {
      await LLMTypeRegistry.shared.registerModelType("aion_instruct") { data in
        AionInstructModel(try AionInstructConfiguration.decode(from: data))
      }
    }
    if await !LLMTypeRegistry.shared.contains("sensenova_loop") {
      await LLMTypeRegistry.shared.registerModelType("sensenova_loop") { data in
        SenseNovaLoopModel(try SenseNovaLoopConfiguration.decode(from: data))
      }
    }
    if await !LLMTypeRegistry.shared.contains("maxwell_moe") {
      await LLMTypeRegistry.shared.registerModelType("maxwell_moe") { data in
        MaxwellMoeModel(try MaxwellMoeConfiguration.decode(from: data))
      }
    }
    if await !LLMTypeRegistry.shared.contains("olala") {
      await LLMTypeRegistry.shared.registerModelType("olala") { data in
        OlalaModel(try OlalaConfiguration.decode(from: data))
      }
    }
    for kimiType in ["kimi_k3", "kimi_k31"] {
      if await !LLMTypeRegistry.shared.contains(kimiType) {
        await LLMTypeRegistry.shared.registerModelType(kimiType) { data in
          DeepseekV3Model(try KimiDeepseekV3Loader.decodeConfiguration(from: data))
        }
      }
    }
    ChatConventionsRegistry.shared.register(Nov2026ConventionsResolver())
  }

  static func register() async { await registration.value }
}

private struct Nov2026ConventionsResolver: ChatConventionsResolving {
  func toolCallFormat(modelId: String, modelType: String) -> ToolCallFormat? {
    switch modelType.lowercased() {
    case "kimi_k3", "kimi_k31": .kimiK2
    case "sensenova_loop": .qwen35
    case "olala", "maxwell_moe", "aion_instruct": .json
    default: nil
    }
  }

  func reasoningConfig(modelId: String, modelType: String) -> ReasoningConfig? {
    switch modelType.lowercased() {
    case "sensenova_loop", "kimi_k3", "kimi_k31":
      .thinkTagsWithEnableThinking
    case "olala":
      ReasoningConfig(
        startDelimiter: "<|channel_start|>analysis<|content|>",
        endDelimiter: "<|channel_end|>",
        promptStrategy: .templateFlag(key: "reasoning_effort", defaultOn: true),
        isSpecialToken: true,
        implicitEndDelimiters: [
          "<|channel_start|>final<|content|>",
          "<|channel_start|>tools<|content|>",
        ])
    default:
      nil
    }
  }
}

// MARK: - 1. Microsoft Aion-1.0-Instruct (`aion_instruct`)

struct AionInstructConfiguration: Equatable, Sendable {
  let hiddenSize: Int
  let intermediateSize: Int
  let hiddenLayers: Int
  let attentionHeads: Int
  let kvHeads: Int
  let headDim: Int
  let vocabSize: Int
  let maxPositionEmbeddings: Int
  let rmsNormEps: Float
  let tieWordEmbeddings: Bool
  let attentionBias: Bool
  let slidingWindow: Int
  let layerTypes: [String]
  let fullRopeTheta: Float
  let fullRopeScaling: [String: StringOrNumber]?
  let slidingRopeTheta: Float
  let slidingRopeScaling: [String: StringOrNumber]?

  static func invalid(_ msg: String) -> CoreFailure { CoreFailure(code: "invalid_model", message: msg) }

  static func decode(from data: Data) throws -> Self {
    guard let root = try JSONSerialization.jsonObject(with: data) as? [String: Any] else {
      throw invalid("Aion config.json is not a JSON object.")
    }
    let c = (root["text_config"] as? [String: Any]) ?? root
    func reqInt(_ key: String) throws -> Int {
      guard let v = (c[key] as? Int) ?? (root[key] as? Int), v > 0 else {
        throw invalid("Aion config.json lacks positive '\(key)'.")
      }
      return v
    }
    func floatVal(_ dict: [String: Any], _ key: String, default fallback: Float) -> Float {
      if let n = dict[key] as? NSNumber, CFGetTypeID(n) != CFBooleanGetTypeID() { return n.floatValue }
      return fallback
    }
    func decodeScaling(_ raw: [String: Any]?) -> [String: StringOrNumber]? {
      guard let raw, let rawData = try? JSONSerialization.data(withJSONObject: raw) else { return nil }
      return try? JSONDecoder.json5().decode([String: StringOrNumber].self, from: rawData)
    }

    let hiddenSize = try reqInt("hidden_size")
    let intermediateSize = try reqInt("intermediate_size")
    let hiddenLayers = try reqInt("num_hidden_layers")
    let attentionHeads = try reqInt("num_attention_heads")
    let kvHeads = (c["num_key_value_heads"] as? Int) ?? attentionHeads
    let headDim = (c["head_dim"] as? Int) ?? (hiddenSize / max(1, attentionHeads))
    let vocabSize = try reqInt("vocab_size")
    let maxPos = (c["max_position_embeddings"] as? Int) ?? 32_768
    let rmsNormEps = floatVal(c, "rms_norm_eps", default: 1e-6)
    let tieWordEmbeddings = (c["tie_word_embeddings"] as? Bool) ?? true
    let attentionBias = (c["attention_bias"] as? Bool) ?? false
    let slidingWindow = (c["sliding_window"] as? Int) ?? 2048
    let layerTypes = (c["layer_types"] as? [String]) ?? Array(repeating: "full_attention", count: hiddenLayers)
    guard layerTypes.count == hiddenLayers, attentionHeads.isMultiple(of: kvHeads), headDim > 0 else {
      throw invalid("Aion config.json has mismatched layer_types or invalid head geometry.")
    }

    let ropeParams = c["rope_parameters"] as? [String: Any]
    let fullParams = ropeParams?["full_attention"] as? [String: Any]
    let slidingParams = ropeParams?["sliding_attention"] as? [String: Any]
    let fallbackTheta = floatVal(c, "rope_theta", default: 32_000.0)

    return Self(
      hiddenSize: hiddenSize,
      intermediateSize: intermediateSize,
      hiddenLayers: hiddenLayers,
      attentionHeads: attentionHeads,
      kvHeads: kvHeads,
      headDim: headDim,
      vocabSize: vocabSize,
      maxPositionEmbeddings: maxPos,
      rmsNormEps: rmsNormEps,
      tieWordEmbeddings: tieWordEmbeddings,
      attentionBias: attentionBias,
      slidingWindow: slidingWindow,
      layerTypes: layerTypes,
      fullRopeTheta: fullParams.map { floatVal($0, "rope_theta", default: fallbackTheta) } ?? fallbackTheta,
      fullRopeScaling: decodeScaling(fullParams),
      slidingRopeTheta: slidingParams.map { floatVal($0, "rope_theta", default: fallbackTheta) } ?? fallbackTheta,
      slidingRopeScaling: decodeScaling(slidingParams)
    )
  }
}

private final class AionInstructAttention: Module {
  let numHeads: Int
  let numKVHeads: Int
  let headDim: Int
  let scale: Float
  let isSliding: Bool
  let slidingWindow: Int

  @ModuleInfo(key: "q_proj") var qProj: Linear
  @ModuleInfo(key: "k_proj") var kProj: Linear
  @ModuleInfo(key: "v_proj") var vProj: Linear
  @ModuleInfo(key: "o_proj") var oProj: Linear
  @ModuleInfo(key: "q_norm") var qNorm: RMSNorm
  @ModuleInfo(key: "k_norm") var kNorm: RMSNorm
  let rope: RoPELayer

  init(_ args: AionInstructConfiguration, layerIdx: Int) {
    self.numHeads = args.attentionHeads
    self.numKVHeads = args.kvHeads
    self.headDim = args.headDim
    self.scale = Float(1.0 / sqrt(Double(headDim)))
    self.isSliding = args.layerTypes[layerIdx] == "sliding_attention"
    self.slidingWindow = args.slidingWindow

    self._qProj.wrappedValue = Linear(args.hiddenSize, numHeads * headDim, bias: args.attentionBias)
    self._kProj.wrappedValue = Linear(args.hiddenSize, numKVHeads * headDim, bias: args.attentionBias)
    self._vProj.wrappedValue = Linear(args.hiddenSize, numKVHeads * headDim, bias: args.attentionBias)
    self._oProj.wrappedValue = Linear(numHeads * headDim, args.hiddenSize, bias: args.attentionBias)
    self._qNorm.wrappedValue = RMSNorm(dimensions: headDim, eps: args.rmsNormEps)
    self._kNorm.wrappedValue = RMSNorm(dimensions: headDim, eps: args.rmsNormEps)
    self.rope = initializeRope(
      dims: headDim,
      base: isSliding ? args.slidingRopeTheta : args.fullRopeTheta,
      traditional: false,
      scalingConfig: isSliding ? args.slidingRopeScaling : args.fullRopeScaling,
      maxPositionEmbeddings: args.maxPositionEmbeddings
    )
  }

  func callAsFunction(
    _ x: MLXArray, mask: MLXFast.ScaledDotProductAttentionMaskMode, cache: KVCache?
  ) -> MLXArray {
    let B = x.dim(0), L = x.dim(1)
    var q = qNorm(qProj(x).reshaped([B, L, numHeads, headDim])).transposed(0, 2, 1, 3)
    var k = kNorm(kProj(x).reshaped([B, L, numKVHeads, headDim])).transposed(0, 2, 1, 3)
    let v = vProj(x).reshaped([B, L, numKVHeads, headDim]).transposed(0, 2, 1, 3)
    let offset = cache?.ropeOffset ?? .scalar(0)
    q = applyRotaryPosition(rope, to: q, offset: offset)
    k = applyRotaryPosition(rope, to: k, offset: offset)
    let out = attentionWithCacheUpdate(queries: q, keys: k, values: v, cache: cache, scale: scale, mask: mask)
    return oProj(out.transposed(0, 2, 1, 3).reshaped([B, L, -1]))
  }
}

private final class AionInstructMLP: Module, UnaryLayer {
  @ModuleInfo(key: "gate_proj") var gateProj: Linear
  @ModuleInfo(key: "up_proj") var upProj: Linear
  @ModuleInfo(key: "down_proj") var downProj: Linear

  init(_ args: AionInstructConfiguration) {
    self._gateProj.wrappedValue = Linear(args.hiddenSize, args.intermediateSize, bias: false)
    self._upProj.wrappedValue = Linear(args.hiddenSize, args.intermediateSize, bias: false)
    self._downProj.wrappedValue = Linear(args.intermediateSize, args.hiddenSize, bias: false)
  }

  func callAsFunction(_ x: MLXArray) -> MLXArray {
    downProj(silu(gateProj(x)) * upProj(x))
  }
}

private final class AionInstructDecoderLayer: Module {
  let isSliding: Bool
  @ModuleInfo(key: "self_attn") var selfAttn: AionInstructAttention
  let mlp: AionInstructMLP
  @ModuleInfo(key: "input_layernorm") var inputLayerNorm: RMSNorm
  @ModuleInfo(key: "post_attention_layernorm") var postAttentionLayerNorm: RMSNorm

  init(_ args: AionInstructConfiguration, layerIdx: Int) {
    self.isSliding = args.layerTypes[layerIdx] == "sliding_attention"
    self._selfAttn.wrappedValue = AionInstructAttention(args, layerIdx: layerIdx)
    self.mlp = AionInstructMLP(args)
    self._inputLayerNorm.wrappedValue = RMSNorm(dimensions: args.hiddenSize, eps: args.rmsNormEps)
    self._postAttentionLayerNorm.wrappedValue = RMSNorm(dimensions: args.hiddenSize, eps: args.rmsNormEps)
  }

  func callAsFunction(
    _ x: MLXArray, mask: MLXFast.ScaledDotProductAttentionMaskMode, cache: KVCache?
  ) -> MLXArray {
    var h = x + selfAttn(inputLayerNorm(x), mask: mask, cache: cache)
    h = h + mlp(postAttentionLayerNorm(h))
    return h
  }
}

private final class AionInstructInnerModel: Module {
  let args: AionInstructConfiguration
  @ModuleInfo(key: "embed_tokens") var embedTokens: Embedding
  fileprivate let layers: [AionInstructDecoderLayer]
  let norm: RMSNorm

  init(_ args: AionInstructConfiguration) {
    self.args = args
    self._embedTokens.wrappedValue = Embedding(embeddingCount: args.vocabSize, dimensions: args.hiddenSize)
    self.layers = (0 ..< args.hiddenLayers).map { AionInstructDecoderLayer(args, layerIdx: $0) }
    self.norm = RMSNorm(dimensions: args.hiddenSize, eps: args.rmsNormEps)
  }

  func callAsFunction(_ inputs: MLXArray, cache: [KVCache]? = nil) -> MLXArray {
    var h = embedTokens(inputs)
    let firstFullIdx = layers.firstIndex(where: { !$0.isSliding })
    let firstSlidingIdx = layers.firstIndex(where: { $0.isSliding })
    let fullMask = createAttentionMask(h: h, cache: firstFullIdx.flatMap { idx in cache.flatMap { idx < $0.count ? $0[idx] : nil } })
    let slidingMask = createAttentionMask(
      h: h,
      cache: firstSlidingIdx.flatMap { idx in cache.flatMap { idx < $0.count ? $0[idx] : nil } },
      windowSize: args.slidingWindow
    )
    for (idx, layer) in layers.enumerated() {
      let c = cache != nil && idx < cache!.count ? cache![idx] : nil
      h = layer(h, mask: layer.isSliding ? slidingMask : fullMask, cache: c)
    }
    return norm(h)
  }
}

final class AionInstructModel: Module, LLMModel, KVCacheDimensionProvider {
  let args: AionInstructConfiguration
  let kvHeads: [Int]
  @ModuleInfo(key: "model") private var model: AionInstructInnerModel
  @ModuleInfo(key: "lm_head") var lmHead: Linear?

  init(_ args: AionInstructConfiguration) {
    self.args = args
    self.kvHeads = Array(repeating: args.kvHeads, count: args.hiddenLayers)
    self._model.wrappedValue = AionInstructInnerModel(args)
    self._lmHead.wrappedValue = args.tieWordEmbeddings ? nil : Linear(args.hiddenSize, args.vocabSize, bias: false)
  }

  var loraLayers: [Module] { model.layers }

  func callAsFunction(_ inputs: MLXArray, cache: [KVCache]?) -> MLXArray {
    let hidden = model(inputs, cache: cache)
    if let lmHead { return lmHead(hidden) }
    return model.embedTokens.asLinear(hidden)
  }

  func newCache(parameters: GenerateParameters?) -> [KVCache] {
    args.layerTypes.map { kind in
      kind == "sliding_attention" ? RotatingKVCache(maxSize: args.slidingWindow) : KVCacheSimple()
    }
  }

  func sanitize(weights: [String: MLXArray]) -> [String: MLXArray] {
    var out = weights
    if args.tieWordEmbeddings { out.removeValue(forKey: "lm_head.weight") }
    return out
  }
}

// SenseNova-Loop-9B (`sensenova_loop`) lives in `NativeSenseNovaLoopModel.swift`.
// OVHai Olala v1.0 Mini 7A1B (`olala`) lives in `NativeOlalaModel.swift`.
