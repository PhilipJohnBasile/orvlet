// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import Testing
@testable import OrvletEngine

struct Qwen3EmbeddingFamilyTests {
  typealias Geometry = NativeDecoderEmbeddingSelection.Geometry

  private func configuration(_ geometry: Geometry) -> [String: Any] {
    // Independent published geometry, including the larger checkpoints' different
    // vocabulary and the untied 8B configuration. See specs/qwen-embedding-compatibility.md.
    let values: [Int]
    switch geometry {
    case .small: values = [1024, 28, 16, 3072, 151669, 32768]
    case .medium: values = [2560, 36, 32, 9728, 151665, 40960]
    case .large: values = [4096, 36, 32, 12288, 151665, 40960]
    }
    return ["model_type": "qwen3", "architectures": ["Qwen3ForCausalLM"],
      "hidden_size": values[0], "num_hidden_layers": values[1], "num_attention_heads": values[2],
      "intermediate_size": values[3], "vocab_size": values[4], "max_position_embeddings": values[5],
      "num_key_value_heads": 8, "head_dim": 128, "hidden_act": "silu", "rms_norm_eps": 0.000001,
      "rope_theta": 1_000_000.0, "attention_bias": false, "tie_word_embeddings": geometry != .large,
      "use_sliding_window": false, "torch_dtype": "bfloat16", "rope_scaling": NSNull()]
  }

  private func validate(_ config: [String: Any], dimension: Int) throws -> Geometry {
    let modules: [[String: Any]] = [
      ["idx": 0, "path": "", "type": "sentence_transformers.models.Transformer"],
      ["idx": 1, "path": "1_Pooling", "type": "sentence_transformers.models.Pooling"],
      ["idx": 2, "path": "2_Normalize", "type": "sentence_transformers.models.Normalize"],
    ]
    return try NativeDecoderEmbeddingSelection.validateConfiguration(config, modules: modules,
      pooling: ["word_embedding_dimension": dimension, "pooling_mode_lasttoken": true, "include_prompt": true],
      prompts: ["prompts": ["query": "Instruct: Retrieve documents\nQuery:", "document": ""],
        "default_prompt_name": NSNull(), "similarity_fn_name": "cosine"])
  }

  @Test func acceptsEveryOfficialDenseEmbeddingGeometry() throws {
    for (geometry, dimension) in [(Geometry.small, 1024), (.medium, 2560), (.large, 4096)] {
      #expect(try validate(configuration(geometry), dimension: dimension) == geometry)
    }
  }

  @Test func rejectsMixedGeometryWrongPoolingAndSyntheticLMHeadConfiguration() {
    for geometry in Geometry.allCases {
      let config = configuration(geometry)
      let mismatched = config.merging(["num_hidden_layers": 30]) { _, new in new }
      #expect(throws: (any Error).self) { try validate(mismatched, dimension: geometry.dimensions) }
      #expect(throws: (any Error).self) { try validate(config, dimension: 384) }
    }
    let wrongTying = configuration(.large).merging(["tie_word_embeddings": true]) { _, new in new }
    #expect(throws: (any Error).self) { try validate(wrongTying, dimension: 4096) }
  }

  @Test func shapesMatchPublishedTensorCountsAndByteTotals() {
    for (geometry, count, bytes) in [(Geometry.small, 310, UInt64(1_191_553_024)),
      (.medium, 398, 8_043_548_672), (.large, 398, 15_134_590_976)] {
      let shapes = NativeDecoderEmbeddingSelection.expectedTensors(geometry: geometry)
      let actualBytes = shapes.values.reduce(UInt64(0)) { $0 + $1.reduce(UInt64(2)) { $0 * UInt64($1) } }
      #expect(shapes.count == count)
      #expect(actualBytes == bytes)
      #expect(shapes["lm_head.weight"] == nil)
    }
    let medium = NativeDecoderEmbeddingSelection.expectedTensors(geometry: .medium)
    #expect(medium["layers.35.self_attn.q_proj.weight"] == [4096, 2560])
    #expect(medium["layers.35.self_attn.k_proj.weight"] == [1024, 2560])
    let large = NativeDecoderEmbeddingSelection.expectedTensors(geometry: .large)
    #expect(large["layers.35.mlp.down_proj.weight"] == [4096, 12288])
  }

  private func shard(_ geometry: Geometry, names: Set<String>) -> (header: [String: Any], bytes: UInt64) {
    var header: [String: Any] = [:], offset: UInt64 = 0
    let tensors = NativeDecoderEmbeddingSelection.expectedTensors(geometry: geometry)
    for name in names.sorted() {
      let shape = tensors[name]!
      let size = shape.reduce(UInt64(2)) { $0 * UInt64($1) }
      header[name] = ["dtype": "BF16", "shape": shape, "data_offsets": [offset, offset + size]]
      offset += size
    }
    return (header, offset)
  }

