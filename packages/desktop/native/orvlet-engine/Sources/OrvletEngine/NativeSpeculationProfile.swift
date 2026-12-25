// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation

/// Opt-in per-phase timing of speculative rounds for local tuning (`ORVLET_SPECULATION_PROFILE=1` in the
/// engine's environment; specs/orvlet-engine-bonsai-speculative-decoding.md, "Tuning"). Wall-clock time
/// between a round's own synchronization points, and the accepted-length histogram. Counts and times
/// only: no prompt, token or text. Printed to the engine's standard error, never sent anywhere.
final class NativeSpeculationProfile: @unchecked Sendable {
  static var isEnabled: Bool { ProcessInfo.processInfo.environment["ORVLET_SPECULATION_PROFILE"] == "1" }
  static func make() -> NativeSpeculationProfile? { isEnabled ? NativeSpeculationProfile() : nil }

  private let lock = NSLock()
  private var seconds: [String: Double] = [:]
  private var accepted: [Int: Int] = [:]
  private var rounds = 0

  static func now() -> Double { Date.timeIntervalSinceReferenceDate }

  /// Adds the time since `start` to `phase` and returns the new mark.
  @discardableResult
  func add(_ phase: String, since start: Double) -> Double {
    let now = Self.now()
    lock.withLock { seconds[phase, default: 0] += now - start }
    return now
  }

  func round(accepted count: Int) {
    lock.withLock {
      rounds += 1
      accepted[count, default: 0] += 1
    }
  }

  var summary: String {
    lock.withLock {
      let phases = seconds.keys.sorted().map { String(format: "%@=%.1fms", $0, seconds[$0]! * 1000) }
      let histogram = accepted.keys.sorted().map { "\($0):\(accepted[$0]!)" }.joined(separator: ",")
      return "rounds=\(rounds) " + phases.joined(separator: " ") + " accepted={\(histogram)}"
    }
  }

  func report(_ label: String) {
    try? FileHandle.standardError.write(contentsOf: Data("[orvlet-engine] \(label) profile: \(summary)\n".utf8))
  }
}
