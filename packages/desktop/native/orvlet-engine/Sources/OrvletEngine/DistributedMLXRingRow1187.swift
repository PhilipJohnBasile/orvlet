// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import CryptoKit
import Darwin
import Dispatch
import Foundation
import MLX
import MLXLMCommon
import Network
import Security

/// Row 1187: MLX ring collectives between explicitly configured Engine processes over an
/// authenticated channel (specs/orvlet-engine-distributed-thunderbolt-v153-row-1187.md).
///
/// The pinned MLX runtime's TCP ring backend never crosses the network in the clear. Each rank's
/// raw ring socket binds to 127.0.0.1 only; the only network-facing listener is a TLS 1.2 PSK
/// (AES-256-GCM) ingress that admits exactly one authenticated stream from the rank's left
/// neighbour and carries it to the raw socket. The rank dials its right neighbour through a
/// loopback egress that carries the stream over TLS PSK. After MLX forms the group, every rank
/// proves possession of the pairing key over the ring itself (fresh nonces, HMAC-SHA256 over the
/// configuration digest), so a local process that raced onto a raw loopback socket cannot take a
/// rank's place. No prompt, tensor or key is logged.
enum DistributedMLXRingRow1187 {
  static let protocolVersion = 2
  static let applicationProtocol = "orvlet-mlx-ring-v1"
  /// The default backend. Row 2399 adds JACCL as an explicit alternative; a group file that omits
  /// `backend` stays on the authenticated TLS ring.
  static let backend = "ring"
  static let jaccl = "jaccl"
  static let channel = "tls1.2-psk-aes-256-gcm+hmac-sha256-binding"
  static let jacclChannel = "jaccl-rdma+hmac-sha256-binding"
  static let rankRange = 2...8
  static let queue = DispatchQueue(label: "orvlet.engine.mlx-ring.tunnel", attributes: .concurrent)

  /// TLS parameters for both tunnel ends; same suite as the row 1197 cluster tunnel, its own ALPN.
  static func tlsParameters(_ credential: DistributedInferenceTLSPSK) -> NWParameters {
    let tls = NWProtocolTLS.Options()
    sec_protocol_options_set_min_tls_protocol_version(tls.securityProtocolOptions, .TLSv12)
    sec_protocol_options_set_max_tls_protocol_version(tls.securityProtocolOptions, .TLSv12)
    sec_protocol_options_append_tls_ciphersuite(tls.securityProtocolOptions,
      tls_ciphersuite_t(rawValue: UInt16(TLS_PSK_WITH_AES_256_GCM_SHA384))!)
    sec_protocol_options_add_pre_shared_key(tls.securityProtocolOptions,
      ringDispatchData(credential.key), ringDispatchData(Data(credential.identity.utf8)))
    applicationProtocol.withCString { sec_protocol_options_add_tls_application_protocol(tls.securityProtocolOptions, $0) }
    let tcp = NWProtocolTCP.Options()
    tcp.noDelay = true
    let parameters = NWParameters(tls: tls, tcp: tcp)
    parameters.allowLocalEndpointReuse = false
    return parameters
  }

  /// A free 127.0.0.1 port for the raw ring socket. The port is released before MLX binds it.
  static func freeLoopbackPort() throws -> UInt16 {
    let descriptor = socket(AF_INET, SOCK_STREAM, 0)
    guard descriptor >= 0 else { throw CoreFailure(code: "busy_service", message: "No socket for the ring port.") }
    defer { close(descriptor) }
    var address = sockaddr_in()
    address.sin_len = UInt8(MemoryLayout<sockaddr_in>.size)
    address.sin_family = sa_family_t(AF_INET)
    address.sin_addr.s_addr = inet_addr("127.0.0.1")
    address.sin_port = 0
    let bound = withUnsafePointer(to: &address) {
      $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { bind(descriptor, $0, socklen_t(MemoryLayout<sockaddr_in>.size)) }
    }
    guard bound == 0 else { throw CoreFailure(code: "busy_service", message: "Could not reserve a loopback ring port.") }
    var length = socklen_t(MemoryLayout<sockaddr_in>.size)
    let named = withUnsafeMutablePointer(to: &address) {
      $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { getsockname(descriptor, $0, &length) }
    }
    guard named == 0 else { throw CoreFailure(code: "busy_service", message: "Could not read the loopback ring port.") }
    return UInt16(bigEndian: address.sin_port)
  }

  static func hex(_ data: some Sequence<UInt8>) -> String { data.map { String(format: "%02x", $0) }.joined() }

  /// `<ipv4>:<port>`; the coordinator carries JACCL's TCP side channel, not model traffic.
  static func splitCoordinator(_ value: String) -> (host: String, port: Int)? {
    let parts = value.split(separator: ":", maxSplits: 1, omittingEmptySubsequences: false)
    guard parts.count == 2, let port = Int(parts[1]), DistributedInferenceTunnelV153Row1197.validPort(port) else { return nil }
    return (String(parts[0]), port)
  }

  /// The JACCL device file is the user's connectivity matrix: one row per rank, one entry per
  /// destination rank, each a device name, a list of names, or null for the diagonal. It is read
  /// here only to bound its size and prove the rank count matches; MLX reads it again at join time.
  static func checkJACCLDevicesFile(path: String, rankCount: Int) throws {
    var info = stat()
    guard lstat(path, &info) == 0, info.st_mode & S_IFMT == S_IFREG else {
      throw CoreFailure(code: "invalid_input", message: "The JACCL devices file must be a regular file.")
    }
    guard info.st_size <= 64 * 1024 else {
      throw CoreFailure(code: "invalid_input", message: "The JACCL devices file is too large.")
    }
    let data: Data
    do { data = try Data(contentsOf: URL(fileURLWithPath: path)) } catch {
      throw CoreFailure(code: "invalid_input", message: "The JACCL devices file could not be read.")
    }
    guard let matrix = (try? JSONSerialization.jsonObject(with: data)) as? [Any], matrix.count == rankCount else {
      throw CoreFailure(code: "invalid_input",
        message: "The JACCL devices file must list exactly one row per rank (\(rankCount)).")
    }
    for row in matrix {
      guard let entries = row as? [Any], entries.count == rankCount else {
        throw CoreFailure(code: "invalid_input", message: "The JACCL devices file must be a square rank matrix.")
      }
      for entry in entries {
        guard entry is String || entry is NSNull || (entry as? [Any])?.allSatisfy({ $0 is String }) == true else {
          throw CoreFailure(code: "invalid_input",
            message: "Each JACCL matrix entry must be a device name, a list of names, or null.")
        }
      }
    }
  }

  static func randomBytes(_ count: Int) throws -> [UInt8] {
    var bytes = [UInt8](repeating: 0, count: count)
    guard SecRandomCopyBytes(kSecRandomDefault, count, &bytes) == errSecSuccess else {
      throw CoreFailure(code: "resource_exhausted", message: "The system random generator failed.")
    }
    return bytes
  }
}

private func ringDispatchData(_ bytes: Data) -> dispatch_data_t {
  bytes.withUnsafeBytes { (buffer: UnsafeRawBufferPointer) in DispatchData(bytes: buffer) } as dispatch_data_t
}

/// The user's explicit group configuration: a stable rank order and one direct TLS endpoint per
/// rank. Discovery never produces this value; it is read from a file the user wrote.
struct DistributedMLXRingConfiguration: Codable, Sendable, Equatable {
  struct Endpoint: Codable, Sendable, Equatable {
    let host: String
    let port: Int
  }

  /// JACCL's own inputs: the user's Thunderbolt RDMA device-connectivity file and the TCP
  /// coordinator address the ranks use for the side channel. Both are written by the person; no
  /// discovery and no network change happens here.
  struct JACCL: Codable, Sendable, Equatable {
    let devicesFile: String
    let coordinator: String
    /// Ask JACCL for its ring topology instead of the full mesh when true.
    var preferRing: Bool?
  }

  let groupID: String
  let ranks: [Endpoint]
  /// 127.0.0.1 endpoints form a one-Mac ring of separate processes. Off unless written explicitly.
  var allowLoopback: Bool?
  /// "ring" (the default) or "jaccl". A group that omits it stays on the row-1187 ring.
  var backend: String? = nil
  /// Present only for `"backend": "jaccl"`.
  var jaccl: JACCL? = nil

