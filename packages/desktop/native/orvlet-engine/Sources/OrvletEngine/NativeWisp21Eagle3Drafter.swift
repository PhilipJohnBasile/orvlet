// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import MLXLLM
import MLXLMCommon
import MLXNN

// MARK: - FP32 RMSNorm & Precision Helpers

/// Computes RMSNorm strictly in `float32` and casts back to `x.dtype`, matching Wisp-2.1's
/// `_fp32_rms_norm` (`fast_mtp_qwen2.py`) so massive activations never overflow or crush in FP16/BF16.
@inline(__always)
func nativeWisp21FP32RMSNorm(_ x: MLXArray, weight: MLXArray, eps: Float) -> MLXArray {
  let out = MLXFast.rmsNorm(x.asType(.float32), weight: weight.asType(.float32), eps: eps)
  return x.dtype == .float32 ? out : out.asType(x.dtype)
}

enum NativeWisp21Precision {
  static func mlxDType(for name: String) -> DType? {
    switch name.lowercased() {
    case "float32": return .float32
    case "float16": return .float16
    case "bfloat16": return .bfloat16
    default: return nil
    }
  }

  /// Casts ONLY floating-point parameters (quantization `scales`/`biases`, RMSNorm weights,
  /// attention biases, dense weights) to `dtype` while leaving packed `uint32` quantized weights
  /// untouched (`cast_floating_scales_and_norms` in `fast_mtp_qwen2.py`).
  @discardableResult
  static func castFloatingParameters(in module: Module, to dtype: DType) throws -> Int {
    var updates: [String: MLXArray] = [:]
    for (key, value) in module.parameters().flattened() {
      if value.dtype.isFloatingPoint && value.dtype != dtype {
        updates[key] = value.asType(dtype)
      }
    }
    guard !updates.isEmpty else { return 0 }
    try module.update(parameters: ModuleParameters.unflattened(updates), verify: .none)
    eval(Array(updates.values))
    return updates.count
  }

  /// Selectively quantizes ONLY `Linear` and `Embedding` modules whose `"\(path).scales"` key is
  /// present in `weights`, keeping unquantized dense projections (such as `fc_fuse`) in floating
  /// precision.
  static func quantizeModulesMatchingWeights(
    _ model: Module,
    weights: [String: MLXArray],
    groupSize: Int,
    bits: Int
  ) {
    let hasAnyScales = weights.keys.contains { $0.hasSuffix(".scales") }
    guard hasAnyScales else { return }
    MLXNN.quantize(model: model) { path, module in
      guard weights["\(path).scales"] != nil else { return nil }
      guard module is Linear || module is Embedding else { return nil }
      return (groupSize: groupSize, bits: bits, mode: .affine)
    }
  }
}

// MARK: - Qwen2 Trunk Configuration

struct NativeWisp21Qwen2Configuration: Codable, Sendable, Equatable {
  let hiddenSize: Int
  let hiddenLayers: Int
  let intermediateSize: Int
  let attentionHeads: Int
  let kvHeads: Int
  let rmsNormEps: Float
  let vocabularySize: Int
  let ropeTheta: Float
  let ropeTraditional: Bool
  let ropeScaling: [String: StringOrNumber]?
  let tieWordEmbeddings: Bool

  var headDim: Int { hiddenSize / max(1, attentionHeads) }

  enum CodingKeys: String, CodingKey {
    case hiddenSize = "hidden_size"
    case hiddenLayers = "num_hidden_layers"
    case intermediateSize = "intermediate_size"
    case attentionHeads = "num_attention_heads"
    case kvHeads = "num_key_value_heads"
    case rmsNormEps = "rms_norm_eps"
    case vocabularySize = "vocab_size"
    case ropeTheta = "rope_theta"
    case ropeTraditional = "rope_traditional"
    case ropeScaling = "rope_scaling"
    case tieWordEmbeddings = "tie_word_embeddings"
  }

  init(
    hiddenSize: Int,
    hiddenLayers: Int,
    intermediateSize: Int,
    attentionHeads: Int,
    kvHeads: Int,
    rmsNormEps: Float = 1e-6,
    vocabularySize: Int,
    ropeTheta: Float = 1_000_000,
    ropeTraditional: Bool = false,
    ropeScaling: [String: StringOrNumber]? = nil,
    tieWordEmbeddings: Bool = true
  ) {
    self.hiddenSize = hiddenSize
    self.hiddenLayers = hiddenLayers
    self.intermediateSize = intermediateSize
    self.attentionHeads = attentionHeads
    self.kvHeads = kvHeads
    self.rmsNormEps = rmsNormEps
    self.vocabularySize = vocabularySize
    self.ropeTheta = ropeTheta
    self.ropeTraditional = ropeTraditional
    self.ropeScaling = ropeScaling
    self.tieWordEmbeddings = tieWordEmbeddings
  }

  init(from decoder: Decoder) throws {
    let container = try decoder.container(keyedBy: CodingKeys.self)
    self.hiddenSize = try container.decode(Int.self, forKey: .hiddenSize)
    self.hiddenLayers = try container.decode(Int.self, forKey: .hiddenLayers)
    self.intermediateSize = try container.decode(Int.self, forKey: .intermediateSize)
    self.attentionHeads = try container.decode(Int.self, forKey: .attentionHeads)
    self.kvHeads = try container.decode(Int.self, forKey: .kvHeads)
    self.rmsNormEps = try container.decodeIfPresent(Float.self, forKey: .rmsNormEps) ?? 1e-6
    self.vocabularySize = try container.decode(Int.self, forKey: .vocabularySize)
    self.ropeTheta = try container.decodeIfPresent(Float.self, forKey: .ropeTheta) ?? 1_000_000
    self.ropeTraditional = try container.decodeIfPresent(Bool.self, forKey: .ropeTraditional) ?? false
    self.ropeScaling = try container.decodeIfPresent([String: StringOrNumber].self, forKey: .ropeScaling)
    self.tieWordEmbeddings = try container.decodeIfPresent(Bool.self, forKey: .tieWordEmbeddings) ?? true
  }
}

// MARK: - Native Pure-FA Qwen2 Target Model (3-Tap Pre-Final-Norm Capture)

final class NativeWisp21Qwen2Attention: Module {
  let attentionHeads: Int
  let kvHeads: Int
  let headDim: Int
  let scale: Float

  @ModuleInfo(key: "q_proj") var wq: Linear
  @ModuleInfo(key: "k_proj") var wk: Linear
  @ModuleInfo(key: "v_proj") var wv: Linear
  @ModuleInfo(key: "o_proj") var wo: Linear

  let rope: RoPE

  init(_ args: NativeWisp21Qwen2Configuration) {
    self.attentionHeads = args.attentionHeads
    self.kvHeads = args.kvHeads
    self.headDim = args.headDim
    self.scale = pow(Float(args.headDim), -0.5)

    let dim = args.hiddenSize
    _wq.wrappedValue = Linear(dim, args.attentionHeads * args.headDim, bias: true)
    _wk.wrappedValue = Linear(dim, args.kvHeads * args.headDim, bias: true)
    _wv.wrappedValue = Linear(dim, args.kvHeads * args.headDim, bias: true)
    _wo.wrappedValue = Linear(args.attentionHeads * args.headDim, dim, bias: false)

    let ropeScale: Float
    if let ropeScaling = args.ropeScaling, ropeScaling["type"] == .string("linear"),
      let factor = ropeScaling["factor"]?.asFloat(), factor > 0
    {
      ropeScale = 1 / factor
    } else {
      ropeScale = 1
    }
    self.rope = RoPE(
      dimensions: args.headDim,
      traditional: args.ropeTraditional,
      base: args.ropeTheta,
      scale: ropeScale
    )
    super.init()
  }

  func callAsFunction(
    _ x: MLXArray,
    mask: MLXFast.ScaledDotProductAttentionMaskMode,
    cache: KVCache?
  ) -> MLXArray {
    let batch = x.dim(0)
    let length = x.dim(1)

    // Preserve three independent projections at every prefill and verification length.
    let qRaw = wq(x)
    let kRaw = wk(x)
    let vRaw = wv(x)

    var queries = qRaw.reshaped(batch, length, attentionHeads, headDim).transposed(0, 2, 1, 3)
    var keys = kRaw.reshaped(batch, length, kvHeads, headDim).transposed(0, 2, 1, 3)
    let values = vRaw.reshaped(batch, length, kvHeads, headDim).transposed(0, 2, 1, 3)

    let offset = cache?.ropeOffset
    queries = applyRotaryPosition(rope, to: queries, offset: offset)
    keys = applyRotaryPosition(rope, to: keys, offset: offset)

    let attended = attentionWithCacheUpdate(
      queries: queries,
      keys: keys,
      values: values,
      cache: cache,
      scale: scale,
      mask: mask
    )
    .transposed(0, 2, 1, 3)
    .reshaped(batch, length, -1)

    return wo(attended)
  }
}

