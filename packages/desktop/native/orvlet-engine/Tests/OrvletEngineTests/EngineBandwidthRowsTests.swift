// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import Metal
import Testing

@testable import OrvletEngine

/// Rows 1110, 1228 and 1289: the estimate's window, configuration peak and share of peak, the
/// controlled reference read on this Mac's GPU, the counter sets Metal exposes, and the utilization
/// sample's sources (specs/orvlet-engine-effective-bandwidth-v153-row-1110.md,
/// specs/orvlet-engine-published-memory-bandwidths-v153-row-1228.md,
/// specs/engine-resource-utilization-timeline-row1289-v153.md).
@Suite(.serialized) struct EngineBandwidthRowsTests {
  init() { MetalLibraryAnchor.register }

  // MARK: Row 1228: configuration peaks

  @Test func aPublishedGPUCountSelectsOneConfigurationAndAnythingElseKeepsTheRange() throws {
    let exact = try #require(EngineBandwidthEstimate.peak(for: "Apple M5 Max", gpuCores: 40))
    #expect(exact.peak == .init(low: 614, high: 614) && exact.basis == "configuration")
    #expect(EngineBandwidthEstimate.peak(for: "Apple M5 Max", gpuCores: 32)?.peak == .init(low: 460, high: 460))
    #expect(EngineBandwidthEstimate.peak(for: "Apple M4 Max", gpuCores: 40)?.peak == .init(low: 546, high: 546))
    #expect(EngineBandwidthEstimate.peak(for: "Apple M3 Max", gpuCores: 30)?.peak == .init(low: 300, high: 300))
    let unlisted = try #require(EngineBandwidthEstimate.peak(for: "Apple M5 Max", gpuCores: 36))
    #expect(unlisted.peak == .init(low: 460, high: 614) && unlisted.basis == "range", "an unpublished count is not guessed")
    #expect(EngineBandwidthEstimate.peak(for: "Apple M5 Max", gpuCores: nil)?.basis == "range")
    let single = try #require(EngineBandwidthEstimate.peak(for: "Apple M5 Pro", gpuCores: 20))
    #expect(single.peak == .init(low: 307, high: 307) && single.basis == "chip")
    #expect(EngineBandwidthEstimate.peak(for: "Apple M5 Ultra", gpuCores: 80)?.peak == .init(low: 1_200, high: 1_200))
    let m6 = try #require(EngineBandwidthEstimate.peak(for: "Apple M6", gpuCores: 12))
    #expect(m6.peak == .init(low: 153, high: 170) && m6.basis == "range", "memory-configuration peaks stay a range")
    #expect(EngineBandwidthEstimate.peak(for: "Apple M9 Hyper", gpuCores: 40) == nil)
    #expect(EngineBandwidthEstimate.peak(for: nil, gpuCores: 40) == nil)
  }

  @Test func onlyPositiveWholeGPUCountsAreAccepted() {
    #expect(EngineBandwidthEstimate.gpuCores(from: NSNumber(value: 40)) == 40)
    #expect(EngineBandwidthEstimate.gpuCores(from: NSNumber(value: true)) == nil)
    #expect(EngineBandwidthEstimate.gpuCores(from: NSNumber(value: 0)) == nil)
    #expect(EngineBandwidthEstimate.gpuCores(from: NSNumber(value: -8)) == nil)
    #expect(EngineBandwidthEstimate.gpuCores(from: NSNumber(value: 40.5)) == nil)
    #expect(EngineBandwidthEstimate.gpuCores(from: "40") == nil)
    #expect(EngineBandwidthEstimate.gpuCores(from: nil) == nil)
    print("this Mac: \(EngineBandwidthEstimate.chipName ?? "unknown"), GPU cores \(EngineBandwidthEstimate.gpuCoreCount.map(String.init) ?? "unknown")")
  }

  // MARK: Rows 1110 and 1228: share and window

  @Test func theShareOfPeakIsTheEstimateOverThePublishedFigure() throws {
    let window = EngineBandwidthEstimate.Window.live(updates: 307, seconds: 1)
    let exact = EngineBandwidthEstimate.make(chip: "Apple M5 Max", gpuCores: 40, model: (1_000_000_000, false),
      liveRate: 307, lastRate: nil, liveWindow: window)
    #expect(exact.effectiveGBps == 307 && exact.live && exact.peakBasis == "configuration")
    #expect(exact.peakShare == .init(low: 0.5, high: 0.5))
    #expect(exact.window == window && exact.window?.counts == "output-updates")
    let range = EngineBandwidthEstimate.make(chip: "Apple M5 Max", model: (1_000_000_000, false), liveRate: 307, lastRate: nil)
    #expect(range.peakBasis == "range")
    #expect(range.peakShare == .init(low: 0.5, high: 0.667), "a range peak gives a range share")
    let over = EngineBandwidthEstimate.make(chip: "Apple M1", model: (2_000_000_000, false), liveRate: 50, lastRate: nil)
    #expect(over.effectiveGBps == 100 && (over.peakShare?.low ?? 0) > 1, "a share above the peak is never clamped")
    let unknown = EngineBandwidthEstimate.make(chip: "Apple M9 Hyper", model: (1_000_000_000, false), liveRate: 10, lastRate: nil)
    #expect(unknown.peakGBps == nil && unknown.peakShare == nil && unknown.peakBasis == nil)
  }