  var backendName: String { backend ?? DistributedMLXRingRow1187.backend }
  var isJACCL: Bool { backendName == DistributedMLXRingRow1187.jaccl }
  var channel: String { isJACCL ? DistributedMLXRingRow1187.jacclChannel : DistributedMLXRingRow1187.channel }
  var mlxBackend: MLXDistributed.Backend { isJACCL ? .jaccl : .ring }

  static func load(path: String, backend: String? = nil, jacclDevices: String? = nil,
    jacclCoordinator: String? = nil) throws -> Self {
    let data: Data
    do { data = try Data(contentsOf: URL(fileURLWithPath: path)) } catch {
      throw CoreFailure(code: "invalid_input", message: "The ring group file could not be read.")
    }
    guard data.count <= 64 * 1024 else { throw CoreFailure(code: "invalid_input", message: "The ring group file is too large.") }
    var value: Self
    do { value = try JSONDecoder().decode(Self.self, from: data) } catch {
      throw CoreFailure(code: "invalid_input", message: "The ring group file is not a valid group configuration.")
    }
    if let backend { value.backend = backend }
    if jacclDevices != nil || jacclCoordinator != nil {
      let devices = jacclDevices ?? value.jaccl?.devicesFile
      let coordinator = jacclCoordinator ?? value.jaccl?.coordinator
      guard let devices, let coordinator else {
        throw CoreFailure(code: "invalid_input",
          message: "JACCL needs both the devices file and the coordinator address (--jaccl-devices and --jaccl-coordinator).")
      }
      if value.backend == nil { value.backend = DistributedMLXRingRow1187.jaccl }
      guard value.isJACCL else {
        throw CoreFailure(code: "invalid_input", message: "The JACCL options need \"backend\": \"jaccl\".")
      }
      value.jaccl = JACCL(devicesFile: devices, coordinator: coordinator, preferRing: value.jaccl?.preferRing)
    }
    try value.validate()
    return value
  }

  func validate() throws {
    guard (1...128).contains(groupID.utf8.count), groupID.utf8.allSatisfy({ byte in
      (48...57).contains(byte) || (65...90).contains(byte) || (97...122).contains(byte) || byte == 45 || byte == 95 || byte == 46
    }) else { throw CoreFailure(code: "invalid_input", message: "groupID must be 1 to 128 letters, digits, '.', '-' or '_'.") }
    guard backendName == DistributedMLXRingRow1187.backend || backendName == DistributedMLXRingRow1187.jaccl else {
      throw CoreFailure(code: "invalid_input", message: "backend must be \"ring\" or \"jaccl\".")
    }
    guard DistributedMLXRingRow1187.rankRange.contains(ranks.count) else {
      throw CoreFailure(code: "invalid_input", message: "A ring group has 2 to 8 ranks.")
    }
    for endpoint in ranks {
      let loopback = endpoint.host == "127.0.0.1"
      guard loopback ? allowLoopback == true : DistributedInferenceNode.isAllowedLocalIPv4(endpoint.host) else {
        throw CoreFailure(code: "invalid_input", message: loopback
          ? "127.0.0.1 ranks need \"allowLoopback\": true (one-Mac ring)."
          : "Every rank needs a private, link-local or Tailscale IPv4 address.")
      }
      guard DistributedInferenceTunnelV153Row1197.validPort(endpoint.port) else {
        throw CoreFailure(code: "invalid_input", message: "Ring ports must be from 1024 to 65535.")
      }
    }
    guard Set(ranks.map { "\($0.host):\($0.port)" }).count == ranks.count else {
      throw CoreFailure(code: "invalid_input", message: "Every rank needs its own endpoint.")
    }
    if isJACCL {
      guard let jaccl else {
        throw CoreFailure(code: "invalid_input",
          message: "A jaccl group needs \"jaccl\": {\"devicesFile\": ..., \"coordinator\": \"host:port\"}.")
      }
      try DistributedMLXRingRow1187.checkJACCLDevicesFile(path: jaccl.devicesFile, rankCount: ranks.count)
      guard let (host, port) = DistributedMLXRingRow1187.splitCoordinator(jaccl.coordinator) else {
        throw CoreFailure(code: "invalid_input", message: "The JACCL coordinator must be <ipv4>:<port> with a port of 1024 or more.")
      }
      if host == "127.0.0.1" {
        guard allowLoopback == true else {
          throw CoreFailure(code: "invalid_input", message: "A loopback JACCL coordinator needs \"allowLoopback\": true.")
        }
      } else if !DistributedInferenceNode.isAllowedLocalIPv4(host) {
        throw CoreFailure(code: "invalid_input", message: "The JACCL coordinator needs a private, link-local or Tailscale IPv4 address.")
      }
      _ = port
    }
  }

  /// Canonical digest of the whole configuration; every rank must hold the same one.
  var digest: String {
    var text = "v\(DistributedMLXRingRow1187.protocolVersion)|\(groupID)|\(allowLoopback == true ? 1 : 0)|backend=\(backendName)"
    if let jaccl {
      text += "|jaccl=\(jaccl.devicesFile)|\(jaccl.coordinator)|\(jaccl.preferRing == true ? 1 : 0)"
    }
    for (rank, endpoint) in ranks.enumerated() { text += "|\(rank)=\(endpoint.host):\(endpoint.port)" }
    return DistributedMLXRingRow1187.hex(SHA256.hash(data: Data(text.utf8)))
  }

  func right(of rank: Int) -> Int { (rank + 1) % ranks.count }
  func left(of rank: Int) -> Int { (rank + ranks.count - 1) % ranks.count }
}

/// Separate keys for the TLS tunnel and for the in-ring binding proof, derived from the one
/// pairing secret with HKDF-SHA256. The secret itself is never used directly.
struct DistributedMLXRingKeys: Sendable {
  let tls: DistributedInferenceTLSPSK
  let binding: SymmetricKey

  init(pairing: DistributedInferenceTLSPSK, groupID: String) throws {
    let input = SymmetricKey(data: pairing.key)
    let salt = Data("orvlet-mlx-ring-row1187|\(groupID)".utf8)
    let tlsKey = HKDF<SHA256>.deriveKey(inputKeyMaterial: input, salt: salt, info: Data("tls-psk-v1".utf8), outputByteCount: 32)
    binding = HKDF<SHA256>.deriveKey(inputKeyMaterial: input, salt: salt, info: Data("ring-binding-v1".utf8), outputByteCount: 32)
    let tlsHex = tlsKey.withUnsafeBytes { DistributedMLXRingRow1187.hex($0) }
    tls = try DistributedInferenceTLSPSK(identity: "mlx-ring.\(groupID)", keyHex: tlsHex)
  }
}

/// The pairing secret file: a regular file owned by this user with no group or other permission
/// bits (mode 0600 or stricter), holding 64 lowercase hexadecimal characters. Its content is never
/// logged or echoed; failures name the file's problem, not its bytes.
enum DistributedMLXRingSecretFile {
  static let maximumBytes = 256

  static func read(path: String, identity: String) throws -> DistributedInferenceTLSPSK {
    try checkOwnerOnly(path: path)
    return try DistributedPipelineCredentialFile.read(path: path, identity: identity)
  }

  static func checkOwnerOnly(path: String) throws {
    var info = stat()
    guard lstat(path, &info) == 0 else {
      throw CoreFailure(code: "invalid_input", message: "The pairing secret file could not be read.")
    }
    guard info.st_mode & S_IFMT == S_IFREG else {
      throw CoreFailure(code: "invalid_input", message: "The pairing secret must be a regular file, not a link or folder.")
    }
    guard info.st_uid == getuid() else {
      throw CoreFailure(code: "invalid_input", message: "The pairing secret file must belong to this user.")
    }
    guard info.st_mode & 0o077 == 0 else {
      throw CoreFailure(code: "invalid_input", message: "The pairing secret file must be readable by its owner only (chmod 600).")
    }
    guard info.st_size <= maximumBytes else {
      throw CoreFailure(code: "invalid_input", message: "The pairing secret file is too large.")
    }
  }
}

