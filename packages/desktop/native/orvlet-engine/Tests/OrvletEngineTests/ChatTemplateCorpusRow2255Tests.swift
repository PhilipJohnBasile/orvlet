// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import Testing
@testable import OrvletEngine

/// Row 2255 (specs/chat-template-render-corpus-row-2255.md): a frozen corpus of conversations with
/// tools, think blocks and tool results renders byte-identically through every shipped model's
/// chat template and through the frozen Hugging Face Jinja reference render. CPU only — no weights,
/// no GPU, no network and no engine process: the fixture carries the templates and the reference
/// output of `scripts/chat-template-corpus-reference.py`.
///
/// A divergence the fixture documents in `known-divergences.json` is reported and accepted by
/// name; any other divergence fails this test, and a documented divergence that stops occurring
/// fails it too, so the declaration cannot rot.
@Suite(.serialized) struct ChatTemplateCorpusRow2255Tests {
  /// The committed fixture, resolved from this source file so the test finds it from any cwd.
  static var fixtureDirectory: URL {
    URL(fileURLWithPath: #filePath).deletingLastPathComponent() // Tests/OrvletEngineTests
      .deletingLastPathComponent() // Tests
      .deletingLastPathComponent() // package root
      .appendingPathComponent("fixtures/chat-template-corpus", isDirectory: true)
  }

  private func loaded() throws -> (cases: [ChatTemplateCorpus.Case], models: [ChatTemplateCorpus.Model],
    reference: [String: ChatTemplateJSON]) {
    try ChatTemplateCorpus.load(directory: Self.fixtureDirectory)
  }

  @Test func theFrozenCorpusCarriesToolsThinkBlocksAndToolResults() throws {
    let (cases, models, reference) = try loaded()
    #expect(cases.count >= 6, "the frozen corpus covers \(cases.count) conversations")
    #expect(cases.allSatisfy { item in
      guard case .array(let messages) = item.messages else { return false }
      return !messages.isEmpty
    })
    #expect(cases.contains { $0.hasTools }, "the corpus carries tool definitions")
    #expect(cases.contains { item in
      guard case .array(let messages) = item.messages else { return false }
      return messages.contains { $0["tool_calls"] != nil }
    }, "the corpus carries an assistant tool call")
    #expect(cases.contains { item in
      guard case .array(let messages) = item.messages else { return false }
      return messages.contains { $0["role"]?.string == "tool" }
    }, "the corpus carries a tool result")
    #expect(cases.contains { item in
      guard case .array(let messages) = item.messages else { return false }
      return messages.contains { $0["content"]?.string?.contains("<think>") == true }
    }, "the corpus carries a think block")
    #expect(cases.contains { $0.additionalContext?["enable_thinking"]?.boolean == false },
      "the corpus carries a chat-template kwarg from the request path")
    #expect(cases.contains { item in
      guard case .array(let messages) = item.messages else { return false }
      return messages.contains { $0["content"]?.string?.contains("本地优先") == true }
    }, "the corpus carries non-ASCII text that must escape identically")
    #expect(models.count >= 8, "the fixture names \(models.count) shipped models")
    #expect(models.allSatisfy { $0.sources.default != nil || $0.sources.tool_use != nil })
    #expect(reference.count == models.count * cases.count,
      "every (model, case) pair has a frozen reference entry (\(reference.count)/\(models.count * cases.count))")
    let toolsCase = try #require(cases.first(where: { $0.id == "tool-definitions" }))
    guard case .array(let schemas) = try #require(toolsCase.tools), let first = schemas.first else {
      Issue.record("the tool list is not an array"); return
    }
    // The corpus's own key order is the order both renderers must produce: a tool schema is
    // written `type` then `function`, and `name` then `description` then `parameters`.
    #expect(first.keys == ["type", "function"], "\(first.keys)")
    #expect(first["function"]?.keys == ["name", "description", "parameters"], "\(first["function"]?.keys ?? [])")
  }

  @Test func everyShippedModelRendersByteIdenticallyToTheHuggingFaceReference() throws {
    let (cases, models, reference) = try loaded()
    let report = ChatTemplateCorpus.compare(cases: cases, models: models, reference: reference)
    print("chat-template render corpus (row 2255): \(report.summary)")
    for model in models {
      let source = model.sources.default ?? model.sources.tool_use ?? ""
      if let repair = ChatTemplateCorpus.effectiveTemplate(source).repair {
        print("  in-memory template repair: \(model.id): \(repair)")
      }
    }
    for refusal in report.refusals { print("  refused by both renderers: \(refusal)") }
    for (key, reason) in report.referenceUnavailable.sorted(by: { $0.key < $1.key }) {
      print("  no reference render: \(key): \(reason)")
    }
    for (key, reason) in report.engineUnavailable.sorted(by: { $0.key < $1.key }) {
      print("  no fixture template: \(key): \(reason)")
    }
    for mismatch in report.mismatches {
      print("  MISMATCH \(mismatch.model) / \(mismatch.caseID) [\(mismatch.kind)]: \(mismatch.detail)")
    }
    let declared = try ChatTemplateCorpus.declaredDivergences(directory: Self.fixtureDirectory)
    #expect(report.compared == models.count * cases.count, "every pair is compared or explained above")
    #expect(report.referenceUnavailable.isEmpty && report.engineUnavailable.isEmpty,
      "no (model, case) pair may silently vanish: \(report.referenceUnavailable) \(report.engineUnavailable)")
    #expect(report.identical + report.bothRefused + report.mismatches.count == report.compared)
    #expect(report.bothRefused == report.refusals.count)
    for divergence in declared.values.sorted(by: { $0.key < $1.key }) {
      print("  declared divergence: \(divergence.key) [\(divergence.kind)]: \(divergence.reason)")
      #expect(!divergence.reason.isEmpty, "a declared divergence explains itself")
    }
    let actual = Set(report.mismatches.map { "\($0.model)/\($0.caseID)/\($0.kind)" })
    let expected = Set(declared.values.map { "\($0.model)/\($0.caseID)/\($0.kind)" })
    #expect(actual == expected,
      "the render divergences are exactly the documented ones. undeclared: \(actual.subtracting(expected)); stale declarations: \(expected.subtracting(actual)); all: \(report.mismatches.map { "\($0.model)/\($0.caseID): \($0.detail)" })")
    #expect(report.isClean || !declared.isEmpty,
      "an undocumented divergence must not be waved through: \(report.mismatches)")
  }

  @Test func aCorruptedReferenceByteIsReportedWithItsModelCaseAndOffset() throws {
    let (cases, models, reference) = try loaded()
    let key = "\(models[0].id)/\(cases[0].id)"
    let original = try #require(reference[key]?["text"]?.string, "the reference has this render")
    var bytes = Array(original.utf8)
    let offset = bytes.count / 2
    bytes[offset] ^= 0x20
    var mutated = reference
    mutated[key] = .object([("variant", .string("default")), ("text", .string(String(decoding: bytes, as: UTF8.self)))])
    let baseline = ChatTemplateCorpus.compare(cases: cases, models: models, reference: reference)
    let report = ChatTemplateCorpus.compare(cases: cases, models: models, reference: mutated)
    #expect(report.mismatches.count == baseline.mismatches.count + 1, "the corrupted pair is the only new mismatch")
    let mismatch = try #require(report.mismatches.first(where: { $0.caseID == cases[0].id }))
    #expect(mismatch.model == models[0].id)
    #expect(mismatch.kind == "bytes-differ")
    #expect(mismatch.detail.contains("first differing byte at \(offset)"), "\(mismatch.detail)")
  }

  @Test func aMissingReferenceEntryIsReportedInsteadOfBeingSkipped() throws {
    let (cases, models, reference) = try loaded()
    let key = "\(models[0].id)/\(cases[1].id)"
    var without = reference
    without.removeValue(forKey: key)
    let report = ChatTemplateCorpus.compare(cases: cases, models: models, reference: without)
    #expect(report.referenceUnavailable[key] != nil, "the missing reference render is named")
    #expect(report.compared == models.count * cases.count - 1)
  }

  @Test func aReferenceThatRefusesWhatTheEngineRendersIsAMismatch() throws {
    let (cases, models, reference) = try loaded()
    let key = "\(models[0].id)/\(cases[0].id)"
    var mutated = reference
    mutated[key] = .object([("variant", .string("default")),
      ("error", .string("TemplateError: Conversation roles must alternate"))])
    let report = ChatTemplateCorpus.compare(cases: cases, models: models, reference: mutated)
    #expect(report.mismatches.map(\.kind).contains("reference-refused"), "\(report.mismatches.map(\.kind))")
    let reported = try #require(report.mismatches.first(where: { $0.caseID == cases[0].id }))
    #expect(reported.model == models[0].id && reported.kind == "reference-refused")
    #expect(reported.detail.contains("the reference renderer refused"), "\(reported.detail)")
    // The documented refusal pairs are untouched by this mutation.
    let baseline = ChatTemplateCorpus.compare(cases: cases, models: models, reference: reference)
    #expect(report.bothRefused == baseline.bothRefused && report.refusals == baseline.refusals)
  }

  /// The renderer itself: the engine's context, byte for byte, including the JSON key order that
  /// `tojson` writes.
  @Test func theRendererUsesTheTokenizersContextAndOptions() throws {
    let source = "{% for message in messages %}{{ message['role'] }}:{{ message['content'] }}\n{% endfor %}" +
      "generation={{ add_generation_prompt }}tools={% if tools %}{{ tools | tojson }}{% else %}none{% endif %}" +
      "eos={{ eos_token }}"
    let text = try ChatTemplateCorpus.promptText(template: source,
      messages: [["role": "user", "content": "hi"], ["role": "assistant", "content": "hello"]],
      tools: nil, additionalContext: nil, specialTokens: ["eos_token": "</s>"])
    // lstripBlocks/trimBlocks: the block newline after each `{% endfor %}` is trimmed, as the
    // tokenizer path trims it, and a nil `tools` key renders as jinja's empty value.
    #expect(text.hasPrefix("user:hi\nassistant:hello\n"), "\(text)")
    #expect(text.contains("generation=true"))
    #expect(text.contains("eos=</s>"))
    #expect(text.contains("tools=none"), "\(text)")
    // An object keeps the order it was written in, so `tojson` writes `type` before `function`.
    let withTools = try ChatTemplateCorpus.promptText(template: source,
      messages: [["role": "user", "content": "hi"]], tools: [["type": "function", "function": ["name": "probe"]]],
      additionalContext: nil, specialTokens: ["eos_token": "</s>"])
    #expect(withTools.contains(#"{"type": "function", "function": {"name": "probe"}}"#), "\(withTools)")
    // A template that raises is refused by the engine's renderer, with the message it raised.
    #expect(throws: (any Error).self) {
      try ChatTemplateCorpus.promptText(template: "{{ raise_exception('roles must alternate') }}",
        messages: [["role": "system", "content": "x"]], tools: nil, additionalContext: nil, specialTokens: [:])
    }
  }

  /// Published templates write a filter inside an arithmetic expression
  /// (`{% if messages|length % 2 == 0 %}`). The pinned Jinja refuses that spelling, which is why the
  /// engine repairs the one published template that uses it (ChatTemplateRepairs, specs/
  /// meta-open-models.md); these are the spellings the pinned Jinja accepts, and the repair it runs.
  @Test func theRendererParsesAFilterInsideAModuloExpression() throws {
    let even: ChatTemplateJSON = [["role": "user", "content": "a"], ["role": "assistant", "content": "b"]]
    func render(_ source: String) throws -> String {
      try ChatTemplateCorpus.promptText(template: source, messages: even, tools: nil,
        additionalContext: nil, specialTokens: [:])
    }
    #expect(try render("{% if (messages|length) % 2 == 0 %}even{% else %}odd{% endif %}") == "even",
      "a parenthesized filter is the spelling both Jinjas parse")
    #expect(try render("{% if messages|length is divisibleby 2 %}even{% else %}odd{% endif %}") == "even")
    #expect(try render("{% set n = messages|length %}{% if n % 2 == 0 %}even{% else %}odd{% endif %}") == "even")
    // The published spelling is refused, by the parser, with the parser's reason: this is the limit
    // the repair exists for, and it must stay visible until the pinned Jinja parses it.
    #expect(throws: (any Error).self) {
      try render("{% if messages|length % 2 == 0 %}even{% else %}odd{% endif %}")
    }
    // The engine's repair turns that published shape into the accepted one, in memory only.
    let published = (ChatTemplateRepairs.llamaGuardMarkers + ["messages|length % 2",
      ChatTemplateRepairs.llamaGuard3Edits[1].0, ChatTemplateRepairs.llamaGuard3Edits[2].0])
      .joined(separator: "\n")
    let effective = ChatTemplateCorpus.effectiveTemplate(published)
    #expect(effective.repair == "llama-guard-3", "\(effective.repair ?? "no repair")")
    #expect(effective.text.contains("(messages|length) % 2"), "\(effective.text)")
    #expect(!effective.text.contains("messages|length % 2"), "the published spelling is replaced")
  }

  /// The order-preserving reader agrees with Foundation on the frozen corpus: same structure, and
  /// the object key order Foundation throws away is kept here.
  @Test func theReaderKeepsDocumentOrderAndFoundationAgreesOnStructure() throws {
    let path = Self.fixtureDirectory.appendingPathComponent("corpus.json").path
    let text = try String(contentsOf: URL(fileURLWithPath: path), encoding: .utf8)
    let ordered = try ChatTemplateJSONReader.parse(text)
    let foundation = try JSONSerialization.jsonObject(with: Data(text.utf8))
    #expect(ordered.debugJSON.contains("\"type\": \"function\""))
    // Round-trip: re-serialising our value with Foundation in *any* key order must parse back to a
    // value with the same structure, and our parse of a Foundation dump must not lose a value.
    let dumped = try JSONSerialization.data(withJSONObject: foundation, options: [.sortedKeys])
    let reparsed = try ChatTemplateJSONReader.parse(String(decoding: dumped, as: UTF8.self))
    #expect(Set(reparsed.keys) == Set(ordered.keys), "\(reparsed.keys) vs \(ordered.keys)")
    guard case .array(let cases) = ordered["cases"] else { Issue.record("no corpus cases"); return }
    #expect(cases.count >= 6)
    guard case .object(let first) = cases[0] else { Issue.record("a case is not an object"); return }
    #expect(first.map(\.0).contains("id"))
    // Numbers keep their type: an integer must not become a float in the render.
    let number = try ChatTemplateJSONReader.parse(#"{"n": 600, "r": 6.5, "neg": -1, "exp": 1e3}"#)
    #expect(number["n"]?.debugJSON == "600" && number["r"]?.debugJSON == "6.5")
    #expect(number["neg"]?.debugJSON == "-1" && number["exp"]?.debugJSON == "1000.0")
    // Escapes decode exactly as JSON requires, including surrogate pairs.
    let escapes = try ChatTemplateJSONReader.parse(#"{"s": "a\"b\\c\/d\ne\tf\u0041\ud83d\ude00"}"#)
    #expect(escapes["s"]?.string == "a\"b\\c/d\ne\tfA\u{1F600}", "\(escapes["s"]?.string ?? "")")
    #expect(throws: (any Error).self) { try ChatTemplateJSONReader.parse(#"{"trailing": 1,}"#) }
  }
}
