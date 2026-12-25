// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Modified by Orvlet: exact native T5 normalization, sentinel handling, Metaspace and decode.
// See third-party/t5-adapter-NOTICE.md for source and full license notices.

import CoreFoundation
import Foundation

/// Original fast-tokenizer graph with exact checkpoint-map normalization and Unigram
/// scores. No slow SentencePiece fallback or approximate NFKC replacement.
final class NativeT5Tokenizer {
  private let segmenter: NativeT5Unigram
  private let whitespaceSplit: Bool
  private let normalizer: NativeT5Normalizer
  private let collapseSpaces: Bool
  private let specialPattern: NSRegularExpression
  private let specialIDs: [String: Int]
  private let vocabulary: [String]
  private let cleanup: Bool
  private let geometry: HF2000T5Geometry

  init(configuration: [String: Any], data: [String: Any], geometry: HF2000T5Geometry) throws {
    try Self.validate(configuration: configuration, data: data, geometry: geometry)
    self.geometry = geometry
    let graph = data["normalizer"] as! [String: Any]
    let stages = graph["type"] as? String == "Sequence" ? graph["normalizers"] as? [[String: Any]] : nil
    let map = (stages?.first ?? graph)["precompiled_charsmap"] as! String
    normalizer = try NativeT5Normalizer(base64: map)
    collapseSpaces = stages != nil
    let entries = (data["model"] as! [String: Any])["vocab"] as! [[Any]]
    vocabulary = entries.map { $0[0] as! String }
    cleanup = configuration["clean_up_tokenization_spaces"] as? Bool ?? true
    let added = data["added_tokens"] as! [[String: Any]]
    specialIDs = Dictionary(uniqueKeysWithValues: added.map { ($0["content"] as! String, ($0["id"] as! NSNumber).intValue) })
    let expression = specialIDs.keys.sorted { $0.count == $1.count ? $0 < $1 : $0.count > $1.count }
      .map(NSRegularExpression.escapedPattern(for:)).joined(separator: "|")
    specialPattern = try NSRegularExpression(pattern: expression)
    segmenter = try NativeT5Unigram(vocabulary: entries)
    whitespaceSplit = (data["pre_tokenizer"] as! [String: Any])["type"] as? String == "Sequence"
  }

  func encode(_ text: String) throws -> [Int32] {
    guard !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty, text.utf8.count <= 32_768 else {
      throw Self.invalid("T5 needs nonempty text within the local input limit.")
    }
    let ns = text as NSString
    let matches = specialPattern.matches(in: text, range: NSRange(location: 0, length: ns.length))
    var result: [Int] = []
    var cursor = 0
    func appendOrdinary(_ range: NSRange) throws {
      guard range.length > 0 else { return }
      var normalized = try normalizer.normalize(ns.substring(with: range))
      if collapseSpaces {
        normalized = normalized.replacingOccurrences(of: " {2,}", with: " ", options: .regularExpression)
      }
      // Empty normalized segments produce no token, unlike Metaspace's standalone empty-input prefix.
      if !normalized.isEmpty {
        let chunks = whitespaceSplit ? normalized.split(whereSeparator: { $0.isWhitespace }).map(String.init) : [normalized]
        for chunk in chunks {
          var metaspaced = chunk.replacingOccurrences(of: " ", with: "▁")
          if !metaspaced.hasPrefix("▁") { metaspaced = "▁" + metaspaced }
          var piece = ""
          for scalar in metaspaced.unicodeScalars {
            if scalar == "▁", !piece.isEmpty { result += try segmenter.encode(piece); piece = "" }
            piece.unicodeScalars.append(scalar)
          }
          if !piece.isEmpty { result += try segmenter.encode(piece) }
        }
      }
    }
    for match in matches {
      try appendOrdinary(NSRange(location: cursor, length: match.range.location - cursor))
      result.append(specialIDs[ns.substring(with: match.range)]!)
      cursor = NSMaxRange(match.range)
    }
    try appendOrdinary(NSRange(location: cursor, length: ns.length - cursor))
    result.append(geometry.eos)
    guard result.count <= 512, result.allSatisfy({ $0 >= 0 && $0 < geometry.vocabulary }) else {
      throw Self.invalid("The original T5 input exceeds 512 tokens; shorten it before running.")
    }
    return result.map(Int32.init)
  }

