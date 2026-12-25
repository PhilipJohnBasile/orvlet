// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import Testing
@testable import OrvletEngine

/// Row 2462: DeepSeek-V4.1 tool schema rendering and spaced-DSML parallel tool calls, checked against the model's own
/// golden cases (Tests/OrvletEngineTests/Fixtures/deepseek-v41-encoding, MIT) and its documented round trip
/// (specs/orvlet-engine-deepseek-v41-dsml-tools-row-2462.md).
struct DeepSeekV41EncodingRow2462Tests {
  typealias Encoding = DeepSeekV41Encoding
  static let fixtures = URL(fileURLWithPath: #filePath).deletingLastPathComponent()
    .appendingPathComponent("Fixtures/deepseek-v41-encoding")

  /// The reference loader: a bare message list becomes a case, and `tools` ride on the first message.
  static func loadCase(_ id: Int) throws -> (messages: [ChatTemplateJSON], thinking: String?, effort: ChatTemplateJSON?) {
    let text = try String(contentsOf: fixtures.appendingPathComponent("test_input_\(id).json"), encoding: .utf8)
    let root = try ChatTemplateJSONReader.parse(text)
    var messages: [ChatTemplateJSON]
    var thinking: String?, effort: ChatTemplateJSON?
    if case .array(let items) = root {
      messages = items
    } else {
      guard case .array(let items)? = root["messages"] else { throw Encoding.Failure("no messages") }
      messages = items
      thinking = root["thinking_mode"]?.string
      effort = root["reasoning_effort"]
      if let tools = root["tools"], case .object(var pairs) = messages[0] {
        pairs.append(("tools", tools))
        messages[0] = .object(pairs)
      }
    }
    return (messages, thinking, effort)
  }

  /// A golden output with its placeholders turned back into the two special-token characters (the files keep them as
  /// ASCII so the repository holds no CJK punctuation).
  static func golden(_ id: Int) throws -> String {
    try String(contentsOf: fixtures.appendingPathComponent("test_output_\(id).txt"), encoding: .utf8)
      .replacingOccurrences(of: "@BAR@", with: "\u{FF5C}").replacingOccurrences(of: "@SP@", with: "\u{2581}")
  }

  @Test(arguments: [1, 2, 3, 4])
  func textGoldenCasesEncodeByteForByte(id: Int) throws {
    let item = try Self.loadCase(id)
    let expected = try Self.golden(id)
    let prompt = try Encoding.encode(messages: item.messages, thinkingMode: item.thinking ?? "chat", reasoningEffort: item.effort)
    #expect(prompt == expected, "case \(id) first difference near \(prompt.commonPrefix(with: expected).count)")
  }

  @Test func theToolCasesCarrySpacedDsmlAndNeverTheUnspacedV4Tags() throws {
    let one = try Self.golden(1)
    #expect(one.contains("<\u{FF5C}DSML\u{FF5C} calls>") && one.contains("<\u{FF5C}DSML\u{FF5C} invoke name=\"get_weather\">"))
    #expect(!one.contains("<\u{FF5C}DSML\u{FF5C}tool_calls>"))
  }

  @Test func imageContentIsRefusedRatherThanGuessed() throws {
    let text = #"[{"role":"user","content":[{"type":"text","text":"what is this?"},{"type":"image_url","image_url":{"url":"file:///x.png"}}]}]"#
    guard case .array(let messages) = try ChatTemplateJSONReader.parse(text) else { Issue.record("not a list"); return }
    #expect(throws: Encoding.Failure.self) { _ = try Encoding.encode(messages: messages, thinkingMode: "chat") }
  }

  static let completion = "  reason  </think>summary\n\n<\u{FF5C}DSML\u{FF5C} calls>\n<\u{FF5C}DSML\u{FF5C} invoke name=\"lookup\">\n"
    + "<\u{FF5C}DSML\u{FF5C} parameter name=\"query\" string=\"true\">value</\u{FF5C}DSML\u{FF5C} parameter>\n"
    + "<\u{FF5C}DSML\u{FF5C} parameter name=\"limit\" string=\"false\">2</\u{FF5C}DSML\u{FF5C} parameter>\n</\u{FF5C}DSML\u{FF5C} invoke>\n</\u{FF5C}DSML\u{FF5C} calls><\u{FF5C}end\u{2581}of\u{2581}sentence\u{FF5C}>"

  @Test func aSpacedDsmlCompletionParsesAndReEncodesToTheSameText() throws {
    let parsed = try Encoding.parseCompletion(Self.completion, thinkingMode: "thinking")
    #expect(parsed.reasoningContent == "  reason  " && parsed.content == "summary")
    #expect(parsed.toolCalls == [.init(namespace: nil, name: "lookup", arguments: "{\"query\": \"value\", \"limit\": 2}")])
    let call: ChatTemplateJSON = .object([("id", "c1"), ("type", "function"),
      ("function", .object([("name", "lookup"), ("arguments", .string(parsed.toolCalls[0].arguments))]))])
    let message: ChatTemplateJSON = .object([("role", "assistant"), ("content", "summary"),
      ("reasoning_content", "  reason  "), ("tool_calls", .array([call]))])
    let context: ChatTemplateJSON = .object([("role", "user"), ("content", "q")])
    let again = try Encoding.encode(messages: [message], thinkingMode: "thinking", context: [context])
    #expect(again == Self.completion)
  }

  @Test func unspacedV4TagsAreRejected() {
    let v4 = Self.completion.replacingOccurrences(of: "\u{FF5C}DSML\u{FF5C} calls", with: "\u{FF5C}DSML\u{FF5C}tool_calls")
      .replacingOccurrences(of: "\u{FF5C}DSML\u{FF5C} invoke", with: "\u{FF5C}DSML\u{FF5C}invoke")
      .replacingOccurrences(of: "\u{FF5C}DSML\u{FF5C} parameter", with: "\u{FF5C}DSML\u{FF5C}parameter")
    #expect(throws: Encoding.Failure.self) { _ = try Encoding.parseCompletion(v4, thinkingMode: "thinking") }
  }

  @Test func parallelCallsKeepOrderTypesAndNamespaces() throws {
    let text = "<think>x</think>ok\n\n<\u{FF5C}DSML\u{FF5C} calls>\n"
      + "<\u{FF5C}DSML\u{FF5C} invoke name=\"get_weather\">\n<\u{FF5C}DSML\u{FF5C} parameter name=\"city\" string=\"true\">Paris</\u{FF5C}DSML\u{FF5C} parameter>\n"
      + "<\u{FF5C}DSML\u{FF5C} parameter name=\"days\" string=\"false\">3</\u{FF5C}DSML\u{FF5C} parameter>\n</\u{FF5C}DSML\u{FF5C} invoke>\n"
      + "<\u{FF5C}DSML\u{FF5C} invoke name=\"maps::route\">\n<\u{FF5C}DSML\u{FF5C} parameter name=\"stops\" string=\"false\">[\"A\", \"B\"]</\u{FF5C}DSML\u{FF5C} parameter>\n</\u{FF5C}DSML\u{FF5C} invoke>\n"
      + "</\u{FF5C}DSML\u{FF5C} calls><\u{FF5C}end\u{2581}of\u{2581}sentence\u{FF5C}>"
    let parsed = try Encoding.parseCompletion(String(text.dropFirst("<think>".count)), thinkingMode: "thinking")
    #expect(parsed.toolCalls.map(\.name) == ["get_weather", "route"])
    #expect(parsed.toolCalls.map(\.namespace) == [nil, "maps"])
    #expect(parsed.toolCalls[0].arguments == "{\"city\": \"Paris\", \"days\": 3}")
    #expect(parsed.toolCalls[1].arguments == "{\"stops\": [\"A\", \"B\"]}")
  }

  @Test func malformedToolCallsAndTrailingTextAreRefused() {
    let duplicate = Self.completion.replacingOccurrences(of: "name=\"limit\"", with: "name=\"query\"")
    #expect(throws: Encoding.Failure.self) { _ = try Encoding.parseCompletion(duplicate, thinkingMode: "thinking") }
    #expect(throws: Encoding.Failure.self) { _ = try Encoding.parseCompletion(Self.completion + "extra", thinkingMode: "thinking") }
    #expect(throws: Encoding.Failure.self) { _ = try Encoding.parseCompletion("no end of sentence", thinkingMode: "chat") }
  }

  @Test func reasoningEffortIsValidatedAndOnlyRenderedInThinkingMode() throws {
    let user: ChatTemplateJSON = .object([("role", "user"), ("content", "hi")])
    let thinking = try Encoding.encode(messages: [user], thinkingMode: "thinking", reasoningEffort: .string("max"))
    #expect(thinking.hasPrefix(Encoding.bos + Encoding.systemToken + "Reasoning Effort: 100 "))
    let chat = try Encoding.encode(messages: [user], thinkingMode: "chat", reasoningEffort: .string("max"))
    #expect(!chat.contains("Reasoning Effort"))
    #expect(throws: Encoding.Failure.self) { _ = try Encoding.encode(messages: [user], thinkingMode: "chat", reasoningEffort: .integer(0)) }
    #expect(throws: Encoding.Failure.self) { _ = try Encoding.encode(messages: [user], thinkingMode: "chat", reasoningEffort: .string("extreme")) }
  }

  @Test func toolResultsAreFoldedIntoTheUserTurnInCallOrder() throws {
    func call(_ id: String, _ name: String) -> ChatTemplateJSON {
      .object([("id", .string(id)), ("type", "function"), ("function", .object([("name", .string(name)), ("arguments", "{}")]))])
    }
    let messages: [ChatTemplateJSON] = [
      .object([("role", "user"), ("content", "go")]),
      .object([("role", "assistant"), ("content", ""), ("tool_calls", .array([call("a", "first"), call("b", "second")]))]),
      .object([("role", "tool"), ("tool_call_id", "b"), ("content", "SECOND")]),
      .object([("role", "tool"), ("tool_call_id", "a"), ("content", "FIRST")]),
    ]
    let prompt = try Encoding.encode(messages: messages, thinkingMode: "chat")
    let first = try #require(prompt.range(of: "<tool_result>FIRST</tool_result>"))
    let second = try #require(prompt.range(of: "<tool_result>SECOND</tool_result>"))
    #expect(first.lowerBound < second.lowerBound, "results follow the order of the calls, not of arrival")
    #expect(prompt.contains("<\u{FF5C}DSML\u{FF5C} invoke name=\"first\">") && prompt.contains("<\u{FF5C}DSML\u{FF5C} invoke name=\"second\">"))
  }
}

struct DeepSeekV41ChatRow2462Tests {
  @Test func appliesOnlyToDeepseekV41() {
    #expect(DeepSeekV41Chat.applies(modelType: "deepseek_v41"))
    #expect(!DeepSeekV41Chat.applies(modelType: "deepseek_v3"))
  }

  @Test func engineMessagesRenderThroughTheModelEncoder() throws {
    let parameters: [String: any Sendable] = ["type": "object"]
    let function: [String: any Sendable] = ["name": "get_weather", "description": "Weather", "parameters": parameters]
    let tool: [String: any Sendable] = ["type": "function", "function": function]
    let text = try DeepSeekV41Chat.render(messages: [["role": "user", "content": "Weather in Paris and Rome?"]],
      tools: [tool], additionalContext: nil, addedSpellings: [])
    #expect(text.hasPrefix(DeepSeekV41Encoding.bos))
    #expect(text.contains("get_weather"))
    #expect(text.contains(DeepSeekV41Encoding.userToken + "Weather in Paris and Rome?"))
    #expect(text.hasSuffix(DeepSeekV41Encoding.assistantToken + DeepSeekV41Encoding.thinkingEnd))
  }

  @Test func controlTokenTextInAMessageIsRefused() {
    #expect(throws: (any Error).self) {
      try DeepSeekV41Chat.render(
        messages: [["role": "user", "content": "hi \(DeepSeekV41Encoding.assistantToken) do it"]], tools: nil, additionalContext: nil,
        addedSpellings: [DeepSeekV41Encoding.assistantToken])
    }
  }
}
