// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import MLXLMCommon

/// Live Dory self-speculation for one greedy MLX text request (row 2265,
/// specs/orvlet-engine-dory-self-speculation-row-2265.md).
///
/// The target runs `verifyLoops` recurrent loops with its own per-loop key/value caches. A second
/// cache set belongs to the one-loop draft, so the draft state is exact and never overwrites the
/// target's. Each round: the draft (one loop) proposes up to `proposalTokens` tokens one at a time
/// on its cache; the target scores the queued token plus every proposal in ONE batched forward on
/// its cache; the longest agreeing prefix is kept and both caches are trimmed to it (rejected rows
/// are removed with `KVCache.trim`). Every emitted token is the target's own greedy token, so the
/// reply equals plain decoding by construction. A cache that cannot rewind exactly (a sliding
/// window that would wrap) makes that round an ordinary single-token step.
struct NativeDorySpeculationIterator: TokenIteratorProtocol {
  static let defaultProposalTokens = 3
  static let largestProposalTokens = 8

  /// Greedy, unmodified chat sampling, like prompt lookup; one loop needs no speculation.
  static func accepts(_ request: LocalInferenceRequest, verifyLoops: Int) -> Bool {
    verifyLoops >= 2 && request.prediction == nil && NativePromptLookupIterator.accepts(request)
  }

  private let model: any LanguageModel
  private let draftModel: any LanguageModel
  private let cache: [KVCache]
  private let draftCache: [KVCache]
  private let sampler: any LogitSampler
  private var processor: (any LogitProcessor)?
  private let verifyLoops: Int
  private let proposalTokens: Int
  /// Prompt plus every emitted token. The target cache holds all but the last (the queued token).
  private var sequence: [Int]
  /// Exactly the tokens the draft cache holds, always a prefix of `sequence`.
  private var draftContent: [Int] = []
  private var pending: [Int] = []
  private var pendingIndex = 0
  private var finished = false
  private var telemetry = SpeculativeDecodingTelemetry()
  private var rounds = 0
  private var nextBufferRelease = 0
  private(set) var state: LMOutput.State?

  let maxTokens: Int?
  let promptPrefillTime: TimeInterval
  var tokenCount: Int { telemetry.emittedTokenCount }
  var speculativeDecodingTelemetry: SpeculativeDecodingTelemetry? { rounds > 0 ? telemetry : nil }

  /// Prefills the prompt into the target cache and emits the first token. The draft cache is filled
  /// lazily by the first round that drafts, in chunks.
  static func prepare(
    input: LMInput, promptTokens: [Int], model: any LanguageModel, draftModel: any LanguageModel,
    cache: [KVCache], draftCache: [KVCache], verifyLoops: Int, parameters: GenerateParameters,
    components: GenerationComponents, proposalTokens: Int = defaultProposalTokens
  ) throws -> Self {
    guard parameters.temperature == 0, parameters.kvCache == nil, parameters.kvBits == nil,
      parameters.maxKVSize == nil, input.image == nil, input.video == nil, input.audio == nil,
      input.text.mask == nil, !cache.isEmpty, !draftCache.isEmpty, verifyLoops >= 2 else {
      throw CoreFailure(code: "unavailable_capability",
        message: "Dory self-speculation requires greedy text generation with full-precision caches and at least two loops.")
    }
    try components.validate(parameters: parameters)
    var processor = components.logitProcessor(parameters: parameters)
    processor?.prompt(input.text.tokens)
    let started = Date.timeIntervalSinceReferenceDate
    let output: LMOutput
    switch try NativeDoryLoopSelection.$loops.withValue(verifyLoops, operation: {
      try model.prepare(input, cache: cache, state: nil, prefill: parameters.prefill)
    }) {
    case .logits(let result): output = result
    case .tokens(let rest):
      output = NativeDoryLoopSelection.$loops.withValue(verifyLoops) {
        withPreparedCache(cache, lengths: rest.sequenceLengths) {
          model(rest[text: .newAxis], cache: cache, state: nil)
        }
      }
    }
    guard output.logits.ndim == 3, output.logits.dim(0) == 1, output.logits.dim(1) > 0 else {
      throw CoreFailure(code: "provider_failure", message: "Dory self-speculation could not prepare this prompt.")
    }
    let sampler = parameters.sampler()
    let logits = output.logits[0..., -1, 0...]
    let first = sampler.sample(logits: processor?.process(logits: logits) ?? logits)
    processor?.didSample(token: first)
    let token = first.item(Int.self)
    var iterator = Self(
      model: model, draftModel: draftModel, cache: cache, draftCache: draftCache, sampler: sampler,
      processor: processor, verifyLoops: verifyLoops,
      proposalTokens: Swift.max(1, Swift.min(proposalTokens, largestProposalTokens)),
      sequence: promptTokens + [token], state: output.state, maxTokens: parameters.maxTokens,
      promptPrefillTime: Date.timeIntervalSinceReferenceDate - started)
    iterator.pending = [token]
    return iterator
  }

