// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import Testing
@testable import OrvletEngine

/// The server-hardening rows against the real Flint checkpoint through the production server and host
/// (rows 2232, 2247, 2262, 2264, 2266; specs/orvlet-engine-server-hardening.md). Opt-in, never downloads.
@Suite(.serialized) struct FlintServerRealHardeningTests {
  init() { MetalLibraryAnchor.register }

  static func head(_ port: UInt16, extra: String) -> String {
    "POST /v1/chat/completions HTTP/1.1\r\nHost: 127.0.0.1:\(port)\r\nAuthorization: Bearer \(FlintRealFixture.token)\r\nContent-Type: application/json\r\nConnection: close\r\n\(extra)\r\n"
  }
  static func body(_ id: String, stream: Bool = false, maxTokens: Int = 8) -> String {
    #"{"model":"\#(id)","stream":\#(stream),"temperature":0,"max_tokens":\#(maxTokens),"messages":[{"role":"user","content":"Write a long story about a lighthouse."}]}"#
  }
  static func request(_ port: UInt16, _ id: String, stream: Bool = false, maxTokens: Int = 8) -> String {
    let b = body(id, stream: stream, maxTokens: maxTokens)
    return head(port, extra: "Content-Length: \(b.utf8.count)\r\n") + b
  }

  @Test(.enabled(if: FlintRealFixture.folder != nil))
  func chunkedChatIsAnsweredByTheModelAndTransferEncodingWithLengthIsRefused() async throws {
    let f = try await FlintRealFixture.shared.serve()
    let socket = try RawSocket(port: f.port)
    let b = Self.body(f.id)
    socket.send(Self.head(f.port, extra: "Transfer-Encoding: chunked\r\n"))
    socket.send(EngineServerHardeningTests.chunk(String(b.prefix(40))))
    socket.send(EngineServerHardeningTests.chunk(String(b.dropFirst(40))))
    socket.send("0\r\n\r\n")
    let reply = socket.readAll()
    #expect(RawSocket.status(of: reply) == 200 && reply.contains("\"choices\""), "\(reply.prefix(300))")
    let both = try RawSocket(port: f.port)
    both.send(Self.head(f.port, extra: "Transfer-Encoding: chunked\r\nContent-Length: \(b.utf8.count)\r\n") + EngineServerHardeningTests.chunk(b) + "0\r\n\r\n")
    #expect(RawSocket.status(of: both.readAll()) == 400)
    print("FLINT_2232 chunked chat answered by the real model; TE+CL refused 400")
  }

  @Test(.enabled(if: FlintRealFixture.folder != nil))
  func sixteenSimultaneousConnectionsEachGetACompletionOr429Or503() async throws {
    let f = try await FlintRealFixture.shared.serve()
    let sockets = try (0..<16).map { _ in try RawSocket(port: f.port) }
    for socket in sockets { socket.send(Self.request(f.port, f.id, maxTokens: 6)) }
    let replies = await withTaskGroup(of: Int.self) { group in
      for socket in sockets { let box = SocketBox(socket: socket); group.addTask { RawSocket.status(of: box.socket.readAll()) } }
      return await group.reduce(into: [Int]()) { $0.append($1) }
    }
    #expect(replies.count == 16 && replies.allSatisfy { [200, 429, 503].contains($0) }, "\(replies)")
    #expect(replies.contains(200))
    print("FLINT_2247 statuses=\(replies.sorted())")
  }

  @Test(.enabled(if: FlintRealFixture.folder != nil))
  func nineInFlightTenthRefusedHealthBusyAndDisconnectFreesTheSlotWithinASecond() async throws {
    let f = try await FlintRealFixture.shared.serve()
    var held: [RawSocket?] = try (0..<9).map { _ in try RawSocket(port: f.port) }
    for socket in held { socket?.send(Self.request(f.port, f.id, stream: true, maxTokens: 4000)) }
    #expect(await EngineServerHardeningTests.wait(60) { f.server.admissionState.inFlight == 9 })
    let tenth = try RawSocket(port: f.port)
    tenth.send(Self.request(f.port, f.id, maxTokens: 4))
    let refusal = tenth.readAll()
    #expect(RawSocket.status(of: refusal) == 503 && refusal.contains("engine_busy"), "\(refusal.prefix(200))")
    let health = try Self.health(f.port)
    #expect(health.0 == 200 && health.1["busy"] as? Bool == true && health.1["in_flight"] as? Int == 9, "\(health.1)")
    // Closing every connection aborts generation and frees every slot within a second.
    held = []
    let closed = ContinuousClock.now
    #expect(await EngineServerHardeningTests.wait(1.5) { f.server.admissionState.inFlight == 0 })
    let elapsed = closed.duration(to: .now)
    #expect(elapsed < .seconds(1.5), "\(elapsed)")
    print("FLINT_2262 9 in flight, 10th 503 engine_busy, health=\(health.1["busy"] ?? "?"); FLINT_2266 slots freed in \(elapsed)")
  }

  static func health(_ port: UInt16) throws -> (Int, [String: Any]) { try EngineServerHardeningTests.health(port, token: FlintRealFixture.token) }
}
