// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import MLXLLM
import MLXLMCommon
import MLXNN
import MLXVLM

/// Registers popular local MLX text/vision families and native Swift architecture ports whose checkpoints
/// exist in the ecosystem but were absent from the pinned `mlx-swift-lm` type tables:
/// - `ministral3` (Mistral3TextModel + Mistral3VLM when `vision_config` is present)
/// - `kimi_k2` and `kimi_k25` (DeepseekV3 backbone with `.kimiK2` tool-call convention)
/// - `cohere2` and `cohere2_moe` (Command A / North-Mini-Code parallel sliding+NoPE architecture)
/// - `hunyuan` and `hunyuan_v1_moe` (dense and sparse Hunyuan decoders with per-layer list/bool config tolerance)
/// - `seed_oss` (ByteDance Seed-OSS GQA decoder)
/// - `glm4v` (GLM-4.5V / GLM-4.6V VLM with interpolated 2D vision embeddings, `post_conv_layernorm`, M-RoPE, and `.glm4` tools)
enum NativePopularModelFamiliesRegistration {
  private static let registration = Task {
    if await !LLMTypeRegistry.shared.contains("ministral3") {
      await LLMTypeRegistry.shared.registerModelType("ministral3") { data in
        let configuration = try JSONDecoder.json5().decode(Mistral3TextConfiguration.self, from: data)
        return Mistral3TextModel(configuration)
      }
    }
    if await !VLMTypeRegistry.shared.contains("ministral3") {
      await VLMTypeRegistry.shared.registerModelType("ministral3") { data in
        let configuration = try JSONDecoder.json5().decode(Mistral3VLMConfiguration.self, from: data)
        return Mistral3VLM(configuration)
      }
    }

    for kimiType in ["kimi_k2", "kimi_k25"] {
      if await !LLMTypeRegistry.shared.contains(kimiType) {
        await LLMTypeRegistry.shared.registerModelType(kimiType) { data in
          DeepseekV3Model(try KimiDeepseekV3Loader.decodeConfiguration(from: data))
        }
      }
    }
    ChatConventionsRegistry.shared.register(KimiK2ConventionsResolver())

    for cohereType in ["cohere2", "cohere2_moe"] {
      if await !LLMTypeRegistry.shared.contains(cohereType) {
        await LLMTypeRegistry.shared.registerModelType(cohereType) { data in
          Cohere2Model(try JSONDecoder.json5().decode(Cohere2Configuration.self, from: data))
        }
      }
    }

    for hunyuanType in ["hunyuan", "hunyuan_v1_moe"] {
      if await !LLMTypeRegistry.shared.contains(hunyuanType) {
        await LLMTypeRegistry.shared.registerModelType(hunyuanType) { data in
          HunyuanFlexibleModel(try JSONDecoder.json5().decode(HunyuanFlexibleConfiguration.self, from: data))
        }
      }
    }

    if await !LLMTypeRegistry.shared.contains("seed_oss") {
      await LLMTypeRegistry.shared.registerModelType("seed_oss") { data in
        SeedOSSModel(try JSONDecoder.json5().decode(SeedOSSConfiguration.self, from: data))
      }
    }

    if await !LLMTypeRegistry.shared.contains("iquestloopcoder") {
      await LLMTypeRegistry.shared.registerModelType("iquestloopcoder") { data in
        IQuestLoopCoderModel(try JSONDecoder.json5().decode(IQuestLoopCoderConfiguration.self, from: data))
      }
    }

    await registerGlmAndMiMo(in: LLMTypeRegistry.shared)

    if await !VLMTypeRegistry.shared.contains("glm4v") {
      await VLMTypeRegistry.shared.registerModelType("glm4v") { data in
        Glm4vVLM(try JSONDecoder.json5().decode(Glm4vConfiguration.self, from: data))
      }
    }
    ChatConventionsRegistry.shared.register(Glm4vConventionsResolver())
    ChatConventionsRegistry.shared.register(BailingHybridConventionsResolver())
    await NativeMiniMaxM2ArchitectureRegistration.register()
    await NativeLagunaArchitectureRegistration.register()
    await NativeHy4FlashArchitectureRegistration.register()
    await NativeInklingArchitectureRegistration.register()
    await NativeInkling2VisionRegistration.register()
    await NativeLatestNov2026ArchitectureRegistration.register()
    await NativeLfm3ArchitectureRegistration.register()
    await NativeGlm4vMoeArchitectureRegistration.register()
    await NativeDeepSeekVisionArchitectureRegistration.register()
    await NativeInternVLArchitectureRegistration.register()
    await NativeRaon1Registration.register()
    await NativeErnie55MoeArchitectureRegistration.register()
    await NativeMambaArchitectureRegistration.register()
    await NativeOlmoHybridArchitectureRegistration.register()
    await NativeRecurrentGemmaArchitectureRegistration.register()
    await NativeRwkv7ArchitectureRegistration.register()
    await NativeBailingLing3ArchitectureRegistration.register()
    await NativeLlama4ArchitectureRegistration.register()
    await NativeMistral4ArchitectureRegistration.register()
    await NativeLongTailLLMArchitectureRegistration.register()
  }

  static func registerGlmAndMiMo(in registry: ModelTypeRegistry<LanguageModel>) async {
    if await !registry.contains("glm_moe_dsa") {
      await registry.registerModelType("glm_moe_dsa") { data in
        try NativeGlmDSAModel(NativeGlmDSAConfiguration(data: data))
      }
    }

    if await !registry.contains("glm4_moe_lite") {
      await registry.registerModelType("glm4_moe_lite") { data in
        NativeGLM4MoELiteModel(try JSONDecoder.json5().decode(NativeGLM4MoELiteConfiguration.self, from: data))
      }
    }

    // `mimo_v2_flash` intentionally overrides upstream mlx-swift-lm's `MiMoV2FlashModel` so Orvlet's
    // validated `NativeMiMoV2FlashModel` (row #2526 asymmetric K/V dims, attention_value_scale, and
    // hybrid full/SWA caches) always handles `mimo_v2_flash` checkpoints.
    await registry.registerModelType("mimo_v2_flash") { data in
      NativeMiMoV2FlashModel(try JSONDecoder.json5().decode(NativeMiMoV2FlashConfiguration.self, from: data))
    }
  }

  static func registerAll() async { await registration.value }
}

// MARK: - inclusionAI Ling 3.x / Ring (bailing_hybrid, bailing_moe_linear, bailing_moe_v3) Conventions

private struct BailingHybridConventionsResolver: ChatConventionsResolving {
  func toolCallFormat(modelId: String, modelType: String) -> ToolCallFormat? {
    NativeBailingConfiguration.supportedModelTypes.contains(modelType.lowercased()) ? .glm4 : nil
  }

  func reasoningConfig(modelId: String, modelType: String) -> ReasoningConfig? {
    NativeBailingConfiguration.supportedModelTypes.contains(modelType.lowercased())
      ? .thinkTagsWithEnableThinking : nil
  }
}

// MARK: - Kimi K2 / K2.5 Conventions & Config Normalization

private struct KimiK2ConventionsResolver: ChatConventionsResolving {
  func toolCallFormat(modelId: String, modelType: String) -> ToolCallFormat? {
    let lower = modelType.lowercased()
    guard lower == "kimi_k2" || lower == "kimi_k25" else { return nil }
    return .kimiK2
  }
}

enum KimiDeepseekV3Loader {
  static func decodeConfiguration(from data: Data) throws -> DeepseekV3Configuration {
    guard var object = try JSONSerialization.jsonObject(with: data) as? [String: Any] else {
      return try JSONDecoder.json5().decode(DeepseekV3Configuration.self, from: data)
    }
    if let text = object["text_config"] as? [String: Any] {
      var merged = text
      for key in [
        "vocab_size", "max_position_embeddings", "rope_theta", "rms_norm_eps",
        "attention_bias", "routed_scaling_factor", "norm_topk_prob", "moe_layer_freq",
        "first_k_dense_replace", "n_shared_experts", "n_routed_experts",
        "num_experts_per_tok", "moe_intermediate_size", "q_lora_rank", "kv_lora_rank",
        "qk_rope_head_dim", "qk_nope_head_dim", "v_head_dim",
      ] where merged[key] == nil {
        if let value = object[key] { merged[key] = value }
      }
      object = merged
    }
    if object["num_key_value_heads"] == nil, let heads = object["num_attention_heads"] {
      object["num_key_value_heads"] = heads
    }
    if object["routed_scaling_factor"] == nil || object["routed_scaling_factor"] is Bool {
      object["routed_scaling_factor"] = 1.0
    }
    if object["q_lora_rank"] == nil || object["q_lora_rank"] is NSNull {
      object["q_lora_rank"] = 1536
    }
    if object["norm_topk_prob"] == nil { object["norm_topk_prob"] = true }
    if object["moe_layer_freq"] == nil { object["moe_layer_freq"] = 1 }
    if object["first_k_dense_replace"] == nil { object["first_k_dense_replace"] = 1 }
    if object["rms_norm_eps"] == nil { object["rms_norm_eps"] = 1e-5 }
    if object["rope_theta"] == nil { object["rope_theta"] = 50_000.0 }
    if object["attention_bias"] == nil { object["attention_bias"] = false }
    if object["max_position_embeddings"] == nil { object["max_position_embeddings"] = 131_072 }
    if object["intermediate_size"] == nil, let moe = object["moe_intermediate_size"] {
      object["intermediate_size"] = moe
    }
    let normalized = try JSONSerialization.data(withJSONObject: object)
    return try JSONDecoder.json5().decode(DeepseekV3Configuration.self, from: normalized)
  }
}

// MARK: - Shared JSON & MoE Helpers

private enum ConfigJSONHelpers {
  static func decodeScalarOrFirstInt(_ container: KeyedDecodingContainer<AnyCodingKey>, key: AnyCodingKey) -> Int? {
    if let value = try? container.decodeIfPresent(Int.self, forKey: key) { return value }
    if let array = try? container.decodeIfPresent([Int].self, forKey: key) { return array.first }
    return nil
  }

  static func decodeFloatIgnoringBool(_ container: KeyedDecodingContainer<AnyCodingKey>, key: AnyCodingKey) -> Float? {
    if let value = try? container.decodeIfPresent(Float.self, forKey: key) { return value }
    if let value = try? container.decodeIfPresent(Int.self, forKey: key) { return Float(value) }
    return nil
  }

  static func stackUnfusedExperts(
    weights: [String: MLXArray],
    numLayers: Int,
    numExperts: Int
  ) -> [String: MLXArray] {
    var result = weights
    for layer in 0..<numLayers {
      let prefix = "model.layers.\(layer).mlp."
      for proj in ["gate_proj", "up_proj", "down_proj"] {
        for suffix in ["weight", "scales", "biases"] {
          let firstKey = "\(prefix)experts.0.\(proj).\(suffix)"
          guard result[firstKey] != nil else { continue }
          var stacked: [MLXArray] = []
          stacked.reserveCapacity(numExperts)
          for expert in 0..<numExperts {
            let key = "\(prefix)experts.\(expert).\(proj).\(suffix)"
            if let tensor = result.removeValue(forKey: key) {
              stacked.append(tensor)
            }
          }
          if stacked.count == numExperts {
            result["\(prefix)switch_mlp.\(proj).\(suffix)"] = MLX.stacked(stacked, axis: 0)
          }
        }
      }
    }
    return result
  }
}

struct AnyCodingKey: CodingKey {
  var stringValue: String
  var intValue: Int? { nil }
  init?(stringValue: String) { self.stringValue = stringValue }
  init?(intValue: Int) { nil }
  init(_ value: String) { self.stringValue = value }
}

// MARK: - Cohere2 & Cohere2-MoE

struct Cohere2Configuration: Codable, Sendable {
  let hiddenSize: Int
  let hiddenLayers: Int
  let intermediateSize: Int
  let prefixDenseIntermediateSize: Int?
  let firstKDenseReplace: Int
  let prefixDenseSlidingWindowPattern: Int
  let mlpLayerTypes: [String]
  let attentionHeads: Int
  let kvHeads: Int
  let headDim: Int
  let layerNormEps: Float
  let rmsNormEps: Float?
  let logitScale: Float
  let vocabularySize: Int
  let ropeTheta: Float
  let ropeTraditional: Bool
  let ropeScaling: [String: StringOrNumber]?
  let layerTypes: [String]
  let slidingWindow: Int?
  let attentionBias: Bool
  let tieWordEmbeddings: Bool
  let useParallelBlock: Bool
  let numExperts: Int
  let numExpertsPerTok: Int
  let numSharedExperts: Int
  let expertSelectionFn: String
  let sharedExpertCombinationStrategy: String
  let normTopkProb: Bool
  let maxPositionEmbeddings: Int

