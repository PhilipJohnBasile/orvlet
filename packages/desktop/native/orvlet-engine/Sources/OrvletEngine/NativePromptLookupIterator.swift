// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import MLXLMCommon

/// Prompt-lookup speculative decoding for one greedy MLX text request
/// (specs/orvlet-engine-prompt-lookup-v153.md). Each round copies at most `maximumProposalTokens`
/// tokens that followed an earlier occurrence of the request history's suffix (or, for an
/// original-text prediction, the matching prediction tokens). The loaded target verifies every
/// proposal in one forward and every emitted token is the target's own greedy token, so the output
/// equals greedy decoding without lookup. A round with no proposal is an ordinary decode step,
/// pipelined like the ordinary iterator: no guess is verified and no draft model runs.
struct NativePromptLookupIterator: TokenIteratorProtocol {
  static let maximumProposalTokens = 4
  /// The tuner's (and a load's) upper bound for `promptLookupTokens`.
  static let largestProposalTokens = 8

  /// Greedy, unmodified chat sampling; raw completions only with an original-text prediction.
  /// At temperature 0 the sampler is an argmax, which top-p, top-k and min-p (often a model card's defaults) cannot change, so they do not
  /// exclude a request; penalties and DRY do.
  static func accepts(_ request: LocalInferenceRequest) -> Bool {
    let sampling = request.sampling
    return (request.rawPrompt == nil || request.prediction != nil) && request.temperature == 0 && request.responseFormat == nil
      && request.logprobs == nil && request.thinking != true && request.controls.isEmpty
      && NativeDRYSettings(sampling) == nil && sampling.presencePenalty == nil && sampling.frequencyPenalty == nil
      && sampling.repetitionPenalty == nil
  }

  /// Where the target stands between rounds. The cache always holds the prompt and every emitted
  /// token except, after a verification round, the queued correction or bonus token.
  private enum Upcoming {
    /// The target's next token, scheduled but not yet read; the chain has already seen it.
    case scheduled(MLXArray)
    /// The last emitted token, not yet fed to the target; the chain has seen every emitted token.
    case queued(Int)
    case finished
  }

  private let model: any LanguageModel
  private let cache: [KVCache]
  private let sampler: any LogitSampler
  /// The request's logit processor chain. Eligible requests carry no penalties, DRY or controls, so in
  /// practice this is the power policy's decode pacing. Verification samples on a copy; the kept chain
  /// sees only tokens that are emitted.
  private var processor: (any LogitProcessor)?
  /// The prompt and every emitted token (bounded); never a rejected proposal.
  private(set) var index: PromptLookupDraftIndex
  private var upcoming: Upcoming
  /// While the output so far equals the start of the original-text prediction, the number of tokens
  /// it covers; nil once it diverges or when there is no prediction.
  private var predictionPrefix: Int?
  /// The shortest history suffix a prompt-history lookup may match. A round whose proposals were all
  /// rejected asks for a one-token-longer match next time (up to the index's longest); any accepted
  /// proposal resets it, so copied text keeps proposing while incidental short repeats stop costing
  /// verification. Original-text prediction lookups always use the two-token minimum.
  private var minimumMatch = PromptLookupDraftIndex.minimumMatchTokens
  /// Proposals per round for this request (the load's `promptLookupTokens`, default 4).
  private var proposalTokens = maximumProposalTokens
  private(set) var state: LMOutput.State?
  private var pending: [Int] = []
  private var pendingIndex = 0
  private var telemetry = SpeculativeDecodingTelemetry()
  private var rounds = 0
  /// Emitted-token count at which the next round returns MLX's unused cached buffers, as the ordinary
  /// iterator does after the prompt and every 256 tokens.
  private var nextBufferRelease = 0

  let maxTokens: Int?
  let promptPrefillTime: TimeInterval
  var tokenCount: Int { telemetry.emittedTokenCount }
  /// Present once a round ran, so a request whose lookup never matched still reports zero proposals.
  var speculativeDecodingTelemetry: SpeculativeDecodingTelemetry? { rounds > 0 ? telemetry : nil }

