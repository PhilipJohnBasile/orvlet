// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Native MLX Swift implementations for Row 3335 (`specs/orvlet-engine-llama4-row3335.md`):
// - `llama4` (text MoE + iRoPE chunked attention + NoPE query temperature tuning; VLM early-fusion
//   with `Llama4UnfoldConvolution`, 2D complex vision RoPE, pixel-shuffle adapter, and projector)
// - `llama4_text` (dense Llama 4 text decoder with `no_rope_layers` and weightless QK RMSNorm)
// - `mllama` (Llama 3.2 Vision cross-attention VLM with tiled vision tower and gated cross-attention)
//
// Grounded strictly in `mlx_lm.models.llama4`, `mlx_lm.models.llama4_text`,
// `mlx_vlm.models.llama4`, and `mlx_vlm.models.mllama`.

import Foundation
import MLX
import MLXLLM
import MLXLMCommon
import MLXNN
import MLXVLM

// MARK: - Registration

enum NativeLlama4ArchitectureRegistration {
  static let languageModelTypes: Set<String> = ["llama4", "llama4_text"]
  static let visionModelTypes: Set<String> = ["llama4", "mllama"]

  private static let registration = Task {
    if await !LLMTypeRegistry.shared.contains("llama4") {
      await LLMTypeRegistry.shared.registerModelType("llama4") { data in
        NativeLlama4Model(try NativeLlama4Configuration.decode(from: data))
      }
    }
    if await !LLMTypeRegistry.shared.contains("llama4_text") {
      await LLMTypeRegistry.shared.registerModelType("llama4_text") { data in
        NativeLlama4TextModel(try NativeLlama4TextOnlyConfiguration.decode(from: data))
      }
    }
    if await !VLMTypeRegistry.shared.contains("llama4") {
      await VLMTypeRegistry.shared.registerModelType("llama4") { data in
        NativeLlama4VLM(try NativeLlama4Configuration.decode(from: data))
      }
    }
    if await !VLMTypeRegistry.shared.contains("mllama") {
      await VLMTypeRegistry.shared.registerModelType("mllama") { data in
        NativeMllamaVLM(try NativeMllamaConfiguration.decode(from: data))
      }
    }
    ChatConventionsRegistry.shared.register(NativeLlama4ConventionsResolver())
  }

  static func register() async { await registration.value }
}

private struct NativeLlama4ConventionsResolver: ChatConventionsResolving {
  func toolCallFormat(modelId: String, modelType: String) -> ToolCallFormat? {
    switch modelType.lowercased() {
    case "llama4", "llama4_text", "mllama": .llama3
    default: nil
    }
  }
}

// MARK: - Shared Helpers

private func llama4Invalid(_ message: String) -> CoreFailure {
  CoreFailure(code: "invalid_model", message: message)
}

private func llama4Int(_ dict: [String: Any], _ key: String) -> Int? {
  if let v = dict[key] as? Int { return v }
  if let n = dict[key] as? NSNumber, CFGetTypeID(n) != CFBooleanGetTypeID() { return n.intValue }
  return nil
}

private func llama4Float(_ dict: [String: Any], _ key: String) -> Float? {
  if let n = dict[key] as? NSNumber, CFGetTypeID(n) != CFBooleanGetTypeID() { return n.floatValue }
  return nil
}

private func llama4Bool(_ dict: [String: Any], _ key: String) -> Bool? {
  if let b = dict[key] as? Bool { return b }
  return nil
}

private func llama4DecodeRopeScaling(_ raw: Any?) -> [String: StringOrNumber]? {
  guard let dict = raw as? [String: Any],
    let data = try? JSONSerialization.data(withJSONObject: dict)
  else { return nil }
  return try? JSONDecoder.json5().decode([String: StringOrNumber].self, from: data)
}

private func llama4WeightlessRMSNorm(_ x: MLXArray, eps: Float) -> MLXArray {
  let ones = MLXArray.ones([x.dim(-1)], dtype: x.dtype)
  return MLXFast.rmsNorm(x, weight: ones, eps: eps)
}

private func llama4PixelShuffle(_ input: MLXArray, shuffleRatio: Float) -> MLXArray {
  // Matches `mlx_vlm.models.base.pixel_shuffle`: [B, num_patches, C] -> [B, num_patches * r^2, C / r^2]
  let b = input.dim(0)
  let numPatches = input.dim(1)
  let c = input.dim(2)
  let side = Int(Double(numPatches).squareRoot().rounded())
  let hOut = Int((Float(side) * shuffleRatio).rounded())
  let wOut = Int((Float(side) * shuffleRatio).rounded())
  let cMid = Int((Float(c) / shuffleRatio).rounded())
  let cOut = Int((Float(c) / (shuffleRatio * shuffleRatio)).rounded())

  var x = input.reshaped(b, side, side, c)
  x = x.reshaped(b, side, wOut, cMid).transposed(0, 2, 1, 3)
  x = x.reshaped(b, hOut, wOut, cOut).transposed(0, 2, 1, 3)
  return x.reshaped(b, -1, cOut)
}

// MARK: - Chunked KV Cache (matches `mlx_lm.models.cache.ChunkedKVCache`)

final class NativeLlama4ChunkedKVCache: KVCache {
  private var keys: MLXArray?
  private var values: MLXArray?
  var offset: Int = 0
  let chunkSize: Int
  private(set) var startPosition: Int = 0
  var step: Int = 256

  init(chunkSize: Int) {
    self.chunkSize = max(1, chunkSize)
  }

  var maxSize: Int? { chunkSize }

  func innerState() -> [MLXArray] {
    [keys, values].compactMap { $0 }
  }

  func maybeTrimFront() {
    guard let keys, let values else { return }
    let valid = offset - startPosition
    if valid > chunkSize {
      let trim = valid - chunkSize
      startPosition += trim
      self.keys = keys[.ellipsis, trim..<valid, 0...]
      self.values = values[.ellipsis, trim..<valid, 0...]
    }
  }

  func update(keys newKeys: MLXArray, values newValues: MLXArray) -> (MLXArray, MLXArray) {
    let prev = offset - startPosition
    if self.keys == nil || (prev + newKeys.dim(2)) > self.keys!.dim(2) {
      let b = newKeys.dim(0)
      let kvHeads = newKeys.dim(1)
      let kDim = newKeys.dim(3)
      let vDim = newValues.dim(3)
      let nSteps = (step + newKeys.dim(2) - 1) / step
      let allocK = MLXArray.zeros([b, kvHeads, nSteps * step, kDim], dtype: newKeys.dtype)
      let allocV = MLXArray.zeros([b, kvHeads, nSteps * step, vDim], dtype: newValues.dtype)
      if var curK = self.keys, var curV = self.values {
        if prev % step != 0 {
          curK = curK[.ellipsis, ..<prev, 0...]
          curV = curV[.ellipsis, ..<prev, 0...]
        }
        self.keys = concatenated([curK, allocK], axis: 2)
        self.values = concatenated([curV, allocV], axis: 2)
      } else {
        self.keys = allocK
        self.values = allocV
      }
    }
    offset += newKeys.dim(2)
    let end = offset - startPosition
    self.keys![.ellipsis, prev..<end, 0...] = newKeys
    self.values![.ellipsis, prev..<end, 0...] = newValues
    return (self.keys![.ellipsis, ..<end, 0...], self.values![.ellipsis, ..<end, 0...])
  }

  var state: [MLXArray] {
    get {
      guard let keys, let values else { return [] }
      let valid = offset - startPosition
      return [keys[.ellipsis, ..<valid, 0...], values[.ellipsis, ..<valid, 0...]]
    }
    set {
      guard newValue.count == 2 else {
        fatalError("NativeLlama4ChunkedKVCache state requires 2 arrays")
      }
      self.keys = newValue[0]
      self.values = newValue[1]
      self.offset = startPosition + newValue[0].dim(2)
    }
  }

  var metaState: [String] {
    get { [String(chunkSize), String(startPosition), String(offset)] }
    set {
      if newValue.count >= 2 {
        self.startPosition = Int(newValue[1]) ?? 0
      }
      if newValue.count >= 3 {
        self.offset = Int(newValue[2]) ?? self.offset
      }
    }
  }

  var isTrimmable: Bool { true }

  @discardableResult
  func trim(_ n: Int) -> Int {
    let trimmed = min(offset - startPosition, n)
    offset -= trimmed
    return trimmed
  }

  func makeMask(n: Int, windowSize: Int?, returnArray: Bool) -> MLXFast.ScaledDotProductAttentionMaskMode {
    if n == 1 { return .none }
    if returnArray || (windowSize != nil && n > windowSize!) {
      return .array(createCausalMask(n: n, offset: offset, windowSize: windowSize))
    }
    return .causal
  }

  func copy() -> any KVCache {
    let dup = NativeLlama4ChunkedKVCache(chunkSize: chunkSize)
    dup.step = step
    dup.startPosition = startPosition
    let s = state
    if !s.isEmpty { dup.state = s.map { $0[.ellipsis] } }
    dup.offset = offset
    return dup
  }
}

// MARK: - 1. Llama 4 Configuration

struct NativeLlama4TextConfiguration: Equatable, Sendable {
  let modelType: String
  let hiddenSize: Int
  let intermediateSize: Int
  let intermediateSizeMLP: Int
  let numHiddenLayers: Int
  let numAttentionHeads: Int
  let numKeyValueHeads: Int
  let headDim: Int
  let vocabSize: Int
  let maxPositionEmbeddings: Int
  let rmsNormEps: Float
  let ropeTheta: Float
  let ropeScaling: [String: StringOrNumber]?
  let attentionBias: Bool
  let attentionChunkSize: Int
  let interleaveMoELayerStep: Int
  let numLocalExperts: Int
  let numExpertsPerTok: Int
  let useQkNorm: Bool
  let attnTemperatureTuning: Int
  let floorScale: Float
  let attnScale: Float
  let noRopeLayers: [Int]?
  let moeLayers: [Int]?
  let tieWordEmbeddings: Bool

  func layerUsesRope(_ layerIdx: Int) -> Bool {
    if let noRopeLayers, layerIdx < noRopeLayers.count {
      return noRopeLayers[layerIdx] != 0
    }
    return (layerIdx + 1) % 4 != 0
  }

  func layerIsMoE(_ layerIdx: Int) -> Bool {
    guard numLocalExperts > 1 else { return false }
    if let moeLayers { return moeLayers.contains(layerIdx) }
    return (layerIdx % max(1, interleaveMoELayerStep)) == (max(1, interleaveMoELayerStep) - 1)
  }

  static func decode(from dict: [String: Any], fallbackRoot: [String: Any]) throws -> Self {
    func intVal(_ key: String) -> Int? { llama4Int(dict, key) ?? llama4Int(fallbackRoot, key) }
    func floatVal(_ key: String) -> Float? { llama4Float(dict, key) ?? llama4Float(fallbackRoot, key) }
    func boolVal(_ key: String) -> Bool? { llama4Bool(dict, key) ?? llama4Bool(fallbackRoot, key) }

    guard let hiddenSize = intVal("hidden_size"), hiddenSize > 0,
      let numHiddenLayers = intVal("num_hidden_layers"), numHiddenLayers > 0,
      let numAttentionHeads = intVal("num_attention_heads"), numAttentionHeads > 0,
      let vocabSize = intVal("vocab_size"), vocabSize > 0
    else {
      throw llama4Invalid("Llama 4 text config requires positive hidden_size, num_hidden_layers, num_attention_heads, and vocab_size.")
    }
    let numKeyValueHeads = intVal("num_key_value_heads") ?? numAttentionHeads
    let headDim = intVal("head_dim") ?? (hiddenSize / numAttentionHeads)
    guard numKeyValueHeads > 0, numAttentionHeads.isMultiple(of: numKeyValueHeads), headDim > 0 else {
      throw llama4Invalid("Llama 4 text config has invalid head geometry.")
    }
    let intermediateSize = intVal("intermediate_size") ?? (hiddenSize * 4)
    let intermediateSizeMLP = intVal("intermediate_size_mlp") ?? intermediateSize
    let attentionChunkSize = intVal("attention_chunk_size") ?? 8192
    guard attentionChunkSize > 0 else {
      throw llama4Invalid("Llama 4 attention_chunk_size must be positive.")
    }
    let interleaveStep = intVal("interleave_moe_layer_step") ?? 1
    guard interleaveStep > 0 else {
      throw llama4Invalid("Llama 4 interleave_moe_layer_step must be positive.")
    }
    let numLocalExperts = intVal("num_local_experts") ?? 0
    let numExpertsPerTok = intVal("num_experts_per_tok") ?? 1
    if numLocalExperts > 1 {
      guard (1...numLocalExperts).contains(numExpertsPerTok) else {
        throw llama4Invalid("Llama 4 num_experts_per_tok must be in 1...num_local_experts.")
      }
    }

    let attnTempTuning: Int
    if let b = boolVal("attn_temperature_tuning") {
      attnTempTuning = b ? 4 : 0
    } else {
      attnTempTuning = intVal("attn_temperature_tuning") ?? 4
    }

    let noRope: [Int]?
    if let arr = (dict["no_rope_layers"] as? [Int]) ?? (fallbackRoot["no_rope_layers"] as? [Int]),
      arr.count == numHiddenLayers {
      noRope = arr
    } else {
      noRope = nil
    }
    let moeLayers = (dict["moe_layers"] as? [Int]) ?? (fallbackRoot["moe_layers"] as? [Int])

    return Self(
      modelType: (dict["model_type"] as? String) ?? (fallbackRoot["model_type"] as? String) ?? "llama4_text",
      hiddenSize: hiddenSize,
      intermediateSize: intermediateSize,
      intermediateSizeMLP: intermediateSizeMLP,
      numHiddenLayers: numHiddenLayers,
      numAttentionHeads: numAttentionHeads,
      numKeyValueHeads: numKeyValueHeads,
      headDim: headDim,
      vocabSize: vocabSize,
      maxPositionEmbeddings: intVal("max_position_embeddings") ?? 131_072,
      rmsNormEps: floatVal("rms_norm_eps") ?? 1e-5,
      ropeTheta: floatVal("rope_theta") ?? 500_000.0,
      ropeScaling: llama4DecodeRopeScaling(dict["rope_scaling"] ?? fallbackRoot["rope_scaling"]),
      attentionBias: boolVal("attention_bias") ?? false,
      attentionChunkSize: attentionChunkSize,
      interleaveMoELayerStep: interleaveStep,
      numLocalExperts: numLocalExperts,
      numExpertsPerTok: numExpertsPerTok,
      useQkNorm: boolVal("use_qk_norm") ?? true,
      attnTemperatureTuning: attnTempTuning,
      floorScale: floatVal("floor_scale") ?? 8192.0,
      attnScale: floatVal("attn_scale") ?? 0.1,
      noRopeLayers: noRope,
      moeLayers: moeLayers,
      tieWordEmbeddings: boolVal("tie_word_embeddings") ?? false
    )
  }
}

