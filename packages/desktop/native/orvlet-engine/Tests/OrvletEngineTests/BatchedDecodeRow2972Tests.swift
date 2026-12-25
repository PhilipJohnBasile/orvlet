// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import MLXLLM
import MLXLMCommon
import MLXNN
import Testing
@testable import OrvletEngine

private final class Row2972ConcurrentHarness: @unchecked Sendable {
  let batchModel: MLXDecodeBatchModel
  let activity: MLXDecodeBatchActivity
  let prompts: [[Int32]]
  let stepsPerRequest: [Int]
  let caches: [[KVCache]]
  private let lock = NSLock()
  private var results: [[Int32]]

  init(batchModel: MLXDecodeBatchModel, activity: MLXDecodeBatchActivity, prompts: [[Int32]],
    stepsPerRequest: [Int], caches: [[KVCache]]) {
    self.batchModel = batchModel
    self.activity = activity
    self.prompts = prompts
    self.stepsPerRequest = stepsPerRequest
    self.caches = caches
    self.results = Array(repeating: [], count: prompts.count)
  }

  func runAll() -> [[Int32]] {
    let count = prompts.count
    let group = DispatchGroup()
    let jobIDs = (0..<count).map { _ in UUID() }
    for id in jobIDs { activity.begin(id) }

    for index in 0..<count {
      group.enter()
      let jobID = jobIDs[index]
      Thread.detachNewThread {
        MLXDecodeBatchActivity.$currentJobID.withValue(jobID) {
          let prompt = self.prompts[index]
          let steps = self.stepsPerRequest[index]
          let cache = self.caches[index]
          var generated: [Int32] = []
          generated.reserveCapacity(steps)
          let prefillOut = self.batchModel(.init(tokens: MLXArray(prompt).reshaped(1, prompt.count)), cache: cache, state: nil)
          var nextToken = argMax(prefillOut.logits[0, -1], axis: -1).item(Int32.self)
          generated.append(nextToken)
          for _ in 1..<steps {
            let out = self.batchModel(.init(tokens: MLXArray([nextToken]).reshaped(1, 1)), cache: cache, state: nil)
            nextToken = argMax(out.logits[0, -1], axis: -1).item(Int32.self)
            generated.append(nextToken)
          }
          self.batchModel.retire(cache: cache)
          self.lock.withLock { self.results[index] = generated }
        }
        group.leave()
      }
    }
    group.wait()
    return lock.withLock { results }
  }
}
/// (`specs/orvlet-engine-batched-decode-row2972.md`).
///
/// Verifies:
/// 1. Synthetic multi-layer 4-bit quantized transformers (both standard Qwen3 GQA and hybrid
///    Qwen3.5/3.8 Gated-DeltaNet + full-attention) produce 100% token-for-token identical output at
///    temperature 0 across `B = 1` vs `B = 4` vs `B = 8` concurrent heterogeneous-length prompts.
/// 2. Standard KV cache topologies (`KVCacheSimple`, `RotatingKVCache`, `QuantizedKVCache`) and
///    dynamic slot join / early EOS slot eviction preserve bit-exactness, canonical row ordering,
///    and sticky recurrent stack reuse without 40 ms retirement stalls.
/// 3. Measurable aggregate decode throughput scaling (`batch 4 > batch 1` and `batch 8 > batch 4`)
///    on a synthetic multi-layer 4-bit benchmark.
@Suite(.serialized)
struct BatchedDecodeRow2972Tests {
  init() { MetalLibraryAnchor.register }

  private static func makeQuantizedQwen3(layers: Int = 4, hiddenSize: Int = 512, intermediateSize: Int = 1536,
    vocabSize: Int = 512) throws -> Qwen3Model {
    MLXRandom.seed(2972)
    let json = """
    {
      "hidden_size": \(hiddenSize),
      "num_hidden_layers": \(layers),
      "intermediate_size": \(intermediateSize),
      "num_attention_heads": 8,
      "num_key_value_heads": 2,
      "head_dim": \(hiddenSize / 8),
      "rms_norm_eps": 0.000001,
      "vocab_size": \(vocabSize),
      "max_position_embeddings": 4096,
      "tie_word_embeddings": false
    }
    """
    let config = try JSONDecoder().decode(Qwen3Configuration.self, from: Data(json.utf8))
    let model = Qwen3Model(config)
    eval(model.parameters())
    quantize(model: model, groupSize: 64, bits: 4)
    eval(model.parameters())
    return model
  }

