// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import MLXLLM
import MLXLMCommon
import MLXNN

// MARK: - Registration & Chat Conventions

/// Native Swift/MLX port of Poolside's Laguna family (`model_type: "laguna"`, `LagunaForCausalLM`,
/// row 2985, `specs/model-family-laguna-row2985.md`):
/// - Hybrid full-attention + sliding-window attention (1:3 dense-first on S-2.1/XS.2; all-full on M.1)
///   with per-layer query head counts (e.g. 48 on full layers, 72 on SWA layers),
/// - Per-head QK RMSNorm and per-layer-type NeoX RoPE (partial-rotary YaRN on full layers, plain RoPE
///   on SWA layers),
/// - Softplus attention output gate (`g_proj` on pre-attention normalized hidden state, per-head or
///   per-element),
/// - Leading dense SwiGLU layers followed by sigmoid-routed sparse MoE with `e_score_correction`
///   selection bias, top-k normalization, `routed_scaling_factor`, and an always-on shared expert.
enum NativeLagunaArchitectureRegistration {
  private static let registration = Task {
    if await !LLMTypeRegistry.shared.contains("laguna") {
      await LLMTypeRegistry.shared.registerModelType("laguna") { data in
        LagunaModel(try JSONDecoder.json5().decode(LagunaConfiguration.self, from: data))
      }
    }
    ChatConventionsRegistry.shared.register(LagunaConventionsResolver())
  }

  static func register() async { await registration.value }
}

enum LagunaChatConventions {
  static let modelType = "laguna"
  static let toolCallFormat: ToolCallFormat = .glm4
  static let endOfTurnToken = "</assistant>"
  static let eosToken = "〈|EOS|〉"

  static let reasoningConfig = ReasoningConfig(
    startDelimiter: "<think>",
    endDelimiter: "</think>",
    promptStrategy: .templateFlag(key: "enable_thinking", defaultOn: true),
    isSpecialToken: true,
    implicitEndDelimiters: ["<tool_call>"]
  )