struct NativeLlama4VisionConfiguration: Equatable, Sendable {
  let modelType: String
  let hiddenSize: Int
  let imageSize: Int
  let intermediateSize: Int
  let normEps: Float
  let numAttentionHeads: Int
  let numChannels: Int
  let numHiddenLayers: Int
  let patchSize: Int
  let pixelShuffleRatio: Float
  let projectorInputDim: Int
  let projectorOutputDim: Int
  let ropeTheta: Float
  let visionOutputDim: Int

  static func decode(from dict: [String: Any]) throws -> Self {
    guard let hiddenSize = llama4Int(dict, "hidden_size"), hiddenSize > 0,
      let imageSize = llama4Int(dict, "image_size"), imageSize > 0,
      let patchSize = llama4Int(dict, "patch_size"), patchSize > 0,
      imageSize.isMultiple(of: patchSize),
      let numAttentionHeads = llama4Int(dict, "num_attention_heads"), numAttentionHeads > 0,
      hiddenSize.isMultiple(of: numAttentionHeads),
      let numHiddenLayers = llama4Int(dict, "num_hidden_layers"), numHiddenLayers > 0
    else {
      throw llama4Invalid("Llama 4 vision_config has invalid geometry.")
    }
    let intermediateSize = llama4Int(dict, "intermediate_size") ?? (hiddenSize * 4)
    let pixelShuffleRatio = llama4Float(dict, "pixel_shuffle_ratio") ?? 0.5
    let projectorInputDim = llama4Int(dict, "projector_input_dim") ?? intermediateSize
    let projectorOutputDim = llama4Int(dict, "projector_output_dim") ?? projectorInputDim
    let visionOutputDim = llama4Int(dict, "vision_output_dim") ?? projectorOutputDim
    return Self(
      modelType: (dict["model_type"] as? String) ?? "llama4_vision_model",
      hiddenSize: hiddenSize,
      imageSize: imageSize,
      intermediateSize: intermediateSize,
      normEps: llama4Float(dict, "norm_eps") ?? 1e-5,
      numAttentionHeads: numAttentionHeads,
      numChannels: llama4Int(dict, "num_channels") ?? 3,
      numHiddenLayers: numHiddenLayers,
      patchSize: patchSize,
      pixelShuffleRatio: pixelShuffleRatio,
      projectorInputDim: projectorInputDim,
      projectorOutputDim: projectorOutputDim,
      ropeTheta: llama4Float(dict, "rope_theta") ?? 10_000.0,
      visionOutputDim: visionOutputDim
    )
  }
}

struct NativeLlama4Configuration: Equatable, Sendable {
  let modelType: String
  let textConfig: NativeLlama4TextConfiguration
  let visionConfig: NativeLlama4VisionConfiguration?
  let imageTokenIndex: Int

  static func decode(from data: Data) throws -> Self {
    guard let root = try JSONSerialization.jsonObject(with: data) as? [String: Any] else {
      throw llama4Invalid("Llama 4 config.json is not a JSON object.")
    }
    let textDict = (root["text_config"] as? [String: Any]) ?? root
    let text = try NativeLlama4TextConfiguration.decode(from: textDict, fallbackRoot: root)
    let vision: NativeLlama4VisionConfiguration?
    if let visionDict = root["vision_config"] as? [String: Any], !visionDict.isEmpty {
      vision = try NativeLlama4VisionConfiguration.decode(from: visionDict)
    } else {
      vision = nil
    }
    let imageTokenIndex = llama4Int(root, "image_token_index") ?? llama4Int(root, "image_token_id") ?? 200_092
    return Self(
      modelType: (root["model_type"] as? String) ?? "llama4",
      textConfig: text,
      visionConfig: vision,
      imageTokenIndex: imageTokenIndex
    )
  }
}

// MARK: - Llama 4 Language Layers

private final class NativeLlama4Attention: Module {
  let config: NativeLlama4TextConfiguration
  let useRope: Bool
  let useQkNorm: Bool
  let scale: Float

  @ModuleInfo(key: "q_proj") var qProj: Linear
  @ModuleInfo(key: "k_proj") var kProj: Linear
  @ModuleInfo(key: "v_proj") var vProj: Linear
  @ModuleInfo(key: "o_proj") var oProj: Linear

  let rope: RoPELayer?

  init(_ config: NativeLlama4TextConfiguration, layerIdx: Int) {
    self.config = config
    let useRope = config.layerUsesRope(layerIdx)
    self.useRope = useRope
    self.useQkNorm = config.useQkNorm && useRope
    let headDim = config.headDim
    self.scale = pow(Float(headDim), -0.5)
    self._qProj.wrappedValue = Linear(config.hiddenSize, config.numAttentionHeads * headDim, bias: config.attentionBias)
    self._kProj.wrappedValue = Linear(config.hiddenSize, config.numKeyValueHeads * headDim, bias: config.attentionBias)
    self._vProj.wrappedValue = Linear(config.hiddenSize, config.numKeyValueHeads * headDim, bias: config.attentionBias)
    self._oProj.wrappedValue = Linear(config.numAttentionHeads * headDim, config.hiddenSize, bias: config.attentionBias)
    if useRope {
      self.rope = initializeRope(
        dims: headDim,
        base: config.ropeTheta,
        traditional: true,
        scalingConfig: config.ropeScaling,
        maxPositionEmbeddings: config.maxPositionEmbeddings
      )
    } else {
      self.rope = nil
    }
    super.init()
  }

  func callAsFunction(_ x: MLXArray, mask: MLXFast.ScaledDotProductAttentionMaskMode, cache: KVCache?) -> MLXArray {
    let b = x.dim(0)
    let l = x.dim(1)
    var queries = qProj(x).reshaped(b, l, config.numAttentionHeads, config.headDim).transposed(0, 2, 1, 3)
    var keys = kProj(x).reshaped(b, l, config.numKeyValueHeads, config.headDim).transposed(0, 2, 1, 3)
    var values = vProj(x).reshaped(b, l, config.numKeyValueHeads, config.headDim).transposed(0, 2, 1, 3)

    let offset = cache?.offset ?? 0
    if let rope {
      let ropeOffset = cache?.ropeOffset ?? .scalar(0)
      queries = applyRotaryPosition(rope, to: queries, offset: ropeOffset)
      keys = applyRotaryPosition(rope, to: keys, offset: ropeOffset)
    }

    if useQkNorm {
      queries = llama4WeightlessRMSNorm(queries, eps: 1e-6)
      keys = llama4WeightlessRMSNorm(keys, eps: 1e-6)
    }

    if config.attnTemperatureTuning != 0 && !useRope {
      let positions = MLXArray(Int32(offset + 1) ..< Int32(offset + l + 1)).asType(.float32)
      let attnScales = (MLX.log(MLX.floor(positions / config.floorScale) + 1.0) * config.attnScale + 1.0)[0..., .newAxis]
      queries = (queries.asType(.float32) * attnScales).asType(queries.dtype)
    }

    if let cache {
      (keys, values) = cache.update(keys: keys, values: values)
    }

    var effectiveMask = mask
    if useRope, case .array(let arr) = mask {
      let keyLen = keys.dim(2)
      if arr.dim(-1) != keyLen {
        effectiveMask = .array(arr[.ellipsis, (-keyLen)...])
      }
    }

    let output = MLXFast.scaledDotProductAttention(
      queries: queries, keys: keys, values: values, scale: scale, mask: effectiveMask
    )
    .transposed(0, 2, 1, 3)
    .reshaped(b, l, -1)
    return oProj(output)
  }
}

private final class NativeLlama4MLP: Module, UnaryLayer {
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

private final class NativeLlama4MoE: Module, UnaryLayer {
  let topK: Int
  let numExperts: Int

  @ModuleInfo(key: "experts") var experts: SwitchGLU
  @ModuleInfo(key: "router") var router: Linear
  @ModuleInfo(key: "shared_expert") var sharedExpert: NativeLlama4MLP

  init(_ config: NativeLlama4TextConfiguration) {
    self.topK = config.numExpertsPerTok
    self.numExperts = config.numLocalExperts
    self._experts.wrappedValue = SwitchGLU(
      inputDims: config.hiddenSize, hiddenDims: config.intermediateSize, numExperts: config.numLocalExperts
    )
    self._router.wrappedValue = Linear(config.hiddenSize, config.numLocalExperts, bias: false)
    self._sharedExpert.wrappedValue = NativeLlama4MLP(
      hiddenSize: config.hiddenSize, intermediateSize: config.intermediateSize
    )
    super.init()
  }

  func callAsFunction(_ x: MLXArray) -> MLXArray {
    let logits = router(x)
    let k = min(max(1, topK), numExperts)
    let indices = stopGradient(argPartition(-logits, kth: k - 1, axis: -1)[.ellipsis, ..<k])
    let rawScores = takeAlong(logits, indices, axis: -1)
    let scores = sigmoid(rawScores.asType(.float32)).asType(x.dtype)
    // Llama 4 pre-scales the routed token input by sigmoid(router_logit) BEFORE the nonlinear SwiGLU.
    let routed: MLXArray
    if k == 1 {
      routed = experts(x * scores, indices).squeezed(axis: -2)
    } else {
      var acc = MLXArray.zeros(like: x)
      for slot in 0..<k {
        let slotScore = scores[.ellipsis, slot..<(slot + 1)]
        let slotIndex = indices[.ellipsis, slot..<(slot + 1)]
        acc = acc + experts(x * slotScore, slotIndex).squeezed(axis: -2)
      }
      routed = acc
    }
    return routed + sharedExpert(x)
  }
}

private final class NativeLlama4TransformerBlock: Module {
  let useChunkedAttention: Bool
  let isMoELayer: Bool

  @ModuleInfo(key: "self_attn") var selfAttn: NativeLlama4Attention
  @ModuleInfo(key: "feed_forward") var feedForward: Module
  @ModuleInfo(key: "input_layernorm") var inputLayerNorm: RMSNorm
  @ModuleInfo(key: "post_attention_layernorm") var postAttentionLayerNorm: RMSNorm

  init(_ config: NativeLlama4TextConfiguration, layerIdx: Int) {
    self.useChunkedAttention = config.layerUsesRope(layerIdx)
    self.isMoELayer = config.layerIsMoE(layerIdx)
    self._selfAttn.wrappedValue = NativeLlama4Attention(config, layerIdx: layerIdx)
    if isMoELayer {
      self._feedForward.wrappedValue = NativeLlama4MoE(config)
    } else {
      self._feedForward.wrappedValue = NativeLlama4MLP(
        hiddenSize: config.hiddenSize, intermediateSize: config.intermediateSizeMLP
      )
    }
    self._inputLayerNorm.wrappedValue = RMSNorm(dimensions: config.hiddenSize, eps: config.rmsNormEps)
    self._postAttentionLayerNorm.wrappedValue = RMSNorm(dimensions: config.hiddenSize, eps: config.rmsNormEps)
    super.init()
  }

