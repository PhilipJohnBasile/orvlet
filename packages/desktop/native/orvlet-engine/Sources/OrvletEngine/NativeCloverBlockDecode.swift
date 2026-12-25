// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Modified by Orvlet: block LowConfidence decoding for Clover (specs/orvlet-engine-clover-moe.md),
// the `generate` loop of Diffuspace/Clover-35B-A3B-Preview modeling_clover_moe.py and the
// response penalties of sampling_clover_moe.py (Apache-2.0), driven one emitted token at a time
// through the engine's ordinary token pipeline.

import Foundation
import MLX
import MLXLMCommon
import MLXNN

/// Pure LowConfidence transfer decisions, without a model: every pending position whose
/// confidence exceeds the threshold commits; when none does, the most confident pending
/// position commits so the block always makes progress.
enum NativeCloverBlockPolicy {
  /// Indices of `confidence` (aligned with `pending`) to transfer this pass.
  static func transfer(confidence: [Float], pending: [Bool], threshold: Float) -> [Int] {
    precondition(confidence.count == pending.count, "Clover policy confidence/pending mismatch")
    var chosen: [Int] = []
    for (index, value) in confidence.enumerated() where pending[index] && value > threshold {
      chosen.append(index)
    }
    guard chosen.isEmpty else { return chosen }
    var best = -1, bestValue = -Float.infinity
    for (index, value) in confidence.enumerated() where pending[index] {
      if value > bestValue { bestValue = value; best = index }
    }
    return best >= 0 ? [best] : []
  }

  /// The pass index at which the loop must stop refining: a block of `size` resolves in at
  /// most `size` passes (one position per pass in the worst case).
  static func passLimit(_ size: Int) -> Int { size }
}

/// Response-only penalties for Clover block decoding (`sampling_clover_moe.py`): presence,
/// frequency and repetition over committed response tokens, plus the `dllm_*` length and
/// thinking-end ramps. Prompt tokens are never accumulated.
struct NativeCloverPenalties {
  let vocabularySize: Int
  let settings: NativeCloverMoeContract.Penalties
  /// Stop ids the length ramp favors (`eos + [pad]`, as upstream).
  let stopIDs: [Int]
  private(set) var counts: [Int]
  private(set) var length = 0

  init(vocabularySize: Int, settings: NativeCloverMoeContract.Penalties, stopIDs: [Int]) {
    self.vocabularySize = vocabularySize
    self.settings = settings
    self.stopIDs = stopIDs.filter { (0..<vocabularySize).contains($0) }
    counts = [Int](repeating: 0, count: vocabularySize)
  }

  var active: Bool {
    settings.presencePenalty != 0 || settings.frequencyPenalty != 0
      || settings.repetitionPenalty != 1 || settings.lengthPenalty != 0
      || settings.thinkEndBias != 0
  }

  /// Count each returned response token once, after its block resolved.
  mutating func commit(_ tokens: [Int]) {
    length += tokens.count
    guard active else { return }
    for token in tokens where (0..<vocabularySize).contains(token) { counts[token] += 1 }
  }

