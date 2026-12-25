// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import Hub

/// Admits the original Unigram sentence graph before repairing its empty-text boundary.
enum NativeXLMRobertaSentenceTokenizer {
  static func emptyBoundary(_ config: Config, data: Config) throws -> [Int] {
    func invalid() -> CoreFailure {
      .init(code: "invalid_input", message: "This XLM-R sentence tokenizer needs its own native graph adapter. Choose a complete reviewed original Unigram tokenizer.")
    }
    guard config.dictionary()?["auto_map"] == nil,
      config.tokenizerClass.string() == "XLMRobertaTokenizer",
      config.bosToken.string() == "<s>", config.clsToken.string() == "<s>",
      config.eosToken.string() == "</s>", config.sepToken.string() == "</s>",
      config.padToken.string() == "<pad>", config.unkToken.string() == "<unk>",
      config.spModelKwargs.dictionary()?.isEmpty == true,
      let maximum = config.modelMaxLength.integer(), (2...512).contains(maximum),
      data.model.type.string() == "Unigram", data.model.unkId.integer() == 3,
      let vocabulary = data.model.vocab.array(), (7...262_144).contains(vocabulary.count),
      vocabulary[0].array()?.first?.string() == "<s>", vocabulary[1].array()?.first?.string() == "<pad>",
      vocabulary[2].array()?.first?.string() == "</s>", vocabulary[3].array()?.first?.string() == "<unk>",
      vocabulary.last?.array()?.first?.string() == "<mask>",
      data.normalizer.type.string() == "Sequence", let normalizers = data.normalizer.normalizers.array(),
      normalizers.count == 2, normalizers[0].type.string() == "Precompiled",
      let map = normalizers[0].precompiledCharsmap.string(), map.utf8.count <= 8 << 20,
      let decodedMap = Data(base64Encoded: map), !decodedMap.isEmpty,
      normalizers[1].type.string() == "Replace", normalizers[1].pattern.Regex.string() == " {2,}",
      normalizers[1].content.string() == " ",
      data.preTokenizer.type.string() == "Metaspace", data.preTokenizer.replacement.string() == "▁",
      data.preTokenizer.addPrefixSpace.boolean() == true,
      data.decoder.type.string() == "Metaspace", data.decoder.replacement.string() == "▁",
      data.decoder.addPrefixSpace.boolean() == true,
      data.postProcessor.type.string() == "TemplateProcessing",
      let single = data.postProcessor.single.array(), let pair = data.postProcessor.pair.array(),
      single.count == 3, pair.count == 6 else { throw invalid() }
    var words = Set<BinaryDistinctString>()
    for entry in vocabulary {
      guard let tuple = entry.array(), tuple.count == 2, let word = tuple[0].string(),
        let score = tuple[1].floating() ?? tuple[1].integer().map(Float.init), score.isFinite,
        words.insert(BinaryDistinctString(word)).inserted else { throw invalid() }
    }
    guard words.contains(BinaryDistinctString("▁")) else { throw invalid() }
    for (template, order) in [(single, ["<s>", "A", "</s>"]), (pair, ["<s>", "A", "</s>", "</s>", "B", "</s>"])] {
      for (part, expected) in zip(template, order) {
        if expected == "A" || expected == "B" {
          guard part.Sequence.id.string() == expected, part.Sequence.typeId.integer() == 0,
            part.SpecialToken.isNull() else { throw invalid() }
        } else {
          guard part.SpecialToken.id.string() == expected, part.SpecialToken.typeId.integer() == 0,
            part.Sequence.isNull() else { throw invalid() }
        }
      }
    }
    guard let special = data.postProcessor.specialTokens.dictionary(),
      Set(special.keys) == Set([BinaryDistinctString("<s>"), BinaryDistinctString("</s>")]) else { throw invalid() }
    for (word, id) in [("<s>", 0), ("</s>", 2)] {
      guard let token = special[BinaryDistinctString(word)], token.id.string() == word,
        token.ids.array()?.compactMap({ $0.integer() }) == [id],
        token.tokens.array()?.compactMap({ $0.string() }) == [word] else { throw invalid() }
    }
    guard let added = data.addedTokens.array(), added.count == 5 else { throw invalid() }
    var ids = Set<Int>()
    for token in added {
      guard let id = token.id.integer(), [0, 1, 2, 3, vocabulary.count - 1].contains(id),
        ids.insert(id).inserted, token.content.string() == vocabulary[id].array()?.first?.string(),
        token.special.boolean() == true, token.normalized.boolean() == false,
        token.singleWord.boolean() == false, token.lstrip.boolean() == false,
        token.rstrip.boolean() == false else { throw invalid() }
    }
    return [0, 2]
  }
}
