// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Darwin
import Foundation
import MLXLMCommon
import Testing
@testable import OrvletEngine

/// Prompt cache partitions, saved slots and thinking with real models
/// (specs/orvlet-engine-cache-and-reasoning.md). Explicit MLX/GGUF library-folder fixtures take
/// precedence. The older ORVLET_ENGINE_TEST_MODEL_HOME route remains available for cached
/// Qwen3-0.6B-4bit and Llama-3.2-1B-Instruct-GGUF. Missing explicit fixtures fail the gate.
@Suite(.serialized) struct CacheAndReasoningModelTests {
  init() { MetalLibraryAnchor.register }

  static let token = String(repeating: "5", count: 64)
  static var home: String? { ProcessInfo.processInfo.environment["ORVLET_ENGINE_TEST_MODEL_HOME"] }
  static let mlxModel = "mlx-community/Qwen3-0.6B-4bit"
  static let ggufModel = "bartowski/Llama-3.2-1B-Instruct-GGUF"

  /// A system prompt long enough that reuse is visible (a few hundred tokens), fixed text.
  static let system = (1...24).map { "Rule \($0): answer in plain English, stay brief, and never invent facts about item \($0)." }
    .joined(separator: " ")

  private func withModel(_ repository: String, _ body: (EngineModelHost, UInt16, String, URL) async throws -> Void) async throws {
    let environment = ProcessInfo.processInfo.environment
    let explicitFolder = repository == Self.mlxModel ? environment["ORVLET_ENGINE_TEST_LIBRARY_FOLDER"]
      : environment["ORVLET_ENGINE_TEST_GGUF_FOLDER"]
    guard explicitFolder != nil || Self.home != nil else {
      print("skipped: set explicit MLX/GGUF library folders or ORVLET_ENGINE_TEST_MODEL_HOME for real cache tests")
      return
    }
    let state = FileManager.default.temporaryDirectory.appendingPathComponent("orvlet-cache-model-\(UUID().uuidString)")
    defer { try? FileManager.default.removeItem(at: state) }
    var options = EngineOptions()
    options.home = explicitFolder == nil ? (Self.home ?? "/nonexistent") : "/nonexistent"
    if let explicitFolder { options.libraryFolders = [.init(id: "cache-fixture", path: explicitFolder)] }
    options.promptReuse = true
    options.stateDirectory = state.path
    let host = EngineModelHost(governor: EngineGovernor(observeSystem: false), options: options)
    let models = await host.models().filter { $0.kind == "chat" }
    let selected = models.first { explicitFolder != nil ? $0.libraryFolderId == "cache-fixture"
      : ($0.id == repository || $0.id.hasPrefix(repository + "/")) }
    guard let id = selected?.id else {
      if explicitFolder != nil { Issue.record("The explicit real-model library fixture was not admitted"); return }
      print("skipped: \(repository) is not in the supplied model home")
      return
    }
    let server = LocalModelServer(responder: host, port: 0, accessToken: Self.token)
    try server.start()
    defer { try? server.stop() }
    do {
      _ = try await host.load(id)
      try await body(host, UInt16(try #require(server.endpoint?.port)), id, state)
    } catch {
      await host.shutdown()
      throw error
    }
    await host.shutdown()
  }

  private func post(_ port: UInt16, _ path: String, _ object: [String: Any]) async throws -> (status: Int, json: [String: Any]) {
    let reply = try await http(port, "POST", path: path, token: Self.token,
      body: try JSONSerialization.data(withJSONObject: object), contentType: "application/json")
    return (reply.status, (try? JSONSerialization.jsonObject(with: reply.body) as? [String: Any]) ?? [:])
  }

  private func get(_ port: UInt16, _ path: String) async throws -> [String: Any] {
    let reply = try await http(port, "GET", path: path, token: Self.token)
    return (try? JSONSerialization.jsonObject(with: reply.body) as? [String: Any]) ?? [:]
  }

  /// One chat request at temperature 0: its answer and the prompt tokens served from the cache.
  private func chat(_ port: UInt16, model: String, user: String = "Name one primary color.", extra: [String: Any] = [:],
    maxTokens: Int = 24) async throws -> (text: String, cached: Int, reasoning: String?, status: Int, body: [String: Any]) {
    var body: [String: Any] = ["model": model, "temperature": 0, "max_tokens": maxTokens,
      "messages": [["role": "system", "content": Self.system], ["role": "user", "content": user]]]
    for (key, value) in extra { body[key] = value }
    let reply = try await post(port, "/v1/chat/completions", body)
    let message = ((reply.json["choices"] as? [[String: Any]])?.first?["message"] as? [String: Any]) ?? [:]
    let cached = ((reply.json["usage"] as? [String: Any])?["prompt_tokens_details"] as? [String: Any])?["cached_tokens"] as? Int ?? -1
    return (message["content"] as? String ?? "", cached, message["reasoning_content"] as? String, reply.status, reply.json)
  }

  @Test func differentSaltsNeverShareCachedPrefixesWithARealModel() async throws {
    try await withModel(Self.mlxModel) { _, port, id, _ in
      let a = try await chat(port, model: id, extra: ["cache_salt": "tenant-a"])
      #expect(a.status == 200 && a.cached == 0)
      let again = try await chat(port, model: id, extra: ["cache_salt": "tenant-a"])
      #expect(again.cached > 100, "the same salt reuses its prefix: \(again.cached)")
      let b = try await chat(port, model: id, extra: ["cache_salt": "tenant-b"])
      #expect(b.cached == 0, "another salt never sees tenant-a's cache")
      let key = try await chat(port, model: id, extra: ["prompt_cache_key": "tenant-a"])
      #expect(key.cached == 0, "a key equal to a salt is another partition")
      let none = try await chat(port, model: id)
      #expect(none.cached == 0)
      #expect(again.text == a.text, "reuse does not change a temperature-0 answer")
      let stats = try await get(port, "/v1/cache/stats")
      #expect(stats["entries"] as? Int == 4)
      #expect(stats["hits"] as? Int == 1 && stats["misses"] as? Int == 4)
      #expect(stats["model"] as? String == id && stats["format"] as? String == "mlx")
      let text = String(decoding: try JSONSerialization.data(withJSONObject: stats), as: UTF8.self)
      #expect(!text.contains("tenant") && !text.contains("Rule 1"), "stats never carry keys or prompt text")
      print("[cache] salts: first \(a.cached), same salt \(again.cached), other salt \(b.cached), stats \(stats["hitRate"] ?? "nil")")
    }
  }

  @Test func aSavedSlotRestoresToIdenticalContinuations() async throws {
    try await withModel(Self.mlxModel) { host, port, id, state in
      let key = ["prompt_cache_key": "round-trip"]
      _ = try await chat(port, model: id, extra: key, maxTokens: 1)
      let saved = try await post(port, "/orvlet/cache/slots/round-trip/save", key)
      #expect(saved.status == 200, "\(saved.json)")
      let tokens = saved.json["tokens"] as? Int ?? 0
      #expect(tokens > 100)
      let file = state.appendingPathComponent("cache-slots/round-trip.safetensors")
      var info = stat()
      #expect(stat(file.path, &info) == 0 && info.st_mode & 0o777 == 0o600)
      #expect(stat(file.deletingLastPathComponent().path, &info) == 0 && info.st_mode & 0o777 == 0o700)

      // The continuation from the in-memory cache.
      let memory = try await chat(port, model: id, extra: key, maxTokens: 32)
      #expect(memory.cached == tokens, "all prompt tokens and the raw row: \(memory.cached)")
      // Clear everything, restore from disk, and continue again.
      let cleared = try await post(port, "/orvlet/cache/clear", [:])
      #expect(cleared.status == 200)
      #expect((try await get(port, "/v1/cache/stats"))["entries"] as? Int == 0)
      let restored = try await post(port, "/orvlet/cache/slots/round-trip/restore", key)
      #expect(restored.status == 200 && restored.json["tokens"] as? Int == tokens, "\(restored.json)")
      let fromDisk = try await chat(port, model: id, extra: key, maxTokens: 32)
      #expect(fromDisk.cached == tokens, "the restored cache is reused: \(fromDisk.cached)")
      #expect(fromDisk.text == memory.text, "identical continuation: \(fromDisk.text) vs \(memory.text)")
      // And without any cache at all.
      let fresh = try await chat(port, model: id, extra: ["prompt_cache_key": "fresh"], maxTokens: 32)
      #expect(fresh.cached == 0)
      #expect(fresh.text == fromDisk.text, "uncached: \(fresh.text) vs restored: \(fromDisk.text)")
      print("[slots] \(tokens) tokens, \(saved.json["bytes"] ?? 0) bytes; continuation: \(fromDisk.text.debugDescription)")

      // A slot restores only into the partition it came from.
      let other = try await post(port, "/orvlet/cache/slots/round-trip/restore", ["prompt_cache_key": "someone-else"])
      #expect(other.status == 409)
      #expect(try await post(port, "/orvlet/cache/slots/missing/restore", key).status == 404)
      #expect(try await post(port, "/orvlet/cache/slots/nothing-kept/save", ["prompt_cache_key": "never-sent"]).status == 404)
      let list = try await get(port, "/orvlet/cache/slots")
      #expect((list["data"] as? [[String: Any]])?.map { $0["name"] as? String } == ["round-trip"])
      // A version 1 slot remains recoverable on disk and listed; restore must not pretend
      // its earlier prefill policy is the current raw-boundary contract.
      let legacy = state.appendingPathComponent("cache-slots/legacy.safetensors")
      let snapshot = try loadPromptCacheSnapshot(url: file)
      var legacyMetadata = snapshot.metadata
      legacyMetadata["orvlet.format"] = "1"
      legacyMetadata.removeValue(forKey: "orvlet.boundaryPolicy")
      legacyMetadata.removeValue(forKey: "orvlet.vocabularySize")
      try savePromptCache(url: legacy, cache: snapshot.cache, metadata: legacyMetadata)
      let legacyBytes = try Data(contentsOf: legacy)
      let refused = try await post(port, "/orvlet/cache/slots/legacy/restore", key)
      #expect(refused.status == 409)
      #expect(String(describing: refused.json).contains("preserved unchanged"))
      #expect(try Data(contentsOf: legacy) == legacyBytes)
      let preservedList = try await get(port, "/orvlet/cache/slots")
      #expect((preservedList["data"] as? [[String: Any]])?.contains { $0["name"] as? String == "legacy" } == true)
      #expect(try await post(port, "/orvlet/cache/slots/round-trip/erase", [:]).status == 200)
      #expect(!FileManager.default.fileExists(atPath: file.path))
      _ = host
    }
  }

  @Test func thinkingSeparatesTheReasoningAndTheControlRouteEndsItEarly() async throws {
    try await withModel(Self.mlxModel) { _, port, id, _ in
      let parsers = try await get(port, "/orvlet/parsers")
      let loaded = parsers["loaded"] as? [String: Any]
      #expect(loaded?["format"] as? String == "mlx" && loaded?["family"] as? String == "qwen3")
      #expect((loaded?["reasoning"] as? [String: Any])?["switchable"] as? Bool == true)
      #expect((loaded?["structuredOutput"] as? [String: Any])?["vocabulary"] as? String == "byte-level")
      print("[parsers] \(loaded ?? [:])")

      // Off by default: no reasoning field, no tags.
      let plain = try await chat(port, model: id, user: "What is 12 + 7? Reply with the number only.", maxTokens: 16)
      #expect(plain.reasoning == nil && !plain.text.contains("<think>"))
      // On: the reasoning comes apart from the answer.
      let limited = try await chat(port, model: id, user: "What is 12 + 7? Reply with the number only.",
        extra: ["chat_template_kwargs": ["enable_thinking": true]], maxTokens: 600)
      let limitedFinish = (limited.body["choices"] as? [[String: Any]])?.first?["finish_reason"] as? String
      print("[thinking-600] finish \(limitedFinish ?? "missing"); usage \(limited.body["usage"] ?? "missing");"
        + " reasoning tail \(String((limited.reasoning ?? "").suffix(400)).debugDescription); answer \(limited.text.debugDescription)")
      #expect(limited.status == 200)
      #expect(!limited.text.contains("<think>") && !limited.text.contains("</think>"))
      #expect(limitedFinish == "stop" && limited.text.contains("19"), "The original 600-token completion gate must remain intact")
      let thought = try await chat(port, model: id, user: "What is 12 + 7? Reply with the number only.",
        extra: ["chat_template_kwargs": ["enable_thinking": true]], maxTokens: 1500)
      print("[thinking-1500] finish \((thought.body["choices"] as? [[String: Any]])?.first?["finish_reason"] ?? "missing");"
        + " usage \(thought.body["usage"] ?? "missing"); reasoning tail \(String((thought.reasoning ?? "").suffix(400)).debugDescription)")
      #expect(thought.status == 200, "\(thought.body)")
      #expect((thought.reasoning ?? "").count > 10)
      #expect(!thought.text.contains("<think>") && !thought.text.contains("</think>") && thought.text.contains("19"))
      #expect(thought.text == limited.text && thought.reasoning == limited.reasoning)
      print("[thinking] reasoning \(thought.reasoning?.count ?? 0) chars; answer \(thought.text.debugDescription)")

      // Streaming, ended early by the control route through the task's cache key.
      var request = URLRequest(url: URL(string: "http://127.0.0.1:\(port)/v1/chat/completions")!)
      request.httpMethod = "POST"
      request.timeoutInterval = 300
      request.setValue("Bearer \(Self.token)", forHTTPHeaderField: "Authorization")
      request.setValue("application/json", forHTTPHeaderField: "Content-Type")
      request.httpBody = try JSONSerialization.data(withJSONObject: [
        "model": id, "temperature": 0, "max_tokens": 1500, "stream": true, "prompt_cache_key": "think-task",
        "reasoning_effort": "high",
        "messages": [["role": "user", "content": "Before answering, list in your reasoning every prime number below 400, one by one, and double-check each. Then say how many there are."]],
      ])
      let (bytes, response) = try await streamingTestSession.bytes(for: request)
      #expect((response as? HTTPURLResponse)?.statusCode == 200)
      var reasoning = "", content = "", ended: Int?, finish: String?, completionID: String?
      var reasoningAtEnd = 0
      for try await line in bytes.lines {
        guard line.hasPrefix("data: "), line != "data: [DONE]",
          let chunk = try? JSONSerialization.jsonObject(with: Data(line.dropFirst(6).utf8)) as? [String: Any] else { continue }
        completionID = completionID ?? chunk["id"] as? String
        let choice = (chunk["choices"] as? [[String: Any]])?.first
        let delta = choice?["delta"] as? [String: Any]
        if let piece = delta?["reasoning_content"] as? String { reasoning += piece }
        if let piece = delta?["content"] as? String { content += piece }
        if let reason = choice?["finish_reason"] as? String { finish = reason }
        if ended == nil, reasoning.count > 200 {
          let reply = try await post(port, "/v1/chat/completions/control", ["prompt_cache_key": "think-task", "action": "reasoning_end"])
          ended = reply.status
          reasoningAtEnd = reasoning.count
          #expect(reply.json["id"] as? String == completionID)
        }
      }
      #expect(ended == 200)
      #expect(reasoning.contains("Considering the limited time"), "the model's declared transition was forced")
      #expect(reasoning.count < reasoningAtEnd + 400, "reasoning stopped soon after the request: \(reasoningAtEnd) → \(reasoning.count)")
      #expect(!content.isEmpty && !content.contains("</think>"))
      #expect(finish == "stop" || finish == "length")
      print("[reasoning_end] reasoning \(reasoningAtEnd) chars when asked, \(reasoning.count) at the end; answer \(content.prefix(160).debugDescription)")
      // Nothing is running any more.
      #expect(try await post(port, "/v1/chat/completions/control", ["prompt_cache_key": "think-task", "action": "reasoning_end"]).status == 404)
    }
  }

  @Test func ggufSavesItsKeptContextAndRefusesThinkingItCannotHonor() async throws {
    try await withModel(Self.ggufModel) { _, port, id, _ in
      let answer = try await chat(port, model: id, extra: ["prompt_cache_key": "gguf-task"], maxTokens: 8)
      #expect(answer.status == 200 && answer.cached == 0)
      // GGUF slots save the kept rolling context (specs/orvlet-engine-gguf-cache-slots.md); a
      // partition with no kept context is 404. Full round trips are in GGUFPromptCacheSlotModelTests.
      #expect(try await post(port, "/orvlet/cache/slots/gguf/save", ["prompt_cache_key": "gguf-task"]).status == 200)
      #expect(try await post(port, "/orvlet/cache/slots/gguf-none/save", ["prompt_cache_key": "gguf-no-context"]).status == 404)
      #expect(try await post(port, "/orvlet/cache/slots/gguf/erase", [:]).status == 200)
      let thinking = try await chat(port, model: id, extra: ["reasoning_effort": "high"], maxTokens: 8)
      let parsers = try await get(port, "/orvlet/parsers")
      let loaded = parsers["loaded"] as? [String: Any]
      #expect(loaded?["format"] as? String == "gguf")
      let switchable = (loaded?["reasoning"] as? [String: Any])?["switchable"] as? Bool == true
      #expect(thinking.status == (switchable ? 200 : 400), "The loaded GGUF template's declared thinking capability must be honored")
      print("[parsers] \(loaded ?? [:])")
    }
  }
}