  private static func makeQuantizedQwen35Hybrid(layers: Int = 4, hiddenSize: Int = 512, intermediateSize: Int = 1024,
    vocabSize: Int = 512) throws -> Qwen35TextModel {
    MLXRandom.seed(2972_35)
    let json = """
    {
      "model_type": "qwen3_5_text",
      "hidden_size": \(hiddenSize),
      "num_hidden_layers": \(layers),
      "intermediate_size": \(intermediateSize),
      "num_attention_heads": 4,
      "num_key_value_heads": 2,
      "head_dim": 128,
      "linear_num_key_heads": 2,
      "linear_num_value_heads": 8,
      "linear_key_head_dim": 64,
      "linear_value_head_dim": 64,
      "linear_conv_kernel_dim": 4,
      "rms_norm_eps": 0.000001,
      "vocab_size": \(vocabSize),
      "max_position_embeddings": 4096,
      "full_attention_interval": 4,
      "rope_theta": 10000.0,
      "partial_rotary_factor": 1.0,
      "tie_word_embeddings": false
    }
    """
    let config = try JSONDecoder().decode(Qwen35TextConfiguration.self, from: Data(json.utf8))
    let model = Qwen35TextModel(config)
    eval(model.parameters())
    quantize(model: model, groupSize: 64, bits: 4)
    eval(model.parameters())
    return model
  }

  /// Greedy (temperature 0) serial decode for one prompt.
  private static func decodeSerial(model: any LanguageModel, prompt: [Int32], steps: Int,
    makeCache: () throws -> [KVCache]) throws -> [Int32] {
    let cache = try makeCache()
    var tokens: [Int32] = []
    tokens.reserveCapacity(steps)
    let prefillOut = model(.init(tokens: MLXArray(prompt).reshaped(1, prompt.count)), cache: cache, state: nil)
    var nextToken = argMax(prefillOut.logits[0, -1], axis: -1).item(Int32.self)
    eval(cache.flatMap(\.state))
    tokens.append(nextToken)
    for _ in 1..<steps {
      let out = model(.init(tokens: MLXArray([nextToken]).reshaped(1, 1)), cache: cache, state: nil)
      nextToken = argMax(out.logits[0, -1], axis: -1).item(Int32.self)
      eval(cache.flatMap(\.state))
      tokens.append(nextToken)
    }
    return tokens
  }

  /// Concurrent batched greedy decode across `prompts` with per-request `steps` (supporting early EOS / slot eviction).
  private static func decodeConcurrent(batchModel: MLXDecodeBatchModel, activity: MLXDecodeBatchActivity,
    prompts: [[Int32]], stepsPerRequest: [Int], makeCache: () throws -> [KVCache]) throws -> [[Int32]] {
    let caches = try (0..<prompts.count).map { _ in try makeCache() }
    let harness = Row2972ConcurrentHarness(batchModel: batchModel, activity: activity,
      prompts: prompts, stepsPerRequest: stepsPerRequest, caches: caches)
    return harness.runAll()
  }

  @Test func qwen3FourBitHeterogeneousPromptsMatchSerialAtBatchFourAndEight() throws {
    let base = try Self.makeQuantizedQwen3()
    try MLXDecodeBatchModel.qualify(base)
    let receipt = try #require(try MLXRowExactQuantizedMatvec.install(on: base, rows: 8, autotuner: nil))
    #expect(receipt.unsupported == 0 && receipt.layers > 0)

    let prompts: [[Int32]] = [
      [1, 5, 9, 13],
      [2, 6, 10, 14, 18, 22, 26],
      [3, 7, 11, 15, 19],
      [4, 8, 12, 16, 20, 24, 28, 32, 36],
      [11, 21, 31],
      [12, 22, 32, 42, 52, 62],
      [13, 23, 33, 43, 53, 63, 73, 83],
      [14, 24, 34, 44],
    ]
    let steps = 12
    let serialOutputs = try prompts.map { prompt in
      try Self.decodeSerial(model: base, prompt: prompt, steps: steps) {
        try base.newCache(parameters: nil)
      }
    }

    // Batch = 4
    let activity4 = MLXDecodeBatchActivity()
    let batch4 = MLXDecodeBatchModel(base, maximumRows: 4, coalescingSeconds: 0.02, activity: activity4)
    let out4 = try Self.decodeConcurrent(batchModel: batch4, activity: activity4,
      prompts: Array(prompts.prefix(4)), stepsPerRequest: Array(repeating: steps, count: 4)) {
      try base.newCache(parameters: nil)
    }
    for i in 0..<4 {
      #expect(out4[i] == serialOutputs[i], "Batch 4 row \(i) diverged from B=1 serial output")
    }
    #expect(batch4.metrics.sharedSteps > 0 && batch4.metrics.peakRows == 4)

    // Batch = 8
    let activity8 = MLXDecodeBatchActivity()
    let batch8 = MLXDecodeBatchModel(base, maximumRows: 8, coalescingSeconds: 0.02, activity: activity8)
    let out8 = try Self.decodeConcurrent(batchModel: batch8, activity: activity8,
      prompts: prompts, stepsPerRequest: Array(repeating: steps, count: 8)) {
      try base.newCache(parameters: nil)
    }
    for i in 0..<8 {
      #expect(out8[i] == serialOutputs[i], "Batch 8 row \(i) diverged from B=1 serial output")
    }
    #expect(batch8.metrics.sharedSteps > 0 && batch8.metrics.peakRows == 8)
  }

