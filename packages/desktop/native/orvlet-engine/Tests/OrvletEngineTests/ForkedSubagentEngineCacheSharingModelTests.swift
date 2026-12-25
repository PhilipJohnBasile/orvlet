// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import Testing

@testable import OrvletEngine

/// Forked and same-family subagents reuse their safe local Engine prefixes
/// (specs/subagent-prompt-cache-sharing.md).
@Suite(.serialized) struct ForkedSubagentEngineCacheSharingModelTests {
  init() { MetalLibraryAnchor.register }

  static let token = String(repeating: "6", count: 64)
  static let sharedKey = "orvlet-1261" + String(repeating: "0", count: 28)
  static let differentKey = "orvlet-1262" + String(repeating: "0", count: 28)
  static let isolatedKey = "orvlet-1263" + String(repeating: "0", count: 28)
  static let repository = "mlx-community/Qwen3-0.6B-4bit"
  static let system = (1...24).map {
    "Rule \($0): answer in plain English, stay brief, and never invent facts about item \($0)."
  }.joined(separator: " ")

  private func post(_ port: UInt16, body: Data) async throws -> (
    status: Int, json: [String: Any]
  ) {
    let reply = try await http(
      port, "POST", path: "/v1/chat/completions", token: Self.token,
      body: body, contentType: "application/json")
    return (
      reply.status, (try? JSONSerialization.jsonObject(with: reply.body) as? [String: Any]) ?? [:]
    )
  }

  private func post(_ port: UInt16, _ body: [String: Any]) async throws -> (
    status: Int, json: [String: Any]
  ) {
    try await post(port, body: JSONSerialization.data(withJSONObject: body))
  }

  private func usage(_ body: [String: Any]) -> [String: Any] {
    body["usage"] as? [String: Any] ?? [:]
  }

  private func cachedTokens(_ body: [String: Any]) -> Int {
    (usage(body)["prompt_tokens_details"] as? [String: Any])?["cached_tokens"] as? Int ?? 0
  }

  private func completionBody(
    model: String, messages: [[String: String]], key: String
  ) -> [String: Any] {
    [
      "model": model, "temperature": 0, "max_tokens": 4, "messages": messages,
      "prompt_cache_key": key,
    ]
  }

  @Test func forkAndSameFamilySiblingsReuseTheirSafePrefixesOnly() async throws {
    let environment = ProcessInfo.processInfo.environment
    let folder = environment["ORVLET_ENGINE_TEST_LIBRARY_FOLDER"]
    let home = environment["ORVLET_ENGINE_TEST_MODEL_HOME"]
    guard folder != nil || home != nil else {
      print(
        "skipped: set ORVLET_ENGINE_TEST_LIBRARY_FOLDER or ORVLET_ENGINE_TEST_MODEL_HOME to an existing local MLX model"
      )
      return
    }

    let state = FileManager.default.temporaryDirectory.appendingPathComponent(
      "orvlet-fork-cache-\(UUID().uuidString)")
    defer { try? FileManager.default.removeItem(at: state) }
    var options = EngineOptions()
    options.home = home ?? "/nonexistent"
    if let folder { options.libraryFolders = [.init(id: "fork-cache-fixture", path: folder)] }
    options.promptReuse = true
    options.stateDirectory = state.path
    let host = EngineModelHost(governor: EngineGovernor(observeSystem: false), options: options)
    let models = await host.models().filter { $0.kind == "chat" }
    guard
      let model = models.first(where: {
        if folder != nil {
          return $0.libraryFolderId == "fork-cache-fixture"
            && ($0.id == Self.repository || $0.id.hasPrefix(Self.repository + "/"))
        }
        return $0.source == "huggingface" && $0.format == "mlx" && $0.id == Self.repository
      })?.id
    else {
      await host.shutdown()
      Issue.record("The explicit local Qwen3 fixture was not admitted")
      return
    }

    let server = LocalModelServer(responder: host, port: 0, accessToken: Self.token)
    try server.start()
    defer { try? server.stop() }
    _ = try await host.load(model)
    let port = UInt16(try #require(server.endpoint?.port))

    let parentMessages: [[String: String]] = [
      ["role": "system", "content": Self.system],
      [
        "role": "user",
        "content": "We are reviewing a local project. Keep the repository rules in mind.",
      ],
    ]
    let forkMessages =
      parentMessages + [
        [
          "role": "user",
          "content":
            "You are now a forked subagent of the conversation above. Analyze only the cache behavior and report the concrete evidence.",
        ]
      ]
    let parent = try await post(
      port, completionBody(model: model, messages: parentMessages, key: Self.sharedKey))
    #expect(parent.status == 200, "the parent request should complete: \(parent.json)")
    #expect(cachedTokens(parent.json) == 0, "the first request has no warm parent cache")

    let child = try await post(
      port, completionBody(model: model, messages: forkMessages, key: Self.sharedKey))
    #expect(child.status == 200, "the fork-style request should complete: \(child.json)")
    let parentPromptTokens = usage(parent.json)["prompt_tokens"] as? Int ?? 0
    #expect(parentPromptTokens > 32, "the shared parent prompt should be large enough to observe")
    #expect(
      cachedTokens(child.json) >= 32,
      "the child reuses the parent's shared prefix before evaluating its appended instructions")

    let siblingPrefix: [[String: String]] = [
      ["role": "system", "content": Self.system],
      [
        "role": "user",
        "content": "Inspect the same repository with the same subagent profile and tools.",
      ],
    ]
    let firstSiblingMessages =
      siblingPrefix + [
        [
          "role": "user",
          "content": "Report whether the local prompt cache persists after restart.",
        ]
      ]
    let secondSiblingMessages =
      siblingPrefix + [
        [
          "role": "user", "content": "Report how stale runs are rejected in the local runtime.",
        ]
      ]
    let firstSiblingBody = try JSONSerialization.data(
      withJSONObject: completionBody(
        model: model, messages: firstSiblingMessages, key: Self.differentKey))
    let secondSiblingBody = try JSONSerialization.data(
      withJSONObject: completionBody(
        model: model, messages: secondSiblingMessages, key: Self.differentKey))
    async let firstSiblingResponse = post(port, body: firstSiblingBody)
    async let secondSiblingResponse = post(port, body: secondSiblingBody)
    let (firstSibling, secondSibling) = try await (firstSiblingResponse, secondSiblingResponse)
    #expect(
      firstSibling.status == 200, "the first sibling request should complete: \(firstSibling.json)")
    #expect(
      secondSibling.status == 200,
      "the parallel sibling request should complete: \(secondSibling.json)")
    let firstSiblingHit = cachedTokens(firstSibling.json) >= 32
    let secondSiblingHit = cachedTokens(secondSibling.json) >= 32
    #expect(
      firstSiblingHit != secondSiblingHit,
      "parallel siblings serialize through the Engine and the later request reuses their family prefix"
    )

    let isolated = try await post(
      port, completionBody(model: model, messages: secondSiblingMessages, key: Self.isolatedKey))
    #expect(isolated.status == 200, "the isolated request should complete: \(isolated.json)")
    #expect(cachedTokens(isolated.json) == 0, "a different family key never sees the cached prefix")
    await host.shutdown()
  }
}
