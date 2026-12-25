// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import Testing
@testable import OrvletEngine

/// Real-weight acceptance of automatic overflow compaction (specs/orvlet-engine.md, row 2017).
/// Set `ORVLET_ENGINE_TEST_LIBRARY_FOLDER` to a folder holding Qwen3-0.6B-4bit.
@Suite(.serialized) struct EngineAPIContextCompactionModelRow2017Tests {
  init() { MetalLibraryAnchor.register }

  static let token = String(repeating: "7", count: 64)

  @Test func anOverlongConversationIsCompactedAndAnswersAt512Tokens() async throws {
    guard let folder = ProcessInfo.processInfo.environment["ORVLET_ENGINE_TEST_LIBRARY_FOLDER"] else {
      print("skipped: set ORVLET_ENGINE_TEST_LIBRARY_FOLDER with Qwen3-0.6B-4bit"); return
    }
    var options = EngineOptions()
    options.home = "/nonexistent"
    options.libraryFolders = [.init(id: "compaction-fixture", path: folder)]
    let host = EngineModelHost(governor: EngineGovernor(observeSystem: false), options: options)
    let id = try #require(await host.models().first { $0.kind == "chat" && $0.libraryFolderId == "compaction-fixture" }?.id)
    let server = LocalModelServer(responder: host, port: 0, accessToken: Self.token,
      compaction: .init(enabled: true, keepRecentTurns: 1))
    try server.start()
    defer { try? server.stop() }
    _ = try await host.load(id, profile: NativeLoadProfile(context: .tokens(512)))
    let port = UInt16(try #require(server.endpoint?.port))
    var messages: [[String: Any]] = [["role": "system", "content": "You are a coding agent. Never edit main."]]
    for turn in 0..<8 {
      messages.append(["role": "user", "content": "Turn \(turn): keep schema_validation_\(turn) in /src/turn_\(turn).swift. "
        + String(repeating: "The red fox runs across the wide green field. ", count: 12)])
      messages.append(["role": "assistant", "content": "Turn \(turn) changed /src/turn_\(turn).swift."])
    }
    messages.append(["role": "user", "content": "What is the last file you changed?"])
    let reply = try await http(port, "POST", path: "/v1/chat/completions", token: Self.token,
      body: try JSONSerialization.data(withJSONObject: ["model": id, "messages": messages, "max_tokens": 12,
        "temperature": 0]), contentType: "application/json")
    let text = String(decoding: reply.body, as: UTF8.self)
    print("compacted chat: \(reply.status) \(text.prefix(600))")
    let json = try #require(try JSONSerialization.jsonObject(with: reply.body) as? [String: Any], Comment(rawValue: text))
    #expect(reply.status == 200, Comment(rawValue: text))
    let report = try #require(json["orvlet_compaction"] as? [String: Any], Comment(rawValue: text))
    #expect(report["compactions"] as? Int == 1)
    #expect((report["folded_turns"] as? Int ?? 0) >= 1)
    #expect(report["context_window"] as? Int == 512)
    #expect((report["context_used"] as? Int ?? 999) < 512)
    #expect((report["note"] as? String ?? "").contains("[orvlet memory]"))

    let short = try await http(port, "POST", path: "/v1/chat/completions", token: Self.token,
      body: try JSONSerialization.data(withJSONObject: ["model": id, "messages": [["role": "user", "content": "Say hi."]],
        "max_tokens": 8, "temperature": 0]), contentType: "application/json")
    #expect(short.status == 200, Comment(rawValue: String(decoding: short.body, as: UTF8.self)))
    await host.shutdown()
  }
}
