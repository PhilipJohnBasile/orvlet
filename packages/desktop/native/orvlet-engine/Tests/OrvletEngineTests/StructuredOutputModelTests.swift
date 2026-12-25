// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import Testing
@testable import OrvletEngine

/// Structured output, log-probabilities and the Ollama routes with real models
/// (specs/orvlet-engine-structured-output.md). Runs only when `ORVLET_ENGINE_TEST_MODEL_HOME` names a
/// home whose Hugging Face cache holds `mlx-community/Qwen3-0.6B-4bit` and/or
/// `bartowski/Llama-3.2-1B-Instruct-GGUF`; otherwise each test says it skipped.
@Suite(.serialized) struct StructuredOutputModelTests {
  init() { MetalLibraryAnchor.register }

  static let token = String(repeating: "9", count: 64)
  static var home: String? { ProcessInfo.processInfo.environment["ORVLET_ENGINE_TEST_MODEL_HOME"] }
  static let mlxModel = "mlx-community/Qwen3-0.6B-4bit"
  static let ggufModel = "bartowski/Llama-3.2-1B-Instruct-GGUF"
  static let samples = 20

  nonisolated(unsafe) static let schema: [String: Any] = [
    "type": "object",
    "properties": [
      "name": ["type": "string", "minLength": 1, "maxLength": 24],
      "age": ["type": "integer", "minimum": 18, "maximum": 99],
      "color": ["enum": ["red", "green", "blue"]],
      "tags": ["type": "array", "items": ["type": "string", "maxLength": 12], "minItems": 1, "maxItems": 3],
      "member": ["type": "boolean"],
      "nickname": ["anyOf": [["type": "string", "maxLength": 12], ["type": "null"]]],
    ],
    "required": ["name", "age", "color", "tags", "member", "nickname"],
    "additionalProperties": false,
  ]

  /// An independent check of the schema above, written without the engine's validator.
  static func conforms(_ value: Any) -> String? {
    guard let object = value as? [String: Any] else { return "not an object" }
    let expected: Set = ["name", "age", "color", "tags", "member", "nickname"]
    guard Set(object.keys) == expected else { return "keys \(object.keys.sorted())" }
    guard let name = object["name"] as? String, (1...24).contains(name.unicodeScalars.count) else { return "name" }
    guard let age = object["age"] as? NSNumber, CFGetTypeID(age) != CFBooleanGetTypeID(), age.doubleValue == age.doubleValue.rounded(),
      (18...99).contains(age.intValue) else { return "age" }
    guard let color = object["color"] as? String, ["red", "green", "blue"].contains(color) else { return "color" }
    guard let tags = object["tags"] as? [Any], (1...3).contains(tags.count),
      tags.allSatisfy({ ($0 as? String).map { $0.unicodeScalars.count <= 12 } ?? false }) else { return "tags" }
    guard let member = object["member"] as? NSNumber, CFGetTypeID(member) == CFBooleanGetTypeID() else { return "member" }
    if !(object["nickname"] is NSNull) {
      guard let nickname = object["nickname"] as? String, nickname.unicodeScalars.count <= 12 else { return "nickname" }
    }
    return nil
  }

