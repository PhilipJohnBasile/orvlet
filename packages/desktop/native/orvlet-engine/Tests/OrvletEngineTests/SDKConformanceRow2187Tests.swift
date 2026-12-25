// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import Testing
@testable import OrvletEngine

/// Scripted engine for SDK-conformance checks: its replies are the exact wire shapes the official
/// OpenAI and Anthropic SDKs must decode (row 2187).
private struct ConformanceResponder: LocalModelResponding {
  static let id = "conformance-fixture"

  func modelIdentifiers() async -> [String] { [Self.id] }
  func modelListing() async -> [LocalModelListing] { [.init(id: Self.id, loaded: true, format: "mlx", contextTokens: 512)] }
  func complete(model: String, messages: [LocalChatMessage], maxTokens: Int?, temperature: Double?) async throws -> LocalChatCompletion {
    try await complete(model: model, request: .init(messages: messages, tools: [], toolChoice: .none,
      parallelTools: true, maxTokens: maxTokens, temperature: temperature))
  }
  func stream(model: String, messages: [LocalChatMessage], maxTokens: Int?, temperature: Double?) async throws -> LocalModelStream {
    try await stream(model: model, request: .init(messages: messages, tools: [], toolChoice: .none,
      parallelTools: true, maxTokens: maxTokens, temperature: temperature))
  }
  func complete(model: String, request: LocalInferenceRequest) async throws -> LocalChatCompletion {
    reply(request)
  }
  func stream(model: String, request: LocalInferenceRequest) async throws -> LocalModelStream {
    let completion = reply(request)
    let (stream, continuation) = AsyncThrowingStream<LocalModelStreamEvent, Error>.makeStream()
    if !completion.text.isEmpty { continuation.yield(.text(completion.text)) }
    for call in completion.toolCalls { continuation.yield(.toolCall(call)) }
    continuation.yield(.completion(completion))
    continuation.finish()
    return LocalModelStream(events: stream)
  }

  private func reply(_ request: LocalInferenceRequest) -> LocalChatCompletion {
    if request.toolChoice == .required {
      let call = LocalToolCall(id: "call_abc123", name: "get_weather", arguments: #"{"city":"Paris"}"#)
      return LocalChatCompletion(text: "", promptTokens: 21, outputTokens: 9, finishReason: "tool_calls",
        toolCalls: [call], cachedPromptTokens: 0)
    }
    if let stop = request.stop.first, request.messages.last?.content.contains("stop") == true {
      return LocalChatCompletion(text: "before", promptTokens: 12, outputTokens: 2, finishReason: "stop",
        stopSequence: stop)
    }
    if let maximum = request.maxTokens, maximum <= 2 {
      return LocalChatCompletion(text: "cu", promptTokens: 12, outputTokens: 2, finishReason: "length")
    }
    return LocalChatCompletion(text: "Hello from Orvlet.", promptTokens: 12, outputTokens: 4, finishReason: "stop",
      cachedPromptTokens: 0)
  }
}

/// Decoders that mirror the official clients' required fields and enums. A shape the SDK would
/// reject throws here with the same reason an SDK exception would name.
private enum SDKConformance {
  struct Failure: Error, CustomStringConvertible { let description: String }

  static func object(_ value: Any?, _ name: String) throws -> [String: Any] {
    guard let object = value as? [String: Any] else { throw Failure(description: "\(name) is not an object") }
    return object
  }
  static func array(_ value: Any?, _ name: String) throws -> [Any] {
    guard let array = value as? [Any] else { throw Failure(description: "\(name) is not an array") }
    return array
  }
  static func string(_ value: Any?, _ name: String) throws -> String {
    guard let string = value as? String else { throw Failure(description: "\(name) is not a string") }
    return string
  }
  static func integer(_ value: Any?, _ name: String) throws -> Int {
    guard let number = value as? NSNumber, CFGetTypeID(number) != CFBooleanGetTypeID(),
      number.doubleValue == number.doubleValue.rounded() else { throw Failure(description: "\(name) is not an integer") }
    return number.intValue
  }
  static func oneOf(_ value: Any?, _ name: String, _ allowed: Set<String>) throws -> String {
    let text = try string(value, name)
    guard allowed.contains(text) else { throw Failure(description: "\(name) has the unknown value \(text)") }
    return text
  }

