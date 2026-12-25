// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import MLXLLM
import MLXLMCommon
import MLXNN

struct NativeGlmDSAConfiguration {
  let base: NativeGLM4MoELiteConfiguration
  let indexHeads: Int
  let indexWidth: Int
  let absorbed: Bool
  let blockFP8: Bool
  let topK: Int
  let indexers: [String]

  static func schedule(_ config: [String: Any], layers: Int) throws -> [String] {
    let next = config["num_nextn_predict_layers"] as? Int ?? 0
    guard (1...4096).contains(layers), (0...8).contains(next),
      let list = config["indexer_types"] as? [String],
      list.count == layers || list.count == layers + next, list.first == "full",
      list.allSatisfy({ $0 == "full" || $0 == "shared" })
    else { throw NativeGlm5NextContract.invalid("Invalid GLM DSA indexer schedule.") }
    return Array(list.prefix(layers))
  }

  init(data: Data) throws {
    guard var json = try JSONSerialization.jsonObject(with: data) as? [String: Any],
      json["model_type"] as? String == "glm_moe_dsa",
      let rope = json["rope_parameters"] as? [String: Any], rope["rope_type"] as? String == "default",
      let theta = rope["rope_theta"] as? Double, theta.isFinite, theta > 0,
      json["rope_interleave"] as? Bool == true, json["indexer_rope_interleave"] as? Bool == true,
      let heads = json["index_n_heads"] as? Int, (1...4096).contains(heads),
      let width = json["index_head_dim"] as? Int, (1...4096).contains(width),
      let k = json["index_topk"] as? Int, (1...1_048_576).contains(k)
    else { throw NativeGlm5NextContract.invalid("Unsupported GLM DSA indexer or rotary configuration.") }
    json["rope_theta"] = theta
    base = try JSONDecoder().decode(NativeGLM4MoELiteConfiguration.self, from: JSONSerialization.data(withJSONObject: json))
    absorbed = json["quantization"] is [String: Any]
    let q = json["quantization_config"] as? [String: Any]
    blockFP8 = q?["quant_method"] as? String == "fp8"
    if blockFP8, q?["fmt"] as? String != "e4m3" || q?["weight_block_size"] as? [Int] != [128, 128] {
      throw NativeGlm5NextContract.invalid("Unsupported GLM DSA FP8 block format.")
    }
    let c = base
    guard [c.hiddenSize, c.vocabularySize, c.intermediateSize, c.moeIntermediateSize, c.kvLoraRank,
      c.qLoraRank ?? 0, c.qkNopeHeadDim, c.vHeadDim, c.attentionHeads, c.nRoutedExperts ?? 0,
      c.nSharedExperts ?? 0].allSatisfy({ (1...1_048_576).contains($0) }),
      c.qkRopeHeadDim > 0, c.qkRopeHeadDim <= width, c.qkRopeHeadDim.isMultiple(of: 2),
      c.attentionHeads == c.kvHeads, c.nGroup == 1, c.topkGroup == 1,
      c.numExpertsPerTok > 0, c.numExpertsPerTok <= c.nRoutedExperts!,
      c.moeLayerFreq == 1, (1...4096).contains(c.hiddenLayers), (0...8).contains(c.numNextnPredictLayers), (0...c.hiddenLayers).contains(c.firstKDenseReplace),
      c.topkMethod == "noaux_tc", c.scoringFunc == "sigmoid", !c.tieWordEmbeddings,
      c.rmsNormEps.isFinite, c.rmsNormEps > 0, c.routedScalingFactor.isFinite
    else { throw NativeGlm5NextContract.invalid("Unsupported GLM DSA decoder geometry.") }
    indexers = try Self.schedule(json, layers: c.hiddenLayers)
    if let mlps = json["mlp_layer_types"] as? [String],
      mlps != (0..<c.hiddenLayers).map({ $0 < c.firstKDenseReplace ? "dense" : "sparse" }) {
      throw NativeGlm5NextContract.invalid("Unsupported GLM DSA expert schedule.")
    }
    indexHeads = heads
    indexWidth = width
    topK = k
  }
}

final class NativeGlmDSAIndexer: Module {
  let config: NativeGlmDSAConfiguration
  @ModuleInfo(key: "wq_b") var query: Linear
  @ModuleInfo(key: "wk") var key: Linear
  @ModuleInfo(key: "k_norm") var norm: LayerNorm
  @ModuleInfo(key: "weights_proj") var weights: Linear

