// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation

/// Records non-recoverable I/O, spill-readback, or routed-kernel errors occurring inside
/// non-throwing MLX `Module` / `KVCache` forward callbacks so the enclosing generation request
/// fails closed with a structured `CoreFailure` instead of aborting the host process via
/// `fatalError`/`preconditionFailure` or emitting silently corrupted tokens.
final class NativeForwardFailureLatch: @unchecked Sendable {
  @TaskLocal static var current: NativeForwardFailureLatch?

  private let lock = NSLock()
  private var failure: CoreFailure?

  init() {}

  func record(code: String = "provider_failure", message: String) {
    lock.withLock {
      if failure == nil {
        failure = CoreFailure(code: code, message: message)
      }
    }
  }

  var recordedFailure: CoreFailure? {
    lock.withLock { failure }
  }

  func check() throws {
    if let failure = recordedFailure {
      throw failure
    }
  }

  /// Records a mid-forward runtime error onto the active request latch (or logs to `stderr` when
  /// invoked outside a request scope, e.g., standalone unit tests).
  static func recordCurrent(code: String = "provider_failure", message: String) {
    if let latch = current {
      latch.record(code: code, message: message)
    } else {
      FileHandle.standardError.write(Data("orvlet-engine: forward failure (\(code)): \(message)\n".utf8))
    }
  }

  static func checkCurrent() throws {
    if let latch = current {
      try latch.check()
    }
  }

  static func withScope<T: Sendable>(
    _ operation: () async throws -> T
  ) async throws -> T {
    let latch = NativeForwardFailureLatch()
    return try await $current.withValue(latch) {
      let result = try await operation()
      try latch.check()
      return result
    }
  }
}
