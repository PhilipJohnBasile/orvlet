// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation

/// One structured log entry (specs/orvlet-engine.md, "Engine log").
struct EngineLogEntry: Codable, Sendable, Equatable {
  /// ISO 8601, UTC, milliseconds.
  let time: String
  /// `debug`, `info`, `warn` or `error`.
  let level: String
  let event: String
  let fields: [String: EngineLogValue]
}

/// A log field value. Only these scalar kinds exist, so a log entry cannot carry a request body.
enum EngineLogValue: Codable, Sendable, Equatable {
  case string(String)
  case int(Int)
  case double(Double)
  case bool(Bool)

  init(from decoder: any Decoder) throws {
    let container = try decoder.singleValueContainer()
    if let value = try? container.decode(Bool.self) { self = .bool(value) }
    else if let value = try? container.decode(Int.self) { self = .int(value) }
    else if let value = try? container.decode(Double.self) { self = .double(value) }
    else { self = .string(try container.decode(String.self)) }
  }

  func encode(to encoder: any Encoder) throws {
    var container = encoder.singleValueContainer()
    switch self {
    case .string(let value): try container.encode(value)
    case .int(let value): try container.encode(value)
    case .double(let value): try container.encode(value)
    case .bool(let value): try container.encode(value)
    }
  }
}

/// The engine's structured log: JSON lines in `{stateDirectory}/logs/engine.log`, rotated at a size
/// cap, plus the most recent entries in memory for `GET /orvlet/logs` and the Engine page.
///
/// Callers pass typed fields only; request text, responses, tool arguments and headers never reach
/// it. As a last guard every string is truncated and any secret registered with `redact` (the
/// engine's access token) is replaced before an entry is kept or written.
final class EngineLog: @unchecked Sendable {
  static let recentCapacity = 500
  static let defaultMaximumFileBytes = 1 << 20
  static let rotatedFiles = 2
  static let maximumStringLength = 512

  /// Where entries are written; nil keeps the log in memory only.
  let fileURL: URL?
  private let maximumFileBytes: Int
  private let lock = NSLock()
  private var recentEntries: [EngineLogEntry] = []
  private var secrets: [String] = []
  private var handle: FileHandle?
  private var fileBytes = 0
  private let formatter: ISO8601DateFormatter = {
    let formatter = ISO8601DateFormatter()
    formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
    return formatter
  }()

  /// `directory` is `{stateDirectory}/logs`; the log file is `engine.log` in it.
  init(directory: URL?, maximumFileBytes: Int = EngineLog.defaultMaximumFileBytes) {
    self.maximumFileBytes = max(4096, maximumFileBytes)
    guard let directory else { fileURL = nil; return }
    fileURL = directory.appendingPathComponent("engine.log")
  }

  deinit { try? handle?.close() }

  /// Replaces `secret` wherever it would appear in an entry.
  func redact(_ secret: String) {
    guard secret.count >= 8 else { return }
    lock.withLock { secrets.append(secret) }
  }

  func info(_ event: String, _ fields: [String: EngineLogValue] = [:]) { write("info", event, fields) }
  func warn(_ event: String, _ fields: [String: EngineLogValue] = [:]) { write("warn", event, fields) }
  func error(_ event: String, _ fields: [String: EngineLogValue] = [:]) { write("error", event, fields) }

  /// The most recent entries, oldest first.
  func recent(limit: Int = EngineLog.recentCapacity) -> [EngineLogEntry] {
    lock.withLock { Array(recentEntries.suffix(max(0, min(limit, Self.recentCapacity)))) }
  }

  func write(_ level: String, _ event: String, _ fields: [String: EngineLogValue]) {
    lock.withLock {
      let entry = EngineLogEntry(
        time: formatter.string(from: Date()), level: level, event: clean(event),
        fields: fields.reduce(into: [:]) { result, field in
          let key = clean(field.key)
          if case .string(let value) = field.value { result[key] = .string(clean(value)) } else { result[key] = field.value }
        })
      recentEntries.append(entry)
      if recentEntries.count > Self.recentCapacity { recentEntries.removeFirst(recentEntries.count - Self.recentCapacity) }
      append(entry)
    }
  }

  private static let credentialPatterns: [NSRegularExpression] = [
    try! NSRegularExpression(pattern: #"\bBearer\s+[A-Za-z0-9._~+/=-]{8,}"#, options: [.caseInsensitive]),
    try! NSRegularExpression(pattern: #"\bsk-[A-Za-z0-9_-]{8,}"#),
    try! NSRegularExpression(pattern: #"\b(?:api[_-]?key|access[_-]?token|authorization)\s*[:=]\s*["']?[^\s"',;}]{8,}["']?"#, options: [.caseInsensitive]),
  ]

  private func clean(_ value: String) -> String {
    var text = value
    for secret in secrets where text.contains(secret) { text = text.replacingOccurrences(of: secret, with: "[redacted]") }
    for pattern in Self.credentialPatterns {
      text = pattern.stringByReplacingMatches(
        in: text, range: NSRange(text.startIndex..., in: text), withTemplate: "[redacted]")
    }
    // One line per entry: control characters would let a value forge another entry.
    text = String(text.unicodeScalars.map { $0.value < 32 || $0.value == 127 ? " " : Character($0) })
    return text.count > Self.maximumStringLength ? String(text.prefix(Self.maximumStringLength)) + "…" : text
  }

  // MARK: File (called with the lock held)

  private func append(_ entry: EngineLogEntry) {
    let encoder = JSONEncoder()
    encoder.outputFormatting = [.sortedKeys, .withoutEscapingSlashes]
    guard let fileURL, var line = try? encoder.encode(entry) else { return }
    line.append(0x0A)
    if handle == nil { open(fileURL) }
    guard handle != nil else { return }
    if fileBytes + line.count > maximumFileBytes {
      rotate(fileURL)
      open(fileURL)
      guard handle != nil else { return }
    }
    do {
      try handle?.write(contentsOf: line)
      fileBytes += line.count
    } catch {
      try? handle?.close()
      handle = nil
    }
  }

  private func open(_ url: URL) {
    let manager = FileManager.default
    let directory = url.deletingLastPathComponent()
    do {
      try manager.createDirectory(at: directory, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
      if !manager.fileExists(atPath: url.path) {
        guard manager.createFile(atPath: url.path, contents: nil, attributes: [.posixPermissions: 0o600]) else { return }
      }
      let opened = try FileHandle(forWritingTo: url)
      fileBytes = Int(try opened.seekToEnd())
      handle = opened
    } catch {
      handle = nil
    }
  }

  private func rotate(_ url: URL) {
    try? handle?.close()
    handle = nil
    fileBytes = 0
    let manager = FileManager.default
    let path = url.path
    try? manager.removeItem(atPath: path + ".\(Self.rotatedFiles)")
    for index in stride(from: Self.rotatedFiles - 1, through: 1, by: -1) {
      if manager.fileExists(atPath: path + ".\(index)") {
        try? manager.moveItem(atPath: path + ".\(index)", toPath: path + ".\(index + 1)")
      }
    }
    try? manager.moveItem(atPath: path, toPath: path + ".1")
  }
}
