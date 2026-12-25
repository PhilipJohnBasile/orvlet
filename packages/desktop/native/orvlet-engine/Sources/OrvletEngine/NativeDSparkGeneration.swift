// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import MLXLMCommon

/// One API turn decoded through a loaded DSpark package (specs/orvlet-engine-dspark-speculation-row1583.md,
/// "Serving"). The target verifies every proposal; greedy output equals plain greedy decoding, and sampled
/// output follows the target distribution (seeded requests keep row 504's seeded-sequential rule). A request
/// the route cannot serve is refused with a reason rather than silently decoded another way: the user
/// chooses another route by reloading without the draft.
enum NativeDSparkGeneration {
  /// Why `request` cannot be served on the DSpark route, or nil when it can.
  static func refusal(_ request: LocalInferenceRequest) -> String? {
    // Row 1693: a guided request is admitted; its grammar masks the target distribution and the
    // verifier ends the prefix at the first draft token the grammar rejects. A seeded request keeps
    // row 504's seeded-sequential rule, which samples without the matcher, so the pair is refused
    // rather than served unconstrained.
    guard NativeSpeculativeGeneration.accepts(request, allowResponseFormat: true)
      || NativeSpeculativeGeneration.acceptsPlainText(request, allowResponseFormat: true) else {
      return "this request needs logprobs, thinking, a raw prompt, DRY or logit controls"
    }
    if request.responseFormat != nil, request.sampling.seed != nil {
      return "a seeded request cannot also constrain its output with a grammar"
    }
    if EngineImageInput.hasImages(request) || EngineImageInput.hasAudio(request) { return "it carries image or audio input" }
    let sampling = request.sampling
    if (request.temperature ?? 0.7) > 0 {
      if sampling.minP.map({ $0 > 0 }) == true || sampling.repetitionPenalty.map({ $0 != 1 }) == true
        || sampling.presencePenalty.map({ $0 != 0 }) == true || sampling.frequencyPenalty.map({ $0 != 0 }) == true {
        return "sampled DSpark verification supports temperature, top-k and top-p only"
      }
    }
    return nil
  }

  static func message(_ reason: String) -> String {
    "The loaded model speculates with a DSpark draft, which cannot serve this request: \(reason). "
      + "Reload the model without the draft model to serve it."
  }

  static func generate(main: ModelContainer, dspark: NativeDSparkPackage, request: LocalInferenceRequest,
    contextLimit: Int, vocabulary: StructuredOutputVocabulary? = nil,
    onSnapshot: @escaping @Sendable (String) async -> Void) async throws -> LocalChatCompletion {
    if let reason = refusal(request) { throw CoreFailure(code: "unavailable_capability", message: message(reason)) }
    return try await main.perform { context in
      let (input, tools) = try await NativeChatInput.prepare(context: context, request: request)
      guard input.image == nil, input.video == nil, input.audio == nil else {
        throw CoreFailure(code: "unavailable_capability", message: message("it carries image, video or audio input"))
      }
      let promptTokens = input.text.tokens.asArray(Int.self)
      let maximumTokens = try LocalAPIRequest.outputTokens(requested: request.maxTokens,
        promptTokens: promptTokens.count, contextTokens: contextLimit)
      let temperature = Float(request.temperature ?? 0.7)
      var sampling: NativeDSparkSampling? = temperature > 0
        ? NativeDSparkSampling(temperature: temperature, topK: request.sampling.topK ?? 0,
          topP: Float(request.sampling.topP ?? 1), seed: request.sampling.seed.map { UInt64(truncatingIfNeeded: $0) })
        : nil
      sampling?.unseededKey = UInt64.random(in: 0 ... UInt64.max)
      let grammar = try NativeDSparkStructuredGrammar.make(
        request: request, vocabulary: vocabulary, tokenizer: context.tokenizer)
      let target = try NativeDFlashMLXTarget(model: context.model, cache: try context.model.newCache(parameters: nil),
        layerIDs: dspark.configuration.targetLayerIDs)
      let failure = NativeDFlashFailure()
      let sink = NativeDSparkStatisticsSink()
      var iterator = try NativeDSparkIterator(prompt: promptTokens, target: target,
        backbone: NativeDSparkQwen3Backbone(weights: dspark.weights, proposals: dspark.proposals),
        head: dspark.weights.head, profile: dspark.estimator.profile, maxTokens: maximumTokens,
        pacing: EnginePowerPacingProcessor(), failure: failure, sampling: sampling, grammar: grammar,
        estimator: dspark.estimator,
        seededSampler: request.sampling.seed.map { seed in
          GenerateParameters(temperature: temperature, topP: Float(request.sampling.topP ?? 1),
            topK: request.sampling.topK ?? 0, seed: UInt64(truncatingIfNeeded: seed)).sampler()
        })
      iterator.statisticsSink = sink
      return try await NativeDFlashGeneration.serve(iterator: iterator, context: context, request: request, tools: tools,
        promptTokens: promptTokens, id: dspark.id, telemetry: dspark.draftTelemetry, failure: failure,
        onSnapshot: onSnapshot) { completion in
        let statistics = sink.value
        dspark.statistics.record(statistics)
        if completion.draftUsage == nil {
          completion.draftUsage = LocalDraftUsage(modelID: dspark.id, acceptedTokens: statistics.acceptedTokens,
            rejectedTokens: statistics.draftedTokens - statistics.acceptedTokens,
            draftWidths: statistics.scheduledLengthHistogram)
        }
        completion.draftUsage?.dspark = statistics
      }
    }
  }
}