  init(from decoder: Decoder) throws {
    let top = try decoder.container(keyedBy: AnyCodingKey.self)
    let c: KeyedDecodingContainer<AnyCodingKey> = top.contains(AnyCodingKey("text_config"))
      ? try top.nestedContainer(keyedBy: AnyCodingKey.self, forKey: AnyCodingKey("text_config"))
      : top

    hiddenSize = try c.decode(Int.self, forKey: AnyCodingKey("hidden_size"))
    hiddenLayers = try c.decode(Int.self, forKey: AnyCodingKey("num_hidden_layers"))
    intermediateSize = try c.decode(Int.self, forKey: AnyCodingKey("intermediate_size"))
    prefixDenseIntermediateSize = try c.decodeIfPresent(Int.self, forKey: AnyCodingKey("prefix_dense_intermediate_size"))
    firstKDenseReplace = try c.decodeIfPresent(Int.self, forKey: AnyCodingKey("first_k_dense_replace")) ?? 0
    prefixDenseSlidingWindowPattern = try c.decodeIfPresent(Int.self, forKey: AnyCodingKey("prefix_dense_sliding_window_pattern")) ?? 1
    attentionHeads = try c.decode(Int.self, forKey: AnyCodingKey("num_attention_heads"))
    kvHeads = try c.decodeIfPresent(Int.self, forKey: AnyCodingKey("num_key_value_heads")) ?? attentionHeads
    headDim = try c.decodeIfPresent(Int.self, forKey: AnyCodingKey("head_dim")) ?? (hiddenSize / attentionHeads)
    rmsNormEps = try c.decodeIfPresent(Float.self, forKey: AnyCodingKey("rms_norm_eps"))
    layerNormEps = try c.decodeIfPresent(Float.self, forKey: AnyCodingKey("layer_norm_eps")) ?? rmsNormEps ?? 1e-5
    logitScale = try c.decodeIfPresent(Float.self, forKey: AnyCodingKey("logit_scale")) ?? 1.0
    if let vocab = try c.decodeIfPresent(Int.self, forKey: AnyCodingKey("vocab_size")) {
      vocabularySize = vocab
    } else {
      vocabularySize = try top.decode(Int.self, forKey: AnyCodingKey("vocab_size"))
    }
    ropeTheta = try c.decodeIfPresent(Float.self, forKey: AnyCodingKey("rope_theta")) ?? 50_000.0
    ropeTraditional = try c.decodeIfPresent(Bool.self, forKey: AnyCodingKey("rope_traditional")) ?? true
    ropeScaling = try c.decodeIfPresent([String: StringOrNumber].self, forKey: AnyCodingKey("rope_scaling"))
    slidingWindow = try c.decodeIfPresent(Int.self, forKey: AnyCodingKey("sliding_window"))
    let pattern = try c.decodeIfPresent(Int.self, forKey: AnyCodingKey("sliding_window_pattern"))
    attentionBias = try c.decodeIfPresent(Bool.self, forKey: AnyCodingKey("attention_bias")) ?? false
    tieWordEmbeddings = try c.decodeIfPresent(Bool.self, forKey: AnyCodingKey("tie_word_embeddings")) ?? true
    useParallelBlock = try c.decodeIfPresent(Bool.self, forKey: AnyCodingKey("use_parallel_block")) ?? true
    numExperts = try c.decodeIfPresent(Int.self, forKey: AnyCodingKey("num_experts")) ?? 0
    numExpertsPerTok = try c.decodeIfPresent(Int.self, forKey: AnyCodingKey("num_experts_per_tok")) ?? 1
    numSharedExperts = try c.decodeIfPresent(Int.self, forKey: AnyCodingKey("num_shared_experts")) ?? 0
    expertSelectionFn = try c.decodeIfPresent(String.self, forKey: AnyCodingKey("expert_selection_fn")) ?? "softmax"
    sharedExpertCombinationStrategy = try c.decodeIfPresent(String.self, forKey: AnyCodingKey("shared_expert_combination_strategy")) ?? "average"
    normTopkProb = try c.decodeIfPresent(Bool.self, forKey: AnyCodingKey("norm_topk_prob")) ?? true
    maxPositionEmbeddings = try c.decodeIfPresent(Int.self, forKey: AnyCodingKey("max_position_embeddings")) ?? 131_072

    let firstK = firstKDenseReplace
    let prefixPattern = max(1, prefixDenseSlidingWindowPattern)
    if let explicitMlp = try c.decodeIfPresent([String].self, forKey: AnyCodingKey("mlp_layer_types")),
       explicitMlp.count == hiddenLayers {
      mlpLayerTypes = explicitMlp
    } else if numExperts > 1 {
      mlpLayerTypes = (0..<hiddenLayers).map { $0 < firstK ? "dense" : "moe" }
    } else {
      mlpLayerTypes = Array(repeating: "dense", count: hiddenLayers)
    }

    if let explicit = try c.decodeIfPresent([String].self, forKey: AnyCodingKey("layer_types")),
       explicit.count == hiddenLayers {
      layerTypes = explicit
    } else if numExperts > 1, let pattern, pattern > 0, slidingWindow != nil {
      // Mirrors Cohere2MoeConfig.__post_init__: dense prefix uses prefix_dense_sliding_window_pattern;
      // MoE suffix restarts its sliding_window_pattern index after first_k_dense_replace.
      layerTypes = (0..<hiddenLayers).map { index in
        if index < firstK {
          return ((index + 1) % prefixPattern != 0) ? "sliding_attention" : "full_attention"
        }
        let moeIndex = index - firstK
        return ((moeIndex + 1) % pattern != 0) ? "sliding_attention" : "full_attention"
      }
    } else if let pattern, pattern > 1, slidingWindow != nil {
      layerTypes = (0..<hiddenLayers).map { ($0 + 1) % pattern == 0 ? "full_attention" : "sliding_attention" }
    } else {
      layerTypes = Array(repeating: slidingWindow != nil ? "sliding_attention" : "full_attention", count: hiddenLayers)
    }
  }
}

private final class Cohere2Attention: Module {
  let args: Cohere2Configuration
  let useSliding: Bool
  let useRoPE: Bool
  let scale: Float

  @ModuleInfo(key: "q_proj") var wq: Linear
  @ModuleInfo(key: "k_proj") var wk: Linear
  @ModuleInfo(key: "v_proj") var wv: Linear
  @ModuleInfo(key: "o_proj") var wo: Linear

  let rope: RoPELayer

  init(_ args: Cohere2Configuration, useSliding: Bool, forceRoPE: Bool = false) {
    self.args = args
    self.useSliding = useSliding
    // Hybrid sliding+full Cohere2 models apply RoPE on sliding layers and NoPE on global layers,
    // except Cohere2-MoE dense prefix layers with prefix_dense_sliding_window_pattern == 1
    // (transformers modeling_cohere2_moe.py & llama.cpp cohere2moe.cpp) which force RoPE.
    self.useRoPE = useSliding || forceRoPE || args.slidingWindow == nil
    let headDim = args.headDim
    self.scale = pow(Float(headDim), -0.5)
    self._wq.wrappedValue = Linear(args.hiddenSize, args.attentionHeads * headDim, bias: args.attentionBias)
    self._wk.wrappedValue = Linear(args.hiddenSize, args.kvHeads * headDim, bias: args.attentionBias)
    self._wv.wrappedValue = Linear(args.hiddenSize, args.kvHeads * headDim, bias: args.attentionBias)
    self._wo.wrappedValue = Linear(args.attentionHeads * headDim, args.hiddenSize, bias: args.attentionBias)
    self.rope = initializeRope(
      dims: headDim,
      base: args.ropeTheta,
      traditional: args.ropeTraditional,
      scalingConfig: args.ropeScaling,
      maxPositionEmbeddings: args.maxPositionEmbeddings
    )
  }

  func callAsFunction(_ x: MLXArray, mask: MLXFast.ScaledDotProductAttentionMaskMode, cache: KVCache?) -> MLXArray {
    let (B, L) = (x.dim(0), x.dim(1))
    var queries = wq(x).reshaped(B, L, args.attentionHeads, args.headDim).transposed(0, 2, 1, 3)
    var keys = wk(x).reshaped(B, L, args.kvHeads, args.headDim).transposed(0, 2, 1, 3)
    let values = wv(x).reshaped(B, L, args.kvHeads, args.headDim).transposed(0, 2, 1, 3)
    if useRoPE {
      let offset = cache?.ropeOffset
      queries = applyRotaryPosition(rope, to: queries, offset: offset)
      keys = applyRotaryPosition(rope, to: keys, offset: offset)
    }
    let output = attentionWithCacheUpdate(
      queries: queries, keys: keys, values: values, cache: cache, scale: scale, mask: mask
    )
    .transposed(0, 2, 1, 3)
    .reshaped(B, L, -1)
    return wo(output)
  }
}

private final class Cohere2DenseMLP: Module, UnaryLayer {
  @ModuleInfo(key: "gate_proj") var gate: Linear
  @ModuleInfo(key: "up_proj") var up: Linear
  @ModuleInfo(key: "down_proj") var down: Linear

  init(dimensions: Int, hiddenDimensions: Int) {
    self._gate.wrappedValue = Linear(dimensions, hiddenDimensions, bias: false)
    self._up.wrappedValue = Linear(dimensions, hiddenDimensions, bias: false)
    self._down.wrappedValue = Linear(hiddenDimensions, dimensions, bias: false)
  }

  func callAsFunction(_ x: MLXArray) -> MLXArray {
    down(silu(gate(x)) * up(x))
  }
}

private final class Cohere2MoEMLP: Module, UnaryLayer {
  let args: Cohere2Configuration
  @ModuleInfo(key: "gate") var gate: Linear
  @ModuleInfo(key: "switch_mlp") var switchMLP: SwitchGLU
  @ModuleInfo(key: "shared_experts") var sharedExperts: Cohere2DenseMLP?

  init(_ args: Cohere2Configuration) {
    self.args = args
    self._gate.wrappedValue = Linear(args.hiddenSize, args.numExperts, bias: false)
    self._switchMLP.wrappedValue = SwitchGLU(
      inputDims: args.hiddenSize,
      hiddenDims: args.intermediateSize,
      numExperts: args.numExperts
    )
    if args.numSharedExperts > 0 {
      self._sharedExperts.wrappedValue = Cohere2DenseMLP(
        dimensions: args.hiddenSize,
        hiddenDimensions: args.intermediateSize * args.numSharedExperts
      )
    }
  }

  func callAsFunction(_ x: MLXArray) -> MLXArray {
    // Matches Cohere2MoeSparseMoeBlock & llama.cpp cohere2moe.cpp: select top-k on raw router
    // logits first, then apply sigmoid or softmax over the selected top-k logits.
    let logits = gate(x).asType(.float32)
    let k = min(max(1, args.numExpertsPerTok), args.numExperts)
    let indices = argPartition(logits * (-1), kth: k - 1, axis: -1)[.ellipsis, ..<k]
    let topLogits = takeAlong(logits, indices, axis: -1)
    var scores: MLXArray
    if args.expertSelectionFn.lowercased() == "sigmoid" {
      scores = sigmoid(topLogits)
      if args.normTopkProb {
        let denom = MLX.maximum(scores.sum(axis: -1, keepDims: true), MLXArray(Float(1e-20)))
        scores = scores / denom
      }
    } else {
      scores = softmax(topLogits, axis: -1, precise: true)
    }
    var y = (switchMLP(x, indices) * scores[.ellipsis, .newAxis]).sum(axis: -2).asType(x.dtype)
    if let sharedExperts {
      let shared = sharedExperts(x)
      if args.sharedExpertCombinationStrategy.lowercased() == "average" {
        y = (y + shared) * MLXArray(Float(0.5)).asType(x.dtype)
      } else {
        y = y + shared
      }
    }
    return y
  }
}

private final class Cohere2TransformerBlock: Module {
  let useSliding: Bool
  let parallel: Bool
  @ModuleInfo(key: "self_attn") var attention: Cohere2Attention
  let mlp: UnaryLayer
  @ModuleInfo(key: "input_layernorm") var inputLayerNorm: Module

  init(_ args: Cohere2Configuration, layerIdx: Int) {
    let useSliding = args.layerTypes[layerIdx] == "sliding_attention" && args.slidingWindow != nil
    let isMoELayer = args.numExperts > 1 && args.mlpLayerTypes[layerIdx] == "moe"
    let forceRoPE = args.numExperts > 1 && !isMoELayer && args.prefixDenseSlidingWindowPattern == 1
    self.useSliding = useSliding
    self.parallel = args.useParallelBlock
    self._attention.wrappedValue = Cohere2Attention(args, useSliding: useSliding, forceRoPE: forceRoPE)
    if isMoELayer {
      self.mlp = Cohere2MoEMLP(args)
    } else {
      let hiddenDim = args.prefixDenseIntermediateSize ?? args.intermediateSize
      self.mlp = Cohere2DenseMLP(dimensions: args.hiddenSize, hiddenDimensions: hiddenDim)
    }
    if let rmsEps = args.rmsNormEps {
      self._inputLayerNorm.wrappedValue = RMSNorm(dimensions: args.hiddenSize, eps: rmsEps)
    } else {
      self._inputLayerNorm.wrappedValue = LayerNorm(dimensions: args.hiddenSize, eps: args.layerNormEps, bias: false)
    }
  }

  func callAsFunction(_ x: MLXArray, mask: MLXFast.ScaledDotProductAttentionMaskMode, cache: KVCache?) -> MLXArray {
    let h = (inputLayerNorm as! UnaryLayer)(x)
    let attnOut = attention(h, mask: mask, cache: cache)
    if parallel {
      return x + attnOut + mlp(h)
    }
    let residual = x + attnOut
    return residual + mlp(residual)
  }
}

