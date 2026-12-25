// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import Testing
@testable import OrvletEngine

/// Real-weight acceptance of Anthropic thinking on `/v1/messages` (row 2204). Set
/// `ORVLET_ENGINE_TEST_LIBRARY_FOLDER` to a folder holding Qwen3-0.6B-4bit.
@Suite(.serialized) struct AnthropicThinkingModelRow2204Tests {
  init() { MetalLibraryAnchor.register }

  static let token = String(repeating: "b", count: 64)

  @Test func aThinkingModelReturnsSignedBlocksAndAcceptsThemBack() async throws {
    guard let folder = ProcessInfo.processInfo.environment["ORVLET_ENGINE_TEST_LIBRARY_FOLDER"] else {
      print("skipped: set ORVLET_ENGINE_TEST_LIBRARY_FOLDER with Qwen3-0.6B-4bit"); return
    }
    var options = EngineOptions()
    options.home = "/nonexistent"
    options.libraryFolders = [.init(id: "thinking-fixture", path: folder)]
    let host = EngineModelHost(governor: EngineGovernor(observeSystem: false), options: options)
    let id = try #require(await host.models().first { $0.kind == "chat" && $0.libraryFolderId == "thinking-fixture" }?.id)
    let server = LocalModelServer(responder: host, port: 0, accessToken: Self.token)
    try server.start()
    defer { try? server.stop() }
    _ = try await host.load(id, profile: NativeLoadProfile(context: .tokens(4096)))
    let port = UInt16(try #require(server.endpoint?.port))
    let body: [String: Any] = ["model": id, "max_tokens": 1200,
      "messages": [["role": "user", "content": "What is 17 + 25? Think it through."]],
      "thinking": ["type": "enabled", "budget_tokens": 1024], "temperature": 1]
    let first = try await http(port, "POST", path: "/v1/messages", token: Self.token,
      body: try JSONSerialization.data(withJSONObject: body), contentType: "application/json")
    let text = String(decoding: first.body, as: UTF8.self)
    print("thinking reply:", first.status, text.prefix(700))
    #expect(first.status == 200, Comment(rawValue: text))
    let json = try #require(try JSONSerialization.jsonObject(with: first.body) as? [String: Any], Comment(rawValue: text))
    let blocks = try #require(json["content"] as? [[String: Any]], Comment(rawValue: text))
    let thinking = try #require(blocks.first { $0["type"] as? String == "thinking" }, Comment(rawValue: text))
    let reasoning = try #require(thinking["thinking"] as? String)
    let signature = try #require(thinking["signature"] as? String)
    #expect(!reasoning.isEmpty && !signature.isEmpty)
    #expect(EngineThinkingSignature.verify(signature, for: reasoning))

    let followUp: [String: Any] = ["model": id, "max_tokens": 120,
      "messages": [["role": "user", "content": "What is 17 + 25? Think it through."],
        ["role": "assistant", "content": blocks],
        ["role": "user", "content": "Now just the number."]],
      "thinking": ["type": "enabled", "budget_tokens": 64], "temperature": 1]
    let second = try await http(port, "POST", path: "/v1/messages", token: Self.token,
      body: try JSONSerialization.data(withJSONObject: followUp), contentType: "application/json")
    let secondText = String(decoding: second.body, as: UTF8.self)
    print("thinking follow-up:", second.status, secondText.prefix(500))
    #expect(second.status == 200, Comment(rawValue: secondText))
    await host.shutdown()
  }
}
