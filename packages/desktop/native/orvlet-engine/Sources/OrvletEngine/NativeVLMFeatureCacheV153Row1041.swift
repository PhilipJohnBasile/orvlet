// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import CryptoKit
import Foundation
import MLX
import MLXLMCommon
import MLXVLM

/// The engine-owned projected image-feature cache of one loaded vision model
/// (specs/orvlet-engine-vlm-feature-cache-v153-row-1041.md). Any vision call site that adopts
/// `VLMImageFeatureStoreAttaching` consults it: the MLXVLM families the pinned patches route
/// through it, and Orvlet's GLM 5 Next and Qwen3.8-Flash-Next towers directly.
///
/// A bounded LRU keyed by a SHA-256 digest of the exact pixel tensor (bytes, shape, dtype), the call
/// site's context and the feature dtype. An entry holds one or more arrays (Qwen3-VL keeps its
/// DeepStack layers with the hidden states). Values are evaluated before admission so their retained
/// size is known. Nothing is persisted, and the digest is never exposed.
final class NativeVLMFeatureCache: VLMImageFeatureStore, @unchecked Sendable {
  /// Compile-time guard: an unpatched MLXVLM checkout has no such symbol.
  static let revision = orvletImageFeatureCacheRevision

  struct Statistics: Sendable, Equatable {
    var hits = 0
    var misses = 0
    /// Vision-encoder plus projector executions (every miss).
    var encoderRuns = 0
    var admissions = 0
    var evictions = 0
    /// Results larger than the whole byte budget, returned without admission.
    var refusals = 0
    var clears = 0
    var entries = 0
    var bytes = 0
    /// Wall time of the most recent and of all encoder/projector executions, features evaluated.
    var lastEncoderSeconds = 0.0
    var encoderSeconds = 0.0
    /// Wall time of the most recent hit, digest included.
    var lastHitSeconds = 0.0
    /// Of the most recent call: evaluating the (lazy) pixel tensor the encoder consumes, and the
    /// SHA-256 digest of its bytes. A hit or a miss pays both; only the digest is the cache's own.
    var lastPixelSeconds = 0.0
    var lastDigestSeconds = 0.0
  }

  let maximumEntries: Int
  let maximumBytes: Int
  private let lock = NSLock()
  private var values: [String: [MLXArray]] = [:]
  /// Least recently used first.
  private var order: [String] = []
  private var stats = Statistics()

  init(maximumEntries: Int = 20, maximumBytes: Int = 256 * 1024 * 1024) {
    precondition(maximumEntries > 0 && maximumBytes > 0)
    self.maximumEntries = maximumEntries
    self.maximumBytes = maximumBytes
  }

  var statistics: Statistics { lock.withLock { stats } }

  /// Releases every entry (unload, explicit clear or memory pressure).
  func clear() {
    lock.withLock {
      values.removeAll()
      order.removeAll()
      stats.entries = 0
      stats.bytes = 0
      stats.clears += 1
    }
  }

  /// Under macOS warning or critical memory pressure, stored features are released before the
  /// next image turn. Returns whether anything was cleared.
  @discardableResult
  func relieve(memoryPressure: UInt32) -> Bool {
    guard memoryPressure >= 1, statistics.entries > 0 else { return false }
    clear()
    return true
  }

  static func key(pixels: MLXArray, context: String, featureDType: DType) -> String {
    var hasher = SHA256()
    // Row-contiguous on the device first: a host-side strided copy of a transposed pixel tensor
    // (Idefics3's NHWC tiles) is an element-by-element loop.
    let rows = MLX.contiguous(pixels)
    eval(rows)
    let data = rows.asData(access: .noCopyIfContiguous)
    hasher.update(data: Data("\(context)|\(data.dType)|\(data.shape)|\(featureDType)|".utf8))
    hasher.update(data: data.data)
    return hasher.finalize().map { String(format: "%02x", $0) }.joined()
  }

  /// The projected feature arrays for `pixels`: the stored entry on a hit; otherwise `compute()`,
  /// evaluated and admitted within the bounds.
  func featureArrays(
    pixels: MLXArray, context: String, featureDType: DType, compute: () throws -> [MLXArray]
  ) rethrows -> [MLXArray] {
    let started = Date()
    eval(pixels)
    let pixelsReady = Date()
    let key = Self.key(pixels: pixels, context: context, featureDType: featureDType)
    let pixelSeconds = pixelsReady.timeIntervalSince(started), digestSeconds = Date().timeIntervalSince(pixelsReady)
    if let hit = lock.withLock({ () -> [MLXArray]? in
      guard let value = values[key] else { return nil }
      order.removeAll { $0 == key }
      order.append(key)
      stats.hits += 1
      return value
    }) {
      // New array objects, so the caller can never rebind the stored ones.
      let result = hit.map { $0.reshaped($0.shape) }
      let seconds = Date().timeIntervalSince(started)
      lock.withLock {
        stats.lastHitSeconds = seconds
        stats.lastPixelSeconds = pixelSeconds
        stats.lastDigestSeconds = digestSeconds
      }
      return result
    }
    let computeStarted = Date()
    let computed = try compute()
    eval(computed)
    let seconds = Date().timeIntervalSince(computeStarted)
    let size = computed.reduce(0) { $0 + $1.nbytes }
    lock.withLock {
      stats.misses += 1
      stats.encoderRuns += 1
      stats.lastPixelSeconds = pixelSeconds
      stats.lastDigestSeconds = digestSeconds
      stats.lastEncoderSeconds = seconds
      stats.encoderSeconds += seconds
      guard size <= maximumBytes else {
        stats.refusals += 1
        return
      }
      if let previous = values[key] {
        stats.bytes -= previous.reduce(0) { $0 + $1.nbytes }
        order.removeAll { $0 == key }
      }
      values[key] = computed
      order.append(key)
      stats.bytes += size
      stats.admissions += 1
      while order.count > maximumEntries || stats.bytes > maximumBytes {
        let oldest = order.removeFirst()
        if let evicted = values.removeValue(forKey: oldest) { stats.bytes -= evicted.reduce(0) { $0 + $1.nbytes } }
        stats.evictions += 1
      }
      stats.entries = values.count
    }
    return computed.map { $0.reshaped($0.shape) }
  }

  /// Attaches a new cache to the loaded model when its vision call site supports one.
  static func attach(to container: ModelContainer) async -> NativeVLMFeatureCache? {
    let cache = NativeVLMFeatureCache()
    let attached = await container.perform { context in
      guard let model = context.model as? VLMImageFeatureStoreAttaching else { return false }
      model.imageFeatureStore = cache
      return true
    }
    return attached ? cache : nil
  }

  /// Detaches any cache from the loaded model.
  static func detach(from container: ModelContainer) async {
    await container.perform { context in
      (context.model as? VLMImageFeatureStoreAttaching)?.imageFeatureStore = nil
    }
  }
}
