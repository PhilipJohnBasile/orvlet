// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Darwin
import Foundation
import XCTest

@testable import OrvletEngine

/// The engine side of the Host tensor ring (specs/orvlet-engine-tensor-ipc-row-1191.md), driven over
/// its real Unix socket and shared file the way the Host drives it.
final class TensorIPCRingV153Tests: XCTestCase {
  private var root = ""

  override func setUpWithError() throws {
    // A short private root keeps the socket path within sockaddr_un's limit.
    root = "/tmp/orvlet-ring-test-\(UUID().uuidString.prefix(8).lowercased())"
    XCTAssertEqual(mkdir(root, 0o700), 0)
  }

  override func tearDownWithError() throws {
    try? FileManager.default.removeItem(atPath: root)
  }

  func testUDSReturnsMappedFloatTensorAndReleasesSlotForReuse() async throws {
    let token = String(repeating: "a", count: 64)
    let responder = TensorIPCTestResponder()
    let server = try makeRing(token: token, responder: responder)
    defer { server.stop() }

    let attributes = try FileManager.default.attributesOfItem(atPath: server.directoryPath)
    XCTAssertEqual((attributes[.posixPermissions] as? NSNumber)?.intValue, 0o700)
    var socketInfo = stat()
    XCTAssertEqual(lstat(server.socketPath, &socketInfo), 0)
    XCTAssertEqual(socketInfo.st_mode & 0o777, 0o600)
    var ringInfo = stat()
    XCTAssertEqual(lstat(server.ringPath, &ringInfo), 0)
    XCTAssertEqual(ringInfo.st_mode & 0o777, 0o600)
    XCTAssertEqual(ringInfo.st_size, off_t(TensorIPCRingV153.ringBytes))
    XCTAssertEqual(try String(contentsOfFile: server.directoryPath + "/owner", encoding: .utf8), "\(getpid())\n")

    let map = try RingMap(path: server.ringPath)
    var lastSlot = -1
    var lastSequence: UInt64 = 0
    for index in 0..<6 {
      let requestID = UUID()
      let descriptor = try connect(server.socketPath)
      defer { close(descriptor) }
      try sendFrame(descriptor, embed(requestID, token: token, texts: ["first", "second"]))
      let response = try XCTUnwrap(try readFrame(descriptor), "The engine closed before returning a tensor.")
      XCTAssertEqual(response["op"] as? String, "tensor")
      XCTAssertEqual(response["requestId"] as? String, requestID.uuidString)
      XCTAssertEqual(response["model"] as? String, "encoder")
      XCTAssertEqual(response["rows"] as? Int, 2)
      XCTAssertEqual(response["dimensions"] as? Int, 3)
      XCTAssertEqual(response["promptTokens"] as? Int, 9)
      let slot = try XCTUnwrap(response["slot"] as? Int)
      let sequence = try XCTUnwrap(UInt64(response["sequence"] as? String ?? ""))
      XCTAssertEqual(map.state(slot), 2)
      XCTAssertEqual(map.rows(slot), 2)
      XCTAssertEqual(map.dimensions(slot), 3)
      XCTAssertEqual(map.sequence(slot), sequence)
      XCTAssertEqual(map.requestID(slot), requestID, "the slot is bound to its request")
      XCTAssertEqual(map.values(slot, count: 6), [0.25, -0.5, 0.75, 0.125, 0.5, -0.875])

      try sendFrame(descriptor, release(requestID, sequence: sequence, slot: slot))
      let released = try XCTUnwrap(try readFrame(descriptor), "The engine did not acknowledge the slot release.")
      XCTAssertEqual(released["op"] as? String, "released")
      XCTAssertEqual(released["sequence"] as? String, String(sequence))
      // Released slots are wiped before anyone can reserve them again.
      XCTAssertEqual(map.state(slot), 0)
      XCTAssertEqual(map.sequence(slot), 0)
      XCTAssertNil(map.requestID(slot))
      XCTAssertEqual(map.values(slot, count: 6), [0, 0, 0, 0, 0, 0])
      if index == 0 { XCTAssertEqual(sequence, 1) }
      if index > 0 { XCTAssertNotEqual(slot, lastSlot, "the four-slot ring advances before reuse") }
      if index >= TensorIPCRingV153.slotCount { XCTAssertEqual(slot, index % TensorIPCRingV153.slotCount) }
      lastSlot = slot
      lastSequence = sequence
    }
    XCTAssertEqual(lastSequence, 6)
    let completedEmbeddings = await responder.callCount
    XCTAssertEqual(completedEmbeddings, 6)
  }

