// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import MLXLLM
import MLXLMCommon
import MLXNN

// MARK: - Configuration

/// Decodes the text-trunk geometry needed by Wisp-2's 1-layer full-attention MTP predictor from
/// either nested (`text_config`) or flat `qwen3_5` `config.json`.
struct NativeWisp2MTPTextConfiguration: Decodable, Sendable {
  let hiddenSize: Int
  let intermediateSize: Int
  let attentionHeads: Int
  let kvHeads: Int
  let headDim: Int
  let rmsNormEps: Float
  let vocabularySize: Int
  let ropeTheta: Float
  let partialRotaryFactor: Float
  let maxPositionEmbeddings: Int
  let attentionBias: Bool
  let mtpNumHiddenLayers: Int
  let mtpUseDedicatedEmbeddings: Bool
  let ropeScaling: [String: StringOrNumber]?

  private enum RootKeys: String, CodingKey {
    case textConfig = "text_config"
    case llmConfig = "llm_config"
  }

  private enum CodingKeys: String, CodingKey {
    case hiddenSize = "hidden_size"
    case intermediateSize = "intermediate_size"
    case attentionHeads = "num_attention_heads"
    case kvHeads = "num_key_value_heads"
    case headDim = "head_dim"
    case rmsNormEps = "rms_norm_eps"
    case vocabularySize = "vocab_size"
    case ropeTheta = "rope_theta"
    case partialRotaryFactor = "partial_rotary_factor"
    case maxPositionEmbeddings = "max_position_embeddings"
    case attentionBias = "attention_bias"
    case mtpNumHiddenLayers = "mtp_num_hidden_layers"
    case mtpUseDedicatedEmbeddings = "mtp_use_dedicated_embeddings"
    case ropeParameters = "rope_parameters"
    case ropeScaling = "rope_scaling"
  }

  init(from decoder: Decoder) throws {
    let root = try decoder.container(keyedBy: RootKeys.self)
    let container: KeyedDecodingContainer<CodingKeys>
    if root.contains(.textConfig) {
      container = try root.nestedContainer(keyedBy: CodingKeys.self, forKey: .textConfig)
    } else if root.contains(.llmConfig) {
      container = try root.nestedContainer(keyedBy: CodingKeys.self, forKey: .llmConfig)
    } else {
      container = try decoder.container(keyedBy: CodingKeys.self)
    }

    let hiddenSize = try container.decodeIfPresent(Int.self, forKey: .hiddenSize) ?? 1024
    let attentionHeads = try container.decodeIfPresent(Int.self, forKey: .attentionHeads) ?? 8
    let kvHeads = try container.decodeIfPresent(Int.self, forKey: .kvHeads) ?? 2
    let headDim = try container.decodeIfPresent(Int.self, forKey: .headDim) ?? (hiddenSize / max(1, attentionHeads))

    self.hiddenSize = hiddenSize
    self.intermediateSize = try container.decodeIfPresent(Int.self, forKey: .intermediateSize) ?? 3584
    self.attentionHeads = attentionHeads
    self.kvHeads = kvHeads
    self.headDim = headDim
    self.rmsNormEps = try container.decodeIfPresent(Float.self, forKey: .rmsNormEps) ?? 1e-6
    self.vocabularySize = try container.decodeIfPresent(Int.self, forKey: .vocabularySize) ?? 248_320
    self.maxPositionEmbeddings = try container.decodeIfPresent(Int.self, forKey: .maxPositionEmbeddings) ?? 262_144
    self.attentionBias = try container.decodeIfPresent(Bool.self, forKey: .attentionBias) ?? false
    self.mtpNumHiddenLayers = max(1, try container.decodeIfPresent(Int.self, forKey: .mtpNumHiddenLayers) ?? 1)
    self.mtpUseDedicatedEmbeddings = try container.decodeIfPresent(Bool.self, forKey: .mtpUseDedicatedEmbeddings) ?? false

    if var ropeParameters = try container.decodeIfPresent([String: StringOrNumber].self, forKey: .ropeParameters) {
      if ropeParameters["type"] == nil, let ropeType = ropeParameters["rope_type"] {
        ropeParameters["type"] = ropeType
      }
      self.ropeTheta = ropeParameters["rope_theta"]?.asFloat() ?? 10_000_000.0
      self.partialRotaryFactor = ropeParameters["partial_rotary_factor"]?.asFloat() ?? 0.25
      self.ropeScaling = ropeParameters
    } else {
      self.ropeTheta = try container.decodeIfPresent(Float.self, forKey: .ropeTheta) ?? 10_000_000.0
      self.partialRotaryFactor = try container.decodeIfPresent(Float.self, forKey: .partialRotaryFactor) ?? 0.25
      self.ropeScaling = try container.decodeIfPresent([String: StringOrNumber].self, forKey: .ropeScaling)
    }
  }
}

