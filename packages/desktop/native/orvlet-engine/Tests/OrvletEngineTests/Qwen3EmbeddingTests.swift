// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import CryptoKit
import Foundation
import Testing
@testable import OrvletEngine

struct Qwen3EmbeddingTests {
  private func metadata() -> (config: [String: Any], modules: [[String: Any]], pooling: [String: Any], prompts: [String: Any]) {
    let config: [String: Any] = ["model_type": "qwen3", "architectures": ["Qwen3ForCausalLM"],
      "hidden_size": 1024, "num_hidden_layers": 28, "num_attention_heads": 16, "num_key_value_heads": 8,
      "head_dim": 128, "intermediate_size": 3072, "vocab_size": 151669, "max_position_embeddings": 32768,
      "hidden_act": "silu", "rms_norm_eps": 0.000001, "rope_theta": 1_000_000.0, "attention_bias": false,
      "tie_word_embeddings": true, "use_sliding_window": false, "torch_dtype": "bfloat16", "rope_scaling": NSNull()]
    let types = ["Transformer", "Pooling", "Normalize"], paths = ["", "1_Pooling", "2_Normalize"]
    let modules: [[String: Any]] = (0..<3).map { ["idx": $0, "path": paths[$0], "type": "sentence_transformers.models." + types[$0]] }
    return (config, modules, ["word_embedding_dimension": 1024, "pooling_mode_lasttoken": true, "include_prompt": true],
      ["prompts": ["query": "Instruct: Retrieve relevant passages\nQuery:", "document": ""], "default_prompt_name": NSNull(), "similarity_fn_name": "cosine"])
  }

  @Test func acceptsReviewedDecoderMetadataWithoutBertSidecar() throws {
    let m = metadata()
    try NativeDecoderEmbeddingSelection.validateConfiguration(m.config, modules: m.modules, pooling: m.pooling, prompts: m.prompts)
  }

  @Test func refusesMixedGeometryRerankerCustomAndQuantizedArchitectures() {
    let m = metadata()
    let patches: [[String: Any]] = [["hidden_size": 2560], ["architectures": ["Qwen3ForSequenceClassification"]],
      ["auto_map": ["AutoModel": "modeling.Custom"]], ["quantization": ["bits": 4]], ["torch_dtype": "float16"]]
    for patch in patches {
      let config = m.config.merging(patch) { _, new in new }
      #expect(throws: (any Error).self) { try NativeDecoderEmbeddingSelection.validateConfiguration(config, modules: m.modules, pooling: m.pooling, prompts: m.prompts) }
    }
  }

  @Test func refusesExtraModulesMultiplePoolingAndAutomaticPrompts() {
    let m = metadata()
    let extra = m.modules + [["idx": 3, "path": "3_Dense", "type": "sentence_transformers.models.Dense"]]
    #expect(throws: (any Error).self) { try NativeDecoderEmbeddingSelection.validateConfiguration(m.config, modules: extra, pooling: m.pooling, prompts: m.prompts) }
    let pooling = m.pooling.merging(["pooling_mode_mean_tokens": true]) { _, new in new }
    #expect(throws: (any Error).self) { try NativeDecoderEmbeddingSelection.validateConfiguration(m.config, modules: m.modules, pooling: pooling, prompts: m.prompts) }
    let prompts = m.prompts.merging(["default_prompt_name": "query"]) { _, new in new }
    #expect(throws: (any Error).self) { try NativeDecoderEmbeddingSelection.validateConfiguration(m.config, modules: m.modules, pooling: m.pooling, prompts: prompts) }
  }

  @Test func refusesCausalWindowAveragingAndExplicitlyTruncates() throws {
    #expect(try NativeDecoderEmbeddingModel.admittedTokenCount(8192, policy: .completeWindows, contextTokens: nil) == 8192)
    #expect(throws: (any Error).self) { try NativeDecoderEmbeddingModel.admittedTokenCount(8193, policy: .completeWindows, contextTokens: nil) }
    #expect(throws: (any Error).self) { try NativeDecoderEmbeddingModel.admittedTokenCount(8, policy: .reject, contextTokens: 4) }
    #expect(try NativeDecoderEmbeddingModel.admittedTokenCount(8, policy: .truncate, contextTokens: 4) == 4)
    #expect(throws: (any Error).self) { try NativeDecoderEmbeddingModel.admittedTokenCount(0, policy: .truncate, contextTokens: nil) }
    #expect(throws: (any Error).self) { try NativeDecoderEmbeddingModel.admittedTokenCount(1, policy: .truncate, contextTokens: 0) }
  }

