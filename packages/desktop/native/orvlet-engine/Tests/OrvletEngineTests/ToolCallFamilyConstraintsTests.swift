// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import MLXLMCommon
import Testing
@testable import OrvletEngine

/// Constrained tool calls for Llama 3, Mistral V11/V13, Gemma, and Gemma 4 families,
/// verifying both token-by-token masking and round-trip compatibility with MLXLMCommon parsers.
@Suite struct ToolCallFamilyConstraintsTests {
  let printable = (0x20...0x7E).map { [UInt8($0)] }

  static func tool(_ name: String, _ schema: String, strict: Bool = true) -> LocalToolDefinition {
    var tool = LocalToolDefinition(name: name, description: "", parameters: Data(schema.utf8))
    tool.strict = strict
    return tool
  }

  let weather = Self.tool(
    "get_weather",
    #"{"type":"object","properties":{"city":{"type":"string","maxLength":24},"unit":{"enum":["c","f"]},"days":{"type":"integer","minimum":1,"maximum":7}},"required":["city","unit"],"additionalProperties":false}"#
  )
  let ping = Self.tool(
    "ping",
    #"{"type":"object","properties":{},"additionalProperties":false}"#
  )
  let openTool = Self.tool(
    "search",
    #"{"type":"object","properties":{"q":{"type":"string","pattern":"^[a-z]+$"}}}"#,
    strict: false
  )

  func ids(_ text: String) -> [Int] { text.utf8.map { Int($0) - 0x20 } }

  // MARK: - Llama 3

  @Test func llama3ConstrainsParametersAndArgumentsKeysAndClosesOnEomOrEos() throws {
    let opener = printable.count
    let eom = opener + 1
    let eos = opener + 2
    let tokenBytes: [[UInt8]?] = printable.map { Optional($0) } + [nil, nil, nil]
    let vocab = StructuredOutputVocabulary(kind: .byteLevel, tokenBytes: tokenBytes)
    let decision = ToolCallConstraint.decide(
      parser: ToolCallFormat.llama3.rawValue,
      tools: [weather, ping],
      vocabulary: vocab,
      tokenID: { text in
        switch text {
        case ToolCallConstraint.llama3Opener: opener
        case ToolCallConstraint.llama3Closer: eom
        default: nil
        }
      },
      endTokens: [eos],
      reasoning: nil,
      promptTokens: [],
      control: nil
    )
    guard case .constrained(let processor) = decision else {
      Issue.record("Expected llama3 tool-call constraint to arm")
      return
    }
    let size = tokenBytes.count
    processor.observe(opener)
    let callText = #"{"name": "get_weather", "parameters": {"city": "Tokyo", "unit": "c", "days": 3}}"#
    for id in ids(callText) {
      let allowed = try #require(processor.allowedNext(vocabularySize: size))
      #expect(allowed.contains(id))
      processor.observe(id)
    }
    let after = try #require(processor.allowedNext(vocabularySize: size))
    #expect(after.contains(eom) && after.contains(eos))
    processor.observe(eom)
    #expect(processor.completedCalls == 1 && !processor.deadEnd)
    #expect(processor.allowedNext(vocabularySize: size) == nil)

    // Verify exact parser round-trip.
    let parsed = ToolCallFormat.llama3.createParser().parse(content: "<|python_tag|>" + callText, tools: nil)
    #expect(parsed?.function.name == "get_weather")
    #expect(parsed?.function.arguments["city"] == .string("Tokyo"))
    #expect(parsed?.function.arguments["unit"] == .string("c"))
    #expect(parsed?.function.arguments["days"] == .int(3))

    // Also accepts `"arguments"` key and rejects undeclared tools.
    let env = processor.envelope
    #expect(env.advance(env.initial, bytes: Array(#"{"name": "ping", "arguments": {}}"#.utf8)).map(env.isComplete) == true)
    #expect(env.advance(env.initial, bytes: Array(#"{"name": "rm_rf""#.utf8)) == nil)
  }

  // MARK: - Mistral V11/V13

