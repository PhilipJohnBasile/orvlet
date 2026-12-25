// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation

/// A small typed client for the user's existing Orvlet Engine, for isolated command-line and edge
/// tools on this Mac (specs/orvlet-engine-client-row-1193.md).
///
/// The client sends one bounded, streamed chat request to the Engine's loopback API-key gateway and
/// returns validated text, finish reason and usage. It never starts the Engine, loads or unloads a
/// model, spawns a process, stores or logs a key, retries, or falls back to another endpoint, model
/// or hosted service.
public struct OrvletEngineClient: Sendable {
  public enum Role: String, Codable, Sendable {
    case system, user, assistant
  }

  public struct Message: Codable, Sendable, Equatable {
    public var role: Role
    public var content: String

    public init(role: Role, content: String) {
      self.role = role
      self.content = content
    }
  }

  /// The explicitly selected Engine: its loopback gateway endpoint, a gateway key and a loaded model.
  public struct Configuration: Sendable, Equatable, CustomStringConvertible, CustomDebugStringConvertible {
    /// The gateway's `/v1` endpoint, without a trailing slash.
    public let endpoint: URL
    /// The id of the model the user already loaded.
    public let model: String
    let apiKey: String

    public init(endpoint: URL, apiKey: String, model: String) throws {
      self.endpoint = try Self.validated(endpoint)
      guard Self.isGatewayKey(apiKey) else {
        throw Failure(.invalidConfiguration,
          "Use an Orvlet Engine named key (orvlet-key-…) or agent key (orvlet-agent-…); the Engine's private token is never accepted.")
      }
      guard !model.isEmpty, model.utf8.count <= 512, model == model.trimmingCharacters(in: .whitespacesAndNewlines),
        !model.unicodeScalars.contains(where: { $0.properties.generalCategory == .control })
      else {
        throw Failure(.invalidConfiguration, "Name the loaded model with a non-empty id of at most 512 bytes.")
      }
      self.apiKey = apiKey
      self.model = model
    }

    // Never print the key.
    public var description: String { "OrvletEngineClient.Configuration(\(endpoint.absoluteString), model: \(model))" }
    public var debugDescription: String { description }

    static func validated(_ endpoint: URL) throws -> URL {
      guard let components = URLComponents(url: endpoint, resolvingAgainstBaseURL: false),
        components.scheme?.lowercased() == "http",
        let host = components.host?.lowercased(), ["127.0.0.1", "localhost", "::1", "[::1]"].contains(host),
        let port = components.port, (1024...65_535).contains(port),
        components.user == nil, components.password == nil,
        components.query == nil, components.fragment == nil,
        components.path == "/v1" || components.path == "/v1/"
      else {
        throw Failure(.invalidConfiguration,
          "The endpoint must be the Orvlet Engine API-key gateway on this Mac, such as http://127.0.0.1:18123/v1.")
      }
      var normalized = components
      normalized.path = "/v1"
      guard let url = normalized.url else {
        throw Failure(.invalidConfiguration, "The endpoint could not be read.")
      }
      return url
    }

    static func isGatewayKey(_ value: String) -> Bool {
      let hex = { (text: Substring) in text.utf8.allSatisfy { (48...57).contains($0) || (97...102).contains($0) } }
      if value.hasPrefix("orvlet-agent-") {
        let secret = value.dropFirst("orvlet-agent-".count)
        return secret.utf8.count == 64 && hex(secret)
      }
      guard value.hasPrefix("orvlet-key-") else { return false }
      let parts = value.dropFirst("orvlet-key-".count).split(separator: "-", omittingEmptySubsequences: false)
      return parts.count == 2 && parts[0].utf8.count == 16 && parts[1].utf8.count == 64 && hex(parts[0]) && hex(parts[1])
    }
  }

  /// Bounds checked before anything is sent.
  public struct Budget: Sendable, Equatable {
    public static let outputTokenRange = 1...8192
    public static let inputByteLimit = 1_048_576
    public static let deadlineRange: ClosedRange<Duration> = .seconds(1)...(.seconds(600))

    /// Sent as `max_tokens`; the answer's usage must stay within it.
    public var maxOutputTokens: Int
    /// The UTF-8 size of all message text together.
    public var maxInputBytes: Int
    /// The whole request is cancelled when it passes.
    public var deadline: Duration

