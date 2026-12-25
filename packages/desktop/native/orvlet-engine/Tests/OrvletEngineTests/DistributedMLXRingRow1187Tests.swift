// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import CryptoKit
import Foundation
import MLX
import Network
import Testing
@testable import OrvletEngine

/// Row 1187 source suite: group configuration, key separation, placement, activation codes and the
/// authenticated tunnel that carries MLX ring bytes. The two-process collective and generation runs
/// are separate (`orvlet-engine mlx-ring-check` / `mlx-ring-generate`): MLX forms one group per process.
@Suite struct DistributedMLXRingRow1187Tests {
  private static func configuration(_ ranks: [(String, Int)], loopback: Bool? = true, groupID: String = "ring-test")
    -> DistributedMLXRingConfiguration {
    DistributedMLXRingConfiguration(groupID: groupID, ranks: ranks.map { .init(host: $0.0, port: $0.1) }, allowLoopback: loopback)
  }

  private static func pairing(_ byte: UInt8 = 7, groupID: String = "ring-test") throws -> DistributedInferenceTLSPSK {
    try DistributedInferenceTLSPSK(identity: groupID, keyHex: String(repeating: String(format: "%02x", byte), count: 32))
  }

  @Test func configurationIsExplicitAndFailsClosed() throws {
    try Self.configuration([("127.0.0.1", 47101), ("127.0.0.1", 47102)]).validate()
    try Self.configuration([("192.168.2.10", 47101), ("192.168.2.11", 47101)], loopback: nil).validate()
    try Self.configuration([("169.254.10.1", 47101), ("169.254.10.2", 47101), ("100.64.0.9", 47101)], loopback: nil).validate()
    #expect(throws: CoreFailure.self) { try Self.configuration([("127.0.0.1", 47101), ("127.0.0.1", 47102)], loopback: nil).validate() }
    #expect(throws: CoreFailure.self) { try Self.configuration([("8.8.8.8", 47101), ("192.168.2.11", 47101)], loopback: nil).validate() }
    #expect(throws: CoreFailure.self) { try Self.configuration([("127.0.0.1", 47101)]).validate() }
    #expect(throws: CoreFailure.self) { try Self.configuration((0..<9).map { ("127.0.0.1", 47101 + $0) }).validate() }
    #expect(throws: CoreFailure.self) { try Self.configuration([("127.0.0.1", 47101), ("127.0.0.1", 47101)]).validate() }
    #expect(throws: CoreFailure.self) { try Self.configuration([("127.0.0.1", 80), ("127.0.0.1", 47102)]).validate() }
    #expect(throws: CoreFailure.self) {
      try Self.configuration([("127.0.0.1", 47101), ("127.0.0.1", 47102)], groupID: "bad group").validate()
    }
  }

  @Test func digestBindsRankOrderGroupAndLoopbackChoice() {
    let base = Self.configuration([("127.0.0.1", 47101), ("127.0.0.1", 47102)])
    #expect(base.digest == Self.configuration([("127.0.0.1", 47101), ("127.0.0.1", 47102)]).digest)
    #expect(base.digest != Self.configuration([("127.0.0.1", 47102), ("127.0.0.1", 47101)]).digest)
    #expect(base.digest != Self.configuration([("127.0.0.1", 47101), ("127.0.0.1", 47102)], groupID: "ring-other").digest)
    #expect(base.digest.count == 64)
    #expect(base.right(of: 0) == 1 && base.left(of: 0) == 1 && base.right(of: 1) == 0)
  }

  /// Row 2399: JACCL is an explicit backend choice, needs the owner's device matrix and coordinator,
  /// and changes the configuration digest while keeping the ring as the default.
  @Test func jacclBackendIsExplicitAndBoundIntoTheDigest() throws {
    let directory = FileManager.default.temporaryDirectory.appendingPathComponent("orvlet-jaccl-test-\(UUID().uuidString)")
    try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: directory) }
    let devices = directory.appendingPathComponent("devices.json")
    try Data("[[null,\"rdma_en1\"],[\"rdma_en0\",null]]".utf8).write(to: devices)
    let ranks = [DistributedMLXRingConfiguration.Endpoint(host: "192.168.1.10", port: 47101),
      DistributedMLXRingConfiguration.Endpoint(host: "192.168.1.11", port: 47102)]
    let ring = Self.configuration([("192.168.1.10", 47101), ("192.168.1.11", 47102)], loopback: nil)
    let jaccl = DistributedMLXRingConfiguration(groupID: "jaccl-test", ranks: ranks, allowLoopback: nil,
      backend: "jaccl", jaccl: .init(devicesFile: devices.path, coordinator: "192.168.1.10:50000"))
    try jaccl.validate()
    #expect(jaccl.backendName == "jaccl")
    #expect(jaccl.channel == DistributedMLXRingRow1187.jacclChannel)
    #expect(jaccl.digest != ring.digest)
    #expect(ring.backendName == "ring" && ring.channel == DistributedMLXRingRow1187.channel)
    #expect(throws: CoreFailure.self) {
      try DistributedMLXRingConfiguration(groupID: "jaccl-test", ranks: ranks, allowLoopback: nil,
        backend: "jaccl").validate()
    }
    #expect(throws: CoreFailure.self) {
      try DistributedMLXRingConfiguration(groupID: "jaccl-test", ranks: ranks, allowLoopback: nil,
        backend: "jaccl", jaccl: .init(devicesFile: devices.path, coordinator: "8.8.8.8:50000")).validate()
    }
    #expect(throws: CoreFailure.self) {
      try DistributedMLXRingConfiguration(groupID: "jaccl-test", ranks: ranks, allowLoopback: nil,
        backend: "rdma", jaccl: .init(devicesFile: devices.path, coordinator: "192.168.1.10:50000")).validate()
    }
    let groupFile = directory.appendingPathComponent("group.json")
    try JSONSerialization.data(withJSONObject: ["groupID": "jaccl-test", "ranks": [
      ["host": "192.168.1.10", "port": 47101], ["host": "192.168.1.11", "port": 47102]]]).write(to: groupFile)
    let loaded = try DistributedMLXRingConfiguration.load(path: groupFile.path, backend: "jaccl",
      jacclDevices: devices.path, jacclCoordinator: "192.168.1.10:50000")
    #expect(loaded.backendName == "jaccl" && loaded.jaccl?.devicesFile == devices.path)
    #expect(throws: CoreFailure.self) {
      try DistributedMLXRingConfiguration.load(path: groupFile.path, backend: "jaccl")
    }
  }

  @Test func ringKeysAreDerivedSeparatedAndGroupBound() throws {
    let pairing = try Self.pairing()
    let keys = try DistributedMLXRingKeys(pairing: pairing, groupID: "ring-test")
    let again = try DistributedMLXRingKeys(pairing: pairing, groupID: "ring-test")
    let other = try DistributedMLXRingKeys(pairing: pairing, groupID: "ring-other")
    #expect(keys.tls.key == again.tls.key)
    #expect(keys.tls.key != pairing.key)
    #expect(keys.tls.key != other.tls.key)
    let binding = keys.binding.withUnsafeBytes { Data($0) }
    #expect(binding != keys.tls.key && binding != pairing.key)
    #expect(keys.tls.identity == "mlx-ring.ring-test")
  }

  @Test func placementIsContiguousDisjointAndComplete() {
    for (layers, size) in [(28, 2), (28, 3), (2, 2), (36, 8)] {
      let ranges = DistributedMLXRingGenerationRow1187.placement(layers: layers, size: size)
      #expect(ranges.count == size)
      #expect(ranges.first?.0 == 0 && ranges.last?.1 == layers)
      for index in 1..<size { #expect(ranges[index].0 == ranges[index - 1].1) }
      #expect(ranges.allSatisfy { $0.1 > $0.0 })
    }
  }

  @Test func activationCodesRoundTripAndRejectUnknown() throws {
    for dtype in [MLX.DType.float32, .float16, .bfloat16] {
      #expect(try DistributedMLXRingGenerationRow1187.dtype(code: DistributedMLXRingGenerationRow1187.dtypeCode(dtype)) == dtype)
    }
    #expect(throws: CoreFailure.self) { try DistributedMLXRingGenerationRow1187.dtype(code: 9) }
    #expect(throws: CoreFailure.self) { try DistributedMLXRingGenerationRow1187.dtypeCode(.int8) }
  }

  @Test func freeLoopbackPortIsUsable() throws {
    let port = try DistributedMLXRingRow1187.freeLoopbackPort()
    #expect(port >= 1024)
  }

  /// The tunnel pair carries bytes from a loopback client through TLS PSK to a raw listener that
  /// starts late (the ring's accept may come after the neighbour's dial).
  @Test func tunnelCarriesBytesToALateRawListener() async throws {
    let keys = try DistributedMLXRingKeys(pairing: try Self.pairing(), groupID: "ring-test")
    let rawPort = try DistributedMLXRingRow1187.freeLoopbackPort()
    let ingressPort = try DistributedMLXRingRow1187.freeLoopbackPort()
    let deadline = Date().addingTimeInterval(10)
    let ingress = DistributedMLXRingIngress(credential: keys.tls, host: "127.0.0.1", port: ingressPort, rawPort: rawPort, deadline: deadline)
    try ingress.start()
    defer { ingress.stop() }
    let egress = DistributedMLXRingEgress(credential: keys.tls, remoteHost: "127.0.0.1", remotePort: ingressPort, deadline: deadline)
    let egressPort = try egress.start()
    defer { egress.stop() }

    let client = try RingTestSocket.connect(port: egressPort)
    defer { close(client) }
    try await Task.sleep(nanoseconds: 400_000_000)
    let server = try RingTestSocket.listen(port: rawPort)
    defer { close(server) }
    let accepted = try RingTestSocket.accept(server, seconds: 5)
    defer { close(accepted) }
    let payload = [UInt8]((0..<200_000).map { UInt8($0 % 251) })
    try RingTestSocket.write(client, payload)
    #expect(try RingTestSocket.read(accepted, count: payload.count, seconds: 5) == payload)
    try RingTestSocket.write(accepted, Array(payload.reversed()))
    #expect(try RingTestSocket.read(client, count: payload.count, seconds: 5) == Array(payload.reversed()))
    // A second loopback stream is not admitted: the ring has exactly one per direction.
    let second = try RingTestSocket.connect(port: egressPort)
    defer { close(second) }
    #expect(try RingTestSocket.readEOF(second, seconds: 3))
  }

  /// A neighbour with a different pairing key never reaches the raw socket.
  @Test func wrongKeyIsRejectedBeforeAnyByteReachesTheRing() async throws {
    let good = try DistributedMLXRingKeys(pairing: try Self.pairing(7), groupID: "ring-test")
    let bad = try DistributedMLXRingKeys(pairing: try Self.pairing(9), groupID: "ring-test")
    let rawPort = try DistributedMLXRingRow1187.freeLoopbackPort()
    let server = try RingTestSocket.listen(port: rawPort)
    defer { close(server) }
    let ingressPort = try DistributedMLXRingRow1187.freeLoopbackPort()
    let deadline = Date().addingTimeInterval(6)
    let ingress = DistributedMLXRingIngress(credential: good.tls, host: "127.0.0.1", port: ingressPort, rawPort: rawPort, deadline: deadline)
    try ingress.start()
    defer { ingress.stop() }
    let egress = DistributedMLXRingEgress(credential: bad.tls, remoteHost: "127.0.0.1", remotePort: ingressPort, deadline: deadline)
    let egressPort = try egress.start()
    defer { egress.stop() }
    let client = try RingTestSocket.connect(port: egressPort)
    defer { close(client) }
    try? RingTestSocket.write(client, [1, 2, 3, 4])
    #expect(try RingTestSocket.readEOF(client, seconds: 5))
    #expect(egress.authenticationFailed)
    #expect(throws: CoreFailure.self) { _ = try RingTestSocket.accept(server, seconds: 1) }
  }
}

