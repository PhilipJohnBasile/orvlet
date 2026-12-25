// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLXLMCommon
import Testing
@testable import OrvletEngine

/// Pure-CPU unit tests for `specs/qwen-execution-hardening.md` Swift engine fixes
/// (MLX Qwen `reasoning_content` replay, OpenAI `reasoning` fallback, XML entity decoding,
/// and `presence_penalty` / `qwen3_5_moe` / `qwen3_next` checkpoint defaults).
@Suite struct QwenExecutionHardeningTests {
  @Test func mlxQwenPreservesHistoricalReasoningContentInRawMessages() throws {
    var config = ModelConfiguration(id: "Qwen/Qwen3.5-35B-A3B")
    config.reasoningConfig = QwenReasoningProtocol.tagged
    config.toolCallFormat = .qwen35
    let call = LocalToolCall(id: "call_1", name: "Read", arguments: #"{"file_path":"src/app.ts"}"#)
    var assistant = LocalChatMessage(role: .assistant, content: "", toolCalls: [call])
    assistant.reasoning = "Check app.ts before editing."
    let request = LocalInferenceRequest(
      messages: [
        LocalChatMessage(role: .user, content: "Inspect src/app.ts"),
        assistant,
        LocalChatMessage(role: .tool, content: "export const ok = true;", toolCallID: "call_1"),
      ],
      tools: [],
      toolChoice: .auto,
      parallelTools: true)
    let (userInput, _) = try NativeChatInput.userInput(configuration: config, request: request)
    guard case .messages(let rawMessages) = userInput.prompt else {
      Issue.record("Expected raw OpenAI messages for Qwen reasoning replay, got \(userInput.prompt)")
      return
    }
    #expect(rawMessages.count == 3)
    #expect(rawMessages[1]["reasoning_content"] as? String == "Check app.ts before editing.")
    let toolCalls = rawMessages[1]["tool_calls"] as? [[String: any Sendable]]
    #expect(toolCalls?.count == 1)
    #expect((toolCalls?.first?["function"] as? [String: any Sendable])?["name"] as? String == "Read")
  }

  @Test func openAIRequestAcceptsReasoningFallbackAndPrefersReasoningContent() throws {
    let fallbackBody: [String: Any] = [
      "model": "qwen3.5",
      "messages": [
        ["role": "user", "content": "Hi"],
        ["role": "assistant", "content": "Hello", "reasoning": "short thought"],
        ["role": "user", "content": "Continue"],
      ],
    ]
    let fallbackParsed = try LocalAPIRequest(body: JSONSerialization.data(withJSONObject: fallbackBody), anthropic: false)
    #expect(fallbackParsed.inference.messages[1].reasoning == "short thought")

    let preferBody: [String: Any] = [
      "model": "qwen3.5",
      "messages": [
        ["role": "user", "content": "Hi"],
        ["role": "assistant", "content": "Hello", "reasoning_content": "primary", "reasoning": "secondary"],
        ["role": "user", "content": "Continue"],
      ],
    ]
    let preferParsed = try LocalAPIRequest(body: JSONSerialization.data(withJSONObject: preferBody), anthropic: false)
    #expect(preferParsed.inference.messages[1].reasoning == "primary")
  }

  @Test func xmlToolCallNormalizerDecodesEntitiesWithoutDoubleUnescaping() throws {
    #expect(QwenXMLToolCallNormalizer.decodeXMLEntities("a &lt; b &amp;&amp; c &gt; d") == "a < b && c > d")
    #expect(QwenXMLToolCallNormalizer.decodeXMLEntities("&amp;lt;tag&amp;gt;") == "&lt;tag&gt;")
    #expect(QwenXMLToolCallNormalizer.decodeXMLEntities("&quot;hello&quot; &apos;world&apos;") == "\"hello\" 'world'")

    let call = ToolCall(function: .init(
      name: "Edit",
      arguments: [
        "old_string": "if (a &lt; b &amp;&amp; c &gt; 0) { return &quot;ok&quot;; }",
        "escaped_literal": "&amp;lt;div&amp;gt;",
        "replace_all": false,
      ]))
    let decodedXML = QwenXMLToolCallNormalizer.normalizedArguments(call.function.arguments, format: .xmlFunction)
    #expect(decodedXML["old_string"] == .string("if (a < b && c > 0) { return \"ok\"; }"))
    #expect(decodedXML["escaped_literal"] == .string("&lt;div&gt;"))
    #expect(decodedXML["replace_all"] == .bool(false))

    // Non-XML JSON tool formats stay untouched.
    let untouchedJSON = QwenXMLToolCallNormalizer.normalizedArguments(call.function.arguments, format: .json)
    #expect(untouchedJSON["old_string"] == .string("if (a &lt; b &amp;&amp; c &gt; 0) { return &quot;ok&quot;; }"))
  }

  @Test func checkpointAndGGUFSamplingDefaultsHonorPresencePenaltyAndQwen35MoE() async throws {
    let dir = FileManager.default.temporaryDirectory.appendingPathComponent("qwen-defaults-" + UUID().uuidString)
    try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: dir) }
    let config: [String: Any] = ["model_type": "qwen3_5_moe"]
    try JSONSerialization.data(withJSONObject: config).write(to: dir.appendingPathComponent("config.json"))
    try Data(#"{"do_sample":true,"temperature":0.6,"top_p":0.95,"top_k":20,"presence_penalty":1.2}"#.utf8)
      .write(to: dir.appendingPathComponent("generation_config.json"))

    let defaults = try #require(await EngineCheckpointDefaults.load(directory: dir))
    #expect(defaults.presencePenalty == 1.2)
    #expect(defaults.instruct == EngineCheckpointDefaults.Instruct.qwen3827B)

    var thinkingOn = LocalInferenceRequest(messages: [], tools: [], toolChoice: .none, parallelTools: true)
    thinkingOn.thinking = true
    let appliedOn = defaults.applying(to: thinkingOn)
    #expect(appliedOn.sampling.presencePenalty == 1.2)

    var thinkingOff = LocalInferenceRequest(messages: [], tools: [], toolChoice: .none, parallelTools: true)
    thinkingOff.thinking = false
    let appliedOff = defaults.applying(to: thinkingOff)
    #expect(appliedOff.sampling.presencePenalty == 1.5)
    #expect(appliedOff.temperature == 0.7)

    let ggufCard = try #require(GGUFSamplingDefaults.defaults(from: ["temp": 0.7, "penalty_present": 1.5]))
    #expect(ggufCard.presencePenalty == 1.5)
  }

