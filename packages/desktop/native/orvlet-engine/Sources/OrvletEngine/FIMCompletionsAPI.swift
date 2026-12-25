// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation

// MARK: - Single-Flight FIM Cancellation Controller

/// Single-flight coordinator for rapid editor keystroke FIM requests
/// (`specs/orvlet-engine-wisp21-eagle3.md`, Section 6). When a new single-flight FIM request arrives,
/// any superseded in-flight FIM task is cancelled immediately while preserving the prefix cache.
final class NativeWisp21SingleFlightController: @unchecked Sendable {
  struct Ticket: Sendable, Equatable {
    let id: UUID
  }

  private let lock = NSLock()
  private var activeID: UUID?
  private var activeCancel: (@Sendable () -> Void)?

  /// Registers a new single-flight request, cancelling any previously active one.
  func acquire(cancel: @escaping @Sendable () -> Void) -> Ticket {
    let ticket = Ticket(id: UUID())
    let previous: (@Sendable () -> Void)? = lock.withLock {
      let old = activeCancel
      activeID = ticket.id
      activeCancel = cancel
      return old
    }
    previous?()
    return ticket
  }

  /// Releases the ticket if it is still the active single-flight request.
  func release(_ ticket: Ticket) {
    lock.withLock {
      if activeID == ticket.id {
        activeID = nil
        activeCancel = nil
      }
    }
  }

  func isCurrent(_ ticket: Ticket) -> Bool {
    lock.withLock { activeID == ticket.id }
  }
}

// MARK: - `POST /v1/fim/completions` Endpoint

/// Dedicated structured Fill-in-the-Middle completions route (`POST /v1/fim/completions`;
/// `specs/orvlet-engine-wisp21-eagle3.md`, Section 6).
///
/// Accepts explicit `prefix` (or `prompt`), `suffix`, `fim_format` (`"spm"` default | `"psm"`),
/// `stop_mode` (`"token"` | `"line"` | `"block"`), `trim_suffix_overlap`, and `single_flight`
/// while preserving `/v1/completions` backwards compatibility.
struct FIMCompletionsAPI {
  static let route = "/v1/fim/completions"
  static let allowedFields: Set<String> = [
    "model", "prefix", "prompt", "suffix", "fim_format", "stop_mode", "trim_suffix_overlap",
    "max_tokens", "max_prompt_tokens", "temperature", "top_p", "top_k", "min_p", "seed", "stop",
    "stream", "stream_options", "priority", "single_flight", "presence_penalty",
    "frequency_penalty", "repetition_penalty", "workspace_index",
  ]

  struct ParsedRequest {
    var apiRequest: LocalAPIRequest
    let fimSpec: LocalFIMPromptSpec
    let stream: Bool
    let singleFlight: Bool
  }

  let indexes: WorkspaceFIMIndexes
  let responder: any LocalModelResponding
  let singleFlight: NativeWisp21SingleFlightController

  init(
    responder: any LocalModelResponding,
    indexes: WorkspaceFIMIndexes = WorkspaceFIMIndexes(),
    singleFlight: NativeWisp21SingleFlightController = NativeWisp21SingleFlightController()
  ) {
    self.indexes = indexes
    self.responder = responder
    self.singleFlight = singleFlight
  }

  static func matches(_ path: String) -> Bool { path == route || path == route + "/" }

  static func invalid(_ message: String) -> LocalAPIInputError { .invalid(message) }

  /// FIM usage also reports `prompt_tokens_details.cached_tokens`: the prompt tokens served from
  /// the prefix cache, so an editor (and a receipt) can tell a warm keystroke from a cold one.
  static func usage(_ completion: LocalChatCompletion) -> [String: Any] {
    completion.openAIUsage(includePromptCache: true)
  }

  private static func present(_ value: Any?) -> Any? { value is NSNull ? nil : value }

