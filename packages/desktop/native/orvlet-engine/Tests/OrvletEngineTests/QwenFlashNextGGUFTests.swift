// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import Testing
@testable import OrvletEngine

struct QwenFlashNextGGUFTests {
  private enum Value {
    case string(String), integer(UInt64), array([UInt64], elementType: UInt32 = 5)
  }

  private func metadata(ple: Bool = false) -> [String: Value] {
    var values: [String: Value] = [
      "general.architecture": .string("qwen4exp"),
      "tokenizer.chat_template": .string("{{ messages[0]['content'] }}"),
      "qwen4exp.block_count": .integer(4), "qwen4exp.embedding_length": .integer(16),
      "qwen4exp.attention.head_count": .integer(2), "qwen4exp.attention.head_count_kv": .integer(1),
      "qwen4exp.attention.key_length": .integer(8), "qwen4exp.attention.value_length": .integer(8),
      "qwen4exp.context_length": .integer(8192), "qwen4exp.full_attention_interval": .integer(4),
      "qwen4exp.ssm.conv_kernel": .integer(4), "qwen4exp.ssm.inner_size": .integer(8),
      "qwen4exp.ssm.state_size": .integer(4), "qwen4exp.ssm.time_step_rank": .integer(2),
      "qwen4exp.ssm.group_count": .integer(1), "qwen4exp.hyper_connection.count": .integer(4),
      "qwen4exp.hyper_connection.low_rank": .integer(2), "qwen4exp.attention.indexer.head_count": .integer(2),
      "qwen4exp.attention.indexer.key_length": .integer(4), "qwen4exp.attention.indexer.top_k": .integer(8),
      "qwen4exp.attention.compress_ratios": .array([0, 0, 0, 4]),
    ]
    if ple {
      values.merge([
        "qwen4exp.ple.layers": .array([1]), "qwen4exp.ple.ngram_size": .integer(3),
        "qwen4exp.ple.heads_per_ngram": .integer(2), "qwen4exp.ple.conv_kernel": .integer(3),
        "qwen4exp.ple.eos_token_id": .integer(2), "qwen4exp.embedding_length_per_layer_input": .integer(8),
        "qwen4exp.ple.layer_multipliers": .array([1, 35_184_372_088_831, 35_184_372_088_833], elementType: 10),
        "qwen4exp.ple.head_offsets": .array([0, 10, 20, 30], elementType: 10),
        "qwen4exp.ple.head_vocab_sizes": .array([10, 10, 10, 10], elementType: 10),
      ]) { _, new in new }
    }
    return values
  }

  private func tensorNames(ple: Bool = false) -> [String] {
    var names = ["token_embd.weight", "output_hc_norm.weight", "blk.3.indexer.k_proj.weight"]
    for layer in 0..<4 { names += ["blk.\(layer).hc_attn_norm.weight", "blk.\(layer).hc_ffn_norm.weight"] }
    if ple { names += ["per_layer_token_embd.weight", "blk.1.ple_conv1d.weight"] }
    return names
  }

  /// Small valid GGUF containers exercise admission only; tensors are not model weights.
  private func fixture(_ values: [String: Value], tensors: [String]) throws -> URL {
    var bytes = Data("GGUF".utf8)
    func integer(_ value: UInt64, _ count: Int) {
      for index in 0..<count { bytes.append(UInt8(truncatingIfNeeded: value >> (index * 8))) }
    }
    func string(_ value: String) { let data = Data(value.utf8); integer(UInt64(data.count), 8); bytes.append(data) }
    integer(3, 4)
    integer(UInt64(tensors.count), 8)
    integer(UInt64(values.count), 8)
    for (key, value) in values.sorted(by: { $0.key < $1.key }) {
      string(key)
      switch value {
      case .string(let value): integer(8, 4); string(value)
      case .integer(let value): integer(10, 4); integer(value, 8)
      case .array(let values, let type):
        integer(9, 4); integer(UInt64(type), 4); integer(UInt64(values.count), 8)
        for value in values { integer(value, type == 10 || type == 11 ? 8 : 4) }
      }
    }
    for (index, tensor) in tensors.enumerated() {
      string(tensor); integer(1, 4); integer(8, 8); integer(0, 4); integer(UInt64(index * 32), 8)
    }
    while !bytes.count.isMultiple(of: 32) { bytes.append(0) }
    bytes.append(Data(repeating: 0, count: tensors.count * 32))
    let url = FileManager.default.temporaryDirectory.appendingPathComponent("qwen-flash-next-\(UUID().uuidString).gguf")
    try bytes.write(to: url)
    return url
  }

