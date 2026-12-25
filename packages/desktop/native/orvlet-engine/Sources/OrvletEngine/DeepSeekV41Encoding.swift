// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation

/// The DeepSeek-V4.1 prompt format for text conversations: tool schema rendering, assistant tool calls in
/// spaced DSML (several `invoke` blocks in one `calls` block), tool results folded into user turns, thinking
/// modes, reasoning effort and task tokens (specs/orvlet-engine-deepseek-v41-dsml-tools-row-2462.md). Ported
/// from the model's own published `encoding/encoding.py` (MIT) and checked against its golden cases. Image
/// content is not part of this port: a conversation that contains an image block is refused, not guessed.
enum DeepSeekV41Encoding {
  typealias JSON = ChatTemplateJSON

  static let bos = "<\u{FF5C}begin\u{2581}of\u{2581}sentence\u{FF5C}>"
  static let eos = "<\u{FF5C}end\u{2581}of\u{2581}sentence\u{FF5C}>"
  static let thinkingStart = "<think>"
  static let thinkingEnd = "</think>"
  static let dsml = "\u{FF5C}DSML\u{FF5C}"
  static let userToken = "<\u{FF5C}User\u{FF5C}>"
  static let assistantToken = "<\u{FF5C}Assistant\u{FF5C}>"
  static let systemToken = "<\u{FF5C}System\u{FF5C}>"
  static let latestReminderToken = "<\u{FF5C}latest_reminder\u{FF5C}>"
  static let imagePlaceholder = "<\u{FF5C}deepseek_image\u{FF5C}>"
  static let taskTokens = [
    "action": "<\u{FF5C}action\u{FF5C}>", "query": "<\u{FF5C}query\u{FF5C}>", "authority": "<\u{FF5C}authority\u{FF5C}>",
    "domain": "<\u{FF5C}domain\u{FF5C}>", "title": "<\u{FF5C}title\u{FF5C}>", "read_url": "<\u{FF5C}read_url\u{FF5C}>",
  ]
  static let callsName = " calls"
  static let invokeName = " invoke"
  static let parameterName = " parameter"
  static let reasoningEffortMappings = ["low": 50, "high": 75, "max": 100]

  struct Failure: Error, CustomStringConvertible {
    let description: String
    init(_ description: String) { self.description = description }
  }

  // MARK: JSON helpers

  /// Python `json.dumps(value, ensure_ascii=False)`: `", "` and `": "` separators, document key order.
  static func toJSON(_ value: JSON) -> String {
    switch value {
    case .object(let pairs):
      return "{" + pairs.map { quote($0.0) + ": " + toJSON($0.1) }.joined(separator: ", ") + "}"
    case .array(let items): return "[" + items.map(toJSON).joined(separator: ", ") + "]"
    case .string(let text): return quote(text)
    case .integer(let number): return String(number)
    case .number(let number): return number.isFinite ? "\(number)" : (number.isNaN ? "NaN" : (number < 0 ? "-Infinity" : "Infinity"))
    case .boolean(let flag): return flag ? "true" : "false"
    case .null: return "null"
    }
  }

  static func quote(_ text: String) -> String {
    var out = "\""
    for scalar in text.unicodeScalars {
      switch scalar {
      case "\"": out += "\\\""
      case "\\": out += "\\\\"
      case "\n": out += "\\n"
      case "\r": out += "\\r"
      case "\t": out += "\\t"
      case "\u{08}": out += "\\b"
      case "\u{0C}": out += "\\f"
      default:
        if scalar.value < 0x20 { out += String(format: "\\u%04x", scalar.value) } else { out.unicodeScalars.append(scalar) }
      }
    }
    return out + "\""
  }

  private static func get(_ value: JSON, _ key: String) -> JSON? {
    if case .object(let pairs) = value { return pairs.first(where: { $0.0 == key })?.1 }
    return nil
  }

  private static func string(_ value: JSON, _ key: String) -> String? {
    if case .string(let text)? = get(value, key) { return text }
    return nil
  }

