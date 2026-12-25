// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import MLXLMCommon

/// Metadata from actual populated serial full-attention caches; never requested precision.
struct NativeKVPrecisionObservation: Codable, Sendable, Equatable {
  struct Layer: Codable, Sendable, Equatable {
    let index: Int
    let keyDType: String
    let valueDType: String
    let offset: Int
  }
  let scope: String
  let outputTokens: Int
  let layers: [Layer]

  /// Pure validation shared with inert controls; unsupported evidence remains absent.
  static func make(layers: [Layer], outputTokens: Int) -> Self? {
    let allowed = Set(["float16", "bfloat16", "float32"])
    guard outputTokens > 0, !layers.isEmpty, layers.count <= 4096,
      layers.enumerated().allSatisfy({ index, layer in
        layer.index == index && layer.offset > 0
          && allowed.contains(layer.keyDType) && allowed.contains(layer.valueDType)
      }) else { return nil }
    return Self(scope: "completed_serial_mlx_full_attention", outputTokens: outputTokens, layers: layers)
  }

  static func capture(_ cache: [KVCache], outputTokens: Int) -> Self? {
    var layers: [Layer] = []
    for (index, entry) in cache.enumerated() {
      guard type(of: entry) == KVCacheSimple.self, let simple = entry as? KVCacheSimple,
        entry.offset > 0 else { return nil }
      let arrays = simple.innerState()
      guard arrays.count == 2 else { return nil }
      func name(_ dtype: DType) -> String {
        switch dtype {
        case .float16: return "float16"
        case .bfloat16: return "bfloat16"
        case .float32: return "float32"
        default: return "unsupported"
        }
      }
      layers.append(Layer(index: index, keyDType: name(arrays[0].dtype),
        valueDType: name(arrays[1].dtype), offset: entry.offset))
    }
    return make(layers: layers, outputTokens: outputTokens)
  }
}

/// Single-engine observation lifetime. Revisions are opaque; no tensor or cache state is retained.
struct NativeKVPrecisionObservationState: Sendable {
  private(set) var revision = UUID()
  private(set) var observation: NativeKVPrecisionObservation?

  mutating func begin() -> UUID {
    revision = UUID()
    observation = nil
    return revision
  }

  mutating func record(_ value: NativeKVPrecisionObservation?, expectedRevision: UUID) {
    guard revision == expectedRevision else { return }
    observation = value
  }

  mutating func clear(expectedRevision: UUID) {
    guard revision == expectedRevision else { return }
    _ = begin()
  }

  func matching(expectedRevision: UUID) -> NativeKVPrecisionObservation? {
    revision == expectedRevision ? observation : nil
  }
}
