// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import Testing
@testable import OrvletEngine

/// Gemma 4 expert pack budget (specs/gemma4-expert-streaming-row-1975.md): the planner prices the
/// core, the KV cache and one token's expert reads, and refuses a pack that is not a 4-bit expert
/// pack or does not fit the machine.
@Suite struct Gemma4ExpertBudgetRow1975Tests {
  static let hidden = 16
  static let moe = 8

  static func config() -> [String: Any] {
    ["model_type": "gemma4", "text_config": ["model_type": "gemma4_text",
      "num_hidden_layers": 2, "hidden_size": hidden, "num_experts": 4, "top_k_experts": 2,
      "moe_intermediate_size": moe, "vocab_size": 64, "num_attention_heads": 2,
      "num_key_value_heads": 2, "head_dim": 8, "num_global_key_value_heads": 1,
      "global_head_dim": 16, "sliding_window": 4,
      "layer_types": ["sliding_attention", "full_attention"]]]
  }

  static func directory(packed: Bool) throws -> URL {
    let root = FileManager.default.temporaryDirectory.appendingPathComponent("gemma4-1975-\(UUID().uuidString)")
    try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
    var tensors: [String: (dtype: String, shape: [Int], bytes: Data)] = [
      "model.language_model.embed_tokens.weight": ("BF16", [64, hidden], Data(repeating: 0, count: 64 * hidden * 2)),
    ]
    for layer in 0 ..< 2 {
      let prefix = "model.language_model.layers.\(layer)."
      if packed {
        tensors[prefix + "experts.gate_up_proj"] = ("U32", [4, 2 * moe, hidden / 8],
          Data(repeating: 0, count: 4 * 2 * moe * (hidden / 8) * 4))
        tensors[prefix + "experts.gate_up_proj.scales"] = ("BF16", [4, 2 * moe, 1],
          Data(repeating: 0, count: 4 * 2 * moe * 2))
        tensors[prefix + "experts.down_proj"] = ("U32", [4, hidden, moe / 8],
          Data(repeating: 0, count: 4 * hidden * (moe / 8) * 4))
        tensors[prefix + "experts.down_proj.scales"] = ("BF16", [4, hidden, 1],
          Data(repeating: 0, count: 4 * hidden * 2))
      } else {
        tensors[prefix + "experts.gate_up_proj"] = ("BF16", [4, 2 * moe, hidden],
          Data(repeating: 0, count: 4 * 2 * moe * hidden * 2))
        tensors[prefix + "experts.down_proj"] = ("BF16", [4, hidden, moe],
          Data(repeating: 0, count: 4 * hidden * moe * 2))
      }
    }
    try NativeModelOptImport.writeSafetensors(named: "model.safetensors", tensors: tensors, to: root)
    try JSONSerialization.data(withJSONObject: config()).write(to: root.appendingPathComponent("config.json"))
    return root
  }

  @Test func packedExpertPackIsPriced() throws {
    let root = try Self.directory(packed: true)
    defer { try? FileManager.default.removeItem(at: root) }
    let plan = try NativeGemma4ExpertBudget.plan(directory: root, configuration: Self.config(),
      contextTokens: 8, budgetBytes: 64 << 20, workspaceBytes: 1 << 20)
    #expect(plan.fits)
    #expect(plan.geometry.slidingLayers == 1)
    #expect(plan.geometry.fullAttentionLayers == 1)
    #expect(plan.keyValueBytes > 0)
    #expect(plan.perTokenExpertBytes > 0)
    #expect(plan.streamedBytesPerToken == plan.perTokenExpertBytes)
  }

  @Test func bf16ExpertsAreNotA4BitPack() throws {
    let root = try Self.directory(packed: false)
    defer { try? FileManager.default.removeItem(at: root) }
    #expect(throws: CoreFailure.self) {
      _ = try NativeGemma4ExpertBudget.plan(directory: root, configuration: Self.config(),
        contextTokens: 8, workspaceBytes: 1 << 20)
    }
    // Priced as a 16-bit source checkpoint, the same folder is admitted.
    let plan = try NativeGemma4ExpertBudget.plan(directory: root, configuration: Self.config(),
      contextTokens: 8, budgetBytes: 1 << 30, coreStorage: .init(bits: 16, groupSize: 0),
      expertStorage: .init(bits: 16, groupSize: 0), workspaceBytes: 1 << 20)
    #expect(plan.expertStorage.bits == 16)
  }

  @Test func overBudgetContextIsRefused() throws {
    let root = try Self.directory(packed: true)
    defer { try? FileManager.default.removeItem(at: root) }
    #expect(throws: CoreFailure.self) {
      _ = try NativeGemma4ExpertBudget.plan(directory: root, configuration: Self.config(),
        contextTokens: 4096, budgetBytes: 1 << 20, workspaceBytes: 1 << 20)
    }
  }

  @Test func groupScaleIsCountedPerParameter() {
    let four = NativeGemma4ExpertBudget.Storage(bits: 4, groupSize: 64)
    let sixteen = NativeGemma4ExpertBudget.Storage(bits: 16, groupSize: 0)
    #expect(abs(four.bytesPerParameter - 0.53125) < 1e-12)
    #expect(sixteen.bytesPerParameter == 2)
  }

  @Test func perTokenExpertBytesAppliesStorageWidthAndSharedKVLayers() {
    // 26B-A4B geometry: 30 layers, 128 experts, top_k=8, hidden=2816, moe=704 -> 3 * 2816 * 704 = 5,947,392 params/expert.
    let geometry = NativeGemma4ExpertBudget.Geometry(
      layers: 30,
      layerTypes: (0..<30).map { ($0 + 1) % 6 == 0 ? "full_attention" : "sliding_attention" },
      experts: 128, expertsPerToken: 8, hiddenSize: 2816, moeIntermediateSize: 704,
      vocabularySize: 262_144, headCount: 16, headDimension: 256,
      keyValueHeads: 8, globalKeyValueHeads: 2, globalHeadDimension: 512, slidingWindow: 1024)
    let perExpertParams = 3 * 2816 * 704
    let fourBit = NativeGemma4ExpertBudget.Storage(bits: 4, groupSize: 64)
    let plan = NativeGemma4ExpertBudget.Plan(
      geometry: geometry,
      coreParameters: 2_548_120_749,
      expertParameters: perExpertParams * 128 * 30,
      coreStorage: fourBit,
      expertStorage: fourBit,
      contextTokens: 4096,
      budgetBytes: 8_000_000_000,
      workspaceBytes: 256 << 20)
    // 5,947,392 * 8 * 30 * 0.53125 = 758,292,480 bytes (~758 MB/token), not raw parameter count.
    #expect(plan.perTokenExpertBytes == 758_292_480)
    #expect(plan.streamedBytesPerToken == 758_292_480)

    var shared = geometry
    shared.sharedKVLayers = 18
    #expect(shared.ownedLayers == 12)
    #expect(shared.fullAttentionLayers == 2)
    #expect(shared.slidingLayers == 10)
  }
}