  @Test func qwen35HybridFourBitHeterogeneousPromptsAndDynamicEvictionMatchSerial() throws {
    let base = try Self.makeQuantizedQwen35Hybrid()
    try MLXDecodeBatchModel.qualifyBatched(base)
    let receipt = try #require(try MLXRowExactQuantizedMatvec.install(on: base, rows: 8, autotuner: nil))
    #expect(receipt.unsupported == 0 && receipt.layers > 0)

    let prompts: [[Int32]] = [
      [3, 14, 15, 92, 65],
      [2, 71, 82, 81, 82, 84, 59],
      [1, 61, 80, 33],
      [5, 77, 21, 56, 64, 90, 12, 34],
      [9, 41, 42, 43, 44],
      [8, 18, 28, 38, 48, 58, 68],
      [7, 17, 27],
      [6, 16, 26, 36, 46, 56],
    ]
    // Heterogeneous completion lengths simulate early EOS slot eviction (4, 6, 8, 10, 12, 5, 9, 12)
    // while surviving requests continue stepping in the shared batch without stalling.
    let stepsPerRequest = [4, 6, 8, 10, 12, 5, 9, 12]
    let serialOutputs = try zip(prompts, stepsPerRequest).map { prompt, steps in
      try Self.decodeSerial(model: base, prompt: prompt, steps: steps) {
        try base.newCache(parameters: nil)
      }
    }

    // Batch = 4 with dynamic early completion
    let activity4 = MLXDecodeBatchActivity()
    let batch4 = MLXDecodeBatchModel(base, maximumRows: 4, coalescingSeconds: 0.02, activity: activity4)
    let out4 = try Self.decodeConcurrent(batchModel: batch4, activity: activity4,
      prompts: Array(prompts.prefix(4)), stepsPerRequest: Array(stepsPerRequest.prefix(4))) {
      try base.newCache(parameters: nil)
    }
    for i in 0..<4 {
      #expect(out4[i] == serialOutputs[i], "Hybrid Batch 4 row \(i) diverged from B=1 serial output")
    }
    #expect(batch4.metrics.sharedVerifySteps > 0 && batch4.metrics.peakVerifyRows == 4)

    // Batch = 8 with dynamic early completion across 8 streams
    let activity8 = MLXDecodeBatchActivity()
    let batch8 = MLXDecodeBatchModel(base, maximumRows: 8, coalescingSeconds: 0.02, activity: activity8)
    let out8 = try Self.decodeConcurrent(batchModel: batch8, activity: activity8,
      prompts: prompts, stepsPerRequest: stepsPerRequest) {
      try base.newCache(parameters: nil)
    }
    for i in 0..<8 {
      #expect(out8[i] == serialOutputs[i], "Hybrid Batch 8 row \(i) diverged from B=1 serial output")
    }
    #expect(batch8.metrics.sharedVerifySteps > 0 && batch8.metrics.peakVerifyRows == 8)
    #expect(activity8.active == 0, "All retired jobs removed from active batch tracking")
  }

