// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import Testing
@testable import OrvletEngine

/// `return_progress` (specs/orvlet-engine-runtime-parity.md, "Prompt progress") against a fake that
/// reports prompt progress before its answer. Real MLX and GGUF prefill are in RuntimeParityModelTests.
private struct ProgressResponder: LocalModelResponding {
  func modelIdentifiers() async -> [String] { ["fixture-model"] }
  func complete(model: String, messages: [LocalChatMessage], maxTokens: Int?, temperature: Double?) async throws -> LocalChatCompletion {
    LocalChatCompletion(text: "ok", promptTokens: 1024, outputTokens: 1)
  }
  func stream(model: String, messages: [LocalChatMessage], maxTokens: Int?, temperature: Double?) async throws -> LocalModelStream {
    throw CoreFailure(code: "unavailable_capability", message: "unused")
  }
  func complete(model: String, request: LocalInferenceRequest) async throws -> LocalChatCompletion {
    LocalChatCompletion(text: "ok", promptTokens: 1024, outputTokens: 1)
  }
  func stream(model: String, request: LocalInferenceRequest) async throws -> LocalModelStream {
    let (events, continuation) = AsyncThrowingStream<LocalModelStreamEvent, Error>.makeStream()
    if request.returnProgress {
      for done in [0, 512, 1024] {
        continuation.yield(.promptProgress(.init(processed: done, total: 1024, cached: 0, elapsedMs: done / 10)))
      }
    }
    continuation.yield(.text("ok"))
    continuation.yield(.completion(LocalChatCompletion(text: "ok", promptTokens: 1024, outputTokens: 1)))
    continuation.finish()
    return LocalModelStream(events: events)
  }
}

@Suite(.serialized) struct PromptProgressTests {
  static let token = String(repeating: "1", count: 64)

  private func frames(_ port: UInt16, _ path: String, _ body: [String: Any]) async throws -> (status: Int, objects: [[String: Any]]) {
    let reply = try await http(port, "POST", path: path, token: Self.token, body: try JSONSerialization.data(withJSONObject: body),
      contentType: "application/json")
    let objects = String(decoding: reply.body, as: UTF8.self).split(separator: "\n").filter { $0.hasPrefix("data: {") }
      .compactMap { try? JSONSerialization.jsonObject(with: Data($0.dropFirst(6).utf8)) as? [String: Any] }
    return (reply.status, objects)
  }

  @Test func progressChunksPrecedeTheAnswerWhenAskedFor() async throws {
    let server = LocalModelServer(responder: ProgressResponder(), port: 0, accessToken: Self.token)
    try server.start()
    defer { try? server.stop() }
    let port = UInt16(try #require(server.endpoint?.port))
    let messages: [[String: Any]] = [["role": "user", "content": "hi"]]
    for (path, body) in [("/v1/chat/completions", ["messages": messages, "stream": true, "return_progress": true] as [String: Any]),
      ("/v1/completions", ["prompt": "hi", "stream": true, "return_progress": true])] {
      let reply = try await frames(port, path, body)
      #expect(reply.status == 200)
      let progress = reply.objects.compactMap { $0["prompt_progress"] as? [String: Any] }
      #expect(progress.map { $0["processed"] as? Int } == [0, 512, 1024], "\(path)")
      #expect(progress.last?["total"] as? Int == 1024)
      #expect(progress.last?["cache"] as? Int == 0)
      #expect(progress.last?["time_ms"] as? Int == 102)
      #expect(reply.objects.filter { $0["prompt_progress"] != nil }.allSatisfy { ($0["choices"] as? [Any])?.isEmpty == true })
      let firstText = reply.objects.firstIndex { ((($0["choices"] as? [[String: Any]])?.first?["delta"] as? [String: Any])?["content"] as? String) == "ok"
        || (($0["choices"] as? [[String: Any]])?.first?["text"] as? String) == "ok" }
      let lastProgress = reply.objects.lastIndex { $0["prompt_progress"] != nil }
      #expect(firstText != nil && lastProgress != nil && lastProgress! < firstText!, "progress precedes the text")
    }
    // Without the flag, no progress; without streaming, a refusal.
    let plain = try await frames(port, "/v1/chat/completions", ["messages": messages, "stream": true])
    #expect(plain.objects.allSatisfy { $0["prompt_progress"] == nil })
    #expect(try await frames(port, "/v1/chat/completions", ["messages": messages, "return_progress": true]).status == 400)
    #expect(try await frames(port, "/v1/completions", ["prompt": "hi", "return_progress": true]).status == 400)
    #expect(try await frames(port, "/v1/chat/completions", ["messages": messages, "stream": true, "return_progress": "yes"]).status == 400)
  }
}
