// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import Testing
@testable import OrvletEngine

@Suite struct NativeDistilBertTests {
  func config() -> [String: Any] {
    ["model_type": "distilbert", "architectures": ["DistilBertForSequenceClassification"], "activation": "gelu",
      "dim": 8, "n_heads": 2, "n_layers": 1, "hidden_dim": 16, "max_position_embeddings": 16,
      "vocab_size": 200, "pad_token_id": 0, "id2label": ["0": "negative", "1": "positive"], "sinusoidal_pos_embds": false]
  }
  @Test func originalHeadAndEncoderRequireDistilGeometryWithoutFabricatedBertParameters() throws {
    let classifier = try NativeBertClassification.inspect(config())
    #expect(classifier.distil)
    let geometry = try classifier.geometry(config())
    let expected = classifier.tensors(geometry)
    #expect(expected["pre_classifier.weight"] == [8, 8])
    #expect(expected["distilbert.transformer.layer.0.ffn.lin1.weight"] == [16, 8])
    #expect(!expected.keys.contains(where: { $0.contains("pooler") || $0.contains("token_type_embeddings") }))
    for patch: [String: Any] in [["activation": "silu"], ["sinusoidal_pos_embds": true], ["n_layers": true],
      ["n_heads": 3], ["dim": 8.5], ["pad_token_id": 200], ["auto_map": [:]],
      ["quantization_config": ["bits": 4]], ["model_type": "bert"], ["is_decoder": true],
      ["sinusoidal_pos_embds": 0], ["add_cross_attention": "false"]] {
      #expect(throws: (any Error).self) { try classifier.geometry(config().merging(patch) { _, next in next }) }
    }
  }
  @Test func classificationPairPreservesPartitionAndRejectsMissingReversedOrUnexpectedSegments() throws {
    let request = NativeBertTaskRequest(model: "bert-task:/tmp/checkpoint", task: .classify,
      text: "A person walks.", textPair: "Someone is moving.", topK: 5)
    try request.validate()
    let predictions = [NativeBertClass(index: 0, label: "entailment", logit: 2, probability: 0.8),
      NativeBertClass(index: 1, label: "contradiction", logit: 0.6, probability: 0.2)]
    for segments in [[0, 0, 0, 1, 1], [0, 0, 0, 0, 0], [0, 1, 0, 1, 1]] {
      let result = NativeBertTaskResult(task: .classify, ids: [101, 12, 102, 13, 102], segments: segments,
        masks: [], relationships: [], classifications: predictions, classificationMode: .singleLabel)
      if segments == [0, 0, 0, 1, 1] {
        _ = try EngineUtilityAPI.bertResponse(result, request: request)
      } else {
        #expect(throws: (any Error).self) { try EngineUtilityAPI.bertResponse(result, request: request) }
      }
    }
    for second in [" ", String(repeating: "a", count: 65_537)] {
      #expect(throws: (any Error).self) {
        try NativeBertTaskRequest(model: request.model, task: .classify, text: request.text, textPair: second, topK: 5).validate()
      }
    }
  }
}
