// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import Testing
@testable import OrvletEngine

/// GGUF context shift (specs/orvlet-engine-context-shift.md). Runs only with
/// `ORVLET_ENGINE_TEST_MODEL_HOME` (the Llama 3.2 1B GGUF and Qwen3-0.6B-4bit MLX).
@Suite(.serialized) struct ContextShiftModelTests {
  init() { MetalLibraryAnchor.register }

  static let home = ProcessInfo.processInfo.environment["ORVLET_ENGINE_TEST_MODEL_HOME"]

  private func host() -> EngineModelHost? {
    guard let home = Self.home else { return nil }
    var options = EngineOptions()
    options.home = home
    return EngineModelHost(governor: EngineGovernor(observeSystem: false), options: options)
  }

  private func id(_ host: EngineModelHost, _ repository: String) async -> String? {
    await host.models().filter { $0.kind == "chat" }.first { $0.id == repository || $0.id.hasPrefix(repository + "/") }?.id
  }

  private func request(_ text: String, maxTokens: Int, nKeep: Int? = nil) -> LocalInferenceRequest {
    var request = LocalInferenceRequest(messages: [.init(role: .user, content: text)], tools: [], toolChoice: .none,
      parallelTools: false, maxTokens: maxTokens, temperature: 0)
    request.nKeep = nKeep
    return request
  }

  static let story = "Write a very long story about a lighthouse keeper and the sea, with many chapters."
  static let longPrompt = "Here is a list. " + String(repeating: "The red fox runs across the wide green field. ", count: 90)
    + "Question: what animal runs across the field? Answer in one word."

  @Test func generationContinuesPastTheContextAndLongPromptsAreTruncated() async throws {
    guard let host = host(), let model = await id(host, "bartowski/Llama-3.2-1B-Instruct-GGUF") else {
      print("skipped: set ORVLET_ENGINE_TEST_MODEL_HOME with the Llama 3.2 1B GGUF"); return
    }
    // Without context shift: generation stops at the context and a long prompt is refused.
    _ = try await host.load(model, profile: NativeLoadProfile(context: .tokens(512)))
    let bounded = try await host.complete(model: model, request: request(Self.story, maxTokens: 700))
    #expect(bounded.promptTokens + bounded.outputTokens <= 512 && bounded.contextShift == nil)
    await #expect(throws: (any Error).self) { _ = try await host.complete(model: model, request: request(Self.longPrompt, maxTokens: 16)) }

    let status = try await host.load(model, profile: NativeLoadProfile(context: .tokens(512), contextShift: true))
    #expect(status.model?.contextShift == true)
    let long = try await host.complete(model: model, request: request(Self.story, maxTokens: 700))
    let shift = try #require(long.contextShift)
    print("context shift: \(long.promptTokens) prompt + \(long.outputTokens) output tokens, \(shift.shifts) shifts, \(shift.discarded) discarded; tail \(String(long.text.suffix(160)).debugDescription)")
    #expect(long.outputTokens > 512 && shift.shifts >= 1 && shift.discarded > 0, "generation continued past the context by shifting")
    #expect(long.outputTokens <= 700)

    let truncated = try await host.complete(model: model, request: request(Self.longPrompt, maxTokens: 16))
    print("truncation: \(truncated.contextShift.map { "\($0.truncated)" } ?? "none") prompt tokens dropped; answer \(truncated.text.debugDescription)")
    #expect((truncated.contextShift?.truncated ?? 0) > 0 && truncated.promptTokens < 512)
    #expect(truncated.text.lowercased().contains("fox"), "the kept end of the prompt still answers: \(truncated.text)")
    // n_keep -1 keeps the whole prompt, so a prompt that does not fit is refused.
    await #expect(throws: (any Error).self) { _ = try await host.complete(model: model, request: request(Self.longPrompt, maxTokens: 16, nKeep: -1)) }

    // A batched load shifts each request's own sequence.
    _ = try await host.load(model, profile: NativeLoadProfile(context: .tokens(512), parallel: 2, contextShift: true))
    async let first = host.complete(model: model, request: request(Self.story, maxTokens: 600))
    async let second = host.complete(model: model, request: request("Count from 1 to 400, separated by commas.", maxTokens: 600))
    let (a, b) = try await (first, second)
    print("batched shift: \(a.outputTokens)/\(a.contextShift?.shifts ?? 0) and \(b.outputTokens)/\(b.contextShift?.shifts ?? 0)")
    #expect(a.outputTokens > 512 && (a.contextShift?.shifts ?? 0) >= 1)
    #expect((b.contextShift?.shifts ?? 0) >= 1 || b.promptTokens + b.outputTokens <= 512)
    await host.shutdown()
  }

