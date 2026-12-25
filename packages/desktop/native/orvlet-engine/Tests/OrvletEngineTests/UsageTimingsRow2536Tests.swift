// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import Testing
@testable import OrvletEngine

/// Row 2536: `/v1/responses` and `/v1/messages` replies report prompt/decode counts, latency, rates, cached and
/// draft counts, and Messages also thinking tokens. Real weights: set `ORVLET_ENGINE_TEST_LIBRARY_FOLDER` to a
/// folder holding Qwen3-0.6B-4bit (thinking model).
@Suite(.serialized) struct UsageTimingsRow2536Tests {
  init() { MetalLibraryAnchor.register }

  static let token = String(repeating: "c", count: 64)

  private func post(_ port: UInt16, _ path: String, _ body: [String: Any]) async throws -> (status: Int, text: String, json: [String: Any]) {
    let reply = try await http(port, "POST", path: path, token: Self.token,
      body: try JSONSerialization.data(withJSONObject: body), contentType: "application/json")
    let json = (try? JSONSerialization.jsonObject(with: reply.body) as? [String: Any]) ?? [:]
    return (reply.status, String(decoding: reply.body, as: UTF8.self), json)
  }

  private func checkTimings(_ timings: [String: Any], _ text: String) throws {
    for key in ["prompt_n", "cache_n", "predicted_n", "draft_n", "draft_n_accepted", "latency_ms", "prompt_ms", "predicted_ms",
      "predicted_per_token_ms", "predicted_per_second"] {
      #expect(timings[key] != nil, Comment(rawValue: "missing \(key): \(text.prefix(900))"))
    }
    // Rates per prompt token exist only when some prompt was processed (a fully cached prompt has none).
    if (timings["prompt_n"] as? Int ?? 0) > 0 { #expect(timings["prompt_per_second"] != nil, Comment(rawValue: text)) }
    #expect((timings["prompt_n"] as? Int ?? 0) + (timings["cache_n"] as? Int ?? 0) > 0)
    #expect((timings["predicted_n"] as? Int ?? 0) > 0)
    #expect((timings["predicted_per_second"] as? Double ?? 0) > 0)
    #expect((timings["latency_ms"] as? Double ?? 0) > 0)
  }

  @Test func responsesAndMessagesReportUsageAndTimings() async throws {
    guard let folder = ProcessInfo.processInfo.environment["ORVLET_ENGINE_TEST_LIBRARY_FOLDER"] else {
      print("skipped: set ORVLET_ENGINE_TEST_LIBRARY_FOLDER with Qwen3-0.6B-4bit"); return
    }
    var options = EngineOptions()
    options.home = "/nonexistent"
    options.promptReuse = true
    options.libraryFolders = [.init(id: "usage-fixture", path: folder)]
    let host = EngineModelHost(governor: EngineGovernor(observeSystem: false), options: options)
    let id = try #require(await host.models().first { $0.kind == "chat" && $0.libraryFolderId == "usage-fixture" }?.id)
    let server = LocalModelServer(responder: host, port: 0, accessToken: Self.token,
      monitor: EngineMonitor(log: EngineLog(directory: nil)))
    try server.start()
    defer { try? server.stop() }
    _ = try await host.load(id, profile: NativeLoadProfile(context: .tokens(4096)))
    let port = UInt16(try #require(server.endpoint?.port))

    // Messages, thinking on.
    let messages = try await post(port, "/v1/messages", ["model": id, "max_tokens": 600, "temperature": 1,
      "messages": [["role": "user", "content": "What is 17 + 25? Think it through."]],
      "thinking": ["type": "enabled", "budget_tokens": 512]])
    print("messages:", messages.text.prefix(1500))
    #expect(messages.status == 200, Comment(rawValue: messages.text))
    let usage = try #require(messages.json["usage"] as? [String: Any])
    #expect((usage["input_tokens"] as? Int ?? 0) > 0 && (usage["output_tokens"] as? Int ?? 0) > 0)
    #expect(usage["cache_read_input_tokens"] != nil)
    let thinking = try #require(usage["thinking_tokens"] as? Int, Comment(rawValue: messages.text))
    #expect(thinking > 0 && thinking <= (usage["output_tokens"] as? Int ?? 0))
    let timings = try #require(messages.json["orvlet_timings"] as? [String: Any])
    try checkTimings(timings, messages.text)
    #expect(timings["thinking_n"] as? Int == thinking)

    // Messages, thinking off: zero thinking tokens.
    let plain = try await post(port, "/v1/messages", ["model": id, "max_tokens": 40, "temperature": 0,
      "messages": [["role": "user", "content": "Say hello in three words."]]])
    #expect((plain.json["usage"] as? [String: Any])?["thinking_tokens"] as? Int == 0, Comment(rawValue: plain.text))

    // Responses (second request shares the cache partition).
    let responses = try await post(port, "/v1/responses", ["model": id, "max_output_tokens": 600,
      "input": "What is 17 + 25? Think it through.", "reasoning": ["effort": "medium"]])
    print("responses:", responses.text.prefix(1500))
    #expect(responses.status == 200, Comment(rawValue: responses.text))
    let ru = try #require(responses.json["usage"] as? [String: Any])
    #expect((ru["input_tokens"] as? Int ?? 0) > 0 && (ru["output_tokens"] as? Int ?? 0) > 0)
    #expect((ru["input_tokens_details"] as? [String: Any])?["cached_tokens"] != nil)
    let rt = try #require(responses.json["orvlet_timings"] as? [String: Any])
    try checkTimings(rt, responses.text)

    // Streamed Messages: message_delta carries the same fields.
    let stream = try await http(port, "POST", path: "/v1/messages", token: Self.token,
      body: try JSONSerialization.data(withJSONObject: ["model": id, "max_tokens": 600, "stream": true, "temperature": 1,
        "messages": [["role": "user", "content": "What is 17 + 25? Think it through."]],
        "thinking": ["type": "enabled", "budget_tokens": 512]] as [String: Any]), contentType: "application/json")
    let sse = String(decoding: stream.body, as: UTF8.self)
    let line = try #require(sse.split(separator: "\n").first { $0.hasPrefix("data:") && $0.contains("\"message_delta\"") }, Comment(rawValue: String(sse.suffix(900))))
    let delta = try #require(try JSONSerialization.jsonObject(with: Data(line.dropFirst(5).utf8)) as? [String: Any])
    try checkTimings(try #require(delta["orvlet_timings"] as? [String: Any]), String(line))
    #expect(((delta["usage"] as? [String: Any])?["thinking_tokens"] as? Int ?? 0) > 0)
    await host.shutdown()
  }
}