final class NativeWisp21Qwen2MLP: Module, UnaryLayer {
  @ModuleInfo(key: "gate_proj") var gate: Linear
  @ModuleInfo(key: "up_proj") var up: Linear
  @ModuleInfo(key: "down_proj") var down: Linear

  init(dimensions: Int, hiddenDimensions: Int) {
    _gate.wrappedValue = Linear(dimensions, hiddenDimensions, bias: false)
    _up.wrappedValue = Linear(dimensions, hiddenDimensions, bias: false)
    _down.wrappedValue = Linear(hiddenDimensions, dimensions, bias: false)
    super.init()
  }

  func callAsFunction(_ x: MLXArray) -> MLXArray {
    down(silu(gate(x)) * up(x))
  }
}

final class NativeWisp21Qwen2Block: Module {
  @ModuleInfo(key: "self_attn") var attention: NativeWisp21Qwen2Attention
  @ModuleInfo(key: "mlp") var mlp: NativeWisp21Qwen2MLP
  @ModuleInfo(key: "input_layernorm") var inputLayerNorm: RMSNorm
  @ModuleInfo(key: "post_attention_layernorm") var postAttentionLayerNorm: RMSNorm

  init(_ args: NativeWisp21Qwen2Configuration) {
    _attention.wrappedValue = NativeWisp21Qwen2Attention(args)
    _mlp.wrappedValue = NativeWisp21Qwen2MLP(dimensions: args.hiddenSize, hiddenDimensions: args.intermediateSize)
    _inputLayerNorm.wrappedValue = RMSNorm(dimensions: args.hiddenSize, eps: args.rmsNormEps)
    _postAttentionLayerNorm.wrappedValue = RMSNorm(dimensions: args.hiddenSize, eps: args.rmsNormEps)
    super.init()
  }

  func callAsFunction(
    _ x: MLXArray,
    mask: MLXFast.ScaledDotProductAttentionMaskMode,
    cache: KVCache?
  ) -> MLXArray {
    let attended = attention(inputLayerNorm(x), mask: mask, cache: cache)
    let h = x + attended
    return h + mlp(postAttentionLayerNorm(h))
  }
}

final class NativeWisp21Qwen2ModelInner: Module {
  @ModuleInfo(key: "embed_tokens") var embedTokens: Embedding
  @ModuleInfo(key: "layers") var layers: [NativeWisp21Qwen2Block]
  @ModuleInfo(key: "norm") var norm: RMSNorm

  init(_ args: NativeWisp21Qwen2Configuration) {
    precondition(args.vocabularySize > 0)
    _embedTokens.wrappedValue = Embedding(embeddingCount: args.vocabularySize, dimensions: args.hiddenSize)
    _layers.wrappedValue = (0 ..< args.hiddenLayers).map { _ in NativeWisp21Qwen2Block(args) }
    _norm.wrappedValue = RMSNorm(dimensions: args.hiddenSize, eps: args.rmsNormEps)
    super.init()
  }

  func forward(
    _ inputs: MLXArray,
    cache: [KVCache]? = nil,
    captureTaps: [Int]? = nil
  ) -> (hidden: MLXArray, taps: MLXArray?) {
    var h = embedTokens(inputs)
    let mask = createAttentionMask(h: h, cache: cache?.first)

    var capturedByLayer: [Int: MLXArray] = [:]
    let captureSet = captureTaps.map(Set.init)

    for (idx, layer) in layers.enumerated() {
      h = layer(h, mask: mask, cache: cache?[idx])
      // Pre-final-norm post-block capture (matching Wisp-2.1 `forward_with_captures`).
      if let captureSet, captureSet.contains(idx) {
        capturedByLayer[idx] = h
      }
    }

    let normed = norm(h)
    guard let captureTaps, !captureTaps.isEmpty else {
      return (normed, nil)
    }
    var ordered: [MLXArray] = []
    ordered.reserveCapacity(captureTaps.count)
    for idx in captureTaps {
      if let tensor = capturedByLayer[idx] {
        ordered.append(tensor)
      }
    }
    let taps = ordered.count == captureTaps.count
      ? (ordered.count == 1 ? ordered[0] : concatenated(ordered, axis: -1))
      : nil
    return (normed, taps)
  }
}

/// Dedicated Pure-FA Qwen2 target loaded ONLY for validated Wisp-2.1 (`wisp_qwen2_eagle3_v2`)
/// bundles (`specs/orvlet-engine-wisp21-eagle3.md`, Section 2). Ordinary `qwen2` checkpoints keep
/// `MLXLLM.Qwen2Model` unchanged.
final class NativeWisp21Qwen2TargetModel:
  Module, LLMModel, KVCacheDimensionProvider, LoRAModel, OrvletMTPQwenTargetSource,
  SpeculativeCacheRewindModel, OrvletMTPPromptHiddenOnAnySchedule
{
  let configuration: NativeWisp21Qwen2Configuration
  let tapLayers: [Int]
  let vocabularySize: Int
  let kvHeads: [Int]
  let maximumNativeTargetCacheRewind: Int = 3
  let orvletEmitsPromptHiddenOnAnySchedule: Bool = true

  @ModuleInfo(key: "model") var model: NativeWisp21Qwen2ModelInner
  @ModuleInfo(key: "lm_head") var lmHead: Linear?

  init(_ args: NativeWisp21Qwen2Configuration, tapLayers: [Int]) {
    self.configuration = args
    self.tapLayers = tapLayers
    self.vocabularySize = args.vocabularySize
    self.kvHeads = Array(repeating: args.kvHeads, count: args.hiddenLayers)
    _model.wrappedValue = NativeWisp21Qwen2ModelInner(args)
    if !args.tieWordEmbeddings {
      _lmHead.wrappedValue = Linear(args.hiddenSize, args.vocabularySize, bias: false)
    }
    super.init()
  }

  func newCache(parameters: GenerateParameters?) -> [KVCache] {
    (0 ..< configuration.hiddenLayers).map { _ in KVCacheSimple() }
  }

  func orvletMTPEmbeddingAndHead() -> (Embedding, Linear?)? {
    (model.embedTokens, lmHead)
  }

  var loraLayers: [Module] { model.layers }

  func prepare(
    _ input: LMInput,
    cache: [KVCache],
    state: LMOutput.State?,
    prefill: PrefillParameters
  ) throws -> PrepareResult {
    // When MTP/EAGLE-3 requests per-token prompt tap states, return `.tokens` so the iterator or
    // `NativeWisp21PrefixBoundary` forwards the prompt with `mtpEmitFlagKey == true`.
    if state?[mtpEmitFlagKey] == true {
      return .tokens(input.text)
    }
    let stepSize = prefill.resolvedStepSize()
    let text = input.text
    let total = text.tokens.size
    guard total > stepSize else { return .tokens(text) }
    var processed = 0
    try withPreparedCache(cache, lengths: text.sequenceLengths) {
      var carried = state
      processed = try prefill.forEachChunk(
        total: total,
        reserving: prefill.chunking == .remainder ? stepSize : 1
      ) { range in
        let output = self(text[.newAxis, range], cache: cache.isEmpty ? nil : cache, state: carried)
        carried = output.state
        asyncEval(cache)
      }
      if processed > 0 { eval(cache) }
    }
    return .tokens(text[processed...])
  }

  func callAsFunction(_ inputs: MLXArray, cache: [KVCache]?) -> MLXArray {
    let tokens = inputs.ndim == 1 ? inputs.expandedDimensions(axis: 0) : inputs
    let (hidden, _) = model.forward(tokens, cache: cache, captureTaps: nil)
    return projectHead(hidden)
  }

  func callAsFunction(
    _ input: LMInput.Text,
    cache: [KVCache]?,
    state: LMOutput.State?
  ) -> LMOutput {
    let tokens = input.tokens.ndim == 1 ? input.tokens.expandedDimensions(axis: 0) : input.tokens
    let emit = state?[mtpEmitFlagKey] == true
    let (hidden, taps) = model.forward(tokens, cache: cache, captureTaps: emit ? tapLayers : nil)
    let logits = projectHead(hidden)
    guard emit else {
      return LMOutput(logits: logits, state: state)
    }
    var next = state ?? LMOutput.State()
    if let taps {
      next[mtpLastHiddenStatesKey] = taps
    }
    if next[mtpSharedKVStatesKey] == nil {
      next[mtpSharedKVStatesKey] = [:]
      next[mtpSharedKVSourceIndicesKey] = [:]
    }
    next[mtpCacheCheckpointIndexKey] = nil
    return LMOutput(logits: logits, state: next)
  }

  func sanitize(weights: [String: MLXArray]) -> [String: MLXArray] {
    var filtered = weights.filter { !$0.key.contains("self_attn.rotary_emb.inv_freq") }
    if configuration.tieWordEmbeddings {
      filtered.removeValue(forKey: "lm_head.weight")
      filtered.removeValue(forKey: "lm_head.scales")
      filtered.removeValue(forKey: "lm_head.biases")
      filtered.removeValue(forKey: "lm_head.bias")
    }
    return filtered
  }

  private func projectHead(_ hidden: MLXArray) -> MLXArray {
    if let lmHead {
      return lmHead(hidden)
    }
    return model.embedTokens.asLinear(hidden)
  }
}