final class Cohere2ModelInner: Module {
  @ModuleInfo(key: "embed_tokens") var embedTokens: Embedding
  fileprivate let layers: [Cohere2TransformerBlock]
  let norm: Module
  private let faIdx: Int
  private let swaIdx: Int?
  private let slidingWindow: Int?

  init(_ args: Cohere2Configuration) {
    precondition(args.vocabularySize > 0)
    self._embedTokens.wrappedValue = Embedding(embeddingCount: args.vocabularySize, dimensions: args.hiddenSize)
    self.layers = (0..<args.hiddenLayers).map { Cohere2TransformerBlock(args, layerIdx: $0) }
    if let rmsEps = args.rmsNormEps {
      self.norm = RMSNorm(dimensions: args.hiddenSize, eps: rmsEps)
    } else {
      self.norm = LayerNorm(dimensions: args.hiddenSize, eps: args.layerNormEps, bias: false)
    }
    self.faIdx = self.layers.firstIndex(where: { !$0.useSliding }) ?? 0
    self.swaIdx = self.layers.firstIndex(where: { $0.useSliding })
    self.slidingWindow = args.slidingWindow
  }

  func callAsFunction(_ inputs: MLXArray, cache: [KVCache]? = nil) -> MLXArray {
    var h = embedTokens(inputs)
    let fullMask = createAttentionMask(h: h, cache: cache?[faIdx])
    let slidingMask: MLXFast.ScaledDotProductAttentionMaskMode = swaIdx.map {
      createAttentionMask(h: h, cache: cache?[$0], windowSize: slidingWindow)
    } ?? .none
    for (i, layer) in layers.enumerated() {
      h = layer(h, mask: layer.useSliding ? slidingMask : fullMask, cache: cache?[i])
    }
    return (norm as! UnaryLayer)(h)
  }
}

final class Cohere2Model: Module, LLMModel, KVCacheDimensionProvider, LoRAModel {
  let vocabularySize: Int
  let kvHeads: [Int]
  let model: Cohere2ModelInner
  @ModuleInfo(key: "lm_head") var lmHead: Linear?
  private let args: Cohere2Configuration

  var loraLayers: [Module] { model.layers }

  /// Diagnostic hook for tests verifying per-layer RoPE vs NoPE placement.
  var layerUsesRoPE: [Bool] { model.layers.map { $0.attention.useRoPE } }

  init(_ args: Cohere2Configuration) {
    self.args = args
    self.vocabularySize = args.vocabularySize
    self.kvHeads = Array(repeating: args.kvHeads, count: args.hiddenLayers)
    self.model = Cohere2ModelInner(args)
    if !args.tieWordEmbeddings {
      self._lmHead.wrappedValue = Linear(args.hiddenSize, args.vocabularySize, bias: false)
    }
  }

  func callAsFunction(_ inputs: MLXArray, cache: [KVCache]?) -> MLXArray {
    let out = model(inputs, cache: cache)
    let logits = lmHead.map { $0(out) } ?? model.embedTokens.asLinear(out)
    return args.logitScale == 1.0 ? logits : logits * args.logitScale
  }

  func sanitize(weights: [String: MLXArray]) -> [String: MLXArray] {
    var processed = weights
    let unflattened = ModuleParameters.unflattened(weights)
    if let lm = unflattened["language_model"] {
      processed = Dictionary(uniqueKeysWithValues: lm.flattened())
    }
    processed = processed.filter { key, _ in
      !key.contains("rotary_emb.inv_freq")
        && (!args.tieWordEmbeddings || !key.hasPrefix("lm_head."))
    }
    if args.numExperts > 1 {
      processed = ConfigJSONHelpers.stackUnfusedExperts(
        weights: processed, numLayers: args.hiddenLayers, numExperts: args.numExperts
      )
    }
    return processed
  }

  func newCache(parameters: GenerateParameters?) throws -> [KVCache] {
    try model.layers.map { layer in
      try makeHybridAttentionKVCache(
        parameters: parameters, slidingWindow: args.slidingWindow, usesSlidingWindow: layer.useSliding
      )
    }
  }
}

// MARK: - Hunyuan (`hunyuan`, `hunyuan_v1_moe`)

struct HunyuanFlexibleConfiguration: Codable, Sendable {
  let hiddenSize: Int
  let hiddenLayers: Int
  let intermediateSize: Int
  let moeIntermediateSize: Int
  let attentionHeads: Int
  let kvHeads: Int
  let rmsNormEps: Float
  let vocabularySize: Int
  let headDim: Int
  let ropeTheta: Float
  let attentionBias: Bool
  let mlpBias: Bool
  let useQkNorm: Bool
  let ropeScaling: [String: StringOrNumber]?
  let tieWordEmbeddings: Bool
  let maxPositionEmbeddings: Int
  let numExperts: Int
  let moeTopK: Int
  let numSharedExperts: Int
  let moeLayerNumSkipped: Int
  let useMixedMlpMoe: Bool
  let normTopkProb: Bool
  let routedScalingFactor: Float

  init(from decoder: Decoder) throws {
    let c = try decoder.container(keyedBy: AnyCodingKey.self)
    hiddenSize = try c.decode(Int.self, forKey: AnyCodingKey("hidden_size"))
    hiddenLayers = try c.decode(Int.self, forKey: AnyCodingKey("num_hidden_layers"))
    intermediateSize = try c.decodeIfPresent(Int.self, forKey: AnyCodingKey("intermediate_size"))
      ?? ConfigJSONHelpers.decodeScalarOrFirstInt(c, key: AnyCodingKey("moe_intermediate_size"))
      ?? hiddenSize * 4
    moeIntermediateSize = ConfigJSONHelpers.decodeScalarOrFirstInt(c, key: AnyCodingKey("moe_intermediate_size"))
      ?? intermediateSize
    attentionHeads = try c.decode(Int.self, forKey: AnyCodingKey("num_attention_heads"))
    kvHeads = try c.decodeIfPresent(Int.self, forKey: AnyCodingKey("num_key_value_heads")) ?? attentionHeads
    rmsNormEps = try c.decodeIfPresent(Float.self, forKey: AnyCodingKey("rms_norm_eps")) ?? 1e-5
    vocabularySize = try c.decode(Int.self, forKey: AnyCodingKey("vocab_size"))
    headDim = try c.decodeIfPresent(Int.self, forKey: AnyCodingKey("head_dim"))
      ?? (try c.decodeIfPresent(Int.self, forKey: AnyCodingKey("attention_head_dim")))
      ?? (hiddenSize / attentionHeads)
    ropeTheta = try c.decodeIfPresent(Float.self, forKey: AnyCodingKey("rope_theta")) ?? 10_000.0
    attentionBias = try c.decodeIfPresent(Bool.self, forKey: AnyCodingKey("attention_bias")) ?? false
    mlpBias = try c.decodeIfPresent(Bool.self, forKey: AnyCodingKey("mlp_bias")) ?? false
    useQkNorm = try c.decodeIfPresent(Bool.self, forKey: AnyCodingKey("use_qk_norm")) ?? true
    ropeScaling = try c.decodeIfPresent([String: StringOrNumber].self, forKey: AnyCodingKey("rope_scaling"))
    tieWordEmbeddings = try c.decodeIfPresent(Bool.self, forKey: AnyCodingKey("tie_word_embeddings")) ?? false
    maxPositionEmbeddings = try c.decodeIfPresent(Int.self, forKey: AnyCodingKey("max_position_embeddings")) ?? 32_768
    numExperts = ConfigJSONHelpers.decodeScalarOrFirstInt(c, key: AnyCodingKey("num_experts")) ?? 1
    moeTopK = ConfigJSONHelpers.decodeScalarOrFirstInt(c, key: AnyCodingKey("moe_topk")) ?? 1
    numSharedExperts = ConfigJSONHelpers.decodeScalarOrFirstInt(c, key: AnyCodingKey("num_shared_expert"))
      ?? ConfigJSONHelpers.decodeScalarOrFirstInt(c, key: AnyCodingKey("n_shared_experts"))
      ?? 0
    moeLayerNumSkipped = try c.decodeIfPresent(Int.self, forKey: AnyCodingKey("moe_layer_num_skipped")) ?? 0
    useMixedMlpMoe = try c.decodeIfPresent(Bool.self, forKey: AnyCodingKey("use_mixed_mlp_moe")) ?? (numExperts > 1)
    normTopkProb = try c.decodeIfPresent(Bool.self, forKey: AnyCodingKey("norm_topk_prob")) ?? true
    routedScalingFactor = ConfigJSONHelpers.decodeFloatIgnoringBool(c, key: AnyCodingKey("routed_scaling_factor")) ?? 1.0
  }
}

private final class HunyuanFlexibleAttention: Module {
  let args: HunyuanFlexibleConfiguration
  let scale: Float

  @ModuleInfo(key: "q_proj") var wq: Linear
  @ModuleInfo(key: "k_proj") var wk: Linear
  @ModuleInfo(key: "v_proj") var wv: Linear
  @ModuleInfo(key: "o_proj") var wo: Linear
  @ModuleInfo(key: "query_layernorm") var queryNorm: RMSNorm?
  @ModuleInfo(key: "key_layernorm") var keyNorm: RMSNorm?

  let rope: DynamicNTKAlphaRoPE

  init(_ args: HunyuanFlexibleConfiguration) {
    self.args = args
    let headDim = args.headDim
    self.scale = pow(Float(headDim), -0.5)
    self._wq.wrappedValue = Linear(args.hiddenSize, args.attentionHeads * headDim, bias: args.attentionBias)
    self._wk.wrappedValue = Linear(args.hiddenSize, args.kvHeads * headDim, bias: args.attentionBias)
    self._wv.wrappedValue = Linear(args.hiddenSize, args.kvHeads * headDim, bias: args.attentionBias)
    self._wo.wrappedValue = Linear(args.attentionHeads * headDim, args.hiddenSize, bias: args.attentionBias)
    if args.useQkNorm {
      self._queryNorm.wrappedValue = RMSNorm(dimensions: headDim, eps: args.rmsNormEps)
      self._keyNorm.wrappedValue = RMSNorm(dimensions: headDim, eps: args.rmsNormEps)
    }
    let alpha = args.ropeScaling?["alpha"]?.asFloat() ?? 1.0
    self.rope = DynamicNTKAlphaRoPE(dimensions: headDim, base: args.ropeTheta, scalingAlpha: alpha)
  }

  func callAsFunction(_ x: MLXArray, mask: MLXFast.ScaledDotProductAttentionMaskMode, cache: KVCache?) -> MLXArray {
    let (B, L) = (x.dim(0), x.dim(1))
    var queries = wq(x).reshaped(B, L, args.attentionHeads, args.headDim).transposed(0, 2, 1, 3)
    var keys = wk(x).reshaped(B, L, args.kvHeads, args.headDim).transposed(0, 2, 1, 3)
    let values = wv(x).reshaped(B, L, args.kvHeads, args.headDim).transposed(0, 2, 1, 3)
    let offset = cache?.ropeOffset
    queries = applyRotaryPosition(rope, to: queries, offset: offset)
    keys = applyRotaryPosition(rope, to: keys, offset: offset)
    if let queryNorm, let keyNorm {
      queries = queryNorm(queries)
      keys = keyNorm(keys)
    }
    let output = attentionWithCacheUpdate(
      queries: queries, keys: keys, values: values, cache: cache, scale: scale, mask: mask
    )
    .transposed(0, 2, 1, 3)
    .reshaped(B, L, -1)
    return wo(output)
  }
}

private final class HunyuanFlexibleDenseMLP: Module, UnaryLayer {
  @ModuleInfo(key: "gate_proj") var gate: Linear
  @ModuleInfo(key: "up_proj") var up: Linear
  @ModuleInfo(key: "down_proj") var down: Linear

  init(dimensions: Int, hiddenDimensions: Int, bias: Bool = false) {
    self._gate.wrappedValue = Linear(dimensions, hiddenDimensions, bias: bias)
    self._up.wrappedValue = Linear(dimensions, hiddenDimensions, bias: bias)
    self._down.wrappedValue = Linear(hiddenDimensions, dimensions, bias: bias)
  }

  func callAsFunction(_ x: MLXArray) -> MLXArray {
    down(silu(gate(x)) * up(x))
  }
}

private final class HunyuanFlexibleMoE: Module, UnaryLayer {
  let args: HunyuanFlexibleConfiguration
  @ModuleInfo(key: "gate") var gate: Linear
  @ModuleInfo(key: "switch_mlp") var switchMLP: SwitchGLU
  @ModuleInfo(key: "shared_mlp") var sharedMLP: HunyuanFlexibleDenseMLP?

  init(_ args: HunyuanFlexibleConfiguration) {
    self.args = args
    self._gate.wrappedValue = Linear(args.hiddenSize, args.numExperts, bias: false)
    self._switchMLP.wrappedValue = SwitchGLU(
      inputDims: args.hiddenSize, hiddenDims: args.moeIntermediateSize, numExperts: args.numExperts
    )
    if args.numSharedExperts > 0 {
      self._sharedMLP.wrappedValue = HunyuanFlexibleDenseMLP(
        dimensions: args.hiddenSize,
        hiddenDimensions: args.intermediateSize * args.numSharedExperts,
        bias: args.mlpBias
      )
    }
  }

