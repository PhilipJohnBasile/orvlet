// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Pure-Swift slow byte-level BPE tokenizer matching `tokenization_dream.py` (`DreamTokenizer`,
// Qwen2 byte-level BPE with `vocab.json` + `merges.txt` + `tokenizer_config.json`, without a fast
// `tokenizer.json`) for DiffuCoder-7B checkpoints (specs/orvlet-engine-dream-diffusion-row-2988.md).

import Foundation
import Jinja
import Tokenizers

final class NativeDreamByteBPETokenizer: Tokenizers.Tokenizer, @unchecked Sendable {
  private struct AddedTokenEntry {
    let id: Int
    let content: String
    let special: Bool
    let lstrip: Bool
    let rstrip: Bool
  }

  private struct MergePair: Hashable {
    let first: String
    let second: String
  }

  /// Exact Qwen2 / Dream pre-tokenization pattern from `tokenization_dream.py` (`PRETOKENIZE_REGEX`).
  private static let pretokenizeRegex = try! NSRegularExpression(
    pattern: #"(?i:'s|'t|'re|'ve|'m|'ll|'d)|[^\r\n\p{L}\p{N}]?\p{L}+|\p{N}| ?[^\s\p{L}\p{N}]+[\r\n]*|\s*[\r\n]+|\s+(?!\S)|\s+"#
  )

  /// Reversible GPT-2 byte-to-Unicode lookup tables (`bytes_to_unicode` in `tokenization_dream.py`).
  private static let byteToUnicode: [String] = {
    var bs: [Int] = Array(33...126) + Array(161...172) + Array(174...255)
    var cs = bs
    var n = 0
    for b in 0..<256 where !bs.contains(b) {
      bs.append(b)
      cs.append(256 + n)
      n += 1
    }
    var table = [String](repeating: "", count: 256)
    for (b, c) in zip(bs, cs) {
      table[b] = String(UnicodeScalar(c)!)
    }
    return table
  }()

  private static let unicodeToByte: [UnicodeScalar: UInt8] = {
    var table: [UnicodeScalar: UInt8] = Dictionary(minimumCapacity: 256)
    for (byte, text) in byteToUnicode.enumerated() {
      if let scalar = text.unicodeScalars.first {
        table[scalar] = UInt8(byte)
      }
    }
    return table
  }()

  private let idToTokenTable: [Int: String]
  private let tokenToIdTable: [String: Int]
  private let bpeRanks: [MergePair: Int]
  private let addedTokensSorted: [AddedTokenEntry]
  private let addedTokenById: [Int: AddedTokenEntry]
  private let specialTokenIds: Set<Int>

  let bosToken: String?
  let bosTokenId: Int?
  let eosToken: String?
  let eosTokenId: Int?
  let unknownToken: String?
  let unknownTokenId: Int?
  let maskToken: String?
  let maskTokenId: Int?

  private let defaultTemplate: String?
  private let namedTemplates: [String: String]
  private let specialTemplateContext: [String: Jinja.Value]
  private let modelMaxLength: Int?

  private let bpeCacheLock = NSLock()
  private var bpeCache: [String: [String]] = [:]
  private let templateCacheLock = NSLock()
  private var compiledTemplates: [String: Template] = [:]

  var hasChatTemplate: Bool { defaultTemplate != nil || !namedTemplates.isEmpty }

  /// True when `directory` ships Dream slow byte-level BPE files (`vocab.json` + `merges.txt` +
  /// `tokenizer_config.json`) without a fast `tokenizer.json`.
  static func isEligible(directory: URL) -> Bool {
    let fm = FileManager.default
    guard !fm.fileExists(atPath: directory.appendingPathComponent("tokenizer.json").path),
      HubModelFiles.nonemptyFile(directory.appendingPathComponent("vocab.json")),
      HubModelFiles.nonemptyFile(directory.appendingPathComponent("merges.txt")),
      let tokConfig = HubModelFiles.json(directory.appendingPathComponent("tokenizer_config.json"))
    else { return false }
    if (tokConfig["tokenizer_class"] as? String) == "DreamTokenizer" {
      return true
    }
    if let modelConfig = HubModelFiles.json(directory.appendingPathComponent("config.json")),
      NativeDreamDiffusionContract.isDreamModelType(modelConfig["model_type"] as? String) {
      return true
    }
    return false
  }

