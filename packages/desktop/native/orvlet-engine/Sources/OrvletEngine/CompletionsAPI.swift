// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation

/// OpenAI's legacy text completions, `POST /v1/completions` (specs/orvlet-engine-runtime-parity.md,
/// "Raw completions"), for fill-in-the-middle clients such as editor ghost text. The prompt is
/// tokenized as sent, without a chat template. The request is translated to the Chat Completions shape
/// and validated by `LocalAPIRequest` (limits, sampling, stop sequences), then marked raw.
struct CompletionsAPI {
  static let route = "/v1/completions"
  static let allowedFields: Set<String> = [
    "model", "prompt", "max_tokens", "temperature", "top_p", "top_k", "min_p", "seed", "stop", "presence_penalty",
    "frequency_penalty", "repetition_penalty", "stream", "stream_options", "n", "echo", "best_of", "suffix", "user",
    "dry_multiplier", "dry_base", "dry_allowed_length", "dry_penalty_last_n", "dry_sequence_breakers", "return_progress",
    "guided_regex", "priority", "n_keep", "lora", "prediction", "logprobs",
    "prompt_logprobs", "token_fingerprint",
  ]

  let responder: any LocalModelResponding

  static func matches(_ path: String) -> Bool { path == route || path == route + "/" }

  static func invalid(_ message: String) -> LocalAPIInputError { .invalid(message) }

  private static func present(_ value: Any?) -> Any? { value is NSNull ? nil : value }

  /// The prompt, the Chat Completions body carrying it, and whether the answer streams.
  static func translate(_ object: [String: Any]) throws -> (prompt: String, body: [String: Any], stream: Bool) {
    for key in object.keys.sorted() where !allowedFields.contains(key) && !LocalSamplingControls.fields.contains(key)
      && present(object[key]) != nil {
      throw invalid("The field '\(key)' is not supported on /v1/completions; it is refused rather than ignored.")
    }
    let prompt: String
    switch present(object["prompt"]) {
    case let text as String: prompt = text
    case let list as [Any] where list.count == 1 && list[0] is String: prompt = list[0] as! String
    case is [Any]: throw invalid("prompt must be one string; several prompts or token ids are not supported.")
    default: throw invalid("prompt is required and must be a string.")
    }
    guard !prompt.isEmpty else { throw invalid("prompt must not be empty.") }
    for (key, only) in [("n", 1), ("best_of", 1)] {
      if let value = present(object[key]) {
        guard let number = value as? NSNumber, CFGetTypeID(number) != CFBooleanGetTypeID(), number.doubleValue == Double(only) else {
          throw invalid("\(key) must be \(only): the Orvlet Engine returns one completion.")
        }
      }
    }
    if let echo = present(object["echo"]) {
      guard let flag = echo as? NSNumber, CFGetTypeID(flag) == CFBooleanGetTypeID(), !flag.boolValue else {
        throw invalid("echo must be false: the answer holds only the generated text.")
      }
    }
    if let suffix = present(object["suffix"]) {
      guard let text = suffix as? String, text.isEmpty else {
        throw invalid("suffix is not supported: format the fill-in-the-middle prompt with the model's own tokens in prompt.")
      }
    }
    if let user = present(object["user"]), !(user is String) { throw invalid("user must be a string.") }
    var body: [String: Any] = ["messages": [["role": "user", "content": prompt]], "stream": false]
    for key in ["model", "max_tokens", "temperature", "top_p", "top_k", "min_p", "seed", "stop", "presence_penalty",
      "frequency_penalty", "repetition_penalty", "dry_multiplier", "dry_base", "dry_allowed_length", "dry_penalty_last_n",
      "dry_sequence_breakers", "return_progress", "guided_regex", "n_keep"] {
      if let value = present(object[key]) { body[key] = value }
    }
    // Legacy `logprobs` is a count of alternatives (row 553); the chat parser's boolean plus
    // `top_logprobs` carries it, so bounds and values stay the chat route's.
    if let value = present(object["logprobs"]) {
      guard let number = value as? NSNumber, CFGetTypeID(number) != CFBooleanGetTypeID(),
        number.doubleValue.rounded() == number.doubleValue, (0...20).contains(number.doubleValue) else {
        throw invalid("logprobs must be an integer from 0 to 20.")
      }
      body["logprobs"] = true
      body["top_logprobs"] = number.intValue
    }
    // An explicit JSON null is forwarded so the chat parser refuses it instead of ignoring it.
    if let lora = object["lora"] { body["lora"] = lora }
    if let prediction = object["prediction"] { body["prediction"] = prediction }
    let stream: Bool
    if let value = present(object["stream"]) {
      guard let flag = value as? NSNumber, CFGetTypeID(flag) == CFBooleanGetTypeID() else { throw invalid("stream must be a boolean.") }
      stream = flag.boolValue
    } else { stream = false }
    // The chat body is parsed as non-streaming; progress needs the real stream flag.
    if stream, present(object["return_progress"]) != nil { body["stream"] = true }
    if let options = present(object["stream_options"]) {
      guard let options = options as? [String: Any], Set(options.keys).isSubset(of: ["include_usage"]) else {
        throw invalid("stream_options supports only include_usage.")
      }
      body["stream_options"] = options
    }
    return (prompt, body, stream)
  }