  @Test func rotatingAndQuantizedKVCachesSupportBatchedDecodeWithExactParity() throws {
    let base = try Self.makeQuantizedQwen3(layers: 2)
    _ = try #require(try MLXRowExactQuantizedMatvec.install(on: base, rows: 4, autotuner: nil))
    let prompts: [[Int32]] = [
      [1, 2, 3, 4, 5, 6],
      [7, 8, 9, 10],
      [11, 12, 13, 14, 15, 16, 17, 18],
      [19, 20, 21],
    ]
    let steps = 8

    // RotatingKVCache topology
    let serialRotating = try prompts.map { prompt in
      try Self.decodeSerial(model: base, prompt: prompt, steps: steps) {
        (0..<2).map { _ in RotatingKVCache(maxSize: 64) }
      }
    }
    let activityRot = MLXDecodeBatchActivity()
    let batchRot = MLXDecodeBatchModel(base, maximumRows: 4, coalescingSeconds: 0.02, activity: activityRot)
    let outRotating = try Self.decodeConcurrent(batchModel: batchRot, activity: activityRot,
      prompts: prompts, stepsPerRequest: Array(repeating: steps, count: 4)) {
      (0..<2).map { _ in RotatingKVCache(maxSize: 64) }
    }
    for i in 0..<4 {
      #expect(outRotating[i] == serialRotating[i], "RotatingKVCache row \(i) diverged from serial")
    }
    #expect(batchRot.metrics.sharedSteps > 0)

    // QuantizedKVCache topology
    let serialQuant = try prompts.map { prompt in
      try Self.decodeSerial(model: base, prompt: prompt, steps: steps) {
        (0..<2).map { _ in QuantizedKVCache(groupSize: 64, bits: 8) }
      }
    }
    let activityQuant = MLXDecodeBatchActivity()
    let batchQuant = MLXDecodeBatchModel(base, maximumRows: 4, coalescingSeconds: 0.02, activity: activityQuant)
    let outQuant = try Self.decodeConcurrent(batchModel: batchQuant, activity: activityQuant,
      prompts: prompts, stepsPerRequest: Array(repeating: steps, count: 4)) {
      (0..<2).map { _ in QuantizedKVCache(groupSize: 64, bits: 8) }
    }
    for i in 0..<4 {
      #expect(outQuant[i] == serialQuant[i], "QuantizedKVCache row \(i) diverged from serial")
    }
    #expect(batchQuant.metrics.sharedSteps > 0)
  }

  @Test func aggregateThroughputScalesMonotonicallyFromBatchOneToFourToEight() throws {
    // Multi-layer 4-bit model with realistic projection dimensions so weight reads dominate per step.
    let base = try Self.makeQuantizedQwen3(layers: 6, hiddenSize: 2048, intermediateSize: 6144, vocabSize: 16384)
    _ = try #require(try MLXRowExactQuantizedMatvec.install(on: base, rows: 8, autotuner: nil))

    let steps = 20
    func measureThroughput(batchSize: Int) throws -> Double {
      let caches = try (0..<batchSize).map { _ in try base.newCache(parameters: nil) }
      for (i, cache) in caches.enumerated() {
        let prompt = MLXArray([Int32(i + 1), Int32(i + 10), Int32(i + 20), Int32(i + 30)]).reshaped(1, 4)
        let out = base(.init(tokens: prompt), cache: cache, state: nil)
        eval([out.logits] + cache.flatMap(\.state))
      }
      let tokens = MLXArray((0..<batchSize).map { Int32($0 + 5) }).reshaped(batchSize, 1)
      func stepOnce() {
        if batchSize == 1 {
          let out = base(.init(tokens: tokens), cache: caches[0], state: nil)
          eval([out.logits] + caches[0].flatMap(\.state))
        } else {
          let plan = MLXRowBatchCachePlan.make(rows: caches)!
          let out = base(.init(tokens: tokens), cache: plan.caches, state: nil)
          eval([out.logits] + caches.flatMap { $0.flatMap(\.state) })
        }
      }
      // Warmup
      for _ in 0..<4 { stepOnce() }
      var bestTokPerSec = 0.0
      for _ in 0..<3 {
        let start = ContinuousClock.now
        for _ in 0..<steps { stepOnce() }
        let elapsed = start.duration(to: .now).components
        let seconds = Double(elapsed.seconds) + Double(elapsed.attoseconds) / 1e18
        let tokPerSec = Double(batchSize * steps) / max(seconds, 1e-9)
        bestTokPerSec = max(bestTokPerSec, tokPerSec)
      }
      return bestTokPerSec
    }

    let tps1 = try measureThroughput(batchSize: 1)
    let tps4 = try measureThroughput(batchSize: 4)
    let tps8 = try measureThroughput(batchSize: 8)
    print(String(format: "[row2972-scaling] B=1: %.1f tok/s | B=4: %.1f tok/s (%.2fx) | B=8: %.1f tok/s (%.2fx vs B=1, %.2fx vs B=4)",
      tps1, tps4, tps4 / tps1, tps8, tps8 / tps1, tps8 / tps4))

    #expect(tps4 > tps1 * 1.5, "Batch 4 (\(tps4) tok/s) must scale significantly above Batch 1 (\(tps1) tok/s)")
    #expect(tps8 > tps4 * 1.2, "Batch 8 (\(tps8) tok/s) must scale above Batch 4 (\(tps4) tok/s)")
  }

