// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Darwin
import Foundation
import Testing
@testable import OrvletEngine

private actor EncoderRerankFake: LocalQwenRerankResponding {
  let result: NativeQwenRerankResult
  init(scoring: NativeRerankScoring = .bertLogit) {
    result = .init(scores: [-4.3, 8.6, 8.6], promptTokens: 51, scoring: scoring)
  }
  func rerank(model: String, query: String, documents: [String], instruction: String?) async throws -> NativeQwenRerankResult { result }
}

@Suite struct NativeEncoderRerankerTests {
  func config() -> [String: Any] {
    ["model_type": "bert", "architectures": ["BertForSequenceClassification"], "hidden_act": "gelu",
      "hidden_size": 384, "num_attention_heads": 12, "num_hidden_layers": 6, "intermediate_size": 1536,
      "max_position_embeddings": 512, "vocab_size": 30522, "type_vocab_size": 2,
      "pad_token_id": 0, "layer_norm_eps": 1e-12, "id2label": ["0": "LABEL_0"],
      "sbert_ce_default_activation_function": "torch.nn.modules.linear.Identity"]
  }

  @Test func admitsPublishedMiniLMClassificationGeometryAndScoreSemantics() throws {
    let (geometry, activation) = try NativeEncoderRerankerSelection.metadata(config())
    #expect(geometry.dimensions == 384 && geometry.layers == 6 && geometry.heads == 12)
    #expect(activation == .identity)
    let tensors = NativeEncoderRerankerSelection.expectedTensors(geometry)
    #expect(tensors.count == 105)
    #expect(tensors["bert.pooler.dense.weight"] == [384, 384])
    #expect(tensors["classifier.weight"] == [1, 384])
  }