  private static func array(_ value: JSON, _ key: String) -> [JSON]? {
    if case .array(let items)? = get(value, key) { return items }
    return nil
  }

  private static func set(_ value: inout JSON, _ key: String, _ new: JSON) {
    guard case .object(var pairs) = value else { return }
    if let index = pairs.firstIndex(where: { $0.0 == key }) { pairs[index].1 = new } else { pairs.append((key, new)) }
    value = .object(pairs)
  }

  private static func remove(_ value: inout JSON, _ key: String) -> JSON? {
    guard case .object(var pairs) = value, let index = pairs.firstIndex(where: { $0.0 == key }) else { return nil }
    let old = pairs.remove(at: index).1
    value = .object(pairs)
    return old
  }

  private static func isNull(_ value: JSON) -> Bool { if case .null = value { return true }; return false }
  private static func isTrue(_ value: JSON?) -> Bool { if case .boolean(true)? = value { return true }; return false }
  private static func truthyKey(_ value: JSON, _ key: String) -> Bool { truthy(get(value, key)) }

  /// Python truthiness of a JSON value.
  private static func truthy(_ value: JSON?) -> Bool {
    switch value {
    case nil, .null?: return false
    case .string(let text)?: return !text.isEmpty
    case .array(let items)?: return !items.isEmpty
    case .object(let pairs)?: return !pairs.isEmpty
    case .integer(let number)?: return number != 0
    case .number(let number)?: return number != 0
    case .boolean(let flag)?: return flag
    }
  }

  // MARK: Tool names and calls

  struct ToolCall: Equatable {
    var namespace: String?
    var name: String
    /// A JSON object as text, in the order the model wrote the parameters.
    var arguments: String
  }

  static func splitToolName(_ name: String, namespace: String? = nil) throws -> (String?, String) {
    var namespace = namespace
    var name = name
    if let range = name.range(of: "::") {
      let prefix = String(name[..<range.lowerBound])
      guard namespace == nil || namespace == prefix else { throw Failure("Conflicting tool namespaces: \(namespace ?? "") != \(prefix)") }
      namespace = prefix
      name = String(name[range.upperBound...])
    }
    guard !name.contains("::") else { throw Failure("Tool name must not contain '::': \(name)") }
    if let namespace, namespace.contains("::") { throw Failure("Tool namespace must not contain '::': \(namespace)") }
    return (namespace, name)
  }

  private static func toolNameForEncoding(_ tool: JSON) throws -> String {
    var namespace: String?
    switch get(tool, "namespace") {
    case .string(let text)?: namespace = text
    case .object?: namespace = string(get(tool, "namespace")!, "name")
    default: namespace = nil
    }
    let (resolved, name) = try splitToolName(string(tool, "name") ?? "", namespace: namespace)
    return resolved.map { "\($0)::\(name)" } ?? name
  }

  static func toolsFromOpenAIFormat(_ tools: [JSON]) throws -> [JSON] {
    try tools.map { tool in
      guard var function = get(tool, "function") else { throw Failure("A tool has no function") }
      if let namespace = get(tool, "namespace"), !isNull(namespace) { set(&function, "namespace", namespace) }
      set(&function, "name", .string(try toolNameForEncoding(function)))
      let namespace = remove(&function, "namespace")
      if case .object? = namespace, let text = namespace.flatMap({ string($0, "description") }), !text.isEmpty {
        let existing = string(function, "description") ?? ""
        set(&function, "description", .string(text + "\n" + existing))
      }
      return function
    }
  }

  static func toolCallsFromOpenAIFormat(_ calls: [JSON]) throws -> [JSON] {
    try calls.map { call in
      guard let function = get(call, "function") else { throw Failure("A tool call has no function") }
      let explicit = truthy(get(call, "namespace")) ? string(call, "namespace") : (truthy(get(function, "namespace")) ? string(function, "namespace") : nil)
      let (namespace, name) = try splitToolName(string(function, "name") ?? "", namespace: explicit)
      var out: [(String, JSON)] = [("name", .string(name)), ("arguments", get(function, "arguments") ?? .null)]
      if let namespace { out.append(("namespace", .string(namespace))) }
      return .object(out)
    }
  }

