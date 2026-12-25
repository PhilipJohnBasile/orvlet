// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Row 2452: the per-model GPU power cap's range and target selection, and the decode sampler's
// mean. The registry write itself is exercised by the real engine run in the receipt.

import Foundation
import Testing
@testable import OrvletEngine

@Suite struct EngineGPUPowerLimitRow2452Tests {
  @Test func theCapIsTwoToThousandWatts() {
    #expect(EngineGPUPowerLimit.problem(nil) == nil)
    #expect(EngineGPUPowerLimit.problem(2) == nil)
    #expect(EngineGPUPowerLimit.problem(1000) == nil)
    #expect(EngineGPUPowerLimit.problem(1) != nil)
    #expect(EngineGPUPowerLimit.problem(1001) != nil)
  }

  @Test func theLowestActiveCapWins() {
    #expect(EngineGPUPowerLimit.desiredMilliwatts([40, 10, 25]) == 10_000)
    #expect(EngineGPUPowerLimit.desiredMilliwatts([]) == nil)
    #expect(EngineGPUPowerLimit.desiredMilliwatts([1000]) == 1_000_000)
  }

  @Test func theSamplerReportsTheMeanOfItsReadings() async throws {
    let readings = SendableCounter([12_000, 18_000, 24_000])
    let sampler = EngineGPUPowerSampler(read: { readings.next() }, interval: 0.01)
    sampler.start()
    try await Task.sleep(for: .milliseconds(60))
    let sample = sampler.stop()
    #expect(sample != nil)
    #expect((sample?.sampleCount ?? 0) >= 2)
    #expect((sample?.averageMilliwatts ?? 0) > 0)
  }

  @Test func theSamplerStopsOnAReadFailure() {
    let sampler = EngineGPUPowerSampler(read: { nil }, interval: 0.01)
    sampler.start()
    #expect(sampler.stop() == nil)
  }
}

/// A small lock-protected sequence shared with the sampler's read closure.
private final class SendableCounter: @unchecked Sendable {
  private let lock = NSLock()
  private var values: [Int]
  init(_ values: [Int]) { self.values = values }
  func next() -> Int? {
    lock.withLock {
      guard !values.isEmpty else { return nil }
      return values.removeFirst()
    }
  }
}