  /// Prefills the prompt into `cache` and returns the iterator. `index` holds this request's prompt
  /// tokens (and its original-text prediction, if any).
  static func prepare(input: LMInput, model: any LanguageModel, cache: [KVCache], index: PromptLookupDraftIndex,
    parameters: GenerateParameters, components: GenerationComponents, proposalTokens: Int = maximumProposalTokens) throws -> Self {
    guard parameters.temperature == 0, parameters.kvCache == nil, parameters.kvBits == nil, parameters.maxKVSize == nil,
      input.image == nil, input.video == nil, input.audio == nil, input.text.mask == nil,
      !cache.isEmpty, cache.allSatisfy({ $0.isTrimmable }) else {
      throw CoreFailure(code: "unavailable_capability",
        message: "Prompt lookup decoding requires greedy text generation with trimmable full-precision caches.")
    }
    try components.validate(parameters: parameters)
    var processor = components.logitProcessor(parameters: parameters)
    processor?.prompt(input.text.tokens)
    let started = Date.timeIntervalSinceReferenceDate
    let output: LMOutput
    switch try model.prepare(input, cache: cache, state: nil, prefill: parameters.prefill) {
    case .logits(let result): output = result
    case .tokens(let rest):
      output = withPreparedCache(cache, lengths: rest.sequenceLengths) {
        model(rest[text: .newAxis], cache: cache, state: nil)
      }
    }
    guard output.logits.ndim == 3, output.logits.dim(0) == 1, output.logits.dim(1) > 0 else {
      throw CoreFailure(code: "provider_failure", message: "Prompt lookup decoding could not prepare this prompt.")
    }
    let sampler = parameters.sampler()
    let first = Self.sample(output.logits[0..., -1, 0...], sampler: sampler, chain: &processor)
    asyncEval([first] + cache.flatMap { $0.state })
    var iterator = Self(model: model, cache: cache, sampler: sampler, processor: processor, index: index,
      upcoming: .scheduled(first), state: output.state, maxTokens: parameters.maxTokens,
      promptPrefillTime: Date.timeIntervalSinceReferenceDate - started)
    iterator.proposalTokens = Swift.max(1, Swift.min(proposalTokens, Self.largestProposalTokens))
    return iterator
  }

