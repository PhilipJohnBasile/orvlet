// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX

/// Owns the lifetime of MLX's process-wide reusable buffer cache. Model hosts own their model
/// objects; each resident MLX model holds a lease so another model cannot clear shared buffers.
final class EngineMLXMemoryPool: @unchecked Sendable {
  /// A lease remains alive while either the resident model or any in-flight operation retains it.
  /// Explicit release and deinitialization are both safe and idempotent.
  final class Lease: @unchecked Sendable {
    private let lock = NSLock()
    private let id: UUID
    private var owner: EngineMLXMemoryPool?

    fileprivate init(id: UUID, owner: EngineMLXMemoryPool) {
      self.id = id
      self.owner = owner
    }

    func release() {
      lock.lock()
      let pool = owner
      owner = nil
      lock.unlock()
      pool?.release(id)
    }

    deinit { release() }
  }

  static let shared = EngineMLXMemoryPool(
    setGlobalCacheLimit: { Memory.cacheLimit = $0 },
    synchronizeAndClearCache: {
      Stream.gpu.synchronize()
      Memory.clearCache()
    })

  private let lock = NSLock()
  private var residents: Set<UUID> = []
  private let setGlobalCacheLimit: @Sendable (Int) -> Void
  private let synchronizeAndClearCache: @Sendable () -> Void

  /// Tests inject a counter so lifetime behavior can be checked without allocating MLX tensors.
  init(setGlobalCacheLimit: @escaping @Sendable (Int) -> Void = { _ in },
    synchronizeAndClearCache: @escaping @Sendable () -> Void) {
    self.setGlobalCacheLimit = setGlobalCacheLimit
    self.synchronizeAndClearCache = synchronizeAndClearCache
  }

  /// The one global limit-setting path. Model loaders never restore a per-model default over it.
  func configureCacheLimit(bytes: Int) throws {
    guard bytes >= 0 else {
      throw CoreFailure(code: "invalid_input", message: "The MLX buffer-cache limit cannot be negative.")
    }
    lock.lock()
    setGlobalCacheLimit(bytes)
    lock.unlock()
  }

  func acquire() -> Lease {
    let id = UUID()
    lock.lock()
    residents.insert(id)
    lock.unlock()
    return Lease(id: id, owner: self)
  }

  /// An explicit idle-cache clear is harmless while any MLX model can reuse the process pool.
  @discardableResult
  func clearIfUnused() -> Bool {
    lock.lock()
    defer { lock.unlock() }
    guard residents.isEmpty else { return false }
    synchronizeAndClearCache()
    return true
  }

  var residentCount: Int {
    lock.lock()
    defer { lock.unlock() }
    return residents.count
  }

  private func release(_ id: UUID) {
    lock.lock()
    defer { lock.unlock() }
    guard residents.remove(id) != nil, residents.isEmpty else { return }
    // Keep acquisitions serialized behind the last release so a new model cannot allocate while
    // the previous generation of the shared cache is being retired.
    synchronizeAndClearCache()
  }
}
