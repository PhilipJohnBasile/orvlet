// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLXLMCommon

/// Row 2357 (specs/orvlet-engine-hybrid-moe-lookaside.md §3.1): the iterator accepts one external
/// candidate source, so an ordered list of providers (`promptLookup`, then `lookaside`) is composed
/// into one. The first active provider with candidates supplies the round; the head drafts the rounds
/// nobody supplies. Per-source proposed/accepted counts increment only for the provider that supplied
/// the round's candidates, so they are source counters, not request totals (row 1723).
final class NativeOrderedCandidateSources: @unchecked Sendable {
  struct Counts: Equatable { var proposed = 0, accepted = 0, suppliedRounds = 0 }

  private let lock = NSLock()
  private let sources: [any NativeSpeculativeCandidateSource]
  private var verificationRounds = 0
  private var supplier: Int?
  private var counts: [String: Counts] = [:]

  init(_ sources: [any NativeSpeculativeCandidateSource]) {
    self.sources = sources
    for source in sources { counts[source.identifier] = Counts() }
  }

  func propose(limit: Int) -> [Int] {
    lock.withLock {
      supplier = nil
      for (index, source) in sources.enumerated() where source.isActive {
        let candidates = source.propose(limit: limit)
        if !candidates.isEmpty {
          supplier = index
          return candidates
        }
      }
      return []
    }
  }

  func record(proposed: Int, accepted: Int, emitted: [Int]) {
    lock.withLock {
      verificationRounds += 1
      let owner = proposed > 0 ? supplier : nil
      for (index, source) in sources.enumerated() {
        if index == owner {
          source.record(proposed: proposed, accepted: accepted, emitted: emitted)
          counts[source.identifier, default: Counts()].proposed += proposed
          counts[source.identifier, default: Counts()].accepted += accepted
          counts[source.identifier, default: Counts()].suppliedRounds += 1
        } else {
          // Non-suppliers still see the emitted text so their histories stay current.
          source.record(proposed: 0, accepted: 0, emitted: emitted)
        }
      }
      supplier = nil
    }
  }

  var isActive: Bool { lock.withLock { sources.contains { $0.isActive } } }

  func counts(for identifier: String) -> Counts { lock.withLock { counts[identifier] ?? Counts() } }

  var summary: String {
    lock.withLock {
      "verificationRounds \(verificationRounds); " + sources.map {
        "\($0.identifier) proposed \(counts[$0.identifier]?.proposed ?? 0), accepted \(counts[$0.identifier]?.accepted ?? 0), suppliedRounds \(counts[$0.identifier]?.suppliedRounds ?? 0), isActive \($0.isActive)"
      }.joined(separator: "; ")
    }
  }

  func iteratorSource() -> MTPDraftCandidateSource {
    MTPDraftCandidateSource(
      propose: { [self] limit in propose(limit: limit) },
      record: { [self] proposed, accepted, emitted in record(proposed: proposed, accepted: accepted, emitted: emitted) },
      isActive: { [self] in isActive })
  }
}

/// Opt-in per-workspace token n-gram lookaside provider. The store is handed token-id sequences by
/// the caller (never read from disk or network here); it proposes the tokens that followed the
/// longest matching suffix and turns itself off when its measured acceptance is below the floor.
final class NativeLookasideCandidateSource: NativeSpeculativeCandidateSource, @unchecked Sendable {
  /// Row 2357 wire bounds: a request carries at most this many candidate blocks and tokens.
  static let maximumWireBlocks = 32
  static let maximumWireTokens = 512
  static let minimumSamples = 8
  let identifier = "lookaside"
  private let lock = NSLock()
  private let order: Int
  private let acceptanceFloor: Double
  private var table: [[Int]: [Int]] = [:]
  private var history: [Int]
  private var disabled = false
  private var proposed = 0
  private var accepted = 0

  init(snippets: [[Int]], promptTokens: [Int], order: Int = 3, acceptanceFloor: Double = 0.5) {
    self.order = max(1, order)
    self.acceptanceFloor = acceptanceFloor
    history = promptTokens
    for snippet in snippets where snippet.count > self.order {
      for start in 0..<(snippet.count - self.order) {
        let key = Array(snippet[start..<(start + self.order)])
        if table[key] == nil { table[key] = Array(snippet[(start + self.order)...]) }
      }
    }
  }

  var proposedCount: Int { lock.withLock { proposed } }
  var acceptedCount: Int { lock.withLock { accepted } }
  var isActive: Bool { lock.withLock { !disabled } }

  func propose(limit: Int) -> [Int] {
    lock.withLock {
      guard !disabled, limit > 0, history.count >= order else { return [] }
      return Array((table[Array(history.suffix(order))] ?? []).prefix(limit))
    }
  }

  func record(proposed count: Int, accepted hits: Int, emitted: [Int]) {
    lock.withLock {
      proposed += count
      accepted += hits
      history.append(contentsOf: emitted)
      if proposed >= Self.minimumSamples, Double(accepted) / Double(proposed) < acceptanceFloor {
        disabled = true
      }
    }
  }
}