  func callAsFunction(_ x: MLXArray) -> MLXArray {
    let probs = softmax(gate(x), axis: -1, precise: true)
    let k = min(max(1, args.moeTopK), args.numExperts)
    let indices = argPartition(probs * (-1), kth: k - 1, axis: -1)[.ellipsis, ..<k]
    var scores = takeAlong(probs, indices, axis: -1)
    if args.normTopkProb {
      let denom = MLX.maximum(scores.sum(axis: -1, keepDims: true), MLXArray(Float(1e-20)))
      scores = scores / denom
    }
    if args.routedScalingFactor != 1.0 { scores = scores * args.routedScalingFactor }
    var y = (switchMLP(x, indices) * scores[.ellipsis, .newAxis]).sum(axis: -2).asType(x.dtype)
    if let sharedMLP { y = y + sharedMLP(x) }
    return y
  }
}

private final class HunyuanFlexibleBlock: Module {
  @ModuleInfo(key: "self_attn") var attention: HunyuanFlexibleAttention
  let mlp: UnaryLayer
  @ModuleInfo(key: "input_layernorm") var inputLayerNorm: RMSNorm
  @ModuleInfo(key: "post_attention_layernorm") var postAttentionLayerNorm: RMSNorm

  init(_ args: HunyuanFlexibleConfiguration, layerIdx: Int) {
    self._attention.wrappedValue = HunyuanFlexibleAttention(args)
    if args.numExperts > 1 && layerIdx >= args.moeLayerNumSkipped {
      self.mlp = HunyuanFlexibleMoE(args)
    } else {
      self.mlp = HunyuanFlexibleDenseMLP(
        dimensions: args.hiddenSize, hiddenDimensions: args.intermediateSize, bias: args.mlpBias
      )
    }
    self._inputLayerNorm.wrappedValue = RMSNorm(dimensions: args.hiddenSize, eps: args.rmsNormEps)
    self._postAttentionLayerNorm.wrappedValue = RMSNorm(dimensions: args.hiddenSize, eps: args.rmsNormEps)
  }

  func callAsFunction(_ x: MLXArray, mask: MLXFast.ScaledDotProductAttentionMaskMode, cache: KVCache?) -> MLXArray {
    let h = x + attention(inputLayerNorm(x), mask: mask, cache: cache)
    return h + mlp(postAttentionLayerNorm(h))
  }
}

final class HunyuanFlexibleModelInner: Module {
  @ModuleInfo(key: "embed_tokens") var embedTokens: Embedding
  fileprivate let layers: [HunyuanFlexibleBlock]
  let norm: RMSNorm

  init(_ args: HunyuanFlexibleConfiguration) {
    precondition(args.vocabularySize > 0)
    self._embedTokens.wrappedValue = Embedding(embeddingCount: args.vocabularySize, dimensions: args.hiddenSize)
    self.layers = (0..<args.hiddenLayers).map { HunyuanFlexibleBlock(args, layerIdx: $0) }
    self.norm = RMSNorm(dimensions: args.hiddenSize, eps: args.rmsNormEps)
  }

  func callAsFunction(_ inputs: MLXArray, cache: [KVCache]? = nil) -> MLXArray {
    var h = embedTokens(inputs)
    let mask = createAttentionMask(h: h, cache: cache?.first)
    for (i, layer) in layers.enumerated() {
      h = layer(h, mask: mask, cache: cache?[i])
    }
    return norm(h)
  }
}

final class HunyuanFlexibleModel: Module, LLMModel, KVCacheDimensionProvider, LoRAModel {
  let vocabularySize: Int
  let kvHeads: [Int]
  let model: HunyuanFlexibleModelInner
  private let configuration: HunyuanFlexibleConfiguration
  @ModuleInfo(key: "lm_head") var lmHead: Linear?

  var loraLayers: [Module] { model.layers }

  init(_ args: HunyuanFlexibleConfiguration) {
    self.configuration = args
    self.vocabularySize = args.vocabularySize
    self.kvHeads = Array(repeating: args.kvHeads, count: args.hiddenLayers)
    self.model = HunyuanFlexibleModelInner(args)
    if !args.tieWordEmbeddings {
      self._lmHead.wrappedValue = Linear(args.hiddenSize, args.vocabularySize, bias: false)
    }
  }

  func callAsFunction(_ inputs: MLXArray, cache: [KVCache]?) -> MLXArray {
    let out = model(inputs, cache: cache)
    if let lmHead { return lmHead(out) }
    return model.embedTokens.asLinear(out)
  }

  func sanitize(weights: [String: MLXArray]) -> [String: MLXArray] {
    var result = weights.filter { key, _ in
      !key.contains("rotary_emb.inv_freq")
        && (!configuration.tieWordEmbeddings || !key.hasPrefix("lm_head."))
    }
    if configuration.numExperts > 1 {
      result = ConfigJSONHelpers.stackUnfusedExperts(
        weights: result, numLayers: configuration.hiddenLayers, numExperts: configuration.numExperts
      )
    }
    return result
  }
}

// MARK: - Seed-OSS (`seed_oss`)

struct SeedOSSConfiguration: Codable, Sendable {
  let hiddenSize: Int
  let hiddenLayers: Int
  let intermediateSize: Int
  let attentionHeads: Int
  let kvHeads: Int
  let headDim: Int
  let rmsNormEps: Float
  let vocabularySize: Int
  let ropeTheta: Float
  let ropeScaling: [String: StringOrNumber]?
  let attentionBias: Bool
  let attentionOutBias: Bool
  let mlpBias: Bool
  let tieWordEmbeddings: Bool
  let maxPositionEmbeddings: Int

  init(from decoder: Decoder) throws {
    let c = try decoder.container(keyedBy: AnyCodingKey.self)
    hiddenSize = try c.decode(Int.self, forKey: AnyCodingKey("hidden_size"))
    hiddenLayers = try c.decode(Int.self, forKey: AnyCodingKey("num_hidden_layers"))
    intermediateSize = try c.decode(Int.self, forKey: AnyCodingKey("intermediate_size"))
    attentionHeads = try c.decode(Int.self, forKey: AnyCodingKey("num_attention_heads"))
    kvHeads = try c.decodeIfPresent(Int.self, forKey: AnyCodingKey("num_key_value_heads")) ?? attentionHeads
    headDim = try c.decodeIfPresent(Int.self, forKey: AnyCodingKey("head_dim")) ?? (hiddenSize / attentionHeads)
    rmsNormEps = try c.decodeIfPresent(Float.self, forKey: AnyCodingKey("rms_norm_eps")) ?? 1e-6
    vocabularySize = try c.decode(Int.self, forKey: AnyCodingKey("vocab_size"))
    ropeTheta = try c.decodeIfPresent(Float.self, forKey: AnyCodingKey("rope_theta")) ?? 10_000.0
    ropeScaling = try c.decodeIfPresent([String: StringOrNumber].self, forKey: AnyCodingKey("rope_scaling"))
    attentionBias = try c.decodeIfPresent(Bool.self, forKey: AnyCodingKey("attention_bias")) ?? false
    attentionOutBias = try c.decodeIfPresent(Bool.self, forKey: AnyCodingKey("attention_out_bias")) ?? false
    mlpBias = try c.decodeIfPresent(Bool.self, forKey: AnyCodingKey("mlp_bias")) ?? false
    tieWordEmbeddings = try c.decodeIfPresent(Bool.self, forKey: AnyCodingKey("tie_word_embeddings")) ?? false
    maxPositionEmbeddings = try c.decodeIfPresent(Int.self, forKey: AnyCodingKey("max_position_embeddings")) ?? 131_072
  }
}

private final class SeedOSSAttention: Module {
  let args: SeedOSSConfiguration
  let scale: Float

  @ModuleInfo(key: "q_proj") var wq: Linear
  @ModuleInfo(key: "k_proj") var wk: Linear
  @ModuleInfo(key: "v_proj") var wv: Linear
  @ModuleInfo(key: "o_proj") var wo: Linear

  let rope: RoPELayer

  init(_ args: SeedOSSConfiguration) {
    self.args = args
    let headDim = args.headDim
    self.scale = pow(Float(headDim), -0.5)
    self._wq.wrappedValue = Linear(args.hiddenSize, args.attentionHeads * headDim, bias: args.attentionBias)
    self._wk.wrappedValue = Linear(args.hiddenSize, args.kvHeads * headDim, bias: args.attentionBias)
    self._wv.wrappedValue = Linear(args.hiddenSize, args.kvHeads * headDim, bias: args.attentionBias)
    self._wo.wrappedValue = Linear(args.attentionHeads * headDim, args.hiddenSize, bias: args.attentionOutBias)
    self.rope = initializeRope(
      dims: headDim,
      base: args.ropeTheta,
      traditional: false,
      scalingConfig: args.ropeScaling,
      maxPositionEmbeddings: args.maxPositionEmbeddings
    )
  }

  func callAsFunction(_ x: MLXArray, mask: MLXFast.ScaledDotProductAttentionMaskMode, cache: KVCache?) -> MLXArray {
    let (B, L) = (x.dim(0), x.dim(1))
    var queries = wq(x).reshaped(B, L, args.attentionHeads, args.headDim).transposed(0, 2, 1, 3)
    var keys = wk(x).reshaped(B, L, args.kvHeads, args.headDim).transposed(0, 2, 1, 3)
    let values = wv(x).reshaped(B, L, args.kvHeads, args.headDim).transposed(0, 2, 1, 3)
    let offset = cache?.ropeOffset
    queries = applyRotaryPosition(rope, to: queries, offset: offset)
    keys = applyRotaryPosition(rope, to: keys, offset: offset)
    let output = attentionWithCacheUpdate(
      queries: queries, keys: keys, values: values, cache: cache, scale: scale, mask: mask
    )
    .transposed(0, 2, 1, 3)
    .reshaped(B, L, -1)
    return wo(output)
  }
}

private final class SeedOSSBlock: Module {
  @ModuleInfo(key: "self_attn") var attention: SeedOSSAttention
  @ModuleInfo(key: "mlp") var mlp: HunyuanFlexibleDenseMLP
  @ModuleInfo(key: "input_layernorm") var inputLayerNorm: RMSNorm
  @ModuleInfo(key: "post_attention_layernorm") var postAttentionLayerNorm: RMSNorm

  init(_ args: SeedOSSConfiguration) {
    self._attention.wrappedValue = SeedOSSAttention(args)
    self._mlp.wrappedValue = HunyuanFlexibleDenseMLP(
      dimensions: args.hiddenSize, hiddenDimensions: args.intermediateSize, bias: args.mlpBias
    )
    self._inputLayerNorm.wrappedValue = RMSNorm(dimensions: args.hiddenSize, eps: args.rmsNormEps)
    self._postAttentionLayerNorm.wrappedValue = RMSNorm(dimensions: args.hiddenSize, eps: args.rmsNormEps)
  }

  func callAsFunction(_ x: MLXArray, mask: MLXFast.ScaledDotProductAttentionMaskMode, cache: KVCache?) -> MLXArray {
    let h = x + attention(inputLayerNorm(x), mask: mask, cache: cache)
    return h + mlp(postAttentionLayerNorm(h))
  }
}

final class SeedOSSModelInner: Module {
  @ModuleInfo(key: "embed_tokens") var embedTokens: Embedding
  fileprivate let layers: [SeedOSSBlock]
  let norm: RMSNorm

  init(_ args: SeedOSSConfiguration) {
    precondition(args.vocabularySize > 0)
    self._embedTokens.wrappedValue = Embedding(embeddingCount: args.vocabularySize, dimensions: args.hiddenSize)
    self.layers = (0..<args.hiddenLayers).map { _ in SeedOSSBlock(args) }
    self.norm = RMSNorm(dimensions: args.hiddenSize, eps: args.rmsNormEps)
  }

  func callAsFunction(_ inputs: MLXArray, cache: [KVCache]? = nil) -> MLXArray {
    var h = embedTokens(inputs)
    let mask = createAttentionMask(h: h, cache: cache?.first)
    for (i, layer) in layers.enumerated() {
      h = layer(h, mask: mask, cache: cache?[i])
    }
    return norm(h)
  }
}

final class SeedOSSModel: Module, LLMModel, KVCacheDimensionProvider, LoRAModel {
  let vocabularySize: Int
  let kvHeads: [Int]
  let model: SeedOSSModelInner
  private let args: SeedOSSConfiguration
  @ModuleInfo(key: "lm_head") var lmHead: Linear?

  var loraLayers: [Module] { model.layers }

  init(_ args: SeedOSSConfiguration) {
    self.args = args
    self.vocabularySize = args.vocabularySize
    self.kvHeads = Array(repeating: args.kvHeads, count: args.hiddenLayers)
    self.model = SeedOSSModelInner(args)
    if !args.tieWordEmbeddings {
      self._lmHead.wrappedValue = Linear(args.hiddenSize, args.vocabularySize, bias: false)
    }
  }

  func callAsFunction(_ inputs: MLXArray, cache: [KVCache]?) -> MLXArray {
    let out = model(inputs, cache: cache)
    if let lmHead { return lmHead(out) }
    return model.embedTokens.asLinear(out)
  }

  func sanitize(weights: [String: MLXArray]) -> [String: MLXArray] {
    weights.filter { key, _ in
      !key.contains("rotary_emb.inv_freq")
        && (!args.tieWordEmbeddings || !key.hasPrefix("lm_head."))
    }
  }
}