// MARK: - Wisp-2.1 Target Loader (`EngineVisionLoader` Integration)

private struct NativeWisp21UserInputProcessor: UserInputProcessor {
  let tokenizer: any Tokenizer
  let configuration: ModelConfiguration
  let messageGenerator: any MessageGenerator

  func prepare(input: UserInput) throws -> LMInput {
    let messages = messageGenerator.generate(from: input)
    do {
      let promptTokens = try tokenizer.applyChatTemplate(
        messages: messages,
        tools: input.tools,
        additionalContext: input.additionalContext
      )
      return LMInput(tokens: MLXArray(promptTokens))
    } catch TokenizerError.missingChatTemplate {
      let prompt = messages
        .compactMap { $0["content"] as? String }
        .joined(separator: "\n\n")
      return LMInput(tokens: MLXArray(tokenizer.encode(text: prompt)))
    }
  }
}

enum NativeWisp21TargetLoader {
  /// Loads `NativeWisp21Qwen2TargetModel` when `selected.directory` is a validated Wisp-2.1
  /// (`wisp_qwen2_eagle3_v2`) bundle. Returns `nil` for all non-Wisp-2.1 checkpoints.
  static func loadIfApplicable(_ selected: LocalMLXModel) async throws -> ModelContainer? {
    guard NativeWisp21Eagle3Contract.isWisp21Directory(selected.directory) else { return nil }
    guard let contract = try NativeWisp21Eagle3Contract.inspect(directory: selected.directory) else {
      return nil
    }
    let modelDirectory = selected.directory
    let configURL = modelDirectory.appendingPathComponent("config.json")
    let configData = try Data(contentsOf: configURL)
    let config = try JSONDecoder.json5().decode(NativeWisp21Qwen2Configuration.self, from: configData)
    let targetModel = NativeWisp21Qwen2TargetModel(config, tapLayers: contract.tapLayers)

    let tokenizerLoader = NativeMLXTokenizerLoader(
      templates: selected.chatTemplate?.sources,
      isolated: selected.chatTemplate?.custom == true
    )
    async let tokenizerTask = tokenizerLoader.load(from: modelDirectory)

    let weightURLs = resolveTrunkSafetensorURLs(in: modelDirectory, contract: contract)
    let skipPredicate = OrvletSkippedWeights.predicate(for: modelDirectory)
    if let customLoading = LLMModelFactory.orvletWeightLoading {
      try await customLoading.load(targetModel, weightURLs, nil)
    } else {
      var weights: [String: MLXArray] = [:]
      for url in weightURLs {
        let arrays = try MLX.loadArrays(url: url)
        for (key, value) in arrays {
          if skipPredicate?(key) == true { continue }
          weights[key] = value
        }
      }
      weights = targetModel.sanitize(weights: weights)
      NativeWisp21Precision.quantizeModulesMatchingWeights(
        targetModel,
        weights: weights,
        groupSize: contract.groupSize,
        bits: contract.bits
      )
      try targetModel.update(parameters: ModuleParameters.unflattened(weights), verify: [.all])
      weights = [:]
      if let targetDType = NativeWisp21Precision.mlxDType(for: contract.runtimeScaleDType) {
        _ = try NativeWisp21Precision.castFloatingParameters(in: targetModel, to: targetDType)
      }
      eval(targetModel)
    }

    let resolved = selected.loadConfiguration.resolved
    let tokenizer = try await tokenizerTask
    var eosTokenIds = resolved.eosTokenIds
    if let root = try? JSONSerialization.jsonObject(with: configData) as? [String: Any] {
      if let eos = root["eos_token_id"] as? Int {
        eosTokenIds.insert(eos)
      } else if let eosArr = root["eos_token_id"] as? [Int] {
        eosTokenIds.formUnion(eosArr)
      }
    }
    if let genData = try? Data(contentsOf: modelDirectory.appendingPathComponent("generation_config.json")),
      let genObj = (try? JSONSerialization.jsonObject(with: genData)) as? [String: Any]
    {
      if let eos = genObj["eos_token_id"] as? Int {
        eosTokenIds.insert(eos)
      } else if let eosArr = genObj["eos_token_id"] as? [Int] {
        eosTokenIds.formUnion(eosArr)
      }
    }

    let modelConfig = ModelConfiguration(
      directory: modelDirectory,
      tokenizerSource: nil,
      defaultPrompt: resolved.defaultPrompt,
      extraEOSTokens: resolved.extraEOSTokens,
      stopStrings: resolved.stopStrings,
      eosTokenIds: eosTokenIds,
      toolCallFormat: resolved.toolCallFormat,
      reasoningConfig: resolved.reasoningConfig,
      messageGenerator: resolved.messageGenerator
    )
    let messageGenerator: any MessageGenerator =
      resolved.messageGenerator ?? DefaultMessageGenerator()
    let processor = NativeWisp21UserInputProcessor(
      tokenizer: tokenizer,
      configuration: modelConfig,
      messageGenerator: messageGenerator
    )
    return ModelContainer(
      context: ModelContext(
        configuration: modelConfig,
        model: targetModel,
        processor: processor,
        tokenizer: tokenizer
      )
    )
  }

  private static func resolveTrunkSafetensorURLs(
    in directory: URL,
    contract: NativeWisp21Eagle3Contract
  ) -> [URL] {
    let indexURL = directory.appendingPathComponent("model.safetensors.index.json")
    if let data = try? Data(contentsOf: indexURL),
      let root = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
      let weightMap = root["weight_map"] as? [String: String]
    {
      let shards = Set(weightMap.values)
        .filter { NativeSafetensorsIndex.isSafeShardPath($0) && URL(fileURLWithPath: $0).lastPathComponent != contract.sidecarFile }
        .sorted()
      if !shards.isEmpty {
        return shards.map { directory.appendingPathComponent($0) }
      }
    }
    let trunkURL = directory.appendingPathComponent(contract.trunkFile)
    if FileManager.default.fileExists(atPath: trunkURL.path) {
      return [trunkURL]
    }
    let names = ((try? FileManager.default.contentsOfDirectory(atPath: directory.path)) ?? [])
      .filter { $0.hasSuffix(".safetensors") && $0 != contract.sidecarFile && ($0.hasPrefix("model") || $0.hasPrefix("weight")) }
      .sorted()
    return names.map { directory.appendingPathComponent($0) }
  }
}

// MARK: - Wisp-2.1 EAGLE-3 v2 Pre-Norm 3-Tap Drafter

private final class NativeWisp21Eagle3Attention: Module {
  let attentionHeads: Int
  let kvHeads: Int
  let headDim: Int
  let scale: Float

  @ModuleInfo(key: "q_proj") var qProj: Linear
  @ModuleInfo(key: "k_proj") var kProj: Linear
  @ModuleInfo(key: "v_proj") var vProj: Linear
  @ModuleInfo(key: "o_proj") var oProj: Linear

  let rope: RoPE

