// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import MLXLMCommon

/// A request-local two-branch greedy verifier. Candidate branches share the loaded draft model;
/// both candidate rows are evaluated in each batched model call.
struct NativeParallelDraftCandidateIterator: TokenIteratorProtocol {
  private let mainModel: NativePromptBoundary
  private let draftModel: NativePromptBoundary
  private let mainCache: [KVCache]
  private let draftCache: [KVCache]
  private let sampler: any LogitSampler
  private var processor: (any LogitProcessor)?
  private let numDraftTokens: Int
  private var mainNextLogits: MLXArray
  private var draftNextLogits: MLXArray
  private var pendingToken: Int?
  private var pendingTokens: [Int] = []
  private var pendingIndex = 0
  private var telemetry = SpeculativeDecodingTelemetry()

  let maxTokens: Int?
  var tokenCount: Int { telemetry.emittedTokenCount }
  let promptPrefillTime: TimeInterval
  var state: LMOutput.State? { nil }
  var speculativeDecodingTelemetry: SpeculativeDecodingTelemetry? {
    telemetry.roundCount > 0 ? telemetry : nil
  }

  /// Cache copies keep the existing prompt prefix available if a model reports state that this
  /// candidate path cannot carry. On success the caller replaces the original cache references;
  /// the branch row and the turn admission cover the temporary duplicate.
  static func prepare(
    input: LMInput, mainModel: NativePromptBoundary, draftModel: NativePromptBoundary,
    mainCache: [KVCache], draftCache: [KVCache], parameters: GenerateParameters,
    numDraftTokens: Int, components: GenerationComponents
  ) throws -> Self? {
    guard supportsSingleRowSimpleCaches(mainCache), supportsSingleRowSimpleCaches(draftCache),
      cacheOffset(mainCache) == cacheOffset(draftCache) else { return nil }

    try components.validate(parameters: parameters)
    var processor = components.logitProcessor(parameters: parameters)
    processor?.prompt(input.text.tokens)
    let startedAt = Date.timeIntervalSinceReferenceDate
    guard case .logits(let mainOutput) = try mainModel.prepare(input, cache: mainCache, state: nil, prefill: parameters.prefill),
      case .logits(let draftOutput) = try draftModel.prepare(input, cache: draftCache, state: nil, prefill: parameters.prefill) else {
      return nil
    }
    guard mainOutput.state == nil, draftOutput.state == nil,
      mainModel.captured != nil, draftModel.captured != nil,
      mainOutput.logits.ndim == 3, mainOutput.logits.dim(0) == 1, mainOutput.logits.dim(1) > 0,
      draftOutput.logits.ndim == 3, draftOutput.logits.dim(0) == 1, draftOutput.logits.dim(1) > 0,
      hasSingleRowState(mainCache), hasSingleRowState(draftCache),
      cacheOffset(mainCache) == cacheOffset(draftCache),
      cacheOffset(mainCache) == mainCache.first?.offset else { return nil }

    let mainNextLogits = mainOutput.logits[0..., -1, 0...]
    let draftNextLogits = draftOutput.logits[0..., -1, 0...]
    eval(mainNextLogits, draftNextLogits, mainCache.flatMap { $0.state }, draftCache.flatMap { $0.state })
    return Self(
      mainModel: mainModel, draftModel: draftModel, mainCache: mainCache, draftCache: draftCache,
      sampler: parameters.sampler(), processor: processor, numDraftTokens: numDraftTokens,
      mainNextLogits: mainNextLogits, draftNextLogits: draftNextLogits,
      maxTokens: parameters.maxTokens,
      promptPrefillTime: Date.timeIntervalSinceReferenceDate - startedAt)
  }

  private init(
    mainModel: NativePromptBoundary, draftModel: NativePromptBoundary, mainCache: [KVCache],
    draftCache: [KVCache], sampler: any LogitSampler, processor: (any LogitProcessor)?,
    numDraftTokens: Int, mainNextLogits: MLXArray, draftNextLogits: MLXArray,
    maxTokens: Int?, promptPrefillTime: TimeInterval
  ) {
    self.mainModel = mainModel; self.draftModel = draftModel
    self.mainCache = mainCache; self.draftCache = draftCache
    self.sampler = sampler; self.processor = processor; self.numDraftTokens = numDraftTokens
    self.mainNextLogits = mainNextLogits; self.draftNextLogits = draftNextLogits
    self.maxTokens = maxTokens; self.promptPrefillTime = promptPrefillTime
  }

