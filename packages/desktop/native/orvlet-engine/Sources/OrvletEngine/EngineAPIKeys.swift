// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import CryptoKit
import Darwin
import Foundation
import Security

/// API keys for other programs on this Mac (specs/orvlet-engine-api-keys.md): named keys the user
/// creates and agent keys Main mints for launched agents. The engine holds only their SHA-256
/// hashes, in memory; one key gateway on 127.0.0.1 serves both kinds.
final class EngineKeyTable: @unchecked Sendable {
  enum Kind: String, Sendable { case named, agent }

  enum Scope: String, Sendable, CaseIterable {
    case inference
    case modelsRead = "models:read"
    /// MCP tools through the API (specs/engine-api-mcp-tools.md); grants no route by itself.
    case mcp
    /// Videos made by the key's project's media jobs (specs/local-video-endpoint.md, "Engine port").
    case media
  }

  struct Entry: Sendable, Equatable {
    let id: String
    let kind: Kind
    let digest: [UInt8]
    let scopes: Set<Scope>
    /// Seconds since 1970 after which the key is refused.
    let expiresAt: Double?

    func expired(at now: Date) -> Bool { expiresAt.map { now.timeIntervalSince1970 >= $0 } ?? false }
  }

  enum Match: Equatable {
    case key(Entry)
    case expired(Entry)
  }

  static let maximumNamedKeys = 64
  static let maximumAgentKeys = 32
  static let namedPrefix = "orvlet-key-"
  static let agentPrefix = "orvlet-agent-"

  /// The routes a key may use, and the scope each needs. Everything else is refused (403).
  static let routes: [(method: String, path: String, scope: Scope)] = [
    ("GET", "/v1/models", .modelsRead),
    ("POST", "/v1/chat/completions", .inference), ("POST", "/v1/messages", .inference),
    ("POST", "/v1/embeddings", .inference), ("POST", "/v1/responses", .inference), ("POST", "/v1/completions", .inference),
    ("POST", "/v1/fim/completions", .inference),
    ("POST", "/v1/multimodal/embeddings", .inference), ("POST", "/v1/multimodal/rerank", .inference),
    ("POST", "/v1/multimodal/classify", .inference),
    ("POST", "/api/v1/chat", .inference),
    // Stored responses by shape (`ResponsesAPI.gatewayPattern`): a key reaches only background
    // responses it created (specs/openai-responses-hosted-tools.md, "Polling through the key gateway").
    ("GET", "/v1/responses/{id}", .inference), ("DELETE", "/v1/responses/{id}", .inference),
    ("GET", "/v1/responses/{id}/input_items", .inference), ("POST", "/v1/responses/{id}/cancel", .inference),
    // Video routes by shape (`EngineAPIVideoBroker.gatewayPattern`): ids become `{id}`.
    ("POST", "/v1/videos", .media), ("GET", "/v1/videos", .media), ("GET", "/v1/videos/{id}", .media),
    ("DELETE", "/v1/videos/{id}", .media), ("GET", "/v1/videos/{id}/content", .media),
    ("POST", "/v1/videos/{id}/cancel", .media), ("POST", "/v1/videos/{id}/retry", .media),
  ]

  private let lock = NSLock()
  private var entries: [Kind: [Entry]] = [:]
  private let now: @Sendable () -> Date

  init(now: @escaping @Sendable () -> Date = { Date() }) { self.now = now }

  var isEmpty: Bool { lock.withLock { entries.values.allSatisfy(\.isEmpty) } }
  func count(_ kind: Kind) -> Int { lock.withLock { entries[kind]?.count ?? 0 } }

  func entries(_ kind: Kind) -> [Entry] { lock.withLock { entries[kind] ?? [] } }

  /// Replaces one kind's keys; the other kind is untouched.
  func replace(_ kind: Kind, with next: [Entry]) { lock.withLock { entries[kind] = next } }

  /// A set, unexpired key's scopes.
  func scopes(of id: String) -> Set<Scope>? {
    lock.withLock {
      let time = now()
      return entries.values.lazy.flatMap { $0 }.first { $0.id == id && !$0.expired(at: time) }?.scopes
    }
  }

