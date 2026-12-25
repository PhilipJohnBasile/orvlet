// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import Network
import Testing
@testable import OrvletEngine

/// Stands in for the raw llama.cpp RPC listener: 127.0.0.1 only, echoes every byte it receives.
private final class LoopbackEcho: @unchecked Sendable {
  final class AcceptedConnections: @unchecked Sendable {
    private let lock = NSLock()
    private var connections: [NWConnection] = []
    func add(_ connection: NWConnection) { lock.withLock { connections.append(connection) } }
    var all: [NWConnection] { lock.withLock { connections } }
  }

  let listener: NWListener
  let port: UInt16
  private let accepted: AcceptedConnections

  init() throws {
    let parameters = NWParameters.tcp
    parameters.requiredLocalEndpoint = .hostPort(host: .ipv4(.loopback), port: .any)
    let listener = try NWListener(using: parameters)
    self.listener = listener
    // NWListener needs its connection handler before start; without one it fails with EINVAL.
    let accepted = AcceptedConnections()
    self.accepted = accepted
    listener.newConnectionHandler = { connection in
      accepted.add(connection)
      connection.start(queue: DistributedInferenceTunnelV153Row1197.relayQueue)
      LoopbackEcho.pump(connection)
    }
    port = try DistributedInferenceTunnelV153Row1197.startListener(listener)
  }

  var acceptedCount: Int { accepted.all.count }

  private static func pump(_ connection: NWConnection) {
    connection.receive(minimumIncompleteLength: 1, maximumLength: 65_536) { data, _, complete, error in
      if let data, !data.isEmpty {
        connection.send(content: data, completion: .contentProcessed { _ in
          if complete { connection.cancel() } else { pump(connection) }
        })
        return
      }
      if complete || error != nil { connection.cancel(); return }
      pump(connection)
    }
  }

  func stop() {
    listener.cancel()
    accepted.all.forEach { $0.cancel() }
  }
}

/// A plain TCP client of the leader's loopback endpoint, as the raw RPC client would be.
private final class LoopbackClient: @unchecked Sendable {
  let connection: NWConnection

  init(port: UInt16) {
    connection = NWConnection(host: "127.0.0.1", port: NWEndpoint.Port(rawValue: port)!, using: .tcp)
  }

  func connect(seconds: Double = 5) async throws {
    try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Void, Error>) in
      let once = LANTLSHandshake()
      connection.stateUpdateHandler = { state in
        switch state {
        case .ready: if once.finish() { continuation.resume() }
        case .failed(let error): if once.finish() { continuation.resume(throwing: error) }
        case .cancelled: if once.finish() { continuation.resume(throwing: CoreFailure(code: "test", message: "cancelled")) }
        default: break
        }
      }
      DispatchQueue.global().asyncAfter(deadline: .now() + seconds) {
        if once.finish() { continuation.resume(throwing: CoreFailure(code: "test", message: "connect timed out")) }
      }
      connection.start(queue: DistributedInferenceTunnelV153Row1197.relayQueue)
    }
  }

  func send(_ data: Data) async throws {
    try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Void, Error>) in
      connection.send(content: data, completion: .contentProcessed { error in
        if let error { continuation.resume(throwing: error) } else { continuation.resume() }
      })
    }
  }

  /// Reads until `count` bytes arrived, the peer closed, or the deadline passed.
  func receive(count: Int, seconds: Double = 5) async -> (data: Data, closed: Bool) {
    await withCheckedContinuation { (continuation: CheckedContinuation<(Data, Bool), Never>) in
      let once = LANTLSHandshake()
      nonisolated(unsafe) var collected = Data()
      func step() {
        connection.receive(minimumIncompleteLength: 1, maximumLength: 65_536) { data, _, complete, error in
          if let data { collected.append(data) }
          if complete || error != nil {
            if once.finish() { continuation.resume(returning: (collected, true)) }
            return
          }
          if collected.count >= count {
            if once.finish() { continuation.resume(returning: (collected, false)) }
            return
          }
          step()
        }
      }
      DispatchQueue.global().asyncAfter(deadline: .now() + seconds) {
        if once.finish() { continuation.resume(returning: (collected, false)) }
      }
      step()
    }
  }

  func close() { connection.cancel() }
}

@Suite(.serialized) struct DistributedInferenceTunnelV153Row1197Tests {
  private static let keyA = String(repeating: "5a", count: 32)
  private static let keyB = String(repeating: "7c", count: 32)