  /// A model is found by its repository; a GGUF id also names its file.
  private func withModel(_ repository: String, other: String, _ body: (EngineModelHost, UInt16, String, String?) async throws -> Void) async throws {
    guard let home = Self.home else {
      print("skipped: set ORVLET_ENGINE_TEST_MODEL_HOME to run real-model structured output tests")
      return
    }
    var options = EngineOptions()
    options.home = home
    options.promptReuse = true
    let host = EngineModelHost(governor: EngineGovernor(observeSystem: false), options: options)
    let chat = await host.models().filter { $0.kind == "chat" }
    guard let id = chat.first(where: { $0.id == repository || $0.id.hasPrefix(repository + "/") })?.id else {
      print("skipped: \(repository) is not in \(home)")
      return
    }
    let otherID = chat.first(where: { $0.id == other || $0.id.hasPrefix(other + "/") })?.id
    let server = LocalModelServer(responder: host, port: 0, accessToken: Self.token)
    try server.start()
    defer { try? server.stop() }
    _ = try await host.load(id)
    try await body(host, UInt16(try #require(server.endpoint?.port)), id, otherID)
    await host.shutdown()
  }

  private func post(_ port: UInt16, _ path: String, _ object: [String: Any]) async throws -> (status: Int, text: String) {
    let reply = try await http(port, "POST", path: path, token: Self.token,
      body: try JSONSerialization.data(withJSONObject: object), contentType: "application/json")
    return (reply.status, String(decoding: reply.body, as: UTF8.self))
  }

  private func json(_ text: String) -> [String: Any] {
    (try? JSONSerialization.jsonObject(with: Data(text.utf8)) as? [String: Any]) ?? [:]
  }

  private func messages() -> [[String: Any]] {
    [["role": "user", "content": "Invent a fictional club member. Answer in JSON."]]
  }

  /// Twenty samples at temperature 1: every answer ends normally and matches the schema.
  private func sampleSchema(_ id: String, port: UInt16) async throws {
    let compiled = try StructuredSchema(document: Self.schema)
    var outputs: [String] = [], tokens = 0
    let started = Date()
    for index in 0..<Self.samples {
      let reply = try await post(port, "/v1/chat/completions", ["model": id, "messages": messages(), "temperature": 1,
        "max_tokens": 400, "response_format": ["type": "json_schema", "json_schema": ["name": "member", "strict": true, "schema": Self.schema]]])
      #expect(reply.status == 200, "\(id) sample \(index): \(reply.text)")
      guard reply.status == 200 else { continue }
      let answer = json(reply.text)
      let choice = (answer["choices"] as? [[String: Any]])?.first
      #expect(choice?["finish_reason"] as? String == "stop", "\(id) sample \(index)")
      let content = (choice?["message"] as? [String: Any])?["content"] as? String ?? ""
      tokens += (answer["usage"] as? [String: Any])?["completion_tokens"] as? Int ?? 0
      let parsed = try? JSONSerialization.jsonObject(with: Data(content.utf8))
      #expect(parsed != nil, "\(id) sample \(index) is not JSON: \(content)")
      if let parsed { #expect(Self.conforms(parsed) == nil, "\(id) sample \(index): \(Self.conforms(parsed) ?? "") in \(content)") }
      #expect(compiled.validate(text: content))
      outputs.append(content)
    }
    #expect(outputs.count == Self.samples)
    let seconds = Date().timeIntervalSince(started)
    print("[structured] \(id): \(outputs.count)/\(Self.samples) valid, \(Set(outputs).count) distinct, \(tokens) tokens in \(String(format: "%.1f", seconds)) s")
    for sample in outputs.prefix(3) { print("[structured] \(id) sample: \(sample)") }
  }

  /// Streaming log-probabilities: one entry per completion token, entries sorted and ≤ 0, and (for
  /// token bytes the engine knows exactly) the bytes of the entries spell the answer.
  private func streamLogprobs(_ id: String, port: UInt16, exactBytes: Bool) async throws {
    let reply = try await post(port, "/v1/chat/completions", ["model": id, "messages": messages(), "temperature": 1, "max_tokens": 200,
      "stream": true, "stream_options": ["include_usage": true], "logprobs": true, "top_logprobs": 3,
      "response_format": ["type": "json_object"]])
    #expect(reply.status == 200)
    let events = reply.text.split(separator: "\n").filter { $0.hasPrefix("data: {") }.map { json(String($0.dropFirst(6))) }
    let choices = events.compactMap { ($0["choices"] as? [[String: Any]])?.first }
    let text = choices.compactMap { ($0["delta"] as? [String: Any])?["content"] as? String }.joined()
    let entries = choices.compactMap { ($0["logprobs"] as? [String: Any])?["content"] as? [[String: Any]] }.flatMap { $0 }
    let usage = events.compactMap { $0["usage"] as? [String: Any] }.last
    let finish = choices.compactMap { $0["finish_reason"] as? String }.last
    #expect(finish == "stop")
    #expect(entries.count == usage?["completion_tokens"] as? Int, "\(entries.count) entries")
    for entry in entries {
      let logprob = entry["logprob"] as? Double ?? 1
      #expect(logprob <= 0)
      let top = (entry["top_logprobs"] as? [[String: Any]] ?? []).compactMap { $0["logprob"] as? Double }
      #expect(top.count == 3)
      #expect(top == top.sorted(by: >))
      #expect((top.first ?? 0) >= logprob - 1e-6)
    }
    let bytes = entries.flatMap { ($0["bytes"] as? [Int] ?? []).map { UInt8($0) } }
    if exactBytes { #expect(String(decoding: bytes, as: UTF8.self) == text, "bytes \(String(decoding: bytes, as: UTF8.self)) vs text \(text)") }
    #expect((try? JSONSerialization.jsonObject(with: Data(text.utf8))) is [String: Any], "\(text)")
    print("[structured] \(id) streamed logprobs: \(entries.count) tokens; first \(entries.first.map { "\($0["token"] ?? "") \($0["logprob"] ?? "")" } ?? "none")")
  }

  /// `/api/chat` with a schema, streamed as NDJSON; a model that is not loaded is refused and stays
  /// unloaded.
  private func ollama(_ id: String, other: String?, host: EngineModelHost, port: UInt16) async throws {
    let reply = try await post(port, "/api/chat", ["model": id, "messages": messages(), "format": Self.schema,
      "options": ["temperature": 1, "num_predict": 400]])
    #expect(reply.status == 200)
    let lines = reply.text.split(separator: "\n").map { json(String($0)) }
    let text = lines.compactMap { ($0["message"] as? [String: Any])?["content"] as? String }.joined()
    #expect(lines.last?["done"] as? Bool == true)
    #expect(lines.last?["done_reason"] as? String == "stop")
    let parsed = try? JSONSerialization.jsonObject(with: Data(text.utf8))
    #expect(parsed.map { Self.conforms($0) == nil } == true, "\(text)")
    let tags = try await http(port, path: "/api/tags", token: Self.token)
    #expect(String(decoding: tags.body, as: UTF8.self).contains(id))
    if let other {
      let refused = try await post(port, "/api/chat", ["model": other, "messages": messages(), "stream": false])
      #expect(refused.status == 404)
      #expect(await host.status().model?.id == id)
    }
  }

  /// Anthropic `output_config.format` on `/v1/messages`.
  private func anthropic(_ id: String, port: UInt16) async throws {
    let reply = try await post(port, "/v1/messages", ["model": id, "max_tokens": 400, "temperature": 1, "messages": messages(),
      "output_config": ["format": ["type": "json_schema", "schema": Self.schema]]])
    #expect(reply.status == 200, "\(reply.text)")
    let answer = json(reply.text)
    #expect(answer["stop_reason"] as? String == "end_turn")
    let text = ((answer["content"] as? [[String: Any]])?.first?["text"] as? String) ?? ""
    let parsed = try? JSONSerialization.jsonObject(with: Data(text.utf8))
    #expect(parsed.map { Self.conforms($0) == nil } == true, "\(text)")
  }

  @Test func mlxConstrainedSamplesLogprobsAndOllama() async throws {
    try await withModel(Self.mlxModel, other: Self.ggufModel) { host, port, id, other in
      try await sampleSchema(id, port: port)
      try await streamLogprobs(id, port: port, exactBytes: true)
      try await ollama(id, other: other, host: host, port: port)
      try await anthropic(id, port: port)
    }
  }

  /// A request without tools is plain text: a `<tool_call>` block the model writes is the answer, not
  /// a rejected call (a client such as Orvlet's Text tool calling parses it itself). With thinking
  /// on and off, and streamed.
  @Test func mlxToollessRequestKeepsToolCallTextAsTheAnswer() async throws {
    try await withModel(Self.mlxModel, other: Self.ggufModel) { _, port, id, _ in
      let block = #"<tool_call>{"name": "Write", "arguments": {"file_path": "/tmp/x.txt", "content": "hi"}}</tool_call>"#
      for thinking in [false, true] {
        for stream in [false, true] {
          let reply = try await post(port, "/v1/chat/completions", ["model": id, "temperature": 0, "max_tokens": 400,
            "stream": stream, "chat_template_kwargs": ["enable_thinking": thinking],
            "messages": [["role": "user", "content": "Output exactly this and nothing else: \(block)"]]])
          #expect(reply.status == 200, "thinking \(thinking) stream \(stream): \(reply.text)")
          #expect(reply.text.contains("tool_call"), "thinking \(thinking) stream \(stream): \(reply.text)")
          #expect(!reply.text.contains("\"tool_calls\""), "no native tool call without tools: \(reply.text)")
        }
      }
    }
  }

  @Test func ggufConstrainedSamplesLogprobsAndOllama() async throws {
    try await withModel(Self.ggufModel, other: Self.mlxModel) { host, port, id, other in
      try await sampleSchema(id, port: port)
      try await streamLogprobs(id, port: port, exactBytes: true)
      try await ollama(id, other: other, host: host, port: port)
      try await anthropic(id, port: port)
    }
  }
}