  @Test func pricesIndexerKeysInAdditionToAttentionAndRecurrentState() throws {
    let url = try fixture(metadata(), tensors: tensorNames())
    defer { try? FileManager.default.removeItem(at: url) }
    let model = try GGUFModelMetadata.inspect(url)
    #expect(model.architecture == "qwen4exp")
    #expect(model.attentionLayers == 1 && model.recurrentLayers == 3 && model.blockCount == 4)
    #expect(model.kvBytesPerToken == 40, "32 bytes of ordinary KV plus 8 bytes of indexer keys per token")
    #expect(model.recurrentStateBytes == 960)
    #expect(model.contextTokens == 8192)
  }

  @Test func pleHistoryIsAdditionalAndLargeHashConstantsRemainExact() throws {
    let url = try fixture(metadata(ple: true), tensors: tensorNames(ple: true))
    defer { try? FileManager.default.removeItem(at: url) }
    let artifacts = try GGUFArtifactSet.inspect(url)
    #expect(artifacts.architectureArrays["qwen4exp.ple.layer_multipliers"]?[2] == 35_184_372_088_833)
    let model = try GGUFModelMetadata.inspect(url)
    #expect(model.kvBytesPerToken == 40)
    #expect(model.recurrentStateBytes == 960 + 1536)
  }

  @Test func malformedIndexerPLEAndTrunkAreRejected() throws {
    let changes: [[String: Value]] = [
      ["qwen4exp.attention.indexer.key_length": .integer(0)],
      ["qwen4exp.hyper_connection.count": .integer(1)],
      ["qwen4exp.attention.compress_ratios": .array([0, 0])],
      ["qwen4exp.ple.layers": .array([3])],
      ["qwen4exp.ple.ngram_size": .integer(9)],
      ["qwen4exp.ple.head_vocab_sizes": .array([10, 10, 10])],
      ["qwen4exp.ple.head_offsets": .array([UInt64(Int32.max), 10, 20, 30], elementType: 10)],
      ["qwen4exp.ple.conv_kernel": .integer(1_048_576), "qwen4exp.embedding_length": .integer(1_048_576)],
    ]
    for change in changes {
      var values = metadata(ple: true)
      values.merge(change) { _, new in new }
      let url = try fixture(values, tensors: tensorNames(ple: true))
      defer { try? FileManager.default.removeItem(at: url) }
      #expect(throws: CoreFailure.self) { try GGUFModelMetadata.inspect(url) }
    }
    let url = try fixture(metadata(), tensors: tensorNames().filter { $0 != "blk.3.indexer.k_proj.weight" })
    defer { try? FileManager.default.removeItem(at: url) }
    #expect(throws: CoreFailure.self) { try GGUFModelMetadata.inspect(url) }
  }

  @Test func architectureArraysAreBoundedAndRequireIntegerTypes() throws {
    let malformed: [Value] = [.array(Array(repeating: 1, count: 513)), .array([1], elementType: 6),
      .array([UInt64(UInt32.max)], elementType: 5), .integer(1)]
    for value in malformed {
      var values = metadata(ple: true)
      values["qwen4exp.ple.layers"] = value
      let url = try fixture(values, tensors: tensorNames(ple: true))
      defer { try? FileManager.default.removeItem(at: url) }
      #expect(throws: CoreFailure.self) { try GGUFArtifactSet.inspect(url) }
    }
  }

  @Test func explicitHeadDimensionsDoNotRequireEmbeddingDivisibility() throws {
    var values = metadata()
    values["qwen4exp.embedding_length"] = .integer(15)
    let url = try fixture(values, tensors: tensorNames())
    defer { try? FileManager.default.removeItem(at: url) }
    let model = try GGUFModelMetadata.inspect(url)
    #expect(model.kvBytesPerToken == 40)
  }
}