  static func supportsSingleRowSimpleCaches(_ cache: [KVCache]) -> Bool {
    !cache.isEmpty && cache.allSatisfy { $0 is KVCacheSimple }
      && cacheOffset(cache) != nil
  }

  private static func cacheOffset(_ cache: [KVCache]) -> Int? {
    guard let offset = cache.first?.offset, cache.allSatisfy({ $0.offset == offset }) else { return nil }
    return offset
  }

  private static func hasSingleRowState(_ cache: [KVCache]) -> Bool {
    cache.allSatisfy { item in
      guard let simple = item as? KVCacheSimple else { return false }
      let arrays = simple.state
      return !arrays.isEmpty && arrays.allSatisfy { $0.ndim >= 1 && $0.dim(0) == 1 }
    }
  }

  mutating func next() -> Int? {
    guard !Task.isCancelled else { return nil }
    if maxTokens.map({ tokenCount >= $0 }) == true { return nil }

    if pendingIndex >= pendingTokens.count {
      pendingTokens.removeAll(keepingCapacity: true)
      pendingIndex = 0
      autoreleasepool { speculateRound() }
    }
    guard pendingIndex < pendingTokens.count else { return nil }
    let token = pendingTokens[pendingIndex]
    pendingIndex += 1
    telemetry = Self.updated(telemetry, emitted: 1)
    return token
  }

  mutating func discardGeneratedToken() {
    telemetry = Self.updated(telemetry, emitted: -1)
  }

