// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import Testing
@testable import OrvletEngine

/// Row 2175 (specs/orvlet-engine-runtime-parity.md, "Quiet-GPU benchmark runs and the contention
/// flag"): a performance run waits up to five minutes until the GPU stayed under 5 % for 15
/// continuous seconds, samples thermal state, power source, Low Power Mode and swap every 2
/// seconds while it measures, and marks the receipt contended when another app exceeded 5 % GPU
/// for three samples — idle samples only, so the run's own GPU work is never read as contention.
/// The readers and clock are injected here, so the wait and the flag are proven deterministically;
/// the live wiring runs through the engine's own IORegistry/power/swap readers.
@Suite(.serialized) struct EngineBenchmarkEnvironmentRow2175Tests {
  init() { MetalLibraryAnchor.register }

  /// A scripted machine: the GPU percentages (or nil for an unreadable counter) are consumed one
  /// per sample; the clock advances by the requested sleep instead of real time.
  private final class ScriptedMachine: @unchecked Sendable {
    let lock = NSLock()
    var gpu: [Double?]
    var thermal: UInt32 = 0
    var lowPower = false
    var source: EnginePowerSource = .ac
    var swap: UInt64? = 1_000
    var clock = 0.0
    var slept: [Double] = []

    init(_ gpu: [Double?]) { self.gpu = gpu }

    func monitor(threshold: Double = 5, quietFor: Double = 15, interval: Double = 2, maximumWait: Double = 300)
      -> EngineBenchmarkEnvironmentMonitor {
      EngineBenchmarkEnvironmentMonitor(
        readGPU: { [self] in lock.withLock { gpu.isEmpty ? nil : gpu.removeFirst() } },
        readConditions: { [self] in lock.withLock {
          EnginePowerConditions(thermalState: thermal, lowPowerMode: lowPower, powerSource: source) } },
        readSwap: { [self] in lock.withLock { swap } },
        now: { [self] in lock.withLock { clock } },
        nap: { [self] seconds in lock.withLock { slept.append(seconds); clock += seconds } },
        threshold: threshold, quietFor: quietFor, interval: interval, maximumWait: maximumWait)
    }
  }

  @Test func theWaitEndsAfterFifteenQuietSecondsAndTimesOutAfterFiveMinutes() async {
    // 8 quiet samples at 2 s = the 15-second quiet window (the eighth sample lands at +16 s).
    let quiet = ScriptedMachine([0, 1, 2, 0, 3, 1, 0, 2, 0])
    let wait = await quiet.monitor().waitForQuietGPU()
    #expect(!wait.timedOut && wait.waitedSeconds >= 15 && wait.waitedSeconds < 30,
      "the wait ends once the GPU stayed under 5% for 15 continuous seconds: \(wait)")

    // Busy samples keep the wait going until the five-minute cap, which records itself and lets
    // the run proceed — it never fails the benchmark.
    let busy = ScriptedMachine(Array(repeating: Optional(80.0), count: 400))
    let timeout = await busy.monitor().waitForQuietGPU()
    #expect(timeout.timedOut && timeout.waitedSeconds >= 300,
      "a still-busy GPU ends the wait at the five-minute mark: \(timeout)")
    #expect(busy.slept.allSatisfy { $0 == 2 }, "one sample every 2 seconds")

    // A busy stretch resets the quiet clock: 10 s quiet, a spike, then quiet again must wait
    // the full window from the spike.
    let spike = ScriptedMachine([0, 0, 0, 0, 0, 90, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0])
    let afterSpike = await spike.monitor().waitForQuietGPU()
    #expect(!afterSpike.timedOut && afterSpike.waitedSeconds >= 21,
      "a spike restarts the 15-second window: \(afterSpike)")

    // An unreadable counter never proves contention and never wedges the wait.
    let unreadable = ScriptedMachine([nil, nil, nil, nil, nil, nil, nil, nil, nil])
    let unreadableWait = await unreadable.monitor().waitForQuietGPU()
    #expect(!unreadableWait.timedOut && unreadableWait.waitedSeconds < 30)
  }

  @Test func threeIdleSamplesOverThresholdMarkTheRunContended() {
    // Another app holds the GPU while our engine is idle between requests: three samples over
    // 5 % mark the receipt contended.
    let other = ScriptedMachine([12, 3, 40, 50, 60, 2])
    let monitor = other.monitor()
    for _ in 0..<6 { monitor.record() }
    #expect(monitor.stop().contended, "three idle samples over 5% are another app's work")

    // The same spikes while our own request is in flight are the run's own GPU work: not
    // contention, however many there are.
    let ours = ScriptedMachine([12, 40, 50, 60, 90])
    let own = ours.monitor()
    own.beginEngineWork()
    for _ in 0..<5 { own.record() }
    let ownReport = own.stop()
    #expect(!ownReport.contended, "busy samples are the benchmark's own work: \(ownReport.samples)")
    #expect(ownReport.samples.count == 5 && ownReport.samples.allSatisfy(\.engineBusy))

    // Two idle samples are not enough; the flag needs three (row 2175).
    let two = ScriptedMachine([90, 90, 1])
    let pair = two.monitor()
    for _ in 0..<3 { pair.record() }
    #expect(!pair.stop().contended, "two other-app samples do not mark a run contended")

    // An unread GPU counter is recorded nil and never proves contention.
    let blind = ScriptedMachine([nil, nil, nil, nil])
    let blindMonitor = blind.monitor()
    for _ in 0..<4 { blindMonitor.record() }
    let blindReport = blindMonitor.stop()
    #expect(!blindReport.contended && blindReport.samples.allSatisfy { $0.gpuPercent == nil })
  }

  @Test func everySampleCarriesTheMachineProvenance() {
    let machine = ScriptedMachine([1, 2])
    machine.thermal = 2
    machine.lowPower = true
    machine.source = .battery
    machine.swap = 4_444
    let monitor = machine.monitor()
    monitor.record()
    let report = monitor.stop()
    guard let sample = report.samples.first else {
      Issue.record("no samples were recorded")
      return
    }
    #expect(sample.thermalState == 2 && sample.lowPowerMode && sample.powerSource == "battery")
    #expect(sample.swapUsedBytes == 4_444)
    #expect(sample.secondsIntoRun >= 0)
    // The thresholds the wait and the flag used travel with the receipt, beside the rule.
    #expect(report.thresholdPercent == 5 && report.quietSeconds == 15 && report.sampleIntervalSeconds == 2)
    #expect(report.maxWaitSeconds == 300)
    #expect(report.contentionRule.contains("\(EngineBenchmarkEnvironment.contentionSamples)"),
      "the receipt repeats the rule its flag implemented")
  }

  @Test func theBenchCommandParsesTheQuietGPUOptOut() throws {
    #expect(try EngineBenchCommand.parse(["--model", "m"]).noQuietGPU == false)
    #expect(try EngineBenchCommand.parse(["--model", "m", "--no-quiet-gpu"]).noQuietGPU == true)
  }
}
