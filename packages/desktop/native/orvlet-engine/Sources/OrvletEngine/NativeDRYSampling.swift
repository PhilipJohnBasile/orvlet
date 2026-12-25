// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import MLXLMCommon

/// DRY ("Don't Repeat Yourself") sampling for MLX models (specs/orvlet-engine-runtime-parity.md,
/// "DRY sampling"). GGUF uses llama.cpp's own DRY sampler with the same settings.
struct NativeDRYSettings: Sendable, Equatable {
  static let defaultBase = 1.75
  static let defaultAllowedLength = 2
  static let defaultPenaltyLastN = -1
  static let defaultBreakers = ["\n", ":", "\"", "*"]

  let multiplier: Double
  let base: Double
  let allowedLength: Int
  /// -1: the whole context; a positive number: that many latest tokens.
  let penaltyLastN: Int
  let breakers: [String]

  /// The request's settings, or nil when DRY is off (no positive multiplier, or a window of 0).
  init?(_ sampling: LocalSampling) {
    guard let multiplier = sampling.dryMultiplier, multiplier > 0 else { return nil }
    let lastN = sampling.dryPenaltyLastN ?? Self.defaultPenaltyLastN
    guard lastN != 0 else { return nil }
    self.multiplier = multiplier
    base = sampling.dryBase ?? Self.defaultBase
    allowedLength = sampling.dryAllowedLength ?? Self.defaultAllowedLength
    penaltyLastN = lastN
    breakers = sampling.drySequenceBreakers ?? Self.defaultBreakers
  }

  /// The penalty for each token that would extend a repeat, from the context so far. A match never
  /// extends across a breaker token. The exponent is capped so the penalty stays finite.
  static func penalties(history: [Int], multiplier: Double, base: Double, allowedLength: Int, lastN: Int,
    breakers: Set<Int>) -> [Int: Double] {
    guard multiplier > 0, lastN != 0, history.count >= 2 else { return [:] }
    let window = lastN < 0 ? history : Array(history.suffix(lastN))
    let count = window.count
    guard count >= 2 else { return [:] }
    // How far back from the end a match may reach before it would cross a breaker.
    var reach = 0
    for token in window.reversed() {
      if breakers.contains(token) { break }
      reach += 1
    }
    guard reach >= allowedLength else { return [:] }
    // z[j]: how many tokens the reversed context starting at j shares with the reversed context,
    // i.e. how long the run ending at position count-1-j equals the run ending at the last token.
    let reversed = Array(window.reversed())
    let z = zArray(reversed)
    var longest: [Int: Int] = [:]
    for position in 0..<(count - 1) {
      let length = min(z[count - 1 - position], reach)
      guard length >= allowedLength else { continue }
      let next = window[position + 1]
      if length > longest[next] ?? 0 { longest[next] = length }
    }
    let maximumExponent = base > 1 ? log(1e9 / multiplier) / log(base) : 0
    return longest.mapValues { length in
      multiplier * pow(base, min(Double(length - allowedLength), max(0, maximumExponent)))
    }
  }

  /// The Z-algorithm: z[i] is the length of the longest common prefix of `values` and `values[i...]`
  /// (z[0] is the whole length).
  static func zArray(_ values: [Int]) -> [Int] {
    let count = values.count
    var z = [Int](repeating: 0, count: count)
    guard count > 0 else { return z }
    z[0] = count
    var left = 0, right = 0
    for index in 1..<count {
      if index < right { z[index] = min(right - index, z[index - left]) }
      while index + z[index] < count, values[z[index]] == values[index + z[index]] { z[index] += 1 }
      if index + z[index] > right { left = index; right = index + z[index] }
    }
    return z
  }

  /// Token ids whose text contains a breaker: from the vocabulary's token bytes when they are known,
  /// otherwise the tokens each breaker encodes to.
  func breakerTokens(vocabulary: StructuredOutputVocabulary?, tokenizer: any MLXLMCommon.Tokenizer) -> Set<Int> {
    let needles = breakers.map { Array($0.utf8) }.filter { !$0.isEmpty }
    if let vocabulary {
      var ids = Set<Int>()
      for (id, bytes) in vocabulary.tokenBytes.enumerated() {
        guard let bytes, !bytes.isEmpty else { continue }
        if needles.contains(where: { Self.contains(bytes, $0) }) { ids.insert(id) }
      }
      return ids
    }
    return Set(breakers.flatMap { tokenizer.encode(text: $0, addSpecialTokens: false) })
  }

  private static func contains(_ haystack: [UInt8], _ needle: [UInt8]) -> Bool {
    guard needle.count <= haystack.count else { return false }
    if needle.count == 1 { return haystack.contains(needle[0]) }
    for start in 0...(haystack.count - needle.count) where haystack[start] == needle[0] {
      if Array(haystack[start..<(start + needle.count)]) == needle { return true }
    }
    return false
  }
}

/// Subtracts DRY penalties from the logits. It holds the whole prompt, also when the iterator
/// prefills only the part of the prompt the kept cache does not cover.
struct DRYLogitProcessor: LogitProcessor {
  /// The context so far. A sampled token is recorded as an array without waiting; the next step's
  /// `process` reads it back (one GPU synchronization per generated token), because the penalty
  /// depends on the token values.
  final class History: @unchecked Sendable {
    private var tokens: [Int]
    private var pending: [MLXArray] = []
    init(_ tokens: [Int]) { self.tokens = tokens }
    func append(_ token: MLXArray) { pending.append(token) }
    func all() -> [Int] {
      if !pending.isEmpty {
        tokens += pending.map { $0.item(Int.self) }
        pending.removeAll()
      }
      return tokens
    }
    func copy() -> History { let copy = History(all()); return copy }
  }

  let settings: NativeDRYSettings
  let breakers: Set<Int>
  let history: History

  init(settings: NativeDRYSettings, breakers: Set<Int>, history: [Int]) {
    self.settings = settings; self.breakers = breakers; self.history = History(history)
  }
  private init(settings: NativeDRYSettings, breakers: Set<Int>, copying history: History) {
    self.settings = settings; self.breakers = breakers; self.history = history.copy()
  }

  mutating func prompt(_ prompt: MLXArray) {}

  func process(logits: MLXArray) -> MLXArray {
    let penalties = NativeDRYSettings.penalties(history: history.all(), multiplier: settings.multiplier, base: settings.base,
      allowedLength: settings.allowedLength, lastN: settings.penaltyLastN, breakers: breakers)
    let vocabulary = logits.dim(-1)
    let entries = penalties.filter { $0.key >= 0 && $0.key < vocabulary }.sorted { $0.key < $1.key }
    guard !entries.isEmpty, vocabulary > 0 else { return logits }
    // Only the penalized tokens are touched (a sparse update), not a vocabulary-sized array.
    let indices = MLXArray(entries.map { Int32($0.key) })
    let values = MLXArray(entries.map { -Float($0.value) }).asType(logits.dtype)
    guard logits.size == vocabulary else {
      // More than one row (never in the engine's generation): subtract from each row.
      var dense = [Float](repeating: 0, count: vocabulary)
      for (token, penalty) in entries { dense[token] = Float(penalty) }
      let shape = Array(repeating: 1, count: max(0, logits.ndim - 1)) + [vocabulary]
      return logits - MLXArray(dense).reshaped(shape).asType(logits.dtype)
    }
    return logits.reshaped(-1).at[indices].add(values).reshaped(logits.shape)
  }

  mutating func didSample(token: MLXArray) { history.append(token) }

  func copy() -> Self { .init(settings: settings, breakers: breakers, copying: history) }
}
