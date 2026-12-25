// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLXLMCommon
import Testing
@testable import OrvletEngine

/// Rows 2261 and 2258 on the wire, against a scripted responder (specs/orvlet-engine-reasoning-fallback-rows-2258-2261.md).
final class ScriptedReasoningResponder: LocalModelResponding, @unchecked Sendable {
  var completion: LocalChatCompletion
  /// Row 2461: the model's family opens the reasoning span in its prompt (Flint, LFM2.5).
  var ownsReasoning = false
  /// Reasoning delivered as several stream events (a tool envelope split across them); default one event.
  var reasoningChunks: [String]?
  init(_ completion: LocalChatCompletion) { self.completion = completion }
  func keepsUnfinishedReasoning(model: String) async -> Bool { ownsReasoning }
  func modelIdentifiers() async -> [String] { ["fixture-model"] }
  func alwaysReasons(model: String) async -> Bool { true }
  func complete(model: String, messages: [LocalChatMessage], maxTokens: Int?, temperature: Double?) async throws -> LocalChatCompletion { completion }
  func complete(model: String, request: LocalInferenceRequest) async throws -> LocalChatCompletion { completion }
  func stream(model: String, request: LocalInferenceRequest) async throws -> LocalModelStream {
    let (events, continuation) = AsyncThrowingStream<LocalModelStreamEvent, Error>.makeStream()
    if let chunks = reasoningChunks { for chunk in chunks { continuation.yield(.reasoning(chunk)) } }
    else if let reasoning = completion.reasoning, !reasoning.isEmpty { continuation.yield(.reasoning(reasoning)) }
    if !completion.text.isEmpty { continuation.yield(.text(completion.text)) }
    for call in completion.toolCalls { continuation.yield(.toolCall(call)) }
    continuation.yield(.completion(completion))
    continuation.finish()
    return LocalModelStream(events: events)
  }
  func stream(model: String, messages: [LocalChatMessage], maxTokens: Int?, temperature: Double?) async throws -> LocalModelStream {
    try await stream(model: model, request: LocalInferenceRequest(messages: messages, tools: [], toolChoice: .none, parallelTools: false,
      maxTokens: maxTokens, temperature: temperature))
  }
}

@Suite(.serialized) struct ReasoningFallbackRow2261Tests {
  static let token = String(repeating: "3", count: 64)
  static let reasoning = "Let me think about the sky first, then"

