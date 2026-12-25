// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import MLXLLM
import MLXLMCommon
import MLXNN
import Testing
@testable import OrvletEngine

/// Regression suite for the MLX 0.32.3 batched-vs-serial greedy divergence
/// (MLXContinuousBatchV153Row1199Tests): MLX 0.32's qmv_wide quantized-kernel route for M>=2
/// rounded ~1 bf16 ulp away from the M=1 qmv kernel, so batched greedy text diverged from
/// serial. patches/mlx-swift-quantized-kernel-parity-rows-1120-1280.patch disables that route
/// (and the qmm_splitk prefill route that broke prefix-reuse parity, row 1280); these tests
/// pin bit-exact batch invariance at the op level and through the real model. Teacher-forces
/// identical rows at batch width 1 and 3 and
/// reports, per decode step, the max absolute logit difference and the serial top-1/top-2 logit
/// gap, so rounding flips (tiny gap) are distinguishable from a wrong batched computation (large
/// delta). Set ORVLET_ENGINE_TEST_MODEL_HOME to the user home whose .orvlet/models contains
/// mlx-community--Qwen3-0.6B-4bit.
@Suite(.serialized) struct MLXBatchLogitProbeTests {
  init() { MetalLibraryAnchor.register }

  /// Op-level discriminator: does MLX 0.32 quantized matmul give the same result for a row inside
  /// a width-3 batch as alone at width 1? Also checks plain bf16/fp16 matmul for reference.
  @Test func batchedQuantizedMatmulMatchesSingleRow() {
    func maxDelta(_ a: MLXArray, _ b: MLXArray) -> Float {
      let d = MLX.abs(a.asType(.float32) - b.asType(.float32)).max()
      eval([d])
      return d.item(Float.self)
    }
    for (k, n) in [(1024, 1024), (1024, 3072), (3072, 1024), (1024, 2048), (2048, 1024), (1024, 151936)] {
      // bf16 before quantizing, like the real checkpoint: scales/biases and the output stay bf16.
      let w = (MLXRandom.normal([n, k]) * 0.05).asType(.bfloat16)
      let (wq, scales, biases) = MLX.quantized(w, groupSize: 64, bits: 4)
      let x = MLXRandom.normal([3, k]).asType(.bfloat16)
      let batched = MLX.quantizedMM(x, wq, scales: scales, biases: biases, transpose: true, groupSize: 64, bits: 4)
      let single = MLX.quantizedMM(x[0..<1, .ellipsis], wq, scales: scales, biases: biases, transpose: true, groupSize: 64, bits: 4)
      let plainB = matmul(x, w.T.asType(.bfloat16))
      let plainS = matmul(x[0..<1, .ellipsis], w.T.asType(.bfloat16))
      let qDelta = maxDelta(batched[0..<1, .ellipsis], single)
      print(String(format: "[op-probe] k=%d n=%d quantizedDelta=%.6f plainBf16Delta=%.6f |y|max=%.3f outDtype=%@ scalesDtype=%@",
        k, n, qDelta, maxDelta(plainB[0..<1, .ellipsis], plainS),
        MLX.abs(batched.asType(.float32)).max().item(Float.self), "\(batched.dtype)", "\(scales.dtype)"))
      // Bit-exact batch invariance is the row-1120 greedy-parity contract's foundation; MLX
      // 0.32's qmv_wide route broke it (see patches/mlx-swift-quantized-kernel-parity-rows-1120-1280.patch).
      #expect(qDelta == 0, "quantized matmul row must not depend on batch width (k=\(k) n=\(n))")
    }
  }

  /// Op-level discriminator 3 (row 1280 prefix reuse): a row computed inside a long prefill
  /// (M=350, qmm/qmm_splitk route) must equal the same row computed in a short suffix prefill
  /// (M=20, qmv route), or prefix-reuse greedy output cannot match cold output.
  @Test func quantizedMatmulShapeInvarianceAcrossPrefillBoundary() {
    func maxDelta(_ a: MLXArray, _ b: MLXArray) -> Float {
      let d = MLX.abs(a.asType(.float32) - b.asType(.float32)).max()
      eval([d])
      return d.item(Float.self)
    }
    for (k, n) in [(1024, 3072), (3072, 1024), (1024, 2048), (1024, 151936)] {
      let w = (MLXRandom.normal([n, k]) * 0.05).asType(.bfloat16)
      let (wq, scales, biases) = MLX.quantized(w, groupSize: 64, bits: 4)
      func mm(_ x: MLXArray) -> MLXArray {
        MLX.quantizedMM(x, wq, scales: scales, biases: biases, transpose: true, groupSize: 64, bits: 4)
      }
      let xBig = MLXRandom.normal([350, k]).asType(.bfloat16)
      let yBig = mm(xBig)
      let ySuffix = mm(xBig[330..<350, .ellipsis])
      let ySingle = mm(xBig[349..<350, .ellipsis])
      let suffixDelta = maxDelta(ySuffix, yBig[330..<350, .ellipsis])
      let singleDelta = maxDelta(ySingle, yBig[349..<350, .ellipsis])
      print(String(format: "[shape-probe] k=%d n=%d suffix20-vs-big350=%.6f single1-vs-big350=%.6f",
        k, n, suffixDelta, singleDelta))
      // Diagnostic only: bit-equality across the qmv/qmm dispatch boundary was never guaranteed
      // (it also differs on MLX 0.31.6). The pinned regression for the qmm_splitk route is the
      // real-model exact-text equality in MLXBatchedPrefixReuseV153Row1280Tests; these printed
      // deltas document the remaining cross-boundary rounding so a future kernel change that
      // widens it is visible in test output.
    }
  }

