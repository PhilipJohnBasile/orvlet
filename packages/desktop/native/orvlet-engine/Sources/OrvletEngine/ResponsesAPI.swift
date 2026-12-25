// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation

/// OpenAI's Responses API (specs/orvlet-engine-runtime-parity.md, "OpenAI Responses API").
/// A request is translated to the Chat Completions shape and validated by `LocalAPIRequest`, so limits,
/// sampling, presets, tools and structured output are those of `/v1/chat/completions`. Stored responses
/// live in the engine process's memory only (`ResponseStore`); server-side conversations are refused.
struct ResponsesAPI {
  static let routes = ["/v1/responses"]
  /// Monitor routes for one stored response; the id itself is never recorded.
  static let responseRoute = "/v1/responses/{id}"
  static let inputItemsRoute = "/v1/responses/{id}/input_items"
  static let cancelRoute = "/v1/responses/{id}/cancel"
  static let allowedFields: Set<String> = [
    "model", "input", "instructions", "tools", "tool_choice", "parallel_tool_calls", "max_output_tokens", "temperature",
    "top_p", "text", "stream", "store", "metadata", "user", "truncation", "reasoning", "include", "service_tier",
    "prompt_cache_key", "priority", "dry_multiplier", "dry_base", "dry_allowed_length", "dry_penalty_last_n", "dry_sequence_breakers",
    "ttl", "client_metadata",
  ]

  let responder: any LocalModelResponding
  var store: ResponseStore? = nil
  /// Durable background responses (BackgroundResponses.swift); nil without a state directory.
  var backgroundStore: BackgroundResponseStore? = nil
  var backgroundTasks: BackgroundTaskRegistry? = nil
  /// False when the request carried `X-Orvlet-Model-Load: never` (forwarded by the LAN or key
  /// gateway): the response uses a loaded model only, never loads or replaces one.
  var allowsModelLoad = true
  /// The request's headers (the key gateway's `X-Orvlet-Api-Key-Id`), the key table and the broker
  /// MCP tools through the API use (specs/engine-api-mcp-tools.md).
  var headers: [String: String] = [:]
  var keyTable: EngineKeyTable? = nil
  var toolBroker: EngineAPIToolBroker? = nil

  /// The key gateway's shape for a stored-response path (`/v1/responses/{id}`, `…/input_items`,
  /// `…/cancel`) with a well-formed id, or nil.
  static func gatewayPattern(_ path: String) -> String? {
    guard let route = route(for: path), [responseRoute, inputItemsRoute, cancelRoute].contains(route),
      responseID(in: path) != nil else { return nil }
    return route
  }

  static func route(for path: String) -> String? {
    if let route = routes.first(where: { path == $0 || path == $0 + "/" }) { return route }
    if path == compactRoute || path == compactRoute + "/" { return compactRoute }
    let parts = path.split(separator: "/", omittingEmptySubsequences: false)
    // "", "v1", "responses", id[, "input_items"]
    guard parts.count >= 4, parts[1] == "v1", parts[2] == "responses", !parts[3].isEmpty else { return nil }
    if parts.count == 4 || (parts.count == 5 && parts[4].isEmpty) { return responseRoute }
    if parts[4] == "input_items", parts.count == 5 || (parts.count == 6 && parts[5].isEmpty) { return inputItemsRoute }
    if parts[4] == "cancel", parts.count == 5 || (parts.count == 6 && parts[5].isEmpty) { return cancelRoute }
    return nil
  }

  /// The id a stored-response path names (`resp_` and 24 hexadecimal characters), or nil.
  static func responseID(in path: String) -> String? {
    let parts = path.split(separator: "/", omittingEmptySubsequences: false)
    guard parts.count >= 4 else { return nil }
    let id = String(parts[3])
    return validID(id) ? id : nil
  }

  static func validID(_ id: String) -> Bool {
    guard id.hasPrefix("resp_") else { return false }
    let hex = id.dropFirst(5)
    return hex.count == 24 && hex.utf8.allSatisfy { (48...57).contains($0) || (97...102).contains($0) }
  }

  static func invalid(_ message: String) -> LocalAPIInputError { .invalid(message) }

  /// What a flat tool name in the model's view maps back to, so a call is answered in the shape the
  /// client declared (specs/orvlet-engine-runtime-parity.md, "Custom and namespaced tools"). A plain
  /// function tool needs no binding: its call is a plain `function_call` under the flat name.
  struct ResponsesToolBinding {
    /// The tool was declared `custom` (freeform, Codex `apply_patch`): its call is a
    /// `custom_tool_call` whose `input` is the raw text, not a JSON `arguments` string.
    var custom = false
    /// The namespace the flat name carried, echoed on a namespaced call.
    var namespace: String? = nil
    /// The declared name inside the namespace (or the custom tool's own name).
    var name: String? = nil
  }

  /// A translated request: the Chat Completions body, whether it streams, the settings the answer
  /// echoes, the conversation without `instructions` (a continuation's history, then this input), the
  /// input items in the Responses item shape, and whether to store the answer.
  struct Translation {
    var body: [String: Any]
    var stream: Bool
    var echo: [String: Any]
    var conversation: [[String: Any]]
    var inputItems: [[String: Any]]
    var store: Bool
    /// `background: true`: run detached and durably (BackgroundResponses.swift).
    var background = false
    /// `tools` entries of type `mcp` (specs/engine-api-mcp-tools.md).
    var mcpServers: [APIMCPServer] = []
    var toolBindings: [String: ResponsesToolBinding] = [:]
    /// `include: ["reasoning.encrypted_content"]`: each reasoning item carries the sealed carrier (row 2207).
    var encryptedReasoning = false
  }

