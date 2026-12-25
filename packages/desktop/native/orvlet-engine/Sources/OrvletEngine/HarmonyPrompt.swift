// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLXLMCommon

/// Renders a chat as a Harmony conversation for gpt-oss models
/// (specs/orvlet-engine-harmony-and-tokenizer-repairs.md). Written from OpenAI's public Harmony
/// response-format description; the special-token ids are those of the published o200k_harmony
/// encoding and are used only by tests and diagnostics. Runtime ids come from the tokenizer.
enum HarmonyPrompt {
  /// The encoding's special tokens and their public o200k_harmony ids.
  enum Special: String, CaseIterable, Sendable {
    case start = "<|start|>", end = "<|end|>", message = "<|message|>", channel = "<|channel|>"
    case constrain = "<|constrain|>", returnToken = "<|return|>", call = "<|call|>"

    var publicID: Int {
      switch self {
      case .start: 200006
      case .end: 200007
      case .message: 200008
      case .channel: 200005
      case .constrain: 200003
      case .returnToken: 200002
      case .call: 200012
      }
    }
  }

  /// Tokens that end generation: a final answer or a tool call. `<|end|>` only ends a message.
  static let stopTokens: [Special] = [.returnToken, .call]

  enum Effort: String, Sendable { case low, medium, high }

  /// Context keys `NativeChatInput` sets for a Harmony model.
  static let effortKey = "reasoning_effort"
  static let dateKey = "harmony_conversation_date"

  static let modelIdentity = "You are ChatGPT, a large language model trained by OpenAI."
  static let knowledgeCutoff = "2024-06"

  /// Whether a model uses the Harmony response protocol.
  static func applies(toolCallFormat: ToolCallFormat?, modelType: String?) -> Bool {
    toolCallFormat == .gptOSS || modelType?.trimmingCharacters(in: .whitespaces).lowercased() == "gpt_oss"
  }

  /// The Harmony effort for a request: an explicit effort maps as sent (`minimal` → `low`).
  /// With none, an explicitly-off thinking flag renders `low`; otherwise the family default
  /// (`medium`), which is what the published template, mlx-lm, llama.cpp, LM Studio and Ollama
  /// all render for a plain request — greedy output must match them.
  static func effort(thinking: Bool?, requested: String?) -> Effort {
    switch requested {
    case "high": return .high
    case "low", "minimal": return .low
    case "medium": return .medium
    default: break
    }
    return thinking == false ? .low : .medium
  }

  /// The local calendar date, `YYYY-MM-DD`.
  static func conversationDate(_ date: Date = Date(), calendar: Calendar = .current) -> String {
    let parts = calendar.dateComponents([.year, .month, .day], from: date)
    return String(format: "%04d-%02d-%02d", parts.year ?? 1970, parts.month ?? 1, parts.day ?? 1)
  }

  /// A rendered prompt piece: a special token or plain text.
  enum Segment: Equatable, Sendable {
    case special(Special)
    case text(String)
  }