  private func pair(workerKey: String, leaderKey: String, maximum: Int = 8) throws
    -> (echo: LoopbackEcho, worker: DistributedInferenceWorkerTunnel, leader: DistributedInferenceLeaderTunnel, leaderPort: UInt16) {
    let echo = try LoopbackEcho()
    let worker = try DistributedInferenceWorkerTunnel(credential: try DistributedInferenceTLSPSK(identity: "cluster-1:worker-a", keyHex: workerKey),
      listenAddress: "127.0.0.1", preferredPort: 0, rawRPCPort: echo.port, maximumConnections: maximum,
      allowLoopbackForTesting: true)
    let workerPort = try worker.start()
    let leader = try DistributedInferenceLeaderTunnel(credential: try DistributedInferenceTLSPSK(identity: "cluster-1:worker-a", keyHex: leaderKey),
      workerAddress: "127.0.0.1", workerPort: workerPort, maximumConnections: maximum, allowLoopbackForTesting: true)
    let leaderPort = try leader.start()
    return (echo, worker, leader, leaderPort)
  }

  @Test func thePairedKeyCarriesRawRPCBytesBothWaysThroughTLSPSK() async throws {
    let parts = try pair(workerKey: Self.keyA, leaderKey: Self.keyA)
    defer { parts.leader.stop(); parts.worker.stop(); parts.echo.stop() }
    let client = LoopbackClient(port: parts.leaderPort)
    defer { client.close() }
    try await client.connect()
    let payload = Data((0..<200_000).map { UInt8(truncatingIfNeeded: $0 &* 31) })
    try await client.send(payload)
    let reply = await client.receive(count: payload.count, seconds: 10)
    #expect(reply.data == payload)
    #expect(!reply.closed)
    #expect(parts.echo.acceptedCount == 1)
    #expect(parts.leader.activeConnections == 1)
    #expect(parts.worker.activeConnections == 1)
  }

  @Test func aWrongKeyFailsClosedWithoutForwardingAByte() async throws {
    let parts = try pair(workerKey: Self.keyA, leaderKey: Self.keyB)
    defer { parts.leader.stop(); parts.worker.stop(); parts.echo.stop() }
    let client = LoopbackClient(port: parts.leaderPort)
    defer { client.close() }
    try await client.connect()
    try? await client.send(Data("hello".utf8))
    let reply = await client.receive(count: 5, seconds: 8)
    #expect(reply.data.isEmpty)
    #expect(reply.closed)
    #expect(parts.echo.acceptedCount == 0)
    try await Task.sleep(for: .milliseconds(200))
    #expect(parts.leader.activeConnections == 0)
    #expect(parts.worker.activeConnections == 0)
  }

  /// Regression (row 502 loopback run, 2026-10-17): llama.cpp opens and closes one connection per
  /// RPC dispatcher while it loads, so the leader's entrance sees more sequential connections than its
  /// concurrent relay budget. A finished relay must free its slot or the fifth connection is refused
  /// and llama.cpp aborts the load ("Remote RPC server crashed or returned malformed response").
  @Test func theClusterLeaderEntranceFreesARelaySlotWhenItsConnectionEnds() async throws {
    let echo = try LoopbackEcho()
    let credential = try DistributedInferenceTLSPSK(identity: "cluster-1:worker-a", keyHex: Self.keyA)
    let worker = try DistributedInferenceWorkerTunnel(credential: credential, listenAddress: "127.0.0.1", preferredPort: 0,
      rawRPCPort: echo.port, maximumConnections: 8, allowLoopbackForTesting: true)
    let workerPort = try worker.start()
    let peer = NativeClusterPeer(id: "worker-a", address: "127.0.0.1", port: Int(workerPort))
    let leader = try await ClusterLeaderTunnel.start(peers: [peer], credential: credential)
    defer { leader.stop(); worker.stop(); echo.stop() }
    let port = try #require(leader.entrances.first?.port)
    for round in 0..<(ClusterLeaderTunnel.maximumRelaysPerPeer * 2 + 1) {
      let client = LoopbackClient(port: port)
      try await client.connect()
      let byte = Data([UInt8(round)])
      try await client.send(byte)
      #expect(await client.receive(count: 1).data == byte, "connection \(round + 1) is relayed")
      client.close()
      var waited = 0
      while leader.activeRelays("worker-a") > 0, waited < 50 { try await Task.sleep(for: .milliseconds(20)); waited += 1 }
      #expect(leader.activeRelays("worker-a") == 0, "connection \(round + 1) gave its slot back")
    }
    #expect(echo.acceptedCount == ClusterLeaderTunnel.maximumRelaysPerPeer * 2 + 1)

    // llama.cpp's pattern: close one connection and open the next at once, many times. Each fresh
    // connection must carry its bytes intact (a closed relay never touches a reused descriptor).
    for round in 0..<40 {
      let client = LoopbackClient(port: port)
      try await client.connect()
      let payload = Data((0..<4096).map { UInt8(truncatingIfNeeded: $0 &+ round) })
      try await client.send(payload)
      let reply = await client.receive(count: payload.count, seconds: 10)
      #expect(reply.data == payload, "rapid connection \(round + 1) is relayed intact")
      #expect(!reply.closed, "rapid connection \(round + 1) stays open until its client closes it")
      client.close()
    }
    var drained = 0
    while leader.activeRelays("worker-a") > 0, drained < 100 { try await Task.sleep(for: .milliseconds(20)); drained += 1 }
    #expect(leader.activeRelays("worker-a") == 0)
  }

