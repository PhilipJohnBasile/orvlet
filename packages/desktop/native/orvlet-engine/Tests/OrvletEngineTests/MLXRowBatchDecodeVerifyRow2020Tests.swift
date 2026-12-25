// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import Darwin
import MLX
import MLXLMCommon
import MLXNN
import Testing
@testable import OrvletEngine

/// A deterministic row-local model: attention through the cache and a token-index residual. Its
/// logits are the identity of "this row attended only its own prefix plus the tokens of this call,
/// causally", so a shared forward can be compared with independent per-row forwards exactly.
private final class Row2020VerifyProbe: Module, LanguageModel {
  private final class Counts: @unchecked Sendable {
    private let lock = NSLock()
    private var rows: [Int] = []
    func add(_ value: Int) { lock.withLock { rows.append(value) } }
    var all: [Int] { lock.withLock { rows } }
  }

  private let counts = Counts()

  var observedRows: [Int] { counts.all }

  func prepare(_ input: LMInput, cache: [KVCache], state: LMOutput.State?,
    prefill: PrefillParameters) throws -> PrepareResult {
    .tokens(input.text)
  }

  func callAsFunction(_ input: LMInput.Text, cache: [KVCache]?, state: LMOutput.State?) -> LMOutput {
    let rows = input.tokens.dim(0)
    counts.add(rows)
    let count = input.tokens.dim(1)
    let x = input.tokens.asType(.float32).reshaped(rows, count, 1)
    let hidden = concatenated([x, x * 2], axis: -1)
    var attended = hidden
    for layer in cache ?? [] {
      let mask = createAttentionMask(h: hidden, cache: layer)
      attended = attentionWithCacheUpdate(
        queries: hidden.reshaped(rows, 1, count, 2),
        keys: hidden.reshaped(rows, 1, count, 2),
        values: hidden.reshaped(rows, 1, count, 2),
        cache: layer, scale: 1, mask: mask).reshaped(rows, count, 2)
    }
    let logits = concatenated([hidden, attended], axis: -1)
    guard state?[mtpEmitFlagKey] == true else { return LMOutput(logits: logits) }
    var out = state ?? LMOutput.State()
    out[mtpLastHiddenStatesKey] = logits
    return LMOutput(logits: logits, state: out)
  }

  func callAsFunction(_ inputs: MLXArray, cache: [KVCache]?) -> MLXArray {
    callAsFunction(.init(tokens: inputs), cache: cache, state: nil).logits
  }

  func newCache(parameters: GenerateParameters?) throws -> [KVCache] { [KVCacheSimple()] }
}

/// A deterministic recurrent model over `MambaCache` layers. Each call consumes its own rows and
/// carries a per-row recurrent state; a stacked batch must produce the same rows and states as
/// independent calls.
private final class Row2020RecurrentProbe: Module, LanguageModel {
  func prepare(_ input: LMInput, cache: [KVCache], state: LMOutput.State?,
    prefill: PrefillParameters) throws -> PrepareResult {
    .tokens(input.text)
  }

  func callAsFunction(_ input: LMInput.Text, cache: [KVCache]?, state: LMOutput.State?) -> LMOutput {
    let rows = input.tokens.dim(0), count = input.tokens.dim(1)
    let x = input.tokens.asType(.float32).reshaped(rows, count, 1)
    let checkpointing = state?[mtpCacheCheckpointIndexKey] != nil
    var out = x
    for layer in cache ?? [] {
      guard let mamba = layer as? MambaCache else { continue }
      let prior = mamba[0] ?? MLXArray.zeros([rows, 1, 1], dtype: .float32)
      let next = prior * 0.5 + x.sum(axis: 1, keepDims: true)
      mamba[0] = next
      mamba[1] = prior
      if checkpointing, count > 1 {
        let first = prior * 0.5 + x[0..., 0..<1, 0...]
        mamba.orvletSaveSpeculativeCheckpoints([
          (prefix: 1, conv: first, recurrent: prior)
        ], advancedBy: count)
      }
      mamba.offset += count
      out = out + next
    }
    return LMOutput(logits: concatenated([x, out], axis: -1))
  }

  func callAsFunction(_ inputs: MLXArray, cache: [KVCache]?) -> MLXArray {
    callAsFunction(.init(tokens: inputs), cache: cache, state: nil).logits
  }

