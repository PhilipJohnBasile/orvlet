// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import Testing
@testable import OrvletEngine

@Suite struct QwenTaskRoutingTests {
  @Test func guardStreamIsNotAdmittedAsOrdinaryChat() async throws {
    for size in ["0.6B", "4B", "8B"] {
      let data = try JSONSerialization.data(withJSONObject: ["model_type": "qwen3",
        "architectures": ["Qwen3ForGuardModel"], "_name_or_path": "Qwen/Qwen3Guard-Stream-\(size)"])
      let readiness = await NativeModelReadiness.assess(data, hasProcessor: false)
      #expect(readiness.notForChat)
      #expect(!readiness.canChat)
      #expect(readiness.loader == nil)
    }
    let generation = try JSONSerialization.data(withJSONObject: ["model_type": "qwen3",
      "architectures": ["Qwen3ForCausalLM"]])
    #expect(await NativeModelReadiness.assess(generation, hasProcessor: false).loader == .language)
  }

  @Test func crossEncoderMetadataPreventsAccidentalChatDiscovery() async throws {
    let folder = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: folder) }
    try Data(#"{"model_type":"qwen3","architectures":["Qwen3ForCausalLM"]}"#.utf8)
      .write(to: folder.appendingPathComponent("config.json"))
    try Data(#"{"model_type":"CrossEncoder"}"#.utf8)
      .write(to: folder.appendingPathComponent("config_sentence_transformers.json"))
    let declared = await NativeModelReadiness.inspect(folder)
    #expect(declared.notForChat && declared.loader == nil)
    try FileManager.default.removeItem(at: folder.appendingPathComponent("config_sentence_transformers.json"))
    try Data(#"[{"type":"sentence_transformers.cross_encoder.modules.logit_score.LogitScore"}]"#.utf8)
      .write(to: folder.appendingPathComponent("modules.json"))
    let scored = await NativeModelReadiness.inspect(folder)
    #expect(scored.notForChat && !scored.embeddingCandidate && scored.loader == nil)
  }

  @Test func visionPoolingMetadataDoesNotBecomeAChatModel() async throws {
    let folder = FileManager.default.temporaryDirectory.appendingPathComponent("orvlet-qwen-vl-embedding-" + UUID().uuidString)
    try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: folder) }
    let config: [String: Any] = ["model_type": "qwen3_vl", "architectures": ["Qwen3VLForConditionalGeneration"]]
    try JSONSerialization.data(withJSONObject: config).write(to: folder.appendingPathComponent("config.json"))
    let modules: [[String: Any]] = [["type": "sentence_transformers.base.modules.transformer.Transformer", "path": ""],
      ["type": "sentence_transformers.sentence_transformer.modules.pooling.Pooling", "path": "1_Pooling"]]
    try JSONSerialization.data(withJSONObject: modules).write(to: folder.appendingPathComponent("modules.json"))
    try Data("{}".utf8).write(to: folder.appendingPathComponent("preprocessor_config.json"))
    let readiness = await NativeModelReadiness.inspect(folder)
    #expect(readiness.notForChat && !readiness.canChat && !readiness.canLoad)
    #expect(readiness.reason.contains("embedding adapter"))
    let supportedEncoder: [String: Any] = ["model_type": "bert", "architectures": ["BertModel"]]
    try JSONSerialization.data(withJSONObject: supportedEncoder).write(to: folder.appendingPathComponent("config.json"))
    let bert = await NativeModelReadiness.inspect(folder)
    #expect(bert.embeddingCandidate && !bert.canChat)
  }

  @Test func textExportTurnMarkersRequireActualTokenizerDeclaration() {
    for type in ["qwen3_5_text", "qwen3_5_moe", "qwen3_5_moe_text"] {
      #expect(ArchitectureModelPatches.endOfTurnTokens(modelType: type, singleTokens: nil).isEmpty)
      #expect(ArchitectureModelPatches.endOfTurnTokens(modelType: type, singleTokens: ["<|im_end|>"]) == ["<|im_end|>"])
      #expect(ArchitectureModelPatches.endOfTurnTokens(modelType: type, singleTokens: ["other"]).isEmpty)
    }
  }
}
