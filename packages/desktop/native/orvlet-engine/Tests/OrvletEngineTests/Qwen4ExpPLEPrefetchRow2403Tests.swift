// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import MLXLMCommon
import MLXNN
import Testing

@testable import OrvletEngine

/// Row 2403: a PLE table read ahead of the forward returns exactly the rows the blocking read
/// would, so the overlapped and non-overlapped paths cannot disagree.
@Suite(.serialized) struct Qwen4ExpPLEPrefetchRow2403Tests {
  /// A BF16 `ngram_table.bin`-shaped safetensors file: one `weight` `[rows, dimensions]` tensor
  /// with the metadata the merged-table loader requires.
  static func writeTable(rows: Int, dimensions: Int, to url: URL) throws {
    var data = Data()
    for row in 0..<rows {
      for column in 0..<dimensions {
        var bits = Float16(Float((row * 31 + column * 7) % 251) / 251).bitPattern.littleEndian
        withUnsafeBytes(of: &bits) { data.append(contentsOf: $0) }
      }
    }
    let header: [String: Any] = [
      "weight": ["dtype": "BF16", "shape": [rows, dimensions], "data_offsets": [0, data.count]],
      "__metadata__": ["format": "mlx-serve-ngram", "bits": "16", "group_size": "0"],
    ]
    let json = try JSONSerialization.data(withJSONObject: header, options: [.sortedKeys])
    var length = UInt64(json.count).littleEndian
    var file = Data()
    withUnsafeBytes(of: &length) { file.append(contentsOf: $0) }
    file.append(json)
    file.append(data)
    try file.write(to: url)
  }

  static func contract() -> NativeQwen4ExpContract.PLE {
    NativeQwen4ExpContract.PLE(
      decoderLayers: [1], embedDimensions: 64, kernel: 4, ngram: 3, headsPerNgram: 2,
      vocabularyBase: 100, divisibleBy: 128, parts: 1, seed: 7, eos: 0)
  }

  @Test func prefetchedRowsEqualBlockingRows() throws {
    let ple = Self.contract()
    let layout = NativeQwen4ExpPLELayout(ple, vocabulary: 4_096, pleIndex: 0)
    let url = FileManager.default.temporaryDirectory
      .appendingPathComponent("w63-ple-\(UUID().uuidString).safetensors")
    defer { try? FileManager.default.removeItem(at: url) }
    try Self.writeTable(rows: Int(layout.paddedRows), dimensions: ple.rowDimensions, to: url)

    let table = try NativeQwen4ExpPLEFileTable(mergedTable: url, layout: layout, ple: ple)
    let rows: [Int64] = [0, 3, 17, 255, layout.paddedRows - 1]
    let blocking = try table.gather(rows)

    // The prefetch path must return the same values, and a later gather must still be correct.
    table.prefetch(rows)
    let prefetched = try table.gather(rows)
    #expect(prefetched == blocking)
    #expect(try table.gather(rows) == blocking)

    // A prefetch for one request does not corrupt another request's gather.
    table.prefetch([1, 2, 3])
    #expect(try table.gather(rows) == blocking)
  }

  @Test func prefetchPopulatesAndReusesBoundedRowCache() throws {
    let ple = Self.contract()
    let layout = NativeQwen4ExpPLELayout(ple, vocabulary: 4_096, pleIndex: 0)
    let url = FileManager.default.temporaryDirectory
      .appendingPathComponent("row2403-ple-lru-\(UUID().uuidString).safetensors")
    defer { try? FileManager.default.removeItem(at: url) }
    try Self.writeTable(rows: Int(layout.paddedRows), dimensions: ple.rowDimensions, to: url)

    let table = try NativeQwen4ExpPLEFileTable(
      mergedTable: url, layout: layout, ple: ple, rowCachePolicy: .bounded(bytes: 4 << 20))
    let rows: [Int64] = [0, 3, 17, 255, layout.paddedRows - 1]
    table.prefetch(rows)
    let first = try table.gather(rows)
    let afterFirst = try #require(table.rowCacheCounters)
    #expect(afterFirst.residentRows == rows.count)

    // Second prefetch + gather must serve entirely from the bounded LRU cache (hits increase, misses unchanged).
    table.prefetch(rows)
    let second = try table.gather(rows)
    #expect(second == first)
    let afterSecond = try #require(table.rowCacheCounters)
    #expect(afterSecond.hits >= afterFirst.hits + rows.count)
    #expect(afterSecond.misses == afterFirst.misses)
  }

