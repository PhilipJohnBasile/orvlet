// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Darwin
import Foundation
import Testing
@testable import OrvletEngine

/// Row 2411: reply writes give up on a consumer that stalls or outlives the request deadline
/// (specs/orvlet-engine-reply-delivery-deadline-row-2411.md).
final class EndlessStreamResponder: LocalModelResponding, @unchecked Sendable {
  let cancelled = LockedBox(false)
  func modelIdentifiers() async -> [String] { ["fixture-model"] }
  func complete(model: String, messages: [LocalChatMessage], maxTokens: Int?, temperature: Double?) async throws -> LocalChatCompletion {
    LocalChatCompletion(text: "x", promptTokens: 1, outputTokens: 1)
  }
  func stream(model: String, request: LocalInferenceRequest) async throws -> LocalModelStream {
    try await stream(model: model, messages: request.messages, maxTokens: request.maxTokens, temperature: request.temperature)
  }
  func stream(model: String, messages: [LocalChatMessage], maxTokens: Int?, temperature: Double?) async throws -> LocalModelStream {
    let (events, continuation) = AsyncThrowingStream<LocalModelStreamEvent, Error>.makeStream()
    let flag = cancelled
    let chunk = String(repeating: "word ", count: 4_000)
    let worker = Task {
      while !Task.isCancelled {
        continuation.yield(.text(chunk))
        try? await Task.sleep(for: .milliseconds(1))
      }
      flag.value = true
      continuation.finish()
    }
    return LocalModelStream(events: events, cancel: { worker.cancel() }, wait: { await worker.value })
  }
}

@Suite(.serialized) struct ReplyDeliveryRow2411Tests {
  /// A connected TCP loopback pair with small buffers, so a few KB fill the path (macOS ignores MSG_DONTWAIT on unix pairs).
  static func pair() throws -> (Int32, Int32) {
    let listener = socket(AF_INET, SOCK_STREAM, 0)
    defer { close(listener) }
    var address = sockaddr_in()
    address.sin_family = sa_family_t(AF_INET)
    address.sin_addr.s_addr = inet_addr("127.0.0.1")
    var length = socklen_t(MemoryLayout<sockaddr_in>.size)
    let bound = withUnsafePointer(to: &address) { $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { bind(listener, $0, length) } }
    #expect(bound == 0 && listen(listener, 1) == 0)
    _ = withUnsafeMutablePointer(to: &address) { $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { getsockname(listener, $0, &length) } }
    let writer = socket(AF_INET, SOCK_STREAM, 0)
    var size: Int32 = 8192
    setsockopt(writer, SOL_SOCKET, SO_SNDBUF, &size, socklen_t(MemoryLayout<Int32>.size))
    let connected = withUnsafePointer(to: &address) { $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { connect(writer, $0, length) } }
    #expect(connected == 0)
    let reader = accept(listener, nil, nil)
    setsockopt(reader, SOL_SOCKET, SO_RCVBUF, &size, socklen_t(MemoryLayout<Int32>.size))
    return (writer, reader)
  }

  static func seconds(_ since: ContinuousClock.Instant) -> Double {
    let d = since.duration(to: .now).components
    return Double(d.seconds) + Double(d.attoseconds) / 1e18
  }

  @Test func aConsumerThatNeverReadsFailsTheWriteAtTheStallLimit() throws {
    let (writer, reader) = try Self.pair()
    defer { close(writer); close(reader) }
    let started = ContinuousClock.now
    let ok = ReplyDelivery.write(writer, Data(repeating: 0x61, count: 4_000_000), stall: 0.4)
    let took = Self.seconds(started)
    #expect(!ok)
    #expect(took >= 0.35 && took < 2.0, "took \(took)")
  }

  @Test func aTricklingConsumerFailsAtTheRequestDeadlineEvenWhileItMakesProgress() throws {
    let (writer, reader) = try Self.pair()
    defer { close(writer); close(reader) }
    let stop = LockedBox(false)
    let thread = Thread {
      var byte = [UInt8](repeating: 0, count: 512)
      while !stop.value {
        _ = recv(reader, &byte, byte.count, MSG_DONTWAIT)
        Thread.sleep(forTimeInterval: 0.05)
      }
    }
    thread.start()
    defer { stop.value = true }
    let started = ContinuousClock.now
    let ok = ReplyDelivery.write(writer, Data(repeating: 0x62, count: 8_000_000), stall: 5,
      deadline: started.advanced(by: .milliseconds(600)))
    let took = Self.seconds(started)
    #expect(!ok)
    #expect(took >= 0.55 && took < 2.5, "took \(took)")
  }

  @Test func aHealthyConsumerReceivesEveryByteInOrder() throws {
    let (writer, reader) = try Self.pair()
    defer { close(writer); close(reader) }
    let payload = Data((0..<1_000_000).map { UInt8(truncatingIfNeeded: $0 &* 31) })
    let received = LockedBox(Data())
    let done = DispatchSemaphore(value: 0)
    Thread {
      var buffer = [UInt8](repeating: 0, count: 65_536)
      var all = Data()
      while all.count < payload.count {
        let count = recv(reader, &buffer, buffer.count, 0)
        if count <= 0 { break }
        all.append(contentsOf: buffer.prefix(count))
      }
      received.value = all
      done.signal()
    }.start()
    #expect(ReplyDelivery.write(writer, payload, stall: 2, deadline: ContinuousClock.now.advanced(by: .seconds(20))))
    #expect(done.wait(timeout: .now() + 10) == .success)
    #expect(received.value == payload)
  }

  @Test func aClosedPeerFailsImmediately() throws {
    let (writer, reader) = try Self.pair()
    close(reader)
    defer { close(writer) }
    let started = ContinuousClock.now
    #expect(!ReplyDelivery.write(writer, Data(repeating: 1, count: 1_000_000), stall: 30))
    #expect(Self.seconds(started) < 1)
  }

  @Test func theServerCancelsTheGenerationOfAClientThatNeverReads() throws {
    let previous = ReplyDelivery.stallSeconds.value
    ReplyDelivery.stallSeconds.value = 0.6
    defer { ReplyDelivery.stallSeconds.value = previous }
    let responder = EndlessStreamResponder()
    let token = String(repeating: "7", count: 64)
    let server = LocalModelServer(responder: responder, port: 0, accessToken: token)
    try server.start()
    defer { try? server.stop() }
    let port = UInt16(try #require(server.endpoint?.port).description) ?? 0
    let socket = try RawSocket(port: port)
    var small: Int32 = 4096
    setsockopt(socket.fd, SOL_SOCKET, SO_RCVBUF, &small, socklen_t(MemoryLayout<Int32>.size))
    let body = #"{"model":"fixture-model","stream":true,"messages":[{"role":"user","content":"hi"}]}"#
    let request = Data(("POST /v1/chat/completions HTTP/1.1\r\nHost: 127.0.0.1:\(port)\r\nAuthorization: Bearer \(token)\r\n"
      + "Content-Type: application/json\r\nConnection: close\r\nContent-Length: \(body.utf8.count)\r\n\r\n\(body)").utf8)
    _ = request.withUnsafeBytes { Darwin.send(socket.fd, $0.baseAddress!, request.count, 0) }
    let started = ContinuousClock.now
    while !responder.cancelled.value, Self.seconds(started) < 15 { Thread.sleep(forTimeInterval: 0.05) }
    #expect(responder.cancelled.value, "generation not cancelled after \(Self.seconds(started)) s")
    #expect(Self.seconds(started) < 10)
  }
}
