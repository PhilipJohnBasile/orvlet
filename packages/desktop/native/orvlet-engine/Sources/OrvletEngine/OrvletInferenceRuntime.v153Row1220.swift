// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation

/// Explicit, local-only settings for an in-process inference runtime.
///
/// This public surface sits above the same `EngineModelHost` actor used by the supervised engine.
/// Construct one runtime per embedding application and reuse it for its model and chat handles.
public struct OrvletInferenceConfiguration: Codable, Sendable, Equatable {
  public var modelsDirectory: String?
  public var homeDirectory: String?
  public var stateDirectory: String?
  public var idleUnloadSeconds: Int
  public var promptReuse: Bool

  public init(
    modelsDirectory: String? = nil,
    homeDirectory: String? = nil,
    stateDirectory: String? = nil,
    idleUnloadSeconds: Int = 900,
    promptReuse: Bool = true
  ) {
    self.modelsDirectory = modelsDirectory
    self.homeDirectory = homeDirectory
    self.stateDirectory = stateDirectory
    self.idleUnloadSeconds = idleUnloadSeconds
    self.promptReuse = promptReuse
  }

  public init(from decoder: Decoder) throws {
    let container = try decoder.container(keyedBy: CodingKeys.self)
    modelsDirectory = try container.decodeIfPresent(String.self, forKey: .modelsDirectory)
    homeDirectory = try container.decodeIfPresent(String.self, forKey: .homeDirectory)
    stateDirectory = try container.decodeIfPresent(String.self, forKey: .stateDirectory)
    idleUnloadSeconds = try container.decodeIfPresent(Int.self, forKey: .idleUnloadSeconds) ?? 900
    promptReuse = try container.decodeIfPresent(Bool.self, forKey: .promptReuse) ?? true
  }

  private enum CodingKeys: String, CodingKey {
    case modelsDirectory, homeDirectory, stateDirectory, idleUnloadSeconds, promptReuse
  }
}

/// A local model discovered by the runtime. The filesystem path remains private to the engine.
public struct OrvletInferenceModel: Codable, Sendable, Equatable, Identifiable {
  public let id: String
  public let name: String
  public let format: String
  public let kind: String
  public let readiness: String
  public let capabilities: [String]

  fileprivate init(entry: EngineCatalogEntry) {
    id = entry.id
    name = entry.name
    format = entry.format
    kind = entry.kind
    readiness = entry.readiness
    capabilities = entry.capabilities ?? []
  }
}

/// A typed message accepted by the in-process, text-only chat API.
public struct OrvletInferenceMessage: Codable, Sendable, Equatable {
  public enum Role: String, Codable, Sendable {
    case system, user, assistant
  }

  public let role: Role
  public let content: String

  public init(role: Role, content: String) {
    self.role = role
    self.content = content
  }
}

/// A function tool offered to the model in an in-process completion request.
public struct OrvletInferenceToolDefinition: Codable, Sendable, Equatable {
  public let name: String
  public let description: String
  public let parametersJSON: String
  public let strict: Bool

  public init(name: String, description: String = "", parametersJSON: String = "{}", strict: Bool = false) {
    self.name = name
    self.description = description
    self.parametersJSON = parametersJSON
    self.strict = strict
  }

  public init(from decoder: Decoder) throws {
    let container = try decoder.container(keyedBy: CodingKeys.self)
    name = try container.decode(String.self, forKey: .name)
    description = try container.decodeIfPresent(String.self, forKey: .description) ?? ""
    parametersJSON = try container.decodeIfPresent(String.self, forKey: .parametersJSON) ?? "{}"
    strict = try container.decodeIfPresent(Bool.self, forKey: .strict) ?? false
  }

  private enum CodingKeys: String, CodingKey {
    case name, description, parametersJSON, strict
  }
}

/// One tool call parsed from a model's answer (never executed by the inference runtime).
public struct OrvletInferenceToolCall: Codable, Sendable, Equatable {
  public let id: String
  public let name: String
  public let arguments: String

  public init(id: String, name: String, arguments: String) {
    self.id = id
    self.name = name
    self.arguments = arguments
  }
}

/// One generated token's log-probability and optional top alternatives.
public struct OrvletInferenceTokenLogprob: Codable, Sendable, Equatable {
  public struct Alternative: Codable, Sendable, Equatable {
    public let token: String
    public let logprob: Double
    public init(token: String, logprob: Double) { self.token = token; self.logprob = logprob }
  }

  public let token: String
  public let logprob: Double
  public let top: [Alternative]

  public init(token: String, logprob: Double, top: [Alternative]) {
    self.token = token
    self.logprob = logprob
    self.top = top
  }