  static let password = "The secret password is BLUE-HERON-42. Answer questions about the password with the password only."

  private func withSystem(_ text: String, maxTokens: Int, nKeep: Int? = nil) -> LocalInferenceRequest {
    var request = LocalInferenceRequest(messages: [.init(role: .system, content: Self.password), .init(role: .user, content: text)],
      tools: [], toolChoice: .none, parallelTools: false, maxTokens: maxTokens, temperature: 0)
    request.nKeep = nKeep
    return request
  }

  @Test func theSystemPromptSurvivesTruncationByDefaultAndAPromptThatFillsTheContextIsRefused() async throws {
    guard let host = host(), let model = await id(host, "bartowski/Llama-3.2-1B-Instruct-GGUF") else {
      print("skipped: set ORVLET_ENGINE_TEST_MODEL_HOME with the Llama 3.2 1B GGUF"); return
    }
    _ = try await host.load(model, profile: NativeLoadProfile(context: .tokens(512), contextShift: true))
    let question = "Notes: " + String(repeating: "The tide came in and went out again. ", count: 90) + "What is the secret password?"
    // Default: the system prompt is kept through truncation.
    let kept = try await host.complete(model: model, request: withSystem(question, maxTokens: 16))
    print("default keep: truncated \(kept.contextShift?.truncated ?? 0); answer \(kept.text.debugDescription)")
    #expect((kept.contextShift?.truncated ?? 0) > 0)
    #expect(kept.text.contains("BLUE-HERON-42"), "the system prompt survived: \(kept.text)")
    // An explicit n_keep of 0 is llama.cpp's behaviour: the instructions go.
    let dropped = try await host.complete(model: model, request: withSystem(question, maxTokens: 16, nKeep: 0))
    print("n_keep 0: answer \(dropped.text.debugDescription)")
    #expect(!dropped.text.contains("BLUE-HERON-42"), "n_keep 0 drops the system prompt, as asked")
    // A system prompt that leaves no room is refused rather than dropped.
    let huge = LocalInferenceRequest(messages: [
      .init(role: .system, content: Self.password + " " + String(repeating: "Remember this rule carefully. ", count: 90)),
      .init(role: .user, content: question)], tools: [], toolChoice: .none, parallelTools: false, maxTokens: 16, temperature: 0)
    do {
      _ = try await host.complete(model: model, request: huge)
      Issue.record("a system prompt that fills the context must be refused")
    } catch {
      let message = LocalModelServer.message(for: error)
      #expect(message.contains("system prompt and tools fill"), "\(message)")
    }
    // During generation too: a long answer shifts, keeping the system prompt.
    let story = try await host.complete(model: model, request: withSystem("Write a very long story about the sea.", maxTokens: 600))
    #expect((story.contextShift?.shifts ?? 0) >= 1)
    await host.shutdown()
  }

  @Test func settingsAreValidatedAndMLXRefusesContextShift() async throws {
    func params(_ json: String) throws -> EngineControl.Params { try JSONDecoder().decode(EngineControl.Params.self, from: Data(json.utf8)) }
    #expect(try EngineControl.loadProfile(params(#"{"contextShift":true}"#)).contextShift == true)
    #expect(try EngineControl.loadProfile(params(#"{"contextShift":false}"#)).contextShift == nil)
    let parsed = try LocalAPIRequest(body: Data(#"{"model":"m","messages":[{"role":"user","content":"hi"}],"n_keep":-1}"#.utf8), anthropic: false)
    #expect(parsed.inference.nKeep == -1)
    #expect(throws: (any Error).self) {
      _ = try LocalAPIRequest(body: Data(#"{"model":"m","messages":[{"role":"user","content":"hi"}],"n_keep":-2}"#.utf8), anthropic: false)
    }
    guard let host = host(), let model = await id(host, "mlx-community/Qwen3-0.6B-4bit") else {
      print("skipped: set ORVLET_ENGINE_TEST_MODEL_HOME with Qwen3-0.6B-4bit"); return
    }
    await #expect(throws: CoreFailure.self) { _ = try await host.load(model, profile: NativeLoadProfile(contextShift: true)) }
    await host.shutdown()
  }
}
