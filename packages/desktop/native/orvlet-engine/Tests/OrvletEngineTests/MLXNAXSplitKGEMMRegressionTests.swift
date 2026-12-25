// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import MLXNN
import Testing
@testable import OrvletEngine

/// Real engine projection shapes against MLX's NAX split-K GEMM (specs/orvlet-engine-mlx-nax-splitk-guard.md).
/// MLX Swift 0.31.6 returned inf/NaN on M5-class GPUs for every shape it routed there; 0.32.3 fixed
/// it, and the engine dropped its chunking guard with that bump. Each case compares the plain MLX
/// call with a float32 reference, so a regression in a later MLX pin fails here, not in an image.
@Suite(.serialized) struct MLXNAXSplitKGEMMRegressionTests {
  init() { MetalLibraryAnchor.register }

  struct Shape: CustomStringConvertible, Sendable {
    let name: String
    let rows: Int
    let reduction: Int
    let outputs: Int
    var bias = false
    var dtype: DType = .bfloat16
    var description: String { name }
  }

  /// FLUX.1 rows are text + image tokens (dev 512 text, schnell 256), 16 x 16 latent patches per
  /// 256 px. LLM rows are one prefill chunk.
  static let dense: [Shape] = [
    Shape(name: "klein4b single proj_out 512px", rows: 1536, reduction: 12288, outputs: 3072),
    Shape(name: "flux1-dev single proj_out 512px", rows: 1536, reduction: 15360, outputs: 3072, bias: true),
    Shape(name: "flux1-schnell single proj_out 512px", rows: 1280, reduction: 15360, outputs: 3072, bias: true),
    Shape(name: "flux1-dev single proj_out 768px", rows: 2816, reduction: 15360, outputs: 3072, bias: true),
    Shape(name: "flux1-schnell single proj_out 1024px", rows: 4352, reduction: 15360, outputs: 3072, bias: true),
    Shape(name: "flux1-dev single proj_out 1024px", rows: 4608, reduction: 15360, outputs: 3072, bias: true),
    Shape(name: "flux1 image ff proj_out 512px", rows: 1024, reduction: 12288, outputs: 3072, bias: true),
    Shape(name: "flux1 image ff proj_out 1024px", rows: 4096, reduction: 12288, outputs: 3072, bias: true),
    Shape(name: "t5-xxl wo 2x512 tokens", rows: 1024, reduction: 10240, outputs: 4096),
    Shape(name: "llama3-8b down_proj chunk 512", rows: 512, reduction: 14336, outputs: 4096),
    Shape(name: "llama3-8b down_proj chunk 2048", rows: 2048, reduction: 14336, outputs: 4096),
    Shape(name: "llama3-8b down_proj chunk 2048 fp16", rows: 2048, reduction: 14336, outputs: 4096, dtype: .float16),
    Shape(name: "qwen3-8b down_proj chunk 1024", rows: 1024, reduction: 12288, outputs: 4096),
    Shape(name: "llama3-70b down_proj chunk 512", rows: 512, reduction: 28672, outputs: 8192),
  ]

  static func error(_ x: MLXArray, _ reference: MLXArray) -> Float {
    let difference = abs(x.asType(.float32) - reference).max().item(Float.self)
    return difference.isFinite ? difference : .infinity
  }

  static func inputs(_ shape: Shape) -> (values: MLXArray, weight: MLXArray, bias: MLXArray?) {
    let weight = (MLXRandom.normal([shape.outputs, shape.reduction], key: MLXRandom.key(1414)) * 0.01)
      .asType(shape.dtype)
    let values = MLXRandom.normal([1, shape.rows, shape.reduction], key: MLXRandom.key(1415)).asType(shape.dtype)
    let bias = shape.bias ? MLXRandom.normal([shape.outputs], key: MLXRandom.key(1416)).asType(shape.dtype) : nil
    return (values, weight, bias)
  }

  @Test(arguments: dense)
  func denseProjection(shape: Shape) {
    let (values, weight, bias) = Self.inputs(shape)
    var reference = matmul(values.asType(.float32), weight.asType(.float32).T)
    if let bias { reference = reference + bias.asType(.float32) }
    let layer = Linear(weight: weight, bias: bias)
    let plain = layer(values)
    eval(reference, plain)
    let scale = abs(reference).max().item(Float.self)
    let plainError = Self.error(plain, reference)
    print("[nax splitk] \(shape.name) M=\(shape.rows) K=\(shape.reduction) N=\(shape.outputs) \(shape.dtype) plain max|err| \(plainError) max|y| \(scale) device \(GPU.deviceInfo().architecture)")
    #expect(plainError <= 0.01 * scale, "plain projection error \(plainError)")
  }

