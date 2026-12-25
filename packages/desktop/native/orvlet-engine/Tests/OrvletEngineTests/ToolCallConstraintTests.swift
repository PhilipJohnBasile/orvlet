// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import Testing
@testable import OrvletEngine

/// Constrained tool calls on MLX with a synthetic vocabulary
/// (specs/orvlet-engine-structured-output.md, "Constrained tool calls on MLX").
@Suite struct ToolCallConstraintTests {
  /// Ids 0…94: printable ASCII; then a few merged tokens; then special tokens without bytes.
  static let merged = [#"{"name": ""#, #"", "arguments": "#, "get_weather", #""}}"#, "}}", "\n", "}\n", "Paris"]
  static let printable = (0x20...0x7E).map { [UInt8($0)] }
  static let tokenBytes: [[UInt8]?] = printable.map { Optional($0) } + merged.map { Optional(Array($0.utf8)) }
    + [nil, nil, nil, nil, nil]
  static let opener = printable.count + merged.count, closer = opener + 1, thinkStart = opener + 2, thinkEnd = opener + 3
  static let eos = opener + 4
  static let vocabulary = StructuredOutputVocabulary(kind: .byteLevel, tokenBytes: tokenBytes)

  static func tool(_ name: String, _ schema: String, strict: Bool = false) -> LocalToolDefinition {
    var tool = LocalToolDefinition(name: name, description: "", parameters: Data(schema.utf8))
    tool.strict = strict
    return tool
  }

  static let weather = tool("get_weather", #"{"type":"object","properties":{"city":{"type":"string","maxLength":20},"unit":{"enum":["c","f"]}},"required":["city","unit"],"additionalProperties":false}"#, strict: true)
  static let clock = tool("get_time", #"{"type":"object","properties":{"zone":{"type":"string","pattern":"^[A-Z]+$"}}}"#)

  static func tokenID(_ text: String) -> Int? {
    switch text {
    case ToolCallConstraint.opener: opener
    case ToolCallConstraint.closer: closer
    default: nil
    }
  }

  static func make(_ tools: [LocalToolDefinition] = [weather, clock], parser: String = "json", prompt: [Int] = [],
    control: EngineReasoningControl? = nil) -> ToolCallConstraintProcessor? {
    let decision = ToolCallConstraint.decide(parser: parser, tools: tools, vocabulary: vocabulary, tokenID: tokenID,
      endTokens: [eos], reasoning: (start: [thinkStart], ends: [[thinkEnd]]), promptTokens: prompt, control: control)
    if case .constrained(let processor) = decision { return processor }
    return nil
  }

  static func ids(_ text: String) -> [Int] { text.utf8.map { Int($0) - 0x20 } }

  @Test func envelopeAcceptsOnlyDeclaredNamesAndSchemas() throws {
    let processor = try #require(Self.make())
    let envelope = processor.envelope
    let good = "\n" + #"{"name": "get_weather", "arguments": {"city": "Paris", "unit": "c"}}"# + "\n"
    let state = try #require(envelope.advance(envelope.initial, bytes: Array(good.utf8)))
    #expect(envelope.isComplete(state))
    // An undeclared tool, a value outside the enum, a missing required key, and text after the call.
    #expect(envelope.advance(envelope.initial, bytes: Array(#"{"name": "rm_rf""#.utf8)) == nil)
    #expect(envelope.advance(envelope.initial, bytes: Array(#"{"name": "get_weather", "arguments": {"city": "x", "unit": "k"#.utf8)) == nil)
    #expect(envelope.advance(envelope.initial, bytes: Array(#"{"name": "get_weather", "arguments": {"city": "x"}"#.utf8)) == nil)
    #expect(envelope.advance(state, bytes: Array("ok".utf8)) == nil)
    // The non-strict tool's schema uses `pattern`, outside the subset: any JSON object.
    let other = try #require(envelope.advance(envelope.initial, bytes: Array(#"{"name": "get_time", "arguments": {"anything": [1, true]}}"#.utf8)))
    #expect(envelope.isComplete(other))
    // Not complete before the closing brace.
    let open = try #require(envelope.advance(envelope.initial, bytes: Array(#"{"name": "get_time", "arguments": {}"#.utf8)))
    #expect(!envelope.isComplete(open))
  }

  @Test func freeTextIsUnmaskedAndACallIsConstrainedUntilItsCloser() throws {
    let processor = try #require(Self.make())
    let size = Self.tokenBytes.count
    #expect(processor.allowedNext(vocabularySize: size) == nil)
    for id in Self.ids("Sure.") { processor.observe(id) }
    #expect(processor.allowedNext(vocabularySize: size) == nil)
    processor.observe(Self.opener)
    let first = try #require(processor.allowedNext(vocabularySize: size))
    // Whitespace, `{` and the merged head token; never end-of-sequence, the closer or another opener.
    #expect(first.contains(Self.ids("{")[0]) && first.contains(Self.printable.count) && first.contains(Self.printable.count + 5))
    #expect(!first.contains(Self.eos) && !first.contains(Self.closer) && !first.contains(Self.opener))
    #expect(!first.contains(Self.ids("x")[0]))
    processor.observe(Self.printable.count)  // {"name": "
    processor.observe(Self.printable.count + 2)  // get_weather
    processor.observe(Self.printable.count + 1)  // ", "arguments":
    for id in Self.ids(#"{"unit": "f", "city": "Paris"#) { processor.observe(id) }
    let inString = try #require(processor.allowedNext(vocabularySize: size))
    // `"}}` closes the string, the arguments and the envelope at once.
    #expect(inString.contains(Self.printable.count + 3))
    #expect(!inString.contains(Self.closer))
    processor.observe(Self.printable.count + 3)  // "}}
    let closed = try #require(processor.allowedNext(vocabularySize: size))
    #expect(closed.contains(Self.closer) && closed.contains(Self.printable.count + 5))
    #expect(!closed.contains(Self.eos) && !closed.contains(Self.ids("x")[0]))
    processor.observe(Self.closer)
    #expect(processor.completedCalls == 1)
    #expect(!processor.deadEnd)
    #expect(processor.allowedNext(vocabularySize: size) == nil)
  }

  @Test func theOpenerIsMaskedWhileReasoningIsOpen() throws {
    let processor = try #require(Self.make())
    let size = Self.tokenBytes.count
    processor.observe(Self.thinkStart)
    let masked = try #require(processor.allowedNext(vocabularySize: size))
    #expect(!masked.contains(Self.opener) && masked.contains(Self.ids("a")[0]))
    // Even if another component forced it, an opener inside reasoning starts no call.
    processor.observe(Self.opener)
    #expect(processor.phase == .free)
    processor.observe(Self.thinkEnd)
    #expect(processor.allowedNext(vocabularySize: size) == nil)
    processor.observe(Self.opener)
    #expect(processor.phase != .free)
  }

  @Test func aPromptThatLeavesTheModelInsideItsReasoningStartsGuarded() throws {
    let inside = try #require(Self.make(prompt: [1, 2, Self.thinkStart]))
    #expect(inside.insideReasoning)
    let closed = try #require(Self.make(prompt: [Self.thinkStart, 3, Self.thinkEnd]))
    #expect(!closed.insideReasoning)
  }

  @Test func theReasoningControlClosingTheReasoningKeepsTheOpenerMasked() throws {
    let control = EngineReasoningControl(completionID: "c1", partition: .default)
    control.begin(thinking: true, armed: true)
    let processor = try #require(Self.make(control: control))
    #expect(processor.allowedNext(vocabularySize: Self.tokenBytes.count) == nil)
    #expect(control.requestEnd() == .accepted)
    #expect(processor.allowedNext(vocabularySize: Self.tokenBytes.count)?.contains(Self.opener) == false)
    control.finishReasoning()
    #expect(processor.allowedNext(vocabularySize: Self.tokenBytes.count) == nil)
  }

  @Test func unsupportedFamiliesAndTokenizersFallBack() {
    func reason(_ decision: ToolCallConstraint.Decision) -> String? {
      if case .fallback(_, let message) = decision { return message }
      return nil
    }
    for parser in ["gemma4", "llama3", "mistral", "gpt_oss"] {
      #expect(Self.make(parser: parser) == nil, "\(parser)")
    }
    #expect(Self.make([]) == nil)
    let noVocabulary = ToolCallConstraint.decide(parser: "json", tools: [Self.weather], vocabulary: nil, tokenID: Self.tokenID,
      endTokens: [], reasoning: nil, promptTokens: [], control: nil)
    #expect(reason(noVocabulary) != nil)
    // `<tool_call>` written as ordinary text (several tokens) is not a dedicated opener.
    let textOpener = ToolCallConstraint.decide(parser: "json", tools: [Self.weather], vocabulary: Self.vocabulary,
      tokenID: { _ in nil }, endTokens: [], reasoning: nil, promptTokens: [], control: nil)
    #expect(reason(textOpener)?.contains("dedicated") == true)
    let byteOpener = ToolCallConstraint.decide(parser: "json", tools: [Self.weather], vocabulary: Self.vocabulary,
      tokenID: { $0 == ToolCallConstraint.opener ? 5 : Self.closer }, endTokens: [], reasoning: nil, promptTokens: [], control: nil)
    #expect(reason(byteOpener) != nil)
  }

  // MARK: qwen3_5 and xml_function (row 1471)

  static let card = tool("AnswerCard", #"{"type":"object","additionalProperties":false,"required":["card"],"properties":{"card":{"anyOf":[{"type":"object","additionalProperties":false,"required":["type","n"],"properties":{"type":{"const":"whatif"},"n":{"type":"integer","minimum":1,"maximum":9}}}]},"note":{"type":"string"}}}"#, strict: true)

  static func xml(_ text: String) -> [UInt8] { Array(text.utf8) }

  @Test func xmlEnvelopeConstrainsNamesParametersAndJSONValues() throws {
    for parser in ["qwen3_5", "xml_function"] {
      let processor = try #require(Self.make([Self.weather, Self.clock, Self.card], parser: parser), "\(parser)")
      let envelope = processor.envelope
      func walk(_ text: String) -> ToolCallGrammar.State? { envelope.advance(envelope.initial, bytes: Self.xml(text)) }
      // The template's own layout: a string value is free text; a JSON value follows its schema.
      let good = "\n<function=AnswerCard>\n<parameter=card>\n{\"type\": \"whatif\", \"n\": 3}\n</parameter>\n<parameter=note>\na < b, </param x\n</parameter>\n</function>\n"
      let state = try #require(walk(good))
      #expect(envelope.isComplete(state))
      // String parameters (string type, string enum) are free text up to </parameter>.
      let weather = try #require(walk("<function=get_weather><parameter=unit>c</parameter><parameter=city>Paris</parameter></function>"))
      #expect(envelope.isComplete(weather))
      // A string enum is written as one of its values (the parser trims one newline on each side).
      #expect(walk("<function=get_weather><parameter=unit>\nf\n</parameter>") != nil)
      #expect(walk("<function=get_weather><parameter=unit>k") == nil)
      #expect(walk("<function=get_weather><parameter=unit>cc") == nil)
      // An undeclared tool, an undeclared parameter, a parameter written twice, a JSON value off its
      // schema, a missing required parameter, and text after the function.
      #expect(walk("<function=rm_rf>") == nil)
      #expect(walk("<function=AnswerCard><parameter=cards>") == nil)
      #expect(walk("<function=AnswerCard><parameter=card>{\"type\": \"whatif\", \"n\": 3}</parameter><parameter=card>") == nil)
      #expect(walk("<function=AnswerCard><parameter=card>{\"type\": \"whatif\", \"n\": 12") == nil)
      #expect(walk("<function=AnswerCard><parameter=card>{\"type\": \"career\"") == nil)
      #expect(walk("<function=AnswerCard><parameter=note>x</parameter></f") == nil)
      #expect(walk("<function=get_weather><parameter=city>x</parameter></function>") == nil)
      #expect(envelope.advance(state, bytes: Self.xml("ok")) == nil)
      // Not complete before </function>; the JSON dialect is not generated under this family.
      #expect(!envelope.isComplete(try #require(walk("<function=AnswerCard><parameter=card>{\"type\": \"whatif\", \"n\": 3}</parameter>"))))
      #expect(walk(#"{"name": "AnswerCard""#) == nil)
      // A tool outside the subset (`pattern`) takes any parameter names with text values.
      let open = try #require(walk("<function=get_time><parameter=anything>[1, true]</parameter><parameter=zone>UTC</parameter></function>"))
      #expect(envelope.isComplete(open))
      #expect(walk("<function=get_time><parameter=a b>") == nil)
    }
  }

  @Test func xmlCallIsMaskedTokenByTokenUntilItsCloser() throws {
    let processor = try #require(Self.make([Self.card], parser: "qwen3_5"))
    let size = Self.tokenBytes.count
    processor.observe(Self.opener)
    let first = try #require(processor.allowedNext(vocabularySize: size))
    #expect(first.contains(Self.ids("<")[0]) && first.contains(Self.printable.count + 5))
    #expect(!first.contains(Self.ids("{")[0]) && !first.contains(Self.closer) && !first.contains(Self.eos))
    for id in Self.ids("<function=AnswerCard><parameter=card>{\"type\": \"whatif\", \"n\": ") { processor.observe(id) }
    let digit = try #require(processor.allowedNext(vocabularySize: size))
    #expect(digit.contains(Self.ids("3")[0]) && !digit.contains(Self.ids("0")[0]) && !digit.contains(Self.ids("x")[0]))
    for id in Self.ids("3}</parameter>") { processor.observe(id) }
    let between = try #require(processor.allowedNext(vocabularySize: size))
    #expect(between.contains(Self.ids("<")[0]) && !between.contains(Self.closer))
    for id in Self.ids("</function>") { processor.observe(id) }
    let closed = try #require(processor.allowedNext(vocabularySize: size))
    #expect(closed.contains(Self.closer) && !closed.contains(Self.ids("x")[0]))
    processor.observe(Self.closer)
    #expect(processor.completedCalls == 1 && !processor.deadEnd)
    #expect(processor.allowedNext(vocabularySize: size) == nil)
  }

  @Test func xmlToolsWithTooManyParametersFallBack() {
    let properties = (0..<65).map { "\"p\($0)\":{\"type\":\"integer\"}" }.joined(separator: ",")
    let wide = Self.tool("wide", "{\"type\":\"object\",\"additionalProperties\":false,\"properties\":{\(properties)}}", strict: true)
    #expect(Self.make([wide], parser: "qwen3_5") == nil)
    #expect(Self.make([wide], parser: "json") != nil)
  }

  @Test func theMaskCacheKeyFollowsTheToolsAndTheirSchemas() {
    let a = ToolCallConstraint.key(parser: "json", tools: [Self.weather, Self.clock])
    #expect(a == ToolCallConstraint.key(parser: "json", tools: [Self.weather, Self.clock]))
    #expect(a != ToolCallConstraint.key(parser: "json", tools: [Self.clock, Self.weather]))
    #expect(a != ToolCallConstraint.key(parser: "json", tools: [Self.weather, Self.tool("get_time", #"{"type":"object"}"#)]))
  }

  @Test func aCopyKeepsItsOwnState() throws {
    let processor = try #require(Self.make())
    processor.observe(Self.opener)
    let copy = processor.copy()
    processor.observe(Self.printable.count)
    #expect(copy.phase == .call(copy.envelope.initial))
    #expect(processor.phase != copy.phase)
  }
}