  /// Op-level discriminator 2: scalar-offset RoPE (serial decode) vs array-offset RoPE (batched
  /// decode through BatchPositionedKVCache.ropeOffset) on identical rows and positions.
  @Test func arrayOffsetRopeMatchesScalarOffset() {
    func maxDelta(_ a: MLXArray, _ b: MLXArray) -> Float {
      let d = MLX.abs(a.asType(.float32) - b.asType(.float32)).max()
      eval([d])
      return d.item(Float.self)
    }
    let rope = RoPE(dimensions: 128, traditional: false, base: 1_000_000)
    for position in [20, 57, 300] {
      let x = MLXRandom.normal([3, 16, 1, 128]).asType(.bfloat16)
      let batched = rope(x, offset: MLXArray([Int32(position), Int32(position), Int32(position)]))
      let single = rope(x[0..<1, .ellipsis], offset: position)
      let delta = maxDelta(batched[0..<1, .ellipsis], single)
      print(String(format: "[rope-probe] position=%d delta=%.6f |y|max=%.3f",
        position, delta, MLX.abs(batched.asType(.float32)).max().item(Float.self)))
      #expect(delta == 0, "array-offset RoPE must match scalar-offset RoPE per row")
      // fp32 reference tells us which path is closer to true.
      let xf = x.asType(.float32)
      let refB = rope(xf, offset: MLXArray([Int32(position), Int32(position), Int32(position)]))
      let refS = rope(xf[0..<1, .ellipsis], offset: position)
      print(String(format: "[rope-probe] position=%d fp32 batched-vs-scalar delta=%.6f", position,
        maxDelta(refB[0..<1, .ellipsis], refS)))
    }
  }