// MARK: - GLM-4.5V / GLM-4.6V (`glm4v`)

private struct Glm4vConventionsResolver: ChatConventionsResolving {
  func toolCallFormat(modelId: String, modelType: String) -> ToolCallFormat? {
    let lower = modelType.lowercased()
    return (lower == "glm4v" || lower == "glm4v_moe") ? .glm4 : nil
  }

  func reasoningConfig(modelId: String, modelType: String) -> ReasoningConfig? {
    let lower = modelType.lowercased()
    return (lower == "glm4v" || lower == "glm4v_moe") ? .thinkTagsWithEnableThinking : nil
  }
}

struct Glm4vConfiguration: Codable, Sendable {
  struct RopeParameters: Codable, Sendable {
    let mropeSection: [Int]
    let partialRotaryFactor: Float
    let ropeTheta: Float

    init(mropeSection: [Int], partialRotaryFactor: Float, ropeTheta: Float) {
      self.mropeSection = mropeSection
      self.partialRotaryFactor = partialRotaryFactor
      self.ropeTheta = ropeTheta
    }

    init(from decoder: Decoder) throws {
      let c = try decoder.container(keyedBy: AnyCodingKey.self)
      mropeSection = try c.decodeIfPresent([Int].self, forKey: AnyCodingKey("mrope_section")) ?? [8, 12, 12]
      partialRotaryFactor = try c.decodeIfPresent(Float.self, forKey: AnyCodingKey("partial_rotary_factor")) ?? 1.0
      ropeTheta = try c.decodeIfPresent(Float.self, forKey: AnyCodingKey("rope_theta")) ?? 10_000.0
    }
  }

  struct TextConfiguration: Codable, Sendable {
    let hiddenSize: Int
    let hiddenLayers: Int
    let intermediateSize: Int
    let attentionHeads: Int
    let kvHeads: Int
    let headDim: Int
    let vocabularySize: Int
    let ropeParameters: RopeParameters
    let rmsNormEps: Float
    let attentionBias: Bool
    let tieWordEmbeddings: Bool

    init(
      hiddenSize: Int,
      hiddenLayers: Int,
      intermediateSize: Int,
      attentionHeads: Int,
      kvHeads: Int,
      headDim: Int,
      vocabularySize: Int,
      ropeParameters: RopeParameters,
      rmsNormEps: Float,
      attentionBias: Bool,
      tieWordEmbeddings: Bool
    ) {
      self.hiddenSize = hiddenSize
      self.hiddenLayers = hiddenLayers
      self.intermediateSize = intermediateSize
      self.attentionHeads = attentionHeads
      self.kvHeads = kvHeads
      self.headDim = headDim
      self.vocabularySize = vocabularySize
      self.ropeParameters = ropeParameters
      self.rmsNormEps = rmsNormEps
      self.attentionBias = attentionBias
      self.tieWordEmbeddings = tieWordEmbeddings
    }

    fileprivate init(from decoder: Decoder, topContainer top: KeyedDecodingContainer<AnyCodingKey>) throws {
      let c = try decoder.container(keyedBy: AnyCodingKey.self)
      hiddenSize = try c.decode(Int.self, forKey: AnyCodingKey("hidden_size"))
      hiddenLayers = try c.decode(Int.self, forKey: AnyCodingKey("num_hidden_layers"))
      intermediateSize = try c.decode(Int.self, forKey: AnyCodingKey("intermediate_size"))
      attentionHeads = try c.decode(Int.self, forKey: AnyCodingKey("num_attention_heads"))
      kvHeads = try c.decodeIfPresent(Int.self, forKey: AnyCodingKey("num_key_value_heads")) ?? attentionHeads
      let explicitHeadDim = try c.decodeIfPresent(Int.self, forKey: AnyCodingKey("head_dim"))
      headDim = (explicitHeadDim ?? 0) > 0 ? explicitHeadDim! : max(1, hiddenSize / attentionHeads)
      if let vocab = try c.decodeIfPresent(Int.self, forKey: AnyCodingKey("vocab_size")) {
        vocabularySize = vocab
      } else {
        vocabularySize = try top.decodeIfPresent(Int.self, forKey: AnyCodingKey("vocab_size")) ?? 151_552
      }
      if let rope = try c.decodeIfPresent(RopeParameters.self, forKey: AnyCodingKey("rope_parameters")) {
        ropeParameters = rope
      } else if let rope = try c.decodeIfPresent(RopeParameters.self, forKey: AnyCodingKey("rope_scaling")) {
        ropeParameters = rope
      } else {
        ropeParameters = try RopeParameters(from: decoder)
      }
      rmsNormEps = try c.decodeIfPresent(Float.self, forKey: AnyCodingKey("rms_norm_eps")) ?? 1e-5
      attentionBias = try c.decodeIfPresent(Bool.self, forKey: AnyCodingKey("attention_bias")) ?? false
      tieWordEmbeddings = try c.decodeIfPresent(Bool.self, forKey: AnyCodingKey("tie_word_embeddings"))
        ?? (try top.decodeIfPresent(Bool.self, forKey: AnyCodingKey("tie_word_embeddings")))
        ?? false
    }

    init(from decoder: Decoder) throws {
      let c = try decoder.container(keyedBy: AnyCodingKey.self)
      try self.init(from: decoder, topContainer: c)
    }
  }

  struct VisionConfiguration: Codable, Sendable {
    let depth: Int
    let hiddenSize: Int
    let intermediateSize: Int
    let numHeads: Int
    let patchSize: Int
    let outHiddenSize: Int
    let spatialMergeSize: Int
    let temporalPatchSize: Int
    let inChannels: Int
    let imageSize: Int
    let attentionBias: Bool
    let rmsNormEps: Float

    init(from decoder: Decoder) throws {
      let c = try decoder.container(keyedBy: AnyCodingKey.self)
      depth = try c.decode(Int.self, forKey: AnyCodingKey("depth"))
      hiddenSize = try c.decode(Int.self, forKey: AnyCodingKey("hidden_size"))
      intermediateSize = try c.decode(Int.self, forKey: AnyCodingKey("intermediate_size"))
      numHeads = try c.decode(Int.self, forKey: AnyCodingKey("num_heads"))
      patchSize = try c.decodeIfPresent(Int.self, forKey: AnyCodingKey("patch_size")) ?? 14
      outHiddenSize = try c.decode(Int.self, forKey: AnyCodingKey("out_hidden_size"))
      spatialMergeSize = try c.decodeIfPresent(Int.self, forKey: AnyCodingKey("spatial_merge_size")) ?? 2
      temporalPatchSize = try c.decodeIfPresent(Int.self, forKey: AnyCodingKey("temporal_patch_size")) ?? 2
      inChannels = try c.decodeIfPresent(Int.self, forKey: AnyCodingKey("in_channels")) ?? 3
      imageSize = try c.decodeIfPresent(Int.self, forKey: AnyCodingKey("image_size")) ?? 336
      attentionBias = try c.decodeIfPresent(Bool.self, forKey: AnyCodingKey("attention_bias")) ?? false
      rmsNormEps = try c.decodeIfPresent(Float.self, forKey: AnyCodingKey("rms_norm_eps")) ?? 1e-5
    }
  }

  struct BaseConfiguration: Codable, Sendable {
    let modelType: String
    let vocabularySize: Int
    let imageTokenId: Int
    let videoTokenId: Int
    let imageStartTokenId: Int

    init(from decoder: Decoder, textVocabularySize: Int, defaultModelType: String = "glm4v") throws {
      let c = try decoder.container(keyedBy: AnyCodingKey.self)
      modelType = try c.decodeIfPresent(String.self, forKey: AnyCodingKey("model_type")) ?? defaultModelType
      vocabularySize = try c.decodeIfPresent(Int.self, forKey: AnyCodingKey("vocab_size")) ?? textVocabularySize
      imageTokenId = try c.decodeIfPresent(Int.self, forKey: AnyCodingKey("image_token_id"))
        ?? (try c.decodeIfPresent(Int.self, forKey: AnyCodingKey("image_token_index")))
        ?? 151_363
      videoTokenId = try c.decodeIfPresent(Int.self, forKey: AnyCodingKey("video_token_id"))
        ?? (try c.decodeIfPresent(Int.self, forKey: AnyCodingKey("video_token_index")))
        ?? 151_364
      imageStartTokenId = try c.decodeIfPresent(Int.self, forKey: AnyCodingKey("image_start_token_id"))
        ?? (try c.decodeIfPresent(Int.self, forKey: AnyCodingKey("vision_start_token_id")))
        ?? 151_339
    }

    init(from decoder: Decoder) throws {
      try self.init(from: decoder, textVocabularySize: 151_552)
    }
  }

  let textConfiguration: TextConfiguration
  let visionConfiguration: VisionConfiguration
  let baseConfiguration: BaseConfiguration

  init(from decoder: Decoder) throws {
    let top = try decoder.container(keyedBy: AnyCodingKey.self)
    let textDecoder = try top.superDecoder(forKey: AnyCodingKey("text_config"))
    textConfiguration = try TextConfiguration(from: textDecoder, topContainer: top)
    visionConfiguration = try top.decode(VisionConfiguration.self, forKey: AnyCodingKey("vision_config"))
    baseConfiguration = try BaseConfiguration(from: decoder, textVocabularySize: textConfiguration.vocabularySize)
  }
}

let glm4vPrecomputedPositionIdsKey = LMOutput.Key<MLXArray>("glm4v.precomputedPositionIds")
let glm4vRopeDeltasKey = LMOutput.Key<MLXArray>("glm4v.ropeDeltas")

enum Glm4vHelpers {
  static func rotateHalf(_ x: MLXArray) -> MLXArray {
    let index = x.dim(-1) / 2
    return concatenated([-x[.ellipsis, index...], x[.ellipsis, 0..<index]], axis: -1)
  }

  static func rotateHalfInterleaved(_ x: MLXArray) -> MLXArray {
    let lastDim = x.dim(-1)
    let x1 = x[.ellipsis, stride(from: 0, to: lastDim, by: 2)]
    let x2 = x[.ellipsis, stride(from: 1, to: lastDim, by: 2)]
    return MLX.stacked([-x2, x1], axis: -1).reshaped(x.shape)
  }

  static func repeatInterleave(_ x: MLXArray, repeats: Int, axis: Int) -> MLXArray {
    let resolvedAxis = axis >= 0 ? axis : x.ndim + axis
    let expanded = expandedDimensions(x, axis: resolvedAxis + 1)
    var tileShape = [Int](repeating: 1, count: expanded.ndim)
    tileShape[resolvedAxis + 1] = repeats
    let tiledArray = tiled(expanded, repetitions: tileShape)
    var newShape = x.shape
    newShape[resolvedAxis] *= repeats
    return tiledArray.reshaped(newShape)
  }

  static func mergeInputIdsWithImageFeatures(
    inputIds: MLXArray,
    inputEmbeds: MLXArray,
    imageFeatures: MLXArray,
    imageTokenId: Int,
    videoTokenId: Int
  ) -> MLXArray {
    var indices = [Int]()
    for (i, token) in inputIds.asArray(Int.self).enumerated() {
      if token == imageTokenId || token == videoTokenId {
        indices.append(i)
      }
    }
    let result = inputEmbeds.ndim == 2 ? inputEmbeds[.newAxis, 0..., 0...] : inputEmbeds
    guard !indices.isEmpty else { return result }
    let features = imageFeatures.ndim == 2 ? imageFeatures[.newAxis, 0..., 0...] : imageFeatures
    result[0..., MLXArray(indices), 0...] = features
    return result
  }

  static func continuationAnchor(
    model: String,
    key: LMOutput.Key<MLXArray>,
    cacheOffset: Int,
    batchSize: Int,
    state: LMOutput.State?
  ) throws -> Int {
    guard cacheOffset > 0 else { return 0 }
    guard batchSize == 1 else {
      throw ContinuationStateError.unsupportedBatchContinuation(model: model)
    }
    guard let anchor = state?[key] else {
      throw ContinuationStateError.missingState(model: model, key: key.id)
    }
    return cacheOffset + anchor.asType(.int32).item(Int.self)
  }

  static func continuationResumeState(
    ropeDeltas: MLXArray,
    cacheOffset: Int,
    key: LMOutput.Key<MLXArray>
  ) -> LMOutput.State {
    var resumeState = LMOutput.State()
    resumeState[key] = ropeDeltas - MLXArray(Int32(cacheOffset))
    return resumeState
  }