  init(directory: URL) throws {
    let vocabURL = directory.appendingPathComponent("vocab.json")
    let mergesURL = directory.appendingPathComponent("merges.txt")
    let vocabData = try Data(contentsOf: vocabURL)
    guard vocabData.count <= 128 * 1024 * 1024,
      let rawVocab = try JSONSerialization.jsonObject(with: vocabData) as? [String: NSNumber],
      !rawVocab.isEmpty
    else {
      throw Tokenizers.TokenizerError.malformedVocab
    }

    var idToToken: [Int: String] = Dictionary(minimumCapacity: rawVocab.count + 64)
    var tokenToId: [String: Int] = Dictionary(minimumCapacity: rawVocab.count + 64)
    for (token, number) in rawVocab {
      let id = number.intValue
      idToToken[id] = token
      tokenToId[token] = id
    }

    let mergesText = try String(contentsOf: mergesURL, encoding: .utf8)
    var ranks: [MergePair: Int] = [:]
    var nextRank = 0
    mergesText.enumerateLines { line, _ in
      guard !line.isEmpty, !line.hasPrefix("#") else { return }
      let parts = line.split(separator: " ", maxSplits: 2, omittingEmptySubsequences: false)
      guard parts.count == 2 else { return }
      let pair = MergePair(first: String(parts[0]), second: String(parts[1]))
      if ranks[pair] == nil {
        ranks[pair] = nextRank
        nextRank += 1
      }
    }

    let configJSON = HubModelFiles.json(directory.appendingPathComponent("tokenizer_config.json")) ?? [:]
    let addedJSON = HubModelFiles.json(directory.appendingPathComponent("added_tokens.json")) ?? [:]

    var addedById: [Int: AddedTokenEntry] = [:]
    var specialIds = Set<Int>()
    if let decoder = configJSON["added_tokens_decoder"] as? [String: [String: Any]] {
      for (key, value) in decoder {
        guard let id = Int(key), let content = value["content"] as? String, !content.isEmpty else { continue }
        let special = value["special"] as? Bool ?? false
        let lstrip = value["lstrip"] as? Bool ?? false
        let rstrip = value["rstrip"] as? Bool ?? false
        let entry = AddedTokenEntry(id: id, content: content, special: special, lstrip: lstrip, rstrip: rstrip)
        addedById[id] = entry
        idToToken[id] = content
        tokenToId[content] = id
        if special { specialIds.insert(id) }
      }
    }
    for (content, rawId) in addedJSON {
      guard !content.isEmpty, let number = rawId as? NSNumber else { continue }
      let id = number.intValue
      if addedById[id] == nil {
        let entry = AddedTokenEntry(id: id, content: content, special: false, lstrip: false, rstrip: false)
        addedById[id] = entry
      }
      idToToken[id] = content
      tokenToId[content] = id
    }

    let addedSorted = addedById.values.sorted { lhs, rhs in
      if lhs.content.utf8.count != rhs.content.utf8.count {
        return lhs.content.utf8.count > rhs.content.utf8.count
      }
      return lhs.id < rhs.id
    }

    let bosStr = Self.configTokenString(configJSON["bos_token"])
    let eosStr = Self.configTokenString(configJSON["eos_token"])
    let unkStr = Self.configTokenString(configJSON["unk_token"])
    let maskStr = Self.configTokenString(configJSON["mask_token"])

    self.bosToken = bosStr
    self.bosTokenId = bosStr.flatMap { tokenToId[$0] }
    self.eosToken = eosStr
    self.eosTokenId = eosStr.flatMap { tokenToId[$0] }
    self.unknownToken = unkStr
    self.unknownTokenId = unkStr.flatMap { tokenToId[$0] }
    self.maskToken = maskStr
    self.maskTokenId = maskStr.flatMap { tokenToId[$0] }

    self.idToTokenTable = idToToken
    self.tokenToIdTable = tokenToId
    self.bpeRanks = ranks
    self.addedTokensSorted = addedSorted
    self.addedTokenById = addedById
    self.specialTokenIds = specialIds

    let installed = NativeModelLoadConfiguration.installedTemplateSources(directory)
    self.defaultTemplate = installed.default
    var named: [String: String] = [:]
    if let d = installed.default { named["default"] = d }
    if let t = installed.tool_use { named["tool_use"] = t }
    if let array = configJSON["chat_template"] as? [[String: Any]] {
      for item in array {
        if let name = item["name"] as? String, let tpl = item["template"] as? String {
          named[name] = tpl
        }
      }
    }
    self.namedTemplates = named
    self.specialTemplateContext = NativeMLXTokenizerLoader.specialTokenContext(directory: directory)
    if let maxLen = configJSON["model_max_length"] as? NSNumber, maxLen.doubleValue <= Double(Int.max / 2) {
      self.modelMaxLength = maxLen.intValue
    } else {
      self.modelMaxLength = nil
    }
  }

