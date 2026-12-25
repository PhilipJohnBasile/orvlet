// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import MLXLLM
import MLXLMCommon
import MLXNN

/// A tool-capable or ordinary text API turn whose same-target MTP candidates are verified by the
/// loaded model (specs/orvlet-engine-mtp-speculation.md). Unsupported request shapes use ordinary
/// generation in the engine caller; every token emitted here passed the pinned target verifier.
enum NativeMTPGeneration {
  typealias Snapshot = @Sendable (String) async -> Void
  typealias GenerationOperation = (_ onSnapshot: @escaping Snapshot) async throws -> LocalChatCompletion

  static func accepts(_ request: LocalInferenceRequest, mtp: NativeMTPModel,
    allowLogprobs: Bool = false, ignoreSpeedGate: Bool = false) -> Bool {
    // Row 1723 measured gate and >8K fallback serve only when static routing owns the turn; when
    // Row 2766's per-context bandit or an explicit fixed-strategy A/B arm is active, `available`
    // encodes the >8K plain-first prior and learns per `(promptClass, lengthBucket)`.
    accepts(request, requiresGreedySampling: mtp.requiresGreedySampling, acceptsImages: mtp.acceptsImages,
      allowLogprobs: allowLogprobs)
      && (ignoreSpeedGate || (!prefersPlainDecoding(request)
        && NativeDraftSpeedGateRegistry.shared.allowsDrafting(
          modelIdentity: mtp.selectionIdentity, source: mtp.speedGateSource)))
  }

  /// Row 1723: MTP primes its head with one unchunked target forward over the whole prompt, which
  /// prefills ~20% slower than the chunked plain path on M1-M4, while decode gains shrink with
  /// context. On M1-M4 the default plain fallback ceiling is `8192` estimated prompt tokens; on
  /// Apple M5/M6 (`profile.generation >= 5`), GPU neural accelerators keep MTP prefill + decode
  /// net-positive past 16K so the default ceiling is `32768`. `ORVLET_MTP_MAX_PROMPT_TOKENS`
  /// overrides on every Mac (`0` disables the fallback).
  static let plainFallbackPromptTokens = 8192
  static let m5PlusPlainFallbackPromptTokens = 32768

  static func effectivePlainFallbackPromptTokens(profile: ChipProfile = .current) -> Int {
    profile.generation >= 5 ? m5PlusPlainFallbackPromptTokens : plainFallbackPromptTokens
  }

  static func estimatedPromptTokens(_ request: LocalInferenceRequest) -> Int {
    let bytes = request.fimPrompt.map { ($0.header?.byteCount ?? 0) + $0.prefix.utf8.count + $0.suffix.utf8.count }
      ?? request.rawPrompt?.utf8.count
      ?? request.messages.reduce(0) { $0 + $1.content.utf8.count }
    return bytes / 4
  }

  static func prefersPlainDecoding(_ request: LocalInferenceRequest,
    environment: [String: String] = ProcessInfo.processInfo.environment,
    profile: ChipProfile = .current) -> Bool {
    let limit = environment["ORVLET_MTP_MAX_PROMPT_TOKENS"].flatMap(Int.init)
      ?? effectivePlainFallbackPromptTokens(profile: profile)
    return limit > 0 && estimatedPromptTokens(request) > limit
  }

  /// `acceptsImages` is true only for a registered Gemma 4 assistant pair
  /// (specs/orvlet-engine-gemma4-mtp-v153-row-1274.md): the target prefills the prepared images and
  /// the assistant drafts from the target's state. Video and audio never take the MTP path.
  static func accepts(_ request: LocalInferenceRequest, requiresGreedySampling: Bool, acceptsImages: Bool = false,
    allowLogprobs: Bool = false) -> Bool {
    // Row 2144: a response format is admitted because the chain applies the request's token mask
    // to every verify row before acceptance; the mask itself is built (and fails closed) in run().
    // Wisp-2 FIM raw completions (`/v1/completions`, specs/orvlet-engine-wisp2-mtp.md) run through
    // the non-tool raw-text path when they are not literal qualification probes.
    (NativeSpeculativeGeneration.accepts(request, allowResponseFormat: true, allowLogprobs: allowLogprobs)
      || NativeSpeculativeGeneration.acceptsPlainText(request, allowResponseFormat: true,
        allowLogprobs: allowLogprobs, allowRawPrompt: request.qualificationInputTokenIDs == nil))
      && !hasStatefulLogitProcessor(request)
      && (!requiresGreedySampling || request.temperature == 0)
      && (acceptsImages || !EngineImageInput.hasImages(request))
      && !EngineImageInput.hasVideo(request)
      && !EngineImageInput.hasAudio(request)
  }

  /// Row 1724: a sampling processor that masks from generated history is not applied to the head's
  /// proposals, so such a request keeps the ordinary target path instead of drafting against a
  /// processor the drafter never saw.
  static func hasStatefulLogitProcessor(_ request: LocalInferenceRequest) -> Bool {
    let sampling = request.sampling
    return request.effectiveStrictThinking
      || [sampling.repetitionPenalty, sampling.presencePenalty, sampling.frequencyPenalty]
      .contains { ($0 ?? 0) != 0 }
  }

  /// Measures one completed generation with a monotonic clock. The caller supplies the real
  /// Engine generation operation, so baseline and MTP runs can use the same request boundary.
  static func measure(_ operation: GenerationOperation) async throws -> NativeMTPMeasuredCompletion {
    let timing = NativeMTPGenerationTiming()
    let completion = try await operation { text in timing.record(text) }
    let elapsed = timing.elapsedMilliseconds
    let decodeSeconds = timing.decodeSeconds ?? elapsed / 1_000
    return NativeMTPMeasuredCompletion(completion: completion,
      measurement: NativeGenerationMeasurement(outputTokens: completion.outputTokens,
        durationMilliseconds: elapsed,
        tokensPerSecond: decodeSeconds > 0 ? Double(max(0, completion.outputTokens - 1)) / decodeSeconds : 0))
  }

  static func generate(main: ModelContainer, targetIdentity: String, mtp: NativeMTPModel,
    request: LocalInferenceRequest, contextLimit: Int,
    vocabulary: StructuredOutputVocabulary? = nil,
    depth: Int? = nil,
    adaptsDepth: Bool = true,
    treeSelection: NativeStrategyRouting.TreeSelection = .automatic,
    reuse: NativePromptReuse? = nil, reuseKey: String = "", recurrentReuse: Bool = false,
    fimPrefixCache: NativeHybridFIMPrefixCache? = nil,
    wisp21PrefixCache: NativeWisp21PrefixCache? = nil,
    onSnapshot: @escaping @Sendable (String) async -> Void) async throws -> LocalChatCompletion {
    try await main.perform { context in
      try await generate(context: context, targetIdentity: targetIdentity, mtp: mtp,
        request: request, contextLimit: contextLimit, vocabulary: vocabulary, depth: depth,
        adaptsDepth: adaptsDepth, treeSelection: treeSelection, reuse: reuse, reuseKey: reuseKey,
        recurrentReuse: recurrentReuse, fimPrefixCache: fimPrefixCache,
        wisp21PrefixCache: wisp21PrefixCache, onSnapshot: onSnapshot)
    }
  }

  /// One MTP generation inside a context the caller owns. The shared decode driver passes its
  /// batched model view here so several streams' verify blocks can be joined in one forward
  /// (rows 2020, 2126, 2133, 2298).
  static func generate(context: ModelContext, targetIdentity: String, mtp: NativeMTPModel,
    request: LocalInferenceRequest, contextLimit: Int,
    vocabulary: StructuredOutputVocabulary? = nil,
    depth: Int? = nil,
    adaptsDepth: Bool = true,
    treeSelection: NativeStrategyRouting.TreeSelection = .automatic,
    reuse: NativePromptReuse? = nil, reuseKey: String = "", recurrentReuse: Bool = false,
    fimPrefixCache: NativeHybridFIMPrefixCache? = nil,
    wisp21PrefixCache: NativeWisp21PrefixCache? = nil,
    onSnapshot: @escaping @Sendable (String) async -> Void) async throws -> LocalChatCompletion {
    guard !EngineImageInput.hasAudio(request) else {
      throw CoreFailure(code: "unavailable_capability", message: "The native MTP path does not support audio input.")
    }
    guard mtp.selectionIdentity == targetIdentity else {
      throw CoreFailure(code: "provider_changed", message: "The loaded MTP head is no longer bound to its target model.")
    }
    let selectedDepth = depth ?? mtp.depth
    guard mtp.supportedDepths.contains(selectedDepth) else {
      throw CoreFailure(code: "unavailable_capability", message: "The loaded MTP runtime does not support the requested depth.")
    }
    let requestedBlockSize = try NativeMTPModel.blockSize(depth: selectedDepth,
      maximumBlockSize: mtp.maximumBlockSize)
    let owned = NativeUncheckedBox(value: context)
    if context.model is MLXDecodeBatchModel {
      // Rows 2020/2126/2133/2298: several streams run their own generation loops; only the
      // drafter's module calls serialize, not the whole generation.
      let boxed = try await mtp.container.perform { NativeMTPDrafterBox(model: $0.model) }
      let drafter = NativeMTPDrafterSerialization.wrap(boxed.model, lock: mtp.draftLock)
      return try await run(context: owned.value, drafter: drafter, mtp: mtp,
        requestedBlockSize: requestedBlockSize, selectedDepth: selectedDepth, adaptsDepth: adaptsDepth,
        treeSelection: treeSelection, request: request, contextLimit: contextLimit, vocabulary: vocabulary,
        reuse: reuse, reuseKey: reuseKey, recurrentReuse: recurrentReuse, fimPrefixCache: fimPrefixCache,
        wisp21PrefixCache: wisp21PrefixCache, onSnapshot: onSnapshot)
    }
    return try await mtp.container.perform { mtpContext in
      try await run(context: owned.value, drafter: mtpContext.model, mtp: mtp,
        requestedBlockSize: requestedBlockSize, selectedDepth: selectedDepth, adaptsDepth: adaptsDepth,
        treeSelection: treeSelection, request: request, contextLimit: contextLimit, vocabulary: vocabulary,
        reuse: reuse, reuseKey: reuseKey, recurrentReuse: recurrentReuse, fimPrefixCache: fimPrefixCache,
        wisp21PrefixCache: wisp21PrefixCache, onSnapshot: onSnapshot)
    }
  }