  static func parse(_ object: [String: Any], indexes: WorkspaceFIMIndexes = WorkspaceFIMIndexes()) throws -> ParsedRequest {
    for key in object.keys.sorted() where !allowedFields.contains(key) && present(object[key]) != nil {
      throw invalid("The field '\(key)' is not supported on \(route); it is refused rather than ignored.")
    }

    let prefix: String
    if let rawPrefix = present(object["prefix"]) {
      guard let text = rawPrefix as? String else {
        throw invalid("prefix must be a string.")
      }
      prefix = text
    } else if let rawPrompt = present(object["prompt"]) {
      guard let text = rawPrompt as? String else {
        throw invalid("prompt must be a string.")
      }
      prefix = text
    } else {
      throw invalid("prefix (or prompt) is required and must be a string.")
    }

    let suffix: String
    if let rawSuffix = present(object["suffix"]) {
      guard let text = rawSuffix as? String else {
        throw invalid("suffix must be a string.")
      }
      suffix = text
    } else {
      suffix = ""
    }

    guard !prefix.isEmpty || !suffix.isEmpty else {
      throw invalid("prefix and suffix cannot both be empty.")
    }

    let fimFormat: NativeWisp21FIMFormat
    if let rawFormat = present(object["fim_format"]) {
      guard let str = rawFormat as? String, let parsed = NativeWisp21FIMFormat(rawValue: str.lowercased()) else {
        throw invalid("fim_format must be 'spm' or 'psm'.")
      }
      fimFormat = parsed
    } else {
      fimFormat = .spm
    }

    let stopMode: NativeWisp21FIMStopMode
    if let rawStopMode = present(object["stop_mode"]) {
      guard let str = rawStopMode as? String, let parsed = NativeWisp21FIMStopMode(rawValue: str.lowercased()) else {
        throw invalid("stop_mode must be 'token', 'line', or 'block'.")
      }
      stopMode = parsed
    } else {
      stopMode = .token
    }

    let trimSuffixOverlap: Bool
    if let rawTrim = present(object["trim_suffix_overlap"]) {
      guard let flag = rawTrim as? NSNumber, CFGetTypeID(flag) == CFBooleanGetTypeID() else {
        throw invalid("trim_suffix_overlap must be a boolean.")
      }
      trimSuffixOverlap = flag.boolValue
    } else {
      trimSuffixOverlap = false
    }

    let enableSingleFlight: Bool
    if let rawSF = present(object["single_flight"]) {
      guard let flag = rawSF as? NSNumber, CFGetTypeID(flag) == CFBooleanGetTypeID() else {
        throw invalid("single_flight must be a boolean.")
      }
      enableSingleFlight = flag.boolValue
    } else {
      enableSingleFlight = true
    }

    let maxPromptTokens: Int
    if let rawMaxPrompt = present(object["max_prompt_tokens"]) {
      guard let num = rawMaxPrompt as? NSNumber, CFGetTypeID(num) != CFBooleanGetTypeID(),
        num.doubleValue.rounded() == num.doubleValue,
        num.intValue >= 64, num.intValue <= 32_768
      else {
        throw invalid("max_prompt_tokens must be an integer between 64 and 32768.")
      }
      maxPromptTokens = num.intValue
    } else {
      maxPromptTokens = NativeWisp21FIMHelpers.defaultMaxPromptTokens
    }

    let stream: Bool
    if let value = present(object["stream"]) {
      guard let flag = value as? NSNumber, CFGetTypeID(flag) == CFBooleanGetTypeID() else {
        throw invalid("stream must be a boolean.")
      }
      stream = flag.boolValue
    } else {
      stream = false
    }

    // Build a Chat Completions envelope for standard limits/sampling/stop validation.
    var context: LocalFIMWorkspaceHeader?
    if let snapshot = present(object["workspace_index"]) {
      do { context = try indexes.header(snapshot: snapshot, prefix: prefix, suffix: suffix) }
      catch { throw invalid("Invalid workspace index snapshot.") }
    }
    let contextText = context.map { ([$0.repo, $0.target] + $0.siblings.flatMap { [$0.path, $0.content] }).joined(separator: "\n") } ?? ""
    let admissionEstimateText = contextText + prefix + "\n" + suffix
    var body: [String: Any] = [
      "messages": [["role": "user", "content": admissionEstimateText.isEmpty ? " " : admissionEstimateText]],
      "stream": false,
    ]
    for key in [
      "model", "max_tokens", "temperature", "top_p", "top_k", "min_p", "seed", "stop",
      "presence_penalty", "frequency_penalty", "repetition_penalty",
    ] {
      if let value = present(object[key]) { body[key] = value }
    }
    if body["temperature"] == nil {
      body["temperature"] = 0.0
    }
    if body["max_tokens"] == nil {
      body["max_tokens"] = 48
    }
    if let options = present(object["stream_options"]) {
      guard let options = options as? [String: Any], Set(options.keys).isSubset(of: ["include_usage"]) else {
        throw invalid("stream_options supports only include_usage.")
      }
      body["stream_options"] = options
    }

    var apiRequest = try LocalAPIRequest(
      body: JSONSerialization.data(withJSONObject: body),
      anthropic: false
    )
    let fimSpec = LocalFIMPromptSpec(
      prefix: prefix,
      header: context,
      suffix: suffix,
      format: fimFormat,
      maxPromptTokens: maxPromptTokens,
      stopMode: stopMode,
      trimSuffixOverlap: trimSuffixOverlap
    )
    apiRequest.inference.fimPrompt = fimSpec
    apiRequest.inference.controls.tokenHealing = false
    return ParsedRequest(
      apiRequest: apiRequest,
      fimSpec: fimSpec,
      stream: stream,
      singleFlight: enableSingleFlight
    )
  }

