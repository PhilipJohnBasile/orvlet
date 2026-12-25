// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import Hub
import MLX
import Testing
import Tokenizers
@testable import OrvletEngine

@Suite struct MPNetEmbeddingTests {
  private var config: [String: Any] {
    ["model_type": "mpnet", "architectures": ["MPNetModel"], "hidden_act": "gelu", "pad_token_id": 1,
      "relative_attention_num_buckets": 32, "layer_norm_eps": 0.00001, "hidden_size": 4,
      "num_attention_heads": 2, "num_hidden_layers": 2, "intermediate_size": 8,
      "max_position_embeddings": 8, "vocab_size": 16]
  }

  @Test func refusesUnsupportedGraphsAndBooleanGeometry() throws {
    let geometry = try NativeMPNetGeometry.inspect(config)
    #expect(geometry.dimensions == 4 && geometry.heads == 2 && geometry.positions == 8)
    for (key, value) in [("hidden_size", true as Any), ("hidden_act", "relu"),
      ("relative_attention_num_buckets", 64), ("pad_token_id", 0),
      ("auto_map", ["AutoModel": "custom"]), ("type_vocab_size", 2)] {
      var altered = config; altered[key] = value
      #expect(throws: (any Error).self) { try NativeMPNetGeometry.inspect(altered) }
    }
  }

