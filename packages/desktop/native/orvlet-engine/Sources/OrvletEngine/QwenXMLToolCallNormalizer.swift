// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLXLMCommon

/// Clean-room XML entity decoding for Qwen XML tool-call formats (`.xmlFunction`, `.qwen35`;
/// `specs/qwen-execution-hardening.md`).
///
/// Qwen3-Coder and Qwen3.5 models frequently XML-escape `<`, `>`, `"`, `'`, and `&` inside
/// `<parameter=…>` string values. Decoding `&amp;` last guarantees `&amp;lt;` becomes `&lt;`
/// instead of being double-unescaped to `<`. `ToolArgumentSpellingStore` still records the raw
/// model text against the decoded call arguments so Turn N+1 re-renders the original tokens for
/// KV-cache prefix reuse.
enum QwenXMLToolCallNormalizer {
  static func applies(to format: ToolCallFormat?) -> Bool {
    format == .xmlFunction || format == .qwen35
  }

  /// Decodes XML predefined entities in `text`, decoding `&amp;` last to prevent double-unescaping.
  static func decodeXMLEntities(_ text: String) -> String {
    guard text.contains("&") else { return text }
    return text
      .replacingOccurrences(of: "&lt;", with: "<")
      .replacingOccurrences(of: "&gt;", with: ">")
      .replacingOccurrences(of: "&quot;", with: "\"")
      .replacingOccurrences(of: "&apos;", with: "'")
      .replacingOccurrences(of: "&amp;", with: "&")
  }

  static func decodedValue(_ value: MLXLMCommon.JSONValue) -> MLXLMCommon.JSONValue {
    switch value {
    case .string(let text):
      return .string(decodeXMLEntities(text))
    case .array(let items):
      return .array(items.map(decodedValue))
    case .object(let map):
      return .object(map.mapValues(decodedValue))
    case .int, .double, .bool, .null:
      return value
    }
  }

  static func normalizedArguments(
    _ arguments: [String: MLXLMCommon.JSONValue],
    format: ToolCallFormat?
  ) -> [String: MLXLMCommon.JSONValue] {
    guard applies(to: format) else { return arguments }
    return arguments.mapValues(decodedValue)
  }

  static func encodedArguments(
    for call: ToolCall,
    format: ToolCallFormat?
  ) throws -> Data {
    try JSONEncoder().encode(normalizedArguments(call.function.arguments, format: format))
  }
}
