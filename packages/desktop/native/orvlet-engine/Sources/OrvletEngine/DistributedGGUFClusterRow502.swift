// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import CLabGGUF
import Darwin
import Dispatch
import Foundation
import Network

// Engine-owned GGUF cluster (specs/orvlet-engine-distributed-inference-v153-row1197.md, row 502).
//
// One leader Engine loads a GGUF with llama.cpp's layer split across its own Metal device and the
// Metal device of every paired worker Engine. The raw llama.cpp RPC protocol is unauthenticated, so it
// never leaves a Mac in the clear: the worker's raw server binds to 127.0.0.1 only and the leader
// gives llama.cpp a loopback entrance per worker; both ends relay the bytes through a TLS PSK
// tunnel (DistributedInferenceTLSPSKV153Row1197, the TLS 1.2 PSK suite). Main owns the pairing secret; the Engine keeps it in
// process memory for the load it was sent with and never persists or reports it.

/// A paired worker Engine named by a control `load`.
struct NativeClusterPeer: Codable, Equatable, Sendable {
  let id: String
  let address: String
  let port: Int
}

/// The cluster part of a load profile. The pairing secret is not part of it: it is held by
/// `ClusterCredentialStore` and is never encoded with the profile (presets persist profiles).
struct NativeClusterProfile: Codable, Equatable, Sendable {
  var peers: [NativeClusterPeer]
  var pskIdentity: String

  static let peerRange = 1...7
  static let leaderNodeID = "leader"

  func validate() throws {
    guard Self.peerRange.contains(peers.count) else {
      throw CoreFailure(code: "invalid_input", message: "A cluster load names 1 to 7 paired workers.")
    }
    for peer in peers {
      try DistributedInferenceNode(id: peer.id, displayName: peer.id, address: peer.address, port: peer.port,
        availableMemoryBytes: 1).validate()
      guard peer.id != Self.leaderNodeID else {
        throw CoreFailure(code: "invalid_input", message: "A worker cannot use the leader's node id.")
      }
    }
    guard Set(peers.map(\.id)).count == peers.count else {
      throw CoreFailure(code: "invalid_input", message: "Cluster node identifiers must be unique.")
    }
    guard Set(peers.map { "\($0.address):\($0.port)" }).count == peers.count else {
      throw CoreFailure(code: "invalid_input", message: "Cluster nodes must use unique network endpoints.")
    }
    guard (1...128).contains(pskIdentity.utf8.count) else {
      throw CoreFailure(code: "invalid_input", message: "The cluster pairing identity is invalid.")
    }
  }
}

/// Pairing keys for cluster loads, in process memory only. A control `load` deposits the key it was
/// sent with; the GGUF load takes it and the unload forgets it. Nothing here is logged or persisted.
final class ClusterCredentialStore: @unchecked Sendable {
  static let shared = ClusterCredentialStore()
  private let lock = NSLock()
  private var credentials: [String: DistributedInferenceTLSPSK] = [:]

  func deposit(_ credential: DistributedInferenceTLSPSK) {
    lock.withLock { credentials[credential.identity] = credential }
  }

  func credential(for identity: String) -> DistributedInferenceTLSPSK? {
    lock.withLock { credentials[identity] }
  }

  func forget(_ identity: String) {
    lock.withLock { _ = credentials.removeValue(forKey: identity) }
  }
}

/// Where a cluster load placed its weights, for the status reply and acceptance evidence.
struct NativeClusterPlacement: Codable, Equatable, Sendable {
  struct Device: Codable, Equatable, Sendable {
    /// ggml's device name (`MTL0` for this Mac, `RPCn` for a worker).
    var device: String
    /// The cluster node: `leader` or the worker's id.
    var nodeID: String
    /// The loopback tunnel entrance llama.cpp used for a worker; nil for this Mac.
    var endpoint: String?
    var weightBytes: UInt64
    /// The decoder layers llama.cpp assigned, half-open; -1/-1 when the device received none.
    var firstLayer: Int
    var endLayerExclusive: Int
    /// The plan's range for the node and the memory it reported before the load.
    var plannedFirstLayer: Int
    var plannedEndLayerExclusive: Int
    var availableMemoryBytes: UInt64
  }