  func testWrongBearerAndOversizedFrameDoNotCallEmbeddingOwner() async throws {
    let token = String(repeating: "b", count: 64)
    let responder = TensorIPCTestResponder()
    let server = try makeRing(token: token, responder: responder)
    defer { server.stop() }

    let unauthorized = try connect(server.socketPath)
    try sendFrame(unauthorized, embed(UUID(), token: String(repeating: "c", count: 64), texts: ["text"]))
    let refusal = try XCTUnwrap(try readFrame(unauthorized))
    XCTAssertEqual(refusal["op"] as? String, "error")
    XCTAssertEqual(refusal["code"] as? String, "unauthorized")
    close(unauthorized)

    let oversized = try connect(server.socketPath)
    try writeAll(oversized, Data(repeating: 0x61, count: TensorIPCRingV153.maxFrameBytes + 1) + Data([0x0a]))
    let sizeRefusal = try XCTUnwrap(try readFrame(oversized))
    XCTAssertEqual(sizeRefusal["op"] as? String, "error")
    close(oversized)
    let refusedEmbeddings = await responder.callCount
    XCTAssertEqual(refusedEmbeddings, 0)
  }

  func testInvalidReleaseCannotAcknowledgeAnotherSequence() async throws {
    let token = String(repeating: "d", count: 64)
    let responder = TensorIPCTestResponder()
    let server = try makeRing(token: token, responder: responder)
    defer { server.stop() }

    let descriptor = try connect(server.socketPath)
    let first = UUID()
    try sendFrame(descriptor, embed(first, token: token, texts: ["text"]))
    let tensor = try XCTUnwrap(try readFrame(descriptor))
    try sendFrame(descriptor, release(first, sequence: 0, slot: tensor["slot"] as? Int ?? -1))
    XCTAssertNil(try readFrame(descriptor), "a release naming another sequence ends the lease without acknowledgement")
    close(descriptor)

    // The ended lease freed its slot; the next request reserves and releases a new sequence.
    let next = try connect(server.socketPath)
    defer { close(next) }
    let requestID = UUID()
    try sendFrame(next, embed(requestID, token: token, texts: ["text"]))
    let nextTensor = try XCTUnwrap(try readFrame(next))
    XCTAssertEqual(nextTensor["sequence"] as? String, "2")
    try sendFrame(next, release(requestID, sequence: 2, slot: nextTensor["slot"] as? Int ?? -1))
    XCTAssertEqual(try readFrame(next)?["op"] as? String, "released")
  }

  func testPartialFrameTimesOutWithoutCallingTheEmbeddingOwner() async throws {
    let token = String(repeating: "e", count: 64)
    let responder = TensorIPCTestResponder()
    var limits = TensorIPCRingV153.Limits()
    limits.frameTimeout = 0.5
    let server = try makeRing(token: token, responder: responder, limits: limits)
    defer { server.stop() }

    let stalled = try connect(server.socketPath)
    defer { close(stalled) }
    let frame = try JSONSerialization.data(withJSONObject: embed(UUID(), token: token, texts: ["text"]))
    try writeAll(stalled, frame.prefix(frame.count / 2))
    let started = Date()
    let answer = try readFrame(stalled)
    XCTAssertEqual(answer?["op"] as? String, "error", "a frame that never completes is refused")
    XCTAssertNil(try readFrame(stalled), "the engine closes the stalled connection")
    XCTAssertLessThan(Date().timeIntervalSince(started), 3)
    let calls = await responder.callCount
    XCTAssertEqual(calls, 0)
    try assertServes(server, token: token)
  }

