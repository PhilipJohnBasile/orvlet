// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation

/// Keeps a bounded rolling index of token n-grams for one prompt-lookup request: the prompt and the
/// tokens the target emitted, never a rejected proposal. Occurrence lists are ordered by absolute token
/// position, so proposal rounds query the index instead of scanning the prompt.
struct PromptLookupDraftIndex {
  static let minimumMatchTokens = 2
  static let maximumMatchTokens = 8
  static let maximumIndexedHistoryTokens = 16_384
  private static let storageCompactionThreshold = 8_192

  private var storage: [Int]
  private var storageHead: Int
  private var baseOffset: Int
  private var endOffset: Int
  private var occurrences: [PromptLookupNGram: PromptLookupPositions]
  private(set) var predictionTokens: [Int]
  private var predictionOccurrences: [PromptLookupNGram: PromptLookupPositions]

  var indexedTokenCount: Int { endOffset - baseOffset }
  var tokens: [Int] { Array(storage[storageHead..<storage.count]) }

  init(history: [Int] = [], prediction: [Int] = []) {
    storage = []
    storageHead = 0
    baseOffset = 0
    endOffset = 0
    occurrences = [:]
    predictionTokens = Array(prediction.prefix(Self.maximumIndexedHistoryTokens))
    predictionOccurrences = [:]
    if predictionTokens.count > Self.minimumMatchTokens {
      for start in 0..<(predictionTokens.count - Self.minimumMatchTokens) {
        for length in Self.minimumMatchTokens...min(Self.maximumMatchTokens, predictionTokens.count - start - 1) {
          let key = PromptLookupNGram(tokens: predictionTokens, start: start, length: length)
          var positions = predictionOccurrences.removeValue(forKey: key) ?? PromptLookupPositions()
          positions.append(start)
          predictionOccurrences[key] = positions
        }
      }
    }
    append(Array(history.suffix(Self.maximumIndexedHistoryTokens)))
  }

  /// Adds emitted tokens; the oldest tokens leave the matching window beyond its bound.
  mutating func append(_ additions: [Int]) {
    for token in additions {
      storage.append(token)
      endOffset += 1
      indexNGramsEndingAtLastToken()
      if indexedTokenCount > Self.maximumIndexedHistoryTokens { evictOldestToken() }
    }
  }

  /// Up to `maximum` tokens that followed the latest earlier, non-overlapping occurrence of the
  /// longest history suffix of `minimumMatch` (at least two) to eight tokens; nil when no such
  /// continuation exists. With an original-text prediction, the suffix is looked up in the prediction.
  func lookup(maximum: Int, minimumMatch: Int = minimumMatchTokens) -> [Int]? {
    let shortest = max(minimumMatch, Self.minimumMatchTokens)
    if !predictionTokens.isEmpty { return predictionLookup(maximum: maximum, shortest: shortest) }
    guard maximum > 0, indexedTokenCount >= Self.minimumMatchTokens * 2 else { return nil }
    let longest = min(Self.maximumMatchTokens, indexedTokenCount / 2)
    guard longest >= shortest else { return nil }
    for matchLength in stride(from: longest, through: shortest, by: -1) {
      let queryStart = endOffset - matchLength
      let key = nGram(start: queryStart, length: matchLength)
      guard let positions = occurrences[key],
        let sourceStart = positions.latest(atMost: queryStart - matchLength)
      else { continue }

      let continuationStart = sourceStart + matchLength
      let continuationEnd = min(endOffset, continuationStart + maximum)
      if continuationStart < continuationEnd {
        return (continuationStart..<continuationEnd).map { token(at: $0) }
      }
    }
    return nil
  }

  private func predictionLookup(maximum: Int, shortest: Int) -> [Int]? {
    let longest = min(Self.maximumMatchTokens, indexedTokenCount)
    guard maximum > 0, longest >= shortest, predictionTokens.count > shortest else { return nil }
    for length in stride(from: longest, through: shortest, by: -1) {
      let key = nGram(start: endOffset - length, length: length)
      guard let start = predictionOccurrences[key]?.latest(atMost: predictionTokens.count - length - 1) else { continue }
      let continuation = start + length
      return Array(predictionTokens[continuation..<min(predictionTokens.count, continuation + maximum)])
    }
    return nil
  }

  private mutating func evictOldestToken() {
    let expired = baseOffset
    let activeCount = indexedTokenCount
    if activeCount >= Self.minimumMatchTokens {
      for length in Self.minimumMatchTokens...min(Self.maximumMatchTokens, activeCount) {
        let key = nGram(start: expired, length: length)
        guard var positions = occurrences.removeValue(forKey: key) else { continue }
        _ = positions.removeFirst(expired)
        if !positions.isEmpty { occurrences[key] = positions }
      }
    }
    storageHead += 1
    baseOffset += 1
    compactStorageIfNeeded()
  }