    public init(maxOutputTokens: Int = 256, maxInputBytes: Int = 262_144, deadline: Duration = .seconds(120)) {
      self.maxOutputTokens = maxOutputTokens
      self.maxInputBytes = maxInputBytes
      self.deadline = deadline
    }
  }

  public struct Request: Sendable, Equatable {
    public var messages: [Message]
    public var temperature: Double?
    public var budget: Budget

    public init(messages: [Message], temperature: Double? = nil, budget: Budget = Budget()) {
      self.messages = messages
      self.temperature = temperature
      self.budget = budget
    }
  }

  public enum FinishReason: String, Codable, Sendable {
    case stop, length
  }

  public struct Usage: Codable, Sendable, Equatable {
    public let promptTokens: Int
    public let completionTokens: Int
    public let cachedPromptTokens: Int

    public init(promptTokens: Int, completionTokens: Int, cachedPromptTokens: Int) {
      self.promptTokens = promptTokens
      self.completionTokens = completionTokens
      self.cachedPromptTokens = cachedPromptTokens
    }
  }

  /// A validated answer.
  public struct Completion: Codable, Sendable, Equatable {
    public let text: String
    public let finishReason: FinishReason
    public let model: String
    public let usage: Usage
  }

  /// A stable, machine-readable failure with an English message that never contains the key.
  public struct Failure: Error, Sendable, Equatable, LocalizedError, CustomStringConvertible {
    public enum Code: String, Codable, Sendable, CaseIterable {
      case invalidConfiguration = "invalid_configuration"
      case invalidRequest = "invalid_request"
      case engineUnavailable = "engine_unavailable"
      case modelNotLoaded = "model_not_loaded"
      case unauthorized
      case engineBusy = "engine_busy"
      case httpStatus = "http_status"
      case engineError = "engine_error"
      case invalidResponse = "invalid_response"
      case deadlineExceeded = "deadline_exceeded"
      case cancelled
    }

    public let code: Code
    public let message: String
    /// The HTTP status, for failures the gateway answered with one.
    public let status: Int?

    public init(_ code: Code, _ message: String, status: Int? = nil) {
      self.code = code
      self.message = message
      self.status = status
    }

    public var errorDescription: String? { message }
    public var description: String { "\(code.rawValue): \(message)" }
  }

  public let configuration: Configuration

  public init(configuration: Configuration) {
    self.configuration = configuration
  }

  /// Sends one bounded request and returns the validated answer.
  ///
  /// Cancelling the calling task, or reaching the budget's deadline, cancels the request; the
  /// gateway then cancels the Engine generation, as for any client that hangs up.
  public func complete(_ request: Request) async throws -> Completion {
    try Self.validate(request)
    let urlRequest = try makeURLRequest(request)
    let model = configuration.model
    let maxOutputTokens = request.budget.maxOutputTokens
    let deadline = request.budget.deadline
    do {
      return try await withThrowingTaskGroup(of: Completion?.self) { group in
        group.addTask { try await Self.stream(urlRequest, model: model, maxOutputTokens: maxOutputTokens) }
        group.addTask {
          try await Task.sleep(for: deadline)
          return nil
        }
        defer { group.cancelAll() }
        guard let completion = try await group.next() ?? nil else {
          throw Failure(.deadlineExceeded, "The request took longer than its deadline and was cancelled.")
        }
        return completion
      }
    } catch let failure as Failure {
      throw failure
    } catch is CancellationError {
      throw Failure(.cancelled, "The request was cancelled.")
    } catch {
      throw Failure(.invalidResponse, "The Orvlet Engine request failed unexpectedly.")
    }
  }

  // MARK: - Request

  static func validate(_ request: Request) throws {
    let budget = request.budget
    guard Budget.outputTokenRange.contains(budget.maxOutputTokens) else {
      throw Failure(.invalidRequest, "maxOutputTokens must be from 1 to 8192.")
    }
    guard (1...Budget.inputByteLimit).contains(budget.maxInputBytes) else {
      throw Failure(.invalidRequest, "maxInputBytes must be from 1 to 1048576.")
    }
    guard Budget.deadlineRange.contains(budget.deadline) else {
      throw Failure(.invalidRequest, "The deadline must be from 1 to 600 seconds.")
    }
    guard (1...256).contains(request.messages.count) else {
      throw Failure(.invalidRequest, "Send 1 to 256 messages.")
    }
    var bytes = 0
    for message in request.messages {
      bytes += message.content.utf8.count
      guard bytes <= budget.maxInputBytes else {
        throw Failure(.invalidRequest, "The messages exceed the request's input budget of \(budget.maxInputBytes) bytes.")
      }
    }
    guard request.messages.contains(where: { $0.role == .user }) else {
      throw Failure(.invalidRequest, "Send at least one user message.")
    }
    if let temperature = request.temperature {
      guard temperature.isFinite, (0...2).contains(temperature) else {
        throw Failure(.invalidRequest, "temperature must be from 0 to 2.")
      }
    }
  }