  init(
    hiddenSize: Int,
    attentionHeads: Int,
    kvHeads: Int,
    headDim: Int,
    ropeTheta: Float,
    ropeTraditional: Bool
  ) {
    self.attentionHeads = attentionHeads
    self.kvHeads = kvHeads
    self.headDim = headDim
    self.scale = pow(Float(headDim), -0.5)

    _qProj.wrappedValue = Linear(hiddenSize, attentionHeads * headDim, bias: true)
    _kProj.wrappedValue = Linear(hiddenSize, kvHeads * headDim, bias: true)
    _vProj.wrappedValue = Linear(hiddenSize, kvHeads * headDim, bias: true)
    _oProj.wrappedValue = Linear(attentionHeads * headDim, hiddenSize, bias: false)

    self.rope = RoPE(dimensions: headDim, traditional: ropeTraditional, base: ropeTheta, scale: 1.0)
    super.init()
  }

  func callAsFunction(
    _ x: MLXArray,
    mask: MLXFast.ScaledDotProductAttentionMaskMode,
    cache: KVCache?,
    positionOffset: Int
  ) -> MLXArray {
    let batch = x.dim(0)
    let length = x.dim(1)

    var queries = qProj(x).reshaped(batch, length, attentionHeads, headDim).transposed(0, 2, 1, 3)
    var keys = kProj(x).reshaped(batch, length, kvHeads, headDim).transposed(0, 2, 1, 3)
    let values = vProj(x).reshaped(batch, length, kvHeads, headDim).transposed(0, 2, 1, 3)

    let offset = RoPEOffset.scalar(positionOffset)
    queries = applyRotaryPosition(rope, to: queries, offset: offset)
    keys = applyRotaryPosition(rope, to: keys, offset: offset)

    let attended = attentionWithCacheUpdate(
      queries: queries,
      keys: keys,
      values: values,
      cache: cache,
      scale: scale,
      mask: mask
    )
    .transposed(0, 2, 1, 3)
    .reshaped(batch, length, -1)

    return oProj(attended)
  }
}

private final class NativeWisp21Eagle3DecoderLayer: Module {
  let rmsNormEps: Float

  @ModuleInfo(key: "self_attn") var selfAttn: NativeWisp21Eagle3Attention
  @ModuleInfo(key: "mlp") var mlp: NativeWisp21Qwen2MLP
  @ModuleInfo(key: "input_layernorm") var inputLayerNorm: RMSNorm
  @ModuleInfo(key: "post_attention_layernorm") var postAttentionLayerNorm: RMSNorm

  init(
    hiddenSize: Int,
    intermediateSize: Int,
    attentionHeads: Int,
    mtpKVHeads: Int,
    headDim: Int,
    rmsNormEps: Float,
    ropeTheta: Float,
    ropeTraditional: Bool
  ) {
    self.rmsNormEps = rmsNormEps
    _selfAttn.wrappedValue = NativeWisp21Eagle3Attention(
      hiddenSize: hiddenSize,
      attentionHeads: attentionHeads,
      kvHeads: mtpKVHeads,
      headDim: headDim,
      ropeTheta: ropeTheta,
      ropeTraditional: ropeTraditional
    )
    _mlp.wrappedValue = NativeWisp21Qwen2MLP(dimensions: hiddenSize, hiddenDimensions: intermediateSize)
    _inputLayerNorm.wrappedValue = RMSNorm(dimensions: hiddenSize, eps: rmsNormEps)
    _postAttentionLayerNorm.wrappedValue = RMSNorm(dimensions: hiddenSize, eps: rmsNormEps)
    super.init()
  }

  func callAsFunction(
    _ x: MLXArray,
    mask: MLXFast.ScaledDotProductAttentionMaskMode,
    cache: KVCache?,
    positionOffset: Int
  ) -> MLXArray {
    let normedIn = nativeWisp21FP32RMSNorm(x, weight: inputLayerNorm.weight, eps: rmsNormEps)
    let attended = selfAttn(normedIn, mask: mask, cache: cache, positionOffset: positionOffset)
    let hMid = x + attended
    let normedMid = nativeWisp21FP32RMSNorm(hMid, weight: postAttentionLayerNorm.weight, eps: rmsNormEps)
    return hMid + mlp(normedMid)
  }
}

/// Non-`Module` holder for `d2t` and the cached quantize-then-slice draft head so `Module`
/// parameter traversal discovers ONLY the exact 36 unprefixed sidecar tensors in
/// `mtp_eagle3.safetensors`.
private final class NativeWisp21D2TState: @unchecked Sendable {
  enum SlicedDraftHead {
    case quantized(
      weight: MLXArray,
      scales: MLXArray,
      biases: MLXArray?,
      globalScale: MLXArray?,
      bias: MLXArray?,
      groupSize: Int,
      bits: Int,
      mode: QuantizationMode
    )
    case dense(weight: MLXArray, bias: MLXArray?)

    func project(_ hidden: MLXArray) -> MLXArray {
      switch self {
      case let .quantized(weight, scales, biases, globalScale, bias, groupSize, bits, mode):
        let xIn = (mode == .affine && scales.dtype == .float32 && hidden.dtype != .float32)
          ? hidden.asType(.float32) : hidden
        var result = quantizedMM(
          xIn, weight, scales: scales, biases: biases, transpose: true,
          groupSize: groupSize, bits: bits, mode: mode)
        if let globalScale {
          result = (result * (globalScale / (448 * 6))).asType(result.dtype)
        }
        if let bias {
          result = result + bias
        }
        return result
      case let .dense(weight, bias):
        var result = matmul(hidden, weight.transposed())
        if let bias {
          result = result + bias
        }
        return result
      }
    }
  }

  let d2tArray: MLXArray
  private let lock = NSLock()
  private var cached: (key: ObjectIdentifier, head: SlicedDraftHead)?

  init(tokens: [Int32]) {
    self.d2tArray = MLXArray(tokens)
  }

  func slicedDraftHead(embedTokens: Embedding, lmHead: Linear?) -> SlicedDraftHead {
    let sourceObject: AnyObject = lmHead ?? embedTokens
    let key = ObjectIdentifier(sourceObject)
    if let existing = lock.withLock({ cached?.key == key ? cached?.head : nil }) {
      return existing
    }
    let sliced: SlicedDraftHead
    if let lmHead {
      if let quantized = lmHead as? QuantizedLinear {
        let w = quantized.weight[d2tArray]
        let s = quantized.scales[d2tArray]
        let b = quantized.biases.map { $0[d2tArray] }
        let linearBias = quantized.bias.map { $0[d2tArray] }
        eval([w, s] + [b, linearBias].compactMap { $0 })
        sliced = .quantized(
          weight: w, scales: s, biases: b, globalScale: quantized.globalScale,
          bias: linearBias, groupSize: quantized.groupSize, bits: quantized.bits, mode: quantized.mode)
      } else {
        let w = lmHead.weight[d2tArray]
        let linearBias = lmHead.bias.map { $0[d2tArray] }
        eval([w] + [linearBias].compactMap { $0 })
        sliced = .dense(weight: w, bias: linearBias)
      }
    } else if let quantized = embedTokens as? QuantizedEmbedding {
      let w = quantized.weight[d2tArray]
      let s = quantized.scales[d2tArray]
      let b = quantized.biases.map { $0[d2tArray] }
      eval([w, s] + [b].compactMap { $0 })
      sliced = .quantized(
        weight: w, scales: s, biases: b, globalScale: quantized.globalScale,
        bias: nil, groupSize: quantized.groupSize, bits: quantized.bits, mode: quantized.mode)
    } else {
      let w = embedTokens.weight[d2tArray]
      eval(w)
      sliced = .dense(weight: w, bias: nil)
    }
    lock.withLock {
      cached = (key, sliced)
    }
    return sliced
  }
}

/// Native Swift MLX Wisp-2.1 EAGLE-3 v2 Pre-Norm 3-Tap Drafter
/// (`specs/orvlet-engine-wisp21-eagle3.md`, Section 3).
///
/// Key invariants matching `TrainableQwen2MTP` (`fast_mtp_qwen2.py`):
/// - Exact unprefixed 36-tensor layout (`norm_early`, `norm_mid`, `norm_late`, unquantized `fc_fuse`,
///   `pre_fc_norm_embedding`, `pre_fc_norm_hidden`, 8-bit `fc`, 1-layer Qwen2 GQA `layers.0.*`,
///   `norm`).
/// - All RMSNorms run in FP32 and cast back to activation dtype.
/// - 3-tap pre-norm fusion splits `[B, L, 3*H]` target captures, applies `(norm_early, norm_mid,
///   norm_late)`, and projects through `fc_fuse`.
/// - Pre-norm recurrence (`recurrent_norm_mode == "prenorm"`): autoregressive steps `k = 2, 3` feed
///   un-normed `out_raw` back into `h_in`, while logits ALWAYS project `out_normed` through the
///   quantize-then-slice `d2t` head.
/// - PM-8 trim-and-replay (`startRopePos == mtp_kv.offset + 1`) synchronizes `mtp_kv` across both
///   EAGLE-3 and S-1 Suffix PLD rounds.
final class NativeWisp21Eagle3DraftModel: Module, StatefulMTPDrafterModel {
  let configuration: NativeWisp21Qwen2Configuration
  let contract: NativeWisp21Eagle3Contract
  private let d2tState: NativeWisp21D2TState
  var d2tArray: MLXArray { d2tState.d2tArray }

