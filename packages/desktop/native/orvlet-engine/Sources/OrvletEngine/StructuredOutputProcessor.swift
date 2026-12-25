// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import MLXLMCommon

/// The MLX `LogitProcessor` for structured output and log-probabilities
/// (specs/orvlet-engine-structured-output.md). It runs after the sampling penalties: it records the
/// log-softmax of the logits it receives (temperature 1, before the sampler's filters and before its
/// own mask), then masks every token the JSON matcher would reject.
///
/// `TokenIterator` samples one token ahead of the one it returns, so the records are one entry
/// ahead of the text; `deliverable` accounts for that.
final class NativeTokenProcessor: LogitProcessor, @unchecked Sendable {
  struct Constraint: Sendable {
    let matcher: StructuredOutputMatcher
    let vocabulary: StructuredOutputVocabulary
    /// Identifies the schema in the vocabulary's cache of allowed tokens.
    let schemaKey: String
  }

  /// Row 2210: a thinking request's constraint starts at the closing reasoning delimiter, not at
  /// the first token. `start` and `ends` are the token-id forms of the model's start delimiter,
  /// end delimiter and implicit ends; while the gate is closed the processor only records scores
  /// and lets every token through.
  struct ReasoningGate: Sendable {
    var start: [Int] = []
    let ends: [[Int]]
    var maximumTail: Int { (ends.map(\.count).max() ?? 1) - 1 }
    func closes(_ tail: [Int]) -> Bool {
      ends.contains { !$0.isEmpty && tail.count >= $0.count && tail.suffix($0.count).elementsEqual($0) }
    }
  }

  static let maximumMaskCacheBytes = 32 * 1024 * 1024

  private struct PendingLogprobRow {
    let vocabularySize: Int
    let topCount: Int
    let safeLogits: MLXArray
    let safeMax: MLXArray
    let sumExp: MLXArray
    let rawEntropy: MLXArray
    let topIndices: MLXArray?
    let topRawLogits: MLXArray?
  }

  private struct DeferredSample {
    let vocabularySize: Int
    let topCount: Int
    let ints: MLXArray?
    let floats: MLXArray?
    let token: MLXArray?
  }

  private let constraint: Constraint?
  /// Row 2222: start the lazy forward before building the mask. `ORVLET_CONSTRAINT_SYNC=1` is a
  /// measurement-only switch that restores the blocking order for an A/B on one build.
  private static let overlapsForward =
    ProcessInfo.processInfo.environment["ORVLET_CONSTRAINT_SYNC"] != "1"
  /// End-of-sequence tokens: never recorded, and allowed only when the document is complete.
  private let endTokens: Set<Int>
  /// nil: no log-probabilities; otherwise the number of alternatives per token (0…20).
  private let topLogprobs: Int?
  private let tokenBytes: @Sendable (Int) -> [UInt8]
  private let maskCacheByteLimit: Int
  private let lock = NSLock()
  private var state: StructuredOutputMatcher.State?
  private var finished = false
  /// Row 2210: true while the answer is still reasoning text; the matcher has not started.
  private var gated: Bool
  /// Row 3084 / 2210: non-nil at generation start when `thinking` is on and the prompt has not yet
  /// emitted `start`; allows `start` alongside the initial constraint and opens `gated` if sampled.
  private var opening: [Int]?
  private let reasoningGate: ReasoningGate?
  private var recent: [Int] = []
  /// Set when the matcher had no token to offer (not expected); the answer then fails validation.
  private var _deadEnd = false
  var deadEnd: Bool {
    lock.withLock {
      flushDeferredLocked()
      return _deadEnd
    }
  }
  private var pendingRow: PendingLogprobRow?
  private var deferredSample: DeferredSample?
  private var lookaheadInRecords = false
  private var records: [LocalTokenLogprob] = []
  private var masks: [StructuredOutputMatcher.State: MLXArray] = [:]
  private var maskOrder: [StructuredOutputMatcher.State] = []
  private var maskOrderHead = 0
  private var maskCacheBytes = 0
  private var endMask: MLXArray?

