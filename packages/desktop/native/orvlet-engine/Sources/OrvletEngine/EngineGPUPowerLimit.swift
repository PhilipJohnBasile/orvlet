// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import IOKit

/// Row 2452: a per-model Mac GPU power cap while that model's requests run.
///
/// The cap is the AGX accelerator's `AbsoluteTarget` power target (milliwatts), set through
/// `IORegistryEntrySetCFProperties` and removed with `-1000`, as the m5gpu tool established. It is
/// written only between a model request's admission and its release, needs no root or helper, and is
/// never applied while a benchmark runs. `FilteredGPUPower` is sampled during decode for the
/// energy-per-token reading.
struct EngineGPUPowerSample: Codable, Sendable, Equatable {
  /// The mean of the samples, in milliwatts.
  var averageMilliwatts: Int
  var sampleCount: Int
}

/// The task-local marker a benchmark sets so no request inside it applies the cap.
enum EngineGPUPowerBenchmark {
  @TaskLocal static var active = false
}

final class EngineGPUPowerLimit: @unchecked Sendable {
  static let shared = EngineGPUPowerLimit()

  /// Row 2452's range: 2–1000 W.
  static let wattsRange = 2...1_000
  /// How long after the last capped request the target is removed.
  static let releaseGraceSeconds: TimeInterval = 15
  /// The value that removes the cap (m5gpu).
  static let releasedMilliwatts = -1_000
  /// The key that tells the accelerator this is an absolute power target, and the target itself.
  static let targetKey = "AbsoluteTarget"
  static let enableKey = "SetMaxGPUAbsolutePower"
  static let powerKey = "FilteredGPUPower"

  private let queue = DispatchQueue(label: "com.orvlet.engine.gpu-power", qos: .utility)
  private var active: [UUID: Int] = [:]
  private var pendingRelease: DispatchWorkItem?
  private var benchmarkDepth = 0
  private var service: io_registry_entry_t = IO_OBJECT_NULL
  private var lastWrittenMilliwatts: Int?

  /// A problem with a selected cap, or nil.
  static func problem(_ watts: Int?) -> String? {
    guard let watts else { return nil }
    return wattsRange.contains(watts) ? nil : "powerLimitWatts must be from \(wattsRange.lowerBound) to \(wattsRange.upperBound)."
  }

  /// The target the lowest active cap asks for, in milliwatts; nil when no capped request runs.
  static func desiredMilliwatts(_ activeWatts: some Sequence<Int>) -> Int? {
    activeWatts.min().map { $0 * 1_000 }
  }

  /// The target now, if a cap is applied, in milliwatts; nil means no cap.
  var currentLimitMilliwatts: Int? {
    queue.sync { Self.desiredMilliwatts(active.values) }
  }

  /// Applies the model's cap for this request. Returns the token to pass to `end`, or nil when the
  /// model has no cap (or a benchmark is measuring).
  func begin(model: String, watts: Int?) -> UUID? {
    guard let watts, Self.problem(watts) == nil else { return nil }
    if EngineGPUPowerBenchmark.active { return nil }
    let token = UUID()
    let applied = queue.sync { () -> Bool in
      guard benchmarkDepth == 0 else { return false }
      pendingRelease?.cancel()
      pendingRelease = nil
      active[token] = watts
      write(Self.desiredMilliwatts(active.values))
      return true
    }
    return applied ? token : nil
  }

  /// Ends this request's cap. The last one is released after the grace period, unless another capped
  /// model starts first.
  func end(_ token: UUID?) {
    guard let token else { return }
    queue.sync {
      active[token] = nil
      if let target = Self.desiredMilliwatts(active.values) {
        pendingRelease?.cancel()
        pendingRelease = nil
        write(target)
      } else {
        scheduleRelease()
      }
    }
  }

  /// Removes the cap now (benchmark start, engine shutdown, or a test).
  func releaseNow() {
    queue.sync {
      pendingRelease?.cancel()
      pendingRelease = nil
      active.removeAll()
      write(Self.releasedMilliwatts)
    }
  }

  /// Benchmarks are exempt: the cap is removed when one starts and no request inside it applies one.
  func beginBenchmark() {
    queue.sync {
      benchmarkDepth += 1
      pendingRelease?.cancel()
      pendingRelease = nil
      write(Self.releasedMilliwatts)
    }
  }

  func endBenchmark() {
    queue.sync { benchmarkDepth = max(0, benchmarkDepth - 1) }
  }

