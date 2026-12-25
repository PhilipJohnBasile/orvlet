// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLXLMCommon
import Testing
@testable import OrvletEngine

/// Golden fixtures written from OpenAI's public Harmony response-format description
/// (specs/orvlet-engine-harmony-and-tokenizer-repairs.md).
@Suite struct HarmonyPromptTests {
  private let date = "2026-10-06"
  private let systemHeader = "You are ChatGPT, a large language model trained by OpenAI.\nKnowledge cutoff: 2024-06\nCurrent date: 2026-10-06\n\n"
  private let channels = "# Valid channels: analysis, commentary, final. Channel must be included for every message."

  private let weatherTool: [String: any Sendable] = ["type": "function", "function": [
    "name": "get_current_weather",
    "description": "Gets the current weather in the provided location.",
    "parameters": [
      "type": "object",
      "properties": [
        "location": ["type": "string", "description": "The city and state, e.g. San Francisco, CA"] as [String: any Sendable],
        "format": ["type": "string", "enum": ["celsius", "fahrenheit"], "default": "celsius"] as [String: any Sendable],
      ] as [String: any Sendable],
      "required": ["location"],
    ] as [String: any Sendable],
  ] as [String: any Sendable]]
  private let locationTool: [String: any Sendable] = ["type": "function", "function": [
    "name": "get_location", "description": "Gets the location of the user.",
    "parameters": ["type": "object", "properties": [String: any Sendable]()] as [String: any Sendable],
  ] as [String: any Sendable]]

  /// Every text segment encodes to the single id 1, so the golden ids pin the special-token frame.
  private func ids(_ segments: [HarmonyPrompt.Segment]) throws -> [Int] {
    try HarmonyPrompt.tokens(of: segments, specialID: { $0.publicID }, encode: { _ in [1] })
  }