  /// Mutates the fresh `[block, vocab]` logits before prediction and confidence.
  func apply(_ logits: MLXArray, block: [Int32], maskToken: Int) -> MLXArray {
    guard active else { return logits }
    var result = logits.asType(.float32)
    let seen = MLXArray(counts.map { Int32($0) }).asType(.float32)
    if settings.frequencyPenalty != 0 {
      result = result - seen * MLXArray(Float(settings.frequencyPenalty))
    }
    if settings.presencePenalty != 0 {
      let present = (MLXArray(counts.map { Int32($0) }) .> MLXArray(Int32(0))).asType(.float32)
      result = result - present * MLXArray(Float(settings.presencePenalty))
    }
    if settings.repetitionPenalty != 1 {
      let penalty = MLXArray(Float(settings.repetitionPenalty))
      let adjusted = MLX.where(result .< MLXArray(Float(0)), result * penalty, result / penalty)
      let present = broadcast(
        (MLXArray(counts.map { Int32($0) }) .> MLXArray(Int32(0))).expandedDimensions(axis: 0),
        to: [result.dim(0), vocabularySize])
      result = MLX.where(present, adjusted, result)
    }
    let blockLength = result.dim(0)
    // Response positions of this block's slots: length + 1 ... length + block.
    let ramp: (Int, Int, Double) -> [Float] = { start, window, strength in
      (1...blockLength).map { index in
        let position = Float(length + index)
        let progress = min(max((position - Float(start)) / Float(window), 0), 1)
        return progress * Float(strength)
      }
    }
    if settings.lengthPenalty != 0, !stopIDs.isEmpty {
      let values = ramp(settings.lengthPenaltyStart, settings.lengthPenaltyWindow, settings.lengthPenalty)
      let indices = broadcast(
        MLXArray(stopIDs.map { Int32($0) }).reshaped(1, stopIDs.count), to: [blockLength, stopIDs.count])
      let existing = takeAlong(result, indices, axis: -1)
      result = putAlong(
        result, indices,
        values: existing + MLXArray(values).reshaped(blockLength, 1), axis: -1)
    }
    if settings.thinkEndBias != 0, let close = settings.thinkEndTokenID, (0..<vocabularySize).contains(close) {
      let visibleClose = block.contains { Int($0) == close }
      let seenClose = counts[close] > 0
      if !visibleClose && !seenClose {
        let values = ramp(settings.thinkEndStart, settings.thinkEndWindow, settings.thinkEndBias)
        let index = broadcast(MLXArray(Int32(close)).reshaped(1, 1), to: [blockLength, 1])
        let existing = takeAlong(result, index, axis: -1)
        result = putAlong(
          result, index, values: existing + MLXArray(values).reshaped(blockLength, 1), axis: -1)
      }
    }
    return result
  }
}

/// One Clover request's block LowConfidence machine: resolves 32-token blocks against the
/// committed caches (preview, read-only), then replays exactly the emitted tokens causally.
/// Batch is always one request.
final class NativeCloverBlockMachine {
  let model: NativeCloverMoeModel
  let cache: [KVCache]
  let blockSize: Int
  let maskToken: Int
  let threshold: Float
  let eos: Set<Int>
  var penalties: NativeCloverPenalties

  private var block: [Int32]
  private var pending: [Bool]
  private var passes = 0
  /// The first `remaining` tokens of the resolved block, ready to emit.
  private(set) var resolved: [Int] = []

  var allResolved: Bool { !pending.contains(true) }
  var maskedCount: Int { pending.filter { $0 }.count }

  init(model: NativeCloverMoeModel, cache: [KVCache], contract: NativeCloverMoeContract,
    parameters: GenerateParameters, penalties: NativeCloverMoeContract.Penalties, eos: Set<Int>) {
    self.model = model
    self.cache = cache
    blockSize = contract.blockSize
    maskToken = contract.maskTokenID
    threshold = Float(contract.denoising.threshold)
    self.eos = eos
    self.penalties = NativeCloverPenalties(
      vocabularySize: contract.vocabularySize,
      settings: Self.settings(base: penalties, parameters: parameters),
      stopIDs: Array(eos))
    block = [Int32](repeating: Int32(contract.maskTokenID), count: contract.blockSize)
    pending = [Bool](repeating: true, count: contract.blockSize)
  }

  /// The pack's penalties, overridden by the request's standard penalties when it sets them.
  static func settings(
    base: NativeCloverMoeContract.Penalties, parameters: GenerateParameters
  ) -> NativeCloverMoeContract.Penalties {
    var settings = base
    if let value = parameters.repetitionPenalty { settings = settings.with(repetitionPenalty: Double(value)) }
    if let value = parameters.presencePenalty { settings = settings.with(presencePenalty: Double(value)) }
    if let value = parameters.frequencyPenalty { settings = settings.with(frequencyPenalty: Double(value)) }
    return settings
  }

  /// Starts the next block: all-mask positions, the first `remaining` of which will be
  /// emitted once resolved.
  func beginBlock(remaining: Int) {
    block = [Int32](repeating: Int32(maskToken), count: blockSize)
    pending = [Bool](repeating: true, count: blockSize)
    resolved = []
    passes = 0
    blockRemaining = remaining
  }

  private var blockRemaining = 0

