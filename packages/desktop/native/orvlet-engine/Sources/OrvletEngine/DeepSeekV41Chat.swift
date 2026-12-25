// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLXLMCommon

/// Row 2462: the engine chat path for DeepSeek-V4 / V4.1 / V4-Flash (`deepseek_v41`, and template-less
/// `deepseek_v4`). The checkpoint has no Jinja template, so a chat is rendered by `DeepSeekV41Encoding`
/// (a port of the model's own encoder) from the engine's message dictionaries, and streaming tool calls
/// are parsed by `DeepSeekV41DSMLStreamParser`.
/// Tool-schema key order is sorted for dictionary values; callers that need document order pass JSON text.
enum DeepSeekV41Chat {
  /// Parser identifier reported on `GET /orvlet/parsers` and used by `ToolCallConstraint`.
  static let parserName = "deepseek_dsml"

  static func applies(modelType: String?, hasInstalledTemplate: Bool = false) -> Bool {
    switch modelType?.trimmingCharacters(in: .whitespaces).lowercased() {
    case "deepseek_v41": true
    case "deepseek_v4": !hasInstalledTemplate
    default: false
    }
  }

  /// Whether a local checkpoint folder uses `DeepSeekV41Encoding` for prompt rendering.
  static func applies(directory: URL, modelType: String? = nil) -> Bool {
    let family = modelType ?? NativeMLXTokenizerLoader.modelType(in: directory)
    let installed = NativeModelLoadConfiguration.installedTemplateSources(directory).source(hasTools: true)
    let hasTemplate = installed.map { !$0.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty } ?? false
    return applies(modelType: family, hasInstalledTemplate: hasTemplate)
  }

  /// Whether a loaded `ModelConfiguration` uses `DeepSeekV41Encoding` for prompt rendering.
  static func applies(configuration: ModelConfiguration) -> Bool {
    if case .directory(let url) = configuration.id { return applies(directory: url) }
    return false
  }

  /// Whether a chat template teaches the spaced DeepSeek-V4.1 DSML tool-call grammar.
  static func templateUsesDSML(_ template: String?) -> Bool {
    guard let template else { return false }
    return template.contains(DeepSeekV41Encoding.dsml)
      && template.contains(DeepSeekV41Encoding.callsName)
      && template.contains(DeepSeekV41Encoding.invokeName)
  }

  /// Whether a checkpoint folder's generated tool calls should be parsed by `DeepSeekV41DSMLStreamParser`.
  static func usesDSMLToolParser(directory: URL, modelType: String? = nil, templateOverride: String? = nil) -> Bool {
    if let templateOverride { return templateUsesDSML(templateOverride) }
    let family = (modelType ?? NativeMLXTokenizerLoader.modelType(in: directory))?
      .trimmingCharacters(in: .whitespaces).lowercased()
    let installed = NativeModelLoadConfiguration.installedTemplateSources(directory).source(hasTools: true)
    let hasTemplate = installed.map { !$0.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty } ?? false
    if family == "deepseek_v41" { return true }
    if family == "deepseek_v4" { return !hasTemplate || templateUsesDSML(installed) }
    return templateUsesDSML(installed)
  }

  /// Whether the active generation context should route tool-protocol output through the DSML stream parser.
  static func usesDSMLToolParser(configuration: ModelConfiguration, tokenizer: (any MLXLMCommon.Tokenizer)? = nil) -> Bool {
    if let native = tokenizer as? NativeMLXTokenizer {
      if native.deepseekV41 { return true }
      if native.isolatedDirectory != nil {
        return templateUsesDSML(native.templates?.source(hasTools: true))
      }
      if templateUsesDSML(native.templates?.source(hasTools: true) ?? native.installedTemplate) {
        return true
      }
    }
    if case .directory(let url) = configuration.id {
      return usesDSMLToolParser(directory: url)
    }
    return false
  }

  static func json(_ value: Any) -> ChatTemplateJSON {
    switch value {
    case is NSNull: return .null
    case let text as String: return .string(text)
    case let flag as Bool: return .boolean(flag)
    case let number as Int: return .integer(number)
    case let number as Double: return .number(number)
    case let number as NSNumber:
      if CFGetTypeID(number) == CFBooleanGetTypeID() { return .boolean(number.boolValue) }
      let doubleValue = number.doubleValue
      if doubleValue.isFinite, doubleValue == doubleValue.rounded(),
        doubleValue >= Double(Int.min), doubleValue <= Double(Int.max) {
        return .integer(number.intValue)
      }
      return .number(doubleValue)
    case let list as [Any]: return .array(list.map(json))
    case let object as [String: Any]: return .object(object.keys.sorted().map { ($0, json(object[$0]!)) })
    case Optional<Any>.none: return .null
    default: return .string(String(describing: value))
    }
  }

