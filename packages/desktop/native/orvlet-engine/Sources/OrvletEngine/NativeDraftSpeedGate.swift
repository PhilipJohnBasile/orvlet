// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation

/// Row 1723 measured per-request drafting gate
/// (specs/orvlet-engine-mtp-speculation.md, "Measured per-request speed gate").
///
/// Drafting stays on only where it wins: completed drafted and plain generations on the same
/// loaded model record end-to-end samples here, and admission compares their aggregate output
/// rates. Counters are per engine process, per model identity and per drafting source; they are
/// never persisted and never cross models. The decision itself is pure so it can be tested
/// without a model.
enum NativeDraftSpeedGate {
  /// Samples under this many output tokens are timing noise and never recorded.
  static let minimumSampleTokens = 16
  /// Drafted and plain samples required before measured evidence may refuse drafting.
  static let minimumSamplesPerArm = 2
  /// A refused source is measured again on every Nth refused request.
  static let reprobeEvery = 8

  struct Counters: Equatable, Sendable {
    var draftedSamples = 0
    var draftedOutputTokens = 0
    var draftedMilliseconds = 0.0
    var proposedDraftTokens = 0
    var acceptedDraftTokens = 0
    var plainSamples = 0
    var plainOutputTokens = 0
    var plainMilliseconds = 0.0
    var refusedRequests = 0

    var draftedTokensPerSecond: Double? {
      draftedMilliseconds > 0 ? Double(draftedOutputTokens) / (draftedMilliseconds / 1_000) : nil
    }
    var plainTokensPerSecond: Double? {
      plainMilliseconds > 0 ? Double(plainOutputTokens) / (plainMilliseconds / 1_000) : nil
    }
    var acceptance: Double? {
      proposedDraftTokens > 0 ? Double(acceptedDraftTokens) / Double(proposedDraftTokens) : nil
    }
    var hasMeasuredEvidence: Bool {
      draftedSamples >= minimumSamplesPerArm && plainSamples >= minimumSamplesPerArm
    }
  }

  /// Pure admission decision. First measures `minimumSamplesPerArm` drafted requests and then
  /// `minimumSamplesPerArm` plain baseline requests; `refusedRequests` counts post-calibration
  /// refusals only.
  static func allowsDrafting(_ counters: Counters) -> Bool {
    if counters.draftedSamples < minimumSamplesPerArm { return true }
    if counters.plainSamples < minimumSamplesPerArm { return false }
    guard let drafted = counters.draftedTokensPerSecond,
      let plain = counters.plainTokensPerSecond else { return true }
    if drafted > plain { return true }
    return (counters.refusedRequests + 1) % reprobeEvery == 0
  }

  static func isEnabled(environment: [String: String] = ProcessInfo.processInfo.environment) -> Bool {
    environment["ORVLET_DRAFT_SPEED_GATE"] != "0"
  }
}

/// The gate's mutable store: one lock, counters keyed by model identity and drafting source.
final class NativeDraftSpeedGateRegistry: @unchecked Sendable {
  static let shared = NativeDraftSpeedGateRegistry()

  private let lock = NSLock()
  private var table: [String: NativeDraftSpeedGate.Counters] = [:]

  private func key(modelIdentity: String, source: String) -> String { "\(modelIdentity)\u{0}\(source)" }

  func allowsDrafting(modelIdentity: String, source: String,
    environment: [String: String] = ProcessInfo.processInfo.environment) -> Bool {
    guard NativeDraftSpeedGate.isEnabled(environment: environment) else { return true }
    return lock.withLock {
      let k = key(modelIdentity: modelIdentity, source: source)
      let counters = table[k] ?? NativeDraftSpeedGate.Counters()
      let allowed = NativeDraftSpeedGate.allowsDrafting(counters)
      if !allowed, counters.hasMeasuredEvidence {
        var next = counters
        next.refusedRequests += 1
        table[k] = next
      }
      return allowed
    }
  }

  func recordDrafted(modelIdentity: String, source: String, outputTokens: Int, milliseconds: Double,
    proposed: Int, accepted: Int) {
    guard outputTokens >= NativeDraftSpeedGate.minimumSampleTokens, milliseconds > 0,
      proposed >= 0, accepted >= 0, accepted <= proposed else { return }
    lock.withLock {
      let k = key(modelIdentity: modelIdentity, source: source)
      var counters = table[k] ?? NativeDraftSpeedGate.Counters()
      counters.draftedSamples += 1
      counters.draftedOutputTokens += outputTokens
      counters.draftedMilliseconds += milliseconds
      counters.proposedDraftTokens += proposed
      counters.acceptedDraftTokens += accepted
      counters.refusedRequests = 0
      table[k] = counters
    }
  }

  func recordPlain(modelIdentity: String, source: String, outputTokens: Int, milliseconds: Double) {
    guard outputTokens >= NativeDraftSpeedGate.minimumSampleTokens, milliseconds > 0 else { return }
    lock.withLock {
      let k = key(modelIdentity: modelIdentity, source: source)
      var counters = table[k] ?? NativeDraftSpeedGate.Counters()
      counters.plainSamples += 1
      counters.plainOutputTokens += outputTokens
      counters.plainMilliseconds += milliseconds
      table[k] = counters
    }
  }

  func counters(modelIdentity: String, source: String) -> NativeDraftSpeedGate.Counters {
    lock.withLock { table[key(modelIdentity: modelIdentity, source: source)] ?? NativeDraftSpeedGate.Counters() }
  }

  /// One log line per source, in the engine's existing request-log shape.
  func summary(modelIdentity: String, source: String) -> String {
    let c = counters(modelIdentity: modelIdentity, source: source)
    let drafted = c.draftedTokensPerSecond.map { String(format: "%.1f", $0) } ?? "-"
    let plain = c.plainTokensPerSecond.map { String(format: "%.1f", $0) } ?? "-"
    let acceptance = c.acceptance.map { String(format: "%.2f", $0) } ?? "-"
    return "draft-speed-gate \(source): drafted \(c.draftedSamples) samples \(drafted) tok/s,"
      + " plain \(c.plainSamples) samples \(plain) tok/s,"
      + " accepted \(c.acceptedDraftTokens) of \(c.proposedDraftTokens) (\(acceptance)),"
      + " refused \(c.refusedRequests)"
  }
}