  /// The Chat Completions body a Responses request becomes. `previous` is the stored conversation a
  /// `previous_response_id` names; without it, `previous_response_id` is refused (the token counter).
  static func translate(_ object: [String: Any], previous: [[String: Any]]? = nil) throws -> Translation {
    var background = false
    for key in object.keys.sorted() where !allowedFields.contains(key) && !(object[key] is NSNull) {
      switch key {
      case "previous_response_id" where previous != nil:
        guard let id = object[key] as? String, validID(id) else { throw invalid("previous_response_id must be a response id (resp_…).") }
      case "previous_response_id":
        throw invalid("previous_response_id is not supported here; the count is of the body sent.")
      case "conversation":
        throw invalid("conversation is not supported by the Orvlet Engine. Use previous_response_id or send the whole conversation in input.")
      case "background":
        guard let flag = object[key] as? NSNumber, CFGetTypeID(flag) == CFBooleanGetTypeID() else {
          throw invalid("background must be a boolean.")
        }
        background = flag.boolValue
      default:
        throw invalid("The Responses field '\(key)' is not supported by the Orvlet Engine; it is refused rather than ignored.")
      }
    }
    var body: [String: Any] = ["stream": false]
    var echo: [String: Any] = [:]
    if let model = object["model"], !(model is NSNull) {
      guard let name = model as? String, !name.isEmpty else { throw invalid("model must be a string.") }
      body["model"] = name
    }
    var messages: [[String: Any]] = []
    if let instructions = present(object["instructions"]) {
      guard let text = instructions as? String else { throw invalid("instructions must be a string.") }
      messages.append(["role": "system", "content": text])
      echo["instructions"] = text
    }
    let input = try inputMessages(object["input"])
    let conversation = (previous ?? []) + input
    messages += conversation
    body["messages"] = messages
    if let previousID = present(object["previous_response_id"]) { echo["previous_response_id"] = previousID }
    var mcpServers: [APIMCPServer] = []
    var toolBindings: [String: ResponsesToolBinding] = [:]
    if let tools = present(object["tools"]) {
      guard let list = tools as? [[String: Any]] else { throw invalid("tools must be a list of function tools.") }
      let expanded = try expandTools(list)
      toolBindings = expanded.bindings
      let split = try APIMCPTools.responsesServers(expanded.tools)
      mcpServers = split.servers
      body["tools"] = try split.functions.map(functionTool)
      echo["tools"] = list
    } else { echo["tools"] = [] as [Any] }
    if let choice = present(object["tool_choice"]) {
      if let name = choice as? String {
        guard ["auto", "none", "required"].contains(name) else { throw invalid("tool_choice must be auto, none, required or a function.") }
        body["tool_choice"] = name
      } else if let item = choice as? [String: Any], item["type"] as? String == "function", let name = item["name"] as? String,
        Set(item.keys).isSubset(of: ["type", "name", "namespace"]) {
        body["tool_choice"] = ["type": "function", "function": ["name": flatName(namespace: item["namespace"] as? String, name: name)]]
      } else if let item = choice as? [String: Any], item["type"] as? String == "custom", let name = item["name"] as? String,
        Set(item.keys).isSubset(of: ["type", "name"]), toolBindings[name]?.custom == true {
        body["tool_choice"] = ["type": "function", "function": ["name": name]]
      } else { throw invalid("tool_choice must be auto, none, required or {\"type\": \"function\", \"name\": …}.") }
      echo["tool_choice"] = choice
    } else { echo["tool_choice"] = "auto" }
    if let parallel = present(object["parallel_tool_calls"]) { body["parallel_tool_calls"] = parallel }
    echo["parallel_tool_calls"] = present(object["parallel_tool_calls"]) ?? true
    if let limit = present(object["max_output_tokens"]) { body["max_tokens"] = limit; echo["max_output_tokens"] = limit }
    for key in ["temperature", "top_p"] { if let value = present(object[key]) { body[key] = value; echo[key] = value } }
    // DRY sampling (an engine extension, as on llama.cpp's server).
    for key in ["dry_multiplier", "dry_base", "dry_allowed_length", "dry_penalty_last_n", "dry_sequence_breakers", "ttl"] {
      if let value = present(object[key]) { body[key] = value }
    }
    echo["text"] = ["format": ["type": "text"]]
    if let text = present(object["text"]) {
      guard let settings = text as? [String: Any], Set(settings.keys).isSubset(of: ["format", "verbosity"]) else {
        throw invalid("text supports only format.")
      }
      if let verbosity = present(settings["verbosity"]), verbosity as? String != "medium" {
        throw invalid("text.verbosity is not supported by the Orvlet Engine; it is refused rather than ignored.")
      }
      if let format = present(settings["format"]) {
        body["response_format"] = try responseFormat(format)
        echo["text"] = ["format": format]
      }
    }
    var encryptedReasoning = false
    if let reasoning = present(object["reasoning"]) {
      guard let settings = reasoning as? [String: Any], Set(settings.keys).isSubset(of: ["effort", "summary"]) else {
        throw invalid("reasoning supports only effort and summary.")
      }
      if let effort = try LocalAPIRequest.normalizedReasoningEffort(settings["effort"], fieldName: "reasoning.effort") {
        if effort != "none" {
          body["reasoning_effort"] = effort
          body["chat_template_kwargs"] = ["enable_thinking": true]
          // MLX templates do not render an effort level; a cap keeps the answer inside the window and
          // the finished turn cacheable. Models with a native effort keep their own behavior.
          if let budget = ["minimal": 256, "low": 512, "medium": 1024, "high": 2048][effort] {
            body["thinking_budget"] = budget
          }
        }
        echo["reasoning"] = ["effort": effort, "summary": NSNull()]
      }
      if let summary = present(settings["summary"]) {
        guard let summary = summary as? String, ["auto", "concise", "detailed"].contains(summary) else {
          throw invalid("reasoning.summary must be auto, concise or detailed.")
        }
        var echoed = (echo["reasoning"] as? [String: Any]) ?? ["effort": NSNull()]
        echoed["summary"] = summary
        echo["reasoning"] = echoed
      }
    }
    if let truncation = present(object["truncation"]), truncation as? String != "disabled" {
      throw invalid("truncation must be disabled: the Orvlet Engine never drops conversation turns.")
    }
    // `include` asks for reasoning items with an encrypted carrier (row 2207); every other include
    // value is refused rather than ignored.
    if let include = present(object["include"]) {
      guard let list = include as? [Any], list.allSatisfy({ ["reasoning.encrypted_content", "reasoning.summary"].contains($0 as? String ?? "") }) else {
        throw invalid("include supports only reasoning.encrypted_content and reasoning.summary.")
      }
      encryptedReasoning = list.contains { $0 as? String == "reasoning.encrypted_content" }
    }
    if let tier = present(object["service_tier"]), !["auto", "default"].contains(tier as? String ?? "") {
      throw invalid("service_tier must be auto or default.")
    }
    // Stored unless the request says store: false, as in OpenAI's API.
    var store = true
    if let value = present(object["store"]) {
      guard let flag = value as? NSNumber, CFGetTypeID(flag) == CFBooleanGetTypeID() else { throw invalid("store must be a boolean.") }
      store = flag.boolValue
    }
    if let key = present(object["prompt_cache_key"]) {
      guard let key = key as? String, PromptCachePartition.validValue(key) else {
        throw invalid("prompt_cache_key must be a string of 1–256 bytes without control characters.")
      }
      body["prompt_cache_key"] = key
    }
    if let metadata = present(object["metadata"]) {
      guard let values = metadata as? [String: Any], values.count <= 16, values.values.allSatisfy({ $0 is String }) else {
        throw invalid("metadata must be an object of at most 16 strings.")
      }
      echo["metadata"] = values
    } else { echo["metadata"] = [String: Any]() }
    // Client identification (Codex sends its session, turn and installation ids). It has no effect on
    // the answer and is never echoed, stored or logged.
    if let clientMetadata = present(object["client_metadata"]) {
      guard let values = clientMetadata as? [String: Any], values.count <= 32, values.values.allSatisfy({ $0 is String }) else {
        throw invalid("client_metadata must be an object of at most 32 strings.")
      }
    }
    if let user = present(object["user"]) {
      guard user is String else { throw invalid("user must be a string.") }
      echo["user"] = user
    }
    let stream: Bool
    if let value = present(object["stream"]) {
      guard let flag = value as? NSNumber, CFGetTypeID(flag) == CFBooleanGetTypeID() else { throw invalid("stream must be a boolean.") }
      stream = flag.boolValue
    } else { stream = false }
    if background {
      guard !stream else {
        throw invalid("A background response is not streamed on this connection; poll GET /v1/responses/{id}, or resume its events with GET /v1/responses/{id}?stream=true.")
      }
      guard store else { throw invalid("A background response must be stored: send store: true (or omit store) with background: true.") }
    }
    return Translation(body: body, stream: stream, echo: echo, conversation: conversation,
      inputItems: try inputItems(object["input"]), store: store, background: background, mcpServers: mcpServers,
      toolBindings: toolBindings, encryptedReasoning: encryptedReasoning)
  }

  /// `input` as Responses items, each with an id (a sent id is kept).
  static func inputItems(_ value: Any?) throws -> [[String: Any]] {
    if let text = value as? String {
      return [["type": "message", "id": "msg_" + randomID(), "role": "user", "status": "completed",
        "content": [["type": "input_text", "text": text]]]]
    }
    guard let items = value as? [[String: Any]] else { throw invalid("input must be a string or a non-empty list of items.") }
    return items.map { item in
      var copy = item
      let type = item["type"] as? String ?? "message"
      copy["type"] = type
      if let text = item["content"] as? String, type == "message" {
        copy["content"] = [["type": (item["role"] as? String) == "assistant" ? "output_text" : "input_text", "text": text]]
      }
      if (copy["id"] as? String)?.isEmpty != false {
        copy["id"] = (type == "function_call" ? "fc_" : type == "custom_tool_call" ? "ctc_" : type == "function_call_output" ? "fco_"
          : type == "reasoning" ? "rs_" : "msg_") + randomID()
      }
      return copy
    }
  }

  private static func present(_ value: Any?) -> Any? { value is NSNull ? nil : value }

  private static func functionTool(_ tool: [String: Any]) throws -> [String: Any] {
    guard tool["type"] as? String == "function" else {
      throw invalid("Only function tools are supported; built-in tools such as \(tool["type"] as? String ?? "this one") are not.")
    }
    guard Set(tool.keys).isSubset(of: ["type", "name", "description", "parameters", "strict"]), let name = tool["name"] as? String else {
      throw invalid("A function tool needs a name, and supports description, parameters and strict.")
    }
    var function: [String: Any] = ["name": name]
    for key in ["description", "parameters", "strict"] { if let value = present(tool[key]) { function[key] = value } }
    return ["type": "function", "function": function]
  }

  /// The name the model sees for a namespaced tool: the namespace and the declared name joined by
  /// `__`, with no extra separator when the namespace already ends in `_` or `-` (so an MCP label
  /// such as `mcp__node_repl` stays the prefix the Codex engine would build). The result must still
  /// be a valid flat tool name, which the flattened-name uniqueness check enforces.
  static func flatName(namespace: String?, name: String) -> String {
    guard let namespace, !namespace.isEmpty else { return name }
    let joined = (namespace.hasSuffix("_") || namespace.hasSuffix("-")) ? namespace + name : namespace + "__" + name
    return joined
  }

