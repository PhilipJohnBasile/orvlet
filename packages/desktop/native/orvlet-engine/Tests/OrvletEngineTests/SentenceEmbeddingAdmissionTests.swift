// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import Hub
import Testing
import Tokenizers
@testable import OrvletEngine

@Suite struct SentenceEmbeddingAdmissionTests {
  @Test func originalEncoderNamesRetainAllExpectedTensorsAndNoClassifier() throws {
    let geometry = NativeEncoderRerankerSelection.Geometry(dimensions: 4, heads: 2, layers: 2,
      intermediate: 8, positions: 8, vocabulary: 16, types: 2)
    let expected = NativeBertSentenceAdmission.expected(geometry)
    #expect(!expected.keys.contains(where: { $0.hasPrefix("classifier.") }))
    #expect(expected["bert.pooler.dense.weight"] == [4, 4])
    var header: [String: Any] = [:], cursor: UInt64 = 0
    for name in expected.keys.sorted() {
      let shape = try #require(expected[name])
      let size = UInt64(shape.reduce(1, *) * 4)
      header[String(name.dropFirst(5))] = ["shape": shape, "dtype": "F32", "data_offsets": [cursor, cursor + size]]
      cursor += size
    }
    let normalized = try NativeBertSentenceAdmission.canonicalHeader(header)
    try NativeEncoderRerankerSelection.validateShard(normalized, bytes: cursor, expected: expected)
    var missing = normalized
    missing.removeValue(forKey: "bert.pooler.dense.weight")
    #expect(throws: (any Error).self) {
      try NativeEncoderRerankerSelection.validateShard(missing, bytes: cursor, expected: expected)
    }
    #expect(throws: (any Error).self) {
      try NativeBertSentenceAdmission.canonicalHeader(["bert.embeddings.word_embeddings.weight": [:], "embeddings.word_embeddings.weight": [:]])
    }
  }

  @Test func genericUnigramKeepsMetadataAndRejectsCustomCode() throws {
    let original = Config(["tokenizer_class": "PreTrainedTokenizerFast", "unk_token": "<unk>",
      "model_max_length": 512, "do_lower_case": true] as [NSString: Any])
    let selected = try NativeMLXTokenizerLoader.genericUnigramConfiguration(original)
    #expect(selected.tokenizerClass.string() == "XLMRobertaTokenizer")
    #expect(selected.unkToken.string() == original.unkToken.string())
    #expect(selected.modelMaxLength.integer() == 512)
    #expect(selected.doLowerCase.boolean() == true)
    #expect(original.tokenizerClass.string() == "PreTrainedTokenizerFast")
    #expect(throws: (any Error).self) {
      try NativeMLXTokenizerLoader.genericUnigramConfiguration(Config(["auto_map": ["AutoTokenizer": "custom"]] as [NSString: Any]))
    }
  }

  @Test func malformedGenericUnigramIsRefusedBeforeTokenizerConstruction() throws {
    #expect(throws: (any Error).self) { try NativeMLXTokenizerLoader.validateGenericUnigram(Config([:] as [NSString: Any])) }
    #expect(throws: (any Error).self) {
      try NativeMLXTokenizerLoader.validateGenericUnigram(Config(["model": ["type": "Unigram", "vocab": [["token", 0]], "unk_id": 9]] as [NSString: Any]))
    }
  }

  private static func xlmConfig() -> Config {
    Config(["tokenizer_class": "XLMRobertaTokenizer", "bos_token": "<s>", "cls_token": "<s>",
      "eos_token": "</s>", "sep_token": "</s>", "pad_token": "<pad>", "unk_token": "<unk>",
      "model_max_length": 512, "sp_model_kwargs": [:]] as [NSString: Any])
  }

  private static func xlmGraph() -> [NSString: Any] {
    let vocabulary: [[Any]] = [["<s>", 0.0], ["<pad>", 0.0], ["</s>", 0.0], ["<unk>", 0.0],
      ["▁hello", -1.0], ["▁world", -2.0], ["▁", -3.0], ["<mask>", 0.0]]
    let marker: (String) -> [String: Any] = { ["SpecialToken": ["id": $0, "type_id": 0]] }
    let sequence: (String) -> [String: Any] = { ["Sequence": ["id": $0, "type_id": 0]] }
    let added: [[String: Any]] = [0, 1, 2, 3, 7].map { id in
      ["id": id, "content": vocabulary[id][0], "single_word": false, "lstrip": false,
        "rstrip": false, "normalized": false, "special": true]
    }
    return [
      "version": "1.0", "model": ["type": "Unigram", "unk_id": 3, "vocab": vocabulary],
      "normalizer": ["type": "Sequence", "normalizers": [
        ["type": "Precompiled", "precompiled_charsmap": "AQ=="],
        ["type": "Replace", "pattern": ["Regex": " {2,}"], "content": " "],
      ]],
      "pre_tokenizer": ["type": "Metaspace", "replacement": "▁", "add_prefix_space": true],
      "decoder": ["type": "Metaspace", "replacement": "▁", "add_prefix_space": true],
      "post_processor": ["type": "TemplateProcessing",
        "single": [marker("<s>"), sequence("A"), marker("</s>")],
        "pair": [marker("<s>"), sequence("A"), marker("</s>"), marker("</s>"), sequence("B"), marker("</s>")],
        "special_tokens": ["<s>": ["id": "<s>", "ids": [0], "tokens": ["<s>"]],
          "</s>": ["id": "</s>", "ids": [2], "tokens": ["</s>"]]]],
      "added_tokens": added,
    ]
  }

  @Test func originalXLMEmptyBoundaryOmitsMetaspaceButNonemptyUsesPublicTokenizer() throws {
    let config = Self.xlmConfig(), data = Config(Self.xlmGraph())
    let boundaries = try NativeXLMRobertaSentenceTokenizer.emptyBoundary(config, data: data)
    let upstream = try PreTrainedTokenizer(tokenizerConfig: config, tokenizerData: data)
    let native = NativeMLXTokenizer(upstream: upstream, emptySentenceBoundary: boundaries)
    #expect(upstream.encode(text: "", addSpecialTokens: false) == [6])
    #expect(native.encode(text: "", addSpecialTokens: false).isEmpty)
    #expect(native.encode(text: "", addSpecialTokens: true) == [0, 2])
    for text in ["hello world", " hello  world ", "<s>", "世界"] {
      for special in [true, false] {
        #expect(native.encode(text: text, addSpecialTokens: special) == upstream.encode(text: text, addSpecialTokens: special))
      }
    }
    let unchanged = NativeMLXTokenizer(upstream: upstream)
    #expect(unchanged.encode(text: "", addSpecialTokens: false) == [6])
  }

  @Test func XLMGraphRejectsChangedNormalizationMarkersVocabularyAndCustomCode() throws {
    let config = Self.xlmConfig()
    var wrongNormalizer = Self.xlmGraph()
    wrongNormalizer["normalizer"] = ["type": "Sequence", "normalizers": [
      ["type": "Precompiled", "precompiled_charsmap": "AQ=="],
      ["type": "Replace", "pattern": ["Regex": " +"], "content": " "],
    ]]
    var wrongTemplate = Self.xlmGraph()
    wrongTemplate["post_processor"] = ["type": "TemplateProcessing", "single": [], "pair": []]
    var wrongWords = Self.xlmGraph()
    wrongWords["model"] = ["type": "Unigram", "unk_id": 3,
      "vocab": [["<s>", 0.0], ["<pad>", 0.0], ["</s>", 0.0], ["<unk>", 0.0],
        ["▁", -1.0], ["▁", -2.0], ["<mask>", 0.0]]]
    var wrongAdded = Self.xlmGraph()
    var added = try #require(wrongAdded["added_tokens"] as? [[String: Any]])
    added[4]["id"] = 2
    wrongAdded["added_tokens"] = added
    for graph in [wrongNormalizer, wrongTemplate, wrongWords, wrongAdded] {
      #expect(throws: (any Error).self) { try NativeXLMRobertaSentenceTokenizer.emptyBoundary(config, data: Config(graph)) }
    }
    var custom = try #require(config.dictionary())
    custom["auto_map"] = Config(["AutoTokenizer": "custom"] as [NSString: Any])
    #expect(throws: (any Error).self) {
      try NativeXLMRobertaSentenceTokenizer.emptyBoundary(Config(custom), data: Config(Self.xlmGraph()))
    }
  }
}
