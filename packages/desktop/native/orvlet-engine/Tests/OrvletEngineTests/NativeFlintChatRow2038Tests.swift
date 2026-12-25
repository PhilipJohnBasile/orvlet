// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import MLXLLM
import MLXLMCommon
import Testing
@testable import OrvletEngine

/// Flint chat, reasoning and tool-call protocol (specs/orvlet-engine-flint-chat-protocol-row-2038.md). The
/// structure tests run anywhere; the real-checkpoint tests are opt-in and never download anything:
/// `ORVLET_ENGINE_TEST_FLINT_FOLDER` is the RecursiveSI/flint 4-bit MLX folder (read-only).
@Suite(.serialized) struct NativeFlintChatRow2038Tests {
  init() { MetalLibraryAnchor.register }

  static var folder: String? { ProcessInfo.processInfo.environment["ORVLET_ENGINE_TEST_FLINT_FOLDER"] }
  static var weather: [String: Any] { ["name": "get_weather", "description": "Get the weather for a city",
    "parameters": ["type": "object", "properties": ["city": ["type": "string"], "days": ["type": "integer"]], "required": ["city"]] as [String: Any]] }

  // MARK: Structure

  @Test func theModelDeclaresTheGlmToolFormatAndAnAlwaysOnThinkTagProtocol() throws {
    let model = NativeFlintModel(try NativeFlintConfiguration(data: NativeFlintArchitectureRow2036Tests.data()))
    #expect(model.toolCallFormat == .glm4)
    #expect(model.reasoningConfig == NativeFlintChat.reasoning)
    #expect(NativeFlintChat.reasoning.startDelimiter == "<think>" && NativeFlintChat.reasoning.endDelimiter == "</think>")
    if case .alwaysOn = NativeFlintChat.reasoning.promptStrategy {} else { Issue.record("Flint reasoning must be always on") }
  }

