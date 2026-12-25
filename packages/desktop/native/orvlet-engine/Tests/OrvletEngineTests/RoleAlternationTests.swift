// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import Jinja
import Testing
@testable import OrvletEngine

/// Role alternation (specs/orvlet-engine.md, "Role alternation"): adjacent same-role messages are
/// merged only when the chat template rejects them, and a template that still rejects the
/// conversation is a 400 `chat_template_rejected`, never a 502.
@Suite struct RoleAlternationTests {
  /// The alternation check Gemma 2 and 3 templates make (written for this test).
  static let alternatingTemplate = """
    {%- for message in messages -%}{%- if (message['role'] == 'user') != (loop.index0 % 2 == 0) -%}\
    {{ raise_exception("Conversation roles must alternate user/assistant/user/assistant/...") }}{%- endif -%}\
    {{ message['role'] }}:{{ message['content'] }};{%- endfor -%}
    """

  private func request(_ messages: [LocalChatMessage]) -> LocalInferenceRequest {
    LocalInferenceRequest(messages: messages, tools: [], toolChoice: .none, parallelTools: false, maxTokens: 8, temperature: 0)
  }

  private func templateException() -> Error? {
    do {
      _ = try Template(Self.alternatingTemplate).render(["messages": .array([
        .object(["role": .string("user"), "content": .string("a")]),
        .object(["role": .string("user"), "content": .string("b")]),
      ])])
      return nil
    } catch { return error }
  }

  @Test func mergesOnlyAdjacentSystemAndUserRunsInOrder() throws {
    let first = LocalChatMessage(role: .user, content: "Skills: read, write")
    let call = LocalToolCall(id: "c1", name: "read", arguments: "{}")
    let original = request([
      .init(role: .system, content: "Base rules."),
      .init(role: .system, content: ""),
      .init(role: .system, content: "Workspace rules."),
      first,
      .init(role: .user, content: "Fix the bug."),
      .init(role: .assistant, content: "", toolCalls: [call]),
      .init(role: .tool, content: "one", toolCallID: "c1"),
      .init(role: .tool, content: "two", toolCallID: "c1"),
      .init(role: .assistant, content: "Done."),
      .init(role: .assistant, content: "Anything else?"),
    ])
    let merged = try #require(NativeChatInput.mergingAdjacentRoles(original))
    #expect(merged.messages.map(\.role) == [.system, .user, .assistant, .tool, .tool, .assistant, .assistant])
    #expect(merged.messages[0].content == "Base rules.\n\nWorkspace rules.")
    #expect(merged.messages[1].content == "Skills: read, write\n\nFix the bug.")
    #expect(merged.messages[2].toolCalls == [call])
    #expect(merged.messages[3...].map(\.content) == ["one", "two", "Done.", "Anything else?"])
    #expect(merged.maxTokens == original.maxTokens)
  }

  @Test func alternatingConversationIsNeverRewritten() {
    let conversation = request([.init(role: .system, content: "s"), .init(role: .user, content: "u"),
      .init(role: .assistant, content: "a"), .init(role: .user, content: "u2")])
    #expect(NativeChatInput.mergingAdjacentRoles(conversation) == nil)
    #expect(NativeChatInput.mergingAdjacentRoles(json: #"{"messages":[{"role":"user","content":"u"}]}"#) == nil)
  }

  @Test func mergesTheGGUFRequestJSONAndKeepsItsOtherFields() throws {
    let body: [String: Any] = ["messages": [["role": "system", "content": "a"], ["role": "system", "content": "b"],
      ["role": "user", "content": "c"], ["role": "user", "content": "d"],
      ["role": "tool", "content": "e", "tool_call_id": "1"], ["role": "tool", "content": "f", "tool_call_id": "2"]],
      "sampling": ["seed": 7], "enable_thinking": false]
    let json = String(decoding: try JSONSerialization.data(withJSONObject: body), as: UTF8.self)
    let merged = try #require(NativeChatInput.mergingAdjacentRoles(json: json))
    let object = try #require(try JSONSerialization.jsonObject(with: Data(merged.utf8)) as? [String: Any])
    let messages = try #require(object["messages"] as? [[String: Any]])
    #expect(messages.map { $0["role"] as? String } == ["system", "user", "tool", "tool"])
    #expect(messages.map { $0["content"] as? String } == ["a\n\nb", "c\n\nd", "e", "f"])
    #expect((object["sampling"] as? [String: Any])?["seed"] as? Int == 7)
    #expect(object["enable_thinking"] as? Bool == false)
  }

  @Test func recognizesBothRenderersTemplateExceptions() throws {
    let jinja = try #require(templateException())
    #expect(NativeChatInput.templateRejection(jinja) == "Conversation roles must alternate user/assistant/user/assistant/...")
    // The isolated renderer's reply carries the marker; the parent recognizes it.
    #expect(LocalModelServer.message(for: jinja) == "Jinja Exception: Conversation roles must alternate user/assistant/user/assistant/...")
    let gguf = CoreFailure(code: "provider_failure", message: "Jinja Exception: Conversation roles must alternate user/assistant/user/assistant/...")
    #expect(NativeChatInput.templateRejection(gguf) == "Conversation roles must alternate user/assistant/user/assistant/...")
    #expect(NativeChatInput.templateRejection(CoreFailure(code: "provider_failure", message: "Metal out of memory")) == nil)
    #expect(NativeChatInput.templateRejection(CancellationError()) == nil)
    // A final rejection is not rejected again.
    #expect(NativeChatInput.templateRejection(NativeChatInput.rejected("x")) == nil)
  }

  @Test func retriesOnceWithTheMergedConversation() async throws {
    let jinja = try #require(templateException())
    var attempts: [Int] = []
    let result = try await NativeChatInput.retryingAlternation(3, merge: { $0 == 3 ? 2 : nil }) { value -> String in
      attempts.append(value)
      if value == 3 { throw jinja }
      return "rendered \(value)"
    }
    #expect(result == "rendered 2")
    #expect(attempts == [3, 2])
  }

  @Test func rejectionIsAFinal400WithItsCode() async throws {
    let jinja = try #require(templateException())
    // Nothing to merge: the template's message, as chat_template_rejected.
    await #expect {
      try await NativeChatInput.retryingAlternation(1, merge: { _ in nil }) { _ -> Int in throw jinja }
    } throws: { error in
      (error as? CoreFailure)?.code == "chat_template_rejected"
        && (error as? CoreFailure)?.message.hasSuffix("Conversation roles must alternate user/assistant/user/assistant/...") == true
    }
    // The merged conversation is rejected too: one retry, then the rejection.
    var attempts = 0
    await #expect {
      try await NativeChatInput.retryingAlternation(1, merge: { $0 + 1 }) { _ -> Int in attempts += 1; throw jinja }
    } throws: { ($0 as? CoreFailure)?.code == "chat_template_rejected" }
    #expect(attempts == 2)
    // Any other failure passes through untouched and is not retried.
    attempts = 0
    await #expect {
      try await NativeChatInput.retryingAlternation(1, merge: { $0 + 1 }) { _ -> Int in
        attempts += 1; throw CoreFailure(code: "provider_failure", message: "Metal out of memory")
      }
    } throws: { ($0 as? CoreFailure)?.code == "provider_failure" }
    #expect(attempts == 1)
    #expect(LocalModelServer.status(for: NativeChatInput.rejected("x")) == 400)
    #expect(LocalModelServer.errorCode(for: NativeChatInput.rejected("x")) == "chat_template_rejected")
  }
}
