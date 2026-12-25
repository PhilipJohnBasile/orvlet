// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation

/// Row 2436: counts of the verification widths a speculation route actually used in one request.
/// The iterator that chooses the width records it here; the completion reports the histogram as
/// `usage.speculative_decoding.draft_widths`, so a run can show which widths were used.
final class NativeDraftWidthSink: @unchecked Sendable {
  private let lock = NSLock()
  private var counts: [Int: Int] = [:]

  func record(_ width: Int) {
    guard width >= 0, width <= 64 else { return }
    lock.withLock { counts[width, default: 0] += 1 }
  }

  var histogram: [Int: Int] { lock.withLock { counts } }

  func merge(_ other: [Int: Int]) {
    lock.withLock { for (width, count) in other { counts[width, default: 0] += count } }
  }
}
