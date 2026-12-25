// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
import Foundation

/// One request only. Synchronous pump writes are locked; no tensor/reference is retained.
final class NativeQualificationTokenIDs: @unchecked Sendable {
  private let lock = NSLock()
  private var ids: [Int] = []
  private var refused = false
  static let maximumCount = 4096
  func append(_ id: Int) {
    lock.lock(); defer { lock.unlock() }
    guard !refused else { return }
    guard id >= 0, id <= Int(Int32.max), ids.count < Self.maximumCount else {
      refused = true; ids.removeAll(keepingCapacity: false); return
    }
    ids.append(id)
  }
  func completed(outputTokens: Int) -> [Int]? {
    lock.lock(); defer { lock.unlock() }
    guard !refused, outputTokens > 0, ids.count == outputTokens else { return nil }
    return ids
  }
}
