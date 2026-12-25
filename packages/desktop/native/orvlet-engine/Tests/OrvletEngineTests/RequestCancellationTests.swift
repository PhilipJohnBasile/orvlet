// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import Testing
@testable import OrvletEngine

/// `POST /v1/mtplx/cancel/{request_id}` (specs/orvlet-engine-request-cancellation.md) against a fake
/// that generates slowly and honors task cancellation, so a request is still running when it is cancelled.
private final class SlowResponder: LocalModelResponding, @unchecked Sendable {
  let lock = NSLock()
  private(set) var started = 0
  private(set) var cancelledRuns = 0
  /// How long a request "generates" before it completes.
  var duration: Duration = .seconds(20)

  func modelIdentifiers() async -> [String] { ["slow-model"] }
  func complete(model: String, messages: [LocalChatMessage], maxTokens: Int?, temperature: Double?) async throws -> LocalChatCompletion {
    throw CoreFailure(code: "unavailable_capability", message: "unused")
  }
  func stream(model: String, messages: [LocalChatMessage], maxTokens: Int?, temperature: Double?) async throws -> LocalModelStream {
    throw CoreFailure(code: "unavailable_capability", message: "unused")
  }
  private func run() async throws -> LocalChatCompletion {
    lock.withLock { started += 1 }
    do { try await Task.sleep(for: duration) } catch { lock.withLock { cancelledRuns += 1 }; throw error }
    return LocalChatCompletion(text: "done", promptTokens: 2, outputTokens: 1)
  }
  func complete(model: String, request: LocalInferenceRequest) async throws -> LocalChatCompletion { try await run() }
  func stream(model: String, request: LocalInferenceRequest) async throws -> LocalModelStream {
    let (events, continuation) = AsyncThrowingStream<LocalModelStreamEvent, Error>.makeStream()
    let worker = Task {
      continuation.yield(.text("do"))
      do {
        let completion = try await run()
        continuation.yield(.text("ne"))
        continuation.yield(.completion(completion))
        continuation.finish()
      } catch { continuation.finish(throwing: error) }
    }
    return LocalModelStream(events: events, cancel: { worker.cancel() }, wait: { await worker.value })
  }
}

private final class SlowRankingResponder: LocalQwenRerankResponding, @unchecked Sendable {
  private let lock = NSLock()
  private var starts = 0
  private var stops = 0
  var started: Int { lock.withLock { starts } }
  var cancelled: Int { lock.withLock { stops } }
  func rerank(model: String, query: String, documents: [String], instruction: String?) async throws -> NativeQwenRerankResult {
    lock.withLock { starts += 1 }
    do { try await Task.sleep(for: .milliseconds(500)) }
    catch { lock.withLock { stops += 1 }; throw error }
    return .init(scores: documents.indices.map { Double(-$0) }, promptTokens: 8, scoring: .bertLogit)
  }
}

@Suite(.serialized) struct RequestCancellationTests {
  static let token = String(repeating: "6", count: 64)

  // MARK: Identity

