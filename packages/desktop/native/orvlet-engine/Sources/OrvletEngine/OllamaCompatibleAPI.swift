// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import CryptoKit
import Foundation

protocol OllamaModelfilePresetProviding {
  func ollamaPreset(for listing: LocalModelListing) async -> EngineModelPreset?
}

/// The subset of Ollama's HTTP API that lets tools which only speak Ollama use the Orvlet Engine
/// (specs/orvlet-engine-structured-output.md, "Ollama-compatible API"). Requests are translated to
/// the OpenAI shape and validated by `LocalAPIRequest`, so limits, sampling, structured output and
/// tool validation are the same as on `/v1/chat/completions`. These routes never load or replace a
/// model and never change load settings.
struct OllamaCompatibleAPI {
  static let routes = ["/api/tags", "/api/show", "/api/version", "/api/chat", "/api/generate", "/api/embed", "/api/ps", "/api/pull"]
  static let supportedOptions: Set<String> = [
    "temperature", "top_p", "top_k", "min_p", "seed", "num_predict", "stop", "repeat_penalty",
    "presence_penalty", "frequency_penalty", "num_ctx",
  ]

  /// What the router records about a request it handed over.
  struct Outcome {
    var status: Int
    var model: String?
    var completion: LocalChatCompletion?
    var result: LocalAPIRequestRecord.Outcome
    var embeddingPromptTokens: Int? = nil
  }

  let responder: any LocalModelResponding
  var embeddings: (any LocalEmbeddingResponding)? = nil

  static func route(for path: String) -> String? {
    routes.first { path == $0 || path == $0 + "/" }
  }

  func serve(_ client: Int32, method: String, route: String, body: Data) async -> Outcome {
    switch (method, route) {
    case ("GET", "/api/version"):
      return OllamaWire.json(client, status: 200, ["version": OrvletEngineMain.version])
    case ("GET", "/api/tags"), ("HEAD", "/api/tags"):
      return OllamaWire.json(client, status: 200, ["models": await tags()])
    case ("POST", "/api/show"):
      return await show(client, body: body)
    case ("POST", "/api/chat"):
      return await generate(client, body: body, chat: true)
    case ("POST", "/api/generate"):
      return await generate(client, body: body, chat: false)
    case ("POST", "/api/embed"):
      return await OllamaEmbeddingAPI.serve(client, body: body, responder: embeddings)
    case ("GET", "/api/ps"), ("HEAD", "/api/ps"):
      return OllamaWire.json(client, status: 200, ["models": await processes()])
    case ("POST", "/api/pull"):
      return await pull(client, body: body)
    default:
      return OllamaWire.json(client, status: 405, ["error": "\(method) is not allowed on \(route)."])
    }
  }

  // MARK: Read-only routes

  private static func digest(_ id: String) -> String {
    SHA256.hash(data: Data(id.utf8)).map { String(format: "%02x", $0) }.joined()
  }

  private static func details(_ entry: LocalModelListing) -> [String: Any] {
    ["format": entry.format ?? "", "family": "", "families": NSNull(), "parameter_size": "", "quantization_level": "",
     "parent_model": ""]
  }

  private static func modelfileValue(_ value: String) -> String? {
    guard !value.contains("\0"), !value.contains("\r"), !value.contains("\"\"\"") else { return nil }
    if value.contains("\n") || value.hasPrefix(" ") || value.hasSuffix(" ") {
      return "\"\"\"\(value)\"\"\""
    }
    return "\"\(value)\""
  }

