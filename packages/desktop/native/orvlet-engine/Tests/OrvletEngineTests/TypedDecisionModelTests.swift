// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import Testing
@testable import OrvletEngine

/// Typed decisions with real models (specs/orvlet-engine-decisions.md), and one LAN-shared chat
/// through the gateway bound to 127.0.0.1. Runs only when `ORVLET_ENGINE_TEST_MODEL_HOME` names a
/// home whose Hugging Face cache holds `mlx-community/Qwen3-0.6B-4bit` and/or
/// `bartowski/Llama-3.2-1B-Instruct-GGUF`; otherwise each test says it skipped.
@Suite(.serialized) struct TypedDecisionModelTests {
  init() { MetalLibraryAnchor.register }

  static let token = String(repeating: "8", count: 64)
  static var home: String? { ProcessInfo.processInfo.environment["ORVLET_ENGINE_TEST_MODEL_HOME"] }

  private func withModel(_ repository: String, _ body: (EngineModelHost, UInt16, String) async throws -> Void) async throws {
    guard let home = Self.home else {
      print("skipped: set ORVLET_ENGINE_TEST_MODEL_HOME to run real-model decision tests")
      return
    }
    var options = EngineOptions()
    options.home = home
    options.promptReuse = true
    let host = EngineModelHost(governor: EngineGovernor(observeSystem: false), options: options)
    let chat = await host.models().filter { $0.kind == "chat" }
    guard let id = chat.first(where: { $0.id == repository || $0.id.hasPrefix(repository + "/") })?.id else {
      print("skipped: \(repository) is not in \(home)")
      return
    }
    let server = LocalModelServer(responder: host, port: 0, accessToken: Self.token, embeddingResponder: host)
    try server.start()
    defer { try? server.stop() }
    _ = try await host.load(id)
    try await body(host, UInt16(try #require(server.endpoint?.port)), id)
    await host.shutdown()
  }

  private func decide(_ port: UInt16, _ object: [String: Any]) async throws -> (status: Int, json: [String: Any], text: String) {
    let reply = try await http(port, "POST", path: "/v1/decisions", token: Self.token,
      body: try JSONSerialization.data(withJSONObject: object), contentType: "application/json")
    let text = String(decoding: reply.body, as: UTF8.self)
    return (reply.status, (try? JSONSerialization.jsonObject(with: reply.body) as? [String: Any]) ?? [:], text)
  }

  /// Every exhaustive decision: a valid choice, probabilities that sum to 1, the choice the most probable.
  private func checkExhaustive(_ reply: (status: Int, json: [String: Any], text: String), values: [String]) throws -> [String: Double] {
    #expect(reply.status == 200, "\(reply.text)")
    let options = try #require(reply.json["options"] as? [[String: Any]], "\(reply.text)")
    let pairs = try options.map { option -> (String, Double) in
      let value = try TypedDecisionRequest.canonicalText(try #require(option["value"]))
      return (value, try #require(option["probability"] as? Double))
    }
    #expect(Set(pairs.map(\.0)) == Set(values))
    #expect(abs(pairs.map(\.1).reduce(0, +) - 1) < 1e-6)
    let choice = try TypedDecisionRequest.canonicalText(try #require(reply.json["choice"]))
    #expect(values.contains(choice))
    #expect(choice == pairs.first?.0)
    #expect(abs((reply.json["confidence"] as? Double ?? -1) - (pairs.first?.1 ?? -2)) < 1e-9)
    return Dictionary(uniqueKeysWithValues: pairs)
  }

  private func decisions(_ port: UInt16, backend: String) async throws {
    let started = ContinuousClock.now
    let sentiment = try await decide(port, ["question": "What is the sentiment of this review?",
      "context": "Review: I absolutely love this phone. The battery lasts for days and the screen is gorgeous.",
      "options": ["type": "enum", "values": ["positive", "negative", "neutral"]]])
    let sentimentProbabilities = try checkExhaustive(sentiment, values: [#""positive""#, #""negative""#, #""neutral""#])
    let capital = try await decide(port, ["question": "Is Paris the capital of France?", "options": ["type": "boolean"]])
    let capitalProbabilities = try checkExhaustive(capital, values: ["true", "false"])
    let sum = try await decide(port, ["question": "What is 2 + 3?", "options": ["type": "integer", "minimum": 1, "maximum": 9]])
    let sumProbabilities = try checkExhaustive(sum, values: (1...9).map(String.init))
    let score = try await decide(port, ["question": "Rate how certain it is that the sun rises in the east, from 0 to 1.",
      "options": ["type": "number", "minimum": 0, "maximum": 1, "step": 0.25]])
    _ = try checkExhaustive(score, values: ["0", "0.25", "0.5", "0.75", "1"])
    let schema: [String: Any] = ["type": "object", "properties": ["city": ["type": "string", "minLength": 1, "maxLength": 32]],
      "required": ["city"], "additionalProperties": false]
    let sampled = try await decide(port, ["question": "Which city is the capital of Japan?", "options": ["type": "schema", "schema": schema]])
    #expect(sampled.status == 200, "\(sampled.text)")
    #expect(sampled.json["method"] as? String == "sampled")
    let city = (sampled.json["choice"] as? [String: Any])?["city"] as? String
    #expect(city.map { (1...32).contains($0.unicodeScalars.count) } == true)
    let confidence = try #require(sampled.json["confidence"] as? Double)
    #expect(confidence > 0 && confidence <= 1)
    let elapsed = started.duration(to: .now)
    print("[\(backend)] sentiment \(sentiment.json["choice"] ?? "?") \(sentimentProbabilities); capital \(capital.json["choice"] ?? "?") "
      + "\(capitalProbabilities); 2+3 \(sum.json["choice"] ?? "?") p=\(sumProbabilities[String(describing: sum.json["choice"] ?? "")] ?? 0); "
      + "score \(score.json["choice"] ?? "?") p=\(score.json["confidence"] ?? "?"); sampled \(city ?? "?") p=\(confidence); "
      + "usage \(sum.json["usage"] ?? "?"); \(elapsed)")
    // Questions both small test models answer correctly in free generation too. (Llama-3.2-1B Q4
    // also answers "Is Paris the capital of France?" with false unconstrained, so that decision is
    // printed, not asserted: a decision reports the model's belief, right or wrong.)
    #expect(sentiment.json["choice"] as? String == "positive")
    #expect((sum.json["choice"] as? NSNumber)?.intValue == 5)
  }

  @Test func mlxDecisions() async throws {
    try await withModel("mlx-community/Qwen3-0.6B-4bit") { _, port, _ in try await decisions(port, backend: "MLX") }
  }

  @Test func ggufDecisions() async throws {
    try await withModel("bartowski/Llama-3.2-1B-Instruct-GGUF") { _, port, _ in try await decisions(port, backend: "GGUF") }
  }

  /// A device on the "network" (the gateway on 127.0.0.1) chats with the loaded model, cannot load
  /// another, and is refused decisions.
  @Test func lanSharedChatWithARealModel() async throws {
    try await withModel("mlx-community/Qwen3-0.6B-4bit") { host, port, id in
      let key = "orvlet-lan-" + String(repeating: "c", count: 64)
      let log = EngineLog(directory: nil)
      let advertiser = RecordingAdvertiser()
      let gateway = LANGateway(configuration: .init(address: "127.0.0.1", preferredPort: 47_960, key: key),
        upstreamPort: port, upstreamToken: Self.token, responder: host, embeddingResponder: host, log: log,
        advertiser: advertiser, allowLoopbackForTesting: true)
      let lanPort = try gateway.start()
      defer { gateway.stop(reason: "test finished") }
      let body = try JSONSerialization.data(withJSONObject: ["model": id, "max_tokens": 16, "temperature": 0, "stream": true,
        "messages": [["role": "user", "content": "Say hello in one word."]]])
      let reply = try await http(lanPort, "POST", path: "/v1/chat/completions", token: key, body: body, contentType: "application/json")
      let text = String(decoding: reply.body, as: UTF8.self)
      #expect(reply.status == 200, "\(text)")
      #expect(text.contains("chat.completion.chunk"))
      #expect(text.contains("[DONE]"))
      let decision = try await http(lanPort, "POST", path: "/v1/decisions", token: key,
        body: Data(#"{"question":"Q","options":{"type":"boolean"}}"#.utf8), contentType: "application/json")
      #expect(decision.status == 403)
      #expect(log.recent().contains { $0.event == "lan.request" && $0.fields["client"] == .string("127.0.0.1") && $0.fields["status"] == .int(200) })
      #expect(advertiser.active.map(\.type) == ["_orvlet._tcp"])
    }
  }
}