  /// `<\u{FF5C}DSML\u{FF5C} parameter …>` blocks for one call's arguments. String values are written as is; everything else as JSON.
  static func encodeArguments(_ call: JSON) -> String {
    var arguments = get(call, "arguments") ?? .null
    if case .object = arguments {} else {
      for _ in 0..<2 {
        guard case .string(let text) = arguments, let data = text.data(using: .utf8),
          let parsed = try? ChatTemplateJSONReader.parse(String(decoding: data, as: UTF8.self)) else { break }
        arguments = parsed
      }
      if case .object = arguments {} else { arguments = .object([("arguments", get(call, "arguments") ?? .null)]) }
    }
    guard case .object(let pairs) = arguments else { return "" }
    return pairs.map { key, value in
      let isString: Bool
      let text: String
      if case .string(let raw) = value { isString = true; text = raw } else { isString = false; text = toJSON(value) }
      return "<\(dsml)\(parameterName) name=\"\(key)\" string=\"\(isString)\">\(text)</\(dsml)\(parameterName)>"
    }.joined(separator: "\n")
  }

  // MARK: Preprocessing

  static func mergeToolMessages(_ messages: [JSON]) -> [JSON] {
    var merged: [JSON] = []
    for message in messages {
      switch string(message, "role") {
      case "tool":
        var content: JSON = get(message, "content") ?? .string("")
        if truthy(get(message, "content_blocks")), string(message, "content") == nil { content = get(message, "content_blocks") ?? content }
        let block: JSON = .object([("type", "tool_result"), ("tool_use_id", .string(string(message, "tool_call_id") ?? "")), ("content", content)])
        if let last = merged.last, string(last, "role") == "user", var blocks = array(last, "content_blocks") {
          blocks.append(block)
          var updated = last
          set(&updated, "content_blocks", .array(blocks))
          merged[merged.count - 1] = updated
        } else {
          merged.append(.object([("role", "user"), ("content_blocks", .array([block]))]))
        }
      case "user":
        var blocks: [JSON]
        if let existing = array(message, "content_blocks") {
          blocks = existing
        } else if case .array(let items)? = get(message, "content") {
          blocks = items
        } else {
          blocks = [.object([("type", "text"), ("text", get(message, "content") ?? .string(""))])]
        }
        if let last = merged.last, string(last, "role") == "user", var existing = array(last, "content_blocks"),
          !truthyKey(last, "task") {
          existing.append(contentsOf: blocks)
          var updated = last
          set(&updated, "content_blocks", .array(existing))
          merged[merged.count - 1] = updated
        } else {
          var next = message
          set(&next, "content_blocks", .array(blocks))
          merged.append(next)
        }
      default:
        merged.append(message)
      }
    }
    return merged
  }

  static func sortToolResultsByCallOrder(_ messages: [JSON]) -> [JSON] {
    var order: [String: Int] = [:]
    return messages.map { message in
      var message = message
      if string(message, "role") == "assistant", let calls = array(message, "tool_calls"), !calls.isEmpty {
        order = [:]
        for (index, call) in calls.enumerated() {
          let id = string(call, "id") ?? get(call, "function").flatMap { string($0, "id") } ?? ""
          if !id.isEmpty { order[id] = index }
        }
      } else if string(message, "role") == "user", let blocks = array(message, "content_blocks"), !blocks.isEmpty {
        let tools = blocks.filter { string($0, "type") == "tool_result" }
        if tools.count > 1, !order.isEmpty {
          let sorted = tools.enumerated().sorted { left, right in
            let l = order[string(left.element, "tool_use_id") ?? ""] ?? 0, r = order[string(right.element, "tool_use_id") ?? ""] ?? 0
            return l != r ? l < r : left.offset < right.offset
          }.map(\.element)
          var next = 0
          let rebuilt = blocks.map { block -> JSON in
            guard string(block, "type") == "tool_result" else { return block }
            defer { next += 1 }
            return sorted[next]
          }
          set(&message, "content_blocks", .array(rebuilt))
        }
      }
      return message
    }
  }