  let maximumBlockSize: Int? = 4
  let requiresSharedTargetKV = false
  let requiresPromptPrefill = true
  let requiresGreedySampling = false

  @ModuleInfo(key: "norm_early") var normEarly: RMSNorm
  @ModuleInfo(key: "norm_mid") var normMid: RMSNorm
  @ModuleInfo(key: "norm_late") var normLate: RMSNorm
  @ModuleInfo(key: "fc_fuse") var fcFuse: Linear
  @ModuleInfo(key: "pre_fc_norm_embedding") var preFCNormEmbedding: RMSNorm
  @ModuleInfo(key: "pre_fc_norm_hidden") var preFCNormHidden: RMSNorm
  @ModuleInfo(key: "fc") var fc: Linear
  @ModuleInfo(key: "layers") private var layers: [NativeWisp21Eagle3DecoderLayer]
  @ModuleInfo(key: "norm") var norm: RMSNorm

  init(_ configuration: NativeWisp21Qwen2Configuration, contract: NativeWisp21Eagle3Contract) {
    self.configuration = configuration
    self.contract = contract
    self.d2tState = NativeWisp21D2TState(tokens: contract.d2tTokens)

    let hidden = configuration.hiddenSize
    let eps = configuration.rmsNormEps
    _normEarly.wrappedValue = RMSNorm(dimensions: hidden, eps: eps)
    _normMid.wrappedValue = RMSNorm(dimensions: hidden, eps: eps)
    _normLate.wrappedValue = RMSNorm(dimensions: hidden, eps: eps)
    _fcFuse.wrappedValue = Linear(hidden * 3, hidden, bias: false)
    _preFCNormEmbedding.wrappedValue = RMSNorm(dimensions: hidden, eps: eps)
    _preFCNormHidden.wrappedValue = RMSNorm(dimensions: hidden, eps: eps)
    _fc.wrappedValue = Linear(hidden * 2, hidden, bias: false)
    _layers.wrappedValue = [
      NativeWisp21Eagle3DecoderLayer(
        hiddenSize: hidden,
        intermediateSize: configuration.intermediateSize,
        attentionHeads: configuration.attentionHeads,
        mtpKVHeads: contract.mtpNumKVHeads,
        headDim: configuration.headDim,
        rmsNormEps: eps,
        ropeTheta: configuration.ropeTheta,
        ropeTraditional: configuration.ropeTraditional
      )
    ]
    _norm.wrappedValue = RMSNorm(dimensions: hidden, eps: eps)
    super.init()
  }

  func makeState(parameters _: GenerateParameters?) -> MTPDrafterState {
    MTPDrafterState(cache: layers.map { _ in KVCacheSimple() })
  }

  /// Applies Wisp-2.1 EAGLE-3 v2 3-tap pre-norm fusion:
  /// `fc_fuse(concat(fp32_rms_norm(t0, norm_early), fp32_rms_norm(t1, norm_mid), fp32_rms_norm(t2, norm_late)))`.
  func fuse3Tap(_ rawTaps: MLXArray) -> MLXArray {
    let hidden = configuration.hiddenSize
    precondition(
      rawTaps.dim(-1) == hidden * 3,
      "NativeWisp21Eagle3DraftModel expected [B, L, 3*H] 3-tap hidden state, got dim(-1)=\(rawTaps.dim(-1))")
    let eps = configuration.rmsNormEps
    let t0 = rawTaps[0..., 0..., 0 ..< hidden]
    let t1 = rawTaps[0..., 0..., hidden ..< (hidden * 2)]
    let t2 = rawTaps[0..., 0..., (hidden * 2) ..< (hidden * 3)]
    let hEarly = nativeWisp21FP32RMSNorm(t0, weight: normEarly.weight, eps: eps)
    let hMid = nativeWisp21FP32RMSNorm(t1, weight: normMid.weight, eps: eps)
    let hLate = nativeWisp21FP32RMSNorm(t2, weight: normLate.weight, eps: eps)
    let stacked = concatenated([hEarly, hMid, hLate], axis: -1)
    let xIn = (fcFuse.weight.dtype == .float32 && stacked.dtype != .float32)
      ? stacked.asType(.float32) : stacked
    let fused = fcFuse(xIn)
    return fused.dtype == rawTaps.dtype ? fused : fused.asType(rawTaps.dtype)
  }

  /// Runs one draft step through `pre_fc_norm_*` -> `fc` -> `layers[0]` -> `norm`, returning BOTH
  /// the pre-norm residual (`raw`) for autoregressive recurrence and the post-norm activation
  /// (`normed`) for logit projection.
  func stepBlock(
    inputsEmbeds: MLXArray,
    hiddenStates: MLXArray,
    cache: [KVCache],
    positionOffset: Int
  ) -> (raw: MLXArray, normed: MLXArray) {
    precondition(cache.count == layers.count, "Wisp-2.1 EAGLE-3 cache/layer count mismatch")
    let eps = configuration.rmsNormEps
    let eNorm = nativeWisp21FP32RMSNorm(inputsEmbeds, weight: preFCNormEmbedding.weight, eps: eps)
    let hNorm = nativeWisp21FP32RMSNorm(hiddenStates, weight: preFCNormHidden.weight, eps: eps)
    let fcInput = concatenated([eNorm, hNorm], axis: -1)
    var x = fc(fcInput)
    let mask = createAttentionMask(h: x, cache: cache[0])
    x = layers[0](x, mask: mask, cache: cache[0], positionOffset: positionOffset)
    let normed = nativeWisp21FP32RMSNorm(x, weight: norm.weight, eps: eps)
    return (raw: x, normed: normed)
  }

  /// Computes `[B, S, draftVocabSize]` logits via the cached quantize-then-slice `d2t` head.
  func draftLogits(normedHidden: MLXArray, target: any LanguageModel) -> MLXArray {
    let (targetEmbedTokens, lmHead) = targetEmbeddingAndHead(target)
    return d2tState.slicedDraftHead(embedTokens: targetEmbedTokens, lmHead: lmHead).project(normedHidden)
  }

  private func recurrentHidden(raw: MLXArray, normed: MLXArray) -> MLXArray {
    contract.recurrentNormMode == "prenorm" ? raw : normed
  }

  private func sampleDraftToken(normedHidden: MLXArray, target: any LanguageModel) -> MLXArray {
    let tail = normedHidden.dim(1) == 1 ? normedHidden : normedHidden[0..., (-1)..., 0...]
    let logits = draftLogits(normedHidden: tail, target: target)
    let localIndex = argMax(logits[0..., -1, 0...], axis: -1)
    let mapped = d2tState.d2tArray.take(localIndex, axis: -1).asType(.int32)
    return mapped.reshaped([mapped.dim(0), 1])
  }

  func prepareDrafterState(
    target: any LanguageModel,
    promptTokens: MLXArray,
    targetHidden: MLXArray,
    firstBonus: MLXArray,
    positionDeltas _: MLXArray?,
    state: inout MTPDrafterState,
    sampler _: any LogitSampler
  ) {
    let (targetEmbedTokens, _) = targetEmbeddingAndHead(target)
    let prompt = normalizedBatch(promptTokens)
    let bonus = normalizedColumn(firstBonus)
    guard prompt.dim(-1) > 0 else { return }

    // Position i in `mtp_kv` pairs `(token_{i+1}, fuse3Tap(taps_i))` at RoPE position `i + 1`,
    // maintaining `start_rope_pos == mtp_kv.offset + 1`.
    let shifted = prompt.dim(1) > 1 ? concatenated([prompt[0..., 1...], bonus], axis: 1) : bonus
    let offset = state.cache.first?.offset ?? 0
    precondition(offset < shifted.dim(1) && state.cache.allSatisfy { $0.offset == offset })
    let taps = targetHidden[0..., offset ..< shifted.dim(1), 0...]
    let fused = fuse3Tap(taps)
    let (rawOut, normedOut) = stepBlock(
      inputsEmbeds: targetEmbedTokens(shifted[0..., offset...]),
      hiddenStates: fused,
      cache: state.cache,
      positionOffset: offset + 1
    )
    state.nextPosition = shifted.dim(1)
    state.seedHidden = recurrentHidden(raw: rawOut, normed: normedOut)[0..., (-1)..., 0...]
    state.seedToken = sampleDraftToken(normedHidden: normedOut[0..., (-1)..., 0...], target: target)
    state.proposalAppended = 0
  }