  @Test func qwen38AndKapitsaServingGuardsEnforceViTGridAndMoEInvariants() throws {
    let crop = try #require(Qwen38ServingGuards.alignCropToViTGrid(sourceWidth: 100, sourceHeight: 75, requestedScale: 12.0))
    #expect(crop.width % 32 == 0)
    #expect(crop.height % 32 == 0)
    #expect(crop.upscaleFactor <= 8.5)
    #expect(Qwen38ServingGuards.recommendedKapitsaImageMaxPixels == 4_194_304)

    let admitted = Qwen38ServingGuards.validateMoESharedExpertFormat(
      modelType: "qwen3_5_moe",
      routedFormat: "Q4",
      sharedGateFormat: "Q8-g64",
      sharedUpFormat: "Q8-g64",
      sharedDownFormat: "Q8-g64"
    )
    #expect(admitted == .admitted(routedFormat: "q4", sharedFormat: "q8-g64"))

    let refusedBF16 = Qwen38ServingGuards.validateMoESharedExpertFormat(
      modelType: "qwen3_6_moe",
      routedFormat: "Q4",
      sharedGateFormat: "BF16",
      sharedUpFormat: "BF16",
      sharedDownFormat: "BF16"
    )
    if case .refused(let code, _) = refusedBF16 {
      #expect(code == "unsupported_q4_bf16_fused_shared_expert")
    } else {
      Issue.record("Expected Q4 x BF16 shared_expert format to be refused")
    }

    let mismatched = Qwen38ServingGuards.validateMoESharedExpertFormat(
      modelType: "qwen3_5_moe",
      routedFormat: "Q4",
      sharedGateFormat: "Q8-g64",
      sharedUpFormat: "Q4",
      sharedDownFormat: "Q8-g64"
    )
    if case .refused(let code, _) = mismatched {
      #expect(code == "mismatched_shared_expert_format")
    } else {
      Issue.record("Expected mismatched shared_expert formats to be refused")
    }

    #expect(Qwen38ServingGuards.profileFastDisclosure(modelType: "qwen3_5_moe", profile: "fast") != nil)
    #expect(Qwen38ServingGuards.profileFastDisclosure(modelType: "qwen3_5", profile: "fast") == nil)
    #expect(Qwen38ServingGuards.normalizeEmptyToolArguments("   ") == "{}")
    #expect(Qwen38ServingGuards.resolveQwen38ReasoningEffort(nil) == .medium)
    #expect(Qwen38ServingGuards.resolveQwen38ReasoningEffort("xhigh") == .xhigh)
  }