  /// The chain's generation components: the sampling pipeline (penalties, DRY, power pacing) plus,
  /// for a response format, the request's token mask appended last — the same order the plain
  /// path builds — so the pinned iterator masks every verify row before acceptance (row 2144).
  static func components(parameters: GenerateParameters, promptTokens: [Int],
    mask: (any LogitProcessor & Sendable)?,
    toolConstraint: (any LogitProcessor & Sendable)? = nil) -> GenerationComponents {
    var components = NativeSamplingPipeline(parameters: parameters, promptTokens: promptTokens).components
    if let mask { components = components.appendingLogitProcessor { mask } }
    if let toolConstraint { components = components.appendingLogitProcessor { toolConstraint } }
    return components
  }

  private static func run(context: ModelContext, drafter: any MTPDrafterModel, mtp: NativeMTPModel,
    requestedBlockSize: Int, selectedDepth: Int, adaptsDepth: Bool,
    treeSelection: NativeStrategyRouting.TreeSelection, request: LocalInferenceRequest, contextLimit: Int,
    vocabulary: StructuredOutputVocabulary?,
    reuse: NativePromptReuse? = nil, reuseKey: String = "", recurrentReuse: Bool = false,
    fimPrefixCache: NativeHybridFIMPrefixCache? = nil,
    wisp21PrefixCache: NativeWisp21PrefixCache? = nil,
    onSnapshot: @escaping @Sendable (String) async -> Void) async throws -> LocalChatCompletion {
    let gateStart = ContinuousClock.now
    let input: LMInput
    let tools: [[String: any Sendable]]
    if let fim = request.fimPrompt {
      // Structured Fill-in-the-Middle (`/v1/fim/completions`, `specs/orvlet-engine-wisp21-eagle3.md`):
      // neutralize untrusted prefix/suffix, encode with `addSpecialTokens: false`, reject forged
      // control tokens, and assemble exact SPM or PSM token IDs.
      let dialect: NativeFIMTokenizerDialect = mtp.isWisp21
        ? .qwen25Coder
        : NativeFIMTokenizerDialect.infer(
          vocabSize: (context.model as? NativeWisp21Qwen2TargetModel)?.vocabularySize,
          modelID: context.configuration.name)
      let ids = try NativeWisp21FIMHelpers.assemblePromptTokenIDs(
        prefix: fim.prefix,
        header: fim.header,
        suffix: fim.suffix,
        format: fim.format,
        dialect: dialect,
        maxPromptTokens: fim.maxPromptTokens
      ) { text in
        context.tokenizer.encode(text: text, addSpecialTokens: false)
      }
      guard !ids.isEmpty else { throw CoreFailure(code: "invalid_input", message: "The FIM prompt has no tokens.") }
      tools = []
      input = LMInput(tokens: MLXArray(ids.map { Int32($0) }))
    } else if let raw = request.rawPrompt {
      // Raw completion (`/v1/completions`): tokenize directly without applying a chat template,
      // matching `NativeAPIGeneration` so FIM special tokens map to their dedicated token IDs.
      let ids = context.tokenizer.encode(text: raw, addSpecialTokens: true)
      guard !ids.isEmpty else { throw CoreFailure(code: "invalid_input", message: "The prompt has no tokens.") }
      tools = []
      input = LMInput(tokens: MLXArray(ids.map { Int32($0) }))
    } else {
      (input, tools) = try await NativeChatInput.prepare(context: context, request: request)
    }
    let promptTokens = input.text.tokens.asArray(Int.self)
    let maximumTokens = try LocalAPIRequest.outputTokens(requested: request.maxTokens,
      promptTokens: promptTokens.count, contextTokens: contextLimit)
    let sampling = request.sampling
    let parameters = GenerateParameters(
      maxTokens: maximumTokens, temperature: Float(request.temperature ?? 0.7),
      topP: Float(sampling.topP ?? 1), topK: sampling.topK ?? 0, minP: Float(sampling.minP ?? 0),
      repetitionPenalty: sampling.repetitionPenalty.map { Float($0) },
      presencePenalty: sampling.presencePenalty.map { Float($0) },
      frequencyPenalty: sampling.frequencyPenalty.map { Float($0) },
      prefill: NativePromptBoundary.prefill, seed: sampling.seed)
    // A seeded request verifies with single-token target forwards so its output reproduces plain
    // decoding of the same seed (row 504, specs/orvlet-engine-mtp-speculation.md); the marker keeps
    // the engine from building against a checkout without that patch.
    precondition(MTPSpeculativeTokenIterator.orvletSeededSequentialVerifyRevision == 1)
    precondition(MTPSpeculativeTokenIterator.orvletMTPAsyncEvalRevision == 1)
    precondition(OrvletTokenPositions.revision == 1)
    // Row 2311: the prompt forwards run on plain decoding's schedule; an unpatched checkout would
    // silently go back to one unchunked forward.
    precondition(MTPSpeculativeTokenIterator.orvletMTPPlainSchedulePrefillRevision == 1)
    let emittedReceipt = NativeEmittedTokenReceipt.make(route: .mtp,
      eligible: !request.needsToolProtocol && request.thinking != true)
    func makeStream<T: TokenIteratorProtocol>(_ iterator: consuming T) -> (events: AsyncStream<Generation>, producer: Task<Void, Never>) {
      if request.needsToolProtocol {
        return NativeGuardedToolStreamTask.make(promptTokenCount: promptTokens.count,
          modelConfiguration: context.configuration, tokenizer: context.tokenizer, iterator: iterator, tools: tools)
      }
      return NativeSpeculativeRawTextTask.make(promptTokenCount: promptTokens.count, context: context, iterator: iterator, qualificationIDs: emittedReceipt?.tokens)
    }
    // Prompt copy (specs/orvlet-engine-qwen38-speed-round2.md §3) or S-1 Suffix PLD for Wisp-2.1
    // (`specs/orvlet-engine-wisp21-eagle3.md` §4): zero-model-cost candidates verified by the target
    // and synchronized into `mtp_kv` via PM-8 trim-and-replay. `ORVLET_MTP_PROMPT_COPY=0` disables.
    var candidateSources: [any NativeSpeculativeCandidateSource] = []
    if ProcessInfo.processInfo.environment["ORVLET_MTP_PROMPT_COPY"] != "0" {
      if let wisp21 = mtp.wisp21Contract {
        candidateSources.append(
          NativeWisp21SuffixPLDDrafter(
            promptTokens: promptTokens,
            maxDraft: min(selectedDepth, wisp21.pldMaxDraft),
            hvdGating: wisp21.hvdGating
          ))
      } else {
        candidateSources.append(
          NativePromptLookupCandidateSource(
            promptTokens: promptTokens,
            maximumProposalTokens: selectedDepth
          ))
      }
    }
    if let blocks = request.lookasideCandidates, !blocks.isEmpty,
      await NativeLookasidePreparationAuthority.shared.consume(request.lookasidePreparationLease,
        target: mtp.selectionIdentity, request: request.lookasideRequestBinding, promptTokens: promptTokens) {
      candidateSources.append(NativeLookasideCandidateSource(
        snippets: blocks.map { $0.map { Int($0) } }, promptTokens: promptTokens))
    }
    let sourceMux = candidateSources.isEmpty ? nil : NativeOrderedCandidateSources(candidateSources)
    let stream: (events: AsyncStream<Generation>, producer: Task<Void, Never>)
    // A calibrated EAGLE-3 pair verifies a dynamic draft tree for greedy unseeded requests
    // (specs/orvlet-engine-dynamic-draft-trees.md); anything the tree refuses keeps the chain.
    let tree = draftTree(context: context, drafter: drafter, mtp: mtp, request: request, input: input,
      promptTokenCount: promptTokens.count, parameters: parameters, maximumTokens: maximumTokens,
      treeSelection: treeSelection)
    // Row 2144: masks before speculative acceptance — the response-format token mask, built the
    // same way the plain path builds it (a missing vocabulary fails closed with the same error).
    // The tree never runs a response format (its admission keeps `allowResponseFormat` false).
    let mask = try NativeAPIGeneration.tokenProcessor(context: context, request: request, vocabulary: vocabulary,
      promptTokens: promptTokens)
    let toolConstraint = ToolCallConstraint.makeReporting(context: context, request: request,
      vocabulary: vocabulary, promptTokens: promptTokens, control: EngineReasoningControl.current).processor
    let usedTree = tree != nil
    // Row 2978 & Wave 4B-1: what a completed chain turn stages for the next turn (either legacy
    // recurrent checkpoints or universal leaf checkpoints for mixed indexed+Mamba models like Glm5Next).
    enum MTPCheckpointRecorder {
      case recurrent(NativeRecurrentCheckpointRecorder)
      case universal(NativeUniversalCheckpointRecorder)
    }
    var reuseStage: (boundary: NativePromptBoundary, recorder: MTPCheckpointRecorder,
      cache: [KVCache], admission: NativePromptReuse.Admission)?
    var fimReuseStage: (boundary: NativeHybridFIMPrefillBoundary, cache: [KVCache],
      admission: NativeHybridFIMPrefixCache.Admission)?
    var wisp21ReuseStage: (boundary: NativeWisp21PrefixBoundary, cache: [KVCache],
      admission: NativeWisp21PrefixCache.Admission)?
    var privateDraft: NativeWisp21DraftPrefill?
    let reuseKey = reuseKey + (request.fimPrompt?.cacheKeySuffix ?? "")
    var reusedTokenCount = 0
    // Row 2436: the chain's chosen verification width per round, reported in the completion.
    let widthSink = NativeDraftWidthSink()
    if let tree {
      stream = makeStream(tree)
    } else {
      // Qwen MTP requires target hidden state for every prompt position so it can prime its private
      // cache. The prompt boundary now runs the target forwards for the iterator: it forwards the
      // prompt (or only the appended suffix of a kept prompt) on the fixed schedule with hidden
      // emission on, assembles the whole prompt's hidden rows for the prime, and records the
      // recurrent checkpoints that let the completed turn keep its prompt (row 2978).
      // Row 2310: the round depth that maximises expected accepted tokens per millisecond,
      // measured from this request's own rounds. The configured depth stays the ceiling; every
      // round still verifies as one batch, so nothing about acceptance or ordering changes.
      // `ORVLET_MTP_FIXED_DEPTH=1` (measurement only) keeps the configured depth on every round.
      let fixedDepth = ProcessInfo.processInfo.environment["ORVLET_MTP_FIXED_DEPTH"] == "1"
      // A shared verify round needs one verified-token count for every row. When this request runs
      // through the batched model view (rows 2020/2126/2133/2298), keep the configured depth on
      // every round instead of adapting it per stream, so concurrent streams verify together.
      let sharesVerifyRounds = context.model is MLXDecodeBatchModel
      let depthPolicy: MTPRoundDepthPolicy? = {
        // Wisp-2 0.8B keeps its configured/recommended depth (3) instead of throttling with the
        // uncalibrated 27B 7.5 ms/row heuristic (`specs/orvlet-engine-wisp2-mtp.md`).
        guard adaptsDepth && !fixedDepth && !sharesVerifyRounds && !mtp.isWisp2 else { return nil }
        if let costs = mtp.draftTreeCosts {
          let verify1 = costs.verify(1, context: promptTokens.count)
          let verify4 = costs.verify(4, context: promptTokens.count)
          let rowCost = max(0.2, (verify4 - verify1) / 3.0)
          let draftCost = max(0.1, costs.draft(1, context: promptTokens.count))
          let base = max(0.5, verify1 - rowCost)
          return MTPRoundDepthPolicy(
            maxDepth: selectedDepth, minDepth: 0,
            rowCostMilliseconds: rowCost, draftCostMilliseconds: draftCost,
            baseMilliseconds: base, warmupRounds: 4, explorationInterval: 32)
        }
        return MTPRoundDepthPolicy(
          maxDepth: selectedDepth, minDepth: 0,
          // Measured marginal verify row on a 27B target on this class of Mac: 4.7 ms at 1K,
          // 7.1 ms at 1K with four rows, 7.3 ms at 16K (round 2 profile). The round-1 default of
          // 5.5 under-priced the row and let the policy take depth-2 rounds that measured slower
          // than depth 1 at 4K (39.2 vs 41.3 tok/s); 7.5 keeps uncalibrated 27B MTP on the winner.
          rowCostMilliseconds: 7.5, draftCostMilliseconds: 1.5,
          warmupRounds: 4, explorationInterval: 32)
      }()
      let partition = request.cachePartition
      let schedule = NativePromptSchedule.forModel(context.model, tokens: promptTokens.count)
      let preparesBoundary = schedule != nil && !sharesVerifyRounds
        && NativePromptSchedule.preparesItself(context.model)
      let isRawOrFIM = request.rawPrompt != nil || request.fimPrompt != nil
      let wisp21PrefixEligible = mtp.isWisp21 && isRawOrFIM && wisp21PrefixCache != nil
        && !sharesVerifyRounds && !request.oneShot
        && input.text.mask == nil && input.image == nil && input.video == nil && input.audio == nil
      let fimEligible = isRawOrFIM && fimPrefixCache != nil && recurrentReuse && !wisp21PrefixEligible
        && !sharesVerifyRounds && !request.oneShot
        && input.text.mask == nil && input.image == nil && input.video == nil && input.audio == nil
        && preparesBoundary

      let mainCache: [KVCache]
      let prefillSchedule: NativePromptSchedule?
      let activeBoundary: (any LanguageModel)?

      if wisp21PrefixEligible, let wisp21PrefixCache {
        // Pure-FA arbitrary-offset token-LCP prefix cache (`specs/orvlet-engine-wisp21-eagle3.md` §5),
        // isolated from chat `NativePromptReuse` and hybrid `NativeHybridFIMPrefixCache`.
        let wisp21Admission = wisp21PrefixCache.begin()
        let taken = wisp21PrefixCache.take(
          admission: wisp21Admission,
          key: reuseKey,
          promptTokens: promptTokens,
          requireTaps: drafter.requiresPromptPrefill
        )
        if drafter is NativeWisp21Eagle3DraftModel {
          privateDraft = NativeWisp21DraftPrefill(retained: taken?.draftCache)
        }
        mainCache = try taken?.cache ?? context.model.newCache(parameters: parameters)
        reusedTokenCount = taken?.reusedTokens ?? 0
        prefillSchedule = nil
        let wisp21Boundary = NativeWisp21PrefixBoundary(
          context.model,
          promptTokens: promptTokens,
          reusedPositions: reusedTokenCount,
          retainedTaps: taken?.retainedTaps,
          emitTaps: true
        )
        wisp21ReuseStage = (wisp21Boundary, mainCache, wisp21Admission)
        activeBoundary = wisp21Boundary
      } else if fimEligible, let fimPrefixCache {
        // Multi-anchor hybrid FIM prefix cache (`specs/orvlet-engine-wisp2-mtp.md`), isolated from
        // chat `NativePromptReuse` so keystroke completions never evict conversation caches.
        let fimAdmission = fimPrefixCache.begin()
        let taken = fimPrefixCache.take(
          admission: fimAdmission,
          key: reuseKey,
          promptTokens: promptTokens,
          requireHidden: drafter.requiresPromptPrefill
        )
        let candidateCache = try taken?.cache ?? context.model.newCache(parameters: parameters)
        if let layers = taken?.recurrentLayers ?? NativeRecurrentCheckpoints.recurrentLayers(candidateCache) {
          mainCache = candidateCache
          reusedTokenCount = taken?.reusedTokens ?? 0
          prefillSchedule = nil
          let pinned = NativeHybridFIMPrefixCache.detectPinnedBoundary(
            promptTokens: promptTokens, tokenizer: context.tokenizer)
          let fimBoundary = NativeHybridFIMPrefillBoundary(
            context.model,
            promptTokens: promptTokens,
            recurrentLayers: layers,
            reusedPositions: reusedTokenCount,
            anchorStride: fimPrefixCache.anchorStride,
            maxAnchors: fimPrefixCache.maxAnchors,
            pinnedPosition: pinned,
            inheritedAnchors: taken?.inheritedAnchors ?? [],
            emitHidden: true,
            keepEmitting: true,
            requiresSharedKV: drafter.requiresSharedTargetKV,
            retainedHidden: taken?.retainedHidden
          )
          fimReuseStage = (fimBoundary, mainCache, fimAdmission)
          activeBoundary = fimBoundary
        } else {
          fimPrefixCache.discardRunning()
          mainCache = candidateCache
          prefillSchedule = NativePromptSchedule.prefill(schedule, model: context.model,
            tokens: promptTokens.count, parameters: parameters.prefill, reused: false)
          activeBoundary = prefillSchedule != nil
            ? NativePromptBoundary(context.model, enabled: true, schedule: prefillSchedule,
              emitHidden: true, keepEmitting: true, requiresSharedKV: drafter.requiresSharedTargetKV)
            : nil
        }
      } else {
        // Rows 2219 / 2978 & Wave 4B-1: take a kept prompt under the plain route's key, so plain
        // and MTP turns of one conversation share it, and resolve it through `NativeMTPPromptReusePlan`.
        // Supports BOTH legacy recurrent hybrids (`Qwen35`/`LFM2`/`Qwen4Exp`/`NemotronH`) AND
        // universal checkpointed mixed targets (`Glm5Next` `NativeGlm5NextIndexedCache` + `MambaCache`).
        let supportsUniversalReuse: Bool = {
          guard reuse != nil, !recurrentReuse, request.rawPrompt == nil, preparesBoundary else { return false }
          guard let probe = try? context.model.newCache(parameters: parameters) else { return false }
          return Self.supportsUniversalPromptReuse(cache: probe)
        }()
        let admission = reuse != nil && (recurrentReuse || supportsUniversalReuse)
          && request.rawPrompt == nil && preparesBoundary
          ? reuse?.begin(partition: partition) : nil
        let takenPrefix = admission.flatMap { reuse?.take(admission: $0, key: reuseKey, partition: partition,
          prompt: promptTokens, schedule: schedule) }
        var resolved: ResolvedPromptReuse?
        if let takenPrefix {
          switch resolvePromptReuse(taken: takenPrefix, promptTokens: promptTokens, schedule: schedule) {
          case .warm(let warm):
            resolved = warm
          case .cold:
            resolved = nil
          }
        }
        var cache = try resolved?.prefix.cache ?? context.model.newCache(parameters: parameters)
        var recurrentLayers = NativeRecurrentCheckpoints.recurrentLayers(cache)
        var universalPlan = recurrentLayers == nil ? NativeUniversalPromptCheckpoints.Plan.inspect(cache) : nil
        var preservesGrid = recurrentLayers != nil || universalPlan != nil
        var resolvedSchedule = NativePromptSchedule.prefill(schedule, model: context.model,
          tokens: promptTokens.count, parameters: parameters.prefill, reused: resolved != nil,
          preservesFixedGrid: preservesGrid)
        let structuralPin = preservesGrid
          ? NativePromptStructuralBoundary.detect(
            promptTokens: promptTokens, request: request, tokenizer: context.tokenizer,
            step: parameters.prefill.resolvedStepSize())
          : nil
        let checkpointPolicy = NativePromptCheckpointPolicy(structuralPin: structuralPin)
        func makeRecorder(
          for targetCache: [KVCache],
          targetSchedule: NativePromptSchedule?,
          recurrentInherited: [NativeRecurrentCheckpoints.Checkpoint],
          universalInherited: [NativeUniversalPromptCheckpoints.Checkpoint]
        ) -> MTPCheckpointRecorder? {
          guard admission != nil else { return nil }
          if NativeRecurrentCheckpoints.recurrentLayers(targetCache) != nil,
            let rec = NativeAPIGeneration.recurrentRecorder(
              model: context.model, cache: targetCache, schedule: targetSchedule,
              prefill: parameters.prefill, inherited: recurrentInherited, policy: checkpointPolicy) {
            return .recurrent(rec)
          }
          if let plan = NativeUniversalPromptCheckpoints.Plan.inspect(targetCache),
            let uni = NativeAPIGeneration.universalRecorder(
              model: context.model, plan: plan, schedule: targetSchedule,
              prefill: parameters.prefill, inherited: universalInherited, policy: checkpointPolicy) {
            return .universal(uni)
          }
          return nil
        }
        var recorder = makeRecorder(
          for: cache,
          targetSchedule: resolvedSchedule,
          recurrentInherited: resolved?.prefix.recurrent ?? [],
          universalInherited: resolved?.prefix.universal ?? [])
        if resolved != nil, recorder == nil {
          // The kept cache's layout cannot record checkpoints on this route; run cold on a fresh cache.
          resolved = nil
          cache = try context.model.newCache(parameters: parameters)
          recurrentLayers = NativeRecurrentCheckpoints.recurrentLayers(cache)
          universalPlan = recurrentLayers == nil ? NativeUniversalPromptCheckpoints.Plan.inspect(cache) : nil
          preservesGrid = recurrentLayers != nil || universalPlan != nil
          resolvedSchedule = NativePromptSchedule.prefill(schedule, model: context.model,
            tokens: promptTokens.count, parameters: parameters.prefill, reused: false,
            preservesFixedGrid: preservesGrid)
          recorder = makeRecorder(
            for: cache,
            targetSchedule: resolvedSchedule,
            recurrentInherited: [],
            universalInherited: [])
        }
        mainCache = cache
        prefillSchedule = resolvedSchedule
        let recurrentRec: NativeRecurrentCheckpointRecorder? = if case .recurrent(let r) = recorder { r } else { nil }
        let universalRec: NativeUniversalCheckpointRecorder? = if case .universal(let u) = recorder { u } else { nil }
        // Row 2311: a target the boundary prepares itself forwards its prompt on plain decoding's
        // schedule whether or not the turn keeps its prompt (one-shot, raw and reuse-off turns
        // included), so every round starts from the cache plain decoding would hold. Other targets
        // chunk in their own `prepare` and return the hidden rows themselves.
        let boundary: NativePromptBoundary? = prefillSchedule != nil && preparesBoundary
          ? NativePromptBoundary(context.model, enabled: true, schedule: prefillSchedule,
            reusedPositions: resolved?.plan.prefixTokens ?? 0, recurrent: recurrentRec,
            universal: universalRec,
            resumedSchedule: resolved?.prefix.resumedSchedule, emitHidden: true, keepEmitting: true,
            requiresSharedKV: drafter.requiresSharedTargetKV,
            retainedHidden: resolved?.retainedHidden)
          : nil
        if let boundary, let recorder, let admission {
          reuseStage = (boundary, recorder, mainCache, admission)
          reusedTokenCount = resolved?.plan.prefixTokens ?? 0
        }
        activeBoundary = boundary
      }
      // Measurement only (row 2311): a test's probe reads the rows this route samples from.
      let identityProbe = NativeRouteIdentityProbe.current
      var chainComponents = components(parameters: parameters, promptTokens: promptTokens, mask: mask,
        toolConstraint: toolConstraint)
      if let identityProbe {
        identityProbe.begin(route: "mtp", model: context.model, promptTokens: promptTokens.count,
          schedule: prefillSchedule?.encoded, prefillStep: parameters.prefill.resolvedStepSize())
        let recorder = identityProbe.processor()
        chainComponents = chainComponents.appendingLogitProcessor { recorder }
      }
      let iteratorCache = !sharesVerifyRounds
        ? NativeRowExactAttentionCache.wrapping(mainCache, active: false) : mainCache
      let iteratorModel = iteratorMainModel(
        boundary: activeBoundary, fallback: context.model, cache: mainCache,
        reusedTokens: reusedTokenCount)
      let chainDrafter: any MTPDrafterModel
      if let privateDraft, let stateful = drafter as? NativeWisp21Eagle3DraftModel {
        chainDrafter = NativeSerializedStatefulMTPDrafter(base: stateful, lock: mtp.draftLock, promptState: privateDraft)
      } else { chainDrafter = drafter }
      var iterator = try MTPSpeculativeTokenIterator(
        input: input, mainModel: iteratorModel, drafter: chainDrafter,
        mainCache: iteratorCache, parameters: parameters,
        blockSize: requestedBlockSize, depthPolicy: depthPolicy,
        candidateSource: sourceMux?.iteratorSource(),
        components: chainComponents)
      for layer in iteratorCache { (layer as? NativeRowExactAttentionCache)?.active = true }
      identityProbe?.promptEnded(cache: mainCache)
      iterator.onRoundDepth = { widthSink.record($0); identityProbe?.roundWidth($0) }
      guard iterator.blockSize == requestedBlockSize else {
        throw CoreFailure(code: "unavailable_capability",
          message: "The target cache cannot honor the requested MTP depth for this run.")
      }
      stream = makeStream(iterator)
    }
    let (events, producer) = stream
    let modelStops = request.needsToolProtocol ? [] : DedicatedMarkerCounter.textOnlyModelStopStrings(
      modelConfiguration: context.configuration, tokenizer: context.tokenizer
    ).sorted().filter { !request.stop.contains($0) }
    let fimStops = (request.fimPrompt != nil || (mtp.isWisp21 && request.rawPrompt != nil))
      ? NativeWisp21FIMHelpers.qwen2StopStrings.filter { !request.stop.contains($0) && !modelStops.contains($0) }
      : []
    let stops = LocalStopSequences(request.stop + modelStops + fimStops)
    return try await withTaskCancellationHandler {
      do {
        var text = "", calls: [LocalToolCall] = [], info: GenerateCompletionInfo?
        var stopped: String?
        // Measurement only (`ORVLET_MTP_PROFILE=1`): how much of the between-round gap is the
        // snapshot hand-off versus waiting for the iterator's next token.
        let profile = ProcessInfo.processInfo.environment["ORVLET_MTP_PROFILE"] == "1"
        var snapshotSeconds = 0.0, waitSeconds = 0.0, snapshotCount = 0
        for await event in events {
          try Task.checkCancellation()
          try NativeForwardFailureLatch.checkCurrent()
          if stopped != nil, case .info(let value) = event { info = value }
          guard stopped == nil else { continue }
          switch event {
          case .chunk(let delta):
            text += delta
            if let match = stops.firstMatch(in: text) {
              text = match.prefix
              stopped = match.sequence
              producer.cancel()
            }
            guard text.utf8.count <= LocalAPIRequest.maximumResponseBytes else {
              throw outputError("The model response exceeds 4 MiB.")
            }
            let snapshotStart = Date.timeIntervalSinceReferenceDate
            await onSnapshot(stopped == nil ? stops.publishable(text) : text)
            snapshotSeconds += Date.timeIntervalSinceReferenceDate - snapshotStart
            snapshotCount += 1
          case .toolCall(let call):
            guard calls.count < 64 else { throw outputError("The model proposed more than 64 tool calls.") }
            let data = try QwenXMLToolCallNormalizer.encodedArguments(for: call, format: context.configuration.toolCallFormat)
            guard let arguments = try? LocalAPIRequest.arguments(String(decoding: data, as: UTF8.self)) else {
              throw outputError("The model produced invalid tool arguments.")
            }
            calls.append(.init(id: call.id ?? "call_" + UUID().uuidString.replacingOccurrences(of: "-", with: ""),
              name: call.function.name, arguments: arguments))
          case .rejectedToolCall:
            throw outputError("The model produced an incomplete or malformed tool call. No tool from this turn was dispatched.")
          case .info(let value): info = value
          }
        }
        await producer.value
        try Task.checkCancellation()
        try NativeForwardFailureLatch.checkCurrent()
        guard let info, info.stopReason != .cancelled || stopped != nil else { throw CancellationError() }
        guard calls.isEmpty || info.stopReason == .stop || stopped != nil else {
          throw outputError("Generation reached its limit before completing the tool turn. No tool was dispatched.")
        }
        let finish = !calls.isEmpty ? "tool_calls" : stopped != nil ? "stop" : info.stopReason == .length ? "length" : "stop"
        if profile {
          try? FileHandle.standardError.write(contentsOf: Data(String(format:
            "[orvlet-engine] mtp host: snapshots=%d snapshot=%.1fms/round\n",
            snapshotCount, snapshotCount > 0 ? snapshotSeconds * 1000 / Double(snapshotCount) : 0).utf8))
        }
        if let sourceMux {
          try? FileHandle.standardError.write(contentsOf: Data(
            ("[orvlet-engine] mtp source: \(sourceMux.summary)\n").utf8))
        }
        try? FileHandle.standardError.write(contentsOf: Data(("[orvlet-engine] request: \(promptTokens.count) prompt tokens"
          + " (native MTP\(usedTree ? " draft tree" : "") accepted \(info.acceptedDraftTokens ?? 0) of \(info.proposedDraftTokens ?? 0),"
          + " \(info.generationTokenCount) output tokens)\n").utf8))
        if let batchView = context.model as? MLXDecodeBatchModel {
          let metrics = batchView.metrics
          try? FileHandle.standardError.write(contentsOf: Data(("[orvlet-engine] mtp batch: verify rows \(metrics.verifyRows),"
            + " shared verify steps \(metrics.sharedVerifySteps), peak verify rows \(metrics.peakVerifyRows)\n").utf8))
        }
        var completion = LocalChatCompletion(text: text, promptTokens: promptTokens.count,
          outputTokens: info.generationTokenCount, finishReason: finish, toolCalls: calls,
          stopSequence: calls.isEmpty ? stopped.flatMap { request.stop.contains($0) ? $0 : nil } : nil,
          cachedPromptTokens: reusedTokenCount)
        // Row 1724: the target's own scores, recorded by the processor that masked each verify row.
        if let mask, request.logprobs != nil {
          completion.logprobs = mask.records(from: 0, upTo: completion.outputTokens)
        }
        // Row 2436 / Row 2010: always report speculative usage counters whenever the MTP iterator
        // proposed tokens or recorded verified widths (whether depth adaptation was active or not).
        let widths = widthSink.histogram
        if let accepted = info.acceptedDraftTokens, let proposed = info.proposedDraftTokens,
          proposed > 0 || !widths.isEmpty {
          completion.draftUsage = LocalDraftUsage(modelID: mtp.assistantID ?? mtp.adapterID ?? "mtp",
            acceptedTokens: accepted, rejectedTokens: Swift.max(0, proposed - accepted), draftWidths: widths)
        }
        try request.validateCompletion(completion)
        await emittedReceipt?.emit(outputTokens: completion.outputTokens,
          complete: stopped == nil && info.stopReason != .cancelled && !Task.isCancelled)
        // Rows 2219 / 2978 & Wave 4B-1: keep the completed turn's prompt, rewound to the prompt's end
        // with its recurrent or universal checkpoints and lease-bounded hidden rows.
        if let reuseStage, let reuse, let row = reuseStage.boundary.captured {
          switch reuseStage.recorder {
          case .recurrent(let rec):
            if let kept = rec.checkpoints, kept.rewindToEnd(reuseStage.cache) {
              _ = reuse.stage(admission: reuseStage.admission, key: reuseKey, partition: request.cachePartition,
                prompt: promptTokens, cache: reuseStage.cache, boundary: row, recurrent: kept,
                mtpHidden: Self.retainedMTPHidden(reuseStage.boundary, prompt: promptTokens))
            }
          case .universal(let uni):
            if let kept = uni.checkpoints, kept.rewindToEnd(reuseStage.cache) {
              _ = reuse.stage(admission: reuseStage.admission, key: reuseKey, partition: request.cachePartition,
                prompt: promptTokens, cache: reuseStage.cache, boundary: row, universal: kept,
                mtpHidden: Self.retainedMTPHidden(reuseStage.boundary, prompt: promptTokens))
            }
          }
        }
        if let fimReuseStage, let fimPrefixCache, let endAnchor = fimReuseStage.boundary.endAnchor {
          _ = fimPrefixCache.stage(
            admission: fimReuseStage.admission,
            key: reuseKey,
            promptTokens: promptTokens,
            cache: fimReuseStage.cache,
            recurrentLayers: fimReuseStage.boundary.recurrentLayers,
            anchors: fimReuseStage.boundary.capturedAnchors,
            endAnchor: endAnchor,
            retainedHidden: Self.retainedMTPHidden(fimReuseStage.boundary.capturedHidden, prompt: promptTokens)
          )
        }
        if let wisp21ReuseStage, let wisp21PrefixCache {
          _ = wisp21PrefixCache.stage(
            admission: wisp21ReuseStage.admission,
            key: reuseKey,
            promptTokens: promptTokens,
            cache: wisp21ReuseStage.cache,
            retainedTaps: wisp21ReuseStage.boundary.capturedTaps,
            draftCache: privateDraft?.captured
          )
        }
        // Tree counts are not chain-depth evidence, so they never move the chain's adaptive depth.
        mtp.record(info, depth: selectedDepth, adaptDepth: adaptsDepth && !usedTree && !mtp.isWisp2)
        // Row 1723: one drafted sample for the measured speed gate, with this request's
        // per-source proposed/accepted counters.
        let gateDuration = gateStart.duration(to: ContinuousClock.now).components
        let gateSource = mtp.speedGateSource
        NativeDraftSpeedGateRegistry.shared.recordDrafted(modelIdentity: mtp.selectionIdentity, source: gateSource,
          outputTokens: completion.outputTokens,
          milliseconds: (Double(gateDuration.seconds) + Double(gateDuration.attoseconds) / 1e18) * 1_000,
          proposed: info.proposedDraftTokens ?? 0, accepted: info.acceptedDraftTokens ?? 0)
        try? FileHandle.standardError.write(contentsOf: Data(
          ("[orvlet-engine] " + NativeDraftSpeedGateRegistry.shared.summary(modelIdentity: mtp.selectionIdentity, source: gateSource) + "\n").utf8))
        return completion
      } catch {
        producer.cancel(); await producer.value
        if (error is CancellationError || Task.isCancelled),
          let fimReuseStage, let fimPrefixCache, let endAnchor = fimReuseStage.boundary.endAnchor {
          _ = fimPrefixCache.stage(
            admission: fimReuseStage.admission,
            key: reuseKey,
            promptTokens: promptTokens,
            cache: fimReuseStage.cache,
            recurrentLayers: fimReuseStage.boundary.recurrentLayers,
            anchors: fimReuseStage.boundary.capturedAnchors,
            endAnchor: endAnchor,
            retainedHidden: Self.retainedMTPHidden(fimReuseStage.boundary.capturedHidden, prompt: promptTokens)
          )
        }
        if (error is CancellationError || Task.isCancelled),
          let wisp21ReuseStage, let wisp21PrefixCache {
          _ = wisp21PrefixCache.stage(
            admission: wisp21ReuseStage.admission,
            key: reuseKey,
            promptTokens: promptTokens,
            cache: wisp21ReuseStage.cache,
            retainedTaps: wisp21ReuseStage.boundary.capturedTaps,
            draftCache: privateDraft?.captured
          )
        }
        throw error
      }
    } onCancel: { producer.cancel() }
  }

