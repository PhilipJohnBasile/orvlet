// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import Testing
@testable import OrvletEngine

@Suite(.serialized) struct HealthAndOllamaEmbeddingTests {
  static let token = String(repeating: "8", count: 64)
  static var fixture: String? { ProcessInfo.processInfo.environment["ORVLET_ENGINE_TEST_OLLAMA_EMBED_ROOT"] }
  static var chatFixture: String? { ProcessInfo.processInfo.environment["ORVLET_ENGINE_TEST_LIBRARY_FOLDER"] }

  private func serve(options source: EngineOptions = EngineOptions(),
    _ body: (EngineModelHost, UInt16) async throws -> Void) async throws {
    MetalLibraryAnchor.register
    let temporary = FileManager.default.temporaryDirectory.appendingPathComponent("orvlet-health-embed-\(UUID().uuidString)")
    try FileManager.default.createDirectory(at: temporary, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: temporary) }
    var options = source; options.home = temporary.path; options.stateDirectory = temporary.appendingPathComponent("state").path
    let host = EngineModelHost(governor: EngineGovernor(observeSystem: false), options: options)
    let server = LocalModelServer(responder: host, port: 0, accessToken: Self.token, embeddingResponder: host)
    try server.start()
    do { try await body(host, UInt16(try #require(server.endpoint?.port))) }
    catch { try? server.stop(); await host.shutdown(); throw error }
    try server.stop(); await host.shutdown()
  }

  private func call(_ port: UInt16, _ path: String, method: String = "GET", object: [String: Any]? = nil,
    token: String? = Self.token, headers: [String: String] = [:]) async throws -> (status: Int, json: [String: Any]) {
    var request = URLRequest(url: URL(string: "http://127.0.0.1:\(port)\(path)")!)
    request.httpMethod = method; request.timeoutInterval = 45
    if let token { request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization") }
    for (key, value) in headers { request.setValue(value, forHTTPHeaderField: key) }
    if let object {
      request.httpBody = try JSONSerialization.data(withJSONObject: object)
      request.setValue("application/json", forHTTPHeaderField: "Content-Type")
    }
    let (data, response) = try await sessionData(for: request)
    return ((response as? HTTPURLResponse)?.statusCode ?? 0,
      (try? JSONSerialization.jsonObject(with: data) as? [String: Any]) ?? [:])
  }

  @Test func emptyEngineHealthIsLivenessAndRequiresNormalAdmission() async throws {
    try await serve { host, port in
      for path in ["/health", "/health/"] {
        let reply = try await call(port, path)
        #expect(reply.status == 200)
        #expect(reply.json["status"] as? String == "ok")
        #expect(reply.json["service"] as? String == "orvlet-engine")
        #expect(reply.json["version"] as? String == OrvletEngineMain.version)
        // Liveness plus the admission fields specs/orvlet-engine-server-hardening.md documents:
        // busy, queued, in_flight and stopping (the count was 3 before that contract landed).
        #expect(reply.json.count == 7)
      }
      #expect(try await call(port, "/health", token: nil).status == 401)
      #expect(try await call(port, "/health", token: String(repeating: "9", count: 64)).status == 401)
      #expect(try await call(port, "/health", headers: ["Host": "evil.example"]).status == 403)
      #expect(try await call(port, "/health", headers: ["Origin": "null"]).status == 403)
      #expect(try await call(port, "/health", method: "POST", object: [:]).status == 405)
      #expect(await host.modelIdentifiers().isEmpty)
      #expect(await host.configuredEmbeddingModel() == nil)
      let status = await host.status()
      #expect(status.model == nil && status.embeddingModel == nil)
    }
  }

  @Test func validatesOllamaEmbeddingFieldsWithoutChangingTheOwner() async throws {
    let base: [String: Any] = ["model": "selected", "input": "hello"]
    func parse(_ value: [String: Any]) throws -> OllamaEmbeddingRequest {
      try OllamaEmbeddingRequest(body: JSONSerialization.data(withJSONObject: value))
    }
    #expect(try parse(base).policy == .truncate)
    #expect(try parse(base.merging(["truncate": false]) { _, right in right }).policy == .reject)
    #expect(try parse(base.merging(["options": [:], "dimensions": 384]) { _, right in right }).embedding.dimensions == 384)
    #expect(try parse(base.merging(["options": ["num_ctx": 32], "keep_alive": "5m"]) { _, right in right }).contextTokens == 32)
    let preloadInputs: [[String: Any]] = [["model": "selected"], ["model": "selected", "input": NSNull()], ["model": "selected", "input": ""], ["model": "selected", "input": [String]()]]
    for empty in preloadInputs {
      #expect(try parse(empty).embedding.inputs.isEmpty)
    }
    #expect(try parse(["model": "selected", "input": ["", " "]]).embedding.inputs == ["", " "])
    let invalid: [[String: Any]] = [["truncate": 0], ["truncate": NSNull()], ["truncate": "true"],
      ["dimensions": true], ["dimensions": 1.5], ["options": ["num_ctx": 0]], ["keep_alive": true],
      ["options": ["num_ctx": true]], ["options": ["num_gpu": 1]], ["options": ["temperature": 0]],
      ["stream": true], ["input": [1, 2]], ["input": ["hello", 1]],
      ["input": Array(repeating: "x", count: 65)], ["input": String(repeating: "✓", count: 22_000)]]
    for patch in invalid {
      #expect(throws: (any Error).self) { try parse(base.merging(patch) { _, right in right }) }
    }
    try await serve { host, port in
      let none = try await call(port, "/api/embed", method: "POST", object: base)
      #expect(none.status == 400 && (none.json["error"] as? String)?.contains("Settings") == true)
      #expect(try await call(port, "/api/embed", method: "POST", object: base, token: nil).status == 401)
      #expect(try await call(port, "/api/embed", method: "POST", object: base, headers: ["Origin": "https://example.com"]).status == 403)
      #expect(try await call(port, "/api/embed").status == 405)
      #expect(await host.configuredEmbeddingModel() == nil)
    }
    var options = EngineOptions(); options.embeddingModel = "selected"
    try await serve(options: options) { host, port in
      #expect(try await call(port, "/api/embed", method: "POST", object: base).status == 404)
      let wrong = try await call(port, "/api/embed", method: "POST", object: ["model": "other", "input": "hello"])
      #expect(wrong.status == 404 && (wrong.json["error"] as? String)?.contains("selected") == true)
      #expect(await host.status().embeddingModel == nil)
    }
  }

  @Test func windowPoliciesHaveExplicitBoundariesAndVectorIdentity() throws {
    #expect(try NativeEmbeddingInputPolicy.completeWindows.tokenCount(600, capacity: 510) == 600)
    #expect(try NativeEmbeddingInputPolicy.truncate.tokenCount(600, capacity: 510) == 510)
    #expect(try NativeEmbeddingInputPolicy.reject.tokenCount(510, capacity: 510) == 510)
    #expect(throws: (any Error).self) { try NativeEmbeddingInputPolicy.reject.tokenCount(511, capacity: 510) }
    let identity = KnowledgeEmbeddingIdentity(provider: "native", model: "fixture", language: "en", revision: 1,
      dimension: 384, systemVersion: "1", strategy: "mean", normalization: "l2", pipeline: "complete-windows")
    #expect(NativeEmbeddingInputPolicy.completeWindows.identity(identity) == identity)
    #expect(NativeEmbeddingInputPolicy.truncate.identity(identity) != identity)
    #expect(NativeEmbeddingInputPolicy.reject.identity(identity) != NativeEmbeddingInputPolicy.truncate.identity(identity))
  }

  @Test(.enabled(if: HealthAndOllamaEmbeddingTests.fixture != nil && HealthAndOllamaEmbeddingTests.chatFixture != nil,
    "Requires explicit read-only bge encoder and MLX chat fixture roots."))
  func realEncoderServesLiteralProtocolAndPreservesChatAndOpenAIBehavior() async throws {
    let id = "library/embed/bge-small-en-v1.5-f16.gguf"
    var options = EngineOptions(); options.embeddingModel = id; options.idleUnloadSeconds = 0
    options.libraryFolders = [.init(id: "embed", path: try #require(Self.fixture)), .init(id: "chat", path: try #require(Self.chatFixture))]
    try await serve(options: options) { host, port in
      #expect(try await call(port, "/health").status == 200)
      let emptyStatus = await host.status()
      #expect(emptyStatus.model == nil && emptyStatus.embeddingModel == nil)
      _ = try await host.load("library/chat/_root")
      let chat = try #require(await host.status().model?.id)
      let texts = ["The cat sat on the mat.", "A kitten rested on a rug.", "Quarterly revenue grew by nine percent."]
      let batch = try await call(port, "/api/embed/", method: "POST", object: ["model": id, "input": texts])
      #expect(batch.status == 200, "\(batch.json)")
      #expect(batch.json["model"] as? String == id)
      let vectors = try #require(batch.json["embeddings"] as? [[Double]])
      #expect(vectors.count == 3 && vectors.allSatisfy { $0.count == 384 && $0.allSatisfy(\.isFinite) })
      func dot(_ a: [Double], _ b: [Double]) -> Double { zip(a, b).reduce(0) { $0 + $1.0 * $1.1 } }
      for vector in vectors { #expect(abs(dot(vector, vector) - 1) < 1e-5) }
      #expect(dot(vectors[0], vectors[1]) > dot(vectors[0], vectors[2]) + 0.1)
      let load = try #require(batch.json["load_duration"] as? Int64)
      #expect(load > 0 && load <= (batch.json["total_duration"] as? Int64 ?? 0))
      #expect((batch.json["prompt_eval_count"] as? Int ?? 0) > 0)
      let single = try await call(port, "/api/embed", method: "POST", object: ["model": id, "input": texts[0], "truncate": false, "dimensions": 384])
      #expect(single.status == 200)
      #expect(single.json["load_duration"] as? Int == 0)
      let first = try #require((single.json["embeddings"] as? [[Double]])?.first)
      #expect(zip(first, vectors[0]).allSatisfy { abs($0.0 - $0.1) < 1e-5 })
      let long = String(repeating: "Rivers run to the sea. ", count: 300)
      let truncated = try await call(port, "/api/embed", method: "POST", object: ["model": id, "input": long])
      #expect(truncated.status == 200)
      #expect(truncated.json["prompt_eval_count"] as? Int == 512)
      let narrow = try await call(port, "/api/embed", method: "POST", object: ["model": id, "input": long, "options": ["num_ctx": 32]])
      #expect(narrow.status == 200 && narrow.json["prompt_eval_count"] as? Int == 32)
      #expect(try await call(port, "/api/embed", method: "POST", object: ["model": id, "input": long, "options": ["num_ctx": 32], "truncate": false]).status == 400)
      let refused = try await call(port, "/api/embed", method: "POST", object: ["model": id, "input": long, "truncate": false])
      #expect(refused.status == 400 && (refused.json["error"] as? String)?.contains("token window") == true)
      let openAI = try await call(port, "/v1/embeddings", method: "POST", object: ["model": id, "input": long])
      #expect(openAI.status == 200)
      #expect(((openAI.json["usage"] as? [String: Any])?["prompt_tokens"] as? Int ?? 0) > 512)
      let reduced = try await call(port, "/api/embed", method: "POST", object: ["model": id, "input": texts[0], "dimensions": 128])
      #expect(reduced.status == 200)
      let short = try #require((reduced.json["embeddings"] as? [[Double]])?.first)
      #expect(short.count == 128 && abs(dot(short, short) - 1) < 1e-5)
      let expected = try #require(OllamaEmbeddingAPI.reduce([first], dimensions: 128).first)
      #expect(zip(short, expected).allSatisfy { abs($0.0 - $0.1) < 1e-5 })
      #expect(try await call(port, "/v1/embeddings", method: "POST", object: ["model": id, "input": texts[0], "dimensions": 128]).status == 400)
      #expect(try await call(port, "/api/embed", method: "POST", object: ["model": chat, "input": "hello"]).status == 404)
      #expect(await host.status().model?.id == chat)
      #expect(await host.status().embeddingModel == id)
      let boundaryOnly = try await call(port, "/api/embed", method: "POST", object: ["model": id, "input": ["", "  ", "hello"]])
      #expect(boundaryOnly.status == 200)
      let boundaryVectors = try #require(boundaryOnly.json["embeddings"] as? [[Double]])
      #expect(boundaryVectors.count == 3 && boundaryVectors.allSatisfy { $0.count == 384 && abs(dot($0, $0) - 1) < 1e-5 })
      let preloadInputs: [[String: Any]] = [["model": id], ["model": id, "input": NSNull()], ["model": id, "input": ""], ["model": id, "input": [String]()]]
      for empty in preloadInputs {
        let reply = try await call(port, "/api/embed", method: "POST", object: empty)
        #expect(reply.status == 200 && (reply.json["embeddings"] as? [[Double]])?.isEmpty == true)
        #expect(reply.json["prompt_eval_count"] as? Int == 0)
      }
      #expect(try await call(port, "/v1/embeddings", method: "POST", object: ["model": id, "input": ""]).status == 400)
      let released = try await call(port, "/api/embed", method: "POST", object: ["model": id, "input": "hello", "keep_alive": 0])
      #expect(released.status == 200)
      #expect(await host.status().embeddingModel == nil)
      #expect(await host.status().model?.id == chat)
      let expiring = try await call(port, "/api/embed", method: "POST", object: ["model": id, "input": "hello", "keep_alive": "50ms"])
      #expect(expiring.status == 200 && (expiring.json["load_duration"] as? Int64 ?? 0) > 0)
      for _ in 0..<200 {
        if await host.status().embeddingModel == nil { break }
        try await Task.sleep(for: .milliseconds(5))
      }
      #expect(await host.status().embeddingModel == nil)
      #expect(await host.status().model?.id == chat)
      #expect(try await call(port, "/api/embed", method: "POST", object: ["model": id, "input": "hello", "keep_alive": -1]).status == 200)
      try await Task.sleep(for: .milliseconds(100))
      #expect(await host.status().embeddingModel == id)
      var cleared = options; cleared.embeddingModel = nil
      try await host.configure(cleared)
      #expect(try await call(port, "/api/embed", method: "POST", object: ["model": id, "input": "hello"]).status == 400)
      let clearedStatus = await host.status()
      #expect(clearedStatus.model?.id == chat && clearedStatus.embeddingModel == nil)
    }
  }
}
