// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import Testing
@testable import OrvletEngine

/// Row 2140: the engine restores the reasoning it generated for an assistant turn a client resends
/// without it, so the next request reuses the cached prefix
/// (specs/orvlet-engine-reasoning-memory-row-2140.md). The real run needs
/// `ORVLET_ENGINE_TEST_FLINT_FOLDER` (Flint int4, local, never downloaded).
@Suite(.serialized) struct NativeReasoningMemoryRow2140Tests {
  init() { MetalLibraryAnchor.register }

  private static let partition = PromptCachePartition(key: "row2140", salt: nil)

  private static func completion(_ text: String, reasoning: String?, calls: [LocalToolCall] = []) -> LocalChatCompletion {
    var completion = LocalChatCompletion(text: text, promptTokens: 10, outputTokens: 4, toolCalls: calls)
    completion.reasoning = reasoning
    return completion
  }

  @Test func theReasoningFillsOnlyTheTurnThatArrivedWithoutIt() {
    NativeReasoningMemory.reset()
    defer { NativeReasoningMemory.reset() }
    let call = LocalToolCall(id: "c1", name: "run", arguments: #"{"cmd":"ls"}"#)
    NativeReasoningMemory.record(partition: Self.partition, model: "flint",
      completion: Self.completion("It is Paris.", reasoning: "The question names the French capital.", calls: [call]))
    #expect(NativeReasoningMemory.count == 1)

    var stripped = LocalChatMessage(role: .assistant, content: "It is Paris.", toolCalls: [call])
    var explicit = stripped
    explicit.reasoning = "client-sent reasoning"
    let user = LocalChatMessage(role: .user, content: "Capital of France?")
    let restored = NativeReasoningMemory.restored([user, stripped, explicit], partition: Self.partition, model: "flint")
    #expect(restored.count == 3)
    #expect(restored[0] == user, "a user turn is never touched")
    #expect(restored[1].reasoning == "The question names the French capital.", "the stripped turn is filled")
    #expect(restored[2].reasoning == "client-sent reasoning", "reasoning the client sent is kept verbatim")
    #expect(stripped.reasoning == nil, "the caller's message is not mutated")

    // Nothing crosses a partition, a model, another answer or other tool calls.
    #expect(NativeReasoningMemory.restored([stripped], partition: PromptCachePartition(key: "other", salt: nil),
      model: "flint")[0].reasoning == nil)
    #expect(NativeReasoningMemory.restored([stripped], partition: Self.partition, model: "qwen3")[0].reasoning == nil)
    #expect(NativeReasoningMemory.restored([LocalChatMessage(role: .assistant, content: "It is Lyon.", toolCalls: [call])],
      partition: Self.partition, model: "flint")[0].reasoning == nil)
    #expect(NativeReasoningMemory.restored([LocalChatMessage(role: .assistant, content: "It is Paris.",
      toolCalls: [LocalToolCall(id: "c2", name: "run", arguments: #"{"cmd":"ls"}"#)])],
      partition: Self.partition, model: "flint")[0].reasoning == nil)

    // An empty reasoning is not remembered, and a repeated answer replaces its entry.
    NativeReasoningMemory.record(partition: Self.partition, model: "flint", completion: Self.completion("No thinking.", reasoning: ""))
    #expect(NativeReasoningMemory.count == 1)
    NativeReasoningMemory.record(partition: Self.partition, model: "flint",
      completion: Self.completion("It is Paris.", reasoning: "Second reasoning.", calls: [call]))
    #expect(NativeReasoningMemory.count == 1)
    #expect(NativeReasoningMemory.restored([stripped], partition: Self.partition, model: "flint")[0].reasoning
      == "Second reasoning.")

    // The store is bounded; the oldest turn goes first.
    for index in 0..<(NativeReasoningMemory.maximumEntries + 4) {
      NativeReasoningMemory.record(partition: Self.partition, model: "flint",
        completion: Self.completion("Answer \(index)", reasoning: "Reasoning \(index)"))
    }
    #expect(NativeReasoningMemory.count == NativeReasoningMemory.maximumEntries)
    let oldest = LocalChatMessage(role: .assistant, content: "Answer 0")
    let newest = LocalChatMessage(role: .assistant, content: "Answer \(NativeReasoningMemory.maximumEntries + 3)")
    let kept = NativeReasoningMemory.restored([oldest, newest], partition: Self.partition, model: "flint")
    #expect(kept[0].reasoning == nil, "the oldest turn was dropped")
    #expect(kept[1].reasoning != nil, "the newest turn is kept")
    NativeReasoningMemory.reset()
    #expect(NativeReasoningMemory.count == 0)
    #expect(NativeReasoningMemory.restored([stripped], partition: Self.partition, model: "flint")[0].reasoning == nil)
  }

  // MARK: - Real engine (Flint)

  private static func chat(_ port: UInt16, _ body: [String: Any]) async throws -> (prompt: Int, cached: Int, text: String, reasoning: String?) {
    let reply = try await http(port, "POST", path: "/v1/chat/completions", token: FlintRealFixture.token,
      body: try JSONSerialization.data(withJSONObject: body), contentType: "application/json")
    #expect(reply.status == 200, Comment(rawValue: String(String(decoding: reply.body, as: UTF8.self).prefix(400))))
    let object = (try? JSONSerialization.jsonObject(with: reply.body) as? [String: Any]) ?? [:]
    let usage = object["usage"] as? [String: Any] ?? [:]
    let details = usage["prompt_tokens_details"] as? [String: Any] ?? [:]
    let message = ((object["choices"] as? [[String: Any]])?.first?["message"] as? [String: Any]) ?? [:]
    return ((usage["prompt_tokens"] as? Int) ?? -1, (details["cached_tokens"] as? Int) ?? -1,
      (message["content"] as? String) ?? "", message["reasoning_content"] as? String)
  }

  @Test(.enabled(if: FlintRealFixture.folder != nil))
  func aThreeTurnConversationKeepsItsPrefixWhenTheClientStripsReasoning() async throws {
    NativeReasoningMemory.reset()
    defer { NativeReasoningMemory.reset() }
    // A 32-token prefill chunk: the 100-200-token conversation then has several chunk edges, which is
    // what prompt reuse can keep (a shorter-than-one-chunk prompt is always a single forward).
    let folder = try #require(FlintRealFixture.folder)
    var options = EngineOptions()
    options.home = "/nonexistent"
    options.libraryFolders = [EngineLibraryFolder(id: "flint", path: folder)]
    let host = EngineModelHost(governor: EngineGovernor(observeSystem: false), options: options)
    let entry = try #require(await host.models(refresh: true).first {
      URL(fileURLWithPath: $0.path).standardizedFileURL.path == URL(fileURLWithPath: folder).standardizedFileURL.path
    })
    _ = try await host.load(entry.id, profile: NativeLoadProfile(context: .tokens(4096), prefillChunk: 32))
    let server = LocalModelServer(responder: host, port: 0, accessToken: FlintRealFixture.token)
    try server.start()
    defer { try? server.stop(); Task { await host.shutdown() } }
    let port = UInt16(try #require(server.endpoint?.port))
    func turn(_ messages: [[String: Any]], key: String) async throws -> (prompt: Int, cached: Int, text: String, reasoning: String?) {
      try await Self.chat(port, ["model": entry.id, "temperature": 0, "max_tokens": 96, "prompt_cache_key": key,
        "chat_template_kwargs": ["enable_thinking": true], "messages": messages])
    }
    let opening: [[String: Any]] = [
      ["role": "system", "content": "Answer in one short sentence."],
      ["role": "user", "content": "Name the capital of France and one river that flows through it."],
    ]
    // Turn 1: the engine thinks and answers.
    let first = try await turn(opening, key: "row2140-memory")
    let reasoning = try #require(first.reasoning, "Flint returned no reasoning for the first turn")
    #expect(!reasoning.isEmpty)
    #expect(first.cached == 0)

    // Turn 2: the client resends the assistant turn WITHOUT its reasoning. The engine restores it.
    let strippedHistory: [[String: Any]] = opening + [["role": "assistant", "content": first.text],
      ["role": "user", "content": "And which country is that city in?"]]
    let second = try await turn(strippedHistory, key: "row2140-memory")
    // The same turn with the reasoning sent explicitly, on another partition, renders the same prompt.
    let explicitHistory: [[String: Any]] = opening + [["role": "assistant", "content": first.text, "reasoning_content": reasoning],
      ["role": "user", "content": "And which country is that city in?"]]
    let explicit = try await turn(explicitHistory, key: "row2140-explicit")
    #expect(second.prompt == explicit.prompt,
      "the restored render must be the render the client would have produced (restored \(second.prompt) vs explicit \(explicit.prompt))")
    // (Turn 1's prompt is 22 tokens, a single 32-token chunk, so turn 2 has no edge to reuse yet.)


    // Turn 3: the whole history comes back without any reasoning.
    let third: [[String: Any]] = strippedHistory + [["role": "assistant", "content": second.text],
      ["role": "user", "content": "And what is its population, roughly?"]]
    let remembered = try await turn(third, key: "row2140-memory")
    NativeReasoningMemory.reset()
    let forgotten = try await turn(third, key: "row2140-memory")
    print("[row 2140] turn 2 prompt \(second.prompt) cached \(second.cached) (explicit \(explicit.prompt)); turn 3 prompt"
      + " \(remembered.prompt) cached with the memory \(remembered.cached), after reset \(forgotten.prompt)/\(forgotten.cached)")
    #expect(remembered.prompt > forgotten.prompt,
      "the remembered render carries the thinking the stripped render dropped")
    #expect(remembered.cached > forgotten.cached,
      "the remembered reasoning keeps turn 2's prompt reusable (\(remembered.cached) vs \(forgotten.cached))")
    #expect(remembered.cached >= 64, "at least two 32-token chunks of turn 2 are reused")
    #expect(forgotten.cached < second.prompt, "without it the prefix stops before the first assistant turn")
  }
}
