// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Philip John Basile.

import Foundation
#if canImport(FoundationModels)
import FoundationModels
#endif

#if canImport(FoundationModels)
/// A text-only Foundation Models provider for a model already loaded in Orvlet Engine.
///
/// The host app supplies a user-created Orvlet Engine named API key. The package accepts only the
/// loopback API-key gateway and never receives Orvlet's private per-process Engine token.
@available(macOS 27.0, *)
public struct OrvletEngineLanguageModel: LanguageModel, Sendable, CustomStringConvertible {
  public typealias Executor = OrvletEngineLanguageModelExecutor
  public typealias Configuration = OrvletEngineLanguageModelConfiguration

  private let configuration: Configuration

  /// Orvlet Engine's Foundation Models adapter currently supports text generation only.
  public var capabilities: LanguageModelCapabilities { LanguageModelCapabilities([]) }

  public var executorConfiguration: Configuration { configuration }

  /// Creates a model using a loaded Engine model and a named key with `inference` scope.
  ///
  /// Configure a stable loopback port in Orvlet's Engine API-key settings. The Engine must be
  /// running with `modelID` already loaded when the app sends a request.
  public init(endpoint: URL, modelID: String, apiKey: String) throws {
    let normalizedEndpoint = try Self.validateEndpoint(endpoint)
    let normalizedModelID = modelID.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !normalizedModelID.isEmpty, normalizedModelID.utf8.count <= 512 else {
      throw OrvletEngineLanguageModelError.invalidModelID
    }
    guard Self.isNamedAPIKey(apiKey) else { throw OrvletEngineLanguageModelError.invalidAPIKey }
    configuration = Configuration(endpoint: normalizedEndpoint, modelID: normalizedModelID, apiKey: apiKey)
  }

  public var description: String { "Orvlet Engine Language Model (\(configuration.modelID))" }

  /// Lists the chat models Orvlet Engine reports through the API-key gateway, in its order (the
  /// loaded model first). The key needs the `models:read` scope. A listed model that is not loaded
  /// cannot be used with this provider: API keys never load or replace a model.
  ///
  /// Sends one request with no retry and never follows a redirect.
  public static func availableModels(endpoint: URL, apiKey: String) async throws -> [OrvletEngineModelDescriptor] {
    let normalizedEndpoint = try validateEndpoint(endpoint)
    guard isNamedAPIKey(apiKey) else { throw OrvletEngineLanguageModelError.invalidAPIKey }
    var request = URLRequest(url: normalizedEndpoint.appendingPathComponent("models"))
    request.httpMethod = "GET"
    request.timeoutInterval = 30
    request.setValue("application/json", forHTTPHeaderField: "Accept")
    request.setValue("Bearer \(apiKey)", forHTTPHeaderField: "Authorization")
    let (data, response) = try await OrvletEngineTransport.data(for: request)
    guard let http = response as? HTTPURLResponse, response.url == request.url else {
      throw OrvletEngineLanguageModelError.malformedResponse
    }
    try OrvletEngineTransport.check(status: http.statusCode)
    guard data.count <= 4 * 1024 * 1024,
      let listing = try? JSONDecoder().decode(EngineModelListing.self, from: data)
    else { throw OrvletEngineLanguageModelError.malformedResponse }
    return listing.data.compactMap { entry in
      guard entry.capabilities?.contains("chat") == true, !entry.id.isEmpty, entry.id.utf8.count <= 512 else { return nil }
      return OrvletEngineModelDescriptor(
        id: entry.id, isLoaded: entry.loaded ?? false, format: entry.format, contextLength: entry.contextLength)
    }
  }

  static func validateEndpoint(_ endpoint: URL) throws -> URL {
    guard let components = URLComponents(url: endpoint, resolvingAgainstBaseURL: false),
      components.scheme?.lowercased() == "http",
      let host = components.host?.lowercased(), ["localhost", "127.0.0.1", "::1"].contains(host),
      let port = components.port, (1024...65_535).contains(port),
      components.user == nil, components.password == nil,
      components.query == nil, components.fragment == nil,
      components.path == "/v1" || components.path == "/v1/"
    else { throw OrvletEngineLanguageModelError.invalidEndpoint }
    return endpoint
  }

  static func isNamedAPIKey(_ value: String) -> Bool {
    let parts = value.split(separator: "-", omittingEmptySubsequences: false)
    guard parts.count == 4, parts[0] == "orvlet", parts[1] == "key",
      parts[2].count == 16, parts[3].count == 64
    else { return false }
    return (parts[2] + parts[3]).allSatisfy { character in
      guard let scalar = character.unicodeScalars.first, character.unicodeScalars.count == 1 else { return false }
      return (48...57).contains(scalar.value) || (97...102).contains(scalar.value)
    }
  }
}
#endif

