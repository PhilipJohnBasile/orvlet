// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import MLXLMCommon

/// One API turn with a local draft model proposing tokens the loaded target verifies
/// (specs/orvlet-engine-runtime-parity.md, "Draft models"). Tool turns retain the tool-call parser;
/// eligible no-tool text requests use the raw-token stream so generated text is never interpreted as
/// a tool call. Greedy requests may use the target-verified parallel candidate iterator.
enum NativeSpeculativeGeneration {
  /// Whether a request may use the tool-protocol draft path. Keep this predicate tool-only:
  /// Native MTP tool turns share it and still require the model's tool-call parser.
  /// `allowResponseFormat` (row 2144) is true only for callers that build the request's token
  /// mask and apply it to every verify row before acceptance — the MTP chain and the DFlash 2
  /// loop; the generic draft-model path never sets it.
  static func accepts(_ request: LocalInferenceRequest, allowResponseFormat: Bool = false,
    allowLogprobs: Bool = false, allowThinking: Bool = false) -> Bool {
    request.needsToolProtocol
      && hasSupportedSampling(request, allowResponseFormat: allowResponseFormat, allowLogprobs: allowLogprobs,
        allowThinking: allowThinking)
  }

  /// Whether an ordinary text response may use the paired draft model and raw token stream. This is
  /// the path used by file-editor edit suggestions; it never routes through the tool-call parser.
  /// `allowThinking` (row 2205) is true only for the DFlash 2 route, which reproduces the plain
  /// path's reasoning split in its serve loop; every other draft path still refuses thinking.
  static func acceptsPlainText(_ request: LocalInferenceRequest, allowResponseFormat: Bool = false,
    allowLogprobs: Bool = false, allowThinking: Bool = false, allowRawPrompt: Bool = false) -> Bool {
    !request.needsToolProtocol
      && hasSupportedSampling(request, allowResponseFormat: allowResponseFormat, allowLogprobs: allowLogprobs,
        allowThinking: allowThinking, allowRawPrompt: allowRawPrompt)
  }

  static func hasSupportedSampling(_ request: LocalInferenceRequest, allowResponseFormat: Bool,
    allowLogprobs: Bool = false, allowThinking: Bool = false, allowRawPrompt: Bool = false) -> Bool {
    (allowResponseFormat || request.responseFormat == nil) && (allowLogprobs || request.logprobs == nil)
      && (allowThinking || request.thinking != true)
      && (allowRawPrompt || (request.rawPrompt == nil && request.fimPrompt == nil))
      && NativeDRYSettings(request.sampling) == nil && request.controls.isEmpty
      && !request.effectiveStrictThinking
      && !EngineImageInput.hasAudio(request)
  }

  /// The parallel path verifies greedy tokens only. Other supported speculative requests retain the
  /// pinned iterator and its sampling semantics.
  static func acceptsParallelCandidates(_ request: LocalInferenceRequest) -> Bool {
    let sampling = request.sampling
    return (accepts(request) || acceptsPlainText(request)) && request.temperature == 0
      && (sampling.topP == nil || sampling.topP == 1)
      && (sampling.topK == nil || sampling.topK == 0)
      && (sampling.minP == nil || sampling.minP == 0)
      && sampling.repetitionPenalty == nil && sampling.presencePenalty == nil
      && sampling.frequencyPenalty == nil
  }

  /// Whether the engine reserves and uses the two-branch parallel-candidate iterator. An edit request
  /// (one carrying an original-text prediction) keeps the paired single-row draft iterator: per round
  /// the two-branch path copies both caches to two rows and back, which made it slower than the plain
  /// target on edit hunks (specs/speculative-edits.md, "Draft-model iterator for edit hunks").
  static func prefersParallelCandidates(_ request: LocalInferenceRequest) -> Bool {
    request.prediction == nil && acceptsParallelCandidates(request)
  }

  static func generate(main: ModelContainer, draft: NativeDraftModel, request: LocalInferenceRequest, contextLimit: Int,
    reuse: NativePromptReuse?, reuseKey: String,
    automaticCacheMain: NativeAutomaticPromptCache.Context? = nil,
    automaticCacheDraft: NativeAutomaticPromptCache.Context? = nil,
    automaticCacheEligible: Bool = false,
    parallelCandidates: Bool = false,
    paged: NativePagedRequestLedger? = nil,
    onSnapshot: @escaping @Sendable (String) async -> Void) async throws -> LocalChatCompletion {
    guard !EngineImageInput.hasAudio(request) else {
      throw CoreFailure(code: "unavailable_capability", message: "The draft-model path does not support audio input.")
    }
    let draftContainer = draft.container
    return try await main.perform { context in
      let owned = NativeUncheckedBox(value: context)
      return try await draftContainer.perform { draftContext in
        try await run(context: owned.value, draftContext: draftContext, draft: draft, request: request,
          contextLimit: contextLimit, reuse: reuse, reuseKey: reuseKey,
          automaticCacheMain: automaticCacheMain, automaticCacheDraft: automaticCacheDraft,
          automaticCacheEligible: automaticCacheEligible, parallelCandidates: parallelCandidates, paged: paged,
          onSnapshot: onSnapshot)
      }
    }
  }

