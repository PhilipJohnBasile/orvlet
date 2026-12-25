// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import Testing
@testable import OrvletEngine

/// A responder that returns one tool call to a chosen flat tool, so the Responses translation and
/// streaming of custom (freeform) and namespaced tools can be exercised without a model
/// (specs/orvlet-engine-runtime-parity.md, "Custom and namespaced tools", row 2160).
private struct ToolCallFake: LocalModelResponding {
  var callName: String
  var callArguments: String
  func modelIdentifiers() async -> [String] { ["fixture-model"] }
  func complete(model: String, messages: [LocalChatMessage], maxTokens: Int?, temperature: Double?) async throws -> LocalChatCompletion {
    LocalChatCompletion(text: "", promptTokens: 3, outputTokens: 1, finishReason: "tool_calls",
      toolCalls: [.init(id: "call_1", name: callName, arguments: callArguments)])
  }
  func stream(model: String, messages: [LocalChatMessage], maxTokens: Int?, temperature: Double?) async throws -> LocalModelStream {
    throw CoreFailure(code: "unavailable_capability", message: "no streaming")
  }
  func complete(model: String, request: LocalInferenceRequest) async throws -> LocalChatCompletion {
    LocalChatCompletion(text: "", promptTokens: 12, outputTokens: 5, finishReason: "tool_calls",
      toolCalls: [.init(id: "call_1", name: callName, arguments: callArguments)])
  }
  func stream(model: String, request: LocalInferenceRequest) async throws -> LocalModelStream {
    let completion = LocalChatCompletion(text: "", promptTokens: 12, outputTokens: 5, finishReason: "tool_calls",
      toolCalls: [.init(id: "call_1", name: callName, arguments: callArguments)])
    let (events, continuation) = AsyncThrowingStream<LocalModelStreamEvent, Error>.makeStream()
    continuation.yield(.toolCall(completion.toolCalls[0]))
    continuation.yield(.completion(completion))
    continuation.finish()
    return LocalModelStream(events: events)
  }
  func tokenize(model: String?, content: String, addSpecial: Bool, parseSpecial: Bool, pieces: Bool) async throws
    -> (model: String, ids: [Int], pieces: [NativeTokenPiece]?) { (model ?? "fixture-model", [], nil) }
  func detokenize(model: String?, tokens: [Int]) async throws -> (model: String, content: String) { (model ?? "fixture-model", "") }
  func renderPrompt(model: String?, request: LocalInferenceRequest) async throws -> (model: String, prompt: String, tokens: Int) {
    (model ?? "fixture-model", "", 0)
  }
}

@Suite(.serialized) struct ResponsesCustomToolsRow2160Tests {
  static let token = String(repeating: "6", count: 64)

  /// A Codex-style request body: a freeform `apply_patch` custom tool and a namespaced function tool.
  private func body(_ extra: [String: Any] = [:]) -> [String: Any] {
    var object: [String: Any] = [
      "model": "fixture-model", "store": false, "stream": true, "input": "edit the file",
      "tools": [
        ["type": "custom", "name": "apply_patch", "description": "Apply a unified diff.",
          "format": ["type": "grammar", "syntax": "lark", "definition": "start: \"x\""]],
        ["type": "namespace", "name": "files", "description": "File tools.", "tools": [
          ["type": "function", "name": "read", "parameters": ["type": "object", "properties": ["path": ["type": "string"]]]],
        ]],
      ],
    ]
    for (key, value) in extra { object[key] = value }
    return object
  }