  private func makeURLRequest(_ request: Request) throws -> URLRequest {
    struct Body: Encodable {
      struct StreamOptions: Encodable {
        let includeUsage = true
        enum CodingKeys: String, CodingKey { case includeUsage = "include_usage" }
      }
      let model: String
      let messages: [Message]
      let stream = true
      let streamOptions = StreamOptions()
      let maxTokens: Int
      let temperature: Double?
      enum CodingKeys: String, CodingKey {
        case model, messages, stream, temperature
        case streamOptions = "stream_options"
        case maxTokens = "max_tokens"
      }
    }
    var urlRequest = URLRequest(url: configuration.endpoint.appendingPathComponent("chat/completions"))
    urlRequest.httpMethod = "POST"
    urlRequest.cachePolicy = .reloadIgnoringLocalCacheData
    urlRequest.timeoutInterval = Double(request.budget.deadline.components.seconds) + 5
    urlRequest.httpBody = try JSONEncoder().encode(Body(
      model: configuration.model, messages: request.messages, maxTokens: request.budget.maxOutputTokens,
      temperature: request.temperature))
    urlRequest.setValue("application/json", forHTTPHeaderField: "Content-Type")
    urlRequest.setValue("text/event-stream", forHTTPHeaderField: "Accept")
    urlRequest.setValue("Bearer \(configuration.apiKey)", forHTTPHeaderField: "Authorization")
    // The gateway already forces this; sending it too keeps the intent explicit.
    urlRequest.setValue("never", forHTTPHeaderField: "X-Orvlet-Model-Load")
    return urlRequest
  }

  // MARK: - Response

  static let maximumLineBytes = 1_048_576

  static func stream(_ urlRequest: URLRequest, model: String, maxOutputTokens: Int) async throws -> Completion {
    let bytes: URLSession.AsyncBytes
    let response: URLResponse
    do {
      (bytes, response) = try await Transport.session.bytes(for: urlRequest)
    } catch {
      throw Transport.failure(for: error, beforeResponse: true)
    }
    // Ending this call for any reason ends the URL task and closes the gateway connection.
    defer { bytes.task.cancel() }
    guard let http = response as? HTTPURLResponse, http.url == urlRequest.url else {
      throw Failure(.invalidResponse, "The Orvlet Engine answered from an unexpected address.")
    }
    try Transport.check(status: http.statusCode)
    guard (http.value(forHTTPHeaderField: "Content-Type") ?? "").lowercased().hasPrefix("text/event-stream") else {
      throw Failure(.invalidResponse, "The Orvlet Engine did not stream its answer.")
    }
    let task = bytes.task
    do {
      // Cancelling the calling task (or the deadline) ends the URL task at once, even while the
      // Engine is silent, for example during prefill.
      return try await withTaskCancellationHandler {
        var validator = StreamValidator(model: model, maxOutputTokens: maxOutputTokens)
        var line: [UInt8] = []
        line.reserveCapacity(4096)
        for try await byte in bytes {
          if byte == 0x0A {
            try validator.consume(line: line)
            line.removeAll(keepingCapacity: true)
            if validator.finished { break }
            try Task.checkCancellation()
          } else {
            line.append(byte)
            guard line.count <= maximumLineBytes else {
              throw Failure(.invalidResponse, "The Orvlet Engine sent an event larger than 1 MiB.")
            }
          }
        }
        try Task.checkCancellation()
        return try validator.completion()
      } onCancel: {
        task.cancel()
      }
    } catch let failure as Failure {
      throw failure
    } catch {
      throw Transport.failure(for: error, beforeResponse: false)
    }
  }
}

/// Validates the Engine's server-sent chat-completion chunks as they arrive.
struct StreamValidator {
  static let maximumTextBytes = 4 * 1_048_576

  let model: String
  let maxOutputTokens: Int
  private(set) var text = ""
  private(set) var finishReason: OrvletEngineClient.FinishReason?
  private(set) var usage: OrvletEngineClient.Usage?
  private(set) var finished = false