  func serve(_ client: Int32, method: String, body: Data, allowsModelLoad: Bool) async -> EngineRouteOutcome {
    guard method == "POST" else {
      return EngineWire.error(client, status: 405, "\(method) is not allowed on \(Self.route).", anthropic: false)
    }
    let listing = await responder.modelListing()
    var parsed: ParsedRequest
    let model: String
    do {
      guard body.count <= LocalAPIRequest.maximumBodyBytes,
        let object = try? JSONSerialization.jsonObject(with: body) as? [String: Any]
      else {
        throw Self.invalid("A JSON object body is required.")
      }
      parsed = try Self.parse(object, indexes: indexes)
      if !allowsModelLoad { parsed.apiRequest.inference.allowsModelLoad = false }
      // Row 3360: when no model is explicitly named and a pinned `fimSidecar` is co-resident,
      // route directly to the pinned FIM sidecar without touching or evicting the primary coding agent.
      let requestedModel = parsed.apiRequest.model?.trimmingCharacters(in: .whitespacesAndNewlines)
      if (requestedModel == nil || requestedModel?.isEmpty == true),
        let pinnedSidecar = await responder.fimSidecarModelIdentifier() {
        model = pinnedSidecar
      } else {
        switch parsed.apiRequest.resolveModel(in: listing) {
        case .resolved(let name): model = name
        case .noneLoaded:
          throw Self.invalid("No model is loaded in the Orvlet Engine and none is available. Add an MLX or GGUF model, then retry.")
        case .unnamed:
          throw Self.invalid("No model is loaded in the Orvlet Engine, so name one: GET /v1/models lists the models on this Mac.")
        case .unknown(let requested):
          throw CoreFailure(
            code: "model_not_found",
            message: "This endpoint does not serve '\(requested)'. It serves: \(LocalModelServer.names(listing)).")
        }
      }
    } catch {
      return EngineWire.failure(client, error, anthropic: false)
    }

    let id = "fim-" + ResponsesAPI.randomID()
    let created = Int(Date().timeIntervalSince1970)
    let request = parsed.apiRequest.inference
    let fimSpec = parsed.fimSpec
    let includeUsage = parsed.apiRequest.includeUsage

    if !parsed.stream {
      let workTask = Task<LocalChatCompletion, Error> {
        try await responder.complete(model: model, request: request)
      }
      let ticket = parsed.singleFlight
        ? singleFlight.acquire { workTask.cancel() }
        : nil
      defer { if let ticket { singleFlight.release(ticket) } }
      do {
        let completion = try await withTaskCancellationHandler {
          try await workTask.value
        } onCancel: {
          workTask.cancel()
        }
        try CompletionsAPI.validate(completion, request: request)
        let stopped = NativeWisp21FIMHelpers.applyServingStops(
          completion.text,
          rawFinishReason: completion.finishReason,
          stopMode: fimSpec.stopMode,
          stopStrings: request.stop,
          suffix: fimSpec.suffix,
          trimSuffixOverlap: fimSpec.trimSuffixOverlap
        )
        var answer: [String: Any] = [
          "id": id,
          "object": "text_completion",
          "created": created,
          "model": model,
          "choices": [[
            "index": 0,
            "text": stopped.text,
            "finish_reason": stopped.finishReason,
            "logprobs": NSNull(),
          ]],
          "usage": Self.usage(completion),
        ]
        if let timings = EngineRequestMeter.current?.llamaTimings(completion) {
          answer["timings"] = timings
        }
        var outcome = EngineWire.json(client, status: 200, answer)
        outcome.model = model
        outcome.completion = completion
        return outcome
      } catch is CancellationError {
        var outcome = EngineWire.json(client, status: 200, [
          "id": id,
          "object": "text_completion",
          "created": created,
          "model": model,
          "choices": [[
            "index": 0,
            "text": "",
            "finish_reason": "cancelled",
            "logprobs": NSNull(),
          ]],
          "usage": ["prompt_tokens": 0, "completion_tokens": 0, "total_tokens": 0],
        ])
        outcome.model = model
        outcome.result = .cancelled
        return outcome
      } catch {
        var outcome = EngineWire.failure(client, error, anthropic: false)
        outcome.model = model
        return outcome
      }
    }

    return await streamed(
      client,
      request: request,
      fimSpec: fimSpec,
      id: id,
      created: created,
      model: model,
      includeUsage: includeUsage,
      useSingleFlight: parsed.singleFlight
    )
  }

