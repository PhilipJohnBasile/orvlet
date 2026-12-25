// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import Testing
@testable import OrvletEngine

/// Streamed compaction progress and the overflow retry (specs/orvlet-engine.md, row 2638). The fixture
/// engine counts one token per four bytes and can refuse a prompt against a *stricter* window than the
/// one its listing reports, which is how a model whose real capacity is smaller than advertised behaves.
private actor CompactionRetryLog {
  private(set) var prompts: [Int] = []
  private(set) var compactionEvents: [[String: Any]] = []
  private(set) var attempts = 0
  func record(prompt: Int) { prompts.append(prompt); attempts += 1 }
  func events() -> [[String: Any]] { compactionEvents }
  func record(events: [[String: Any]]) { compactionEvents = events }
}

private struct CompactionRetryFixture: LocalModelResponding, LocalTokenUtilityResponding {
  let context: Int
  /// When set, generation refuses a prompt larger than this even though the listing advertises `context`.
  let strictTokens: Int?
  let log: CompactionRetryLog
  static let id = "compaction-retry-fixture"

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
    let tokens = Self.tokens(request.messages)
    await log.record(prompt: tokens)
    if let strictTokens, tokens + (request.maxTokens ?? 16) > strictTokens {
      throw CoreFailure(code: "context_too_large", message: "The prompt uses \(tokens) tokens of \(strictTokens).",
        promptTokens: tokens, contextTokens: strictTokens)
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

@Suite(.serialized) struct EngineAPIContextCompactionProgressRow2638Tests {
  static let token = String(repeating: "6", count: 64)

  /// Five long turns and a final question; each long turn is about 170 tokens.
  private func conversation(turns: Int = 5) -> [[String: Any]] {
    var messages: [[String: Any]] = [["role": "system", "content": "You are the fixture agent. Keep schema names exact."]]
    for turn in 0..<turns {
      messages.append(["role": "user", "content": "Turn \(turn): keep schema_validation_\(turn) in /src/turn_\(turn).swift. "
        + String(repeating: "detail ", count: 130)])
      messages.append(["role": "assistant", "content": "Turn \(turn) changed /src/turn_\(turn).swift."])
    }
    messages.append(["role": "user", "content": "Which file did you change last?"])
    return messages
  }

  private func server(strictTokens: Int? = nil) -> (LocalModelServer, CompactionRetryLog) {
    let log = CompactionRetryLog()
    let responder = CompactionRetryFixture(context: 400, strictTokens: strictTokens, log: log)
    return (LocalModelServer(responder: responder, port: 0, accessToken: Self.token,
      compaction: .init(enabled: true, keepRecentTurns: 2)), log)
  }

  private struct Frames {
    let body: String
    let payloads: [[String: Any]]

    /// Compaction progress objects in arrival order.
    var progress: [[String: Any]] {
      payloads.compactMap { $0["orvlet_compaction_progress"] as? [String: Any] }
    }

    /// The first payload that carries an assistant token, i.e. the answer started.
    var firstAnswerIndex: Int? {
      payloads.firstIndex { payload in
        guard let choices = payload["choices"] as? [[String: Any]], let first = choices.first,
          let delta = first["delta"] as? [String: Any] else { return false }
        return (delta["role"] as? String == "assistant") || (delta["content"] as? String)?.isEmpty == false
      }
    }

    var progressIndices: [Int] {
      payloads.indices.filter { payloads[$0]["orvlet_compaction_progress"] != nil }
    }
  }

  private func stream(_ port: UInt16, _ messages: [[String: Any]]) async throws -> Frames {
    let reply = try await http(port, "POST", path: "/v1/chat/completions", token: Self.token,
      body: try JSONSerialization.data(withJSONObject: ["model": CompactionRetryFixture.id, "messages": messages,
        "max_tokens": 16, "stream": true]), contentType: "application/json")
    let body = String(decoding: reply.body, as: UTF8.self)
    let payloads: [[String: Any]] = body.components(separatedBy: "\n\n").compactMap { frame in
      guard frame.hasPrefix("data: {"), let data = frame.dropFirst(6).data(using: .utf8) else { return nil }
      return try? JSONSerialization.jsonObject(with: data) as? [String: Any]
    }
    return Frames(body: body, payloads: payloads)
  }

  @Test func aStreamedCompactionReportsEachStepBeforeTheFirstAnswerChunk() async throws {
    let (server, _) = server()
    try server.start()
    defer { try? server.stop() }
    let port = UInt16(try #require(server.endpoint?.port))
    let frames = try await stream(port, conversation())
    let progress = frames.progress
    #expect(progress.count >= 2, Comment(rawValue: frames.body))
    #expect(progress.first?["phase"] as? String == "measuring")
    #expect(progress.last?["phase"] as? String == "compacted")
    #expect(progress.contains { $0["phase"] as? String == "folding" })
    #expect(progress.allSatisfy { $0["note"] == nil })
    #expect(progress.allSatisfy { $0["attempt"] as? Int == 1 })
    #expect(progress.last?["context_used"] as? Int ?? 999 <= 400)
    let firstAnswer = try #require(frames.firstAnswerIndex, Comment(rawValue: frames.body))
    #expect(frames.progressIndices.allSatisfy { $0 < firstAnswer })
    let report = frames.payloads.compactMap { $0["orvlet_compaction"] as? [String: Any] }.first
    #expect(report?["compactions"] as? Int == 1)
  }

  @Test func anOverflowAfterTheFirstCompactionIsRetriedWithEveryOlderTurnFolded() async throws {
    // The listing says 400 tokens, but generation accepts 300: the first compacted prompt is refused
    // and the recovery folds every older turn and succeeds instead of ending the turn.
    let (server, log) = server(strictTokens: 210)
    try server.start()
    defer { try? server.stop() }
    let port = UInt16(try #require(server.endpoint?.port))
    let frames = try await stream(port, conversation())
    let progress = frames.progress
    #expect(progress.contains { $0["phase"] as? String == "retrying" && $0["attempt"] as? Int == 2 },
      Comment(rawValue: frames.body))
    #expect(progress.contains { $0["phase"] as? String == "compacted" && $0["attempt"] as? Int == 2 })
    #expect(frames.body.contains("\"finish_reason\":\"stop\"") || frames.body.contains("chat.completion.chunk"))
    let attempts = await log.attempts
    #expect(attempts >= 2)
    let prompts = await log.prompts
    try #require(prompts.count == 2)
    #expect(prompts[1] < prompts[0], "the retry must send a smaller prompt: \(prompts)")
    #expect(frames.body.contains("[DONE]"))
  }

  @Test func aNonStreamedOverflowIsRetriedInsteadOfRefused() async throws {
    let (server, log) = server(strictTokens: 210)
    try server.start()
    defer { try? server.stop() }
    let port = UInt16(try #require(server.endpoint?.port))
    let reply = try await http(port, "POST", path: "/v1/chat/completions", token: Self.token,
      body: try JSONSerialization.data(withJSONObject: ["model": CompactionRetryFixture.id,
        "messages": conversation(), "max_tokens": 16]), contentType: "application/json")
    let text = String(decoding: reply.body, as: UTF8.self)
    #expect(reply.status == 200, Comment(rawValue: text))
    let json = try #require(try JSONSerialization.jsonObject(with: reply.body) as? [String: Any], Comment(rawValue: text))
    let report = try #require(json["orvlet_compaction"] as? [String: Any], Comment(rawValue: text))
    #expect((report["folded_turns"] as? Int ?? 0) >= 1)
    let attempts = await log.attempts
    #expect(attempts == 2)
  }

  @Test func anOverflowWithoutCompactionIsStillRefused() async throws {
    let log = CompactionRetryLog()
    let responder = CompactionRetryFixture(context: 400, strictTokens: 210, log: log)
    let server = LocalModelServer(responder: responder, port: 0, accessToken: Self.token,
      compaction: .init(enabled: false))
    try server.start()
    defer { try? server.stop() }
    let port = UInt16(try #require(server.endpoint?.port))
    let reply = try await http(port, "POST", path: "/v1/chat/completions", token: Self.token,
      body: try JSONSerialization.data(withJSONObject: ["model": CompactionRetryFixture.id,
        "messages": conversation(), "max_tokens": 16]), contentType: "application/json")
    #expect(reply.status == 400)
    let attempts = await log.attempts
    #expect(attempts == 1)
  }
}
