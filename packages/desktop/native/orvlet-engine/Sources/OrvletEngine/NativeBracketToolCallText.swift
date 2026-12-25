// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation

/// Row 2145: Nemotron Nano 9B v2 writes `<TOOLCALL>[{"name": ..., "arguments": {...}}]</TOOLCALL>` as plain answer
/// text. No `ToolCallFormat` frames calls this way, so a turn that ends with no dispatched call and such a block in its
/// answer has the block parsed as declared calls and removed from the text. A block naming an undeclared tool, any
/// malformed entry, or more than `limit` entries returns nil and leaves the text untouched.
///
/// Row 2913: Phi-4-mini writes `<|tool_call|>[{"name": ..., "parameters": {...}}]<|/tool_call|>` the same way (its
/// entries name the arguments `parameters`; `arguments` is accepted too). Each frame is tried in turn.
enum NativeBracketToolCallText {
  private static let frames = [("<TOOLCALL>", "</TOOLCALL>"), ("<|tool_call|>", "<|/tool_call|>")]

  static func calls(in text: String, declared: Set<String>, limit: Int = 64, allowDedicatedPhiOpener: Bool = true)
    -> (calls: [LocalToolCall], text: String)? {
    for (opener, closer) in frames where text.contains(opener) {
      if opener == "<|tool_call|>", !allowDedicatedPhiOpener { continue }
      if let found = calls(in: text, declared: declared, limit: limit, opener: opener, closer: closer) { return found }
    }
    return nil
  }

  private static func calls(in text: String, declared: Set<String>, limit: Int, opener: String, closer: String)
    -> (calls: [LocalToolCall], text: String)? {
    guard !declared.isEmpty, let open = text.range(of: opener),
      let close = text.range(of: closer, range: open.upperBound..<text.endIndex) else { return nil }
    let payload = text[open.upperBound..<close.lowerBound].trimmingCharacters(in: .whitespacesAndNewlines)
    guard let entries = (try? JSONSerialization.jsonObject(with: Data(payload.utf8))) as? [[String: Any]],
      !entries.isEmpty, entries.count <= limit else { return nil }
    var result: [LocalToolCall] = []
    for entry in entries {
      guard let name = entry["name"] as? String, declared.contains(name), LocalAPIRequest.validName(name) else { return nil }
      let object = entry["arguments"] ?? entry["parameters"] ?? [String: Any]()
      guard let data = try? JSONSerialization.data(withJSONObject: object),
        let arguments = try? LocalAPIRequest.arguments(String(decoding: data, as: UTF8.self)) else { return nil }
      result.append(LocalToolCall(id: "call_" + UUID().uuidString.replacingOccurrences(of: "-", with: ""),
        name: name, arguments: arguments))
    }
    var remaining = text
    remaining.removeSubrange(open.lowerBound..<close.upperBound)
    return (result, remaining.trimmingCharacters(in: .whitespacesAndNewlines))
  }
}
