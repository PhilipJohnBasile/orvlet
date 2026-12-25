// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation

/// A byte-level constraint whose allowed tokens the vocabulary can find: the JSON/regex matcher, and
/// the tool-call envelope (specs/orvlet-engine-structured-output.md, "Constrained tool calls on MLX").
protocol TokenByteMatcher {
  associatedtype State: Hashable & Sendable
  func advance(_ state: State, byte: UInt8) -> State?
  /// Inside a JSON string between characters, the characters that may still be added; nil otherwise.
  func plainStringBudget(_ state: State) -> Int?
}

extension StructuredOutputMatcher: TokenByteMatcher {}

/// The exact bytes each token of an MLX model writes, read from its `tokenizer.json`, and a byte
/// trie of them, so the tokens a matcher state allows can be found by walking the trie once
/// (specs/orvlet-engine-structured-output.md, "Backends").
final class StructuredOutputVocabulary: @unchecked Sendable {
  enum Kind: String, Sendable { case byteLevel, sentencePiece }

  let kind: Kind
  /// Bytes per token id; nil for ids that are never allowed (special and added tokens, gaps).
  let tokenBytes: [[UInt8]?]
  let count: Int
  /// True when the four dedicated GLM-style argument tokens were given the reserved bytes `structuralMarkerBytes`.
  let hasStructuralMarkers: Bool
  /// True when Mistral's dedicated `[ARGS]` token was mapped to `mistralArgsMarkerByte`.
  let hasMistralArgsMarker: Bool
  /// True when Gemma 4's dedicated `<|"|>` string-escape token was mapped to `gemma4QuoteMarkerByte`.
  let hasGemma4QuoteMarker: Bool
  /// True when Gemma's dedicated `<escape>` string-escape token was mapped to `gemmaEscapeMarkerByte`.
  let hasGemmaEscapeMarker: Bool
  /// True when Kimi K2's dedicated `<|tool_call_argument_begin|>` token was mapped to `kimiK2ArgsMarkerByte`.
  let hasKimiK2ArgsMarker: Bool

  /// Dedicated tokens write no bytes of their own, so a call format built from them (Flint's
  /// `<arg_key>…</arg_key><arg_value>…</arg_value>`, specs/orvlet-engine-flint-grammar-row-2041.md) gives each a byte that no
  /// UTF-8 text contains. Order: argument key open, key close, value open, value close.
  static let structuralMarkerTexts = ["<arg_key>", "</arg_key>", "<arg_value>", "</arg_value>"]
  static let structuralMarkerBytes: [UInt8] = [0xF8, 0xF9, 0xFA, 0xFB]
  /// Dedicated tool-call protocol delimiters for Mistral (`[ARGS]`), Gemma 4 (`<|"|>`), Gemma (`<escape>`),
  /// and Kimi K2 (`<|tool_call_argument_begin|>`).
  /// Bytes `0xF8...0xFF` never appear in valid UTF-8, so ordinary string tokens cannot collide with them.
  static let mistralArgsMarkerText = "[ARGS]"
  static let mistralArgsMarkerByte: UInt8 = 0xFC
  static let gemma4QuoteMarkerText = "<|\"|>"
  static let gemma4QuoteMarkerByte: UInt8 = 0xFD
  static let gemmaEscapeMarkerText = "<escape>"
  static let gemmaEscapeMarkerByte: UInt8 = 0xFE
  static let kimiK2ArgsMarkerText = "<|tool_call_argument_begin|>"
  static let kimiK2ArgsMarkerByte: UInt8 = 0xFF

  /// Every allowed token.
  private let trie: Trie
  /// Tokens that are only string content (no closing quote, complete escapes and characters),
  /// sorted by the characters they add, and a trie of every other token. Inside a string the
  /// first need only a length check; only the second are walked.
  private let plain: [(id: Int32, characters: Int32)]
  private let special: Trie