  @Test func completeTensorPayloadRejectsMissingHeadsOffsetsAndAlteredBuffer() throws {
    let geometry = try NativeMPNetGeometry.inspect(config)
    var header: [String: Any] = [:], cursor: UInt64 = 0
    for (name, shape) in geometry.expectedTensors.sorted(by: { $0.key < $1.key }) {
      let bytes = UInt64(shape.reduce(1, *) * 4)
      header[name] = ["shape": shape, "dtype": "F32", "data_offsets": [cursor, cursor + bytes]]
      cursor += bytes
    }
    #expect(geometry.expectedTensors["encoder.relative_attention_bias.weight"] == [32, 2])
    #expect(geometry.expectedTensors["embeddings.token_type_embeddings.weight"] == nil)
    header["embeddings.position_ids"] = ["shape": [1, 8], "dtype": "I64", "data_offsets": [cursor, cursor + 64]]
    cursor += 64
    try NativeEncoderRerankerSelection.validateShard(header, bytes: cursor,
      expected: geometry.expectedTensors, label: "MPNet", positionBuffer: "embeddings.position_ids")
    var missing = header; missing.removeValue(forKey: "pooler.dense.weight")
    #expect(throws: (any Error).self) {
      try NativeEncoderRerankerSelection.validateShard(missing, bytes: cursor,
        expected: geometry.expectedTensors, label: "MPNet", positionBuffer: "embeddings.position_ids")
    }
    var extra = header; extra["lm_head.bias"] = ["shape": [16], "dtype": "F32", "data_offsets": [0, 64]]
    #expect(throws: (any Error).self) {
      try NativeEncoderRerankerSelection.validateShard(extra, bytes: cursor,
        expected: geometry.expectedTensors, label: "MPNet", positionBuffer: "embeddings.position_ids")
    }
    var position = Data()
    for i in 0..<514 { var value = UInt64(i).littleEndian; withUnsafeBytes(of: &value) { position.append(contentsOf: $0) } }
    try NativeEncoderRerankerSelection.validatePositionBuffer(position, positions: 514, maximum: 8192, label: "MPNet")
    position[8] = 9
    #expect(throws: (any Error).self) {
      try NativeEncoderRerankerSelection.validatePositionBuffer(position, positions: 514, maximum: 8192, label: "MPNet")
    }
  }

  @Test func publishedRelativeBucketsAndPaddingPositions() {
    Device.withDefaultDevice(.gpu) {
      let distances = MLXArray([-256, -128, -64, -32, -16, -8, -7, -1, 0, 1, 7, 8, 16, 32, 64, 128, 256].map(Int32.init))
      let buckets = NativeMPNetEncoder.relativeBuckets(distances)
      buckets.eval()
      #expect(buckets.asArray(Int32.self) == [15, 15, 14, 12, 10, 8, 7, 1, 0, 17, 23, 24, 26, 28, 30, 31, 31])
      let positions = NativeMPNetEncoder.positions(MLXArray([0, 4, 1, 5, 1, 2].map(Int32.init)).reshaped(1, 6))
      positions.eval()
      #expect(positions.asArray(Int32.self) == [2, 3, 1, 4, 1, 5])
    }
  }

  @Test func publicWordPieceRetainsMPNetBoundariesAndRefusesAnotherGraph() throws {
    let original = Config(["tokenizer_class": "MPNetTokenizer", "bos_token": "<s>",
      "eos_token": "</s>", "unk_token": "[UNK]", "do_lower_case": true] as [NSString: Any])
    let data = Config([
      "model": ["type": "WordPiece", "unk_token": "[UNK]", "continuing_subword_prefix": "##",
        "max_input_chars_per_word": 100, "vocab": ["<s>": 0, "<pad>": 1, "</s>": 2, "<unk>": 3, "hello": 4, "[UNK]": 5]],
      "normalizer": ["type": "BertNormalizer", "clean_text": true, "handle_chinese_chars": true,
        "lowercase": true, "strip_accents": NSNull()], "pre_tokenizer": ["type": "BertPreTokenizer"],
      "post_processor": ["type": "RobertaProcessing", "cls": ["<s>", 0], "sep": ["</s>", 2], "add_prefix_space": false],
      "decoder": ["type": "WordPiece", "prefix": "##", "cleanup": true],
    ] as [NSString: Any])
    let selected = try NativeMLXTokenizerLoader.mpnetConfiguration(original, data: data, vocabulary: 6)
    #expect(original.tokenizerClass.string() == "MPNetTokenizer" && selected.tokenizerClass.string() == "BertTokenizer")
    let adapted = NativeMLXTokenizerLoader.mpnetTokenizerData(data)
    #expect(data.postProcessor.type.string() == "RobertaProcessing")
    #expect(adapted.postProcessor.type.string() == "TemplateProcessing")
    let tokenizer = try PreTrainedTokenizer(tokenizerConfig: selected, tokenizerData: adapted)
    #expect(tokenizer.encode(text: "HELLO", addSpecialTokens: true) == [0, 4, 2])
    #expect(tokenizer.encode(text: "HELLO", addSpecialTokens: false) == [4])
    #expect(tokenizer.encode(text: "", addSpecialTokens: false) == [])
    #expect(tokenizer.encode(text: "", addSpecialTokens: true) == [0, 2])
    #expect(tokenizer.encode(text: "UNKNOWN", addSpecialTokens: true) == [0, 5, 2])
    // Hub synthesizes this spelling when tokenizer_config.json omits tokenizer_class.
    let inferred = Config(["tokenizer_class": "MpnetTokenizer"] as [NSString: Any])
    let templateChoice = try NativeMLXTokenizerLoader.mpnetConfiguration(inferred, data: adapted, vocabulary: 6)
    #expect(templateChoice.tokenizerClass.string() == "BertTokenizer")
    #expect(throws: (any Error).self) { try NativeMLXTokenizerLoader.mpnetConfiguration(original, data: data, vocabulary: 7) }
    #expect(throws: (any Error).self) { try NativeMLXTokenizerLoader.mpnetConfiguration(original, data: Config([:] as [NSString: Any])) }
  }

  @Test func discoveryOffersOnlyTheSentenceTask() async throws {
    let ready = await NativeModelReadiness.assess(try JSONSerialization.data(withJSONObject: config), hasProcessor: false)
    #expect(ready.embeddingCandidate && ready.loader == nil)
    var tagged = config; tagged["architectures"] = ["MPNetForMaskedLM"]
    let historical = await NativeModelReadiness.assess(try JSONSerialization.data(withJSONObject: tagged), hasProcessor: false)
    #expect(historical.embeddingCandidate && historical.loader == nil)
  }
}
