// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Architecture follows GLM-4V-MoE (`mlx_vlm/models/glm4v_moe`).

import Foundation
import MLX
import MLXLLM
import MLXLMCommon
import MLXNN
import MLXVLM

// MARK: - Configuration

struct NativeGlm4vMoeConfiguration: Codable, Sendable {
  struct TextConfiguration: Codable, Sendable {
    let modelType: String
    let vocabSize: Int
    let hiddenSize: Int
    let intermediateSize: Int
    let maxPositionEmbeddings: Int
    let moeIntermediateSize: Int
    let normTopkProb: Bool
    let attentionHeads: Int
    let nGroup: Int
    let headDim: Int
    let topkGroup: Int
    let nSharedExperts: Int?
    let nRoutedExperts: Int?
    let routedScalingFactor: Float
    let numExpertsPerTok: Int
    let firstKDenseReplace: Int
    let hiddenLayers: Int
    let kvHeads: Int
    let rmsNormEps: Float
    let attentionBias: Bool
    let tieWordEmbeddings: Bool
    let scoringFunc: String
    let topkMethod: String
    let ropeParameters: Glm4vConfiguration.RopeParameters

    fileprivate init(from decoder: Decoder, topContainer top: KeyedDecodingContainer<AnyCodingKey>) throws {
      let c = try decoder.container(keyedBy: AnyCodingKey.self)
      modelType = try c.decodeIfPresent(String.self, forKey: AnyCodingKey("model_type")) ?? "glm4v_moe_text"
      hiddenSize = try c.decode(Int.self, forKey: AnyCodingKey("hidden_size"))
      hiddenLayers = try c.decode(Int.self, forKey: AnyCodingKey("num_hidden_layers"))
      intermediateSize = try c.decodeIfPresent(Int.self, forKey: AnyCodingKey("intermediate_size"))
        ?? (hiddenSize * 4)
      moeIntermediateSize = try c.decodeIfPresent(Int.self, forKey: AnyCodingKey("moe_intermediate_size"))
        ?? intermediateSize
      maxPositionEmbeddings = try c.decodeIfPresent(Int.self, forKey: AnyCodingKey("max_position_embeddings"))
        ?? 65_536
      normTopkProb = try c.decodeIfPresent(Bool.self, forKey: AnyCodingKey("norm_topk_prob")) ?? true
      attentionHeads = try c.decode(Int.self, forKey: AnyCodingKey("num_attention_heads"))
      kvHeads = try c.decodeIfPresent(Int.self, forKey: AnyCodingKey("num_key_value_heads")) ?? attentionHeads
      let explicitHeadDim = try c.decodeIfPresent(Int.self, forKey: AnyCodingKey("head_dim"))
      headDim = (explicitHeadDim ?? 0) > 0 ? explicitHeadDim! : max(1, hiddenSize / attentionHeads)
      nGroup = try c.decodeIfPresent(Int.self, forKey: AnyCodingKey("n_group")) ?? 1
      topkGroup = try c.decodeIfPresent(Int.self, forKey: AnyCodingKey("topk_group")) ?? 1
      nSharedExperts = try c.decodeIfPresent(Int.self, forKey: AnyCodingKey("n_shared_experts"))
      nRoutedExperts = try c.decodeIfPresent(Int.self, forKey: AnyCodingKey("n_routed_experts"))
      routedScalingFactor = try c.decodeIfPresent(Float.self, forKey: AnyCodingKey("routed_scaling_factor")) ?? 1.0
      numExpertsPerTok = try c.decodeIfPresent(Int.self, forKey: AnyCodingKey("num_experts_per_tok")) ?? 1
      firstKDenseReplace = try c.decodeIfPresent(Int.self, forKey: AnyCodingKey("first_k_dense_replace")) ?? 0
      rmsNormEps = try c.decodeIfPresent(Float.self, forKey: AnyCodingKey("rms_norm_eps")) ?? 1e-5
      attentionBias = try c.decodeIfPresent(Bool.self, forKey: AnyCodingKey("attention_bias")) ?? false
      tieWordEmbeddings = try c.decodeIfPresent(Bool.self, forKey: AnyCodingKey("tie_word_embeddings"))
        ?? (try top.decodeIfPresent(Bool.self, forKey: AnyCodingKey("tie_word_embeddings")))
        ?? false
      scoringFunc = try c.decodeIfPresent(String.self, forKey: AnyCodingKey("scoring_func")) ?? "sigmoid"
      topkMethod = try c.decodeIfPresent(String.self, forKey: AnyCodingKey("topk_method")) ?? "noaux_tc"

      if let vocab = try c.decodeIfPresent(Int.self, forKey: AnyCodingKey("vocab_size")) {
        vocabSize = vocab
      } else {
        vocabSize = try top.decodeIfPresent(Int.self, forKey: AnyCodingKey("vocab_size")) ?? 151_552
      }

      if let rope = try c.decodeIfPresent(
        Glm4vConfiguration.RopeParameters.self, forKey: AnyCodingKey("rope_parameters"))
      {
        ropeParameters = rope
      } else if let rope = try c.decodeIfPresent(
        Glm4vConfiguration.RopeParameters.self, forKey: AnyCodingKey("rope_scaling"))
      {
        let theta = try c.decodeIfPresent(Float.self, forKey: AnyCodingKey("rope_theta")) ?? rope.ropeTheta
        let partial = try c.decodeIfPresent(Float.self, forKey: AnyCodingKey("partial_rotary_factor"))
          ?? rope.partialRotaryFactor
        ropeParameters = Glm4vConfiguration.RopeParameters(
          mropeSection: rope.mropeSection, partialRotaryFactor: partial, ropeTheta: theta)
      } else {
        ropeParameters = try Glm4vConfiguration.RopeParameters(from: decoder)
      }

      guard hiddenSize > 0, hiddenLayers > 0, attentionHeads > 0, kvHeads > 0, headDim > 0, vocabSize > 0,
        attentionHeads.isMultiple(of: kvHeads), rmsNormEps > 0,
        ropeParameters.mropeSection.count == 3
      else {
        throw CoreFailure(code: "invalid_input", message: "GLM-4V-MoE text configuration geometry is invalid.")
      }
      if let routed = nRoutedExperts, hiddenLayers > firstKDenseReplace {
        guard routed > 0, numExpertsPerTok > 0, numExpertsPerTok <= routed,
          nGroup > 0, routed.isMultiple(of: nGroup), topkGroup > 0, topkGroup <= nGroup,
          topkMethod == "noaux_tc", scoringFunc == "sigmoid"
        else {
          throw CoreFailure(code: "invalid_input", message: "GLM-4V-MoE routing configuration is invalid.")
        }
      }
    }