  init(_ c: NativeGlmDSAConfiguration) {
    config = c
    _query.wrappedValue = Linear(c.base.qLoraRank!, c.indexHeads * c.indexWidth, bias: false)
    _key.wrappedValue = Linear(c.base.hiddenSize, c.indexWidth, bias: false)
    _norm.wrappedValue = LayerNorm(dimensions: c.indexWidth, eps: 1e-6)
    _weights.wrappedValue = Linear(c.base.hiddenSize, c.indexHeads, bias: false)
  }

  func rotated(_ x: MLXArray, offset: Int) -> MLXArray {
    MLXFast.RoPE(x, dimensions: config.base.qkRopeHeadDim, traditional: true,
      base: config.base.ropeTheta, scale: 1, offset: offset)
  }

  func keys(_ x: MLXArray, offset: Int) -> MLXArray {
    rotated(norm(key(x)).expandedDimensions(axis: 1), offset: offset)
  }

  /// Element budget bounding transient `[B, indexHeads, Q_tile, T]` indexer score matrices.
  static let indexerScoreElementBudget = 67_108_864

  func indices(_ x: MLXArray, residual: MLXArray, keys: MLXArray, visible: MLXArray, offset: Int) -> MLXArray {
    let q = query(residual).reshaped(x.dim(0), x.dim(1), config.indexHeads, config.indexWidth)
    let rotatedQ = rotated(q.transposed(0, 2, 1, 3), offset: offset)
    let scores = maximum(matmul(rotatedQ.asType(.float32), keys.asType(.float32).swappedAxes(-2, -1)), 0)
    let factors = weights(x).transposed(0, 2, 1).expandedDimensions(axis: -1).asType(.float32)
    let ranked = (scores * factors).sum(axis: 1, keepDims: true) / sqrt(Float(config.indexWidth * config.indexHeads))
    return argSort(-MLX.where(visible, ranked, MLXArray(-Float.infinity)), axis: -1)[.ellipsis, ..<min(config.topK, keys.dim(2))]
  }

  /// Query-tiled top-k indexer selection bounding transient causal visibility and score
  /// matrices to `Q_tile` rows instead of materializing a full `[B, 1, Q, T]` mask.
  func indices(_ x: MLXArray, residual: MLXArray, keys: MLXArray, offset: Int) -> MLXArray {
    let b = x.dim(0), t = x.dim(1), end = keys.dim(2)
    let k = min(config.topK, end)
    let q = query(residual).reshaped(b, t, config.indexHeads, config.indexWidth)
    let rotatedQ = rotated(q.transposed(0, 2, 1, 3), offset: offset).asType(.float32)
    let keysT = keys.asType(.float32).swappedAxes(-2, -1)
    let allFactors = weights(x).transposed(0, 2, 1).expandedDimensions(axis: -1).asType(.float32)
    let scale = sqrt(Float(config.indexWidth * config.indexHeads))
    let perQueryElements = max(1, b * config.indexHeads * end)
    let tile = max(1, min(t, Self.indexerScoreElementBudget / perQueryElements))
    let keyPositions = arange(end, dtype: .int32)[.newAxis, .newAxis, .newAxis, 0...]
    var outputs: [MLXArray] = []
    var start = 0
    while start < t {
      let stop = min(start + tile, t)
      let qTile = rotatedQ[0..., 0..., start..<stop, 0...]
      let fTile = allFactors[0..., 0..., start..<stop, 0...]
      let scores = maximum(matmul(qTile, keysT), 0)
      let ranked = (scores * fTile).sum(axis: 1, keepDims: true) / scale
      let qPositions = arange(offset + start, offset + stop, dtype: .int32)[.newAxis, .newAxis, 0..., .newAxis]
      let visible = keyPositions .<= qPositions
      let masked = MLX.where(visible, ranked, MLXArray(-Float.infinity))
      outputs.append(argSort(-masked, axis: -1)[.ellipsis, ..<k])
      start = stop
    }
    return outputs.count == 1 ? outputs[0] : concatenated(outputs, axis: 2)
  }
}

final class NativeGlmDSAAttention: Module {
  /// Element budget bounding transient sparse-gather attention tensors per query tile so working
  /// memory scales as `O(B * Q_tile * K)` independent of history length `T`.
  static let gatherElementBudget = 268_435_456