  private func index(_ geometry: Geometry) -> [String: Any] {
    let tensors = NativeDecoderEmbeddingSelection.expectedTensors(geometry: geometry)
    let total = tensors.values.reduce(UInt64(0)) { $0 + $1.reduce(UInt64(2)) { $0 * UInt64($1) } }
    let map = Dictionary(uniqueKeysWithValues: tensors.keys.sorted().enumerated().map {
      ($0.element, $0.offset % 2 == 0 ? "model-00001-of-00002.safetensors" : "model-00002-of-00002.safetensors")
    })
    return ["metadata": ["total_size": total], "weight_map": map]
  }

  @Test func admitsShardsOnlyWhenIndexAndEveryTensorAgree() throws {
    for geometry in Geometry.allCases {
      let map = try NativeDecoderEmbeddingSelection.validateWeightIndex(index(geometry), geometry: geometry)
      for file in Set(map.values) {
        let names = Set(map.filter { $0.value == file }.keys), contents = shard(geometry, names: Set(map.filter { $0.value == file }.keys))
        try NativeDecoderEmbeddingSelection.validateTensorHeader(contents.header, dataBytes: contents.bytes, geometry: geometry, names: names)
        #expect(throws: (any Error).self) {
          try NativeDecoderEmbeddingSelection.validateTensorHeader(contents.header, dataBytes: contents.bytes, geometry: geometry)
        }
      }
    }
  }

  @Test func rejectsMissingExtraTraversalAndIncorrectIndexByteTotals() {
    let original = index(.medium)
    let originalMap = original["weight_map"] as! [String: String]
    var missing = originalMap; missing.removeValue(forKey: "norm.weight")
    var extra = originalMap; extra["lm_head.weight"] = "model-00001-of-00002.safetensors"
    var traversal = originalMap; traversal["norm.weight"] = "../model-00001-of-00002.safetensors"
    var absolute = originalMap; absolute["norm.weight"] = "/tmp/model-00001-of-00002.safetensors"
    for map in [missing, extra, traversal, absolute] {
      var invalid = original; invalid["weight_map"] = map
      #expect(throws: (any Error).self) { try NativeDecoderEmbeddingSelection.validateWeightIndex(invalid, geometry: .medium) }
    }
    var invalid = original; invalid["metadata"] = ["total_size": 1]
    #expect(throws: (any Error).self) { try NativeDecoderEmbeddingSelection.validateWeightIndex(invalid, geometry: .medium) }
    #expect(throws: (any Error).self) { try NativeDecoderEmbeddingSelection.validateWeightIndex(original, geometry: .large) }
  }

  @Test func rejectsEmptyAssignmentWrongShardShapeAndNoncontiguousOffsets() {
    let names: Set<String> = ["norm.weight"]
    let correct = shard(.large, names: names)
    #expect(throws: (any Error).self) {
      try NativeDecoderEmbeddingSelection.validateTensorHeader(correct.header, dataBytes: correct.bytes, geometry: .large, names: [])
    }
    let wrongShape: [String: Any] = ["norm.weight": ["dtype": "BF16", "shape": [1024], "data_offsets": [0, 2048]]]
    #expect(throws: (any Error).self) {
      try NativeDecoderEmbeddingSelection.validateTensorHeader(wrongShape, dataBytes: 2048, geometry: .large, names: names)
    }
    let gap: [String: Any] = ["norm.weight": ["dtype": "BF16", "shape": [4096], "data_offsets": [2, 8194]]]
    #expect(throws: (any Error).self) {
      try NativeDecoderEmbeddingSelection.validateTensorHeader(gap, dataBytes: 8194, geometry: .large, names: names)
    }
  }

  @Test func refusesExtraAndMissingFilesBeforeModelLoading() throws {
    let directory = FileManager.default.temporaryDirectory.appendingPathComponent("qwen-shards-\(UUID().uuidString)")
    try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: directory) }
    let first = "model-00001-of-00002.safetensors", second = "model-00002-of-00002.safetensors"
    try Data([1]).write(to: directory.appendingPathComponent(first))
    #expect(throws: (any Error).self) { try NativeDecoderEmbeddingSelection.validateWeightFiles(directory, expected: [first, second]) }
    try Data([1]).write(to: directory.appendingPathComponent(second))
    try NativeDecoderEmbeddingSelection.validateWeightFiles(directory, expected: [first, second])
    try Data([1]).write(to: directory.appendingPathComponent("model.safetensors"))
    #expect(throws: (any Error).self) { try NativeDecoderEmbeddingSelection.validateWeightFiles(directory, expected: [first, second]) }
  }

  @Test func largerModelsUseTheirOwnVocabularyAndScratchAdmission() throws {
    try NativeDecoderEmbeddingModel.validateTokenIDs([151668], geometry: .small)
    for geometry in [Geometry.medium, .large] {
      try NativeDecoderEmbeddingModel.validateTokenIDs([151664], geometry: geometry)
      #expect(throws: (any Error).self) { try NativeDecoderEmbeddingModel.validateTokenIDs([151665], geometry: geometry) }
      #expect(try NativeDecoderEmbeddingModel.scratchBytes(tokenCount: 4096, geometry: geometry)
        > NativeDecoderEmbeddingModel.scratchBytes(tokenCount: 4096, geometry: .small))
    }
  }
}
