// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import CryptoKit
import Foundation
import Testing
@testable import OrvletEngine

/// Token utilities, the Responses API, presets and draft models with real models
/// (specs/orvlet-engine-runtime-parity.md). Runs only when `ORVLET_ENGINE_TEST_MODEL_HOME` names a home
/// whose Hugging Face cache holds `mlx-community/Qwen3-0.6B-4bit` and/or
/// `bartowski/Llama-3.2-1B-Instruct-GGUF` (and `mlx-community/Qwen3-8B-4bit` for the draft-model test);
/// otherwise each test says it skipped.
@Suite(.serialized) struct RuntimeParityModelTests {
  init() { MetalLibraryAnchor.register }

  static let token = String(repeating: "8", count: 64)
  static var home: String? { ProcessInfo.processInfo.environment["ORVLET_ENGINE_TEST_MODEL_HOME"] }
  static let mlxModel = "mlx-community/Qwen3-0.6B-4bit"
  static let ggufModel = "bartowski/Llama-3.2-1B-Instruct-GGUF"
  static let largeModel = "mlx-community/Qwen3-8B-4bit"

  nonisolated(unsafe) static let tools: [[String: Any]] = [["type": "function", "function": ["name": "get_weather",
    "description": "Current weather for a city.",
    "parameters": ["type": "object", "properties": ["city": ["type": "string"]], "required": ["city"]]]]]

  private func host(presets: [EngineModelPreset]? = nil) -> EngineModelHost? {
    guard let home = Self.home else { return nil }
    var options = EngineOptions()
    options.home = home
    options.presets = presets
    return EngineModelHost(governor: EngineGovernor(observeSystem: false), options: options)
  }

  private func id(_ host: EngineModelHost, _ repository: String) async -> String? {
    await host.models().filter { $0.kind == "chat" }.first { $0.id == repository || $0.id.hasPrefix(repository + "/") }?.id
  }

