// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation

/// Byte-level BPE for the Unlimited-OCR checkpoint (specs/native-ocr-unlimited-row2412.md, "Tokenizer").
///
/// The published `tokenizer.json` declares a Metaspace pre-tokenizer over a byte-level (GPT-2 alphabet)
/// vocabulary that has no space-marker entries, so a reference encoder drops the spaces and merges each
/// whitespace-separated word on its own. This encoder does the same, and its output is checked against the
/// reference ids in the receipt. Decoding maps the byte-level alphabet back to UTF-8, so generated text has
/// real spaces and newlines.
struct NativeOCRTokenizer: Sendable {
  private let vocabulary: [String: Int]
  private let tokens: [Int: String]
  private let ranks: [String: Int]
  private let special: [Int: String]
  /// Added tokens by their spelling.
  private let added: [String: Int]
  /// True when tokenizer.json pre-tokenizes with regex splits and a byte-level step (Unlimited-OCR-2); false for the
  /// Metaspace file of the Unlimited-OCR 1 MXFP8 pack, whose reference merges each whitespace-separated word alone.
  private let regexSplits: Bool
  private static let byteToScalar: [UInt8: Character] = {
    var printable = Array(33...126) + Array(161...172) + Array(174...255)
    var table = [UInt8: Character]()
    for value in printable { table[UInt8(value)] = Character(UnicodeScalar(UInt8(value))) }
    var extra = 0
    for value in 0...255 where table[UInt8(value)] == nil {
      table[UInt8(value)] = Character(UnicodeScalar(256 + extra)!)
      extra += 1
    }
    printable.removeAll()
    return table
  }()
  private static let scalarToByte: [Character: UInt8] = Dictionary(uniqueKeysWithValues: byteToScalar.map { ($1, $0) })

  init(directory: URL) throws {
    let url = directory.appendingPathComponent("tokenizer.json")
    guard let data = try? Data(contentsOf: url), data.count <= 64 << 20,
      let root = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
      let model = root["model"] as? [String: Any], (model["type"] as? String) == "BPE",
      let vocab = model["vocab"] as? [String: Int], let merges = model["merges"] as? [Any]
    else { throw CoreFailure(code: "invalid_model", message: "The OCR model folder has no readable BPE tokenizer.json.") }
    vocabulary = vocab
    tokens = Dictionary(uniqueKeysWithValues: vocab.map { ($1, $0) })
    var ranks = [String: Int](minimumCapacity: merges.count)
    for (index, merge) in merges.enumerated() {
      if let pair = merge as? [String], pair.count == 2 {
        ranks[pair[0] + " " + pair[1]] = index
      } else if let line = merge as? String {
        ranks[line] = index
      }
    }
    self.ranks = ranks
    var special = [Int: String]()
    for added in (root["added_tokens"] as? [[String: Any]]) ?? [] {
      if let id = (added["id"] as? NSNumber)?.intValue, let content = added["content"] as? String { special[id] = content }
    }
    self.special = special
    added = Dictionary(special.map { ($1, $0) }, uniquingKeysWith: { first, _ in first })
    let pre = root["pre_tokenizer"] as? [String: Any]
    let steps = (pre?["pretokenizers"] as? [[String: Any]])?.compactMap { $0["type"] as? String } ?? []
    regexSplits = (pre?["type"] as? String) == "Sequence" && steps.contains("Split") && steps.last == "ByteLevel"
  }

  /// The checkpoint's pre-tokenizer (tokenizer.json `pre_tokenizer`): digit runs of up to three, CJK runs,
  /// then words with their leading space, punctuation runs and whitespace, each split off as its own piece.
  private static let splits: [NSRegularExpression] = [
    #"\p{N}{1,3}"#,
    #"[\u4e00-\u9fa5\u3040-\u309f\u30a0-\u30ff]+"#,
    ##"[!"#$%&'()*+,\-./:;<=>?@\[\\\]^_`{|}~][A-Za-z]+|[^\r\n\p{L}\p{P}\p{S}]?[\p{L}\p{M}]+| ?[\p{P}\p{S}]+[\r\n]*|\s*[\r\n]+|\s+(?!\S)|\s+"##,
  ].map { try! NSRegularExpression(pattern: $0) }  // fixed, valid patterns

  /// Splits `text` so every match of `pattern` is a piece of its own and the text between matches is kept too.
  private static func isolate(_ text: String, _ pattern: NSRegularExpression) -> [String] {
    let whole = text as NSString
    var pieces = [String]()
    var last = 0
    for match in pattern.matches(in: text, range: NSRange(location: 0, length: whole.length)) where match.range.length > 0 {
      if match.range.location > last { pieces.append(whole.substring(with: NSRange(location: last, length: match.range.location - last))) }
      pieces.append(whole.substring(with: match.range))
      last = match.range.location + match.range.length
    }
    if last < whole.length { pieces.append(whole.substring(from: last)) }
    return pieces
  }

  /// Byte-level BPE of one pre-tokenized piece.
  private func merge(_ piece: String) -> [Int] {
    var symbols = piece.utf8.map { String(Self.byteToScalar[$0]!) }
    while symbols.count > 1 {
      var bestRank = Int.max
      var bestIndex = -1
      for index in 0..<(symbols.count - 1) {
        if let rank = ranks[symbols[index] + " " + symbols[index + 1]], rank < bestRank {
          bestRank = rank
          bestIndex = index
        }
      }
      if bestIndex < 0 { break }
      symbols.replaceSubrange(bestIndex...(bestIndex + 1), with: [symbols[bestIndex] + symbols[bestIndex + 1]])
    }
    return symbols.compactMap { vocabulary[$0] }
  }

  /// Token ids of `text`, without a beginning-of-sequence token. Added tokens (such as `<PAGE>`) written in the
  /// text map to their own ids; the rest is pre-tokenized and merged like the reference tokenizer.
  func encode(_ text: String) -> [Int] {
    guard regexSplits else {
      // Metaspace file (Unlimited-OCR 1): every whitespace-separated word is merged on its own, spaces dropped.
      return text.split(whereSeparator: { $0.isWhitespace }).flatMap { merge(String($0)) }
    }
    var ids = [Int]()
    var rest = Substring(text)
    while !rest.isEmpty {
      // The earliest added token, the longest one when several start at the same place.
      var found: (range: Range<Substring.Index>, id: Int)?
      for (content, id) in added {
        guard let range = rest.range(of: content) else { continue }
        if let current = found, range.lowerBound > current.range.lowerBound
          || (range.lowerBound == current.range.lowerBound && range.upperBound <= current.range.upperBound)
        {
          continue
        }
        found = (range, id)
      }
      let plain = found.map { rest[rest.startIndex..<$0.range.lowerBound] } ?? rest
      var pieces = [String(plain)]
      for pattern in Self.splits { pieces = pieces.flatMap { Self.isolate($0, pattern) } }
      for piece in pieces where !piece.isEmpty { ids.append(contentsOf: merge(piece)) }
      guard let found else { break }
      ids.append(found.id)
      rest = rest[found.range.upperBound...]
    }
    return ids
  }

  /// UTF-8 text of generated ids; special tokens keep their spelling.
  func decode(_ ids: [Int]) -> String {
    var output = Data()
    for id in ids {
      if let content = special[id] {
        output.append(Data(content.utf8))
      } else if let token = tokens[id] {
        for character in token {
          if let byte = Self.scalarToByte[character] { output.append(byte) } else { output.append(Data(String(character).utf8)) }
        }
      }
    }
    return String(decoding: output, as: UTF8.self)
  }
}
