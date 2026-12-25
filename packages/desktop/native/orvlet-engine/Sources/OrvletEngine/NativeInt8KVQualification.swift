// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation

/// The 64K needle admission an 8-bit key/value cache needs on a long-window model (row 2267,
/// specs/orvlet-engine-cache-and-reasoning.md, "Opt-in 8-bit key/value cache with 32-value groups").
///
/// The setting stays off by default (the profile's 16-bit cache). A model whose trained window is
/// longer than 64K is refused at an 8-bit load until one needle run on that checkpoint and group
/// has passed; the run is a real generation at 64K through the ordinary load path, and only its
/// verified answer writes the record. A record names the checkpoint identity, the group width and
/// the tested context, so a requantized pack or a different group is not covered.
enum NativeInt8KVQualification {
  /// The window above which the admission applies, and the smallest tested context the record
  /// must carry.
  static let needleContextTokens = 65_536
  /// Records are tiny; keep the newest few and never grow the file without bound.
  static let maximumRecords = 32
  static let fileName = "kv-int8-qualifications.json"

  struct Record: Codable, Equatable, Sendable {
    var model: String
    var groupSize: Int
    var contextTokens: Int
    var needle: String
    var passedAt: Date
  }

  /// Whether an 8-bit load of this geometry needs a needle record first. Only a model that can
  /// reach the long-context regime is gated; a short-window model keeps the existing setting, and
  /// full precision is never gated.
  static func requiresNeedle(precision: KVCachePrecision, geometry: KVCacheGeometry?) -> Bool {
    guard precision == .int8, let trained = geometry?.trainedContextTokens else { return false }
    return trained > needleContextTokens && (geometry?.fullAttentionLayers ?? 0) > 0
  }

  static func qualifies(_ records: [Record], model: String, groupSize: Int,
    contextTokens: Int = needleContextTokens) -> Bool {
    let needed = min(contextTokens, needleContextTokens)
    return records.contains {
      $0.model == model && $0.groupSize == groupSize && $0.contextTokens >= needed
    }
  }

  /// The machine-local record file under the engine's state directory; nil state writes nothing
  /// and therefore keeps every gated load refused.
  struct Store: Sendable {
    let file: URL?

    init(directory: String?) {
      let trimmed = directory?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
      file = trimmed.isEmpty ? nil : URL(fileURLWithPath: trimmed, isDirectory: true)
        .appendingPathComponent(NativeInt8KVQualification.fileName)
    }

    /// A missing, unreadable or older-format file is no qualification, never a crash.
    func records() -> [Record] {
      guard let file, let data = try? Data(contentsOf: file) else { return [] }
      let decoder = JSONDecoder()
      decoder.dateDecodingStrategy = .iso8601
      return (try? decoder.decode([Record].self, from: data))?.suffix(NativeInt8KVQualification.maximumRecords).map { $0 } ?? []
    }

    func qualifies(model: String, groupSize: Int, contextTokens: Int = NativeInt8KVQualification.needleContextTokens) -> Bool {
      NativeInt8KVQualification.qualifies(records(), model: model, groupSize: groupSize,
        contextTokens: contextTokens)
    }

    /// Appends one verified pass, replacing an earlier record for the same model and group. The
    /// write is atomic so a crash leaves the previous file intact.
    func record(_ value: Record) throws {
      guard let file else {
        throw CoreFailure(code: "unavailable_capability",
          message: "The Engine has no state directory, so the 8-bit key/value needle test cannot be saved.")
      }
      var entries = records().filter { $0.model != value.model || $0.groupSize != value.groupSize }
      entries.append(value)
      if entries.count > NativeInt8KVQualification.maximumRecords {
        entries.removeFirst(entries.count - NativeInt8KVQualification.maximumRecords)
      }
      let encoder = JSONEncoder()
      encoder.outputFormatting = [.prettyPrinted, .sortedKeys]
      encoder.dateEncodingStrategy = .iso8601
      try FileManager.default.createDirectory(at: file.deletingLastPathComponent(),
        withIntermediateDirectories: true)
      try encoder.encode(entries).write(to: file, options: .atomic)
    }
  }
}
