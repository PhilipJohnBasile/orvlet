// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import Testing
@testable import OrvletEngine

/// Row 2022: the template reader behind the reasoning object `/v1/models` lists (no weights), then the
/// real listing of Qwen3-0.6B-4bit.
@Suite(.serialized) struct EngineModelListRow2022Tests {
  init() { MetalLibraryAnchor.register }

  private let qwen3 = "{% if enable_thinking is defined and enable_thinking is false %}<think>\n\n</think>{% endif %}<think>"
  private let harmony = "Reasoning: {{ reasoning_effort | default('medium') }} {% if reasoning_effort == 'low' %}{% elif reasoning_effort == \"high\" %}{% endif %}"

  @Test func aThinkingSwitchTemplateAdvertisesNoneAndDefaultsOff() throws {
    let controls = try #require(EngineReasoningControls.read(template: qwen3))
    #expect(controls.hasSwitch && !controls.defaultEnabled)
    #expect(controls.supportedEfforts == ["none"])
    #expect(controls.defaultEffort == nil)
    let wire = controls.wire
    #expect(wire["default_enabled"] as? Bool == false)
    #expect(wire["supported_efforts"] as? [String] == ["none"])
  }

  @Test func anEffortTemplateListsTheEffortsItNames() throws {
    let controls = try #require(EngineReasoningControls.read(template: harmony))
    #expect(!controls.hasSwitch && controls.defaultEnabled)
    #expect(controls.supportedEfforts == ["low", "medium", "high"])
    #expect(controls.defaultEffort == "low")
  }

  @Test func aTemplateWithoutReasoningAdvertisesNothing() {
    #expect(EngineReasoningControls.read(template: "{{ messages }}") == nil)
  }

  @Test func theModelListingWireCarriesContextAndReasoning() {
    var entry = LocalModelListing(id: "m", loaded: true, format: "mlx", contextTokens: 4096)
    entry.reasoningControls = EngineReasoningControls.read(template: qwen3)
    #expect(entry.contextTokens == 4096)
    #expect(entry.reasoningControls?.wire["supported_efforts"] as? [String] == ["none"])
  }

  @Test func modelListAdvertisesEffectiveContextAndReasoningControls() async throws {
    guard let rig = try await EngineAPIReceiptsRig.start() else { return }
    defer { Task { await rig.finish() } }
    let answer = try await rig.json("GET", "/v1/models")
    let entry = try #require((answer.object["data"] as? [[String: Any]])?.first { $0["id"] as? String == rig.model })
    let context = try #require(entry["context_length"] as? Int)
    #expect(context > 0 && entry["max_model_len"] as? Int == context)
    let reasoning = try #require(entry["reasoning"] as? [String: Any])
    #expect(reasoning["default_enabled"] as? Bool == false)
    #expect((reasoning["supported_efforts"] as? [String])?.contains("none") == true)
    print("[row 2022] \(rig.model): context_length=\(context) max_model_len=\(entry["max_model_len"] ?? "-") reasoning=\(reasoning)")
  }
}
