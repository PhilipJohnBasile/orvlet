// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import Testing
@testable import OrvletEngine

@Suite struct NativeBertWordPieceTests {
  func data() throws -> [String: Any] {
    let json = #"""
    {"model":{"type":"WordPiece","unk_token":"[UNK]","continuing_subword_prefix":"##","max_input_chars_per_word":100,
      "vocab":{"[PAD]":0,"[UNK]":1,"[CLS]":2,"[SEP]":3,"[MASK]":4,"ѝ":5,"ѝ":6,"〈":7,"〈":8,"cafe":9,"猫":10,"a":11,"##a":12,".":13}},
      "normalizer":{"type":"BertNormalizer","lowercase":false,"strip_accents":null,"clean_text":true,"handle_chinese_chars":true},
      "pre_tokenizer":{"type":"BertPreTokenizer"},"decoder":{"type":"WordPiece","prefix":"##","cleanup":true},
      "post_processor":{"type":"BertProcessing","cls":["[CLS]",2],"sep":["[SEP]",3]},
      "added_tokens":[
        {"id":0,"content":"[PAD]","special":true,"normalized":false,"single_word":false,"lstrip":false,"rstrip":false},
        {"id":1,"content":"[UNK]","special":true,"normalized":false,"single_word":false,"lstrip":false,"rstrip":false},
        {"id":2,"content":"[CLS]","special":true,"normalized":false,"single_word":false,"lstrip":false,"rstrip":false},
        {"id":3,"content":"[SEP]","special":true,"normalized":false,"single_word":false,"lstrip":false,"rstrip":false},
        {"id":4,"content":"[MASK]","special":true,"normalized":false,"single_word":false,"lstrip":false,"rstrip":false}]}
    """#
    return try #require(JSONSerialization.jsonObject(with: Data(json.utf8)) as? [String: Any])
  }
  @Test func distinctUnicodeVocabularySurvivesAdmissionSerializationAndLookup() throws {
    let original = try data()
    _ = try NativeBertTaskSelection.tokenizerConfiguration(["tokenizer_class": "DistilBertTokenizer", "do_lower_case": false],
      data: original, vocabulary: 14, distil: true)
    let serialized = try JSONSerialization.data(withJSONObject: original)
    let reloaded = try #require(JSONSerialization.jsonObject(with: serialized) as? [String: Any])
    let tokenizer = try NativeBertWordPiece(data: reloaded, count: 14)
    #expect(tokenizer.vocabulary.count == 14)
    #expect(tokenizer.encode(text: "ѝ ѝ 〈 〈", addSpecialTokens: true) == [2, 5, 6, 7, 8, 3])
    #expect(tokenizer.convertTokenToId("ѝ") == 5 && tokenizer.convertTokenToId("ѝ") == 6)
    #expect(Array(try #require(tokenizer.convertIdToToken(6)).utf8) == Array("ѝ".utf8))
    #expect(tokenizer.encode(text: "", addSpecialTokens: true) == [2, 3])
  }
  @Test func scalarNormalizationSpecialTokensAndWholeUnknownWords() throws {
    var original = try data()
    let cased = try NativeBertWordPiece(data: original, count: 14)
    #expect(cased.encode(text: "a\u{0000}\u{200D}a\t猫a.[MASK]", addSpecialTokens: false) == [11, 12, 10, 11, 13, 4])
    #expect(cased.encode(text: String(repeating: "a", count: 101), addSpecialTokens: false) == [1])
    #expect(cased.encode(text: "aaZ", addSpecialTokens: false) == [1])
    original["normalizer"] = ["type": "BertNormalizer", "lowercase": true, "strip_accents": NSNull(),
      "clean_text": true, "handle_chinese_chars": true]
    let uncased = try NativeBertWordPiece(data: original, count: 14)
    #expect(uncased.encode(text: "CAFÉ [MASK] CAFE\u{301}", addSpecialTokens: true) == [2, 9, 4, 9, 3])
    #expect(uncased.decode(tokenIds: [2, 11, 12, 13, 3], skipSpecialTokens: true) == "aa.")
  }
  @Test func malformedVocabularyFlagsAndProcessorCannotChangeTokenSemantics() throws {
    for (section, key, value): (String, String, Any) in [
      ("model", "max_input_chars_per_word", true), ("model", "max_input_chars_per_word", 100.5),
      ("normalizer", "lowercase", 1), ("normalizer", "strip_accents", "false"),
      ("post_processor", "cls", ["[CLS]", 3]), ("post_processor", "type", "RobertaProcessing")
    ] {
      var original = try data(), part = try #require(try data()[section] as? [String: Any])
      part[key] = value; original[section] = part
      #expect(throws: (any Error).self) { try NativeBertWordPiece(data: original, count: 14) }
    }
    var original = try data(), added = try #require(try data()["added_tokens"] as? [[String: Any]])
    added[4]["normalized"] = true; original["added_tokens"] = added
    #expect(throws: (any Error).self) { try NativeBertWordPiece(data: original, count: 14) }
    #expect(throws: (any Error).self) { try NativeBertWordPiece(data: data(), count: 13) }
  }
  @Test func singleRecordCallsDisableSavedBatchPaddingAndTruncation() throws {
    var original = try data()
    original["padding"] = ["strategy": ["Fixed": 512], "direction": "Right", "pad_id": 0, "pad_token": "[PAD]", "pad_type_id": 0]
    original["truncation"] = ["direction": "Right", "max_length": 512, "strategy": "LongestFirst", "stride": 0]
    let tokenizer = try NativeBertWordPiece(data: original, count: 14)
    #expect(tokenizer.encode(text: "a", addSpecialTokens: true) == [2, 11, 3])
    #expect(tokenizer.encode(text: String(repeating: "a ", count: 513), addSpecialTokens: true).count == 515)
  }
}
