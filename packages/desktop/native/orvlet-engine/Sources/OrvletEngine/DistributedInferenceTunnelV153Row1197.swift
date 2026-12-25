// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import Network

/// The authenticated, encrypted carrier for raw llama.cpp RPC bytes between a leader and one paired
/// worker (specs/orvlet-engine-distributed-inference-v153-row1197.md, "Contract"). The raw RPC
/// listener only ever binds to 127.0.0.1; the tunnel is the only thing that crosses the network.
///
/// Worker side: `DistributedInferenceWorkerTunnel` listens with TLS PSK on the worker's local
/// network address and carries each authenticated stream to the loopback raw RPC port.
/// Leader side: `DistributedInferenceLeaderTunnel` listens on 127.0.0.1 (the endpoint the RPC
/// client dials) and carries each accepted stream to the worker over TLS PSK.
///
/// Both ends are owned by their Engine process; `stop()` cancels the listener and every relay.
/// No prompts, tensors or keys are logged; relays never inspect payload bytes.
enum DistributedInferenceTunnelV153Row1197 {
  static let maximumChunkBytes = 256 * 1024
  static let readySeconds: Double = 5
  static let defaultMaximumConnections = 8
  static let maximumConnectionsBound = 64
  static let relayQueue = DispatchQueue(label: "orvlet.engine.distributed.tunnel", attributes: .concurrent)

  static func validPort(_ port: Int) -> Bool { (1024...65_535).contains(port) }

  /// Starts a listener and waits for it to bind. Returns the bound port.
  static func startListener(_ listener: NWListener) throws -> UInt16 {
    let settled = DispatchSemaphore(value: 0)
    nonisolated(unsafe) var ready = false
    listener.stateUpdateHandler = { state in
      switch state {
      case .ready: ready = true; settled.signal()
      case .failed, .cancelled: settled.signal()
      default: break
      }
    }
    listener.start(queue: relayQueue)
    guard settled.wait(timeout: .now() + readySeconds) == .success, ready, let port = listener.port?.rawValue else {
      listener.cancel()
      throw CoreFailure(code: "busy_service", message: "The cluster tunnel port is in use or could not be bound.")
    }
    listener.stateUpdateHandler = nil
    return port
  }
}

/// Carries bytes both ways between two connections. Either side ending (close, error, cancel)
/// ends both, so a lost peer cannot leave a half-open stream behind.
final class DistributedTunnelRelay: @unchecked Sendable {
  private let first: NWConnection
  private let second: NWConnection
  private let lock = NSLock()
  private var ended = false
  private let onEnd: @Sendable () -> Void

  init(_ first: NWConnection, _ second: NWConnection, onEnd: @escaping @Sendable () -> Void) {
    self.first = first
    self.second = second
    self.onEnd = onEnd
  }

  func start() {
    pump(from: first, to: second)
    pump(from: second, to: first)
  }

  func end() {
    let shouldEnd = lock.withLock { () -> Bool in defer { ended = true }; return !ended }
    guard shouldEnd else { return }
    first.cancel()
    second.cancel()
    onEnd()
  }

  private func pump(from source: NWConnection, to sink: NWConnection) {
    source.receive(minimumIncompleteLength: 1, maximumLength: DistributedInferenceTunnelV153Row1197.maximumChunkBytes) {
      [weak self] data, _, complete, error in
      guard let self else { return }
      if let data, !data.isEmpty {
        sink.send(content: data, completion: .contentProcessed { [weak self] sendError in
          if sendError != nil { self?.end(); return }
          if complete { self?.end() } else { self?.pump(from: source, to: sink) }
        })
        return
      }
      if complete || error != nil { end(); return }
      pump(from: source, to: sink)
    }
  }
}

/// Admission for one tunnel end: a bounded number of concurrent relays.
final class DistributedTunnelConnectionBudget: @unchecked Sendable {
  private let lock = NSLock()
  private let maximum: Int
  private var active = 0
  private var relays: [ObjectIdentifier: DistributedTunnelRelay] = [:]

  init(maximum: Int) { self.maximum = maximum }

  var activeConnections: Int { lock.withLock { active } }

  func admit() -> Bool {
    lock.withLock {
      guard active < maximum else { return false }
      active += 1
      return true
    }
  }

  func release() { lock.withLock { active = max(0, active - 1) } }

  func track(_ relay: DistributedTunnelRelay) { lock.withLock { relays[ObjectIdentifier(relay)] = relay } }
  func untrack(_ relay: DistributedTunnelRelay) { _ = lock.withLock { relays.removeValue(forKey: ObjectIdentifier(relay)) } }

  func endAll() {
    let all = lock.withLock { Array(relays.values) }
    for relay in all { relay.end() }
  }
}

