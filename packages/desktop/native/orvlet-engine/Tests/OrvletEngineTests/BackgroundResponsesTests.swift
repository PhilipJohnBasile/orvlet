// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import CryptoKit
import Foundation
import Testing
@testable import OrvletEngine

/// Durable background Responses (specs/openai-responses-hosted-tools.md, wave-5 addendum):
/// create → poll → completed, restart resume under the same id, duplicate-completion rejection,
/// cancel/expiry with retained partial output, one MCP tool effect across restart, and named
/// refusal of provider-hosted tool types.
private final class BackgroundResponder: LocalModelResponding, @unchecked Sendable {
  let lock = NSLock()
  var pieces = ["Hello ", "background ", "world"]
  var delayMilliseconds = 0
  var completions: [LocalChatCompletion] = []
  private(set) var streamCalls = 0

  func modelIdentifiers() async -> [String] { ["fixture-model"] }
  func modelListing() async -> [LocalModelListing] { [.init(id: "fixture-model", loaded: true, format: "mlx", contextTokens: 4096)] }
  func complete(model: String, messages: [LocalChatMessage], maxTokens: Int?, temperature: Double?) async throws -> LocalChatCompletion {
    throw CoreFailure(code: "unavailable_capability", message: "unused")
  }
  func stream(model: String, messages: [LocalChatMessage], maxTokens: Int?, temperature: Double?) async throws -> LocalModelStream {
    throw CoreFailure(code: "unavailable_capability", message: "unused")
  }
  func complete(model: String, request: LocalInferenceRequest) async throws -> LocalChatCompletion {
    lock.withLock { completions.isEmpty ? LocalChatCompletion(text: "done", promptTokens: 1, outputTokens: 1) : completions.removeFirst() }
  }
  func stream(model: String, request: LocalInferenceRequest) async throws -> LocalModelStream {
    let (pieces, delay) = lock.withLock { () -> ([String], Int) in
      streamCalls += 1
      return (pieces, delayMilliseconds)
    }
    let text = pieces.joined()
    let completion = LocalChatCompletion(text: text, promptTokens: 10, outputTokens: 3, finishReason: "stop")
    let (events, continuation) = AsyncThrowingStream<LocalModelStreamEvent, Error>.makeStream()
    let producer = Task {
      do {
        for (index, piece) in pieces.enumerated() {
          if index > 0, delay > 0 { try await Task.sleep(for: .milliseconds(delay)) }
          try Task.checkCancellation()
          continuation.yield(.text(piece))
        }
        continuation.yield(.completion(completion))
        continuation.finish()
      } catch { continuation.finish() }
    }
    return LocalModelStream(events: events, cancel: { producer.cancel() }, wait: { _ = await producer.value })
  }
  var streams: Int { lock.withLock { streamCalls } }
}

/// Stands in for Main's tool broker peer: answers list/call at once and records every call.
private final class BackgroundFakeMain: @unchecked Sendable {
  let lock = NSLock()
  var events: [[String: Any]] = []
  var broker: EngineAPIToolBroker!

  init() { broker = EngineAPIToolBroker(send: { [weak self] message in self?.receive(message) }) }

  private func receive(_ message: [String: Any]) {
    guard let event = message["apiTools"] as? [String: Any], let id = event["id"] as? String else { return }
    lock.withLock { events.append(event) }
    switch event["op"] as? String {
    case "list":
      let schema = APIJSONValue.object(["type": .string("object"), "properties": .object(["path": .object(["type": .string("string")])])])
      broker.resolve(.init(id: id, tools: [.init(name: "read_file", description: "Read a file", inputSchema: schema)], output: nil, refused: nil))
    case "call":
      broker.resolve(.init(id: id, tools: nil, output: "contents", refused: nil))
    default: break
    }
  }

  var callCount: Int { lock.withLock { events.count { $0["op"] as? String == "call" } } }
}


/// Main's tool broker peer for the row-1499 tool-parts case: the first call answers at once with
/// sources and an image artifact; the second waits until `releaseHeld()` (or is never answered).
private final class PartsFakeMain: @unchecked Sendable {
  let lock = NSLock()
  var calls = 0
  var held: String?
  var cancels = 0
  var broker: EngineAPIToolBroker!
  static let image = Data([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4])
  static var imageSHA256: String { SHA256.hash(data: image).map { String(format: "%02x", $0) }.joined() }

