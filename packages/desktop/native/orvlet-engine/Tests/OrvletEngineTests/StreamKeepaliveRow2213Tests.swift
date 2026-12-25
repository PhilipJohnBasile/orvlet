// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Darwin
import Foundation
import Testing
@testable import OrvletEngine

/// Row 2213: a streamed reply whose prefill is silent for longer than the idle interval keeps receiving its dialect's
/// keepalive, so a client with a short body timeout completes (specs/orvlet-engine-stream-keepalive-row-2213.md).
final class SilentPrefillResponder: LocalModelResponding, @unchecked Sendable {
  let prefill: Duration
  let failAfterPrefill: Bool
  init(prefill: Duration, failAfterPrefill: Bool = false) { self.prefill = prefill; self.failAfterPrefill = failAfterPrefill }
  func modelIdentifiers() async -> [String] { ["fixture-model"] }
  func complete(model: String, messages: [LocalChatMessage], maxTokens: Int?, temperature: Double?) async throws -> LocalChatCompletion {
    LocalChatCompletion(text: "Hello there", promptTokens: 3, outputTokens: 2)
  }
  func stream(model: String, request: LocalInferenceRequest) async throws -> LocalModelStream {
    try await stream(model: model, messages: request.messages, maxTokens: request.maxTokens, temperature: request.temperature)
  }
  func stream(model: String, messages: [LocalChatMessage], maxTokens: Int?, temperature: Double?) async throws -> LocalModelStream {
    let (events, continuation) = AsyncThrowingStream<LocalModelStreamEvent, Error>.makeStream()
    let prefill = prefill, fail = failAfterPrefill
    let worker = Task {
      do { try await Task.sleep(for: prefill) } catch { continuation.finish(); return }
      if fail { continuation.finish(throwing: CoreFailure(code: "provider_failure", message: "boom")); return }
      continuation.yield(.text("Hello there"))
      continuation.yield(.completion(LocalChatCompletion(text: "Hello there", promptTokens: 3, outputTokens: 2)))
      continuation.finish()
    }
    return LocalModelStream(events: events, cancel: { worker.cancel() }, wait: { await worker.value })
  }
}

@Suite(.serialized) struct StreamKeepaliveRow2213Tests {
  static let token = String(repeating: "5", count: 64)

  /// The reply and the longest silence between two reads, with a client body timeout of `timeout`.
  struct Reply { var text = ""; var longestGap = 0.0; var timedOut = false }

  static func exchange(_ port: UInt16, path: String, timeout: Double, body: String, token: String = StreamKeepaliveRow2213Tests.token) throws -> Reply {
    let socket = try RawSocket(port: port)
    var limit = timeval(tv_sec: Int(timeout), tv_usec: Int32((timeout - Double(Int(timeout))) * 1_000_000))
    setsockopt(socket.fd, SOL_SOCKET, SO_RCVTIMEO, &limit, socklen_t(MemoryLayout<timeval>.size))
    let request = Data(("POST \(path) HTTP/1.1\r\nHost: 127.0.0.1:\(port)\r\nAuthorization: Bearer \(token)\r\nContent-Type: application/json\r\n"
      + "Connection: close\r\nContent-Length: \(body.utf8.count)\r\n\r\n\(body)").utf8)
    var sent = 0
    while sent < request.count {
      let count = request.withUnsafeBytes { Darwin.send(socket.fd, $0.baseAddress! + sent, request.count - sent, 0) }
      if count <= 0 { break }
      sent += count
    }
    var reply = Reply(), received = Data(), buffer = [UInt8](repeating: 0, count: 8192)
    var last = ContinuousClock.now
    while true {
      let count = recv(socket.fd, &buffer, buffer.count, 0)
      let now = ContinuousClock.now
      if count < 0 { reply.timedOut = errno == EAGAIN || errno == EWOULDBLOCK; break }
      if count == 0 { break }
      let gap = last.duration(to: now).components
      reply.longestGap = max(reply.longestGap, Double(gap.seconds) + Double(gap.attoseconds) / 1e18)
      last = now
      received.append(contentsOf: buffer.prefix(count))
    }
    reply.text = String(decoding: received, as: UTF8.self)
    return reply
  }