  init(model: String, maxOutputTokens: Int) {
    self.model = model
    self.maxOutputTokens = maxOutputTokens
  }

  private func invalid(_ message: String) -> OrvletEngineClient.Failure {
    OrvletEngineClient.Failure(.invalidResponse, message)
  }

  mutating func consume(line raw: [UInt8]) throws {
    var bytes = raw[...]
    if bytes.last == 0x0D { bytes = bytes.dropLast() }
    guard !bytes.isEmpty else { return }
    guard let line = String(bytes: bytes, encoding: .utf8) else { throw invalid("The Orvlet Engine sent text that is not UTF-8.") }
    // Comments and the other event fields carry nothing this client uses.
    guard line.hasPrefix("data:") else { return }
    guard !finished else { throw invalid("The Orvlet Engine sent data after the end of its answer.") }
    let payload = line.dropFirst("data:".count).trimmingCharacters(in: .whitespaces)
    if payload == "[DONE]" {
      finished = true
      return
    }
    guard let object = (try? JSONSerialization.jsonObject(with: Data(payload.utf8))) as? [String: Any] else {
      throw invalid("The Orvlet Engine sent an event that is not a JSON object.")
    }
    if let error = object["error"] {
      let message = ((error as? [String: Any])?["message"] as? String).map { String($0.prefix(512)) }
      throw OrvletEngineClient.Failure(.engineError, message.map { "The Orvlet Engine stopped the request: \($0)" }
        ?? "The Orvlet Engine stopped the request.")
    }
    if let chunkModel = object["model"] {
      guard chunkModel as? String == model else { throw invalid("The Orvlet Engine answered with a different model.") }
    }
    if let usageValue = object["usage"], !(usageValue is NSNull) {
      guard usage == nil else { throw invalid("The Orvlet Engine reported usage twice.") }
      usage = try Self.usage(usageValue, maxOutputTokens: maxOutputTokens)
    }
    guard let choices = object["choices"] as? [Any] else { throw invalid("The Orvlet Engine sent a chunk without choices.") }
    for value in choices {
      guard let choice = value as? [String: Any] else { throw invalid("The Orvlet Engine sent an invalid choice.") }
      if let index = choice["index"] {
        guard jsonNumber(index)?.intValue == 0 else { throw invalid("The Orvlet Engine sent more than one choice.") }
      }
      if let delta = choice["delta"], !(delta is NSNull) {
        guard let delta = delta as? [String: Any] else { throw invalid("The Orvlet Engine sent an invalid delta.") }
        if let reasoning = delta["reasoning_content"], !(reasoning is NSNull) {
          throw invalid("The Orvlet Engine streamed reasoning; this client accepts text answers only.")
        }
        if let calls = delta["tool_calls"], !(calls is NSNull) {
          throw invalid("The Orvlet Engine proposed tool calls; this client accepts text answers only.")
        }
        if let content = delta["content"], !(content is NSNull) {
          guard let piece = content as? String else { throw invalid("The Orvlet Engine sent non-text content.") }
          guard finishReason == nil else { throw invalid("The Orvlet Engine sent text after the answer finished.") }
          text += piece
          guard text.utf8.count <= Self.maximumTextBytes else { throw invalid("The Orvlet Engine's answer exceeded 4 MiB.") }
        }
      }
      if let reason = choice["finish_reason"], !(reason is NSNull) {
        guard let name = reason as? String, let parsed = OrvletEngineClient.FinishReason(rawValue: name) else {
          throw invalid("The Orvlet Engine ended the answer in a way this text-only client does not accept.")
        }
        guard finishReason == nil else { throw invalid("The Orvlet Engine finished the answer twice.") }
        finishReason = parsed
      }
    }
  }

  func completion() throws -> OrvletEngineClient.Completion {
    guard finished else { throw invalid("The Orvlet Engine closed the answer before it was complete.") }
    guard let finishReason else { throw invalid("The Orvlet Engine's answer has no finish reason.") }
    guard let usage else { throw invalid("The Orvlet Engine's answer has no usage.") }
    return OrvletEngineClient.Completion(text: text, finishReason: finishReason, model: model, usage: usage)
  }

