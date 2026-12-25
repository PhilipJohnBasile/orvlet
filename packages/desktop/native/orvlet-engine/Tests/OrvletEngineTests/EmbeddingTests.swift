// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import Testing
@testable import OrvletEngine

/// The embedding model is a setting (specs/orvlet-engine.md, "Embeddings"): these tests use an
/// empty home (no models) unless `ORVLET_ENGINE_TEST_EMBEDDER_HOME` names a home whose Hugging Face
/// cache holds `sentence-transformers/all-MiniLM-L6-v2`.
/// Under `swift test` the runner loads the test bundle without registering it with `Bundle`, so MLX
/// cannot find its Metal library (copied into the test bundle's resources). Asking `Bundle` for the
/// bundle of a class in this module registers it; MLX then finds `mlx-swift_Cmlx.bundle` there.
final class MetalLibraryAnchor {
  static let register: Void = { _ = Bundle(for: MetalLibraryAnchor.self).resourceURL }()
}

@Suite(.serialized) struct EmbeddingTests {
  init() { MetalLibraryAnchor.register }

  static let token = String(repeating: "5", count: 64)
  static let miniLM = "sentence-transformers/all-MiniLM-L6-v2"
  static var embedderHome: String? { ProcessInfo.processInfo.environment["ORVLET_ENGINE_TEST_EMBEDDER_HOME"] }

  private func emptyHome() throws -> URL {
    let url = FileManager.default.temporaryDirectory.appendingPathComponent("orvlet-embedding-tests-\(UUID().uuidString)")
    try FileManager.default.createDirectory(at: url, withIntermediateDirectories: true)
    return url
  }

  private func withEmptyHome(embeddingModel: String?, _ body: (EngineModelHost, UInt16) async throws -> Void) async throws {
    let home = try emptyHome()
    defer { try? FileManager.default.removeItem(at: home) }
    try await withHost(home: home, embeddingModel: embeddingModel, body)
  }

  private func withHost(home: URL, embeddingModel: String?,
    _ body: (EngineModelHost, UInt16) async throws -> Void) async throws {
    var options = EngineOptions()
    options.home = home.path
    options.embeddingModel = embeddingModel
    let host = EngineModelHost(governor: EngineGovernor(observeSystem: false), options: options)
    let server = LocalModelServer(responder: host, port: 0, accessToken: Self.token, embeddingResponder: host)
    try server.start()
    defer { try? server.stop() }
    try await body(host, UInt16(try #require(server.endpoint?.port)))
    await host.shutdown()
  }

  private func embed(_ port: UInt16, model: String, input: [String]) async throws -> (status: Int, json: [String: Any]) {
    let body = try JSONSerialization.data(withJSONObject: ["model": model, "input": input])
    let reply = try await http(port, "POST", path: "/v1/embeddings", token: Self.token, body: body, contentType: "application/json")
    return (reply.status, (try? JSONSerialization.jsonObject(with: reply.body) as? [String: Any]) ?? [:])
  }

  private func message(_ json: [String: Any]) -> String {
    ((json["error"] as? [String: Any])?["message"] as? String) ?? ""
  }

  @Test func refusesEmbeddingsUntilAModelIsChosenInSettings() async throws {
    try await withEmptyHome(embeddingModel: nil) { host, port in
      let reply = try await embed(port, model: Self.miniLM, input: ["hello"])
      #expect(reply.status == 400)
      #expect(message(reply.json).contains("Settings → Model library"))
      #expect(await host.status().embeddingModel == nil)
    }
  }

  @Test func servesOnlyTheConfiguredModel() async throws {
    try await withEmptyHome(embeddingModel: "owner/chosen-encoder") { host, port in
      let other = try await embed(port, model: "owner/other-encoder", input: ["hello"])
      #expect(other.status == 404)
      #expect(message(other.json).contains("owner/chosen-encoder"))
      // The configured model is not on this Mac: refused, and nothing was loaded or swapped.
      let missing = try await embed(port, model: "owner/chosen-encoder", input: ["hello"])
      #expect(missing.status == 404)
      #expect(message(missing.json).contains("not a sentence encoder on this Mac"))
      #expect(await host.status().embeddingModel == nil)
      #expect(await host.embeddingModelIdentifiers().isEmpty)
    }
  }

  @Test func settingsNameTheEncoderThroughHelloAndConfigure() throws {
    let hello = try EngineControl.parseHello(Data(
      #"{"type":"hello","protocol":1,"token":"\#(Self.token)","options":{"idleUnloadSeconds":900,"promptReuse":true,"embeddingModel":"owner/enc"}}"#.utf8))
    #expect(hello.options?.embeddingModel == "owner/enc")
    let request = try EngineControl.parseRequest(Data(
      #"{"type":"request","id":"1","method":"configure","params":{"options":{"idleUnloadSeconds":900,"promptReuse":true}}}"#.utf8))
    #expect(request.params?.options?.embeddingModel == nil)
  }

  @Test(.enabled(if: EmbeddingTests.embedderHome != nil,
    "Skipped: set ORVLET_ENGINE_TEST_EMBEDDER_HOME to a home whose Hugging Face cache holds sentence-transformers/all-MiniLM-L6-v2."))
  func encodesWithMiniLMAndNeverSwapsFromARequest() async throws {
    let home = URL(fileURLWithPath: try #require(Self.embedderHome))
    try await withHost(home: home, embeddingModel: Self.miniLM) { host, port in
      #expect(await host.embeddingModelIdentifiers() == [Self.miniLM])
      let models = String(decoding: try await http(port, path: "/v1/models", token: Self.token).body, as: UTF8.self)
      #expect(models.contains(Self.miniLM.replacingOccurrences(of: "/", with: "\\/")) || models.contains(Self.miniLM))

      let reply = try await embed(port, model: Self.miniLM, input: [
        "The cat sat on the mat.", "A cat was sitting on a rug.", "Quarterly revenue grew by eight percent.",
      ])
      #expect(reply.status == 200, "\(reply.json)")
      let data = try #require(reply.json["data"] as? [[String: Any]])
      let vectors = try data.map { try #require($0["embedding"] as? [Double]) }
      #expect(vectors.count == 3)
      #expect(vectors.allSatisfy { $0.count == 384 })
      func dot(_ a: [Double], _ b: [Double]) -> Double { zip(a, b).reduce(0) { $0 + $1.0 * $1.1 } }
      for vector in vectors { #expect(abs(dot(vector, vector) - 1) < 1e-6) }
      #expect(dot(vectors[0], vectors[1]) > dot(vectors[0], vectors[2]) + 0.2)
      let usage = try #require(reply.json["usage"] as? [String: Any])
      #expect((usage["prompt_tokens"] as? Int ?? 0) > 0)
      #expect(await host.status().embeddingModel == Self.miniLM)

      // A request naming another model is refused and leaves the loaded encoder in place.
      let other = try await embed(port, model: "mlx-community/Qwen3-0.6B-4bit", input: ["hello"])
      #expect(other.status == 404)
      #expect(await host.status().embeddingModel == Self.miniLM)

      // Clearing the setting releases the encoder; requests are refused again.
      var cleared = EngineOptions()
      cleared.home = home.path
      try await host.configure(cleared)
      #expect(await host.status().embeddingModel == nil)
      #expect(try await embed(port, model: Self.miniLM, input: ["hello"]).status == 400)
    }
  }
}