  let config: NativeGlmDSAConfiguration
  let layerIndex: Int
  let indexer: NativeGlmDSAIndexer?
  private(set) var indexerInvocationCount: Int = 0
  @ModuleInfo(key: "q_a_proj") var qA: Linear
  @ModuleInfo(key: "q_a_layernorm") var qNorm: RMSNorm
  @ModuleInfo(key: "q_b_proj") var qB: Linear
  @ModuleInfo(key: "kv_a_proj_with_mqa") var kvA: Linear
  @ModuleInfo(key: "kv_a_layernorm") var kvNorm: RMSNorm
  @ModuleInfo(key: "kv_b_proj") var kvB: Linear?
  @ModuleInfo(key: "embed_q") var embedQ: Module?
  @ModuleInfo(key: "unembed_out") var unembed: Module?
  @ModuleInfo(key: "o_proj") var out: Linear

  init(_ spec: NativeGlmDSAConfiguration, layer: Int) {
    config = spec
    layerIndex = layer
    let c = spec.base
    indexer = spec.indexers[layer] == "full" ? NativeGlmDSAIndexer(spec) : nil
    _qA.wrappedValue = Linear(c.hiddenSize, c.qLoraRank!, bias: c.attentionBias)
    _qNorm.wrappedValue = RMSNorm(dimensions: c.qLoraRank!, eps: c.rmsNormEps)
    _qB.wrappedValue = Linear(c.qLoraRank!, c.attentionHeads * (c.qkNopeHeadDim + c.qkRopeHeadDim), bias: false)
    _kvA.wrappedValue = Linear(c.hiddenSize, c.kvLoraRank + c.qkRopeHeadDim, bias: c.attentionBias)
    _kvNorm.wrappedValue = RMSNorm(dimensions: c.kvLoraRank, eps: c.rmsNormEps)
    if spec.absorbed {
      _embedQ.wrappedValue = NativeGLM4MoELiteMultiLinear(inputDims: c.qkNopeHeadDim, outputDims: c.kvLoraRank, numHeads: c.attentionHeads)
      _unembed.wrappedValue = NativeGLM4MoELiteMultiLinear(inputDims: c.kvLoraRank, outputDims: c.vHeadDim, numHeads: c.attentionHeads)
    } else {
      _kvB.wrappedValue = Linear(c.kvLoraRank, c.attentionHeads * (c.qkNopeHeadDim + c.vHeadDim), bias: false)
    }
    _out.wrappedValue = Linear(c.attentionHeads * c.vHeadDim, c.hiddenSize, bias: c.attentionBias)
  }

  /// Computes the query tile size bounding transient gathered KV and score tensors to
  /// `O(B * Q_tile * K)` regardless of full history length `T`.
  static func sparseGatherTileSize(
    batch: Int,
    queryLength: Int,
    selectedCount: Int,
    latentDim: Int,
    ropeDim: Int,
    attentionHeads: Int,
    expandedHeadDim: Int,
    absorbed: Bool,
    elementBudget: Int = gatherElementBudget
  ) -> Int {
    guard queryLength > 0 else { return 1 }
    let b = max(1, batch)
    let k = max(1, selectedCount)
    let perRowElements: Int
    if absorbed {
      perRowElements = b * k * max(1, latentDim + ropeDim + attentionHeads)
    } else {
      perRowElements = b * k * max(1, latentDim + ropeDim + attentionHeads * (expandedHeadDim + 1))
    }
    return max(1, min(queryLength, elementBudget / max(perRowElements, 1)))
  }

  private func projectMultiHead(_ module: Module, _ input: MLXArray) -> MLXArray {
    if let linear = module as? NativeGLM4MoELiteMultiLinear { return linear(input) }
    return (module as! NativeGLM4MoELiteQuantizedMultiLinear)(input)
  }

