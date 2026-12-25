// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation

/// MCP tools through the API (specs/engine-api-mcp-tools.md). The engine never runs a tool: it asks
/// Main (`event apiTools`) and waits for `apiToolsResult`; Main asks the window's Local Host, where
/// the project's rules and the user's approval decide.
final class EngineAPIToolBroker: @unchecked Sendable {
  struct Tool: Sendable, Equatable {
    let name: String
    let description: String?
    /// The tool's JSON input schema, encoded.
    let inputSchema: Data
  }

  enum Outcome: Sendable, Equatable {
    case output(String, parts: ToolParts = ToolParts())
    case refused(String)
  }

  /// The sources and artifacts the window extracted from the MCP result
  /// (specs/openai-responses-hosted-tools.md, "Approved local tools with sources and artifacts").
  struct ToolParts: Sendable, Equatable {
    var sources: [APIJSONValue] = []
    var artifacts: [APIJSONValue] = []
    static let maximumSources = 32
    static let maximumArtifacts = 16

    /// Only JSON objects naming a string `type` are kept, within the limits.
    init(sources: [APIJSONValue]? = nil, artifacts: [APIJSONValue]? = nil) {
      func objects(_ values: [APIJSONValue]?, limit: Int) -> [APIJSONValue] {
        Array((values ?? []).filter {
          if case .object(let fields) = $0, case .string? = fields["type"] { return true }
          return false
        }.prefix(limit))
      }
      self.sources = objects(sources, limit: Self.maximumSources)
      self.artifacts = objects(artifacts, limit: Self.maximumArtifacts)
    }

    var isEmpty: Bool { sources.isEmpty && artifacts.isEmpty }

    /// JSON-object form for output items.
    static func json(_ values: [APIJSONValue]) -> [Any] {
      guard let data = try? JSONEncoder().encode(values),
        let array = try? JSONSerialization.jsonObject(with: data) as? [Any] else { return [] }
      return array
    }
  }

  struct ResultTool: Decodable, Sendable {
    let name: String
    let description: String?
    let inputSchema: APIJSONValue
  }

  /// `apiToolsResult` from Main.
  struct Result: Decodable, Sendable {
    let id: String
    let tools: [ResultTool]?
    let output: String?
    let refused: String?
    var sources: [APIJSONValue]? = nil
    var artifacts: [APIJSONValue]? = nil
  }

  /// Longer than Main's 120 s approval wait plus its 120 s for a claimed run: Main answers first.
  static let callTimeoutSeconds: Double = 270
  static let listTimeoutSeconds: Double = 30

  private enum Answer: Sendable { case tools([Tool]), outcome(Outcome) }

  private let send: @Sendable ([String: Any]) -> Void
  private let lock = NSLock()
  private var pending: [String: CheckedContinuation<Answer, Never>] = [:]

  init(send: @escaping @Sendable ([String: Any]) -> Void) { self.send = send }

  var pendingCount: Int { lock.withLock { pending.count } }

  /// The tools of a configured server, or why they cannot be offered.
  func list(keyID: String, requestID: String, server: String) async throws -> [Tool] {
    let answer = await ask(["op": "list", "keyId": keyID, "requestId": requestID, "server": server], timeout: Self.listTimeoutSeconds)
    switch answer {
    case .tools(let tools): return tools
    case .outcome(.refused(let message)), .outcome(.output(let message, _)):
      throw CoreFailure(code: "unavailable_capability", message: "The MCP server '\(server)' cannot be used: \(message)")
    }
  }

  /// One call. A cancelled request tells Main (`cancel`), so nothing runs after it.
  func call(keyID: String, requestID: String, server: String, tool: String, arguments: String) async -> Outcome {
    let answer = await ask(["op": "call", "keyId": keyID, "requestId": requestID, "server": server, "tool": tool,
      "arguments": arguments], timeout: Self.callTimeoutSeconds)
    if case .outcome(let outcome) = answer { return outcome }
    return .refused("Orvlet did not run the tool.")
  }