  /// Whether this key id is set and not expired now.
  func isValid(_ id: String) -> Bool {
    lock.withLock {
      let time = now()
      return entries.values.contains { $0.contains { $0.id == id && !$0.expired(at: time) } }
    }
  }

  /// The failed-key lockout bucket of a supplied key: a named key's id, else a short hash of the text
  /// (never the key itself).
  static func lockoutBucket(_ key: String) -> String {
    if kind(of: key) == .named { return "key:" + String(key.prefix(namedPrefix.count + 16)) }
    return "key:" + SHA256.hash(data: Data(key.utf8)).prefix(6).map { String(format: "%02x", $0) }.joined()
  }

  /// The key in `Authorization: Bearer` or `x-api-key` (both, if present, must be equal); nil when
  /// neither is present or they differ.
  static func suppliedKey(_ headers: [String: String]) -> String? {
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
    return supplied
  }

  static func isLowerHex(_ text: Substring, count: Int) -> Bool {
    text.utf8.count == count && text.utf8.allSatisfy { (48...57).contains($0) || (97...102).contains($0) }
  }

  /// The kind a key's text has: `orvlet-key-<16 hex>-<64 hex>` or `orvlet-agent-<64 hex>`.
  static func kind(of key: String) -> Kind? {
    if key.hasPrefix(namedPrefix) {
      let rest = key.dropFirst(namedPrefix.count)
      let parts = rest.split(separator: "-", omittingEmptySubsequences: false)
      guard parts.count == 2, isLowerHex(parts[0], count: 16), isLowerHex(parts[1], count: 64) else { return nil }
      return .named
    }
    if key.hasPrefix(agentPrefix), isLowerHex(key.dropFirst(agentPrefix.count), count: 64) { return .agent }
    return nil
  }

  /// The key a request authenticates with: every stored hash of its kind is compared in constant
  /// time (no early exit), so timing says nothing about which or how many keys exist.
  func authenticate(_ headers: [String: String]) -> Match? {
    guard let key = Self.suppliedKey(headers), let kind = Self.kind(of: key) else { return nil }
    let digest = Array(SHA256.hash(data: Data(key.utf8)))
    let (candidates, time) = lock.withLock { (entries[kind] ?? [], now()) }
    var found: Entry?
    for entry in candidates {
      let difference = zip(entry.digest, digest).reduce(UInt8(0)) { $0 | ($1.0 ^ $1.1) }
      if difference == 0, entry.digest.count == digest.count, found == nil { found = entry }
    }
    guard let found else { return nil }
    return found.expired(at: time) ? .expired(found) : .key(found)
  }
}

/// The control-channel owner of API keys: `apiKeysSet`, `agentKeysSet`, `apiKeysStatus` and
/// `agentKeysStatus` (specs/orvlet-engine-api-keys.md). It starts the key gateway while any key is set.
final class EngineAPIKeyService: @unchecked Sendable {
  struct NamedEntry: Decodable, Sendable {
    let id: String
    let sha256: String
    let scopes: [String]
    let expiresAt: Double?
  }

  struct NamedParameters: Decodable, Sendable {
    let keys: [NamedEntry]
    let port: Int?
  }

  struct AgentEntry: Decodable, Sendable {
    let id: String
    let sha256: String
  }

  struct AgentParameters: Decodable, Sendable {
    let keys: [AgentEntry]
  }

  struct Status: Encodable, Sendable, Equatable {
    struct Gateway: Encodable, Sendable, Equatable {
      let port: Int
      let requestedPort: Int?
      let fallback: Bool
    }
    let supported: Bool
    let gateway: Gateway?
    /// Agent keys (the agent-launcher contract's `keys`).
    let keys: Int
    let apiKeys: Int
  }

  /// `keyUsed` events: at most one per key per this many seconds.
  static let keyUsedIntervalSeconds: Double = 60

