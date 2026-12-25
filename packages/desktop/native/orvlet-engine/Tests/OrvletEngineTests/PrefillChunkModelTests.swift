// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import Testing
@testable import OrvletEngine

/// The prefill chunk load setting (specs/orvlet-engine-runtime-parity.md, "Prefill chunk"). The model
/// tests run only with `ORVLET_ENGINE_TEST_MODEL_HOME`.
@Suite(.serialized) struct PrefillChunkModelTests {
  init() { MetalLibraryAnchor.register }

  static let home = ProcessInfo.processInfo.environment["ORVLET_ENGINE_TEST_MODEL_HOME"]

  @Test func theSettingIsValidatedEverywhere() throws {
    func params(_ json: String) throws -> EngineControl.Params { try JSONDecoder().decode(EngineControl.Params.self, from: Data(json.utf8)) }
    #expect(try EngineControl.loadProfile(params(#"{"prefillChunk":256}"#)).prefillChunk == 256)
    for bad in [#"{"prefillChunk":16}"#, #"{"prefillChunk":100}"#, #"{"prefillChunk":4096}"#] {
      #expect(throws: CoreFailure.self, "\(bad)") { try EngineControl.loadProfile(params(bad)) }
    }
    var preset = EngineModelPreset(model: "m")
    preset.prefillChunk = 1024
    #expect(preset.problem == nil && preset.profile.prefillChunk == 1024)
    preset.prefillChunk = 1000
    #expect(preset.problem != nil)
    #expect(try EngineBenchCommand.parse(["--model", "m", "--prefill-chunk", "128"]).prefillChunk == 128)
    #expect(EnginePrefillChunk.$current.withValue(96) { NativePromptBoundary.prefill.stepSize } == 96)
    #expect(NativePromptBoundary.prefill.stepSize == nil)
  }

  /// Streams one request and counts its prompt progress reports (one per prefill forward).
  private func progressReports(_ host: EngineModelHost, _ model: String, prompt: String) async throws -> (reports: Int, text: String) {
    var request = LocalInferenceRequest(messages: [.init(role: .user, content: prompt)], tools: [], toolChoice: .none,
      parallelTools: false, maxTokens: 8, temperature: 0)
    request.returnProgress = true
    request.cachePartition = PromptCachePartition(key: UUID().uuidString, salt: nil)
    var reports = 0, text = ""
    for try await event in try await host.stream(model: model, request: request).events {
      switch event {
      case .promptProgress(let progress) where progress.processed < progress.total: reports += 1
      case .completion(let completion): text = completion.text
      default: break
      }
    }
    return (reports, text)
  }

  @Test func chunksChangeHowManyForwardsAPromptTakes() async throws {
    guard let home = Self.home else { print("skipped: set ORVLET_ENGINE_TEST_MODEL_HOME"); return }
    var options = EngineOptions()
    options.home = home
    let host = EngineModelHost(governor: EngineGovernor(observeSystem: false), options: options)
    let prompt = "Read this and answer with one word, the animal named: " + String(repeating: "The quick brown fox jumps over the lazy dog. ", count: 60)
    var ran = false
    for repository in ["mlx-community/Qwen3-0.6B-4bit", "bartowski/Llama-3.2-1B-Instruct-GGUF"] {
      guard let model = await host.models().first(where: { $0.kind == "chat" && ($0.id == repository || $0.id.hasPrefix(repository + "/")) })?.id else {
        print("skipped: \(repository) is not in the test home"); continue
      }
      ran = true
      var counts: [Int: Int] = [:]
      for chunk in [64, 1024] {
        let status = try await host.load(model, profile: NativeLoadProfile(context: .tokens(4096), prefillChunk: chunk))
        #expect(status.model?.prefillChunk == chunk)
        let (reports, text) = try await progressReports(host, model, prompt: prompt + (repository.hasPrefix("mlx") ? " /no_think" : ""))
        counts[chunk] = reports
        print("prefill chunk \(repository) \(chunk): \(reports) intermediate progress reports, answer \(text.debugDescription)")
        var settings = EngineBenchmark.Settings()
        settings.promptTokens = 1024; settings.maxTokens = 8; settings.runs = 2
        let receipt = try await EngineBenchmark.run(host: host, model: model, settings: settings)
        #expect(receipt.model.prefillChunk == chunk)
        print("prefill chunk \(repository) \(chunk): prompt \(Int(receipt.summary.medianPromptTokensPerSecond ?? 0)) tok/s, first token \(Int(receipt.summary.medianTimeToFirstTokenMs)) ms")
      }
      #expect((counts[64] ?? 0) >= 8, "a 600-token prompt takes many 64-token forwards")
      #expect((counts[1024] ?? 99) <= 1, "and one 1024-token forward")
    }
    if !ran { print("skipped: no model") }
    await host.shutdown()
  }
}