  private func ask(_ fields: [String: Any], timeout: Double) async -> Answer {
    let id = "at_" + ResponsesAPI.randomID()
    return await withTaskCancellationHandler {
      await withCheckedContinuation { (continuation: CheckedContinuation<Answer, Never>) in
        lock.withLock { pending[id] = continuation }
        if Task.isCancelled { cancel(id); return }
        var event = fields
        event["id"] = id
        send(["type": "event", "event": "apiTools", "apiTools": event])
        DispatchQueue.global().asyncAfter(deadline: .now() + timeout) { [weak self] in
          // Main is told to stop; the tool may have run, so its outcome is unknown.
          self?.cancel(id, reason: "Orvlet did not answer in time; the tool's outcome is unknown.")
        }
      }
    } onCancel: {
      cancel(id)
    }
  }

  private func cancel(_ id: String, reason: String = "The request was cancelled.") {
    guard finish(id, .outcome(.refused(reason))) else { return }
    send(["type": "event", "event": "apiTools", "apiTools": ["id": id, "op": "cancel"]])
  }

  @discardableResult
  private func finish(_ id: String, _ answer: Answer) -> Bool {
    guard let continuation = lock.withLock({ pending.removeValue(forKey: id) }) else { return false }
    continuation.resume(returning: answer)
    return true
  }

  /// Main's answer; an unknown or already settled id is ignored (a late answer never counts).
  func resolve(_ result: Result) {
    if let tools = result.tools {
      let converted = tools.prefix(512).compactMap { tool -> Tool? in
        guard !tool.name.isEmpty, tool.name.utf8.count <= 512, let schema = try? JSONEncoder().encode(tool.inputSchema) else { return nil }
        return Tool(name: tool.name, description: tool.description.map { String($0.prefix(4_000)) }, inputSchema: schema)
      }
      finish(result.id, .tools(Array(converted)))
    } else if let output = result.output {
      finish(result.id, .outcome(.output(String(output.prefix(APIMCPTools.maximumOutputCharacters)),
        parts: ToolParts(sources: result.sources, artifacts: result.artifacts))))
    } else {
      finish(result.id, .outcome(.refused(String((result.refused ?? "Orvlet refused the tool call.").prefix(1_024)))))
    }
  }
}

/// A JSON value for decoding tool schemas from the control channel.
indirect enum APIJSONValue: Codable, Sendable, Equatable {
  case null, bool(Bool), number(Double), string(String), array([APIJSONValue]), object([String: APIJSONValue])

  init(from decoder: Decoder) throws {
    let container = try decoder.singleValueContainer()
    if container.decodeNil() { self = .null }
    else if let value = try? container.decode(Bool.self) { self = .bool(value) }
    else if let value = try? container.decode(Double.self) { self = .number(value) }
    else if let value = try? container.decode(String.self) { self = .string(value) }
    else if let value = try? container.decode([APIJSONValue].self) { self = .array(value) }
    else { self = .object(try container.decode([String: APIJSONValue].self)) }
  }

  func encode(to encoder: Encoder) throws {
    var container = encoder.singleValueContainer()
    switch self {
    case .null: try container.encodeNil()
    case .bool(let value): try container.encode(value)
    case .number(let value): try container.encode(value)
    case .string(let value): try container.encode(value)
    case .array(let value): try container.encode(value)
    case .object(let value): try container.encode(value)
    }
  }
}

/// One MCP server a request asked for.
struct APIMCPServer: Sendable, Equatable {
  let label: String
  let allowedTools: Set<String>?
}

enum APIMCPTools {
  static let maximumServers = 4
  static let maximumRounds = 8
  static let maximumAllowedTools = 64
  /// Main keeps results under 56 KiB of control line; the engine cuts again at this many characters.
  static let maximumOutputCharacters = 48_000
  static let keyHeader = "x-orvlet-api-key-id"
  static let secretHeader = "x-orvlet-gateway-secret"

  /// The headers a route may read: the key id only when the gateway's in-process secret came with it;
  /// the secret itself never.
  static func trustedHeaders(_ headers: [String: String], secret: String?) -> [String: String] {
    var trusted = headers
    trusted.removeValue(forKey: secretHeader)
    if !authenticatesGateway(headers, secret: secret) { trusted.removeValue(forKey: keyHeader) }
    return trusted
  }

