// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import Testing
@testable import OrvletEngine

/// Regular-expression output (specs/orvlet-engine-structured-output.md, "Regular-expression output"):
/// the compiler, its bounds, the UTF-8 range split, the GBNF form, the cache and the API refusals.
struct RegexGrammarTests {
  @Test func patternsMatchWhatTheySayAndNothingElse() throws {
    let cases: [(String, [String], [String])] = [
      (#"\d{3}-\d{4}"#, ["555-1234"], ["55-1234", "555-12345", "555 1234"]),
      ("^(yes|no)$", ["yes", "no"], ["", "yesno", "maybe"]),
      ("[α-ω]+", ["λογος"], ["logos", ""]),
      (#"[^,\n]+(,[^,\n]+)*"#, ["a,b,ç", "one"], ["a,,b", "a\nb", ""]),
      (#"a.c"#, ["abc", "aλc", "a😀c"], ["a\nc", "ac"]),
      (#"(?:ab){2,3}\.?"#, ["abab", "ababab.", "abab."], ["ab", "abababab"]),
      (#"\w+@\w+\.com"#, ["me@example.com"], ["me@example.org", "@x.com"]),
      (#"[\d\s]*"#, ["", "1 2\t3"], ["1a"]),
    ]
    for (pattern, accepted, refused) in cases {
      let grammar = try RegexGrammar.compile(pattern)
      for text in accepted { #expect(grammar.matches(text), "\(pattern) should match \(text.debugDescription)") }
      for text in refused { #expect(!grammar.matches(text), "\(pattern) should not match \(text.debugDescription)") }
    }
  }

  @Test func unsupportedConstructsAndBoundsAreRefused() {
    for pattern in [#"(a)\1"#, "(?=a)b", "a*?", "a++", "a{101}", "a{3,2}", "[z-a]", "(ab", "ab)", "*a", "a^b", #"[^λ]"#, #"\b"#, "",
      String(repeating: "a", count: 1025), "(a|b)*a(a|b){20}", "(a{100}){100}"] {
      #expect(throws: LocalAPIInputError.self, "\(pattern.prefix(40))") { _ = try RegexGrammar.compile(pattern) }
    }
  }

  /// Nested repeats within the size limits: compilation stays within its time bound (or is refused
  /// quickly), and a second attempt is answered from the cache (review M1).
  @Test func compilationTimeIsBounded() throws {
    for pattern in ["((.?){22}){20}", "((a?){30}){30}", "(((.|\\n)*)*)*x", "((.*){10}){10}"] {
      let started = ContinuousClock.now
      let first = Result { try RegexGrammar.compiled(pattern) }
      let elapsed = started.duration(to: .now)
      print("\(pattern): \((try? first.get()).map { "\($0.stateCount) states" } ?? "refused") in \(elapsed)")
      #expect(elapsed < .seconds(3), "\(pattern) took \(elapsed)")
      let again = ContinuousClock.now
      let second = Result { try RegexGrammar.compiled(pattern) }
      // Compiled patterns and limit refusals are cached; a wall-time stop is not (it depends on load),
      // so a retry is bounded by the cap again.
      #expect(again.duration(to: .now) < .seconds(3), "\(pattern) retried")
      if case .success = first { #expect(again.duration(to: .now) < .milliseconds(50), "\(pattern) is cached") }
      if case .failure = second {} else if case .failure = first { Issue.record("\(pattern) refused once, then compiled") }
    }
    #expect(throws: RegexGrammar.TimedOut.self) {
      var budget = RegexGrammar.Budget(milliseconds: 0)
      for _ in 0..<(1 << 16) { try budget.charge(1) }
    }
  }

  /// Constructs llama.cpp's grammar parser refuses are rewritten to the same language, or refused
  /// with 400 before generation (review M4).
  @Test func grammarsAreValidForLlamaCpp() throws {
    let rewritten: [(String, [String], [String])] = [
      ("(a*)*", ["", "a", "aaaa"], ["b"]),
      ("(a|b?)+", ["", "a", "bab"], ["c"]),
      ("()*x", ["x"], ["", "xx"]),
      ("a{20}{20}", [String(repeating: "a", count: 400)], ["a"]),
      ("(a?b?)*c", ["c", "abbac"], ["a"]),
    ]
    for (pattern, accepted, refused) in rewritten {
      let grammar = try RegexGrammar.compile(pattern)
      for text in accepted { #expect(grammar.matches(text), "\(pattern) \(text)") }
      for text in refused { #expect(!grammar.matches(text), "\(pattern) \(text)") }
      #expect(try !grammar.ggufGrammar().contains("\"\"*"), "\((try? grammar.ggufGrammar()) ?? "refused")")
      print("\(pattern) → \((try? grammar.ggufGrammar()) ?? "refused")")
    }
    #expect(try RegexGrammar.compile("(a*)*").ggufGrammar() == #"root ::= ([\x61]+)*"#)
    #expect(try RegexGrammar.compile("()*x").ggufGrammar() == #"root ::= ("" [\x78])"#)
    #expect(try RegexGrammar.compile("a{20}{20}").ggufGrammar() == #"root ::= ([\x61]{20}){20}"#)
    // 2,500 exact repeats need more automaton states than the engine allows: a 400, not a failure.
    #expect(throws: LocalAPIInputError.self) { _ = try RegexGrammar.compile("a{50}{50}") }
    // Rules llama.cpp would multiply past its threshold are a 400 here (checked on the grammar alone).
    #expect(throws: LocalAPIInputError.self) { _ = try RegexGrammar.grammar(for: RegexGrammar.syntax("(a{0,50}){0,50}")) }
    // Over llama.cpp's limits is a GGUF-only refusal: the MLX automaton still compiles.
    // 45 nested alternations are 45 llama.cpp rules; repeated 45 times that is 2,025 (over 2,000),
    // while the automaton stays small (x{45}).
    var nested = "x"
    for _ in 0..<45 { nested = "(x|\(nested))" }
    let wide = try RegexGrammar.compile(nested + "{45}")
    #expect(wide.matches(String(repeating: "x", count: 45)) && !wide.matches(String(repeating: "x", count: 44)))
    #expect(throws: LocalAPIInputError.self) { _ = try wide.ggufGrammar() }
    _ = try RegexGrammar.grammar(for: RegexGrammar.syntax("(a{0,40}){0,40}"))
    // No unbounded repeat of something that can be empty survives the rewrite (llama.cpp's left recursion).
    func leftRecursive(_ node: RegexGrammar.Node) -> Bool {
      switch node {
      case .empty, .chars: false
      case .sequence(let items), .alternation(let items): items.contains(where: leftRecursive)
      case .repetition(let inner, _, let maximum): (maximum == nil && inner.nullable) || leftRecursive(inner)
      }
    }
    for pattern in ["(a?b?)*", "(a|b?)+", "(x?(y|z?))*w", "((a*)*)*", "(()|a)*", "(a*b*)+c", "((a?){2,}){3,}"] {
      let tree = try RegexGrammar.syntax(pattern)
      #expect(!leftRecursive(tree.forGrammar()), "\(pattern) → \(tree.forGrammar().gbnf)")
      // The rewrite keeps the language: every string of up to 6 letters is judged alike.
      let original = try RegexGrammar.compile(tree: tree, pattern: pattern)
      let rewritten = try RegexGrammar.compile(tree: tree.forGrammar(), pattern: pattern + " (rewritten)")
      let letters = Array(Set(pattern.filter(\.isLetter))).map(String.init) + ["q"]
      var strings = [""]
      for _ in 0..<6 { strings += strings.filter { $0.count == strings.last!.count }.flatMap { prefix in letters.map { prefix + $0 } } }
      for text in strings where original.matches(text) != rewritten.matches(text) {
        Issue.record("\(pattern) and its rewrite disagree on \(text.debugDescription)")
      }
    }
  }

  @Test func utf8SequencesCoverExactlyTheScalars() throws {
    let set = RegexGrammar.CharSet([0x41...0x5A, 0x3B1...0x3C9, 0x7FF...0x801, 0xD7F0...0xE010, 0xFFF0...0x10010])
    let sequences = RegexGrammar.utf8Sequences(set)
    func covered(_ bytes: [UInt8]) -> Bool {
      sequences.contains { sequence in sequence.count == bytes.count && zip(sequence, bytes).allSatisfy { $0.contains($1) } }
    }
    for range in set.ranges {
      for value in range where !(0xD800...0xDFFF).contains(value) {
        #expect(covered(Array(String(Character(Unicode.Scalar(value)!)).utf8)), "U+\(String(value, radix: 16))")
      }
    }
    for value: UInt32 in [0x40, 0x5B, 0x3B0, 0x3CA, 0x7FE, 0x802, 0xE011, 0xFFEF, 0x10011] {
      #expect(!covered(Array(String(Character(Unicode.Scalar(value)!)).utf8)), "U+\(String(value, radix: 16)) is outside")
    }
  }

  @Test func theGrammarFormAndTheCache() throws {
    #expect(try RegexGrammar.compile("(yes|no)").ggufGrammar() == #"root ::= (([\x79] [\x65] [\x73]) | ([\x6E] [\x6F]))"#)
    #expect(try RegexGrammar.compile(#"\d{2,3}"#).ggufGrammar() == #"root ::= [\x30-\x39]{2,3}"#)
    let first = try RegexGrammar.compiled("cache-[a-z]+")
    #expect(try RegexGrammar.compiled("cache-[a-z]+") === first, "a second request reuses the compiled pattern")
    for index in 0..<(RegexGrammar.maximumCachedPatterns + 4) { _ = try RegexGrammar.compiled("fill-\(index)") }
    #expect(RegexGrammar.cachedPatterns <= RegexGrammar.maximumCachedPatterns)
    #expect(try RegexGrammar.compiled("cache-[a-z]+") !== first, "the least recently used pattern was dropped")
  }

  @Test func requestsParseCombineAndValidate() throws {
    func parse(_ extra: [String: Any]) throws -> LocalAPIRequest {
      var body: [String: Any] = ["messages": [["role": "user", "content": "hi"]]]
      for (key, value) in extra { body[key] = value }
      return try LocalAPIRequest(body: JSONSerialization.data(withJSONObject: body), anthropic: false)
    }
    let request = try parse(["guided_regex": "(yes|no)"])
    #expect(request.inference.responseFormat == .regex(pattern: "(yes|no)"))
    #expect(request.inference.policyInstruction?.contains("regular expression: (yes|no)") == true)
    #expect(throws: CoreFailure.self, "an answer that does not match is not returned") {
      try request.inference.validateCompletion(LocalChatCompletion(text: "maybe", promptTokens: 1, outputTokens: 1))
    }
    try request.inference.validateCompletion(LocalChatCompletion(text: "yes", promptTokens: 1, outputTokens: 1))
    try request.inference.validateCompletion(LocalChatCompletion(text: "ye", promptTokens: 1, outputTokens: 1, finishReason: "length"))
    for bad: [String: Any] in [["guided_regex": 5], ["guided_regex": "(a"], ["guided_regex": "a", "response_format": ["type": "json_object"]],
      ["guided_regex": "a", "logprobs": true], ["guided_regex": "a", "chat_template_kwargs": ["enable_thinking": true]]] {
      #expect(throws: (any Error).self, "\(bad)") { _ = try parse(bad) }
    }
    let matcher = try LocalResponseFormat.regex(pattern: "ab+").matcher()
    var state = try #require(matcher.advance(matcher.initial, byte: UInt8(ascii: "a")))
    #expect(!matcher.canEnd(state))
    state = try #require(matcher.advance(state, byte: UInt8(ascii: "b")))
    #expect(matcher.canEnd(state))
    #expect(matcher.advance(state, byte: UInt8(ascii: "c")) == nil)
  }
}
