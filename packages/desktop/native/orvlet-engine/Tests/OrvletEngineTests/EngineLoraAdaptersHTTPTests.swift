// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import Testing
@testable import OrvletEngine

/// Exercises the actual authenticated loopback routes without loading a model or touching the
/// adapter library. The separate runtime fixture verifies real profile switching.
private actor LoraAdaptersHTTPFixture: LocalModelResponding, EngineLoraAdapterManaging {
  private var scales: [Int: Double] = [:]
  private(set) var lastSelection: [EngineLoraAdapterScale]?
  private(set) var appliesAPIAdapterDefaults = false
  private let adapterIDs = [7: "adapter-a", 21: "adapter-b"]

  func modelIdentifiers() async -> [String] { ["fixture-model"] }

  func complete(model: String, messages: [LocalChatMessage], maxTokens: Int?, temperature: Double?) async throws -> LocalChatCompletion {
    LocalChatCompletion(text: "ok", promptTokens: 2, outputTokens: 1)
  }

  func stream(model: String, messages: [LocalChatMessage], maxTokens: Int?, temperature: Double?) async throws -> LocalModelStream {
    throw CoreFailure(code: "unavailable_capability", message: "streaming is not used by this route fixture")
  }

  func complete(model: String, request: LocalInferenceRequest) async throws -> LocalChatCompletion {
    lastSelection = request.lora
    appliesAPIAdapterDefaults = request.appliesAPIAdapterDefaults
    return LocalChatCompletion(text: "ok", promptTokens: 2, outputTokens: 1)
  }

  func stream(model: String, request: LocalInferenceRequest) async throws -> LocalModelStream {
    lastSelection = request.lora
    appliesAPIAdapterDefaults = request.appliesAPIAdapterDefaults
    throw CoreFailure(code: "unavailable_capability", message: "streaming is not used by this route fixture")
  }

  func loraAdapterListings() async throws -> [EngineLoraAdapterListing] {
    adapterIDs.keys.sorted().map { id in .init(id: id, path: adapterIDs[id]!, scale: scales[id] ?? 0) }
  }

  func replaceLoraAdapterDefaults(_ next: [EngineLoraAdapterScale]) async throws -> [EngineLoraAdapterListing] {
    guard Set(next.map(\.id)).count == next.count,
      next.allSatisfy({ adapterIDs[$0.id] != nil && $0.scale.isFinite && (-4...4).contains($0.scale) }),
      next.filter({ $0.scale != 0 }).count <= 4 else {
      throw CoreFailure(code: "invalid_input", message: "The adapter scale list is invalid.")
    }
    scales = Dictionary(uniqueKeysWithValues: next.filter { $0.scale != 0 }.map { ($0.id, $0.scale) })
    return try await loraAdapterListings()
  }
}

@Suite(.serialized) struct EngineLoraAdaptersHTTPTests {
  private static let token = String(repeating: "7", count: 64)

  private func request(_ port: UInt16, path: String, method: String = "GET", body: Data? = nil,
    authenticated: Bool = true) async throws -> (Int, String) {
    var request = URLRequest(url: URL(string: "http://127.0.0.1:\(port)\(path)")!)
    request.httpMethod = method
    if authenticated { request.setValue("Bearer \(Self.token)", forHTTPHeaderField: "Authorization") }
    request.setValue("application/json", forHTTPHeaderField: "Content-Type")
    request.httpBody = body
    let (data, response) = try await URLSession.shared.data(for: request)
    return ((response as? HTTPURLResponse)?.statusCode ?? 0, String(decoding: data, as: UTF8.self))
  }