  private let lock = NSLock()
  /// Allowed-token lists per schema and matcher state, reused across requests that repeat a schema.
  private var caches: [String: [AnyHashable: [Int32]]] = [:]
  private var cacheOrder: [String] = []
  static let maximumCachedSchemas = 4
  static let maximumCachedStates = 4096
  /// Token ids held by all cached lists together (64 MiB): a list can be nearly the whole vocabulary
  /// (a regex state after `.*`), so the state count alone does not bound memory.
  static let maximumCachedTokenIDs = 16 * 1024 * 1024
  private var cachedTokenIDs: [String: Int] = [:]

  /// Reads `tokenizer.json` in a model folder. Tokenizers other than byte-level BPE and
  /// SentencePiece-style vocabularies are refused.
  convenience init(tokenizerFile url: URL) throws {
    let data: Data
    do { data = try Data(contentsOf: url) }
    catch { throw Self.unsupported("its tokenizer.json could not be read") }
    try self.init(tokenizerJSON: data)
  }

  convenience init(tokenizerJSON data: Data) throws {
    guard let root = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
      let model = root["model"] as? [String: Any] else { throw Self.unsupported("its tokenizer.json has no model") }
    var vocabulary: [(String, Int)] = []
    if let map = model["vocab"] as? [String: Any] {
      for (token, id) in map { if let id = (id as? NSNumber)?.intValue { vocabulary.append((token, id)) } }
    } else if let list = model["vocab"] as? [[Any]] {  // Unigram: [[piece, score], …]
      for (id, entry) in list.enumerated() { if let piece = entry.first as? String { vocabulary.append((piece, id)) } }
    } else { throw Self.unsupported("its tokenizer.json has no vocabulary") }
    var added = Set<Int>()
    for entry in root["added_tokens"] as? [[String: Any]] ?? [] {
      if let id = (entry["id"] as? NSNumber)?.intValue { added.insert(id) }
    }
    let description = String(decoding: (try? JSONSerialization.data(withJSONObject: [root["decoder"] ?? NSNull(), root["pre_tokenizer"] ?? NSNull()], options: [.fragmentsAllowed])) ?? Data(), as: UTF8.self)
    let kind: Kind
    let byteLevelMarker = description.contains("\"ByteLevel\"")
    let sentencePieceMarker = description.contains("\u{2581}") || description.contains("ByteFallback") || description.contains("Metaspace")
    if byteLevelMarker, sentencePieceMarker {
      // Mixed markers (Ernie 4.5 conversions): the vocabulary's own pieces decide
      // (specs/orvlet-engine-harmony-and-tokenizer-repairs.md, section 3).
      kind = Self.kindByVocabularyEvidence(vocabulary.lazy.map(\.0))
    } else if byteLevelMarker { kind = .byteLevel }
    else if sentencePieceMarker { kind = .sentencePiece }
    else { throw Self.unsupported("its tokenizer is neither byte-level BPE nor SentencePiece") }
    let size = (vocabulary.map(\.1).max() ?? -1) + 1
    guard size > 0, size <= 1 << 21 else { throw Self.unsupported("its vocabulary size is out of range") }
    var bytes = [[UInt8]?](repeating: nil, count: size)
    let decoder = kind == .byteLevel ? Self.byteLevelDecoder : [:]
    for (token, id) in vocabulary where id >= 0 && !added.contains(id) {
      bytes[id] = kind == .byteLevel ? Self.byteLevel(token, decoder) : Self.sentencePiece(token)
    }
    var markers = false
    var mistralArgs = false
    var gemma4Quote = false
    var gemmaEscape = false
    var kimiK2Args = false
    var ids: [String: Int] = [:]
    for entry in root["added_tokens"] as? [[String: Any]] ?? [] {
      if let content = entry["content"] as? String, let id = (entry["id"] as? NSNumber)?.intValue { ids[content] = id }
    }
    var reservedBindings: [(id: Int, byte: UInt8)] = []
    if Self.structuralMarkerTexts.allSatisfy({ (ids[$0] ?? -1) >= 0 && ids[$0]! < 1 << 21 }) {
      for (text, byte) in zip(Self.structuralMarkerTexts, Self.structuralMarkerBytes) {
        reservedBindings.append((ids[text]!, byte))
      }
      markers = true
    }
    if let id = ids[Self.mistralArgsMarkerText], id >= 0, id < 1 << 21 {
      reservedBindings.append((id, Self.mistralArgsMarkerByte))
      mistralArgs = true
    }
    if let id = ids[Self.gemma4QuoteMarkerText], id >= 0, id < 1 << 21 {
      reservedBindings.append((id, Self.gemma4QuoteMarkerByte))
      gemma4Quote = true
    }
    if let id = ids[Self.gemmaEscapeMarkerText], id >= 0, id < 1 << 21 {
      reservedBindings.append((id, Self.gemmaEscapeMarkerByte))
      gemmaEscape = true
    }
    if let id = ids[Self.kimiK2ArgsMarkerText], id >= 0, id < 1 << 21 {
      reservedBindings.append((id, Self.kimiK2ArgsMarkerByte))
      kimiK2Args = true
    }
    if !reservedBindings.isEmpty {
      let last = reservedBindings.map(\.id).max() ?? 0
      if last >= bytes.count { bytes += [[UInt8]?](repeating: nil, count: last + 1 - bytes.count) }
      // No valid UTF-8 text holds bytes >= 0xF8, so tokens that do (raw byte pieces) are cleared.
      for index in bytes.indices where bytes[index]?.contains(where: { $0 >= 0xF8 }) == true { bytes[index] = nil }
      for binding in reservedBindings { bytes[binding.id] = [binding.byte] }
    }
    self.init(
      kind: kind,
      tokenBytes: bytes,
      structuralMarkers: markers,
      mistralArgsMarker: mistralArgs,
      gemma4QuoteMarker: gemma4Quote,
      gemmaEscapeMarker: gemmaEscape,
      kimiK2ArgsMarker: kimiK2Args
    )
  }