  private mutating func speculateRound() {
    guard maxTokens.map({ tokenCount < $0 }) ?? true else { return }
    let remaining = maxTokens.map { $0 - tokenCount } ?? numDraftTokens
    let depth = Swift.min(remaining, numDraftTokens)
    guard depth > 0 else { return }

    let queuedToken = pendingToken
    pendingToken = nil
    if let queuedToken {
      let draftFeed = tokenInput([[Int32(queuedToken)]])
      let draftOutput = draftModel(draftFeed, cache: draftCache, state: nil)
      draftNextLogits = draftOutput.logits[0..., -1, 0...]
      eval(draftNextLogits, draftCache.flatMap { $0.state })
    }

    var draftProcessor = processor?.copy()
    let draftRoot = draftProcessor?.process(logits: draftNextLogits) ?? draftNextLogits
    guard draftRoot.dim(-1) >= 2 else { return }
    let first = sampler.sample(logits: draftRoot).asArray(Int.self).first
    let topTwo = argPartition(-draftRoot, kth: 1, axis: -1)[0..., ..<2].asArray(Int.self)
    guard let first, let second = topTwo.first(where: { $0 != first }) else { return }

    var candidates = [[Int32(first)], [Int32(second)]]
    if depth > 1 {
      guard Self.expandToTwoRows(draftCache) else { return }
      for _ in 1 ..< depth {
        guard !Task.isCancelled else { Self.collapse(draftCache, to: 0); return }
        let feed = tokenInput(candidates.map { [$0[$0.count - 1]] })
        let output = Self.forwardRows(draftModel, feed, cache: draftCache)
        var logits = output.logits[0..., -1, 0...]
        logits = draftProcessor?.process(logits: logits) ?? logits
        let proposed = sampler.sample(logits: logits).asArray(Int.self)
        guard proposed.count == 2 else { Self.collapse(draftCache, to: 0); return }
        draftProcessor?.didSample(token: MLXArray(proposed.map(Int32.init)))
        for row in 0 ..< 2 { candidates[row].append(Int32(proposed[row])) }
        eval(output.logits, draftCache.flatMap { $0.state })
      }
    }

    guard Self.expandToTwoRows(mainCache) else {
      if depth > 1 { Self.collapse(draftCache, to: 0) }
      return
    }
    let verifiedRows = candidates.map { row -> [Int32] in
      queuedToken.map { [Int32($0)] + row } ?? row
    }
    let targetInput = tokenInput(verifiedRows)
    let targetOutput = Self.forwardRows(mainModel, targetInput, cache: mainCache, rowExact: true)
    guard targetOutput.state == nil else {
      Self.collapse(mainCache, to: 0)
      if depth > 1 { Self.collapse(draftCache, to: 0) }
      return
    }
    eval(targetOutput.logits, mainCache.flatMap { $0.state })

    var bestRow = 0
    var bestAccepted = -1
    var bestCorrection = 0
    for row in 0 ..< 2 {
      var targetProcessor = processor?.copy()
      var accepted = 0
      var mismatchToken: Int?
      for position in 0 ..< depth {
        let expected: Int
        if queuedToken == nil && position == 0 {
          expected = greedy(mainNextLogits, processor: &targetProcessor)
        } else {
          let resultPosition = queuedToken == nil ? position - 1 : position
          expected = greedy(targetOutput.logits[row..., resultPosition, 0...], processor: &targetProcessor)
        }
        guard expected == Int(candidates[row][position]) else {
          mismatchToken = expected
          break
        }
        accepted += 1
      }
      let correction: Int
      if let mismatchToken {
        correction = mismatchToken
      } else {
        // Every candidate matched. Sample the target bonus token once from the logits after the
        // accepted branch; mismatches already sampled their correction inside the loop above.
        let bonusPosition = queuedToken == nil ? accepted - 1 : accepted
        correction = greedy(targetOutput.logits[row..., bonusPosition, 0...], processor: &targetProcessor)
      }
      if accepted > bestAccepted {
        bestRow = row; bestAccepted = accepted; bestCorrection = correction
      }
    }

    let acceptedTokens = candidates[bestRow].prefix(bestAccepted).map(Int.init)
    pendingToken = bestCorrection
    pendingTokens = Array(acceptedTokens.prefix(remaining))
    if pendingTokens.count < remaining { pendingTokens.append(bestCorrection) }

    Self.collapse(mainCache, to: bestRow)
    let targetTail = depth - bestAccepted
    for cache in mainCache { _ = cache.trim(targetTail) }

    var draftCalls = queuedToken == nil ? 0 : 1
    if depth > 1 {
      Self.collapse(draftCache, to: bestRow)
      for cache in draftCache { _ = cache.trim(Swift.max(0, depth - 1 - bestAccepted)) }
      draftCalls += depth - 1
    }
    eval(mainCache.flatMap { $0.state } + draftCache.flatMap { $0.state })
    if bestAccepted == depth {
      let acceptedLast = candidates[bestRow][depth - 1]
      let feed = tokenInput([[acceptedLast]])
      let output = draftModel(feed, cache: draftCache, state: nil)
      draftNextLogits = output.logits[0..., -1, 0...]
      eval(draftNextLogits, draftCache.flatMap { $0.state })
      draftCalls += 1
    }

    let targetVerified = 2 * depth + (queuedToken == nil ? 1 : 2)
    telemetry = Self.recordRound(telemetry, drafted: 2 * depth, accepted: bestAccepted,
      targetVerified: targetVerified, draftCalls: draftCalls)
  }

  private func greedy(_ logits: MLXArray, processor: inout (any LogitProcessor)?) -> Int {
    let processed = processor?.process(logits: logits) ?? logits
    let token = sampler.sample(logits: processed).asArray(Int.self)[0]
    processor?.didSample(token: MLXArray([Int32(token)]))
    return token
  }

  /// Every multi-row forward of this iterator goes through here. A multi-row call gets one RoPE
  /// offset per row: pinned MLX 0.31.1 rotates only row 0 of a scalar-offset single-step call.
  static func forwardRows(_ model: any LanguageModel, _ input: LMInput.Text, cache: [KVCache],
    rowExact: Bool = false) -> LMOutput {
    let rows = input.tokens.ndim == 2 ? input.tokens.dim(0) : 1
    guard rows > 1, cache.allSatisfy({ $0 is KVCacheSimple }) else {
      return model(input, cache: cache, state: nil)
    }
    let views: [KVCache] = cache.map {
      NativeRowOffsetKVCacheView(base: $0 as! KVCacheSimple, rows: rows, rowExact: rowExact)
    }
    return model(input, cache: views, state: nil)
  }

