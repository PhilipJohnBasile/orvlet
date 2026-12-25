// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import Testing
@testable import OrvletEngine

struct QwenLegacyGGUFTests {
  private enum Value {
    case string(String), integer(UInt64, type: UInt32 = 10)
  }

  private func metadata(context: UInt64 = 32768) -> [String: Value] {
    ["general.architecture": .string("qwen"), "general.name": .string("Qwen-7B-Chat"),
      "tokenizer.ggml.model": .string("gpt2"),
      "tokenizer.chat_template": .string("{{ messages[0]['content'] }}"),
      "qwen.block_count": .integer(2), "qwen.embedding_length": .integer(16),
      "qwen.attention.head_count": .integer(2), "qwen.attention.head_count_kv": .integer(2),
      "qwen.attention.key_length": .integer(8), "qwen.attention.value_length": .integer(8),
      "qwen.rope.dimension_count": .integer(8), "qwen.feed_forward_length": .integer(48),
      "qwen.context_length": .integer(context)]
  }

  private func tensors() -> [String: [UInt64]] {
    var result: [String: [UInt64]] = ["token_embd.weight": [16, 32],
      "output_norm.weight": [16], "output.weight": [16, 32]]
    for layer in 0..<2 {
      let prefix = "blk.\(layer)."
      result[prefix + "attn_norm.weight"] = [16]
      result[prefix + "attn_qkv.weight"] = [16, 48]
      result[prefix + "attn_qkv.bias"] = [48]
      result[prefix + "attn_output.weight"] = [16, 16]
      result[prefix + "ffn_norm.weight"] = [16]
      result[prefix + "ffn_gate.weight"] = [16, 24]
      result[prefix + "ffn_up.weight"] = [16, 24]
      result[prefix + "ffn_down.weight"] = [24, 16]
    }
    return result
  }

  /// Containers have real graph tensor shapes but zero weights and no usable tokenizer tables.
  /// They exercise metadata admission, never checkpoint inference.
  private func fixture(_ values: [String: Value], tensors: [String: [UInt64]], at destination: URL? = nil) throws -> URL {
    var bytes = Data("GGUF".utf8)
    func integer(_ value: UInt64, _ count: Int) {
      for index in 0..<count { bytes.append(UInt8(truncatingIfNeeded: value >> (index * 8))) }
    }
    func string(_ value: String) { let data = Data(value.utf8); integer(UInt64(data.count), 8); bytes.append(data) }
    integer(3, 4); integer(UInt64(tensors.count), 8); integer(UInt64(values.count), 8)
    for (key, value) in values.sorted(by: { $0.key < $1.key }) {
      string(key)
      switch value {
      case .string(let value): integer(8, 4); string(value)
      case .integer(let value, let type):
        integer(UInt64(type), 4); integer(value, type == 2 ? 2 : (type == 10 ? 8 : 4))
      }
    }
    var offset: UInt64 = 0
    for (name, dimensions) in tensors.sorted(by: { $0.key < $1.key }) {
      string(name); integer(UInt64(dimensions.count), 4)
      for dimension in dimensions { integer(dimension, 8) }
      integer(0, 4); integer(offset, 8)
      offset += (dimensions.reduce(1, *) * 4 + 31) / 32 * 32
    }
    while !bytes.count.isMultiple(of: 32) { bytes.append(0) }
    bytes.append(Data(repeating: 0, count: Int(offset)))
    let url = destination ?? FileManager.default.temporaryDirectory.appendingPathComponent("qwen-legacy-\(UUID().uuidString).gguf")
    try bytes.write(to: url)
    return url
  }

  @Test func originalPackedAttentionUsesFullMHAAndBoundedContext() throws {
    let windows: [(UInt64, Int)] = [(32768, 2048), (8192, 2048), (1024, 1024)]
    for (declared, admitted) in windows {
      let url = try fixture(metadata(context: declared), tensors: tensors())
      defer { try? FileManager.default.removeItem(at: url) }
      let model = try GGUFModelMetadata.inspect(url)
      #expect(model.architecture == "qwen")
      #expect(model.contextTokens == admitted)
      #expect(model.kvBytesPerToken == 128)
      #expect(model.attentionLayers == 2 && model.recurrentLayers == 0 && model.draftLayers == 0)
      #expect(model.recurrentStateBytes == 0)
    }
  }

  @Test func selectionAndTurnReservationKeepTheQualifiedCeilingAndIdentity() async throws {
    let url = try fixture(metadata(), tensors: tensors())
    defer { try? FileManager.default.removeItem(at: url) }
    let original = try Data(contentsOf: url)
    let selected = try await LocalMLXModel.inspect(url)
    let repeated = try await LocalMLXModel.inspect(url)
    #expect(selected.contextTokens == 2048 && selected.gguf?.contextTokens == 2048)
    #expect(selected.identity == repeated.identity && selected.identity.count == 64)
    #expect(try Data(contentsOf: url) == original)
    #expect(try selected.generationEstimate(tokens: 2048).cacheBytes == 262144)
    #expect(throws: CoreFailure.self) { try selected.generationEstimate(tokens: 2049) }
  }

