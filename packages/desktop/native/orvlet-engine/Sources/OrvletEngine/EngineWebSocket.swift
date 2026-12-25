// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import CryptoKit
import Foundation

/// A server-side WebSocket (RFC 6455) over one accepted loopback connection, for the Responses API's
/// WebSocket mode (specs/orvlet-engine-runtime-parity.md, "WebSocket mode"). Text and control frames
/// only, no extensions; client frames must be masked. Reads never block a thread: the socket is
/// polled and the task sleeps between polls, so cancellation (a hang-up, the listener stopping)
/// ends a wait promptly.
/// Sendable: only the one reader task receives (the read buffer), and writes are serialized.
final class EngineWebSocket: @unchecked Sendable {
  static let guid = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"
  /// The largest message (after reassembling fragments) a client may send.
  static let maximumMessageBytes = LocalAPIRequest.maximumBodyBytes
  /// A connection with no message for this long, and no response being generated, is closed.
  static let idleSeconds: Double = 600
  /// Messages received but not yet started; one more closes the connection with 1008.
  static let maximumQueuedMessages = 4

  enum Message { case text(String), close }

  let client: Int32
  let idleSeconds: Double
  private var buffer = Data()
  private let stateLock = NSLock()
  private var queued = 0
  private var responding = false
  private var closed = false
  /// Frames are written whole: the reader answers pings while a response is being streamed.
  private let writeLock = NSLock()

  private func write(_ frame: Data) -> Bool { writeLock.withLock { HTTPReply.write(client, frame) } }

  /// Ends the connection for both directions; a response being written stops at its next write.
  func shutdown() {
    stateLock.withLock { closed = true }
    _ = Darwin.shutdown(client, SHUT_RDWR)
  }

  /// Whether the connection ended (a close, a hang-up or a protocol error seen by the reader).
  var isClosed: Bool { stateLock.withLock { closed } }

  init(client: Int32, idleSeconds: Double = EngineWebSocket.idleSeconds) {
    self.client = client; self.idleSeconds = idleSeconds
  }

  /// The reader received a message: false when the queue is full (the caller closes with 1008).
  func enqueue() -> Bool {
    stateLock.withLock {
      guard queued < Self.maximumQueuedMessages else { return false }
      queued += 1
      return true
    }
  }

  /// A queued message is taken; while its response runs, the connection is not idle.
  func startResponse() { stateLock.withLock { queued = max(0, queued - 1); responding = true } }
  func endResponse() { stateLock.withLock { responding = false } }
  private var isResponding: Bool { stateLock.withLock { responding } }

  /// The `Sec-WebSocket-Accept` value for a client's key, or nil when the upgrade request is not a
  /// valid version-13 WebSocket handshake.
  static func accept(headers: [String: String]) -> String? {
    guard headers["upgrade"]?.lowercased() == "websocket",
      headers["connection"]?.lowercased().split(separator: ",").contains(where: { $0.trimmingCharacters(in: .whitespaces) == "upgrade" }) == true,
      headers["sec-websocket-version"] == "13", let key = headers["sec-websocket-key"],
      let decoded = Data(base64Encoded: key), decoded.count == 16 else { return nil }
    return Data(Insecure.SHA1.hash(data: Data((key + guid).utf8))).base64EncodedString()
  }

  static func handshakeReply(accept: String) -> Data {
    Data(("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n"
      + "Sec-WebSocket-Accept: \(accept)\r\n\r\n").utf8)
  }

  /// One frame from the server (never masked).
  static func frame(opcode: UInt8, payload: Data) -> Data {
    var frame = Data([0x80 | opcode])
    switch payload.count {
    case ..<126: frame.append(UInt8(payload.count))
    case ..<65_536:
      frame.append(126)
      frame.append(contentsOf: [UInt8(payload.count >> 8 & 0xFF), UInt8(payload.count & 0xFF)])
    default:
      frame.append(127)
      frame.append(contentsOf: (0..<8).reversed().map { UInt8(UInt64(payload.count) >> (UInt64($0) * 8) & 0xFF) })
    }
    frame.append(payload)
    return frame
  }

