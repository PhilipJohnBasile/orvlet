// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import CryptoKit
import Darwin
import Foundation
import Network

/// Opt-in LAN model sharing (specs/orvlet-engine-lan-sharing.md): a second listener, bound to one
/// LAN address only while the user shares, that authenticates devices with a separate LAN key,
/// limits each device, allows model listing, chat and embeddings only, logs client addresses, and
/// forwards accepted requests to the engine's loopback API with the internal token.

// MARK: - Addresses

enum LANAddressPolicy {
  enum Kind: String { case lan, tailscale, loopback, wildcard, publicAddress = "public", invalid }

  /// Classifies an IPv4 address the gateway could bind. IPv6 is not offered in this version.
  static func classify(_ address: String) -> Kind {
    var parsed = in_addr()
    guard inet_pton(AF_INET, address, &parsed) == 1 else { return .invalid }
    let octets = address.split(separator: ".").compactMap { Int($0) }
    guard octets.count == 4 else { return .invalid }
    let (a, b) = (octets[0], octets[1])
    if octets.allSatisfy({ $0 == 0 }) { return .wildcard }
    if a == 127 { return .loopback }
    if a == 10 || (a == 172 && (16...31).contains(b)) || (a == 192 && b == 168) || (a == 169 && b == 254) { return .lan }
    if a == 100 && (64...127).contains(b) { return .tailscale }
    return .publicAddress
  }

  /// The interface holding `address` now, when it is up. nil when this Mac does not have it.
  static func interface(holding address: String) -> (name: String, index: UInt32)? {
    var list: UnsafeMutablePointer<ifaddrs>?
    guard getifaddrs(&list) == 0, let first = list else { return nil }
    defer { freeifaddrs(list) }
    var cursor: UnsafeMutablePointer<ifaddrs>? = first
    while let entry = cursor {
      defer { cursor = entry.pointee.ifa_next }
      guard let socketAddress = entry.pointee.ifa_addr, socketAddress.pointee.sa_family == sa_family_t(AF_INET),
        entry.pointee.ifa_flags & UInt32(IFF_UP) != 0 else { continue }
      var buffer = [CChar](repeating: 0, count: Int(INET_ADDRSTRLEN))
      let text = socketAddress.withMemoryRebound(to: sockaddr_in.self, capacity: 1) { pointer -> String? in
        var value = pointer.pointee.sin_addr
        return inet_ntop(AF_INET, &value, &buffer, socklen_t(INET_ADDRSTRLEN)).map { String(cString: $0) }
      }
      guard text == address else { continue }
      let name = String(cString: entry.pointee.ifa_name)
      return (name, if_nametoindex(name))
    }
    return nil
  }
}

// MARK: - Port auto-select

/// Binds a TCP listener on `address`, trying the preferred port and then the next ones
/// (specs/orvlet-engine-lan-sharing.md, "Port auto-select").
enum PortAutoSelect {
  static let attempts = 10

  struct Bound {
    let descriptor: Int32
    let port: UInt16
  }

  static func candidates(preferred: UInt16, attempts: Int = PortAutoSelect.attempts) -> [UInt16] {
    let start = Int(preferred)
    return (start..<min(start + attempts, 65_536)).map { UInt16($0) }
  }

  static func bind(address: String, preferred: UInt16, attempts: Int = PortAutoSelect.attempts) throws -> Bound {
    var parsed = in_addr()
    guard inet_pton(AF_INET, address, &parsed) == 1 else {
      throw CoreFailure(code: "invalid_input", message: "\(address) is not an IPv4 address.")
    }
    let ports = candidates(preferred: preferred, attempts: attempts)
    for port in ports {
      // SO_REUSEADDR lets a restarted share take its port while old connections sit in TIME_WAIT. On
      // macOS it would also let this socket shadow another program listening on the wildcard address
      // with the same port, so a port that accepts a connection now is skipped first.
      if accepts(parsed, port: port) { continue }
      let descriptor = socket(AF_INET, SOCK_STREAM, 0)
      guard descriptor >= 0 else { continue }
      _ = fcntl(descriptor, F_SETFD, FD_CLOEXEC)
      var reuse: Int32 = 1
      _ = setsockopt(descriptor, SOL_SOCKET, SO_REUSEADDR, &reuse, socklen_t(MemoryLayout<Int32>.size))
      var socketAddress = sockaddr_in(sin_len: UInt8(MemoryLayout<sockaddr_in>.size), sin_family: sa_family_t(AF_INET),
        sin_port: port.bigEndian, sin_addr: parsed, sin_zero: (0, 0, 0, 0, 0, 0, 0, 0))
      let bound = withUnsafePointer(to: &socketAddress) {
        $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { Darwin.bind(descriptor, $0, socklen_t(MemoryLayout<sockaddr_in>.size)) }
      }
      if bound == 0, listen(descriptor, 16) == 0 { return Bound(descriptor: descriptor, port: port) }
      close(descriptor)
    }
    let last = ports.last ?? preferred
    throw CoreFailure(code: "busy_service", message: "Ports \(preferred)–\(last) on \(address) are all in use. Choose another port.")
  }

  /// A listener on a kernel-chosen port of `address`.
  static func bindEphemeral(address: String) throws -> Bound {
    var parsed = in_addr()
    guard inet_pton(AF_INET, address, &parsed) == 1 else {
      throw CoreFailure(code: "invalid_input", message: "\(address) is not an IPv4 address.")
    }
    let descriptor = socket(AF_INET, SOCK_STREAM, 0)
    guard descriptor >= 0 else { throw CoreFailure(code: "provider_failure", message: "No socket: \(String(cString: strerror(errno))).") }
    _ = fcntl(descriptor, F_SETFD, FD_CLOEXEC)
    var socketAddress = sockaddr_in(sin_len: UInt8(MemoryLayout<sockaddr_in>.size), sin_family: sa_family_t(AF_INET),
      sin_port: 0, sin_addr: parsed, sin_zero: (0, 0, 0, 0, 0, 0, 0, 0))
    let bound = withUnsafePointer(to: &socketAddress) {
      $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { Darwin.bind(descriptor, $0, socklen_t(MemoryLayout<sockaddr_in>.size)) }
    }
    var actual = sockaddr_in()
    var length = socklen_t(MemoryLayout<sockaddr_in>.size)
    let named = withUnsafeMutablePointer(to: &actual) {
      $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { getsockname(descriptor, $0, &length) }
    }
    guard bound == 0, listen(descriptor, 16) == 0, named == 0 else {
      close(descriptor)
      throw CoreFailure(code: "busy_service", message: "No free port on \(address).")
    }
    return Bound(descriptor: descriptor, port: UInt16(bigEndian: actual.sin_port))
  }

  /// Whether something accepts TCP connections on this address and port now (200 ms at most).
  static func accepts(_ address: in_addr, port: UInt16) -> Bool {
    let probe = socket(AF_INET, SOCK_STREAM, 0)
    guard probe >= 0 else { return false }
    defer { close(probe) }
    _ = fcntl(probe, F_SETFL, fcntl(probe, F_GETFL) | O_NONBLOCK)
    var yes: Int32 = 1
    _ = setsockopt(probe, SOL_SOCKET, SO_NOSIGPIPE, &yes, socklen_t(MemoryLayout<Int32>.size))
    var target = sockaddr_in(sin_len: UInt8(MemoryLayout<sockaddr_in>.size), sin_family: sa_family_t(AF_INET),
      sin_port: port.bigEndian, sin_addr: address, sin_zero: (0, 0, 0, 0, 0, 0, 0, 0))
    let started = withUnsafePointer(to: &target) {
      $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { connect(probe, $0, socklen_t(MemoryLayout<sockaddr_in>.size)) }
    }
    if started == 0 { return true }
    guard errno == EINPROGRESS else { return false }
    var descriptor = pollfd(fd: probe, events: Int16(POLLOUT), revents: 0)
    guard poll(&descriptor, 1, 200) > 0 else { return false }
    var failure: Int32 = 0
    var length = socklen_t(MemoryLayout<Int32>.size)
    _ = getsockopt(probe, SOL_SOCKET, SO_ERROR, &failure, &length)
    return failure == 0
  }
}

// MARK: - Bonjour

/// One DNS-SD registration.
struct AdvertisedService: Sendable, Equatable {
  let name: String
  let type: String
  let port: UInt16
  let interfaceIndex: UInt32
  let txt: [String: String]
}

/// Registers services on the local network while sharing is on. Tests use a recording double, so
/// no test ever advertises on a real network.
protocol ServiceAdvertising: AnyObject, Sendable {
  func advertise(_ service: AdvertisedService) throws
  /// Like `advertise(_:)`, and `onResult` receives each later result of this registration (0 when
  /// registered, a DNS-SD error such as -65570 otherwise) until `withdrawAll()`.
  func advertise(_ service: AdvertisedService, onResult: @escaping @Sendable (Int32) -> Void) throws
  func withdrawAll()
}

extension ServiceAdvertising {
  /// Advertisers that cannot fail later report nothing.
  func advertise(_ service: AdvertisedService, onResult: @escaping @Sendable (Int32) -> Void) throws {
    try advertise(service)
  }
}

/// A registration DNS-SD refused at once.
struct BonjourRegistrationFailure: Error, Sendable {
  let type: String
  let code: Int32
}

/// `kDNSServiceErr_PolicyDenied`: macOS has not allowed this app on the local network.
let bonjourPolicyDenied: Int32 = -65_570

/// One service type whose latest DNS-SD result is an error (specs/orvlet-engine-lan-sharing.md,
/// "Registration results").
struct LANAdvertiseError: Encodable, Sendable, Equatable {
  let type: String
  let code: Int32
}

// MARK: - Clients and limits

