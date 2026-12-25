// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import Testing
@testable import OrvletEngine

/// Row 2288: the expert-store sizing reserve and the wait for a previous engine's memory.
struct NativeExpertStoreSizingRow2288Tests {
  private let gib: UInt64 = 1 << 30

  @Test func spareSubtractsTheConfiguredKVReserveWorkingMemoryAndMargin() {
    // 16 GiB free; a 4 GiB context cache, 2.5 GiB working memory, the 2 GiB store margin.
    let spare = NativeExpertStoreSizing.spareBytes(
      available: 16 * gib, kvReserve: 4 * gib, working: 5 * gib / 2,
      margin: 2 * gib, expertBytes: 1024, ceiling: 32 * gib)
    #expect(spare == 15 * gib / 2)
    // Below the reserve there is no spare at all.
    #expect(NativeExpertStoreSizing.spareBytes(
      available: 4 * gib, kvReserve: 4 * gib, working: 5 * gib / 2,
      margin: 2 * gib, expertBytes: 1024, ceiling: 32 * gib) == 0)
  }

  @Test func spareIsRoundedToExpertsAndCappedByWhatStillStreams() {
    let rounded = NativeExpertStoreSizing.spareBytes(
      available: 8 * gib, kvReserve: 0, working: 0, margin: 0, expertBytes: 3_000, ceiling: 100 * gib)
    #expect(rounded % 3_000 == 0)
    let capped = NativeExpertStoreSizing.spareBytes(
      available: 100 * gib, kvReserve: 0, working: 0, margin: 0, expertBytes: 1_000, ceiling: 20_000)
    #expect(capped == 20_000)
  }

  /// A 4-billion-token cache geometry must not make the reserve smaller than the linear estimate.
  @Test func theKVReserveUsesTheWholeCacheGeometry() throws {
    let cost = KVCacheCost(bytesPerToken: 1024)
    #expect(try NativeExpertStoreSizing.kvReserveBytes(cache: cost, tokens: 16_384) == 16_777_216)
    #expect(try NativeExpertStoreSizing.kvReserveBytes(cache: cost, tokens: -4) == 0)
  }

  @Test func aRestartWaitsUntilThePreviousEnginesMemoryReturns() {
    var now: TimeInterval = 1_000
    var probes = 0
    // The previous engine released 6 GiB and saw 6.5 GiB free; the restart first sees 0.5 GiB.
    let record = NativeExpertStoreSizing.ExitRecord(
      pid: 424_242, at: now - 1, releasedBytes: 6 * gib, returnedAvailableBytes: 13 * gib / 2)
    let result = NativeExpertStoreSizing.waitForReturn(
      record: record, minimumBytes: 4 * gib,
      now: { now },
      probe: {
        probes += 1
        return probes < 3 ? gib / 2 : 13 * gib / 2
      },
      sleep: { now += $0 })
    #expect(result.settled)
    #expect(result.availableBytes == 13 * gib / 2)
    #expect(abs(result.waited - 0.4) < 0.001)
    #expect(probes == 3)
  }

  @Test func theWaitStopsAtTheStatedTime() {
    var now: TimeInterval = 2_000
    var probes = 0
    let record = NativeExpertStoreSizing.ExitRecord(
      pid: 424_242, at: now - 1, releasedBytes: 8 * gib, returnedAvailableBytes: 8 * gib)
    let result = NativeExpertStoreSizing.waitForReturn(
      record: record, minimumBytes: 4 * gib,
      now: { now },
      probe: {
        probes += 1
        return gib / 2
      },
      sleep: { now += $0 })
    #expect(!result.settled)
    #expect(result.availableBytes == gib / 2)
    #expect(abs(result.waited - NativeExpertStoreSizing.returnTimeout) < 0.001)
    #expect(probes >= 26 && probes <= 27)
  }

  @Test func aStaleOrSameProcessRecordDoesNotWait() {
    var now: TimeInterval = 3_000
    var probes = 0
    let probe = { probes += 1; return UInt64(1 << 20) }
    let stale = NativeExpertStoreSizing.ExitRecord(
      pid: 424_242, at: now - NativeExpertStoreSizing.recordFreshness - 1,
      releasedBytes: 8 * gib, returnedAvailableBytes: 8 * gib)
    let staleResult = NativeExpertStoreSizing.waitForReturn(
      record: stale, minimumBytes: 4 * gib, now: { now }, probe: probe, sleep: { now += $0 })
    #expect(staleResult.waited == 0 && probes == 1)
    let own = NativeExpertStoreSizing.ExitRecord(
      pid: getpid(), at: now - 1, releasedBytes: 8 * gib, returnedAvailableBytes: 8 * gib)
    let ownResult = NativeExpertStoreSizing.waitForReturn(
      record: own, minimumBytes: 4 * gib, now: { now }, probe: probe, sleep: { now += $0 })
    #expect(ownResult.waited == 0 && probes == 2)
    let none = NativeExpertStoreSizing.waitForReturn(
      record: nil, minimumBytes: 4 * gib, now: { now }, probe: probe, sleep: { now += $0 })
    #expect(none.waited == 0 && probes == 3)
  }

  @Test func waitThenSizeKeepsMoreExpertsThanSizingImmediately() {
    // Restart probe: 1 GiB free, then the previous engine's 6 GiB returns.
    let minimum: UInt64 = 4 * gib
    var now: TimeInterval = 4_000
    var probes = 0
    let record = NativeExpertStoreSizing.ExitRecord(
      pid: 424_242, at: now - 1, releasedBytes: 6 * gib, returnedAvailableBytes: 9 * gib)
    let waiting = NativeExpertStoreSizing.waitForReturn(
      record: record, minimumBytes: minimum,
      now: { now }, probe: { probes += 1; return probes == 1 ? gib : 9 * gib },
      sleep: { now += $0 })
    let sizing = { (available: UInt64) in
      NativeExpertStoreSizing.spareBytes(
        available: available, kvReserve: 2 * gib, working: 5 * gib / 2,
        margin: 2 * gib, expertBytes: 64 << 20, ceiling: 100 * gib)
    }
    #expect(sizing(waiting.availableBytes) > sizing(gib))
  }

  @Test func theExitRecordSurvivesAProcessBoundary() throws {
    let caches = FileManager.default.temporaryDirectory
      .appendingPathComponent("orvlet-row2288-\(UUID().uuidString)", isDirectory: true)
    defer { try? FileManager.default.removeItem(at: caches) }
    #expect(NativeExpertStoreSizing.loadExitRecord(caches: caches) == nil)
    NativeExpertStoreSizing.recordExit(
      releasedBytes: 6 * gib, availableBytes: 5 * gib, caches: caches, now: 123)
    let record = try #require(NativeExpertStoreSizing.loadExitRecord(caches: caches))
    #expect(record.pid == getpid())
    #expect(record.at == 123)
    #expect(record.releasedBytes == 6 * gib)
    #expect(record.returnedAvailableBytes == 5 * gib)
    // A zero-byte release writes nothing.
    NativeExpertStoreSizing.recordExit(releasedBytes: 0, availableBytes: 0, caches: caches, now: 124)
    #expect(NativeExpertStoreSizing.loadExitRecord(caches: caches)?.at == 123)
  }
}
