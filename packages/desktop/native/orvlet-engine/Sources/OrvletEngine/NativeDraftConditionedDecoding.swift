// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import MLXLMCommon

enum NativeDraftConditionedDecoding {
  enum Mode: String, Sendable {
    case direct
    case draftConditioned = "draft-conditioned"
  }

  enum Phase: Equatable { case draft, answer }

  struct Usage: Sendable, Equatable {
    let dccdDraftTokens: Int
    let dccdConstrainedTokens: Int
    let dccdKvPrefixReused: Bool
  }

  static let defaultDraftTokens = 128
  static let cue = "\nFinal JSON:\n"

  static func validate(_ request: LocalInferenceRequest) throws {
    guard request.constrainedMode == .draftConditioned else { return }
    switch request.responseFormat {
    case .jsonObject?, .jsonSchema?: break
    default: throw LocalAPIInputError.invalid("draft-conditioned mode requires a JSON response format.")
    }
    guard (1...1024).contains(request.draftMaxTokens),
      request.rawPrompt == nil, !request.needsToolProtocol, request.thinking != true,
      request.logprobs == nil, request.controls.isEmpty, request.stop.isEmpty,
      request.prediction == nil, !EngineImageInput.hasImages(request), !EngineImageInput.hasAudio(request),
      !EngineImageInput.hasVideo(request) else {
      throw LocalAPIInputError.invalid("draft-conditioned mode supports text chat with JSON output and no tools, thinking controls, stop sequences, predictions or logprobs.")
    }
  }

  /// Both phases advance the same live prefix. EOS is a phase signal and is never forwarded.
  /// If the draft spells the transition cue itself, finish forwarding that cue exactly once.
  static func decode(
    cueTokens: [Int], endTokens: Set<Int>, draftLimit: Int, answerLimit: Int,
    prefill: () throws -> Void, advance: ([Int]) throws -> Void,
    sample: (Phase) throws -> Int
  ) throws -> (answer: [Int], reachedLimit: Bool, usage: Usage) {
    precondition(!cueTokens.isEmpty)
    try prefill()
    var draft: [Int] = []
    var sampledCue = false
    for _ in 0..<draftLimit {
      try Task.checkCancellation()
      let token = try sample(.draft)
      if endTokens.contains(token) { break }
      try advance([token])
      draft.append(token)
      if draft.suffix(cueTokens.count).elementsEqual(cueTokens) {
        sampledCue = true
        break
      }
    }
    if !sampledCue { try advance(cueTokens) }

    var answer: [Int] = []
    for _ in 0..<answerLimit {
      try Task.checkCancellation()
      let token = try sample(.answer)
      if endTokens.contains(token) { break }
      answer.append(token)
      if answer.count < answerLimit { try advance([token]) }
    }
    return (answer, answer.count == answerLimit,
      Usage(dccdDraftTokens: draft.count, dccdConstrainedTokens: answer.count, dccdKvPrefixReused: true))
  }

  static func draftRequest(_ request: LocalInferenceRequest) -> LocalInferenceRequest {
    var draftRequest = request
    let schemaInstruction = request.formatInstruction ?? request.responseFormat?.instruction ?? ""
    draftRequest.formatInstruction = """
      Briefly plan the answer in natural language, then write Final JSON: on its own line. Apply the following instruction to the answer after that line.
      \(schemaInstruction)
      """
    return draftRequest
  }