  /// Bounded tiled sparse gather over `K <= topK` selected history rows per query tile.
  /// Never materializes a dense `[B, 1, Q, T]` Boolean mask or `[B, H, Q, T]` score matrix.
  /// Expects distinct indices per query row (as produced by `NativeGlmDSAIndexer.indices`).
  private func tiledSparseGatherAttention(
    qNope: MLXArray,
    qRope: MLXArray,
    latent: MLXArray,
    posKeys: MLXArray,
    selection: MLXArray,
    offset: Int,
    scaleDenom: Float,
    elementBudget: Int = gatherElementBudget
  ) -> MLXArray {
    let c = config.base
    let b = qNope.dim(0), h = c.attentionHeads, t = qNope.dim(2)
    let end = latent.dim(2)
    let indices3D = selection.ndim == 4 ? selection.squeezed(axis: 1) : selection
    let k = indices3D.dim(-1)
    let qLatent: MLXArray? = embedQ.map { projectMultiHead($0, qNope) }
    let flatLatent = latent.squeezed(axis: 1).reshaped(b * end, c.kvLoraRank)
    let flatPos = posKeys.squeezed(axis: 1).reshaped(b * end, c.qkRopeHeadDim)
    let batchOffsets = (arange(b, dtype: .int32) * MLXArray(Int32(end))).reshaped(b, 1)
    let tile = Self.sparseGatherTileSize(
      batch: b,
      queryLength: t,
      selectedCount: k,
      latentDim: c.kvLoraRank,
      ropeDim: c.qkRopeHeadDim,
      attentionHeads: h,
      expandedHeadDim: c.qkNopeHeadDim + c.vHeadDim,
      absorbed: embedQ != nil,
      elementBudget: elementBudget
    )
    var outputs: [MLXArray] = []
    var start = 0
    while start < t {
      let stop = min(start + tile, t)
      let rows = stop - start
      let idx = indices3D[0..., start..<stop, 0...].asType(.int32)
      let valid = (idx .>= MLXArray(Int32(0))) .&& (idx .< MLXArray(Int32(end)))
      let safe = MLX.where(valid, idx, MLXArray(Int32(0)))
      let flatIdx = (safe.reshaped(b, rows * k) + batchOffsets).reshaped(-1)
      let gatheredLatent = take(flatLatent, flatIdx, axis: 0).reshaped(b * rows, 1, k, c.kvLoraRank)
      let gatheredPos = take(flatPos, flatIdx, axis: 0).reshaped(b * rows, 1, k, c.qkRopeHeadDim)
      let qRopeTile = qRope[0..., 0..., start..<stop, 0...].transposed(0, 2, 1, 3).reshaped(b * rows, h, 1, c.qkRopeHeadDim)

      let content: MLXArray
      let tileValues: MLXArray
      if let qLatent {
        let qLatentTile = qLatent[0..., 0..., start..<stop, 0...].transposed(0, 2, 1, 3).reshaped(b * rows, h, 1, c.kvLoraRank)
        content = matmul(qLatentTile, gatheredLatent.swappedAxes(-1, -2))
        tileValues = gatheredLatent
      } else {
        let qNopeTile = qNope[0..., 0..., start..<stop, 0...].transposed(0, 2, 1, 3).reshaped(b * rows, h, 1, c.qkNopeHeadDim)
        let expanded = kvB!(gatheredLatent.squeezed(axis: 1))
          .reshaped(b * rows, k, h, c.qkNopeHeadDim + c.vHeadDim)
          .transposed(0, 2, 1, 3)
        content = matmul(qNopeTile, expanded[.ellipsis, ..<c.qkNopeHeadDim].swappedAxes(-1, -2))
        tileValues = expanded[.ellipsis, c.qkNopeHeadDim...]
      }

      let position = matmul(qRopeTile, gatheredPos.swappedAxes(-1, -2))
      let scores = (content + position) / scaleDenom
      let queryPos = (arange(rows, dtype: .int32) + MLXArray(Int32(offset + start))).reshaped(1, rows, 1)
      let allowed = (valid .&& (idx .<= queryPos)).reshaped(b * rows, 1, 1, k)
      let hasValid = allowed.any(axis: -1, keepDims: true)
      let maskedScores = MLX.where(allowed, scores, MLXArray(-Float.infinity).asType(scores.dtype))
      let safeScores = MLX.where(hasValid, maskedScores, MLXArray(Float(0)).asType(scores.dtype))
      let rawProbs = softmax(safeScores, axis: -1, precise: true)
      let probs = MLX.where(hasValid, rawProbs, MLXArray(Float(0)).asType(rawProbs.dtype))
      let ctxTile = matmul(probs, tileValues)
      outputs.append(ctxTile.reshaped(b, rows, h, -1).transposed(0, 2, 1, 3))
      start = stop
    }
    return outputs.count == 1 ? outputs[0] : concatenated(outputs, axis: 2)
  }

