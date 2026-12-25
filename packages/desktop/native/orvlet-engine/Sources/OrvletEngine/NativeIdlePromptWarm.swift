// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import MLXLMCommon

/// Rows 2018 and 2169: what an idle prefill feeds the model. A chat template may render a trailing
/// assistant message differently from the same message once a user message follows it (Qwen3 adds an
/// empty think block to the last assistant turn only), so rendering "the conversation through the
/// reply" as the final message would diverge from the next request right after the previous prompt
/// and the follow-up would reuse nothing. The prefill therefore renders the conversation *with a next
/// user message* — twice, with two different placeholders — and keeps only the tokens both renders
/// share: exactly the prefix every real follow-up renders.
enum NativeIdlePromptWarm {
  /// The tokens of `request`'s conversation (reply included) that any next user message renders
  /// identically, or nil when the rendering cannot be used (images, audio, a prompt the template
  /// prepares as embeddings).
  static func stablePrompt(context: ModelContext, request: LocalInferenceRequest) async throws -> [Int] {
    func render(_ placeholder: String) async throws -> [Int] {
      var next = request
      next.messages.append(LocalChatMessage(role: .user, content: placeholder))
      let (input, _) = try await NativeChatInput.prepare(context: context, request: next)
      guard input.text.mask == nil, input.image == nil, input.video == nil, input.audio == nil else {
        throw CoreFailure(code: "invalid_input", message: "Only text prompts can be warmed.")
      }
      return input.text.tokens.asArray(Int.self)
    }
    let first = try await render("a")
    let second = try await render("b")
    var shared = 0
    while shared < min(first.count, second.count), first[shared] == second[shared] { shared += 1 }
    guard shared > 0 else { throw CoreFailure(code: "invalid_input", message: "The conversation has no stable prefix to prefill.") }
    return Array(first[..<shared])
  }

  /// The single-model warm: the stable prompt prefilled into the partition's kept cache (the draft
  /// route has `NativePairedPromptWarm`). Same take, boundary and staging as cache warming.
  static func warm(context: ModelContext, request: LocalInferenceRequest, contextLimit: Int,
    reuse: NativePromptReuse, reuseKey: String, kvCacheConfiguration: KVCacheConfiguration?) async throws
    -> NativeAPIGeneration.WarmReceipt {
    guard request.rawPrompt == nil, !EngineImageInput.hasAudio(request) else {
      throw CoreFailure(code: "invalid_input", message: "Only text prompts keep a cache to warm.")
    }
    let promptTokens = try await stablePrompt(context: context, request: request)
    guard promptTokens.count < contextLimit else {
      throw CoreFailure(code: "invalid_input", message: "The prompt does not fit the loaded model's context.")
    }
    let parameters = GenerateParameters(maxTokens: 1, kvCache: kvCacheConfiguration, temperature: 0,
      prefill: NativePromptBoundary.prefill)
    let partition = request.cachePartition
    let schedule = NativePromptSchedule.forModel(context.model, tokens: promptTokens.count)
    let admission = reuse.begin(partition: partition)
    let reused = reuse.take(admission: admission, key: reuseKey, partition: partition, prompt: promptTokens, schedule: schedule)
    let cache = try reused?.cache ?? context.model.newCache(parameters: parameters)
    let fed = reused.map { LMInput(tokens: MLXArray(promptTokens[$0.tokens...].map { Int32($0) })) }
      ?? LMInput(tokens: MLXArray(promptTokens.map { Int32($0) }))
    // The follow-up this warm serves is itself a cold prefill, so it uses the same even tail (row 2157).
    let prefillSchedule = NativePromptSchedule.prefill(schedule, model: context.model, tokens: promptTokens.count,
      parameters: parameters.prefill, reused: reused != nil)
    let boundary = NativePromptBoundary(context.model, replay: reused?.boundary, enabled: true,
      schedule: prefillSchedule, reusedPositions: reused?.tokens ?? 0, resumedSchedule: reused?.resumedSchedule)
    let pipeline = NativeSamplingPipeline(parameters: parameters, promptTokens: promptTokens, dry: nil)
    _ = try TokenIterator(input: fed, model: boundary, cache: cache, parameters: pipeline.parameters,
      components: pipeline.components)
    try Task.checkCancellation()
    guard let row = boundary.captured else {
      throw CoreFailure(code: "unavailable_capability",
        message: "This model's prompt cannot be kept (its prefill has no reusable boundary).")
    }
    _ = reuse.stage(admission: admission, key: reuseKey, partition: partition, prompt: promptTokens, cache: cache, boundary: row)
    return NativeAPIGeneration.WarmReceipt(promptTokens: promptTokens.count, cachedTokens: reused?.tokens ?? 0,
      keptTokens: promptTokens.count)
  }
}