  /// Text-only normalisation: a list `content` becomes `content_blocks`; any image block is refused.
  static func normalized(_ messages: [JSON]) throws -> [JSON] {
    try messages.map { message in
      var message = message
      for key in ["content", "reasoning_content"] {
        if let text = string(message, key), text.contains(imagePlaceholder) {
          throw Failure("Message \(key) contains the image special token '\(imagePlaceholder)'.")
        }
      }
      if case .array(let items)? = get(message, "content"), get(message, "content_blocks") == nil {
        _ = remove(&message, "content")
        set(&message, "content_blocks", .array(items))
      }
      if let blocks = array(message, "content_blocks"), !blocks.isEmpty {
        for block in blocks {
          let type = string(block, "type")
          if type == "image" || type == "image_url" { throw Failure("Image content is not supported by this text encoder.") }
          if type == "tool_result", let nested = array(block, "content"),
            nested.contains(where: { ["image", "image_url"].contains(string($0, "type")) }) {
            throw Failure("Image content is not supported by this text encoder.")
          }
          if type == "text", let text = string(block, "text"), text.contains(imagePlaceholder) {
            throw Failure("A text block contains the image placeholder '\(imagePlaceholder)'.")
          }
        }
        if string(message, "content") == nil {
          let texts = blocks.compactMap { string($0, "type") == "text" ? (string($0, "text") ?? "") : nil }
          set(&message, "content", .string(texts.joined(separator: "\n\n")))
        }
      }
      return message
    }
  }

  // MARK: Rendering

  static func renderTools(_ tools: [JSON]) -> String {
    let block = "<\(dsml)\(callsName)>", close = "</\(dsml)\(callsName)>"
    let invoke = "<\(dsml)\(invokeName) name=\"$TOOL_NAME\">", invoke2 = "<\(dsml)\(invokeName) name=\"$TOOL_NAME2\">"
    let invokeClose = "</\(dsml)\(invokeName)>"
    let parameter = "<\(dsml)\(parameterName) name=\"$PARAMETER_NAME\" string=\"true|false\">$PARAMETER_VALUE</\(dsml)\(parameterName)>"
    return """
      ## Tools

      You have access to a set of tools to help answer the user's question. You can invoke tools by writing a "\(block)" block like the following:

      \(block)
      \(invoke)
      \(parameter)
      ...
      \(invokeClose)
      \(invoke2)
      ...
      \(invokeClose)
      \(close)

      String parameters should be specified as is and set `string="true"`. For all other types (numbers, booleans, arrays, objects), pass the value in JSON format and set `string="false"`.

      If thinking_mode is enabled (triggered by \(thinkingStart)), you MUST output your complete reasoning inside \(thinkingStart)...\(thinkingEnd) BEFORE any tool calls or final response.

      Otherwise, output directly after \(thinkingEnd) with tool calls or final response.

      ### Available Tool Schemas

      \(tools.map(toJSON).joined(separator: "\n"))

      You MUST strictly follow the above defined tool name and parameter schemas to invoke tool calls.

      """
  }

  static func renderReasoningEffort(index: Int, thinkingMode: String, effort: JSON?) throws -> String {
    var budget: Int
    switch effort {
    case nil, .null?: budget = reasoningEffortMappings["high"]!
    case .integer(let value)? where (1...100).contains(value): budget = value
    case .string(let name)? where reasoningEffortMappings[name] != nil: budget = reasoningEffortMappings[name]!
    default: throw Failure("Invalid reasoning effort for deepseek_v41: should be an integer within [1,100] or low, high, max.")
    }
    guard index == 0, thinkingMode == "thinking" else { return "" }
    return "Reasoning Effort: \(budget) (range 1-100, the higher the value, the more thorough the reasoning)\n\n"
  }

