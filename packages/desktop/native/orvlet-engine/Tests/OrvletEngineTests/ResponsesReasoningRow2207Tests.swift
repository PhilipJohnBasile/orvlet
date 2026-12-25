// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import Testing
@testable import OrvletEngine

/// Responses API reasoning items and the encrypted carrier (specs/openai-responses-hosted-tools.md,
/// row 2207).
private actor ResponsesReasoningLog {
  private(set) var requests: [LocalInferenceRequest] = []
  func record(_ request: LocalInferenceRequest) { requests.append(request) }
  func last() -> LocalInferenceRequest? { requests.last }
}

private struct ResponsesReasoningResponder: LocalModelResponding {
  static let id = "responses-thinking-fixture"
  static let reasoning = "Check the date, then add one day."
  static let answer = "2026-10-31"
  let log: ResponsesReasoningLog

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
    let reasoned = request.thinking == true
    var completion = LocalChatCompletion(text: Self.answer, promptTokens: 20, outputTokens: 12,
      finishReason: "stop", cachedPromptTokens: request.messages.contains { !($0.reasoning ?? "").isEmpty } ? 40 : 0)
    if reasoned { completion.reasoning = Self.reasoning }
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
}

@Suite(.serialized) struct ResponsesReasoningRow2207Tests {
  static let token = String(repeating: "d", count: 64)