  static let finishReasons: Set<String> = ["stop", "length", "tool_calls", "content_filter", "function_call"]
  static let stopReasons: Set<String> = ["end_turn", "max_tokens", "stop_sequence", "tool_use", "pause_turn", "refusal"]

  static func openAIChat(_ body: [String: Any]) throws {
    _ = try string(body["id"], "id")
    _ = try oneOf(body["object"], "object", ["chat.completion"])
    _ = try integer(body["created"], "created")
    _ = try string(body["model"], "model")
    let choices = try array(body["choices"], "choices")
    guard !choices.isEmpty else { throw Failure(description: "choices is empty") }
    let choice = try object(choices[0], "choice")
    _ = try integer(choice["index"], "choice.index")
    let message = try object(choice["message"], "choice.message")
    _ = try oneOf(message["role"], "message.role", ["assistant"])
    if message["content"] is NSNull {} else { _ = try string(message["content"], "message.content") }
    _ = try oneOf(choice["finish_reason"], "finish_reason", finishReasons)
    if let calls = message["tool_calls"] {
      for (index, item) in try array(calls, "tool_calls").enumerated() {
        let call = try object(item, "tool_calls[\(index)]")
        _ = try string(call["id"], "tool_calls.id")
        _ = try oneOf(call["type"], "tool_calls.type", ["function"])
        let function = try object(call["function"], "tool_calls.function")
        _ = try string(function["name"], "function.name")
        let arguments = try string(function["arguments"], "function.arguments")
        guard (try? JSONSerialization.jsonObject(with: Data(arguments.utf8))) != nil else {
          throw Failure(description: "function.arguments is not JSON")
        }
      }
    }
    let usage = try object(body["usage"], "usage")
    let prompt = try integer(usage["prompt_tokens"], "usage.prompt_tokens")
    let completion = try integer(usage["completion_tokens"], "usage.completion_tokens")
    guard try integer(usage["total_tokens"], "usage.total_tokens") >= prompt + completion else {
      throw Failure(description: "usage.total_tokens is smaller than its parts")
    }
  }

  static func openAIError(_ body: [String: Any]) throws {
    let error = try object(body["error"], "error")
    _ = try oneOf(error["type"], "error.type", ["invalid_request_error", "server_error", "not_found_error", "permission_error"])
    _ = try string(error["message"], "error.message")
  }

  static func anthropicMessage(_ body: [String: Any], stopReason: String) throws {
    _ = try string(body["id"], "id")
    _ = try oneOf(body["type"], "type", ["message"])
    _ = try oneOf(body["role"], "role", ["assistant"])
    _ = try string(body["model"], "model")
    let blocks = try array(body["content"], "content")
    for (index, item) in blocks.enumerated() {
      let block = try object(item, "content[\(index)]")
      let type = try oneOf(block["type"], "content.type", ["text", "thinking", "tool_use"])
      switch type {
      case "text": _ = try string(block["text"], "content.text")
      case "thinking":
        _ = try string(block["thinking"], "content.thinking")
        _ = try string(block["signature"], "content.signature")
      default:
        _ = try string(block["id"], "content.id")
        _ = try string(block["name"], "content.name")
        _ = try object(block["input"], "content.input")
      }
    }
    _ = try oneOf(body["stop_reason"], "stop_reason", [stopReason])
    let usage = try object(body["usage"], "usage")
    _ = try integer(usage["input_tokens"], "usage.input_tokens")
    _ = try integer(usage["output_tokens"], "usage.output_tokens")
  }

  static func anthropicError(_ body: [String: Any]) throws {
    _ = try oneOf(body["type"], "type", ["error"])
    let error = try object(body["error"], "error")
    _ = try oneOf(error["type"], "error.type", ["invalid_request_error", "api_error", "not_found_error", "overloaded_error"])
    _ = try string(error["message"], "error.message")
  }