  static func lastUserIndex(_ messages: [JSON]) -> Int {
    for index in messages.indices.reversed() {
      let role = string(messages[index], "role")
      guard role == "user" || (role == "system" && index > 0) else { continue }
      if let blocks = array(messages[index], "content_blocks"), !blocks.isEmpty,
        !blocks.contains(where: { ["text", "image", "image_url"].contains(string($0, "type")) }) { continue }
      return index
    }
    return -1
  }

  static func renderMessage(index: Int, messages: [JSON], thinkingMode: String, dropThinking: Bool, reasoningEffort: JSON?) throws -> String {
    guard thinkingMode == "chat" || thinkingMode == "thinking" else { throw Failure("Invalid thinking_mode `\(thinkingMode)`") }
    let message = messages[index]
    let lastUser = lastUserIndex(messages)
    let role = string(message, "role")
    let content = string(message, "content")
    var tools: [JSON]?
    if let raw = array(message, "tools"), !raw.isEmpty { tools = try toolsFromOpenAIFormat(raw) }
    var calls: [JSON]?
    if let raw = array(message, "tool_calls"), !raw.isEmpty { calls = try toolCallsFromOpenAIFormat(raw) }
    let effortPrompt = try renderReasoningEffort(index: index, thinkingMode: thinkingMode, effort: reasoningEffort)
    var prompt = index == 0 && (!effortPrompt.isEmpty || role == "system") ? systemToken : ""
    prompt += effortPrompt

    switch role {
    case "system":
      if index > 0 { prompt += systemToken }
      prompt += content ?? ""
      if let tools { prompt += "\n\n" + renderTools(tools) }
      if truthy(get(message, "response_format")) {
        prompt += "\n\n## Response Format:\n\nYou MUST strictly adhere to the following schema to reply:\n" + toJSON(get(message, "response_format")!)
      }
    case "user":
      prompt += userToken
      if let blocks = array(message, "content_blocks"), !blocks.isEmpty {
        var parts: [String] = []
        for block in blocks {
          switch string(block, "type") {
          case "text": parts.append(string(block, "text") ?? "")
          case "tool_result":
            var result = ""
            switch get(block, "content") {
            case .array(let items)?:
              result = items.map { string($0, "type") == "text" ? (string($0, "text") ?? "") : "[Unsupported \(string($0, "type") ?? "None")]" }.joined(separator: "\n\n")
            case .string(let text)?: result = text
            case let other?: result = isNull(other) ? "None" : toJSON(other)
            case nil: result = ""
            }
            parts.append("<tool_result>\(result)</tool_result>")
          default: parts.append("[Unsupported \(string(block, "type") ?? "None")]")
          }
        }
        prompt += parts.joined(separator: "\n\n")
      } else {
        prompt += content ?? ""
      }
    case "latest_reminder":
      prompt += latestReminderToken + (content ?? "")
    case "tool":
      throw Failure("deepseek_v41 merges tool messages into user turns; preprocess with mergeToolMessages.")
    case "assistant":
      var toolCalls = ""
      if let calls {
        let rendered = try calls.map { call -> String in
          let name = try toolNameForEncoding(call)
          return "<\(dsml)\(invokeName) name=\"\(name)\">\n\(encodeArguments(call))\n</\(dsml)\(invokeName)>"
        }
        toolCalls = "\n\n<\(dsml)\(callsName)>\n" + rendered.joined(separator: "\n") + "\n</\(dsml)\(callsName)>"
      }
      var thinking = ""
      let previousHasTask = index > 0 && truthy(get(messages[index - 1], "task"))
      if thinkingMode == "thinking", !previousHasTask, !dropThinking || index > lastUser {
        thinking = (string(message, "reasoning_content") ?? "") + thinkingEnd
      }
      prompt += thinking + (content ?? "") + toolCalls
      if !isTrue(get(message, "wo_eos")) { prompt += eos }
    default:
      throw Failure("Unknown role: \(role ?? "None")")
    }

    if index + 1 < messages.count, !["assistant", "latest_reminder"].contains(string(messages[index + 1], "role")) { return prompt }
    if truthy(get(message, "task")) {
      guard let task = string(message, "task"), let token = taskTokens[task] else { throw Failure("Invalid task: \(string(message, "task") ?? "")") }
      if task != "action" {
        prompt += token
      } else {
        prompt += assistantToken + (thinkingMode != "thinking" ? thinkingEnd : thinkingStart) + token
      }
    } else if role == "user" || (role == "system" && index > 0) {
      prompt += assistantToken
      if !dropThinking && thinkingMode == "thinking" { prompt += thinkingStart }
      else if dropThinking && thinkingMode == "thinking" && index >= lastUser { prompt += thinkingStart }
      else { prompt += thinkingEnd }
    }
    return prompt
  }

