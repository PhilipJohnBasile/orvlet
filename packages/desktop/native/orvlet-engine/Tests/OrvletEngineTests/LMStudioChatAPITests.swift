// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import Testing
@testable import OrvletEngine

/// `POST /api/v1/chat` (specs/lmstudio-stateful-chat.md) against a recording fake.
private final class EchoResponder: LocalModelResponding, @unchecked Sendable {
  let lock = NSLock()
  private(set) var requests: [LocalInferenceRequest] = []
  private var startedStreamCount = 0
  private var cancelledStreamCount = 0
  var answers: [String] = []
  var holdStreamOpen = false
  var failStreamSetup = false
  private var scriptedStreams: [[LocalModelStreamEvent]] = []

  func enqueueStream(_ events: [LocalModelStreamEvent]) { lock.withLock { scriptedStreams.append(events) } }
  var startedStreams: Int { lock.withLock { startedStreamCount } }
  var cancelledStreams: Int { lock.withLock { cancelledStreamCount } }

  func modelIdentifiers() async -> [String] { ["fixture-model"] }
  func complete(model: String, messages: [LocalChatMessage], maxTokens: Int?, temperature: Double?) async throws -> LocalChatCompletion {
    throw CoreFailure(code: "unavailable_capability", message: "unused")
  }
  func stream(model: String, messages: [LocalChatMessage], maxTokens: Int?, temperature: Double?) async throws -> LocalModelStream {
    throw CoreFailure(code: "unavailable_capability", message: "unused")
  }
  var last: LocalInferenceRequest? { lock.withLock { requests.last } }
  func complete(model: String, request: LocalInferenceRequest) async throws -> LocalChatCompletion {
    let text = lock.withLock { () -> String in
      requests.append(request)
      return answers.isEmpty ? "ok" : answers.removeFirst()
    }
    var completion = LocalChatCompletion(text: text, promptTokens: 11, outputTokens: 2)
    if request.thinking == true { completion.reasoning = "thinking" }
    return completion
  }
  func stream(model: String, request: LocalInferenceRequest) async throws -> LocalModelStream {
    let (script, holdOpen, failSetup) = lock.withLock { () -> ([LocalModelStreamEvent], Bool, Bool) in
      requests.append(request)
      startedStreamCount += 1
      return (scriptedStreams.isEmpty ? [] : scriptedStreams.removeFirst(), holdStreamOpen, failStreamSetup)
    }
    if failSetup { throw CoreFailure(code: "provider_failure", message: "fixture stream setup failed") }
    let (events, continuation) = AsyncThrowingStream<LocalModelStreamEvent, Error>.makeStream()
    let worker = Task {
      if holdOpen {
        continuation.yield(.text("partial"))
        do { try await Task.sleep(for: .seconds(20)) }
        catch {
          lock.withLock { cancelledStreamCount += 1 }
          continuation.finish(throwing: error)
          return
        }
      }
      for event in script { continuation.yield(event) }
      continuation.finish()
    }
    return LocalModelStream(events: events, cancel: { worker.cancel() }, wait: { await worker.value })
  }
}

@Suite(.serialized) struct LMStudioChatAPITests {
  static let token = String(repeating: "4", count: 64)

  private func call(_ port: UInt16, _ path: String, _ object: [String: Any], method: String = "POST") async throws
    -> (status: Int, json: [String: Any], text: String, contentType: String?) {
    let reply = try await http(port, method, path: path, token: Self.token,
      body: try JSONSerialization.data(withJSONObject: object), contentType: "application/json")
    return (reply.status, (try? JSONSerialization.jsonObject(with: reply.body) as? [String: Any]) ?? [:],
      String(decoding: reply.body, as: UTF8.self), reply.type)
  }

  private func eventFrames(_ text: String) -> [(name: String, payload: [String: Any])] {
    text.components(separatedBy: "\n\n").compactMap { frame in
      var name: String?, data: String?
      for line in frame.components(separatedBy: "\n") {
        if line.hasPrefix("event: ") { name = String(line.dropFirst(7)) }
        if line.hasPrefix("data: ") { data = String(line.dropFirst(6)) }
      }
      guard let name, let data, let json = try? JSONSerialization.jsonObject(with: Data(data.utf8)) as? [String: Any] else {
        return nil
      }
      return (name, json)
    }
  }