  @Test func mistralConstrainsArgsMarkerAndSupportsChainedToolCalls() throws {
    let opener = printable.count
    let argsMarker = opener + 1
    let eos = opener + 2
    let tokenBytes: [[UInt8]?] = printable.map { Optional($0) } + [nil, [StructuredOutputVocabulary.mistralArgsMarkerByte], nil]
    let vocab = StructuredOutputVocabulary(kind: .byteLevel, tokenBytes: tokenBytes, mistralArgsMarker: true)
    let decision = ToolCallConstraint.decide(
      parser: ToolCallFormat.mistral.rawValue,
      tools: [weather, ping],
      vocabulary: vocab,
      tokenID: { $0 == ToolCallConstraint.mistralOpener ? opener : nil },
      endTokens: [eos],
      reasoning: nil,
      promptTokens: [],
      control: nil
    )
    guard case .constrained(let processor) = decision else {
      Issue.record("Expected mistral tool-call constraint to arm")
      return
    }
    let size = tokenBytes.count
    processor.observe(opener)
    for id in ids("get_weather") {
      let allowed = try #require(processor.allowedNext(vocabularySize: size))
      #expect(allowed.contains(id))
      processor.observe(id)
    }
    let beforeArgs = try #require(processor.allowedNext(vocabularySize: size))
    #expect(beforeArgs.contains(argsMarker))
    #expect(!beforeArgs.contains(eos))
    processor.observe(argsMarker)

    let firstArgs = #"{"city": "Paris", "unit": "f"}"#
    for id in ids(firstArgs) {
      let allowed = try #require(processor.allowedNext(vocabularySize: size))
      #expect(allowed.contains(id))
      processor.observe(id)
    }
    let afterFirst = try #require(processor.allowedNext(vocabularySize: size))
    // Can close with EOS or immediately chain a second call with `[TOOL_CALLS]`.
    #expect(afterFirst.contains(eos) && afterFirst.contains(opener))
    processor.observe(opener)
    #expect(processor.completedCalls == 1 && !processor.deadEnd)
    #expect(processor.allowedNext(vocabularySize: size) != nil)

    // Chain second call: `ping[ARGS]{}` then EOS.
    for id in ids("ping") { processor.observe(id) }
    processor.observe(argsMarker)
    for id in ids("{}") { processor.observe(id) }
    processor.observe(eos)
    #expect(processor.completedCalls == 2 && !processor.deadEnd)
    #expect(processor.allowedNext(vocabularySize: size) == nil)

    // Verify exact parser round-trip.
    let parsed = ToolCallFormat.mistral.createParser().parse(
      content: "[TOOL_CALLS]get_weather[ARGS]" + firstArgs,
      tools: nil
    )
    #expect(parsed?.function.name == "get_weather")
    #expect(parsed?.function.arguments["city"] == .string("Paris"))
    #expect(parsed?.function.arguments["unit"] == .string("f"))
  }

  // MARK: - Gemma 4 & Gemma