  static func computeRopeIndex(
    inputIds: MLXArray,
    imageGridThw: [THW]?,
    spatialMergeSize: Int,
    imageTokenId: Int,
    videoTokenId: Int,
    positionOffset: Int = 0
  ) -> (MLXArray, MLXArray) {
    let batchSize = inputIds.dim(0)
    let seqLength = inputIds.dim(1)

    guard let imageGridThw, !imageGridThw.isEmpty else {
      let positions = MLXArray(Int32(positionOffset)..<Int32(positionOffset + seqLength))
        .expandedDimensions(axis: 0)
      let positionIds = tiled(
        broadcast(positions, to: [batchSize, seqLength]).expandedDimensions(axis: 0),
        repetitions: [3, 1, 1]
      )
      return (positionIds, MLXArray(Int32(positionOffset)))
    }

    precondition(batchSize == 1, "Glm4v getRopeIndex only supports batchSize == 1")
    let positionIds = zeros([3, batchSize, seqLength], type: Int32.self)
    var imageIndex = 0
    var mropePositionDelta = 0

    for batchIdx in 0..<batchSize {
      let inputTokens = inputIds[batchIdx].asArray(Int32.self)
      var dimT = [Int32]()
      var dimH = [Int32]()
      var dimW = [Int32]()
      dimT.reserveCapacity(seqLength)
      dimH.reserveCapacity(seqLength)
      dimW.reserveCapacity(seqLength)

      var st = 0
      var lastMax = Int32(positionOffset) - 1

      let appendTextPositions = { (count: Int) in
        guard count > 0 else { return }
        let base = lastMax + 1
        for j in 0..<count {
          let pos = base + Int32(j)
          dimT.append(pos)
          dimH.append(pos)
          dimW.append(pos)
        }
        lastMax = base + Int32(count) - 1
      }

      while imageIndex < imageGridThw.count {
        let edImage = inputTokens[st...].firstIndex(of: Int32(imageTokenId))
        let edVideo = inputTokens[st...].firstIndex(of: Int32(videoTokenId))
        let ed: Int
        switch (edImage, edVideo) {
        case (let a?, let b?): ed = min(a, b)
        case (let a?, nil): ed = a
        case (nil, let b?): ed = b
        case (nil, nil): ed = -1
        }
        guard ed >= 0 else { break }

        let frame = imageGridThw[imageIndex]
        let llmGridT = frame.t
        let llmGridH = frame.h / spatialMergeSize
        let llmGridW = frame.w / spatialMergeSize
        imageIndex += 1

        appendTextPositions(ed - st)

        let imgOffset = lastMax + 1
        for t in 0..<llmGridT {
          for h in 0..<llmGridH {
            for w in 0..<llmGridW {
              dimT.append(Int32(t) + imgOffset)
              dimH.append(Int32(h) + imgOffset)
              dimW.append(Int32(w) + imgOffset)
            }
          }
        }
        lastMax = max(
          Int32(llmGridT - 1) + imgOffset,
          max(Int32(llmGridH - 1) + imgOffset, Int32(llmGridW - 1) + imgOffset)
        )
        st = ed + llmGridT * llmGridH * llmGridW
      }

      appendTextPositions(inputTokens.count - st)
      positionIds[0, batchIdx] = MLXArray(dimT)
      positionIds[1, batchIdx] = MLXArray(dimH)
      positionIds[2, batchIdx] = MLXArray(dimW)
      mropePositionDelta = Int(lastMax) + 1 - inputTokens.count
    }

    return (positionIds, MLXArray(Int32(mropePositionDelta)))
  }

  /// Keys bicubic 2D `grid_sample` (`a = -0.75`, `align_corners = false`, border clamp)
  /// over an `[origH, origW, C]` float32 feature map at normalized coordinates `normH, normW` in `[-1, 1]`.
  static func gridSampleBicubic(
    input: MLXArray,
    normH: MLXArray,
    normW: MLXArray
  ) -> MLXArray {
    let origH = input.dim(0)
    let origW = input.dim(1)
    let channels = input.dim(2)

    let ix = ((normW + 1.0) * Float(origW) - 1.0) * 0.5
    let iy = ((normH + 1.0) * Float(origH) - 1.0) * 0.5

    let ix0 = MLX.floor(ix).asType(.int32)
    let iy0 = MLX.floor(iy).asType(.int32)
    let tx = ix - ix0.asType(.float32)
    let ty = iy - iy0.asType(.float32)

    let a: Float = -0.75
    func innerWeight(_ d: MLXArray) -> MLXArray {
      ((a + 2.0) * d - (a + 3.0)) * d * d + 1.0
    }
    func outerWeight(_ d: MLXArray) -> MLXArray {
      ((a * d - 5.0 * a) * d + 8.0 * a) * d - 4.0 * a
    }

    let wx = [
      outerWeight(1.0 + tx),
      innerWeight(tx),
      innerWeight(1.0 - tx),
      outerWeight(2.0 - tx),
    ]
    let wy = [
      outerWeight(1.0 + ty),
      innerWeight(ty),
      innerWeight(1.0 - ty),
      outerWeight(2.0 - ty),
    ]

    let xs = (-1...2).map { MLX.clip(ix0 + Int32($0), min: Int32(0), max: Int32(origW - 1)) }
    let ys = (-1...2).map { MLX.clip(iy0 + Int32($0), min: Int32(0), max: Int32(origH - 1)) }

    let flat = input.reshaped(origH * origW, channels)
    let widthI32 = Int32(origW)
    var out = MLXArray.zeros([normH.dim(0), channels], dtype: .float32)
    for dyIdx in 0..<4 {
      let rowOffset = ys[dyIdx] * widthI32
      let wySlice = wy[dyIdx]
      for dxIdx in 0..<4 {
        let weight = (wySlice * wx[dxIdx])[0..., .newAxis]
        let gathered = flat[rowOffset + xs[dxIdx]]
        out = out + gathered * weight
      }
    }
    return out
  }
}

private final class Glm4vVisionRotaryEmbedding {
  let dimensions: Int
  let theta: Float
  let inverseFreq: MLXArray

  init(dimensions: Int, theta: Float = 10_000.0) {
    self.dimensions = dimensions
    self.theta = theta
    let p = MLXArray(stride(from: 0, to: dimensions, by: 2)).asType(.float32) / Float(dimensions)
    self.inverseFreq = 1.0 / pow(theta, p)
  }

  func callAsFunction(sequenceLength: Int) -> MLXArray {
    let seq = MLXArray(0..<sequenceLength).asType(inverseFreq.dtype)
    return outer(seq, inverseFreq)
  }
}

final class Glm4vVisionPatchEmbed: Module, UnaryLayer {
  @ModuleInfo var proj: Conv3d
  let patchSize: Int
  let temporalPatchSize: Int
  let inChannels: Int
  let embedDim: Int

  init(_ config: Glm4vConfiguration.VisionConfiguration) {
    self.patchSize = config.patchSize
    self.temporalPatchSize = config.temporalPatchSize
    self.inChannels = config.inChannels
    self.embedDim = config.hiddenSize
    let kernelSize = IntOrTriple([config.temporalPatchSize, config.patchSize, config.patchSize])
    self._proj.wrappedValue = Conv3d(
      inputChannels: config.inChannels,
      outputChannels: config.hiddenSize,
      kernelSize: kernelSize,
      stride: kernelSize,
      bias: true
    )
  }

  func callAsFunction(_ hiddenStates: MLXArray) -> MLXArray {
    let reshaped = hiddenStates.reshaped(-1, inChannels, temporalPatchSize, patchSize, patchSize)
      .movedAxis(source: 1, destination: 4)
    return proj(reshaped).reshaped(-1, embedDim)
  }
}

final class Glm4vVisionEmbeddings: Module {
  @ModuleInfo(key: "position_embedding") var positionEmbedding: Embedding

  init(_ config: Glm4vConfiguration.VisionConfiguration) {
    let grid = max(1, config.imageSize / config.patchSize)
    self._positionEmbedding.wrappedValue = Embedding(
      embeddingCount: grid * grid, dimensions: config.hiddenSize
    )
  }

  func callAsFunction(_ embeddings: MLXArray, frames: [THW], posIds: MLXArray) -> MLXArray {
    let totalSeq = embeddings.dim(0)
    guard totalSeq > 0 else { return embeddings }

    let posWeight = positionEmbedding.weight
    let origSize = Int(Double(posWeight.dim(0)).squareRoot().rounded())
    guard origSize * origSize == posWeight.dim(0), origSize > 0 else { return embeddings }

    var targetHArr = [Float]()
    var targetWArr = [Float]()
    targetHArr.reserveCapacity(totalSeq)
    targetWArr.reserveCapacity(totalSeq)
    for frame in frames {
      let count = frame.t * frame.h * frame.w
      targetHArr.append(contentsOf: repeatElement(Float(frame.h), count: count))
      targetWArr.append(contentsOf: repeatElement(Float(frame.w), count: count))
    }

    let targetH = MLXArray(targetHArr)
    let targetW = MLXArray(targetWArr)
    let hCoords = posIds[0..., 0].asType(.float32)
    let wCoords = posIds[0..., 1].asType(.float32)
    let normW = ((wCoords + 0.5) / targetW) * 2.0 - 1.0
    let normH = ((hCoords + 0.5) / targetH) * 2.0 - 1.0

    let posEmbed2D = posWeight.reshaped(origSize, origSize, posWeight.dim(1)).asType(.float32)
    let adapted = Glm4vHelpers.gridSampleBicubic(input: posEmbed2D, normH: normH, normW: normW)
      .asType(embeddings.dtype)
    return embeddings + adapted
  }
}

final class Glm4vVisionAttention: Module {
  let numHeads: Int
  let headDim: Int
  let scale: Float

  @ModuleInfo var qkv: Linear
  @ModuleInfo var proj: Linear

  init(_ config: Glm4vConfiguration.VisionConfiguration) {
    self.numHeads = config.numHeads
    self.headDim = config.hiddenSize / config.numHeads
    self.scale = pow(Float(headDim), -0.5)
    self._qkv.wrappedValue = Linear(
      config.hiddenSize, config.hiddenSize * 3, bias: config.attentionBias
    )
    self._proj.wrappedValue = Linear(
      config.hiddenSize, config.hiddenSize, bias: config.attentionBias
    )
  }

  private static func applyRotaryPosEmbVision(_ tensor: MLXArray, freqs: MLXArray) -> MLXArray {
    let cosVal = tiled(expandedDimensions(MLX.cos(freqs), axis: 1), repetitions: [1, 1, 2])
    let sinVal = tiled(expandedDimensions(MLX.sin(freqs), axis: 1), repetitions: [1, 1, 2])
    return ((tensor * cosVal) + (Glm4vHelpers.rotateHalf(tensor) * sinVal)).asType(tensor.dtype)
  }

  func callAsFunction(_ x: MLXArray, cuSeqlens: [Int], rotaryPositionEmbedding: MLXArray) -> MLXArray {
    let seqLen = x.dim(0)
    let qkvOut = qkv(x).reshaped(seqLen, 3, numHeads, -1).transposed(1, 0, 2, 3)
    var q = qkvOut[0]
    var k = qkvOut[1]
    let v = qkvOut[2]

    q = Self.applyRotaryPosEmbVision(q, freqs: rotaryPositionEmbedding)
    k = Self.applyRotaryPosEmbVision(k, freqs: rotaryPositionEmbedding)

    let qT = q.transposed(1, 0, 2).expandedDimensions(axis: 0)
    let kT = k.transposed(1, 0, 2).expandedDimensions(axis: 0)
    let vT = v.transposed(1, 0, 2).expandedDimensions(axis: 0)

    var attnOutputs = [MLXArray]()
    attnOutputs.reserveCapacity(max(1, cuSeqlens.count - 1))
    for i in 0..<(cuSeqlens.count - 1) {
      let start = cuSeqlens[i]
      let end = cuSeqlens[i + 1]
      let output = MLXFast.scaledDotProductAttention(
        queries: qT[0..., 0..., start..<end, 0...],
        keys: kT[0..., 0..., start..<end, 0...],
        values: vT[0..., 0..., start..<end, 0...],
        scale: scale,
        mask: .none
      )
      attnOutputs.append(output)
    }

    let attnOutput = concatenated(attnOutputs, axis: 2)
      .transposed(0, 2, 1, 3)
      .reshaped(seqLen, -1)
    return proj(attnOutput)
  }
}

final class Glm4vVisionMLP: Module, UnaryLayer {
  @ModuleInfo(key: "gate_proj") var gate: Linear
  @ModuleInfo(key: "up_proj") var up: Linear
  @ModuleInfo(key: "down_proj") var down: Linear

  init(_ config: Glm4vConfiguration.VisionConfiguration) {
    self._gate.wrappedValue = Linear(config.hiddenSize, config.outHiddenSize, bias: false)
    self._up.wrappedValue = Linear(config.hiddenSize, config.outHiddenSize, bias: false)
    self._down.wrappedValue = Linear(config.outHiddenSize, config.hiddenSize, bias: false)
  }

  func callAsFunction(_ x: MLXArray) -> MLXArray {
    down(silu(gate(x)) * up(x))
  }
}

final class Glm4vVisionBlock: Module {
  @ModuleInfo var norm1: RMSNorm
  @ModuleInfo var norm2: RMSNorm
  @ModuleInfo(key: "attn") var attention: Glm4vVisionAttention
  @ModuleInfo var mlp: Glm4vVisionMLP

  init(_ config: Glm4vConfiguration.VisionConfiguration, normEps: Float? = nil) {
    let eps = normEps ?? config.rmsNormEps
    self.norm1 = RMSNorm(dimensions: config.hiddenSize, eps: eps)
    self.norm2 = RMSNorm(dimensions: config.hiddenSize, eps: eps)
    self._attention.wrappedValue = Glm4vVisionAttention(config)
    self.mlp = Glm4vVisionMLP(config)
  }

