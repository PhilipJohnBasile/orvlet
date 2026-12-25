// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import Testing
@testable import OrvletEngine

/// Stop-string behavior through the local API with cached MLX and GGUF models
/// (specs/orvlet-engine-runtime-parity.md). No fixture is downloaded.
@Suite(.serialized) struct StopSequencesModelTests {
  init() { MetalLibraryAnchor.register }

  static let token = String(repeating: "6", count: 64)
  static let marker = "ORVLET_STOP_MARKER"
  static let models = ["mlx-community/Qwen3-0.6B-4bit", "bartowski/Llama-3.2-1B-Instruct-GGUF"]
  static var home: String? { ProcessInfo.processInfo.environment["ORVLET_ENGINE_TEST_MODEL_HOME"] }

  private func host() -> EngineModelHost? {
    guard let home = Self.home else { return nil }
    var options = EngineOptions()
    options.home = home
    return EngineModelHost(governor: EngineGovernor(observeSystem: false), options: options)
  }

  private func modelID(_ host: EngineModelHost, repository: String) async -> String? {
    await host.models().filter { $0.kind == "chat" }
      .first { $0.id == repository || $0.id.hasPrefix(repository + "/") }?.id
  }

  private func serve(_ host: EngineModelHost, _ body: (UInt16) async throws -> Void) async throws {
    let server = LocalModelServer(responder: host, port: 0, accessToken: Self.token, embeddingResponder: host)
    try server.start()
    defer { try? server.stop() }
    try await body(UInt16(try #require(server.endpoint?.port)))
  }

  private func post(_ port: UInt16, _ object: [String: Any]) async throws -> (status: Int, json: [String: Any], text: String) {
    let body = try JSONSerialization.data(withJSONObject: object)
    let reply = try await http(port, "POST", path: "/v1/messages", token: Self.token,
      body: body, contentType: "application/json")
    let text = String(decoding: reply.body, as: UTF8.self)
    return (reply.status, (try? JSONSerialization.jsonObject(with: reply.body) as? [String: Any]) ?? [:], text)
  }

  private func eventObjects(_ text: String) -> [[String: Any]] {
    text.split(separator: "\n").compactMap { line in
      guard line.hasPrefix("data: ") else { return nil }
      return try? JSONSerialization.jsonObject(with: Data(line.dropFirst(6).utf8)) as? [String: Any]
    }
  }

  private func messageText(_ response: [String: Any]) -> String {
    (response["content"] as? [[String: Any]] ?? [])
      .compactMap { $0["type"] as? String == "text" ? $0["text"] as? String : nil }
      .joined()
  }

  private func containsStopPrefix(_ text: String) -> Bool {
    text.contains(Self.marker) || (1..<Self.marker.count).contains { length in
      text.contains(String(Self.marker.prefix(length)))
    }
  }

  @Test func ordinaryAndStreamedMessagesStopBeforeTheMarkerOnMLXAndGGUF() async throws {
    guard let host = host() else {
      print("skipped: set ORVLET_ENGINE_TEST_MODEL_HOME to a home with cached test models")
      return
    }
    try await serve(host) { port in
      for repository in Self.models {
        guard let model = await modelID(host, repository: repository) else {
          print("skipped: \(repository) is not in the test home")
          continue
        }

        let request: [String: Any] = [
          "model": model,
          "max_tokens": 96,
          "temperature": 0,
          "thinking": ["type": "disabled"],
          "stop_sequences": [Self.marker],
          "messages": [["role": "user", "content":
            "Reply with exactly: prefix \(Self.marker) suffix. Do not omit or alter the marker."]],
        ]

        let ordinary = try await post(port, request)
        #expect(ordinary.status == 200, "\(model): \(ordinary.text)")
        #expect(ordinary.json["stop_reason"] as? String == "stop_sequence", "\(model): \(ordinary.text)")
        #expect(ordinary.json["stop_sequence"] as? String == Self.marker)
        let ordinaryText = messageText(ordinary.json)
        #expect(!containsStopPrefix(ordinaryText), "\(model): ordinary answer leaked the marker")
        #expect(!ordinaryText.contains("suffix"), "\(model): ordinary answer continued past the marker")

        var streamedRequest = request
        streamedRequest["stream"] = true
        let streamed = try await post(port, streamedRequest)
        #expect(streamed.status == 200, "\(model): \(streamed.text)")
        let events = eventObjects(streamed.text)
        var streamedText = ""
        for event in events where event["type"] as? String == "content_block_delta" {
          guard let delta = event["delta"] as? [String: Any],
            delta["type"] as? String == "text_delta", let piece = delta["text"] as? String else { continue }
          streamedText += piece
          #expect(!containsStopPrefix(streamedText), "\(model): streamed answer leaked a stop-marker prefix")
        }
        let final = events.first { $0["type"] as? String == "message_delta" }
        let finalDelta = final?["delta"] as? [String: Any]
        #expect(finalDelta?["stop_reason"] as? String == "stop_sequence", "\(model): \(streamed.text)")
        #expect(finalDelta?["stop_sequence"] as? String == Self.marker)
        #expect(events.contains { $0["type"] as? String == "message_stop" })
        #expect(!streamedText.contains("suffix"), "\(model): streamed answer continued past the marker")
        #expect(streamedText == ordinaryText, "\(model): streaming and ordinary answers differ")
        print("[\(model)] ordinary and streamed stop-sequence responses passed")
      }
    }
    await host.shutdown()
  }
}