// MARK: - Predictor Modules

private final class NativeWisp2MTPSwiGLU: Module {
  @ModuleInfo(key: "gate_proj") var gateProj: Linear
  @ModuleInfo(key: "up_proj") var upProj: Linear
  @ModuleInfo(key: "down_proj") var downProj: Linear

  init(dimensions: Int, hiddenDimensions: Int) {
    _gateProj.wrappedValue = Linear(dimensions, hiddenDimensions, bias: false)
    _upProj.wrappedValue = Linear(dimensions, hiddenDimensions, bias: false)
    _downProj.wrappedValue = Linear(hiddenDimensions, dimensions, bias: false)
    super.init()
  }

  func callAsFunction(_ x: MLXArray) -> MLXArray {
    downProj(silu(gateProj(x)) * upProj(x))
  }
}

private final class NativeWisp2MTPAttention: Module {
  let attentionHeads: Int
  let kvHeads: Int
  let scale: Float

  @ModuleInfo(key: "q_proj") var qProj: Linear
  @ModuleInfo(key: "k_proj") var kProj: Linear
  @ModuleInfo(key: "v_proj") var vProj: Linear
  @ModuleInfo(key: "o_proj") var oProj: Linear
  @ModuleInfo(key: "q_norm") var qNorm: RMSNorm
  @ModuleInfo(key: "k_norm") var kNorm: RMSNorm

  let rope: RoPELayer

  init(_ args: NativeWisp2MTPTextConfiguration) {
    self.attentionHeads = args.attentionHeads
    self.kvHeads = args.kvHeads
    self.scale = pow(Float(args.headDim), -0.5)

    _qProj.wrappedValue = Linear(args.hiddenSize, args.attentionHeads * args.headDim * 2, bias: args.attentionBias)
    _kProj.wrappedValue = Linear(args.hiddenSize, args.kvHeads * args.headDim, bias: args.attentionBias)
    _vProj.wrappedValue = Linear(args.hiddenSize, args.kvHeads * args.headDim, bias: args.attentionBias)
    _oProj.wrappedValue = Linear(args.attentionHeads * args.headDim, args.hiddenSize, bias: args.attentionBias)
    _qNorm.wrappedValue = RMSNorm(dimensions: args.headDim, eps: args.rmsNormEps)
    _kNorm.wrappedValue = RMSNorm(dimensions: args.headDim, eps: args.rmsNormEps)

    let ropeDims = max(1, Int(Float(args.headDim) * args.partialRotaryFactor))
    self.rope = initializeRope(
      dims: ropeDims,
      base: args.ropeTheta,
      traditional: false,
      scalingConfig: args.ropeScaling,
      maxPositionEmbeddings: args.maxPositionEmbeddings
    )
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

    let qSplit = qProj(x).reshaped(batch, length, attentionHeads, -1).split(parts: 2, axis: -1)
    let gate = qSplit[1].reshaped(batch, length, -1)
    var queries = qNorm(qSplit[0]).transposed(0, 2, 1, 3)
    var keys = kNorm(kProj(x).reshaped(batch, length, kvHeads, -1)).transposed(0, 2, 1, 3)
    let values = vProj(x).reshaped(batch, length, kvHeads, -1).transposed(0, 2, 1, 3)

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
    let merged = attended.transposed(0, 2, 1, 3).reshaped(batch, length, -1)
    return oProj(merged * sigmoid(gate))
  }
}