  /// `tools` as the flat function tools the model is offered, plus the bindings that let a returned
  /// call be answered in the client's declared shape. A `custom` tool becomes a function with one
  /// required string field `input` (its `format` grammar is accepted and ignored: the model is asked,
  /// not constrained); a `namespace` tool's functions are flattened under `flatName`. Function and
  /// MCP tools pass through untouched so `APIMCPTools.responsesServers` keeps owning them.
  private static func expandTools(_ list: [[String: Any]]) throws -> (tools: [[String: Any]], bindings: [String: ResponsesToolBinding]) {
    var tools: [[String: Any]] = []
    var bindings: [String: ResponsesToolBinding] = [:]
    var seen = Set<String>()
    func claim(_ flat: String, _ binding: ResponsesToolBinding) throws {
      guard LocalAPIRequest.validName(flat) else {
        throw invalid("A flattened tool name must be 1–64 ASCII letters, digits, underscores or hyphens: '\(flat)'.")
      }
      guard seen.insert(flat).inserted else { throw invalid("Tool names must be unique once flattened: '\(flat)' is declared twice.") }
      bindings[flat] = binding
    }
    for tool in list {
      switch tool["type"] as? String {
      case "custom":
        guard Set(tool.keys).isSubset(of: ["type", "name", "description", "format"]), let name = tool["name"] as? String else {
          throw invalid("A custom tool needs a name, and supports description and format.")
        }
        try claim(name, ResponsesToolBinding(custom: true, namespace: nil, name: name))
        var description = tool["description"] as? String ?? ""
        if !description.isEmpty { description += " " }
        description += "Put the complete raw text of the call in the input field."
        if let format = present(tool["format"]) {
          description += try grammarDescription(format)
        }
        tools.append(["type": "function", "name": name, "description": description,
          "parameters": ["type": "object", "properties": ["input": ["type": "string", "description": "The complete raw text."]],
            "required": ["input"]]])
      case "namespace":
        guard Set(tool.keys).isSubset(of: ["type", "name", "description", "tools"]), let name = tool["name"] as? String,
          let nested = tool["tools"] as? [[String: Any]], !nested.isEmpty else {
          throw invalid("A namespace tool needs a name and a non-empty tools list of function tools.")
        }
        for entry in nested {
          guard entry["type"] as? String == "function", let declared = entry["name"] as? String else {
            throw invalid("A namespace tool holds only function tools.")
          }
          let flat = flatName(namespace: name, name: declared)
          try claim(flat, ResponsesToolBinding(custom: false, namespace: name, name: declared))
          var function = entry
          function["name"] = flat
          tools.append(function)
        }
      default:
        // A plain function still claims its name so a flattened tool cannot silently shadow it.
        if let name = tool["name"] as? String, seen.contains(name) {
          throw invalid("Tool names must be unique once flattened: '\(name)' is declared twice.")
        }
        if let name = tool["name"] as? String { seen.insert(name) }
        tools.append(tool)
      }
    }
    return (tools, bindings)
  }

  /// A custom tool's `format` as text in its description: the grammar (syntax and definition) is
  /// described to the model, never enforced (row 2535, specs/orvlet-engine-runtime-parity.md). Only
  /// `{type: "text"}` and `{type: "grammar", syntax, definition}` are accepted.
  private static func grammarDescription(_ format: Any) throws -> String {
    guard let object = format as? [String: Any], let type = object["type"] as? String else {
      throw invalid("A custom tool's format must be an object with a type.")
    }
    switch type {
    case "text":
      guard object.count == 1 else { throw invalid("A text format takes no other fields.") }
      return ""
    case "grammar":
      guard Set(object.keys).isSubset(of: ["type", "syntax", "definition"]),
        let syntax = object["syntax"] as? String, !syntax.isEmpty,
        let definition = object["definition"] as? String, !definition.isEmpty else {
        throw invalid("A grammar format needs a syntax and a definition.")
      }
      return "\nFollow this \(syntax) grammar for the raw text (it is described, not enforced):\n\(definition)"
    default:
      throw invalid("A custom tool's format type must be text or grammar.")
    }
  }

  private static func responseFormat(_ format: Any) throws -> [String: Any] {
    guard let format = format as? [String: Any], let type = format["type"] as? String else {
      throw invalid("text.format must be an object with a type.")
    }
    switch type {
    case "text": guard format.count == 1 else { throw invalid("text.format text takes no other fields.") }; return ["type": "text"]
    case "json_object": guard format.count == 1 else { throw invalid("text.format json_object takes no other fields.") }; return ["type": "json_object"]
    case "json_schema":
      guard Set(format.keys).isSubset(of: ["type", "name", "schema", "strict", "description"]), let schema = present(format["schema"]) else {
        throw invalid("text.format json_schema needs a schema (and supports name, strict and description).")
      }
      var definition: [String: Any] = ["name": format["name"] as? String ?? "response", "schema": schema]
      if let strict = present(format["strict"]) { definition["strict"] = strict }
      if let description = present(format["description"]) { definition["description"] = description }
      return ["type": "json_schema", "json_schema": definition]
    default: throw invalid("text.format type must be text, json_object or json_schema.")
    }
  }

  /// `input` as Chat Completions messages. Consecutive function calls join the assistant turn before
  /// them, as one assistant message with tool calls.
  static func inputMessages(_ value: Any?) throws -> [[String: Any]] {
    if let text = value as? String { return [["role": "user", "content": text]] }
    guard let items = value as? [[String: Any]], !items.isEmpty else {
      throw invalid("input must be a string or a non-empty list of items.")
    }
    var messages: [[String: Any]] = []
    var pendingReasoning = ""
    func attachReasoning() {
      guard !pendingReasoning.isEmpty, var last = messages.last, last["role"] as? String == "assistant" else { return }
      last["reasoning_content"] = pendingReasoning
      messages[messages.count - 1] = last
      pendingReasoning = ""
    }
    for item in items {
      let type = item["type"] as? String ?? (item["role"] != nil ? "message" : "")
      switch type {
      case "message":
        for key in item.keys where !["type", "role", "content", "id", "status"].contains(key) {
          throw invalid("The message field '\(key)' is not supported.")
        }
        guard let role = item["role"] as? String, ["user", "assistant", "system", "developer"].contains(role) else {
          throw invalid("A message role must be user, assistant, system or developer.")
        }
        var message: [String: Any] = ["role": role == "developer" ? "system" : role,
          "content": role == "user" ? try richContent(item["content"]) : try text(item["content"])]
        if role == "assistant", !pendingReasoning.isEmpty {
          message["reasoning_content"] = pendingReasoning
          pendingReasoning = ""
        }
        messages.append(message)
      case "reasoning":
        // A reasoning item resent by the client (row 2207). This process's encrypted carrier renders
        // the same reasoning again; a summary text is the visible fallback.
        guard Set(item.keys).isSubset(of: ["type", "id", "summary", "encrypted_content", "status"]) else {
          throw invalid("A reasoning item supports id, summary, encrypted_content and status.")
        }
        if let carrier = item["encrypted_content"] as? String, let text = EngineThinkingSignature.openRedacted(carrier) {
          pendingReasoning = text
        } else if let summary = item["summary"] as? [[String: Any]] {
          pendingReasoning = summary.compactMap { $0["text"] as? String }.joined(separator: "\n")
        }
      case "custom_tool_call":
        try appendCall(&messages, try historyCall(item))
        attachReasoning()
      case "custom_tool_call_output":
        guard let callID = item["call_id"] as? String, Set(item.keys).isSubset(of: ["type", "call_id", "output", "id", "status"]) else {
          throw invalid("A custom_tool_call_output item needs call_id and output.")
        }
        messages.append(["role": "tool", "tool_call_id": callID, "content": try richContent(item["output"])])
      case "function_call":
        if item["namespace"] != nil { try appendCall(&messages, try historyCall(item)); attachReasoning(); continue }
        guard let callID = item["call_id"] as? String, let name = item["name"] as? String, let arguments = item["arguments"] as? String,
          Set(item.keys).isSubset(of: ["type", "call_id", "name", "arguments", "id", "status"]) else {
          throw invalid("A function_call item needs call_id, name and arguments (a JSON string).")
        }
        let call: [String: Any] = ["id": callID, "type": "function", "function": ["name": name, "arguments": arguments]]
        if var last = messages.last, last["role"] as? String == "assistant" {
          last["tool_calls"] = (last["tool_calls"] as? [[String: Any]] ?? []) + [call]
          messages[messages.count - 1] = last
        } else {
          messages.append(["role": "assistant", "content": "", "tool_calls": [call]])
        }
        attachReasoning()
      case "function_call_output":
        guard let callID = item["call_id"] as? String, Set(item.keys).isSubset(of: ["type", "call_id", "output", "id", "status"]) else {
          throw invalid("A function_call_output item needs call_id and output.")
        }
        messages.append(["role": "tool", "tool_call_id": callID, "content": try richContent(item["output"])])
      default:
        throw invalid("The input item type '\(type)' is not supported; only messages, reasoning, function calls and their outputs are. Media is refused rather than dropped.")
      }
    }
    return messages
  }

  private static func appendCall(_ messages: inout [[String: Any]], _ call: [String: Any]) throws {
    if var last = messages.last, last["role"] as? String == "assistant" {
      last["tool_calls"] = (last["tool_calls"] as? [[String: Any]] ?? []) + [call]
      messages[messages.count - 1] = last
    } else {
      messages.append(["role": "assistant", "content": "", "tool_calls": [call]])
    }
  }