  var devices: [Device]
  var hostWeightBytes: UInt64
  var assignedLayers: Int
  var layerCount: Int

  /// Decodes llama.cpp's placement report (`lab_gguf_cluster_placement`) against the plan.
  static func decode(_ json: String, plan: DistributedInferenceLayerPlan, nodes: [DistributedInferenceNode],
    endpoints: [String]) throws -> NativeClusterPlacement {
    struct Report: Decodable {
      struct Device: Decodable {
        let device: String; let endpoint: String?; let weightBytes: UInt64; let firstLayer: Int; let endLayerExclusive: Int
      }
      let devices: [Device]; let hostWeightBytes: UInt64; let assignedLayers: Int
    }
    let report = try JSONDecoder().decode(Report.self, from: Data(json.utf8))
    guard report.devices.count == plan.allocations.count, report.devices.count == nodes.count,
      endpoints.count + 1 == nodes.count else {
      throw CoreFailure(code: "provider_failure", message: "llama.cpp reported a different cluster device count than the plan.")
    }
    var devices: [Device] = []
    for (index, reported) in report.devices.enumerated() {
      let allocation = plan.allocations[index]
      let expectedEndpoint: String? = index == 0 ? nil : endpoints[index - 1]
      guard reported.endpoint == expectedEndpoint else {
        throw CoreFailure(code: "provider_failure", message: "llama.cpp reported cluster devices out of node order.")
      }
      devices.append(Device(device: reported.device, nodeID: nodes[index].id, endpoint: reported.endpoint,
        weightBytes: reported.weightBytes, firstLayer: reported.firstLayer, endLayerExclusive: reported.endLayerExclusive,
        plannedFirstLayer: allocation.firstLayer, plannedEndLayerExclusive: allocation.endLayer,
        availableMemoryBytes: nodes[index].availableMemoryBytes))
    }
    return NativeClusterPlacement(devices: devices, hostWeightBytes: report.hostWeightBytes,
      assignedLayers: report.assignedLayers, layerCount: plan.layerCount)
  }
}

/// The leader's side of the tunnels: one loopback entrance per worker that llama.cpp's RPC client
/// connects to, each accepted connection relayed over an authenticated TLS PSK connection to that
/// worker. Peer loss ends the relay, which the pinned llama.cpp treats as a fatal RPC error: the
/// Engine process reports the lost peer on stderr and exits, so no partial result is ever returned.
final class ClusterLeaderTunnel: @unchecked Sendable {
  struct Entrance {
    let peer: NativeClusterPeer
    let descriptor: Int32
    let port: UInt16
    var endpoint: String { "127.0.0.1:\(port)" }
  }

  static let connectTimeoutSeconds: Double = 10
  static let maximumRelaysPerPeer = 4

  private let credential: DistributedInferenceTLSPSK
  private(set) var entrances: [Entrance] = []
  private let lock = NSLock()
  private var stopped = false
  private var relays: [String: Int] = [:]
  /// A connection dialed before llama.cpp connects, so a dead worker is refused before any load.
  private var dialed: [String: NWConnection] = [:]
  private var bridges: [UUID: LANTLSBridge] = [:]

  private init(credential: DistributedInferenceTLSPSK) { self.credential = credential }

  var endpoints: [String] { entrances.map(\.endpoint) }