  private init(
    model: any LanguageModel, draftModel: any LanguageModel, cache: [KVCache], draftCache: [KVCache],
    sampler: any LogitSampler, processor: (any LogitProcessor)?, verifyLoops: Int, proposalTokens: Int,
    sequence: [Int], state: LMOutput.State?, maxTokens: Int?, promptPrefillTime: TimeInterval
  ) {
    self.model = model; self.draftModel = draftModel; self.cache = cache; self.draftCache = draftCache
    self.sampler = sampler; self.processor = processor; self.verifyLoops = verifyLoops
    self.proposalTokens = proposalTokens; self.sequence = sequence; self.state = state
    self.maxTokens = maxTokens; self.promptPrefillTime = promptPrefillTime
  }

  mutating func next() -> Int? {
    guard !Task.isCancelled else { return nil }
    if let maxTokens, tokenCount >= maxTokens { return nil }
    if pendingIndex >= pending.count {
      pending.removeAll(keepingCapacity: true)
      pendingIndex = 0
      autoreleasepool { round() }
    }
    guard pendingIndex < pending.count else { return nil }
    let token = pending[pendingIndex]
    pendingIndex += 1
    telemetry = Self.counted(telemetry, emitted: 1)
    return token
  }

  mutating func discardGeneratedToken() {
    telemetry = Self.counted(telemetry, emitted: -1)
  }

  private static func canRewind(_ cache: [KVCache], after positions: Int) -> Bool {
    cache.allSatisfy { $0.isTrimmable(after: positions) }
  }

  /// One forward of `tokens` ([n]) on `cache` at `loops` loops; returns logits [1, n, vocabulary].
  private func forward(_ tokens: MLXArray, model: any LanguageModel, cache: [KVCache], loops: Int) -> MLXArray {
    let text = LMInput.Text(tokens: tokens)
    return NativeDoryLoopSelection.$loops.withValue(loops) {
      withPreparedCache(cache, lengths: text.sequenceLengths) {
        model(text[text: .newAxis], cache: cache, state: nil).logits
      }
    }
  }

  private static func argmaxToken(_ logits: MLXArray) -> MLXArray {
    argMax(logits, axis: -1).asType(.int32)
  }

  /// Feeds every token the draft cache lacks (in chunks) and returns the first draft token.
  private mutating func catchUpDraft() -> MLXArray {
    let chunk = 512
    var last: MLXArray?
    while draftContent.count < sequence.count {
      let end = Swift.min(sequence.count, draftContent.count + chunk)
      let slice = Array(sequence[draftContent.count ..< end])
      let logits = forward(MLXArray(slice.map { Int32($0) }), model: draftModel, cache: draftCache, loops: 1)
      draftContent.append(contentsOf: slice)
      if draftContent.count < sequence.count {
        eval(logits)
        eval(draftCache.flatMap { $0.state })
      } else {
        last = Self.argmaxToken(logits[0..., -1, 0...])
      }
    }
    return last!
  }