  private func serve(_ fake: ToolCallFake, _ body: (UInt16) async throws -> Void) async throws {
    let server = LocalModelServer(responder: fake, port: 0, accessToken: Self.token)
    try server.start()
    defer { try? server.stop() }
    try await body(UInt16(try #require(server.endpoint?.port)))
  }

  private func post(_ port: UInt16, _ object: [String: Any]) async throws -> (status: Int, text: String, json: [String: Any]) {
    let reply = try await http(port, "POST", path: "/v1/responses", token: Self.token,
      body: try JSONSerialization.data(withJSONObject: object), contentType: "application/json")
    return (reply.status, String(decoding: reply.body, as: UTF8.self),
      (try? JSONSerialization.jsonObject(with: reply.body) as? [String: Any]) ?? [:])
  }

  /// The `response` carried by a streamed reply's terminal `response.completed` event.
  private func completedResponse(_ text: String) throws -> [String: Any] {
    for line in text.split(separator: "\n") where line.hasPrefix("data: ") {
      let payload = String(line.dropFirst(6))
      guard let object = try? JSONSerialization.jsonObject(with: Data(payload.utf8)) as? [String: Any],
        object["type"] as? String == "response.completed" else { continue }
      return try #require(object["response"] as? [String: Any])
    }
    Issue.record("no response.completed event in the stream: \(text.suffix(400))")
    return [:]
  }

  /// The custom tool is offered as one string `input` function; the namespace tool is flattened to
  /// `files__read`; `tool_choice` accepts a custom choice and a namespaced function choice.
  @Test func translationFlattensToolsAndBindsTheirCalls() throws {
    let translated = try ResponsesAPI.translate(body([
      "tool_choice": ["type": "custom", "name": "apply_patch"],
    ]))
    let tools = try #require(translated.body["tools"] as? [[String: Any]])
    let functions = tools.compactMap { $0["function"] as? [String: Any] }
    #expect(Set(functions.compactMap { $0["name"] as? String }) == ["apply_patch", "files__read"])
    let custom = try #require(functions.first { $0["name"] as? String == "apply_patch" })
    let schema = try #require(custom["parameters"] as? [String: Any])
    #expect((schema["required"] as? [String]) == ["input"])
    #expect(((schema["properties"] as? [String: Any])?["input"] as? [String: Any])?["type"] as? String == "string")
    #expect((custom["description"] as? String)?.contains("raw text") == true, "the description asks for raw text")
    // The grammar is described to the model, not enforced (row 2535).
    #expect((custom["description"] as? String)?.contains("lark") == true)
    #expect((custom["description"] as? String)?.contains("start: \"x\"") == true)
    // A custom tool_choice becomes a function choice on the flat name.
    #expect(((translated.body["tool_choice"] as? [String: Any])?["function"] as? [String: Any])?["name"] as? String == "apply_patch")
    // A namespaced function_choice flattens too.
    let namespaced = try ResponsesAPI.translate(body(["tool_choice": ["type": "function", "name": "read", "namespace": "files"]]))
    #expect(((namespaced.body["tool_choice"] as? [String: Any])?["function"] as? [String: Any])?["name"] as? String == "files__read")
    // The tools the model saw are the flat names; the bindings are carried on the translation.
    #expect(translated.toolBindings["apply_patch"]?.custom == true)
    #expect(translated.toolBindings["files__read"]?.namespace == "files")
    #expect(translated.toolBindings["files__read"]?.name == "read")
  }

  /// A custom tool's format is validated: a grammar is described in the description, text adds
  /// nothing, and an unknown or incomplete format is refused rather than ignored (row 2535).
  @Test func customFormatGrammarIsDescribedAndUnknownFormatsRefused() throws {
    let definition = "start: begin_patch \"\\n\" end_patch"
    let translated = try ResponsesAPI.translate(["model": "fixture-model", "store": false, "input": "edit", "tools": [
      ["type": "custom", "name": "apply_patch", "description": "Apply a unified diff.",
        "format": ["type": "grammar", "syntax": "lark", "definition": definition]],
    ]])
    let functions = try #require(translated.body["tools"] as? [[String: Any]])
    let description = try #require((functions.first?["function"] as? [String: Any])?["description"] as? String)
    #expect(description.contains("lark"))
    #expect(description.contains(definition))
    #expect(description.contains("not enforced"))
    let text = try ResponsesAPI.translate(["model": "fixture-model", "store": false, "input": "edit", "tools": [
      ["type": "custom", "name": "apply_patch", "format": ["type": "text"]],
    ]])
    let plain = try #require(((text.body["tools"] as? [[String: Any]])?.first?["function"] as? [String: Any])?["description"] as? String)
    #expect(!plain.contains("grammar"))
    #expect(throws: LocalAPIInputError.self) {
      _ = try ResponsesAPI.translate(["model": "m", "store": false, "input": "x", "tools": [
        ["type": "custom", "name": "p", "format": ["type": "grammar", "syntax": "lark"]],
      ]])
    }
    #expect(throws: LocalAPIInputError.self) {
      _ = try ResponsesAPI.translate(["model": "m", "store": false, "input": "x", "tools": [
        ["type": "custom", "name": "p", "format": ["type": "regex"]],
      ]])
    }
  }

  /// A namespace whose name already ends in `_` gets no extra separator, matching the Codex engine's
  /// flat tool-name spelling.
  @Test func flatNameJoinsWithoutDuplicatingSeparator() {
    #expect(ResponsesAPI.flatName(namespace: "files", name: "read") == "files__read")
    #expect(ResponsesAPI.flatName(namespace: "mcp_x_", name: "run") == "mcp_x_run")
    #expect(ResponsesAPI.flatName(namespace: nil, name: "read") == "read")
    #expect(ResponsesAPI.flatName(namespace: "", name: "read") == "read")
  }

