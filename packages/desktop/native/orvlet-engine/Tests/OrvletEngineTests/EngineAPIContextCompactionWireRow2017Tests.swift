// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import Testing
@testable import OrvletEngine

/// The local API's compaction wire behavior (specs/orvlet-engine.md, row 2017). The fixture engine
/// counts one token per four bytes, so the test runs without weights; `ContextOverflowWireTests`
/// proves the same path on Qwen3-0.6B-4bit.
private actor CompactionFixtureLog {
  private(set) var requests: [[LocalChatMessage]] = []
  func record(_ messages: [LocalChatMessage]) { requests.append(messages) }
  func last() -> [LocalChatMessage]? { requests.last }
}

private struct CompactionFixtureResponder: LocalModelResponding, LocalTokenUtilityResponding {
  let context: Int
  let log: CompactionFixtureLog
  static let id = "compact-fixture"

  func modelIdentifiers() async -> [String] { [Self.id] }
  func modelListing() async -> [LocalModelListing] { [.init(id: Self.id, loaded: true, contextTokens: context)] }

  func complete(model: String, messages: [LocalChatMessage], maxTokens: Int?, temperature: Double?) async throws -> LocalChatCompletion {
    try await complete(model: model, request: .init(messages: messages, tools: [], toolChoice: .none,
      parallelTools: true, maxTokens: maxTokens, temperature: temperature))
  }
  func stream(model: String, messages: [LocalChatMessage], maxTokens: Int?, temperature: Double?) async throws -> LocalModelStream {
    try await stream(model: model, request: .init(messages: messages, tools: [], toolChoice: .none,
      parallelTools: true, maxTokens: maxTokens, temperature: temperature))
  }

  func complete(model: String, request: LocalInferenceRequest) async throws -> LocalChatCompletion {
    await log.record(request.messages)
    let tokens = Self.tokens(request.messages)
    guard tokens < context else {
      throw CoreFailure(code: "context_too_large", message: "The conversation uses \(tokens) tokens of \(context).",
        promptTokens: tokens, contextTokens: context)
    }
    let answer = request.messages.last(where: { $0.role == .user })?.content ?? ""
    return LocalChatCompletion(text: "answer: " + answer.prefix(40), promptTokens: tokens, outputTokens: 3)
  }

  func stream(model: String, request: LocalInferenceRequest) async throws -> LocalModelStream {
    let completion = try await complete(model: model, request: request)
    let (stream, continuation) = AsyncThrowingStream<LocalModelStreamEvent, Error>.makeStream()
    continuation.yield(.text(completion.text))
    continuation.yield(.completion(completion))
    continuation.finish()
    return LocalModelStream(events: stream)
  }

  func tokenize(model: String?, content: String, addSpecial: Bool, parseSpecial: Bool, pieces: Bool) async throws
    -> (model: String, ids: [Int], pieces: [NativeTokenPiece]?) {
    (Self.id, Array(repeating: 1, count: max(1, content.utf8.count / 4)), nil)
  }
  func detokenize(model: String?, tokens: [Int]) async throws -> (model: String, content: String) { (Self.id, "") }
  func renderPrompt(model: String?, request: LocalInferenceRequest) async throws -> (model: String, prompt: String, tokens: Int) {
    (Self.id, "", Self.tokens(request.messages))
  }

  static func tokens(_ messages: [LocalChatMessage]) -> Int {
    max(1, messages.reduce(0) { total, message in
      total + message.content.utf8.count + message.toolCalls.reduce(0) { $0 + $1.arguments.utf8.count }
    } / 4)
  }
}

@Suite(.serialized) struct EngineAPIContextCompactionWireRow2017Tests {
  static let token = String(repeating: "6", count: 64)

  private func post(_ port: UInt16, _ object: [String: Any]) async throws -> (status: Int, text: String, json: [String: Any]) {
    let reply = try await http(port, "POST", path: "/v1/chat/completions", token: Self.token,
      body: try JSONSerialization.data(withJSONObject: object), contentType: "application/json")
    return (reply.status, String(decoding: reply.body, as: UTF8.self),
      (try? JSONSerialization.jsonObject(with: reply.body) as? [String: Any]) ?? [:])
  }

  private func server(compaction: EngineAPICompactionOptions) -> (LocalModelServer, CompactionFixtureLog) {
    let log = CompactionFixtureLog()
    let responder = CompactionFixtureResponder(context: 400, log: log)
    return (LocalModelServer(responder: responder, port: 0, accessToken: Self.token, compaction: compaction), log)
  }

