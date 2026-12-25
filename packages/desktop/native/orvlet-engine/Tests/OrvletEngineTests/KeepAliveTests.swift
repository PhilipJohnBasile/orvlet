// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import Testing
@testable import OrvletEngine

/// HTTP/1.1 keep-alive on the loopback listener (specs/orvlet-engine.md, "Connections").
private struct ListingResponder: LocalModelResponding {
  func modelIdentifiers() async -> [String] { ["fixture-model"] }
  func complete(model: String, messages: [LocalChatMessage], maxTokens: Int?, temperature: Double?) async throws -> LocalChatCompletion {
    LocalChatCompletion(text: "ok", promptTokens: 1, outputTokens: 1)
  }
  func stream(model: String, messages: [LocalChatMessage], maxTokens: Int?, temperature: Double?) async throws -> LocalModelStream {
    let (events, continuation) = AsyncThrowingStream<LocalModelStreamEvent, Error>.makeStream()
    continuation.yield(.text("ok"))
    continuation.yield(.completion(LocalChatCompletion(text: "ok", promptTokens: 1, outputTokens: 1)))
    continuation.finish()
    return LocalModelStream(events: events)
  }
}

private final class Receipts: @unchecked Sendable {
  private let lock = NSLock()
  private var routes: [String] = []
  func add(_ route: String) { lock.withLock { routes.append(route) } }
  var all: [String] { lock.withLock { routes } }
}

/// One connection that sends requests and reads complete replies (Content-Length or chunked).
private final class RawConnection {
  let fd: Int32
  private var buffer = Data()

  init(port: UInt16) throws {
    fd = socket(AF_INET, SOCK_STREAM, 0)
    var timeout = timeval(tv_sec: 10, tv_usec: 0)
    setsockopt(fd, SOL_SOCKET, SO_RCVTIMEO, &timeout, socklen_t(MemoryLayout<timeval>.size))
    var address = sockaddr_in(sin_len: UInt8(MemoryLayout<sockaddr_in>.size), sin_family: sa_family_t(AF_INET),
      sin_port: port.bigEndian, sin_addr: in_addr(s_addr: in_addr_t(INADDR_LOOPBACK).bigEndian), sin_zero: (0, 0, 0, 0, 0, 0, 0, 0))
    let connected = withUnsafePointer(to: &address) {
      $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { connect(fd, $0, socklen_t(MemoryLayout<sockaddr_in>.size)) }
    }
    guard connected == 0 else { close(fd); throw CoreFailure(code: "test", message: "connect") }
  }
  deinit { close(fd) }

  func send(_ text: String) { _ = Data(text.utf8).withUnsafeBytes { Darwin.send(fd, $0.baseAddress, $0.count, 0) } }

  private func fill() -> Bool {
    var chunk = [UInt8](repeating: 0, count: 65_536)
    let count = recv(fd, &chunk, chunk.count, 0)
    guard count > 0 else { return false }
    buffer.append(contentsOf: chunk.prefix(count))
    return true
  }

  /// The next complete reply (its head and body); nil when the server closed first.
  func reply() -> (head: String, body: String)? {
    let separator = Data("\r\n\r\n".utf8), lineEnd = Data("\r\n".utf8)
    while buffer.range(of: separator) == nil { guard fill() else { return nil } }
    let end = buffer.range(of: separator)!
    let head = String(decoding: buffer[buffer.startIndex..<end.lowerBound], as: UTF8.self)
    buffer = Data(buffer[end.upperBound...])
    if let line = head.split(separator: "\r\n").first(where: { $0.lowercased().hasPrefix("content-length:") }),
      let length = Int(line.split(separator: ":")[1].trimmingCharacters(in: .whitespaces)) {
      while buffer.count < length { guard fill() else { return nil } }
      let body = String(decoding: buffer.prefix(length), as: UTF8.self)
      buffer = Data(buffer.dropFirst(length))
      return (head, body)
    }
    var body = Data()
    while true {
      while buffer.range(of: lineEnd) == nil { guard fill() else { return nil } }
      let range = buffer.range(of: lineEnd)!
      let size = Int(String(decoding: buffer[buffer.startIndex..<range.lowerBound], as: UTF8.self), radix: 16) ?? 0
      buffer = Data(buffer[range.upperBound...])
      while buffer.count < size + 2 { guard fill() else { return nil } }
      body.append(buffer.prefix(size))
      buffer = Data(buffer.dropFirst(size + 2))
      if size == 0 { return (head, String(decoding: body, as: UTF8.self)) }
    }
  }