  static func usage(_ value: Any, maxOutputTokens: Int) throws -> OrvletEngineClient.Usage {
    func count(_ value: Any?) -> Int? {
      guard let number = jsonNumber(value) else { return nil }
      let integer = number.intValue
      return Double(integer) == number.doubleValue ? integer : nil
    }
    guard let object = value as? [String: Any],
      let prompt = count(object["prompt_tokens"]), prompt >= 1,
      let completion = count(object["completion_tokens"]), (0...maxOutputTokens).contains(completion)
    else {
      throw OrvletEngineClient.Failure(.invalidResponse, "The Orvlet Engine reported usage outside the request's budget.")
    }
    var cached = 0
    if let details = object["prompt_tokens_details"], !(details is NSNull) {
      guard let details = details as? [String: Any] else {
        throw OrvletEngineClient.Failure(.invalidResponse, "The Orvlet Engine reported invalid prompt token details.")
      }
      if let value = details["cached_tokens"], !(value is NSNull) {
        guard let parsed = count(value), (0...prompt).contains(parsed) else {
          throw OrvletEngineClient.Failure(.invalidResponse, "The Orvlet Engine reported invalid cached prompt tokens.")
        }
        cached = parsed
      }
    }
    return OrvletEngineClient.Usage(promptTokens: prompt, completionTokens: completion, cachedPromptTokens: cached)
  }
}

/// A JSON number, never a JSON boolean. On Darwin a decoded 0 or 1 also bridges to `Bool`, so the
/// boolean check must use the Core Foundation type.
func jsonNumber(_ value: Any?) -> NSNumber? {
  guard let number = value as? NSNumber, CFGetTypeID(number) != CFBooleanGetTypeID() else { return nil }
  return number
}

/// One shared ephemeral session: no cookies, cache or proxy, and redirects refused so a key is never
/// forwarded to another address.
enum Transport {
  static let session: URLSession = {
    let configuration = URLSessionConfiguration.ephemeral
    configuration.urlCache = nil
    configuration.httpCookieStorage = nil
    configuration.httpShouldSetCookies = false
    configuration.connectionProxyDictionary = ["HTTPEnable": 0, "HTTPSEnable": 0, "SOCKSEnable": 0]
    configuration.timeoutIntervalForRequest = 605
    configuration.timeoutIntervalForResource = 610
    return URLSession(configuration: configuration, delegate: RedirectRefuser(), delegateQueue: nil)
  }()

  static func check(status: Int) throws {
    switch status {
    case 200...299:
      return
    case 404:
      throw OrvletEngineClient.Failure(.modelNotLoaded,
        "The model is not loaded in Orvlet Engine. Load it in Orvlet; this client never loads or replaces a model.", status: status)
    case 401, 403:
      throw OrvletEngineClient.Failure(.unauthorized,
        "The Orvlet Engine refused the key: it is invalid, revoked or expired, or lacks the inference scope.", status: status)
    case 429, 503:
      throw OrvletEngineClient.Failure(.engineBusy, "The Orvlet Engine is busy or refused the memory this request needs.", status: status)
    default:
      throw OrvletEngineClient.Failure(.httpStatus, "The Orvlet Engine answered HTTP \(status).", status: status)
    }
  }

  static func failure(for error: any Error, beforeResponse: Bool) -> any Error {
    if error is CancellationError || error is OrvletEngineClient.Failure { return error }
    guard let urlError = error as? URLError else {
      return OrvletEngineClient.Failure(.invalidResponse, "The Orvlet Engine request failed.")
    }
    switch urlError.code {
    case .cancelled:
      return CancellationError()
    case .cannotConnectToHost, .cannotFindHost, .dnsLookupFailed, .notConnectedToInternet:
      return OrvletEngineClient.Failure(.engineUnavailable,
        "Nothing answers at the endpoint: Orvlet Engine or its API-key gateway is not running there.")
    case .networkConnectionLost where beforeResponse:
      return OrvletEngineClient.Failure(.engineUnavailable, "Orvlet Engine closed the connection before answering.")
    case .timedOut:
      return OrvletEngineClient.Failure(.deadlineExceeded, "The Orvlet Engine stopped responding.")
    default:
      return OrvletEngineClient.Failure(.invalidResponse,
        beforeResponse ? "The Orvlet Engine request failed (\(urlError.code.rawValue))." : "The Orvlet Engine closed the answer before it was complete.")
    }
  }
}

private final class RedirectRefuser: NSObject, URLSessionTaskDelegate, @unchecked Sendable {
  func urlSession(
    _ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
    newRequest request: URLRequest, completionHandler: @escaping (URLRequest?) -> Void
  ) {
    completionHandler(nil)
  }
}
