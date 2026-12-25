// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLXLMCommon

/// Row 2181: a cached follow-up whose unprefilled pass is short reads its first token through the
/// verify shape the MTP round already uses — the pass is one batched forward whose rows are discarded
/// except the one logits row the sampler needs, so the language-model head runs over a single row
/// (padded to the shape-stable floor, row 2155) instead of every row of the pass
/// (specs/orvlet-engine-short-cached-followups-row-2181.md).
///
/// The split is admissible only where row 2155 proved the numbers do not move: a pass of 128 tokens
/// or fewer, every piece at least the shape-stable floor, and a trimmable cache. Everything else keeps
/// the schedule it already had.
enum NativeShortFollowUpVerify {
  /// Off by default. Measured on Qwen3-0.6B-4bit with a 16K cached prompt, the two-pass shape is
  /// **slower** than one 100-row pass (112 ms vs 59 ms): the second pass re-reads the whole key/value
  /// cache and a small-M quantized matmul is inefficient, which costs more than the 67 language-model
  /// head rows it saves. `ORVLET_ENGINE_SHORT_VERIFY=1` turns it on for a comparison run.
  static let enabled = LockedBox<Bool>(ProcessInfo.processInfo.environment["ORVLET_ENGINE_SHORT_VERIFY"] == "1")

  /// The largest pass that takes the verify shape.
  static var maximumTokens: Int { NativeShortPrefillExactness.maximumTokens }

  /// `[count - 1, 1]` for a single-chunk pass that is short enough to profit, else nil.
  ///
  /// The batched piece keeps the shape-stable floor (33 rows) so it is never padded, and the final
  /// one-row piece is padded by row 2155's rule: the head runs over 33 rows instead of `count`.
  static func split(_ remaining: [Int], cache: [KVCache]) -> [Int]? {
    guard enabled.value, remaining.count == 1, let count = remaining.first,
      count > NativeShortPrefillPad.shapeStableRows, count <= maximumTokens,
      canTrimPromptCache(cache), !cache.contains(where: { $0 is NativeQwen4ExpPLECache })
    else { return nil }
    let split = [count - 1, 1]
    guard NativeShortPrefillExactness.admits(tokens: count, split: split) else { return nil }
    return split
  }
}