  func newCache(parameters: GenerateParameters?) throws -> [KVCache] { [MambaCache()] }
}

/// Runs one verify-shaped call on its own thread and waits for its turn (all threads arrive before
/// any call, so the shared coordinator sees them together).
private final class Row2020Together: @unchecked Sendable {
  private let model: MLXDecodeBatchModel
  private let caches: [[KVCache]]
  private let blocks: [[Int32]]
  private let emitsState: Bool
  private let lock = NSLock()
  private var results: [MLXArray?]
  private let ready = NSCondition()
  private var arrived = 0
  private var invalid: [MLXArray?]

  init(model: MLXDecodeBatchModel, caches: [[KVCache]], blocks: [[Int32]], emitsState: Bool = true) {
    self.model = model
    self.caches = caches
    self.blocks = blocks
    self.emitsState = emitsState
    results = Array(repeating: nil, count: caches.count)
    invalid = Array(repeating: nil, count: caches.count)
  }

  func run(_ index: Int) {
    var state: LMOutput.State?
    if emitsState {
      var value = LMOutput.State()
      value[mtpEmitFlagKey] = true
      state = value
    }
    let tokens = MLXArray(blocks[index]).reshaped(1, blocks[index].count)
    ready.lock()
    arrived += 1
    ready.broadcast()
    while arrived < blocks.count { ready.wait() }
    ready.unlock()
    let output = model(LMInput.Text(tokens: tokens), cache: caches[index], state: state)
    lock.lock()
    results[index] = output.logits
    invalid[index] = output.state?[mtpLastHiddenStatesKey]
    lock.unlock()
  }

  func runTogether() {
    let finished = DispatchGroup()
    for index in blocks.indices {
      finished.enter()
      Thread.detachNewThread { self.run(index); finished.leave() }
    }
    #expect(finished.wait(timeout: .now() + 20) == .success)
  }

  var logits: [MLXArray?] { lock.withLock { results } }
  var hidden: [MLXArray?] { lock.withLock { invalid } }
}

@Suite(.serialized)
struct MLXRowBatchDecodeVerifyRow2020Tests {
  init() { MetalLibraryAnchor.register }

  @Test(.enabled(if: MLXDecodeBatchTrace.enabled))
  func loneAndUnmergeableHybridCallsEmitTraceAccounting() throws {
    let url = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    try Data().write(to: url)
    defer { try? FileManager.default.removeItem(at: url) }
    let destination = try FileHandle(forWritingTo: url)
    defer { try? destination.close() }
    let saved = dup(STDERR_FILENO)
    #expect(saved >= 0)
    defer { _ = dup2(saved, STDERR_FILENO); close(saved) }
    #expect(dup2(destination.fileDescriptor, STDERR_FILENO) >= 0)
    let base = Row2020RecurrentProbe()
    let lone = MLXDecodeBatchModel(base, maximumRows: 4, coalescingSeconds: 0.001)
    let output = lone(.init(tokens: MLXArray([Int32(7)]).reshaped(1, 1)), cache: [MambaCache()], state: nil)
    eval(output.logits)
    let fallback = MLXDecodeBatchModel(base, maximumRows: 2, coalescingSeconds: 0.05)
    let run = Row2020Together(model: fallback,
      caches: [[MambaCache()], [MambaCache(), MambaCache()]], blocks: [[7], [8]], emitsState: false)
    run.runTogether()
    try destination.synchronize()
    _ = dup2(saved, STDERR_FILENO)
    let trace = try String(contentsOf: url, encoding: .utf8)
    #expect(trace.range(of: #"verify rows=1 tokens=1 .*calls=1 shared=0"#, options: .regularExpression) != nil)
    #expect(trace.range(of: #"verify rows=2 tokens=2 .*calls=2 shared=0"#, options: .regularExpression) != nil)
  }

