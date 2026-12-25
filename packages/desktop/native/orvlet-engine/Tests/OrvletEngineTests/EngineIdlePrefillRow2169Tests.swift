// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import Testing
@testable import OrvletEngine

/// Row 2169: after a reply finishes and the engine has been quiet for a few seconds (the 3-second
/// default), it prefills the conversation exactly as the next request will render it — the finished
/// turn's thinking dropped — also with a draft model enabled, so a follow-up that adds one short
/// message reports at least 95% cached prompt tokens
/// (`specs/orvlet-engine-idle-prefill-row-2018.md`, "Row 2169"). Real weights: Qwen3-0.6B-4bit
/// (thinking case, from `ORVLET_ENGINE_TEST_MODEL_HOME`), then Qwen3-1.7B-4bit served by
/// Qwen3-0.6B-4bit as its drafter from `~/.orvlet/models`.
@Suite(.serialized) struct EngineIdlePrefillRow2169Tests {
  init() { MetalLibraryAnchor.register }

  /// Guidelines under the thinking template: `enable_thinking` renders extra system text, so this test
  /// counts its own guidelines to land the first prompt in the same band as row 2018's runs (tuned
  /// against a measured run; the band assertion below proves it).
  static let thinkingGuidelines = 77

  private static func json(_ port: UInt16, _ method: String = "GET", _ path: String = "/",
    _ object: [String: Any]? = nil) async throws -> (status: Int, object: [String: Any]) {
    let response = try await http(port, method, path: path, token: EngineAPIReceiptsRig.token,
      body: try object.map { try JSONSerialization.data(withJSONObject: $0) }, contentType: "application/json")
    return (response.status, (try? JSONSerialization.jsonObject(with: response.body) as? [String: Any]) ?? [:])
  }

  private static func keptTokens(port: UInt16, key: String) async throws -> Int {
    let stats = try await json(port, "GET", "/v1/cache/stats")
    let id = PromptCachePartition(key: key, salt: nil).id
    let partitions = stats.object["partitions"] as? [[String: Any]] ?? []
    return (partitions.first { $0["id"] as? String == id }?["tokens"] as? Int) ?? 0
  }

  private static func followUpMessages(_ opening: [[String: String]], _ answer: String) -> [[String: String]] {
    opening + [["role": "assistant", "content": answer],
      ["role": "user", "content": "Name a second ocean, and say in one short sentence why it counts as an ocean."]]
  }

  /// The thinking case: the first turn must really think, and the follow-up still reuses the
  /// prefilled conversation. Had the prefill replayed the finished turn's reasoning into the
  /// history (the next request never renders it), the shared prefix would stop at the first prompt
  /// and the follow-up could report only its 2048 chunk edge — well under 95%.
  @Test func theIdlePrefillRendersTheNextTurnWithoutTheFinishedTurnsThinking() async throws {
    guard let rig = try await EngineAPIReceiptsRig.start() else { return }
    defer {
      EngineIdlePrefill.cancel()
      EngineIdlePrefill.enabled.value = true
      EngineIdlePrefill.delay.value = .seconds(3)
      Task { await rig.finish() }
    }
    // The real quiet time row 2169 asks for ("quiet for a few seconds"): the 3-second default.
    EngineIdlePrefill.delay.value = .seconds(3)
    EngineIdlePrefill.enabled.value = true
    let port = rig.port

    func chat(_ key: String, _ messages: [[String: String]], maxTokens: Int) async throws
      -> (cached: Int, prompt: Int, text: String, reasoning: String) {
      let answer = try await Self.json(port, "POST", "/v1/chat/completions",
        ["model": rig.model, "temperature": 0, "max_tokens": maxTokens, "prompt_cache_key": key,
         "chat_template_kwargs": ["enable_thinking": true], "messages": messages])
      #expect(answer.status == 200, "\(answer.object)")
      let usage = answer.object["usage"] as? [String: Any] ?? [:]
      let details = usage["prompt_tokens_details"] as? [String: Any] ?? [:]
      let message = ((answer.object["choices"] as? [[String: Any]])?.first?["message"] as? [String: Any]) ?? [:]
      return (((details["cached_tokens"] as? Int) ?? -1), ((usage["prompt_tokens"] as? Int) ?? -1),
        (message["content"] as? String ?? ""), (message["reasoning_content"] as? String ?? ""))
    }

    let opening: [[String: String]] = [
      ["role": "system", "content": EngineIdlePrefillRow2018Tests.system(guidelines: Self.thinkingGuidelines)],
      ["role": "user", "content": "Name one ocean and describe it in exactly three detailed sentences."],
    ]

    let first = try await chat("think", opening, maxTokens: 420)
    #expect(!first.reasoning.isEmpty, "the first turn must produce thinking for this row to mean anything")
    #expect(!first.text.isEmpty, "its answer must be the text the next turn will replay")
    #expect(first.prompt >= 1981 && first.prompt <= 2047,
      "the first prompt must sit in the 1981…2047-token band (it is \(first.prompt))")