  private static func modelfile(model: String, preset: EngineModelPreset?) -> (text: String, parameters: String)? {
    let from = model.contains(where: \.isWhitespace) ? "\"\(model)\"" : model
    var parameters: [String] = []
    if let value = preset?.temperature { parameters.append("temperature \(value)") }
    if let value = preset?.topP { parameters.append("top_p \(value)") }
    if let value = preset?.topK { parameters.append("top_k \(value)") }
    if let value = preset?.minP { parameters.append("min_p \(value)") }
    if let value = preset?.repetitionPenalty { parameters.append("repeat_penalty \(value)") }
    if let value = preset?.seed { parameters.append("seed \(value)") }
    if let value = preset?.contextTokens { parameters.append("num_ctx \(value)") }
    if let value = preset?.maxTokens { parameters.append("num_predict \(value)") }
    for value in preset?.stopSequences ?? [] {
      guard let quoted = modelfileValue(value) else { return nil }
      parameters.append("stop \(quoted)")
    }

    var lines = ["FROM \(from)"] + parameters.map { "PARAMETER \($0)" }
    if let systemPrompt = preset?.systemPrompt, !systemPrompt.isEmpty {
      guard let quoted = modelfileValue(systemPrompt) else { return nil }
      lines.append("SYSTEM \(quoted)")
    }
    return (lines.joined(separator: "\n") + "\n", parameters.joined(separator: "\n"))
  }

  private func tags() async -> [[String: Any]] {
    let now = OllamaWire.timestamp(Date())
    return await responder.modelListing().map { entry in
      ["name": entry.id, "model": entry.id, "modified_at": now, "size": 0, "digest": Self.digest(entry.id),
       "details": Self.details(entry)]
    }
  }

  private func show(_ client: Int32, body: Data) async -> Outcome {
    guard let object = try? JSONSerialization.jsonObject(with: body) as? [String: Any],
      let name = (object["model"] ?? object["name"]) as? String else {
      return OllamaWire.json(client, status: 400, ["error": "A JSON body with a model name is required."])
    }
    let listing = await responder.modelListing()
    guard let entry = Self.find(name, in: listing) else {
      return OllamaWire.json(client, status: 404, ["error": "model '\(name)' not found"])
    }
    var info: [String: Any] = ["orvlet.format": entry.format ?? ""]
    if let context = entry.contextTokens { info["orvlet.context_length"] = context }
    var capabilities = ["completion"]
    // The listing's tool support: the loaded runtime's, else the installed template's
    // (specs/orvlet-engine.md, `supports_tools`), so discovery is right before the first load too.
    if entry.tools == true { capabilities.append("tools") }
    let preset = await (responder as? any OllamaModelfilePresetProviding)?.ollamaPreset(for: entry)
    guard let modelfile = Self.modelfile(model: entry.aliasOf ?? entry.id, preset: preset) else {
      return OllamaWire.json(client, status: 409, ["error": "The preset contains text that cannot be represented in an Ollama Modelfile."])
    }
    var outcome = OllamaWire.json(client, status: 200, ["modelfile": modelfile.text, "parameters": modelfile.parameters, "template": "",
      "details": Self.details(entry), "model_info": info, "capabilities": capabilities,
      "modified_at": OllamaWire.timestamp(Date())])
    outcome.model = entry.id
    return outcome
  }

  /// `/api/ps`: what is in memory now. Nothing is loaded or unloaded here.
  private func processes() async -> [[String: Any]] {
    let loaded: [LocalLoadedModel]
    if let reporter = responder as? any LocalLoadedModelsReporting {
      loaded = await reporter.loadedModels()
    } else {
      loaded = await responder.modelListing().filter(\.loaded).map {
        LocalLoadedModel(id: $0.id, format: $0.format, sizeBytes: 0, contextTokens: $0.contextTokens, expiresAt: nil)
      }
    }
    return loaded.map { model in
      var entry: [String: Any] = ["name": model.id, "model": model.id, "size": model.sizeBytes, "size_vram": model.sizeBytes,
        "digest": Self.digest(model.id),
        "details": Self.details(LocalModelListing(id: model.id, loaded: true, format: model.format))]
      if let context = model.contextTokens { entry["context_length"] = context }
      if let expires = model.expiresAt { entry["expires_at"] = OllamaWire.timestamp(expires) }
      return entry
    }
  }