  func callAsFunction(
    _ x: MLXArray,
    cache: KVCache?,
    selection: inout MLXArray?,
    reusedSelection: MLXArray? = nil,
    selectionSink: ((_ layerIndex: Int, _ queryRange: Range<Int>, _ indices: MLXArray) -> Void)? = nil,
    sparseGatherElementBudget: Int = NativeGlmDSAAttention.gatherElementBudget
  ) -> MLXArray {
    let c = config.base, offset = cache?.offset ?? 0
    let b = x.dim(0), t = x.dim(1), end = offset + t
    let queryRange = offset ..< end
    func rotate(_ a: MLXArray) -> MLXArray {
      MLXFast.RoPE(a, dimensions: c.qkRopeHeadDim, traditional: true, base: c.ropeTheta, scale: 1, offset: offset)
    }
    let qr = qNorm(qA(x))
    let q = qB(qr).reshaped(b, t, c.attentionHeads, -1).transposed(0, 2, 1, 3)
    let kv = kvA(x).expandedDimensions(axis: 1)
    var latent = kvNorm(kv[.ellipsis, ..<c.kvLoraRank])
    var positional = rotate(kv[.ellipsis, c.kvLoraRank...])
    if let indexer, (reusedSelection == nil || cache != nil) {
      positional = concatenated([positional, indexer.keys(x, offset: offset)], axis: -1)
    }
    if let cache { (latent, positional) = cache.update(keys: latent, values: positional) }
    if let reusedSelection {
      selection = reusedSelection
    } else if let indexer {
      if end > config.topK {
        indexerInvocationCount += 1
        selection = indexer.indices(
          x, residual: qr, keys: positional[.ellipsis, c.qkRopeHeadDim...], offset: offset)
      } else {
        selection = nil
      }
    }
    if let selectionSink, let activeSelection = selection {
      selectionSink(layerIndex, queryRange, activeSelection)
    }
    let posKeys = positional[.ellipsis, ..<c.qkRopeHeadDim]
    let qNope = q[.ellipsis, ..<c.qkNopeHeadDim]
    let qRope = rotate(q[.ellipsis, c.qkNopeHeadDim...])
    let scaleDenom = sqrt(Float(q.dim(-1)))

    var context: MLXArray
    if let activeSelection = selection {
      context = tiledSparseGatherAttention(
        qNope: qNope,
        qRope: qRope,
        latent: latent,
        posKeys: posKeys,
        selection: activeSelection,
        offset: offset,
        scaleDenom: scaleDenom,
        elementBudget: sparseGatherElementBudget
      )
    } else {
      let visible = arange(end)[.newAxis, .newAxis, .newAxis, 0...] .<= arange(offset, end)[.newAxis, .newAxis, 0..., .newAxis]
      let content: MLXArray, values: MLXArray
      if let embedQ {
        content = matmul(projectMultiHead(embedQ, qNope), latent.swappedAxes(-1, -2))
        values = latent
      } else {
        let expanded = kvB!(latent.squeezed(axis: 1)).reshaped(b, -1, c.attentionHeads, c.qkNopeHeadDim + c.vHeadDim).transposed(0, 2, 1, 3)
        content = matmul(qNope, expanded[.ellipsis, ..<c.qkNopeHeadDim].swappedAxes(-1, -2))
        values = expanded[.ellipsis, c.qkNopeHeadDim...]
      }
      let position = matmul(qRope, posKeys.swappedAxes(-1, -2))
      let scores = (content + position) / scaleDenom
      let probs = softmax(MLX.where(visible, scores, MLXArray(-Float.infinity).asType(scores.dtype)), axis: -1, precise: true)
      context = matmul(probs, values)
    }
    if let unembed { context = projectMultiHead(unembed, context) }
    return out(context.transposed(0, 2, 1, 3).reshaped(b, t, -1))
  }
}

final class NativeGlmDSABlock: Module {
  @ModuleInfo(key: "self_attn") var attention: NativeGlmDSAAttention
  @ModuleInfo(key: "input_layernorm") var inputNorm: RMSNorm
  @ModuleInfo(key: "post_attention_layernorm") var postNorm: RMSNorm
  let mlp: UnaryLayer

