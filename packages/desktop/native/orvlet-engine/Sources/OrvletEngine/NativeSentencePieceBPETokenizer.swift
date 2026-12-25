// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import Jinja
import Tokenizers

/// Pure-Swift SentencePiece BPE tokenizer (`tokenizer.model` + `tokenizer_config.json`) for
/// checkpoints such as `IQuest-Coder-V1-40B-Loop-Instruct` that ship a SentencePiece BPE binary
/// protobuf without a fast `tokenizer.json` conversion (row 2987).
///
/// Supports SentencePiece `ModelProto` with `model_type == BPE (2)`, byte fallback (`<0x00>`..`<0xFF>`),
/// Metaspace `▁` (`add_dummy_prefix`, `escape_whitespaces`, identity normalizer), and longest-first
/// `added_tokens_decoder` matching from `tokenizer_config.json`.
final class NativeSentencePieceBPETokenizer: Tokenizers.Tokenizer, @unchecked Sendable {
  private struct PieceEntry {
    let piece: String
    let score: Float
    let type: Int // 1=NORMAL, 2=UNKNOWN, 3=CONTROL, 4=USER_DEFINED, 5=UNUSED, 6=BYTE
  }

  private struct AddedTokenEntry {
    let id: Int
    let content: String
    let special: Bool
    let lstrip: Bool
    let rstrip: Bool
  }

  private struct ModelProto {
    var pieces: [PieceEntry] = []
    var modelType: Int = 1 // 1=UNIGRAM, 2=BPE, 3=WORD, 4=CHAR
    var byteFallback: Bool = false
    var unkId: Int = 0
    var bosId: Int = 1
    var eosId: Int = 2
    var normalizerName: String = ""
    var precompiledCharsmapEmpty: Bool = true
    var addDummyPrefix: Bool = true
    var removeExtraWhitespaces: Bool = true
    var escapeWhitespaces: Bool = true
  }

  private let idToTokenTable: [Int: String]
  private let tokenToIdTable: [String: Int]
  private let normalVocab: [String: (id: Int, score: Float)]
  private let byteTokenIds: [Int?] // 256 entries
  private let byteIdToValue: [Int: UInt8]
  private let userDefinedPieces: [(bytes: [UInt8], id: Int)]
  private let addedTokensSorted: [AddedTokenEntry]
  private let addedTokenByContent: [String: AddedTokenEntry]
  private let specialTokenIds: Set<Int>

  private let byteFallback: Bool
  private let addDummyPrefix: Bool
  private let removeExtraWhitespaces: Bool
  private let escapeWhitespaces: Bool
  private let addBosToken: Bool
  private let addEosToken: Bool

  let bosToken: String?
  let bosTokenId: Int?
  let eosToken: String?
  let eosTokenId: Int?
  let unknownToken: String?
  let unknownTokenId: Int?

  private let defaultTemplate: String?
  private let namedTemplates: [String: String]
  private let specialTemplateContext: [String: Jinja.Value]
  private let modelMaxLength: Int?
  private let templateCacheLock = NSLock()
  private var compiledTemplates: [String: Template] = [:]

  var hasChatTemplate: Bool { defaultTemplate != nil || !namedTemplates.isEmpty }

