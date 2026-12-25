// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation

/// The Wilson score interval for a binomial proportion (rows 1965 and 1966). A pass rate over a
/// small suite needs an interval that stays inside [0, 1] at 0 of n and n of n, which the normal
/// approximation does not give; the score interval is defined at both edges.
struct EngineWilsonInterval: Codable, Sendable, Equatable {
  let lower: Double
  let upper: Double

  /// The 95% two-sided standard-normal quantile.
  static let confidence95Z = 1.959963984540054

  /// The score interval for `successes` of `total` independent trials at level `z`.
  static func interval(successes: Int, total: Int, z: Double = confidence95Z) throws -> EngineWilsonInterval {
    guard total > 0 else {
      throw CoreFailure(code: "invalid_input", message: "A Wilson interval needs at least one trial.")
    }
    guard successes >= 0, successes <= total else {
      throw CoreFailure(code: "invalid_input", message: "Successes must be from 0 to the trial count.")
    }
    guard z > 0, z.isFinite else {
      throw CoreFailure(code: "invalid_input", message: "The z multiplier must be positive and finite.")
    }
    let proportion = Double(successes) / Double(total)
    let zSquared = z * z
    let trials = Double(total)
    let denominator = 1 + zSquared / trials
    let center = (proportion + zSquared / (2 * trials)) / denominator
    let halfWidth = z * sqrt(proportion * (1 - proportion) / trials + zSquared / (4 * trials * trials)) / denominator
    // The all-failures and all-successes samples sit exactly on a bound; rounding must not leave a residue.
    return EngineWilsonInterval(lower: successes == 0 ? 0 : max(0, center - halfWidth),
      upper: successes == total ? 1 : min(1, center + halfWidth))
  }

  /// Whether two intervals share any point; equal edges count as overlapping.
  func overlaps(_ other: EngineWilsonInterval) -> Bool {
    lower <= other.upper && other.lower <= upper
  }
}

/// Pass rates with Wilson 95% intervals for one measured group (a suite, or everything together).
struct EnginePassRate: Codable, Sendable, Equatable {
  let passed: Int
  let total: Int
  let rate: Double
  let interval95: EngineWilsonInterval

  static func measure(passed: Int, total: Int) throws -> EnginePassRate {
    let interval = try EngineWilsonInterval.interval(successes: passed, total: total)
    return EnginePassRate(passed: passed, total: total,
      rate: Double(passed) / Double(total), interval95: interval)
  }
}

/// Compares two measured groups by whether their Wilson 95% intervals separate; a separated pair
/// means the measured difference is larger than sampling noise at that level.
struct EngineRateComparison: Codable, Sendable, Equatable {
  let baseline: EnginePassRate
  let candidate: EnginePassRate
  let intervalsOverlap: Bool

  static func compare(baseline: EnginePassRate, candidate: EnginePassRate) -> EngineRateComparison {
    EngineRateComparison(baseline: baseline, candidate: candidate,
      intervalsOverlap: baseline.interval95.overlaps(candidate.interval95))
  }
}