  func callAsFunction(
    _ hiddenStates: MLXArray, cuSeqlens: [Int], rotaryPositionEmbedding: MLXArray
  ) -> MLXArray {
    let h = hiddenStates + attention(
      norm1(hiddenStates), cuSeqlens: cuSeqlens, rotaryPositionEmbedding: rotaryPositionEmbedding
    )
    return h + mlp(norm2(h))
  }
}

final class Glm4vVisionPatchMerger: Module, UnaryLayer {
  @ModuleInfo var proj: Linear
  @ModuleInfo(key: "post_projection_norm") var postProjectionNorm: LayerNorm
  @ModuleInfo(key: "gate_proj") var gate: Linear
  @ModuleInfo(key: "up_proj") var up: Linear
  @ModuleInfo(key: "down_proj") var down: Linear

  init(dim: Int, contextDim: Int) {
    self._proj.wrappedValue = Linear(dim, dim, bias: false)
    self._postProjectionNorm.wrappedValue = LayerNorm(dimensions: dim)
    self._gate.wrappedValue = Linear(dim, contextDim, bias: false)
    self._up.wrappedValue = Linear(dim, contextDim, bias: false)
    self._down.wrappedValue = Linear(contextDim, dim, bias: false)
  }

  func callAsFunction(_ x: MLXArray) -> MLXArray {
    let h = gelu(postProjectionNorm(proj(x)))
    return down(silu(gate(h)) * up(h))
  }
}

final class Glm4vVisionModel: Module {
  @ModuleInfo var embeddings: Glm4vVisionEmbeddings
  @ModuleInfo(key: "patch_embed") var patchEmbed: Glm4vVisionPatchEmbed
  @ModuleInfo(key: "post_conv_layernorm") var postConvLayerNorm: RMSNorm
  @ModuleInfo(key: "blocks") var blocks: [Glm4vVisionBlock]
  @ModuleInfo var downsample: Conv2d
  @ModuleInfo var merger: Glm4vVisionPatchMerger
  @ModuleInfo(key: "post_layernorm") var postLayernorm: RMSNorm

  private let rotaryPosEmb: Glm4vVisionRotaryEmbedding
  let config: Glm4vConfiguration.VisionConfiguration
  let spatialMergeSize: Int

  init(_ config: Glm4vConfiguration.VisionConfiguration, blockNormEps: Float? = nil) {
    self.config = config
    self.spatialMergeSize = config.spatialMergeSize
    self._embeddings.wrappedValue = Glm4vVisionEmbeddings(config)
    self._patchEmbed.wrappedValue = Glm4vVisionPatchEmbed(config)
    self._postConvLayerNorm.wrappedValue = RMSNorm(dimensions: config.hiddenSize, eps: config.rmsNormEps)

    let headDim = config.hiddenSize / config.numHeads
    self.rotaryPosEmb = Glm4vVisionRotaryEmbedding(dimensions: headDim / 2, theta: 10_000.0)
    self._blocks.wrappedValue = (0..<config.depth).map { _ in
      Glm4vVisionBlock(config, normEps: blockNormEps)
    }
    self._downsample.wrappedValue = Conv2d(
      inputChannels: config.hiddenSize,
      outputChannels: config.outHiddenSize,
      kernelSize: IntOrPair(config.spatialMergeSize),
      stride: IntOrPair(config.spatialMergeSize),
      bias: true
    )
    self._merger.wrappedValue = Glm4vVisionPatchMerger(
      dim: config.outHiddenSize, contextDim: config.intermediateSize
    )
    self._postLayernorm.wrappedValue = RMSNorm(dimensions: config.hiddenSize, eps: config.rmsNormEps)
  }

  private func rotaryPositionEmbedding(_ frames: [THW]) -> (rotaryPosEmb: MLXArray, posIds: MLXArray) {
    var positionIds = [MLXArray]()
    for row in frames {
      let (t, h, w) = row.values
      var hposIds = expandedDimensions(MLXArray(0..<h), axis: 1)
      hposIds = repeated(hposIds, count: w, axis: 1)
        .reshaped(h / spatialMergeSize, spatialMergeSize, w / spatialMergeSize, spatialMergeSize)
        .transposed(0, 2, 1, 3)
        .flattened()

      var wposIds = expandedDimensions(MLXArray(0..<w), axis: 0)
      wposIds = repeated(wposIds, count: h, axis: 0)
        .reshaped(h / spatialMergeSize, spatialMergeSize, w / spatialMergeSize, spatialMergeSize)
        .transposed(0, 2, 1, 3)
        .flattened()

      let stacked = MLX.stacked([hposIds, wposIds], axis: -1)
      positionIds.append(tiled(stacked, repetitions: [t, 1]))
    }
    let indices = concatenated(positionIds, axis: 0)
    let maxFrameSize = frames.lazy.map { max($0.h, $0.w) }.max() ?? 0
    let freqs = rotaryPosEmb(sequenceLength: maxFrameSize)[indices].reshaped(indices.dim(0), -1)
    return (freqs, indices)
  }

  func callAsFunction(_ hiddenStates: MLXArray, frames: [THW]) -> MLXArray {
    var h = patchEmbed(hiddenStates)
    h = postConvLayerNorm(h)
    let (rotaryPosEmbedding, posIds) = rotaryPositionEmbedding(frames)
    h = embeddings(h, frames: frames, posIds: posIds)

    var cuSeqlens = [0]
    var cumsum = 0
    for frame in frames {
      for _ in 0..<frame.t {
        cumsum += frame.h * frame.w
        cuSeqlens.append(cumsum)
      }
    }

    for block in blocks {
      h = block(h, cuSeqlens: cuSeqlens, rotaryPositionEmbedding: rotaryPosEmbedding)
    }

    h = postLayernorm(h)
    let hiddenDim = h.dim(-1)
    h = h.reshaped(-1, spatialMergeSize, spatialMergeSize, hiddenDim)
    h = downsample(h).reshaped(-1, downsample.weight.dim(0))
    return merger(h)
  }

  func sanitize(weights: [String: MLXArray]) -> [String: MLXArray] {
    var result = [String: MLXArray]()
    for (k, v) in weights {
      if k.contains("position_id") { continue }
      if k.contains("patch_embed.proj.weight") && v.ndim == 5 {
        let isMLX = v.dim(4) == config.inChannels
          && v.dim(1) == config.temporalPatchSize
          && v.dim(2) == config.patchSize
          && v.dim(3) == config.patchSize
        result[k] = isMLX ? v : v.transposed(0, 2, 3, 4, 1)
      } else if k.contains("downsample.weight") && v.ndim == 4 {
        let isMLX = v.dim(3) == config.hiddenSize
          && v.dim(1) == config.spatialMergeSize
          && v.dim(2) == config.spatialMergeSize
        result[k] = isMLX ? v : v.transposed(0, 2, 3, 1)
      } else {
        result[k] = v
      }
    }
    return result
  }
}

final class Glm4vRotaryEmbedding {
  let mropeSplitIndices: [Int]
  let invFreq: MLXArray

  init(_ config: Glm4vConfiguration.TextConfiguration) {
    var indices = [Int]()
    var cumsum = 0
    for s in config.ropeParameters.mropeSection.dropLast() {
      cumsum += s
      indices.append(cumsum)
    }
    self.mropeSplitIndices = indices
    let dim = Int(Float(config.headDim) * config.ropeParameters.partialRotaryFactor)
    let p = MLXArray(stride(from: 0, to: dim, by: 2)).asType(.int64).asType(.float32) / Float(dim)
    self.invFreq = 1.0 / pow(config.ropeParameters.ropeTheta, p)
  }

  private func applyMrope(_ freqs: MLXArray) -> MLXArray {
    let chunks = split(freqs, indices: mropeSplitIndices, axis: -1)
    let selected = chunks.enumerated().map { i, chunk in chunk[i % 3] }
    return concatenated(selected, axis: -1)
  }

  func callAsFunction(_ x: MLXArray, positionIds: MLXArray) -> (MLXArray, MLXArray) {
    let batchSize = positionIds.dim(1)
    let invFreqExpanded = broadcast(
      invFreq[.newAxis, .newAxis, 0..., .newAxis].asType(.float32),
      to: [3, batchSize, invFreq.dim(0), 1]
    )
    let positionIdsExpanded = positionIds[0..., 0..., .newAxis, 0...].asType(.float32)
    let freqs = matmul(invFreqExpanded, positionIdsExpanded).transposed(0, 1, 3, 2)
    let mropeFreqs = applyMrope(freqs)
    let emb = concatenated([mropeFreqs, mropeFreqs], axis: -1)
    return (MLX.cos(emb).asType(x.dtype), MLX.sin(emb).asType(x.dtype))
  }
}

private final class Glm4vTextAttention: Module {
  let heads: Int
  let kvHeads: Int
  let headDim: Int
  let scale: Float

  @ModuleInfo(key: "q_proj") var wq: Linear
  @ModuleInfo(key: "k_proj") var wk: Linear
  @ModuleInfo(key: "v_proj") var wv: Linear
  @ModuleInfo(key: "o_proj") var wo: Linear

  init(_ args: Glm4vConfiguration.TextConfiguration) {
    let dim = args.hiddenSize
    self.heads = args.attentionHeads
    self.kvHeads = args.kvHeads
    self.headDim = args.headDim
    self.scale = pow(Float(headDim), -0.5)
    self._wq.wrappedValue = Linear(dim, heads * headDim, bias: args.attentionBias)
    self._wk.wrappedValue = Linear(dim, kvHeads * headDim, bias: args.attentionBias)
    self._wv.wrappedValue = Linear(dim, kvHeads * headDim, bias: args.attentionBias)
    self._wo.wrappedValue = Linear(heads * headDim, dim, bias: false)
  }

  private static func applyRotaryPosEmb(
    q: MLXArray, k: MLXArray, cos: MLXArray, sin: MLXArray
  ) -> (MLXArray, MLXArray) {
    var cos = cos[0..., .newAxis, 0..., 0...]
    var sin = sin[0..., .newAxis, 0..., 0...]
    let halfDim = cos.dim(-1) / 2
    cos = Glm4vHelpers.repeatInterleave(cos[.ellipsis, ..<halfDim], repeats: 2, axis: -1)
    sin = Glm4vHelpers.repeatInterleave(sin[.ellipsis, ..<halfDim], repeats: 2, axis: -1)

    let rotaryDim = cos.dim(-1)
    let qRot = q[.ellipsis, ..<rotaryDim]
    let qPass = q[.ellipsis, rotaryDim...]
    let kRot = k[.ellipsis, ..<rotaryDim]
    let kPass = k[.ellipsis, rotaryDim...]

    let qEmbed = (qRot * cos) + (Glm4vHelpers.rotateHalfInterleaved(qRot) * sin)
    let kEmbed = (kRot * cos) + (Glm4vHelpers.rotateHalfInterleaved(kRot) * sin)
    return (
      concatenated([qEmbed, qPass], axis: -1),
      concatenated([kEmbed, kPass], axis: -1)
    )
  }

  func callAsFunction(
    _ x: MLXArray,
    mask: MLXFast.ScaledDotProductAttentionMaskMode,
    cache: KVCache?,
    positionEmbeddings: (MLXArray, MLXArray)
  ) -> MLXArray {
    let (B, L) = (x.dim(0), x.dim(1))
    var queries = wq(x).reshaped(B, L, heads, headDim).transposed(0, 2, 1, 3)
    var keys = wk(x).reshaped(B, L, kvHeads, headDim).transposed(0, 2, 1, 3)
    let values = wv(x).reshaped(B, L, kvHeads, headDim).transposed(0, 2, 1, 3)

    let (cos, sin) = positionEmbeddings
    (queries, keys) = Self.applyRotaryPosEmb(q: queries, k: keys, cos: cos, sin: sin)

    let output = attentionWithCacheUpdate(
      queries: queries, keys: keys, values: values, cache: cache, scale: scale, mask: mask
    )
    .transposed(0, 2, 1, 3)
    .reshaped(B, L, -1)
    return wo(output)
  }
}

private final class Glm4vTextMLP: Module, UnaryLayer {
  @ModuleInfo(key: "gate_up_proj") var gateUpProj: Linear
  @ModuleInfo(key: "down_proj") var down: Linear

  init(dimensions: Int, hiddenDimensions: Int) {
    self._gateUpProj.wrappedValue = Linear(dimensions, hiddenDimensions * 2, bias: false)
    self._down.wrappedValue = Linear(hiddenDimensions, dimensions, bias: false)
  }

  func callAsFunction(_ x: MLXArray) -> MLXArray {
    let parts = split(gateUpProj(x), parts: 2, axis: -1)
    return down(silu(parts[0]) * parts[1])
  }
}

private final class Glm4vDecoderLayer: Module {
  @ModuleInfo(key: "self_attn") var attention: Glm4vTextAttention
  let mlp: Glm4vTextMLP
  @ModuleInfo(key: "input_layernorm") var inputLayerNorm: RMSNorm
  @ModuleInfo(key: "post_self_attn_layernorm") var postSelfAttnLayerNorm: RMSNorm
  @ModuleInfo(key: "post_attention_layernorm") var postAttentionLayerNorm: RMSNorm
  @ModuleInfo(key: "post_mlp_layernorm") var postMlpLayerNorm: RMSNorm

