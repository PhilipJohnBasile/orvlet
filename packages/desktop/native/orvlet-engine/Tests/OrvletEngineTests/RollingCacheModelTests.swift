// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import Testing
@testable import OrvletEngine

/// The rolling GGUF prompt cache (specs/orvlet-engine-context-shift.md, row 1342). Runs only with
/// `ORVLET_ENGINE_TEST_MODEL_HOME` (the Llama 3.2 1B GGUF).
@Suite(.serialized) struct RollingCacheModelTests {
  init() { MetalLibraryAnchor.register }

  static let home = ProcessInfo.processInfo.environment["ORVLET_ENGINE_TEST_MODEL_HOME"]

  private func request(_ messages: [LocalChatMessage], partition: String, maxTokens: Int = 24) -> LocalInferenceRequest {
    var request = LocalInferenceRequest(messages: messages, tools: [], toolChoice: .none, parallelTools: false,
      maxTokens: maxTokens, temperature: 0)
    request.cachePartition = PromptCachePartition(key: partition, salt: nil)
    return request
  }

  static let system = LocalChatMessage(role: .system, content: "You answer briefly.")
  static let first = LocalChatMessage(role: .user, content: "Name a color of the sky.")
  static let second = LocalChatMessage(role: .user, content: "Here are my notes about lighthouses. "
    + String(repeating: "A lighthouse guides ships at night with a bright rotating lamp. ", count: 12)
    + "What do lighthouses guide?")

  /// A clear that arrives while a GGUF turn runs wins: the turn does not keep its context afterwards
  /// (lab_gguf.cpp `kept_epoch`), so the next request of that partition is a cold prefill.
  @Test func aClearDuringARunningTurnPreventsItsContextFromBeingKept() async throws {
    guard let home = Self.home else { print("skipped: set ORVLET_ENGINE_TEST_MODEL_HOME"); return }
    var options = EngineOptions()
    options.home = home
    let host = EngineModelHost(governor: EngineGovernor(observeSystem: false), options: options)
    guard let model = await host.models().filter({ $0.kind == "chat" }).first(where: { $0.id.hasPrefix("bartowski/Llama-3.2-1B-Instruct-GGUF/") })?.id else {
      print("skipped: the Llama 3.2 1B GGUF is not in the test home"); return
    }
    _ = try await host.load(model, profile: NativeLoadProfile(context: .tokens(4096)))
    let ask = LocalChatMessage(role: .user, content: "Count from one to two hundred in words, separated by commas.")
    let longTurn = request([Self.system, ask], partition: "clear-during-turn", maxTokens: 600)
    // Control: without a clear, the same partition keeps its context.
    _ = try await host.complete(model: model, request: request([Self.system, ask], partition: "clear-during-turn", maxTokens: 8))
    #expect(await host.ggufKeptForTesting().native != nil)

    let finished = LockedBox(false)
    let running = Task { () -> LocalChatCompletion in
      let result = try await host.complete(model: model, request: longTurn)
      finished.value = true
      return result
    }
    try await Task.sleep(for: .milliseconds(700))
    let clearedWhileRunning = !finished.value
    _ = try await host.clearPromptCache(nil)
    let completion = try await running.value
    try #require(clearedWhileRunning, "the clear must land while the turn runs (the turn ended too soon)")
    #expect(completion.outputTokens > 8)
    let state = await host.ggufKeptForTesting()
    #expect(state.native == nil && !state.tracked, "the running turn kept nothing after the clear")
    #expect(await host.promptCacheStats().entries == 0)
    let next = try await host.complete(model: model, request: request([Self.system, ask], partition: "clear-during-turn", maxTokens: 8))
    #expect(next.cachedPromptTokens == 0, "the partition starts cold after the clear")
    await host.shutdown()
  }