  @Test func plainChatGolden() throws {
    let segments = HarmonyPrompt.render(messages: [
      ["role": "system", "content": "Be brief."], ["role": "user", "content": "Hi"],
    ], tools: nil, effort: .medium, date: date)
    #expect(HarmonyPrompt.text(of: segments) ==
      "<|start|>system<|message|>\(systemHeader)Reasoning: medium\n\n\(channels)<|end|>"
      + "<|start|>developer<|message|># Instructions\n\nBe brief.<|end|>"
      + "<|start|>user<|message|>Hi<|end|>"
      + "<|start|>assistant")
    #expect(try ids(segments) == [
      200006, 1, 200008, 1, 200007,
      200006, 1, 200008, 1, 200007,
      200006, 1, 200008, 1, 200007,
      200006, 1,
    ])
  }

  @Test func noInstructionsNoToolsOmitsDeveloperAndRendersEachEffort() throws {
    for effort in [HarmonyPrompt.Effort.low, .medium, .high] {
      let segments = HarmonyPrompt.render(messages: [["role": "user", "content": "Hi"]], tools: nil, effort: effort, date: date)
      #expect(HarmonyPrompt.text(of: segments) ==
        "<|start|>system<|message|>\(systemHeader)Reasoning: \(effort.rawValue)\n\n\(channels)<|end|>"
        + "<|start|>user<|message|>Hi<|end|><|start|>assistant")
    }
  }

  @Test func toolsGoToTheDeveloperNamespace() throws {
    let segments = HarmonyPrompt.render(messages: [
      ["role": "system", "content": "Use tools."], ["role": "user", "content": "Weather?"],
    ], tools: [weatherTool, locationTool], effort: .high, date: date)
    #expect(HarmonyPrompt.text(of: segments) ==
      "<|start|>system<|message|>\(systemHeader)Reasoning: high\n\n\(channels)\n"
      + "Calls to these tools must go to the commentary channel: 'functions'.<|end|>"
      + "<|start|>developer<|message|># Instructions\n\nUse tools.\n\n# Tools\n\n## functions\n\nnamespace functions {\n\n"
      + "// Gets the current weather in the provided location.\n"
      + "type get_current_weather = (_: {\n"
      + "format?: \"celsius\" | \"fahrenheit\", // default: celsius\n"
      + "// The city and state, e.g. San Francisco, CA\n"
      + "location: string,\n"
      + "}) => any;\n\n"
      + "// Gets the location of the user.\n"
      + "type get_location = () => any;\n\n"
      + "} // namespace functions<|end|>"
      + "<|start|>user<|message|>Weather?<|end|><|start|>assistant")
  }

  @Test func toolHistoryUsesCommentaryRecipientsAndCallTerminator() throws {
    let segments = HarmonyPrompt.render(messages: [
      ["role": "user", "content": "Weather in SF?"],
      ["role": "assistant", "content": "Checking.", "tool_calls": [[
        "type": "function", "id": "c1",
        "function": ["name": "get_current_weather", "arguments": ["location": "SF"] as [String: any Sendable]] as [String: any Sendable],
      ] as [String: any Sendable]]],
      ["role": "tool", "content": "{\"temp\":20}", "tool_call_id": "c1"],
      ["role": "assistant", "content": "It is 20 degrees."],
      ["role": "user", "content": "Thanks"],
    ], tools: [weatherTool], effort: .low, date: date)
    let text = HarmonyPrompt.text(of: segments)
    let history = String(text[text.range(of: "<|start|>user<|message|>Weather in SF?")!.lowerBound...])
    #expect(history ==
      "<|start|>user<|message|>Weather in SF?<|end|>"
      + "<|start|>assistant<|channel|>commentary<|message|>Checking.<|end|>"
      + "<|start|>assistant<|channel|>commentary to=functions.get_current_weather <|constrain|>json<|message|>{\"location\":\"SF\"}<|call|>"
      + "<|start|>functions.get_current_weather to=assistant<|channel|>commentary<|message|>{\"temp\":20}<|end|>"
      + "<|start|>assistant<|channel|>final<|message|>It is 20 degrees.<|end|>"
      + "<|start|>user<|message|>Thanks<|end|>"
      + "<|start|>assistant")
    let golden = try ids(segments)
    // The tool call message: <|start|> assistant <|channel|> header <|constrain|> json <|message|> args <|call|>.
    let call = [200006, 1, 200005, 1, 200003, 1, 200008, 1, 200012]
    #expect(golden.indices.contains { golden[$0...].starts(with: call) })
    #expect(golden.suffix(2) == [200006, 1])
  }

  @Test func effortMappingAndStopTokens() {
    #expect(HarmonyPrompt.effort(thinking: false, requested: "high") == .high)
    #expect(HarmonyPrompt.effort(thinking: false, requested: nil) == .low)
    #expect(HarmonyPrompt.effort(thinking: nil, requested: nil) == .medium)
    #expect(HarmonyPrompt.effort(thinking: true, requested: nil) == .medium)
    #expect(HarmonyPrompt.effort(thinking: true, requested: "minimal") == .low)
    #expect(HarmonyPrompt.effort(thinking: true, requested: "low") == .low)
    #expect(HarmonyPrompt.effort(thinking: true, requested: "medium") == .medium)
    #expect(HarmonyPrompt.effort(thinking: true, requested: "high") == .high)
    #expect(HarmonyPrompt.stopTokens.map(\.publicID) == [200002, 200012])
    #expect(!HarmonyPrompt.stopTokens.contains(.end))
    #expect(HarmonyPrompt.applies(toolCallFormat: .gptOSS, modelType: nil))
    #expect(HarmonyPrompt.applies(toolCallFormat: nil, modelType: "gpt_oss"))
    #expect(!HarmonyPrompt.applies(toolCallFormat: .json, modelType: "qwen3"))
  }

  @Test func conversationDateIsTheLocalCalendarDay() {
    var calendar = Calendar(identifier: .gregorian)
    calendar.timeZone = TimeZone(identifier: "America/New_York")!
    let date = ISO8601DateFormatter().date(from: "2026-10-07T02:30:00Z")!
    #expect(HarmonyPrompt.conversationDate(date, calendar: calendar) == "2026-10-06")
  }

  @Test func missingSpecialTokenRefusesTheRender() {
    let segments = HarmonyPrompt.render(messages: [["role": "user", "content": "Hi"]], tools: nil, effort: .low, date: date)
    #expect(throws: CoreFailure.self) {
      _ = try HarmonyPrompt.tokens(of: segments, specialID: { $0 == .message ? nil : $0.publicID }, encode: { _ in [] })
    }
  }

  @Test func harmonyThinkingContextCarriesEffortAndDate() throws {
    let configuration = ModelConfiguration(directory: URL(fileURLWithPath: "/models/gpt-oss"), toolCallFormat: .gptOSS)
    let date = ISO8601DateFormatter().date(from: "2026-10-06T12:00:00Z")!
    let on = try NativeChatInput.thinkingContext(configuration: configuration, thinking: true, effort: "high", date: date)
    #expect(on?[HarmonyPrompt.effortKey] as? String == "high")
    #expect((on?[HarmonyPrompt.dateKey] as? String)?.count == 10)
    let off = try NativeChatInput.thinkingContext(configuration: configuration, thinking: false, effort: nil, date: date)
    #expect(off?[HarmonyPrompt.effortKey] as? String == "low")
  }
}

