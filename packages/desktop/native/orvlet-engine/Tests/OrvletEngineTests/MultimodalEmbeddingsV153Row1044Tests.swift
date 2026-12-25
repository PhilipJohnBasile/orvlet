// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import Testing
@testable import OrvletEngine

@Suite struct MultimodalEmbeddingsV153Row1044Tests {
  private func json(_ object: [String: Any]) throws -> Data { try JSONSerialization.data(withJSONObject: object) }

  private func message(_ body: () throws -> Any) -> String {
    do { _ = try body(); return "accepted" } catch { return String(describing: error) }
  }

  @Test func routesAreInferenceScopedAndTurnGated() {
    #expect(EngineUtilityAPI.route(for: "/v1/multimodal/embeddings") == "/v1/multimodal/embeddings")
    #expect(EngineUtilityAPI.route(for: "/v1/multimodal/rerank/") == "/v1/multimodal/rerank")
    #expect(EngineRequestPriority.readsPriority(method: "POST", path: "/v1/multimodal/embeddings"))
    #expect(EngineRequestPriority.readsPriority(method: "POST", path: "/v1/multimodal/rerank"))
    #expect(EngineKeyTable.routes.first { $0.path == "/v1/multimodal/embeddings" }?.scope == .inference)
    #expect(EngineKeyTable.routes.first { $0.path == "/v1/multimodal/rerank" }?.scope == .inference)
    // Registered with the request-id cancellation registry, like text rerank and classification.
    #expect(EngineUtilityAPI.cancellableTextTaskRoutes.contains("/v1/multimodal/embeddings"))
    #expect(EngineUtilityAPI.cancellableTextTaskRoutes.contains("/v1/multimodal/rerank"))
  }

  @Test func parsesTypedTextAndLocalImageWithoutEchoableURLs() throws {
    let image = visionTestImage(width: 32, height: 32, text: nil)
    let request = try LocalMultimodalEmbeddingRequest(body: json([
      "model": "local/clip",
      "input": [
        ["id": "caption", "type": "text", "content": "a red square"],
        ["id": "photo", "type": "image", "content": visionDataURL(image)],
      ],
    ]))
    #expect(request.model == "local/clip")
    #expect(request.inputs.map(\.id) == ["caption", "photo"])
    #expect(request.inputs.map { $0.content.type } == ["text", "image"])
    if case .image(let parsed) = request.inputs[1].content {
      #expect(parsed.mediaType == "image/png")
      #expect(parsed.prepared.image.width > 0)
    } else { Issue.record("The image input was not parsed as an image.") }

    let remote = message { try LocalMultimodalEmbeddingRequest(body: json(["model": "m", "input": [
      ["id": "remote", "type": "image", "content": "https://example.test/image.png"],
    ]])) }
    #expect(remote.contains("not fetched"))
  }

  @Test func refusesDuplicateIdsUnknownFieldsAndOversizedText() throws {
    let duplicate = message { try LocalMultimodalEmbeddingRequest(body: json(["model": "m", "input": [
      ["id": "same", "type": "text", "content": "one"],
      ["id": "same", "type": "text", "content": "two"],
    ]])) }
    #expect(duplicate.contains("unique"))

    let unknown = message { try LocalMultimodalEmbeddingRequest(body: json(["model": "m", "input": [
      ["id": "text", "type": "text", "content": "hello", "ignored": true],
    ]])) }
    #expect(unknown.contains("not supported"))

    let long = String(repeating: "a", count: 65_537)
    let oversized = message { try LocalMultimodalEmbeddingRequest(body: json(["model": "m", "input": [
      ["id": "text", "type": "text", "content": long],
    ]])) }
    #expect(oversized.contains("65,536"))
  }

