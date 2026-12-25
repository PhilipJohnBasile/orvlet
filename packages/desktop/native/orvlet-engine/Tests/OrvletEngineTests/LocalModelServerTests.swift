// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import Testing
@testable import OrvletEngine

/// A responder with no model, so the transport can be tested without Metal.
private struct EmptyResponder: LocalModelResponding {
  func modelIdentifiers() async -> [String] { ["fixture-model"] }
  func complete(model: String, messages: [LocalChatMessage], maxTokens: Int?, temperature: Double?) async throws -> LocalChatCompletion {
    LocalChatCompletion(text: "ok", promptTokens: 3, outputTokens: 1, cachedPromptTokens: 2)
  }
  func stream(model: String, messages: [LocalChatMessage], maxTokens: Int?, temperature: Double?) async throws -> LocalModelStream {
    throw CoreFailure(code: "unavailable_capability", message: "no streaming")
  }
}

@Suite(.serialized) struct LocalModelServerTests {
  static func token(_ byte: Character) -> String { String(repeating: String(byte), count: 64) }

  func request(_ port: UInt16, path: String = "/v1/models", token: String?, host: String? = nil, origin: String? = nil,
    body: String? = nil) async throws -> (Int, String) {
    var request = URLRequest(url: URL(string: "http://127.0.0.1:\(port)\(path)")!)
    if let token { request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization") }
    if let host { request.setValue(host, forHTTPHeaderField: "Host") }
    if let origin { request.setValue(origin, forHTTPHeaderField: "Origin") }
    if let body { request.httpMethod = "POST"; request.httpBody = Data(body.utf8) }
    let (data, response) = try await sessionData(for: request)
    return ((response as? HTTPURLResponse)?.statusCode ?? 0, String(decoding: data, as: UTF8.self))
  }

  @Test func listensOnAKernelChosenLoopbackPortAndRequiresItsToken() async throws {
    let server = LocalModelServer(responder: EmptyResponder(), port: 0, accessToken: Self.token("a"))
    try server.start()
    defer { try? server.stop() }
    let port = try #require(server.endpoint?.port).description
    let bound = try #require(UInt16(port))
    #expect(bound != 0)
    #expect(try await request(bound, token: nil).0 == 401)
    #expect(try await request(bound, token: Self.token("b")).0 == 401)
    let (status, body) = try await request(bound, token: Self.token("a"))
    #expect(status == 200)
    #expect(body.contains("fixture-model"))
    #expect(body.contains("orvlet-engine"))
    #expect(try await request(bound, token: Self.token("a"), origin: "https://example.com").0 == 403)
  }

  /// Row 2375: a browser origin on the trusted list may call with the key; any other origin is still refused.
  @Test func trustedBrowserOriginsMayCallWithTheKeyAndGetCORSHeaders() async throws {
    let server = LocalModelServer(responder: EmptyResponder(), port: 0, accessToken: Self.token("f"))
    server.trustedOrigins = ["https://app.test"]
    try server.start()
    defer { try? server.stop() }
    let port = UInt16(try #require(server.endpoint?.port))
    func call(_ method: String, origin: String?, token: String?) async throws -> (Int, HTTPURLResponse?) {
      var request = URLRequest(url: URL(string: "http://127.0.0.1:\(port)/v1/models")!)
      request.httpMethod = method
      if let origin { request.setValue(origin, forHTTPHeaderField: "Origin") }
      if let token { request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization") }
      let (_, response) = try await sessionData(for: request)
      let http = response as? HTTPURLResponse
      return (http?.statusCode ?? 0, http)
    }
    let trusted = try await call("GET", origin: "https://app.test", token: Self.token("f"))
    #expect(trusted.0 == 200)
    #expect(trusted.1?.value(forHTTPHeaderField: "Access-Control-Allow-Origin") == "https://app.test")
    #expect(try await call("GET", origin: "https://app.test", token: nil).0 == 401, "a trusted origin still needs the key")
    let other = try await call("GET", origin: "https://evil.test", token: Self.token("f"))
    #expect(other.0 == 403 && other.1?.value(forHTTPHeaderField: "Access-Control-Allow-Origin") == nil)
    let preflight = try await call("OPTIONS", origin: "https://app.test", token: nil)
    #expect(preflight.0 == 200)
    #expect(preflight.1?.value(forHTTPHeaderField: "Access-Control-Allow-Headers")?.contains("authorization") == true)
    #expect(try await call("OPTIONS", origin: "https://evil.test", token: nil).0 == 403)
    let native = try await call("GET", origin: nil, token: Self.token("f"))
    #expect(native.0 == 200 && native.1?.value(forHTTPHeaderField: "Access-Control-Allow-Origin") == nil)
  }

  @Test func twoServersHaveSeparatePortsAndTokens() async throws {
    let first = LocalModelServer(responder: EmptyResponder(), port: 0, accessToken: Self.token("c"))
    let second = LocalModelServer(responder: EmptyResponder(), port: 0, accessToken: Self.token("d"))
    try first.start(); try second.start()
    defer { try? first.stop(); try? second.stop() }
    let a = try #require(first.endpoint?.port), b = try #require(second.endpoint?.port)
    #expect(a != b)
    #expect(try await request(UInt16(a), token: Self.token("d")).0 == 401)
    #expect(try await request(UInt16(b), token: Self.token("c")).0 == 401)
    #expect(try await request(UInt16(b), token: Self.token("d")).0 == 200)
  }

  @Test func usageReportsCachedPromptTokens() async throws {
    let server = LocalModelServer(responder: EmptyResponder(), port: 0, accessToken: Self.token("e"))
    try server.start()
    defer { try? server.stop() }
    let port = UInt16(try #require(server.endpoint?.port))
    let (status, body) = try await request(port, path: "/v1/chat/completions", token: Self.token("e"),
      body: #"{"model":"fixture-model","messages":[{"role":"user","content":"hi"}],"top_p":0.9,"top_k":20,"seed":1}"#)
    #expect(status == 200)
    #expect(body.contains(#""cached_tokens":2"#))
  }

  @Test func refusesAnInvalidToken() {
    let server = LocalModelServer(responder: EmptyResponder(), port: 0, accessToken: "not-a-token")
    #expect(throws: LocalModelServer.Failure.self) { try server.start() }
  }
}