    fileprivate var ropeConfigurationForEmbedding: Glm4vConfiguration.TextConfiguration {
      Glm4vConfiguration.TextConfiguration(
        hiddenSize: hiddenSize,
        hiddenLayers: hiddenLayers,
        intermediateSize: intermediateSize,
        attentionHeads: attentionHeads,
        kvHeads: kvHeads,
        headDim: headDim,
        vocabularySize: vocabSize,
        ropeParameters: ropeParameters,
        rmsNormEps: rmsNormEps,
        attentionBias: attentionBias,
        tieWordEmbeddings: tieWordEmbeddings
      )
    }
  }

  let textConfiguration: TextConfiguration
  let visionConfiguration: Glm4vConfiguration.VisionConfiguration
  let baseConfiguration: Glm4vConfiguration.BaseConfiguration

  init(from decoder: Decoder) throws {
    let top = try decoder.container(keyedBy: AnyCodingKey.self)
    let textDecoder = try top.superDecoder(forKey: AnyCodingKey("text_config"))
    textConfiguration = try TextConfiguration(from: textDecoder, topContainer: top)
    visionConfiguration = try top.decode(
      Glm4vConfiguration.VisionConfiguration.self, forKey: AnyCodingKey("vision_config"))
    baseConfiguration = try Glm4vConfiguration.BaseConfiguration(
      from: decoder, textVocabularySize: textConfiguration.vocabSize, defaultModelType: "glm4v_moe")
  }
}

// MARK: - MoE & Text Decoder

private final class Glm4vMoeTextAttention: Module {
  let heads: Int
  let kvHeads: Int
  let headDim: Int
  let scale: Float

