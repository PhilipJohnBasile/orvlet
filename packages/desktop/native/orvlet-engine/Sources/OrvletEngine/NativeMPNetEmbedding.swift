// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Modified by Orvlet: native inference and strict admission; graph adapted from Transformers 5.17.0.
// Copyright 2018 The HuggingFace Inc. team, Microsoft Corporation.
// Copyright (c) 2018, NVIDIA CORPORATION. All rights reserved.
// See third-party/mpnet-adapter-NOTICE.md for source and license.

import Foundation
import Hub
import MLX
import MLXLMCommon
import MLXNN

struct NativeMPNetGeometry: Sendable {
  let dimensions: Int
  let heads: Int
  let layers: Int
  let intermediate: Int
  let positions: Int
  let vocabulary: Int
  let epsilon: Float

  static func inspect(_ config: [String: Any]) throws -> Self {
    func integer(_ name: String, _ range: ClosedRange<Int>) throws -> Int {
      guard let value = config[name] as? NSNumber, CFGetTypeID(value) != CFBooleanGetTypeID(),
        value.doubleValue.isFinite, value.doubleValue == Double(value.intValue), range.contains(value.intValue) else {
        throw NativeEmbeddingSelection.invalid("Invalid MPNet geometry: \(name).")
      }
      return value.intValue
    }
    guard config["model_type"] as? String == "mpnet", config["auto_map"] == nil,
      config["quantization"] == nil, config["quantization_config"] == nil,
      let architectures = config["architectures"] as? [String], architectures.count == 1,
      ["MPNetModel", "MPNetForMaskedLM"].contains(architectures[0]),
      config["hidden_act"] as? String == "gelu", config["type_vocab_size"] == nil,
      try integer("pad_token_id", 1...1) == 1,
      try integer("relative_attention_num_buckets", 32...32) == 32,
      let epsilon = config["layer_norm_eps"] as? NSNumber,
      CFGetTypeID(epsilon) != CFBooleanGetTypeID(), epsilon.doubleValue.isFinite,
      (1e-12...0.001).contains(epsilon.doubleValue) else {
      throw NativeEmbeddingSelection.invalid("Choose a complete dense MPNet sentence encoder with GELU, 32 relative-attention buckets and padding token 1. Other MPNet graphs need their own adapter.")
    }
    let geometry = try Self(dimensions: integer("hidden_size", 1...4096), heads: integer("num_attention_heads", 1...64),
      layers: integer("num_hidden_layers", 1...64), intermediate: integer("intermediate_size", 1...32768),
      positions: integer("max_position_embeddings", 4...8192), vocabulary: integer("vocab_size", 4...262144),
      epsilon: epsilon.floatValue)
    guard geometry.dimensions.isMultiple(of: geometry.heads) else {
      throw NativeEmbeddingSelection.invalid("MPNet hidden size must be divisible by its attention heads.")
    }
    return geometry
  }

  var expectedTensors: [String: [Int]] {
    var tensors: [String: [Int]] = [
      "embeddings.word_embeddings.weight": [vocabulary, dimensions],
      "embeddings.position_embeddings.weight": [positions, dimensions],
      "embeddings.LayerNorm.weight": [dimensions], "embeddings.LayerNorm.bias": [dimensions],
      "encoder.relative_attention_bias.weight": [32, heads],
      "pooler.dense.weight": [dimensions, dimensions], "pooler.dense.bias": [dimensions],
    ]
    for layer in 0..<layers {
      let prefix = "encoder.layer.\(layer)."
      for projection in ["q", "k", "v", "o"] {
        tensors[prefix + "attention.attn.\(projection).weight"] = [dimensions, dimensions]
        tensors[prefix + "attention.attn.\(projection).bias"] = [dimensions]
      }
      tensors[prefix + "intermediate.dense.weight"] = [intermediate, dimensions]
      tensors[prefix + "intermediate.dense.bias"] = [intermediate]
      tensors[prefix + "output.dense.weight"] = [dimensions, intermediate]
      tensors[prefix + "output.dense.bias"] = [dimensions]
      for norm in ["attention.LayerNorm", "output.LayerNorm"] {
        tensors[prefix + norm + ".weight"] = [dimensions]
        tensors[prefix + norm + ".bias"] = [dimensions]
      }
    }
    return tensors
  }