/// Carries bytes both ways between the raw ring socket and the TLS stream, counting in-flight
/// sends so a finishing rank can wait until its last collective bytes left this process.
final class DistributedMLXRingRelay: @unchecked Sendable {
  private let first: NWConnection
  private let second: NWConnection
  private let lock = NSLock()
  private var ended = false
  private var pending = 0
  private var lastActivity = Date()

  init(_ first: NWConnection, _ second: NWConnection) {
    self.first = first
    self.second = second
  }

  func start() {
    pump(from: first, to: second)
    pump(from: second, to: first)
  }

  /// True once either side closed or failed; the tunnel never reopens.
  var hasEnded: Bool { lock.withLock { ended } }

  /// True when nothing is in flight and nothing moved for `quietSeconds`.
  func isQuiet(_ quietSeconds: Double) -> Bool {
    lock.withLock { ended || pending == 0 && Date().timeIntervalSince(lastActivity) >= quietSeconds }
  }

  func end() {
    let shouldEnd = lock.withLock { () -> Bool in defer { ended = true }; return !ended }
    guard shouldEnd else { return }
    first.cancel()
    second.cancel()
  }

  private func pump(from source: NWConnection, to sink: NWConnection) {
    source.receive(minimumIncompleteLength: 1, maximumLength: DistributedInferenceTunnelV153Row1197.maximumChunkBytes) {
      [weak self] data, _, complete, error in
      guard let self else { return }
      if let data, !data.isEmpty {
        lock.withLock { pending += 1; lastActivity = Date() }
        sink.send(content: data, completion: .contentProcessed { [weak self] sendError in
          guard let self else { return }
          lock.withLock { pending -= 1; lastActivity = Date() }
          if sendError != nil { end(); return }
          if complete { end() } else { pump(from: source, to: sink) }
        })
        return
      }
      if complete || error != nil { end(); return }
      pump(from: source, to: sink)
    }
  }
}

/// Network-facing end of one rank: a TLS PSK listener on the rank's configured endpoint that admits
/// exactly one authenticated stream (the left neighbour's) and carries it to the raw ring socket on
/// 127.0.0.1. The raw socket may not be listening yet, so the inner dial retries until the deadline.
final class DistributedMLXRingIngress: @unchecked Sendable {
  private let credential: DistributedInferenceTLSPSK
  private let host: String
  private let port: UInt16
  private let rawPort: UInt16
  private let deadline: Date
  private let lock = NSLock()
  private var listener: NWListener?
  private var admitted = false
  private var relay: DistributedMLXRingRelay?
  private var refused = 0
  var refusedConnections: Int { lock.withLock { refused } }

  init(credential: DistributedInferenceTLSPSK, host: String, port: UInt16, rawPort: UInt16, deadline: Date) {
    self.credential = credential
    self.host = host
    self.port = port
    self.rawPort = rawPort
    self.deadline = deadline
  }

  func start() throws {
    guard let address = IPv4Address(host) else { throw CoreFailure(code: "invalid_input", message: "\(host) is not IPv4.") }
    let parameters = DistributedMLXRingRow1187.tlsParameters(credential)
    parameters.requiredLocalEndpoint = .hostPort(host: .ipv4(address), port: NWEndpoint.Port(rawValue: port)!)
    let candidate: NWListener
    do { candidate = try NWListener(using: parameters) } catch {
      throw CoreFailure(code: "busy_service", message: "The ring listener could not be created.")
    }
    candidate.newConnectionHandler = { [weak self] connection in self?.accept(connection) }
    lock.withLock { listener = candidate }
    _ = try DistributedInferenceTunnelV153Row1197.startListener(candidate)
  }

  func stop() {
    let (current, active) = lock.withLock { () -> (NWListener?, DistributedMLXRingRelay?) in
      defer { listener = nil; relay = nil }
      return (listener, relay)
    }
    current?.cancel()
    active?.end()
  }

  private func accept(_ connection: NWConnection) {
    let first = lock.withLock { () -> Bool in
      guard !admitted else { refused += 1; return false }
      admitted = true
      return true
    }
    guard first else { connection.cancel(); return }
    let settled = LANTLSHandshake()
    DistributedMLXRingRow1187.queue.asyncAfter(deadline: .now() + DistributedInferenceTunnelV153Row1197.readySeconds) { [weak self] in
      guard settled.finish() else { return }
      connection.cancel()
      self?.reopen()
    }
    connection.stateUpdateHandler = { [weak self] state in
      switch state {
      case .ready:
        guard settled.finish() else { connection.cancel(); return }
        connection.stateUpdateHandler = nil
        self?.dialRaw(for: connection)
      case .failed, .cancelled:
        // A failed handshake (wrong key) frees the single admission for the real neighbour.
        if settled.finish() { self?.reopen() }
        connection.cancel()
      default: break
      }
    }
    connection.start(queue: DistributedMLXRingRow1187.queue)
  }

  var activeRelay: DistributedMLXRingRelay? { lock.withLock { relay } }

  private func reopen() { lock.withLock { if relay == nil { admitted = false } } }

  private func dialRaw(for tls: NWConnection) {
    let raw = NWConnection(host: "127.0.0.1", port: NWEndpoint.Port(rawValue: rawPort)!, using: .tcp)
    raw.stateUpdateHandler = { [weak self] state in
      guard let self else { raw.cancel(); tls.cancel(); return }
      switch state {
      case .ready:
        raw.stateUpdateHandler = nil
        let relay = DistributedMLXRingRelay(tls, raw)
        lock.withLock { self.relay = relay }
        relay.start()
      case .waiting, .failed:
        raw.stateUpdateHandler = nil
        raw.cancel()
        if Date() < deadline {
          DistributedMLXRingRow1187.queue.asyncAfter(deadline: .now() + 0.1) { [weak self] in self?.dialRaw(for: tls) }
        } else { tls.cancel() }
      default: break
      }
    }
    raw.start(queue: DistributedMLXRingRow1187.queue)
  }
}

/// Loopback end of one rank: MLX dials this 127.0.0.1 port for its right neighbour; the stream is
/// carried to that neighbour's ingress over TLS PSK. Exactly one loopback stream is admitted. A
/// neighbour that is not listening yet is redialled until the deadline; a failed TLS handshake
/// (wrong key) is final and ends the loopback stream without forwarding a byte.
final class DistributedMLXRingEgress: @unchecked Sendable {
  private let credential: DistributedInferenceTLSPSK
  private let remoteHost: String
  private let remotePort: UInt16
  private let deadline: Date
  private let lock = NSLock()
  private var listener: NWListener?
  private var admitted = false
  private var relay: DistributedMLXRingRelay?
  private var authenticationFailedValue = false
  var authenticationFailed: Bool { lock.withLock { authenticationFailedValue } }

  init(credential: DistributedInferenceTLSPSK, remoteHost: String, remotePort: UInt16, deadline: Date) {
    self.credential = credential
    self.remoteHost = remoteHost
    self.remotePort = remotePort
    self.deadline = deadline
  }

  /// Binds 127.0.0.1 on a kernel-chosen port and returns it.
  func start() throws -> UInt16 {
    let parameters = NWParameters.tcp
    parameters.requiredLocalEndpoint = .hostPort(host: .ipv4(.loopback), port: .any)
    let candidate: NWListener
    do { candidate = try NWListener(using: parameters) } catch {
      throw CoreFailure(code: "busy_service", message: "The ring egress could not be created.")
    }
    candidate.newConnectionHandler = { [weak self] connection in self?.accept(connection) }
    lock.withLock { listener = candidate }
    return try DistributedInferenceTunnelV153Row1197.startListener(candidate)
  }

  func stop() {
    let (current, active) = lock.withLock { () -> (NWListener?, DistributedMLXRingRelay?) in
      defer { listener = nil; relay = nil }
      return (listener, relay)
    }
    current?.cancel()
    active?.end()
  }

  var activeRelay: DistributedMLXRingRelay? { lock.withLock { relay } }

  private func accept(_ local: NWConnection) {
    guard case .hostPort(let host, _) = local.endpoint, host == .ipv4(.loopback) else { local.cancel(); return }
    let first = lock.withLock { () -> Bool in defer { admitted = true }; return !admitted }
    guard first else { local.cancel(); return }
    local.start(queue: DistributedMLXRingRow1187.queue)
    dial(local)
  }

