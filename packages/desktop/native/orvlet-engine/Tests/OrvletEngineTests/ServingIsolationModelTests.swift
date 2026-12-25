// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import Testing
@testable import OrvletEngine

/// Batched GGUF serving under review (specs/orvlet-engine-serving.md): partition isolation, error
/// isolation, mid-batch cancellation, per-slot grammars, greedy equality with one-at-a-time output,
/// dedicated generation threads and stop sequences. Runs only with `ORVLET_ENGINE_TEST_MODEL_HOME`.
@Suite(.serialized) struct ServingIsolationModelTests {
  init() { MetalLibraryAnchor.register }

  static let home = ProcessInfo.processInfo.environment["ORVLET_ENGINE_TEST_MODEL_HOME"]
  static let ggufModel = "bartowski/Llama-3.2-1B-Instruct-GGUF"

  private func loaded(parallel: Int, context: Int = 4096) async throws -> (EngineModelHost, String)? {
    guard let home = Self.home else { print("skipped: set ORVLET_ENGINE_TEST_MODEL_HOME"); return nil }
    var options = EngineOptions()
    options.home = home
    let host = EngineModelHost(governor: EngineGovernor(observeSystem: false), options: options)
    guard let model = await host.models().filter({ $0.kind == "chat" }).first(where: { $0.id.hasPrefix(Self.ggufModel + "/") })?.id else {
      print("skipped: \(Self.ggufModel) is not in the test home"); return nil
    }
    _ = try await host.load(model, profile: NativeLoadProfile(context: .tokens(context), parallel: parallel > 1 ? parallel : nil))
    return (host, model)
  }

  private func request(_ text: String, system: String? = nil, maxTokens: Int = 24) -> LocalInferenceRequest {
    var messages: [LocalChatMessage] = []
    if let system { messages.append(.init(role: .system, content: system)) }
    messages.append(.init(role: .user, content: text))
    return LocalInferenceRequest(messages: messages, tools: [], toolChoice: .none, parallelTools: false, maxTokens: maxTokens, temperature: 0)
  }

  private func waitUntil(_ host: EngineModelHost, _ condition: @escaping (EngineBatchingStatus) -> Bool) async throws {
    for _ in 0..<1000 {
      if let batching = await host.status().batching, condition(batching) { return }
      try await Task.sleep(for: .milliseconds(5))
    }
    Issue.record("the batcher never reached the expected state")
  }

  static let system = "You are a careful assistant for a hardware store. " + String(repeating: "Always be polite and precise. ", count: 20)

  @Test func cellsAreSharedOnlyWithinOneCallerAndPartition() async throws {
    guard let (host, model) = try await loaded(parallel: 3) else { return }
    // A long-running owner request writes the system prompt.
    let holder = Task { try await host.complete(model: model, request: request("Count from 1 to 60, separated by commas.", system: Self.system, maxTokens: 200)) }
    try await waitUntil(host) { $0.running >= 1 && $0.steps > 3 }
    // Another caller (an API key) with the same prompt shares nothing, and learns nothing.
    let other = try await EngineCallerScope.$current.withValue("key:k1") {
      try await host.complete(model: model, request: request("Name one tool.", system: Self.system))
    }
    #expect(other.cachedPromptTokens == 0, "another caller never shares the owner's cells")
    // The owner with another prompt_cache_key shares nothing either.
    var keyed = request("Name one tool.", system: Self.system)
    keyed.cachePartition = PromptCachePartition(key: "task-b", salt: nil)
    #expect(try await host.complete(model: model, request: keyed).cachedPromptTokens == 0)
    // The owner's own default partition does.
    let same = try await host.complete(model: model, request: request("Name one tool.", system: Self.system))
    #expect(same.cachedPromptTokens >= 32, "the same caller and partition share the system prompt")
    _ = try await holder.value
    await host.shutdown()
  }

  @Test func aFailedDecodeEndsOnlyItsOwnRequest() async throws {
    guard let (host, model) = try await loaded(parallel: 2) else { return }
    var doomed = request("Say hello in five words.", maxTokens: 16)
    doomed.cachePartition = PromptCachePartition(key: "boom", salt: nil)
    #expect(await host.failNextBatchForTesting(partition: doomed.cachePartition.id))
    let failing = Task { try await host.complete(model: model, request: doomed) }
    let healthy = Task { try await host.complete(model: model, request: request("What is 2+2? Answer with one number.", maxTokens: 8)) }
    let survivor = try await healthy.value
    #expect(survivor.text.contains("4"), "the other request completes: \(survivor.text)")
    await #expect(throws: (any Error).self) { _ = try await failing.value }
    // The batcher keeps serving.
    #expect(try await host.complete(model: model, request: request("Name the capital of France in one word.", maxTokens: 8)).text.lowercased().contains("paris"))
    await host.shutdown()
  }

