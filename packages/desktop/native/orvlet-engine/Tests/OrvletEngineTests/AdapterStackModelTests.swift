// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import MLXLLM
import MLXLMCommon
import MLXNN
import Testing
@testable import OrvletEngine

/// Stacked adapters on a real quantized MLX model through the engine's load (QLoRA layers), with
/// adapters written in a temporary adapters folder. Runs only with `ORVLET_ENGINE_TEST_MODEL_HOME`.
@Suite(.serialized) struct AdapterStackModelTests {
  init() { MetalLibraryAnchor.register }

  static let home = ProcessInfo.processInfo.environment["ORVLET_ENGINE_TEST_MODEL_HOME"]

  /// Random LoRA weights of this model's shapes for its last four layers.
  private func write(root: URL, id: String, baseModel: String, config: Data, arrays given: [String: MLXArray]? = nil) async throws -> [String: MLXArray] {
    var arrays = given ?? [:]
    if given == nil {
      let shapes = try await LLMTypeRegistry.shared.createModel(configuration: config, modelType: "qwen3")
      let container = try LoRAContainer.from(model: shapes, configuration: LoRAConfiguration(numLayers: 4, loraParameters: .init(rank: 4, scale: 10)))
      for (key, value) in container.parameters.flattened() {
        arrays[key] = key.hasSuffix("lora_b") ? MLXRandom.normal(value.shape) * 0.02 : value
      }
    }
    let directory = root.appendingPathComponent(id, isDirectory: true)
    try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
    let weights = directory.appendingPathComponent("adapters.safetensors")
    try MLX.save(arrays: arrays, url: weights)
    try JSONSerialization.data(withJSONObject: ["fine_tune_type": "lora", "num_layers": 4,
      "lora_parameters": ["rank": 4, "scale": 10.0, "dropout": 0.0]] as [String: Any])
      .write(to: directory.appendingPathComponent("adapter_config.json"))
    try JSONSerialization.data(withJSONObject: ["format": "orvlet.adapter", "version": 1, "id": id, "baseModel": baseModel,
      "adapterSHA256": try EngineResolvedAdapter.sha256(weights)] as [String: Any])
      .write(to: directory.appendingPathComponent(".orvlet-adapter.json"))
    return arrays
  }

  @Test func aStackLoadsOnAQuantizedModelAndAnAdapterWithItsNegativeAnswersLikeTheBase() async throws {
    guard let home = Self.home else { print("skipped: set ORVLET_ENGINE_TEST_MODEL_HOME"); return }
    let root = FileManager.default.temporaryDirectory.appendingPathComponent("orvlet-stack-model-\(UUID().uuidString)", isDirectory: true)
    try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: root) }
    var options = EngineOptions()
    options.home = home
    options.adaptersDirectory = root.path
    let host = EngineModelHost(governor: EngineGovernor(observeSystem: false), options: options)
    guard let entry = await host.models().first(where: { $0.kind == "chat" && $0.id.hasPrefix("mlx-community/Qwen3-0.6B-4bit") }) else {
      print("skipped: Qwen3-0.6B-4bit is not in the test home"); return
    }
    let config = try Data(contentsOf: URL(fileURLWithPath: entry.path).appendingPathComponent("config.json"))
    let arrays = try await write(root: root, id: "style", baseModel: entry.id, config: config)
    _ = try await write(root: root, id: "style-copy", baseModel: entry.id, config: config, arrays: arrays)
    _ = try await write(root: root, id: "other", baseModel: entry.id, config: config)

    let request = LocalInferenceRequest(messages: [.init(role: .user, content: "Name three colors. /no_think")],
      tools: [], toolChoice: .none, parallelTools: false, maxTokens: 24, temperature: 0)
    _ = try await host.load(entry.id, profile: NativeLoadProfile(context: .tokens(2048)))
    let base = try await host.complete(model: entry.id, request: request).text

    let stacked = try await host.load(entry.id, profile: NativeLoadProfile(context: .tokens(2048),
      adapters: [.init(id: "style"), .init(id: "other", weight: -0.5)]))
    #expect(stacked.model?.adapters?.map(\.id) == ["style", "other"])
    let answer = try await host.complete(model: entry.id, request: request).text
    #expect(!answer.isEmpty)

    _ = try await host.load(entry.id, profile: NativeLoadProfile(context: .tokens(2048),
      adapters: [.init(id: "style"), .init(id: "style-copy", weight: -1)]))
    let cancelled = try await host.complete(model: entry.id, request: request).text
    print("adapter stack: base \(base.debugDescription); stacked \(answer.debugDescription); cancelled \(cancelled.debugDescription)")
    #expect(cancelled == base, "an adapter and its negative answer like the base model at temperature 0")
    await host.shutdown()
  }
}
