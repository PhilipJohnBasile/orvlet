// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Darwin
import Foundation
import Testing
@testable import OrvletEngine

/// Real-weight proofs for rows 2213, 2261 and 2258 (specs/orvlet-engine-stream-keepalive-row-2213.md,
/// specs/orvlet-engine-reasoning-fallback-rows-2258-2261.md). Each test names its model folder in an environment
/// variable and prints a skip without it.
@Suite(.serialized) struct StreamingRealModelRows2213_2258_2261Tests {
  init() { MetalLibraryAnchor.register }

  static let token = String(repeating: "4", count: 64)

  /// Serves one real MLX checkpoint on a loopback port and hands the body its port and model id.
  static func withModel(_ variable: String, _ body: (UInt16, String, EngineModelHost) async throws -> Void) async throws {
    guard let folder = ProcessInfo.processInfo.environment[variable] else {
      print("skipped: set \(variable) to a model folder"); return
    }
    var options = EngineOptions()
    options.home = "/nonexistent"
    options.libraryFolders = [.init(id: "stream-fixture", path: folder)]
    let host = EngineModelHost(governor: EngineGovernor(observeSystem: false), options: options)
    let models = await host.models().filter { $0.kind == "chat" && $0.libraryFolderId == "stream-fixture" }
    guard let id = models.first?.id else { Issue.record("the fixture model was not admitted: \(folder)"); return }
    let server = LocalModelServer(responder: host, port: 0, accessToken: token)
    try server.start()
    defer { try? server.stop() }
    do {
      _ = try await host.load(id)
      try await body(UInt16(try #require(server.endpoint?.port)), id, host)
    } catch { await host.shutdown(); throw error }
    await host.shutdown()
  }

  static func post(_ port: UInt16, _ path: String, _ object: [String: Any]) async throws -> (status: Int, json: [String: Any]) {
    let reply = try await http(port, "POST", path: path, token: token,
      body: try JSONSerialization.data(withJSONObject: object), contentType: "application/json")
    return (reply.status, (try? JSONSerialization.jsonObject(with: reply.body) as? [String: Any]) ?? [:])
  }

  static func message(_ json: [String: Any]) -> [String: Any] {
    ((json["choices"] as? [[String: Any]])?.first?["message"] as? [String: Any]) ?? [:]
  }

  // MARK: Row 2213

  /// A prompt of about `repeats` * 13 tokens whose first words differ per `seed`, so no run reuses another's cache.
  static func longPrompt(seed: String, repeats: Int) -> String {
    "Seed \(seed). " + (1...repeats).map { "The quick brown fox number \($0) jumps over the lazy dog." }.joined(separator: " ")
      + " Now reply with the single word: done."
  }

  @Test func aPrefillOverThirtySecondsKeepsEveryDialectAliveWithAShortClientTimeout() async throws {
    let repeats = Int(ProcessInfo.processInfo.environment["ORVLET_ENGINE_TEST_PREFILL_REPEATS"] ?? "") ?? 2200
    try await Self.withModel("ORVLET_ENGINE_TEST_LONG_PREFILL_FOLDER") { port, id, _ in
      let routes: [(name: String, path: String, marker: String, keepalive: String, done: String, body: (String) -> [String: Any])] = [
        ("chat", "/v1/chat/completions", "\"delta\":{}", "\"delta\":{}", "[DONE]",
          { ["model": id, "stream": true, "max_tokens": 4, "temperature": 0, "messages": [["role": "user", "content": $0]]] }),
        ("messages", "/v1/messages", "event: ping", "event: ping", "event: message_stop",
          { ["model": id, "stream": true, "max_tokens": 4, "temperature": 0, "messages": [["role": "user", "content": $0]]] }),
        ("responses", "/v1/responses", "response.in_progress", "\"type\":\"response.in_progress\"", "response.completed",
          { ["model": id, "stream": true, "max_output_tokens": 16, "temperature": 0, "input": $0] }),
      ]
      for route in routes {
        let started = ContinuousClock.now
        // The client's body timeout (20 s) is shorter than the prefill (over 30 s) and longer than the 10 s interval.
        let payload = String(decoding: try JSONSerialization.data(withJSONObject:
          route.body(Self.longPrompt(seed: route.name, repeats: repeats))), as: UTF8.self)
        let path = route.path
        let reply = try await Task.detached {
          try StreamKeepaliveRow2213Tests.exchange(port, path: path, timeout: 20, body: payload, token: Self.token)
        }.value
        let elapsed = started.duration(to: .now).components.seconds
        let keepalives = StreamKeepaliveRow2213Tests.count(route.keepalive, in: reply.text)
        print("ROW2213 \(route.name): elapsed=\(elapsed)s keepalives=\(keepalives) longest-silence=\(String(format: "%.1f", reply.longestGap))s timedOut=\(reply.timedOut) completed=\(reply.text.contains(route.done))")
        #expect(elapsed >= 30, "the prefill must outlast 30 s to prove the row; raise ORVLET_ENGINE_TEST_PREFILL_REPEATS (\(elapsed) s)")
        #expect(!reply.timedOut && reply.text.contains(route.done), "\(route.name): \(reply.text.suffix(300))")
        #expect(keepalives >= 3 && reply.longestGap <= 15, "\(route.name): \(keepalives) keepalives, longest silence \(reply.longestGap) s")
      }
    }
  }

  // MARK: Row 2261

  @Test func aReplyCutInsideItsReasoningCarriesTheReasoningAsContentUnlessOptedOut() async throws {
    try await Self.withModel("ORVLET_ENGINE_TEST_QWEN3_0_6B_FOLDER") { port, id, _ in
      func body(stream: Bool, kwargs: [String: Any] = [:]) -> [String: Any] {
        ["model": id, "temperature": 0, "max_tokens": 24, "stream": stream,
          "chat_template_kwargs": kwargs.merging(["enable_thinking": true]) { a, _ in a },
          "messages": [["role": "user", "content": "Explain in detail why the sky is blue."]]]
      }
      // Default: the reasoning is the content, and still the reasoning_content.
      let plain = try await Self.post(port, "/v1/chat/completions", body(stream: false))
      let message = Self.message(plain.json)
      let reasoning = message["reasoning_content"] as? String ?? ""
      let finish = ((plain.json["choices"] as? [[String: Any]])?.first)?["finish_reason"] as? String
      #expect(plain.status == 200 && finish == "length" && !reasoning.isEmpty, "\(plain.json)")
      #expect(message["content"] as? String == reasoning, "content \(String(describing: message["content"])) vs reasoning \(reasoning)")
      // Streamed: the content deltas rebuild the reasoning.
      let raw = try await Task.detached { [payload = String(decoding: try JSONSerialization.data(withJSONObject: body(stream: true)), as: UTF8.self)] in
        try StreamKeepaliveRow2213Tests.exchange(port, path: "/v1/chat/completions", timeout: 30, body: payload, token: Self.token)
      }.value
      let deltas = ReasoningFallbackRow2261Tests.deltas(raw.text)
      #expect(deltas.finish == "length" && deltas.content == reasoning && deltas.reasoning == reasoning, "\(deltas)")
      // Opt-out: row 2214's reasoning-only reply.
      let optedOut = try await Self.post(port, "/v1/chat/completions", body(stream: false, kwargs: ["force_nonempty_content": false]))
      let optedMessage = Self.message(optedOut.json)
      #expect((optedMessage["content"] as? String ?? "x").isEmpty && optedMessage["reasoning_content"] as? String == reasoning, "\(optedOut.json)")
      print("ROW2261 reasoning=\(reasoning.count) chars; content==reasoning_content (non-stream and stream); opt-out content empty")
    }
  }

  // MARK: Row 2258

  static let weather = LocalToolDefinition(name: "get_weather", description: "Weather for a city",
    parameters: Data(#"{"type":"object","properties":{"city":{"type":"string"}},"required":["city"]}"#.utf8))

  /// A thinking request whose first tokens are forced to `reply` and then the turn end, with the tool-call grammar off so
  /// the opener can be sampled inside the reasoning (the unconstrained comparison switch the tool tests use).
  static func forced(_ reply: String) -> LocalInferenceRequest {
    var request = LocalInferenceRequest(messages: [.init(role: .user, content: "Weather in Paris?")], tools: [weather],
      toolChoice: .auto, parallelTools: false, maxTokens: 200, temperature: 0)
    request.thinking = true
    request.forcedReply = reply
    return request
  }

  @Test func aCallInsideAnUnclosedThinkBlockIsReturnedAsAToolCall() async throws {
    ToolCallConstraint.disabledForComparison.value = true
    defer { ToolCallConstraint.disabledForComparison.value = false }
    try await Self.withModel("ORVLET_ENGINE_TEST_QWEN3_0_6B_FOLDER") { _, id, host in
      let call = ReasoningToolCallRecoveryRow2258Tests.jsonCall
      // The thinking block opens, holds a complete call and the turn ends: the call comes back as a call.
      let completion = try await host.complete(model: id, request: Self.forced("<think>\nLet me look. \(call)"))
      #expect(completion.finishReason == "tool_calls" && completion.text.isEmpty, "\(completion.finishReason) \(completion.text)")
      #expect(completion.toolCalls.map(\.name) == ["get_weather"] && completion.toolCalls.first?.arguments == #"{"city":"Paris"}"#,
        "\(completion.toolCalls)")
      #expect((completion.reasoning ?? "").contains("Let me look."))
      // Streamed, the events and the receipt agree.
      let stream = try await host.stream(model: id, request: Self.forced("<think>\nLet me look. \(call)"))
      var reasoning = "", calls: [LocalToolCall] = [], receipt: LocalChatCompletion?
      for try await event in stream.events {
        switch event {
        case .reasoning(let delta): reasoning += delta
        case .toolCall(let call): calls.append(call)
        case .completion(let value): receipt = value
        default: break
        }
      }
      #expect(receipt?.finishReason == "tool_calls" && receipt?.toolCalls == calls && calls.count == 1 && receipt?.reasoning == reasoning)
      // A tool the request did not declare is not recovered: the row 2217 typed finish stays.
      let undeclared = try await host.complete(model: id, request: Self.forced(
        "<think>\nLet me look. <tool_call>\n{\"name\": \"launch\", \"arguments\": {}}\n</tool_call>"))
      #expect(undeclared.finishReason == "tool_call_in_reasoning" && undeclared.toolCalls.isEmpty, "\(undeclared.finishReason)")
      // An unfinished call is not recovered either.
      let unfinished = try await host.complete(model: id, request: Self.forced(
        "<think>\nLet me look. <tool_call>\n{\"name\": \"get_weather\", \"arguments\": {\"city\": \"Par"))
      #expect(unfinished.toolCalls.isEmpty && unfinished.finishReason != "tool_calls", "\(unfinished.finishReason)")
      print("ROW2258 Qwen3-0.6B json format: unclosed think + call -> finish=\(completion.finishReason) call=\(completion.toolCalls.first?.name ?? "-") "
        + "args=\(completion.toolCalls.first?.arguments ?? "-"); undeclared -> \(undeclared.finishReason); unfinished -> \(unfinished.finishReason)")
    }
  }

  @Test func aQwen35CallInsideAnUnclosedThinkBlockIsReturnedAsAToolCall() async throws {
    ToolCallConstraint.disabledForComparison.value = true
    defer { ToolCallConstraint.disabledForComparison.value = false }
    try await Self.withModel("ORVLET_ENGINE_TEST_QWEN35_FOLDER") { _, id, host in
      // The Qwen 3.5 template opens the thinking block in the prompt, so the reply starts inside it.
      let completion = try await host.complete(model: id, request: Self.forced("Let me look. \(ReasoningToolCallRecoveryRow2258Tests.xmlCall)"))
      #expect(completion.finishReason == "tool_calls" && completion.text.isEmpty, "\(completion.finishReason)")
      #expect(completion.toolCalls.map(\.name) == ["get_weather"] && completion.toolCalls.first?.arguments == #"{"city":"Paris"}"#,
        "\(completion.toolCalls)")
      print("ROW2258 Qwen3.5-0.8B xml format: finish=\(completion.finishReason) call=\(completion.toolCalls.first?.name ?? "-")")
    }
  }
}
