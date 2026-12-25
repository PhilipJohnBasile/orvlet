// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Port of modeling_maxwell_moe.py, copyright 2026 the Maxwell team (Apache-2.0).

import MLX
import MLXLMCommon
import MLXNN

struct MaxwellRotary {
  private let cosine: MLXArray
  private let sine: MLXArray

  init(_ config: MaxwellMoeConfiguration, positions: MLXArray, dtype: DType) {
    let dimensions = arange(0, config.headDim, step: 2, dtype: .float32)
    let frequencies = 1 / pow(MLXArray(config.ropeTheta), dimensions / Float(config.headDim))
    let angles = positions.asType(.float32).expandedDimensions(axis: -1) * frequencies
    let phases = concatenated([angles, angles], axis: -1)
    cosine = cos(phases).asType(dtype)
    sine = sin(phases).asType(dtype)
  }

  func apply(_ x: MLXArray) -> MLXArray {
    let half = x.dim(-1) / 2
    let rotated = concatenated([-x[.ellipsis, half...], x[.ellipsis, ..<half]], axis: -1)
    return x * cosine + rotated * sine
  }
}

private final class MaxwellBlockIndexer: Module {
  @ModuleInfo(key: "linear_q_proj") var queryProjection: Linear
  @ModuleInfo(key: "linear_k_proj") var keyProjection: Linear
  @ModuleInfo(key: "q_layernorm") var queryNorm: MaxwellRMSNorm?
  @ModuleInfo(key: "k_layernorm") var keyNorm: MaxwellRMSNorm?

  init(_ config: MaxwellMoeConfiguration) {
    _queryProjection.wrappedValue = Linear(config.hiddenSize, config.kvHeads * config.headDim, bias: false)
    _keyProjection.wrappedValue = Linear(config.hiddenSize, config.headDim, bias: false)
    _queryNorm.wrappedValue = config.qkLayernorm ? MaxwellRMSNorm(config.headDim, epsilon: config.rmsNormEps) : nil
    _keyNorm.wrappedValue = config.qkLayernorm ? MaxwellRMSNorm(config.headDim, epsilon: config.rmsNormEps) : nil
  }
}

final class MaxwellSparseAttention: Module {
  @ModuleInfo(key: "q_proj") var queryProjection: Linear
  @ModuleInfo(key: "k_proj") var keyProjection: Linear
  @ModuleInfo(key: "v_proj") var valueProjection: Linear
  @ModuleInfo(key: "o_proj") var outputProjection: Linear
  @ModuleInfo(key: "q_layernorm") var queryNorm: MaxwellRMSNorm?
  @ModuleInfo(key: "k_layernorm") var keyNorm: MaxwellRMSNorm?
  private let indexer: MaxwellBlockIndexer
  private let config: MaxwellMoeConfiguration
  private let scale: Float

  init(_ config: MaxwellMoeConfiguration) {
    self.config = config
    scale = 1 / Float(config.headDim).squareRoot()
    indexer = MaxwellBlockIndexer(config)
    _queryProjection.wrappedValue = Linear(config.hiddenSize, config.attentionHeads * config.headDim, bias: false)
    _keyProjection.wrappedValue = Linear(config.hiddenSize, config.kvHeads * config.headDim, bias: false)
    _valueProjection.wrappedValue = Linear(config.hiddenSize, config.kvHeads * config.headDim, bias: false)
    _outputProjection.wrappedValue = Linear(config.attentionHeads * config.headDim, config.hiddenSize, bias: false)
    _queryNorm.wrappedValue = config.qkLayernorm ? MaxwellRMSNorm(config.headDim, epsilon: config.rmsNormEps) : nil
    _keyNorm.wrappedValue = config.qkLayernorm ? MaxwellRMSNorm(config.headDim, epsilon: config.rmsNormEps) : nil
  }

  func callAsFunction(_ x: MLXArray, positions: MLXArray, rope: MaxwellRotary, cache: KVCache?) -> MLXArray {
    let batch = x.dim(0), length = x.dim(1), groups = config.kvHeads, width = config.headDim
    func project(_ linear: Linear, _ norm: MaxwellRMSNorm?, heads: Int) -> MLXArray {
      let projected = linear(x).reshaped([batch, length, heads, width])
      return rope.apply((norm?(projected) ?? projected).transposed(0, 2, 1, 3))
    }
    let query = project(queryProjection, queryNorm, heads: config.attentionHeads)
    let key = project(keyProjection, keyNorm, heads: groups)
    let indexQuery = project(indexer.queryProjection, indexer.queryNorm, heads: groups)
    let indexKey = project(indexer.keyProjection, indexer.keyNorm, heads: 1)
    // Pack one index row behind the main key heads. A single cache keeps serialization, trim,
    // copy, and the position cursor atomic across all three tensors without duplicating values.
    let packedKeys = concatenated([key, indexKey], axis: 1).transposed(0, 2, 1, 3)
      .reshaped([batch, 1, length, (groups + 1) * width])
    let packedValues = valueProjection(x).expandedDimensions(axis: 1)
    let (historyKeys, historyValues) = cache?.update(keys: packedKeys, values: packedValues) ?? (packedKeys, packedValues)
    let history = historyKeys.dim(2)
    let keys = historyKeys.reshaped([batch, history, groups + 1, width]).transposed(0, 2, 1, 3)
    let values = historyValues.reshaped([batch, history, groups, width]).transposed(0, 2, 1, 3)
    let indexKeys = keys[0..., groups..<(groups + 1), 0..., 0...]
    let mainKeys = keys[0..., ..<groups, 0..., 0...]
    let groupedQueries = query.reshaped([batch, groups, config.attentionHeads / groups, length, width])
      .transposed(0, 1, 3, 2, 4)

    var output: [MLXArray] = []
    // The reference's chunk size is an upper bound. Smaller gathers keep scratch bounded.
    let chunk = min(config.queryChunkSize, 8)
    let offset = history - length
    for start in stride(from: 0, to: length, by: chunk) {
      let range = start..<min(start + chunk, length)
      let queryPositions = positions[range]
      // Keys beyond this chunk's last query can never be selected, even during full prefill.
      let keyCount = offset + range.upperBound
      let blocks = routes(indexQuery[0..., 0..., range, 0...], indexKeys, queryPositions, keyCount: keyCount)
      let context = attend(groupedQueries[0..., 0..., range, 0..., 0...], mainKeys, values,
        blocks: blocks, positions: queryPositions)
      if length > chunk { eval(context) }
      output.append(context)
    }
    let joined = concatenated(output, axis: 2).transposed(0, 2, 1, 3, 4)
    return outputProjection(joined.reshaped([batch, length, config.attentionHeads * width]))
  }