  func decode(_ tokens: [Int32], skipSpecialTokens: Bool = true, cleanUpTokenizationSpaces: Bool? = nil) throws -> String {
    guard tokens.allSatisfy({ $0 >= 0 && Int($0) < geometry.vocabulary }) else {
      throw Self.invalid("The original T5 output contains an invalid token ID.")
    }
    let specials = Set(specialIDs.values)
    // Fast tokenizers ignore the model's padded, unmapped vocabulary rows 32100...32127.
    var pieces = tokens.compactMap { token -> String? in
      let id = Int(token)
      guard id < vocabulary.count, !skipSpecialTokens || !specials.contains(id) else { return nil }
      return vocabulary[id]
    }
    for index in pieces.indices {
      pieces[index] = pieces[index].replacingOccurrences(of: "▁", with: index == 0 ? "" : " ")
    }
    var result = pieces.joined()
    if cleanUpTokenizationSpaces ?? cleanup {
      for (before, after) in [(" .", "."), (" ?", "?"), (" !", "!"), (" ,", ","), (" ' ", "'"),
        (" n't", "n't"), (" 'm", "'m"), (" 's", "'s"), (" 've", "'ve"), (" 're", "'re")] {
        result = result.replacingOccurrences(of: before, with: after)
      }
    }
    return result
  }

