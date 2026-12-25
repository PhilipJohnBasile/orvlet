// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import MLXLLM
import MLXLMCommon
import MLXNN
import Testing
@testable import OrvletEngine

/// The row-exact batched quantized product (specs/orvlet-engine-mlx-continuous-batching-v153-row-678.md,
/// "Shared projection kernel") must return, for every row, exactly the bits of MLX's one-row product.
/// Three one-token decode calls on separate threads, so they share one batched forward.
private final class RowExactBatchRun: @unchecked Sendable {
  private let model: MLXDecodeBatchModel
  private let caches: [[KVCache]]
  private let tokens: MLXArray
  private let lock = NSLock()
  private var outputs: [MLXArray?]

  init(model: MLXDecodeBatchModel, caches: [[KVCache]], tokens: MLXArray) {
    self.model = model; self.caches = caches; self.tokens = tokens
    outputs = Array(repeating: nil, count: caches.count)
  }

  func runTogether() {
    let group = DispatchGroup()
    for index in caches.indices {
      group.enter()
      Thread.detachNewThread {
        let value = self.model(.init(tokens: self.tokens[index..<(index + 1)]), cache: self.caches[index], state: nil).logits
        eval(value)
        self.lock.withLock { self.outputs[index] = value }
        group.leave()
      }
    }
    group.wait()
  }

  var results: [MLXArray?] { lock.withLock { outputs } }
}

@Suite(.serialized)
struct MLXRowExactQuantizedMatvecTests {
  init() { MetalLibraryAnchor.register }

  private static func layer(outputs: Int, inputs: Int, bits: Int, groupSize: Int, dtype: DType, seed: UInt64) -> QuantizedLinear {
    let weight = (MLXRandom.normal([outputs, inputs], key: MLXRandom.key(seed)) * 0.05).asType(dtype)
    let (packed, scales, biases) = MLX.quantized(weight, groupSize: groupSize, bits: bits)
    return QuantizedLinear(weight: packed, bias: nil, scales: scales, biases: biases, groupSize: groupSize, bits: bits)
  }

  @Test(arguments: [(4, 64, DType.bfloat16), (4, 64, DType.float16), (8, 64, DType.bfloat16), (4, 32, DType.bfloat16),
    (6, 64, DType.bfloat16), (3, 64, DType.float16)])
  func everyRowMatchesTheOneRowKernelBitForBit(bits: Int, groupSize: Int, dtype: DType) throws {
    let original = Self.layer(outputs: 520, inputs: 1536, bits: bits, groupSize: groupSize, dtype: dtype, seed: UInt64(bits * 100 + groupSize))
    let candidate = MLXRowExactQuantizedLinear(original)
    for rows in 2...8 {
      #expect(MLXRowExactQuantizedMatvec.probe(candidate, original: original, rows: rows), "\(rows) rows, \(bits) bits, gs \(groupSize), \(dtype)")
      // The decode batch's shape: one token per request row.
      let x = (MLXRandom.normal([rows, 1, 1536], key: MLXRandom.key(UInt64(rows))) * 0.7).asType(dtype)
      #expect(candidate.rowExactRows(x) == rows)
      let batched = candidate(x)
      let reference = original(x)
      #expect(batched.shape == [rows, 1, 520])
      #expect(MLX.all(batched .== reference).item(Bool.self), "batched rows equal MLX's own product of the same rows")
    }
  }