  static func generate(
    context: ModelContext, request: LocalInferenceRequest, contextLimit: Int,
    vocabulary: StructuredOutputVocabulary?, kvCacheConfiguration: KVCacheConfiguration?,
    onPromptProgress: (@Sendable (LocalPromptProgress) -> Void)?,
    onSnapshot: @escaping @Sendable (String) async -> Void
  ) async throws -> LocalChatCompletion {
    let tokenizer = context.tokenizer
    guard let processor = try NativeAPIGeneration.tokenProcessor(context: context, request: request, vocabulary: vocabulary) else {
      throw LocalAPIInputError.invalid("Draft-conditioned decoding requires a structured-output grammar.")
    }
    let cueTokens = tokenizer.encode(text: cue, addSpecialTokens: false)
    guard !cueTokens.isEmpty, cueTokens.count <= cue.utf8.count else {
      throw StructuredOutputVocabulary.unsupported("the transition cue could not be encoded within its token allowance")
    }
    if context.model is NativeDreamDiffusionModel || context.model is NativeCloverMoeModel {
      throw CoreFailure(code: "unavailable_capability", message: "Draft-conditioned JSON requires an autoregressive model.")
    }
    let (input, _) = try await NativeChatInput.prepare(context: context, request: draftRequest(request))
    guard input.image == nil, input.video == nil, input.audio == nil, input.text.mask == nil else {
      throw CoreFailure(code: "unavailable_capability", message: "Draft-conditioned JSON supports unpadded text input.")
    }
    let promptTokens = input.text.tokens.asArray(Int.self)
    let available = contextLimit - promptTokens.count - cueTokens.count
    guard !promptTokens.isEmpty, available >= 2 else {
      throw CoreFailure(code: "context_too_large", message: "The context must fit the draft, transition cue and at least one JSON token.")
    }
    let answerReserve = min(request.maxTokens ?? 1, available - 1)
    let draftLimit = min(request.draftMaxTokens, available - answerReserve)
    let answerLimit = try LocalAPIRequest.outputTokens(requested: request.maxTokens,
      promptTokens: promptTokens.count + draftLimit + cueTokens.count, contextTokens: contextLimit)

    let sampling = request.sampling
    let parameters = GenerateParameters(maxTokens: draftLimit + answerLimit, kvCache: kvCacheConfiguration,
      temperature: Float(request.temperature ?? 0.7), topP: Float(sampling.topP ?? 1),
      topK: sampling.topK ?? 0, minP: Float(sampling.minP ?? 0),
      repetitionPenalty: sampling.repetitionPenalty.map { Float($0) },
      presencePenalty: sampling.presencePenalty.map { Float($0) },
      frequencyPenalty: sampling.frequencyPenalty.map { Float($0) },
      prefill: NativePromptBoundary.prefill, seed: sampling.seed)
    let sampler = parameters.sampler()
    var penalties = parameters.processor()
    penalties?.prompt(input.text.tokens)
    var dry = NativeDRYSettings(sampling).map {
      DRYLogitProcessor(settings: $0, breakers: $0.breakerTokens(vocabulary: vocabulary, tokenizer: tokenizer),
        history: promptTokens)
    }
    let pacing = EnginePowerPacingProcessor()
    var endTokens = context.configuration.eosTokenIds
    if let id = tokenizer.eosTokenId { endTokens.insert(id) }
    for value in context.configuration.extraEOSTokens {
      if let id = tokenizer.convertTokenToId(value) { endTokens.insert(id) }
    }

    let model = context.model
    let cache = try model.newCache(parameters: parameters)
    guard !cache.isEmpty else {
      throw CoreFailure(code: "unavailable_capability", message: "The model has no live cache for draft-conditioned JSON.")
    }
    defer { MLX.Stream.defaultStream.synchronize() }
    let started = ContinuousClock.now
    func report(_ count: Int) {
      let elapsed = started.duration(to: .now).components
      onPromptProgress?(.init(processed: count, total: promptTokens.count, cached: 0,
        elapsedMs: Int(elapsed.seconds * 1000 + elapsed.attoseconds / 1_000_000_000_000_000)))
    }
    var row: MLXArray?
    var state: LMOutput.State?
    func keep(_ result: LMOutput) throws {
      try NativeForwardFailureLatch.checkCurrent()
      row = result.logits[0..., -1, 0...]
      state = result.state
    }

    let result = try decode(cueTokens: cueTokens, endTokens: endTokens,
      draftLimit: draftLimit, answerLimit: answerLimit, prefill: {
        report(0)
        var prefill = parameters.prefill
        prefill.progress = { processed, _ in
          let elapsed = started.duration(to: .now).components
          onPromptProgress?(.init(processed: processed, total: promptTokens.count, cached: 0,
            elapsedMs: Int(elapsed.seconds * 1000 + elapsed.attoseconds / 1_000_000_000_000_000)))
        }
        switch try model.prepare(input, cache: cache, state: nil, prefill: prefill) {
        case .logits(let output): try keep(output)
        case .tokens(let tokens):
          try keep(withPreparedCache(cache, lengths: tokens.sequenceLengths) {
            model(tokens[text: .newAxis], cache: cache, state: nil)
          })
        }
        report(promptTokens.count)
        EngineRequestMeter.current?.promptDone()
      }, advance: { tokens in
        try autoreleasepool {
          // Forward the cue as ordinary decoder inputs, keeping model-specific decode state.
          for token in tokens {
            let id = MLXArray(Int32(token))
            penalties?.didSample(token: id)
            dry?.didSample(token: id)
            let input = LMInput.Text(tokens: id.reshaped(1, 1))
            try keep(model(input, cache: cache, state: state))
          }
        }
      }, sample: { phase in
        try autoreleasepool {
          guard var logits = row else {
            throw CoreFailure(code: "provider_failure", message: "Draft-conditioned decoding produced no logits.")
          }
          logits = pacing.process(logits: logits)
          logits = penalties?.process(logits: logits) ?? logits
          logits = dry?.process(logits: logits) ?? logits
          if phase == .answer { logits = processor.process(logits: logits) }
          let id = sampler.sample(logits: logits)
          if phase == .answer {
            processor.didSample(token: id)
            if processor.deadEnd {
              throw CoreFailure(code: "provider_failure", message: "The constrained JSON grammar has no valid continuation.")
            }
          }
          return id.item(Int.self)
        }
      })
    let output = tokenizer.decode(tokenIds: result.answer, skipSpecialTokens: false)
    guard request.responseFormat?.validate(text: output) == true else {
      throw CoreFailure(code: "provider_failure", message: "Draft-conditioned decoding did not complete a valid JSON answer.")
    }
    var completion = LocalChatCompletion(text: output, promptTokens: promptTokens.count,
      outputTokens: result.usage.dccdDraftTokens + result.answer.count,
      finishReason: result.reachedLimit ? "length" : "stop")
    completion.dccdUsage = result.usage
    try request.validateCompletion(completion)
    try Task.checkCancellation()
    await onSnapshot(output)
    return completion
  }
}

extension LocalChatCompletion {
  func openAIUsageWithDCCD() -> [String: Any] {
    var usage = openAIUsage()
    if let dccdUsage {
      usage["dccdDraftTokens"] = dccdUsage.dccdDraftTokens
      usage["dccdConstrainedTokens"] = dccdUsage.dccdConstrainedTokens
      usage["dccdKvPrefixReused"] = dccdUsage.dccdKvPrefixReused
    }
    return usage
  }
}
