// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation

/// Row 2175 (specs/orvlet-engine-runtime-parity.md, "Quiet-GPU benchmark runs and the contention
/// flag"): a performance run waits for a quiet GPU before it loads, samples the machine every 2
/// seconds while it measures, and marks the receipt contended when another app held the GPU while
/// this process was idle. Thermal state, power source, Low Power Mode and swap are provenance
/// with each sample, never gates: they describe the machine the numbers came from.
///
/// The GPU percentage is the engine's existing best-effort IORegistry reading
/// (`EngineResourceUtilizationSampler`), which is whole-device. A sample can only be attributed
/// to another app when this process was not itself submitting GPU work, so every sample carries
/// `engineBusy`; the contention flag counts only idle samples over the threshold. A counter that
/// cannot be read is recorded nil and never proves contention (it also does not hold up the
/// quiet wait, which would otherwise wedge on a machine without the counter).
struct EngineBenchmarkEnvironment: Codable, Sendable, Equatable {
  /// One 2-second sample of the machine around the run.
  struct Sample: Codable, Sendable, Equatable {
    /// Seconds since the monitor started (just before the model load).
    let secondsIntoRun: Double
    /// Device-wide GPU percentage (nil when the counter was unreadable on this machine).
    let gpuPercent: Double?
    /// 0 nominal … 3 critical (`ProcessInfo.thermalState`).
    let thermalState: UInt32
    let lowPowerMode: Bool
    /// "ac", "battery" or "unknown" (the providing power source).
    let powerSource: String
    let swapUsedBytes: UInt64?
    /// True when this process had a request or the model load in flight at the sample.
    let engineBusy: Bool
  }

  static let defaultThresholdPercent = 5.0
  static let defaultQuietSeconds = 15.0
  static let defaultSampleIntervalSeconds = 2.0
  static let defaultMaxWaitSeconds = 300.0
  /// Idle samples over the threshold that mark a run contended (row 2175: three samples).
  static let contentionSamples = 3

  /// Seconds the quiet wait ran before the load; nil when the wait was skipped.
  var quietWaitSeconds: Double? = nil
  /// True when the five-minute wait ended with the GPU still busy: the run began on a busy
  /// machine and says so rather than failing.
  var quietWaitTimedOut: Bool? = nil
  /// One sample every 2 seconds from just before the load until the last measured request.
  var samples: [Sample] = []
  /// True when at least `contentionSamples` idle samples show the GPU over the threshold.
  var contended = false
  /// The rule the flag implements, so the receipt is self-describing.
  var contentionRule = "contended when at least \(EngineBenchmarkEnvironment.contentionSamples) samples taken while this process was idle (no request or model load in flight) show the device-wide GPU over \(EngineBenchmarkEnvironment.defaultThresholdPercent)% — three other-app samples, never the run's own busy moments; an unread GPU counter is recorded nil and never proves contention"
  var thresholdPercent = EngineBenchmarkEnvironment.defaultThresholdPercent
  var quietSeconds = EngineBenchmarkEnvironment.defaultQuietSeconds
  var sampleIntervalSeconds = EngineBenchmarkEnvironment.defaultSampleIntervalSeconds
  var maxWaitSeconds = EngineBenchmarkEnvironment.defaultMaxWaitSeconds
}

/// Samples the machine for a benchmark run (row 2175). The readers and the clock are injected so
/// the wait and the flag are proven deterministically in tests; `live()` wires the engine's own
/// readers: the IORegistry GPU percentage, `EnginePowerConditions.read()` (thermal state, Low
/// Power Mode, providing power source) and `EngineSystemMemory.swapUsed()`.
final class EngineBenchmarkEnvironmentMonitor: @unchecked Sendable {
  private let lock = NSLock()
  private let readGPU: @Sendable () -> Double?
  private let readConditions: @Sendable () -> EnginePowerConditions
  private let readSwap: @Sendable () -> UInt64?
  private let now: @Sendable () -> Double
  private let nap: @Sendable (Double) async throws -> Void
  private let threshold: Double
  private let quietFor: Double
  private let interval: Double
  private let maximumWait: Double

  private var startedAt: Double?
  private var samples: [EngineBenchmarkEnvironment.Sample] = []
  private var busyDepth = 0
  private var quietWait: (seconds: Double, timedOut: Bool)?
  private var task: Task<Void, Never>?

  init(readGPU: @escaping @Sendable () -> Double?, readConditions: @escaping @Sendable () -> EnginePowerConditions,
    readSwap: @escaping @Sendable () -> UInt64?, now: @escaping @Sendable () -> Double,
    nap: @escaping @Sendable (Double) async throws -> Void,
    threshold: Double = EngineBenchmarkEnvironment.defaultThresholdPercent,
    quietFor: Double = EngineBenchmarkEnvironment.defaultQuietSeconds,
    interval: Double = EngineBenchmarkEnvironment.defaultSampleIntervalSeconds,
    maximumWait: Double = EngineBenchmarkEnvironment.defaultMaxWaitSeconds) {
    self.readGPU = readGPU; self.readConditions = readConditions; self.readSwap = readSwap
    self.now = now; self.nap = nap
    self.threshold = threshold; self.quietFor = quietFor; self.interval = interval; self.maximumWait = maximumWait
  }

