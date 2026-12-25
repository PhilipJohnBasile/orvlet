// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
@testable import OrvletEngine

/// Answers slowly: a first delta, a pause, then the rest.
struct SlowWordsResponder: LocalModelResponding {
  func modelIdentifiers() async -> [String] { ["fixture-model"] }
  func complete(model: String, messages: [LocalChatMessage], maxTokens: Int?, temperature: Double?) async throws -> LocalChatCompletion {
    throw CoreFailure(code: "unavailable_capability", message: "unused")
  }
  func stream(model: String, messages: [LocalChatMessage], maxTokens: Int?, temperature: Double?) async throws -> LocalModelStream {
    throw CoreFailure(code: "unavailable_capability", message: "unused")
  }
  func complete(model: String, request: LocalInferenceRequest) async throws -> LocalChatCompletion {
    throw CoreFailure(code: "unavailable_capability", message: "unused")
  }
  func stream(model: String, request: LocalInferenceRequest) async throws -> LocalModelStream {
    let (events, continuation) = AsyncThrowingStream<LocalModelStreamEvent, Error>.makeStream()
    let worker = Task {
      continuation.yield(.text("slow "))
      try? await Task.sleep(for: .milliseconds(600))
      continuation.yield(.text("answer"))
      continuation.yield(.completion(LocalChatCompletion(text: "slow answer", promptTokens: 3, outputTokens: 2)))
      continuation.finish()
    }
    return LocalModelStream(events: events, cancel: { worker.cancel() }, wait: { await worker.value })
  }
}

final class RecordList: @unchecked Sendable {
  private let lock = NSLock()
  private var items: [String] = []
  func add(_ item: String) { lock.withLock { items.append(item) } }
  var all: [String] { lock.withLock { items } }
}

/// A minimal WebSocket client over a raw socket: masked frames out, frames in.
final class RawWebSocketClient {
  let fd: Int32

  init(port: UInt16, token: String, path: String = "/v1/responses") throws {
    fd = Darwin.socket(AF_INET, SOCK_STREAM, 0)
    var timeout = timeval(tv_sec: 10, tv_usec: 0)
    setsockopt(fd, SOL_SOCKET, SO_RCVTIMEO, &timeout, socklen_t(MemoryLayout<timeval>.size))
    // A server that closes first must not kill the test process with SIGPIPE on the next send.
    var noSignal: Int32 = 1
    setsockopt(fd, SOL_SOCKET, SO_NOSIGPIPE, &noSignal, socklen_t(MemoryLayout<Int32>.size))
    var address = sockaddr_in(sin_len: UInt8(MemoryLayout<sockaddr_in>.size), sin_family: sa_family_t(AF_INET),
      sin_port: port.bigEndian, sin_addr: in_addr(s_addr: in_addr_t(INADDR_LOOPBACK).bigEndian), sin_zero: (0, 0, 0, 0, 0, 0, 0, 0))
    let connected = withUnsafePointer(to: &address) {
      $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { connect(fd, $0, socklen_t(MemoryLayout<sockaddr_in>.size)) }
    }
    guard connected == 0 else { close(fd); throw CoreFailure(code: "test", message: "connect") }
    write(Data(("GET \(path) HTTP/1.1\r\nHost: 127.0.0.1:\(port)\r\nAuthorization: Bearer \(token)\r\n"
      + "Upgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n").utf8))
    var head = Data()
    while head.range(of: Data("\r\n\r\n".utf8)) == nil {
      let byte = read(1)
      guard !byte.isEmpty else { throw CoreFailure(code: "test", message: "handshake") }
      head.append(byte)
    }
    guard String(decoding: head, as: UTF8.self).contains("101") else { throw CoreFailure(code: "test", message: "upgrade refused") }
  }
  deinit { close(fd) }

  private func write(_ data: Data) { _ = data.withUnsafeBytes { Darwin.send(fd, $0.baseAddress, $0.count, 0) } }

  private func read(_ count: Int) -> Data {
    var data = Data(), chunk = [UInt8](repeating: 0, count: max(count, 1))
    while data.count < count {
      let got = recv(fd, &chunk, count - data.count, 0)
      if got <= 0 { break }
      data.append(contentsOf: chunk.prefix(got))
    }
    return data
  }

  func send(opcode: UInt8, payload: [UInt8]) {
    let mask: [UInt8] = [7, 1, 3, 9]
    var frame = [0x80 | opcode]
    if payload.count < 126 { frame.append(0x80 | UInt8(payload.count)) }
    else { frame += [0x80 | 126, UInt8(payload.count >> 8), UInt8(payload.count & 0xFF)] }
    frame += mask + payload.enumerated().map { $0.element ^ mask[$0.offset % 4] }
    write(Data(frame))
  }

  func sendText(_ text: String) { send(opcode: 0x1, payload: Array(text.utf8)) }

  /// The next server frame (unmasked), or nil when the connection ended.
  func readFrame() -> (opcode: UInt8, payload: [UInt8])? {
    let header = read(2)
    guard header.count == 2 else { return nil }
    var length = Int(header[1] & 0x7F)
    if length == 126 { length = read(2).reduce(0) { $0 << 8 | Int($1) } }
    else if length == 127 { length = read(8).reduce(0) { $0 << 8 | Int($1) } }
    let payload = read(length)
    guard payload.count == length else { return nil }
    return (header[0] & 0x0F, Array(payload))
  }
}