private final class NativeWisp2MTPDecoderLayer: Module {
  @ModuleInfo(key: "self_attn") var selfAttn: NativeWisp2MTPAttention
  @ModuleInfo(key: "input_layernorm") var inputLayerNorm: RMSNorm
  @ModuleInfo(key: "post_attention_layernorm") var postAttentionLayerNorm: RMSNorm
  @ModuleInfo(key: "mlp") var mlp: NativeWisp2MTPSwiGLU

  init(_ args: NativeWisp2MTPTextConfiguration) {
    _selfAttn.wrappedValue = NativeWisp2MTPAttention(args)
    _inputLayerNorm.wrappedValue = RMSNorm(dimensions: args.hiddenSize, eps: args.rmsNormEps)
    _postAttentionLayerNorm.wrappedValue = RMSNorm(dimensions: args.hiddenSize, eps: args.rmsNormEps)
    _mlp.wrappedValue = NativeWisp2MTPSwiGLU(dimensions: args.hiddenSize, hiddenDimensions: args.intermediateSize)
    super.init()
  }

  func callAsFunction(
    _ x: MLXArray,
    mask: MLXFast.ScaledDotProductAttentionMaskMode,
    cache: KVCache?,
    positionOffset: Int
  ) -> MLXArray {
    let attended = selfAttn(inputLayerNorm(x), mask: mask, cache: cache, positionOffset: positionOffset)
    let residual = x + attended
    return residual + mlp(postAttentionLayerNorm(residual))
  }
}

private final class NativeWisp2MTPPredictor: Module {
  @ModuleInfo(key: "embed_tokens") var embedTokens: Embedding?
  @ModuleInfo(key: "fc") var fc: Linear
  @ModuleInfo(key: "layers") var layers: [NativeWisp2MTPDecoderLayer]
  @ModuleInfo(key: "norm") var norm: RMSNorm
  @ModuleInfo(key: "pre_fc_norm_embedding") var preFCNormEmbedding: RMSNorm
  @ModuleInfo(key: "pre_fc_norm_hidden") var preFCNormHidden: RMSNorm

  init(_ args: NativeWisp2MTPTextConfiguration, layerCount: Int) {
    if args.mtpUseDedicatedEmbeddings {
      _embedTokens.wrappedValue = Embedding(embeddingCount: args.vocabularySize, dimensions: args.hiddenSize)
    }
    _fc.wrappedValue = Linear(args.hiddenSize * 2, args.hiddenSize, bias: false)
    _layers.wrappedValue = (0 ..< max(1, layerCount)).map { _ in NativeWisp2MTPDecoderLayer(args) }
    _norm.wrappedValue = RMSNorm(dimensions: args.hiddenSize, eps: args.rmsNormEps)
    _preFCNormEmbedding.wrappedValue = RMSNorm(dimensions: args.hiddenSize, eps: args.rmsNormEps)
    _preFCNormHidden.wrappedValue = RMSNorm(dimensions: args.hiddenSize, eps: args.rmsNormEps)
    super.init()
  }

  func newCache() -> [KVCache] {
    layers.map { _ in KVCacheSimple() }
  }

  func callAsFunction(
    inputsEmbeds: MLXArray,
    hiddenStates previousHidden: MLXArray,
    cache: [KVCache],
    positionOffset: Int
  ) -> MLXArray {
    var hiddenStates = concatenated(
      [preFCNormEmbedding(inputsEmbeds), preFCNormHidden(previousHidden)], axis: -1)
    hiddenStates = fc(hiddenStates)
    precondition(cache.count == layers.count, "Wisp-2 MTP cache/layer count mismatch")
    for (layer, layerCache) in zip(layers, cache) {
      let mask = createAttentionMask(h: hiddenStates, cache: layerCache)
      hiddenStates = layer(hiddenStates, mask: mask, cache: layerCache, positionOffset: positionOffset)
    }
    return norm(hiddenStates)
  }
}

// MARK: - Wisp-2 Drafter Model

