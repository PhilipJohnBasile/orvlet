// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import MLXLMCommon

/// Greedy speculative decoding whose draft length adapts to the draft model's confidence
/// (specs/orvlet-engine-gguf-performance-and-adaptive-draft.md, section 2). Each round the draft
/// proposes at least `cutoff.minTokens` and at most `maximumDraftTokens` tokens and stops early when
/// its next token's probability falls below `cutoff.minContinueProbability`. The loaded model then
/// verifies the proposal in one forward and every emitted token is the loaded model's greedy token,
/// so the output equals greedy decoding without a draft.
struct NativeAdaptiveDraftIterator: TokenIteratorProtocol {
  private let mainModel: NativePromptBoundary
  private let draftModel: NativePromptBoundary
  private let mainCache: [KVCache]
  private let draftCache: [KVCache]
  private let sampler: any LogitSampler
  /// The request's logit processor chain. The eligible requests carry no penalties, DRY or controls,
  /// so in practice this is the power policy's decode pacing; each round works on copies of it, as the
  /// parallel candidate iterator does.
  private let processor: (any LogitProcessor)?
  private let maximumDraftTokens: Int
  private let cutoff: NativeDraftCutoff
  /// The loaded and draft models' next-token logits after the prompt; used by the first round only.
  private var mainNextLogits: MLXArray
  private var draftNextLogits: MLXArray
  /// The last emitted token, not yet fed to either model.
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

  /// nil when this request cannot use the adaptive path (the caller then uses the fixed-length
  /// iterator): the request is not greedy, a cache cannot be trimmed, or the two caches disagree.
  static func prepare(
    input: LMInput, mainModel: NativePromptBoundary, draftModel: NativePromptBoundary,
    mainCache: [KVCache], draftCache: [KVCache], parameters: GenerateParameters,
    maximumDraftTokens: Int, cutoff: NativeDraftCutoff, components: GenerationComponents
  ) throws -> Self? {
    guard maximumDraftTokens >= 1, parameters.temperature == 0,
      trimmable(mainCache), trimmable(draftCache), offset(mainCache) == offset(draftCache) else { return nil }
    try components.validate(parameters: parameters)
    var processor = components.logitProcessor(parameters: parameters)
    processor?.prompt(input.text.tokens)
    let startedAt = Date.timeIntervalSinceReferenceDate
    // Past this point the caches hold the prompt, so a surprise is an error rather than a fallback.
    let unexpected = CoreFailure(code: "provider_failure", message: "The adaptive draft path could not prepare this prompt.")
    guard case .logits(let mainOutput) = try mainModel.prepare(input, cache: mainCache, state: nil, prefill: parameters.prefill),
      case .logits(let draftOutput) = try draftModel.prepare(input, cache: draftCache, state: nil, prefill: parameters.prefill)
    else { throw unexpected }
    guard mainOutput.state == nil, draftOutput.state == nil,
      mainOutput.logits.ndim == 3, mainOutput.logits.dim(0) == 1, mainOutput.logits.dim(1) > 0,
      draftOutput.logits.ndim == 3, draftOutput.logits.dim(0) == 1, draftOutput.logits.dim(1) > 0,
      trimmable(mainCache), trimmable(draftCache), offset(mainCache) == offset(draftCache) else { throw unexpected }
    let mainNextLogits = mainOutput.logits[0..., -1, 0...]
    let draftNextLogits = draftOutput.logits[0..., -1, 0...]
    eval(mainNextLogits, draftNextLogits, mainCache.flatMap { $0.state }, draftCache.flatMap { $0.state })
    return Self(mainModel: mainModel, draftModel: draftModel, mainCache: mainCache, draftCache: draftCache,
      sampler: parameters.sampler(), processor: processor,
      maximumDraftTokens: Swift.min(maximumDraftTokens, NativeDraftModel.tokenRange.upperBound),
      cutoff: cutoff, mainNextLogits: mainNextLogits, draftNextLogits: draftNextLogits,
      maxTokens: parameters.maxTokens, promptPrefillTime: Date.timeIntervalSinceReferenceDate - startedAt)
  }

  private init(mainModel: NativePromptBoundary, draftModel: NativePromptBoundary, mainCache: [KVCache],
    draftCache: [KVCache], sampler: any LogitSampler, processor: (any LogitProcessor)?, maximumDraftTokens: Int,
    cutoff: NativeDraftCutoff,
    mainNextLogits: MLXArray, draftNextLogits: MLXArray, maxTokens: Int?, promptPrefillTime: TimeInterval) {
    self.mainModel = mainModel; self.draftModel = draftModel
    self.mainCache = mainCache; self.draftCache = draftCache
    self.sampler = sampler; self.processor = processor
    self.maximumDraftTokens = maximumDraftTokens; self.cutoff = cutoff
    self.mainNextLogits = mainNextLogits; self.draftNextLogits = draftNextLogits
    self.maxTokens = maxTokens; self.promptPrefillTime = promptPrefillTime
  }

  private static func trimmable(_ cache: [KVCache]) -> Bool {
    !cache.isEmpty && cache.allSatisfy { $0.isTrimmable }
  }

  private static func offset(_ cache: [KVCache]) -> Int? {
    guard let offset = cache.first?.offset, cache.allSatisfy({ $0.offset == offset }) else { return nil }
    return offset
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
    telemetry = Self.counted(telemetry, emitted: 1)
    return token
  }