  /// A taken prompt-cache prefix resolved against `NativeMTPPromptReusePlan` and aligned to a
  /// schedule boundary that `NativePromptBoundary` can resume from (rows 2219, 2978).
  struct ResolvedPromptReuse {
    let prefix: NativePromptReuse.Prefix
    let plan: NativeMTPPromptReusePlan
    let retainedHidden: MLXArray
  }

  enum PromptReuseColdReason: Sendable, Equatable {
    case missingSchedule
    case missingRetainedHidden
    case planRejected(NativeMTPPromptReusePlan.Rejection)
    case nonExecutablePlan
    case cacheCannotAlignToPlan(targetTokens: Int, takenTokens: Int)
  }

  enum PromptReuseResolution {
    case warm(ResolvedPromptReuse)
    case cold(PromptReuseColdReason)
  }

  /// True when `cache` belongs to a mixed model (such as `Glm5Next`: `NativeGlm5NextIndexedCache`
  /// plus `MambaCache`) that is not handled by the legacy recurrent-layers list but qualifies for
  /// universal leaf checkpointing on the MTP route.
  static func supportsUniversalPromptReuse(cache: [KVCache]) -> Bool {
    NativeRecurrentCheckpoints.recurrentLayers(cache) == nil
      && NativeUniversalPromptCheckpoints.Plan.inspect(cache) != nil
  }