  init(_ config: NativeGlmDSAConfiguration, layer: Int) {
    let c = config.base
    _attention.wrappedValue = NativeGlmDSAAttention(config, layer: layer)
    _inputNorm.wrappedValue = RMSNorm(dimensions: c.hiddenSize, eps: c.rmsNormEps)
    _postNorm.wrappedValue = RMSNorm(dimensions: c.hiddenSize, eps: c.rmsNormEps)
    mlp = layer < c.firstKDenseReplace ? NativeGLM4MoELiteMLP(c) : NativeGLM4MoELiteMoE(c)
  }

  func callAsFunction(
    _ x: MLXArray,
    cache: KVCache?,
    selection: inout MLXArray?,
    reusedSelection: MLXArray? = nil,
    selectionSink: ((_ layerIndex: Int, _ queryRange: Range<Int>, _ indices: MLXArray) -> Void)? = nil
  ) -> MLXArray {
    let h = x + attention(
      inputNorm(x),
      cache: cache,
      selection: &selection,
      reusedSelection: reusedSelection,
      selectionSink: selectionSink
    )
    return h + mlp(postNorm(h))
  }
}

final class NativeGlmDSAText: Module {
  @ModuleInfo(key: "embed_tokens") var embedding: Embedding
  let layers: [NativeGlmDSABlock]
  let norm: RMSNorm

  init(_ c: NativeGlmDSAConfiguration) {
    _embedding.wrappedValue = Embedding(embeddingCount: c.base.vocabularySize, dimensions: c.base.hiddenSize)
    layers = c.indexers.indices.map { NativeGlmDSABlock(c, layer: $0) }
    norm = RMSNorm(dimensions: c.base.hiddenSize, eps: c.base.rmsNormEps)
  }
}

final class NativeGlmDSAModel: Module, LLMModel {
  let config: NativeGlmDSAConfiguration
  let model: NativeGlmDSAText
  @ModuleInfo(key: "lm_head") var head: Linear
  var loraLayers: [Module] { model.layers }
  var toolCallFormat: ToolCallFormat? { .glm4 }

  init(_ c: NativeGlmDSAConfiguration) {
    config = c
    model = NativeGlmDSAText(c)
    _head.wrappedValue = Linear(c.base.hiddenSize, c.base.vocabularySize, bias: false)
    super.init()
    train(false)
  }

  func newCache(parameters: GenerateParameters?) throws -> [KVCache] { model.layers.map { _ in KVCacheSimple() } }

  func forward(
    _ inputs: MLXArray,
    cache: [KVCache]?,
    reusedSelections: ((_ layerIndex: Int, _ queryRange: Range<Int>) -> MLXArray?)? = nil,
    selectionSink: ((_ layerIndex: Int, _ queryRange: Range<Int>, _ indices: MLXArray) -> Void)? = nil
  ) -> MLXArray {
    let ids = inputs.ndim == 1 ? inputs.expandedDimensions(axis: 0) : inputs
    var hidden = model.embedding(ids)
    var selection: MLXArray?
    for (i, layer) in model.layers.enumerated() {
      let offset = cache?[i].offset ?? 0
      let queryRange = offset ..< (offset + ids.dim(1))
      let reused = reusedSelections?(i, queryRange)
      hidden = layer(
        hidden,
        cache: cache?[i],
        selection: &selection,
        reusedSelection: reused,
        selectionSink: selectionSink
      )
    }
    return head(model.norm(hidden))
  }

  func callAsFunction(_ inputs: MLXArray, cache: [KVCache]?) -> MLXArray {
    forward(inputs, cache: cache, reusedSelections: nil, selectionSink: nil)
  }

  func sanitize(weights: [String: MLXArray]) -> [String: MLXArray] {
    let c = config.base
    var result = weights
    for idx in c.hiddenLayers..<(c.hiddenLayers + c.numNextnPredictLayers) {
      result = result.filter { !$0.key.hasPrefix("model.layers.\(idx).") }
    }
    for layer in c.firstKDenseReplace..<c.hiddenLayers {
      NativeGlmExpertWeights.stack(&result, stem: "model.layers.\(layer).mlp", count: c.nRoutedExperts!)
    }
    if config.blockFP8 {
      // The pinned sanitize hook cannot throw. An extra key reaches strict
      // Module.update and carries the admission error back to the loader.
      do { try NativeGlmDSAFP8.install(weights: result, model: self) }
      catch { result["invalid_glm_fp8_\(error)"] = MLXArray(0) }
    }
    return result
  }
}
