// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import Network
import XCTest
@testable import OrvletEngineClient

final class OrvletEngineClientTests: XCTestCase {
  private let namedKey = "orvlet-key-0123456789abcdef-" + String(repeating: "b", count: 64)
  private let agentKey = "orvlet-agent-" + String(repeating: "c", count: 64)
  private let model = "mlx-community/Qwen3-0.6B-4bit"

  // MARK: Configuration

  func testConfigurationAcceptsOnlyTheLoopbackGatewayAndGatewayKeys() throws {
    let configuration = try OrvletEngineClient.Configuration(
      endpoint: URL(string: "http://127.0.0.1:18123/v1/")!, apiKey: namedKey, model: model)
    XCTAssertEqual(configuration.endpoint.absoluteString, "http://127.0.0.1:18123/v1")
    XCTAssertFalse(configuration.description.contains(namedKey))
    XCTAssertFalse(String(reflecting: configuration).contains(namedKey))
    XCTAssertNoThrow(try OrvletEngineClient.Configuration(endpoint: URL(string: "http://localhost:18123/v1")!, apiKey: agentKey, model: model))
    XCTAssertNoThrow(try OrvletEngineClient.Configuration(endpoint: URL(string: "http://[::1]:18123/v1")!, apiKey: agentKey, model: model))

    for endpoint in [
      "https://127.0.0.1:18123/v1", "http://192.0.2.1:18123/v1", "http://example.com:18123/v1", "http://127.0.0.1/v1",
      "http://127.0.0.1:80/v1", "http://127.0.0.1:18123/v2", "http://user:pass@127.0.0.1:18123/v1",
      "http://127.0.0.1:18123/v1?x=1", "http://127.0.0.1:18123/v1#x",
    ] {
      XCTAssertThrowsError(try OrvletEngineClient.Configuration(endpoint: URL(string: endpoint)!, apiKey: namedKey, model: model), endpoint) {
        XCTAssertEqual(($0 as? OrvletEngineClient.Failure)?.code, .invalidConfiguration)
      }
    }
    for key in [String(repeating: "a", count: 64), "orvlet-key-0123-" + String(repeating: "b", count: 64),
      "orvlet-agent-" + String(repeating: "C", count: 64), "sk-something", ""] {
      XCTAssertThrowsError(try OrvletEngineClient.Configuration(endpoint: URL(string: "http://127.0.0.1:18123/v1")!, apiKey: key, model: model)) {
        XCTAssertEqual(($0 as? OrvletEngineClient.Failure)?.code, .invalidConfiguration)
        XCTAssertFalse(($0 as? OrvletEngineClient.Failure)?.message.contains(key) == true && !key.isEmpty)
      }
    }
    for name in ["", " padded", String(repeating: "m", count: 513), "line\nbreak"] {
      XCTAssertThrowsError(try OrvletEngineClient.Configuration(endpoint: URL(string: "http://127.0.0.1:18123/v1")!, apiKey: namedKey, model: name))
    }
  }

  // MARK: Budget

  func testOverBudgetAndMalformedRequestsAreRefusedBeforeAnythingIsSent() async throws {
    let server = try await FixtureServer.start()
    defer { server.stop() }
    let client = try makeClient(server.endpoint)
    let user = OrvletEngineClient.Message(role: .user, content: "Hello")
    let refused: [OrvletEngineClient.Request] = [
      .init(messages: []),
      .init(messages: Array(repeating: user, count: 257)),
      .init(messages: [.init(role: .system, content: "Only a system message")]),
      .init(messages: [.init(role: .user, content: String(repeating: "x", count: 1025))], budget: .init(maxInputBytes: 1024)),
      .init(messages: [user], budget: .init(maxOutputTokens: 0)),
      .init(messages: [user], budget: .init(maxOutputTokens: 8193)),
      .init(messages: [user], budget: .init(maxInputBytes: 1_048_577)),
      .init(messages: [user], budget: .init(deadline: .milliseconds(500))),
      .init(messages: [user], budget: .init(deadline: .seconds(601))),
      .init(messages: [user], temperature: 2.5),
      .init(messages: [user], temperature: .nan),
    ]
    for request in refused {
      do {
        _ = try await client.complete(request)
        XCTFail("Expected a refusal for \(request)")
      } catch let failure as OrvletEngineClient.Failure {
        XCTAssertEqual(failure.code, .invalidRequest, "\(request)")
      }
    }
    XCTAssertEqual(server.requests.count, 0, "A refused request reached the Engine.")
  }

