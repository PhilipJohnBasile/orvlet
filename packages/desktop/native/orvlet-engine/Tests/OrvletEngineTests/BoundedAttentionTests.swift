// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import Testing
@testable import OrvletEngine

/// The dispatch counter is process-wide, so this suite runs serially.
@Suite(.serialized) struct BoundedAttentionTests {
  init() { MetalLibraryAnchor.register }

  private func shape(
    batch: Int = 1, heads: Int = 4, kvHeads: Int = 2, qLen: Int = 9, kLen: Int = 17, dim: Int = 64,
    dtype: String = "float32", causal: Bool = false, scale: Double? = nil, chunkRows: Int? = nil
  ) -> EngineBoundedAttention.Shape {
    .init(batch: batch, queryHeads: heads, keyValueHeads: kvHeads, queryLength: qLen, keyLength: kLen, headDim: dim,
      dtype: dtype, causal: causal, scale: scale, chunkRows: chunkRows)
  }

  private func inputs(_ shape: EngineBoundedAttention.Shape, seed: UInt64 = 7) -> (MLXArray, MLXArray, MLXArray) {
    let dtype = EngineBoundedAttention.dtype(named: shape.dtype)!
    let parts = MLXRandom.split(key: MLXRandom.key(seed), into: 3)
    let q = MLXRandom.normal(shape.queryShape, key: parts[0]).asType(dtype)
    let k = MLXRandom.normal(shape.keyValueShape, key: parts[1]).asType(dtype)
    let v = MLXRandom.normal(shape.keyValueShape, key: parts[2]).asType(dtype)
    eval(q, k, v)
    return (q, k, v)
  }

  @Test func refusesMalformedBoundaryAndUnsupportedShapesBeforeDispatch() {
    let refusals: [EngineBoundedAttention.Shape] = [
      shape(dtype: "float64"), shape(dtype: "int8"),
      shape(batch: 0), shape(batch: 17),
      shape(heads: 0), shape(heads: 129, kvHeads: 1),
      shape(heads: 4, kvHeads: 3), shape(heads: 4, kvHeads: 8), shape(kvHeads: 0),
      shape(dim: 0), shape(dim: 48), shape(dim: 288), shape(dim: -64),
      shape(qLen: 0), shape(qLen: 8193, kLen: 8193), shape(kLen: 0), shape(kLen: 32769),
      shape(qLen: 18, kLen: 17, causal: true),
      shape(scale: 0), shape(scale: -1), shape(scale: .infinity), shape(scale: .nan), shape(scale: 1025),
      shape(chunkRows: 0), shape(chunkRows: 1025),
      // 16 × 128 × 8192 × 256 elements exceeds the per-tensor bound.
      shape(batch: 16, heads: 128, kvHeads: 1, qLen: 8192, kLen: 8192, dim: 256),
      // Within each tensor bound, but over the 1 GiB total budget.
      shape(batch: 8, heads: 32, kvHeads: 32, qLen: 2048, kLen: 2048, dim: 128),
    ]
    let before = EngineBoundedAttention.dispatchCount
    for item in refusals {
      #expect(throws: CoreFailure.self, "\(item)") { try EngineBoundedAttention.validate(item) }
    }
    #expect(EngineBoundedAttention.dispatchCount == before)

    // Exact limits are accepted.
    for item in [
      shape(batch: 16, heads: 128, kvHeads: 1, qLen: 1, kLen: 1, dim: 256),
      shape(heads: 1, kvHeads: 1, qLen: 8192, kLen: 32768, dim: 32, causal: true, scale: 1024, chunkRows: 1024),
    ] {
      #expect(throws: Never.self) { try EngineBoundedAttention.validate(item) }
    }
  }

