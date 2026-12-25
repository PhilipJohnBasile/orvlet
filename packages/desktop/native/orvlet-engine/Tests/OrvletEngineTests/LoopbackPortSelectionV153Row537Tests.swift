// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Darwin
import Foundation
import Testing
@testable import OrvletEngine

private struct PortSelectionResponder: LocalModelResponding {
  func modelIdentifiers() async -> [String] { ["port-selection-fixture"] }
  func complete(model: String, messages: [LocalChatMessage], maxTokens: Int?, temperature: Double?) async throws -> LocalChatCompletion {
    LocalChatCompletion(text: "ok", promptTokens: 1, outputTokens: 1)
  }
  func stream(model: String, messages: [LocalChatMessage], maxTokens: Int?, temperature: Double?) async throws -> LocalModelStream {
    throw CoreFailure(code: "unavailable_capability", message: "streaming is not used by this test")
  }
}

/// Holds a loopback port so the server under test can exercise a real EADDRINUSE fallback.
private final class LoopbackPortReservation {
  private(set) var descriptor: Int32 = -1
  let port: UInt16

  init(port requestedPort: UInt16 = 0, wildcard: Bool = false) throws {
    let fd = Darwin.socket(AF_INET, SOCK_STREAM, 0)
    guard fd >= 0 else { throw Self.socketError("socket") }
    descriptor = fd

    var address = sockaddr_in()
    address.sin_len = UInt8(MemoryLayout<sockaddr_in>.size)
    address.sin_family = sa_family_t(AF_INET)
    address.sin_port = requestedPort.bigEndian
    address.sin_addr = in_addr(s_addr: wildcard ? INADDR_ANY : in_addr_t(INADDR_LOOPBACK).bigEndian)
    let bound = withUnsafePointer(to: &address) {
      $0.withMemoryRebound(to: sockaddr.self, capacity: 1) {
        Darwin.bind(fd, $0, socklen_t(MemoryLayout<sockaddr_in>.size))
      }
    }
    guard bound == 0 else {
      let error = Self.socketError("bind")
      Darwin.close(fd)
      throw error
    }
    guard Darwin.listen(fd, 1) == 0 else {
      let error = Self.socketError("listen")
      Darwin.close(fd)
      throw error
    }

    var assigned = sockaddr_in()
    var assignedLength = socklen_t(MemoryLayout<sockaddr_in>.size)
    let named = withUnsafeMutablePointer(to: &assigned) {
      $0.withMemoryRebound(to: sockaddr.self, capacity: 1) {
        getsockname(fd, $0, &assignedLength)
      }
    }
    guard named == 0, assigned.sin_port != 0 else {
      let error = Self.socketError("getsockname")
      Darwin.close(fd)
      throw error
    }
    self.port = UInt16(bigEndian: assigned.sin_port)
  }

  func close() {
    guard descriptor >= 0 else { return }
    Darwin.close(descriptor)
    descriptor = -1
  }

  deinit { close() }

  private static func socketError(_ operation: String) -> NSError {
    NSError(domain: "LoopbackPortSelectionV153Row537Tests", code: Int(errno),
      userInfo: [NSLocalizedDescriptionKey: "\(operation): \(String(cString: strerror(errno)))"])
  }
}

@Suite(.serialized) struct LoopbackPortSelectionV153Row537Tests {
  private static let token = String(repeating: "7", count: 64)

  @Test func productionUsesAKernelAssignedPortAndNeverPrefers8000() {
    #expect(LocalModelServer.automaticLoopbackPortCandidates == [0])
    #expect(!LocalModelServer.automaticLoopbackPortCandidates.contains(8000))
  }

  @Test func neverShadowsAServerListeningOnTheWildcardAddress() throws {
    // A squatter on 0.0.0.0:<port>. SO_REUSEADDR alone would let 127.0.0.1:<port> bind and steal
    // loopback traffic; the wildcard probe must treat the port as occupied.
    let squatter = try LoopbackPortReservation(wildcard: true)
    #expect(LocalModelServer.wildcardOccupancy(squatter.port) == EADDRINUSE)

    let server = LocalModelServer(responder: PortSelectionResponder(), port: squatter.port,
      accessToken: Self.token, portCandidates: [squatter.port, 0])
    try server.start()
    defer { try? server.stop() }
    let bound = try #require(server.endpoint?.port)
    #expect(bound != Int(squatter.port))
    #expect(bound > 0)

    let only = LocalModelServer(responder: PortSelectionResponder(), port: squatter.port,
      accessToken: Self.token, portCandidates: [squatter.port])
    #expect(throws: (any Error).self) { try only.start() }
    #expect(only.endpoint == nil)
  }

  @Test func movesToNextAvailableLoopbackCandidate() throws {
    let occupied = try LoopbackPortReservation()
    let next = try LoopbackPortReservation()
    #expect(occupied.port != next.port)
    next.close()

    let server = LocalModelServer(responder: PortSelectionResponder(), port: occupied.port,
      accessToken: Self.token, portCandidates: [occupied.port, next.port, 0])
    try server.start()
    defer { try? server.stop() }

    #expect(server.endpoint?.host == "127.0.0.1")
    #expect(server.endpoint?.port == Int(next.port))
  }

  @Test func usesKernelPortWhenEveryPreferredCandidateIsOccupied() throws {
    let reservations = try (0..<10).map { _ in try LoopbackPortReservation() }
    let occupiedPorts = reservations.map(\.port)
    let server = LocalModelServer(responder: PortSelectionResponder(), port: occupiedPorts[0],
      accessToken: Self.token, portCandidates: occupiedPorts + [0])
    try server.start()
    defer {
      try? server.stop()
      reservations.forEach { $0.close() }
    }

    let boundPort = try #require(server.endpoint?.port)
    #expect(server.endpoint?.host == "127.0.0.1")
    #expect(boundPort > 0)
    #expect(!occupiedPorts.contains(UInt16(boundPort)))
  }
}