  @ModuleInfo(key: "q_proj") var wq: Linear
  @ModuleInfo(key: "k_proj") var wk: Linear
  @ModuleInfo(key: "v_proj") var wv: Linear
  @ModuleInfo(key: "o_proj") var wo: Linear

  init(_ args: NativeGlm4vMoeConfiguration.TextConfiguration) {
    heads = args.attentionHeads
    kvHeads = args.kvHeads
    headDim = args.headDim
    scale = pow(Float(headDim), -0.5)
    _wq.wrappedValue = Linear(args.hiddenSize, heads * headDim, bias: args.attentionBias)
    _wk.wrappedValue = Linear(args.hiddenSize, kvHeads * headDim, bias: args.attentionBias)
    _wv.wrappedValue = Linear(args.hiddenSize, kvHeads * headDim, bias: args.attentionBias)
    _wo.wrappedValue = Linear(heads * headDim, args.hiddenSize, bias: false)
  }

  /// Sectioned half-split M-RoPE (`style="sectioned_half_split"` in `glm4v_moe/language.py`):
  /// `[mropeFreqs, mropeFreqs]` paired with non-interleaved `rotateHalf`.
  private static func applyHalfSplitMRoPE(
    q: MLXArray, k: MLXArray, cos: MLXArray, sin: MLXArray
  ) -> (MLXArray, MLXArray) {
    let cosB = cos[0..., .newAxis, 0..., 0...]
    let sinB = sin[0..., .newAxis, 0..., 0...]
    let rotaryDim = cosB.dim(-1)
    let qRot = q[.ellipsis, ..<rotaryDim]
    let qPass = q[.ellipsis, rotaryDim...]
    let kRot = k[.ellipsis, ..<rotaryDim]
    let kPass = k[.ellipsis, rotaryDim...]

    let qEmbed = (qRot * cosB) + (Glm4vHelpers.rotateHalf(qRot) * sinB)
    let kEmbed = (kRot * cosB) + (Glm4vHelpers.rotateHalf(kRot) * sinB)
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
    let (batch, length) = (x.dim(0), x.dim(1))
    var queries = wq(x).reshaped(batch, length, heads, headDim).transposed(0, 2, 1, 3)
    var keys = wk(x).reshaped(batch, length, kvHeads, headDim).transposed(0, 2, 1, 3)
    let values = wv(x).reshaped(batch, length, kvHeads, headDim).transposed(0, 2, 1, 3)

    let (cos, sin) = positionEmbeddings
    (queries, keys) = Self.applyHalfSplitMRoPE(q: queries, k: keys, cos: cos, sin: sin)

    let output = attentionWithCacheUpdate(
      queries: queries, keys: keys, values: values, cache: cache, scale: scale, mask: mask
    )
    .transposed(0, 2, 1, 3)
    .reshaped(batch, length, -1)

    return wo(output)
  }
}

private final class Glm4vMoeMLP: Module, UnaryLayer {
  @ModuleInfo(key: "gate_proj") var gate: Linear
  @ModuleInfo(key: "up_proj") var up: Linear
  @ModuleInfo(key: "down_proj") var down: Linear

  init(hiddenSize: Int, intermediateSize: Int) {
    _gate.wrappedValue = Linear(hiddenSize, intermediateSize, bias: false)
    _up.wrappedValue = Linear(hiddenSize, intermediateSize, bias: false)
    _down.wrappedValue = Linear(intermediateSize, hiddenSize, bias: false)
  }

  func callAsFunction(_ x: MLXArray) -> MLXArray {
    down(silu(gate(x)) * up(x))
  }
}

private final class Glm4vMoeGate: Module {
  let topK: Int
  let normTopkProb: Bool
  let nRoutedExperts: Int
  let routedScalingFactor: Float
  let nGroup: Int
  let topkGroup: Int

  @ParameterInfo(key: "weight") var weight: MLXArray
  @ParameterInfo(key: "e_score_correction_bias") var eScoreCorrectionBias: MLXArray

  init(_ args: NativeGlm4vMoeConfiguration.TextConfiguration) {
    let routed = args.nRoutedExperts ?? 1
    topK = args.numExpertsPerTok
    normTopkProb = args.normTopkProb
    nRoutedExperts = routed
    routedScalingFactor = args.routedScalingFactor
    nGroup = args.nGroup
    topkGroup = args.topkGroup
    _weight.wrappedValue = MLXArray.zeros([routed, args.hiddenSize])
    _eScoreCorrectionBias.wrappedValue = MLXArray.zeros([routed])
    super.init()
  }

