// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation

/// The "Exclude Thinking Blocks" history policy (specs/orvlet-engine-cache-and-reasoning.md, "Prior-turn
/// thinking in local chat prompts"). Pure: it returns a render copy and never mutates the caller's messages.
enum HistoricalThinking {
  /// A leading reasoning span a family writes into assistant `content`: its opening marker and the markers
  /// that can close it. Only a *complete* span at the very start of the answer is ever removed.
  private struct Span {
    let open: String
    let closers: [String]
  }

  private static let spans: [Span] = [
    Span(open: "<think>", closers: ["</think>"]),
    Span(open: "<thought>", closers: ["</thought>"]),
    // Inkling-2-Mini: `<|content_thinking|>…` ends at the answer frame or at the end of the thinking message.
    Span(open: inklingThinking, closers: [inklingText, inklingEnd]),
  ]

  static let inklingThinking = "<|content_thinking|>"
  static let inklingText = "<|content_text|>"
  static let inklingEnd = "<|end_message|>"
  static let inklingModel = "<|message_model|>"

  /// `content` without its complete leading reasoning span, or nil when it has none (literal, fenced,
  /// unclosed or malformed markers are never touched).
  static func strippingLeadingReasoning(_ content: String) -> String? {
    for span in spans where content.hasPrefix(span.open) {
      let body = content.index(content.startIndex, offsetBy: span.open.count)..<content.endIndex
      // The earliest closer wins so `<|content_text|>` inside a later frame cannot extend the span.
      guard let close = span.closers.compactMap({ content.range(of: $0, range: body) })
        .min(by: { $0.lowerBound < $1.lowerBound }) else { return nil }
      var rest = String(content[close.upperBound...])
      if span.open == inklingThinking, content[close] == inklingEnd[...] {
        // After a closed thinking message the answer is its own `<|message_model|><|content_text|>` frame.
        if rest.hasPrefix(inklingModel) {
          let framed = rest.dropFirst(inklingModel.count)
          // A named header or a tool-call frame is not a plain answer: keep the turn untouched.
          guard framed.hasPrefix(inklingText) else { return nil }
          rest = String(framed.dropFirst(inklingText.count))
        } else if rest.hasPrefix(inklingText) {
          rest = String(rest.dropFirst(inklingText.count))
        }
      }
      return rest
    }
    return nil
  }

  static func excluding(from messages: [LocalChatMessage]) -> [LocalChatMessage] {
    guard let lastUser = messages.lastIndex(where: { $0.role == .user }) else { return messages }
    var result = messages
    var start = messages.startIndex
    while start < lastUser {
      let end = messages[(start + 1)...lastUser].firstIndex { $0.role == .user } ?? lastUser
      let range = start..<end
      if !messages[range].contains(where: { $0.role == .tool || !$0.toolCalls.isEmpty }) {
        for index in range where messages[index].role == .assistant {
          result[index].reasoning = nil
          if let stripped = strippingLeadingReasoning(messages[index].content) {
            result[index].content = stripped
          }
        }
      }
      start = end
    }
    return result
  }
}