/// Per-client limits (specs/orvlet-engine-lan-sharing.md, "Per-client rate limits").
struct LANLimits: Sendable {
  var connectionsPerClient = 4
  var requestsPerMinute = 120.0
  var burst = 30.0
  var failedKeys = 10
  var failureWindowSeconds = 600.0
  var lockoutSeconds = 600.0
  var totalConnections = 16
  var trackedClients = 256
}

/// What the gateway knows about one client address during a share. Metadata only.
struct LANClientStatus: Codable, Sendable, Equatable {
  let address: String
  let firstSeen: Double
  let lastSeen: Double
  let requests: Int
  let refused: Int
  let active: Int
  /// Seconds since 1970 until which this address is refused, when it is.
  let limitedUntil: Double?
}

final class LANClientRegistry: @unchecked Sendable {
  enum Admission: Equatable {
    case admitted
    case limited(retryAfter: Int, reason: String)
  }

  private struct Record {
    var firstSeen: Date
    var lastSeen: Date
    var requests = 0
    var refused = 0
    var active = 0
    var tokens: Double
    var refilled: Date
    var failures: [Date] = []
    var lockedUntil: Date?
  }

  private let limits: LANLimits
  private let now: @Sendable () -> Date
  private let lock = NSLock()
  private var records: [String: Record] = [:]

  init(limits: LANLimits, now: @escaping @Sendable () -> Date = { Date() }) {
    self.limits = limits; self.now = now
  }

  /// A new connection from `address`: counts it, or says why it is refused and for how long.
  /// `charge: false` (the key gateway) takes the request's token later, with `charge(_:)`, once the
  /// request passed its first checks.
  func admit(_ address: String, charge: Bool = true) -> Admission {
    lock.withLock {
      let time = now()
      var record = records[address] ?? Record(firstSeen: time, lastSeen: time, tokens: limits.burst, refilled: time)
      defer { records[address] = record; evict() }
      record.lastSeen = time
      record.tokens = min(limits.burst, record.tokens + time.timeIntervalSince(record.refilled) * limits.requestsPerMinute / 60)
      record.refilled = time
      if let until = record.lockedUntil, until > time {
        record.refused += 1
        return .limited(retryAfter: max(1, Int(until.timeIntervalSince(time).rounded(.up))), reason: "locked_out")
      }
      record.lockedUntil = nil
      guard record.active < limits.connectionsPerClient else {
        record.refused += 1
        return .limited(retryAfter: 1, reason: "too_many_connections")
      }
      if charge {
        guard record.tokens >= 1 else {
          record.refused += 1
          return .limited(retryAfter: max(1, Int(((1 - record.tokens) * 60 / limits.requestsPerMinute).rounded(.up))), reason: "rate_limited")
        }
        record.tokens -= 1
      }
      record.active += 1
      record.requests += 1
      return .admitted
    }
  }

  /// Takes one request from the address's rate; the seconds to wait when none is left.
  func charge(_ address: String) -> Int? {
    lock.withLock {
      guard var record = records[address] else { return nil }
      let time = now()
      record.tokens = min(limits.burst, record.tokens + time.timeIntervalSince(record.refilled) * limits.requestsPerMinute / 60)
      record.refilled = time
      defer { records[address] = record }
      guard record.tokens >= 1 else {
        record.refused += 1
        return max(1, Int(((1 - record.tokens) * 60 / limits.requestsPerMinute).rounded(.up)))
      }
      record.tokens -= 1
      return nil
    }
  }

  func release(_ address: String) {
    lock.withLock { if records[address] != nil { records[address]!.active = max(0, records[address]!.active - 1) } }
  }

  /// Whether this address is locked out now (checked before a TLS handshake).
  func isLockedOut(_ address: String) -> Bool { lockoutRemaining(address) != nil }

  /// The whole seconds left of this address's lockout, or nil when it is not locked out.
  func lockoutRemaining(_ address: String) -> Int? {
    lock.withLock {
      let time = now()
      guard let until = records[address]?.lockedUntil, until > time else { return nil }
      return max(1, Int(until.timeIntervalSince(time).rounded(.up)))
    }
  }

  /// A refusal after admission (a wrong key, a forbidden route).
  func refused(_ address: String) {
    lock.withLock { records[address]?.refused += 1 }
  }

  /// A wrong or missing key. Too many within the window lock the address out.
  func failedKey(_ address: String, create: Bool = false) {
    lock.withLock {
      let time = now()
      guard var record = records[address] ?? (create ? Record(firstSeen: time, lastSeen: time, tokens: 0, refilled: time) : nil) else { return }
      record.failures = record.failures.filter { time.timeIntervalSince($0) < limits.failureWindowSeconds } + [time]
      if record.failures.count >= limits.failedKeys {
        record.lockedUntil = time.addingTimeInterval(limits.lockoutSeconds)
        record.failures.removeAll()
      }
      records[address] = record
    }
  }

  func snapshot() -> [LANClientStatus] {
    lock.withLock {
      let time = now()
      return records.map { address, record in
        LANClientStatus(address: address, firstSeen: record.firstSeen.timeIntervalSince1970,
          lastSeen: record.lastSeen.timeIntervalSince1970, requests: record.requests, refused: record.refused,
          active: record.active, limitedUntil: record.lockedUntil.flatMap { $0 > time ? $0.timeIntervalSince1970 : nil })
      }.sorted { $0.lastSeen > $1.lastSeen }
    }
  }

  /// Keeps the table bounded: the addresses seen longest ago go first (never an active one).
  private func evict() {
    guard records.count > limits.trackedClients else { return }
    let idle = records.filter { $0.value.active == 0 }.sorted { $0.value.lastSeen < $1.value.lastSeen }
    for (address, _) in idle.prefix(records.count - limits.trackedClients) { records.removeValue(forKey: address) }
  }
}

// MARK: - Gateway

/// A named LAN key (row 2369).
struct LANNamedKey: Codable, Sendable, Equatable {
  let name: String
  let key: String
  /// What the key may do: `inference` (chat and embeddings) and `models:read`. Nil means both (a key made before scopes existed).
  var scopes: [String]? = nil
}

final class LANGateway: @unchecked Sendable {
  /// LAN sharing (one LAN key, a LAN address, Bonjour), or the key gateway for other programs on
  /// this Mac (named and agent API keys, 127.0.0.1 only; specs/orvlet-engine-api-keys.md).
  enum Mode: Sendable {
    case lan
    case keys(EngineKeyTable)
  }

  struct Configuration: Sendable, Equatable {
    var address: String
    var preferredPort: UInt16
    var key: String
    var advertise = true
    var advertiseOpenAI = false
    var serviceName = "Orvlet Engine"
    /// Passkey session enforcement per HTTP request (row 1515); nil or not required = LAN key only.
    var passkey: EngineLANSharing.PasskeyParameters? = nil
    /// Further named LAN keys (row 2369), each revocable on its own by leaving the list; the name is logged, never the key.
    var extraKeys: [LANNamedKey] = []
  }

  /// The header a LAN client presents its passkey session token in while gating is required.
  static let passkeySessionHeader = "x-orvlet-passkey-session"

  /// The header a forwarded request carries so the engine never loads or replaces a model for it.
  static let noLoadHeader = "x-orvlet-model-load"
  static let maximumBodyBytes = LocalAPIRequest.maximumBodyBytes
  /// The only routes served over the network.
  static let allowedRoutes: [(method: String, path: String)] = [
    ("GET", "/v1/models"), ("POST", "/v1/chat/completions"), ("POST", "/v1/messages"), ("POST", "/v1/embeddings"),
  ]

  /// Whether a loopback request may load or replace a model (false when LAN sharing forwarded it).
  static func allowsModelLoad(_ headers: [String: String]) -> Bool {
    headers[noLoadHeader]?.lowercased() != "never"
  }

  static func validKey(_ key: String) -> Bool {
    let prefix = "orvlet-lan-"
    guard key.hasPrefix(prefix) else { return false }
    let hex = key.dropFirst(prefix.count)
    return hex.utf8.count == 64 && hex.utf8.allSatisfy { (48...57).contains($0) || (97...102).contains($0) }
  }

  let configuration: Configuration
  let clients: LANClientRegistry
  let mode: Mode
  /// HTTPS for LAN sharing: the LAN listener is an `NWListener` with TLS (specs/orvlet-engine-lan-sharing.md, "HTTPS").
  let tls: LANTLSIdentity?
  /// Key gateway: the in-process secret that makes the loopback API trust the forwarded key id
  /// (specs/engine-api-mcp-tools.md). Never logged, never leaves the process.
  private let gatewaySecret: String?
  /// Key gateway: requests asking for MCP tools may hold at most this many connections.
  static let maximumMCPConnections = 8
  private let mcpSlots = DispatchSemaphore(value: LANGateway.maximumMCPConnections)
  /// HTTPS: handshakes in progress, per address and in all, and how long one may take.
  static let maximumHandshakesPerAddress = 4
  static let maximumHandshakes = 16
  static let handshakeSeconds: Double = 10
  private var handshakes: [String: Int] = [:]
  private var tlsListener: NWListener?
  /// Connections at a time, and refusals answered at a time.
  private let capacity: DispatchSemaphore
  private let refusals = DispatchSemaphore(value: 8)
  private let onKeyUsed: (@Sendable (String) -> Void)?
  /// Log event prefix: `lan.` or `apikeys.`.
  private var logName: String { if case .keys = mode { return "apikeys" }; return "lan" }
  private let upstreamPort: UInt16
  private let upstreamTokenValue: String
  /// The engine's current token when it can be rotated (row 2284); the fixed value otherwise.
  private let tokenSource: (@Sendable () -> String)?
  private var upstreamToken: String { tokenSource?() ?? upstreamTokenValue }
  private let responder: (any LocalModelResponding)?
  private let embeddingResponder: (any LocalEmbeddingResponding)?
  private let log: EngineLog?
  private let advertiser: any ServiceAdvertising
  private let limits: LANLimits
  private let allowLoopbackForTesting: Bool
  private let lock = NSLock()
  private var listener: Int32 = -1
  private var wakeup: (read: Int32, write: Int32) = (-1, -1)
  private var connections: [UUID: Int32] = [:]
  /// The key id each key-gateway connection authenticated with.
  private var connectionKeys: [UUID: String] = [:]
  /// Passkey enforcement (row 1515): token hash (base64url SHA-256) to expiry in milliseconds.
  private var passkeyRequired = false
  private var passkeySessions: [String: Double] = [:]
  private var loop: Thread?
  private let loopExited = DispatchSemaphore(value: 0)
  private var boundPort: UInt16 = 0
  /// Service types registered with Bonjour, and those whose latest DNS-SD result is an error.
  private var services: [String] = []
  private var serviceFailures: [String: Int32] = [:]
  private var started: Date?