  private static func run(context: ModelContext, draftContext: ModelContext, draft: NativeDraftModel,
    request: LocalInferenceRequest, contextLimit: Int, reuse: NativePromptReuse?, reuseKey: String,
    automaticCacheMain: NativeAutomaticPromptCache.Context?,
    automaticCacheDraft: NativeAutomaticPromptCache.Context?, automaticCacheEligible: Bool,
    parallelCandidates: Bool, paged: NativePagedRequestLedger?,
    onSnapshot: @escaping @Sendable (String) async -> Void) async throws -> LocalChatCompletion {
    let (input, tools) = try await NativeChatInput.prepare(context: context, request: request)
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
    // Both caches must cover the same prefix; otherwise neither is reused. Only this request's own
    // partition is consulted (specs/orvlet-engine-cache-and-reasoning.md, "Prompt cache partitions").
    let partition = request.cachePartition
    let cacheable = input.text.mask == nil && input.image == nil && input.video == nil && input.audio == nil
    let mainSchedule = cacheable ? NativePromptSchedule.forModel(context.model, tokens: promptTokens.count) : nil
    let draftSchedule = cacheable ? NativePromptSchedule.forModel(draftContext.model, tokens: promptTokens.count) : nil
    let pairedAdmission = cacheable ? reuse.map {
      NativePromptReuse.beginPaired(main: $0, draft: draft.reuse, partition: partition)
    } : nil
    if cacheable, automaticCacheEligible, !parallelCandidates,
      let automaticCacheMain, let automaticCacheDraft, let reuse, let pairedAdmission {
      let restoredMain = await NativeAutomaticPromptCache.restore(context: automaticCacheMain, role: .main,
        partition: partition, admission: pairedAdmission.main, prompt: promptTokens,
        schedule: mainSchedule, reuse: reuse)
      let restoredDraft = await NativeAutomaticPromptCache.restore(context: automaticCacheDraft, role: .draft,
        partition: partition, admission: pairedAdmission.draft, prompt: promptTokens,
        schedule: draftSchedule, reuse: draft.reuse)
      if !restoredMain || !restoredDraft {
        _ = reuse.removeAdmittedEntry(partition, admission: pairedAdmission.main)
        _ = draft.reuse.removeAdmittedEntry(partition, admission: pairedAdmission.draft)
      }
    }
    var reused: NativePromptReuse.PairedPrefix? = cacheable ? reuse.flatMap {
      guard let pairedAdmission else { return nil }
      return NativePromptReuse.takePaired(main: $0, draft: draft.reuse, key: reuseKey, partition: partition, prompt: promptTokens,
        mainSchedule: mainSchedule, draftSchedule: draftSchedule, admission: pairedAdmission)
    } : nil
    var mainCache = try reused?.main ?? context.model.newCache(parameters: parameters)
    var draftCache = try reused?.draft ?? draftContext.model.newCache(parameters: parameters)
    let reusedTokens = reused?.tokens ?? 0
    // Paged speculation (row 1272): the taken prefix's full pages are the retained entry's own pages;
    // whatever the request holds beyond them at the end it owns, completed or not.
    paged?.recordReuse(tokens: reusedTokens, target: reused?.main ?? [], draft: reused?.draft ?? [])
    defer { paged?.recordFinal(target: mainCache, draft: draftCache) }
    let fed = reused.map { LMInput(tokens: MLXArray(promptTokens[$0.tokens...].map { Int32($0) })) } ?? input
    let samplingPipeline = NativeSamplingPipeline(parameters: parameters, promptTokens: promptTokens)
    NativePromptBoundary.requirePreparedLogitsFix()
    // Row 2157: a cold paired prefill may cut both schedules' tails evenly; a resumed pair keeps the
    // fixed schedules its kept halves were looked up with.
    let mainPrefillSchedule = NativePromptSchedule.prefill(mainSchedule, model: context.model,
      tokens: promptTokens.count, reused: reused != nil)
    let draftPrefillSchedule = NativePromptSchedule.prefill(draftSchedule, model: draftContext.model,
      tokens: promptTokens.count, reused: reused != nil)
    let mainBoundary = NativePromptBoundary(context.model, replay: reused?.mainBoundary, enabled: cacheable,
      schedule: mainPrefillSchedule, reusedPositions: reused?.tokens ?? 0)
    let draftBoundary = NativePromptBoundary(draftContext.model, replay: reused?.draftBoundary, enabled: cacheable,
      schedule: draftPrefillSchedule, reusedPositions: reused?.tokens ?? 0)
    // One depth snapshot per request; a running iterator's depth never changes (row 1347).
    let depth = draft.depth(seeded: request.sampling.seed != nil)
    if MLXRowExactQuantizedMatvec.qualifiedMaximumRows(on: context.model) < MLXRowExactQuantizedMatvec.maximumRows,
      !(context.model is MegakernelDecodeModel), !(context.model is MLXDecodeBatchModel) {
      _ = try? MLXRowExactQuantizedMatvec.install(on: context.model,
        rows: MLXRowExactQuantizedMatvec.maximumRows, maximumRows: 32)
    }
    let iterator: NativeSpeculativeIterator
    // Adaptive draft length (specs/orvlet-engine-gguf-performance-and-adaptive-draft.md): greedy,
    // cacheable requests of a draft loaded with a cut-off; it takes precedence over the parallel path.
    let adaptiveCutoff = cacheable && acceptsParallelCandidates(request) ? draft.cutoff : nil
    let verifyMainCache = NativeRowExactAttentionCache.wrapping(mainCache, active: false)
    if let adaptiveCutoff, let adaptive = try NativeAdaptiveDraftIterator.prepare(
      input: fed, mainModel: mainBoundary, draftModel: draftBoundary,
      mainCache: verifyMainCache, draftCache: draftCache, parameters: samplingPipeline.parameters,
      maximumDraftTokens: depth, cutoff: adaptiveCutoff, components: samplingPipeline.components) {
      for layer in verifyMainCache { (layer as? NativeRowExactAttentionCache)?.active = true }
      iterator = .adaptive(adaptive)
    } else if parallelCandidates, cacheable,
      NativeParallelDraftCandidateIterator.supportsSingleRowSimpleCaches(mainCache),
      NativeParallelDraftCandidateIterator.supportsSingleRowSimpleCaches(draftCache) {
      let candidateMainCache = mainCache.map { $0.copy() }
      let candidateDraftCache = draftCache.map { $0.copy() }
      if let candidateIterator = try NativeParallelDraftCandidateIterator.prepare(
        input: fed, mainModel: mainBoundary, draftModel: draftBoundary,
        mainCache: candidateMainCache, draftCache: candidateDraftCache,
        parameters: samplingPipeline.parameters, numDraftTokens: depth,
        components: samplingPipeline.components) {
        mainCache = candidateMainCache
        draftCache = candidateDraftCache
        reused = nil
        iterator = .parallel(candidateIterator)
      } else {
        let single = try SpeculativeTokenIterator(input: fed, mainModel: mainBoundary, draftModel: draftBoundary,
          mainCache: verifyMainCache, draftCache: draftCache, parameters: samplingPipeline.parameters,
          numDraftTokens: depth, components: samplingPipeline.components)
        for layer in verifyMainCache { (layer as? NativeRowExactAttentionCache)?.active = true }
        iterator = .single(single)
      }
    } else {
      let single = try SpeculativeTokenIterator(input: fed, mainModel: mainBoundary, draftModel: draftBoundary,
        mainCache: verifyMainCache, draftCache: draftCache, parameters: samplingPipeline.parameters,
        numDraftTokens: depth, components: samplingPipeline.components)
      for layer in verifyMainCache { (layer as? NativeRowExactAttentionCache)?.active = true }
      iterator = .single(single)
    }
    let stream: (events: AsyncStream<Generation>, producer: Task<Void, Never>)
    if request.needsToolProtocol {
      stream = NativeGuardedToolStreamTask.make(promptTokenCount: promptTokens.count,
        modelConfiguration: context.configuration, tokenizer: context.tokenizer, iterator: iterator, tools: tools)
    } else {
      stream = NativeSpeculativeRawTextTask.make(promptTokenCount: promptTokens.count, context: context, iterator: iterator)
    }
    let (events, producer) = stream
    // A plain text response also stops at the target model's declared stop strings, just like the
    // regular raw-token route. Explicit request stops stay authoritative and are never duplicated.
    let modelStops = request.needsToolProtocol ? [] : DedicatedMarkerCounter.textOnlyModelStopStrings(
      modelConfiguration: context.configuration, tokenizer: context.tokenizer
    ).sorted().filter { !request.stop.contains($0) }
    let stops = LocalStopSequences(request.stop + modelStops)
    return try await withTaskCancellationHandler {
      do {
        var text = "", calls: [LocalToolCall] = [], info: GenerateCompletionInfo?
        var stopped: String?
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
            guard text.utf8.count <= LocalAPIRequest.maximumResponseBytes else { throw outputError("The model response exceeds 4 MiB.") }
            await onSnapshot(stopped == nil ? stops.publishable(text) : text)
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
        draft.record(info.speculativeDecodingTelemetry)
        let finish = !calls.isEmpty ? "tool_calls" : stopped != nil ? "stop" : info.stopReason == .length ? "length" : "stop"
        let telemetry = info.speculativeDecodingTelemetry
        try? FileHandle.standardError.write(contentsOf: Data(("[orvlet-engine] request: \(promptTokens.count) prompt tokens"
          + " (\(reusedTokens) reused), draft accepted \(telemetry?.acceptedDraftTokenCount ?? 0)"
          + " of \(telemetry?.draftTokenCount ?? 0), \(info.generationTokenCount) output tokens\n").utf8))
        var completion = LocalChatCompletion(text: text, promptTokens: promptTokens.count,
          outputTokens: info.generationTokenCount, finishReason: finish, toolCalls: calls,
          stopSequence: calls.isEmpty ? stopped.flatMap { request.stop.contains($0) ? $0 : nil } : nil,
          cachedPromptTokens: reusedTokens)
        if let telemetry {
          completion.draftUsage = LocalDraftUsage(modelID: draft.id,
            acceptedTokens: telemetry.acceptedDraftTokenCount, rejectedTokens: telemetry.rejectedDraftTokenCount)
          paged?.recordVerification(accepted: telemetry.acceptedDraftTokenCount,
            rejected: telemetry.rejectedDraftTokenCount)
        }
        if let paged {
          paged.recordFinal(target: mainCache, draft: draftCache)
          completion.draftUsage?.paged = paged.usage
        }
        try request.validateCompletion(completion)
        if request.sampling.seed == nil {
          draft.recordDepthFeedback(depthUsed: depth, generatedTokens: info.generationTokenCount,
            generationSeconds: info.generateTime)
        }
        if cacheable, let mainRow = mainBoundary.captured, let draftRow = draftBoundary.captured,
          let reuse, let pairedAdmission {
          _ = NativePromptReuse.stagePaired(main: reuse, draft: draft.reuse, key: reuseKey,
            partition: partition, prompt: promptTokens, mainCache: mainCache, draftCache: draftCache,
            mainBoundary: mainRow, draftBoundary: draftRow, admission: pairedAdmission)
        }
        return completion
      } catch {
        producer.cancel(); await producer.value
        // A cancelled request (a client that hung up, or an editor suggestion the user typed over)
        // keeps the prompt prefix both models already evaluated, exactly as a completed one does: the
        // token loop has stopped, and staging rewinds both caches to this prompt. Without it the
        // next request of this partition repeats the whole two-model prefill. Other failures keep
        // nothing. The engine commits the stage under its clear-epoch checks
        // (specs/speculative-edits.md, "Cancellation").
        if error is CancellationError || Task.isCancelled {
          var staged = false
          if cacheable, let mainRow = mainBoundary.captured, let draftRow = draftBoundary.captured,
            let reuse, let pairedAdmission {
            staged = NativePromptReuse.stagePaired(main: reuse, draft: draft.reuse, key: reuseKey,
              partition: partition, prompt: promptTokens, mainCache: mainCache, draftCache: draftCache,
              mainBoundary: mainRow, draftBoundary: draftRow, admission: pairedAdmission)
          }
          // Counts only, never content (specs/orvlet-engine.md, "Lifecycle").
          FileHandle.standardError.write(Data(("[orvlet-engine] request cancelled: \(promptTokens.count) prompt tokens"
            + " (\(reusedTokens) reused), draft path stopped, prompt prefix \(staged ? "kept" : "not kept")\n").utf8))
        }
        throw error
      }
    } onCancel: { producer.cancel() }
  }

  private static func outputError(_ message: String) -> CoreFailure { .init(code: "provider_failure", message: message) }
}
