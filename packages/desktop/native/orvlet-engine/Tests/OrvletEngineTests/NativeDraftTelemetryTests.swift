// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLXLMCommon
import Testing
@testable import OrvletEngine

@Suite(.serialized) struct NativeDraftTelemetryTests {
  @Test func recordsTheLatestRequestSummaryAndKeepsSinceLoadAcceptance() {
    let telemetry = NativeDraftTelemetry()
    let first = SpeculativeDecodingTelemetry(
      roundCount: 2, draftTokenCount: 5, acceptedDraftTokenCount: 3,
      targetModelCallCount: 2, draftModelCallCount: 5, targetVerifiedTokenCount: 7, emittedTokenCount: 6)

    telemetry.record(first)

    #expect(telemetry.acceptance == 0.6)
    #expect(telemetry.latestVerification == NativeSpeculativeVerification(first))
    #expect(telemetry.latestVerification?.rejectedDraftTokenCount == 2)

    // A regular-generation completion has no speculative telemetry and must not erase the last
    // speculative request summary or change its acceptance total.
    telemetry.record(nil)
    #expect(telemetry.acceptance == 0.6)
    #expect(telemetry.latestVerification == NativeSpeculativeVerification(first))

    let second = SpeculativeDecodingTelemetry(
      roundCount: 1, draftTokenCount: 2, acceptedDraftTokenCount: 1,
      targetModelCallCount: 1, draftModelCallCount: 2, targetVerifiedTokenCount: 3, emittedTokenCount: 2)
    telemetry.record(second)

    #expect(telemetry.acceptance == 4.0 / 7.0)
    #expect(telemetry.latestVerification == NativeSpeculativeVerification(second))
  }
}
