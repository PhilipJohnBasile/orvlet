// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLXLMCommon
import Testing
@testable import OrvletEngine

/// specs/model-family-mistral-row2911.md: the legacy `[TOOL_CALLS]` list and the `[THINK]` protocol.
@Suite struct MistralFamilyRow2911Tests {
  private var weather: [[String: any Sendable]] {
    let json = #"[{"type":"function","function":{"name":"get_weather","description":"Weather.","parameters":{"type":"object","properties":{"city":{"type":"string"}},"required":["city"]}}}]"#
    let parsed = try? JSONSerialization.jsonObject(with: Data(json.utf8))
    return (parsed as? [[String: any Sendable]]) ?? []
  }

  private func outputs(_ text: String) -> [ToolCallProcessor.Output] {
    let processor = ToolCallProcessor(format: .mistral, tools: weather)
    var all: [ToolCallProcessor.Output] = []
    if let visible = processor.processChunk(text), !visible.isEmpty { all.append(.response(visible)) }
    all += processor.processEOSOutputs()
    return all
  }

  private func calls(_ items: [ToolCallProcessor.Output]) -> [ToolCall] {
    items.compactMap { if case .toolCall(let call) = $0 { call } else { nil } }
  }

  @Test func jsonListIsReadAsCalls() {
    let found = calls(outputs(#"[TOOL_CALLS][{"name": "get_weather", "arguments": {"city": "Paris"}}]"#))
    #expect(found.count == 1)
    #expect(found.first?.function.name == "get_weather")
    #expect(found.first?.function.arguments["city"] == .string("Paris"))
  }

  @Test func pythonLiteralListIsReadAsCalls() {
    let found = calls(outputs("[TOOL_CALLS][{'name': 'get_weather', 'arguments': {'city': 'Paris'}}]"))
    #expect(found.count == 1)
    #expect(found.first?.function.arguments["city"] == .string("Paris"))
  }

  @Test func severalCallsAreAllRead() {
    let found = calls(outputs(#"[TOOL_CALLS][{"name": "get_weather", "arguments": {"city": "Paris"}}, {"name": "get_weather", "arguments": {"city": "Rome"}}]"#))
    #expect(found.map { $0.function.arguments["city"] } == [.string("Paris"), .string("Rome")])
  }

  @Test func versionThirteenFormIsUnchanged() {
    let found = calls(outputs(#"[TOOL_CALLS]get_weather[ARGS]{"city": "Paris"}"#))
    #expect(found.count == 1)
    #expect(found.first?.function.arguments["city"] == .string("Paris"))
  }

  @Test func truncatedListIsRejectedNotDispatched() {
    let items = outputs(#"[TOOL_CALLS][{"name": "get_weather", "arguments": {"city": "Par"#)
    #expect(calls(items).isEmpty)
    #expect(items.contains { if case .rejectedToolCall = $0 { true } else { false } })
  }

  @Test func thinkProtocolFollowsTheInstalledTemplate() throws {
    let directory = FileManager.default.temporaryDirectory.appendingPathComponent("mistral-think-\(UUID().uuidString)")
    try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: directory) }
    try "{{ '[THINK]' }}x{{ '[/THINK]' }}{{ tools }}".write(to: directory.appendingPathComponent("chat_template.jinja"), atomically: true, encoding: .utf8)
    let config = NativeModelLoadConfiguration.mistralThinkProtocol(directory: directory, family: "mistral3")
    #expect(config?.startDelimiter == "[THINK]")
    #expect(config?.endDelimiter == "[/THINK]")
    #expect(NativeModelLoadConfiguration.mistralThinkProtocol(directory: directory, family: "qwen3") == nil)
    #expect(!NativeModelLoadConfiguration.requiresReasoning(label: "x/Magistral", family: "mistral3", directory: directory))
    let controls = EngineReasoningControls.read(template: "{{ '[THINK]' }}")
    #expect(controls?.defaultEnabled == true && controls?.hasSwitch == false)
    #expect(HubCatalog.templateCapabilities("{{ '[THINK]' }}").contains("reasoning"))
    try "{{ 'plain' }}".write(to: directory.appendingPathComponent("chat_template.jinja"), atomically: true, encoding: .utf8)
    #expect(NativeModelLoadConfiguration.mistralThinkProtocol(directory: directory, family: "mistral3") == nil)
  }

  private func writeSafetensors(_ url: URL, tensors: [String]) throws {
    var header: [String: Any] = [:]
    for (index, name) in tensors.enumerated() { header[name] = ["dtype": "F32", "shape": [1], "data_offsets": [index * 4, index * 4 + 4]] }
    let json = try JSONSerialization.data(withJSONObject: header)
    var length = UInt64(json.count).littleEndian
    var data = Data(bytes: &length, count: 8)
    data.append(json)
    data.append(Data(count: tensors.count * 4))
    try data.write(to: url)
  }

  @Test func staleShardIndexIsCompleteOnlyForAWholeShardSet() throws {
    let directory = FileManager.default.temporaryDirectory.appendingPathComponent("stale-index-\(UUID().uuidString)")
    try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: directory) }
    try writeSafetensors(directory.appendingPathComponent("model-00001-of-00002.safetensors"), tensors: ["a", "b"])
    // Shard 2 of 2 is missing: a partial download.
    #expect(!HubModelFiles.indexIsStale(directory))
    try writeSafetensors(directory.appendingPathComponent("model-00002-of-00002.safetensors"), tensors: ["c"])
    #expect(HubModelFiles.indexIsStale(directory))
    // A truncated shard is not trusted.
    let truncated = directory.appendingPathComponent("model-00002-of-00002.safetensors")
    let bytes = try Data(contentsOf: truncated)
    try bytes.prefix(bytes.count - 2).write(to: truncated)
    #expect(!HubModelFiles.indexIsStale(directory))
  }
}
