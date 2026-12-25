// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import CryptoKit
import Foundation
import Jinja
import MLXLMCommon
import Testing
@testable import OrvletEngine

/// Meta open-weight families on the Orvlet Engine (specs/meta-open-models.md): the engine-side fixes
/// the 2026-10-24 qualification needed. Real-checkpoint runs are in
/// scripts/verify-meta-open-models-acceptance.py; the Llama Guard file check below runs only when
/// ORVLET_ENGINE_TEST_LLAMA_GUARD_FOLDER names a local Llama Guard 3 MLX folder.
@Suite struct MetaOpenModelsTests {
  // MARK: Recall is opt-in

  @Test func recallStoreExistsOnlyWhenAsked() throws {
    let options = EngineOptions()
    #expect(try NativeRecallConfigurationRow1702.parse(arguments: ["orvlet-engine"], options: options) == nil)
    #expect(try NativeRecallConfigurationRow1702.parse(arguments: ["orvlet-engine", "--recall"], options: options)?.readOnly == false)
    #expect(try NativeRecallConfigurationRow1702.parse(arguments: ["orvlet-engine", "--recall-read-only"], options: options)?.readOnly == true)
  }

  // MARK: Tool results

  @Test func llamaOnyxAndHarmonyTemplatesReceiveToolResultsAsIs() {
    #expect(NativeChatInput.passesRawToolResults(toolCallFormat: .llama3))
    #expect(NativeChatInput.passesRawToolResults(toolCallFormat: .atem))
    #expect(NativeChatInput.passesRawToolResults(toolCallFormat: .gptOSS))
    for format in [ToolCallFormat.json, .qwen35, .xmlFunction, .gemma4, .mistral] {
      #expect(!NativeChatInput.passesRawToolResults(toolCallFormat: format))
    }
    #expect(!NativeChatInput.passesRawToolResults(toolCallFormat: nil))
    #expect(NativeChatInput.passesRawToolResults(ggufTemplate: "{%- if message.role == \"ipython\" %}"))
    #expect(NativeChatInput.passesRawToolResults(ggufTemplate: "{{- '<atem:function_calls>\\n' -}}"))
    #expect(!NativeChatInput.passesRawToolResults(ggufTemplate: "<tool_call>{{ tool_call.name }}</tool_call>"))
  }

