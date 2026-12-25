// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import Testing
@testable import OrvletEngine

/// Model-free checks for specs/orvlet-engine-qwen38-27b-mlx-4bit.md: the Library and Browse fit
/// estimate of a checkpoint that mixes full and linear attention, and which MLX loaders a literal-input
/// qualification cell accepts. The real checkpoint is exercised by `Qwen38RealCheckpointTests`.
@Suite struct Qwen38SupportTests {
  /// The text configuration of mlx-community/Qwen3.8-27B-4bit (rev 10c35caa), trimmed to the fields
  /// the estimate reads, plus its vision and quantization blocks.
  static func qwen38Config(layerTypes: Bool = true, interval: Int? = 4) -> [String: Any] {
    var text: [String: Any] = [
      "model_type": "qwen3_5_text", "num_hidden_layers": 64, "num_attention_heads": 24,
      "num_key_value_heads": 4, "head_dim": 256, "hidden_size": 5120, "max_position_embeddings": 262_144,
      "linear_conv_kernel_dim": 4, "linear_num_key_heads": 16, "linear_num_value_heads": 48,
      "linear_key_head_dim": 128, "linear_value_head_dim": 128, "vocab_size": 248_320,
      "mtp_num_hidden_layers": 1, "output_gate_type": "swish",
    ]
    if let interval { text["full_attention_interval"] = interval }
    if layerTypes {
      text["layer_types"] = (0..<64).map { ($0 + 1) % 4 == 0 ? "full_attention" : "linear_attention" }
    }
    return ["model_type": "qwen3_5", "text_config": text,
      "vision_config": ["model_type": "qwen3_5", "depth": 27, "hidden_size": 1152, "out_hidden_size": 5120],
      "quantization": ["group_size": 64, "bits": 4, "mode": "affine"]]
  }

