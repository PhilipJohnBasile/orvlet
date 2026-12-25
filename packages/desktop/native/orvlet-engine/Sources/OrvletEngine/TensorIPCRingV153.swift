// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import CryptoKit
import Darwin
import Foundation

/// Host-to-engine tensor transport for the selected embedding service
/// (specs/orvlet-engine-tensor-ipc-row-1191.md). A private Unix socket carries small JSON control
/// frames; embedding vectors are written once into a shared, file-backed ring of fixed slots that the
/// Host reads directly. Model ownership and memory admission stay in `EngineModelHost`.
///
/// A slot is owned by exactly one request from reservation until the Host acknowledges its copy
/// (`release`), the connection ends, or the release deadline passes; it is zeroed before reuse and
/// carries the request's sequence number and id, so a stale reader can never be handed another
/// request's data.
final class TensorIPCRingV153: @unchecked Sendable {
  static let protocolName = "orvlet.tensor-ipc.v1"
  static let headerBytes = 4096
  static let slotCount = 4
  static let maxRows = 64
  static let maxDimensions = 4096
  static let slotBytes = maxRows * maxDimensions * MemoryLayout<Float>.size
  static let ringBytes = headerBytes + slotCount * slotBytes
  static let maxFrameBytes = 512 * 1024
  static let slotHeaderBase = 64
  static let slotHeaderBytes = 64
  static let directoryPrefix = "ovt-"

  /// Bounds that keep a slow, stuck or dead Host from holding the engine's resources.
  struct Limits: Sendable {
    /// Each read or write of a control frame, and the wait for the Host's release acknowledgement.
    var frameTimeout: TimeInterval = 10
    /// How long a request waits for a free slot before it is refused as busy (backpressure).
    var slotWait: TimeInterval = 30
    /// Connections served at once; more are refused as busy.
    var maxConnections = 16
    /// The embedding itself.
    var embedTimeout: TimeInterval = 120
  }

  let directoryPath: String
  let socketPath: String
  let ringPath: String
  let generation: String

  private let token: String
  private let responder: any LocalEmbeddingResponding
  private let limits: Limits
  private let lock = NSLock()
  private let mappingLock = NSLock()
  private let condition = NSCondition()
  private let handlers = DispatchGroup()
  private var listener: Int32 = -1
  private var ringFD: Int32 = -1
  private var memory: UnsafeMutableRawPointer?
  private var source: DispatchSourceRead?
  private var stopped = false
  private var activeConnections: Set<Int32> = []
  private var occupiedSlots = Array(repeating: false, count: slotCount)
  private var nextSlot = 0
  private var nextSequence: UInt64 = 1

  init(port: Int, token: String, responder: any LocalEmbeddingResponding, limits: Limits = Limits(),
    directoryRoot: String = "/tmp") throws {
    guard (1...65_535).contains(port), token.utf8.count == 64,
      token.utf8.allSatisfy({ (48...57).contains($0) || (97...102).contains($0) })
    else {
      throw CoreFailure(code: "invalid_input", message: "The engine tensor transport could not be configured.")
    }
    self.token = token
    self.responder = responder
    self.limits = limits
    generation = Self.generation(for: token)
    directoryPath = "\(directoryRoot)/\(Self.directoryPrefix)\(getuid())-\(port)-\(generation)"
    socketPath = directoryPath + "/tensor.sock"
    ringPath = directoryPath + "/tensor.ring"

    guard socketPath.utf8.count < MemoryLayout.size(ofValue: sockaddr_un().sun_path) else {
      throw CoreFailure(code: "invalid_input", message: "The engine tensor socket path is too long.")
    }
    do {
      try createPrivateRing()
      try createListener()
    } catch {
      cleanupFiles()
      throw error
    }
  }

  /// The ring generation the Host derives too: the first 16 bytes of SHA-256(token), as hex.
  static func generation(for token: String) -> String {
    String(SHA256.hash(data: Data(token.utf8)).map { String(format: "%02x", $0) }.joined().prefix(32))
  }

