// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import MLXLLM
import MLXLMCommon
import MLXNN
import Testing
@testable import OrvletEngine

/// Trained adapters as a load setting and the GGUF quantize command (specs/train-and-export.md).
/// The model here is a tiny randomly initialized Qwen3 built in memory, so no model files are needed.
@Suite(.serialized) struct AdapterTests {
  init() { MetalLibraryAnchor.register }
  static let tinyQwen3 = Data(#"""
    {"model_type":"qwen3","hidden_size":64,"num_hidden_layers":2,"intermediate_size":128,
     "num_attention_heads":2,"num_key_value_heads":1,"head_dim":32,"rms_norm_eps":1e-6,"vocab_size":96,
     "rope_theta":10000,"tie_word_embeddings":true,"max_position_embeddings":512}
    """#.utf8)

  private func tinyModel() async throws -> any LanguageModel {
    let model = try await LLMTypeRegistry.shared.createModel(configuration: Self.tinyQwen3, modelType: "qwen3")
    eval(model)
    return model
  }

  private func folder() throws -> URL {
    let url = FileManager.default.temporaryDirectory.appendingPathComponent("orvlet-adapters-\(UUID().uuidString)", isDirectory: true)
    try FileManager.default.createDirectory(at: url, withIntermediateDirectories: true)
    return url
  }

  /// Writes an adapter the way the trainer and Main do: mlx-lm's weights and config, then Orvlet's record.
  @discardableResult
  private func writeAdapter(root: URL, id: String, baseModel: String = "orvlet/tiny", numLayers: Int = 2, rank: Int = 4,
    fineTuneType: String = "lora", corruptAfterRecord: Bool = false) async throws -> URL {
    let directory = root.appendingPathComponent(id, isDirectory: true)
    try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
    // Trainable LoRA parameters of the right shapes, with a non-zero B so the adapter changes outputs.
    let source = try await tinyModel()
    let container = try LoRAContainer.from(model: source,
      configuration: LoRAConfiguration(numLayers: numLayers < 0 ? 2 : min(numLayers, 2), loraParameters: .init(rank: rank, scale: 10)))
    var arrays: [String: MLXArray] = [:]
    for (key, value) in container.parameters.flattened() {
      arrays[key] = key.hasSuffix("lora_b") ? MLXRandom.normal(value.shape) * 0.5 : value
    }
    let weights = directory.appendingPathComponent("adapters.safetensors")
    try MLX.save(arrays: arrays, url: weights)
    let configuration: [String: Any] = [
      "fine_tune_type": fineTuneType, "num_layers": numLayers,
      "lora_parameters": ["rank": rank, "scale": 10.0, "dropout": 0.05], "model": "/elsewhere/tiny", "iters": 6,
    ]
    try JSONSerialization.data(withJSONObject: configuration).write(to: directory.appendingPathComponent("adapter_config.json"))
    let record: [String: Any] = [
      "format": "orvlet.adapter", "version": 1, "id": id, "baseModel": baseModel,
      "adapterSHA256": try EngineResolvedAdapter.sha256(weights),
    ]
    try JSONSerialization.data(withJSONObject: record).write(to: directory.appendingPathComponent(".orvlet-adapter.json"))
    if corruptAfterRecord {
      let handle = try FileHandle(forWritingTo: weights)
      try handle.seekToEnd()
      try handle.write(contentsOf: Data([0]))
      try handle.close()
    }
    return directory
  }

  private func logits(_ model: any LanguageModel) -> MLXArray {
    let output = model(MLXArray([Int32(1), 5, 9, 17])[.newAxis, .ellipsis], cache: nil)
    eval(output)
    return output
  }

  @Test func resolveChecksIdFolderRecordTypeAndChecksum() async throws {
    let root = try folder()
    defer { try? FileManager.default.removeItem(at: root) }
    try await writeAdapter(root: root, id: "codeword-1")
    let adapter = try EngineResolvedAdapter.resolve("codeword-1", adaptersDirectory: root.path)
    #expect(adapter.baseModel == "orvlet/tiny" && adapter.rank == 4 && adapter.numLayers == 2 && adapter.fineTuneType == .lora)

    #expect(throws: CoreFailure.self) { try EngineResolvedAdapter.resolve("../escape", adaptersDirectory: root.path) }
    #expect(throws: CoreFailure.self) { try EngineResolvedAdapter.resolve("Upper", adaptersDirectory: root.path) }
    #expect(throws: CoreFailure.self) { try EngineResolvedAdapter.resolve("missing", adaptersDirectory: root.path) }
    #expect(throws: CoreFailure.self) { try EngineResolvedAdapter.resolve("codeword-1", adaptersDirectory: nil) }

    // A folder that is a symbolic link to somewhere else is not in the adapters folder.
    let outside = try folder()
    defer { try? FileManager.default.removeItem(at: outside) }
    try await writeAdapter(root: outside, id: "elsewhere")
    try FileManager.default.createSymbolicLink(at: root.appendingPathComponent("linked"),
      withDestinationURL: outside.appendingPathComponent("elsewhere"))
    #expect(throws: CoreFailure.self) { try EngineResolvedAdapter.resolve("linked", adaptersDirectory: root.path) }

    // Changed weights, a full fine-tune and a missing record are refused.
    try await writeAdapter(root: root, id: "changed", corruptAfterRecord: true)
    #expect(throws: CoreFailure.self) { try EngineResolvedAdapter.resolve("changed", adaptersDirectory: root.path) }
    try await writeAdapter(root: root, id: "full", fineTuneType: "full")
    #expect(throws: CoreFailure.self) { try EngineResolvedAdapter.resolve("full", adaptersDirectory: root.path) }
    let unrecorded = try await writeAdapter(root: root, id: "training")
    try FileManager.default.removeItem(at: unrecorded.appendingPathComponent(".orvlet-adapter.json"))
    #expect(throws: CoreFailure.self) { try EngineResolvedAdapter.resolve("training", adaptersDirectory: root.path) }
  }

  @Test func applyingAnAdapterLoadsItsWeightsAndChangesTheOutput() async throws {
    let root = try folder()
    defer { try? FileManager.default.removeItem(at: root) }
    let directory = try await writeAdapter(root: root, id: "codeword-2")
    let adapter = try EngineResolvedAdapter.resolve("codeword-2", adaptersDirectory: root.path)

    let model = try await tinyModel()
    let before = logits(model)
    try adapter.apply(to: model)
    let after = logits(model)
    #expect(before.shape == after.shape)
    #expect(abs(before - after).max().item(Float.self) > 1e-4, "a non-zero adapter changes the logits")

    // The model now holds exactly the adapter's weights.
    let saved = try MLX.loadArrays(url: directory.appendingPathComponent("adapters.safetensors"))
    let parameters = Dictionary(uniqueKeysWithValues: model.parameters().flattened())
    for (key, value) in saved {
      let loaded = try #require(parameters[key], "\(key) is in the model")
      #expect(allClose(loaded, value).item(Bool.self), "\(key) matches")
    }
    // mlx-lm's num_layers -1 means every layer.
    try await writeAdapter(root: root, id: "all-layers", numLayers: -1)
    let everyLayer = try await tinyModel()
    try EngineResolvedAdapter.resolve("all-layers", adaptersDirectory: root.path).apply(to: everyLayer)
  }

  @Test func anAdapterForAnotherShapeIsRefused() async throws {
    let root = try folder()
    defer { try? FileManager.default.removeItem(at: root) }
    try await writeAdapter(root: root, id: "too-deep", numLayers: 3)
    let shallow = try await tinyModel()
    #expect(throws: CoreFailure.self) {
      try EngineResolvedAdapter.resolve("too-deep", adaptersDirectory: root.path).apply(to: shallow)
    }
    // Weights of rank 4 under a config that says rank 8 do not fit the layers the config builds.
    let directory = try await writeAdapter(root: root, id: "wrong-rank")
    let config = directory.appendingPathComponent("adapter_config.json")
    let text = try String(contentsOf: config, encoding: .utf8).replacingOccurrences(of: "\"rank\":4", with: "\"rank\":8")
    try text.write(to: config, atomically: true, encoding: .utf8)
    let other = try await tinyModel()
    #expect(throws: CoreFailure.self) {
      try EngineResolvedAdapter.resolve("wrong-rank", adaptersDirectory: root.path).apply(to: other)
    }
  }

  @Test func adapterIsALoadSettingOfControlLoadsAndPresets() throws {
    func params(_ json: String) throws -> EngineControl.Params { try JSONDecoder().decode(EngineControl.Params.self, from: Data(json.utf8)) }
    let profile = try EngineControl.loadProfile(try params(#"{"adapter":"codeword-1"}"#))
    #expect(profile.adapter == "codeword-1")
    #expect(throws: CoreFailure.self) { try EngineControl.loadProfile(try params(#"{"adapter":"../x"}"#)) }
    // Adapter-only load changes replace the layer container; other profile changes still reload.
    #expect(!EngineModelHost.needsReload(loadedID: "m", loadedProfile: NativeLoadProfile(adapter: "a"), requestedID: "m",
      requested: NativeLoadProfile(adapter: "b")))
    #expect(!EngineModelHost.needsReload(loadedID: "m", loadedProfile: NativeLoadProfile(adapter: "a"), requestedID: "m",
      requested: NativeLoadProfile()))
    #expect(EngineModelHost.needsReload(loadedID: "m", loadedProfile: NativeLoadProfile(adapter: "a"), requestedID: "m",
      requested: NativeLoadProfile(kvPrecision: .int8, adapter: "b")))
    #expect(!EngineModelHost.needsReload(loadedID: "m", loadedProfile: NativeLoadProfile(adapter: "a"), requestedID: "m",
      requested: NativeLoadProfile(adapter: "a")))
    // A loopback API request (no profile) never changes the loaded model's adapter.
    #expect(!EngineModelHost.needsReload(loadedID: "m", loadedProfile: NativeLoadProfile(adapter: "a"), requestedID: "m",
      requested: nil))
    let options = try JSONDecoder().decode(EngineOptions.self, from: Data(
      #"{"idleUnloadSeconds":900,"promptReuse":true,"adaptersDirectory":"/a","presets":[{"model":"m","alias":"tuned","adapter":"codeword-1"}]}"#.utf8))
    #expect(options.adaptersDirectory == "/a")
    let preset = try #require(options.presets?.first)
    #expect(preset.problem == nil && preset.profile.adapter == "codeword-1")
    var bad = preset
    bad.adapter = "Bad Id"
    #expect(bad.problem != nil)
  }

  @Test func quantizeArgumentsAreCheckedBeforeAnythingIsWritten() throws {
    let options = try EngineQuantizeCommand.parse(["--input", "/a/in.gguf", "--output", "/a/out.gguf", "--type", "Q4_K_M"])
    #expect(options.type == "q4_k_m")
    #expect(throws: CoreFailure.self) { try EngineQuantizeCommand.parse(["--input", "/a/in.gguf", "--output", "/a/out.gguf", "--type", "iq1_s"]) }
    #expect(throws: CoreFailure.self) { try EngineQuantizeCommand.parse(["--input", "in.gguf", "--output", "/a/out.gguf", "--type", "q8_0"]) }
    #expect(throws: CoreFailure.self) { try EngineQuantizeCommand.parse(["--input", "/a/in.gguf", "--output", "/a/out.bin", "--type", "q8_0"]) }
    let root = try folder()
    defer { try? FileManager.default.removeItem(at: root) }
    let notGGUF = root.appendingPathComponent("in.gguf")
    try Data("nope".utf8).write(to: notGGUF)
    #expect(throws: CoreFailure.self) {
      try EngineQuantizeCommand.check(.init(input: notGGUF.path, output: root.appendingPathComponent("o.gguf").path, type: "q8_0"))
    }
    let gguf = root.appendingPathComponent("real.gguf")
    try Data("GGUF\u{3}".utf8).write(to: gguf)
    #expect(throws: CoreFailure.self) { try EngineQuantizeCommand.check(.init(input: gguf.path, output: gguf.path, type: "q8_0")) }
    // A broken GGUF fails inside llama.cpp without leaving a partial file behind.
    let out = root.appendingPathComponent("out.gguf")
    var printed: [String] = []
    #expect(EngineQuantizeCommand.run(["--input", gguf.path, "--output", out.path, "--type", "q8_0"]) { printed.append($0) } == 1)
    #expect(printed.isEmpty)
    #expect(!FileManager.default.fileExists(atPath: out.path) && !FileManager.default.fileExists(atPath: out.path + ".partial"))
  }
}
