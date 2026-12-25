// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import Testing
@testable import OrvletEngine

@Suite(.serialized) struct MTPRuntimeModelTests {
  @Test func sidecarHeaderAcceptsOnlyMTPWeights() throws {
    let root = FileManager.default.temporaryDirectory.appendingPathComponent("orvlet-mtp-test-" + UUID().uuidString)
    try FileManager.default.createDirectory(at: root, withIntermediateDirectories: false)
    defer { try? FileManager.default.removeItem(at: root) }

    let sidecar = root.appendingPathComponent("mtp.safetensors")
    try writeSafetensors(sidecar, tensor: "mtp.layers.0.fc.weight")
    try NativeMTPModel.validateSidecarHeader(at: sidecar, size: try fileSize(sidecar))

    let mixed = root.appendingPathComponent("mixed.safetensors")
    try writeSafetensors(mixed, tensor: "model.layers.0.weight")
    #expect(throws: CoreFailure.self) {
      try NativeMTPModel.validateSidecarHeader(at: mixed, size: try fileSize(mixed))
    }
  }

  @Test func factoryStagingExposesOnlyConfigAndTheValidatedSidecar() throws {
    let root = FileManager.default.temporaryDirectory.appendingPathComponent("orvlet-mtp-stage-test-" + UUID().uuidString)
    try FileManager.default.createDirectory(at: root, withIntermediateDirectories: false)
    defer { try? FileManager.default.removeItem(at: root) }

    let config = root.appendingPathComponent("config.json")
    try Data(#"{"model_type":"qwen3_5","mtp_num_hidden_layers":1}"#.utf8).write(to: config)
    let sidecarURL = root.appendingPathComponent("mtp.safetensors")
    try writeSafetensors(sidecarURL, tensor: "mtp.layers.0.fc.weight")
    let targetShard = root.appendingPathComponent("model-00001-of-00001.safetensors")
    try Data([1, 2, 3, 4]).write(to: targetShard)
    let files = [try LocalMLXModel.fileIdentity(config), try LocalMLXModel.fileIdentity(sidecarURL),
      try LocalMLXModel.fileIdentity(targetShard)]
    let selection = LocalMLXModel(directory: root, identity: "fixture", label: "fixture", contextTokens: 512,
      weightsBytes: 8, kvBytesPerToken: 8, files: files, loader: .language,
      loadConfiguration: NativeModelLoadConfiguration(directory: root, label: "fixture", family: "qwen3_5"))

    let staging = try NativeMTPStaging(selection: selection, sidecar: files[1])
    let names = try FileManager.default.contentsOfDirectory(at: staging.directory, includingPropertiesForKeys: nil)
      .map(\.lastPathComponent).sorted()
    #expect(names == ["config.json", "mtp.safetensors"])
    #expect(!FileManager.default.fileExists(atPath: staging.directory.appendingPathComponent("model-00001-of-00001.safetensors").path))
  }

  @Test func textOnlyStagingDropsTheVisionSubConfigForTheTextDrafter() throws {
    let root = FileManager.default.temporaryDirectory.appendingPathComponent("orvlet-mtp-textonly-test-" + UUID().uuidString)
    try FileManager.default.createDirectory(at: root, withIntermediateDirectories: false)
    defer { try? FileManager.default.removeItem(at: root) }

    let config = root.appendingPathComponent("config.json")
    try Data(#"{"model_type":"qwen3_5","vision_config":{"depth":4},"audio_config":{"depth":2},"mtp_num_hidden_layers":1}"#.utf8).write(to: config)
    let sidecarURL = root.appendingPathComponent("mtp.safetensors")
    try writeSafetensors(sidecarURL, tensor: "mtp.layers.0.fc.weight")
    let targetShard = root.appendingPathComponent("model-00001-of-00001.safetensors")
    try Data([1, 2, 3, 4]).write(to: targetShard)
    let files = [try LocalMLXModel.fileIdentity(config), try LocalMLXModel.fileIdentity(sidecarURL),
      try LocalMLXModel.fileIdentity(targetShard)]
    let selection = LocalMLXModel(directory: root, identity: "fixture", label: "fixture", contextTokens: 512,
      weightsBytes: 8, kvBytesPerToken: 8, files: files, loader: .vision,
      loadConfiguration: NativeModelLoadConfiguration(directory: root, label: "fixture", family: "qwen3_5"))

    func staged(_ textOnly: Bool) throws -> [String: Any] {
      let staging = try NativeMTPStaging(selection: selection, sidecar: .file(files[1]), textOnly: textOnly)
      return try #require(try JSONSerialization.jsonObject(
        with: Data(contentsOf: staging.directory.appendingPathComponent("config.json"))) as? [String: Any])
    }
    // A text-only target (rows 2133/2298) must select the text MTP drafter: the shared factory reads
    // a retained vision sub-config as a request for the VLM drafter, which refuses a text target.
    let text = try staged(true)
    #expect(text["vision_config"] == nil && text["audio_config"] == nil)
    let vision = try staged(false)
    #expect(vision["vision_config"] != nil && vision["audio_config"] != nil)
  }

  @Test func targetWeightIndexMustExcludeTheMTPSidecar() throws {
    let root = FileManager.default.temporaryDirectory.appendingPathComponent("orvlet-mtp-index-test-" + UUID().uuidString)
    try FileManager.default.createDirectory(at: root, withIntermediateDirectories: false)
    defer { try? FileManager.default.removeItem(at: root) }

    let config = root.appendingPathComponent("config.json")
    try Data(#"{"model_type":"qwen3_5","mtp_num_hidden_layers":1}"#.utf8).write(to: config)
    let sidecar = root.appendingPathComponent("mtp.safetensors")
    try writeSafetensors(sidecar, tensor: "mtp.layers.0.fc.weight")
    let target = root.appendingPathComponent("model-00001-of-00001.safetensors")
    try Data([1, 2, 3, 4]).write(to: target)
    let index = root.appendingPathComponent("model.safetensors.index.json")
    func writeIndex(_ tensor: String, _ file: String) throws {
      let data = try JSONSerialization.data(withJSONObject: ["weight_map": [tensor: file]])
      try data.write(to: index)
    }
    try writeIndex("model.layers.0.weight", target.lastPathComponent)
    func selection() throws -> LocalMLXModel {
      let files = try [config, sidecar, target, index].map(LocalMLXModel.fileIdentity)
      return LocalMLXModel(directory: root, identity: "fixture", label: "fixture", contextTokens: 512,
        weightsBytes: 8, kvBytesPerToken: 8, files: files, loader: .language,
        loadConfiguration: NativeModelLoadConfiguration(directory: root, label: "fixture", family: "qwen3_5"))
    }
    #expect(NativeMTPModel.targetWeightSelectionExcludesMTP(try selection()))

    try writeIndex("mtp.layers.0.fc.weight", NativeMTPModel.sidecarName)
    #expect(!NativeMTPModel.targetWeightSelectionExcludesMTP(try selection()))
  }

  private func writeSafetensors(_ url: URL, tensor: String) throws {
    let header = try JSONSerialization.data(withJSONObject: [
      tensor: ["dtype": "F16", "shape": [1], "data_offsets": [0, 2]],
    ], options: [.sortedKeys])
    var length = UInt64(header.count).littleEndian
    var bytes = withUnsafeBytes(of: &length) { Data($0) }
    bytes.append(header)
    bytes.append(Data([0, 0]))
    try bytes.write(to: url)
  }

  private func fileSize(_ url: URL) throws -> UInt64 {
    let values = try url.resourceValues(forKeys: [.fileSizeKey])
    return UInt64(try #require(values.fileSize))
  }
}
