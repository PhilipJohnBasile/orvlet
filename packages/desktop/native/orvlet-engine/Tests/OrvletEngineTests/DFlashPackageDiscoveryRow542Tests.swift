// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import Testing
@testable import OrvletEngine

/// Row 542: a released DFlash 2 draft package (for example incoai/Qwen3.8-27B-DFlash2) holds only
/// `config.json` and `model.safetensors`; it has no tokenizer because it drafts with its target's.
/// Before this fix the library never listed such a folder, so a load naming it as the draft failed
/// with "The draft model … is no longer in the Library." (specs/dflash2-speculation.md, "Draft slot").
@Suite struct DFlashPackageDiscoveryRow542Tests {
  private func folder(config: String, tokenizer: Bool) throws -> URL {
    let url = FileManager.default.temporaryDirectory.appendingPathComponent("orvlet-row542-" + UUID().uuidString, isDirectory: true)
    try FileManager.default.createDirectory(at: url, withIntermediateDirectories: true)
    try Data(config.utf8).write(to: url.appendingPathComponent("config.json"))
    try Data([1, 2, 3, 4]).write(to: url.appendingPathComponent("model.safetensors"))
    if tokenizer { try Data("{}".utf8).write(to: url.appendingPathComponent("tokenizer.json")) }
    return url
  }

  @Test func aTokenizerlessDFlashPackageIsCompleteAndListed() throws {
    let models = FileManager.default.temporaryDirectory.appendingPathComponent("orvlet-row542-models-" + UUID().uuidString, isDirectory: true)
    try FileManager.default.createDirectory(at: models, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: models) }
    let package = try folder(config: #"{"architectures":["DFlash2DraftModel"],"model_type":"qwen3","dflash_config":{"block_size":8}}"#, tokenizer: false)
    try FileManager.default.moveItem(at: package, to: models.appendingPathComponent("drafter"))
    #expect(HubModelFiles.complete(models.appendingPathComponent("drafter")))
    let home = FileManager.default.temporaryDirectory.appendingPathComponent("orvlet-row542-home-" + UUID().uuidString, isDirectory: true)
    let listed = ModelDiscovery.discover(home: home, orvletModels: models)
    #expect(listed.contains { $0.id == "orvlet/drafter" })
  }

  @Test func otherFoldersStillNeedATokenizer() throws {
    let plain = try folder(config: #"{"architectures":["Qwen3ForCausalLM"],"model_type":"qwen3"}"#, tokenizer: false)
    defer { try? FileManager.default.removeItem(at: plain) }
    #expect(!HubModelFiles.complete(plain))
    let withTokenizer = try folder(config: #"{"architectures":["Qwen3ForCausalLM"],"model_type":"qwen3"}"#, tokenizer: true)
    defer { try? FileManager.default.removeItem(at: withTokenizer) }
    #expect(HubModelFiles.complete(withTokenizer))
  }
}

/// Row 542: Splash's released DFlash 2 targets (for example mlx-community/Qwen3.8-27B-4bit) ship a
/// `vision_config` and a processor, so the library selects the vision loader for them, but DFlash 2
/// captures hidden states from the text implementation. A DFlash 2 draft therefore loads the target
/// through its text implementation. Opt-in: ORVLET_ENGINE_TEST_DFLASH2_TARGET names such a folder
/// (only its metadata is read; nothing is loaded).
@Suite struct DFlashTargetLoaderRow542Tests {
  @Test func aDFlashDraftLoadsAVisionFolderThroughItsTextImplementation() async throws {
    guard let path = ProcessInfo.processInfo.environment["ORVLET_ENGINE_TEST_DFLASH2_TARGET"] else {
      print("skipped: set ORVLET_ENGINE_TEST_DFLASH2_TARGET to a Qwen 3.5 vision-language MLX folder"); return
    }
    let selection = try await LocalMLXModel.inspect(URL(fileURLWithPath: path, isDirectory: true))
    #expect(selection.loader == .vision)
    #expect(try await EngineVisionLoader.effectiveLoader(selection, precision: .float16) == .vision)
    #expect(try await EngineVisionLoader.effectiveLoader(selection, precision: .float16, textOnly: true) == .language)
  }
}