  func testDeadHostsFreeTheirSlotsAndOtherRequestsKeepTheirOwn() async throws {
    let token = String(repeating: "f", count: 64)
    let server = try makeRing(token: token, responder: TensorIPCTestResponder())
    defer { server.stop() }
    let map = try RingMap(path: server.ringPath)

    // Fill every slot, then close those connections without releasing, as a crashed Host would.
    var holders: [(Int32, Int)] = []
    for _ in 0..<TensorIPCRingV153.slotCount {
      let descriptor = try connect(server.socketPath)
      try sendFrame(descriptor, embed(UUID(), token: token, texts: ["first", "second"]))
      let tensor = try XCTUnwrap(try readFrame(descriptor))
      holders.append((descriptor, try XCTUnwrap(tensor["slot"] as? Int)))
    }
    XCTAssertEqual(Set(holders.map(\.1)).count, TensorIPCRingV153.slotCount)
    for (descriptor, _) in holders { close(descriptor) }
    try await waitUntil { (0..<TensorIPCRingV153.slotCount).allSatisfy { map.state($0) == 0 } }
    // Every slot serves again.
    for _ in 0..<TensorIPCRingV153.slotCount { try assertServes(server, token: token) }
  }

  func testBackpressureWaitsForAFreeSlotThenRefusesAsBusy() async throws {
    let token = String(repeating: "1", count: 64)
    var limits = TensorIPCRingV153.Limits()
    limits.slotWait = 1
    let server = try makeRing(token: token, responder: TensorIPCTestResponder(), limits: limits)
    defer { server.stop() }

    var holders: [(Int32, UUID, UInt64, Int)] = []
    for _ in 0..<TensorIPCRingV153.slotCount {
      let descriptor = try connect(server.socketPath)
      let requestID = UUID()
      try sendFrame(descriptor, embed(requestID, token: token, texts: ["text"]))
      let tensor = try XCTUnwrap(try readFrame(descriptor))
      holders.append((descriptor, requestID, UInt64(tensor["sequence"] as? String ?? "") ?? 0, tensor["slot"] as? Int ?? -1))
    }
    defer { for holder in holders { close(holder.0) } }

    // A fifth request waits for a slot and is refused as busy when none frees in time.
    let waiting = try connect(server.socketPath)
    defer { close(waiting) }
    let started = Date()
    try sendFrame(waiting, embed(UUID(), token: token, texts: ["text"]))
    let busy = try XCTUnwrap(try readFrame(waiting))
    XCTAssertEqual(busy["code"] as? String, "busy")
    XCTAssertGreaterThanOrEqual(Date().timeIntervalSince(started), 0.9)

    // A request that starts waiting gets the slot as soon as its holder releases it.
    let next = try connect(server.socketPath)
    defer { close(next) }
    let nextID = UUID()
    try sendFrame(next, embed(nextID, token: token, texts: ["text"]))
    try await Task.sleep(for: .milliseconds(200))
    let holder = holders[0]
    try sendFrame(holder.0, release(holder.1, sequence: holder.2, slot: holder.3))
    XCTAssertEqual(try readFrame(holder.0)?["op"] as? String, "released")
    let granted = try XCTUnwrap(try readFrame(next))
    XCTAssertEqual(granted["op"] as? String, "tensor")
    XCTAssertEqual(granted["slot"] as? Int, holder.3)
    XCTAssertEqual(granted["requestId"] as? String, nextID.uuidString)
  }

