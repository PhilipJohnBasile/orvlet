// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import MLXLLM
import MLXLMCommon
import MLXNN
import Testing
@testable import OrvletEngine

private final class Row678ForwardObservation: @unchecked Sendable {
  private let lock = NSLock()
  private var rowCounts: [Int] = []
  private var maskModes: [String] = []

  func record(rows: Int, mask: MLXFast.ScaledDotProductAttentionMaskMode) {
    let kind: String
    switch mask {
    case .none: kind = "none"
    case .causal: kind = "causal"
    default: kind = "array"
    }
    lock.lock()
    rowCounts.append(rows)
    maskModes.append(kind)
    lock.unlock()
  }

  var snapshot: (rows: [Int], masks: [String]) {
    lock.lock()
    defer { lock.unlock() }
    return (rowCounts, maskModes)
  }
}

/// A tiny deterministic language model on the qualified route: a single-cache mask and attention
/// through `attentionWithCacheUpdate`. It records the batch width and mask it receives; no downloaded
/// weights are involved.
private final class Row678ForwardProbe: Module, LanguageModel {
  private let observation: Row678ForwardObservation
  let usesDenseUpdate: Bool

  init(observation: Row678ForwardObservation, usesDenseUpdate: Bool = false) {
    self.observation = observation
    self.usesDenseUpdate = usesDenseUpdate
    super.init()
  }

  func prepare(_ input: LMInput, cache: [KVCache], state: LMOutput.State?, prefill: PrefillParameters) throws -> PrepareResult {
    .tokens(input.text)
  }

  func callAsFunction(_ input: LMInput.Text, cache: [KVCache]?, state: LMOutput.State?) -> LMOutput {
    let rows = input.tokens.dim(0)
    let count = input.tokens.dim(1)
    let hidden = input.tokens.asType(.float32).reshaped(rows, count, 1)
    let mask = createAttentionMask(h: hidden, cache: cache?.first)
    observation.record(rows: rows, mask: mask)
    let x = input.tokens.asType(.float32).reshaped(rows, 1, count, 1)
    var attended = x
    for layer in cache ?? [] {
      if usesDenseUpdate {
        let (keys, values) = layer.update(keys: x, values: x)
        attended = MLXFast.scaledDotProductAttention(queries: x, keys: keys, values: values, scale: 1, mask: mask)
      } else {
        attended = attentionWithCacheUpdate(queries: x, keys: x, values: x, cache: layer, scale: 1, mask: mask)
      }
    }
    // Logit 0 is the token, logit 1 the attention output over this row's cache.
    let logits = concatenated([x.reshaped(rows, count, 1), attended.reshaped(rows, count, 1)], axis: -1)
    return LMOutput(logits: logits)
  }

  func callAsFunction(_ inputs: MLXArray, cache: [KVCache]?) -> MLXArray {
    callAsFunction(.init(tokens: inputs), cache: cache, state: nil).logits
  }

  func newCache(parameters: GenerateParameters?) throws -> [KVCache] { [KVCacheSimple()] }
}

private final class Row678ConcurrentCalls: @unchecked Sendable {
  private let model: any LanguageModel
  private let caches: [[KVCache]]
  private let tokens: [Int32]
  private let lock = NSLock()
  private var logits: [MLXArray?]
  private let ready = NSCondition()
  private var arrived = 0

  init(model: any LanguageModel, caches: [[KVCache]], tokens: [Int32]) {
    self.model = model
    self.caches = caches
    self.tokens = tokens
    logits = Array(repeating: nil, count: caches.count)
  }

  func run(_ index: Int) {
    let input = LMInput.Text(tokens: MLXArray([tokens[index]]).reshaped(1, 1))
    ready.lock()
    arrived += 1
    ready.broadcast()
    while arrived < tokens.count { ready.wait() }
    ready.unlock()
    let output = model(input, cache: caches[index], state: nil).logits
    lock.lock()
    logits[index] = output
    lock.unlock()
  }

  func runTogether() {
    let finished = DispatchGroup()
    for index in tokens.indices {
      finished.enter()
      Thread.detachNewThread { self.run(index); finished.leave() }
    }
    finished.wait()
  }

  var results: [MLXArray?] {
    lock.lock()
    defer { lock.unlock() }
    return logits
  }
}

/// Records the order in which prompt chunks and decode steps finish.
private final class Row678EventLog: @unchecked Sendable {
  private let lock = NSLock()
  private var events: [String] = []
  func add(_ event: String) { lock.withLock { events.append(event) } }
  var all: [String] { lock.withLock { events } }
}

