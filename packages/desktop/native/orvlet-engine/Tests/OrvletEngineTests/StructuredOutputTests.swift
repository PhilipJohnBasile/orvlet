// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import Testing
@testable import OrvletEngine

/// The schema compiler, the byte matcher, the vocabulary trie and the log-probability arithmetic
/// (specs/orvlet-engine-structured-output.md). No model and no Metal.
@Suite struct StructuredOutputTests {
  static func schema(_ json: String) throws -> StructuredSchema { try StructuredSchema(json: Data(json.utf8)) }

  static func accepts(_ schema: StructuredSchema, _ text: String) -> Bool {
    let matcher = StructuredOutputMatcher(schema: schema)
    guard let state = matcher.advance(matcher.initial, bytes: Array(text.utf8)) else { return false }
    return matcher.canEnd(state)
  }

  static func refusal(_ json: String) -> String? {
    do { _ = try schema(json); return nil } catch { return String(describing: error) }
  }

  static let person = """
    {"type":"object","properties":{"name":{"type":"string","minLength":1,"maxLength":12},
    "age":{"type":"integer","minimum":0,"maximum":150},"tags":{"type":"array","items":{"enum":["a","b","c/d"]},"maxItems":3},
    "role":{"anyOf":[{"type":"null"},{"$ref":"#/$defs/role"}]},"score":{"type":"number"},"ok":{"type":"boolean"}},
    "required":["name","age"],"additionalProperties":false,"$defs":{"role":{"type":"string","enum":["admin","user"]}}}
    """

  // MARK: Compiler

  @Test func compilesTheSupportedSubset() throws {
    let compiled = try Self.schema(Self.person)
    #expect(compiled.validate(text: #"{"name":"Ann","age":30}"#))
    #expect(compiled.validate(text: #"{"name":"Ann","age":30,"tags":["a","c/d"],"role":"admin","score":1.5e2,"ok":true}"#))
    #expect(!compiled.validate(text: #"{"name":"Ann"}"#))
    #expect(!compiled.validate(text: #"{"name":"","age":3}"#))
    #expect(!compiled.validate(text: #"{"name":"Ann","age":151}"#))
    #expect(!compiled.validate(text: #"{"name":"Ann","age":1.5}"#))
    #expect(!compiled.validate(text: #"{"name":"Ann","age":1,"extra":1}"#))
    #expect(!compiled.validate(text: #"{"name":"Ann","age":1,"role":"root"}"#))
    #expect(!compiled.validate(text: #"{"name":"Ann","age":1,"tags":["a","a","a","a"]}"#))
  }