  private static func dropThinkingMessages(_ messages: [JSON]) -> [JSON] {
    let lastUser = lastUserIndex(messages)
    let keep: Set<String> = ["user", "system", "tool", "latest_reminder", "direct_search_results"]
    var out: [JSON] = []
    for (index, message) in messages.enumerated() {
      let role = string(message, "role") ?? ""
      if keep.contains(role) || index >= lastUser {
        out.append(message)
      } else if role == "assistant" {
        var copy = message
        _ = remove(&copy, "reasoning_content")
        out.append(copy)
      }
    }
    return out
  }

  /// The prompt for `messages` (OpenAI-style objects; `tools` on the first message as in the reference loader).
  static func encode(messages: [JSON], thinkingMode: String, context: [JSON] = [], dropThinking: Bool = true,
    addBOS: Bool = true, reasoningEffort: JSON? = nil) throws -> String {
    let mergedContext = mergeToolMessages(try normalized(context))
    let merged = Array(sortToolResultsByCallOrder(mergedContext + mergeToolMessages(try normalized(messages))).dropFirst(mergedContext.count))

    var full = mergedContext + merged
    let effectiveDrop = full.contains(where: { truthy(get($0, "tools")) }) ? false : dropThinking
    var render = merged.count
    var contextLength = mergedContext.count
    if thinkingMode == "thinking" && effectiveDrop {
      full = dropThinkingMessages(full)
      render = full.count - dropThinkingMessages(mergedContext).count
      contextLength = full.count - render
    }
    var prompt = addBOS && mergedContext.isEmpty ? bos : ""
    for offset in 0..<render {
      prompt += try renderMessage(index: offset + contextLength, messages: full, thinkingMode: thinkingMode,
        dropThinking: effectiveDrop, reasoningEffort: reasoningEffort)
    }
    return prompt
  }

  // MARK: Parsing a completion

  struct ParsedMessage: Equatable {
    var content: String
    var reasoningContent: String
    var toolCalls: [ToolCall]
  }

  private static func readUntil(_ stops: [String], in text: String, from index: String.Index) -> (String.Index, String, String?) {
    var best: (Range<String.Index>, String)?
    for stop in stops {
      if let range = text.range(of: stop, range: index..<text.endIndex), best == nil || range.lowerBound < best!.0.lowerBound {
        best = (range, stop)
      }
    }
    guard let (range, stop) = best else { return (text.endIndex, String(text[index...]), nil) }
    return (range.upperBound, String(text[index..<range.lowerBound]), stop)
  }

