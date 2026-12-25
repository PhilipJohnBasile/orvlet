// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
import Foundation
import Testing
@testable import OrvletEngine

/// Row 2974: when concurrent long-context streams do not fit the budget, the refusal says how many other streams are
/// running and names the two ways out (fewer streams or a shorter context).
@Suite(.serialized) struct StreamAdmissionAdviceRow2974Tests {
  init() { MetalLibraryAnchor.register }

  @Test func refusalNamesRunningStreamsAndAShorterContext() throws {
    let plan = NativeTurnAdmissionPlan(kvBytesPerToken: 1 << 20, contextTokens: 131072, maximumTokens: 512)
    let advice = try plan.advice(tokens: 81_000, held: 0, availableBytes: 40_000 << 20, smallerPrecision: nil, runningStreams: 7)
    #expect(advice.contains("7 other streams are running"))
    #expect(advice.contains("run fewer streams at once"))
    #expect(advice.contains("shorten this one to about"))
    let alone = try plan.advice(tokens: 81_000, held: 0, availableBytes: 40_000 << 20, smallerPrecision: nil)
    #expect(!alone.contains("running"), "a single stream gets the earlier advice unchanged")
  }

  @Test func theGovernorCountsLiveReservationsAndRefusesWithTheSuggestion() throws {
    let governor = EngineGovernor(budget: NativeMemoryBudget(physical: 16 << 30, recommended: 12 << 30),
      observeSystem: false, systemAvailable: { nil })
    governor.configureWiredLimit(bytes: 4 << 30)
    var leases: [NativeMemoryLease] = []
    for index in 0..<3 {
      var estimate = NativeMemoryEstimate()
      estimate.scratchBytes = 1 << 30
      leases.append(try governor.reserveModelMemory(estimate, job: "stream-\(index)"))
    }
    #expect(governor.activeReservationCount() == 3)
    var big = NativeMemoryEstimate()
    big.scratchBytes = 2 << 30
    do {
      _ = try governor.reserveModelMemory(big, job: "stream-3", advice: "Run fewer streams at once.")
      Issue.record("expected a refusal")
    } catch let failure as CoreFailure {
      #expect(failure.code == "resource_pressure")
      #expect(failure.message.contains("Run fewer streams at once."))
    }
    leases.removeAll()
    #expect(governor.activeReservationCount() == 0)
  }
}