  var cachedMaskBytes: Int { lock.withLock { maskCacheBytes } }
  var cachedMaskCount: Int { lock.withLock { masks.count } }
  var hasDeferredSample: Bool { lock.withLock { deferredSample != nil } }

  init(constraint: Constraint?, endTokens: Set<Int>, topLogprobs: Int?,
    reasoningGate: ReasoningGate? = nil, gated: Bool = false,
    maximumMaskCacheBytes: Int = NativeTokenProcessor.maximumMaskCacheBytes,
    tokenBytes: @escaping @Sendable (Int) -> [UInt8]) {
    self.constraint = constraint
    self.endTokens = endTokens
    self.topLogprobs = topLogprobs
    self.reasoningGate = reasoningGate
    self.maskCacheByteLimit = max(0, maximumMaskCacheBytes)
    let hasGate = constraint != nil && reasoningGate != nil
    self.gated = hasGate && gated
    self.opening = hasGate && !gated && !(reasoningGate?.start.isEmpty ?? true) ? [] : nil
    self.tokenBytes = tokenBytes
    state = constraint?.matcher.initial
  }

  func copy() -> NativeTokenProcessor {
    lock.lock(); defer { lock.unlock() }
    flushDeferredLocked()
    let copy = NativeTokenProcessor(constraint: constraint, endTokens: endTokens, topLogprobs: topLogprobs,
      reasoningGate: reasoningGate, gated: gated, maximumMaskCacheBytes: maskCacheByteLimit,
      tokenBytes: tokenBytes)
    copy.state = state; copy.finished = finished; copy._deadEnd = _deadEnd; copy.records = records
    copy.lookaheadInRecords = lookaheadInRecords
    copy.recent = recent; copy.opening = opening
    return copy
  }

  func prompt(_ prompt: MLXArray) {}

  func flushDeferred() {
    lock.withLock {
      flushDeferredLocked()
    }
  }

  func finish() {
    lock.withLock {
      flushDeferredLocked()
      lookaheadInRecords = false
    }
  }

  func process(logits: MLXArray) -> MLXArray {
    // Row 2222: start the forward on the GPU before building the mask. The logits are lazy at this
    // point (the model call returned a graph), so the mask work below overlaps the forward instead
    // of preceding it. `asyncEval` only schedules; every value is read in the same order.
    if Self.overlapsForward { asyncEval(logits) }
    lock.lock()
    defer { lock.unlock() }
    if constraint != nil, gated, deferredSample != nil {
      flushDeferredLocked()
    }
    if let topLogprobs {
      pendingRow = Self.makePendingLogprobRow(logits: logits, top: topLogprobs)
    } else {
      pendingRow = nil
    }
    guard let constraint, !gated else { return logits }
    let vocabularySize = logits.dim(-1)
    let mask: MLXArray
    if let prefix = opening, let gate = reasoningGate, prefix.count < gate.start.count {
      let nextStart = gate.start[prefix.count]
      var allowedFlags = [Bool](repeating: false, count: vocabularySize)
      if !finished, let state {
        let allowed = constraint.vocabulary.allowedTokens(schemaKey: constraint.schemaKey, constraint.matcher, state)
        for id in allowed where Int(id) < vocabularySize { allowedFlags[Int(id)] = true }
        if constraint.matcher.canEnd(state) {
          for id in endTokens where id >= 0 && id < vocabularySize { allowedFlags[id] = true }
        }
      }
      if nextStart >= 0, nextStart < vocabularySize { allowedFlags[nextStart] = true }
      mask = MLXArray(allowedFlags)
    } else if finished || state == nil {
      mask = endOnlyMask(vocabularySize)
    } else if let state, let cached = masks[state], cached.dim(-1) == vocabularySize {
      mask = cached
    } else {
      let state = self.state!
      var allowedFlags = [Bool](repeating: false, count: vocabularySize)
      let allowed = constraint.vocabulary.allowedTokens(schemaKey: constraint.schemaKey, constraint.matcher, state)
      for id in allowed where Int(id) < vocabularySize { allowedFlags[Int(id)] = true }
      let canEnd = constraint.matcher.canEnd(state)
      if canEnd || allowed.isEmpty {
        if allowed.isEmpty && !canEnd { _deadEnd = true }
        for id in endTokens where id >= 0 && id < vocabularySize { allowedFlags[id] = true }
      }
      mask = MLXArray(allowedFlags)
      insertCachedMaskLocked(mask, for: state)
    }
    return MLX.where(mask, logits, MLXArray(-Float.infinity, dtype: logits.dtype))
  }

