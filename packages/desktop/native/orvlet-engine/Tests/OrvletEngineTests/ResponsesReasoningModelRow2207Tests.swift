// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import Testing
@testable import OrvletEngine

/// Real-weight acceptance of Responses API reasoning items (row 2207). Set
/// `ORVLET_ENGINE_TEST_LIBRARY_FOLDER` to a folder holding Qwen3-0.6B-4bit.
@Suite(.serialized) struct ResponsesReasoningModelRow2207Tests {
  init() { MetalLibraryAnchor.register }

  static let token = String(repeating: "e", count: 64)

  @Test func aReasonedResponsesTurnCarriesItemsAndItsFollowUpReusesThePrompt() async throws {
    guard let folder = ProcessInfo.processInfo.environment["ORVLET_ENGINE_TEST_LIBRARY_FOLDER"] else {
      print("skipped: set ORVLET_ENGINE_TEST_LIBRARY_FOLDER with Qwen3-0.6B-4bit"); return
    }
    var options = EngineOptions()
    options.home = "/nonexistent"
    options.libraryFolders = [.init(id: "responses-thinking", path: folder)]
    let host = EngineModelHost(governor: EngineGovernor(observeSystem: false), options: options)
    let id = try #require(await host.models().first { $0.kind == "chat" && $0.libraryFolderId == "responses-thinking" }?.id)
    let server = LocalModelServer(responder: host, port: 0, accessToken: Self.token)
    try server.start()
    defer { try? server.stop() }
    _ = try await host.load(id, profile: NativeLoadProfile(context: .tokens(8192)))
    let port = UInt16(try #require(server.endpoint?.port))

    func post(_ object: [String: Any]) async throws -> (Int, [String: Any], String) {
      let reply = try await http(port, "POST", path: "/v1/responses", token: Self.token,
        body: try JSONSerialization.data(withJSONObject: object), contentType: "application/json")
      return (reply.status, (try? JSONSerialization.jsonObject(with: reply.body) as? [String: Any]) ?? [:],
        String(decoding: reply.body, as: UTF8.self))
    }

    let instructions = String(repeating: "You are a careful arithmetic assistant. ", count: 200)
    let first = try await post(["model": id, "instructions": instructions,
      "input": "Compute 17 + 25. Reply with just the number.", "prompt_cache_key": "row2207",
      "reasoning": ["effort": "medium", "summary": "auto"], "include": ["reasoning.encrypted_content"],
      "max_output_tokens": 6000])
    print("responses reasoning:", first.0, first.2.prefix(700))
    #expect(first.0 == 200, Comment(rawValue: first.2))
    let output = try #require(first.1["output"] as? [[String: Any]], Comment(rawValue: first.2))
    let reasoning = try #require(output.first { $0["type"] as? String == "reasoning" }, Comment(rawValue: first.2))
    let summary = try #require((reasoning["summary"] as? [[String: Any]])?.first?["text"] as? String)
    let carrier = try #require(reasoning["encrypted_content"] as? String)
    #expect(!summary.isEmpty && EngineThinkingSignature.openRedacted(carrier) == summary)
    let answer = try #require(output.first { $0["type"] as? String == "message" }.flatMap { item in
      (item["content"] as? [[String: Any]])?.first?["text"] as? String
    })
    #expect(!answer.isEmpty)

    let second = try await post(["model": id, "instructions": instructions, "prompt_cache_key": "row2207", "max_output_tokens": 200, "reasoning": ["effort": "medium"],
      "input": [["type": "message", "role": "user", "content": "Compute 17 + 25. Reply with just the number."],
        reasoning, ["type": "message", "role": "assistant", "content": answer],
        ["type": "message", "role": "user", "content": "What was the sum?"]]])
    print("responses follow-up:", second.0, second.2.prefix(500))
    #expect(second.0 == 200, Comment(rawValue: second.2))
    let usage = try #require(second.1["usage"] as? [String: Any])
    let details = try #require(usage["input_tokens_details"] as? [String: Any])
    let cached = try #require(details["cached_tokens"] as? Int)
    print("follow-up cached tokens:", cached, "input tokens:", usage["input_tokens"] as? Int ?? -1)
    // Row 2207: the reasoned turn's prompt prefix is reused by the follow-up (resume at the shared token prefix).
    #expect(cached > 0, "the follow-up must reuse the reasoned turn's prefix")

    let streamed = try await http(port, "POST", path: "/v1/responses", token: Self.token,
      body: try JSONSerialization.data(withJSONObject: ["model": id, "input": "What is 3 + 4? Think.",
        "reasoning": ["effort": "low"], "stream": true, "max_output_tokens": 400]), contentType: "application/json")
    let text = String(decoding: streamed.body, as: UTF8.self)
    #expect(streamed.status == 200, Comment(rawValue: text))
    #expect(text.contains(#""type":"reasoning""#) && text.contains("response.reasoning_summary_text.delta"))
    #expect(text.contains("response.completed"))
    await host.shutdown()
  }
}