  /// Resolves a prefix taken from `NativePromptReuse` through `NativeMTPPromptReusePlan`, enforcing
  /// the hidden-row memory lease and aligning the target cache and recurrent checkpoints to the
  /// resulting prefix length.
  ///
  /// - When the plan shortens `taken.tokens` to fit `leaseBytes` (or when an identical prompt arrives
  ///   with `taken.boundary != nil`, which must leave at least one suffix token for the MTP boundary
  ///   to forward and emit verify state), a hybrid cache is restored to the latest recorded recurrent
  ///   checkpoint at or before the target prefix, and an ordinary trimmable KV cache is trimmed to the
  ///   target prefix with a matching `resumedSchedule`.
  /// - If the cache cannot be rewound or trimmed to an executable schedule boundary, returns `.cold`
  ///   so the caller starts from a fresh cold cache.
  static func resolvePromptReuse(
    taken: NativePromptReuse.Prefix,
    promptTokens: [Int],
    keptTokens: [Int]? = nil,
    schedule: NativePromptSchedule?,
    leaseBytes: Int = NativeMTPPromptReusePlan.leaseBytes(),
    minimumCachedFraction: Double = 0.95
  ) -> PromptReuseResolution {
    guard let schedule, schedule.tokens == promptTokens.count else {
      return .cold(.missingSchedule)
    }
    guard let hidden = taken.mtpHidden else {
      return .cold(.missingRetainedHidden)
    }
    guard hidden.ndim == 3, hidden.dim(0) == 1, hidden.dim(1) >= taken.tokens, hidden.dim(2) > 0 else {
      return .cold(.planRejected(.invalidHiddenShape))
    }
    let elementCount = max(1, hidden.dim(0) * hidden.dim(1) * hidden.dim(2))
    let elementBytes = hidden.nbytes / elementCount
    guard elementBytes > 0 else {
      return .cold(.planRejected(.invalidHiddenShape))
    }
    let rawKept = keptTokens ?? Array(promptTokens.prefix(max(0, min(taken.tokens, promptTokens.count))))
    let initialDecision = NativeMTPPromptReusePlan.make(
      prompt: promptTokens,
      keptPrefix: rawKept,
      hiddenSize: hidden.dim(2),
      elementBytes: elementBytes,
      leaseBytes: leaseBytes,
      minimumCachedFraction: minimumCachedFraction
    )
    let initialPlan: NativeMTPPromptReusePlan
    switch initialDecision {
    case .cold(let rejection):
      return .cold(.planRejected(rejection))
    case .reuse(let plan):
      initialPlan = plan
    }
    // The MTP boundary must forward at least one suffix token so the target emits drafter state
    // (`mtpLastHiddenStatesKey` / `mtpSharedKVStatesKey`) and final logits.
    let targetTokens = min(initialPlan.prefixTokens, min(taken.tokens, max(0, promptTokens.count - 1)))
    guard targetTokens > 0 else {
      return .cold(.nonExecutablePlan)
    }
    let tailTokens = promptTokens.count - targetTokens
    let scheduleAlreadyAligned = schedule.ends.contains(targetTokens)
      || (taken.resumedSchedule?.tokens == targetTokens
        && NativePromptBoundary.appending(
          kept: taken.resumedSchedule!, remaining: tailTokens, prefill: NativePromptBoundary.prefill) != nil)
    let leavesAtTarget = !taken.universal.isEmpty
      ? CachePath.leaves(in: taken.cache).allSatisfy({ $0.cache.offset == targetTokens })
      : taken.cache.allSatisfy({ $0.offset == targetTokens })
    if taken.boundary == nil, taken.tokens == targetTokens, initialPlan.prefixTokens == targetTokens,
      initialPlan.isExecutable, leavesAtTarget,
      scheduleAlreadyAligned {
      let sliced = hidden[0..., 0 ..< targetTokens, 0...]
      return .warm(ResolvedPromptReuse(prefix: taken, plan: initialPlan, retainedHidden: sliced))
    }
    if let layers = NativeRecurrentCheckpoints.recurrentLayers(taken.cache) {
      guard let index = taken.recurrent.lastIndex(where: { checkpoint in
        let pos = checkpoint.position
        guard pos > 0, pos <= targetTokens, pos < promptTokens.count else { return false }
        if schedule.ends.contains(pos) { return true }
        if let resumed = taken.resumedSchedule, resumed.tokens == pos {
          return NativePromptBoundary.appending(
            kept: resumed, remaining: promptTokens.count - pos, prefill: NativePromptBoundary.prefill) != nil
        }
        return false
      }) else {
        return .cold(.cacheCannotAlignToPlan(targetTokens: targetTokens, takenTokens: taken.tokens))
      }
      let checkpoint = taken.recurrent[index]
      let alignedTokens = checkpoint.position
      guard NativeRecurrentCheckpoints.restore(taken.cache, layers: layers, to: checkpoint),
        taken.cache.allSatisfy({ $0.offset == alignedTokens }),
        case .reuse(let alignedPlan) = NativeMTPPromptReusePlan.make(
          prompt: promptTokens,
          keptPrefix: Array(promptTokens.prefix(alignedTokens)),
          hiddenSize: hidden.dim(2),
          elementBytes: elementBytes,
          leaseBytes: leaseBytes,
          minimumCachedFraction: minimumCachedFraction
        ),
        alignedPlan.isExecutable else {
        return .cold(.cacheCannotAlignToPlan(targetTokens: targetTokens, takenTokens: taken.tokens))
      }
      let alignedResumed = schedule.ends.contains(alignedTokens) ? nil : taken.resumedSchedule
      let alignedPrefix = NativePromptReuse.Prefix(
        cache: taken.cache,
        tokens: alignedTokens,
        boundary: nil,
        recurrent: Array(taken.recurrent[...index]),
        dflash: taken.dflash,
        mtpHidden: hidden,
        resumedSchedule: alignedResumed,
        mediaEnd: taken.mediaEnd,
        media: taken.media
      )
      let sliced = hidden[0..., 0 ..< alignedTokens, 0...]
      return .warm(ResolvedPromptReuse(prefix: alignedPrefix, plan: alignedPlan, retainedHidden: sliced))
    }
    if let plan = NativeUniversalPromptCheckpoints.Plan.inspect(taken.cache) {
      guard let index = taken.universal.lastIndex(where: { checkpoint in
        let pos = checkpoint.position
        guard pos > 0, pos <= targetTokens, pos < promptTokens.count else { return false }
        if schedule.ends.contains(pos) { return true }
        if let resumed = taken.resumedSchedule, resumed.tokens == pos {
          return NativePromptBoundary.appending(
            kept: resumed, remaining: promptTokens.count - pos, prefill: NativePromptBoundary.prefill) != nil
        }
        return false
      }) else {
        return .cold(.cacheCannotAlignToPlan(targetTokens: targetTokens, takenTokens: taken.tokens))
      }
      let checkpoint = taken.universal[index]
      let alignedTokens = checkpoint.position
      guard NativeUniversalPromptCheckpoints.restore(taken.cache, plan: plan, to: checkpoint),
        CachePath.leaves(in: taken.cache).allSatisfy({ $0.cache.offset == alignedTokens }),
        case .reuse(let alignedPlan) = NativeMTPPromptReusePlan.make(
          prompt: promptTokens,
          keptPrefix: Array(promptTokens.prefix(alignedTokens)),
          hiddenSize: hidden.dim(2),
          elementBytes: elementBytes,
          leaseBytes: leaseBytes,
          minimumCachedFraction: minimumCachedFraction
        ),
        alignedPlan.isExecutable else {
        return .cold(.cacheCannotAlignToPlan(targetTokens: targetTokens, takenTokens: taken.tokens))
      }
      let alignedResumed = schedule.ends.contains(alignedTokens) ? nil : taken.resumedSchedule
      let alignedPrefix = NativePromptReuse.Prefix(
        cache: taken.cache,
        tokens: alignedTokens,
        boundary: nil,
        universal: Array(taken.universal[...index]),
        dflash: taken.dflash,
        mtpHidden: hidden,
        resumedSchedule: alignedResumed,
        mediaEnd: taken.mediaEnd,
        media: taken.media
      )
      let sliced = hidden[0..., 0 ..< alignedTokens, 0...]
      return .warm(ResolvedPromptReuse(prefix: alignedPrefix, plan: alignedPlan, retainedHidden: sliced))
    }
    guard canTrimPromptCache(taken.cache),
      !taken.cache.contains(where: { $0 is NativeQwen4ExpPLECache }),
      let currentOffset = taken.cache.first?.offset,
      currentOffset >= targetTokens,
      taken.cache.allSatisfy({ $0.offset == currentOffset }) else {
      return .cold(.cacheCannotAlignToPlan(targetTokens: targetTokens, takenTokens: taken.tokens))
    }
    let drop = currentOffset - targetTokens
    if drop > 0 {
      guard trimPromptCache(taken.cache, numTokens: drop) == drop else {
        return .cold(.cacheCannotAlignToPlan(targetTokens: targetTokens, takenTokens: taken.tokens))
      }
    }
    guard taken.cache.allSatisfy({ $0.offset == targetTokens }) else {
      return .cold(.cacheCannotAlignToPlan(targetTokens: targetTokens, takenTokens: taken.tokens))
    }
    let alignedResumed: NativePromptSchedule?
    if schedule.ends.contains(targetTokens) {
      alignedResumed = nil
    } else if let existing = taken.resumedSchedule, existing.tokens == targetTokens,
      NativePromptBoundary.appending(
        kept: existing, remaining: tailTokens, prefill: NativePromptBoundary.prefill) != nil {
      alignedResumed = existing
    } else if let synthesized = resumedSchedule(forPrefix: targetTokens, in: schedule),
      NativePromptBoundary.appending(
        kept: synthesized, remaining: tailTokens, prefill: NativePromptBoundary.prefill) != nil {
      alignedResumed = synthesized
    } else {
      return .cold(.cacheCannotAlignToPlan(targetTokens: targetTokens, takenTokens: taken.tokens))
    }
    guard case .reuse(let alignedPlan) = NativeMTPPromptReusePlan.make(
      prompt: promptTokens,
      keptPrefix: Array(promptTokens.prefix(targetTokens)),
      hiddenSize: hidden.dim(2),
      elementBytes: elementBytes,
      leaseBytes: leaseBytes,
      minimumCachedFraction: minimumCachedFraction
    ), alignedPlan.isExecutable else {
      return .cold(.cacheCannotAlignToPlan(targetTokens: targetTokens, takenTokens: taken.tokens))
    }
    let alignedPrefix = NativePromptReuse.Prefix(
      cache: taken.cache,
      tokens: targetTokens,
      boundary: nil,
      recurrent: [],
      dflash: taken.dflash,
      mtpHidden: hidden,
      resumedSchedule: alignedResumed,
      mediaEnd: taken.mediaEnd,
      media: taken.media
    )
    let sliced = hidden[0..., 0 ..< targetTokens, 0...]
    return .warm(ResolvedPromptReuse(prefix: alignedPrefix, plan: alignedPlan, retainedHidden: sliced))
  }

