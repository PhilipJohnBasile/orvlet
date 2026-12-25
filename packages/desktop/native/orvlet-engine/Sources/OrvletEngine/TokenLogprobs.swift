// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation

/// One generated token's log-probability, optional normalized distribution entropy, and most likely
/// alternatives. Entropy is an additive Orvlet Engine field; OpenAI's standard fields keep their shape.
public struct LocalTokenLogprob: Sendable, Equatable {
  public struct Alternative: Sendable, Equatable {
    public let bytes: [UInt8]
    public let logprob: Double
    public init(bytes: [UInt8], logprob: Double) { self.bytes = bytes; self.logprob = logprob }
  }
  public let bytes: [UInt8]
  public let logprob: Double
  public let top: [Alternative]
  /// Normalized Shannon entropy over the full finite logit row, in [0, 1].
  public let entropy: Double?

  public init(bytes: [UInt8], logprob: Double, top: [Alternative], entropy: Double? = nil) {
    self.bytes = bytes; self.logprob = logprob; self.top = top; self.entropy = entropy
  }

  /// A token may hold part of a UTF-8 character; its text is then lossy and `bytes` exact.
  static func text(_ bytes: [UInt8]) -> String { String(decoding: bytes, as: UTF8.self) }

  var wire: [String: Any] {
    var value: [String: Any] = ["token": Self.text(bytes), "logprob": Self.finite(logprob), "bytes": bytes.map(Int.init),
      "top_logprobs": top.map { ["token": Self.text($0.bytes), "logprob": Self.finite($0.logprob), "bytes": $0.bytes.map(Int.init)] }]
    if let entropy, entropy.isFinite, (0...1).contains(entropy) { value["entropy"] = entropy }
    return value
  }

  /// JSON has no -Infinity; OpenAI reports -9999 for a token with no probability.
  static func finite(_ value: Double) -> Double { value.isFinite ? value : -9999 }

  static func wire(_ entries: [LocalTokenLogprob]) -> [String: Any] {
    ["content": entries.map(\.wire), "refusal": NSNull()]
  }

  /// OpenAI's legacy `/v1/completions` shape (row 553): parallel lists over the generated
  /// tokens, `text_offset` each token's starting byte offset in the answer text. Offsets come
  /// from the tokens' exact bytes, so concatenated streamed chunks keep counting from
  /// `startOffset` (the byte length of the entries already sent).
  static func legacyWire(_ entries: [LocalTokenLogprob], startOffset: Int) -> [String: Any] {
    var offset = startOffset
    var offsets: [Int] = []
    for entry in entries { offsets.append(offset); offset += entry.bytes.count }
    return ["tokens": entries.map { Self.text($0.bytes) },
      "token_logprobs": entries.map { Self.finite($0.logprob) },
      "top_logprobs": entries.map { entry in
        Dictionary(entry.top.map { (Self.text($0.bytes), Self.finite($0.logprob)) }, uniquingKeysWith: { first, _ in first })
      },
      "text_offset": offsets]
  }
}

/// The arithmetic both backends use: the natural log-softmax of one row of logits, the chosen
/// token's value and the `top` most likely tokens (ties broken by the lower id).
enum TokenLogprobMath {
  struct Result: Equatable {
    let logprob: Double
    let top: [(id: Int, logprob: Double)]
    let entropy: Double?
    static func == (a: Result, b: Result) -> Bool {
      a.logprob == b.logprob && a.top.map(\.id) == b.top.map(\.id) && a.top.map(\.logprob) == b.top.map(\.logprob) && a.entropy == b.entropy
    }
  }

  /// log(sum(exp(x))) computed stably in double precision. Non-finite logits (a masked token) count
  /// as probability zero.
  static func logSumExp(_ logits: UnsafeBufferPointer<Float>) -> Double {
    var maximum = -Double.infinity
    for value in logits where value.isFinite { maximum = max(maximum, Double(value)) }
    guard maximum.isFinite else { return .nan }
    var sum = 0.0
    for value in logits where value.isFinite { sum += Foundation.exp(Double(value) - maximum) }
    return maximum + Foundation.log(sum)
  }

  static func evaluate(_ logits: UnsafeBufferPointer<Float>, chosen: Int, top: Int) -> Result {
    let normalizer = logSumExp(logits)
    let entropy: Double?
    if normalizer.isFinite, !logits.isEmpty {
      let denominator = Foundation.log(Double(logits.count))
      if denominator == 0 {
        entropy = 0
      } else {
        var value = 0.0
        for logit in logits where logit.isFinite {
          let logProbability = Double(logit) - normalizer
          let probability = Foundation.exp(logProbability)
          value -= probability * logProbability
        }
        entropy = min(1, max(0, value / denominator))
      }
    } else {
      entropy = nil
    }
    func logprob(_ id: Int) -> Double {
      guard logits.indices.contains(id), logits[id].isFinite, normalizer.isFinite else { return -.infinity }
      return Double(logits[id]) - normalizer
    }
    guard top > 0 else { return Result(logprob: logprob(chosen), top: [], entropy: entropy) }
    // Keep the best `top` in a small sorted buffer: O(V · top), top ≤ 20.
    var best: [(id: Int, value: Float)] = []
    best.reserveCapacity(top + 1)
    for id in logits.indices {
      let value = logits[id]
      guard value.isFinite else { continue }
      if best.count == top, let last = best.last, value <= last.value { continue }
      var position = best.count
      while position > 0, best[position - 1].value < value { position -= 1 }
      best.insert((id, value), at: position)
      if best.count > top { best.removeLast() }
    }
    return Result(logprob: logprob(chosen), top: best.map { ($0.id, logprob($0.id)) }, entropy: entropy)
  }

  static func evaluate(_ logits: [Float], chosen: Int, top: Int) -> Result {
    logits.withUnsafeBufferPointer { evaluate($0, chosen: chosen, top: top) }
  }
}
