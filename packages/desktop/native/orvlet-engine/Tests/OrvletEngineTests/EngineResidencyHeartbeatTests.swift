// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import Testing
@testable import OrvletEngine

/// Row 2151: the residency heartbeat's policy, loop, pause/resume and wired-drop accounting.
struct EngineResidencyHeartbeatTests {
  private func sample(_ milliseconds: Double = 0.4) -> @Sendable () -> EngineResidencyHeartbeat.Sample {
    { .init(gpuMilliseconds: milliseconds, activeBytes: 1, cachedBytes: 2) }
  }

  @Test func intervalClampsToItsRange() {
    #expect(EngineResidencyHeartbeatConfiguration(interval: 0.01).interval == 0.5)
    #expect(EngineResidencyHeartbeatConfiguration(interval: 600).interval == 60)
    #expect(EngineResidencyHeartbeatConfiguration(interval: 2).interval == 2)
  }

  @Test func environmentOptsIn() {
    #expect(EngineResidencyHeartbeatConfiguration(environment: [:]) == nil)
    #expect(EngineResidencyHeartbeatConfiguration(environment: ["ORVLET_ENGINE_RESIDENCY_HEARTBEAT": "0"]) == nil)
    #expect(EngineResidencyHeartbeatConfiguration(environment: ["ORVLET_ENGINE_RESIDENCY_HEARTBEAT": "1"])?.interval == 2)
    #expect(EngineResidencyHeartbeatConfiguration(environment: [
      "ORVLET_ENGINE_RESIDENCY_HEARTBEAT": "1", "ORVLET_ENGINE_RESIDENCY_HEARTBEAT_SECONDS": "5",
    ])?.interval == 5)
    // A non-finite interval is refused rather than clamped to a surprise.
    #expect(EngineResidencyHeartbeatConfiguration(environment: [
      "ORVLET_ENGINE_RESIDENCY_HEARTBEAT": "1", "ORVLET_ENGINE_RESIDENCY_HEARTBEAT_SECONDS": "nan",
    ]) == nil)
  }

  @Test func aBeatRecordsItsCostAndPages() {
    let heartbeat = EngineResidencyHeartbeat(configuration: .init(interval: 1), sample: sample(1.5),
      pages: { (reclaimable: 3, free: 4, wired: 5) })
    let beat = heartbeat.beatIfIdle()
    #expect(beat?.gpuMilliseconds == 1.5)
    #expect(beat?.systemWiredBytes == 5)
    #expect(beat?.systemFreeBytes == 4)
    #expect(heartbeat.statistics.beats == 1)
    #expect(heartbeat.statistics.maximumGpuMilliseconds == 1.5)
  }

  @Test func pauseStopsBeatsUntilIdle() {
    let heartbeat = EngineResidencyHeartbeat(configuration: .init(interval: 1), sample: sample())
    heartbeat.noteBusy()
    #expect(heartbeat.isPaused)
    #expect(heartbeat.beatIfIdle() == nil)
    #expect(heartbeat.statistics.beats == 0)
    heartbeat.noteIdle()
    #expect(heartbeat.beatIfIdle() != nil)
    #expect(heartbeat.statistics.pauses == 1)
  }

  @Test func theLoopBeatsWhileIdleAndStops() async throws {
    let heartbeat = EngineResidencyHeartbeat(configuration: .init(interval: 0.5), sample: sample())
    heartbeat.start()
    try await Task.sleep(nanoseconds: 1_200_000_000)
    let beats = heartbeat.statistics.beats
    #expect(beats >= 2)
    heartbeat.noteBusy()
    try await Task.sleep(nanoseconds: 700_000_000)
    #expect(heartbeat.statistics.beats == beats)
    heartbeat.noteIdle()
    try await Task.sleep(nanoseconds: 700_000_000)
    #expect(heartbeat.statistics.beats > beats)
    heartbeat.stop()
    #expect(heartbeat.statistics.stopped)
    let stopped = heartbeat.statistics.beats
    try await Task.sleep(nanoseconds: 700_000_000)
    #expect(heartbeat.statistics.beats == stopped)
  }

  @Test func aLargeWiredDropIsRecorded() {
    let wired = LockedCounter(initial: 8 << 30)
    let heartbeat = EngineResidencyHeartbeat(configuration: .init(interval: 1), sample: sample(),
      pages: { (reclaimable: 0, free: 0, wired: wired.value) })
    _ = heartbeat.beatIfIdle()
    wired.value -= 1 << 30
    let beat = heartbeat.beatIfIdle()
    #expect(beat?.wiredDropBytes == 1 << 30)
    #expect(heartbeat.statistics.wiredDropBytes == 1 << 30)
    // A small fluctuation is not a re-residency signal.
    wired.value -= 1 << 20
    #expect(heartbeat.beatIfIdle()?.wiredDropBytes == 0)
  }

  /// A box a test can move between two beats; every read and write takes the lock.
  private final class LockedCounter: @unchecked Sendable {
    private let lock = NSLock()
    private var storage: UInt64
    init(initial: UInt64) { storage = initial }
    var value: UInt64 {
      get { lock.withLock { storage } }
      set { lock.withLock { storage = newValue } }
    }
  }
}
