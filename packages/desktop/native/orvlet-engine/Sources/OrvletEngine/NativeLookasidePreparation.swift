// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import CryptoKit
import Foundation

struct NativeLookasidePrepared: Sendable {
  let tokenizerRevision: String
  let promptTokens: [Int]
  let approvedTokens: [[Int]]
  let lease: String
}

/// Only hashes and bounded one-use capabilities live here; the workspace owns consent and SQLite.
actor NativeLookasidePreparationAuthority {
  static let shared = NativeLookasidePreparationAuthority()
  private struct Entry: Sendable {
    let target: String
    let request: String
    let prompt: String
    let deadline: Double
    let serial: UInt64
  }
  private var entries: [String: Entry] = [:]
  private var serial: UInt64 = 0
  private let capacity: Int
  private let lifetime: Double
  init(capacity: Int = 128, lifetime: Double = 30) {
    self.capacity = max(1, min(capacity, 128)); self.lifetime = max(0, min(lifetime, 30))
  }

  static func requestBinding(_ object: [String: Any]) throws -> String {
    var body = object
    for key in ["approved_text", "orvlet_lookaside_candidates", "orvlet_lookaside_preparation"] { body.removeValue(forKey: key) }
    let data = try JSONSerialization.data(withJSONObject: body, options: [.sortedKeys, .withoutEscapingSlashes])
    return digest(data)
  }
  static func tokenBinding(_ tokens: [Int]) -> String {
    var data = Data(capacity: tokens.count * 4)
    for token in tokens {
      var value = Int32(truncatingIfNeeded: token).littleEndian
      withUnsafeBytes(of: &value) { data.append(contentsOf: $0) }
    }
    return digest(data)
  }
  static func revision(target: String, template: String?) -> String {
    "lookaside-v1:" + digest(Data((target + "\0" + (template ?? "installed")).utf8))
  }
  private static func digest(_ data: Data) -> String { SHA256.hash(data: data).map { String(format: "%02x", $0) }.joined() }

  func issue(target: String, request: String, promptTokens: [Int], now: Double = ProcessInfo.processInfo.systemUptime) -> String {
    entries = entries.filter { $0.value.deadline > now }
    if entries.count >= capacity, let oldest = entries.min(by: { $0.value.serial < $1.value.serial })?.key { entries.removeValue(forKey: oldest) }
    serial &+= 1
    let lease = UUID().uuidString
    entries[lease] = Entry(target: target, request: request, prompt: Self.tokenBinding(promptTokens), deadline: now + lifetime, serial: serial)
    return lease
  }
  func consume(_ lease: String?, target: String, request: String?, promptTokens: [Int], now: Double = ProcessInfo.processInfo.systemUptime) -> Bool {
    guard let lease, let entry = entries.removeValue(forKey: lease) else { return false }
    return entry.deadline > now && entry.target == target && entry.request == request && entry.prompt == Self.tokenBinding(promptTokens)
  }
  func invalidate(target: String) { entries = entries.filter { $0.value.target != target } }
}