  func callAsFunction(_ x: MLXArray) -> (MLXArray, MLXArray) {
    let originalScores = sigmoid(matmul(x, weight.T).asType(.float32))
    var scores = originalScores + eScoreCorrectionBias.asType(.float32)

    if nGroup > 1 {
      scores = unflatten(scores, axis: -1, shape: [nGroup, -1])
      let groupScores = top(scores, k: 2, axis: -1).sum(axis: -1, keepDims: true)
      let dropGroups = nGroup - topkGroup
      if dropGroups > 0 {
        let dropIdx = argPartition(groupScores, kth: dropGroups - 1, axis: -2)[.ellipsis, ..<dropGroups, 0...]
        scores = putAlong(scores, stopGradient(dropIdx), values: MLXArray(Float(0.0)), axis: -2)
      }
      scores = flattened(scores, start: -2, end: -1)
    }

    let inds = argPartition(-scores, kth: topK - 1, axis: -1)[.ellipsis, ..<topK]
    var chosen = takeAlong(originalScores, inds, axis: -1)
    if topK > 1 && normTopkProb {
      let denominator = chosen.sum(axis: -1, keepDims: true)
      chosen = chosen / denominator
    }
    chosen = chosen * routedScalingFactor
    return (inds, chosen)
  }
}

private final class Glm4vMoeMoE: Module, UnaryLayer {
  let gate: Glm4vMoeGate
  @ModuleInfo(key: "switch_mlp") var switchMLP: SwitchGLU
  @ModuleInfo(key: "shared_experts") var sharedExperts: Glm4vMoeMLP?

  init(_ args: NativeGlm4vMoeConfiguration.TextConfiguration) {
    let routed = args.nRoutedExperts ?? 1
    gate = Glm4vMoeGate(args)
    _switchMLP.wrappedValue = SwitchGLU(
      inputDims: args.hiddenSize,
      hiddenDims: args.moeIntermediateSize,
      numExperts: routed
    )
    if let shared = args.nSharedExperts, shared > 0 {
      _sharedExperts.wrappedValue = Glm4vMoeMLP(
        hiddenSize: args.hiddenSize,
        intermediateSize: args.moeIntermediateSize * shared
      )
    }
    super.init()
  }

  func callAsFunction(_ x: MLXArray) -> MLXArray {
    let (inds, scores) = gate(x)
    var y = switchMLP(x, inds)
    y = weightedExpertSum(y, scores).asType(y.dtype)
    if let sharedExperts {
      y = y + sharedExperts(x)
    }
    return y
  }
}

private final class Glm4vMoeDecoderLayer: Module {
  @ModuleInfo(key: "self_attn") var selfAttn: Glm4vMoeTextAttention
  let mlp: UnaryLayer
  @ModuleInfo(key: "input_layernorm") var inputLayerNorm: RMSNorm
  @ModuleInfo(key: "post_attention_layernorm") var postAttentionLayerNorm: RMSNorm

  init(_ args: NativeGlm4vMoeConfiguration.TextConfiguration, layerIndex: Int) {
    _selfAttn.wrappedValue = Glm4vMoeTextAttention(args)
    mlp = (args.nRoutedExperts != nil && layerIndex >= args.firstKDenseReplace)
      ? Glm4vMoeMoE(args)
      : Glm4vMoeMLP(hiddenSize: args.hiddenSize, intermediateSize: args.intermediateSize)
    _inputLayerNorm.wrappedValue = RMSNorm(dimensions: args.hiddenSize, eps: args.rmsNormEps)
    _postAttentionLayerNorm.wrappedValue = RMSNorm(dimensions: args.hiddenSize, eps: args.rmsNormEps)
  }

  func callAsFunction(
    _ x: MLXArray,
    mask: MLXFast.ScaledDotProductAttentionMaskMode,
    cache: KVCache?,
    positionEmbeddings: (MLXArray, MLXArray)
  ) -> MLXArray {
    let h = x + selfAttn(inputLayerNorm(x), mask: mask, cache: cache, positionEmbeddings: positionEmbeddings)
    return h + mlp(postAttentionLayerNorm(h))
  }
}