  @Test func refusesArraysThatDoNotMatchTheDeclaredContract() {
    let declared = shape()
    let (q, k, v) = inputs(declared)
    let before = EngineBoundedAttention.dispatchCount
    let cases: [(MLXArray, MLXArray, MLXArray)] = [
      (q.asType(.float16), k, v),
      (q, k.asType(.bfloat16), v),
      (q.reshaped([1, 4, 3, 192]), k, v),
      (q, k, v[0..., 0..., 0..<16, 0...]),
      (q.reshaped([4, 9, 64]), k, v),
    ]
    for (a, b, c) in cases {
      #expect(throws: CoreFailure.self) {
        _ = try EngineBoundedAttention.attention(queries: a, keys: b, values: c, shape: declared)
      }
    }
    #expect(EngineBoundedAttention.dispatchCount == before)
  }

  @Test(arguments: [
    ("float32", false, 64, 4, 2, 9, 17, Int?.none),
    ("float32", true, 128, 8, 1, 33, 40, 8),
    ("float16", false, 32, 2, 2, 1, 300, nil),
    ("float16", true, 256, 4, 4, 64, 64, 16),
    ("bfloat16", true, 96, 6, 3, 20, 31, 7),
    ("bfloat16", false, 128, 4, 1, 5, 129, nil),
  ])
  func matchesMLXAndFloat64References(
    dtype: String, causal: Bool, dim: Int, heads: Int, kvHeads: Int, qLen: Int, kLen: Int, chunkRows: Int?
  ) throws {
    let declared = shape(batch: 2, heads: heads, kvHeads: kvHeads, qLen: qLen, kLen: kLen, dim: dim, dtype: dtype,
      causal: causal, chunkRows: chunkRows)
    let (q, k, v) = inputs(declared)
    let before = EngineBoundedAttention.dispatchCount
    let actual = try EngineBoundedAttention.attention(queries: q, keys: k, values: v, shape: declared)
    #expect(EngineBoundedAttention.dispatchCount - before == declared.chunkCount)
    #expect(actual.shape == declared.queryShape)
    #expect(actual.dtype == q.dtype)
    let mlx = EngineBoundedAttention.compare(
      actual, EngineBoundedAttention.reference(queries: q, keys: k, values: v, shape: declared), dtype: dtype)
    let cpu = EngineBoundedAttention.compare(
      actual, EngineBoundedAttentionCommand.cpuAttention(queries: q, keys: k, values: v, shape: declared), dtype: dtype)
    // MLX's float32 reference uses TF32 matmuls unless the process starts with MLX_ENABLE_TF32=0,
    // as the engine executable does; the tolerance is not widened for it.
    if dtype != "float32" || ProcessInfo.processInfo.environment["MLX_ENABLE_TF32"] == "0" {
      #expect(mlx.withinTolerance, "\(mlx)")
    }
    #expect(cpu.withinTolerance, "\(cpu)")
  }

  @Test func explicitScaleIsHonored() throws {
    let declared = shape(scale: 0.03)
    let (q, k, v) = inputs(declared)
    let actual = try EngineBoundedAttention.attention(queries: q, keys: k, values: v, shape: declared)
    let cpu = EngineBoundedAttentionCommand.cpuAttention(queries: q, keys: k, values: v, shape: declared)
    #expect(EngineBoundedAttention.compare(actual, cpu, dtype: "float32").withinTolerance)
    var unscaled = declared
    unscaled.scale = nil
    let other = EngineBoundedAttentionCommand.cpuAttention(queries: q, keys: k, values: v, shape: unscaled)
    #expect(!EngineBoundedAttention.compare(actual, other, dtype: "float32").withinTolerance)
  }

  @Test func cancellationStopsBeforeTheNextChunkOnEveryRepeat() {
    let declared = shape(qLen: 40, kLen: 40, causal: true, chunkRows: 8)
    let (q, k, v) = inputs(declared)
    for cancelAfter in [0, 1, 3, 1, 0] {
      let before = EngineBoundedAttention.dispatchCount
      var completed = 0
      #expect(throws: CoreFailure.self) {
        _ = try EngineBoundedAttention.attention(
          queries: q, keys: k, values: v, shape: declared,
          shouldCancel: { completed >= cancelAfter }, progress: { completed = $0.chunksCompleted })
      }
      #expect(EngineBoundedAttention.dispatchCount - before == cancelAfter)
      #expect(completed == cancelAfter)
    }
    // A full run after the cancelled ones still succeeds and dispatches every chunk.
    let before = EngineBoundedAttention.dispatchCount
    #expect(throws: Never.self) { _ = try EngineBoundedAttention.attention(queries: q, keys: k, values: v, shape: declared) }
    #expect(EngineBoundedAttention.dispatchCount - before == 5)
  }

  @Test func commandParsesDocumentedArgumentsAndRefusesUnknownOnes() throws {
    let options = try EngineBoundedAttentionCommand.parse([
      "--batch", "1", "--heads", "8", "--kv-heads", "2", "--q-len", "16", "--kv-len", "32", "--head-dim", "128",
      "--dtype", "bfloat16", "--causal", "--chunk-rows", "4", "--runs", "3", "--warmups", "0", "--seed", "9",
      "--cancel-after-chunks", "2", "--cpu-reference",
    ])
    #expect(options.shape == shape(batch: 1, heads: 8, kvHeads: 2, qLen: 16, kLen: 32, dim: 128, dtype: "bfloat16",
      causal: true, chunkRows: 4))
    #expect(options.runs == 3 && options.warmups == 0 && options.seed == 9 && options.cancelAfterChunks == 2)
    #expect(options.cpuReference)
    let base = ["--batch", "1", "--heads", "1", "--kv-heads", "1", "--q-len", "1", "--kv-len", "1", "--head-dim", "32"]
    for extra in [["--bogus"], ["--runs", "0"], ["--runs", "51"], ["--seed", "-1"], ["--batch", "2"], ["--scale", "x"],
      ["--warmups"]] {
      #expect(throws: CoreFailure.self, "\(extra)") { try EngineBoundedAttentionCommand.parse(base + extra) }
    }
    #expect(throws: CoreFailure.self) {
      try EngineBoundedAttentionCommand.parse([
        "--batch", "4", "--heads", "32", "--kv-heads", "8", "--q-len", "512", "--kv-len", "512", "--head-dim", "128",
        "--cpu-reference",
      ])
    }
  }

  @Test func cpuReferenceSizeCheckRefusesOverflowingDimensionsWithoutTrapping() {
    #expect(throws: CoreFailure.self) {
      try EngineBoundedAttentionCommand.parse([
        "--batch", "9223372036854775807", "--heads", "2", "--kv-heads", "1", "--q-len", "4", "--kv-len", "4",
        "--head-dim", "64", "--cpu-reference",
      ])
    }
    var output: [String] = []
    let status = EngineBoundedAttentionCommand.run([
      "--batch", "9223372036854775807", "--heads", "9223372036854775807", "--kv-heads", "1", "--q-len", "4",
      "--kv-len", "4", "--head-dim", "64", "--cpu-reference",
    ]) { output.append($0) }
    #expect(status == 2)
    #expect(output.count == 1 && output[0].contains(#""refused":true"#) && output[0].contains(#""dispatches":0"#))
  }

  @Test(arguments: ["nan", "inf", "-inf"])
  func nonFiniteScaleStillWritesARefusalReceipt(scale: String) throws {
    var output: [String] = []
    let status = EngineBoundedAttentionCommand.run([
      "--batch", "1", "--heads", "2", "--kv-heads", "1", "--q-len", "4", "--kv-len", "4", "--head-dim", "64",
      "--scale", scale,
    ]) { output.append($0) }
    #expect(status == 2)
    #expect(output.count == 1)
    let receipt = try JSONSerialization.jsonObject(with: Data(output.first!.utf8)) as? [String: Any]
    #expect(receipt?["refused"] as? Bool == true)
    #expect(receipt?["dispatches"] as? Int == 0)
    #expect((receipt?["shape"] as? [String: Any])?["scale"] as? String == scale)
  }
}