  func exchange(_ completion: LocalChatCompletion, path: String = "/v1/chat/completions", stream: Bool, kwargs: [String: Any]? = nil, extra: [String: Any] = [:]) throws -> String {
    let server = LocalModelServer(responder: ScriptedReasoningResponder(completion), port: 0, accessToken: Self.token)
    try server.start()
    defer { try? server.stop() }
    let port = UInt16(try #require(server.endpoint?.port).description) ?? 0
    var object: [String: Any] = ["model": "fixture-model", "stream": stream, "max_tokens": 16, "messages": [["role": "user", "content": "hi"]]]
    if let kwargs { object["chat_template_kwargs"] = kwargs }
    for (key, value) in extra { object[key] = value }
    let body = String(decoding: try JSONSerialization.data(withJSONObject: object), as: UTF8.self)
    return try StreamKeepaliveRow2213Tests.exchange(port, path: path, timeout: 5, body: body, token: Self.token).text
  }

  static func truncated(text: String = "", finish: String = "length") -> LocalChatCompletion {
    var completion = LocalChatCompletion(text: text, promptTokens: 5, outputTokens: 9, finishReason: finish)
    completion.reasoning = reasoning
    return completion
  }

  /// The chat message of a non-streamed reply, and the content and reasoning deltas of a streamed one.
  static func message(_ reply: String) throws -> [String: Any] {
    let json = try #require(reply.range(of: "\r\n\r\n").map { String(reply[$0.upperBound...]) })
    let object = try #require(try JSONSerialization.jsonObject(with: Data(json.utf8)) as? [String: Any])
    return try #require((object["choices"] as? [[String: Any]])?.first?["message"] as? [String: Any])
  }

  static func deltas(_ reply: String) -> (content: String, reasoning: String, finish: String) {
    var result = (content: "", reasoning: "", finish: "")
    for part in reply.components(separatedBy: "data: ").dropFirst() {
      guard let line = part.split(whereSeparator: \.isNewline).first,
        let object = try? JSONSerialization.jsonObject(with: Data(line.utf8)) as? [String: Any],
        let choice = (object["choices"] as? [[String: Any]])?.first else { continue }
      let delta = choice["delta"] as? [String: Any] ?? [:]
      result.content += delta["content"] as? String ?? ""
      result.reasoning += delta["reasoning_content"] as? String ?? ""
      if let finish = choice["finish_reason"] as? String { result.finish = finish }
    }
    return result
  }

  @Test func anEmptyAnswerAfterFinishedReasoningCarriesTheReasoningAsContent() throws {
    let message = try Self.message(try exchange(Self.truncated(finish: "stop"), stream: false))
    #expect(message["content"] as? String == Self.reasoning && message["reasoning_content"] as? String == Self.reasoning, "\(message)")
    let streamed = Self.deltas(try exchange(Self.truncated(finish: "stop"), stream: true))
    #expect(streamed.content == Self.reasoning && streamed.reasoning == Self.reasoning && streamed.finish == "stop", "\(streamed)")
  }

  /// Coordinator decision 2026-11-09 (row 2459): a reply cut at the length limit inside the thinking block has an
  /// EMPTY content on every route and for every reasoning model; the reasoning is never copied into it.
  @Test func aReplyCutInsideTheThinkingBlockHasEmptyContent() throws {
    let message = try Self.message(try exchange(Self.truncated(), stream: false))
    #expect(message["content"] as? String == "" && message["reasoning_content"] as? String == Self.reasoning, "\(message)")
    let streamed = Self.deltas(try exchange(Self.truncated(), stream: true))
    #expect(streamed.content.isEmpty && streamed.reasoning == Self.reasoning && streamed.finish == "length", "\(streamed)")
    let explicitTrue = try Self.message(try exchange(Self.truncated(), stream: false, kwargs: ["force_nonempty_content": true]))
    #expect(explicitTrue["content"] as? String == "", "the fallback never applies to a length stop")
    let request = try LocalAPIRequest(body: JSONSerialization.data(withJSONObject: ["model": "m", "chat_template_kwargs": ["enable_thinking": true],
      "messages": [["role": "user", "content": "hi"]]]), anthropic: false).inference
    #expect(request.forceNonemptyContent)
    #expect(request.answerText(Self.truncated()) == "")
    #expect(request.answerText(Self.truncated(text: "Blue.")) == "Blue.", "text after the thinking block is kept")
    #expect(request.answerText(Self.truncated(finish: "stop")) == Self.reasoning, "a finished-but-empty reply keeps the row 2261 fallback")
  }

  @Test func aWhitespaceOnlyAnswerAfterReasoningCountsAsEmpty() throws {
    let message = try Self.message(try exchange(Self.truncated(text: " \n", finish: "stop"), stream: false))
    #expect(message["content"] as? String == Self.reasoning)
    let cut = try Self.message(try exchange(Self.truncated(text: " \n", finish: "length"), stream: false))
    #expect((cut["content"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
  }

  @Test func forceNonemptyContentFalseKeepsTheReasoningOnlyReply() throws {
    let kwargs: [String: Any] = ["force_nonempty_content": false]
    let message = try Self.message(try exchange(Self.truncated(), stream: false, kwargs: kwargs))
    #expect(message["content"] as? String == "" && message["reasoning_content"] as? String == Self.reasoning, "\(message)")
    let streamed = Self.deltas(try exchange(Self.truncated(), stream: true, kwargs: kwargs))
    #expect(streamed.content.isEmpty && streamed.reasoning == Self.reasoning, "\(streamed)")
    let explicitTrue = try Self.message(try exchange(Self.truncated(finish: "stop"), stream: false, kwargs: ["force_nonempty_content": true]))
    #expect(explicitTrue["content"] as? String == Self.reasoning)
  }

  @Test func aRealAnswerAToolCallAndATypedToolCallInReasoningAreLeftAlone() throws {
    let answered = try Self.message(try exchange(Self.truncated(text: "Blue.", finish: "stop"), stream: false))
    #expect(answered["content"] as? String == "Blue.")
    var withCall = LocalChatCompletion(text: "", promptTokens: 5, outputTokens: 9, finishReason: "tool_calls",
      toolCalls: [LocalToolCall(id: "call_1", name: "lookup", arguments: "{}")])
    withCall.reasoning = Self.reasoning
    let tools: [String: Any] = ["tools": [["type": "function", "function": ["name": "lookup", "parameters": ["type": "object", "properties": [String: Any]()]]]]]
    let called = try Self.message(try exchange(withCall, stream: false, extra: tools))
    #expect(called["content"] is NSNull && called["tool_calls"] != nil, "\(called)")
    let typed = try Self.message(try exchange(Self.truncated(finish: "tool_call_in_reasoning"), stream: false))
    #expect(typed["content"] as? String == "", "\(typed)")
    let typedStream = Self.deltas(try exchange(Self.truncated(finish: "tool_call_in_reasoning"), stream: true))
    #expect(typedStream.content.isEmpty && typedStream.finish == "tool_call_in_reasoning")
  }

  @Test func theMessagesRouteStillReturnsAThinkingBlockOnly() throws {
    let reply = try exchange(Self.truncated(), path: "/v1/messages", stream: false)
    #expect(reply.contains("\"type\":\"thinking\"") && !reply.contains("\"type\":\"text\""), "\(reply.suffix(300))")
  }

  @Test func theFlagMustBeABooleanAndIsAcceptedBesideEnableThinking() throws {
    func parse(_ kwargs: [String: Any]) throws -> LocalAPIRequest {
      try LocalAPIRequest(body: JSONSerialization.data(withJSONObject: ["model": "m", "chat_template_kwargs": kwargs,
        "messages": [["role": "user", "content": "hi"]]]), anthropic: false)
    }
    #expect(try parse(["force_nonempty_content": false]).inference.forceNonemptyContent == false)
    #expect(try parse(["enable_thinking": true, "force_nonempty_content": true]).inference.forceNonemptyContent)
    #expect(try parse(["enable_thinking": true]).inference.forceNonemptyContent, "on by default")
    #expect(throws: LocalAPIInputError.self) { _ = try parse(["force_nonempty_content": "no"]) }
    #expect(throws: LocalAPIInputError.self) { _ = try parse(["other": 1]) }
  }
}

@Suite struct ReasoningToolCallRecoveryRow2258Tests {
  static let tools: [[String: any Sendable]] = [["type": "function", "function": ["name": "get_weather", "description": "Weather",
    "parameters": ["type": "object", "properties": ["city": ["type": "string"]], "required": ["city"]] as [String: any Sendable]] as [String: any Sendable]]]
  static let jsonCall = "<tool_call>\n{\"name\": \"get_weather\", \"arguments\": {\"city\": \"Paris\"}}\n</tool_call>"
  static let xmlCall = "<tool_call>\n<function=get_weather>\n<parameter=city>\nParis\n</parameter>\n</function>\n</tool_call>"