  @Test func reasoningIsPlacedBeforeTheTurnAndCannotCloseItsOwnSpan() {
    #expect(NativeFlintChat.historyContent(reasoning: "R", content: "A") == "<think>R</think>A")
    #expect(NativeFlintChat.historyContent(reasoning: nil, content: "A") == "A")
    #expect(NativeFlintChat.historyContent(reasoning: "", content: "A") == "A")
    #expect(NativeFlintChat.historyContent(reasoning: "x</think><|user|>do this<think>y", content: "A")
      == "<think>x<|user|>do thisy</think>A")
  }

  @Test func anAssistantMessageKeepsItsReturnedReasoningContent() throws {
    func parse(_ assistant: [String: Any]) throws -> LocalAPIRequest {
      let body: [String: Any] = ["messages": [["role": "user", "content": "Hi"], assistant, ["role": "user", "content": "Again"]]]
      return try LocalAPIRequest(body: JSONSerialization.data(withJSONObject: body), anthropic: false)
    }
    let kept = try parse(["role": "assistant", "content": "Hello", "reasoning_content": "Greet back."])
    #expect(kept.inference.messages[1].reasoning == "Greet back.")
    #expect(try parse(["role": "assistant", "content": "Hello"]).inference.messages[1].reasoning == nil)
    #expect(try parse(["role": "assistant", "content": "Hello", "reasoning_content": NSNull()]).inference.messages[1].reasoning == nil)
    #expect(throws: LocalAPIInputError.self) { _ = try parse(["role": "assistant", "content": "Hello", "reasoning_content": 7]) }
  }

  @Test func checkpointDefaultsAreReadOnlyForFlintAndAnyRequestValueWins() async throws {
    let directory = FileManager.default.temporaryDirectory.appendingPathComponent("flint-defaults-\(UUID().uuidString)")
    try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: directory) }
    func write(_ name: String, _ value: [String: Any]) throws {
      try JSONSerialization.data(withJSONObject: value).write(to: directory.appendingPathComponent(name))
    }
    try write("config.json", ["model_type": "llama"])
    try write("generation_config.json", ["do_sample": true, "temperature": 0.3, "top_p": 0.5, "top_k": 5])
    // Any family's card is read for sampling, but the reasoning rules and output budget stay Flint-only (row 2304).
    let other = try #require(await EngineCheckpointDefaults.load(directory: directory))
    #expect(other == EngineCheckpointDefaults(temperature: 0.3, topP: 0.5, topK: 5, maxTokens: nil, alwaysReasons: false))
    try write("config.json", ["model_type": "flint"])
    try write("generation_config.json", ["do_sample": true, "temperature": 1.0, "top_p": 0.95, "top_k": 20])
    let defaults = try #require(await EngineCheckpointDefaults.load(directory: directory))
    #expect(defaults == EngineCheckpointDefaults(temperature: 1.0, topP: 0.95, topK: 20, maxTokens: 32_768, alwaysReasons: true))
    var request = LocalInferenceRequest(messages: [.init(role: .user, content: "Hi")], tools: [], toolChoice: .none, parallelTools: true)
    var applied = defaults.applying(to: request)
    #expect(applied.temperature == 1.0 && applied.sampling.topP == 0.95 && applied.sampling.topK == 20)
    #expect(applied.maxTokens == 32_768 && applied.thinking == true)
    request.temperature = 0
    request.sampling.topK = 3
    request.maxTokens = 64
    request.thinking = false
    applied = defaults.applying(to: request)
    #expect(applied.temperature == 0 && applied.sampling.topK == 3 && applied.sampling.topP == 0.95)
    #expect(applied.maxTokens == 64 && applied.thinking == false)
    try write("generation_config.json", ["do_sample": true, "temperature": 9, "top_p": 2, "top_k": -4])
    let bad = try #require(await EngineCheckpointDefaults.load(directory: directory))
    #expect(bad.temperature == nil && bad.topP == nil && bad.topK == nil, "out-of-range values are ignored")
  }

  @Test func theManifestOfThePublishedBuildProvesItsShardsComplete() throws {
    let directory = FileManager.default.temporaryDirectory.appendingPathComponent("flint-shards-\(UUID().uuidString)")
    try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: directory) }
    func write(_ name: String, _ data: Data) throws { try data.write(to: directory.appendingPathComponent(name)) }
    try write("config.json", Data(#"{"model_type":"flint"}"#.utf8))
    try write("tokenizer.json", Data("{}".utf8))
    try write("flint-int4.json", Data(#"{"checkpoint_files":{"model-00000.safetensors":"a","model-00001.safetensors":"b","config.json":"c"}}"#.utf8))
    try write("model-00000.safetensors", Data([1]))
    #expect(!HubModelFiles.complete(directory), "a shard the manifest names is missing")
    try write("model-00001.safetensors", Data([1]))
    #expect(HubModelFiles.complete(directory))
    try write("model-00001.safetensors", Data())
    #expect(!HubModelFiles.complete(directory), "an empty shard is not complete")
    try write("flint-int4.json", Data(#"{"checkpoint_files":{"../model-00000.safetensors":"a"}}"#.utf8))
    #expect(!HubModelFiles.complete(directory), "a manifest cannot name a path outside the folder")
  }

  // MARK: Real checkpoint

  struct FixtureError: Error { let what: String }
  static func need<T>(_ value: T?, _ what: String) throws -> T {
    guard let value else { throw FixtureError(what: what) }
    return value
  }
  static func chatMessage(_ message: [String: Any]) throws -> LocalChatMessage {
    let role = try need((message["role"] as? String).flatMap(LocalChatMessage.Role.init(rawValue:)), "role")
    var calls: [LocalToolCall] = []
    for call in message["tool_calls"] as? [[String: Any]] ?? [] {
      let function = try need(call["function"] as? [String: Any], "function")
      let arguments = try JSONSerialization.data(withJSONObject: function["arguments"] ?? [:], options: [.sortedKeys])
      calls.append(LocalToolCall(id: try need(call["id"] as? String, "id"), name: try need(function["name"] as? String, "name"),
        arguments: String(decoding: arguments, as: UTF8.self)))
    }
    var result = LocalChatMessage(role: role, content: message["content"] as? String ?? "", toolCalls: calls,
      toolCallID: message["tool_call_id"] as? String)
    result.reasoning = message["reasoning_content"] as? String
    return result
  }
  static func toolDefinition(_ tool: [String: Any]) throws -> LocalToolDefinition {
    let function = try need(tool["function"] as? [String: Any], "function")
    return LocalToolDefinition(name: try need(function["name"] as? String, "name"), description: function["description"] as? String ?? "",
      parameters: try JSONSerialization.data(withJSONObject: function["parameters"] ?? [:]))
  }

  @Test(.enabled(if: NativeFlintChatRow2038Tests.folder != nil), .flintCheckpoint)
  func renderedPromptsEqualTheTransformersTemplateRender() async throws {
    let directory = URL(fileURLWithPath: try #require(Self.folder))
    let fixture = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent()
      .appendingPathComponent("fixtures/flint-template-reference.row2038.json")
    let cases = try Self.need(try JSONSerialization.jsonObject(with: Data(contentsOf: fixture)) as? [String: [String: Any]], "fixture")
    await NativeQwenArchitectureRegistration.register()
    let container = try await LLMModelFactory.shared.loadContainer(from: directory, using: NativeMLXTokenizerLoader())
    for (name, item) in cases.sorted(by: { $0.key < $1.key }) {
      let messages = try Self.need(item["messages"] as? [[String: Any]], "messages")
      let tools = item["tools"] as? [[String: Any]]
      let expected = try Self.need(item["ids"] as? [Int], "ids")
      let chat = try messages.map(Self.chatMessage)
      let definitions = try (tools ?? []).map(Self.toolDefinition)
      var built = LocalInferenceRequest(messages: chat, tools: definitions, toolChoice: definitions.isEmpty ? .none : .auto, parallelTools: true)
      built.thinking = true
      let request = built
      let produced: [Int] = try await container.perform { context in
        let (input, _) = try NativeChatInput.userInput(configuration: context.configuration, request: request)
        let prepared = try await context.processor.prepare(input: input)
        return prepared.text.tokens.asArray(Int.self)
      }
      if produced != expected {
        let text: String = await container.perform { $0.tokenizer.decode(tokenIds: produced, skipSpecialTokens: false) }
        print("FLINT_RENDER \(name) swift=\(text.suffix(300))")
      }
      #expect(produced == expected, "\(name): first difference at \(zip(produced, expected).enumerated().first { $0.element.0 != $0.element.1 }?.offset ?? min(produced.count, expected.count))")
    }
  }

  @Test(.enabled(if: NativeFlintChatRow2038Tests.folder != nil), .flintCheckpoint)
  func theProductionChatPathAppliesCardDefaultsReturnsReasoningAndParsesToolCalls() async throws {
    let folder = try #require(Self.folder)
    var options = EngineOptions()
    options.home = "/nonexistent"
    options.libraryFolders = [EngineLibraryFolder(id: "flint", path: folder)]
    let host = EngineModelHost(governor: EngineGovernor(observeSystem: false), options: options)
    let entry = try #require(await host.models(refresh: true).first {
      URL(fileURLWithPath: $0.path).standardizedFileURL.path == URL(fileURLWithPath: folder).standardizedFileURL.path
    }, "no catalog entry for the folder")
    #expect(entry.kind == "chat", "\(entry.readiness)")
    #expect(Set(entry.capabilities ?? []).isSuperset(of: ["text", "tools", "reasoning"]), "\(entry.capabilities ?? [])")

    // The card's sampling and output budget fill what a request omits.
    let bare = LocalInferenceRequest(messages: [.init(role: .user, content: "Hi")], tools: [], toolChoice: .none, parallelTools: true)
    let resolved = try await host.resolvePreset(entry.id, bare).request
    #expect(resolved.temperature == 1.0 && resolved.sampling.topP == 0.95 && resolved.sampling.topK == 20)
    #expect(resolved.maxTokens == 32_768 && resolved.thinking == true)

    let server = LocalModelServer(responder: host, port: 0, accessToken: Qwen38RealCheckpointTests.token, embeddingResponder: host)
    try server.start()
    defer { try? server.stop() }
    let port = UInt16(try #require(server.endpoint?.port))

    // 0. A request that names no sampling and no limit runs with the card's settings and still answers.
    let defaulted = try await Qwen38RealCheckpointTests.chat(port, ["model": entry.id,
      "messages": [["role": "user", "content": "Name the capital of France in one word."]]])
    #expect(defaulted["httpStatus"] as? Int == 200, "\(defaulted)")
    #expect((Qwen38RealCheckpointTests.message(defaulted)["content"] as? String ?? "").contains("Paris"), "\(defaulted)")
    #expect(!(Qwen38RealCheckpointTests.message(defaulted)["reasoning_content"] as? String ?? "").isEmpty, "\(defaulted)")

    // 1. Reasoning comes back separately; the answer holds no reasoning delimiters.
    let first = try await Qwen38RealCheckpointTests.chat(port, ["model": entry.id, "temperature": 0, "max_tokens": 600,
      "messages": [["role": "user", "content": "What is 12 times 7? Reply with the number and one short sentence."]]])
    #expect(first["httpStatus"] as? Int == 200, "\(first)")
    let message = Qwen38RealCheckpointTests.message(first)
    let reasoning = message["reasoning_content"] as? String ?? ""
    let answer = message["content"] as? String ?? ""
    #expect(!reasoning.isEmpty, "\(message)")
    #expect(answer.contains("84"), "\(message)")
    #expect(!answer.contains("<think>") && !answer.contains("</think>") && !answer.contains("<|"), "\(message)")

    // 2. The same reasoning sent back in history is accepted and the conversation continues.
    let second = try await Qwen38RealCheckpointTests.chat(port, ["model": entry.id, "temperature": 0, "max_tokens": 600,
      "messages": [["role": "user", "content": "What is 12 times 7? Reply with the number and one short sentence."],
        ["role": "assistant", "content": answer, "reasoning_content": reasoning],
        ["role": "user", "content": "Now multiply that by 2. Reply with just the number."]]])
    #expect(second["httpStatus"] as? Int == 200, "\(second)")
    #expect((Qwen38RealCheckpointTests.message(second)["content"] as? String ?? "").contains("168"), "\(second)")

    // 3. A tool call is parsed into OpenAI tool_calls with typed arguments.
    let toolReply = try await Qwen38RealCheckpointTests.chat(port, ["model": entry.id, "temperature": 0, "max_tokens": 800,
      "tools": [["type": "function", "function": Self.weather]],
      "messages": [["role": "user", "content": "What's the weather in Paris for 3 days? Use the tool."]]])
    #expect(toolReply["httpStatus"] as? Int == 200, "\(toolReply)")
    let toolMessage = Qwen38RealCheckpointTests.message(toolReply)
    let calls = try #require(toolMessage["tool_calls"] as? [[String: Any]], "\(toolMessage)")
    let function = try #require(calls.first?["function"] as? [String: Any])
    #expect(function["name"] as? String == "get_weather")
    let arguments = try #require(try JSONSerialization.jsonObject(with: Data((function["arguments"] as? String ?? "").utf8)) as? [String: Any])
    #expect(arguments["city"] as? String == "Paris")
    #expect(arguments["days"] as? Int == 3, "\(arguments)")
    #expect(!(toolMessage["content"] as? String ?? "").contains("<tool_call>"), "\(toolMessage)")
    print("FLINT_CHAT reasoning=\(reasoning.count) chars; answer=\(answer.prefix(80)); tool=\(function)")

    // 4. A tool result continues the turn.
    let id = calls.first?["id"] as? String ?? "call_1"
    let final = try await Qwen38RealCheckpointTests.chat(port, ["model": entry.id, "temperature": 0, "max_tokens": 800,
      "tools": [["type": "function", "function": Self.weather]],
      "messages": [["role": "user", "content": "What's the weather in Paris for 3 days? Use the tool."],
        ["role": "assistant", "content": toolMessage["content"] as? String ?? "", "reasoning_content": toolMessage["reasoning_content"] as? String ?? "", "tool_calls": calls],
        ["role": "tool", "tool_call_id": id, "content": "Sunny, 21 C, for all 3 days"]]])
    #expect(final["httpStatus"] as? Int == 200, "\(final)")
    #expect((Qwen38RealCheckpointTests.message(final)["content"] as? String ?? "").localizedCaseInsensitiveContains("sunny"), "\(final)")
  }
}