  @Test func refusesDifferentTaskHeadsCustomCodeAndUnsupportedGraphs() throws {
    for patch: [String: Any] in [["architectures": ["BertModel"]], ["num_labels": 3], ["model_type": "modernbert"],
      ["auto_map": ["AutoModel": "custom.Model"]], ["quantization": ["bits": 4]],
      ["hidden_act": "relu"], ["position_embedding_type": "relative_key"], ["hidden_size": 385],
      ["sbert_ce_default_activation_function": "torch.nn.Softmax"], ["is_decoder": true]] {
      #expect(throws: (any Error).self) {
        try NativeEncoderRerankerSelection.metadata(config().merging(patch) { _, value in value })
      }
    }
  }

  @Test func validatesHeadPayloadAndOptionalPublishedPositionBuffer() throws {
    let tensors = ["classifier.weight": [1, 4], "classifier.bias": [1], "bert.embeddings.position_embeddings.weight": [4, 4]]
    var header: [String: Any] = ["classifier.weight": ["dtype": "F32", "shape": [1, 4], "data_offsets": [0, 16]],
      "classifier.bias": ["dtype": "F32", "shape": [1], "data_offsets": [16, 20]],
      "bert.embeddings.position_embeddings.weight": ["dtype": "F32", "shape": [4, 4], "data_offsets": [20, 84]],
      "bert.embeddings.position_ids": ["dtype": "I64", "shape": [1, 4], "data_offsets": [84, 116]]]
    let decoded = try #require(JSONSerialization.jsonObject(with: JSONSerialization.data(withJSONObject: header)) as? [String: Any])
    try NativeEncoderRerankerSelection.validateShard(decoded, bytes: 116, expected: tensors)
    header["classifier.weight"] = ["dtype": "F32", "shape": [4, 1], "data_offsets": [0, 16]]
    #expect(throws: (any Error).self) { try NativeEncoderRerankerSelection.validateShard(header, bytes: 116, expected: tensors) }
    header.removeValue(forKey: "classifier.weight")
    #expect(throws: (any Error).self) { try NativeEncoderRerankerSelection.validateShard(header, bytes: 116, expected: tensors) }
  }

  @Test func pairUsesActualBoundariesAndSegmentsAndRefusesTruncation() throws {
    let pair = try NativeEncoderReranker.pair(query: [11, 12], document: [21, 22], boundaries: [101, 102], maximum: 7, vocabulary: 200)
    #expect(pair.ids == [101, 11, 12, 102, 21, 22, 102])
    #expect(pair.segments == [0, 0, 0, 0, 1, 1, 1])
    #expect(throws: (any Error).self) { try NativeEncoderReranker.pair(query: [11, 12], document: [21, 22], boundaries: [101, 102], maximum: 6, vocabulary: 200) }
    #expect(throws: (any Error).self) { try NativeEncoderReranker.pair(query: [-1], document: [21], boundaries: [101, 102], maximum: 7, vocabulary: 200) }
  }

  @Test func refusesChangedAbsolutePositionValuesBeforeTheyAreDropped() throws {
    var data = Data()
    for position in 0..<4 {
      data.append(contentsOf: (0..<8).map { UInt8((UInt64(position) >> ($0 * 8)) & 255) })
    }
    try NativeEncoderRerankerSelection.validatePositionBuffer(data, positions: 4)
    #expect(throws: (any Error).self) { try NativeEncoderRerankerSelection.validatePositionBuffer(data.dropLast(), positions: 4) }
    data[16] = 3
    #expect(throws: (any Error).self) { try NativeEncoderRerankerSelection.validatePositionBuffer(data, positions: 4) }
  }

  @Test func preservesRawLogitsAndStableSigmoidWithoutChangingScoreOrder() throws {
    #expect(try NativeEncoderReranker.score(logit: -4.320078, activation: .identity) == -4.320078)
    #expect(try NativeEncoderReranker.score(logit: 1000, activation: .sigmoid) == 1)
    #expect(try NativeEncoderReranker.score(logit: -1000, activation: .sigmoid) == 0)
    #expect(abs(try NativeEncoderReranker.score(logit: 2, activation: .sigmoid) - 0.8807970779778823) < 1e-12)
    #expect(throws: (any Error).self) { try NativeEncoderReranker.score(logit: .nan, activation: .identity) }
  }

  private func response(_ api: EngineUtilityAPI, model: String = "bert-reranker:/tmp/checkpoint") async throws -> (Int, [String: Any]) {
    var sockets: [Int32] = [-1, -1]
    #expect(socketpair(AF_UNIX, SOCK_STREAM, 0, &sockets) == 0)
    defer { close(sockets[0]); close(sockets[1]) }
    let body = try JSONSerialization.data(withJSONObject: ["model": model, "query": "population", "documents": ["museum", "population", "population"], "return_documents": true, "top_n": 2])
    let result = await api.serve(sockets[0], method: "POST", route: "/v1/rerank", body: body)
    shutdown(sockets[0], SHUT_WR)
    var bytes = [UInt8](repeating: 0, count: 65536)
    let count = read(sockets[1], &bytes, bytes.count)
    let wire = Data(bytes.prefix(max(0, count)))
    let marker = try #require(wire.range(of: Data("\r\n\r\n".utf8)))
    let payload = try JSONSerialization.jsonObject(with: wire.suffix(from: marker.upperBound)) as? [String: Any] ?? [:]
    return (result.status, payload)
  }

  @Test func routeRetainsRawScoreKindOriginalIndicesAndStableTies() async throws {
    let (status, body) = try await response(.init(tokens: nil, embeddings: nil, reranker: EncoderRerankFake()))
    #expect(status == 200 && body["scoring"] as? String == "bert-cross-encoder-logit")
    let rows = try #require(body["results"] as? [[String: Any]])
    #expect(rows.map { $0["index"] as? Int } == [1, 2])
    #expect(rows[0]["relevance_score"] as? Double == 8.6)
    #expect((rows[0]["document"] as? [String: String])?["text"] == "population")
  }

  @Test func routeRefusesWrongTaskScoreSemantics() async throws {
    let (status, _) = try await response(.init(tokens: nil, embeddings: nil, reranker: EncoderRerankFake(scoring: .qwenYesNo)))
    #expect(status == 502)
  }

  @Test func selectorRefusesRemoteOrRelativeFolders() throws {
    #expect(try NativeEncoderReranker.directory(model: "bert-reranker:/tmp/a/../checkpoint").path == "/tmp/checkpoint")
    for selector in ["bert-reranker:relative", "bert-reranker:https://example.test/model", "bert-reranker:/tmp/a\n", "qwen3-reranker:/tmp/a"] {
      #expect(throws: (any Error).self) { try NativeEncoderReranker.directory(model: selector) }
    }
  }
}