  init(directory: URL) throws {
    let modelURL = directory.appendingPathComponent("tokenizer.model")
    let modelData = try Data(contentsOf: modelURL)
    let proto = try Self.parseModelProto(modelData)

    guard proto.modelType == 2 else {
      throw CoreFailure(code: "invalid_input",
        message: "This SentencePiece tokenizer.model uses model_type=\(proto.modelType); only SentencePiece BPE (model_type=2) is implemented by this native loader.")
    }
    guard proto.precompiledCharsmapEmpty, proto.normalizerName.isEmpty || proto.normalizerName == "identity" else {
      throw CoreFailure(code: "invalid_input",
        message: "This SentencePiece tokenizer.model requires a precompiled normalizer ('\(proto.normalizerName)') that needs a dedicated normalizer adapter.")
    }
    guard proto.pieces.count >= 2 else {
      throw Tokenizers.TokenizerError.malformedVocab
    }

    let configJSON = HubModelFiles.json(directory.appendingPathComponent("tokenizer_config.json")) ?? [:]

    var idToToken: [Int: String] = Dictionary(minimumCapacity: proto.pieces.count + 64)
    var tokenToId: [String: Int] = Dictionary(minimumCapacity: proto.pieces.count + 64)
    var normalVocab: [String: (id: Int, score: Float)] = Dictionary(minimumCapacity: proto.pieces.count)
    var byteIds = Array<Int?>(repeating: nil, count: 256)
    var byteIdToVal: [Int: UInt8] = [:]
    var userDefined: [(bytes: [UInt8], id: Int)] = []
    var specialIds = Set<Int>()

    for (id, entry) in proto.pieces.enumerated() {
      idToToken[id] = entry.piece
      if tokenToId[entry.piece] == nil {
        tokenToId[entry.piece] = id
      }
      switch entry.type {
      case 1: // NORMAL
        normalVocab[entry.piece] = (id, entry.score)
      case 2, 3: // UNKNOWN, CONTROL
        specialIds.insert(id)
      case 4: // USER_DEFINED
        normalVocab[entry.piece] = (id, entry.score)
        if !entry.piece.isEmpty {
          userDefined.append((Array(entry.piece.utf8), id))
        }
      case 6: // BYTE (<0xXX>)
        if let byteVal = Self.parseByteToken(entry.piece) {
          byteIds[Int(byteVal)] = id
          byteIdToVal[id] = byteVal
        }
      default:
        break
      }
    }
    userDefined.sort { $0.bytes.count > $1.bytes.count }

    var addedEntries: [AddedTokenEntry] = []
    var addedByContent: [String: AddedTokenEntry] = [:]
    if let decoder = configJSON["added_tokens_decoder"] as? [String: [String: Any]] {
      for (key, value) in decoder {
        guard let id = Int(key), let content = value["content"] as? String, !content.isEmpty else { continue }
        let special = value["special"] as? Bool ?? false
        let lstrip = value["lstrip"] as? Bool ?? false
        let rstrip = value["rstrip"] as? Bool ?? false
        let entry = AddedTokenEntry(id: id, content: content, special: special, lstrip: lstrip, rstrip: rstrip)
        addedEntries.append(entry)
        addedByContent[content] = entry
        idToToken[id] = content
        tokenToId[content] = id
        if special { specialIds.insert(id) }
      }
    }
    addedEntries.sort {
      if $0.content.utf8.count != $1.content.utf8.count {
        return $0.content.utf8.count > $1.content.utf8.count
      }
      return $0.id < $1.id
    }

    let bosStr = Self.configTokenString(configJSON["bos_token"])
    let eosStr = Self.configTokenString(configJSON["eos_token"])
    let unkStr = Self.configTokenString(configJSON["unk_token"])
      ?? (proto.pieces.indices.contains(proto.unkId) ? proto.pieces[proto.unkId].piece : nil)

    self.bosToken = bosStr
    self.bosTokenId = bosStr.flatMap { tokenToId[$0] }
    self.eosToken = eosStr
    self.eosTokenId = eosStr.flatMap { tokenToId[$0] }
    self.unknownToken = unkStr
    self.unknownTokenId = unkStr.flatMap { tokenToId[$0] } ?? (proto.pieces.indices.contains(proto.unkId) ? proto.unkId : nil)

    self.addBosToken = (configJSON["add_bos_token"] as? Bool) ?? false
    self.addEosToken = (configJSON["add_eos_token"] as? Bool) ?? false
    self.byteFallback = proto.byteFallback
    self.addDummyPrefix = proto.addDummyPrefix
    self.removeExtraWhitespaces = proto.removeExtraWhitespaces
    self.escapeWhitespaces = proto.escapeWhitespaces

    self.idToTokenTable = idToToken
    self.tokenToIdTable = tokenToId
    self.normalVocab = normalVocab
    self.byteTokenIds = byteIds
    self.byteIdToValue = byteIdToVal
    self.userDefinedPieces = userDefined
    self.addedTokensSorted = addedEntries
    self.addedTokenByContent = addedByContent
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
    var ids: [Int] = []
    if addSpecialTokens, addBosToken, let bosTokenId {
      ids.append(bosTokenId)
    }
    for segment in splitByAddedTokens(text) {
      if let addedId = segment.addedId {
        ids.append(addedId)
      } else if !segment.text.isEmpty {
        ids.append(contentsOf: encodeOrdinary(segment.text))
      }
    }
    if addSpecialTokens, addEosToken, let eosTokenId {
      ids.append(eosTokenId)
    }
    return ids
  }

