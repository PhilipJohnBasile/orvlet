// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Pure-CPU Swift unit tests (zero Metal/GPU execution) for reasoning-effort
// discovery and Qwen3.8 OpenCode profile validation, mirroring
// `packages/shared/test/council-r4-seat3-wave-a4c.test.ts`.

import Foundation
import Testing
@testable import OrvletEngine

@Suite(.serialized)
struct ReasoningDiscoveryOpenCodeRow3373Tests {
  private func num(_ value: Double) -> DiscoveryJSONValue3373 { .number(value) }
  private func str(_ value: String) -> DiscoveryJSONValue3373 { .string(value) }
  private func obj(_ pairs: [(String, DiscoveryJSONValue3373)]) -> DiscoveryJSONValue3373 {
    .object(Dictionary(uniqueKeysWithValues: pairs))
  }
  private func expectCode(_ code: String, _ body: () throws -> Void) {
    do {
      try body()
      Issue.record("expected failure \(code)")
    } catch let failure as CoreFailure {
      #expect(failure.code == code)
    } catch {
      Issue.record("unexpected error type")
    }
  }

  @Test func discoversTemplateFlagAndRejectsNoncommercial() throws {
    let holo = try discoverReasoningEffortCapabilities3373(metadataInput: obj([
      ("modelId", str("mlx-community/Holo4-35B-A3B-4bit")),
      ("spdxLicense", str("Apache-2.0")),
      ("chatTemplate", str("{% if enable_thinking %}<think>{% endif %}{% if reasoning_effort %}{{ reasoning_effort }}{% endif %}")),
      ("supportedReasoningEfforts", .array([str("none"), str("low"), str("medium"), str("high")])),
    ]))
    #expect(holo.mode == .templateFlag)
    #expect(holo.supportedEfforts == ["none", "low", "medium", "high"])
    #expect(holo.defaultEffort == "medium")
    #expect(holo.supportsThinkingToggle)

    expectCode("noncommercial_model_skipped") {
      _ = try discoverReasoningEffortCapabilities3373(metadataInput: obj([
        ("modelId", str("GigaChat-4-37B-A4B")), ("spdxLicense", str("NonCommercial-Research")),
      ]))
    }
    expectCode("invalid_model_metadata") {
      _ = try discoverReasoningEffortCapabilities3373(metadataInput: obj([("spdxLicense", str("Apache-2.0"))]))
    }
  }

  @Test func discoversSteeringThinkTagsAndNoneModes() throws {
    let steering = try discoverReasoningEffortCapabilities3373(metadataInput: obj([
      ("modelId", str("steer-model")), ("spdxLicense", str("MIT")),
      ("reasoningEffortSteering", obj([("low", num(1)), ("high", num(2))])),
    ]))
    #expect(steering.mode == .activationSteering)
    #expect(Set(steering.supportedEfforts) == ["low", "high"])
    #expect(steering.supportsThinkingToggle)

    let tags = try discoverReasoningEffortCapabilities3373(metadataInput: obj([
      ("modelId", str("tag-model")), ("spdxLicense", str("BSD-3-Clause")),
      ("specialTokens", .array([str("<think>"), str("</think>")])),
    ]))
    #expect(tags.mode == .thinkTags)
    #expect(tags.supportedEfforts == ["medium"])
    #expect(!tags.supportsThinkingToggle)

    let plain = try discoverReasoningEffortCapabilities3373(metadataInput: obj([
      ("modelId", str("plain-model")), ("spdxLicense", str("Apache-2.0")),
    ]))
    #expect(plain.mode == .none)
    #expect(plain.supportedEfforts.isEmpty)
    #expect(plain.defaultEffort == nil)
  }

  @Test func validatesQwen38OpenCodeProfileAndRejectsDeterministicSampling() throws {
    let profile = try validateQwen38OpenCodeProfile3373(profileInput: obj([
      ("modelId", str("Qwen3.8-27B-OpenCode-Adapted")),
      ("spdxLicense", str("Apache-2.0")),
      ("modelFamily", str("qwen3_8")),
      ("paramsB", num(27)),
      ("variant", str("opencode_adapted")),
      ("toolFormat", str("opencode_patch")),
      ("declaredTools", .array([str("read"), str("edit"), str("bash"), str("grep")])),
      ("maxContextTokens", num(131_072)),
      ("deterministicMode", .bool(true)),
      ("temperature", num(0)),
    ]))
    #expect(profile.temperature == 0)
    #expect(profile.topP == 1.0)
    #expect(profile.maxTurnBudget == 48)

    expectCode("invalid_opencode_sampling") {
      _ = try validateQwen38OpenCodeProfile3373(profileInput: obj([
        ("modelId", str("Qwen3.8-27B-OpenCode-Adapted")),
        ("spdxLicense", str("Apache-2.0")),
        ("modelFamily", str("qwen3_8")),
        ("paramsB", num(27)),
        ("variant", str("opencode_adapted")),
        ("toolFormat", str("opencode_patch")),
        ("declaredTools", .array([str("read"), str("edit"), str("bash")])),
        ("maxContextTokens", num(131_072)),
        ("deterministicMode", .bool(true)),
        ("temperature", num(0.2)),
      ]))
    }
    expectCode("incomplete_opencode_repo_tools") {
      _ = try validateQwen38OpenCodeProfile3373(profileInput: obj([
        ("modelId", str("Qwen3.8-27B-OpenCode-Adapted")),
        ("spdxLicense", str("Apache-2.0")),
        ("modelFamily", str("qwen3_8")),
        ("paramsB", num(27)),
        ("variant", str("opencode_adapted")),
        ("toolFormat", str("opencode_patch")),
        ("declaredTools", .array([str("read"), str("edit")])),
        ("maxContextTokens", num(131_072)),
      ]))
    }
    expectCode("invalid_qwen38_param_scale") {
      _ = try validateQwen38OpenCodeProfile3373(profileInput: obj([
        ("modelId", str("Qwen3.8-27B-OpenCode-Adapted")),
        ("spdxLicense", str("Apache-2.0")),
        ("modelFamily", str("qwen3_8")),
        ("paramsB", num(10)),
        ("variant", str("opencode_adapted")),
        ("toolFormat", str("opencode_patch")),
        ("declaredTools", .array([str("read"), str("edit"), str("bash")])),
        ("maxContextTokens", num(131_072)),
      ]))
    }
  }
}
