// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import MLXLLM
import MLXLMCommon

/// Row 2765 (specs/orvlet-engine-self-trained-draft-head.md): production `TokenIteratorProtocol` that
/// drafts 1 token per round using a promoted `NativeDraftHead` and verifies every token strictly against
/// the frozen target model.
///
/// Lossless target verification guarantees:
/// - In `.batched` mode, the target runs one 2-row forward over `[pending, draft]` through
///   `NativeRowExactAttentionCache`. `draft` is emitted only if the target's own argmax at position 0
///   equals `draft`; otherwise 1 KV position is trimmed and only the target's own token is emitted.
/// - In `.exact` mode, the target runs one-token-at-a-time forwards identical to plain greedy decoding
///   and counts `draft` as accepted iff the target's own argmax equals it.
/// - If the draft head ever yields an out-of-range token ID or non-finite feature, the iterator
///   falls back permanently to plain single-token target decoding for the remainder of the turn and
///   invokes `onFallback` so the engine detaches the head cleanly.
struct NativeDraftHeadIterator: TokenIteratorProtocol {
  static func accepts(_ request: LocalInferenceRequest) -> Bool {
    let sampling = request.sampling
    return request.rawPrompt == nil
      && request.prediction == nil
      && request.temperature == 0
      && request.responseFormat == nil
      && request.logprobs == nil
      && request.thinking != true
      && request.controls.isEmpty
      && request.forcedReply == nil
      && request.forcedReplyTokens == nil
      && request.speculationRequest != .off
      && NativeDRYSettings(sampling) == nil
      && sampling.presencePenalty == nil
      && sampling.frequencyPenalty == nil
      && sampling.repetitionPenalty == nil
  }

  private let target: NativeDraftHeadTarget
  private let head: NativeDraftHead
  private let verification: NativeDraftHeadSpeculator.Verification
  private let cache: [KVCache]
  private let sampler: any LogitSampler
  private var processor: (any LogitProcessor)?
  private let onFallback: (@Sendable () -> Void)?

  private var h: MLXArray
  private var pendingToken: Int
  private var fellBackToPlain = false
  private var finished = false
  private var queue: [Int] = []
  private var queueIndex = 0
  private var telemetry = SpeculativeDecodingTelemetry()
  private var rounds = 0

  let maxTokens: Int?
  let promptPrefillTime: TimeInterval
  var tokenCount: Int { telemetry.emittedTokenCount }
  var speculativeDecodingTelemetry: SpeculativeDecodingTelemetry? { rounds > 0 ? telemetry : nil }

  static func prepare(
    target: NativeDraftHeadTarget,
    head: NativeDraftHead,
    verification: NativeDraftHeadSpeculator.Verification,
    input: LMInput,
    cache: [KVCache],
    parameters: GenerateParameters,
    components: GenerationComponents,
    onFallback: (@Sendable () -> Void)? = nil
  ) throws -> Self {
    guard parameters.temperature == 0, parameters.kvCache == nil, parameters.kvBits == nil,
      parameters.maxKVSize == nil, input.image == nil, input.video == nil, input.audio == nil,
      input.text.mask == nil, !cache.isEmpty,
      (verification == .exact || cache.allSatisfy({ $0.isTrimmable })) else {
      throw CoreFailure(code: "unavailable_capability",
        message: "Session draft-head serving requires greedy text decoding with full-precision trimmable caches.")
    }
    try components.validate(parameters: parameters)
    var processor = components.logitProcessor(parameters: parameters)
    processor?.prompt(input.text.tokens)
    let started = Date.timeIntervalSinceReferenceDate
    let promptTokens = input.text.tokens.asType(.int32).reshaped(1, -1)
    let allHidden = MLXRowExactQuantizedMatvec.$isPrefill.withValue(true) {
      target.hidden(promptTokens, cache: cache)
    }
    let lastH = allHidden[0..., (allHidden.dim(1) - 1)..., 0...]
    let firstLogits = target.logits(lastH)[0..., 0, 0...]
    let sampler = parameters.sampler()
    let firstArray = Self.sample(firstLogits, sampler: sampler, chain: &processor)
    eval(firstArray, lastH)
    let firstToken = firstArray.item(Int.self)
    var iterator = Self(
      target: target,
      head: head,
      verification: verification,
      cache: cache,
      sampler: sampler,
      processor: processor,
      onFallback: onFallback,
      h: lastH,
      pendingToken: firstToken,
      maxTokens: parameters.maxTokens,
      promptPrefillTime: Date.timeIntervalSinceReferenceDate - started
    )
    iterator.queue = [firstToken]
    iterator.telemetry = SpeculativeDecodingTelemetry(
      roundCount: 0,
      draftTokenCount: 0,
      acceptedDraftTokenCount: 0,
      targetModelCallCount: 1,
      draftModelCallCount: 0,
      targetVerifiedTokenCount: 1,
      emittedTokenCount: 0
    )
    return iterator
  }

