// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX

/// How a resident model is kept warm between turns (specs/orvlet-engine-runtime-parity.md, row 2151).
///
/// The heartbeat is off unless the process opts in with `ORVLET_ENGINE_RESIDENCY_HEARTBEAT=1`, so an
/// engine that is only compared, profiled or battery-limited behaves exactly as before.
struct EngineResidencyHeartbeatConfiguration: Equatable, Sendable {
  /// Seconds between beats. Clamped to `intervalRange`.
  var interval: TimeInterval = 2

  static let intervalRange: ClosedRange<TimeInterval> = 0.5 ... 60

  init(interval: TimeInterval = 2) {
    self.interval = Swift.min(Swift.max(interval, Self.intervalRange.lowerBound), Self.intervalRange.upperBound)
  }

  /// The environment opt-in. Nil means "no heartbeat".
  init?(environment: [String: String] = ProcessInfo.processInfo.environment) {
    guard environment["ORVLET_ENGINE_RESIDENCY_HEARTBEAT"] == "1" else { return nil }
    let seconds = environment["ORVLET_ENGINE_RESIDENCY_HEARTBEAT_SECONDS"].flatMap(Double.init) ?? 2
    guard seconds.isFinite else { return nil }
    self.init(interval: seconds)
  }
}

/// One heartbeat observation. Times are wall clock; byte counts are what the engine saw at that beat.
struct EngineResidencyBeat: Sendable, Equatable {
  var index = 0
  var at = Date()
  /// How long the keep-warm GPU command took to complete (the event wait).
  var gpuMilliseconds = 0.0
  /// `MLX.GPU.activeMemory` and `cacheMemory` at the beat.
  var activeBytes = 0
  var cachedBytes = 0
  /// System-wide wired and free bytes (`EngineGovernor.systemPageBytes`).
  var systemWiredBytes: UInt64?
  var systemFreeBytes: UInt64?
  /// Wired bytes lost since the previous beat, when the loss exceeds the reporting threshold. A
  /// positive value is the re-residency signal the row measures; the heartbeat reports, never reacts.
  var wiredDropBytes: Int64 = 0

  static let wiredDropThreshold: Int64 = 256 << 20
}

struct EngineResidencyHeartbeatStatistics: Sendable, Equatable {
  var beats = 0
  var pauses = 0
  var totalGpuMilliseconds = 0.0
  var maximumGpuMilliseconds = 0.0
  var wiredDropBytes: Int64 = 0
  var lastBeat: EngineResidencyBeat?
  var stopped = false

  var meanGpuMilliseconds: Double { beats > 0 ? totalGpuMilliseconds / Double(beats) : 0 }
}

/// Issues one tiny GPU command every `interval` seconds while the loaded model is idle, then records
/// what the beat cost and how the system's wired memory moved
/// (specs/orvlet-engine-runtime-parity.md, "Row 2151: residency heartbeat and GPU keep-warm").
///
/// The beat is a graph of two one-element arrays, evaluated on the model's device: it keeps the
/// command queue, the compiled kernel library and the GPU's power state live without touching the
/// model, its cache or any request. `MLX.eval` blocks until the command buffer completes, which is
/// the event wait; no busy polling is involved. Pause while a turn runs, resume when it ends.
final class EngineResidencyHeartbeat: @unchecked Sendable {
  /// The GPU part of a beat, plus the allocator readings taken right after it.
  struct Sample: Sendable {
    var gpuMilliseconds: Double
    var activeBytes: Int
    var cachedBytes: Int
  }

  let configuration: EngineResidencyHeartbeatConfiguration
  private let sample: @Sendable () -> Sample
  private let pages: @Sendable () -> (reclaimable: UInt64, free: UInt64, wired: UInt64)?
  private let lock = NSLock()
  private var state = EngineResidencyHeartbeatStatistics()
  private var paused = false
  private var task: Task<Void, Never>?

  init(configuration: EngineResidencyHeartbeatConfiguration,
    sample: @escaping @Sendable () -> Sample = EngineResidencyHeartbeat.gpuSample,
    pages: @escaping @Sendable () -> (reclaimable: UInt64, free: UInt64, wired: UInt64)?
      = { EngineGovernor.systemPageBytes() }) {
    self.configuration = configuration
    self.sample = sample
    self.pages = pages
  }

  /// The production beat: a two-node graph on the default GPU device, evaluated (and therefore
  /// waited for), then MLX's own allocator counters.
  static let gpuSample: @Sendable () -> Sample = {
    let started = Date.timeIntervalSinceReferenceDate
    let probe = MLXArray([Float(1)])
    eval(probe + 1)
    let milliseconds = (Date.timeIntervalSinceReferenceDate - started) * 1000
    return Sample(gpuMilliseconds: milliseconds, activeBytes: GPU.activeMemory, cachedBytes: GPU.cacheMemory)
  }

  var statistics: EngineResidencyHeartbeatStatistics { lock.withLock { state } }

  var isPaused: Bool { lock.withLock { paused } }

  /// Starts the loop. A second call is a no-op while it is running.
  func start() {
    lock.withLock {
      guard task == nil else { return }
      state.stopped = false
    }
    let interval = configuration.interval
    task = Task { [weak self] in
      while !Task.isCancelled {
        try? await Task.sleep(nanoseconds: UInt64(interval * 1_000_000_000))
        guard !Task.isCancelled, let self else { return }
        self.beatIfIdle()
      }
    }
  }

  /// Pauses the loop for a turn. Beats already in flight finish; no new beat starts while paused.
  func noteBusy() {
    lock.withLock {
      guard !paused else { return }
      paused = true
      state.pauses += 1
    }
  }

  /// Resumes after the last turn ends.
  func noteIdle() {
    lock.withLock { paused = false }
  }

  /// Stops and waits for the loop. Safe to call more than once.
  func stop() {
    let running: Task<Void, Never>? = lock.withLock {
      let current = task
      task = nil
      state.stopped = true
      return current
    }
    running.map { $0.cancel() }
  }

  /// One beat now, unless paused. Exposed so a test or a diagnostic can take a beat deterministically.
  @discardableResult
  func beatIfIdle() -> EngineResidencyBeat? {
    if isPaused { return nil }
    let measured = sample()
    let pageBytes = pages()
    return lock.withLock {
      guard !paused else { return nil }
      var beat = EngineResidencyBeat(index: state.beats + 1, at: Date(), gpuMilliseconds: measured.gpuMilliseconds,
        activeBytes: measured.activeBytes, cachedBytes: measured.cachedBytes,
        systemWiredBytes: pageBytes?.wired, systemFreeBytes: pageBytes?.free)
      if let previous = state.lastBeat?.systemWiredBytes, let wired = pageBytes?.wired, previous > wired {
        let drop = Int64(previous - wired)
        if drop > EngineResidencyBeat.wiredDropThreshold {
          beat.wiredDropBytes = drop
          state.wiredDropBytes += drop
        }
      }
      state.beats += 1
      state.totalGpuMilliseconds += measured.gpuMilliseconds
      state.maximumGpuMilliseconds = Swift.max(state.maximumGpuMilliseconds, measured.gpuMilliseconds)
      state.lastBeat = beat
      return beat
    }
  }
}
