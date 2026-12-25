// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import Testing
@testable import OrvletEngine

/// Row 1457, acceptance bullet 3: a checkpoint of a family with no native port is listed as
/// `unsupported` with a reason that names the family, instead of being left out of the catalog.
/// `mlx-community/Qwen3-TTS-12Hz-0.6B-Base-bf16` (`qwen3_tts`) ships `vocab.json` and `merges.txt`
/// but no `tokenizer.json`, so before this change discovery skipped it silently
/// (specs/orvlet-engine.md, "Models on this Mac").
@Suite struct UnimplementedFamilyCatalogRow1457Tests {
  private func scratch(_ label: String) throws -> URL {
    let url = FileManager.default.temporaryDirectory
      .appendingPathComponent("orvlet-row1457-\(label)-" + UUID().uuidString, isDirectory: true)
    try FileManager.default.createDirectory(at: url, withIntermediateDirectories: true)
    return url
  }

  private func folder(in models: URL, name: String, config: String, files: [String]) throws {
    let url = models.appendingPathComponent(name, isDirectory: true)
    try FileManager.default.createDirectory(at: url, withIntermediateDirectories: true)
    try Data(config.utf8).write(to: url.appendingPathComponent("config.json"))
    try Data([1, 2, 3, 4]).write(to: url.appendingPathComponent("model.safetensors"))
    for file in files { try Data("{}".utf8).write(to: url.appendingPathComponent(file)) }
  }

  private static let tts = #"{"architectures":["Qwen3TTSForConditionalGeneration"],"model_type":"qwen3_tts"}"#
  private static let qwen3 = #"{"architectures":["Qwen3ForCausalLM"],"model_type":"qwen3"}"#

  @Test func aTokenizerlessFolderOfAnUnimplementedFamilyIsListedAsUnsupportedNamingIt() async throws {
    let models = try scratch("models")
    let home = try scratch("home")
    defer {
      try? FileManager.default.removeItem(at: models)
      try? FileManager.default.removeItem(at: home)
    }
    try folder(in: models, name: "Qwen3-TTS-12Hz-0.6B-Base-bf16", config: Self.tts,
      files: ["vocab.json", "merges.txt", "tokenizer_config.json"])
    // A supported family without a tokenizer stays unlisted, as before.
    try folder(in: models, name: "qwen3-no-tokenizer", config: Self.qwen3, files: ["vocab.json"])
    // Incomplete weights are never listed: the index names a shard that is not present.
    try folder(in: models, name: "tts-partial", config: Self.tts, files: [])
    let partial = models.appendingPathComponent("tts-partial")
    try FileManager.default.removeItem(at: partial.appendingPathComponent("model.safetensors"))
    try Data(#"{"weight_map":{"a":"model-00001-of-00002.safetensors"}}"#.utf8)
      .write(to: partial.appendingPathComponent("model.safetensors.index.json"))

    #expect(HubModelFiles.weightsOnly(models.appendingPathComponent("Qwen3-TTS-12Hz-0.6B-Base-bf16")))
    #expect(!HubModelFiles.complete(models.appendingPathComponent("Qwen3-TTS-12Hz-0.6B-Base-bf16")))
    #expect(!HubModelFiles.weightsOnly(partial))

    let entries = await ModelDiscovery.assess(ModelDiscovery.discover(home: home, orvletModels: models))
    let tts = try #require(entries.first { $0.id == "orvlet/Qwen3-TTS-12Hz-0.6B-Base-bf16" })
    #expect(tts.kind == "unsupported")
    #expect(tts.readiness.contains("'qwen3_tts'"))
    #expect(tts.readiness.contains("does not yet implement"))
    #expect(!entries.contains { $0.id == "orvlet/qwen3-no-tokenizer" })
    #expect(!entries.contains { $0.id == "orvlet/tts-partial" })
  }

  @Test func theHuggingFaceCacheListsAnUnimplementedFamilySnapshot() async throws {
    let home = try scratch("hf-home")
    defer { try? FileManager.default.removeItem(at: home) }
    let repository = home.appendingPathComponent(
      ".cache/huggingface/hub/models--mlx-community--Qwen3-TTS-12Hz-0.6B-Base-bf16", isDirectory: true)
    let snapshots = repository.appendingPathComponent("snapshots", isDirectory: true)
    try FileManager.default.createDirectory(at: snapshots, withIntermediateDirectories: true)
    try folder(in: snapshots, name: "0123456789abcdef0123456789abcdef01234567", config: Self.tts,
      files: ["vocab.json", "merges.txt"])
    let entries = await ModelDiscovery.assess(ModelDiscovery.discover(home: home, orvletModels: nil))
    let tts = try #require(entries.first { $0.id == "mlx-community/Qwen3-TTS-12Hz-0.6B-Base-bf16" })
    #expect(tts.kind == "unsupported")
    #expect(tts.readiness.contains("'qwen3_tts'"))
    // The Hub install lookup is unchanged: a tokenizer-less snapshot is not an installed model.
    #expect(HubModelFiles.snapshot(in: repository) == nil)
  }

  @Test func libraryFoldersListItAndStillScanInsideIt() throws {
    let root = try scratch("library")
    defer { try? FileManager.default.removeItem(at: root) }
    try folder(in: root, name: "tts", config: Self.tts, files: ["vocab.json"])
    try folder(in: root.appendingPathComponent("tts"), name: "nested", config: Self.qwen3, files: ["tokenizer.json"])
    let scan = EngineLibraryDiscovery.scan(existing: [],
      folders: [EngineLibraryFolder(id: "f1", path: root.path)])
    #expect(scan.entries.contains { $0.path.hasSuffix("/tts") })
    #expect(scan.entries.contains { $0.path.hasSuffix("/tts/nested") })
  }
}