  /// Default Poolside Laguna chat template (`laguna_glm_thinking_v8`), matching the template
  /// embedded in `poolside/Laguna-S-2.1-GGUF` (`laguna-s-2.1-Q4_K_M.gguf`).
  static let defaultChatTemplate = #"""
{#- Iteration on laguna_glm_thinking_v8/chat_template.jinja -#}
{#- No formatting instructions -#}
{{- "〈|EOS|〉" -}}
{%- set enable_thinking = enable_thinking | default(true) -%}
{%- set add_generation_prompt = add_generation_prompt | default(false) -%}
{%- set preserve_thinking = preserve_thinking | default(false) -%}
{%- set system_message = "You are a helpful, conversationally-fluent assistant made by Poolside. You are here to be helpful to users through natural language conversations." -%}
{%- if messages and messages[0].role == "system" -%}
  {%- set system_message = messages[0].content -%}
  {%- set messages = messages[1:] -%}
{%- endif -%}
{%- set has_sys = system_message and system_message.strip() -%}
{%- if has_sys or tools or enable_thinking -%}
  {{- "<system>" -}}
  {%- if has_sys -%}
    {{- system_message.rstrip() -}}
    {%- if tools -%}{{- "\n\n" -}}{%- endif -%}
  {%- endif -%}
  {%- if tools -%}
    {{- "### Tools\n\n" -}}
    {{- "You may call functions to assist with the user query.\n" -}}
    {{- "All available function signatures are listed below:\n" -}}
    {{- "<available_tools>\n" -}}
    {%- for tool in tools -%}
      {{- (tool | tojson) ~ "\n" -}}
    {%- endfor -%}
    {{- "</available_tools>" -}}
  {%- endif -%}
  {{- "</system>\n" -}}
{%- endif -%}
{%- for message in messages -%}
  {%- set content = message.content if message.content is string else "" -%}
  {%- if message.role == "user" -%}
    {{- "<user>" + content + "</user>\n" -}}
  {%- elif message.role == "assistant" -%}
    {{- "<assistant>" -}}
    {%- set reasoning_content = '' -%}
    {%- if message.reasoning is string -%}
      {%- set reasoning_content = message.reasoning -%}
    {%- elif message.reasoning_content is string -%}
      {%- set reasoning_content = message.reasoning_content -%}
    {%- endif -%}
    {%- if enable_thinking or preserve_thinking -%}
      {{- '<think>' + reasoning_content + '</think>' -}}
    {%- else -%}
      {{- '</think>' -}}
    {%- endif -%}
    {%- if content -%}
      {{- content -}}
    {%- endif -%}
    {%- if message.tool_calls -%}
      {%- for tool_call in message.tool_calls -%}
        {%- set function_data = tool_call.function -%}
        {{- '<tool_call>' + function_data.name -}}
        {%- set _args = function_data.arguments -%}
        {%- for k, v in _args.items() -%}
          {{- "<arg_key>" ~ k ~ "</arg_key>" -}}
          {{- "<arg_value>" -}}{{- v | tojson(ensure_ascii=False) if v is not string else v -}}{{- "</arg_value>" -}}
        {%- endfor -%}
        {{- "</tool_call>" -}}
      {%- endfor -%}
    {%- endif -%}
    {{- "</assistant>\n" -}}
  {%- elif message.role == "tool" -%}
    {{- "<tool_response>" + content + "</tool_response>\n" -}}
  {%- elif message.role == "system" -%}
    {{- "<system>" + content + "</system>\n" -}}
  {%- endif -%}
{%- endfor -%}
{%- if add_generation_prompt -%}
  {{- "<assistant>" -}}
  {%- if enable_thinking -%}
    {{- '<think>' -}}
  {%- else -%}
    {{- '</think>' -}}
  {%- endif -%}
{%- endif -%}
"""#
}

private struct LagunaConventionsResolver: ChatConventionsResolving {
  func toolCallFormat(modelId: String, modelType: String) -> ToolCallFormat? {
    modelType.lowercased() == LagunaChatConventions.modelType ? LagunaChatConventions.toolCallFormat : nil
  }

  func reasoningConfig(modelId: String, modelType: String) -> ReasoningConfig? {
    modelType.lowercased() == LagunaChatConventions.modelType ? LagunaChatConventions.reasoningConfig : nil
  }
}

// MARK: - Configuration

enum LagunaAttentionGatingMode: String, Codable, Equatable, Sendable {
  case perHead = "per-head"
  case perElement = "per-element"
  case none = "none"
}

struct LagunaRoPEConfiguration: Equatable, Sendable {
  let ropeType: String
  let theta: Float
  let partialRotaryFactor: Float
  let factor: Float
  let originalMaxPositionEmbeddings: Int
  let betaFast: Float
  let betaSlow: Float
  let attentionFactor: Float?
  let mscale: Float
  let mscaleAllDim: Float
  let truncate: Bool

  func rotaryDimensions(headDim: Int) -> Int {
    let raw = Int((Float(headDim) * partialRotaryFactor).rounded())
    let clamped = min(max(2, raw), headDim)
    return max(2, (clamped / 2) * 2)
  }

  static func parse(
    _ dict: [String: StringOrNumber]?,
    defaultTheta: Float,
    defaultPartialRotaryFactor: Float = 1.0,
    defaultOrigContext: Int = 8192
  ) -> Self {
    let typeStr: String = {
      if case .string(let s) = dict?["rope_type"] ?? dict?["type"] { return s.lowercased() }
      return "default"
    }()
    let theta = dict?["rope_theta"]?.asFloat() ?? defaultTheta
    let partial = dict?["partial_rotary_factor"]?.asFloat() ?? defaultPartialRotaryFactor
    let factor = dict?["factor"]?.asFloat() ?? 1.0
    let orig = dict?["original_max_position_embeddings"]?.asInt() ?? defaultOrigContext
    let betaFast = dict?["beta_fast"]?.asFloat() ?? 32.0
    let betaSlow = dict?["beta_slow"]?.asFloat() ?? 1.0
    let attnFactor = dict?["attention_factor"]?.asFloat()
      ?? dict?["yarn_attn_factor"]?.asFloat()
    let mscale = dict?["mscale"]?.asFloat() ?? 1.0
    let mscaleAllDim = dict?["mscale_all_dim"]?.asFloat() ?? 0.0
    let truncate: Bool = {
      if let value = dict?["truncate"] {
        switch value {
        case .bool(let b): return b
        case .int(let i): return i != 0
        default: break
        }
      }
      return true
    }()
    return Self(
      ropeType: typeStr,
      theta: theta,
      partialRotaryFactor: partial,
      factor: factor,
      originalMaxPositionEmbeddings: orig,
      betaFast: betaFast,
      betaSlow: betaSlow,
      attentionFactor: attnFactor,
      mscale: mscale,
      mscaleAllDim: mscaleAllDim,
      truncate: truncate
    )
  }
}

private struct LagunaCodingKey: CodingKey {
  var stringValue: String
  var intValue: Int? { nil }
  init?(stringValue: String) { self.stringValue = stringValue }
  init?(intValue: Int) { nil }
  init(_ value: String) { self.stringValue = value }
}

struct LagunaConfiguration: Codable, Sendable {
  let modelType: String
  let vocabularySize: Int
  let hiddenSize: Int
  let intermediateSize: Int
  let moeIntermediateSize: Int
  let sharedExpertIntermediateSize: Int
  let hiddenLayers: Int
  let attentionHeads: Int
  let perLayerAttentionHeads: [Int]
  let kvHeads: Int
  let perLayerKVHeads: [Int]
  let headDim: Int
  let maxPositionEmbeddings: Int
  let rmsNormEps: Float
  let attentionBias: Bool
  let tieWordEmbeddings: Bool
  let slidingWindow: Int?
  let layerTypes: [String]
  let gatingMode: LagunaAttentionGatingMode
  let fullRope: LagunaRoPEConfiguration
  let slidingRope: LagunaRoPEConfiguration

  // MoE parameters
  let numExperts: Int
  let numExpertsPerTok: Int
  let denseLayerIndices: Set<Int>
  let decoderSparseStep: Int
  let scoringFunc: String
  let normTopkProb: Bool
  let routedScalingFactor: Float
  let moeRouterLogitSoftcapping: Float

  var hasSharedExpert: Bool { sharedExpertIntermediateSize > 0 }

  func isMoELayer(_ layerIdx: Int) -> Bool {
    guard numExperts > 1 else { return false }
    if denseLayerIndices.contains(layerIdx) { return false }
    let step = max(1, decoderSparseStep)
    return (layerIdx + 1) % step == 0
  }

  init(from decoder: Decoder) throws {
    let top = try decoder.container(keyedBy: LagunaCodingKey.self)
    let c: KeyedDecodingContainer<LagunaCodingKey> = top.contains(LagunaCodingKey("text_config"))
      ? try top.nestedContainer(keyedBy: LagunaCodingKey.self, forKey: LagunaCodingKey("text_config"))
      : top

    modelType = try c.decodeIfPresent(String.self, forKey: LagunaCodingKey("model_type"))
      ?? (try top.decodeIfPresent(String.self, forKey: LagunaCodingKey("model_type")))
      ?? LagunaChatConventions.modelType
    if let vocab = try c.decodeIfPresent(Int.self, forKey: LagunaCodingKey("vocab_size")) {
      vocabularySize = vocab
    } else {
      vocabularySize = try top.decode(Int.self, forKey: LagunaCodingKey("vocab_size"))
    }
    hiddenSize = try c.decode(Int.self, forKey: LagunaCodingKey("hidden_size"))
    hiddenLayers = try c.decode(Int.self, forKey: LagunaCodingKey("num_hidden_layers"))
    guard vocabularySize > 0, hiddenSize > 0, hiddenLayers > 0, hiddenLayers <= 512 else {
      throw DecodingError.dataCorrupted(
        DecodingError.Context(codingPath: decoder.codingPath, debugDescription: "Invalid Laguna core dimensions."))
    }

    intermediateSize = try c.decodeIfPresent(Int.self, forKey: LagunaCodingKey("intermediate_size"))
      ?? (hiddenSize * 4)
    moeIntermediateSize = try c.decodeIfPresent(Int.self, forKey: LagunaCodingKey("moe_intermediate_size"))
      ?? intermediateSize

    let rawSlidingWindow = try c.decodeIfPresent(Int.self, forKey: LagunaCodingKey("sliding_window"))
    let resolvedSlidingWindow = rawSlidingWindow.flatMap { $0 > 0 ? $0 : nil }
    slidingWindow = resolvedSlidingWindow

    // Resolve layer_types (exact length, else period-4 dense-first when sliding_window > 0, else all full).
    if let explicitTypes = try c.decodeIfPresent([String].self, forKey: LagunaCodingKey("layer_types")),
       explicitTypes.count == hiddenLayers {
      layerTypes = explicitTypes
    } else if resolvedSlidingWindow != nil {
      let period = max(1, (try c.decodeIfPresent(Int.self, forKey: LagunaCodingKey("sliding_window_pattern"))) ?? 4)
      layerTypes = (0..<hiddenLayers).map { ($0 % period == 0) ? "full_attention" : "sliding_attention" }
    } else {
      layerTypes = Array(repeating: "full_attention", count: hiddenLayers)
    }

    // Per-layer query head counts: supports scalar, array, `num_attention_heads_per_layer`, or
    // `sliding_num_attention_heads` / `swa_num_attention_heads`.
    let headArrayFromPerLayer = try? c.decodeIfPresent([Int].self, forKey: LagunaCodingKey("num_attention_heads_per_layer"))
    let headArrayFromMain = try? c.decodeIfPresent([Int].self, forKey: LagunaCodingKey("num_attention_heads"))
    let scalarHeads = try? c.decodeIfPresent(Int.self, forKey: LagunaCodingKey("num_attention_heads"))
    let slidingHeads = (try? c.decodeIfPresent(Int.self, forKey: LagunaCodingKey("sliding_num_attention_heads")))
      ?? (try? c.decodeIfPresent(Int.self, forKey: LagunaCodingKey("swa_num_attention_heads")))
      ?? (try? c.decodeIfPresent(Int.self, forKey: LagunaCodingKey("num_sliding_attention_heads")))

    let resolvedPerLayerHeads: [Int]
    if let arr = headArrayFromPerLayer, arr.count == hiddenLayers {
      resolvedPerLayerHeads = arr
    } else if let arr = headArrayFromMain, arr.count == hiddenLayers {
      resolvedPerLayerHeads = arr
    } else if let base = scalarHeads {
      let swaH = slidingHeads ?? base
      resolvedPerLayerHeads = layerTypes.map { $0 == "sliding_attention" ? swaH : base }
    } else {
      throw DecodingError.keyNotFound(
        LagunaCodingKey("num_attention_heads"),
        DecodingError.Context(codingPath: decoder.codingPath, debugDescription: "Missing Laguna num_attention_heads."))
    }
    guard resolvedPerLayerHeads.allSatisfy({ $0 > 0 && $0 <= 4096 }) else {
      throw DecodingError.dataCorrupted(
        DecodingError.Context(codingPath: decoder.codingPath, debugDescription: "Invalid Laguna attention head counts."))
    }
    perLayerAttentionHeads = resolvedPerLayerHeads
    attentionHeads = scalarHeads ?? resolvedPerLayerHeads.first ?? 1

    // Per-layer KV head counts: scalar or array, defaulting to query head count.
    let kvArray = try? c.decodeIfPresent([Int].self, forKey: LagunaCodingKey("num_key_value_heads"))
    let scalarKV = try? c.decodeIfPresent(Int.self, forKey: LagunaCodingKey("num_key_value_heads"))
    if let arr = kvArray, arr.count == hiddenLayers {
      perLayerKVHeads = arr
    } else if let kv = scalarKV {
      perLayerKVHeads = Array(repeating: kv, count: hiddenLayers)
    } else {
      perLayerKVHeads = resolvedPerLayerHeads
    }
    guard perLayerKVHeads.count == hiddenLayers,
      zip(perLayerAttentionHeads, perLayerKVHeads).allSatisfy({ h, k in k > 0 && k <= 4096 && h % k == 0 }) else {
      throw DecodingError.dataCorrupted(
        DecodingError.Context(codingPath: decoder.codingPath, debugDescription: "Laguna KV heads must divide query heads."))
    }
    kvHeads = perLayerKVHeads.max() ?? 1

    headDim = try c.decodeIfPresent(Int.self, forKey: LagunaCodingKey("head_dim"))
      ?? (hiddenSize / max(1, attentionHeads))
    guard headDim > 0, headDim % 2 == 0 else {
      throw DecodingError.dataCorrupted(
        DecodingError.Context(codingPath: decoder.codingPath, debugDescription: "Laguna head_dim must be positive and even."))
    }

    maxPositionEmbeddings = try c.decodeIfPresent(Int.self, forKey: LagunaCodingKey("max_position_embeddings"))
      ?? 1_048_576
    rmsNormEps = try c.decodeIfPresent(Float.self, forKey: LagunaCodingKey("rms_norm_eps")) ?? 1e-6
    attentionBias = try c.decodeIfPresent(Bool.self, forKey: LagunaCodingKey("attention_bias")) ?? false
    tieWordEmbeddings = try c.decodeIfPresent(Bool.self, forKey: LagunaCodingKey("tie_word_embeddings")) ?? false

    // Attention output gating: "per-head", "per-element", "none", or bool.
    if let gatingStr = try? c.decodeIfPresent(String.self, forKey: LagunaCodingKey("gating")) {
      switch gatingStr.lowercased() {
      case "per-head", "per_head", "head": gatingMode = .perHead
      case "per-element", "per_element", "element", "full": gatingMode = .perElement
      case "none", "false", "off": gatingMode = .none
      default: gatingMode = .perHead
      }
    } else if let gatingBool = try? c.decodeIfPresent(Bool.self, forKey: LagunaCodingKey("gating")) {
      gatingMode = gatingBool ? .perHead : .none
    } else {
      gatingMode = resolvedSlidingWindow != nil ? .perHead : .perElement
    }

    // Per-layer-type RoPE parameters (`rope_parameters["full_attention"]` / `["sliding_attention"]`),
    // falling back to flat `rope_theta`, `rope_scaling`, `partial_rotary_factor`.
    let flatTheta = try c.decodeIfPresent(Float.self, forKey: LagunaCodingKey("rope_theta")) ?? 500_000.0
    let flatPartial = try c.decodeIfPresent(Float.self, forKey: LagunaCodingKey("partial_rotary_factor")) ?? 1.0
    let flatScaling = try c.decodeIfPresent([String: StringOrNumber].self, forKey: LagunaCodingKey("rope_scaling"))
    let ropeParamsMap = try? c.decodeIfPresent(
      [String: [String: StringOrNumber]].self, forKey: LagunaCodingKey("rope_parameters"))

    if let fullDict = ropeParamsMap?["full_attention"] {
      fullRope = LagunaRoPEConfiguration.parse(fullDict, defaultTheta: flatTheta, defaultPartialRotaryFactor: flatPartial)
    } else {
      fullRope = LagunaRoPEConfiguration.parse(flatScaling, defaultTheta: flatTheta, defaultPartialRotaryFactor: flatPartial)
    }
    if let slidingDict = ropeParamsMap?["sliding_attention"] {
      slidingRope = LagunaRoPEConfiguration.parse(slidingDict, defaultTheta: 10_000.0, defaultPartialRotaryFactor: 1.0)
    } else {
      let swaTheta = try c.decodeIfPresent(Float.self, forKey: LagunaCodingKey("rope_local_base_freq")) ?? 10_000.0
      slidingRope = LagunaRoPEConfiguration.parse(nil, defaultTheta: swaTheta, defaultPartialRotaryFactor: 1.0)
    }

    // MoE parameters
    func decodeFirst<T: Decodable>(_ type: T.Type, keys: [String]) throws -> T? {
      for key in keys {
        if let value = try c.decodeIfPresent(type, forKey: LagunaCodingKey(key)) {
          return value
        }
      }
      return nil
    }

    numExperts = try decodeFirst(Int.self, keys: ["num_experts", "n_routed_experts"]) ?? 0
    numExpertsPerTok = try c.decodeIfPresent(Int.self, forKey: LagunaCodingKey("num_experts_per_tok"))
      ?? (numExperts > 1 ? min(10, numExperts) : 1)
    let explicitSharedWidth = try c.decodeIfPresent(
      Int.self, forKey: LagunaCodingKey("shared_expert_intermediate_size"))
    let sharedCount = try decodeFirst(Int.self, keys: ["num_shared_experts", "n_shared_experts"])
      ?? (numExperts > 1 ? 1 : 0)
    if let explicitSharedWidth {
      sharedExpertIntermediateSize = max(0, explicitSharedWidth)
    } else if sharedCount > 0, numExperts > 1 {
      sharedExpertIntermediateSize = moeIntermediateSize * sharedCount
    } else {
      sharedExpertIntermediateSize = 0
    }

    var denseSet = Set(try c.decodeIfPresent([Int].self, forKey: LagunaCodingKey("mlp_only_layers")) ?? [])
    let leadingDense = try decodeFirst(
      Int.self, keys: ["leading_dense_block_count", "first_k_dense_replace", "num_dense_layers"]) ?? 0
    for il in 0..<max(0, min(leadingDense, hiddenLayers)) {
      denseSet.insert(il)
    }
    denseLayerIndices = denseSet
    decoderSparseStep = max(1, (try c.decodeIfPresent(Int.self, forKey: LagunaCodingKey("decoder_sparse_step"))) ?? 1)
    scoringFunc = try decodeFirst(String.self, keys: ["scoring_func", "score_func"]) ?? "sigmoid"
    normTopkProb = try decodeFirst(Bool.self, keys: ["norm_topk_prob", "route_norm"]) ?? true
    routedScalingFactor = try decodeFirst(
      Float.self, keys: ["routed_scaling_factor", "moe_routed_scaling_factor", "route_scale"]) ?? 1.0
    moeRouterLogitSoftcapping = try c.decodeIfPresent(
      Float.self, forKey: LagunaCodingKey("moe_router_logit_softcapping")) ?? 0.0
  }

  func encode(to encoder: Encoder) throws {
    var c = encoder.container(keyedBy: LagunaCodingKey.self)
    try c.encode(modelType, forKey: LagunaCodingKey("model_type"))
    try c.encode(vocabularySize, forKey: LagunaCodingKey("vocab_size"))
    try c.encode(hiddenSize, forKey: LagunaCodingKey("hidden_size"))
    try c.encode(intermediateSize, forKey: LagunaCodingKey("intermediate_size"))
    try c.encode(moeIntermediateSize, forKey: LagunaCodingKey("moe_intermediate_size"))
    try c.encode(sharedExpertIntermediateSize, forKey: LagunaCodingKey("shared_expert_intermediate_size"))
    try c.encode(hiddenLayers, forKey: LagunaCodingKey("num_hidden_layers"))
    try c.encode(perLayerAttentionHeads, forKey: LagunaCodingKey("num_attention_heads_per_layer"))
    try c.encode(attentionHeads, forKey: LagunaCodingKey("num_attention_heads"))
    try c.encode(kvHeads, forKey: LagunaCodingKey("num_key_value_heads"))
    try c.encode(headDim, forKey: LagunaCodingKey("head_dim"))
    try c.encode(maxPositionEmbeddings, forKey: LagunaCodingKey("max_position_embeddings"))
    try c.encode(rmsNormEps, forKey: LagunaCodingKey("rms_norm_eps"))
    try c.encode(attentionBias, forKey: LagunaCodingKey("attention_bias"))
    try c.encode(tieWordEmbeddings, forKey: LagunaCodingKey("tie_word_embeddings"))
    try c.encodeIfPresent(slidingWindow, forKey: LagunaCodingKey("sliding_window"))
    try c.encode(layerTypes, forKey: LagunaCodingKey("layer_types"))
    try c.encode(gatingMode.rawValue, forKey: LagunaCodingKey("gating"))
    try c.encode(numExperts, forKey: LagunaCodingKey("num_experts"))
    try c.encode(numExpertsPerTok, forKey: LagunaCodingKey("num_experts_per_tok"))
    try c.encode(Array(denseLayerIndices).sorted(), forKey: LagunaCodingKey("mlp_only_layers"))
    try c.encode(decoderSparseStep, forKey: LagunaCodingKey("decoder_sparse_step"))
    try c.encode(scoringFunc, forKey: LagunaCodingKey("scoring_func"))
    try c.encode(normTopkProb, forKey: LagunaCodingKey("norm_topk_prob"))
    try c.encode(routedScalingFactor, forKey: LagunaCodingKey("routed_scaling_factor"))
    try c.encode(moeRouterLogitSoftcapping, forKey: LagunaCodingKey("moe_router_logit_softcapping"))
  }
}

// MARK: - Partial-Rotary YaRN RoPE

/// Exact Laguna YaRN RoPE supporting partial rotary dimensions (`dimensions < headDim`) and
/// explicit `attention_factor`, scaling ONLY the rotated `0..<dimensions` slice to match
/// `ggml_compute_forward_rope_flt` (`llama.cpp`) and `modeling_laguna.py`.
final class LagunaYarnRoPE: Module, OffsetLayer, ArrayOffsetLayer {
  let dimensions: Int
  let mscale: Float
  private let _freqs: MLXArray

  init(dimensions: Int, config: LagunaRoPEConfiguration) {
    precondition(dimensions > 0 && dimensions % 2 == 0, "LagunaYarnRoPE dimensions must be positive and even.")
    self.dimensions = dimensions

    let base = config.theta
    let factor = max(1.0, config.factor)
    let origMax = max(1, config.originalMaxPositionEmbeddings)

    func corrDim(_ numRotations: Float) -> Float {
      Float(dimensions) * log(Float(origMax) / (numRotations * 2 * Float.pi)) / (2 * log(base))
    }

    let rawLow = corrDim(config.betaFast)
    let rawHigh = corrDim(config.betaSlow)
    let low = max(Float(0), config.truncate ? floor(rawLow) : rawLow)
    let high = min(Float(dimensions - 1), config.truncate ? ceil(rawHigh) : rawHigh)

    func yarnGetMscale(_ scale: Float, _ m: Float) -> Float {
      scale <= 1 ? 1.0 : (0.1 * m * log(scale) + 1.0)
    }

    if let explicit = config.attentionFactor, explicit.isFinite, explicit > 0 {
      self.mscale = explicit
    } else {
      self.mscale = yarnGetMscale(factor, config.mscale) / yarnGetMscale(factor, config.mscaleAllDim)
    }

    let exponents = MLXArray(stride(from: 0, to: dimensions, by: 2)).asType(.float32) / Float(dimensions)
    let freqExtra = pow(base, exponents)
    let freqInter = factor * freqExtra

    let rampDenom = (high == low) ? Float(0.001) : (high - low)
    let ramp = clip((MLXArray(0 ..< (dimensions / 2)).asType(.float32) - low) / rampDenom, min: 0, max: 1)
    let freqMask = Float(1.0) - ramp
    self._freqs = (freqInter * freqExtra) / (freqInter * freqMask + freqExtra * (Float(1.0) - freqMask))
    super.init()
  }

  private func scaledInput(_ x: MLXArray) -> MLXArray {
    guard mscale != 1.0 else { return x }
    if x.dim(-1) > dimensions {
      let parts = split(x, indices: [dimensions], axis: -1)
      return concatenated([parts[0] * mscale, parts[1]], axis: -1)
    }
    return x * mscale
  }

  func callAsFunction(_ x: MLXArray, offset: Int = 0) -> MLXArray {
    MLXFast.RoPE(
      scaledInput(x),
      dimensions: dimensions,
      traditional: false,
      base: nil,
      scale: 1.0,
      offset: offset,
      freqs: _freqs
    )
  }

  func callAsFunction(_ x: MLXArray, offset: MLXArray) -> MLXArray {
    MLXFast.RoPE(
      scaledInput(x),
      dimensions: dimensions,
      traditional: false,
      base: nil,
      scale: 1.0,
      offset: offset,
      freqs: _freqs
    )
  }
}

private func makeLagunaRoPELayer(headDim: Int, config: LagunaRoPEConfiguration) -> RoPELayer {
  let dims = config.rotaryDimensions(headDim: headDim)
  if ["yarn", "deepseek_yarn", "telechat3-yarn"].contains(config.ropeType), config.factor > 1.0 {
    return LagunaYarnRoPE(dimensions: dims, config: config)
  }
  let scale: Float = (config.ropeType == "linear" && config.factor > 0) ? (1.0 / config.factor) : 1.0
  return RoPE(dimensions: dims, traditional: false, base: config.theta, scale: scale)
}

/// Overflow-safe elementwise softplus computed in float32 (`maximum(x, 0) + log1p(exp(-abs(x)))`).
private func lagunaSoftplus(_ x: MLXArray) -> MLXArray {
  let xf = x.asType(.float32)
  return MLX.maximum(xf, MLXArray(Float(0))) + log1p(exp(-abs(xf)))
}

// MARK: - Attention

private final class LagunaAttention: Module {
  let hiddenSize: Int
  let nHeads: Int
  let nKVHeads: Int
  let headDim: Int
  let useSliding: Bool
  let gatingMode: LagunaAttentionGatingMode
  let scale: Float

  @ModuleInfo(key: "q_proj") var qProj: Linear
  @ModuleInfo(key: "k_proj") var kProj: Linear
  @ModuleInfo(key: "v_proj") var vProj: Linear
  @ModuleInfo(key: "o_proj") var oProj: Linear
  @ModuleInfo(key: "q_norm") var qNorm: RMSNorm
  @ModuleInfo(key: "k_norm") var kNorm: RMSNorm
  @ModuleInfo(key: "g_proj") var gProj: Linear?

  let rope: RoPELayer

  init(_ args: LagunaConfiguration, layerIdx: Int, useSliding: Bool) {
    self.hiddenSize = args.hiddenSize
    self.nHeads = args.perLayerAttentionHeads[layerIdx]
    self.nKVHeads = args.perLayerKVHeads[layerIdx]
    self.headDim = args.headDim
    self.useSliding = useSliding
    self.gatingMode = args.gatingMode
    self.scale = pow(Float(headDim), -0.5)

    self._qProj.wrappedValue = Linear(hiddenSize, nHeads * headDim, bias: args.attentionBias)
    self._kProj.wrappedValue = Linear(hiddenSize, nKVHeads * headDim, bias: args.attentionBias)
    self._vProj.wrappedValue = Linear(hiddenSize, nKVHeads * headDim, bias: args.attentionBias)
    self._oProj.wrappedValue = Linear(nHeads * headDim, hiddenSize, bias: args.attentionBias)
    self._qNorm.wrappedValue = RMSNorm(dimensions: headDim, eps: args.rmsNormEps)
    self._kNorm.wrappedValue = RMSNorm(dimensions: headDim, eps: args.rmsNormEps)

    switch args.gatingMode {
    case .perHead:
      self._gProj.wrappedValue = Linear(hiddenSize, nHeads, bias: false)
    case .perElement:
      self._gProj.wrappedValue = Linear(hiddenSize, nHeads * headDim, bias: false)
    case .none:
      self._gProj.wrappedValue = nil
    }

    let ropeConfig = useSliding ? args.slidingRope : args.fullRope
    self.rope = makeLagunaRoPELayer(headDim: headDim, config: ropeConfig)
  }

  func callAsFunction(
    _ x: MLXArray,
    mask: MLXFast.ScaledDotProductAttentionMaskMode,
    cache: KVCache?
  ) -> MLXArray {
    let (B, L) = (x.dim(0), x.dim(1))

    var queries = qProj(x).reshaped(B, L, nHeads, headDim).transposed(0, 2, 1, 3)
    var keys = kProj(x).reshaped(B, L, nKVHeads, headDim).transposed(0, 2, 1, 3)
    let values = vProj(x).reshaped(B, L, nKVHeads, headDim).transposed(0, 2, 1, 3)

    // Per-head QK RMSNorm before RoPE (matches `laguna.cpp:216-222` and `modeling_laguna.py`).
    queries = qNorm(queries)
    keys = kNorm(keys)

    let offset = cache?.ropeOffset
    queries = applyRotaryPosition(rope, to: queries, offset: offset)
    keys = applyRotaryPosition(rope, to: keys, offset: offset)

    var output = attentionWithCacheUpdate(
      queries: queries,
      keys: keys,
      values: values,
      cache: cache,
      scale: scale,
      mask: mask
    )
    .transposed(0, 2, 1, 3)

    // Softplus output gate projected from the pre-attention normalized input `x`.
    if let gProj {
      let gate = lagunaSoftplus(gProj(x)).asType(output.dtype)
      if gate.dim(-1) == nHeads {
        output = (output * gate.expandedDimensions(axis: -1)).reshaped(B, L, nHeads * headDim)
      } else {
        output = output.reshaped(B, L, nHeads * headDim) * gate
      }
    } else {
      output = output.reshaped(B, L, nHeads * headDim)
    }

    return oProj(output)
  }
}

// MARK: - Dense MLP & Sparse MoE

private final class LagunaDenseMLP: Module, UnaryLayer {
  @ModuleInfo(key: "gate_proj") var gateProj: Linear
  @ModuleInfo(key: "up_proj") var upProj: Linear
  @ModuleInfo(key: "down_proj") var downProj: Linear

  init(dimensions: Int, hiddenDimensions: Int) {
    self._gateProj.wrappedValue = Linear(dimensions, hiddenDimensions, bias: false)
    self._upProj.wrappedValue = Linear(dimensions, hiddenDimensions, bias: false)
    self._downProj.wrappedValue = Linear(hiddenDimensions, dimensions, bias: false)
  }

  func callAsFunction(_ x: MLXArray) -> MLXArray {
    downProj(silu(gateProj(x)) * upProj(x))
  }
}

private final class LagunaSparseMoE: Module, UnaryLayer {
  let numExperts: Int
  let numExpertsPerTok: Int
  let scoringFunc: String
  let normTopkProb: Bool
  let routedScalingFactor: Float
  let routerSoftcap: Float

  @ModuleInfo(key: "gate") var gate: Linear
  @ParameterInfo(key: "e_score_correction") var eScoreCorrection: MLXArray
  @ModuleInfo(key: "switch_mlp") var switchMLP: SwitchGLU
  @ModuleInfo(key: "shared_expert") var sharedExpert: LagunaDenseMLP?

  init(_ args: LagunaConfiguration) {
    self.numExperts = args.numExperts
    self.numExpertsPerTok = min(max(1, args.numExpertsPerTok), args.numExperts)
    self.scoringFunc = args.scoringFunc.lowercased()
    self.normTopkProb = args.normTopkProb
    self.routedScalingFactor = args.routedScalingFactor
    self.routerSoftcap = args.moeRouterLogitSoftcapping

    self._gate.wrappedValue = Linear(args.hiddenSize, args.numExperts, bias: false)
    self._eScoreCorrection.wrappedValue = MLXArray.zeros([args.numExperts])
    self._switchMLP.wrappedValue = SwitchGLU(
      inputDims: args.hiddenSize,
      hiddenDims: args.moeIntermediateSize,
      numExperts: args.numExperts
    )
    if args.hasSharedExpert {
      self._sharedExpert.wrappedValue = LagunaDenseMLP(
        dimensions: args.hiddenSize,
        hiddenDimensions: args.sharedExpertIntermediateSize
      )
    }
  }

  func callAsFunction(_ x: MLXArray) -> MLXArray {
    var logits = gate(x).asType(.float32)
    if routerSoftcap > 0 {
      logits = tanh(logits / routerSoftcap) * routerSoftcap
    }
    let scores: MLXArray
    if scoringFunc == "softmax" {
      scores = softmax(logits, axis: -1, precise: true)
    } else {
      scores = sigmoid(logits)
    }
    // Add selection-only bias (matches `llama-graph.cpp:2331-2333` & `modeling_laguna.py`);
    // unbiased `scores` supply the expert combination weights.
    let selectionScores = scores + eScoreCorrection.asType(.float32)
    let k = numExpertsPerTok
    let inds = argPartition(-selectionScores, kth: k - 1, axis: -1)[.ellipsis, ..<k]
    var weights = takeAlong(scores, inds, axis: -1)

    if normTopkProb && k > 1 {
      let denom = MLX.maximum(weights.sum(axis: -1, keepDims: true), MLXArray(Float(1e-20)))
      weights = weights / denom
    }
    if routedScalingFactor != 1.0 {
      weights = weights * routedScalingFactor
    }

    var y = (switchMLP(x, inds) * weights[.ellipsis, .newAxis]).sum(axis: -2).asType(x.dtype)
    if let sharedExpert {
      y = y + sharedExpert(x)
    }
    return y
  }
}

// MARK: - Decoder Layer & Model

private final class LagunaDecoderLayer: Module {
  let useSliding: Bool

  @ModuleInfo(key: "self_attn") var selfAttn: LagunaAttention
  let mlp: UnaryLayer
  @ModuleInfo(key: "input_layernorm") var inputLayerNorm: RMSNorm
  @ModuleInfo(key: "post_attention_layernorm") var postAttentionLayerNorm: RMSNorm

  init(_ args: LagunaConfiguration, layerIdx: Int) {
    let sliding = args.layerTypes[layerIdx] == "sliding_attention" && args.slidingWindow != nil
    self.useSliding = sliding
    self._selfAttn.wrappedValue = LagunaAttention(args, layerIdx: layerIdx, useSliding: sliding)
    if args.isMoELayer(layerIdx) {
      self.mlp = LagunaSparseMoE(args)
    } else {
      self.mlp = LagunaDenseMLP(dimensions: args.hiddenSize, hiddenDimensions: args.intermediateSize)
    }
    self._inputLayerNorm.wrappedValue = RMSNorm(dimensions: args.hiddenSize, eps: args.rmsNormEps)
    self._postAttentionLayerNorm.wrappedValue = RMSNorm(dimensions: args.hiddenSize, eps: args.rmsNormEps)
  }

  func callAsFunction(
    _ x: MLXArray,
    mask: MLXFast.ScaledDotProductAttentionMaskMode,
    cache: KVCache?
  ) -> MLXArray {
    // Pre-norm only (no post-attention or post-FFN norms; matches `laguna.cpp:199,270,312`).
    let h = x + selfAttn(inputLayerNorm(x), mask: mask, cache: cache)
    return h + mlp(postAttentionLayerNorm(h))
  }
}

final class LagunaModelInner: Module {
  @ModuleInfo(key: "embed_tokens") var embedTokens: Embedding
  fileprivate let layers: [LagunaDecoderLayer]
  @ModuleInfo var norm: RMSNorm

  private let faIdx: Int
  private let swaIdx: Int?
  private let slidingWindow: Int?

  init(_ args: LagunaConfiguration) {
    self._embedTokens.wrappedValue = Embedding(embeddingCount: args.vocabularySize, dimensions: args.hiddenSize)
    self.layers = (0..<args.hiddenLayers).map { LagunaDecoderLayer(args, layerIdx: $0) }
    self._norm.wrappedValue = RMSNorm(dimensions: args.hiddenSize, eps: args.rmsNormEps)
    self.faIdx = self.layers.firstIndex(where: { !$0.useSliding }) ?? 0
    self.swaIdx = self.layers.firstIndex(where: { $0.useSliding })
    self.slidingWindow = args.slidingWindow
  }

  func callAsFunction(_ inputs: MLXArray, cache: [KVCache]? = nil) -> MLXArray {
    // No MuP embedding scaling (`laguna.cpp:178`).
    var h = embedTokens(inputs)
    let faMask = createAttentionMask(h: h, cache: cache?[faIdx])
    let swaMask: MLXFast.ScaledDotProductAttentionMaskMode = {
      guard let swaIdx else { return .none }
      return createAttentionMask(h: h, cache: cache?[swaIdx], windowSize: slidingWindow)
    }()
    for (i, layer) in layers.enumerated() {
      h = layer(h, mask: layer.useSliding ? swaMask : faMask, cache: cache?[i])
    }
    return norm(h)
  }
}

final class LagunaModel: Module, LLMModel, KVCacheDimensionProvider, LoRAModel {
  let vocabularySize: Int
  let kvHeads: [Int]
  let model: LagunaModelInner
  let configuration: LagunaConfiguration
  @ModuleInfo(key: "lm_head") var lmHead: Linear?

  var loraLayers: [Module] { model.layers }
  var toolCallFormat: ToolCallFormat? { LagunaChatConventions.toolCallFormat }

  init(_ args: LagunaConfiguration) {
    self.configuration = args
    self.vocabularySize = args.vocabularySize
    self.kvHeads = args.perLayerKVHeads
    self.model = LagunaModelInner(args)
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
    var processed: [String: MLXArray]
    if weights.keys.contains(where: { $0.hasPrefix("language_model.") }) {
      processed = Dictionary(uniqueKeysWithValues: weights.compactMap { key, value in
        guard key.hasPrefix("language_model.") else { return nil }
        return (String(key.dropFirst("language_model.".count)), value)
      })
    } else {
      processed = weights
    }
    processed = processed.filter { key, _ in
      !key.contains("rotary_emb.inv_freq")
        && (!configuration.tieWordEmbeddings || !key.hasPrefix("lm_head."))
    }

    // Normalize attention gate, router, bias, and shared-expert naming aliases across HF & MLX builds.
    var remapped: [String: MLXArray] = [:]
    remapped.reserveCapacity(processed.count)
    for (key, value) in processed {
      var normalized = key
      if normalized.contains(".self_attn.gate_proj.") {
        normalized = normalized.replacingOccurrences(of: ".self_attn.gate_proj.", with: ".self_attn.g_proj.")
      } else if normalized.contains(".self_attn.o_gate.") {
        normalized = normalized.replacingOccurrences(of: ".self_attn.o_gate.", with: ".self_attn.g_proj.")
      } else if normalized.contains(".self_attn.attn_gate.") {
        normalized = normalized.replacingOccurrences(of: ".self_attn.attn_gate.", with: ".self_attn.g_proj.")
      }
      if normalized.contains(".mlp.router.gate.") {
        normalized = normalized.replacingOccurrences(of: ".mlp.router.gate.", with: ".mlp.gate.")
      } else if normalized.contains(".mlp.router.") {
        normalized = normalized.replacingOccurrences(of: ".mlp.router.", with: ".mlp.gate.")
      }
      if normalized.hasSuffix(".mlp.experts.e_score_correction")
        || normalized.hasSuffix(".mlp.experts.e_score_correction_bias")
        || normalized.hasSuffix(".mlp.gate.e_score_correction")
        || normalized.hasSuffix(".mlp.gate.e_score_correction_bias")
        || normalized.hasSuffix(".mlp.e_score_correction_bias")
        || normalized.hasSuffix(".mlp.expert_bias")
      {
        if let range = normalized.range(of: ".mlp.") {
          normalized = String(normalized[..<range.upperBound]) + "e_score_correction"
        }
      }
      if normalized.contains(".mlp.shared_experts.") {
        normalized = normalized.replacingOccurrences(of: ".mlp.shared_experts.", with: ".mlp.shared_expert.")
      }
      remapped[normalized] = value
    }

    // Normalize routed experts to `mlp.switch_mlp.{gate_proj,up_proj,down_proj}.{weight,scales,biases}`.
    if configuration.numExperts > 1 {
      for layer in 0..<configuration.hiddenLayers where configuration.isMoELayer(layer) {
        let prefix = "model.layers.\(layer).mlp."

        // 1. Unfused per-expert tensors: `experts.0.gate_proj.weight` ... `experts.{E-1}.gate_proj.weight`.
        for proj in ["gate_proj", "up_proj", "down_proj"] {
          for suffix in ["weight", "scales", "biases"] {
            let firstKey = "\(prefix)experts.0.\(proj).\(suffix)"
            guard remapped[firstKey] != nil else { continue }
            var stacked: [MLXArray] = []
            stacked.reserveCapacity(configuration.numExperts)
            for expert in 0..<configuration.numExperts {
              let k = "\(prefix)experts.\(expert).\(proj).\(suffix)"
              if let tensor = remapped.removeValue(forKey: k) { stacked.append(tensor) }
            }
            if stacked.count == configuration.numExperts {
              remapped["\(prefix)switch_mlp.\(proj).\(suffix)"] = MLX.stacked(stacked, axis: 0)
            }
          }
        }

        // 2. Pre-stacked `experts.{gate_proj,up_proj,down_proj}.{weight,scales,biases}`.
        for proj in ["gate_proj", "up_proj", "down_proj"] {
          for suffix in ["weight", "scales", "biases"] {
            let src = "\(prefix)experts.\(proj).\(suffix)"
            if let tensor = remapped.removeValue(forKey: src) {
              remapped["\(prefix)switch_mlp.\(proj).\(suffix)"] = tensor
            }
          }
        }

        // 3. Fused HF `experts.gate_up_proj` ([E, 2*inter, hidden] or [E, hidden, 2*inter]).
        for fusedKey in ["\(prefix)experts.gate_up_proj", "\(prefix)experts.gate_up_proj.weight"] {
          if let fused = remapped.removeValue(forKey: fusedKey), fused.ndim == 3 {
            let inter = configuration.moeIntermediateSize
            let hidden = configuration.hiddenSize
            if fused.dim(1) == 2 * inter && fused.dim(2) == hidden {
              let parts = split(fused, indices: [inter], axis: 1)
              remapped["\(prefix)switch_mlp.gate_proj.weight"] = parts[0]
              remapped["\(prefix)switch_mlp.up_proj.weight"] = parts[1]
            } else if fused.dim(1) == hidden && fused.dim(2) == 2 * inter {
              let transposed = fused.transposed(0, 2, 1)
              let parts = split(transposed, indices: [inter], axis: 1)
              remapped["\(prefix)switch_mlp.gate_proj.weight"] = parts[0]
              remapped["\(prefix)switch_mlp.up_proj.weight"] = parts[1]
            }
          }
        }
        if let down = remapped.removeValue(forKey: "\(prefix)experts.down_proj"), down.ndim == 3 {
          let inter = configuration.moeIntermediateSize
          let hidden = configuration.hiddenSize
          if down.dim(1) == inter && down.dim(2) == hidden && inter != hidden {
            remapped["\(prefix)switch_mlp.down_proj.weight"] = down.transposed(0, 2, 1)
          } else {
            remapped["\(prefix)switch_mlp.down_proj.weight"] = down
          }
        }
      }
    }

    return remapped
  }

  func newCache(parameters: GenerateParameters?) throws -> [KVCache] {
    try model.layers.map { layer in
      try makeHybridAttentionKVCache(
        parameters: parameters,
        slidingWindow: configuration.slidingWindow,
        usesSlidingWindow: layer.useSliding
      )
    }
  }
}