  @Test func gemma4ConstrainsEscapedStringsEnumsAndTypedNumbers() throws {
    let opener = printable.count
    let closer = opener + 1
    let quote = opener + 2
    let eos = opener + 3
    let tokenBytes: [[UInt8]?] = printable.map { Optional($0) } + [nil, nil, [StructuredOutputVocabulary.gemma4QuoteMarkerByte], nil]
    let vocab = StructuredOutputVocabulary(kind: .sentencePiece, tokenBytes: tokenBytes, gemma4QuoteMarker: true)
    let decision = ToolCallConstraint.decide(
      parser: ToolCallFormat.gemma4.rawValue,
      tools: [weather, ping, openTool],
      vocabulary: vocab,
      tokenID: { text in
        switch text {
        case ToolCallConstraint.gemma4Opener: opener
        case ToolCallConstraint.gemma4Closer: closer
        default: nil
        }
      },
      endTokens: [eos],
      reasoning: nil,
      promptTokens: [],
      control: nil
    )
    guard case .constrained(let processor) = decision else {
      Issue.record("Expected gemma4 tool-call constraint to arm")
      return
    }
    let size = tokenBytes.count
    processor.observe(opener)

    // Feed: call:get_weather{city:<|"|>Montreal<|"|>,unit:<|"|>c<|"|>,days:5}
    let seq: [Int] = ids("call:get_weather{city:") + [quote] + ids("Montreal") + [quote]
      + ids(",unit:") + [quote] + ids("c") + [quote]
      + ids(",days:5}")
    for id in seq {
      let allowed = try #require(processor.allowedNext(vocabularySize: size))
      #expect(allowed.contains(id))
      processor.observe(id)
    }
    let closed = try #require(processor.allowedNext(vocabularySize: size))
    #expect(closed.contains(closer) && !closed.contains(eos))
    processor.observe(closer)
    #expect(processor.completedCalls == 1 && !processor.deadEnd)

    // Verify invalid enum, missing required param, duplicate param, and out-of-range int are rejected.
    let env = processor.envelope
    let q = StructuredOutputVocabulary.gemma4QuoteMarkerByte
    func walk(_ parts: [Any]) -> ToolCallGrammar.State? {
      var bytes: [UInt8] = []
      for p in parts {
        if let s = p as? String { bytes.append(contentsOf: s.utf8) }
        else if let b = p as? UInt8 { bytes.append(b) }
      }
      return env.advance(env.initial, bytes: bytes)
    }
    #expect(walk(["call:get_weather{city:", q, "NYC", q, "}"]) == nil) // missing required `unit`
    #expect(walk(["call:get_weather{unit:", q, "k"]) == nil) // invalid enum value `k`
    #expect(walk(["call:get_weather{city:", q, "NYC", q, ",city:"]) == nil) // duplicate key
    #expect(walk(["call:get_weather{city:", q, "NYC", q, ",unit:", q, "c", q, ",days:9"]) == nil) // exceeds maximum 7
    #expect(walk(["call:ping{}"]).map { env.isComplete($0) } == true)
    #expect(walk(["call:search{q:", q, "hello", q, "}"]).map { env.isComplete($0) } == true)

    // Verify exact Gemma 4 parser round-trip.
    let wire = "<|tool_call>call:get_weather{city:<|\"|>Montreal<|\"|>,unit:<|\"|>c<|\"|>,days:5}<tool_call|>"
    let parsed = ToolCallFormat.gemma4.createParser().parse(content: wire, tools: nil)
    #expect(parsed?.function.name == "get_weather")
    #expect(parsed?.function.arguments["city"] == .string("Montreal"))
    #expect(parsed?.function.arguments["unit"] == .string("c"))
    #expect(parsed?.function.arguments["days"] == .int(5) || parsed?.function.arguments["days"] == .string("5"))

    // Verify Bool mask application keeps logits valid on MLX.
    let logits = MLXArray.zeros([1, size], dtype: .float32)
    processor.observe(opener)
    let masked = processor.process(logits: logits)
    let vals = masked.reshaped(-1).asArray(Float.self)
    #expect(vals[ids("c")[0]] == 0)
    #expect(vals[ids("x")[0]] == -.infinity)
  }

  @Test func gemmaLegacyConstrainsEscapeMarkerAndRoundTrips() throws {
    let opener = printable.count
    let closer = opener + 1
    let escape = opener + 2
    let eos = opener + 3
    let tokenBytes: [[UInt8]?] = printable.map { Optional($0) } + [nil, nil, [StructuredOutputVocabulary.gemmaEscapeMarkerByte], nil]
    let vocab = StructuredOutputVocabulary(kind: .sentencePiece, tokenBytes: tokenBytes, gemmaEscapeMarker: true)
    let decision = ToolCallConstraint.decide(
      parser: ToolCallFormat.gemma.rawValue,
      tools: [weather],
      vocabulary: vocab,
      tokenID: { text in
        switch text {
        case ToolCallConstraint.gemmaOpener: opener
        case ToolCallConstraint.gemmaCloser: closer
        default: nil
        }
      },
      endTokens: [eos],
      reasoning: nil,
      promptTokens: [],
      control: nil
    )
    guard case .constrained(let processor) = decision else {
      Issue.record("Expected gemma tool-call constraint to arm")
      return
    }
    let size = tokenBytes.count
    processor.observe(opener)
    let seq: [Int] = ids("call:get_weather{city:") + [escape] + ids("London") + [escape]
      + ids(",unit:") + [escape] + ids("c") + [escape] + ids("}")
    for id in seq {
      let allowed = try #require(processor.allowedNext(vocabularySize: size))
      #expect(allowed.contains(id))
      processor.observe(id)
    }
    processor.observe(closer)
    #expect(processor.completedCalls == 1 && !processor.deadEnd)

    let wire = "<start_function_call>call:get_weather{city:<escape>London<escape>,unit:<escape>c<escape>}<end_function_call>"
    let parsed = ToolCallFormat.gemma.createParser().parse(content: wire, tools: nil)
    #expect(parsed?.function.name == "get_weather")
    #expect(parsed?.function.arguments["city"] == .string("London"))
    #expect(parsed?.function.arguments["unit"] == .string("c"))
  }

