// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import MLXLLM
import MLXLMCommon
import Testing
@testable import OrvletEngine

/// Row 2265 on the real Dory 1.0 4B checkpoint: one-loop drafting with a batched four-loop verify
/// emits exactly the plain four-loop greedy reply, and the verify-pass count is measured.
/// Skips without `ORVLET_ROW2149_DORY_FOLDER`. Forwards recompute the whole context (no cache reuse).
@Suite(.serialized) struct NativeDorySelfSpeculationRealRow2265Tests {
  init() { MetalLibraryAnchor.register }

  static func seconds(_ d: Duration) -> Double { Double(d.components.seconds) + Double(d.components.attoseconds) / 1e18 }

  @Test func oneLoopDraftFourLoopVerifyMatchesPlainDecoding() async throws {
    guard let folder = ProcessInfo.processInfo.environment["ORVLET_ROW2149_DORY_FOLDER"] else {
      print("skipped: set ORVLET_ROW2149_DORY_FOLDER"); return
    }
    let selection = try await LocalMLXModel.inspect(URL(fileURLWithPath: folder, isDirectory: true))
    let context = try await LLMModelFactory.shared._load(configuration: selection.loadConfiguration.resolved,
      tokenizerLoader: NativeMLXTokenizerLoader())
    let model = try #require(context.model as? NativeDoryModel)
    let text = "List the days of the week in order, then list them again in order: Monday, Tuesday, Wednesday,"
    let prompt = context.tokenizer.encode(text: text)
    let count = Int(ProcessInfo.processInfo.environment["ORVLET_ROW2265_TOKENS"] ?? "") ?? 48
    let maximumDraft = 4

    /// Greedy next tokens at the last `positions` positions of `tokens` under `loops` loops.
    func argmaxes(_ tokens: [Int], loops: Int, positions: Int) -> [Int] {
      let logits = NativeDoryLoopSelection.$loops.withValue(loops) {
        model(MLXArray(tokens.map { Int32($0) }).reshaped(1, tokens.count), cache: nil)
      }
      let tail = argMax(logits[0, (tokens.count - positions)...], axis: -1).asType(.int32)
      eval(tail)
      return tail.asArray(Int32.self).map(Int.init)
    }

    let clock = ContinuousClock()
    var plain = prompt
    let plainTime = clock.measure {
      for _ in 0 ..< count { plain.append(argmaxes(plain, loops: 4, positions: 1)[0]) }
    }
    let expected = Array(plain.dropFirst(prompt.count))

    var history = prompt
    var passes = 0, drafted = 0, accepted = 0, lookupDrafts = 0
    let speculativeTime = clock.measure {
      while history.count - prompt.count < count {
        let remaining = count - (history.count - prompt.count)
        let configuration = try! NativeDorySelfSpeculation.Configuration(
          verifyLoops: 4, maximumDraft: min(maximumDraft, remaining), promptLookupMinimum: 2,
          kvMode: .perLoop)
        let draft = NativeDorySelfSpeculation.draft(
          prompt: prompt, history: history, configuration: configuration,
          oneLoop: { argmaxes($0, loops: 1, positions: 1)[0] })
        if draft.source == .promptLookup { lookupDrafts += 1 }
        let proposal = Array(draft.tokens.prefix(remaining))
        // One batched four-loop pass over context + draft scores every draft position and the next.
        let targets = argmaxes(history + proposal, loops: 4, positions: proposal.count + 1)
        passes += 1
        var take: [Int] = []
        for (index, token) in proposal.enumerated() {
          take.append(targets[index])
          if targets[index] != token { break }
          accepted += 1
        }
        if take.count == proposal.count, take.last == proposal.last { take.append(targets[proposal.count]) }
        drafted += proposal.count
        history.append(contentsOf: take.prefix(remaining))
      }
    }
    let actual = Array(history.dropFirst(prompt.count))
    let perPass = Double(count) / Double(passes)
    print("ROW2265 identical=\(actual == expected) tokens=\(count) verifyPasses=\(passes) tokensPerPass=\(perPass) drafted=\(drafted) accepted=\(accepted) lookupDrafts=\(lookupDrafts) plainSeconds=\(plainTime) speculativeSeconds=\(speculativeTime)")
    print("ROW2265 text: \(context.tokenizer.decode(tokenIds: actual))")
    #expect(actual == expected, "speculative reply differs from plain four-loop decoding")
  }