  func start() {
    let descriptor = lock.withLock { listener }
    guard descriptor >= 0 else { return }
    let readSource = DispatchSource.makeReadSource(
      fileDescriptor: descriptor, queue: DispatchQueue(label: "orvlet.tensor-ipc.accept"))
    readSource.setEventHandler { [weak self] in self?.acceptOne() }
    readSource.setCancelHandler {}
    lock.withLock { source = readSource }
    readSource.resume()
  }

  /// Stop accepting, close connected clients, and remove only this engine's private directory.
  func stop() {
    let (ownedListener, clients, readSource) = lock.withLock {
      () -> (Int32, [Int32], DispatchSourceRead?) in
      guard !stopped else { return (-1, [], nil) }
      stopped = true
      let result = (listener, Array(activeConnections), source)
      listener = -1
      source = nil
      return result
    }
    condition.lock()
    condition.broadcast()
    condition.unlock()
    readSource?.cancel()
    if ownedListener >= 0 {
      shutdown(ownedListener, SHUT_RDWR)
      close(ownedListener)
    }
    for client in clients { shutdown(client, SHUT_RDWR) }
    let handlersStopped = handlers.wait(timeout: .now() + 0.4) == .success
    cleanupFiles(unmapMemory: handlersStopped)
  }

  deinit { stop() }

  /// Removes ring directories of this user's engines that are no longer running (an engine that was
  /// killed cannot remove its own). Only directories this user owns, with the ring's name and mode,
  /// are touched; symbolic links are never followed.
  @discardableResult
  static func removeStaleDirectories(root: String = "/tmp") -> Int {
    let prefix = "\(directoryPrefix)\(getuid())-"
    guard let names = try? FileManager.default.contentsOfDirectory(atPath: root) else { return 0 }
    var removed = 0
    for name in names where name.hasPrefix(prefix) {
      let path = "\(root)/\(name)"
      var status = stat()
      guard lstat(path, &status) == 0, (status.st_mode & S_IFMT) == S_IFDIR, status.st_uid == getuid(),
        (status.st_mode & 0o777) == 0o700
      else { continue }
      guard let text = try? String(contentsOfFile: path + "/owner", encoding: .utf8),
        let pid = pid_t(text.trimmingCharacters(in: .whitespacesAndNewlines)), pid > 0
      else { continue }
      if kill(pid, 0) == 0 || errno != ESRCH { continue }
      for file in ["tensor.sock", "tensor.ring", "owner"] { unlink(path + "/" + file) }
      if rmdir(path) == 0 { removed += 1 }
    }
    return removed
  }

  // MARK: - Setup

  private func createPrivateRing() throws {
    guard mkdir(directoryPath, mode_t(0o700)) == 0 else {
      throw CoreFailure(
        code: "unavailable_capability", message: "The engine tensor transport directory is already in use or unavailable.")
    }
    guard chmod(directoryPath, mode_t(0o700)) == 0 else {
      throw CoreFailure(code: "unavailable_capability", message: "The engine tensor transport directory permissions could not be set.")
    }
    let owner = open(directoryPath + "/owner", O_WRONLY | O_CREAT | O_EXCL | O_CLOEXEC | O_NOFOLLOW, mode_t(0o600))
    guard owner >= 0 else {
      throw CoreFailure(code: "unavailable_capability", message: "The engine tensor transport owner record could not be created.")
    }
    let pid = Array("\(getpid())\n".utf8)
    let written = pid.withUnsafeBytes { Darwin.write(owner, $0.baseAddress, $0.count) }
    close(owner)
    guard written == pid.count else {
      throw CoreFailure(code: "unavailable_capability", message: "The engine tensor transport owner record could not be written.")
    }
    let descriptor = open(ringPath, O_RDWR | O_CREAT | O_EXCL | O_CLOEXEC | O_NOFOLLOW, mode_t(0o600))
    guard descriptor >= 0 else {
      throw CoreFailure(code: "unavailable_capability", message: "The engine tensor ring could not be created.")
    }
    ringFD = descriptor
    guard ftruncate(descriptor, off_t(Self.ringBytes)) == 0, fchmod(descriptor, mode_t(0o600)) == 0,
      let mapped = mmap(nil, Self.ringBytes, PROT_READ | PROT_WRITE, MAP_SHARED, descriptor, 0),
      mapped != MAP_FAILED
    else {
      throw CoreFailure(code: "unavailable_capability", message: "The engine tensor ring could not be mapped.")
    }
    memory = mapped
    memset(mapped, 0, Self.ringBytes)
    let raw = mapped.assumingMemoryBound(to: UInt8.self)
    let magic: [UInt8] = [0x4f, 0x56, 0x54, 0x52, 0x4e, 0x47, 0x31, 0x00]
    for (index, byte) in magic.enumerated() { raw[index] = byte }
    storeUInt32(1, at: 8)
    storeUInt32(UInt32(Self.slotCount), at: 12)
    storeUInt32(UInt32(Self.maxRows), at: 16)
    storeUInt32(UInt32(Self.maxDimensions), at: 20)
    let digest = Array(SHA256.hash(data: Data(token.utf8)).prefix(16))
    for (index, byte) in digest.enumerated() { raw[24 + index] = byte }
  }

