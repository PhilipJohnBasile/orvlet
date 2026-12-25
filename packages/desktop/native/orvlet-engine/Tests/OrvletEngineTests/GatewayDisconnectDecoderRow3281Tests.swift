// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Darwin
import Foundation
import Testing
@testable import OrvletEngine

/// The real GGUF decoder in CPU mode, using the 1.2 MB TinyStories fixture described in the row 1105 receipt.
struct GatewayDisconnectDecoderRow3281Tests {
  static let home = ProcessInfo.processInfo.environment["ORVLET_ENGINE_TEST_ROW3281_MODEL_HOME"]
  static let prefix = "lmstudio/ggml-org/tinyllamas-stories260K-chatml-GGUF/"

  @Test(.enabled(if: home != nil))
  func downstreamDisconnectCancelsTheDecoderAndAllowsAnotherRequest() async throws {
    var options = EngineOptions()
    options.home = try #require(Self.home)
    let host = EngineModelHost(governor: EngineGovernor(observeSystem: false), options: options)
    let model = try #require(await host.models().first { $0.id.hasPrefix(Self.prefix) }?.id)
    var profile = NativeLoadProfile(context: .tokens(512))
    profile.gpuLayers = 0
    profile.cpuThreads = 1
    let loaded = try await host.load(model, profile: profile)
    #expect(loaded.model?.offloadedLayers == 0)

    let token = ApiKeyGatewayTests.token
    let log = EngineLog(directory: nil)
    let monitor = EngineMonitor(log: log)
    let server = LocalModelServer(responder: host, port: 0, accessToken: token, monitor: monitor)
    try server.start()
    defer { try? server.stop() }
    let upstream = UInt16(try #require(server.endpoint?.port))
    let service = EngineAPIKeyService(upstreamPort: upstream, upstreamToken: token, responder: host, log: log)
    server.apiGatewaySecret = service.gatewaySecret
    defer { service.stop(reason: "test finished") }
    let keyID = "00000000000000bb"
    let key = ApiKeyGatewayTests.namedKey(keyID)
    let settings = try service.setNamed(.init(
      keys: [.init(id: "uk_" + keyID, sha256: ApiKeyGatewayTests.sha(key), scopes: ["inference"], expiresAt: nil)],
      port: nil
    ))
    let port = UInt16(try #require(settings.gateway?.port))

    let socket = try RawSocket(port: port)
    let body = #"{"model":"\#(model)","stream":true,"max_tokens":440,"logit_bias":{"2":-100},"messages":[{"role":"user","content":"Once upon a time, there was a little dog."}]}"#
    socket.send(ApiKeyGatewayTests.streamRequest(port, key: key, body: body))
    try #require(socket.readUntil("\"content\":"))
    try #require(await host.residentSlots().first?.busy == true)
    let closed = ContinuousClock.now
    shutdown(socket.fd, SHUT_RDWR)

    let released = await EngineServerHardeningTests.wait(0.5) {
      monitor.metrics.recent().contains { $0.route == "/v1/chat/completions" && $0.errorCode == "request_cancelled" }
    }
    let elapsed = closed.duration(to: .now)
    #expect(released && elapsed < .milliseconds(500), "native decoder cancellation took \(elapsed)")
    #expect(await host.residentSlots().first?.busy == false)
    #expect(monitor.metrics.recent().contains { $0.route == EngineCancellationRegistry.route && $0.status == 200 })

    let followUp = try RawSocket(port: port)
    let shortBody = #"{"model":"\#(model)","stream":true,"max_tokens":2,"messages":[{"role":"user","content":"Tell a story."}]}"#
    followUp.send(ApiKeyGatewayTests.streamRequest(port, key: key, body: shortBody))
    let response = followUp.readAll()
    #expect(RawSocket.status(of: response) == 200 && response.contains("[DONE]"))
    print("Row 3281 CPU GGUF decoder released in \(elapsed) after client disconnect.")
    await host.shutdown()
  }
}
