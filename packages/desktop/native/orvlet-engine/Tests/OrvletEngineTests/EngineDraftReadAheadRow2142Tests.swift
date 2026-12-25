// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import Testing
@testable import OrvletEngine

/// Row 2142: `POST /v1/draft` prefills the message being typed up to its last whitespace, and sending
/// the message cuts time to first token by at least 40% on a 2K-token draft
/// (specs/orvlet-engine-draft-read-ahead-row-2142.md). The model test runs only with
/// `ORVLET_ENGINE_TEST_MODEL_HOME` (Qwen3-0.6B-4bit, local).
@Suite(.serialized) struct EngineDraftReadAheadRow2142Tests {
  init() { MetalLibraryAnchor.register }

  @Test func theDraftIsCutAtItsLastWhitespace() {
    #expect(EngineDraftPrefill.trimmed("Explain how a heat pump moves heat outside.") == "Explain how a heat pump moves heat ")
    #expect(EngineDraftPrefill.trimmed("Explain how a heat pump moves heat outside.   ") == "Explain how a heat pump moves heat outside.   ",
      "a draft that ends in whitespace is entirely finished")
    #expect(EngineDraftPrefill.trimmed("First line\nsecond paragraph and a hal") == "First line\nsecond paragraph and a ")
    #expect(EngineDraftPrefill.trimmed("one two three four five") == "one two three four ", "the word in progress stays out")
    #expect(EngineDraftPrefill.trimmed("averylongsingleword") == nil, "nothing to cut")
    #expect(EngineDraftPrefill.trimmed("short word") == nil, "shorter than the useful minimum")
    #expect(EngineDraftPrefill.trimmed("") == nil)
    #expect(EngineDraftPrefill.trimmed(String(repeating: "word ", count: 60_000)) == nil, "over 256 KiB")
    #expect(EngineDraftPrefill.trimmed("unicode\u{2003}space\u{2003}separated words\u{2003}") == "unicode\u{2003}space\u{2003}separated words\u{2003}",
      "an em-space draft that ends in whitespace is read ahead whole")
    // What the composer read ahead is a prefix of what the user sends.
    let sent = "Summarise the report in three bullets, focusing on risk and cost."
    let readAhead = EngineDraftPrefill.trimmed(sent)
    #expect(readAhead != nil && EngineDraftPrefill.isPrefix(readAhead!, of: sent))
    let more = sent + " Add one more bullet about the schedule."
    #expect(EngineDraftPrefill.isPrefix(readAhead!, of: more))
  }

  @Test(.enabled(if: ProcessInfo.processInfo.environment["ORVLET_ENGINE_TEST_MODEL_HOME"] != nil))
  func sendingAfterAReadAheadCutsTimeToFirstTokenByFortyPercent() async throws {
    guard let home = ProcessInfo.processInfo.environment["ORVLET_ENGINE_TEST_MODEL_HOME"] else { return }
    // A 1.7B model: the 2K-token prefill the row measures takes long enough that it, not the fixed
    // rendering cost, is what time to first token is made of. The folder is named directly (like the
    // Flint fixture) because its checkpoint carries a stale safetensors index that discovery skips.
    let folder = URL(fileURLWithPath: home).appendingPathComponent(".orvlet/models/mlx-community--Qwen3-1.7B-4bit")
    guard FileManager.default.fileExists(atPath: folder.appendingPathComponent("config.json").path) else {
      print("skipped: no Qwen3-1.7B-4bit folder"); return
    }
    var options = EngineOptions()
    options.home = "/nonexistent"
    options.promptReuse = true
    options.libraryFolders = [EngineLibraryFolder(id: "draft-1.7b", path: folder.path)]
    let host = EngineModelHost(governor: EngineGovernor(observeSystem: false), options: options)
    let all = await host.models(refresh: true)
    guard let model = all.first(where: {
      URL(fileURLWithPath: $0.path).standardizedFileURL.path == folder.standardizedFileURL.path
    })?.id else {
      print("skipped: the 1.7B folder was not catalogued; have \(all.prefix(10).map(\.id))")
      await host.shutdown(); return
    }
    _ = try await host.load(model)
    let token = String(repeating: "5", count: 64)
    let server = LocalModelServer(responder: host, port: 0, accessToken: token)
    try server.start()
    defer { try? server.stop(); Task { await host.shutdown() } }
    let port = UInt16(try #require(server.endpoint?.port))
    // A ~2K-token draft: the receipt rig's own sentence shape, repeated.
    let draft = (1...74).map {
      "Paragraph \($0): the report covers record \($0), its cost, its risk, and the schedule the team agreed for it."
    }.joined(separator: " ") + " Finally, list the"
    let system = "You summarise reports in one short sentence."
    let history = LocalChatMessage(role: .user, content: "Here is the report to summarise, keep it short.")
    let turns: [[String: String]] = [["role": "system", "content": system],
      ["role": "user", "content": history.content]]
    func timeToFirstToken(_ key: String) async throws -> (prompt: Int, cached: Int, ms: Double) {
      var request = LocalInferenceRequest(messages: [.init(role: .system, content: system), history,
        .init(role: .user, content: draft)], tools: [], toolChoice: .none, parallelTools: false,
        maxTokens: 8, temperature: 0)
      request.cachePartition = PromptCachePartition(key: key, salt: nil)
      let started = ContinuousClock.now
      var first: ContinuousClock.Instant?
      var completion: LocalChatCompletion?
      for try await event in try await host.stream(model: model, request: request).events {
        switch event {
        case .text where first == nil: first = ContinuousClock.now
        case .completion(let value): completion = value
        default: break
        }
      }
      let end = first ?? ContinuousClock.now
      let elapsed = started.duration(to: end)
      let ms = (Double(elapsed.components.seconds) + Double(elapsed.components.attoseconds) / 1e18) * 1000
      return (completion?.promptTokens ?? -1, completion?.cachedPromptTokens ?? -1, ms)
    }

    // Baseline: no read-ahead.
    let baseline = try await timeToFirstToken("draft-baseline")
    #expect(baseline.cached == 0, "a fresh partition reuses nothing")
    // Read-ahead: the composer's draft endpoint, then the same message on another fresh partition.
    let received = try await http(port, "POST", path: "/v1/draft", token: token,
      body: try JSONSerialization.data(withJSONObject: ["model": model, "prompt_cache_key": "draft-warm",
        "chat_template_kwargs": ["enable_thinking": false], "draft": draft, "messages": turns]),
      contentType: "application/json")
    let receipt = (try? JSONSerialization.jsonObject(with: received.body) as? [String: Any]) ?? [:]
    #expect(received.status == 200, Comment(rawValue: String(String(decoding: received.body, as: UTF8.self).prefix(300))))
    #expect(receipt["prefilled"] as? Bool == true && (receipt["kept_tokens"] as? Int ?? 0) > 0)
    let readAhead = try await timeToFirstToken("draft-warm")
    print(String(format: "[row 2142] 2K draft (%d prompt tokens): no read-ahead cached %d in %.1f ms;"
      + " read-ahead kept %d, cached %d in %.1f ms; ratio %.3f",
      baseline.prompt, baseline.cached, baseline.ms, receipt["kept_tokens"] as? Int ?? -1,
      readAhead.cached, readAhead.ms, readAhead.ms / baseline.ms))
    #expect(readAhead.cached > 0, "the sent turn reuses the read-ahead prefix")
    #expect(readAhead.ms <= baseline.ms * 0.6,
      "the read-ahead must cut time to first token by at least 40% (\(baseline.ms) ms -> \(readAhead.ms) ms)")
  }
}