  @Test func oneVerifyBlockPerRowMatchesIndependentRows() throws {
    let base = Row2020VerifyProbe()
    let serial = try [base.newCache(parameters: nil), base.newCache(parameters: nil),
      base.newCache(parameters: nil)]
    let shared = try [base.newCache(parameters: nil), base.newCache(parameters: nil),
      base.newCache(parameters: nil)]
    let prefixes: [[Int32]] = [[1, 2], [4, 5, 6, 8], [9]]
    for index in prefixes.indices {
      for cache in [serial[index], shared[index]] {
        let tokens = MLXArray(prefixes[index]).reshaped(1, prefixes[index].count)
        _ = base(LMInput.Text(tokens: tokens), cache: cache, state: nil)
        eval(cache.flatMap { $0.state })
      }
    }
    let blocks: [[Int32]] = [[3, 7, 11], [12, 13, 14], [15, 16, 17]]
    var references: [MLXArray] = []
    for index in blocks.indices {
      let tokens = MLXArray(blocks[index]).reshaped(1, blocks[index].count)
      let output = base(LMInput.Text(tokens: tokens), cache: serial[index], state: nil)
      eval([output.logits] + serial[index].flatMap { $0.state })
      references.append(output.logits)
    }
    let rows = shared.compactMap { $0 }
    let plan = try #require(MLXRowBatchCachePlan.make(rows: rows))
    let combined = concatenated(blocks.map { MLXArray($0).reshaped(1, $0.count) }, axis: 0)
    let output = base(LMInput.Text(tokens: combined), cache: plan.caches, state: nil)
    eval([output.logits] + shared.flatMap { $0.flatMap { $0.state } })
    for index in blocks.indices {
      let batched = output.logits[index..<(index + 1), .ellipsis]
      let difference = MLX.max(MLX.abs(batched - references[index])).item(Float.self)
      #expect(difference < 1e-5, "row \(index) differs by \(difference)")
      #expect(shared[index][0].offset == serial[index][0].offset)
    }
  }

  @Test func concurrentVerifyCallsShareOneForwardAndKeepTheirRows() throws {
    let base = Row2020VerifyProbe()
    let model = MLXDecodeBatchModel(base, maximumRows: 3, coalescingSeconds: 0.05)
    let blocks: [[Int32]] = [[3, 7], [8, 9], [10, 11]]
    let caches = try blocks.map { _ in try model.newCache(parameters: nil) }
    let references = try blocks.map { _ in try base.newCache(parameters: nil) }
    for index in blocks.indices {
      for cache in [caches[index], references[index]] {
        _ = base(LMInput.Text(tokens: MLXArray([Int32(1), 2]).reshaped(1, 2)), cache: cache, state: nil)
        eval(cache.flatMap { $0.state })
      }
    }
    var expected: [MLXArray] = []
    for index in blocks.indices {
      let output = base(LMInput.Text(tokens: MLXArray(blocks[index]).reshaped(1, blocks[index].count)),
        cache: references[index], state: nil)
      eval([output.logits] + references[index].flatMap { $0.state })
      expected.append(output.logits)
    }
    let run = Row2020Together(model: model, caches: caches, blocks: blocks)
    run.runTogether()
    for index in blocks.indices {
      let actual = try #require(run.logits[index])
      let difference = MLX.max(MLX.abs(actual - expected[index])).item(Float.self)
      #expect(difference < 1e-5, "row \(index) differs by \(difference)")
      #expect(run.hidden[index] != nil, "every row keeps its own drafter hidden state")
      #expect(caches[index][0].offset == references[index][0].offset)
    }
    let metrics = model.metrics
    #expect(metrics.sharedVerifySteps >= 1, "the verify calls shared at least one forward")
    #expect(metrics.peakVerifyRows == 3, "the shared forward carried three rows")
    #expect(metrics.verifyRows == 3)
    #expect(base.observedRows.contains(3))
  }

  @Test func aDifferentVerifyWidthWaitsForItsOwnForward() throws {
    let base = Row2020VerifyProbe()
    let model = MLXDecodeBatchModel(base, maximumRows: 4, coalescingSeconds: 0.02)
    let blocks: [[Int32]] = [[3, 7], [8, 9], [10, 11, 12]]
    let caches = try blocks.map { _ in try model.newCache(parameters: nil) }
    let run = Row2020Together(model: model, caches: caches, blocks: blocks)
    run.runTogether()
    // Two rows verify two tokens and one verifies three; the coordinator runs the widest equal
    // group first and the remaining row in its own forward, never mixing widths.
    #expect(base.observedRows.contains(2))
    #expect(base.observedRows.contains(1), "a lone row of the other width runs alone")
    #expect(base.observedRows.allSatisfy { $0 <= 3 })
  }

