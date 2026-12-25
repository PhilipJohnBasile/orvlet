// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation

/// Releases only text that cannot be removed by a later stop or suffix-overlap trim.
struct FIMStreamPrefix {
  private let delimiters: [String]
  private let reserve: Int
  private var pending = ""
  private var emitted = ""
  private var sawStop = false

  init(delimiters: [String], suffixReserve: Int) {
    self.delimiters = delimiters.filter { !$0.isEmpty }
    // The final grapheme may combine with the next delta. A stop may itself span deltas.
    reserve = (self.delimiters.map(\.count).max() ?? 0) + max(1, suffixReserve)
  }

  mutating func append(_ delta: String) -> String {
    guard !sawStop, !delta.isEmpty else { return "" }
    pending += delta
    let boundary = delimiters.compactMap { pending.range(of: $0)?.lowerBound }.min()
    let visible = pending[..<(boundary ?? pending.endIndex)]
    let ready = String(visible.dropLast(reserve))
    if boundary != nil {
      sawStop = true
      pending = ""
    } else {
      pending.removeFirst(ready.count)
    }
    emitted += ready
    return ready
  }

  func finish(_ final: String) -> String? {
    guard final.utf8.starts(with: emitted.utf8) else { return nil }
    return String(decoding: final.utf8.dropFirst(emitted.utf8.count), as: UTF8.self)
  }
}
