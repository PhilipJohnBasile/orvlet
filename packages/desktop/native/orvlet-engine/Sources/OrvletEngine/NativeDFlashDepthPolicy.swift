// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation

/// How many of a DFlash 2 block's proposals one round should verify (row 2614).
///
/// On a large dense 4-bit target the verify forward is not free: MLX serves 2 to 12 rows with the
/// one-row quantized matrix-vector kernel, so each extra row costs about a quarter of a one-row
/// forward (Nanbeige 4.3 33B, M5 Max: 1 row 42.6 ms, 2 rows 45.1, 4 rows 64.3, 8 rows 113.5). The
/// released drafter accepts about 0.65 of the first proposal and under 0.1 of the seventh, so the
/// full 7-proposal block verifies rows that almost never pay: measured end to end it ran at 0.70x to
/// 0.76x of plain decoding, and a depth of one to three at 1.08x to 1.27x.
///
/// The policy picks, every round, the depth that maximizes expected tokens per second:
/// `(1 + sum of prefix acceptance) / (draft cost + verify cost of depth + 1 rows)`, with the
/// per-position acceptance learned from this request's own rounds (decayed counts over a prior). It
/// only chooses a depth, never which tokens are accepted, so output is exactly what the fixed-depth
/// loop and plain decoding produce. It reads counts only: no clock, so seeded runs reproduce.
struct NativeDFlashDepthPolicy: Sendable, Equatable {
  /// Verify forward cost in units of a one-row forward, indexed by `rows - 1`.
  let verifyCost: [Double]
  /// The draft pass plus the commit of its context, in the same units.
  let draftCost: Double
  /// Prior conditional acceptance of each position (a position is only reached after the earlier
  /// ones were accepted), used until this request's own rounds outweigh it.
  let prior: [Double]

  private var attempts: [Double]
  private var successes: [Double]
  private var idleRounds = 0

  static let priorWeight = 3.0
  static let decay = 0.97
  /// After this many consecutive plain rounds the policy probes depth 1 again.
  static let probeInterval = 8

  init(verifyCost: [Double], draftCost: Double, prior: [Double]) {
    precondition(verifyCost.count >= 2 && verifyCost.allSatisfy { $0 > 0 } && draftCost >= 0)
    self.verifyCost = verifyCost
    self.draftCost = draftCost
    self.prior = prior
    attempts = Array(repeating: 0, count: verifyCost.count - 1)
    successes = attempts
  }

  /// Measured on Nanbeige 4.3 33B 4-bit (group size 64), Apple M5 Max, 2026-10-31, through `lane.sh
  /// run`: the verify column of `NativeNanbeigeDFlashRow2614DiagnosticTests`. Any dense Llama MLX
  /// target without row-exact batched projections takes this route (its verify rows run on MLX's
  /// per-row quantized kernel); the table only moves the chosen depth, never correctness.
  static let denseLlama = NativeDFlashDepthPolicy(
    verifyCost: [1.00, 1.06, 1.26, 1.51, 1.85, 2.11, 2.40, 2.66], draftCost: 0.30,
    prior: [0.65, 0.60, 0.55, 0.50, 0.45, 0.40, 0.40])

  /// Dense Llama with row-exact batched projections (`MLXRowExactQuantizedMatvec`) and fused
  /// multi-query attention (`NativeRowExactMultiQuerySDPA`), plus quantized/single-sync drafting
  /// (row 2156): all 2..8 verify rows share one weight read and one KV scan, so verify cost grows
  /// by ~1% per extra row and cold start probes the full 7-proposal block rather than capping at 4.
  static let denseLlamaRowExact = NativeDFlashDepthPolicy(
    verifyCost: [1.00, 1.01, 1.02, 1.03, 1.04, 1.05, 1.055, 1.06], draftCost: 0.12,
    prior: [0.70, 0.65, 0.60, 0.56, 0.52, 0.48, 0.45])

  /// Conditional acceptance of `position`: this request's decayed counts over the prior.
  func acceptance(_ position: Int) -> Double {
    let guess = position < prior.count ? prior[position] : (prior.last ?? 0.4)
    return (successes[position] + Self.priorWeight * guess) / (attempts[position] + Self.priorWeight)
  }

  /// Expected tokens per round at `depth` proposals: the correction plus the accepted prefix.
  func expectedTokens(depth: Int) -> Double {
    var survive = 1.0, total = 1.0
    for position in 0 ..< depth {
      survive *= acceptance(position)
      total += survive
    }
    return total
  }

  /// Expected tokens per one-row-forward of time at `depth`; depth 0 is a plain one-row round.
  func rate(depth: Int) -> Double {
    depth == 0 ? 1 / verifyCost[0] : expectedTokens(depth: depth) / (draftCost + verifyCost[depth])
  }

  /// The depth for the next round, at most `limit`. Depth 0 (a plain round) is chosen only when no
  /// drafted depth is expected to beat it, and is retried after `probeInterval` plain rounds.
  mutating func nextDepth(limit: Int) -> Int {
    let top = Swift.min(limit, verifyCost.count - 1, attempts.count)
    guard top > 0 else { return 0 }
    var best = 0, bestRate = rate(depth: 0)
    for depth in 1 ... top where rate(depth: depth) > bestRate {
      best = depth
      bestRate = rate(depth: depth)
    }
    if best == 0 {
      idleRounds += 1
      if idleRounds >= Self.probeInterval { idleRounds = 0; return 1 }
    } else {
      idleRounds = 0
    }
    return best
  }

  /// Folds one drafted round into the acceptance estimates.
  mutating func record(depth: Int, accepted: Int) {
    for position in attempts.indices {
      attempts[position] *= Self.decay
      successes[position] *= Self.decay
    }
    for position in 0 ..< Swift.min(depth, attempts.count) where accepted >= position {
      attempts[position] += 1
      if accepted > position { successes[position] += 1 }
    }
  }
}