  /// Dials every worker through TLS PSK first (a wrong key or an unreachable worker fails the load
  /// before llama.cpp sees an endpoint), then opens the loopback entrances.
  static func start(peers: [NativeClusterPeer], credential: DistributedInferenceTLSPSK) async throws -> ClusterLeaderTunnel {
    let tunnel = ClusterLeaderTunnel(credential: credential)
    do {
      for peer in peers {
        let connection = try await tunnel.dial(peer)
        tunnel.lock.withLock { tunnel.dialed[peer.id] = connection }
      }
      for peer in peers {
        let bound = try PortAutoSelect.bindEphemeral(address: "127.0.0.1")
        let entrance = Entrance(peer: peer, descriptor: bound.descriptor, port: bound.port)
        tunnel.entrances.append(entrance)
        Thread.detachNewThread { tunnel.acceptLoop(entrance) }
      }
    } catch {
      tunnel.stop()
      throw error
    }
    return tunnel
  }

  private func dial(_ peer: NativeClusterPeer) async throws -> NWConnection {
    guard let host = IPv4Address(peer.address), let port = NWEndpoint.Port(rawValue: UInt16(peer.port)) else {
      throw CoreFailure(code: "invalid_input", message: "Cluster node \(peer.id) has an invalid endpoint.")
    }
    let parameters = DistributedInferenceTLSPSKV153Row1197.parameters(using: credential)
    let connection = NWConnection(host: .ipv4(host), port: port, using: parameters)
    let handshake = LANTLSHandshake()
    let ready: NWConnection = try await withCheckedThrowingContinuation { continuation in
      connection.stateUpdateHandler = { state in
        switch state {
        case .ready:
          if handshake.finish() { continuation.resume(returning: connection) }
        case .failed, .cancelled:
          if handshake.finish() {
            connection.cancel()
            continuation.resume(throwing: CoreFailure(code: "provider_failure",
              message: "Cluster node \(peer.id) at \(peer.address):\(peer.port) did not complete the paired TLS handshake."))
          }
        default: break
        }
      }
      connection.start(queue: LANTLSBridge.bridgeQueue)
      LANTLSBridge.bridgeQueue.asyncAfter(deadline: .now() + Self.connectTimeoutSeconds) {
        if handshake.finish() {
          connection.cancel()
          continuation.resume(throwing: CoreFailure(code: "provider_failure",
            message: "Cluster node \(peer.id) at \(peer.address):\(peer.port) did not answer within \(Int(Self.connectTimeoutSeconds)) s."))
        }
      }
    }
    ready.stateUpdateHandler = { [weak self] state in
      if case .failed = state { self?.report("lost the paired connection to cluster node \(peer.id)") }
    }
    return ready
  }

  private func acceptLoop(_ entrance: Entrance) {
    while !isStopped {
      var address = sockaddr_in()
      var length = socklen_t(MemoryLayout<sockaddr_in>.size)
      let client = withUnsafeMutablePointer(to: &address) {
        $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { accept(entrance.descriptor, $0, &length) }
      }
      if client < 0 {
        if errno == EINTR { continue }
        return
      }
      _ = fcntl(client, F_SETFD, FD_CLOEXEC)
      var noDelay: Int32 = 1
      _ = setsockopt(client, IPPROTO_TCP, TCP_NODELAY, &noDelay, socklen_t(MemoryLayout<Int32>.size))
      // Only this process reaches a loopback entrance, but a stray connection must not reach a worker.
      guard UInt32(bigEndian: address.sin_addr.s_addr) == INADDR_LOOPBACK else {
        close(client)
        continue
      }
      // A relay that just closed frees its slot within milliseconds; llama.cpp reconnects at once,
      // so wait briefly (on this entrance's own accept thread) before refusing.
      guard admit(entrance.peer.id, waitingUpTo: 2) else {
        close(client)
        report("refused a connection to cluster node \(entrance.peer.id): \(Self.maximumRelaysPerPeer) relays are open")
        continue
      }
      Task.detached { [self] in
        let connection: NWConnection?
        if let ready = lock.withLock({ dialed.removeValue(forKey: entrance.peer.id) }) { connection = ready }
        else { connection = try? await dial(entrance.peer) }
        guard let connection, !isStopped else {
          close(client)
          release(entrance.peer.id)
          report("could not relay llama.cpp's connection to cluster node \(entrance.peer.id)")
          return
        }
        // llama.cpp opens and closes a connection per dispatcher during a load, so a finished relay
        // must give its slot back; otherwise the fifth connection is refused and the load aborts.
        let bridgeID = UUID()
        let bridge = LANTLSBridge(connection: connection, descriptor: client) { [weak self] in
          guard let self else { return }
          release(entrance.peer.id)
          lock.withLock { bridges.removeValue(forKey: bridgeID) }
        }
        lock.withLock { bridges[bridgeID] = bridge }
        bridge.start()
      }
    }
  }

