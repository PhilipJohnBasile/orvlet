// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import Testing
@testable import OrvletEngine

/// `POST /orvlet/cache/warm` (specs/orvlet-engine-cache-and-reasoning.md, "Cache warming"): a
/// prefill-only request that keeps the prompt and generates nothing. The model part runs only with
/// `ORVLET_ENGINE_TEST_MODEL_HOME`.
@Suite(.serialized) struct CacheWarmModelTests {
  init() { MetalLibraryAnchor.register }

  static let home = ProcessInfo.processInfo.environment["ORVLET_ENGINE_TEST_MODEL_HOME"]
  static let token = String(repeating: "5", count: 64)

  private func post(_ port: UInt16, _ path: String, _ object: [String: Any], token: String? = Self.token) async throws -> (Int, [String: Any]) {
    var request = URLRequest(url: URL(string: "http://127.0.0.1:\(port)\(path)")!)
    request.httpMethod = "POST"; request.timeoutInterval = 120
    if let token { request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization") }
    request.setValue("application/json", forHTTPHeaderField: "Content-Type")
    request.httpBody = try JSONSerialization.data(withJSONObject: object)
    let (data, response) = try await sessionData(for: request)
    return ((response as? HTTPURLResponse)?.statusCode ?? 0, (try? JSONSerialization.jsonObject(with: data) as? [String: Any]) ?? [:])
  }

  nonisolated(unsafe) static let messages: [[String: Any]] = [
    ["role": "system", "content": "You are a harbor guide. " + String(repeating: "Ships dock at pier seven. ", count: 20)],
    ["role": "user", "content": "Where do ships dock?"],
  ]

  @Test func warmingKeepsThePromptWithoutGeneratingAndTheNextRequestReusesIt() async throws {
    guard let home = Self.home else { print("skipped: set ORVLET_ENGINE_TEST_MODEL_HOME"); return }
    var options = EngineOptions()
    options.home = home
    let host = EngineModelHost(governor: EngineGovernor(observeSystem: false), options: options)
    let server = LocalModelServer(responder: host, port: 0, accessToken: Self.token)
    try server.start()
    defer { try? server.stop() }
    let port = UInt16(try #require(server.endpoint?.port))

    // Nothing loaded: 409, and warming never loads a model.
    let unloaded = try await post(port, EngineCacheAPI.warmRoute, ["messages": Self.messages])
    #expect(unloaded.0 == 409)
    #expect(await host.status().model == nil)
    // The token is required like on every route.
    #expect(try await post(port, EngineCacheAPI.warmRoute, ["messages": Self.messages], token: nil).0 == 401)

    for repository in ["bartowski/Llama-3.2-1B-Instruct-GGUF", "mlx-community/Qwen3-0.6B-4bit"] {
      guard let model = await host.models().first(where: { $0.kind == "chat" && ($0.id == repository || $0.id.hasPrefix(repository + "/")) })?.id else {
        print("skipped: \(repository) is not in the test home"); continue
      }
      _ = try await host.load(model, profile: NativeLoadProfile(context: .tokens(4096)))
      let served = await host.status().requestsServed
      let key = "warm-\(UUID().uuidString)"
      let (status, warm) = try await post(port, EngineCacheAPI.warmRoute, ["messages": Self.messages, "prompt_cache_key": key])
      print("cache warm \(repository): \(status) \(warm)")
      #expect(status == 200 && warm["object"] as? String == "orvlet.cache_warm")
      #expect(warm["output_tokens"] as? Int == 0)
      let prompt = try #require(warm["prompt_tokens"] as? Int)
      #expect(warm["kept_tokens"] as? Int == prompt, "only the prompt is kept: no token was generated and evaluated")
      #expect(warm["cached_tokens"] as? Int == 0)
      #expect(await host.status().requestsServed == served + 1)
      // The chat request of the same partition reuses the warmed prompt.
      let (chatStatus, chat) = try await post(port, "/v1/chat/completions", ["model": model, "messages": Self.messages,
        "prompt_cache_key": key, "max_tokens": 8, "temperature": 0])
      #expect(chatStatus == 200)
      let usage = chat["usage"] as? [String: Any]
      let cached = ((usage?["prompt_tokens_details"] as? [String: Any])?["cached_tokens"] as? Int) ?? 0
      print("cache warm \(repository): the chat request reused \(cached) of \(usage?["prompt_tokens"] ?? "?") prompt tokens")
      #expect(cached >= prompt / 2, "the next request of the partition reuses the warmed prompt")
      // Another model name is refused; streaming is refused.
      #expect(try await post(port, EngineCacheAPI.warmRoute, ["model": "other/model", "messages": Self.messages]).0 == 409)
      #expect(try await post(port, EngineCacheAPI.warmRoute, ["messages": Self.messages, "stream": true]).0 == 400)
    }
    // With prompt reuse off nothing can be kept.
    await host.setPromptReuseForTesting(false)
    if await host.status().model != nil {
      #expect(try await post(port, EngineCacheAPI.warmRoute, ["messages": Self.messages]).0 == 409)
    }
    await host.shutdown()
  }
}