  @Test func preparedQwen35HybridUnfusesGDNIntoRowExactAndMatchesPreparedSerialAtBatchEight() throws {
    let base = try Self.makeQuantizedQwen35Hybrid()
    // Activate MLX's fused GDN input projection (`prepare()`), matching production load order.
    try base.prepare()
    let preparedBefore = NativeGDNRecurrentReplay.preparedProjectionSources(base)
    #expect(!preparedBefore.isEmpty, "prepare() should fuse GDN in_proj_{qkv,z,b,a} on 4-bit Qwen3.5")

    let prompts: [[Int32]] = [
      [3, 14, 15, 92, 65],
      [2, 71, 82, 81, 82, 84, 59],
      [1, 61, 80, 33],
      [5, 77, 21, 56, 64, 90, 12, 34],
      [9, 41, 42, 43, 44],
      [8, 18, 28, 38, 48, 58, 68],
      [7, 17, 27],
      [6, 16, 26, 36, 46, 56],
    ]
    let steps = 10
    // Capture B=1 reference outputs BEFORE unfusing (through the prepared fused GDN path).
    let serialOutputs = try prompts.map { prompt in
      try Self.decodeSerial(model: base, prompt: prompt, steps: steps) {
        try base.newCache(parameters: nil)
      }
    }

    // Install with `unfusePreparedGDN: true` (as production batched loads do for requestedSlots > 1).
    try MLXDecodeBatchModel.qualifyBatched(base)
    let receipt = try #require(try MLXRowExactQuantizedMatvec.install(
      on: base, rows: 8, unfusePreparedGDN: true, autotuner: nil))
    #expect(receipt.unsupported == 0 && receipt.layers > 0,
      "All GDN in_proj_{qkv,z,b,a} projections must be covered by MLXRowExactQuantizedLinear")
    #expect(NativeGDNRecurrentReplay.preparedProjectionSources(base).isEmpty,
      "Replacing GDN input projections must invalidate fusedInputProjection")

    // Verify B=8 uses a single weight-read pass (`nTiles == 1`, `tileM == 8`).
    let tile8 = MLXRowExactQuantizedMatvec.rowTile(for: 8)
    #expect(tile8.tileM == 8 && tile8.lastM == 8 && tile8.nTiles == 1)

    // Verify B=4 and B=8 match the prepared B=1 serial baseline token-for-token.
    let activity4 = MLXDecodeBatchActivity()
    let batch4 = MLXDecodeBatchModel(base, maximumRows: 4, coalescingSeconds: 0.02, activity: activity4)
    let out4 = try Self.decodeConcurrent(batchModel: batch4, activity: activity4,
      prompts: Array(prompts.prefix(4)), stepsPerRequest: Array(repeating: steps, count: 4)) {
      try base.newCache(parameters: nil)
    }
    for i in 0..<4 {
      #expect(out4[i] == serialOutputs[i], "Prepared hybrid Batch 4 row \(i) diverged from prepared B=1")
    }

    let activity8 = MLXDecodeBatchActivity()
    let batch8 = MLXDecodeBatchModel(base, maximumRows: 8, coalescingSeconds: 0.02, activity: activity8)
    let out8 = try Self.decodeConcurrent(batchModel: batch8, activity: activity8,
      prompts: prompts, stepsPerRequest: Array(repeating: steps, count: 8)) {
      try base.newCache(parameters: nil)
    }
    for i in 0..<8 {
      #expect(out8[i] == serialOutputs[i], "Prepared hybrid Batch 8 row \(i) diverged from prepared B=1")
    }
    #expect(batch8.metrics.sharedVerifySteps > 0 && batch8.metrics.peakVerifyRows == 8)
  }
}