  /// The next reply's head only (a HEAD reply has no body).
  func headOnly() -> String? {
    let separator = Data("\r\n\r\n".utf8)
    while buffer.range(of: separator) == nil { guard fill() else { return nil } }
    let end = buffer.range(of: separator)!
    let head = String(decoding: buffer[buffer.startIndex..<end.lowerBound], as: UTF8.self)
    buffer = Data(buffer[end.upperBound...])
    return head
  }

  /// True when the server closed the connection.
  func closed() -> Bool { buffer.isEmpty && !fill() }
}

@Suite(.serialized) struct KeepAliveTests {
  static let token = String(repeating: "2", count: 64)

  @Test func oneConnectionCarriesSeveralRequestsUntilItIsToldToClose() async throws {
    let receipts = Receipts()
    let server = LocalModelServer(responder: ListingResponder(), port: 0, accessToken: Self.token,
      onRequest: { receipts.add($0.route) })
    try server.start()
    defer { try? server.stop() }
    let port = UInt16(try #require(server.endpoint?.port))
    let auth = "Host: 127.0.0.1:\(port)\r\nAuthorization: Bearer \(Self.token)\r\n"
    let connection = try RawConnection(port: port)
    connection.send("GET /v1/models HTTP/1.1\r\n\(auth)\r\n")
    let first = try #require(connection.reply())
    #expect(first.head.hasPrefix("HTTP/1.1 200"))
    #expect(first.head.contains("Connection: keep-alive"))
    let chat = #"{"model":"fixture-model","messages":[{"role":"user","content":"hi"}]}"#
    connection.send("POST /v1/chat/completions HTTP/1.1\r\n\(auth)Content-Type: application/json\r\nContent-Length: \(chat.utf8.count)\r\n\r\n\(chat)")
    let answered = try #require(connection.reply(), "a second request on the same connection")
    #expect(answered.head.contains("Connection: keep-alive"))
    #expect(answered.body.contains("chat.completion"))
    connection.send("GET /api/version HTTP/1.1\r\n\(auth)Connection: close\r\n\r\n")
    let last = try #require(connection.reply())
    #expect(last.head.contains("Connection: close"))
    #expect(connection.closed(), "Connection: close ends it")
    try await Task.sleep(for: .milliseconds(100))
    #expect(Array(receipts.all.prefix(3)) == ["/v1/models", "/v1/chat/completions", "/api/version"], "each request is recorded on its own")

    // A streamed reply closes its connection (it could be cancelled after its head was sent).
    let streaming = try RawConnection(port: port)
    let streamChat = #"{"model":"fixture-model","stream":true,"messages":[{"role":"user","content":"hi"}]}"#
    streaming.send("POST /v1/chat/completions HTTP/1.1\r\n\(auth)Content-Type: application/json\r\nContent-Length: \(streamChat.utf8.count)\r\n\r\n\(streamChat)")
    let streamed = try #require(streaming.reply())
    #expect(streamed.head.contains("Connection: close"))
    #expect(streamed.body.contains("[DONE]"))
    #expect(streaming.closed())

    // A refusal before the body is read closes the connection.
    let refused = try RawConnection(port: port)
    refused.send("GET /v1/models HTTP/1.1\r\nHost: 127.0.0.1:\(port)\r\n\r\n")
    #expect(refused.reply()?.head.hasPrefix("HTTP/1.1 401") == true)
    #expect(refused.closed())
    // HTTP/1.0 closes unless it asks for keep-alive.
    let old = try RawConnection(port: port)
    old.send("GET /v1/models HTTP/1.0\r\n\(auth)\r\n")
    #expect(old.reply()?.head.contains("Connection: close") == true)
    #expect(old.closed())
    // An idle kept-alive connection is closed by the server, and nothing is recorded for it.
    let idle = try RawConnection(port: port)
    idle.send("GET /v1/models HTTP/1.1\r\n\(auth)\r\n")
    #expect(idle.reply() != nil)
    // The request's own receipt may land just after its reply; count once it has.
    try await Task.sleep(for: .milliseconds(200))
    let before = receipts.all.count
    #expect(idle.closed(), "closed after the idle timeout")
    #expect(receipts.all.count == before)
  }

  private func server() throws -> (LocalModelServer, UInt16, String) {
    let server = LocalModelServer(responder: ListingResponder(), port: 0, accessToken: Self.token)
    try server.start()
    let port = UInt16(try #require(server.endpoint?.port))
    return (server, port, "Host: 127.0.0.1:\(port)\r\nAuthorization: Bearer \(Self.token)\r\n")
  }

  @Test func headRepliesCarryNoBodySoTheConnectionStaysInStep() throws {
    let (server, port, auth) = try server()
    defer { try? server.stop() }
    let connection = try RawConnection(port: port)
    connection.send("HEAD /api/tags HTTP/1.1\r\n\(auth)\r\n")
    // The HEAD reply's Content-Length names a body that is not sent; read the head alone.
    let head = try #require(connection.headOnly())
    #expect(head.hasPrefix("HTTP/1.1 200"))
    connection.send("GET /api/version HTTP/1.1\r\n\(auth)\r\n")
    let next = try #require(connection.reply(), "the GET that follows is read in step")
    #expect(next.head.hasPrefix("HTTP/1.1 200"))
    #expect(next.body.contains("version"))
    connection.send("HEAD /nothing-here HTTP/1.1\r\n\(auth)\r\n")
    #expect(connection.headOnly()?.hasPrefix("HTTP/1.1 404") == true, "a 404 to HEAD has no body either")
    connection.send("HEAD /v1/chat/completions HTTP/1.1\r\n\(auth)\r\n")
    #expect(connection.headOnly()?.hasPrefix("HTTP/1.1 405") == true, "a 405 to HEAD has no body either")
    connection.send("GET /api/version HTTP/1.1\r\n\(auth)Connection: close\r\n\r\n")
    #expect(connection.reply()?.body.contains("version") == true)
  }

  @Test func theLastAllowedRequestSaysClose() throws {
    let (server, port, auth) = try server()
    defer { try? server.stop() }
    let connection = try RawConnection(port: port)
    for index in 1...HTTPConnection.maximumRequests {
      connection.send("GET /api/version HTTP/1.1\r\n\(auth)\r\n")
      let reply = try #require(connection.reply(), "request \(index)")
      #expect(reply.head.contains(index == HTTPConnection.maximumRequests ? "Connection: close" : "Connection: keep-alive"), "request \(index)")
    }
    #expect(connection.closed())
  }

  @Test func idleConnectionsHoldNoPermitAndAreCapped() async throws {
    let (server, port, auth) = try server()
    defer { try? server.stop() }
    var connections: [RawConnection] = []
    for _ in 0..<(LocalModelServer.maximumIdleConnections + 4) {
      let connection = try RawConnection(port: port)
      connection.send("GET /api/version HTTP/1.1\r\n\(auth)\r\n")
      #expect(connection.reply() != nil)
      connections.append(connection)
    }
    for _ in 0..<200 where server.connectionCounts.normal > 0 { try await Task.sleep(for: .milliseconds(5)) }
    #expect(server.connectionCounts == (0, 0), "idle connections are not counted against the 16 permits")
    // More than 16 idle connections can still each send a request.
    for connection in connections.suffix(20) {
      connection.send("GET /api/version HTTP/1.1\r\n\(auth)\r\n")
      #expect(connection.reply()?.head.hasPrefix("HTTP/1.1 200") == true)
    }
    // Beyond the idle limit the oldest were closed.
    #expect(connections.prefix(4).allSatisfy { $0.closed() }, "the oldest idle connections beyond the limit are closed")
  }

  @Test func slowHeadersDoNotHoldThreads() async throws {
    let (server, port, auth) = try server()
    defer { try? server.stop() }
    // More slow clients than the machine has cooperative threads trickle their headers.
    var slow: [RawConnection] = []
    for _ in 0..<14 {
      let connection = try RawConnection(port: port)
      connection.send("GET /api/version HTTP/1.1\r\n")
      slow.append(connection)
    }
    try await Task.sleep(for: .milliseconds(200))
    // A normal request on its own connection is still served promptly.
    let started = ContinuousClock.now
    let reply = try await http(port, "GET", path: "/api/version", token: Self.token)
    #expect(reply.status == 200)
    #expect(started.duration(to: .now) < .seconds(2))
    for connection in slow { connection.send("\(auth)\r\n") }
    for connection in slow { #expect(connection.reply()?.head.hasPrefix("HTTP/1.1 200") == true, "the slow header completes") }
  }
}
