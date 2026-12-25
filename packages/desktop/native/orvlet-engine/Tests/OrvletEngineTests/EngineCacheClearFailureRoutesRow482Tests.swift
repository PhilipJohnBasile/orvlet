// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import Testing
@testable import OrvletEngine

@Suite struct EngineCacheClearFailureRoutesRow482Tests {
  static let token = String(repeating: "7", count: 64)

  @Test func bothClearRoutesReturnTheInjectedColdTierFailure() async throws {
    let partition = PromptCachePartition(key: "task", salt: nil)
    let requests: [(path: String, body: Data)] = [
      (EngineCacheAPI.clearRoute, Data("{}".utf8)),
      ("/orvlet/cache/partitions/\(partition.id)/clear", Data()),
    ]
    let server = LocalModelServer(responder: FailingCacheClearController(), port: 0, accessToken: Self.token)
    try server.start()
    defer { try? server.stop() }
    let port = UInt16(try #require(server.endpoint?.port))

    for request in requests {
      let reply = try await http(port, "POST", path: request.path, token: Self.token, body: request.body,
        contentType: "application/json")
      let body = (try? JSONSerialization.jsonObject(with: reply.body) as? [String: Any]) ?? [:]
      let error = body["error"] as? [String: Any]
      #expect(reply.status == 502, "\(request.path)")
      #expect(error?["code"] as? String == "cold_cache_clear_failed", "\(request.path)")
      #expect(error?["message"] as? String == "The cold prompt cache could not be cleared.", "\(request.path)")
    }
  }
}

private struct FailingCacheClearController: LocalModelResponding, EngineCacheControlling {
  func modelIdentifiers() async -> [String] { ["fixture-model"] }

  func complete(model: String, messages: [LocalChatMessage], maxTokens: Int?, temperature: Double?) async throws -> LocalChatCompletion {
    throw CoreFailure(code: "unavailable_capability", message: "This fixture does not complete requests.")
  }

  func stream(model: String, messages: [LocalChatMessage], maxTokens: Int?, temperature: Double?) async throws -> LocalModelStream {
    throw CoreFailure(code: "unavailable_capability", message: "This fixture does not stream requests.")
  }

  func promptCacheStats() async -> PromptCacheStats {
    NativePromptReuse().stats(enabled: true) { UInt64($0) }
  }

  func clearPromptCache(_ partition: PromptCachePartition?) async throws -> (cleared: Int, tokens: Int) {
    throw CoreFailure(code: "cold_cache_clear_failed", message: "The cold prompt cache could not be cleared.")
  }

  func listCacheSlots() async throws -> [PromptCacheSlots.Info] { [] }

  func saveCacheSlot(_ name: String, partition: PromptCachePartition) async throws -> PromptCacheSlots.Info {
    throw EngineAPIFailure.notFound("No cache slots are available.")
  }

  func restoreCacheSlot(_ name: String, partition: PromptCachePartition) async throws -> Int {
    throw EngineAPIFailure.notFound("No cache slots are available.")
  }

  func eraseCacheSlot(_ name: String) async throws {}
  func parsers() async -> EngineParsers { EngineParsers(loaded: nil, available: EngineParsers.available) }
}