  @Test func streamsNamedEventsAndStoresTheFinalResponseForAContinuation() async throws {
    let fake = EchoResponder()
    var streamed = LocalChatCompletion(text: "Your name is Ada.", promptTokens: 14, outputTokens: 5)
    streamed.reasoning = "Let me recall."
    fake.enqueueStream([.reasoning("Let me recall."), .text("Your name is "), .text("Ada."), .completion(streamed)])
    fake.answers = ["Still remembered."]
    let server = LocalModelServer(responder: fake, port: 0, accessToken: Self.token)
    try server.start()
    defer { try? server.stop() }
    let port = UInt16(try #require(server.endpoint?.port))

    let first = try await call(port, "/api/v1/chat", ["model": "fixture-model", "input": "My name is Ada.",
      "reasoning": "medium", "stream": true])
    #expect(first.status == 200, "\(first.text)")
    #expect(first.contentType == "text/event-stream")
    let frames = eventFrames(first.text)
    try #require(frames.count == 9)
    #expect(frames.map { $0.name } == ["chat.start", "reasoning.start", "reasoning.delta", "reasoning.end",
      "message.start", "message.delta", "message.delta", "message.end", "chat.end"])
    #expect(frames.allSatisfy { $0.payload["type"] as? String == $0.name })
    #expect(frames.first?.payload["model_instance_id"] as? String == "fixture-model")
    #expect(frames.first?.payload["type"] as? String == "chat.start")
    #expect(frames[2].payload["content"] as? String == "Let me recall.")
    #expect(frames[5].payload["content"] as? String == "Your name is ")

    let result = try #require(frames.last?.payload["result"] as? [String: Any])
    let output = try #require(result["output"] as? [[String: Any]])
    try #require(output.count == 2)
    #expect(output.map { $0["type"] as? String ?? "" } == ["reasoning", "message"])
    #expect(output[0]["content"] as? String == "Let me recall.")
    #expect(output[1]["content"] as? String == "Your name is Ada.")
    let stats = try #require(result["stats"] as? [String: Any])
    #expect(stats["input_tokens"] as? Int == 14)
    #expect(stats["total_output_tokens"] as? Int == 5)
    let id = try #require(result["response_id"] as? String)
    let stored = try await http(port, "GET", path: "/v1/responses/\(id)", token: Self.token)
    #expect(stored.status == 200)
    #expect((try? JSONSerialization.jsonObject(with: stored.body) as? [String: Any])?["response_id"] as? String == id)