/// Non-`Module` holder for `d2t` and the cached sliced draft head so `Module`'s `Mirror`-based
/// parameter traversal only discovers the genuine `mtp.*` weights loaded from `mtp.safetensors`.
private final class NativeWisp2D2TState: @unchecked Sendable {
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

/// Native Swift MLX Wisp-2 MTP drafter (`specs/orvlet-engine-wisp2-mtp.md`).
///
/// Key invariants matching the Wisp-2 checkpoint and Python reference:
/// - Quantize-then-slice `d2t` draft head: slices `(weight, scales, biases)[d2t]` from the target's
///   tied `QuantizedEmbedding` (or untied `lm_head`) once per target identity and projects directly
///   to `draft_vocab_size` (65,536 instead of 248,320), mapping `argMax` lazily on GPU via `d2t`.
/// - RoPE origin strictly aligned with `mtp_kv.offset + 1` (shifted prompt starts at offset 1).
/// - PM-8 trim-and-replay: every commit trims all tentative draft KV slots and replays verified
///   tokens with the target's verified hidden rows.
final class NativeWisp2MTPDraftModel: Module, StatefulMTPDrafterModel {
  let configuration: NativeWisp2MTPTextConfiguration
  let contract: NativeWisp2MTPContract
  let preconvertedNorms: Bool
  private let d2tState: NativeWisp2D2TState
  var d2tArray: MLXArray { d2tState.d2tArray }

  /// Up to 3 draft candidates per verify round (block size 4), matching Qwen3.5's 3-token GDN rewind.
  let maximumBlockSize: Int? = 4
  let requiresSharedTargetKV = false
  let requiresPromptPrefill = true
  /// Target verifier decides every emitted token; greedy requests stay 100% token-identical.
  let requiresGreedySampling = false

  @ModuleInfo(key: "mtp") private var mtp: NativeWisp2MTPPredictor

  init(
    _ configuration: NativeWisp2MTPTextConfiguration,
    contract: NativeWisp2MTPContract,
    preconvertedNorms: Bool = true
  ) {
    self.configuration = configuration
    self.contract = contract
    self.preconvertedNorms = preconvertedNorms
    self.d2tState = NativeWisp2D2TState(tokens: contract.d2tTokens)
    _mtp.wrappedValue = NativeWisp2MTPPredictor(configuration, layerCount: contract.numMTPLayers)
    super.init()
  }

  func makeState(parameters: GenerateParameters?) -> MTPDrafterState {
    MTPDrafterState(cache: mtp.newCache())
  }

  func sanitize(weights: [String: MLXArray]) -> [String: MLXArray] {
    let normSuffixes = [
      "input_layernorm.weight",
      "post_attention_layernorm.weight",
      "self_attn.q_norm.weight",
      "self_attn.k_norm.weight",
      "pre_fc_norm_embedding.weight",
      "pre_fc_norm_hidden.weight",
    ]
    var output: [String: MLXArray] = [:]
    output.reserveCapacity(weights.count)
    for (rawKey, value) in weights {
      guard let key = NativeMTPModel.normalizedEmbeddedMTPName(rawKey) else { continue }
      if !preconvertedNorms, value.ndim == 1,
        key == "mtp.norm.weight" || normSuffixes.contains(where: { key.hasSuffix($0) })
      {
        output[key] = value + 1
      } else {
        output[key] = value
      }
    }
    return output
  }

  /// Computes `[B, S, draftVocabSize]` logits using the cached quantize-then-slice `d2t` head.
  func draftLogits(hidden: MLXArray, target: any LanguageModel) -> MLXArray {
    let (targetEmbedTokens, lmHead) = targetEmbeddingAndHead(target)
    return d2tState.slicedDraftHead(embedTokens: targetEmbedTokens, lmHead: lmHead).project(hidden)
  }

