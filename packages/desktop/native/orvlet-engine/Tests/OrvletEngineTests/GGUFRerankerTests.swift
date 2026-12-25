// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import CLabGGUF
import Darwin
import Foundation
import Testing
@testable import OrvletEngine

private actor GGUFRerankFake: LocalQwenRerankResponding {
  let result: NativeQwenRerankResult
  init(scoring: NativeRerankScoring = .ggufRank, scores: [Double] = [-1.5, 4.25]) {
    result = NativeQwenRerankResult(scores: scores, promptTokens: 42, scoring: scoring)
  }
  func rerank(model: String, query: String, documents: [String], instruction: String?) async throws -> NativeQwenRerankResult {
    result
  }
}

private struct CrossEncoderEmbeddingFake: LocalEmbeddingResponding {
  let result: NativeQwenRerankResult?
  func configuredEmbeddingModel() async -> String? { "bge-reranker-gguf" }
  func embeddingModelIdentifiers() async -> [String] { ["bge-reranker-gguf"] }
  func embed(model: String, inputs: [String]) async throws -> (LocalEmbeddingCompletion, LocalEmbeddingDescriptor) {
    throw CoreFailure(code: "provider_failure", message: "embed() should not be called when cross-encoder rerank handles /v1/rerank")
  }
  func rerankCrossEncoder(model: String, query: String, documents: [String]) async throws -> NativeQwenRerankResult? {
    result
  }
}

@Suite struct GGUFRerankerTests {
  private func postRerank(_ api: EngineUtilityAPI, payload: [String: Any]) async throws -> (Int, [String: Any]) {
    var sockets: [Int32] = [-1, -1]
    guard socketpair(AF_UNIX, SOCK_STREAM, 0, &sockets) == 0 else {
      throw CoreFailure(code: "provider_failure", message: "socketpair failed")
    }
    defer { close(sockets[0]); close(sockets[1]) }
    let body = try JSONSerialization.data(withJSONObject: payload)
    _ = await api.serve(sockets[0], method: "POST", route: "/v1/rerank", body: body)
    shutdown(sockets[0], SHUT_WR)
    var raw = Data()
    var buffer = [UInt8](repeating: 0, count: 4096)
    while true {
      let n = read(sockets[1], &buffer, buffer.count)
      if n <= 0 { break }
      raw.append(contentsOf: buffer.prefix(n))
    }
    let text = String(decoding: raw, as: UTF8.self)
    let parts = text.components(separatedBy: "\r\n\r\n")
    let statusLine = parts.first?.components(separatedBy: "\r\n").first ?? ""
    let status = Int(statusLine.split(separator: " ").dropFirst().first ?? "0") ?? 0
    let json = (try? JSONSerialization.jsonObject(with: Data((parts.dropFirst().joined(separator: "\r\n\r\n")).utf8)) as? [String: Any]) ?? [:]
    return (status, json)
  }