  func callAsFunction(_ x: MLXArray, mask: MLXFast.ScaledDotProductAttentionMaskMode, cache: KVCache?) -> MLXArray {
    let h = x + selfAttn(inputLayerNorm(x), mask: mask, cache: cache)
    let ffOut = (feedForward as! UnaryLayer)(postAttentionLayerNorm(h))
    return h + ffOut
  }
}

final class NativeLlama4Backbone: Module {
  let config: NativeLlama4TextConfiguration
  @ModuleInfo(key: "embed_tokens") var embedTokens: Embedding
  fileprivate let layers: [NativeLlama4TransformerBlock]
  let norm: RMSNorm
  private let firstGlobalIdx: Int
  private let firstChunkedIdx: Int?

  init(_ config: NativeLlama4TextConfiguration) {
    self.config = config
    self._embedTokens.wrappedValue = Embedding(embeddingCount: config.vocabSize, dimensions: config.hiddenSize)
    self.layers = (0..<config.numHiddenLayers).map { NativeLlama4TransformerBlock(config, layerIdx: $0) }
    self.norm = RMSNorm(dimensions: config.hiddenSize, eps: config.rmsNormEps)
    self.firstGlobalIdx = self.layers.firstIndex(where: { !$0.useChunkedAttention }) ?? 0
    self.firstChunkedIdx = self.layers.firstIndex(where: { $0.useChunkedAttention })
    super.init()
  }

  static func createChunkedAttentionMask(seqLen: Int, chunkSize: Int, start: Int, offset: Int) -> MLXArray {
    let end = offset + seqLen
    let linds = MLXArray(Int32(start) ..< Int32(end))
    let rinds = MLXArray(Int32(offset) ..< Int32(end))[0..., .newAxis]
    let chunk = Int32(chunkSize)
    let blockPos = MLX.abs((linds.floorDivide(chunk)) - (rinds.floorDivide(chunk)))
    let tokenPos = linds .<= rinds
    return (blockPos .== Int32(0)) .&& tokenPos
  }

  func callAsFunction(_ inputs: MLXArray?, inputsEmbeds: MLXArray? = nil, cache: [KVCache]? = nil) -> MLXArray {
    var h = inputsEmbeds ?? embedTokens(inputs!)
    var start = 0
    var offset = 0
    if let cache {
      for (idx, c) in cache.enumerated() where idx < layers.count && layers[idx].useChunkedAttention {
        (c as? NativeLlama4ChunkedKVCache)?.maybeTrimFront()
      }
      if let chunkIdx = firstChunkedIdx, chunkIdx < cache.count {
        start = (cache[chunkIdx] as? NativeLlama4ChunkedKVCache)?.startPosition ?? 0
        offset = cache[chunkIdx].offset
      } else if let first = cache.first {
        offset = first.offset
      }
    }

    let chunkMask: MLXFast.ScaledDotProductAttentionMaskMode = .array(
      Self.createChunkedAttentionMask(
        seqLen: h.dim(1), chunkSize: config.attentionChunkSize, start: start, offset: offset
      )
    )
    let globalMask = createAttentionMask(
      h: h, cache: (cache != nil && firstGlobalIdx < cache!.count) ? cache![firstGlobalIdx] : nil
    )

    for (idx, layer) in layers.enumerated() {
      let c = (cache != nil && idx < cache!.count) ? cache![idx] : nil
      let layerMask = layer.useChunkedAttention ? chunkMask : globalMask
      h = layer(h, mask: layerMask, cache: c)
    }
    return norm(h)
  }
}

final class NativeLlama4LanguageModel: Module {
  let config: NativeLlama4TextConfiguration
  @ModuleInfo(key: "model") var model: NativeLlama4Backbone
  @ModuleInfo(key: "lm_head") var lmHead: Linear?

  init(_ config: NativeLlama4TextConfiguration) {
    self.config = config
    self._model.wrappedValue = NativeLlama4Backbone(config)
    if !config.tieWordEmbeddings {
      self._lmHead.wrappedValue = Linear(config.hiddenSize, config.vocabSize, bias: false)
    }
    super.init()
  }

  func callAsFunction(_ inputs: MLXArray?, inputsEmbeds: MLXArray? = nil, cache: [KVCache]? = nil) -> MLXArray {
    let out = model(inputs, inputsEmbeds: inputsEmbeds, cache: cache)
    return lmHead.map { $0(out) } ?? model.embedTokens.asLinear(out)
  }

  var layers: [Module] { model.layers }

  func makeCache() -> [KVCache] {
    model.layers.map { layer -> KVCache in
      if layer.useChunkedAttention {
        return NativeLlama4ChunkedKVCache(chunkSize: config.attentionChunkSize)
      }
      return KVCacheSimple()
    }
  }
}

private enum NativeLlama4Sanitizer {
  static func sanitizeLanguageWeights(
    _ weights: [String: MLXArray],
    config: NativeLlama4TextConfiguration,
    stripVision: Bool
  ) -> [String: MLXArray] {
    var result: [String: MLXArray] = [:]
    for (rawKey, value) in weights {
      if rawKey.contains("rotary_emb.inv_freq") || rawKey.contains("position_ids") { continue }
      if stripVision && (rawKey.contains("vision_model") || rawKey.contains("multi_modal_projector")) {
        continue
      }
      var key = rawKey
      if key.hasPrefix("model.language_model.") {
        key = "language_model.model." + String(key.dropFirst("model.language_model.".count))
      } else if key.hasPrefix("model.") {
        key = "language_model." + key
      } else if key.hasPrefix("lm_head.") {
        key = "language_model." + key
      }
      if config.tieWordEmbeddings && key.hasPrefix("language_model.lm_head.") {
        continue
      }
      result[key] = value
    }

    for l in 0..<config.numHiddenLayers {
      let prefix = "language_model.model.layers.\(l).feed_forward.experts"
      // Fused 3D HF gate_up_proj [E, D, 2*H] -> split & swapaxes(1, 2) -> [E, H, D]
      if let gateUp = result.removeValue(forKey: "\(prefix).gate_up_proj") {
        let parts = split(gateUp, parts: 2, axis: -1)
        result["\(prefix).gate_proj.weight"] = parts[0].swappedAxes(1, 2)
        result["\(prefix).up_proj.weight"] = parts[1].swappedAxes(1, 2)
      }
      if let down = result.removeValue(forKey: "\(prefix).down_proj") {
        result["\(prefix).down_proj.weight"] = down.swappedAxes(1, 2)
      }
      // Split gate_up_proj.{weight,scales,biases} (axis 1) if present
      for suffix in ["weight", "scales", "biases"] {
        if let fused = result.removeValue(forKey: "\(prefix).gate_up_proj.\(suffix)") {
          let parts = split(fused, parts: 2, axis: 1)
          result["\(prefix).gate_proj.\(suffix)"] = parts[0]
          result["\(prefix).up_proj.\(suffix)"] = parts[1]
        }
      }
      // Stack per-expert weights experts.{e}.{gate_proj,up_proj,down_proj}.{weight,scales,biases}
      if config.numLocalExperts > 1 {
        for proj in ["gate_proj", "up_proj", "down_proj"] {
          for suffix in ["weight", "scales", "biases"] {
            guard result["\(prefix).0.\(proj).\(suffix)"] != nil else { continue }
            var stackedList: [MLXArray] = []
            stackedList.reserveCapacity(config.numLocalExperts)
            var complete = true
            for e in 0..<config.numLocalExperts {
              guard let t = result["\(prefix).\(e).\(proj).\(suffix)"] else {
                complete = false
                break
              }
              stackedList.append(t)
            }
            if complete {
              for e in 0..<config.numLocalExperts {
                result.removeValue(forKey: "\(prefix).\(e).\(proj).\(suffix)")
              }
              result["\(prefix).\(proj).\(suffix)"] = stacked(stackedList, axis: 0)
            }
          }
        }
      }
    }
    return result
  }
}

final class NativeLlama4Model: Module, LLMModel, KVCacheDimensionProvider, LoRAModel {
  let config: NativeLlama4Configuration
  @ModuleInfo(key: "language_model") var languageModel: NativeLlama4LanguageModel

  var vocabularySize: Int { config.textConfig.vocabSize }
  var kvHeads: [Int] { Array(repeating: config.textConfig.numKeyValueHeads, count: config.textConfig.numHiddenLayers) }
  var loraLayers: [Module] { languageModel.layers }

  init(_ config: NativeLlama4Configuration) {
    self.config = config
    self._languageModel.wrappedValue = NativeLlama4LanguageModel(config.textConfig)
    super.init()
  }

  func callAsFunction(_ inputs: MLXArray, cache: [KVCache]?) -> MLXArray {
    languageModel(inputs, cache: cache)
  }

  func newCache(parameters: GenerateParameters?) throws -> [KVCache] {
    languageModel.makeCache()
  }

  func sanitize(weights: [String: MLXArray]) -> [String: MLXArray] {
    NativeLlama4Sanitizer.sanitizeLanguageWeights(weights, config: config.textConfig, stripVision: true)
  }
}

// MARK: - Llama 4 Vision Tower & VLM (`mlx_vlm.models.llama4`)

private final class NativeLlama4UnfoldConvolution: Module {
  let patchSize: Int
  @ModuleInfo(key: "linear") var linear: Linear

  init(_ config: NativeLlama4VisionConfiguration) {
    self.patchSize = config.patchSize
    self._linear.wrappedValue = Linear(
      config.numChannels * config.patchSize * config.patchSize,
      config.hiddenSize,
      bias: false
    )
    super.init()
  }

  func callAsFunction(_ pixelValues: MLXArray) -> MLXArray {
    // pixelValues: [B, C, H, W] -> unfold non-overlapping p x p patches -> [B, (H/p)*(W/p), C*p*p]
    let b = pixelValues.dim(0)
    let c = pixelValues.dim(1)
    let h = pixelValues.dim(2)
    let w = pixelValues.dim(3)
    let gh = h / patchSize
    let gw = w / patchSize
    let patches = pixelValues
      .reshaped(b, c, gh, patchSize, gw, patchSize)
      .transposed(0, 2, 4, 1, 3, 5)
      .reshaped(b, gh * gw, c * patchSize * patchSize)
    return linear(patches)
  }
}

private struct NativeLlama4VisionRotaryEmbedding {
  let cosFreqs: MLXArray
  let sinFreqs: MLXArray

  init(_ config: NativeLlama4VisionConfiguration) {
    let idx = config.imageSize / config.patchSize
    let total = idx * idx
    var imgIds = Array(0..<total).map { Int32($0) }
    imgIds.append(-2) // ID_CLS_TOKEN
    let imgIdx = MLXArray(imgIds).reshaped(total + 1, 1)
    let freqX = (imgIdx % Int32(idx)).asType(.float32)
    let freqY = imgIdx.floorDivide(Int32(idx)).asType(.float32)

    let freqDim = (config.hiddenSize / config.numAttentionHeads) / 2
    let halfFreq = freqDim / 2
    let arangeVals = MLXArray(stride(from: 0, to: freqDim, by: 2)).asType(.float32)[..<halfFreq]
    let ropeFreq = 1.0 / MLX.pow(config.ropeTheta, arangeVals / Float(freqDim))

    let fxExp = (freqX + 1.0)[.ellipsis, .newAxis] * ropeFreq[.newAxis, .newAxis, 0...]
    let fyExp = (freqY + 1.0)[.ellipsis, .newAxis] * ropeFreq[.newAxis, .newAxis, 0...]

    func repeat2(_ t: MLXArray) -> MLXArray {
      let s = t.shape
      return repeated(t.expandedDimensions(axis: -1), count: 2, axis: -1)
        .reshaped(Array(s.dropLast()) + [s.last! * 2])
    }

    let fx = repeat2(fxExp)
    let fy = repeat2(fyExp)
    let combined = concatenated([fx, fy], axis: -1)
    // Stride ::2 along last axis matches `mlx_vlm/models/llama4/vision.py`
    let strideIdx = MLXArray(stride(from: 0, to: combined.dim(-1), by: 2).map(Int32.init))
    var freqs = combined.take(strideIdx, axis: -1)
    let clsMask = imgIdx.reshaped(-1, 1, 1) .< Int32(0)
    freqs = MLX.where(clsMask, MLXArray.zeros(like: freqs), freqs)
    // Shape: [num_patches, 1, headDim/2] -> reshape to [1, num_patches, 1, headDim/2] for [B, L, H, D/2]
    self.cosFreqs = MLX.cos(freqs).reshaped(1, total + 1, 1, -1)
    self.sinFreqs = MLX.sin(freqs).reshaped(1, total + 1, 1, -1)
  }