  /// Two tools that flatten to the same name are refused rather than silently shadowed.
  @Test func duplicateFlattenedNamesAreRefused() {
    #expect(throws: LocalAPIInputError.self) {
      _ = try ResponsesAPI.translate(body(["tools": [
        ["type": "namespace", "name": "a", "tools": [["type": "function", "name": "b"]]],
        ["type": "function", "name": "a__b", "parameters": ["type": "object", "properties": [:]]],
      ]]))
    }
  }

  /// A streamed custom-tool call is answered as a `custom_tool_call` item with raw `input` (not
  /// `arguments`), streamed through `response.custom_tool_call_input.delta`/`.done`.
  @Test func streamedCustomToolCallCarriesRawInput() async throws {
    let raw = "*** Begin Patch\n*** Update File: a.txt\n*** End Patch"
    let arguments = String(decoding: try JSONSerialization.data(withJSONObject: ["input": raw]), as: UTF8.self)
    try await serve(ToolCallFake(callName: "apply_patch", callArguments: arguments)) { port in
      let (status, text, _) = try await post(port, body())
      #expect(status == 200)
      #expect(text.contains("response.custom_tool_call_input.delta"))
      #expect(text.contains("response.custom_tool_call_input.done"))
      #expect(!text.contains("response.function_call_arguments.delta"), "a custom tool streams input deltas, not arguments")
      #expect(text.contains(raw.replacingOccurrences(of: "\n", with: "\\n")) || text.contains(raw))
      let response = try completedResponse(text)
      let output = try #require(response["output"] as? [[String: Any]])
      let item = try #require(output.first)
      #expect(item["type"] as? String == "custom_tool_call")
      #expect(item["input"] as? String == raw)
      #expect(item["arguments"] == nil, "a custom_tool_call carries input, never arguments")
      #expect(item["name"] as? String == "apply_patch")
      #expect(item["call_id"] as? String == "call_1")
    }
  }

  /// A namespaced call is answered as a `function_call` item carrying the namespace and the declared
  /// name (not the flattened name).
  @Test func streamedNamespacedCallCarriesNamespace() async throws {
    try await serve(ToolCallFake(callName: "files__read", callArguments: #"{"path":"a.txt"}"#)) { port in
      let (status, text, _) = try await post(port, body())
      #expect(status == 200)
      #expect(text.contains("response.function_call_arguments.delta"))
      #expect(!text.contains("response.custom_tool_call_input.delta"))
      let response = try completedResponse(text)
      let output = try #require(response["output"] as? [[String: Any]])
      let item = try #require(output.first)
      #expect(item["type"] as? String == "function_call")
      #expect(item["name"] as? String == "read", "the declared name, not the flat name")
      #expect(item["namespace"] as? String == "files")
      #expect(item["arguments"] as? String == #"{"path":"a.txt"}"#)
    }
  }

  /// A plain function tool still answers a plain `function_call` with no namespace field.
  @Test func plainFunctionCallKeepsNoNamespace() async throws {
    let fake = ToolCallFake(callName: "weather", callArguments: #"{"city":"Paris"}"#)
    try await serve(fake) { port in
      let tools: [Any] = [["type": "function", "name": "weather", "parameters": ["type": "object", "properties": [:]]]]
      let (status, _, json) = try await post(port, ["model": "fixture-model", "store": false, "input": "weather?",
        "tools": tools])
      #expect(status == 200)
      let output = try #require(json["output"] as? [[String: Any]])
      let item = try #require(output.first)
      #expect(item["type"] as? String == "function_call")
      #expect(item["name"] as? String == "weather")
      #expect(item["namespace"] == nil)
    }
  }

  /// History items round-trip: a `custom_tool_call` and its output, and a namespaced `function_call`,
  /// are translated back to the flat assistant call and tool result the model knows.
  @Test func historyRoundTripsCustomAndNamespacedItems() throws {
    let raw = "*** Begin Patch\n*** End Patch"
    let translated = try ResponsesAPI.translate(body([
      "input": [
        ["role": "user", "content": "edit the file"],
        ["type": "custom_tool_call", "call_id": "c1", "name": "apply_patch", "input": raw],
        ["type": "custom_tool_call_output", "call_id": "c1", "output": "applied"],
        ["type": "function_call", "call_id": "c2", "name": "read", "namespace": "files", "arguments": #"{"path":"a.txt"}"#],
        ["type": "function_call_output", "call_id": "c2", "output": "contents"],
      ],
    ]))
    let messages = try #require(translated.body["messages"] as? [[String: Any]])
    #expect(messages.map { $0["role"] as? String } == ["user", "assistant", "tool", "assistant", "tool"])
    let firstCall = try #require((messages[1]["tool_calls"] as? [[String: Any]])?.first)
    #expect((firstCall["function"] as? [String: Any])?["name"] as? String == "apply_patch")
    let firstArgs = try #require((firstCall["function"] as? [String: Any])?["arguments"] as? String)
    let firstObject = try #require(try JSONSerialization.jsonObject(with: Data(firstArgs.utf8)) as? [String: Any])
    #expect(firstObject["input"] as? String == raw, "a custom history call wraps its raw input back into the input field")
    #expect(messages[2]["content"] as? String == "applied")
    let secondCall = try #require((messages[3]["tool_calls"] as? [[String: Any]])?.first)
    #expect((secondCall["function"] as? [String: Any])?["name"] as? String == "files__read", "a namespaced history call is flattened")
    #expect(messages[4]["content"] as? String == "contents")
  }
}