  private func streamed(
    _ client: Int32,
    request: LocalInferenceRequest,
    fimSpec: LocalFIMPromptSpec,
    id: String,
    created: Int,
    model: String,
    includeUsage: Bool,
    useSingleFlight: Bool
  ) async -> EngineRouteOutcome {
    let stream: LocalModelStream
    do {
      stream = try await responder.stream(model: model, request: request)
    } catch {
      var outcome = EngineWire.failure(client, error, anthropic: false)
      outcome.model = model
      return outcome
    }

    let ticket = useSingleFlight
      ? singleFlight.acquire { stream.cancel() }
      : nil
    defer { if let ticket { singleFlight.release(ticket) } }

    var outcome = EngineRouteOutcome(status: 200, model: model, completion: nil, result: .cancelled)
    await withTaskCancellationHandler {
      var began = false
      func chunk(_ text: String, finish: String?, usage: [String: Any]? = nil) -> [String: Any] {
        var payload: [String: Any] = [
          "id": id,
          "object": "text_completion",
          "created": created,
          "model": model,
          "choices": usage != nil ? [] : [[
            "index": 0,
            "text": text,
            "finish_reason": finish.map { $0 as Any } ?? NSNull(),
            "logprobs": NSNull(),
          ]],
        ]
        if includeUsage { payload["usage"] = usage.map { $0 as Any } ?? NSNull() }
        return payload
      }
      func send(_ payload: [String: Any]) throws {
        guard HTTPReply.event(client, payload: payload) else { throw CancellationError() }
      }
      do {
        var delimiters = request.stop
        switch fimSpec.stopMode {
        case .token: break
        case .line: delimiters += ["\r", "\n", "\r\n"]
        case .block: delimiters += ["\r\n\r\n", "\n\n"]
        }
        var incremental = FIMStreamPrefix(delimiters: delimiters,
          suffixReserve: fimSpec.trimSuffixOverlap ? min(128, fimSpec.suffix.count) : 0)
        var rawText = ""
        var completion: LocalChatCompletion?
        for try await item in stream.keepaliveEvents() {
          try Task.checkCancellation()
          guard case .event(let event) = item else {
            if !began { guard HTTPReply.beginEventStream(client) else { throw CancellationError() }; began = true }
            try send(chunk("", finish: nil))
            continue
          }
          switch event {
          case .text(let delta):
            guard completion == nil else {
              throw CoreFailure(code: "invalid_stream", message: "The provider emitted content after completion.")
            }
            rawText += delta
            let ready = incremental.append(delta)
            if !ready.isEmpty {
              if !began { guard HTTPReply.beginEventStream(client) else { throw CancellationError() }; began = true }
              try send(chunk(ready, finish: nil))
            }
          case .completion(let receipt):
            completion = receipt
          case .logprobs, .promptProgress:
            continue
          case .toolCall, .reasoning:
            throw CoreFailure(code: "invalid_stream", message: "The provider sent more than text for a FIM completion.")
          }
        }
        try Task.checkCancellation()
        guard let completion, completion.text == rawText else {
          throw CoreFailure(code: "invalid_stream", message: "The streamed FIM content does not match its completion receipt.")
        }
        try CompletionsAPI.validate(completion, request: request)
        let stopped = NativeWisp21FIMHelpers.applyServingStops(
          rawText,
          rawFinishReason: completion.finishReason,
          stopMode: fimSpec.stopMode,
          stopStrings: request.stop,
          suffix: fimSpec.suffix,
          trimSuffixOverlap: fimSpec.trimSuffixOverlap
        )
        if !began { guard HTTPReply.beginEventStream(client) else { throw CancellationError() }; began = true }
        guard let remainder = incremental.finish(stopped.text) else {
          throw CoreFailure(code: "invalid_stream", message: "The final FIM text differs from its streamed prefix.")
        }
        if !remainder.isEmpty {
          try send(chunk(remainder, finish: nil))
        }
        var final = chunk("", finish: stopped.finishReason)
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
    } onCancel: {
      stream.cancel()
    }
    return outcome
  }
}