  func apply(to x: MLXArray) -> MLXArray {
    // x: [B, L, H, D]
    let xf = x.asType(.float32).reshaped(x.dim(0), x.dim(1), x.dim(2), -1, 2)
    let real = xf[.ellipsis, 0]
    let imag = xf[.ellipsis, 1]
    let outReal = real * cosFreqs - imag * sinFreqs
    let outImag = real * sinFreqs + imag * cosFreqs
    return stacked([outReal, outImag], axis: -1)
      .reshaped(x.dim(0), x.dim(1), x.dim(2), x.dim(3))
      .asType(x.dtype)
  }
}

private final class NativeLlama4VisionAttention: Module {
  let numHeads: Int
  let headDim: Int
  let scale: Float

  @ModuleInfo(key: "q_proj") var qProj: Linear
  @ModuleInfo(key: "k_proj") var kProj: Linear
  @ModuleInfo(key: "v_proj") var vProj: Linear
  @ModuleInfo(key: "o_proj") var oProj: Linear

  init(_ config: NativeLlama4VisionConfiguration) {
    self.numHeads = config.numAttentionHeads
    self.headDim = config.hiddenSize / config.numAttentionHeads
    self.scale = pow(Float(self.headDim), -0.5)
    let projDim = numHeads * headDim
    self._qProj.wrappedValue = Linear(config.hiddenSize, projDim, bias: true)
    self._kProj.wrappedValue = Linear(config.hiddenSize, projDim, bias: true)
    self._vProj.wrappedValue = Linear(config.hiddenSize, projDim, bias: true)
    self._oProj.wrappedValue = Linear(projDim, config.hiddenSize, bias: true)
    super.init()
  }

  func callAsFunction(_ x: MLXArray, rotary: NativeLlama4VisionRotaryEmbedding) -> MLXArray {
    let b = x.dim(0)
    let l = x.dim(1)
    let q = rotary.apply(to: qProj(x).reshaped(b, l, numHeads, headDim)).transposed(0, 2, 1, 3)
    let k = rotary.apply(to: kProj(x).reshaped(b, l, numHeads, headDim)).transposed(0, 2, 1, 3)
    let v = vProj(x).reshaped(b, l, numHeads, headDim).transposed(0, 2, 1, 3)
    let out = MLXFast.scaledDotProductAttention(queries: q, keys: k, values: v, scale: scale, mask: .none)
      .transposed(0, 2, 1, 3)
      .reshaped(b, l, -1)
    return oProj(out)
  }
}

private final class NativeLlama4VisionMLP: Module, UnaryLayer {
  let isProjector: Bool
  @ModuleInfo(key: "fc1") var fc1: Linear
  @ModuleInfo(key: "fc2") var fc2: Linear

  init(_ config: NativeLlama4VisionConfiguration, bias: Bool = true, isProjector: Bool = false) {
    self.isProjector = isProjector
    let fc1In = isProjector ? config.intermediateSize : config.hiddenSize
    let fc1Out = isProjector ? config.projectorInputDim : config.intermediateSize
    let fc2In = isProjector ? config.projectorOutputDim : config.intermediateSize
    let fc2Out = isProjector ? config.projectorOutputDim : config.hiddenSize
    self._fc1.wrappedValue = Linear(fc1In, fc1Out, bias: bias)
    self._fc2.wrappedValue = Linear(fc2In, fc2Out, bias: bias)
    super.init()
  }

  func callAsFunction(_ x: MLXArray) -> MLXArray {
    let h = geluFastApproximate(fc1(x))
    return isProjector ? geluFastApproximate(fc2(h)) : fc2(h)
  }
}

private final class NativeLlama4VisionPixelShuffleMLP: Module, UnaryLayer {
  let pixelShuffleRatio: Float
  @ModuleInfo(key: "mlp") var mlp: NativeLlama4VisionMLP

  init(_ config: NativeLlama4VisionConfiguration) {
    self.pixelShuffleRatio = config.pixelShuffleRatio
    self._mlp.wrappedValue = NativeLlama4VisionMLP(config, bias: false, isProjector: true)
    super.init()
  }

  func callAsFunction(_ x: MLXArray) -> MLXArray {
    mlp(llama4PixelShuffle(x, shuffleRatio: pixelShuffleRatio))
  }
}

private final class NativeLlama4VisionEncoderLayer: Module {
  @ModuleInfo(key: "self_attn") var selfAttn: NativeLlama4VisionAttention
  @ModuleInfo(key: "mlp") var mlp: NativeLlama4VisionMLP
  @ModuleInfo(key: "input_layernorm") var inputLayerNorm: LayerNorm
  @ModuleInfo(key: "post_attention_layernorm") var postAttentionLayerNorm: LayerNorm

  init(_ config: NativeLlama4VisionConfiguration) {
    self._selfAttn.wrappedValue = NativeLlama4VisionAttention(config)
    self._mlp.wrappedValue = NativeLlama4VisionMLP(config)
    self._inputLayerNorm.wrappedValue = LayerNorm(dimensions: config.hiddenSize, eps: config.normEps)
    self._postAttentionLayerNorm.wrappedValue = LayerNorm(dimensions: config.hiddenSize, eps: config.normEps)
    super.init()
  }

  func callAsFunction(_ x: MLXArray, rotary: NativeLlama4VisionRotaryEmbedding) -> MLXArray {
    let h = x + selfAttn(inputLayerNorm(x), rotary: rotary)
    return h + mlp(postAttentionLayerNorm(h))
  }
}

private final class NativeLlama4VisionEncoder: Module {
  let layers: [NativeLlama4VisionEncoderLayer]

  init(_ config: NativeLlama4VisionConfiguration) {
    self.layers = (0..<config.numHiddenLayers).map { _ in NativeLlama4VisionEncoderLayer(config) }
    super.init()
  }

  func callAsFunction(_ x: MLXArray, rotary: NativeLlama4VisionRotaryEmbedding) -> MLXArray {
    var h = x
    for layer in layers { h = layer(h, rotary: rotary) }
    return h
  }
}

final class NativeLlama4VisionModel: Module {
  let config: NativeLlama4VisionConfiguration
  @ParameterInfo(key: "class_embedding") var classEmbedding: MLXArray
  @ParameterInfo(key: "positional_embedding_vlm") var positionalEmbeddingVLM: MLXArray
  @ModuleInfo(key: "patch_embedding") fileprivate var patchEmbedding: NativeLlama4UnfoldConvolution
  @ModuleInfo(key: "layernorm_pre") var layernormPre: LayerNorm
  @ModuleInfo(key: "layernorm_post") var layernormPost: LayerNorm
  @ModuleInfo(key: "model") fileprivate var encoder: NativeLlama4VisionEncoder
  @ModuleInfo(key: "vision_adapter") fileprivate var visionAdapter: NativeLlama4VisionPixelShuffleMLP
  private let rotary: NativeLlama4VisionRotaryEmbedding

  init(_ config: NativeLlama4VisionConfiguration) {
    self.config = config
    let numPatches = (config.imageSize / config.patchSize) * (config.imageSize / config.patchSize) + 1
    let scale = pow(Float(config.hiddenSize), -0.5)
    self._classEmbedding.wrappedValue = MLXRandom.normal([config.hiddenSize]) * scale
    self._positionalEmbeddingVLM.wrappedValue = MLXRandom.normal([numPatches, config.hiddenSize]) * scale
    self._patchEmbedding.wrappedValue = NativeLlama4UnfoldConvolution(config)
    self._layernormPre.wrappedValue = LayerNorm(dimensions: config.hiddenSize, eps: config.normEps)
    self._layernormPost.wrappedValue = LayerNorm(dimensions: config.hiddenSize, eps: config.normEps)
    self._encoder.wrappedValue = NativeLlama4VisionEncoder(config)
    self._visionAdapter.wrappedValue = NativeLlama4VisionPixelShuffleMLP(config)
    self.rotary = NativeLlama4VisionRotaryEmbedding(config)
    super.init()
  }

  func callAsFunction(_ pixelValues: MLXArray) -> MLXArray {
    let tiles = pixelValues.dim(0)
    var h = patchEmbedding(pixelValues)
    let cls = broadcast(classEmbedding.reshaped(1, 1, config.hiddenSize), to: [tiles, 1, config.hiddenSize])
    h = concatenated([h, cls], axis: 1)
    h = h + positionalEmbeddingVLM
    h = layernormPre(h)
    h = encoder(h, rotary: rotary)
    h = layernormPost(h)
    // Drop trailing CLS token before pixel shuffle adapter
    h = h[0..., ..<(h.dim(1) - 1), 0...]
    return visionAdapter(h)
  }
}

final class NativeLlama4MultiModalProjector: Module, UnaryLayer {
  @ModuleInfo(key: "linear_1") var linear1: Linear

  init(visionOutputDim: Int, textHiddenSize: Int) {
    self._linear1.wrappedValue = Linear(visionOutputDim, textHiddenSize, bias: false)
    super.init()
  }

  func callAsFunction(_ x: MLXArray) -> MLXArray {
    linear1(x)
  }
}

final class NativeLlama4VLM: Module, VLMModel, KVCacheDimensionProvider {
  let config: NativeLlama4Configuration
  @ModuleInfo(key: "vision_model") var visionModel: NativeLlama4VisionModel?
  @ModuleInfo(key: "multi_modal_projector") var multiModalProjector: NativeLlama4MultiModalProjector?
  @ModuleInfo(key: "language_model") var languageModel: NativeLlama4LanguageModel

  var vocabularySize: Int { config.textConfig.vocabSize }
  var kvHeads: [Int] { Array(repeating: config.textConfig.numKeyValueHeads, count: config.textConfig.numHiddenLayers) }
  var loraLayers: [Module] { languageModel.layers }

  init(_ config: NativeLlama4Configuration) {
    self.config = config
    if let visionConfig = config.visionConfig {
      self._visionModel.wrappedValue = NativeLlama4VisionModel(visionConfig)
      self._multiModalProjector.wrappedValue = NativeLlama4MultiModalProjector(
        visionOutputDim: visionConfig.visionOutputDim,
        textHiddenSize: config.textConfig.hiddenSize
      )
    }
    self._languageModel.wrappedValue = NativeLlama4LanguageModel(config.textConfig)
    super.init()
  }

  func mergedInputEmbeddings(inputIds: MLXArray, pixelValues: MLXArray?) -> MLXArray {
    let inputsEmbeds = languageModel.model.embedTokens(inputIds)
    guard let pixelValues, let visionModel, let multiModalProjector else {
      return inputsEmbeds
    }
    let features = visionModel(pixelValues)
    let flatFeatures = features.reshaped(-1, features.dim(-1))
    let projected = multiModalProjector(flatFeatures).asType(inputsEmbeds.dtype)

    let batch = inputIds.dim(0)
    let imageMask = inputIds .== Int32(config.imageTokenIndex)
    var outputs: [MLXArray] = []
    outputs.reserveCapacity(batch)
    var featureStart = 0
    for b in 0..<batch {
      let bMask = imageMask[b]
      let count = bMask.asType(.int32).sum().item(Int.self)
      if count > 0 {
        let slice = projected[featureStart ..< (featureStart + count)]
        let cumsum = MLX.cumsum(bMask.asType(.int32))
        let indices = MLX.where(bMask, cumsum - Int32(1), Int32(0))
        let gathered = slice.take(indices, axis: 0)
        outputs.append(MLX.where(bMask.expandedDimensions(axis: -1), gathered, inputsEmbeds[b]))
        featureStart += count
      } else {
        outputs.append(inputsEmbeds[b])
      }
    }
    return stacked(outputs, axis: 0)
  }

  func forward(inputIds: MLXArray, pixelValues: MLXArray? = nil, cache: [KVCache]? = nil) -> MLXArray {
    let embeds = mergedInputEmbeddings(inputIds: inputIds, pixelValues: pixelValues)
    return languageModel(nil, inputsEmbeds: embeds, cache: cache)
  }

  func prepare(_ input: LMInput, cache: [any KVCache], state: LMOutput.State?, prefill: PrefillParameters) throws -> PrepareResult {
    let ids = input.text.tokens.ndim == 1 ? input.text.tokens[.newAxis, 0...] : input.text.tokens
    let logits = forward(inputIds: ids, pixelValues: input.image?.pixels, cache: cache)
    let total = ids.dim(1)
    prefill.progress?(total, total)
    return .logits(LMOutput(logits: logits, state: state))
  }

  func callAsFunction(_ input: LMInput.Text, cache: [any KVCache]?, state: LMOutput.State?) -> LMOutput {
    let ids = input.tokens.ndim == 1 ? input.tokens[.newAxis, 0...] : input.tokens
    return LMOutput(logits: languageModel(ids, cache: cache), state: state)
  }

  func newCache(parameters: GenerateParameters?) throws -> [KVCache] {
    languageModel.makeCache()
  }

  func sanitize(weights: [String: MLXArray]) -> [String: MLXArray] {
    NativeLlama4Sanitizer.sanitizeLanguageWeights(weights, config: config.textConfig, stripVision: false)
  }
}

// MARK: - 2. Dense Llama 4 Text (`llama4_text`, `mlx_lm.models.llama4_text`)

struct NativeLlama4TextOnlyConfiguration: Equatable, Sendable {
  let modelType: String
  let hiddenSize: Int
  let numAttentionHeads: Int
  let numHiddenLayers: Int
  let vocabSize: Int
  let intermediateSize: Int
  let intermediateSizeMLP: Int
  let numKeyValueHeads: Int
  let rmsNormEps: Float
  let ropeTheta: Float
  let headDim: Int
  let tieWordEmbeddings: Bool
  let noRopeLayers: [Int]
  let useQkNorm: Bool

