// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation

// Rows 3083 and 3084 (specs/reasoning-early-close-loop-guard-rows3083-3085.md): the early-close
// guidance span committed at the thinking budget, and the opt-in fuzzy word-level reasoning-loop
// guard. Both feed the row 1703 processor, which stays the single owner of forced tokens.

// MARK: - Row 3083: canonical early-close guidance

enum ReasoningEarlyCloseGuidanceRow3083 {
  /// The guidance text the template family documents for an early close, or nil when the family
  /// has none (the bare closing sequence is then forced, as before row 3083). Qwen's own
  /// thinking-budget documentation ends the open thought with this sentence.
  static func guidance(modelName: String, modelTypeName: String) -> String? {
    let haystack = (modelName + " " + modelTypeName).lowercased()
    guard haystack.contains("qwen") else { return nil }
    return "\n\nConsidering the limited time by the user, I have to give the solution based on the thinking directly now.\n"
  }

  enum Plan: Equatable {
    /// The budget is enforced as stated.
    case enforced(budget: Int)
    /// The budget was lowered to `budget` so the guidance, the closing marker and one answer token fit.
    case lowered(budget: Int)
    /// There is no room: no budget is enforced and nothing is inserted. The request still runs.
    case unenforced
  }

  /// `capacity` is the remaining output capacity C; `required` is R, the tokenized guidance plus the
  /// closing marker plus one post-close token. A request is never rejected for lacking room.
  static func plan(budget: Int, capacity: Int, required: Int) -> Plan {
    guard capacity > required else { return .unenforced }
    if capacity - budget < required { return .lowered(budget: max(1, capacity - required)) }
    return .enforced(budget: budget)
  }
}

// MARK: - Row 3084: fuzzy word-level reasoning-loop guard

public enum ReasoningLoopMode: String, Sendable {
  case off, stop, conclude
}

/// Every `interval` model-origin thinking tokens the thinking text is split into words (letters,
/// digits and non-ASCII bytes, ASCII case folded) and punctuation marks. The guard fires when at
/// least 25% of the last 2,000 units lie inside a 12-unit passage that occurs at least three times
/// in the last 30,000 units. The thresholds are the upstream values and are not re-tuned.
struct FuzzyReasoningLoopDetectorRow3084 {
  static let interval = 512
  static let window = 2_000
  static let history = 30_000
  static let passage = 12
  static let repeats = 3
  static let coverage = 0.25

  struct Finding: Equatable {
    var coverage: Double
  }

  static func units(_ text: String) -> [String] {
    var result: [String] = []
    var word: [UInt8] = []
    func flush() {
      if !word.isEmpty { result.append(String(decoding: word, as: UTF8.self)); word.removeAll(keepingCapacity: true) }
    }
    for byte in text.utf8 {
      let isWordByte = (byte >= 0x30 && byte <= 0x39) || (byte >= 0x41 && byte <= 0x5A)
        || (byte >= 0x61 && byte <= 0x7A) || byte >= 0x80
      if isWordByte {
        word.append((byte >= 0x41 && byte <= 0x5A) ? byte + 0x20 : byte)
      } else {
        flush()
        if byte != 0x20 && byte != 0x0A && byte != 0x09 && byte != 0x0D { result.append(String(UnicodeScalar(byte))) }
      }
    }
    flush()
    return result
  }

  /// Nil when the text has fewer than a full window of units or the coverage is below the threshold.
  static func check(_ text: String) -> Finding? {
    let all = units(text)
    let stream = all.count > history ? Array(all.suffix(history)) : all
    guard stream.count >= window, stream.count >= passage else { return nil }
    var hashes = [UInt64](repeating: 0, count: stream.count - passage + 1)
    var counts: [UInt64: Int] = [:]
    for start in hashes.indices {
      var h: UInt64 = 0xcbf29ce484222325
      for unit in stream[start..<(start + passage)] {
        for byte in unit.utf8 { h = (h ^ UInt64(byte)) &* 0x100000001b3 }
        h = (h ^ 0xFF) &* 0x100000001b3
      }
      hashes[start] = h
      counts[h, default: 0] += 1
    }
    let windowStart = stream.count - window
    var covered = [Bool](repeating: false, count: window)
    for start in hashes.indices where counts[hashes[start]]! >= repeats {
      for position in start..<(start + passage) where position >= windowStart { covered[position - windowStart] = true }
    }
    let fraction = Double(covered.filter { $0 }.count) / Double(window)
    return fraction >= coverage ? Finding(coverage: fraction) : nil
  }
}