  private var isStopped: Bool { lock.withLock { stopped } }

  private func admit(_ peerID: String, waitingUpTo seconds: Double) -> Bool {
    let deadline = Date().addingTimeInterval(seconds)
    while !admit(peerID) {
      guard Date() < deadline, !isStopped else { return false }
      usleep(10_000)
    }
    return true
  }

  private func admit(_ peerID: String) -> Bool {
    lock.withLock {
      let active = relays[peerID] ?? 0
      guard active < Self.maximumRelaysPerPeer else { return false }
      relays[peerID] = active + 1
      return true
    }
  }

  /// Relays currently open to a worker (tests and diagnostics).
  func activeRelays(_ peerID: String) -> Int { lock.withLock { relays[peerID] ?? 0 } }

  private func release(_ peerID: String) {
    lock.withLock { relays[peerID] = max(0, (relays[peerID] ?? 1) - 1) }
  }

  private func report(_ message: String) {
    try? FileHandle.standardError.write(contentsOf: Data("[orvlet-engine] cluster: \(message)\n".utf8))
  }

  /// Closes the entrances and every relay. Safe to call more than once.
  func stop() {
    let first = lock.withLock { () -> Bool in defer { stopped = true }; return !stopped }
    guard first else { return }
    for entrance in entrances {
      shutdown(entrance.descriptor, SHUT_RDWR)
      close(entrance.descriptor)
    }
    let connections = lock.withLock { Array(dialed.values) }
    for connection in connections { connection.cancel() }
    // Bridges end themselves once either side closes; cancelling their connections ends them now.
    lock.withLock { dialed.removeAll(); bridges.removeAll() }
  }

  deinit { stop() }
}

/// The plan over this Mac and the workers, from the memory every node reports before the load.
enum ClusterLayerPlanner {
  /// Nodes in order: this Mac first (`leader`), then each worker as the load named it. Worker memory
  /// comes through the tunnel entrance, so a tunnel must be ready before calling.
  static func nodes(peers: [NativeClusterPeer], endpoints: [String]) throws -> [DistributedInferenceNode] {
    var free: UInt64 = 0, total: UInt64 = 0
    guard lab_gguf_metal_device_memory(&free, &total), free > 0 else {
      throw CoreFailure(code: "resource_pressure", message: "This Mac's Metal device reports no free memory for a cluster load.")
    }
    // The leader's own node passes the private-address rule with a placeholder: it is never dialed.
    var nodes = [DistributedInferenceNode(id: NativeClusterProfile.leaderNodeID, displayName: "This Mac",
      address: "10.0.0.1", port: 65_535, availableMemoryBytes: free)]
    for (peer, endpoint) in zip(peers, endpoints) {
      var peerFree: UInt64 = 0, peerTotal: UInt64 = 0
      guard lab_gguf_rpc_device_memory(endpoint, &peerFree, &peerTotal), peerFree > 0 else {
        throw CoreFailure(code: "resource_pressure", message: "Cluster node \(peer.id) reported no free compute memory.")
      }
      nodes.append(DistributedInferenceNode(id: peer.id, displayName: peer.id, address: peer.address, port: peer.port,
        availableMemoryBytes: peerFree))
    }
    return nodes
  }
}