  @Test func qwen35MoEStacksPerExpertSafetensorsWeightsIntoSwitchMLP() {
    let weights: [String: MLXArray] = [
      "model.language_model.layers.0.mlp.experts.0.gate_proj.weight": MLXArray.ones([4, 2]),
      "model.language_model.layers.0.mlp.experts.1.gate_proj.weight": MLXArray.ones([4, 2]) * 2,
      "model.language_model.layers.0.mlp.experts.0.up_proj.weight": MLXArray.ones([4, 2]) * 3,
      "model.language_model.layers.0.mlp.experts.1.up_proj.weight": MLXArray.ones([4, 2]) * 4,
      "model.language_model.layers.0.mlp.experts.0.down_proj.weight": MLXArray.ones([2, 4]) * 5,
      "model.language_model.layers.0.mlp.experts.1.down_proj.weight": MLXArray.ones([2, 4]) * 6,
    ]
    let stacked = NativeQwen35MoEPerExpertStacker.stackPerExpertWeights(weights, hiddenLayers: 1, numExperts: 2)
    #expect(stacked["model.language_model.layers.0.mlp.switch_mlp.gate_proj.weight"]?.shape == [2, 4, 2])
    #expect(stacked["model.language_model.layers.0.mlp.switch_mlp.up_proj.weight"]?.shape == [2, 4, 2])
    #expect(stacked["model.language_model.layers.0.mlp.switch_mlp.down_proj.weight"]?.shape == [2, 2, 4])
    #expect(stacked["model.language_model.layers.0.mlp.experts.0.up_proj.weight"] == nil)
  }

  @Test func prefetchIsOffWhenTheEnvironmentAsksForThePlainPath() {
    setenv("ORVLET_QWEN4_PLE_PREFETCH", "0", 1)
    #expect(NativeQwen4ExpPLEPrefetch.enabled == false)
    setenv("ORVLET_QWEN4_PLE_PREFETCH", "on", 1)
    #expect(NativeQwen4ExpPLEPrefetch.enabled)
    unsetenv("ORVLET_QWEN4_PLE_PREFETCH")
    #expect(NativeQwen4ExpPLEPrefetch.enabled)
  }