  private func routes(_ queries: MLXArray, _ keys: MLXArray, _ positions: MLXArray, keyCount: Int) -> MLXArray {
    let batch = queries.dim(0), groups = queries.dim(1), count = queries.dim(2)
    let blockSize = config.blockSize
    let blockCount = (keyCount + blockSize - 1) / blockSize
    let current = positions.floorDivide(blockSize).reshaped([1, 1, count, 1])
    let prefix = arange(min(config.prefixBlocks, blockCount))
    let localCount = min(config.localBlocks, blockCount)
    let local = current + arange(1 - localCount, 1)
    let prefixBlocks = which(prefix .<= current, prefix, -1)
    let localBlocks = which(local .>= config.prefixBlocks, local, -1)
    let remoteCandidates = max(0, blockCount - config.prefixBlocks - config.localBlocks)
    let remoteCount = min(config.remoteBlocks, remoteCandidates)
    let prefixRoute = broadcast(prefixBlocks, to: [batch, groups, count, prefix.dim(0)])
    let localRoute = broadcast(localBlocks, to: [batch, groups, count, localCount])
    guard remoteCount > 0 else { return concatenated([prefixRoute, localRoute], axis: -1) }

    // Eligible blocks are complete, causal, past the prefix, and wholly before the local window.
    // Reduce each key tile immediately so raw token scores never span the whole history.
    let query = queries.asType(.float32)
    var blockScores: [MLXArray] = []
    let blocksPerTile = max(1, 8192 / blockSize)
    for start in stride(from: config.prefixBlocks, to: config.prefixBlocks + remoteCandidates, by: blocksPerTile) {
      let end = min(start + blocksPerTile, config.prefixBlocks + remoteCandidates)
      let key = keys[0..., 0..., (start * blockSize)..<(end * blockSize), 0...].asType(.float32)
      let scores = matmul(query, key.swappedAxes(-1, -2)) * scale
      let blockMax = scores.reshaped([batch, groups, count, end - start, blockSize]).max(axis: -1)
      if remoteCandidates > blocksPerTile { eval(blockMax) }
      blockScores.append(blockMax)
    }
    let candidates = arange(config.prefixBlocks, config.prefixBlocks + remoteCandidates)
    let eligible = candidates .<= (current - config.localBlocks)
    let scores = which(eligible, concatenated(blockScores, axis: -1), -Float.infinity)
    let indices = argSort(-scores, axis: -1)[.ellipsis, ..<remoteCount]
    let valid = takeAlong(scores, indices, axis: -1) .> -Float.infinity
    let remoteRoute = which(valid, indices.asType(.int32) + config.prefixBlocks, -1)
    return concatenated([prefixRoute, remoteRoute, localRoute], axis: -1)
  }

  private func attend(
    _ query: MLXArray, _ keys: MLXArray, _ values: MLXArray, blocks: MLXArray, positions: MLXArray
  ) -> MLXArray {
    let batch = query.dim(0), groups = query.dim(1), count = query.dim(2)
    let tokens = (blocks.expandedDimensions(axis: -1) * config.blockSize + arange(config.blockSize))
      .reshaped([batch, groups, count, -1])
    let valid = (tokens .>= 0) .&& (tokens .<= positions.reshaped([1, 1, count, 1]))
    let indices = clip(tokens, min: 0, max: keys.dim(2) - 1).expandedDimensions(axis: -1)
    let selectedK = takeAlong(keys.expandedDimensions(axis: 2), indices, axis: 3)
    let selectedV = takeAlong(values.expandedDimensions(axis: 2), indices, axis: 3)
    let scores = matmul(query.asType(.float32), selectedK.asType(.float32).swappedAxes(-1, -2)) * scale
    let maskedScores = which(valid.expandedDimensions(axis: -2), scores, -Float.infinity)
    let probabilities = softmax(maskedScores, axis: -1).asType(values.dtype)
    return matmul(probabilities, selectedV)
  }
}