  private func insertCachedMaskLocked(_ mask: MLXArray, for state: StructuredOutputMatcher.State) {
    let bytes = mask.nbytes
    guard bytes > 0, bytes <= maskCacheByteLimit else { return }
    if let existing = masks.removeValue(forKey: state) {
      maskCacheBytes = max(0, maskCacheBytes - existing.nbytes)
    }
    while maskCacheBytes + bytes > maskCacheByteLimit, maskOrderHead < maskOrder.count {
      let oldest = maskOrder[maskOrderHead]
      maskOrderHead += 1
      if let evicted = masks.removeValue(forKey: oldest) {
        maskCacheBytes = max(0, maskCacheBytes - evicted.nbytes)
      }
    }
    if maskOrderHead > 256, maskOrderHead * 2 >= maskOrder.count {
      maskOrder.removeFirst(maskOrderHead)
      maskOrderHead = 0
    }
    masks[state] = mask
    maskOrder.append(state)
    maskCacheBytes += bytes
  }

  private func endOnlyMask(_ size: Int) -> MLXArray {
    if let endMask, endMask.dim(-1) == size { return endMask }
    var allowedFlags = [Bool](repeating: false, count: size)
    for id in endTokens where id >= 0 && id < size { allowedFlags[id] = true }
    let mask = MLXArray(allowedFlags)
    endMask = mask
    return mask
  }

  func didSample(token: MLXArray) {
    lock.lock()
    defer { lock.unlock() }
    if deferredSample != nil {
      flushDeferredLocked()
    }
    let sample = buildDeferredSampleLocked(token: token)
    pendingRow = nil
    if constraint == nil || gated {
      deferredSample = sample
      lookaheadInRecords = false
      if Self.overlapsForward {
        if let ints = sample.ints, let floats = sample.floats {
          asyncEval(ints, floats)
        }
      }
    } else {
      consumeSampleLocked(sample, isDeferredFlush: true)
    }
  }

  private static func makePendingLogprobRow(logits: MLXArray, top: Int) -> PendingLogprobRow {
    let flat = logits.reshaped(-1).asType(.float32)
    let vocabularySize = flat.dim(0)
    guard vocabularySize > 0 else {
      let empty = MLXArray(Float(0))
      return PendingLogprobRow(vocabularySize: 0, topCount: 0, safeLogits: flat,
        safeMax: MLXArray(-Float.infinity), sumExp: empty, rawEntropy: empty,
        topIndices: nil, topRawLogits: nil)
    }
    let negInf = MLXArray(-Float.infinity, dtype: .float32)
    let zero = MLXArray(Float(0), dtype: .float32)
    let finite = MLX.isFinite(flat)
    let safeLogits = MLX.where(finite, flat, negInf)
    let maxLogit = MLX.max(safeLogits)
    let hasFinite = MLX.isFinite(maxLogit)
    let safeMax = MLX.where(hasFinite, maxLogit, negInf)
    let zeroedMax = MLX.where(hasFinite, maxLogit, zero)
    let shifted = MLX.where(finite, safeLogits - zeroedMax, negInf)
    let sumExp = MLX.sum(MLX.exp(shifted))
    let normalizer = MLX.where(hasFinite, zeroedMax + MLX.log(sumExp), zero)
    let valid = finite .&& hasFinite
    let finiteLP = MLX.where(valid, safeLogits - normalizer, zero)
    let probs = MLX.where(valid, MLX.exp(finiteLP), zero)
    let rawEntropy = -MLX.sum(probs * finiteLP)

    let k = min(max(0, top), vocabularySize)
    let topIndices: MLXArray?
    let topRawLogits: MLXArray?
    if k == 0 {
      topIndices = nil
      topRawLogits = nil
    } else if k >= vocabularySize {
      let indices = MLXArray(0..<Int32(vocabularySize))
      topIndices = indices
      topRawLogits = safeLogits
    } else {
      let partitioned = MLX.argPartition(-safeLogits, kth: k - 1, axis: -1)
      let indices = partitioned[0..<k].asType(.int32)
      topIndices = indices
      topRawLogits = MLX.take(safeLogits, indices, axis: 0)
    }
    return PendingLogprobRow(
      vocabularySize: vocabularySize, topCount: k, safeLogits: safeLogits,
      safeMax: safeMax, sumExp: sumExp, rawEntropy: rawEntropy,
      topIndices: topIndices, topRawLogits: topRawLogits)
  }