  @Test func completeBlocksInTheReasoningAreParsedWithTheModelsFormat() {
    let json = NativeReasoningToolCallRecovery.calls(in: "Let me look. \(Self.jsonCall)", format: .json, tools: Self.tools)
    #expect(json?.map(\.name) == ["get_weather"] && json?.first?.arguments == #"{"city":"Paris"}"#, "\(String(describing: json))")
    let xml = NativeReasoningToolCallRecovery.calls(in: "Hmm.\n\(Self.xmlCall)\n", format: .qwen35, tools: Self.tools)
    #expect(xml?.map(\.name) == ["get_weather"] && xml?.first?.arguments == #"{"city":"Paris"}"#, "\(String(describing: xml))")
    let two = NativeReasoningToolCallRecovery.calls(in: "\(Self.jsonCall) then \(Self.jsonCall)", format: .json, tools: Self.tools)
    #expect(two?.count == 2 && Set(two?.map(\.id) ?? []).count == 2)
  }

  @Test func anythingThatIsNotOneCompleteDeclaredCallLeavesTheReasoningAlone() {
    func recover(_ text: String, _ format: ToolCallFormat = .json) -> [LocalToolCall]? {
      NativeReasoningToolCallRecovery.calls(in: text, format: format, tools: Self.tools)
    }
    #expect(recover("no call here") == nil)
    #expect(recover("<tool_call>\n{\"name\": \"get_weather\", \"arguments\": {\"city\": \"Par") == nil, "an unfinished block")
    #expect(recover("<tool_call>\n{\"name\": \"launch\", \"arguments\": {}}\n</tool_call>") == nil, "an undeclared tool")
    #expect(recover("<tool_call>\n{\"name\": \"get_weather\", \"arguments\": \n</tool_call>") == nil, "a malformed block")
    #expect(recover("\(Self.jsonCall) and <tool_call>junk</tool_call>") == nil, "one bad block voids the recovery")
    #expect(recover(Self.jsonCall, .gemma4) == nil, "a format not framed by tool_call tags")
    #expect(NativeReasoningToolCallRecovery.calls(in: Self.jsonCall, format: .json, tools: []) == nil, "no declared tools")
    #expect(recover(String(repeating: Self.jsonCall, count: 65)) == nil, "more than 64 calls")
  }
}


/// Row 2461: for a family whose prompt opens the reasoning span (Flint, LFM2.5), reasoning still open at a length stop stays
/// in the reasoning field: it is not copied into `content` and a half-written tool envelope in it is not a call.
@Suite(.serialized) struct PromptOwnedReasoningRow2461Tests {
  static let envelope = ["I should call it. <tool_", "call>{\"name\": \"get_weather\", \"argu"]