  private func createListener() throws {
    let descriptor = socket(AF_UNIX, SOCK_STREAM, 0)
    guard descriptor >= 0 else {
      throw CoreFailure(code: "unavailable_capability", message: "The engine tensor socket could not be created.")
    }
    _ = fcntl(descriptor, F_SETFD, FD_CLOEXEC)
    var address = sockaddr_un()
    address.sun_family = sa_family_t(AF_UNIX)
    address.sun_len = UInt8(MemoryLayout<sockaddr_un>.size)
    let pathBytes = Array(socketPath.utf8)
    withUnsafeMutableBytes(of: &address.sun_path) { raw in
      for (index, byte) in pathBytes.enumerated() { raw[index] = byte }
      raw[pathBytes.count] = 0
    }
    let bound = withUnsafePointer(to: &address) { pointer in
      pointer.withMemoryRebound(to: sockaddr.self, capacity: 1) {
        Darwin.bind(descriptor, $0, socklen_t(MemoryLayout<sockaddr_un>.size))
      }
    }
    guard bound == 0, chmod(socketPath, mode_t(0o600)) == 0, listen(descriptor, 16) == 0 else {
      close(descriptor)
      throw CoreFailure(code: "unavailable_capability", message: "The engine tensor socket could not listen privately.")
    }
    listener = descriptor
  }

  // MARK: - Connections

  private func acceptOne() {
    let current = lock.withLock { stopped ? -1 : listener }
    guard current >= 0 else { return }
    var address = sockaddr()
    var length = socklen_t(MemoryLayout<sockaddr>.size)
    let client = accept(current, &address, &length)
    guard client >= 0 else { return }
    _ = fcntl(client, F_SETFD, FD_CLOEXEC)
    Self.configure(client, timeout: limits.frameTimeout)
    let accepted = lock.withLock { () -> Bool in
      guard !stopped, activeConnections.count < limits.maxConnections else { return false }
      activeConnections.insert(client)
      handlers.enter()
      return true
    }
    guard accepted else {
      sendError(client, requestID: nil, code: "busy", "The engine is serving the most tensor connections it allows; try again.")
      close(client)
      return
    }
    DispatchQueue.global(qos: .userInitiated).async { [weak self] in
      defer {
        let shouldUnmap =
          self?.lock.withLock { () -> Bool in
            self?.activeConnections.remove(client)
            return self?.stopped == true && self?.activeConnections.isEmpty == true
          } ?? false
        close(client)
        if shouldUnmap { self?.unmapRing() }
        self?.handlers.leave()
      }
      self?.serve(client)
    }
  }

  /// No SIGPIPE on a closed peer, and bounded reads and writes so a stalled peer cannot hold a slot.
  static func configure(_ descriptor: Int32, timeout: TimeInterval) {
    var on: Int32 = 1
    _ = setsockopt(descriptor, SOL_SOCKET, SO_NOSIGPIPE, &on, socklen_t(MemoryLayout<Int32>.size))
    var value = timeval(tv_sec: Int(timeout), tv_usec: Int32((timeout - floor(timeout)) * 1_000_000))
    _ = setsockopt(descriptor, SOL_SOCKET, SO_RCVTIMEO, &value, socklen_t(MemoryLayout<timeval>.size))
    _ = setsockopt(descriptor, SOL_SOCKET, SO_SNDTIMEO, &value, socklen_t(MemoryLayout<timeval>.size))
  }