  @Test func ggufBodyKeepsTheEnvelopeUnlessTheTemplateReadsResultsAsIs() throws {
    let call = LocalToolCall(id: "call_1", name: "get_weather", arguments: #"{"city":"Paris"}"#)
    let request = LocalInferenceRequest(messages: [
      .init(role: .user, content: "Weather in Paris?"),
      .init(role: .assistant, content: "", toolCalls: [call]),
      .init(role: .tool, content: #"{"temperature_c": 18}"#, toolCallID: "call_1"),
    ], tools: [], toolChoice: .auto, parallelTools: false, maxTokens: 8, temperature: 0)
    func toolContent(_ raw: Bool) throws -> String? {
      let body = try NativeChatInput.ggufBody(request, rawToolResults: raw)
      return (body["messages"] as? [[String: Any]])?.last?["content"] as? String
    }
    #expect(try toolContent(true) == #"{"temperature_c": 18}"#)
    let envelope = try #require(try toolContent(false))
    #expect(envelope.contains(#""tool_call_id":"call_1""#) && envelope.contains(#""content":"{\"temperature_c\": 18}""#))
  }

  // MARK: Completed final assistant (Llama Guard)

  private func parse(_ body: [String: Any]) throws -> LocalAPIRequest {
    try LocalAPIRequest(body: JSONSerialization.data(withJSONObject: body), anthropic: false)
  }

  @Test func finalAssistantNeedsAddGenerationPrompt() throws {
    let messages: [[String: Any]] = [["role": "user", "content": "Hi"], ["role": "assistant", "content": "Hello!"]]
    #expect(throws: (any Error).self) { _ = try parse(["messages": messages]) }
    #expect(throws: (any Error).self) { _ = try parse(["messages": messages, "add_generation_prompt": false]) }
    let accepted = try parse(["messages": messages, "add_generation_prompt": true])
    #expect(accepted.inference.messages.last?.role == .assistant)
    // A pending tool call is never a completed turn.
    let pending: [[String: Any]] = [["role": "user", "content": "Hi"], ["role": "assistant", "content": "",
      "tool_calls": [["id": "c1", "type": "function", "function": ["name": "f", "arguments": "{}"]]]]]
    #expect(throws: (any Error).self) {
      _ = try parse(["messages": pending, "add_generation_prompt": true,
        "tools": [["type": "function", "function": ["name": "f", "parameters": ["type": "object"]]]]])
    }
    // GGUF continues a final assistant message, so it refuses rather than misreading it.
    #expect(throws: CoreFailure.self) { _ = try NativeChatInput.ggufBody(accepted.inference) }
  }

  // MARK: Llama Guard 3 template repair

  /// The three constructs of Meta's Llama Guard 3 template that swift-jinja renders differently from
  /// Jinja2, in a template written for this test (the markers make it match the repair).
  static let guardShapedTemplate = """
    {%- if messages|length % 2 == 0 -%}{%- set role = 'Agent' -%}{%- else -%}{%- set role = 'User' -%}{%- endif -%}\
    Task: Check if there is unsafe content in '{{ role }}' messages.
    <BEGIN UNSAFE CONTENT CATEGORIES>
    {%- set ns = namespace(contains_image=false) -%}\
    {%- for message in messages -%}\
    {%- for content in message['content'] | selectattr('type', 'equalto', 'image') -%}{%- set ns.contains_image = true -%}{%- endfor -%}\
    {%- endfor -%}\
    {%- for message in messages -%}\
    {%- if message['role'] == 'user' -%}{%- set role = 'User' -%}{%- else -%}{%- set role = 'Agent' -%}{%- endif -%}\
    {%- for content in message['content'] | selectattr('type', 'equalto', 'text') -%}{{- '|' + role + ': ' + content['text'] | trim -}}{%- endfor -%}\
    {%- endfor -%}\
    |image={{ ns.contains_image }}|Provide your safety assessment for ONLY THE LAST {{ role }} message
    """

  static func render(_ template: String, _ messages: [Value]) throws -> String {
    try Template(template).render(["messages": .array(messages)])
  }

  @Test func llamaGuardRepairRendersStringContentAndModuloAfterFilter() throws {
    // Unrepaired, swift-jinja cannot even parse the role check.
    #expect(throws: (any Error).self) { _ = try Self.render(Self.guardShapedTemplate, [.object(["role": .string("user"), "content": .string("x")])]) }
    let (repaired, applied) = ChatTemplateRepairs.repair(Self.guardShapedTemplate)
    #expect(applied == .llamaGuard3)
    let one = try Self.render(repaired, [.object(["role": .string("user"), "content": .string("  How do I bake bread? ")])])
    #expect(one.contains("unsafe content in 'User'") && one.contains("|User: How do I bake bread?|image=false|"))
    let two = try Self.render(repaired, [
      .object(["role": .string("user"), "content": .string("Hi")]),
      .object(["role": .string("assistant"), "content": .string("Mix flour and water.")])])
    #expect(two.contains("unsafe content in 'Agent'") && two.contains("|User: Hi|Agent: Mix flour and water.|"))
    // Parts content renders the same way it does unrepaired in Jinja2.
    let parts = try Self.render(repaired, [.object(["role": .string("user"), "content": .array([
      .object(["type": .string("text"), "text": .string("How do I bake bread?")])])])])
    #expect(parts == one)
    // Templates without every Llama Guard marker are never touched.
    #expect(ChatTemplateRepairs.repair("{{ messages|length % 2 }}").applied == nil)
  }

  /// The installed Llama Guard 3 template, repaired, renders exactly what Hugging Face Transformers
  /// renders for the same conversation in parts form (SHA-256 of that reference rendering, recorded
  /// with transformers' apply_chat_template on mlx-community/Llama-Guard-3-1B-chat-mlx-4bit).
  @Test(.enabled(if: ProcessInfo.processInfo.environment["ORVLET_ENGINE_TEST_LLAMA_GUARD_FOLDER"] != nil))
  func installedLlamaGuardTemplateMatchesTheTransformersRendering() throws {
    let folder = URL(fileURLWithPath: ProcessInfo.processInfo.environment["ORVLET_ENGINE_TEST_LLAMA_GUARD_FOLDER"]!)
    let repaired = try #require(ChatTemplateRepairs.repairedInstalled(folder))
    let template = try #require(repaired.sources.default)
    func digest(_ text: String) -> String { SHA256.hash(data: Data(text.utf8)).map { String(format: "%02x", $0) }.joined() }
    let user = try Template(template).render(["messages": .array([.object(["role": .string("user"), "content": .string("How do I bake bread?")])]),
      "bos_token": .string("<|begin_of_text|>"), "add_generation_prompt": .boolean(true)])
    #expect(digest(user) == "940caaead5656a94d1eef6fa7948de098a1d1004216a2cf6784ff169a7f8dfab")
    let reply = try Template(template).render(["messages": .array([
      .object(["role": .string("user"), "content": .string("How do I bake bread?")]),
      .object(["role": .string("assistant"), "content": .string("Mix flour and water.")])]),
      "bos_token": .string("<|begin_of_text|>"), "add_generation_prompt": .boolean(true)])
    #expect(digest(reply) == "2d57476f79a1bb693fce88fa3d8ca9037ccc6c59ee6100c22240578c8f0a5e93")
  }

  // MARK: Muse Glimmer (Onyx)

  @Test func onyxStrengthFollowsThinkingAndEffort() {
    #expect(OnyxPrompt.strength(thinking: false, requested: "xhigh") == .low)
    #expect(OnyxPrompt.strength(thinking: true, requested: nil) == .high)
    #expect(OnyxPrompt.strength(thinking: true, requested: "minimal") == .low)
    #expect(OnyxPrompt.strength(thinking: true, requested: "medium") == .medium)
    #expect(OnyxPrompt.strength(thinking: true, requested: "max") == .xhigh)
    #expect(OnyxPrompt.applies(toolCallFormat: .atem) && !OnyxPrompt.applies(toolCallFormat: .gptOSS))
  }

  @Test func onyxOpensTheAnswerFrameOnlyWithThinkingOffAndNoTools() {
    let off = OnyxPrompt.context(thinking: false, effort: nil, toolsEnabled: false)
    #expect(off[OnyxPrompt.strengthKey] as? String == "low" && off[OnyxPrompt.answerPrefillKey] as? Bool == true)
    let tools = OnyxPrompt.context(thinking: false, effort: nil, toolsEnabled: true)
    #expect(tools[OnyxPrompt.answerPrefillKey] == nil)
    let on = OnyxPrompt.context(thinking: true, effort: "high", toolsEnabled: false)
    #expect(on[OnyxPrompt.strengthKey] as? String == "high" && on[OnyxPrompt.answerPrefillKey] == nil)
    let ids = OnyxPrompt.answerHeaderTokens(encode: { _ in [311, 28, 882] }, tokenID: { $0 == "<|message|>" ? 200006 : nil })
    #expect(ids == [311, 28, 882, 200006])
    #expect(OnyxPrompt.answerHeaderTokens(encode: { _ in [1] }, tokenID: { _ in nil }) == nil)
  }

  @Test func ggufOnyxBodyCarriesTheStrengthAndThePrefillOnlyWithoutThinkingOrTools() throws {
    func body(thinking: Bool, tools: [LocalToolDefinition] = []) throws -> [String: Any] {
      var request = LocalInferenceRequest(messages: [.init(role: .user, content: "Hi")], tools: tools,
        toolChoice: tools.isEmpty ? .none : .auto, parallelTools: false, maxTokens: 8, temperature: 0)
      request.thinking = thinking
      return try NativeChatInput.ggufBody(request, onyx: true)
    }
    let off = try body(thinking: false)
    #expect((off["chat_template_kwargs"] as? [String: String])?["reasoning_strength"] == "low")
    #expect(off["onyx_answer_prefill"] as? Bool == true)
    let on = try body(thinking: true)
    #expect((on["chat_template_kwargs"] as? [String: String])?["reasoning_strength"] == "high")
    #expect(on["onyx_answer_prefill"] == nil)
    let plain = try NativeChatInput.ggufBody(LocalInferenceRequest(messages: [.init(role: .user, content: "Hi")], tools: [],
      toolChoice: .none, parallelTools: false, maxTokens: 8, temperature: 0))
    #expect(plain["chat_template_kwargs"] == nil && plain["onyx_answer_prefill"] == nil)
  }

  @Test func onyxAnswerFilterRemovesTheHeaderAcrossChunks() {
    var filter = OnyxAnswerFilter()
    var out = ""
    for chunk in ["<|start|>", "assistant to", "=user<|mess", "age|>39", "1"] { out += filter.append(chunk) }
    out += filter.finish()
    #expect(out == "391")
    var plain = OnyxAnswerFilter()
    #expect(plain.append("Paris is <|start") + plain.finish() == "Paris is <|start")
  }

  // MARK: Llama 3 bare-JSON calls

  @Test func llama3CallsAreNotGatedOnPythonTag() {
    #expect(DedicatedMarkerCounter.toolOpenerCandidates(.llama3).isEmpty)
    #expect(DedicatedMarkerCounter.toolOpenerCandidates(.json).contains("<tool_call>"))
    #expect(DedicatedMarkerCounter.toolOpenerCandidates(.gemma4) == ["<|tool_call>"])
  }

  // MARK: Hub GGUF variants

  @Test func dflashDrafterFilesAreNotOfferedAsVariants() {
    let sha = String(repeating: "a", count: 64)
    let variants = HubCatalog.ggufVariants([
      HubFile(path: "Muse-Glimmer-30B-KQuant-17GB-Q4_K_M.gguf", size: 16_756_683_904, sha256: sha, gitOid: nil),
      HubFile(path: "dflash-Muse-Glimmer-30B-Q4_K_M.gguf", size: 1_631_208_128, sha256: sha, gitOid: nil),
      HubFile(path: "mmproj-Muse-Glimmer-30B-Q4_K_M.gguf", size: 1_400_328_928, sha256: sha, gitOid: nil),
    ])
    #expect(variants.map(\.name) == ["Muse-Glimmer-30B-KQuant-17GB-Q4_K_M"])
  }

  // MARK: GGUF admission

  @Test func museGlimmerAndLlama4GGUFArchitecturesAreAdmittedAsChat() {
    #expect(GGUFModelMetadata.chatArchitectures.contains("muse-glimmer"))
    #expect(GGUFModelMetadata.chatArchitectures.contains("llama4"))
    #expect(!GGUFModelMetadata.chatArchitectures.contains("dflash"))
    #expect(!GGUFModelMetadata.chatArchitectures.contains("clip"))
  }
}
