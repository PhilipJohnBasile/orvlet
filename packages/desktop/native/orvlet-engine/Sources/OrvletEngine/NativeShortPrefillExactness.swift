// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation

/// Row 2155: a prefill pass of 128 tokens or fewer must give bit-identical logits however it is
/// split, so a cached-turn follow-up stays identical to a single cold prefill
/// (specs/orvlet-engine-short-prefill-exactness-row-2155.md).
///
/// The engine does not split short passes by itself. Paths that shape a short pass differently (the
/// short cached follow-up's verify forward, row 2181, and the draft read-ahead, row 2142) ask this
/// type first and fall back to the ordinary schedule when it refuses.
enum NativeShortPrefillExactness {
  /// The largest prefill pass whose logits must not depend on its split.
  static let maximumTokens = 128

  /// Whether `split` is an admissible division of a `tokens`-token short pass: 1…128 tokens, at
  /// least one token per piece, the pieces sum to the pass, and at most 128 pieces.
  static func admits(tokens: Int, split: [Int]) -> Bool {
    guard (1...maximumTokens).contains(tokens), !split.isEmpty, split.count <= maximumTokens,
      split.allSatisfy({ (1...maximumTokens).contains($0) }),
      split.reduce(Int64(0), { $0 + Int64($1) }) == Int64(tokens) else { return false }
    return true
  }

  /// The splits the engine's own tests compare: the pass in one piece, in halves, the halves split
  /// again, in quarters, and (for 8 tokens or fewer) one token at a time.
  static func canonicalSplits(tokens: Int) -> [[Int]] {
    guard (1...maximumTokens).contains(tokens) else { return [] }
    func pieces(_ count: Int) -> [Int] {
      let size = tokens / count, remainder = tokens % count
      return (0..<count).map { size + ($0 < remainder ? 1 : 0) }
    }
    var splits: [[Int]] = [[tokens]]
    for count in [2, 4] where tokens >= count {
      let split = pieces(count)
      if split != splits.last { splits.append(split) }
    }
    if tokens <= 8, tokens > 1, !splits.contains(Array(repeating: 1, count: tokens)) {
      splits.append(Array(repeating: 1, count: tokens))
    }
    return splits
  }

  /// The pass split the short-follow-up path uses when it needs a shape the plain schedule would not
  /// produce: the whole pass in one forward. Nil when the pass is longer than the exactness bound,
  /// so the caller keeps its ordinary schedule.
  static func singlePass(tokens: Int) -> [Int]? {
    admits(tokens: tokens, split: [tokens]) ? [tokens] : nil
  }
}