  /// Every SSE payload is `data: <json>` or `data: [DONE]`; unknown event names fail.
  static func sse(_ text: String) throws -> [[String: Any]] {
    var payloads: [[String: Any]] = []
    for raw in text.components(separatedBy: "\n") {
      let line = raw.trimmingCharacters(in: .whitespaces)
      guard !line.isEmpty else { continue }
      if line.hasPrefix("event:") { continue }
      guard line.hasPrefix("data:") else { throw Failure(description: "SSE line is not data: \(line.prefix(40))") }
      let value = line.dropFirst(5).trimmingCharacters(in: .whitespaces)
      if value == "[DONE]" { continue }
      guard let data = value.data(using: .utf8), let object = try JSONSerialization.jsonObject(with: data) as? [String: Any] else {
        throw Failure(description: "SSE data is not JSON")
      }
      payloads.append(object)
    }
    return payloads
  }
}

@Suite(.serialized) struct SDKConformanceRow2187Tests {
  static let token = String(repeating: "9", count: 64)

  private func post(_ port: UInt16, _ path: String, _ object: [String: Any]) async throws -> (Int, [String: Any], String) {
    let reply = try await http(port, "POST", path: path, token: Self.token,
      body: try JSONSerialization.data(withJSONObject: object), contentType: "application/json")
    let json = (try? JSONSerialization.jsonObject(with: reply.body) as? [String: Any]) ?? [:]
    return (reply.status, json, String(decoding: reply.body, as: UTF8.self))
  }

