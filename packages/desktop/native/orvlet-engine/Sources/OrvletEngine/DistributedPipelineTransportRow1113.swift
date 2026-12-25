// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import Network

/// The messages a coordinator and a worker exchange over one TLS PSK link (the TLS 1.2 PSK suite)
/// (specs/orvlet-engine-distributed-pipeline-v153-row-1113.md, "Wire protocol"). Every message
/// is `u32 header length | JSON header | u32 payload length | payload`; only `activation` and
/// `output` carry a payload, and it is raw activation storage, never text.
struct DistributedPipelineEnvelope: Codable, Sendable, Equatable {
  static let protocolVersion = 1
  static let maximumHeaderBytes = 256 * 1024

  enum Kind: String, Codable, Sendable {
    case hello, ack, generationBegin, activation, output, generationEnd, released, cancel, error
  }

  struct Hello: Codable, Sendable, Equatable {
    let protocolVersion: Int
    let clusterID: String
    let modelDigest: String
    let plan: DistributedPipelinePlan
    let workerNodeID: String
    /// Row 1278: the placement generation this plan belongs to (absent before recovery existed).
    var placementGeneration: UInt64? = nil
  }

  struct Ack: Codable, Sendable, Equatable {
    let nodeID: String
    let rank: Int
    let modelDigest: String
    let planDigest: String
    let firstLayer: Int
    let endLayerExclusive: Int
    let loadedWeightBytes: UInt64
    let loadSeconds: Double
    /// Row 1278: echoes the hello's placement generation, binding readiness to it.
    var placementGeneration: UInt64? = nil
  }

  struct Released: Codable, Sendable, Equatable {
    let generationID: String
    let activationsAdmitted: UInt64
    let peakMemoryBytes: Int
  }

  let kind: Kind
  var hello: Hello? = nil
  var ack: Ack? = nil
  var generationID: String? = nil
  var frame: DistributedActivationFrame.Header? = nil
  var released: Released? = nil
  var error: String? = nil

  enum Failure: Error, Equatable {
    case malformed
    case headerTooLarge
    case payloadTooLarge
    case unexpectedPayload
  }

  static func encode(_ envelope: Self, payload: Data = Data()) throws -> Data {
    let encoder = JSONEncoder()
    encoder.outputFormatting = [.sortedKeys, .withoutEscapingSlashes]
    let header = try encoder.encode(envelope)
    guard header.count <= maximumHeaderBytes else { throw Failure.headerTooLarge }
    guard UInt64(payload.count) <= DistributedActivationFrame.maximumPayloadBytes else { throw Failure.payloadTooLarge }
    if !payload.isEmpty {
      guard envelope.kind == .activation || envelope.kind == .output, let frame = envelope.frame,
        frame.payloadByteCount == UInt64(payload.count) else { throw Failure.unexpectedPayload }
    }
    var data = Data()
    var headerLength = UInt32(header.count).littleEndian
    data.append(Data(bytes: &headerLength, count: 4))
    data.append(header)
    var payloadLength = UInt32(payload.count).littleEndian
    data.append(Data(bytes: &payloadLength, count: 4))
    data.append(payload)
    return data
  }

  static func decodeHeader(_ data: Data) throws -> Self {
    guard data.count <= maximumHeaderBytes, let envelope = try? JSONDecoder().decode(Self.self, from: data) else {
      throw Failure.malformed
    }
    return envelope
  }

  /// The activation an `activation` or `output` message carries, validated against its bounds.
  func activationFrame(payload: Data) throws -> DistributedActivationFrame {
    guard kind == .activation || kind == .output, let frame else { throw Failure.malformed }
    let value = DistributedActivationFrame(header: frame, payload: payload)
    try value.validate()
    return value
  }
}

extension DistributedPipelinePlan {
  /// The last rank's output travels back to the coordinator, addressed to the sink rank
  /// `assignments.count`; it must carry the last assignment's layer range.
  func validatesOutput(_ header: DistributedActivationFrame.Header) -> Bool {
    guard header.modelDigest == modelDigest, header.planDigest == planDigest,
      header.fromRank == assignments.count - 1, header.toRank == assignments.count else { return false }
    let last = assignments[assignments.count - 1]
    return header.firstLayer == last.firstLayer && header.endLayerExclusive == last.endLayerExclusive
  }

  func rank(of nodeID: String) -> Int? { assignments.firstIndex { $0.nodeID == nodeID } }
}

/// One authenticated, length-framed link. Every receive is bounded by a deadline so a silent peer
/// fails the generation instead of holding the coordinator.
final class DistributedPipelineLink: @unchecked Sendable {
  static let queue = DispatchQueue(label: "orvlet.engine.distributed-pipeline.link")

  enum Failure: Error, Equatable {
    case timeout
    case closed(String)
    case tooLarge
  }

  let connection: NWConnection
  private let lock = NSLock()
  private var closed = false

  init(connection: NWConnection) { self.connection = connection }