/// One decoding row and one long prompt on separate threads, sharing one batch model.
private final class Row678InterleavedRun: @unchecked Sendable {
  private let model: MLXDecodeBatchModel
  private let decodeCache: [KVCache]
  private let promptCache: [KVCache]
  private let prompt: LMInput
  private let prefill: PrefillParameters
  private let log: Row678EventLog
  private let decoding = DispatchSemaphore(value: 0)
  private let finished = DispatchSemaphore(value: 0)
  private let lock = NSLock()
  private var remainder: Int?
  private var failure: Error?

  init(model: MLXDecodeBatchModel, decodeCache: [KVCache], promptCache: [KVCache], prompt: LMInput,
    prefill: PrefillParameters, log: Row678EventLog) {
    self.model = model; self.decodeCache = decodeCache; self.promptCache = promptCache
    self.prompt = prompt; self.prefill = prefill; self.log = log
  }

  var remainderTokens: Int? { lock.withLock { remainder } }
  var prepareError: Error? { lock.withLock { failure } }

  func decode(steps: Int) {
    var token = Int32(4)
    for step in 0..<steps {
      let logits = model(.init(tokens: MLXArray([token]).reshaped(1, 1)), cache: decodeCache, state: nil).logits
      token = Int32(argMax(logits[0, -1], axis: -1).item(Int.self) % 100)
      log.add("decode")
      if step == 1 { decoding.signal() }
    }
    finished.signal()
  }

  func prepare() {
    do {
      let result = try model.prepare(prompt, cache: promptCache, state: nil, prefill: prefill)
      if case .tokens(let rest) = result { lock.withLock { remainder = rest.tokens.size } }
    } catch {
      lock.withLock { failure = error }
    }
    log.add("prepared")
    finished.signal()
  }

  func waitUntilDecoding() { decoding.wait() }

  func waitUntilFinished() {
    finished.wait()
    finished.wait()
  }
}

/// Two prompt preparations on one batch model; "A" starts "B" after its first chunk, then pauses.
private final class Row678TwoPromptRun: @unchecked Sendable {
  let model: MLXDecodeBatchModel
  let pause: TimeInterval
  let log = Row678EventLog()
  let finished = DispatchGroup()
  private let prompt = LMInput(tokens: MLXArray((0..<64).map { Int32($0 % 100) }))

  init(model: MLXDecodeBatchModel, pause: TimeInterval) { self.model = model; self.pause = pause }

  func start(_ name: String) {
    finished.enter()
    Thread.detachNewThread { self.prepare(name); self.finished.leave() }
  }

  private func prepare(_ name: String) {
    do {
      let cache = try model.newCache(parameters: nil)
      // 64 tokens in 16-token chunks: three chunks, a 15-token chunk and the final token.
      var prefill = PrefillParameters(stepSize: 16, chunking: .remainder)
      let first = LockedBox(true)
      prefill.progress = { done, total in
        guard done < total else { return }
        self.log.add(name)
        if name == "A", first.value {
          first.value = false
          self.start("B")
          Thread.sleep(forTimeInterval: self.pause)
        }
      }
      _ = try model.prepare(prompt, cache: cache, state: nil, prefill: prefill)
    } catch { log.add("error") }
  }
}

@Suite(.serialized)
struct MLXContinuousBatchingV153Row678Tests {
  init() { MetalLibraryAnchor.register }

