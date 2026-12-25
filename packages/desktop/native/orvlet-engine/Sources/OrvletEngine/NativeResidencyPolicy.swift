// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation

/// Whether a fully admitted MLX pack keeps its weights wired while it stays loaded
/// (specs/naive-n05-flash-architecture.md, "Residency under memory pressure").
///
/// Wired weights avoid page faults, but when other apps need memory the IOGPU
/// wired-memory collector repeatedly trims and re-wires them, stalling the GPU for
/// about a second each time. Free memory does not predict this: with a ~100 GB pack
/// wired, macOS keeps only 1-2 GB free even on a quiet machine. The policy therefore
/// reacts to the harm itself: the collector trimming the model (a drop of system
/// wired memory while the model is wired), or a macOS pressure warning. It then
/// drops to unwired weights (clean file-backed pages the page cache keeps hot or
/// evicts like any file) and tries wiring again only after a back-off that doubles
/// whenever the retry is trimmed again soon after.
struct NativeResidencyPolicy: Equatable, Sendable {
  enum Mode: String, Equatable, Sendable { case wired, unwired }

  /// Collector trims within `trimWindow` that make the policy unwire.
  var trimsToUnwire = 2
  var trimWindow: TimeInterval = 60
  /// First wait before wiring again; doubled when a retry fails, up to `maximumBackoff`.
  var initialBackoff: TimeInterval = 300
  var maximumBackoff: TimeInterval = 3600
  /// A retry counts as failed when the policy unwires again within this time.
  var retryFailureWindow: TimeInterval = 600

  private(set) var mode: Mode
  private(set) var backoff: TimeInterval
  private var trims: [Date] = []
  private var unwiredAt: Date?
  private var wiredAt: Date?

  init(mode: Mode) {
    self.mode = mode
    backoff = initialBackoff
  }

  /// One observation: `pressure` is macOS's level (0 normal, 1 warning, 2 critical);
  /// `collectorTrim` is true when system wired memory dropped while the model was wired.
  /// Returns the new mode when it changes.
  mutating func observe(pressure: UInt32, collectorTrim: Bool, now: Date) -> Mode? {
    switch mode {
    case .wired:
      if collectorTrim { trims.append(now) }
      trims.removeAll { now.timeIntervalSince($0) > trimWindow }
      guard pressure >= 1 || trims.count >= trimsToUnwire else { return nil }
      if let wiredAt, now.timeIntervalSince(wiredAt) < retryFailureWindow {
        backoff = min(maximumBackoff, backoff * 2)
      } else {
        backoff = initialBackoff
      }
      mode = .unwired
      unwiredAt = now
      trims.removeAll()
      return .unwired
    case .unwired:
      guard pressure == 0, let unwiredAt, now.timeIntervalSince(unwiredAt) >= backoff else { return nil }
      mode = .wired
      wiredAt = now
      return .wired
    }
  }
}