  fileprivate init(local: LocalTokenLogprob) {
    token = String(decoding: local.bytes, as: UTF8.self)
    logprob = local.logprob
    top = local.top.map { Alternative(token: String(decoding: $0.bytes, as: UTF8.self), logprob: $0.logprob) }
  }
}

/// The text result and accounting returned by the native model host.
public struct OrvletInferenceCompletion: Codable, Sendable, Equatable {
  public let text: String
  public let promptTokens: Int
  public let outputTokens: Int
  public let finishReason: String
  public let reasoning: String?
  public let toolCalls: [OrvletInferenceToolCall]?
  public let logprobs: [OrvletInferenceTokenLogprob]?

  fileprivate init(completion: LocalChatCompletion) {
    text = completion.text
    promptTokens = completion.promptTokens
    outputTokens = completion.outputTokens
    finishReason = completion.finishReason
    reasoning = completion.reasoning
    toolCalls = completion.toolCalls.isEmpty
      ? nil
      : completion.toolCalls.map { OrvletInferenceToolCall(id: $0.id, name: $0.name, arguments: $0.arguments) }
    logprobs = completion.logprobs?.map(OrvletInferenceTokenLogprob.init(local:))
  }

  public func encode(to encoder: Encoder) throws {
    var container = encoder.container(keyedBy: CodingKeys.self)
    try container.encode(text, forKey: .text)
    try container.encode(promptTokens, forKey: .promptTokens)
    try container.encode(outputTokens, forKey: .outputTokens)
    try container.encode(finishReason, forKey: .finishReason)
    try container.encode(reasoning, forKey: .reasoning)
    try container.encodeIfPresent(toolCalls, forKey: .toolCalls)
    try container.encodeIfPresent(logprobs, forKey: .logprobs)
  }

  private enum CodingKeys: String, CodingKey {
    case text, promptTokens, outputTokens, finishReason, reasoning, toolCalls, logprobs
  }
}

/// A stable error for Swift and foreign-language wrappers.
public struct OrvletInferenceError: Error, LocalizedError, Sendable, Equatable {
  public let code: String
  public let message: String

  public var errorDescription: String? { message }

  fileprivate init(code: String, message: String) {
    self.code = code
    self.message = message
  }
}

/// One streamed text or reasoning chunk emitted by `OrvletInferenceRuntime.completeStreaming`.
public struct OrvletInferenceStreamDelta: Codable, Equatable, Sendable {
  public enum Kind: String, Codable, Equatable, Sendable {
    case text
    case reasoning
  }

  public let kind: Kind
  public let delta: String

  public init(kind: Kind, delta: String) {
    self.kind = kind
    self.delta = delta
  }
}