  @Test func batchedLogitsMatchSerialWithinRounding() async throws {
    guard let home = ProcessInfo.processInfo.environment["ORVLET_ENGINE_TEST_MODEL_HOME"] else {
      print("skipped: set ORVLET_ENGINE_TEST_MODEL_HOME")
      return
    }
    let directory = URL(fileURLWithPath: home)
      .appendingPathComponent(".orvlet/models/mlx-community--Qwen3-0.6B-4bit")
    guard FileManager.default.fileExists(atPath: directory.appendingPathComponent("config.json").path) else {
      print("skipped: model directory not found at \(directory.path)")
      return
    }
    let container = try await LLMModelFactory.shared.loadContainer(from: directory, using: NativeMLXTokenizerLoader())
    let prompt = "Write an 80-word story about a lighthouse in a storm. Use complete sentences."

    let report = try await container.perform { context -> [String] in
      let model = context.model
      let ids = context.tokenizer.encode(text: prompt)
      func forward(_ tokens: MLXArray, _ cache: [KVCache]?) -> MLXArray {
        model(LMInput.Text(tokens: tokens), cache: cache, state: nil).logits
      }
      /// Width-`rows` pass: per-row width-1 prefill, then teacher-forced decode of `feed`.
      /// Returns row 0's logits at the prefill position and after each fed token.
      func pass(rows: Int, feed: [Int]) -> [[Float]] {
        let caches = (0..<rows).map { _ in (try? model.newCache(parameters: nil)) ?? [] }
        var collected: [[Float]] = []
        let promptArray = MLXArray(ids.map(Int32.init))[.newAxis, .ellipsis]
        for row in 0..<rows {
          let logits = forward(promptArray, caches[row].isEmpty ? nil : caches[row])
          let last = logits[0, -1].asType(.float32)
          eval([last] + caches[row].flatMap { $0.state })
          if row == 0 { collected.append(last.asArray(Float.self)) }
        }
        for token in feed {
          let tokens = MLXArray([Int32](repeating: Int32(token), count: rows)).reshaped(rows, 1)
          let cacheArg: [KVCache]? = rows == 1
            ? (caches[0].isEmpty ? nil : caches[0])
            : caches[0].indices.map { layer in MLXBatchLogitProbeKVView(caches: caches.map { $0[layer] }) }
          let logits = forward(tokens, cacheArg)
          let first = logits[0, 0].asType(.float32)
          eval([first] + caches.flatMap { $0.flatMap { $0.state } })
          collected.append(first.asArray(Float.self))
        }
        return collected
      }

      // Serial greedy feed (40 tokens) from a plain width-1 pass.
      var feed: [Int] = []
      do {
        let cache = (try? model.newCache(parameters: nil)) ?? []
        let cacheArg: [KVCache]? = cache.isEmpty ? nil : cache
        var logits = forward(MLXArray(ids.map(Int32.init))[.newAxis, .ellipsis], cacheArg)
        eval([logits])
        var pick = logits[0, -1].asType(.float32).argMax(axis: -1).item(Int.self)
        feed.append(pick)
        for _ in 0..<39 {
          logits = forward(MLXArray([Int32(pick)]).reshaped(1, 1), cacheArg)
          eval([logits])
          pick = logits[0, 0].asType(.float32).argMax(axis: -1).item(Int.self)
          feed.append(pick)
        }
      }

      let serial = pass(rows: 1, feed: Array(feed.dropLast()))
      let batched = pass(rows: 3, feed: Array(feed.dropLast()))
      var lines: [String] = []
      for step in 0..<min(serial.count, batched.count) {
        let s = serial[step], b = batched[step]
        var maxDelta: Float = 0
        for i in s.indices { maxDelta = max(maxDelta, abs(s[i] - b[i])) }
        var top1 = 0
        for i in s.indices where s[i] > s[top1] { top1 = i }
        var second: Float = -.infinity
        for i in s.indices where i != top1 { second = max(second, s[i]) }
        var bTop1 = 0
        for i in b.indices where b[i] > b[bTop1] { bTop1 = i }
        lines.append(String(format: "step %2d maxDelta=%.5f serialTopGap=%.5f argmax %@ (s=%d b=%d)",
          step, maxDelta, s[top1] - second, top1 == bTop1 ? "same" : "FLIP", top1, bTop1))
        #expect(maxDelta == 0, "teacher-forced batched logits must be bit-identical to serial at step \(step)")
      }
      lines.append("serial text: " + context.tokenizer.decode(tokenIds: feed))
      return lines
    }
    for line in report { print("[batch-probe] \(line)") }
  }
}

/// Test-only per-row attention cache view matching the batch driver's structure (per-row SDPA
/// over each row's own cache; linears run batched), so the probe isolates batched-linear rounding.
private final class MLXBatchLogitProbeKVView: BatchPositionedKVCache, KVCacheAttentionProtocol {
  private let caches: [any KVCache]
  init(caches: [any KVCache]) { self.caches = caches }
  var offset: Int { caches.map(\.offset).max() ?? 0 }
  var maxSize: Int? { nil }
  var batchOffset: MLXArray { MLXArray(caches.map { Int32($0.offset) }) }
  var state: [MLXArray] { get { [] } set {} }
  var metaState: [String] { get { [""] } set {} }
  var isTrimmable: Bool { false }
  func innerState() -> [MLXArray] { [] }
  func isTrimmable(after positions: Int) -> Bool { false }
  @discardableResult func trim(_ count: Int) -> Int { 0 }
  func prepare(lengths: [Int]?) {}
  func prepare(lengths: MLXArray?) {}
  func finalize() {}
  func makeMask(n: Int, windowSize: Int?, returnArray: Bool) -> MLXFast.ScaledDotProductAttentionMaskMode { .none }
  func updateAndAttend(queries: MLXArray, keys: MLXArray, values: MLXArray, scale: Float,
    mask: MLXFast.ScaledDotProductAttentionMaskMode) -> MLXArray {
    var outputs: [MLXArray] = []
    for (index, cache) in caches.enumerated() {
      let row = index..<(index + 1)
      let (rowKeys, rowValues) = cache.update(keys: keys[row, .ellipsis], values: values[row, .ellipsis])
      outputs.append(MLXFast.scaledDotProductAttention(queries: queries[row, .ellipsis], keys: rowKeys,
        values: rowValues, scale: scale, mask: .none))
    }
    return concatenated(outputs, axis: 0)
  }
  func update(keys: MLXArray, values: MLXArray) -> (MLXArray, MLXArray) {
    preconditionFailure("probe view attends per-row")
  }
  func copy() -> any KVCache { MLXBatchLogitProbeKVView(caches: caches.map { $0.copy() }) }
}
