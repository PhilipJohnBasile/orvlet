// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation

/// LM Studio-style stateful chat, `POST /api/v1/chat` (specs/lmstudio-stateful-chat.md). A request is
/// translated to the Chat Completions shape and validated by `LocalAPIRequest`; conversations live in
/// the same in-memory `ResponseStore` as stored Responses.
struct LMStudioChatAPI {
  static let route = "/api/v1/chat"
  static let allowedFields: Set<String> = [
    "model", "input", "system_prompt", "previous_response_id", "store", "stream", "temperature", "top_p", "top_k",
    "min_p", "repeat_penalty", "max_output_tokens", "seed", "reasoning", "priority", "ttl",
  ]

  let responder: any LocalModelResponding
  var store: ResponseStore?
  /// MCP integrations (specs/engine-api-mcp-tools.md).
  var headers: [String: String] = [:]
  var keyTable: EngineKeyTable? = nil
  var toolBroker: EngineAPIToolBroker? = nil

  static func matches(_ path: String) -> Bool { path == route || path == route + "/" }

  static func invalid(_ message: String) -> LocalAPIInputError { .invalid(message) }

  /// An id the engine does not hold: the status and error fields a real LM Studio answers (400,
  /// `invalid_request`, `previous_response_id`, `invalid_value`), never a fresh conversation.
  static func unknownPrevious(_ client: Int32, _ id: String) -> EngineRouteOutcome {
    EngineWire.json(client, status: 400, ["error": ["type": "invalid_request", "param": "previous_response_id", "code": "invalid_value",
      "message": "Could not find stored response for previous_response_id '\(id)'. Stored responses live in the Orvlet Engine's memory only: they are gone after it stops or restarts, when they are deleted, or when newer ones evict them."]])
  }
  private static func present(_ value: Any?) -> Any? { value is NSNull ? nil : value }

  /// The chat body (system prompt, then `previous`, then the input), input items, storage and delivery mode.
  static func translate(_ object: [String: Any], previous: [[String: Any]]) throws
    -> (body: [String: Any], input: [[String: Any]], store: Bool, stream: Bool) {
    for key in object.keys.sorted() where !allowedFields.contains(key) && present(object[key]) != nil {
      switch key {
      case "integrations": continue
      case "context_length": throw invalid("context_length is not supported: API requests never change load settings. Load the model with that context in Orvlet.")
      default: throw invalid("The field '\(key)' is not supported on /api/v1/chat; it is refused rather than ignored.")
      }
    }
    guard let model = object["model"] as? String, !model.isEmpty else { throw invalid("model is required.") }
    if let integrations = present(object["integrations"]) { _ = try APIMCPTools.lmStudioServers(integrations) }
    var stream = false
    if let value = present(object["stream"]) {
      guard let flag = value as? NSNumber, CFGetTypeID(flag) == CFBooleanGetTypeID() else {
        throw invalid("stream must be a boolean.")
      }
      stream = flag.boolValue
    }
    if stream, present(object["integrations"]) != nil {
      throw invalid("stream: true is not supported with integrations on /api/v1/chat.")
    }
    var store = true
    if let value = present(object["store"]) {
      guard let flag = value as? NSNumber, CFGetTypeID(flag) == CFBooleanGetTypeID() else { throw invalid("store must be a boolean.") }
      store = flag.boolValue
    }
    let input: [[String: Any]]
    switch present(object["input"]) {
    case let text as String:
      guard !text.isEmpty else { throw invalid("input must not be empty.") }
      input = [["role": "user", "content": text]]
    case let items as [[String: Any]] where !items.isEmpty:
      input = try items.map { item in
        switch item["type"] as? String {
        case "message":
          guard let content = item["content"] as? String, Set(item.keys).isSubset(of: ["type", "content"]) else {
            throw invalid("A message item needs content as a string.")
          }
          return ["role": "user", "content": content]
        case "text":
          guard let text = item["text"] as? String ?? item["content"] as? String, Set(item.keys).isSubset(of: ["type", "text", "content"]) else {
            throw invalid("A text item needs text as a string.")
          }
          return ["role": "user", "content": text]
        default:
          throw invalid("Only message and text input items are supported; images are refused rather than dropped.")
        }
      }
    default: throw invalid("input must be a string or a non-empty list of message items.")
    }
    var messages: [[String: Any]] = []
    if let system = present(object["system_prompt"]) {
      guard let text = system as? String else { throw invalid("system_prompt must be a string.") }
      messages.append(["role": "system", "content": text])
    }
    messages += previous + input
    var body: [String: Any] = ["model": model, "messages": messages, "stream": false]
    for (from, to) in [("temperature", "temperature"), ("top_p", "top_p"), ("top_k", "top_k"), ("min_p", "min_p"),
      ("repeat_penalty", "repetition_penalty"), ("max_output_tokens", "max_tokens"), ("seed", "seed"), ("ttl", "ttl")] {
      if let value = present(object[from]) { body[to] = value }
    }
    if let reasoning = present(object["reasoning"]) {
      guard let level = reasoning as? String, ["off", "on", "low", "medium", "high"].contains(level) else {
        throw invalid("reasoning must be off, on, low, medium or high.")
      }
      if level != "off" { body["reasoning_effort"] = level == "on" ? "medium" : level }
    }
    return (body, input, store, stream)
  }

