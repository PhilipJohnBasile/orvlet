// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation

/// Control-token injection guard for chat-shaped prompts (row 1694,
/// specs/orvlet-engine-deepinfer-rows-1691-1694.md). A chat template renders one string and the
/// tokenizer matches every control-token spelling in it, so text in a message, tool result,
/// document or tool description that spells `<|im_end|>` would otherwise become that control token.
///
/// The technique follows DeepSeek's encoding idea (template-inserted special tokens by id, every other
/// segment as ordinary text; DeepInfer, Apache-2.0, re-implemented here, no code copied). It is
/// applied to an existing template renderer that returns token ids, without changing the renderer:
///
/// 1. When no guarded string contains a control-token spelling, the prompt is rendered once as before
///    (token-identical to the unguarded path).
/// 2. Otherwise the prompt is rendered as before (B), and again with every content occurrence of a
///    control-token spelling replaced by one sentinel control token that does not occur in B (A).
///    Both spellings are single added tokens, so every other text tokenizes identically.
/// 3. A and B must have the same length and agree everywhere except where A holds the sentinel; there
///    B holds the control token the content spelled. Those positions are replaced by the ordinary
///    tokens of the spelling. Any other difference means the template transformed content (trimmed,
///    rewrote, tested or moved it); the attempt is repeated without assistant history (whose reasoning
///    markers templates may parse) and otherwise the unguarded prompt is used with a warning.
enum ControlTokenGuard {
  enum Outcome: Equatable, Sendable {
    /// No guarded string spelled a control token; rendered once, unchanged.
    case clean
    /// This many content positions were re-encoded as ordinary tokens.
    case guarded(Int)
    /// The template transforms content; the unguarded prompt was used.
    case fallback(String)
  }

  /// Keys whose string values steer the template rather than carry content.
  static let structuralKeys: Set<String> = ["role", "type"]

  /// Renders `messages` and `tools` through `render` with the guard applied.
  static func encode(messages: [[String: any Sendable]], tools: [[String: any Sendable]]?,
    spellings: ControlTokenSpellings, ordinary: (String) -> [Int],
    render: ([[String: any Sendable]], [[String: any Sendable]]?) throws -> [Int]) throws -> (tokens: [Int], outcome: Outcome) {
    guard spellings.found(in: messages) || spellings.found(in: tools) else {
      return (try render(messages, tools), .clean)
    }
    let unguarded = try render(messages, tools)
    let present = Set(unguarded)
    // The sentinel: a control token the rendered prompt does not contain.
    guard let sentinel = spellings.sentinel(excluding: present) else {
      return (unguarded, .fallback("No unused control token is available to mark content positions."))
    }
    var reason = "The chat template transforms message content, so control-token spellings in it could not be isolated."
    for includeAssistant in [true, false] {
      var count = 0
      let substitutedMessages = messages.map { message -> [String: any Sendable] in
        guard includeAssistant || (message["role"] as? String) != "assistant" else { return message }
        return substitute(message, spellings: spellings, sentinel: sentinel.text, count: &count) as? [String: any Sendable] ?? message
      }
      let substitutedTools = tools.map { $0.map { substitute($0, spellings: spellings, sentinel: sentinel.text, count: &count) as? [String: any Sendable] ?? $0 } }
      guard count > 0 else { continue }
      let marked: [Int]
      do { marked = try render(substitutedMessages, substitutedTools) } catch {
        reason = "The chat template rejected the guarded content."
        continue
      }
      if let tokens = merge(unguarded: unguarded, marked: marked, sentinel: sentinel.id, spellings: spellings, ordinary: ordinary) {
        return (tokens.tokens, tokens.replaced == 0 ? .clean : .guarded(tokens.replaced))
      }
    }
    return (unguarded, .fallback(reason))
  }

  /// B with every sentinel position of A replaced by the ordinary tokens of B's control token there,
  /// or nil when A and B differ anywhere else.
  static func merge(unguarded: [Int], marked: [Int], sentinel: Int, spellings: ControlTokenSpellings,
    ordinary: (String) -> [Int]) -> (tokens: [Int], replaced: Int)? {
    guard unguarded.count == marked.count else { return nil }
    var tokens: [Int] = []
    tokens.reserveCapacity(unguarded.count + 8)
    var replaced = 0
    for (original, candidate) in zip(unguarded, marked) {
      if candidate == sentinel {
        guard let text = spellings.text(of: original) else { return nil }
        let plain = ordinary(text)
        guard !plain.isEmpty else { return nil }
        tokens += plain
        replaced += 1
      } else {
        guard candidate == original else { return nil }
        tokens.append(original)
      }
    }
    return (tokens, replaced)
  }

  /// `value` with every control-token spelling in its content strings replaced by `sentinel`.
  static func substitute(_ value: any Sendable, spellings: ControlTokenSpellings, sentinel: String, count: inout Int) -> any Sendable {
    switch value {
    case let text as String:
      let (result, replaced) = spellings.replacing(in: text, with: sentinel)
      count += replaced
      return result
    case let dictionary as [String: any Sendable]:
      var result: [String: any Sendable] = [:]
      for (key, item) in dictionary {
        result[key] = structuralKeys.contains(key) ? item : substitute(item, spellings: spellings, sentinel: sentinel, count: &count)
      }
      return result
    case let array as [any Sendable]:
      return array.map { substitute($0, spellings: spellings, sentinel: sentinel, count: &count) }
    default:
      return value
    }
  }