  @Test func connectionsBeyondTheBudgetAreRefusedAndStopEndsEveryRelay() async throws {
    let parts = try pair(workerKey: Self.keyA, leaderKey: Self.keyA, maximum: 2)
    let first = LoopbackClient(port: parts.leaderPort)
    let second = LoopbackClient(port: parts.leaderPort)
    let third = LoopbackClient(port: parts.leaderPort)
    defer { first.close(); second.close(); third.close() }
    try await first.connect()
    try await first.send(Data("a".utf8))
    #expect(await first.receive(count: 1).data == Data("a".utf8))
    try await second.connect()
    try await second.send(Data("b".utf8))
    #expect(await second.receive(count: 1).data == Data("b".utf8))
    #expect(parts.leader.activeConnections == 2)
    try await third.connect()
    try? await third.send(Data("c".utf8))
    let refused = await third.receive(count: 1, seconds: 5)
    #expect(refused.data.isEmpty)
    #expect(refused.closed)
    #expect(parts.echo.acceptedCount == 2)

    parts.leader.stop()
    parts.worker.stop()
    let ended = await first.receive(count: 1, seconds: 5)
    #expect(ended.closed)
    try await Task.sleep(for: .milliseconds(200))
    #expect(parts.leader.activeConnections == 0)
    #expect(parts.worker.activeConnections == 0)
    parts.echo.stop()
  }

  @Test func endpointsAreValidatedBeforeAnyListenerExists() throws {
    let credential = try DistributedInferenceTLSPSK(identity: "cluster-1:worker-a", keyHex: Self.keyA)
    #expect(throws: CoreFailure.self) {
      try DistributedInferenceWorkerTunnel(credential: credential, listenAddress: "127.0.0.1", preferredPort: 47_900, rawRPCPort: 47_901)
    }
    #expect(throws: CoreFailure.self) {
      try DistributedInferenceWorkerTunnel(credential: credential, listenAddress: "8.8.8.8", preferredPort: 47_900, rawRPCPort: 47_901)
    }
    #expect(throws: CoreFailure.self) {
      try DistributedInferenceWorkerTunnel(credential: credential, listenAddress: "192.168.1.5", preferredPort: 80, rawRPCPort: 47_901)
    }
    #expect(throws: CoreFailure.self) {
      try DistributedInferenceWorkerTunnel(credential: credential, listenAddress: "192.168.1.5", preferredPort: 47_900, rawRPCPort: 47_901,
        maximumConnections: 65)
    }
    #expect(throws: CoreFailure.self) {
      try DistributedInferenceLeaderTunnel(credential: credential, workerAddress: "0.0.0.0", workerPort: 47_900)
    }
    #expect(throws: CoreFailure.self) {
      try DistributedInferenceLeaderTunnel(credential: credential, workerAddress: "127.0.0.1", workerPort: 47_900)
    }
    #expect(throws: CoreFailure.self) {
      try DistributedInferenceLeaderTunnel(credential: credential, workerAddress: "10.0.0.2", workerPort: 1)
    }
    _ = try DistributedInferenceWorkerTunnel(credential: credential, listenAddress: "192.168.1.5", preferredPort: 47_900, rawRPCPort: 47_901)
    _ = try DistributedInferenceLeaderTunnel(credential: credential, workerAddress: "10.0.0.2", workerPort: 47_900)
  }
}
