// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import Testing
@testable import OrvletEngine

/// Anthropic thinking on `/v1/messages` (specs/orvlet-engine-cache-and-reasoning.md, row 2204).
private actor ThinkingFixtureLog {
  private(set) var requests: [LocalInferenceRequest] = []
  func record(_ request: LocalInferenceRequest) { requests.append(request) }
  func last() -> LocalInferenceRequest? { requests.last }
}

private struct ThinkingFixtureResponder: LocalModelResponding {
  static let id = "thinking-fixture"
  let log: ThinkingFixtureLog
  static let reasoning = "Let me think: two plus two is four."

  func modelIdentifiers() async -> [String] { [Self.id] }
  func modelListing() async -> [LocalModelListing] { [.init(id: Self.id, loaded: true, contextTokens: 8192)] }
  func complete(model: String, messages: [LocalChatMessage], maxTokens: Int?, temperature: Double?) async throws -> LocalChatCompletion {
    try await complete(model: model, request: .init(messages: messages, tools: [], toolChoice: .none,
      parallelTools: true, maxTokens: maxTokens, temperature: temperature))
  }
  func stream(model: String, messages: [LocalChatMessage], maxTokens: Int?, temperature: Double?) async throws -> LocalModelStream {
    try await stream(model: model, request: .init(messages: messages, tools: [], toolChoice: .none,
      parallelTools: true, maxTokens: maxTokens, temperature: temperature))
  }
  func complete(model: String, request: LocalInferenceRequest) async throws -> LocalChatCompletion {
    await log.record(request)
    var completion = LocalChatCompletion(text: "4", promptTokens: 12, outputTokens: 6, finishReason: "stop")
    if request.thinking == true { completion.reasoning = Self.reasoning }
    return completion
  }
  func stream(model: String, request: LocalInferenceRequest) async throws -> LocalModelStream {
    let completion = try await complete(model: model, request: request)
    let (stream, continuation) = AsyncThrowingStream<LocalModelStreamEvent, Error>.makeStream()
    if let reasoning = completion.reasoning { continuation.yield(.reasoning(reasoning)) }
    continuation.yield(.text(completion.text))
    continuation.yield(.completion(completion))
    continuation.finish()
    return LocalModelStream(events: stream)
  }
  func renderPrompt(model: String?, request: LocalInferenceRequest) async throws -> (model: String, prompt: String, tokens: Int) {
    // Renders reasoning the way a template that reads it would, for prompt-equality checks.
    (Self.id, request.messages.map { "\($0.role.rawValue)[\($0.reasoning ?? "")]\($0.content)" }.joined(separator: "\n"),
      max(1, request.messages.count * 4))
  }
}

@Suite(.serialized) struct AnthropicThinkingRow2204Tests {
  static let token = String(repeating: "a", count: 64)