  mutating func discardGeneratedToken() {
    telemetry = Self.counted(telemetry, emitted: -1)
  }

  private func greedy(_ logits: MLXArray, processor: inout (any LogitProcessor)?) -> Int {
    let processed = processor?.process(logits: logits) ?? logits
    let token = sampler.sample(logits: processed).asArray(Int.self)[0]
    processor?.didSample(token: MLXArray([Int32(token)]))
    return token
  }

  /// The draft's greedy token and its probability under the draft's (processed) distribution.
  private func proposal(_ logits: MLXArray, processor: inout (any LogitProcessor)?) -> (token: Int, probability: Double) {
    let processed = processor?.process(logits: logits) ?? logits
    let token = sampler.sample(logits: processed).asArray(Int.self)[0]
    processor?.didSample(token: MLXArray([Int32(token)]))
    let probabilities = softmax(processed.asType(.float32), axis: -1)
    let probability = probabilities[0..., token].asArray(Float.self).first ?? 0
    return (token, Double(probability))
  }

  /// The loaded model's greedy token after `position` draft tokens of this round: from the
  /// verification forward's rows (which start with the queued token when there is one), or from the
  /// logits after the prompt for the first position of the first round.
  private func targetToken(after position: Int, logits: MLXArray?, queued: Bool,
    processor: inout (any LogitProcessor)?) -> Int {
    if let logits {
      let row = queued ? position : position - 1
      if row >= 0 { return greedy(logits[0..., row, 0...], processor: &processor) }
    }
    return greedy(mainNextLogits, processor: &processor)
  }

  private func feed(_ model: NativePromptBoundary, _ tokens: [Int], cache: [KVCache]) -> MLXArray {
    let input = LMInput.Text(tokens: MLXArray(tokens.map { Int32($0) }, [1, tokens.count]))
    return model(input, cache: cache, state: nil).logits
  }

  private mutating func speculateRound() {
    let remaining = maxTokens.map { $0 - tokenCount } ?? maximumDraftTokens + 1
    guard remaining > 0 else { return }
    // One token of every round comes from the loaded model, so a draft never exceeds remaining - 1.
    let maximum = Swift.min(maximumDraftTokens, remaining - 1)
    let queued = pendingToken
    pendingToken = nil
    var draftCalls = 0
    var logits = draftNextLogits
    if let queued {
      logits = feed(draftModel, [queued], cache: draftCache)[0..., -1, 0...]
      eval(logits, draftCache.flatMap { $0.state })
      draftCalls += 1
    }

    // Draft until the maximum, or until a token after the minimum is too uncertain.
    var draftProcessor = processor?.copy()
    var drafted: [Int] = []
    var fed = 0
    while drafted.count < maximum, !Task.isCancelled {
      let (token, probability) = proposal(logits, processor: &draftProcessor)
      guard cutoff.continues(proposed: drafted.count, probability: probability) else { break }
      drafted.append(token)
      guard drafted.count < maximum else { break }
      logits = feed(draftModel, [token], cache: draftCache)[0..., -1, 0...]
      eval(logits, draftCache.flatMap { $0.state })
      fed += 1
      draftCalls += 1
    }

    // Verify: the queued token and the draft in one forward of the loaded model.
    let verified = (queued.map { [$0] } ?? []) + drafted
    var targetLogits: MLXArray?
    if !verified.isEmpty {
      let output = feed(mainModel, verified, cache: mainCache)
      eval(output, mainCache.flatMap { $0.state })
      targetLogits = output
    }
    var targetProcessor = processor?.copy()
    var accepted = 0
    var correction = targetToken(after: 0, logits: targetLogits, queued: queued != nil, processor: &targetProcessor)
    while accepted < drafted.count, drafted[accepted] == correction {
      accepted += 1
      correction = targetToken(after: accepted, logits: targetLogits, queued: queued != nil, processor: &targetProcessor)
    }

    pendingTokens = Array(drafted.prefix(accepted))
    pendingTokens.append(correction)
    pendingToken = correction

    // Keep only the accepted prefix in both caches.
    let mainTail = drafted.count - accepted
    if mainTail > 0 { for cache in mainCache { _ = cache.trim(mainTail) } }
    let draftTail = fed - accepted
    if draftTail > 0 { for cache in draftCache { _ = cache.trim(draftTail) } }
    if accepted > fed {
      // The whole draft was accepted and its last token was never fed to the draft.
      draftNextLogits = feed(draftModel, [drafted[accepted - 1]], cache: draftCache)[0..., -1, 0...]
      draftCalls += 1
    }
    eval(mainCache.flatMap { $0.state } + draftCache.flatMap { $0.state })

    telemetry = SpeculativeDecodingTelemetry(roundCount: telemetry.roundCount + 1,
      draftTokenCount: telemetry.draftTokenCount + drafted.count,
      acceptedDraftTokenCount: telemetry.acceptedDraftTokenCount + accepted,
      targetModelCallCount: telemetry.targetModelCallCount + (verified.isEmpty ? 0 : 1),
      draftModelCallCount: telemetry.draftModelCallCount + draftCalls,
      targetVerifiedTokenCount: telemetry.targetVerifiedTokenCount + verified.count,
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
