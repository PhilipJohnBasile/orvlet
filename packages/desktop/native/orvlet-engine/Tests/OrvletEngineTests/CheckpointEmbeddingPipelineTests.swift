// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import MLXLMCommon
import Testing
@testable import OrvletEngine

@Suite(.serialized) struct CheckpointEmbeddingPipelineTests {
  init() { MetalLibraryAnchor.register }

  @Test func requestProfilesAreExplicitAndStrict() throws {
    func parse(_ value: Any?) throws -> LocalEmbeddingRequest {
      var body: [String: Any] = ["model": "selected", "input": "hello"]
      if let value { body["orvlet"] = value }
      return try LocalEmbeddingRequest(body: JSONSerialization.data(withJSONObject: body))
    }
    #expect(try parse(nil).profile == .orvlet)
    #expect(try parse(NSNull()).profile == .orvlet)
    #expect(try parse(["embedding_profile": "orvlet"]).profile == .orvlet)
    #expect(try parse(["embedding_profile": "checkpoint"]).profile == .checkpoint)
    for invalid: Any in [true, "checkpoint", [:], ["embedding_profile": true],
      ["embedding_profile": "unknown"], ["embedding_profile": "checkpoint", "normalize": true]] {
      #expect(throws: (any Error).self) { try parse(invalid) }
    }
  }

  @Test func responseRequiresActualPipelineAndPreservesRawValues() throws {
    let request = try LocalEmbeddingRequest(body: Data(#"{"model":"selected","input":"hello","orvlet":{"embedding_profile":"checkpoint"}}"#.utf8))
    let descriptor = LocalEmbeddingDescriptor(id: "selected", label: "selected", dimensions: 2)
    let completion = LocalEmbeddingCompletion(model: "selected", vectors: [[3, 4]], promptTokens: 4,
      checkpointPipeline: .init(tokenLimit: 128, truncationSide: "right", pooling: "mean", normalize: false))
    let response = try request.response(completion, descriptor: descriptor)
    let data = try #require(response["data"] as? [[String: Any]])
    #expect(data[0]["embedding"] as? [Double] == [3, 4])
    let extensionValue = try #require(response["orvlet"] as? [String: Any])
    let pipeline = try #require(extensionValue["embedding_pipeline"] as? [String: Any])
    #expect(pipeline["normalization"] as? String == "none")
    #expect(pipeline["token_limit"] as? Int == 128)
    #expect(throws: (any Error).self) {
      try request.response(.init(model: "selected", vectors: [[0.6, 0.8]], promptTokens: 4), descriptor: descriptor)
    }
    let defaultRequest = try LocalEmbeddingRequest(body: Data(#"{"model":"selected","input":"hello"}"#.utf8))
    #expect(throws: (any Error).self) { try defaultRequest.response(completion, descriptor: descriptor) }
  }

  private struct TestTokenizer: MLXLMCommon.Tokenizer {
    var bosToken: String? { "start" }
    var eosToken: String? { "end" }
    var unknownToken: String? { nil }
    func encode(text: String, addSpecialTokens: Bool) -> [Int] {
      let ids = text.split(separator: " ").compactMap { Int($0) }
      return addSpecialTokens ? [0] + ids + [9] : ids
    }
    func decode(tokenIds: [Int], skipSpecialTokens: Bool) -> String { "" }
    func convertTokenToId(_ token: String) -> Int? { nil }
    func convertIdToToken(_ id: Int) -> String? { nil }
    func applyChatTemplate(messages: [[String: any Sendable]], tools: [[String: any Sendable]]?,
      additionalContext: [String: any Sendable]?) throws -> [Int] { throw TokenizerError.missingChatTemplate }
  }

  private func choice(normalize: Bool, side: String = "right") -> NativeEmbeddingSelection.Choice {
    .init(directory: URL(fileURLWithPath: "/synthetic"), label: "synthetic",
      identity: .init(provider: "test", model: "test", language: "en", revision: 1,
        dimension: 2, systemVersion: "test", strategy: "mean", normalization: "l2-v1", pipeline: "product"),
      maximumTokens: 4, pooling: "mean", backend: .mlx, lowercase: false,
      checkpointNormalize: normalize, checkpointTruncationSide: side)
  }

  @Test func checkpointTruncationPreservesRawOrDeclaredNormalizedPooling() throws {
    try Device.withDefaultDevice(.gpu) {
      for side in ["left", "right"] {
        for normalize in [false, true] {
          var submitted: [[Int]] = []
          let result = try NativeSentenceEmbeddingEvaluation.encode("1 2 3 4", tokenizer: TestTokenizer(),
            selected: choice(normalize: normalize, side: side), policy: .truncate, contextTokens: nil,
            checkpointPipeline: true) { tokens in
              submitted.append(tokens)
              return MLXArray(Array(repeating: [Float(3), Float(4)], count: tokens.count).flatMap { $0 })
                .reshaped(1, tokens.count, 2)
            }
          #expect(submitted == [side == "left" ? [0, 3, 4, 9] : [0, 1, 2, 9]])
          #expect(result.promptTokens == 4)
          let expected = normalize ? [0.6, 0.8] : [3.0, 4.0]
          #expect(zip(result.vector, expected).allSatisfy { abs($0 - $1) < 1e-7 })
        }
      }
    }
  }

  @Test func defaultStillUsesCompleteWindowsAndCheckpointAcceptsFiniteZeroOutput() throws {
    try Device.withDefaultDevice(.gpu) {
      var submitted: [[Int]] = []
      let product = try NativeSentenceEmbeddingEvaluation.encode("1 2 3 4", tokenizer: TestTokenizer(),
        selected: choice(normalize: false), policy: .completeWindows, contextTokens: nil) { tokens in
          submitted.append(tokens)
          return MLXArray(Array(repeating: [Float(3), Float(4)], count: tokens.count).flatMap { $0 })
            .reshaped(1, tokens.count, 2)
        }
      #expect(submitted == [[0, 1, 2, 9], [0, 3, 4, 9]])
      #expect(product.promptTokens == 8)
      #expect(zip(product.vector, [0.6, 0.8]).allSatisfy { abs($0 - $1) < 1e-10 })
      for normalize in [false, true] {
        let zero = try NativeSentenceEmbeddingEvaluation.encode("1", tokenizer: TestTokenizer(),
          selected: choice(normalize: normalize), policy: .truncate, contextTokens: nil,
          checkpointPipeline: true) { tokens in MLXArray.zeros([1, tokens.count, 2]) }
        #expect(zero.vector == [0, 0])
      }
    }
  }

  private struct UnsupportedEncoder: NativeSentenceEncoder {
    let dimensions = 2
    func sentenceVector(_ text: String, policy: NativeEmbeddingInputPolicy, contextTokens: Int?) async throws -> (vector: [Double], promptTokens: Int)? {
      (vector: [0.6, 0.8], promptTokens: 1)
    }
  }

  @Test func unsupportedBackendCannotSilentlyUseDefaultVectors() async throws {
    let encoder = UnsupportedEncoder()
    #expect(encoder.checkpointPipeline == nil)
    await #expect(throws: (any Error).self) { try await encoder.checkpointSentenceVector("hello") }
    #expect(try await encoder.sentenceVector("hello")?.vector == [0.6, 0.8])
  }
}