  /// The port bound (the preferred one or the next free one); 0 before start.
  var port: UInt16 { lock.withLock { boundPort } }
  /// Service types registered with Bonjour now (not those whose latest result is an error).
  var advertised: [String] { lock.withLock { services.filter { serviceFailures[$0] == nil } } }
  /// Registered types whose latest DNS-SD result is an error (for example -65570 without Local Network access).
  var advertiseErrors: [LANAdvertiseError] {
    lock.withLock { services.compactMap { type in serviceFailures[type].map { LANAdvertiseError(type: type, code: $0) } } }
  }
  var startedAt: Date? { lock.withLock { started } }

  /// `allowLoopbackForTesting` lets tests bind 127.0.0.1; the control channel can never set it.
  init(configuration: Configuration, upstreamPort: UInt16, upstreamToken: String,
    responder: (any LocalModelResponding)?, embeddingResponder: (any LocalEmbeddingResponding)? = nil,
    log: EngineLog?, advertiser: any ServiceAdvertising, limits: LANLimits = LANLimits(),
    allowLoopbackForTesting: Bool = false, now: @escaping @Sendable () -> Date = { Date() }, mode: Mode = .lan,
    tls: LANTLSIdentity? = nil, gatewaySecret: String? = nil, onKeyUsed: (@Sendable (String) -> Void)? = nil,
    tokenSource: (@Sendable () -> String)? = nil) {
    self.configuration = configuration
    self.mode = mode
    self.tls = tls
    self.gatewaySecret = gatewaySecret
    self.capacity = DispatchSemaphore(value: limits.totalConnections)
    self.onKeyUsed = onKeyUsed
    self.upstreamPort = upstreamPort
    self.upstreamTokenValue = upstreamToken
    self.tokenSource = tokenSource
    self.responder = responder
    self.embeddingResponder = embeddingResponder
    self.log = log
    self.advertiser = advertiser
    self.limits = limits
    self.allowLoopbackForTesting = allowLoopbackForTesting
    self.clients = LANClientRegistry(limits: limits, now: now)
    if let passkey = configuration.passkey {
      passkeyRequired = passkey.required
      passkeySessions = Dictionary(passkey.sessions.map { ($0.tokenHash, $0.expiresAt) }, uniquingKeysWith: { _, last in last })
    }
    log?.redact(configuration.key)
    for extra in configuration.extraKeys { log?.redact(extra.key) }
  }

  /// Replaces the enforced passkey session set (a mint, revocation or gating change in Main).
  func updatePasskeySessions(_ parameters: EngineLANSharing.PasskeyParameters) throws {
    try EngineLANSharing.validatePasskey(parameters)
    lock.withLock {
      passkeyRequired = parameters.required
      passkeySessions = Dictionary(parameters.sessions.map { ($0.tokenHash, $0.expiresAt) }, uniquingKeysWith: { _, last in last })
    }
  }

  /// While passkey gating is required, the request's session token must hash to a live session.
  private func passkeyAllowed(_ headers: [String: String]) -> Bool {
    let state: (required: Bool, sessions: [String: Double]) = lock.withLock { (passkeyRequired, passkeySessions) }
    guard state.required else { return true }
    guard let token = headers[Self.passkeySessionHeader], !token.isEmpty, token.utf8.count <= 512 else { return false }
    log?.redact(token)
    let hash = Data(SHA256.hash(data: Data(token.utf8))).base64EncodedString()
      .replacingOccurrences(of: "+", with: "-").replacingOccurrences(of: "/", with: "_")
      .replacingOccurrences(of: "=", with: "")
    guard let expiresAt = state.sessions[hash] else { return false }
    return expiresAt > Date().timeIntervalSince1970 * 1000
  }

  var isRunning: Bool { lock.withLock { listener >= 0 || tlsListener != nil } }
  var scheme: String { tls == nil ? "http" : "https" }

  /// Binds the address (preferred port or the next free one), starts serving and advertises.
  @discardableResult
  func start() throws -> UInt16 {
    if case .keys = mode { return try startKeyGateway() }
    guard Self.validKey(configuration.key) else {
      throw CoreFailure(code: "invalid_input", message: "The LAN key must be orvlet-lan- followed by 64 lowercase hexadecimal characters.")
    }
    guard configuration.preferredPort >= 1024 else {
      throw CoreFailure(code: "invalid_input", message: "The sharing port must be from 1024 to 65535.")
    }
    let kind = LANAddressPolicy.classify(configuration.address)
    switch kind {
    case .lan, .tailscale: break
    case .loopback where allowLoopbackForTesting: break
    case .wildcard: throw CoreFailure(code: "invalid_input", message: "Sharing never listens on every address. Choose one of this Mac's local network addresses.")
    case .loopback: throw CoreFailure(code: "invalid_input", message: "Sharing needs a local network address; 127.0.0.1 is this Mac only.")
    case .publicAddress: throw CoreFailure(code: "invalid_input", message: "\(configuration.address) is a public address. Sharing listens only on a local network or Tailscale address.")
    case .invalid: throw CoreFailure(code: "invalid_input", message: "\(configuration.address) is not an IPv4 address this Mac can share on.")
    }
    let interface = LANAddressPolicy.interface(holding: configuration.address)
    guard interface != nil || (kind == .loopback && allowLoopbackForTesting) else {
      throw CoreFailure(code: "invalid_input", message: "\(configuration.address) is no longer an address of this Mac. Choose another.")
    }
    guard lock.withLock({ listener < 0 && tlsListener == nil }) else { throw CoreFailure(code: "invalid_input", message: "Sharing is already on.") }
    if let tls { return try startTLS(tls, interface: interface) }
    // Binding probes ports (up to 200 ms each), so it runs without the gateway lock.
    let candidate = try PortAutoSelect.bind(address: configuration.address, preferred: configuration.preferredPort)
    let bound = try lock.withLock { () throws -> PortAutoSelect.Bound in
      let bound = candidate
      guard listener < 0 else { close(bound.descriptor); throw CoreFailure(code: "invalid_input", message: "Sharing is already on.") }
      var pipeFDs: [Int32] = [-1, -1]
      guard pipe(&pipeFDs) == 0 else {
        close(bound.descriptor)
        throw CoreFailure(code: "provider_failure", message: "Sharing could not start: \(String(cString: strerror(errno))).")
      }
      _ = fcntl(pipeFDs[0], F_SETFD, FD_CLOEXEC); _ = fcntl(pipeFDs[1], F_SETFD, FD_CLOEXEC)
      listener = bound.descriptor
      wakeup = (pipeFDs[0], pipeFDs[1])
      boundPort = bound.port
      started = Date()
      return bound
    }
    let wake = wakeup.read
    let thread = Thread { [self] in acceptLoop(bound.descriptor, wake: wake) }
    thread.name = "orvlet-engine-lan"
    lock.withLock { loop = thread }
    thread.start()
    advertise(port: bound.port, interface: interface)
    return bound.port
  }

  /// Registers the Bonjour services for a started share and logs `lan.started`.
  private func advertise(port: UInt16, interface: (name: String, index: UInt32)?) {
    var registered: [String] = []
    if configuration.advertise {
      let txt = ["path": "/v1", "api": "openai", "auth": "key", "version": OrvletEngineMain.version, "scheme": scheme]
      let types = ["_orvlet._tcp"] + (configuration.advertiseOpenAI ? ["_openai._tcp"] : [])
      // Each type is listed before it registers, so a result arriving at once finds it.
      lock.withLock { services = types; serviceFailures = [:] }
      for type in types {
        do {
          try advertiser.advertise(AdvertisedService(name: Self.serviceName(configuration.serviceName), type: type,
            port: port, interfaceIndex: interface?.index ?? 0, txt: txt)) { [weak self] code in
            self?.registrationResult(type: type, code: code)
          }
          registered.append(type)
        } catch {
          let code = (error as? BonjourRegistrationFailure)?.code
          lock.withLock { services.removeAll { $0 == type } }
          logAdvertiseFailure(type: type, code: code)
        }
      }
    }
    lock.withLock {
      services = services.filter { registered.contains($0) }
      registered = registered.filter { serviceFailures[$0] == nil }
    }
    log?.info("lan.started", ["address": .string(configuration.address), "port": .int(Int(port)), "scheme": .string(scheme),
      "preferredPort": .int(Int(configuration.preferredPort)), "advertised": .string(registered.joined(separator: ","))])
  }

  /// A later DNS-SD result for one registration: an error takes the type out of `advertised` until
  /// a success brings it back (macOS retries a registration it denied once the user allows Orvlet).
  private func registrationResult(type: String, code: Int32) {
    let changed = lock.withLock { () -> Bool in
      guard services.contains(type) else { return false }
      let previous = serviceFailures[type]
      serviceFailures[type] = code == 0 ? nil : code
      return previous != serviceFailures[type]
    }
    guard changed else { return }
    if code == 0 {
      log?.info("lan.advertised", ["type": .string(type)])
    } else {
      logAdvertiseFailure(type: type, code: code)
    }
  }