  /// Drives preview passes until the block resolves; then queues its first `remaining`
  /// tokens for emission. The whole block denoises even when fewer tokens are returned.
  /// The transfer policy always commits at least one pending position per pass, so a block
  /// of `blockSize` resolves in at most `blockSize` passes.
  func resolve(parameters: GenerateParameters) {
    while !allResolved {
      passes += 1
      precondition(passes <= blockSize, "Clover denoising made no progress on a block.")
      refine(parameters: parameters)
    }
    resolved = block.prefix(blockRemaining).map(Int.init)
  }

  /// One preview pass: predict the whole block against the clean caches, transfer the
  /// confident positions.
  private func refine(parameters: GenerateParameters) {
    let tokens = MLXArray(block.map { Int32($0) }).reshaped(1, blockSize)
    let valid = MLXArray.ones([1, blockSize], dtype: .bool)
    let logits = model.preview(tokens, valid: valid, cache: cache)
    var penalized = penalties.apply(logits[0, 0..., 0...], block: block, maskToken: maskToken)
    // The mask placeholder itself is never a prediction.
    let maskIndex = broadcast(MLXArray(Int32(maskToken)).reshaped(1, 1), to: [blockSize, 1])
    let maskColumn = takeAlong(penalized, maskIndex, axis: -1)
    penalized = putAlong(penalized, maskIndex, values: maskColumn + MLXArray(-Float.infinity), axis: -1)
    let prediction: [Int32], confidence: [Float]
    if parameters.temperature > 0 {
      let rows = penalized.asArray(Float.self)
      let vocabulary = penalized.dim(-1)
      var sampled: [Int32] = []
      var scores: [Float] = []
      var generator = NativeCloverSamplerGenerator(seed: parameters.seed, salt: tokens)
      for row in 0..<blockSize {
        let offset = row * vocabulary
        let logitsRow = Array(rows[offset..<(offset + vocabulary)])
        let (token, confidenceValue) = generator.sample(
          logitsRow, temperature: parameters.temperature, topP: parameters.topP,
          topK: parameters.topK, minP: parameters.minP)
        sampled.append(Int32(token))
        scores.append(confidenceValue)
      }
      (prediction, confidence) = (sampled, scores)
    } else {
      let greedy = argMax(penalized, axis: -1)
      prediction = greedy.asArray(Int32.self)
      let probabilities = softmax(penalized, axis: -1, precise: true)
      let picked = takeAlong(
        probabilities, greedy.reshaped(blockSize, 1), axis: -1).reshaped(blockSize)
      confidence = picked.asArray(Float.self)
    }
    let transfer = NativeCloverBlockPolicy.transfer(
      confidence: confidence, pending: pending, threshold: threshold)
    precondition(!transfer.isEmpty, "Clover denoising made no progress on a block.")
    for index in transfer {
      block[index] = prediction[index]
      pending[index] = false
    }
  }

  /// Commits the emitted tokens into the caches (the causal replay). Only the returned
  /// continuation is replayed, exactly as upstream; the mask tokens of a block never enter
  /// the committed caches.
  func replay(_ tokens: [Int]) {
    guard !tokens.isEmpty else { return }
    let input = MLXArray(tokens.map { Int32($0) }).reshaped(1, tokens.count)
    _ = model.commit(input, cache: cache)
    eval(cache)
  }
}

/// Deterministic host-side sampler for the sampled path: temperature, top-k, top-p and
/// min-p over the penalized logits, with the confidence read from the unfiltered T=1
/// distribution (upstream `predict_with_confidence`).
struct NativeCloverSamplerGenerator {
  private var state: UInt64

  init(seed: UInt64?, salt: MLXArray) {
    var key = seed ?? UInt64.random(in: 0...UInt64.max)
    for value in salt.asArray(Int32.self) { key = key &* 0x9E37_79B9_7F4A_7C15 &+ UInt64(bitPattern: Int64(value)) }
    state = key == 0 ? 0x9E37_79B9_7F4A_7C15 : key
  }

  private mutating func next() -> Float {
    state = state &* 6364136223846793005 &+ 1442695040888963407
    return Float(state >> 40) / Float(1 << 24)
  }

