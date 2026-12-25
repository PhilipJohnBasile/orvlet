// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Darwin
import Foundation
import Testing
@testable import OrvletEngine

/// Row 2237's real run: a 16K-token Qwen3.6-35B-A3B (Qwen3.5 MoE, hybrid attention) agent
/// conversation through the engine's HTTP path with the automatic cold tier on. Turn 2 must write
/// at most 30% of turn 1's bytes because the earlier content-keyed KV blocks are shared, and a
/// restore must answer exactly like a cold prefill of the same conversation.
///
/// `ORVLET_ENGINE_TEST_QWEN35_FOLDER` names the checkpoint folder; without it the test prints a skip.
@Suite(.serialized) struct NativeColdKVBlocksRow2237RealModelTests {
  init() { MetalLibraryAnchor.register }

  static let token = String(repeating: "7", count: 64)
  static let key = "row-2237-real-conversation"

  static func prompt() -> String {
    (1...700).map {
      "Rule \($0): the quick brown fox number \($0) jumps over the lazy dog while note \($0) is kept."
    }.joined(separator: " ")
  }

  struct Reply {
    let status: Int
    let text: String
    let promptTokens: Int
    let cachedTokens: Int
    let completionTokens: Int
  }

  static func chat(_ port: UInt16, model: String, messages: [[String: String]], maxTokens: Int = 16) async throws -> Reply {
    let body: [String: Any] = [
      "model": model,
      "temperature": 0,
      "max_tokens": maxTokens,
      "prompt_cache_key": key,
      "orvlet_prompt_cache_eligible": true,
      "messages": messages,
    ]
    let response = try await http(port, "POST", path: "/v1/chat/completions", token: token,
      body: try JSONSerialization.data(withJSONObject: body), contentType: "application/json")
    let json = (try? JSONSerialization.jsonObject(with: response.body) as? [String: Any]) ?? [:]
    let message = ((json["choices"] as? [[String: Any]])?.first?["message"] as? [String: Any]) ?? [:]
    let usage = json["usage"] as? [String: Any]
    let details = usage?["prompt_tokens_details"] as? [String: Any]
    return Reply(status: response.status, text: message["content"] as? String ?? "",
      promptTokens: usage?["prompt_tokens"] as? Int ?? -1,
      cachedTokens: details?["cached_tokens"] as? Int ?? -1,
      completionTokens: usage?["completion_tokens"] as? Int ?? -1)
  }

  static func files(_ folder: URL) -> [String: UInt64] {
    let urls = (try? FileManager.default.contentsOfDirectory(at: folder, includingPropertiesForKeys: [.fileSizeKey]))
      ?? []
    var result: [String: UInt64] = [:]
    for url in urls {
      let size = (try? url.resourceValues(forKeys: [.fileSizeKey]).fileSize) ?? 0
      result[url.lastPathComponent] = UInt64(size)
    }
    return result
  }

  /// Bytes added or rewritten between two listings.
  static func written(before: [String: UInt64], after: [String: UInt64]) -> UInt64 {
    after.reduce(UInt64(0)) { total, entry in
      let old = before[entry.key] ?? 0
      return total + (entry.value > old ? entry.value - old : 0)
    }
  }

  static func waitForSave(_ folder: URL, atLeast blocks: Int) async throws -> [String: UInt64] {
    let deadline = ContinuousClock.now + .seconds(90)
    var stable = 0
    var last: [String: UInt64] = [:]
    while ContinuousClock.now < deadline {
      let now = files(folder)
      let blockCount = now.keys.filter { $0.hasSuffix(".safetensors") && !$0.hasSuffix(".carrier.safetensors") }.count
      if blockCount >= blocks && now == last { stable += 1 } else { stable = 0 }
      if blockCount >= blocks && stable >= 4 { return now }
      last = now
      try await Task.sleep(for: .milliseconds(250))
    }
    return files(folder)
  }

