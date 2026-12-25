// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import CryptoKit
import Foundation
import Testing
@testable import OrvletEngine

/// Answers with a scripted list of completions and records every request it gets.
private final class ScriptedResponder: LocalModelResponding, @unchecked Sendable {
  let lock = NSLock()
  var script: [LocalChatCompletion]
  var requests: [LocalInferenceRequest] = []
  var repeatLast = false

  init(_ script: [LocalChatCompletion]) { self.script = script }

  func modelIdentifiers() async -> [String] { ["fixture-model"] }
  func modelListing() async -> [LocalModelListing] { [.init(id: "fixture-model", loaded: true, format: "mlx", contextTokens: 4096)] }
  func complete(model: String, messages: [LocalChatMessage], maxTokens: Int?, temperature: Double?) async throws -> LocalChatCompletion {
    throw CoreFailure(code: "unavailable_capability", message: "unused")
  }
  func stream(model: String, messages: [LocalChatMessage], maxTokens: Int?, temperature: Double?) async throws -> LocalModelStream {
    throw CoreFailure(code: "unavailable_capability", message: "unused")
  }
  func complete(model: String, request: LocalInferenceRequest) async throws -> LocalChatCompletion {
    lock.withLock {
      requests.append(request)
      if script.count > 1 || !repeatLast { return script.isEmpty ? LocalChatCompletion(text: "done", promptTokens: 1, outputTokens: 1) : script.removeFirst() }
      // A real model names each call anew; the ids must stay unique across rounds.
      let base = script[0]
      return LocalChatCompletion(text: base.text, promptTokens: base.promptTokens, outputTokens: base.outputTokens, finishReason: base.finishReason,
        toolCalls: base.toolCalls.map { LocalToolCall(id: "call_r\(requests.count)", name: $0.name, arguments: $0.arguments) })
    }
  }
  func stream(model: String, request: LocalInferenceRequest) async throws -> LocalModelStream {
    throw CoreFailure(code: "unavailable_capability", message: "unused")
  }
  var all: [LocalInferenceRequest] { lock.withLock { requests } }
}

/// Stands in for Main: answers `list` and `call` at once, and records every event.
private final class FakeMain: @unchecked Sendable {
  let lock = NSLock()
  var events: [[String: Any]] = []
  var refuse: String?
  var broker: EngineAPIToolBroker!

  init() {
    broker = EngineAPIToolBroker(send: { [weak self] message in self?.receive(message) })
  }

  private func receive(_ message: [String: Any]) {
    guard let event = message["apiTools"] as? [String: Any], let id = event["id"] as? String else { return }
    lock.withLock { events.append(event) }
    switch event["op"] as? String {
    case "list":
      let schema = APIJSONValue.object(["type": .string("object"), "properties": .object(["path": .object(["type": .string("string")])])])
      broker.resolve(.init(id: id, tools: [.init(name: "read_file", description: "Read a file", inputSchema: schema),
        .init(name: "write file", description: nil, inputSchema: .object([:]))], output: nil, refused: nil))
    case "call":
      if let refuse { broker.resolve(.init(id: id, tools: nil, output: nil, refused: refuse)) }
      else { broker.resolve(.init(id: id, tools: nil, output: "contents of \(event["arguments"] as? String ?? "")", refused: nil)) }
    default: break
    }
  }

  var all: [[String: Any]] { lock.withLock { events } }
}

@Suite(.serialized) struct ApiMcpToolsTests {
  static let token = String(repeating: "4", count: 64)
  static let keyID = "uk_00000000000000a1"
  /// Stands in for the key gateway's in-process secret.
  static let secret = String(repeating: "e", count: 64)

  private func table(scopes: Set<EngineKeyTable.Scope>) -> EngineKeyTable {
    let table = EngineKeyTable()
    table.replace(.named, with: [.init(id: Self.keyID, kind: .named, digest: Array(SHA256.hash(data: Data("x".utf8))), scopes: scopes, expiresAt: nil)])
    return table
  }

