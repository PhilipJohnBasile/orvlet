// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import Testing
@testable import OrvletEngine

/// Instruct-mode card defaults for Qwen3.8-27B (specs/engine-model-tuning.md, "Instruct-mode card defaults").
@Suite struct EngineCheckpointDefaultsInstructTests {
  static func folder(hidden: Int = 5120, layers: Int = 64, type: String = "qwen3_5") throws -> URL {
    let url = FileManager.default.temporaryDirectory.appendingPathComponent("instruct-" + UUID().uuidString)
    try FileManager.default.createDirectory(at: url, withIntermediateDirectories: true)
    let config = ["model_type": type, "text_config": ["hidden_size": hidden, "num_hidden_layers": layers]] as [String: Any]
    try JSONSerialization.data(withJSONObject: config).write(to: url.appendingPathComponent("config.json"))
    try Data(#"{"do_sample":true,"temperature":1.0,"top_k":20,"top_p":0.95}"#.utf8)
      .write(to: url.appendingPathComponent("generation_config.json"))
    return url
  }

  static func request(thinking: Bool?) -> LocalInferenceRequest {
    var request = LocalInferenceRequest(messages: [], tools: [], toolChoice: .none, parallelTools: true)
    request.thinking = thinking
    return request
  }

  @Test func thinkingOffAppliesTheCardsNonThinkingValues() async throws {
    let defaults = try #require(await EngineCheckpointDefaults.load(directory: Self.folder()))
    let off = defaults.applying(to: Self.request(thinking: false))
    #expect(off.temperature == 0.7 && off.sampling.topP == 0.8 && off.sampling.topK == 20)
    #expect(off.sampling.minP == 0 && off.sampling.presencePenalty == 1.5)
    let on = defaults.applying(to: Self.request(thinking: true))
    #expect(on.temperature == 1.0 && on.sampling.topP == 0.95 && on.sampling.presencePenalty == nil)
    let unset = defaults.applying(to: Self.request(thinking: nil))
    #expect(unset.temperature == 1.0 && unset.sampling.minP == nil)
  }

  @Test func aRequestValueStillWins() async throws {
    let defaults = try #require(await EngineCheckpointDefaults.load(directory: Self.folder()))
    var request = Self.request(thinking: false)
    request.temperature = 0.2
    request.sampling.presencePenalty = 0
    let applied = defaults.applying(to: request)
    #expect(applied.temperature == 0.2 && applied.sampling.presencePenalty == 0 && applied.sampling.topP == 0.8)
  }

  @Test func theAppSeesEachValueWithItsSource() async throws {
    let defaults = try #require(await EngineCheckpointDefaults.load(directory: Self.folder()))
    let empty = Self.request(thinking: nil)
    let rows = defaults.explain(request: empty, afterPreset: empty)
    let off = rows.filter { $0.name.hasPrefix("reasoning off: ") }
    #expect(off.map(\.name) == ["reasoning off: temperature", "reasoning off: top_p", "reasoning off: top_k",
      "reasoning off: min_p", "reasoning off: presence_penalty"])
    #expect(off.map(\.value) == [0.7, 0.8, 20, 0, 1.5])
    #expect(off.allSatisfy { $0.source == "model card" })
  }

  @Test func otherShapesGetNoInstructValues() async throws {
    for url in [try Self.folder(hidden: 4096), try Self.folder(layers: 40), try Self.folder(type: "qwen3")] {
      let defaults = try #require(await EngineCheckpointDefaults.load(directory: url))
      #expect(defaults.instruct == nil)
      #expect(defaults.explain(request: Self.request(thinking: nil), afterPreset: Self.request(thinking: nil))
        .allSatisfy { !$0.name.hasPrefix("reasoning off: ") })
    }
  }
}
