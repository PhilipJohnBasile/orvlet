// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import MLXLLM
import MLXLMCommon
import MLXNN
import Testing
@testable import OrvletEngine

/// Runtime adapter changes use one already-created model and retain its base weights.
@Suite(.serialized) struct AdapterHotSwapV153Row1107Tests {
  init() { MetalLibraryAnchor.register }

  private let tinyQwen3 = Data(#"""
    {"model_type":"qwen3","hidden_size":64,"num_hidden_layers":2,"intermediate_size":128,
     "num_attention_heads":2,"num_key_value_heads":1,"head_dim":32,"rms_norm_eps":1e-6,"vocab_size":96,
     "rope_theta":10000,"tie_word_embeddings":true,"max_position_embeddings":512}
    """#.utf8)

  private func tinyModel() async throws -> any LanguageModel {
    let model = try await LLMTypeRegistry.shared.createModel(configuration: tinyQwen3, modelType: "qwen3")
    eval(model)
    return model
  }

  private func folder() throws -> URL {
    let url = FileManager.default.temporaryDirectory.appendingPathComponent("orvlet-adapter-hot-swap-\(UUID().uuidString)", isDirectory: true)
    try FileManager.default.createDirectory(at: url, withIntermediateDirectories: true)
    return url
  }

  /// `storedRank` can deliberately disagree with the metadata to exercise a failure after the old
  /// adapter has been removed and must be restored.
  private func writeAdapter(root: URL, id: String, rank: Int = 4, storedRank: Int? = nil) async throws {
    let directory = root.appendingPathComponent(id, isDirectory: true)
    try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
    let source = try await tinyModel()
    let parameters = try LoRAContainer.from(model: source, configuration: LoRAConfiguration(
      numLayers: 2, loraParameters: .init(rank: storedRank ?? rank, scale: 4))).parameters.flattened()
    var arrays: [String: MLXArray] = [:]
    for (key, value) in parameters {
      arrays[key] = key.hasSuffix("lora_b") ? MLXRandom.normal(value.shape) * 0.25 : value
    }
    let weights = directory.appendingPathComponent("adapters.safetensors")
    try MLX.save(arrays: arrays, url: weights)
    let configuration: [String: Any] = [
      "fine_tune_type": "lora", "num_layers": 2,
      "lora_parameters": ["rank": rank, "scale": 4.0, "dropout": 0.0],
    ]
    try JSONSerialization.data(withJSONObject: configuration).write(to: directory.appendingPathComponent("adapter_config.json"))
    let record: [String: Any] = [
      "format": "orvlet.adapter", "version": 1, "id": id, "baseModel": "orvlet/tiny",
      "adapterSHA256": try EngineResolvedAdapter.sha256(weights),
    ]
    try JSONSerialization.data(withJSONObject: record).write(to: directory.appendingPathComponent(".orvlet-adapter.json"))
  }

  private func stack(_ root: URL, _ id: String) throws -> EngineAdapterStack {
    EngineAdapterStack(members: [.init(adapter: try EngineResolvedAdapter.resolve(id, adaptersDirectory: root.path), weight: 1)])
  }

  private func logits(_ model: any LanguageModel) -> MLXArray {
    let output = model(MLXArray([Int32(1), 5, 9, 17])[.newAxis, .ellipsis], cache: nil)
    eval(output)
    return output
  }

  private func close(_ a: MLXArray, _ b: MLXArray, tolerance: Float = 2e-3) -> Bool {
    abs(a - b).max().item(Float.self) <= tolerance * max(1, abs(b).max().item(Float.self))
  }

  @Test func replacesAndDetachesOnTheSameModelAndRestoresOnBadReplacement() async throws {
    let root = try folder()
    defer { try? FileManager.default.removeItem(at: root) }
    try await writeAdapter(root: root, id: "adapter-a")
    try await writeAdapter(root: root, id: "adapter-b")
    try await writeAdapter(root: root, id: "bad-shape", rank: 4, storedRank: 3)

    let model = try await tinyModel()
    let base = logits(model)
    var applied: LoRAContainer? = try EngineAdapterStack.replacing(current: nil, with: stack(root, "adapter-a"), on: model)
    let a = logits(model)
    #expect(!close(a, base), "adapter A changes the base model's output")

    applied = try EngineAdapterStack.replacing(current: applied, with: stack(root, "adapter-b"), on: model)
    let b = logits(model)
    #expect(!close(b, base), "adapter B changes the base model's output")
    #expect(!close(b, a), "adapter B replaces adapter A")

    #expect(throws: CoreFailure.self) {
      try EngineAdapterStack.replacing(current: applied, with: stack(root, "bad-shape"), on: model)
    }
    #expect(close(logits(model), b), "a rejected replacement restores adapter B")

    applied = try EngineAdapterStack.replacing(current: applied, with: nil, on: model)
    #expect(applied.map { _ in false } ?? true)
    #expect(close(logits(model), base), "detaching restores the same model's base layers")
  }

  @Test func adapterOnlyProfileChangesKeepTheBaseWeightsWhileOtherSettingsReload() {
    let first = NativeLoadProfile(adapter: "adapter-a")
    #expect(!EngineModelHost.needsReload(loadedID: "m", loadedProfile: first, requestedID: "m",
      requested: NativeLoadProfile(adapter: "adapter-b")))
    #expect(!EngineModelHost.needsReload(loadedID: "m", loadedProfile: first, requestedID: "m",
      requested: NativeLoadProfile()))
    #expect(EngineModelHost.needsReload(loadedID: "m", loadedProfile: first, requestedID: "m",
      requested: NativeLoadProfile(kvPrecision: .int8, adapter: "adapter-b")))
  }
}
