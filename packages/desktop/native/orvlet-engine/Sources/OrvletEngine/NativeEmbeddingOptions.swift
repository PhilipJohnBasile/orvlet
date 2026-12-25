// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation

enum NativeEmbeddingKeepAlive: Sendable, Equatable {
  case pinned
  case seconds(Double)

  static func parse(_ raw: Any) throws -> Self {
    let seconds: Double
    if let number = raw as? NSNumber, CFGetTypeID(number) != CFBooleanGetTypeID() {
      seconds = number.doubleValue
    } else if let text = raw as? String, text.utf8.count <= 128 {
      if text == "0" { return .seconds(0) }
      let negative = text.hasPrefix("-")
      let source = text.hasPrefix("-") || text.hasPrefix("+") ? String(text.dropFirst()) : text
      if source == "0" { return .seconds(0) }
      let expression = try NSRegularExpression(pattern: #"(?:\d+(?:\.\d*)?|\.\d+)(?:ns|us|µs|μs|ms|s|m|h)"#)
      let range = NSRange(source.startIndex..., in: source)
      let matches = expression.matches(in: source, range: range)
      guard !matches.isEmpty, matches.map(\.range.length).reduce(0, +) == range.length else { throw invalid() }
      let units: [(String, Double)] = [("ns", 1e-9), ("us", 1e-6), ("µs", 1e-6), ("μs", 1e-6), ("ms", 1e-3), ("s", 1), ("m", 60), ("h", 3600)]
      var total = 0.0, offset = 0
      for match in matches {
        guard match.range.location == offset, let part = Range(match.range, in: source) else { throw invalid() }
        let token = String(source[part])
        guard let unit = units.first(where: { token.hasSuffix($0.0) }), let value = Double(token.dropLast(unit.0.count)) else { throw invalid() }
        total += value * unit.1; offset += match.range.length
      }
      seconds = negative ? -total : total
    } else { throw invalid() }
    guard seconds.isFinite, abs(seconds) < Double(Int64.max) / 1e9 else { throw invalid() }
    return seconds < 0 ? .pinned : .seconds(seconds)
  }

  private static func invalid() -> LocalAPIInputError {
    .invalid("keep_alive must be finite seconds or a duration such as 5m, 1h30m or 250ms; zero releases and a negative duration pins the encoder.")
  }
}

struct NativeEmbeddingRequestOptions: Sendable {
  var policy: NativeEmbeddingInputPolicy = .completeWindows
  var contextTokens: Int? = nil
  var keepAlive: NativeEmbeddingKeepAlive? = nil
  var profile: NativeEmbeddingProfile = .orvlet
}

enum NativeEmbeddingProfile: String, Sendable {
  case orvlet, checkpoint
}

struct NativeCheckpointEmbeddingPipeline: Sendable, Equatable {
  let tokenLimit: Int
  let truncationSide: String
  let pooling: String
  let normalize: Bool

  var responseObject: [String: Any] {
    ["profile": "checkpoint", "input_policy": "truncate", "token_limit": tokenLimit,
      "truncation_side": truncationSide, "pooling": pooling, "normalization": normalize ? "l2" : "none"]
  }
}