  private static func tinyQwen3() throws -> Qwen3Model {
    let config = try JSONDecoder().decode(Qwen3Configuration.self, from: Data(#"{"hidden_size":128,"num_hidden_layers":2,"intermediate_size":256,"num_attention_heads":2,"num_key_value_heads":1,"head_dim":64,"rms_norm_eps":0.000001,"vocab_size":128,"max_position_embeddings":2048}"#.utf8))
    return Qwen3Model(config)
  }

  @Test func aCacheShapeAloneDoesNotQualifyAnUnknownForward() throws {
    let probe = Row678ForwardProbe(observation: Row678ForwardObservation())
    #expect(throws: CoreFailure.self) { try MLXDecodeBatchModel.qualify(probe) }
  }

  @Test func theRouteTraceAcceptsCacheAttentionAndRefusesDenseUpdates() throws {
    let routed = Row678ForwardProbe(observation: Row678ForwardObservation())
    #expect(MLXDecodeBatchModel.tracesRowLocalAttention(routed, layers: 1) == false,
      "a model that never reads per-row positions is not proved")
    let qwen = try Self.tinyQwen3()
    #expect(MLXDecodeBatchModel.tracesRowLocalAttention(qwen, layers: 2))
    try MLXDecodeBatchModel.qualify(qwen)
  }

  @Test func qwen3UnequalPrefixesMatchIndependentSerialLogits() throws {
    let base = try Self.tinyQwen3()
    try MLXDecodeBatchModel.qualify(base)
    let model = MLXDecodeBatchModel(base, maximumRows: 2, coalescingSeconds: 0.05)
    let serialCaches = try [base.newCache(parameters: nil), base.newCache(parameters: nil)]
    let batchCaches = try [base.newCache(parameters: nil), base.newCache(parameters: nil)]
    for (index, prefix) in [[Int32(1), 2], [Int32(4), 5, 6, 8]].enumerated() {
      for cache in [serialCaches[index], batchCaches[index]] {
        let output = base(MLXArray(prefix).reshaped(1, prefix.count), cache: cache)
        eval([output] + cache.flatMap { $0.state })
      }
    }
    let serial = [Int32(3), 7].enumerated().map { index, token in
      let output = base(MLXArray([token]).reshaped(1, 1), cache: serialCaches[index])
      eval([output] + serialCaches[index].flatMap { $0.state })
      return output
    }
    let calls = Row678ConcurrentCalls(model: model, caches: batchCaches, tokens: [3, 7])
    calls.runTogether()
    // Serial decode multiplies one row (GPU GEMV); a two-row batch multiplies two (GPU GEMM). On
    // Apple GPUs float32 GEMM is less precise than GEMV: measure that gap on this device and allow
    // only a small multiple of it. Attention itself runs per row over the row's own cache.
    let gap = Self.measuredGEMMGap()
    for (index, value) in calls.results.enumerated() {
      let batched = try #require(value)
      let scale = MLX.max(MLX.abs(serial[index])).item(Float.self)
      let difference = MLX.max(MLX.abs(batched - serial[index])).item(Float.self)
      print("[row678] row \(index): batched vs serial \(difference) at logit scale \(scale); device GEMM/GEMV relative gap \(gap)")
      #expect(difference <= max(1e-4, 8 * gap * scale), "beyond the device's GEMM/GEMV precision gap")
      #expect(argMax(batched, axis: -1).item(Int.self) == argMax(serial[index], axis: -1).item(Int.self))
      #expect(batchCaches[index][0].offset == serialCaches[index][0].offset)
    }
    #expect(model.metrics.sharedSteps == 1 && model.metrics.peakRows == 2 && model.metrics.decodeRows == 2)
  }

  /// Relative difference between a one-row and a two-row float32 GPU matmul of the same row.
  static func measuredGEMMGap() -> Float {
    MLXRandom.seed(678)
    let weights = MLXRandom.normal([256, 128]), row = MLXRandom.normal([1, 128])
    let one = matmul(row, weights.T)
    let two = matmul(concatenated([row, MLXRandom.normal([1, 128])], axis: 0), weights.T)[0..<1]
    eval(one, two)
    return MLX.max(MLX.abs(one - two)).item(Float.self) / max(MLX.max(MLX.abs(one)).item(Float.self), 1e-6)
  }

  @Test func concurrentDecodeCallsShareOneForwardAndAttendOnlyToTheirOwnRows() throws {
    let observation = Row678ForwardObservation()
    let base = Row678ForwardProbe(observation: observation)
    let model = MLXDecodeBatchModel(base, maximumRows: 2, coalescingSeconds: 0.05)
    let caches = try [model.newCache(parameters: nil), model.newCache(parameters: nil)]
    let references = try [base.newCache(parameters: nil), base.newCache(parameters: nil)]
    // Unequal prefixes: two and four cached positions with distinct values.
    for (index, prefix) in [[Float(1), 2], [Float(5), 6, 7, 8]].enumerated() {
      let values = MLXArray(prefix).reshaped(1, 1, prefix.count, 1)
      _ = caches[index][0].update(keys: values, values: values)
      _ = references[index][0].update(keys: values, values: values)
    }
    let calls = Row678ConcurrentCalls(model: model, caches: caches, tokens: [3, 9])
    calls.runTogether()

    // An independent one-row reference for each request over its own cache.
    let serial = [Int32(3), 9].enumerated().map { index, token in
      base(.init(tokens: MLXArray([token]).reshaped(1, 1)), cache: references[index], state: nil).logits
    }
    for (index, value) in calls.results.enumerated() {
      let batched = try #require(value)
      #expect(batched[0, 0, 0].item(Float.self) == [Float(3), 9][index])
      #expect(MLX.max(MLX.abs(batched - serial[index])).item(Float.self) == 0,
        "row \(index) attends over its own cache only, exactly as a one-row forward")
    }
    #expect(caches[0][0].offset == 3)
    #expect(caches[1][0].offset == 5)
    let observed = observation.snapshot
    // The two one-row reference forwards follow the shared forward.
    #expect(observed.rows == [2, 1, 1])
    #expect(observed.masks == ["none", "none", "none"], "decode rows need no padding mask")
    #expect(model.metrics.steps == 1)
    #expect(model.metrics.sharedSteps == 1)
    #expect(model.metrics.peakRows == 2)
  }

