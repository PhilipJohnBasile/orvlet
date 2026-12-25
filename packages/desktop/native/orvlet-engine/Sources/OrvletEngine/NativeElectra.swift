// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import MLXNN

/// Immutable graph metadata; the existing text-task owner holds all request tensors and leases.
struct NativeElectra: Sendable {
  let geometry: NativeEncoderRerankerSelection.Geometry
  let embeddingSize: Int
  let epsilon: Float

  static func inspect(_ config: [String: Any]) throws -> Self {
    guard config["model_type"] as? String == "electra",
      config["architectures"] as? [String] == ["ElectraForPreTraining"],
      let embeddingSize = NativeBertWordPiece.integer(config["embedding_size"]), (4...4096).contains(embeddingSize) else {
      throw NativeEncoderReranker.invalid("Choose an original ELECTRA discriminator with a complete embedding and replaced-token head.")
    }
    for name in ["is_decoder", "add_cross_attention"] where config[name] != nil {
      guard NativeBertWordPiece.boolean(config[name]) == false else {
        throw NativeEncoderReranker.invalid("Decoder and cross-attention ELECTRA graphs need a separate adapter.")
      }
    }
    // ELECTRA shares this geometry validator; its original model and tensor names stay intact.
    var dense = config; dense["model_type"] = "bert"
    let geometry = try NativeEncoderRerankerSelection.denseGeometry(dense)
    guard let epsilon = config["layer_norm_eps"] as? Double else {
      throw NativeEncoderReranker.invalid("The ELECTRA graph requires an explicit LayerNorm epsilon.")
    }
    return Self(geometry: geometry, embeddingSize: embeddingSize, epsilon: Float(epsilon))
  }

  func tensors(includeInactiveProjection: Bool = false) -> [String: [Int]] {
    let g = geometry
    var tensors = Dictionary(uniqueKeysWithValues: NativeEncoderRerankerSelection.expectedTensors(g)
      .filter { $0.key.hasPrefix("bert.embeddings.") || $0.key.hasPrefix("bert.encoder.") }
      .map { ("electra." + $0.key.dropFirst(5), $0.value) })
    tensors["electra.embeddings.word_embeddings.weight"] = [g.vocabulary, embeddingSize]
    tensors["electra.embeddings.position_embeddings.weight"] = [g.positions, embeddingSize]
    tensors["electra.embeddings.token_type_embeddings.weight"] = [g.types, embeddingSize]
    tensors["electra.embeddings.LayerNorm.weight"] = [embeddingSize]
    tensors["electra.embeddings.LayerNorm.bias"] = [embeddingSize]
    if embeddingSize != g.dimensions || includeInactiveProjection {
      tensors["electra.embeddings_project.weight"] = [g.dimensions, embeddingSize]
      tensors["electra.embeddings_project.bias"] = [g.dimensions]
    }
    tensors["discriminator_predictions.dense.weight"] = [g.dimensions, g.dimensions]
    tensors["discriminator_predictions.dense.bias"] = [g.dimensions]
    tensors["discriminator_predictions.dense_prediction.weight"] = [1, g.dimensions]
    tensors["discriminator_predictions.dense_prediction.bias"] = [1]
    return tensors
  }

  func hiddenStates(_ ids: [Int], segments: [Int], weights: [String: MLXArray]) throws -> MLXArray {
    let g = geometry
    guard ids.count == segments.count, (3...g.positions).contains(ids.count),
      ids.allSatisfy({ (0..<g.vocabulary).contains($0) }), segments.allSatisfy({ (0..<g.types).contains($0) }) else {
      throw NativeEncoderReranker.invalid("ELECTRA token or segment IDs exceed the admitted graph.")
    }
    func tensor(_ name: String) throws -> MLXArray {
      guard let value = weights[name] else { throw NativeEncoderReranker.invalid("Missing ELECTRA tensor: \(name).") }
      return value
    }
    func linear(_ input: MLXArray, _ name: String) throws -> MLXArray {
      try matmul(input, tensor(name + ".weight").T) + tensor(name + ".bias")
    }
    func norm(_ input: MLXArray, _ name: String) throws -> MLXArray {
      try MLXFast.layerNorm(input, weight: tensor(name + ".weight"), bias: tensor(name + ".bias"), eps: epsilon)
    }
    let input = MLXArray(ids.map(Int32.init)).reshaped(1, ids.count)
    let positions = arange(ids.count, dtype: .int32).reshaped(1, ids.count)
    let types = MLXArray(segments.map(Int32.init)).reshaped(1, ids.count)
    var hidden = try norm(take(tensor("electra.embeddings.word_embeddings.weight"), input, axis: 0)
      + take(tensor("electra.embeddings.position_embeddings.weight"), positions, axis: 0)
      + take(tensor("electra.embeddings.token_type_embeddings.weight"), types, axis: 0), "electra.embeddings.LayerNorm")
    if embeddingSize != g.dimensions { hidden = try linear(hidden, "electra.embeddings_project") }
    let headSize = g.dimensions / g.heads
    for layer in 0..<g.layers {
      try Task.checkCancellation()
      let prefix = "electra.encoder.layer.\(layer)."
      func projection(_ name: String) throws -> MLXArray {
        try linear(hidden, prefix + "attention.self." + name)
          .reshaped(1, ids.count, g.heads, headSize).transposed(0, 2, 1, 3)
      }
      let query = try projection("query"), key = try projection("key"), value = try projection("value")
      let scores = matmul(query, key.transposed(0, 1, 3, 2)) / Float(sqrt(Double(headSize)))
      let attended = matmul(softmax(scores, axis: -1, precise: true), value)
        .transposed(0, 2, 1, 3).reshaped(1, ids.count, g.dimensions)
      hidden = try norm(linear(attended, prefix + "attention.output.dense") + hidden, prefix + "attention.output.LayerNorm")
      hidden = try norm(linear(NativeStableGELU.apply(linear(hidden, prefix + "intermediate.dense")), prefix + "output.dense")
        + hidden, prefix + "output.LayerNorm")
    }
    return hidden
  }
}