  static func inferenceRequest(_ object: [String: Any]) throws -> (LocalAPIRequest, Bool) {
    let translated = try translate(object)
    var request = try LocalAPIRequest(body: JSONSerialization.data(withJSONObject: translated.body), anthropic: false)
    request.inference.rawPrompt = translated.prompt
    request.inference.controls = try LocalSamplingControls.parse(object, route: .completions)
    if request.inference.controls.tokenHealing, translated.prompt.hasSuffix("<|fim_middle|>"),
      translated.prompt.contains("<|fim_prefix|>"), translated.prompt.contains("<|fim_suffix|>") {
      request.inference.controls.tokenHealing = false
    }
    try request.inference.controls.validate(request.inference)
    return (request, translated.stream)
  }

  func serve(_ client: Int32, method: String, body: Data, allowsModelLoad: Bool) async -> EngineRouteOutcome {
    guard method == "POST" else { return EngineWire.error(client, status: 405, "\(method) is not allowed on \(Self.route).", anthropic: false) }
    let listing = await responder.modelListing()
    var request: LocalAPIRequest
    let stream: Bool, model: String
    do {
      guard body.count <= LocalAPIRequest.maximumBodyBytes,
        let object = try? JSONSerialization.jsonObject(with: body) as? [String: Any] else { throw Self.invalid("A JSON object body is required.") }
      (request, stream) = try Self.inferenceRequest(object)
      if !allowsModelLoad { request.inference.allowsModelLoad = false }
      try Self.applyReceiptOptions(object, stream: stream, to: &request.inference)
      switch request.resolveModel(in: listing) {
      case .resolved(let name): model = name
      case .noneLoaded: throw Self.invalid("No model is loaded in the Orvlet Engine and none is available. Add an MLX or GGUF model, then retry.")
      case .unnamed: throw Self.invalid("No model is loaded in the Orvlet Engine, so name one: GET /v1/models lists the models on this Mac.")
      case .unknown(let requested):
        throw CoreFailure(code: "model_not_found", message: "This endpoint does not serve '\(requested)'. It serves: \(LocalModelServer.names(listing)).")
      }
    } catch { return EngineWire.failure(client, error, anthropic: false) }
    let id = "cmpl-" + ResponsesAPI.randomID()
    let created = Int(Date().timeIntervalSince1970)
    if !stream {
      do {
        let completion = try await responder.complete(model: model, request: request.inference)
        try Self.validate(completion, request: request.inference)
        var answer: [String: Any] = ["id": id, "object": "text_completion", "created": created, "model": model,
          "choices": [["index": 0, "text": completion.text, "finish_reason": completion.finishReason,
            "logprobs": completion.logprobs.map { LocalTokenLogprob.legacyWire($0, startOffset: 0) } as Any? ?? NSNull()]],
          "usage": Self.usage(completion)]
        if let timings = EngineRequestMeter.current?.llamaTimings(completion) { answer["timings"] = timings }
        if request.inference.replyFingerprintRequested, let ids = completion.qualificationTokenIDs,
          let seed = request.inference.sampling.seed {
          answer["orvlet_token_fingerprint"] = LocalReplyReceipt.wire(fingerprint: ids, seed: seed)
        }
        if let scored = completion.promptLogprobs { answer["prompt_logprobs"] = LocalReplyReceipt.wire(prompt: scored) }
        var outcome = EngineWire.json(client, status: 200, answer)
        outcome.model = model; outcome.completion = completion
        return outcome
      } catch {
        var outcome = EngineWire.failure(client, error, anthropic: false)
        outcome.model = model
        return outcome
      }
    }
    return await streamed(client, request: request.inference, id: id, created: created, model: model, includeUsage: request.includeUsage)
  }