    var kept = 0
    for _ in 0..<600 {
      kept = try await Self.keptTokens(port: port, key: "think")
      if kept > 2048 { break }
      try await Task.sleep(for: .milliseconds(100))
    }
    #expect(kept > 2048,
      "after the quiet time the conversation through the reply is prefilled (kept \(kept), the turn's own prompt was \(first.prompt), its answer \(first.text.count) chars)")

    let next = try await chat("think", Self.followUpMessages(opening, first.text), maxTokens: 64)
    #expect(next.prompt > first.prompt && next.prompt <= first.prompt + 600,
      "the follow-up renders the prefilled conversation plus one short message (\(next.prompt) vs \(first.prompt))")
    #expect(next.cached > first.prompt, "the previous answer itself was reused, not re-read")
    #expect(next.cached * 100 >= next.prompt * 95,
      "at least 95% of the follow-up's prompt is cached (\(next.cached)/\(next.prompt)); a prefill that replayed the turn's thinking would stop at its \(first.prompt)-token prefix")
    print("[row 2169] thinking: first prompt \(first.prompt), reasoning \(first.reasoning.count) chars,"
      + " kept after the quiet time \(kept), follow-up reused \(next.cached)/\(next.prompt)")
  }

  /// The draft-model case: Qwen3-1.7B-4bit served with Qwen3-0.6B-4bit as its plain drafter. The
  /// idle prefill must warm the paired target/draft caches together — a target-only prefill would
  /// make the next turn reject both halves and report no reused tokens at all.
  @Test func theIdlePrefillPairsWithAPlainDraftModelAndTheNextTurnReusesIt() async throws {
    let env = ProcessInfo.processInfo.environment
    guard let home = env["ORVLET_ENGINE_TEST_MODEL_HOME"] else {
      print("skipped: set ORVLET_ENGINE_TEST_MODEL_HOME"); return
    }
    let models = FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent(".orvlet/models").path
    let state = FileManager.default.temporaryDirectory
      .appendingPathComponent("orvlet-idle-prefill-2169-\(UUID().uuidString)", isDirectory: true)
    try FileManager.default.createDirectory(at: state, withIntermediateDirectories: true)
    var options = EngineOptions()
    options.home = home
    options.modelsDirectory = models
    options.promptReuse = true
    options.stateDirectory = state.path
    let host = EngineModelHost(governor: EngineGovernor(observeSystem: false), options: options)
    let catalog = await host.models(refresh: true)
    guard let target = catalog.first(where: { $0.kind == "chat" && $0.id.contains("Qwen3-1.7B-4bit") }),
      let drafter = catalog.first(where: { $0.kind == "chat" && $0.id.contains("Qwen3-0.6B-4bit") }) else {
      print("skipped: Qwen3-1.7B-4bit and Qwen3-0.6B-4bit are both needed from ~/.orvlet/models")
      await host.shutdown(); try? FileManager.default.removeItem(at: state); return
    }
    var profile = NativeLoadProfile(context: .tokens(4096))
    profile.draftModel = drafter.id
    profile.draftTokens = 3
    _ = try await host.load(target.id, profile: profile)
    let server = LocalModelServer(responder: host, port: 0, accessToken: EngineAPIReceiptsRig.token)
    try server.start()
    defer {
      try? server.stop()
      EngineIdlePrefill.cancel()
      EngineIdlePrefill.enabled.value = true
      EngineIdlePrefill.delay.value = .seconds(3)
    }
    let port = UInt16(try #require(server.endpoint?.port))
    defer { Task { await host.shutdown(); try? FileManager.default.removeItem(at: state) } }
    EngineIdlePrefill.delay.value = .seconds(3)
    EngineIdlePrefill.enabled.value = true
    #expect(await host.status().model?.draftModel == drafter.id, "the drafter must be resident")

    func chat(_ key: String, _ messages: [[String: String]], maxTokens: Int) async throws
      -> (cached: Int, prompt: Int, text: String) {
      let answer = try await Self.json(port, "POST", "/v1/chat/completions",
        ["model": target.id, "temperature": 0, "max_tokens": maxTokens, "prompt_cache_key": key,
         "chat_template_kwargs": ["enable_thinking": false], "messages": messages])
      #expect(answer.status == 200, "\(answer.object)")
      let usage = answer.object["usage"] as? [String: Any] ?? [:]
      let details = usage["prompt_tokens_details"] as? [String: Any] ?? [:]
      let message = ((answer.object["choices"] as? [[String: Any]])?.first?["message"] as? [String: Any]) ?? [:]
      return (((details["cached_tokens"] as? Int) ?? -1), ((usage["prompt_tokens"] as? Int) ?? -1),
        (message["content"] as? String ?? ""))
    }

    let opening: [[String: String]] = [
      ["role": "system", "content": EngineIdlePrefillRow2018Tests.system(guidelines: EngineIdlePrefillRow2018Tests.guidelines)],
      ["role": "user", "content": "Name one ocean and describe it in at least three detailed sentences."],
    ]

    let first = try await chat("draft", opening, maxTokens: 130)
    #expect(first.prompt >= 1981 && first.prompt <= 2047,
      "the first prompt must sit in the 1981…2047-token band (it is \(first.prompt))")

    var kept = 0
    for _ in 0..<600 {
      kept = try await Self.keptTokens(port: port, key: "draft")
      if kept > 2048 { break }
      try await Task.sleep(for: .milliseconds(100))
    }
    #expect(kept > 2048,
      "the paired idle prefill kept the conversation through the reply (kept \(kept), the turn's own prompt was \(first.prompt))")

    let next = try await chat("draft", Self.followUpMessages(opening, first.text), maxTokens: 64)
    #expect(next.cached > first.prompt, "the previous answer itself was reused, not re-read")
    #expect(next.cached * 100 >= next.prompt * 95,
      "at least 95% of the follow-up's prompt is cached through the draft-paired path (\(next.cached)/\(next.prompt))")
    print("[row 2169] draft \(drafter.id): first prompt \(first.prompt), kept after the quiet time \(kept),"
      + " follow-up reused \(next.cached)/\(next.prompt)")
  }
}