/// Blocking POSIX sockets for the tunnel tests, standing in for MLX's ring sockets.
private enum RingTestSocket {
  static func address(_ port: UInt16) -> sockaddr_in {
    var address = sockaddr_in()
    address.sin_len = UInt8(MemoryLayout<sockaddr_in>.size)
    address.sin_family = sa_family_t(AF_INET)
    address.sin_addr.s_addr = inet_addr("127.0.0.1")
    address.sin_port = port.bigEndian
    return address
  }

  static func connect(port: UInt16) throws -> Int32 {
    let descriptor = socket(AF_INET, SOCK_STREAM, 0)
    var address = address(port)
    let result = withUnsafePointer(to: &address) {
      $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { Darwin.connect(descriptor, $0, socklen_t(MemoryLayout<sockaddr_in>.size)) }
    }
    guard result == 0 else { close(descriptor); throw CoreFailure(code: "test", message: "connect failed \(errno)") }
    return descriptor
  }

  static func listen(port: UInt16) throws -> Int32 {
    let descriptor = socket(AF_INET, SOCK_STREAM, 0)
    var one: Int32 = 1
    setsockopt(descriptor, SOL_SOCKET, SO_REUSEADDR, &one, socklen_t(MemoryLayout<Int32>.size))
    var address = address(port)
    let bound = withUnsafePointer(to: &address) {
      $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { bind(descriptor, $0, socklen_t(MemoryLayout<sockaddr_in>.size)) }
    }
    guard bound == 0, Darwin.listen(descriptor, 4) == 0 else { close(descriptor); throw CoreFailure(code: "test", message: "listen failed") }
    return descriptor
  }

