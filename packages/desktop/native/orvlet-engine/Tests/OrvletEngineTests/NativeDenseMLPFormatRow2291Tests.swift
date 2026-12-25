// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import Testing
@testable import OrvletEngine

/// Row 2291: a dense MLP whose gate and up projections use different quantization formats is
/// refused at load, naming the layer.
struct NativeDenseMLPFormatRow2291Tests {
  private func config(_ quantization: [String: Any]) -> [String: Any] {
    [
      "model_type": "qwen3", "hidden_size": 64, "num_hidden_layers": 4,
      "num_attention_heads": 4, "num_key_value_heads": 2, "head_dim": 16,
      "intermediate_size": 128, "vocab_size": 100, "max_position_embeddings": 128,
      "rms_norm_eps": 1e-6, "rope_theta": 10_000, "quantization": quantization,
    ]
  }

  @Test func oneFormatForEveryDenseProjectionLoads() throws {
    try NativeDenseMLPFormatPreflight.validate(configuration: config([
      "bits": 4, "group_size": 64, "mode": "affine",
    ]))
    try NativeDenseMLPFormatPreflight.validate(configuration: config([
      "bits": 4, "group_size": 64,
      "model.layers.3.mlp.gate_proj": ["bits": 8, "group_size": 64],
      "model.layers.3.mlp.up_proj": ["bits": 8, "group_size": 64],
    ]))
  }

  @Test func aGateOverriddenAloneNamesTheLayerAndBothFormats() {
    do {
      try NativeDenseMLPFormatPreflight.validate(configuration: config([
        "bits": 4, "group_size": 64,
        "model.layers.3.mlp.gate_proj": ["bits": 8, "group_size": 64],
      ]))
      Issue.record("a mixed-format dense layer was admitted")
    } catch let failure as CoreFailure {
      #expect(failure.code == "invalid_model")
      #expect(failure.message.contains("model.layers.3.mlp.gate_proj is 8-bit group 64 affine"))
      #expect(failure.message.contains("model.layers.3.mlp.up_proj is 4-bit group 64 affine"))
      #expect(failure.message.contains("refused at load"))
    } catch {
      Issue.record("unexpected error \(error)")
    }
  }

  @Test func anUpOverrideAloneIsAlsoRefused() {
    #expect(throws: CoreFailure.self) {
      try NativeDenseMLPFormatPreflight.validate(configuration: config([
        "bits": 4, "group_size": 64,
        "model.layers.1.mlp.up_proj": ["bits": 8, "group_size": 32],
      ]))
    }
  }

  @Test func aDifferentModeIsADifferentFormat() {
    #expect(throws: CoreFailure.self) {
      try NativeDenseMLPFormatPreflight.validate(configuration: config([
        "bits": 4, "group_size": 64, "mode": "affine",
        "model.layers.0.mlp.gate_proj": ["bits": 4, "group_size": 64, "mode": "mxfp4"],
      ]))
    }
  }

  @Test func sharedExpertGateAndUpAreCheckedToo() {
    do {
      try NativeDenseMLPFormatPreflight.validate(configuration: config([
        "bits": 4, "group_size": 64,
        "model.layers.2.mlp.shared_expert.gate_proj": ["bits": 8, "group_size": 64],
      ]))
      Issue.record("a mixed-format shared expert was admitted")
    } catch let failure as CoreFailure {
      #expect(failure.message.contains("model.layers.2.mlp.shared_expert.gate_proj"))
      #expect(failure.message.contains("model.layers.2.mlp.shared_expert.up_proj"))
    } catch {
      Issue.record("unexpected error \(error)")
    }
  }

  @Test func aVLMTextConfigIsInspected() throws {
    var root = config(["bits": 4, "group_size": 64])
    root.removeValue(forKey: "quantization")
    root["text_config"] = [
      "quantization": [
        "bits": 4, "group_size": 64,
        "language_model.model.layers.2.mlp.gate_proj": ["bits": 8, "group_size": 64],
      ] as [String: Any],
    ]
    #expect(throws: CoreFailure.self) {
      try NativeDenseMLPFormatPreflight.validate(configuration: root)
    }
  }

  @Test func anUnquantizedCheckpointOrUnrelatedOverridesLoad() throws {
    try NativeDenseMLPFormatPreflight.validate(configuration: ["model_type": "qwen3"])
    try NativeDenseMLPFormatPreflight.validate(configuration: config([
      "bits": 4, "group_size": 64,
      "model.layers.0.self_attn.q_proj": ["bits": 8, "group_size": 64],
      "model.layers.0.mlp.down_proj": ["bits": 8, "group_size": 64],
    ]))
  }

  /// The refusal happens during inspection (the load's first step), before any request and before
  /// a weight byte is read by the model factory.
  @Test func inspectionRefusesTheCheckpointAndNamesTheLayer() async throws {
    let directory = try makeModelFolder(quantization: [
      "bits": 4, "group_size": 64,
      "model.layers.1.mlp.gate_proj": ["bits": 8, "group_size": 64],
    ])
    defer { try? FileManager.default.removeItem(at: directory) }
    do {
      _ = try await LocalMLXModel.inspect(directory)
      Issue.record("inspection admitted a mixed-format checkpoint")
    } catch let failure as CoreFailure {
      #expect(failure.code == "invalid_model")
      #expect(failure.message.contains("model.layers.1.mlp.gate_proj"))
      #expect(failure.message.contains("model.layers.1.mlp.up_proj"))
    } catch {
      Issue.record("inspection failed for another reason: \(error)")
    }
  }

  private func makeModelFolder(quantization: [String: Any]) throws -> URL {
    let directory = FileManager.default.temporaryDirectory
      .appendingPathComponent("orvlet-row2291-\(UUID().uuidString)", isDirectory: true)
    try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
    var object = config(quantization)
    object["architectures"] = ["Qwen3ForCausalLM"]
    try JSONSerialization.data(withJSONObject: object)
      .write(to: directory.appendingPathComponent("config.json"))
    for name in ["tokenizer.json", "tokenizer_config.json"] {
      try Data("{}".utf8).write(to: directory.appendingPathComponent(name))
    }
    let header: [String: Any] = [
      "model.embed_tokens.weight": ["dtype": "F16", "shape": [100, 64], "data_offsets": [0, 12_800]],
    ]
    var json = try JSONSerialization.data(withJSONObject: header, options: [.sortedKeys])
    while json.count % 8 != 0 { json.append(0x20) }
    var file = Data()
    var length = UInt64(json.count).littleEndian
    withUnsafeBytes(of: &length) { file.append(contentsOf: $0) }
    file.append(json)
    file.append(Data(repeating: 0, count: 12_800))
    try file.write(to: directory.appendingPathComponent("model.safetensors"))
    try JSONSerialization.data(withJSONObject: ["weight_map": [
      "model.embed_tokens.weight": "model.safetensors",
    ]]).write(to: directory.appendingPathComponent("model.safetensors.index.json"))
    return directory
  }
}