  let table: EngineKeyTable
  private let upstreamPort: UInt16
  private let upstreamTokenValue: String
  /// The engine's current token when it can be rotated (row 2284); the fixed value otherwise.
  private let tokenSource: (@Sendable () -> String)?
  private var upstreamToken: String { tokenSource?() ?? upstreamTokenValue }
  private let responder: (any LocalModelResponding)?
  private let embeddingResponder: (any LocalEmbeddingResponding)?
  private let log: EngineLog?
  private let limits: LANLimits
  private let onKeyUsed: @Sendable (String) -> Void
  /// Makes the loopback API trust the key id the gateway forwards (specs/engine-api-mcp-tools.md).
  /// Nil when the system's random generator failed: then no forwarded key id is trusted.
  let gatewaySecret: String?
  private let now: @Sendable () -> Date
  private let lock = NSLock()
  /// Serializes whole key-set changes: two sets applied at once could each start a listener and
  /// leave one running unowned.
  private let applying = NSLock()
  private var gateway: LANGateway?
  private var requestedPort: Int?
  private var reported: [String: Date] = [:]

  init(upstreamPort: UInt16, upstreamToken: String, responder: (any LocalModelResponding)?,
    embeddingResponder: (any LocalEmbeddingResponding)? = nil, log: EngineLog?, limits: LANLimits = EngineAPIKeyService.gatewayLimits,
    now: @escaping @Sendable () -> Date = { Date() }, gatewaySecret: String? = EngineAPIKeyService.makeSecret(),
    onKeyUsed: @escaping @Sendable (String) -> Void = { _ in }, tokenSource: (@Sendable () -> String)? = nil) {
    self.gatewaySecret = gatewaySecret
    self.upstreamPort = upstreamPort; self.upstreamTokenValue = upstreamToken; self.tokenSource = tokenSource
    self.responder = responder; self.embeddingResponder = embeddingResponder
    self.log = log; self.limits = limits; self.now = now; self.onKeyUsed = onKeyUsed
    table = EngineKeyTable(now: now)
  }

  /// 256 random bits as hex, or nil when the system's generator fails (fail closed).
  static func makeSecret() -> String? {
    var bytes = [UInt8](repeating: 0, count: 32)
    guard SecRandomCopyBytes(kSecRandomDefault, bytes.count, &bytes) == errSecSuccess else { return nil }
    return bytes.map { String(format: "%02x", $0) }.joined()
  }

  /// Key gateway limits: every local program is 127.0.0.1, so per-address limits are wider than LAN's.
  static var gatewayLimits: LANLimits {
    var limits = LANLimits()
    limits.connectionsPerClient = 16
    limits.totalConnections = 32
    return limits
  }

  static func digest(_ text: String) -> [UInt8]? {
    guard EngineKeyTable.isLowerHex(Substring(text), count: 64) else { return nil }
    var bytes: [UInt8] = []
    var index = text.startIndex
    while index < text.endIndex {
      let next = text.index(index, offsetBy: 2)
      guard let byte = UInt8(text[index..<next], radix: 16) else { return nil }
      bytes.append(byte)
      index = next
    }
    return bytes
  }

  private static func invalid(_ message: String) -> CoreFailure { CoreFailure(code: "invalid_input", message: message) }

  private static func checkIDs(_ ids: [String], prefix: String) throws {
    guard Set(ids).count == ids.count else { throw invalid("Key ids must be unique.") }
    for id in ids {
      guard id.hasPrefix(prefix), EngineKeyTable.isLowerHex(id.dropFirst(prefix.count), count: 16) else {
        throw invalid("A key id is \(prefix) followed by 16 lowercase hexadecimal characters.")
      }
    }
  }

  /// Replaces the named keys (and the requested gateway port). Nothing changes when anything is invalid.
  func setNamed(_ parameters: NamedParameters) throws -> Status {
    applying.lock()
    defer { applying.unlock() }
    guard parameters.keys.count <= EngineKeyTable.maximumNamedKeys else {
      throw Self.invalid("At most \(EngineKeyTable.maximumNamedKeys) named API keys.")
    }
    try Self.checkIDs(parameters.keys.map(\.id), prefix: "uk_")
    if let port = parameters.port, !(1024...65_535).contains(port) {
      throw Self.invalid("The API key port must be from 1024 to 65535.")
    }
    let entries = try parameters.keys.map { key -> EngineKeyTable.Entry in
      guard let digest = Self.digest(key.sha256) else { throw Self.invalid("sha256 must be 64 lowercase hexadecimal characters.") }
      let scopes = try key.scopes.map { name -> EngineKeyTable.Scope in
        guard let scope = EngineKeyTable.Scope(rawValue: name) else { throw Self.invalid("Unknown scope \(name.prefix(32)); use inference, models:read, mcp or media.") }
        return scope
      }
      guard !scopes.isEmpty, Set(scopes).count == scopes.count else { throw Self.invalid("A key needs one or more distinct scopes.") }
      if let expiresAt = key.expiresAt, !(expiresAt.isFinite && expiresAt > 0) { throw Self.invalid("expiresAt must be seconds since 1970.") }
      return .init(id: key.id, kind: .named, digest: digest, scopes: Set(scopes), expiresAt: key.expiresAt)
    }
    table.replace(.named, with: entries)
    // A refused port leaves the listener where it is; the key changes stay applied (a revoked key is
    // never brought back).
    return try apply(requestedPort: parameters.port)
  }