  init() { broker = EngineAPIToolBroker(send: { [weak self] message in self?.receive(message) }) }

  private func receive(_ message: [String: Any]) {
    guard let event = message["apiTools"] as? [String: Any], let id = event["id"] as? String else { return }
    switch event["op"] as? String {
    case "list":
      let schema = APIJSONValue.object(["type": .string("object"), "properties": .object(["query": .object(["type": .string("string")])])])
      broker.resolve(.init(id: id, tools: [.init(name: "search_notes", description: "Search notes", inputSchema: schema),
        .init(name: "render_chart", description: "Render a chart", inputSchema: schema)], output: nil, refused: nil))
    case "call":
      let index = lock.withLock { () -> Int in calls += 1; return calls }
      if index == 1 {
        broker.resolve(.init(id: id, tools: nil, output: "Found 1 note: tides.md", refused: nil,
          sources: [.object(["type": .string("resource_link"), "uri": .string("file:///notes/tides.md"), "title": .string("Tides")])],
          artifacts: [.object(["type": .string("image"), "mimeType": .string("image/png"), "sha256": .string(Self.imageSHA256),
            "bytes": .number(Double(Self.image.count)), "data": .string(Self.image.base64EncodedString())])]))
      } else {
        lock.withLock { held = id }
      }
    case "cancel":
      lock.withLock { cancels += 1 }
    default: break
    }
  }

  var heldCall: String? { lock.withLock { held } }
  func releaseHeld() {
    guard let id = lock.withLock({ held }) else { return }
    broker.resolve(.init(id: id, tools: nil, output: "chart rendered", refused: nil,
      artifacts: [.object(["type": .string("image"), "mimeType": .string("image/png"), "sha256": .string(Self.imageSHA256),
        "bytes": .number(Double(Self.image.count)), "dataOmitted": .bool(true)])]))
  }
}

@Suite(.serialized) struct BackgroundResponsesTests {
  static let token = String(repeating: "7", count: 64)
  static let keyID = "uk_00000000000000b9"
  static let secret = String(repeating: "f", count: 64)

  private func stateDirectory() -> String {
    FileManager.default.temporaryDirectory.appendingPathComponent("orvlet-bg-\(UUID().uuidString)").path
  }

  private func call(_ port: UInt16, _ method: String, _ path: String, _ object: Any? = nil,
    headers: [String: String] = [:]) async throws -> (status: Int, json: [String: Any], text: String) {
    var request = URLRequest(url: URL(string: "http://127.0.0.1:\(port)\(path)")!)
    request.httpMethod = method
    request.setValue("Bearer \(Self.token)", forHTTPHeaderField: "Authorization")
    if object != nil { request.setValue("application/json", forHTTPHeaderField: "Content-Type") }
    for (name, value) in headers { request.setValue(value, forHTTPHeaderField: name) }
    request.httpBody = try object.map { try JSONSerialization.data(withJSONObject: $0) }
    let (data, response) = try await sessionData(for: request)
    return ((response as? HTTPURLResponse)?.statusCode ?? 0,
      (try? JSONSerialization.jsonObject(with: data) as? [String: Any]) ?? [:], String(decoding: data, as: UTF8.self))
  }

  /// Polls until the status is one of `wanted` (or ~10 s pass), returning the last object seen.
  private func poll(_ port: UInt16, _ id: String, until wanted: Set<String>) async throws -> [String: Any] {
    var last: [String: Any] = [:]
    for _ in 0..<200 {
      let reply = try await call(port, "GET", "/v1/responses/\(id)")
      last = reply.json
      if let status = reply.json["status"] as? String, wanted.contains(status) { return reply.json }
      try await Task.sleep(for: .milliseconds(50))
    }
    return last
  }

