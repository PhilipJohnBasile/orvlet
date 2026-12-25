// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import MLX
import MLXNN

/// Applies MLX's NVFP4 representation (E2M1 four-bit values, one E4M3 scale per 16 weights) to
/// supported text-model weights. The output stays a standard MLX model that MLX's own loader
/// reconstructs from `mode: "nvfp4"`; the engine adds no parallel runtime or file format.
enum EngineNVFP4Palettizer {
  static let bits = 4
  static let groupSize = 16

  /// Quantize eligible linear and embedding modules in place and return their count.
  static func apply(to model: Module) throws -> Int {
    try EnginePartialQuantization.quantize(model: model, groupSize: groupSize, bits: bits, mode: .nvfp4, filter: { _, module in
      if let linear = module as? Linear { return linear.weight.dim(-1) % groupSize == 0 }
      if let embedding = module as? Embedding { return embedding.weight.dim(-1) % groupSize == 0 }
      return false
    })
    return model.leafModules().flattened().filter { entry in
      guard let layer = entry.1 as? any Quantized else { return false }
      return layer.bits == bits && layer.groupSize == groupSize && layer.mode == .nvfp4
    }.count
  }
}
