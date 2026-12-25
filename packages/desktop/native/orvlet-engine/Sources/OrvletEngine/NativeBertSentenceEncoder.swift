// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import MLXLMCommon
import MLXNN

/// The selected embedding model retains this sole tensor owner and its existing governor leases.
actor NativeBertSentenceEncoder {
  private let geometry: NativeBertSentenceGeometry
  private let selection: NativeEmbeddingSelection
  private var weights: [String: MLXArray] = [:]
  private var tokenizer: (any MLXLMCommon.Tokenizer)?

  private init(selection: NativeEmbeddingSelection, geometry: NativeBertSentenceGeometry) {
    self.selection = selection; self.geometry = geometry
  }

  static func load(_ selection: NativeEmbeddingSelection, geometry: NativeBertSentenceGeometry) async throws -> NativeBertSentenceEncoder {
    let encoder = NativeBertSentenceEncoder(selection: selection, geometry: geometry)
    try await encoder.prepare()
    return encoder
  }

  private func prepare() async throws {
    try selection.validate(); try Task.checkCancellation()
    let directory = selection.choice.directory
    guard let config = try await NativeDecoderEmbeddingSelection.json(directory, "config.json") as? [String: Any] else {
      throw NativeEmbeddingSelection.invalid("Invalid dense sentence encoder configuration.")
    }
    // Admission is repeated against the hashed selection, including the original position buffer.
    _ = try await NativeBertSentenceAdmission.inspect(directory, config: config)
    try selection.validate(); try Task.checkCancellation()
    let tokenizer = try await NativeMLXTokenizerLoader().load(from: directory)
    try selection.validate(); try Task.checkCancellation()
    try Device.withDefaultDevice(.gpu) {
      var loaded = try NativeBertSentenceAdmission.canonicalTensors(MLX.loadArrays(url: directory.appendingPathComponent("model.safetensors")))
      loaded.removeValue(forKey: "bert.embeddings.position_ids")
      guard Set(loaded.keys) == Set(geometry.expectedTensors.keys) else {
        throw NativeEmbeddingSelection.invalid("Dense sentence encoder parameter coverage changed after admission.")
      }
      for (name, shape) in geometry.expectedTensors {
        guard let value = loaded[name], value.shape == shape, [.float16, .bfloat16, .float32].contains(value.dtype) else {
          throw NativeEmbeddingSelection.invalid("Dense sentence encoder parameter shape or dtype changed: \(name).")
        }
      }
      weights = loaded.mapValues { $0.asType(.float32) }
      eval(Array(weights.values))
    }
    try selection.validate(); try Task.checkCancellation()
    self.tokenizer = tokenizer
  }

  private func hiddenStates(_ tokens: [Int]) throws -> MLXArray {
    let g = geometry.encoder
    guard !tokens.isEmpty, tokens.count <= selection.choice.maximumTokens, tokens.count <= g.positions,
      tokens.allSatisfy({ (0..<g.vocabulary).contains($0) }) else {
      throw NativeEmbeddingSelection.invalid("Dense sentence token IDs or positions exceed the admitted encoder bounds.")
    }
    func tensor(_ name: String) throws -> MLXArray {
      guard let value = weights[name] else { throw NativeEmbeddingSelection.invalid("Missing dense sentence encoder tensor: \(name).") }
      return value
    }
    func linear(_ input: MLXArray, _ prefix: String) throws -> MLXArray {
      try matmul(input, tensor(prefix + ".weight").T) + tensor(prefix + ".bias")
    }
    func norm(_ input: MLXArray, _ prefix: String) throws -> MLXArray {
      try MLXFast.layerNorm(input, weight: tensor(prefix + ".weight"), bias: tensor(prefix + ".bias"), eps: geometry.epsilon)
    }
    let input = MLXArray(tokens.map(Int32.init)).reshaped(1, tokens.count)
    let positions = arange(tokens.count, dtype: .int32).reshaped(1, tokens.count)
    let segments = MLXArray.zeros([1, tokens.count], dtype: .int32)
    var hidden = try norm(take(tensor("bert.embeddings.word_embeddings.weight"), input, axis: 0)
      + take(tensor("bert.embeddings.token_type_embeddings.weight"), segments, axis: 0)
      + take(tensor("bert.embeddings.position_embeddings.weight"), positions, axis: 0), "bert.embeddings.LayerNorm")
    let headSize = g.dimensions / g.heads
    for layer in 0..<g.layers {
      try Task.checkCancellation()
      let prefix = "bert.encoder.layer.\(layer)."
      func projection(_ name: String) throws -> MLXArray {
        try linear(hidden, prefix + "attention.self." + name)
          .reshaped(1, tokens.count, g.heads, headSize).transposed(0, 2, 1, 3)
      }
      let query = try projection("query"), key = try projection("key"), value = try projection("value")
      let scores = matmul(query, key.transposed(0, 1, 3, 2)) / Float(sqrt(Double(headSize)))
      let attended = matmul(softmax(scores, axis: -1, precise: true), value)
        .transposed(0, 2, 1, 3).reshaped(1, tokens.count, g.dimensions)
      hidden = try norm(linear(attended, prefix + "attention.output.dense") + hidden, prefix + "attention.output.LayerNorm")
      hidden = try norm(linear(NativeStableGELU.apply(linear(hidden, prefix + "intermediate.dense")), prefix + "output.dense")
        + hidden, prefix + "output.LayerNorm")
    }
    return hidden
  }

  func encode(_ text: String, policy: NativeEmbeddingInputPolicy, contextTokens: Int?,
    checkpointPipeline: Bool = false) throws -> (vector: [Double], promptTokens: Int) {
    guard let tokenizer else { throw NativeEmbeddingSelection.invalid("The dense sentence encoder is not loaded.") }
    try selection.validate(); try Task.checkCancellation()
    let result = try Device.withDefaultDevice(.gpu) {
      try NativeSentenceEmbeddingEvaluation.encode(text, tokenizer: tokenizer, selected: selection.choice,
        policy: policy, contextTokens: contextTokens, checkpointPipeline: checkpointPipeline, hiddenStates: hiddenStates)
    }
    try selection.validate(); try Task.checkCancellation()
    return result
  }
}
