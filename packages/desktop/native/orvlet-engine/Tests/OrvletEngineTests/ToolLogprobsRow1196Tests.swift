// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import Testing
@testable import OrvletEngine

/// Deterministic protocol records, not a substitute for measured MLX/GGUF scores.
private actor ToolLogprobResponder: LocalModelResponding {
  let calls: Bool
  let mismatch: Bool
  private var requests: [LocalInferenceRequest] = []

  init(calls: Bool, mismatch: Bool = false) { self.calls = calls; self.mismatch = mismatch }
  func modelIdentifiers() async -> [String] { ["protocol-fixture"] }
  func recordedRequests() -> [LocalInferenceRequest] { requests }
  func complete(model: String, messages: [LocalChatMessage], maxTokens: Int?, temperature: Double?) async throws -> LocalChatCompletion {
    throw CoreFailure(code: "unavailable_capability", message: "The fixture requires the full request contract.")
  }
  func stream(model: String, messages: [LocalChatMessage], maxTokens: Int?, temperature: Double?) async throws -> LocalModelStream {
    throw CoreFailure(code: "unavailable_capability", message: "The fixture requires the full request contract.")
  }

  static func scores(calls: Bool) -> [LocalTokenLogprob] {
    [
      .init(bytes: Array((calls ? "<tool_call>" : "Oak").utf8), logprob: -0.25,
        top: [.init(bytes: Array("A".utf8), logprob: -0.5)]),
      .init(bytes: Array((calls ? #"{"name":"echo","arguments":{"a":1}}</tool_call>"# : " trees").utf8),
        logprob: -0.75, top: []),
    ]
  }

  private func completion(_ request: LocalInferenceRequest) -> LocalChatCompletion {
    requests.append(request)
    var result = LocalChatCompletion(text: calls ? "" : "Oak trees", promptTokens: 5, outputTokens: 2,
      finishReason: calls ? "tool_calls" : "stop",
      toolCalls: calls ? [.init(id: "call_fixture", name: "echo", arguments: #"{"a":1}"#)] : [])
    if request.logprobs != nil { result.logprobs = Self.scores(calls: calls) }
    return result
  }

  func complete(model: String, request: LocalInferenceRequest) async throws -> LocalChatCompletion {
    completion(request)
  }
  func stream(model: String, request: LocalInferenceRequest) async throws -> LocalModelStream {
    let result = completion(request)
    let (events, continuation) = AsyncThrowingStream<LocalModelStreamEvent, Error>.makeStream()
    if let scores = result.logprobs { continuation.yield(.logprobs([scores[0]])) }
    if calls {
      for call in result.toolCalls { continuation.yield(.toolCall(call)) }
    } else { continuation.yield(.text("Oak")) }
    if !mismatch, let scores = result.logprobs { continuation.yield(.logprobs([scores[1]])) }
    if !calls { continuation.yield(.text(" trees")) }
    continuation.yield(.completion(result))
    continuation.finish()
    return LocalModelStream(events: events)
  }
}

@Suite(.serialized) struct ToolLogprobsRow1196Tests {
  static let token = String(repeating: "7", count: 64)
  static var tools: [[String: Any]] { [
    ["type": "function", "function": ["name": "echo", "strict": true,
      "parameters": ["type": "object", "properties": ["a": ["type": "integer"]],
        "required": ["a"], "additionalProperties": false]]],
    ["type": "function", "function": ["name": "other", "parameters": ["type": "object"]]],
  ] }

  static func body(choice: Any = "auto", stream: Bool = false) throws -> Data {
    try JSONSerialization.data(withJSONObject: ["model": "protocol-fixture",
      "messages": [["role": "user", "content": "Ordinary tool-capable task."]], "tools": tools,
      "tool_choice": choice, "parallel_tool_calls": false, "logprobs": true, "top_logprobs": 1,
      "max_completion_tokens": 128, "stream": stream], options: [.sortedKeys])
  }
  static func object(_ data: Data) throws -> [String: Any] {
    try #require(JSONSerialization.jsonObject(with: data) as? [String: Any])
  }
  static func choices(_ data: Data) throws -> [[String: Any]] {
    try #require(try object(data)["choices"] as? [[String: Any]])
  }
  static func events(_ data: Data) throws -> [[String: Any]] {
    try String(decoding: data, as: UTF8.self).split(separator: "\n")
      .filter { $0.hasPrefix("data: {") }.map { try object(Data($0.dropFirst(6).utf8)) }
  }
  static func canonical(_ value: Any) throws -> Data {
    try JSONSerialization.data(withJSONObject: value, options: [.sortedKeys])
  }
  private func withServer(calls: Bool, mismatch: Bool = false,
    _ body: (ToolLogprobResponder, UInt16) async throws -> Void) async throws {
    let responder = ToolLogprobResponder(calls: calls, mismatch: mismatch)
    let server = LocalModelServer(responder: responder, port: 0, accessToken: Self.token)
    try server.start()
    defer { try? server.stop() }
    try await body(responder, UInt16(try #require(server.endpoint?.port)))
  }

  @Test func logprobsRetainToolsAndEveryExistingChoice() throws {
    let cases: [(Any, LocalToolChoice, [String])] = [
      ("auto", .auto, ["echo", "other"]), ("required", .required, ["echo", "other"]),
      (["type": "function", "function": ["name": "echo"]], .named("echo"), ["echo"]),
      ("none", .none, []),
    ]
    for (choice, expected, enabled) in cases {
      let parsed = try LocalAPIRequest(body: Self.body(choice: choice), anthropic: false).inference
      #expect(parsed.tools.map(\.name) == ["echo", "other"])
      #expect(parsed.tools.first?.strict == true)
      #expect(parsed.toolChoice == expected && parsed.enabledTools.map(\.name) == enabled)
      #expect(parsed.logprobs == 1 && parsed.maxTokens == 128 && !parsed.parallelTools)
      #expect(parsed.needsToolProtocol && parsed.needsDirectGeneration)
      let text = LocalChatCompletion(text: "Oak trees", promptTokens: 1, outputTokens: 2)
      let call = LocalChatCompletion(text: "", promptTokens: 1, outputTokens: 2, finishReason: "tool_calls",
        toolCalls: [.init(id: "call_valid", name: "echo", arguments: #"{"a":1}"#)])
      if expected == .none {
        #expect(throws: Never.self) { try parsed.validateCompletion(text) }
        #expect(throws: CoreFailure.self) { try parsed.validateCompletion(call) }
      } else {
        #expect(throws: Never.self) { try parsed.validateCompletion(call) }
        if expected != .auto { #expect(throws: CoreFailure.self) { try parsed.validateCompletion(text) } }
      }
      if expected == .named("echo") {
        let other = LocalChatCompletion(text: "", promptTokens: 1, outputTokens: 2, finishReason: "tool_calls",
          toolCalls: [.init(id: "call_other", name: "other", arguments: "{}")])
        #expect(throws: CoreFailure.self) { try parsed.validateCompletion(other) }
      }
    }
  }

  @Test func requiredNamedAndNoneStayAdmittedWithScores() async throws {
    let cases: [(Any, LocalToolChoice, Bool)] = [
      ("required", .required, true),
      (["type": "function", "function": ["name": "echo"]], .named("echo"), true),
      ("none", .none, false),
    ]
    for (choice, expected, calls) in cases {
      try await withServer(calls: calls) { responder, port in
        let reply = try await http(port, "POST", path: "/v1/chat/completions", token: Self.token,
          body: Self.body(choice: choice), contentType: "application/json")
        #expect(reply.status == 200)
        let projected = try #require(try Self.choices(reply.body).first)
        #expect(projected["logprobs"] != nil)
        let requests = await responder.recordedRequests()
        #expect(requests.count == 1 && requests.first?.toolChoice == expected && requests.first?.logprobs == 1)
        #expect(requests.first?.tools.map(\.name) == ["echo", "other"])
      }
    }
  }

  @Test(arguments: [false, true]) func normalTextAndToolCallsKeepExactScoresOnTheRealWire(calls: Bool) async throws {
    try await withServer(calls: calls) { responder, port in
      let plain = try await http(port, "POST", path: "/v1/chat/completions", token: Self.token,
        body: Self.body(), contentType: "application/json")
      #expect(plain.status == 200)
      let plainChoice = try #require(try Self.choices(plain.body).first)
      let scores = try #require(plainChoice["logprobs"] as? [String: Any])
      let content = try #require(scores["content"] as? [[String: Any]])
      #expect(content.count == 2)
      #expect(content.compactMap { $0["logprob"] as? Double } == [-0.25, -0.75])
      #expect(try Self.canonical(scores) == Self.canonical(LocalTokenLogprob.wire(ToolLogprobResponder.scores(calls: calls))))

      let streamed = try await http(port, "POST", path: "/v1/chat/completions", token: Self.token,
        body: Self.body(stream: true), contentType: "application/json")
      #expect(streamed.status == 200)
      let frames = try Self.events(streamed.body)
      #expect(frames.allSatisfy { $0["error"] == nil })
      let choices = frames.flatMap { $0["choices"] as? [[String: Any]] ?? [] }
      let streamedScores = choices.flatMap { ($0["logprobs"] as? [String: Any])?["content"] as? [[String: Any]] ?? [] }
      #expect(try Self.canonical(streamedScores) == Self.canonical(content))
      let deltas = choices.compactMap { $0["delta"] as? [String: Any] }
      let text = deltas.compactMap { $0["content"] as? String }.joined()
      #expect(text == (calls ? "" : "Oak trees"))
      let proposed = deltas.flatMap { $0["tool_calls"] as? [[String: Any]] ?? [] }
      let plainMessage = try #require(plainChoice["message"] as? [String: Any])
      let plainCalls = plainMessage["tool_calls"] as? [[String: Any]] ?? []
      #expect(proposed.count == (calls ? 1 : 0) && plainCalls.count == proposed.count)
      if calls {
        let function = try #require(proposed.first?["function"] as? [String: Any])
        #expect(function["name"] as? String == "echo" && function["arguments"] as? String == #"{"a":1}"#)
        #expect(choices.contains { ($0["delta"] as? [String: Any])?.isEmpty == true && $0["logprobs"] != nil })
      }
      #expect(choices.last?["finish_reason"] as? String == (calls ? "tool_calls" : "stop"))
      #expect(String(decoding: streamed.body, as: UTF8.self).contains("data: [DONE]"))
      let requests = await responder.recordedRequests()
      #expect(requests.count == 2)
      #expect(requests.allSatisfy { $0.tools.map(\.name) == ["echo", "other"] && $0.toolChoice == .auto
        && $0.logprobs == 1 && $0.maxTokens == 128 && !$0.parallelTools })
    }
  }

  @Test(arguments: [false, true]) func mismatchedScoresNeverExposeACompletedToolTurn(calls: Bool) async throws {
    try await withServer(calls: calls, mismatch: true) { _, port in
      let reply = try await http(port, "POST", path: "/v1/chat/completions", token: Self.token,
        body: Self.body(stream: true), contentType: "application/json")
      #expect(reply.status == 200)
      let frames = try Self.events(reply.body)
      #expect(frames.contains { ($0["error"] as? [String: Any])?["message"] as? String
        == "The streamed content does not match its completion receipt." })
      let choices = frames.flatMap { $0["choices"] as? [[String: Any]] ?? [] }
      #expect(!choices.contains { ($0["delta"] as? [String: Any])?["tool_calls"] != nil })
      #expect(!choices.contains { $0["finish_reason"] as? String != nil })
      #expect(!String(decoding: reply.body, as: UTF8.self).contains("data: [DONE]"))
    }
  }

  @Test func requestingScoresDoesNotRelaxToolChoiceValidation() async throws {
    for (choice, calls) in [("none", true), ("required", false)] {
      try await withServer(calls: calls) { _, port in
        let reply = try await http(port, "POST", path: "/v1/chat/completions", token: Self.token,
          body: Self.body(choice: choice), contentType: "application/json")
        #expect(reply.status == 502)
        #expect(try Self.object(reply.body)["choices"] == nil)
      }
    }
  }
}
