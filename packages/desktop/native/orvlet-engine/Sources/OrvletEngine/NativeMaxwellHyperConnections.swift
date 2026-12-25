// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Port of modeling_maxwell_moe.py, copyright 2026 the Maxwell team (Apache-2.0).

import MLX
import MLXNN

final class MaxwellHyperConnection: Module {
  @ModuleInfo(key: "mapping_proj") var mapping: Linear
  @ParameterInfo(key: "alpha_pre") var alphaPre: MLXArray
  @ParameterInfo(key: "alpha_post") var alphaPost: MLXArray
  @ParameterInfo(key: "alpha_res") var alphaResidual: MLXArray
  let bias: MLXArray
  private let streams: Int
  private let iterations: Int
  private let epsilon: Float = 1e-6

  init(_ config: MaxwellMoeConfiguration) {
    streams = config.residualStreams
    iterations = config.sinkhornIterations
    let mappings = streams * (streams + 2)
    _mapping.wrappedValue = Linear(streams * config.hiddenSize, mappings, bias: false)
    _alphaPre.wrappedValue = MLXArray([config.initialGatingFactor])
    _alphaPost.wrappedValue = MLXArray([config.initialGatingFactor])
    _alphaResidual.wrappedValue = MLXArray([config.initialGatingFactor])
    bias = MLXArray.zeros([mappings])
  }

  func aggregate(_ x: MLXArray) -> (MLXArray, MLXArray, MLXArray) {
    let flat = x.flattened(start: -2).asType(.float32)
    let norm = sqrt(square(flat).sum(axis: -1, keepDims: true))
    let inverseRMS = 1 / (norm / Float(flat.dim(-1)).squareRoot() + epsilon)
    let projection = matmul(flat, mapping.weight.asType(.float32).T) * inverseRMS
    let alpha = concatenated([
      repeated(alphaPre, count: streams), repeated(alphaPost, count: streams),
      repeated(alphaResidual, count: streams * streams),
    ]).asType(.float32)
    let logits = projection * alpha + bias.asType(.float32)
    let pre = (sigmoid(logits[.ellipsis, ..<streams]) + epsilon).asType(x.dtype)
    let post = (sigmoid(logits[.ellipsis, streams..<(2 * streams)]) * 2).asType(x.dtype)
    let residual = logits[.ellipsis, (2 * streams)...].reshaped([x.dim(0), x.dim(1), streams, streams])
    var mixing = softmax(residual, axis: -1) + epsilon
    mixing = mixing / (mixing.sum(axis: -2, keepDims: true) + epsilon)
    for _ in 1..<iterations {
      mixing = mixing / (mixing.sum(axis: -1, keepDims: true) + epsilon)
      mixing = mixing / (mixing.sum(axis: -2, keepDims: true) + epsilon)
    }
    let input = (x.asType(.float32) * pre.asType(.float32).expandedDimensions(axis: -1)).sum(axis: -2)
    return (input.asType(x.dtype), post, mixing.asType(x.dtype))
  }

  func mix(_ input: MLXArray, residual: MLXArray, post: MLXArray, mixing: MLXArray) -> MLXArray {
    let projected = matmul(mixing.asType(.float32).swappedAxes(-1, -2), residual.asType(.float32))
    let expanded = post.asType(.float32).expandedDimensions(axis: -1) * input.asType(.float32).expandedDimensions(axis: -2)
    return (expanded + projected).asType(residual.dtype)
  }
}

final class MaxwellHCHead: Module {
  @ParameterInfo(key: "hc_head_fn") var function: MLXArray
  @ParameterInfo(key: "hc_head_base") var base: MLXArray
  @ParameterInfo(key: "hc_head_scale") var scale: MLXArray
  private let epsilon: Float = 1e-6

  init(_ config: MaxwellMoeConfiguration) {
    _function.wrappedValue = MLXArray.zeros([config.residualStreams, config.residualStreams * config.hiddenSize])
    _base.wrappedValue = MLXArray.zeros([config.residualStreams])
    _scale.wrappedValue = MLXArray.ones([1])
  }

  func callAsFunction(_ x: MLXArray) -> MLXArray {
    let streams = x.asType(.float32)
    let flat = streams.flattened(start: -2)
    let inverseRMS = rsqrt(square(flat).mean(axis: -1, keepDims: true) + epsilon)
    let projection = matmul(flat, function.asType(.float32).T) * inverseRMS
    let weights = sigmoid(projection * scale.asType(.float32) + base.asType(.float32)) + epsilon
    return (streams * weights.expandedDimensions(axis: -1)).sum(axis: -2).asType(x.dtype)
  }
}