  @Test func refusesUnsupportedKeywordsWithTheirLocation() {
    for (schema, keyword) in [
      (#"{"type":"string","pattern":"^a"}"#, "pattern"),
      (#"{"oneOf":[{"type":"string"},{"type":"null"}]}"#, "oneOf"),
      (#"{"type":"string","format":"date-time"}"#, "format"),
      (#"{"type":"number","minimum":0}"#, "integer only"),
      (#"{"allOf":[{"type":"string"},{"maxLength":3}]}"#, "exactly one"),
      (#"{"type":"object","properties":{"a":{"type":"string","nullable":true}}}"#, "nullable"),
      (#"{"type":"object","required":["a"]}"#, "not declared"),
      (#"{"$ref":"https://example.com/schema.json"}"#, "local"),
      (#"{"type":"array","items":[{"type":"string"}]}"#, "Tuple"),
      (#"{"type":"array","uniqueItems":true}"#, "uniqueItems"),
      (#"{"type":"integer","minimum":5,"maximum":1}"#, "admit no value"),
      (#"{"type":"string","enum":[1,2]}"#, "no value its type allows"),
      (#"false"#, "accepts nothing"),
    ] {
      let message = Self.refusal(schema)
      #expect(message?.contains(keyword) == true, "\(schema) → \(message ?? "accepted")")
    }
    #expect(Self.refusal(#"{"type":"object","properties":{"a":{"type":"string","pattern":"x"}}}"#)?.contains("#/properties/a") == true)
  }

  @Test func acceptsAnnotationsAndRecursiveReferences() throws {
    let tree = try Self.schema("""
      {"title":"Tree","description":"d","$schema":"https://json-schema.org/draft/2020-12/schema","$ref":"#/$defs/node",
       "$defs":{"node":{"type":"object","properties":{"value":{"type":"integer"},"children":{"type":"array","items":{"$ref":"#/$defs/node"}}},
       "required":["value"]}}}
      """)
    #expect(Self.accepts(tree, #"{"value":1,"children":[{"value":2},{"value":3,"children":[]}]}"#))
    #expect(!Self.accepts(tree, #"{"value":1,"children":[{"children":[]}]}"#))
  }

  /// A diamond of `anyOf` references: every node of a level lists every node of the next level, so
  /// the number of distinct paths grows as width^levels while the schema stays small.
  static func unionDiamond(width: Int, levels: Int) -> String {
    var definitions: [String] = []
    for level in 0..<levels {
      let references = (0..<width).map { ##"{"$ref":"#/$defs/n\##(level + 1)_\##($0)"}"## }.joined(separator: ",")
      for index in 0..<width { definitions.append(##""n\##(level)_\##(index)":{"anyOf":[\##(references)]}"##) }
    }
    for index in 0..<width { definitions.append(##""n\##(levels)_\##(index)":{"type":"string","maxLength":8}"##) }
    return ##"{"$ref":"#/$defs/n0_0","$defs":{\##(definitions.joined(separator: ","))}}"##
  }

  @Test(.timeLimit(.minutes(1))) func pathologicalUnionsCostLinearTime() throws {
    let text = Self.unionDiamond(width: 14, levels: 7)
    #expect(text.utf8.count < StructuredSchema.maximumSchemaBytes)
    let compiled = try Self.schema(text)
    let started = ContinuousClock.now
    #expect(Self.accepts(compiled, #""ok""#))
    #expect(!Self.accepts(compiled, "1"))
    #expect(!Self.accepts(compiled, #""far too long""#))
    #expect(compiled.validate(text: #""ok""#))
    #expect(!compiled.validate(text: "1"))
    #expect(started.duration(to: .now) < .seconds(5))
  }

  // MARK: Matcher

  @Test func matcherAcceptsExactlyTheSchemaDocuments() throws {
    let compiled = try Self.schema(Self.person)
    for valid in [
      #"{"name":"Ann","age":30}"#,
      #"{"age":0,"name":"Zoë"}"#,
      "{\n  \"name\": \"A\",\n  \"age\": 7,\n  \"ok\": false\n}",
      #"{"name":"é\n\"q\"","age":150,"role":null,"tags":[]}"#,
      #"{"name":"x","age":12,"score":-0.5E+3,"tags":["c/d"]}"#,
    ] {
      #expect(Self.accepts(compiled, valid), "\(valid)")
      #expect(compiled.validate(text: valid), "validator: \(valid)")
    }
    for invalid in [
      #"{"name":"Ann"}"#,  // missing required
      #"{"name":"Ann","age":30,"name":"B"}"#,  // duplicate key
      #"{"name":"Ann","age":151}"#,  // integer bound
      #"{"name":"Ann","age":-1}"#,
      #"{"name":"Ann","age":01}"#,  // leading zero
      #"{"name":"Ann","age":3.0}"#,  // not an integer
      #"{"name":"","age":3}"#,  // minLength
      #"{"name":"abcdefghijklm","age":3}"#,  // maxLength 12
      #"{"name":"Ann","age":3,"extra":1}"#,
      #"{"name":"Ann","age":3} "#,  // nothing after the root
      #"{"name":"a\ud800","age":3}"#,  // escaped surrogate
      #"{"name":"Ann","age":3,"tags":["a","b","c/d","a"]}"#,
      #"{"name":"Ann","age":3,}"#,
    ] {
      #expect(!Self.accepts(compiled, invalid), "\(invalid)")
    }
    // Invalid UTF-8 is refused byte by byte.
    let matcher = StructuredOutputMatcher(schema: compiled)
    let prefix = matcher.advance(matcher.initial, bytes: Array(#"{"name":""#.utf8))!
    #expect(matcher.advance(prefix, bytes: [0xC0, 0x80]) == nil)
    #expect(matcher.advance(prefix, bytes: [0xED, 0xA0, 0x80]) == nil)
    #expect(matcher.advance(prefix, bytes: [0xF0, 0x9F, 0x98, 0x80]) != nil)
    #expect(matcher.advance(prefix, byte: 0x0A) == nil)
  }

  @Test func whitespaceIsBoundedAndCountsOfFreeStringsDoNotGrowTheState() throws {
    let matcher = StructuredOutputMatcher(schema: .anyObject)
    #expect(matcher.advance(matcher.initial, bytes: Array(repeating: 0x20, count: 32)) != nil)
    #expect(matcher.advance(matcher.initial, bytes: Array(repeating: 0x20, count: 33)) == nil)
    let a = matcher.advance(matcher.initial, bytes: Array(#"{"k":"abc"#.utf8))!
    let b = matcher.advance(a, bytes: Array("defghij".utf8))!
    #expect(a == b)
  }

  @Test func integerBoundsAreEnforcedDigitByDigit() throws {
    let compiled = try Self.schema(#"{"type":"integer","minimum":-20,"exclusiveMaximum":300}"#)
    for value in [-20, -9, 0, 7, 99, 299] { #expect(Self.accepts(compiled, String(value)), "\(value)") }
    for value in ["-21", "300", "3000", "-0.5", "1e2", "-"] { #expect(!Self.accepts(compiled, value), "\(value)") }
    let matcher = StructuredOutputMatcher(schema: compiled)
    // "30" can still become 30 or 300…; "40" could only grow out of range but is itself valid.
    #expect(matcher.advance(matcher.initial, bytes: Array("400".utf8)) == nil)
    #expect(matcher.advance(matcher.initial, bytes: Array("-3".utf8)) != nil)
    #expect(matcher.advance(matcher.initial, bytes: Array("-30".utf8)) == nil)
  }

  /// Soundness: random walks through the matcher only ever produce documents the independent
  /// validator accepts, and JSONSerialization parses.
  @Test(arguments: [StructuredOutputTests.person, #"{"type":"object"}"#,
    #"{"type":"array","items":{"type":["integer","string","null"],"maxLength":3,"minimum":1,"maximum":40},"minItems":1,"maxItems":4}"#,
    #"{"anyOf":[{"type":"object","properties":{"k":{"const":{"x":[1,"y"]}}},"required":["k"]},{"enum":[1,12,true,"s"]}]}"#])
  func randomWalksProduceValidDocuments(schemaText: String) throws {
    let schema = try Self.schema(schemaText)
    let matcher = StructuredOutputMatcher(schema: schema)
    var random = SplitMix(seed: 42)
    let alphabet = Array(#"{}[]:," 0123456789-.eE+abcdefghijklmnopqrstuvwxyzAZé\/"#.utf8) + [0xC3, 0xA9, 0x0A]
    var completed = 0
    for _ in 0..<400 {
      var state = matcher.initial, bytes: [UInt8] = []
      while bytes.count < 400 {
        if matcher.canEnd(state), random.next() % 4 == 0 { break }
        let options = alphabet.compactMap { byte in matcher.advance(state, byte: byte).map { (byte, $0) } }
        guard !options.isEmpty else { break }
        // Prefer structural bytes so walks finish.
        let structural = options.filter { "}]\",:".utf8.contains($0.0) }
        let pool = !structural.isEmpty && random.next() % 3 == 0 ? structural : options
        let choice = pool[Int(random.next() % UInt64(pool.count))]
        bytes.append(choice.0); state = choice.1
      }
      guard matcher.canEnd(state) else { continue }
      completed += 1
      let text = String(decoding: bytes, as: UTF8.self)
      #expect(schema.validate(text: text), "\(text)")
    }
    #expect(completed > 50)
  }

  // MARK: Vocabulary

  @Test func readsByteLevelAndSentencePieceTokenBytes() throws {
    let byteLevel = try StructuredOutputVocabulary(tokenizerJSON: Data("""
      {"model":{"type":"BPE","vocab":{"{":0,"Ġ\\"":1,"Ċ":2,"Ã©":3,"<|end|>":4}},"added_tokens":[{"id":4,"content":"<|end|>","special":true}],
       "decoder":{"type":"ByteLevel"}}
      """.utf8))
    #expect(byteLevel.kind == .byteLevel)
    #expect(byteLevel.tokenBytes[0] == [0x7B])
    #expect(byteLevel.tokenBytes[1] == [0x20, 0x22])
    #expect(byteLevel.tokenBytes[2] == [0x0A])
    #expect(byteLevel.tokenBytes[3] == [0xC3, 0xA9])
    #expect(byteLevel.tokenBytes[4] == nil)
    let piece = try StructuredOutputVocabulary(tokenizerJSON: Data("""
      {"model":{"type":"BPE","vocab":{"<unk>":0,"▁{":1,"<0x0A>":2,"\\"":3}},"added_tokens":[{"id":0,"content":"<unk>","special":true}],
       "decoder":{"type":"Sequence","decoders":[{"type":"Replace","pattern":{"String":"▁"},"content":" "},{"type":"ByteFallback"}]}}
      """.utf8))
    #expect(piece.kind == .sentencePiece)
    #expect(piece.tokenBytes[1] == [0x20, 0x7B])
    #expect(piece.tokenBytes[2] == [0x0A])
    #expect(piece.tokenBytes[0] == nil)
    #expect(throws: LocalAPIInputError.self) {
      _ = try StructuredOutputVocabulary(tokenizerJSON: Data(#"{"model":{"type":"WordPiece","vocab":{"a":0}},"decoder":{"type":"WordPiece"}}"#.utf8))
    }
  }

  @Test func trieWalkMatchesBruteForce() throws {
    var random = SplitMix(seed: 7)
    let pieces = ["{", "}", "\"", "\":", "\",\"", "name", " ", "  ", "\n", "12", "3", "-", ".", "e", "true", "null", "[", "]", ",",
      "\"a", "b\"", "é", "\u{1F600}", "\\n", "\\u00", "e9", ":", "age", "\":\"", "0", "00", "\"}"]
    var tokens: [[UInt8]?] = pieces.map { Array($0.utf8) }
    for _ in 0..<300 {  // random concatenations
      let count = 1 + Int(random.next() % 3)
      tokens.append((0..<count).flatMap { _ in Array(pieces[Int(random.next() % UInt64(pieces.count))].utf8) })
    }
    tokens.append([0xC3])  // a partial character
    let vocabulary = StructuredOutputVocabulary(kind: .byteLevel, tokenBytes: tokens)
    let schema = try Self.schema(Self.person)
    let matcher = StructuredOutputMatcher(schema: schema)
    for prefix in ["", "{", #"{"name":"#, #"{"name":"A"#, #"{"name":"Ann","age":1"#, #"{"name":"Ann","age":12,"tags":["#] {
      let state = matcher.advance(matcher.initial, bytes: Array(prefix.utf8))!
      let walked = Set(vocabulary.allowedTokens(matcher, state))
      let brute = Set(tokens.indices.filter { tokens[$0].map { !$0.isEmpty && matcher.advance(state, bytes: $0) != nil } ?? false }.map { Int32($0) })
      #expect(walked == brute, "prefix \(prefix)")
      #expect(!walked.isEmpty)
    }
  }

  // MARK: Log-probabilities

  @Test func logprobMath() {
    let logits: [Float] = [1, 2, 3, 3, -.infinity]
    let result = TokenLogprobMath.evaluate(logits, chosen: 1, top: 3)
    let normalizer = log(exp(1.0) + exp(2.0) + 2 * exp(3.0))
    #expect(abs(result.logprob - (2 - normalizer)) < 1e-9)
    #expect(result.top.map(\.id) == [2, 3, 1])  // ties by the lower id
    #expect(abs(result.top[0].logprob - (3 - normalizer)) < 1e-9)
    let probabilities = [0, 1, 2, 3].map { TokenLogprobMath.evaluate(logits, chosen: $0, top: 0).logprob }.map(exp)
    #expect(abs(probabilities.reduce(0, +) - 1) < 1e-9)
    #expect(TokenLogprobMath.evaluate(logits, chosen: 4, top: 0).logprob == -.infinity)
    #expect(LocalTokenLogprob.finite(-.infinity) == -9999)
    // Large logits stay stable.
    let large = TokenLogprobMath.evaluate([1000, 1000], chosen: 0, top: 2)
    #expect(abs(large.logprob - log(0.5)) < 1e-9)
    #expect(TokenLogprobMath.evaluate([0.5, 0.1], chosen: 0, top: 20).top.count == 2)
  }

  @Test func logprobWireShape() throws {
    let entry = LocalTokenLogprob(bytes: [0xC3], logprob: -0.25, top: [.init(bytes: Array("a".utf8), logprob: -1)])
    let wire = LocalTokenLogprob.wire([entry])
    let data = try JSONSerialization.data(withJSONObject: wire, options: [.sortedKeys])
    let text = String(decoding: data, as: UTF8.self)
    #expect(text.contains(#""bytes":[195]"#))
    #expect(text.contains(#""refusal":null"#))
    #expect(text.contains(#""top_logprobs":[{"bytes":[97],"logprob":-1,"token":"a"}]"#))
  }

  // MARK: Requests

  static func parse(_ json: String, anthropic: Bool = false) throws -> LocalAPIRequest {
    try LocalAPIRequest(body: Data(json.utf8), anthropic: anthropic)
  }

  @Test func parsesResponseFormatsAndLogprobs() throws {
    let base = #""model":"m","messages":[{"role":"user","content":"hi"}]"#
    #expect(try Self.parse("{\(base),\"response_format\":{\"type\":\"text\"}}").inference.responseFormat == nil)
    #expect(try Self.parse("{\(base),\"response_format\":{\"type\":\"json_object\"}}").inference.responseFormat == .jsonObject)
    let schema = try Self.parse("{\(base),\"response_format\":{\"type\":\"json_schema\",\"json_schema\":{\"name\":\"p\",\"strict\":true,\"schema\":{\"type\":\"object\",\"properties\":{\"a\":{\"type\":\"string\"}}}}}}")
    #expect(schema.inference.responseFormat == .jsonSchema(schema: #"{"properties":{"a":{"type":"string"}},"type":"object"}"#))
    #expect(schema.inference.policyInstruction?.contains("JSON Schema") == true)
    let anthropic = try Self.parse(#"{"model":"m","max_tokens":10,"messages":[{"role":"user","content":"hi"}],"output_config":{"format":{"type":"json_schema","schema":{"type":"array"}}}}"#, anthropic: true)
    #expect(anthropic.inference.responseFormat == .jsonSchema(schema: #"{"type":"array"}"#))
    let deprecated = try Self.parse(#"{"model":"m","max_tokens":10,"messages":[{"role":"user","content":"hi"}],"output_format":{"type":"json_schema","schema":{"type":"string"}}}"#, anthropic: true)
    #expect(deprecated.inference.responseFormat == .jsonSchema(schema: #"{"type":"string"}"#))
    #expect(try Self.parse("{\(base),\"logprobs\":true}").inference.logprobs == 0)
    #expect(try Self.parse("{\(base),\"logprobs\":true,\"top_logprobs\":20}").inference.logprobs == 20)
    #expect(try Self.parse("{\(base),\"logprobs\":false}").inference.logprobs == nil)
  }

  @Test func refusesWhatCannotBeHonored() {
    let base = #""model":"m","messages":[{"role":"user","content":"hi"}]"#
    let tool = #""tools":[{"type":"function","function":{"name":"t","parameters":{"type":"object"}}}]"#
    for (body, anthropic, fragment) in [
      ("{\(base),\"response_format\":{\"type\":\"json_schema\",\"json_schema\":{\"schema\":{\"type\":\"string\",\"format\":\"email\"}}}}", false, "format"),
      ("{\(base),\"response_format\":{\"type\":\"json_schema\"}}", false, "json_schema"),
      ("{\(base),\"response_format\":{\"type\":\"xml\"}}", false, "text, json_object or json_schema"),
      ("{\(base),\(tool),\"response_format\":{\"type\":\"json_object\"}}", false, "cannot be combined with enabled tools"),
      ("{\(base),\"top_logprobs\":3}", false, "requires logprobs"),
      ("{\(base),\"logprobs\":true,\"top_logprobs\":21}", false, "0 to 20"),
      ("{\(base),\(tool),\"logprobs\":true,\"top_logprobs\":-1}", false, "0 to 20"),
      ("{\(base),\(tool),\"logprobs\":true,\"top_logprobs\":1.5}", false, "0 to 20"),
      ("{\(base),\(tool),\"logprobs\":true,\"top_logprobs\":true}", false, "0 to 20"),
      ("{\(base),\(tool),\"logprobs\":true,\"guided_regex\":\"a\",\"tool_choice\":\"none\"}", false, "guided_regex"),
      ("{\(base),\(tool),\"logprobs\":true,\"chat_template_kwargs\":{\"enable_thinking\":true}}", false, "while thinking"),
      (#"{"model":"m","max_tokens":5,"messages":[{"role":"user","content":"hi"}],"logprobs":true}"#, true, "/v1/messages"),
      (#"{"model":"m","max_tokens":5,"messages":[{"role":"user","content":"hi"}],"output_config":{"effort":"high"}}"#, true, "output_config"),
      ("{\(base),\"tools\":[{\"type\":\"function\",\"function\":{\"name\":\"t\",\"strict\":true,\"parameters\":{\"type\":\"object\",\"properties\":{\"a\":{\"type\":\"string\",\"pattern\":\"x\"}}}}}]}", false, "strict tool t"),
    ] {
      do { _ = try Self.parse(body, anthropic: anthropic); Issue.record("accepted: \(body)") }
      catch { #expect(String(describing: error).contains(fragment), "\(body) → \(error)") }
    }
    // With tool_choice none the tools are not enabled, so JSON output is allowed.
    #expect((try? Self.parse("{\(base),\(tool),\"tool_choice\":\"none\",\"response_format\":{\"type\":\"json_object\"}}")) != nil)
    for value in [Double.nan, Double.infinity, -Double.infinity] {
      #expect(throws: LocalAPIInputError.self) { try LocalAPIRequest.logprobs(["logprobs": true, "top_logprobs": value], anthropic: false) }
    }
  }

  @Test func validatesStructuredAnswersAndStrictToolArguments() throws {
    let request = try Self.parse(#"{"model":"m","messages":[{"role":"user","content":"hi"}],"response_format":{"type":"json_schema","json_schema":{"schema":{"type":"object","properties":{"n":{"type":"integer"}},"required":["n"]}}}}"#)
    #expect(throws: Never.self) { try request.inference.validateCompletion(.init(text: #"{"n":2}"#, promptTokens: 1, outputTokens: 1)) }
    #expect(throws: CoreFailure.self) { try request.inference.validateCompletion(.init(text: #"{"n":"2"}"#, promptTokens: 1, outputTokens: 1)) }
    // A cut-off answer is reported as such, not validated as complete JSON.
    #expect(throws: Never.self) { try request.inference.validateCompletion(.init(text: #"{"n":"#, promptTokens: 1, outputTokens: 1, finishReason: "length")) }
    let strict = try Self.parse(#"{"model":"m","messages":[{"role":"user","content":"hi"}],"tools":[{"type":"function","function":{"name":"t","strict":true,"parameters":{"type":"object","properties":{"a":{"type":"integer"}},"required":["a"],"additionalProperties":false}}}]}"#)
    #expect(strict.inference.tools.first?.strict == true)
    let good = LocalChatCompletion(text: "", promptTokens: 1, outputTokens: 1, finishReason: "tool_calls", toolCalls: [.init(id: "c1", name: "t", arguments: #"{"a":1}"#)])
    let bad = LocalChatCompletion(text: "", promptTokens: 1, outputTokens: 1, finishReason: "tool_calls", toolCalls: [.init(id: "c1", name: "t", arguments: #"{"a":"x"}"#)])
    #expect(throws: Never.self) { try strict.inference.validateCompletion(good) }
    #expect(throws: CoreFailure.self) { try strict.inference.validateCompletion(bad) }
  }
}

/// A small deterministic generator for the property tests.
struct SplitMix: RandomNumberGenerator {
  var state: UInt64
  init(seed: UInt64) { state = seed }
  mutating func next() -> UInt64 {
    state &+= 0x9E37_79B9_7F4A_7C15
    var z = state
    z = (z ^ (z >> 30)) &* 0xBF58_476D_1CE4_E5B9
    z = (z ^ (z >> 27)) &* 0x94D0_49BB_1331_11EB
    return z ^ (z >> 31)
  }
}
