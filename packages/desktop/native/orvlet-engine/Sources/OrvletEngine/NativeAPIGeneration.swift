// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Philip John Basile. Licensed under the Apache License, Version 2.0.
// Modified for the Orvlet Engine: prompt-prefix reuse across requests, wider limits for agent
// clients, cached-token reporting, structured output and log-probabilities
// (specs/orvlet-engine-structured-output.md); image input (specs/orvlet-engine-vision.md).

import Foundation
import CryptoKit
import MLX
import MLXLMCommon
import MLXVLM

/// One external API turn. It produces tool proposals, never Tool.call effects.
/// The HTTP client owns execution and returns the correlated results later.
enum NativeAPIGeneration {
  /// The most a GGUF response may generate through the API.
  static let ggufResponseTokens = 32768

  // MARK: - #3370 Typed `invalid_tool_call` Finish-Reason Classification (Pure CPU)

  enum ToolCallParseOutcome: String, Sendable, Equatable {
    case none
    case valid
    case malformed
    case truncated
  }

  enum TypedFinishReason: String, Sendable, Equatable {
    case stop = "stop"
    case length = "length"
    case toolCalls = "tool_calls"
    case invalidToolCall = "invalid_tool_call"
    case toolCallInReasoning = "tool_call_in_reasoning"
  }

  /// Pure-CPU finish-reason classifier matching `toolFinishReason` (`#3370`,
  /// `specs/council-r3-wave-a3-planners-abi-and-cache-wal.md`): emits `invalid_tool_call` when tools
  /// were declared and a tool call was malformed or truncated, while preserving `tool_calls`, `stop`,
  /// and `length`.
  static func classifyToolFinishReason(
    toolsDeclared: Bool,
    outcome: ToolCallParseOutcome,
    reachedLengthLimit: Bool = false
  ) -> TypedFinishReason {
    if !toolsDeclared || outcome == .none {
      return reachedLengthLimit ? .length : .stop
    }
    switch outcome {
    case .valid:
      return .toolCalls
    case .malformed, .truncated:
      return .invalidToolCall
    case .none:
      return reachedLengthLimit ? .length : .stop
    }
  }

  /// Pure-CPU finish-reason classifier for native tool turns inspecting parsed `LocalToolCall` records
  /// and raw output tags (`<tool_call>`, `<function=`, `[TOOL_CALLS]`, `<|tool_call|>`, DSML) for
  /// malformed JSON arguments or truncated unclosed tool blocks (`#3370`).
  static func classifyNativeToolTurnFinishReason(
    toolsDeclared: Bool,
    parsedCalls: [LocalToolCall],
    rawOutput: String = "",
    rejectedByParser: Bool = false,
    reachedLengthLimit: Bool = false
  ) -> TypedFinishReason {
    guard toolsDeclared else {
      return reachedLengthLimit ? .length : .stop
    }
    if rejectedByParser {
      return .invalidToolCall
    }
    let hasUnclosedBlock = hasUnclosedOrDanglingToolBlock(in: rawOutput)
    if !parsedCalls.isEmpty {
      if hasUnclosedBlock {
        return .invalidToolCall
      }
      for call in parsedCalls {
        let trimmedName = call.name.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmedName.isEmpty,
              let data = call.arguments.data(using: .utf8),
              (try? JSONSerialization.jsonObject(with: data)) is [String: Any] else {
          return .invalidToolCall
        }
      }
      return .toolCalls
    }
    if hasUnclosedBlock || hasMalformedClosedToolSpanWithoutParsedCall(in: rawOutput) {
      return .invalidToolCall
    }
    return reachedLengthLimit ? .length : .stop
  }

  private static func hasUnclosedOrDanglingToolBlock(in raw: String) -> Bool {
    let pairs: [(open: String, close: String)] = [
      ("<tool_call>", "</tool_call>"),
      ("<function=", "</function>"),
      ("<\u{FF5C}DSML\u{FF5C}function_calls>", "</\u{FF5C}DSML\u{FF5C}function_calls>"),
      ("<|tool_call|>", "<|tool_call_end|>"),
    ]
    for (open, close) in pairs {
      let opens = raw.components(separatedBy: open).count - 1
      if opens > 0 {
        let closes = raw.components(separatedBy: close).count - 1
        if opens > closes { return true }
      }
    }
    if let range = raw.range(of: "[TOOL_CALLS]") {
      let tail = raw[range.upperBound...].trimmingCharacters(in: .whitespacesAndNewlines)
      if tail.isEmpty { return true }
      if tail.hasPrefix("[") && !tail.hasSuffix("]") { return true }
      if tail.hasPrefix("{") && !tail.hasSuffix("}") { return true }
    }
    return false
  }

  private static func hasMalformedClosedToolSpanWithoutParsedCall(in raw: String) -> Bool {
    raw.contains("<tool_call>")
      || raw.contains("<function=")
      || raw.contains("[TOOL_CALLS]")
      || raw.contains("<\u{FF5C}DSML\u{FF5C}function_calls>")
      || raw.contains("<|tool_call|>")
  }

  struct GGUFReasoningLimits {
    let maximumTokens: Int
    let budget: Int?
  }
  static func ggufReasoningLimits(_ request: LocalInferenceRequest) -> GGUFReasoningLimits {
    let thinking = request.thinking == true
    let reserve = thinking ? max(0, request.thinkingReserve ?? 0) : 0
    let budget = thinking ? NativeReasoningBudgetLoopProcessorRow1703.effectiveBudget(
      requestBudget: request.thinkingBudget, reserveBudget: reserve > 0 ? reserve : nil,
      startsInsideThinking: true, defaultBudget: nil) : nil
    return .init(maximumTokens: min((request.maxTokens ?? ggufResponseTokens) + reserve, ggufResponseTokens), budget: budget)
  }

  /// What cache warming did (specs/orvlet-engine-cache-and-reasoning.md, "Cache warming").
  struct WarmReceipt: Sendable, Equatable {
    let promptTokens: Int
    let cachedTokens: Int
    let keptTokens: Int
  }

  /// Binds `NativeDoryModel`'s effective loop count into the prompt reuse key so turns run at
  /// different `reasoning_effort` loop depths never reuse one another's KV caches.
  static func doryLoopKeySuffix(context: ModelContext) -> String {
    guard let dory = context.model as? NativeDoryModel else { return "" }
    let loops = min(
      max(1, NativeDoryLoopSelection.loops ?? dory.configuration.configuredLoops),
      dory.configuration.maximumLoops)
    return "/dory-loops:\(loops)"
  }

  /// Warms an MLX model's kept cache: renders the prompt as a chat request would, evaluates it (the
  /// iterator's creation prefills; no token is evaluated after it) and stages the cache.
  static func warm(context: ModelContext, request: LocalInferenceRequest, contextLimit: Int,
    reuse: NativePromptReuse, reuseKey: String, kvCacheConfiguration: KVCacheConfiguration? = nil,
    recurrentReuse: Bool = false, captureHidden: Bool = false,
    maxCheckpoints: Int = NativePromptCheckpointPolicy.defaultMaxCheckpoints) async throws -> WarmReceipt {
    guard !(context.model is NativeDreamDiffusionModel) else {
      throw CoreFailure(code: "unavailable_capability", message: "Dream / DiffuCoder bidirectional diffusion models keep no reusable KV prompt cache to warm.")
    }
    guard request.rawPrompt == nil else { throw CoreFailure(code: "invalid_input", message: "Raw prompts keep no cache to warm.") }
    guard !EngineImageInput.hasAudio(request) else {
      throw CoreFailure(code: "invalid_input", message: "Only text prompts can be warmed; audio prompts are not kept in a cache.")
    }
    let (input, _) = try await NativeChatInput.prepare(context: context, request: request)
    guard input.text.mask == nil, input.image == nil, input.video == nil, input.audio == nil else {
      throw CoreFailure(code: "invalid_input", message: "Only text prompts can be warmed.")
    }
    let promptTokens = input.text.tokens.asArray(Int.self)
    guard promptTokens.count < contextLimit else {
      throw CoreFailure(code: "invalid_input", message: "The prompt does not fit the loaded model's context.")
    }
    let reuseKey = reuseKey
      + NativeLongRoPEMode.keySuffix(context: context, promptTokens: promptTokens.count)
      + Self.doryLoopKeySuffix(context: context)
    let ropeAnnounced = NativeLongRoPEMode.announce(context: context, promptTokens: promptTokens.count)
    defer { if ropeAnnounced { NativeLongRoPEMode.release() } }
    let parameters = GenerateParameters(maxTokens: 1, kvCache: kvCacheConfiguration,
      temperature: 0, prefill: NativePromptBoundary.prefill)
    let partition = request.cachePartition
    let schedule = NativePromptSchedule.forModel(context.model, tokens: promptTokens.count)
    let admission = reuse.begin(partition: partition)
    let reused = reuse.take(admission: admission, key: reuseKey, partition: partition, prompt: promptTokens, schedule: schedule)
    let cache = try reused?.cache ?? context.model.newCache(parameters: parameters)
    let fed = reused.map { LMInput(tokens: MLXArray(promptTokens[$0.tokens...].map { Int32($0) })) } ?? input
    let structuralPin = NativePromptStructuralBoundary.detect(
      promptTokens: promptTokens, request: request, tokenizer: context.tokenizer,
      step: parameters.prefill.resolvedStepSize())
    let checkpointPolicy = NativePromptCheckpointPolicy(maxCheckpoints: maxCheckpoints, structuralPin: structuralPin)
    let recurrentAvailable = NativeRecurrentCheckpoints.recurrentLayers(cache) != nil
    let universalPlan = recurrentAvailable ? nil : NativeUniversalPromptCheckpoints.Plan.inspect(cache)
    let hasCheckpointedLeaves = recurrentAvailable || universalPlan != nil
    // Preserve the fixed cold grid on checkpointed models so `evenTail` never drops trailing checkpoints.
    let prefillSchedule = NativePromptSchedule.prefill(schedule, model: context.model, tokens: promptTokens.count,
      parameters: parameters.prefill, reused: reused != nil, preservesFixedGrid: hasCheckpointedLeaves)
    let recorder = recurrentAvailable ? recurrentRecorder(model: context.model, cache: cache, schedule: prefillSchedule,
      prefill: parameters.prefill, inherited: reused?.recurrent ?? [], policy: checkpointPolicy) : nil
    let universalRec = (recorder == nil && universalPlan != nil)
      ? universalRecorder(model: context.model, plan: universalPlan!, schedule: prefillSchedule,
        prefill: parameters.prefill, inherited: reused?.universal ?? [], policy: checkpointPolicy) : nil
    let boundary = NativePromptBoundary(context.model, replay: reused?.boundary, enabled: true,
      schedule: prefillSchedule, reusedPositions: reused?.tokens ?? 0, recurrent: recorder,
      universal: universalRec,
      resumedSchedule: reused?.resumedSchedule, emitHidden: captureHidden && recorder != nil,
      retainedHidden: reused.flatMap { prefix in prefix.mtpHidden.map { $0[0..., 0 ..< prefix.tokens, 0...] } })
    let pipeline = NativeSamplingPipeline(parameters: parameters, promptTokens: promptTokens, dry: nil)
    let forwardLatch = NativeForwardFailureLatch()
    _ = try NativeForwardFailureLatch.$current.withValue(forwardLatch) {
      try TokenIterator(input: fed, model: boundary, cache: cache, parameters: pipeline.parameters, components: pipeline.components)
    }
    try Task.checkCancellation()
    try forwardLatch.check()
    guard let row = boundary.captured else {
      throw CoreFailure(code: "unavailable_capability", message: "This model's prompt cannot be kept (its prefill has no reusable boundary).")
    }
    if let recorder {
      guard let kept = recorder.checkpoints, kept.rewindToEnd(cache) else {
        throw CoreFailure(code: "unavailable_capability", message: "This model's prompt cannot be kept (its recurrent state was not recorded).")
      }
      _ = reuse.stage(admission: admission, key: reuseKey, partition: partition, prompt: promptTokens, cache: cache,
        boundary: row, recurrent: kept, mtpHidden: retainedMTPHidden(boundary, prompt: promptTokens))
    } else if let universalRec {
      guard let kept = universalRec.checkpoints, kept.rewindToEnd(cache) else {
        throw CoreFailure(code: "unavailable_capability", message: "This model's prompt cannot be kept (its checkpoint state was not recorded).")
      }
      _ = reuse.stage(admission: admission, key: reuseKey, partition: partition, prompt: promptTokens, cache: cache,
        boundary: row, universal: kept)
    } else {
      _ = reuse.stage(admission: admission, key: reuseKey, partition: partition, prompt: promptTokens, cache: cache, boundary: row)
    }
    return WarmReceipt(promptTokens: promptTokens.count, cachedTokens: reused?.tokens ?? 0, keptTokens: promptTokens.count)
  }

  /// Row 2978: the hidden rows to keep with a staged prompt for an MTP prime, bounded by the
  /// reuse plan's lease (specs/orvlet-engine-mtp-speculation.md, "Prompt reuse for speculative
  /// turns"). Over the cap the entry is kept without them: an MTP turn then runs cold while a
  /// plain turn still reuses the prompt.
  static func retainedMTPHidden(_ boundary: NativePromptBoundary, prompt: [Int],
    leaseBytes: Int = NativeMTPPromptReusePlan.leaseBytes()) -> MLXArray? {
    guard let hidden = boundary.capturedHidden, hidden.ndim == 3, hidden.dim(1) == prompt.count,
      !prompt.isEmpty else { return nil }
    let elementBytes = hidden.nbytes / max(1, hidden.dim(1) * hidden.dim(2))
    let decision = NativeMTPPromptReusePlan.make(prompt: prompt, keptPrefix: prompt,
      hiddenSize: hidden.dim(2), elementBytes: elementBytes, leaseBytes: leaseBytes)
    if case .reuse(let plan) = decision, plan.prefixTokens == prompt.count { return hidden }
    return nil
  }