  /// Builds a schedule covering `prefixTokens` by keeping all complete chunks of `schedule` before
  /// `prefixTokens` and appending one remainder chunk.
  private static func resumedSchedule(
    forPrefix prefixTokens: Int,
    in schedule: NativePromptSchedule
  ) -> NativePromptSchedule? {
    guard prefixTokens > 0, prefixTokens < schedule.tokens else { return nil }
    var chunks: [Int] = []
    var consumed = 0
    for chunk in schedule.chunks {
      guard consumed + chunk < prefixTokens else { break }
      chunks.append(chunk)
      consumed += chunk
    }
    let tail = prefixTokens - consumed
    guard tail > 0 else { return NativePromptSchedule(chunks) }
    chunks.append(tail)
    return NativePromptSchedule(chunks)
  }

  /// Rows 2219 / 2978: the target hidden rows to keep with a staged prompt for a later MTP prime,
  /// bounded by `NativeMTPPromptReusePlan`'s memory lease (`defaultLeaseBytes` or
  /// `ORVLET_MTP_REUSE_LEASE_BYTES`). When the full prompt's hidden rows exceed the lease, the
  /// entry is kept without hidden rows so a plain turn can still reuse the prompt while an MTP
  /// turn runs cold.
  static func retainedMTPHidden(
    _ boundary: NativePromptBoundary,
    prompt: [Int],
    leaseBytes: Int = NativeMTPPromptReusePlan.leaseBytes()
  ) -> MLXArray? {
    retainedMTPHidden(boundary.capturedHidden, prompt: prompt, leaseBytes: leaseBytes)
  }