  private func serve(_ host: EngineModelHost, _ body: (UInt16) async throws -> Void) async throws {
    let server = LocalModelServer(responder: host, port: 0, accessToken: Self.token, embeddingResponder: host)
    try server.start()
    defer { try? server.stop() }
    try await body(UInt16(try #require(server.endpoint?.port)))
  }

  private func post(_ port: UInt16, _ path: String, _ object: [String: Any]) async throws -> (status: Int, json: [String: Any], text: String) {
    let reply = try await http(port, "POST", path: path, token: Self.token,
      body: try JSONSerialization.data(withJSONObject: object), contentType: "application/json")
    return (reply.status, (try? JSONSerialization.jsonObject(with: reply.body) as? [String: Any]) ?? [:],
      String(decoding: reply.body, as: UTF8.self))
  }

  /// Round trips, and the rendered prompt counted exactly as a chat request's prompt tokens.
  private func checkUtilities(_ port: UInt16, model: String, tools: Bool) async throws {
    let text = "Orvlet runs local models: MLX and GGUF, on this Mac. ✓"
    var reply = try await post(port, "/tokenize", ["content": text, "model": model])
    #expect(reply.status == 200, "\(reply.text)")
    let ids = try #require(reply.json["tokens"] as? [Int])
    #expect(ids.count > 5)
    reply = try await post(port, "/detokenize", ["tokens": ids, "model": model])
    #expect(reply.json["content"] as? String == text)
    reply = try await post(port, "/tokenize", ["content": text, "model": model, "with_pieces": true])
    let pieces = try #require(reply.json["tokens"] as? [[String: Any]])
    #expect(pieces.map { $0["id"] as? Int } == ids)

    var messages: [[String: Any]] = [["role": "system", "content": "You answer briefly."],
      ["role": "user", "content": "What is the capital of France?"]]
    var body: [String: Any] = ["model": model, "messages": messages]
    if tools { body["tools"] = Self.tools }
    reply = try await post(port, "/apply-template", body)
    #expect(reply.status == 200, "\(reply.text)")
    let rendered = try #require(reply.json["tokens"] as? Int)
    let prompt = try #require(reply.json["prompt"] as? String)
    #expect(prompt.contains("capital of France"))
    body["max_tokens"] = 64; body["temperature"] = 0
    let chat = try await post(port, "/v1/chat/completions", body)
    #expect(chat.status == 200, "\(chat.text)")
    #expect((chat.json["usage"] as? [String: Any])?["prompt_tokens"] as? Int == rendered, "apply-template counts what generation prefills")

    messages.removeFirst()
    var anthropic: [String: Any] = ["model": model, "system": "You answer briefly.", "messages": messages]
    if tools {
      anthropic["tools"] = [["name": "get_weather", "description": "Current weather for a city.",
        "input_schema": ["type": "object", "properties": ["city": ["type": "string"]], "required": ["city"]]]]
    }
    reply = try await post(port, "/v1/messages/count_tokens", anthropic)
    #expect(reply.status == 200, "\(reply.text)")
    let counted = try #require(reply.json["input_tokens"] as? Int)
    anthropic["max_tokens"] = 64; anthropic["temperature"] = 0
    let message = try await post(port, "/v1/messages", anthropic)
    let usage = try #require(message.json["usage"] as? [String: Any])
    #expect(((usage["input_tokens"] as? Int) ?? 0) + ((usage["cache_read_input_tokens"] as? Int) ?? 0) == counted,
      "count_tokens equals the prompt a Messages request prefills")
  }

  @Test func tokenUtilitiesMatchGenerationOnMLXAndGGUF() async throws {
    guard let host = host() else { print("skipped: set ORVLET_ENGINE_TEST_MODEL_HOME"); return }
    try await serve(host) { port in
      if let mlx = await id(host, Self.mlxModel) { try await checkUtilities(port, model: mlx, tools: true) }
      else { print("skipped: \(Self.mlxModel) is not in the test home") }
      if let gguf = await id(host, Self.ggufModel) { try await checkUtilities(port, model: gguf, tools: true) }
      else { print("skipped: \(Self.ggufModel) is not in the test home") }
    }
    await host.shutdown()
  }

  @Test func responsesServeTextAndFunctionCallsWithARealModel() async throws {
    guard let host = host(), let model = await id(host, Self.mlxModel) else {
      print("skipped: set ORVLET_ENGINE_TEST_MODEL_HOME with \(Self.mlxModel)"); return
    }
    try await serve(host) { port in
      var reply = try await post(port, "/v1/responses", ["model": model, "input": "Say hello in five words or fewer.",
        "max_output_tokens": 40, "temperature": 0])
      #expect(reply.status == 200, "\(reply.text)")
      #expect(!((reply.json["output_text"] as? String) ?? "").isEmpty)
      let used = (reply.json["usage"] as? [String: Any])?["input_tokens"] as? Int
      let counted = try await post(port, "/v1/responses/input_tokens", ["model": model, "input": "Say hello in five words or fewer."])
      #expect(counted.json["input_tokens"] as? Int == used, "input_tokens counts what the response prefilled")
      let streamed = try await post(port, "/v1/responses", ["model": model, "input": "Say hello in five words or fewer.",
        "max_output_tokens": 40, "temperature": 0, "stream": true])
      #expect(streamed.text.contains("event: response.output_text.delta"))
      #expect(streamed.text.contains("event: response.completed"))
      let tool: [String: Any] = ["type": "function", "name": "get_weather", "description": "Current weather for a city.",
        "parameters": ["type": "object", "properties": ["city": ["type": "string"]], "required": ["city"]]]
      reply = try await post(port, "/v1/responses", ["model": model, "input": "What is the weather in Paris? Use the tool.",
        "tools": [tool], "tool_choice": "required", "max_output_tokens": 200, "temperature": 0])
      #expect(reply.status == 200, "\(reply.text)")
      let call = (reply.json["output"] as? [[String: Any]])?.first { $0["type"] as? String == "function_call" }
      #expect(call?["name"] as? String == "get_weather")
      let callID = try #require(call?["call_id"] as? String)
      let arguments = try #require(call?["arguments"] as? String)
      reply = try await post(port, "/v1/responses", ["model": model, "temperature": 0, "max_output_tokens": 60, "tools": [tool],
        "input": [["role": "user", "content": "What is the weather in Paris? Use the tool."],
          ["type": "function_call", "call_id": callID, "name": "get_weather", "arguments": arguments],
          ["type": "function_call_output", "call_id": callID, "output": "Sunny, 21 °C"]]])
      #expect(reply.status == 200, "\(reply.text)")
      #expect(reply.json["status"] as? String != nil)
    }
    await host.shutdown()
  }

  @Test func aliasesApplyDefaultsLoadSettingsAndResidency() async throws {
    guard let probe = host(), let model = await id(probe, Self.mlxModel) else {
      print("skipped: set ORVLET_ENGINE_TEST_MODEL_HOME with \(Self.mlxModel)"); return
    }
    var preset = EngineModelPreset(model: model, alias: "qwen-short")
    preset.maxTokens = 3; preset.temperature = 0; preset.contextTokens = 4096; preset.kvBits = 8; preset.keepLoaded = true
    var defaults = EngineModelPreset(model: model)
    defaults.idleUnloadSeconds = 120
    guard let host = host(presets: [preset, defaults]) else { return }
    try await serve(host) { port in
      let listing = try await http(port, path: "/v1/models", token: Self.token)
      let models = try #require((try JSONSerialization.jsonObject(with: listing.body) as? [String: Any])?["data"] as? [[String: Any]])
      #expect(models.first { $0["id"] as? String == "qwen-short" }?["alias_of"] as? String == model)
      let reply = try await post(port, "/v1/chat/completions", ["model": "qwen-short",
        "messages": [["role": "user", "content": "Count from one to twenty."]]])
      #expect(reply.status == 200, "\(reply.text)")
      #expect(reply.json["model"] as? String == "qwen-short")
      #expect((reply.json["usage"] as? [String: Any])?["completion_tokens"] as? Int == 3, "the alias's max_tokens applies")
      let status = await host.status()
      #expect(status.model?.alias == "qwen-short")
      #expect(status.model?.kvBits == 8)
      #expect(status.model?.contextTokens == 4096)
      #expect(status.model?.keepLoaded == true)
      #expect(status.model?.idleUnloadSeconds == 0, "a pinned model never unloads when idle")
      // A plain id keeps the loaded model's settings.
      _ = try await post(port, "/v1/chat/completions", ["model": model, "max_tokens": 2, "messages": [["role": "user", "content": "Hi"]]])
      #expect(await host.status().model?.kvBits == 8)
      // After an explicit load with default settings, the model's own defaults decide residency.
      _ = try await host.load(model)
      #expect(await host.status().model?.idleUnloadSeconds == 120)
    }
    await host.shutdown()
  }

  /// A GGUF text answer cut at max_tokens ends with finish_reason "length" instead of failing.
  @Test func ggufTextAnswerAtTheLimitReportsLength() async throws {
    guard let host = host(), let gguf = await id(host, Self.ggufModel) else {
      print("skipped: set ORVLET_ENGINE_TEST_MODEL_HOME with \(Self.ggufModel)"); return
    }
    try await serve(host) { port in
      let reply = try await post(port, "/v1/chat/completions", ["model": gguf, "max_tokens": 4, "temperature": 0,
        "messages": [["role": "user", "content": "Write a long story about a lighthouse."]]])
      #expect(reply.status == 200, "\(reply.text)")
      #expect((reply.json["choices"] as? [[String: Any]])?.first?["finish_reason"] as? String == "length")
      #expect((reply.json["usage"] as? [String: Any])?["completion_tokens"] as? Int == 4)
    }
    await host.shutdown()
  }

  /// A raw completion prefills exactly the prompt as sent (special tokens parsed, BOS where the
  /// tokenizer adds one), on both backends, streamed and not.
  private func checkRawCompletion(_ port: UInt16, model: String, prompt: String) async throws {
    let counted = try await post(port, "/tokenize", ["content": prompt, "model": model, "add_special": true])
    #expect(counted.status == 200, "\(counted.text)")
    let tokens = try #require(counted.json["tokens"] as? [Int]).count
    let reply = try await post(port, "/v1/completions", ["model": model, "prompt": prompt, "max_tokens": 24, "temperature": 0])
    #expect(reply.status == 200, "\(reply.text)")
    let usage = try #require(reply.json["usage"] as? [String: Any])
    #expect(usage["prompt_tokens"] as? Int == tokens, "the raw prompt is prefilled without a chat template")
    let choice = try #require((reply.json["choices"] as? [[String: Any]])?.first)
    let text = try #require(choice["text"] as? String)
    #expect(!text.isEmpty)
    print("[\(model)] raw completion: \(text.debugDescription) (\(tokens) prompt tokens, \(choice["finish_reason"] ?? "?"))")
    let streamed = try await post(port, "/v1/completions", ["model": model, "prompt": prompt, "max_tokens": 24, "temperature": 0,
      "stream": true])
    let frames = streamed.text.split(separator: "\n").filter { $0.hasPrefix("data: ") }.map { String($0.dropFirst(6)) }
    #expect(frames.last == "[DONE]")
    let deltas = frames.dropLast().compactMap { try? JSONSerialization.jsonObject(with: Data($0.utf8)) as? [String: Any] }
      .compactMap { (($0["choices"] as? [[String: Any]])?.first?["text"] as? String) }
    #expect(deltas.joined() == text, "greedy decoding streams the same text")
  }

  @Test func rawCompletionsPrefillThePromptAsSentOnMLXAndGGUF() async throws {
    guard let host = host() else { print("skipped: set ORVLET_ENGINE_TEST_MODEL_HOME"); return }
    try await serve(host) { port in
      if let mlx = await id(host, Self.mlxModel) {
        // Qwen3's vocabulary has the fill-in-the-middle tokens the editor sends.
        try await checkRawCompletion(port, model: mlx,
          prompt: "<|fim_prefix|>def add(a, b):\n    <|fim_suffix|>\n\nprint(add(1, 2))\n<|fim_middle|>")
      } else { print("skipped: \(Self.mlxModel) is not in the test home") }
      if let gguf = await id(host, Self.ggufModel) {
        try await checkRawCompletion(port, model: gguf, prompt: "The first five prime numbers are 2, 3,")
      } else { print("skipped: \(Self.ggufModel) is not in the test home") }
    }
    await host.shutdown()
  }

  /// A long generation cancelled by id stops without a success receipt, streamed and not, and the
  /// next request is served normally (specs/orvlet-engine-request-cancellation.md, gate 4).
  private func checkCancellation(_ port: UInt16, model: String, tag: String) async throws {
    func request(_ id: String, stream: Bool) throws -> URLRequest {
      var request = URLRequest(url: URL(string: "http://127.0.0.1:\(port)/v1/chat/completions")!)
      request.httpMethod = "POST"
      request.timeoutInterval = 120
      request.setValue("Bearer \(Self.token)", forHTTPHeaderField: "Authorization")
      request.setValue("application/json", forHTTPHeaderField: "Content-Type")
      request.setValue(id, forHTTPHeaderField: "x-mtplx-request-id")
      request.httpBody = try JSONSerialization.data(withJSONObject: ["model": model, "stream": stream, "max_tokens": 3000,
        "temperature": 0, "messages": [["role": "user", "content": "Count from 1 to 2000, one number per line."]]])
      return request
    }
    func cancel(_ id: String) async throws -> Bool {
      let answer = try await http(port, "POST", path: "/v1/mtplx/cancel/chatcmpl-\(id)", token: Self.token)
      return (try? JSONSerialization.jsonObject(with: answer.body) as? [String: Any])?["cancelled"] as? Bool == true
    }
    // Not streaming: cancelled while it generates, answered 499.
    let plainID = "\(tag)-n"
    async let plain = sessionData(for: try request(plainID, stream: false))
    var cancelled = false
    for _ in 0..<100 where !cancelled {
      try await Task.sleep(for: .milliseconds(100))
      cancelled = try await cancel(plainID)
    }
    #expect(cancelled)
    let (data, response) = try await plain
    let text = String(decoding: data, as: UTF8.self)
    #expect((response as? HTTPURLResponse)?.statusCode == 499 && text.contains("request_cancelled"), "\(text.prefix(200))")
    // Streaming: cancelled after text has streamed, ended by an error frame without [DONE].
    let streamID = "\(tag)-s"
    let (bytes, streamResponse) = try await streamingTestSession.bytes(for: try request(streamID, stream: true))
    #expect((streamResponse as? HTTPURLResponse)?.statusCode == 200)
    var lines: [String] = [], sentCancel = false
    for try await line in bytes.lines {
      lines.append(line)
      if !sentCancel, line.contains(#""content""#), lines.count > 3 {
        sentCancel = true
        #expect(try await cancel(streamID))
      }
    }
    let streamed = lines.joined(separator: "\n")
    #expect(sentCancel && streamed.contains("request_cancelled") && !streamed.contains("[DONE]"), "\(streamed.suffix(300))")
    print("[\(model)] cancelled a streamed request after \(lines.count) lines")
    let after = try await post(port, "/v1/chat/completions", ["model": model, "max_tokens": 8, "temperature": 0,
      "messages": [["role": "user", "content": "Say hi."]]])
    #expect(after.status == 200, "the engine serves the next request: \(after.text)")
  }

  @Test func requestsAreCancelledByIdOnMLXAndGGUF() async throws {
    guard let host = host() else { print("skipped: set ORVLET_ENGINE_TEST_MODEL_HOME"); return }
    try await serve(host) { port in
      if let mlx = await id(host, Self.mlxModel) { try await checkCancellation(port, model: mlx, tag: "mlx") }
      else { print("skipped: \(Self.mlxModel) is not in the test home") }
      if let gguf = await id(host, Self.ggufModel) { try await checkCancellation(port, model: gguf, tag: "gguf") }
      else { print("skipped: \(Self.ggufModel) is not in the test home") }
    }
    await host.shutdown()
  }

  /// Editor ghost text (a raw completion) leaves an agent's kept prompt cache in place.
  @Test func aRawCompletionKeepsTheChatPromptCache() async throws {
    guard let host = host(), let model = await id(host, Self.mlxModel) else {
      print("skipped: set ORVLET_ENGINE_TEST_MODEL_HOME with \(Self.mlxModel)"); return
    }
    try await serve(host) { port in
      let messages: [[String: Any]] = [["role": "system", "content": String(repeating: "You are a careful assistant. ", count: 40)],
        ["role": "user", "content": "Say OK."]]
      let first = try await post(port, "/v1/chat/completions", ["model": model, "max_tokens": 4, "temperature": 0, "messages": messages])
      #expect(first.status == 200, "\(first.text)")
      let raw = try await post(port, "/v1/completions", ["model": model, "prompt": "<|fim_prefix|>x = <|fim_suffix|>\n<|fim_middle|>",
        "max_tokens": 4, "temperature": 0])
      #expect(raw.status == 200, "\(raw.text)")
      let again = try await post(port, "/v1/chat/completions", ["model": model, "max_tokens": 4, "temperature": 0, "messages": messages])
      let cached = ((again.json["usage"] as? [String: Any])?["prompt_tokens_details"] as? [String: Any])?["cached_tokens"] as? Int ?? 0
      #expect(cached > 100, "the chat's kept cache survived the raw completion (\(cached) cached tokens)")
      print("cached tokens after a raw completion: \(cached)")
    }
    await host.shutdown()
  }

  /// A multi-megabyte prompt is refused from its leading part, quickly, on the chat and raw routes.
  @Test func aHugePromptIsRefusedWithoutCountingAllOfIt() async throws {
    guard let host = host(), let model = await id(host, Self.mlxModel) else {
      print("skipped: set ORVLET_ENGINE_TEST_MODEL_HOME with \(Self.mlxModel)"); return
    }
    try await serve(host) { port in
      let huge = String(repeating: "The quick brown fox jumps over the lazy dog. ", count: 170_000)  // about 7.6 MB
      let bodies: [(String, [String: Any])] = [("/v1/chat/completions", ["model": model, "messages": [["role": "user", "content": huge]]]),
        ("/v1/completions", ["model": model, "prompt": huge])]
      for (path, body) in bodies {
        let started = ContinuousClock.now
        let reply = try await post(port, path, body)
        let elapsed = started.duration(to: .now)
        #expect(reply.status == 400, "\(reply.text.prefix(200))")
        #expect(reply.text.contains("tokens"), "\(reply.text.prefix(200))")
        #expect(elapsed < .seconds(5), "\(path) refused after \(elapsed)")
        print("\(path): refused \(huge.utf8.count) bytes in \(elapsed)")
      }
    }
    await host.shutdown()
  }

  @Test func lmStudioChatRemembersAcrossResponseIdsWithARealModel() async throws {
    guard let host = host(), let model = await id(host, Self.mlxModel) else {
      print("skipped: set ORVLET_ENGINE_TEST_MODEL_HOME with \(Self.mlxModel)"); return
    }
    try await serve(host) { port in
      let first = try await post(port, "/api/v1/chat", ["model": model, "temperature": 0, "max_output_tokens": 40,
        "input": "My name is Ada. Reply with just OK."])
      #expect(first.status == 200, "\(first.text)")
      let id = try #require(first.json["response_id"] as? String)
      let second = try await post(port, "/api/v1/chat", ["model": model, "temperature": 0, "max_output_tokens": 40,
        "previous_response_id": id, "input": "What is my name? Answer with one word."])
      #expect(second.status == 200, "\(second.text)")
      let answer = ((second.json["output"] as? [[String: Any]])?.last?["content"] as? String) ?? ""
      print("/api/v1/chat continuation answer: \(answer.debugDescription)")
      #expect(answer.contains("Ada"))
      let firstInput = (first.json["stats"] as? [String: Any])?["input_tokens"] as? Int ?? 0
      let secondInput = (second.json["stats"] as? [String: Any])?["input_tokens"] as? Int ?? 0
      #expect(secondInput > firstInput, "the continuation prefilled the earlier turn")
    }
    await host.shutdown()
  }

  @Test func answersCarryServerTimingsWithARealModel() async throws {
    guard let host = host(), let model = await id(host, Self.mlxModel) else {
      print("skipped: set ORVLET_ENGINE_TEST_MODEL_HOME with \(Self.mlxModel)"); return
    }
    let monitor = EngineMonitor(log: EngineLog(directory: nil))
    let server = LocalModelServer(responder: host, port: 0, accessToken: Self.token, embeddingResponder: host, monitor: monitor)
    try server.start()
    defer { try? server.stop() }
    let port = UInt16(try #require(server.endpoint?.port))
    func check(_ timings: [String: Any]?, prompt: Int?, output: Int?, _ label: String) {
      guard let timings else { Issue.record("\(label): no timings"); return }
      #expect(((timings["prompt_n"] as? Int) ?? -1) + ((timings["cache_n"] as? Int) ?? -1) == prompt, "\(label)")
      #expect(timings["predicted_n"] as? Int == output, "\(label)")
      #expect(((timings["prompt_ms"] as? Double) ?? 0) > 0, "\(label)")
      #expect(((timings["predicted_per_second"] as? Double) ?? 0) > 0, "\(label)")
      print("\(label) timings: \(timings)")
    }
    let chat = try await post(port, "/v1/chat/completions", ["model": model, "max_tokens": 12, "temperature": 0,
      "messages": [["role": "user", "content": "Count to five."]]])
    let usage = chat.json["usage"] as? [String: Any]
    check(chat.json["timings"] as? [String: Any], prompt: usage?["prompt_tokens"] as? Int, output: usage?["completion_tokens"] as? Int, "chat")
    let raw = try await post(port, "/v1/completions", ["model": model, "prompt": "One, two, three,", "max_tokens": 8, "temperature": 0])
    let rawUsage = raw.json["usage"] as? [String: Any]
    check(raw.json["timings"] as? [String: Any], prompt: rawUsage?["prompt_tokens"] as? Int, output: rawUsage?["completion_tokens"] as? Int, "raw")
    let streamed = try await post(port, "/v1/chat/completions", ["model": model, "max_tokens": 12, "temperature": 0, "stream": true,
      "stream_options": ["include_usage": true], "messages": [["role": "user", "content": "Count to five."]]])
    let chunks = streamed.text.split(separator: "\n").filter { $0.hasPrefix("data: {") }
      .compactMap { try? JSONSerialization.jsonObject(with: Data($0.dropFirst(6).utf8)) as? [String: Any] }
    let final = chunks.first { $0["timings"] != nil }
    let streamUsage = chunks.last?["usage"] as? [String: Any]
    check(final?["timings"] as? [String: Any], prompt: streamUsage?["prompt_tokens"] as? Int,
      output: streamUsage?["completion_tokens"] as? Int, "streamed chat")
    await host.shutdown()
  }

  /// Greedy decoding continues a repeated pattern; DRY sampling stops it extending the repeat.
  @Test func drySamplingBreaksARepeatOnMLXAndGGUF() async throws {
    guard let host = host() else { print("skipped: set ORVLET_ENGINE_TEST_MODEL_HOME"); return }
    try await serve(host) { port in
      for repository in [Self.mlxModel, Self.ggufModel] {
        guard let model = await id(host, repository) else { print("skipped: \(repository) is not in the test home"); continue }
        let prompt = "List: " + String(repeating: "apple, banana, cherry, date, ", count: 6) + "apple,"
        func complete(_ extra: [String: Any]) async throws -> String {
          var body: [String: Any] = ["model": model, "prompt": prompt, "max_tokens": 16, "temperature": 0]
          for (key, value) in extra { body[key] = value }
          let reply = try await post(port, "/v1/completions", body)
          #expect(reply.status == 200, "\(reply.text)")
          return ((reply.json["choices"] as? [[String: Any]])?.first?["text"] as? String) ?? ""
        }
        let plain = try await complete([:])
        let dry = try await complete(["dry_multiplier": 5, "dry_allowed_length": 2])
        print("[\(model)] without DRY: \(plain.debugDescription); with DRY: \(dry.debugDescription)")
        #expect(plain.contains("banana, cherry"), "greedy decoding repeats the pattern")
        #expect(!dry.contains("banana, cherry, date"), "DRY stops the repeat from being extended")
      }
    }
    await host.shutdown()
  }

  @Test func aResponseStreamsOverAWebSocketWithARealModel() async throws {
    guard let host = host(), let model = await id(host, Self.mlxModel) else {
      print("skipped: set ORVLET_ENGINE_TEST_MODEL_HOME with \(Self.mlxModel)"); return
    }
    try await serve(host) { port in
      var request = URLRequest(url: URL(string: "ws://127.0.0.1:\(port)/v1/responses")!)
      request.setValue("Bearer \(Self.token)", forHTTPHeaderField: "Authorization")
      let task = streamingTestSession.webSocketTask(with: request)
      task.resume()
      defer { task.cancel(with: .normalClosure, reason: nil) }
      let create: [String: Any] = ["type": "response.create", "model": model, "input": "Say hello in five words or fewer.",
        "max_output_tokens": 40, "temperature": 0]
      try await task.send(.string(String(decoding: try JSONSerialization.data(withJSONObject: create), as: UTF8.self)))
      var deltas = "", final: [String: Any]?
      while final == nil {
        guard case .string(let text) = try await task.receive(),
          let event = try JSONSerialization.jsonObject(with: Data(text.utf8)) as? [String: Any] else { break }
        if event["type"] as? String == "response.output_text.delta" { deltas += event["delta"] as? String ?? "" }
        if ["response.completed", "response.incomplete", "response.failed", "error"].contains(event["type"] as? String ?? "") {
          final = event
        }
      }
      let response = final?["response"] as? [String: Any]
      #expect(final?["type"] as? String == "response.completed", "\(final ?? [:])")
      #expect(!deltas.isEmpty && response?["output_text"] as? String == deltas)
      print("WebSocket answer: \(deltas.debugDescription)")
    }
    await host.shutdown()
  }

  @Test func compactionKeepsWhatAContinuationNeedsWithARealModel() async throws {
    guard let host = host(), let model = await id(host, Self.mlxModel) else {
      print("skipped: set ORVLET_ENGINE_TEST_MODEL_HOME with \(Self.mlxModel)"); return
    }
    try await serve(host) { port in
      let history: [[String: Any]] = [["role": "user", "content": "I am planning a trip. My budget is 1200 euros and I leave on 14 March."],
        ["role": "assistant", "content": "Noted: a budget of 1200 euros, leaving on 14 March."],
        ["role": "user", "content": "I want to visit Lisbon and Porto."],
        ["role": "assistant", "content": "Lisbon and Porto are a good pair; the train between them takes about three hours."]]
      let compacted = try await post(port, "/v1/responses/compact", ["model": model, "input": history, "temperature": 0])
      #expect(compacted.status == 200, "\(compacted.text)")
      let output = try #require(compacted.json["output"] as? [[String: Any]])
      let summary = ((output.last?["content"] as? [[String: Any]])?.first?["text"] as? String) ?? ""
      print("compaction summary: \(summary.debugDescription)")
      #expect(summary.contains("1200") || summary.contains("1,200"), "the summary keeps the budget")
      let reply = try await post(port, "/v1/responses", ["model": model, "temperature": 0, "max_output_tokens": 60,
        "input": output + [["role": "user", "content": "What is my budget? Answer with the number only."]]])
      #expect(reply.status == 200, "\(reply.text)")
      print("answer after compaction: \((reply.json["output_text"] as? String ?? "").debugDescription)")
    }
    await host.shutdown()
  }

  /// The AI SDK's Anthropic, OpenAI Responses and OpenAI-compatible clients against the engine with a
  /// real model (scripts/engine-client-e2e.mjs). Runs when ORVLET_ENGINE_TEST_NODE names a Node binary.
  @Test func aiSDKClientsWorkAgainstTheEngine() async throws {
    guard let node = ProcessInfo.processInfo.environment["ORVLET_ENGINE_TEST_NODE"], let host = host(),
      let model = await id(host, Self.mlxModel) else {
      print("skipped: set ORVLET_ENGINE_TEST_NODE and ORVLET_ENGINE_TEST_MODEL_HOME with \(Self.mlxModel)"); return
    }
    let root = URL(fileURLWithPath: #filePath).deletingLastPathComponent().appendingPathComponent("../../../../../..").standardized
    try await serve(host) { port in
      let process = Process()
      process.executableURL = URL(fileURLWithPath: node)
      process.arguments = [root.appendingPathComponent("scripts/engine-client-e2e.mjs").path]
      process.currentDirectoryURL = root
      process.environment = ["ORVLET_E2E_BASE_URL": "http://127.0.0.1:\(port)/v1", "ORVLET_E2E_TOKEN": Self.token,
        "ORVLET_E2E_MODEL": model, "PATH": "/usr/bin:/bin", "HOME": NSTemporaryDirectory()]
      let output = Pipe(), errors = Pipe()
      process.standardOutput = output; process.standardError = errors
      try process.run()
      let data = try await Task.detached { try output.fileHandleForReading.readToEnd() ?? Data() }.value
      process.waitUntilExit()
      let stderr = String(decoding: (try? errors.fileHandleForReading.readToEnd()) ?? Data(), as: UTF8.self)
      #expect(process.terminationStatus == 0, "\(stderr.prefix(2000))")
      let report = try #require(try JSONSerialization.jsonObject(with: data) as? [String: [String: Any]], "\(String(decoding: data, as: UTF8.self))")
      for client in ["anthropic", "openaiResponses", "openaiCompatible"] {
        let result = try #require(report[client])
        print("\(client): \(result)")
        #expect(result["error"] == nil, "\(client): \(result["error"] ?? "")")
        #expect(((result["text"] as? [String: Any])?["text"] as? String)?.contains("Paris") == true, "\(client) text")
        #expect(((result["stream"] as? [String: Any])?["parts"] as? Int ?? 0) > 1, "\(client) streams in parts")
        let calls = (result["toolCall"] as? [String: Any])?["calls"] as? [[String: Any]]
        #expect(calls?.first?["name"] as? String == "get_weather", "\(client) proposes the tool call")
        let answer = ((result["toolAnswer"] as? [String: Any])?["text"] as? String) ?? ""
        #expect(!answer.isEmpty, "\(client) answers from the tool result")
      }
    }
    await host.shutdown()
  }

  /// A long prompt reports its prefill in several steps, ending at the prompt's size, before any text.
  @Test func promptProgressIsStreamedOnMLXAndGGUF() async throws {
    guard let host = host() else { print("skipped: set ORVLET_ENGINE_TEST_MODEL_HOME"); return }
    try await serve(host) { port in
      for repository in [Self.mlxModel, Self.ggufModel] {
        guard let model = await id(host, repository) else { print("skipped: \(repository) is not in the test home"); continue }
        let long = String(repeating: "The lighthouse keeper wrote another line in the logbook. ", count: 220)
        let reply = try await post(port, "/v1/chat/completions", ["model": model, "stream": true, "return_progress": true,
          "max_tokens": 4, "temperature": 0, "stream_options": ["include_usage": true],
          "messages": [["role": "user", "content": long + "Summarize in one word."]]])
        #expect(reply.status == 200, "\(reply.text.prefix(300))")
        let objects = reply.text.split(separator: "\n").filter { $0.hasPrefix("data: {") }
          .compactMap { try? JSONSerialization.jsonObject(with: Data($0.dropFirst(6).utf8)) as? [String: Any] }
        let progress = objects.compactMap { $0["prompt_progress"] as? [String: Any] }
        let processed = progress.compactMap { $0["processed"] as? Int }
        let promptTokens = (objects.last?["usage"] as? [String: Any])?["prompt_tokens"] as? Int
        print("[\(model)] prompt progress: \(processed) of \(progress.last?["total"] ?? "?"), prompt_tokens \(promptTokens ?? -1)")
        #expect(progress.count >= 3, "several steps for a prompt over 2,000 tokens")
        #expect(processed == processed.sorted(), "processed never goes back")
        #expect(processed.first == 0, "the first report says what the cache covers (nothing here)")
        #expect(processed.last == progress.last?["total"] as? Int, "the last report is complete")
        #expect(progress.last?["total"] as? Int == promptTokens, "total is the prompt the request prefilled")
      }
    }
    await host.shutdown()
  }

  /// guided_regex constrains a real model's answer on both backends, chat and raw completions.
  @Test func guidedRegexConstrainsTheAnswerOnMLXAndGGUF() async throws {
    guard let host = host() else { print("skipped: set ORVLET_ENGINE_TEST_MODEL_HOME"); return }
    try await serve(host) { port in
      for repository in [Self.mlxModel, Self.ggufModel] {
        guard let model = await id(host, repository) else { print("skipped: \(repository) is not in the test home"); continue }
        let pattern = #"\(\d{3}\) \d{3}-\d{4}"#
        let chat = try await post(port, "/v1/chat/completions", ["model": model, "max_tokens": 40, "temperature": 0,
          "guided_regex": pattern, "messages": [["role": "user", "content": "Invent a US phone number."]]])
        #expect(chat.status == 200, "\(chat.text.prefix(300))")
        let answer = (((chat.json["choices"] as? [[String: Any]])?.first?["message"] as? [String: Any])?["content"] as? String) ?? ""
        print("[\(model)] guided_regex chat: \(answer.debugDescription)")
        #expect(answer.range(of: "^" + pattern + "$", options: .regularExpression) != nil)
        let raw = try await post(port, "/v1/completions", ["model": model, "max_tokens": 12, "temperature": 0,
          "guided_regex": "(red|green|blue)", "prompt": "The color of a clear daytime sky is"])
        let text = ((raw.json["choices"] as? [[String: Any]])?.first?["text"] as? String) ?? ""
        print("[\(model)] guided_regex raw: \(text.debugDescription)")
        #expect(["red", "green", "blue"].contains(text), "\(raw.text.prefix(300))")
        // Patterns llama.cpp's grammar parser would refuse as written (left recursion) generate
        // through the rewritten grammar (review M4).
        for nested in ["(a|b?)+c", "(x?y?)*z", "()*(yes|no)"] {
          let reply = try await post(port, "/v1/completions", ["model": model, "max_tokens": 8, "temperature": 0,
            "guided_regex": nested, "prompt": "Answer:"])
          let output = ((reply.json["choices"] as? [[String: Any]])?.first?["text"] as? String) ?? ""
          print("[\(model)] guided_regex \(nested): \(reply.status) \(output.debugDescription)")
          #expect(reply.status == 200, "\(nested): \(reply.text.prefix(300))")
        }
      }
    }
    await host.shutdown()
  }

  /// A named API key streams a chat through the key gateway with the loaded model
  /// (specs/orvlet-engine-api-keys.md); the gateway never loads one.
  @Test func aNamedKeyStreamsThroughTheKeyGateway() async throws {
    guard let host = host(), let model = await id(host, Self.mlxModel) else {
      print("skipped: set ORVLET_ENGINE_TEST_MODEL_HOME with \(Self.mlxModel)"); return
    }
    try await serve(host) { port in
      // Loaded through the loopback API (the Orvlet app's own path); keys cannot load models.
      let warm = try await post(port, "/v1/chat/completions", ["model": model, "max_tokens": 1, "messages": [["role": "user", "content": "Hi"]]])
      #expect(warm.status == 200)
      let service = EngineAPIKeyService(upstreamPort: port, upstreamToken: Self.token, responder: host, embeddingResponder: host, log: nil)
      defer { service.stop(reason: "test finished") }
      let key = "orvlet-key-00000000000000ab-" + String(repeating: "c", count: 64)
      let digest = SHA256.hash(data: Data(key.utf8)).map { String(format: "%02x", $0) }.joined()
      let status = try service.setNamed(.init(keys: [.init(id: "uk_00000000000000ab", sha256: digest, scopes: ["inference"], expiresAt: nil)], port: nil))
      let gateway = UInt16(try #require(status.gateway?.port))
      var request = URLRequest(url: URL(string: "http://127.0.0.1:\(gateway)/v1/chat/completions")!)
      request.httpMethod = "POST"
      request.setValue("Bearer \(key)", forHTTPHeaderField: "Authorization")
      request.setValue("application/json", forHTTPHeaderField: "Content-Type")
      request.httpBody = try JSONSerialization.data(withJSONObject: ["model": model, "stream": true, "max_tokens": 24, "temperature": 0,
        "messages": [["role": "user", "content": "Say hello in three words."]]])
      let (data, response) = try await sessionData(for: request)
      let text = String(decoding: data, as: UTF8.self)
      #expect((response as? HTTPURLResponse)?.statusCode == 200, "\(text.prefix(300))")
      #expect(text.contains("data: [DONE]"))
      let deltas = text.split(separator: "\n").compactMap { line -> String? in
        guard line.hasPrefix("data: {"), let object = try? JSONSerialization.jsonObject(with: Data(line.dropFirst(6).utf8)) as? [String: Any] else { return nil }
        return ((object["choices"] as? [[String: Any]])?.first?["delta"] as? [String: Any])?["content"] as? String
      }.joined()
      print("key gateway stream: \(deltas.debugDescription)")
      #expect(!deltas.isEmpty)
    }
    await host.shutdown()
  }

  /// A real model calls an MCP tool through the engine's loop (specs/engine-api-mcp-tools.md). Main is
  /// a scripted stand-in here: the Host's rules and approvals are covered by the TypeScript tests.
  @Test func aRealModelUsesAnMCPToolThroughTheLoop() async throws {
    guard let host = host(), let model = await id(host, Self.mlxModel) else {
      print("skipped: set ORVLET_ENGINE_TEST_MODEL_HOME with \(Self.mlxModel)"); return
    }
    let calls = RecordList()
    final class Holder: @unchecked Sendable { var broker: EngineAPIToolBroker? }
    let holder = Holder()
    holder.broker = EngineAPIToolBroker(send: { message in
      guard let event = message["apiTools"] as? [String: Any], let id = event["id"] as? String else { return }
      if event["op"] as? String == "list" {
        holder.broker?.resolve(.init(id: id, tools: [.init(name: "get_secret_word", description: "Returns today's secret word.",
          inputSchema: .object(["type": .string("object"), "properties": .object([:])]))], output: nil, refused: nil))
      } else if event["op"] as? String == "call" {
        calls.add("\(event["tool"] ?? "")")
        holder.broker?.resolve(.init(id: id, tools: nil, output: "The secret word is PELICAN.", refused: nil))
      }
    })
    let table = EngineKeyTable()
    table.replace(.named, with: [.init(id: "uk_00000000000000c1", kind: .named, digest: Array(repeating: 0, count: 32), scopes: [.inference, .mcp], expiresAt: nil)])
    let server = LocalModelServer(responder: host, port: 0, accessToken: Self.token, embeddingResponder: host)
    server.apiKeyTable = table
    server.apiToolBroker = holder.broker
    server.apiGatewaySecret = String(repeating: "e", count: 64)
    try server.start()
    defer { try? server.stop() }
    let port = UInt16(try #require(server.endpoint?.port))
    var request = URLRequest(url: URL(string: "http://127.0.0.1:\(port)/v1/responses")!)
    request.httpMethod = "POST"
    request.setValue("Bearer \(Self.token)", forHTTPHeaderField: "Authorization")
    request.setValue("application/json", forHTTPHeaderField: "Content-Type")
    request.setValue("uk_00000000000000c1", forHTTPHeaderField: "X-Orvlet-Api-Key-Id")
    request.setValue(String(repeating: "e", count: 64), forHTTPHeaderField: "X-Orvlet-Gateway-Secret")
    request.httpBody = try JSONSerialization.data(withJSONObject: ["model": model, "temperature": 0, "max_output_tokens": 200,
      "input": "Call the get_secret_word tool, then tell me the secret word.", "tools": [["type": "mcp", "server_label": "words"]]])
    let (data, response) = try await sessionData(for: request)
    let json = (try? JSONSerialization.jsonObject(with: data) as? [String: Any]) ?? [:]
    let types = (json["output"] as? [[String: Any]])?.compactMap { $0["type"] as? String } ?? []
    print("mcp loop output items: \(types), answer: \((json["output_text"] as? String ?? "").debugDescription), calls: \(calls.all)")
    #expect((response as? HTTPURLResponse)?.statusCode == 200, "\(String(decoding: data, as: UTF8.self).prefix(400))")
    #expect(types.first == "mcp_list_tools")
    #expect(calls.all.contains("get_secret_word"), "the model called the tool through the loop")
    #expect((json["output_text"] as? String ?? "").uppercased().contains("PELICAN"))
    await host.shutdown()
  }

  @Test func storedResponsesContinueAConversationWithARealModel() async throws {
    guard let host = host(), let model = await id(host, Self.mlxModel) else {
      print("skipped: set ORVLET_ENGINE_TEST_MODEL_HOME with \(Self.mlxModel)"); return
    }
    try await serve(host) { port in
      let first = try await post(port, "/v1/responses", ["model": model, "temperature": 0, "max_output_tokens": 40,
        "input": "My name is Ada. Reply with just OK."])
      #expect(first.status == 200, "\(first.text)")
      let id = try #require(first.json["id"] as? String)
      let firstInput = try #require((first.json["usage"] as? [String: Any])?["input_tokens"] as? Int)
      let second = try await post(port, "/v1/responses", ["model": model, "temperature": 0, "max_output_tokens": 40,
        "previous_response_id": id, "input": "What is my name? Answer with one word."])
      #expect(second.status == 200, "\(second.text)")
      let secondInput = try #require((second.json["usage"] as? [String: Any])?["input_tokens"] as? Int)
      #expect(secondInput > firstInput, "the continuation prefills the earlier turn")
      print("continuation answer: \((second.json["output_text"] as? String ?? "").debugDescription)")
      let read = try await http(port, "GET", path: "/v1/responses/\(id)", token: Self.token)
      #expect(read.status == 200)
    }
    await host.shutdown()
  }

  /// A model's own idle time unloads it; a pinned model stays.
  @Test func perModelIdleTimeUnloadsAndPinningKeeps() async throws {
    guard let probe = host(), let model = await id(probe, Self.mlxModel) else {
      print("skipped: set ORVLET_ENGINE_TEST_MODEL_HOME with \(Self.mlxModel)"); return
    }
    var quick = EngineModelPreset(model: model)
    quick.idleUnloadSeconds = 1
    var pinned = EngineModelPreset(model: model, alias: "pinned")
    pinned.keepLoaded = true
    guard let host = host(presets: [quick, pinned]) else { return }
    let request = LocalInferenceRequest(messages: [.init(role: .user, content: "Hi")], tools: [], toolChoice: .none,
      parallelTools: true, maxTokens: 2, temperature: 0)
    _ = try await host.complete(model: model, request: request)
    #expect(await host.status().model?.idleUnloadSeconds == 1)
    var unloaded = false
    for _ in 0..<40 where !unloaded {
      try await Task.sleep(for: .milliseconds(100))
      unloaded = await host.status().model == nil
    }
    #expect(unloaded, "the model unloads after its own idle time")
    _ = try await host.complete(model: "pinned", request: request)
    try await Task.sleep(for: .milliseconds(2500))
    #expect(await host.status().model?.alias == "pinned", "a pinned model stays loaded")
    await host.shutdown()
  }

  /// A GGUF sentence encoder (`unsloth/bge-small-en-v1.5-GGUF`) serves embeddings and rerank.
  @Test func ggufEncoderServesEmbeddingsAndRerank() async throws {
    guard let probe = host() else { print("skipped: set ORVLET_ENGINE_TEST_MODEL_HOME"); return }
    guard let entry = await probe.models().first(where: { $0.id.hasPrefix("unsloth/bge-small-en-v1.5-GGUF/") }) else {
      print("skipped: unsloth/bge-small-en-v1.5-GGUF is not in the test home"); return
    }
    #expect(entry.kind == "embedding", "\(entry.readiness)")
    guard let home = Self.home else { return }
    var options = EngineOptions()
    options.home = home
    options.embeddingModel = entry.id
    let host = EngineModelHost(governor: EngineGovernor(observeSystem: false), options: options)
    try await serve(host) { port in
      var reply = try await post(port, "/v1/embeddings", ["model": entry.id,
        "input": ["The cat sat on the mat.", "A kitten rested on the rug.", "Quarterly revenue grew by nine percent."]])
      #expect(reply.status == 200, "\(reply.text)")
      let data = try #require(reply.json["data"] as? [[String: Any]])
      let vectors = data.compactMap { $0["embedding"] as? [Double] }
      #expect(vectors.count == 3 && vectors.allSatisfy { $0.count == 384 })
      for vector in vectors { #expect(abs(vector.reduce(0) { $0 + $1 * $1 }.squareRoot() - 1) < 1e-4) }
      let similar = zip(vectors[0], vectors[1]).reduce(0) { $0 + $1.0 * $1.1 }
      let unrelated = zip(vectors[0], vectors[2]).reduce(0) { $0 + $1.0 * $1.1 }
      #expect(similar > unrelated + 0.1, "similar \(similar), unrelated \(unrelated)")
      // A long input is split into complete windows rather than refused or cut.
      reply = try await post(port, "/v1/embeddings", ["model": entry.id, "input": String(repeating: "Rivers run to the sea. ", count: 300)])
      #expect(reply.status == 200, "\(reply.text)")
      reply = try await post(port, "/v1/rerank", ["query": "How do I reset my password?", "top_n": 2, "return_documents": true,
        "documents": ["The cafeteria opens at eight.", "To reset your password, open Settings and choose Security.",
          "Password rules require twelve characters.", "Our office is closed on public holidays."]])
      #expect(reply.status == 200, "\(reply.text)")
      let results = try #require(reply.json["results"] as? [[String: Any]])
      #expect(results.first?["index"] as? Int == 1)
      #expect(results.count == 2)
    }
    await host.shutdown()
  }

  /// At temperature 0 a draft model changes the speed, not the answer.
  @Test func draftModelKeepsTheGreedyAnswer() async throws {
    guard let host = host(), let large = await id(host, Self.largeModel), let small = await id(host, Self.mlxModel) else {
      print("skipped: set ORVLET_ENGINE_TEST_MODEL_HOME with \(Self.largeModel) and \(Self.mlxModel)"); return
    }
    // A growing conversation can reuse only complete fixed prefill chunks. The former 23-token
    // fixture had none in common with its follow-up, so it could not prove partial reuse.
    let prefix = String(repeating: "Use decimal digits and commas. ", count: 96)
    let request = LocalInferenceRequest(messages: [.init(role: .user, content: prefix + "List the first ten prime numbers, separated by commas.")],
      tools: [], toolChoice: .none, parallelTools: true, maxTokens: 48, temperature: 0)
    _ = try await host.load(large)
    let plain = try await host.complete(model: large, request: request)
    _ = try await host.load(large, profile: NativeLoadProfile(draftModel: small, draftTokens: 3))
    let status = await host.status()
    #expect(status.model?.draftModel == small)
    let drafted = try await host.complete(model: large, request: request)
    #expect(drafted.promptTokens > 512, "The fixture must span a complete default prefill chunk.")
    #expect(drafted.text == plain.text, "draft: \(drafted.text)\nplain: \(plain.text)")
    #expect(((await host.status()).model?.draftAcceptance ?? 0) > 0)
    let repeated = try await host.complete(model: large, request: request)
    #expect(repeated.cachedPromptTokens == drafted.promptTokens)
    #expect(repeated.text == plain.text)
    // A second request reuses the prompt prefix with both caches.
    let follow = LocalInferenceRequest(messages: request.messages + [.init(role: .assistant, content: drafted.text),
      .init(role: .user, content: "Now the next three.")], tools: [], toolChoice: .none, parallelTools: true, maxTokens: 24, temperature: 0)
    let second = try await host.complete(model: large, request: follow)
    #expect(second.cachedPromptTokens > 0)
    _ = try await host.load(large)
    let plainFollow = try await host.complete(model: large, request: follow)
    #expect(second.text == plainFollow.text, "reused draft: \(second.text)\nplain follow-up: \(plainFollow.text)")
    // A draft from another family, a quantized cache and a GGUF draft are refused.
    await #expect(throws: CoreFailure.self) {
      _ = try await host.load(large, profile: NativeLoadProfile(kvPrecision: .int8, draftModel: small))
    }
    if let gguf = await id(host, Self.ggufModel) {
      await #expect(throws: CoreFailure.self) { _ = try await host.load(large, profile: NativeLoadProfile(draftModel: gguf)) }
    }
    await host.shutdown()
  }
}