  static func wait(_ descriptor: Int32, seconds: Double) -> Bool {
    var poller = pollfd(fd: descriptor, events: Int16(POLLIN), revents: 0)
    return poll(&poller, 1, Int32(seconds * 1000)) > 0
  }

  static func accept(_ server: Int32, seconds: Double) throws -> Int32 {
    guard wait(server, seconds: seconds) else { throw CoreFailure(code: "test", message: "no connection") }
    let descriptor = Darwin.accept(server, nil, nil)
    guard descriptor >= 0 else { throw CoreFailure(code: "test", message: "accept failed") }
    return descriptor
  }

  static func write(_ descriptor: Int32, _ bytes: [UInt8]) throws {
    var offset = 0
    while offset < bytes.count {
      let sent = bytes[offset...].withUnsafeBytes { Darwin.send(descriptor, $0.baseAddress, $0.count, 0) }
      guard sent > 0 else { throw CoreFailure(code: "test", message: "send failed") }
      offset += sent
    }
  }

  static func read(_ descriptor: Int32, count: Int, seconds: Double) throws -> [UInt8] {
    var result: [UInt8] = []
    var buffer = [UInt8](repeating: 0, count: 65_536)
    let deadline = Date().addingTimeInterval(seconds)
    while result.count < count {
      guard Date() < deadline, wait(descriptor, seconds: max(0.01, deadline.timeIntervalSinceNow)) else {
        throw CoreFailure(code: "test", message: "read timed out")
      }
      let received = recv(descriptor, &buffer, min(buffer.count, count - result.count), 0)
      guard received > 0 else { throw CoreFailure(code: "test", message: "stream ended") }
      result += buffer[0..<received]
    }
    return result
  }

  /// True when the peer closes the stream (without sending data) before the timeout.
  static func readEOF(_ descriptor: Int32, seconds: Double) throws -> Bool {
    guard wait(descriptor, seconds: seconds) else { return false }
    var byte: UInt8 = 0
    return recv(descriptor, &byte, 1, 0) <= 0
  }
}