  static func parseToolCalls(_ text: String, from start: String.Index) throws -> (String.Index, String?, [ToolCall]) {
    var index = start
    var calls: [ToolCall] = []
    var stop: String?
    let callsEnd = "</\(dsml)\(callsName)>", invokeStart = "<\(dsml)\(invokeName)", invokeEnd = "</\(dsml)\(invokeName)"
    let parameterStart = "<\(dsml)\(parameterName)", parameterEnd = "/\(dsml)\(parameterName)"
    while index < text.endIndex {
      var lead: String
      (index, lead, stop) = readUntil([invokeStart, callsEnd], in: text, from: index)
      guard lead == ">\n" else { throw Failure("Tool call format error: expected '>\\n' but got '\(lead)'") }
      if stop == callsEnd { break }
      guard stop != nil else { throw Failure("Missing special token in tool calls") }
      var header: String
      (index, header, stop) = readUntil([parameterStart, invokeEnd], in: text, from: index)
      let trimmed = header.drop(while: { $0.isWhitespace })
      guard trimmed.hasPrefix("name=\""), trimmed.hasSuffix("\">\n"), trimmed.count >= "name=\"\">\n".count else {
        throw Failure("Tool name format error: '\(header)'")
      }
      let name = String(trimmed.dropFirst(6).dropLast(3))
      var arguments: [(String, String, Bool)] = []
      while stop == parameterStart {
        var body: String
        (index, body, stop) = readUntil([parameterEnd], in: text, from: index)
        guard body.hasPrefix(" name=\""), body.hasSuffix("<"), let split = body.range(of: "\" string=\"") else {
          throw Failure("Parameter format error: '\(body)'")
        }
        let key = String(body[body.index(body.startIndex, offsetBy: 7)..<split.lowerBound])
        var rest = body[split.upperBound...]
        let isString: Bool
        if rest.hasPrefix("true\">") { isString = true; rest = rest.dropFirst(6) }
        else if rest.hasPrefix("false\">") { isString = false; rest = rest.dropFirst(7) }
        else { throw Failure("Parameter format error: '\(body)'") }
        guard !arguments.contains(where: { $0.0 == key }) else { throw Failure("Duplicate parameter name: '\(key)'") }
        arguments.append((key, String(rest.dropLast()), isString))
        var tail: String
        (index, tail, stop) = readUntil([parameterStart, invokeEnd], in: text, from: index)
        guard tail == ">\n" else { throw Failure("Parameter format error: expected '>\\n' but got '\(tail)'") }
      }
      let json = "{" + arguments.map { quote($0.0) + ": " + ($0.2 ? quote($0.1) : $0.1) }.joined(separator: ", ") + "}"
      let (namespace, bare) = try splitToolName(name)
      calls.append(ToolCall(namespace: namespace, name: bare, arguments: json))
    }
    return (index, stop, calls)
  }

  /// Splits a completion into reasoning, text and tool calls. Throws on any text the format does not allow.
  static func parseCompletion(_ text: String, thinkingMode: String) throws -> ParsedMessage {
    var index = text.startIndex
    var stop: String?
    var reasoning = "", summary = ""
    var calls: [ToolCall] = []
    let callsStart = "\n\n<\(dsml)\(callsName)"
    if thinkingMode == "thinking" {
      (index, reasoning, stop) = readUntil([thinkingEnd, callsStart], in: text, from: index)
      guard stop == thinkingEnd else { throw Failure("Invalid thinking format: missing </think>") }
    }
    (index, summary, stop) = readUntil([eos, callsStart], in: text, from: index)
    let calling = stop == callsStart
    if !calling { guard stop == eos else { throw Failure("Invalid format: missing EOS token") } }
    if calling {
      (index, stop, calls) = try parseToolCalls(text, from: index)
      var rest: String
      (index, rest, stop) = readUntil([eos], in: text, from: index)
      guard rest.isEmpty else { throw Failure("Unexpected content after tool calls") }
    }
    guard index == text.endIndex, stop == eos || stop == nil else { throw Failure("Unexpected content at end") }
    for token in [bos, eos, thinkingStart, thinkingEnd, dsml] where summary.contains(token) || reasoning.contains(token) {
      throw Failure("Unexpected special token '\(token)' in content")
    }
    return ParsedMessage(content: summary, reasoningContent: reasoning, toolCalls: calls)
  }
}
