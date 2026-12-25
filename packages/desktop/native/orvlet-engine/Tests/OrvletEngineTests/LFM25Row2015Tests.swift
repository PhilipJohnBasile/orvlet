// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import MLXLLM
import MLXLMCommon
import Testing
@testable import OrvletEngine

/// Row 2015: a real LFM2.5-24B-A2B (lfm2_moe) MLX 4-bit checkpoint loads, chats, streams, returns
/// OpenAI tool calls parsed from LFM2's Pythonic markup, and a follow-up turn reuses the retained
/// prompt state including its short-convolution states with output identical to a cold prefill.
/// Every test names the folder in `ORVLET_ROW2015_LFM25_FOLDER` and skips without it.
@Suite(.serialized) struct LFM25Row2015Tests {
  init() { MetalLibraryAnchor.register }

  static let token = String(repeating: "7", count: 64)
  static let folder = ProcessInfo.processInfo.environment["ORVLET_ROW2015_LFM25_FOLDER"]

  // MARK: Engine host (HTTP)

  private static func withHost(promptLookupTokens: Int? = nil, prefillChunk: Int? = nil,
    _ body: (UInt16, String, EngineModelHost) async throws -> Void) async throws {
    guard let folder else { print("skipped: set ORVLET_ROW2015_LFM25_FOLDER to the LFM2.5 MLX folder"); return }
    var options = EngineOptions()
    options.home = "/nonexistent"
    options.libraryFolders = [.init(id: "lfm25-fixture", path: folder)]
    options.promptReuse = true
    let host = EngineModelHost(governor: EngineGovernor(observeSystem: false), options: options)
    let models = await host.models().filter { $0.kind == "chat" && $0.libraryFolderId == "lfm25-fixture" }
    guard let id = models.first?.id else { Issue.record("the LFM2.5 fixture was not admitted: \(folder)"); return }
    let server = LocalModelServer(responder: host, port: 0, accessToken: token)
    try server.start()
    defer { try? server.stop() }
    do {
      var profile = NativeLoadProfile()
      profile.promptLookupTokens = promptLookupTokens
      profile.prefillChunk = prefillChunk
      let status = try await host.load(id, profile: profile)
      print("ROW2015 load: \(status)")
      try await body(UInt16(try #require(server.endpoint?.port)), id, host)
    } catch {
      await host.shutdown()
      throw error
    }
    await host.shutdown()
  }

  private static func post(_ port: UInt16, _ path: String, _ object: [String: Any]) async throws
    -> (status: Int, json: [String: Any]) {
    let reply = try await http(port, "POST", path: path, token: token,
      body: try JSONSerialization.data(withJSONObject: object), contentType: "application/json")
    return (reply.status, (try? JSONSerialization.jsonObject(with: reply.body) as? [String: Any]) ?? [:])
  }

  private static func message(_ json: [String: Any]) -> [String: Any] {
    ((json["choices"] as? [[String: Any]])?.first?["message"] as? [String: Any]) ?? [:]
  }

  private static func usage(_ json: [String: Any]) -> [String: Any] {
    (json["usage"] as? [String: Any]) ?? [:]
  }

  private static func tools() -> [[String: Any]] {
    [[
      "type": "function",
      "function": [
        "name": "get_weather",
        "description": "Return the current weather for a city.",
        "parameters": [
          "type": "object",
          "properties": ["city": ["type": "string", "description": "City name"]],
          "required": ["city"],
        ],
      ],
    ]]
  }

  @Test func theRealCheckpointLoadsChatsAndStreams() async throws {
    try await Self.withHost { port, id, _ in
      let plain = try await Self.post(port, "/v1/chat/completions", [
        "model": id, "temperature": 0, "max_tokens": 24,
        "messages": [["role": "user", "content": "Name one ocean and describe it in one sentence."]],
      ])
      let content = Self.message(plain.json)["content"] as? String ?? ""
      let prompt = Self.usage(plain.json)["prompt_tokens"] as? Int ?? 0
      let completion = Self.usage(plain.json)["completion_tokens"] as? Int ?? 0
      print("ROW2015 chat: status=\(plain.status) prompt=\(prompt) completion=\(completion) text=\(content.prefix(120))")
      #expect(plain.status == 200 && !content.isEmpty && completion > 0, "\(plain.json)")

      let streamed = try await http(port, "POST", path: "/v1/chat/completions", token: Self.token,
        body: try JSONSerialization.data(withJSONObject: [
          "model": id, "temperature": 0, "max_tokens": 24, "stream": true,
          "messages": [["role": "user", "content": "Say hello in five short words."]],
        ]), contentType: "application/json")
      let text = String(decoding: streamed.body, as: UTF8.self)
      let deltas = text.components(separatedBy: "\"delta\":{\"content\":").count - 1
      print("ROW2015 stream: status=\(streamed.status) deltas=\(deltas) done=\(text.contains("[DONE]"))")
      #expect(streamed.status == 200 && text.contains("[DONE]") && deltas >= 2, "\(text.suffix(400))")
    }
  }

  @Test func theRealCheckpointReturnsOpenAIToolCallsFromPythonicMarkup() async throws {
    try await Self.withHost { port, id, _ in
      let reply = try await Self.post(port, "/v1/chat/completions", [
        "model": id, "temperature": 0, "max_tokens": 96, "tools": Self.tools(), "tool_choice": "auto",
        "messages": [["role": "user", "content": "What is the weather in Paris? Use the get_weather tool."]],
      ])
      let calls = Self.message(reply.json)["tool_calls"] as? [[String: Any]] ?? []
      let names = calls.compactMap { ($0["function"] as? [String: Any])?["name"] as? String }
      let arguments = calls.compactMap { ($0["function"] as? [String: Any])?["arguments"] as? String }
      let raw = Self.message(reply.json)["content"] as? String ?? ""
      print("ROW2015 tools: status=\(reply.status) names=\(names) arguments=\(arguments) raw=\(raw.prefix(160))")
      #expect(reply.status == 200, "\(reply.json)")
      #expect(names.contains("get_weather"), "expected a get_weather tool call, got \(reply.json)")
      #expect(arguments.contains { $0.contains("Paris") }, "arguments did not carry Paris: \(arguments)")
    }
  }

  @Test func aServedFollowUpReusesTokensAndMatchesAColdRun() async throws {
    // Prompt lookup is a separate draft mode that owns the forward loop; the row measures the
    // retained prompt cache, so turn it off and leave the cold/warm comparison to prompt reuse.
    try await Self.withHost(promptLookupTokens: 0, prefillChunk: 512) { port, id, _ in
      let system = (1...90).map {
        "Rule \($0): answer briefly and never invent a fact about record \($0)."
      }.joined(separator: " ")
      let first: [[String: String]] = [
        ["role": "system", "content": system],
        ["role": "user", "content": "Name the largest planet in one word."],
      ]
      let firstReply = try await Self.post(port, "/v1/chat/completions", [
        "model": id, "temperature": 0, "max_tokens": 16, "prompt_cache_key": "lfm25-follow-up",
        "messages": first,
      ])
      let answer = Self.message(firstReply.json)["content"] as? String ?? ""
      #expect(firstReply.status == 200 && !answer.isEmpty, "\(firstReply.json)")
      let second = first + [
        ["role": "assistant", "content": answer],
        ["role": "user", "content": "Name its largest moon in one word."],
      ]
      let warm = try await Self.post(port, "/v1/chat/completions", [
        "model": id, "temperature": 0, "max_tokens": 16, "prompt_cache_key": "lfm25-follow-up",
        "messages": second,
      ])
      let cold = try await Self.post(port, "/v1/chat/completions", [
        "model": id, "temperature": 0, "max_tokens": 16, "prompt_cache_key": "lfm25-cold-\(UUID().uuidString)",
        "messages": second,
      ])
      let warmText = Self.message(warm.json)["content"] as? String ?? ""
      let coldText = Self.message(cold.json)["content"] as? String ?? ""
      let warmPrompt = Self.usage(warm.json)["prompt_tokens"] as? Int ?? 0
      let warmCached = ((Self.usage(warm.json)["prompt_tokens_details"] as? [String: Any])?["cached_tokens"] as? Int) ?? -1
      let coldCached = ((Self.usage(cold.json)["prompt_tokens_details"] as? [String: Any])?["cached_tokens"] as? Int) ?? -1
      print("ROW2015 follow-up: prompt=\(warmPrompt) cached=\(warmCached) coldCached=\(coldCached) warm=\(warmText.prefix(80)) cold=\(coldText.prefix(80))")
      #expect(warm.status == 200 && cold.status == 200, "\(warm.json) \(cold.json)")
      #expect(warmPrompt > 512)
      #expect(warmCached > 0, "the follow-up must reuse the retained LFM2.5 prompt state")
      #expect(coldCached == 0)
      #expect(warmText == coldText, "the warm reply must equal the cold reply")
    }
  }

  // MARK: Direct model (conv-state reuse)

  private static let step = 64
  private static var prefill: PrefillParameters { PrefillParameters(stepSize: step, chunking: .remainder) }

  private struct Turn {
    let row: [Float]
    let tokens: [Int]
    let cache: [KVCache]
    let recorder: NativeRecurrentCheckpointRecorder
    let boundary: NativePromptBoundary
    let forwarded: Int
  }

  private static func turn(_ model: any LanguageModel, prompt: [Int],
    reused: NativePromptReuse.Prefix? = nil, generate: Int = 6) throws -> Turn {
    let parameters = GenerateParameters(maxTokens: generate, temperature: 0, prefill: prefill)
    let cache = try reused?.cache ?? model.newCache(parameters: parameters)
    let schedule = try #require(NativePromptSchedule.forModel(model, tokens: prompt.count, prefill: prefill))
    let layers = try #require(NativeRecurrentCheckpoints.recurrentLayers(cache))
    let recorder = NativeRecurrentCheckpointRecorder(layers: layers, schedule: schedule, step: step,
      inherited: reused?.recurrent ?? [])
    let boundary = NativePromptBoundary(model, replay: reused?.boundary, enabled: true, schedule: schedule,
      reusedPositions: reused?.tokens ?? 0, recurrent: recorder)
    let fed = LMInput(tokens: MLXArray(prompt[(reused?.tokens ?? 0)...].map { Int32($0) }))
    var iterator = try TokenIterator(input: fed, model: boundary, cache: cache, parameters: parameters)
    var tokens: [Int] = []
    while let token = iterator.next() { tokens.append(token) }
    eval(cache)
    let row = try #require(boundary.captured).logits.asArray(Float.self)
    return Turn(row: row, tokens: tokens, cache: cache, recorder: recorder, boundary: boundary,
      forwarded: boundary.promptForwardedTokens)
  }

  @Test func aFollowUpReusesShortConvolutionStatesAndEqualsAColdPrefill() async throws {
    guard let folder = Self.folder else {
      print("skipped: set ORVLET_ROW2015_LFM25_FOLDER to the LFM2.5 MLX folder"); return
    }
    let selection = try await LocalMLXModel.inspect(URL(fileURLWithPath: folder, isDirectory: true))
    let context = try await LLMModelFactory.shared._load(configuration: selection.loadConfiguration.resolved,
      tokenizerLoader: NativeMLXTokenizerLoader())
    let model = context.model
    let cache = try model.newCache(parameters: nil)
    let layers = try #require(NativeRecurrentCheckpoints.recurrentLayers(cache),
      "LFM2.5 must build attention plus short-convolution caches")
    print("ROW2015 conv layers: \(layers.count) of \(cache.count)")
    #expect(layers.count == 30, "LFM2.5-24B-A2B has 30 short-convolution layers")

    // Deterministic in-vocabulary tokens; the identity is about cache state, not text.
    let first = (0..<700).map { (($0 * 37) % 120_000) + 1000 }
    let second = Array(first[0..<620]) + (0..<64).map { (($0 * 53) % 120_000) + 2000 }
    let cold = try Self.turn(model, prompt: second)
    let store = NativePromptReuse(), governor = EngineGovernor(observeSystem: false)
    let admission = store.begin(partition: .default)
    let earlier = try Self.turn(model, prompt: first, generate: 32)
    let kept = try #require(earlier.recorder.checkpoints)
    try #require(kept.rewindToEnd(earlier.cache))
    #expect(earlier.cache.allSatisfy { $0.offset == first.count })
    print("ROW2015 checkpoints: chunks=\(kept.chunks.map(\.position)) end=\(kept.end.position) states=\(kept.end.states.map(\.count))")
    #expect(!kept.chunks.isEmpty)
    #expect((kept.chunks + [kept.end]).allSatisfy { checkpoint in
      checkpoint.states.count == layers.count && checkpoint.states.allSatisfy { $0.count == 1 }
    }, "every kept checkpoint must hold one short-convolution array per layer")
    try #require(store.stage(admission: admission, key: "lfm25", prompt: first, cache: earlier.cache,
      boundary: earlier.boundary.captured, recurrent: kept))
    try #require(store.commit { tokens, rowBytes in
      try governor.reserveModelMemory(NativeMemoryEstimate(cacheBytes: UInt64(tokens) * 4096,
        overheadBytes: rowBytes), job: UUID().uuidString)
    })
    #expect(store.retainsRecurrentCheckpoints(.default))
    let next = store.begin(partition: .default)
    let schedule = NativePromptSchedule.forModel(model, tokens: second.count, prefill: Self.prefill)
    let prefix = try #require(store.take(admission: next, key: "lfm25", prompt: second, schedule: schedule),
      "the shared prefix must resume at a recorded convolution checkpoint")
    print("ROW2015 reuse: prefix=\(prefix.tokens)/\(second.count) checkpoints=\(prefix.recurrent.map(\.position)) cached=\(store.lastReusedTokens)")
    #expect(prefix.tokens > 0 && prefix.tokens <= 620)
    #expect(!prefix.recurrent.isEmpty)
    let warm = try Self.turn(model, prompt: second, reused: prefix)
    print("ROW2015 reuse: cold emitted=\(cold.tokens) forwarded=\(cold.forwarded); warm emitted=\(warm.tokens) forwarded=\(warm.forwarded)")
    #expect(warm.forwarded < cold.forwarded, "the warm turn must forward fewer prompt tokens")
    #expect(warm.row == cold.row, "the resumed raw row must equal the cold row bit for bit")
    #expect(warm.tokens == cold.tokens, "the resumed reply must equal the cold reply")
  }
}