  static func retainedMTPHidden(
    _ hidden: MLXArray?,
    prompt: [Int],
    leaseBytes: Int = NativeMTPPromptReusePlan.leaseBytes()
  ) -> MLXArray? {
    guard let hidden, hidden.ndim == 3, hidden.dim(0) == 1,
      hidden.dim(1) == prompt.count, hidden.dim(2) > 0, !prompt.isEmpty else { return nil }
    let elementBytes = hidden.nbytes / max(1, hidden.dim(0) * hidden.dim(1) * hidden.dim(2))
    let decision = NativeMTPPromptReusePlan.make(
      prompt: prompt,
      keptPrefix: prompt,
      hiddenSize: hidden.dim(2),
      elementBytes: elementBytes,
      leaseBytes: leaseBytes
    )
    if case .reuse(let plan) = decision, plan.prefixTokens == prompt.count {
      return hidden
    }
    return nil
  }

  /// Prepares the `mainModel` handed to `MTPSpeculativeTokenIterator`.
  ///
  /// `MTPSpeculativeTokenIterator` receives the full prompt `input` (so its logit processor and
  /// drafter priming see every prompt token) and commits `input.text.cacheSequenceLength` to its
  /// `KVCacheStorage` timeline after `mainModel.prepare` returns. When `reusedTokens > 0`,
  /// the prompt boundary forwards only the uncached suffix `[reusedTokens..<prompt.count]`, so
  /// `KVCacheStorage` must adopt the cache with a pre-prepare timeline of 0 while `boundary.prepare`
  /// runs with the cache's real `reusedTokens` offset restored.
  static func iteratorMainModel(
    boundary: (any LanguageModel)?,
    fallback: any LanguageModel,
    cache: [KVCache],
    reusedTokens: Int
  ) -> any LanguageModel {
    guard let boundary else { return fallback }
    guard reusedTokens > 0 else { return boundary }
    return NativeMTPReusedPromptBoundary(
      boundary: boundary, cache: cache, reusedTokens: reusedTokens)
  }

