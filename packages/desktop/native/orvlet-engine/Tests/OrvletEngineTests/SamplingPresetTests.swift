// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
import Foundation
import Testing
@testable import OrvletEngine

struct SamplingPresetTests {
  private func request(_ fields: [String: Any] = [:]) throws -> LocalInferenceRequest {
    var body: [String: Any] = ["messages": [["role": "user", "content": "hello"]]]
    for (key, value) in fields { body[key] = value }
    return try LocalAPIRequest(body: JSONSerialization.data(withJSONObject: body), anthropic: false).inference
  }

  @Test func explicitEmptyControlsOverrideAliasAndModelDefaults() throws {
    var defaults = EngineModelPreset(model: "model")
    defaults.logitBias = ["4": -100]; defaults.bannedStrings = ["base"]
    var alias = EngineModelPreset(model: "model", alias: "writing")
    alias.bannedStrings = ["alias"]
    let table = EnginePresetTable([defaults, alias], modelIDs: ["model"])
    var original = try request()
    original.cachePartition = PromptCachePartition.forCaller(key: "private", salt: "one")
    let resolved = table.applying(model: "model", alias: "writing", to: original)
    #expect(resolved.controls.logitBias == [4: -100])
    #expect(resolved.controls.bannedStrings == ["alias"])
    #expect(resolved.cachePartition == original.cachePartition)
    let cleared = table.applying(model: "model", alias: "writing", to: try request(["logit_bias": [:], "banned_strings": []]))
    #expect(cleared.controls.isEmpty)
    alias.logitBias = [:]; alias.bannedStrings = []
    let emptyAlias = EnginePresetTable([defaults, alias], modelIDs: ["model"]).applying(model: "model", alias: "writing", to: original)
    #expect(emptyAlias.controls.isEmpty)
  }

  @Test func thinkingHistoryUsesRequestThenAliasThenModel() throws {
    var base = EngineModelPreset(model: "fixture")
    base.excludeThinkingBlocks = true
    var alias = EngineModelPreset(model: "fixture", alias: "full")
    alias.excludeThinkingBlocks = false
    let table = EnginePresetTable([base, alias], modelIDs: ["fixture"])
    let messages = [["role": "user", "content": "first"],
      ["role": "assistant", "content": "<think>work</think>answer", "reasoning_content": "work"],
      ["role": "user", "content": "next"]]
    let original = try request(["messages": messages, "prompt_cache_key": "fixture"])
    #expect(table.applying(model: "fixture", alias: nil, to: original).messages[1].content == "answer")
    #expect(table.applying(model: "fixture", alias: "full", to: original).messages == original.messages)
    let explicit = try request(["messages": messages, "exclude_thinking_blocks": false])
    #expect(table.applying(model: "fixture", alias: nil, to: explicit).messages == original.messages)
    let noPreset = EnginePresetTable([], modelIDs: ["fixture"])
    let optIn = try request(["messages": messages, "exclude_thinking_blocks": true])
    #expect(noPreset.applying(model: "fixture", alias: nil, to: optIn).messages[1].reasoning == nil)
    #expect(table.applying(model: "fixture", alias: nil, to: original).cachePartition == original.cachePartition)
    #expect(throws: (any Error).self) { try request(["exclude_thinking_blocks": "true"]) }
  }

  @Test func savedControlValidationMatchesTheRequestBoundary() {
    var preset = EngineModelPreset(model: "model")
    preset.logitBias = ["01": 1]; #expect(preset.problem != nil)
    preset.logitBias = ["2147483648": 1]; #expect(preset.problem != nil)
    preset.logitBias = ["4": 101]; #expect(preset.problem != nil)
    preset.logitBias = ["4": -100]; #expect(preset.problem == nil)
    preset.bannedStrings = [String(repeating: "é", count: 129)]; #expect(preset.problem != nil)
    preset.bannedStrings = ["safe"]; #expect(preset.problem == nil)
  }

  @Test func resolvedControlsRefuseIncompatibleRequests() throws {
    var preset = EngineModelPreset(model: "model"); preset.bannedStrings = ["bad"]
    let table = EnginePresetTable([preset], modelIDs: ["model"])
    var request = try request(); request.thinking = true
    let resolved = table.applying(model: "model", alias: nil, to: request)
    #expect(throws: (any Error).self) { try resolved.controls.validate(resolved) }
  }
}
