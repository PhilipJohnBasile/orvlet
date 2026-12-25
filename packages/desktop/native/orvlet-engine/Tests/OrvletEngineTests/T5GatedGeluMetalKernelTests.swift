// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import MLXNN
import Testing
@testable import OrvletEngine

@Suite(.serialized) struct T5GatedGeluMetalKernelTests {
  init() { MetalLibraryAnchor.register }

  @Test func fusedKernelMatchesUpstreamForSupportedDTypesAndVectorTail() {
    #expect(Device.defaultDevice().deviceType == .gpu, "This test must execute the Metal kernel on the GPU.")
    let count = T5GatedGeluMetalKernel.minimumElementCount + 3
    let shape = [1, 1, count]
    let gateValues = (0 ..< count).map { Float(($0 % 127) - 63) / 19 }
    let upValues = (0 ..< count).map { Float((($0 * 17) % 113) - 56) / 23 }

    for dtype in [DType.float32, .float16, .bfloat16] {
      let gate = MLXArray(gateValues).reshaped(shape).asType(dtype)
      let up = MLXArray(upValues).reshaped(shape).asType(dtype)
      let actual = T5GatedGeluMetalKernel.apply(gate, up)
      let expected = geluApproximate(gate) * up
      eval(actual, expected)

      let tolerance = dtype == .bfloat16 ? 0.02 : dtype == .float16 ? 0.002 : 0.00002
      #expect(actual.shape == shape)
      #expect(actual.dtype == dtype)
      #expect(actual.allClose(expected, rtol: tolerance, atol: tolerance).item(Bool.self))
    }
  }

