// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Philip John Basile. Licensed under the Apache License, Version 2.0.

import Foundation
import MLXLMCommon

extension KVCacheTopology {
  /// The kinds the runtime reports for a loaded model's planned caches
  /// (ModelContainer.cacheStatus), one per leaf. Planning allocates nothing.
  init(_ status: KVCacheStatus) {
    func layers(_ kind: CacheLayerKind) -> [Layer] {
      switch kind {
      case .attention(let maxSize): return [maxSize.map { Layer.window($0) } ?? .attention]
      case .rotatingAttention(let maxSize, _): return [.window(maxSize)]
      case .stateSpace: return [.state]
      case .composite(let children): return children.flatMap { layers($0) }
      }
    }
    self.init(layers: status.layers.flatMap { layers($0.kind) })
  }
}

/// Carries the measured topology out of the loader closure, which runs where
/// the container is built, before any adapter replaces the model's caches.
final class NativeMLXLoadMeasurement: @unchecked Sendable {
  private let lock = NSLock()
  private var measured: KVCacheTopology?
  var topology: KVCacheTopology? { lock.withLock { measured } }
  func record(_ topology: KVCacheTopology?) { lock.withLock { measured = topology } }
}