  private func start(_ server: LocalModelServer) throws -> UInt16 {
    try server.start()
    return UInt16(try #require(server.endpoint?.port))
  }

  @Test func createPollsToCompletedWithOrderedReplayedEvents() async throws {
    let directory = stateDirectory()
    defer { try? FileManager.default.removeItem(atPath: directory) }
    let fake = BackgroundResponder()
    let server = LocalModelServer(responder: fake, port: 0, accessToken: Self.token, stateDirectory: directory)
    let port = try start(server)
    defer { try? server.stop() }

    let created = try await call(port, "POST", "/v1/responses", ["input": "hi", "background": true])
    #expect(created.status == 200, "\(created.text)")
    #expect(created.json["background"] as? Bool == true)
    #expect(["queued", "in_progress"].contains(created.json["status"] as? String ?? ""))
    let id = try #require(created.json["id"] as? String)

    let done = try await poll(port, id, until: ["completed"])
    #expect(done["status"] as? String == "completed")
    #expect(done["id"] as? String == id)
    #expect(done["output_text"] as? String == "Hello background world")

    // Persisted events replay in sequence order with no gaps or duplicates.
    let replay = try await call(port, "GET", "/v1/responses/\(id)?stream=true")
    #expect(replay.status == 200, "\(replay.text)")
    let events = replay.text.split(separator: "\n").filter { $0.hasPrefix("data: ") }
      .compactMap { try? JSONSerialization.jsonObject(with: Data($0.dropFirst(6).utf8)) as? [String: Any] }
    let sequences = events.compactMap { $0["sequence_number"] as? Int }
    #expect(!sequences.isEmpty)
    #expect(sequences == Array(0..<sequences.count), "monotonic from 0, no gaps or duplicates: \(sequences)")
    #expect(events.first?["type"] as? String == "response.created")
    #expect(events.last?["type"] as? String == "response.completed")
    let tail = try await call(port, "GET", "/v1/responses/\(id)?stream=true&starting_after=1")
    let tailSequences = tail.text.split(separator: "\n").filter { $0.hasPrefix("data: ") }
      .compactMap { (try? JSONSerialization.jsonObject(with: Data($0.dropFirst(6).utf8)) as? [String: Any])?["sequence_number"] as? Int }
    #expect(tailSequences == Array(2..<sequences.count))

    // A duplicate terminal write is rejected and the record is unchanged.
    let store = try #require(server.backgroundStore)
    let record = try #require(await store.record(id))
    let forged = try JSONSerialization.data(withJSONObject: ["id": id, "status": "completed", "output_text": "forged"])
    #expect(!(await store.finish(id, generation: record.generation, status: "completed", response: forged)),
      "terminal states are write-once")
    #expect(!(await store.finish(id, generation: record.generation + 99, status: "failed", response: forged)))
    let reread = try await call(port, "GET", "/v1/responses/\(id)")
    #expect(reread.json["output_text"] as? String == "Hello background world")
  }

  @Test func backgroundSurvivesRestartAndCompletesUnderTheSameID() async throws {
    let directory = stateDirectory()
    defer { try? FileManager.default.removeItem(atPath: directory) }
    let slow = BackgroundResponder()
    slow.delayMilliseconds = 400
    let first = LocalModelServer(responder: slow, port: 0, accessToken: Self.token, stateDirectory: directory)
    let firstPort = try start(first)
    let created = try await call(firstPort, "POST", "/v1/responses", ["input": "hi", "background": true])
    let id = try #require(created.json["id"] as? String)
    _ = try await poll(firstPort, id, until: ["in_progress"])
    try first.stop()

    // A new engine on the same state directory resumes the same id to completion.
    let fast = BackgroundResponder()
    let second = LocalModelServer(responder: fast, port: 0, accessToken: Self.token, stateDirectory: directory)
    let secondPort = try start(second)
    defer { try? second.stop() }
    let done = try await poll(secondPort, id, until: ["completed", "failed"])
    #expect(done["status"] as? String == "completed", "\(done)")
    #expect(done["id"] as? String == id)
    #expect(done["output_text"] as? String == "Hello background world")
    #expect(fast.streams >= 1, "the restarted engine regenerated the response")
  }