  @concurrent
  func admit(_ directory: URL) async throws {
    try Task.checkCancellation()
    guard ProcessInfo.processInfo.environment["MLX_ENABLE_TF32"] == "0" else {
      throw NativeEmbeddingSelection.invalid("MPNet requires full float32 precision. Restart the engine with MLX_ENABLE_TF32=0 before MLX initializes.")
    }
    let url = directory.appendingPathComponent("model.safetensors")
    let identity = try LocalMLXModel.fileIdentity(url)
    let handle = try FileHandle(forReadingFrom: url)
    defer { try? handle.close() }
    guard identity.size <= 2 << 30, let first = try handle.read(upToCount: 8), first.count == 8 else {
      throw NativeEmbeddingSelection.invalid("Incomplete MPNet safetensors header.")
    }
    let length = first.enumerated().reduce(UInt64(0)) { $0 | UInt64($1.element) << ($1.offset * 8) }
    guard length > 0, length <= 4 << 20, identity.size >= 8 + length,
      let data = try handle.read(upToCount: Int(length)), data.count == Int(length),
      let header = try JSONSerialization.jsonObject(with: data) as? [String: Any] else {
      throw NativeEmbeddingSelection.invalid("Invalid MPNet safetensors header.")
    }
    try NativeEncoderRerankerSelection.validateShard(header, bytes: identity.size - 8 - length,
      expected: expectedTensors, label: "MPNet", positionBuffer: "embeddings.position_ids")
    if let buffer = header["embeddings.position_ids"] as? [String: Any], let offsets = buffer["data_offsets"] as? [UInt64] {
      try handle.seek(toOffset: 8 + length + offsets[0])
      guard let data = try handle.read(upToCount: positions * 8) else {
        throw NativeEmbeddingSelection.invalid("Incomplete MPNet position buffer.")
      }
      try NativeEncoderRerankerSelection.validatePositionBuffer(data, positions: positions, maximum: 8192, label: "MPNet")
    }
    let files = LanguageModelConfigurationFromHub(modelFolder: directory)
    guard let config = try await files.tokenizerConfig else { throw NativeEmbeddingSelection.invalid("MPNet tokenizer configuration is missing.") }
    let tokenizerData = try await files.tokenizerData
    _ = try NativeMLXTokenizerLoader.mpnetConfiguration(config, data: tokenizerData, vocabulary: vocabulary)
    try Task.checkCancellation()
    guard try LocalMLXModel.fileIdentity(url) == identity else { throw NativeEmbeddingSelection.invalid("MPNet weights changed during admission.") }
  }
}