/// A chat model listed by Orvlet Engine's API-key gateway.
public struct OrvletEngineModelDescriptor: Sendable, Equatable, Hashable, Identifiable {
  /// The id to pass as `modelID`.
  public let id: String
  /// Whether the model is loaded now. Only a loaded model can serve this provider's requests.
  public let isLoaded: Bool
  /// `mlx` or `gguf`, when the Engine reports it.
  public let format: String?
  /// The context the loaded model serves, when it is loaded.
  public let contextLength: Int?

  public init(id: String, isLoaded: Bool, format: String?, contextLength: Int?) {
    self.id = id
    self.isLoaded = isLoaded
    self.format = format
    self.contextLength = contextLength
  }
}

/// Error cases thrown by the Orvlet Engine Foundation Models adapter.
public enum OrvletEngineLanguageModelError: Error, LocalizedError, Equatable, Sendable {
  case invalidEndpoint
  case invalidModelID
  case invalidAPIKey
  case configurationMismatch
  case invalidGenerationOptions
  case unsupportedStructuredGeneration
  case unsupportedToolCalling
  case unsupportedReasoning
  case unsupportedTranscriptContent
  /// Nothing answered at the endpoint: Orvlet Engine or its API-key gateway is not running there.
  case engineUnavailable
  /// The gateway answered 404: the model is not loaded, and API keys never load one.
  case modelNotLoaded
  case httpStatus(Int)
  case malformedResponse
  case malformedStream
  case truncatedStream
  case unsupportedFinishReason

  public var errorDescription: String? {
    switch self {
    case .invalidEndpoint:
      "The Orvlet Engine endpoint must be a loopback HTTP URL ending in /v1."
    case .invalidModelID:
      "Enter the id of a model already loaded in Orvlet Engine."
    case .invalidAPIKey:
      "Use a named Orvlet Engine API key with the inference scope."
    case .configurationMismatch:
      "This Orvlet Engine executor belongs to a different model configuration."
    case .invalidGenerationOptions:
      "The requested generation settings are invalid for Orvlet Engine."
    case .unsupportedStructuredGeneration:
      "This Orvlet Engine model supports text responses, not guided or structured generation."
    case .unsupportedToolCalling:
      "This Orvlet Engine model does not support Foundation Models tool calling."
    case .unsupportedReasoning:
      "This Orvlet Engine model does not expose Foundation Models reasoning controls."
    case .unsupportedTranscriptContent:
      "This Orvlet Engine model accepts only plain-text instructions and conversation turns."
    case .engineUnavailable:
      "Orvlet Engine is not reachable at this address. Start the Engine in Orvlet and check the API-key gateway port."
    case .modelNotLoaded:
      "The model is not loaded in Orvlet Engine. Load it in Orvlet; API keys never load or replace a model."
    case .httpStatus(let status):
      "The Orvlet Engine API-key gateway returned HTTP status \(status). Check that the key is valid and has the needed scope."
    case .malformedResponse:
      "The Orvlet Engine returned a response this provider cannot read."
    case .malformedStream:
      "The Orvlet Engine returned an invalid streamed response."
    case .truncatedStream:
      "The Orvlet Engine closed the response before completing the generation."
    case .unsupportedFinishReason:
      "The Orvlet Engine ended generation in a way this text-only provider cannot represent."
    }
  }
}

/// One shared ephemeral session that refuses redirects, so a key is never forwarded elsewhere.
enum OrvletEngineTransport {
  private static let session = URLSession(configuration: .ephemeral, delegate: RedirectBlocker(), delegateQueue: nil)

  static func data(for request: URLRequest) async throws -> (Data, URLResponse) {
    do {
      return try await session.data(for: request)
    } catch {
      throw mapped(error, beforeResponse: true)
    }
  }

  static func bytes(for request: URLRequest) async throws -> (URLSession.AsyncBytes, URLResponse) {
    do {
      return try await session.bytes(for: request)
    } catch {
      throw mapped(error, beforeResponse: true)
    }
  }

  /// Explicit unavailability for statuses the gateway uses for a stopped or missing model.
  static func check(status: Int) throws {
    guard (200...299).contains(status) else {
      if status == 404 { throw OrvletEngineLanguageModelError.modelNotLoaded }
      throw OrvletEngineLanguageModelError.httpStatus(status)
    }
  }