  /// The ordinary tokens of `text`: it is cut so that no piece contains any added-token spelling, and
  /// each piece is encoded on its own (an added token is matched by every encoder call, so a control
  /// token's own spelling has to be split to become ordinary text).
  static func ordinary(_ text: String, added: [String], encode: (String) -> [Int]) -> [Int] {
    var result: [Int] = []
    var pending = [Substring(text)]
    while let piece = pending.popLast() {
      guard !piece.isEmpty else { continue }
      let hit = added.lazy.compactMap { spelling -> String.Index? in
        piece.range(of: spelling).map(\.lowerBound)
      }.min()
      guard let start = hit, piece.count > 1 else {
        result += encode(String(piece))
        continue
      }
      // Split one character into the first spelling found; the left piece ends before it completes.
      let cut = piece.index(after: start)
      pending.append(piece[cut...])
      pending.append(piece[..<cut])
    }
    return result
  }

  /// Stderr note when a template keeps the unguarded path (no content is logged).
  static func report(_ outcome: Outcome, model: String) {
    if case .fallback(let reason) = outcome {
      try? FileHandle.standardError.write(contentsOf: Data("[orvlet-engine] control-token guard not applied for \(model): \(reason)\n".utf8))
    }
  }
}

/// The control-token spellings a tokenizer matches in text, with their ids.
struct ControlTokenSpellings: Sendable {
  private let ids: [[UInt8]: Int]
  private let texts: [Int: String]
  private let lengths: [Int]
  private let firstBytes: Set<UInt8>
  /// Every added-token spelling (control or not), for ordinary encoding.
  let added: [String]

  var isEmpty: Bool { ids.isEmpty }

  /// `tokens`: (spelling, id, special) for each added token of the tokenizer.
  init(tokens: [(text: String, id: Int, special: Bool)]) {
    var ids: [[UInt8]: Int] = [:]
    var texts: [Int: String] = [:]
    for token in tokens where Self.isControl(token.text, special: token.special) {
      ids[Array(token.text.utf8)] = token.id
      texts[token.id] = token.text
    }
    self.ids = ids
    self.texts = texts
    lengths = Set(ids.keys.map(\.count)).sorted(by: >)
    firstBytes = Set(ids.keys.compactMap(\.first))
    added = tokens.map(\.text).filter { $0.count > 1 }.sorted { $0.utf8.count > $1.utf8.count }
  }

  /// A spelling that can end a turn or start one: a special token, or a pipe-delimited marker
  /// (`<|...|>`, `<｜...｜>`, `<|channel>`), which some tokenizers declare non-special. Whitespace
  /// runs and ordinary-word added tokens are not guarded, so their text tokenizes as before.
  static func isControl(_ text: String, special: Bool) -> Bool {
    guard text.unicodeScalars.count >= 2, text.contains(where: { !$0.isWhitespace }) else { return false }
    if special { return true }
    return text.hasPrefix("<|") || text.hasPrefix("<｜") || text.hasSuffix("|>") || text.hasSuffix("｜>")
  }

  func text(of id: Int) -> String? { texts[id] }

  /// The leftmost-longest control-token occurrences in `bytes`, without overlap.
  func occurrences(in bytes: [UInt8]) -> [Range<Int>] {
    guard !ids.isEmpty else { return [] }
    var result: [Range<Int>] = []
    var index = 0
    while index < bytes.count {
      if firstBytes.contains(bytes[index]),
        let length = lengths.first(where: { index + $0 <= bytes.count && ids[Array(bytes[index..<(index + $0)])] != nil }) {
        result.append(index..<(index + length))
        index += length
      } else { index += 1 }
    }
    return result
  }

  func contains(_ text: String) -> Bool { !occurrences(in: Array(text.utf8)).isEmpty }

  /// `text` with each control-token occurrence replaced by `sentinel`, and how many were replaced.
  func replacing(in text: String, with sentinel: String) -> (String, Int) {
    let bytes = Array(text.utf8)
    let found = occurrences(in: bytes)
    guard !found.isEmpty else { return (text, 0) }
    var result: [UInt8] = []
    result.reserveCapacity(bytes.count)
    var position = 0
    for range in found {
      result += bytes[position..<range.lowerBound]
      result += Array(sentinel.utf8)
      position = range.upperBound
    }
    result += bytes[position...]
    return (String(decoding: result, as: UTF8.self), found.count)
  }

  /// Whether any content string under `value` spells a control token.
  func found(in value: (any Sendable)?) -> Bool {
    switch value {
    case let text as String: return contains(text)
    case let dictionary as [String: any Sendable]:
      return dictionary.contains { !ControlTokenGuard.structuralKeys.contains($0.key) && found(in: $0.value) }
    case let array as [any Sendable]: return array.contains { found(in: $0) }
    default: return false
    }
  }

  /// A control token whose id is not in `present`, preferring the longest spelling (least likely to
  /// combine with neighbouring text).
  func sentinel(excluding present: Set<Int>) -> (text: String, id: Int)? {
    texts.filter { !present.contains($0.key) }
      .max { ($0.value.utf8.count, -$0.key) < ($1.value.utf8.count, -$1.key) }
      .map { ($0.value, $0.key) }
  }
}