  @Test func scratchAdmissionPricesContextAndRejectsOutOfRange() throws {
    #expect(try NativeDecoderEmbeddingModel.scratchBytes(tokenCount: 8192) > NativeDecoderEmbeddingModel.scratchBytes(tokenCount: 1024))
    #expect(throws: (any Error).self) { try NativeDecoderEmbeddingModel.scratchBytes(tokenCount: 8193) }
  }

  @Test func invalidTokenizerIDsRefuseBeforeTensorIndexing() throws {
    try NativeDecoderEmbeddingModel.validateTokenIDs([0, 151668])
    #expect(throws: (any Error).self) { try NativeDecoderEmbeddingModel.validateTokenIDs([-1]) }
    #expect(throws: (any Error).self) { try NativeDecoderEmbeddingModel.validateTokenIDs([151669]) }
  }

  private func tensorHeader() -> (header: [String: Any], bytes: UInt64) {
    var header: [String: Any] = [:], offset: UInt64 = 0
    for (name, shape) in NativeDecoderEmbeddingSelection.expectedTensors().sorted(by: { $0.key < $1.key }) {
      let size = shape.reduce(UInt64(2)) { $0 * UInt64($1) }
      header[name] = ["dtype": "BF16", "shape": shape, "data_offsets": [offset, offset + size]]
      offset += size
    }
    return (header, offset)
  }

  @Test func validatesCompleteBackboneTensorRangesWithoutAllocatingWeights() throws {
    let h = tensorHeader()
    try NativeDecoderEmbeddingSelection.validateTensorHeader(h.header, dataBytes: h.bytes)
    let roundTrip = try JSONSerialization.jsonObject(with: JSONSerialization.data(withJSONObject: h.header)) as! [String: Any]
    try NativeDecoderEmbeddingSelection.validateTensorHeader(roundTrip, dataBytes: h.bytes)
  }

