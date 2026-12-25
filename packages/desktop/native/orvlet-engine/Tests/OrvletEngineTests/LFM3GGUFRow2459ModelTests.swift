// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import Testing
@testable import OrvletEngine

/// LFM3 (short-convolution + attention hybrid) through the production GGUF bridge (row 2459). Opt-in:
/// `ORVLET_ENGINE_TEST_MODEL_HOME` names a folder holding `LFM3-1.7B-Q8_0.gguf`; the tests skip without
/// it, or fail when `ORVLET_ENGINE_TEST_REQUIRE_MODELS=1`. Nothing is downloaded.
///
/// Token-for-token agreement with llama.cpp itself is measured by `scripts/family-eval/raw-parity.mjs`
/// (it needs a `llama-server` built from the pinned source); these tests hold the two engine properties
/// that measurement rests on: a raw completion reports its token log-probabilities, and a greedy reply
/// does not depend on the requests answered before it.
@Suite(.serialized) struct LFM3GGUFRow2459ModelTests {
  init() { MetalLibraryAnchor.register }

  static let file = "LFM3-1.7B-Q8_0.gguf"
  /// The rendered single-user-turn prompt of the checkpoint's template with thinking on (it opens the reasoning block).
  static func prompt(_ question: String) -> String { "<|startoftext|><|im_start|>user\n\(question)<|im_end|>\n<|im_start|>assistant\n<think>" }

  static func raw(_ model: NativeGGUFModel, _ prompt: String, logprobs: Int? = nil, maxTokens: Int = 24) async throws -> LocalChatCompletion {
    var request = LocalInferenceRequest(messages: [.init(role: .user, content: "raw")], tools: [], toolChoice: .none,
      parallelTools: false, maxTokens: maxTokens, temperature: 0)
    request.rawPrompt = prompt
    request.logprobs = logprobs
    return try await NativeAPIGeneration.generate(model: model, request: request, contextLimit: 4096, onSnapshot: { _ in })
  }

  static func model() async throws -> NativeGGUFModel? {
    guard let selected = try await NativeGGUFSelfSpeculationV153Row1224ModelTests.model(named: file) else { return nil }
    return try await NativeGGUFSelfSpeculationV153Row1224ModelTests.load(selected, mtp: false)
  }

  /// The raw-prompt branch of `lab_gguf_generate_chat` once passed no log-probability callback, so
  /// `/v1/completions` with `logprobs` answered with an empty list on every GGUF model.
  @Test func aRawCompletionReportsOneLogprobEntryPerGeneratedToken() async throws {
    guard let model = try await Self.model() else { return }
    let reply = try await Self.raw(model, Self.prompt("List the first ten prime numbers separated by commas."), logprobs: 3)
    let entries = try #require(reply.logprobs)
    #expect(reply.outputTokens > 0)
    #expect(entries.count == reply.outputTokens, "one entry per generated token")
    #expect(entries.allSatisfy { $0.top.count == 3 }, "the requested number of alternatives")
    // Greedy: every emitted token is the most likely one, and the entries spell the reply.
    #expect(entries.allSatisfy { $0.top.first?.bytes == $0.bytes && $0.top.first?.logprob == $0.logprob })
    #expect(entries.allSatisfy { $0.logprob <= 0 && $0.logprob.isFinite })
    // The entries spell the reply (a special token has bytes but may add no reply text).
    #expect(String(decoding: entries.flatMap(\.bytes), as: UTF8.self).contains(reply.text.prefix(12)))
    // Asking for log-probabilities does not change what is generated.
    let plain = try await Self.raw(model, Self.prompt("List the first ten prime numbers separated by commas."))
    #expect(plain.logprobs == nil)
    #expect(plain.text == reply.text)
  }