  private init(
    target: NativeDraftHeadTarget,
    head: NativeDraftHead,
    verification: NativeDraftHeadSpeculator.Verification,
    cache: [KVCache],
    sampler: any LogitSampler,
    processor: (any LogitProcessor)?,
    onFallback: (@Sendable () -> Void)?,
    h: MLXArray,
    pendingToken: Int,
    maxTokens: Int?,
    promptPrefillTime: TimeInterval
  ) {
    self.target = target
    self.head = head
    self.verification = verification
    self.cache = cache
    self.sampler = sampler
    self.processor = processor
    self.onFallback = onFallback
    self.h = h
    self.pendingToken = pendingToken
    self.maxTokens = maxTokens
    self.promptPrefillTime = promptPrefillTime
  }

  private static func sample(_ logits: MLXArray, sampler: any LogitSampler, chain: inout (any LogitProcessor)?) -> MLXArray {
    let token = sampler.sample(logits: chain?.process(logits: logits) ?? logits)
    chain?.didSample(token: token)
    return token
  }

  mutating func next() -> Int? {
    guard !Task.isCancelled else { return nil }
    if let maxTokens, tokenCount >= maxTokens { return nil }
    if queueIndex >= queue.count {
      queue.removeAll(keepingCapacity: true)
      queueIndex = 0
      autoreleasepool { step() }
    }
    guard queueIndex < queue.count else { return nil }
    let token = queue[queueIndex]
    queueIndex += 1
    telemetry = SpeculativeDecodingTelemetry(
      roundCount: telemetry.roundCount,
      draftTokenCount: telemetry.draftTokenCount,
      acceptedDraftTokenCount: telemetry.acceptedDraftTokenCount,
      targetModelCallCount: telemetry.targetModelCallCount,
      draftModelCallCount: telemetry.draftModelCallCount,
      targetVerifiedTokenCount: telemetry.targetVerifiedTokenCount,
      emittedTokenCount: telemetry.emittedTokenCount + 1
    )
    return token
  }

  mutating func discardGeneratedToken() {
    telemetry = SpeculativeDecodingTelemetry(
      roundCount: telemetry.roundCount,
      draftTokenCount: telemetry.draftTokenCount,
      acceptedDraftTokenCount: telemetry.acceptedDraftTokenCount,
      targetModelCallCount: telemetry.targetModelCallCount,
      draftModelCallCount: telemetry.draftModelCallCount,
      targetVerifiedTokenCount: telemetry.targetVerifiedTokenCount,
      emittedTokenCount: Swift.max(0, telemetry.emittedTokenCount - 1)
    )
  }

  private mutating func stepPlain() {
    let nextH = target.hidden(MLXArray([Int32(pendingToken)]).reshaped(1, 1), cache: cache)
    let nextTokenArray = Self.sample(target.logits(nextH)[0..., 0, 0...], sampler: sampler, chain: &processor)
    eval(nextTokenArray, nextH)
    let nextToken = nextTokenArray.item(Int.self)
    pendingToken = nextToken
    h = nextH
    queue.append(nextToken)
    telemetry = SpeculativeDecodingTelemetry(
      roundCount: telemetry.roundCount,
      draftTokenCount: telemetry.draftTokenCount,
      acceptedDraftTokenCount: telemetry.acceptedDraftTokenCount,
      targetModelCallCount: telemetry.targetModelCallCount + 1,
      draftModelCallCount: telemetry.draftModelCallCount,
      targetVerifiedTokenCount: telemetry.targetVerifiedTokenCount + 1,
      emittedTokenCount: telemetry.emittedTokenCount
    )
  }