  /// A warming call cancelled around the end of its prefill: llama.cpp may have kept the context
  /// already; the engine must track exactly what llama.cpp holds, and clearing must free it.
  @Test func aCancelledTurnNeverLeavesAnUntrackedKeptContext() async throws {
    guard let home = Self.home else { print("skipped: set ORVLET_ENGINE_TEST_MODEL_HOME"); return }
    var options = EngineOptions()
    options.home = home
    let host = EngineModelHost(governor: EngineGovernor(observeSystem: false), options: options)
    guard let model = await host.models().filter({ $0.kind == "chat" }).first(where: { $0.id.hasPrefix("bartowski/Llama-3.2-1B-Instruct-GGUF/") })?.id else {
      print("skipped: the Llama 3.2 1B GGUF is not in the test home"); return
    }
    _ = try await host.load(model, profile: NativeLoadProfile(context: .tokens(4096), prefillChunk: 2048))
    let long = LocalChatMessage(role: .user, content: String(repeating: "The quick brown fox jumps over the lazy dog. ", count: 180))
    var outcomes: [String] = []
    for (index, delay) in stride(from: 20, through: 185, by: 15).enumerated() {
      let request = self.request([Self.system, long], partition: "race-\(index)")
      let task = Task { try await host.warmPromptCache(model: nil, request) }
      try await Task.sleep(for: .milliseconds(delay))
      task.cancel()
      let result = await task.result
      let state = await host.ggufKeptForTesting()
      outcomes.append("\(delay)ms: \((try? result.get()) != nil ? "warmed" : "failed") tracked \(state.tracked) native \(state.native.map(String.init) ?? "none")")
      #expect(state.tracked == (state.native != nil), "the engine tracks exactly what llama.cpp keeps (\(delay) ms)")
      if state.native != nil {
        #expect(await host.promptCacheStats().entries == 1)
      }
      let cleared = try await host.clearPromptCache(nil)
      #expect(await host.ggufKeptForTesting().native == nil, "clearing frees llama.cpp's kept context")
      if state.native != nil { #expect(cleared.cleared == 1) }
    }
    print("kept-context race: \(outcomes)")
    await host.shutdown()
  }

  @Test func turnsReuseTheKeptContextAndDroppedTurnsAreShiftedIn() async throws {
    guard let home = Self.home else { print("skipped: set ORVLET_ENGINE_TEST_MODEL_HOME"); return }
    var options = EngineOptions()
    options.home = home
    let host = EngineModelHost(governor: EngineGovernor(observeSystem: false), options: options)
    guard let model = await host.models().filter({ $0.kind == "chat" }).first(where: { $0.id.hasPrefix("bartowski/Llama-3.2-1B-Instruct-GGUF/") })?.id else {
      print("skipped: the Llama 3.2 1B GGUF is not in the test home"); return
    }
    _ = try await host.load(model, profile: NativeLoadProfile(context: .tokens(4096)))

    // Turn 1, then turn 2 of the same conversation: the whole first turn (prompt and answer) is reused.
    let turn1 = try await host.complete(model: model, request: request([Self.system, Self.first], partition: "chat-a"))
    #expect(turn1.cachedPromptTokens == 0)
    let history = [Self.system, Self.first, LocalChatMessage(role: .assistant, content: turn1.text), Self.second]
    let turn2 = try await host.complete(model: model, request: request(history, partition: "chat-a"))
    print("rolling: turn 1 \(turn1.promptTokens) prompt tokens; turn 2 reused \(turn2.cachedPromptTokens) of \(turn2.promptTokens)")
    #expect(turn2.cachedPromptTokens >= turn1.promptTokens, "the first turn's prompt (and answer) are reused")
    let stats = await host.promptCacheStats()
    #expect(stats.format == "gguf" && stats.entries == 1 && stats.hits >= 1)

    // The same messages in another partition reuse nothing, and give the same answer (temperature 0).
    let fresh = try await host.complete(model: model, request: request(history, partition: "chat-b"))
    #expect(fresh.cachedPromptTokens == 0, "another partition never reuses chat-a's context")
    #expect(fresh.text == turn2.text, "reuse does not change the answer: \(fresh.text) vs \(turn2.text)")

    // Back in chat-b: drop the first turn. Its later turn is found further back in the kept context
    // and moved to its new position instead of evaluated again.
    let dropped = try await host.complete(model: model, request: request([Self.system, Self.second], partition: "chat-b"))
    print("rolling: dropped first turn, reused \(dropped.cachedPromptTokens) of \(dropped.promptTokens)")
    #expect(dropped.cachedPromptTokens >= 100, "the second turn's tokens were shifted in, not re-read")
    let reference = try await host.complete(model: model, request: request([Self.system, Self.second], partition: "chat-c"))
    #expect(reference.cachedPromptTokens == 0)
    #expect(dropped.text == reference.text, "shifted reuse gives the same answer: \(dropped.text) vs \(reference.text)")

    // Clearing releases the kept context.
    let cleared = try await host.clearPromptCache(nil)
    #expect(cleared.cleared == 1)
    let after = try await host.complete(model: model, request: request([Self.system, Self.second], partition: "chat-c"))
    #expect(after.cachedPromptTokens == 0)
    await host.shutdown()
  }
}