  private func tokenInput(_ rows: [[Int32]]) -> LMInput.Text {
    let sequenceLength = rows.first?.count ?? 0
    return LMInput.Text(tokens: MLXArray(rows.flatMap { $0 }, [rows.count, sequenceLength]))
  }

  static func expandToTwoRows(_ caches: [KVCache]) -> Bool {
    guard supportsSingleRowSimpleCaches(caches), hasSingleRowState(caches) else { return false }
    for cache in caches {
      let simple = cache as! KVCacheSimple
      simple.state = simple.state.map { concatenated([$0, $0], axis: 0) }
    }
    return true
  }

  private static func collapse(_ caches: [KVCache], to row: Int) {
    let index = MLXArray([Int32(row)])
    for cache in caches {
      guard let simple = cache as? KVCacheSimple else { continue }
      simple.state = simple.state.map { $0.take(index, axis: 0) }
    }
  }

  private static func recordRound(_ current: SpeculativeDecodingTelemetry, drafted: Int,
    accepted: Int, targetVerified: Int, draftCalls: Int) -> SpeculativeDecodingTelemetry {
    SpeculativeDecodingTelemetry(roundCount: current.roundCount + 1,
      draftTokenCount: current.draftTokenCount + drafted,
      acceptedDraftTokenCount: current.acceptedDraftTokenCount + accepted,
      targetModelCallCount: current.targetModelCallCount + 1,
      draftModelCallCount: current.draftModelCallCount + draftCalls,
      targetVerifiedTokenCount: current.targetVerifiedTokenCount + targetVerified,
      emittedTokenCount: current.emittedTokenCount)
  }

  private static func updated(_ current: SpeculativeDecodingTelemetry, emitted: Int) -> SpeculativeDecodingTelemetry {
    SpeculativeDecodingTelemetry(roundCount: current.roundCount,
      draftTokenCount: current.draftTokenCount,
      acceptedDraftTokenCount: current.acceptedDraftTokenCount,
      targetModelCallCount: current.targetModelCallCount,
      draftModelCallCount: current.draftModelCallCount,
      targetVerifiedTokenCount: current.targetVerifiedTokenCount,
      emittedTokenCount: Swift.max(0, current.emittedTokenCount + emitted))
  }
}

/// A per-call view over one expanded cache layer whose rows share one position. It forwards all
/// storage to that layer and reports the position once per row, so MLX takes its batched RoPE
/// kernel (specs/orvlet-engine-parallel-multidraft.md, "Per-row rotary positions"). When `rowExact`
/// is enabled (target verification, row 2766), each branch token attends with the same `[1, H, 1, D]`
/// unmasked call as one-token plain decoding, including past MLX's 1,024-token 2-pass SDPA boundary.
final class NativeRowOffsetKVCacheView: BatchPositionedKVCache, KVCacheAttentionProtocol {
  private let base: KVCacheSimple
  private let rows: Int
  private let rowExact: Bool

  init(base: KVCacheSimple, rows: Int, rowExact: Bool = false) {
    self.base = base; self.rows = rows; self.rowExact = rowExact
  }

  var offset: Int { base.offset }
  var maxSize: Int? { base.maxSize }
  var batchOffset: MLXArray { MLXArray([Int32](repeating: Int32(base.offset), count: rows)) }
  var ropeOffset: RoPEOffset { .batch(batchOffset) }
  var state: [MLXArray] {
    get { base.state }
    set { base.state = newValue }
  }
  var metaState: [String] {
    get { base.metaState }
    set { base.metaState = newValue }
  }
  var isTrimmable: Bool { base.isTrimmable }