  func decode(tokens: [Int], skipSpecialTokens: Bool) -> String {
    var output = ""
    var pendingBytes: [UInt8] = []
    var atNormalStart = true

    func flushBytes() {
      guard !pendingBytes.isEmpty else { return }
      output.append(String(decoding: pendingBytes, as: UTF8.self))
      pendingBytes.removeAll(keepingCapacity: true)
    }

    for id in tokens {
      if skipSpecialTokens, specialTokenIds.contains(id) {
        continue
      }
      if let byteVal = byteIdToValue[id] {
        pendingBytes.append(byteVal)
        atNormalStart = false
        continue
      }
      flushBytes()
      guard let piece = idToTokenTable[id] else { continue }
      if addedTokenByContent[piece] != nil || specialTokenIds.contains(id) {
        output.append(piece)
        atNormalStart = true
        continue
      }
      var text = escapeWhitespaces ? piece.replacingOccurrences(of: "\u{2581}", with: " ") : piece
      if atNormalStart, addDummyPrefix, text.hasPrefix(" ") {
        text.removeFirst()
      }
      output.append(text)
      atNormalStart = false
    }
    flushBytes()
    return output
  }

  func convertTokenToId(_ token: String) -> Int? { tokenToIdTable[token] }
  func convertIdToToken(_ id: Int) -> String? { idToTokenTable[id] }

  func applyChatTemplate(messages: [Message]) throws -> [Int] {
    try applyChatTemplate(messages: messages, chatTemplate: nil, addGenerationPrompt: true, truncation: false, maxLength: nil, tools: nil, additionalContext: nil)
  }

  func applyChatTemplate(messages: [Message], tools: [ToolSpec]?) throws -> [Int] {
    try applyChatTemplate(messages: messages, chatTemplate: nil, addGenerationPrompt: true, truncation: false, maxLength: nil, tools: tools, additionalContext: nil)
  }

  func applyChatTemplate(messages: [Message], tools: [ToolSpec]?, additionalContext: [String: any Sendable]?) throws -> [Int] {
    try applyChatTemplate(messages: messages, chatTemplate: nil, addGenerationPrompt: true, truncation: false, maxLength: nil, tools: tools, additionalContext: additionalContext)
  }

  func applyChatTemplate(messages: [Message], chatTemplate: ChatTemplateArgument) throws -> [Int] {
    try applyChatTemplate(messages: messages, chatTemplate: chatTemplate, addGenerationPrompt: true, truncation: false, maxLength: nil, tools: nil, additionalContext: nil)
  }

  func applyChatTemplate(messages: [Message], chatTemplate: String) throws -> [Int] {
    try applyChatTemplate(messages: messages, chatTemplate: .literal(chatTemplate), addGenerationPrompt: true, truncation: false, maxLength: nil, tools: nil, additionalContext: nil)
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
      truncation: truncation, maxLength: maxLength, tools: tools, additionalContext: nil
    )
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

  // MARK: - Added-Token Splitting & SentencePiece BPE Encoding

  private struct TextSegment {
    let text: String
    let addedId: Int?
  }

