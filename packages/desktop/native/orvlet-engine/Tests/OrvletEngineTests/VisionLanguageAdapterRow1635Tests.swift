// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import MLXLLM
import MLXLMCommon
import MLXNN
import MLXVLM
import Testing
@testable import OrvletEngine

/// Row 1635: a vision-language LoRA adapter (mlx-vlm's bundle with Main's `.orvlet-vlm-adapter.json`)
/// loads onto its MLX vision-language base model as a load setting, without a fused copy
/// (specs/train-vlm-grpo-row-1635.md, "Image chat with the adapter"). The model is a tiny randomly
/// initialized SmolVLM (Idefics3) built in memory, so no model files are needed.
@Suite(.serialized) struct VisionLanguageAdapterRow1635Tests {
  init() { MetalLibraryAnchor.register }

  static let tinySmolVLM = Data(#"""
    {"model_type":"smolvlm","scale_factor":2,"image_token_id":90,"vocab_size":96,
     "text_config":{"model_type":"llama","hidden_size":64,"num_hidden_layers":2,"intermediate_size":128,
       "num_attention_heads":2,"num_key_value_heads":1,"rms_norm_eps":1e-6,"vocab_size":96,"rope_theta":10000,
       "tie_word_embeddings":false},
     "vision_config":{"model_type":"smolvlm_vision","hidden_size":32,"num_hidden_layers":1,"intermediate_size":64,
       "num_attention_heads":2,"patch_size":8,"image_size":32}}
    """#.utf8)
  static let tinyQwen3 = Data(#"""
    {"model_type":"qwen3","hidden_size":64,"num_hidden_layers":2,"intermediate_size":128,
     "num_attention_heads":2,"num_key_value_heads":1,"head_dim":32,"rms_norm_eps":1e-6,"vocab_size":96,
     "rope_theta":10000,"tie_word_embeddings":true,"max_position_embeddings":512}
    """#.utf8)
  /// The modules row 1635's GRPO worker adapts, written the way mlx-vlm writes them.
  static let relativeKeys = ["mlp.down_proj", "mlp.gate_proj", "mlp.up_proj", "self_attn.k_proj", "self_attn.o_proj",
    "self_attn.q_proj", "self_attn.v_proj"]

  private func tinyVLM() async throws -> any LanguageModel {
    let model = try await VLMTypeRegistry.shared.createModel(configuration: Self.tinySmolVLM, modelType: "smolvlm")
    eval(model)
    return model
  }

  private func folder() throws -> URL {
    let url = FileManager.default.temporaryDirectory.appendingPathComponent("orvlet-vlm-adapters-\(UUID().uuidString)", isDirectory: true)
    try FileManager.default.createDirectory(at: url, withIntermediateDirectories: true)
    return url
  }

  /// Writes a bundle the way the worker and Main do: mlx-vlm's weights and `adapter_config.json`
  /// (full-path keys, `num_layers: -1`), then Main's vision-language record.
  @discardableResult
  private func writeVisionAdapter(root: URL, id: String, baseModel: String = "orvlet/tiny-vlm",
    keys: [String]? = nil, recordID: String? = nil, format: String = EngineResolvedAdapter.visionRecordFormat) async throws -> URL {
    let directory = root.appendingPathComponent(id, isDirectory: true)
    try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
    let source = try await tinyVLM()
    let container = try LoRAContainer.from(model: source,
      configuration: LoRAConfiguration(numLayers: 2, loraParameters: .init(rank: 4, scale: 2, keys: Self.relativeKeys)))
    var arrays: [String: MLXArray] = [:]
    for (key, value) in container.parameters.flattened() {
      arrays[key] = key.hasSuffix("lora_b") ? MLXRandom.normal(value.shape) * 0.5 : value
    }
    #expect(arrays.keys.allSatisfy { $0.hasPrefix("language_model.layers.") }, "mlx-vlm names adapter weights by their model path")
    let weights = directory.appendingPathComponent(EngineResolvedAdapter.weightsName)
    try MLX.save(arrays: arrays, url: weights)
    let fullKeys = keys ?? (0..<2).reversed().flatMap { layer in Self.relativeKeys.map { "language_model.layers.\(layer).\($0)" } }
    let configuration: [String: Any] = [
      "fine_tune_type": "lora", "num_layers": -1,
      "lora_parameters": ["rank": 4, "scale": 2.0, "dropout": 0.0, "keys": fullKeys],
    ]
    try JSONSerialization.data(withJSONObject: configuration).write(to: directory.appendingPathComponent(EngineResolvedAdapter.configurationName))
    let record: [String: Any] = [
      "format": format, "version": 1, "id": recordID ?? id, "baseModel": baseModel, "kind": "orvlet-vlm-grpo-adapter",
      "adapterSHA256": try EngineResolvedAdapter.sha256(weights),
    ]
    try JSONSerialization.data(withJSONObject: record).write(to: directory.appendingPathComponent(EngineResolvedAdapter.visionRecordName))
    return directory
  }

  private func logits(_ model: any LanguageModel) -> MLXArray {
    let output = model(MLXArray([Int32(1), 5, 9, 17])[.newAxis, .ellipsis], cache: nil)
    eval(output)
    return output
  }

  private func nonLanguageDigest(_ model: any LanguageModel) -> [String: Float] {
    var sums: [String: Float] = [:]
    for (key, value) in model.parameters().flattened() where !key.hasPrefix("language_model.") {
      sums[key] = value.asType(.float32).sum().item(Float.self)
    }
    return sums
  }

  @Test func resolvesAVisionLanguageBundleAndReducesMlxVlmKeysToBlockPaths() async throws {
    let root = try folder()
    defer { try? FileManager.default.removeItem(at: root) }
    try await writeVisionAdapter(root: root, id: "vlm-grpo-1")
    let adapter = try EngineResolvedAdapter.resolve("vlm-grpo-1", adaptersDirectory: root.path)
    #expect(adapter.modality == .vision)
    #expect(adapter.baseModel == "orvlet/tiny-vlm" && adapter.rank == 4 && adapter.numLayers == -1 && adapter.scale == 2)
    #expect(adapter.keys == Self.relativeKeys)
  }

  @Test func theAdapterChangesTheLanguageModelAndLeavesTheVisionTowerUntouched() async throws {
    let root = try folder()
    defer { try? FileManager.default.removeItem(at: root) }
    try await writeVisionAdapter(root: root, id: "vlm-grpo-2")
    let adapter = try EngineResolvedAdapter.resolve("vlm-grpo-2", adaptersDirectory: root.path)
    let model = try await tinyVLM()
    let base = logits(model)
    let vision = nonLanguageDigest(model)
    let installed = try adapter.install(on: model)
    let adapted = logits(model)
    #expect(MLX.abs(adapted - base).max().item(Float.self) > 1e-3, "the adapter changes the answer")
    // Every adapted block took every module the record names, and nothing outside the language model.
    let loraKeys = model.parameters().flattened().map(\.0).filter { $0.hasSuffix(".lora_a") }
    #expect(loraKeys.count == 2 * Self.relativeKeys.count)
    #expect(loraKeys.allSatisfy { $0.hasPrefix("language_model.layers.") })
    #expect(nonLanguageDigest(model) == vision, "the vision tower and connector are unchanged")
    model.unload(adapter: installed)
    #expect(MLX.abs(logits(model) - base).max().item(Float.self) < 1e-5, "detaching restores the base model")
  }

  @Test func blockKeysAreReducedOnlyWhenEveryBlockNamesTheSameModules() throws {
    #expect(try EngineResolvedAdapter.layerRelativeKeys(["self_attn.q_proj"], numLayers: 4, id: "a") == ["self_attn.q_proj"])
    #expect(try EngineResolvedAdapter.layerRelativeKeys(nil, numLayers: -1, id: "a") == nil)
    #expect(try EngineResolvedAdapter.layerRelativeKeys(
      ["model.layers.3.self_attn.q_proj", "model.layers.2.self_attn.q_proj"], numLayers: 2, id: "a") == ["self_attn.q_proj"])
    // Different modules per block, a gap, a missing first block with num_layers -1, two prefixes.
    for keys in [
      ["language_model.layers.0.self_attn.q_proj", "language_model.layers.1.mlp.up_proj"],
      ["language_model.layers.0.self_attn.q_proj", "language_model.layers.2.self_attn.q_proj"],
      ["language_model.layers.1.self_attn.q_proj"],
      ["language_model.layers.0.self_attn.q_proj", "vision_model.layers.1.self_attn.q_proj"],
      ["language_model.layers.x.self_attn.q_proj"],
    ] {
      #expect(throws: CoreFailure.self) { try EngineResolvedAdapter.layerRelativeKeys(keys, numLayers: -1, id: "a") }
    }
    #expect(throws: CoreFailure.self) {
      try EngineResolvedAdapter.layerRelativeKeys(["model.layers.3.self_attn.q_proj"], numLayers: 2, id: "a")
    }
  }

  @Test func aRecordForAnotherAdapterOrFormatIsRefused() async throws {
    let root = try folder()
    defer { try? FileManager.default.removeItem(at: root) }
    try await writeVisionAdapter(root: root, id: "vlm-wrong-id", recordID: "vlm-other")
    try await writeVisionAdapter(root: root, id: "vlm-wrong-format", format: "orvlet.adapter")
    #expect(throws: CoreFailure.self) { try EngineResolvedAdapter.resolve("vlm-wrong-id", adaptersDirectory: root.path) }
    #expect(throws: CoreFailure.self) { try EngineResolvedAdapter.resolve("vlm-wrong-format", adaptersDirectory: root.path) }
  }

  @Test func textAndVisionAdaptersNeverCrossOver() {
    func stack(_ modality: EngineResolvedAdapter.Modality) -> EngineAdapterStack {
      EngineAdapterStack(members: [.init(adapter: EngineResolvedAdapter(id: "a", directory: URL(fileURLWithPath: "/nonexistent"),
        baseModel: "m", fineTuneType: .lora, numLayers: -1, rank: 1, scale: 1, keys: nil,
        weightsSHA256: String(repeating: "0", count: 64), weightsBytes: 1, modality: modality), weight: 1)])
    }
    #expect(stack(.text).loaderProblem(.language) == nil)
    #expect(stack(.vision).loaderProblem(.vision) == nil)
    #expect(stack(.vision).loaderProblem(.language)?.code == "invalid_input")
    #expect(stack(.text).loaderProblem(.vision)?.code == "unavailable_capability")
    #expect(stack(.text).loaderProblem(.gguf)?.code == "unavailable_capability")
    #expect(stack(.vision).loaderProblem(.gguf)?.code == "unavailable_capability")
  }

  @Test func aTextAdapterDoesNotFitAVisionModelsBlocksByShape() async throws {
    // Defence in depth below the modality check: a Qwen3 adapter's shapes are compared with the VLM's.
    let root = try folder()
    defer { try? FileManager.default.removeItem(at: root) }
    let directory = root.appendingPathComponent("text-1", isDirectory: true)
    try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
    let qwen = try await LLMTypeRegistry.shared.createModel(configuration: Self.tinyQwen3, modelType: "qwen3")
    let container = try LoRAContainer.from(model: qwen, configuration: LoRAConfiguration(numLayers: 2, loraParameters: .init(rank: 4, scale: 2)))
    let weights = directory.appendingPathComponent(EngineResolvedAdapter.weightsName)
    try MLX.save(arrays: Dictionary(uniqueKeysWithValues: container.parameters.flattened().map { ($0.0, $0.1) }), url: weights)
    try JSONSerialization.data(withJSONObject: ["fine_tune_type": "lora", "num_layers": 2,
      "lora_parameters": ["rank": 4, "scale": 2.0]] as [String: Any]).write(to: directory.appendingPathComponent(EngineResolvedAdapter.configurationName))
    try JSONSerialization.data(withJSONObject: ["format": "orvlet.adapter", "version": 1, "id": "text-1", "baseModel": "orvlet/tiny",
      "adapterSHA256": try EngineResolvedAdapter.sha256(weights)] as [String: Any])
      .write(to: directory.appendingPathComponent(EngineResolvedAdapter.recordName))
    let adapter = try EngineResolvedAdapter.resolve("text-1", adaptersDirectory: root.path)
    #expect(adapter.modality == .text)
    let model = try await tinyVLM()
    let before = logits(model)
    #expect(throws: CoreFailure.self) { _ = try adapter.install(on: model) }
    #expect(MLX.abs(logits(model) - before).max().item(Float.self) == 0, "a refused adapter leaves the model unchanged")
  }
}
