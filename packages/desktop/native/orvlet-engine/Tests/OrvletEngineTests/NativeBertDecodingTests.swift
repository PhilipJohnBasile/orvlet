// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import Hub
import Testing
import Tokenizers
@testable import OrvletEngine

@Suite struct NativeBertDecodingTests {
  private let spellings = ["[PAD]", "[UNK]", "[CLS]", "[SEP]", "[MASK]", "Earth", "'", "s", "water", "isn", "t", "blue", "!", "play", "##ing", ",", ".", "##s", "地", "球", "水", "，", "生", "命", "！", "?"]

  private func data() -> [String: Any] {
    let vocabulary = Dictionary(uniqueKeysWithValues: spellings.enumerated().map { ($0.element, $0.offset) })
    let added = spellings.prefix(5).enumerated().map { index, token in
      ["id": index, "content": token, "special": true, "single_word": false,
        "lstrip": false, "rstrip": false, "normalized": false] as [String: Any]
    }
    return ["model": ["type": "WordPiece", "unk_token": "[UNK]", "vocab": vocabulary,
      "continuing_subword_prefix": "##", "max_input_chars_per_word": 100],
      "normalizer": ["type": "BertNormalizer", "lowercase": false, "strip_accents": NSNull(),
        "clean_text": true, "handle_chinese_chars": true],
      "pre_tokenizer": ["type": "BertPreTokenizer"],
      "post_processor": ["type": "BertProcessing", "cls": ["[CLS]", 2], "sep": ["[SEP]", 3]],
      "decoder": ["type": "WordPiece", "prefix": "##", "cleanup": true],
      "added_tokens": added]
  }

  private func selected(_ patch: [String: Any] = [:]) throws -> [String: Any] {
    try NativeBertTaskSelection.tokenizerConfiguration(
      ["do_lower_case": false].merging(patch) { _, next in next }, data: data(), vocabulary: spellings.count)
  }

  private func tokenizer(_ patch: [String: Any] = [:]) throws -> NativeMLXTokenizer {
    try NativeMLXTokenizer(upstream: PreTrainedTokenizer(
      tokenizerConfig: Config(try selected(patch) as [NSString: Any]), tokenizerData: Config(data() as [NSString: Any])))
  }

  @Test func missingFinalCleanupKeepsThePublishedWordPieceStage() throws {
    let config = try selected()
    #expect(NativeBertWordPiece.boolean(config["clean_up_tokenization_spaces"]) == false)
    #expect((data()["decoder"] as? [String: Any])?["cleanup"] as? Bool == true)
    let words = try tokenizer()
    #expect(words.decode(tokenIds: [2, 5, 6, 7, 8, 9, 6, 10, 11, 12, 3], skipSpecialTokens: true)
      == "Earth ' s water isn ' t blue!")
  }

  @Test func explicitFinalCleanupBooleansArePreservedPerCheckpoint() throws {
    for flag in [false, true] {
      #expect(NativeBertWordPiece.boolean(try selected(["clean_up_tokenization_spaces": flag])["clean_up_tokenization_spaces"]) == flag)
      let words = try tokenizer(["clean_up_tokenization_spaces": flag])
      #expect(words.decode(tokenIds: [5, 6, 7, 8, 9, 6, 10, 11, 12], skipSpecialTokens: true)
        == (flag ? "Earth's water isn't blue!" : "Earth ' s water isn ' t blue!"))
    }
  }

  @Test func wordPieceAndPunctuationDoNotBecomeWholeStringCleanup() throws {
    let words = try tokenizer()
    #expect(words.decode(tokenIds: [13, 14, 15, 8, 16], skipSpecialTokens: true) == "playing, water.")
    #expect(words.decode(tokenIds: [14], skipSpecialTokens: true) == "##ing")
    #expect(words.decode(tokenIds: [18, 19, 20, 21, 22, 23, 24], skipSpecialTokens: true) == "地 球 水 ， 生 命 ！")
    #expect(words.decode(tokenIds: [2, 13, 14, 3, 8, 16, 3], skipSpecialTokens: true) == "playing water.")
  }

  @Test func malformedCleanupFlagsFailBeforeAConstructorCanChooseAnotherDefault() throws {
    for value: Any in [NSNull(), "false", 0, 1, 0.5, [false]] {
      #expect(throws: (any Error).self) { try selected(["clean_up_tokenization_spaces": value]) }
    }
  }
}
