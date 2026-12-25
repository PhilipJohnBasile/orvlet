// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import Testing
@testable import OrvletEngine

@Suite(.serialized) struct HF2000WhisperBatchTests {
  private func config(width: Int = 384, layers: Int = 4, heads: Int = 6) -> [String: Any] {
    ["model_type": "whisper", "architectures": ["WhisperForConditionalGeneration"],
      "is_encoder_decoder": true, "activation_function": "gelu", "scale_embedding": false,
      "d_model": width, "num_mel_bins": 80, "max_source_positions": 1500,
      "encoder_attention_heads": heads, "encoder_layers": layers, "decoder_attention_heads": heads,
      "decoder_layers": layers, "max_target_positions": 448, "vocab_size": 51865,
      "encoder_ffn_dim": 4 * width, "decoder_ffn_dim": 4 * width]
  }

  private func header(_ layout: WhisperHuggingFaceLayout) -> ([String: Any], Int) {
    var result: [String: Any] = [:], cursor = 0
    for name in layout.expected.keys.sorted() {
      let shape = layout.expected[name]!, bytes = shape.reduce(4, *)
      result[name] = ["dtype": "F32", "shape": shape, "data_offsets": [cursor, cursor + bytes]]
      cursor += bytes
    }
    return (result, cursor)
  }

  @Test func admitsCompleteFrozenTinyBaseSmallGeometries() throws {
    for (width, layers, heads, tensors) in [(384, 4, 6, 167), (512, 6, 8, 245), (768, 12, 12, 479)] {
      let layout = try WhisperHuggingFaceLayout(config: config(width: width, layers: layers, heads: heads))
      #expect(layout.expected.count == tensors)
      #expect(layout.geometry.audioWidth == width && layout.geometry.textWidth == width)
      #expect(layout.geometry.audioContext == 1500 && layout.geometry.textContext == 448)
      let (original, bytes) = header(layout)
      try layout.validate(header: original, payloadBytes: bytes)
      #expect(layout.expected["model.decoder.embed_tokens.weight"] == [51865, width])
      #expect(layout.expected["proj_out.weight"] == nil)
    }
  }