  @Test func kimiK2ConstrainsIndexAndJSONAndRoundTrips() throws {
    let opener = printable.count
    let closer = opener + 1
    let argsMarker = opener + 2
    let eos = opener + 3
    let tokenBytes: [[UInt8]?] = printable.map { Optional($0) } + [nil, nil, [StructuredOutputVocabulary.kimiK2ArgsMarkerByte], nil]
    let vocab = StructuredOutputVocabulary(kind: .byteLevel, tokenBytes: tokenBytes, kimiK2ArgsMarker: true)
    let decision = ToolCallConstraint.decide(
      parser: ToolCallFormat.kimiK2.rawValue,
      tools: [weather],
      vocabulary: vocab,
      tokenID: { text in
        switch text {
        case ToolCallConstraint.kimiK2Opener: opener
        case ToolCallConstraint.kimiK2Closer: closer
        default: nil
        }
      },
      endTokens: [eos],
      reasoning: nil,
      promptTokens: [],
      control: nil
    )
    guard case .constrained(let processor) = decision else {
      Issue.record("Expected kimi_k2 tool-call constraint to arm")
      return
    }
    let size = tokenBytes.count
    processor.observe(opener)
    let seq: [Int] = ids("functions.get_weather:0") + [argsMarker] + ids(#"{"city":"Tokyo","unit":"c"}"#)
    for id in seq {
      let allowed = try #require(processor.allowedNext(vocabularySize: size))
      #expect(allowed.contains(id))
      processor.observe(id)
    }
    let allowedAtEnd = try #require(processor.allowedNext(vocabularySize: size))
    #expect(allowedAtEnd.contains(closer))
    processor.observe(closer)
    #expect(processor.completedCalls == 1 && !processor.deadEnd)

    let wire = #"<|tool_call_begin|>functions.get_weather:0<|tool_call_argument_begin|>{"city":"Tokyo","unit":"c"}<|tool_call_end|>"#
    let parsed = ToolCallFormat.kimiK2.createParser().parse(content: wire, tools: nil)
    #expect(parsed?.function.name == "get_weather")
    #expect(parsed?.function.arguments["city"] == .string("Tokyo"))
    #expect(parsed?.function.arguments["unit"] == .string("c"))
  }

  @Test func minimaxM2ConstrainsInvokeAndParametersAndRoundTrips() throws {
    let opener = printable.count
    let closer = opener + 1
    let eos = opener + 2
    let tokenBytes: [[UInt8]?] = printable.map { Optional($0) } + [nil, nil, nil]
    let vocab = StructuredOutputVocabulary(kind: .byteLevel, tokenBytes: tokenBytes)
    let decision = ToolCallConstraint.decide(
      parser: ToolCallFormat.minimaxM2.rawValue,
      tools: [weather],
      vocabulary: vocab,
      tokenID: { text in
        switch text {
        case ToolCallConstraint.minimaxM2Opener: opener
        case ToolCallConstraint.minimaxM2Closer: closer
        default: nil
        }
      },
      endTokens: [eos],
      reasoning: nil,
      promptTokens: [],
      control: nil
    )
    guard case .constrained(let processor) = decision else {
      Issue.record("Expected minimax_m2 tool-call constraint to arm")
      return
    }
    let size = tokenBytes.count
    processor.observe(opener)
    let body = "<invoke name=\"get_weather\"><parameter name=\"city\">Paris</parameter><parameter name=\"unit\">c</parameter></invoke>"
    for id in ids(body) {
      let allowed = try #require(processor.allowedNext(vocabularySize: size))
      #expect(allowed.contains(id))
      processor.observe(id)
    }
    let allowedAtEnd = try #require(processor.allowedNext(vocabularySize: size))
    #expect(allowedAtEnd.contains(closer))
    processor.observe(closer)
    #expect(processor.completedCalls == 1 && !processor.deadEnd)

    let wire = "<minimax:tool_call>" + body + "</minimax:tool_call>"
    let parsed = ToolCallFormat.minimaxM2.createParser().parse(content: wire, tools: nil)
    #expect(parsed?.function.name == "get_weather")
    #expect(parsed?.function.arguments["city"] == .string("Paris"))
    #expect(parsed?.function.arguments["unit"] == .string("c"))
  }
}
