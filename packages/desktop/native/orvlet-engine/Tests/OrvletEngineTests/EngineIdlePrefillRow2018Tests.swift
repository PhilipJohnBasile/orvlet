// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import Testing
@testable import OrvletEngine

/// Row 2018: after a reply finishes, the engine prefills the conversation through that reply into
/// the retained prompt cache while it is idle, so the next turn decodes without re-reading the
/// previous answer and its usage reports the reused tokens, with output identical to a cold prefill
/// (specs/orvlet-engine-idle-prefill-row-2018.md). Scheduling and rendering without weights, then
/// real Qwen3-0.6B-4bit weights (skipped without `ORVLET_ENGINE_TEST_MODEL_HOME`).
@Suite(.serialized) struct EngineIdlePrefillRow2018Tests {
  init() { MetalLibraryAnchor.register }

  private static func request() -> LocalInferenceRequest {
    LocalInferenceRequest(messages: [.init(role: .system, content: "Answer briefly."),
      .init(role: .user, content: "Name one ocean.")], tools: [], toolChoice: .none,
      parallelTools: true, maxTokens: 32, temperature: 0)
  }

  @Test func thePlanCarriesTheFinishedReplyAsTheNextRequestWillSendIt() {
    EngineIdlePrefill.enabled.value = true
    defer { EngineIdlePrefill.enabled.value = true }
    let base = Self.request()
    var reply = LocalChatCompletion(text: "The Pacific.", promptTokens: 12, outputTokens: 4)
    reply.reasoning = "The user wants one ocean; the Pacific is the largest."
    guard let plan = EngineIdlePrefill.plan(request: base, reply: reply, model: "model", identity: "identity") else {
      Issue.record("an ordinary chat reply was refused an idle prefill")
      return
    }
    #expect(plan.request.messages.count == base.messages.count + 1)
    let appended = plan.request.messages.last
    #expect(appended?.role == .assistant)
    #expect(appended?.content == "The Pacific.")
    #expect(appended?.reasoning == nil, "the finished turn's thinking is not replayed into the history")
    #expect(plan.request.allowsModelLoad == false, "an idle prefill never loads or replaces a model")
    #expect(plan.partition == base.cachePartition && plan.model == "model" && plan.identity == "identity")

    // One-shot side requests and raw prompts keep no cache to prefill (row 2228).
    var oneShot = base
    oneShot.oneShot = true
    #expect(EngineIdlePrefill.plan(request: oneShot, reply: reply, model: "m", identity: "i") == nil)
    var raw = base
    raw.rawPrompt = "raw"
    #expect(EngineIdlePrefill.plan(request: raw, reply: reply, model: "m", identity: "i") == nil)

    // The switch tests turn off (a cold control run) refuses the plan instead of scheduling one.
    EngineIdlePrefill.enabled.value = false
    #expect(EngineIdlePrefill.plan(request: base, reply: reply, model: "m", identity: "i") == nil)
  }

  @Test func aNewRequestDropsTheWaitingPlanBeforeItRuns() {
    EngineIdlePrefill.delay.value = .seconds(60)
    EngineIdlePrefill.enabled.value = true
    defer {
      EngineIdlePrefill.delay.value = .seconds(3)
      EngineIdlePrefill.enabled.value = true
      EngineIdlePrefill.cancel()
    }
    let ran = LockedBox(false)
    guard let plan = EngineIdlePrefill.plan(request: Self.request(),
      reply: LocalChatCompletion(text: "The Pacific.", promptTokens: 12, outputTokens: 4),
      model: "model", identity: "identity") else {
      Issue.record("an ordinary chat reply was refused an idle prefill")
      return
    }
    EngineIdlePrefill.install(plan) { _ in ran.value = true }
    #expect(EngineIdlePrefill.stillCurrent(plan))
    #expect(EngineIdlePrefill.waitingForTesting())
    // A new request takes the model: the plan is dropped instead of racing it (prepareTurn does this).
    EngineIdlePrefill.cancel()
    #expect(!EngineIdlePrefill.stillCurrent(plan))
    #expect(!EngineIdlePrefill.waitingForTesting())
    #expect(!ran.value)
    // A later reply supersedes an older plan: only the newest one is current.
    EngineIdlePrefill.install(plan) { _ in ran.value = true }
    #expect(EngineIdlePrefill.stillCurrent(plan))
    guard let second = EngineIdlePrefill.plan(request: Self.request(),
      reply: LocalChatCompletion(text: "The Atlantic.", promptTokens: 12, outputTokens: 4),
      model: "model", identity: "identity") else {
      Issue.record("an ordinary chat reply was refused an idle prefill")
      return
    }
    EngineIdlePrefill.install(second) { _ in ran.value = true }
    #expect(!EngineIdlePrefill.stillCurrent(plan))
    #expect(EngineIdlePrefill.stillCurrent(second))
  }