  init(_ args: Glm4vConfiguration.TextConfiguration) {
    self._attention.wrappedValue = Glm4vTextAttention(args)
    self.mlp = Glm4vTextMLP(dimensions: args.hiddenSize, hiddenDimensions: args.intermediateSize)
    self._inputLayerNorm.wrappedValue = RMSNorm(dimensions: args.hiddenSize, eps: args.rmsNormEps)
    self._postSelfAttnLayerNorm.wrappedValue = RMSNorm(dimensions: args.hiddenSize, eps: args.rmsNormEps)
    self._postAttentionLayerNorm.wrappedValue = RMSNorm(dimensions: args.hiddenSize, eps: args.rmsNormEps)
    self._postMlpLayerNorm.wrappedValue = RMSNorm(dimensions: args.hiddenSize, eps: args.rmsNormEps)
  }

  func callAsFunction(
    _ x: MLXArray,
    mask: MLXFast.ScaledDotProductAttentionMaskMode,
    cache: KVCache?,
    positionEmbeddings: (MLXArray, MLXArray)
  ) -> MLXArray {
    var r = x
    var h = attention(
      inputLayerNorm(x), mask: mask, cache: cache, positionEmbeddings: positionEmbeddings
    )
    h = postSelfAttnLayerNorm(h)
    h = r + h
    r = h
    h = postAttentionLayerNorm(h)
    h = mlp(h)
    h = postMlpLayerNorm(h)
    return r + h
  }
}

final class Glm4vTextModel: Module {
  @ModuleInfo(key: "embed_tokens") var embedTokens: Embedding
  fileprivate let layers: [Glm4vDecoderLayer]
  let norm: RMSNorm
  private let rotaryEmb: Glm4vRotaryEmbedding

  init(_ args: Glm4vConfiguration.TextConfiguration) {
    precondition(args.vocabularySize > 0)
    self._embedTokens.wrappedValue = Embedding(
      embeddingCount: args.vocabularySize, dimensions: args.hiddenSize
    )
    self.layers = (0..<args.hiddenLayers).map { _ in Glm4vDecoderLayer(args) }
    self.norm = RMSNorm(dimensions: args.hiddenSize, eps: args.rmsNormEps)
    self.rotaryEmb = Glm4vRotaryEmbedding(args)
  }

  func callAsFunction(
    _ inputs: MLXArray?,
    cache: [KVCache]? = nil,
    inputEmbedding: MLXArray? = nil,
    positionIds: MLXArray? = nil
  ) -> MLXArray {
    var h: MLXArray
    if let inputEmbedding {
      h = inputEmbedding
    } else if let inputs {
      h = embedTokens(inputs)
    } else {
      return MLXArray.zeros([1, 0, embedTokens.weight.dim(1)], dtype: embedTokens.weight.dtype)
    }

    let posIds: MLXArray
    if let positionIds {
      posIds = positionIds
    } else {
      let offset = cache?.first?.offset ?? 0
      let seqLen = h.dim(h.ndim - 2)
      let positions = MLXArray(Int32(offset)..<Int32(offset + seqLen)).expandedDimensions(axis: 0)
      posIds = tiled(positions, repetitions: [3, 1, 1])
    }

    let positionEmbeddings = rotaryEmb(h, positionIds: posIds)
    let mask = createAttentionMask(h: h, cache: cache?.first)
    for (i, layer) in layers.enumerated() {
      h = layer(h, mask: mask, cache: cache?[i], positionEmbeddings: positionEmbeddings)
    }
    return norm(h)
  }
}

final class Glm4vLanguageModel: Module, KVCacheDimensionProvider {
  @ModuleInfo var model: Glm4vTextModel
  @ModuleInfo(key: "lm_head") var lmHead: Linear?
  var kvHeads: [Int]

  init(_ args: Glm4vConfiguration.TextConfiguration) {
    self.model = Glm4vTextModel(args)
    if !args.tieWordEmbeddings {
      self._lmHead.wrappedValue = Linear(args.hiddenSize, args.vocabularySize, bias: false)
    }
    self.kvHeads = Array(repeating: args.kvHeads, count: args.hiddenLayers)
  }

  func callAsFunction(
    _ inputs: MLXArray?,
    cache: [KVCache]? = nil,
    state: LMOutput.State? = nil,
    inputEmbedding: MLXArray? = nil,
    positionIds providedPositionIds: MLXArray? = nil
  ) -> LMOutput {
    let state = state ?? .init()
    var positionIds: MLXArray?
    let cacheOffset = cache?.first?.offset ?? 0
    let seqLen: Int
    if let inputEmbedding {
      seqLen = inputEmbedding.dim(inputEmbedding.ndim - 2)
    } else if let inputs {
      seqLen = inputs.dim(inputs.ndim - 1)
    } else {
      seqLen = 0
    }

    let storedPositionIds = state[glm4vPrecomputedPositionIdsKey]
    if let providedPositionIds {
      positionIds = providedPositionIds
    } else if let storedPositionIds, cacheOffset + seqLen <= storedPositionIds.dim(2) {
      positionIds = storedPositionIds[0..., 0..., cacheOffset..<(cacheOffset + seqLen)]
    } else if let delta = state[glm4vRopeDeltasKey] {
      let batchSize = inputEmbedding?.dim(0) ?? inputs?.dim(0) ?? 1
      var base = MLXArray(Int32(cacheOffset)..<Int32(cacheOffset + seqLen))[.newAxis, 0...]
      base = broadcast(base, to: [batchSize, seqLen]) + delta
      positionIds = broadcast(base[.newAxis, 0..., 0...], to: [3, batchSize, seqLen])
    }

    var out = model(inputs, cache: cache, inputEmbedding: inputEmbedding, positionIds: positionIds)
    if let lmHead {
      out = lmHead(out)
    } else {
      out = model.embedTokens.asLinear(out)
    }
    return LMOutput(logits: out, state: state)
  }
}

final class Glm4vVLM: Module, VLMModel, KVCacheDimensionProvider, LoRAModel {
  @ModuleInfo(key: "vision_tower") private var visionModel: Glm4vVisionModel
  @ModuleInfo(key: "language_model") var languageModel: Glm4vLanguageModel

  let config: Glm4vConfiguration
  var vocabularySize: Int { config.baseConfiguration.vocabularySize }
  var kvHeads: [Int] { languageModel.kvHeads }
  var loraLayers: [Module] { languageModel.model.layers }

  var toolCallFormat: ToolCallFormat? { .glm4 }
  var reasoningConfig: ReasoningConfig? { .thinkTagsWithEnableThinking }

  init(_ config: Glm4vConfiguration) {
    self.config = config
    self._visionModel.wrappedValue = Glm4vVisionModel(config.visionConfiguration)
    self._languageModel.wrappedValue = Glm4vLanguageModel(config.textConfiguration)
  }

  private func getRopeIndex(
    inputIds: MLXArray, imageGridThw: [THW]?, positionOffset: Int = 0
  ) -> (MLXArray, MLXArray) {
    Glm4vHelpers.computeRopeIndex(
      inputIds: inputIds,
      imageGridThw: imageGridThw,
      spatialMergeSize: config.visionConfiguration.spatialMergeSize,
      imageTokenId: config.baseConfiguration.imageTokenId,
      videoTokenId: config.baseConfiguration.videoTokenId,
      positionOffset: positionOffset
    )
  }

  private func visionInputs(_ input: LMInput) -> (pixels: MLXArray, frames: [THW])? {
    guard let image = input.image, let frames = image.frames, !frames.isEmpty else { return nil }
    let dtype = visionModel.patchEmbed.proj.weight.dtype
    return (image.pixels.asType(dtype), frames)
  }

  private func mergedVisionEmbeds(inputIds: MLXArray, pixelValues: MLXArray, frames: [THW]) -> MLXArray {
    var hiddenStates = visionModel(pixelValues, frames: frames)
    if hiddenStates.ndim == 2 {
      hiddenStates = hiddenStates[.newAxis, 0..., 0...]
    }
    return Glm4vHelpers.mergeInputIdsWithImageFeatures(
      inputIds: inputIds,
      inputEmbeds: languageModel.model.embedTokens(inputIds),
      imageFeatures: hiddenStates,
      imageTokenId: config.baseConfiguration.imageTokenId,
      videoTokenId: config.baseConfiguration.videoTokenId
    )
  }

  private func inputEmbeddings(inputIds: MLXArray, pixelValues: MLXArray?, frames: [THW]?)
    -> (MLXArray, MLXArray?, MLXArray)
  {
    guard let pixelValues, let frames else {
      return (languageModel.model.embedTokens(inputIds), nil, MLXArray(Int32(0)))
    }
    let merged = mergedVisionEmbeds(inputIds: inputIds, pixelValues: pixelValues, frames: frames)
    let (positionIds, ropeDeltas) = getRopeIndex(inputIds: inputIds, imageGridThw: frames)
    return (merged, positionIds, ropeDeltas)
  }

  func prepare(
    _ input: LMInput,
    cache: [any KVCache],
    state: LMOutput.State?,
    prefill: PrefillParameters
  ) throws -> PrepareResult {
    let inputIds = input.text.tokens
    let inputIds2D = inputIds.ndim == 1 ? inputIds[.newAxis, 0...] : inputIds
    let cacheOffset = cache.first?.offset ?? 0
    let positionOffset = try Glm4vHelpers.continuationAnchor(
      model: "Glm4v", key: glm4vRopeDeltasKey, cacheOffset: cacheOffset,
      batchSize: inputIds2D.dim(0), state: state
    )

    let window = prefill.resolvedStepSize()
    if inputIds2D.dim(0) == 1, inputIds2D.dim(-1) > 0, cacheOffset > 0 || inputIds2D.dim(-1) > window {
      return try prepareContinuation(
        input, inputIds: inputIds2D, cache: cache, cacheOffset: cacheOffset,
        positionOffset: positionOffset, prefill: prefill
      )
    }

    let vision = visionInputs(input)
    let (embeds, positionIds, ropeDeltas) = inputEmbeddings(
      inputIds: inputIds2D, pixelValues: vision?.pixels, frames: vision?.frames
    )

    var nextState = LMOutput.State()
    nextState[glm4vPrecomputedPositionIdsKey] = positionIds
    nextState[glm4vRopeDeltasKey] = ropeDeltas

    let result = languageModel(nil, cache: cache, state: nextState, inputEmbedding: embeds)
    let total = embeds.dim(1)
    prefill.progress?(total, total)
    return .logits(result)
  }

  private func prepareContinuation(
    _ input: LMInput,
    inputIds: MLXArray,
    cache: [any KVCache],
    cacheOffset: Int,
    positionOffset: Int,
    prefill: PrefillParameters
  ) throws -> PrepareResult {
    let remainderLength = inputIds.dim(-1)
    precondition(remainderLength > 0, "prepareContinuation needs a non-empty remainder")
    let vision = visionInputs(input)
    let embeds = vision.map {
      mergedVisionEmbeds(inputIds: inputIds, pixelValues: $0.pixels, frames: $0.frames)
    }
    let (positionIds, ropeDeltas) = getRopeIndex(
      inputIds: inputIds, imageGridThw: vision?.frames, positionOffset: positionOffset
    )

    func forward(_ range: Range<Int>) -> LMOutput {
      languageModel(
        embeds == nil ? inputIds[0..., range] : nil,
        cache: cache,
        state: nil,
        inputEmbedding: embeds?[0..., range, 0...],
        positionIds: positionIds[0..., 0..., range]
      )
    }

    let processed = try prefill.forEachChunk(total: remainderLength) { range in
      _ = forward(range)
      asyncEval(cache)
    }
    if processed > 0 { eval(cache) }

    let lastLogits = forward(processed..<remainderLength).logits
    prefill.progress?(remainderLength, remainderLength)
    return .logits(
      LMOutput(
        logits: lastLogits,
        state: Glm4vHelpers.continuationResumeState(
          ropeDeltas: ropeDeltas, cacheOffset: cacheOffset, key: glm4vRopeDeltasKey
        )
      )
    )
  }

  func callAsFunction(
    _ input: LMInput.Text, cache: [any KVCache]?, state: LMOutput.State?
  ) -> LMOutput {
    precondition(
      (cache?.first?.offset ?? 0) == 0 || state?[glm4vRopeDeltasKey] != nil,
      "Glm4v cannot continue a warm prompt cache without \(glm4vRopeDeltasKey.id)"
    )
    return languageModel(input.tokens, cache: cache, state: state)
  }

  func sanitize(weights: [String: MLXArray]) -> [String: MLXArray] {
    var transformed = [String: MLXArray]()
    for (key, value) in weights {
      var k = key
      if !k.hasPrefix("vision_tower.") && k.contains("visual") {
        k = k.replacingOccurrences(of: "model.", with: "")
        k = k.replacingOccurrences(of: "visual", with: "vision_tower")
      }
      if k.hasPrefix("model.language_model.") {
        k = k.replacingOccurrences(of: "model.language_model.", with: "language_model.model.")
      }
      if k.hasPrefix("lm_head.") {
        k = k.replacingOccurrences(of: "lm_head.", with: "language_model.lm_head.")
      }
      if config.textConfiguration.tieWordEmbeddings && k.hasPrefix("language_model.lm_head.") {
        continue
      }
      if k.contains("rotary_emb.inv_freq")
        || k.contains("layers.\(config.textConfiguration.hiddenLayers).") {
        continue
      }
      transformed[k] = value
    }
    return visionModel.sanitize(weights: transformed)
  }
}