  /// A history `custom_tool_call` or namespaced `function_call` item as the flat assistant tool call
  /// the model knows: a custom call's raw `input` is wrapped back into the `{"input": …}` arguments
  /// its single-field function schema expects; a namespaced call is flattened under `flatName`.
  private static func historyCall(_ item: [String: Any]) throws -> [String: Any] {
    guard let callID = item["call_id"] as? String, let name = item["name"] as? String else {
      throw invalid("A \(item["type"] as? String ?? "tool call") item needs call_id and name.")
    }
    if item["type"] as? String == "custom_tool_call" {
      guard Set(item.keys).isSubset(of: ["type", "call_id", "name", "namespace", "input", "id", "status"]),
        let input = item["input"] as? String else {
        throw invalid("A custom_tool_call item needs call_id, name and input (the raw text).")
      }
      let data = try JSONSerialization.data(withJSONObject: ["input": input])
      return ["id": callID, "type": "function", "function": ["name": name, "arguments": String(decoding: data, as: UTF8.self)]]
    }
    guard Set(item.keys).isSubset(of: ["type", "call_id", "name", "namespace", "arguments", "id", "status"]),
      let arguments = item["arguments"] as? String else {
      throw invalid("A function_call item needs call_id, name, namespace and arguments (a JSON string).")
    }
    return ["id": callID, "type": "function",
      "function": ["name": flatName(namespace: item["namespace"] as? String, name: name), "arguments": arguments]]
  }

  /// Content that may carry images (a user message or a tool output, row 2263): a string, or text
  /// and `input_image` parts translated to the OpenAI chat shapes `text` and `image_url` that the
  /// image parser already understands (specs/orvlet-engine-vision.md). Text-only content collapses
  /// back to a plain string; only content that carries an image stays in the parts form. Nothing
  /// else is accepted, so files and other media are refused rather than dropped.
  private static func richContent(_ value: Any?) throws -> Any {
    if let text = value as? String { return text }
    guard let parts = value as? [[String: Any]], !parts.isEmpty else {
      throw invalid("Content must be a string or a list of input_text and input_image parts.")
    }
    var output: [[String: Any]] = []
    var text = ""
    var sawImage = false
    for part in parts {
      switch part["type"] as? String {
      case "input_text", "output_text", "text":
        guard let value = part["text"] as? String else { throw invalid("A text part needs a text string.") }
        text += value
        output.append(["type": "text", "text": value])
      case "input_image":
        guard let url = part["image_url"] as? String else {
          throw invalid("An input_image part needs an image_url (a data URL; the engine never fetches remote images).")
        }
        sawImage = true
        var image: [String: Any] = ["url": url]
        if let detail = part["detail"] { image["detail"] = detail }
        output.append(["type": "image_url", "image_url": image])
      default:
        throw invalid("Only text and input_image content is supported; other media is refused rather than dropped.")
      }
    }
    return sawImage ? output : text
  }