  /// Replaces the agent keys (always `inference` and `models:read`).
  func setAgent(_ parameters: AgentParameters) throws -> Status {
    applying.lock()
    defer { applying.unlock() }
    guard parameters.keys.count <= EngineKeyTable.maximumAgentKeys else {
      throw Self.invalid("At most \(EngineKeyTable.maximumAgentKeys) agent keys.")
    }
    try Self.checkIDs(parameters.keys.map(\.id), prefix: "ak_")
    let entries = try parameters.keys.map { key -> EngineKeyTable.Entry in
      guard let digest = Self.digest(key.sha256) else { throw Self.invalid("sha256 must be 64 lowercase hexadecimal characters.") }
      return .init(id: key.id, kind: .agent, digest: digest, scopes: [.inference, .modelsRead], expiresAt: nil)
    }
    table.replace(.agent, with: entries)
    return try apply(requestedPort: lock.withLock { requestedPort })
  }

  /// Starts, restarts (a new requested port) or stops the gateway to match the table, and cuts off
  /// connections whose key is gone.
  private func apply(requestedPort next: Int?) throws -> Status {
    let (running, previous) = lock.withLock { (gateway, requestedPort) }
    if table.isEmpty {
      lock.withLock { requestedPort = next }
      stop(reason: "no API keys")
      return status()
    }
    if let running, running.isRunning, previous == next {
      running.closeConnections(keeping: { self.table.isValid($0) })
      return status()
    }
    // The new listener starts before the old one stops, so a refusal (a busy fixed port) leaves the
    // running one as it was.
    let fresh = LANGateway(configuration: .init(address: "127.0.0.1", preferredPort: UInt16(next ?? 0), key: "", advertise: false),
      upstreamPort: upstreamPort, upstreamToken: upstreamToken, responder: responder, embeddingResponder: embeddingResponder,
      log: log, advertiser: NoAdvertiser(), limits: limits, mode: .keys(table), gatewaySecret: gatewaySecret,
      onKeyUsed: { [weak self] id in self?.used(id) }, tokenSource: tokenSource)
    do { try fresh.start() } catch {
      // Only the port change is refused: the running listener keeps its port, and the new key set
      // (already in the shared table) applies to it, removed keys losing their connections now.
      if let running, running.isRunning { running.closeConnections(keeping: { self.table.isValid($0) }) }
      throw error
    }
    running?.stop(reason: "port changed")
    lock.withLock { gateway = fresh; requestedPort = next }
    return status()
  }

  private func used(_ id: String) {
    let time = now()
    let report = lock.withLock { () -> Bool in
      if let last = reported[id], time.timeIntervalSince(last) < Self.keyUsedIntervalSeconds { return false }
      reported[id] = time
      return true
    }
    if report { onKeyUsed(id) }
  }

  func status() -> Status {
    let (running, requested) = lock.withLock { (gateway, requestedPort) }
    let gatewayStatus = running.flatMap { gateway -> Status.Gateway? in
      guard gateway.isRunning else { return nil }
      return .init(port: Int(gateway.port), requestedPort: requested, fallback: false)
    }
    return Status(supported: true, gateway: gatewayStatus, keys: table.count(.agent), apiKeys: table.count(.named))
  }

  func stop(reason: String) {
    let running = lock.withLock { () -> LANGateway? in defer { gateway = nil }; return gateway }
    running?.stop(reason: reason)
  }
}

/// The key gateway never advertises.
final class NoAdvertiser: ServiceAdvertising, @unchecked Sendable {
  func advertise(_ service: AdvertisedService) throws {}
  func withdrawAll() {}
}