  func draftBlock(
    target: any LanguageModel,
    lastToken: MLXArray,
    lastHidden: MLXArray,
    sharedKV: [String: (MLXArray, MLXArray)],
    positionDeltas: MLXArray?,
    queryOffset: Int,
    blockSize: Int,
    sampler: any LogitSampler
  ) -> MLXArray {
    var state = makeState(parameters: nil)
    return draftBlock(
      target: target,
      lastToken: lastToken,
      lastHidden: lastHidden,
      sharedKV: sharedKV,
      positionDeltas: positionDeltas,
      queryOffset: queryOffset,
      blockSize: blockSize,
      state: &state,
      sampler: sampler
    )
  }

  func draftBlock(
    target: any LanguageModel,
    lastToken: MLXArray,
    lastHidden: MLXArray,
    sharedKV _: [String: (MLXArray, MLXArray)],
    positionDeltas _: MLXArray?,
    queryOffset: Int,
    blockSize: Int,
    state: inout MTPDrafterState,
    sampler _: any LogitSampler
  ) -> MLXArray {
    guard blockSize >= 2 else {
      return MLXArray.zeros([lastToken.dim(0), 0], dtype: .int32)
    }
    let (targetEmbedTokens, _) = targetEmbeddingAndHead(target)

    var tokens: [MLXArray] = []
    tokens.reserveCapacity(blockSize - 1)
    var token = normalizedColumn(lastToken)
    var hidden = lastHidden.ndim == 3 ? lastHidden : lastHidden.expandedDimensions(axis: 1)

    if let seed = state.seedToken, let seedHidden = state.seedHidden {
      state.seedToken = nil
      state.seedHidden = nil
      let seedCol = normalizedColumn(seed)
      tokens.append(seedCol)
      token = seedCol
      hidden = seedHidden.ndim == 3 ? seedHidden : seedHidden.expandedDimensions(axis: 1)
      let remaining = max(blockSize - 2, 0)
      state.proposalAppended = remaining
      for _ in 0 ..< remaining {
        let (nextRaw, nextNormed) = stepBlock(
          inputsEmbeds: targetEmbedTokens(token),
          hiddenStates: hidden,
          cache: state.cache,
          positionOffset: state.nextPosition + 1
        )
        state.nextPosition += 1
        let nextToken = sampleDraftToken(normedHidden: nextNormed, target: target)
        tokens.append(nextToken)
        token = nextToken
        hidden = recurrentHidden(raw: nextRaw, normed: nextNormed)
      }
    } else {
      state.seedToken = nil
      state.seedHidden = nil
      if hidden.dim(-1) == configuration.hiddenSize * 3 {
        hidden = fuse3Tap(hidden)
      }
      let count = blockSize - 1
      state.proposalAppended = count
      if state.nextPosition == 0 { state.nextPosition = queryOffset }
      for _ in 0 ..< count {
        let (nextRaw, nextNormed) = stepBlock(
          inputsEmbeds: targetEmbedTokens(token),
          hiddenStates: hidden,
          cache: state.cache,
          positionOffset: state.nextPosition + 1
        )
        state.nextPosition += 1
        let nextToken = sampleDraftToken(normedHidden: nextNormed, target: target)
        tokens.append(nextToken)
        token = nextToken
        hidden = recurrentHidden(raw: nextRaw, normed: nextNormed)
      }
    }
    return tokens.count == 1 ? tokens[0] : concatenated(tokens, axis: 1)
  }

  func commitDrafterState(
    target: any LanguageModel,
    targetHidden: MLXArray,
    draftTokens: MLXArray,
    acceptedCount: Int,
    finalToken: MLXArray,
    positionDeltas _: MLXArray?,
    state: inout MTPDrafterState,
    sampler _: any LogitSampler
  ) {
    // PM-8 trim-and-replay: always trim tentative draft KV slots (0 after a PLD round,
    // `proposalAppended` after an EAGLE-3 round) and replay `[accepted..., finalToken]` paired
    // with `fuse3Tap(targetTaps[0..<(accepted + 1)])`.
    let trim = state.proposalAppended
    if trim > 0 {
      _ = trimPromptCache(state.cache, numTokens: trim)
      state.nextPosition -= trim
    }

    var tokenSlices: [MLXArray] = []
    var tapSlices: [MLXArray] = []
    if acceptedCount > 0 {
      tokenSlices.append(draftTokens[0..., 0 ..< acceptedCount])
      tapSlices.append(targetHidden[0..., 0 ..< acceptedCount, 0...])
    }
    tokenSlices.append(normalizedColumn(finalToken))
    tapSlices.append(targetHidden[0..., acceptedCount ..< (acceptedCount + 1), 0...])

    let committedTokens = tokenSlices.count == 1 ? tokenSlices[0] : concatenated(tokenSlices, axis: 1)
    let committedTaps = tapSlices.count == 1 ? tapSlices[0] : concatenated(tapSlices, axis: 1)
    let committedFused = fuse3Tap(committedTaps)
    let (targetEmbedTokens, _) = targetEmbeddingAndHead(target)

    let (rawOut, normedOut) = stepBlock(
      inputsEmbeds: targetEmbedTokens(committedTokens),
      hiddenStates: committedFused,
      cache: state.cache,
      positionOffset: state.nextPosition + 1
    )
    state.nextPosition += committedTokens.dim(1)
    state.seedHidden = recurrentHidden(raw: rawOut, normed: normedOut)[0..., (-1)..., 0...]
    state.seedToken = sampleDraftToken(normedHidden: normedOut[0..., (-1)..., 0...], target: target)
    state.proposalAppended = 0
  }

  private func normalizedBatch(_ tokens: MLXArray) -> MLXArray {
    tokens.ndim == 1 ? tokens[.newAxis, 0...] : tokens
  }

  private func normalizedColumn(_ tokens: MLXArray) -> MLXArray {
    switch tokens.ndim {
    case 0: return tokens.reshaped([1, 1])
    case 1: return tokens.reshaped([tokens.dim(0), 1])
    default: return tokens
    }
  }

  private func targetEmbeddingAndHead(_ target: any LanguageModel) -> (Embedding, Linear?) {
    if let source = target as? any OrvletMTPQwenTargetSource,
      let parts = source.orvletMTPEmbeddingAndHead()
    {
      return parts
    }
    if let wrapped = target as? any OrvletRowBatchTarget {
      return targetEmbeddingAndHead(wrapped.orvletUnwrappedTarget)
    }
    fatalError(
      "NativeWisp21Eagle3DraftModel requires a target exposing OrvletMTPQwenTargetSource, got \(type(of: target))")
  }
}

// MARK: - Registration & Direct Sidecar Loader

enum NativeWisp21Eagle3Registration {
  struct LoadContext: Sendable {
    let contract: NativeWisp21Eagle3Contract
  }

  @TaskLocal static var activeLoadContext: LoadContext?

  private static let registration = Task {
    await MTPDrafterTypeRegistry.shared.registerModelType(NativeWisp21Eagle3Contract.drafterModelType) { data in
      guard let loadContext = NativeWisp21Eagle3Registration.activeLoadContext else {
        throw CoreFailure(
          code: "provider_failure",
          message: "Wisp-2.1 EAGLE-3 drafter loaded without a validated contract.")
      }
      let config = try JSONDecoder.json5().decode(NativeWisp21Qwen2Configuration.self, from: data)
      return NativeWisp21Eagle3DraftModel(config, contract: loadContext.contract)
    }
  }

  static func register() async {
    _ = await registration.value
  }