  func innerState() -> [MLXArray] { base.innerState() }
  func isTrimmable(after positions: Int) -> Bool { base.isTrimmable(after: positions) }
  @discardableResult func trim(_ count: Int) -> Int { base.trim(count) }
  func update(keys: MLXArray, values: MLXArray) -> (MLXArray, MLXArray) {
    base.update(keys: keys, values: values)
  }
  func updateAndAttend(queries: MLXArray, keys: MLXArray, values: MLXArray, scale: Float,
    mask: MLXFast.ScaledDotProductAttentionMaskMode) -> MLXArray {
    let before = base.offset
    let (cachedKeys, cachedValues) = base.update(keys: keys, values: values)
    let batch = queries.dim(0)
    let seq = queries.dim(2)
    guard rowExact, batch > 1 || seq > 1 else {
      return MLXFast.scaledDotProductAttention(queries: queries, keys: cachedKeys, values: cachedValues, scale: scale, mask: mask)
    }
    var batchOutputs: [MLXArray] = []
    batchOutputs.reserveCapacity(batch)
    for b in 0 ..< batch {
      var seqOutputs: [MLXArray] = []
      seqOutputs.reserveCapacity(seq)
      for t in 0 ..< seq {
        let visible = Swift.min(cachedKeys.dim(2), before + t + 1)
        seqOutputs.append(MLXFast.scaledDotProductAttention(
          queries: queries[b ..< (b + 1), 0..., t ..< (t + 1), 0...],
          keys: cachedKeys[b ..< (b + 1), 0..., ..<visible, 0...],
          values: cachedValues[b ..< (b + 1), 0..., ..<visible, 0...],
          scale: scale, mask: .none))
      }
      batchOutputs.append(seq == 1 ? seqOutputs[0] : concatenated(seqOutputs, axis: 2))
    }
    return batch == 1 ? batchOutputs[0] : concatenated(batchOutputs, axis: 0)
  }
  func makeMask(n: Int, windowSize: Int?, returnArray: Bool) -> MLXFast.ScaledDotProductAttentionMaskMode {
    base.makeMask(n: n, windowSize: windowSize, returnArray: returnArray)
  }
  func copy() -> any KVCache { base.copy() }
  func prepare(lengths: [Int]?) { base.prepare(lengths: lengths) }
  func prepare(lengths: MLXArray?) { base.prepare(lengths: lengths) }
  func finalize() { base.finalize() }
}

/// Keeps the existing pinned iterator as the fallback without making the request loop generic over
/// two different iterator implementations.
enum NativeSpeculativeIterator: TokenIteratorProtocol {
  case single(SpeculativeTokenIterator)
  case parallel(NativeParallelDraftCandidateIterator)
  /// Adaptive draft length (specs/orvlet-engine-gguf-performance-and-adaptive-draft.md).
  case adaptive(NativeAdaptiveDraftIterator)

  var maxTokens: Int? {
    switch self {
    case .single(let iterator): iterator.maxTokens
    case .parallel(let iterator): iterator.maxTokens
    case .adaptive(let iterator): iterator.maxTokens
    }
  }

  var tokenCount: Int {
    switch self {
    case .single(let iterator): iterator.tokenCount
    case .parallel(let iterator): iterator.tokenCount
    case .adaptive(let iterator): iterator.tokenCount
    }
  }

  var promptPrefillTime: TimeInterval {
    switch self {
    case .single(let iterator): iterator.promptPrefillTime
    case .parallel(let iterator): iterator.promptPrefillTime
    case .adaptive(let iterator): iterator.promptPrefillTime
    }
  }

  var state: LMOutput.State? {
    switch self {
    case .single(let iterator): iterator.state
    case .parallel(let iterator): iterator.state
    case .adaptive(let iterator): iterator.state
    }
  }

  var speculativeDecodingTelemetry: SpeculativeDecodingTelemetry? {
    switch self {
    case .single(let iterator): iterator.speculativeDecodingTelemetry
    case .parallel(let iterator): iterator.speculativeDecodingTelemetry
    case .adaptive(let iterator): iterator.speculativeDecodingTelemetry
    }
  }

  mutating func next() -> Int? {
    switch self {
    case .single(var iterator):
      let token = iterator.next()
      self = .single(iterator)
      return token
    case .parallel(var iterator):
      let token = iterator.next()
      self = .parallel(iterator)
      return token
    case .adaptive(var iterator):
      let token = iterator.next()
      self = .adaptive(iterator)
      return token
    }
  }

  mutating func discardGeneratedToken() {
    switch self {
    case .single(var iterator):
      iterator.discardGeneratedToken()
      self = .single(iterator)
    case .parallel(var iterator):
      iterator.discardGeneratedToken()
      self = .parallel(iterator)
    case .adaptive(var iterator):
      iterator.discardGeneratedToken()
      self = .adaptive(iterator)
    }
  }
}