  /// Renders the messages `MLXLMCommon.MessageGenerator` produces (role, content, tool_calls, name)
  /// and OpenAI-style tool schemas, ending with the assistant generation prompt.
  static func render(messages: [[String: any Sendable]], tools: [[String: any Sendable]]?,
    effort: Effort, date: String) -> [Segment] {
    var out = Builder()
    let functions = (tools ?? []).compactMap(FunctionTool.init)
    var system = "\(modelIdentity)\nKnowledge cutoff: \(knowledgeCutoff)\nCurrent date: \(date)\n\nReasoning: \(effort.rawValue)\n\n"
      + "# Valid channels: analysis, commentary, final. Channel must be included for every message."
    if !functions.isEmpty { system += "\nCalls to these tools must go to the commentary channel: 'functions'." }
    out.message(role: "system", body: system)

    func isInstruction(_ message: [String: any Sendable]) -> Bool {
      (message["role"] as? String) == "system" || (message["role"] as? String) == "developer"
    }
    // Only the leading run goes into the first developer message; a later one is written in place below, so
    // the text before it never changes (specs/system-message-prefix-stability-row2831.md).
    let leading = messages.prefix(while: isInstruction).count
    let instructions = messages.prefix(leading).map { text($0["content"]) }.filter { !$0.isEmpty }
    var developer: [String] = []
    if !instructions.isEmpty { developer.append("# Instructions\n\n" + instructions.joined(separator: "\n\n")) }
    if !functions.isEmpty {
      developer.append("# Tools\n\n## functions\n\nnamespace functions {\n\n"
        + functions.map(\.declaration).joined(separator: "\n\n") + "\n\n} // namespace functions")
    }
    if !developer.isEmpty { out.message(role: "developer", body: developer.joined(separator: "\n\n")) }

    var callNames: [String: String] = [:]
    for (index, message) in messages.enumerated() {
      let content = text(message["content"])
      if index < leading { continue }
      switch message["role"] as? String {
      case "system", "developer":
        if !content.isEmpty { out.message(role: "developer", body: "# Instructions\n\n" + content) }
      case "user":
        out.message(role: "user", body: content)
      case "assistant":
        let calls = message["tool_calls"] as? [[String: any Sendable]] ?? []
        if calls.isEmpty {
          out.message(role: "assistant", channel: "final", body: content)
          continue
        }
        if !content.isEmpty { out.message(role: "assistant", channel: "commentary", body: content) }
        for call in calls {
          let function = call["function"] as? [String: any Sendable] ?? [:]
          let name = function["name"] as? String ?? ""
          if let id = call["id"] as? String { callNames[id] = name }
          out.message(role: "assistant", channel: "commentary to=functions.\(name) ", constrain: "json",
            body: arguments(function["arguments"]), terminator: .call)
        }
      case "tool":
        let name = (message["name"] as? String)
          ?? (message["tool_call_id"] as? String).flatMap { callNames[$0] } ?? "tool"
        out.message(role: "functions.\(name) to=assistant", channel: "commentary", body: content)
      default:
        continue
      }
    }
    out.segments.append(.special(.start))
    out.appendText("assistant")
    return out.segments
  }

  /// The prompt as text, special tokens written literally.
  static func text(of segments: [Segment]) -> String {
    segments.map { segment -> String in
      switch segment {
      case .text(let value): value
      case .special(let special): special.rawValue
      }
    }.joined()
  }

  /// The prompt's token ids: special tokens through `specialID`, text through `encode`.
  static func tokens(of segments: [Segment], specialID: (Special) -> Int?, encode: (String) -> [Int]) throws -> [Int] {
    var ids: [Int] = []
    for segment in segments {
      switch segment {
      case .special(let special):
        guard let id = specialID(special) else {
          throw CoreFailure(code: "unavailable_capability",
            message: "The model's tokenizer has no \(special.rawValue) token, so its Harmony prompt cannot be rendered.")
        }
        ids.append(id)
      case .text(let value):
        ids += encode(value)
      }
    }
    return ids
  }

  // MARK: Pieces

  private struct Builder {
    var segments: [Segment] = []
    mutating func appendText(_ value: String) {
      guard !value.isEmpty else { return }
      if case .text(let previous)? = segments.last { segments[segments.count - 1] = .text(previous + value) }
      else { segments.append(.text(value)) }
    }
    mutating func message(role: String, channel: String? = nil, constrain: String? = nil, body: String,
      terminator: Special = .end) {
      segments.append(.special(.start))
      appendText(role)
      if let channel { segments.append(.special(.channel)); appendText(channel) }
      if let constrain { segments.append(.special(.constrain)); appendText(constrain) }
      segments.append(.special(.message))
      appendText(body)
      segments.append(.special(terminator))
    }
  }

  private static func text(_ value: Any?) -> String {
    if let value = value as? String { return value }
    return ""
  }

