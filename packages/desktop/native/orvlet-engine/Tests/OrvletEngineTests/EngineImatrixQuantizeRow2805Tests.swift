// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import Testing
@testable import OrvletEngine

/// Row 2805: importance-matrix GGUF quantization with tensor-type overrides
/// (specs/orvlet-engine-imatrix-quantization-row-2805.md).
struct EngineImatrixQuantizeRow2805Tests {
  @Test func quantizeAcceptsTheRequantizeFlagAndKeepsTheOldSpelling() throws {
    let options = try EngineQuantizeCommand.parse(["--input", "/m/in.gguf", "--output", "/m/out.gguf", "--type", "q4_k_m",
      "--imatrix", "/m/i.gguf", "--tensor-type", "attn_v=q8_0", "--allow-requantize"])
    #expect(options.allowRequantize && options.imatrix == "/m/i.gguf" && options.tensorTypes.count == 1)
    let plain = try EngineQuantizeCommand.parse(["--input", "/m/in.gguf", "--output", "/m/out.gguf", "--type", "q8_0"])
    #expect(!plain.allowRequantize && plain.imatrix == nil && plain.tensorTypes.isEmpty)
  }

  @Test func cStringsReachTheBridgeInOrderAndAreFreed() {
    let seen = EngineTraceCorpus.withCStrings(["attn_v=q8_0", "ffn_down=q6_k"]) { pointers -> [String] in
      guard let pointers else { return [] }
      return (0..<2).compactMap { pointers[$0].map { String(cString: $0) } }
    }
    #expect(seen == ["attn_v=q8_0", "ffn_down=q6_k"])
    #expect(EngineTraceCorpus.withCStrings([]) { _ in 7 } == 7)
  }

  @Test func theImatrixCommandValidatesItsArguments() throws {
    let options = try EngineImatrixCommand.parse(["--model", "/m/a.gguf", "--text", "/t/c.txt", "--output", "/o/i.gguf", "--context", "256", "--chunks", "4"])
    #expect(options.context == 256 && options.chunks == 4 && !options.perplexity)
    let score = try EngineImatrixCommand.parse(["--perplexity", "--model", "/m/a.gguf", "--text", "/t/c.txt"])
    #expect(score.perplexity && score.output.isEmpty)
    func refused(_ arguments: [String]) -> Bool {
      do { _ = try EngineImatrixCommand.parse(arguments); return false } catch { return true }
    }
    #expect(refused(["--model", "/m/a.gguf", "--text", "/t/c.txt"]))
    #expect(refused(["--model", "m.gguf", "--text", "/t/c.txt", "--output", "/o/i.gguf"]))
    #expect(refused(["--model", "/m/a.gguf", "--text", "/t/c.txt", "--output", "/o/i.bin"]))
    #expect(refused(["--model", "/m/a.gguf", "--text", "/t/c.txt", "--output", "/o/i.gguf", "--context", "8"]))
  }

  // MARK: Row 2803 — calibration on the user's own task traces

  @Test func aConversationNeedsAnAssistantTurnAndUsableRoles() {
    func pairs(_ line: String) -> [(role: String, content: String)]? { EngineTraceCorpus.conversation(from: Substring(line)) }
    let ok = pairs(#"{"messages":[{"role":"user","content":"hi"},{"role":"assistant","content":"hello"}]}"#)
    #expect(ok?.map(\.role) == ["user", "assistant"])
    #expect(pairs(#"{"messages":[{"role":"user","content":"only a question"}]}"#) == nil, "no assistant turn")
    #expect(pairs("not json") == nil)
    #expect(pairs(#"{"text":"x"}"#) == nil)
    let tools = pairs(#"{"messages":[{"role":"user","content":"run it"},{"role":"tool","content":"out"},{"role":"assistant","content":"done"},{"role":"system","content":"  "}]}"#)
    #expect(tools?.map(\.role) == ["user", "user", "assistant"], "a tool turn is a user turn; an empty turn is dropped")
    let parts = pairs(#"{"messages":[{"role":"user","content":[{"type":"text","text":"a"},{"type":"image_url","image_url":{}},{"type":"text","text":"b"}]},{"role":"assistant","content":"ok"}]}"#)
    #expect(parts?.first?.content == "a\nb")
  }

  @Test func withoutAUsableTemplateTheTracesAreRenderedAsPlainRoleLines() {
    let jsonl = """
      {"messages":[{"role":"user","content":"hi"},{"role":"assistant","content":"hello"}]}
      broken line
      {"messages":[{"role":"user","content":"solo"}]}
      """
    let rendered = EngineTraceCorpus.render(jsonl: jsonl, template: "")
    #expect(rendered.conversations == 1 && rendered.skipped == 2 && rendered.format == "plain")
    #expect(rendered.text == "user: hi\nassistant: hello\n")
  }

  @Test func theImatrixCommandTakesTracesInsteadOfTextAndRefusesBoth() throws {
    let options = try EngineImatrixCommand.parse(["--model", "/m/a.gguf", "--traces", "/t/t.jsonl", "--output", "/o/i.gguf"])
    #expect(options.traces == "/t/t.jsonl" && options.text == "/t/t.jsonl")
    #expect(throws: CoreFailure.self) {
      _ = try EngineImatrixCommand.parse(["--model", "/m/a.gguf", "--text", "/t/c.txt", "--traces", "/t/t.jsonl", "--output", "/o/i.gguf"])
    }
  }
}
