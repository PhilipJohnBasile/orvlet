// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import Testing
@testable import OrvletEngine

/// Row 2019 (imprint): a local API client can ask how many tokens of a given chat would resume from
/// RAM or disk prompt state, ask the engine to preload that state from disk before sending the turn,
/// or delete the stored states — and gets a clear refusal when disk retention is off
/// (`specs/orvlet-engine-cache-and-reasoning.md`, "Imprint (row 2019)"). Route shape and the
/// refusals without weights, then the whole flow on real Qwen3-0.6B-4bit weights (skipped without
/// `ORVLET_ENGINE_TEST_MODEL_HOME`).
@Suite(.serialized) struct EngineImprintRow2019Tests {
  init() { MetalLibraryAnchor.register }

  static let token = String(repeating: "9", count: 64)
  nonisolated(unsafe) static let messages: [[String: Any]] = [
    ["role": "system", "content": EngineAPIReceiptsRig.system],
    ["role": "user", "content": "Name one ocean and describe it in one sentence."],
  ]

  private func post(_ port: UInt16, _ path: String, _ object: [String: Any]?,
    token: String? = Self.token) async throws -> (Int, [String: Any]) {
    var request = URLRequest(url: URL(string: "http://127.0.0.1:\(port)\(path)")!)
    request.httpMethod = "POST"; request.timeoutInterval = 120
    if let token { request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization") }
    request.setValue("application/json", forHTTPHeaderField: "Content-Type")
    if let object { request.httpBody = try JSONSerialization.data(withJSONObject: object) }
    let (data, response) = try await sessionData(for: request)
    return ((response as? HTTPURLResponse)?.statusCode ?? 0,
      (try? JSONSerialization.jsonObject(with: data) as? [String: Any]) ?? [:])
  }

  private func get(_ port: UInt16, _ path: String, token: String? = Self.token) async throws -> (Int, [String: Any]) {
    var request = URLRequest(url: URL(string: "http://127.0.0.1:\(port)\(path)")!)
    request.timeoutInterval = 60
    if let token { request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization") }
    let (data, response) = try await sessionData(for: request)
    return ((response as? HTTPURLResponse)?.statusCode ?? 0,
      (try? JSONSerialization.jsonObject(with: data) as? [String: Any]) ?? [:])
  }

  private func errorCode(_ object: [String: Any]) -> String {
    ((object["error"] as? [String: Any])?["code"] as? String) ?? ""
  }

  /// Route naming, method guards and every refusal while disk retention is off — none of which
  /// needs a model (imprint never loads one), so this runs without weights.
  @Test func theImprintRoutesAreNamedAndRefusedWhileDiskRetentionIsOff() async throws {
    #expect(EngineCacheAPI.route(for: "/orvlet/cache/imprint") == EngineCacheAPI.imprintRoute)
    #expect(EngineCacheAPI.route(for: "/orvlet/cache/imprint/") == EngineCacheAPI.imprintRoute)
    #expect(EngineCacheAPI.route(for: "/orvlet/cache/imprint/preload") == EngineCacheAPI.imprintPreloadRoute)
    #expect(EngineCacheAPI.route(for: "/orvlet/cache/imprint/delete") == EngineCacheAPI.imprintDeleteRoute)
    #expect(EngineCacheAPI.route(for: "/orvlet/cache/imprint/preload/") == EngineCacheAPI.imprintPreloadRoute)
    #expect(EngineCacheAPI.route(for: "/orvlet/cache/imprint/other") == nil)
    #expect(EngineCacheAPI.route(for: "/orvlet/cache/warm") == EngineCacheAPI.warmRoute)

    let state = FileManager.default.temporaryDirectory
      .appendingPathComponent("orvlet-imprint-2019-\(UUID().uuidString)", isDirectory: true)
    try FileManager.default.createDirectory(at: state, withIntermediateDirectories: true)
    var options = EngineOptions()
    options.home = "/nonexistent"
    options.promptReuse = true
    options.stateDirectory = state.path
    // Disk retention is off: the default `automaticPromptCachePersistence` is false.
    let host = EngineModelHost(governor: EngineGovernor(observeSystem: false), options: options)
    let server = LocalModelServer(responder: host, port: 0, accessToken: Self.token)
    try server.start()
    defer { try? server.stop() }
    let port = UInt16(try #require(server.endpoint?.port))
    let chat: [String: Any] = ["messages": Self.messages, "prompt_cache_key": "imprint-off"]
    let partition: [String: Any] = ["prompt_cache_key": "imprint-off"]

    for route in [EngineCacheAPI.imprintRoute, EngineCacheAPI.imprintPreloadRoute, EngineCacheAPI.imprintDeleteRoute] {
      let (status, body) = try await post(port, route, route == EngineCacheAPI.imprintDeleteRoute ? partition : chat)
      #expect(status == 409, "\(route) with disk retention off answered \(status) \(body)")
      #expect(errorCode(body) == "disk_retention_off", "\(route) refused clearly: \(body)")
    }
    // The refusal is not a side effect of other guards: methods, bodies and the key are checked.
    #expect(try await get(port, EngineCacheAPI.imprintRoute).0 == 405)
    #expect(try await post(port, EngineCacheAPI.imprintRoute, nil).0 == 400)
    #expect(try await post(port, EngineCacheAPI.imprintRoute + "/unknown", chat).0 == 404)
    #expect(try await post(port, EngineCacheAPI.imprintDeleteRoute, [:]).0 == 400)
    #expect(try await post(port, EngineCacheAPI.imprintRoute, chat, token: nil).0 == 401)

    // With disk retention on the refusals move on to their own conditions: query and preload need a
    // loaded model, delete of a chat nobody ever served simply finds nothing.
    options.automaticPromptCachePersistence = true
    try await host.configure(options)
    let (queryStatus, queryBody) = try await post(port, EngineCacheAPI.imprintRoute, chat)
    #expect(queryStatus == 409 && errorCode(queryBody) == "conflict",
      "imprint never loads a model: \(queryBody)")
    let (preloadStatus, preloadBody) = try await post(port, EngineCacheAPI.imprintPreloadRoute, chat)
    #expect(preloadStatus == 409 && errorCode(preloadBody) == "conflict", "\(preloadBody)")
    let (deleteStatus, deleteBody) = try await post(port, EngineCacheAPI.imprintDeleteRoute, partition)
    #expect(deleteStatus == 200 && deleteBody["object"] as? String == "orvlet.imprint_delete", "\(deleteBody)")
    #expect(deleteBody["disk_files_removed"] as? Int == 0 && deleteBody["ram_entries_dropped"] as? Int == 0)
    await host.shutdown()
    try? FileManager.default.removeItem(at: state)
  }

  /// The whole row on real weights: query both states for one chat, drop the RAM state (the disk
  /// tier keeps it), see the query report exactly that, preload, see the RAM state answer the same
  /// number, send the turn and find its usage reporting that many reused tokens, delete the stored
  /// states, and — with disk retention switched off — get the clear refusal on all three routes.
  @Test func imprintAnswersForOneChatFromRAMAndDiskPreloadsBeforeTheTurnAndDeletesTheStoredStates() async throws {
    guard let home = ProcessInfo.processInfo.environment["ORVLET_ENGINE_TEST_MODEL_HOME"] else {
      print("skipped: set ORVLET_ENGINE_TEST_MODEL_HOME"); return
    }
    // Row 2019 measures only what it asks for: no idle prefill may add prompt state behind its back.
    EngineIdlePrefill.enabled.value = false
    defer { EngineIdlePrefill.enabled.value = true }

    let state = FileManager.default.temporaryDirectory
      .appendingPathComponent("orvlet-imprint-real-2019-\(UUID().uuidString)", isDirectory: true)
    try FileManager.default.createDirectory(at: state, withIntermediateDirectories: true)
    var options = EngineOptions()
    options.home = home
    options.promptReuse = true
    options.automaticPromptCachePersistence = true
    options.stateDirectory = state.path
    let host = EngineModelHost(governor: EngineGovernor(observeSystem: false), options: options)
    let server = LocalModelServer(responder: host, port: 0, accessToken: Self.token)
    try server.start()
    defer {
      try? server.stop()
      EngineIdlePrefill.cancel()
      Task { await host.shutdown(); try? FileManager.default.removeItem(at: state) }
    }
    let port = UInt16(try #require(server.endpoint?.port))
    guard let model = await host.models().first(where: { $0.kind == "chat" && $0.id.contains("Qwen3-0.6B-4bit") })?.id else {
      print("skipped: Qwen3-0.6B-4bit is not in the test home"); return
    }
    _ = try await host.load(model, profile: NativeLoadProfile(context: .tokens(4096)))
    let key = "imprint-\(UUID().uuidString)"

    func chatBody(_ messages: [[String: Any]], eligible: Bool, maxTokens: Int) -> [String: Any] {
      var body: [String: Any] = ["model": model, "temperature": 0, "max_tokens": maxTokens,
        "prompt_cache_key": key, "chat_template_kwargs": ["enable_thinking": false], "messages": messages]
      if eligible { body["orvlet_prompt_cache_eligible"] = true }
      return body
    }
    func query(_ messages: [[String: Any]]) async throws -> (status: Int, body: [String: Any]) {
      try await post(port, EngineCacheAPI.imprintRoute, chatBody(messages, eligible: false, maxTokens: 8))
    }

    let opening: [[String: Any]] = Self.messages
    let first = try await post(port, "/v1/chat/completions", chatBody(opening, eligible: true, maxTokens: 60))
    #expect(first.0 == 200, "\(first.1)")
    let firstPrompt = (((first.1["usage"] as? [String: Any])?["prompt_tokens"] as? Int)) ?? -1
    let answer = (((first.1["choices"] as? [[String: Any]])?.first?["message"] as? [String: Any])?["content"] as? String) ?? ""
    #expect(firstPrompt > 600, "the first prompt must cross a 512-token chunk edge to resume partially (\(firstPrompt))")
    let nextMessages: [[String: Any]] = opening
      + [["role": "assistant", "content": answer],
         ["role": "user", "content": "Name a second ocean, and say in one short sentence why it counts as an ocean."]]

    // The snapshot is written after the reply; wait for it, then read both states.
    var queryBody: [String: Any] = [:]
    var diskResume = 0
    for _ in 0..<300 {
      let result = try await query(nextMessages)
      #expect(result.0 == 200, "\(result.1)")
      queryBody = result.1
      diskResume = queryBody["disk_resume_tokens"] as? Int ?? 0
      if queryBody["disk_status"] as? String == "available" { break }
      try await Task.sleep(for: .milliseconds(100))
    }
    let promptTokens = queryBody["prompt_tokens"] as? Int ?? -1
    let ramResume = queryBody["ram_resume_tokens"] as? Int ?? -1
    #expect(queryBody["object"] as? String == "orvlet.imprint")
    #expect(queryBody["disk_status"] as? String == "available", "\(queryBody)")
    #expect(promptTokens > firstPrompt, "the chat's next turn renders the reply back plus one message")
    #expect(ramResume > 0 && diskResume > 0, "\(queryBody)")
    #expect(ramResume == diskResume, "RAM and disk hold the same kept prompt (\(queryBody))")

    // Drop the RAM state; the cold tier keeps it, which is what the query must now report.
    await host.setPromptReuseForTesting(false)
    await host.setPromptReuseForTesting(true)
    let cold = try await query(nextMessages)
    #expect(cold.0 == 200, "\(cold.1)")
    #expect(cold.1["ram_status"] as? String == "absent" && cold.1["ram_resume_tokens"] as? Int == 0, "\(cold.1)")
    #expect(cold.1["disk_status"] as? String == "available"
      && cold.1["disk_resume_tokens"] as? Int == diskResume, "the disk state survived the RAM drop (\(cold.1))")

    // Preload it before sending the turn.
    let preloaded = try await post(port, EngineCacheAPI.imprintPreloadRoute,
      chatBody(nextMessages, eligible: false, maxTokens: 8))
    #expect(preloaded.0 == 200 && preloaded.1["object"] as? String == "orvlet.imprint_preload", "\(preloaded.1)")
    #expect(preloaded.1["result"] as? String == "loaded", "\(preloaded.1)")
    #expect(preloaded.1["kept_tokens"] as? Int == firstPrompt, "the snapshot holds the first turn's prompt")
    #expect(preloaded.1["ram_resume_tokens"] as? Int == diskResume, "\(preloaded.1)")
    let warm = try await query(nextMessages)
    #expect(warm.1["ram_status"] as? String == "resident" && warm.1["ram_resume_tokens"] as? Int == diskResume,
      "after the preload, RAM answers what disk held (\(warm.1))")

    // The turn itself reports exactly the number the query promised.
    let follow = try await post(port, "/v1/chat/completions", chatBody(nextMessages, eligible: true, maxTokens: 60))
    #expect(follow.0 == 200, "\(follow.1)")
    let usage = follow.1["usage"] as? [String: Any] ?? [:]
    let details = usage["prompt_tokens_details"] as? [String: Any] ?? [:]
    let cached = details["cached_tokens"] as? Int ?? -1
    #expect(usage["prompt_tokens"] as? Int == promptTokens, "the query rendered the same prompt the turn sends")
    #expect(cached == diskResume && cached > 0,
      "the preloaded state is what the turn reused (\(cached), query said \(diskResume))")

    // Delete: both stored states of this chat go away.
    let deleted = try await post(port, EngineCacheAPI.imprintDeleteRoute, ["prompt_cache_key": key])
    #expect(deleted.0 == 200 && deleted.1["object"] as? String == "orvlet.imprint_delete", "\(deleted.1)")
    #expect((deleted.1["disk_files_removed"] as? Int ?? 0) >= 1, "\(deleted.1)")
    #expect((deleted.1["ram_entries_dropped"] as? Int ?? 0) >= 1, "\(deleted.1)")
    let after = try await query(nextMessages)
    #expect(after.1["ram_status"] as? String == "absent" && after.1["ram_resume_tokens"] as? Int == 0, "\(after.1)")
    #expect(after.1["disk_status"] as? String == "absent" && after.1["disk_resume_tokens"] as? Int == 0, "\(after.1)")

    // Disk retention off (a live reconfiguration): every imprint route refuses clearly.
    var off = options
    off.automaticPromptCachePersistence = false
    try await host.configure(off)
    for (route, body) in [(EngineCacheAPI.imprintRoute, chatBody(nextMessages, eligible: false, maxTokens: 8)),
      (EngineCacheAPI.imprintPreloadRoute, chatBody(nextMessages, eligible: false, maxTokens: 8)),
      (EngineCacheAPI.imprintDeleteRoute, ["prompt_cache_key": key] as [String: Any])] {
      let refusal = try await post(port, route, body)
      #expect(refusal.0 == 409 && errorCode(refusal.1) == "disk_retention_off",
        "\(route) with disk retention off answered \(refusal.0) \(refusal.1)")
    }
    print("[row 2019] first prompt \(firstPrompt) tokens; query ram/disk \(ramResume)/\(diskResume)"
      + " of \(promptTokens); after the RAM drop disk still \(diskResume); preload kept \(firstPrompt);"
      + " the turn reused \(cached); delete removed the snapshot; refusal code disk_retention_off on all three routes")
  }
}