  /// `/api/pull`: the engine never downloads through the Ollama API (a recorded decision,
  /// specs/orvlet-engine-structured-output.md). A model already on this Mac answers success without
  /// any network access; any other name is 404.
  private func pull(_ client: Int32, body: Data) async -> Outcome {
    guard let object = try? JSONSerialization.jsonObject(with: body) as? [String: Any],
      let name = (object["model"] ?? object["name"]) as? String, !name.isEmpty else {
      return OllamaWire.json(client, status: 400, ["error": "A JSON body with a model name is required."])
    }
    for key in object.keys where !["model", "name", "insecure", "stream"].contains(key) && !(object[key] is NSNull) {
      return OllamaWire.json(client, status: 400, ["error": "The Ollama field '\(key)' is not supported by the Orvlet Engine; it is refused rather than ignored."])
    }
    var stream = true
    if let value = object["stream"], !(value is NSNull) {
      guard let flag = value as? NSNumber, CFGetTypeID(flag) == CFBooleanGetTypeID() else {
        return OllamaWire.json(client, status: 400, ["error": "stream must be a boolean."])
      }
      stream = flag.boolValue
    }
    guard let entry = Self.find(name, in: await responder.modelListing()) else {
      return OllamaWire.json(client, status: 404, ["error": "model '\(name)' is not on this Mac. The Orvlet Engine does not download through the Ollama API; download it in Orvlet's Model library."])
    }
    var outcome: Outcome
    if stream {
      let written = OllamaWire.beginStream(client) && OllamaWire.line(client, ["status": "pulling manifest"])
        && OllamaWire.line(client, ["status": "success"]) && OllamaWire.endStream(client)
      outcome = Outcome(status: 200, model: nil, completion: nil, result: written ? .completed : .cancelled)
    } else {
      outcome = OllamaWire.json(client, status: 200, ["status": "success"])
    }
    outcome.model = entry.id
    return outcome
  }

  /// Exact ids; `name:latest` also names `name`, as Ollama clients add the tag.
  static func find(_ name: String, in listing: [LocalModelListing]) -> LocalModelListing? {
    if let exact = listing.first(where: { $0.id == name }) { return exact }
    guard name.hasSuffix(":latest") else { return nil }
    let bare = String(name.dropLast(":latest".count))
    return listing.first { $0.id == bare }
  }

  // MARK: Chat and generate

  static func invalid(_ message: String) -> LocalAPIInputError { .invalid(message) }

