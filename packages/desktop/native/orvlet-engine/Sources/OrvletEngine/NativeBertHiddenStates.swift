// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import MLXEmbedders
import MLXNN

enum NativeBertHiddenStates {
  static func evaluate(_ ids: [Int], segments: [Int], selection: NativeBertTaskSelection,
    weights: [String: MLXArray]) throws -> MLXArray {
    if let electra = selection.electra {
      return try electra.hiddenStates(ids, segments: segments, weights: weights)
    }
    if selection.classification?.distil == true {
      return try NativeDistilBert.hiddenStates(ids, geometry: selection.geometry, weights: weights)
    }
    let config = try JSONDecoder().decode(BertConfiguration.self, from: selection.configuration)
    // Only the public hidden-state entry point is used; its relevance head is never evaluated.
    let encoder = BertRerankerModel(config)
    let base = encoder.sanitize(weights: weights.filter { $0.key.hasPrefix("bert.embeddings.") || $0.key.hasPrefix("bert.encoder.") })
    let expected = Set(encoder.parameters().flattened().map(\.0).filter { !$0.hasPrefix("classifier.") })
    guard Set(base.keys) == expected else { throw NativeEncoderReranker.invalid("The loaded BERT encoder has incomplete parameter coverage.") }
    try encoder.update(parameters: ModuleParameters.unflattened(base), verify: [.noUnusedKeys, .shapeMismatch])
    let input = MLXArray(ids.map(Int32.init)).reshaped(1, ids.count)
    let types = MLXArray(segments.map(Int32.init)).reshaped(1, ids.count)
    guard let hidden = encoder(input, positionIds: nil, tokenTypeIds: types,
      attentionMask: MLXArray.ones([1, ids.count], dtype: .int32)).hiddenStates else {
      throw NativeEncoderReranker.invalid("The BERT encoder returned no hidden states.")
    }
    return hidden
  }
}