  /// Lazily picks the argmax over the `draft_vocab_size` shortlist and maps to target vocab IDs
  /// on GPU with zero host syncs. Returns `[B, 1]` int32.
  private func sampleDraftToken(hidden: MLXArray, target: any LanguageModel) -> MLXArray {
    let tail = hidden.dim(1) == 1 ? hidden : hidden[0..., (-1)..., 0...]
    let logits = draftLogits(hidden: tail, target: target)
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
    let inputEmbedding = mtp.embedTokens ?? targetEmbedTokens
    let prompt = normalizedBatch(promptTokens)
    let bonus = normalizedColumn(firstBonus)
    guard prompt.dim(-1) > 0 else { return }

    // Position i in the MTP cache sees (token_{i+1}, targetHidden_i) at RoPE position i + 1,
    // matching Wisp-2's `start_rope_pos == mtp_kv.offset + 1` invariant.
    let shifted = prompt.dim(1) > 1 ? concatenated([prompt[0..., 1...], bonus], axis: 1) : bonus
    let hidden = targetHidden[0..., ..<shifted.dim(1), 0...]
    let mtpHidden = mtp(
      inputsEmbeds: inputEmbedding(shifted),
      hiddenStates: hidden,
      cache: state.cache,
      positionOffset: 1
    )
    let last = mtpHidden[0..., (-1)..., 0...]
    state.nextPosition = shifted.dim(1)
    state.seedHidden = last
    state.seedToken = sampleDraftToken(hidden: last, target: target)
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
      target: target, lastToken: lastToken, lastHidden: lastHidden, sharedKV: sharedKV,
      positionDeltas: positionDeltas, queryOffset: queryOffset, blockSize: blockSize,
      state: &state, sampler: sampler)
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
    let inputEmbedding = mtp.embedTokens ?? targetEmbedTokens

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
        let nextHidden = mtp(
          inputsEmbeds: inputEmbedding(token),
          hiddenStates: hidden,
          cache: state.cache,
          positionOffset: state.nextPosition + 1
        )
        state.nextPosition += 1
        let nextToken = sampleDraftToken(hidden: nextHidden, target: target)
        tokens.append(nextToken)
        token = nextToken
        hidden = nextHidden
      }
    } else {
      state.seedToken = nil
      state.seedHidden = nil
      let count = blockSize - 1
      state.proposalAppended = count
      if state.nextPosition == 0 { state.nextPosition = queryOffset }
      for _ in 0 ..< count {
        let nextHidden = mtp(
          inputsEmbeds: inputEmbedding(token),
          hiddenStates: hidden,
          cache: state.cache,
          positionOffset: state.nextPosition + 1
        )
        state.nextPosition += 1
        let nextToken = sampleDraftToken(hidden: nextHidden, target: target)
        tokens.append(nextToken)
        token = nextToken
        hidden = nextHidden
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
    // PM-8 trim-and-replay: always discard every tentative draft slot from this round and replay
    // [accepted..., finalToken] paired with the target's verified hidden states.
    let trim = state.proposalAppended
    if trim > 0 {
      _ = trimPromptCache(state.cache, numTokens: trim)
      state.nextPosition -= trim
    }

    var tokenSlices: [MLXArray] = []
    var hiddenSlices: [MLXArray] = []
    if acceptedCount > 0 {
      tokenSlices.append(draftTokens[0..., 0 ..< acceptedCount])
      hiddenSlices.append(targetHidden[0..., 0 ..< acceptedCount, 0...])
    }
    tokenSlices.append(normalizedColumn(finalToken))
    hiddenSlices.append(targetHidden[0..., acceptedCount ..< (acceptedCount + 1), 0...])

    let committedTokens = tokenSlices.count == 1 ? tokenSlices[0] : concatenated(tokenSlices, axis: 1)
    let committedHidden = hiddenSlices.count == 1 ? hiddenSlices[0] : concatenated(hiddenSlices, axis: 1)
    let (targetEmbedTokens, _) = targetEmbeddingAndHead(target)
    let inputEmbedding = mtp.embedTokens ?? targetEmbedTokens

    let mtpHidden = mtp(
      inputsEmbeds: inputEmbedding(committedTokens),
      hiddenStates: committedHidden,
      cache: state.cache,
      positionOffset: state.nextPosition + 1
    )
    let last = mtpHidden[0..., (-1)..., 0...]
    state.nextPosition += committedTokens.dim(1)
    state.seedHidden = last
    state.seedToken = sampleDraftToken(hidden: last, target: target)
    state.proposalAppended = 0
  }

  private func normalizedBatch(_ tokens: MLXArray) -> MLXArray {
    tokens.ndim == 1 ? tokens[.newAxis, 0...] : tokens
  }

  private func normalizedColumn(_ tokens: MLXArray) -> MLXArray {
    switch tokens.ndim {
    case 0:
      return tokens.reshaped([1, 1])
    case 1:
      return tokens.reshaped([tokens.dim(0), 1])
    default:
      return tokens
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
    fatalError("NativeWisp2MTPDraftModel requires a Qwen3.5 target exposing OrvletMTPQwenTargetSource, got \(type(of: target))")
  }
}

// MARK: - Registration

enum NativeWisp2MTPRegistration {
  struct LoadContext: Sendable {
    let contract: NativeWisp2MTPContract
    let preconvertedNorms: Bool
  }

  @TaskLocal static var activeLoadContext: LoadContext?

  private static let registration = Task {
    await MTPDrafterTypeRegistry.shared.registerModelType(NativeWisp2MTPContract.drafterModelType) { data in
      guard let loadContext = NativeWisp2MTPRegistration.activeLoadContext else {
        throw CoreFailure(code: "provider_failure", message: "Wisp-2 MTP drafter loaded without a validated contract.")
      }
      let config = try JSONDecoder.json5().decode(NativeWisp2MTPTextConfiguration.self, from: data)
      return NativeWisp2MTPDraftModel(
        config, contract: loadContext.contract, preconvertedNorms: loadContext.preconvertedNorms)
    }
  }

  static func register() async {
    _ = await registration.value
  }
}

// MARK: - Sub-1B Hybrid FP32 Scale & Linear-Recurrence Promotion

extension NativeHybridPrecisionPolicy {
  struct PromotionSummary: Equatable, Sendable {
    let promotedScaleModules: Int
    let promotedRecurrenceParams: Int
  }

  /// Promotes affine `QuantizedLinear` / `QuantizedEmbedding` `scales` (and `biases`) and
  /// Gated DeltaNet decay parameters (`A_log`, `dt_bias`) inside `model` to `.float32`
  /// (`specs/orvlet-engine-wisp2-mtp.md`, Section 7).
  @discardableResult
  static func promoteQuantizedScalesAndRecurrenceToFP32(in model: Module) throws -> PromotionSummary {
    guard fp32ScalesEnabled else {
      return PromotionSummary(promotedScaleModules: 0, promotedRecurrenceParams: 0)
    }
    var updates: [String: MLXArray] = [:]
    var scaleModules = 0
    var recurrenceParams = 0

    for (path, module) in model.leafModules().flattened() {
      if let ql = module as? QuantizedLinear, ql.mode == .affine {
        var touched = false
        if ql.scales.dtype != .float32 {
          updates["\(path).scales"] = ql.scales.asType(.float32)
          touched = true
        }
        if let biases = ql.biases, biases.dtype != .float32 {
          updates["\(path).biases"] = biases.asType(.float32)
          touched = true
        }
        if touched { scaleModules += 1 }
      } else if let qe = module as? QuantizedEmbedding, qe.mode == .affine {
        var touched = false
        if qe.scales.dtype != .float32 {
          updates["\(path).scales"] = qe.scales.asType(.float32)
          touched = true
        }
        if let biases = qe.biases, biases.dtype != .float32 {
          updates["\(path).biases"] = biases.asType(.float32)
          touched = true
        }
        if touched { scaleModules += 1 }
      }
    }

    for (key, value) in model.parameters().flattened() {
      if isLinearRecurrenceFP32Parameter(key), value.dtype != .float32 {
        updates[key] = value.asType(.float32)
        recurrenceParams += 1
      }
    }

    if !updates.isEmpty {
      try model.update(parameters: ModuleParameters.unflattened(updates), verify: .none)
      eval(Array(updates.values))
    }
    return PromotionSummary(
      promotedScaleModules: scaleModules,
      promotedRecurrenceParams: recurrenceParams)
  }
}
