// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import Hub

/// In-memory repairs for known broken tokenizer conversions
/// (specs/orvlet-engine-harmony-and-tokenizer-repairs.md, section 3). Each repair matches an exact
/// `model_type` and tokenizer shape and never edits files.
enum TokenizerRepairs {
  enum Repair: String, Sendable, Equatable { case mistralTekkenPreTokenizer = "mistral-tekken-pre-tokenizer" }

  /// Mistral's Tekken split pattern: case-aware words, single digits, punctuation runs, newlines.
  static let tekkenPattern =
    #"[^\r\n\p{L}\p{N}]?[\p{Lu}\p{Lt}\p{Lm}\p{Lo}\p{M}]*[\p{Ll}\p{Lm}\p{Lo}\p{M}]+|[^\r\n\p{L}\p{N}]?[\p{Lu}\p{Lt}\p{Lm}\p{Lo}\p{M}]+[\p{Ll}\p{Lm}\p{Lo}\p{M}]*|\p{N}| ?[^\s\p{L}\p{N}]+[\r\n/]*|\s*[\r\n]+|\s+(?!\S)|\s+"#
  static let tekkenVocabularySize = 131_072
  static let mistralFamilies: Set<String> = [
    "mistral", "mistral3", "ministral3", "pixtral", "mistral4", "mistral_large4", "mistral_large4_text", "mistral_large3",
  ]

  /// The replacement pre-tokenizer: Tekken's split, then byte-level mapping without GPT-2's regex.
  static var tekkenPreTokenizer: [String: Any] {
    ["type": "Sequence", "pretokenizers": [
      ["type": "Split", "pattern": ["Regex": tekkenPattern], "behavior": "Isolated", "invert": false] as [String: Any],
      ["type": "ByteLevel", "add_prefix_space": false, "trim_offsets": true, "use_regex": false] as [String: Any],
    ]]
  }

  /// What the repairs look at in a `tokenizer.json`.
  struct Shape {
    var model: String?
    var decoder: String?
    /// The largest token id plus one, over the vocabulary and the added tokens.
    var vocabularySize: Int
    var preTokenizer: Any?
  }

  /// Families that may need a repair; others keep the plain tokenizer load.
  static func mayNeedRepair(modelType: String?) -> Bool {
    guard let modelType else { return false }
    return mistralFamilies.contains(modelType.lowercased())
  }

  static func repairs(for shape: Shape, modelType: String?) -> [Repair] {
    guard let modelType, mistralFamilies.contains(modelType.lowercased()), needsTekkenRepair(shape) else { return [] }
    return [.mistralTekkenPreTokenizer]
  }

  /// A byte-level BPE Tekken-sized tokenizer whose split regex is not Tekken's.
  static func needsTekkenRepair(_ shape: Shape) -> Bool {
    guard shape.model == "BPE", shape.decoder == "ByteLevel", shape.vocabularySize == tekkenVocabularySize else { return false }
    let patterns = splitPatterns(shape.preTokenizer)
    if patterns.isEmpty { return byteLevelUsesRegex(shape.preTokenizer) }  // GPT-2's split, not Tekken's
    return !patterns.contains(tekkenPattern)
  }

  // MARK: tokenizer.json as a JSON object (tests and diagnostics)

  static func shape(_ root: [String: Any]) -> Shape {
    let model = root["model"] as? [String: Any]
    var maximum = -1
    for value in (model?["vocab"] as? [String: Any] ?? [:]).values { maximum = max(maximum, (value as? NSNumber)?.intValue ?? -1) }
    for entry in root["added_tokens"] as? [[String: Any]] ?? [] { maximum = max(maximum, (entry["id"] as? NSNumber)?.intValue ?? -1) }
    return Shape(model: model?["type"] as? String, decoder: (root["decoder"] as? [String: Any])?["type"] as? String,
      vocabularySize: maximum + 1, preTokenizer: root["pre_tokenizer"])
  }

  static func repair(tokenizer root: [String: Any], modelType: String?) -> (tokenizer: [String: Any], applied: [Repair]) {
    let applied = repairs(for: shape(root), modelType: modelType)
    guard !applied.isEmpty else { return (root, []) }
    var repaired = root
    repaired["pre_tokenizer"] = tekkenPreTokenizer
    return (repaired, applied)
  }

  // MARK: tokenizer.json as loaded by the tokenizer library

  static func shape(_ data: Config) -> Shape {
    let root = data.dictionary() ?? [:]
    let model = root["model"]?.dictionary()
    var maximum = -1
    for value in (model?["vocab"]?.dictionary() ?? [:]).values { maximum = max(maximum, value.integer() ?? -1) }
    for entry in root["added_tokens"]?.array() ?? [] { maximum = max(maximum, entry.dictionary()?["id"]?.integer() ?? -1) }
    return Shape(model: model?["type"]?.string(), decoder: root["decoder"]?.dictionary()?["type"]?.string(),
      vocabularySize: maximum + 1, preTokenizer: root["pre_tokenizer"].map(plain))
  }

  static func repair(tokenizerData data: Config, modelType: String?) -> (data: Config, applied: [Repair]) {
    let applied = repairs(for: shape(data), modelType: modelType)
    guard !applied.isEmpty, var root = data.dictionary() else { return (data, []) }
    root[BinaryDistinctString("pre_tokenizer")] = Config(tekkenPreTokenizer as [NSString: Any])
    return (Config(root), applied)
  }

  /// A small configuration subtree as plain JSON-style values.
  static func plain(_ config: Config) -> Any {
    if let dictionary = config.dictionary() {
      return Dictionary(uniqueKeysWithValues: dictionary.map { ($0.key.string, plain($0.value)) })
    }
    if let array = config.array() { return array.map(plain) }
    if let string = config.string() { return string }
    if let integer = config.integer() { return integer }
    if let boolean = config.boolean() { return boolean }
    if let floating = config.floating() { return floating }
    return NSNull()
  }

  private static func splitPatterns(_ value: Any?) -> [String] {
    guard let node = value as? [String: Any] else { return [] }
    if node["type"] as? String == "Split", let pattern = node["pattern"] as? [String: Any], let regex = pattern["Regex"] as? String {
      return [regex]
    }
    return (node["pretokenizers"] as? [Any] ?? []).flatMap(splitPatterns)
  }

  private static func byteLevelUsesRegex(_ value: Any?) -> Bool {
    guard let node = value as? [String: Any] else { return false }
    if node["type"] as? String == "ByteLevel" { return (node["use_regex"] as? Bool) ?? true }
    return (node["pretokenizers"] as? [Any] ?? []).contains(where: byteLevelUsesRegex)
  }
}
