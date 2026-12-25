// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import Testing
@testable import OrvletEngine

/// fixed-boundary-v4 (specs/native-sampling-cache-qualification.md) on a real model: each turn of a
/// growing conversation reuses the complete chunks of the previous turn's prompt, and its answer is
/// identical to an uncached (cold) run of the same messages. Fixtures are cached local snapshots.
@Suite(.serialized) struct GrowingConversationPrefixReuseModelTests {
  init() { MetalLibraryAnchor.register }

  private static let home = ProcessInfo.processInfo.environment["ORVLET_ENGINE_TEST_MODEL_HOME"]
  private static let modelPrefix = "mlx-community/Qwen3-0.6B-4bit"
  private static let token = String(repeating: "6", count: 64)
  private static let system = (1...80).map {
    "Guideline \($0): answer in plain English, keep the reply short, and never invent facts about record \($0)."
  }.joined(separator: " ")

  private func chat(_ port: UInt16, model: String, key: String, messages: [[String: String]]) async throws
    -> (status: Int, cached: Int, prompt: Int, text: String) {
    let body: [String: Any] = [
      "model": model, "temperature": 0, "max_tokens": 24, "prompt_cache_key": key, "messages": messages,
      "chat_template_kwargs": ["enable_thinking": false],
    ]
    let response = try await http(port, "POST", path: "/v1/chat/completions", token: Self.token,
      body: try JSONSerialization.data(withJSONObject: body), contentType: "application/json")
    let json = (try? JSONSerialization.jsonObject(with: response.body) as? [String: Any]) ?? [:]
    let message = ((json["choices"] as? [[String: Any]])?.first?["message"] as? [String: Any]) ?? [:]
    let usage = json["usage"] as? [String: Any]
    let cached = ((usage?["prompt_tokens_details"] as? [String: Any])?["cached_tokens"] as? Int) ?? -1
    return (response.status, cached, usage?["prompt_tokens"] as? Int ?? -1, message["content"] as? String ?? "")
  }

  @Test func eachTurnReusesThePreviousPromptsChunksAndAnswersLikeAColdRun() async throws {
    guard let home = Self.home else { print("skipped: set ORVLET_ENGINE_TEST_MODEL_HOME for growing-conversation reuse"); return }
    let state = FileManager.default.temporaryDirectory.appendingPathComponent("orvlet-growing-\(UUID().uuidString)")
    defer { try? FileManager.default.removeItem(at: state) }
    try FileManager.default.createDirectory(at: state, withIntermediateDirectories: true)
    var options = EngineOptions()
    options.home = home
    options.promptReuse = true
    options.stateDirectory = state.path
    let host = EngineModelHost(governor: EngineGovernor(observeSystem: false), options: options)
    guard let model = await host.models().first(where: {
      $0.kind == "chat" && ($0.id == Self.modelPrefix || $0.id.hasPrefix(Self.modelPrefix + "/"))
    })?.id else {
      print("skipped: the supplied model home has no \(Self.modelPrefix) model")
      await host.shutdown()
      return
    }
    _ = try await host.load(model)
    let server = LocalModelServer(responder: host, port: 0, accessToken: Self.token)
    try server.start()
    defer { try? server.stop() }
    let port = UInt16(try #require(server.endpoint?.port))

    var messages: [[String: String]] = [["role": "system", "content": Self.system]]
    var previousPrompt = 0
    for (turn, question) in ["Name one ocean.", "Name one more ocean.", "Which of the two is larger?"].enumerated() {
      messages.append(["role": "user", "content": question])
      let warm = try await chat(port, model: model, key: "growing-conversation", messages: messages)
      let cold = try await chat(port, model: model, key: "growing-cold-\(turn)", messages: messages)
      #expect(warm.status == 200 && cold.status == 200)
      #expect(cold.cached == 0, "a fresh partition is an uncached run")
      #expect(warm.text == cold.text, "turn \(turn + 1): reuse must not change the answer (\(warm.text) vs \(cold.text))")
      print("[growing] turn \(turn + 1): prompt \(warm.prompt), reused \(warm.cached) (previous prompt \(previousPrompt))")
      if turn > 0 {
        // Every complete 512-token chunk of the shared prefix is reused. The previous prompt ends with a
        // generation header (and an empty think block) that the next prompt renders differently, so
        // allow its last few tokens to differ.
        #expect(warm.cached >= ((previousPrompt - 8) / 512) * 512 && warm.cached >= 1024,
          "turn \(turn + 1) reused \(warm.cached) of a \(previousPrompt)-token previous prompt")
        #expect(warm.cached % 512 == 0)
      }
      previousPrompt = warm.prompt
      messages.append(["role": "assistant", "content": warm.text])
    }
    await host.shutdown()
  }
}