final class Glm4vMoeTextModel: Module {
  @ModuleInfo(key: "embed_tokens") var embedTokens: Embedding
  fileprivate let layers: [Glm4vMoeDecoderLayer]
  @ModuleInfo var norm: RMSNorm
  private let rotaryEmb: Glm4vRotaryEmbedding

  init(_ args: NativeGlm4vMoeConfiguration.TextConfiguration) {
    _embedTokens.wrappedValue = Embedding(embeddingCount: args.vocabSize, dimensions: args.hiddenSize)
    layers = (0..<args.hiddenLayers).map { Glm4vMoeDecoderLayer(args, layerIndex: $0) }
    norm = RMSNorm(dimensions: args.hiddenSize, eps: args.rmsNormEps)
    rotaryEmb = Glm4vRotaryEmbedding(args.ropeConfigurationForEmbedding)
  }

  func callAsFunction(
    _ inputs: MLXArray?,
    cache: [KVCache]? = nil,
    inputEmbedding: MLXArray? = nil,
    positionIds: MLXArray? = nil
  ) -> MLXArray {
    var h = inputEmbedding ?? embedTokens(inputs!)
    if inputEmbedding != nil {
      h = h.asType(norm.weight.dtype)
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

final class Glm4vMoeLanguageModel: Module, KVCacheDimensionProvider {
  @ModuleInfo var model: Glm4vMoeTextModel
  @ModuleInfo(key: "lm_head") var lmHead: Linear?
  var kvHeads: [Int]

  init(_ args: NativeGlm4vMoeConfiguration.TextConfiguration) {
    model = Glm4vMoeTextModel(args)
    if !args.tieWordEmbeddings {
      _lmHead.wrappedValue = Linear(args.hiddenSize, args.vocabSize, bias: false)
    }
    kvHeads = Array(repeating: args.kvHeads, count: args.hiddenLayers)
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

// MARK: - Top-level GLM-4V-MoE VLM

final class NativeGlm4vMoeVLM: Module, VLMModel, KVCacheDimensionProvider, LoRAModel {
  @ModuleInfo(key: "vision_tower") private var visionModel: Glm4vVisionModel
  @ModuleInfo(key: "language_model") var languageModel: Glm4vMoeLanguageModel

  let config: NativeGlm4vMoeConfiguration
  var vocabularySize: Int { config.baseConfiguration.vocabularySize }
  var kvHeads: [Int] { languageModel.kvHeads }
  var loraLayers: [Module] { languageModel.model.layers }

  var toolCallFormat: ToolCallFormat? { .glm4 }
  var reasoningConfig: ReasoningConfig? { .thinkTagsWithEnableThinking }

  init(_ config: NativeGlm4vMoeConfiguration) {
    self.config = config
    // Vision blocks inside `glm4v_moe` use 1e-6 RMSNorm matching `glm4v_moe/vision.py`.
    _visionModel.wrappedValue = Glm4vVisionModel(config.visionConfiguration, blockNormEps: 1e-6)
    _languageModel.wrappedValue = Glm4vMoeLanguageModel(config.textConfiguration)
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
      model: "Glm4vMoe", key: glm4vRopeDeltasKey, cacheOffset: cacheOffset,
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
      "Glm4vMoe cannot continue a warm prompt cache without \(glm4vRopeDeltasKey.id)"
    )
    return languageModel(input.tokens, cache: cache, state: state)
  }

  func sanitize(weights: [String: MLXArray]) -> [String: MLXArray] {
    var transformed = [String: MLXArray]()
    for (key, value) in weights {
      var k = key
      if !k.hasPrefix("vision_tower.") && k.contains("visual") {
        if k.hasPrefix("model.visual.") {
          k = "vision_tower." + String(k.dropFirst("model.visual.".count))
        } else {
          k = k.replacingOccurrences(of: "visual", with: "vision_tower")
        }
      }
      if k.hasPrefix("model.language_model.") {
        k = "language_model.model." + String(k.dropFirst("model.language_model.".count))
      }
      if k.hasPrefix("lm_head.") {
        k = "language_model.lm_head." + String(k.dropFirst("lm_head.".count))
      }
      if config.textConfiguration.tieWordEmbeddings && k.hasPrefix("language_model.lm_head.") {
        continue
      }
      if k.contains("rotary_emb.inv_freq")
        || k.hasPrefix("language_model.model.layers.\(config.textConfiguration.hiddenLayers).")
      {
        continue
      }
      transformed[k] = value
    }

    if let routed = config.textConfiguration.nRoutedExperts, routed > 0 {
      for layerIndex in 0..<config.textConfiguration.hiddenLayers {
        let prefix = "language_model.model.layers.\(layerIndex)"
        for proj in ["gate_proj", "down_proj", "up_proj"] {
          for suffix in ["weight", "scales", "biases", "weight_global_scale"] {
            let probe = "\(prefix).mlp.experts.0.\(proj).\(suffix)"
            guard transformed[probe] != nil else { continue }
            var stackedExperts = [MLXArray]()
            stackedExperts.reserveCapacity(routed)
            var complete = true
            for expertIndex in 0..<routed {
              let expertKey = "\(prefix).mlp.experts.\(expertIndex).\(proj).\(suffix)"
              guard let tensor = transformed[expertKey] else {
                complete = false
                break
              }
              stackedExperts.append(tensor)
            }
            guard complete else { continue }
            for expertIndex in 0..<routed {
              transformed.removeValue(forKey: "\(prefix).mlp.experts.\(expertIndex).\(proj).\(suffix)")
            }
            transformed["\(prefix).mlp.switch_mlp.\(proj).\(suffix)"] = stacked(stackedExperts)
          }
        }
      }
    }

    return visionModel.sanitize(weights: transformed)
  }
}

// MARK: - Registration & Processor Routing

private struct NativeGlm4vMoeProcessorLoadingResolver: VLMProcessorLoadingResolver {
  func fallbackProcessorConfiguration(for context: VLMProcessorLoadingContext) throws -> VLMProcessorConfiguration? {
    guard context.modelType == "glm4v_moe" else { return nil }
    let root = (try? JSONSerialization.jsonObject(with: context.configurationData) as? [String: Any]) ?? [:]
    let vision = root["vision_config"] as? [String: Any] ?? [:]
    let payload: [String: Any] = [
      "size": ["shortest_edge": 12_544, "longest_edge": 9_633_792],
      "do_rescale": true,
      "patch_size": (vision["patch_size"] as? Int) ?? 14,
      "temporal_patch_size": (vision["temporal_patch_size"] as? Int) ?? 2,
      "merge_size": (vision["spatial_merge_size"] as? Int) ?? 2,
      "image_mean": [0.48145466, 0.4578275, 0.40821073],
      "image_std": [0.26862954, 0.26130258, 0.27577711],
    ]
    return VLMProcessorConfiguration(
      data: try JSONSerialization.data(withJSONObject: payload),
      processorType: "Glm46VMoEProcessor"
    )
  }

  func processorType(
    for context: VLMProcessorLoadingContext, declaredProcessorType: String?
  ) throws -> String? {
    guard context.modelType == "glm4v_moe" else { return nil }
    return declaredProcessorType ?? "Glm46VMoEProcessor"
  }
}

enum NativeGlm4vMoeArchitectureRegistration {
  private static let registration = Task {
    if await !VLMTypeRegistry.shared.contains("glm4v_moe") {
      await VLMTypeRegistry.shared.registerModelType("glm4v_moe") { data in
        NativeGlm4vMoeVLM(try JSONDecoder.json5().decode(NativeGlm4vMoeConfiguration.self, from: data))
      }
    }
    for processorName in ["Glm46VMoEProcessor", "Glm4VMoEProcessor", "Glm4vMoeProcessor"] {
      await VLMProcessorTypeRegistry.shared.registerProcessorType(processorName) { data, tokenizer in
        GlmOcrProcessor(try JSONDecoder().decode(GlmOcrProcessorConfiguration.self, from: data), tokenizer: tokenizer)
      }
    }
    VLMProcessorLoadingRegistry.shared.register(NativeGlm4vMoeProcessorLoadingResolver())
  }

  static func register() async { await registration.value }
}
