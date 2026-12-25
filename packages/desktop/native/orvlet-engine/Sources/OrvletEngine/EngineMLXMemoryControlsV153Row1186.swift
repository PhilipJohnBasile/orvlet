// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX

/// The process-wide MLX controls exposed by Settings → Model library → Engine (parity row 1186).
/// Keep the 256 MiB cache default because that was the engine's shipped hard cap before it became
/// configurable. The library's memory default is captured once before the first setting is applied.
struct EngineMLXMemoryControlsV153Row1186: Equatable, Sendable {
  static let minimumConfiguredLimitBytes = 256 * 1024 * 1024
  static let maximumConfiguredLimitBytes = 1024 * 1024 * 1024 * 1024
  static let defaultCacheLimitBytes = 256 * 1024 * 1024
  private static let libraryDefaultMemoryLimitBytes = Memory.memoryLimit

  let memoryLimitBytes: Int?
  let cacheLimitBytes: Int?
  let wiredLimitBytes: Int?

  init(memoryLimitBytes: Int?, cacheLimitBytes: Int?, wiredLimitBytes: Int?) throws {
    try Self.validate(memoryLimitBytes: memoryLimitBytes, cacheLimitBytes: cacheLimitBytes, wiredLimitBytes: wiredLimitBytes)
    self.memoryLimitBytes = memoryLimitBytes
    self.cacheLimitBytes = cacheLimitBytes
    self.wiredLimitBytes = wiredLimitBytes
  }

  static func validate(memoryLimitBytes: Int?, cacheLimitBytes: Int?, wiredLimitBytes: Int?) throws {
    for (name, value) in [("memoryLimitBytes", memoryLimitBytes), ("wiredLimitBytes", wiredLimitBytes)] {
      guard let value else { continue }
      guard (minimumConfiguredLimitBytes...maximumConfiguredLimitBytes).contains(value) else {
        throw CoreFailure(code: "invalid_input", message: "\(name) must be from 256 MiB to 1 TiB.")
      }
    }
    if let cacheLimitBytes, !(0...maximumConfiguredLimitBytes).contains(cacheLimitBytes) {
      throw CoreFailure(code: "invalid_input", message: "cacheLimitBytes must be from 0 to 1 TiB.")
    }
  }

  var effectiveCacheLimitBytes: Int { cacheLimitBytes ?? Self.defaultCacheLimitBytes }

  func effectiveWiredLimitBytes(deviceBudgetBytes: Int) -> Int {
    min(max(0, deviceBudgetBytes), wiredLimitBytes ?? max(0, deviceBudgetBytes))
  }

  /// Apply the process-wide controls from EngineModelHost's serialized configuration boundary.
  /// The shared memory pool is the only owner allowed to set MLX's cache policy.
  func apply(to governor: EngineGovernor) throws {
    try EngineMLXMemoryPool.shared.configureCacheLimit(bytes: effectiveCacheLimitBytes)
    Memory.memoryLimit = memoryLimitBytes ?? Self.libraryDefaultMemoryLimitBytes
    governor.configureWiredLimit(bytes: wiredLimitBytes.map { UInt64($0) })
  }
}