  /// Shapes only MLX core 0.32's wider split-K rule routes (K >= 3 max(M, N), or max(M, N) <= 1,024
  /// and K > 2 max(M, N)), from single-row decode to unaligned edges.
  @Test(arguments: [(1, 3072, 1024), (1, 12288, 4096), (7, 2688, 896), (33, 2064, 1000), (128, 6144, 2048),
    (257, 2077, 640), (512, 1536, 512), (512, 4608, 1536), (1000, 3077, 1000), (1024, 4096, 1024),
    (2048, 8192, 2048), (3000, 9000, 1024)])
  func newlyRoutedShape(shape: (Int, Int, Int)) {
    let (rows, reduction, outputs) = shape
    for dtype in [DType.bfloat16, .float16] {
      let weight = (MLXRandom.normal([outputs, reduction], key: MLXRandom.key(7)) * 0.01).asType(dtype)
      let values = MLXRandom.normal([1, rows, reduction], key: MLXRandom.key(8)).asType(dtype)
      let reference = matmul(values.asType(.float32), weight.asType(.float32).T)
      let plain = matmul(values, weight.T)
      eval(reference, plain)
      let scale = abs(reference).max().item(Float.self)
      #expect(Self.error(plain, reference) <= 0.01 * scale, "M=\(rows) K=\(reduction) N=\(outputs) \(dtype)")
    }
  }

  /// Quantized (affine 4-bit, group 64) projections use `qmm_nax`, which has no split-K stage.
  @Test(arguments: [
    Shape(name: "llama3-8b down_proj q4 chunk 2048", rows: 2048, reduction: 14336, outputs: 4096),
    Shape(name: "flux1-dev single proj_out q4 512px", rows: 1536, reduction: 15360, outputs: 3072),
  ])
  func quantizedProjection(shape: Shape) {
    let (values, weight, _) = Self.inputs(shape)
    let (packed, scales, biases) = quantized(weight, groupSize: 64, bits: 4)
    let dequantizedWeight = dequantized(packed, scales: scales, biases: biases, groupSize: 64, bits: 4)
    let reference = matmul(values.asType(.float32), dequantizedWeight.asType(.float32).T)
    let result = quantizedMM(values, packed, scales: scales, biases: biases, transpose: true, groupSize: 64, bits: 4)
    eval(reference, result)
    let scale = abs(reference).max().item(Float.self)
    let resultError = Self.error(result, reference)
    print("[nax splitk] \(shape.name) M=\(shape.rows) K=\(shape.reduction) N=\(shape.outputs) quantized max|err| \(resultError) max|y| \(scale)")
    #expect(resultError <= 0.01 * scale, "quantized projection error \(resultError)")
  }

  /// MoE expert projections take `gather_mm_rhs_nax` / `gather_qmm_rhs_nax` (sorted, one row per
  /// token), not the split-K kernel. Shapes are a wide synthetic expert down projection.
  @Test func gatherProjections() {
    let (tokens, reduction, outputs, experts) = (2048, 12288, 3072, 2)
    let weights = (MLXRandom.normal([experts, outputs, reduction], key: MLXRandom.key(21)) * 0.01).asType(.bfloat16)
    let values = MLXRandom.normal([tokens, 1, reduction], key: MLXRandom.key(22)).asType(.bfloat16)
    let indices = concatenated([MLXArray.zeros([tokens / 2], type: UInt32.self), MLXArray.ones([tokens / 2], type: UInt32.self)])
    let half = tokens / 2
    let reference = concatenated([
      matmul(values[..<half].asType(.float32), weights[0].asType(.float32).T),
      matmul(values[half...].asType(.float32), weights[1].asType(.float32).T),
    ])
    let dense = gatherMM(values, weights.swappedAxes(-1, -2), rhsIndices: indices, sortedIndices: true)
    let (packed, scales, biases) = quantized(weights, groupSize: 64, bits: 4)
    let dequantizedWeights = dequantized(packed, scales: scales, biases: biases, groupSize: 64, bits: 4).asType(.float32)
    let quantizedReference = concatenated([
      matmul(values[..<half].asType(.float32), dequantizedWeights[0].T),
      matmul(values[half...].asType(.float32), dequantizedWeights[1].T),
    ])
    let quantizedResult = gatherQuantizedMM(values, packed, scales: scales, biases: biases, rhsIndices: indices,
      transpose: true, groupSize: 64, bits: 4, sortedIndices: true)
    eval(reference, dense, quantizedReference, quantizedResult)
    let (denseError, quantizedError) = (Self.error(dense, reference), Self.error(quantizedResult, quantizedReference))
    let (denseScale, quantizedScale) = (abs(reference).max().item(Float.self), abs(quantizedReference).max().item(Float.self))
    print("[nax splitk] gather M=\(tokens)x1 K=\(reduction) N=\(outputs) dense max|err| \(denseError) (max|y| \(denseScale)) quantized \(quantizedError) (max|y| \(quantizedScale))")
    #expect(denseError <= 0.01 * denseScale)
    #expect(quantizedError <= 0.01 * quantizedScale)
  }
}
