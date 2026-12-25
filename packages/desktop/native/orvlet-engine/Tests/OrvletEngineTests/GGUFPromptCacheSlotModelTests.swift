// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Darwin
import Foundation
import Testing
@testable import OrvletEngine

/// User-named llama.cpp slots on a real GGUF model. A missing configured fixture is reported as a
/// skip; an explicitly configured but invalid fixture is a failure.
@Suite(.serialized) struct GGUFPromptCacheSlotModelTests {
  init() { MetalLibraryAnchor.register }

  private static let token = String(repeating: "5", count: 64)
  private static let repository = "bartowski/Llama-3.2-1B-Instruct-GGUF"
  private static let system = (1...20).map {
    "Rule \($0): answer in plain English, keep the reply short, and do not invent facts about harbor \($0)."
  }.joined(separator: " ")

  private func withModel(_ profile: NativeLoadProfile,
    _ body: (EngineModelHost, UInt16, String, URL) async throws -> Void) async throws {
    let environment = ProcessInfo.processInfo.environment
    let home = environment["ORVLET_ENGINE_TEST_MODEL_HOME"]
    let folder = environment["ORVLET_ENGINE_TEST_GGUF_FOLDER"]
    guard home != nil || folder != nil else {
      print("skipped: set ORVLET_ENGINE_TEST_MODEL_HOME or ORVLET_ENGINE_TEST_GGUF_FOLDER for GGUF slot acceptance")
      return
    }
    let state = FileManager.default.temporaryDirectory.appendingPathComponent("orvlet-gguf-slot-model-\(UUID().uuidString)")
    defer { try? FileManager.default.removeItem(at: state) }
    var options = EngineOptions()
    options.home = folder == nil ? home : "/nonexistent"
    options.stateDirectory = state.path
    options.promptReuse = true
    if let folder { options.libraryFolders = [.init(id: "gguf-slot-fixture", path: folder)] }
    let host = EngineModelHost(governor: EngineGovernor(observeSystem: false), options: options)
    let server = LocalModelServer(responder: host, port: 0, accessToken: Self.token)
    try server.start()
    defer { try? server.stop() }
    let models = await host.models().filter { $0.kind == "chat" }
    let selected = models.first { folder != nil ? $0.libraryFolderId == "gguf-slot-fixture"
      : ($0.id == Self.repository || $0.id.hasPrefix(Self.repository + "/")) }
    guard let model = selected?.id else {
      if folder != nil { Issue.record("The explicit GGUF library fixture was not admitted"); await host.shutdown(); return }
      print("skipped: \(Self.repository) is not in the supplied model home")
      await host.shutdown()
      return
    }
    _ = try await host.load(model, profile: profile)
    let port = UInt16(try #require(server.endpoint?.port))
    try await body(host, port, model, state)
    await host.shutdown()
  }

  private func post(_ port: UInt16, _ path: String, _ object: [String: Any]) async throws -> (status: Int, json: [String: Any]) {
    let data = try JSONSerialization.data(withJSONObject: object)
    let response = try await http(port, "POST", path: path, token: Self.token, body: data, contentType: "application/json")
    return (response.status, (try? JSONSerialization.jsonObject(with: response.body) as? [String: Any]) ?? [:])
  }

  private func get(_ port: UInt16, _ path: String) async throws -> [String: Any] {
    let response = try await http(port, "GET", path: path, token: Self.token)
    return (try? JSONSerialization.jsonObject(with: response.body) as? [String: Any]) ?? [:]
  }

  private func chat(_ port: UInt16, model: String, key: String, maxTokens: Int) async throws
    -> (status: Int, text: String, cached: Int) {
    let response = try await post(port, "/v1/chat/completions", [
      "model": model, "temperature": 0, "max_tokens": maxTokens, "prompt_cache_key": key,
      "messages": [
        ["role": "system", "content": Self.system],
        ["role": "user", "content": "Name one primary color. Reply with only the color."],
      ],
    ])
    let choices = response.json["choices"] as? [[String: Any]]
    let message = choices?.first?["message"] as? [String: Any]
    let usage = response.json["usage"] as? [String: Any]
    let cached = (usage?["prompt_tokens_details"] as? [String: Any])?["cached_tokens"] as? Int ?? -1
    return (response.status, message?["content"] as? String ?? "", cached)
  }

  @Test func restoreRoundTripMatchesMemoryAndRejectsPartialStateWithoutReplacingIt() async throws {
    try await withModel(NativeLoadProfile(context: .tokens(4096))) { host, port, model, stateDirectory in
      let key = "gguf-slot-round-trip"
      let first = try await chat(port, model: model, key: key, maxTokens: 1)
      #expect(first.status == 200 && !first.text.isEmpty)
      let saved = try await post(port, "/orvlet/cache/slots/round-trip/save", ["prompt_cache_key": key])
      #expect(saved.status == 200, "\(saved.json)")
      let savedTokens = try #require(saved.json["tokens"] as? Int)
      #expect(savedTokens > 100)

      let slots = PromptCacheSlots(stateDirectory: stateDirectory)
      let file = try slots.file("round-trip")
      var fileStatus = stat()
      #expect(lstat(file.path, &fileStatus) == 0 && fileStatus.st_mode & 0o777 == 0o600)
      #expect(lstat(slots.folder.path, &fileStatus) == 0 && fileStatus.st_mode & 0o777 == 0o700)
      let header = try slots.inspectGGUF("round-trip")
      #expect(header.tokens.count == savedTokens)
      #expect(header.metadata["orvlet.model"]?.isEmpty == false)

      let listed = try await get(port, "/orvlet/cache/slots")
      #expect((listed["data"] as? [[String: Any]])?.contains { $0["name"] as? String == "round-trip" } == true)
      let statsWithSlot = try await get(port, "/v1/cache/stats")
      #expect((statsWithSlot["slots"] as? [String: Any])?["count"] as? Int == 1)

      let memory = try await chat(port, model: model, key: key, maxTokens: 32)
      #expect(memory.status == 200 && memory.cached > 100)

      // Metadata that names a different loaded model or context must be refused before C++ sees it.
      let stateBytes = try slots.readGGUFState(header)
      var wrongModel = header.metadata
      wrongModel["orvlet.model"] = "sha256:another-model"
      _ = try slots.saveGGUF(name: "wrong-model", state: stateBytes, tokens: header.tokens, metadata: wrongModel)
      #expect(try await post(port, "/orvlet/cache/slots/wrong-model/restore", ["prompt_cache_key": key]).status == 409)
      var wrongContext = header.metadata
      wrongContext["orvlet.contextTokens"] = "2048"
      _ = try slots.saveGGUF(name: "wrong-context", state: stateBytes, tokens: header.tokens, metadata: wrongContext)
      #expect(try await post(port, "/orvlet/cache/slots/wrong-context/restore", ["prompt_cache_key": key]).status == 409)
      #expect(try await post(port, "/orvlet/cache/slots/round-trip/restore", ["prompt_cache_key": "other-partition"]).status == 409)

      // A checksummed but truncated llama.cpp state reaches candidate-context admission. The
      // failed partial read must clear and destroy that candidate, leaving the kept context usable.
      _ = try slots.saveGGUF(name: "partial", state: Data(repeating: 0, count: 8), tokens: header.tokens, metadata: header.metadata)
      #expect(try await post(port, "/orvlet/cache/slots/partial/restore", ["prompt_cache_key": key]).status == 400)
      let afterFailure = try await chat(port, model: model, key: key, maxTokens: 32)
      #expect(afterFailure.status == 200 && afterFailure.cached > 100)
      #expect(afterFailure.text == memory.text, "a failed restore cannot replace or poison the accepted context")

      // Remove the hot context, then prove the saved bytes continue identically from disk and from cold.
      #expect((try await post(port, "/orvlet/cache/clear", [:])).status == 200)
      #expect((try await get(port, "/v1/cache/stats"))["entries"] as? Int == 0)
      let restored = try await post(port, "/orvlet/cache/slots/round-trip/restore", ["prompt_cache_key": key])
      #expect(restored.status == 200 && restored.json["tokens"] as? Int == savedTokens, "\(restored.json)")
      let fromDisk = try await chat(port, model: model, key: key, maxTokens: 32)
      #expect(fromDisk.status == 200 && fromDisk.cached > 100)
      #expect(fromDisk.text == memory.text, "restored continuation: \(fromDisk.text) vs in-memory: \(memory.text)")
      let cold = try await chat(port, model: model, key: "gguf-slot-cold", maxTokens: 32)
      #expect(cold.status == 200 && cold.cached == 0)
      #expect(cold.text == fromDisk.text, "uncached continuation: \(cold.text) vs restored: \(fromDisk.text)")

      #expect(try await post(port, "/orvlet/cache/slots/round-trip/erase", [:]).status == 200)
      #expect(!FileManager.default.fileExists(atPath: file.path))
      _ = host
    }
  }

  @Test func batchedGGUFModelsRefuseSingleContextSlots() async throws {
    try await withModel(NativeLoadProfile(context: .tokens(2048), parallel: 2)) { _, port, _, stateDirectory in
      let saved = try await post(port, "/orvlet/cache/slots/batched/save", ["prompt_cache_key": "batched-slot"])
      #expect(saved.status == 409, "\(saved.json)")
      // A missing slot is 404 at once; an existing one is refused by the batched model (409).
      let missing = try await post(port, "/orvlet/cache/slots/batched/restore", ["prompt_cache_key": "batched-slot"])
      #expect(missing.status == 404, "\(missing.json)")
      let metadata = [
        "orvlet.model": "sha256:fixture-model", "orvlet.modelId": "fixture/gguf",
        "orvlet.runtimeRevision": NativeGGUFModel.revision, "orvlet.cacheMode": "gguf-metal-fresh-kv",
        "orvlet.kvType": "fp16", "orvlet.partition": PromptCachePartition(key: "batched-slot", salt: nil).id,
        "orvlet.contextTokens": "2048", "orvlet.batchTokens": "512", "orvlet.flashAttention": "auto",
        "orvlet.contextShift": "false", "orvlet.createdAt": "1780344000",
      ]
      _ = try PromptCacheSlots(stateDirectory: stateDirectory).saveGGUF(name: "batched", state: Data(repeating: 1, count: 64),
        tokens: [1, 2, 3], metadata: metadata)
      let restored = try await post(port, "/orvlet/cache/slots/batched/restore", ["prompt_cache_key": "batched-slot"])
      #expect(restored.status == 409, "\(restored.json)")
    }
  }
}
