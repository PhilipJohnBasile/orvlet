// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import Testing
@testable import OrvletEngine

struct NativeResidencyPolicyTests {
  private let start = Date(timeIntervalSince1970: 1_000_000)

  @Test func pressureWarningUnwiresImmediately() {
    var policy = NativeResidencyPolicy(mode: .wired)
    #expect(policy.observe(pressure: 0, collectorTrim: false, now: start) == nil)
    #expect(policy.observe(pressure: 1, collectorTrim: false, now: start + 1) == .unwired)
    #expect(policy.mode == .unwired)
  }

  @Test func repeatedCollectorTrimsUnwireButOneDoesNot() {
    var policy = NativeResidencyPolicy(mode: .wired)
    #expect(policy.observe(pressure: 0, collectorTrim: true, now: start) == nil)
    // A second trim after the window counts alone.
    #expect(policy.observe(pressure: 0, collectorTrim: true, now: start + 61) == nil)
    #expect(policy.observe(pressure: 0, collectorTrim: true, now: start + 90) == .unwired)
  }

  @Test func rewiresAfterBackoffOnlyWithoutPressure() {
    var policy = NativeResidencyPolicy(mode: .wired)
    _ = policy.observe(pressure: 1, collectorTrim: false, now: start)
    #expect(policy.observe(pressure: 0, collectorTrim: false, now: start + 299) == nil)
    #expect(policy.observe(pressure: 1, collectorTrim: false, now: start + 300) == nil)
    #expect(policy.observe(pressure: 0, collectorTrim: false, now: start + 301) == .wired)
  }

  @Test func failedRetriesDoubleTheBackoffUpToTheCap() {
    var policy = NativeResidencyPolicy(mode: .wired)
    var now = start
    _ = policy.observe(pressure: 1, collectorTrim: false, now: now)
    var expected: [TimeInterval] = []
    for _ in 0..<6 {
      expected.append(policy.backoff)
      now += policy.backoff
      #expect(policy.observe(pressure: 0, collectorTrim: false, now: now) == .wired)
      // Trimmed again within the failure window: the retry failed.
      now += 30
      _ = policy.observe(pressure: 0, collectorTrim: true, now: now)
      #expect(policy.observe(pressure: 0, collectorTrim: true, now: now + 1) == .unwired)
      now += 1
    }
    #expect(expected == [300, 600, 1200, 2400, 3600, 3600])
  }

  @Test func aRetryThatHoldsResetsTheBackoff() {
    var policy = NativeResidencyPolicy(mode: .wired)
    _ = policy.observe(pressure: 1, collectorTrim: false, now: start)
    _ = policy.observe(pressure: 0, collectorTrim: false, now: start + 300)
    _ = policy.observe(pressure: 1, collectorTrim: false, now: start + 310)
    #expect(policy.backoff == 600)
    _ = policy.observe(pressure: 0, collectorTrim: false, now: start + 910)
    // Held for longer than the failure window before the next pressure event.
    #expect(policy.observe(pressure: 1, collectorTrim: false, now: start + 910 + 601) == .unwired)
    #expect(policy.backoff == 300)
  }
}