  @Test func idleEstimatesCarryTheLastRequestsWindowAndUnsupportedBasesCarryNoShare() {
    let last = EngineBandwidthEstimate.Window.last(tokens: 99, seconds: 0.5)
    let idle = EngineBandwidthEstimate.make(chip: "Apple M4 Pro", model: (500_000_000, false), liveRate: nil,
      lastRate: last.rate, liveWindow: .live(updates: 1, seconds: 1), lastWindow: last)
    #expect(!idle.live && idle.tokensPerSecond == 198 && idle.effectiveGBps == 99)
    #expect(idle.window == last && idle.window?.kind == "last-request" && idle.window?.counts == "tokens")
    let noRate = EngineBandwidthEstimate.make(chip: "Apple M4 Pro", model: (500_000_000, false), liveRate: nil, lastRate: nil,
      lastWindow: last)
    #expect(noRate.window == nil && noRate.effectiveGBps == nil && noRate.peakShare == nil)
    let moe = EngineBandwidthEstimate.make(chip: "Apple M5", model: (9_000_000_000, true), liveRate: 40, lastRate: nil,
      liveWindow: .live(updates: 40, seconds: 1))
    #expect(moe.effectiveGBps == nil && moe.peakShare == nil && moe.activeWeightBytes == nil)
    #expect(EngineBandwidthEstimate.make(chip: nil, model: nil, liveRate: nil, lastRate: nil).peakShare == nil)
    #expect(EngineBandwidthEstimate.Window.last(tokens: 0, seconds: 1).rate == nil)
    #expect(EngineBandwidthEstimate.Window.last(tokens: 10, seconds: 0).rate == nil)
  }

  @Test func theWindowsComeFromTheLiveMeterAndTheLastRecordedRequest() throws {
    let metrics = EngineMetrics()
    #expect(metrics.liveDecodeWindow() == nil && metrics.lastDecodeWindow() == nil)
    let id = UUID()
    let meter = metrics.makeMeter(id: id)
    #expect(meter.id == id, "the meter carries the request record's id")
    meter.admitted(model: "fixture")
    meter.token()
    #expect(metrics.liveDecodeWindow() == nil, "one update has no interval")
    usleep(20_000)
    meter.token()
    meter.token()
    let live = try #require(metrics.liveDecodeWindow())
    #expect(live.kind == "live-request" && live.decodeTokens == 2 && live.decodeSeconds >= 0.015)
    meter.finished()
    #expect(metrics.liveDecodeWindow() == nil)

    var record = LocalAPIRequestRecord(id: id, timestamp: Date(), method: "POST", route: "/v1/chat/completions",
      model: "fixture", status: 200, outcome: .completed, promptTokens: 5, outputTokens: 11,
      firstTextMilliseconds: 100, durationMilliseconds: 1200)
    var timings = EngineRequestMeter.Timings()
    timings.firstTokenMilliseconds = 100
    timings.lastTokenMilliseconds = 1100
    timings.chunks = 11
    record.timings = timings
    metrics.record(record)
    let last = try #require(metrics.lastDecodeWindow())
    #expect(last == .last(tokens: 10, seconds: 1) && last.rate == 10)
    #expect(metrics.snapshot().lastGenerationTokensPerSecond == 10, "the window and the summary rate agree")
    metrics.record(LocalAPIRequestRecord(id: UUID(), timestamp: Date(), method: "POST", route: "/v1/chat/completions",
      model: "fixture", status: 200, outcome: .completed, promptTokens: 5, outputTokens: 1, firstTextMilliseconds: 100,
      durationMilliseconds: 200))
    #expect(metrics.lastDecodeWindow() == nil, "a request without a rate clears the last window")
  }

  // MARK: Row 1110: controlled reference read on the real GPU

  @Test func theReferenceBufferIsBoundedByTheWorkingSet() {
    #expect(EngineBandwidthReference.bufferBytes(recommendedWorkingSet: 128 << 30) == 1 << 30)
    #expect(EngineBandwidthReference.bufferBytes(recommendedWorkingSet: 8 << 30) == 512 << 20)
    #expect(EngineBandwidthReference.bufferBytes(recommendedWorkingSet: 1 << 30) == 256 << 20)
    #expect(EngineBandwidthReference.bufferBytes(recommendedWorkingSet: 5_000_000_000) % 16 == 0)
  }