  private func dial(_ local: NWConnection) {
    let remote = NWConnection(host: NWEndpoint.Host(remoteHost), port: NWEndpoint.Port(rawValue: remotePort)!,
      using: DistributedMLXRingRow1187.tlsParameters(credential))
    remote.stateUpdateHandler = { [weak self] state in
      guard let self else { remote.cancel(); local.cancel(); return }
      switch state {
      case .ready:
        remote.stateUpdateHandler = nil
        let relay = DistributedMLXRingRelay(local, remote)
        lock.withLock { self.relay = relay }
        relay.start()
      case .waiting(let error), .failed(let error):
        remote.stateUpdateHandler = nil
        remote.cancel()
        if case .tls = error {
          lock.withLock { authenticationFailedValue = true }
          local.cancel()
        } else if Date() < deadline {
          DistributedMLXRingRow1187.queue.asyncAfter(deadline: .now() + 0.2) { [weak self] in self?.dial(local) }
        } else { local.cancel() }
      default: break
      }
    }
    remote.start(queue: DistributedMLXRingRow1187.queue)
  }
}

/// A process-lifetime watchdog. MLX cannot cancel a blocked ring join or a collective whose peer
/// stopped answering, so an expired stage ends this process with a failure line; nothing that was
/// not completed by every rank is reported as distributed.
final class DistributedMLXRingWatchdog: @unchecked Sendable {
  private let lock = NSLock()
  private var generation = 0
  private let write: @Sendable (String) -> Void

  init(write: @escaping @Sendable (String) -> Void) { self.write = write }

  func arm(_ stage: String, seconds: Double) {
    let token = lock.withLock { () -> Int in generation += 1; return generation }
    DispatchQueue.global().asyncAfter(deadline: .now() + seconds) { [weak self] in
      guard let self, lock.withLock({ generation == token }) else { return }
      write(EngineMLXRingCommandRow1187.failureJSON(CoreFailure(code: "timeout",
        message: "The ring stage '\(stage)' did not finish within \(Int(seconds)) s; the run was aborted on this rank.")))
      _exit(75)
    }
  }

  func disarm() { lock.withLock { generation += 1 } }

  /// While MLX blocks in the join, a definite authentication failure ends the process at once
  /// instead of waiting for the join deadline.
  func failOnAuthentication(_ egress: DistributedMLXRingEgress) -> DispatchSourceTimer {
    let timer = DispatchSource.makeTimerSource(queue: .global())
    timer.schedule(deadline: .now() + 0.1, repeating: 0.1)
    timer.setEventHandler { [write] in
      guard egress.authenticationFailed else { return }
      write(EngineMLXRingCommandRow1187.failureJSON(CoreFailure(code: "peer_authentication_failed",
        message: "The right neighbour rejected this rank's pairing key; the group was not formed.")))
      _exit(77)
    }
    timer.resume()
    return timer
  }
}

/// One formed MLX group for this process. The default backend is row 1187's authenticated TLS ring;
/// row 2399 adds JACCL, which carries the collectives directly over Thunderbolt RDMA while the same
/// in-group HMAC binding proof still makes every rank prove the pairing secret.
final class DistributedMLXRingGroupRow1187: @unchecked Sendable {
  let configuration: DistributedMLXRingConfiguration
  let rank: Int
  let group: MLXDistributed.Group
  let formationSeconds: Double
  private let keys: DistributedMLXRingKeys
  private let ingress: DistributedMLXRingIngress?
  private let egress: DistributedMLXRingEgress?

  private init(configuration: DistributedMLXRingConfiguration, rank: Int, group: MLXDistributed.Group, formationSeconds: Double,
    keys: DistributedMLXRingKeys, ingress: DistributedMLXRingIngress?, egress: DistributedMLXRingEgress?) {
    self.configuration = configuration
    self.rank = rank
    self.group = group
    self.formationSeconds = formationSeconds
    self.keys = keys
    self.ingress = ingress
    self.egress = egress
  }

  var size: Int { configuration.ranks.count }
  var left: Int { configuration.left(of: rank) }
  var right: Int { configuration.right(of: rank) }
  var backend: String { configuration.backendName }
  var channel: String { configuration.channel }