  func serve(prefill: Duration, fail: Bool = false, interval: Duration = .milliseconds(200)) throws -> (LocalModelServer, UInt16) {
    EngineStreamKeepalive.interval.value = interval
    let server = LocalModelServer(responder: SilentPrefillResponder(prefill: prefill, failAfterPrefill: fail), port: 0, accessToken: Self.token)
    try server.start()
    return (server, UInt16(try #require(server.endpoint?.port).description) ?? 0)
  }

  static func count(_ marker: String, in text: String) -> Int { text.components(separatedBy: marker).count - 1 }

  @Test func chatCompletionsSendsEmptyDeltaChunksDuringASilentPrefill() throws {
    defer { EngineStreamKeepalive.interval.value = .seconds(10) }
    let (server, port) = try serve(prefill: .milliseconds(1600))
    defer { try? server.stop() }
    let reply = try Self.exchange(port, path: "/v1/chat/completions", timeout: 0.7,
      body: #"{"model":"fixture-model","stream":true,"messages":[{"role":"user","content":"hi"}]}"#)
    #expect(!reply.timedOut, "a client with a 0.7 s body timeout completes a 1.6 s prefill")
    #expect(reply.text.contains("[DONE]") && reply.text.contains("Hello there"), "\(reply.text.prefix(400))")
    #expect(Self.count("\"delta\":{}", in: reply.text) >= 4, "empty-delta keepalives: \(Self.count("\"delta\":{}", in: reply.text))")
    #expect(reply.longestGap < 0.6, "longest silence \(reply.longestGap)")
    #expect(Self.count("\"role\":\"assistant\"", in: reply.text) == 1)
  }

  @Test func messagesSendsPingEventsDuringASilentPrefill() throws {
    defer { EngineStreamKeepalive.interval.value = .seconds(10) }
    let (server, port) = try serve(prefill: .milliseconds(1600))
    defer { try? server.stop() }
    let reply = try Self.exchange(port, path: "/v1/messages", timeout: 0.7,
      body: #"{"model":"fixture-model","max_tokens":50,"stream":true,"messages":[{"role":"user","content":"hi"}]}"#)
    #expect(!reply.timedOut)
    #expect(reply.text.contains("event: message_stop") && reply.text.contains("Hello there"), "\(reply.text.prefix(400))")
    #expect(Self.count("event: ping", in: reply.text) >= 4)
    #expect(Self.count("event: message_start", in: reply.text) == 1)
    #expect(reply.longestGap < 0.6, "longest silence \(reply.longestGap)")
    let start = try #require(reply.text.range(of: "event: message_start")), ping = try #require(reply.text.range(of: "event: ping"))
    #expect(start.lowerBound < ping.lowerBound, "message_start precedes the first ping")
  }

  @Test func responsesSendsInProgressEventsDuringASilentPrefill() throws {
    defer { EngineStreamKeepalive.interval.value = .seconds(10) }
    let (server, port) = try serve(prefill: .milliseconds(1600))
    defer { try? server.stop() }
    let reply = try Self.exchange(port, path: "/v1/responses", timeout: 0.7,
      body: #"{"model":"fixture-model","stream":true,"input":"hi"}"#)
    #expect(!reply.timedOut)
    #expect(reply.text.contains("response.completed") && reply.text.contains("Hello there"), "\(reply.text.prefix(400))")
    // One in_progress belongs to the preamble; the keepalives add more before any output.
    #expect(Self.count("\"type\":\"response.in_progress\"", in: reply.text) >= 5)
    #expect(Self.count("\"type\":\"response.created\"", in: reply.text) == 1)
    #expect(reply.longestGap < 0.6, "longest silence \(reply.longestGap)")
  }

  @Test func completionsSendsEmptyTextChunksDuringASilentPrefill() throws {
    defer { EngineStreamKeepalive.interval.value = .seconds(10) }
    let (server, port) = try serve(prefill: .milliseconds(1600))
    defer { try? server.stop() }
    let reply = try Self.exchange(port, path: "/v1/completions", timeout: 0.7,
      body: #"{"model":"fixture-model","stream":true,"prompt":"hi"}"#)
    #expect(!reply.timedOut)
    #expect(reply.text.contains("[DONE]") && reply.text.contains("Hello there"), "\(reply.text.prefix(400))")
    #expect(Self.count("\"text\":\"\"", in: reply.text) >= 4)
    #expect(reply.longestGap < 0.6, "longest silence \(reply.longestGap)")
  }

  @Test func aFastReplySendsNoKeepalive() throws {
    defer { EngineStreamKeepalive.interval.value = .seconds(10) }
    let (server, port) = try serve(prefill: .milliseconds(20), interval: .seconds(5))
    defer { try? server.stop() }
    let chat = try Self.exchange(port, path: "/v1/chat/completions", timeout: 5,
      body: #"{"model":"fixture-model","stream":true,"messages":[{"role":"user","content":"hi"}]}"#)
    #expect(Self.count("\"delta\":{}", in: chat.text) == 1, "only the closing frame has an empty delta")
    let messages = try Self.exchange(port, path: "/v1/messages", timeout: 5,
      body: #"{"model":"fixture-model","max_tokens":50,"stream":true,"messages":[{"role":"user","content":"hi"}]}"#)
    #expect(!messages.text.contains("event: ping"))
  }

  @Test func aFailureAfterKeepalivesIsATerminalErrorFrameNotAStatus() throws {
    defer { EngineStreamKeepalive.interval.value = .seconds(10) }
    let (server, port) = try serve(prefill: .milliseconds(700), fail: true)
    defer { try? server.stop() }
    let reply = try Self.exchange(port, path: "/v1/chat/completions", timeout: 5,
      body: #"{"model":"fixture-model","stream":true,"messages":[{"role":"user","content":"hi"}]}"#)
    #expect(reply.text.hasPrefix("HTTP/1.1 200"), "the stream had begun: \(reply.text.prefix(80))")
    #expect(reply.text.contains("\"error\"") && !reply.text.contains("[DONE]"), "\(reply.text.suffix(300))")
  }
}
