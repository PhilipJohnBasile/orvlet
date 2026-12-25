// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import Testing
@testable import OrvletEngine

@Suite struct NativeElectraTests {
  func config(embedding: Int = 4) -> [String: Any] {
    ["model_type": "electra", "architectures": ["ElectraForPreTraining"], "embedding_size": embedding,
      "hidden_size": 8, "num_attention_heads": 2, "num_hidden_layers": 1, "intermediate_size": 16,
      "max_position_embeddings": 16, "vocab_size": 200, "type_vocab_size": 2, "pad_token_id": 0,
      "hidden_act": "gelu", "layer_norm_eps": 1e-12]
  }

  @Test func projectionAndOriginalDiscriminatorAreComplete() throws {
    let small = try NativeElectra.inspect(config())
    #expect(small.tensors()["electra.embeddings.word_embeddings.weight"] == [200, 4])
    #expect(small.tensors()["electra.embeddings_project.weight"] == [8, 4])
    #expect(small.tensors()["discriminator_predictions.dense_prediction.weight"] == [1, 8])
    #expect(!small.tensors().keys.contains(where: { $0.contains("pooler") || $0.hasPrefix("bert.") }))
    let base = try NativeElectra.inspect(config(embedding: 8))
    #expect(base.tensors()["electra.embeddings_project.weight"] == nil)
    #expect(base.tensors(includeInactiveProjection: true)["electra.embeddings_project.weight"] == [8, 8])
  }

  @Test func incompatibleTaskGeometryAndGraphsRefuse() throws {
    for patch: [String: Any] in [["embedding_size": true], ["embedding_size": 4.5], ["embedding_size": 0],
      ["architectures": ["ElectraForMaskedLM"]], ["model_type": "bert"], ["hidden_act": "silu"],
      ["is_decoder": true], ["is_decoder": "false"], ["add_cross_attention": 0], ["num_attention_heads": 3],
      ["auto_map": [:]], ["quantization_config": ["bits": 4]], ["position_embedding_type": "relative_key"]] {
      #expect(throws: (any Error).self) { try NativeElectra.inspect(config().merging(patch) { _, next in next }) }
    }
  }

  @Test func missingExtraOrIncompleteInactiveProjectionRefuses() throws {
    let tensors = try NativeElectra.inspect(config(embedding: 8)).tensors(includeInactiveProjection: true)
    var cursor: UInt64 = 0
    var header: [String: Any] = [:]
    for (name, shape) in tensors.sorted(by: { $0.key < $1.key }) {
      let size = UInt64(shape.reduce(4, *))
      header[name] = ["dtype": "F32", "shape": shape, "data_offsets": [cursor, cursor + size]]
      cursor += size
    }
    try NativeEncoderRerankerSelection.validateShard(header, bytes: cursor, expected: tensors,
      label: "ELECTRA", positionBuffer: "electra.embeddings.position_ids")
    header.removeValue(forKey: "electra.embeddings_project.bias")
    #expect(throws: (any Error).self) {
      try NativeEncoderRerankerSelection.validateShard(header, bytes: cursor, expected: tensors, label: "ELECTRA")
    }
  }

  func result(_ predictions: [NativeBertTokenDetection]) -> NativeBertTaskResult {
    .init(task: .detectReplaced, ids: [101, 12, 102], segments: [0, 0, 0], masks: [], relationships: [], replacedTokens: predictions)
  }
  func tokens() -> [NativeBertTokenDetection] {
    [101, 12, 102].enumerated().map { i, id in
      .init(position: i, tokenID: id, token: i == 1 ? "word" : "[special]", special: i != 1, logit: 2, probability: 0.880797)
    }
  }

  @Test func tokenResponsePreservesOrderAndIndependentProbabilities() throws {
    let request = NativeBertTaskRequest(model: "bert-task:/tmp/electra", task: .detectReplaced, text: "word", textPair: nil, topK: 5)
    try request.validate()
    let payload = try EngineUtilityAPI.bertResponse(result(tokens()), request: request)
    #expect((payload["predictions"] as? [[String: Any]])?.count == 3)
    #expect(payload["classification_mode"] == nil)
    for invalid in [Array(tokens().dropLast()), Array(tokens().reversed()),
      [NativeBertTokenDetection(position: 0, tokenID: 1, token: "wrong", special: true, logit: 0, probability: 0.5)] + Array(tokens().dropFirst()),
      [NativeBertTokenDetection(position: 0, tokenID: 101, token: "[CLS]", special: false, logit: 0, probability: 0.5)] + Array(tokens().dropFirst())] {
      #expect(throws: (any Error).self) { try EngineUtilityAPI.bertResponse(result(invalid), request: request) }
    }
    #expect(throws: (any Error).self) {
      try NativeBertTaskRequest(model: request.model, task: .detectReplaced, text: "word", textPair: "pair", topK: 5).validate()
    }
  }
}