  private func logAdvertiseFailure(type: String, code: Int32?) {
    var fields: [String: EngineLogValue] = ["type": .string(type)]
    if let code { fields["code"] = .int(Int(code)) }
    if code == bonjourPolicyDenied { fields["reason"] = .string("local_network_denied") }
    log?.warn("lan.advertise_failed", fields)
  }

  /// HTTPS: an `NWListener` with TLS on the chosen address, the preferred port or one of the next
  /// nine (skipping ports another program listens on). Each TLS connection that completes its
  /// handshake is bridged to a local socket pair and served like an HTTP connection.
  private func startTLS(_ identity: LANTLSIdentity, interface: (name: String, index: UInt32)?) throws -> UInt16 {
    guard let host = IPv4Address(configuration.address) else {
      throw CoreFailure(code: "invalid_input", message: "\(configuration.address) is not an IPv4 address.")
    }
    var parsed = in_addr()
    _ = inet_pton(AF_INET, configuration.address, &parsed)
    let ports = PortAutoSelect.candidates(preferred: configuration.preferredPort)
    var chosen: (listener: NWListener, port: UInt16)?
    for port in ports {
      if PortAutoSelect.accepts(parsed, port: port) { continue }
      let parameters = NWParameters(tls: identity.options())
      parameters.requiredLocalEndpoint = .hostPort(host: .ipv4(host), port: NWEndpoint.Port(rawValue: port)!)
      parameters.allowLocalEndpointReuse = true
      guard let candidate = try? NWListener(using: parameters) else { continue }
      let settled = DispatchSemaphore(value: 0)
      nonisolated(unsafe) var ready = false
      candidate.stateUpdateHandler = { state in
        switch state {
        case .ready: ready = true; settled.signal()
        case .failed, .cancelled: settled.signal()
        default: break
        }
      }
      candidate.newConnectionHandler = { [weak self] connection in self?.acceptTLS(connection) }
      candidate.start(queue: LANTLSBridge.bridgeQueue)
      if settled.wait(timeout: .now() + 3) == .success, ready {
        candidate.stateUpdateHandler = nil
        chosen = (candidate, port)
        break
      }
      candidate.cancel()
    }
    guard let chosen else {
      let last = ports.last ?? configuration.preferredPort
      throw CoreFailure(code: "busy_service", message: "Ports \(configuration.preferredPort)–\(last) on \(configuration.address) are all in use. Choose another port.")
    }
    let taken = lock.withLock { () -> Bool in
      guard listener < 0, tlsListener == nil else { return false }
      tlsListener = chosen.listener
      boundPort = chosen.port
      started = Date()
      return true
    }
    guard taken else { chosen.listener.cancel(); throw CoreFailure(code: "invalid_input", message: "Sharing is already on.") }
    advertise(port: chosen.port, interface: interface)
    return chosen.port
  }

  /// A TLS connection: served once its handshake completes; one that fails it (plain HTTP, an
  /// untrusting client) never reaches the gateway.
  private func acceptTLS(_ connection: NWConnection) {
    // Admission before the handshake: a locked-out address, or too many handshakes, gets none.
    let address = LANTLSBridge.peerAddress(connection)
    let admitted = lock.withLock { () -> Bool in
      guard (handshakes[address] ?? 0) < Self.maximumHandshakesPerAddress,
        handshakes.values.reduce(0, +) < Self.maximumHandshakes else { return false }
      handshakes[address, default: 0] += 1
      return true
    }
    guard admitted, !clients.isLockedOut(address) else {
      if admitted { endHandshake(address) }
      connection.cancel()
      return
    }
    let finished = LANTLSHandshake()
    DispatchQueue.global().asyncAfter(deadline: .now() + Self.handshakeSeconds) { [weak self] in
      guard finished.finish() else { return }
      self?.endHandshake(address)
      connection.cancel()
    }
    connection.stateUpdateHandler = { [weak self] state in
      guard let self else { connection.cancel(); return }
      switch state {
      case .ready:
        guard finished.finish() else { connection.cancel(); return }
        endHandshake(address)
        connection.stateUpdateHandler = nil
        var pair: [Int32] = [-1, -1]
        guard socketpair(AF_UNIX, SOCK_STREAM, 0, &pair) == 0 else { connection.cancel(); return }
        for descriptor in pair { _ = fcntl(descriptor, F_SETFD, FD_CLOEXEC) }
        var yes: Int32 = 1
        _ = setsockopt(pair[1], SOL_SOCKET, SO_NOSIGPIPE, &yes, socklen_t(MemoryLayout<Int32>.size))
        LANTLSBridge(connection: connection, descriptor: pair[1]).start()
        self.handleAccepted(pair[0], address: LANTLSBridge.peerAddress(connection))
      case .failed, .cancelled:
        if finished.finish() { endHandshake(address) }
        connection.cancel()
      default: break
      }
    }
    connection.start(queue: LANTLSBridge.bridgeQueue)
  }

  private func endHandshake(_ address: String) {
    lock.withLock {
      let left = (handshakes[address] ?? 1) - 1
      handshakes[address] = left > 0 ? left : nil
    }
  }

  /// The key gateway: 127.0.0.1 only, the requested port when it is free, else a kernel-chosen one.
  private func startKeyGateway() throws -> UInt16 {
    guard lock.withLock({ listener < 0 }) else { throw CoreFailure(code: "invalid_input", message: "The key gateway is already running.") }
    let candidate: PortAutoSelect.Bound
    if configuration.preferredPort >= 1024 {
      // A fixed port or nothing: moving elsewhere would leave clients talking to whatever took it.
      guard let exact = try? PortAutoSelect.bind(address: "127.0.0.1", preferred: configuration.preferredPort, attempts: 1) else {
        throw CoreFailure(code: "busy_service", message: "Port \(configuration.preferredPort) is in use by another program. Orvlet does not move API keys to another port: free it, choose another port, or turn off the fixed port.")
      }
      candidate = exact
    } else {
      candidate = try PortAutoSelect.bindEphemeral(address: "127.0.0.1")
    }
    let bound = try lock.withLock { () throws -> PortAutoSelect.Bound in
      let bound = candidate
      guard listener < 0 else { close(bound.descriptor); throw CoreFailure(code: "invalid_input", message: "The key gateway is already running.") }
      var pipeFDs: [Int32] = [-1, -1]
      guard pipe(&pipeFDs) == 0 else {
        close(bound.descriptor)
        throw CoreFailure(code: "provider_failure", message: "The key gateway could not start: \(String(cString: strerror(errno))).")
      }
      _ = fcntl(pipeFDs[0], F_SETFD, FD_CLOEXEC); _ = fcntl(pipeFDs[1], F_SETFD, FD_CLOEXEC)
      listener = bound.descriptor
      wakeup = (pipeFDs[0], pipeFDs[1])
      boundPort = bound.port
      started = Date()
      return bound
    }
    let wake = wakeup.read
    let thread = Thread { [self] in acceptLoop(bound.descriptor, wake: wake) }
    thread.name = "orvlet-engine-apikeys"
    lock.withLock { loop = thread }
    thread.start()
    log?.info("apikeys.started", ["port": .int(Int(bound.port)), "fixed": .bool(configuration.preferredPort >= 1024)])
    return bound.port
  }

  /// Cuts off the key-gateway connections whose key is no longer valid (revoked or expired): the
  /// relay sees the hang-up and closes its upstream connection, which cancels the generation.
  func closeConnections(keeping valid: (String) -> Bool) {
    let doomed = lock.withLock { () -> [Int32] in
      connectionKeys.compactMap { id, key in valid(key) ? nil : connections[id] }
    }
    for descriptor in doomed { shutdown(descriptor, SHUT_RDWR) }
  }

  /// Stops listening, withdraws the Bonjour registrations and closes every LAN connection.
  func stop(reason: String) {
    let (owned, wake, open, thread, secure) = lock.withLock { () -> (Int32, (read: Int32, write: Int32), [Int32], Thread?, NWListener?) in
      let state = (listener, wakeup, Array(connections.values), loop, tlsListener)
      listener = -1; wakeup = (-1, -1); loop = nil; tlsListener = nil
      return state
    }
    if let secure {
      secure.cancel()
      advertiser.withdrawAll()
      lock.withLock { services = []; serviceFailures = [:] }
      for descriptor in open { shutdown(descriptor, SHUT_RDWR) }
      log?.info("\(logName).stopped", ["reason": .string(reason)])
      return
    }
    guard owned >= 0 else { return }
    advertiser.withdrawAll()
    lock.withLock { services = []; serviceFailures = [:] }
    if wake.write >= 0 { var byte: UInt8 = 0; _ = Darwin.write(wake.write, &byte, 1) }
    shutdown(owned, SHUT_RDWR)
    for descriptor in open { shutdown(descriptor, SHUT_RDWR) }
    let exited = thread == nil || loopExited.wait(timeout: .now() + 5) == .success
    if exited {
      close(owned)
      if wake.read >= 0 { close(wake.read) }
      if wake.write >= 0 { close(wake.write) }
    }
    log?.info("\(logName).stopped", ["reason": .string(reason)])
  }

  static func serviceName(_ name: String) -> String {
    let cleaned = String(name.unicodeScalars.filter { $0.value >= 32 && $0.value != 127 }.map(Character.init))
      .trimmingCharacters(in: .whitespaces)
    var result = ""
    for character in cleaned where (result + String(character)).utf8.count <= 63 { result.append(character) }
    return result.isEmpty ? "Orvlet Engine" : result
  }

  // MARK: Accepting

