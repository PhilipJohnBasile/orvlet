// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import Testing
@testable import OrvletEngine

/// logit_bias, banned strings and token healing with real models (specs/orvlet-engine-sampling-controls.md).
/// Runs only when `ORVLET_ENGINE_TEST_MODEL_HOME` names a home whose Hugging Face cache holds
/// `mlx-community/Qwen3-0.6B-4bit` and/or `bartowski/Llama-3.2-1B-Instruct-GGUF`; otherwise each test says
/// it skipped.
@Suite(.serialized) struct SamplingControlsModelTests {
  init() { MetalLibraryAnchor.register }

  static let token = String(repeating: "5", count: 64)
  static var home: String? { ProcessInfo.processInfo.environment["ORVLET_ENGINE_TEST_MODEL_HOME"] }
  static let models = ["mlx-community/Qwen3-0.6B-4bit", "bartowski/Llama-3.2-1B-Instruct-GGUF"]

  private func host() -> EngineModelHost? {
    guard let home = Self.home else { return nil }
    var options = EngineOptions()
    options.home = home
    return EngineModelHost(governor: EngineGovernor(observeSystem: false), options: options)
  }

  private func id(_ host: EngineModelHost, _ repository: String) async -> String? {
    await host.models().filter { $0.kind == "chat" }.first { $0.id == repository || $0.id.hasPrefix(repository + "/") }?.id
  }

