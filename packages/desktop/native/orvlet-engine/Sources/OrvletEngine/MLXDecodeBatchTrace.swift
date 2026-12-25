// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation

/// Diagnostic timing of the MLX decode batch coordinator (specs/orvlet-engine-mlx-continuous-batching-v153-row-678.md,
/// "Profiling"). Off unless `ORVLET_ENGINE_BATCH_TRACE=1`; it writes only forward kinds, row counts,
/// token counts and durations to the engine's standard error, never prompt or output content.
enum MLXDecodeBatchTrace {
  static let enabled = ProcessInfo.processInfo.environment["ORVLET_ENGINE_BATCH_TRACE"] == "1"
  private static let origin = ContinuousClock.now

  static func now() -> ContinuousClock.Instant { .now }

  static func milliseconds(_ from: ContinuousClock.Instant, _ to: ContinuousClock.Instant) -> Double {
    let value = from.duration(to: to).components
    return Double(value.seconds) * 1000 + Double(value.attoseconds) / 1e15
  }

  /// One coordinator step: `calls` counts actual forwards, including per-row fallback;
  /// `shared` identifies the shared row path. `waited` is the time from arrival (or the
  /// coalescing start) to the forward, `built` the graph construction, `evaluated` the synchronous
  /// evaluation (zero when the forward was submitted asynchronously).
  static func record(kind: String, rows: Int, tokens: Int, calls: Int = 1, shared: Bool = false,
    waited: Double, built: Double, evaluated: Double) {
    guard enabled else { return }
    let at = milliseconds(origin, .now)
    let line = String(format: "[orvlet-engine] batch-trace t=%.1f %@ rows=%d tokens=%d wait=%.2f build=%.2f eval=%.2f calls=%d shared=%d\n",
      at, kind, rows, tokens, waited, built, evaluated, calls, shared ? 1 : 0)
    FileHandle.standardError.write(Data(line.utf8))
  }
}