  /// Forms the group strictly from the explicit configuration. MLX caches one group per process, so
  /// this runs once per Engine process. A join that does not complete before `timeoutSeconds` ends
  /// the process through the watchdog; there is no singleton fallback.
  static func form(configuration: DistributedMLXRingConfiguration, rank: Int, pairing: DistributedInferenceTLSPSK,
    timeoutSeconds: Double, watchdog: DistributedMLXRingWatchdog) throws -> DistributedMLXRingGroupRow1187 {
    try configuration.validate()
    guard configuration.ranks.indices.contains(rank) else {
      throw CoreFailure(code: "invalid_input", message: "--rank must be from 0 to \(configuration.ranks.count - 1).")
    }
    let backend = configuration.mlxBackend
    guard MLXDistributed.isAvailable(backend) else {
      throw CoreFailure(code: "unsupported", message: configuration.isJACCL
        ? "This MLX runtime or macOS version was not built with JACCL (RDMA over Thunderbolt 5). macOS 26.2 or later is required."
        : "This MLX runtime was built without the ring backend.")
    }
    let keys = try DistributedMLXRingKeys(pairing: pairing, groupID: configuration.groupID)
    let started = Date()
    let deadline = started.addingTimeInterval(timeoutSeconds)
    var ingress: DistributedMLXRingIngress?
    var egress: DistributedMLXRingEgress?
    var directory: URL?
    if configuration.isJACCL {
      guard let jaccl = configuration.jaccl else {
        throw CoreFailure(code: "invalid_input", message: "A jaccl group needs its devices file and coordinator.")
      }
      guard getenv("MLX_IBV_DEVICES") == nil, getenv("MLX_JACCL_COORDINATOR") == nil,
        getenv("MLX_RANK") == nil, getenv("MLX_JACCL_RING") == nil else {
        throw CoreFailure(code: "invalid_input",
          message: "MLX_IBV_DEVICES/MLX_JACCL_COORDINATOR/MLX_RANK/MLX_JACCL_RING are set by Orvlet only; unset them.")
      }
      setenv("MLX_IBV_DEVICES", jaccl.devicesFile, 1)
      setenv("MLX_JACCL_COORDINATOR", jaccl.coordinator, 1)
      setenv("MLX_RANK", String(rank), 1)
      if jaccl.preferRing == true { setenv("MLX_JACCL_RING", "1", 1) }
    } else {
      guard getenv("MLX_HOSTFILE") == nil, getenv("MLX_RANK") == nil else {
        throw CoreFailure(code: "invalid_input", message: "MLX_HOSTFILE/MLX_RANK are set by Orvlet only; unset them.")
      }
      let own = configuration.ranks[rank]
      let next = configuration.ranks[configuration.right(of: rank)]
      let rawPort = try DistributedMLXRingRow1187.freeLoopbackPort()
      let tunnel = DistributedMLXRingIngress(credential: keys.tls, host: own.host, port: UInt16(own.port), rawPort: rawPort,
        deadline: deadline)
      try tunnel.start()
      ingress = tunnel
      let outbound = DistributedMLXRingEgress(credential: keys.tls, remoteHost: next.host, remotePort: UInt16(next.port),
        deadline: deadline)
      let egressPort: UInt16
      do { egressPort = try outbound.start() } catch { tunnel.stop(); throw error }
      egress = outbound

      // This rank's hostfile: its own raw socket and the egress for its right neighbour. MLX dials no
      // other entry, which holds an unused placeholder.
      var entries = [[String]](repeating: ["127.0.0.1:9"], count: configuration.ranks.count)
      entries[rank] = ["127.0.0.1:\(rawPort)"]
      entries[configuration.right(of: rank)] = ["127.0.0.1:\(egressPort)"]
      let created = FileManager.default.temporaryDirectory.appendingPathComponent("orvlet-mlx-ring-\(UUID().uuidString)", isDirectory: true)
      try FileManager.default.createDirectory(at: created, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
      let hostfile = created.appendingPathComponent("hostfile.json")
      try JSONSerialization.data(withJSONObject: entries).write(to: hostfile, options: .atomic)
      setenv("MLX_HOSTFILE", hostfile.path, 1)
      setenv("MLX_RANK", String(rank), 1)
      directory = created
    }
    defer {
      if configuration.isJACCL {
        unsetenv("MLX_IBV_DEVICES")
        unsetenv("MLX_JACCL_COORDINATOR")
        unsetenv("MLX_RANK")
        unsetenv("MLX_JACCL_RING")
      } else {
        unsetenv("MLX_HOSTFILE")
        unsetenv("MLX_RANK")
      }
    }

    watchdog.arm("join", seconds: timeoutSeconds + 5)
    let authentication = egress.map { watchdog.failOnAuthentication($0) }
    defer { authentication?.cancel() }
    let group: MLXDistributed.Group
    do { group = try MLXDistributed.initialize(backend: backend, strict: true) } catch {
      watchdog.disarm()
      ingress?.stop()
      egress?.stop()
      if let directory { try? FileManager.default.removeItem(at: directory) }
      if egress?.authenticationFailed == true {
        throw CoreFailure(code: "peer_authentication_failed", message: "The right neighbour rejected this rank's pairing key.")
      }
      let name = configuration.isJACCL ? "JACCL" : "ring"
      throw CoreFailure(code: "group_join_failed", message: "The \(name) group could not be formed: \(describePipelineError(error))")
    }
    watchdog.disarm()
    if let directory { try? FileManager.default.removeItem(at: directory) }
    let formed = DistributedMLXRingGroupRow1187(configuration: configuration, rank: rank, group: group,
      formationSeconds: Date().timeIntervalSince(started), keys: keys, ingress: ingress, egress: egress)
    guard group.rank == rank, group.size == configuration.ranks.count else {
      formed.close()
      throw CoreFailure(code: "rank_mismatch", message: "MLX formed rank \(group.rank) of \(group.size), not rank \(rank) of \(configuration.ranks.count).")
    }
    watchdog.arm("binding", seconds: timeoutSeconds)
    defer { watchdog.disarm() }
    do { try formed.bind() } catch {
      formed.close()
      throw error
    }
    return formed
  }

  /// Ends the run: a last all_sum barrier (every rank finished every collective), then a short
  /// drain so this rank's final bytes leave the process before its tunnel ends are cancelled.
  func finish() throws {
    let barrier = MLXDistributed.allSum(MLXArray([Int32(1)]), group: group)
    try evaluate(barrier)
    guard barrier.asArray(Int32.self) == [Int32(size)] else {
      throw CoreFailure(code: "rank_mismatch", message: "The closing barrier did not count every rank.")
    }
    let relays = [ingress?.activeRelay, egress?.activeRelay].compactMap { $0 }
    let deadline = Date().addingTimeInterval(5)
    while Date() < deadline, !relays.allSatisfy({ $0.isQuiet(0.3) }) { usleep(50_000) }
  }

  func close() {
    ingress?.stop()
    egress?.stop()
  }

  /// True when either tunnel of this rank ended (its neighbour closed, died or the link dropped).
  /// A JACCL group carries no tunnel; a lost peer surfaces on the next collective.
  var linkEnded: Bool {
    guard !configuration.isJACCL else { return false }
    return [ingress?.activeRelay, egress?.activeRelay].contains { $0 == nil || $0!.hasEnded }
  }

  /// Evaluates collective results and converts a lost peer into a Swift error.
  func evaluate(_ arrays: MLXArray...) throws {
    do { try withError { try checkedEval(arrays) } } catch {
      throw CoreFailure(code: "peer_lost", message: Self.collectiveFailureMessage(describePipelineError(error)))
    }
  }

  /// MLX's text for a failed collective, without the source location it appends (a build path that
  /// must not reach an API client or a status line).
  static func collectiveFailureMessage(_ text: String) -> String {
    if text.contains("connection to a peer was lost") { return "A ring collective failed: the connection to a peer was lost." }
    if let range = text.range(of: " at /") { return "A ring collective failed: \(text[..<range.lowerBound])." }
    return "A ring collective failed: \(text)"
  }

  /// In-ring proof that every rank holds the pairing key for this exact configuration and session.
  private func bind() throws {
    let nonce = try DistributedMLXRingRow1187.randomBytes(32)
    let nonces = MLXDistributed.allGather(MLXArray(nonce), group: group)
    try evaluate(nonces)
    let allNonces = nonces.asArray(UInt8.self)
    guard allNonces.count == 32 * size, Array(allNonces[(32 * rank)..<(32 * rank + 32)]) == nonce else {
      throw CoreFailure(code: "peer_authentication_failed", message: "The ring nonce exchange was inconsistent.")
    }
    let transcript = Data("orvlet-mlx-ring-binding-v\(DistributedMLXRingRow1187.protocolVersion)|\(configuration.digest)|\(size)|".utf8)
      + Data(allNonces)
    func tag(_ rank: Int) -> [UInt8] {
      Array(HMAC<SHA256>.authenticationCode(for: transcript + Data("|rank=\(rank)".utf8), using: keys.binding))
    }
    let tags = MLXDistributed.allGather(MLXArray(tag(rank)), group: group)
    try evaluate(tags)
    let allTags = tags.asArray(UInt8.self)
    guard allTags.count == 32 * size else {
      throw CoreFailure(code: "peer_authentication_failed", message: "The ring binding proof was truncated.")
    }
    for peer in 0..<size where peer != rank {
      let expected = SymmetricKey(data: tag(peer))
      let received = Data(allTags[(32 * peer)..<(32 * peer + 32)])
      // Constant-time comparison through HMAC verification of a fixed message.
      let probe = Data("compare".utf8)
      guard HMAC<SHA256>.isValidAuthenticationCode(HMAC<SHA256>.authenticationCode(for: probe, using: SymmetricKey(data: received)),
        authenticating: probe, using: expected) else {
        throw CoreFailure(code: "peer_authentication_failed",
          message: "Rank \(peer) did not prove the pairing key for this group configuration.")
      }
    }
  }

  /// Every rank contributes a 32-byte digest; all must match or every rank aborts.
  func agree(_ digest: [UInt8], what: String) throws {
    precondition(digest.count == 32)
    let gathered = MLXDistributed.allGather(MLXArray(digest), group: group)
    try evaluate(gathered)
    let values = gathered.asArray(UInt8.self)
    for peer in 0..<size where Array(values[(32 * peer)..<(32 * peer + 32)]) != digest {
      throw CoreFailure(code: "config_mismatch", message: "Rank \(peer) holds a different \(what); the run was aborted on every rank.")
    }
  }
}

/// The two-process collective value check: every rank derives every rank's inputs
/// deterministically, so each process computes the single-process reference locally and compares
/// the collective results bit for bit.
enum DistributedMLXRingCollectiveCheckRow1187 {
  struct Operation: Codable, Sendable {
    let operation: String
    let dtype: String
    let elements: Int
    let bytes: Int
    let exact: Bool
    let seconds: Double
  }

  static func input(rank: Int, elements: Int, dtype: DType) -> MLXArray {
    // Quarter steps and bounded magnitudes are exactly representable in every checked dtype, so
    // sums are exact in any reduction order.
    let base = MLXArray(0..<Int32(elements)).asType(.float32)
    switch dtype {
    case .int32: return (MLXArray(0..<Int32(elements)) * Int32(rank + 1) - Int32(rank * 7)).asType(.int32)
    case .float16, .bfloat16:
      return (((base % 64) - 32) * 0.25 + Float(rank) * 0.5).asType(dtype)
    default: return (base * 0.25 + Float(rank) * 1000.5 - 512).asType(dtype)
    }
  }

