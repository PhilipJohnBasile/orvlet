// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import Testing
@testable import OrvletEngine

/// The Responses API's WebSocket mode (specs/orvlet-engine-runtime-parity.md, "WebSocket mode"), with
/// Foundation's own WebSocket client against a fake responder.
private final class WordsResponder: LocalModelResponding, @unchecked Sendable {
  let lock = NSLock()
  private(set) var requests: [LocalInferenceRequest] = []
  func modelIdentifiers() async -> [String] { ["fixture-model"] }
  func complete(model: String, messages: [LocalChatMessage], maxTokens: Int?, temperature: Double?) async throws -> LocalChatCompletion {
    throw CoreFailure(code: "unavailable_capability", message: "unused")
  }
  func stream(model: String, messages: [LocalChatMessage], maxTokens: Int?, temperature: Double?) async throws -> LocalModelStream {
    throw CoreFailure(code: "unavailable_capability", message: "unused")
  }
  var last: LocalInferenceRequest? { lock.withLock { requests.last } }
  func complete(model: String, request: LocalInferenceRequest) async throws -> LocalChatCompletion {
    throw CoreFailure(code: "unavailable_capability", message: "unused")
  }
  func stream(model: String, request: LocalInferenceRequest) async throws -> LocalModelStream {
    let turn = lock.withLock { requests.append(request); return requests.count }
    let text = "Answer \(turn)"
    let (events, continuation) = AsyncThrowingStream<LocalModelStreamEvent, Error>.makeStream()
    continuation.yield(.text("Answer "))
    continuation.yield(.text("\(turn)"))
    continuation.yield(.completion(LocalChatCompletion(text: text, promptTokens: 5, outputTokens: 2)))
    continuation.finish()
    return LocalModelStream(events: events)
  }
}

@Suite(.serialized) struct ResponsesWebSocketTests {
  static let token = String(repeating: "3", count: 64)

