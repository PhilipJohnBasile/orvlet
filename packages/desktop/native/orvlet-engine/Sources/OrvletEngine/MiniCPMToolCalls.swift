// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation

/// MiniCPM5 tool calls (row 2551, specs/orvlet-engine-minicpm5-tool-calls.md). The model's chat template asks for
///
///     <function name="NAME"><param name="KEY">VALUE</param>…</function>
///
/// where a value holding `<`, `&` or a newline is wrapped in `<![CDATA[…]]>`. The upstream tool-call formats do not read
/// this spelling, so the engine reads it itself: `MiniCPMToolCallFilter` withholds the call spans from the answer text
/// while streaming and `MiniCPMToolCalls.parse` turns each span into a call. Values take the type their parameter's
/// schema declares (integer, number, boolean, array, object); everything else stays a string.
enum MiniCPMToolCalls {
  static let opener = "<function name=\""
  static let closer = "</function>"

  /// Whether a chat template writes this call spelling.
  static func applies(template: String?) -> Bool {
    guard let template else { return false }
    return template.contains("<function name=") && template.contains("<param name=")
  }

  /// The call in one complete `<function …>…</function>` span, or nil when it is malformed or names an undeclared tool.
  static func parse(span: String, tools: [LocalToolDefinition]) -> LocalToolCall? {
    guard span.hasPrefix(opener), span.hasSuffix(closer) else { return nil }
    let body = span.dropFirst(opener.count).dropLast(closer.count)
    guard let quote = body.firstIndex(of: "\""), body[body.index(after: quote)...].hasPrefix(">") else { return nil }
    let name = String(body[..<quote])
    guard LocalAPIRequest.validName(name), let tool = tools.first(where: { $0.name == name }) else { return nil }
    let properties = (try? JSONSerialization.jsonObject(with: tool.parameters) as? [String: Any])?["properties"] as? [String: Any] ?? [:]
    var rest = body[body.index(quote, offsetBy: 2)...]
    var arguments: [String: Any] = [:]
    let paramOpen = "<param name=\"", paramClose = "</param>"
    while true {
      rest = rest.drop { $0 == " " || $0 == "\n" || $0 == "\t" || $0 == "\r" }
      if rest.isEmpty { break }
      guard rest.hasPrefix(paramOpen) else { return nil }
      rest = rest.dropFirst(paramOpen.count)
      guard let nameEnd = rest.firstIndex(of: "\""), rest[rest.index(after: nameEnd)...].hasPrefix(">") else { return nil }
      let key = String(rest[..<nameEnd])
      rest = rest[rest.index(nameEnd, offsetBy: 2)...]
      var value: String
      if rest.hasPrefix("<![CDATA[") {
        let afterOpen = rest.dropFirst("<![CDATA[".count)
        guard let end = afterOpen.range(of: "]]>") else { return nil }
        value = String(afterOpen[..<end.lowerBound])
        rest = afterOpen[end.upperBound...]
        guard rest.hasPrefix(paramClose) else { return nil }
        rest = rest.dropFirst(paramClose.count)
      } else {
        guard let end = rest.range(of: paramClose) else { return nil }
        value = String(rest[..<end.lowerBound])
        rest = rest[end.upperBound...]
      }
      arguments[key] = typed(value, schema: properties[key] as? [String: Any])
    }
    guard JSONSerialization.isValidJSONObject(arguments),
      let data = try? JSONSerialization.data(withJSONObject: arguments, options: [.sortedKeys, .withoutEscapingSlashes]),
      let json = try? LocalAPIRequest.arguments(String(decoding: data, as: UTF8.self)) else { return nil }
    return LocalToolCall(id: "call_" + UUID().uuidString.replacingOccurrences(of: "-", with: ""), name: name, arguments: json)
  }

  /// Every complete call span in `text`, the text outside them, and whether an unterminated span remains.
  static func split(_ text: String, tools: [LocalToolDefinition]) -> (text: String, calls: [LocalToolCall], malformed: Int) {
    var output = "", calls: [LocalToolCall] = [], malformed = 0
    var rest = text[...]
    while let open = rest.range(of: opener) {
      output += rest[..<open.lowerBound]
      guard let close = rest.range(of: closer, range: open.upperBound..<rest.endIndex) else {
        malformed += 1
        rest = ""
        break
      }
      if let call = parse(span: String(rest[open.lowerBound..<close.upperBound]), tools: tools) { calls.append(call) } else { malformed += 1 }
      rest = rest[close.upperBound...]
    }
    output += rest
    return (output, calls, malformed)
  }

  /// The answer text a stream may show: everything before a call span, and no partial opener at the end.
  static func visibleText(_ text: String) -> String {
    if let open = text.range(of: opener) { return String(text[..<open.lowerBound]) }
    return String(text.dropLast(ReasoningTextSplitter.partialSuffix(of: text, marker: opener)))
  }

  private static func typed(_ raw: String, schema: [String: Any]?) -> Any {
    let kinds: [String]
    if let one = schema?["type"] as? String { kinds = [one] } else { kinds = (schema?["type"] as? [String]) ?? [] }
    let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
    if kinds.contains("string") || kinds.isEmpty && trimmed.isEmpty { return raw }
    for kind in kinds {
      switch kind {
      case "integer": if let value = Int(trimmed) { return value }
      case "number": if let value = Double(trimmed) { return value }
      case "boolean": if trimmed == "true" { return true } else if trimmed == "false" { return false }
      case "array", "object":
        if let value = try? JSONSerialization.jsonObject(with: Data(trimmed.utf8)), kind == "array" ? value is [Any] : value is [String: Any] { return value }
      case "null": if trimmed == "null" { return NSNull() }
      default: break
      }
    }
    return raw
  }
}

/// Withholds `<function name="…">…</function>` spans from streamed answer text, holding a possible opener split across
/// chunks, and collects each complete span for `MiniCPMToolCalls.parse`.
struct MiniCPMToolCallFilter: Sendable {
  private var held = ""
  private var span: String?
  private(set) var spans: [String] = []
  /// Spans that never closed before the stream ended.
  private(set) var unterminated = 0

  mutating func append(_ chunk: String) -> String {
    var text = held + chunk
    held = ""
    var output = ""
    while !text.isEmpty {
      if var current = span {
        current += text
        if let close = current.range(of: MiniCPMToolCalls.closer) {
          spans.append(String(current[..<close.upperBound]))
          text = String(current[close.upperBound...])
          span = nil
        } else {
          span = current
          text = ""
        }
        continue
      }
      if let open = text.range(of: MiniCPMToolCalls.opener) {
        output += text[..<open.lowerBound]
        span = ""
        text = String(text[open.lowerBound...])
        continue
      }
      let keep = ReasoningTextSplitter.partialSuffix(of: text, marker: MiniCPMToolCalls.opener)
      output += text.dropLast(keep)
      held = String(text.suffix(keep))
      text = ""
    }
    return output
  }

  /// Text still held when generation ends: a partial opener is answer text; an open span is counted and dropped.
  mutating func finish() -> String {
    defer { held = ""; span = nil }
    if span != nil { unterminated += 1 }
    return span == nil ? held : ""
  }
}
