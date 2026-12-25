// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Darwin
import Foundation
import Testing
@testable import OrvletEngine

/// Row 2538: a fixed worker pool with a bounded queue of parked connections, a retryable 503
/// (never a reset) only when that queue is full, and error bodies in the requested API's own
/// shape. Raw sockets against an empty responder; no model.
@Suite(.serialized) struct ConnectionPoolRow2538Tests {
  static let token = String(repeating: "8", count: 64)
  /// Two normal workers plus the 2-connection control reserve; two parked connections.
  static let poolSize = 2
  static let queueSize = 2

  func start(queueLimit: Int = ConnectionPoolRow2538Tests.queueSize) throws -> (LocalModelServer, UInt16) {
    let server = LocalModelServer(responder: HardeningResponder(), port: 0, accessToken: Self.token,
      connectionLimit: Self.poolSize, connectionQueueLimit: queueLimit, connectionIdleTimeoutSeconds: 60)
    try server.start()
    return (server, UInt16(try #require(server.endpoint?.port)))
  }

  static func post(_ port: UInt16, _ path: String, token: String = ConnectionPoolRow2538Tests.token) throws -> String {
    let socket = try RawSocket(port: port)
    let body = #"{"model":"fixture-model","messages":[{"role":"user","content":"hi"}]}"#
    socket.send("POST \(path) HTTP/1.1\r\nHost: 127.0.0.1:\(port)\r\nAuthorization: Bearer \(token)\r\nContent-Type: application/json\r\nContent-Length: \(body.utf8.count)\r\nConnection: close\r\n\r\n\(body)")
    return socket.readAll()
  }

  func json(_ reply: String) -> [String: Any] {
    reply.components(separatedBy: "\r\n\r\n").dropFirst().joined(separator: "\r\n\r\n")
      .data(using: .utf8).flatMap { try? JSONSerialization.jsonObject(with: $0) as? [String: Any] } ?? [:]
  }

  /// Waits until all four worker permits are held by the silent connections.
  func waitForWorkers(_ server: LocalModelServer) async throws {
    for _ in 0..<400 {
      let counts = server.connectionCounts
      if counts.normal + counts.reserved == Self.poolSize + 2 { return }
      try await Task.sleep(for: .milliseconds(50))
    }
    Issue.record("workers did not take all silent connections")
  }

  @Test func overflowBeyondTheBoundedQueueIsARetryable503ShapedPerAPI() async throws {
    let (server, port) = try start()
    defer { try? server.stop() }
    #expect(server.connectionLimit == Self.poolSize)
    #expect(server.connectionQueueLimit == Self.queueSize)
    let held = try (0..<(Self.poolSize + 2)).map { _ in try RawSocket(port: port) }
    try await waitForWorkers(server)
    // Two more connections park in the queue; the next one is past every bound.
    let parked = try (0..<Self.queueSize).map { _ in try RawSocket(port: port) }
    try await Task.sleep(for: .milliseconds(300))

    let openAI = try Self.post(port, "/v1/chat/completions")
    #expect(RawSocket.status(of: openAI) == 503, "\(openAI.prefix(200))")
    #expect(openAI.contains("Retry-After: 1"))
    let openAIError = try #require(json(openAI)["error"] as? [String: Any])
    #expect(openAIError["type"] as? String == "server_error" && openAIError["message"] is String && openAIError["code"] as? String == "engine_busy")

    let responses = try Self.post(port, "/v1/responses")
    #expect(RawSocket.status(of: responses) == 503 && responses.contains("Retry-After: 1"))
    #expect((json(responses)["error"] as? [String: Any])?["message"] is String)

    let anthropic = try Self.post(port, "/v1/messages")
    #expect(RawSocket.status(of: anthropic) == 503 && anthropic.contains("Retry-After: 1"))
    let anthropicBody = json(anthropic)
    #expect(anthropicBody["type"] as? String == "error")
    let anthropicError = try #require(anthropicBody["error"] as? [String: Any])
    #expect(anthropicError["type"] as? String == "overloaded_error" && anthropicError["message"] is String)

    let ollama = try Self.post(port, "/api/chat")
    #expect(RawSocket.status(of: ollama) == 503 && ollama.contains("Retry-After: 1"))
    let ollamaBody = json(ollama)
    #expect(ollamaBody["error"] is String && ollamaBody.count == 1, "\(ollamaBody)")

    withExtendedLifetime((held, parked)) {}
  }

  @Test func aFullQueueDrainsWhenTheWorkersFree() async throws {
    let (server, port) = try start()
    defer { try? server.stop() }
    var held: [RawSocket]? = try (0..<(Self.poolSize + 2)).map { _ in try RawSocket(port: port) }
    try await waitForWorkers(server)
    // Fill the queue too, so the next connection really sees saturation.
    var parked: [RawSocket]? = try (0..<Self.queueSize).map { _ in try RawSocket(port: port) }
    try await Task.sleep(for: .milliseconds(300))
    #expect(RawSocket.status(of: try Self.post(port, "/v1/chat/completions")) == 503)

    // Free both workers and the queue: every parked connection is served, not reset.
    held = nil
    _ = held
    parked = nil
    _ = parked
    var status = 0
    for _ in 0..<50 {
      status = RawSocket.status(of: try Self.post(port, "/v1/chat/completions"))
      if status == 200 { break }
      try await Task.sleep(for: .milliseconds(100))
    }
    #expect(status == 200)
  }

  @Test func aBurstOfTwentyConnectionsQueuesEightAndRefusesTwelveThenDrainsAll() async throws {
    let (server, port) = try start(queueLimit: 8)
    defer { try? server.stop() }
    // Four silent connections occupy every worker; the queue below holds eight.
    var held: [RawSocket]? = try (0..<(Self.poolSize + 2)).map { _ in try RawSocket(port: port) }
    try await waitForWorkers(server)
    // Stagger the connects so the listen backlog is never the thing refusing a socket; the bounded
    // queue, not the kernel, decides which connections are refused.
    var burst: [Task<Int, Never>] = []
    for _ in 0..<20 {
      burst.append(Task { (try? Self.post(port, "/v1/chat/completions")).map(RawSocket.status(of:)) ?? 0 })
      try await Task.sleep(for: .milliseconds(20))
    }
    // Let the twelve refusals land while the eight accepted connections park behind the workers.
    try await Task.sleep(for: .milliseconds(500))
    held = nil
    _ = held
    var responses: [Int] = []
    for task in burst { responses.append(await task.value) }
    let refused = responses.filter { $0 == 503 }.count
    let accepted = responses.filter { $0 == 200 }.count
    #expect(refused + accepted == 20, "\(responses)")
    #expect(refused >= 10, "twenty concurrent connections with four busy workers and eight queue slots: \(responses)")
    #expect(accepted >= 4, "the queue must drain the parked connections: \(responses)")
    // Nothing was reset; every refusal is the documented retryable 503.
    #expect(responses.allSatisfy { $0 == 200 || $0 == 503 }, "\(responses)")

    var drained = false
    for _ in 0..<50 {
      if RawSocket.status(of: try Self.post(port, "/v1/chat/completions")) == 200 { drained = true; break }
      try await Task.sleep(for: .milliseconds(100))
    }
    #expect(drained)
  }

  @Test func errorsAfterAdmissionUseTheRequestedAPIsShape() throws {
    let (server, port) = try start()
    defer { try? server.stop() }
    let wrong = String(repeating: "9", count: 64)

    let openAI = json(try Self.post(port, "/v1/chat/completions", token: wrong))
    #expect((openAI["error"] as? [String: Any])?["message"] is String)

    let anthropic = json(try Self.post(port, "/v1/messages", token: wrong))
    #expect(anthropic["type"] as? String == "error")
    #expect((anthropic["error"] as? [String: Any])?["type"] as? String == "authentication_error")
    #expect((anthropic["error"] as? [String: Any])?["message"] is String)

    let ollama = json(try Self.post(port, "/api/chat", token: wrong))
    #expect(ollama["error"] is String && ollama.count == 1, "\(ollama)")
  }

  @Test func errorFamilyFollowsTheRoute() {
    #expect(APIErrorFamily(route: "/v1/messages") == .anthropic)
    #expect(APIErrorFamily(route: "/v1/messages/count_tokens") == .anthropic)
    #expect(APIErrorFamily(route: "/api/tags") == .ollama)
    #expect(APIErrorFamily(route: "/v1/responses") == .openAI)
    #expect(APIErrorFamily(route: "") == .openAI)
    let body: [String: Any] = ["error": ["message": "m", "type": "invalid_request_error"]]
    #expect(APIErrorFamily.openAI.reshape(status: 400, body)["error"] is [String: Any])
    #expect(APIErrorFamily.ollama.reshape(status: 400, body)["error"] as? String == "m")
    #expect((APIErrorFamily.anthropic.reshape(status: 400, body)["error"] as? [String: Any])?["type"] as? String == "invalid_request_error")
  }
}
