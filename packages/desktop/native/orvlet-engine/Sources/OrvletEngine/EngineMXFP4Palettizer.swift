// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import MLX
import MLXNN

/// Applies MLX's MXFP4 fixed FP4 codebook representation to supported text-model weights.
/// This is not Core ML's learned k-means palettization; it keeps the standard MLX runtime format.
enum EngineMXFP4Palettizer {
  static let bits = 4
  static let groupSize = 32

  /// Quantize eligible linear and embedding modules in place and return their count.
  static func apply(to model: Module) throws -> Int {
    try EnginePartialQuantization.quantize(model: model, groupSize: groupSize, bits: bits, mode: .mxfp4, filter: { _, module in
      if let linear = module as? Linear { return linear.weight.dim(-1) % groupSize == 0 }
      if let embedding = module as? Embedding { return embedding.weight.dim(-1) % groupSize == 0 }
      return false
    })
    return model.leafModules().flattened().filter { entry in
      guard let layer = entry.1 as? any Quantized else { return false }
      return layer.bits == bits && layer.groupSize == groupSize && layer.mode == .mxfp4
    }.count
  }
}
