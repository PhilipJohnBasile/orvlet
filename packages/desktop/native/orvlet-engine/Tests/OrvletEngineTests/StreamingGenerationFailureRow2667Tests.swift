// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import Testing
@testable import OrvletEngine

/// Streams one piece of text, then fails (row 2667: a stream under way reports the failure instead of ending as a completion).
private struct MidStreamFailureResponder: LocalModelResponding {
  static let id = "fixture-fail"
  static let failure = CoreFailure(code: "generation_failed", message: "The model stopped producing tokens.")

  func modelIdentifiers() async -> [String] { [Self.id] }
  func modelListing() async -> [LocalModelListing] { [.init(id: Self.id, loaded: true, contextTokens: 8192)] }
  func complete(model: String, messages: [LocalChatMessage], maxTokens: Int?, temperature: Double?) async throws -> LocalChatCompletion {
    throw Self.failure
  }
  func stream(model: String, messages: [LocalChatMessage], maxTokens: Int?, temperature: Double?) async throws -> LocalModelStream {
    let (stream, continuation) = AsyncThrowingStream<LocalModelStreamEvent, Error>.makeStream()
    continuation.yield(.text("Partial "))
    continuation.finish(throwing: Self.failure)
    return LocalModelStream(events: stream)
  }
}

@Suite(.serialized) struct StreamingGenerationFailureRow2667Tests {
  static let token = String(repeating: "e", count: 64)

  private func post(_ path: String, _ object: [String: Any]) async throws -> (status: Int, text: String) {
    let server = LocalModelServer(responder: MidStreamFailureResponder(), port: 0, accessToken: Self.token)
    try server.start()
    defer { try? server.stop() }
    let port = UInt16(try #require(server.endpoint?.port))
    let reply = try await http(port, "POST", path: path, token: Self.token,
      body: try JSONSerialization.data(withJSONObject: object), contentType: "application/json")
    return (reply.status, String(decoding: reply.body, as: UTF8.self))
  }

  @Test func streamingResponsesReportsTheFailureAndNeverCompletes() async throws {
    let reply = try await post("/v1/responses", ["model": MidStreamFailureResponder.id, "input": "hello", "stream": true])
    #expect(reply.status == 200)
    #expect(reply.text.contains("response.failed"), "\(reply.text)")
    #expect(reply.text.contains("The model stopped producing tokens"), "\(reply.text)")
    #expect(!reply.text.contains("response.completed"))
    #expect(!reply.text.contains("[DONE]"))
  }

  @Test func streamingMessagesReportsTheFailureAndNeverStops() async throws {
    let reply = try await post("/v1/messages", ["model": MidStreamFailureResponder.id, "max_tokens": 64, "stream": true,
      "messages": [["role": "user", "content": "hello"]]])
    #expect(reply.status == 200)
    #expect(reply.text.contains("event: error"), "\(reply.text)")
    #expect(reply.text.contains("api_error"), "\(reply.text)")
    #expect(reply.text.contains("The model stopped producing tokens"), "\(reply.text)")
    #expect(!reply.text.contains("message_stop"))
  }

  @Test func streamingChatCompletionsReportsTheFailureWithoutDone() async throws {
    let reply = try await post("/v1/chat/completions", ["model": MidStreamFailureResponder.id, "stream": true,
      "messages": [["role": "user", "content": "hello"]]])
    #expect(reply.text.contains("The model stopped producing tokens"), "\(reply.text)")
    #expect(!reply.text.contains("[DONE]"))
  }
}