  /// Loads `NativeWisp21Eagle3DraftModel` directly from `mtp_eagle3.safetensors` on the current
  /// MLX default device (preserving `.cpu` in pure-CPU unit tests and `.gpu` in production),
  /// selectively quantizing only projections with `.scales` so `fc_fuse` remains dense FP32.
  static func loadDirect(
    directory: URL,
    contract: NativeWisp21Eagle3Contract
  ) throws -> MTPDrafterContext {
    let configURL = directory.appendingPathComponent("config.json")
    let configData = try Data(contentsOf: configURL)
    let config = try JSONDecoder.json5().decode(NativeWisp21Qwen2Configuration.self, from: configData)
    let model = NativeWisp21Eagle3DraftModel(config, contract: contract)

    let sidecarURL = directory.appendingPathComponent(contract.sidecarFile)
    let weights = try MLX.loadArrays(url: sidecarURL)
    NativeWisp21Precision.quantizeModulesMatchingWeights(
      model,
      weights: weights,
      groupSize: contract.groupSize,
      bits: contract.bits
    )
    try model.update(parameters: ModuleParameters.unflattened(weights), verify: [.all])
    if let targetDType = NativeWisp21Precision.mlxDType(for: contract.runtimeScaleDType) {
      _ = try NativeWisp21Precision.castFloatingParameters(in: model, to: targetDType)
    }
    eval(model)
    return MTPDrafterContext(
      configuration: ModelConfiguration(directory: directory, defaultPrompt: ""),
      model: model
    )
  }
}

// MARK: - Pure-FA Arbitrary-Offset Token-LCP Prefix Cache

/// A request-owned handoff. Only the verified shifted prompt survives a generation.
final class NativeWisp21DraftPrefill {
  private var retained: [KVCache]?
  private(set) var captured: [KVCache]?

  init(retained: [KVCache]?) { self.retained = retained }
  func take() -> [KVCache]? {
    defer { retained = nil }
    return retained
  }
  func capture(_ layers: [KVCache], promptCount: Int) {
    guard promptCount > 1, !layers.isEmpty,
      layers.allSatisfy({ $0.isTrimmable && $0.offset == promptCount }) else { return }
    let snapshot = layers.map { $0.copy() }
    guard snapshot.allSatisfy({ $0.trim(1) == 1 && $0.offset == promptCount - 1 }) else { return }
    captured = snapshot
  }
}

/// Dedicated Pure Full-Attention arbitrary-offset token-LCP prefix cache for Wisp-2.1
/// (`specs/orvlet-engine-wisp21-eagle3.md`, Section 5).
///
/// Completely isolated from chat `NativePromptReuse` and hybrid `NativeHybridFIMPrefixCache`.
/// Because Wisp-2.1 has zero Gated DeltaNet layers, KV rollback to any arbitrary token prefix `lcp`
/// is O(1) via `KVCache.trim(...)`. Enforces `minReuseLCP = 16` when `promptTokens.count >= 32`
/// (else `1`) so tiny coincidental prefix matches never drag KV buckets or perturb FP32 ties.
final class NativeWisp21PrefixCache: @unchecked Sendable {
  static let defaultMinReuseLCP = 16
  static let longPromptThreshold = 32

  struct Admission: Sendable {
    fileprivate let startedAt: UInt64
  }

  struct Taken {
    let cache: [KVCache]
    let reusedTokens: Int
    let draftCache: [KVCache]?
    let retainedTaps: MLXArray?
  }

  struct Stats: Sendable, Equatable {
    let retainedTokens: Int
    let requests: Int
    let hits: Int
    let misses: Int
    let reusedTokens: Int
    let promptTokens: Int
    let lastReusedTokens: Int
  }

  private struct Entry {
    let key: String
    let tokens: [Int]
    let cache: [KVCache]
    let draftCache: [KVCache]?
    let retainedTaps: MLXArray?
    let lease: NativeMemoryLease?
  }

  private struct Staged {
    let key: String
    let tokens: [Int]
    let cache: [KVCache]
    let draftCache: [KVCache]?
    let retainedTaps: MLXArray?
  }

  let minReuseLCP: Int

  private let lock = NSLock()
  private var entry: Entry?
  private var staged: Staged?
  private var pendingAdmission: Admission?
  private var generation: UInt64 = 0
  private var clearedAt: UInt64 = 0
  private var requests = 0
  private var hits = 0
  private var misses = 0
  private var reusedTokensTotal = 0
  private var promptTokensTotal = 0
  private var lastReused = 0

  init(minReuseLCP: Int = defaultMinReuseLCP) {
    self.minReuseLCP = max(1, minReuseLCP)
  }

  var stats: Stats {
    lock.withLock {
      Stats(
        retainedTokens: entry?.tokens.count ?? 0,
        requests: requests,
        hits: hits,
        misses: misses,
        reusedTokens: reusedTokensTotal,
        promptTokens: promptTokensTotal,
        lastReusedTokens: lastReused
      )
    }
  }

  func begin() -> Admission {
    lock.withLock {
      generation &+= 1
      let admission = Admission(startedAt: generation)
      pendingAdmission = admission
      staged = nil
      lastReused = 0
      return admission
    }
  }

  /// Claims the live Pure-FA KV cache trimmed in O(1) to the exact longest common token prefix
  /// `lcp` strictly shorter than `promptTokens.count` (leaving at least 1 suffix token for logits
  /// and tap emission), enforcing `minReuseLCP` for prompts with at least 32 tokens.
  func take(
    admission: Admission,
    key: String,
    promptTokens: [Int],
    requireTaps: Bool,
    hiddenLeaseBytes: Int = NativeMTPPromptReusePlan.leaseBytes()
  ) -> Taken? {
    lock.withLock {
      guard pendingAdmission?.startedAt == admission.startedAt, !promptTokens.isEmpty else {
        return nil
      }
      let current = entry
      entry = nil
      requests += 1
      promptTokensTotal += promptTokens.count

      guard let current, current.key == key, !current.cache.isEmpty, !current.tokens.isEmpty,
        current.cache.allSatisfy({ $0.isTrimmable })
      else {
        misses += 1
        return nil
      }

      guard let minOffset = current.cache.map(\.offset).min(), minOffset > 0 else {
        misses += 1
        return nil
      }

      let rawLCP = Self.longestCommonPrefix(current.tokens, promptTokens)
      let requiredMin = promptTokens.count >= Self.longPromptThreshold ? minReuseLCP : 1
      let lcp = min(rawLCP, min(minOffset, promptTokens.count - 1))
      guard lcp >= requiredMin else {
        misses += 1
        return nil
      }

      // Exact token-identity verification.
      guard Array(current.tokens.prefix(lcp)) == Array(promptTokens.prefix(lcp)) else {
        misses += 1
        return nil
      }

      var slicedTaps: MLXArray? = nil
      if requireTaps {
        guard let retained = current.retainedTaps,
          retained.ndim == 3,
          retained.dim(0) == 1,
          retained.dim(1) >= lcp,
          retained.dim(2) > 0
        else {
          misses += 1
          return nil
        }
        let estimatedBytes = retained.dim(0) * lcp * retained.dim(2) * max(1, retained.dtype.size)
        guard estimatedBytes <= hiddenLeaseBytes else {
          misses += 1
          return nil
        }
        slicedTaps = retained[0..., 0 ..< lcp, 0...]
      }

      // O(1) Pure-FA KV rollback to `lcp`.
      for layer in current.cache {
        let excess = layer.offset - lcp
        if excess > 0 {
          let trimmed = layer.trim(excess)
          guard trimmed == excess, layer.offset == lcp else {
            misses += 1
            return nil
          }
        }
      }

      hits += 1
      reusedTokensTotal += lcp
      lastReused = lcp
      let draftCache = current.draftCache.flatMap { layers -> [KVCache]? in
        let offset = lcp - 1
        guard !layers.isEmpty, layers.allSatisfy({ $0.isTrimmable && $0.offset >= offset }) else { return nil }
        for layer in layers {
          let excess = layer.offset - offset
          if excess > 0 && layer.trim(excess) != excess { return nil }
        }
        return layers
      }
      return Taken(cache: current.cache, reusedTokens: lcp, draftCache: draftCache, retainedTaps: slicedTaps)
    }
  }