  private func splitByAddedTokens(_ text: String) -> [TextSegment] {
    guard !text.isEmpty else { return [] }
    guard !addedTokensSorted.isEmpty else { return [TextSegment(text: text, addedId: nil)] }

    let bytes = Array(text.utf8)
    let count = bytes.count
    // First-byte dispatch table keeps scanning fast on long prompts.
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
          if cursor > plainStart {
            segments.append(TextSegment(text: String(decoding: bytes[plainStart..<cursor], as: UTF8.self), addedId: nil))
          }
          segments.append(TextSegment(text: matched.entry.content, addedId: matched.entry.id))
          cursor += matched.len
          plainStart = cursor
          continue
        }
      }
      cursor += 1
    }
    if plainStart < count {
      segments.append(TextSegment(text: String(decoding: bytes[plainStart..<count], as: UTF8.self), addedId: nil))
    }
    return segments
  }

  /// Faithful port of `sentencepiece::bpe::Model::Encode` with O(n log n) max-score priority queue.
  private func encodeOrdinary(_ text: String) -> [Int] {
    guard !text.isEmpty else { return [] }
    var normalized = text
    if removeExtraWhitespaces {
      var collapsed = ""
      var previousSpace = false
      for scalar in normalized.unicodeScalars {
        if scalar == " " {
          if !previousSpace { collapsed.append(" ") }
          previousSpace = true
        } else {
          collapsed.unicodeScalars.append(scalar)
          previousSpace = false
        }
      }
      normalized = collapsed.trimmingCharacters(in: CharacterSet(charactersIn: " "))
      if normalized.isEmpty { return [] }
    }
    if escapeWhitespaces {
      normalized = normalized.replacingOccurrences(of: " ", with: "\u{2581}")
    }
    if addDummyPrefix {
      normalized = "\u{2581}" + normalized
    }

    let utf8 = Array(normalized.utf8)
    let totalBytes = utf8.count
    guard totalBytes > 0 else { return [] }

    // Build doubly-linked symbol array (user-defined pieces matched greedily first, else one UTF-8 scalar).
    var symStart: [Int] = []
    var symLen: [Int] = []
    var symPrev: [Int] = []
    var symNext: [Int] = []
    var symAlive: [Bool] = []
    symStart.reserveCapacity(totalBytes)
    symLen.reserveCapacity(totalBytes)
    symPrev.reserveCapacity(totalBytes)
    symNext.reserveCapacity(totalBytes)
    symAlive.reserveCapacity(totalBytes)

    var byteOffset = 0
    while byteOffset < totalBytes {
      var pieceLen = 0
      if !userDefinedPieces.isEmpty {
        for candidate in userDefinedPieces {
          let len = candidate.bytes.count
          if byteOffset + len <= totalBytes && utf8[byteOffset..<(byteOffset + len)].elementsEqual(candidate.bytes) {
            pieceLen = len
            break
          }
        }
      }
      if pieceLen == 0 {
        let lead = utf8[byteOffset]
        if lead < 0x80 { pieceLen = 1 }
        else if lead & 0xE0 == 0xC0 { pieceLen = min(2, totalBytes - byteOffset) }
        else if lead & 0xF0 == 0xE0 { pieceLen = min(3, totalBytes - byteOffset) }
        else { pieceLen = min(4, totalBytes - byteOffset) }
      }
      let idx = symStart.count
      symStart.append(byteOffset)
      symLen.append(pieceLen)
      symPrev.append(idx - 1)
      symNext.append(-1)
      symAlive.append(true)
      if idx > 0 { symNext[idx - 1] = idx }
      byteOffset += pieceLen
    }

    struct MergeCandidate {
      let left: Int
      let right: Int
      let score: Float
      let mergedLen: Int
    }

    var heap: [MergeCandidate] = []
    heap.reserveCapacity(symStart.count)

    func higherPriority(_ a: MergeCandidate, _ b: MergeCandidate) -> Bool {
      if a.score != b.score { return a.score > b.score }
      return a.left < b.left
    }

    func heapPush(_ item: MergeCandidate) {
      heap.append(item)
      var i = heap.count - 1
      while i > 0 {
        let parent = (i - 1) >> 1
        if higherPriority(heap[i], heap[parent]) {
          heap.swapAt(i, parent)
          i = parent
        } else {
          break
        }
      }
    }

    func heapPop() -> MergeCandidate? {
      guard !heap.isEmpty else { return nil }
      if heap.count == 1 { return heap.removeLast() }
      let top = heap[0]
      heap[0] = heap.removeLast()
      var i = 0
      let n = heap.count
      while true {
        let l = (i << 1) + 1
        let r = l + 1
        var best = i
        if l < n && higherPriority(heap[l], heap[best]) { best = l }
        if r < n && higherPriority(heap[r], heap[best]) { best = r }
        if best == i { break }
        heap.swapAt(i, best)
        i = best
      }
      return top
    }

    func maybeAddPair(_ left: Int, _ right: Int) {
      guard left >= 0, right >= 0 else { return }
      let mergedLen = symLen[left] + symLen[right]
      let start = symStart[left]
      let text = String(decoding: utf8[start..<(start + mergedLen)], as: UTF8.self)
      if let entry = normalVocab[text] {
        heapPush(MergeCandidate(left: left, right: right, score: entry.score, mergedLen: mergedLen))
      }
    }

    for i in 0..<(symStart.count - 1) {
      maybeAddPair(i, i + 1)
    }

    while let top = heapPop() {
      let left = top.left
      let right = top.right
      guard symAlive[left], symAlive[right], symNext[left] == right,
        symLen[left] + symLen[right] == top.mergedLen else { continue }
      symLen[left] = top.mergedLen
      symAlive[right] = false
      let after = symNext[right]
      symNext[left] = after
      if after >= 0 { symPrev[after] = left }
      maybeAddPair(symPrev[left], left)
      maybeAddPair(left, after)
    }

    var result: [Int] = []
    var current = 0
    let unk = unknownTokenId ?? 0
    while current >= 0 {
      let start = symStart[current]
      let len = symLen[current]
      let piece = String(decoding: utf8[start..<(start + len)], as: UTF8.self)
      if let entry = normalVocab[piece] {
        result.append(entry.id)
      } else if byteFallback {
        for b in utf8[start..<(start + len)] {
          result.append(byteTokenIds[Int(b)] ?? unk)
        }
      } else {
        result.append(unk)
      }
      current = symNext[current]
    }
    return result
  }

  // MARK: - SentencePiece ModelProto Protobuf Parser

  private static func parseModelProto(_ data: Data) throws -> ModelProto {
    var proto = ModelProto()
    let bytes = Array(data)
    var offset = 0

    while offset < bytes.count {
      let tag = try readVarint(bytes, &offset)
      let field = Int(tag >> 3)
      let wire = Int(tag & 0x7)
      switch (field, wire) {
      case (1, 2):
        let slice = try readLengthDelimited(bytes, &offset)
        proto.pieces.append(try parseSentencePiece(slice))
      case (2, 2):
        let slice = try readLengthDelimited(bytes, &offset)
        try parseTrainerSpec(slice, into: &proto)
      case (3, 2):
        let slice = try readLengthDelimited(bytes, &offset)
        try parseNormalizerSpec(slice, into: &proto)
      default:
        try skipField(bytes, &offset, wire: wire)
      }
    }
    return proto
  }

  private static func parseSentencePiece(_ slice: ArraySlice<UInt8>) throws -> PieceEntry {
    let bytes = Array(slice)
    var offset = 0
    var piece = ""
    var score: Float = 0
    var type = 1
    while offset < bytes.count {
      let tag = try readVarint(bytes, &offset)
      let field = Int(tag >> 3)
      let wire = Int(tag & 0x7)
      switch (field, wire) {
      case (1, 2):
        let str = try readLengthDelimited(bytes, &offset)
        piece = String(decoding: str, as: UTF8.self)
      case (2, 5):
        score = try readFloat32(bytes, &offset)
      case (3, 0):
        type = Int(try readVarint(bytes, &offset))
      default:
        try skipField(bytes, &offset, wire: wire)
      }
    }
    return PieceEntry(piece: piece, score: score, type: type)
  }

  private static func parseTrainerSpec(_ slice: ArraySlice<UInt8>, into proto: inout ModelProto) throws {
    let bytes = Array(slice)
    var offset = 0
    while offset < bytes.count {
      let tag = try readVarint(bytes, &offset)
      let field = Int(tag >> 3)
      let wire = Int(tag & 0x7)
      switch (field, wire) {
      case (3, 0): proto.modelType = Int(try readVarint(bytes, &offset))
      case (35, 0): proto.byteFallback = (try readVarint(bytes, &offset)) != 0
      case (40, 0): proto.unkId = Int(Int64(bitPattern: try readVarint(bytes, &offset)))
      case (41, 0): proto.bosId = Int(Int64(bitPattern: try readVarint(bytes, &offset)))
      case (42, 0): proto.eosId = Int(Int64(bitPattern: try readVarint(bytes, &offset)))
      default: try skipField(bytes, &offset, wire: wire)
      }
    }
  }

  private static func parseNormalizerSpec(_ slice: ArraySlice<UInt8>, into proto: inout ModelProto) throws {
    let bytes = Array(slice)
    var offset = 0
    while offset < bytes.count {
      let tag = try readVarint(bytes, &offset)
      let field = Int(tag >> 3)
      let wire = Int(tag & 0x7)
      switch (field, wire) {
      case (1, 2):
        proto.normalizerName = String(decoding: try readLengthDelimited(bytes, &offset), as: UTF8.self)
      case (2, 2):
        proto.precompiledCharsmapEmpty = (try readLengthDelimited(bytes, &offset)).isEmpty
      case (3, 0): proto.addDummyPrefix = (try readVarint(bytes, &offset)) != 0
      case (4, 0): proto.removeExtraWhitespaces = (try readVarint(bytes, &offset)) != 0
      case (5, 0): proto.escapeWhitespaces = (try readVarint(bytes, &offset)) != 0
      default: try skipField(bytes, &offset, wire: wire)
      }
    }
  }

  private static func readVarint(_ bytes: [UInt8], _ offset: inout Int) throws -> UInt64 {
    var result: UInt64 = 0
    var shift: UInt64 = 0
    while offset < bytes.count {
      let byte = bytes[offset]
      offset += 1
      result |= UInt64(byte & 0x7F) << shift
      if byte & 0x80 == 0 { return result }
      shift += 7
      guard shift < 64 else { throw Tokenizers.TokenizerError.malformedVocab }
    }
    throw Tokenizers.TokenizerError.malformedVocab
  }

  private static func readLengthDelimited(_ bytes: [UInt8], _ offset: inout Int) throws -> ArraySlice<UInt8> {
    let length = Int(try readVarint(bytes, &offset))
    guard length >= 0, offset + length <= bytes.count else {
      throw Tokenizers.TokenizerError.malformedVocab
    }
    let slice = bytes[offset..<(offset + length)]
    offset += length
    return slice
  }

  private static func readFloat32(_ bytes: [UInt8], _ offset: inout Int) throws -> Float {
    guard offset + 4 <= bytes.count else { throw Tokenizers.TokenizerError.malformedVocab }
    let bits = UInt32(bytes[offset])
      | (UInt32(bytes[offset + 1]) << 8)
      | (UInt32(bytes[offset + 2]) << 16)
      | (UInt32(bytes[offset + 3]) << 24)
    offset += 4
    return Float(bitPattern: bits)
  }

  private static func skipField(_ bytes: [UInt8], _ offset: inout Int, wire: Int) throws {
    switch wire {
    case 0: _ = try readVarint(bytes, &offset)
    case 1:
      guard offset + 8 <= bytes.count else { throw Tokenizers.TokenizerError.malformedVocab }
      offset += 8
    case 2: _ = try readLengthDelimited(bytes, &offset)
    case 5:
      guard offset + 4 <= bytes.count else { throw Tokenizers.TokenizerError.malformedVocab }
      offset += 4
    default:
      throw Tokenizers.TokenizerError.malformedVocab
    }
  }

  private static func parseByteToken(_ piece: String) -> UInt8? {
    guard piece.hasPrefix("<0x"), piece.hasSuffix(">"), piece.count == 6 else { return nil }
    let hex = piece.dropFirst(3).dropLast()
    return UInt8(hex, radix: 16)
  }

  private static func configTokenString(_ raw: Any?) -> String? {
    guard let raw, !(raw is NSNull) else { return nil }
    if let text = raw as? String { return text }
    if let dict = raw as? [String: Any], let content = dict["content"] as? String { return content }
    return nil
  }
}