  private func buildDeferredSampleLocked(token: MLXArray) -> DeferredSample {
    let rawToken = token.reshaped(-1)[0]
    guard topLogprobs != nil, let row = pendingRow else {
      return DeferredSample(vocabularySize: 0, topCount: 0, ints: nil, floats: nil, token: rawToken)
    }
    let chosenID32 = rawToken.asType(.int32).reshaped([1])
    guard row.vocabularySize > 0 else {
      let floats = MLX.concatenated([
        row.safeMax.reshaped([1]),
        row.sumExp.reshaped([1]),
        MLXArray([-Float.infinity]),
        row.rawEntropy.reshaped([1]),
      ], axis: 0)
      return DeferredSample(vocabularySize: 0, topCount: 0, ints: chosenID32, floats: floats, token: nil)
    }
    let clampedIndex = MLX.clip(chosenID32, min: MLXArray(Int32(0)), max: MLXArray(Int32(row.vocabularySize - 1)))
    let chosenLogit = MLX.take(row.safeLogits, clampedIndex, axis: 0)
    let ints: MLXArray
    let floats: MLXArray
    if let topIndices = row.topIndices, let topRawLogits = row.topRawLogits {
      ints = MLX.concatenated([chosenID32, topIndices], axis: 0)
      floats = MLX.concatenated([
        row.safeMax.reshaped([1]),
        row.sumExp.reshaped([1]),
        chosenLogit,
        row.rawEntropy.reshaped([1]),
        topRawLogits,
      ], axis: 0)
    } else {
      ints = chosenID32
      floats = MLX.concatenated([
        row.safeMax.reshaped([1]),
        row.sumExp.reshaped([1]),
        chosenLogit,
        row.rawEntropy.reshaped([1]),
      ], axis: 0)
    }
    return DeferredSample(
      vocabularySize: row.vocabularySize, topCount: row.topCount,
      ints: ints, floats: floats, token: nil)
  }

  private func flushDeferredLocked() {
    guard let sample = deferredSample else { return }
    deferredSample = nil
    consumeSampleLocked(sample, isDeferredFlush: true)
  }