  private mutating func indexNGramsEndingAtLastToken() {
    let activeCount = indexedTokenCount
    guard activeCount >= Self.minimumMatchTokens else { return }
    for length in Self.minimumMatchTokens...min(Self.maximumMatchTokens, activeCount) {
      let start = endOffset - length
      let key = nGram(start: start, length: length)
      // Removing the entry first leaves the positions list uniquely referenced, so it grows in place.
      var positions = occurrences.removeValue(forKey: key) ?? PromptLookupPositions()
      positions.append(start)
      occurrences[key] = positions
    }
  }

  private func nGram(start: Int, length: Int) -> PromptLookupNGram {
    let localStart = storageHead + start - baseOffset
    return PromptLookupNGram(tokens: storage, start: localStart, length: length)
  }

  /// Prompt-copy lookup for a source that indexes the prompt only: the longest suffix of `suffix`
  /// (two to eight tokens) whose earlier, non-overlapping occurrence starts inside the prompt, with
  /// a continuation that also stays inside the prompt. `queryEnd` is the absolute end of the
  /// caller's history (prompt plus emitted tokens), so an occurrence never overlaps the query.
  /// `nil` when there is none. Generated text is never a source: only the prompt was indexed.
  func promptCopy(suffix: [Int], maximum: Int, promptBound: Int, queryEnd: Int,
    minimumMatch: Int = minimumMatchTokens) -> [Int]? {
    let shortest = max(minimumMatch, Self.minimumMatchTokens)
    guard maximum > 0, promptBound > shortest, suffix.count >= shortest, queryEnd >= shortest
    else { return nil }
    let longest = min(Self.maximumMatchTokens, suffix.count, promptBound - 1, queryEnd / 2)
    guard longest >= shortest else { return nil }
    for length in stride(from: longest, through: shortest, by: -1) {
      let key = PromptLookupNGram(tokens: suffix, start: suffix.count - length, length: length)
      let latest = min(queryEnd - 2 * length, promptBound - length - 1)
      guard latest >= 0, let positions = occurrences[key],
        let sourceStart = positions.latest(atMost: latest)
      else { continue }
      let continuationStart = sourceStart + length
      let continuationEnd = min(promptBound, continuationStart + maximum)
      guard continuationStart < continuationEnd else { continue }
      return (continuationStart..<continuationEnd).map { token(at: $0) }
    }
    return nil
  }

  private func token(at absoluteOffset: Int) -> Int {
    storage[storageHead + absoluteOffset - baseOffset]
  }

  private mutating func compactStorageIfNeeded() {
    guard storageHead >= Self.storageCompactionThreshold, storageHead * 2 >= storage.count else { return }
    storage.removeSubrange(0..<storageHead)
    storageHead = 0
  }
}

/// An append-only occurrence list with cheap front eviction and binary-search lookup.
private struct PromptLookupPositions {
  private var values: [Int] = []
  private var head = 0

  var isEmpty: Bool { head == values.count }

  mutating func append(_ position: Int) {
    values.append(position)
  }

  mutating func removeFirst(_ expected: Int) -> Bool {
    guard head < values.count, values[head] == expected else { return false }
    head += 1
    if head == values.count {
      values.removeAll(keepingCapacity: true)
      head = 0
    } else if head >= 256, head * 2 >= values.count {
      values.removeSubrange(0..<head)
      head = 0
    }
    return true
  }

  func latest(atMost limit: Int) -> Int? {
    var lower = head
    var upper = values.count
    while lower < upper {
      let middle = lower + (upper - lower) / 2
      if values[middle] <= limit { lower = middle + 1 } else { upper = middle }
    }
    return lower == head ? nil : values[lower - 1]
  }
}

/// The fixed-width key avoids allocating a separate token array for each indexed n-gram.
private struct PromptLookupNGram: Hashable {
  let length: UInt8
  let first: Int
  let second: Int
  let third: Int
  let fourth: Int
  let fifth: Int
  let sixth: Int
  let seventh: Int
  let eighth: Int

  init(tokens: [Int], start: Int, length: Int) {
    self.length = UInt8(length)
    first = tokens[start]
    second = length > 1 ? tokens[start + 1] : 0
    third = length > 2 ? tokens[start + 2] : 0
    fourth = length > 3 ? tokens[start + 3] : 0
    fifth = length > 4 ? tokens[start + 4] : 0
    sixth = length > 5 ? tokens[start + 5] : 0
    seventh = length > 6 ? tokens[start + 6] : 0
    eighth = length > 7 ? tokens[start + 7] : 0
  }
}

/// Builds a one-off index from a history, for dispatch checks and focused tests.
enum PromptLookupDraftPlan {
  static let minimumMatchTokens = PromptLookupDraftIndex.minimumMatchTokens
  static let maximumMatchTokens = PromptLookupDraftIndex.maximumMatchTokens

  static func lookup(in history: [Int], maximum: Int) -> [Int]? {
    PromptLookupDraftIndex(history: history).lookup(maximum: maximum)
  }
}