/// `orvlet-engine cluster-worker --listen <private IPv4> --port <1024-65535> --identity <pairing id>
/// [--threads N] [--advertise <Bonjour name>]`, with the 64-hex pairing key in ORVLET_CLUSTER_PSK. Serves this Mac's Metal device
/// to one paired leader: the raw llama.cpp RPC server binds to 127.0.0.1 only; the TLS PSK listener
/// on the given address relays authenticated connections to it. Prints one JSON status line, then
/// serves until standard input closes (the owning process ended) or a signal arrives.
enum ClusterWorkerCommand {
  struct Status: Codable {
    var object = "orvlet.cluster-worker"
    var address: String
    var port: Int
    var identity: String
    var rpcLoopbackPort: Int
    var deviceFreeBytes: UInt64
    var deviceTotalBytes: UInt64
    var pid: Int32
    var advertisedName: String?
    var advertisedType: String?
  }

  static let maximumConnections = 4
  static let allowLoopbackVariable = "ORVLET_ENGINE_CLUSTER_ALLOW_LOOPBACK"

  static func parse(_ arguments: [String], environment: [String: String]) throws -> Parsed {
    var address: String?, port: Int?, identity: String?, threads = 0, advertise: String?
    var index = 0
    while index < arguments.count {
      let argument = arguments[index]
      let value = index + 1 < arguments.count ? arguments[index + 1] : nil
      switch argument {
      case "--listen": address = value; index += 2
      case "--port": port = value.flatMap(Int.init); index += 2
      case "--identity": identity = value; index += 2
      case "--threads": threads = value.flatMap(Int.init) ?? -1; index += 2
      case "--advertise":
        guard let value else { throw CoreFailure(code: "invalid_input", message: "--advertise needs a name.") }
        advertise = value; index += 2
      default: throw CoreFailure(code: "invalid_input", message: "Unknown cluster-worker argument \(argument).")
      }
    }
    guard let address, let port, let identity else {
      throw CoreFailure(code: "invalid_input", message: "cluster-worker needs --listen, --port and --identity.")
    }
    guard (0...1024).contains(threads) else { throw CoreFailure(code: "invalid_input", message: "--threads must be from 1 to 1024.") }
    guard let keyHex = environment["ORVLET_CLUSTER_PSK"] else {
      throw CoreFailure(code: "invalid_input", message: "ORVLET_CLUSTER_PSK must hold the 64-hex pairing key (never pass it as an argument).")
    }
    let credential = try DistributedInferenceTLSPSK(identity: identity, keyHex: keyHex)
    try DistributedInferenceNode(id: "worker", displayName: "worker", address: address, port: port, availableMemoryBytes: 1).validate()
    if let advertise { try ClusterWorkerAdvertisement.validateName(advertise) }
    return Parsed(address: address, port: port, credential: credential, threads: threads, advertise: advertise)
  }

  struct Parsed {
    let address: String
    let port: Int
    let credential: DistributedInferenceTLSPSK
    let threads: Int
    /// The Bonjour instance name of `--advertise` (row 583); nil announces nothing.
    let advertise: String?
  }