  @Test func aCancelledRequestLeavesTheOthersRunning() async throws {
    guard let (host, model) = try await loaded(parallel: 2) else { return }
    let cancelled = Task { try await host.complete(model: model, request: request("Write a long story about a lighthouse.", maxTokens: 400)) }
    let kept = Task { try await host.complete(model: model, request: request("Count from 1 to 30, separated by commas.", maxTokens: 120)) }
    try await waitUntil(host) { $0.running == 2 }
    try await Task.sleep(for: .milliseconds(100))
    cancelled.cancel()
    let started = ContinuousClock.now
    await #expect(throws: (any Error).self) { _ = try await cancelled.value }
    #expect(started.duration(to: .now) < .seconds(2), "the cancelled request ends promptly")
    let answer = try await kept.value
    #expect(answer.text.contains("30") || answer.finishReason == "length", "the other request continues: \(answer.text)")
    try await waitUntil(host) { $0.running == 0 }
    await host.shutdown()
  }

  @Test func eachSlotFollowsItsOwnGrammar() async throws {
    guard let (host, model) = try await loaded(parallel: 2) else { return }
    var json = request("Give a number of legs for a spider as JSON.", maxTokens: 40)
    json.responseFormat = .jsonSchema(schema: #"{"type":"object","properties":{"legs":{"type":"integer"}},"required":["legs"],"additionalProperties":false}"#)
    var digits = request("Write any number.", maxTokens: 8)
    digits.responseFormat = .regex(pattern: "[0-9]{3}")
    async let first = host.complete(model: model, request: json)
    async let second = host.complete(model: model, request: digits)
    let (object, number) = try await (first, second)
    let parsed = try JSONSerialization.jsonObject(with: Data(object.text.utf8)) as? [String: Any]
    #expect(parsed?["legs"] is NSNumber, "\(object.text)")
    #expect(number.text.range(of: "^[0-9]{3}$", options: .regularExpression) != nil, "\(number.text)")
    #expect((await host.status().batching?.peak ?? 0) >= 2)
    await host.shutdown()
  }

  @Test func greedyBatchedAnswersEqualOneAtATimeAnswers() async throws {
    let prompts = ["Name three fruits.", "What is the boiling point of water in Celsius?", "Spell the word cat backwards."]
    guard let (single, model) = try await loaded(parallel: 1) else { return }
    var alone: [String] = []
    for prompt in prompts { alone.append(try await single.complete(model: model, request: request(prompt, maxTokens: 32)).text) }
    await single.shutdown()
    guard let (batched, _) = try await loaded(parallel: 3) else { return }
    let together = try await withThrowingTaskGroup(of: (Int, String).self) { group in
      for (index, prompt) in prompts.enumerated() {
        group.addTask { (index, try await batched.complete(model: model, request: request(prompt, maxTokens: 32)).text) }
      }
      var results = [String](repeating: "", count: prompts.count)
      for try await (index, text) in group { results[index] = text }
      return results
    }
    print("greedy: one at a time \(alone); batched \(together)")
    #expect(together == alone, "greedy batched output equals one-at-a-time output")
    #expect((await batched.status().batching?.peak ?? 0) >= 2)
    await batched.shutdown()
  }

  @Test func busySlotsNeverStarveTheServer() async throws {
    let slots = 4
    guard let (host, model) = try await loaded(parallel: slots) else { return }
    let tasks = (0..<slots).map { index in
      Task { try await host.complete(model: model, request: request("Write a long story number \(index) about the sea.", maxTokens: 300)) }
    }
    try await waitUntil(host) { $0.running == slots }
    #expect(GGUFThreads.active == slots, "each running request waits on its own dedicated thread")
    for _ in 0..<5 {
      let started = ContinuousClock.now
      _ = await host.status()
      #expect(started.duration(to: .now) < .milliseconds(500), "status answers while every slot is busy")
    }
    let started = ContinuousClock.now
    tasks[0].cancel()
    _ = await tasks[0].result
    #expect(started.duration(to: .now) < .seconds(2), "a disconnect ends its request promptly")
    for task in tasks.dropFirst() { task.cancel() }
    for task in tasks { _ = await task.result }
    try await waitUntil(host) { $0.running == 0 }
    #expect(GGUFThreads.active == 0)
    await host.shutdown()
  }

  @Test func aStopSequenceEndsTheSlot() async throws {
    guard let (host, model) = try await loaded(parallel: 2) else { return }
    var counting = request("Count from 1 to 40, separated by commas. Only the numbers.", maxTokens: 150)
    counting.stop = ["12"]
    let answer = try await host.complete(model: model, request: counting)
    print("stop: \(answer.outputTokens) tokens, \(answer.text.debugDescription)")
    #expect(answer.finishReason == "stop" && answer.stopSequence == "12")
    #expect(!answer.text.contains("12") && answer.outputTokens < 60, "generation ended at the stop, not the limit")
    await host.shutdown()
  }
}