  static func authenticatesGateway(_ headers: [String: String], secret: String?) -> Bool {
    guard let secret, let supplied = headers[secretHeader], supplied.utf8.count == secret.utf8.count else { return false }
    return zip(supplied.utf8, secret.utf8).reduce(UInt8(0)) { $0 | ($1.0 ^ $1.1) } == 0
  }

  static func invalid(_ message: String) -> LocalAPIInputError { .invalid(message) }

  private static func label(_ value: Any?) throws -> String {
    guard let label = value as? String, !label.isEmpty, label.utf8.count <= 128,
      !label.unicodeScalars.contains(where: { $0.value < 32 || $0.value == 127 }) else {
      throw invalid("server_label must name an MCP server configured in Orvlet (1 to 128 characters).")
    }
    return label
  }

  private static func allowed(_ value: Any?) throws -> Set<String>? {
    guard let value, !(value is NSNull) else { return nil }
    let names: [String]
    if let list = value as? [String] { names = list }
    else if let object = value as? [String: Any], let list = object["tool_names"] as? [String], Set(object.keys).isSubset(of: ["tool_names"]) { names = list }
    else { throw invalid("allowed_tools must be a list of tool names.") }
    guard names.count <= maximumAllowedTools, names.allSatisfy({ !$0.isEmpty && $0.utf8.count <= 512 }) else {
      throw invalid("allowed_tools lists at most \(maximumAllowedTools) tool names.")
    }
    return Set(names)
  }

  /// Provider-hosted tool types (specs/openai-responses-hosted-tools.md): refused by name,
  /// never silently downgraded to a local tool.
  static let hostedOnlyToolTypes: Set<String> = ["web_search", "web_search_preview", "file_search",
    "code_interpreter", "image_generation", "computer", "computer_use_preview", "shell"]

  /// Responses `tools`: the `mcp` entries become servers; the others stay function tools.
  static func responsesServers(_ tools: [[String: Any]]) throws -> (servers: [APIMCPServer], functions: [[String: Any]]) {
    var servers: [APIMCPServer] = [], functions: [[String: Any]] = []
    for tool in tools {
      if let type = tool["type"] as? String, hostedOnlyToolTypes.contains(type) {
        throw invalid("The tool type '\(type)' is a provider-hosted tool; the local Engine runs only function and MCP tools you approve.")
      }
      guard tool["type"] as? String == "mcp" else { functions.append(tool); continue }
      for key in ["server_url", "connector_id", "headers", "authorization"] where tool[key] != nil && !(tool[key] is NSNull) {
        throw invalid("\(key) is refused: only MCP servers configured in Orvlet can be used, named by server_label.")
      }
      if let approval = tool["require_approval"], !(approval is NSNull), approval as? String != "always" {
        throw invalid("require_approval can only be \"always\": approvals are decided in Orvlet, never by the caller.")
      }
      for key in tool.keys where !["type", "server_label", "allowed_tools", "require_approval", "server_description"].contains(key) {
        throw invalid("The mcp tool field '\(key)' is not supported by the Orvlet Engine.")
      }
      servers.append(APIMCPServer(label: try label(tool["server_label"]), allowedTools: try allowed(tool["allowed_tools"])))
    }
    try checkCount(servers)
    return (servers, functions)
  }

  /// LM Studio `integrations`: `"mcp/<server>"` or `{type: "plugin", id: "mcp/<server>", allowed_tools?}`.
  static func lmStudioServers(_ value: Any?) throws -> [APIMCPServer] {
    guard let list = value as? [Any] else { throw invalid("integrations must be a list.") }
    let servers = try list.map { entry -> APIMCPServer in
      let id: Any?, allowedTools: Set<String>?
      if let text = entry as? String { id = text; allowedTools = nil }
      else if let object = entry as? [String: Any], object["type"] as? String == "plugin",
        Set(object.keys).isSubset(of: ["type", "id", "allowed_tools"]) {
        id = object["id"]; allowedTools = try allowed(object["allowed_tools"])
      } else { throw invalid("An integration is \"mcp/<server>\" or {\"type\": \"plugin\", \"id\": \"mcp/<server>\"}.") }
      guard let text = id as? String, text.hasPrefix("mcp/") else {
        throw invalid("Only MCP integrations (\"mcp/<server>\") are supported; plugins are not.")
      }
      return APIMCPServer(label: try label(String(text.dropFirst(4))), allowedTools: allowedTools)
    }
    try checkCount(servers)
    return servers
  }