  /// `FilteredGPUPower` in milliwatts; nil when this Mac exposes no AGX accelerator or the key.
  func readMilliwatts() -> Int? {
    guard let service = accelerator() else { return nil }
    guard let value = IORegistryEntryCreateCFProperty(service, Self.powerKey as CFString, kCFAllocatorDefault, 0)?
      .takeRetainedValue() as? NSNumber else { return nil }
    // A negative or absurd reading is not a power measurement.
    let milliwatts = value.intValue
    return milliwatts >= 0 && milliwatts <= 2_000_000 ? milliwatts : nil
  }

  /// The cap currently in the registry, in milliwatts; nil when no AGX accelerator is present.
  func readLimitMilliwatts() -> Int? {
    guard let service = accelerator() else { return nil }
    guard let value = IORegistryEntryCreateCFProperty(service, "MaxGPUAbsolutePower" as CFString, kCFAllocatorDefault, 0)?
      .takeRetainedValue() as? NSNumber else { return nil }
    return value.intValue
  }

  private func scheduleRelease() {
    pendingRelease?.cancel()
    let work = DispatchWorkItem { [weak self] in
      guard let self else { return }
      self.queue.async {
        guard self.active.isEmpty, self.benchmarkDepth == 0 else { return }
        self.pendingRelease = nil
        self.write(Self.releasedMilliwatts)
      }
    }
    pendingRelease = work
    queue.asyncAfter(deadline: .now() + Self.releaseGraceSeconds, execute: work)
  }

  private func accelerator() -> io_registry_entry_t? {
    if service == IO_OBJECT_NULL {
      service = IOServiceGetMatchingService(kIOMainPortDefault, IOServiceMatching("AGXAccelerator"))
    }
    return service == IO_OBJECT_NULL ? nil : service
  }

  /// Writes the target; a refused write leaves the previous target and is retried by the next change.
  /// Strictly compiled only in DEBUG developer builds so shipped release binaries never touch
  /// undocumented IORegistry power properties (`specs/hybrid-ane-gpu-acceleration.md`).
  private func write(_ milliwatts: Int?) {
    #if DEBUG
    guard let milliwatts, milliwatts != lastWrittenMilliwatts, let service = accelerator() else { return }
    let properties: [String: Any] = [
      Self.enableKey: true,
      Self.targetKey: milliwatts,
    ]
    let result = IORegistryEntrySetCFProperties(service, properties as CFDictionary)
    if result == KERN_SUCCESS {
      lastWrittenMilliwatts = milliwatts
      try? FileHandle.standardError.write(contentsOf: Data(
        "[orvlet-engine] gpu power target \(milliwatts) mW\n".utf8))
    } else {
      // A Mac whose driver refuses the property keeps serving without a cap.
      try? FileHandle.standardError.write(contentsOf: Data(
        "[orvlet-engine] gpu power cap refused: \(result)\n".utf8))
    }
    #else
    _ = milliwatts
    #endif
  }
}

/// Samples `FilteredGPUPower` at a few hertz between the first decoded token and the end of a request.
/// One per request; `start` is idempotent.
final class EngineGPUPowerSampler: @unchecked Sendable {
  private let lock = NSLock()
  private let queue = DispatchQueue(label: "com.orvlet.engine.gpu-power-sampler", qos: .utility)
  private var timer: DispatchSourceTimer?
  private var totalMilliwatts = 0
  private var samples = 0
  private var started = false
  private let read: @Sendable () -> Int?
  private let interval: TimeInterval

  init(read: @escaping @Sendable () -> Int? = { EngineGPUPowerLimit.shared.readMilliwatts() },
    interval: TimeInterval = 0.25) {
    self.read = read
    self.interval = max(0.05, interval)
  }

  func start() {
    lock.withLock {
      guard !started else { return }
      started = true
    }
    let timer = DispatchSource.makeTimerSource(queue: queue)
    timer.schedule(deadline: .now(), repeating: interval, leeway: .milliseconds(30))
    timer.setEventHandler { [weak self] in self?.sample() }
    timer.activate()
    lock.withLock { self.timer = timer }
  }

  /// Stops sampling and returns the mean, or nil when no reading was available.
  func stop() -> EngineGPUPowerSample? {
    let timer = lock.withLock { () -> DispatchSourceTimer? in
      defer { self.timer = nil }
      return self.timer
    }
    timer?.cancel()
    return lock.withLock { () -> EngineGPUPowerSample? in
      guard samples > 0 else { return nil }
      return EngineGPUPowerSample(averageMilliwatts: totalMilliwatts / samples, sampleCount: samples)
    }
  }

  private func sample() {
    guard let milliwatts = read() else { return }
    lock.withLock {
      totalMilliwatts += milliwatts
      samples += 1
    }
  }
}
