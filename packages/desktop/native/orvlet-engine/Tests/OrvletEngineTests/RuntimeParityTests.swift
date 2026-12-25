// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import Testing
@testable import OrvletEngine

/// Token utilities, rerank, the Responses API, presets, draft checks and the benchmark receipt without
/// a model (specs/orvlet-engine-runtime-parity.md).
private struct UtilityFake: LocalModelResponding, LocalTokenUtilityResponding, LocalEmbeddingResponding {
  var embedder: String? = "fixture-encoder"
  var vectors: [String: [Double]] = [:]
  func modelIdentifiers() async -> [String] { ["fixture-model"] }
  func complete(model: String, messages: [LocalChatMessage], maxTokens: Int?, temperature: Double?) async throws -> LocalChatCompletion {
    LocalChatCompletion(text: "ok", promptTokens: 3, outputTokens: 1)
  }
  func stream(model: String, messages: [LocalChatMessage], maxTokens: Int?, temperature: Double?) async throws -> LocalModelStream {
    throw CoreFailure(code: "unavailable_capability", message: "no streaming")
  }
  // A request with tools gets one call to the first enabled tool; otherwise text.
  func answer(_ request: LocalInferenceRequest) -> LocalChatCompletion {
    if let tool = request.enabledTools.first {
      return LocalChatCompletion(text: "", promptTokens: 12, outputTokens: 5, finishReason: "tool_calls",
        toolCalls: [.init(id: "call_1", name: tool.name, arguments: #"{"city":"Paris"}"#)], cachedPromptTokens: 4)
    }
    let limited = request.maxTokens == 2
    return LocalChatCompletion(text: limited ? "Hel" : "Hello there", promptTokens: 10, outputTokens: limited ? 2 : 3,
      finishReason: limited ? "length" : "stop", cachedPromptTokens: 4)
  }
  func complete(model: String, request: LocalInferenceRequest) async throws -> LocalChatCompletion { answer(request) }
  func stream(model: String, request: LocalInferenceRequest) async throws -> LocalModelStream {
    let completion = answer(request)
    let (events, continuation) = AsyncThrowingStream<LocalModelStreamEvent, Error>.makeStream()
    if !completion.text.isEmpty {
      continuation.yield(.text(String(completion.text.prefix(3))))
      continuation.yield(.text(String(completion.text.dropFirst(3))))
    }
    for call in completion.toolCalls { continuation.yield(.toolCall(call)) }
    continuation.yield(.completion(completion))
    continuation.finish()
    return LocalModelStream(events: events)
  }
  func tokenize(model: String?, content: String, addSpecial: Bool, parseSpecial: Bool, pieces: Bool) async throws
    -> (model: String, ids: [Int], pieces: [NativeTokenPiece]?) {
    let ids = content.unicodeScalars.map { Int($0.value) } + (addSpecial ? [1] : [])
    return (model ?? "fixture-model", ids, pieces ? ids.map { NativeTokenPiece(id: $0, bytes: $0 == 1 ? [0xFF] : Array(String(UnicodeScalar($0)!).utf8)) } : nil)
  }
  func detokenize(model: String?, tokens: [Int]) async throws -> (model: String, content: String) {
    (model ?? "fixture-model", String(String.UnicodeScalarView(tokens.compactMap { UnicodeScalar($0) })))
  }
  func renderPrompt(model: String?, request: LocalInferenceRequest) async throws -> (model: String, prompt: String, tokens: Int) {
    let prompt = request.messages.map { "<\($0.role.rawValue)>\($0.content)" }.joined() + (request.policyInstruction ?? "")
    return (model ?? "fixture-model", prompt, prompt.count + request.enabledTools.count * 100)
  }
  func countChatInputTokens(model: String?, request: LocalInferenceRequest) async throws -> (model: String, tokens: Int, contextSize: Int) {
    let rendered = try await renderPrompt(model: model, request: request)
    return (rendered.model, rendered.tokens, 32_768)
  }
  func configuredEmbeddingModel() async -> String? { embedder }
  func embeddingModelIdentifiers() async -> [String] { embedder.map { [$0] } ?? [] }
  func embed(model: String, inputs: [String]) async throws -> (LocalEmbeddingCompletion, LocalEmbeddingDescriptor) {
    (LocalEmbeddingCompletion(model: model, vectors: inputs.map { vectors[$0] ?? [0, 0, 1] }, promptTokens: inputs.count * 2),
      LocalEmbeddingDescriptor(id: model, label: model, dimensions: 3))
  }
}

@Suite(.serialized) struct RuntimeParityTests {
  static let token = String(repeating: "7", count: 64)

  private func serve(_ fake: UtilityFake = UtilityFake(), _ body: (UInt16) async throws -> Void) async throws {
    let server = LocalModelServer(responder: fake, port: 0, accessToken: Self.token, embeddingResponder: fake)
    try server.start()
    defer { try? server.stop() }
    try await body(UInt16(try #require(server.endpoint?.port)))
  }

  private func post(_ port: UInt16, _ path: String, _ object: Any, method: String = "POST") async throws -> (status: Int, json: [String: Any], text: String) {
    let reply = try await http(port, method, path: path, token: Self.token,
      body: method == "GET" ? nil : try JSONSerialization.data(withJSONObject: object), contentType: "application/json")
    let text = String(decoding: reply.body, as: UTF8.self)
    return (reply.status, (try? JSONSerialization.jsonObject(with: reply.body) as? [String: Any]) ?? [:], text)
  }

  // MARK: Token utilities

  @Test func tokenizeDetokenizeApplyTemplateAndCountTokens() async throws {
    try await serve { port in
      var reply = try await post(port, "/tokenize", ["content": "ab", "add_special": true])
      #expect(reply.status == 200)
      #expect(reply.json["tokens"] as? [Int] == [97, 98, 1])
      reply = try await post(port, "/tokenize", ["content": "a", "add_special": true, "with_pieces": true])
      let pieces = try #require(reply.json["tokens"] as? [[String: Any]])
      #expect(pieces.first?["piece"] as? String == "a")
      #expect(pieces.last?["piece"] as? [Int] == [255], "a piece that is not valid UTF-8 is its bytes")
      reply = try await post(port, "/v1/detokenize", ["tokens": [104, 105]])
      #expect(reply.json["content"] as? String == "hi")
      #expect(try await post(port, "/detokenize", ["tokens": [-1]]).status == 400)
      #expect(try await post(port, "/detokenize", ["tokens": [1.5]]).status == 400)
      #expect(try await post(port, "/tokenize", ["content": "x", "extra": true]).status == 400, "unknown fields are refused")
      #expect(try await post(port, "/tokenize", [:], method: "GET").status == 405)
      reply = try await post(port, "/apply-template", ["messages": [["role": "user", "content": "hi"]]])
      #expect(reply.json["prompt"] as? String == "<user>hi")
      #expect(reply.json["tokens"] as? Int == 8)
      reply = try await post(port, "/v1/token_count", ["model": "fixture-model",
        "messages": [["role": "user", "content": "hi"]]])
      #expect(reply.status == 200)
      #expect(reply.json["token_count"] as? Int == 8)
      #expect(reply.json["context_size"] as? Int == 32_768)
      #expect(reply.json["available_response_tokens"] as? Int == 32_760)
      #expect(reply.json["model"] as? String == "fixture-model")
      #expect(reply.json["prompt"] == nil, "token_count omits the rendered prompt string")
      reply = try await post(port, "/v1/messages/count_tokens", ["model": "fixture-model", "system": "be brief",
        "messages": [["role": "user", "content": "hi"]]])
      #expect(reply.status == 200)
      #expect(reply.json["input_tokens"] as? Int == "<system>be brief<user>hi".count)
      reply = try await post(port, "/v1/messages/count_tokens", ["messages": [["role": "user", "content": [["type": "image"]]]]])
      #expect(reply.status == 400)
      #expect((reply.json["error"] as? [String: Any])?["type"] as? String == "invalid_request_error")
      #expect(reply.json["type"] as? String == "error", "count_tokens answers in the Anthropic error shape")
      reply = try await post(port, "/v1/responses/input_tokens", ["model": "fixture-model", "instructions": "be brief", "input": "hi"])
      #expect(reply.status == 200)
      #expect(reply.json["object"] as? String == "response.input_tokens")
      #expect(reply.json["input_tokens"] as? Int == "<system>be brief<user>hi".count)
      #expect(try await post(port, "/v1/responses/input_tokens", ["input": "hi", "previous_response_id": "r"]).status == 400)
    }
  }

  // MARK: Rerank

  @Test func rerankOrdersByCosineAndHonorsTopNAndDocuments() async throws {
    var fake = UtilityFake()
    fake.vectors = ["query": [1, 0, 0], "close": [0.9, 0.1, 0], "far": [0, 1, 0], "middle": [0.5, 0.5, 0]]
    try await serve(fake) { port in
      let reply = try await post(port, "/v1/rerank", ["query": "query", "documents": ["far", ["text": "close"], "middle"],
        "top_n": 2, "return_documents": true])
      #expect(reply.status == 200)
      #expect(reply.json["scoring"] as? String == "bi-encoder-cosine")
      let results = try #require(reply.json["results"] as? [[String: Any]])
      #expect(results.map { $0["index"] as? Int } == [1, 2])
      #expect((results[0]["document"] as? [String: Any])?["text"] as? String == "close")
      #expect(((results[0]["relevance_score"] as? Double) ?? 0) > ((results[1]["relevance_score"] as? Double) ?? 1))
      #expect(try await post(port, "/rerank", ["query": "q", "documents": [String]()]).status == 400)
      let embedded = try await http(port, "POST", path: "/embedding", token: Self.token,
        body: try JSONSerialization.data(withJSONObject: ["content": ["close", "far"]]), contentType: "application/json")
      let items = try #require(try JSONSerialization.jsonObject(with: embedded.body) as? [[String: Any]])
      #expect(items.map { $0["index"] as? Int } == [0, 1])
      #expect(items.last?["embedding"] as? [Double] == [0, 1, 0])
      #expect(try await post(port, "/reranking", ["model": "other", "query": "q", "documents": ["a"]]).status == 404)
    }
    var none = UtilityFake()
    none.embedder = nil
    try await serve(none) { port in
      let reply = try await post(port, "/v1/rerank", ["query": "q", "documents": ["a"]])
      #expect(reply.status == 400)
      #expect(reply.text.contains("Use for embeddings"))
    }
    #expect(EngineUtilityAPI.scores(query: [1, 0], documents: [[0, 0]]) == [0], "a zero vector scores zero, not NaN")
  }

  // MARK: Responses API

  @Test func responsesTranslationMapsItemsAndRefusesWhatItCannotHonor() throws {
    let translated = try ResponsesAPI.translate([
      "model": "m", "instructions": "be brief", "max_output_tokens": 50, "store": false,
      "input": [
        ["role": "user", "content": [["type": "input_text", "text": "weather?"]]],
        ["type": "message", "role": "assistant", "content": [["type": "output_text", "text": "Checking."]]],
        ["type": "function_call", "call_id": "c1", "name": "weather", "arguments": #"{"city":"Paris"}"#],
        ["type": "function_call", "call_id": "c2", "name": "weather", "arguments": #"{"city":"Rome"}"#],
        ["type": "function_call_output", "call_id": "c1", "output": "sunny"],
        ["type": "function_call_output", "call_id": "c2", "output": [["type": "input_text", "text": "rain"]]],
      ],
      "tools": [["type": "function", "name": "weather", "parameters": ["type": "object", "properties": [:]]]],
      "tool_choice": ["type": "function", "name": "weather"],
      "text": ["format": ["type": "json_schema", "name": "x", "schema": ["type": "object"]]],
    ])
    let messages = try #require(translated.body["messages"] as? [[String: Any]])
    #expect(messages.map { $0["role"] as? String } == ["system", "user", "assistant", "tool", "tool"])
    #expect((messages[2]["tool_calls"] as? [Any])?.count == 2, "consecutive calls join the assistant turn")
    #expect(messages[4]["content"] as? String == "rain")
    #expect(translated.body["max_tokens"] as? Int == 50)
    #expect(((translated.body["response_format"] as? [String: Any])?["json_schema"] as? [String: Any])?["name"] as? String == "x")
    #expect(((translated.body["tool_choice"] as? [String: Any])?["function"] as? [String: Any])?["name"] as? String == "weather")
    #expect(!translated.stream)
    for refused: [String: Any] in [
      ["input": "hi", "previous_response_id": "resp_1"],
      ["input": "hi", "tools": [["type": "web_search"]]],
      ["input": [["role": "user", "content": [["type": "input_file", "file_url": "x"]]]]],
      ["input": "hi", "reasoning": ["effort": "extreme"]],
      ["input": "hi", "truncation": "auto"],
      ["input": "hi", "unknown": 1],
      ["input": "hi", "background": true, "stream": true],
      ["input": "hi", "background": true, "store": false],
      ["input": "hi", "background": "yes"],
      ["input": [Any]()],
      ["input": "hi", "include": ["file_search_call.results"]],
      ["input": "hi", "include": ["reasoning.encrypted_content", "message.output_text.logprobs"]],
      ["input": "hi", "client_metadata": ["n": 1]],
      ["input": "hi", "client_metadata": "x"],
    ] {
      #expect(throws: LocalAPIInputError.self) { _ = try ResponsesAPI.translate(refused) }
    }
    let highReasoning = try ResponsesAPI.translate(["input": "hi", "reasoning": ["effort": "high"]])
    #expect(highReasoning.body["reasoning_effort"] as? String == "high")
    #expect(highReasoning.body["thinking_budget"] as? Int == 2048)
    #expect((highReasoning.body["chat_template_kwargs"] as? [String: Bool])?["enable_thinking"] == true)
    // Row 2263: an input_image data URL in a user message is accepted at translate time and becomes
    // the OpenAI chat image_url part the vision parser embeds (the data-URL check is in the request
    // parser, not here). A remote or malformed URL is refused when the request is built.
    let imageTranslated = try ResponsesAPI.translate([
      "input": [["role": "user", "content": [["type": "input_text", "text": "what is this?"],
        ["type": "input_image", "image_url": "data:image/png;base64,AAAA"]]]],
    ])
    let imageMessages = try #require(imageTranslated.body["messages"] as? [[String: Any]])
    let imageParts = try #require(imageMessages.first?["content"] as? [[String: Any]])
    #expect(imageParts.contains { ($0["type"] as? String) == "image_url" })
    #expect(try ResponsesAPI.translate([
      "input": [["role": "user", "content": [["type": "input_image", "image_url": "https://example.com/a.png"]]]],
    ]).body["messages"] != nil, "a remote URL translates; the parser refuses to fetch it")
    #expect(try ResponsesAPI.translate(["input": "hi", "reasoning": ["effort": "minimal"], "background": false]).body["messages"] != nil)
    // Durable background Responses (row 1499): background: true translates and is carried through.
    #expect(try ResponsesAPI.translate(["input": "hi", "background": true]).background)
    // Codex's per-turn fields (row 470): client identification and the reasoning items it asks for
    // (the engine returns none) are accepted, and the identification is not echoed.
    let codex = try ResponsesAPI.translate([
      "input": "hi", "store": false, "include": ["reasoning.encrypted_content"],
      "client_metadata": ["session_id": "s", "x-codex-installation-id": "i", "x-codex-turn-metadata": #"{"turn":1}"#],
    ])
    #expect(codex.body["messages"] != nil)
    #expect(codex.echo["client_metadata"] == nil)
    #expect(codex.body["client_metadata"] == nil)
  }

  @Test func responsesAnswersTextAndFunctionCallsStreamedAndNot() async throws {
    try await serve { port in
      var reply = try await post(port, "/v1/responses", ["model": "fixture-model", "input": "hi", "metadata": ["k": "v"]])
      #expect(reply.status == 200)
      #expect(reply.json["object"] as? String == "response")
      #expect(reply.json["status"] as? String == "completed")
      #expect(reply.json["output_text"] as? String == "Hello there")
      #expect((reply.json["metadata"] as? [String: String]) == ["k": "v"])
      let usage = try #require(reply.json["usage"] as? [String: Any])
      #expect(usage["input_tokens"] as? Int == 10)
      #expect((usage["input_tokens_details"] as? [String: Any])?["cached_tokens"] as? Int == 4)
      reply = try await post(port, "/v1/responses", ["input": "hi", "max_output_tokens": 2])
      #expect(reply.json["status"] as? String == "incomplete")
      #expect((reply.json["incomplete_details"] as? [String: Any])?["reason"] as? String == "max_output_tokens")
      reply = try await post(port, "/v1/responses", ["input": "weather?", "tool_choice": "required",
        "tools": [["type": "function", "name": "weather", "parameters": ["type": "object", "properties": [:]]]]])
      let output = try #require(reply.json["output"] as? [[String: Any]])
      #expect(output.map { $0["type"] as? String } == ["function_call"])
      #expect(output.first?["call_id"] as? String == "call_1")
      #expect(output.first?["arguments"] as? String == #"{"city":"Paris"}"#)
      #expect(try await post(port, "/v1/responses", ["input": "hi", "previous_response_id": "r"]).status == 400)
      #expect(try await post(port, "/v1/responses", ["model": "nope", "input": "hi"]).status == 404)

      let streamed = try await post(port, "/v1/responses", ["input": "hi", "stream": true])
      let names = streamed.text.split(separator: "\n").filter { $0.hasPrefix("event: ") }.map { String($0.dropFirst(7)) }
      #expect(names == ["response.created", "response.in_progress", "response.output_item.added", "response.content_part.added",
        "response.output_text.delta", "response.output_text.delta", "response.output_text.done", "response.content_part.done",
        "response.output_item.done", "response.completed"])
      #expect(streamed.text.contains(#""sequence_number":9"#))
      let calls = try await post(port, "/v1/responses", ["input": "weather?", "stream": true,
        "tools": [["type": "function", "name": "weather", "parameters": ["type": "object", "properties": [:]]]]])
      let callNames = calls.text.split(separator: "\n").filter { $0.hasPrefix("event: ") }.map { String($0.dropFirst(7)) }
      #expect(callNames == ["response.created", "response.in_progress", "response.output_item.added",
        "response.function_call_arguments.delta", "response.function_call_arguments.done", "response.output_item.done",
        "response.completed"])
    }
  }

  // MARK: Presets

  @Test func presetValidationConflictsAndDefaultsPrecedence() throws {
    var fast = EngineModelPreset(model: "a", alias: "fast")
    fast.temperature = 0.2; fast.maxTokens = 64; fast.kvBits = 8; fast.contextTokens = 8192; fast.keepLoaded = true
    var defaults = EngineModelPreset(model: "a")
    defaults.temperature = 0.9; defaults.topP = 0.5; defaults.idleUnloadSeconds = 60
    var clash = EngineModelPreset(model: "a", alias: "b")
    clash.temperature = 1
    var bad = EngineModelPreset(model: "a", alias: "bad name")
    bad.temperature = 1
    var badRange = EngineModelPreset(model: "a", alias: "hot")
    badRange.temperature = 3
    var draftless = EngineModelPreset(model: "a", alias: "d")
    draftless.draftTokens = 2
    let table = EnginePresetTable([fast, defaults, clash, bad, badRange, draftless, EngineModelPreset(model: "missing", alias: "m"),
      EngineModelPreset(model: "a", alias: "fast")], modelIDs: ["a", "b"])
    #expect(table.aliases.keys.sorted() == ["fast"])
    #expect(table.defaults.keys.sorted() == ["a"])
    #expect(table.errors.count == 6)
    #expect(table.resolve("fast") == ("a", "fast"))
    #expect(table.resolve("a") == ("a", nil))

    var request = LocalInferenceRequest(messages: [.init(role: .user, content: "hi")], tools: [], toolChoice: .none,
      parallelTools: true, maxTokens: nil, temperature: nil)
    var applied = table.applying(model: "a", alias: "fast", to: request)
    #expect(applied.temperature == 0.2, "the alias wins over the model's defaults")
    #expect(applied.maxTokens == 64)
    #expect(applied.sampling.topP == 0.5, "fields the alias leaves out come from the model's defaults")
    request = LocalInferenceRequest(messages: request.messages, tools: [], toolChoice: .none, parallelTools: true,
      maxTokens: 5, temperature: 1.5)
    request.sampling.topP = 0.1
    applied = table.applying(model: "a", alias: "fast", to: request)
    #expect(applied.temperature == 1.5 && applied.maxTokens == 5 && applied.sampling.topP == 0.1, "a request's own value always wins")
    #expect(table.applying(model: "b", alias: nil, to: request) == request)

    let profile = fast.profile
    #expect(profile.kvPrecision == .int8)
    #expect(profile.context == .tokens(8192))
    #expect(profile.draftModel == nil)
    let decoded = try JSONDecoder().decode(EngineOptions.self, from: Data(
      #"{"idleUnloadSeconds":900,"promptReuse":true,"presets":[{"model":"a","alias":"fast","temperature":0.2}]}"#.utf8))
    #expect(decoded.presets?.first?.alias == "fast")
  }

  @Test func loadProfileParsesDraftSettings() throws {
    func params(_ json: String) throws -> EngineControl.Params { try JSONDecoder().decode(EngineControl.Params.self, from: Data(json.utf8)) }
    let profile = try EngineControl.loadProfile(try params(#"{"draftModel":"small","draftTokens":4}"#))
    #expect(profile.draftModel == "small" && profile.draftTokens == 4)
    #expect(throws: CoreFailure.self) { try EngineControl.loadProfile(try params(#"{"draftTokens":4}"#)) }
    #expect(throws: CoreFailure.self) { try EngineControl.loadProfile(try params(#"{"draftModel":"small","draftTokens":9}"#)) }
    #expect(EngineModelHost.needsReload(loadedID: "a", loadedProfile: NativeLoadProfile(), requestedID: "a",
      requested: NativeLoadProfile(draftModel: "small")), "another draft reloads")
  }

  @Test func draftVocabularyCheckComparesVocabularyAndAddedTokens() throws {
    let folder = FileManager.default.temporaryDirectory.appendingPathComponent("orvlet-draft-\(UUID().uuidString)")
    try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: folder) }
    func write(_ name: String, _ object: [String: Any]) throws -> URL {
      let url = folder.appendingPathComponent(name)
      try JSONSerialization.data(withJSONObject: object).write(to: url)
      return url
    }
    let a = try write("a.json", ["model": ["vocab": ["x": 0, "y": 1]], "added_tokens": [["id": 2, "content": "<s>"]], "version": "1"])
    let b = try write("b.json", ["model": ["vocab": ["y": 1, "x": 0]], "added_tokens": [["id": 2, "content": "<s>"]], "version": "2"])
    let c = try write("c.json", ["model": ["vocab": ["x": 0, "z": 1]], "added_tokens": [["id": 2, "content": "<s>"]]])
    let d = try write("d.json", ["model": ["vocab": ["x": 0, "y": 1]], "added_tokens": [["id": 3, "content": "<s>"]]])
    #expect(try NativeDraftModel.sameVocabulary(a, b))
    #expect(try !NativeDraftModel.sameVocabulary(a, c))
    #expect(try !NativeDraftModel.sameVocabulary(a, d))
  }

  // MARK: Benchmark

  @Test func benchmarkArgumentsPromptAndReceipt() throws {
    let parsed = try EngineBenchCommand.parse(["--model", "m", "--runs", "5", "--prompt-tokens", "1024", "--kv-bits", "8",
      "--draft", "d", "--draft-tokens", "2", "--follow-up", "--output", "/tmp/x.json"])
    #expect(parsed.model == "m" && parsed.settings.runs == 5 && parsed.settings.promptTokens == 1024 && parsed.settings.followUp)
    #expect(parsed.kvBits == 8 && parsed.draftModel == "d" && parsed.draftTokens == 2 && parsed.output == "/tmp/x.json")
    #expect(throws: CoreFailure.self) { try EngineBenchCommand.parse(["--runs", "2"]) }
    #expect(throws: CoreFailure.self) { try EngineBenchCommand.parse(["--model", "m", "--runs", "50"]) }
    #expect(throws: CoreFailure.self) { try EngineBenchCommand.parse(["--model", "m", "--bogus"]) }
    #expect(try EngineBenchCommand.parse(["--list"]).list)

    let first = EngineBenchmark.prompt(tokens: 512, nonce: "1"), second = EngineBenchmark.prompt(tokens: 512, nonce: "2")
    #expect(first != second && first.dropFirst(14) == second.dropFirst(14), "only the first line differs")
    #expect(EngineBenchmark.median([3, 1, 2]) == 2)
    #expect(EngineBenchmark.median([4, 1, 2, 3]) == 2.5)
    #expect(EngineBenchmark.median([]) == nil)

    let receipt = EngineBenchmark.Receipt(version: "0.1.0", createdAt: "2026-09-26T12:00:00Z",
      machine: .init(chip: "Apple M5 Max", memoryBytes: 1, osVersion: "27"),
      model: .init(id: "org/model", format: "mlx", weightsBytes: 2, contextTokens: 4096, kvBits: 16, draftModel: nil, draftTokens: nil),
      settings: .init(promptTokens: 512, maxTokens: 128, runs: 1, temperature: 0, followUp: false),
      runs: [.init(promptTokens: 500, cachedTokens: 0, outputTokens: 10, timeToFirstTokenMs: 50, promptTokensPerSecond: 10_000,
        generationTokensPerSecond: 100, durationMs: 150)],
      summary: .init(medianTimeToFirstTokenMs: 50, medianPromptTokensPerSecond: 10_000, medianGenerationTokensPerSecond: 100),
      draftAcceptance: nil)
    let folder = FileManager.default.temporaryDirectory.appendingPathComponent("orvlet-bench-\(UUID().uuidString)")
    defer { try? FileManager.default.removeItem(at: folder) }
    let url = try EngineBenchmark.save(receipt, stateDirectory: folder.path)
    let prefix = "2026-09-26T120000Z-org_model-"
    #expect(url.lastPathComponent.hasPrefix(prefix) && url.lastPathComponent.hasSuffix(".json"))
    let uniqueSuffix = String(url.lastPathComponent.dropFirst(prefix.count).dropLast(".json".count))
    #expect(UUID(uuidString: uniqueSuffix) != nil && uniqueSuffix == uniqueSuffix.lowercased())
    let attributes = try FileManager.default.attributesOfItem(atPath: url.path)
    #expect((attributes[.posixPermissions] as? NSNumber)?.intValue == 0o600)
    let object = try #require(try JSONSerialization.jsonObject(with: Data(contentsOf: url)) as? [String: Any])
    #expect(object["object"] as? String == "orvlet.benchmark")
    #expect(Set(object.keys).isSuperset(of: ["machine", "model", "settings", "runs", "summary", "version", "createdAt"]))
  }
}