/// An in-process inference owner backed by the existing Orvlet Engine model host.
///
/// Each instance has one model host and one memory governor. Requests share that owner; this type
/// never launches the `orvlet-engine` process, opens an HTTP listener, downloads models, or executes
/// returned tool calls. Cancelling the calling task cancels a running load or completion at its next
/// cancellation check (`cancelled`); after `shutdown()` every call fails with `closed`.
public actor OrvletInferenceRuntime {
  private let host: EngineModelHost
  private var isShutDown = false

  public init(configuration: OrvletInferenceConfiguration = .init()) throws {
    guard (0...86_400).contains(configuration.idleUnloadSeconds) else {
      throw OrvletInferenceError(code: "invalid_configuration", message: "idleUnloadSeconds must be from 0 to 86400.")
    }
    for path in [configuration.modelsDirectory, configuration.homeDirectory, configuration.stateDirectory].compactMap({ $0 }) {
      guard !path.isEmpty, !path.utf8.contains(0), path.hasPrefix("/") else {
        throw OrvletInferenceError(code: "invalid_configuration", message: "Configured local directories must be non-empty absolute paths without null bytes.")
      }
    }
    let options = EngineOptions(
      idleUnloadSeconds: configuration.idleUnloadSeconds,
      promptReuse: configuration.promptReuse,
      modelsDirectory: configuration.modelsDirectory,
      home: configuration.homeDirectory,
      stateDirectory: configuration.stateDirectory)
    host = EngineModelHost(governor: EngineGovernor(), options: options)
  }

  /// Lists models already present in the configured local stores. This is a filesystem scan only.
  public func models(refresh: Bool = false) async throws -> [OrvletInferenceModel] {
    try requireOpen()
    return await host.models(refresh: refresh).map(OrvletInferenceModel.init(entry:))
  }

  /// Explicitly loads a locally discovered model through the native model host and its memory gate.
  public func load(model identifier: String) async throws {
    try requireOpen()
    try validateModelIdentifier(identifier)
    do {
      try Task.checkCancellation()
      _ = try await host.load(identifier)
    } catch {
      throw Self.publicError(error)
    }
  }

  /// Unloads resident chat and embedding models owned by this runtime.
  public func unload() async throws {
    try requireOpen()
    do {
      _ = try await host.unload()
    } catch {
      throw Self.publicError(error)
    }
  }

  /// Releases every model and timer this runtime holds. Later calls fail with `closed`.
  public func shutdown() async {
    guard !isShutDown else { return }
    isShutDown = true
    await host.shutdown()
  }

  private func requireOpen() throws {
    guard !isShutDown else {
      throw OrvletInferenceError(code: "closed", message: "This inference runtime was shut down.")
    }
  }

  /// Generates one text completion using the shared native model host.
  ///
  /// A request may name an already installed local model. The engine loads it on demand with the
  /// same artifact, signature, capability and memory admission checks as its local API.
  public func complete(
    model identifier: String,
    messages: [OrvletInferenceMessage],
    maxTokens: Int? = nil,
    temperature: Double? = nil,
    topP: Double? = nil,
    stop: [String]? = nil,
    seed: UInt64? = nil,
    responseSchema: String? = nil,
    tools: [OrvletInferenceToolDefinition]? = nil,
    topLogprobs: Int? = nil
  ) async throws -> OrvletInferenceCompletion {
    let request = try buildCompletionRequest(
      model: identifier, messages: messages, maxTokens: maxTokens, temperature: temperature,
      topP: topP, stop: stop, seed: seed, responseSchema: responseSchema, tools: tools, topLogprobs: topLogprobs)
    do {
      try Task.checkCancellation()
      let result = try await host.complete(model: identifier, request: request)
      // A generation that stopped because its task was cancelled is not a successful answer.
      try Task.checkCancellation()
      return OrvletInferenceCompletion(completion: result)
    } catch {
      throw Self.publicError(error)
    }
  }

  /// Generates one streaming text completion, invoking `onDelta` in order for each text or reasoning
  /// chunk before returning the final completion summary.
  public func completeStreaming(
    model identifier: String,
    messages: [OrvletInferenceMessage],
    maxTokens: Int? = nil,
    temperature: Double? = nil,
    topP: Double? = nil,
    stop: [String]? = nil,
    seed: UInt64? = nil,
    responseSchema: String? = nil,
    tools: [OrvletInferenceToolDefinition]? = nil,
    topLogprobs: Int? = nil,
    onDelta: @escaping @Sendable (OrvletInferenceStreamDelta) -> Void
  ) async throws -> OrvletInferenceCompletion {
    let request = try buildCompletionRequest(
      model: identifier, messages: messages, maxTokens: maxTokens, temperature: temperature,
      topP: topP, stop: stop, seed: seed, responseSchema: responseSchema, tools: tools, topLogprobs: topLogprobs)
    do {
      try Task.checkCancellation()
      let stream = try await host.stream(model: identifier, request: request)
      var finalCompletion: LocalChatCompletion?
      for try await event in stream.events {
        try Task.checkCancellation()
        switch event {
        case .text(let chunk):
          if !chunk.isEmpty { onDelta(.init(kind: .text, delta: chunk)) }
        case .reasoning(let chunk):
          if !chunk.isEmpty { onDelta(.init(kind: .reasoning, delta: chunk)) }
        case .completion(let result):
          finalCompletion = result
        case .toolCall, .logprobs, .promptProgress:
          break
        }
      }
      try Task.checkCancellation()
      guard let finalCompletion else {
        throw OrvletInferenceError(code: "inference_failed", message: "The local inference stream ended without a completion.")
      }
      return OrvletInferenceCompletion(completion: finalCompletion)
    } catch {
      throw Self.publicError(error)
    }
  }

  private func buildCompletionRequest(
    model identifier: String,
    messages: [OrvletInferenceMessage],
    maxTokens: Int?,
    temperature: Double?,
    topP: Double?,
    stop: [String]?,
    seed: UInt64?,
    responseSchema: String?,
    tools: [OrvletInferenceToolDefinition]?,
    topLogprobs: Int?
  ) throws -> LocalInferenceRequest {
    try requireOpen()
    try validateModelIdentifier(identifier)
    guard !messages.isEmpty, messages.count <= 4096 else {
      throw OrvletInferenceError(code: "invalid_input", message: "messages must contain from 1 to 4096 items.")
    }
    var byteCount = 0
    for message in messages {
      let (nextCount, overflow) = byteCount.addingReportingOverflow(message.content.utf8.count)
      guard !overflow, nextCount <= 1_048_576 else {
        throw OrvletInferenceError(code: "invalid_input", message: "The combined message text exceeds 1 MiB.")
      }
      byteCount = nextCount
    }
    if let maxTokens, !(1...65_536).contains(maxTokens) {
      throw OrvletInferenceError(code: "invalid_input", message: "maxTokens must be from 1 to 65536.")
    }
    if let temperature, !temperature.isFinite || !(0...2).contains(temperature) {
      throw OrvletInferenceError(code: "invalid_input", message: "temperature must be a finite value from 0 to 2.")
    }
    if let topP, !topP.isFinite || topP <= 0 || topP > 1 {
      throw OrvletInferenceError(code: "invalid_input", message: "topP must be a finite value in (0, 1].")
    }
    if let topLogprobs, !(0...20).contains(topLogprobs) {
      throw OrvletInferenceError(code: "invalid_input", message: "topLogprobs must be from 0 to 20.")
    }
    let validatedStop = stop ?? []
    if validatedStop.count > 16 || validatedStop.contains(where: { $0.isEmpty || $0.utf8.count > 1024 }) {
      throw OrvletInferenceError(code: "invalid_input", message: "stop may contain at most 16 non-empty strings up to 1024 UTF-8 bytes each.")
    }
    let responseFormat: LocalResponseFormat?
    if let responseSchema {
      guard !responseSchema.isEmpty, responseSchema.utf8.count <= 65_536 else {
        throw OrvletInferenceError(code: "invalid_input", message: "responseSchema must be a non-empty JSON Schema of at most 64 KiB.")
      }
      do {
        _ = try StructuredSchema(json: Data(responseSchema.utf8))
      } catch {
        throw OrvletInferenceError(code: "invalid_input", message: "responseSchema is not a supported JSON Schema: \(error.localizedDescription)")
      }
      responseFormat = .jsonSchema(schema: responseSchema)
    } else {
      responseFormat = nil
    }
    let localTools: [LocalToolDefinition]
    if let tools, !tools.isEmpty {
      guard tools.count <= 64 else {
        throw OrvletInferenceError(code: "invalid_input", message: "At most 64 tools may be supplied in one request.")
      }
      localTools = try tools.map { tool in
        guard !tool.name.isEmpty, tool.name.utf8.count <= 128, !tool.name.utf8.contains(0) else {
          throw OrvletInferenceError(code: "invalid_input", message: "Each tool must have a non-empty name of at most 128 bytes.")
        }
        guard tool.description.utf8.count <= 4096, tool.parametersJSON.utf8.count <= 65_536 else {
          throw OrvletInferenceError(code: "invalid_input", message: "Tool description or parametersJSON exceeds size bounds.")
        }
        let paramData = Data(tool.parametersJSON.utf8)
        guard (try? JSONSerialization.jsonObject(with: paramData)) is [String: Any] else {
          throw OrvletInferenceError(code: "invalid_input", message: "Tool '\(tool.name)' parametersJSON must be a JSON object.")
        }
        if tool.strict {
          do {
            _ = try StructuredSchema(json: paramData)
          } catch {
            throw OrvletInferenceError(code: "invalid_input", message: "Strict tool '\(tool.name)' has an unsupported schema.")
          }
        }
        var definition = LocalToolDefinition(name: tool.name, description: tool.description, parameters: paramData)
        definition.strict = tool.strict
        return definition
      }
    } else {
      localTools = []
    }
    let localMessages: [LocalChatMessage] = messages.map { message in
      let role: LocalChatMessage.Role
      switch message.role {
      case .system: role = .system
      case .user: role = .user
      case .assistant: role = .assistant
      }
      return LocalChatMessage(role: role, content: message.content)
    }
    var sampling = LocalSampling()
    sampling.topP = topP
    sampling.seed = seed
    return LocalInferenceRequest(
      messages: localMessages,
      tools: localTools,
      toolChoice: localTools.isEmpty ? .none : .auto,
      parallelTools: true,
      maxTokens: maxTokens,
      temperature: temperature,
      stop: validatedStop,
      sampling: sampling,
      responseFormat: responseFormat,
      logprobs: topLogprobs
    )
  }

  private func validateModelIdentifier(_ identifier: String) throws {
    guard !identifier.isEmpty, identifier.utf8.count <= 2048, !identifier.utf8.contains(0) else {
      throw OrvletInferenceError(code: "invalid_input", message: "model must be a non-empty identifier of at most 2048 bytes.")
    }
  }

  private static func publicError(_ error: Error) -> OrvletInferenceError {
    if let error = error as? OrvletInferenceError { return error }
    if error is CancellationError || Task.isCancelled {
      return OrvletInferenceError(code: "cancelled", message: "The operation was cancelled.")
    }
    if let failure = error as? CoreFailure {
      return OrvletInferenceError(code: failure.code, message: failure.message)
    }
    return OrvletInferenceError(code: "inference_failed", message: "The local inference request failed.")
  }
}