  @Test func selectorValidationAcceptsAbsoluteGGUFAndRejectsInvalid() throws {
    let url = try NativeGGUFReranker.file(model: "gguf-reranker:/tmp/models/../bge-reranker.gguf")
    #expect(url.path == "/tmp/bge-reranker.gguf")
    for invalid in [
      "gguf-reranker:relative/model.gguf",
      "gguf-reranker:/tmp/not-a-gguf.bin",
      "gguf-reranker:/tmp/bad\nname.gguf",
      "bert-reranker:/tmp/model.gguf",
    ] {
      #expect(throws: (any Error).self) {
        _ = try NativeGGUFReranker.file(model: invalid)
      }
    }
  }

  @Test func explicitGGUFRerankerRouteScoresAndRanksDescending() async throws {
    let api = EngineUtilityAPI(tokens: nil, embeddings: nil, reranker: GGUFRerankFake(scoring: .ggufRank, scores: [-2.75, 5.5]))
    let (status, json) = try await postRerank(api, payload: [
      "model": "gguf-reranker:/tmp/bge-reranker.gguf",
      "query": "apple silicon metal",
      "documents": ["unrelated", "metal gpu kernel"],
      "return_documents": true,
    ])
    #expect(status == 200)
    #expect(json["scoring"] as? String == "gguf-cross-encoder-rank")
    let results = try #require(json["results"] as? [[String: Any]])
    #expect(results.count == 2)
    #expect(results[0]["index"] as? Int == 1)
    #expect(results[0]["relevance_score"] as? Double == 5.5)
    #expect(results[1]["index"] as? Int == 0)
    #expect(results[1]["relevance_score"] as? Double == -2.75)

    // Rejects mismatched scoring semantics.
    let mismatchAPI = EngineUtilityAPI(tokens: nil, embeddings: nil, reranker: GGUFRerankFake(scoring: .qwenYesNo, scores: [0.2, 0.8]))
    let (mismatchStatus, _) = try await postRerank(mismatchAPI, payload: [
      "model": "gguf-reranker:/tmp/bge-reranker.gguf",
      "query": "q",
      "documents": ["a", "b"],
    ])
    #expect(mismatchStatus >= 400)

    // Rejects instruction for GGUF cross-encoder.
    let (instructionStatus, _) = try await postRerank(api, payload: [
      "model": "gguf-reranker:/tmp/bge-reranker.gguf",
      "query": "q",
      "documents": ["a", "b"],
      "instruction": "custom instruction",
    ])
    #expect(instructionStatus == 400)
  }

  @Test func configuredCrossEncoderRerankerHandlesRerankWithoutEmbedFallback() async throws {
    let fake = CrossEncoderEmbeddingFake(result: NativeQwenRerankResult(scores: [0.1, 3.4], promptTokens: 28, scoring: .ggufRank))
    let api = EngineUtilityAPI(tokens: nil, embeddings: fake, reranker: nil)
    let (status, json) = try await postRerank(api, payload: [
      "model": "bge-reranker-gguf",
      "query": "kv cache",
      "documents": ["weather", "paged kv cache"],
    ])
    #expect(status == 200)
    #expect(json["scoring"] as? String == "gguf-cross-encoder-rank")
    let results = try #require(json["results"] as? [[String: Any]])
    #expect(results.first?["index"] as? Int == 1)
    #expect(results.first?["relevance_score"] as? Double == 3.4)
  }

  @Test func readinessRecognizesGGUFRankPoolingAsCrossEncoderReranker() throws {
    let dir = FileManager.default.temporaryDirectory.appendingPathComponent("orvlet-gguf-rank-\(UUID().uuidString)", isDirectory: true)
    try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: dir) }
    let file = dir.appendingPathComponent("bge-reranker-v2-m3.gguf")
    try writeMinimalRankGGUF(to: file)

    let readiness = try #require(GGUFEncoderInfo.readiness(file))
    #expect(readiness.embeddingCandidate == true)
    #expect(readiness.notForChat == true)
    #expect(readiness.canChat == false)
    #expect(readiness.reason.contains("Cross-encoder reranker"))
    #expect(readiness.reason.contains("rank pooling"))
  }

  @Test func cABINullGuardrails() {
    #expect(lab_gguf_encoder_is_reranker(nil) == false)
    var err = [CChar](repeating: 0, count: 256)
    var score: Float = 0
    var token: Int32 = 1
    #expect(lab_gguf_encoder_rank(nil, &token, 1, &score, &err, err.count) == -1)
    var count = 0
    #expect(lab_gguf_encoder_pair_tokens(nil, "q", 1, "d", 1, &token, 1, &count, &err, err.count) == -1)
  }

  private func writeMinimalRankGGUF(to url: URL) throws {
    var data = Data()
    func append<T>(_ value: T) {
      var v = value
      withUnsafeBytes(of: &v) { data.append(contentsOf: $0) }
    }
    func appendString(_ s: String) {
      let utf8 = Array(s.utf8)
      append(UInt64(utf8.count).littleEndian)
      data.append(contentsOf: utf8)
    }
    // GGUF v3 header: magic "GGUF", version 3, tensor_count 1, metadata_kv_count 2
    data.append(contentsOf: Array("GGUF".utf8))
    append(UInt32(3).littleEndian)
    append(UInt64(1).littleEndian)
    append(UInt64(2).littleEndian)
    // KV 1: general.architecture = "bert" (GGUF_TYPE_STRING = 8)
    appendString("general.architecture")
    append(UInt32(8).littleEndian)
    appendString("bert")
    // KV 2: bert.pooling_type = 4 (GGUF_TYPE_UINT32 = 4)
    appendString("bert.pooling_type")
    append(UInt32(4).littleEndian)
    append(UInt32(4).littleEndian)
    // Tensor 0: "cls.weight", n_dims = 1, dim[0] = 1, type = GGML_TYPE_F32 (0), offset = 0
    appendString("cls.weight")
    append(UInt32(1).littleEndian)
    append(UInt64(1).littleEndian)
    append(UInt32(0).littleEndian)
    append(UInt64(0).littleEndian)
    // Pad header to 32-byte alignment and append 4-byte F32 tensor payload
    let remainder = data.count % 32
    if remainder != 0 {
      data.append(contentsOf: [UInt8](repeating: 0, count: 32 - remainder))
    }
    append(Float(1.0).bitPattern.littleEndian)
    try data.write(to: url)
  }
}