  private func socket(_ port: UInt16, token: String? = ResponsesWebSocketTests.token) -> URLSessionWebSocketTask {
    var request = URLRequest(url: URL(string: "ws://127.0.0.1:\(port)/v1/responses")!)
    if let token { request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization") }
    let task = streamingTestSession.webSocketTask(with: request)
    task.resume()
    return task
  }

  private func receiveJSON(_ task: URLSessionWebSocketTask) async throws -> [String: Any] {
    guard case .string(let text) = try await task.receive(),
      let object = try JSONSerialization.jsonObject(with: Data(text.utf8)) as? [String: Any] else {
      throw CoreFailure(code: "test", message: "not a JSON text message")
    }
    return object
  }

  /// The events of one response, up to its terminal event.
  private func events(_ task: URLSessionWebSocketTask) async throws -> [[String: Any]] {
    var events: [[String: Any]] = []
    while true {
      let event = try await receiveJSON(task)
      events.append(event)
      if ["response.completed", "response.incomplete", "response.failed", "error"].contains(event["type"] as? String ?? "") { return events }
    }
  }

  @Test func responsesStreamOverAWebSocketAndContinueOnIt() async throws {
    let fake = WordsResponder()
    let server = LocalModelServer(responder: fake, port: 0, accessToken: Self.token)
    try server.start()
    defer { try? server.stop() }
    let port = UInt16(try #require(server.endpoint?.port))
    let task = socket(port)
    defer { task.cancel(with: .normalClosure, reason: nil) }

    try await task.send(.string(#"{"type":"response.create","model":"fixture-model","input":"hi","instructions":"be brief"}"#))
    let first = try await events(task)
    #expect(first.map { $0["type"] as? String } == ["response.created", "response.in_progress", "response.output_item.added",
      "response.content_part.added", "response.output_text.delta", "response.output_text.delta", "response.output_text.done",
      "response.content_part.done", "response.output_item.done", "response.completed"])
    #expect(first.map { $0["sequence_number"] as? Int } == Array(0..<10))
    let response = try #require(first.last?["response"] as? [String: Any])
    #expect(response["output_text"] as? String == "Answer 1")
    let id = try #require(response["id"] as? String)

    // A second response on the same connection continues the first.
    try await task.send(.string(#"{"type":"response.create","previous_response_id":"\#(id)","input":"and then?"}"#))
    let second = try await events(task)
    #expect((second.last?["response"] as? [String: Any])?["output_text"] as? String == "Answer 2")
    #expect(fake.last?.messages.map(\.content) == ["hi", "Answer 1", "and then?"])

    // Errors are events; the connection stays open.
    try await task.send(.string(#"{"type":"session.update"}"#))
    let wrongType = try await receiveJSON(task)
    #expect(wrongType["type"] as? String == "error")
    #expect(wrongType["status"] as? Int == 400)
    try await task.send(.string(#"{"type":"response.create","model":"nope","input":"hi"}"#))
    #expect(try await receiveJSON(task)["status"] as? Int == 404)
    try await task.send(.string(#"{"type":"response.create","previous_response_id":"resp_000000000000000000000000","input":"hi"}"#))
    #expect(((try await receiveJSON(task))["error"] as? [String: Any])?["code"] as? String == "response_not_found")
    try await task.send(.string(#"{"type":"response.create","input":"still there?"}"#))
    #expect((try await events(task).last?["response"] as? [String: Any])?["output_text"] as? String == "Answer 3")

  }

  /// Control frames with a raw client: a ping is answered with a pong carrying its payload, and a close
  /// with a close.
  @Test func pingsAreAnsweredAndCloseIsReturned() async throws {
    let server = LocalModelServer(responder: WordsResponder(), port: 0, accessToken: Self.token)
    try server.start()
    defer { try? server.stop() }
    let port = UInt16(try #require(server.endpoint?.port))
    let fd = Darwin.socket(AF_INET, SOCK_STREAM, 0)
    defer { close(fd) }
    var timeout = timeval(tv_sec: 10, tv_usec: 0)
    setsockopt(fd, SOL_SOCKET, SO_RCVTIMEO, &timeout, socklen_t(MemoryLayout<timeval>.size))
    var address = sockaddr_in(sin_len: UInt8(MemoryLayout<sockaddr_in>.size), sin_family: sa_family_t(AF_INET),
      sin_port: port.bigEndian, sin_addr: in_addr(s_addr: in_addr_t(INADDR_LOOPBACK).bigEndian), sin_zero: (0, 0, 0, 0, 0, 0, 0, 0))
    let connected = withUnsafePointer(to: &address) {
      $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { connect(fd, $0, socklen_t(MemoryLayout<sockaddr_in>.size)) }
    }
    try #require(connected == 0)
    func send(_ data: Data) { _ = data.withUnsafeBytes { Darwin.send(fd, $0.baseAddress, $0.count, 0) } }
    func read(_ count: Int) -> Data {
      var data = Data(), chunk = [UInt8](repeating: 0, count: count)
      while data.count < count {
        let got = recv(fd, &chunk, count - data.count, 0)
        if got <= 0 { break }
        data.append(contentsOf: chunk.prefix(got))
      }
      return data
    }
    send(Data(("GET /v1/responses HTTP/1.1\r\nHost: 127.0.0.1:\(port)\r\nAuthorization: Bearer \(Self.token)\r\n"
      + "Upgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n").utf8))
    var head = Data()
    while head.range(of: Data("\r\n\r\n".utf8)) == nil {
      let byte = read(1)
      guard !byte.isEmpty else { break }
      head.append(byte)
    }
    #expect(String(decoding: head, as: UTF8.self).contains("101 Switching Protocols"))
    #expect(String(decoding: head, as: UTF8.self).contains("s3pPLMBiTxaQ9kYGzzhZRbK+xOo="))
    func masked(_ opcode: UInt8, _ payload: [UInt8]) -> Data {
      let mask: [UInt8] = [1, 2, 3, 4]
      return Data([0x80 | opcode, 0x80 | UInt8(payload.count)] + mask + payload.enumerated().map { $0.element ^ mask[$0.offset % 4] })
    }
    send(masked(0x9, Array("hello".utf8)))
    let pong = read(7)
    #expect(pong == Data([0x8A, 5] + Array("hello".utf8)), "a pong echoes the ping's payload")
    send(masked(0x8, [0x03, 0xE8]))
    let closing = read(4)
    #expect(closing == Data([0x88, 2, 0x03, 0xE8]), "a close is answered with a normal close")
  }

  /// A ping sent while a response is being generated is answered before the response ends, and each
  /// response is its own monitor record.
  @Test func pingsAreAnsweredDuringGenerationAndEachResponseIsRecorded() async throws {
    let records = RecordList()
    let server = LocalModelServer(responder: SlowWordsResponder(), port: 0, accessToken: Self.token,
      onRequest: { records.add("\($0.method) \($0.route) \($0.status ?? 0)") })
    try server.start()
    defer { try? server.stop() }
    let port = UInt16(try #require(server.endpoint?.port))
    let client = try RawWebSocketClient(port: port, token: Self.token)
    client.sendText(#"{"type":"response.create","model":"fixture-model","input":"hi"}"#)
    try await Task.sleep(for: .milliseconds(100))
    client.send(opcode: 0x9, payload: Array("mid".utf8))
    var sawPongBeforeCompletion = false, completed = false
    while !completed {
      guard let frame = client.readFrame() else { break }
      if frame.opcode == 0xA { sawPongBeforeCompletion = frame.payload == Array("mid".utf8) }
      if frame.opcode == 0x1, String(decoding: frame.payload, as: UTF8.self).contains("response.completed") { completed = true }
    }
    #expect(completed)
    #expect(sawPongBeforeCompletion, "the ping is answered while the response is generated")
    client.sendText(#"{"type":"response.create","model":"fixture-model","input":"again"}"#)
    while let frame = client.readFrame() {
      if frame.opcode == 0x1, String(decoding: frame.payload, as: UTF8.self).contains("response.completed") { break }
    }
    client.send(opcode: 0x8, payload: [0x03, 0xE8])
    for _ in 0..<200 where records.all.filter({ $0.hasPrefix("WEBSOCKET") }).count < 2 { try await Task.sleep(for: .milliseconds(10)) }
    #expect(records.all.filter { $0 == "WEBSOCKET /v1/responses 200" }.count == 2, "\(records.all)")
  }

  /// Messages queued behind a running response are bounded: one too many closes with 1008.
  @Test func tooManyQueuedMessagesCloseTheConnection() async throws {
    let server = LocalModelServer(responder: SlowWordsResponder(), port: 0, accessToken: Self.token)
    try server.start()
    defer { try? server.stop() }
    let port = UInt16(try #require(server.endpoint?.port))
    let client = try RawWebSocketClient(port: port, token: Self.token)
    for _ in 0..<(EngineWebSocket.maximumQueuedMessages + 3) {
      client.sendText(#"{"type":"response.create","model":"fixture-model","input":"hi"}"#)
    }
    var closeCode: Int?
    while let frame = client.readFrame() {
      if frame.opcode == 0x8 { closeCode = frame.payload.count >= 2 ? Int(frame.payload[0]) << 8 | Int(frame.payload[1]) : 0; break }
    }
    #expect(closeCode == 1008)
  }

  /// Messages still queued when the client closes are never run.
  @Test func queuedMessagesDoNotRunAfterAClose() async throws {
    let records = RecordList()
    let server = LocalModelServer(responder: SlowWordsResponder(), port: 0, accessToken: Self.token,
      onRequest: { records.add("\($0.method) \($0.route) \($0.status ?? 0)") })
    try server.start()
    defer { try? server.stop() }
    let port = UInt16(try #require(server.endpoint?.port))
    let client = try RawWebSocketClient(port: port, token: Self.token)
    for _ in 0..<3 { client.sendText(#"{"type":"response.create","model":"fixture-model","input":"hi"}"#) }
    try await Task.sleep(for: .milliseconds(100))
    client.send(opcode: 0x8, payload: [0x03, 0xE8])
    while client.readFrame() != nil {}
    try await Task.sleep(for: .milliseconds(1500))
    #expect(records.all.filter { $0.hasPrefix("WEBSOCKET") }.count <= 1, "\(records.all)")
  }

  /// Time spent generating does not count as idleness; idleness after it still closes (1001).
  @Test func aLongResponseIsNotIdleness() async throws {
    let server = LocalModelServer(responder: SlowWordsResponder(), port: 0, accessToken: Self.token)
    server.webSocketIdleSeconds = 0.3
    try server.start()
    defer { try? server.stop() }
    let port = UInt16(try #require(server.endpoint?.port))
    let client = try RawWebSocketClient(port: port, token: Self.token)
    client.sendText(#"{"type":"response.create","model":"fixture-model","input":"hi"}"#)
    var completed = false, closeCode: Int?
    while let frame = client.readFrame() {
      if frame.opcode == 0x1, String(decoding: frame.payload, as: UTF8.self).contains("response.completed") { completed = true }
      if frame.opcode == 0x8 { closeCode = frame.payload.count >= 2 ? Int(frame.payload[0]) << 8 | Int(frame.payload[1]) : 0; break }
    }
    #expect(completed, "the 600 ms response outlived a 300 ms idle limit")
    #expect(closeCode == 1001, "idle after the response closes the connection")
  }

  @Test func anUpgradeFromABrowserOriginIsRefused() throws {
    let server = LocalModelServer(responder: WordsResponder(), port: 0, accessToken: Self.token)
    try server.start()
    defer { try? server.stop() }
    let port = UInt16(try #require(server.endpoint?.port))
    let reply = try rawExchange(port: port, request: Data(("GET /v1/responses HTTP/1.1\r\nHost: 127.0.0.1:\(port)\r\n"
      + "Authorization: Bearer \(Self.token)\r\nOrigin: https://example.com\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n"
      + "Sec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n").utf8))
    #expect(reply.hasPrefix("HTTP/1.1 403"), "\(reply.prefix(60))")
  }

  @Test func upgradesAreAuthenticatedAndValidated() async throws {
    let server = LocalModelServer(responder: WordsResponder(), port: 0, accessToken: Self.token)
    try server.start()
    defer { try? server.stop() }
    let port = UInt16(try #require(server.endpoint?.port))
    let unauthorized = socket(port, token: nil)
    await #expect(throws: (any Error).self) { _ = try await unauthorized.receive() }
    // A plain GET without an upgrade is not allowed, and a malformed upgrade is 400.
    #expect(try await http(port, "GET", path: "/v1/responses", token: Self.token).status == 405)
    let malformed = try rawExchange(port: port, request: Data(("GET /v1/responses HTTP/1.1\r\nHost: 127.0.0.1:\(port)\r\n"
      + "Authorization: Bearer \(Self.token)\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Version: 13\r\n"
      + "Sec-WebSocket-Key: short\r\n\r\n").utf8))
    #expect(malformed.hasPrefix("HTTP/1.1 400"))
    #expect(EngineWebSocket.accept(headers: ["upgrade": "websocket", "connection": "keep-alive, Upgrade",
      "sec-websocket-version": "13", "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ=="]) == "s3pPLMBiTxaQ9kYGzzhZRbK+xOo=",
      "RFC 6455's example handshake")
    #expect(EngineWebSocket.frame(opcode: 1, payload: Data(repeating: 0, count: 300)).prefix(4) == Data([0x81, 126, 0x01, 0x2C]))
  }
}

