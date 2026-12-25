// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import Testing
@testable import OrvletEngine

/// Row 2913 (specs/model-family-phi-row2913.md): Phi-4-mini tool prompts and tool-call text. The real-model proof is
/// `scripts/family-eval/phi.mts`; these tests pin the pieces that proof exercises.
@Suite struct PhiFamilyRow2913Tests {
  static let published =
    "{% for message in messages %}{% if message['role'] == 'system' and 'tools' in message and message['tools'] is not none %}"
    + "{{ '<|' + message['role'] + '|>' + message['content'] + '<|tool|>' + message['tools'] + '<|/tool|>' + '<|end|>' }}"
    + "{% else %}{{ '<|' + message['role'] + '|>' + message['content'] + '<|end|>' }}{% endif %}{% endfor %}"
    + "{% if add_generation_prompt %}{{ '<|assistant|>' }}{% else %}{{ eos_token }}{% endif %}"

  @Test func thePublishedPhi4MiniTemplateIsRepairedToReadRequestTools() throws {
    let effective = ChatTemplateCorpus.effectiveTemplate(Self.published)
    #expect(effective.repair == "phi4-mini-tools", "\(effective.repair ?? "no repair")")
    // Other published shapes are left alone.
    #expect(ChatTemplateCorpus.effectiveTemplate("{{ messages }}").repair == nil)
  }

  @Test func aConversationWithoutToolsRendersAsPublished() throws {
    let messages = try ChatTemplateJSONReader.parse(#"[{"role":"system","content":"Be brief."},{"role":"user","content":"Hi"}]"#)
    let text = try ChatTemplateCorpus.promptText(template: Self.published, messages: messages, tools: nil,
      additionalContext: nil, specialTokens: [:])
    #expect(text == "<|system|>Be brief.<|end|><|user|>Hi<|end|><|assistant|>", "\(text)")
  }

  @Test func requestToolsLandInTheSystemTurn() throws {
    let messages = try ChatTemplateJSONReader.parse(#"[{"role":"user","content":"Weather in Paris?"}]"#)
    let tools = try ChatTemplateJSONReader.parse(
      #"[{"type":"function","function":{"name":"get_weather","description":"Weather","parameters":{"type":"object"}}}]"#)
    let text = try ChatTemplateCorpus.promptText(template: Self.published, messages: messages, tools: tools,
      additionalContext: nil, specialTokens: [:])
    #expect(text.hasPrefix("<|system|>You are a helpful assistant with some tools.<|tool|>[{"), "\(text)")
    #expect(text.contains(#""name":"get_weather""#) || text.contains(#""name": "get_weather""#), "\(text)")
    #expect(text.hasSuffix("<|/tool|><|end|><|user|>Weather in Paris?<|end|><|assistant|>"), "\(text)")
  }

  @Test func phiToolCallTextIsRecoveredAsDeclaredCalls() throws {
    let text = #"<|tool_call|>[{"name": "get_weather", "parameters": {"city": "Paris"}}]<|/tool_call|>"#
    let found = try #require(NativeBracketToolCallText.calls(in: text, declared: ["get_weather"]))
    #expect(found.calls.map(\.name) == ["get_weather"])
    #expect(found.calls[0].arguments.contains("Paris"))
    #expect(found.text.isEmpty)
    // An undeclared tool, or malformed JSON, leaves the text untouched.
    #expect(NativeBracketToolCallText.calls(in: text, declared: ["other"]) == nil)
    #expect(NativeBracketToolCallText.calls(in: "<|tool_call|>[{oops]<|/tool_call|>", declared: ["get_weather"]) == nil)
  }

  @Test func phiGGUFArchitecturesAreAdmittedAsChat() {
    for architecture in ["phi2", "phi3", "phi4", "phimoe"] {
      #expect(GGUFModelMetadata.chatArchitectures.contains(architecture), "\(architecture)")
    }
  }

  /// A temporary Phi-4-reasoning style folder: `phi3`, the card's Thought/Solution system prompt, `<think>` tokens.
  private static func reasoningFolder(template: String, thinkTokens: Bool = true) throws -> URL {
    let directory = FileManager.default.temporaryDirectory.appendingPathComponent("phi-reasoning-\(UUID().uuidString)")
    try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
    try Data(#"{"model_type":"phi3"}"#.utf8).write(to: directory.appendingPathComponent("config.json"))
    let tokens = thinkTokens
      ? #","added_tokens_decoder":{"100350":{"content":"<think>","special":true},"100351":{"content":"</think>","special":true}}"# : ""
    let escaped = template.replacingOccurrences(of: "\"", with: "\\\"")
    try Data("{\"chat_template\":\"\(escaped)\"\(tokens)}".utf8).write(to: directory.appendingPathComponent("tokenizer_config.json"))
    return directory
  }

  @Test func phi4ReasoningIsAnAlwaysOnThinkTagProtocol() async throws {
    let template = "<|im_start|>system<|im_sep|>Structure your response: <think> {Thought section} </think> {Solution section}.<|im_end|>"
    let directory = try Self.reasoningFolder(template: template)
    defer { try? FileManager.default.removeItem(at: directory) }
    #expect(NativeModelLoadConfiguration.isPhiReasoning(directory: directory, family: "phi3"))
    #expect(!NativeModelLoadConfiguration.isPhiReasoning(directory: directory, family: "llama"))
    let configuration = NativeModelLoadConfiguration(directory: directory, label: "phi-4-reasoning", family: "phi3")
    #expect(configuration.resolved.reasoningConfig?.startDelimiter == "<think>")
    #expect(configuration.resolved.reasoningConfig?.endDelimiter == "</think>")
    #expect(configuration.requiresReasoning)
    // The card's sampling and "reasons on every turn" apply even though converted checkpoints drop generation_config.json.
    let defaults = try #require(await EngineCheckpointDefaults.load(directory: directory))
    #expect(defaults.alwaysReasons)
    #expect(defaults.temperature == 0.8 && defaults.topP == 0.95 && defaults.topK == 50)
    // A plain Phi template, or one whose tokenizer declares no <think> token, is left alone.
    let plain = try Self.reasoningFolder(template: "{{ messages }}")
    defer { try? FileManager.default.removeItem(at: plain) }
    #expect(!NativeModelLoadConfiguration.isPhiReasoning(directory: plain, family: "phi3"))
    let untagged = try Self.reasoningFolder(template: template, thinkTokens: false)
    defer { try? FileManager.default.removeItem(at: untagged) }
    #expect(!NativeModelLoadConfiguration.isPhiReasoning(directory: untagged, family: "phi3"))
  }
}