  /// The recurrent checkpoint recorder of a qualified hybrid cache on the boundary's own fixed
  /// schedule (specs/native-sampling-cache-qualification.md, "Qualified hybrid prompt reuse"); nil for
  /// ordinary caches, other layouts and models whose prompt the boundary does not prepare itself.
  static func recurrentRecorder(model: any LanguageModel, cache: [KVCache], schedule: NativePromptSchedule?,
    prefill: PrefillParameters, inherited: [NativeRecurrentCheckpoints.Checkpoint],
    policy: NativePromptCheckpointPolicy = NativePromptCheckpointPolicy()) -> NativeRecurrentCheckpointRecorder? {
    guard let schedule, NativePromptSchedule.preparesItself(model),
      let layers = NativeRecurrentCheckpoints.recurrentLayers(cache) else { return nil }
    return NativeRecurrentCheckpointRecorder(layers: layers, schedule: schedule, step: prefill.resolvedStepSize(),
      inherited: inherited, policy: policy)
  }

  /// Universal leaf-checkpoint recorder for any model with bounded/recurrent `.snapshot` leaves
  /// (Inkling-2, Gemma 3/4, gpt-oss, Flint, GLM-5-Next, Naive N0.5, DeepSeek V4, Dory, etc.).
  static func universalRecorder(model: any LanguageModel, plan: NativeUniversalPromptCheckpoints.Plan,
    schedule: NativePromptSchedule?, prefill: PrefillParameters,
    inherited: [NativeUniversalPromptCheckpoints.Checkpoint],
    policy: NativePromptCheckpointPolicy = NativePromptCheckpointPolicy()) -> NativeUniversalCheckpointRecorder? {
    guard let schedule, NativePromptSchedule.preparesItself(model) else { return nil }
    return NativeUniversalCheckpointRecorder(plan: plan, schedule: schedule, step: prefill.resolvedStepSize(),
      policy: policy, inherited: inherited)
  }

  /// Warms a GGUF model's rolling prompt cache: the prompt is evaluated into the kept context and
  /// nothing is generated.
  static func warm(model: NativeGGUFModel, request: LocalInferenceRequest, contextLimit: Int, prefillChunk: Int?) async throws -> WarmReceipt {
    guard request.rawPrompt == nil else { throw CoreFailure(code: "invalid_input", message: "Raw prompts keep no cache to warm.") }
    if request.thinking == true, !model.supportsThinking {
      throw CoreFailure(code: "unavailable_capability", message: "This GGUF's chat template does not support thinking.")
    }
    var body = try NativeChatInput.ggufBody(request, rawToolResults: model.passesRawToolResults, onyx: model.isOnyx, harmony: model.isHarmony)
    var sampling = ggufSampling(request.sampling)
    sampling["partition"] = request.cachePartition.id
    sampling["keep_cache"] = true
    sampling["prefill_only"] = true
    if let prefillChunk { sampling["prefill_chunk"] = prefillChunk }
    body["sampling"] = sampling
    body["enable_thinking"] = request.thinking == true
    if request.thinking == false { body["force_thinking_off"] = true }
    let encoded = try NativeChatInput.encodeGGUFRequestJSON(body, orderedTools: request.enabledTools)
    let result = try await model.generateChat(request: encoded, contextTokens: contextLimit,
      maximumTokens: 1, temperature: 0, onSnapshot: { _ in })
    guard result.usage.outputTokens == 0, let kept = model.keptTokens else {
      throw CoreFailure(code: "provider_failure", message: "The GGUF prompt was not kept.")
    }
    return WarmReceipt(promptTokens: result.usage.promptTokens, cachedTokens: result.usage.cachedTokens, keptTokens: kept)
  }