/// Worker end: the only network-facing listener of a worker. A stream reaches the raw RPC port
/// only after its TLS PSK handshake completes with the paired key and identity.
final class DistributedInferenceWorkerTunnel: @unchecked Sendable {
  let credential: DistributedInferenceTLSPSK
  let listenAddress: String
  let preferredPort: UInt16
  let rawRPCPort: UInt16
  private let budget: DistributedTunnelConnectionBudget
  private let lock = NSLock()
  private var listener: NWListener?

  /// `rawRPCPort` is the loopback raw RPC listener's port. `listenAddress` must be one of this
  /// Mac's private, link-local or Tailscale IPv4 addresses; 127.0.0.1 is accepted only for tests.
  /// `preferredPort` 0 lets the kernel choose (tests); a user-configured worker names its port.
  init(credential: DistributedInferenceTLSPSK, listenAddress: String, preferredPort: UInt16, rawRPCPort: UInt16,
    maximumConnections: Int = DistributedInferenceTunnelV153Row1197.defaultMaximumConnections,
    allowLoopbackForTesting: Bool = false) throws {
    guard listenAddress == "127.0.0.1" && allowLoopbackForTesting || DistributedInferenceNode.isAllowedLocalIPv4(listenAddress) else {
      throw CoreFailure(code: "invalid_input", message: "A cluster worker must listen on a private or Tailscale IPv4 address of this Mac.")
    }
    guard preferredPort == 0 || DistributedInferenceTunnelV153Row1197.validPort(Int(preferredPort)),
      DistributedInferenceTunnelV153Row1197.validPort(Int(rawRPCPort)) else {
      throw CoreFailure(code: "invalid_input", message: "Cluster tunnel ports must be from 1024 to 65535.")
    }
    guard (1...DistributedInferenceTunnelV153Row1197.maximumConnectionsBound).contains(maximumConnections) else {
      throw CoreFailure(code: "invalid_input", message: "A cluster worker admits from 1 to 64 tunnel connections.")
    }
    self.credential = credential
    self.listenAddress = listenAddress
    self.preferredPort = preferredPort
    self.rawRPCPort = rawRPCPort
    budget = DistributedTunnelConnectionBudget(maximum: maximumConnections)
  }

  var activeConnections: Int { budget.activeConnections }

  /// Binds the TLS PSK listener. Returns the bound port.
  func start() throws -> UInt16 {
    guard let host = IPv4Address(listenAddress) else {
      throw CoreFailure(code: "invalid_input", message: "\(listenAddress) is not an IPv4 address.")
    }
    let parameters = DistributedInferenceTLSPSKV153Row1197.parameters(using: credential)
    parameters.requiredLocalEndpoint = .hostPort(host: .ipv4(host),
      port: preferredPort == 0 ? .any : NWEndpoint.Port(rawValue: preferredPort)!)
    let candidate: NWListener
    do { candidate = try NWListener(using: parameters) } catch {
      throw CoreFailure(code: "busy_service", message: "The cluster worker listener could not be created.")
    }
    let taken = lock.withLock { () -> Bool in
      guard listener == nil else { return false }
      listener = candidate
      return true
    }
    guard taken else { throw CoreFailure(code: "invalid_input", message: "The cluster worker tunnel is already on.") }
    candidate.newConnectionHandler = { [weak self] connection in self?.accept(connection) }
    do { return try DistributedInferenceTunnelV153Row1197.startListener(candidate) } catch {
      lock.withLock { listener = nil }
      throw error
    }
  }

  func stop() {
    let current = lock.withLock { () -> NWListener? in defer { listener = nil }; return listener }
    current?.cancel()
    budget.endAll()
  }

  private func accept(_ connection: NWConnection) {
    guard budget.admit() else { connection.cancel(); return }
    let finished = LANTLSHandshake()
    DispatchQueue.global().asyncAfter(deadline: .now() + DistributedInferenceTunnelV153Row1197.readySeconds) { [weak self] in
      guard finished.finish() else { return }
      self?.budget.release()
      connection.cancel()
    }
    connection.stateUpdateHandler = { [weak self] state in
      guard let self else { connection.cancel(); return }
      switch state {
      case .ready:
        guard finished.finish() else { connection.cancel(); return }
        connection.stateUpdateHandler = nil
        let raw = NWConnection(host: "127.0.0.1", port: NWEndpoint.Port(rawValue: rawRPCPort)!, using: .tcp)
        let relay = DistributedTunnelRelay(connection, raw, onEnd: { [weak self] in self?.budget.release() })
        budget.track(relay)
        raw.stateUpdateHandler = { [weak self, weak relay] rawState in
          switch rawState {
          case .ready: raw.stateUpdateHandler = nil; relay?.start()
          case .failed, .cancelled:
            if let relay { relay.end(); self?.budget.untrack(relay) }
          default: break
          }
        }
        raw.start(queue: DistributedInferenceTunnelV153Row1197.relayQueue)
      case .failed, .cancelled:
        if finished.finish() { budget.release() }
        connection.cancel()
      default: break
      }
    }
    connection.start(queue: DistributedInferenceTunnelV153Row1197.relayQueue)
  }
}