  static func withHost(state: URL, folder: String, persistent: Bool,
    _ body: (UInt16, String, EngineModelHost, URL) async throws -> Void) async throws {
    var options = EngineOptions()
    options.home = "/nonexistent"
    options.stateDirectory = state.path
    options.promptReuse = true
    options.automaticPromptCachePersistence = persistent
    options.libraryFolders = [.init(id: "row2237", path: folder)]
    let host = EngineModelHost(governor: EngineGovernor(observeSystem: false), options: options)
    let models = await host.models().filter { $0.kind == "chat" && $0.libraryFolderId == "row2237" }
    guard let id = models.first?.id else {
      Issue.record("the Qwen3.5 fixture model was not admitted: \(folder)")
      await host.shutdown()
      return
    }
    let server = LocalModelServer(responder: host, port: 0, accessToken: token)
    try server.start()
    defer { try? server.stop() }
    do {
      _ = try await host.load(id)
      try await body(UInt16(try #require(server.endpoint?.port)), id, host, state)
    } catch {
      await host.shutdown()
      throw error
    }
    await host.shutdown()
  }

  @Test func aSixteenKTokenSecondTurnSharesBlocksAndARestoreMatchesAColdPrefill() async throws {
    guard let folder = ProcessInfo.processInfo.environment["ORVLET_ENGINE_TEST_QWEN35_FOLDER"] else {
      print("skipped: set ORVLET_ENGINE_TEST_QWEN35_FOLDER to the Qwen3.6-35B-A3B checkpoint folder")
      return
    }
    let state = FileManager.default.temporaryDirectory
      .appendingPathComponent("orvlet-row2237-real-\(UUID().uuidString)", isDirectory: true)
    let coldState = FileManager.default.temporaryDirectory
      .appendingPathComponent("orvlet-row2237-cold-\(UUID().uuidString)", isDirectory: true)
    try FileManager.default.createDirectory(at: state, withIntermediateDirectories: true)
    try FileManager.default.createDirectory(at: coldState, withIntermediateDirectories: true)
    defer {
      try? FileManager.default.removeItem(at: state)
      try? FileManager.default.removeItem(at: coldState)
    }
    let blocks = state.appendingPathComponent(NativeColdKVBlocks.folderName, isDirectory: true)
    let system = "You are a careful operations agent. Follow every rule and keep the answer short.\n" + Self.prompt()
    let turn1: [[String: String]] = [
      ["role": "system", "content": system],
      ["role": "user", "content": "Summarize rule 7 in one short sentence."],
    ]
    var turn2Answer = ""
    var turn1Footprint: UInt64 = 0
    var turn2Written: UInt64 = 0
    var promptTokens = 0

    try await Self.withHost(state: state, folder: folder, persistent: true) { port, model, _, _ in
      let first = try await Self.chat(port, model: model, messages: turn1, maxTokens: 16)
      #expect(first.status == 200 && first.promptTokens >= 16_000, "turn 1 prompt \(first.promptTokens) tokens: \(first.text)")
      promptTokens = first.promptTokens
      let firstFiles = try await Self.waitForSave(blocks, atLeast: 30)
      turn1Footprint = firstFiles.values.reduce(0, +)
      #expect(turn1Footprint > 0)

      let firstBefore = firstFiles
      let turn2: [[String: String]] = turn1 + [
        ["role": "assistant", "content": first.text],
        ["role": "user", "content": "Now name one rule that mentions note 900."],
      ]
      let second = try await Self.chat(port, model: model, messages: turn2, maxTokens: 16)
      #expect(second.status == 200, Comment(rawValue: second.text))
      turn2Answer = second.text
      let secondFiles = try await Self.waitForSave(blocks, atLeast: 33)
      turn2Written = Self.written(before: firstBefore, after: secondFiles)
      let ratio = Double(turn2Written) / Double(turn1Footprint)
      print("ROW2237 real: prompt=\(first.promptTokens) tokens; turn1 bytes=\(turn1Footprint); "
        + "turn2 written=\(turn2Written) (\(String(format: "%.1f", ratio * 100))% of turn 1); "
        + "blocks=\(secondFiles.keys.filter { $0.hasSuffix(".safetensors") && !$0.hasSuffix(".carrier.safetensors") }.count)")
      #expect(ratio <= 0.30, "turn 2 wrote \(turn2Written) of \(turn1Footprint) bytes")
    }

    // A new engine process on the same state rebuilds the conversation from the shared blocks and
    // answers exactly like a cold prefill of the same prompt.
    let turn2: [[String: String]] = turn1 + [
      ["role": "assistant", "content": turn2Answer],
      ["role": "user", "content": "Now name one rule that mentions note 900."],
    ]
    var restored: Reply?
    try await Self.withHost(state: state, folder: folder, persistent: true) { port, model, _, _ in
      let reply = try await Self.chat(port, model: model, messages: turn2, maxTokens: 16)
      #expect(reply.status == 200)
      #expect(reply.cachedTokens == reply.promptTokens, "restore cached \(reply.cachedTokens) of \(reply.promptTokens)")
      restored = reply
    }
    var cold: Reply?
    try await Self.withHost(state: coldState, folder: folder, persistent: false) { port, model, _, _ in
      cold = try await Self.chat(port, model: model, messages: turn2, maxTokens: 16)
    }
    let restoredText = try #require(restored?.text)
    let coldText = try #require(cold?.text)
    print("ROW2237 restore: cached=\(restored?.cachedTokens ?? -1) answer==cold:\(restoredText == coldText) "
      + "answer=\"\(restoredText.prefix(80))\"")
    #expect(restoredText == turn2Answer, "the restored reply differs from the saved one")
    #expect(restoredText == coldText, "the restored reply differs from a cold prefill")
  }
}
