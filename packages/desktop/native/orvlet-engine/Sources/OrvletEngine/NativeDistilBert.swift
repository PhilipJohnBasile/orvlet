// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import MLXNN

/// Pure graph and geometry; the existing BERT task owner retains all tensors and leases.
enum NativeDistilBert {
  static func geometry(_ config: [String: Any]) throws -> NativeEncoderRerankerSelection.Geometry {
    func absentOrFalse(_ key: String) -> Bool {
      guard let value = config[key] else { return true }
      guard let flag = value as? NSNumber, CFGetTypeID(flag) == CFBooleanGetTypeID() else { return false }
      return !flag.boolValue
    }
    guard config["model_type"] as? String == "distilbert",
      config["architectures"] as? [String] == ["DistilBertForSequenceClassification"],
      config["auto_map"] == nil, config["quantization"] == nil, config["quantization_config"] == nil,
      config["activation"] as? String == "gelu",
      absentOrFalse("is_decoder"), absentOrFalse("add_cross_attention"), absentOrFalse("sinusoidal_pos_embds") else {
      throw NativeEncoderReranker.invalid("Choose an original dense DistilBERT classifier with GELU and learned absolute positions.")
    }
    func integer(_ name: String, _ range: ClosedRange<Int>) throws -> Int {
      guard let number = config[name] as? NSNumber, CFGetTypeID(number) != CFBooleanGetTypeID(),
        number.doubleValue.rounded() == number.doubleValue, let value = config[name] as? Int,
        range.contains(value) else { throw NativeEncoderReranker.invalid("Invalid DistilBERT geometry: \(name).") }
      return value
    }
    let value = try NativeEncoderRerankerSelection.Geometry(dimensions: integer("dim", 4...4096),
      heads: integer("n_heads", 1...64), layers: integer("n_layers", 1...64), intermediate: integer("hidden_dim", 4...32768),
      positions: integer("max_position_embeddings", 4...512), vocabulary: integer("vocab_size", 4...262144), types: 2)
    guard value.dimensions.isMultiple(of: value.heads) else { throw NativeEncoderReranker.invalid("Invalid DistilBERT attention dimensions.") }
    _ = try integer("pad_token_id", 0...(value.vocabulary - 1))
    return value
  }

  static func tensors(_ g: NativeEncoderRerankerSelection.Geometry, labels: Int) -> [String: [Int]] {
    var values = ["distilbert.embeddings.word_embeddings.weight": [g.vocabulary, g.dimensions],
      "distilbert.embeddings.position_embeddings.weight": [g.positions, g.dimensions],
      "distilbert.embeddings.LayerNorm.weight": [g.dimensions], "distilbert.embeddings.LayerNorm.bias": [g.dimensions],
      "pre_classifier.weight": [g.dimensions, g.dimensions], "pre_classifier.bias": [g.dimensions],
      "classifier.weight": [labels, g.dimensions], "classifier.bias": [labels]]
    for layer in 0..<g.layers {
      let prefix = "distilbert.transformer.layer.\(layer)."
      for name in ["q_lin", "k_lin", "v_lin", "out_lin"] {
        values[prefix + "attention.\(name).weight"] = [g.dimensions, g.dimensions]
        values[prefix + "attention.\(name).bias"] = [g.dimensions]
      }
      for name in ["sa_layer_norm", "output_layer_norm"] {
        values[prefix + name + ".weight"] = [g.dimensions]
        values[prefix + name + ".bias"] = [g.dimensions]
      }
      values[prefix + "ffn.lin1.weight"] = [g.intermediate, g.dimensions]
      values[prefix + "ffn.lin1.bias"] = [g.intermediate]
      values[prefix + "ffn.lin2.weight"] = [g.dimensions, g.intermediate]
      values[prefix + "ffn.lin2.bias"] = [g.dimensions]
    }
    return values
  }

  static func hiddenStates(_ ids: [Int], geometry g: NativeEncoderRerankerSelection.Geometry,
    weights: [String: MLXArray]) throws -> MLXArray {
    func tensor(_ name: String) throws -> MLXArray {
      guard let value = weights[name] else { throw NativeEncoderReranker.invalid("Missing DistilBERT tensor: \(name).") }
      return value
    }
    func linear(_ input: MLXArray, _ name: String) throws -> MLXArray {
      try matmul(input, tensor(name + ".weight").T) + tensor(name + ".bias")
    }
    func norm(_ input: MLXArray, _ name: String) throws -> MLXArray {
      try MLXFast.layerNorm(input, weight: tensor(name + ".weight"), bias: tensor(name + ".bias"), eps: 1e-12)
    }
    let input = MLXArray(ids.map(Int32.init)).reshaped(1, ids.count)
    let positions = arange(ids.count, dtype: .int32).reshaped(1, ids.count)
    var hidden = try norm(take(tensor("distilbert.embeddings.word_embeddings.weight"), input, axis: 0)
      + take(tensor("distilbert.embeddings.position_embeddings.weight"), positions, axis: 0), "distilbert.embeddings.LayerNorm")
    let size = g.dimensions / g.heads
    for layer in 0..<g.layers {
      try Task.checkCancellation()
      let prefix = "distilbert.transformer.layer.\(layer)."
      func projection(_ name: String) throws -> MLXArray {
        try linear(hidden, prefix + "attention." + name).reshaped(1, ids.count, g.heads, size).transposed(0, 2, 1, 3)
      }
      let query = try projection("q_lin") / Float(sqrt(Double(size)))
      let key = try projection("k_lin"), value = try projection("v_lin")
      let scores = matmul(query, key.transposed(0, 1, 3, 2))
      let attention = matmul(softmax(scores, axis: -1, precise: true), value)
        .transposed(0, 2, 1, 3).reshaped(1, ids.count, g.dimensions)
      hidden = try norm(linear(attention, prefix + "attention.out_lin") + hidden, prefix + "sa_layer_norm")
      hidden = try norm(linear(NativeStableGELU.apply(linear(hidden, prefix + "ffn.lin1")), prefix + "ffn.lin2")
        + hidden, prefix + "output_layer_norm")
    }
    return hidden
  }
}