  private static func checkCount(_ servers: [APIMCPServer]) throws {
    guard servers.count <= maximumServers else { throw invalid("At most \(maximumServers) MCP servers per request.") }
    guard Set(servers.map(\.label)).count == servers.count else { throw invalid("Each MCP server may be named once.") }
  }

  /// Only a named key with the `mcp` scope may use MCP tools; the key gateway names it.
  static func authorizedKey(_ headers: [String: String], table: EngineKeyTable?) throws -> String {
    guard let id = headers[keyHeader], id.hasPrefix("uk_"), let table, table.scopes(of: id)?.contains(.mcp) == true else {
      throw CoreFailure(code: "permission_denied", message: "MCP tools through the API need a named API key with the mcp scope.")
    }
    return id
  }

  /// The function name a tool is offered as: `mcp__<server>__<tool>`, other characters as `_`.
  static func functionName(server: String, tool: String) -> String {
    func clean(_ text: String) -> String {
      String(text.unicodeScalars.map { scalar -> Character in
        let value = scalar.value
        let allowed = (48...57).contains(value) || (65...90).contains(value) || (97...122).contains(value) || value == 95 || value == 45
        return allowed ? Character(scalar) : "_"
      })
    }
    return String(("mcp__" + clean(server) + "__" + clean(tool)).prefix(128))
  }
}

/// One API request's MCP servers: their tools as functions, and the calls run through the broker.
final class APIMCPSession: @unchecked Sendable {
  struct Target: Sendable { let server: String; let tool: String }

  let servers: [APIMCPServer]
  private let broker: EngineAPIToolBroker
  private let keyID: String
  private let requestID: String
  private(set) var functions: [[String: Any]] = []
  private(set) var targets: [String: Target] = [:]
  /// Responses `mcp_list_tools` items.
  private(set) var listItems: [[String: Any]] = []

  init(servers: [APIMCPServer], broker: EngineAPIToolBroker, keyID: String, requestID: String) {
    self.servers = servers; self.broker = broker; self.keyID = keyID; self.requestID = requestID
  }

  /// Called with each Responses output item as soon as it is final (the `mcp_list_tools` items after
  /// listing, each `mcp_call` once its result is known); the background journal records them.
  var onItem: (@Sendable ([String: Any]) -> Void)?

  /// Lists each server's tools (narrowed by `allowed_tools`) and offers them as functions.
  func list() async throws {
    for server in servers {
      let tools = try await broker.list(keyID: keyID, requestID: requestID, server: server.label)
        .filter { server.allowedTools?.contains($0.name) ?? true }
      var listed: [[String: Any]] = []
      for tool in tools {
        let name = APIMCPTools.functionName(server: server.label, tool: tool.name)
        guard targets[name] == nil else { continue }
        // MCP input schemas are object schemas; an empty one ({}) means "no arguments". A tool whose
        // schema is not an object schema is not offered.
        var schema = (try? JSONSerialization.jsonObject(with: tool.inputSchema)) as? [String: Any] ?? [:]
        if schema["type"] == nil { schema["type"] = "object" }
        guard schema["type"] as? String == "object" else { continue }
        targets[name] = Target(server: server.label, tool: tool.name)
        var function: [String: Any] = ["name": name, "parameters": schema]
        if let description = tool.description { function["description"] = description }
        functions.append(["type": "function", "function": function])
        var item: [String: Any] = ["name": tool.name, "input_schema": schema]
        if let description = tool.description { item["description"] = description }
        listed.append(item)
      }
      let listItem: [String: Any] = ["id": "mcpl_" + ResponsesAPI.randomID(), "type": "mcp_list_tools", "server_label": server.label, "tools": listed]
      listItems.append(listItem)
      onItem?(listItem)
    }
  }