  @Test func layerFitMixedPrecisionInspectorAndFM101FrozenSharedGuard() throws {
    let validConfig: [String: Any] = [
      "model_type": "qwen3_5_moe",
      "quantization": [
        "bits": 4,
        "group_size": 64,
        "vision_tower": false,
        "mtp.fc": ["bits": 8, "group_size": 64],
        "mtp.layers.0": ["bits": 8, "group_size": 64],
        "language_model.model.layers.0.self_attn": false,
        "language_model.model.layers.1.linear_attn": false,
      ] as [String: Any],
    ]
    let validData = try JSONSerialization.data(withJSONObject: validConfig)
    let verdict = Qwen38ServingGuards.inspectLayerFitMixedPrecisionConfig(validData)
    guard case .valid(let summary) = verdict else {
      Issue.record("Expected valid LayerFit mixed-precision summary, got \(verdict)")
      return
    }
    #expect(summary.trunkBits == 4)
    #expect(summary.trunkGroupSize == 64)
    #expect(summary.visionTowerFormat == "bf16")
    #expect(summary.mtpBits == 8)
    #expect(summary.mtpOverrideKeys == ["mtp.fc", "mtp.layers.0"])
    #expect(summary.bf16AttentionOrGDNKeys.count == 2)

    let frozenOK = Qwen38ServingGuards.evaluateBF16AttnGDNFrozenSharedGuard(
      summary: summary,
      medianDeltaRMS: 8.2e-5
    )
    #expect(frozenOK.passed)
    #expect(frozenOK.apple10MoE8EFastPathPreserved)
    #expect(!frozenOK.downgradesApple10MoE8E)
    #expect(frozenOK.meetsMedianDeltaRMSFloor)

    let q8Promoted = Qwen38ServingGuards.evaluateBF16AttnGDNFrozenSharedGuard(
      routedExpertFormat: "Q4",
      sharedExpertFormat: "Q8-g64",
      medianDeltaRMS: 9.0e-5
    )
    #expect(!q8Promoted.passed)
    #expect(q8Promoted.downgradesApple10MoE8E)
    #expect(!q8Promoted.apple10MoE8EFastPathPreserved)
    #expect(q8Promoted.flags.contains("fm101_shared_expert_q8_downgrades_apple10_moe8e"))

    let subFloor = Qwen38ServingGuards.evaluateBF16AttnGDNFrozenSharedGuard(
      routedExpertFormat: "Q4",
      sharedExpertFormat: "Q4",
      medianDeltaRMS: 6.1e-5
    )
    #expect(!subFloor.passed)
    #expect(!subFloor.meetsMedianDeltaRMSFloor)
    #expect(subFloor.flags.contains("median_delta_rms_below_fp16_half_min_normal_floor"))
  }
}