  static func run(_ arguments: [String]) -> Never {
    let output = dup(STDOUT_FILENO)
    guard output >= 0, dup2(STDERR_FILENO, STDOUT_FILENO) >= 0 else { OrvletEngineMain.fail("could not set up the output", status: 2) }
    let handle = FileHandle(fileDescriptor: output, closeOnDealloc: true)
    let parsed: Parsed
    do { parsed = try parse(arguments, environment: ProcessInfo.processInfo.environment) } catch {
      OrvletEngineMain.fail("cluster-worker: \((error as? CoreFailure)?.message ?? "\(error)")", status: 2)
    }
    // The raw server takes a kernel-chosen loopback port: bound here so the number is known, released
    // just before llama.cpp binds it. Only this process races for it.
    let probe: PortAutoSelect.Bound
    do { probe = try PortAutoSelect.bindEphemeral(address: "127.0.0.1") } catch {
      OrvletEngineMain.fail("cluster-worker: no loopback port for the raw RPC server", status: 2)
    }
    close(probe.descriptor)
    let rpcEndpoint = "127.0.0.1:\(probe.port)"
    let threads = Int32(parsed.threads)
    Thread.detachNewThread {
      let status = lab_gguf_rpc_serve(rpcEndpoint, threads)
      OrvletEngineMain.fail("cluster-worker: the raw RPC server stopped (\(status))", status: 3)
    }
    var loopback = in_addr()
    _ = inet_pton(AF_INET, "127.0.0.1", &loopback)
    // The Metal backend compiles its embedded library on first use, which can take well over ten
    // seconds on a busy Mac; the raw server listens only after that.
    var waited = 0
    while !PortAutoSelect.accepts(loopback, port: probe.port) {
      waited += 1
      guard waited < 1800 else { OrvletEngineMain.fail("cluster-worker: the raw RPC server did not start", status: 3) }
      usleep(100_000)
    }
    var free: UInt64 = 0, total: UInt64 = 0
    _ = lab_gguf_metal_device_memory(&free, &total)

    guard let host = IPv4Address(parsed.address), let port = NWEndpoint.Port(rawValue: UInt16(parsed.port)) else {
      OrvletEngineMain.fail("cluster-worker: invalid listen endpoint", status: 2)
    }
    let parameters = DistributedInferenceTLSPSKV153Row1197.parameters(using: parsed.credential)
    parameters.requiredLocalEndpoint = .hostPort(host: .ipv4(host), port: port)
    let listener: NWListener
    do { listener = try NWListener(using: parameters) } catch {
      OrvletEngineMain.fail("cluster-worker: could not listen on \(parsed.address):\(parsed.port)", status: 2)
    }
    let active = ConnectionCount()
    listener.newConnectionHandler = { connection in
      guard active.admit(limit: maximumConnections) else {
        connection.cancel()
        try? FileHandle.standardError.write(contentsOf: Data("[orvlet-engine] cluster-worker: refused a connection, \(maximumConnections) relays are open\n".utf8))
        return
      }
      let handshake = LANTLSHandshake()
      connection.stateUpdateHandler = { state in
        switch state {
        case .ready:
          guard handshake.finish() else { return }
          // The slot frees once, when this relay's connection ends (the bridge closes the descriptor).
          connection.viabilityUpdateHandler = nil
          watch(connection) { active.release() }
          // The raw server serves one client at a time with a listen backlog of 1, and llama.cpp opens
          // a fresh connection per RPC dispatcher while it loads: a connection can arrive before the
          // raw server has drained the previous one. Wait (bounded, off the relay queue) for this
          // worker's own loopback server, never for a network peer.
          DispatchQueue.global(qos: .userInitiated).async {
            guard let descriptor = connectLoopback(port: probe.port, waitingUpTo: 10) else {
              try? FileHandle.standardError.write(contentsOf: Data("[orvlet-engine] cluster-worker: the raw RPC server did not accept a relayed connection\n".utf8))
              connection.cancel()
              return
            }
            LANTLSBridge(connection: connection, descriptor: descriptor).start()
          }
        case .failed, .cancelled:
          if handshake.finish() { active.release() }
        default: break
        }
      }
      connection.start(queue: LANTLSBridge.bridgeQueue)
    }
    let settled = DispatchSemaphore(value: 0)
    nonisolated(unsafe) var ready = false
    listener.stateUpdateHandler = { state in
      switch state {
      case .ready: ready = true; settled.signal()
      case .failed, .cancelled: settled.signal()
      default: break
      }
    }
    listener.start(queue: LANTLSBridge.bridgeQueue)
    guard settled.wait(timeout: .now() + 5) == .success, ready else {
      OrvletEngineMain.fail("cluster-worker: \(parsed.address):\(parsed.port) is not available", status: 2)
    }
    listener.stateUpdateHandler = { state in
      if case .failed = state { OrvletEngineMain.fail("cluster-worker: the paired listener failed", status: 3) }
    }
    // Announced only once the paired listener is ready, on that listener's interface only (row 583).
    let advertisement: ClusterWorkerAdvertisement.Registration?
    if let name = parsed.advertise {
      do {
        advertisement = try ClusterWorkerAdvertisement.register(name: name, address: parsed.address, port: parsed.port,
          identity: parsed.credential.identity)
      } catch {
        listener.cancel()
        OrvletEngineMain.fail("cluster-worker: \((error as? CoreFailure)?.message ?? "\(error)")", status: 2)
      }
    } else {
      advertisement = nil
    }
    let status = Status(address: parsed.address, port: parsed.port, identity: parsed.credential.identity,
      rpcLoopbackPort: Int(probe.port), deviceFreeBytes: free, deviceTotalBytes: total, pid: getpid(),
      advertisedName: parsed.advertise, advertisedType: parsed.advertise == nil ? nil : ClusterWorkerAdvertisement.serviceType)
    if let line = try? JSONEncoder().encode(status) {
      handle.write(line)
      handle.write(Data("\n".utf8))
    }
    // The owner's end of standard input closing ends the worker, like every Engine process.
    Thread.detachNewThread {
      var byte: UInt8 = 0
      while true {
        let count = read(STDIN_FILENO, &byte, 1)
        if count < 0, errno == EINTR { continue }
        if count <= 0 { break }
      }
      advertisement?.stop()
      listener.cancel()
      exit(0)
    }
    let terminate = DispatchSource.makeSignalSource(signal: SIGTERM, queue: .main)
    signal(SIGTERM, SIG_IGN)
    terminate.setEventHandler { advertisement?.stop(); listener.cancel(); exit(0) }
    terminate.resume()
    withExtendedLifetime(terminate) { dispatchMain() }
  }