  /// The raw text a `custom` tool call carries: the `input` field of its `{"input": …}` arguments.
  /// Unparsable arguments (the in-progress empty string) come back verbatim.
  private static func customInput(_ arguments: String) -> String {
    guard let data = arguments.data(using: .utf8),
      let object = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any],
      let input = object["input"] as? String else { return arguments }
    return input
  }

  /// One output item for a tool call, in the shape the client declared: a `custom_tool_call` with
  /// raw `input` for a custom tool, a `function_call` carrying `namespace` and the declared name for
  /// a namespaced tool, a plain `function_call` otherwise (specs/orvlet-engine-runtime-parity.md).
  static func callItem(_ call: LocalToolCall, id: String, status: String, arguments: String? = nil,
    bindings: [String: ResponsesToolBinding] = [:]) -> [String: Any] {
    let binding = bindings[call.name]
    let args = arguments ?? call.arguments
    if binding?.custom == true {
      var item: [String: Any] = ["type": "custom_tool_call", "id": id, "call_id": call.id,
        "name": binding?.name ?? call.name, "input": customInput(args), "status": status]
      if let namespace = binding?.namespace { item["namespace"] = namespace }
      return item
    }
    var item: [String: Any] = ["type": "function_call", "id": id, "call_id": call.id,
      "name": binding?.name ?? call.name, "arguments": args, "status": status]
    if let namespace = binding?.namespace {
      item["namespace"] = namespace
      item["name"] = binding?.name ?? call.name
    }
    return item
  }

  private static func text(_ value: Any?) throws -> String {
    if let text = value as? String { return text }
    guard let parts = value as? [[String: Any]] else { throw invalid("Content must be a string or text parts.") }
    return try parts.map { part in
      guard ["input_text", "output_text", "text"].contains(part["type"] as? String ?? ""), let text = part["text"] as? String else {
        throw invalid("Only text content is supported; images and files are refused rather than dropped.")
      }
      return text
    }.joined()
  }

  // MARK: Serving

  func serve(_ client: Int32, method: String, route: String, path: String = "/v1/responses", query: String? = nil,
    body: Data) async -> EngineRouteOutcome {
    if route == Self.compactRoute { return await serveCompaction(client, method: method, body: body) }
    if route == Self.responseRoute || route == Self.inputItemsRoute || route == Self.cancelRoute {
      return await serveStored(client, method: method, route: route, path: path, query: query)
    }
    guard method == "POST" else { return EngineWire.error(client, status: 405, "\(method) is not allowed on \(route).", anthropic: false) }
    let request: LocalAPIRequest, translated: Translation, model: String
    var rawObject: [String: Any] = [:]
    do {
      guard body.count <= LocalAPIRequest.maximumBodyBytes,
        let object = try? JSONSerialization.jsonObject(with: body) as? [String: Any] else { throw Self.invalid("A JSON object body is required.") }
      rawObject = object
      (request, translated, model) = try await prepare(object)
    } catch let missing as ResponseNotFound {
      return Self.notFound(client, missing.id)
    } catch { return EngineWire.failure(client, error, anthropic: false) }
    var context = Context(id: "resp_" + Self.randomID(), created: Int(Date().timeIntervalSince1970), model: model,
      echo: translated.echo, store: translated.store && store != nil)
    context.bindings = translated.toolBindings
    context.encryptedReasoning = translated.encryptedReasoning
    context.background = translated.background
    if translated.background {
      return await serveBackground(client, object: rawObject, translated: translated, context: context)
    }
    if !translated.mcpServers.isEmpty {
      return await serveMCP(client, request: request, translated: translated, context: context)
    }
    if !translated.stream {
      do {
        let completion = try await responder.complete(model: model, request: request.inference)
        try request.inference.validateCompletion(completion)
        let response = await keep(context.response(completion, messageID: "msg_" + Self.randomID()), completion: completion,
          context: context, translated: translated)
        var outcome = EngineWire.json(client, status: 200, response)
        outcome.model = model; outcome.completion = completion
        return outcome
      } catch {
        var outcome = EngineWire.failure(client, error, anthropic: false)
        outcome.model = model
        return outcome
      }
    }
    return await streamed(.sse(client), request: request.inference, context: context, translated: translated)
  }

  /// `background: true`: persist the record, answer `queued` at once, and run generation in a
  /// detached task the connection does not own (specs/openai-responses-hosted-tools.md).
  private func serveBackground(_ client: Int32, object: [String: Any], translated: Translation,
    context: Context) async -> EngineRouteOutcome {
    guard let backgroundStore, let backgroundTasks else {
      return EngineWire.error(client, status: 400,
        "Background responses need the Orvlet Engine's state directory, which is not configured in this engine; the request was not run.", anthropic: false)
    }
    let queued = context.base(status: "queued")
    guard let requestData = try? JSONSerialization.data(withJSONObject: object),
      let queuedData = try? JSONSerialization.data(withJSONObject: queued, options: [.sortedKeys]),
      let record = await backgroundStore.create(id: context.id, model: context.model,
        usesMCP: !translated.mcpServers.isEmpty, ownerKeyID: headers[APIMCPTools.keyHeader],
        request: requestData, response: queuedData, now: context.created) else {
      return EngineWire.error(client, status: 500, "The background response could not be recorded durably; the request was not run.", anthropic: false)
    }
    let journal = backgroundStore.makeJournal(record.id)
    let api = self
    let task = Task {
      await api.runBackground(id: record.id, generation: record.generation, created: record.createdAt, requestData: requestData, journal: journal)
    }
    backgroundTasks.register(record.id, task: task, journal: journal)
    var outcome = EngineWire.json(client, status: 200, queued)
    outcome.model = context.model
    return outcome
  }

  /// One background generation: prepares the stored request again (so a restart resume runs the
  /// identical path), journals its events, and makes the write-once terminal write. A cancelled
  /// outcome writes nothing: cancel, expiry and shutdown own the record's fate in that case.
  func runBackground(id: String, generation: Int, created: Int, requestData: Data,
    journal: BackgroundEventJournal) async {
    guard let backgroundStore else { return }
    defer { backgroundTasks?.remove(id); journal.close() }
    guard let object = try? JSONSerialization.jsonObject(with: requestData) as? [String: Any] else {
      let failed: [String: Any] = ["id": id, "object": "response", "created_at": created, "status": "failed",
        "background": true, "output": [Any](), "error": ["code": "invalid_request", "message": "The stored background request cannot be read."]]
      if let data = try? JSONSerialization.data(withJSONObject: failed, options: [.sortedKeys]) {
        await backgroundStore.finish(id, generation: generation, status: "failed", response: data)
      }
      return
    }
    let sink = EventSink(begin: { true }, event: { journal.append($0, $1) }, end: { true },
      fail: { EngineRouteOutcome(status: LocalModelServer.status(for: $0), model: nil, completion: nil, result: .failed) })
    do {
      let (request, translated, model) = try await prepare(object)
      var context = Context(id: id, created: created, model: model, echo: translated.echo, store: store != nil)
      context.background = true
      context.bindings = translated.toolBindings
      context.encryptedReasoning = translated.encryptedReasoning
      guard await backgroundStore.markInProgress(id, generation: generation) else { return }
      if !translated.mcpServers.isEmpty {
        // Tool items are journaled as soon as each is final, so polling, replay and a cancel, expiry
        // or restart interruption keep them (specs/openai-responses-hosted-tools.md, "Engine items and events").
        let progress = BackgroundMCPProgress(sink: sink)
        guard progress.begin(context: context) else { return }
        let (response, _) = try await runMCP(request: request, translated: translated, context: context,
          onItem: { item in progress.item(item) })
        _ = Self.synthesized(sink, response: response, context: context,
          startSequence: progress.sequence, sentItems: progress.sentItems, preambleSent: true)
        if let data = try? JSONSerialization.data(withJSONObject: response, options: [.sortedKeys]) {
          await backgroundStore.finish(id, generation: generation,
            status: response["status"] as? String ?? "completed", response: data)
        }
        return
      }
      let outcome = await streamed(sink, request: request.inference, context: context, translated: translated)
      switch outcome.result {
      case .completed, .failed:
        if let data = journal.finalData(),
          let object = try? JSONSerialization.jsonObject(with: data) as? [String: Any] {
          await backgroundStore.finish(id, generation: generation, status: object["status"] as? String ?? "failed", response: data)
        } else if outcome.result == .failed {
          var failed = context.base(status: "failed")
          failed["error"] = ["code": "server_error", "message": "The background response failed."]
          if let data = try? JSONSerialization.data(withJSONObject: failed, options: [.sortedKeys]) {
            await backgroundStore.finish(id, generation: generation, status: "failed", response: data)
          }
        }
      case .cancelled, .rejected:
        break
      }
    } catch {
      // A cancelled generation writes nothing, like a cancelled stream above: cancel, expiry or the
      // engine's shutdown own the record (a shutdown leaves it for the restart to reconcile, so an
      // interrupted tool round becomes `interrupted`, never a raw cancellation error).
      if error is CancellationError || Task.isCancelled { return }
      var failed: [String: Any] = ["id": id, "object": "response", "created_at": created, "status": "failed",
        "background": true, "output": [Any](),
        "error": ["code": LocalModelServer.errorCode(for: error), "message": LocalModelServer.message(for: error)]]
      if let record = await backgroundStore.record(id) { failed["model"] = record.model }
      if let data = try? JSONSerialization.data(withJSONObject: failed, options: [.sortedKeys]) {
        await backgroundStore.finish(id, generation: generation, status: "failed", response: data)
      }
    }
  }

  /// `input` with each `{type: "item_reference", id}` replaced by the stored item it names (an input or
  /// output item of a stored response). An unknown id is 400.
  func resolvingItemReferences(_ object: [String: Any]) async throws -> [String: Any] {
    guard let items = object["input"] as? [[String: Any]], items.contains(where: { $0["type"] as? String == "item_reference" }) else {
      return object
    }
    var resolved: [[String: Any]] = []
    for item in items {
      guard item["type"] as? String == "item_reference" else { resolved.append(item); continue }
      guard let id = item["id"] as? String, Set(item.keys).isSubset(of: ["type", "id"]), let data = await store?.item(id),
        var stored = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else {
        throw Self.invalid("item_reference names no stored item\((item["id"] as? String).map { " '\($0)'" } ?? ""). Stored responses live in the engine's memory only.")
      }
      // Output message items become assistant messages; their text parts are read as text.
      if stored["type"] as? String == "message", stored["role"] == nil { stored["role"] = "assistant" }
      resolved.append(stored)
    }
    var copy = object
    copy["input"] = resolved
    return copy
  }

  /// A `previous_response_id` the store does not hold.
  struct ResponseNotFound: Error { let id: String }

  /// A request object as a validated chat request, its translation and the model that serves it.
  func prepare(_ object: [String: Any]) async throws -> (LocalAPIRequest, Translation, String) {
    let listing = await responder.modelListing()
    let object = try await resolvingItemReferences(object)
    // A continuation sees the stored conversation (without its instructions) before this input.
    var previous: [[String: Any]] = []
    if let value = object["previous_response_id"], !(value is NSNull) {
      guard let id = value as? String, Self.validID(id) else { throw Self.invalid("previous_response_id must be a response id (resp_…).") }
      guard let entry = await store?.entry(id),
        let history = try? JSONSerialization.jsonObject(with: entry.conversation) as? [[String: Any]] else {
        throw ResponseNotFound(id: id)
      }
      previous = history
    }
    let translated = try Self.translate(object, previous: previous)
    var request = try LocalAPIRequest(body: JSONSerialization.data(withJSONObject: translated.body), anthropic: false)
    if !allowsModelLoad { request.inference.allowsModelLoad = false }
    switch request.resolveModel(in: listing) {
    case .resolved(let name): return (request, translated, name)
    case .noneLoaded: throw Self.invalid("No model is loaded in the Orvlet Engine and none is available. Add an MLX or GGUF chat model, then retry.")
    case .unnamed: throw Self.invalid("No model is loaded in the Orvlet Engine, so name one: GET /v1/models lists the models on this Mac.")
    case .unknown(let requested):
      throw CoreFailure(code: "model_not_found", message: "This endpoint does not serve '\(requested)'. It serves: \(LocalModelServer.names(listing)).")
    }
  }

  /// Where a streamed response's events go: server-sent events on an HTTP response, or WebSocket
  /// text messages. `fail` answers a failure that happened before the first event.
  struct EventSink {
    let begin: () -> Bool
    let event: (String, [String: Any]) -> Bool
    let end: () -> Bool
    let fail: (Error) -> EngineRouteOutcome

    static func sse(_ client: Int32) -> EventSink {
      .init(begin: { EngineWire.beginEventStream(client) }, event: { EngineWire.event(client, name: $0, $1) },
        end: { EngineWire.endEventStream(client) }, fail: { EngineWire.failure(client, $0, anthropic: false) })
    }

    static func webSocket(_ socket: EngineWebSocket) -> EventSink {
      .init(begin: { true }, event: { _, payload in socket.sendJSON(payload) }, end: { true },
        fail: { error in ResponsesAPI.webSocketError(socket, error) })
    }
  }

  /// An `error` event on the WebSocket for a request that failed before its response began.
  @discardableResult
  static func webSocketError(_ socket: EngineWebSocket, _ error: Error) -> EngineRouteOutcome {
    let status: Int, details: [String: Any]
    if let missing = error as? ResponseNotFound {
      status = 404
      details = ["type": "invalid_request_error", "code": "response_not_found", "message": "No stored response '\(missing.id)'."]
    } else {
      status = LocalModelServer.status(for: error)
      details = ["type": status < 500 ? "invalid_request_error" : "server_error", "code": LocalModelServer.wireCode(for: error) ?? LocalModelServer.errorCode(for: error),
        "message": LocalModelServer.message(for: error)]
    }
    let sent = socket.sendJSON(["type": "error", "status": status, "error": details])
    return .init(status: status, model: nil, completion: nil, result: !sent ? .cancelled : status < 500 ? .rejected : .failed)
  }

  /// The Responses API's WebSocket mode: each `response.create` message runs one streamed response,
  /// in order, on this connection (specs/orvlet-engine-runtime-parity.md, "WebSocket mode").
  func serveWebSocket(_ socket: EngineWebSocket, begin: () -> LocalAPIRequestTrace = { LocalAPIRequestTrace() },
    end: (LocalAPIRequestTrace, EngineRouteOutcome) async -> Void = { _, _ in }) async -> EngineRouteOutcome {
    var last = EngineRouteOutcome(status: 101, model: nil, completion: nil, result: .completed)
    // One reader for the whole connection: it answers pings and sees a close while a response is being
    // generated; messages that arrive meanwhile wait their turn.
    let (messages, continuation) = AsyncStream<String>.makeStream()
    let reader = Task {
      while true {
        guard case .text(let text) = (try? await socket.receive()) ?? .close else { break }
        // Bounded: a client that queues more than a few messages behind the running one is closed.
        guard socket.enqueue() else {
          socket.close(code: 1008, reason: "Too many queued messages: wait for each response before sending more.")
          break
        }
        continuation.yield(text)
      }
      continuation.finish()
      // A close (or a hang-up) ends the response being generated: its writes fail.
      socket.shutdown()
    }
    defer { reader.cancel() }
    for await text in messages {
      // Messages queued before the connection ended are not run.
      if socket.isClosed { break }
      socket.startResponse()
      defer { socket.endResponse() }
      // One monitor record per response (specs/orvlet-engine-runtime-parity.md, "WebSocket mode").
      let trace = begin()
      guard let object = try? JSONSerialization.jsonObject(with: Data(text.utf8)) as? [String: Any],
        object["type"] as? String == "response.create" else {
        last = Self.webSocketError(socket, Self.invalid("Each message must be a JSON object with type \"response.create\"."))
        await end(trace, last)
        continue
      }
      var body = object
      body.removeValue(forKey: "type")
      body["stream"] = true
      let request: LocalAPIRequest, translated: Translation, model: String
      do {
        (request, translated, model) = try await prepare(body)
        guard translated.mcpServers.isEmpty else { throw Self.invalid("MCP tools are not available over the WebSocket mode; use POST /v1/responses.") }
      }
      catch { last = Self.webSocketError(socket, error); await end(trace, last); continue }
      var context = Context(id: "resp_" + Self.randomID(), created: Int(Date().timeIntervalSince1970), model: model,
        echo: translated.echo, store: translated.store && store != nil)
      context.bindings = translated.toolBindings
      context.encryptedReasoning = translated.encryptedReasoning
      last = await EngineRequestMeter.$current.withValue(trace.meter) {
        await streamed(.webSocket(socket), request: request.inference, context: context, translated: translated)
      }
      await end(trace, last)
      if last.result == .cancelled { break }
    }
    return last
  }

  /// Stores a validated answer when the request asked for it and it fits; returns the response as it
  /// is answered (`store: false` when it was not kept).
  private func keep(_ response: [String: Any], completion: LocalChatCompletion, context: Context,
    translated: Translation) async -> [String: Any] {
    guard context.store, let store else { return response }
    var assistant: [String: Any] = ["role": "assistant", "content": completion.text]
    if !completion.toolCalls.isEmpty { assistant["tool_calls"] = completion.toolCalls.map(\.wire) }
    var answered = response
    guard let encoded = try? JSONSerialization.data(withJSONObject: response, options: [.sortedKeys]),
      let items = try? JSONSerialization.data(withJSONObject: translated.inputItems),
      let conversation = try? JSONSerialization.data(withJSONObject: translated.conversation + [assistant]) else {
      answered["store"] = false
      return answered
    }
    let entry = ResponseStore.Entry(id: context.id, response: encoded, inputItems: items, conversation: conversation)
    if !(await store.store(entry)) { answered["store"] = false }
    return answered
  }

  static func notFound(_ client: Int32, _ id: String) -> EngineRouteOutcome {
    EngineWire.json(client, status: 404, ["error": ["type": "invalid_request_error", "code": "response_not_found",
      "message": "No stored response '\(id)'. Foreground responses live in the Orvlet Engine's memory only and are gone after it stops or restarts; background responses are durable until deleted. Either kind is gone once deleted."]])
  }

  /// `GET`/`DELETE /v1/responses/{id}`, `GET /v1/responses/{id}/input_items` and
  /// `POST /v1/responses/{id}/cancel`. A durable background record wins over the in-memory store.
  private func serveStored(_ client: Int32, method: String, route: String, path: String, query: String?) async -> EngineRouteOutcome {
    let allowed = route == Self.responseRoute ? ["GET", "DELETE"] : route == Self.cancelRoute ? ["POST"] : ["GET"]
    guard allowed.contains(method) else {
      return EngineWire.error(client, status: 405, "\(method) is not allowed on \(route).", anthropic: false)
    }
    guard let id = Self.responseID(in: path) else {
      return EngineWire.json(client, status: 404, ["error": ["type": "invalid_request_error", "code": "response_not_found",
        "message": "A response id is resp_ followed by 24 hexadecimal characters."]])
    }
    // Through the key gateway a named key reaches only the background responses it created; anything
    // else is not found for it (specs/openai-responses-hosted-tools.md, "Polling through the key gateway").
    let requester = headers[APIMCPTools.keyHeader]
    if let requester, await backgroundStore?.record(id)?.ownerKeyID != requester { return Self.notFound(client, id) }
    // Background records are durable across restarts.
    if let backgroundStore, var record = await backgroundStore.record(id) {
      if method == "DELETE" {
        backgroundTasks?.cancel(id)
        await backgroundStore.delete(id)
        if let store { _ = await store.delete(id) }
        return EngineWire.json(client, status: 200, ["id": id, "object": "response.deleted", "deleted": true])
      }
      // Expiry stops the work first, retaining the partial output.
      let partial = backgroundTasks?.journal(id)?.partialData() ?? backgroundStore.partial(id)
      if let expired = await backgroundStore.expireIfNeeded(id, now: Int(Date().timeIntervalSince1970), partial: partial) {
        record = expired.record
        if expired.changed { backgroundTasks?.cancel(id) }
      }
      if route == Self.cancelRoute {
        let current = backgroundTasks?.journal(id)?.partialData() ?? backgroundStore.partial(id)
        guard let cancelled = await backgroundStore.cancel(id, partial: current) else { return Self.notFound(client, id) }
        if cancelled.changed { backgroundTasks?.cancel(id) }
        guard let object = try? JSONSerialization.jsonObject(with: cancelled.record.response) as? [String: Any] else {
          return Self.notFound(client, id)
        }
        return EngineWire.json(client, status: 200, object)
      }
      if route == Self.inputItemsRoute {
        if let entry = await store?.entry(id) {
          do { return EngineWire.json(client, status: 200, try Self.itemsPage(entry.inputItems, query: query)) }
          catch { return EngineWire.failure(client, error, anthropic: false) }
        }
        // After a restart the in-memory entry is gone; the stored request still names its items.
        guard let request = try? JSONSerialization.jsonObject(with: record.request) as? [String: Any],
          let items = try? Self.inputItems(request["input"]),
          let data = try? JSONSerialization.data(withJSONObject: items) else { return Self.notFound(client, id) }
        do { return EngineWire.json(client, status: 200, try Self.itemsPage(data, query: query)) }
        catch { return EngineWire.failure(client, error, anthropic: false) }
      }
      // GET one response: `?stream=true&starting_after=<seq>` replays the persisted events.
      let parameters = Self.queryParameters(query)
      if parameters["stream"] == "true" {
        let after = parameters["starting_after"].flatMap { Int($0) } ?? -1
        guard parameters["starting_after"] == nil || after >= -1 else {
          return EngineWire.error(client, status: 400, "starting_after must be a sequence number.", anthropic: false)
        }
        return Self.replayEvents(client, events: await backgroundStore.events(id, startingAfter: after))
      }
      let data = record.isTerminal ? record.response : (backgroundStore.partial(id) ?? record.response)
      guard let object = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else { return Self.notFound(client, id) }
      var answered = object
      answered["status"] = record.status
      return EngineWire.json(client, status: 200, answered)
    }
    guard let store else { return Self.notFound(client, id) }
    if method == "DELETE" {
      guard await store.delete(id) else { return Self.notFound(client, id) }
      return EngineWire.json(client, status: 200, ["id": id, "object": "response.deleted", "deleted": true])
    }
    guard let entry = await store.entry(id) else { return Self.notFound(client, id) }
    if route == Self.cancelRoute {
      // A stored foreground response is already finished; cancelling it returns it unchanged.
      guard let object = try? JSONSerialization.jsonObject(with: entry.response) as? [String: Any] else { return Self.notFound(client, id) }
      return EngineWire.json(client, status: 200, object)
    }
    if route == Self.responseRoute {
      guard let object = try? JSONSerialization.jsonObject(with: entry.response) as? [String: Any] else { return Self.notFound(client, id) }
      return EngineWire.json(client, status: 200, object)
    }
    do {
      let page = try Self.itemsPage(entry.inputItems, query: query)
      return EngineWire.json(client, status: 200, page)
    } catch { return EngineWire.failure(client, error, anthropic: false) }
  }

  private static func queryParameters(_ query: String?) -> [String: String] {
    var parameters: [String: String] = [:]
    for pair in (query ?? "").split(separator: "&") where !pair.isEmpty {
      let parts = pair.split(separator: "=", maxSplits: 1, omittingEmptySubsequences: false)
      parameters[String(parts[0]).removingPercentEncoding ?? String(parts[0])] =
        parts.count > 1 ? (String(parts[1]).removingPercentEncoding ?? String(parts[1])) : ""
    }
    return parameters
  }

  /// SSE replay of persisted background events, in order, then the stream ends.
  private static func replayEvents(_ client: Int32, events: [Data]) -> EngineRouteOutcome {
    let cancelled = EngineRouteOutcome(status: 200, model: nil, completion: nil, result: .cancelled)
    guard EngineWire.beginEventStream(client) else { return cancelled }
    for data in events {
      guard let payload = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
        let type = payload["type"] as? String, EngineWire.event(client, name: type, payload) else { return cancelled }
    }
    guard EngineWire.endEventStream(client) else { return cancelled }
    return EngineRouteOutcome(status: 200, model: nil, completion: nil, result: .completed)
  }

  /// One page of input items: `order` (`desc` default, or `asc`), `limit` (1–100, default 20), `after`.
  static func itemsPage(_ data: Data, query: String?) throws -> [String: Any] {
    let items = (try? JSONSerialization.jsonObject(with: data) as? [[String: Any]]) ?? []
    var parameters: [String: String] = [:]
    for pair in (query ?? "").split(separator: "&") where !pair.isEmpty {
      let parts = pair.split(separator: "=", maxSplits: 1, omittingEmptySubsequences: false)
      let key = String(parts[0]).removingPercentEncoding ?? String(parts[0])
      let value = parts.count > 1 ? (String(parts[1]).removingPercentEncoding ?? String(parts[1])) : ""
      switch key {
      case "order", "limit", "after":
        guard parameters[key] == nil else { throw invalid("\(key) is given twice.") }
        parameters[key] = value
      case "include", "include[]":
        guard value.isEmpty else { throw invalid("include is not supported by the Orvlet Engine.") }
      default: throw invalid("The query parameter '\(key)' is not supported; use order, limit and after.")
      }
    }
    let order = parameters["order"] ?? "desc"
    guard order == "asc" || order == "desc" else { throw invalid("order must be asc or desc.") }
    let limit: Int
    if let text = parameters["limit"] {
      guard let value = Int(text), (1...100).contains(value) else { throw invalid("limit must be an integer from 1 to 100.") }
      limit = value
    } else { limit = 20 }
    var ordered = order == "asc" ? items : Array(items.reversed())
    if let after = parameters["after"] {
      guard let index = ordered.firstIndex(where: { $0["id"] as? String == after }) else { throw invalid("after names no input item of this response.") }
      ordered = Array(ordered[(index + 1)...])
    }
    let page = Array(ordered.prefix(limit))
    return ["object": "list", "data": page, "first_id": (page.first?["id"] as? String).map { $0 as Any } ?? NSNull(),
      "last_id": (page.last?["id"] as? String).map { $0 as Any } ?? NSNull(), "has_more": ordered.count > page.count]
  }

  static func randomID() -> String {
    String(UUID().uuidString.replacingOccurrences(of: "-", with: "").lowercased().prefix(24))
  }

  /// What every answer about one response shares.
  struct Context {
    let id: String
    let created: Int
    let model: String
    let echo: [String: Any]
    /// Whether the answer is kept (`store` asked and a store exists).
    var store = false
    var background = false
    var bindings: [String: ResponsesToolBinding] = [:]
    /// `include: ["reasoning.encrypted_content"]` (row 2207).
    var encryptedReasoning = false

    func base(status: String) -> [String: Any] {
      var object: [String: Any] = ["id": id, "object": "response", "created_at": created, "status": status, "model": model,
        "output": [Any](), "error": NSNull(), "incomplete_details": NSNull(), "previous_response_id": NSNull(),
        "store": store, "reasoning": ["effort": NSNull(), "summary": NSNull()], "truncation": "disabled",
        "instructions": NSNull(), "max_output_tokens": NSNull(), "temperature": NSNull(), "top_p": NSNull(), "user": NSNull()]
      for (key, value) in echo { object[key] = value }
      if background { object["background"] = true }
      return object
    }

    static func messageItem(id: String, text: String, status: String) -> [String: Any] {
      let content: [Any] = status == "in_progress" && text.isEmpty ? [] : [part(text)]
      return ["type": "message", "id": id, "status": status, "role": "assistant", "content": content]
    }

    static func part(_ text: String) -> [String: Any] { ["type": "output_text", "text": text, "annotations": [Any]()] }

    /// A reasoning item: a summary part plus, when asked, the sealed carrier a follow-up can resend
    /// (row 2207). The item is opaque to clients that do not read it.
    func reasoningItem(id: String, text: String, encrypted: Bool) -> [String: Any] {
      let summary: [Any] = text.isEmpty ? [] : [["type": "summary_text", "text": text] as [String: String]]
      var item: [String: Any] = ["type": "reasoning", "id": id, "status": "completed", "summary": summary]
      if encrypted { item["encrypted_content"] = EngineThinkingSignature.redactedData(for: text) }
      return item
    }

    func callItem(_ call: LocalToolCall, id: String, status: String, arguments: String? = nil) -> [String: Any] {
      ResponsesAPI.callItem(call, id: id, status: status, arguments: arguments, bindings: bindings)
    }

    func response(_ completion: LocalChatCompletion, messageID: String, callIDs: [String]? = nil,
      reasoningID: String? = nil) -> [String: Any] {
      let incomplete = completion.finishReason == "length"
      var object = base(status: incomplete ? "incomplete" : "completed")
      var output: [[String: Any]] = []
      if let reasoning = completion.reasoning, !reasoning.isEmpty {
        output.append(reasoningItem(id: reasoningID ?? "rs_" + ResponsesAPI.randomID(), text: reasoning,
          encrypted: encryptedReasoning))
      }
      if !completion.text.isEmpty || completion.toolCalls.isEmpty {
        output.append(Self.messageItem(id: messageID, text: completion.text, status: incomplete ? "incomplete" : "completed"))
      }
      for (index, call) in completion.toolCalls.enumerated() {
        output.append(callItem(call, id: callIDs?[index] ?? "fc_" + ResponsesAPI.randomID(), status: "completed"))
      }
      object["output"] = output
      object["output_text"] = completion.text
      if incomplete { object["incomplete_details"] = ["reason": "max_output_tokens"] }
      object["usage"] = ["input_tokens": completion.promptTokens,
        "input_tokens_details": ["cached_tokens": completion.cachedPromptTokens],
        "output_tokens": completion.outputTokens, "output_tokens_details": ["reasoning_tokens": completion.thinkingTokenCount],
        "total_tokens": completion.promptTokens + completion.outputTokens]
      object["orvlet_timings"] = completion.orvletTimings(meter: EngineRequestMeter.current)
      return object
    }
  }

  /// Tools of configured MCP servers (specs/engine-api-mcp-tools.md): listed, offered, run through
  /// Main and the window's Host between model rounds; a streamed request gets its events at the end.
  private func serveMCP(_ client: Int32, request: LocalAPIRequest, translated: Translation, context: Context) async -> EngineRouteOutcome {
    do {
      let (response, completion) = try await runMCP(request: request, translated: translated, context: context)
      var outcome = translated.stream ? Self.synthesized(.sse(client), response: response, context: context)
        : EngineWire.json(client, status: 200, response)
      outcome.model = context.model
      outcome.completion = completion
      return outcome
    } catch {
      var outcome = EngineWire.failure(client, error, anthropic: false)
      outcome.model = context.model
      return outcome
    }
  }

  /// The MCP loop itself, shared by the connection-bound and background paths: tools run only
  /// through the broker, bound to the creating named key.
  func runMCP(request: LocalAPIRequest, translated: Translation, context: Context,
    onItem: (@Sendable ([String: Any]) -> Void)? = nil) async throws
    -> (response: [String: Any], completion: LocalChatCompletion) {
    let keyID = try APIMCPTools.authorizedKey(headers, table: keyTable)
    guard let toolBroker else {
      throw CoreFailure(code: "unavailable_capability", message: "MCP tools through the API are not available in this engine.")
    }
    let session = APIMCPSession(servers: translated.mcpServers, broker: toolBroker, keyID: keyID, requestID: context.id)
    session.onItem = onItem
    try await session.list()
    let finished = try await session.loop(body: translated.body, model: context.model, responder: responder,
      allowsModelLoad: request.inference.allowsModelLoad)
    var response = context.response(finished.completion, messageID: "msg_" + Self.randomID())
    response["output"] = session.listItems + finished.responsesItems + ((response["output"] as? [[String: Any]]) ?? [])
    if finished.exhausted { response["incomplete_details"] = ["reason": "max_tool_rounds"] }
    response = await keep(response, completion: finished.completion, context: context, translated: translated)
    return (response, finished.completion)
  }

  /// The event stream of a response already complete: created, each output item, the final event.
  static func synthesized(_ sink: EventSink, response: [String: Any], context: Context,
    startSequence: Int = 0, sentItems: Int = 0, preambleSent: Bool = false) -> EngineRouteOutcome {
    var sequence = startSequence
    func send(_ type: String, _ fields: [String: Any]) -> Bool {
      var payload = fields
      payload["type"] = type
      payload["sequence_number"] = sequence
      sequence += 1
      return sink.event(type, payload)
    }
    let cancelled = EngineRouteOutcome(status: 200, model: context.model, completion: nil, result: .cancelled)
    if !preambleSent {
      guard sink.begin(), send("response.created", ["response": context.base(status: "in_progress")]),
        send("response.in_progress", ["response": context.base(status: "in_progress")]) else { return cancelled }
    }
    for (index, item) in ((response["output"] as? [[String: Any]]) ?? []).enumerated() where index >= sentItems {
      if item["type"] as? String == "message", let id = item["id"] as? String {
        let text = ((item["content"] as? [[String: Any]])?.first?["text"] as? String) ?? ""
        guard send("response.output_item.added", ["output_index": index, "item": Context.messageItem(id: id, text: "", status: "in_progress")]),
          send("response.content_part.added", ["item_id": id, "output_index": index, "content_index": 0, "part": Context.part("")]),
          send("response.output_text.delta", ["item_id": id, "output_index": index, "content_index": 0, "delta": text, "logprobs": [Any]()]),
          send("response.output_text.done", ["item_id": id, "output_index": index, "content_index": 0, "text": text, "logprobs": [Any]()]),
          send("response.content_part.done", ["item_id": id, "output_index": index, "content_index": 0, "part": Context.part(text)]),
          send("response.output_item.done", ["output_index": index, "item": item]) else { return cancelled }
      } else {
        guard send("response.output_item.added", ["output_index": index, "item": item]),
          send("response.output_item.done", ["output_index": index, "item": item]) else { return cancelled }
      }
    }
    let final = response["status"] as? String == "incomplete" ? "response.incomplete" : "response.completed"
    guard send(final, ["response": response]), sink.end() else { return cancelled }
    return EngineRouteOutcome(status: 200, model: context.model, completion: nil, result: .completed)
  }

  private func streamed(_ sink: EventSink, request: LocalInferenceRequest, context: Context,
    translated: Translation) async -> EngineRouteOutcome {
    let stream: LocalModelStream
    do { stream = try await responder.stream(model: context.model, request: request) }
    catch {
      var outcome = sink.fail(error)
      outcome.model = context.model
      return outcome
    }
    var outcome = EngineRouteOutcome(status: 200, model: context.model, completion: nil, result: .cancelled)
    await withTaskCancellationHandler {
      var sequence = 0
      var began = false
      func send(_ type: String, _ fields: [String: Any]) throws {
        var payload = fields
        payload["type"] = type
        payload["sequence_number"] = sequence
        sequence += 1
        guard sink.event(type, payload) else { throw CancellationError() }
      }
      do {
        let messageID = "msg_" + Self.randomID()
        var text = "", calls: [LocalToolCall] = [], completion: LocalChatCompletion?
        var textStarted = false
        var reasoning = "", reasoningID = "rs_" + Self.randomID(), reasoningStarted = false, reasoningDone = false
        var messageIndex = 0
        func closeReasoning() throws {
          guard reasoningStarted, !reasoningDone else { return }
          reasoningDone = true
          try send("response.reasoning_summary_text.done", ["item_id": reasoningID, "output_index": 0,
            "summary_index": 0, "text": reasoning])
          try send("response.reasoning_summary_part.done", ["item_id": reasoningID, "output_index": 0,
            "summary_index": 0, "part": ["type": "summary_text", "text": reasoning]])
          try send("response.output_item.done", ["output_index": 0,
            "item": context.reasoningItem(id: reasoningID, text: reasoning, encrypted: context.encryptedReasoning)])
          messageIndex = 1
        }
        for try await item in stream.keepaliveEvents() {
          try Task.checkCancellation()
          let opened = began
          if !began {
            guard sink.begin() else { throw CancellationError() }
            began = true
            try send("response.created", ["response": context.base(status: "in_progress")])
            try send("response.in_progress", ["response": context.base(status: "in_progress")])
          }
          guard case .event(let event) = item else {
            // Idle past the interval (a long prefill): another in_progress keeps the body alive (row 2213).
            if opened { try send("response.in_progress", ["response": context.base(status: "in_progress")]) }
            continue
          }
          switch event {
          case .text(let delta):
            guard completion == nil else { throw CoreFailure(code: "invalid_stream", message: "The provider emitted content after completion.") }
            text += delta
            if delta.isEmpty { continue }
            try closeReasoning()
            if !textStarted {
              textStarted = true
              try send("response.output_item.added", ["output_index": messageIndex, "item": Context.messageItem(id: messageID, text: "", status: "in_progress")])
              try send("response.content_part.added", ["item_id": messageID, "output_index": messageIndex, "content_index": 0, "part": Context.part("")])
            }
            try send("response.output_text.delta", ["item_id": messageID, "output_index": messageIndex, "content_index": 0, "delta": delta, "logprobs": [Any]()])
          case .toolCall(let call): calls.append(call)
          case .logprobs, .promptProgress: break
          case .reasoning(let delta):
            // Reasoning items are streamed before the answer (row 2207).
            guard completion == nil else { throw CoreFailure(code: "invalid_stream", message: "The provider emitted reasoning after completion.") }
            reasoning += delta
            if delta.isEmpty { continue }
            if !reasoningStarted {
              reasoningStarted = true
              try send("response.output_item.added", ["output_index": 0,
                "item": context.reasoningItem(id: reasoningID, text: "", encrypted: false)])
              try send("response.reasoning_summary_part.added", ["item_id": reasoningID, "output_index": 0,
                "summary_index": 0, "part": ["type": "summary_text", "text": ""]])
            }
            try send("response.reasoning_summary_text.delta", ["item_id": reasoningID, "output_index": 0,
              "summary_index": 0, "delta": delta])
          case .completion(let receipt): completion = receipt
          }
        }
        try Task.checkCancellation()
        guard let completion, completion.text == text, completion.toolCalls == calls,
          (completion.reasoning ?? "") == reasoning else {
          throw CoreFailure(code: "invalid_stream", message: "The streamed content does not match its completion receipt.")
        }
        try request.validateCompletion(completion)
        try closeReasoning()
        if !began {
          guard sink.begin() else { throw CancellationError() }
          began = true
          try send("response.created", ["response": context.base(status: "in_progress")])
          try send("response.in_progress", ["response": context.base(status: "in_progress")])
        }
        let incomplete = completion.finishReason == "length"
        var index = messageIndex
        if textStarted || calls.isEmpty {
          if !textStarted {
            try send("response.output_item.added", ["output_index": messageIndex, "item": Context.messageItem(id: messageID, text: "", status: "in_progress")])
            try send("response.content_part.added", ["item_id": messageID, "output_index": messageIndex, "content_index": 0, "part": Context.part("")])
          }
          try send("response.output_text.done", ["item_id": messageID, "output_index": messageIndex, "content_index": 0, "text": text, "logprobs": [Any]()])
          try send("response.content_part.done", ["item_id": messageID, "output_index": messageIndex, "content_index": 0, "part": Context.part(text)])
          try send("response.output_item.done", ["output_index": messageIndex,
            "item": Context.messageItem(id: messageID, text: text, status: incomplete ? "incomplete" : "completed")])
          index = messageIndex + 1
        }
        // Proposals are exposed only after the whole turn validated, as on the other routes.
        var callIDs: [String] = []
        for call in calls {
          let itemID = "fc_" + Self.randomID()
          callIDs.append(itemID)
          try send("response.output_item.added", ["output_index": index, "item": context.callItem(call, id: itemID, status: "in_progress", arguments: "")])
          let item = context.callItem(call, id: itemID, status: "completed")
          if let input = item["input"] as? String, item["type"] as? String == "custom_tool_call" {
            let itemID = item["id"] as? String ?? itemID
            try send("response.custom_tool_call_input.delta", ["item_id": itemID, "output_index": index, "delta": input])
            try send("response.custom_tool_call_input.done", ["item_id": itemID, "output_index": index, "input": input])
          } else {
            try send("response.function_call_arguments.delta", ["item_id": itemID, "output_index": index, "delta": call.arguments])
            try send("response.function_call_arguments.done", ["item_id": itemID, "output_index": index, "arguments": call.arguments])
          }
          try send("response.output_item.done", ["output_index": index, "item": context.callItem(call, id: itemID, status: "completed")])
          index += 1
        }
        // Stored after the whole turn validated, before the final event names it.
        let response = await keep(context.response(completion, messageID: messageID, callIDs: callIDs,
          reasoningID: reasoningStarted ? reasoningID : nil),
          completion: completion, context: context, translated: translated)
        try send(incomplete ? "response.incomplete" : "response.completed", ["response": response])
        guard sink.end() else { throw CancellationError() }
        outcome.completion = completion
        outcome.result = .completed
      } catch {
        let cancelled = Task.isCancelled || error is CancellationError
        outcome.result = cancelled ? .cancelled : .failed
        if !cancelled {
          if began {
            var failed = context.base(status: "failed")
            failed["error"] = ["code": "server_error", "message": LocalModelServer.message(for: error)]
            _ = try? send("response.failed", ["response": failed])
            _ = sink.end()
          } else {
            outcome = sink.fail(error)
            outcome.model = context.model
          }
        }
      }
      stream.cancel()
      await stream.wait()
    } onCancel: { stream.cancel() }
    return outcome
  }
}

/// The journal side of one background MCP generation: the preamble once, then each output item as
/// soon as it is final, with one monotonic sequence the final synthesized events continue.
final class BackgroundMCPProgress: @unchecked Sendable {
  private let lock = NSLock()
  private let sink: ResponsesAPI.EventSink
  private var next = 0
  private var items = 0

  init(sink: ResponsesAPI.EventSink) { self.sink = sink }

  var sequence: Int { lock.withLock { next } }
  var sentItems: Int { lock.withLock { items } }

  private func send(_ type: String, _ fields: [String: Any]) -> Bool {
    var payload = fields
    payload["type"] = type
    payload["sequence_number"] = next
    next += 1
    return sink.event(type, payload)
  }

  func begin(context: ResponsesAPI.Context) -> Bool {
    lock.withLock {
      sink.begin() && send("response.created", ["response": context.base(status: "in_progress")])
        && send("response.in_progress", ["response": context.base(status: "in_progress")])
    }
  }

  func item(_ item: [String: Any]) {
    lock.withLock {
      let index = items
      if send("response.output_item.added", ["output_index": index, "item": item]),
        send("response.output_item.done", ["output_index": index, "item": item]) { items += 1 }
    }
  }
}