  static func run(_ ring: DistributedMLXRingGroupRow1187, largeElements: Int) throws -> [Operation] {
    var results: [Operation] = []
    let size = ring.size
    func record(_ name: String, _ dtype: DType, _ elements: Int, _ actual: MLXArray, _ expected: MLXArray, _ started: Date) throws {
      try ring.evaluate(actual)
      let exact = actual.shape == expected.shape && actual.dtype == expected.dtype
        && arrayEqual(actual, expected, equalNAN: false).item(Bool.self)
      results.append(.init(operation: name, dtype: String(describing: dtype), elements: elements,
        bytes: actual.nbytes, exact: exact, seconds: Date().timeIntervalSince(started)))
    }
    for (dtype, elements) in [(DType.float32, 4096), (.int32, 4096), (.float16, 4096), (.bfloat16, 4096), (.float32, largeElements)] {
      let inputs = (0..<size).map { input(rank: $0, elements: elements, dtype: dtype) }
      let own = inputs[ring.rank]
      var started = Date()
      var expectedSum = inputs[0].asType(.float32)
      for other in inputs.dropFirst() { expectedSum = expectedSum + other.asType(.float32) }
      try record("all_sum", dtype, elements, MLXDistributed.allSum(own, group: ring.group), expectedSum.asType(dtype), started)
      started = Date()
      try record("all_gather", dtype, elements, MLXDistributed.allGather(own, group: ring.group),
        concatenated(inputs, axis: 0), started)
      started = Date()
      var expectedMax = inputs[0]
      var expectedMin = inputs[0]
      for other in inputs.dropFirst() {
        expectedMax = maximum(expectedMax, other)
        expectedMin = minimum(expectedMin, other)
      }
      try record("all_max", dtype, elements, MLXDistributed.allMax(own, group: ring.group), expectedMax, started)
      started = Date()
      try record("all_min", dtype, elements, MLXDistributed.allMin(own, group: ring.group), expectedMin, started)
      // Point to point around the ring: send own to the right, receive the left neighbour's.
      // Even ranks send first and odd ranks receive first, so no pair blocks on full buffers.
      started = Date()
      let received: MLXArray
      if ring.rank % 2 == 0 {
        try ring.evaluate(MLXDistributed.send(own, to: ring.right, group: ring.group))
        received = MLXDistributed.recv(own.shape, dtype: dtype, from: ring.left, group: ring.group)
        try ring.evaluate(received)
      } else {
        received = MLXDistributed.recv(own.shape, dtype: dtype, from: ring.left, group: ring.group)
        try ring.evaluate(received)
        try ring.evaluate(MLXDistributed.send(own, to: ring.right, group: ring.group))
      }
      try record("send_recv", dtype, elements, received, inputs[ring.left], started)
    }
    return results
  }
}

/// Pipeline generation for one supported model (Qwen3 dense, row 1113's stage modules) through
/// the authenticated ring: rank r holds only its contiguous layer range; rank 0 additionally holds
/// the embedding, final norm and head. Activations move with MLX `send`/`recv`; each step's
/// control word moves with `all_sum`; the model/placement agreement and per-rank evidence move
/// with `all_gather`. Every rank enters the same operations in the same order.
struct DistributedMLXRingGenerationRow1187 {
  struct Options: Sendable {
    let modelDirectory: URL
    var prompt: String?
    var maxTokens = 32
    var chat = false
    var reference = false
    var stepTimeoutSeconds: Double = 120
    /// Rank 0 evaluates its embedding, each layer and layer 0's parts one at a time for the first
    /// `DistributedMLXRingStageProfilerRow1187.profiledSteps` steps (first-decode stall diagnosis).
    var profileStage = false
    /// Each rank runs its own stage once over throwaway caches before the first collective step.
    var warmup = false
  }

  struct RankEvidence: Codable, Sendable {
    let rank: Int
    let firstLayer: Int
    let endLayerExclusive: Int
    let holdsEmbeddingAndHead: Bool
    let loadedWeightBytes: Int
    let peakMemoryBytes: Int
    let stepsServed: Int
  }

  struct Receipt: Codable, Sendable {
    let ok: Bool
    let role: String
    let groupID: String
    let configurationDigest: String
    let backend: String
    let channel: String
    let rank: Int
    let size: Int
    let formationSeconds: Double
    let bindingVerified: Bool
    let modelDigest: String
    let placementDigest: String
    let architecture: String
    var promptTokens: Int?
    var generatedTokens: [Int]?
    var text: String?
    var finishReason: String?
    var timeToFirstTokenSeconds: Double?
    var decodeTokensPerSecond: Double?
    /// Rank 0, per step: [stage compute, control all_sum, send, recv wait] in milliseconds.
    var stepMilliseconds: [[Double]]?
    /// With `--profile-stage`: names of the `stageProfileMilliseconds` columns.
    var stageProfileLabels: [String]?
    /// With `--profile-stage`: rank 0's stage compute for its first steps, one op group at a time.
    var stageProfileMilliseconds: [[Double]]?
    /// With `--warmup`: this rank's warm-up [prefill, decode, decode, head] in milliseconds.
    var warmupMilliseconds: [Double]?
    let steps: Int
    let activationBytesSent: Int
    let activationBytesReceived: Int
    var ranks: [RankEvidence]?
    var reference: DistributedPipelineCoordinatorRow1113.Receipt.Reference?
  }

  /// Control word broadcast by rank 0 each step with all_sum (other ranks contribute zeros).
  enum Control {
    static let stop: Int32 = 0
    static let forward: Int32 = 1
    /// `mlx-ring-serve` only: the turn ended; every rank drops its caches and reports its steps.
    static let endTurn: Int32 = 2
  }

  static func dtypeCode(_ dtype: DType) throws -> Int32 {
    switch dtype {
    case .float32: return 1
    case .float16: return 2
    case .bfloat16: return 3
    default: throw CoreFailure(code: "unsupported_model", message: "Unsupported activation dtype \(dtype).")
    }
  }

  static func dtype(code: Int32) throws -> DType {
    switch code {
    case 1: return .float32
    case 2: return .float16
    case 3: return .bfloat16
    default: throw CoreFailure(code: "config_mismatch", message: "Rank 0 sent an unknown activation dtype.")
    }
  }

  static func placement(layers: Int, size: Int) -> [(Int, Int)] {
    (0..<size).map { rank in (rank * layers / size, (rank + 1) * layers / size) }
  }

  /// Row 1197's memory-weighted layer plan (DistributedInferenceLayerPlan) over this group, from
  /// every rank's reported memory. Every rank computes the same plan from the same gathered values.
  static func plannerPlacement(configuration: DistributedMLXRingConfiguration, memory: [Int64], layers: Int) throws -> [(Int, Int)] {
    guard memory.count == configuration.ranks.count else {
      throw CoreFailure(code: "rank_mismatch", message: "The planner did not receive every rank's memory.")
    }
    let nodes = configuration.ranks.enumerated().map { index, endpoint in
      DistributedInferenceNode(id: "rank-\(index)", displayName: "Rank \(index)", address: endpoint.host, port: endpoint.port,
        availableMemoryBytes: UInt64(max(1, memory[index])))
    }
    let plan = try DistributedInferenceLayerPlan.make(nodes: nodes, layerCount: layers)
    return plan.allocations.map { ($0.firstLayer, $0.endLayer) }
  }

  let ring: DistributedMLXRingGroupRow1187
  let options: Options
  let watchdog: DistributedMLXRingWatchdog
  let write: @Sendable (String) -> Void