  private func serve(_ client: Int32) {
    var reader = TensorIPCRingLineReaderV153()
    do {
      guard let first = try reader.readLine(from: client),
        let request = try? JSONSerialization.jsonObject(with: first) as? [String: Any]
      else {
        // A partial frame that never completed, or a peer that went away.
        return
      }
      guard validRequest(request), constantTimeEqual(request["token"] as? String ?? "", token),
        let requestID = request["requestId"] as? String, let uuid = UUID(uuidString: requestID),
        let model = request["model"] as? String, let texts = request["texts"] as? [String]
      else {
        sendError(client, requestID: request["requestId"] as? String, code: "unauthorized",
          "The tensor request was not authorized or valid.")
        return
      }
      do { try LocalEmbeddingRequest.validateInputs(texts) } catch {
        sendError(client, requestID: requestID, code: "invalid_request", LocalModelServer.message(for: error))
        return
      }
      let completion: LocalEmbeddingCompletion
      do { completion = try embedding(model: model, texts: texts) } catch {
        sendError(client, requestID: requestID, code: "embedding_failed", LocalModelServer.message(for: error))
        return
      }
      guard completion.model == model, completion.vectors.count == texts.count,
        let dimensions = completion.vectors.first?.count,
        (1...Self.maxDimensions).contains(dimensions),
        completion.vectors.allSatisfy({ row in
          row.count == dimensions && row.allSatisfy { $0.isFinite && Float($0).isFinite }
        })
      else {
        sendError(client, requestID: requestID, code: "protocol", "The embedding worker returned an invalid tensor shape.")
        return
      }
      guard let reservation = reserveSlot() else {
        sendError(client, requestID: requestID, code: "busy", "Every tensor slot stayed in use; try again.")
        return
      }
      let usedBytes = completion.vectors.count * dimensions * MemoryLayout<Float>.size
      defer { releaseSlot(reservation.slot, usedBytes: usedBytes) }
      try write(completion, dimensions: dimensions, slot: reservation.slot, sequence: reservation.sequence, requestID: uuid)
      var frame: [String: Any] = [
        "protocol": Self.protocolName, "op": "tensor", "requestId": requestID,
        "model": model, "sequence": String(reservation.sequence), "slot": reservation.slot,
        "rows": completion.vectors.count, "dimensions": dimensions,
        "promptTokens": completion.promptTokens,
      ]
      if let identity = completion.identity { frame["embeddingIdentity"] = identity }
      try writeFrame(client, frame)
      // The slot stays this request's until the Host acknowledges its copy, hangs up, or the
      // release deadline (the socket's receive timeout) passes.
      guard let line = try reader.readLine(from: client),
        let ack = try? JSONSerialization.jsonObject(with: line) as? [String: Any],
        ack["protocol"] as? String == Self.protocolName, ack["op"] as? String == "release",
        ack["requestId"] as? String == requestID,
        ack["sequence"] as? String == String(reservation.sequence),
        (ack["slot"] as? Int) == reservation.slot
      else { return }
      try writeFrame(client, [
        "protocol": Self.protocolName, "op": "released", "requestId": requestID,
        "sequence": String(reservation.sequence), "slot": reservation.slot,
      ])
    } catch {
      // A frame over the limit, a read that timed out, or a closed peer. The deferred release has
      // freed or will free any slot; the error frame is best effort.
      sendError(client, requestID: nil, code: "protocol", LocalModelServer.message(for: error))
    }
  }

  private func validRequest(_ value: [String: Any]) -> Bool {
    guard Set(value.keys).isSubset(of: ["protocol", "op", "requestId", "token", "model", "texts"]),
      value["protocol"] as? String == Self.protocolName, value["op"] as? String == "embed",
      let token = value["token"] as? String, token.utf8.count == 64,
      token.utf8.allSatisfy({ (48...57).contains($0) || (97...102).contains($0) }),
      let model = value["model"] as? String, !model.isEmpty, model.utf8.count <= 2048,
      let texts = value["texts"] as? [String], (1...Self.maxRows).contains(texts.count),
      texts.allSatisfy({ !$0.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }),
      texts.reduce(0, { $0 + $1.utf8.count }) <= 65_536
    else { return false }
    return true
  }