  private func server() throws -> (LocalModelServer, UInt16) {
    let server = LocalModelServer(responder: ConformanceResponder(), port: 0, accessToken: Self.token)
    try server.start()
    return (server, UInt16(try #require(server.endpoint?.port)))
  }

  @Test func openAIChatReplyAndStreamParseAsTheSDKExpects() async throws {
    let (server, port) = try server()
    defer { try? server.stop() }
    let body: [String: Any] = ["model": ConformanceResponder.id,
      "messages": [["role": "user", "content": "Hello"]], "max_tokens": 8]
    let (status, json, text) = try await post(port, "/v1/chat/completions", body)
    #expect(status == 200, Comment(rawValue: text))
    try SDKConformance.openAIChat(json)

    let (streamStatus, _, stream) = try await post(port, "/v1/chat/completions", body.merging(["stream": true]) { $1 })
    #expect(streamStatus == 200)
    let chunks = try SDKConformance.sse(stream)
    guard !chunks.isEmpty else { throw SDKConformance.Failure(description: "no stream chunks") }
    for chunk in chunks {
      _ = try SDKConformance.oneOf(chunk["object"], "object", ["chat.completion.chunk"])
      _ = try SDKConformance.array(chunk["choices"], "choices")
    }
    #expect(stream.contains("data: [DONE]"))
  }

  @Test func lengthCutsAndStopSequencesParseOnBothAPIs() async throws {
    let (server, port) = try server()
    defer { try? server.stop() }
    let length: [String: Any] = ["model": ConformanceResponder.id,
      "messages": [["role": "user", "content": "Hello"]], "max_tokens": 2]
    let (status, json, text) = try await post(port, "/v1/chat/completions", length)
    #expect(status == 200, Comment(rawValue: text))
    try SDKConformance.openAIChat(json)
    let choices = try SDKConformance.array(json["choices"], "choices")
    let finish = try SDKConformance.oneOf(try SDKConformance.object(choices[0], "choice")["finish_reason"],
      "finish_reason", ["length"])
    #expect(finish == "length")

    let stop: [String: Any] = ["model": ConformanceResponder.id,
      "messages": [["role": "user", "content": "please stop"]], "stop": ["END"], "max_tokens": 8]
    let (stopStatus, stopJSON, stopText) = try await post(port, "/v1/chat/completions", stop)
    #expect(stopStatus == 200, Comment(rawValue: stopText))
    try SDKConformance.openAIChat(stopJSON)

    let anthropic: [String: Any] = ["model": ConformanceResponder.id,
      "messages": [["role": "user", "content": "please stop"]], "stop_sequences": ["END"], "max_tokens": 8]
    let (messageStatus, message, messageText) = try await post(port, "/v1/messages", anthropic)
    #expect(messageStatus == 200, Comment(rawValue: messageText))
    try SDKConformance.anthropicMessage(message, stopReason: "stop_sequence")
    #expect(message["stop_sequence"] as? String == "END")
  }

  @Test func customToolCallsParseAsTheSDKExpects() async throws {
    let (server, port) = try server()
    defer { try? server.stop() }
    let tools: [Any] = [["type": "function", "function": ["name": "get_weather", "description": "Weather",
      "parameters": ["type": "object", "properties": ["city": ["type": "string"]], "required": ["city"]]]]]
    let openAI: [String: Any] = ["model": ConformanceResponder.id,
      "messages": [["role": "user", "content": "Weather in Paris?"]], "tools": tools,
      "tool_choice": "required", "max_tokens": 16]
    let (status, json, text) = try await post(port, "/v1/chat/completions", openAI)
    #expect(status == 200, Comment(rawValue: text))
    try SDKConformance.openAIChat(json)

    let anthropic: [String: Any] = ["model": ConformanceResponder.id,
      "messages": [["role": "user", "content": "Weather in Paris?"]],
      "tools": [["name": "get_weather", "description": "Weather",
        "input_schema": ["type": "object", "properties": ["city": ["type": "string"]], "required": ["city"]]]],
      "tool_choice": ["type": "any"], "max_tokens": 16]
    let (messageStatus, message, messageText) = try await post(port, "/v1/messages", anthropic)
    #expect(messageStatus == 200, Comment(rawValue: messageText))
    try SDKConformance.anthropicMessage(message, stopReason: "tool_use")
  }

  @Test func errorsParseAsTheSDKExpectsOnBothAPIs() async throws {
    let (server, port) = try server()
    defer { try? server.stop() }
    let (unknownStatus, unknown, unknownText) = try await post(port, "/v1/chat/completions",
      ["model": "nope", "messages": [["role": "user", "content": "hi"]], "max_tokens": 8])
    #expect(unknownStatus == 404, Comment(rawValue: unknownText))
    try SDKConformance.openAIError(unknown)

    let (invalidStatus, invalid, invalidText) = try await post(port, "/v1/chat/completions",
      ["model": ConformanceResponder.id, "messages": [], "max_tokens": 8])
    #expect(invalidStatus == 400, Comment(rawValue: invalidText))
    try SDKConformance.openAIError(invalid)

    let (anthropicStatus, anthropic, anthropicText) = try await post(port, "/v1/messages",
      ["model": "nope", "messages": [["role": "user", "content": "hi"]], "max_tokens": 8])
    #expect(anthropicStatus == 404, Comment(rawValue: anthropicText))
    try SDKConformance.anthropicError(anthropic)
  }

  @Test func anthropicStreamEventSequenceAndBlocksParseAsTheSDKExpects() async throws {
    let (server, port) = try server()
    defer { try? server.stop() }
    let (status, _, text) = try await post(port, "/v1/messages",
      ["model": ConformanceResponder.id, "messages": [["role": "user", "content": "Hello"]], "stream": true, "max_tokens": 8])
    #expect(status == 200, Comment(rawValue: text))
    let events = try text.components(separatedBy: "\n\n").compactMap { block -> (String, [String: Any])? in
      let name = block.components(separatedBy: "\n").first { $0.hasPrefix("event:") }.map { String($0.dropFirst(6)).trimmingCharacters(in: .whitespaces) }
      let data = block.components(separatedBy: "\n").first { $0.hasPrefix("data:") }.map { String($0.dropFirst(5)) }
      guard let name, let data, let object = try? JSONSerialization.jsonObject(with: Data(data.utf8)) as? [String: Any] else { return nil }
      return (name, object)
    }
    #expect(events.first?.0 == "message_start")
    #expect(events.last?.0 == "message_stop")
    #expect(events.contains { $0.0 == "content_block_start" } && events.contains { $0.0 == "content_block_delta" }
      && events.contains { $0.0 == "content_block_stop" } && events.contains { $0.0 == "message_delta" })
    for (name, payload) in events { #expect(payload["type"] as? String == name) }
    let start = try #require(events.first?.1["message"] as? [String: Any])
    _ = try SDKConformance.string(start["id"], "message.id")
    _ = try SDKConformance.oneOf(start["type"], "message.type", ["message"])
    let delta = try #require(events.first { $0.0 == "message_delta" }?.1["delta"] as? [String: Any])
    _ = try SDKConformance.oneOf(delta["stop_reason"], "stop_reason", SDKConformance.stopReasons)
  }
}
