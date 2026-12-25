// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation

/// Row 1328: an opt-in cache-line aligned prefill step (specs/orvlet-engine-prefill-cache-line-alignment-row1328.md).
///
/// Apple GPUs and CPU cores move memory in 128-byte lines. A prefill chunk starts at `position * rowBytes`
/// in each layer's key/value store and ends one chunk later, so a chunk whose token count is a multiple of
/// `128 / gcd(128, rowBytes)` begins and ends on a line boundary. For float16 rows of 64-element heads that
/// count is 1; the matrix tile (64 rows on the M5 neural accelerators, 32 elsewhere; the control channel already admits only multiples of 32, so the rounding changes a step only on M5) is the stricter
/// bound, so the step is rounded down to a multiple of the larger of the two. Only a step the user (or a
/// profile) set is rounded; an unset step keeps the library default, and a step below two tiles is untouched.
enum NativePrefillCacheLineAlignment {
  static let cacheLineBytes = 128
  /// Set once per process: only the exact value `1` enables the alignment.
  static let enabled = ProcessInfo.processInfo.environment["ORVLET_ENGINE_PREFILL_CACHE_ALIGN"] == "1"

  /// Rows the matrix unit consumes per tile; chunk lengths that are multiples avoid a ragged last tile.
  static func tileRows(neuralAccelerators: Bool) -> Int { neuralAccelerators ? 64 : 32 }

  /// Tokens per chunk for which every chunk edge lands on a cache line, for rows of `rowBytes` bytes.
  static func lineTokens(rowBytes: Int) -> Int {
    guard rowBytes > 0 else { return 1 }
    var a = cacheLineBytes, b = rowBytes
    while b != 0 { (a, b) = (b, a % b) }
    return cacheLineBytes / a
  }

  /// `step` rounded down to the alignment, or `step` itself when it is nil, already aligned or too small.
  static func aligned(_ step: Int?, rowBytes: Int = 128, neuralAccelerators: Bool = false) -> Int? {
    guard let step else { return nil }
    let unit = max(tileRows(neuralAccelerators: neuralAccelerators), lineTokens(rowBytes: rowBytes))
    guard step >= 2 * unit else { return step }
    return step / unit * unit
  }
}