  func run() async throws -> Receipt {
    let rank = ring.rank
    let size = ring.size
    let configuration = try DistributedQwen3StageConfiguration.load(directory: options.modelDirectory)
    let manifest = try DistributedPipelineModelManifest.load(directory: options.modelDirectory, configuration: configuration)
    guard configuration.hiddenLayers >= size else {
      throw CoreFailure(code: "unsupported_model", message: "The model has fewer layers than ranks.")
    }
    let ranges = Self.placement(layers: configuration.hiddenLayers, size: size)
    var placementText = "row1187-pipeline-v1|\(manifest.digest)|\(size)"
    for (first, end) in ranges { placementText += "|\(first)-\(end)" }
    let placementDigest = DistributedMLXRingRow1187.hex(SHA256.hash(data: Data(placementText.utf8)))
    // Rank, model and placement agreement before any weight is read or prompt is tokenized.
    watchdog.arm("agreement", seconds: options.stepTimeoutSeconds)
    try ring.agree(Array(SHA256.hash(data: Data((ring.configuration.digest + "|" + placementText).utf8))),
      what: "model checkpoint or placement")
    watchdog.disarm()

    let (first, end) = ranges[rank]
    let stage = try DistributedQwen3Stage(configuration: configuration, firstLayer: first, endLayerExclusive: end, coordinator: rank == 0)
    let loadedBytes = try stage.loadWeights(manifest: manifest)
    write(Self.event(["event": "loaded", "rank": rank, "firstLayer": first, "endLayerExclusive": end,
      "loadedWeightBytes": Int(loadedBytes)]))
    var warmupMilliseconds: [Double]?
    if options.warmup {
      warmupMilliseconds = DistributedMLXRingStageWarmupRow1187.run(stage: stage, configuration: configuration)
      write(Self.event(["event": "warmup", "rank": rank, "milliseconds": warmupMilliseconds!]))
    }
    MLX.Memory.peakMemory = 0

    var receipt = Receipt(ok: true, role: rank == 0 ? "coordinator" : "stage", groupID: ring.configuration.groupID,
      configurationDigest: ring.configuration.digest, backend: ring.backend,
      channel: ring.channel, rank: rank, size: size, formationSeconds: ring.formationSeconds,
      bindingVerified: true, modelDigest: manifest.digest, placementDigest: placementDigest,
      architecture: DistributedQwen3StageConfiguration.supportedModelType, steps: 0, activationBytesSent: 0,
      activationBytesReceived: 0)
    receipt.warmupMilliseconds = warmupMilliseconds
    var caches = stage.newCaches()
    var steps = 0
    var sent = 0
    var received = 0
    var timings: [[Double]] = []
    var stageProfile: [[Double]] = []

    // Rank 0: tokenizer, prompt, sampling. Other ranks never see prompt text or tokens.
    var tokenizer: (any MLXLMCommon.Tokenizer)?
    var promptTokens: [Int] = []
    var eos = Set<Int>()
    if rank == 0 {
      guard let prompt = options.prompt else { throw CoreFailure(code: "invalid_input", message: "Rank 0 needs --prompt.") }
      let loaded = try await NativeMLXTokenizerLoader().load(from: options.modelDirectory)
      promptTokens = options.chat ? try loaded.applyChatTemplate(messages: [["role": "user", "content": prompt]])
        : loaded.encode(text: prompt)
      guard !promptTokens.isEmpty else { throw CoreFailure(code: "invalid_input", message: "The prompt tokenized to nothing.") }
      eos = Set([loaded.eosTokenId, loaded.unknownTokenId].compactMap { $0 })
      tokenizer = loaded
    } else if options.prompt != nil {
      throw CoreFailure(code: "invalid_input", message: "Only rank 0 takes a prompt.")
    }

    /// One collective control step; returns (continue, length, dtype) on every rank.
    func control(_ forward: Bool, length: Int, dtype: Int32) throws -> (Bool, Int, Int32) {
      let word: [Int32] = rank == 0 ? [forward ? Control.forward : Control.stop, Int32(length), dtype] : [0, 0, 0]
      let summed = MLXDistributed.allSum(MLXArray(word), group: ring.group)
      try ring.evaluate(summed)
      let values = summed.asArray(Int32.self)
      return (values[0] == Control.forward, Int(values[1]), values[2])
    }

    /// One pipeline pass around the ring. Rank 0 returns the last stage's hidden states.
    func pass(tokens: [Int]) throws -> MLXArray? {
      watchdog.arm("step \(steps + 1)", seconds: options.stepTimeoutSeconds)
      defer { watchdog.disarm() }
      if rank == 0 {
        var marks = [Date()]
        let hidden: MLXArray
        if options.profileStage, steps < DistributedMLXRingStageProfilerRow1187.profiledSteps {
          let (profiled, row) = DistributedMLXRingStageProfilerRow1187.forward(stage: stage, tokens: tokens, caches: caches)
          hidden = profiled
          stageProfile.append(row)
        } else {
          hidden = stage(stage.embed(MLXArray(tokens.map { Int32($0) })[.newAxis, .ellipsis]), caches: caches)
          eval(hidden)
        }
        marks.append(Date())
        let (_, _, _) = try control(true, length: tokens.count, dtype: try Self.dtypeCode(hidden.dtype))
        marks.append(Date())
        try ring.evaluate(MLXDistributed.send(hidden, to: ring.right, group: ring.group))
        marks.append(Date())
        sent += hidden.nbytes
        let back = MLXDistributed.recv(hidden.shape, dtype: hidden.dtype, from: ring.left, group: ring.group)
        try ring.evaluate(back)
        marks.append(Date())
        timings.append((1..<marks.count).map { marks[$0].timeIntervalSince(marks[$0 - 1]) * 1000 })
        received += back.nbytes
        steps += 1
        return back
      }
      return nil
    }

    if rank == 0 {
      let started = Date()
      var logitsByStep: [MLXArray] = []
      func sample(_ hidden: MLXArray) -> Int {
        let logits = stage.logits(hidden[0..., (-1)..., 0...])
        if options.reference { logitsByStep.append(logits[0, -1, 0...]) }
        return argMax(logits[0, -1, 0...]).item(Int.self)
      }
      var next = sample(try pass(tokens: promptTokens)!)
      let firstToken = Date().timeIntervalSince(started)
      var generated = [next]
      let decodeStarted = Date()
      while generated.count < options.maxTokens, !eos.contains(next) {
        next = sample(try pass(tokens: [next])!)
        generated.append(next)
      }
      let decodeSeconds = Date().timeIntervalSince(decodeStarted)
      watchdog.arm("stop", seconds: options.stepTimeoutSeconds)
      _ = try control(false, length: 0, dtype: 0)
      let evidence = try gatherEvidence(first: first, end: end, loadedBytes: Int(loadedBytes), steps: steps)
      watchdog.disarm()
      caches.removeAll()
      let decoded = generated.filter { !eos.contains($0) }
      receipt.promptTokens = promptTokens.count
      receipt.generatedTokens = generated
      receipt.text = tokenizer?.decode(tokenIds: decoded)
      receipt.finishReason = eos.contains(next) ? "stop" : "length"
      receipt.timeToFirstTokenSeconds = firstToken
      receipt.decodeTokensPerSecond = generated.count > 1 ? Double(generated.count - 1) / max(decodeSeconds, 1e-9) : 0
      receipt.ranks = evidence
      receipt.stepMilliseconds = timings
      if options.profileStage {
        receipt.stageProfileLabels = DistributedMLXRingStageProfilerRow1187.labels(layers: stage.layerCount)
        receipt.stageProfileMilliseconds = stageProfile
      }
      receipt = Receipt(copying: receipt, steps: steps, sent: sent, received: received)
      if options.reference {
        receipt.reference = try await DistributedPipelineCoordinatorRow1113.compareWithSingleNode(directory: options.modelDirectory,
          promptTokens: promptTokens, generated: generated, pipelineLogits: logitsByStep)
      }
      return receipt
    }

    // Stage ranks: receive from the left, run the owned layers, send to the right.
    while true {
      watchdog.arm("step \(steps + 1)", seconds: options.stepTimeoutSeconds)
      let (forward, length, code) = try control(false, length: 0, dtype: 0)
      guard forward else { break }
      guard (1...65_536).contains(length) else { throw CoreFailure(code: "config_mismatch", message: "Rank 0 sent an invalid length.") }
      let dtype = try Self.dtype(code: code)
      let hidden = MLXDistributed.recv([1, length, configuration.hiddenSize], dtype: dtype, from: ring.left, group: ring.group)
      try ring.evaluate(hidden)
      received += hidden.nbytes
      let output = stage(hidden, caches: caches)
      eval(output)
      try ring.evaluate(MLXDistributed.send(output, to: ring.right, group: ring.group))
      sent += output.nbytes
      steps += 1
      watchdog.disarm()
      write(Self.event(["event": "step", "rank": rank, "step": steps]))
    }
    watchdog.arm("stop", seconds: options.stepTimeoutSeconds)
    let evidence = try gatherEvidence(first: first, end: end, loadedBytes: Int(loadedBytes), steps: steps)
    watchdog.disarm()
    caches.removeAll()
    receipt.ranks = evidence
    return Receipt(copying: receipt, steps: steps, sent: sent, received: received)
  }

