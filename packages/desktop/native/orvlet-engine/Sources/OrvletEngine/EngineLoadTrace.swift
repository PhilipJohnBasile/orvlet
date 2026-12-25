// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation

/// Opt-in load phase timestamps (specs/orvlet-engine-load-progress.md, "Phase trace").
/// `ORVLET_ENGINE_LOAD_TRACE=1` writes one stderr line per phase with the seconds since the
/// first mark of the process and the process's physical footprint in bytes. Local only and off by default; nothing is sent anywhere.
enum EngineLoadTrace {
  static let enabled = ProcessInfo.processInfo.environment["ORVLET_ENGINE_LOAD_TRACE"] == "1"
  private static let origin = DispatchTime.now().uptimeNanoseconds

  static func mark(_ phase: @autoclosure () -> String) {
    guard enabled else { return }
    let seconds = Double(DispatchTime.now().uptimeNanoseconds &- origin) / 1e9
    let footprint = EngineModelHost.processFootprint().map { String($0) } ?? "-"
    try? FileHandle.standardError.write(contentsOf: Data(
      String(format: "orvlet-engine: load-trace %.3f %@ footprint=%@\n", seconds, phase(), footprint).utf8))
  }
}