  func testConnectionLimitRefusesExtraConnections() async throws {
    let token = String(repeating: "2", count: 64)
    var limits = TensorIPCRingV153.Limits()
    limits.maxConnections = 2
    limits.frameTimeout = 2
    let server = try makeRing(token: token, responder: TensorIPCTestResponder(), limits: limits)
    defer { server.stop() }
    let first = try connect(server.socketPath)
    let second = try connect(server.socketPath)
    defer { close(first); close(second) }
    try await Task.sleep(for: .milliseconds(200))
    let third = try connect(server.socketPath)
    defer { close(third) }
    XCTAssertEqual(try readFrame(third)?["code"] as? String, "busy")
  }

  func testAReleaseThatNeverComesFreesTheSlotAtTheDeadline() async throws {
    let token = String(repeating: "3", count: 64)
    var limits = TensorIPCRingV153.Limits()
    limits.frameTimeout = 0.5
    let server = try makeRing(token: token, responder: TensorIPCTestResponder(), limits: limits)
    defer { server.stop() }
    let map = try RingMap(path: server.ringPath)
    let silent = try connect(server.socketPath)
    defer { close(silent) }
    try sendFrame(silent, embed(UUID(), token: token, texts: ["text"]))
    let slot = try XCTUnwrap(try readFrame(silent)?["slot"] as? Int)
    XCTAssertEqual(map.state(slot), 2)
    try await waitUntil(timeout: 3) { map.state(slot) == 0 }
    XCTAssertNil(try readFrame(silent).flatMap { $0["op"] as? String == "released" ? $0 : nil })
  }

  func testStopRemovesTheDirectoryAndStaleDirectoriesOfDeadEnginesAreRemoved() throws {
    let token = String(repeating: "4", count: 64)
    let server = try makeRing(token: token, responder: TensorIPCTestResponder())
    let directory = server.directoryPath
    server.stop()
    XCTAssertFalse(FileManager.default.fileExists(atPath: directory))

    // A dead owner's directory goes; a live owner's, a foreign-mode one and a symbolic link stay.
    let dead = Process()
    dead.executableURL = URL(fileURLWithPath: "/usr/bin/true")
    try dead.run()
    dead.waitUntilExit()
    let uid = getuid()
    let deadDirectory = "\(root)/ovt-\(uid)-1111-\(String(repeating: "0", count: 32))"
    let liveDirectory = "\(root)/ovt-\(uid)-2222-\(String(repeating: "1", count: 32))"
    let openDirectory = "\(root)/ovt-\(uid)-3333-\(String(repeating: "2", count: 32))"
    for (path, pid, mode) in [(deadDirectory, dead.processIdentifier, 0o700), (liveDirectory, getpid(), 0o700),
      (openDirectory, dead.processIdentifier, 0o755)] {
      XCTAssertEqual(mkdir(path, mode_t(mode)), 0)
      XCTAssertEqual(chmod(path, mode_t(mode)), 0)
      try "\(pid)\n".write(toFile: path + "/owner", atomically: false, encoding: .utf8)
      FileManager.default.createFile(atPath: path + "/tensor.ring", contents: Data(count: 16))
    }
    let target = "\(root)/elsewhere"
    XCTAssertEqual(mkdir(target, 0o700), 0)
    try "\(dead.processIdentifier)\n".write(toFile: target + "/owner", atomically: false, encoding: .utf8)
    XCTAssertEqual(symlink(target, "\(root)/ovt-\(uid)-4444-\(String(repeating: "3", count: 32))"), 0)

    XCTAssertEqual(TensorIPCRingV153.removeStaleDirectories(root: root), 1)
    XCTAssertFalse(FileManager.default.fileExists(atPath: deadDirectory))
    XCTAssertTrue(FileManager.default.fileExists(atPath: liveDirectory))
    XCTAssertTrue(FileManager.default.fileExists(atPath: openDirectory))
    XCTAssertTrue(FileManager.default.fileExists(atPath: target + "/owner"))
  }