  static func decode(from data: Data) throws -> Self {
    guard let root = try JSONSerialization.jsonObject(with: data) as? [String: Any] else {
      throw llama4Invalid("llama4_text config.json is not a JSON object.")
    }
    let c = (root["text_config"] as? [String: Any]) ?? root
    func intVal(_ k: String) -> Int? { llama4Int(c, k) ?? llama4Int(root, k) }
    func floatVal(_ k: String) -> Float? { llama4Float(c, k) ?? llama4Float(root, k) }
    func boolVal(_ k: String) -> Bool? { llama4Bool(c, k) ?? llama4Bool(root, k) }

    guard let hiddenSize = intVal("hidden_size"), hiddenSize > 0,
      let numAttentionHeads = intVal("num_attention_heads"), numAttentionHeads > 0,
      let numHiddenLayers = intVal("num_hidden_layers"), numHiddenLayers > 0,
      let vocabSize = intVal("vocab_size"), vocabSize > 0
    else {
      throw llama4Invalid("llama4_text requires positive hidden_size, num_attention_heads, num_hidden_layers, and vocab_size.")
    }
    let numKeyValueHeads = intVal("num_key_value_heads") ?? numAttentionHeads
    let headDim = intVal("head_dim") ?? (hiddenSize / numAttentionHeads)
    guard numKeyValueHeads > 0, numAttentionHeads.isMultiple(of: numKeyValueHeads), headDim > 0 else {
      throw llama4Invalid("llama4_text has invalid head geometry.")
    }
    let intermediateSize = intVal("intermediate_size") ?? (hiddenSize * 4)
    let intermediateSizeMLP = intVal("intermediate_size_mlp") ?? intermediateSize
    let noRope: [Int]
    if let arr = (c["no_rope_layers"] as? [Int]) ?? (root["no_rope_layers"] as? [Int]),
      arr.count == numHiddenLayers {
      noRope = arr
    } else {
      noRope = (0..<numHiddenLayers).map { ($0 + 1) % 4 != 0 ? 1 : 0 }
    }
    return Self(
      modelType: (c["model_type"] as? String) ?? "llama4_text",
      hiddenSize: hiddenSize,
      numAttentionHeads: numAttentionHeads,
      numHiddenLayers: numHiddenLayers,
      vocabSize: vocabSize,
      intermediateSize: intermediateSize,
      intermediateSizeMLP: intermediateSizeMLP,
      numKeyValueHeads: numKeyValueHeads,
      rmsNormEps: floatVal("rms_norm_eps") ?? 1e-5,
      ropeTheta: floatVal("rope_theta") ?? 500_000.0,
      headDim: headDim,
      tieWordEmbeddings: boolVal("tie_word_embeddings") ?? false,
      noRopeLayers: noRope,
      useQkNorm: boolVal("use_qk_norm") ?? true
    )
  }
}

private final class NativeLlama4TextAttention: Module {
  let config: NativeLlama4TextOnlyConfiguration
  let useRope: Bool
  let scale: Float

  @ModuleInfo(key: "q_proj") var qProj: Linear
  @ModuleInfo(key: "k_proj") var kProj: Linear
  @ModuleInfo(key: "v_proj") var vProj: Linear
  @ModuleInfo(key: "o_proj") var oProj: Linear
  let rope: RoPE?

  init(_ config: NativeLlama4TextOnlyConfiguration, useRope: Bool) {
    self.config = config
    self.useRope = useRope
    self.scale = pow(Float(config.headDim), -0.5)
    self._qProj.wrappedValue = Linear(config.hiddenSize, config.numAttentionHeads * config.headDim, bias: false)
    self._kProj.wrappedValue = Linear(config.hiddenSize, config.numKeyValueHeads * config.headDim, bias: false)
    self._vProj.wrappedValue = Linear(config.hiddenSize, config.numKeyValueHeads * config.headDim, bias: false)
    self._oProj.wrappedValue = Linear(config.numAttentionHeads * config.headDim, config.hiddenSize, bias: false)
    self.rope = useRope ? RoPE(dimensions: config.headDim, traditional: true, base: config.ropeTheta) : nil
    super.init()
  }

  func callAsFunction(_ x: MLXArray, mask: MLXFast.ScaledDotProductAttentionMaskMode, cache: KVCache?) -> MLXArray {
    let b = x.dim(0)
    let l = x.dim(1)
    var queries = qProj(x).reshaped(b, l, config.numAttentionHeads, config.headDim)
    var keys = kProj(x).reshaped(b, l, config.numKeyValueHeads, config.headDim)
    if config.useQkNorm {
      queries = llama4WeightlessRMSNorm(queries, eps: config.rmsNormEps)
      keys = llama4WeightlessRMSNorm(keys, eps: config.rmsNormEps)
    }
    queries = queries.transposed(0, 2, 1, 3)
    keys = keys.transposed(0, 2, 1, 3)
    let values = vProj(x).reshaped(b, l, config.numKeyValueHeads, config.headDim).transposed(0, 2, 1, 3)

    if let rope {
      let offset = cache?.ropeOffset ?? .scalar(0)
      queries = applyRotaryPosition(rope, to: queries, offset: offset)
      keys = applyRotaryPosition(rope, to: keys, offset: offset)
    }

    let output = attentionWithCacheUpdate(
      queries: queries, keys: keys, values: values, cache: cache, scale: scale, mask: mask
    )
    .transposed(0, 2, 1, 3)
    .reshaped(b, l, -1)
    return oProj(output)
  }
}

private final class NativeLlama4TextBlock: Module {
  @ModuleInfo(key: "self_attn") var selfAttn: NativeLlama4TextAttention
  @ModuleInfo(key: "feed_forward") var feedForward: NativeLlama4MLP
  @ModuleInfo(key: "input_layernorm") var inputLayerNorm: RMSNorm
  @ModuleInfo(key: "post_attention_layernorm") var postAttentionLayerNorm: RMSNorm

  init(_ config: NativeLlama4TextOnlyConfiguration, useRope: Bool) {
    self._selfAttn.wrappedValue = NativeLlama4TextAttention(config, useRope: useRope)
    self._feedForward.wrappedValue = NativeLlama4MLP(
      hiddenSize: config.hiddenSize, intermediateSize: config.intermediateSizeMLP
    )
    self._inputLayerNorm.wrappedValue = RMSNorm(dimensions: config.hiddenSize, eps: config.rmsNormEps)
    self._postAttentionLayerNorm.wrappedValue = RMSNorm(dimensions: config.hiddenSize, eps: config.rmsNormEps)
    super.init()
  }

  func callAsFunction(_ x: MLXArray, mask: MLXFast.ScaledDotProductAttentionMaskMode, cache: KVCache?) -> MLXArray {
    let h = x + selfAttn(inputLayerNorm(x), mask: mask, cache: cache)
    return h + feedForward(postAttentionLayerNorm(h))
  }
}

final class NativeLlama4TextInner: Module {
  @ModuleInfo(key: "embed_tokens") var embedTokens: Embedding
  fileprivate let layers: [NativeLlama4TextBlock]
  let norm: RMSNorm

  init(_ config: NativeLlama4TextOnlyConfiguration) {
    self._embedTokens.wrappedValue = Embedding(embeddingCount: config.vocabSize, dimensions: config.hiddenSize)
    self.layers = (0..<config.numHiddenLayers).map {
      NativeLlama4TextBlock(config, useRope: config.noRopeLayers[$0] != 0)
    }
    self.norm = RMSNorm(dimensions: config.hiddenSize, eps: config.rmsNormEps)
    super.init()
  }

  func callAsFunction(_ inputs: MLXArray, cache: [KVCache]? = nil) -> MLXArray {
    var h = embedTokens(inputs)
    let mask = createAttentionMask(h: h, cache: cache?.first)
    for (idx, layer) in layers.enumerated() {
      h = layer(h, mask: mask, cache: cache?[idx])
    }
    return norm(h)
  }
}

final class NativeLlama4TextModel: Module, LLMModel, KVCacheDimensionProvider, LoRAModel {
  let config: NativeLlama4TextOnlyConfiguration
  @ModuleInfo(key: "model") var model: NativeLlama4TextInner
  @ModuleInfo(key: "output") var output: Linear?

  var vocabularySize: Int { config.vocabSize }
  var kvHeads: [Int] { Array(repeating: config.numKeyValueHeads, count: config.numHiddenLayers) }
  var loraLayers: [Module] { model.layers }

  init(_ config: NativeLlama4TextOnlyConfiguration) {
    self.config = config
    self._model.wrappedValue = NativeLlama4TextInner(config)
    if !config.tieWordEmbeddings {
      self._output.wrappedValue = Linear(config.hiddenSize, config.vocabSize, bias: false)
    }
    super.init()
  }

  func callAsFunction(_ inputs: MLXArray, cache: [KVCache]?) -> MLXArray {
    let h = model(inputs, cache: cache)
    return output.map { $0(h) } ?? model.embedTokens.asLinear(h)
  }

  func sanitize(weights: [String: MLXArray]) -> [String: MLXArray] {
    var result: [String: MLXArray] = [:]
    for (rawKey, value) in weights {
      if rawKey.contains("rotary_emb.inv_freq") { continue }
      var key = rawKey
      if key.hasPrefix("language_model.") {
        key = String(key.dropFirst("language_model.".count))
      }
      if key.hasPrefix("lm_head.") {
        key = "output." + String(key.dropFirst("lm_head.".count))
      }
      if config.tieWordEmbeddings && key.hasPrefix("output.") { continue }
      result[key] = value
    }
    return result
  }
}

// MARK: - 3. Mllama (`mllama`, Llama 3.2 Vision, `mlx_vlm.models.mllama`)

struct NativeMllamaTextConfiguration: Equatable, Sendable {
  let vocabSize: Int
  let hiddenSize: Int
  let intermediateSize: Int
  let numHiddenLayers: Int
  let numAttentionHeads: Int
  let numKeyValueHeads: Int
  let maxPositionEmbeddings: Int
  let rmsNormEps: Float
  let ropeTheta: Float
  let ropeTraditional: Bool
  let ropeScaling: [String: StringOrNumber]?
  let crossAttentionLayers: [Int]

  var headDim: Int { hiddenSize / numAttentionHeads }

  static func decode(from dict: [String: Any], fallbackRoot: [String: Any]) throws -> Self {
    func intVal(_ k: String) -> Int? { llama4Int(dict, k) ?? llama4Int(fallbackRoot, k) }
    func floatVal(_ k: String) -> Float? { llama4Float(dict, k) ?? llama4Float(fallbackRoot, k) }
    func boolVal(_ k: String) -> Bool? { llama4Bool(dict, k) ?? llama4Bool(fallbackRoot, k) }

    guard let hiddenSize = intVal("hidden_size"), hiddenSize > 0,
      let numHiddenLayers = intVal("num_hidden_layers"), numHiddenLayers > 0,
      let numAttentionHeads = intVal("num_attention_heads"), numAttentionHeads > 0,
      hiddenSize.isMultiple(of: numAttentionHeads),
      let vocabSize = intVal("vocab_size"), vocabSize > 0
    else {
      throw llama4Invalid("Mllama text_config has invalid dimensions.")
    }
    let kvHeads = intVal("num_key_value_heads") ?? numAttentionHeads
    guard kvHeads > 0, numAttentionHeads.isMultiple(of: kvHeads) else {
      throw llama4Invalid("Mllama text_config has invalid KV head count.")
    }
    let crossLayers = (dict["cross_attention_layers"] as? [Int])
      ?? [3, 8, 13, 18, 23, 28, 33, 38].filter { $0 < numHiddenLayers }
    return Self(
      vocabSize: vocabSize,
      hiddenSize: hiddenSize,
      intermediateSize: intVal("intermediate_size") ?? (hiddenSize * 4),
      numHiddenLayers: numHiddenLayers,
      numAttentionHeads: numAttentionHeads,
      numKeyValueHeads: kvHeads,
      maxPositionEmbeddings: intVal("max_position_embeddings") ?? 131_072,
      rmsNormEps: floatVal("rms_norm_eps") ?? 1e-6,
      ropeTheta: floatVal("rope_theta") ?? 10_000.0,
      ropeTraditional: boolVal("rope_traditional") ?? false,
      ropeScaling: llama4DecodeRopeScaling(dict["rope_scaling"] ?? fallbackRoot["rope_scaling"]),
      crossAttentionLayers: crossLayers
    )
  }
}

struct NativeMllamaVisionConfiguration: Equatable, Sendable {
  let imageSize: Int
  let patchSize: Int
  let numChannels: Int
  let hiddenSize: Int
  let intermediateSize: Int
  let numHiddenLayers: Int
  let numAttentionHeads: Int
  let maxNumTiles: Int
  let maxAspectRatioId: Int
  let numGlobalLayers: Int
  let normEps: Float
  let visionOutputDim: Int
  let intermediateLayersIndices: [Int]

