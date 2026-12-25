// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import Testing
@testable import OrvletEngine

/// Model-card sampling defaults with their sources and a per-model override (specs/engine-model-tuning.md).
@Suite struct EngineModelCardDefaultsRow2304Tests {
  static func card(_ generation: [String: Any]) async throws -> EngineCheckpointDefaults? {
    let directory = FileManager.default.temporaryDirectory.appendingPathComponent("card-\(UUID().uuidString)")
    try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: directory) }
    try JSONSerialization.data(withJSONObject: ["model_type": "qwen3"]).write(to: directory.appendingPathComponent("config.json"))
    try JSONSerialization.data(withJSONObject: generation).write(to: directory.appendingPathComponent("generation_config.json"))
    return await EngineCheckpointDefaults.load(directory: directory)
  }

  static let empty = LocalInferenceRequest(messages: [], tools: [], toolChoice: .none, parallelTools: true)

  @Test func aNonFlintCardIsReadAndEachValueNamesItsSource() async throws {
    let card = try #require(try await Self.card(["do_sample": true, "temperature": 0.6, "top_p": 0.95, "top_k": 20, "repetition_penalty": 1.1]))
    #expect(card.maxTokens == nil && card.alwaysReasons == false)
    var preset = Self.empty
    preset.temperature = 0.2 // the per-model override
    var asked = Self.empty
    asked.sampling.topK = 40
    let report = card.explain(request: asked, afterPreset: { var p = preset; p.sampling.topK = 40; return p }())
    func entry(_ name: String) -> EngineCheckpointDefaults.SourcedValue { report.first { $0.name == name }! }
    #expect(entry("temperature").value == 0.2 && entry("temperature").source == "override")
    #expect(entry("top_k").value == 40 && entry("top_k").source == "request")
    #expect(entry("top_p").value == 0.95 && entry("top_p").source == "model card")
    #expect(entry("repetition_penalty").source == "model card")
    #expect(entry("max_tokens").value == nil && entry("max_tokens").source == "default")
  }

  @Test func theRequestAndTheOverrideBeatTheCardAndAGreedyOrEmptyCardIsIgnored() async throws {
    let card = try #require(try await Self.card(["do_sample": true, "temperature": 0.6, "top_p": 0.9]))
    var request = Self.empty
    request.temperature = 0
    let applied = card.applying(to: request)
    #expect(applied.temperature == 0 && applied.sampling.topP == 0.9)
    #expect(try await Self.card(["do_sample": false, "temperature": 0.6]) == nil)
    #expect(try await Self.card(["bos_token_id": 1]) == nil)
  }
}

/// Row 2304 against real checkpoints on this Mac: Flint (publishes a card) and Qwen3-8B-4bit (publishes none).
@Suite struct EngineModelCardDefaultsRealCheckpointRow2304Tests {
  @Test(.enabled(if: ProcessInfo.processInfo.environment["ORVLET_ENGINE_TEST_FLINT_FOLDER"] != nil
    && ProcessInfo.processInfo.environment["ORVLET_ENGINE_TEST_QWEN_FOLDER"] != nil))
  func realCardsAreReadAndTheOverrideWinsAndRevertsToTheCard() async throws {
    let flint = try #require(ProcessInfo.processInfo.environment["ORVLET_ENGINE_TEST_FLINT_FOLDER"])
    let qwen = try #require(ProcessInfo.processInfo.environment["ORVLET_ENGINE_TEST_QWEN_FOLDER"])
    func host(_ presets: [EngineModelPreset]?) async throws -> (EngineModelHost, String, String) {
      var options = EngineOptions()
      options.home = "/nonexistent"
      options.libraryFolders = [EngineLibraryFolder(id: "flint", path: flint), EngineLibraryFolder(id: "qwen", path: qwen)]
      options.presets = presets
      let host = EngineModelHost(governor: EngineGovernor(observeSystem: false), options: options)
      let models = await host.models(refresh: true)
      func id(_ folder: String) throws -> String {
        try #require(models.first { URL(fileURLWithPath: $0.path).standardizedFileURL.path == URL(fileURLWithPath: folder).standardizedFileURL.path }).id
      }
      return (host, try id(flint), try id(qwen))
    }
    let (plain, flintID, qwenID) = try await host(nil)
    let card = try await plain.samplingDefaults(model: flintID)
    print("FLINT_CARD \(card.map { "\($0.name)=\($0.value.map { String($0) } ?? "nil"):\($0.source)" })")
    func entry(_ list: [EngineCheckpointDefaults.SourcedValue], _ name: String) throws -> EngineCheckpointDefaults.SourcedValue {
      try #require(list.first { $0.name == name })
    }
    #expect(try entry(card, "temperature").source == "model card" && entry(card, "temperature").value == 1.0)
    #expect(try entry(card, "top_p").source == "model card")
    #expect(try entry(card, "reasoning").source == "model card" && entry(card, "reasoning").value == 1)
    let none = try await plain.samplingDefaults(model: qwenID)
    print("QWEN_CARD \(none.map { "\($0.name):\($0.source)" })")
    #expect(none.allSatisfy { $0.source == "default" })
    let preset = try JSONDecoder().decode(EngineModelPreset.self, from: Data("{\"model\":\"\(flintID)\",\"temperature\":0.3}".utf8))
    let (overridden, _, _) = try await host([preset])
    let over = try await overridden.samplingDefaults(model: flintID)
    #expect(try entry(over, "temperature").source == "override" && entry(over, "temperature").value == 0.3)
    #expect(try entry(over, "top_p").source == "model card")
    let (reverted, _, _) = try await host([])
    #expect(try entry(await reverted.samplingDefaults(model: flintID), "temperature").source == "model card")
  }
}