  mutating func sample(
    _ logits: [Float], temperature: Float, topP: Float, topK: Int, minP: Float
  ) -> (token: Int, confidence: Float) {
    let vocabulary = logits.count
    var best = 0
    for index in 1..<vocabulary where logits[index] > logits[best] { best = index }
    let temperatureD = Swift.max(Double(temperature), 1e-6)
    let maximum = logits.reduce(-Float.infinity) { Swift.max($0, $1) }
    let exps = logits.map { Darwin.exp(Double($0 - maximum) / temperatureD) }
    let total = exps.reduce(0, +)
    var probabilities = exps.map { $0 / total }
    if topK > 0, topK < vocabulary {
      let sorted = probabilities.enumerated().sorted { $0.element > $1.element }.prefix(topK)
      let keep = Set(sorted.map(\.offset))
      for index in 0..<vocabulary where !keep.contains(index) { probabilities[index] = 0 }
    }
    if minP > 0 {
      let peak = probabilities.reduce(0, Swift.max)
      let floor = Double(minP) * peak
      for index in 0..<vocabulary where probabilities[index] < floor { probabilities[index] = 0 }
    }
    if topP < 1 {
      let sorted = probabilities.enumerated().sorted { $0.element > $1.element }
      var cumulative = 0.0
      var removed = false
      for entry in sorted {
        cumulative += entry.element
        if cumulative > Double(topP) { removed = true }
        if removed { probabilities[entry.offset] = 0 }
      }
    }
    let kept = probabilities.reduce(0, +)
    var token = best
    if kept > 0 {
      var draw = Double(next()) * kept
      for index in 0..<vocabulary {
        draw -= probabilities[index]
        if draw <= 0 { token = index; break }
      }
    }
    // Confidence always comes from the unfiltered T=1 distribution of these logits.
    let t1max = logits.reduce(-Float.infinity) { Swift.max($0, $1) }
    let t1 = logits.map { Darwin.exp(Double($0 - t1max)) }
    let t1total = t1.reduce(0, +)
    return (token, Float(t1[best] / t1total))
  }
}

/// The iterator the engine's token pipelines consume: prefill in `init`, then one resolved
/// block at a time. EOS ids are delivered and stopped by the consuming loop, exactly like
/// the ordinary token iterator; the block after an EOS is never replayed.
struct NativeCloverBlockIterator: TokenIteratorProtocol {
  let machine: NativeCloverBlockMachine
  let parameters: GenerateParameters
  let model: NativeCloverMoeModel
  let cache: [KVCache]
  var maxTokens: Int?
  var tokenCount = 0
  var promptPrefillTime: TimeInterval = 0
  private var finished = false
  private var queue: [Int] = []
  private var currentBlock: [Int] = []
  private var replay: [Int] = []

  /// Prefills the prompt through the model's chunked commit path. `penalties` come from the
  /// pack's `generation_config.json`, read beside the model by the serving path; `eos` is the
  /// factory's merged end-of-sequence set (the consuming loop stops on it).
  init(
    input: LMInput, model: NativeCloverMoeModel, cache: [KVCache], parameters: GenerateParameters,
    penalties: NativeCloverMoeContract.Penalties = .none, eos: Set<Int> = []
  ) throws
  {
    self.model = model
    self.cache = cache
    self.parameters = parameters
    maxTokens = parameters.maxTokens
    let contract = model.contract
    let maximum = parameters.maxTokens ?? 0
    let promptTokens = input.text.tokens.size
    let previewLength = ((maximum + contract.blockSize - 1) / contract.blockSize) * contract.blockSize
    guard promptTokens + Swift.max(previewLength, contract.blockSize) <= contract.contextLimit else {
      throw CoreFailure(
        code: "invalid_input",
        message: "Prompt plus full preview blocks exceeds context length: \(promptTokens) + \(previewLength) > "
          + "\(contract.contextLimit) tokens")
    }
    machine = NativeCloverBlockMachine(
      model: model, cache: cache, contract: contract, parameters: parameters, penalties: penalties,
      eos: eos.isEmpty ? [contract.vocabularySize - 1] : eos)
    let started = ContinuousClock.now
    if maximum > 0 {
      switch try model.prepare(input, cache: cache, state: nil, prefill: parameters.prefill) {
      case .tokens(let remainder):
        if remainder.tokens.size > 0 {
          _ = model.commit(remainder.tokens[.newAxis, 0...], cache: cache.isEmpty ? nil : cache)
          eval(cache)
        }
      case .logits:
        break
      }
    }
    let elapsed = ContinuousClock.now.duration(to: started).components
    promptPrefillTime = Double(elapsed.seconds) + Double(elapsed.attoseconds) / 1e18
  }