  var numPatches: Int { (imageSize / patchSize) * (imageSize / patchSize) + 1 }

  static func decode(from dict: [String: Any]) throws -> Self {
    let imageSize = llama4Int(dict, "image_size") ?? 560
    let patchSize = llama4Int(dict, "patch_size") ?? 14
    let hiddenSize = llama4Int(dict, "hidden_size") ?? 1280
    let numAttentionHeads = llama4Int(dict, "num_attention_heads") ?? 16
    let numHiddenLayers = llama4Int(dict, "num_hidden_layers") ?? 32
    guard imageSize > 0, patchSize > 0, imageSize.isMultiple(of: patchSize),
      hiddenSize > 0, numAttentionHeads > 0, hiddenSize.isMultiple(of: numAttentionHeads),
      numHiddenLayers > 0
    else {
      throw llama4Invalid("Mllama vision_config has invalid geometry.")
    }
    let indices = (dict["intermediate_layers_indices"] as? [Int]) ?? [3, 7, 15, 23, 30].filter { $0 < numHiddenLayers }
    let visionOutputDim = llama4Int(dict, "vision_output_dim") ?? (hiddenSize * (1 + indices.count))
    return Self(
      imageSize: imageSize,
      patchSize: patchSize,
      numChannels: llama4Int(dict, "num_channels") ?? 3,
      hiddenSize: hiddenSize,
      intermediateSize: llama4Int(dict, "intermediate_size") ?? (hiddenSize * 4),
      numHiddenLayers: numHiddenLayers,
      numAttentionHeads: numAttentionHeads,
      maxNumTiles: llama4Int(dict, "max_num_tiles") ?? 4,
      maxAspectRatioId: llama4Int(dict, "max_aspect_ratio_id") ?? 8,
      numGlobalLayers: llama4Int(dict, "num_global_layers") ?? 8,
      normEps: llama4Float(dict, "norm_eps") ?? 1e-5,
      visionOutputDim: visionOutputDim,
      intermediateLayersIndices: indices
    )
  }
}

struct NativeMllamaConfiguration: Equatable, Sendable {
  let modelType: String
  let textConfig: NativeMllamaTextConfiguration
  let visionConfig: NativeMllamaVisionConfiguration
  let imageTokenIndex: Int

  static func decode(from data: Data) throws -> Self {
    guard let root = try JSONSerialization.jsonObject(with: data) as? [String: Any] else {
      throw llama4Invalid("Mllama config.json is not a JSON object.")
    }
    let textDict = (root["text_config"] as? [String: Any]) ?? root
    let visionDict = (root["vision_config"] as? [String: Any]) ?? [:]
    let text = try NativeMllamaTextConfiguration.decode(from: textDict, fallbackRoot: root)
    let vision = try NativeMllamaVisionConfiguration.decode(from: visionDict)
    let imageTokenIndex = llama4Int(root, "image_token_index") ?? llama4Int(root, "image_token_id") ?? 128_256
    return Self(
      modelType: (root["model_type"] as? String) ?? "mllama",
      textConfig: text,
      visionConfig: vision,
      imageTokenIndex: imageTokenIndex
    )
  }
}

/// Cross-attention KV cache storing fixed projected vision K/V states for Mllama cross-attention layers.
final class NativeMllamaCrossAttentionCache: KVCache {
  private var keys: MLXArray?
  private var values: MLXArray?
  var offset: Int = 0
  var maxSize: Int? { nil }

  init() {}

  func innerState() -> [MLXArray] { [keys, values].compactMap { $0 } }

  func update(keys: MLXArray, values: MLXArray) -> (MLXArray, MLXArray) {
    self.keys = keys
    self.values = values
    self.offset = keys.dim(2)
    return (keys, values)
  }

  func fetch() -> (MLXArray, MLXArray)? {
    guard let keys, let values else { return nil }
    return (keys, values)
  }

  var state: [MLXArray] {
    get { [keys, values].compactMap { $0 } }
    set {
      if newValue.count == 2 {
        self.keys = newValue[0]
        self.values = newValue[1]
        self.offset = newValue[0].dim(2)
      }
    }
  }

  var metaState: [String] {
    get { [String(offset)] }
    set { offset = Int(newValue.first ?? "0") ?? 0 }
  }

  var isTrimmable: Bool { true }
  @discardableResult func trim(_ n: Int) -> Int { 0 }

  func makeMask(n: Int, windowSize: Int?, returnArray: Bool) -> MLXFast.ScaledDotProductAttentionMaskMode {
    .none
  }

  func copy() -> any KVCache {
    let dup = NativeMllamaCrossAttentionCache()
    if let keys, let values {
      dup.keys = keys[.ellipsis]
      dup.values = values[.ellipsis]
      dup.offset = offset
    }
    return dup
  }
}

private final class NativeMllamaVisionAttention: Module {
  let numHeads: Int
  let headDim: Int
  let scale: Float

  @ModuleInfo(key: "q_proj") var qProj: Linear
  @ModuleInfo(key: "k_proj") var kProj: Linear
  @ModuleInfo(key: "v_proj") var vProj: Linear
  @ModuleInfo(key: "o_proj") var oProj: Linear

  init(_ config: NativeMllamaVisionConfiguration) {
    self.numHeads = config.numAttentionHeads
    self.headDim = config.hiddenSize / config.numAttentionHeads
    self.scale = pow(Float(self.headDim), -0.5)
    let projDim = numHeads * headDim
    self._qProj.wrappedValue = Linear(config.hiddenSize, projDim, bias: false)
    self._kProj.wrappedValue = Linear(config.hiddenSize, projDim, bias: false)
    self._vProj.wrappedValue = Linear(config.hiddenSize, projDim, bias: false)
    self._oProj.wrappedValue = Linear(projDim, config.hiddenSize, bias: false)
    super.init()
  }

  func callAsFunction(_ x: MLXArray, attentionMask: MLXArray?) -> MLXArray {
    let b = x.dim(0)
    let qLen = x.dim(1)
    let q = qProj(x).reshaped(b, qLen, numHeads, headDim).transposed(0, 2, 1, 3)
    let k = kProj(x).reshaped(b, qLen, numHeads, headDim).transposed(0, 2, 1, 3)
    let v = vProj(x).reshaped(b, qLen, numHeads, headDim).transposed(0, 2, 1, 3)
    let maskMode: MLXFast.ScaledDotProductAttentionMaskMode
    if let attentionMask {
      maskMode = .array(attentionMask[0..., 0..., ..<k.dim(2), 0...].asType(q.dtype))
    } else {
      maskMode = .none
    }
    let out = MLXFast.scaledDotProductAttention(queries: q, keys: k, values: v, scale: scale, mask: maskMode)
      .transposed(0, 2, 1, 3)
      .reshaped(b, qLen, -1)
    return oProj(out)
  }
}

private final class NativeMllamaVisionMLP: Module, UnaryLayer {
  @ModuleInfo(key: "fc1") var fc1: Linear
  @ModuleInfo(key: "fc2") var fc2: Linear

  init(_ config: NativeMllamaVisionConfiguration) {
    self._fc1.wrappedValue = Linear(config.hiddenSize, config.intermediateSize, bias: true)
    self._fc2.wrappedValue = Linear(config.intermediateSize, config.hiddenSize, bias: true)
    super.init()
  }

  func callAsFunction(_ x: MLXArray) -> MLXArray {
    fc2(gelu(fc1(x)))
  }
}

private final class NativeMllamaVisionEncoderLayer: Module {
  let isGated: Bool
  @ModuleInfo(key: "self_attn") var selfAttn: NativeMllamaVisionAttention
  @ModuleInfo(key: "mlp") var mlp: NativeMllamaVisionMLP
  @ModuleInfo(key: "input_layernorm") var inputLayerNorm: LayerNorm
  @ModuleInfo(key: "post_attention_layernorm") var postAttentionLayerNorm: LayerNorm
  @ParameterInfo(key: "gate_attn") var gateAttn: MLXArray?
  @ParameterInfo(key: "gate_ffn") var gateFFN: MLXArray?

  init(_ config: NativeMllamaVisionConfiguration, isGated: Bool) {
    self.isGated = isGated
    self._selfAttn.wrappedValue = NativeMllamaVisionAttention(config)
    self._mlp.wrappedValue = NativeMllamaVisionMLP(config)
    self._inputLayerNorm.wrappedValue = LayerNorm(dimensions: config.hiddenSize, eps: config.normEps)
    self._postAttentionLayerNorm.wrappedValue = LayerNorm(dimensions: config.hiddenSize, eps: config.normEps)
    if isGated {
      self._gateAttn.wrappedValue = MLXArray.zeros([1])
      self._gateFFN.wrappedValue = MLXArray.zeros([1])
    }
    super.init()
  }

  func callAsFunction(_ x: MLXArray, attentionMask: MLXArray?) -> MLXArray {
    var attnOut = selfAttn(inputLayerNorm(x), attentionMask: attentionMask)
    if isGated, let gateAttn { attnOut = tanh(gateAttn) * attnOut }
    let h = x + attnOut
    var mlpOut = mlp(postAttentionLayerNorm(h))
    if isGated, let gateFFN { mlpOut = tanh(gateFFN) * mlpOut }
    return h + mlpOut
  }
}

private final class NativeMllamaVisionEncoder: Module {
  let layers: [NativeMllamaVisionEncoderLayer]

  init(_ config: NativeMllamaVisionConfiguration, numLayers: Int, isGated: Bool) {
    self.layers = (0..<numLayers).map { _ in NativeMllamaVisionEncoderLayer(config, isGated: isGated) }
    super.init()
  }

  func callAsFunction(_ x: MLXArray, attentionMask: MLXArray?) -> (MLXArray, [MLXArray]) {
    var h = x
    var states: [MLXArray] = []
    states.reserveCapacity(layers.count)
    for layer in layers {
      h = layer(h, attentionMask: attentionMask)
      states.append(h)
    }
    return (h, states)
  }
}

private final class NativeMllamaAspectRatioEmbedding: Module {
  let maxNumTiles: Int
  let hiddenSize: Int
  let isGated: Bool
  @ModuleInfo(key: "embedding") var embedding: Embedding
  @ParameterInfo(key: "gate") var gate: MLXArray?

  init(_ config: NativeMllamaVisionConfiguration, isGated: Bool = true) {
    self.maxNumTiles = config.maxNumTiles
    self.hiddenSize = config.hiddenSize
    self.isGated = isGated
    self._embedding.wrappedValue = Embedding(
      embeddingCount: config.maxAspectRatioId + 1,
      dimensions: config.maxNumTiles * config.hiddenSize
    )
    if isGated { self._gate.wrappedValue = MLXArray.zeros([1]) }
    super.init()
  }

  func callAsFunction(_ x: MLXArray, aspectRatioIds: MLXArray) -> MLXArray {
    var emb = embedding(aspectRatioIds).reshaped(-1, maxNumTiles, 1, hiddenSize)
    if isGated, let gate { emb = emb * tanh(gate) }
    return x + emb
  }
}

private final class NativeMllamaGatedPositionEmbedding: Module {
  let maxNumTiles: Int
  let numPatches: Int
  let hiddenSize: Int
  @ParameterInfo(key: "gate") var gate: MLXArray
  @ParameterInfo(key: "embedding") var embedding: MLXArray
  @ModuleInfo(key: "tile_embedding") var tileEmbedding: Embedding

  init(_ config: NativeMllamaVisionConfiguration) {
    self.maxNumTiles = config.maxNumTiles
    self.numPatches = config.numPatches
    self.hiddenSize = config.hiddenSize
    let scale = pow(Float(config.hiddenSize), -0.5)
    self._gate.wrappedValue = MLXArray.zeros([1])
    self._embedding.wrappedValue = MLXRandom.normal([numPatches, hiddenSize]) * scale
    self._tileEmbedding.wrappedValue = Embedding(
      embeddingCount: config.maxAspectRatioId + 1,
      dimensions: maxNumTiles * numPatches * hiddenSize
    )
    super.init()
  }