  static func validate(configuration: [String: Any], data: [String: Any], geometry: HF2000T5Geometry) throws {
    func require(_ condition: Bool) throws { if !condition { throw invalid("This T5 fast-tokenizer graph needs a reviewed native adapter.") } }
    func number(_ value: Any?) -> NSNumber? {
      guard let n = value as? NSNumber, CFGetTypeID(n) != CFBooleanGetTypeID(), n.doubleValue.isFinite else { return nil }
      return n
    }
    func boolean(_ value: Any?, _ expected: Bool) -> Bool {
      guard let n = value as? NSNumber, CFGetTypeID(n) == CFBooleanGetTypeID() else { return false }
      return n.boolValue == expected
    }
    try require(configuration["auto_map"] == nil && ["T5Tokenizer", "T5TokenizerFast"].contains(configuration["tokenizer_class"] as? String ?? ""))
    try require(configuration["eos_token"] as? String == "</s>" && configuration["pad_token"] as? String == "<pad>" && configuration["unk_token"] as? String == "<unk>")
    try require(number(configuration["extra_ids"])?.doubleValue == 100 && number(configuration["model_max_length"])?.doubleValue == 512)
    if let value = configuration["clean_up_tokenization_spaces"] { try require(boolean(value, true) || boolean(value, false)) }
    for key in ["truncation", "padding"] { try require(data[key] == nil || data[key] is NSNull) }
    guard let model = data["model"] as? [String: Any], let vocab = model["vocab"] as? [[Any]],
      let added = data["added_tokens"] as? [[String: Any]], let norm = data["normalizer"] as? [String: Any],
      let pre = data["pre_tokenizer"] as? [String: Any], let post = data["post_processor"] as? [String: Any],
      let decoder = data["decoder"] as? [String: Any] else { throw invalid("The original T5 tokenizer is incomplete.") }
    // The pinned original rank9 tokenizer predates the explicit model.type tag.
    // Its array-of-(piece, score) vocabulary and unk_id define the legacy Unigram encoding.
    try require((model["type"] == nil || model["type"] as? String == "Unigram") && number(model["unk_id"])?.doubleValue == 2)
    try require(model["byte_fallback"] == nil || boolean(model["byte_fallback"], false))
    try require(vocab.count == 32100 && geometry.vocabulary == 32128 && geometry.pad == 0 && geometry.eos == 1 && geometry.start == 0)
    var names = Set<NSString>()
    for pair in vocab {
      guard pair.count == 2, let token = pair[0] as? String, !token.isEmpty,
        let score = number(pair[1]), score.floatValue.isFinite, names.insert(token as NSString).inserted else {
        throw invalid("The original T5 Unigram vocabulary is invalid.")
      }
    }
    try require(vocab[0][0] as? String == "<pad>" && vocab[1][0] as? String == "</s>" && vocab[2][0] as? String == "<unk>")
    try require(added.count == 103)
    var ids = Set<Int>()
    for token in added {
      guard let raw = number(token["id"]), let id = Int(exactly: raw.doubleValue), vocab.indices.contains(id),
        let content = token["content"] as? String, vocab[id][0] as? String == content, ids.insert(id).inserted else {
        throw invalid("The original T5 added-token map is invalid.")
      }
      try require(boolean(token["special"], true) && boolean(token["single_word"], false) && boolean(token["normalized"], false)
        && boolean(token["lstrip"], false) && boolean(token["rstrip"], false))
    }
    try require(ids == Set([0, 1, 2] + Array(32000...32099)))
    for i in 0..<100 { try require(vocab[32099 - i][0] as? String == "<extra_id_\(i)>") }
    var mapGraph = norm
    if norm["type"] as? String == "Sequence" {
      guard let stages = norm["normalizers"] as? [[String: Any]], stages.count == 2,
        stages[1]["type"] as? String == "Replace", stages[1]["content"] as? String == " ",
        (stages[1]["pattern"] as? [String: String]) == ["Regex": " {2,}"] else { throw invalid("The original T5 normalizer sequence is unsupported.") }
      mapGraph = stages[0]
    } else {
      try require(norm["normalizers"] == nil)
    }
    guard mapGraph["type"] as? String == "Precompiled", let encoded = mapGraph["precompiled_charsmap"] as? String else {
      throw invalid("The original T5 character map is missing.")
    }
    _ = try NativeT5Normalizer(base64: encoded)
    func metaspace(_ item: [String: Any]) throws {
      try require(item["type"] as? String == "Metaspace" && item["replacement"] as? String == "▁" && boolean(item["add_prefix_space"], true))
      try require(item["prepend_scheme"] == nil || item["prepend_scheme"] as? String == "always")
      try require(item["split"] == nil || boolean(item["split"], true))
      try require(item["str_rep"] == nil || item["str_rep"] as? String == "▁")
    }
    if pre["type"] as? String == "Sequence" {
      guard let stages = pre["pretokenizers"] as? [[String: Any]], stages.count == 2,
        stages[0]["type"] as? String == "WhitespaceSplit" else { throw invalid("The original T5 pre-tokenizer is unsupported.") }
      try metaspace(stages[1])
    } else { try metaspace(pre) }
    try metaspace(decoder)
    let marker: [String: Any] = ["SpecialToken": ["id": "</s>", "type_id": 0]]
    let a: [String: Any] = ["Sequence": ["id": "A", "type_id": 0]]
    let b: [String: Any] = ["Sequence": ["id": "B", "type_id": 0]]
    try require(post["type"] as? String == "TemplateProcessing")
    try require(NSArray(array: post["single"] as? [Any] ?? []).isEqual(to: [a, marker]) && NSArray(array: post["pair"] as? [Any] ?? []).isEqual(to: [a, marker, b, marker]))
    try require(NSDictionary(dictionary: post["special_tokens"] as? [String: Any] ?? [:]).isEqual(to: ["</s>": ["id": "</s>", "ids": [1], "tokens": ["</s>"]]]))
  }
  private static func invalid(_ message: String) -> HF2000T5Failure { .invalid(message) }
}