  @Test func otherShapesStayOnMLXsOwnPath() throws {
    let original = Self.layer(outputs: 64, inputs: 512, bits: 4, groupSize: 64, dtype: .bfloat16, seed: 7)
    let candidate = MLXRowExactQuantizedLinear(original)
    #expect(candidate.rowExactRows(MLXArray.zeros([1, 1, 512], dtype: .bfloat16)) == nil, "one row")
    #expect(candidate.rowExactRows(MLXArray.zeros([1, 9, 512], dtype: .bfloat16)) == nil,
      "a prompt chunk beyond the decode-step ceiling")
    #expect(candidate.rowExactRows(MLXArray.zeros([1, 33, 512], dtype: .bfloat16)) == nil,
      "a prompt chunk longer than the widest verify block")
    #expect(candidate.rowExactRows(MLXArray.zeros([2, 512], dtype: .float32)) == nil, "a dtype other than the scales'")
    let unaligned = MLXRowExactQuantizedLinear(Self.layer(outputs: 64, inputs: 448, bits: 4, groupSize: 64, dtype: .bfloat16, seed: 8))
    #expect(unaligned.rowExactRows(MLXArray.zeros([2, 448], dtype: .bfloat16)) == nil, "not qmv_fast aligned")
  }

  @Test func wideVerifyBlocksChunkIntoOneRowArithmetic() throws {
    let original = Self.layer(outputs: 520, inputs: 1536, bits: 4, groupSize: 64, dtype: .bfloat16, seed: 12)
    let candidate = MLXRowExactQuantizedLinear(original, maximumRows: 32)
    for rows in [9, 10, 12, 16, 17, 24, 32] {
      let x = (MLXRandom.normal([rows, 1, 1536], key: MLXRandom.key(UInt64(rows))) * 0.7).asType(.bfloat16)
      #expect(candidate.rowExactRows(x) == rows)
      let batched = candidate(x)
      #expect(batched.shape == [rows, 1, 520])
      for row in 0..<rows {
        let reference = original(x[row..<(row + 1)])
        #expect(MLX.all(batched[row..<(row + 1)] .== reference).item(Bool.self),
          "\(rows) rows, row \(row) equals MLX's one-row product")
      }
    }
  }

  @Test func installReplacesOnlyPlainQuantizedLayersOfATinyQwen3() throws {
    let config = try JSONDecoder().decode(Qwen3Configuration.self, from: Data(#"{"hidden_size":512,"num_hidden_layers":2,"intermediate_size":1024,"num_attention_heads":4,"num_key_value_heads":2,"head_dim":128,"rms_norm_eps":0.000001,"vocab_size":256,"max_position_embeddings":2048,"tie_word_embeddings":false}"#.utf8))
    let model = Qwen3Model(config)
    quantize(model: model, groupSize: 64, bits: 4)
    let tokens = MLXArray([Int32(3), 9, 27]).reshaped(3, 1)
    let caches = try (0..<3).map { _ in try model.newCache(parameters: nil) }
    let before = (0..<3).map { model(tokens[$0..<($0 + 1)], cache: caches[$0]) }
    eval(before)
    let receipt = try #require(try MLXRowExactQuantizedMatvec.install(on: model, rows: 4))
    #expect(receipt.layers == 2 * 7 + 1, "seven projections per layer and the output head")
    #expect(model.leafModules().flattened().filter { $0.1 is MLXRowExactQuantizedLinear }.count == receipt.layers)
    // A three-row batched forward through the replaced projections equals each row alone.
    let fresh = try (0..<3).map { _ in try model.newCache(parameters: nil) }
    let alone = (0..<3).map { model(tokens[$0..<($0 + 1)], cache: fresh[$0]) }
    for index in 0..<3 {
      #expect(MLX.all(alone[index] .== before[index]).item(Bool.self), "one-row forwards are unchanged by the install")
    }
    // The same rows in one three-row forward through the batch view equal the one-row forwards.
    let batch = MLXDecodeBatchModel(model, maximumRows: 3, coalescingSeconds: 0.05)
    let shared = try (0..<3).map { _ in try model.newCache(parameters: nil) }
    let run = RowExactBatchRun(model: batch, caches: shared, tokens: tokens)
    run.runTogether()
    let outputs = run.results
    for index in 0..<3 {
      let value = try #require(outputs[index])
      #expect(MLX.all(value .== before[index]).item(Bool.self), "row \(index) of the batched forward equals its one-row forward")
    }
  }
  /// Opt-in timing (`ORVLET_ENGINE_ROW_KERNEL_BENCH=1`): MLX's one-row kernel per row versus the
  /// row-exact kernel on Qwen3-8B projection shapes. Prints one `[row-kernel-bench]` line per shape.
  @Test func timingOnEightBillionParameterShapes() throws {
    guard ProcessInfo.processInfo.environment["ORVLET_ENGINE_ROW_KERNEL_BENCH"] == "1" else { return }
    // The graphs are built before the clock starts: the time is MLX's encoding plus the GPU.
    func time(_ body: () -> MLXArray) -> Double {
      for _ in 0..<5 { eval(body()) }
      var best = Double.infinity
      for _ in 0..<3 {
        let outputs = (0..<50).map { _ in body() }
        let start = ContinuousClock.now
        eval(outputs)
        let elapsed = start.duration(to: .now).components
        best = min(best, (Double(elapsed.seconds) + Double(elapsed.attoseconds) / 1e18) / 50 * 1e6)
      }
      return best
    }
    for (n, k) in [(4096, 4096), (1024, 4096), (12288, 4096), (4096, 12288), (151936, 4096),
      (7168, 7168), (1024, 7168), (22016, 7168), (7168, 22016), (166912, 7168)]
    {
      let original = Self.layer(outputs: n, inputs: k, bits: 4, groupSize: 64, dtype: .bfloat16, seed: UInt64(n))
      let candidate = MLXRowExactQuantizedLinear(original)
      var line = "[row-kernel-bench] \(n)x\(k)"
      let one = (MLXRandom.normal([1, 1, k]) * 0.5).asType(.bfloat16)
      line += String(format: " mlx-1row %.1fus", time { original(one) })
      for rows in [2, 4, 5, 8] {
        let x = (MLXRandom.normal([rows, 1, k]) * 0.5).asType(.bfloat16)
        line += String(format: " | %d rows mlx %.1fus row-exact %.1fus", rows, time { original(x) }, time { candidate(x) })
      }
      print(line)
    }
  }
}