@Suite struct HarmonyOutputParserTests {
  private let table: [Int: String] = [
    1: "analysis", 2: "final", 3: "Thinking", 4: " more", 5: "Hello", 6: "!", 7: "commentary",
    8: " to=functions.get_current_weather", 9: "json", 10: "{\"location\":", 11: "\"SF\"}", 12: "assistant",
    13: " to=functions.unknown", 14: "{oops", 15: " to=browser.open", 16: "Line\n",
  ]
  private let ids = HarmonyOutputParser.SpecialIDs.publicHarmony
  private func parser(tools: Set<String> = ["get_current_weather"]) -> HarmonyOutputParser {
    let table = table
    return HarmonyOutputParser(ids: ids, toolNames: tools) { tokens in
      var text = "", index = 0
      while index < tokens.count {
        if tokens[index] == 20, index + 1 < tokens.count, tokens[index + 1] == 21 { text += "é"; index += 2; continue }
        text += tokens[index] == 20 ? "\u{FFFD}" : table[tokens[index]] ?? ""
        index += 1
      }
      return text
    }
  }
  private func run(_ tokens: [Int], tools: Set<String> = ["get_current_weather"]) -> [HarmonyOutputParser.Event] {
    var parser = parser(tools: tools)
    return tokens.flatMap { parser.append($0) } + parser.finish()
  }

  @Test func analysisThenFinalSplitsReasoningFromAnswer() {
    let events = run([ids.channel, 1, ids.message, 3, 4, ids.end,
      ids.start, 12, ids.channel, 2, ids.message, 5, 6, ids.returnToken])
    #expect(events == [.reasoning("Thinking"), .reasoning(" more"), .answer("Hello"), .answer("!")])
  }

  @Test func answerWithoutTheReturnTokenIsClosedAtFinish() {
    // The token loop stops at <|return|> without handing it over.
    #expect(run([ids.channel, 2, ids.message, 16, 5]) == [.answer("Line\n"), .answer("Hello")])
  }

  @Test func commentaryToAFunctionIsAToolCall() {
    let call = [ids.channel, 7, 8, ids.constrain, 9, ids.message, 10, 11]
    let expected: [HarmonyOutputParser.Event] = [.toolCall(name: "get_current_weather", arguments: "{\"location\":\"SF\"}")]
    #expect(run(call) == expected)
    #expect(run(call + [ids.call]) == expected)
    // Recipient written in the role part of the header.
    #expect(run([8, ids.channel, 7, ids.constrain, 9, ids.message, 10, 11, ids.call]) == expected)
  }

  @Test func reasoningThenToolCall() {
    let events = run([ids.channel, 1, ids.message, 3, ids.end,
      ids.start, 12, ids.channel, 7, 8, ids.constrain, 9, ids.message, 10, 11, ids.call])
    #expect(events == [.reasoning("Thinking"), .toolCall(name: "get_current_weather", arguments: "{\"location\":\"SF\"}")])
  }

  @Test func preambleWithoutRecipientIsAnswer() {
    #expect(run([ids.channel, 7, ids.message, 5, ids.end]) == [.answer("Hello")])
  }

  @Test func undeclaredBuiltInOrInvalidCallsAreRejected() {
    #expect(run([ids.channel, 7, 13, ids.message, 10, 11, ids.call])
      == [.rejected(reason: .undeclaredTool, toolName: "unknown", raw: "{\"location\":\"SF\"}")])
    #expect(run([ids.channel, 7, 15, ids.message, 10, 11, ids.call])
      == [.rejected(reason: .undeclaredTool, toolName: "browser.open", raw: "{\"location\":\"SF\"}")])
    #expect(run([ids.channel, 7, 8, ids.message, 14, ids.call])
      == [.rejected(reason: .invalidArguments, toolName: "get_current_weather", raw: "{oops")])
  }

  @Test func partialUTF8IsHeldUntilComplete() {
    var parser = parser()
    _ = parser.append(ids.channel); _ = parser.append(2); _ = parser.append(ids.message)
    #expect(parser.append(20).isEmpty)
    #expect(parser.append(21) == [.answer("é")])
  }

  @Test func headerAndSpecialTokensNeverReachTheAnswer() {
    let events = run([ids.channel, 2, ids.message, 5, ids.returnToken, 6, 6])
    #expect(events == [.answer("Hello")])
    #expect(run([ids.channel, 2, ids.message, 5, ids.channel, ids.message, ids.constrain, 6]) == [.answer("Hello"), .answer("!")])
  }
}
