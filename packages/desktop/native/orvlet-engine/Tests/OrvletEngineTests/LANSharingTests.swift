// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import CryptoKit
import Darwin
import dnssd
import Foundation
import Testing
@testable import OrvletEngine

/// Records Bonjour registrations instead of making them: no test advertises on a real network.
final class RecordingAdvertiser: ServiceAdvertising, @unchecked Sendable {
  private let lock = NSLock()
  private var current: [AdvertisedService] = []
  private(set) var history: [String] = []

  private var handlers: [String: @Sendable (Int32) -> Void] = [:]
  /// Types whose registration DNS-SD refuses at once, with the code.
  var refuseAtOnce: [String: Int32] = [:]

  var active: [AdvertisedService] { lock.withLock { current } }
  func advertise(_ service: AdvertisedService) throws {
    try advertise(service) { _ in }
  }
  func advertise(_ service: AdvertisedService, onResult: @escaping @Sendable (Int32) -> Void) throws {
    if let code = lock.withLock({ refuseAtOnce[service.type] }) {
      throw BonjourRegistrationFailure(type: service.type, code: code)
    }
    lock.withLock { current.append(service); handlers[service.type] = onResult; history.append("advertise \(service.type)") }
  }
  /// Delivers a later DNS-SD result for one registration, as the daemon's callback would.
  func report(_ type: String, _ code: Int32) {
    let handler = lock.withLock { handlers[type] }
    handler?(code)
  }
  func withdrawAll() {
    lock.withLock {
      if !current.isEmpty { history.append("withdraw \(current.count)") }
      current.removeAll(); handlers.removeAll()
    }
  }
}

/// Collects DNS-SD results delivered on the advertiser's queue.
private final class ResultBox: @unchecked Sendable {
  private let lock = NSLock()
  private var items: [Int32] = []
  var values: [Int32] { lock.withLock { items } }
  func append(_ value: Int32) { lock.withLock { items.append(value) } }
}

/// A chat responder with one loaded model that streams a fixed answer.
private final class LoadedModelResponder: LocalModelResponding, LocalEmbeddingResponding, @unchecked Sendable {
  let lock = NSLock()
  var lastRequest: LocalInferenceRequest?
  var calls = 0

  func modelIdentifiers() async -> [String] { ["loaded-model"] }
  func modelListing() async -> [LocalModelListing] {
    [.init(id: "loaded-model", loaded: true, format: "mlx", contextTokens: 4096), .init(id: "other-model", loaded: false, format: "gguf")]
  }
  func complete(model: String, messages: [LocalChatMessage], maxTokens: Int?, temperature: Double?) async throws -> LocalChatCompletion {
    throw CoreFailure(code: "unavailable_capability", message: "unused")
  }
  func stream(model: String, messages: [LocalChatMessage], maxTokens: Int?, temperature: Double?) async throws -> LocalModelStream {
    throw CoreFailure(code: "unavailable_capability", message: "unused")
  }
  func record(_ model: String, _ request: LocalInferenceRequest) throws {
    lock.withLock { lastRequest = request; calls += 1 }
    // The engine's own guard: a forwarded request never loads or replaces a model.
    guard request.allowsModelLoad || model == "loaded-model" else {
      throw CoreFailure(code: "model_not_found", message: "not loaded")
    }
  }
  func complete(model: String, request: LocalInferenceRequest) async throws -> LocalChatCompletion {
    try record(model, request)
    return LocalChatCompletion(text: "Hello from the Mac", promptTokens: 7, outputTokens: 4)
  }
  func stream(model: String, request: LocalInferenceRequest) async throws -> LocalModelStream {
    try record(model, request)
    let (events, continuation) = AsyncThrowingStream<LocalModelStreamEvent, Error>.makeStream()
    continuation.yield(.text("Hello "))
    continuation.yield(.text("from the Mac"))
    continuation.yield(.completion(LocalChatCompletion(text: "Hello from the Mac", promptTokens: 7, outputTokens: 4)))
    continuation.finish()
    return LocalModelStream(events: events)
  }
  func configuredEmbeddingModel() async -> String? { "encoder" }
  func embeddingModelIdentifiers() async -> [String] { ["encoder"] }
  func embed(model: String, inputs: [String]) async throws -> (LocalEmbeddingCompletion, LocalEmbeddingDescriptor) {
    throw CoreFailure(code: "unavailable_capability", message: "unused")
  }
}

@Suite(.serialized) struct LANSharingTests {
  static let token = String(repeating: "3", count: 64)
  static let key = "orvlet-lan-" + String(repeating: "a", count: 64)