  // MARK: - Helpers

  private func makeRing(
    token: String, responder: any LocalEmbeddingResponding, limits: TensorIPCRingV153.Limits = .init()
  ) throws -> TensorIPCRingV153 {
    let ring = try TensorIPCRingV153(
      port: Int.random(in: 20_000...60_000), token: token, responder: responder, limits: limits, directoryRoot: root)
    ring.start()
    return ring
  }

  private func assertServes(_ server: TensorIPCRingV153, token: String, file: StaticString = #filePath, line: UInt = #line) throws {
    let descriptor = try connect(server.socketPath)
    defer { close(descriptor) }
    let requestID = UUID()
    try sendFrame(descriptor, embed(requestID, token: token, texts: ["text"]))
    let tensor = try XCTUnwrap(try readFrame(descriptor), file: file, line: line)
    XCTAssertEqual(tensor["op"] as? String, "tensor", file: file, line: line)
    try sendFrame(descriptor, release(requestID, sequence: UInt64(tensor["sequence"] as? String ?? "") ?? 0, slot: tensor["slot"] as? Int ?? -1))
    XCTAssertEqual(try readFrame(descriptor)?["op"] as? String, "released", file: file, line: line)
  }

  private func waitUntil(timeout: TimeInterval = 5, _ condition: () -> Bool) async throws {
    let deadline = Date().addingTimeInterval(timeout)
    while Date() < deadline {
      if condition() { return }
      try await Task.sleep(for: .milliseconds(20))
    }
    XCTFail("The condition did not hold within \(timeout) s.")
  }

  private func embed(_ requestID: UUID, token: String, texts: [String]) -> [String: Any] {
    ["protocol": TensorIPCRingV153.protocolName, "op": "embed", "requestId": requestID.uuidString, "token": token,
     "model": "encoder", "texts": texts]
  }

  private func release(_ requestID: UUID, sequence: UInt64, slot: Int) -> [String: Any] {
    ["protocol": TensorIPCRingV153.protocolName, "op": "release", "requestId": requestID.uuidString,
     "sequence": String(sequence), "slot": slot]
  }

  private func connect(_ path: String) throws -> Int32 {
    let descriptor = Darwin.socket(AF_UNIX, SOCK_STREAM, 0)
    guard descriptor >= 0 else { throw CoreFailure(code: "test", message: "socket failed") }
    TensorIPCRingV153.configure(descriptor, timeout: 10)
    var address = sockaddr_un()
    address.sun_family = sa_family_t(AF_UNIX)
    address.sun_len = UInt8(MemoryLayout<sockaddr_un>.size)
    let bytes = Array(path.utf8)
    withUnsafeMutableBytes(of: &address.sun_path) { raw in
      for (index, byte) in bytes.enumerated() { raw[index] = byte }
      raw[bytes.count] = 0
    }
    let connected = withUnsafePointer(to: &address) { pointer in
      pointer.withMemoryRebound(to: sockaddr.self, capacity: 1) {
        Darwin.connect(descriptor, $0, socklen_t(MemoryLayout<sockaddr_un>.size))
      }
    }
    guard connected == 0 else {
      close(descriptor)
      throw CoreFailure(code: "test", message: "connect failed")
    }
    return descriptor
  }

  private func sendFrame(_ descriptor: Int32, _ value: [String: Any]) throws {
    try writeAll(descriptor, try JSONSerialization.data(withJSONObject: value, options: [.sortedKeys]) + Data([0x0a]))
  }

  private func writeAll(_ descriptor: Int32, _ data: Data) throws {
    var offset = 0
    while offset < data.count {
      let written = data.withUnsafeBytes {
        Darwin.write(descriptor, $0.baseAddress!.advanced(by: offset), data.count - offset)
      }
      guard written > 0 else { throw CoreFailure(code: "test", message: "write failed") }
      offset += written
    }
  }