  private func embedding(model: String, texts: [String]) throws -> LocalEmbeddingCompletion {
    let semaphore = DispatchSemaphore(value: 0)
    nonisolated(unsafe) var result: Result<LocalEmbeddingCompletion, Error>?
    let task = Task {
      defer { semaphore.signal() }
      do {
        let embedded = try await responder.embed(model: model, inputs: texts)
        result = .success(embedded.0)
      } catch { result = .failure(error) }
    }
    if semaphore.wait(timeout: .now() + limits.embedTimeout) == .timedOut {
      task.cancel()
      throw CoreFailure(code: "timeout", message: "The local engine embedding request timed out.")
    }
    return try result?.get()
      ?? { throw CoreFailure(code: "protocol", message: "The embedding worker returned no result.") }()
  }

  // MARK: - Slots

  /// A free slot and a fresh sequence number, or nil when none frees up within the slot wait.
  private func reserveSlot() -> (slot: Int, sequence: UInt64)? {
    let deadline = Date().addingTimeInterval(limits.slotWait)
    condition.lock()
    defer { condition.unlock() }
    while !lock.withLock({ stopped }) {
      for offset in 0..<Self.slotCount {
        let slot = (nextSlot + offset) % Self.slotCount
        guard !occupiedSlots[slot] else { continue }
        guard nextSequence < UInt64.max else { return nil }
        occupiedSlots[slot] = true
        nextSlot = (slot + 1) % Self.slotCount
        let sequence = nextSequence
        nextSequence += 1
        return (slot, sequence)
      }
      guard condition.wait(until: deadline) else { return nil }
    }
    return nil
  }

  /// Zeroes the slot's header and the bytes it held before the slot can be reserved again.
  private func releaseSlot(_ slot: Int, usedBytes: Int) {
    condition.lock()
    mappingLock.withLock {
      if let memory {
        memset(memory.advanced(by: Self.slotHeaderBase + slot * Self.slotHeaderBytes), 0, Self.slotHeaderBytes)
        memset(memory.advanced(by: Self.headerBytes + slot * Self.slotBytes), 0, min(usedBytes, Self.slotBytes))
      }
    }
    occupiedSlots[slot] = false
    condition.broadcast()
    condition.unlock()
  }

  /// Slot header: state (0 free, 1 writing, 2 ready), rows, dimensions, byte count, sequence and the
  /// request id's 16 bytes. Data follows in the slot as little-endian Float32 rows.
  private func write(
    _ completion: LocalEmbeddingCompletion, dimensions: Int, slot: Int, sequence: UInt64, requestID: UUID
  ) throws {
    try mappingLock.withLock {
      guard let memory else {
        throw CoreFailure(code: "unavailable_capability", message: "The engine tensor ring is closed.")
      }
      let controlOffset = Self.slotHeaderBase + slot * Self.slotHeaderBytes
      memory.storeBytes(of: UInt32(1).littleEndian, toByteOffset: controlOffset, as: UInt32.self)
      memory.storeBytes(of: UInt32(completion.vectors.count).littleEndian, toByteOffset: controlOffset + 4, as: UInt32.self)
      memory.storeBytes(of: UInt32(dimensions).littleEndian, toByteOffset: controlOffset + 8, as: UInt32.self)
      memory.storeBytes(
        of: UInt32(completion.vectors.count * dimensions * MemoryLayout<Float>.size).littleEndian,
        toByteOffset: controlOffset + 12, as: UInt32.self)
      memory.storeBytes(of: sequence.littleEndian, toByteOffset: controlOffset + 16, as: UInt64.self)
      withUnsafeBytes(of: requestID.uuid) { bytes in
        for (index, byte) in bytes.enumerated() {
          memory.storeBytes(of: byte, toByteOffset: controlOffset + 24 + index, as: UInt8.self)
        }
      }
      let data = memory.advanced(by: Self.headerBytes + slot * Self.slotBytes).assumingMemoryBound(to: UInt32.self)
      for (rowIndex, row) in completion.vectors.enumerated() {
        for (columnIndex, value) in row.enumerated() {
          data[rowIndex * dimensions + columnIndex] = Float(value).bitPattern.littleEndian
        }
      }
      // Publish the slot only after its data is complete.
      OSMemoryBarrier()
      memory.storeBytes(of: UInt32(2).littleEndian, toByteOffset: controlOffset, as: UInt32.self)
    }
  }

