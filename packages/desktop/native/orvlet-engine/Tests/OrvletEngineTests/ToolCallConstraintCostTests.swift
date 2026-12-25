// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import Testing
@testable import OrvletEngine

/// Per-token cost of the tool-call constraint on a real vocabulary (specs/orvlet-engine-structured-output.md,
/// "Mask cost"). Runs only when `ORVLET_TOOL_CONSTRAINT_COST_TOKENIZER` names a model's `tokenizer.json`
/// and `ORVLET_TOOL_CONSTRAINT_COST_SCHEMA` an AnswerCard input schema (JSON); no weights are loaded.
/// The call is a real accepted whatif card in the `qwen3_5` layout, split into tokens by greedy
/// longest match over the vocabulary.
@Suite(.serialized) struct ToolCallConstraintCostTests {
  init() { MetalLibraryAnchor.register }

  static let card = #"{"id":"retire","inputs":[{"id":"rate","kind":"range","label":"Annual return","max":10,"min":0,"step":0.5,"value":7}],"outputs":[{"expression":"bal","id":"final","label":"Final balance","prefix":"$"},{"expression":180000,"id":"contrib","label":"Total contributions","prefix":"$"},{"expression":["sub","bal",180000],"id":"growth","label":"Investment growth","prefix":"$"}],"presets":[{"label":"Low (3%)","values":{"rate":3}},{"label":"Baseline (7%)","values":{"rate":7}},{"label":"High (10%)","values":{"rate":10}}],"series":[{"expression":"bal","label":"Balance"}],"state":[{"id":"bal","initial":0,"label":"Balance","next":["add",["mul","bal",["add",1,["div","rate",100]]],6000]}],"steps":30,"title":"Retirement Savings","type":"whatif","x":{"label":"Year"}}"#

  static func greedy(_ text: String, _ vocabulary: StructuredOutputVocabulary) -> [Int] {
    var byBytes: [[UInt8]: Int] = [:]
    for (id, bytes) in vocabulary.tokenBytes.enumerated() {
      if let bytes, !bytes.isEmpty, bytes.count <= 32, byBytes[bytes] == nil { byBytes[bytes] = id }
    }
    let bytes = Array(text.utf8)
    var ids: [Int] = [], index = 0
    while index < bytes.count {
      var length = min(32, bytes.count - index)
      while length > 0, byBytes[Array(bytes[index..<(index + length)])] == nil { length -= 1 }
      precondition(length > 0, "byte \(bytes[index]) has no token")
      ids.append(byBytes[Array(bytes[index..<(index + length)])]!)
      index += length
    }
    return ids
  }

  @Test func answerCardCallMaskCostOnARealVocabulary() throws {
    let environment = ProcessInfo.processInfo.environment
    guard let tokenizer = environment["ORVLET_TOOL_CONSTRAINT_COST_TOKENIZER"],
      let schemaPath = environment["ORVLET_TOOL_CONSTRAINT_COST_SCHEMA"] else { return }
    let started = Date()
    let vocabulary = try StructuredOutputVocabulary(tokenizerFile: URL(fileURLWithPath: tokenizer))
    let vocabularyMs = Date().timeIntervalSince(started) * 1000
    let root = try #require(JSONSerialization.jsonObject(with: Data(contentsOf: URL(fileURLWithPath: tokenizer))) as? [String: Any])
    var added: [String: Int] = [:]
    for entry in root["added_tokens"] as? [[String: Any]] ?? [] {
      if let content = entry["content"] as? String, let id = (entry["id"] as? NSNumber)?.intValue { added[content] = id }
    }
    let opener = try #require(added[ToolCallConstraint.opener]), closer = try #require(added[ToolCallConstraint.closer])
    let tool = LocalToolDefinition(name: "AnswerCard", description: "", parameters: try Data(contentsOf: URL(fileURLWithPath: schemaPath)))
    let decision = ToolCallConstraint.decide(parser: "qwen3_5", tools: [tool], vocabulary: vocabulary,
      tokenID: { added[$0] }, endTokens: [], reasoning: nil, promptTokens: [], control: nil)
    guard case .constrained(let processor) = decision else { Issue.record("not constrained"); return }
    let call = "<function=AnswerCard>\n<parameter=card>\n\(Self.card)\n</parameter>\n</function>"
    let ids = Self.greedy(call, vocabulary)
    let size = max(vocabulary.count, opener + 1, closer + 1)
    let logits = MLXArray.zeros([1, size], dtype: .bfloat16)
    eval(logits)
    processor.observe(opener)
    var times: [Double] = []
    for id in ids + [closer] {
      let start = Date()
      let masked = processor.process(logits: logits)
      eval(masked)
      times.append(Date().timeIntervalSince(start) * 1000)
      let allowed = masked[0, id].item(Float.self)
      #expect(allowed == 0, "token \(id) masked")
      processor.observe(id)
    }
    #expect(processor.completedCalls == 1 && !processor.deadEnd)
    let sorted = times.sorted()
    let total = times.reduce(0, +)
    func percentile(_ p: Double) -> Double { sorted[min(sorted.count - 1, Int(Double(sorted.count) * p))] }
    print("row1471 mask cost: vocabulary \(vocabulary.count) tokens (\(Int(vocabularyMs)) ms to read), call \(ids.count + 1) tokens, total \(String(format: "%.1f", total)) ms, mean \(String(format: "%.2f", total / Double(times.count))) ms, p50 \(String(format: "%.2f", percentile(0.5))) ms, p95 \(String(format: "%.2f", percentile(0.95))) ms, max \(String(format: "%.1f", sorted.last ?? 0)) ms")
    // A second identical call reuses the cached masks.
    processor.observe(opener)
    var warm: [Double] = []
    for id in ids + [closer] {
      let start = Date()
      eval(processor.process(logits: logits))
      warm.append(Date().timeIntervalSince(start) * 1000)
      processor.observe(id)
    }
    print("row1471 mask cost (same call again): total \(String(format: "%.1f", warm.reduce(0, +))) ms, max \(String(format: "%.1f", warm.max() ?? 0)) ms")
  }
}