  /// The live iterator (`NativeDorySpeculationIterator`: separate per-loop caches, cache reuse across
  /// rounds, rejected rows trimmed) emits exactly the plain `TokenIterator` greedy reply.
  @Test func liveIteratorWithCacheRollbackMatchesPlainGreedy() async throws {
    guard let folder = ProcessInfo.processInfo.environment["ORVLET_ROW2149_DORY_FOLDER"] else {
      print("skipped: set ORVLET_ROW2149_DORY_FOLDER"); return
    }
    let selection = try await LocalMLXModel.inspect(URL(fileURLWithPath: folder, isDirectory: true))
    let context = try await LLMModelFactory.shared._load(configuration: selection.loadConfiguration.resolved,
      tokenizerLoader: NativeMLXTokenizerLoader())
    let model = try #require(context.model as? NativeDoryModel)
    if ProcessInfo.processInfo.environment["ORVLET_ROW2265_FLOAT32"] == "1" {
      try model.update(parameters: model.parameters().mapValues { $0.asType(.float32) }, verify: [])
      eval(model)
      print("ROW2265-LIVE weights widened to float32")
    }
    let count = Int(ProcessInfo.processInfo.environment["ORVLET_ROW2265_TOKENS"] ?? "") ?? 128
    let loops = Int(ProcessInfo.processInfo.environment["ORVLET_ROW2265_LOOPS"] ?? "") ?? 4
    let draftTokens = Int(ProcessInfo.processInfo.environment["ORVLET_ROW2265_DRAFT"] ?? "") ?? NativeDorySpeculationIterator.defaultProposalTokens
    let text = ProcessInfo.processInfo.environment["ORVLET_ROW2265_PROMPT"]
      ?? "Explain in detail how a bicycle works, covering the frame, wheels, gears, brakes and steering."
    let prompt = context.tokenizer.encode(text: text)
    let parameters = GenerateParameters(maxTokens: count, temperature: 0)
    let input = LMInput(tokens: MLXArray(prompt.map { Int32($0) }))

    let clock = ContinuousClock()
    var plainTokens: [Int] = []
    var plainSeconds = 0.0
    try NativeDoryLoopSelection.$loops.withValue(loops) {
      var iterator = try TokenIterator(input: input, model: model, cache: try model.newCache(parameters: parameters),
        parameters: parameters)
      let start = clock.now
      while let token = iterator.next() { plainTokens.append(token) }
      plainSeconds = Self.seconds(start.duration(to: clock.now))
    }
    var speculative: [Int] = []
    var speculativeSeconds = 0.0
    var telemetry: SpeculativeDecodingTelemetry?
    try NativeDoryLoopSelection.$loops.withValue(loops) {
      var iterator = try NativeDorySpeculationIterator.prepare(
        input: input, promptTokens: prompt, model: model, draftModel: model,
        cache: try model.newCache(parameters: parameters), draftCache: try model.newCache(parameters: parameters),
        verifyLoops: loops, parameters: parameters, components: GenerationComponents(),
        proposalTokens: draftTokens)
      let started = clock.now
      while let token = iterator.next() { speculative.append(token) }
      speculativeSeconds = Self.seconds(started.duration(to: clock.now))
      telemetry = iterator.speculativeDecodingTelemetry
    }
    let rounds = telemetry?.roundCount ?? 0
    print("ROW2265-LIVE identical=\(plainTokens == speculative) loops=\(loops) draft=\(draftTokens) tokens=\(speculative.count) plainSeconds=\(plainSeconds) speculativeSeconds=\(speculativeSeconds) speedup=\(plainSeconds / max(speculativeSeconds, 1e-9)) rounds=\(rounds) drafted=\(telemetry?.draftTokenCount ?? 0) accepted=\(telemetry?.acceptedDraftTokenCount ?? 0) targetCalls=\(telemetry?.targetModelCallCount ?? 0)")
    if speculative != plainTokens {
      let diverged = zip(speculative, plainTokens).enumerated().first { $0.element.0 != $0.element.1 }?.offset ?? min(speculative.count, plainTokens.count)
      let shared = prompt + Array(plainTokens.prefix(diverged))
      let logits = NativeDoryLoopSelection.$loops.withValue(loops) {
        model(MLXArray(shared.map { Int32($0) }).reshaped(1, shared.count), cache: nil)
      }
      let row = logits[0, -1].asType(.float32)
      let top = argSort(row, axis: -1)[(row.dim(0) - 3)...].asArray(Int32.self).reversed().map { Int($0) }
      let values = top.map { row[$0].item(Float.self) }
      print("ROW2265-DIVERGE index=\(diverged) plain=\(plainTokens[safe: diverged] ?? -1) speculative=\(speculative[safe: diverged] ?? -1) top3=\(top) logits=\(values)")
    }
    print("ROW2265-LIVE text: \(context.tokenizer.decode(tokenIds: speculative).prefix(160))")
    #expect(speculative == plainTokens, "live speculative reply differs from plain greedy")
    #expect(speculative.count == plainTokens.count)
  }

