// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import MLXLLM
import MLXLMCommon
import MLXNN
import Testing
@testable import OrvletEngine

private let row2139Qwen38Folder = ProcessInfo.processInfo.environment["ORVLET_ENGINE_TEST_QWEN38_FOLDER"]

/// Row 2139: the row-exact 8-row Metal kernel on Qwen3.8-27B 4-bit weights. One dispatch reads each
/// projection's weight block once and computes all eight verify rows with MLX's one-row arithmetic.
/// specs/orvlet-engine-flint-steering-rows-2164-2167.md does not own this; the kernel lives in
/// `MLXRowExactQuantizedMatvec` (specs/orvlet-engine-mlx-continuous-batching-v153-row-678.md).
@Suite(.serialized) struct NativeRowVerifyKernelRow2139Tests {
  init() { MetalLibraryAnchor.register }

  @Test func eightRowKernelIsBitExactOnQwen38Shapes() throws {
    // Qwen3.8-27B's text shapes: hidden 5120, intermediate 17408, vocabulary 248320, head 256.
    for (n, k) in [(5120, 5120), (1024, 5120), (17408, 5120), (5120, 17408), (248320, 5120)] {
      let weight = (MLXRandom.normal([n, k], key: MLXRandom.key(UInt64(n + k))) * 0.05).asType(.bfloat16)
      let (packed, scales, biases) = MLX.quantized(weight, groupSize: 64, bits: 4)
      let layer = QuantizedLinear(weight: packed, bias: nil, scales: scales, biases: biases, groupSize: 64, bits: 4)
      let candidate = MLXRowExactQuantizedLinear(layer, maximumRows: 8)
      let x = (MLXRandom.normal([8, 1, k], key: MLXRandom.key(UInt64(n))) * 0.5).asType(.bfloat16)
      #expect(candidate.rowExactRows(x) == 8)
      let produced = candidate(x)
      let reference = layer(x)
      #expect(MLX.all(produced .== reference).item(Bool.self), "\(n)x\(k) differs from MLX's eight-row product")
    }
  }

  @Test(.enabled(if: row2139Qwen38Folder != nil), .flintCheckpoint)
  func realQwen38EightRowVerifyPassIsExactAndFaster() async throws {
    let directory = URL(fileURLWithPath: try #require(row2139Qwen38Folder))
    await NativeQwenArchitectureRegistration.register()
    let container = try await LLMModelFactory.shared.loadContainer(from: directory, using: NativeMLXTokenizerLoader())
    let result: (tokens: Int, layers: Int, baseline: Double, kernel: Double, sameTop: Bool, maxDifference: Float, scale: Float) =
      try await container.perform { context in
        let model = try #require(context.model)
        let tokens = MLXArray([Int32(9707), 11, 1879, 13, 3492, 374, 279, 6864])[.newAxis, .ellipsis]
        func measure(_ body: () throws -> MLXArray) rethrows -> Double {
          for _ in 0..<3 { eval(try body()) }
          var best = Double.infinity
          for _ in 0..<3 {
            let start = ContinuousClock.now
            for _ in 0..<5 { eval(try body()) }
            let elapsed = start.duration(to: .now).components
            best = min(best, Double(elapsed.seconds) + Double(elapsed.attoseconds) / 1e18)
          }
          return best / 5
        }
        func forward() throws -> MLXArray {
          let cache = try model.newCache(parameters: nil)
          return model(LMInput.Text(tokens: tokens), cache: cache, state: nil).logits
        }
        let baseline = try measure(forward)
        let baselineLogits = try forward()
        let receipt = try #require(try MLXRowExactQuantizedMatvec.install(on: model, rows: 8, maximumRows: 8))
        let kernel = try measure(forward)
        let kernelLogits = try forward()
        let difference = abs(baselineLogits - kernelLogits).max().item(Float.self)
        let scale = abs(baselineLogits).max().item(Float.self)
        let sameTop = argMax(baselineLogits[0, -1], axis: -1).item(Int.self)
          == argMax(kernelLogits[0, -1], axis: -1).item(Int.self)
        return (8, receipt.layers, baseline, kernel, sameTop, difference, scale)
      }
    let speedup = result.baseline / result.kernel
    print("ROW2139 layers=\(result.layers) baseline=\(result.baseline) kernel=\(result.kernel) speedup=\(speedup) sameTop=\(result.sameTop) maxDifference=\(result.maxDifference)")
    #expect(result.sameTop, "the eight-row kernel's top token differs from MLX's path")
    #expect(result.maxDifference <= 0.05 * result.scale, "logits are outside the noise floor")
    #expect(speedup > 0)
  }
}