  // MARK: - Tokenizers.Tokenizer

  func tokenize(text: String) -> [String] {
    encode(text: text, addSpecialTokens: false).compactMap { idToTokenTable[$0] }
  }

  func encode(text: String) -> [Int] {
    encode(text: text, addSpecialTokens: true)
  }

  func encode(text: String, addSpecialTokens: Bool) -> [Int] {
    guard !text.isEmpty else { return [] }
    var ids: [Int] = []
    for segment in splitByAddedTokens(text) {
      if let addedId = segment.addedId {
        ids.append(addedId)
      } else if !segment.text.isEmpty {
        ids.append(contentsOf: encodeOrdinary(segment.text))
      }
    }
    return ids
  }

  func decode(tokens: [Int], skipSpecialTokens: Bool) -> String {
    var output = ""
    var pendingBytes: [UInt8] = []

    func flushBytes() {
      guard !pendingBytes.isEmpty else { return }
      output.append(String(decoding: pendingBytes, as: UTF8.self))
      pendingBytes.removeAll(keepingCapacity: true)
    }

    for id in tokens {
      if skipSpecialTokens, specialTokenIds.contains(id) {
        continue
      }
      if let added = addedTokenById[id] {
        flushBytes()
        output.append(added.content)
        continue
      }
      guard let piece = idToTokenTable[id] else { continue }
      for scalar in piece.unicodeScalars {
        if let byte = Self.unicodeToByte[scalar] {
          pendingBytes.append(byte)
        } else {
          flushBytes()
          output.unicodeScalars.append(scalar)
        }
      }
    }
    flushBytes()
    return output
  }

  func convertTokenToId(_ token: String) -> Int? { tokenToIdTable[token] }
  func convertIdToToken(_ id: Int) -> String? { idToTokenTable[id] }

  func applyChatTemplate(messages: [Message]) throws -> [Int] {
    try applyChatTemplate(
      messages: messages, chatTemplate: nil, addGenerationPrompt: true,
      truncation: false, maxLength: nil, tools: nil, additionalContext: nil)
  }

  func applyChatTemplate(messages: [Message], tools: [ToolSpec]?) throws -> [Int] {
    try applyChatTemplate(
      messages: messages, chatTemplate: nil, addGenerationPrompt: true,
      truncation: false, maxLength: nil, tools: tools, additionalContext: nil)
  }

  func applyChatTemplate(
    messages: [Message], tools: [ToolSpec]?, additionalContext: [String: any Sendable]?
  ) throws -> [Int] {
    try applyChatTemplate(
      messages: messages, chatTemplate: nil, addGenerationPrompt: true,
      truncation: false, maxLength: nil, tools: tools, additionalContext: additionalContext)
  }

  func applyChatTemplate(messages: [Message], chatTemplate: ChatTemplateArgument) throws -> [Int] {
    try applyChatTemplate(
      messages: messages, chatTemplate: chatTemplate, addGenerationPrompt: true,
      truncation: false, maxLength: nil, tools: nil, additionalContext: nil)
  }

