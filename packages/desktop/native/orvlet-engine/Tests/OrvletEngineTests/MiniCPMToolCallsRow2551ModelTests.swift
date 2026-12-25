// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import Testing
@testable import OrvletEngine

/// Real-weight proof for row 2551 (specs/orvlet-engine-minicpm5-tool-calls.md): a real MiniCPM5 GGUF asked to call a
/// tool, non-streaming and streaming. Names its GGUF folder in `ORVLET_ROW2551_FOLDER` and prints a skip without it.
@Suite(.serialized) struct MiniCPMToolCallsRow2551ModelTests {
  init() { MetalLibraryAnchor.register }
  static let token = String(repeating: "5", count: 64)

  private func withModel(_ body: (UInt16, String) async throws -> Void) async throws {
    guard let folder = ProcessInfo.processInfo.environment["ORVLET_ROW2551_FOLDER"] else {
      print("skipped: set ORVLET_ROW2551_FOLDER to a folder holding a MiniCPM5 GGUF")
      return
    }
    var options = EngineOptions()
    options.home = "/nonexistent"
    options.libraryFolders = [.init(id: "minicpm5-fixture", path: folder)]
    let host = EngineModelHost(governor: EngineGovernor(observeSystem: false), options: options)
    let models = await host.models().filter { $0.kind == "chat" && $0.libraryFolderId == "minicpm5-fixture" }
    guard let id = models.first?.id else { Issue.record("the fixture model was not admitted: \(folder)"); return }
    let server = LocalModelServer(responder: host, port: 0, accessToken: Self.token)
    try server.start()
    defer { try? server.stop() }
    do {
      _ = try await host.load(id)
      try await body(UInt16(try #require(server.endpoint?.port)), id)
    } catch { await host.shutdown(); throw error }
    await host.shutdown()
  }

  private func request(_ id: String, stream: Bool) -> [String: Any] {
    ["model": id, "max_tokens": 200, "temperature": 0, "stream": stream,
     "messages": [["role": "user", "content": "What is the weather in Paris? Use the tool."]],
     "tools": [["type": "function", "function": ["name": "get_weather", "description": "Get the current weather for a city.",
       "parameters": ["type": "object", "properties": ["city": ["type": "string"]], "required": ["city"]]]]]]
  }

  @Test func nonStreamingTurnReturnsAStructuredCall() async throws {
    try await withModel { port, id in
      let reply = try await http(port, "POST", path: "/v1/chat/completions", token: Self.token,
        body: try JSONSerialization.data(withJSONObject: request(id, stream: false)), contentType: "application/json")
      let text = String(decoding: reply.body, as: UTF8.self)
      print("[row2551 non-streaming] \(text)")
      #expect(reply.status == 200, "\(text)")
      let json = try #require(try JSONSerialization.jsonObject(with: reply.body) as? [String: Any])
      let choice = try #require((json["choices"] as? [[String: Any]])?.first)
      #expect(choice["finish_reason"] as? String == "tool_calls", "\(text)")
      let message = try #require(choice["message"] as? [String: Any])
      let call = try #require((message["tool_calls"] as? [[String: Any]])?.first)
      let function = try #require(call["function"] as? [String: Any])
      #expect(function["name"] as? String == "get_weather")
      let arguments = try #require(try JSONSerialization.jsonObject(with: Data((function["arguments"] as? String ?? "").utf8)) as? [String: Any])
      #expect((arguments["city"] as? String)?.lowercased().contains("paris") == true, "\(arguments)")
      #expect(!((message["content"] as? String) ?? "").contains("<function"), "the call spelling never reaches the content")
    }
  }

  @Test func streamingTurnEmitsToolCallEventsAndNoCallMarkup() async throws {
    try await withModel { port, id in
      let reply = try await http(port, "POST", path: "/v1/chat/completions", token: Self.token,
        body: try JSONSerialization.data(withJSONObject: request(id, stream: true)), contentType: "application/json")
      let text = String(decoding: reply.body, as: UTF8.self)
      print("[row2551 streaming] \(text)")
      #expect(reply.status == 200, "\(text)")
      var content = "", sawCall = false, finish: String?
      for line in text.split(separator: "\n") where line.hasPrefix("data: ") && !line.contains("[DONE]") {
        guard let object = try? JSONSerialization.jsonObject(with: Data(line.dropFirst(6).utf8)) as? [String: Any],
          let choice = (object["choices"] as? [[String: Any]])?.first else { continue }
        if let delta = choice["delta"] as? [String: Any] {
          content += (delta["content"] as? String) ?? ""
          if let calls = delta["tool_calls"] as? [[String: Any]], calls.contains(where: { ($0["function"] as? [String: Any])?["name"] as? String == "get_weather" }) { sawCall = true }
        }
        if let reason = choice["finish_reason"] as? String { finish = reason }
      }
      #expect(sawCall, "a structured tool-call delta arrives")
      #expect(finish == "tool_calls")
      #expect(!content.contains("<function") && !content.contains("<param"), "no call markup in streamed content: \(content)")
    }
  }
}
