// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLXLMCommon

/// The structured-output matcher the DSpark verifier advances over accepted tokens and rolls back
/// over a rejected suffix (row 1693, specs/orvlet-engine-deepinfer-rows-1691-1694.md, "Guided
/// output"). The matcher is the same pushdown automaton the plain path uses
/// (`StructuredOutputMatcher`), so a guided DSpark answer is constrained exactly like a guided
/// non-speculative one.
final class NativeDSparkStructuredGrammar: NativeDSparkGrammar {
  private let matcher: StructuredOutputMatcher
  private let bytes: @Sendable (Int) -> [UInt8]
  private var state: StructuredOutputMatcher.State
  /// One entry per advanced token, so a rejected draft suffix restores the matcher exactly. The
  /// bound is the request's context; a longer history is a bug, not a reason to grow without limit.
  private var history: [StructuredOutputMatcher.State] = []
  static let maximumHistory = 1 << 20

  init(matcher: StructuredOutputMatcher, tokenBytes: @escaping @Sendable (Int) -> [UInt8]) {
    self.matcher = matcher
    self.bytes = tokenBytes
    state = matcher.initial
  }

  /// Whether `token` keeps the answer a prefix of a document the format accepts.
  func allows(_ token: Int) -> Bool {
    matcher.advance(state, bytes: bytes(token)) != nil
  }

  /// Advances over a token the answer emitted. A token the matcher rejects (an end marker, or a
  /// caller that advanced twice) leaves the state unchanged rather than corrupting it.
  func advance(_ token: Int) {
    guard let next = matcher.advance(state, bytes: bytes(token)) else { return }
    if history.count < Self.maximumHistory { history.append(state) }
    state = next
  }

  /// Drops the last `count` advanced tokens (the rejected draft suffix).
  func rollback(_ count: Int) {
    for _ in 0 ..< max(0, count) {
      guard let previous = history.popLast() else { return }
      state = previous
    }
  }

  /// Whether the answer may stop here (a complete document).
  var canEnd: Bool { matcher.canEnd(state) }

  /// The request's format as a grammar, or nil when the request is free text. Throws the same
  /// `unsupported` refusal the plain path gives when no vocabulary could be built.
  static func make(
    request: LocalInferenceRequest, vocabulary: StructuredOutputVocabulary?,
    tokenizer: any MLXLMCommon.Tokenizer
  ) throws -> NativeDSparkStructuredGrammar? {
    guard let format = request.responseFormat else { return nil }
    guard let vocabulary else {
      throw StructuredOutputVocabulary.unsupported("its tokenizer could not be read as byte-level BPE or SentencePiece")
    }
    let table = vocabulary
    return NativeDSparkStructuredGrammar(matcher: try format.matcher(), tokenBytes: { id in
      if id < table.count, let bytes = table.tokenBytes[id] { return bytes }
      return Array(tokenizer.decode(tokenIds: [id], skipSpecialTokens: false).utf8)
    })
  }
}
