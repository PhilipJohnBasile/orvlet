// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import Testing
@testable import OrvletEngine

@Suite struct EngineModelSlotsTests {
  @Test func evictionChoosesLeastRecentlyUsedEligibleSlot() {
    let clock = ContinuousClock()
    let oldest = clock.now
    let recent = oldest.advanced(by: .seconds(10))
    let mostRecent = recent.advanced(by: .seconds(10))
    let candidates = [
      EngineModelSlots.Candidate(modelID: "pinned", lastUsed: oldest, pinned: true, activeRequests: 0, queuedRequests: 0),
      EngineModelSlots.Candidate(modelID: "busy", lastUsed: oldest, pinned: false, activeRequests: 1, queuedRequests: 0),
      EngineModelSlots.Candidate(modelID: "queued", lastUsed: oldest, pinned: false, activeRequests: 0, queuedRequests: 1),
      EngineModelSlots.Candidate(modelID: "recent", lastUsed: recent, pinned: false, activeRequests: 0, queuedRequests: 0),
      EngineModelSlots.Candidate(modelID: "oldest", lastUsed: oldest, pinned: false, activeRequests: 0, queuedRequests: 0),
      EngineModelSlots.Candidate(modelID: "most-recent", lastUsed: mostRecent, pinned: false, activeRequests: 0, queuedRequests: 0),
    ]

    #expect(EngineModelSlots.leastRecentlyUsed(candidates) == "oldest")
  }

  @Test func equalUseTimesHaveStableModelIDTieBreak() {
    let now = ContinuousClock.now
    let candidates = ["z-model", "a-model"].map {
      EngineModelSlots.Candidate(modelID: $0, lastUsed: now, pinned: false, activeRequests: 0, queuedRequests: 0)
    }

    #expect(EngineModelSlots.leastRecentlyUsed(candidates) == "a-model")
  }

  @Test func idleDeadlinesAreIndependentAndRespectPinAndZeroTTL() throws {
    let idleSince = Date(timeIntervalSince1970: 1_000)

    #expect(EngineModelSlots.idleDeadline(since: idleSince, seconds: 30, pinned: false) == idleSince.addingTimeInterval(30))
    #expect(EngineModelSlots.idleDeadline(since: idleSince, seconds: 90, pinned: false) == idleSince.addingTimeInterval(90))
    #expect(EngineModelSlots.idleDeadline(since: idleSince, seconds: 30, pinned: true) == nil)
    #expect(EngineModelSlots.idleDeadline(since: idleSince, seconds: 0, pinned: false) == nil)
    #expect(EngineModelSlots.idleDeadline(since: idleSince, seconds: -1, pinned: false) == nil)
  }

  @Test func expiryRequiresCurrentDueUnpinnedIdleUnqueuedSlot() {
    let deadline = Date(timeIntervalSince1970: 1_030)
    let due = Date(timeIntervalSince1970: 1_031)
    let current = EngineModelSlots.Expiry(generation: 4, deadline: deadline, pinned: false, activeRequests: 0,
      queuedRequests: 0, hasTurnWaiters: false)

    #expect(!EngineModelSlots.shouldExpire(expectedGeneration: 3, current: current, now: due), "a stale timer cannot unload a reused slot")
    #expect(!EngineModelSlots.shouldExpire(expectedGeneration: 4, current: current, now: deadline.addingTimeInterval(-1)))
    #expect(EngineModelSlots.shouldExpire(expectedGeneration: 4, current: current, now: due))
    #expect(!EngineModelSlots.shouldExpire(expectedGeneration: 4,
      current: EngineModelSlots.Expiry(generation: 4, deadline: deadline, pinned: true, activeRequests: 0,
        queuedRequests: 0, hasTurnWaiters: false), now: due))
    #expect(!EngineModelSlots.shouldExpire(expectedGeneration: 4,
      current: EngineModelSlots.Expiry(generation: 4, deadline: deadline, pinned: false, activeRequests: 1,
        queuedRequests: 0, hasTurnWaiters: false), now: due))
    #expect(!EngineModelSlots.shouldExpire(expectedGeneration: 4,
      current: EngineModelSlots.Expiry(generation: 4, deadline: deadline, pinned: false, activeRequests: 0,
        queuedRequests: 1, hasTurnWaiters: false), now: due))
    #expect(!EngineModelSlots.shouldExpire(expectedGeneration: 4,
      current: EngineModelSlots.Expiry(generation: 4, deadline: deadline, pinned: false, activeRequests: 0,
        queuedRequests: 0, hasTurnWaiters: true), now: due))
  }

  @Test func activityCanAdvanceTheExpiryGeneration() {
    #expect(EngineModelSlots.nextGeneration(after: 8) == 9)
    #expect(EngineModelSlots.nextGeneration(after: .max) == 0)
  }
}