  /// Tool-call arguments as compact JSON with sorted keys.
  static func arguments(_ value: Any?) -> String {
    if let value = value as? String { return value }
    guard let value, JSONSerialization.isValidJSONObject(value),
      let data = try? JSONSerialization.data(withJSONObject: value, options: [.sortedKeys, .withoutEscapingSlashes])
    else { return "{}" }
    return String(decoding: data, as: UTF8.self)
  }

  /// One function tool as a TypeScript-style declaration.
  struct FunctionTool {
    let name: String
    let description: String?
    let parameters: [String: Any]?

    init?(_ tool: [String: any Sendable]) {
      let function = (tool["function"] as? [String: any Sendable]) ?? tool
      guard let name = function["name"] as? String, !name.isEmpty else { return nil }
      self.name = name
      description = (function["description"] as? String).flatMap { $0.isEmpty ? nil : $0 }
      parameters = function["parameters"] as? [String: Any]
    }

    var declaration: String {
      var lines: [String] = []
      if let description { lines += description.split(separator: "\n", omittingEmptySubsequences: false).map { "// \($0)" } }
      let properties = parameters?["properties"] as? [String: Any] ?? [:]
      if properties.isEmpty {
        lines.append("type \(name) = () => any;")
      } else {
        lines.append("type \(name) = (_: " + HarmonyPrompt.objectType(parameters ?? [:]) + ") => any;")
      }
      return lines.joined(separator: "\n")
    }
  }

  /// A JSON Schema object as an inline TypeScript object type. Properties are sorted by name: the
  /// decoded schema is unordered, and a stable order keeps the rendered tokens stable.
  static func objectType(_ schema: [String: Any]) -> String {
    let properties = schema["properties"] as? [String: Any] ?? [:]
    let required = Set(schema["required"] as? [String] ?? [])
    var lines = ["{"]
    for key in properties.keys.sorted() {
      let property = properties[key] as? [String: Any] ?? [:]
      if let description = property["description"] as? String, !description.isEmpty {
        lines += description.split(separator: "\n", omittingEmptySubsequences: false).map { "// \($0)" }
      }
      var line = key + (required.contains(key) ? "" : "?") + ": " + valueType(property) + ","
      if let value = property["default"], let rendered = literal(value) { line += " // default: \(rendered)" }
      lines.append(line)
    }
    lines.append("}")
    return lines.joined(separator: "\n")
  }

  static func valueType(_ schema: [String: Any]) -> String {
    if let values = schema["enum"] as? [Any], !values.isEmpty {
      return values.compactMap { value -> String? in
        if let string = value as? String { return "\"\(string)\"" }
        return literal(value)
      }.joined(separator: " | ")
    }
    let types: [String]
    if let type = schema["type"] as? String { types = [type] }
    else if let list = schema["type"] as? [String] { types = list }
    else { types = [] }
    let rendered = types.map { type -> String in
      switch type {
      case "string": "string"
      case "number", "integer": "number"
      case "boolean": "boolean"
      case "null": "null"
      case "array": arrayType(schema["items"] as? [String: Any])
      case "object": schema["properties"] is [String: Any] ? objectType(schema) : "object"
      default: "any"
      }
    }
    return rendered.isEmpty ? "any" : rendered.joined(separator: " | ")
  }

  private static func arrayType(_ items: [String: Any]?) -> String {
    guard let items else { return "any[]" }
    let element = valueType(items)
    return element.contains(" ") || element.contains("\n") ? "Array<\(element)>" : element + "[]"
  }

  private static func literal(_ value: Any) -> String? {
    if let string = value as? String { return string }
    if let number = value as? NSNumber {
      if CFGetTypeID(number) == CFBooleanGetTypeID() { return number.boolValue ? "true" : "false" }
      return number.stringValue
    }
    if value is NSNull { return "null" }
    return nil
  }
}