  @Test func stackedRecurrentRowsMatchIndependentRecurrentRows() throws {
    let base = Row2020RecurrentProbe()
    let serial = try [base.newCache(parameters: nil), base.newCache(parameters: nil)]
    let shared = try [base.newCache(parameters: nil), base.newCache(parameters: nil)]
    for cache in serial + shared {
      _ = base(LMInput.Text(tokens: MLXArray([Int32(1)]).reshaped(1, 1)), cache: cache, state: nil)
      eval(cache.flatMap { $0.state })
    }
    var references: [MLXArray] = []
    for (index, block) in [[Int32(2), 3, 5], [7, 11, 13]].enumerated() {
      let output = base(LMInput.Text(tokens: MLXArray(block).reshaped(1, block.count)), cache: serial[index], state: nil)
      eval([output.logits] + serial[index].flatMap { $0.state })
      references.append(output.logits)
    }
    let plan = try #require(MLXRowBatchCachePlan.make(rows: shared))
    let combined = concatenated([[Int32(2), 3, 5], [7, 11, 13]].map { MLXArray($0).reshaped(1, 3) }, axis: 0)
    let output = base(LMInput.Text(tokens: combined), cache: plan.caches, state: nil)
    for layer in plan.mamba { MLXRowBatchMamba.split(layer, tokens: 3, savesCheckpoints: false) }
    eval([output.logits] + shared.flatMap { $0.flatMap { $0.state } })
    for index in 0..<2 {
      let batched = output.logits[index..<(index + 1), .ellipsis]
      let difference = MLX.max(MLX.abs(batched - references[index])).item(Float.self)
      #expect(difference < 1e-5, "row \(index) differs by \(difference)")
      let merged = try #require(shared[index][0] as? MambaCache)
      let serialMamba = try #require(serial[index][0] as? MambaCache)
      #expect(merged.offset == serialMamba.offset)
      #expect(MLX.all(merged[0]! .== serialMamba[0]!).item(Bool.self))
    }
  }

  @Test func speculativeCheckpointsSurviveTheRowSplit() throws {
    let base = Row2020RecurrentProbe()
    let serial = try [base.newCache(parameters: nil), base.newCache(parameters: nil)]
    let shared = try [base.newCache(parameters: nil), base.newCache(parameters: nil)]
    for cache in serial + shared {
      _ = base(LMInput.Text(tokens: MLXArray([Int32(1)]).reshaped(1, 1)), cache: cache, state: nil)
      eval(cache.flatMap { $0.state })
    }
    var state = LMOutput.State()
    state[mtpCacheCheckpointIndexKey] = 1
    var references: [MLXArray] = []
    for index in 0..<2 {
      let output = base(LMInput.Text(tokens: MLXArray([Int32(1), 2]).reshaped(1, 2)), cache: serial[index], state: state)
      eval([output.logits] + serial[index].flatMap { $0.state })
      references.append(output.logits)
    }
    let plan = try #require(MLXRowBatchCachePlan.make(rows: shared))
    let output = base(LMInput.Text(tokens: concatenated([[Int32(1), 2], [1, 2]].map {
      MLXArray($0).reshaped(1, 2)
    }, axis: 0)), cache: plan.caches, state: state)
    for layer in plan.mamba { MLXRowBatchMamba.split(layer, tokens: 2, savesCheckpoints: true) }
    eval([output.logits] + shared.flatMap { $0.flatMap { $0.state } })
    for index in 0..<2 {
      let batched = output.logits[index..<(index + 1), .ellipsis]
      #expect(MLX.max(MLX.abs(batched - references[index])).item(Float.self) < 1e-5)
      let merged = try #require(shared[index][0] as? MambaCache)
      let serialMamba = try #require(serial[index][0] as? MambaCache)
      let mergedCheckpoints = merged.orvletSpeculativeCheckpoints()
      let serialCheckpoints = serialMamba.orvletSpeculativeCheckpoints()
      #expect(mergedCheckpoints.map(\.prefix) == serialCheckpoints.map(\.prefix))
      for (left, right) in zip(mergedCheckpoints, serialCheckpoints) {
        #expect(MLX.max(MLX.abs(left.conv - right.conv)).item(Float.self) < 1e-6)
        #expect(MLX.max(MLX.abs(left.recurrent - right.recurrent)).item(Float.self) < 1e-6)
      }
    }
  }
}