  @Test func parsesTypedRerankAndKeepsStableCosineTies() throws {
    let request = try LocalMultimodalRerankRequest(body: json([
      "model": "local/clip", "top_n": 2,
      "query": ["id": "q", "type": "text", "content": "yellow bird"],
      "candidates": [
        ["id": "first", "type": "text", "content": "yellow bird"],
        ["id": "second", "type": "text", "content": "yellow bird"],
        ["id": "third", "type": "text", "content": "blue ocean"],
      ],
    ]))
    #expect(request.candidates.count == 3)
    #expect(request.topN == 2)
    let ranked = LocalMultimodalEmbeddingAPI.rank(query: [1, 0], candidates: [[1, 0], [1, 0], [-1, 0]], topN: 2)
    #expect(ranked.map(\.index) == [0, 1])
    #expect(ranked.map(\.score) == [1, 1])
    #expect(LocalMultimodalEmbeddingAPI.score(query: [1, 0], candidate: [-1, 0]) == 0)
  }

  @Test func textWindowsKeepTheCompleteTailAndEnforceTheBatchBudget() throws {
    let content = Array(0..<151)
    let windows = try NativeCLIPTextWindows.split(content, capacity: 75, maximumWindows: 3)
    #expect(windows.map(\.count) == [75, 75, 1])
    #expect(windows.flatMap { $0 } == content)
    #expect(message { try NativeCLIPTextWindows.split(content, capacity: 75, maximumWindows: 2) }
      .contains("window"))
  }

  @Test func tokenizerProvidesStrictUnboundedContentWithoutChangingFixedWidthEncoding() throws {
    let directory = FileManager.default.temporaryDirectory.appendingPathComponent("orvlet-clip-tokenizer-\(UUID().uuidString)", isDirectory: true)
    try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: directory) }
    let vocabulary: [String: Int] = ["<|startoftext|>": 0, "<|endoftext|>": 1, "a</w>": 2]
    try JSONSerialization.data(withJSONObject: vocabulary).write(to: directory.appendingPathComponent("vocab.json"))
    try Data("#version: 0.2\n".utf8).write(to: directory.appendingPathComponent("merges.txt"))
    let tokenizer = try CLIPTokenizer(directory: directory, maxLength: 4)
    try tokenizer.validateVocabulary(size: 3)
    #expect(try tokenizer.encodeUnbounded("a a") == [0, 2, 2, 1])
    #expect(tokenizer.encode("a a") == [0, 2, 2, 1])
    #expect(message { try tokenizer.encodeUnbounded("b") }.contains("missing a token"))
  }

  @Test func identifiesCLIPAsAnEmbeddingCandidateRatherThanAChatModel() async throws {
    let directory = FileManager.default.temporaryDirectory.appendingPathComponent("orvlet-clip-config-\(UUID().uuidString)", isDirectory: true)
    try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: directory) }
    try json(["model_type": "clip", "architectures": ["CLIPModel"]])
      .write(to: directory.appendingPathComponent("config.json"))
    let readiness = await NativeModelReadiness.inspect(directory)
    #expect(readiness.embeddingCandidate)
    #expect(readiness.notForChat)
    #expect(!readiness.canChat)
    #expect(NativeCLIPEmbeddingSelection.isCandidate(directory))
  }

  @Test func validatesNormalizedVectorsAndModelIdentity() throws {
    let descriptor = LocalMultimodalEmbeddingDescriptor(id: "local/clip", dimensions: 2,
      identity: "sha256:" + String(repeating: "a", count: 64))
    let good = LocalMultimodalEmbeddingCompletion(model: "local/clip", vectors: [[1, 0]], promptTokens: 2, loadDurationNanoseconds: 0)
    try LocalMultimodalEmbeddingAPI.validate(good, descriptor: descriptor, model: "local/clip", count: 1)

    let wrongIdentity = LocalMultimodalEmbeddingCompletion(model: "other", vectors: [[1, 0]], promptTokens: 2, loadDurationNanoseconds: 0)
    #expect(message { try LocalMultimodalEmbeddingAPI.validate(wrongIdentity, descriptor: descriptor, model: "local/clip", count: 1) }
      .contains("invalid vector"))

    let nonUnit = LocalMultimodalEmbeddingCompletion(model: "local/clip", vectors: [[2, 0]], promptTokens: 2, loadDurationNanoseconds: 0)
    #expect(message { try LocalMultimodalEmbeddingAPI.validate(nonUnit, descriptor: descriptor, model: "local/clip", count: 1) }
      .contains("invalid vector"))
  }
}