  @Test func adapterRouteRequiresTheLocalKeyAndReplacesDefaultsAtomically() async throws {
    let fixture = LoraAdaptersHTTPFixture()
    let server = LocalModelServer(responder: fixture, port: 0, accessToken: Self.token)
    try server.start()
    defer { try? server.stop() }
    let port = UInt16(try #require(server.endpoint?.port))

    #expect(try await request(port, path: "/lora-adapters", authenticated: false).0 == 401)
    let (listedStatus, initial) = try await request(port, path: "/lora-adapters")
    #expect(listedStatus == 200)
    #expect(initial.contains(#""path":"adapter-a""#))
    #expect(!initial.contains("/Users/") && !initial.contains("/private/"))

    let (setStatus, setBody) = try await request(port, path: "/lora-adapters", method: "POST",
      body: Data(#"[{"id":7,"scale":0.75}]"#.utf8))
    #expect(setStatus == 200)
    #expect(setBody.contains(#""scale":0.75"#))
    let (_, afterSet) = try await request(port, path: "/lora-adapters")
    let listing = try #require(try JSONSerialization.jsonObject(with: Data(afterSet.utf8)) as? [[String: Any]])
    #expect(listing.first(where: { $0["id"] as? Int == 7 })?["scale"] as? Double == 0.75)
    #expect(listing.first(where: { $0["id"] as? Int == 21 })?["scale"] as? Double == 0)

    let (badStatus, _) = try await request(port, path: "/lora-adapters", method: "POST",
      body: Data(#"[{"id":7,"scale":1},{"id":7,"scale":0}]"#.utf8))
    #expect(badStatus == 400)
    let (_, afterBadSet) = try await request(port, path: "/lora-adapters")
    #expect(afterBadSet == afterSet)
    #expect(try await request(port, path: "/lora-adapters", method: "DELETE").0 == 405)
  }

  @Test func chatRouteCarriesRequestLocalSelectionAndBoundsAdapterUpdates() async throws {
    let fixture = LoraAdaptersHTTPFixture()
    let server = LocalModelServer(responder: fixture, port: 0, accessToken: Self.token)
    try server.start()
    defer { try? server.stop() }
    let port = UInt16(try #require(server.endpoint?.port))

    let body = Data(#"{"model":"fixture-model","messages":[{"role":"user","content":"hello"}],"lora":[{"id":21,"scale":-0.5}]}"#.utf8)
    #expect(try await request(port, path: "/v1/chat/completions", method: "POST", body: body).0 == 200)
    #expect(await fixture.lastSelection == [EngineLoraAdapterScale(id: 21, scale: -0.5)])
    let completion = Data(#"{"model":"fixture-model","prompt":"hello","lora":[{"id":7,"scale":0.5}]}"#.utf8)
    #expect(try await request(port, path: "/v1/completions", method: "POST", body: completion).0 == 200)
    #expect(await fixture.lastSelection == [EngineLoraAdapterScale(id: 7, scale: 0.5)])
    #expect(await fixture.appliesAPIAdapterDefaults)
    let noOverride = Data(#"{"model":"fixture-model","messages":[{"role":"user","content":"hello"}]}"#.utf8)
    #expect(try await request(port, path: "/v1/chat/completions", method: "POST", body: noOverride).0 == 200)
    #expect(await fixture.lastSelection == nil)
    #expect(await fixture.appliesAPIAdapterDefaults, "local HTTP inference inherits /lora-adapters defaults")
    let malformed = Data(#"{"model":"fixture-model","messages":[{"role":"user","content":"hello"}],"lora":null}"#.utf8)
    #expect(try await request(port, path: "/v1/chat/completions", method: "POST", body: malformed).0 == 400)
    let anthropic = Data(#"{"model":"fixture-model","messages":[{"role":"user","content":"hello"}],"lora":[]}"#.utf8)
    #expect(try await request(port, path: "/v1/messages", method: "POST", body: anthropic).0 == 400)

    let tooLarge = Data(repeating: 32, count: EngineLoraAdaptersAPI.maximumBodyBytes + 1)
    #expect(try await request(port, path: "/lora-adapters", method: "POST", body: tooLarge).0 == 413)
  }
}