  private func storeUInt32(_ value: UInt32, at offset: Int) {
    guard let memory else { return }
    memory.storeBytes(of: value.littleEndian, toByteOffset: offset, as: UInt32.self)
  }

  // MARK: - Frames

  private func writeFrame(_ descriptor: Int32, _ value: [String: Any]) throws {
    let data = try JSONSerialization.data(withJSONObject: value, options: [.sortedKeys]) + Data([0x0a])
    guard data.count <= Self.maxFrameBytes else {
      throw CoreFailure(code: "protocol", message: "The tensor response exceeded its frame limit.")
    }
    var offset = 0
    while offset < data.count {
      let written = data.withUnsafeBytes {
        Darwin.write(descriptor, $0.baseAddress!.advanced(by: offset), data.count - offset)
      }
      if written < 0 && errno == EINTR { continue }
      guard written > 0 else {
        throw CoreFailure(code: "protocol", message: "The tensor response could not be sent.")
      }
      offset += written
    }
  }

  private func sendError(_ descriptor: Int32, requestID: String?, code: String, _ message: String) {
    try? writeFrame(descriptor, [
      "protocol": Self.protocolName, "op": "error", "requestId": requestID ?? "", "code": code,
      "message": String(message.prefix(1024)),
    ])
  }

  private func cleanupFiles(unmapMemory: Bool = true) {
    let readSource = lock.withLock { () -> DispatchSourceRead? in
      defer { source = nil }
      return source
    }
    readSource?.cancel()
    if unmapMemory { unmapRing() }
    if ringFD >= 0 {
      close(ringFD)
      ringFD = -1
    }
    let ownedListener = lock.withLock { () -> Int32 in
      defer { listener = -1 }
      return listener
    }
    if ownedListener >= 0 {
      shutdown(ownedListener, SHUT_RDWR)
      close(ownedListener)
    }
    for file in ["tensor.sock", "tensor.ring", "owner"] { unlink(directoryPath + "/" + file) }
    rmdir(directoryPath)
  }

  private func unmapRing() {
    mappingLock.withLock {
      if let memory {
        munmap(memory, Self.ringBytes)
        self.memory = nil
      }
    }
  }

  private func constantTimeEqual(_ lhs: String, _ rhs: String) -> Bool {
    let left = Array(lhs.utf8)
    let right = Array(rhs.utf8)
    var difference = UInt64(left.count ^ right.count)
    for index in 0..<max(left.count, right.count) {
      difference |= UInt64(
        (index < left.count ? left[index] : 0) ^ (index < right.count ? right[index] : 0))
    }
    return difference == 0
  }
}

/// Reads newline-terminated control frames of at most `maxFrameBytes`. A read that times out or
/// fails ends the connection.
struct TensorIPCRingLineReaderV153 {
  private var buffer = Data()

  mutating func readLine(from descriptor: Int32) throws -> Data? {
    var chunk = [UInt8](repeating: 0, count: 4096)
    while true {
      if let newline = buffer.firstIndex(of: 0x0a) {
        guard newline - buffer.startIndex <= TensorIPCRingV153.maxFrameBytes else {
          throw CoreFailure(code: "protocol", message: "A tensor request exceeded its frame limit.")
        }
        let line = Data(buffer[..<newline])
        buffer.removeSubrange(buffer.startIndex...newline)
        return line
      }
      guard buffer.count <= TensorIPCRingV153.maxFrameBytes else {
        throw CoreFailure(code: "protocol", message: "A tensor request exceeded its frame limit.")
      }
      let count = Darwin.read(descriptor, &chunk, chunk.count)
      if count == 0 { return nil }
      if count < 0 && errno == EINTR { continue }
      guard count > 0 else {
        throw CoreFailure(code: "protocol", message: "The tensor request could not be read in time.")
      }
      buffer.append(contentsOf: chunk[..<count])
    }
  }
}
