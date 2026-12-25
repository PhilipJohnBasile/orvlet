// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

// Row 2436: the per-round draft width of MTP, DFlash 2 and DSpark comes from measured acceptance,
// the bundle's depth is the ceiling, and a width is never chosen when ordinary decoding is expected
// to be faster. The policy tests below pin the decision rule; the real-model suites in
// NativeAdaptiveDraftWidthRealRow2436Tests print the widths each route actually used.

import Foundation
import MLXLMCommon
import Testing
@testable import OrvletEngine

@Suite(.serialized) struct NativeAdaptiveDraftWidthRow2436Tests {
  /// A measured step-rate profile that pays less for wider verifies, the shape a large target shows.
  private static let fallingProfile = try! NativeDSparkThroughputProfile(points: [
    .init(batch: 1, stepsPerSecond: 100), .init(batch: 2, stepsPerSecond: 62),
    .init(batch: 5, stepsPerSecond: 40), .init(batch: 9, stepsPerSecond: 20),
  ])

  /// A confident bundle's cumulative survival (nine positions).
  private static let confident = (1 ... 9).map { Float(pow(0.9, Double($0))) }

  @Test func dsparkPolicyStartsWideThenFollowsMeasuredAcceptanceDownToAPlainRound() {
    var policy = NativeDSparkAdaptiveDepth(maximum: 8)
    var first = 0
    for _ in 0 ..< NativeDSparkAdaptiveDepth.warmupRounds {
      first = policy.nextDepth(limit: 8, predicted: Self.confident, profile: Self.fallingProfile)
    }
    #expect(first > 0, "a confident bundle with a paying profile must draft")

    // The bundle keeps predicting confidence, but this request accepted nothing and its draft pass
    // costs 20 ms: the measured correction and cost must walk the width down to a plain round.
    for _ in 0 ..< 24 { policy.record(scheduled: first, accepted: 0, draftSeconds: 0.020) }
    let corrected = policy.nextDepth(limit: 8, predicted: Self.confident, profile: Self.fallingProfile)
    #expect(corrected == 0, "zero measured acceptance must not keep verifying a confident draft")

    // After the probe interval the policy retries one proposal so it can notice a recovered draft.
    // `corrected` already counted the first plain round.
    for _ in 0 ..< (NativeDSparkAdaptiveDepth.probeInterval - 2) {
      #expect(policy.nextDepth(limit: 8, predicted: Self.confident, profile: Self.fallingProfile) == 0)
    }
    #expect(policy.nextDepth(limit: 8, predicted: Self.confident, profile: Self.fallingProfile) == 1)
  }

  @Test func dsparkPolicyKeepsAWidePrefixWhenAcceptanceMatchesTheBundle() {
    var policy = NativeDSparkAdaptiveDepth(maximum: 8)
    var width = 0
    for _ in 0 ..< NativeDSparkAdaptiveDepth.warmupRounds {
      width = policy.nextDepth(limit: 8, predicted: Self.confident, profile: Self.fallingProfile)
    }
    for _ in 0 ..< 12 { policy.record(scheduled: width, accepted: width, draftSeconds: 0.0005) }
    let next = policy.nextDepth(limit: 8, predicted: Self.confident, profile: Self.fallingProfile)
    #expect(next >= 1, "perfect acceptance must keep drafting while the profile pays")
    #expect(next <= 8)
  }

  @Test func dsparkPolicyNeverWidensPastTheBundle() {
    var policy = NativeDSparkAdaptiveDepth(maximum: 3)
    let width = policy.nextDepth(limit: 8, predicted: Self.confident, profile: Self.fallingProfile)
    #expect((0 ... 3).contains(width))
  }

  @Test func mtpPolicyCanChooseAPlainRoundAndMeasuresIt() {
    var policy = MTPRoundDepthPolicy(maxDepth: 3, minDepth: 0, priors: [0.05, 0.02, 0.01],
      rowCostMilliseconds: 12, draftCostMilliseconds: 4, baseMilliseconds: 30,
      warmupRounds: 0, explorationInterval: 0)
    // One measured plain round calibrates the base time; the weak priors then make every drafted
    // width more expensive than ordinary decoding.
    policy.observe(depth: 0, accepted: 0, roundMilliseconds: 30)
    #expect(policy.chooseDepth(limit: 3) == 0)
  }

  @Test func mtpPolicyKeepsTheConfiguredDepthWhenAcceptancePays() {
    var policy = MTPRoundDepthPolicy(maxDepth: 3, minDepth: 0, priors: [0.95, 0.9, 0.85],
      rowCostMilliseconds: 5, draftCostMilliseconds: 1, baseMilliseconds: 30,
      warmupRounds: 0, explorationInterval: 0)
    policy.observe(depth: 3, accepted: 3, roundMilliseconds: 51)
    #expect(policy.chooseDepth(limit: 3) == 3)
  }

  @Test func widthReceiptCountsEveryRoundIncludingPlainRounds() {
    let sink = NativeDraftWidthSink()
    for width in [3, 3, 0, 1] { sink.record(width) }
    #expect(sink.histogram == [3: 2, 0: 1, 1: 1])
    #expect(sink.histogram[0] == 1)
  }
}