  /// Six turns of about 90 tokens each, the first with a tool call and its result.
  private func conversation(extraTurn: Bool = false) -> [[String: Any]] {
    func text(_ index: Int) -> String {
      "Turn \(index): the parser must keep schema_validation_\(index) in /src/turn_\(index).swift at limit \(index * 100). "
        + String(repeating: "detail ", count: 180)
    }
    var messages: [[String: Any]] = [
      ["role": "system", "content": "You are the fixture agent. Never edit main."],
      ["role": "user", "content": text(0)],
      ["role": "assistant", "content": "", "tool_calls": [["id": "call_1", "type": "function",
        "function": ["name": "read", "arguments": #"{"path":"/src/turn_0.swift"}"#]]]],
      ["role": "tool", "tool_call_id": "call_1", "content": String(repeating: "tool result ", count: 120)],
    ]
    for index in 1...(extraTurn ? 6 : 5) {
      messages.append(["role": "user", "content": text(index)])
      messages.append(["role": "assistant", "content": "Done with turn \(index)."])
    }
    messages.append(["role": "user", "content": "Final question: what is the limit?"])
    return messages
  }

  @Test func anOverlongConversationIsCompactedInsteadOfRefused() async throws {
    let (server, log) = server(compaction: .init(enabled: true, keepRecentTurns: 1))
    try server.start()
    defer { try? server.stop() }
    let port = UInt16(try #require(server.endpoint?.port))
    let reply = try await post(port, ["model": CompactionFixtureResponder.id, "messages": conversation(), "max_tokens": 16])
    #expect(reply.status == 200, "\(reply.text)")
    let report = try #require(reply.json["orvlet_compaction"] as? [String: Any], "\(reply.text)")
    #expect(report["compactions"] as? Int == 1)
    #expect((report["folded_turns"] as? Int ?? 0) >= 1)
    #expect(report["context_window"] as? Int == 400)
    #expect((report["context_used"] as? Int ?? 999) + 16 <= 400)
    let note = try #require(report["note"] as? String)
    #expect(note.contains("[orvlet memory]") && note.contains("goal:"))
    #expect(note.contains("schema_validation_0") && note.contains("/src/turn_0.swift"))

    let sent = try #require(await log.last())
    #expect(sent.first?.content == "You are the fixture agent. Never edit main.")
    #expect(sent[1].role == .system && sent[1].content.contains("[orvlet memory]"))
    #expect(sent.last?.content == "Final question: what is the limit?")
    // A folded turn takes its call and result together; a kept one keeps both.
    let calls = Dictionary(uniqueKeysWithValues: sent.flatMap(\.toolCalls).map { ($0.id, true) })
    let results = Set(sent.compactMap(\.toolCallID))
    #expect(calls.keys.allSatisfy(results.contains))
    #expect(results.allSatisfy { calls[$0] == true })
  }

  @Test func withCompactionOffTheSameConversationIsRefused() async throws {
    let (server, _) = server(compaction: .init(enabled: false))
    try server.start()
    defer { try? server.stop() }
    let port = UInt16(try #require(server.endpoint?.port))
    let reply = try await post(port, ["model": CompactionFixtureResponder.id, "messages": conversation(), "max_tokens": 16])
    let error = try #require(reply.json["error"] as? [String: Any], "\(reply.text)")
    #expect(reply.status == 400 && error["code"] as? String == "context_length_exceeded")
    #expect(reply.json["orvlet_compaction"] == nil)
  }

  @Test func aLaterTurnReportsTwoCompactionsAndTheUpdatedNote() async throws {
    let (server, _) = server(compaction: .init(enabled: true, keepRecentTurns: 1))
    try server.start()
    defer { try? server.stop() }
    let port = UInt16(try #require(server.endpoint?.port))
    let first = try await post(port, ["model": CompactionFixtureResponder.id, "messages": conversation(), "max_tokens": 16])
    let firstReport = try #require(first.json["orvlet_compaction"] as? [String: Any])
    let second = try await post(port, ["model": CompactionFixtureResponder.id, "messages": conversation(extraTurn: true), "max_tokens": 16])
    let secondReport = try #require(second.json["orvlet_compaction"] as? [String: Any], "\(second.text)")
    #expect(second.status == 200)
    #expect(secondReport["compactions"] as? Int == 2)
    #expect((secondReport["note"] as? String ?? "").contains("schema_validation_6"))
    #expect((secondReport["note"] as? String ?? "").count >= (firstReport["note"] as? String ?? "").count)
  }

  @Test func aStreamedReplyReportsCompactionInItsFirstChunk() async throws {
    let (server, _) = server(compaction: .init(enabled: true, keepRecentTurns: 1))
    try server.start()
    defer { try? server.stop() }
    let port = UInt16(try #require(server.endpoint?.port))
    let reply = try await http(port, "POST", path: "/v1/chat/completions", token: Self.token,
      body: try JSONSerialization.data(withJSONObject: ["model": CompactionFixtureResponder.id,
        "messages": conversation(), "max_tokens": 16, "stream": true]), contentType: "application/json")
    let text = String(decoding: reply.body, as: UTF8.self)
    let frames = text.components(separatedBy: "\n\n").filter { $0.hasPrefix("data: {") }
    // Row 2638 streams progress chunks first; the report rides the first chunk that carries choices.
    let first = try #require(frames.first { frame in
      guard let data = frame.dropFirst(6).data(using: .utf8),
        let payload = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else { return false }
      return (payload["choices"] as? [[String: Any]])?.isEmpty == false
    }, Comment(rawValue: text))
    let payload = try #require(try JSONSerialization.jsonObject(with: Data(first.dropFirst(6).utf8)) as? [String: Any])
    let report = try #require(payload["orvlet_compaction"] as? [String: Any], Comment(rawValue: first))
    #expect(report["compactions"] as? Int == 1 && report["context_window"] as? Int == 400)
  }

  @Test func aSystemPromptAloneOverTheWindowIsStillRefused() async throws {
    let (server, _) = server(compaction: .init(enabled: true, keepRecentTurns: 1))
    try server.start()
    defer { try? server.stop() }
    let port = UInt16(try #require(server.endpoint?.port))
    let messages: [[String: Any]] = [
      ["role": "system", "content": String(repeating: "system constraint ", count: 400)],
      ["role": "user", "content": "one"], ["role": "assistant", "content": "two"],
      ["role": "user", "content": "three"],
    ]
    let reply = try await post(port, ["model": CompactionFixtureResponder.id, "messages": messages, "max_tokens": 16])
    let error = try #require(reply.json["error"] as? [String: Any], "\(reply.text)")
    #expect(reply.status == 400 && error["code"] as? String == "context_length_exceeded")
  }
}
