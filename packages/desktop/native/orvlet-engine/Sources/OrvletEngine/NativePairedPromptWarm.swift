// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import MLXLMCommon

/// Row 2169: the idle prefill of a conversation when a plain draft model is resident. The target and
/// the draft keep one paired prompt cache under one reuse key (the draft path of
/// specs/orvlet-engine-runtime-parity.md, "Draft models"), so both halves must be prefilled
/// together: a target-only prefill would make the next turn reject both halves and re-read
/// everything, reporting no reused tokens at all.
///
/// The rendering is the ordinary chat request's (the target's own processor and chat template); the
/// draft consumes the same token ids the target was fed, exactly as a drafted turn does. Nothing is
/// generated: each iterator's creation evaluates the prefill and stops at its boundary.
enum NativePairedPromptWarm {
  static func warm(context: ModelContext, draft: NativeDraftModel, request: LocalInferenceRequest,
    contextLimit: Int, reuse: NativePromptReuse, reuseKey: String,
    kvCacheConfiguration: KVCacheConfiguration?) async throws -> NativeAPIGeneration.WarmReceipt {
    let draftContainer = draft.container
    let owned = NativeUncheckedBox(value: context)
    return try await draftContainer.perform { draftContext in
      let held = NativeUncheckedBox(value: draftContext)
      return try await run(context: owned.value, draftContext: held.value, draft: draft, request: request,
        contextLimit: contextLimit, reuse: reuse, reuseKey: reuseKey, kvCacheConfiguration: kvCacheConfiguration)
    }
  }

  private static func run(context: ModelContext, draftContext: ModelContext, draft: NativeDraftModel,
    request: LocalInferenceRequest, contextLimit: Int, reuse: NativePromptReuse, reuseKey: String,
    kvCacheConfiguration: KVCacheConfiguration?) async throws -> NativeAPIGeneration.WarmReceipt {
    guard request.rawPrompt == nil else {
      throw CoreFailure(code: "invalid_input", message: "Raw prompts keep no cache to warm.")
    }
    guard !EngineImageInput.hasAudio(request) else {
      throw CoreFailure(code: "invalid_input", message: "Only text prompts can be warmed; audio prompts are not kept in a cache.")
    }
    let promptTokens = try await NativeIdlePromptWarm.stablePrompt(context: context, request: request)
    guard !promptTokens.isEmpty, promptTokens.count < contextLimit else {
      throw CoreFailure(code: "invalid_input", message: "The prompt does not fit the loaded model's context.")
    }
    let parameters = GenerateParameters(maxTokens: 1, kvCache: kvCacheConfiguration, temperature: 0,
      prefill: NativePromptBoundary.prefill)
    let partition = request.cachePartition
    let mainSchedule = NativePromptSchedule.forModel(context.model, tokens: promptTokens.count)
    let draftSchedule = NativePromptSchedule.forModel(draftContext.model, tokens: promptTokens.count)
    let paired = NativePromptReuse.beginPaired(main: reuse, draft: draft.reuse, partition: partition)
    let reused = NativePromptReuse.takePaired(main: reuse, draft: draft.reuse, key: reuseKey,
      partition: partition, prompt: promptTokens, mainSchedule: mainSchedule, draftSchedule: draftSchedule,
      admission: paired)
    if let reused, reused.tokens == promptTokens.count, let mainRow = reused.mainBoundary,
      let draftRow = reused.draftBoundary {
      // Both kept caches already cover this exact conversation: keep them as they are.
      guard NativePromptReuse.stagePaired(main: reuse, draft: draft.reuse, key: reuseKey, partition: partition,
        prompt: promptTokens, mainCache: reused.main, draftCache: reused.draft,
        mainBoundary: mainRow, draftBoundary: draftRow, admission: paired) else {
        reuse.discardRunning(); draft.reuse.discardRunning()
        throw CoreFailure(code: "provider_failure", message: "The prefilled prompt could not be kept.")
      }
      return NativeAPIGeneration.WarmReceipt(promptTokens: promptTokens.count,
        cachedTokens: promptTokens.count, keptTokens: promptTokens.count)
    }
    let mainCache = try reused?.main ?? context.model.newCache(parameters: parameters)
    let draftCache = try reused?.draft ?? draftContext.model.newCache(parameters: parameters)
    let fed = LMInput(tokens: MLXArray(promptTokens[(reused?.tokens ?? 0)...].map { Int32($0) }))
    // The follow-up this warm serves is a cold paired prefill, so both halves use the even tail (row 2157).
    let mainPrefillSchedule = NativePromptSchedule.prefill(mainSchedule, model: context.model,
      tokens: promptTokens.count, reused: reused != nil)
    let draftPrefillSchedule = NativePromptSchedule.prefill(draftSchedule, model: draftContext.model,
      tokens: promptTokens.count, reused: reused != nil)
    let mainBoundary = NativePromptBoundary(context.model, replay: reused?.mainBoundary, enabled: true,
      schedule: mainPrefillSchedule, reusedPositions: reused?.tokens ?? 0)
    let draftBoundary = NativePromptBoundary(draftContext.model, replay: reused?.draftBoundary, enabled: true,
      schedule: draftPrefillSchedule, reusedPositions: reused?.tokens ?? 0)
    let pipeline = NativeSamplingPipeline(parameters: parameters, promptTokens: promptTokens)
    do {
      // Each iterator's creation evaluates its prefill and captures its boundary; no token is sampled.
      _ = try TokenIterator(input: fed, model: mainBoundary, cache: mainCache, parameters: pipeline.parameters)
      try Task.checkCancellation()
      _ = try TokenIterator(input: fed, model: draftBoundary, cache: draftCache, parameters: pipeline.parameters)
      try Task.checkCancellation()
      guard let mainRow = mainBoundary.captured, let draftRow = draftBoundary.captured else {
        throw CoreFailure(code: "unavailable_capability",
          message: "This model's prompt cannot be kept (its prefill has no reusable boundary).")
      }
      guard NativePromptReuse.stagePaired(main: reuse, draft: draft.reuse, key: reuseKey, partition: partition,
        prompt: promptTokens, mainCache: mainCache, draftCache: draftCache,
        mainBoundary: mainRow, draftBoundary: draftRow, admission: paired) else {
        throw CoreFailure(code: "provider_failure", message: "The prefilled prompt could not be kept.")
      }
    } catch {
      // A failed or cancelled prefill keeps nothing for this partition on either side.
      reuse.discardRunning()
      draft.reuse.discardRunning()
      throw error
    }
    return NativeAPIGeneration.WarmReceipt(promptTokens: promptTokens.count,
      cachedTokens: reused?.tokens ?? 0, keptTokens: promptTokens.count)
  }
}