  /// Connects to the raw server, retrying a refused connection every 20 ms for at most `seconds`.
  private static func connectLoopback(port: UInt16, waitingUpTo seconds: Double) -> Int32? {
    let deadline = Date().addingTimeInterval(seconds)
    while true {
      if let descriptor = connectLoopback(port: port) { return descriptor }
      guard errno == ECONNREFUSED || errno == ECONNRESET || errno == EAGAIN, Date() < deadline else { return nil }
      usleep(20_000)
    }
  }

  private static func connectLoopback(port: UInt16) -> Int32? {
    let descriptor = socket(AF_INET, SOCK_STREAM, 0)
    guard descriptor >= 0 else { return nil }
    _ = fcntl(descriptor, F_SETFD, FD_CLOEXEC)
    var noDelay: Int32 = 1
    _ = setsockopt(descriptor, IPPROTO_TCP, TCP_NODELAY, &noDelay, socklen_t(MemoryLayout<Int32>.size))
    var address = sockaddr_in(sin_len: UInt8(MemoryLayout<sockaddr_in>.size), sin_family: sa_family_t(AF_INET),
      sin_port: port.bigEndian, sin_addr: in_addr(s_addr: INADDR_LOOPBACK.bigEndian), sin_zero: (0, 0, 0, 0, 0, 0, 0, 0))
    let connected = withUnsafePointer(to: &address) {
      $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { Darwin.connect(descriptor, $0, socklen_t(MemoryLayout<sockaddr_in>.size)) }
    }
    guard connected == 0 else { let failure = errno; close(descriptor); errno = failure; return nil }
    return descriptor
  }

  private static func watch(_ connection: NWConnection, ended: @escaping @Sendable () -> Void) {
    let once = LANTLSHandshake()
    connection.stateUpdateHandler = { state in
      switch state {
      case .failed, .cancelled: if once.finish() { ended() }
      default: break
      }
    }
  }

  final class ConnectionCount: @unchecked Sendable {
    private let lock = NSLock()
    private var count = 0
    func admit(limit: Int) -> Bool { lock.withLock { guard count < limit else { return false }; count += 1; return true } }
    func release() { lock.withLock { count = max(0, count - 1) } }
  }
}