  // MARK: Answers

  func testValidatedAnswerWithUsageAndTheExactRequestSent() async throws {
    let server = try await FixtureServer.start()
    defer { server.stop() }
    let client = try makeClient(server.endpoint)
    let completion = try await client.complete(.init(
      messages: [.init(role: .system, content: "Be brief."), .init(role: .user, content: "Hello")],
      temperature: 0, budget: .init(maxOutputTokens: 16)))

    XCTAssertEqual(completion, .init(text: "Hello there", finishReason: .stop, model: model,
      usage: .init(promptTokens: 12, completionTokens: 3, cachedPromptTokens: 4)))
    let request = try XCTUnwrap(server.requests.first)
    XCTAssertEqual(request.method, "POST")
    XCTAssertEqual(request.path, "/v1/chat/completions")
    XCTAssertEqual(request.headers["authorization"], "Bearer \(namedKey)")
    XCTAssertEqual(request.headers["x-orvlet-model-load"], "never")
    XCTAssertEqual(request.headers["accept"], "text/event-stream")
    let body = try XCTUnwrap(JSONSerialization.jsonObject(with: request.body) as? [String: Any])
    XCTAssertEqual(body["model"] as? String, model)
    XCTAssertEqual(body["stream"] as? Bool, true)
    XCTAssertEqual(body["max_tokens"] as? Int, 16)
    XCTAssertEqual(body["temperature"] as? Double, 0)
    XCTAssertEqual((body["stream_options"] as? [String: Any])?["include_usage"] as? Bool, true)
    XCTAssertEqual(body["messages"] as? [[String: String]], [
      ["role": "system", "content": "Be brief."], ["role": "user", "content": "Hello"],
    ])
  }

