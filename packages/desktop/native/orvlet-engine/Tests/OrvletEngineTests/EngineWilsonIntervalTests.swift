// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import Testing
@testable import OrvletEngine

/// Rows 1965 and 1966: the Wilson score interval behind every reported pass rate and flip rate.
/// Reference values are computed independently (the standard score-interval formula).
struct EngineWilsonIntervalTests {
  @Test func referenceValuesAt95Percent() throws {
    func close(_ interval: EngineWilsonInterval, _ lower: Double, _ upper: Double) -> Bool {
      abs(interval.lower - lower) < 0.0002 && abs(interval.upper - upper) < 0.0002
    }
    #expect(close(try EngineWilsonInterval.interval(successes: 8, total: 10), 0.4902, 0.9433))
    #expect(close(try EngineWilsonInterval.interval(successes: 10, total: 10), 0.7225, 1.0))
    #expect(close(try EngineWilsonInterval.interval(successes: 0, total: 10), 0.0, 0.2775))
    #expect(close(try EngineWilsonInterval.interval(successes: 5, total: 10), 0.2366, 0.7634))
    #expect(close(try EngineWilsonInterval.interval(successes: 12, total: 16), 0.505, 0.8982))
    #expect(close(try EngineWilsonInterval.interval(successes: 0, total: 8), 0.0, 0.3244))
    #expect(close(try EngineWilsonInterval.interval(successes: 8, total: 8), 0.6756, 1.0))
    #expect(close(try EngineWilsonInterval.interval(successes: 3, total: 8), 0.1368, 0.6943))
  }

  @Test func intervalsStayInsideTheUnitRangeAndWidenWithFewerTrials() throws {
    let wide = try EngineWilsonInterval.interval(successes: 5, total: 8)
    let narrow = try EngineWilsonInterval.interval(successes: 50, total: 80)
    for interval in [wide, narrow, try .interval(successes: 0, total: 1), try .interval(successes: 1, total: 1)] {
      #expect(interval.lower >= 0 && interval.upper <= 1)
      #expect(interval.lower <= interval.upper)
    }
    #expect((wide.upper - wide.lower) > (narrow.upper - narrow.lower))
  }

  @Test func refusesImpossibleSamplesAndLevels() {
    #expect(throws: CoreFailure.self) { try EngineWilsonInterval.interval(successes: 0, total: 0) }
    #expect(throws: CoreFailure.self) { try EngineWilsonInterval.interval(successes: -1, total: 10) }
    #expect(throws: CoreFailure.self) { try EngineWilsonInterval.interval(successes: 11, total: 10) }
    #expect(throws: CoreFailure.self) { try EngineWilsonInterval.interval(successes: 1, total: 10, z: 0) }
    #expect(throws: CoreFailure.self) { try EngineWilsonInterval.interval(successes: 1, total: 10, z: .nan) }
  }

  @Test func overlapTouchesCountAsOverlapAndPassRatesMeasure() throws {
    let low = try EnginePassRate.measure(passed: 2, total: 10)
    let high = try EnginePassRate.measure(passed: 9, total: 10)
    #expect(low.interval95.overlaps(high.interval95) == false)
    #expect(low.interval95.overlaps(low.interval95))
    let touching = EngineWilsonInterval(lower: 0.3, upper: 0.5)
    #expect(touching.overlaps(EngineWilsonInterval(lower: 0.5, upper: 0.7)))
    #expect(low.rate == 0.2 && low.passed == 2 && low.total == 10)
    let comparison = EngineRateComparison.compare(baseline: low, candidate: high)
    #expect(comparison.intervalsOverlap == false)
    // Same rates always overlap: the same interval.
    #expect(EngineRateComparison.compare(baseline: low, candidate: try .measure(passed: 3, total: 10)).intervalsOverlap)
  }
}