  /// The OpenAI-shaped body a request translates to, and whether it streams.
  static func translate(_ object: [String: Any], chat: Bool, loadedContext: (String) -> Int?) throws
    -> (body: [String: Any], model: String, stream: Bool) {
    let allowed: Set<String> = chat
      ? ["model", "messages", "tools", "format", "options", "stream", "think", "keep_alive"]
      : ["model", "prompt", "system", "format", "options", "stream", "think", "keep_alive"]
    for key in object.keys where !allowed.contains(key) && !(object[key] is NSNull) {
      throw invalid("The Ollama field '\(key)' is not supported by the Orvlet Engine; it is refused rather than ignored.")
    }
    guard let model = object["model"] as? String, !model.isEmpty else { throw invalid("model is required.") }
    if let keepAlive = object["keep_alive"], !(keepAlive is NSNull) {
      throw invalid("keep_alive is not supported: Orvlet decides when the engine unloads a model.")
    }
    // `think` (row 615): a boolean, or Ollama's level strings, translated to the chat
    // request's thinking switches so `LocalAPIRequest` owns validation and conflicts.
    var think: [String: Any] = [:]
    if let raw = object["think"], !(raw is NSNull) {
      if let flag = raw as? NSNumber, CFGetTypeID(flag) == CFBooleanGetTypeID() {
        think = ["chat_template_kwargs": ["enable_thinking": flag.boolValue]]
      } else if let level = raw as? String, ["low", "medium", "high"].contains(level) {
        think = ["reasoning_effort": level]
      } else {
        throw invalid("think must be a boolean or one of low, medium, high.")
      }
    }
    let stream: Bool
    if let value = object["stream"], !(value is NSNull) {
      guard let flag = value as? NSNumber, CFGetTypeID(flag) == CFBooleanGetTypeID() else { throw invalid("stream must be a boolean.") }
      stream = flag.boolValue
    } else { stream = true }
    var body: [String: Any] = ["model": model, "stream": false]
    for (key, value) in think { body[key] = value }
    body["messages"] = chat ? try messages(object["messages"]) : try prompt(object)
    if chat, let tools = object["tools"], !(tools is NSNull) { body["tools"] = tools }
    switch object["format"] {
    case nil, is NSNull: break
    case let text as String where text.isEmpty: break
    case let text as String where text == "json": body["response_format"] = ["type": "json_object"]
    case let schema as [String: Any]:
      body["response_format"] = ["type": "json_schema", "json_schema": ["name": "format", "schema": schema]]
    default: throw invalid("format must be \"json\" or a JSON Schema object.")
    }
    if let options = object["options"], !(options is NSNull) {
      guard let options = options as? [String: Any] else { throw invalid("options must be an object.") }
      for key in options.keys where !supportedOptions.contains(key) && !(options[key] is NSNull) {
        throw invalid("The option '\(key)' is not supported by the Orvlet Engine (supported: \(supportedOptions.sorted().joined(separator: ", "))); it is refused rather than ignored.")
      }
      for (from, to) in [("temperature", "temperature"), ("top_p", "top_p"), ("top_k", "top_k"), ("min_p", "min_p"),
        ("seed", "seed"), ("repeat_penalty", "repetition_penalty"), ("presence_penalty", "presence_penalty"),
        ("frequency_penalty", "frequency_penalty"), ("stop", "stop")] {
        if let value = options[from], !(value is NSNull) { body[to] = value }
      }
      if let value = options["num_predict"], !(value is NSNull) {
        guard let number = value as? NSNumber, CFGetTypeID(number) != CFBooleanGetTypeID(),
          number.doubleValue.rounded() == number.doubleValue else { throw invalid("num_predict must be an integer.") }
        switch number.intValue {
        case -2, -1: break
        case let count where count > 0: body["max_tokens"] = count
        default: throw invalid("num_predict must be positive, -1 or -2.")
        }
      }
      if let value = options["num_ctx"], !(value is NSNull) {
        guard let number = value as? NSNumber, CFGetTypeID(number) != CFBooleanGetTypeID() else { throw invalid("num_ctx must be an integer.") }
        let loaded = loadedContext(model)
        guard let loaded, number.intValue == loaded else {
          throw invalid("num_ctx \(number.intValue) differs from the context the model is loaded with (\(loaded.map(String.init) ?? "not loaded")). API requests never change load settings; load the model with that context in Orvlet.")
        }
      }
    }
    return (body, model, stream)
  }

  private static func prompt(_ object: [String: Any]) throws -> [[String: Any]] {
    guard let prompt = object["prompt"] as? String else { throw invalid("prompt must be a string.") }
    var messages: [[String: Any]] = []
    if let system = object["system"], !(system is NSNull) {
      guard let system = system as? String else { throw invalid("system must be a string.") }
      messages.append(["role": "system", "content": system])
    }
    messages.append(["role": "user", "content": prompt])
    return messages
  }