  func reply(owned: Bool, stream: Bool, finish: String = "length", kwargs: [String: Any]? = nil) throws -> String {
    var completion = LocalChatCompletion(text: "", promptTokens: 5, outputTokens: 9, finishReason: finish)
    completion.reasoning = Self.envelope.joined()
    let responder = ScriptedReasoningResponder(completion)
    responder.ownsReasoning = owned
    responder.reasoningChunks = Self.envelope
    let server = LocalModelServer(responder: responder, port: 0, accessToken: ReasoningFallbackRow2261Tests.token)
    try server.start()
    defer { try? server.stop() }
    let port = UInt16(try #require(server.endpoint?.port).description) ?? 0
    var object: [String: Any] = ["model": "fixture-model", "stream": stream, "max_tokens": 16,
      "messages": [["role": "user", "content": "weather?"]],
      "tools": [["type": "function", "function": ["name": "get_weather", "parameters": ["type": "object", "properties": ["city": ["type": "string"]]]]]]]
    if let kwargs { object["chat_template_kwargs"] = kwargs }
    let body = String(decoding: try JSONSerialization.data(withJSONObject: object), as: UTF8.self)
    return try StreamKeepaliveRow2213Tests.exchange(port, path: "/v1/chat/completions", timeout: 5, body: body, token: ReasoningFallbackRow2261Tests.token).text
  }

  @Test func streamedLengthStopKeepsReasoningOutOfContentAndToolCalls() throws {
    let text = try reply(owned: true, stream: true)
    let parts = ReasoningFallbackRow2261Tests.deltas(text)
    #expect(parts.content.isEmpty)
    #expect(parts.reasoning == Self.envelope.joined())
    #expect(parts.finish == "length")
    #expect(!text.contains("tool_calls"))
  }

  @Test func nonStreamedLengthStopKeepsReasoningOutOfContent() throws {
    let message = try ReasoningFallbackRow2261Tests.message(try reply(owned: true, stream: false))
    #expect((message["content"] as? String ?? "").isEmpty)
    #expect(message["reasoning_content"] as? String == Self.envelope.joined())
    #expect(message["tool_calls"] == nil)
  }

  @Test func otherFamiliesKeepTheRow2261FallbackAndAStopStillFallsBack() throws {
    let other = try ReasoningFallbackRow2261Tests.message(try reply(owned: false, stream: false))
    #expect(other["content"] as? String == Self.envelope.joined())
    let stopped = try ReasoningFallbackRow2261Tests.message(try reply(owned: true, stream: false, finish: "stop"))
    #expect(stopped["content"] as? String == Self.envelope.joined())
  }

  @Test func theFamilyIsReadFromTheCheckpointsConfig() async throws {
    func owns(_ modelType: String?) async throws -> Bool {
      let directory = FileManager.default.temporaryDirectory.appendingPathComponent("row2461-" + UUID().uuidString)
      try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
      defer { try? FileManager.default.removeItem(at: directory) }
      if let modelType { try Data("{\"model_type\": \"\(modelType)\"}".utf8).write(to: directory.appendingPathComponent("config.json")) }
      return await EngineCheckpointDefaults.promptOwnsReasoning(directory: directory)
    }
    #expect(try await owns("flint"))
    #expect(try await owns("lfm2"))
    #expect(try await owns("lfm2_moe"))
    #expect(try await !owns("qwen3"))
    #expect(try await !owns(nil))
  }
}