  /// A system prompt of `guidelines` numbered guidelines (the receipts rig's own wording, shorter). The
  /// first prompt is sized to sit just under 2048 tokens: a plain turn keeps only its own prompt, and the
  /// engine reuses a kept prefix only across whole prefill chunks both prompts share (a 2048-token
  /// chunk edge here), so a cold follow-up reuses nothing while the idle-prefilled conversation, which
  /// crossed 2048 tokens, reports 2048 — row 2018's reused tokens, visible as the difference between the
  /// two runs. Row 2169's tests use the same prompt shape.
  static func system(guidelines: Int) -> String {
    (1...guidelines).map {
      "Guideline \($0): answer in plain English, keep the reply short, and never invent facts about record \($0)."
    }.joined(separator: " ")
  }
  static let guidelines = 77

  @Test func theFollowUpAfterAnIdlePrefillReusesThePreviousAnswer() async throws {
    guard let rig = try await EngineAPIReceiptsRig.start() else { return }
    defer {
      EngineIdlePrefill.cancel()
      EngineIdlePrefill.enabled.value = true
      EngineIdlePrefill.delay.value = .seconds(3)
      Task { await rig.finish() }
    }
    EngineIdlePrefill.delay.value = .milliseconds(500)
    EngineIdlePrefill.enabled.value = true

    func chat(_ key: String, _ messages: [[String: String]], maxTokens: Int = 130) async throws
      -> (cached: Int, prompt: Int, output: Int, text: String) {
      let answer = try await rig.json("POST", "/v1/chat/completions", ["model": rig.model, "temperature": 0,
        "max_tokens": maxTokens, "prompt_cache_key": key, "chat_template_kwargs": ["enable_thinking": false],
        "messages": messages])
      #expect(answer.status == 200, "\(answer.object)")
      let usage = answer.object["usage"] as? [String: Any] ?? [:]
      let details = usage["prompt_tokens_details"] as? [String: Any] ?? [:]
      let message = ((answer.object["choices"] as? [[String: Any]])?.first?["message"] as? [String: Any]) ?? [:]
      return (((details["cached_tokens"] as? Int) ?? -1), ((usage["prompt_tokens"] as? Int) ?? -1),
        ((usage["completion_tokens"] as? Int) ?? -1), (message["content"] as? String ?? ""))
    }
    func keptTokens(_ key: String) async throws -> Int {
      let stats = try await rig.json("GET", "/v1/cache/stats")
      let id = PromptCachePartition(key: key, salt: nil).id
      let partitions = stats.object["partitions"] as? [[String: Any]] ?? []
      return (partitions.first { $0["id"] as? String == id }?["tokens"] as? Int) ?? 0
    }

    let opening: [[String: String]] = [
      ["role": "system", "content": Self.system(guidelines: Self.guidelines)],
      ["role": "user", "content": "Name one ocean and describe it in at least three detailed sentences."],
    ]
    func followUp(_ answer: String) -> [[String: String]] {
      opening + [["role": "assistant", "content": answer],
        ["role": "user", "content": "Name a second ocean, and say in one short sentence why it counts as an ocean."]]
    }

    // Cold control: the same conversation with the idle prefill switched off between its two turns.
    EngineIdlePrefill.enabled.value = false
    let coldFirst = try await chat("cold", opening)
    #expect(coldFirst.cached == 0)
    #expect(coldFirst.prompt >= 1981 && coldFirst.prompt <= 2047,
      "the first prompt must sit in the 1981…2047-token band (it is \(coldFirst.prompt))")
    let coldNext = try await chat("cold", followUp(coldFirst.text))
    EngineIdlePrefill.enabled.value = true

    // The same conversation with the idle prefill left to run while the engine is quiet.
    let warmFirst = try await chat("warm", opening)
    #expect(warmFirst.prompt == coldFirst.prompt && warmFirst.text == coldFirst.text,
      "both runs must serve the identical conversation")
    var kept = 0
    for _ in 0..<300 {
      kept = try await keptTokens("warm")
      if kept > 2048 { break }
      try await Task.sleep(for: .milliseconds(100))
    }
    #expect(kept > 2048,
      "the engine prefilled the conversation through the reply while idle: a plain turn keeps only its \(warmFirst.prompt) prompt tokens, this kept \(kept)")
    let warmNext = try await chat("warm", followUp(warmFirst.text))
    #expect(warmNext.prompt == coldNext.prompt, "the follow-up renders the same prompt with and without the prefill")
    #expect(warmNext.cached * 100 >= warmNext.prompt * 95,
      "only the new user message is read from the model (\(warmNext.cached)/\(warmNext.prompt))")
    #expect(warmNext.cached > warmFirst.prompt, "the previous answer itself was reused, not re-read")
    #expect(warmNext.cached > coldNext.cached + 8,
      "a cold follow-up reuses no whole chunk (cold \(coldNext.cached), warm \(warmNext.cached))")
    #expect(warmNext.text == coldNext.text,
      "the idle-prefilled turn answers exactly as a cold prefill does\nwarm: \(warmNext.text)\ncold: \(coldNext.text)")
    print("[row 2018] first prompt \(warmFirst.prompt) tokens, kept after the idle prefill \(kept),"
      + " follow-up reused \(warmNext.cached)/\(warmNext.prompt) (cold control \(coldNext.cached)/\(coldNext.prompt)),"
      + " identical output: \(warmNext.text == coldNext.text)")
  }
}