  @Test func hintsArePrefixedValidatedAndHeadersWin() throws {
    let body = { (value: Any) in try JSONSerialization.data(withJSONObject: ["metadata": ["mtplx_request_id": value]]) }
    #expect(try EngineCancellationRegistry.hint(headers: [:], body: Data("{}".utf8)) == nil)
    #expect(try EngineCancellationRegistry.hint(headers: ["x-mtplx-request-id": " job-1 "], body: body("meta")) == "chatcmpl-job-1")
    #expect(try EngineCancellationRegistry.hint(headers: ["x-mtplx-request-id": ""], body: body("meta")) == "chatcmpl-meta",
      "an empty header falls back to metadata")
    #expect(try EngineCancellationRegistry.hint(headers: [:], body: body("chatcmpl-abc")) == "chatcmpl-abc", "already prefixed")
    #expect(try EngineCancellationRegistry.hint(headers: [:], body: body(String(repeating: "a", count: 96))) != nil)
    #expect(throws: LocalAPIInputError.self) { _ = try EngineCancellationRegistry.hint(headers: [:], body: body(String(repeating: "a", count: 97))) }
    #expect(throws: LocalAPIInputError.self) { _ = try EngineCancellationRegistry.hint(headers: [:], body: body(7)) }
    #expect(throws: LocalAPIInputError.self) { _ = try EngineCancellationRegistry.hint(headers: [:], body: body("-starts-with-dash")) }
    #expect(throws: LocalAPIInputError.self) { _ = try EngineCancellationRegistry.hint(headers: ["x-mtplx-request-id": "a/b"], body: Data("{}".utf8)) }
    #expect(EngineCancellationRegistry.pathID("/v1/mtplx/cancel/chatcmpl-job-1") == "chatcmpl-job-1")
    #expect(EngineCancellationRegistry.pathID("/v1/mtplx/cancel/a%2Fb") == nil)
    #expect(EngineCancellationRegistry.pathID("/v1/mtplx/cancel/a/b") == nil)
    #expect(EngineCancellationRegistry.pathID("/v1/mtplx/cancel/") == nil)
    #expect(EngineCancellationRegistry.pathID("/v1/mtplx/cancel/" + String(repeating: "a", count: 105)) != nil)
    #expect(EngineCancellationRegistry.pathID("/v1/mtplx/cancel/" + String(repeating: "a", count: 106)) == nil)
  }

  @Test func cancellationAndCompletionAreArbitratedAndCleanupIsIdentityGuarded() {
    let registry = EngineCancellationRegistry()
    let calls = LockedCounter()
    guard let first = registry.register("chatcmpl-a", cancel: { calls.increment() }) else { Issue.record("not registered"); return }
    #expect(registry.register("chatcmpl-a", cancel: {}) == nil, "an active duplicate is refused")
    #expect(registry.cancel("chatcmpl-a").cancelled == true && registry.activeCount == 1)
    #expect(registry.cancel("chatcmpl-a").cancelled == true && registry.activeCount == 1, "repeated cancels are acknowledged while it unwinds")
    #expect(calls.value == 1, "the task is cancelled once")
    #expect(!first.claimCompletion(), "a cancelled request cannot answer successfully")
    registry.unregister(first)
    #expect(registry.cancel("chatcmpl-a").cancelled == false && registry.activeCount == 0)
    guard let second = registry.register("chatcmpl-a", cancel: { calls.increment() }) else { Issue.record("not registered"); return }
    registry.unregister(first)
    #expect(registry.activeCount == 1, "late cleanup of the old handle keeps the replacement")
    #expect(second.claimCompletion())
    #expect(registry.cancel("chatcmpl-a").cancelled == false && registry.activeCount == 1, "a request that finished is not cancelled")
    #expect(calls.value == 1)
  }

  // MARK: Transport

  @Test func rerankingCancellationStopsOnlyItsRequestAndPreservesRepeat() async throws {
    let fake = SlowRankingResponder()
    let server = LocalModelServer(responder: SlowResponder(), port: 0, accessToken: Self.token, rerankResponder: fake)
    try server.start()
    defer { try? server.stop() }
    let port = UInt16(try #require(server.endpoint?.port))
    func rank(_ id: String, route: String = "/v1/rerank") async throws -> (status: Int, text: String) {
      var request = URLRequest(url: URL(string: "http://127.0.0.1:\(port)\(route)")!)
      request.httpMethod = "POST"
      request.timeoutInterval = 5
      request.setValue("Bearer \(Self.token)", forHTTPHeaderField: "Authorization")
      request.setValue(id, forHTTPHeaderField: "x-mtplx-request-id")
      request.httpBody = try JSONSerialization.data(withJSONObject: ["model": "bert-reranker:/tmp/test-checkpoint",
        "query": "Berlin", "documents": ["Berlin", "Paris"], "return_documents": true])
      let (data, response) = try await sessionData(for: request)
      return ((response as? HTTPURLResponse)?.statusCode ?? 0, String(decoding: data, as: UTF8.self))
    }
    async let stopped = rank("ranking-one")
    async let other = rank("ranking-two", route: "/reranking")
    try await waitUntil { fake.started == 2 }
    #expect(try await rank("ranking-one").status == 409)
    #expect(try await rank("unsafe/id").status == 400)
    #expect(try await cancel(port, "ranking-one")["cancelled"] as? Bool == true)
    let cancelled = try await stopped
    #expect(cancelled.status == 499)
    #expect(cancelled.text.contains("request_cancelled"))
    #expect(!cancelled.text.contains("relevance_score"))
    #expect(try await other.status == 200)
    #expect(fake.cancelled == 1)
    try await waitUntil { server.cancellations.activeCount == 0 }
    #expect(server.cancellations.activeCount == 0)
    #expect(try await cancel(port, "ranking-two")["cancelled"] as? Bool == false)
    #expect(try await rank("ranking-three", route: "/v1/reranking").status == 200)
    #expect(try await cancel(port, "ranking-three")["cancelled"] as? Bool == false)
  }

  private func serve(_ fake: SlowResponder, _ body: (UInt16, LocalModelServer) async throws -> Void) async throws {
    let server = LocalModelServer(responder: fake, port: 0, accessToken: Self.token)
    try server.start()
    defer { try? server.stop() }
    try await body(UInt16(try #require(server.endpoint?.port)), server)
  }

  private func cancel(_ port: UInt16, _ id: String) async throws -> [String: Any] {
    let reply = try await http(port, "POST", path: "/v1/mtplx/cancel/\(id)", token: Self.token)
    #expect(reply.status == 200)
    return (try? JSONSerialization.jsonObject(with: reply.body) as? [String: Any]) ?? [:]
  }

  private func chat(_ port: UInt16, id: String?, stream: Bool) async throws -> (status: Int, text: String) {
    var request = URLRequest(url: URL(string: "http://127.0.0.1:\(port)/v1/chat/completions")!)
    request.httpMethod = "POST"
    request.timeoutInterval = 30
    request.setValue("Bearer \(Self.token)", forHTTPHeaderField: "Authorization")
    request.setValue("application/json", forHTTPHeaderField: "Content-Type")
    if let id { request.setValue(id, forHTTPHeaderField: "x-mtplx-request-id") }
    request.httpBody = try JSONSerialization.data(withJSONObject: ["model": "slow-model", "stream": stream,
      "messages": [["role": "user", "content": "hi"]]])
    let (data, response) = try await sessionData(for: request)
    return ((response as? HTTPURLResponse)?.statusCode ?? 0, String(decoding: data, as: UTF8.self))
  }

  private func waitUntil(_ condition: () -> Bool) async throws {
    for _ in 0..<1000 where !condition() { try await Task.sleep(for: .milliseconds(10)) }
  }

  @Test func aRunningRequestIsCancelledByIdStreamedAndNot() async throws {
    let fake = SlowResponder()
    try await serve(fake) { port, server in
      // Not streaming: 499 request_cancelled, never a success.
      async let plain = chat(port, id: "job-1", stream: false)
      try await waitUntil { fake.started == 1 }
      let duplicate = try await chat(port, id: "job-1", stream: false)
      #expect(duplicate.status == 409, "an active id is never overwritten")
      let first = try await cancel(port, "chatcmpl-job-1")
      #expect(first["ok"] as? Bool == true)
      #expect(first["cancelled"] as? Bool == true)
      #expect(first["request_id"] as? String == "chatcmpl-job-1")
      #expect(first["active_requests"] as? Int == 1)
      let answered = try await plain
      #expect(answered.status == 499, "\(answered.text)")
      #expect(answered.text.contains("request_cancelled"))
      #expect(!answered.text.contains("done"))
      try await waitUntil { server.cancellations.activeCount == 0 }
      #expect(server.cancellations.activeCount == 0, "cleanup removes the mapping")
      let unknown = try await cancel(port, "chatcmpl-job-1")
      #expect(unknown["ok"] as? Bool == false)
      #expect(unknown["cancelled"] as? Bool == false)

      // Streaming: a terminal error frame after the stream began, no [DONE].
      async let streamed = chat(port, id: "job-2", stream: true)
      try await waitUntil { fake.started == 2 }
      try await Task.sleep(for: .milliseconds(100))
      #expect(try await cancel(port, "job-2")["cancelled"] as? Bool == true, "an unprefixed path id names the prefixed request")
      let events = try await streamed
      #expect(events.status == 200)
      #expect(events.text.contains(#""content":"do""#))
      #expect(events.text.contains("request_cancelled"))
      #expect(!events.text.contains("[DONE]"))
      #expect(fake.cancelledRuns == 2, "generation was stopped, not left running")

      // Another request with a different id is unaffected, and a finished request is not cancellable.
      fake.duration = .milliseconds(10)
      let normal = try await chat(port, id: "job-3", stream: false)
      #expect(normal.status == 200)
      #expect(try await cancel(port, "chatcmpl-job-3")["cancelled"] as? Bool == false)
    }
  }

  @Test func aRequestForwardedByLANSharingNeverUsesAnIdHint() async throws {
    let fake = SlowResponder()
    fake.duration = .milliseconds(10)
    try await serve(fake) { port, _ in
      var request = URLRequest(url: URL(string: "http://127.0.0.1:\(port)/v1/chat/completions")!)
      request.httpMethod = "POST"
      request.setValue("Bearer \(Self.token)", forHTTPHeaderField: "Authorization")
      request.setValue("never", forHTTPHeaderField: LANGateway.noLoadHeader)
      request.httpBody = try JSONSerialization.data(withJSONObject: ["model": "slow-model",
        "messages": [["role": "user", "content": "hi"]], "metadata": ["mtplx_request_id": "local-job"]])
      let (data, _) = try await sessionData(for: request)
      let id = (try JSONSerialization.jsonObject(with: data) as? [String: Any])?["id"] as? String
      #expect(id?.hasPrefix("chatcmpl-") == true)
      #expect(id != "chatcmpl-local-job", "the forwarded hint is ignored; the id is generated")
      let local = try await chat(port, id: "local-job", stream: false)
      #expect(local.status == 200)
      #expect(local.text.contains("chatcmpl-local-job"), "a local request keeps its hint")
    }
  }

  @Test func cancellationRefusalsAndTheControlReserve() async throws {
    let fake = SlowResponder()
    try await serve(fake) { port, server in
      #expect(try await http(port, "GET", path: "/v1/mtplx/cancel/chatcmpl-x", token: Self.token).status == 405)
      #expect(try await http(port, "POST", path: "/v1/mtplx/cancel/chatcmpl-x", token: nil).status == 401)
      #expect(try await http(port, "POST", path: "/v1/mtplx/cancel/a%2Fb", token: Self.token).status == 400)
      #expect(try await http(port, "POST", path: "/v1/mtplx/cancel/x?y=1", token: Self.token).status == 400)
      var bad = URLRequest(url: URL(string: "http://127.0.0.1:\(port)/v1/chat/completions")!)
      bad.httpMethod = "POST"
      bad.setValue("Bearer \(Self.token)", forHTTPHeaderField: "Authorization")
      bad.httpBody = try JSONSerialization.data(withJSONObject: ["model": "slow-model", "messages": [["role": "user", "content": "hi"]],
        "metadata": ["mtplx_request_id": 5]])
      let (_, response) = try await sessionData(for: bad)
      #expect((response as? HTTPURLResponse)?.statusCode == 400, "a malformed hint is refused, not replaced")

      // Saturate the 16 normal connections with idle sockets (each is dropped after 5 s without a
      // request). Wait until the server holds exactly those 16 (earlier connections finished, every
      // idle one accepted), so the check does not depend on timing under load.
      try await waitUntil { server.connectionCounts == (0, 0) }
      var idle: [Int32] = []
      defer { for fd in idle { close(fd) } }
      for _ in 0..<16 { idle.append(try connectIdle(port)) }
      try await waitUntil { server.connectionCounts == (16, 0) }
      #expect(server.connectionCounts == (16, 0))
      let cancelRequest = Data("POST /v1/mtplx/cancel/chatcmpl-none HTTP/1.1\r\nHost: 127.0.0.1:\(port)\r\nAuthorization: Bearer \(Self.token)\r\nContent-Length: 0\r\n\r\n".utf8)
      let admitted = try rawExchange(port: port, request: cancelRequest)
      #expect(admitted.hasPrefix("HTTP/1.1 200"), "cancellation is admitted through the reserve: \(admitted.prefix(80))")
      let other = Data("GET /v1/models HTTP/1.1\r\nHost: 127.0.0.1:\(port)\r\nAuthorization: Bearer \(Self.token)\r\n\r\n".utf8)
      let refused = try rawExchange(port: port, request: other)
      #expect(refused.hasPrefix("HTTP/1.1 503"), "the reserve admits nothing but cancellation: \(refused.prefix(80))")
    }
  }
}

private final class LockedCounter: @unchecked Sendable {
  private let lock = NSLock()
  private var count = 0
  func increment() { lock.withLock { count += 1 } }
  var value: Int { lock.withLock { count } }
}

/// A connected socket that sends nothing, holding one of the server's connection slots.
private func connectIdle(_ port: UInt16) throws -> Int32 {
  let socketFD = socket(AF_INET, SOCK_STREAM, 0)
  guard socketFD >= 0 else { throw CoreFailure(code: "test", message: "socket") }
  var address = sockaddr_in(sin_len: UInt8(MemoryLayout<sockaddr_in>.size), sin_family: sa_family_t(AF_INET),
    sin_port: port.bigEndian, sin_addr: in_addr(s_addr: in_addr_t(INADDR_LOOPBACK).bigEndian), sin_zero: (0, 0, 0, 0, 0, 0, 0, 0))
  let connected = withUnsafePointer(to: &address) {
    $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { connect(socketFD, $0, socklen_t(MemoryLayout<sockaddr_in>.size)) }
  }
  guard connected == 0 else { close(socketFD); throw CoreFailure(code: "test", message: "connect") }
  return socketFD
}
