// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Testing
@testable import OrvletEngine

struct HistoricalThinkingTests {
  @Test func completedAnswerChangesOnlyInTheRenderCopy() {
    var answer = LocalChatMessage(role: .assistant, content: "<think>work</think>42")
    answer.reasoning = "private"
    let messages = [LocalChatMessage(role: .user, content: "<think>question</think>"),
      answer, LocalChatMessage(role: .user, content: "next"), answer]
    let rendered = HistoricalThinking.excluding(from: messages)
    #expect(rendered[1].content == "42" && rendered[1].reasoning == nil)
    #expect(rendered[0] == messages[0] && rendered[2...] == messages[2...])
    #expect(messages[1].reasoning == "private" && messages[1].content == answer.content)
  }

  @Test func historicalToolTurnsKeepReasoningAndResults() {
    let call = LocalToolCall(id: "t1", name: "lookup", arguments: "{}")
    var tool = LocalChatMessage(role: .assistant, content: "", toolCalls: [call])
    tool.reasoning = "needed for continuation"
    let messages = [LocalChatMessage(role: .user, content: "inspect"), tool,
      LocalChatMessage(role: .tool, content: "ok", toolCallID: "t1"),
      LocalChatMessage(role: .assistant, content: "<think>done</think>reply"),
      LocalChatMessage(role: .user, content: "continue")]
    #expect(HistoricalThinking.excluding(from: messages) == messages)
  }

  @Test func literalAndIncompleteMarkersSurvive() {
    for text in ["Example: <think>code</think>", "```\n<think>code</think>\n```", "<think>unclosed"] {
      let messages = [LocalChatMessage(role: .assistant, content: text), LocalChatMessage(role: .user, content: "next")]
      #expect(HistoricalThinking.excluding(from: messages) == messages)
    }
    #expect(HistoricalThinking.excluding(from: []).isEmpty)
  }
}