  func callAsFunction(_ x: MLXArray, aspectRatioIds: MLXArray) -> MLXArray {
    let g = tanh(gate)
    let posEmb = ((1.0 - g) * embedding).reshaped(1, 1, numPatches, hiddenSize)
    var h = x + posEmb
    let tileEmb = tileEmbedding(aspectRatioIds).reshaped(h.dim(0), maxNumTiles, numPatches, hiddenSize)
    h = h + g * tileEmb
    return h
  }
}

final class NativeMllamaVisionModel: Module {
  let config: NativeMllamaVisionConfiguration
  @ModuleInfo(key: "patch_embedding") var patchEmbedding: Conv2d
  @ParameterInfo(key: "class_embedding") var classEmbedding: MLXArray
  @ModuleInfo(key: "gated_positional_embedding") fileprivate var gatedPositionalEmbedding: NativeMllamaGatedPositionEmbedding
  @ModuleInfo(key: "pre_tile_positional_embedding") fileprivate var preTilePositionalEmbedding: NativeMllamaAspectRatioEmbedding
  @ModuleInfo(key: "post_tile_positional_embedding") fileprivate var postTilePositionalEmbedding: NativeMllamaAspectRatioEmbedding
  @ModuleInfo(key: "layernorm_pre") var layernormPre: LayerNorm
  @ModuleInfo(key: "layernorm_post") var layernormPost: LayerNorm
  @ModuleInfo(key: "transformer") fileprivate var transformer: NativeMllamaVisionEncoder
  @ModuleInfo(key: "global_transformer") fileprivate var globalTransformer: NativeMllamaVisionEncoder

  init(_ config: NativeMllamaVisionConfiguration) {
    self.config = config
    let scale = pow(Float(config.hiddenSize), -0.5)
    self._patchEmbedding.wrappedValue = Conv2d(
      inputChannels: config.numChannels,
      outputChannels: config.hiddenSize,
      kernelSize: IntOrPair(config.patchSize),
      stride: IntOrPair(config.patchSize),
      bias: false
    )
    self._classEmbedding.wrappedValue = MLXRandom.normal([config.hiddenSize]) * scale
    self._gatedPositionalEmbedding.wrappedValue = NativeMllamaGatedPositionEmbedding(config)
    self._preTilePositionalEmbedding.wrappedValue = NativeMllamaAspectRatioEmbedding(config, isGated: true)
    self._postTilePositionalEmbedding.wrappedValue = NativeMllamaAspectRatioEmbedding(config, isGated: true)
    self._layernormPre.wrappedValue = LayerNorm(dimensions: config.hiddenSize, eps: config.normEps)
    self._layernormPost.wrappedValue = LayerNorm(dimensions: config.hiddenSize, eps: config.normEps)
    self._transformer.wrappedValue = NativeMllamaVisionEncoder(config, numLayers: config.numHiddenLayers, isGated: false)
    self._globalTransformer.wrappedValue = NativeMllamaVisionEncoder(config, numLayers: config.numGlobalLayers, isGated: true)
    super.init()
  }

  private static func prepareAspectRatioAttentionMask(
    aspectRatioMask: MLXArray, numPatches: Int, targetLength: Int
  ) -> MLXArray {
    let b = aspectRatioMask.dim(0)
    let maxTiles = aspectRatioMask.dim(1)
    let padPatches = targetLength - numPatches
    var attnMask = tiled(
      aspectRatioMask.asType(.float32).reshaped(b, maxTiles, 1, 1),
      repetitions: [1, 1, targetLength, 1]
    )
    if padPatches > 0 {
      let validPart = attnMask[0..., 0..., ..<numPatches, 0...]
      let zeroPart = MLXArray.zeros([b, maxTiles, padPatches, 1], dtype: .float32)
      attnMask = concatenated([validPart, zeroPart], axis: 2)
    }
    attnMask = (1.0 - attnMask).reshaped(b, maxTiles * targetLength, 1)
    let mask2d = matmul(attnMask, attnMask.transposed(0, 2, 1)) * Float(-1e9)
    return mask2d.expandedDimensions(axis: 1)
  }

  func callAsFunction(
    pixelValues: MLXArray, aspectRatioIds: MLXArray, aspectRatioMask: MLXArray
  ) -> MLXArray {
    // pixelValues: [B, num_media, num_tiles, C, H, W]
    let b = pixelValues.dim(0)
    let numMedia = pixelValues.dim(1)
    let numTiles = pixelValues.dim(2)
    let c = pixelValues.dim(3)
    let hImg = pixelValues.dim(4)
    let wImg = pixelValues.dim(5)

    let flatAspectIds = aspectRatioIds.reshaped(b * numMedia, -1)
    let flatPixels = pixelValues.reshaped(b * numMedia * numTiles, c, hImg, wImg)
    // NHWC for MLX Conv2d -> move back to NCHW -> flatten spatial -> [N, P, D]
    let patchEmbeds = patchEmbedding(flatPixels.transposed(0, 2, 3, 1)).transposed(0, 3, 1, 2)
    var hidden = patchEmbeds.reshaped(patchEmbeds.dim(0), patchEmbeds.dim(1), -1).transposed(0, 2, 1)

    let rawPatches = hidden.dim(1)
    let dim = hidden.dim(2)
    hidden = preTilePositionalEmbedding(
      hidden.reshaped(b * numMedia, numTiles, rawPatches, dim), aspectRatioIds: flatAspectIds
    )
    hidden = hidden.reshaped(b * numMedia * numTiles, rawPatches, dim)
    let cls = broadcast(classEmbedding.reshaped(1, 1, dim), to: [b * numMedia * numTiles, 1, dim])
    hidden = concatenated([cls, hidden], axis: 1)
    let numPatches = rawPatches + 1

    hidden = gatedPositionalEmbedding(
      hidden.reshaped(b * numMedia, numTiles, numPatches, dim), aspectRatioIds: flatAspectIds
    )
    hidden = layernormPre(hidden)

    let padCount = (8 - (hidden.dim(-2) % 8)) % 8
    if padCount > 0 {
      hidden = padded(hidden, widths: [.init(0), .init(0), .init((0, padCount)), .init(0)])
    }
    let targetLen = hidden.dim(2)

    let attnMask = Self.prepareAspectRatioAttentionMask(
      aspectRatioMask: aspectRatioMask.reshaped(b * numMedia, -1),
      numPatches: config.numPatches,
      targetLength: targetLen
    )

    let (encOut, allIntermediates) = transformer(
      hidden.reshaped(b * numMedia, -1, dim), attentionMask: attnMask
    )
    hidden = layernormPost(encOut)
    hidden = postTilePositionalEmbedding(
      hidden.reshaped(b * numMedia, numTiles, targetLen, dim), aspectRatioIds: flatAspectIds
    )
    let (globalOut, _) = globalTransformer(
      hidden.reshaped(b * numMedia, numTiles * targetLen, dim), attentionMask: attnMask
    )
    var finalHidden = globalOut.reshaped(b * numMedia, numTiles, targetLen, dim)
    if padCount > 0 {
      finalHidden = finalHidden[0..., 0..., ..<numPatches, 0...]
    }
    finalHidden = finalHidden.reshaped(b, numMedia, numTiles, numPatches, dim)

    let selectedIntermediates = config.intermediateLayersIndices.map { allIntermediates[$0] }
    var inter = stacked(selectedIntermediates, axis: -1)
      .reshaped(b * numMedia, numTiles, targetLen, -1)
    if padCount > 0 {
      inter = inter[0..., 0..., ..<numPatches, 0...]
    }
    inter = inter.reshaped(b, numMedia, numTiles, numPatches, -1)
    return concatenated([finalHidden, inter], axis: -1)
  }
}

private final class NativeMllamaTextSelfAttention: Module {
  let config: NativeMllamaTextConfiguration
  let scale: Float

  @ModuleInfo(key: "q_proj") var qProj: Linear
  @ModuleInfo(key: "k_proj") var kProj: Linear
  @ModuleInfo(key: "v_proj") var vProj: Linear
  @ModuleInfo(key: "o_proj") var oProj: Linear
  let rope: RoPELayer

  init(_ config: NativeMllamaTextConfiguration) {
    self.config = config
    self.scale = pow(Float(config.headDim), -0.5)
    self._qProj.wrappedValue = Linear(config.hiddenSize, config.numAttentionHeads * config.headDim, bias: false)
    self._kProj.wrappedValue = Linear(config.hiddenSize, config.numKeyValueHeads * config.headDim, bias: false)
    self._vProj.wrappedValue = Linear(config.hiddenSize, config.numKeyValueHeads * config.headDim, bias: false)
    self._oProj.wrappedValue = Linear(config.numAttentionHeads * config.headDim, config.hiddenSize, bias: false)
    self.rope = initializeRope(
      dims: config.headDim,
      base: config.ropeTheta,
      traditional: config.ropeTraditional,
      scalingConfig: config.ropeScaling,
      maxPositionEmbeddings: config.maxPositionEmbeddings
    )
    super.init()
  }

  func callAsFunction(_ x: MLXArray, mask: MLXFast.ScaledDotProductAttentionMaskMode, cache: KVCache?) -> MLXArray {
    let b = x.dim(0)
    let l = x.dim(1)
    var q = qProj(x).reshaped(b, l, config.numAttentionHeads, config.headDim).transposed(0, 2, 1, 3)
    var k = kProj(x).reshaped(b, l, config.numKeyValueHeads, config.headDim).transposed(0, 2, 1, 3)
    let v = vProj(x).reshaped(b, l, config.numKeyValueHeads, config.headDim).transposed(0, 2, 1, 3)
    let offset = cache?.ropeOffset ?? .scalar(0)
    q = applyRotaryPosition(rope, to: q, offset: offset)
    k = applyRotaryPosition(rope, to: k, offset: offset)
    let out = attentionWithCacheUpdate(queries: q, keys: k, values: v, cache: cache, scale: scale, mask: mask)
      .transposed(0, 2, 1, 3)
      .reshaped(b, l, config.hiddenSize)
    return oProj(out)
  }
}

private final class NativeMllamaTextCrossAttention: Module {
  let config: NativeMllamaTextConfiguration
  let scale: Float

  @ModuleInfo(key: "q_proj") var qProj: Linear
  @ModuleInfo(key: "k_proj") var kProj: Linear
  @ModuleInfo(key: "v_proj") var vProj: Linear
  @ModuleInfo(key: "o_proj") var oProj: Linear
  @ModuleInfo(key: "q_norm") var qNorm: RMSNorm
  @ModuleInfo(key: "k_norm") var kNorm: RMSNorm

  init(_ config: NativeMllamaTextConfiguration) {
    self.config = config
    self.scale = pow(Float(config.headDim), -0.5)
    self._qProj.wrappedValue = Linear(config.hiddenSize, config.numAttentionHeads * config.headDim, bias: false)
    self._kProj.wrappedValue = Linear(config.hiddenSize, config.numKeyValueHeads * config.headDim, bias: false)
    self._vProj.wrappedValue = Linear(config.hiddenSize, config.numKeyValueHeads * config.headDim, bias: false)
    self._oProj.wrappedValue = Linear(config.numAttentionHeads * config.headDim, config.hiddenSize, bias: false)
    self._qNorm.wrappedValue = RMSNorm(dimensions: config.headDim, eps: config.rmsNormEps)
    self._kNorm.wrappedValue = RMSNorm(dimensions: config.headDim, eps: config.rmsNormEps)
    super.init()
  }

  func callAsFunction(
    _ hiddenStates: MLXArray,
    crossAttentionStates: MLXArray?,
    attentionMask: MLXArray?,
    cache: KVCache?
  ) -> MLXArray {
    let b = hiddenStates.dim(0)
    let qLen = hiddenStates.dim(1)
    let rawQ = qProj(hiddenStates).reshaped(b, qLen, config.numAttentionHeads, config.headDim).transposed(0, 2, 1, 3)
    let q = qNorm(rawQ)

    let k: MLXArray
    let v: MLXArray
    if let crossAttentionStates {
      let projectedK = kNorm(
        kProj(crossAttentionStates).reshaped(b, -1, config.numKeyValueHeads, config.headDim).transposed(0, 2, 1, 3)
      )
      let projectedV = vProj(crossAttentionStates).reshaped(b, -1, config.numKeyValueHeads, config.headDim).transposed(0, 2, 1, 3)
      if let cache {
        (k, v) = cache.update(keys: projectedK, values: projectedV)
      } else {
        (k, v) = (projectedK, projectedV)
      }
    } else if let crossCache = cache as? NativeMllamaCrossAttentionCache, let fetched = crossCache.fetch() {
      (k, v) = fetched
    } else {
      // Text-only fallback matching `mlx_vlm/models/mllama/language.py`
      let parts = split(rawQ, parts: 2, axis: 1)
      k = kNorm(parts[0])
      v = parts[1]
    }

    let maskMode: MLXFast.ScaledDotProductAttentionMaskMode = attentionMask.map { .array($0.asType(q.dtype)) } ?? .none
    let out = MLXFast.scaledDotProductAttention(queries: q, keys: k, values: v, scale: scale, mask: maskMode)
      .transposed(0, 2, 1, 3)
      .reshaped(b, qLen, config.hiddenSize)
    return oProj(out)
  }
}

private final class NativeMllamaSelfAttentionDecoderLayer: Module {
  @ModuleInfo(key: "self_attn") var selfAttn: NativeMllamaTextSelfAttention
  @ModuleInfo(key: "mlp") var mlp: NativeLlama4MLP
  @ModuleInfo(key: "input_layernorm") var inputLayerNorm: RMSNorm
  @ModuleInfo(key: "post_attention_layernorm") var postAttentionLayerNorm: RMSNorm