  /// Cancellation stays Swift cancellation; a refused connection is `engineUnavailable`; a
  /// connection lost after the response began is a truncated stream.
  static func mapped(_ error: any Error, beforeResponse: Bool) -> any Error {
    if error is CancellationError { return error }
    guard let urlError = error as? URLError else { return error }
    switch urlError.code {
    case .cancelled:
      return CancellationError()
    case .cannotConnectToHost, .cannotFindHost, .dnsLookupFailed, .notConnectedToInternet:
      return OrvletEngineLanguageModelError.engineUnavailable
    case .networkConnectionLost:
      return beforeResponse ? OrvletEngineLanguageModelError.engineUnavailable : OrvletEngineLanguageModelError.truncatedStream
    default:
      return beforeResponse ? error : OrvletEngineLanguageModelError.truncatedStream
    }
  }
}

private struct EngineModelListing: Decodable {
  struct Entry: Decodable {
    let id: String
    let loaded: Bool?
    let format: String?
    let contextLength: Int?
    let capabilities: [String]?
    enum CodingKeys: String, CodingKey {
      case id, loaded, format, capabilities
      case contextLength = "context_length"
    }
  }
  let data: [Entry]
}

/// Executor configuration is opaque to callers. Its unique identity keeps Foundation Models from
/// reusing an executor whose captured endpoint or key belongs to another model instance.
public struct OrvletEngineLanguageModelConfiguration: Hashable, Sendable, CustomStringConvertible,
  CustomDebugStringConvertible {
  fileprivate let identity: UUID
  fileprivate let endpoint: URL
  fileprivate let modelID: String
  fileprivate let apiKey: String

  fileprivate init(endpoint: URL, modelID: String, apiKey: String) {
    identity = UUID()
    self.endpoint = endpoint
    self.modelID = modelID
    self.apiKey = apiKey
  }

  public static func == (lhs: Self, rhs: Self) -> Bool { lhs.identity == rhs.identity }

  public func hash(into hasher: inout Hasher) { hasher.combine(identity) }

  public var description: String { "Orvlet Engine model configuration (\(modelID))" }

  public var debugDescription: String { description }
}

#if canImport(FoundationModels)
/// Translates Foundation Models text transcripts into Orvlet Engine's streamed chat API.
@available(macOS 27.0, *)
public struct OrvletEngineLanguageModelExecutor: LanguageModelExecutor, Sendable {
  public typealias Model = OrvletEngineLanguageModel
  public typealias Configuration = OrvletEngineLanguageModelConfiguration

  private let configuration: Configuration

  public init(configuration: Configuration) throws {
    self.configuration = configuration
  }