  /// Row 541: under MLX 0.32's fast-math Metal compilation the MSL `tanh` overflows through
  /// `exp(2z)` and the kernel returned NaN for gate values from about 10.5 onward; real T5-XXL
  /// gate rows exceed that, which NaN-poisoned every FLUX prompt embedding (solid-black images).
  /// Gate magnitudes here sweep well past the former threshold in every supported dtype.
  @Test func fusedKernelMatchesUpstreamForLargeGateMagnitudes() {
    #expect(Device.defaultDevice().deviceType == .gpu, "This test must execute the Metal kernel on the GPU.")
    let count = T5GatedGeluMetalKernel.minimumElementCount + 5
    let shape = [1, 1, count]
    let sweep: [Float] = [-1_000, -100, -30, -21, -20, -15, -11, -10.5, -10, -5, 0, 5, 10, 10.5, 11, 15, 20, 21, 30, 100, 1_000]
    let gateValues = (0 ..< count).map { sweep[$0 % sweep.count] }
    let upValues = (0 ..< count).map { Float((($0 * 13) % 29) - 14) / 7 }

    for dtype in [DType.float32, .float16, .bfloat16] {
      let gate = MLXArray(gateValues).reshaped(shape).asType(dtype)
      let up = MLXArray(upValues).reshaped(shape).asType(dtype)
      let actual = T5GatedGeluMetalKernel.apply(gate, up)
      let expected = geluApproximate(gate) * up
      eval(actual, expected)

      #expect(sum(isNaN(actual.asType(.float32)).asType(.int32)).item(Int32.self) == 0,
        "The fused kernel must stay finite for large gate magnitudes (\(dtype)).")
      let tolerance = dtype == .bfloat16 ? 0.02 : dtype == .float16 ? 0.002 : 0.00002
      #expect(actual.allClose(expected, rtol: tolerance, atol: tolerance).item(Bool.self), "\(dtype)")
    }
  }

  @Test func t5GatedFeedForwardKeepsItsUpstreamResult() throws {
    #expect(Device.defaultDevice().deviceType == .gpu, "This test must exercise the production Metal-kernel branch.")
    MLXRandom.seed(1212)
    let configuration = try T5Configuration(json: [
      "d_model": 8,
      "d_ff": 1_024,
      "num_heads": 2,
      "num_layers": 1,
      "relative_attention_num_buckets": 8,
      "relative_attention_max_distance": 32,
      "feed_forward_proj": "gated-gelu",
    ])
    let feedForward = T5DenseGatedActDense(configuration)
    let input = MLXRandom.normal([1, 4, 8])
    let actual = feedForward(input)
    let gate = try #require(feedForward.wi0)
    let up = try #require(feedForward.wi1)
    let expected = feedForward.wo(geluApproximate(gate(input)) * up(input))
    eval(actual, expected)

    #expect(actual.shape == expected.shape)
    #expect(actual.allClose(expected, rtol: 0.0001, atol: 0.0001).item(Bool.self))
  }

  @Test func localTinyFluxPromptEncodingExercisesTheProductionPathWhenConfigured() async throws {
    guard let reference = ProcessInfo.processInfo.environment["ORVLET_ENGINE_TEST_IMAGE_REFERENCE"] else {
      print("[T5 Metal kernel] skipped: no local image reference fixture")
      return
    }
    let folder = URL(fileURLWithPath: reference).appendingPathComponent("tiny-flux")
    let (text, pooled) = try await Device.withDefaultDevice(.gpu) {
      let pipeline = try await FluxImagePipeline(folder: folder, precision: .float32)
      return pipeline.encode("a small lighthouse beside the sea")
    }
    eval(text, pooled)

    #expect(text.shape.count == 3)
    #expect(text.shape[0] == 1 && text.shape[1] == 256 && text.shape[2] > 0)
    #expect(pooled.shape.count == 2 && pooled.shape[0] == 1 && pooled.shape[1] > 0)
  }

  /// Bounded buffers: the kernel sizes its output and loop bound from `gate`, so it may run only when
  /// `up` has exactly the same shape and dtype. Anything else must use the upstream expression.
  @Test func mismatchedOrUndersizedInputsNeverDispatchTheKernel() {
    #expect(Device.defaultDevice().deviceType == .gpu, "This test must exercise the production Metal-kernel branch.")
    let count = T5GatedGeluMetalKernel.minimumElementCount
    func values(_ n: Int, _ seed: Int) -> [Float] { (0 ..< n).map { Float((($0 * seed) % 31) - 15) / 7 } }
    let gate = MLXArray(values(count, 3)).reshaped(1, 1, count)
    let cases: [(String, MLXArray, MLXArray)] = [
      // `up` smaller than `gate`: a kernel launch sized from `gate` would read past `up`.
      ("smaller up", MLXArray(values(2 * count, 5)).reshaped(1, 2, count), MLXArray(values(count, 7)).reshaped(1, 1, count)),
      ("broadcast scalar up", gate, MLXArray([0.5] as [Float32]).reshaped(1, 1, 1)),
      // `gate` smaller than `up`: the output would be undersized for the broadcast result.
      ("smaller gate", gate, MLXArray(values(2 * count, 11)).reshaped(1, 2, count)),
      ("dtype mismatch", gate, MLXArray(values(count, 13)).reshaped(1, 1, count).asType(.float16)),
      ("integer dtype", MLXArray((0 ..< count).map { Int32($0 % 9) - 4 }).reshaped(1, 1, count),
        MLXArray((0 ..< count).map { Int32($0 % 5) }).reshaped(1, 1, count)),
      ("below threshold", MLXArray(values(count - 1, 3)).reshaped(1, 1, count - 1),
        MLXArray(values(count - 1, 17)).reshaped(1, 1, count - 1)),
    ]
    let matched = T5GatedGeluMetalKernel.Probe()
    T5GatedGeluMetalKernel.$probe.withValue(matched) { eval(T5GatedGeluMetalKernel.apply(gate, gate)) }
    #expect(matched.dispatches == 1, "The equal-shape control must take the kernel branch.")

    for (name, left, right) in cases {
      let probe = T5GatedGeluMetalKernel.Probe()
      let actual = T5GatedGeluMetalKernel.$probe.withValue(probe) { T5GatedGeluMetalKernel.apply(left, right) }
      let expected = geluApproximate(left) * right
      eval(actual, expected)
      #expect(probe.dispatches == 0, "\(name) must not dispatch the kernel")
      #expect(actual.shape == expected.shape, "\(name)")
      #expect(actual.allClose(expected, rtol: 0, atol: 0).item(Bool.self), "\(name)")
    }
  }

  @Test func smallInputsKeepTheUpstreamMLXExpression() {
    let gate = MLXArray([-1.5, -0.25, 0, 0.75, 2] as [Float32]).reshaped(1, 1, 5)
    let up = MLXArray([0.5, 1, -2, 3, 0.25] as [Float32]).reshaped(1, 1, 5)
    let actual = T5GatedGeluMetalKernel.apply(gate, up)
    let expected = geluApproximate(gate) * up

    #expect(actual.shape == expected.shape)
    #expect(actual.allClose(expected, rtol: 0, atol: 0).item(Bool.self))
  }
}