  static func folder(config: [String: Any]) throws -> URL {
    let url = FileManager.default.temporaryDirectory.appendingPathComponent("orvlet-q38-\(UUID().uuidString)", isDirectory: true)
    try FileManager.default.createDirectory(at: url, withIntermediateDirectories: true)
    try JSONSerialization.data(withJSONObject: config).write(to: url.appendingPathComponent("config.json"))
    try Data(#"{"tokenizer_class":"Qwen2Tokenizer"}"#.utf8).write(to: url.appendingPathComponent("tokenizer_config.json"))
    try Data("{% if tools %}<tool_call>{% endif %}<think>\n".utf8).write(to: url.appendingPathComponent("chat_template.jinja"))
    return url
  }

  static func enriched(_ config: [String: Any]) throws -> EngineCatalogEntry {
    let url = try folder(config: config)
    defer { try? FileManager.default.removeItem(at: url) }
    var entry = EngineCatalogEntry(id: "orvlet/mlx-community--Qwen3.8-27B-4bit", name: "mlx-community--Qwen3.8-27B-4bit",
      source: "orvlet", format: "mlx", path: url.path, sizeBytes: 16_081_489_363, quantization: "4-bit")
    ModelLibraryInfo.enrich(&entry, ggufTemplate: nil)
    return entry
  }

  @Test func hybridCheckpointListsTheBytesOfItsSixteenFullAttentionLayers() throws {
    for config in [Self.qwen38Config(), Self.qwen38Config(layerTypes: false), Self.qwen38Config(interval: nil)] {
      let entry = try Self.enriched(config)
      // The shape stays as the file states it ...
      #expect(entry.layers == 64 && entry.kvHeads == 4 && entry.headSize == 256)
      // ... and the per-token cost is that of the 16 full-attention layers: 16 × 4 heads × 256 × 2 (K, V) × 2 bytes.
      #expect(entry.kvBytesPerToken == 65_536)
      #expect(entry.capabilities?.contains("vision") == true)
    }
    // What the estimate multiplied before: every layer as a growing cache, four times as much.
    let legacyBytesPerToken: Int = 64 * 4 * 256 * 2 * 2
    #expect(legacyBytesPerToken == 4 * 65_536)
  }

  @Test func otherLayoutsKeepTheShapeProductEstimate() throws {
    // All full attention (Qwen3): no field, so the estimate is the same product as before.
    let plain: [String: Any] = ["model_type": "qwen3", "num_hidden_layers": 28, "num_attention_heads": 16,
      "num_key_value_heads": 8, "head_dim": 128, "hidden_size": 1024, "max_position_embeddings": 40_960]
    // Sliding windows (Gemma 3): window layers stop growing, which a per-token figure cannot say.
    let windowed: [String: Any] = ["model_type": "gemma3_text", "num_hidden_layers": 26, "num_attention_heads": 4,
      "num_key_value_heads": 1, "head_dim": 256, "hidden_size": 1152, "max_position_embeddings": 32_768,
      "sliding_window": 512, "sliding_window_pattern": 6]
    // Linear-state dimensions the geometry cannot read keep its all-full-attention fallback.
    var unreadable = Self.qwen38Config(layerTypes: false)
    var text = unreadable["text_config"] as! [String: Any]
    text["linear_num_value_heads"] = 0
    unreadable["text_config"] = text
    for config in [plain, windowed, unreadable] {
      let entry = try Self.enriched(config)
      #expect(entry.kvBytesPerToken == nil, "\(config["model_type"] ?? "")")
      #expect(ModelLibraryInfo.hybridKVBytesPerToken(config: config) == nil)
    }
    #expect(ModelLibraryInfo.hybridKVBytesPerToken(config: [:]) == nil)
  }

  @Test func browseDetailsCarryTheSameFigureOnlyForHybridCheckpoints() throws {
    func details() -> HubModelDetails {
      HubModelDetails(source: .huggingface, id: "mlx-community/Qwen3.8-27B-4bit",
        revision: "10c35caafbb80f7dc6a7a432cdd11af10a6d4818", format: "mlx", gated: "false",
        license: HubLicense.classify(id: "apache-2.0"), pipelineTag: "image-text-to-text", files: [], totalBytes: 0,
        variants: [], weightBytes: nil, contextTokens: nil, quantization: nil, shape: nil, capabilities: [])
    }
    var hybrid = details()
    HubCatalog.applyConfig(Self.qwen38Config(), to: &hybrid)
    #expect(hybrid.shape == HubModelDetails.Shape(layers: 64, kvHeads: 4, headSize: 256, kvBytesPerToken: 65_536))
    #expect(hybrid.contextTokens == 262_144)
    #expect(hybrid.quantization == "4-bit")
    #expect(hybrid.capabilities.contains("vision"))

    var plain = details()
    HubCatalog.applyConfig(["model_type": "qwen3", "num_hidden_layers": 28, "num_attention_heads": 16,
      "num_key_value_heads": 8, "head_dim": 128, "hidden_size": 1024, "max_position_embeddings": 40_960], to: &plain)
    #expect(plain.shape == HubModelDetails.Shape(layers: 28, kvHeads: 8, headSize: 128))
    // A plain shape is encoded exactly as before: no new key.
    let encoded = try JSONSerialization.jsonObject(with: JSONEncoder().encode(plain.shape)) as? [String: Any]
    #expect(Set(encoded?.keys.map { $0 } ?? []) == ["layers", "kvHeads", "headSize"])
    let hybridEncoded = try JSONSerialization.jsonObject(with: JSONEncoder().encode(hybrid.shape)) as? [String: Any]
    #expect(hybridEncoded?["kvBytesPerToken"] as? Int == 65_536)
  }

  @Test func olalaConfigResolvesNoiseKVHeadsAndHybridLayers() throws {
    let olalaConfig: [String: Any] = [
      "model_type": "olala",
      "layers_config": String(repeating: "MMMV", count: 12),
      "num_attention_heads": 48,
      "num_signal_heads_diff": 36,
      "num_key_value_heads": 0,
      "head_dim": 128,
      "hidden_size": 3072,
      "max_position_embeddings": 131_072,
      "mamba_num_heads": 48,
      "mamba_head_dim": 64,
      "mamba_d_state": 128,
      "mamba_d_conv": 4,
    ]
    let entry = try Self.enriched(olalaConfig)
    #expect(entry.layers == 48)
    #expect(entry.kvHeads == 12)
    #expect(entry.headSize == 128)
    #expect((entry.kvBytesPerToken ?? 0) > 0)
  }

  @Test func literalCellsAcceptTheTextAndVisionLoadersOnly() {
    #expect(NativeQualificationInput.acceptsMLXLoader(.language))
    #expect(NativeQualificationInput.acceptsMLXLoader(.vision))
    #expect(!NativeQualificationInput.acceptsMLXLoader(.gguf))
  }

  @Test func literalCellBoundsAreUnchanged() throws {
    // A serial turn with a vocabulary is still required, and the whole cell must fit the context.
    #expect(throws: CoreFailure.self) {
      try NativeQualificationInput.validateRuntime([1, 2, 3], maxTokens: 4, contextTokens: 262_144,
        vocabularySize: 248_320, serial: false, capture: true)
    }
    #expect(throws: CoreFailure.self) {
      try NativeQualificationInput.validateRuntime([1, 2, 3], maxTokens: 4, contextTokens: 262_144,
        vocabularySize: 248_320, serial: true, capture: false)
    }
    #expect(throws: CoreFailure.self) {
      try NativeQualificationInput.validateRuntime([248_320], maxTokens: 4, contextTokens: 262_144,
        vocabularySize: 248_320, serial: true, capture: true)
    }
    #expect(throws: CoreFailure.self) {
      try NativeQualificationInput.validateRuntime([1, 2, 3], maxTokens: 6, contextTokens: 8,
        vocabularySize: 248_320, serial: true, capture: true)
    }
    try NativeQualificationInput.validateRuntime([248_046, 248_044, 1], maxTokens: 128, contextTokens: 262_144,
      vocabularySize: 248_320, serial: true, capture: true)
  }
}