  /// A loopback engine and a gateway bound to loopback or one explicit interface address.
  private func withGateway(address: String = "127.0.0.1", key: String = LANSharingTests.key,
    limits: LANLimits = LANLimits(), advertise: Bool = true,
    passkey: EngineLANSharing.PasskeyParameters? = nil, extraKeys: [LANNamedKey] = [],
    _ body: (LANGateway, LoadedModelResponder, RecordingAdvertiser, EngineLog, UInt16) async throws -> Void) async throws {
    let responder = LoadedModelResponder()
    let log = EngineLog(directory: nil)
    let server = LocalModelServer(responder: responder, port: 0, accessToken: Self.token, embeddingResponder: responder)
    try server.start()
    defer { try? server.stop() }
    let upstream = UInt16(try #require(server.endpoint?.port))
    let advertiser = RecordingAdvertiser()
    // A fresh port per test: back-to-back gateways on one port raced a closing listener under parallel load.
    let gateway = LANGateway(configuration: .init(address: address, preferredPort: UInt16.random(in: 48_100...48_900), key: key, advertise: advertise,
      advertiseOpenAI: true, serviceName: "Orvlet on Test Mac", passkey: passkey, extraKeys: extraKeys), upstreamPort: upstream, upstreamToken: Self.token,
      responder: responder, embeddingResponder: responder, log: log, advertiser: advertiser, limits: limits,
      allowLoopbackForTesting: address == "127.0.0.1")
    let port = try gateway.start()
    defer { gateway.stop(reason: "test finished") }
    try await body(gateway, responder, advertiser, log, port)
  }

  private func call(_ port: UInt16, _ method: String, _ path: String, key: String? = LANSharingTests.key,
    json: [String: Any]? = nil, headers: [String: String] = [:], host: String = "127.0.0.1") async throws -> (status: Int, text: String, headers: [AnyHashable: Any]) {
    var request = URLRequest(url: URL(string: "http://\(host):\(port)\(path)")!)
    request.httpMethod = method
    request.timeoutInterval = 30
    if let key { request.setValue("Bearer \(key)", forHTTPHeaderField: "Authorization") }
    for (name, value) in headers { request.setValue(value, forHTTPHeaderField: name) }
    if let json {
      request.httpBody = try JSONSerialization.data(withJSONObject: json)
      request.setValue("application/json", forHTTPHeaderField: "Content-Type")
    }
    let (data, response) = try await sessionData(for: request)
    let http = response as? HTTPURLResponse
    return (http?.statusCode ?? 0, String(decoding: data, as: UTF8.self), http?.allHeaderFields ?? [:])
  }

  private let chat: [String: Any] = ["model": "loaded-model", "messages": [["role": "user", "content": "Hi"]]]

  private func temporaryKey() -> String {
    "orvlet-lan-" + (0..<64).map { _ in String(Int.random(in: 0...15), radix: 16) }.joined()
  }

  @Test func refusesWithoutTheKey() async throws {
    try await withGateway { _, responder, _, log, port in
      do { let value = try await call(port, "POST", "/v1/chat/completions", key: nil, json: chat).status; #expect(value == 401) }
      do { let value = try await call(port, "POST", "/v1/chat/completions", key: "orvlet-lan-" + String(repeating: "b", count: 64), json: chat).status; #expect(value == 401) }
      // The engine's internal token is not a LAN key.
      do { let value = try await call(port, "POST", "/v1/chat/completions", key: Self.token, json: chat).status; #expect(value == 401) }
      do { let value = try await call(port, "GET", "/v1/models", key: nil).status; #expect(value == 401) }
      #expect(responder.calls == 0)
      let refusals = log.recent().filter { $0.event == "lan.refused" }
      #expect(refusals.count == 4)
      #expect(refusals.allSatisfy { $0.fields["client"] == .string("127.0.0.1") && $0.fields["status"] == .int(401) })
      // The key never reaches the log.
      #expect(!log.recent().contains { entry in entry.fields.values.contains { $0 == .string(Self.key) } })
    }
  }

  /// Row 1515: while passkey gating is required, every request needs a live session token on
  /// top of the LAN key; a revoked session fails the next request while another still works.
  @Test func passkeySessionEnforcedPerRequest() async throws {
    func hash(_ token: String) -> String {
      Data(SHA256.hash(data: Data(token.utf8))).base64EncodedString()
        .replacingOccurrences(of: "+", with: "-").replacingOccurrences(of: "/", with: "_")
        .replacingOccurrences(of: "=", with: "")
    }
    let alpha = "orvlet-passkey-session-alpha", beta = "orvlet-passkey-session-beta"
    let soon = Date().timeIntervalSince1970 * 1000 + 3_600_000
    let both = EngineLANSharing.PasskeyParameters(required: true, sessions: [
      .init(tokenHash: hash(alpha), expiresAt: soon), .init(tokenHash: hash(beta), expiresAt: soon),
    ])
    try await withGateway(passkey: both) { gateway, _, _, log, port in
      let header: (String) -> [String: String] = { [LANGateway.passkeySessionHeader: $0] }
      // The LAN key alone no longer suffices; an unknown session fails too.
      #expect(try await call(port, "GET", "/v1/models").status == 401)
      #expect(try await call(port, "GET", "/v1/models", headers: header("orvlet-passkey-session-nope")).status == 401)
      #expect(try await call(port, "GET", "/v1/models", headers: header(alpha)).status == 200)
      // Revoking alpha (a sync without it) fails its next request; beta keeps working.
      try gateway.updatePasskeySessions(.init(required: true, sessions: [.init(tokenHash: hash(beta), expiresAt: soon)]))
      #expect(try await call(port, "GET", "/v1/models", headers: header(alpha)).status == 401)
      #expect(try await call(port, "GET", "/v1/models", headers: header(beta)).status == 200)
      // An expired session fails, and turning gating off restores LAN-key-only behavior.
      try gateway.updatePasskeySessions(.init(required: true, sessions: [.init(tokenHash: hash(beta), expiresAt: 1)]))
      #expect(try await call(port, "GET", "/v1/models", headers: header(beta)).status == 401)
      try gateway.updatePasskeySessions(.init(required: false, sessions: []))
      #expect(try await call(port, "GET", "/v1/models").status == 200)
      // A malformed session hash is refused, and no session token reaches the log.
      #expect(throws: CoreFailure.self) {
        try gateway.updatePasskeySessions(.init(required: true, sessions: [.init(tokenHash: "not-a-hash", expiresAt: soon)]))
      }
      #expect(!log.recent().contains { entry in entry.fields.values.contains { $0 == .string(alpha) || $0 == .string(beta) } })
    }
  }

  /// One raw exchange with the gateway: everything it sends until it closes.
  private func raw(_ port: UInt16, _ text: String) throws -> Data {
    let fd = socket(AF_INET, SOCK_STREAM, 0)
    defer { close(fd) }
    var timeout = timeval(tv_sec: 10, tv_usec: 0)
    setsockopt(fd, SOL_SOCKET, SO_RCVTIMEO, &timeout, socklen_t(MemoryLayout<timeval>.size))
    var address = sockaddr_in(sin_len: UInt8(MemoryLayout<sockaddr_in>.size), sin_family: sa_family_t(AF_INET),
      sin_port: port.bigEndian, sin_addr: in_addr(s_addr: in_addr_t(INADDR_LOOPBACK).bigEndian), sin_zero: (0, 0, 0, 0, 0, 0, 0, 0))
    let connected = withUnsafePointer(to: &address) {
      $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { connect(fd, $0, socklen_t(MemoryLayout<sockaddr_in>.size)) }
    }
    guard connected == 0 else { throw CoreFailure(code: "test", message: "connect") }
    _ = Data(text.utf8).withUnsafeBytes { send(fd, $0.baseAddress, $0.count, 0) }
    var received = Data(), chunk = [UInt8](repeating: 0, count: 4096)
    while true {
      let count = recv(fd, &chunk, chunk.count, 0)
      if count <= 0 { break }
      received.append(contentsOf: chunk.prefix(count))
    }
    return received
  }

  @Test func headRequestsAreAnsweredWithoutABody() async throws {
    try await withGateway { _, responder, _, _, port in
      for request in ["HEAD /v1/models HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer \(Self.key)\r\n\r\n",
        "HEAD /v1/models HTTP/1.1\r\nHost: x\r\n\r\n", "HEAD /metrics HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer \(Self.key)\r\n\r\n"] {
        let reply = try raw(port, request)
        let text = String(decoding: reply, as: UTF8.self)
        let end = try #require(text.range(of: "\r\n\r\n"), "\(text)")
        #expect(text[end.upperBound...].isEmpty, "a HEAD reply has no body: \(text)")
        #expect(text.contains("Content-Length: "))
        #expect(text.hasPrefix("HTTP/1.1 403") || text.hasPrefix("HTTP/1.1 401"), "\(text)")
      }
      #expect(responder.calls == 0)
    }
  }

  /// A rate-limit refusal (answered before the request is authenticated) to HEAD has no body either.
  @Test func rateLimitedHeadRequestsHaveNoBody() async throws {
    var limits = LANLimits()
    limits.burst = 1
    limits.requestsPerMinute = 1
    try await withGateway(limits: limits) { _, _, _, _, port in
      _ = try raw(port, "GET /v1/models HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer \(Self.key)\r\n\r\n")
      let text = String(decoding: try raw(port, "HEAD /v1/models HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer \(Self.key)\r\n\r\n"), as: UTF8.self)
      #expect(text.hasPrefix("HTTP/1.1 429"), "\(text)")
      let end = try #require(text.range(of: "\r\n\r\n"))
      #expect(text[end.upperBound...].isEmpty, "\(text)")
    }
  }

  @Test func refusesManagementAndMonitorRoutesEvenWithTheKey() async throws {
    try await withGateway { _, responder, _, _, port in
      for path in ["/health", "/health/", "/api/embed", "/orvlet/metrics", "/orvlet/logs", "/metrics", "/v1/models/status", "/v1/decisions", "/api/chat", "/api/tags",
        "/v1/audio/speech", "/v1/audio/voices"] {
        let method = path.hasPrefix("/api/chat") || path == "/api/embed" || path.hasSuffix("speech") || path.hasSuffix("decisions") ? "POST" : "GET"
        let reply = try await call(port, method, path, json: method == "POST" ? ["model": "loaded-model"] : nil)
        #expect(reply.status == 403, "\(path) answered \(reply.status)")
        #expect(reply.text.contains("not available over the network"))
      }
      // A listed path with another method is refused too (no load, unload or download over the LAN).
      do { let value = try await call(port, "DELETE", "/v1/models").status; #expect(value == 403) }
      do { let value = try await call(port, "GET", "/not-an-engine-route").status; #expect(value == 404) }
      do { let value = try await call(port, "GET", "/v1/models", headers: ["Origin": "http://evil.example"]).status; #expect(value == 403) }
      #expect(responder.calls == 0)
    }
  }

  @Test func forwardsChatAndStreamsItBack() async throws {
    try await withGateway { gateway, responder, _, log, port in
      let plain = try await call(port, "POST", "/v1/chat/completions", json: chat)
      #expect(plain.status == 200)
      #expect(plain.text.contains("Hello from the Mac"))
      #expect(responder.lastRequest?.allowsModelLoad == false)
      var streaming = chat
      streaming["stream"] = true
      let streamed = try await call(port, "POST", "/v1/chat/completions", json: streaming)
      #expect(streamed.status == 200)
      #expect(streamed.text.contains("data: "))
      #expect(streamed.text.contains("[DONE]"))
      let anthropic = try await call(port, "POST", "/v1/messages/", json: ["model": "loaded-model", "max_tokens": 16,
        "messages": [["role": "user", "content": "Hi"]]])
      #expect(anthropic.status == 200)
      let entries = log.recent().filter { $0.event == "lan.request" }
      #expect(entries.count == 3)
      #expect(entries.allSatisfy { $0.fields["client"] == .string("127.0.0.1") && $0.fields["status"] == .int(200) })
      let clients = gateway.clients.snapshot()
      #expect(clients.map(\.address) == ["127.0.0.1"])
      #expect(clients.first?.requests == 3)
    }
  }

  /// This explicitly opted-in integration test proves same-host reachability through a real
  /// non-loopback interface. It does not replace a request from a second device.
  @Test func servesAnExplicitNonLoopbackInterface() async throws {
    guard let address = ProcessInfo.processInfo.environment["ORVLET_ENGINE_LAN_TEST_ADDRESS"]?.trimmingCharacters(in: .whitespacesAndNewlines),
      !address.isEmpty else {
      print("skipped: set ORVLET_ENGINE_LAN_TEST_ADDRESS to one current private or Tailscale IPv4 address to bind a real interface")
      return
    }
    let kind = LANAddressPolicy.classify(address)
    guard kind == .lan || kind == .tailscale else {
      Issue.record("ORVLET_ENGINE_LAN_TEST_ADDRESS must be a private or Tailscale IPv4 address")
      return
    }
    guard LANAddressPolicy.interface(holding: address) != nil else {
      Issue.record("ORVLET_ENGINE_LAN_TEST_ADDRESS must be an address on a current up interface")
      return
    }

    let key = temporaryKey()
    try await withGateway(address: address, key: key, advertise: false) { gateway, responder, advertiser, _, port in
      #expect(gateway.configuration.address == address)
      #expect(gateway.scheme == "http")
      #expect(gateway.advertised.isEmpty)
      #expect(advertiser.active.isEmpty)

      let missingKey = try await call(port, "GET", "/v1/models", key: nil, host: address)
      #expect(missingKey.status == 401)

      let models = try await call(port, "GET", "/v1/models", key: key, host: address)
      #expect(models.status == 200)
      #expect(models.text.contains("loaded-model"))

      let management = try await call(port, "GET", "/health", key: key, host: address)
      #expect(management.status == 403)

      let response = try await call(port, "POST", "/v1/chat/completions", key: key, json: chat, host: address)
      #expect(response.status == 200)
      #expect(response.text.contains("Hello from the Mac"))
      #expect(responder.lastRequest?.allowsModelLoad == false)
    }
  }

  @Test func neverLoadsAModelForTheNetwork() async throws {
    try await withGateway { _, responder, _, _, port in
      var other = chat
      other["model"] = "other-model"
      let reply = try await call(port, "POST", "/v1/chat/completions", json: other)
      #expect(reply.status == 404)
      #expect(reply.text.contains("cannot load models"))
      #expect(responder.calls == 0)
      let models = try await call(port, "GET", "/v1/models")
      #expect(models.status == 200)
      let listed = try #require(try JSONSerialization.jsonObject(with: Data(models.text.utf8)) as? [String: Any])
      let ids = (listed["data"] as? [[String: Any]])?.compactMap { $0["id"] as? String }
      #expect(ids == ["loaded-model", "encoder"])
    }
  }

  @Test func theNoLoadHeaderRestrictsTheLoopbackAPI() {
    #expect(LANGateway.allowsModelLoad([:]))
    #expect(!LANGateway.allowsModelLoad(["x-orvlet-model-load": "never"]))
    #expect(!LANGateway.allowsModelLoad(["x-orvlet-model-load": "NEVER"]))
  }

  @Test func limitsEachClient() async throws {
    var limits = LANLimits()
    limits.requestsPerMinute = 1
    limits.burst = 3
    try await withGateway(limits: limits) { gateway, _, _, log, port in
      for _ in 0..<3 {
        let reply = try await call(port, "GET", "/v1/models")
        #expect(reply.status == 200)
      }
      let limited = try await call(port, "GET", "/v1/models")
      #expect(limited.status == 429)
      #expect(limited.headers["Retry-After"] != nil)
      #expect(log.recent().contains { $0.event == "lan.refused" && $0.fields["reason"] == .string("rate_limited") })
      #expect(gateway.clients.snapshot().first?.refused == 1)
    }
  }

  @Test func locksOutAfterRepeatedWrongKeys() async throws {
    var limits = LANLimits()
    limits.failedKeys = 3
    try await withGateway(limits: limits) { gateway, _, _, _, port in
      for _ in 0..<3 {
        let reply = try await call(port, "GET", "/v1/models", key: "wrong")
        #expect(reply.status == 401)
      }
      // Even the right key is refused while the address is locked out.
      do { let value = try await call(port, "GET", "/v1/models").status; #expect(value == 429) }
      #expect(gateway.clients.snapshot().first?.limitedUntil != nil)
    }
  }

  @Test func connectionLimitPerClient() {
    var limits = LANLimits()
    limits.connectionsPerClient = 2
    let registry = LANClientRegistry(limits: limits)
    #expect(registry.admit("10.0.0.2") == .admitted)
    #expect(registry.admit("10.0.0.2") == .admitted)
    #expect(registry.admit("10.0.0.2") == .limited(retryAfter: 1, reason: "too_many_connections"))
    // Another device is not affected.
    #expect(registry.admit("10.0.0.3") == .admitted)
    registry.release("10.0.0.2")
    #expect(registry.admit("10.0.0.2") == .admitted)
  }

  @Test func advertisesOnlyWhileSharing() async throws {
    let advertiser = RecordingAdvertiser()
    let sharing = EngineLANSharing(upstreamPort: 9, upstreamToken: Self.token, responder: nil, log: nil, advertiser: advertiser,
      allowLoopbackForTesting: true)
    #expect(advertiser.active.isEmpty)
    #expect(sharing.status().enabled == false)
    let started = try sharing.start(.init(address: "127.0.0.1", port: 47_970, key: Self.key, advertise: true,
      advertiseOpenAI: false, serviceName: "Orvlet on Test Mac"))
    #expect(started.enabled)
    #expect(started.advertised == ["_orvlet._tcp"])
    #expect(advertiser.active.map(\.type) == ["_orvlet._tcp"])
    #expect(advertiser.active.first?.port == UInt16(started.port ?? 0))
    #expect(advertiser.active.first?.txt["path"] == "/v1")
    #expect(advertiser.active.first?.name == "Orvlet on Test Mac")
    let stopped = sharing.stop()
    #expect(stopped.enabled == false)
    #expect(advertiser.active.isEmpty)
    // Advertising off: nothing is registered even while sharing.
    let quiet = try sharing.start(.init(address: "127.0.0.1", port: 47_970, key: Self.key, advertise: false,
      advertiseOpenAI: true, serviceName: nil))
    #expect(quiet.advertised.isEmpty)
    #expect(advertiser.active.isEmpty)
    sharing.stop()
    #expect(advertiser.history == ["advertise _orvlet._tcp", "withdraw 1"])
  }

  /// specs/orvlet-engine-lan-sharing.md, "Registration results" (row 559).
  @Test func reportsBonjourRegistrationResults() async throws {
    let advertiser = RecordingAdvertiser()
    let log = EngineLog(directory: nil)
    let sharing = EngineLANSharing(upstreamPort: 9, upstreamToken: Self.token, responder: nil, log: log, advertiser: advertiser,
      allowLoopbackForTesting: true)
    let started = try sharing.start(.init(address: "127.0.0.1", port: 47_972, key: Self.key, advertise: true,
      advertiseOpenAI: true, serviceName: "Orvlet on Test Mac"))
    #expect(started.advertised == ["_orvlet._tcp", "_openai._tcp"])
    #expect(started.advertiseErrors.isEmpty)
    // macOS denies the registration while Orvlet is not allowed on the local network.
    advertiser.report("_orvlet._tcp", bonjourPolicyDenied)
    var status = sharing.status()
    #expect(status.advertised == ["_openai._tcp"])
    #expect(status.advertiseErrors == [LANAdvertiseError(type: "_orvlet._tcp", code: bonjourPolicyDenied)])
    let failures = log.recent().filter { $0.event == "lan.advertise_failed" }
    #expect(failures.count == 1)
    #expect(failures.first?.fields["type"] == .string("_orvlet._tcp"))
    #expect(failures.first?.fields["code"] == .int(-65_570))
    #expect(failures.first?.fields["reason"] == .string("local_network_denied"))
    // The same result again changes nothing and logs nothing new.
    advertiser.report("_orvlet._tcp", bonjourPolicyDenied)
    #expect(log.recent().filter { $0.event == "lan.advertise_failed" }.count == 1)
    // The user allows Orvlet: the registration succeeds and the type is advertised again.
    advertiser.report("_orvlet._tcp", 0)
    status = sharing.status()
    #expect(status.advertised == ["_orvlet._tcp", "_openai._tcp"])
    #expect(status.advertiseErrors.isEmpty)
    #expect(log.recent().contains { $0.event == "lan.advertised" && $0.fields["type"] == .string("_orvlet._tcp") })
    // Another error code is reported without the Local Network reason.
    advertiser.report("_openai._tcp", -65_548)
    status = sharing.status()
    #expect(status.advertiseErrors == [LANAdvertiseError(type: "_openai._tcp", code: -65_548)])
    #expect(log.recent().last { $0.event == "lan.advertise_failed" }?.fields["reason"] == nil)
    // Stopping clears both, and a result after the withdrawal is ignored.
    let stopped = sharing.stop()
    #expect(stopped.advertised.isEmpty && stopped.advertiseErrors.isEmpty)
    advertiser.report("_openai._tcp", bonjourPolicyDenied)
    #expect(sharing.status().advertiseErrors.isEmpty)

    // A registration refused at once is never listed as advertised, and the code is logged.
    advertiser.refuseAtOnce = ["_orvlet._tcp": bonjourPolicyDenied]
    let refused = try sharing.start(.init(address: "127.0.0.1", port: 47_972, key: Self.key, advertise: true,
      advertiseOpenAI: false, serviceName: nil))
    #expect(refused.enabled)
    #expect(refused.advertised.isEmpty)
    #expect(log.recent().last { $0.event == "lan.advertise_failed" }?.fields["reason"] == .string("local_network_denied"))
    let started2 = log.recent().last { $0.event == "lan.started" }
    #expect(started2?.fields["advertised"] == .string(""))
    sharing.stop()
  }

  /// The real DNS-SD advertiser reports its callback's result. Opt-in: it registers a uniquely named
  /// `_orvlet._tcp` on the local-only interface (never sent on a network), which still counts as a
  /// Bonjour operation for macOS Local Network privacy, so it runs only with
  /// ORVLET_ENGINE_BONJOUR_LOCAL_TEST=1 from a process already allowed on the local network.
  @Test(.enabled(if: ProcessInfo.processInfo.environment["ORVLET_ENGINE_BONJOUR_LOCAL_TEST"] == "1"))
  func dnsServiceAdvertiserReportsItsResult() async throws {
    let advertiser = DNSServiceAdvertiser()
    let results = ResultBox()
    let name = "Orvlet row559 test \(UUID().uuidString.prefix(8))"
    try advertiser.advertise(AdvertisedService(name: name, type: "_orvlet._tcp", port: 47_999,
      interfaceIndex: kDNSServiceInterfaceIndexLocalOnly, txt: ["path": "/v1"])) { code in results.append(code) }
    let deadline = Date().addingTimeInterval(10)
    while results.values.isEmpty && Date() < deadline { try await Task.sleep(nanoseconds: 50_000_000) }
    #expect(results.values.first == 0)
    advertiser.withdrawAll()
  }

  @Test func refusesAddressesThatAreNotOnTheLocalNetwork() throws {
    #expect(LANAddressPolicy.classify("192.168.1.20") == .lan)
    #expect(LANAddressPolicy.classify("10.1.2.3") == .lan)
    #expect(LANAddressPolicy.classify("172.20.0.1") == .lan)
    #expect(LANAddressPolicy.classify("172.32.0.1") == .publicAddress)
    #expect(LANAddressPolicy.classify("169.254.3.4") == .lan)
    #expect(LANAddressPolicy.classify("100.100.1.1") == .tailscale)
    #expect(LANAddressPolicy.classify("0.0.0.0") == .wildcard)
    #expect(LANAddressPolicy.classify("127.0.0.1") == .loopback)
    #expect(LANAddressPolicy.classify("8.8.8.8") == .publicAddress)
    #expect(LANAddressPolicy.classify("::1") == .invalid)
    let advertiser = RecordingAdvertiser()
    // Without the test flag (as the control channel always is) these never bind. Starting with a
    // documentation address (not on this Mac) is refused before anything binds.
    let sharing = EngineLANSharing(upstreamPort: 9, upstreamToken: Self.token, responder: nil, log: nil, advertiser: advertiser)
    for address in ["127.0.0.1", "0.0.0.0", "8.8.8.8", "192.0.2.1", "not-an-address"] {
      #expect(throws: CoreFailure.self) {
        try sharing.start(.init(address: address, port: 47_980, key: Self.key, advertise: true, advertiseOpenAI: false, serviceName: nil))
      }
    }
    #expect(throws: CoreFailure.self) {
      try sharing.start(.init(address: "10.255.255.254", port: 47_980, key: "short", advertise: true, advertiseOpenAI: false, serviceName: nil))
    }
    #expect(advertiser.history.isEmpty)
    #expect(sharing.status().enabled == false)
  }

  /// A port left in TIME_WAIT by a closed connection can be bound again at once (SO_REUSEADDR), and
  /// a port another listener holds on the wildcard address is skipped, never shadowed.
  @Test func portAutoSelectReusesTimeWaitPortsButSkipsListenedOnes() throws {
    let first = try PortAutoSelect.bind(address: "127.0.0.1", preferred: 47_970, attempts: 5)
    let port = first.port
    // A connection closed by the listener side first leaves the listener's port in TIME_WAIT.
    let client = socket(AF_INET, SOCK_STREAM, 0)
    var address = sockaddr_in(sin_len: UInt8(MemoryLayout<sockaddr_in>.size), sin_family: sa_family_t(AF_INET),
      sin_port: port.bigEndian, sin_addr: in_addr(s_addr: in_addr_t(INADDR_LOOPBACK).bigEndian), sin_zero: (0, 0, 0, 0, 0, 0, 0, 0))
    _ = withUnsafePointer(to: &address) { $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { connect(client, $0, socklen_t(MemoryLayout<sockaddr_in>.size)) } }
    let accepted = accept(first.descriptor, nil, nil)
    close(accepted)
    close(first.descriptor)
    var buffer: UInt8 = 0
    _ = recv(client, &buffer, 1, 0)
    close(client)
    let again = try PortAutoSelect.bind(address: "127.0.0.1", preferred: port, attempts: 1)
    close(again.descriptor)
    #expect(again.port == port, "the TIME_WAIT port is taken again")

    // Another program's wildcard listener on a port: this address's bind skips it.
    let wildcard = socket(AF_INET, SOCK_STREAM, 0)
    defer { close(wildcard) }
    var any = sockaddr_in(sin_len: UInt8(MemoryLayout<sockaddr_in>.size), sin_family: sa_family_t(AF_INET),
      sin_port: UInt16(47_980).bigEndian, sin_addr: in_addr(s_addr: 0), sin_zero: (0, 0, 0, 0, 0, 0, 0, 0))
    let bound = withUnsafePointer(to: &any) { $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { Darwin.bind(wildcard, $0, socklen_t(MemoryLayout<sockaddr_in>.size)) } }
    guard bound == 0, listen(wildcard, 4) == 0 else { print("skipped: port 47980 is busy"); return }
    let next = try PortAutoSelect.bind(address: "127.0.0.1", preferred: 47_980, attempts: 3)
    close(next.descriptor)
    #expect(next.port != 47_980)
  }

  @Test func portAutoSelectSkipsATakenPort() throws {
    let first = try PortAutoSelect.bind(address: "127.0.0.1", preferred: 47_950)
    defer { close(first.descriptor) }
    #expect(first.port >= 47_950 && first.port < 47_960)
    let second = try PortAutoSelect.bind(address: "127.0.0.1", preferred: first.port)
    defer { close(second.descriptor) }
    #expect(second.port > first.port)
    #expect(PortAutoSelect.candidates(preferred: 65_530) == [65_530, 65_531, 65_532, 65_533, 65_534, 65_535])
    // When every candidate is taken the refusal names the range.
    var held: [Int32] = []
    defer { held.forEach { close($0) } }
    for _ in 0..<3 {
      if let bound = try? PortAutoSelect.bind(address: "127.0.0.1", preferred: 47_940, attempts: 3) { held.append(bound.descriptor) }
    }
    #expect(throws: CoreFailure.self) { try PortAutoSelect.bind(address: "127.0.0.1", preferred: 47_940, attempts: 3) }
  }

  // Row 2369: several named LAN keys; each works alone and a key absent from the list is refused.
  @Test func extraNamedKeysAuthenticateIndependently() async throws {
    let laptop = "orvlet-lan-" + String(repeating: "1", count: 64)
    let phone = "orvlet-lan-" + String(repeating: "b", count: 64)
    let revoked = "orvlet-lan-" + String(repeating: "c", count: 64)
    try await withGateway(extraKeys: [LANNamedKey(name: "laptop", key: laptop), LANNamedKey(name: "phone", key: phone)]) { _, _, _, _, port in
      for good in [Self.key, laptop, phone] {
        let reply = try await call(port, "GET", "/v1/models", key: good)
        #expect(reply.status == 200, "\(reply.text)")
      }
      let refused = try await call(port, "GET", "/v1/models", key: revoked)
      #expect(refused.status == 401)
    }
    // Dropping a key from the list revokes only that key.
    try await withGateway(extraKeys: [LANNamedKey(name: "phone", key: phone)]) { _, _, _, _, port in
      let dropped = try await call(port, "GET", "/v1/models", key: laptop)
      let kept = try await call(port, "GET", "/v1/models", key: phone)
      #expect(dropped.status == 401)
      #expect(kept.status == 200)
    }
  }

  // Row 2369: a scoped key reaches only what its scopes allow; the primary key and an unscoped key reach everything.
  @Test func scopedLANKeysAreLimitedToTheirScopes() async throws {
    let reader = "orvlet-lan-" + String(repeating: "d", count: 64)
    let writer = "orvlet-lan-" + String(repeating: "e", count: 64)
    let open = "orvlet-lan-" + String(repeating: "f", count: 64)
    try await withGateway(extraKeys: [
      LANNamedKey(name: "reader", key: reader, scopes: ["models:read"]),
      LANNamedKey(name: "writer", key: writer, scopes: ["inference"]),
      LANNamedKey(name: "open", key: open),
    ]) { _, _, _, _, port in
      #expect(try await call(port, "GET", "/v1/models", key: reader).status == 200, "a models:read key lists models")
      let readerChat = try await call(port, "POST", "/v1/chat/completions", key: reader, json: chat)
      #expect(readerChat.status == 403 && readerChat.text.contains("inference scope"), "\(readerChat.text)")
      let writerModels = try await call(port, "GET", "/v1/models", key: writer)
      #expect(writerModels.status == 403 && writerModels.text.contains("models:read scope"), "\(writerModels.text)")
      #expect(try await call(port, "POST", "/v1/chat/completions", key: writer, json: chat).status == 200, "an inference key chats")
      for unrestricted in [Self.key, open] {
        #expect(try await call(port, "GET", "/v1/models", key: unrestricted).status == 200)
        #expect(try await call(port, "POST", "/v1/chat/completions", key: unrestricted, json: chat).status == 200)
      }
    }
  }

  @Test func scopeValidation() throws {
    let good = "orvlet-lan-" + String(repeating: "9", count: 64)
    try EngineLANSharing.validateExtraKeys([LANNamedKey(name: "x", key: good, scopes: ["inference", "models:read"])], primary: Self.key)
    for scopes in [[], ["mcp"], ["inference", "inference"], ["admin"]] {
      #expect(throws: CoreFailure.self) { try EngineLANSharing.validateExtraKeys([LANNamedKey(name: "x", key: good, scopes: scopes)], primary: Self.key) }
    }
  }

  @Test func extraKeyValidation() throws {
    let good = "orvlet-lan-" + String(repeating: "9", count: 64)
    try EngineLANSharing.validateExtraKeys([LANNamedKey(name: "x", key: good)], primary: Self.key)
    #expect(throws: CoreFailure.self) { try EngineLANSharing.validateExtraKeys([LANNamedKey(name: "x", key: "short")], primary: Self.key) }
    #expect(throws: CoreFailure.self) { try EngineLANSharing.validateExtraKeys([LANNamedKey(name: "x", key: Self.key)], primary: Self.key) }
    #expect(throws: CoreFailure.self) { try EngineLANSharing.validateExtraKeys([LANNamedKey(name: "primary", key: good)], primary: Self.key) }
    #expect(throws: CoreFailure.self) { try EngineLANSharing.validateExtraKeys([LANNamedKey(name: "", key: good)], primary: Self.key) }
  }

  @Test func keyFormatAndServiceNames() {
    #expect(LANGateway.validKey(Self.key))
    #expect(!LANGateway.validKey(Self.token))
    #expect(!LANGateway.validKey("orvlet-lan-" + String(repeating: "A", count: 64)))
    #expect(LANGateway.serviceName("  ") == "Orvlet Engine")
    #expect(LANGateway.serviceName(String(repeating: "é", count: 40)).utf8.count <= 63)
    #expect(DNSServiceAdvertiser.txtRecord(["path": "/v1", "api": "openai"]) == Data([10] + Array("api=openai".utf8) + [8] + Array("path=/v1".utf8)))
  }
}