  private func server() throws -> (LocalModelServer, ResponsesReasoningLog, UInt16) {
    let log = ResponsesReasoningLog()
    let server = LocalModelServer(responder: ResponsesReasoningResponder(log: log), port: 0, accessToken: Self.token)
    try server.start()
    return (server, log, UInt16(try #require(server.endpoint?.port)))
  }

  private func post(_ port: UInt16, _ object: [String: Any]) async throws -> (Int, [String: Any], String) {
    let reply = try await http(port, "POST", path: "/v1/responses", token: Self.token,
      body: try JSONSerialization.data(withJSONObject: object), contentType: "application/json")
    return (reply.status, (try? JSONSerialization.jsonObject(with: reply.body) as? [String: Any]) ?? [:],
      String(decoding: reply.body, as: UTF8.self))
  }

  private func body(include: [String] = [], stream: Bool = false) -> [String: Any] {
    ["model": ResponsesReasoningResponder.id, "input": "What is tomorrow?", "stream": stream,
      "reasoning": ["effort": "medium", "summary": "auto"], "include": include, "max_output_tokens": 64]
  }

  @Test func reasoningEffortReturnsAReasoningItemWithASummary() async throws {
    let (server, log, port) = try server()
    defer { try? server.stop() }
    let reply = try await post(port, body())
    #expect(reply.0 == 200, Comment(rawValue: reply.2))
    let output = try #require(reply.1["output"] as? [[String: Any]])
    let reasoning = try #require(output.first { $0["type"] as? String == "reasoning" }, Comment(rawValue: reply.2))
    let summary = try #require(reasoning["summary"] as? [[String: Any]])
    #expect(summary.first?["text"] as? String == ResponsesReasoningResponder.reasoning)
    #expect(reasoning["encrypted_content"] == nil)
    #expect(output.contains { $0["type"] as? String == "message" })
    let reasoning_ = try #require(reply.1["reasoning"] as? [String: Any])
    #expect(reasoning_["effort"] as? String == "medium" && reasoning_["summary"] as? String == "auto")
    let sent = await log.last()
    #expect(sent?.thinking == true)
  }

  @Test func includeReasoningEncryptedContentCarriesTheSealedText() async throws {
    let (server, _, port) = try server()
    defer { try? server.stop() }
    let reply = try await post(port, body(include: ["reasoning.encrypted_content"]))
    #expect(reply.0 == 200, Comment(rawValue: reply.2))
    let output = try #require(reply.1["output"] as? [[String: Any]])
    let reasoning = try #require(output.first { $0["type"] as? String == "reasoning" })
    let carrier = try #require(reasoning["encrypted_content"] as? String)
    #expect(EngineThinkingSignature.openRedacted(carrier) == ResponsesReasoningResponder.reasoning)
  }

  @Test func aReasoningItemResentInInputRendersItsReasoningAndReportsCachedTokens() async throws {
    let (server, log, port) = try server()
    defer { try? server.stop() }
    let first = try await post(port, body(include: ["reasoning.encrypted_content"]))
    let output = try #require(first.1["output"] as? [[String: Any]])
    let reasoningItem = try #require(output.first { $0["type"] as? String == "reasoning" })
    let followUp: [String: Any] = ["model": ResponsesReasoningResponder.id, "max_output_tokens": 64,
      "reasoning": ["effort": "medium"],
      "input": [["type": "message", "role": "user", "content": "What is tomorrow?"], reasoningItem,
        ["type": "message", "role": "assistant", "content": ResponsesReasoningResponder.answer],
        ["type": "message", "role": "user", "content": "And the day after?"]]]
    let second = try await post(port, followUp)
    #expect(second.0 == 200, Comment(rawValue: second.2))
    let recorded = await log.last()
    let sent = try #require(recorded)
    let assistant = try #require(sent.messages.first { $0.role == .assistant })
    #expect(assistant.reasoning == ResponsesReasoningResponder.reasoning)
    let usage = try #require(second.1["usage"] as? [String: Any])
    let details = try #require(usage["input_tokens_details"] as? [String: Any])
    #expect(details["cached_tokens"] as? Int == 40)
  }

  @Test func aSummaryOnlyReasoningItemIsAccepted() async throws {
    let (server, log, port) = try server()
    defer { try? server.stop() }
    let followUp: [String: Any] = ["model": ResponsesReasoningResponder.id, "max_output_tokens": 64,
      "input": [["type": "message", "role": "user", "content": "What is tomorrow?"],
        ["type": "reasoning", "summary": [["type": "summary_text", "text": "A visible summary."]]],
        ["type": "message", "role": "assistant", "content": "2026-10-31"],
        ["type": "message", "role": "user", "content": "Again?"]]]
    let reply = try await post(port, followUp)
    #expect(reply.0 == 200, Comment(rawValue: reply.2))
    let recorded = await log.last()
    let sent = try #require(recorded)
    #expect(sent.messages.first { $0.role == .assistant }?.reasoning == "A visible summary.")
  }

  @Test func aStreamedReasonedTurnEmitsReasoningEventsBeforeTheMessage() async throws {
    let (server, _, port) = try server()
    defer { try? server.stop() }
    let reply = try await http(port, "POST", path: "/v1/responses", token: Self.token,
      body: try JSONSerialization.data(withJSONObject: body(stream: true)), contentType: "application/json")
    let text = String(decoding: reply.body, as: UTF8.self)
    #expect(reply.status == 200, Comment(rawValue: text))
    var events: [(String, [String: Any])] = []
    for block in text.components(separatedBy: "\n\n") {
      let name = block.components(separatedBy: "\n").first { $0.hasPrefix("event:") }.map { String($0.dropFirst(6)).trimmingCharacters(in: .whitespaces) }
      let data = block.components(separatedBy: "\n").first { $0.hasPrefix("data:") }.map { String($0.dropFirst(5)) }
      guard let name, let data, let object = try? JSONSerialization.jsonObject(with: Data(data.utf8)) as? [String: Any] else { continue }
      events.append((name, object))
    }
    let added = try #require(events.first { $0.0 == "response.output_item.added" && (($0.1["item"] as? [String: Any])?["type"] as? String) == "reasoning" })
    #expect(added.1["output_index"] as? Int == 0)
    #expect(events.contains { $0.0 == "response.reasoning_summary_text.delta" })
    #expect(events.contains { $0.0 == "response.output_item.done" && (($0.1["item"] as? [String: Any])?["type"] as? String) == "reasoning" })
    let messageAdded = try #require(events.first { $0.0 == "response.output_item.added" && (($0.1["item"] as? [String: Any])?["type"] as? String) == "message" })
    #expect(messageAdded.1["output_index"] as? Int == 1)
    let completed = try #require(events.last { $0.0 == "response.completed" })
    let response = try #require(completed.1["response"] as? [String: Any])
    let output = try #require(response["output"] as? [[String: Any]])
    #expect(output.first?["type"] as? String == "reasoning" && output.last?["type"] as? String == "message")
  }

  @Test func effortNoneLeavesReasoningOffAndMinimalTurnsItOn() async throws {
    let (server, log, port) = try server()
    defer { try? server.stop() }
    var off = body()
    off["reasoning"] = ["effort": "none"]
    let none = try await post(port, off)
    #expect(none.0 == 200, Comment(rawValue: none.2))
    let noneRecorded = await log.last()
    #expect(try #require(noneRecorded).thinking == nil)
    var minimal = body()
    minimal["reasoning"] = ["effort": "minimal"]
    let minimalReply = try await post(port, minimal)
    #expect(minimalReply.0 == 200, Comment(rawValue: minimalReply.2))
    let minimalRecorded = await log.last()
    #expect(try #require(minimalRecorded).thinking == true)
  }
}
