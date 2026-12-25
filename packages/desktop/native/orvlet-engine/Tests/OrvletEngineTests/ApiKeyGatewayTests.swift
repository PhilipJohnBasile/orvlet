// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import CryptoKit
import Darwin
import Foundation
import Testing
@testable import OrvletEngine

/// A responder with one loaded model whose streams can be held open.
private final class KeyResponder: LocalModelResponding, LocalEmbeddingResponding, @unchecked Sendable {
  let lock = NSLock()
  var requests: [LocalInferenceRequest] = []
  var holdSeconds: Double = 0
  /// Completions returned in order by `complete`, before the default answer.
  var scripted: [LocalChatCompletion] = []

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
  private func record(_ model: String, _ request: LocalInferenceRequest) throws {
    lock.withLock { requests.append(request) }
    guard request.allowsModelLoad || model == "loaded-model" else { throw CoreFailure(code: "model_not_found", message: "not loaded") }
  }
  func complete(model: String, request: LocalInferenceRequest) async throws -> LocalChatCompletion {
    try record(model, request)
    if let next = lock.withLock({ scripted.isEmpty ? nil : scripted.removeFirst() }) { return next }
    return LocalChatCompletion(text: "Hello", promptTokens: 3, outputTokens: 1)
  }
  func stream(model: String, request: LocalInferenceRequest) async throws -> LocalModelStream {
    try record(model, request)
    let hold = holdSeconds
    let (events, continuation) = AsyncThrowingStream<LocalModelStreamEvent, Error>.makeStream()
    let worker = Task {
      continuation.yield(.text("Hello "))
      do {
        if hold > 0 { try await Task.sleep(for: .seconds(hold)) }
        continuation.yield(.text("there"))
        continuation.yield(.completion(LocalChatCompletion(text: "Hello there", promptTokens: 3, outputTokens: 2)))
        continuation.finish()
      } catch {
        continuation.finish(throwing: error)
      }
    }
    return LocalModelStream(events: events, cancel: { worker.cancel() }, wait: { await worker.value })
  }
  func configuredEmbeddingModel() async -> String? { "encoder" }
  func embeddingModelIdentifiers() async -> [String] { ["encoder"] }
  func embed(model: String, inputs: [String]) async throws -> (LocalEmbeddingCompletion, LocalEmbeddingDescriptor) {
    throw CoreFailure(code: "unavailable_capability", message: "unused")
  }
  var last: LocalInferenceRequest? { lock.withLock { requests.last } }
}

private final class Events: @unchecked Sendable {
  private let lock = NSLock()
  private var items: [String] = []
  func add(_ id: String) { lock.withLock { items.append(id) } }
  var all: [String] { lock.withLock { items } }
}

@Suite(.serialized) struct ApiKeyGatewayTests {
  static let token = String(repeating: "5", count: 64)

  static func hex(_ bytes: some Sequence<UInt8>) -> String { bytes.map { String(format: "%02x", $0) }.joined() }
  static func sha(_ key: String) -> String { hex(SHA256.hash(data: Data(key.utf8))) }
  static func namedKey(_ id: String) -> String { "orvlet-key-\(id)-" + hex((0..<32).map { _ in UInt8.random(in: 0...255) }) }
  static func agentKey() -> String { "orvlet-agent-" + hex((0..<32).map { _ in UInt8.random(in: 0...255) }) }

  private struct Fixture {
    let service: EngineAPIKeyService
    let responder: KeyResponder
    let log: EngineLog
    let events: Events
    let upstream: UInt16
    let server: LocalModelServer
    let monitor: EngineMonitor
  }