  /// Maps API and direct `reasoning_effort` inputs to the `DeepSeekV41Encoding` effort value.
  /// OpenAI API levels (`none`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`) map cleanly onto
  /// the encoder's levels; invalid values pass through untouched so the encoder refuses them.
  static func effortValue(thinking: Bool, raw: Any?) -> ChatTemplateJSON? {
    guard let raw, !(raw is NSNull) else { return nil }
    if let text = raw as? String {
      let lowered = text.trimmingCharacters(in: .whitespaces).lowercased()
      if lowered == "none" { return nil }
      if !thinking {
        // Still validate recognized/unrecognized values, while allowing API levels when thinking is off.
        switch lowered {
        case "minimal", "low": return .string("low")
        case "medium", "high": return .string("high")
        case "xhigh", "max": return .string("max")
        default:
          if let intVal = Int(lowered) { return .integer(intVal) }
          return .string(text)
        }
      }
      switch lowered {
      case "minimal", "low": return .string("low")
      case "medium", "high": return .string("high")
      case "xhigh", "max": return .string("max")
      default:
        if let intVal = Int(lowered) { return .integer(intVal) }
        return .string(text)
      }
    }
    if let intVal = raw as? Int { return .integer(intVal) }
    if let number = raw as? NSNumber, CFGetTypeID(number) != CFBooleanGetTypeID() {
      let doubleValue = number.doubleValue
      if doubleValue.isFinite, doubleValue == doubleValue.rounded(),
        doubleValue >= Double(Int.min), doubleValue <= Double(Int.max) {
        return .integer(number.intValue)
      }
      return .number(doubleValue)
    }
    return json(raw)
  }

  /// The prompt text. Message and tool text that spells a tokenizer control token is refused: the renderer's own markers
  /// are the only control tokens a prompt may carry, so user text can never forge a role or DSML marker.
  static func render(messages: [[String: any Sendable]], tools: [[String: any Sendable]]?,
    additionalContext: [String: any Sendable]?, addedSpellings: [String]) throws -> String {
    var chat = messages.map(json)
    if let tools, !tools.isEmpty {
      // The encoder renders tool schemas in the system message; a chat without one gets an empty system message first.
      if !chat.contains(where: { $0["role"].flatMap(stringValue) == "system" }) {
        chat.insert(.object([("role", .string("system")), ("content", .string(""))]), at: 0)
      }
      let first = chat.firstIndex(where: { $0["role"].flatMap(stringValue) == "system" })!
      guard case .object(var pairs) = chat[first] else { throw CoreFailure(code: "invalid_input", message: "A chat message must be an object.") }
      pairs.removeAll { $0.0 == "tools" }
      pairs.append(("tools", .array(tools.map(json))))  // the encoder converts OpenAI-format schemas itself
      chat[first] = .object(pairs)
    }
    if !addedSpellings.isEmpty {
      for message in messages {
        for text in strings(in: message) where addedSpellings.contains(where: { text.contains($0) }) {
          throw CoreFailure(code: "invalid_input", message: "A DeepSeek-V4.1 chat message may not contain tokenizer control-token text.")
        }
      }
      for tool in tools ?? [] {
        for text in strings(in: tool) where addedSpellings.contains(where: { text.contains($0) }) {
          throw CoreFailure(code: "invalid_input", message: "A DeepSeek-V4.1 tool schema may not contain tokenizer control-token text.")
        }
      }
    }
    let thinking = (additionalContext?["enable_thinking"] as? Bool) == true
    let effort = effortValue(thinking: thinking, raw: additionalContext?["reasoning_effort"])
    do {
      return try DeepSeekV41Encoding.encode(messages: chat, thinkingMode: thinking ? "thinking" : "chat",
        reasoningEffort: effort)
    } catch let failure as DeepSeekV41Encoding.Failure {
      throw CoreFailure(code: "invalid_input", message: "\(failure)")
    }
  }

  private static func stringValue(_ value: ChatTemplateJSON) -> String? { if case .string(let text) = value { return text }; return nil }

  private static func strings(in value: Any) -> [String] {
    switch value {
    case let text as String: return [text]
    case let list as [Any]: return list.flatMap(strings)
    case let object as [String: Any]: return object.values.flatMap(strings)
    default: return []
    }
  }
}