  /// Stages a completed or cancelled prompt's Pure-FA KV cache (rewound to `promptTokens.count`)
  /// and its `[1, L, 3*H]` tap tensor for commitment after the generation finishes.
  @discardableResult
  func stage(
    admission: Admission,
    key: String,
    promptTokens: [Int],
    cache: [KVCache],
    retainedTaps: MLXArray?,
    draftCache: [KVCache]? = nil
  ) -> Bool {
    guard !promptTokens.isEmpty, !cache.isEmpty,
      cache.allSatisfy({ $0.isTrimmable && $0.offset >= promptTokens.count })
    else { return false }

    for layer in cache {
      let excess = layer.offset - promptTokens.count
      if excess > 0 {
        let trimmed = layer.trim(excess)
        guard trimmed == excess, layer.offset == promptTokens.count else { return false }
      }
    }

    let trimmedTaps: MLXArray?
    if let retainedTaps, retainedTaps.ndim == 3, retainedTaps.dim(1) >= promptTokens.count {
      trimmedTaps = retainedTaps[0..., 0 ..< promptTokens.count, 0...]
    } else {
      trimmedTaps = nil
    }

    return lock.withLock {
      guard pendingAdmission?.startedAt == admission.startedAt,
        admission.startedAt > clearedAt
      else { return false }
      staged = Staged(
        key: key,
        tokens: promptTokens,
        cache: cache,
        draftCache: draftCache?.allSatisfy({ $0.offset == promptTokens.count - 1 }) == true ? draftCache : nil,
        retainedTaps: trimmedTaps
      )
      return true
    }
  }

  @discardableResult
  func commit(reserve: ((_ tokens: Int, _ overheadBytes: UInt64) throws -> NativeMemoryLease)? = nil) -> Bool {
    let claimed: (Staged, UInt64)? = lock.withLock {
      guard let pending = staged else { return nil }
      staged = nil
      pendingAdmission = nil
      return (pending, generation)
    }
    guard let (pending, ticket) = claimed else { return false }
    let tapBytes: UInt64 = pending.retainedTaps.map {
      UInt64(max(0, $0.size)) * UInt64(max(1, $0.dtype.size))
    } ?? 0
    let draftBytes = (pending.draftCache ?? []).flatMap { $0.state }.reduce(UInt64(0)) {
      $0 + UInt64($1.size) * UInt64($1.dtype.size)
    }
    let lease: NativeMemoryLease?
    if let reserve {
      guard let granted = try? reserve(pending.tokens.count, tapBytes + draftBytes) else { return false }
      lease = granted
    } else {
      lease = nil
    }
    return lock.withLock {
      guard generation == ticket else { return false }
      entry = Entry(
        key: pending.key,
        tokens: pending.tokens,
        cache: pending.cache,
        draftCache: pending.draftCache,
        retainedTaps: pending.retainedTaps,
        lease: lease
      )
      return true
    }
  }

  func discardRunning() {
    lock.withLock {
      generation &+= 1
      staged = nil
      pendingAdmission = nil
    }
  }

  @discardableResult
  func clear() -> (cleared: Int, tokens: Int) {
    lock.withLock {
      clearedAt = generation &+ 1
      generation = clearedAt
      staged = nil
      pendingAdmission = nil
      guard let current = entry else { return (0, 0) }
      let count = current.tokens.count
      entry = nil
      return (1, count)
    }
  }

  func takeForWipe() -> (cleared: Int, tokens: Int, removed: [[KVCache]], inUse: Bool) {
    lock.withLock {
      clearedAt = generation &+ 1
      generation = clearedAt
      let active = pendingAdmission != nil
      staged = nil
      pendingAdmission = nil
      guard let current = entry else { return (0, 0, [], active) }
      entry = nil
      return (1, current.tokens.count, [current.cache + (current.draftCache ?? [])], active)
    }
  }

  @discardableResult
  func releaseForMemoryPressure(level: EngineMemoryPressureLevel) -> (cleared: Int, bytes: UInt64) {
    switch level {
    case .normal:
      return (0, 0)
    case .warning, .critical:
      return lock.withLock {
        clearedAt = generation &+ 1
        generation = clearedAt
        staged = nil
        pendingAdmission = nil
        guard let current = entry else { return (0, 0) }
        let bytes = current.lease?.bytes ?? 0
        entry = nil
        return (1, bytes)
      }
    }
  }

  static func longestCommonPrefix(_ a: [Int], _ b: [Int]) -> Int {
    let limit = min(a.count, b.count)
    var i = 0
    while i < limit && a[i] == b[i] {
      i += 1
    }
    return i
  }
}

/// Prompt boundary adapter that pairs `NativeWisp21Qwen2TargetModel` with `NativeWisp21PrefixCache`
/// so delta tokens past `reusedPositions` are evaluated with `mtpEmitFlagKey = true` and
/// concatenated onto `retainedTaps` into `[1, promptTokens.count, 3 * H]`.
final class NativeWisp21PrefixBoundary:
  Module, LanguageModel, OrvletRowBatchTarget, OrvletMTPQwenTargetSource,
  SpeculativeCacheRewindModel, OrvletMTPPromptHiddenOnAnySchedule
{
  let base: any LanguageModel
  let promptTokens: [Int]
  let reusedPositions: Int
  let retainedTaps: MLXArray?
  let emitTaps: Bool
  private(set) var capturedTaps: MLXArray?

  var orvletUnwrappedTarget: any LanguageModel { base }
  var orvletEmitsPromptHiddenOnAnySchedule: Bool { true }
  var maximumNativeTargetCacheRewind: Int {
    (base as? any SpeculativeCacheRewindModel)?.maximumNativeTargetCacheRewind ?? 3
  }

  init(
    _ base: any LanguageModel,
    promptTokens: [Int],
    reusedPositions: Int,
    retainedTaps: MLXArray?,
    emitTaps: Bool = true
  ) {
    self.base = base
    self.promptTokens = promptTokens
    self.reusedPositions = max(0, min(reusedPositions, max(0, promptTokens.count - 1)))
    self.retainedTaps = retainedTaps
    self.emitTaps = emitTaps
    super.init()
  }

  func prepare(
    _ input: LMInput,
    cache: [KVCache],
    state: LMOutput.State?,
    prefill: PrefillParameters
  ) throws -> PrepareResult {
    let total = input.text.tokens.size
    let start = reusedPositions
    guard start < total else {
      return .tokens(input.text)
    }

    let deltaText = start > 0 ? input.text[start...] : input.text
    let deltaCount = total - start
    let stepSize = max(1, prefill.resolvedStepSize())

    var carried = state ?? LMOutput.State()
    if emitTaps {
      carried[mtpEmitFlagKey] = true
    }

    var tapParts: [MLXArray] = []
    if emitTaps, start > 0, let retainedTaps, retainedTaps.ndim == 3, retainedTaps.dim(1) == start {
      tapParts.append(retainedTaps)
    }

    var offset = 0
    var lastResult: LMOutput?
    while offset < deltaCount {
      try Task.checkCancellation()
      let count = min(stepSize, deltaCount - offset)
      let slice = deltaText[text: .newAxis, offset ..< (offset + count)]
      let result = base(slice, cache: cache.isEmpty ? nil : cache, state: carried)
      carried = result.state ?? carried
      if emitTaps, let rows = result.state?[mtpLastHiddenStatesKey], rows.ndim == 3, rows.dim(1) >= count {
        tapParts.append(rows[0..., 0 ..< count, 0...])
      }
      offset += count
      lastResult = result
      if offset < deltaCount {
        asyncEval(cache)
      }
      prefill.progress?(start + offset, total)
    }

    guard let finalResult = lastResult else {
      return .tokens(input.text)
    }
    var outState = finalResult.state ?? LMOutput.State()
    if emitTaps {
      let assembledCount = tapParts.reduce(0) { $0 + $1.dim(1) }
      if assembledCount == total {
        let fullTaps = tapParts.count == 1 ? tapParts[0] : concatenated(tapParts, axis: 1)
        capturedTaps = fullTaps
        outState[mtpEmitFlagKey] = true
        outState[mtpLastHiddenStatesKey] = fullTaps
        if outState[mtpSharedKVStatesKey] == nil {
          outState[mtpSharedKVStatesKey] = [:]
          outState[mtpSharedKVSourceIndicesKey] = [:]
        }
      }
    }
    return .logits(LMOutput(logits: finalResult.logits, state: outState))
  }

  func callAsFunction(_ input: LMInput.Text, cache: [KVCache]?, state: LMOutput.State?) -> LMOutput {
    base(input, cache: cache, state: state)
  }

  func newCache(parameters: GenerateParameters?) throws -> [KVCache] {
    try base.newCache(parameters: parameters)
  }

  func orvletMTPEmbeddingAndHead() -> (Embedding, Linear?)? {
    (base as? any OrvletMTPQwenTargetSource)?.orvletMTPEmbeddingAndHead()
  }
}