  private func acceptLoop(_ socketFD: Int32, wake: Int32) {
    defer { loopExited.signal() }
    while true {
      var fds = [pollfd(fd: socketFD, events: Int16(POLLIN), revents: 0), pollfd(fd: wake, events: Int16(POLLIN), revents: 0)]
      let ready = fds.withUnsafeMutableBufferPointer { poll($0.baseAddress, 2, -1) }
      if ready < 0 { if errno == EINTR { continue }; break }
      if fds[1].revents != 0 { break }
      if fds[0].revents == 0 { continue }
      var peer = sockaddr_in()
      var length = socklen_t(MemoryLayout<sockaddr_in>.size)
      let client = withUnsafeMutablePointer(to: &peer) {
        $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { accept(socketFD, $0, &length) }
      }
      if client < 0 { if errno == EINTR || errno == ECONNABORTED { continue }; break }
      _ = fcntl(client, F_SETFD, FD_CLOEXEC)
      var buffer = [CChar](repeating: 0, count: Int(INET_ADDRSTRLEN))
      var peerAddress = peer.sin_addr
      let address = inet_ntop(AF_INET, &peerAddress, &buffer, socklen_t(INET_ADDRSTRLEN)).map { String(cString: $0) } ?? "unknown"
      handleAccepted(client, address: address)
    }
  }

  /// One accepted connection (TCP, or the gateway's end of a TLS bridge): admitted and served on its
  /// own thread, or refused with 429/503.
  private func handleAccepted(_ client: Int32, address: String) {
    var yes: Int32 = 1
    do {
      var receiveTimeout = timeval(tv_sec: 5, tv_usec: 0)
      _ = setsockopt(client, SOL_SOCKET, SO_RCVTIMEO, &receiveTimeout, socklen_t(MemoryLayout<timeval>.size))
      var sendTimeout = timeval(tv_sec: 300, tv_usec: 0)
      _ = setsockopt(client, SOL_SOCKET, SO_SNDTIMEO, &sendTimeout, socklen_t(MemoryLayout<timeval>.size))
      _ = setsockopt(client, SOL_SOCKET, SO_NOSIGPIPE, &yes, socklen_t(MemoryLayout<Int32>.size))
      var keyMode = false
      if case .keys = mode { keyMode = true }
      let admission: LANClientRegistry.Admission? = capacity.wait(timeout: .now()) == .success ? clients.admit(address, charge: !keyMode) : nil
      if admission != .admitted {
        if admission != nil { capacity.signal() }
        // Refused before its request is read: answered on a short-lived thread that reads the
        // request head first (so the reply is not lost to a reset), at most eight at a time.
        guard refusals.wait(timeout: .now()) == .success else { close(client); return }
        let (status, reason, retryAfter, message): (Int, String, Int, String)
        switch admission {
        case .limited(let seconds, let why)?: (status, reason, retryAfter, message) = (429, why, seconds, "Too many requests from this device. Try again later.")
        default: (status, reason, retryAfter, message) = (503, "capacity", 2, "Too many devices are connected. Try again shortly.")
        }
        Thread.detachNewThread { [self] in
          var quick = timeval(tv_sec: 1, tv_usec: 0)
          _ = setsockopt(client, SOL_SOCKET, SO_RCVTIMEO, &quick, socklen_t(MemoryLayout<timeval>.size))
          var isHead = false
          if case .success(let head) = Self.readHead(client) { isHead = head.method == "HEAD" }
          refuse(client, address: address, head: isHead, status: status, reason: reason, message: message,
            headers: ["Retry-After": String(retryAfter)], counted: false)
          Self.lingerClose(client)
          self.refusals.signal()
        }
        return
      }
      let id = UUID()
      lock.withLock { connections[id] = client }
      Thread.detachNewThread { [self] in
        let started = ContinuousClock.now
        let status = serve(client, address: address, connection: id)
        if let status {
          let elapsed = started.duration(to: .now).components
          var fields: [String: EngineLogValue] = ["client": .string(address), "method": .string(status.method), "route": .string(status.route),
            "status": .int(status.code), "durationMs": .double(Double(elapsed.seconds) * 1000 + Double(elapsed.attoseconds) / 1e15)]
          if let name = status.lanKeyName { fields["keyName"] = .string(name) }
          if let key = status.key { fields["keyId"] = .string(key.id); fields["kind"] = .string(key.kind.rawValue) }
          log?.info("\(logName).request", fields)
        }
        lock.withLock { _ = connections.removeValue(forKey: id); _ = connectionKeys.removeValue(forKey: id) }
        Self.lingerClose(client)
        clients.release(address)
        self.capacity.signal()
      }
    }
  }

  // MARK: One connection

  private struct Served { let method: String; let route: String; let code: Int; var key: EngineKeyTable.Entry? = nil; var lanKeyName: String? = nil }

  private struct Head {
    let method: String
    let path: String
    let headers: [String: String]
    var body: Data
    let length: Int
    /// The query string (without `?`), forwarded only for stored-response reads (event replay).
    var query: String? = nil
  }

  /// Serves one connection on its own thread; nil when the reply was a logged refusal.
  private func serve(_ client: Int32, address: String, connection: UUID) -> Served? {
    let head: Head
    switch Self.readHead(client) {
    case .failure(let status):
      refuse(client, address: address, status: status, reason: status == 411 ? "chunked_body" : "malformed",
        message: status == 411 ? "Send the request body with a Content-Length." : "Malformed HTTP request.")
      return nil
    case .success(let value): head = value
    }
    // A HEAD request is answered with headers only, whatever the status.
    let isHead = head.method == "HEAD"
    guard head.headers["origin"] == nil else {
      refuse(client, address: address, head: isHead, status: 403, reason: "origin", message: "Browser-origin requests are not accepted over the network.")
      return nil
    }
    let route = head.path.hasSuffix("/") && head.path.count > 1 ? String(head.path.dropLast()) : head.path
    var key: EngineKeyTable.Entry?
    var lanKeyName: String?
    switch mode {
    case .lan:
      lanKeyName = matchedKeyName(head.headers)
      guard lanKeyName != nil else {
        clients.failedKey(address)
        refuse(client, address: address, head: isHead, status: 401, reason: "key", message: "A valid LAN key is required. Use Authorization: Bearer or x-api-key.")
        return nil
      }
      guard passkeyAllowed(head.headers) else {
        refuse(client, address: address, head: isHead, status: 401, reason: "passkey", message: "A valid passkey session is required. Sign in with a passkey in Orvlet and send its session token in x-orvlet-passkey-session.")
        return nil
      }
      guard Self.allowedRoutes.contains(where: { $0.method == head.method && $0.path == route }) else {
        let known = Self.allowedRoutes.contains { $0.path == route } || Self.isEngineRoute(route)
        refuse(client, address: address, head: isHead, status: known ? 403 : 404, reason: known ? "route" : "unknown_route",
          message: known ? "This route is not available over the network." : "Unknown endpoint \(head.method) \(route).")
        return nil
      }
      // A key made with scopes reaches only the routes those scopes allow (row 2369); the primary key and keys without scopes reach all.
      if let name = lanKeyName, let scopes = configuration.extraKeys.first(where: { $0.name == name })?.scopes {
        let needed = EngineKeyTable.routes.first(where: { $0.method == head.method && $0.path == route })?.scope ?? .inference
        guard scopes.contains(needed.rawValue) else {
          refuse(client, address: address, head: isHead, status: 403, reason: "scope",
            message: "The LAN key '\(name)' does not have the \(needed.rawValue) scope.")
          return nil
        }
      }
    case .keys(let table):
      // Browser defenses (DNS rebinding, no-cors requests): only this Mac's loopback names, no browser fetch
      // metadata. Browsers send Sec-Fetch-Site on every request to a loopback address; a lone Sec-Fetch-Mode
      // is what Node.js's built-in fetch sends on every request, so it alone is not a browser.
      let port = lock.withLock { boundPort }
      guard let host = head.headers["host"]?.lowercased(), ["127.0.0.1:\(port)", "localhost:\(port)"].contains(host) else {
        refuse(client, address: address, head: isHead, status: 403, reason: "host", message: "Use 127.0.0.1 or localhost with this port.")
        return nil
      }
      guard head.headers["sec-fetch-site"] == nil else {
        refuse(client, address: address, head: isHead, status: 403, reason: "browser", message: "Browser requests are not accepted.")
        return nil
      }
      // The rate is charged only now, so refused browser requests do not use it up.
      if let retryAfter = clients.charge(address) {
        refuse(client, address: address, head: isHead, status: 429, reason: "rate_limited",
          message: "Too many requests. Try again later.", headers: ["Retry-After": String(retryAfter)])
        return nil
      }
      // Authentication comes first: a valid key is never locked out (knowing a key's public id must
      // not let anyone block it). Wrong keys are slowed by their own bucket, not 127.0.0.1.
      let bucket = EngineKeyTable.suppliedKey(head.headers).map(EngineKeyTable.lockoutBucket)
      switch table.authenticate(head.headers) {
      case nil:
        if let bucket, let remaining = clients.lockoutRemaining(bucket) {
          refuse(client, address: address, head: isHead, status: 429, reason: "locked_out",
            message: "Too many wrong keys. Try again later.", headers: ["Retry-After": String(remaining)])
          return nil
        }
        // Only a wrong key counts toward the lockout: a program that sent none locks nobody out.
        if let bucket { clients.failedKey(bucket, create: true) }
        refuse(client, address: address, head: isHead, status: 401, reason: "key",
          message: "A valid Orvlet Engine API key is required. Use Authorization: Bearer or x-api-key.")
        return nil
      case .expired?:
        refuse(client, address: address, head: isHead, status: 401, reason: "expired", message: "This API key has expired. Create a new one in Orvlet.")
        return nil
      case .key(let entry)?:
        key = entry
      }
      // Video routes carry ids; the scope table lists each shape once.
      let shape = EngineAPIVideoBroker.gatewayPattern(route) ?? ResponsesAPI.gatewayPattern(route) ?? route
      guard let allowed = EngineKeyTable.routes.first(where: { $0.method == head.method && $0.path == shape }) else {
        let known = EngineKeyTable.routes.contains { $0.path == shape } || Self.isEngineRoute(route)
        refuse(client, address: address, head: isHead, status: known ? 403 : 404, reason: known ? "route" : "unknown_route",
          message: known ? "This route is not available to API keys." : "Unknown endpoint \(head.method) \(route).")
        return nil
      }
      guard key!.scopes.contains(allowed.scope) else {
        refuse(client, address: address, head: isHead, status: 403, reason: "scope",
          message: "This API key does not have the \(allowed.scope.rawValue) scope.")
        return nil
      }
      lock.withLock { connectionKeys[connection] = key!.id }
      onKeyUsed?(key!.id)
    }
    guard head.length <= Self.maximumBodyBytes else {
      refuse(client, address: address, head: isHead, status: 413, reason: "body_size", message: "Request body exceeds this endpoint's limit.")
      return nil
    }
    var request = head
    if request.body.count < request.length {
      guard let body = Self.readBody(client, have: request.body, length: request.length) else {
        refuse(client, address: address, head: isHead, status: 400, reason: "body", message: "Incomplete HTTP request body.")
        return nil
      }
      request.body = body
    }
    request.body = request.body.prefix(request.length)
    if route == "/v1/models" {
      let body = blocking { await self.models() }
      Self.send(client, status: 200, body: body, head: isHead)
      return Served(method: head.method, route: route, code: 200, key: key, lanKeyName: lanKeyName)
    }
    if ["/v1/chat/completions", "/v1/messages", "/v1/responses", "/v1/completions", "/api/v1/chat"].contains(route) {
      let body = request.body
      if let refusal = blocking({ await self.checkLoadedModel(body) }) {
        refuse(client, address: address, head: isHead, status: refusal.status, reason: "model", message: refusal.message)
        return nil
      }
    }
    // Requests that may wait for tool approvals hold at most a few of the gateway's connections.
    var holdsMCPSlot = false
    if case .keys = mode, Self.asksForMCPTools(request.body) {
      guard mcpSlots.wait(timeout: .now()) == .success else {
        refuse(client, address: address, head: isHead, status: 429, reason: "mcp_busy",
          message: "Too many requests with MCP tools are waiting. Try again shortly.", headers: ["Retry-After": "5"])
        return nil
      }
      holdsMCPSlot = true
    }
    defer { if holdsMCPSlot { mcpSlots.signal() } }
    // An invalid priority is refused here as the loopback API would (specs/orvlet-engine-serving.md).
    if EngineRequestPriority.readsPriority(method: request.method, path: route),
      (try? EngineRequestPriority.header(request.headers)) == nil, request.headers[EngineRequestPriority.header] != nil {
      refuse(client, address: address, head: isHead, status: 400, reason: "priority", message: EngineRequestPriority.invalidHeaderMessage)
      return nil
    }
    let caller = key.map { "key:" + $0.id } ?? "lan:" + address
    let code = relay(request, route: route, client: client, key: key?.id, caller: caller)
    return Served(method: head.method, route: route, code: code, key: key, lanKeyName: lanKeyName)
  }