  private func server() throws -> (LocalModelServer, ThinkingFixtureLog, UInt16) {
    let log = ThinkingFixtureLog()
    let server = LocalModelServer(responder: ThinkingFixtureResponder(log: log), port: 0, accessToken: Self.token)
    try server.start()
    return (server, log, UInt16(try #require(server.endpoint?.port)))
  }

  private func post(_ port: UInt16, _ object: [String: Any]) async throws -> (Int, [String: Any], String) {
    let reply = try await http(port, "POST", path: "/v1/messages", token: Self.token,
      body: try JSONSerialization.data(withJSONObject: object), contentType: "application/json")
    return (reply.status, (try? JSONSerialization.jsonObject(with: reply.body) as? [String: Any]) ?? [:],
      String(decoding: reply.body, as: UTF8.self))
  }

  private func request(thinking: Any?, maxTokens: Int = 2048) -> [String: Any] {
    var body: [String: Any] = ["model": ThinkingFixtureResponder.id,
      "messages": [["role": "user", "content": "What is 2 + 2?"]], "max_tokens": maxTokens]
    if let thinking { body["thinking"] = thinking }
    return body
  }

  @Test func thinkingIsAcceptedAndReturnsASignedBlock() async throws {
    let (server, log, port) = try server()
    defer { try? server.stop() }
    let reply = try await post(port, request(thinking: ["type": "enabled", "budget_tokens": 1024]))
    #expect(reply.0 == 200, Comment(rawValue: reply.2))
    let blocks = try #require(reply.1["content"] as? [[String: Any]])
    let thinking = try #require(blocks.first { $0["type"] as? String == "thinking" })
    let text = try #require(thinking["thinking"] as? String)
    let signature = try #require(thinking["signature"] as? String)
    #expect(text == ThinkingFixtureResponder.reasoning)
    #expect(!signature.isEmpty)
    #expect(EngineThinkingSignature.verify(signature, for: text))
    #expect(blocks.contains { $0["type"] as? String == "text" && $0["text"] as? String == "4" })
    let recorded = await log.last()
    let sent = try #require(recorded)
    #expect(sent.thinking == true && sent.thinkingBudget == 1024)
  }

  @Test func aResentThinkingBlockRendersTheSamePrompt() async throws {
    let (server, log, port) = try server()
    defer { try? server.stop() }
    let first = try await post(port, request(thinking: ["type": "enabled", "budget_tokens": 1024]))
    let blocks = try #require(first.1["content"] as? [[String: Any]])
    let followUp: [String: Any] = ["model": ThinkingFixtureResponder.id,
      "messages": [["role": "user", "content": "What is 2 + 2?"],
        ["role": "assistant", "content": blocks],
        ["role": "user", "content": "And 3 + 3?"]], "max_tokens": 2048,
      "thinking": ["type": "enabled", "budget_tokens": 1024]]
    let second = try await post(port, followUp)
    #expect(second.0 == 200, Comment(rawValue: second.2))
    let recorded = await log.last()
    let sent = try #require(recorded)
    let assistant = try #require(sent.messages.first { $0.role == .assistant })
    #expect(assistant.reasoning == ThinkingFixtureResponder.reasoning)
    #expect(assistant.content == "4")

    // The rendered prompt equals one built with the same reasoning through the OpenAI route.
    let parsed = try LocalAPIRequest(body: try JSONSerialization.data(withJSONObject: followUp), anthropic: true)
    var control = parsed.inference
    control.messages[1].reasoning = ThinkingFixtureResponder.reasoning
    let responder = ThinkingFixtureResponder(log: ThinkingFixtureLog())
    let renderedReply = try await responder.renderPrompt(model: nil, request: parsed.inference)
    let renderedControl = try await responder.renderPrompt(model: nil, request: control)
    #expect(renderedReply.prompt == renderedControl.prompt)
  }

  @Test func aTamperedSignatureIsRefused() async throws {
    let (server, _, port) = try server()
    defer { try? server.stop() }
    let text = ThinkingFixtureResponder.reasoning
    let tampered = EngineThinkingSignature.signature(for: text + " (edited)")
    let body: [String: Any] = ["model": ThinkingFixtureResponder.id,
      "messages": [["role": "user", "content": "What is 2 + 2?"],
        ["role": "assistant", "content": [["type": "thinking", "thinking": text, "signature": tampered]]],
        ["role": "user", "content": "Again?"]], "max_tokens": 2048]
    let reply = try await post(port, body)
    #expect(reply.0 == 400, Comment(rawValue: reply.2))
    let error = try #require(reply.1["error"] as? [String: Any])
    #expect((error["message"] as? String ?? "").contains("signature"))
  }

  @Test func aSealedRedactedBlockRendersTheSameReasoning() async throws {
    let (server, log, port) = try server()
    defer { try? server.stop() }
    let data = EngineThinkingSignature.redactedData(for: ThinkingFixtureResponder.reasoning)
    #expect(!data.isEmpty)
    let body: [String: Any] = ["model": ThinkingFixtureResponder.id,
      "messages": [["role": "user", "content": "What is 2 + 2?"],
        ["role": "assistant", "content": [["type": "redacted_thinking", "data": data]]],
        ["role": "user", "content": "Again?"]], "max_tokens": 2048]
    let reply = try await post(port, body)
    #expect(reply.0 == 200, Comment(rawValue: reply.2))
    let recorded = await log.last()
    let sent = try #require(recorded)
    #expect(sent.messages.first { $0.role == .assistant }?.reasoning == ThinkingFixtureResponder.reasoning)
  }

  @Test func adaptiveAndDisabledAreAccepted() async throws {
    let (server, log, port) = try server()
    defer { try? server.stop() }
    let adaptive = try await post(port, request(thinking: ["type": "adaptive"]))
    #expect(adaptive.0 == 200, Comment(rawValue: adaptive.2))
    let adaptiveRecorded = await log.last()
    let adaptiveRequest = try #require(adaptiveRecorded)
    #expect(adaptiveRequest.thinking == true)
    let disabled = try await post(port, request(thinking: ["type": "disabled"]))
    #expect(disabled.0 == 200, Comment(rawValue: disabled.2))
    let disabledRecorded = await log.last()
    let disabledRequest = try #require(disabledRecorded)
    #expect(disabledRequest.thinking == false)
    #expect(!(disabled.1["content"] as? [[String: Any]] ?? []).contains { $0["type"] as? String == "thinking" })
  }

  @Test func aBudgetThatLeavesNoAnswerIsRefused() async throws {
    let (server, _, port) = try server()
    defer { try? server.stop() }
    let reply = try await post(port, request(thinking: ["type": "enabled", "budget_tokens": 2048], maxTokens: 2048))
    #expect(reply.0 == 400, Comment(rawValue: reply.2))
    let error = try #require(reply.1["error"] as? [String: Any])
    #expect((error["message"] as? String ?? "").contains("max_tokens"))
  }

  @Test func theStreamCarriesASignatureDelta() async throws {
    let (server, _, port) = try server()
    defer { try? server.stop() }
    var body = request(thinking: ["type": "enabled", "budget_tokens": 1024])
    body["stream"] = true
    let reply = try await http(port, "POST", path: "/v1/messages", token: Self.token,
      body: try JSONSerialization.data(withJSONObject: body), contentType: "application/json")
    let text = String(decoding: reply.body, as: UTF8.self)
    #expect(reply.status == 200, Comment(rawValue: text))
    let events = text.components(separatedBy: "\n\n").compactMap { block -> [String: Any]? in
      block.components(separatedBy: "\n").first { $0.hasPrefix("data:") }
        .flatMap { try? JSONSerialization.jsonObject(with: Data($0.dropFirst(5).utf8)) as? [String: Any] }
    }
    #expect(events.contains { $0["type"] as? String == "content_block_start"
      && (($0["content_block"] as? [String: Any])?["type"] as? String) == "thinking" })
    let signatureDelta = events.first { event in
      (event["delta"] as? [String: Any])?["type"] as? String == "signature_delta"
    }
    let signature = try #require((signatureDelta?["delta"] as? [String: Any])?["signature"] as? String)
    #expect(EngineThinkingSignature.verify(signature, for: ThinkingFixtureResponder.reasoning))
    #expect(events.last?["type"] as? String == "message_stop")
  }

  @Test func theOpenAIRouteStillRefusesATopLevelThinkingObject() async throws {
    let (server, _, _) = try server()
    defer { try? server.stop() }
    let reply = try await postChat(server, "/v1/chat/completions", ["model": ThinkingFixtureResponder.id,
      "messages": [["role": "user", "content": "hi"]], "thinking": ["type": "enabled", "budget_tokens": 1024]])
    #expect(reply.0 == 400, Comment(rawValue: reply.2))
  }

  private func postChat(_ server: LocalModelServer, _ path: String, _ object: [String: Any]) async throws -> (Int, [String: Any], String) {
    let port = UInt16(try #require(server.endpoint?.port))
    let reply = try await http(port, "POST", path: path, token: Self.token,
      body: try JSONSerialization.data(withJSONObject: object), contentType: "application/json")
    return (reply.status, (try? JSONSerialization.jsonObject(with: reply.body) as? [String: Any]) ?? [:],
      String(decoding: reply.body, as: UTF8.self))
  }
}
