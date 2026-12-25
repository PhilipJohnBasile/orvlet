// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation

/// Row 2142: the draft read-ahead. While a message is being typed, the composer sends the conversation
/// and the draft text to `POST /v1/draft`; the engine renders the draft up to its last whitespace,
/// prefills it into the chat's partition and generates nothing. Sending the message then reuses that
/// prefix, so the turn only prefills the words typed after the read-ahead
/// (specs/orvlet-engine-draft-read-ahead-row-2142.md).
///
/// The cut is at the last whitespace *run*: everything the user already finished is read ahead, and
/// the word still being typed is left for the real request (a partially typed word would be a
/// different token sequence and could not be reused).
enum EngineDraftPrefill {
  /// The largest draft a read-ahead accepts (a long paste is sent as the message, not read ahead).
  static let maximumBytes = 256 * 1024
  /// A draft with less text than this is not worth a prefill turn.
  static let minimumCharacters = 16

  /// The prefix of `draft` worth prefilling, or nil when there is nothing to prefill (empty, one
  /// unfinished word, or shorter than `minimumCharacters`).
  ///
  /// A draft that ends in whitespace is entirely finished, so all of it is read ahead. One that ends in
  /// a word may still be typed into, so the read-ahead stops at the whitespace before that word: the
  /// token sequence of a partial word is not the sequence the sent message will carry.
  static func trimmed(_ draft: String) -> String? {
    guard draft.utf8.count <= maximumBytes, !draft.isEmpty else { return nil }
    let prefix: String
    if draft[draft.index(before: draft.endIndex)].isWhitespace {
      prefix = draft
    } else {
      guard let whitespace = draft.lastIndex(where: \.isWhitespace) else { return nil }
      prefix = String(draft[...whitespace])
    }
    guard prefix.count >= minimumCharacters, prefix.utf8.count <= maximumBytes else { return nil }
    return prefix
  }

  /// The draft as the turn will send it: the read-ahead text plus the word still being typed.
  static func isPrefix(_ readAhead: String, of sent: String) -> Bool {
    sent.hasPrefix(readAhead)
  }
}