  private static func outputError(_ message: String) -> CoreFailure { .init(code: "provider_failure", message: message) }

  /// Tree admission (rows 2137, 2138):
  /// - greedy requests with no sampling controls (the parallel-candidate rule), seeded or not —
  ///   argmax output never reads the sampler, so a seed cannot change a greedy reply;
  /// - seeded *sampled* requests (temperature above 0, a `seed` present) without penalty
  ///   processors: the seeded exact acceptance (row 2138) walks with the target's own
  ///   (seed, position)-keyed sample per row, byte-identical to plain decoding of that seed.
  /// Unseeded sampled, penalised, controlled and unseeded-filtered requests keep the chain.
  static func acceptsDraftTree(_ request: LocalInferenceRequest) -> Bool {
    guard !EngineImageInput.hasImages(request) else { return false }
    let eligible = NativeSpeculativeGeneration.accepts(request) || NativeSpeculativeGeneration.acceptsPlainText(request)
    guard eligible else { return false }
    let penaltiesFree = request.sampling.repetitionPenalty == nil && request.sampling.presencePenalty == nil
      && request.sampling.frequencyPenalty == nil
    if request.temperature == 0 {
      // Greedy: the parallel-candidate rule keeps its own refusal of filters and penalties.
      return NativeSpeculativeGeneration.acceptsParallelCandidates(request)
    }
    // Sampled (nil temperature defaults to 0.7 in GenerateParameters): seeded only (row 2138).
    // Filters are allowed (the keyed acceptance replicates the library's top-p → min-p → top-k
    // chain), penalties are not (the tree applies none).
    return request.sampling.seed != nil && penaltiesFree
  }