/// One tensor owner inside the existing selected embedding model; encode has no suspension point.
actor NativeMPNetEncoder {
  private let geometry: NativeMPNetGeometry
  private let selection: NativeEmbeddingSelection
  private var weights: [String: MLXArray] = [:]
  private var tokenizer: (any MLXLMCommon.Tokenizer)?

  private init(selection: NativeEmbeddingSelection, geometry: NativeMPNetGeometry) {
    self.selection = selection; self.geometry = geometry
  }

  static func load(_ selection: NativeEmbeddingSelection, geometry: NativeMPNetGeometry) async throws -> NativeMPNetEncoder {
    let encoder = NativeMPNetEncoder(selection: selection, geometry: geometry)
    try await encoder.prepare()
    return encoder
  }

  private func prepare() async throws {
    try selection.validate(); try Task.checkCancellation()
    // Re-admit against the hashed selection before loading; no pre-hash inspection can bless a replacement file.
    try await geometry.admit(selection.choice.directory)
    try selection.validate(); try Task.checkCancellation()
    let tokenizer = try await NativeMLXTokenizerLoader().load(from: selection.choice.directory)
    try selection.validate(); try Task.checkCancellation()
    try Device.withDefaultDevice(.gpu) {
      var loaded = try MLX.loadArrays(url: selection.choice.directory.appendingPathComponent("model.safetensors"))
      loaded.removeValue(forKey: "embeddings.position_ids") // Its complete contents were admitted first.
      guard Set(loaded.keys) == Set(geometry.expectedTensors.keys) else {
        throw NativeEmbeddingSelection.invalid("MPNet parameter coverage changed after admission.")
      }
      for (name, shape) in geometry.expectedTensors {
        guard let value = loaded[name], value.shape == shape,
          [.float16, .bfloat16, .float32].contains(value.dtype) else {
          throw NativeEmbeddingSelection.invalid("MPNet parameter shape or dtype changed: \(name).")
        }
      }
      weights = loaded.mapValues { $0.asType(.float32) }
      eval(Array(weights.values))
    }
    try selection.validate(); try Task.checkCancellation()
    self.tokenizer = tokenizer
  }

  /// Bidirectional MPNet distance buckets: exact near positions, logarithmic farther positions.
  static func relativeBuckets(_ relative: MLXArray) -> MLXArray {
    let distance = abs(relative)
    let large = minimum(8 + floor(log(maximum(distance, 1).asType(.float32) / 8) / Float(log(16.0)) * 8).asType(.int32), 15)
    return (relative .> 0).asType(.int32) * 16 + which(distance .< 8, distance, large)
  }

  static func positions(_ inputs: MLXArray) -> MLXArray {
    let mask = (inputs .!= 1).asType(.int32)
    return cumsum(mask, axis: 1) * mask + 1
  }

  private func hiddenStates(_ tokens: [Int]) throws -> MLXArray {
    guard !tokens.isEmpty, tokens.count <= selection.choice.maximumTokens,
      tokens.count + 1 < geometry.positions, tokens.allSatisfy({ (0..<geometry.vocabulary).contains($0) }) else {
      throw NativeEmbeddingSelection.invalid("MPNet token IDs or positions are outside the admitted encoder bounds.")
    }
    func tensor(_ name: String) throws -> MLXArray {
      guard let value = weights[name] else { throw NativeEmbeddingSelection.invalid("Missing MPNet tensor: \(name).") }
      return value
    }
    func linear(_ input: MLXArray, _ prefix: String) throws -> MLXArray {
      try matmul(input, tensor(prefix + ".weight").T) + tensor(prefix + ".bias")
    }
    func norm(_ input: MLXArray, _ prefix: String) throws -> MLXArray {
      try MLXFast.layerNorm(input, weight: tensor(prefix + ".weight"), bias: tensor(prefix + ".bias"), eps: geometry.epsilon)
    }
    let input = MLXArray(tokens.map(Int32.init)).reshaped(1, tokens.count)
    var hidden = try norm(take(tensor("embeddings.word_embeddings.weight"), input, axis: 0)
      + take(tensor("embeddings.position_embeddings.weight"), Self.positions(input), axis: 0), "embeddings.LayerNorm")
    let sequence = arange(tokens.count, dtype: .int32)
    let buckets = Self.relativeBuckets(sequence.reshaped(1, tokens.count) - sequence.reshaped(tokens.count, 1))
    let bias = try take(tensor("encoder.relative_attention_bias.weight"), buckets, axis: 0)
      .transposed(2, 0, 1).reshaped(1, geometry.heads, tokens.count, tokens.count)
    let headSize = geometry.dimensions / geometry.heads
    for layer in 0..<geometry.layers {
      try Task.checkCancellation()
      let prefix = "encoder.layer.\(layer)."
      func projection(_ name: String) throws -> MLXArray {
        try linear(hidden, prefix + "attention.attn." + name)
          .reshaped(1, tokens.count, geometry.heads, headSize).transposed(0, 2, 1, 3)
      }
      let query = try projection("q"), key = try projection("k"), value = try projection("v")
      let scores = matmul(query, key.transposed(0, 1, 3, 2)) / Float(sqrt(Double(headSize))) + bias
      let attended = matmul(softmax(scores, axis: -1, precise: true), value)
        .transposed(0, 2, 1, 3).reshaped(1, tokens.count, geometry.dimensions)
      hidden = try norm(linear(attended, prefix + "attention.attn.o") + hidden, prefix + "attention.LayerNorm")
      hidden = try norm(linear(gelu(linear(hidden, prefix + "intermediate.dense")), prefix + "output.dense")
        + hidden, prefix + "output.LayerNorm")
    }
    return hidden
  }

  func encode(_ text: String, policy: NativeEmbeddingInputPolicy, contextTokens: Int?,
    checkpointPipeline: Bool = false) throws -> (vector: [Double], promptTokens: Int) {
    guard let tokenizer else { throw NativeEmbeddingSelection.invalid("The MPNet encoder is not loaded.") }
    try selection.validate(); try Task.checkCancellation()
    let result = try Device.withDefaultDevice(.gpu) {
      try NativeSentenceEmbeddingEvaluation.encode(text, tokenizer: tokenizer, selected: selection.choice,
        policy: policy, contextTokens: contextTokens, checkpointPipeline: checkpointPipeline, hiddenStates: hiddenStates)
    }
    try selection.validate(); try Task.checkCancellation()
    return result
  }
}
