// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import MLXLLM
import MLXLMCommon
import Testing
@testable import OrvletEngine

/// Row 2145: a real dense Nemotron-H Mamba-2 hybrid (Nano 4B BF16, Nano 9B v2) loads, chats, streams,
/// answers OpenAI and Anthropic tool calls, and prompt-lookup drafting equals plain decoding.
/// Each test names the folder in `ORVLET_ROW2145_FOLDER` and skips without it.
@Suite(.serialized) struct NemotronNanoRow2145Tests {
  init() { MetalLibraryAnchor.register }

  static let token = String(repeating: "7", count: 64)
  static let folder = ProcessInfo.processInfo.environment["ORVLET_ROW2145_FOLDER"]

  // MARK: Engine host (HTTP)

  private static func withHost(promptLookupTokens: Int? = nil, prefillChunk: Int? = nil,
    _ body: (UInt16, String, EngineModelHost) async throws -> Void) async throws {
    guard let folder else { print("skipped: set ORVLET_ROW2145_FOLDER to the Nemotron Nano MLX folder"); return }
    var options = EngineOptions()
    options.home = "/nonexistent"
    options.libraryFolders = [.init(id: "nano-fixture", path: folder)]
    options.promptReuse = true
    let host = EngineModelHost(governor: EngineGovernor(observeSystem: false), options: options)
    let models = await host.models().filter { $0.kind == "chat" && $0.libraryFolderId == "nano-fixture" }
    guard let id = models.first?.id else { Issue.record("the Nemotron Nano fixture was not admitted: \(folder)"); return }
    let server = LocalModelServer(responder: host, port: 0, accessToken: token)
    try server.start()
    defer { try? server.stop() }
    do {
      var profile = NativeLoadProfile()
      profile.promptLookupTokens = promptLookupTokens
      profile.prefillChunk = prefillChunk
      let status = try await host.load(id, profile: profile)
      print("ROW2145 load: \(status)")
      try await body(UInt16(try #require(server.endpoint?.port)), id, host)
    } catch {
      await host.shutdown()
      throw error
    }
    await host.shutdown()
  }

  private static func post(_ port: UInt16, _ path: String, _ object: [String: Any]) async throws
    -> (status: Int, json: [String: Any]) {
    let reply = try await http(port, "POST", path: path, token: token,
      body: try JSONSerialization.data(withJSONObject: object), contentType: "application/json")
    return (reply.status, (try? JSONSerialization.jsonObject(with: reply.body) as? [String: Any]) ?? [:])
  }

  private static func message(_ json: [String: Any]) -> [String: Any] {
    ((json["choices"] as? [[String: Any]])?.first?["message"] as? [String: Any]) ?? [:]
  }

  private static func usage(_ json: [String: Any]) -> [String: Any] {
    (json["usage"] as? [String: Any]) ?? [:]
  }

  private static func tools() -> [[String: Any]] {
    [[
      "type": "function",
      "function": [
        "name": "get_weather",
        "description": "Return the current weather for a city.",
        "parameters": [
          "type": "object",
          "properties": ["city": ["type": "string", "description": "City name"]],
          "required": ["city"],
        ],
      ],
    ]]
  }

  @Test func theRealCheckpointLoadsChatsAndStreams() async throws {
    try await Self.withHost { port, id, _ in
      let plain = try await Self.post(port, "/v1/chat/completions", [
        "model": id, "temperature": 0, "max_tokens": 32,
        "messages": [["role": "user", "content": "Name one ocean and describe it in one sentence."]],
      ])
      let content = Self.message(plain.json)["content"] as? String ?? ""
      let completion = Self.usage(plain.json)["completion_tokens"] as? Int ?? 0
      print("ROW2145 chat: status=\(plain.status) completion=\(completion) text=\(content.prefix(160))")
      #expect(plain.status == 200 && completion > 0, "\(plain.json)")
      let streamed = try await http(port, "POST", path: "/v1/chat/completions", token: Self.token,
        body: try JSONSerialization.data(withJSONObject: [
          "model": id, "temperature": 0, "max_tokens": 32, "stream": true,
          "messages": [["role": "user", "content": "Say hello in five short words."]],
        ]), contentType: "application/json")
      let text = String(decoding: streamed.body, as: UTF8.self)
      let deltas = text.components(separatedBy: "\"delta\":{").count - 1
      print("ROW2145 stream: status=\(streamed.status) deltas=\(deltas) done=\(text.contains("[DONE]"))")
      #expect(streamed.status == 200 && text.contains("[DONE]") && deltas >= 2, "\(text.suffix(400))")
    }
  }

  @Test func theRealCheckpointAnswersOpenAIAndAnthropicToolCalls() async throws {
    try await Self.withHost { port, id, _ in
      let reply = try await Self.post(port, "/v1/chat/completions", [
        "model": id, "temperature": 0, "max_tokens": 700, "tools": Self.tools(), "tool_choice": "auto",
        "messages": [["role": "system", "content": "/no_think"], ["role": "user", "content": "What is the weather in Paris? Use the get_weather tool."]],
      ])
      let calls = Self.message(reply.json)["tool_calls"] as? [[String: Any]] ?? []
      let names = calls.compactMap { ($0["function"] as? [String: Any])?["name"] as? String }
      let args = calls.compactMap { ($0["function"] as? [String: Any])?["arguments"] as? String }
      print("ROW2145 openai meta: finish=\((reply.json["choices"] as? [[String: Any]])?.first?["finish_reason"] ?? "") usage=\(Self.usage(reply.json)) keys=\(Self.message(reply.json).keys.sorted())")
      print("ROW2145 openai tools: status=\(reply.status) names=\(names) args=\(args) raw=\(String((Self.message(reply.json)["content"] as? String ?? "").suffix(700)))")
      #expect(reply.status == 200 && names.contains("get_weather"), "\(reply.json)")
      #expect(args.contains { $0.contains("Paris") })
      let anthropic = try await Self.post(port, "/v1/messages", [
        "model": id, "temperature": 0, "max_tokens": 700,
        "tools": [["name": "get_weather", "description": "Return the current weather for a city.",
          "input_schema": ["type": "object", "properties": ["city": ["type": "string"]], "required": ["city"]]]],
        "system": "/no_think", "messages": [["role": "user", "content": "What is the weather in Paris? Use the get_weather tool."]],
      ])
      let blocks = anthropic.json["content"] as? [[String: Any]] ?? []
      let uses = blocks.filter { $0["type"] as? String == "tool_use" }
      print("ROW2145 anthropic tools: status=\(anthropic.status) stop=\(anthropic.json["stop_reason"] ?? "") uses=\(uses)")
      #expect(anthropic.status == 200 && uses.contains { $0["name"] as? String == "get_weather" }, "\(anthropic.json)")
    }
  }

  @Test func promptLookupDraftingMatchesPlainDecoding() async throws {
    guard Self.folder != nil else {
      print("skipped: set ORVLET_ROW2145_FOLDER to the Nemotron Nano MLX folder")
      return
    }
    var texts: [String] = []
    for lookup in [0, 4] {
      try await Self.withHost(promptLookupTokens: lookup) { port, id, _ in
        let quote = "The quick brown fox jumps over the lazy dog. "
        let reply = try await Self.post(port, "/v1/chat/completions", [
          "model": id, "temperature": 0, "max_tokens": 48,
          "messages": [["role": "user", "content": "Repeat this sentence three times exactly: " + quote]],
        ])
        let text = Self.message(reply.json)["content"] as? String ?? ""
        print("ROW2145 lookup=\(lookup): status=\(reply.status) text=\(text.prefix(160))")
        #expect(reply.status == 200 && !text.isEmpty)
        texts.append(text)
      }
    }
    #expect(texts.count == 2 && texts[0] == texts[1], "prompt lookup must equal plain decoding: \(texts)")
  }
}