  /// `prompt_logprobs` (0...20 alternatives) and `token_fingerprint` (boolean) are opt-in, non-streamed, and bounded
  /// (specs/orvlet-engine-completion-receipts-row-2023.md). A fingerprint request pins the seed it reports.
  static func applyReceiptOptions(_ object: [String: Any], stream: Bool, to inference: inout LocalInferenceRequest) throws {
    if let value = present(object["prompt_logprobs"]) {
      guard let number = value as? NSNumber, CFGetTypeID(number) != CFBooleanGetTypeID(),
        number.doubleValue.rounded() == number.doubleValue, (0...Double(LocalReplyReceipt.maximumAlternatives)).contains(number.doubleValue) else {
        throw invalid("prompt_logprobs must be an integer from 0 to \(LocalReplyReceipt.maximumAlternatives).")
      }
      guard !stream else { throw invalid("prompt_logprobs is not available on a streamed completion.") }
      inference.promptLogprobs = number.intValue
    }
    if let value = present(object["token_fingerprint"]) {
      guard let flag = value as? NSNumber, CFGetTypeID(flag) == CFBooleanGetTypeID() else { throw invalid("token_fingerprint must be a boolean.") }
      guard !stream else { throw invalid("token_fingerprint is not available on a streamed completion.") }
      if flag.boolValue {
        inference.replyFingerprintRequested = true
        inference.qualificationTokenIDsRequested = true
        if inference.sampling.seed == nil { inference.sampling.seed = UInt64.random(in: 0...UInt64(UInt32.max)) }
      }
    }
  }

  static func usage(_ completion: LocalChatCompletion) -> [String: Any] {
    completion.openAIUsage(includePromptCache: false)
  }

  /// A raw completion is text only: no tool calls, and the chat checks (stop sequences, limits).
  static func validate(_ completion: LocalChatCompletion, request: LocalInferenceRequest) throws {
    guard completion.toolCalls.isEmpty, completion.reasoning == nil else {
      throw CoreFailure(code: "provider_failure", message: "The model returned tool calls or reasoning for a raw completion.")
    }
    guard request.logprobs == nil || completion.logprobs != nil else {
      throw CoreFailure(code: "provider_failure", message: "The model returned no log-probabilities for a request that asked for them.")
    }
    try request.validateCompletion(completion)
  }