  func serve(_ client: Int32, method: String, body: Data, allowsModelLoad: Bool) async -> EngineRouteOutcome {
    guard method == "POST" else { return EngineWire.error(client, status: 405, "\(method) is not allowed on \(Self.route).", anthropic: false) }
    let listing = await responder.modelListing()
    var request: LocalAPIRequest
    let translated: (body: [String: Any], input: [[String: Any]], store: Bool, stream: Bool)
    let model: String
    var previous: [[String: Any]] = []
    do {
      guard body.count <= LocalAPIRequest.maximumBodyBytes,
        let object = try? JSONSerialization.jsonObject(with: body) as? [String: Any] else { throw Self.invalid("A JSON object body is required.") }
      if let value = object["previous_response_id"], !(value is NSNull) {
        guard let id = value as? String, ResponsesAPI.validID(id) else { throw Self.invalid("previous_response_id must be a response id (resp_…).") }
        guard let entry = await store?.entry(id),
          let history = try? JSONSerialization.jsonObject(with: entry.conversation) as? [[String: Any]] else {
          return Self.unknownPrevious(client, id)
        }
        previous = history
      }
      translated = try Self.translate(object, previous: previous)
      request = try LocalAPIRequest(body: JSONSerialization.data(withJSONObject: translated.body), anthropic: false)
      if !allowsModelLoad { request.inference.allowsModelLoad = false }
      switch request.resolveModel(in: listing) {
      case .resolved(let name): model = name
      case .noneLoaded, .unnamed: throw Self.invalid("No model is available in the Orvlet Engine. Add an MLX or GGUF chat model, then retry.")
      case .unknown(let requested):
        throw CoreFailure(code: "model_not_found", message: "This endpoint does not serve '\(requested)'. It serves: \(LocalModelServer.names(listing)).")
      }
    } catch { return EngineWire.failure(client, error, anthropic: false) }
    if translated.stream {
      return await streamed(client, model: model, request: request.inference, input: translated.input,
        previous: previous, shouldStore: translated.store)
    }
    do {
      var integrationItems: [[String: Any]] = []
      let completion: LocalChatCompletion
      let object = (try? JSONSerialization.jsonObject(with: body) as? [String: Any]) ?? [:]
      if let integrations = object["integrations"], !(integrations is NSNull) {
        // MCP tools of configured servers, run through Main and the window's Host between rounds.
        let keyID = try APIMCPTools.authorizedKey(headers, table: keyTable)
        guard let toolBroker else {
          throw CoreFailure(code: "unavailable_capability", message: "MCP tools through the API are not available in this engine.")
        }
        let session = APIMCPSession(servers: try APIMCPTools.lmStudioServers(integrations), broker: toolBroker, keyID: keyID,
          requestID: "resp_" + ResponsesAPI.randomID())
        try await session.list()
        let finished = try await session.loop(body: translated.body, model: model, responder: responder,
          allowsModelLoad: request.inference.allowsModelLoad)
        completion = finished.completion
        integrationItems = finished.lmStudioItems
      } else {
        completion = try await responder.complete(model: model, request: request.inference)
        try request.inference.validateCompletion(completion)
      }
      var output: [[String: Any]] = integrationItems
      if let reasoning = completion.reasoning, !reasoning.isEmpty { output.append(["type": "reasoning", "content": reasoning]) }
      output.append(["type": "message", "content": completion.text])
      var answer: [String: Any] = ["model_instance_id": model, "output": output,
        "stats": ["input_tokens": completion.promptTokens, "total_output_tokens": completion.outputTokens,
          "stop_reason": completion.finishReason]]
      if translated.store, let store {
        let id = "resp_" + ResponsesAPI.randomID()
        let conversation = previous + translated.input + [["role": "assistant", "content": completion.text]]
        var stored = answer
        stored["response_id"] = id
        if let encoded = try? JSONSerialization.data(withJSONObject: stored, options: [.sortedKeys]),
          let items = try? JSONSerialization.data(withJSONObject: translated.input.map { ["type": "message", "role": "user",
            "id": "msg_" + ResponsesAPI.randomID(), "content": [["type": "input_text", "text": $0["content"] ?? ""]]] }),
          let history = try? JSONSerialization.data(withJSONObject: conversation),
          await store.store(.init(id: id, response: encoded, inputItems: items, conversation: history)) {
          answer = stored
        }
      }
      var outcome = EngineWire.json(client, status: 200, answer)
      outcome.model = model; outcome.completion = completion
      return outcome
    } catch {
      var outcome = EngineWire.failure(client, error, anthropic: false)
      outcome.model = model
      return outcome
    }
  }