  func testInvalidAnswersAreRefused() async throws {
    let role = FixtureServer.chunk(model: model, delta: #"{"role":"assistant"}"#)
    let text = FixtureServer.chunk(model: model, delta: #"{"content":"Hi"}"#)
    let stop = FixtureServer.chunk(model: model, delta: "{}", finish: "stop")
    let usage = #"{"model":"\#(model)","choices":[],"usage":{"prompt_tokens":5,"completion_tokens":1}}"#
    let cases: [(String, [String], OrvletEngineClient.Failure.Code)] = [
      ("reasoning", [role, FixtureServer.chunk(model: model, delta: #"{"reasoning_content":"hmm"}"#), stop, usage, "[DONE]"], .invalidResponse),
      ("tool call", [role, FixtureServer.chunk(model: model, delta: #"{"tool_calls":[{"index":0}]}"#), stop, usage, "[DONE]"], .invalidResponse),
      ("other model", [FixtureServer.chunk(model: "other/model", delta: #"{"content":"Hi"}"#), stop, usage, "[DONE]"], .invalidResponse),
      ("no usage", [role, text, stop, "[DONE]"], .invalidResponse),
      ("usage over budget", [role, text, stop,
        #"{"model":"\#(model)","choices":[],"usage":{"prompt_tokens":5,"completion_tokens":17}}"#, "[DONE]"], .invalidResponse),
      ("cached over prompt", [role, text, stop,
        #"{"model":"\#(model)","choices":[],"usage":{"prompt_tokens":5,"completion_tokens":1,"prompt_tokens_details":{"cached_tokens":6}}}"#, "[DONE]"], .invalidResponse),
      ("no done", [role, text, stop, usage], .invalidResponse),
      ("no finish", [role, text, usage, "[DONE]"], .invalidResponse),
      ("tool finish", [role, text, FixtureServer.chunk(model: model, delta: "{}", finish: "tool_calls"), usage, "[DONE]"], .invalidResponse),
      ("not json", [role, "not json", "[DONE]"], .invalidResponse),
      ("boolean index", [role, text.replacingOccurrences(of: #""index":0"#, with: #""index":false"#), stop, usage, "[DONE]"], .invalidResponse),
      ("boolean usage", [role, text, stop,
        #"{"model":"\#(model)","choices":[],"usage":{"prompt_tokens":5,"completion_tokens":true}}"#, "[DONE]"], .invalidResponse),
      ("engine error", [role, text, #"{"error":{"type":"server_error","message":"The model failed."}}"#], .engineError),
    ]
    for (name, events, code) in cases {
      let server = try await FixtureServer.start(events: events)
      defer { server.stop() }
      do {
        let completion = try await makeClient(server.endpoint).complete(.init(
          messages: [.init(role: .user, content: "Hi")], budget: .init(maxOutputTokens: 16)))
        XCTFail("\(name): accepted \(completion)")
      } catch let failure as OrvletEngineClient.Failure {
        XCTAssertEqual(failure.code, code, "\(name): \(failure)")
        XCTAssertFalse(failure.message.contains(namedKey))
      }
    }
  }

  func testGatewayStatusesAreExplicit() async throws {
    for (status, code) in [(404, OrvletEngineClient.Failure.Code.modelNotLoaded), (401, .unauthorized), (403, .unauthorized),
      (429, .engineBusy), (503, .engineBusy), (500, .httpStatus), (307, .httpStatus)] {
      let server = try await FixtureServer.start(status: status, errorBody: #"{"error":{"message":"gateway-body-marker \#(namedKey)"}}"#)
      defer { server.stop() }
      do {
        _ = try await makeClient(server.endpoint).complete(.init(messages: [.init(role: .user, content: "Hi")]))
        XCTFail("Expected HTTP \(status) to fail.")
      } catch let failure as OrvletEngineClient.Failure {
        XCTAssertEqual(failure.code, code, "HTTP \(status)")
        XCTAssertEqual(failure.status, status)
        XCTAssertFalse(failure.message.contains(namedKey))
        XCTAssertFalse(failure.message.contains("gateway-body-marker"))
      }
    }
  }

  func testStoppedEngineIsUnavailable() async throws {
    let server = try await FixtureServer.start()
    let endpoint = try server.endpoint
    server.stop()
    try await Task.sleep(for: .milliseconds(100))
    do {
      _ = try await makeClient(endpoint).complete(.init(messages: [.init(role: .user, content: "Hi")]))
      XCTFail("Expected an unavailable Engine.")
    } catch let failure as OrvletEngineClient.Failure {
      XCTAssertEqual(failure.code, .engineUnavailable)
    }
  }

  // MARK: Cancellation and deadline

  func testCancellationClosesTheGatewayConnection() async throws {
    let server = try await FixtureServer.start(holdOpen: true)
    defer { server.stop() }
    let client = try makeClient(server.endpoint)
    let task = Task { try await client.complete(.init(messages: [.init(role: .user, content: "Count slowly")])) }
    let started = await server.waitForRequest(timeout: .seconds(5))
    XCTAssertTrue(started)
    try await Task.sleep(for: .milliseconds(200))
    let cancelled = ContinuousClock.now
    task.cancel()
    switch await task.result {
    case .success(let completion): XCTFail("A cancelled request returned \(completion)")
    case .failure(let error): XCTAssertEqual((error as? OrvletEngineClient.Failure)?.code, .cancelled, "\(error)")
    }
    XCTAssertLessThan(ContinuousClock.now - cancelled, .seconds(2))
    let closed = await server.waitForClientClose(timeout: .seconds(5))
    XCTAssertTrue(closed, "The gateway connection stayed open after cancellation.")
  }

  func testDeadlineCancelsASilentEngine() async throws {
    let server = try await FixtureServer.start(holdOpen: true)
    defer { server.stop() }
    let started = ContinuousClock.now
    do {
      _ = try await makeClient(server.endpoint).complete(.init(
        messages: [.init(role: .user, content: "Never answered")], budget: .init(deadline: .seconds(1))))
      XCTFail("Expected the deadline to pass.")
    } catch let failure as OrvletEngineClient.Failure {
      XCTAssertEqual(failure.code, .deadlineExceeded)
    }
    XCTAssertLessThan(ContinuousClock.now - started, .seconds(4))
    let closed = await server.waitForClientClose(timeout: .seconds(5))
    XCTAssertTrue(closed, "The gateway connection stayed open after the deadline.")
  }

  // MARK: Stdio protocol

  func testStdioRequestIsStrict() throws {
    let valid = #"{"endpoint":"http://127.0.0.1:18123/v1","apiKey":"\#(namedKey)","model":"\#(model)","messages":[{"role":"user","content":"Hi"}],"maxOutputTokens":32,"temperature":0.2,"deadlineSeconds":30,"maxInputBytes":4096}"#
    let parsed = try OrvletEngineStdioRequest.parse(Data(valid.utf8))
    XCTAssertEqual(parsed.configuration.model, model)
    XCTAssertEqual(parsed.request.budget, .init(maxOutputTokens: 32, maxInputBytes: 4096, deadline: .seconds(30)))
    XCTAssertEqual(parsed.request.temperature, 0.2)
    XCTAssertEqual(parsed.request.messages, [.init(role: .user, content: "Hi")])

    // JSON 0 and 1 are numbers, not booleans (on Darwin they also bridge to Bool).
    for (temperature, tokens) in [(0, 1), (1, 1), (0, 0x2000)] {
      let edge = try OrvletEngineStdioRequest.parse(Data(valid
        .replacingOccurrences(of: #""temperature":0.2"#, with: #""temperature":\#(temperature)"#)
        .replacingOccurrences(of: #""maxOutputTokens":32"#, with: #""maxOutputTokens":\#(tokens)"#).utf8))
      XCTAssertEqual(edge.request.temperature, Double(temperature))
      XCTAssertEqual(edge.request.budget.maxOutputTokens, tokens)
    }

    let refusals = [
      "", "[]", "not json",
      valid.replacingOccurrences(of: #""deadlineSeconds":30"#, with: #""deadlineSeconds":30,"extra":true"#),
      valid.replacingOccurrences(of: #""role":"user""#, with: #""role":"tool""#),
      valid.replacingOccurrences(of: #""content":"Hi"}"#, with: #""content":"Hi","name":"x"}"#),
      valid.replacingOccurrences(of: #""maxOutputTokens":32"#, with: #""maxOutputTokens":32.5"#),
      valid.replacingOccurrences(of: #""maxOutputTokens":32"#, with: #""maxOutputTokens":true"#),
      valid.replacingOccurrences(of: #""temperature":0.2"#, with: #""temperature":false"#),
      valid.replacingOccurrences(of: #""deadlineSeconds":30"#, with: #""deadlineSeconds":0"#),
      valid.replacingOccurrences(of: "http://127.0.0.1:18123/v1", with: "http://10.0.0.2:18123/v1"),
      valid.replacingOccurrences(of: namedKey, with: String(repeating: "e", count: 64)),
    ]
    for text in refusals {
      XCTAssertThrowsError(try OrvletEngineStdioRequest.parse(Data(text.utf8)), text) { error in
        let code = (error as? OrvletEngineClient.Failure)?.code
        XCTAssertTrue(code == .invalidRequest || code == .invalidConfiguration, "\(text): \(error)")
      }
    }
    XCTAssertThrowsError(try OrvletEngineStdioRequest.parse(Data(repeating: 0x20, count: OrvletEngineStdioRequest.maximumBytes + 1)))
  }

  func testStdioResultLinesCarryCodesButNeverTheKey() throws {
    let success = OrvletEngineStdioResult.success(.init(text: "Hi", finishReason: .length, model: model,
      usage: .init(promptTokens: 3, completionTokens: 1, cachedPromptTokens: 0)))
    XCTAssertEqual(success.last, 0x0A)
    let object = try XCTUnwrap(JSONSerialization.jsonObject(with: success) as? [String: Any])
    XCTAssertEqual(object["ok"] as? Bool, true)
    XCTAssertEqual((object["result"] as? [String: Any])?["finishReason"] as? String, "length")
    let failure = OrvletEngineStdioResult.failure(.init(.modelNotLoaded, "Not loaded.", status: 404))
    let failureObject = try XCTUnwrap(JSONSerialization.jsonObject(with: failure) as? [String: Any])
    XCTAssertEqual((failureObject["error"] as? [String: Any])?["code"] as? String, "model_not_loaded")
    XCTAssertEqual((failureObject["error"] as? [String: Any])?["status"] as? Int, 404)
  }

  private func makeClient(_ endpoint: URL) throws -> OrvletEngineClient {
    OrvletEngineClient(configuration: try .init(endpoint: endpoint, apiKey: namedKey, model: model))
  }
}

private struct CapturedRequest {
  let method: String
  let path: String
  let headers: [String: String]
  let body: Data
}

/// A loopback HTTP fixture that answers like the Engine's API-key gateway.
private final class FixtureServer: @unchecked Sendable {
  static func chunk(model: String, delta: String, finish: String? = nil) -> String {
    #"{"id":"chatcmpl-1","object":"chat.completion.chunk","model":"\#(model)","choices":[{"index":0,"delta":\#(delta),"finish_reason":\#(finish.map { "\"\($0)\"" } ?? "null")}],"usage":null}"#
  }

  static let completeEvents: [String] = {
    let model = "mlx-community/Qwen3-0.6B-4bit"
    return [
      chunk(model: model, delta: #"{"role":"assistant"}"#),
      chunk(model: model, delta: #"{"content":"Hello"}"#),
      chunk(model: model, delta: #"{"content":" there"}"#),
      chunk(model: model, delta: "{}", finish: "stop"),
      #"{"id":"chatcmpl-1","object":"chat.completion.chunk","model":"\#(model)","choices":[],"usage":{"prompt_tokens":12,"completion_tokens":3,"total_tokens":15,"prompt_tokens_details":{"cached_tokens":4}}}"#,
      "[DONE]",
    ]
  }()

  private let listener: NWListener
  private let queue = DispatchQueue(label: "orvlet-engine-client-test-server")
  private let lock = NSLock()
  private let status: Int
  private let errorBody: String
  private let events: [String]
  private let holdOpen: Bool
  private var captured: [CapturedRequest] = []
  private var boundPort: UInt16?
  private var clientClosed = false

  private init(status: Int, errorBody: String, events: [String], holdOpen: Bool) throws {
    let parameters = NWParameters.tcp
    parameters.requiredLocalEndpoint = .hostPort(host: NWEndpoint.Host("127.0.0.1"), port: .any)
    listener = try NWListener(using: parameters)
    self.status = status
    self.errorBody = errorBody
    self.events = events
    self.holdOpen = holdOpen
    listener.newConnectionHandler = { [weak self] connection in self?.accept(connection) }
  }

  static func start(status: Int = 200, errorBody: String = "", events: [String] = completeEvents, holdOpen: Bool = false)
    async throws -> FixtureServer {
    let server = try FixtureServer(status: status, errorBody: errorBody, events: events, holdOpen: holdOpen)
    let port: UInt16 = try await withCheckedThrowingContinuation { continuation in
      server.listener.stateUpdateHandler = { state in
        switch state {
        case .ready:
          server.listener.stateUpdateHandler = nil
          if let port = server.listener.port?.rawValue { continuation.resume(returning: port) }
          else { continuation.resume(throwing: URLError(.cannotFindHost)) }
        case .failed(let error):
          server.listener.stateUpdateHandler = nil
          continuation.resume(throwing: error)
        default: break
        }
      }
      server.listener.start(queue: server.queue)
    }
    server.lock.withLock { server.boundPort = port }
    return server
  }

  var endpoint: URL {
    get throws {
      guard let port = lock.withLock({ boundPort }), let url = URL(string: "http://127.0.0.1:\(port)/v1") else {
        throw URLError(.cannotFindHost)
      }
      return url
    }
  }

  var requests: [CapturedRequest] { lock.withLock { captured } }

  func stop() { listener.cancel() }

  func waitForRequest(timeout: Duration) async -> Bool {
    await poll(timeout) { !self.captured.isEmpty }
  }

  func waitForClientClose(timeout: Duration) async -> Bool {
    await poll(timeout) { self.clientClosed }
  }

  private func poll(_ timeout: Duration, _ condition: @escaping () -> Bool) async -> Bool {
    let deadline = ContinuousClock.now + timeout
    while ContinuousClock.now < deadline {
      if lock.withLock(condition) { return true }
      try? await Task.sleep(for: .milliseconds(20))
    }
    return lock.withLock(condition)
  }

  private func accept(_ connection: NWConnection) {
    connection.start(queue: queue)
    receive(connection, accumulated: Data())
  }

  private func receive(_ connection: NWConnection, accumulated: Data) {
    connection.receive(minimumIncompleteLength: 1, maximumLength: 64 * 1024) { [weak self] data, _, complete, error in
      guard let self else { connection.cancel(); return }
      var received = accumulated
      if let data { received.append(data) }
      if let request = Self.parse(received) {
        lock.withLock { captured.append(request) }
        respond(on: connection)
      } else if complete || error != nil {
        connection.cancel()
      } else {
        receive(connection, accumulated: received)
      }
    }
  }

  private func respond(on connection: NWConnection) {
    if status != 200 {
      let body = Data(errorBody.utf8)
      let location = status == 307 ? "Location: http://192.0.2.1:9/v1/chat/completions\r\n" : ""
      let head = "HTTP/1.1 \(status) Refused\r\nContent-Type: application/json\r\n\(location)Content-Length: \(body.count)\r\nConnection: close\r\n\r\n"
      connection.send(content: Data(head.utf8) + body, completion: .contentProcessed { _ in connection.cancel() })
      return
    }
    let head = Data("HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n".utf8)
    if holdOpen {
      connection.send(content: head + Self.frame(events[0]), completion: .contentProcessed { _ in })
      watchForClose(connection)
      return
    }
    var body = Data()
    for event in events { body.append(Self.frame(event)) }
    body.append(Data("0\r\n\r\n".utf8))
    connection.send(content: head + body, completion: .contentProcessed { _ in connection.cancel() })
  }

  private func watchForClose(_ connection: NWConnection) {
    connection.receive(minimumIncompleteLength: 1, maximumLength: 1024) { [weak self] _, _, complete, error in
      guard let self else { return }
      if complete || error != nil {
        lock.withLock { clientClosed = true }
        connection.cancel()
      } else {
        watchForClose(connection)
      }
    }
  }

  private static func frame(_ event: String) -> Data {
    let payload = Data("data: \(event)\n\n".utf8)
    return Data("\(String(payload.count, radix: 16))\r\n".utf8) + payload + Data("\r\n".utf8)
  }

  private static func parse(_ data: Data) -> CapturedRequest? {
    guard let boundary = data.range(of: Data("\r\n\r\n".utf8)) else { return nil }
    let lines = String(decoding: data[..<boundary.lowerBound], as: UTF8.self).components(separatedBy: "\r\n")
    let requestLine = lines.first?.split(separator: " ") ?? []
    let headers = Dictionary(lines.dropFirst().compactMap { line -> (String, String)? in
      guard let colon = line.firstIndex(of: ":") else { return nil }
      return (line[..<colon].lowercased(), line[line.index(after: colon)...].trimmingCharacters(in: .whitespaces))
    }, uniquingKeysWith: { first, _ in first })
    let length = Int(headers["content-length"] ?? "0") ?? 0
    guard data.count >= boundary.upperBound + length else { return nil }
    return CapturedRequest(
      method: requestLine.first.map(String.init) ?? "", path: requestLine.dropFirst().first.map(String.init) ?? "",
      headers: headers, body: Data(data[boundary.upperBound..<(boundary.upperBound + length)]))
  }
}
