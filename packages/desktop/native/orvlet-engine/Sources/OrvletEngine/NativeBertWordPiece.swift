// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLXLMCommon

/// Immutable WordPiece adapter preserving distinct UTF-8 vocabulary spellings.
struct NativeBertWordPiece: MLXLMCommon.Tokenizer {
  let vocabulary: [Data: Int]
  let tokens: [Int: String]
  let specials: [(scalars: [Unicode.Scalar], id: Int)]
  let specialIDs: Set<Int>
  let lowercase: Bool
  let stripAccents: Bool
  let cleanText: Bool
  let chinese: Bool
  let cleanup: Bool
  let cls: Int
  let sep: Int
  let unk: Int
  var bosToken: String? { "[CLS]" }
  var eosToken: String? { "[SEP]" }
  var unknownToken: String? { tokens[unk] }

  static func integer(_ value: Any?) -> Int? {
    guard let n = value as? NSNumber, CFGetTypeID(n) != CFBooleanGetTypeID(),
      n.doubleValue.isFinite, n.doubleValue >= 0, n.doubleValue <= Double(Int32.max),
      n.doubleValue.rounded(.towardZero) == n.doubleValue else { return nil }
    return n.intValue
  }
  static func boolean(_ value: Any?) -> Bool? {
    guard let n = value as? NSNumber, CFGetTypeID(n) == CFBooleanGetTypeID() else { return nil }
    return n.boolValue
  }

  init(data: [String: Any], count: Int) throws {
    func invalid() -> Error { NativeEncoderReranker.invalid("Unsupported or incomplete native BERT WordPiece tokenizer metadata.") }
    guard let model = data["model"] as? [String: Any],
      model["type"] == nil || model["type"] as? String == "WordPiece",
      model["continuing_subword_prefix"] as? String == "##",
      Self.integer(model["max_input_chars_per_word"]) == 100,
      let raw = model["vocab"] as? NSDictionary, raw.count == count, (5...262_144).contains(count),
      let unknown = model["unk_token"] as? String,
      let normalizer = data["normalizer"] as? [String: Any], normalizer["type"] as? String == "BertNormalizer",
      let lower = Self.boolean(normalizer["lowercase"]),
      let clean = Self.boolean(normalizer["clean_text"]),
      let cjk = Self.boolean(normalizer["handle_chinese_chars"]),
      normalizer["strip_accents"] is NSNull || Self.boolean(normalizer["strip_accents"]) != nil,
      (data["pre_tokenizer"] as? [String: Any])?["type"] as? String == "BertPreTokenizer",
      let decoder = data["decoder"] as? [String: Any], decoder["type"] as? String == "WordPiece",
      decoder["prefix"] as? String == "##", let cleanup = Self.boolean(decoder["cleanup"]) else { throw invalid() }
    var vocabulary: [Data: Int] = [:], tokens: [Int: String] = [:]
    for (key, value) in raw {
      guard let token = key as? String, !token.isEmpty, let id = Self.integer(value), id < count,
        tokens[id] == nil, vocabulary[Data(token.utf8)] == nil else { throw invalid() }
      vocabulary[Data(token.utf8)] = id; tokens[id] = token
    }
    guard let cls = vocabulary[Data("[CLS]".utf8)], let sep = vocabulary[Data("[SEP]".utf8)],
      let unk = vocabulary[Data(unknown.utf8)], vocabulary[Data("[MASK]".utf8)] != nil,
      let added = data["added_tokens"] as? [[String: Any]], (1...256).contains(added.count) else { throw invalid() }
    var specials: [(scalars: [Unicode.Scalar], id: Int)] = [], specialIDs = Set<Int>()
    for item in added {
      guard let token = item["content"] as? String, !token.isEmpty,
        let id = Self.integer(item["id"]), vocabulary[Data(token.utf8)] == id,
        Self.boolean(item["special"]) == true,
        ["single_word", "lstrip", "rstrip", "normalized"].allSatisfy({ Self.boolean(item[$0]) == false }),
        specialIDs.insert(id).inserted else { throw invalid() }
      specials.append((Array(token.unicodeScalars), id))
    }
    guard specialIDs.isSuperset(of: [cls, sep, unk]),
      let processor = data["post_processor"] as? [String: Any] else { throw invalid() }
    if processor["type"] as? String == "BertProcessing" {
      guard let c = processor["cls"] as? [Any], c.count == 2, c[0] as? String == "[CLS]", Self.integer(c[1]) == cls,
        let s = processor["sep"] as? [Any], s.count == 2, s[0] as? String == "[SEP]", Self.integer(s[1]) == sep else { throw invalid() }
    } else {
      func special(_ name: String, _ type: Int) -> [String: Any] { ["SpecialToken": ["id": name, "type_id": type]] }
      func sequence(_ name: String, _ type: Int) -> [String: Any] { ["Sequence": ["id": name, "type_id": type]] }
      let single = [special("[CLS]", 0), sequence("A", 0), special("[SEP]", 0)]
      let pair = single + [sequence("B", 1), special("[SEP]", 1)]
      let declarations: [String: Any] = ["[CLS]": ["id": "[CLS]", "ids": [cls], "tokens": ["[CLS]"]],
        "[SEP]": ["id": "[SEP]", "ids": [sep], "tokens": ["[SEP]"]]]
      guard processor["type"] as? String == "TemplateProcessing",
        (processor["single"] as? NSArray)?.isEqual(to: single) == true,
        (processor["pair"] as? NSArray)?.isEqual(to: pair) == true,
        (processor["special_tokens"] as? NSDictionary)?.isEqual(to: declarations) == true else { throw invalid() }
    }
    self.vocabulary = vocabulary; self.tokens = tokens
    self.specials = specials.sorted { $0.scalars.count == $1.scalars.count ? $0.id < $1.id : $0.scalars.count > $1.scalars.count }
    self.specialIDs = specialIDs; self.lowercase = lower
    self.stripAccents = Self.boolean(normalizer["strip_accents"]) ?? lower
    self.cleanText = clean; self.chinese = cjk; self.cleanup = cleanup
    self.cls = cls; self.sep = sep; self.unk = unk
  }