  /// Ollama history in the OpenAI shape. Ollama tool calls carry no ids; they get generated ids,
  /// and the tool results that follow are matched to them in order (by `tool_name` when given).
  private static func messages(_ value: Any?) throws -> [[String: Any]] {
    guard let list = value as? [[String: Any]] else { throw invalid("messages must be a list of message objects.") }
    var result: [[String: Any]] = []
    var pending: [(id: String, name: String)] = []
    var generated = 0
    for message in list {
      guard let role = message["role"] as? String else { throw invalid("Every message needs a role.") }
      for key in message.keys where !["role", "content", "tool_calls", "tool_name", "tool_call_id", "thinking", "images"].contains(key) {
        throw invalid("The message field '\(key)' is not supported.")
      }
      if let images = message["images"], !(images is NSNull), (images as? [Any])?.isEmpty != true {
        throw invalid("Images are not supported by the Orvlet Engine's text models; they are refused rather than dropped.")
      }
      let content = message["content"] is NSNull ? "" : (message["content"] as? String ?? "")
      if message["content"] != nil, !(message["content"] is NSNull), !(message["content"] is String) {
        throw invalid("Message content must be a string.")
      }
      switch role {
      case "assistant":
        var entry: [String: Any] = ["role": "assistant", "content": content]
        if let calls = message["tool_calls"] as? [[String: Any]], !calls.isEmpty {
          entry["tool_calls"] = try calls.map { call in
            guard let function = call["function"] as? [String: Any], let name = function["name"] as? String else {
              throw invalid("A tool call needs a function name.")
            }
            let arguments = function["arguments"] ?? [String: Any]()
            let text: String
            if let string = arguments as? String { text = string }
            else if JSONSerialization.isValidJSONObject(arguments), let data = try? JSONSerialization.data(withJSONObject: arguments, options: [.sortedKeys]) {
              text = String(decoding: data, as: UTF8.self)
            } else { throw invalid("Tool call arguments must be an object.") }
            let id: String
            if let given = call["id"] as? String, !given.isEmpty { id = given }
            else { generated += 1; id = "call_ollama_\(generated)" }
            pending.append((id, name))
            return ["id": id, "type": "function", "function": ["name": name, "arguments": text]]
          }
        }
        result.append(entry)
      case "tool":
        let id: String
        if let given = message["tool_call_id"] as? String, let index = pending.firstIndex(where: { $0.id == given }) {
          id = given; pending.remove(at: index)
        } else if let name = message["tool_name"] as? String, let index = pending.firstIndex(where: { $0.name == name }) {
          id = pending.remove(at: index).id
        } else if !pending.isEmpty {
          id = pending.removeFirst().id
        } else { throw invalid("A tool message has no preceding tool call to answer.") }
        result.append(["role": "tool", "content": content, "tool_call_id": id])
      case "system", "user":
        result.append(["role": role, "content": content])
      default: throw invalid("Unsupported message role '\(role)'.")
      }
    }
    return result
  }

  private func generate(_ client: Int32, body: Data, chat: Bool) async -> Outcome {
    let started = ContinuousClock.now
    let listing = await responder.modelListing()
    let request: LocalAPIRequest
    let model: String, stream: Bool
    do {
      guard body.count <= LocalAPIRequest.maximumBodyBytes,
        let object = try? JSONSerialization.jsonObject(with: body) as? [String: Any] else { throw Self.invalid("A JSON object body is required.") }
      let translated = try Self.translate(object, chat: chat) { name in
        Self.find(name, in: listing).flatMap { $0.loaded ? $0.contextTokens : nil }
      }
      guard let entry = Self.find(translated.model, in: listing), entry.loaded else {
        return OllamaWire.error(client, status: 404, "model '\(translated.model)' is not loaded in the Orvlet Engine. Load it in Orvlet; Ollama API requests never load or replace models.")
      }
      var openAI = translated.body
      openAI["model"] = entry.id
      request = try LocalAPIRequest(body: JSONSerialization.data(withJSONObject: openAI), anthropic: false)
      model = entry.id; stream = translated.stream
    } catch {
      return OllamaWire.failure(client, error)
    }
    var inference = request.inference
    inference.allowsModelLoad = false
    if !stream {
      do {
        let completion = try await responder.complete(model: model, request: inference)
        try inference.validateCompletion(completion)
        var outcome = OllamaWire.json(client, status: 200, final(completion, model: model, chat: chat, started: started, firstText: nil, includeText: true))
        outcome.model = model; outcome.completion = completion
        return outcome
      } catch {
        var outcome = OllamaWire.failure(client, error)
        outcome.model = model
        return outcome
      }
    }
    return await streamed(client, model: model, request: inference, chat: chat, started: started)
  }