  private func withService(_ body: (Fixture) async throws -> Void) async throws {
    let responder = KeyResponder()
    let log = EngineLog(directory: nil)
    let monitor = EngineMonitor(log: log)
    let server = LocalModelServer(responder: responder, port: 0, accessToken: Self.token, embeddingResponder: responder, monitor: monitor)
    try server.start()
    defer { try? server.stop() }
    let upstream = UInt16(try #require(server.endpoint?.port))
    let events = Events()
    let service = EngineAPIKeyService(upstreamPort: upstream, upstreamToken: Self.token, responder: responder,
      embeddingResponder: responder, log: log, onKeyUsed: { events.add($0) })
    server.apiGatewaySecret = service.gatewaySecret
    defer { service.stop(reason: "test finished") }
    try await body(Fixture(service: service, responder: responder, log: log, events: events, upstream: upstream, server: server, monitor: monitor))
  }

  private func named(_ id: String, _ key: String, scopes: [String] = ["inference", "models:read"], expiresAt: Double? = nil)
    -> EngineAPIKeyService.NamedEntry {
    .init(id: "uk_" + id, sha256: Self.sha(key), scopes: scopes, expiresAt: expiresAt)
  }

  private func call(_ port: UInt16, _ method: String, _ path: String, key: String?, json: [String: Any]? = nil,
    headers: [String: String] = [:]) async throws -> (status: Int, text: String) {
    var request = URLRequest(url: URL(string: "http://127.0.0.1:\(port)\(path)")!)
    request.httpMethod = method
    request.timeoutInterval = 30
    if let key { request.setValue("Bearer \(key)", forHTTPHeaderField: "Authorization") }
    for (name, value) in headers { request.setValue(value, forHTTPHeaderField: name) }
    if let json {
      request.httpBody = try JSONSerialization.data(withJSONObject: json)
      request.setValue("application/json", forHTTPHeaderField: "Content-Type")
    }
    let (data, response) = try await sessionData(for: request)
    return ((response as? HTTPURLResponse)?.statusCode ?? 0, String(decoding: data, as: UTF8.self))
  }

  private let chat: [String: Any] = ["model": "loaded-model", "messages": [["role": "user", "content": "Hi"]]]

  @Test func controlMessagesAreValidatedAndEachKindIsReplacedAlone() async throws {
    try await withService { fixture in
      let service = fixture.service
      #expect(service.status() == .init(supported: true, gateway: nil, keys: 0, apiKeys: 0))
      let valid = named("0123456789abcdef", Self.namedKey("0123456789abcdef"))
      let bad: [EngineAPIKeyService.NamedParameters] = [
        .init(keys: [.init(id: "uk_short", sha256: valid.sha256, scopes: ["inference"], expiresAt: nil)], port: nil),
        .init(keys: [.init(id: valid.id, sha256: "XYZ", scopes: ["inference"], expiresAt: nil)], port: nil),
        .init(keys: [.init(id: valid.id, sha256: valid.sha256, scopes: [], expiresAt: nil)], port: nil),
        .init(keys: [.init(id: valid.id, sha256: valid.sha256, scopes: ["admin"], expiresAt: nil)], port: nil),
        .init(keys: [valid, valid], port: nil),
        .init(keys: [valid], port: 80),
        .init(keys: Array(repeating: valid, count: 65), port: nil),
      ]
      for parameters in bad { #expect(throws: CoreFailure.self) { try service.setNamed(parameters) } }
      #expect(service.status().gateway == nil, "a refused set changes nothing")
      #expect(throws: CoreFailure.self) { try service.setAgent(.init(keys: [.init(id: "uk_0123456789abcdef", sha256: valid.sha256)])) }

      let named = try service.setNamed(.init(keys: [valid], port: nil))
      #expect(named.apiKeys == 1 && named.keys == 0 && named.gateway != nil)
      let port = named.gateway!.port
      let agent = try service.setAgent(.init(keys: [.init(id: "ak_0123456789abcdef", sha256: Self.sha(Self.agentKey()))]))
      #expect(agent.apiKeys == 1 && agent.keys == 1, "the agent set leaves the named keys")
      #expect(agent.gateway?.port == port, "the gateway keeps its port")
      #expect(try service.setNamed(.init(keys: [], port: nil)).keys == 1, "the named set leaves the agent keys")
      #expect(try service.setAgent(.init(keys: [])).gateway == nil, "no keys: the gateway stops")
      #expect(throws: (any Error).self, "nothing listens") { _ = try RawSocket(port: UInt16(port)) }
    }
  }

  @Test func keysScopesAndRoutes() async throws {
    try await withService { fixture in
      let full = Self.namedKey("00000000000000aa"), listing = Self.namedKey("00000000000000bb")
      let expired = Self.namedKey("00000000000000cc"), agent = Self.agentKey()
      _ = try fixture.service.setAgent(.init(keys: [.init(id: "ak_00000000000000dd", sha256: Self.sha(agent))]))
      let status = try fixture.service.setNamed(.init(keys: [named("00000000000000aa", full), named("00000000000000bb", listing, scopes: ["models:read"]),
        named("00000000000000cc", expired, expiresAt: Date().timeIntervalSince1970 - 1)], port: nil))
      let port = UInt16(try #require(status.gateway?.port))
      let lanKey = "orvlet-lan-" + String(repeating: "a", count: 64)
      for key in [nil, Self.namedKey("00000000000000aa"), lanKey, Self.token, "orvlet-agent-" + String(repeating: "0", count: 64)] {
        #expect(try await call(port, "POST", "/v1/chat/completions", key: key, json: chat).status == 401, "\(key ?? "no key")")
      }
      let expiredReply = try await call(port, "POST", "/v1/chat/completions", key: expired, json: chat)
      #expect(expiredReply.status == 401 && expiredReply.text.contains("expired"))
      #expect(try await call(port, "POST", "/v1/chat/completions", key: full, json: chat).status == 200)
      #expect(try await call(port, "POST", "/v1/chat/completions", key: agent, json: chat).status == 200)
      let completion = try await call(port, "POST", "/v1/completions", key: full, json: ["model": "loaded-model", "prompt": "Hi"])
      #expect(completion.status == 200, "\(completion.status) \(completion.text.prefix(300))")
      #expect(try await call(port, "GET", "/v1/models", key: listing).status == 200)
      let scoped = try await call(port, "POST", "/v1/chat/completions", key: listing, json: chat)
      #expect(scoped.status == 403 && scoped.text.contains("inference"))
      #expect(try await call(port, "GET", "/v1/models", key: full, headers: ["Origin": "http://evil.example"]).status == 403)
      for (method, path) in [("GET", "/orvlet/metrics"), ("POST", "/v1/decisions"), ("GET", "/api/tags"), ("POST", "/v1/mtplx/cancel/x"),
        ("GET", "/v1/responses/resp_x"), ("POST", "/v1/audio/speech"), ("GET", "/health")] {
        #expect(try await call(port, method, path, key: full, json: method == "POST" ? [:] : nil).status == 403, "\(path)")
      }
      // A key never loads a model, on any route (Responses included).
      var other = chat
      other["model"] = "other-model"
      let refused = try await call(port, "POST", "/v1/chat/completions", key: full, json: other)
      #expect(refused.status == 404 && refused.text.contains("API keys cannot load models"))
      let responses = try await call(port, "POST", "/v1/responses", key: full, json: ["model": "other-model", "input": "Hi"])
      #expect(responses.status == 404)
      #expect(try await call(port, "POST", "/v1/responses", key: full, json: ["model": "loaded-model", "input": "Hi"]).status == 200)
      #expect(fixture.responder.last?.allowsModelLoad == false, "the forwarded Responses request may not load")
      // Logged by id and kind, never the key.
      let entries = fixture.log.recent()
      #expect(entries.contains { $0.event == "apikeys.request" && $0.fields["keyId"] == .string("uk_00000000000000aa") && $0.fields["kind"] == .string("named") })
      #expect(entries.contains { $0.event == "apikeys.request" && $0.fields["kind"] == .string("agent") })
      #expect(!entries.contains { entry in entry.fields.values.contains { [.string(full), .string(agent)].contains($0) } })
      // One keyUsed per key per minute.
      #expect(fixture.events.all.filter { $0 == "uk_00000000000000aa" }.count == 1)
    }
  }

  /// Row 1499: a named key polls, replays, cancels and deletes the background responses it created
  /// through the key gateway, and nobody else's (specs/openai-responses-hosted-tools.md,
  /// "Polling through the key gateway").
  @Test func aKeyReachesOnlyItsOwnBackgroundResponsesThroughTheGateway() async throws {
    let responder = KeyResponder()
    let state = FileManager.default.temporaryDirectory.appendingPathComponent("gateway-bg-\(UUID().uuidString)").path
    defer { try? FileManager.default.removeItem(atPath: state) }
    let server = LocalModelServer(responder: responder, port: 0, accessToken: Self.token, embeddingResponder: responder,
      stateDirectory: state)
    try server.start()
    defer { try? server.stop() }
    let upstream = UInt16(try #require(server.endpoint?.port))
    let service = EngineAPIKeyService(upstreamPort: upstream, upstreamToken: Self.token, responder: responder,
      embeddingResponder: responder, log: EngineLog(directory: nil), onKeyUsed: { _ in })
    defer { service.stop(reason: "test finished") }
    server.apiGatewaySecret = service.gatewaySecret
    let owner = Self.namedKey("00000000000000e1"), stranger = Self.namedKey("00000000000000e2")
    let status = try service.setNamed(.init(keys: [named("00000000000000e1", owner), named("00000000000000e2", stranger)], port: nil))
    let port = UInt16(try #require(status.gateway?.port))

    let created = try await call(port, "POST", "/v1/responses", key: owner,
      json: ["model": "loaded-model", "input": "Hi", "background": true])
    #expect(created.status == 200, "\(created.text.prefix(300))")
    let id = try #require((try JSONSerialization.jsonObject(with: Data(created.text.utf8)) as? [String: Any])?["id"] as? String)
    var final = ""
    for _ in 0..<100 {
      let polled = try await call(port, "GET", "/v1/responses/\(id)", key: owner)
      #expect(polled.status == 200, "\(polled.text.prefix(300))")
      final = polled.text
      if polled.text.contains("\"completed\"") || polled.text.contains("\"failed\"") { break }
      try await Task.sleep(for: .milliseconds(50))
    }
    // The fixture responder's stream ends without a matching receipt, so the run settles `failed`; what
    // matters here is that the owner polled it to a terminal state through the gateway.
    #expect(final.contains("\"completed\"") || final.contains("\"failed\""), "\(final.prefix(300))")
    // The query reaches the engine: the replay is an event stream, and starting_after narrows it.
    let replay = try await call(port, "GET", "/v1/responses/\(id)?stream=true", key: owner)
    #expect(replay.status == 200 && replay.text.contains("response.created")
      && (replay.text.contains("response.completed") || replay.text.contains("response.failed")),
      "\(replay.text.prefix(300))")
    let tail = try await call(port, "GET", "/v1/responses/\(id)?stream=true&starting_after=0", key: owner)
    #expect(tail.status == 200 && !tail.text.contains("response.created"), "\(tail.text.prefix(300))")
    #expect(try await call(port, "GET", "/v1/responses/\(id)/input_items", key: owner).status == 200)
    // Another key, and a malformed id, are not let through.
    for (method, path) in [("GET", "/v1/responses/\(id)"), ("GET", "/v1/responses/\(id)?stream=true"),
      ("POST", "/v1/responses/\(id)/cancel"), ("DELETE", "/v1/responses/\(id)"), ("GET", "/v1/responses/\(id)/input_items")] {
      let reply = try await call(port, method, path, key: stranger, json: method == "POST" ? [:] : nil)
      #expect(reply.status == 404, "\(method) \(path) for another key: \(reply.status) \(reply.text.prefix(200))")
    }
    // A response created with Orvlet's own token is not reachable by any key either.
    var request = URLRequest(url: URL(string: "http://127.0.0.1:\(upstream)/v1/responses")!)
    request.httpMethod = "POST"
    request.setValue("Bearer \(Self.token)", forHTTPHeaderField: "Authorization")
    request.setValue("application/json", forHTTPHeaderField: "Content-Type")
    request.httpBody = try JSONSerialization.data(withJSONObject: ["model": "loaded-model", "input": "Hi", "background": true])
    let (ownData, _) = try await sessionData(for: request)
    let ownID = try #require((try JSONSerialization.jsonObject(with: ownData) as? [String: Any])?["id"] as? String)
    #expect(try await call(port, "GET", "/v1/responses/\(ownID)", key: owner).status == 404)
    // The owner cancels (idempotent on a terminal response) and deletes it.
    #expect(try await call(port, "POST", "/v1/responses/\(id)/cancel", key: owner, json: [:]).status == 200)
    #expect(try await call(port, "DELETE", "/v1/responses/\(id)", key: owner).status == 200)
    #expect(try await call(port, "GET", "/v1/responses/\(id)", key: owner).status == 404)
  }

  /// The Responses API honors `X-Orvlet-Model-Load: never` on the loopback API itself.
  @Test func responsesHonorTheNoLoadHeader() async throws {
    try await withService { fixture in
      for (header, expected) in [(nil, true), ("never", false)] {
        var request = URLRequest(url: URL(string: "http://127.0.0.1:\(fixture.upstream)/v1/responses")!)
        request.httpMethod = "POST"
        request.setValue("Bearer \(Self.token)", forHTTPHeaderField: "Authorization")
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        if let header { request.setValue(header, forHTTPHeaderField: "X-Orvlet-Model-Load") }
        request.httpBody = try JSONSerialization.data(withJSONObject: ["model": "loaded-model", "input": "Hi"])
        let (_, response) = try await sessionData(for: request)
        #expect((response as? HTTPURLResponse)?.statusCode == 200)
        #expect(fixture.responder.last?.allowsModelLoad == expected, "header \(header ?? "absent")")
      }
    }
  }

  @Test func revokingAKeyCutsOffItsStream() async throws {
    try await withService { fixture in
      fixture.responder.holdSeconds = 5
      let key = Self.namedKey("00000000000000ee")
      let status = try fixture.service.setNamed(.init(keys: [named("00000000000000ee", key)], port: nil))
      let port = UInt16(try #require(status.gateway?.port))
      let socket = try RawSocket(port: port)
      let body = #"{"model":"loaded-model","stream":true,"messages":[{"role":"user","content":"Hi"}]}"#
      socket.send("POST /v1/chat/completions HTTP/1.1\r\nHost: 127.0.0.1:\(port)\r\nAuthorization: Bearer \(key)\r\nContent-Type: application/json\r\nContent-Length: \(body.utf8.count)\r\n\r\n\(body)")
      #expect(socket.readUntil("Hello"), "the stream began")
      let started = ContinuousClock.now
      _ = try fixture.service.setNamed(.init(keys: [], port: nil))
      socket.drain()
      print("revoked stream ended after", started.duration(to: .now))
      #expect(started.duration(to: .now) < .seconds(3), "the stream ended at once, not after the 5-second answer")
      #expect(throws: (any Error).self, "no keys: nothing listens") { _ = try RawSocket(port: port) }
    }
  }

  @Test func disconnectedStreamReachesNativeCancellationRouteAndNormalStreamDoesNot() async throws {
    try await withService { fixture in
      fixture.responder.holdSeconds = 5
      let key = Self.namedKey("00000000000000aa")
      let status = try fixture.service.setNamed(.init(keys: [named("00000000000000aa", key)], port: nil))
      let port = UInt16(try #require(status.gateway?.port))
      let socket = try RawSocket(port: port)
      let body = #"{"model":"loaded-model","stream":true,"metadata":{"mtplx_request_id":"body-id"},"messages":[{"role":"user","content":"Hi"}]}"#
      socket.send(Self.streamRequest(port, key: key, body: body))
      try #require(socket.readUntil("Hello"))
      #expect(fixture.server.admissionState.inFlight == 1)
      let disconnected = ContinuousClock.now
      shutdown(socket.fd, SHUT_RDWR)
      let cancelled = await EngineServerHardeningTests.wait(0.5) {
        let records = fixture.monitor.metrics.recent()
        return records.contains { $0.route == EngineCancellationRegistry.route && $0.status == 200 }
          && records.contains { $0.route == "/v1/chat/completions" && $0.errorCode == "request_cancelled" }
          && fixture.server.admissionState.inFlight == 0
      }
      let elapsed = disconnected.duration(to: .now)
      #expect(cancelled && elapsed < .milliseconds(500), "native cancellation and request cleanup took \(elapsed)")
      #expect(fixture.server.cancellations.activeCount == 0)

      fixture.responder.holdSeconds = 0
      var normal = chat
      normal["stream"] = true
      let reply = try await call(port, "POST", "/v1/chat/completions", key: key, json: normal)
      #expect(reply.status == 200 && reply.text.contains("[DONE]"), "\(reply.text)")
      #expect(fixture.monitor.metrics.recent().filter { $0.route == EngineCancellationRegistry.route }.count == 1)
      let forbidden = try await call(port, "POST", "/v1/mtplx/cancel/header-id", key: key)
      #expect(forbidden.status == 403)
    }
  }

  static func streamRequest(_ port: UInt16, key: String, body: String) -> String {
    "POST /v1/chat/completions HTTP/1.1\r\nHost: 127.0.0.1:\(port)\r\nAuthorization: Bearer \(key)\r\n"
      + "X-MTPLX-Request-ID: header-id\r\nContent-Type: application/json\r\nContent-Length: \(body.utf8.count)\r\n\r\n\(body)"
  }

  @Test func expiryEndsAnOpenStreamAndTheGatewayIsLoopbackOnly() async throws {
    try await withService { fixture in
      fixture.responder.holdSeconds = 6
      let key = Self.namedKey("00000000000000ff")
      let status = try fixture.service.setNamed(.init(keys: [named("00000000000000ff", key, expiresAt: Date().timeIntervalSince1970 + 1.5)], port: nil))
      let port = UInt16(try #require(status.gateway?.port))
      let socket = try RawSocket(port: port)
      let body = #"{"model":"loaded-model","stream":true,"messages":[{"role":"user","content":"Hi"}]}"#
      socket.send("POST /v1/chat/completions HTTP/1.1\r\nHost: 127.0.0.1:\(port)\r\nx-api-key: \(key)\r\nContent-Type: application/json\r\nContent-Length: \(body.utf8.count)\r\n\r\n\(body)")
      #expect(socket.readUntil("Hello"))
      let started = ContinuousClock.now
      socket.drain()
      print("expired stream ended after", started.duration(to: .now))
      #expect(started.duration(to: .now) < .seconds(4), "the key expired while its answer streamed")
      // Not reachable on this Mac's other addresses.
      if let address = RawSocket.nonLoopbackAddress() {
        #expect(throws: (any Error).self) { _ = try RawSocket(port: port, address: address) }
      }
    }
  }

  @Test func aRefusedPortKeepsTheListenerAndStillAppliesTheKeys() async throws {
    try await withService { fixture in
      let key = Self.namedKey("0000000000000011")
      guard let free = try? PortAutoSelect.bind(address: "127.0.0.1", preferred: 47_880, attempts: 10) else { return }
      let wanted = free.port
      close(free.descriptor)
      let status = try fixture.service.setNamed(.init(keys: [named("0000000000000011", key)], port: Int(wanted)))
      #expect(status.gateway == .init(port: Int(wanted), requestedPort: Int(wanted), fallback: false))
      // Another program holds the next fixed port: the port change is refused, the running gateway stays,
      // and the key change applies to it (a revoked key never comes back).
      let holder = try PortAutoSelect.bind(address: "127.0.0.1", preferred: wanted + 1, attempts: 1)
      defer { close(holder.descriptor) }
      let other = Self.namedKey("0000000000000012")
      #expect(throws: CoreFailure.self) {
        try fixture.service.setNamed(.init(keys: [named("0000000000000012", other)], port: Int(holder.port)))
      }
      #expect(fixture.service.status().gateway?.port == Int(wanted), "the old listener still runs")
      #expect(try await call(UInt16(wanted), "GET", "/v1/models", key: key).status == 401, "the key left the set")
      #expect(try await call(UInt16(wanted), "GET", "/v1/models", key: other).status == 200, "the new key works on the old port")
      #expect(fixture.service.status().gateway?.requestedPort == Int(wanted))
      // The review's sequence: K1 and K2 on a port, a refused port change, then K1 revoked with the refused port.
      let k1 = Self.namedKey("0000000000000013"), k2 = Self.namedKey("0000000000000014")
      _ = try fixture.service.setNamed(.init(keys: [named("0000000000000013", k1), named("0000000000000014", k2)], port: Int(wanted)))
      #expect(throws: CoreFailure.self) {
        try fixture.service.setNamed(.init(keys: [named("0000000000000013", k1), named("0000000000000014", k2)], port: Int(holder.port)))
      }
      #expect(throws: CoreFailure.self) { try fixture.service.setNamed(.init(keys: [named("0000000000000014", k2)], port: Int(holder.port))) }
      #expect(try await call(UInt16(wanted), "GET", "/v1/models", key: k1).status == 401, "the revoked key stays revoked")
      #expect(try await call(UInt16(wanted), "GET", "/v1/models", key: k2).status == 200)
    }
  }

  @Test func browserRequestsAndKeylessRequestsAreHandledSafely() async throws {
    try await withService { fixture in
      let key = Self.namedKey("0000000000000021")
      let status = try fixture.service.setNamed(.init(keys: [named("0000000000000021", key)], port: nil))
      let port = UInt16(try #require(status.gateway?.port))
      // DNS rebinding: another Host name is refused; so is the fetch metadata a browser adds (no-cors too):
      // browsers send Sec-Fetch-Site with every request to a loopback address.
      func raw(_ host: String, _ extra: String) throws -> String {
        let socket = try RawSocket(port: port)
        socket.send("GET /v1/models HTTP/1.1\r\nHost: \(host)\r\n\(extra)Authorization: Bearer \(key)\r\nConnection: close\r\n\r\n")
        var reply = Data(), chunk = [UInt8](repeating: 0, count: 4096)
        while true { let count = recv(socket.fd, &chunk, chunk.count, 0); if count <= 0 { break }; reply.append(contentsOf: chunk.prefix(count)) }
        return String(decoding: reply, as: UTF8.self)
      }
      let local = "127.0.0.1:\(port)"
      for (host, extra) in [("evil.example:\(port)", ""), (local, "Sec-Fetch-Site: cross-site\r\n"),
        (local, "Sec-Fetch-Site: same-origin\r\nSec-Fetch-Mode: no-cors\r\n"), (local, "Sec-Fetch-Mode: cors\r\nSec-Fetch-Site: cross-site\r\n")] {
        #expect(try raw(host, extra).hasPrefix("HTTP/1.1 403"), "\(host) \(extra)")
      }
      // Node.js's built-in fetch adds `Sec-Fetch-Mode: cors` (and no Sec-Fetch-Site or Origin) to every
      // request; a local Node program with a valid key is not a browser.
      let node = try raw(local, "Sec-Fetch-Mode: cors\r\nAccept: */*\r\nAccept-Language: *\r\nUser-Agent: node\r\n")
      #expect(node.hasPrefix("HTTP/1.1 200"), "a Node fetch client is accepted: \(node.prefix(120))")
      // Requests with no key are 401 but never lock the address out; wrong keys do.
      for _ in 0..<15 { #expect(try await call(port, "GET", "/v1/models", key: nil).status == 401) }
      #expect(try await call(port, "GET", "/v1/models", key: key).status == 200)
      // Wrong keys with the victim's public id lock out only wrong keys: the victim's valid key still works.
      let guessed = "orvlet-key-0000000000000021-" + String(repeating: "0", count: 64)
      for _ in 0..<10 { #expect(try await call(port, "GET", "/v1/models", key: guessed).status == 401) }
      let locked = try await call(port, "GET", "/v1/models", key: guessed)
      #expect(locked.status == 429, "wrong keys in that bucket are slowed")
      #expect(try await call(port, "GET", "/v1/models", key: key).status == 200, "the valid key with that id is never locked out")
      #expect(!EngineKeyTable.lockoutBucket(Self.agentKey()).contains("orvlet-agent-"), "the bucket never holds key text")
      #expect(LANGateway.asksForMCPTools(Data(#"{"tools":[{"type":"mcp","server_label":"x"}]}"#.utf8)))
      #expect(LANGateway.asksForMCPTools(Data(#"{"integrations":["mcp/x"]}"#.utf8)))
      #expect(!LANGateway.asksForMCPTools(Data(#"{"tools":[{"type":"function"}]}"#.utf8)))
    }
  }

  /// Key-set changes are applied one at a time: many at once leave exactly one listener, owned.
  @Test func concurrentKeySetsLeaveNoOrphanListener() async throws {
    try await withService { fixture in
      let service = fixture.service
      let key = Self.namedKey("0000000000000041"), agent = Self.agentKey()
      var found: [UInt16] = []
      for _ in 0..<4 {
        guard let free = try? PortAutoSelect.bind(address: "127.0.0.1", preferred: UInt16.random(in: 49_000...49_900), attempts: 20) else { continue }
        found.append(free.port); close(free.descriptor)
      }
      let ports = found
      let namedEntry = named("0000000000000041", key)
      let agentEntry = EngineAPIKeyService.AgentEntry(id: "ak_0000000000000042", sha256: Self.sha(agent))
      let seen = RecordList()
      await withTaskGroup(of: Void.self) { group in
        for index in 0..<24 {
          group.addTask {
            let port = index % 3 == 0 ? nil : ports.isEmpty ? nil : Int(ports[index % ports.count])
            if index % 2 == 0, let status = try? service.setNamed(.init(keys: [namedEntry], port: port)),
              let gateway = status.gateway { seen.add(String(gateway.port)) }
            else if let status = try? service.setAgent(.init(keys: [agentEntry])),
              let gateway = status.gateway { seen.add(String(gateway.port)) }
          }
        }
      }
      let running = try #require(service.status().gateway?.port)
      service.stop(reason: "test")
      // Every listener any change started is gone: none was left running unowned.
      for port in Set(seen.all.compactMap(UInt16.init) + [UInt16(running)]) {
        #expect(throws: (any Error).self, "port \(port) still listens") { _ = try RawSocket(port: port) }
      }
    }
  }

  /// LM Studio integrations through the key gateway with a named mcp key (review M1, H1): the gateway
  /// forwards the key id with its secret, and the loopback API runs the loop.
  @Test func lmStudioIntegrationsWorkThroughTheGateway() async throws {
    final class Holder: @unchecked Sendable { var broker: EngineAPIToolBroker? }
    let holder = Holder()
    holder.broker = EngineAPIToolBroker(send: { message in
      guard let event = message["apiTools"] as? [String: Any], let id = event["id"] as? String else { return }
      if event["op"] as? String == "list" {
        holder.broker?.resolve(.init(id: id, tools: [.init(name: "read_file", description: nil, inputSchema: .object(["type": .string("object")]))],
          output: nil, refused: nil))
      } else if event["op"] as? String == "call" {
        holder.broker?.resolve(.init(id: id, tools: nil, output: "file text", refused: nil))
      }
    })
    let responder = KeyResponder()
    responder.scripted = [LocalChatCompletion(text: "", promptTokens: 1, outputTokens: 1, finishReason: "tool_calls",
      toolCalls: [LocalToolCall(id: "call_g1", name: "mcp__files__read_file", arguments: "{}")]),
      LocalChatCompletion(text: "Read it.", promptTokens: 1, outputTokens: 1)]
    let server = LocalModelServer(responder: responder, port: 0, accessToken: Self.token)
    let service = EngineAPIKeyService(upstreamPort: 0, upstreamToken: Self.token, responder: responder, log: nil)
    server.apiKeyTable = service.table
    server.apiToolBroker = holder.broker
    server.apiGatewaySecret = service.gatewaySecret
    try server.start()
    defer { try? server.stop() }
    let upstream = UInt16(try #require(server.endpoint?.port))
    let wired = EngineAPIKeyService(upstreamPort: upstream, upstreamToken: Self.token, responder: responder, log: nil,
      gatewaySecret: service.gatewaySecret)
    server.apiKeyTable = wired.table
    defer { wired.stop(reason: "test finished") }
    let key = Self.namedKey("0000000000000031")
    let status = try wired.setNamed(.init(keys: [.init(id: "uk_0000000000000031", sha256: Self.sha(key), scopes: ["inference", "mcp"], expiresAt: nil)], port: nil))
    let port = UInt16(try #require(status.gateway?.port))
    let reply = try await call(port, "POST", "/api/v1/chat", key: key, json: ["model": "loaded-model", "input": "Read", "integrations": ["mcp/files"]])
    #expect(reply.status == 200, "\(reply.text.prefix(300))")
    #expect(reply.text.contains(#""type":"tool_call""#) && reply.text.contains("Read it."))
    // Without the mcp scope the same request is refused before any tool is listed.
    let plain = Self.namedKey("0000000000000032")
    _ = try wired.setNamed(.init(keys: [.init(id: "uk_0000000000000032", sha256: Self.sha(plain), scopes: ["inference"], expiresAt: nil)], port: nil))
    #expect(try await call(port, "POST", "/api/v1/chat", key: plain, json: ["model": "loaded-model", "input": "Read", "integrations": ["mcp/files"]]).status == 403)
  }
}

/// A raw client socket.
final class RawSocket {
  let fd: Int32

  init(port: UInt16, address: String = "127.0.0.1") throws {
    fd = Darwin.socket(AF_INET, SOCK_STREAM, 0)
    var timeout = timeval(tv_sec: 10, tv_usec: 0)
    setsockopt(fd, SOL_SOCKET, SO_RCVTIMEO, &timeout, socklen_t(MemoryLayout<timeval>.size))
    var parsed = in_addr()
    inet_pton(AF_INET, address, &parsed)
    var target = sockaddr_in(sin_len: UInt8(MemoryLayout<sockaddr_in>.size), sin_family: sa_family_t(AF_INET),
      sin_port: port.bigEndian, sin_addr: parsed, sin_zero: (0, 0, 0, 0, 0, 0, 0, 0))
    let connected = withUnsafePointer(to: &target) {
      $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { connect(fd, $0, socklen_t(MemoryLayout<sockaddr_in>.size)) }
    }
    guard connected == 0 else { close(fd); throw CoreFailure(code: "test", message: "connect refused") }
  }
  deinit { close(fd) }

  func send(_ text: String) { _ = Data(text.utf8).withUnsafeBytes { Darwin.send(fd, $0.baseAddress, $0.count, 0) } }

  /// Reads until `marker` arrives (true) or the connection ends (false).
  func readUntil(_ marker: String) -> Bool {
    var received = Data(), chunk = [UInt8](repeating: 0, count: 4096)
    while !String(decoding: received, as: UTF8.self).contains(marker) {
      let count = recv(fd, &chunk, chunk.count, 0)
      if count <= 0 { return false }
      received.append(contentsOf: chunk.prefix(count))
    }
    return true
  }

  /// Reads until the server closes.
  func drain() {
    var chunk = [UInt8](repeating: 0, count: 4096)
    while recv(fd, &chunk, chunk.count, 0) > 0 {}
  }

  /// An IPv4 address of this Mac other than loopback, when it has one.
  static func nonLoopbackAddress() -> String? {
    var list: UnsafeMutablePointer<ifaddrs>?
    guard getifaddrs(&list) == 0, let first = list else { return nil }
    defer { freeifaddrs(list) }
    var cursor: UnsafeMutablePointer<ifaddrs>? = first
    while let entry = cursor {
      defer { cursor = entry.pointee.ifa_next }
      guard let address = entry.pointee.ifa_addr, address.pointee.sa_family == sa_family_t(AF_INET),
        entry.pointee.ifa_flags & UInt32(IFF_UP) != 0, entry.pointee.ifa_flags & UInt32(IFF_LOOPBACK) == 0 else { continue }
      var buffer = [CChar](repeating: 0, count: Int(INET_ADDRSTRLEN))
      let text = address.withMemoryRebound(to: sockaddr_in.self, capacity: 1) { pointer -> String? in
        var value = pointer.pointee.sin_addr
        return inet_ntop(AF_INET, &value, &buffer, socklen_t(INET_ADDRSTRLEN)).map { String(cString: $0) }
      }
      if let text { return text }
    }
    return nil
  }
}
