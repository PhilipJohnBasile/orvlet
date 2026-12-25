// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Rows 2124 and 2220: an MSE-rule affine group quantizer that writes MLX's packed layout. MLX's own
// `quantized` snaps each group's grid to its min/max edge, so re-quantizing a build that was already
// quantized with the MSE rule (Flint's `scale_rule: mse`) misaligns the grid even at the same width and
// roughly doubles the weight noise. Here each group searches a range shrink factor, refits scale and bias
// by least squares from the assigned codes, keeps the lowest squared error, and packs the codes
// LSB-first into little-endian UInt32 words exactly as MLX does (verified against `dequantized`).

import Foundation
import MLX

enum FlintMSEGroupQuantizer {
  struct Result {
    let packed: MLXArray  // uint32 [..., inner * bits / 32]
    let scales: MLXArray  // [..., inner / group]
    let biases: MLXArray
  }

  /// Scale floor well above float32/bfloat16 subnormal underflow (~1.175e-38) and well below the smallest
  /// non-zero scales observed in published Flint INT4 routed experts (~5.66e-16 in layer 48 up_proj).
  static let scaleFloor: Float = 1e-30

  /// Quantizes the last axis of `weights` (float) in groups of `groupSize`; `inner` must be a multiple of
  /// `groupSize` and of 32 so packed words end on row boundaries. Leading axes are processed one slice at
  /// a time to bound temporary memory.
  static func quantize(_ weights: MLXArray, groupSize: Int, bits: Int, shrinkSteps: Int = 11, refits: Int = 2,
    parameterDType: DType? = nil) -> Result {
    precondition((1...8).contains(bits), "bits")
    let inner = weights.dim(-1)
    precondition(inner % groupSize == 0 && inner % 32 == 0, "inner axis must fit groups and words")
    let outputDType = parameterDType ?? weights.dtype
    let leading = Array(weights.shape.dropLast())
    let rows = leading.reduce(1, *)
    let flat = weights.reshaped(rows, inner)
    var packedParts: [MLXArray] = [], scaleParts: [MLXArray] = [], biasParts: [MLXArray] = []
    let block = max(1, (16 << 20) / max(inner, 1))
    var start = 0
    while start < rows {
      let end = min(rows, start + block)
      let (p, s, b) = quantizeBlock(flat[start..<end].asType(.float32), groupSize: groupSize, bits: bits,
        shrinkSteps: shrinkSteps, refits: refits)
      eval(p, s, b)
      packedParts.append(p); scaleParts.append(s); biasParts.append(b)
      start = end
    }
    let groups = inner / groupSize, words = inner * bits / 32
    return Result(
      packed: concatenated(packedParts, axis: 0).reshaped(leading + [words]),
      scales: concatenated(scaleParts, axis: 0).reshaped(leading + [groups]).asType(outputDType),
      biases: concatenated(biasParts, axis: 0).reshaped(leading + [groups]).asType(outputDType))
  }

  private static func quantizeBlock(_ block: MLXArray, groupSize: Int, bits: Int, shrinkSteps: Int, refits: Int)
    -> (MLXArray, MLXArray, MLXArray)
  {
    let rows = block.dim(0), inner = block.dim(1)
    let grouped = block.reshaped(rows * (inner / groupSize), groupSize)
    let levels = Float((1 << bits) - 1)
    let floor = MLXArray(scaleFloor)
    let low = grouped.min(axis: -1, keepDims: true), high = grouped.max(axis: -1, keepDims: true)
    let mean = grouped.mean(axis: -1, keepDims: true)
    let middle = (low + high) / 2, half = (high - low) / 2
    // Initialize with the exact full-range affine endpoint grid so every group achieves squared error
    // at most full-range rounding (specs/orvlet-engine-flint-low-bit-experts-rows-2124-2220.md).
    let endpointScale = maximum((high - low) / levels, floor)
    let endpointCodes = clip(round((grouped - low) / endpointScale), min: 0, max: levels)
    let endpointDiff = endpointCodes * endpointScale + low - grouped
    var best = (
      error: (endpointDiff * endpointDiff).sum(axis: -1, keepDims: true),
      codes: endpointCodes,
      scale: endpointScale,
      bias: low)
    for step in 0..<shrinkSteps {
      let shrink = shrinkSteps == 1 ? 1 : 0.5 + 0.5 * Float(step) / Float(shrinkSteps - 1)
      var bias = middle - half * shrink
      var scale = maximum(half * shrink * 2 / levels, floor)
      for _ in 0..<refits {
        let codes = clip(round((grouped - bias) / scale), min: 0, max: levels)
        let codeMean = codes.mean(axis: -1, keepDims: true)
        let centered = codes - codeMean
        let variance = (centered * centered).sum(axis: -1, keepDims: true)
        let covariance = (centered * (grouped - mean)).sum(axis: -1, keepDims: true)
        // Require positive variance and positive covariance and clamp scale >= floor so tiny-scale or
        // degenerate groups never produce a zero/negative scale or divide by zero into NaN.
        let positive = (variance .> 0) .&& (covariance .> 0)
        let fitted = maximum(covariance / maximum(variance, MLXArray(Float(1e-20))), floor)
        scale = which(positive, fitted, scale)
        bias = mean - scale * codeMean
      }
      let codes = clip(round((grouped - bias) / scale), min: 0, max: levels)
      let difference = codes * scale + bias - grouped
      let error = (difference * difference).sum(axis: -1, keepDims: true)
      let better = isFinite(error) .&& ((error .< best.error) .|| logicalNot(isFinite(best.error)))
      best = (which(better, error, best.error), which(better, codes, best.codes),
        which(better, scale, best.scale), which(better, bias, best.bias))
    }
    return (pack(best.codes.reshaped(rows, inner), bits: bits),
      best.scale.reshaped(rows, inner / groupSize), best.bias.reshaped(rows, inner / groupSize))
  }

  /// Codes `[rows, inner]` to MLX words: a continuous LSB-first bitstream over little-endian UInt32.
  static func pack(_ codes: MLXArray, bits: Int) -> MLXArray {
    let rows = codes.dim(0), inner = codes.dim(1)
    let shifts = MLXArray(Array(0..<bits).map { UInt32($0) })
    let expanded = (codes.asType(.uint32).expandedDimensions(axis: -1) >> shifts) & MLXArray(UInt32(1))
    let words = expanded.reshaped(rows, inner * bits / 32, 32)
    let positions = MLXArray((0..<32).map { UInt32(1) << UInt32($0) })
    return (words * positions).sum(axis: -1).asType(.uint32)
  }
}