  /// Dials a peer with the cluster credential. Only loopback and private IPv4 hosts are allowed.
  static func connect(host: String, port: UInt16, credential: DistributedInferenceTLSPSK, timeoutSeconds: Double) async throws -> DistributedPipelineLink {
    guard let address = IPv4Address(host), host == "127.0.0.1" || DistributedInferenceNode.isAllowedLocalIPv4(host),
      let nwPort = NWEndpoint.Port(rawValue: port) else {
      throw CoreFailure(code: "invalid_input", message: "A pipeline peer must be a loopback, private or Tailscale IPv4 host and port.")
    }
    let parameters = DistributedInferenceTLSPSKV153Row1197.parameters(using: credential)
    let connection = NWConnection(to: .hostPort(host: .ipv4(address), port: nwPort), using: parameters)
    let link = DistributedPipelineLink(connection: connection)
    try await link.waitReady(timeoutSeconds: timeoutSeconds)
    return link
  }

  func waitReady(timeoutSeconds: Double) async throws {
    try await withDeadline(seconds: timeoutSeconds) {
      try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Void, Error>) in
        let once = DistributedPipelineOnce()
        self.connection.stateUpdateHandler = { state in
          switch state {
          case .ready:
            self.connection.stateUpdateHandler = nil
            if once.claim() { continuation.resume() }
          case .failed(let error):
            if once.claim() { continuation.resume(throwing: Failure.closed(error.localizedDescription)) }
          case .cancelled:
            if once.claim() { continuation.resume(throwing: Failure.closed("cancelled")) }
          case .waiting(let error):
            // Waiting means the peer is unreachable now; there is no automatic retry.
            self.connection.cancel()
            if once.claim() { continuation.resume(throwing: Failure.closed(error.localizedDescription)) }
          default: break
          }
        }
        self.connection.start(queue: Self.queue)
      }
    }
  }

  func send(_ envelope: DistributedPipelineEnvelope, payload: Data = Data(), timeoutSeconds: Double) async throws {
    let data = try DistributedPipelineEnvelope.encode(envelope, payload: payload)
    try await withDeadline(seconds: timeoutSeconds) {
      try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Void, Error>) in
        self.connection.send(content: data, completion: .contentProcessed { error in
          if let error { continuation.resume(throwing: Failure.closed(error.localizedDescription)) } else { continuation.resume() }
        })
      }
    }
  }

  func receive(timeoutSeconds: Double) async throws -> (envelope: DistributedPipelineEnvelope, payload: Data) {
    try await withDeadline(seconds: timeoutSeconds) {
      let headerLength = try await self.readLength()
      guard headerLength > 0, headerLength <= DistributedPipelineEnvelope.maximumHeaderBytes else { throw Failure.tooLarge }
      let envelope = try DistributedPipelineEnvelope.decodeHeader(try await self.read(exactly: headerLength))
      let payloadLength = try await self.readLength()
      guard UInt64(payloadLength) <= DistributedActivationFrame.maximumPayloadBytes else { throw Failure.tooLarge }
      // Bound before allocation: the header must declare exactly this payload.
      if payloadLength > 0 {
        guard envelope.kind == .activation || envelope.kind == .output,
          envelope.frame?.payloadByteCount == UInt64(payloadLength) else { throw DistributedPipelineEnvelope.Failure.unexpectedPayload }
      }
      let payload = payloadLength == 0 ? Data() : try await self.read(exactly: payloadLength)
      return (envelope, payload)
    }
  }

  func close() {
    let first = lock.withLock { () -> Bool in
      defer { closed = true }
      return !closed
    }
    guard first else { return }
    connection.stateUpdateHandler = nil
    connection.cancel()
  }

  private func readLength() async throws -> Int {
    let bytes = try await read(exactly: 4)
    return Int(bytes.withUnsafeBytes { UInt32(littleEndian: $0.loadUnaligned(as: UInt32.self)) })
  }

  private func read(exactly count: Int) async throws -> Data {
    try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Data, Error>) in
      connection.receive(minimumIncompleteLength: count, maximumLength: count) { content, _, isComplete, error in
        if let content, content.count == count {
          continuation.resume(returning: content)
        } else if let error {
          continuation.resume(throwing: Failure.closed(error.localizedDescription))
        } else {
          continuation.resume(throwing: Failure.closed(isComplete ? "peer closed the link" : "short read"))
        }
      }
    }
  }

  private func withDeadline<T: Sendable>(seconds: Double, _ body: @escaping @Sendable () async throws -> T) async throws -> T {
    try await withThrowingTaskGroup(of: T.self) { group in
      group.addTask { try await body() }
      group.addTask {
        try await Task.sleep(nanoseconds: UInt64(max(0.001, seconds) * 1_000_000_000))
        throw Failure.timeout
      }
      defer { group.cancelAll() }
      return try await group.next()!
    }
  }
}

/// A single-use latch for continuation handlers that may be called more than once.
final class DistributedPipelineOnce: @unchecked Sendable {
  private let lock = NSLock()
  private var claimed = false
  func claim() -> Bool {
    lock.withLock {
      defer { claimed = true }
      return !claimed
    }
  }
}

/// Reads the cluster credential from a user-provided file (64 lowercase hex characters) so the key
/// never appears in process arguments or logs.
enum DistributedPipelineCredentialFile {
  static func read(path: String, identity: String) throws -> DistributedInferenceTLSPSK {
    let raw = try String(contentsOfFile: path, encoding: .utf8).trimmingCharacters(in: .whitespacesAndNewlines)
    return try DistributedInferenceTLSPSK(identity: identity, keyHex: raw)
  }
}