  /// Whether a body asks for MCP tools (Responses `tools` of type mcp, LM Studio `integrations`).
  static func asksForMCPTools(_ body: Data) -> Bool {
    guard let object = try? JSONSerialization.jsonObject(with: body) as? [String: Any] else { return false }
    if let integrations = object["integrations"], !(integrations is NSNull) { return true }
    return (object["tools"] as? [[String: Any]])?.contains { $0["type"] as? String == "mcp" } == true
  }

  /// Every engine route that is not offered over the network.
  static func isEngineRoute(_ path: String) -> Bool {
    EngineMonitor.route(for: path) != nil || OllamaCompatibleAPI.route(for: path) != nil || TypedDecisionAPI.matches(path)
      || ["/health", "/v1/audio/transcriptions", "/v1/audio/speech", "/v1/audio/voices", "/metrics"].contains(path)
      || path.hasPrefix("/v1/") || path.hasPrefix("/orvlet/") || path.hasPrefix("/api/")
  }

  /// The name of the LAN key the request presented (`"primary"` for the main key), or nil.
  private func matchedKeyName(_ headers: [String: String]) -> String? {
    var supplied: String?
    if let authorization = headers["authorization"] {
      let parts = authorization.split(separator: " ", omittingEmptySubsequences: false)
      guard parts.count == 2, parts[0].lowercased() == "bearer" else { return nil }
      supplied = String(parts[1])
    }
    if let apiKey = headers["x-api-key"] {
      if let supplied, supplied != apiKey { return nil }
      supplied = apiKey
    }
    guard let supplied else { return nil }
    // Every key is compared in constant time and the whole list is always walked.
    var matched: String?
    for (name, key) in [("primary", configuration.key)] + configuration.extraKeys.map({ ($0.name, $0.key) }) {
      guard supplied.utf8.count == key.utf8.count else { continue }
      if zip(supplied.utf8, key.utf8).reduce(UInt8(0), { $0 | ($1.0 ^ $1.1) }) == 0, matched == nil { matched = name }
    }
    return matched
  }

  /// The loaded chat model and the configured embedding encoder, as `/v1/models` JSON.
  private func models() async -> Data {
    let created = Int(Date().timeIntervalSince1970)
    var data: [[String: Any]] = []
    for entry in await responder?.modelListing() ?? [] where entry.loaded {
      var model: [String: Any] = ["id": entry.id, "object": "model", "created": created, "owned_by": "orvlet-engine",
        "capabilities": ["chat"], "loaded": true]
      if let format = entry.format { model["format"] = format }
      if let context = entry.contextTokens { model["context_length"] = context }
      data.append(model)
    }
    for id in await embeddingResponder?.embeddingModelIdentifiers() ?? [] {
      data.append(["id": id, "object": "model", "created": created, "owned_by": "orvlet-engine", "capabilities": ["embeddings"]])
    }
    return (try? JSONSerialization.data(withJSONObject: ["object": "list", "data": data], options: [.sortedKeys, .withoutEscapingSlashes]))
      ?? Data("{}".utf8)
  }

  /// A chat request may use only the loaded model; LAN clients never load or replace one.
  private func checkLoadedModel(_ body: Data) async -> (status: Int, message: String)? {
    let named = (try? JSONSerialization.jsonObject(with: body) as? [String: Any])?["model"] as? String
    let loaded = await responder?.modelIdentifiers() ?? []
    let who: String
    if case .keys = mode { who = "API keys" } else { who = "Devices on the network" }
    if let named, !named.isEmpty {
      return loaded.contains(named) ? nil
        : (404, "'\(named)' is not loaded in the Orvlet Engine on this Mac. \(who) cannot load models.")
    }
    return loaded.isEmpty ? (400, "No model is loaded in the Orvlet Engine on this Mac. \(who) cannot load models.") : nil
  }

  /// Runs async work from a connection thread.
  private func blocking<T: Sendable>(_ work: @escaping @Sendable () async -> T) -> T {
    let done = DispatchSemaphore(value: 0)
    nonisolated(unsafe) var result: T?
    Task.detached { result = await work(); done.signal() }
    done.wait()
    return result!
  }

  // MARK: Forwarding