  /// LM Studio's native named SSE events. State is accepted only after the stream's completion
  /// receipt validates against the exact deltas; the shared response store remains the sole owner.
  private func streamed(_ client: Int32, model: String, request: LocalInferenceRequest,
    input: [[String: Any]], previous: [[String: Any]], shouldStore: Bool) async -> EngineRouteOutcome {
    var outcome = EngineRouteOutcome(status: 200, model: model, completion: nil, result: .cancelled)
    var began = false
    var text = "", reasoning = "", completion: LocalChatCompletion?
    var messageStarted = false, reasoningStarted = false, reasoningEnded = false
    func send(_ type: String, _ fields: [String: Any] = [:]) throws {
      var payload = fields
      payload["type"] = type
      guard HTTPReply.event(client, payload: payload, name: type) else { throw CancellationError() }
    }
    func start() throws {
      guard HTTPReply.beginEventStream(client) else { throw CancellationError() }
      began = true
      try send("chat.start", ["model_instance_id": model])
    }
    func endReasoning() throws {
      guard reasoningStarted, !reasoningEnded else { return }
      try send("reasoning.end")
      reasoningEnded = true
    }
    func partialResult() -> [String: Any] {
      var output: [[String: Any]] = []
      if !reasoning.isEmpty { output.append(["type": "reasoning", "content": reasoning]) }
      if messageStarted || !text.isEmpty { output.append(["type": "message", "content": text]) }
      return ["model_instance_id": model, "output": output]
    }
    func failStream(_ error: Error) {
      let status = LocalModelServer.status(for: error)
      let errorType = status == 400 ? "invalid_request" : status == 404 ? "model_not_found" : "internal_error"
      do {
        try send("error", ["error": ["type": errorType, "message": LocalModelServer.message(for: error),
          "code": LocalModelServer.errorCode(for: error)]])
        try send("chat.end", ["result": partialResult()])
        guard HTTPReply.endEventStream(client, includeDone: false) else { throw CancellationError() }
        outcome.result = .failed
      } catch {
        outcome.result = .cancelled
      }
    }
    do { try start() }
    catch {
      if Task.isCancelled || error is CancellationError { outcome.result = .cancelled }
      else if began { failStream(error) }
      return outcome
    }

    let stream: LocalModelStream
    do { stream = try await responder.stream(model: model, request: request) }
    catch {
      if Task.isCancelled || error is CancellationError { outcome.result = .cancelled }
      else { failStream(error) }
      return outcome
    }
    await withTaskCancellationHandler {
      do {
        try Task.checkCancellation()
        for try await event in stream.events {
          try Task.checkCancellation()
          switch event {
          case .text(let delta):
            guard completion == nil else { throw CoreFailure(code: "invalid_stream", message: "The provider emitted content after completion.") }
            try endReasoning()
            text += delta
            if delta.isEmpty { continue }
            if !messageStarted {
              try send("message.start")
              messageStarted = true
            }
            try send("message.delta", ["content": delta])
          case .reasoning(let delta):
            guard completion == nil, !messageStarted, !reasoningEnded else {
              throw CoreFailure(code: "invalid_stream", message: "The provider emitted reasoning outside its reasoning block.")
            }
            reasoning += delta
            if delta.isEmpty { continue }
            if !reasoningStarted {
              try send("reasoning.start")
              reasoningStarted = true
            }
            try send("reasoning.delta", ["content": delta])
          case .completion(let receipt):
            guard completion == nil else { throw CoreFailure(code: "invalid_stream", message: "The provider emitted more than one completion receipt.") }
            completion = receipt
          case .toolCall:
            throw CoreFailure(code: "invalid_stream", message: "Tool calls on /api/v1/chat require integrations.")
          case .logprobs, .promptProgress:
            break
          }
        }
        try Task.checkCancellation()
        guard let receipt = completion, receipt.text == text else {
          throw CoreFailure(code: "invalid_stream", message: "The streamed content does not match its completion receipt.")
        }
        try request.validateCompletion(receipt)
        if let receiptReasoning = receipt.reasoning {
          if reasoningStarted, receiptReasoning != reasoning {
            throw CoreFailure(code: "invalid_stream", message: "The streamed reasoning does not match its completion receipt.")
          }
          if !reasoningStarted, !receiptReasoning.isEmpty {
            guard !messageStarted else {
              throw CoreFailure(code: "invalid_stream", message: "The provider returned reasoning after message output began.")
            }
            reasoning = receiptReasoning
            try send("reasoning.start")
            reasoningStarted = true
            try send("reasoning.delta", ["content": reasoning])
          }
        }
        try endReasoning()
        if !messageStarted {
          try send("message.start")
          messageStarted = true
        }
        try send("message.end")

        var output: [[String: Any]] = []
        let finalReasoning = receipt.reasoning ?? reasoning
        if !finalReasoning.isEmpty {
          output.append(["type": "reasoning", "content": finalReasoning])
        }
        output.append(["type": "message", "content": receipt.text])
        var answer: [String: Any] = ["model_instance_id": model, "output": output,
          "stats": ["input_tokens": receipt.promptTokens, "total_output_tokens": receipt.outputTokens,
            "stop_reason": receipt.finishReason]]
        if shouldStore, let store {
          let id = "resp_" + ResponsesAPI.randomID()
          var stored = answer
          stored["response_id"] = id
          let conversation = previous + input + [["role": "assistant", "content": receipt.text]]
          let items = input.map { ["type": "message", "role": "user", "id": "msg_" + ResponsesAPI.randomID(),
            "content": [["type": "input_text", "text": $0["content"] ?? ""]]] as [String: Any] }
          if let encoded = try? JSONSerialization.data(withJSONObject: stored, options: [.sortedKeys]),
            let inputItems = try? JSONSerialization.data(withJSONObject: items),
            let history = try? JSONSerialization.data(withJSONObject: conversation),
            await store.store(.init(id: id, response: encoded, inputItems: inputItems, conversation: history)) {
            answer = stored
          }
        }
        try send("chat.end", ["result": answer])
        guard HTTPReply.endEventStream(client, includeDone: false) else { throw CancellationError() }
        outcome.completion = receipt
        outcome.result = .completed
      } catch {
        let cancelled = Task.isCancelled || error is CancellationError
        outcome.result = cancelled ? .cancelled : .failed
        if !cancelled { failStream(error) }
      }
      stream.cancel()
      await stream.wait()
    } onCancel: { stream.cancel() }
    return outcome
  }
}