  /// Every rank's layer range, loaded bytes, peak memory and served steps, via all_gather.
  private func gatherEvidence(first: Int, end: Int, loadedBytes: Int, steps: Int) throws -> [RankEvidence] {
    let own: [Int64] = [Int64(ring.rank), Int64(first), Int64(end), Int64(loadedBytes), Int64(MLX.Memory.peakMemory), Int64(steps)]
    let gathered = MLXDistributed.allGather(MLXArray(own), group: ring.group)
    try ring.evaluate(gathered)
    let values = gathered.asArray(Int64.self)
    return (0..<ring.size).map { index in
      let row = Array(values[(index * 6)..<(index * 6 + 6)])
      return RankEvidence(rank: Int(row[0]), firstLayer: Int(row[1]), endLayerExclusive: Int(row[2]),
        holdsEmbeddingAndHead: row[0] == 0, loadedWeightBytes: Int(row[3]), peakMemoryBytes: Int(row[4]), stepsServed: Int(row[5]))
    }
  }

  static func event(_ fields: [String: Any]) -> String {
    String(decoding: (try? JSONSerialization.data(withJSONObject: fields, options: [.sortedKeys])) ?? Data(), as: UTF8.self)
  }
}

extension DistributedMLXRingGenerationRow1187.Receipt {
  init(copying base: Self, steps: Int, sent: Int, received: Int) {
    self.init(ok: base.ok, role: base.role, groupID: base.groupID, configurationDigest: base.configurationDigest,
      backend: base.backend, channel: base.channel, rank: base.rank, size: base.size, formationSeconds: base.formationSeconds,
      bindingVerified: base.bindingVerified, modelDigest: base.modelDigest, placementDigest: base.placementDigest,
      architecture: base.architecture, promptTokens: base.promptTokens, generatedTokens: base.generatedTokens, text: base.text,
      finishReason: base.finishReason, timeToFirstTokenSeconds: base.timeToFirstTokenSeconds,
      decodeTokensPerSecond: base.decodeTokensPerSecond, stepMilliseconds: base.stepMilliseconds,
      stageProfileLabels: base.stageProfileLabels, stageProfileMilliseconds: base.stageProfileMilliseconds,
      warmupMilliseconds: base.warmupMilliseconds, steps: steps, activationBytesSent: sent,
      activationBytesReceived: received, ranks: base.ranks, reference: base.reference)
  }
}

/// `orvlet-engine mlx-ring-check …` and `orvlet-engine mlx-ring-generate …`. Status lines and the
/// receipt go to the real stdout; the pairing secret is read from a file, never an argument.
enum EngineMLXRingCommandRow1187 {
  static let checkUsage = "Usage: orvlet-engine mlx-ring-check --group <file> --rank <n> --psk-file <file> [--backend ring|jaccl] [--jaccl-devices <file>] [--jaccl-coordinator <ipv4:port>] [--join-timeout <s>] [--large-elements <n>]"
  static let generateUsage = "Usage: orvlet-engine mlx-ring-generate --group <file> --rank <n> --psk-file <file> --model-dir <dir> [--prompt <text> (rank 0 only)] [--backend ring|jaccl] [--jaccl-devices <file>] [--jaccl-coordinator <ipv4:port>] [--max-tokens <n>] [--chat] [--reference] [--join-timeout <s>] [--step-timeout <s>] [--warmup] [--profile-stage]"

  static func run(_ command: String, _ arguments: [String], write: @escaping @Sendable (String) -> Void) async -> Int32 {
    let watchdog = DistributedMLXRingWatchdog(write: write)
    let cancel = DispatchSource.makeSignalSource(signal: SIGTERM, queue: .global())
    signal(SIGTERM, SIG_IGN)
    cancel.setEventHandler {
      write(failureJSON(CoreFailure(code: "cancelled", message: "The ring run was cancelled on this rank.")))
      _exit(143)
    }
    cancel.resume()
    var ring: DistributedMLXRingGroupRow1187?
    defer { ring?.close() }
    do {
      let usage = command == "mlx-ring-check" ? checkUsage : generateUsage
      let values = try EnginePipelineCommandRow1113.parse(arguments, usage: usage)
      guard let groupPath = values["group"], let rank = values["rank"].flatMap(Int.init), let pskFile = values["psk-file"] else {
        throw CoreFailure(code: "invalid_input", message: usage)
      }
      let configuration = try DistributedMLXRingConfiguration.load(path: groupPath, backend: values["backend"],
        jacclDevices: values["jaccl-devices"], jacclCoordinator: values["jaccl-coordinator"])
      let pairing = try DistributedMLXRingSecretFile.read(path: pskFile, identity: configuration.groupID)
      let joinTimeout = values["join-timeout"].flatMap(Double.init) ?? 30
      guard (1...600).contains(joinTimeout) else { throw CoreFailure(code: "invalid_input", message: "--join-timeout must be 1 to 600 seconds.") }
      let formed = try DistributedMLXRingGroupRow1187.form(configuration: configuration, rank: rank, pairing: pairing,
        timeoutSeconds: joinTimeout, watchdog: watchdog)
      ring = formed
      write(DistributedMLXRingGenerationRow1187.event(["event": "joined", "rank": rank, "size": formed.size,
        "backend": configuration.backendName, "channel": configuration.channel, "bindingVerified": true]))
      let encoder = JSONEncoder()
      encoder.outputFormatting = [.sortedKeys, .withoutEscapingSlashes]
      if command == "mlx-ring-check" {
        let large = values["large-elements"].flatMap(Int.init) ?? 1 << 21
        guard (1...(1 << 26)).contains(large) else { throw CoreFailure(code: "invalid_input", message: "--large-elements is out of range.") }
        watchdog.arm("collectives", seconds: 120)
        let operations = try DistributedMLXRingCollectiveCheckRow1187.run(formed, largeElements: large)
        try formed.finish()
        watchdog.disarm()
        struct CheckReceipt: Codable {
          let ok: Bool
          let groupID: String
          let configurationDigest: String
          let backend: String
          let channel: String
          let rank: Int
          let size: Int
          let formationSeconds: Double
          let bindingVerified: Bool
          let operations: [DistributedMLXRingCollectiveCheckRow1187.Operation]
        }
        let exact = operations.allSatisfy(\.exact)
        let receipt = CheckReceipt(ok: exact, groupID: configuration.groupID, configurationDigest: configuration.digest,
          backend: configuration.backendName, channel: configuration.channel, rank: rank, size: formed.size,
          formationSeconds: formed.formationSeconds, bindingVerified: true, operations: operations)
        write(String(decoding: try encoder.encode(receipt), as: UTF8.self))
        return exact ? 0 : 1
      }
      guard let modelDir = values["model-dir"] else { throw CoreFailure(code: "invalid_input", message: generateUsage) }
      var options = DistributedMLXRingGenerationRow1187.Options(modelDirectory: URL(fileURLWithPath: modelDir))
      options.prompt = values["prompt"]
      options.maxTokens = values["max-tokens"].flatMap(Int.init) ?? 32
      guard (1...4096).contains(options.maxTokens) else { throw CoreFailure(code: "invalid_input", message: "--max-tokens must be 1 to 4096.") }
      options.chat = values["chat"] != nil
      options.reference = values["reference"] != nil
      options.warmup = values["warmup"] != nil
      options.profileStage = values["profile-stage"] != nil
      options.stepTimeoutSeconds = values["step-timeout"].flatMap(Double.init) ?? 120
      guard (1...3600).contains(options.stepTimeoutSeconds) else {
        throw CoreFailure(code: "invalid_input", message: "--step-timeout must be 1 to 3600 seconds.")
      }
      let receipt = try await DistributedMLXRingGenerationRow1187(ring: formed, options: options, watchdog: watchdog, write: write).run()
      watchdog.arm("finish", seconds: options.stepTimeoutSeconds + 300)
      try formed.finish()
      watchdog.disarm()
      write(String(decoding: try encoder.encode(receipt), as: UTF8.self))
      return 0
    } catch {
      write(failureJSON(error))
      return 1
    }
  }

  static func failureJSON(_ error: Error) -> String {
    let code = (error as? CoreFailure)?.code ?? "ring_failed"
    let fields: [String: Any] = ["ok": false, "code": code, "message": describePipelineError(error)]
    return String(decoding: (try? JSONSerialization.data(withJSONObject: fields, options: [.sortedKeys])) ?? Data(), as: UTF8.self)
  }
}