  private func serve(_ host: EngineModelHost, _ body: (UInt16) async throws -> Void) async throws {
    let server = LocalModelServer(responder: host, port: 0, accessToken: Self.token, embeddingResponder: host)
    try server.start()
    defer { try? server.stop() }
    try await body(UInt16(try #require(server.endpoint?.port)))
  }

  private func post(_ port: UInt16, _ path: String, _ object: [String: Any]) async throws -> (status: Int, json: [String: Any], text: String) {
    let reply = try await http(port, "POST", path: path, token: Self.token,
      body: try JSONSerialization.data(withJSONObject: object), contentType: "application/json")
    return (reply.status, (try? JSONSerialization.jsonObject(with: reply.body) as? [String: Any]) ?? [:],
      String(decoding: reply.body, as: UTF8.self))
  }

  private func completion(_ port: UInt16, _ body: [String: Any]) async throws -> (text: String, usage: [String: Any], status: Int, raw: String) {
    let reply = try await post(port, "/v1/completions", body)
    let text = ((reply.json["choices"] as? [[String: Any]])?.first?["text"] as? String) ?? ""
    return (text, reply.json["usage"] as? [String: Any] ?? [:], reply.status, reply.text)
  }

  private func streamed(_ port: UInt16, _ path: String, _ body: [String: Any]) async throws -> String {
    var body = body
    body["stream"] = true
    let reply = try await post(port, path, body)
    let frames = reply.text.split(separator: "\n").filter { $0.hasPrefix("data: ") }.map { String($0.dropFirst(6)) }
    #expect(frames.last == "[DONE]", "\(reply.text.prefix(400))")
    return frames.dropLast().compactMap { try? JSONSerialization.jsonObject(with: Data($0.utf8)) as? [String: Any] }
      .compactMap { chunk in
        let choice = (chunk["choices"] as? [[String: Any]])?.first
        return choice?["text"] as? String ?? (choice?["delta"] as? [String: Any])?["content"] as? String
      }.joined()
  }

  private func tokens(_ port: UInt16, _ model: String, _ text: String, special: Bool = false) async throws -> [Int] {
    let reply = try await post(port, "/tokenize", ["content": text, "model": model, "add_special": special])
    return try #require(reply.json["tokens"] as? [Int])
  }

  @Test func savedAliasControlsReachRealMLXAndGGUFGeneration() async throws {
    guard let host = host(), let home = Self.home else { print("skipped: set ORVLET_ENGINE_TEST_MODEL_HOME"); return }
    try await serve(host) { port in
      for repository in Self.models {
        let model = try #require(await id(host, repository))
        let prompt = "Here is a list of fruits: apple, banana, cherry, apple, banana, cherry, apple,"
        var preset = EngineModelPreset(model: model, alias: "filtered")
        preset.bannedStrings = ["banana"]
        preset.logitBias = [:]
        var options = EngineOptions(); options.home = home; options.presets = [preset]
        try await host.configure(options)
        let base: [String: Any] = ["model": "filtered", "prompt": prompt, "max_tokens": 16, "temperature": 0]
        let filtered = try await completion(port, base)
        #expect(filtered.status == 200, "\(filtered.raw)")
        #expect(!filtered.text.isEmpty && !filtered.text.contains("banana"))
        #expect(try await streamed(port, "/v1/completions", base) == filtered.text)
        var override = base; override["banned_strings"] = []
        let plain = try await completion(port, override)
        #expect(plain.status == 200 && plain.text.contains("banana"), "explicit empty clears the alias ban: \(plain.raw)")
        let forced = try #require(try await tokens(port, model, " banana").last)
        preset.bannedStrings = []; preset.logitBias = [String(forced): 100]
        options.presets = [preset]; try await host.configure(options)
        var one = base; one["max_tokens"] = 1
        let biased = try await completion(port, one)
        let piece = try await post(port, "/detokenize", ["tokens": [forced], "model": model])
        #expect(biased.status == 200 && biased.text == piece.json["content"] as? String)
        print("[\(model)] saved preset banned string, stream, explicit clear and forced token passed")
      }
    }
    await host.shutdown()
  }

  @Test func logitBiasBansAndForcesTokensOnMLXAndGGUF() async throws {
    guard let host = host() else { print("skipped: set ORVLET_ENGINE_TEST_MODEL_HOME"); return }
    try await serve(host) { port in
      for repository in Self.models {
        guard let model = await id(host, repository) else { print("skipped: \(repository) is not in the test home"); continue }
        let prompt = "The first five prime numbers are 2, 3,"
        let base: [String: Any] = ["model": model, "prompt": prompt, "max_tokens": 6, "temperature": 0]
        let plain = try await completion(port, base)
        #expect(plain.status == 200, "\(plain.raw)")
        // The greedy answer's first token, as the model's own tokenizer splits the answer.
        let first = try #require(try await tokens(port, model, prompt + plain.text).dropFirst(try await tokens(port, model, prompt).count).first)
        var banned = base
        banned["logit_bias"] = [String(first): -100]
        let without = try await completion(port, banned)
        #expect(without.status == 200, "\(without.raw)")
        let withoutFirst = try await tokens(port, model, prompt + without.text).dropFirst(try await tokens(port, model, prompt).count).first
        print("[\(model)] greedy \(plain.text.debugDescription) (first token \(first)); with it banned \(without.text.debugDescription)")
        #expect(withoutFirst != first, "a -100 bias bans the greedy first token")
        // A +100 bias on an unlikely token forces it.
        let forced = try #require(try await tokens(port, model, " banana").last)
        var forcing = base
        forcing["logit_bias"] = [String(forced): 100]
        forcing["max_tokens"] = 1
        let one = try await completion(port, forcing)
        #expect(one.status == 200, "\(one.raw)")
        let piece = try await post(port, "/detokenize", ["tokens": [forced], "model": model])
        #expect(one.text == piece.json["content"] as? String, "a +100 bias forces the token: \(one.text.debugDescription)")
        // An id outside the vocabulary is 400 before any text.
        var outside = base
        outside["logit_bias"] = ["2000000": 5]
        let refused = try await completion(port, outside)
        #expect(refused.status == 400, "\(refused.raw)")
        #expect(refused.raw.contains("outside this model's vocabulary"))
        // The chat route applies it too.
        let chat = try await post(port, "/v1/chat/completions", ["model": model, "max_tokens": 4, "temperature": 0,
          "messages": [["role": "user", "content": "Say hello."]], "logit_bias": [String(forced): 100]])
        #expect(chat.status == 200, "\(chat.text)")
      }
    }
    await host.shutdown()
  }

  @Test func bannedStringsRollBackAndNeverAppearOnMLXAndGGUF() async throws {
    guard let host = host() else { print("skipped: set ORVLET_ENGINE_TEST_MODEL_HOME"); return }
    try await serve(host) { port in
      for repository in Self.models {
        guard let model = await id(host, repository) else { print("skipped: \(repository) is not in the test home"); continue }
        let prompt = "Here is a list of fruits: apple, banana, cherry, apple, banana, cherry, apple,"
        let base: [String: Any] = ["model": model, "prompt": prompt, "max_tokens": 16, "temperature": 0]
        let plain = try await completion(port, base)
        #expect(plain.status == 200, "\(plain.raw)")
        #expect(plain.text.contains("banana"), "greedy decoding continues the pattern: \(plain.text.debugDescription)")
        var body = base
        body["banned_strings"] = ["banana"]
        let result = try await completion(port, body)
        print("[\(model)] greedy \(plain.text.debugDescription); banned 'banana' \(result.text.debugDescription)")
        #expect(result.status == 200, "\(result.raw)")
        #expect(!result.text.contains("banana"), "the banned string never appears")
        #expect(!result.text.isEmpty)
        let text = try await streamed(port, "/v1/completions", body)
        #expect(text == result.text, "streamed deltas equal the final text")
        // A chat request (rendered prompt on GGUF) is held to the same rule.
        let chat = try await post(port, "/v1/chat/completions", ["model": model, "max_tokens": 24, "temperature": 0,
          "messages": [["role": "user", "content": "Repeat exactly: I like banana bread."]], "banned_strings": ["banana"]])
        #expect(chat.status == 200, "\(chat.text)")
        let content = (((chat.json["choices"] as? [[String: Any]])?.first?["message"] as? [String: Any])?["content"] as? String) ?? ""
        print("[\(model)] chat with 'banana' banned: \(content.debugDescription)")
        #expect(!content.contains("banana"))
        let chatStream = try await streamed(port, "/v1/chat/completions", ["model": model, "max_tokens": 24, "temperature": 0,
          "messages": [["role": "user", "content": "Repeat exactly: I like banana bread."]], "banned_strings": ["banana"]])
        #expect(chatStream == content, "streamed chat deltas equal the final text")
      }
    }
    await host.shutdown()
  }

  @Test func tokenHealingContinuesAWordCutInsideAToken() async throws {
    guard let host = host() else { print("skipped: set ORVLET_ENGINE_TEST_MODEL_HOME"); return }
    try await serve(host) { port in
      for repository in Self.models {
        guard let model = await id(host, repository) else { print("skipped: \(repository) is not in the test home"); continue }
        let prompt = "def compute_total(prices):\n    total = 0\n    for price in pri"
        let base: [String: Any] = ["model": model, "prompt": prompt, "max_tokens": 8, "temperature": 0]
        let plain = try await completion(port, base)
        var body = base
        body["token_healing"] = true
        let healed = try await completion(port, body)
        #expect(healed.status == 200, "\(healed.raw)")
        print("[\(model)] without healing \(plain.text.debugDescription) (\(plain.usage["prompt_tokens"] ?? "?") prompt tokens); healed \(healed.text.debugDescription) (\(healed.usage["prompt_tokens"] ?? "?"))")
        #expect(healed.text.hasPrefix("ces"), "the healed answer continues the word 'pri' into 'prices'")
        #expect((healed.usage["prompt_tokens"] as? Int).map { $0 + 1 } == plain.usage["prompt_tokens"] as? Int,
          "the backed-up token is not prefilled")
        let text = try await streamed(port, "/v1/completions", body)
        #expect(text == healed.text, "streamed deltas equal the final text")
        // Healing with a banned string at the healed position.
        body["banned_strings"] = ["prices"]
        let both = try await completion(port, body)
        #expect(both.status == 200, "\(both.raw)")
        #expect(!(("pri" + both.text).contains("prices")), "\(both.text.debugDescription)")
      }
    }
    await host.shutdown()
  }

  @Test func refusedCombinationsAre400() async throws {
    guard let host = host() else { print("skipped: set ORVLET_ENGINE_TEST_MODEL_HOME"); return }
    try await serve(host) { port in
      let first = await id(host, Self.models[0])
      let second = await id(host, Self.models[1])
      guard let model = first ?? second else { print("skipped: no model"); return }
      let chat: [String: Any] = ["model": model, "max_tokens": 4, "messages": [["role": "user", "content": "Hi"]]]
      var withLogprobs = chat; withLogprobs["logprobs"] = true; withLogprobs["banned_strings"] = ["x"]
      let logprobsReply = try await post(port, "/v1/chat/completions", withLogprobs)
      #expect(logprobsReply.status == 400)
      var healingOnChat = chat; healingOnChat["token_healing"] = true
      let healingReply = try await post(port, "/v1/chat/completions", healingOnChat)
      #expect(healingReply.status == 400)
      var anthropic = chat; anthropic["logit_bias"] = ["1": 1]
      let anthropicReply = try await post(port, "/v1/messages", anthropic)
      #expect(anthropicReply.status == 400)
    }
    await host.shutdown()
  }
}