  private func post(_ port: UInt16, _ path: String, _ object: [String: Any], keyID: String? = ApiMcpToolsTests.keyID,
    secret: String? = ApiMcpToolsTests.secret) async throws
    -> (status: Int, json: [String: Any], text: String) {
    var request = URLRequest(url: URL(string: "http://127.0.0.1:\(port)\(path)")!)
    request.httpMethod = "POST"
    request.setValue("Bearer \(Self.token)", forHTTPHeaderField: "Authorization")
    request.setValue("application/json", forHTTPHeaderField: "Content-Type")
    if let keyID { request.setValue(keyID, forHTTPHeaderField: "X-Orvlet-Api-Key-Id") }
    if let secret { request.setValue(secret, forHTTPHeaderField: "X-Orvlet-Gateway-Secret") }
    request.httpBody = try JSONSerialization.data(withJSONObject: object)
    let (data, response) = try await sessionData(for: request)
    return ((response as? HTTPURLResponse)?.statusCode ?? 0, (try? JSONSerialization.jsonObject(with: data) as? [String: Any]) ?? [:],
      String(decoding: data, as: UTF8.self))
  }

  private func serve(_ responder: ScriptedResponder, main: FakeMain, scopes: Set<EngineKeyTable.Scope> = [.inference, .mcp],
    _ body: (UInt16) async throws -> Void) async throws {
    let server = LocalModelServer(responder: responder, port: 0, accessToken: Self.token)
    server.apiKeyTable = table(scopes: scopes)
    server.apiToolBroker = main.broker
    server.apiGatewaySecret = Self.secret
    try server.start()
    defer { try? server.stop() }
    try await body(UInt16(try #require(server.endpoint?.port)))
  }

  static let call = LocalToolCall(id: "call_1", name: "mcp__files__read_file", arguments: #"{"path":"a.txt"}"#)

  @Test func requestShapesAreValidated() throws {
    let ok = try APIMCPTools.responsesServers([["type": "mcp", "server_label": "files", "allowed_tools": ["read_file"]],
      ["type": "function", "name": "f", "parameters": ["type": "object"]]])
    #expect(ok.servers == [APIMCPServer(label: "files", allowedTools: ["read_file"])])
    #expect(ok.functions.count == 1)
    for bad: [String: Any] in [["type": "mcp", "server_label": "x", "server_url": "https://evil.example/mcp"],
      ["type": "mcp", "server_label": "x", "require_approval": "never"], ["type": "mcp", "server_label": "x", "headers": ["a": "b"]],
      ["type": "mcp", "server_label": ""], ["type": "mcp", "server_label": "x", "connector_id": "c"], ["type": "mcp", "server_label": "x", "extra": 1]] {
      #expect(throws: LocalAPIInputError.self, "\(bad)") { _ = try APIMCPTools.responsesServers([bad]) }
    }
    #expect(throws: LocalAPIInputError.self) {
      _ = try APIMCPTools.responsesServers((0..<5).map { ["type": "mcp", "server_label": "s\($0)"] })
    }
    #expect(try APIMCPTools.lmStudioServers(["mcp/files", ["type": "plugin", "id": "mcp/web", "allowed_tools": ["fetch"]]])
      == [APIMCPServer(label: "files", allowedTools: nil), APIMCPServer(label: "web", allowedTools: ["fetch"])])
    #expect(throws: LocalAPIInputError.self) { _ = try APIMCPTools.lmStudioServers(["plugin/js"]) }
    #expect(APIMCPTools.functionName(server: "my files", tool: "read.file") == "mcp__my_files__read_file")
    // Only a named key with the mcp scope.
    #expect(throws: CoreFailure.self) { _ = try APIMCPTools.authorizedKey([:], table: table(scopes: [.inference, .mcp])) }
    #expect(throws: CoreFailure.self) { _ = try APIMCPTools.authorizedKey(["x-orvlet-api-key-id": Self.keyID], table: table(scopes: [.inference])) }
    #expect(throws: CoreFailure.self) { _ = try APIMCPTools.authorizedKey(["x-orvlet-api-key-id": "ak_00000000000000a1"], table: table(scopes: [.inference, .mcp])) }
    #expect(try APIMCPTools.authorizedKey(["x-orvlet-api-key-id": Self.keyID], table: table(scopes: [.inference, .mcp])) == Self.keyID)
  }

  @Test func responsesRunToolsThroughMainAndReportTheItems() async throws {
    let responder = ScriptedResponder([LocalChatCompletion(text: "", promptTokens: 10, outputTokens: 5, finishReason: "tool_calls", toolCalls: [Self.call]),
      LocalChatCompletion(text: "The file says hello.", promptTokens: 20, outputTokens: 6)])
    let main = FakeMain()
    try await serve(responder, main: main) { port in
      let reply = try await post(port, "/v1/responses", ["model": "fixture-model", "input": "Read a.txt",
        "tools": [["type": "mcp", "server_label": "files", "allowed_tools": ["read_file"]]]])
      #expect(reply.status == 200, "\(reply.text.prefix(400))")
      let output = reply.json["output"] as? [[String: Any]] ?? []
      #expect(output.map { $0["type"] as? String } == ["mcp_list_tools", "mcp_call", "message"])
      #expect((output[0]["tools"] as? [[String: Any]])?.map { $0["name"] as? String } == ["read_file"], "allowed_tools narrows the list")
      #expect(output[1]["name"] as? String == "read_file" && output[1]["server_label"] as? String == "files")
      #expect(output[1]["output"] as? String == #"contents of {"path":"a.txt"}"#)
      #expect(reply.json["output_text"] as? String == "The file says hello.")
      #expect((reply.json["usage"] as? [String: Any])?["input_tokens"] as? Int == 30, "usage sums the rounds")
    }
    // The model saw the tool, then the result.
    let rounds = responder.all
    #expect(rounds.count == 2)
    #expect(rounds[0].tools.map(\.name) == ["mcp__files__read_file"])
    #expect(rounds[1].messages.contains { $0.role == .tool && $0.content.contains("contents of") })
    #expect(main.all.map { $0["op"] as? String } == ["list", "call"])
    #expect(main.all.allSatisfy { $0["keyId"] as? String == Self.keyID })
    #expect(main.all[1]["tool"] as? String == "read_file" && main.all[1]["server"] as? String == "files")
  }

  @Test func refusalsReachTheModelAndRoundsAreCapped() async throws {
    let main = FakeMain()
    main.refuse = "Nobody approved it in time."
    let refusing = ScriptedResponder([LocalChatCompletion(text: "", promptTokens: 1, outputTokens: 1, finishReason: "tool_calls", toolCalls: [Self.call]),
      LocalChatCompletion(text: "I could not read it.", promptTokens: 1, outputTokens: 1)])
    try await serve(refusing, main: main) { port in
      let reply = try await post(port, "/v1/responses", ["model": "fixture-model", "input": "Read", "tools": [["type": "mcp", "server_label": "files"]]])
      let call = (reply.json["output"] as? [[String: Any]])?.first { $0["type"] as? String == "mcp_call" }
      #expect(call?["error"] as? String == "Refused: Nobody approved it in time.")
    }
    #expect(refusing.all.last?.messages.contains { $0.role == .tool && $0.content == "Refused: Nobody approved it in time." } == true)

    let looping = ScriptedResponder([LocalChatCompletion(text: "", promptTokens: 1, outputTokens: 1, finishReason: "tool_calls", toolCalls: [Self.call])])
    looping.repeatLast = true
    let calm = FakeMain()
    try await serve(looping, main: calm) { port in
      let reply = try await post(port, "/v1/responses", ["model": "fixture-model", "input": "Loop", "tools": [["type": "mcp", "server_label": "files"]]])
      #expect(reply.json["status"] as? String == "incomplete")
      #expect((reply.json["incomplete_details"] as? [String: Any])?["reason"] as? String == "max_tool_rounds")
    }
    #expect(calm.all.filter { $0["op"] as? String == "call" }.count == APIMCPTools.maximumRounds)
  }

  @Test func withoutTheScopeOrKeyNothingIsAsked() async throws {
    let main = FakeMain()
    let responder = ScriptedResponder([])
    try await serve(responder, main: main, scopes: [.inference]) { port in
      let body: [String: Any] = ["model": "fixture-model", "input": "x", "tools": [["type": "mcp", "server_label": "files"]]]
      let unscoped = try await post(port, "/v1/responses", body)
      #expect(unscoped.status == 403)
      let unnamed = try await post(port, "/v1/responses", body, keyID: nil)
      #expect(unnamed.status == 403, "the LAN gateway and Orvlet itself name no key")
      // The internal token can be copied from Settings: with it, a named key id is not enough (review H1).
      let forged = try await post(port, "/v1/responses", body, secret: nil)
      #expect(forged.status == 403, "a key id without the gateway's secret is ignored")
      let wrongSecret = try await post(port, "/v1/responses", body, secret: String(repeating: "f", count: 64))
      #expect(wrongSecret.status == 403)
      let studio = try await post(port, "/api/v1/chat", ["model": "fixture-model", "input": "x", "integrations": ["mcp/files"]])
      #expect(studio.status == 403)
    }
    #expect(main.all.isEmpty)
    #expect(responder.all.isEmpty)
  }

  @Test func streamedResponsesAndLMStudioIntegrations() async throws {
    let main = FakeMain()
    let responder = ScriptedResponder([LocalChatCompletion(text: "", promptTokens: 1, outputTokens: 1, finishReason: "tool_calls", toolCalls: [Self.call]),
      LocalChatCompletion(text: "Streamed after tools.", promptTokens: 1, outputTokens: 3),
      LocalChatCompletion(text: "", promptTokens: 1, outputTokens: 1, finishReason: "tool_calls", toolCalls: [Self.call]),
      LocalChatCompletion(text: "LM Studio answer.", promptTokens: 1, outputTokens: 3)])
    try await serve(responder, main: main) { port in
      let stream = try await post(port, "/v1/responses", ["model": "fixture-model", "input": "x", "stream": true,
        "tools": [["type": "mcp", "server_label": "files"]]])
      #expect(stream.status == 200)
      #expect(stream.text.contains("event: response.created") && stream.text.contains(#""type":"mcp_call""#))
      #expect(stream.text.contains("Streamed after tools.") && stream.text.contains("event: response.completed"))
      let studio = try await post(port, "/api/v1/chat", ["model": "fixture-model", "input": "x", "integrations": ["mcp/files"]])
      #expect(studio.status == 200, "\(studio.text.prefix(300))")
      let output = studio.json["output"] as? [[String: Any]] ?? []
      #expect(output.first?["type"] as? String == "tool_call")
      #expect((output.first?["provider_info"] as? [String: Any])?["plugin_id"] as? String == "mcp/files")
      #expect(output.last?["content"] as? String == "LM Studio answer.")
    }
  }

  @Test func aCancelledCallTellsMainAndALateAnswerIsIgnored() async throws {
    let events = RecordList()
    let broker = EngineAPIToolBroker(send: { message in
      if let event = message["apiTools"] as? [String: Any] { events.add("\(event["op"] ?? "")") }
    })
    let task = Task { await broker.call(keyID: Self.keyID, requestID: "resp_x", server: "files", tool: "read_file", arguments: "{}") }
    for _ in 0..<100 where events.all.isEmpty { try await Task.sleep(for: .milliseconds(5)) }
    task.cancel()
    #expect(await task.value == .refused("The request was cancelled."))
    #expect(events.all == ["call", "cancel"])
    broker.resolve(.init(id: "at_unknown", tools: nil, output: "late", refused: nil))
    #expect(broker.pendingCount == 0)
  }
}
