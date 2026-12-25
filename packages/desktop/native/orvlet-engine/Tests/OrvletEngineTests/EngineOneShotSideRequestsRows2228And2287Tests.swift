// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import Testing
@testable import OrvletEngine

/// Rows 2228 and 2287: `orvlet_one_shot` side requests never take, replace or evict a conversation's kept
/// prompt cache. Parsing without weights, then eight conversations on real Qwen3-0.6B-4bit weights.
@Suite(.serialized) struct EngineOneShotSideRequestsRows2228And2287Tests {
  init() { MetalLibraryAnchor.register }

  @Test func oneShotIsAnOptInBooleanOnTheChatRoute() throws {
    func parse(_ extra: [String: Any]) throws -> LocalAPIRequest {
      var body: [String: Any] = ["model": "m", "messages": [["role": "user", "content": "hi"]]]
      for (key, value) in extra { body[key] = value }
      return try LocalAPIRequest(body: JSONSerialization.data(withJSONObject: body), anthropic: false)
    }
    #expect(try parse([:]).inference.oneShot == false)
    let side = try parse(["orvlet_one_shot": true, "orvlet_prompt_cache_eligible": true, "prompt_cache_key": "title-1"])
    #expect(side.inference.oneShot)
    #expect(!side.inference.automaticPromptCacheEligible, "a one-shot request writes no cold cache either")
    #expect(throws: (any Error).self) { _ = try parse(["orvlet_one_shot": "yes"]) }
    #expect(LocalModelServer.knownChatFields.contains("orvlet_one_shot"))
  }

  @Test func withoutTheOptInASideRequestCompetesForASlotLikeAnyConversation() async throws {
    guard let rig = try await EngineAPIReceiptsRig.start() else { return }
    defer { Task { await rig.finish() } }
    func chat(_ key: String, _ system: String, _ user: String) async throws -> Int {
      let answer = try await rig.json("POST", "/v1/chat/completions", ["model": rig.model, "temperature": 0, "max_tokens": 8,
        "prompt_cache_key": key, "chat_template_kwargs": ["enable_thinking": false],
        "messages": [["role": "system", "content": system], ["role": "user", "content": user]]])
      return (((answer.object["usage"] as? [String: Any])?["prompt_tokens_details"] as? [String: Any])?["cached_tokens"] as? Int) ?? -1
    }
    for index in 0..<8 { _ = try await chat("control-\(index)", EngineAPIReceiptsRig.system + " Conversation \(index).", "Name one ocean.") }
    _ = try await chat("control-title", "You write titles.", "Write a five word title.")
    let evicted = try await chat("control-0", EngineAPIReceiptsRig.system + " Conversation 0.", "Name one ocean.")
    #expect(evicted == 0, "the un-flagged title request took control-0's slot")
    print("[rows 2228/2287 control] without orvlet_one_shot a ninth key evicted the least recently used conversation (cached=\(evicted))")
  }


  @Test func sideRequestsNeverEvictAContinuingConversationsCache() async throws {
    guard let rig = try await EngineAPIReceiptsRig.start() else { return }
    defer { Task { await rig.finish() } }
    func chat(_ key: String, _ messages: [[String: String]], oneShot: Bool = false) async throws -> (cached: Int, text: String) {
      var body: [String: Any] = ["model": rig.model, "temperature": 0, "max_tokens": 16, "prompt_cache_key": key,
        "messages": messages, "chat_template_kwargs": ["enable_thinking": false]]
      if oneShot { body["orvlet_one_shot"] = true }
      let answer = try await rig.json("POST", "/v1/chat/completions", body)
      #expect(answer.status == 200, "\(answer.object)")
      let usage = answer.object["usage"] as? [String: Any]
      let cached = ((usage?["prompt_tokens_details"] as? [String: Any])?["cached_tokens"] as? Int) ?? -1
      let message = ((answer.object["choices"] as? [[String: Any]])?.first?["message"] as? [String: Any]) ?? [:]
      return (cached, message["content"] as? String ?? "")
    }
    func entries() async throws -> Int { (try await rig.json("GET", "/v1/cache/stats").object["entries"] as? Int) ?? -1 }
    func opening(_ index: Int) -> [[String: String]] {
      [["role": "system", "content": EngineAPIReceiptsRig.system + " Conversation \(index)."], ["role": "user", "content": "Name one ocean."]]
    }
    var histories: [[[String: String]]] = []
    for index in 0..<8 {
      let turn = try await chat("conversation-\(index)", opening(index))
      #expect(turn.cached == 0)
      histories.append(opening(index) + [["role": "assistant", "content": turn.text], ["role": "user", "content": "Name another."]])
    }
    #expect(try await entries() == 8)
    var side: [String] = []
    for (index, task) in ["Write a five word title.", "Summarize in one line.", "Classify as question or statement."].enumerated() {
      let reply = try await chat("title-\(index)", [["role": "system", "content": "You write titles."], ["role": "user", "content": task]], oneShot: true)
      side.append(reply.text)
    }
    let afterSide = try await entries()
    #expect(afterSide == 8, "side requests left every conversation resident")
    let hit0 = try await chat("conversation-0", histories[0])
    let hit7 = try await chat("conversation-7", histories[7])
    #expect(hit0.cached >= 512 && hit7.cached >= 512, "the follow-ups still reuse their cached prefix (\(hit0.cached), \(hit7.cached))")
    // The ninth real conversation evicts the least recently used real one (conversation-1), not a side request's entry.
    _ = try await chat("conversation-8", opening(8))
    #expect(try await entries() == 8)
    let kept = try await chat("conversation-2", histories[2])
    let evicted = try await chat("conversation-1", histories[1])
    #expect(evicted.cached == 0, "conversation-1 was the least recently used")
    #expect(kept.cached >= 512)
    print("[rows 2228/2287] entries after 8 conversations + 3 one-shot side requests: \(afterSide); follow-up cached tokens: conversation-0=\(hit0.cached) conversation-7=\(hit7.cached); after a ninth real conversation: conversation-1=\(evicted.cached) (evicted) conversation-2=\(kept.cached); side replies=\(side)")
  }
}