  @Test func theReferenceReadRunsOnThisMacsGPUAndStaysBelowThePublishedPeak() throws {
    let device = try #require(MTLCreateSystemDefaultDevice())
    let measurement = try EngineBandwidthReference.measure(device: device, bufferBytes: 256 << 20, warmups: 1, runs: 3)
    print("reference read: \(measurement)")
    #expect(measurement.method == "metal-read-kernel" && measurement.runs == 3 && measurement.bufferBytes == 256 << 20)
    #expect(measurement.medianGBps > 1 && measurement.bestGBps >= measurement.medianGBps)
    #expect(measurement.medianGpuSeconds > 0 && measurement.device == device.name)
    if let peak = EngineBandwidthEstimate.peak(for: EngineBandwidthEstimate.chipName,
      gpuCores: EngineBandwidthEstimate.gpuCoreCount)?.peak {
      #expect(measurement.medianGBps <= peak.high * 1.05, "a workload cannot read faster than the published peak")
    }
    #expect(throws: CoreFailure.self) { _ = try EngineBandwidthReference.measure(device: device, bufferBytes: 15) }
  }

  @Test func theHostRefusesTheReferenceWhileBusyAndTheMonitorReportsTheResult() async throws {
    let host = EngineModelHost(governor: EngineGovernor(observeSystem: false), options: EngineOptions())
    try await host.acquire()
    await #expect(throws: CoreFailure.self) { _ = try await host.measureBandwidthReference() }
    await host.release()
    let measurement = try await host.measureBandwidthReference()
    #expect(EngineBandwidthReferenceStore.shared.last == measurement)
    #expect(await !host.gateBusy, "the turn is released after the measurement")
    let monitor = EngineMonitor(log: EngineLog(directory: nil))
    monitor.attach(host)
    let snapshot = await monitor.snapshot()
    #expect(snapshot.bandwidth?.reference == measurement)
    #expect(snapshot.bandwidth?.gpuCores == EngineBandwidthEstimate.gpuCoreCount)
    #expect(snapshot.bandwidth?.basis == "no-model" && snapshot.bandwidth?.peakShare == nil)
    let encoded = try JSONSerialization.jsonObject(with: try JSONEncoder().encode(snapshot)) as? [String: Any]
    let bandwidth = try #require(encoded?["bandwidth"] as? [String: Any])
    #expect((bandwidth["reference"] as? [String: Any])?["method"] as? String == "metal-read-kernel")
    await host.shutdown()
  }

  // MARK: Row 1228: hardware counters Metal exposes

  @Test func metalExposesNoMemoryTrafficCounterSet() throws {
    let sets = try #require(EngineBandwidthEstimate.metalCounterSets)
    print("Metal counter sets on this Mac: \(sets)")
    let device = try #require(MTLCreateSystemDefaultDevice())
    for set in device.counterSets ?? [] {
      print("  \(set.name): \(set.counters.map(\.name))")
    }
    #expect(!sets.contains(where: { $0.lowercased().contains("bandwidth") || $0.lowercased().contains("memory") }))
  }

  // MARK: Row 1289: documented sources and confidence

  @Test func everyUtilizationSampleNamesItsCountersAndTheCPUWindow() throws {
    let clock = LockedClock(10)
    let ticks = LockedTicks()
    let sampler = EngineResourceUtilizationSampler(readCPU: { ticks.next() }, readGPU: { 33 }, now: { clock.value })
    let first = sampler.sample()
    #expect(first.cpuPercent == nil && first.cpuWindowSeconds == nil)
    clock.value = 11.5
    let second = sampler.sample()
    #expect(second.cpuPercent == 25 && second.cpuWindowSeconds == 1.5)
    #expect(second.cpuSource == "host-processor-info" && second.cpuConfidence == "documented-counter")
    #expect(second.gpuSource == "ioregistry-best-effort" && second.gpuConfidence == "best-effort")
    #expect(second.scope == "system" && second.neuralEngine == "unavailable")
    let json = try #require(try JSONSerialization.jsonObject(with: try JSONEncoder().encode(second)) as? [String: Any])
    #expect(json["neuralEngine"] as? String == "unavailable" && json["cpuWindowSeconds"] as? Double == 1.5)
    #expect(json["cpuConfidence"] as? String == "documented-counter")
  }
}

private final class LockedClock: @unchecked Sendable {
  private let lock = NSLock()
  private var current: Double
  init(_ value: Double) { current = value }
  var value: Double {
    get { lock.withLock { current } }
    set { lock.withLock { current = newValue } }
  }
}

/// Cumulative ticks for one core: 25 busy of 100 between the two reads.
private final class LockedTicks: @unchecked Sendable {
  private let lock = NSLock()
  private var reads = 0
  func next() -> [EngineProcessorCPUState] {
    lock.withLock {
      defer { reads += 1 }
      return reads == 0
        ? [EngineProcessorCPUState(user: 100, system: 0, idle: 300, nice: 0)]
        : [EngineProcessorCPUState(user: 120, system: 5, idle: 375, nice: 0)]
    }
  }
}