  private func readFrame(_ descriptor: Int32) throws -> [String: Any]? {
    var data = Data()
    var byte: UInt8 = 0
    while data.count <= TensorIPCRingV153.maxFrameBytes {
      let count = Darwin.read(descriptor, &byte, 1)
      if count == 0 { return nil }
      guard count > 0 else {
        if errno == EINTR { continue }
        if errno == ECONNRESET { return nil }
        throw CoreFailure(code: "test", message: "read failed (\(errno))")
      }
      if byte == 0x0a { return try XCTUnwrap(JSONSerialization.jsonObject(with: data) as? [String: Any]) }
      data.append(byte)
    }
    throw CoreFailure(code: "test", message: "frame too large")
  }
}

/// A read-only view of the ring file, as the Host maps it.
private final class RingMap {
  private let base: UnsafeMutableRawPointer
  private let descriptor: Int32

  init(path: String) throws {
    descriptor = open(path, O_RDONLY | O_CLOEXEC)
    guard descriptor >= 0, let mapped = mmap(nil, TensorIPCRingV153.ringBytes, PROT_READ, MAP_SHARED, descriptor, 0),
      mapped != MAP_FAILED
    else { throw CoreFailure(code: "test", message: "map failed") }
    base = mapped
  }

  deinit {
    munmap(base, TensorIPCRingV153.ringBytes)
    close(descriptor)
  }

  private func control(_ slot: Int) -> UnsafeMutableRawPointer {
    base.advanced(by: TensorIPCRingV153.slotHeaderBase + slot * TensorIPCRingV153.slotHeaderBytes)
  }

  func state(_ slot: Int) -> UInt32 { UInt32(littleEndian: control(slot).load(as: UInt32.self)) }
  func rows(_ slot: Int) -> UInt32 { UInt32(littleEndian: control(slot).load(fromByteOffset: 4, as: UInt32.self)) }
  func dimensions(_ slot: Int) -> UInt32 { UInt32(littleEndian: control(slot).load(fromByteOffset: 8, as: UInt32.self)) }
  func sequence(_ slot: Int) -> UInt64 { UInt64(littleEndian: control(slot).load(fromByteOffset: 16, as: UInt64.self)) }

  func requestID(_ slot: Int) -> UUID? {
    let bytes = (0..<16).map { control(slot).load(fromByteOffset: 24 + $0, as: UInt8.self) }
    guard bytes.contains(where: { $0 != 0 }) else { return nil }
    return UUID(uuid: (bytes[0], bytes[1], bytes[2], bytes[3], bytes[4], bytes[5], bytes[6], bytes[7], bytes[8], bytes[9],
      bytes[10], bytes[11], bytes[12], bytes[13], bytes[14], bytes[15]))
  }

  func values(_ slot: Int, count: Int) -> [Float] {
    let data = base.advanced(by: TensorIPCRingV153.headerBytes + slot * TensorIPCRingV153.slotBytes)
    return (0..<count).map { Float(bitPattern: UInt32(littleEndian: data.load(fromByteOffset: $0 * 4, as: UInt32.self))) }
  }
}

private actor TensorIPCTestResponder: LocalEmbeddingResponding {
  private(set) var callCount = 0

  func configuredEmbeddingModel() async -> String? { "encoder" }
  func embeddingModelIdentifiers() async -> [String] { ["encoder"] }

  func embed(model: String, inputs: [String]) async throws -> (LocalEmbeddingCompletion, LocalEmbeddingDescriptor) {
    callCount += 1
    let rows: [[Double]] = [[0.25, -0.5, 0.75], [0.125, 0.5, -0.875]]
    let vectors = inputs.indices.map { rows[$0 % rows.count] }
    return (
      LocalEmbeddingCompletion(model: model, vectors: vectors, promptTokens: 9),
      LocalEmbeddingDescriptor(id: model, label: "Test encoder", dimensions: 3)
    )
  }
}
