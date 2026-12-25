// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Row 2544: the model router's free-memory margin (specs/orvlet-engine-router-memory-margin-row-2544.md).
// These are decisions over a slot snapshot; the real-engine receipt drives two real models.

import Foundation
import Testing

@testable import OrvletEngine

@Suite("Row 2544 router free-memory margin")
struct RouterMarginRow2544Tests {
  private let GiB: UInt64 = 1 << 30
  private let base = ContinuousClock.now

  private func candidate(
    _ id: String, minutesAgo: Int, pinned: Bool = false, busy: Bool = false,
    queued: Int = 0, bytes: UInt64
  ) -> EngineModelSlots.MarginCandidate {
    .init(modelID: id, lastUsed: base.advanced(by: .seconds(-60 * minutesAgo)),
      pinned: pinned, activeRequests: busy ? 1 : 0, queuedRequests: queued, residentBytes: bytes)
  }

  @Test func aZeroMarginNeverUnloadsAnything() {
    let plan = EngineModelSlots.evictionsToKeepMargin(
      availableBytes: 1 * GiB, incomingBytes: 8 * GiB, marginBytes: 0,
      candidates: [candidate("a", minutesAgo: 10, bytes: 4 * GiB)])
    #expect(plan.isEmpty)
  }

  @Test func aLoadThatLeavesTheMarginFreeEvictsNothing() {
    // 20 free, load 8, margin 8: 12 stay free, so the margin holds.
    let plan = EngineModelSlots.evictionsToKeepMargin(
      availableBytes: 20 * GiB, incomingBytes: 8 * GiB, marginBytes: 8 * GiB,
      candidates: [candidate("a", minutesAgo: 10, bytes: 4 * GiB)])
    #expect(plan.isEmpty)
  }

  @Test func theLeastRecentlyUsedIdleModelMakesRoomFirst() {
    // 10 free, load 8, margin 8: needs 6 more bytes than free; the oldest idle model has 8.
    let plan = EngineModelSlots.evictionsToKeepMargin(
      availableBytes: 10 * GiB, incomingBytes: 8 * GiB, marginBytes: 8 * GiB,
      candidates: [
        candidate("recent", minutesAgo: 1, bytes: 16 * GiB),
        candidate("oldest", minutesAgo: 30, bytes: 8 * GiB),
      ])
    #expect(plan == ["oldest"], "the oldest use goes first even when a newer model is larger")
  }

  @Test func everyVictimIsNeededInUseOrder() {
    // 4 free, load 4, margin 10 → needs 10 more; the two oldest give 4 + 3 + 3.
    let plan = EngineModelSlots.evictionsToKeepMargin(
      availableBytes: 4 * GiB, incomingBytes: 4 * GiB, marginBytes: 10 * GiB,
      candidates: [
        candidate("c", minutesAgo: 1, bytes: 32 * GiB),
        candidate("b", minutesAgo: 20, bytes: 3 * GiB),
        candidate("a", minutesAgo: 40, bytes: 3 * GiB),
      ])
    #expect(plan == ["a", "b", "c"], "use order decides, and the plan stops once the margin is covered")
  }

  @Test func pinnedBusyAndQueuedModelsAreNeverUnloaded() {
    let plan = EngineModelSlots.evictionsToKeepMargin(
      availableBytes: 1 * GiB, incomingBytes: 8 * GiB, marginBytes: 8 * GiB,
      candidates: [
        candidate("pinned", minutesAgo: 40, pinned: true, bytes: 32 * GiB),
        candidate("busy", minutesAgo: 30, busy: true, bytes: 32 * GiB),
        candidate("queued", minutesAgo: 20, queued: 1, bytes: 32 * GiB),
      ])
    #expect(plan.isEmpty, "a margin cannot take a model with work or a pin")
  }

  @Test func aMarginLargerThanEveryResidentModelStillPlansThemAll() {
    let plan = EngineModelSlots.evictionsToKeepMargin(
      availableBytes: 2 * GiB, incomingBytes: 1 * GiB, marginBytes: 64 * GiB,
      candidates: [
        candidate("a", minutesAgo: 10, bytes: 4 * GiB),
        candidate("b", minutesAgo: 20, bytes: 4 * GiB),
      ])
    #expect(plan == ["b", "a"], "the router plans what it can and lets the governor refuse the rest")
  }

  @Test func overflowNeverPlansAnEviction() {
    let plan = EngineModelSlots.evictionsToKeepMargin(
      availableBytes: 0, incomingBytes: UInt64.max, marginBytes: 1,
      candidates: [candidate("a", minutesAgo: 10, bytes: 1)])
    #expect(plan.isEmpty)
  }
}