  @discardableResult
  func sendText(_ text: String) -> Bool { write(Self.frame(opcode: 0x1, payload: Data(text.utf8))) }

  @discardableResult
  func sendJSON(_ object: [String: Any]) -> Bool {
    guard let data = try? JSONSerialization.data(withJSONObject: object, options: [.sortedKeys, .withoutEscapingSlashes]) else { return false }
    return write(Self.frame(opcode: 0x1, payload: data))
  }

  /// Sends a close frame with a status code (1000 normal, 1002 protocol error, 1009 too big, …).
  func close(code: UInt16, reason: String = "") {
    var payload = Data([UInt8(code >> 8), UInt8(code & 0xFF)])
    payload.append(Data(reason.utf8.prefix(120)))
    _ = write(Self.frame(opcode: 0x8, payload: payload))
  }

  /// The next text message; `.close` when the client closed, broke the protocol or stayed idle
  /// (the close frame has been sent). Pings are answered here.
  func receive() async throws -> Message {
    var message = Data(), messageOpcode: UInt8?
    while true {
      let header = try await read(2)
      let fin = header[0] & 0x80 != 0, opcode = header[0] & 0x0F
      guard header[0] & 0x70 == 0, header[1] & 0x80 != 0 else { close(code: 1002, reason: "Frames must be masked and use no extensions."); return .close }
      var length = UInt64(header[1] & 0x7F)
      if length == 126 { length = try await read(2).reduce(0) { $0 << 8 | UInt64($1) } }
      else if length == 127 { length = try await read(8).reduce(0) { $0 << 8 | UInt64($1) } }
      guard length <= UInt64(Self.maximumMessageBytes), message.count + Int(length) <= Self.maximumMessageBytes else {
        close(code: 1009, reason: "The message exceeds 8 MiB."); return .close
      }
      let mask = Array(try await read(4))
      var payload = try await read(Int(length))
      payload.withUnsafeMutableBytes { raw in
        for index in 0..<raw.count { raw[index] ^= mask[index % 4] }
      }
      switch opcode {
      case 0x8:
        close(code: 1000); return .close
      case 0x9:
        guard fin, payload.count <= 125 else { close(code: 1002); return .close }
        _ = write(Self.frame(opcode: 0xA, payload: payload))
      case 0xA: continue
      case 0x1, 0x0:
        if opcode == 0x1 { guard messageOpcode == nil else { close(code: 1002); return .close }; messageOpcode = 0x1 }
        else { guard messageOpcode != nil else { close(code: 1002); return .close } }
        message.append(payload)
        if fin {
          guard let text = String(data: message, encoding: .utf8) else { close(code: 1007, reason: "Text must be UTF-8."); return .close }
          return .text(text)
        }
      default:
        // Binary messages carry nothing this API reads.
        close(code: 1003, reason: "Only text messages are accepted."); return .close
      }
    }
  }

  /// Exactly `count` bytes, waiting without blocking a thread; throws on hang-up, cancellation or idleness.
  private func read(_ count: Int) async throws -> Data {
    var deadline = Date().addingTimeInterval(idleSeconds)
    var chunk = [UInt8](repeating: 0, count: 65_536)
    while buffer.count < count {
      try Task.checkCancellation()
      var descriptor = pollfd(fd: client, events: Int16(POLLIN), revents: 0)
      if poll(&descriptor, 1, 0) > 0 {
        let received = recv(client, &chunk, min(chunk.count, max(count - buffer.count, 1)), Int32(MSG_DONTWAIT))
        if received > 0 { buffer.append(contentsOf: chunk.prefix(received)); continue }
        if received == 0 { throw CancellationError() }
        if errno != EAGAIN && errno != EWOULDBLOCK && errno != EINTR { throw CancellationError() }
      }
      // Time spent generating a response is not idleness: the wait starts again after it.
      if isResponding { deadline = Date().addingTimeInterval(idleSeconds) }
      guard Date() < deadline else { close(code: 1001, reason: "Idle."); throw CancellationError() }
      try await Task.sleep(for: .milliseconds(10))
    }
    let bytes = buffer.prefix(count)
    buffer.removeFirst(count)
    return Data(bytes)
  }
}
