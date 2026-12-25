// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import MLXLLM
import MLXNN
import Testing
@testable import OrvletEngine

/// Mixed per-module bit loader (specs/orvlet-engine-flint-bits-row-2170.md). The structure tests build a small Flint
/// with the published widths; the real-checkpoint test is opt-in (`ORVLET_ENGINE_TEST_FLINT_FOLDER`).
@Suite(.serialized) struct NativeFlintBitsRow2170Tests {
  init() { MetalLibraryAnchor.register }

  static func configuration() throws -> NativeFlintConfiguration {
    try NativeFlintConfiguration(data: NativeFlintArchitectureRow2036Tests.data(["head_dim": 64, "hidden_size": 128,
      "num_attention_heads": 4, "num_key_value_heads": 2, "vocab_size": 256, "num_hidden_layers": 4, "sliding_window": 6,
      "moe_intermediate_size": 64, "shared_expert_intermediate_size": 64, "intermediate_size": 128]))
  }

  /// Tensors of a small Flint as a published INT4 build stores them: packed words, scales and biases per quantized module.
  static func publishedTensors(_ configuration: NativeFlintConfiguration, widths: (String) -> Int) -> [String: MLXArray] {
    MLXRandom.seed(5)
    let source = NativeFlintModel(configuration)
    source.quantizesFullAttentionKV = false
    var weights: [String: MLXArray] = [:]
    for (key, value) in source.parameters().flattened() where !key.hasPrefix("model.embed_tokens") { weights[key] = value }
    // Quantize each matrix at the width `widths(path)` says, the way mlx writes a build.
    var result: [String: MLXArray] = [:]
    var seen = Set<String>()
    for (key, value) in weights {
      guard key.hasSuffix(".weight"), value.ndim >= 2, !key.contains("_norm") && !key.contains("layernorm") && !key.hasSuffix("norm.weight"),
        !key.hasSuffix(".gate.weight") else { result[key] = value; continue }
      let path = String(key.dropLast(".weight".count))
      let q = MLX.quantized(value * 0.1, groupSize: 64, bits: widths(path), mode: .affine)
      result[key] = q.wq; result["\(path).scales"] = q.scales; result["\(path).biases"] = q.biases ?? MLXArray.zeros(like: q.scales)
      seen.insert(path)
    }
    let embedding = MLXRandom.normal([configuration.vocabularySize, configuration.hiddenSize]) * 0.1
    let q = MLX.quantized(embedding, groupSize: 64, bits: widths("model.embed_tokens"), mode: .affine)
    result["model.embed_tokens.weight"] = q.wq; result["model.embed_tokens.scales"] = q.scales
    result["model.embed_tokens.biases"] = q.biases ?? MLXArray.zeros(like: q.scales)
    return result
  }

  static func expected(_ path: String) -> Int { path == "model.embed_tokens" ? 8 : 4 }

  @Test func theWidthComesFromEachModulesTensors() {
    // 4 groups of 64 values per row is 256 values: 64 words hold them at 8 bits, 32 words at 4 bits.
    let words = MLXArray.zeros([4, 64], dtype: .uint32)
    #expect(NativeFlintModel.inferredBits(words: words, scales: MLXArray.zeros([4, 4]), groupSize: 64) == 8)
    #expect(NativeFlintModel.inferredBits(words: MLXArray.zeros([4, 32], dtype: .uint32), scales: MLXArray.zeros([4, 4]), groupSize: 64) == 4)
    #expect(NativeFlintModel.inferredBits(words: words, scales: MLXArray.zeros([4, 3]), groupSize: 64) == nil, "not a whole width")
    #expect(NativeFlintModel.inferredBits(words: words, scales: MLXArray.zeros([5, 4]), groupSize: 64) == nil, "row counts differ")
  }

  @Test func theDeclaredMixOfWidthsLoadsAndRunsAndIsAppliedPerModule() throws {
    let config = try Self.configuration()
    let model = NativeFlintModel(config)
    model.quantizesFullAttentionKV = false
    let tensors = model.sanitize(weights: Self.publishedTensors(config, widths: Self.expected))
    try model.update(parameters: ModuleParameters.unflattened(tensors), verify: [.all])
    let kinds = Dictionary(uniqueKeysWithValues: model.leafModules().flattened().compactMap { path, module -> (String, Int)? in
      (module as? Quantized).map { (path, $0.bits) }
    })
    #expect(kinds["model.embed_tokens"] == 8)
    #expect(kinds["lm_head"] == 4 && kinds["model.layers.1.self_attn.q_proj"] == 4)
    #expect(kinds["model.layers.1.mlp.switch_mlp.gate_proj"] == 4)
    let logits = model(MLXArray([Int32(1), 2, 3])[.newAxis, .ellipsis], cache: nil)
    eval(logits)
    #expect(logits.shape == [1, 3, 256] && abs(logits).max().item(Float.self).isFinite)
  }

  @Test func aModuleWithAnUnexpectedWidthStopsTheLoadNamingItsTensor() throws {
    let config = try Self.configuration()
    for (bad, width) in [("model.layers.1.self_attn.q_proj", 8), ("lm_head", 8), ("model.layers.2.mlp.switch_mlp.up_proj", 8), ("model.embed_tokens", 4)] {
      let model = NativeFlintModel(config)
      model.quantizesFullAttentionKV = false
      let tensors = model.sanitize(weights: Self.publishedTensors(config) { $0 == bad ? width : Self.expected($0) })
      do {
        try model.update(parameters: ModuleParameters.unflattened(tensors), verify: [.all])
        Issue.record("\(bad) at \(width) bits must not load")
      } catch {
        // The loader's mismatch error carries the tensor path as its components, in order, ending at `weight`.
        let text = "\(error)"
        let parts = bad.split(separator: ".").map { "\"\($0)\"" } + ["\"weight\""]
        var cursor = text.startIndex
        for part in parts {
          if let found = text.range(of: part, range: cursor..<text.endIndex) { cursor = found.upperBound }
          else { Issue.record("the error must name \(bad); missing \(part) in \(text)"); break }
        }
      }
    }
  }

  @Test(.enabled(if: NativeFlintLongContextRow2037Tests.folder != nil), .flintCheckpoint)
  func theRealBuildLoadsWithItsPublishedWidths() async throws {
    let directory = URL(fileURLWithPath: try #require(NativeFlintLongContextRow2037Tests.folder))
    await NativeQwenArchitectureRegistration.register()
    let container = try await LLMModelFactory.shared.loadContainer(from: directory, using: NativeMLXTokenizerLoader())
    let widths: [String: Int] = await container.perform { context in
      Dictionary(uniqueKeysWithValues: (context.model as? Module)?.leafModules().flattened().compactMap { path, module -> (String, Int)? in
        (module as? Quantized).map { (path, $0.bits) }
      } ?? [])
    }
    #expect(widths["model.embed_tokens"] == 8 && widths["lm_head"] == 4)
    #expect(widths["model.layers.5.self_attn.q_proj"] == 4 && widths["model.layers.10.mlp.switch_mlp.down_proj"] == 4)
    #expect(widths["model.layers.10.mlp.shared_expert.up_proj"] == 4 && widths["model.layers.0.mlp.gate_proj"] == 4)
    print("FLINT_BITS \(Dictionary(grouping: widths.values, by: { $0 }).mapValues(\.count))")
  }
}