    let followup = try await call(port, "/api/v1/chat", ["model": "fixture-model", "previous_response_id": id,
      "input": "What is my name?"])
    #expect(followup.status == 200, "\(followup.text)")
    #expect(fake.last?.messages.map(\.content) == ["My name is Ada.", "Your name is Ada.", "What is my name?"])
  }

  @Test func failedStreamEmitsItsRealPartialTextWithoutStoringIt() async throws {
    let fake = EchoResponder()
    fake.enqueueStream([.text("partial"), .completion(LocalChatCompletion(text: "different", promptTokens: 8, outputTokens: 1))])
    let server = LocalModelServer(responder: fake, port: 0, accessToken: Self.token)
    try server.start()
    defer { try? server.stop() }
    let port = UInt16(try #require(server.endpoint?.port))

    let reply = try await call(port, "/api/v1/chat", ["model": "fixture-model", "input": "hi", "stream": true])
    #expect(reply.status == 200)
    #expect(reply.contentType == "text/event-stream")
    let frames = eventFrames(reply.text)
    try #require(frames.count == 5)
    #expect(frames.map { $0.name } == ["chat.start", "message.start", "message.delta", "error", "chat.end"])
    #expect(frames[2].payload["content"] as? String == "partial")
    let error = try #require(frames[3].payload["error"] as? [String: Any])
    #expect(error["type"] as? String == "internal_error")
    let result = try #require(frames[4].payload["result"] as? [String: Any])
    #expect(result["response_id"] == nil)
    #expect(result["stats"] == nil, "incomplete streams have no fabricated usage")
    #expect((result["output"] as? [[String: Any]])?.first?["content"] as? String == "partial")
  }

  @Test func streamSetupFailureUsesNamedErrorAndTerminalEvents() async throws {
    let fake = EchoResponder()
    fake.failStreamSetup = true
    let server = LocalModelServer(responder: fake, port: 0, accessToken: Self.token)
    try server.start()
    defer { try? server.stop() }
    let port = UInt16(try #require(server.endpoint?.port))

    let reply = try await call(port, "/api/v1/chat", ["model": "fixture-model", "input": "hi", "stream": true])
    #expect(reply.status == 200)
    let frames = eventFrames(reply.text)
    try #require(frames.count == 3)
    #expect(frames.map { $0.name } == ["chat.start", "error", "chat.end"])
    #expect(frames.allSatisfy { $0.payload["type"] as? String == $0.name })
    #expect((frames[1].payload["error"] as? [String: Any])?["type"] as? String == "internal_error")
    let result = try #require(frames[2].payload["result"] as? [String: Any])
    #expect((result["output"] as? [[String: Any]])?.isEmpty == true)
    #expect(result["response_id"] == nil)
  }

  @Test func clientDisconnectCancelsAndJoinsTheStreamWithoutAFalseCompletion() async throws {
    let fake = EchoResponder()
    fake.holdStreamOpen = true
    let server = LocalModelServer(responder: fake, port: 0, accessToken: Self.token)
    try server.start()
    defer { try? server.stop() }
    let port = UInt16(try #require(server.endpoint?.port))
    let body = try JSONSerialization.data(withJSONObject: ["model": "fixture-model", "input": "hi", "stream": true])
    let fd = socket(AF_INET, SOCK_STREAM, 0)
    guard fd >= 0 else { throw CoreFailure(code: "test", message: "socket") }
    defer { close(fd) }
    var timeout = timeval(tv_sec: 5, tv_usec: 0)
    setsockopt(fd, SOL_SOCKET, SO_RCVTIMEO, &timeout, socklen_t(MemoryLayout<timeval>.size))
    var address = sockaddr_in(sin_len: UInt8(MemoryLayout<sockaddr_in>.size), sin_family: sa_family_t(AF_INET),
      sin_port: port.bigEndian, sin_addr: in_addr(s_addr: in_addr_t(INADDR_LOOPBACK).bigEndian), sin_zero: (0, 0, 0, 0, 0, 0, 0, 0))
    let connected = withUnsafePointer(to: &address) {
      $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { connect(fd, $0, socklen_t(MemoryLayout<sockaddr_in>.size)) }
    }
    guard connected == 0 else { throw CoreFailure(code: "test", message: "connect") }
    let head = "POST /api/v1/chat HTTP/1.1\r\nHost: 127.0.0.1:\(port)\r\nAuthorization: Bearer \(Self.token)\r\n"
      + "Content-Type: application/json\r\nContent-Length: \(body.count)\r\nConnection: close\r\n\r\n"
    let request = Data(head.utf8) + body
    let sent = request.withUnsafeBytes { send(fd, $0.baseAddress, $0.count, 0) }
    guard sent == request.count else { throw CoreFailure(code: "test", message: "send") }
    var received = ""
    var chunk = [UInt8](repeating: 0, count: 4096)
    while !received.contains("event: message.delta") {
      let count = recv(fd, &chunk, chunk.count, 0)
      guard count > 0 else { break }
      received += String(decoding: chunk.prefix(count), as: UTF8.self)
    }
    #expect(received.contains("event: chat.start"))
    #expect(received.contains("event: message.delta"))
    shutdown(fd, SHUT_RDWR)
    for _ in 0..<200 where fake.cancelledStreams == 0 { try await Task.sleep(for: .milliseconds(10)) }
    #expect(fake.cancelledStreams == 1, "the model stream is cancelled and joined")
  }

  @Test func continuesConversationsByResponseIdAndSharesTheResponsesStore() async throws {
    let fake = EchoResponder()
    fake.answers = ["Noted.", "Your name is Ada.", "Blue.", "Still here."]
    let server = LocalModelServer(responder: fake, port: 0, accessToken: Self.token)
    try server.start()
    defer { try? server.stop() }
    let port = UInt16(try #require(server.endpoint?.port))

    let first = try await call(port, "/api/v1/chat", ["model": "fixture-model", "system_prompt": "Be brief.",
      "input": "My name is Ada.", "temperature": 0.2, "max_output_tokens": 20])
    #expect(first.status == 200, "\(first.text)")
    #expect(first.json["model_instance_id"] as? String == "fixture-model")
    #expect((first.json["output"] as? [[String: Any]])?.last?["content"] as? String == "Noted.")
    let stats = try #require(first.json["stats"] as? [String: Any])
    #expect(stats["input_tokens"] as? Int == 11)
    #expect(stats["total_output_tokens"] as? Int == 2)
    #expect(stats["stop_reason"] as? String == "stop")
    let id = try #require(first.json["response_id"] as? String)
    #expect(fake.last?.messages.map(\.role) == [.system, .user])
    #expect(fake.last?.temperature == 0.2)
    #expect(fake.last?.maxTokens == 20)

    let second = try await call(port, "/api/v1/chat", ["model": "fixture-model", "previous_response_id": id,
      "input": [["type": "message", "content": "What is my name?"]]])
    #expect(second.status == 200, "\(second.text)")
    #expect(fake.last?.messages.map(\.content) == ["My name is Ada.", "Noted.", "What is my name?"],
      "the earlier turn is resent by the engine; the system prompt is not carried")
    let secondID = try #require(second.json["response_id"] as? String)

    // The same store as /v1/responses: readable there, and continued from there.
    #expect(try await http(port, "GET", path: "/v1/responses/\(secondID)", token: Self.token).status == 200)
    let viaResponses = try await call(port, "/v1/responses", ["previous_response_id": secondID, "input": "Favourite colour?"])
    #expect(viaResponses.status == 200, "\(viaResponses.text)")
    #expect(fake.last?.messages.map(\.content) == ["My name is Ada.", "Noted.", "What is my name?", "Your name is Ada.", "Favourite colour?"])

    let unstored = try await call(port, "/api/v1/chat", ["model": "fixture-model", "input": "hi", "store": false])
    #expect(unstored.status == 200)
    #expect(unstored.json["response_id"] == nil)

    let thinking = try await call(port, "/api/v1/chat", ["model": "fixture-model", "input": "hi", "reasoning": "high"])
    #expect((thinking.json["output"] as? [[String: Any]])?.first?["type"] as? String == "reasoning")
    #expect(fake.last?.thinking == true)

    // An unknown id: LM Studio's own status and error fields, never a fresh conversation.
    let unknown = try await call(port, "/api/v1/chat", ["model": "fixture-model", "input": "hi",
      "previous_response_id": "resp_000000000000000000000000"])
    #expect(unknown.status == 400)
    let unknownError = unknown.json["error"] as? [String: Any]
    #expect(unknownError?["type"] as? String == "invalid_request")
    #expect(unknownError?["param"] as? String == "previous_response_id")
    #expect(unknownError?["code"] as? String == "invalid_value")
    #expect((unknownError?["message"] as? String)?.contains("resp_000000000000000000000000") == true)
    for body: [String: Any] in [["model": "fixture-model", "input": "hi", "stream": "true"],
      ["model": "fixture-model", "input": "hi", "integrations": ["plugin/x"]], ["model": "fixture-model", "input": "hi", "context_length": 8192],
      ["model": "fixture-model", "input": "hi", "integrations": ["mcp/x"], "stream": true],
      ["model": "fixture-model", "input": [["type": "image", "data_url": "data:"]]], ["model": "fixture-model", "input": "hi", "color": 1],
      ["input": "hi"], ["model": "fixture-model", "input": ""], ["model": "fixture-model", "input": "hi", "reasoning": "max"]] {
      #expect(try await call(port, "/api/v1/chat", body).status == 400, "\(body)")
    }
    // MCP integrations need a named key with the mcp scope (specs/engine-api-mcp-tools.md).
    let integration = try await call(port, "/api/v1/chat", ["model": "fixture-model", "input": "hi", "integrations": ["mcp/x"]])
    #expect(integration.status == 403)
    #expect(try await call(port, "/api/v1/chat", ["model": "nope", "input": "hi"]).status == 404)
    #expect(try await http(port, "GET", path: "/api/v1/chat", token: Self.token).status == 405)
    let anonymous = try await http(port, "POST", path: "/api/v1/chat", token: nil,
      body: try JSONSerialization.data(withJSONObject: ["model": "fixture-model", "input": "hi"]), contentType: "application/json")
    #expect(anonymous.status == 401, "the route needs the engine token like every other")
  }
}
