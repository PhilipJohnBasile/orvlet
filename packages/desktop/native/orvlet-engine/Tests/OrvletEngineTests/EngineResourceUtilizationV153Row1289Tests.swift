// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import Testing

@testable import OrvletEngine

@Suite(.serialized) struct EngineResourceUtilizationV153Row1289Tests {
  private func ticks(user: UInt64, system: UInt64 = 0, idle: UInt64, nice: UInt64 = 0)
    -> EngineProcessorCPUState
  {
    EngineProcessorCPUState(user: user, system: system, idle: idle, nice: nice)
  }

  @Test func cpuPercentUsesBusyDeltasAcrossAllLogicalCores() {
    var sampler = EngineProcessorCPUCounterSampler()
    #expect(sampler.sample([ticks(user: 0, idle: 100), ticks(user: 0, idle: 100)]) == nil)
    // Cumulative counters: core deltas are 60 busy/40 idle and 20 busy/80 idle, so 80 of 200 ticks.
    let percent = sampler.sample([ticks(user: 60, idle: 140), ticks(user: 20, idle: 180)])
    #expect(percent == 40)
  }

  @Test func cpuCounterResetAndCoreCountChangeRebaselineWithoutInventingUsage() {
    var sampler = EngineProcessorCPUCounterSampler()
    #expect(sampler.sample([ticks(user: 100, idle: 100)]) == nil)
    #expect(sampler.sample([ticks(user: 90, idle: 120)]) == nil)
    #expect(sampler.sample([ticks(user: 120, idle: 190)]) == 30)
    #expect(sampler.sample([ticks(user: 125, idle: 195), ticks(user: 5, idle: 95)]) == nil)
  }

  @Test func unsupportedAndInvalidGpuValuesStayUnavailable() {
    #expect(EngineResourceUtilizationSampler.gpuPercent(from: nil) == nil)
    #expect(EngineResourceUtilizationSampler.gpuPercent(from: NSNumber(value: -1)) == nil)
    #expect(EngineResourceUtilizationSampler.gpuPercent(from: NSNumber(value: 100.1)) == nil)
    #expect(EngineResourceUtilizationSampler.gpuPercent(from: NSNumber(value: Double.nan)) == nil)
    #expect(EngineResourceUtilizationSampler.gpuPercent(from: NSNumber(value: true)) == nil)
    #expect(EngineResourceUtilizationSampler.gpuPercent(from: NSNumber(value: 57.26)) == 57.3)
    #expect(
      EngineResourceUtilizationSampler.gpuPercent(inPerformanceStatistics: [
        "Device Utilization %": NSNumber(value: 24.6)
      ]) == 24.6)
    #expect(EngineResourceUtilizationSampler.gpuPercent(inPerformanceStatistics: [:]) == nil)
    #expect(
      EngineResourceUtilizationSampler.gpuPercent(inPerformanceStatistics: "not a dictionary")
        == nil)
  }

  @Test func oneMonitorSampleCarriesTimestampAndBestEffortSource() {
    let sampler = EngineResourceUtilizationSampler(
      readCPU: { [ticks(user: 10, idle: 90)] }, readGPU: { 42.5 }, now: { 1234.5 })
    let first = sampler.sample()
    let second = sampler.sample()
    #expect(first.sampledAt == 1234.5)
    #expect(first.cpuPercent == nil, "the first cumulative CPU counter reading has no delta")
    #expect(second.cpuPercent == nil, "no counter delta does not become zero")
    #expect(first.gpuPercent == 42.5)
    #expect(first.gpuSource == "ioregistry-best-effort")
  }

  @Test func monitorSamplesOnlyWhileItsLiveActivityIsGenerating() async {
    let reads = LockedResourceReadCount()
    let value = EngineResourceUtilization(
      sampledAt: 10, cpuPercent: 25, gpuPercent: nil,
      gpuSource: EngineResourceUtilization.gpuSourceId)
    let monitor = EngineMonitor(
      log: EngineLog(directory: nil),
      systemMemory: {
        EngineSystemMemory(
          physicalBytes: 1, availableBytes: nil, swapUsedBytes: nil, memoryStatusLevel: nil,
          metalAllocatedBytes: nil, metalRecommendedWorkingSetBytes: nil)
      },
      resourceUtilization: {
        reads.increment()
        return value
      })

    #expect(await monitor.snapshot().resourceUtilization == nil)
    #expect(reads.value == 0)
    let meter = monitor.metrics.makeMeter()
    meter.admitted(model: "fixture")
    #expect(await monitor.snapshot().resourceUtilization == value)
    #expect(reads.value == 1)
    meter.finished()
  }

  @Test func ioReportDiagnosticSummaryComputesWattsAndClusterPercentages() {
    let delta = summarizeIOReportDeltaChannels([
      IOReportChannelReading(
        group: "Energy Model", subgroup: "Energy Model", channel: "GPU Energy",
        unitLabel: "mJ", simpleValue: 2_500, states: []),
      IOReportChannelReading(
        group: "GPU Stats", subgroup: "GPU Performance States", channel: "GPUPH",
        unitLabel: "24Mticks", simpleValue: nil,
        states: [("OFF", 250), ("P1", 500), ("P2", 250)]),
      IOReportChannelReading(
        group: "CPU Stats", subgroup: "CPU Complex Performance States", channel: "PCPU0",
        unitLabel: "ticks", simpleValue: nil,
        states: [("IDLE", 200), ("DOWN", 0), ("V1P0", 800)]),
      IOReportChannelReading(
        group: "CPU Stats", subgroup: "CPU Complex Performance States", channel: "MCPU00",
        unitLabel: "ticks", simpleValue: nil,
        states: [("IDLE", 750), ("V0P1", 250)]),
    ], elapsedSeconds: 0.5)
    #expect(delta.diagnosticOnly)
    #expect(delta.advisoryOnly)
    #expect(delta.available)
    #expect(delta.status == "measured")
    #expect(delta.gpuEnergyWatts == 5.0)
    #expect(delta.gpuActivePStatePercent == 75.0)
    #expect(delta.cpuSuperClusterActivePercent == 80.0)
    #expect(delta.cpuPerfClusterActivePercent == 25.0)
  }

  @Test func ioReportMissingLibraryFailsGracefullyWithoutAffectingNeuralEngine() {
    let missingSampler = EngineIOReportDiagnosticSampler(libraryPath: "/nonexistent/libIOReport.dylib")
    let diag = missingSampler.sample(at: 100.0)
    #expect(diag.diagnosticOnly)
    #expect(diag.advisoryOnly)
    #expect(!diag.available)
    #expect(diag.status == "unavailable")
    let resourceSampler = EngineResourceUtilizationSampler(
      readCPU: { [ticks(user: 10, idle: 90)] },
      readGPU: { 20.0 },
      now: { 100.0 },
      readIOReport: { missingSampler.sample(at: $0) }
    )
    let sample = resourceSampler.sample()
    #expect(sample.neuralEngine == "unavailable")
    #expect(sample.ioReport == .unavailable)
  }
}

private final class LockedResourceReadCount: @unchecked Sendable {
  private let lock = NSLock()
  private var count = 0
  var value: Int { lock.withLock { count } }
  func increment() { lock.withLock { count += 1 } }
}