  /// Numerics diagnostic: teacher-forces a fixed reply and compares the logits of (a) one full forward,
  /// (b) one-token cached decode steps and (c) cached 4-token batched chunks (the verify shape).
  @Test func decodeStepAndBatchedVerifyLogitsAgainstFullForward() async throws {
    guard let folder = ProcessInfo.processInfo.environment["ORVLET_ROW2149_DORY_FOLDER"] else {
      print("skipped: set ORVLET_ROW2149_DORY_FOLDER"); return
    }
    let selection = try await LocalMLXModel.inspect(URL(fileURLWithPath: folder, isDirectory: true))
    let context = try await LLMModelFactory.shared._load(configuration: selection.loadConfiguration.resolved,
      tokenizerLoader: NativeMLXTokenizerLoader())
    let model = try #require(context.model as? NativeDoryModel)
    // ORVLET_ROW2265_FLOAT32=1 widens every weight to float32, to tell kernel-shape rounding from a cache defect.
    if ProcessInfo.processInfo.environment["ORVLET_ROW2265_FLOAT32"] == "1" {
      try model.update(parameters: model.parameters().mapValues { $0.asType(.float32) }, verify: [])
      eval(model)
      print("ROW2265-NUMERICS weights widened to float32")
    }
    let prompt = context.tokenizer.encode(text: "Explain in detail how a bicycle works, covering the frame, wheels, gears, brakes and steering.")
    let reply = Int(ProcessInfo.processInfo.environment["ORVLET_ROW2265_TOKENS"] ?? "") ?? 48
    let loops = 4
    func forward(_ tokens: [Int], cache: [KVCache]?) -> MLXArray {
      NativeDoryLoopSelection.$loops.withValue(loops) {
        model(MLXArray(tokens.map { Int32($0) }).reshaped(1, tokens.count), cache: cache)[0].asType(.float32)
      }
    }
    // The reply: plain greedy via one-token cached steps.
    let cache = try model.newCache(parameters: nil)
    var tokens = prompt
    var decode: [MLXArray] = []
    var logits = forward(prompt, cache: cache)
    for _ in 0 ..< reply {
      let row = logits[logits.dim(0) - 1]
      decode.append(row)
      let next = argMax(row).item(Int.self)
      tokens.append(next)
      logits = forward([next], cache: cache)
    }
    let positions = prompt.count - 1 ..< prompt.count - 1 + reply
    let full = forward(Array(tokens.dropLast()), cache: nil)
    // Batched 4-token chunks on a cache holding the prompt (the verify shape).
    let batchCache = try model.newCache(parameters: nil)
    _ = forward(prompt, cache: batchCache)
    var batched: [MLXArray] = []
    var index = prompt.count
    while batched.count < reply {
      let end = min(index + 4, prompt.count + reply)
      let out = forward(Array(tokens[index ..< end]), cache: batchCache)
      for row in 0 ..< out.dim(0) { batched.append(out[row]) }
      index = end
    }
    // batched[i] scores the token after tokens[prompt.count + i]; align with decode[i+1].
    var decodeDiff: Float = 0, batchDiff: Float = 0, decodeFlips = 0, batchFlips = 0
    for step in 0 ..< reply {
      let reference = full[positions.lowerBound + step]
      decodeDiff = max(decodeDiff, abs(decode[step] - reference).max().item(Float.self))
      if argMax(decode[step]).item(Int.self) != argMax(reference).item(Int.self) { decodeFlips += 1 }
    }
    for step in 0 ..< reply - 1 {
      let reference = full[positions.lowerBound + step + 1]
      batchDiff = max(batchDiff, abs(batched[step] - reference).max().item(Float.self))
      if argMax(batched[step]).item(Int.self) != argMax(reference).item(Int.self) { batchFlips += 1 }
    }
    // Shape noise with no cache at all: the same rows from a forward one token longer, and from a
    // cached two-chunk prefill of the whole sequence.
    let longer = forward(tokens, cache: nil)
    var shapeDiff: Float = 0, shapeFlips = 0
    for row in positions {
      let a = full[row], b = longer[row]
      shapeDiff = max(shapeDiff, abs(a - b).max().item(Float.self))
      if argMax(a).item(Int.self) != argMax(b).item(Int.self) { shapeFlips += 1 }
    }
    let chunkCache = try model.newCache(parameters: nil)
    let half = (tokens.count - 1) / 2
    let first = forward(Array(tokens[0 ..< half]), cache: chunkCache)
    let second = forward(Array(tokens[half ..< tokens.count - 1]), cache: chunkCache)
    var chunkDiff: Float = 0, chunkFlips = 0
    for row in positions where row >= half {
      let a = full[row], b = second[row - half]
      chunkDiff = max(chunkDiff, abs(a - b).max().item(Float.self))
      if argMax(a).item(Int.self) != argMax(b).item(Int.self) { chunkFlips += 1 }
    }
    _ = first
    print("ROW2265-SHAPE nocacheLongerVsFullMaxDiff=\(shapeDiff) flips=\(shapeFlips) twoChunkCachedVsFullMaxDiff=\(chunkDiff) flips=\(chunkFlips)")
    print("ROW2265-NUMERICS tokens=\(reply) decodeVsFullMaxDiff=\(decodeDiff) decodeArgmaxFlips=\(decodeFlips) batchedVsFullMaxDiff=\(batchDiff) batchedArgmaxFlips=\(batchFlips)")
  }
}

private extension Array {
  subscript(safe index: Int) -> Element? { indices.contains(index) ? self[index] : nil }
}