  private mutating func step() {
    guard !finished else { return }
    let remaining = maxTokens.map { $0 - tokenCount } ?? 2
    guard remaining > 0 else { finished = true; return }
    if fellBackToPlain || remaining == 1 || (verification == .batched && !cache.allSatisfy({ $0.isTrimmable(after: 2) })) {
      stepPlain()
      return
    }
    let proposedFeatures = NativeDraftHead.features([head.wi, head.wo], h: h.reshaped(1, -1),
      e: target.embed(MLXArray([Int32(pendingToken)])))
    let finiteCheck = all(isFinite(proposedFeatures))
    let draftArray = target.logits(proposedFeatures.asType(target.outputWeight.dtype)).argMax(axis: -1)
    eval(finiteCheck, draftArray)
    let drafted = draftArray.item(Int.self)
    guard finiteCheck.item(Bool.self), drafted >= 0, drafted < target.vocabularySize else {
      // Automatic fallback on corrupted/non-finite head output; detach and finish losslessly.
      fellBackToPlain = true
      onFallback?()
      stepPlain()
      return
    }
    rounds += 1
    switch verification {
    case .batched:
      let stepCache = NativeRowExactAttentionCache.wrapping(cache)
      let hidden = target.hidden(MLXArray([Int32(pendingToken), Int32(drafted)]).reshaped(1, 2), cache: stepCache)
      let logits = target.logits(hidden)
      var verifier = processor?.copy()
      let first = Self.sample(logits[0..., 0, 0...], sampler: sampler, chain: &verifier)
      let second = Self.sample(logits[0..., 1, 0...], sampler: sampler, chain: &verifier)
      eval(first, second, hidden)
      let verified0 = first.item(Int.self)
      let verified1 = second.item(Int.self)
      if verified0 == drafted {
        processor?.didSample(token: MLXArray([Int32(verified0)]))
        processor?.didSample(token: MLXArray([Int32(verified1)]))
        queue.append(drafted)
        queue.append(verified1)
        pendingToken = verified1
        h = hidden[0..., 1..<2, 0...]
        telemetry = SpeculativeDecodingTelemetry(
          roundCount: telemetry.roundCount + 1,
          draftTokenCount: telemetry.draftTokenCount + 1,
          acceptedDraftTokenCount: telemetry.acceptedDraftTokenCount + 1,
          targetModelCallCount: telemetry.targetModelCallCount + 1,
          draftModelCallCount: telemetry.draftModelCallCount + 1,
          targetVerifiedTokenCount: telemetry.targetVerifiedTokenCount + 2,
          emittedTokenCount: telemetry.emittedTokenCount
        )
      } else {
        for layer in cache { _ = layer.trim(1) }
        processor?.didSample(token: MLXArray([Int32(verified0)]))
        queue.append(verified0)
        pendingToken = verified0
        h = hidden[0..., 0..<1, 0...]
        telemetry = SpeculativeDecodingTelemetry(
          roundCount: telemetry.roundCount + 1,
          draftTokenCount: telemetry.draftTokenCount + 1,
          acceptedDraftTokenCount: telemetry.acceptedDraftTokenCount,
          targetModelCallCount: telemetry.targetModelCallCount + 1,
          draftModelCallCount: telemetry.draftModelCallCount + 1,
          targetVerifiedTokenCount: telemetry.targetVerifiedTokenCount + 1,
          emittedTokenCount: telemetry.emittedTokenCount
        )
      }
    case .exact:
      let afterPending = target.hidden(MLXArray([Int32(pendingToken)]).reshaped(1, 1), cache: cache)
      let ownArray = Self.sample(target.logits(afterPending)[0..., 0, 0...], sampler: sampler, chain: &processor)
      eval(ownArray, afterPending)
      let ownToken = ownArray.item(Int.self)
      if ownToken == drafted {
        queue.append(drafted)
        if remaining > 1 {
          let afterDraft = target.hidden(MLXArray([Int32(drafted)]).reshaped(1, 1), cache: cache)
          let nextArray = Self.sample(target.logits(afterDraft)[0..., 0, 0...], sampler: sampler, chain: &processor)
          eval(nextArray, afterDraft)
          let nextToken = nextArray.item(Int.self)
          queue.append(nextToken)
          pendingToken = nextToken
          h = afterDraft
          telemetry = SpeculativeDecodingTelemetry(
            roundCount: telemetry.roundCount + 1,
            draftTokenCount: telemetry.draftTokenCount + 1,
            acceptedDraftTokenCount: telemetry.acceptedDraftTokenCount + 1,
            targetModelCallCount: telemetry.targetModelCallCount + 2,
            draftModelCallCount: telemetry.draftModelCallCount + 1,
            targetVerifiedTokenCount: telemetry.targetVerifiedTokenCount + 2,
            emittedTokenCount: telemetry.emittedTokenCount
          )
        } else {
          pendingToken = drafted
          h = afterPending
          telemetry = SpeculativeDecodingTelemetry(
            roundCount: telemetry.roundCount + 1,
            draftTokenCount: telemetry.draftTokenCount + 1,
            acceptedDraftTokenCount: telemetry.acceptedDraftTokenCount + 1,
            targetModelCallCount: telemetry.targetModelCallCount + 1,
            draftModelCallCount: telemetry.draftModelCallCount + 1,
            targetVerifiedTokenCount: telemetry.targetVerifiedTokenCount + 1,
            emittedTokenCount: telemetry.emittedTokenCount
          )
        }
      } else {
        queue.append(ownToken)
        pendingToken = ownToken
        h = afterPending
        telemetry = SpeculativeDecodingTelemetry(
          roundCount: telemetry.roundCount + 1,
          draftTokenCount: telemetry.draftTokenCount + 1,
          acceptedDraftTokenCount: telemetry.acceptedDraftTokenCount,
          targetModelCallCount: telemetry.targetModelCallCount + 1,
          draftModelCallCount: telemetry.draftModelCallCount + 1,
          targetVerifiedTokenCount: telemetry.targetVerifiedTokenCount + 1,
          emittedTokenCount: telemetry.emittedTokenCount
        )
      }
    }
  }
}

/// Binding handed from `NativeMLXEngine` into `NativeAPIGeneration.generate(...)` for one turn.
struct NativeSessionDraftHeadBinding: @unchecked Sendable {
  let checkpointIdentity: String
  let hiddenSize: Int
  let vocabularySize: Int
  let head: NativeDraftHead
  let verification: NativeDraftHeadSpeculator.Verification
  let onVerification: @Sendable (SpeculativeDecodingTelemetry) -> Void
  let onFallback: @Sendable () -> Void
}