  /// The live machine: the engine's own readers, a 2-second cadence and the row's thresholds.
  static func live() -> EngineBenchmarkEnvironmentMonitor {
    EngineBenchmarkEnvironmentMonitor(
      readGPU: { EngineResourceUtilizationSampler.shared.sample().gpuPercent },
      readConditions: { EnginePowerConditions.read() },
      readSwap: { EngineSystemMemory.swapUsed() },
      now: { Date().timeIntervalSince1970 },
      nap: { seconds in try await Task.sleep(for: .seconds(seconds)) })
  }

  /// The wait a performance run takes before it loads (row 2175): sample every 2 seconds until
  /// the GPU stayed under the threshold for 15 continuous seconds, or 5 minutes passed. A timed
  /// out wait records itself and lets the run proceed; it never fails the benchmark. An
  /// unreadable GPU counter counts as quiet (it cannot prove contention), and the samples say so.
  /// Each wait iteration is recorded as a sample (this process is idle throughout the wait), so a
  /// run that had to sit out another app's GPU work carries those samples — and the contention
  /// flag over them — in its receipt.
  func waitForQuietGPU() async -> (waitedSeconds: Double, timedOut: Bool) {
    lock.withLock { if startedAt == nil { startedAt = now() } }
    let started = lock.withLock { startedAt } ?? now()
    var quietSince: Double?
    while true {
      let at = now()
      // One GPU read per iteration feeds both the recorded sample and the quiet decision.
      let percent = readGPU()
      appendSample(gpuPercent: percent)
      if at - started >= maximumWait {
        let result = (at - started, true)
        lock.withLock { quietWait = result }
        return result
      }
      if let percent, percent > threshold {
        quietSince = nil
      } else {
        if quietSince == nil { quietSince = at }
        if let quietSince, at - quietSince >= quietFor {
          let result = (at - started, false)
          lock.withLock { quietWait = result }
          return result
        }
      }
      try? await nap(interval)
    }
  }

  /// Starts the 2-second sampling (just before the model load, after any quiet wait — the wait
  /// samples itself as it goes).
  func start() {
    lock.withLock { if startedAt == nil { startedAt = now() } }
    task = Task { [self] in
      while !Task.isCancelled {
        record()
        try? await nap(interval)
      }
    }
  }

  /// Marks this process's GPU work (a model load or a measured request) around each call, so a
  /// sample can be attributed honestly: only an idle sample over the threshold is another app's.
  func beginEngineWork() { lock.withLock { busyDepth += 1 } }
  func endEngineWork() { lock.withLock { busyDepth = max(0, busyDepth - 1) } }

  /// Stops sampling and builds the receipt's environment block, computing `contended` from the
  /// idle samples (row 2175: three samples over the threshold).
  func stop() -> EngineBenchmarkEnvironment {
    task?.cancel(); task = nil
    let taken = lock.withLock { samples }
    let idleOverThreshold = taken.filter { !$0.engineBusy && ($0.gpuPercent ?? 0) > threshold }.count
    var environment = EngineBenchmarkEnvironment()
    let wait = lock.withLock { quietWait }
    environment.quietWaitSeconds = wait?.seconds
    environment.quietWaitTimedOut = wait?.timedOut
    environment.samples = taken
    environment.contended = idleOverThreshold >= EngineBenchmarkEnvironment.contentionSamples
    environment.thresholdPercent = threshold
    environment.quietSeconds = quietFor
    environment.sampleIntervalSeconds = interval
    environment.maxWaitSeconds = maximumWait
    return environment
  }

  /// Records one sample now (the sampling loop and the quiet wait call this every interval; tests
  /// call it directly to take samples deterministically without starting the loop).
  func record() { appendSample(gpuPercent: readGPU()) }

  private func appendSample(gpuPercent: Double?) {
    lock.withLock { if startedAt == nil { startedAt = now() } }
    let base = lock.withLock { startedAt } ?? now()
    let busy = lock.withLock { busyDepth > 0 }
    let conditions = readConditions()
    let sample = EngineBenchmarkEnvironment.Sample(
      secondsIntoRun: now() - base,
      gpuPercent: gpuPercent,
      thermalState: conditions.thermalState,
      lowPowerMode: conditions.lowPowerMode,
      powerSource: conditions.powerSource.rawValue,
      swapUsedBytes: readSwap(),
      engineBusy: busy)
    lock.withLock { samples.append(sample) }
  }
}