  public func respond(
    to request: LanguageModelExecutorGenerationRequest,
    model: Model,
    streamingInto channel: LanguageModelExecutorGenerationChannel
  ) async throws {
    guard configuration == model.executorConfiguration else {
      throw OrvletEngineLanguageModelError.configurationMismatch
    }
    guard request.schema == nil else { throw OrvletEngineLanguageModelError.unsupportedStructuredGeneration }
    guard request.enabledToolDefinitions.isEmpty else { throw OrvletEngineLanguageModelError.unsupportedToolCalling }
    guard request.contextOptions.reasoningLevel == nil else { throw OrvletEngineLanguageModelError.unsupportedReasoning }

    let messages = try EngineMessage.from(request.transcript)
    let options = try EngineGenerationOptions(request.generationOptions)
    let payload = try JSONEncoder().encode(EngineChatRequest(
      model: configuration.modelID,
      messages: messages,
      stream: true,
      streamOptions: .init(includeUsage: true),
      maxTokens: options.maxTokens,
      temperature: options.temperature,
      topK: options.topK,
      topP: options.topP,
      seed: options.seed
    ))

    var urlRequest = URLRequest(url: configuration.endpoint.appendingPathComponent("chat/completions"))
    urlRequest.httpMethod = "POST"
    urlRequest.httpBody = payload
    urlRequest.timeoutInterval = 600
    urlRequest.setValue("application/json", forHTTPHeaderField: "Content-Type")
    urlRequest.setValue("text/event-stream", forHTTPHeaderField: "Accept")
    urlRequest.setValue("Bearer \(configuration.apiKey)", forHTTPHeaderField: "Authorization")
    urlRequest.setValue("never", forHTTPHeaderField: "X-Orvlet-Model-Load")

    let (bytes, response) = try await OrvletEngineTransport.bytes(for: urlRequest)
    // Ending this call for any reason (cancellation, an error, or completion) ends the URL task,
    // which closes the gateway connection; the Engine cancels a generation whose client hung up.
    defer { bytes.task.cancel() }
    guard let http = response as? HTTPURLResponse else { throw OrvletEngineLanguageModelError.malformedStream }
    try OrvletEngineTransport.check(status: http.statusCode)
    guard response.url == urlRequest.url else { throw OrvletEngineLanguageModelError.invalidEndpoint }

    let entryID = request.id.uuidString
    await channel.send(.response(entryID: entryID, action: .updateMetadata([
      "modelID": configuration.modelID,
      "provider": "Orvlet Engine",
    ])))

    var sawDone = false
    var finishReason: String?
    var usage: EngineUsage?
    let task = bytes.task
    do {
      // Cancelling the session's task ends the URL task at once, even while the Engine is silent.
      try await withTaskCancellationHandler {
        for try await line in bytes.lines {
          try Task.checkCancellation()
          guard line.hasPrefix("data:") else { continue }
          let data = line.dropFirst("data:".count).trimmingCharacters(in: .whitespaces)
          if data == "[DONE]" {
            sawDone = true
            break
          }
          guard !data.isEmpty, let chunk = try? JSONDecoder().decode(EngineChatChunk.self, from: Data(data.utf8)) else {
            throw OrvletEngineLanguageModelError.malformedStream
          }
          if let responseUsage = chunk.usage { usage = responseUsage }
          for choice in chunk.choices ?? [] {
            if let reason = choice.finishReason { finishReason = reason }
            guard let delta = choice.delta else { continue }
            if let text = delta.content, !text.isEmpty {
              // The Engine streams about one token per delta, so each fragment counts as one token;
              // the final usage action replaces these with the Engine's exact totals. Foundation
              // Models publishes no session snapshot for fragments that count zero tokens.
              await channel.send(.response(entryID: entryID, action: .appendText(text, tokenCount: 1)))
            }
            if let reasoning = delta.reasoningContent, !reasoning.isEmpty {
              throw OrvletEngineLanguageModelError.unsupportedReasoning
            }
            if let calls = delta.toolCalls, !calls.isEmpty {
              throw OrvletEngineLanguageModelError.unsupportedToolCalling
            }
          }
        }
      } onCancel: {
        task.cancel()
      }
      try Task.checkCancellation()
    } catch {
      throw OrvletEngineTransport.mapped(error, beforeResponse: false)
    }

    guard sawDone else { throw OrvletEngineLanguageModelError.truncatedStream }
    guard let finishReason, ["stop", "length"].contains(finishReason) else {
      throw OrvletEngineLanguageModelError.unsupportedFinishReason
    }
    if let usage {
      guard usage.promptTokens >= 0, usage.completionTokens >= 0, usage.cachedPromptTokens >= 0,
        usage.cachedPromptTokens <= usage.promptTokens
      else { throw OrvletEngineLanguageModelError.malformedStream }
      await channel.send(.response(entryID: entryID, action: .updateUsage(
        input: .init(totalTokenCount: usage.promptTokens, cachedTokenCount: usage.cachedPromptTokens),
        output: .init(totalTokenCount: usage.completionTokens, reasoningTokenCount: 0)
      )))
    }
  }
}

@available(macOS 27.0, *)
private struct EngineGenerationOptions {
  let maxTokens: Int?
  let temperature: Double?
  let topK: Int?
  let topP: Double?
  let seed: UInt64?

  init(_ options: GenerationOptions) throws {
    guard options.maximumResponseTokens == nil
        || (1...1_048_576).contains(options.maximumResponseTokens!),
      options.temperature == nil || (options.temperature!.isFinite && (0...2).contains(options.temperature!))
    else { throw OrvletEngineLanguageModelError.invalidGenerationOptions }
    var resolvedTemperature = options.temperature
    var resolvedTopK: Int?
    var resolvedTopP: Double?
    var resolvedSeed: UInt64?

    switch options.samplingMode?.kind {
    case .greedy:
      resolvedTemperature = 0
    case .randomTopK(let count, let value):
      guard (1...100_000).contains(count), Self.isSupportedSeed(value) else {
        throw OrvletEngineLanguageModelError.invalidGenerationOptions
      }
      resolvedTopK = count
      resolvedSeed = value
    case .randomProbabilityThreshold(let threshold, let value):
      guard threshold.isFinite, (0...1).contains(threshold), Self.isSupportedSeed(value) else {
        throw OrvletEngineLanguageModelError.invalidGenerationOptions
      }
      resolvedTopP = threshold
      resolvedSeed = value
    case nil:
      break
    @unknown default:
      throw OrvletEngineLanguageModelError.malformedStream
    }

    maxTokens = options.maximumResponseTokens
    temperature = resolvedTemperature
    topK = resolvedTopK
    topP = resolvedTopP
    seed = resolvedSeed
  }

