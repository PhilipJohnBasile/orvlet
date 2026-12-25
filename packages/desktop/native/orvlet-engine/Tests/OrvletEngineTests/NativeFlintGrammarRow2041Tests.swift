// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import MLXLLM
import MLXLMCommon
import Testing
@testable import OrvletEngine

/// Grammar-constrained Flint tool calls (specs/orvlet-engine-flint-grammar-row-2041.md). The envelope tests run anywhere;
/// the tokenizer and model tests are opt-in with `ORVLET_ENGINE_TEST_FLINT_FOLDER` and download nothing.
@Suite(.serialized) struct NativeFlintGrammarRow2041Tests {
  init() { MetalLibraryAnchor.register }

  static func tool(_ name: String, _ schema: String) -> LocalToolDefinition {
    var tool = LocalToolDefinition(name: name, description: "", parameters: Data(schema.utf8))
    tool.strict = true
    return tool
  }
  static let weather = tool("get_weather", #"{"type":"object","properties":{"city":{"type":"string"},"days":{"type":"integer"},"unit":{"enum":["c","f"]}},"required":["city","days"],"additionalProperties":false}"#)
  static let ping = tool("ping", #"{"type":"object","properties":{}}"#)
  static let anything = tool("any", #"{"type":"object"}"#)

  static func bytes(_ parts: [String]) -> [UInt8] {
    parts.flatMap { part -> [UInt8] in
      switch part {
      case "<arg_key>": [ToolCallFlintEnvelope.keyOpen]
      case "</arg_key>": [ToolCallFlintEnvelope.keyClose]
      case "<arg_value>": [ToolCallFlintEnvelope.valueOpen]
      case "</arg_value>": [ToolCallFlintEnvelope.valueClose]
      default: Array(part.utf8)
      }
    }
  }

  static func envelope(_ tools: [LocalToolDefinition] = [weather, ping, anything]) -> ToolCallFlintEnvelope {
    ToolCallFlintEnvelope(names: tools.map(\.name), schemas: ToolCallConstraint.schemas(tools))!
  }

  @Test func theEnvelopeAcceptsOnlyDeclaredCallsWithValidArguments() throws {
    let e = Self.envelope()
    func state(_ parts: [String]) -> ToolCallFlintEnvelope.State? { e.advance(e.initial, bytes: Self.bytes(parts)) }
    let good = try #require(state(["get_weather", "<arg_key>", "city", "</arg_key>", "<arg_value>", "Paris, France", "</arg_value>",
      "<arg_key>", "days", "</arg_key>", "<arg_value>", "3", "</arg_value>"]))
    #expect(e.isComplete(good))
    let withEnum = try #require(state(["get_weather", "<arg_key>", "unit", "</arg_key>", "<arg_value>", "f", "</arg_value>",
      "<arg_key>", "city", "</arg_key>", "<arg_value>", "x", "</arg_value>", "<arg_key>", "days", "</arg_key>", "<arg_value>", "-12", "</arg_value>"]))
    #expect(e.isComplete(withEnum), "parameters may come in any order")
    // No arguments: complete only when nothing is required.
    #expect(e.isComplete(try #require(state(["ping"]))))
    #expect(!e.isComplete(try #require(state(["get_weather"]))))
    #expect(!e.isComplete(try #require(state(["get_weather", "<arg_key>", "city", "</arg_key>", "<arg_value>", "Rome", "</arg_value>"]))),
      "a required parameter is missing")
    // Malformed: an undeclared tool, a misspelled or repeated parameter, a non-integer, an enum outside its set,
    // a value that never closes, whitespace inside the call, a stray tag.
    #expect(state(["rm_rf"]) == nil)
    #expect(state(["get_weather", "<arg_key>", "cityy"]) == nil)
    #expect(state(["get_weather", "<arg_key>", "city", "</arg_key>", "<arg_value>", "a", "</arg_value>", "<arg_key>", "city"]) == nil)
    #expect(state(["get_weather", "<arg_key>", "days", "</arg_key>", "<arg_value>", "three"]) == nil)
    #expect(state(["get_weather", "<arg_key>", "days", "</arg_key>", "<arg_value>", "3.5"]) == nil)
    #expect(state(["get_weather", "<arg_key>", "unit", "</arg_key>", "<arg_value>", "k"]) == nil)
    #expect(state(["get_weather", "<arg_key>", "city", "</arg_key>", "<arg_value>", "a", "<arg_key>"]) == nil)
    #expect(state(["get_weather", " "]) == nil)
    #expect(state(["get_weather", "</arg_key>"]) == nil)
    // A tool whose parameters are open takes any key and free text.
    #expect(e.isComplete(try #require(state(["any", "<arg_key>", "whatever", "</arg_key>", "<arg_value>", "{x}", "</arg_value>"]))))
    // A tool name that is a prefix of another stays a name until a tag follows.
    let prefixed = ToolCallFlintEnvelope(names: ["get", "get_weather"], schemas: ToolCallConstraint.schemas([Self.ping, Self.ping]))!
    #expect(prefixed.isComplete(try #require(prefixed.advance(prefixed.initial, bytes: Array("get".utf8)))))
    #expect(prefixed.isComplete(try #require(prefixed.advance(prefixed.initial, bytes: Array("get_weather".utf8)))))
  }

  // MARK: Real tokenizer

  static var folder: URL? { NativeFlintLongContextRow2037Tests.folder.map { URL(fileURLWithPath: $0) } }

  @Test(.enabled(if: NativeFlintGrammarRow2041Tests.folder != nil), .flintCheckpoint)
  func theRealVocabularyGivesTheArgumentTagsTheirReservedBytes() throws {
    let directory = try #require(Self.folder)
    let vocabulary = try StructuredOutputVocabulary(tokenizerFile: directory.appendingPathComponent("tokenizer.json"))
    #expect(vocabulary.hasStructuralMarkers)
    for (index, id) in [150012, 150013, 150014, 150015].enumerated() {
      #expect(vocabulary.tokenBytes[id] == [StructuredOutputVocabulary.structuralMarkerBytes[index]])
    }
    #expect(vocabulary.tokenBytes.allSatisfy { $0 == nil || $0!.count == 1 || !$0!.contains { $0 >= 0xF8 } })
    #expect(vocabulary.tokenBytes[150010] == nil && vocabulary.tokenBytes[150011] == nil, "the call opener and closer stay dedicated")
  }

  @Test(.enabled(if: NativeFlintGrammarRow2041Tests.folder != nil), .flintCheckpoint)
  func theProcessorAllowsTheModelsOwnCallAndNothingMalformed() async throws {
    let directory = try #require(Self.folder)
    let tokenizer = try await NativeMLXTokenizerLoader().load(from: directory)
    let vocabulary = try StructuredOutputVocabulary(tokenizerFile: directory.appendingPathComponent("tokenizer.json"))
    let tools = [Self.weather, Self.ping]
    let decision = ToolCallConstraint.decide(parser: ToolCallConstraint.flintParser, tools: tools, vocabulary: vocabulary,
      tokenID: { text in let ids = tokenizer.encode(text: text, addSpecialTokens: false); return ids.count == 1 ? ids[0] : nil },
      endTokens: [150001, 150003, 150005, 150018], reasoning: nil, promptTokens: [], control: nil)
    guard case .constrained(let processor) = decision else { Issue.record("not constrained: \(decision)"); return }
    let call = "<tool_call>get_weather<arg_key>city</arg_key><arg_value>Paris</arg_value><arg_key>days</arg_key><arg_value>3</arg_value></tool_call>"
    let ids = tokenizer.encode(text: call, addSpecialTokens: false)
    #expect(ids.first == 150010 && ids.last == 150011)
    // The model's own call is allowed token by token.
    for (position, id) in ids.enumerated() {
      let allowed = processor.allowedNext(vocabularySize: vocabulary.count)
      if position == 0 { #expect(allowed == nil, "free text may open a call") } else {
        #expect(allowed?.contains(id) == true, "token \(position) (\(tokenizer.decode(tokenIds: [id], skipSpecialTokens: false))) must be allowed")
      }
      processor.observe(id)
    }
    // After the opener only tool-name starts are allowed: not a digit, not an argument tag, not the closer.
    let fresh = try #require({ () -> ToolCallConstraintProcessor? in
      if case .constrained(let p) = decision { return p.copy() as? ToolCallConstraintProcessor } else { return nil } }())
    fresh.observe(150010)
    let start = try #require(fresh.allowedNext(vocabularySize: vocabulary.count))
    #expect(!start.contains(150012) && !start.contains(150011) && !start.contains(tokenizer.encode(text: "7", addSpecialTokens: false)[0]))
    #expect(start.contains(tokenizer.encode(text: "ping", addSpecialTokens: false)[0]) || start.contains(tokenizer.encode(text: "get", addSpecialTokens: false)[0]))
    // Inside the integer argument only digits (and a sign) fit; words and the closer do not.
    for id in tokenizer.encode(text: "get_weather<arg_key>days</arg_key><arg_value>", addSpecialTokens: false) { fresh.observe(id) }
    let inValue = try #require(fresh.allowedNext(vocabularySize: vocabulary.count))
    #expect(inValue.contains(tokenizer.encode(text: "3", addSpecialTokens: false)[0]))
    #expect(!inValue.contains(tokenizer.encode(text: "three", addSpecialTokens: false)[0]) && !inValue.contains(150015) && !inValue.contains(150011))
  }

  @Test(.enabled(if: NativeFlintGrammarRow2041Tests.folder != nil), .flintCheckpoint)
  func theEngineBuildsTheConstraintForALoadedFlintRequest() async throws {
    let directory = try #require(Self.folder)
    await NativeQwenArchitectureRegistration.register()
    let container = try await LLMModelFactory.shared.loadContainer(from: directory, using: NativeMLXTokenizerLoader())
    let vocabulary = try StructuredOutputVocabulary(tokenizerFile: directory.appendingPathComponent("tokenizer.json"))
    var request = LocalInferenceRequest(messages: [.init(role: .user, content: "Hi")], tools: [Self.weather], toolChoice: .auto, parallelTools: true)
    request.thinking = true
    let built = request
    let engaged: Bool = await container.perform { context in
      ToolCallConstraint.parser(context.configuration) == ToolCallConstraint.flintParser
        && ToolCallConstraint.make(context: context, request: built, vocabulary: vocabulary, promptTokens: [], control: nil) != nil
    }
    #expect(engaged, "a Flint request with tools must get the grammar, not validation only")
  }

  // MARK: Real model

  /// Sampling at temperature 1.0 is the case that produces malformed calls without a grammar; every sampled call must
  /// satisfy the schema.
  @Test(.enabled(if: NativeFlintGrammarRow2041Tests.folder != nil), .flintCheckpoint)
  func sampledCallsAlwaysSatisfyTheSchema() async throws {
    let folder = try #require(NativeFlintLongContextRow2037Tests.folder)
    var options = EngineOptions()
    options.home = "/nonexistent"
    options.libraryFolders = [EngineLibraryFolder(id: "flint", path: folder)]
    let host = EngineModelHost(governor: EngineGovernor(observeSystem: false), options: options)
    let entry = try #require(await host.models(refresh: true).first { $0.kind == "chat" })
    let server = LocalModelServer(responder: host, port: 0, accessToken: Qwen38RealCheckpointTests.token, embeddingResponder: host)
    try server.start()
    defer { try? server.stop() }
    let port = UInt16(try #require(server.endpoint?.port))
    let schema: [String: Any] = ["type": "object", "properties": ["city": ["type": "string"], "days": ["type": "integer"],
      "unit": ["enum": ["c", "f"]]], "required": ["city", "days"], "additionalProperties": false]
    let tool: [String: Any] = ["type": "function", "function": ["name": "get_weather", "description": "Forecast", "parameters": schema, "strict": true]]
    var valid = 0, calls = 0
    let prompts = ["Weather in Paris for 3 days in celsius.", "How hot will it be in Cairo over the next week? Fahrenheit please.",
      "forecast: Oslo, two days", "I need the weather for Lima tomorrow and the day after, in c.", "Check Tokyo's weather, 5 days.",
      "What's it like in Reykjavik for ten days?"]
    for round in 0..<2 {
      for prompt in prompts {
        let reply = try await Qwen38RealCheckpointTests.chat(port, ["model": entry.id, "temperature": 1.0, "top_p": 0.95, "top_k": 20, "max_tokens": 700,
          "tools": [tool], "tool_choice": "required", "messages": [["role": "user", "content": prompt + (round == 1 ? " Be brief." : "")]]])
        guard reply["httpStatus"] as? Int == 200 else { Issue.record("\(reply)"); continue }
        let message = Qwen38RealCheckpointTests.message(reply)
        for call in message["tool_calls"] as? [[String: Any]] ?? [] {
          calls += 1
          let function = call["function"] as? [String: Any] ?? [:]
          guard function["name"] as? String == "get_weather",
            let arguments = try? JSONSerialization.jsonObject(with: Data((function["arguments"] as? String ?? "").utf8)) as? [String: Any],
            arguments["city"] is String, let days = arguments["days"] as? Int, days == days,
            Set(arguments.keys).isSubset(of: ["city", "days", "unit"]),
            arguments["unit"] == nil || ["c", "f"].contains(arguments["unit"] as? String ?? "") else { continue }
          valid += 1
        }
      }
    }
    print("FLINT_GRAMMAR valid \(valid) of \(calls) sampled calls")
    #expect(calls >= 10 && valid == calls, "\(valid) of \(calls) sampled calls satisfied the schema")
  }
}