/// Leader end: a 127.0.0.1-only listener the raw RPC client dials. Each accepted loopback stream is
/// carried to the worker's tunnel over TLS PSK; a failed handshake ends the loopback stream
/// without forwarding a byte.
final class DistributedInferenceLeaderTunnel: @unchecked Sendable {
  let credential: DistributedInferenceTLSPSK
  let workerAddress: String
  let workerPort: UInt16
  private let budget: DistributedTunnelConnectionBudget
  private let lock = NSLock()
  private var listener: NWListener?

  init(credential: DistributedInferenceTLSPSK, workerAddress: String, workerPort: UInt16,
    maximumConnections: Int = DistributedInferenceTunnelV153Row1197.defaultMaximumConnections,
    allowLoopbackForTesting: Bool = false) throws {
    guard workerAddress == "127.0.0.1" && allowLoopbackForTesting || DistributedInferenceNode.isAllowedLocalIPv4(workerAddress) else {
      throw CoreFailure(code: "invalid_input", message: "A cluster worker must use a private or Tailscale IPv4 address.")
    }
    guard DistributedInferenceTunnelV153Row1197.validPort(Int(workerPort)) else {
      throw CoreFailure(code: "invalid_input", message: "Cluster tunnel ports must be from 1024 to 65535.")
    }
    guard (1...DistributedInferenceTunnelV153Row1197.maximumConnectionsBound).contains(maximumConnections) else {
      throw CoreFailure(code: "invalid_input", message: "A cluster leader admits from 1 to 64 tunnel connections.")
    }
    self.credential = credential
    self.workerAddress = workerAddress
    self.workerPort = workerPort
    budget = DistributedTunnelConnectionBudget(maximum: maximumConnections)
  }

  var activeConnections: Int { budget.activeConnections }

  /// Binds the loopback listener on a kernel-chosen port. Returns that port.
  func start() throws -> UInt16 {
    let parameters = NWParameters.tcp
    parameters.requiredLocalEndpoint = .hostPort(host: .ipv4(.loopback), port: .any)
    let candidate: NWListener
    do { candidate = try NWListener(using: parameters) } catch {
      throw CoreFailure(code: "busy_service", message: "The cluster leader listener could not be created.")
    }
    let taken = lock.withLock { () -> Bool in
      guard listener == nil else { return false }
      listener = candidate
      return true
    }
    guard taken else { throw CoreFailure(code: "invalid_input", message: "The cluster leader tunnel is already on.") }
    candidate.newConnectionHandler = { [weak self] connection in self?.accept(connection) }
    do { return try DistributedInferenceTunnelV153Row1197.startListener(candidate) } catch {
      lock.withLock { listener = nil }
      throw error
    }
  }

  func stop() {
    let current = lock.withLock { () -> NWListener? in defer { listener = nil }; return listener }
    current?.cancel()
    budget.endAll()
  }

  private func accept(_ local: NWConnection) {
    guard case .hostPort(let host, _) = local.endpoint, host == .ipv4(.loopback) || host == .ipv6(.loopback) else {
      local.cancel(); return
    }
    guard budget.admit() else { local.cancel(); return }
    let remote = NWConnection(host: NWEndpoint.Host(workerAddress), port: NWEndpoint.Port(rawValue: workerPort)!,
      using: DistributedInferenceTLSPSKV153Row1197.parameters(using: credential))
    let relay = DistributedTunnelRelay(local, remote, onEnd: { [weak self] in self?.budget.release() })
    budget.track(relay)
    let finished = LANTLSHandshake()
    DispatchQueue.global().asyncAfter(deadline: .now() + DistributedInferenceTunnelV153Row1197.readySeconds) { [weak self] in
      guard finished.finish() else { return }
      relay.end()
      self?.budget.untrack(relay)
    }
    remote.stateUpdateHandler = { [weak self, weak relay] state in
      switch state {
      case .ready:
        guard finished.finish() else { return }
        remote.stateUpdateHandler = nil
        relay?.start()
      case .failed, .cancelled, .waiting:
        if finished.finish(), let relay { relay.end(); self?.budget.untrack(relay) }
      default: break
      }
    }
    local.start(queue: DistributedInferenceTunnelV153Row1197.relayQueue)
    remote.start(queue: DistributedInferenceTunnelV153Row1197.relayQueue)
  }
}