  @Test func cancelStopsWorkRetainsPartialAndRejectsTheLateCompletion() async throws {
    let directory = stateDirectory()
    defer { try? FileManager.default.removeItem(atPath: directory) }
    let fake = BackgroundResponder()
    fake.delayMilliseconds = 300
    let server = LocalModelServer(responder: fake, port: 0, accessToken: Self.token, stateDirectory: directory)
    let port = try start(server)
    defer { try? server.stop() }

    let created = try await call(port, "POST", "/v1/responses", ["input": "hi", "background": true])
    let id = try #require(created.json["id"] as? String)
    // Wait until some partial text exists.
    var partial = ""
    for _ in 0..<100 where partial.isEmpty {
      let seen = try await call(port, "GET", "/v1/responses/\(id)")
      partial = seen.json["output_text"] as? String ?? ""
      if partial.isEmpty { try await Task.sleep(for: .milliseconds(50)) }
    }
    #expect(partial == "Hello ", "first piece streamed before cancel: \(partial)")

    let cancelled = try await call(port, "POST", "/v1/responses/\(id)/cancel")
    #expect(cancelled.status == 200, "\(cancelled.text)")
    #expect(cancelled.json["status"] as? String == "cancelled")
    #expect(cancelled.json["output_text"] as? String == "Hello ", "truthful partial retained")
    // Idempotent: cancelling a terminal response returns it unchanged.
    let again = try await call(port, "POST", "/v1/responses/\(id)/cancel")
    #expect(again.json["status"] as? String == "cancelled")
    #expect(again.json["output_text"] as? String == "Hello ")
    // The stopped generation never overwrites the cancelled record.
    try await Task.sleep(for: .milliseconds(800))
    let after = try await call(port, "GET", "/v1/responses/\(id)")
    #expect(after.json["status"] as? String == "cancelled")
    #expect(after.json["output_text"] as? String == "Hello ")
  }