  mutating func next() -> Int? {
    while true {
      if finished { return nil }
      if tokenCount >= (maxTokens ?? Int.max) { finished = true; return nil }
      if !queue.isEmpty {
        let token = queue.removeFirst()
        tokenCount += 1
        if queue.isEmpty {
          replay = currentBlock
          currentBlock = []
        }
        if tokenCount % 256 == 0 { MLX.Memory.clearCache() }
        return token
      }
      // The queue is drained: causally replay the block just emitted, then denoise the next.
      if !replay.isEmpty {
        machine.penalties.commit(replay)
        machine.replay(replay)
        replay = []
      }
      let remaining = Swift.min(machine.blockSize, (maxTokens ?? 0) - tokenCount)
      guard remaining > 0 else { finished = true; return nil }
      machine.beginBlock(remaining: remaining)
      machine.resolve(parameters: parameters)
      let blockTokens = machine.drainResolved()
      queue = blockTokens
      currentBlock = blockTokens
    }
  }
}

extension NativeCloverBlockMachine {
  /// Hands the resolved tokens to the iterator exactly once.
  func drainResolved() -> [Int] {
    defer { resolved = [] }
    return resolved
  }
}

extension NativeCloverMoeContract.Penalties {
  func with(
    presencePenalty: Double? = nil, frequencyPenalty: Double? = nil, repetitionPenalty: Double? = nil
  ) -> NativeCloverMoeContract.Penalties {
    .init(
      presencePenalty: presencePenalty ?? self.presencePenalty,
      frequencyPenalty: frequencyPenalty ?? self.frequencyPenalty,
      repetitionPenalty: repetitionPenalty ?? self.repetitionPenalty,
      lengthPenalty: lengthPenalty, lengthPenaltyStart: lengthPenaltyStart,
      lengthPenaltyWindow: lengthPenaltyWindow, thinkEndBias: thinkEndBias,
      thinkEndStart: thinkEndStart, thinkEndWindow: thinkEndWindow,
      thinkEndTokenID: thinkEndTokenID)
  }
}

extension NativeCloverBlockIterator {
  /// Features the block denoiser cannot honor yet: they constrain one logits row per step,
  /// and a whole-block preview pass has no single step to constrain
  /// (specs/orvlet-engine-clover-moe.md, "Refusals").
  static func refuseUnsupported(_ request: LocalInferenceRequest) throws {
    let blockNote = "Clover denoises whole \(32)-token blocks per pass; this feature constrains one token step."
    guard request.controls.isEmpty else {
      throw CoreFailure(
        code: "unavailable_capability",
        message: "logit_bias, banned_strings and token_healing are unavailable for Clover. " + blockNote)
    }
    guard request.responseFormat == nil else {
      throw CoreFailure(
        code: "unavailable_capability", message: "Structured output is unavailable for Clover. " + blockNote)
    }
    guard request.logprobs == nil, request.promptLogprobs == nil else {
      throw CoreFailure(
        code: "unavailable_capability", message: "Log-probabilities are unavailable for Clover. " + blockNote)
    }
    guard request.prediction == nil else {
      throw CoreFailure(
        code: "unavailable_capability",
        message: "Prompt-lookup prediction is unavailable for Clover block decoding.")
    }
    guard request.thinkingBudget == nil, request.thinkingReserve == nil, !request.loopGuard,
      request.reasoningLoop == .off, !request.effectiveStrictThinking else {
      throw CoreFailure(
        code: "unavailable_capability",
        message: "Thinking budgets and loop guards are unavailable for Clover. " + blockNote)
    }
    guard NativeDRYSettings(request.sampling) == nil else {
      throw CoreFailure(
        code: "unavailable_capability", message: "DRY sampling is unavailable for Clover. " + blockNote)
    }
  }
}