  @Test func everyLayerRequiresPackedBiasAndExactTensorDimensions() throws {
    var missingBias = tensors(); missingBias.removeValue(forKey: "blk.1.attn_qkv.bias")
    var splitAttention = tensors(); splitAttention.removeValue(forKey: "blk.0.attn_qkv.weight")
    splitAttention["blk.0.attn_q.weight"] = [16, 16]
    var wrongBias = tensors(); wrongBias["blk.1.attn_qkv.bias"] = [16]
    var wrongFFN = tensors(); wrongFFN["blk.1.ffn_down.weight"] = [48, 16]
    for weights in [missingBias, splitAttention, wrongBias, wrongFFN] {
      let url = try fixture(metadata(), tensors: weights)
      defer { try? FileManager.default.removeItem(at: url) }
      #expect(throws: CoreFailure.self) { try GGUFModelMetadata.inspect(url) }
    }
    let changes: [[String: Value]] = [
      ["qwen.attention.head_count_kv": .integer(1)], ["qwen.attention.value_length": .integer(4)],
      ["qwen.rope.dimension_count": .integer(4)], ["qwen.feed_forward_length": .integer(47)],
      ["qwen.nextn_predict_layers": .integer(1)], ["qwen.attention.recurrent_layers": .integer(1)],
    ]
    for change in changes {
      let values = metadata().merging(change) { _, new in new }
      let url = try fixture(values, tensors: tensors())
      defer { try? FileManager.default.removeItem(at: url) }
      #expect(throws: CoreFailure.self) { try GGUFModelMetadata.inspect(url) }
    }
  }

  @Test func audioVLAndUnknownExtraHeadsDoNotQualifyAsText() throws {
    for tensor in ["transformer.visual.proj.weight", "transformer.audio.conv1.weight", "unknown_head.weight"] {
      var weights = tensors(); weights[tensor] = [16, 16]
      let url = try fixture(metadata(), tensors: weights)
      defer { try? FileManager.default.removeItem(at: url) }
      #expect(throws: CoreFailure.self) { try GGUFModelMetadata.inspect(url) }
    }
    let changes: [[String: Value]] = [
      ["general.name": .string("Qwen-Audio-Chat")], ["general.source.repo_url": .string("https://huggingface.co/Qwen/Qwen-VL-Chat")],
      ["general.base_model.0.name": .string("Qwen_VL")], ["clip.has_vision_encoder": .integer(1)],
      ["qwen.audio.architecture": .string("whisper")],
    ]
    for change in changes {
      let url = try fixture(metadata().merging(change) { _, new in new }, tensors: tensors())
      defer { try? FileManager.default.removeItem(at: url) }
      #expect(throws: CoreFailure.self) { try GGUFModelMetadata.inspect(url) }
    }
  }

  @Test func missingTemplateAndUnconvertedTokenizerStayRefused() throws {
    for removed in ["tokenizer.chat_template", "tokenizer.ggml.model"] {
      var values = metadata(); values.removeValue(forKey: removed)
      let url = try fixture(values, tensors: tensors())
      defer { try? FileManager.default.removeItem(at: url) }
      #expect(throws: CoreFailure.self) { try GGUFModelMetadata.inspect(url) }
    }
    let values = metadata().merging(["tokenizer.ggml.model": .string("llama")]) { _, new in new }
    let url = try fixture(values, tensors: tensors())
    defer { try? FileManager.default.removeItem(at: url) }
    #expect(throws: CoreFailure.self) { try GGUFModelMetadata.inspect(url) }
  }

  @Test func metadataLightShardsRetainOriginalQwenTensorGeometry() throws {
    let directory = FileManager.default.temporaryDirectory.appendingPathComponent("qwen-legacy-shards-\(UUID().uuidString)")
    try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: directory) }
    let weights = tensors(), names = weights.keys.sorted()
    let firstNames = Set(names.prefix(names.count / 2))
    var split: [String: Value] = ["split.no": .integer(0, type: 2), "split.count": .integer(2, type: 2),
      "split.tensors.count": .integer(UInt64(weights.count), type: 5)]
    let first = try fixture(metadata().merging(split) { _, new in new },
      tensors: weights.filter { firstNames.contains($0.key) },
      at: directory.appendingPathComponent("legacy-00001-of-00002.gguf"))
    split["split.no"] = .integer(1, type: 2)
    _ = try fixture(split, tensors: weights.filter { !firstNames.contains($0.key) },
      at: directory.appendingPathComponent("legacy-00002-of-00002.gguf"))
    let artifacts = try GGUFArtifactSet.inspect(first)
    #expect(artifacts.tensorDimensions == weights)
    let model = try GGUFModelMetadata.inspect(first)
    #expect(model.artifactURLs.count == 2 && model.contextTokens == 2048 && model.kvBytesPerToken == 128)
  }
}