  func applyChatTemplate(messages: [Message], chatTemplate: String) throws -> [Int] {
    try applyChatTemplate(
      messages: messages, chatTemplate: .literal(chatTemplate), addGenerationPrompt: true,
      truncation: false, maxLength: nil, tools: nil, additionalContext: nil)
  }

  func applyChatTemplate(
    messages: [Message],
    chatTemplate: ChatTemplateArgument?,
    addGenerationPrompt: Bool,
    truncation: Bool,
    maxLength: Int?,
    tools: [ToolSpec]?
  ) throws -> [Int] {
    try applyChatTemplate(
      messages: messages, chatTemplate: chatTemplate, addGenerationPrompt: addGenerationPrompt,
      truncation: truncation, maxLength: maxLength, tools: tools, additionalContext: nil)
  }

  func applyChatTemplate(
    messages: [Message],
    chatTemplate: ChatTemplateArgument?,
    addGenerationPrompt: Bool,
    truncation: Bool,
    maxLength: Int?,
    tools: [ToolSpec]?,
    additionalContext: [String: any Sendable]?
  ) throws -> [Int] {
    let selected: String?
    switch chatTemplate {
    case .literal(let literal):
      selected = literal
    case .name(let name):
      guard let matched = namedTemplates[name] else {
        throw Tokenizers.TokenizerError.chatTemplate("No chat template named \"\(name)\" was found in the tokenizer config")
      }
      selected = matched
    case nil:
      if let tools, !tools.isEmpty, let toolUse = namedTemplates["tool_use"] {
        selected = toolUse
      } else {
        selected = defaultTemplate ?? namedTemplates["default"]
      }
    }
    guard let templateSource = selected else {
      throw Tokenizers.TokenizerError.missingChatTemplate
    }
    let compiled = try compiledTemplate(for: templateSource)
    var context: [String: Jinja.Value] = [
      "messages": try .array(messages.map { try Jinja.Value(any: $0) }),
      "add_generation_prompt": .boolean(addGenerationPrompt),
    ]
    if let tools {
      context["tools"] = try .array(tools.map { try Jinja.Value(any: $0) })
    }
    if let additionalContext {
      for (key, value) in additionalContext {
        context[key] = try Jinja.Value(any: value)
      }
    }
    for (key, value) in specialTemplateContext {
      context[key] = value
    }
    let rendered = try compiled.render(context)
    var ids = encode(text: rendered, addSpecialTokens: false)
    var limit = maxLength ?? ids.count
    if let modelMaxLength { limit = min(limit, modelMaxLength) }
    if truncation, ids.count > limit {
      ids = Array(ids.prefix(limit))
    }
    return ids
  }

  private func compiledTemplate(for source: String) throws -> Template {
    templateCacheLock.lock()
    if let cached = compiledTemplates[source] {
      templateCacheLock.unlock()
      return cached
    }
    templateCacheLock.unlock()
    let compiled = try Template(source, with: .init(lstripBlocks: true, trimBlocks: true))
    templateCacheLock.lock()
    defer { templateCacheLock.unlock() }
    if let cached = compiledTemplates[source] { return cached }
    compiledTemplates[source] = compiled
    return compiled
  }

  // MARK: - Added-token splitting & Byte-level BPE

  private struct TextSegment {
    let text: String
    let addedId: Int?
  }