  private func final(_ completion: LocalChatCompletion, model: String, chat: Bool, started: ContinuousClock.Instant,
    firstText: ContinuousClock.Instant?, includeText: Bool) -> [String: Any] {
    let now = ContinuousClock.now
    func nanoseconds(_ from: ContinuousClock.Instant, _ to: ContinuousClock.Instant) -> Int64 {
      let parts = from.duration(to: to).components
      return parts.seconds * 1_000_000_000 + parts.attoseconds / 1_000_000_000
    }
    let first = firstText ?? now
    var object: [String: Any] = ["model": model, "created_at": OllamaWire.timestamp(Date()), "done": true,
      "done_reason": completion.finishReason == "length" ? "length" : "stop",
      "total_duration": nanoseconds(started, now), "load_duration": 0,
      "prompt_eval_count": completion.promptTokens, "prompt_eval_duration": nanoseconds(started, first),
      "eval_count": completion.outputTokens, "eval_duration": nanoseconds(first, now)]
    let text = includeText ? completion.text : ""
    // Reasoning rides apart from the answer (Ollama's `thinking`); streamed finals carry it
    // empty because the deltas already carried it, exactly like the answer text.
    let thinking = completion.reasoning.map { includeText ? $0 : "" }
    if chat {
      var message: [String: Any] = ["role": "assistant", "content": text]
      if let thinking { message["thinking"] = thinking }
      if !completion.toolCalls.isEmpty {
        message["tool_calls"] = completion.toolCalls.map { call -> [String: Any] in
          let arguments = (try? JSONSerialization.jsonObject(with: Data(call.arguments.utf8))) ?? [String: Any]()
          return ["id": call.id, "function": ["name": call.name, "arguments": arguments]]
        }
      }
      object["message"] = message
    } else {
      object["response"] = text
      if let thinking { object["thinking"] = thinking }
    }
    return object
  }

