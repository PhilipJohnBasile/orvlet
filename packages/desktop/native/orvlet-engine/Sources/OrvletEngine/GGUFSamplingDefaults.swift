// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation

/// Sampling defaults a GGUF file publishes in its own metadata (`general.sampling.*`), the GGUF counterpart of an
/// MLX checkpoint's `generation_config.json` (specs/orvlet-engine-lfm3-gguf-row2459.md, "Embedded sampling defaults").
/// llama.cpp applies these keys to every request that leaves the field out; the engine once ignored them, so a
/// temperature-0 request to LFM3 (whose file carries `penalty_repeat` 1.1) answered differently from llama.cpp on
/// the same file. They join the model-card step of the existing order: request, then preset, then model card.
/// Only the metadata section is read; nothing is written or sent anywhere.
enum GGUFSamplingDefaults {
  static let prefix = "general.sampling."
  private static let firstReadBytes = 8 << 20, maximumReadBytes = 64 << 20
  private static let maximumEntries: UInt64 = 100_000, maximumArrayCount: UInt64 = 2_000_000

  private struct CacheKey: Hashable, Sendable { let path: String; let size: UInt64; let modified: Date }
  private static let cache = LockedBox<[CacheKey: [String: Double]]>([:])

  /// The file's defaults as model-card defaults, or nil when it publishes none the engine applies.
  static func load(file: URL) async -> EngineCheckpointDefaults? {
    await Task.detached(priority: .utility) { defaults(from: numbers(file: file)) }.value
  }

  /// `general.sampling.*` numbers by short name (`temp`, `top_k`, ...), read once per file version.
  static func numbers(file: URL) -> [String: Double] {
    guard let attributes = try? FileManager.default.attributesOfItem(atPath: file.path),
      let size = (attributes[.size] as? NSNumber)?.uint64Value, let modified = attributes[.modificationDate] as? Date else { return [:] }
    let key = CacheKey(path: file.path, size: size, modified: modified)
    if let known = cache.value[key] { return known }
    var found: [String: Double] = [:]
    for limit in [firstReadBytes, maximumReadBytes] {
      guard let handle = try? FileHandle(forReadingFrom: file) else { return [:] }
      let data = (try? handle.read(upToCount: Int(min(size, UInt64(limit))))) ?? Data()
      try? handle.close()
      if let parsed = numbers(in: data) { found = parsed; break }
      // The metadata did not fit this read (a very large vocabulary): try once with the larger bound.
      if UInt64(limit) >= size { break }
    }
    var next = cache.value
    if next.count >= 64 { next.removeAll() }
    next[key] = found
    cache.value = next
    return found
  }

  /// The numeric `general.sampling.*` values of a GGUF v2/v3 metadata section, or nil when `data` is not GGUF or
  /// ends before its metadata does.
  static func numbers(in data: Data) -> [String: Double]? {
    var reader = Reader(data: data)
    guard let magic = reader.bytes(4), magic == Data("GGUF".utf8), let version = reader.unsigned(4), [2, 3].contains(version),
      reader.unsigned(8) != nil, let entries = reader.unsigned(8), entries <= maximumEntries else { return nil }
    var found: [String: Double] = [:]
    for _ in 0..<entries {
      guard let key = reader.string(limit: 4096), let type = reader.unsigned(4) else { return nil }
      guard let value = reader.value(UInt32(type)) else { return nil }
      if key.hasPrefix(prefix), case .number(let number) = value, number.isFinite { found[String(key.dropFirst(prefix.count))] = number }
    }
    return found
  }

  /// The values the engine applies, range-checked like `generation_config.json` (out-of-range values are dropped).
  static func defaults(from numbers: [String: Double]) -> EngineCheckpointDefaults? {
    func number(_ key: String, in range: ClosedRange<Double>) -> Double? { numbers[key].flatMap { range.contains($0) ? $0 : nil } }
    let loaded = EngineCheckpointDefaults(temperature: number("temp", in: 0...2), topP: number("top_p", in: 0...1),
      topK: number("top_k", in: 1...1_000_000).map { Int($0) }, repetitionPenalty: number("penalty_repeat", in: 0.5...2),
      minP: number("min_p", in: 0...1), presencePenalty: number("penalty_present", in: -2...2))
    return loaded.hasSamplingValue ? loaded : nil
  }

  private enum Value { case number(Double), other }

  private struct Reader {
    let data: Data
    var offset = 0
    init(data: Data) { self.data = data }

    mutating func bytes(_ count: Int) -> Data? {
      guard count >= 0, count <= data.count - offset else { return nil }
      defer { offset += count }
      return data.subdata(in: data.startIndex + offset..<data.startIndex + offset + count)
    }
    mutating func unsigned(_ count: Int) -> UInt64? {
      guard let raw = bytes(count) else { return nil }
      return raw.reversed().reduce(UInt64(0)) { $0 << 8 | UInt64($1) }
    }
    mutating func string(limit: Int) -> String? {
      guard let length = unsigned(8), length <= UInt64(limit), let raw = bytes(Int(length)) else { return nil }
      return String(data: raw, encoding: .utf8)
    }
    mutating func skip(_ count: UInt64) -> Bool {
      guard count <= UInt64(data.count - offset) else { return false }
      offset += Int(count); return true
    }
    /// One metadata value: its number for a scalar numeric type, `.other` for the rest; nil when truncated or invalid.
    mutating func value(_ type: UInt32, element: Bool = false) -> Value? {
      switch type {
      case 0: return unsigned(1).map { .number(Double($0)) }
      case 1: return unsigned(1).map { .number(Double(Int8(truncatingIfNeeded: $0))) }
      case 2: return unsigned(2).map { .number(Double($0)) }
      case 3: return unsigned(2).map { .number(Double(Int16(truncatingIfNeeded: $0))) }
      case 4: return unsigned(4).map { .number(Double($0)) }
      case 5: return unsigned(4).map { .number(Double(Int32(truncatingIfNeeded: $0))) }
      case 6: return unsigned(4).map { .number(Double(Float(bitPattern: UInt32($0)))) }
      case 7: return unsigned(1).map { _ in .other }
      case 8:
        guard let length = unsigned(8), length <= 1 << 26, skip(length) else { return nil }
        return .other
      case 9:
        guard !element, let inner = unsigned(4), let count = unsigned(8), count <= GGUFSamplingDefaults.maximumArrayCount else { return nil }
        let fixed: [UInt64: UInt64] = [0: 1, 1: 1, 2: 2, 3: 2, 4: 4, 5: 4, 6: 4, 7: 1, 10: 8, 11: 8, 12: 8]
        if let width = fixed[inner] { return skip(width * count) ? .other : nil }
        guard inner == 8 else { return nil }
        for _ in 0..<count { guard value(8, element: true) != nil else { return nil } }
        return .other
      case 10: return unsigned(8).map { .number(Double($0)) }
      case 11: return unsigned(8).map { .number(Double(Int64(bitPattern: $0))) }
      case 12: return unsigned(8).map { .number(Double(bitPattern: $0)) }
      default: return nil
      }
    }
  }
}
