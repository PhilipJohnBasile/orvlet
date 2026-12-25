// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLXLMCommon
import Testing
@testable import OrvletEngine

@Suite(.serialized) struct NativeMTPVerificationTelemetryRow508Tests {
  @Test func retainsTheLatestMTPDecodeSummaryAlongsideSinceLoadAcceptance() {
    let telemetry = NativeMTPTelemetry()
    let first = SpeculativeDecodingTelemetry(
      roundCount: 2, draftTokenCount: 5, acceptedDraftTokenCount: 3,
      targetModelCallCount: 2, draftModelCallCount: 2, targetVerifiedTokenCount: 7, emittedTokenCount: 6)

    telemetry.record(proposed: 5, accepted: 3, passthroughReason: nil, verification: first)

    #expect(telemetry.acceptance == 0.6)
    #expect(telemetry.latestVerification == NativeSpeculativeVerification(first))

    // MTP passthrough has no speculative rounds and must not erase the most recent verified decode.
    telemetry.record(proposed: 0, accepted: 0, passthroughReason: "unsupported", verification: nil)
    #expect(telemetry.acceptance == 0.6)
    #expect(telemetry.latestVerification == NativeSpeculativeVerification(first))

    let second = SpeculativeDecodingTelemetry(
      roundCount: 1, draftTokenCount: 2, acceptedDraftTokenCount: 1,
      targetModelCallCount: 1, draftModelCallCount: 1, targetVerifiedTokenCount: 3, emittedTokenCount: 2)
    telemetry.record(proposed: 2, accepted: 1, passthroughReason: nil, verification: second)
    #expect(telemetry.acceptance == 4.0 / 7.0)
    #expect(telemetry.latestVerification == NativeSpeculativeVerification(second))
  }
}