  private static func isSupportedSeed(_ seed: UInt64?) -> Bool {
    seed.map { $0 <= UInt64(UInt32.max) } ?? true
  }
}
#endif

private struct EngineMessage: Encodable {
  let role: String
  let content: String
}

#if canImport(FoundationModels)
@available(macOS 27.0, *)
private extension EngineMessage {
  static func from(_ transcript: Transcript) throws -> [Self] {
    var messages: [Self] = []
    for entry in transcript {
      switch entry {
      case .instructions(let instructions):
        guard instructions.toolDefinitions.isEmpty else { throw OrvletEngineLanguageModelError.unsupportedToolCalling }
        let content = try plainText(instructions.segments)
        if !content.isEmpty { messages.append(Self(role: "system", content: content)) }
      case .prompt(let prompt):
        guard prompt.responseFormat == nil else { throw OrvletEngineLanguageModelError.unsupportedStructuredGeneration }
        messages.append(Self(role: "user", content: try plainText(prompt.segments)))
      case .response(let response):
        messages.append(Self(role: "assistant", content: try plainText(response.segments)))
      case .toolCalls, .toolOutput:
        throw OrvletEngineLanguageModelError.unsupportedToolCalling
      case .reasoning:
        throw OrvletEngineLanguageModelError.unsupportedReasoning
      @unknown default:
        throw OrvletEngineLanguageModelError.unsupportedTranscriptContent
      }
    }
    guard !messages.isEmpty else { throw OrvletEngineLanguageModelError.unsupportedTranscriptContent }
    return messages
  }

  private static func plainText(_ segments: [Transcript.Segment]) throws -> String {
    var result = ""
    for segment in segments {
      switch segment {
      case .text(let text): result += text.content
      case .structure, .attachment:
        throw OrvletEngineLanguageModelError.unsupportedTranscriptContent
      @unknown default:
        throw OrvletEngineLanguageModelError.unsupportedTranscriptContent
      }
    }
    return result
  }
}
#endif

private struct EngineChatRequest: Encodable {
  struct StreamOptions: Encodable { let includeUsage: Bool; enum CodingKeys: String, CodingKey { case includeUsage = "include_usage" } }
  let model: String
  let messages: [EngineMessage]
  let stream: Bool
  let streamOptions: StreamOptions
  let maxTokens: Int?
  let temperature: Double?
  let topK: Int?
  let topP: Double?
  let seed: UInt64?

  enum CodingKeys: String, CodingKey {
    case model, messages, stream, streamOptions = "stream_options", maxTokens = "max_tokens"
    case temperature, topK = "top_k", topP = "top_p", seed
  }
}

private struct EngineChatChunk: Decodable {
  struct Choice: Decodable {
    struct Delta: Decodable {
      struct ToolCall: Decodable { let index: Int? }
      let content: String?
      let reasoningContent: String?
      let toolCalls: [ToolCall]?
      enum CodingKeys: String, CodingKey {
        case content
        case reasoningContent = "reasoning_content"
        case toolCalls = "tool_calls"
      }
    }
    let delta: Delta?
    let finishReason: String?
    enum CodingKeys: String, CodingKey { case delta, finishReason = "finish_reason" }
  }

  struct Usage: Decodable {
    struct PromptDetails: Decodable { let cachedTokens: Int?; enum CodingKeys: String, CodingKey { case cachedTokens = "cached_tokens" } }
    let promptTokens: Int
    let completionTokens: Int
    let promptTokensDetails: PromptDetails?
    var cachedPromptTokens: Int { promptTokensDetails?.cachedTokens ?? 0 }
    enum CodingKeys: String, CodingKey {
      case promptTokens = "prompt_tokens"
      case completionTokens = "completion_tokens"
      case promptTokensDetails = "prompt_tokens_details"
    }
  }

  let choices: [Choice]?
  let usage: Usage?
}

private typealias EngineUsage = EngineChatChunk.Usage

private final class RedirectBlocker: NSObject, URLSessionTaskDelegate, @unchecked Sendable {
  func urlSession(
    _ session: URLSession,
    task: URLSessionTask,
    willPerformHTTPRedirection response: HTTPURLResponse,
    newRequest request: URLRequest,
    completionHandler: @escaping (URLRequest?) -> Void
  ) {
    completionHandler(nil)
  }
}