  @Test func preservesQKVAndCrossKVOrderAndAbsentKeyBias() throws {
    let layout = try WhisperHuggingFaceLayout(config: config())
    let qkv = try #require(layout.plans["encoder/layer_0/self_attention/linear_0/weight"])
    #expect(qkv.shape == [1152, 384])
    #expect(qkv.sources == ["model.encoder.layers.0.self_attn.q_proj.weight",
      "model.encoder.layers.0.self_attn.k_proj.weight", "model.encoder.layers.0.self_attn.v_proj.weight"])
    let biases = try #require(layout.plans["decoder/layer_0/self_attention/linear_0/bias"])
    #expect(biases.sources == ["model.decoder.layers.0.self_attn.q_proj.bias", nil,
      "model.decoder.layers.0.self_attn.v_proj.bias"])
    let cross = try #require(layout.plans["decoder/layer_0/attention/linear_1/weight"])
    #expect(cross.sources == ["model.decoder.layers.0.encoder_attn.k_proj.weight",
      "model.decoder.layers.0.encoder_attn.v_proj.weight"])
    #expect(layout.expected.keys.allSatisfy { !$0.hasSuffix("k_proj.bias") })
  }

  @Test func refusesMissingExtraWrongDtypeAndOverlappingOriginalTensors() throws {
    let layout = try WhisperHuggingFaceLayout(config: config())
    let (valid, bytes) = header(layout)
    var missing = valid
    missing.removeValue(forKey: "model.decoder.layers.3.fc2.weight")
    #expect(throws: CoreFailure.self) { try layout.validate(header: missing, payloadBytes: bytes) }
    var extra = valid
    extra["proj_out.weight"] = ["dtype": "F32", "shape": [51865, 384], "data_offsets": [0, 0]]
    #expect(throws: CoreFailure.self) { try layout.validate(header: extra, payloadBytes: bytes) }
    var quantized = valid
    var tensor = try #require(quantized["model.decoder.embed_tokens.weight"] as? [String: Any])
    tensor["dtype"] = "I8"; quantized["model.decoder.embed_tokens.weight"] = tensor
    #expect(throws: CoreFailure.self) { try layout.validate(header: quantized, payloadBytes: bytes) }
    var overlap = valid
    tensor = try #require(overlap["model.encoder.conv1.weight"] as? [String: Any])
    tensor["data_offsets"] = [0, 384 * 80 * 3 * 4]; overlap["model.encoder.conv1.weight"] = tensor
    #expect(throws: CoreFailure.self) { try layout.validate(header: overlap, payloadBytes: bytes) }
    #expect(throws: CoreFailure.self) { try layout.validate(header: valid, payloadBytes: bytes + 4) }
  }

  @Test func refusesRemoteCustomUntiedAndInvalidGeometry() {
    for (key, value) in [("auto_map", ["AutoModel": "custom.Code"] as Any),
      ("tie_word_embeddings", false as Any), ("scale_embedding", true as Any),
      ("activation_function", "relu" as Any), ("encoder_attention_heads", 7 as Any),
      ("d_model", true as Any), ("d_model", 384.5 as Any), ("d_model", Double.infinity as Any),
      ("tie_word_embeddings", "false" as Any), ("tie_word_embeddings", 1 as Any),
      ("scale_embedding", "true" as Any), ("scale_embedding", 0 as Any),
      ("is_encoder_decoder", 1 as Any), ("num_mel_bins", 128 as Any)] {
      var changed = config(); changed[key] = value
      #expect(throws: CoreFailure.self) { try WhisperHuggingFaceLayout(config: changed) }
    }
  }

  @Test func rejectsBooleanFractionalAndNonfiniteHeaderNumbers() throws {
    let layout = try WhisperHuggingFaceLayout(config: config())
    let (valid, bytes) = header(layout)
    let name = "model.encoder.conv1.bias"
    for value in [true as Any, 384.5 as Any, Double.infinity as Any, Double.nan as Any] {
      var changed = valid
      var tensor = try #require(changed[name] as? [String: Any])
      tensor["shape"] = [value]; changed[name] = tensor
      #expect(throws: CoreFailure.self) { try layout.validate(header: changed, payloadBytes: bytes) }
    }
    let first = try #require(valid.keys.sorted().first)
    let original = try #require(valid[first] as? [String: Any])
    let range = try #require(original["data_offsets"] as? [Int])
    for value in [false as Any, 0.5 as Any, Double.infinity as Any, Double.nan as Any] {
      var changed = valid, tensor = original
      tensor["data_offsets"] = [value, range[1]]; changed[first] = tensor
      #expect(throws: CoreFailure.self) { try layout.validate(header: changed, payloadBytes: bytes) }
    }
    #expect(WhisperHuggingFaceLayout.integer(true) == nil)
    #expect(WhisperHuggingFaceLayout.boolean(1) == nil)
    #expect(WhisperHuggingFaceLayout.integer(384.0) == 384)
  }

  @Test func reservesOriginalLazyFusionDestinationsAndAbsentBiasSources() throws {
    for (width, layers, heads) in [(384, 4, 6), (512, 6, 8), (768, 12, 12)] {
      let layout = try WhisperHuggingFaceLayout(config: config(width: width, layers: layers, heads: heads))
      // Encoder QKV + decoder QKV/KV destinations, plus one absent K bias per fusion.
      let expected = UInt64((8 * layers * (width * width + width) + 3 * layers * width) * 4)
      #expect(layout.projectionWorkingBytes == expected)
    }
  }

  @Test func refusesUnsupportedDitherWithoutChangingOriginalZeroDefault() throws {
    try WhisperHuggingFaceLayout.validateDither([:])
    try WhisperHuggingFaceLayout.validateDither(["dither": 0])
    try WhisperHuggingFaceLayout.validateDither(["dither": 0.0])
    for raw in [0.01 as Any, -0.01 as Any, true as Any, false as Any, "0" as Any,
      Double.nan as Any, Double.infinity as Any, NSNull() as Any] {
      #expect(throws: CoreFailure.self) { try WhisperHuggingFaceLayout.validateDither(["dither": raw]) }
    }
  }

  @Test func requiresCompleteHFVocabularyAndPreservesIdenticalAddedMappings() throws {
    let base: [String: Any] = ["ordinary": 0, "<|nospeech|>": 1, "other": 2]
    let original: [String: Any] = ["model": ["type": "BPE", "vocab": base],
      "added_tokens": [["id": 1, "content": "<|nospeech|>"]]]
    try WhisperHuggingFaceLayout.validateVocabulary(original, size: 3)
    for raw in [-1 as Any, 3 as Any, true as Any, 0.5 as Any, Double.nan as Any, Double.infinity as Any] {
      var changed = original, vocabulary = base
      vocabulary["ordinary"] = raw; changed["model"] = ["type": "BPE", "vocab": vocabulary]
      #expect(throws: CoreFailure.self) { try WhisperHuggingFaceLayout.validateVocabulary(changed, size: 3) }
    }
    var missing = original, vocabulary = base
    vocabulary.removeValue(forKey: "ordinary"); missing["model"] = ["type": "BPE", "vocab": vocabulary]
    #expect(throws: CoreFailure.self) { try WhisperHuggingFaceLayout.validateVocabulary(missing, size: 3) }
    var duplicate = original; duplicate["model"] = ["type": "BPE", "vocab": ["ordinary": 0, "<|nospeech|>": 1, "other": 0]]
    #expect(throws: CoreFailure.self) { try WhisperHuggingFaceLayout.validateVocabulary(duplicate, size: 3) }
    for added: Any in [[["id": -1, "content": "<|nospeech|>"]],
      [["id": 2, "content": "<|nospeech|>"]], [["id": 1, "content": "conflicting"]],
      [["content": "missing-id"]], "malformed"] {
      var changed = original; changed["added_tokens"] = added
      #expect(throws: CoreFailure.self) { try WhisperHuggingFaceLayout.validateVocabulary(changed, size: 3) }
    }
    var noSpeech = original; noSpeech["model"] = ["type": "BPE", "vocab": ["ordinary": 0, "unknown": 1, "other": 2]]
    noSpeech["added_tokens"] = [] as [Any]
    #expect(throws: CoreFailure.self) { try WhisperHuggingFaceLayout.validateVocabulary(noSpeech, size: 3) }
  }

  @Test func rejectsAmbiguousFolderAndTracksOriginalMetadataReplacement() throws {
    let folder = FileManager.default.temporaryDirectory.appendingPathComponent("orvlet-whisper-hf-\(UUID().uuidString)")
    try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: folder) }
    try Data([0]).write(to: folder.appendingPathComponent("model.safetensors"))
    try Data([0]).write(to: folder.appendingPathComponent("model.bin"))
    #expect(throws: CoreFailure.self) { try WhisperCheckpoint(directory: folder) }
    try FileManager.default.removeItem(at: folder.appendingPathComponent("model.bin"))
    let before = WhisperCheckpoint.identity(of: folder)
    try Data("{}".utf8).write(to: folder.appendingPathComponent("generation_config.json"))
    #expect(WhisperCheckpoint.identity(of: folder) != before)
    #expect(before.count == WhisperCheckpoint.huggingFaceFiles.count)
  }

  @Test func fusesSyntheticOriginalPayloadOnCPUWithoutAddingLearnedBias() throws {
    let layout = try WhisperHuggingFaceLayout(config: config(width: 64, layers: 1, heads: 1))
    let (original, bytes) = header(layout)
    var payload = Data(count: bytes)
    for (suffix, value) in [("q_proj.weight", Float(1)), ("k_proj.weight", Float(2)),
      ("v_proj.weight", Float(3)), ("q_proj.bias", Float(4)), ("v_proj.bias", Float(5))] {
      let name = "model.encoder.layers.0.self_attn." + suffix
      let tensor = try #require(original[name] as? [String: Any])
      let range = try #require(tensor["data_offsets"] as? [Int])
      var word = value.bitPattern.littleEndian
      withUnsafeBytes(of: &word) { data in
        for index in stride(from: range[0], to: range[1], by: 4) { payload.replaceSubrange(index..<(index + 4), with: data) }
      }
    }
    var encoded = try JSONSerialization.data(withJSONObject: original, options: [.sortedKeys])
    encoded.append(contentsOf: repeatElement(UInt8(32), count: (8 - encoded.count % 8) % 8))
    var size = UInt64(encoded.count).littleEndian, file = Data()
    withUnsafeBytes(of: &size) { file.append(contentsOf: $0) }
    file.append(encoded); file.append(payload)
    let url = FileManager.default.temporaryDirectory.appendingPathComponent("whisper-hf-\(UUID().uuidString).safetensors")
    try file.write(to: url); defer { try? FileManager.default.removeItem(at: url) }
    let weights = try WhisperHuggingFaceFile(url: url, layout: layout)
    try Device.withDefaultDevice(.cpu) {
      let qkv = try weights.tensor("encoder/layer_0/self_attention/linear_0/weight", shape: [192, 64]).asArray(Float.self)
      #expect(qkv == [Float](repeating: 1, count: 4096) + [Float](repeating: 2, count: 4096) + [Float](repeating: 3, count: 4096))
      let bias = try weights.tensor("encoder/layer_0/self_attention/linear_0/bias").asArray(Float.self)
      #expect(bias == [Float](repeating: 4, count: 64) + [Float](repeating: 0, count: 64) + [Float](repeating: 5, count: 64))
    }
  }

  @Test(.enabled(if: ProcessInfo.processInfo.environment["ORVLET_TEST_WHISPER_METADATA"] != nil))
  func validatesActualFrozenPublicHeadersWithoutLoadingWeights() throws {
    let root = URL(fileURLWithPath: try #require(ProcessInfo.processInfo.environment["ORVLET_TEST_WHISPER_METADATA"]))
    for (name, revision) in [("tiny", "169d4a4341b33bc18d8881c4b69c2e104e1cc0af"),
      ("base", "e37978b90ca9030d5170a5c07aadb050351a65bb"), ("small", "973afd24965f72e36ca33b3055d56a652f456b4d")] {
      let folder = root.appendingPathComponent("openai--whisper-" + name).appendingPathComponent(revision)
      let config = try #require(JSONSerialization.jsonObject(with: Data(contentsOf: folder.appendingPathComponent("config.json"))) as? [String: Any])
      let header = try #require(JSONSerialization.jsonObject(with: Data(contentsOf: folder.appendingPathComponent("model.safetensors.header.json"))) as? [String: Any])
      let layout = try WhisperHuggingFaceLayout(config: config)
      let tokenizerData = try Data(contentsOf: folder.appendingPathComponent("tokenizer.json"))
      let tokenizer = try #require(JSONSerialization.jsonObject(with: tokenizerData) as? [String: Any])
      try WhisperHuggingFaceLayout.validateVocabulary(tokenizer, size: layout.geometry.vocabularySize)
      let frontData = try Data(contentsOf: folder.appendingPathComponent("preprocessor_config.json"))
      let front = try #require(JSONSerialization.jsonObject(with: frontData) as? [String: Any])
      try WhisperHuggingFaceLayout.validateDither(front)
      let offsets = header.values.compactMap { ($0 as? [String: Any])?["data_offsets"] as? [Int] }
      let maximum = offsets.map { $0[1] }.max()
      let bytes = try #require(maximum)
      try layout.validate(header: header, payloadBytes: bytes)
      #expect(header.keys.filter { $0 != "__metadata__" }.count == layout.expected.count)
    }
  }
}