  /// The tree iterator when the loaded pair is calibrated and the request, head and cache allow it.
  private static func draftTree(context: ModelContext, drafter: any MTPDrafterModel, mtp: NativeMTPModel,
    request: LocalInferenceRequest, input: LMInput, promptTokenCount: Int, parameters: GenerateParameters,
    maximumTokens: Int, treeSelection: NativeStrategyRouting.TreeSelection)
    -> NativeDraftTreeIterator? {
    if case .chainOnly = treeSelection { return nil }
    guard let costs = mtp.draftTreeCosts, mtp.eagle3AuxiliaryLayers != nil, acceptsDraftTree(request),
      let head = drafter as? any NativeDraftTreeHead, let cache = try? context.model.newCache(parameters: parameters)
    else { return nil }
    var bounds = NativeDraftTreePlanner.Bounds()
    if case .maxNodes(let nodes) = treeSelection {
      bounds.maximumNodes = max(1, nodes)
    }
    let schedule = NativePromptSchedule.forModel(context.model, tokens: promptTokenCount)
    let prefillSchedule = NativePromptSchedule.prefill(schedule, model: context.model,
      tokens: promptTokenCount, parameters: parameters.prefill, reused: false)
    let prefillBoundary: NativePromptBoundary? = prefillSchedule != nil && !(context.model is MLXDecodeBatchModel)
      && NativePromptSchedule.preparesItself(context.model)
      ? NativePromptBoundary(context.model, enabled: true, schedule: prefillSchedule,
        emitHidden: true, keepEmitting: true)
      : nil
    // Row 2166: `ORVLET_DRAFT_TREE_WIDE=1` admits a 16-row wide block. It is a switch, not the
    // default, until the row's measured speed clause is met on this Mac (see the spec section).
    let wide = ProcessInfo.processInfo.environment["ORVLET_DRAFT_TREE_WIDE"] == "1"
      ? NativeDraftTreeExactness.maximumWideRows : 0
    return try? NativeDraftTreeIterator(input: input, model: context.model, drafter: head, cache: cache,
      maxTokens: maximumTokens, costs: costs, acceptance: mtp.draftTreeAcceptance, bounds: bounds,
      parameters: parameters, wideRows: wide, prefillBoundary: prefillBoundary, gatheredVerify: true)
  }
}

struct NativeGenerationMeasurement: Sendable, Equatable {
  let outputTokens: Int
  let durationMilliseconds: Double
  let tokensPerSecond: Double
}

struct NativeMTPMeasuredCompletion: Sendable {
  let completion: LocalChatCompletion
  let measurement: NativeGenerationMeasurement
}

private final class NativeMTPGenerationTiming: @unchecked Sendable {
  private let start = ContinuousClock.now
  private let lock = NSLock()
  private var firstOutput: ContinuousClock.Instant?
  private var lastOutput: ContinuousClock.Instant?

  var elapsedMilliseconds: Double { Self.milliseconds(start.duration(to: ContinuousClock.now)) }

  var decodeSeconds: Double? {
    lock.withLock {
      guard let firstOutput, let lastOutput else { return nil }
      let value = Self.seconds(firstOutput.duration(to: lastOutput))
      return value > 0 ? value : nil
    }
  }

  func record(_ text: String) {
    guard !text.isEmpty else { return }
    let now = ContinuousClock.now
    lock.withLock {
      if firstOutput == nil { firstOutput = now }
      lastOutput = now
    }
  }

  private static func seconds(_ value: Duration) -> Double {
    let parts = value.components
    return Double(parts.seconds) + Double(parts.attoseconds) / 1_000_000_000_000_000_000
  }

  private static func milliseconds(_ value: Duration) -> Double { seconds(value) * 1_000 }
}

/// Adapts a warm `NativePromptBoundary` for `MTPSpeculativeTokenIterator`.
///
/// `MTPSpeculativeTokenIterator.init` constructs `KVCacheStorage(mainCache)` before invoking
/// `mainModel.prepare(input, cache: mainCache, ...)` with the full prompt `input`, and then calls
/// `mainCacheStorage.commitProcessedTokens(input.text.cacheSequenceLength)`. Because
/// `KVCacheStorage.init` initializes `processedTokenCount` from `cache[i].offset`, leaving the
/// warm cache's offset at `reusedTokens` before `KVCacheStorage.init` would double-count the
/// reused prefix (`reusedTokens + prompt.count`). This adapter temporarily sets each layer's
/// offset to 0 before `MTPSpeculativeTokenIterator.init` inspects the cache, and restores the
/// `reusedTokens` offset at the start of `prepare(...)` before `boundary.prepare` forwards the
/// uncached suffix.
final class NativeMTPReusedPromptBoundary:
  Module, LanguageModel, OrvletRowBatchTarget, OrvletMTPQwenTargetSource,
  SpeculativeCacheRewindModel, OrvletMTPPromptHiddenOnAnySchedule
{
  private let boundary: any LanguageModel
  private let restoreOffsets: () -> Void
  private var restored = false
  var orvletUnwrappedTarget: any LanguageModel { boundary }
  var orvletEmitsPromptHiddenOnAnySchedule: Bool {
    (boundary as? any OrvletMTPPromptHiddenOnAnySchedule)?.orvletEmitsPromptHiddenOnAnySchedule ?? false
  }

  init(boundary: any LanguageModel, cache: [KVCache], reusedTokens: Int) {
    self.boundary = boundary
    var restorers: [() -> Void] = []
    for layer in cache {
      if let base = layer as? BaseKVCache {
        let saved = base.offset
        if saved > 0 {
          base.offset = 0
          restorers.append { base.offset = saved }
        }
      } else if let half = layer as? NativeHalfPrecisionKVCache, half.offset > 0 {
        let savedState = half.state
        _ = half.trim(half.offset)
        restorers.append { half.state = savedState }
      } else if let indexed = layer as? NativeGlm5NextIndexedCache, indexed.offset > 0 {
        let savedState = indexed.state
        _ = indexed.trim(indexed.offset)
        restorers.append { indexed.state = savedState }
      }
    }
    self.restoreOffsets = {
      for restore in restorers { restore() }
    }
    super.init()
  }

  deinit {
    if !restored {
      restoreOffsets()
    }
  }

  private func ensureRestored() {
    guard !restored else { return }
    restored = true
    restoreOffsets()
  }

  func prepare(
    _ input: LMInput, cache: [KVCache], state: LMOutput.State?, prefill: PrefillParameters
  ) throws -> PrepareResult {
    ensureRestored()
    return try boundary.prepare(input, cache: cache, state: state, prefill: prefill)
  }

  func callAsFunction(_ input: LMInput.Text, cache: [KVCache]?, state: LMOutput.State?) -> LMOutput {
    ensureRestored()
    return boundary(input, cache: cache, state: state)
  }

  func newCache(parameters: GenerateParameters?) throws -> [KVCache] {
    try boundary.newCache(parameters: parameters)
  }

  func orvletMTPEmbeddingAndHead() -> (Embedding, Linear?)? {
    (boundary as? any OrvletMTPQwenTargetSource)?.orvletMTPEmbeddingAndHead()
  }

  var maximumNativeTargetCacheRewind: Int {
    (boundary as? any SpeculativeCacheRewindModel)?.maximumNativeTargetCacheRewind ?? 0
  }
}