  func isMCP(_ call: LocalToolCall) -> Bool { targets[call.name] != nil }

  struct Ran {
    let responsesItem: [String: Any]
    let lmStudioItem: [String: Any]
    let resultText: String
  }

  func run(_ call: LocalToolCall) async -> Ran {
    guard let target = targets[call.name] else {
      return Ran(responsesItem: [:], lmStudioItem: [:], resultText: "Refused: unknown tool.")
    }
    let outcome = await broker.call(keyID: keyID, requestID: requestID, server: target.server, tool: target.tool, arguments: call.arguments)
    var item: [String: Any] = ["id": "mcp_" + ResponsesAPI.randomID(), "type": "mcp_call", "server_label": target.server,
      "name": target.tool, "arguments": call.arguments]
    var lm: [String: Any] = ["type": "tool_call", "tool": target.tool, "arguments": call.arguments,
      "provider_info": ["type": "plugin", "plugin_id": "mcp/" + target.server]]
    let text: String
    switch outcome {
    case .output(let output, let parts):
      text = output; item["output"] = output; item["error"] = NSNull(); lm["output"] = output
      if !parts.sources.isEmpty {
        item["sources"] = EngineAPIToolBroker.ToolParts.json(parts.sources); lm["sources"] = item["sources"]
      }
      if !parts.artifacts.isEmpty {
        item["artifacts"] = EngineAPIToolBroker.ToolParts.json(parts.artifacts); lm["artifacts"] = item["artifacts"]
      }
    case .refused(let message):
      text = "Refused: " + message; item["output"] = NSNull(); item["error"] = text; lm["output"] = text
    }
    return Ran(responsesItem: item, lmStudioItem: lm, resultText: text)
  }

  struct Finished {
    let completion: LocalChatCompletion
    let responsesItems: [[String: Any]]
    let lmStudioItems: [[String: Any]]
    let exhausted: Bool
  }

  /// Model, tools, model … until the model answers without MCP calls (at most 8 rounds of calls).
  /// `body` is the Chat Completions body with the caller's function tools; usage is summed.
  func loop(body: [String: Any], model: String, responder: any LocalModelResponding, allowsModelLoad: Bool) async throws -> Finished {
    var messages = body["messages"] as? [[String: Any]] ?? []
    let callerTools = body["tools"] as? [[String: Any]] ?? []
    var responses: [[String: Any]] = [], studio: [[String: Any]] = []
    var promptTokens = 0, outputTokens = 0, cached = 0
    var round = 0
    while true {
      try Task.checkCancellation()
      var next = body
      next["messages"] = messages
      next["tools"] = callerTools + functions
      var request = try LocalAPIRequest(body: JSONSerialization.data(withJSONObject: next), anthropic: false)
      if !allowsModelLoad { request.inference.allowsModelLoad = false }
      let completion = try await responder.complete(model: model, request: request.inference)
      try request.inference.validateCompletion(completion)
      promptTokens += completion.promptTokens; outputTokens += completion.outputTokens; cached += completion.cachedPromptTokens
      let calls = completion.toolCalls
      let onlyMCP = !calls.isEmpty && calls.allSatisfy(isMCP)
      if !onlyMCP || round >= APIMCPTools.maximumRounds {
        // The 9th round's calls are not run: the answer ends incomplete.
        var total = LocalChatCompletion(text: completion.text, promptTokens: promptTokens, outputTokens: outputTokens,
          finishReason: onlyMCP ? "length" : completion.finishReason, toolCalls: onlyMCP ? [] : calls,
          stopSequence: completion.stopSequence, cachedPromptTokens: cached)
        total.reasoning = completion.reasoning
        return Finished(completion: total, responsesItems: responses, lmStudioItems: studio, exhausted: onlyMCP)
      }
      messages.append(["role": "assistant", "content": completion.text, "tool_calls": calls.map(\.wire)])
      for call in calls {
        let ran = await run(call)
        responses.append(ran.responsesItem)
        onItem?(ran.responsesItem)
        studio.append(ran.lmStudioItem)
        messages.append(["role": "tool", "tool_call_id": call.id, "content": ran.resultText])
      }
      round += 1
    }
  }
}