  private func splitByAddedTokens(_ text: String) -> [TextSegment] {
    guard !text.isEmpty else { return [] }
    guard !addedTokensSorted.isEmpty else { return [TextSegment(text: text, addedId: nil)] }

    let bytes = Array(text.utf8)
    let count = bytes.count
    var byFirstByte: [UInt8: [(bytes: [UInt8], entry: AddedTokenEntry)]] = [:]
    for entry in addedTokensSorted {
      let tokenBytes = Array(entry.content.utf8)
      guard let first = tokenBytes.first else { continue }
      byFirstByte[first, default: []].append((tokenBytes, entry))
    }

    var segments: [TextSegment] = []
    var cursor = 0
    var plainStart = 0

    while cursor < count {
      if let candidates = byFirstByte[bytes[cursor]] {
        var matched: (len: Int, entry: AddedTokenEntry)?
        for candidate in candidates {
          let len = candidate.bytes.count
          if cursor + len <= count && bytes[cursor..<(cursor + len)].elementsEqual(candidate.bytes) {
            matched = (len, candidate.entry)
            break
          }
        }
        if let matched {
          var plainEnd = cursor
          if matched.entry.lstrip {
            while plainEnd > plainStart && Self.isASCIIWhitespace(bytes[plainEnd - 1]) {
              plainEnd -= 1
            }
          }
          if plainEnd > plainStart {
            segments.append(TextSegment(
              text: String(decoding: bytes[plainStart..<plainEnd], as: UTF8.self),
              addedId: nil))
          }
          segments.append(TextSegment(text: matched.entry.content, addedId: matched.entry.id))
          cursor += matched.len
          if matched.entry.rstrip {
            while cursor < count && Self.isASCIIWhitespace(bytes[cursor]) {
              cursor += 1
            }
          }
          plainStart = cursor
          continue
        }
      }
      cursor += 1
    }
    if plainStart < count {
      segments.append(TextSegment(
        text: String(decoding: bytes[plainStart..<count], as: UTF8.self),
        addedId: nil))
    }
    return segments
  }

  private static func isASCIIWhitespace(_ byte: UInt8) -> Bool {
    byte == 0x20 || byte == 0x09 || byte == 0x0A || byte == 0x0D
  }

  private func encodeOrdinary(_ text: String) -> [Int] {
    // Matches `DreamTokenizer._tokenize`: Unicode NFC normalization followed by Qwen2 regex split
    // and GPT-2 byte-level BPE merges.
    let normalized = text.precomposedStringWithCanonicalMapping
    let nsRange = NSRange(normalized.startIndex..., in: normalized)
    let matches = Self.pretokenizeRegex.matches(in: normalized, options: [], range: nsRange)
    var ids: [Int] = []
    ids.reserveCapacity(matches.count * 2)
    for match in matches {
      guard let range = Range(match.range, in: normalized) else { continue }
      let chunk = String(normalized[range])
      var encoded = ""
      encoded.reserveCapacity(chunk.utf8.count)
      for byte in chunk.utf8 {
        encoded.append(Self.byteToUnicode[Int(byte)])
      }
      for piece in bpe(encoded) {
        if let id = tokenToIdTable[piece] {
          ids.append(id)
        } else if let unk = unknownTokenId {
          ids.append(unk)
        }
      }
    }
    return ids
  }

  /// Exact port of `DreamTokenizer.bpe(self, token)` from `tokenization_dream.py`.
  private func bpe(_ token: String) -> [String] {
    bpeCacheLock.lock()
    if let cached = bpeCache[token] {
      bpeCacheLock.unlock()
      return cached
    }
    bpeCacheLock.unlock()

    var word = token.unicodeScalars.map { String($0) }
    guard word.count > 1 else { return word }

    while word.count > 1 {
      var bestPair: MergePair?
      var bestRank = Int.max
      for i in 0..<(word.count - 1) {
        let pair = MergePair(first: word[i], second: word[i + 1])
        if let rank = bpeRanks[pair], rank < bestRank {
          bestRank = rank
          bestPair = pair
        }
      }
      guard let bigram = bestPair else { break }
      var nextWord: [String] = []
      nextWord.reserveCapacity(word.count)
      var i = 0
      while i < word.count {
        if i < word.count - 1 && word[i] == bigram.first && word[i + 1] == bigram.second {
          nextWord.append(bigram.first + bigram.second)
          i += 2
        } else {
          nextWord.append(word[i])
          i += 1
        }
      }
      word = nextWord
    }

    bpeCacheLock.lock()
    if bpeCache.count >= 65_536 {
      bpeCache.removeAll(keepingCapacity: true)
    }
    bpeCache[token] = word
    bpeCacheLock.unlock()
    return word
  }

  private static func configTokenString(_ raw: Any?) -> String? {
    guard let raw, !(raw is NSNull) else { return nil }
    if let text = raw as? String { return text }
    if let dict = raw as? [String: Any], let content = dict["content"] as? String { return content }
    return nil
  }
}