  init(_ config: NativeMllamaTextConfiguration) {
    self._selfAttn.wrappedValue = NativeMllamaTextSelfAttention(config)
    self._mlp.wrappedValue = NativeLlama4MLP(hiddenSize: config.hiddenSize, intermediateSize: config.intermediateSize)
    self._inputLayerNorm.wrappedValue = RMSNorm(dimensions: config.hiddenSize, eps: config.rmsNormEps)
    self._postAttentionLayerNorm.wrappedValue = RMSNorm(dimensions: config.hiddenSize, eps: config.rmsNormEps)
    super.init()
  }

  func callAsFunction(_ x: MLXArray, mask: MLXFast.ScaledDotProductAttentionMaskMode, cache: KVCache?) -> MLXArray {
    let h = x + selfAttn(inputLayerNorm(x), mask: mask, cache: cache)
    return h + mlp(postAttentionLayerNorm(h))
  }
}

private final class NativeMllamaCrossAttentionDecoderLayer: Module {
  @ModuleInfo(key: "cross_attn") var crossAttn: NativeMllamaTextCrossAttention
  @ModuleInfo(key: "mlp") var mlp: NativeLlama4MLP
  @ModuleInfo(key: "input_layernorm") var inputLayerNorm: RMSNorm
  @ModuleInfo(key: "post_attention_layernorm") var postAttentionLayerNorm: RMSNorm
  @ParameterInfo(key: "cross_attn_attn_gate") var crossAttnAttnGate: MLXArray
  @ParameterInfo(key: "cross_attn_mlp_gate") var crossAttnMLPGate: MLXArray

  init(_ config: NativeMllamaTextConfiguration) {
    self._crossAttn.wrappedValue = NativeMllamaTextCrossAttention(config)
    self._mlp.wrappedValue = NativeLlama4MLP(hiddenSize: config.hiddenSize, intermediateSize: config.intermediateSize)
    self._inputLayerNorm.wrappedValue = RMSNorm(dimensions: config.hiddenSize, eps: config.rmsNormEps)
    self._postAttentionLayerNorm.wrappedValue = RMSNorm(dimensions: config.hiddenSize, eps: config.rmsNormEps)
    self._crossAttnAttnGate.wrappedValue = MLXArray.zeros([1])
    self._crossAttnMLPGate.wrappedValue = MLXArray.zeros([1])
    super.init()
  }

  func callAsFunction(
    _ x: MLXArray,
    crossAttentionStates: MLXArray?,
    attentionMask: MLXArray?,
    fullTextRowMaskedOutMask: MLXArray?,
    cache: KVCache?
  ) -> MLXArray {
    let crossOut = crossAttn(
      inputLayerNorm(x),
      crossAttentionStates: crossAttentionStates,
      attentionMask: attentionMask,
      cache: cache
    )
    let h = x + tanh(crossAttnAttnGate) * crossOut
    var mlpOut = mlp(postAttentionLayerNorm(h))
    if let rowMask = fullTextRowMaskedOutMask {
      mlpOut = rowMask[0..., 0] * mlpOut
    }
    return h + tanh(crossAttnMLPGate) * mlpOut
  }
}

final class NativeMllamaTextModel: Module {
  let config: NativeMllamaTextConfiguration
  @ModuleInfo(key: "embed_tokens") var embedTokens: Embedding
  let layers: [Module]
  let norm: RMSNorm
  private let crossLayerSet: Set<Int>
  private let firstSelfLayerIdx: Int

  init(_ config: NativeMllamaTextConfiguration) {
    self.config = config
    let crossSet = Set(config.crossAttentionLayers)
    self.crossLayerSet = crossSet
    self._embedTokens.wrappedValue = Embedding(embeddingCount: config.vocabSize + 8, dimensions: config.hiddenSize)
    self.layers = (0..<config.numHiddenLayers).map { idx in
      if crossSet.contains(idx) {
        return NativeMllamaCrossAttentionDecoderLayer(config)
      }
      return NativeMllamaSelfAttentionDecoderLayer(config)
    }
    self.norm = RMSNorm(dimensions: config.hiddenSize, eps: config.rmsNormEps)
    self.firstSelfLayerIdx = (0..<config.numHiddenLayers).first(where: { !crossSet.contains($0) }) ?? 0
    super.init()
  }

  func callAsFunction(
    inputIds: MLXArray,
    crossAttentionStates: MLXArray? = nil,
    crossAttentionMask: MLXArray? = nil,
    fullTextRowMaskedOutMask: MLXArray? = nil,
    cache: [KVCache]? = nil
  ) -> MLXArray {
    var h = embedTokens(inputIds)
    let seqLen = h.dim(1)
    let selfCache = (cache != nil && firstSelfLayerIdx < cache!.count) ? cache![firstSelfLayerIdx] : nil
    let selfMask = createAttentionMask(h: h, cache: selfCache)

    var effCrossMask = crossAttentionMask
    var effRowMask = fullTextRowMaskedOutMask
    let textOffset = selfCache?.offset ?? 0
    if let m = effCrossMask, m.dim(2) > seqLen {
      effCrossMask = m[0..., 0..., textOffset ..< (textOffset + seqLen), 0...]
    }
    if let m = effRowMask, m.dim(2) > seqLen {
      effRowMask = m[0..., 0..., textOffset ..< (textOffset + seqLen), 0...]
    }

    for (idx, layer) in layers.enumerated() {
      let c = (cache != nil && idx < cache!.count) ? cache![idx] : nil
      if let crossLayer = layer as? NativeMllamaCrossAttentionDecoderLayer {
        h = crossLayer(
          h,
          crossAttentionStates: crossAttentionStates,
          attentionMask: effCrossMask,
          fullTextRowMaskedOutMask: effRowMask,
          cache: c
        )
      } else if let selfLayer = layer as? NativeMllamaSelfAttentionDecoderLayer {
        h = selfLayer(h, mask: selfMask, cache: c)
      }
    }
    return norm(h)
  }
}

final class NativeMllamaLanguageModel: Module {
  let config: NativeMllamaTextConfiguration
  @ModuleInfo(key: "model") var model: NativeMllamaTextModel
  @ModuleInfo(key: "lm_head") var lmHead: Linear

  init(_ config: NativeMllamaTextConfiguration) {
    self.config = config
    self._model.wrappedValue = NativeMllamaTextModel(config)
    self._lmHead.wrappedValue = Linear(config.hiddenSize, config.vocabSize, bias: false)
    super.init()
  }

  func callAsFunction(
    inputIds: MLXArray,
    crossAttentionStates: MLXArray? = nil,
    crossAttentionMask: MLXArray? = nil,
    fullTextRowMaskedOutMask: MLXArray? = nil,
    cache: [KVCache]? = nil
  ) -> MLXArray {
    let hidden = model(
      inputIds: inputIds,
      crossAttentionStates: crossAttentionStates,
      crossAttentionMask: crossAttentionMask,
      fullTextRowMaskedOutMask: fullTextRowMaskedOutMask,
      cache: cache
    )
    return lmHead(hidden)
  }

  func makeCache() -> [KVCache] {
    let crossSet = Set(config.crossAttentionLayers)
    return (0..<config.numHiddenLayers).map { idx -> KVCache in
      if crossSet.contains(idx) {
        return NativeMllamaCrossAttentionCache()
      }
      return KVCacheSimple()
    }
  }
}

final class NativeMllamaVLM: Module, VLMModel, KVCacheDimensionProvider {
  let config: NativeMllamaConfiguration
  @ModuleInfo(key: "vision_tower") var visionTower: NativeMllamaVisionModel
  @ModuleInfo(key: "multi_modal_projector") var multiModalProjector: Linear
  @ModuleInfo(key: "language_model") var languageModel: NativeMllamaLanguageModel

  var vocabularySize: Int { config.textConfig.vocabSize }
  var kvHeads: [Int] { Array(repeating: config.textConfig.numKeyValueHeads, count: config.textConfig.numHiddenLayers) }
  var loraLayers: [Module] { languageModel.model.layers }

  init(_ config: NativeMllamaConfiguration) {
    self.config = config
    self._visionTower.wrappedValue = NativeMllamaVisionModel(config.visionConfig)
    self._multiModalProjector.wrappedValue = Linear(
      config.visionConfig.visionOutputDim, config.textConfig.hiddenSize, bias: true
    )
    self._languageModel.wrappedValue = NativeMllamaLanguageModel(config.textConfig)
    super.init()
  }

  static func prepareCrossAttentionMask(
    crossAttentionMask: MLXArray, numVisionTokens: Int
  ) -> (MLXArray, MLXArray) {
    let b = crossAttentionMask.dim(0)
    let textLen = crossAttentionMask.dim(1)
    let repeatedMask = repeated(crossAttentionMask.asType(.float32), count: numVisionTokens, axis: 3)
      .reshaped(b, textLen, -1)
      .expandedDimensions(axis: 1)
    let inverted = 1.0 - repeatedMask
    let fill = MLXArray(Float(-1e9))
    var mask = MLX.where(inverted .!= Float(0.0), fill, repeatedMask)
    let rowMask = (mask .!= fill).any(axis: -1, keepDims: true).asType(.float32)
    mask = mask * rowMask
    return (mask, rowMask)
  }

  func forward(
    inputIds: MLXArray,
    pixelValues: MLXArray? = nil,
    aspectRatioIds: MLXArray? = nil,
    aspectRatioMask: MLXArray? = nil,
    crossAttentionMask: MLXArray? = nil,
    cache: [KVCache]? = nil
  ) -> MLXArray {
    var crossStates: MLXArray? = nil
    if let pixelValues {
      let b = inputIds.dim(0)
      let numMedia = pixelValues.dim(1)
      let numTiles = pixelValues.dim(2)
      let arIds = aspectRatioIds ?? MLXArray.ones([b, numMedia], dtype: .int32)
      let arMask = aspectRatioMask ?? MLXArray.ones([b, numMedia, numTiles], dtype: .int32)
      let visionOut = visionTower(pixelValues: pixelValues, aspectRatioIds: arIds, aspectRatioMask: arMask)
      // Matches `mlx_vlm/models/mllama/mllama.py`: vision_outputs[0] -> projector -> [B, -1, hidden_size]
      crossStates = multiModalProjector(visionOut).reshaped(b, -1, config.textConfig.hiddenSize)
    }

    var preparedCrossMask: MLXArray? = nil
    var rowMask: MLXArray? = nil
    if let crossAttentionMask {
      (preparedCrossMask, rowMask) = Self.prepareCrossAttentionMask(
        crossAttentionMask: crossAttentionMask, numVisionTokens: config.visionConfig.numPatches
      )
    }

    return languageModel(
      inputIds: inputIds,
      crossAttentionStates: crossStates,
      crossAttentionMask: preparedCrossMask,
      fullTextRowMaskedOutMask: rowMask,
      cache: cache
    )
  }

  func prepare(_ input: LMInput, cache: [any KVCache], state: LMOutput.State?, prefill: PrefillParameters) throws -> PrepareResult {
    let ids = input.text.tokens.ndim == 1 ? input.text.tokens[.newAxis, 0...] : input.text.tokens
    var pixelValues = input.image?.pixels
    if let pv = pixelValues, pv.ndim == 4 {
      pixelValues = pv.reshaped(1, 1, pv.dim(0), pv.dim(1), pv.dim(2), pv.dim(3))
    }
    let logits = forward(inputIds: ids, pixelValues: pixelValues, cache: cache)
    let total = ids.dim(1)
    prefill.progress?(total, total)
    return .logits(LMOutput(logits: logits, state: state))
  }

  func callAsFunction(_ input: LMInput.Text, cache: [any KVCache]?, state: LMOutput.State?) -> LMOutput {
    let ids = input.tokens.ndim == 1 ? input.tokens[.newAxis, 0...] : input.tokens
    return LMOutput(logits: languageModel(inputIds: ids, cache: cache), state: state)
  }

  func newCache(parameters: GenerateParameters?) throws -> [KVCache] {
    languageModel.makeCache()
  }

  func sanitize(weights: [String: MLXArray]) -> [String: MLXArray] {
    var result: [String: MLXArray] = [:]
    for (rawKey, rawValue) in weights {
      if rawKey.contains("position_ids") || rawKey.contains("self_attn.rotary_emb.inv_freq") { continue }
      var key = rawKey
      if !key.contains("vision_tower") {
        key = key.replacingOccurrences(of: "vision_model", with: "vision_tower")
      }
      var value = rawValue
      if key.contains("patch_embedding.weight") && value.ndim == 4 {
        // PyTorch [O, I, kH, kW] -> MLX [O, kH, kW, I]
        if value.dim(1) == config.visionConfig.numChannels && value.dim(3) != config.visionConfig.numChannels {
          value = value.transposed(0, 2, 3, 1)
        }
      }
      result[key] = value
    }
    return result
  }
}