  private init(model: any LanguageModel, cache: [KVCache], sampler: any LogitSampler, processor: (any LogitProcessor)?,
    index: PromptLookupDraftIndex, upcoming: Upcoming, state: LMOutput.State?, maxTokens: Int?,
    promptPrefillTime: TimeInterval) {
    self.model = model; self.cache = cache; self.sampler = sampler; self.processor = processor
    self.index = index; self.upcoming = upcoming; self.state = state
    self.predictionPrefix = index.predictionTokens.isEmpty ? nil : 0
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

  /// The greedy token for `logits` ([1, vocabulary]) after the chain, which then records it (lazily).
  private static func sample(_ logits: MLXArray, sampler: any LogitSampler, chain: inout (any LogitProcessor)?) -> MLXArray {
    let token = sampler.sample(logits: chain?.process(logits: logits) ?? logits)
    chain?.didSample(token: token)
    return token
  }

  /// Copied history continuation; else, while the output still follows the prediction's start, its next
  /// tokens. Never a guess without such a source.
  private func proposals(_ limit: Int) -> [Int] {
    guard limit > 0 else { return [] }
    if let found = index.lookup(maximum: limit, minimumMatch: minimumMatch) { return found }
    if let start = predictionPrefix, start < index.predictionTokens.count {
      return Array(index.predictionTokens[start..<Swift.min(index.predictionTokens.count, start + limit)])
    }
    return []
  }

  /// Whether every layer can rewind exactly after `positions` more tokens. A sliding window that would
  /// wrap cannot restore the rows a rejected proposal overwrote, so that round decodes ordinarily.
  static func canRewind(_ cache: [KVCache], after positions: Int) -> Bool {
    cache.allSatisfy { $0.isTrimmable(after: positions) }
  }

  /// One target forward of `tokens` (shape [n]) on top of the cache; returns logits [1, n, vocabulary].
  private mutating func forward(_ tokens: MLXArray) -> MLXArray {
    let text = LMInput.Text(tokens: tokens)
    let stepCache = tokens.size > 1 ? NativeRowExactAttentionCache.wrapping(cache) : cache
    let output = withPreparedCache(stepCache, lengths: text.sequenceLengths) {
      model(text[text: .newAxis], cache: stepCache, state: state)
    }
    state = output.state
    return output.logits
  }

  private mutating func round() {
    let remaining = maxTokens.map { $0 - tokenCount } ?? proposalTokens + 1
    guard remaining > 0 else { return }
    let scheduled: Bool
    switch upcoming {
    case .finished: return
    case .scheduled: scheduled = true
    case .queued: scheduled = false
    }
    // One token of every round is the target's own, so proposals never exceed remaining - 1.
    var proposed = proposals(Swift.min(proposalTokens, remaining - 1))
    if !proposed.isEmpty, !Self.canRewind(cache, after: proposed.count + (scheduled ? 0 : 1)) { proposed = [] }
    var calls = 0, positions = 0

    // targets[i]: the target's token after the first i proposals were accepted.
    var targets: [MLXArray] = []
    var verifier = processor?.copy()
    switch upcoming {
    case .finished: return
    case .scheduled(let token):
      targets.append(token)
      if !proposed.isEmpty {
        // The scheduled token is fed in place of the first proposal, which is checked against it
        // directly; the remaining proposals follow it in the same forward.
        let first = token.reshaped([1]).asType(.int32)
        let fed = proposed.count == 1 ? first
          : concatenated([first, MLXArray(proposed.dropFirst().map { Int32($0) })])
        let logits = forward(fed)
        calls += 1; positions += proposed.count
        for row in 0..<proposed.count {
          targets.append(Self.sample(logits[0..., row, 0...], sampler: sampler, chain: &verifier))
        }
        asyncEval(targets)
      }
    case .queued(let token):
      let fed = [token] + proposed
      let logits = forward(MLXArray(fed.map { Int32($0) }))
      calls += 1; positions += fed.count
      for row in 0..<fed.count {
        targets.append(Self.sample(logits[0..., row, 0...], sampler: sampler, chain: &verifier))
      }
      // Schedule the verification before any later forward, so reading it never waits behind that work.
      asyncEval(targets)
    }

    if proposed.isEmpty {
      // An ordinary step. Like the ordinary iterator, feed the target's token and schedule the following
      // one before reading this one, so the next forward overlaps this round's host work.
      if !scheduled { processor = verifier }  // The chain has now seen the token sampled above.
      if remaining > 1 {
        let logits = forward(targets[0].reshaped([1]))
        calls += 1; positions += 1
        let following = Self.sample(logits[0..., -1, 0...], sampler: sampler, chain: &processor)
        asyncEval([following] + cache.flatMap { $0.state })
        upcoming = .scheduled(following)
      } else {
        upcoming = .finished
      }
      record([targets[0].item(Int.self)], proposed: proposed, accepted: 0, calls: calls, positions: positions)
      return
    }

    let values = targets.map { $0.item(Int.self) }
    var accepted = 0
    while accepted < proposed.count, proposed[accepted] == values[accepted] { accepted += 1 }
    let emitted = Array(values.prefix(accepted + 1))
    // The kept chain has already seen a scheduled first token; it records the rest of what is emitted.
    for token in emitted.dropFirst(scheduled ? 1 : 0) { processor?.didSample(token: MLXArray([Int32(token)])) }
    // Drop cache rows past the accepted prefix. A fed scheduled token is emitted, so it always stays.
    let kept = scheduled ? Swift.max(accepted, 1) : accepted
    if proposed.count > kept { for layer in cache { _ = layer.trim(proposed.count - kept) } }
    asyncEval(cache.flatMap { $0.state })
    if scheduled, accepted == 0 {
      // The fed scheduled token's row already produced the next target token.
      processor?.didSample(token: MLXArray([Int32(values[1])]))
      upcoming = .scheduled(targets[1])
    } else {
      upcoming = .queued(emitted[accepted])
    }
    record(emitted, proposed: proposed, accepted: accepted, calls: calls, positions: positions)
  }

  private mutating func record(_ emitted: [Int], proposed: [Int], accepted: Int, calls: Int, positions: Int) {
    if tokenCount >= nextBufferRelease {
      MLX.Memory.clearCache()
      nextBufferRelease = tokenCount + 256
    }
    if !proposed.isEmpty, index.predictionTokens.isEmpty {
      minimumMatch = accepted > 0 ? PromptLookupDraftIndex.minimumMatchTokens
        : Swift.min(minimumMatch + 1, PromptLookupDraftIndex.maximumMatchTokens)
    }
    index.append(emitted)
    if let prefix = predictionPrefix {
      let end = prefix + emitted.count
      predictionPrefix = end <= index.predictionTokens.count
        && Array(index.predictionTokens[prefix..<end]) == emitted ? end : nil
    }
    pending = emitted
    rounds += 1
    telemetry = SpeculativeDecodingTelemetry(
      roundCount: telemetry.roundCount + (proposed.isEmpty ? 0 : 1),
      draftTokenCount: telemetry.draftTokenCount + proposed.count,
      acceptedDraftTokenCount: telemetry.acceptedDraftTokenCount + accepted,
      targetModelCallCount: telemetry.targetModelCallCount + calls,
      draftModelCallCount: 0,
      targetVerifiedTokenCount: telemetry.targetVerifiedTokenCount + positions,
      emittedTokenCount: telemetry.emittedTokenCount)
  }

  private static func counted(_ current: SpeculativeDecodingTelemetry, emitted: Int) -> SpeculativeDecodingTelemetry {
    SpeculativeDecodingTelemetry(roundCount: current.roundCount,
      draftTokenCount: current.draftTokenCount,
      acceptedDraftTokenCount: current.acceptedDraftTokenCount,
      targetModelCallCount: current.targetModelCallCount,
      draftModelCallCount: current.draftModelCallCount,
      targetVerifiedTokenCount: current.targetVerifiedTokenCount,
      emittedTokenCount: Swift.max(0, current.emittedTokenCount + emitted))
  }
}