  /// Forwards to the loopback API and relays the answer byte for byte. Returns the upstream status.
  private func relay(_ request: Head, route: String, client: Int32, key: String? = nil, caller: String? = nil) -> Int {
    guard let upstream = connectUpstream() else {
      Self.error(client, status: 502, "The Orvlet Engine is not reachable.")
      return 502
    }
    defer { close(upstream) }
    var cancellationID: String?
    // A stored-response read keeps its query (`?stream=true&starting_after=` replays events);
    // every other route is forwarded by path alone, as before.
    let target = ResponsesAPI.gatewayPattern(route) != nil && request.method == "GET"
      ? route + (request.query.map { "?" + $0 } ?? "") : route
    var head = "\(request.method) \(target) HTTP/1.1\r\nHost: 127.0.0.1:\(upstreamPort)\r\n"
    let token = upstreamToken
    head += "Authorization: Bearer \(token)\r\nContent-Length: \(request.body.count)\r\n"
    if let type = request.headers["content-type"] { head += "Content-Type: \(type)\r\n" }
    if let accept = request.headers["accept"] { head += "Accept: \(accept)\r\n" }
    // A valid priority is forwarded (specs/orvlet-engine-serving.md).
    if let priority = request.headers[EngineRequestPriority.header]?.lowercased(), ["interactive", "background"].contains(priority) {
      head += "X-Orvlet-Priority: \(priority)\r\n"
    }
    // The key gateway names the key (MCP tools through the API need it); the LAN gateway never does.
    if let key, let gatewaySecret { head += "X-Orvlet-Api-Key-Id: \(key)\r\nX-Orvlet-Gateway-Secret: \(gatewaySecret)\r\n" }
    // The caller scopes cache partitions and slot caps; the loopback API trusts it only with the secret.
    if let caller, let gatewaySecret, EngineCallerScope.valid(caller) {
      if key == nil { head += "X-Orvlet-Gateway-Secret: \(gatewaySecret)\r\n" }
      head += "X-Orvlet-Caller: \(caller)\r\n"
      if request.method == "POST", route == "/v1/chat/completions" || route == "/v1/messages" {
        let prefix = route == "/v1/messages" ? "msg_" : "chatcmpl-"
        let id = prefix + UUID().uuidString.lowercased()
        cancellationID = id
        head += "\(EngineCancellationRegistry.hintHeader): \(id)\r\n"
      }
    }
    head += "X-Orvlet-Model-Load: never\r\nConnection: close\r\n\r\n"
    guard Self.write(upstream, Data(head.utf8)), request.body.isEmpty || Self.write(upstream, request.body) else {
      Self.error(client, status: 502, "The Orvlet Engine is not reachable.")
      return 502
    }
    var status = 502, sawHead = false, prefix = Data()
    var downstreamEnded = false
    defer {
      if downstreamEnded, let cancellationID {
        cancelUpstream(cancellationID, token: token)
      }
    }
    var chunk = [UInt8](repeating: 0, count: 65_536)
    var nextKeyCheck = ContinuousClock.now.advanced(by: .seconds(1))
    relayLoop: while true {
      // A key revoked or expired while its answer streams ends the stream (checked once a second).
      if let key, case .keys(let table) = mode, ContinuousClock.now >= nextKeyCheck {
        nextKeyCheck = ContinuousClock.now.advanced(by: .seconds(1))
        if !table.isValid(key) { downstreamEnded = true; break relayLoop }
      }
      var fds = [pollfd(fd: upstream, events: Int16(POLLIN), revents: 0), pollfd(fd: client, events: Int16(POLLIN), revents: 0)]
      let ready = fds.withUnsafeMutableBufferPointer { poll($0.baseAddress, 2, 1000) }
      if ready < 0 { if errno == EINTR { continue }; break }
      if ready == 0 { if !isRunning { break }; continue }
      if fds[1].revents != 0 {
        // Ignore surplus input, but explicitly cancel the correlated generation on hangup.
        var byte: UInt8 = 0
        let peeked = recv(client, &byte, 1, Int32(MSG_PEEK | MSG_DONTWAIT))
        if peeked == 0 || fds[1].revents & Int16(POLLHUP | POLLERR | POLLNVAL) != 0 {
          downstreamEnded = true
          break relayLoop
        }
        if peeked > 0 { _ = recv(client, &byte, 1, Int32(MSG_DONTWAIT)) }
      }
      if fds[0].revents != 0 {
        let count = recv(upstream, &chunk, chunk.count, 0)
        if count <= 0 { break }
        let data = Data(chunk.prefix(count))
        if !sawHead {
          prefix.append(data)
          if let line = prefix.range(of: Data("\r\n".utf8)) {
            let first = String(decoding: prefix[..<line.lowerBound], as: UTF8.self).split(separator: " ")
            if first.count >= 2, let code = Int(first[1]) { status = code }
            sawHead = true
          }
        }
        guard Self.write(client, data) else { downstreamEnded = true; break }
      }
    }
    return sawHead ? status : 502
  }

  private func connectUpstream(connectTimeoutMs: Int32? = nil) -> Int32? {
    let socketFD = socket(AF_INET, SOCK_STREAM, 0)
    guard socketFD >= 0 else { return nil }
    var yes: Int32 = 1
    _ = fcntl(socketFD, F_SETFD, FD_CLOEXEC)
    _ = setsockopt(socketFD, SOL_SOCKET, SO_NOSIGPIPE, &yes, socklen_t(MemoryLayout<Int32>.size))
    if connectTimeoutMs != nil { _ = fcntl(socketFD, F_SETFL, O_NONBLOCK) }
    var loopback = sockaddr_in(sin_len: UInt8(MemoryLayout<sockaddr_in>.size), sin_family: sa_family_t(AF_INET),
      sin_port: upstreamPort.bigEndian, sin_addr: in_addr(s_addr: in_addr_t(INADDR_LOOPBACK).bigEndian), sin_zero: (0, 0, 0, 0, 0, 0, 0, 0))
    let result = withUnsafePointer(to: &loopback) {
      $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { connect(socketFD, $0, socklen_t(MemoryLayout<sockaddr_in>.size)) }
    }
    if result == 0 { return socketFD }
    if let connectTimeoutMs, errno == EINPROGRESS {
      var fd = pollfd(fd: socketFD, events: Int16(POLLOUT), revents: 0)
      var error: Int32 = 0
      var length = socklen_t(MemoryLayout<Int32>.size)
      if poll(&fd, 1, connectTimeoutMs) == 1,
        getsockopt(socketFD, SOL_SOCKET, SO_ERROR, &error, &length) == 0, error == 0 { return socketFD }
    }
    close(socketFD)
    return nil
  }

  /// Keep the data connection alive until the control route has had a chance to cancel its task.
  /// The control reserve can admit the POST even while the normal connection pool is full.
  private func cancelUpstream(_ id: String, token: String) {
    guard let fd = connectUpstream(connectTimeoutMs: 50) else { return }
    defer { close(fd) }
    let request = "POST \(EngineCancellationRegistry.routePrefix)\(id) HTTP/1.1\r\n"
      + "Host: 127.0.0.1:\(upstreamPort)\r\nAuthorization: Bearer \(token)\r\n"
      + "Content-Length: 0\r\nConnection: close\r\n\r\n"
    let bytes = Data(request.utf8)
    let sent = bytes.withUnsafeBytes { Darwin.send(fd, $0.baseAddress, $0.count, 0) }
    guard sent == bytes.count else { return }
    var reply = pollfd(fd: fd, events: Int16(POLLIN), revents: 0)
    _ = poll(&reply, 1, 250)
  }

  // MARK: HTTP helpers

  private enum HeadResult { case success(Head), failure(Int) }

  private static func readHead(_ client: Int32) -> HeadResult {
    var buffer = Data()
    var chunk = [UInt8](repeating: 0, count: 8192)
    let deadline = ContinuousClock.now.advanced(by: .seconds(10))
    let separator = Data("\r\n\r\n".utf8)
    while buffer.range(of: separator) == nil {
      guard buffer.count < 64 * 1024, ContinuousClock.now < deadline else { return .failure(400) }
      let count = recv(client, &chunk, chunk.count, 0)
      guard count > 0 else { return .failure(400) }
      buffer.append(contentsOf: chunk.prefix(count))
    }
    guard let end = buffer.range(of: separator), let text = String(data: buffer[..<end.lowerBound], encoding: .utf8) else {
      return .failure(400)
    }
    let lines = text.components(separatedBy: "\r\n")
    let parts = (lines.first ?? "").split(separator: " ", omittingEmptySubsequences: false)
    guard parts.count == 3, parts[2] == "HTTP/1.1" || parts[2] == "HTTP/1.0", parts[1].hasPrefix("/"), !parts[1].hasPrefix("//"),
      let components = URLComponents(string: String(parts[1])) else { return .failure(400) }
    var headers: [String: String] = [:]
    for line in lines.dropFirst() {
      guard let colon = line.firstIndex(of: ":") else { return .failure(400) }
      let key = line[..<colon].lowercased()
      let value = line[line.index(after: colon)...].trimmingCharacters(in: .whitespaces)
      guard !key.isEmpty, !key.contains(" "), !value.unicodeScalars.contains(where: { $0.value < 32 || $0.value == 127 }),
        headers[key] == nil else { return .failure(400) }
      headers[key] = value
    }
    if headers["transfer-encoding"] != nil { return .failure(411) }
    let length: Int
    if let declared = headers["content-length"] {
      guard !declared.isEmpty, declared.utf8.allSatisfy({ (48...57).contains($0) }), let value = Int(declared) else { return .failure(400) }
      length = value
    } else {
      length = 0
    }
    return .success(Head(method: String(parts[0]), path: components.percentEncodedPath, headers: headers,
      body: Data(buffer[end.upperBound...]), length: length, query: components.percentEncodedQuery))
  }

  private static func readBody(_ client: Int32, have: Data, length: Int) -> Data? {
    var data = have
    var chunk = [UInt8](repeating: 0, count: 65_536)
    let deadline = ContinuousClock.now.advanced(by: .seconds(30))
    while data.count < length {
      guard ContinuousClock.now < deadline else { return nil }
      let count = recv(client, &chunk, min(chunk.count, length - data.count), 0)
      guard count > 0 else { return nil }
      data.append(contentsOf: chunk.prefix(count))
    }
    return data
  }

  private func refuse(_ client: Int32, address: String, head: Bool = false, status: Int, reason: String, message: String,
    headers: [String: String] = [:], counted: Bool = true) {
    if counted { clients.refused(address) }
    log?.warn("\(logName).refused", ["client": .string(address), "status": .int(status), "reason": .string(reason)])
    Self.error(client, status: status, message, headers: headers, head: head)
  }

  static func error(_ client: Int32, status: Int, _ message: String, headers: [String: String] = [:], head: Bool = false) {
    reply(client, status: status, ["error": ["message": message,
      "type": status == 401 ? "authentication_error" : status == 403 ? "permission_error" : status == 429 ? "rate_limit_error"
        : status >= 500 ? "server_error" : "invalid_request_error"]], headers: headers, head: head)
  }

  static func reply(_ client: Int32, status: Int, _ object: [String: Any], headers: [String: String] = [:], head: Bool = false) {
    send(client, status: status, body: (try? JSONSerialization.data(withJSONObject: object, options: [.sortedKeys, .withoutEscapingSlashes]))
      ?? Data("{}".utf8), headers: headers, head: head)
  }

  /// One reply; `head` (a HEAD request) sends the headers, with the Content-Length of the body it
  /// leaves out.
  static func send(_ client: Int32, status: Int, body: Data, headers: [String: String] = [:], head omitBody: Bool = false) {
    let reasons = [200: "OK", 400: "Bad Request", 401: "Unauthorized", 403: "Forbidden", 404: "Not Found", 411: "Length Required",
      413: "Content Too Large", 429: "Too Many Requests", 502: "Bad Gateway", 503: "Service Unavailable"]
    var head = "HTTP/1.1 \(status) \(reasons[status] ?? "Error")\r\nContent-Length: \(body.count)\r\n"
    head += "Content-Type: application/json\r\nCache-Control: no-store\r\nX-Content-Type-Options: nosniff\r\n"
    for (name, value) in headers.sorted(by: { $0.key < $1.key }) { head += "\(name): \(value)\r\n" }
    head += "Connection: close\r\n\r\n"
    _ = write(client, Data(head.utf8)) && (omitBody || write(client, body))
  }

