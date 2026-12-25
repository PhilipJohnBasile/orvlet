// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation

/// Opt-in per-request metrics (row 2268, specs/orvlet-engine-server-hardening.md): with a file chosen in
/// Settings the engine appends one JSON line per finished request (tokens in and out, time to first token,
/// decode rate, no text). With no file chosen nothing is written.
enum EngineMetricsFile {
  private static let lock = NSLock()
  private static func timestamp(_ date: Date) -> String {
    date.formatted(Date.ISO8601FormatStyle(includingFractionalSeconds: true))
  }

  /// The JSON line for `record`: metadata only.
  static func line(for record: LocalAPIRequestRecord) -> String? {
    var object: [String: Any] = [
      "time": timestamp(record.timestamp), "method": record.method, "route": record.route,
      "status": record.status ?? 0, "outcome": record.outcome.rawValue, "duration_ms": (record.durationMilliseconds * 10).rounded() / 10,
    ]
    if let model = record.model { object["model"] = model }
    if let tokens = record.promptTokens { object["prompt_tokens"] = tokens }
    if let tokens = record.outputTokens { object["output_tokens"] = tokens }
    if let first = record.firstTextMilliseconds { object["time_to_first_token_ms"] = (first * 10).rounded() / 10 }
    if let cached = record.cachedPromptTokens { object["cached_prompt_tokens"] = cached }
    if let output = record.outputTokens, let prompt = record.promptTokens,
      let timings = record.timings, timings.promptDoneMilliseconds != nil,
      let phases = timings.llamaTimings(promptTokens: prompt, cachedTokens: record.cachedPromptTokens ?? 0, outputTokens: output),
      let rate = phases["predicted_per_second"] as? Double, rate.isFinite, rate > 0 {
      object["decode_tokens_per_second"] = (rate * 10).rounded() / 10
      object["decode_rate_basis"] = "server_phase_timing"
    }
    if let code = record.errorCode { object["error_code"] = code }
    guard let data = try? JSONSerialization.data(withJSONObject: object, options: [.sortedKeys]) else { return nil }
    return String(decoding: data, as: UTF8.self)
  }

  /// Appends the record's line to `path` (an absolute path; parent folders are created, the file is owner-only).
  /// A path that cannot be written is ignored: metrics never fail a request.
  static func append(_ record: LocalAPIRequestRecord, to path: String?) {
    guard let path = path?.trimmingCharacters(in: .whitespacesAndNewlines), path.hasPrefix("/"),
      let line = line(for: record), let data = (line + "\n").data(using: .utf8) else { return }
    lock.withLock {
      let url = URL(fileURLWithPath: path)
      try? FileManager.default.createDirectory(at: url.deletingLastPathComponent(), withIntermediateDirectories: true)
      if !FileManager.default.fileExists(atPath: path) {
        FileManager.default.createFile(atPath: path, contents: nil, attributes: [.posixPermissions: 0o600])
      }
      guard let handle = try? FileHandle(forWritingTo: url) else { return }
      defer { try? handle.close() }
      _ = try? handle.seekToEnd()
      try? handle.write(contentsOf: data)
    }
  }
}