  private func streamed(_ client: Int32, model: String, request: LocalInferenceRequest, chat: Bool,
    started: ContinuousClock.Instant) async -> Outcome {
    let stream: LocalModelStream
    do { stream = try await responder.stream(model: model, request: request) }
    catch {
      var outcome = OllamaWire.failure(client, error)
      outcome.model = model
      return outcome
    }
    var outcome = Outcome(status: 200, model: model, completion: nil, result: .cancelled)
    await withTaskCancellationHandler {
      var began = false
      do {
        var text = "", reasoning = "", calls: [LocalToolCall] = [], completion: LocalChatCompletion?, firstText: ContinuousClock.Instant?
        for try await event in stream.events {
          try Task.checkCancellation()
          switch event {
          case .text(let delta):
            guard completion == nil else { throw CoreFailure(code: "invalid_stream", message: "The provider emitted content after completion.") }
            text += delta
            if delta.isEmpty { continue }
            if firstText == nil { firstText = .now }
            if !began { guard OllamaWire.beginStream(client) else { throw CancellationError() }; began = true }
            let line: [String: Any] = chat
              ? ["model": model, "created_at": OllamaWire.timestamp(Date()), "message": ["role": "assistant", "content": delta], "done": false]
              : ["model": model, "created_at": OllamaWire.timestamp(Date()), "response": delta, "done": false]
            guard OllamaWire.line(client, line) else { throw CancellationError() }
          case .toolCall(let call): calls.append(call)
          case .logprobs, .promptProgress: break
          case .reasoning(let delta):
            guard request.thinking == true else { throw CoreFailure(code: "invalid_stream", message: "The provider sent reasoning that was not requested.") }
            guard completion == nil else { throw CoreFailure(code: "invalid_stream", message: "The provider emitted content after completion.") }
            reasoning += delta
            guard reasoning.utf8.count <= LocalAPIRequest.maximumResponseBytes else { throw CoreFailure(code: "invalid_stream", message: "The provider exceeded the reasoning limit.") }
            if delta.isEmpty { continue }
            if !began { guard OllamaWire.beginStream(client) else { throw CancellationError() }; began = true }
            let line: [String: Any] = chat
              ? ["model": model, "created_at": OllamaWire.timestamp(Date()), "message": ["role": "assistant", "content": "", "thinking": delta], "done": false]
              : ["model": model, "created_at": OllamaWire.timestamp(Date()), "response": "", "thinking": delta, "done": false]
            guard OllamaWire.line(client, line) else { throw CancellationError() }
          case .completion(let receipt): completion = receipt
          }
        }
        try Task.checkCancellation()
        guard let completion, completion.text == text, completion.toolCalls == calls, (completion.reasoning ?? "") == reasoning else {
          throw CoreFailure(code: "invalid_stream", message: "The streamed content does not match its completion receipt.")
        }
        try request.validateCompletion(completion)
        if !began { guard OllamaWire.beginStream(client) else { throw CancellationError() }; began = true }
        guard OllamaWire.line(client, final(completion, model: model, chat: chat, started: started, firstText: firstText, includeText: false)),
          OllamaWire.endStream(client) else { throw CancellationError() }
        outcome.completion = completion
        outcome.result = .completed
      } catch {
        let cancelled = Task.isCancelled || error is CancellationError
        outcome.result = cancelled ? .cancelled : .failed
        if !cancelled {
          if began {
            _ = OllamaWire.line(client, ["error": LocalModelServer.message(for: error)])
            _ = OllamaWire.endStream(client)
          } else {
            outcome = OllamaWire.failure(client, error)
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

/// One model in memory, for `/api/ps`.
struct LocalLoadedModel: Sendable, Equatable {
  let id: String
  let format: String?
  /// Weights in memory (unified on Apple silicon); 0 when not reported.
  let sizeBytes: UInt64
  let contextTokens: Int?
  /// When it unloads on its own if no request arrives; nil when kept loaded or busy.
  let expiresAt: Date?
}

/// A responder that can say what it holds in memory (the engine's model host).
protocol LocalLoadedModelsReporting: Sendable {
  func loadedModels() async -> [LocalLoadedModel]
}

/// HTTP framing for the Ollama routes: JSON replies and chunked newline-delimited JSON.
enum OllamaWire {
  static func timestamp(_ date: Date) -> String {
    let formatter = ISO8601DateFormatter()
    formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
    return formatter.string(from: date)
  }

  static func error(_ client: Int32, status: Int, _ message: String) -> OllamaCompatibleAPI.Outcome {
    json(client, status: status, ["error": message])
  }

  /// A failure with the status the other routes use; 503 asks the client when to retry.
  static func failure(_ client: Int32, _ error: Error) -> OllamaCompatibleAPI.Outcome {
    let status = LocalModelServer.status(for: error)
    return json(client, status: status, ["error": LocalModelServer.message(for: error)],
      headers: status == 503 ? ["Retry-After": String(LocalModelServer.retryAfterSeconds(for: error))] : [:])
  }

  static func json(_ client: Int32, status: Int, _ object: [String: Any], headers: [String: String] = [:]) -> OllamaCompatibleAPI.Outcome {
    let body = (try? JSONSerialization.data(withJSONObject: object, options: [.sortedKeys, .withoutEscapingSlashes])) ?? Data("{}".utf8)
    var head = "HTTP/1.1 \(status) \(reason(status))\r\nContent-Length: \(body.count)\r\nContent-Type: application/json; charset=utf-8\r\n"
    for (name, value) in headers.sorted(by: { $0.key < $1.key }) { head += "\(name): \(value)\r\n" }
    head += "Cache-Control: no-store\r\nConnection: \(HTTPConnection.header)\r\n\r\n"
    let written = write(client, Data(head.utf8)) && (!HTTPConnection.writesBody || write(client, body))
    return .init(status: status, model: nil, completion: nil,
      result: !written ? .cancelled : status < 400 ? .completed : status < 500 ? .rejected : .failed)
  }

  static func beginStream(_ client: Int32) -> Bool {
    write(client, Data(("HTTP/1.1 200 OK\r\nContent-Type: application/x-ndjson\r\nCache-Control: no-store\r\n"
      + "Connection: \(HTTPConnection.streamHeader())\r\nTransfer-Encoding: chunked\r\n\r\n").utf8))
  }

  static func line(_ client: Int32, _ object: [String: Any]) -> Bool {
    guard var data = try? JSONSerialization.data(withJSONObject: object, options: [.sortedKeys, .withoutEscapingSlashes]) else { return false }
    data.append(0x0A)
    var frame = Data(String(data.count, radix: 16).utf8)
    frame.append(Data("\r\n".utf8)); frame.append(data); frame.append(Data("\r\n".utf8))
    return write(client, frame)
  }

  static func endStream(_ client: Int32) -> Bool { write(client, Data("0\r\n\r\n".utf8)) }

  static func write(_ client: Int32, _ data: Data) -> Bool {
    ReplyDelivery.write(client, data)
  }

  static func reason(_ status: Int) -> String {
    [200: "OK", 400: "Bad Request", 404: "Not Found", 405: "Method Not Allowed", 502: "Bad Gateway", 503: "Service Unavailable"][status] ?? "Error"
  }
}