  /// Ends a connection without resetting it: the reply is flushed and unread request bytes are
  /// drained (at most 1 s and 1 MiB) before the descriptor closes.
  static func lingerClose(_ client: Int32) {
    shutdown(client, SHUT_WR)
    var timeout = timeval(tv_sec: 0, tv_usec: 200_000)
    _ = setsockopt(client, SOL_SOCKET, SO_RCVTIMEO, &timeout, socklen_t(MemoryLayout<timeval>.size))
    var chunk = [UInt8](repeating: 0, count: 16_384)
    var drained = 0
    let deadline = ContinuousClock.now.advanced(by: .seconds(1))
    while drained < 1 << 20, ContinuousClock.now < deadline {
      let count = recv(client, &chunk, chunk.count, 0)
      if count <= 0 { break }
      drained += count
    }
    close(client)
  }

  static func write(_ descriptor: Int32, _ data: Data) -> Bool {
    ReplyDelivery.write(descriptor, data)
  }
}

// MARK: - Control channel

/// `lanSharingStart`, `lanSharingStop` and `lanSharingStatus` (specs/orvlet-engine-lan-sharing.md).
final class EngineLANSharing: @unchecked Sendable {
  /// The in-process gateway secret the loopback API checks before it trusts the forwarded caller
  /// (specs/orvlet-engine-serving.md, "Prefix sharing"); set once at startup.
  var gatewaySecret: String? {
    get { lock.withLock { secretStorage } }
    set { lock.withLock { secretStorage = newValue } }
  }
  private var secretStorage: String?
  struct Parameters: Decodable, Sendable {
    let address: String
    let port: Int
    let key: String
    let advertise: Bool?
    let advertiseOpenAI: Bool?
    let serviceName: String?
    /// HTTPS (specs/orvlet-engine-lan-sharing.md, "HTTPS").
    var tls: LANTLSParameters? = nil
    /// Passkey session enforcement (row 1515); absent keeps the last synced set.
    var passkey: PasskeyParameters? = nil
    /// Further named LAN keys (row 2369): at most 8, unique names, same format as `key`.
    var extraKeys: [LANNamedKey]? = nil
  }

  /// The passkey sessions the gateway enforces: hashes only, never raw tokens (row 1515).
  struct PasskeyParameters: Codable, Sendable, Equatable {
    struct Session: Codable, Sendable, Equatable {
      /// Base64url SHA-256 of the session token, as Main's sealed store keeps it.
      let tokenHash: String
      /// Expiry in milliseconds since the epoch.
      let expiresAt: Double
    }
    let required: Bool
    let sessions: [Session]
  }

  static let maximumPasskeySessions = 256

  static func validatePasskey(_ parameters: PasskeyParameters) throws {
    guard parameters.sessions.count <= maximumPasskeySessions else {
      throw CoreFailure(code: "invalid_input", message: "Too many passkey sessions.")
    }
    for session in parameters.sessions {
      var base64 = session.tokenHash.replacingOccurrences(of: "-", with: "+").replacingOccurrences(of: "_", with: "/")
      while base64.count % 4 != 0 { base64 += "=" }
      guard Data(base64Encoded: base64)?.count == 32, session.expiresAt > 0 else {
        throw CoreFailure(code: "invalid_input", message: "A passkey session hash must be the base64url SHA-256 of its token.")
      }
    }
  }

  struct Status: Encodable, Sendable, Equatable {
    let enabled: Bool
    let address: String?
    let port: Int?
    let preferredPort: Int?
    let scheme: String?
    let advertised: [String]
    /// Registered types whose latest DNS-SD result is an error ("Registration results").
    var advertiseErrors: [LANAdvertiseError] = []
    let startedAt: Double?
    let clients: [LANClientStatus]
  }

  private let upstreamPort: UInt16
  private let upstreamTokenValue: String
  /// The engine's current token when it can be rotated (row 2284); the fixed value otherwise.
  private let tokenSource: (@Sendable () -> String)?
  private var upstreamToken: String { tokenSource?() ?? upstreamTokenValue }
  private let responder: (any LocalModelResponding)?
  private let embeddingResponder: (any LocalEmbeddingResponding)?
  private let log: EngineLog?
  private let advertiser: any ServiceAdvertising
  private let limits: LANLimits
  private let allowLoopbackForTesting: Bool
  private let lock = NSLock()
  private var gateway: LANGateway?
  /// The last synced passkey session set, applied to the next start when it carries none.
  private var pendingPasskey: PasskeyParameters?

  init(upstreamPort: UInt16, upstreamToken: String, responder: (any LocalModelResponding)?,
    embeddingResponder: (any LocalEmbeddingResponding)? = nil, log: EngineLog?,
    advertiser: any ServiceAdvertising = DNSServiceAdvertiser(), limits: LANLimits = LANLimits(),
    allowLoopbackForTesting: Bool = false, tokenSource: (@Sendable () -> String)? = nil) {
    self.upstreamPort = upstreamPort; self.upstreamTokenValue = upstreamToken; self.tokenSource = tokenSource
    self.responder = responder; self.embeddingResponder = embeddingResponder
    self.log = log; self.advertiser = advertiser; self.limits = limits
    self.allowLoopbackForTesting = allowLoopbackForTesting
  }

  static let maximumExtraKeys = 8

  static func validateExtraKeys(_ keys: [LANNamedKey], primary: String) throws {
    guard keys.count <= maximumExtraKeys else { throw CoreFailure(code: "invalid_input", message: "At most \(maximumExtraKeys) extra LAN keys.") }
    var names = Set<String>(["primary"])
    var values = Set<String>([primary])
    for entry in keys {
      guard !entry.name.isEmpty, entry.name.utf8.count <= 40, !entry.name.contains(where: { $0.isNewline }) else {
        throw CoreFailure(code: "invalid_input", message: "A LAN key name is 1 to 40 characters on one line.")
      }
      if let scopes = entry.scopes {
        guard !scopes.isEmpty, Set(scopes).count == scopes.count, scopes.allSatisfy({ ["inference", "models:read"].contains($0) }) else {
          throw CoreFailure(code: "invalid_input", message: "A LAN key's scopes are a non-empty subset of inference and models:read.")
        }
      }
      guard LANGateway.validKey(entry.key) else { throw CoreFailure(code: "invalid_input", message: "A LAN key must look like orvlet-lan- followed by 64 lowercase hex digits.") }
      guard names.insert(entry.name).inserted, values.insert(entry.key).inserted else {
        throw CoreFailure(code: "invalid_input", message: "LAN key names and keys must be unique.")
      }
    }
  }

  /// Starts sharing with these settings, replacing a running share (a new key takes effect at once).
  func start(_ parameters: Parameters) throws -> Status {
    guard (1024...65_535).contains(parameters.port) else {
      throw CoreFailure(code: "invalid_input", message: "The sharing port must be from 1024 to 65535.")
    }
    let passkey = parameters.passkey ?? lock.withLock { pendingPasskey }
    try Self.validateExtraKeys(parameters.extraKeys ?? [], primary: parameters.key)
    if let passkey { try Self.validatePasskey(passkey) }
    let configuration = LANGateway.Configuration(address: parameters.address, preferredPort: UInt16(parameters.port),
      key: parameters.key, advertise: parameters.advertise ?? true, advertiseOpenAI: parameters.advertiseOpenAI ?? false,
      serviceName: parameters.serviceName ?? "Orvlet Engine", passkey: passkey,
      extraKeys: parameters.extraKeys ?? [])
    var identity: LANTLSIdentity?
    if let tls = parameters.tls {
      log?.redact(tls.passphrase)
      identity = try LANTLSIdentity.load(tls)
    }
    stop(reason: "restarted with new settings")
    let next = LANGateway(configuration: configuration, upstreamPort: upstreamPort, upstreamToken: upstreamToken,
      responder: responder, embeddingResponder: embeddingResponder, log: log, advertiser: advertiser, limits: limits,
      allowLoopbackForTesting: allowLoopbackForTesting, tls: identity, gatewaySecret: gatewaySecret, tokenSource: tokenSource)
    try next.start()
    lock.withLock { gateway = next }
    return status()
  }

  /// `lanSharingPasskeySessions`: replaces the enforced session set now and on the next start.
  func updatePasskeySessions(_ parameters: PasskeyParameters) throws -> Status {
    try Self.validatePasskey(parameters)
    let running = lock.withLock { () -> LANGateway? in pendingPasskey = parameters; return gateway }
    try running?.updatePasskeySessions(parameters)
    return status()
  }

  @discardableResult
  func stop(reason: String = "stopped by the user") -> Status {
    let running = lock.withLock { () -> LANGateway? in defer { gateway = nil }; return gateway }
    running?.stop(reason: reason)
    return status()
  }

  func status() -> Status {
    guard let gateway = lock.withLock({ gateway }), gateway.isRunning else {
      return Status(enabled: false, address: nil, port: nil, preferredPort: nil, scheme: nil, advertised: [], startedAt: nil, clients: [])
    }
    return Status(enabled: true, address: gateway.configuration.address, port: Int(gateway.port),
      preferredPort: Int(gateway.configuration.preferredPort), scheme: gateway.scheme, advertised: gateway.advertised,
      advertiseErrors: gateway.advertiseErrors, startedAt: gateway.startedAt?.timeIntervalSince1970, clients: gateway.clients.snapshot())
  }
}
