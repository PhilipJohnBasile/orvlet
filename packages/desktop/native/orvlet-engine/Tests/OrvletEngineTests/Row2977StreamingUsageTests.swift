// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import Testing
@testable import OrvletEngine

/// Row 2977 (specs/native-sampling-cache-qualification.md, "Row 2977: streaming usage and hybrid
/// prefix reuse"): when a rendered-mode streaming chat completion produces tokens and then fails
/// post-generation tool validation (an incomplete tool call at max_tokens), the server must still
/// emit the final `usage` chunk with exact token counts before surfacing the error, so a coding-agent
/// benchmark can account the turn instead of recording it `INVALID`. This is the OrvletEngine proof;
/// `tests/row2977-streaming-usage.test.ts` is the separate Node `runKeeperChat` parser test.
private struct IncompleteToolCallResponder: LocalModelResponding {
  static let id = "fixture-incomplete-tool"
  /// The exact counts the test asserts are reported.
  static let promptTokens = 7
  static let completionTokens = 5
  static let cachedTokens = 3

  func modelIdentifiers() async -> [String] { [Self.id] }
  func modelListing() async -> [LocalModelListing] { [.init(id: Self.id, loaded: true, contextTokens: 8192)] }
  func complete(model: String, messages: [LocalChatMessage], maxTokens: Int?, temperature: Double?) async throws -> LocalChatCompletion {
    LocalChatCompletion(text: "", promptTokens: Self.promptTokens, outputTokens: Self.completionTokens,
      cachedPromptTokens: Self.cachedTokens)
  }
  func stream(model: String, messages: [LocalChatMessage], maxTokens: Int?, temperature: Double?) async throws -> LocalModelStream {
    throw CoreFailure(code: "unavailable_capability", message: "no legacy streaming")
  }
  func stream(model: String, request: LocalInferenceRequest) async throws -> LocalModelStream {
    let (stream, continuation) = AsyncThrowingStream<LocalModelStreamEvent, Error>.makeStream()
    // A complete-looking tool call that the turn still refuses: it ends at the length limit, so the
    // tool turn is incomplete (`finishReason` "length" with a non-empty `toolCalls`).
    let call = LocalToolCall(id: "call_1", name: "get_weather", arguments: #"{"city":"New York"}"#)
    continuation.yield(.toolCall(call))
    continuation.yield(.completion(LocalChatCompletion(
      text: "", promptTokens: Self.promptTokens, outputTokens: Self.completionTokens,
      finishReason: "length", toolCalls: [call], cachedPromptTokens: Self.cachedTokens)))
    continuation.finish()
    return LocalModelStream(events: stream)
  }
}

@Suite(.serialized) struct Row2977StreamingUsageTests {
  static let token = String(repeating: "2", count: 64)

  @Test func validationFailureStillEmitsTheExactUsageChunkBeforeTheError() async throws {
    let server = LocalModelServer(responder: IncompleteToolCallResponder(), port: 0, accessToken: Self.token)
    try server.start()
    defer { try? server.stop() }
    let port = UInt16(try #require(server.endpoint?.port))
    let body: [String: Any] = [
      "model": IncompleteToolCallResponder.id,
      "stream": true,
      "stream_options": ["include_usage": true],
      "messages": [["role": "user", "content": "What is the weather?"]],
      "tools": [["type": "function", "function": [
        "name": "get_weather", "description": "Get the weather",
        "parameters": ["type": "object", "properties": ["city": ["type": "string"]]],
      ]]],
    ]
    let reply = try await http(port, "POST", path: "/v1/chat/completions", token: Self.token,
      body: try JSONSerialization.data(withJSONObject: body), contentType: "application/json")
    let text = String(decoding: reply.body, as: UTF8.self)
    #expect(reply.status == 200, "\(text)")
    let events = text.split(separator: "\n").filter { $0.hasPrefix("data: ") && !$0.contains("[DONE]") }
      .compactMap { try? JSONSerialization.jsonObject(with: Data($0.dropFirst(6).utf8)) as? [String: Any] }
    // The usage chunk must be present with the exact token counts the receipt reported.
    let usageEvent = events.last { ($0["usage"] as? [String: Any]) != nil }
    let usage = try #require(usageEvent?["usage"] as? [String: Any], "a usage chunk is emitted before the error (\(text))")
    #expect(usage["prompt_tokens"] as? Int == IncompleteToolCallResponder.promptTokens)
    #expect(usage["completion_tokens"] as? Int == IncompleteToolCallResponder.completionTokens)
    #expect(usage["total_tokens"] as? Int == IncompleteToolCallResponder.promptTokens + IncompleteToolCallResponder.completionTokens)
    #expect((usage["prompt_tokens_details"] as? [String: Any])?["cached_tokens"] as? Int == IncompleteToolCallResponder.cachedTokens)
    // The tool-validation failure is still surfaced, and an error stream never sends [DONE].
    #expect(events.contains { $0["error"] is [String: Any] }, "the validation error is surfaced (\(text))")
    #expect(!text.contains("[DONE]"), "an error stream does not end with [DONE]")
  }
}