  /// The file publishes `general.sampling.penalty_repeat` 1.1, `top_k` 50 and `temp` 0.1; llama.cpp applies them to a
  /// request that leaves them out, and so does the engine's preset step (model-card defaults). A raw completion and an
  /// explicit value are left alone.
  @Test func theFilesOwnSamplingDefaultsReachAChatRequest() async throws {
    guard try await NativeGGUFSelfSpeculationV153Row1224ModelTests.model(named: Self.file) != nil,
      let home = ProcessInfo.processInfo.environment["ORVLET_ENGINE_TEST_MODEL_HOME"] else { return }
    var options = EngineOptions()
    options.home = "/nonexistent"
    options.libraryFolders = [EngineLibraryFolder(id: "lfm3", path: home)]
    let host = EngineModelHost(governor: EngineGovernor(observeSystem: false), options: options)
    let listed = await host.models(refresh: true)
    let id = try #require(listed.first(where: { URL(fileURLWithPath: $0.path).lastPathComponent == Self.file })).id
    let report = try await host.samplingDefaults(model: id)
    func entry(_ name: String) -> EngineCheckpointDefaults.SourcedValue? { report.first { $0.name == name } }
    #expect(entry("repetition_penalty")?.source == "model card" && entry("repetition_penalty")?.value == Double(Float(1.1)))
    #expect(entry("top_k")?.value == 50 && entry("temperature")?.value == Double(Float(0.1)))
    var chat = LocalInferenceRequest(messages: [.init(role: .user, content: "hello")], tools: [], toolChoice: .none, parallelTools: false, maxTokens: 8, temperature: 0)
    #expect(try await host.resolvePreset(id, chat).request.sampling.repetitionPenalty == Double(Float(1.1)))
    #expect(try await host.resolvePreset(id, chat).request.temperature == 0)
    chat.sampling.repetitionPenalty = 1
    #expect(try await host.resolvePreset(id, chat).request.sampling.repetitionPenalty == 1)
    var raw = chat
    raw.sampling.repetitionPenalty = nil
    raw.rawPrompt = Self.prompt("hello")
    #expect(try await host.resolvePreset(id, raw).request.sampling.repetitionPenalty == nil)
  }

  /// The penalty is what separated the engine from llama.cpp: on this prompt it changes the greedy reply.
  @Test func theRepetitionPenaltyChangesTheGreedyReply() async throws {
    guard let model = try await Self.model() else { return }
    let prompt = Self.prompt("Write a Python function that returns the n-th Fibonacci number iteratively.")
    var request = LocalInferenceRequest(messages: [.init(role: .user, content: "raw")], tools: [], toolChoice: .none,
      parallelTools: false, maxTokens: 48, temperature: 0)
    request.rawPrompt = prompt
    let plain = try await NativeAPIGeneration.generate(model: model, request: request, contextLimit: 4096, onSnapshot: { _ in })
    request.sampling.repetitionPenalty = Double(Float(1.1))
    let penalized = try await NativeAPIGeneration.generate(model: model, request: request, contextLimit: 4096, onSnapshot: { _ in })
    #expect(plain.text != penalized.text)
    #expect(plain.text.hasPrefix("We need to write a Python function") && penalized.text.hasPrefix("We need to write a Python function"))
  }

  /// LFM3 keeps a short-convolution state per sequence beside its attention cache. Each request gets a
  /// fresh context, so a greedy reply must be the same whatever was answered before it.
  @Test func aGreedyReplyDoesNotDependOnEarlierRequests() async throws {
    guard let model = try await Self.model() else { return }
    let first = Self.prompt("Write a haiku about the ocean."), other = Self.prompt("What is 17 multiplied by 23? Show the arithmetic.")
    let alone = try await Self.raw(model, first, logprobs: 1, maxTokens: 32)
    _ = try await Self.raw(model, other, maxTokens: 32)
    let after = try await Self.raw(model, first, logprobs: 1, maxTokens: 32)
    #expect(after.text == alone.text)
    #expect(after.logprobs?.map(\.bytes) == alone.logprobs?.map(\.bytes), "the same tokens")
    #expect(after.logprobs?.map(\.logprob) == alone.logprobs?.map(\.logprob), "bit-identical scores: no state carried over")
  }
}