  @Test func expiryStopsWorkAndRetainsPartial() async throws {
    let directory = stateDirectory()
    defer { try? FileManager.default.removeItem(atPath: directory) }
    let fake = BackgroundResponder()
    fake.delayMilliseconds = 600
    let server = LocalModelServer(responder: fake, port: 0, accessToken: Self.token, stateDirectory: directory,
      backgroundTTLSeconds: 1)
    let port = try start(server)
    defer { try? server.stop() }

    let created = try await call(port, "POST", "/v1/responses", ["input": "hi", "background": true])
    let id = try #require(created.json["id"] as? String)
    let expired = try await poll(port, id, until: ["expired", "completed"])
    #expect(expired["status"] as? String == "expired", "\(expired)")
    let retained = expired["output_text"] as? String ?? ""
    #expect(retained.hasPrefix("Hello ") && retained != "Hello background world",
      "truthful partial output retained past expiry: \(retained)")
    try await Task.sleep(for: .milliseconds(900))
    let after = try await call(port, "GET", "/v1/responses/\(id)")
    #expect(after.json["status"] as? String == "expired", "the late completion was rejected as stale")
    #expect(after.json["output_text"] as? String == retained, "the expired record never changed again")
  }

  @Test func hostedOnlyToolsAreRefusedByNameAndFunctionToolsStillRun() async throws {
    let directory = stateDirectory()
    defer { try? FileManager.default.removeItem(atPath: directory) }
    let fake = BackgroundResponder()
    let server = LocalModelServer(responder: fake, port: 0, accessToken: Self.token, stateDirectory: directory)
    let port = try start(server)
    defer { try? server.stop() }

    for (type, background) in [("web_search", false), ("file_search", true), ("code_interpreter", true), ("image_generation", false)] {
      var body: [String: Any] = ["input": "hi", "tools": [["type": type]]]
      if background { body["background"] = true }
      let refused = try await call(port, "POST", "/v1/responses", body)
      #expect(refused.status == 400, "\(type): \(refused.text)")
      #expect(refused.text.contains("'\(type)' is a provider-hosted tool"), "\(type) named: \(refused.text)")
    }
    // A plain function tool is still accepted in background mode.
    let tools: [[String: Any]] = [["type": "function", "name": "weather", "parameters": ["type": "object", "properties": [:]]]]
    let created = try await call(port, "POST", "/v1/responses", ["input": "hi", "background": true, "tools": tools])
    #expect(created.status == 200, "\(created.text)")
    let id = try #require(created.json["id"] as? String)
    #expect(try await poll(port, id, until: ["completed", "failed"])["status"] as? String == "completed")

    // Refused rather than downgraded combinations.
    #expect(try await call(port, "POST", "/v1/responses", ["input": "hi", "background": true, "stream": true]).status == 400)
    #expect(try await call(port, "POST", "/v1/responses", ["input": "hi", "background": true, "store": false]).status == 400)
  }

  @Test func backgroundWithoutAStateDirectoryIsRefusedByName() async throws {
    let server = LocalModelServer(responder: BackgroundResponder(), port: 0, accessToken: Self.token)
    let port = try start(server)
    defer { try? server.stop() }
    let refused = try await call(port, "POST", "/v1/responses", ["input": "hi", "background": true])
    #expect(refused.status == 400)
    #expect(refused.text.contains("state directory"), "\(refused.text)")
    // Foreground responses are unaffected.
    #expect(try await call(port, "POST", "/v1/responses", ["input": "hi"]).status == 200)
  }

  @Test func anApprovedMCPToolRunsExactlyOnceAcrossCompletionAndRestart() async throws {
    let directory = stateDirectory()
    defer { try? FileManager.default.removeItem(atPath: directory) }
    let toolCall = LocalToolCall(id: "call_1", name: "mcp__files__read_file", arguments: #"{"path":"a.txt"}"#)
    let fake = BackgroundResponder()
    fake.completions = [LocalChatCompletion(text: "", promptTokens: 10, outputTokens: 5, finishReason: "tool_calls", toolCalls: [toolCall]),
      LocalChatCompletion(text: "The file says hello.", promptTokens: 20, outputTokens: 6)]
    let main = BackgroundFakeMain()
    let table = EngineKeyTable()
    table.replace(.named, with: [.init(id: Self.keyID, kind: .named,
      digest: Array(SHA256.hash(data: Data("x".utf8))), scopes: [.inference, .mcp], expiresAt: nil)])
    func attach(_ server: LocalModelServer) {
      server.apiKeyTable = table
      server.apiToolBroker = main.broker
      server.apiGatewaySecret = Self.secret
    }
    let headers = ["X-Orvlet-Api-Key-Id": Self.keyID, "X-Orvlet-Gateway-Secret": Self.secret]

    let first = LocalModelServer(responder: fake, port: 0, accessToken: Self.token, stateDirectory: directory)
    attach(first)
    let firstPort = try start(first)
    let created = try await call(firstPort, "POST", "/v1/responses",
      ["model": "fixture-model", "input": "Read a.txt", "background": true,
        "tools": [["type": "mcp", "server_label": "files", "allowed_tools": ["read_file"]]]], headers: headers)
    #expect(created.status == 200, "\(created.text)")
    let id = try #require(created.json["id"] as? String)
    let done = try await poll(firstPort, id, until: ["completed", "failed"])
    #expect(done["status"] as? String == "completed", "\(done)")
    #expect(done["output_text"] as? String == "The file says hello.")
    #expect(main.callCount == 1, "the approved local tool ran once")
    try first.stop()

    // A restart serves the durable completion without re-running the tool.
    let second = LocalModelServer(responder: BackgroundResponder(), port: 0, accessToken: Self.token, stateDirectory: directory)
    attach(second)
    let secondPort = try start(second)
    defer { try? second.stop() }
    let reread = try await poll(secondPort, id, until: ["completed", "failed"])
    #expect(reread["status"] as? String == "completed")
    #expect(reread["output_text"] as? String == "The file says hello.")
    #expect(main.callCount == 1, "no duplicated tool effect after restart")
  }

  private func partsServer(_ directory: String, _ fake: BackgroundResponder, _ main: PartsFakeMain) throws -> (LocalModelServer, UInt16) {
    let table = EngineKeyTable()
    table.replace(.named, with: [.init(id: Self.keyID, kind: .named,
      digest: Array(SHA256.hash(data: Data("x".utf8))), scopes: [.inference, .mcp], expiresAt: nil)])
    let server = LocalModelServer(responder: fake, port: 0, accessToken: Self.token, stateDirectory: directory)
    server.apiKeyTable = table
    server.apiToolBroker = main.broker
    server.apiGatewaySecret = Self.secret
    return (server, try start(server))
  }

  private func partsResponder() -> BackgroundResponder {
    let fake = BackgroundResponder()
    fake.completions = [
      LocalChatCompletion(text: "", promptTokens: 10, outputTokens: 5, finishReason: "tool_calls",
        toolCalls: [LocalToolCall(id: "call_1", name: "mcp__notes__search_notes", arguments: #"{"query":"tides"}"#)]),
      LocalChatCompletion(text: "", promptTokens: 20, outputTokens: 5, finishReason: "tool_calls",
        toolCalls: [LocalToolCall(id: "call_2", name: "mcp__notes__render_chart", arguments: #"{"query":"tides"}"#)]),
      LocalChatCompletion(text: "Tides are in tides.md; chart attached.", promptTokens: 30, outputTokens: 8),
    ]
    return fake
  }

  private func events(_ text: String) -> [[String: Any]] {
    text.split(separator: "\n").filter { $0.hasPrefix("data: ") }
      .compactMap { try? JSONSerialization.jsonObject(with: Data($0.dropFirst(6).utf8)) as? [String: Any] }
  }

  private static var partsBody: [String: Any] { ["model": "fixture-model", "input": "Find tide notes and chart them", "background": true,
    "tools": [["type": "mcp", "server_label": "notes"]]] }

  @Test func toolSourcesAndArtifactsAreJournaledAsTheyHappenAndKeptInTheFinalObject() async throws {
    let directory = stateDirectory()
    defer { try? FileManager.default.removeItem(atPath: directory) }
    let main = PartsFakeMain()
    let (server, port) = try partsServer(directory, partsResponder(), main)
    defer { try? server.stop() }
    let headers = ["X-Orvlet-Api-Key-Id": Self.keyID, "X-Orvlet-Gateway-Secret": Self.secret]
    let created = try await call(port, "POST", "/v1/responses", Self.partsBody, headers: headers)
    #expect(created.status == 200, "\(created.text)")
    let id = try #require(created.json["id"] as? String)

    // While the second call waits, the first call is already journaled with its parts.
    for _ in 0..<200 where main.heldCall == nil { try await Task.sleep(for: .milliseconds(20)) }
    #expect(main.heldCall != nil, "the second tool call reached Main")
    let midway = try await call(port, "GET", "/v1/responses/\(id)")
    #expect(midway.json["status"] as? String == "in_progress", "\(midway.text)")
    let partial = midway.json["output"] as? [[String: Any]] ?? []
    #expect(partial.map { $0["type"] as? String ?? "" } == ["mcp_list_tools", "mcp_call"], "\(partial)")
    let firstCall = try #require(partial.last)
    #expect((firstCall["sources"] as? [[String: Any]])?.first?["uri"] as? String == "file:///notes/tides.md")
    #expect((firstCall["artifacts"] as? [[String: Any]])?.first?["sha256"] as? String == PartsFakeMain.imageSHA256)
    let early = events(try await call(port, "GET", "/v1/responses/\(id)?stream=true").text)
    #expect(early.contains { $0["type"] as? String == "response.output_item.done"
      && ($0["item"] as? [String: Any])?["type"] as? String == "mcp_call" }, "the call event is persisted before the response ends")

    main.releaseHeld()
    let done = try await poll(port, id, until: ["completed", "failed"])
    #expect(done["status"] as? String == "completed", "\(done)")
    let output = done["output"] as? [[String: Any]] ?? []
    #expect(output.map { $0["type"] as? String ?? "" } == ["mcp_list_tools", "mcp_call", "mcp_call", "message"], "\(output)")
    let artifact = try #require((output[1]["artifacts"] as? [[String: Any]])?.first)
    #expect(Data(base64Encoded: artifact["data"] as? String ?? "") == PartsFakeMain.image)
    #expect((output[2]["artifacts"] as? [[String: Any]])?.first?["dataOmitted"] as? Bool == true)
    #expect(output[2]["sources"] == nil, "no empty sources array")

    let replay = events(try await call(port, "GET", "/v1/responses/\(id)?stream=true").text)
    let sequences = replay.compactMap { $0["sequence_number"] as? Int }
    #expect(sequences == Array(0..<sequences.count), "one monotonic sequence: \(sequences)")
    #expect(replay.first?["type"] as? String == "response.created")
    #expect(replay.filter { $0["type"] as? String == "response.created" }.count == 1)
    #expect(replay.last?["type"] as? String == "response.completed")
    let doneItems = replay.filter { $0["type"] as? String == "response.output_item.done" }
      .compactMap { $0["item"] as? [String: Any] }
    #expect(doneItems.map { $0["type"] as? String ?? "" } == ["mcp_list_tools", "mcp_call", "mcp_call", "message"])
    #expect((doneItems[1]["sources"] as? [[String: Any]])?.first?["title"] as? String == "Tides")
  }

  @Test func cancellingDuringALaterToolRoundKeepsEarlierSourcesAndArtifacts() async throws {
    let directory = stateDirectory()
    defer { try? FileManager.default.removeItem(atPath: directory) }
    let main = PartsFakeMain()
    let (server, port) = try partsServer(directory, partsResponder(), main)
    defer { try? server.stop() }
    let headers = ["X-Orvlet-Api-Key-Id": Self.keyID, "X-Orvlet-Gateway-Secret": Self.secret]
    let created = try await call(port, "POST", "/v1/responses", Self.partsBody, headers: headers)
    let id = try #require(created.json["id"] as? String)
    for _ in 0..<200 where main.heldCall == nil { try await Task.sleep(for: .milliseconds(20)) }
    #expect(main.heldCall != nil)

    let cancelled = try await call(port, "POST", "/v1/responses/\(id)/cancel")
    #expect(cancelled.json["status"] as? String == "cancelled", "\(cancelled.text)")
    let output = cancelled.json["output"] as? [[String: Any]] ?? []
    #expect(output.map { $0["type"] as? String ?? "" } == ["mcp_list_tools", "mcp_call"], "\(output)")
    #expect((output[1]["sources"] as? [[String: Any]])?.first?["uri"] as? String == "file:///notes/tides.md")
    #expect((output[1]["artifacts"] as? [[String: Any]])?.first?["sha256"] as? String == PartsFakeMain.imageSHA256)
    for _ in 0..<100 where main.lock.withLock({ main.cancels }) == 0 { try await Task.sleep(for: .milliseconds(20)) }
    #expect(main.lock.withLock { main.cancels } >= 1, "Main was told the pending call is cancelled")
    // A late answer for the cancelled call changes nothing.
    main.releaseHeld()
    try await Task.sleep(for: .milliseconds(300))
    let after = try await call(port, "GET", "/v1/responses/\(id)")
    #expect(after.json["status"] as? String == "cancelled")
    #expect((after.json["output"] as? [[String: Any]])?.count == 2)
  }

  @Test func anEngineStopDuringAToolRoundIsReportedInterruptedWithItsEarlierToolPartsAfterRestart() async throws {
    let directory = stateDirectory()
    defer { try? FileManager.default.removeItem(atPath: directory) }
    let main = PartsFakeMain()
    let (first, port) = try partsServer(directory, partsResponder(), main)
    let headers = ["X-Orvlet-Api-Key-Id": Self.keyID, "X-Orvlet-Gateway-Secret": Self.secret]
    let created = try await call(port, "POST", "/v1/responses", Self.partsBody, headers: headers)
    let id = try #require(created.json["id"] as? String)
    for _ in 0..<200 where main.heldCall == nil { try await Task.sleep(for: .milliseconds(20)) }
    #expect(main.heldCall != nil)
    // A graceful engine stop while the second call waits: nothing terminal is written by the stop.
    try first.stop()
    try await Task.sleep(for: .milliseconds(200))
    let (second, secondPort) = try partsServer(directory, BackgroundResponder(), PartsFakeMain())
    defer { try? second.stop() }
    let after = try await poll(secondPort, id, until: ["failed", "completed", "cancelled"])
    #expect(after["status"] as? String == "failed", "\(after)")
    #expect((after["error"] as? [String: Any])?["code"] as? String == "interrupted", "\(after["error"] ?? "none")")
    let output = after["output"] as? [[String: Any]] ?? []
    #expect(output.map { $0["type"] as? String ?? "" } == ["mcp_list_tools", "mcp_call"], "\(output)")
    #expect((output.last?["sources"] as? [[String: Any]])?.first?["uri"] as? String == "file:///notes/tides.md")
    #expect(main.calls == 2, "the held call was never answered and nothing was replayed")
  }
}