  static func generate(context: ModelContext, request: LocalInferenceRequest, contextLimit: Int,
    modelIdentity: String? = nil,
    sessionDraftHead: NativeSessionDraftHeadBinding? = nil,
    reuse: NativePromptReuse? = nil, reuseKey: String = "",
    sharedReuse: NativePromptReuse? = nil,
    sharedCacheReserve: (@Sendable (Int, UInt64) throws -> NativeMemoryLease)? = nil,
    kvCacheConfiguration: KVCacheConfiguration? = nil,
    defaultThinkingBudget: Int? = nil,
    automaticCache: NativeAutomaticPromptCache.Context? = nil,
    automaticCacheEligible: Bool = false,
    promptLookup: Bool = false,
    explicitPromptLookup: Bool = false,
    promptLookupTokens: Int = NativePromptLookupIterator.maximumProposalTokens,
    recurrentReuse: Bool = false,
    captureHidden: Bool = false,
    maxCheckpoints: Int = NativePromptCheckpointPolicy.defaultMaxCheckpoints,
    fimPrefixCache: NativeHybridFIMPrefixCache? = nil,
    vocabulary: StructuredOutputVocabulary? = nil,
    onPromptProgress: (@Sendable (LocalPromptProgress) -> Void)? = nil,
    onPrepared: (@Sendable (String) async -> Void)? = nil,
    onKVPrecision: (@Sendable (NativeKVPrecisionObservation?) async -> Void)? = nil,
    onLogprobs: (@Sendable ([LocalTokenLogprob]) async -> Void)? = nil,
    onReasoning: (@Sendable (String) async -> Void)? = nil,
    onSnapshot: @escaping @Sendable (String) async -> Void) async throws -> LocalChatCompletion {
    guard request.rawPrompt == nil || !EngineImageInput.hasAudio(request) else {
      throw CoreFailure(code: "invalid_input", message: "Audio input is supported only in chat-completion user messages, not raw prompts.")
    }
    if request.qualificationInputTokenIDs != nil {
      guard request.qualificationTokenIDsRequested, request.rawPrompt == "",
        request.messages.isEmpty, !request.needsToolProtocol, request.thinking != true,
        request.controls.isEmpty, request.responseFormat == nil, request.logprobs == nil else {
        throw CoreFailure(code: "unavailable_capability", message: "Literal input requires the owned serial raw qualification route.")
      }
    }
    // A gpt-oss model's chat output is parsed by channel (specs/orvlet-engine-harmony-and-tokenizer-repairs.md).
    let harmony = request.rawPrompt == nil && request.qualificationInputTokenIDs == nil
      && HarmonyPrompt.applies(toolCallFormat: context.configuration.toolCallFormat, modelType: nil)
    if harmony, request.responseFormat != nil {
      // A token mask from the first token would forbid the Harmony message header.
      throw CoreFailure(code: "unavailable_capability", message: "Structured output is not available for Harmony (gpt-oss) models on the MLX backend.")
    }
    if harmony, EngineControlledGeneration.handles(request) {
      // That loop returns raw text, which would carry the Harmony message frames.
      throw CoreFailure(code: "unavailable_capability", message: "logit_bias, banned_strings and token_healing are not available for Harmony (gpt-oss) chats on the MLX backend.")
    }
    // Dream / DiffuCoder denoises a full bidirectional canvas iteratively, so single-step
    // autoregressive controls are refused before EngineControlledGeneration can intercept them
    // (specs/orvlet-engine-dream-diffusion-row-2988.md, section 5).
    if context.model is NativeDreamDiffusionModel {
      try NativeDreamDiffusionIterator.refuseUnsupported(request)
    }
    if EngineControlledGeneration.handles(request) {
      return try await EngineControlledGeneration.generate(context: context, request: request, contextLimit: contextLimit,
        kvCacheConfiguration: kvCacheConfiguration,
        onPromptProgress: onPromptProgress, onSnapshot: onSnapshot)
    }
    // Clover's block LowConfidence denoiser previews whole blocks per pass, so the
    // single-step constrained routes are refused with a reason
    // (specs/orvlet-engine-clover-moe.md, "Refusals").
    if context.model is NativeCloverMoeModel {
      try NativeCloverBlockIterator.refuseUnsupported(request)
    }
    // Thinking is off unless the request asks for it (specs/orvlet-engine-cache-and-reasoning.md).
    let thinking = request.thinking == true
    let harmonyReasoning = LockedBox("")
    // The one chat-input conversion (NativeChatInput), shared with the token utilities and drafts.
    let tools: [[String: any Sendable]]
    let input: LMInput
    let started = ContinuousClock.now
    let stages = request.stageClocks
    stages?.requestStarted(started)
    if let ids = request.qualificationInputTokenIDs {
      tools = []
      input = LMInput(tokens: MLXArray(try NativeQualificationInput.validated(ids, maxTokens: request.maxTokens ?? 1).map { Int32($0) }))
    } else if let fim = request.fimPrompt {
      // Structured Fill-in-the-Middle (`/v1/fim/completions`, `specs/orvlet-engine-wisp21-eagle3.md`):
      // neutralize untrusted prefix/suffix and assemble exact SPM or PSM token IDs.
      let dialect = NativeFIMTokenizerDialect.infer(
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
      // A raw completion (`/v1/completions`): the prompt as sent, no chat template. Special tokens in
      // it are parsed and the tokenizer adds its beginning-of-sequence token, as `/tokenize` with
      // `add_special: true` does (specs/orvlet-engine-runtime-parity.md, "Raw completions").
      let ids = context.tokenizer.encode(text: raw, addSpecialTokens: true)
      guard !ids.isEmpty else { throw CoreFailure(code: "invalid_input", message: "The prompt has no tokens.") }
      tools = []
      input = LMInput(tokens: MLXArray(ids.map { Int32($0) }))
    } else {
      let (processed, chatTools) = try await NativeChatInput.prepare(context: context, request: request)
      tools = chatTools
      let audios = request.messages.flatMap(\.audios)
      if let audio = audios.first {
        input = try EngineAudioInput.preparedInput(processed, audio: audio, tokenizer: context.tokenizer)
      } else {
        input = processed
      }
    }
    let dreamDefaults: NativeDreamGenerationDefaults? = {
      guard context.model is NativeDreamDiffusionModel else { return nil }
      if case .directory(let url) = context.configuration.id {
        return NativeDreamGenerationDefaults.load(directory: url)
      }
      return .default
    }()
    let requestedMaxTokens: Int? = {
      if let dreamDefaults {
        return NativeDreamDiffusionSchedule.defaultCanvasLength(
          requestedMaxTokens: request.maxTokens,
          promptTokens: input.text.tokens.size,
          contextTokens: contextLimit,
          defaultSteps: dreamDefaults.steps)
      }
      guard thinking, let reserve = request.thinkingReserve, reserve > 0, let maxTok = request.maxTokens else {
        return request.maxTokens
      }
      let available = max(1, contextLimit - input.text.tokens.size)
      return min(available, maxTok + reserve)
    }()
    let maximumTokens = try LocalAPIRequest.outputTokens(requested: requestedMaxTokens,
      promptTokens: input.text.tokens.size, contextTokens: contextLimit, requiresFullContext: request.requiresFullContext)
    if let onPrepared {
      await onPrepared(context.tokenizer.decode(tokenIds: input.text.tokens.asArray(Int.self), skipSpecialTokens: false))
      try Task.checkCancellation()
    }
    let sampling = request.sampling
    // Prompt progress (`return_progress`): the runtime reports each prefill chunk of the positions it
    // feeds; the kept cache's positions are added so `processed` and `total` cover the whole prompt.
    let reusedPositions = LockedBox(0)
    var prefill = NativePromptBoundary.prefill
    let sharedEligible = sharedReuse != nil && sharedCacheReserve != nil
      && context.model is MLXDecodeBatchModel && EngineCallerScope.current == nil
      && request.cachePartition != .default && request.rawPrompt == nil
      && input.text.mask == nil && input.image == nil && input.video == nil && input.audio == nil
      && kvCacheConfiguration == nil
    if sharedEligible {
      prefill.stepSize = min(prefill.resolvedStepSize(), NativePromptSchedule.sharedBatchMaximumChunk)
      prefill.chunking = .remainder
    }
    if let onPromptProgress {
      let clock = ContinuousClock.now
      prefill.progress = { done, total in
        let reused = reusedPositions.value
        let elapsed = clock.duration(to: .now).components
        onPromptProgress(LocalPromptProgress(processed: reused + done, total: reused + total, cached: reused,
          elapsedMs: Int(elapsed.seconds * 1000 + elapsed.attoseconds / 1_000_000_000_000_000)))
      }
    }
    // Batch-invariant loads (row 1691): sampling draws from the counter-based generator (the
    // iterator's own sampler is greedy over its perturbed logits) and no prompt is reused.
    let batchInvariant = (context.model as? MLXDecodeBatchModel)?.batchInvariant == true
    let requestedTemperature = Float(request.temperature ?? 0.7)
    let counterSampling = batchInvariant && requestedTemperature > 0
    let parameters = GenerateParameters(
      maxTokens: maximumTokens, kvCache: kvCacheConfiguration, temperature: counterSampling ? 0 : requestedTemperature,
      topP: Float(sampling.topP ?? 1), topK: sampling.topK ?? 0, minP: Float(sampling.minP ?? 0),
      repetitionPenalty: sampling.repetitionPenalty.map { Float($0) },
      presencePenalty: sampling.presencePenalty.map { Float($0) },
      frequencyPenalty: sampling.frequencyPenalty.map { Float($0) },
      prefill: prefill, seed: sampling.seed)
    // Reuse the key/value cache of the previous request for the prefix this prompt shares with
    // it (specs/orvlet-engine.md, "Prompt reuse"). Media and explicit masks never reuse.
    let promptTokens = input.text.tokens.asArray(Int.self)
    // LongRoPE models (Phi) and looped Dory models bind their effective mode into the reuse key.
    let reuseKey = reuseKey
      + NativeLongRoPEMode.keySuffix(context: context, promptTokens: promptTokens.count)
      + Self.doryLoopKeySuffix(context: context)
      + (request.fimPrompt?.cacheKeySuffix ?? "")
    let ropeAnnounced = NativeLongRoPEMode.announce(context: context, promptTokens: promptTokens.count)
    defer { if ropeAnnounced { NativeLongRoPEMode.release() } }
    // Tool calls are constrained while they are generated, for supported families
    // (specs/orvlet-engine-structured-output.md, "Constrained tool calls on MLX"); nil: validation only.
    let toolGrammar = ToolCallConstraint.makeReporting(context: context, request: request, vocabulary: vocabulary,
      promptTokens: promptTokens, control: EngineReasoningControl.current)
    let toolConstraint = toolGrammar.processor
    // Recall (row 1702): this model's tokenizer partition, fingerprinted from its tokenizer files. A
    // model with a different tokenizer gets its own partition; a refused partition only turns
    // Recall off for the request.
    let recallStore: NativeRecallStoreRow1702? = NativeRecallServiceRow1702.active.flatMap { service in
      let directory: URL? = if case .directory(let url) = context.configuration.id { url } else { nil }
      // The declared size comes first so a tool or JSON request (which carries a vocabulary) lands in
      // the same partition as a plain request on the same model.
      let size = NativeRecallTokenizerIdentity.declaredVocabularySize(directory) ?? vocabulary?.count ?? 0
      let identity = service.identity(key: "\(context.configuration.name)|\(directory?.path ?? "")|\(size)") {
        NativeRecallTokenizerIdentity.forModel(directory: directory, vocabularySize: size, modelID: context.configuration.name) {
          context.tokenizer.decode(tokenIds: [$0], skipSpecialTokens: false)
        }
      }
      return service.store(for: identity)
    }
    let recallProposal: (draft: [Int32], band: Int, probing: Bool, matchLength: Int)? = {
      // A parallel-batch profile pauses lookup speculation (specs/orvlet-engine-mlx-continuous-batching-v153-row-678.md):
      // its multi-token verify forwards would run alone between the shared decode steps.
      guard !(context.model is MLXDecodeBatchModel),
        !(context.model is NativeDreamDiffusionModel),
        !(context.model is NativeCloverMoeModel) else { return nil }
      guard let recallStore, !harmony, toolConstraint == nil, request.prediction == nil,
        input.text.mask == nil, input.image == nil, input.video == nil, input.audio == nil else { return nil }
      return recallStore.propose(streamID: request.cachePartition.id, round: 1, context: promptTokens.map(Int32.init),
        maxDraft: max(1, min(maximumTokens ?? 256, 512)))
    }()
    // Row 2265: a Dory request at two or more loops drafts with one loop and verifies at its own loop
    // count. Opt-in with ORVLET_DORY_SPECULATION=1: in bf16 the batched verify is not token-identical to plain decoding.
    let dorySpeculationLoops: Int? = {
      guard context.model is NativeDoryModel, let loops = NativeDoryLoopSelection.loops,
        ProcessInfo.processInfo.environment["ORVLET_DORY_SPECULATION"] == "1", !harmony,
        toolConstraint == nil, input.text.mask == nil, input.image == nil, input.video == nil,
        input.audio == nil, NativeDorySpeculationIterator.accepts(request, verifyLoops: loops) else { return nil }
      return loops
    }()
    let promptLookupIndex: PromptLookupDraftIndex? = {
      guard dorySpeculationLoops == nil, (promptLookup || recallProposal != nil), !harmony, toolConstraint == nil,
        NativePromptLookupIterator.accepts(request), input.text.mask == nil,
        input.image == nil, input.video == nil, input.audio == nil,
        !(context.model is NativeCloverMoeModel),
        !(context.model is NativeDreamDiffusionModel) else { return nil }
      guard let cache = try? context.model.newCache(parameters: parameters),
        cache.allSatisfy({ $0.isTrimmable }) else { return nil }
      let predicted = request.prediction.map { context.tokenizer.encode(text: $0, addSpecialTokens: false) }
        // The stored continuation is verified as an original-text prediction; it starts with the
        // matched prompt tail so the verifier's suffix lookup lands on it.
        ?? recallProposal.map { proposal in
          (promptTokens.suffix(proposal.matchLength) + proposal.draft.map(Int.init)).map { $0 } } ?? []
      let index = PromptLookupDraftIndex(history: promptTokens, prediction: predicted)
      let keepForTurn = explicitPromptLookup && promptTokens.count >= PromptLookupDraftIndex.minimumMatchTokens * 2
      return !keepForTurn && predicted.isEmpty && index.lookup(maximum: 1) == nil ? nil : index
    }()
    let activeSessionDraftTarget: (target: NativeDraftHeadTarget, binding: NativeSessionDraftHeadBinding)? = {
      guard dorySpeculationLoops == nil, promptLookupIndex == nil,
        let binding = sessionDraftHead,
        NativeDraftHeadSelfTraining.shared.enabled,
        !harmony, toolConstraint == nil,
        NativeDraftHeadIterator.accepts(request),
        input.text.mask == nil, input.image == nil, input.video == nil, input.audio == nil,
        kvCacheConfiguration == nil, !(context.model is MLXDecodeBatchModel),
        !(context.model is NativeDreamDiffusionModel),
        let target = try? NativeDraftHeadTarget(model: context.model, stopTokens: context.configuration.eosTokenIds),
        target.hiddenSize == binding.hiddenSize, target.vocabularySize == binding.vocabularySize else { return nil }
      guard let probeCache = try? context.model.newCache(parameters: parameters),
        binding.verification == .exact || probeCache.allSatisfy({ $0.isTrimmable }) else { return nil }
      return (target, binding)
    }()
    let useSessionDraftHead = activeSessionDraftTarget != nil
    let usePromptLookup = promptLookupIndex.map { _ in true } ?? (dorySpeculationLoops != nil) || useSessionDraftHead
    // Only this request's own partition is consulted (specs/orvlet-engine-cache-and-reasoning.md).
    let partition = request.cachePartition
    // Raw completions neither use nor touch the kept prompt cache: each prefills its own prompt, and
    // an editor's ghost text never evicts an agent's kept cache (specs/orvlet-engine-runtime-parity.md).
    let raw = request.rawPrompt != nil || request.fimPrompt != nil
    // Clover's block machine prefills its own recurrent caches; it keeps no reusable prompt
    // boundary, so a kept prefix is never claimed for it (specs/orvlet-engine-clover-moe.md).
    // Row 2437: a Gemma 4 image turn keeps its language-model prefix too, keyed by the digests of
    // the images the kept prompt covers, so appending an image reuses every earlier image's KV.
    let media = Self.mediaDigests(request)
    let mediaEnd = (context.model as? Gemma4).flatMap { model in
      promptTokens.lastIndex(of: model.config.imageTokenId).map { $0 + 1 }
    } ?? 0
    let mediaReuse = input.image != nil && input.video == nil && input.audio == nil && mediaEnd > 0
      && context.model is Gemma4
      && (input.text.mask.map { $0.asArray(Int.self).allSatisfy { $0 == 1 } } ?? true)
    let cacheable = !batchInvariant && !raw && !(context.model is NativeCloverMoeModel)
      && !(context.model is NativeDreamDiffusionModel)
      && (mediaReuse || (input.text.mask == nil && input.image == nil && input.video == nil
        && input.audio == nil))
    let mediaKey = mediaReuse ? media : []
    // Media-bearing Gemma 4 turns keep schedule == nil (row 2437/2530); pure text turns get the fixed schedule.
    let schedule = cacheable && !mediaReuse ? NativePromptSchedule.forModel(context.model, tokens: promptTokens.count, prefill: prefill) : nil
    let admission = cacheable && !usePromptLookup ? reuse?.begin(partition: partition) : nil
    let batchAdmission = cacheable && !usePromptLookup && sharedEligible
      ? sharedReuse?.beginBatch(partition: partition, ownerLocal: true) : nil
    defer { if let batchAdmission { sharedReuse?.finishBatch(batchAdmission) } }
    // Row 2530: an image turn has no text prefill schedule (its suffix goes through the model's own
    // media prepare), so only a text turn needs one to resume from the SSD snapshot.
    if cacheable, automaticCacheEligible, let automaticCache, let reuse, let admission, schedule != nil || mediaReuse {
      await NativeAutomaticPromptCache.restore(context: automaticCache, role: .main, partition: partition,
        admission: admission, prompt: promptTokens, schedule: schedule, reuse: reuse, media: mediaKey)
    }
    let reused: NativePromptReuse.Prefix?
    if let batchAdmission, let sharedReuse {
      reused = sharedReuse.takeBatch(admission: batchAdmission, key: reuseKey, prompt: promptTokens, schedule: schedule)
    } else if let admission, let reuse {
      reused = reuse.take(admission: admission, key: reuseKey, partition: partition, prompt: promptTokens,
        schedule: schedule, media: mediaKey)
    } else { reused = nil }
    if !cacheable && !raw { reuse?.clear(partition) }
    var fimStage: (boundary: NativeHybridFIMPrefillBoundary, admission: NativeHybridFIMPrefixCache.Admission)?
    var fimReusedTokens = 0
    let cache: [KVCache]
    let fed: LMInput
    if raw, !batchInvariant, !usePromptLookup, recurrentReuse, let fimPrefixCache,
      input.text.mask == nil, input.image == nil, input.video == nil, input.audio == nil,
      !(context.model is MLXDecodeBatchModel),
      !(context.model is NativeCloverMoeModel),
      !(context.model is NativeDreamDiffusionModel)
    {
      let fimAdmission = fimPrefixCache.begin()
      let taken = fimPrefixCache.take(
        admission: fimAdmission, key: reuseKey, promptTokens: promptTokens, requireHidden: false)
      let candidateCache = try taken?.cache ?? context.model.newCache(parameters: parameters)
      if let layers = taken?.recurrentLayers ?? NativeRecurrentCheckpoints.recurrentLayers(candidateCache) {
        cache = candidateCache
        fimReusedTokens = taken?.reusedTokens ?? 0
        fed = fimReusedTokens > 0
          ? LMInput(tokens: MLXArray(promptTokens[fimReusedTokens...].map { Int32($0) }))
          : input
        let pinned = NativeHybridFIMPrefixCache.detectPinnedBoundary(
          promptTokens: promptTokens, tokenizer: context.tokenizer)
        let fimBoundary = NativeHybridFIMPrefillBoundary(
          context.model,
          promptTokens: promptTokens,
          recurrentLayers: layers,
          reusedPositions: fimReusedTokens,
          anchorStride: fimPrefixCache.anchorStride,
          maxAnchors: fimPrefixCache.maxAnchors,
          pinnedPosition: pinned,
          inheritedAnchors: taken?.inheritedAnchors ?? [],
          emitHidden: captureHidden,
          keepEmitting: false,
          requiresSharedKV: false,
          retainedHidden: taken?.retainedHidden
        )
        fimStage = (fimBoundary, fimAdmission)
      } else {
        fimPrefixCache.discardRunning()
        cache = candidateCache
        fed = input
      }
    } else {
      cache = try reused?.cache ?? context.model.newCache(parameters: parameters)
      fed = reused.map { Self.resumedInput($0, input: input, promptTokens: promptTokens) } ?? input
    }
    let retireBatchRow = (context.model as? MLXDecodeBatchModel)?.retireHandler(cache: cache)
    defer { retireBatchRow?() }
    let effectiveReusedTokens = fimReusedTokens > 0 ? fimReusedTokens : (reused?.tokens ?? 0)
    reusedPositions.value = effectiveReusedTokens
    // The first report says what the kept cache covers (0 when nothing is reused).
    onPromptProgress?(LocalPromptProgress(processed: effectiveReusedTokens, total: promptTokens.count,
      cached: effectiveReusedTokens, elapsedMs: 0))
    // Capability-driven universal checkpointing: inspect concrete cache leaves rather than a
    // model-family allowlist, and disable `evenTail` re-cutting when checkpointed leaves exist so
    // trailing complete grid boundaries are never dropped on cold misses.
    let canCheckpoint = cacheable && !usePromptLookup && admission != nil && batchAdmission == nil && reuse != nil
    let recurrentAvailable = canCheckpoint && NativeRecurrentCheckpoints.recurrentLayers(cache) != nil
    let universalPlan = (canCheckpoint && !recurrentAvailable)
      ? NativeUniversalPromptCheckpoints.Plan.inspect(cache) : nil
    let hasCheckpointedLeaves = recurrentAvailable || universalPlan != nil
    let prefillSchedule = NativePromptSchedule.prefill(schedule, model: context.model, tokens: promptTokens.count,
      parameters: prefill, reused: reused != nil, preservesFixedGrid: hasCheckpointedLeaves)
    let structuralPin = hasCheckpointedLeaves
      ? NativePromptStructuralBoundary.detect(
        promptTokens: promptTokens, request: request, tokenizer: context.tokenizer, step: prefill.resolvedStepSize())
      : nil
    let checkpointPolicy = NativePromptCheckpointPolicy(maxCheckpoints: maxCheckpoints, structuralPin: structuralPin)
    let recorder = recurrentAvailable
      ? recurrentRecorder(model: context.model, cache: cache, schedule: prefillSchedule, prefill: prefill,
        inherited: reused?.recurrent ?? [], policy: checkpointPolicy) : nil
    let universalRec = (recorder == nil && universalPlan != nil)
      ? universalRecorder(model: context.model, plan: universalPlan!, schedule: prefillSchedule, prefill: prefill,
        inherited: reused?.universal ?? [], policy: checkpointPolicy) : nil
    let boundary = NativePromptBoundary(context.model, replay: reused?.boundary, enabled: cacheable,
      schedule: prefillSchedule, reusedPositions: reused?.tokens ?? 0, recurrent: recorder,
      universal: universalRec,
      resumedSchedule: reused?.resumedSchedule, emitHidden: captureHidden && recorder != nil,
      retainedHidden: reused.flatMap { prefix in prefix.mtpHidden.map { $0[0..., 0 ..< prefix.tokens, 0...] } })
    let iteratorModel: any LanguageModel = fimStage?.boundary ?? boundary
    let processor = try tokenProcessor(context: context, request: request, vocabulary: vocabulary,
      promptTokens: promptTokens)
    // Thinking: split the reasoning from the answer, and let the control route end it early.
    // On forced thinking-off turns for always-on models, arm an immediate closing processor and
    // discard any residual thought tags so thinking stays suppressed even if the model reopens it.
    let control = EngineReasoningControl.current
    let forcedThinkingOff = NativeChatInput.usesForcedThinkingOff(configuration: context.configuration, request: request)
    let reasoningConfig = thinking ? context.configuration.reasoningConfig : nil
    let forcedOffReasoningConfig = forcedThinkingOff && !harmony ? context.configuration.reasoningConfig : nil
    let reasoningProcessor: ReasoningControlProcessor? = if let reasoningConfig {
      ReasoningControlProcessor.make(reasoning: reasoningConfig, tokenizer: context.tokenizer, promptTokens: promptTokens, control: control)
    } else if let forcedOffReasoningConfig {
      ReasoningControlProcessor.make(reasoning: forcedOffReasoningConfig, tokenizer: context.tokenizer, promptTokens: promptTokens, control: nil, forceImmediately: true)
    } else {
      nil
    }
    control?.begin(thinking: thinking, armed: request.reasoningControl && reasoningConfig != nil && reasoningProcessor != nil)
    var splitter = (reasoningConfig ?? forcedOffReasoningConfig).map {
      ReasoningTextSplitter(start: $0.startDelimiter, end: $0.endDelimiter, startsInside: reasoningProcessor?.inside ?? false)
    }
    // A dedicated end-of-reasoning token is recognised only by its id on the ordinary token loop
    // (row 1694): the same text written with ordinary tokens stays reasoning.
    let endCounter = !usePromptLookup ? (reasoningConfig ?? forcedOffReasoningConfig).flatMap {
      DedicatedMarkerCounter.dedicatedID($0.endDelimiter, tokenizer: context.tokenizer).map(DedicatedMarkerCounter.init)
    } : nil
    if let endCounter { splitter?.sampledEnds = { endCounter.count } }
    // Muse Glimmer: the Onyx answer-frame header after a reasoning frame is never answer text.
    var onyxFilter = !request.needsToolProtocol && OnyxPrompt.applies(toolCallFormat: context.configuration.toolCallFormat)
      ? OnyxAnswerFilter() : nil
    // Command A / North-Mini-Code (`<|START_TEXT|>`/`<|END_TEXT|>`) and OVHai Olala
    // (`<|channel_start|>final<|content|>`/`<|channel_end|>`): strip answer-channel wrappers.
    var cohereTextFilter: CohereTextMarkerFilter? = request.rawPrompt == nil && request.qualificationInputTokenIDs == nil
      ? CohereTextMarkerFilter.forTokenizer(context.tokenizer) : nil
    // Gemma 4 with thinking off: channel spans are never answer text.
    var channelFilter = !thinking && !harmony && ChannelSpanFilter.applies(toolCallFormat: context.configuration.toolCallFormat)
      ? ChannelSpanFilter() : nil
    let channelCounter = !usePromptLookup && channelFilter != nil
      ? DedicatedMarkerCounter.dedicatedID(ChannelSpanFilter.start, tokenizer: context.tokenizer).map(DedicatedMarkerCounter.init)
      : nil
    if let channelCounter { channelFilter?.sampledStarts = { channelCounter.count } }
    let deepseekDSML = request.rawPrompt == nil && request.qualificationInputTokenIDs == nil
      && DeepSeekV41Chat.usesDSMLToolParser(configuration: context.configuration, tokenizer: context.tokenizer)
    let inkling2Stream = request.rawPrompt == nil && request.qualificationInputTokenIDs == nil
      && Inkling2Chat.usesInklingStreamParser(configuration: context.configuration, tokenizer: context.tokenizer)
    var inklingTextFilter: Inkling2TextMarkerFilter? = !request.needsToolProtocol && inkling2Stream
      ? Inkling2TextMarkerFilter(trackThinking: thinking) : nil
    let toolOpenerCounter = !usePromptLookup && !harmony && !deepseekDSML && !inkling2Stream && request.needsToolProtocol
      && !(context.model is NativeDreamDiffusionModel) && !(context.model is NativeCloverMoeModel)
      ? DedicatedMarkerCounter.dedicatedToolOpenerID(toolCallFormat: context.configuration.toolCallFormat, tokenizer: context.tokenizer).map(DedicatedMarkerCounter.init)
      : nil
    let dry = NativeDRYSettings(request.sampling).map { ($0, $0.breakerTokens(vocabulary: vocabulary, tokenizer: context.tokenizer)) }
    let samplingPipeline = NativeSamplingPipeline(parameters: parameters, promptTokens: promptTokens, dry: dry,
      compiledChain: !usePromptLookup && EngineCompiledGraphCache.chainActive, sharedSort: !counterSampling)
    var components = samplingPipeline.components
    if let processor { components = components.appendingLogitProcessor { processor } }
    // Row 2210: with a gated structured processor the reasoning control still runs, so an armed
    // control can close the reasoning span; the mask is inert until the gate opens.
    if let reasoningProcessor { components = components.appendingLogitProcessor { reasoningProcessor } }
    // After the log-probability processor, so recorded scores stay those before any constraint.
    if let toolConstraint { components = components.appendingLogitProcessor { toolConstraint } }
    if let endCounter { components = components.appendingLogitProcessor { endCounter } }
    if let channelCounter { components = components.appendingLogitProcessor { channelCounter } }
    if let toolOpenerCounter { components = components.appendingLogitProcessor { toolOpenerCounter } }
    // Measurement only (row 2311): a test's probe reads the rows this route samples from.
    let identityProbe = NativeRouteIdentityProbe.current
    if let identityProbe {
      identityProbe.begin(route: "plain", model: context.model, promptTokens: promptTokens.count,
        schedule: prefillSchedule?.encoded, prefillStep: prefill.resolvedStepSize())
      let recorder = identityProbe.processor()
      components = components.appendingLogitProcessor { recorder }
    }
    if let forcedTokens = request.forcedReplyTokens {
      let ending = context.tokenizer.convertTokenToId("<|im_end|>").map { [$0] } ?? []
      components = components.appendingLogitProcessor { NativeForcedReplyProcessor(tokens: forcedTokens + ending) }
    } else if let forced = request.forcedReply {
      let ending = context.tokenizer.convertTokenToId("<|im_end|>").map { [$0] } ?? []
      let forcedTokens = context.tokenizer.encode(text: forced, addSpecialTokens: false) + ending
      components = components.appendingLogitProcessor { NativeForcedReplyProcessor(tokens: forcedTokens) }
    }
    var budgetLoopProcessor: NativeReasoningBudgetLoopProcessorRow1703?
    // Row 3085: the processor also runs (counting only) on every non-Harmony thinking request, so
    // model-origin thinking tokens are always recorded; the engine-wide default fills in a budget
    // only when the request states none and starts in thinking mode.
    // Row 3454: `--strict-thinking` / `strict_thinking` also binds the EOS guard here.
    let effectiveStrictThinking = request.effectiveStrictThinking
    let startsInsideThinking = (reasoningProcessor?.inside == true) || thinking
    if request.thinkingBudget != nil || request.thinkingReserve != nil || request.loopGuard
      || request.reasoningLoop != .off
      || (effectiveStrictThinking && !harmony && !(context.model is NativeCloverMoeModel) && !(context.model is NativeDreamDiffusionModel))
      || (thinking && !harmony && reasoningConfig != nil && !(context.model is NativeCloverMoeModel) && !(context.model is NativeDreamDiffusionModel)) {
      let reserveBudget = (request.thinkingReserve ?? 0) > 0 ? request.thinkingReserve : nil
      let effectiveBudget = NativeReasoningBudgetLoopProcessorRow1703.effectiveBudget(
        requestBudget: request.thinkingBudget, reserveBudget: reserveBudget,
        startsInsideThinking: startsInsideThinking, defaultBudget: defaultThinkingBudget)
      let startDelim = reasoningConfig?.startDelimiter ?? "<think>"
      let endDelim = reasoningConfig?.endDelimiter ?? "</think>"
      let startTokens = context.tokenizer.encode(text: startDelim, addSpecialTokens: false)
      let endTokens = context.tokenizer.encode(text: endDelim, addSpecialTokens: false)
      let closeTokens = endTokens
      if !closeTokens.isEmpty {
        // Row 3083: the template family's canonical early-close guidance is committed before the closing
        // marker. The budget is lowered (or left unenforced) so guidance, close and one answer token fit;
        // a request is never rejected for lacking room.
        var guidanceTokens = ReasoningEarlyCloseGuidanceRow3083.guidance(
          modelName: context.configuration.name, modelTypeName: String(describing: type(of: context.model)))
          .map { context.tokenizer.encode(text: $0, addSpecialTokens: false) } ?? []
        var budget = effectiveBudget
        var budgetNote: String?
        if let stated = budget, !guidanceTokens.isEmpty {
          let capacity = maximumTokens
          switch ReasoningEarlyCloseGuidanceRow3083.plan(
            budget: stated, capacity: capacity, required: guidanceTokens.count + closeTokens.count + 1) {
          case .enforced: break
          case .lowered(let lowered): budget = lowered; budgetNote = "thinking budget lowered to \(lowered)"
          case .unenforced: budget = nil; guidanceTokens = []; budgetNote = "thinking budget unenforced (no room)"
          }
        }
        let eosIDs = NativeRingTokenLoop.stopTokenIDs(
          modelConfiguration: context.configuration, tokenizer: context.tokenizer)
        let promptOpensThink = reasoningProcessor?.inside
          ?? (!startTokens.isEmpty && !endTokens.isEmpty
            && ReasoningControlProcessor.endsInside(promptTokens, start: startTokens, ends: [endTokens]))
        let proc = NativeReasoningBudgetLoopProcessorRow1703(
          thinkingBudget: budget,
          loopGuard: request.loopGuard,
          forcedCloseTokens: guidanceTokens + closeTokens,
          startTokens: startTokens,
          endTokens: endTokens,
          startsInsideThinking: startsInsideThinking,
          guidanceTokenCount: guidanceTokens.count,
          loopMode: request.reasoningLoop,
          outputCapacity: maximumTokens,
          decode: { context.tokenizer.decode(tokenIds: $0, skipSpecialTokens: false) },
          strictThinking: effectiveStrictThinking,
          eosTokenIDs: eosIDs,
          promptOpensThink: promptOpensThink
        )
        proc.budgetNote = budgetNote
        budgetLoopProcessor = proc
        components = components.appendingLogitProcessor { proc }
      }
    }
    components = samplingPipeline.completing(components)
    if counterSampling {
      // Last, after every constraint: the counter sampler turns the constrained logits into a draw.
      let sampler = MLXCounterSampler(seed: sampling.seed ?? UInt64.random(in: 0...UInt64.max), temperature: requestedTemperature,
        topP: Float(sampling.topP ?? 1), topK: sampling.topK ?? 0, minP: Float(sampling.minP ?? 0), position: promptTokens.count)
      components = components.appendingLogitProcessor { sampler.copy() }
    }
    let templated = ContinuousClock.now
    stages?.prepared(templated)
    // A request without tools uses the raw token loop: the tool-call parser buffers any text that
    // starts with `{` as a possible bare-JSON call, which would hold back a whole JSON answer (and
    // could claim it as a call), and it rejects a `<tool_call>` block the model writes as text,
    // which failed the whole request (502) for clients that parse tool calls from text themselves
    // (Orvlet's Text tool calling, specs/local-model-agent-aids.md). Without tools there is no tool
    // protocol, so the model's text is the answer. Model stop strings are applied below.
    let rawText = !request.needsToolProtocol
    if request.qualificationTokenIDsRequested {
      guard rawText, !usePromptLookup, !thinking, request.controls.isEmpty else {
        throw CoreFailure(code: "unavailable_capability", message: "Token identity qualification requires ordinary serial MLX text generation.")
      }
    }
    let emittedReceipt = NativeEmittedTokenReceipt.make(route: .serial, eligible: rawText && !usePromptLookup && !thinking && !harmony)
    let qualificationIDs = emittedReceipt?.tokens ?? (request.qualificationTokenIDsRequested ? NativeQualificationTokenIDs() : nil)
    let forwardLatch = NativeForwardFailureLatch()
    return try await NativeForwardFailureLatch.$current.withValue(forwardLatch) {
    let events: AsyncStream<Generation>
    let producer: Task<Void, Never>
    let prefilled: ContinuousClock.Instant
    // The raw tokens of the plain tool-protocol loop, kept so a call's argument spelling can be remembered.
    let spellingSink = ToolSpellingRecordingIterator<TokenIterator>.Sink()
    var recordsSpelling = false
    // Raw sampled tokens are visible only on the ordinary serial raw-token loop; the tool, Harmony
    // and speculative loops deliver parsed or speculative events and declare their stages unobserved.
    if !rawText || usePromptLookup || harmony {
      stages?.refuse("rawFirstToken", usePromptLookup ? "the_prompt_lookup_route_exposes_no_raw_token_boundary"
        : harmony ? "the_harmony_route_exposes_no_raw_token_boundary" : "the_tool_protocol_route_exposes_no_raw_token_boundary")
      stages?.refuse("decode", usePromptLookup ? "the_prompt_lookup_route_exposes_no_raw_token_boundary"
        : harmony ? "the_harmony_route_exposes_no_raw_token_boundary" : "the_tool_protocol_route_exposes_no_raw_token_boundary")
    }
    if let loops = dorySpeculationLoops {
      let iterator = try NativeDorySpeculationIterator.prepare(input: fed, promptTokens: promptTokens,
        model: boundary, draftModel: context.model, cache: cache,
        draftCache: try context.model.newCache(parameters: parameters), verifyLoops: loops,
        parameters: samplingPipeline.parameters, components: components,
        proposalTokens: Int(ProcessInfo.processInfo.environment["ORVLET_DORY_DRAFT_TOKENS"] ?? "")
          ?? NativeDorySpeculationIterator.defaultProposalTokens)
      try forwardLatch.check()
      prefilled = ContinuousClock.now
      EngineRequestMeter.current?.promptDone()
      stages?.prefillDone(prefilled)
      if rawText {
        let task = NativeSpeculativeRawTextTask.make(promptTokenCount: input.text.tokens.size, context: context, iterator: iterator)
        events = task.events
        producer = task.producer
      } else {
        (events, producer) = NativeGuardedToolStreamTask.make(promptTokenCount: input.text.tokens.size,
          modelConfiguration: context.configuration, tokenizer: context.tokenizer, iterator: iterator, tools: tools,
          startsInsideThinking: reasoningProcessor?.inside ?? false, trackThinkingTags: thinking)
      }
    } else if let sessionDraft = activeSessionDraftTarget {
      let iterator = try NativeDraftHeadIterator.prepare(
        target: sessionDraft.target,
        head: sessionDraft.binding.head,
        verification: sessionDraft.binding.verification,
        input: fed,
        cache: cache,
        parameters: samplingPipeline.parameters,
        components: components,
        onFallback: sessionDraft.binding.onFallback
      )
      try forwardLatch.check()
      prefilled = ContinuousClock.now
      EngineRequestMeter.current?.promptDone()
      stages?.prefillDone(prefilled)
      if rawText {
        let task = NativeSpeculativeRawTextTask.make(promptTokenCount: input.text.tokens.size, context: context, iterator: iterator)
        events = task.events
        producer = task.producer
      } else {
        (events, producer) = NativeGuardedToolStreamTask.make(promptTokenCount: input.text.tokens.size,
          modelConfiguration: context.configuration, tokenizer: context.tokenizer, iterator: iterator, tools: tools)
      }
    } else if let promptLookupIndex {
      let neededRows = min(max(1, promptLookupTokens) + 1, MLXRowExactQuantizedMatvec.maximumRows)
      if MLXRowExactQuantizedMatvec.qualifiedMaximumRows(on: context.model) < neededRows,
        !(context.model is MegakernelDecodeModel), !(context.model is MLXDecodeBatchModel) {
        _ = try? MLXRowExactQuantizedMatvec.install(on: context.model,
          rows: MLXRowExactQuantizedMatvec.maximumRows, maximumRows: 32)
      }
      let iterator = try NativePromptLookupIterator.prepare(input: fed, model: boundary, cache: cache,
        index: promptLookupIndex, parameters: samplingPipeline.parameters, components: components,
        proposalTokens: promptLookupTokens)
      try forwardLatch.check()
      prefilled = ContinuousClock.now
      EngineRequestMeter.current?.promptDone()
      stages?.prefillDone(prefilled)
      if rawText {
        let task = NativeSpeculativeRawTextTask.make(promptTokenCount: input.text.tokens.size, context: context, iterator: iterator)
        events = task.events
        producer = task.producer
      } else {
        (events, producer) = NativeGuardedToolStreamTask.make(promptTokenCount: input.text.tokens.size,
          modelConfiguration: context.configuration, tokenizer: context.tokenizer, iterator: iterator, tools: tools,
          startsInsideThinking: reasoningProcessor?.inside ?? false, trackThinkingTags: thinking)
      }
    } else {
      // Harmony is a gpt-oss route; Clover and Dream diffusion models use their own denoising iterators.
      if let dream = context.model as? NativeDreamDiffusionModel, !harmony {
        let stopIDs = NativeRingTokenLoop.stopTokenIDs(
          modelConfiguration: context.configuration, tokenizer: context.tokenizer)
        let iterator = try NativeDreamDiffusionIterator(
          input: fed,
          model: dream,
          parameters: samplingPipeline.parameters,
          defaults: dreamDefaults ?? .default,
          eosTokenIDs: stopIDs)
        try forwardLatch.check()
        prefilled = ContinuousClock.now
        EngineRequestMeter.current?.promptDone()
        stages?.prefillDone(prefilled)
        if rawText {
          (events, producer) = rawTextTask(promptTokenCount: input.text.tokens.size, context: context, iterator: iterator,
            qualificationIDs: qualificationIDs, stages: stages, producerFaultAfterTokens: request.producerFaultAfterTokens)
        } else {
          recordsSpelling = true
          (events, producer) = NativeGuardedToolStreamTask.make(promptTokenCount: input.text.tokens.size,
            modelConfiguration: context.configuration, tokenizer: context.tokenizer,
            iterator: ToolSpellingRecordingIterator(iterator, sink: spellingSink), tools: tools,
            startsInsideThinking: reasoningProcessor?.inside ?? false, trackThinkingTags: thinking)
        }
      } else if harmony || !(context.model is NativeCloverMoeModel) {
        let iterator = try TokenIterator(input: fed, model: iteratorModel, cache: cache,
          parameters: samplingPipeline.parameters, components: components)
        try forwardLatch.check()
        identityProbe?.promptEnded(cache: cache)
        prefilled = ContinuousClock.now
        EngineRequestMeter.current?.promptDone()
        stages?.prefillDone(prefilled)
        if harmony {
          (events, producer) = try harmonyTextTask(promptTokenCount: input.text.tokens.size, context: context,
            iterator: iterator, tools: tools, reasoning: harmonyReasoning)
        } else if rawText {
          (events, producer) = rawTextTask(promptTokenCount: input.text.tokens.size, context: context, iterator: iterator,
            qualificationIDs: qualificationIDs, stages: stages, producerFaultAfterTokens: request.producerFaultAfterTokens,
            onFinished: retireBatchRow)
        } else {
          recordsSpelling = true
          (events, producer) = NativeGuardedToolStreamTask.make(promptTokenCount: input.text.tokens.size,
            modelConfiguration: context.configuration, tokenizer: context.tokenizer,
            iterator: ToolSpellingRecordingIterator(iterator, sink: spellingSink), tools: tools,
            startsInsideThinking: reasoningProcessor?.inside ?? false, trackThinkingTags: thinking)
        }
      } else {
        let clover = context.model as! NativeCloverMoeModel
        // The pack's generation_config.json supplies Clover's response penalties and stop ids.
        let generation: [String: Any]? =
          if case .directory(let url) = context.configuration.id {
            HubModelFiles.json(url.appendingPathComponent("generation_config.json"))
          } else { nil }
        let iterator = try NativeCloverBlockIterator(
          input: fed, model: clover, cache: cache, parameters: samplingPipeline.parameters,
          penalties: NativeCloverMoeContract.penalties(generation: generation),
          eos: context.configuration.eosTokenIds)
        try forwardLatch.check()
        prefilled = ContinuousClock.now
        EngineRequestMeter.current?.promptDone()
        stages?.prefillDone(prefilled)
        if rawText {
          (events, producer) = rawTextTask(promptTokenCount: input.text.tokens.size, context: context, iterator: iterator,
            qualificationIDs: qualificationIDs, stages: stages, producerFaultAfterTokens: request.producerFaultAfterTokens)
        } else {
          recordsSpelling = true
          (events, producer) = NativeGuardedToolStreamTask.make(promptTokenCount: input.text.tokens.size,
            modelConfiguration: context.configuration, tokenizer: context.tokenizer,
            iterator: ToolSpellingRecordingIterator(iterator, sink: spellingSink), tools: tools,
            startsInsideThinking: reasoningProcessor?.inside ?? false, trackThinkingTags: thinking)
        }
      }
    }
    let modelStops = rawText
      ? DedicatedMarkerCounter.textOnlyModelStopStrings(
        modelConfiguration: context.configuration, tokenizer: context.tokenizer
      ).sorted().filter { !request.stop.contains($0) }
      : []
    let stops = LocalStopSequences(request.stop + modelStops)
    return try await withTaskCancellationHandler {
      do {
        defer { control?.end() }
        var firstEvent: ContinuousClock.Instant?
        var text = "", reasoningText = "", calls: [LocalToolCall] = [], info: GenerateCompletionInfo?
        // Tool calls accepted against a sampled dedicated opener id (row 1694).
        var dedicatedCalls = 0
        var logprobs: [LocalTokenLogprob] = []
        // The stop sequence that ended the answer. Generation is cancelled at
        // it, and the loop keeps reading only for the final token count.
        var stopped: String?
        var loopStopped = false
        for await event in events {
          try Task.checkCancellation()
          if let forwardError = forwardLatch.recordedFailure {
            throw forwardError
          }
          if stopped != nil, case .info(let value) = event { info = value }
          guard stopped == nil else { continue }
          switch event {
          case .chunk(let delta):
            if firstEvent == nil { let now = ContinuousClock.now; firstEvent = now; stages?.firstText(now) }
            if harmony, thinking, harmonyReasoning.value.utf8.count != reasoningText.utf8.count {
              reasoningText = harmonyReasoning.value
              guard reasoningText.utf8.count <= LocalAPIRequest.maximumResponseBytes else { throw outputError("The model reasoning exceeds 4 MiB.") }
              await onReasoning?(reasoningText)
            }
            if harmony, delta.isEmpty { continue }
            if let processor, request.logprobs != nil {
              let entries = processor.deliverable(from: logprobs.count)
              logprobs += entries
              if !entries.isEmpty { await onLogprobs?(entries) }
            }
            let normalizedDelta = inklingTextFilter != nil ? inklingTextFilter!.append(delta) : delta
            let answer: String
            if splitter != nil {
              let parts = splitter!.append(normalizedDelta)
              if thinking, !parts.reasoning.isEmpty {
                reasoningText += parts.reasoning
                guard reasoningText.utf8.count <= LocalAPIRequest.maximumResponseBytes else { throw outputError("The model reasoning exceeds 4 MiB.") }
                await onReasoning?(reasoningText)
              }
              if splitter!.mode == .answer { control?.finishReasoning() }
              let rawAnswer = onyxFilter != nil ? onyxFilter!.append(parts.content) : parts.content
              answer = cohereTextFilter != nil ? cohereTextFilter!.append(rawAnswer) : rawAnswer
            } else if channelFilter != nil {
              answer = channelFilter!.append(normalizedDelta)
            } else if onyxFilter != nil {
              answer = onyxFilter!.append(normalizedDelta)
            } else if cohereTextFilter != nil {
              answer = cohereTextFilter!.append(normalizedDelta)
            } else { answer = normalizedDelta }
            text += answer
            // Row 3084 stop mode: the fuzzy loop guard ends the request with the length finish reason.
            if budgetLoopProcessor?.stopRequested == true, stopped == nil {
              loopStopped = true
              stopped = ""
              producer.cancel()
            } else if let match = stops.firstMatch(in: text) {
              text = match.prefix
              stopped = match.sequence
              producer.cancel()
            }
            guard text.utf8.count <= LocalAPIRequest.maximumResponseBytes else { throw outputError("The model response exceeds 4 MiB.") }
            if !answer.isEmpty || splitter == nil { await onSnapshot(stopped == nil ? stops.publishable(text) : text) }
          case .toolCall(let call):
            if let toolOpenerCounter, toolOpenerCounter.count <= dedicatedCalls {
              // Ordinary tokens spelled the tool-call opener without sampling its dedicated token (row 1694):
              // every accepted call needs its own sampled opener, so a spelled call after a genuine one is
              // not dispatched either.
              continue
            }
            dedicatedCalls += 1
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
        // Keep the engine, memory tickets and connection owned until Metal work
        // has synchronized, including when a consumer stops reading the stream.
        await producer.value
        stages?.producerJoined()
        try forwardLatch.check()
        if recordsSpelling, !calls.isEmpty {
          let parsed = calls.compactMap { call -> (name: String, arguments: [String: MLXLMCommon.JSONValue])? in
            (try? JSONDecoder().decode([String: MLXLMCommon.JSONValue].self, from: Data(call.arguments.utf8)))
              .map { (call.name, $0) }
          }
          ToolArgumentSpellingStore.shared.record(
            rawText: context.tokenizer.decode(tokenIds: spellingSink.tokens, skipSpecialTokens: false), calls: parsed)
        }
        try Task.checkCancellation()
        // A declared injected producer fault (owned benchmark instrumentation): the raw-token pump
        // stopped mid-stream. The producer was joined above, before this error leaves the request.
        if stages?.producerFault == true {
          throw CoreFailure(code: "provider_failure", message: "The request's producer failed mid-generation (injected benchmark fault).")
        }
        if harmony, thinking, stopped == nil, harmonyReasoning.value.utf8.count != reasoningText.utf8.count {
          reasoningText = harmonyReasoning.value
          guard reasoningText.utf8.count <= LocalAPIRequest.maximumResponseBytes else { throw outputError("The model reasoning exceeds 4 MiB.") }
          await onReasoning?(reasoningText)
        }
        if channelFilter != nil, stopped == nil {
          let rest = channelFilter!.finish()
          if !rest.isEmpty {
            text += rest
            if let match = stops.firstMatch(in: text) { text = match.prefix; stopped = match.sequence }
            await onSnapshot(text)
          }
        }
        if inklingTextFilter != nil, stopped == nil {
          let rest = inklingTextFilter!.finish()
          if !rest.isEmpty {
            if splitter != nil {
              let parts = splitter!.append(rest)
              if thinking, !parts.reasoning.isEmpty {
                reasoningText += parts.reasoning
                await onReasoning?(reasoningText)
              }
              if !parts.content.isEmpty {
                text += parts.content
                if let match = stops.firstMatch(in: text) { text = match.prefix; stopped = match.sequence }
                await onSnapshot(text)
              }
            } else {
              text += rest
              if let match = stops.firstMatch(in: text) { text = match.prefix; stopped = match.sequence }
              await onSnapshot(text)
            }
          }
        }
        // A reasoning block still open at the end of the turn (row 2258).
        let reasoningNeverClosed = thinking && splitter?.mode == .reasoning
        if splitter != nil, stopped == nil {
          let rest = splitter!.finish()
          if thinking {
            reasoningText += rest.reasoning
            if !rest.reasoning.isEmpty { await onReasoning?(reasoningText) }
          }
          let rawContent = onyxFilter != nil ? onyxFilter!.append(rest.content) : rest.content
          let content = cohereTextFilter != nil ? cohereTextFilter!.append(rawContent) : rawContent
          if !content.isEmpty {
            text += content
            if let match = stops.firstMatch(in: text) { text = match.prefix; stopped = match.sequence }
            await onSnapshot(text)
          }
        }
        if onyxFilter != nil, stopped == nil {
          let rest = onyxFilter!.finish()
          if !rest.isEmpty {
            text += rest
            if let match = stops.firstMatch(in: text) { text = match.prefix; stopped = match.sequence }
            await onSnapshot(text)
          }
        }
        if cohereTextFilter != nil, stopped == nil {
          let rest = cohereTextFilter!.finish()
          if !rest.isEmpty {
            text += rest
            if let match = stops.firstMatch(in: text) { text = match.prefix; stopped = match.sequence }
            await onSnapshot(text)
          }
        }
        let allowDedicatedPhiOpener = !recordsSpelling
          || (DedicatedMarkerCounter.dedicatedID("<|tool_call|>", tokenizer: context.tokenizer)
            .map { spellingSink.tokens.contains($0) } ?? true)
        if calls.isEmpty, stopped == nil, info?.stopReason == .stop, request.needsToolProtocol,
          let recovered = NativeBracketToolCallText.calls(in: text, declared: Set(request.enabledTools.map(\.name)),
            allowDedicatedPhiOpener: allowDedicatedPhiOpener) {
          calls = recovered.calls
          text = recovered.text
          await onSnapshot(text)
        }
        // Complete calls written inside a reasoning block the model never closed are returned as calls. Each needs its own
        // sampled dedicated opener (row 1694), so calls spelled with ordinary tokens stay reasoning.
        if thinking, reasoningNeverClosed, calls.isEmpty, stopped == nil, info?.stopReason == .stop,
          text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty, request.needsToolProtocol,
          let format = context.configuration.toolCallFormat ?? Optional(ToolCallFormat.json),
          let recovered = NativeReasoningToolCallRecovery.calls(in: reasoningText, format: format, tools: tools),
          toolOpenerCounter.map({ $0.count >= recovered.count }) ?? false {
          calls = recovered
        }
        // Cancelled here means stopped at a sequence; the count is still exact.
        guard let info, info.stopReason != .cancelled || stopped != nil else { throw CancellationError() }
        guard calls.isEmpty || info.stopReason == .stop || stopped != nil else {
          throw outputError("Generation reached its limit before completing the tool turn. No tool was dispatched.")
        }
        if let processor, request.logprobs != nil {
          let rest = processor.records(from: logprobs.count, upTo: info.generationTokenCount)
          logprobs += rest
          if !rest.isEmpty { await onLogprobs?(rest) }
        }
        var finish = !calls.isEmpty ? "tool_calls" : loopStopped ? "length" : stopped != nil ? "stop" : info.stopReason == .length ? "length" : "stop"
        // A turn that ended with a complete tool call only inside its reasoning, no answer and no call, is typed so the
        // agent shows or retries it instead of stopping silently (row 2217).
        if finish == "stop", thinking, calls.isEmpty, text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
          engineHasCompleteToolCall(in: reasoningText) {
          finish = "tool_call_in_reasoning"
        }
        let declaredNames = Set(request.enabledTools.map(\.name))
        let undeclared = calls.map(\.name).filter { !declaredNames.contains($0) }
        // Timings only; never prompt or response content (specs/orvlet-engine.md, "Lifecycle").
        func milliseconds(_ from: ContinuousClock.Instant, _ to: ContinuousClock.Instant) -> Int {
          let value = from.duration(to: to).components
          return Int(value.seconds * 1000 + value.attoseconds / 1_000_000_000_000_000)
        }
        let finished = ContinuousClock.now
        stages?.finished(finished)
        // Counts only (specs/orvlet-engine-prompt-lookup-v153.md, "Reporting").
        let lookupTelemetry = usePromptLookup ? info.speculativeDecodingTelemetry : nil
        let lookupLog = lookupTelemetry.map { telemetry in
          if useSessionDraftHead {
            return ", session draft head accepted \(telemetry.acceptedDraftTokenCount) of \(telemetry.draftTokenCount) in \(telemetry.roundCount) rounds"
          }
          if let loops = dorySpeculationLoops {
            return ", dory loops \(loops) self-speculation accepted \(telemetry.acceptedDraftTokenCount) of \(telemetry.draftTokenCount) in \(telemetry.roundCount) rounds"
          }
          return ", prompt lookup accepted \(telemetry.acceptedDraftTokenCount) of \(telemetry.draftTokenCount)"
        } ?? ""
        var grammarLog = ""
        if dorySpeculationLoops == nil, context.model is NativeDoryModel, let loops = NativeDoryLoopSelection.loops {
          grammarLog += ", dory loops \(loops)"
        }
        if let status = toolGrammar.status { grammarLog += ", tool grammar \(status)" }
        if !undeclared.isEmpty { grammarLog += ", undeclared tools \(undeclared.joined(separator: ","))" }
        // Row 3085: model-origin thinking tokens are logged for every thinking request.
        if thinking, let counted = budgetLoopProcessor?.modelThinkingTokens {
          grammarLog += ", \(counted) model thinking tokens"
        }
        if let note = budgetLoopProcessor?.budgetNote { grammarLog += ", \(note)" }
        if let processor = budgetLoopProcessor {
          if processor.blockedPrematureEosCount > 0 {
            grammarLog += ", strict-thinking blocked \(processor.blockedPrematureEosCount) premature EOS"
          }
          for firing in processor.firings {
            grammarLog += ", reasoning loop at \(firing.thinkingTokens) thinking tokens (coverage \(Int(firing.coverage * 100))%)"
          }
        }
        try? FileHandle.standardError.write(contentsOf: Data(("[orvlet-engine] request: \(promptTokens.count) prompt tokens"
          + " (\(effectiveReusedTokens) reused), \(request.enabledTools.count) tools, template \(milliseconds(started, templated)) ms,"
          + " prefill \(milliseconds(templated, prefilled)) ms, first text \(firstEvent.map { milliseconds(started, $0) }.map(String.init) ?? "none") ms,"
          + " \(info.generationTokenCount) output tokens in \(milliseconds(started, finished)) ms\(lookupLog)\(grammarLog)\n").utf8))
        var completion = LocalChatCompletion(text: text, promptTokens: promptTokens.count,
          outputTokens: info.generationTokenCount, finishReason: finish, toolCalls: calls,
          stopSequence: calls.isEmpty ? stopped.flatMap { request.stop.contains($0) ? $0 : nil } : nil,
          cachedPromptTokens: effectiveReusedTokens)
        if request.logprobs != nil { completion.logprobs = logprobs }
        if thinking {
          completion.reasoning = reasoningText
          // Row 3085: prefer the processor's model-origin count (always recorded for a thinking
          // request, budget or not); retokenizing the split text is the fallback for routes
          // without the processor (for example Harmony).
          if let counted = budgetLoopProcessor?.modelThinkingTokens {
            completion.reasoningTokens = counted
          } else if !reasoningText.isEmpty {
            completion.reasoningTokens = context.tokenizer.encode(text: reasoningText, addSpecialTokens: false).count
          } else {
            completion.reasoningTokens = 0
          }
        }
        // Row 2140: remember this turn's reasoning so a follow-up that omits it re-renders the same prompt.
        NativeReasoningMemory.record(partition: request.cachePartition,
          model: context.configuration.name, completion: completion)
        // Row 2765: an ordinary finished chat turn joins the opt-out, per-checkpoint local draft-head corpus.
        // Excludes private/ephemeral/redacted/phone-local chats, gateway callers, internal probes, media, and tool turns.
        let captureIdentity = modelIdentity ?? context.configuration.name
        if NativeDraftHeadSelfTraining.shared.enabled, !request.draftTrainingExcluded,
          EngineCallerScope.current == nil, !EngineSelfTuning.isInternalProbe,
          request.rawPrompt == nil, request.qualificationInputTokenIDs == nil,
          !request.oneShot, request.forcedReply == nil, request.forcedReplyTokens == nil,
          input.image == nil, input.video == nil, input.audio == nil,
          calls.isEmpty, !text.isEmpty {
          NativeDraftHeadSelfTraining.shared.capture(prompt: promptTokens,
            reply: context.tokenizer.encode(text: text, addSpecialTokens: false), model: captureIdentity)
        }
        completion.batchInvariant = batchInvariant
        completion.toolGrammar = toolGrammar.status
        completion.undeclaredToolNames = undeclared
        if let closedBy = budgetLoopProcessor?.closedBy { completion.thinkingClosedBy = closedBy }
        if let telemetry = lookupTelemetry {
          if useSessionDraftHead {
            NativeDraftHeadSelfTraining.shared.recordLiveVerification(
              checkpointIdentity: captureIdentity,
              proposed: telemetry.draftTokenCount,
              accepted: telemetry.acceptedDraftTokenCount
            )
            activeSessionDraftTarget?.binding.onVerification(telemetry)
            completion.draftUsage = LocalDraftUsage(
              modelID: "session-draft-head",
              acceptedTokens: telemetry.acceptedDraftTokenCount,
              rejectedTokens: telemetry.rejectedDraftTokenCount
            )
          } else if request.prediction != nil, promptLookupIndex?.predictionTokens.isEmpty == false {
            completion.predictionUsage = LocalPredictionUsage(acceptedTokens: telemetry.acceptedDraftTokenCount,
              rejectedTokens: telemetry.rejectedDraftTokenCount)
          } else if request.prediction == nil, dorySpeculationLoops == nil {
            completion.promptLookupUsage = LocalPromptLookupUsage(telemetry)
          }
        }
        if let recallStore, let recall = NativeRecallServiceRow1702.active {
          let replyTokens = context.tokenizer.encode(text: text, addSpecialTokens: false).map(Int32.init)
          if let prop = recallProposal {
            let accepted: Int
            if let telemetry = lookupTelemetry, request.prediction == nil {
              accepted = min(prop.draft.count, telemetry.acceptedDraftTokenCount)
            } else {
              var matched = 0
              for (d, r) in zip(prop.draft, replyTokens) {
                if d == r { matched += 1 } else { break }
              }
              accepted = matched
            }
            recallStore.observe(streamID: request.cachePartition.id, round: 1, band: prop.band,
              proposed: prop.draft.count, accepted: accepted, probing: prop.probing)
          }
          recall.record(recallStore, prompt: promptTokens.map(Int32.init), resumedPrefix: reused?.tokens ?? 0, reply: replyTokens)
        }
        try request.validateCompletion(completion)
        if request.qualificationTokenIDsRequested, let qualificationIDs {
          guard let ids = qualificationIDs.completed(outputTokens: completion.outputTokens) else {
            throw CoreFailure(code: "provider_failure", message: "The token identity receipt is incomplete or exceeds its bound.")
          }
          completion.qualificationTokenIDs = ids
        }
        await emittedReceipt?.emit(outputTokens: completion.outputTokens,
          complete: stopped == nil && info.stopReason != .cancelled && !Task.isCancelled)
        await onKVPrecision?(usePromptLookup ? nil : NativeKVPrecisionObservation.capture(cache, outputTokens: completion.outputTokens))
        // Keep the cache for the next request, rewound to this prompt: the generated tail is
        // re-rendered by the chat template and would not match token for token.
        if cacheable, !usePromptLookup, let row = boundary.captured {
          if let batchAdmission, let sharedReuse, let sharedCacheReserve {
            _ = sharedReuse.publishBatch(admission: batchAdmission, key: reuseKey, prompt: promptTokens,
              cache: cache, boundary: row, reserve: sharedCacheReserve)
          } else if let admission, let reuse {
            if let recorder {
              // The recurrent layers ran on through generation: restore their prompt-end state and
              // trim the attention layers, so the kept cache holds exactly the prompt.
              if let kept = recorder.checkpoints, kept.rewindToEnd(cache) {
                _ = reuse.stage(admission: admission, key: reuseKey, partition: partition,
                  prompt: promptTokens, cache: cache, boundary: row, recurrent: kept,
                  mtpHidden: retainedMTPHidden(boundary, prompt: promptTokens), media: mediaKey, mediaEnd: mediaEnd)
              }
            } else if let universalRec {
              // Bounded/recurrent snapshot leaves ran on through generation: restore pre-decode
              // prompt-end snapshots and exact-trim unbounded attention leaves in O(1).
              if let kept = universalRec.checkpoints, kept.rewindToEnd(cache) {
                _ = reuse.stage(admission: admission, key: reuseKey, partition: partition,
                  prompt: promptTokens, cache: cache, boundary: row, universal: kept,
                  media: mediaKey, mediaEnd: mediaEnd)
              }
            } else {
              _ = reuse.stage(admission: admission, key: reuseKey, partition: partition,
                prompt: promptTokens, cache: cache, boundary: row, media: mediaKey, mediaEnd: mediaEnd)
            }
          }
        }
        if let fimStage, let fimPrefixCache, let endAnchor = fimStage.boundary.endAnchor {
          _ = fimPrefixCache.stage(
            admission: fimStage.admission,
            key: reuseKey,
            promptTokens: promptTokens,
            cache: cache,
            recurrentLayers: fimStage.boundary.recurrentLayers,
            anchors: fimStage.boundary.capturedAnchors,
            endAnchor: endAnchor,
            retainedHidden: NativeMTPGeneration.retainedMTPHidden(fimStage.boundary.capturedHidden, prompt: promptTokens)
          )
        }
        return completion
      } catch {
        producer.cancel(); await producer.value
        stages?.producerJoined()
        if (error is CancellationError || Task.isCancelled),
          let fimStage, let fimPrefixCache, let endAnchor = fimStage.boundary.endAnchor {
          _ = fimPrefixCache.stage(
            admission: fimStage.admission,
            key: reuseKey,
            promptTokens: promptTokens,
            cache: cache,
            recurrentLayers: fimStage.boundary.recurrentLayers,
            anchors: fimStage.boundary.capturedAnchors,
            endAnchor: endAnchor,
            retainedHidden: NativeMTPGeneration.retainedMTPHidden(fimStage.boundary.capturedHidden, prompt: promptTokens)
          )
        }
        throw error
      }
    } onCancel: { producer.cancel() }
    }
  }

  /// Row 2437: per-image digests in prompt order. A cache entry stores the digests its kept prompt
  /// covers, so an image that is replaced or reordered is never served from another image's KV.
  private static func mediaDigests(_ request: LocalInferenceRequest) -> [String] {
    request.messages.flatMap(\.images).map { image in
      var hasher = SHA256()
      hasher.update(data: Data("image|\(image.detail.rawValue)|\(image.modelWidth)x\(image.modelHeight)|".utf8))
      hasher.update(data: image.data)
      return hasher.finalize().map { String(format: "%02x", $0) }.joined()
    }
  }

  /// The suffix a warm media turn feeds: its uncached tokens and the images the kept prefix does not
  /// cover. Gemma 4's processor stores one padded frame per image, so images are appended in order.
  private static func resumedInput(_ reused: NativePromptReuse.Prefix, input: LMInput,
    promptTokens: [Int]) -> LMInput {
    let remaining = promptTokens[reused.tokens...].map { Int32($0) }
    guard !reused.media.isEmpty, let image = input.image, let frames = image.frames,
      image.pixels.ndim == 4, frames.count == image.pixels.dim(0),
      reused.media.count < frames.count else {
      return LMInput(tokens: MLXArray(remaining))
    }
    let skipped = reused.media.count
    return LMInput(text: .init(tokens: MLXArray(remaining).expandedDimensions(axis: 0)),
      image: .init(pixels: image.pixels[skipped...], positionIds: image.positionIds.map { $0[skipped...] },
        frames: Array(frames[skipped...])))
  }

  static func generate(model: NativeGGUFModel, request: LocalInferenceRequest, contextLimit: Int, prefillChunk: Int? = nil,
    contextShift: Bool = false, keepCache: Bool = false,
    speculation: NativeGGUFSelfSpeculation.Mode? = nil,
    onSpeculation: (@Sendable (NativeGGUFSelfSpeculation.Usage) -> Void)? = nil,
    onPromptProgress: (@Sendable (LocalPromptProgress) -> Void)? = nil,
    onLogprobs: (@Sendable ([LocalTokenLogprob]) async -> Void)? = nil,
    onReasoning: (@Sendable (String) async -> Void)? = nil,
    onSnapshot: @escaping @Sendable (String) async -> Void) async throws -> LocalChatCompletion {
    EngineGPUCapture.shared.refuseGGUF()
    let stages = request.stageClocks
    stages?.requestStarted()
    // Token identity qualification on the ordinary one-at-a-time GGUF turn, the same receipt contract
    // as serial MLX (specs/orvlet-engine-performance-qualification.md). The bridge refuses any other
    // turn shape as well.
    let qualifying = request.qualificationTokenIDsRequested
    if qualifying {
      guard !request.needsToolProtocol, request.thinking != true, request.controls.isEmpty, request.responseFormat == nil,
        request.logprobs == nil, !EngineControlledGeneration.handles(request), speculation == nil, !keepCache, !model.isBatched else {
        throw CoreFailure(code: "unavailable_capability", message: "Token identity qualification requires an ordinary serial GGUF text turn.")
      }
    }
    if request.qualificationInputTokenIDs != nil {
      guard qualifying, request.rawPrompt == "", request.messages.isEmpty else {
        throw CoreFailure(code: "unavailable_capability", message: "Literal input requires the owned serial raw qualification route.")
      }
    }
    if EngineControlledGeneration.handles(request) {
      return try await EngineControlledGeneration.generate(model: model, request: request, contextLimit: contextLimit,
        prefillChunk: prefillChunk, contextShift: contextShift, onPromptProgress: onPromptProgress, onSnapshot: onSnapshot)
    }
    let limits = ggufReasoningLimits(request)
    let thinking = request.thinking == true
    if thinking, !model.supportsThinking {
      throw CoreFailure(code: "unavailable_capability", message: "This GGUF's chat template does not support thinking. Send the request without enable_thinking or reasoning_effort.")
    }
    let preparedVision = try GGUFVisionSupport.prepareRequest(
      request, supportsVision: model.supportsVision, marker: model.visionMarker)
    let effectiveRequest = preparedVision.request
    let visionImages = preparedVision.images
    var body: [String: Any]
    if effectiveRequest.qualificationInputTokenIDs != nil {
      // The literal IDs travel with the sampling options; the bridge neither tokenizes nor templates.
      body = ["raw_prompt": ""]
    } else if let raw = effectiveRequest.rawPrompt {
      // A raw completion: CLabGGUF tokenizes the text as sent, without a template (lab_gguf.h).
      guard !raw.isEmpty else { throw CoreFailure(code: "invalid_input", message: "The prompt is empty.") }
      body = ["raw_prompt": raw]
    } else {
      body = try NativeChatInput.ggufBody(effectiveRequest, rawToolResults: model.passesRawToolResults, onyx: model.isOnyx, harmony: model.isHarmony)
    }
    var sampling = ggufSampling(request.sampling)
    if let budget = limits.budget { sampling["reasoning_budget_tokens"] = budget }
    // The caller's partition scopes shared cells of a batched model; stop sequences end its slot
    // (specs/orvlet-engine-serving.md).
    sampling["partition"] = request.cachePartition.id
    if !request.stop.isEmpty { sampling["stop"] = request.stop }
    if let prefillChunk { sampling["prefill_chunk"] = prefillChunk }
    // The rolling prompt cache (specs/orvlet-engine-context-shift.md): keep the context for the next
    // request of this partition.
    if keepCache { sampling["keep_cache"] = true }
    if let ids = request.qualificationInputTokenIDs {
      sampling["input_token_ids"] = try NativeQualificationInput.validated(ids, maxTokens: request.maxTokens ?? 1)
    }
    // A qualification turn never shifts or truncates its context: input that does not fit is refused.
    if qualifying { sampling["capture_token_ids"] = true }
    if request.requiresFullContext || qualifying { sampling["require_full_context"] = true }
    if contextShift && !request.requiresFullContext && !qualifying {
      sampling["context_shift"] = true
      // Without n_keep, a chat request keeps its system prompt and tools (CLabGGUF computes it).
      if let keep = request.nKeep { sampling["n_keep"] = keep }
    }
    // Self-speculation or the GGUF's own MTP head (specs/orvlet-engine-self-speculative-decoding-v153-row-1224.md):
    // the bridge verifies every proposal with this request's sampler, and decodes one token at a time
    // for request shapes it cannot speculate on (it reports which).
    if let speculation { sampling["self_speculative"] = speculation.sampling }
    body["sampling"] = sampling
    // llama.cpp turns the schema into a grammar; it was checked against the supported subset.
    switch request.responseFormat {
    case .jsonObject: body["response_schema"] = ["type": "object"]
    case .jsonSchema(let schema): body["response_schema"] = try JSONSerialization.jsonObject(with: Data(schema.utf8), options: [.fragmentsAllowed])
    // A regular expression becomes a llama.cpp grammar (specs/orvlet-engine-structured-output.md).
    case .regex(let pattern): body["grammar"] = try RegexGrammar.compiled(pattern).ggufGrammar()
    case nil: break
    }
    // Muse Glimmer: the constrained answer follows its Onyx frame header (specs/meta-open-models.md).
    // With thinking off the prompt already ends in the answer frame (onyx_answer_prefill).
    if request.responseFormat != nil, model.isOnyx, body["onyx_answer_prefill"] == nil { body["onyx_answer_frame"] = true }
    if let top = request.logprobs { body["top_logprobs"] = top }
    // Thinking and its control (specs/orvlet-engine-cache-and-reasoning.md).
    body["enable_thinking"] = thinking
    if request.thinking == false { body["force_thinking_off"] = true }
    body["reasoning_control"] = thinking && request.reasoningControl
    let orderedTools: [LocalToolDefinition]? = (effectiveRequest.qualificationInputTokenIDs == nil && effectiveRequest.rawPrompt == nil)
      ? effectiveRequest.enabledTools : nil
    let encoded = try NativeChatInput.encodeGGUFRequestJSON(body, orderedTools: orderedTools)
    // The GGUF host keeps its own per-response bound. Clamp to it rather than
    // refuse, and say "length" when an answer reaches it.
    let maximumTokens = limits.maximumTokens
    // The GGUF sampler ends this request when it reaches a requested stop
    // sequence. Keep the Swift scanner as the response boundary too, so neither
    // a complete marker nor a partial marker prefix is published to the client.
    let stops = LocalStopSequences(request.stop)
    let offersTools = request.needsToolProtocol && !request.enabledTools.isEmpty
    let control = EngineReasoningControl.current
    defer { control?.end() }
    // Stage clocks on this backend stop at its honest boundary: the one-at-a-time GGUF bridge
    // tokenizes, templates, prefills and joins its producer inside the C++ call, and reports no
    // raw-token boundary, so those stages stay unobserved with their reasons (row 1541).
    stages?.refuse("prepare", "the_one_at_a_time_gguf_bridge_tokenizes_and_templates_inside_the_cpp_producer")
    stages?.refuse("prefill", "the_one_at_a_time_gguf_bridge_reports_no_prompt_processing_start_boundary")
    stages?.refuse("rawFirstToken", "the_one_at_a_time_gguf_bridge_reports_no_raw_token_boundary")
    stages?.refuse("decode", "the_one_at_a_time_gguf_bridge_reports_no_raw_token_boundary")
    stages?.refuse("producerJoin", "the_one_at_a_time_gguf_bridge_joins_its_producer_inside_the_cpp_call")
    let result = try await model.generateChat(request: encoded,
      contextTokens: contextLimit, maximumTokens: maximumTokens, temperature: request.temperature ?? 0.7,
      raw: request.rawPrompt != nil, images: visionImages, onPromptProgress: { [meter = EngineRequestMeter.current] progress in
        // The last prefill batch marks the end of prompt processing for the server timings.
        if progress.processed >= progress.total { meter?.promptDone() }
        onPromptProgress?(progress)
      },
      control: control, thinking: thinking, armed: thinking && request.reasoningControl,
      onLogprobs: request.logprobs == nil ? nil : onLogprobs,
      onReasoning: (thinking || (model.alwaysStreamsStepReasoning && request.thinking != false)) ? onReasoning : nil,
      onSnapshot: { [stages] text in
        if !text.isEmpty { stages?.firstText() }
        if thinking, !text.isEmpty { control?.finishReasoning() }
        await onSnapshot(stops.publishable(offersTools ? MiniCPMToolCalls.visibleText(text) : text))
      })
    // The bridge joined its producer inside the call above; that boundary stays refused.
    stages?.finished()
    var parsed = try GGUFChatProtocol.response(result.json, enabledNames: Set(request.enabledTools.map(\.name)))
    // Row 2551: MiniCPM5 writes calls as <function name="…"><param …>; llama.cpp leaves that spelling in the content.
    if offersTools, parsed.calls.isEmpty, parsed.content.contains(MiniCPMToolCalls.opener) {
      let split = MiniCPMToolCalls.split(parsed.content, tools: request.enabledTools)
      if split.malformed > 0 {
        throw CoreFailure(code: "provider_failure", message: "The model produced an incomplete or malformed tool call. No tool from this turn was dispatched.")
      }
      if !split.calls.isEmpty {
        parsed.content = split.text.trimmingCharacters(in: .whitespacesAndNewlines)
        parsed.calls = split.calls.map { .init(id: $0.id, name: $0.name, arguments: $0.arguments) }
      }
    }
    let match = parsed.calls.isEmpty ? stops.firstMatch(in: parsed.content) : nil
    let finish = !parsed.calls.isEmpty ? "tool_calls" : match != nil ? "stop"
      : result.usage.outputTokens >= maximumTokens ? "length" : "stop"
    var completion = LocalChatCompletion(text: match?.prefix ?? parsed.content, promptTokens: result.usage.promptTokens,
      outputTokens: result.usage.outputTokens, finishReason: finish,
      toolCalls: try parsed.calls.map { .init(id: $0.id, name: $0.name, arguments: try LocalAPIRequest.arguments($0.arguments)) },
      stopSequence: match?.sequence, cachedPromptTokens: result.usage.cachedTokens)
    if let shift = result.usage.contextShift, shift.happened { completion.contextShift = shift }
    if request.logprobs != nil { completion.logprobs = result.logprobs }
    if thinking || (model.alwaysStreamsStepReasoning && request.thinking != false) { completion.reasoning = parsed.reasoning ?? "" }
    // Row 2140: the GGUF turn's reasoning, remembered for the same reason as the MLX one.
    NativeReasoningMemory.record(partition: request.cachePartition, model: nil, completion: completion)
    if qualifying {
      guard let object = try? JSONSerialization.jsonObject(with: result.json) as? [String: Any],
        let ids = object["token_ids"] as? [Int], !ids.isEmpty, ids.count == completion.outputTokens,
        ids.count <= NativeQualificationTokenIDs.maximumCount, ids.allSatisfy({ $0 >= 0 && $0 <= Int(Int32.max) }) else {
        throw CoreFailure(code: "provider_failure", message: "The token identity receipt is incomplete or exceeds its bound.")
      }
      completion.qualificationTokenIDs = ids
    }
    if let usage = result.usage.speculation {
      completion.selfSpeculationUsage = usage.response
      // A GGUF draft model reports the same usage shape as an MLX draft
      // (specs/orvlet-engine-gguf-speculative-decoding-v153-row-653.md).
      if case .draftModel(let id, _)? = speculation, usage.method == "draft-model" {
        completion.draftUsage = LocalDraftUsage(modelID: id, acceptedTokens: usage.accepted,
          rejectedTokens: max(0, usage.proposed - usage.accepted))
      }
      onSpeculation?(usage)
    }
    try request.validateCompletion(completion)
    await onSnapshot(completion.text)
    return completion
  }

  /// Generation without tool-call parsing: raw tokens detokenized into text chunks. `stages` records
  /// the raw-token boundary (specs/orvlet-engine-runtime-parity.md, "Benchmark stages"), and
  /// `producerFaultAfterTokens` is owned benchmark instrumentation that fails the stream mid-way.
  ///
  /// Tokens travel from the generation loop to this request's consumer through a preallocated
  /// `NativeTokenRing` (specs/orvlet-engine-token-ring-row-1276.md): the events stream is pulled, so
  /// the ring is the only buffer, and a consumer that falls `ringCapacity` tokens behind makes
  /// generation wait instead of buffering without bound.
  static func rawTextTask(promptTokenCount: Int, context: ModelContext, iterator: any TokenIteratorProtocol,
    qualificationIDs: NativeQualificationTokenIDs? = nil,
    stages: NativeStageClocks? = nil, producerFaultAfterTokens: Int? = nil,
    ringCapacity: Int = NativeTokenRing.defaultCapacity, ring observed: NativeTokenRing? = nil,
    onFinished: (@Sendable () -> Void)? = nil)
    -> (AsyncStream<Generation>, Task<Void, Never>) {
    let ring = observed ?? NativeTokenRing(capacity: ringCapacity)
    let receipt = NativeRingTokenLoop.Receipt()
    let producer = NativeRingTokenLoop.start(promptTokenCount: promptTokenCount,
      modelConfiguration: context.configuration, tokenizer: context.tokenizer, iterator: iterator,
      ring: ring, receipt: receipt, onFinished: onFinished)
    let reader = NativeRingTextReader(ring: ring, tokenizer: context.tokenizer, producer: producer, receipt: receipt,
      qualificationIDs: qualificationIDs, stages: stages, producerFaultAfterTokens: producerFaultAfterTokens)
    let events = AsyncStream<Generation>(unfolding: { await reader.next() },
      onCancel: { ring.cancel(); producer.cancel() })
    // The caller cancels and awaits this task; it ends when the token loop has synchronized.
    let joined = Task {
      await withTaskCancellationHandler { await producer.value } onCancel: { producer.cancel() }
    }
    return (events, joined)
  }

  /// The logit processor for structured output and log-probabilities, or nil when neither is asked.
  /// Row 2210: a thinking request's constraint opens at the closing reasoning delimiter;
  /// `promptTokens` (the fully rendered prompt) decides whether the template already opened it.
  static func tokenProcessor(context: ModelContext, request: LocalInferenceRequest,
    vocabulary: StructuredOutputVocabulary?, promptTokens: [Int] = []) throws -> NativeTokenProcessor? {
    guard request.responseFormat != nil || request.logprobs != nil else { return nil }
    var endTokens = context.configuration.eosTokenIds
    if let eos = context.tokenizer.eosTokenId { endTokens.insert(eos) }
    for token in context.configuration.extraEOSTokens {
      if let id = context.tokenizer.convertTokenToId(token) { endTokens.insert(id) }
    }
    var constraint: NativeTokenProcessor.Constraint?
    if let format = request.responseFormat {
      guard let vocabulary else {
        throw StructuredOutputVocabulary.unsupported("its tokenizer could not be read as byte-level BPE or SentencePiece")
      }
      guard !endTokens.isEmpty else { throw StructuredOutputVocabulary.unsupported("it declares no end-of-sequence token") }
      let key: String
      switch format {
      case .jsonObject: key = "json_object"
      case .jsonSchema(let schema): key = schema
      case .regex(let pattern): key = "regex:" + pattern
      }
      constraint = .init(matcher: try format.matcher(), vocabulary: vocabulary, schemaKey: key)
    }
    var reasoningGate: NativeTokenProcessor.ReasoningGate?
    var gated = false
    if constraint != nil, request.thinking == true {
      guard let reasoning = context.configuration.reasoningConfig else {
        throw StructuredOutputVocabulary.unsupported(
          "this model declares no reasoning protocol, so the answer cannot be constrained after its reasoning")
      }
      let start = context.tokenizer.encode(text: reasoning.startDelimiter, addSpecialTokens: false)
      let ends = ([reasoning.endDelimiter] + reasoning.implicitEndDelimiters)
        .map { context.tokenizer.encode(text: $0, addSpecialTokens: false) }.filter { !$0.isEmpty }
      guard !ends.isEmpty else {
        throw StructuredOutputVocabulary.unsupported("its reasoning end delimiter cannot be tokenized")
      }
      reasoningGate = .init(start: start, ends: ends)
      gated = ReasoningControlProcessor.endsInside(promptTokens, start: start, ends: ends)
    }
    let tokenizer = context.tokenizer
    let table = vocabulary
    return NativeTokenProcessor(constraint: constraint, endTokens: endTokens, topLogprobs: request.logprobs,
      reasoningGate: reasoningGate, gated: gated,
      tokenBytes: { id in
        if let table, id < table.count, let bytes = table.tokenBytes[id] { return bytes }
        return Array(tokenizer.decode(tokenIds: [id], skipSpecialTokens: false).utf8)
      })
  }

  private static func outputError(_ message: String) -> CoreFailure { .init(code: "provider_failure", message: message) }

  static func ggufSampling(_ sampling: LocalSampling) -> [String: Any] {
    var result: [String: Any] = [:]
    result["top_p"] = sampling.topP
    result["top_k"] = sampling.topK
    result["min_p"] = sampling.minP
    result["seed"] = sampling.seed
    result["repetition_penalty"] = sampling.repetitionPenalty
    result["presence_penalty"] = sampling.presencePenalty
    result["frequency_penalty"] = sampling.frequencyPenalty
    // DRY (llama.cpp's own sampler); absent fields keep llama.cpp's defaults, except the window,
    // which is the whole context as on MLX.
    if let settings = NativeDRYSettings(sampling) {
      result["dry_multiplier"] = settings.multiplier
      result["dry_base"] = settings.base
      result["dry_allowed_length"] = settings.allowedLength
      result["dry_penalty_last_n"] = settings.penaltyLastN
      result["dry_sequence_breakers"] = settings.breakers
    }
    return result
  }
}

/// Strips Cohere2 `<|START_TEXT|>` / `<|END_TEXT|>` and Olala `<|channel_start|>final<|content|>` / `<|channel_end|>`
/// answer-channel wrapper tokens across stream chunks (rows 2987, 3286).
struct CohereTextMarkerFilter {
  static let cohereMarkers = ["<|START_TEXT|>", "<|END_TEXT|>"]
  static let olalaMarkers = [
    "<|channel_start|>final<|content|>",
    "<|channel_start|>analysis<|content|>",
    "<|channel_start|>tools<|content|>",
    "<|channel_end|>",
  ]
  let markers: [String]
  private var pending = ""

  init(markers: [String] = CohereTextMarkerFilter.cohereMarkers) {
    self.markers = markers
  }

  static func applies(tokenizer: any Tokenizer) -> Bool {
    tokenizer.convertTokenToId("<|START_TEXT|>") != nil && tokenizer.convertTokenToId("<|END_TEXT|>") != nil
  }

  static func forTokenizer(_ tokenizer: any Tokenizer) -> CohereTextMarkerFilter? {
    if applies(tokenizer: tokenizer) {
      return CohereTextMarkerFilter(markers: cohereMarkers)
    }
    if tokenizer.convertTokenToId("<|channel_start|>") != nil
      && tokenizer.convertTokenToId("<|content|>") != nil
      && tokenizer.convertTokenToId("<|channel_end|>") != nil
    {
      return CohereTextMarkerFilter(markers: olalaMarkers)
    }
    return nil
  }

  mutating func append(_ chunk: String) -> String {
    guard !chunk.isEmpty else { return "" }
    pending += chunk
    for marker in markers {
      pending = pending.replacingOccurrences(of: marker, with: "")
    }
    var keep = 0
    for marker in markers {
      let limit = min(pending.count, marker.count - 1)
      guard limit > keep else { continue }
      for len in stride(from: limit, through: keep + 1, by: -1) where pending.suffix(len) == marker.prefix(len) {
        keep = len
        break
      }
    }
    let end = pending.index(pending.endIndex, offsetBy: -keep)
    let out = String(pending[..<end])
    pending = String(pending[end...])
    return out
  }

  mutating func finish() -> String {
    var rest = pending
    pending = ""
    for marker in markers {
      rest = rest.replacingOccurrences(of: marker, with: "")
    }
    return rest
  }
}

/// A value shared with a closure that runs on another thread.
final class LockedBox<Value: Sendable>: @unchecked Sendable {
  private let lock = NSLock()
  private var stored: Value
  init(_ value: Value) { stored = value }
  var value: Value {
    get { lock.withLock { stored } }
    set { lock.withLock { stored = newValue } }
  }
}

/// Whether `reasoning` holds a complete `<tool_call>…</tool_call>` or DSML `<DSML calls>…</DSML calls>` (rows 2217, 2462).
func engineHasCompleteToolCall(in reasoning: String) -> Bool {
  if let open = reasoning.range(of: "<tool_call>"),
    reasoning.range(of: "</tool_call>", range: open.upperBound..<reasoning.endIndex) != nil {
    return true
  }
  if let open = reasoning.range(of: DeepSeekV41DSMLStreamParser.callsOpen),
    reasoning.range(of: DeepSeekV41DSMLStreamParser.callsClose, range: open.upperBound..<reasoning.endIndex) != nil {
    return true
  }
  return false
}