  private func streamed(_ client: Int32, request: LocalInferenceRequest, id: String, created: Int, model: String,
    includeUsage: Bool) async -> EngineRouteOutcome {
    let stream: LocalModelStream
    do { stream = try await responder.stream(model: model, request: request) }
    catch {
      var outcome = EngineWire.failure(client, error, anthropic: false)
      outcome.model = model
      return outcome
    }
    var outcome = EngineRouteOutcome(status: 200, model: model, completion: nil, result: .cancelled)
    await withTaskCancellationHandler {
      var began = false
      func chunk(_ text: String, finish: String?, logprobs: Any = NSNull(), usage: [String: Any]? = nil) -> [String: Any] {
        var payload: [String: Any] = ["id": id, "object": "text_completion", "created": created, "model": model,
          "choices": usage != nil ? [] : [["index": 0, "text": text, "finish_reason": finish.map { $0 as Any } ?? NSNull(), "logprobs": logprobs]]]
        if includeUsage { payload["usage"] = usage.map { $0 as Any } ?? NSNull() }
        return payload
      }
      func send(_ payload: [String: Any]) throws {
        guard HTTPReply.event(client, payload: payload) else { throw CancellationError() }
      }
      do {
        var text = "", completion: LocalChatCompletion?
        var streamedLogprobs: [LocalTokenLogprob] = [], pendingLogprobs: [LocalTokenLogprob] = [], sentLogprobBytes = 0
        // Entries ride in the chunk carrying their text, as on the chat route; offsets count
        // token bytes already sent, so the chunks concatenate to the non-streamed lists.
        func drainLogprobs() -> Any {
          guard request.logprobs != nil else { return NSNull() }
          let wire = LocalTokenLogprob.legacyWire(pendingLogprobs, startOffset: sentLogprobBytes)
          sentLogprobBytes += pendingLogprobs.reduce(0) { $0 + $1.bytes.count }
          pendingLogprobs.removeAll()
          return wire
        }
        for try await item in stream.keepaliveEvents() {
          try Task.checkCancellation()
          guard case .event(let event) = item else {
            // Idle past the interval (a long prefill): an empty-text chunk keeps the body alive (row 2213).
            if !began { guard HTTPReply.beginEventStream(client) else { throw CancellationError() }; began = true }
            try send(chunk("", finish: nil))
            continue
          }
          switch event {
          case .text(let delta):
            guard completion == nil else { throw CoreFailure(code: "invalid_stream", message: "The provider emitted content after completion.") }
            text += delta
            if delta.isEmpty { continue }
            if !began { guard HTTPReply.beginEventStream(client) else { throw CancellationError() }; began = true }
            try send(chunk(delta, finish: nil, logprobs: drainLogprobs()))
          case .completion(let receipt): completion = receipt
          case .logprobs(let entries):
            guard request.logprobs != nil else { throw CoreFailure(code: "invalid_stream", message: "The provider sent log-probabilities that were not requested.") }
            streamedLogprobs += entries; pendingLogprobs += entries
          case .promptProgress(let progress):
            guard request.returnProgress else { continue }
            if !began { guard HTTPReply.beginEventStream(client) else { throw CancellationError() }; began = true }
            var payload = chunk("", finish: nil)
            payload["choices"] = [Any]()
            payload["prompt_progress"] = progress.wire
            try send(payload)
          case .toolCall, .reasoning:
            throw CoreFailure(code: "invalid_stream", message: "The provider sent more than text for a raw completion.")
          }
        }
        try Task.checkCancellation()
        guard let completion, completion.text == text,
          request.logprobs == nil || (completion.logprobs ?? []) == streamedLogprobs else {
          throw CoreFailure(code: "invalid_stream", message: "The streamed content does not match its completion receipt.")
        }
        try Self.validate(completion, request: request)
        if !began { guard HTTPReply.beginEventStream(client) else { throw CancellationError() }; began = true }
        var final = chunk("", finish: completion.finishReason, logprobs: drainLogprobs())
        if let timings = EngineRequestMeter.current?.llamaTimings(completion) { final["timings"] = timings }
        try send(final)
        if includeUsage { try send(chunk("", finish: nil, usage: Self.usage(completion))) }
        guard HTTPReply.endEventStream(client, includeDone: true) else { throw CancellationError() }
        outcome.completion = completion
        outcome.result = .completed
      } catch {
        let cancelled = Task.isCancelled || error is CancellationError
        outcome.result = cancelled ? .cancelled : .failed
        if !cancelled {
          if began {
            _ = HTTPReply.event(client, payload: ["error": ["type": "server_error", "message": LocalModelServer.message(for: error)]])
            HTTPReply.endEventStream(client, includeDone: false)
          } else {
            outcome = EngineWire.failure(client, error, anthropic: false)
            outcome.model = model
          }
        }
      }
      stream.cancel()
      await stream.wait()
    } onCancel: { stream.cancel() }
    return outcome
  }
}