  private func consumeSampleLocked(_ sample: DeferredSample, isDeferredFlush: Bool) {
    let id: Int
    if let ints = sample.ints, let floats = sample.floats {
      eval(ints, floats)
      let intValues = ints.asArray(Int32.self)
      let floatValues = floats.asArray(Float.self)
      id = Int(intValues[0])
      let isEnd = endTokens.contains(id)
      if !isEnd {
        let record = makeRecord(
          chosenID: id, vocabularySize: sample.vocabularySize, topCount: sample.topCount,
          intValues: intValues, floatValues: floatValues)
        records.append(record)
        lookaheadInRecords = isDeferredFlush
      } else {
        lookaheadInRecords = false
      }
    } else if let token = sample.token {
      id = token.item(Int.self)
      lookaheadInRecords = false
    } else {
      return
    }

    let isEnd = endTokens.contains(id)
    guard let constraint, !finished else { return }
    if isEnd { opening = nil; finished = true; return }
    // Row 2210: while the model is still reasoning, only watch for the closing delimiter. Its own
    // tokens are not part of the JSON document, so the matcher has not advanced.
    if gated {
      recent.append(id)
      if let gate = reasoningGate {
        if gate.closes(recent) {
          gated = false
          recent.removeAll(keepingCapacity: true)
        } else if recent.count > gate.maximumTail {
          recent.removeFirst(recent.count - gate.maximumTail)
        }
      }
      return
    }
    if let prefix = opening, let gate = reasoningGate {
      if prefix.count < gate.start.count, id == gate.start[prefix.count] {
        let next = prefix + [id]
        if next.count == gate.start.count {
          opening = nil
          state = constraint.matcher.initial
          _deadEnd = false
          gated = true
          return
        }
        opening = next
        state = state.flatMap { constraint.matcher.advance($0, bytes: tokenBytes(id)) }
        return
      }
      opening = nil
    }
    guard let state else { return }
    self.state = constraint.matcher.advance(state, bytes: tokenBytes(id))
    if self.state == nil { _deadEnd = true }
  }

  private func makeRecord(
    chosenID: Int, vocabularySize: Int, topCount: Int,
    intValues: [Int32], floatValues: [Float]
  ) -> LocalTokenLogprob {
    let safeMax = floatValues[0]
    let sumExp = floatValues[1]
    let chosenRaw = floatValues[2]
    let rawEntropy = floatValues[3]
    let hasFinite = vocabularySize > 0 && safeMax.isFinite && sumExp.isFinite && sumExp > 0
    let normalizer = hasFinite ? (Double(safeMax) + Foundation.log(Double(sumExp))) : .nan

    let entropy: Double?
    if hasFinite {
      let denominator = Foundation.log(Double(vocabularySize))
      if denominator == 0 {
        entropy = 0
      } else {
        entropy = min(1, max(0, Double(rawEntropy) / denominator))
      }
    } else {
      entropy = nil
    }

    let chosenLogprob: Double
    if hasFinite, chosenID >= 0, chosenID < vocabularySize, chosenRaw.isFinite {
      chosenLogprob = min(0, Double(chosenRaw) - normalizer)
    } else {
      chosenLogprob = -.infinity
    }

    var candidates: [(id: Int, raw: Float)] = []
    if hasFinite, topCount > 0 {
      candidates.reserveCapacity(topCount)
      let limit = min(topCount, min(intValues.count - 1, floatValues.count - 4))
      for offset in 0..<limit {
        let candidateID = Int(intValues[1 + offset])
        let candidateRaw = floatValues[4 + offset]
        guard candidateID >= 0, candidateID < vocabularySize, candidateRaw.isFinite else { continue }
        candidates.append((candidateID, candidateRaw))
      }
      candidates.sort { lhs, rhs in
        if lhs.raw != rhs.raw { return lhs.raw > rhs.raw }
        return lhs.id < rhs.id
      }
    }
    let top = candidates.map { candidate in
      LocalTokenLogprob.Alternative(
        bytes: tokenBytes(candidate.id),
        logprob: min(0, Double(candidate.raw) - normalizer))
    }
    return LocalTokenLogprob(
      bytes: tokenBytes(chosenID), logprob: chosenLogprob, top: top, entropy: entropy)
  }

  /// Records for the tokens the iterator has returned so far (all but the one sampled ahead).
  func deliverable(from start: Int) -> [LocalTokenLogprob] {
    lock.lock(); defer { lock.unlock() }
    let available = lookaheadInRecords ? max(0, records.count - 1) : records.count
    let end = max(start, available)
    return Array(records[min(start, records.count)..<min(end, records.count)])
  }

  /// Records for the first `count` generated tokens, from `start`.
  func records(from start: Int, upTo count: Int) -> [LocalTokenLogprob] {
    lock.lock(); defer { lock.unlock() }
    flushDeferredLocked()
    let end = min(count, records.count)
    return start < end ? Array(records[start..<end]) : []
  }
}