  /// SentencePiece when `▁`-prefixed pieces outnumber byte-level `Ġ`-prefixed pieces.
  static func kindByVocabularyEvidence<S: Sequence>(_ pieces: S) -> Kind where S.Element == String {
    var sentencePiece = 0, byteLevel = 0
    for piece in pieces {
      if piece.hasPrefix("\u{2581}") { sentencePiece += 1 } else if piece.hasPrefix("\u{0120}") { byteLevel += 1 }
    }
    return sentencePiece > byteLevel ? .sentencePiece : .byteLevel
  }

  init(
    kind: Kind,
    tokenBytes: [[UInt8]?],
    structuralMarkers: Bool = false,
    mistralArgsMarker: Bool = false,
    gemma4QuoteMarker: Bool = false,
    gemmaEscapeMarker: Bool = false,
    kimiK2ArgsMarker: Bool = false
  ) {
    self.kind = kind
    hasStructuralMarkers = structuralMarkers
    hasMistralArgsMarker = mistralArgsMarker
    hasGemma4QuoteMarker = gemma4QuoteMarker
    hasGemmaEscapeMarker = gemmaEscapeMarker
    hasKimiK2ArgsMarker = kimiK2ArgsMarker
    self.tokenBytes = tokenBytes
    count = tokenBytes.count
    trie = Trie(tokenBytes.enumerated().map { ($0.offset, $0.element) })
    // Classify each token by running it through a string with a length bound large enough to count.
    let probe = StructuredOutputMatcher(schema: Self.probeSchema)
    let inString = probe.advance(probe.initial, byte: 0x22)!
    var plain: [(id: Int32, characters: Int32)] = []
    var special: [(Int, [UInt8]?)] = []
    for (id, value) in tokenBytes.enumerated() {
      guard let value, !value.isEmpty else { continue }
      if let after = probe.advance(inString, bytes: value), after.paths.count == 1,
        case .string(_, let count, 0, _, 0, _) = after.paths[0].last {
        plain.append((Int32(id), count))
      } else {
        special.append((id, value))
      }
    }
    self.plain = plain.sorted { $0.characters < $1.characters }
    var table = [Int32](repeating: .max, count: tokenBytes.count)
    for entry in plain { table[Int(entry.id)] = entry.characters }
    plainCharacters = table
    self.special = Trie(special)
  }