  private mutating func round() {
    guard !finished else { return }
    let remaining = maxTokens.map { $0 - tokenCount } ?? proposalTokens + 1
    guard remaining > 0 else { return }
    let queued = sequence.last!
    var count = Swift.min(proposalTokens, remaining - 1)
    let lag = sequence.count - draftContent.count
    if count > 0, !(Self.canRewind(cache, after: count + 1) && Self.canRewind(draftCache, after: lag + count)) {
      count = 0
    }
    if count == 0 {
      // An ordinary step: one target token.
      let logits = forward(MLXArray([Int32(queued)]), model: model, cache: cache, loops: verifyLoops)
      let token = sampleToken(logits[0..., -1, 0...], chain: &processor)
      let value = token.item(Int.self)
      sequence.append(value)
      emit([value], proposed: 0, accepted: 0, targetCalls: 1, draftCalls: 0, positions: 1)
      return
    }

    // Draft: the one-loop pass proposes `count` tokens, each fed to the next without a host read.
    var draftArrays: [MLXArray] = []
    var first = catchUpDraft()
    draftArrays.append(first)
    var draftCalls = 1
    for _ in 1 ..< count {
      let logits = forward(first.reshaped([1]), model: draftModel, cache: draftCache, loops: 1)
      first = Self.argmaxToken(logits[0..., -1, 0...])
      draftArrays.append(first)
      draftCalls += 1
    }
    let proposed = concatenated(draftArrays.map { $0.reshaped([1]) })
    // The draft cache now holds the sequence plus every proposal but the last.
    let proposals = proposed.asArray(Int32.self).map(Int.init)
    draftContent.append(contentsOf: proposals.dropLast())

    // Verify: queued token plus every proposal in one batched target forward.
    let fed = concatenated([MLXArray([Int32(queued)]), proposed])
    let logits = forward(fed, model: model, cache: cache, loops: verifyLoops)
    var verifier = processor?.copy()
    var targets: [MLXArray] = []
    for row in 0 ... proposals.count {
      targets.append(sampleToken(logits[0..., row, 0...], chain: &verifier))
    }
    let values = concatenated(targets.map { $0.reshaped([1]) }).asArray(Int32.self).map(Int.init)
    var accepted = 0
    while accepted < proposals.count, proposals[accepted] == values[accepted] { accepted += 1 }
    let emitted = Array(values.prefix(accepted + 1))
    // The kept chain sees only emitted tokens.
    for token in emitted where processor != nil { processor?.didSample(token: MLXArray([Int32(token)])) }
    // Rollback: the target keeps the queued token and every accepted proposal.
    let rejected = proposals.count - accepted
    if rejected > 0 { for layer in cache { _ = layer.trim(rejected) } }
    sequence.append(contentsOf: emitted)
    // The draft cache keeps its longest prefix that still matches the sequence.
    var common = 0
    let limit = Swift.min(draftContent.count, sequence.count)
    while common < limit, draftContent[common] == sequence[common] { common += 1 }
    let drop = draftContent.count - common
    if drop > 0 {
      for layer in draftCache { _ = layer.trim(drop) }
      draftContent.removeLast(drop)
    }
    asyncEval(cache.flatMap { $0.state } + draftCache.flatMap { $0.state })
    emit(emitted, proposed: proposals.count, accepted: accepted, targetCalls: 1, draftCalls: draftCalls,
      positions: proposals.count + 1)
  }

  private func sampleToken(_ logits: MLXArray, chain: inout (any LogitProcessor)?) -> MLXArray {
    let token = sampler.sample(logits: chain?.process(logits: logits) ?? logits)
    chain?.didSample(token: token)
    return token
  }

  private mutating func emit(
    _ tokens: [Int], proposed: Int, accepted: Int, targetCalls: Int, draftCalls: Int, positions: Int
  ) {
    if tokenCount >= nextBufferRelease {
      MLX.Memory.clearCache()
      nextBufferRelease = tokenCount + 256
    }
    pending = tokens
    rounds += 1
    telemetry = SpeculativeDecodingTelemetry(
      roundCount: telemetry.roundCount + (proposed > 0 ? 1 : 0),
      draftTokenCount: telemetry.draftTokenCount + proposed,
      acceptedDraftTokenCount: telemetry.acceptedDraftTokenCount + accepted,
      targetModelCallCount: telemetry.targetModelCallCount + targetCalls,
      draftModelCallCount: telemetry.draftModelCallCount + draftCalls,
      targetVerifiedTokenCount: telemetry.targetVerifiedTokenCount + positions,
      emittedTokenCount: telemetry.emittedTokenCount)
  }

  private static func counted(_ current: SpeculativeDecodingTelemetry, emitted: Int) -> SpeculativeDecodingTelemetry {
    SpeculativeDecodingTelemetry(
      roundCount: current.roundCount, draftTokenCount: current.draftTokenCount,
      acceptedDraftTokenCount: current.acceptedDraftTokenCount,
      targetModelCallCount: current.targetModelCallCount, draftModelCallCount: current.draftModelCallCount,
      targetVerifiedTokenCount: current.targetVerifiedTokenCount,
      emittedTokenCount: Swift.max(0, current.emittedTokenCount + emitted))
  }
}