  @Test func promptChunksAlternateWithDecodeStepsOfOtherRows() throws {
    let base = try Self.tinyQwen3()
    try MLXDecodeBatchModel.qualify(base)
    let model = MLXDecodeBatchModel(base, maximumRows: 2, coalescingSeconds: 0.05)
    let log = Row678EventLog()

    // A decoding row with a short prompt already in its cache.
    let decodeCache = try model.newCache(parameters: nil)
    let warm = base(MLXArray([Int32(1), 2, 3]).reshaped(1, 3), cache: decodeCache)
    eval([warm] + decodeCache.flatMap { $0.state })

    // A long prompt prepared in fixed 16-token chunks: 120 tokens make seven chunks, then the
    // serial schedule's seven-token chunk, and leave its final token for the first sampled forward.
    let promptCache = try model.newCache(parameters: nil)
    var prefill = PrefillParameters(stepSize: 16, chunking: .remainder)
    prefill.progress = { done, total in if done < total { log.add("chunk") } }
    let run = Row678InterleavedRun(model: model, decodeCache: decodeCache, promptCache: promptCache,
      prompt: LMInput(tokens: MLXArray((0..<120).map { Int32($0 % 100) })), prefill: prefill, log: log)

    let decodeSteps = 40
    let decoder = Thread { run.decode(steps: decodeSteps) }
    decoder.start()
    run.waitUntilDecoding()
    let preparer = Thread { run.prepare() }
    preparer.start()
    run.waitUntilFinished()

    #expect(run.prepareError == nil)
    #expect(run.remainderTokens == 1, "the final token rides with the first sampled forward")
    #expect(promptCache[0].offset == 119, "seven chunks of sixteen tokens and one of seven reached the cache")
    let events = log.all
    let chunkIndices = events.indices.filter { events[$0] == "chunk" }
    #expect(chunkIndices.count == 8)
    // Between two chunks of the long prompt, the decoding row got at least one step.
    for (previous, next) in zip(chunkIndices, chunkIndices.dropFirst()) {
      #expect(events[previous..<next].contains("decode"), "a decode step ran between prompt chunks: \(events)")
    }
    let prepared = try #require(events.firstIndex(of: "prepared"))
    let lastDecode = try #require(events.lastIndex(of: "decode"))
    #expect(prepared < lastDecode, "the prompt finished while the other row was still decoding: it was not starved")
    #expect(model.metrics.exclusiveForwards == 8)
    #expect(model.metrics.steps == decodeSteps)
  }

  /// Two prompts prepared in chunks on one batch model. The first request's progress callback
  /// starts the second request after its first chunk and then pauses for `pause` seconds.
  private static func twoPrompts(pause: TimeInterval) throws -> [String] {
    let base = try Self.tinyQwen3()
    try MLXDecodeBatchModel.qualify(base)
    let run = Row678TwoPromptRun(model: MLXDecodeBatchModel(base, maximumRows: 2, coalescingSeconds: 0.05), pause: pause)
    run.start("A")
    run.finished.wait()
    return run.log.all
  }

  @Test func anEarlierRequestsPromptChunksGoBeforeALaterRequestsChunks() throws {
    // 64 tokens in 16-token chunks: four prompt forwards each (16, 16, 16, 15), the final token left.
    let events = try Self.twoPrompts(pause: 0.01)
    #expect(events == ["A", "A", "A", "A", "B", "B", "B", "B"], "the later prompt waited for the earlier one: \(events)")
  }

  @Test func aHeldPromptPlaceLapsesWhenItsRequestDoesNotReturn() throws {
    // The first request pauses far beyond its held place (twice the 50 ms window), so the second
    // request's prompt goes ahead instead of waiting for it.
    let events = try Self.twoPrompts(pause: 0.4)
    #expect(events.count == 8 && !events.contains("error"))
    #expect(events.prefix(5) == ["A", "B", "B", "B", "B"], "the lapsed place did not block the other prompt: \(events)")
  }

  @Test func aDenseUpdateModelIsNotTracedAsRowLocal() throws {
    let dense = Row678ForwardProbe(observation: Row678ForwardObservation(), usesDenseUpdate: true)
    #expect(MLXDecodeBatchModel.tracesRowLocalAttention(dense, layers: 1) == false)
  }
}
