// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation

/// Row 2157: a prompt that is just over a chunk multiple is split into equal chunks instead of full
/// chunks plus a stub (4,130 tokens as 2,065 + 2,064 + the reserved final token), so no forward pays
/// full-attention cost for a handful of rows (specs/orvlet-engine-even-prefill-chunking-row-2157.md).
///
/// Only the *tail region* is re-cut: the chunks before it stay on the fixed-position grid
/// (`fixed-boundary-v4`), which is what a later turn can reuse. A schedule that would move a fixed
/// edge — or a prompt whose tail is already half a chunk or more — keeps the fixed split.
enum NativeEvenPrefillChunks {
  /// The largest chunk an even split may produce, relative to the configured step. Kapitsa's
  /// balanced split (row 2157's reference) trades a small remainder for chunks slightly above the
  /// step; a quarter more is the most the engine prices when it reserves prefill memory.
  static let maximumGrowthDivisor = 4

  /// Equal chunks for `tokens` at `step`, or nil when the fixed split already suffices.
  ///
  /// `tokens` is the prompt minus any tail the caller reserves for its own logits forward. The plan
  /// keeps every fixed chunk but the last two and cuts that region (a full chunk plus the stub) into
  /// two equal pieces:
  ///
  /// - `tokens = 4,129`, `step = 2,048` → `[2,065, 2,064]` (fixed: `[2,048, 2,048, 33]`)
  /// - `tokens = 8,199`, `step = 2,048` → `[2,048, 2,048, 2,052, 2,051]` (fixed: `[2,048] × 4 + 7`)
  static func chunks(tokens: Int, step: Int) -> [Int]? {
    guard tokens > 0, step > 0, tokens > step else { return nil }
    let quotient = tokens / step, remainder = tokens % step
    // A whole multiple needs no re-cut; a stub of half a chunk or more is already efficient, and its
    // re-cut would move an edge a kept prefix depends on.
    guard quotient >= 2, remainder > 0, remainder * 2 < step else { return nil }
    let region = 2 * step + remainder
    let first = (region + 1) / 2, second = region - first
    guard first <= step + step / maximumGrowthDivisor, second <= step + step / maximumGrowthDivisor else {
      return nil
    }
    return Array(repeating: step, count: quotient - 2) + [first, second]
  }
}
