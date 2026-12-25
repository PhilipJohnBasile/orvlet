// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLXLMCommon
import Testing
@testable import OrvletEngine

@Suite struct ArchitectureModelPatchesTests {
  private func configuration() -> ResolvedModelConfiguration {
    ResolvedModelConfiguration(directory: URL(fileURLWithPath: "/models/local"))
  }

  @Test func appliesPinnedEndMarkersByExactModelType() {
    let cases: [(String, String)] = [
      ("qwen2", "<|im_end|>"),
      ("qwen3", "<|im_end|>"),
      ("qwen3_moe", "<|im_end|>"),
      ("qwen3_5", "<|im_end|>"),
      ("gemma3", "<end_of_turn>"),
      ("gemma3n", "<end_of_turn>"),
      ("gemma4", "<turn|>"),
      ("phi3", "<|end|>"),
    ]

    for (modelType, token) in cases {
      var resolved = configuration()
      ArchitectureModelPatches.apply(to: &resolved, modelType: modelType)
      #expect(resolved.extraEOSTokens == [token])
      #expect(resolved.stopStrings == [token])
    }
  }

  @Test func mergesWithoutReplacingExistingCheckpointValuesAndIsIdempotent() {
    var resolved = configuration()
    resolved.extraEOSTokens = ["<existing-eos>", "<|im_end|>"]
    resolved.stopStrings = ["<custom-stop>"]

    ArchitectureModelPatches.apply(to: &resolved, modelType: " QWEN3 ")
    ArchitectureModelPatches.apply(to: &resolved, modelType: "qwen3")

    #expect(resolved.extraEOSTokens == ["<existing-eos>", "<|im_end|>"])
    #expect(resolved.stopStrings == ["<custom-stop>", "<|im_end|>"])
  }

  @Test func unknownArchitecturePassesThroughUnchanged() {
    var resolved = configuration()
    resolved.extraEOSTokens = ["<existing-eos>"]
    resolved.stopStrings = ["<custom-stop>"]
    let beforeExtraEos = resolved.extraEOSTokens
    let beforeStops = resolved.stopStrings

    ArchitectureModelPatches.apply(to: &resolved, modelType: "future_family")

    #expect(resolved.extraEOSTokens == beforeExtraEos)
    #expect(resolved.stopStrings == beforeStops)
  }

  @Test func productionLoadConfigurationIncludesArchitecturePatch() {
    let load = NativeModelLoadConfiguration(
      directory: URL(fileURLWithPath: "/models/qwen"), label: "local-qwen", family: "qwen3")

    #expect(load.resolved.extraEOSTokens == ["<|im_end|>"])
    #expect(load.resolved.stopStrings == ["<|im_end|>"])
    #expect(load.architecturePatch == ArchitectureModelPatch(modelType: "qwen3", endTokens: ["<|im_end|>"]))
  }

  /// specs/orvlet-engine-architecture-model-patches.md, "Record".
  @Test func recordNamesTheMatchedTypeAndSortedMarkers() {
    var qwen = configuration()
    #expect(ArchitectureModelPatches.apply(to: &qwen, modelType: " Qwen2 ")
      == ArchitectureModelPatch(modelType: "qwen2", endTokens: ["<|im_end|>"]))
    var llama = configuration()
    #expect(ArchitectureModelPatches.apply(to: &llama, modelType: "llama", singleTokens: ["<|eot_id|>", "<|eom_id|>", "<|x|>"])
      == ArchitectureModelPatch(modelType: "llama", endTokens: ["<|eom_id|>", "<|eot_id|>"]))
    var withoutEvidence = configuration()
    #expect(ArchitectureModelPatches.apply(to: &withoutEvidence, modelType: "llama", singleTokens: []) == nil)
    #expect(withoutEvidence.extraEOSTokens.isEmpty && withoutEvidence.stopStrings.isEmpty)
    var unknown = configuration()
    #expect(ArchitectureModelPatches.apply(to: &unknown, modelType: "future_family") == nil)
    #expect(NativeModelLoadConfiguration(directory: URL(fileURLWithPath: "/models/mistral"), label: "m", family: "mistral")
      .architecturePatch == nil)
  }

  @Test func parserDiagnosticsReportOnlyMarkersTheLoadedConfigurationCarries() throws {
    let directory = FileManager.default.temporaryDirectory.appendingPathComponent("patch-record-\(UUID().uuidString)")
    try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: directory) }
    try Data(#"{"model_type":"llama"}"#.utf8).write(to: directory.appendingPathComponent("config.json"))
    let record = ArchitectureModelPatch(modelType: "llama", endTokens: ["<|eom_id|>", "<|eot_id|>"])

    let loaded = ModelConfiguration(directory: directory, extraEOSTokens: ["<|eot_id|>", "</s>"])
    let parsers = EngineParsers.mlx(model: "m", configuration: loaded, directory: directory, supportsTools: true,
      architecturePatch: record)
    #expect(parsers.architecturePatch == ArchitectureModelPatch(modelType: "llama", endTokens: ["<|eot_id|>"]))
    #expect(EngineParsers.mlx(model: "m", configuration: ModelConfiguration(directory: directory), directory: directory,
      supportsTools: true, architecturePatch: record).architecturePatch == nil)
    #expect(EngineParsers.mlx(model: "m", configuration: loaded, directory: directory, supportsTools: true)
      .architecturePatch == nil)

    let json = try #require(try JSONSerialization.jsonObject(with: JSONEncoder().encode(parsers)) as? [String: Any])
    let reported = try #require(json["architecturePatch"] as? [String: Any])
    #expect(reported["modelType"] as? String == "llama")
    #expect(reported["endTokens"] as? [String] == ["<|eot_id|>"])
    let gguf = EngineParsers.gguf(model: "g", description: ["architecture": "qwen2"], supportsTools: false)
    let ggufJSON = try #require(try JSONSerialization.jsonObject(with: JSONEncoder().encode(gguf)) as? [String: Any])
    #expect(ggufJSON["architecturePatch"] == nil, "GGUF loads never carry an MLX patch record")
  }
}
