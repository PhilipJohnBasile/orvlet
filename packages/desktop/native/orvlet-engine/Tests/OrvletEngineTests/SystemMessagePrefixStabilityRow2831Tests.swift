// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import Jinja
import Testing
@testable import OrvletEngine

/// Row 2831 (specs/system-message-prefix-stability-row2831.md): a later system message is rendered in
/// place, so the text of every earlier message is a byte-identical prefix of the longer prompt.
@Suite struct SystemMessagePrefixStabilityRow2831Tests {
  /// Qwen3.5's rule: a system message anywhere but first is an error (written for this test).
  static let strictTemplate = """
    {%- for message in messages -%}\
    {%- if message['role'] == 'system' and not loop.first -%}{{ raise_exception("System message must be at the beginning.") }}{%- endif -%}\
    <|im_start|>{{ message['role'] }}\n{{ message['content'] }}<|im_end|>\n{%- endfor -%}
    """
  /// ChatML as Qwen3 renders it: any system message is written where it sits.
  static let lenientTemplate = """
    {%- for message in messages -%}<|im_start|>{{ message['role'] }}\n{{ message['content'] }}<|im_end|>\n{%- endfor -%}
    """

  private func request(_ messages: [LocalChatMessage]) -> LocalInferenceRequest {
    LocalInferenceRequest(messages: messages, tools: [], toolChoice: .none, parallelTools: false, maxTokens: 8, temperature: 0)
  }

  private func render(_ template: String, _ request: LocalInferenceRequest) throws -> String {
    try Template(template).render(["messages": .array(request.messages.map {
      .object(["role": .string($0.role.rawValue), "content": .string($0.content)])
    })])
  }

  /// Renders as the engine does: as sent, then the later-system stage, then the merge.
  private func engineRender(_ template: String, _ request: LocalInferenceRequest) async throws -> String {
    try await NativeChatInput.retryingStages(request, stages: [NativeChatInput.laterSystemInPlace, NativeChatInput.mergingAdjacentRoles]) {
      try self.render(template, $0)
    }
  }

  private let early: [LocalChatMessage] = [
    .init(role: .system, content: "Base rules."), .init(role: .user, content: "First question."),
    .init(role: .assistant, content: "First answer."), .init(role: .user, content: "Second question."),
  ]
  private var later: [LocalChatMessage] {
    early + [.init(role: .assistant, content: "Second answer."), .init(role: .system, content: "Reminder: be brief."),
      .init(role: .user, content: "Third question.")]
  }

  @Test func rejectingTemplateGetsLaterSystemInPlaceAndKeepsEarlierBytes() async throws {
    #expect(throws: (any Error).self) { try self.render(Self.strictTemplate, self.request(self.later)) }
    let before = try await engineRender(Self.strictTemplate, request(early))
    let after = try await engineRender(Self.strictTemplate, request(later))
    #expect(after.hasPrefix(before), "earlier text changed:\n\(before)\n---\n\(after)")
    #expect(after.contains("<|im_start|>user\n<system-notice>\nReminder: be brief.\n</system-notice><|im_end|>"))
    #expect(after.hasSuffix("Third question.<|im_end|>"))
  }

  @Test func acceptingTemplateKeepsTheSystemRoleAndEarlierBytes() async throws {
    let before = try await engineRender(Self.lenientTemplate, request(early))
    let after = try await engineRender(Self.lenientTemplate, request(later))
    #expect(after.hasPrefix(before))
    #expect(after.contains("<|im_start|>system\nReminder: be brief.<|im_end|>"))
    #expect(!after.contains("system-notice"))
  }

  @Test func onlyLaterSystemMessagesConvertAndLeadingRunStays() throws {
    let conversation = request([.init(role: .system, content: "A"), .init(role: .system, content: "B"),
      .init(role: .user, content: "u"), .init(role: .system, content: "C"), .init(role: .assistant, content: "a")])
    let converted = try #require(NativeChatInput.laterSystemInPlace(conversation))
    #expect(converted.messages.map(\.role) == [.system, .system, .user, .user, .assistant])
    #expect(converted.messages[3].content == "<system-notice>\nC\n</system-notice>")
    #expect(converted.messages.enumerated().filter { $0.offset != 3 }.allSatisfy { $0.element == conversation.messages[$0.offset] })
    #expect(NativeChatInput.laterSystemInPlace(request(early)) == nil)
  }

  @Test func ggufJsonConvertsTheSameWay() throws {
    let json = #"{"messages":[{"role":"system","content":"A"},{"role":"user","content":"u"},{"role":"system","content":"C"}],"tool_choice":"auto"}"#
    let out = try #require(NativeChatInput.laterSystemInPlace(json: json))
    let object = try #require(JSONSerialization.jsonObject(with: Data(out.utf8)) as? [String: Any])
    let messages = try #require(object["messages"] as? [[String: Any]])
    #expect(messages.map { $0["role"] as? String } == ["system", "user", "user"])
    #expect(messages[2]["content"] as? String == "<system-notice>\nC\n</system-notice>")
    #expect(object["tool_choice"] as? String == "auto")
    #expect(NativeChatInput.laterSystemInPlace(json: #"{"messages":[{"role":"system","content":"A"},{"role":"user","content":"u"}]}"#) == nil)
  }

  @Test func harmonyWritesALaterSystemMessageInPlace() {
    func prompt(_ messages: [[String: any Sendable]]) -> String {
      HarmonyPrompt.text(of: HarmonyPrompt.render(messages: messages, tools: nil, effort: .medium, date: "2026-10-06"))
    }
    let base: [[String: any Sendable]] = [["role": "system", "content": "Base rules."], ["role": "user", "content": "Q1"],
      ["role": "assistant", "content": "A1"], ["role": "user", "content": "Q2"]]
    let longer = base + [["role": "assistant", "content": "A2"], ["role": "system", "content": "Reminder."],
      ["role": "user", "content": "Q3"]]
    // The shorter prompt ends with the generation header; the cache sees the text before it.
    let shortPrompt = prompt(base)
    let header = "<|start|>assistant"
    #expect(shortPrompt.hasSuffix(header))
    let stable = String(shortPrompt.dropLast(header.count))
    let longPrompt = prompt(longer)
    #expect(longPrompt.hasPrefix(stable))
    #expect(longPrompt.contains("<|start|>developer<|message|># Instructions\n\nReminder.<|end|>"))
    #expect(longPrompt.components(separatedBy: "Base rules.").count == 2)
  }
}
