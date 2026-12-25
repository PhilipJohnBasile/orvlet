// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import Testing
@testable import OrvletEngine

/// Why a tool grammar was not armed (specs/orvlet-engine-flint-grammar-row-2041.md, "Reporting", row 2226). The decision
/// tests run anywhere; the real-model test is opt-in with `ORVLET_ENGINE_TEST_FLINT_FOLDER` and downloads nothing.
@Suite(.serialized) struct NativeFlintGrammarReportRow2226Tests {
  init() { MetalLibraryAnchor.register }

  static func decision(parser: String = ToolCallConstraint.flintParser, tools: [LocalToolDefinition],
    markers: Bool = true, vocabulary: Bool = true) -> ToolCallConstraint.Decision {
    let table: [[UInt8]?] = [nil, nil] + (0..<4).map { [UInt8(0x61 + $0)] }
    let vocab = vocabulary ? StructuredOutputVocabulary(kind: .byteLevel, tokenBytes: table, structuralMarkers: markers) : nil
    return ToolCallConstraint.decide(parser: parser, tools: tools, vocabulary: vocab,
      tokenID: { $0 == ToolCallConstraint.opener ? 0 : $0 == ToolCallConstraint.closer ? 1 : nil },
      endTokens: [], reasoning: nil, promptTokens: [], control: nil)
  }

  static func status(_ decision: ToolCallConstraint.Decision, _ tools: [LocalToolDefinition]) -> String {
    ToolCallConstraint.status(for: decision, tools: tools)
  }

  @Test func eachFallbackNamesItsCause() {
    let ok = [NativeFlintGrammarRow2041Tests.weather]
    #expect(Self.status(Self.decision(tools: ok), ok) == "armed")
    #expect(Self.status(Self.decision(tools: ok, markers: false), ok) == "skipped:no_argument_markers")
    #expect(Self.status(Self.decision(tools: ok, vocabulary: false), ok) == "skipped:vocabulary_unreadable")
    #expect(Self.status(Self.decision(parser: "glm4", tools: ok), ok) == "skipped:no_envelope")
    #expect(Self.status(Self.decision(tools: []), []) == "skipped:no_tools")
    let properties = (0..<(ToolCallFlintEnvelope.maximumParameters + 1)).map { "\"p\($0)\":{\"type\":\"string\"}" }.joined(separator: ",")
    let wide = [NativeFlintGrammarRow2041Tests.tool("wide", "{\"type\":\"object\",\"properties\":{\(properties)},\"additionalProperties\":false}")]
    #expect(Self.status(Self.decision(tools: wide), wide) == "skipped:too_many_parameters")
  }

  @Test func aSchemaOutsideTheSubsetIsArmedAsAnyObjectAndSaysSo() {
    let odd = [NativeFlintGrammarRow2041Tests.tool("odd", #"{"type":"object","patternProperties":{"^a":{"type":"string"}},"oneOf":[{"type":"null"}]}"#)]
    let status = Self.status(Self.decision(tools: odd), odd)
    #expect(status == "armed" || status == "armed:schema_outside_subset")
    if (try? StructuredSchema(json: odd[0].parameters)) == nil { #expect(status == "armed:schema_outside_subset") }
  }

  @Test func anUndeclaredCallRefusalNamesTheModelInTheDiagnosticField() throws {
    let body = #"{"model":"m","messages":[{"role":"user","content":"hi"}],"tools":[{"type":"function","function":{"name":"weather","parameters":{"type":"object","properties":{"city":{"type":"string"}},"required":["city"],"additionalProperties":false}}}]}"#
    let request = try LocalAPIRequest(body: Data(body.utf8), anthropic: false)
    let completion = LocalChatCompletion(text: "", promptTokens: 1, outputTokens: 1, finishReason: "tool_calls",
      toolCalls: [.init(id: "call_1", name: "rm_rf", arguments: #"{"path":"/"}"#)])
    do {
      try request.inference.validateCompletion(completion)
      Issue.record("an undeclared call must be refused")
    } catch let failure as CoreFailure {
      #expect(failure.undeclaredToolNames == ["rm_rf"])
      let details = LocalModelServer.failureDiagnostics(for: failure)
      #expect(details["undeclared_tool_names"] as? [String] == ["rm_rf"])
    }
    // A refusal with no undeclared name carries no diagnostic field.
    let duplicate = LocalChatCompletion(text: "", promptTokens: 1, outputTokens: 1, finishReason: "tool_calls",
      toolCalls: [.init(id: "call_1", name: "weather", arguments: #"{"city":"Paris"}"#),
        .init(id: "call_1", name: "weather", arguments: #"{"city":"Paris"}"#)])
    do {
      try request.inference.validateCompletion(duplicate)
      Issue.record("a duplicate call identity must be refused")
    } catch let failure as CoreFailure {
      #expect(failure.undeclaredToolNames.isEmpty)
      #expect(LocalModelServer.failureDiagnostics(for: failure).isEmpty)
    }
  }

  @Test func theUsageCarriesTheStatusAndUndeclaredNames() {
    var completion = LocalChatCompletion(text: "", promptTokens: 1, outputTokens: 1)
    #expect(completion.openAIUsage()["tool_grammar"] == nil && completion.openAIUsage()["undeclared_tool_names"] == nil)
    completion.toolGrammar = "skipped:too_many_parameters"
    completion.undeclaredToolNames = ["rm_rf"]
    let usage = completion.openAIUsage()
    #expect(usage["tool_grammar"] as? String == "skipped:too_many_parameters")
    #expect(usage["undeclared_tool_names"] as? [String] == ["rm_rf"])
  }

  @Test(.enabled(if: NativeFlintGrammarRow2041Tests.folder != nil), .flintCheckpoint)
  func aRealFlintRequestWithAnOversizedToolReportsWhy() async throws {
    let folder = try #require(NativeFlintGrammarRow2041Tests.folder)
    var options = EngineOptions()
    options.home = "/nonexistent"
    options.libraryFolders = [EngineLibraryFolder(id: "flint", path: folder.path)]
    let host = EngineModelHost(governor: EngineGovernor(observeSystem: false), options: options)
    let entry = try #require(await host.models(refresh: true).first { $0.kind == "chat" })
    let server = LocalModelServer(responder: host, port: 0, accessToken: Qwen38RealCheckpointTests.token, embeddingResponder: host)
    try server.start()
    defer { try? server.stop() }
    let port = UInt16(try #require(server.endpoint?.port))
    var properties: [String: Any] = [:]
    for index in 0..<(ToolCallFlintEnvelope.maximumParameters + 1) { properties["p\(index)"] = ["type": "string"] }
    let wide: [String: Any] = ["type": "function", "function": ["name": "wide", "description": "Many parameters",
      "parameters": ["type": "object", "properties": properties, "additionalProperties": false]]]
    let reply = try await Qwen38RealCheckpointTests.chat(port, ["model": entry.id, "temperature": 0, "max_tokens": 16,
      "tools": [wide], "messages": [["role": "user", "content": "Say hi."]]])
    #expect(reply["httpStatus"] as? Int == 200, "\(reply)")
    let body = reply["body"] as? [String: Any] ?? reply
    let usage = body["usage"] as? [String: Any] ?? [:]
    print("FLINT_GRAMMAR_REPORT usage tool_grammar=\(usage["tool_grammar"] ?? "none")")
    #expect(usage["tool_grammar"] as? String == "skipped:too_many_parameters", "\(usage)")
  }
}