  func convertTokenToId(_ token: String) -> Int? { vocabulary[Data(token.utf8)] }
  func convertIdToToken(_ id: Int) -> String? { tokens[id] }

  private static func isChinese(_ s: Unicode.Scalar) -> Bool {
    [0x4E00...0x9FFF, 0x3400...0x4DBF, 0x20000...0x2A6DF, 0x2A700...0x2B73F,
      0x2B740...0x2B81F, 0x2B820...0x2CEAF, 0xF900...0xFAFF, 0x2F800...0x2FA1F].contains { $0.contains(Int(s.value)) }
  }
  private static func punctuation(_ s: Unicode.Scalar) -> Bool {
    if [33...47, 58...64, 91...96, 123...126].contains(where: { $0.contains(Int(s.value)) }) { return true }
    switch s.properties.generalCategory {
    case .connectorPunctuation, .dashPunctuation, .openPunctuation, .closePunctuation,
      .initialPunctuation, .finalPunctuation, .otherPunctuation: return true
    default: return false
    }
  }
  private func wordPieces(_ scalars: [Unicode.Scalar]) -> [Int] {
    guard scalars.count <= 100 else { return [unk] }
    var start = 0, result: [Int] = []
    while start < scalars.count {
      var end = scalars.count, match: Int?
      while end > start {
        let token = (start == 0 ? "" : "##") + String(String.UnicodeScalarView(scalars[start..<end]))
        if let id = convertTokenToId(token) { match = id; break }
        end -= 1
      }
      guard let match else { return [unk] }
      result.append(match); start = end
    }
    return result
  }
  private func ordinary(_ input: [Unicode.Scalar]) -> [Int] {
    var cleaned = String.UnicodeScalarView()
    for scalar in input {
      let whitespace = scalar.properties.isWhitespace
      if cleanText {
        let control = [.control, .format].contains(scalar.properties.generalCategory)
        if scalar.value == 0 || scalar.value == 0xFFFD || (control && ![9, 10, 13].contains(scalar.value)) { continue }
        if whitespace { cleaned.append(" "); continue }
      }
      if chinese && Self.isChinese(scalar) { cleaned.append(" "); cleaned.append(scalar); cleaned.append(" ") }
      else { cleaned.append(scalar) }
    }
    var text = String(cleaned)
    if lowercase { text = text.unicodeScalars.map { String($0).lowercased() }.joined() }
    if stripAccents {
      text = String(String.UnicodeScalarView(text.decomposedStringWithCanonicalMapping.unicodeScalars.filter {
        $0.properties.generalCategory != .nonspacingMark
      }))
    }
    var result: [Int] = [], word: [Unicode.Scalar] = []
    func flush() { result += wordPieces(word); word.removeAll(keepingCapacity: true) }
    for scalar in text.unicodeScalars {
      if scalar.properties.isWhitespace { flush() }
      else if Self.punctuation(scalar) { flush(); result += wordPieces([scalar]) }
      else { word.append(scalar) }
    }
    flush(); return result
  }

  func encode(text: String, addSpecialTokens: Bool) -> [Int] {
    let input = Array(text.unicodeScalars)
    var index = 0, start = 0, result: [Int] = []
    while index < input.count {
      if let special = specials.first(where: {
        index + $0.scalars.count <= input.count && input[index..<(index + $0.scalars.count)].elementsEqual($0.scalars)
      }) {
        result += ordinary(Array(input[start..<index])); result.append(special.id)
        index += special.scalars.count; start = index
      } else { index += 1 }
    }
    result += ordinary(Array(input[start...]))
    return addSpecialTokens ? [cls] + result + [sep] : result
  }
  func decode(tokenIds: [Int], skipSpecialTokens: Bool) -> String {
    var output = ""
    for id in tokenIds where !skipSpecialTokens || !specialIDs.contains(id) {
      guard let token = tokens[id] else { continue }
      if !output.isEmpty && token.hasPrefix("##") { output += token.dropFirst(2) }
      else { output += (output.isEmpty ? "" : " ") + token }
    }
    if cleanup {
      for (before, after) in [(" .", "."), (" ?", "?"), (" !", "!"), (" ,", ","), (" ' ", "'"),
        (" n't", "n't"), (" 'm", "'m"), (" 's", "'s"), (" 've", "'ve"), (" 're", "'re")] {
        output = output.replacingOccurrences(of: before, with: after)
      }
    }
    return output
  }
  func applyChatTemplate(messages: [[String: any Sendable]], tools: [[String: any Sendable]]?,
    additionalContext: [String: any Sendable]?) throws -> [Int] { throw MLXLMCommon.TokenizerError.missingChatTemplate }
}