  /// Row 2403 + mixed-precision low-bit: a `.model`-namespace `qwen4_exp` model with 4-bit
  /// `lm_head` / `embed_tokens`, 2-bit `switch_mlp` routed experts, and a file-backed PLE table
  /// produces bit-identical logits with `ORVLET_QWEN4_PLE_PREFETCH=1` and `=0`.
  @Test func mixedPrecisionFourBitHeadAndTwoBitExpertsMatchBetweenPrefetchOnAndOff() throws {
    MetalLibraryAnchor.register
    let ple = Self.contract()
    let text: [String: Any] = [
      "model_type": "qwen4_exp_text", "dtype": "float32", "mamba_ssm_dtype": "float32",
      "hidden_size": 64, "num_hidden_layers": 2, "num_attention_heads": 4,
      "num_key_value_heads": 2, "head_dim": 16, "linear_num_key_heads": 2,
      "linear_num_value_heads": 4, "linear_key_head_dim": 32, "linear_value_head_dim": 16,
      "linear_conv_kernel_dim": 4, "num_experts": 4, "num_experts_per_tok": 2,
      "moe_intermediate_size": 64, "shared_expert_intermediate_size": 64,
      "rms_norm_eps": 1e-6, "vocab_size": 64, "max_position_embeddings": 4096,
      "hc_count": 4, "hc_lowrank": 32,
      "layer_types": ["linear_attention", "linear_attention"],
      "ple_layer_ids": [2], "ple_embed_dim": ple.embedDimensions,
      "ple_conv_kernel_size": ple.kernel, "ngram_size": ple.ngram,
      "heads_per_ngram": ple.headsPerNgram, "ngram_vocab_size_base": ple.vocabularyBase,
      "make_ngram_vocab_size_divisible_by": ple.divisibleBy, "split_ngram_parts": ple.parts,
      "seed": ple.seed, "eos_token_id": ple.eos,
      "indexer_n_heads": 2, "indexer_kv_heads": 1, "indexer_head_dim": 16,
      "indexer_budget": 8, "indexer_compress_ratio": 4, "output_gate_type": "sigmoid",
      "rope_parameters": [
        "rope_type": "default", "rope_theta": 10_000, "partial_rotary_factor": 0.5,
        "mrope_section": [2, 1, 1], "mrope_interleaved": true,
      ],
    ]
    let quant: [String: Any] = [
      "bits": 4, "group_size": 32, "mode": "affine",
      "lm_head": ["bits": 4, "group_size": 32, "mode": "affine"],
      "model.embed_tokens": ["bits": 4, "group_size": 32, "mode": "affine"],
      "model.layers.1.mlp.switch_mlp.gate_proj": ["bits": 2, "group_size": 32, "mode": "affine"],
      "model.layers.1.mlp.switch_mlp.up_proj": ["bits": 2, "group_size": 32, "mode": "affine"],
      "model.layers.1.mlp.switch_mlp.down_proj": ["bits": 2, "group_size": 32, "mode": "affine"],
    ]
    let config: [String: Any] = [
      "model_type": "qwen4_exp", "architectures": ["Qwen4ExpForConditionalGeneration"],
      "tie_word_embeddings": false, "text_config": text,
      "quantization": quant, "quantization_config": quant,
    ]
    let data = try JSONSerialization.data(withJSONObject: config, options: [.sortedKeys])
    let contract = try NativeQwen4ExpContract(data: data)
    #expect(contract.namespace == .model)

    let layout = NativeQwen4ExpPLELayout(ple, vocabulary: contract.vocabularySize, pleIndex: 0)
    let url = FileManager.default.temporaryDirectory
      .appendingPathComponent("row2403-mixed-ple-\(UUID().uuidString).safetensors")
    defer { try? FileManager.default.removeItem(at: url) }
    try Self.writeTable(rows: Int(layout.paddedRows), dimensions: ple.rowDimensions, to: url)
    let table = try NativeQwen4ExpPLEFileTable(mergedTable: url, layout: layout, ple: ple)

    let model = try NativeQwen4ExpModel(contract, tables: [1: table])
    let perLayer: [String: (Int, Int)] = [
      "lm_head": (32, 4),
      "model.embed_tokens": (32, 4),
      "model.layers.1.mlp.switch_mlp.gate_proj": (32, 2),
      "model.layers.1.mlp.switch_mlp.up_proj": (32, 2),
      "model.layers.1.mlp.switch_mlp.down_proj": (32, 2),
    ]
    try EnginePartialQuantization.quantize(model: model) { path, _ in
      guard let spec = perLayer[path] else { return nil }
      return (spec.0, spec.1, .affine)
    }
    try model.prepare()
    #expect((model.head as? QuantizedLinear)?.bits == 4)

    let tokens = MLXArray([Int32(2), 5, 9, 13, 17, 21]).reshaped(1, 6)
    defer { unsetenv("ORVLET_QWEN4_PLE_PREFETCH") }

    setenv("ORVLET_QWEN4_PLE_PREFETCH", "0", 1)
    let blocking = model(tokens, cache: try model.newCache(parameters: nil))
    eval(blocking)

    setenv("ORVLET_QWEN4_PLE_PREFETCH", "1", 1)
    let prefetched = model(tokens, cache: try model.newCache(parameters: nil))
    eval(prefetched)

    let maxDiff = abs(blocking - prefetched).max().item(Float.self)
    #expect(maxDiff == 0, "mixed-precision PLE prefetch diverged from blocking path by \(maxDiff)")
  }
}