  static let probeSchema = try! StructuredSchema(json: Data(#"{"type":"string","maxLength":1000000}"#.utf8))

  /// A byte trie of token ids, flattened: node n's children are
  /// children[childStart[n] ..< childStart[n + 1]], sorted by byte; tokens ending at node n are
  /// ending[endStart[n] ..< endStart[n + 1]].
  struct Trie: Sendable {
    let childStart: [Int32]
    let childBytes: [UInt8]
    let childNodes: [Int32]
    let endStart: [Int32]
    let ending: [Int32]

    init(_ tokens: [(Int, [UInt8]?)]) {
      var children: [[UInt8: Int32]] = [[:]]
      var ends: [[Int32]] = [[]]
      for (id, value) in tokens {
        guard let value, !value.isEmpty else { continue }
        var node = 0
        for byte in value {
          if let next = children[node][byte] { node = Int(next) }
          else {
            children.append([:]); ends.append([])
            let created = Int32(children.count - 1)
            children[node][byte] = created
            node = Int(created)
          }
        }
        ends[node].append(Int32(id))
      }
      var childStart: [Int32] = [0], childBytes: [UInt8] = [], childNodes: [Int32] = []
      var endStart: [Int32] = [0], ending: [Int32] = []
      childBytes.reserveCapacity(children.count); childNodes.reserveCapacity(children.count)
      for node in children.indices {
        for (byte, child) in children[node].sorted(by: { $0.key < $1.key }) { childBytes.append(byte); childNodes.append(child) }
        childStart.append(Int32(childBytes.count))
        ending.append(contentsOf: ends[node])
        endStart.append(Int32(ending.count))
      }
      self.childStart = childStart; self.childBytes = childBytes; self.childNodes = childNodes
      self.endStart = endStart; self.ending = ending
    }

    var nodes: Int { childStart.count - 1 }

    /// Appends the token ids whose bytes keep `state` alive, walking the trie once.
    func walk<M: TokenByteMatcher>(_ matcher: M, _ state: M.State, into allowed: inout [Int32]) {
      // Iterative depth-first walk; each entry owns the state after its node's bytes.
      var stack: [(node: Int32, state: M.State)] = [(0, state)]
      while let (node, current) = stack.popLast() {
        let from = Int(childStart[Int(node)]), to = Int(childStart[Int(node) + 1])
        for index in from..<to {
          guard let next = matcher.advance(current, byte: childBytes[index]) else { continue }
          let child = Int(childNodes[index])
          allowed.append(contentsOf: ending[Int(endStart[child])..<Int(endStart[child + 1])])
          if childStart[child + 1] > childStart[child] { stack.append((Int32(child), next)) }
        }
      }
    }
  }

  var trieNodes: Int { trie.nodes }

  /// The token ids whose bytes keep `state` alive.
  func allowedTokens<M: TokenByteMatcher>(_ matcher: M, _ state: M.State) -> [Int32] {
    var allowed: [Int32] = []
    if let budget = matcher.plainStringBudget(state) {
      // Inside a string: plain tokens fit when their characters fit the length bound.
      var low = 0, high = plain.count
      while low < high {
        let middle = (low + high) / 2
        if Int(plain[middle].characters) <= budget { low = middle + 1 } else { high = middle }
      }
      allowed.reserveCapacity(low)
      for index in 0..<low { allowed.append(plain[index].id) }
      special.walk(matcher, state, into: &allowed)
    } else {
      trie.walk(matcher, state, into: &allowed)
    }
    return allowed
  }

  /// Characters each token adds inside a string when it is only string content, `Int32.max` for
  /// every other id: inside a string the plain part of the allowed set is the ids at or under the
  /// budget (specs/orvlet-engine-structured-output.md, "Mask cost").
  let plainCharacters: [Int32]

  /// Inside a string (`plainStringBudget` is not nil): the allowed ids that are not plain string
  /// content (closing quotes, escapes, partial characters), cached per schema and state.
  func specialAllowedTokens<M: TokenByteMatcher>(schemaKey: String, _ matcher: M, _ typedState: M.State) -> [Int32] {
    let key = "special\u{0}" + schemaKey
    let state = AnyHashable(typedState)
    lock.lock()
    if let hit = caches[key]?[state] { lock.unlock(); return hit }
    lock.unlock()
    var allowed: [Int32] = []
    special.walk(matcher, typedState, into: &allowed)
    lock.lock()
    defer { lock.unlock() }
    if caches[key] == nil {
      cacheOrder.append(key)
      if cacheOrder.count > Self.maximumCachedSchemas * 2 {
        let oldest = cacheOrder.removeFirst()
        caches[oldest] = nil; cachedTokenIDs[oldest] = nil
      }
      caches[key] = [:]
    }
    if caches[key]!.count >= Self.maximumCachedStates { caches[key]!.removeAll(keepingCapacity: true); cachedTokenIDs[key] = 0 }
    caches[key]![state] = allowed
    cachedTokenIDs[key, default: 0] += allowed.count
    return allowed
  }

  /// `allowedTokens`, cached per schema and state.
  func allowedTokens<M: TokenByteMatcher>(schemaKey: String, _ matcher: M, _ typedState: M.State) -> [Int32] {
    let state = AnyHashable(typedState)
    lock.lock()
    if let hit = caches[schemaKey]?[state] { lock.unlock(); return hit }
    lock.unlock()
    let computed = allowedTokens(matcher, typedState)
    lock.lock()
    defer { lock.unlock() }
    if caches[schemaKey] == nil {
      cacheOrder.append(schemaKey)
      if cacheOrder.count > Self.maximumCachedSchemas {
        let oldest = cacheOrder.removeFirst()
        caches[oldest] = nil; cachedTokenIDs[oldest] = nil
      }
      caches[schemaKey] = [:]
    }
    if caches[schemaKey]!.count >= Self.maximumCachedStates { caches[schemaKey]!.removeAll(keepingCapacity: true); cachedTokenIDs[schemaKey] = 0 }
    // Over the id budget, the other schemas' lists go first, then this schema's.
    var total = cachedTokenIDs.values.reduce(0, +)
    for key in cacheOrder where key != schemaKey && total + computed.count > Self.maximumCachedTokenIDs {
      total -= cachedTokenIDs[key] ?? 0
      caches[key] = [:]; cachedTokenIDs[key] = 0
    }
    if total + computed.count > Self.maximumCachedTokenIDs { caches[schemaKey]!.removeAll(keepingCapacity: true); cachedTokenIDs[schemaKey] = 0 }
    guard computed.count <= Self.maximumCachedTokenIDs else { return computed }
    caches[schemaKey]![state] = computed
    cachedTokenIDs[schemaKey, default: 0] += computed.count
    return computed
  }

  // MARK: Token byte forms

  /// GPT-2's printable alphabet for bytes (`bytes_to_unicode`), inverted.
  static let byteLevelDecoder: [Unicode.Scalar: UInt8] = {
    var printable = Array(33...126) + Array(161...172) + Array(174...255)
    var scalars = printable
    var extra = 0
    for byte in 0...255 where !printable.contains(byte) {
      printable.append(byte); scalars.append(256 + extra); extra += 1
    }
    var map: [Unicode.Scalar: UInt8] = [:]
    for (byte, scalar) in zip(printable, scalars) { map[Unicode.Scalar(UInt32(scalar))!] = UInt8(byte) }
    return map
  }()

  static func byteLevel(_ token: String, _ decoder: [Unicode.Scalar: UInt8]) -> [UInt8]? {
    var bytes: [UInt8] = []
    bytes.reserveCapacity(token.unicodeScalars.count)
    for scalar in token.unicodeScalars {
      guard let byte = decoder[scalar] else { return nil }
      bytes.append(byte)
    }
    return bytes
  }

  static func sentencePiece(_ token: String) -> [UInt8]? {
    let utf8 = Array(token.utf8)
    // Byte fallback pieces: <0xNN>.
    if utf8.count == 6, token.hasPrefix("<0x"), token.hasSuffix(">"), let byte = UInt8(token.dropFirst(3).dropLast(), radix: 16) {
      return [byte]
    }
    return Array(token.replacingOccurrences(of: "\u{2581}", with: " ").utf8)
  }

  static func unsupported(_ reason: String) -> LocalAPIInputError {
    .invalid("Structured output is not available for this model: \(reason).")
  }
}
