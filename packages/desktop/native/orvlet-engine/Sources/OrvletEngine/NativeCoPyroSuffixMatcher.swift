// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation

/// The draft owner adds only confirmed tokens. Lookup treats the target's current anchor as the
/// final token of the query and never indexes it until verification commits it.
struct NativeCoPyroSuffixMatcher {
  private struct Key: Hashable {
    let order: Int
    let first: Int
    let second: Int
    let third: Int
    let fourth: Int

    init(order: Int, prefix: ArraySlice<Int>, last: Int) {
      let start = prefix.startIndex
      self.order = order
      first = prefix[start]
      second = order > 2 ? prefix[start + 1] : last
      third = order > 3 ? prefix[start + 2] : order == 3 ? last : 0
      fourth = order == 4 ? last : 0
    }
  }

  private var history: [Int] = []
  private var occurrences: [Key: Int] = [:]

  var count: Int { history.count }

  init(prompt: [Int]) {
    history.reserveCapacity(prompt.count)
    occurrences.reserveCapacity(prompt.count * 3)
    append(contentsOf: prompt)
  }

  mutating func append(contentsOf tokens: some Sequence<Int>) {
    for token in tokens {
      history.append(token)
      for order in 2...4 {
        // Index only occurrences ending before the next query suffix begins. Delaying insertion
        // lets one position per key suffice, even when the immediately preceding tokens repeat.
        let end = history.count + 1 - order
        guard end >= order else { continue }
        let key = Key(order: order, prefix: history[(end - order)..<(end - 1)], last: history[end - 1])
        occurrences[key] = end
      }
    }
  }

  func proposed(after anchor: Int, limit: Int) -> [Int] {
    guard limit > 0 else { return [] }
    for order in [4, 3, 2] where history.count >= order - 1 {
      let key = Key(order: order, prefix: history.suffix(order - 1), last: anchor)
      if let end = occurrences[key] {
        return Array(history[end..<min(history.count, end + limit)])
      }
    }
    return []
  }

  static func block(anchor: Int, proposals: [Int], size: Int, mask: Int) -> [Int] {
    let copied = proposals.prefix(size - 1)
    return [anchor] + copied + Array(repeating: mask, count: size - 1 - copied.count)
  }
}

struct NativeCoPyroStatistics: Equatable {
  var copyProposedTokens = 0
  var copyProposalLookupMs = 0.0
  var copyProposalHits = 0

  mutating func record(proposals: Int, duration: Duration) {
    copyProposedTokens += proposals
    if proposals > 0 { copyProposalHits += 1 }
    let elapsed = duration.components
    copyProposalLookupMs += Double(elapsed.seconds) * 1_000 + Double(elapsed.attoseconds) / 1e15
  }
}