  @Test func validatesIndependentPinnedOfficialHeaderWithoutTensorWeightBytes() throws {
    // Public revision 97b0c614be4d77ee51c0cef4e5f07c00f9eb65b3, model.safetensors.
    // Only HTTP206 ranges 0-7 and 8-33391 were read; this fixture contains the JSON header.
    let repository = URL(fileURLWithPath: #filePath).deletingLastPathComponent()
      .appendingPathComponent("../../../../../..").standardizedFileURL
    let data = try Data(contentsOf: repository.appendingPathComponent("tests/fixtures/qwen3-embedding-06b-97b0c614.header.json"))
    #expect(data.count == 33384)
    let hash = SHA256.hash(data: data).map { String(format: "%02x", $0) }.joined()
    #expect(hash == "61f0cd4e262a6899a646a2e72e8f034615358608c8bf24867bf65249cf40942b")
    let header = try #require(try JSONSerialization.jsonObject(with: data) as? [String: Any])
    let names = header.keys.filter { $0 != "__metadata__" }
    #expect(names.count == 310)
    #expect(names.allSatisfy { !$0.hasPrefix("model.") })
    try NativeDecoderEmbeddingSelection.validateTensorHeader(header, dataBytes: 1_191_553_024)
  }

  @Test func refusesWrongDtypeMissingExtraOverlappingAndTrailingWeights() {
    let h = tensorHeader(), key = "norm.weight"
    var wrong = h.header
    wrong[key] = ["dtype": "F16", "shape": [1024], "data_offsets": [0, 2048]]
    #expect(throws: (any Error).self) { try NativeDecoderEmbeddingSelection.validateTensorHeader(wrong, dataBytes: h.bytes) }
    var missing = h.header; missing.removeValue(forKey: key)
    #expect(throws: (any Error).self) { try NativeDecoderEmbeddingSelection.validateTensorHeader(missing, dataBytes: h.bytes) }
    var extra = h.header; extra["lm_head.weight"] = ["dtype": "BF16", "shape": [1], "data_offsets": [0, 2]]
    #expect(throws: (any Error).self) { try NativeDecoderEmbeddingSelection.validateTensorHeader(extra, dataBytes: h.bytes) }
    var overlap = h.header; overlap[key] = ["dtype": "BF16", "shape": [1024], "data_offsets": [0, 2048]]
    #expect(throws: (any Error).self) { try NativeDecoderEmbeddingSelection.validateTensorHeader(overlap, dataBytes: h.bytes) }
    #expect(throws: (any Error).self) { try NativeDecoderEmbeddingSelection.validateTensorHeader(h.header, dataBytes: h.bytes + 2) }
  }

  @Test func refusesPrefixedAndMixedRawNamespacesBeforePublicSanitization() {
    let h = tensorHeader()
    let prefixed = Dictionary(uniqueKeysWithValues: h.header.map { ("model." + $0.key, $0.value) })
    #expect(throws: (any Error).self) { try NativeDecoderEmbeddingSelection.validateTensorHeader(prefixed, dataBytes: h.bytes) }
    var mixed = h.header
    mixed["model.norm.weight"] = mixed.removeValue(forKey: "norm.weight")
    #expect(throws: (any Error).self) { try NativeDecoderEmbeddingSelection.validateTensorHeader(mixed, dataBytes: h.bytes) }
    var collision = h.header
    collision["model.norm.weight"] = collision["norm.weight"]
    #expect(throws: (any Error).self) { try NativeDecoderEmbeddingSelection.validateTensorHeader(collision, dataBytes: h.bytes) }
  }

  @Test func ordinaryQwenAndRerankerRemainOutsideDecoderReadiness() async throws {
    let folder = FileManager.default.temporaryDirectory.appendingPathComponent("qwen-embedding-classification-\(UUID().uuidString)")
    try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: folder) }
    let config = metadata().config
    try JSONSerialization.data(withJSONObject: config).write(to: folder.appendingPathComponent("config.json"))
    #expect(await NativeDecoderEmbeddingSelection.readiness(folder) == nil)
    #expect(await NativeModelReadiness.inspect(folder).loader == .language)
    try JSONSerialization.data(withJSONObject: [["type": "unrelated.chat.Module", "path": "chat"]])
      .write(to: folder.appendingPathComponent("modules.json"))
    #expect(await NativeDecoderEmbeddingSelection.readiness(folder) == nil)
    #expect(await NativeModelReadiness.inspect(folder).loader == .language)
    let reranker = config.merging(["architectures": ["Qwen3ForSequenceClassification"]]) { _, new in new }
    try JSONSerialization.data(withJSONObject: reranker).write(to: folder.appendingPathComponent("config.json"))
    #expect(await NativeDecoderEmbeddingSelection.readiness(folder) == nil)
    #expect(await NativeModelReadiness.inspect(folder).notForChat == true)
  }

  @Test func recognizesTaskEvidenceInsteadOfAMetadataFilename() {
    #expect(!NativeDecoderEmbeddingSelection.recognizesEmbeddingModules([]))
    #expect(!NativeDecoderEmbeddingSelection.recognizesEmbeddingModules([["type": "unrelated.Module"]]))
    #expect(NativeDecoderEmbeddingSelection.recognizesEmbeddingModules([["type": "sentence_transformers.models.Pooling"]]))
  }

  @Test func invalidEmbeddingManifestNeverFallsBackToChat() async throws {
    let folder = FileManager.default.temporaryDirectory.appendingPathComponent("qwen-invalid-embedding-\(UUID().uuidString)")
    try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: folder) }
    try JSONSerialization.data(withJSONObject: metadata().config).write(to: folder.appendingPathComponent("config.json"))
    try JSONSerialization.data(withJSONObject: [["type": "sentence_transformers.models.Pooling"]]).write(to: folder.appendingPathComponent("modules.json"))
    let readiness = await NativeModelReadiness.inspect(folder)
    #expect(readiness.loader == nil)
    #expect(readiness.embeddingCandidate)
    #expect(!readiness.canChat)
  }
}
