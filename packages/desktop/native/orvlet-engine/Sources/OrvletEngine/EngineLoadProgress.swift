// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation

/// One event of a chat-model load (specs/orvlet-engine-load-progress.md). Sent to Main as the control
/// event `loadProgress` and, when a streaming request opted in, to that request.
struct EngineLoadProgress: Codable, Sendable, Equatable {
  enum Phase: String, Codable, Sendable { case started, evicting, progress, succeeded, failed, cancelled }
  struct Failure: Codable, Sendable, Equatable {
    let code: String
    let message: String
  }

  let loadId: String
  let model: String
  let phase: Phase
  /// Milliseconds since 1970.
  let at: Double
  var format: String?
  var weightsBytes: UInt64?
  var evictedModel: String?
  var fraction: Double?
  var estimated: Bool?
  var seconds: Double?
  var error: Failure?

  init(loadId: String, model: String, phase: Phase, at: Date = Date()) {
    self.loadId = loadId
    self.model = model
    self.phase = phase
    self.at = (at.timeIntervalSince1970 * 1000).rounded()
  }

  var isTerminal: Bool { phase == .succeeded || phase == .failed || phase == .cancelled }

  /// The `model_load` object of a streamed chat chunk (snake case on the HTTP wire).
  var wire: [String: Any] {
    var value: [String: Any] = ["phase": phase.rawValue, "model": model]
    if let fraction { value["fraction"] = fraction }
    if let estimated { value["estimated"] = estimated }
    if let evictedModel { value["evicted_model"] = evictedModel }
    if let error { value["error"] = ["code": error.code, "message": error.message] }
    return value
  }

  static let cancelledMessage = "The model load was cancelled."
}

/// Passes `progress` values through at most `maximumRate` times a second, and only when the value rose
/// by at least `minimumStep`. Thread-safe: GGUF reports from llama.cpp's loading thread.
final class EngineLoadProgressThrottle: @unchecked Sendable {
  private let lock = NSLock()
  private let minimumInterval: TimeInterval
  private let minimumStep: Double
  private var lastValue: Double = -1
  private var lastTime: Date = .distantPast
  private let clock: @Sendable () -> Date

  init(maximumRate: Double = 4, minimumStep: Double = 0.01, clock: @escaping @Sendable () -> Date = { Date() }) {
    self.minimumInterval = 1 / maximumRate
    self.minimumStep = minimumStep
    self.clock = clock
  }

  /// The value to send now, clamped to 0...1, or nil when it should be skipped.
  func admit(_ raw: Double) -> Double? {
    guard raw.isFinite else { return nil }
    let value = min(max(raw, 0), 1)
    let now = clock()
    return lock.withLock {
      guard value - lastValue >= minimumStep, now.timeIntervalSince(lastTime) >= minimumInterval else { return nil }
      lastValue = value
      lastTime = now
      return value
    }
  }
}

/// Where the runtime loader reports a measured fraction for the load running in this task.
final class EngineLoadFractionSink: @unchecked Sendable {
  let report: @Sendable (Double, Bool) -> Void
  init(_ report: @escaping @Sendable (Double, Bool) -> Void) { self.report = report }

  @TaskLocal static var current: EngineLoadFractionSink?
}

/// A loopback request that opted into load progress observes the load its turn starts.
enum EngineLoadObserver {
  @TaskLocal static var current: (@Sendable (EngineLoadProgress) -> Void)?
}

/// The estimated share of an MLX load: footprint growth over the weight bytes, capped below 1.
enum EngineMLXLoadEstimate {
  static func fraction(baseline: UInt64, current: UInt64, weightsBytes: UInt64) -> Double? {
    guard weightsBytes > 0 else { return nil }
    let grown = current > baseline ? current - baseline : 0
    return min(0.99, Double(grown) / Double(weightsBytes))
  }
}
