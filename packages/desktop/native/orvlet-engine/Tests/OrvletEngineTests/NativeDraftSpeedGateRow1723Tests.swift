// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import Testing
@testable import OrvletEngine

/// Row 1723 (specs/orvlet-engine-mtp-speculation.md, "Measured per-request speed gate").
struct NativeDraftSpeedGateRow1723Tests {
  private func counters(draftedTps: Double?, plainTps: Double?, refused: Int = 0)
    -> NativeDraftSpeedGate.Counters {
    var value = NativeDraftSpeedGate.Counters()
    if let draftedTps {
      value.draftedSamples = 2
      value.draftedOutputTokens = Int(draftedTps * 2)
      value.draftedMilliseconds = 2_000
    }
    if let plainTps {
      value.plainSamples = 2
      value.plainOutputTokens = Int(plainTps * 2)
      value.plainMilliseconds = 2_000
    }
    value.refusedRequests = refused
    return value
  }

  @Test func calibrationProbesTwoDraftedThenTwoPlainSamplesWithoutCountingRefusals() {
    #expect(NativeDraftSpeedGate.allowsDrafting(counters(draftedTps: nil, plainTps: nil)))
    #expect(!NativeDraftSpeedGate.allowsDrafting(counters(draftedTps: 5, plainTps: nil)))
    #expect(NativeDraftSpeedGate.allowsDrafting(counters(draftedTps: nil, plainTps: 50)))

    let registry = NativeDraftSpeedGateRegistry()
    // Requests 1 and 2 draft so the drafted arm reaches minimumSamplesPerArm.
    #expect(registry.allowsDrafting(modelIdentity: "m", source: "mtp"))
    registry.recordDrafted(modelIdentity: "m", source: "mtp", outputTokens: 80, milliseconds: 2_000, proposed: 60, accepted: 10)
    #expect(registry.allowsDrafting(modelIdentity: "m", source: "mtp"))
    registry.recordDrafted(modelIdentity: "m", source: "mtp", outputTokens: 80, milliseconds: 2_000, proposed: 60, accepted: 10)

    // Requests 3 and 4 take plain decoding to measure the baseline arm, without incrementing refusedRequests.
    #expect(!registry.allowsDrafting(modelIdentity: "m", source: "mtp"))
    #expect(registry.counters(modelIdentity: "m", source: "mtp").refusedRequests == 0)
    registry.recordPlain(modelIdentity: "m", source: "mtp", outputTokens: 120, milliseconds: 2_000)
    #expect(!registry.allowsDrafting(modelIdentity: "m", source: "mtp"))
    #expect(registry.counters(modelIdentity: "m", source: "mtp").refusedRequests == 0)
    registry.recordPlain(modelIdentity: "m", source: "mtp", outputTokens: 120, milliseconds: 2_000)

    // Now both arms are measured (40 tok/s drafted vs 60 tok/s plain): request 5 is refused and counted.
    #expect(!registry.allowsDrafting(modelIdentity: "m", source: "mtp"))
    #expect(registry.counters(modelIdentity: "m", source: "mtp").refusedRequests == 1)
  }

  @Test func measuredWinStaysOnAndMeasuredLossTurnsOff() {
    #expect(NativeDraftSpeedGate.allowsDrafting(counters(draftedTps: 60, plainTps: 50)))
    #expect(!NativeDraftSpeedGate.allowsDrafting(counters(draftedTps: 40, plainTps: 50)))
    #expect(!NativeDraftSpeedGate.allowsDrafting(counters(draftedTps: 50, plainTps: 50)))
  }

  @Test func refusedSourceIsReprobedEveryEighthRequest() {
    for refused in 0..<7 {
      #expect(!NativeDraftSpeedGate.allowsDrafting(counters(draftedTps: 40, plainTps: 50, refused: refused)))
    }
    #expect(NativeDraftSpeedGate.allowsDrafting(counters(draftedTps: 40, plainTps: 50, refused: 7)))
  }

  @Test func registryKeepsModelsAndSourcesApartAndIgnoresNoise() {
    let registry = NativeDraftSpeedGateRegistry()
    registry.recordDrafted(modelIdentity: "a", source: "mtp", outputTokens: 100, milliseconds: 1_000, proposed: 80, accepted: 40)
    registry.recordDrafted(modelIdentity: "a", source: "mtp", outputTokens: 100, milliseconds: 1_000, proposed: 80, accepted: 40)
    registry.recordPlain(modelIdentity: "a", source: "mtp", outputTokens: 200, milliseconds: 1_000)
    registry.recordPlain(modelIdentity: "a", source: "mtp", outputTokens: 200, milliseconds: 1_000)
    // Noise: too few output tokens to time, and an impossible acceptance count.
    registry.recordPlain(modelIdentity: "a", source: "mtp", outputTokens: 3, milliseconds: 1)
    registry.recordDrafted(modelIdentity: "a", source: "mtp", outputTokens: 100, milliseconds: 1, proposed: 1, accepted: 2)

    let a = registry.counters(modelIdentity: "a", source: "mtp")
    #expect(a.draftedSamples == 2 && a.plainSamples == 2)
    #expect(a.acceptance == 0.5)
    #expect(!registry.allowsDrafting(modelIdentity: "a", source: "mtp"))
    #expect(registry.counters(modelIdentity: "a", source: "mtp").refusedRequests == 1)
    // Another model and eagle/dflash sources keep independent counters, so they start unmeasured.
    #expect(registry.allowsDrafting(modelIdentity: "b", source: "mtp"))
    #expect(registry.allowsDrafting(modelIdentity: "a", source: "eagle"))
    #expect(registry.allowsDrafting(modelIdentity: "a", source: "dflash"))
  }

  @Test func killSwitchDisablesTheGate() {
    let registry = NativeDraftSpeedGateRegistry()
    registry.recordDrafted(modelIdentity: "a", source: "mtp", outputTokens: 100, milliseconds: 1_000, proposed: 10, accepted: 1)
    registry.recordDrafted(modelIdentity: "a", source: "mtp", outputTokens: 100, milliseconds: 1_000, proposed: 10, accepted: 1)
    registry.recordPlain(modelIdentity: "a", source: "mtp", outputTokens: 200, milliseconds: 1_000)
    registry.recordPlain(modelIdentity: "a", source: "mtp", outputTokens: 200, milliseconds: 1_000)
    #expect(registry.allowsDrafting(modelIdentity: "a", source: "mtp", environment: ["ORVLET_DRAFT_SPEED_GATE": "0"]))
  }
}
