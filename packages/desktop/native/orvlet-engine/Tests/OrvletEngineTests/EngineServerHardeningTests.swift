// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Darwin
import Foundation
import Testing
@testable import OrvletEngine

/// Transport-level hardening of the loopback server (rows 2232, 2247, 2259, 2262, 2264, 2266): raw HTTP over a
/// socket against a responder with one model, so no Metal is needed.
final class HardeningResponder: LocalModelResponding, @unchecked Sendable {
  private let lock = NSLock()
  var holdSeconds: Double = 0
  private var started = 0
  private var finished = 0
  private var cancelled = 0
  var startedCount: Int { lock.withLock { started } }
  var finishedCount: Int { lock.withLock { finished } }
  var cancelledCount: Int { lock.withLock { cancelled } }

  func modelIdentifiers() async -> [String] { ["fixture-model"] }
  func complete(model: String, messages: [LocalChatMessage], maxTokens: Int?, temperature: Double?) async throws -> LocalChatCompletion {
    lock.withLock { started += 1 }
    defer { lock.withLock { finished += 1 } }
    if holdSeconds > 0 {
      do { try await Task.sleep(for: .seconds(holdSeconds)) } catch {
        lock.withLock { cancelled += 1 }
        throw error
      }
    }
    return LocalChatCompletion(text: "ok", promptTokens: 3, outputTokens: 1)
  }
  func stream(model: String, messages: [LocalChatMessage], maxTokens: Int?, temperature: Double?) async throws -> LocalModelStream {
    lock.withLock { started += 1 }
    let hold = holdSeconds
    let (events, continuation) = AsyncThrowingStream<LocalModelStreamEvent, Error>.makeStream()
    let worker = Task { [self] in
      continuation.yield(.text("Hello "))
      if hold > 0 {
        do { try await Task.sleep(for: .seconds(hold)) } catch {
          lock.withLock { cancelled += 1 }
          continuation.finish()
          return
        }
      }
      lock.withLock { finished += 1 }
      continuation.yield(.completion(LocalChatCompletion(text: "Hello there", promptTokens: 3, outputTokens: 2)))
      continuation.finish()
    }
    return LocalModelStream(events: events, cancel: { worker.cancel() }, wait: { await worker.value })
  }
}

struct SocketBox: @unchecked Sendable { let socket: RawSocket }

extension RawSocket {
  /// Everything the server sends until it closes (or the 10 s receive timeout).
  func readAll() -> String {
    var received = Data(), chunk = [UInt8](repeating: 0, count: 8192)
    while true {
      let count = recv(fd, &chunk, chunk.count, 0)
      if count <= 0 { break }
      received.append(contentsOf: chunk.prefix(count))
    }
    return String(decoding: received, as: UTF8.self)
  }
  static func status(of reply: String) -> Int {
    let first = reply.split(separator: " ", maxSplits: 2).dropFirst().first
    return first.flatMap { Int($0) } ?? 0
  }
}

@Suite(.serialized) struct EngineServerHardeningTests {
  static let token = String(repeating: "7", count: 64)
  static let chatBody = #"{"model":"fixture-model","messages":[{"role":"user","content":"hi"}]}"#

  static func head(_ port: UInt16, path: String = "/v1/chat/completions", extra: String) -> String {
    "POST \(path) HTTP/1.1\r\nHost: 127.0.0.1:\(port)\r\nAuthorization: Bearer \(token)\r\nContent-Type: application/json\r\nConnection: close\r\n\(extra)\r\n"
  }
  static func chunk(_ text: String) -> String { String(text.utf8.count, radix: 16) + "\r\n" + text + "\r\n" }

  func start(_ responder: HardeningResponder = HardeningResponder()) throws -> (LocalModelServer, UInt16) {
    let server = LocalModelServer(responder: responder, port: 0, accessToken: Self.token)
    try server.start()
    return (server, try #require(server.endpoint?.port).description.asPort)
  }

  // MARK: Row 2232 - chunked request bodies

  @Test func chunkedBodyIsDecodedAndAnswered() throws {
    let (server, port) = try start()
    defer { try? server.stop() }
    let socket = try RawSocket(port: port)
    let body = Self.chatBody
    let third = body.count / 3
    let parts = [String(body.prefix(third)), String(body.dropFirst(third).prefix(third)), String(body.dropFirst(third * 2))]
    socket.send(Self.head(port, extra: "Transfer-Encoding: chunked\r\n"))
    for part in parts { socket.send(Self.chunk(part)) }
    socket.send("0\r\n\r\n")
    let reply = socket.readAll()
    #expect(RawSocket.status(of: reply) == 200)
    #expect(reply.contains("\"ok\""))
  }

  @Test func chunkExtensionsAndTrailersAreAccepted() throws {
    let (server, port) = try start()
    defer { try? server.stop() }
    let socket = try RawSocket(port: port)
    socket.send(Self.head(port, extra: "Transfer-Encoding: chunked\r\n"))
    socket.send(String(Self.chatBody.utf8.count, radix: 16) + ";note=1\r\n" + Self.chatBody + "\r\n0\r\nX-Checksum: 1\r\n\r\n")
    #expect(RawSocket.status(of: socket.readAll()) == 200)
  }

  @Test func transferEncodingWithContentLengthIsRefused() throws {
    let (server, port) = try start()
    defer { try? server.stop() }
    let socket = try RawSocket(port: port)
    socket.send(Self.head(port, extra: "Transfer-Encoding: chunked\r\nContent-Length: \(Self.chatBody.utf8.count)\r\n") + Self.chunk(Self.chatBody) + "0\r\n\r\n")
    #expect(RawSocket.status(of: socket.readAll()) == 400)
  }

  @Test func otherTransferCodingsAreRefused() throws {
    let (server, port) = try start()
    defer { try? server.stop() }
    let socket = try RawSocket(port: port)
    socket.send(Self.head(port, extra: "Transfer-Encoding: gzip, chunked\r\n") + Self.chunk(Self.chatBody) + "0\r\n\r\n")
    #expect(RawSocket.status(of: socket.readAll()) == 400)
  }

  @Test func chunkedBodyPastTheEndpointLimitIsRefusedWith413() throws {
    let (server, port) = try start()
    defer { try? server.stop() }
    let socket = try RawSocket(port: port)
    // /api/embed allows 196,608 bytes; 4 chunks of 64 KiB pass it.
    socket.send(Self.head(port, path: "/api/embed", extra: "Transfer-Encoding: chunked\r\n"))
    let block = String(repeating: "a", count: 65_536)
    for _ in 0..<4 { socket.send(Self.chunk(block)) }
    socket.send("0\r\n\r\n")
    #expect(RawSocket.status(of: socket.readAll()) == 413)
  }

  @Test func malformedChunkSizeIsRefused() throws {
    let (server, port) = try start()
    defer { try? server.stop() }
    let socket = try RawSocket(port: port)
    socket.send(Self.head(port, extra: "Transfer-Encoding: chunked\r\n") + "zz\r\nabc\r\n0\r\n\r\n")
    #expect(RawSocket.status(of: socket.readAll()) == 400)
  }

  // MARK: Rows 2247, 2262, 2264, 2266 - admission, health, drain, disconnect

  static func chat(_ port: UInt16, stream: Bool = false) -> String {
    let body = stream ? #"{"model":"fixture-model","stream":true,"messages":[{"role":"user","content":"hi"}]}"# : chatBody
    return head(port, extra: "Content-Length: \(body.utf8.count)\r\n") + body
  }
  static func health(_ port: UInt16, token: String = EngineServerHardeningTests.token) throws -> (Int, [String: Any]) {
    let socket = try RawSocket(port: port)
    socket.send("GET /health HTTP/1.1\r\nHost: 127.0.0.1:\(port)\r\nAuthorization: Bearer \(token)\r\nConnection: close\r\n\r\n")
    let reply = socket.readAll()
    let json = reply.components(separatedBy: "\r\n\r\n").last.flatMap { try? JSONSerialization.jsonObject(with: Data($0.utf8)) as? [String: Any] } ?? [:]
    return (RawSocket.status(of: reply), json)
  }
  static func wait(_ seconds: Double, _ condition: () -> Bool) async -> Bool {
    let end = ContinuousClock.now.advanced(by: .milliseconds(Int(seconds * 1_000)))
    while ContinuousClock.now < end { if condition() { return true }; try? await Task.sleep(for: .milliseconds(10)) }
    return condition()
  }

  @Test func sixteenSimultaneousConnectionsEachGetAnAnswerNotAReset() async throws {
    let responder = HardeningResponder()
    responder.holdSeconds = 0.4
    let (server, port) = try start(responder)
    defer { try? server.stop() }
    let sockets = try (0..<16).map { _ in try RawSocket(port: port) }
    for socket in sockets { socket.send(Self.chat(port)) }
    let replies = await withTaskGroup(of: Int.self) { group in
      for socket in sockets { let box = SocketBox(socket: socket); group.addTask { RawSocket.status(of: box.socket.readAll()) } }
      return await group.reduce(into: [Int]()) { $0.append($1) }
    }
    #expect(replies.count == 16)
    #expect(replies.allSatisfy { [200, 429, 503].contains($0) }, "\(replies)")
    #expect(replies.contains(200))
  }

  @Test func theTenthRequestIsRefusedAndHealthReportsBusyQueuedAndStopping() async throws {
    let responder = HardeningResponder()
    responder.holdSeconds = 3
    let (server, port) = try start(responder)
    defer { try? server.stop() }
    let held = try (0..<9).map { _ in try RawSocket(port: port) }
    for socket in held { socket.send(Self.chat(port)) }
    #expect(await Self.wait(5) { server.admissionState.inFlight == 9 })
    let tenth = try RawSocket(port: port)
    tenth.send(Self.chat(port))
    let refusal = tenth.readAll()
    #expect(RawSocket.status(of: refusal) == 503, "\(refusal.prefix(200))")
    #expect(refusal.contains("engine_busy") && refusal.contains("Retry-After: 2"))
    let (status, health) = try Self.health(port)
    #expect(status == 200)
    #expect(health["busy"] as? Bool == true && health["queued"] as? Int == 8 && health["stopping"] as? Bool == false, "\(health)")
    // Row 2713: status carries the server's uptime (and the keep-alive when the responder unloads idle models).
    #expect((health["uptime_seconds"] as? Int ?? -1) >= 0 && health["version"] as? String == OrvletEngineMain.version, "\(health)")
    let draining = Task { await server.drain(seconds: 0.1) }
    #expect(await Self.wait(5) { server.admissionState.stopping })
    let (stoppingStatus, stopping) = try Self.health(port)
    #expect(stoppingStatus == 503 && stopping["status"] as? String == "stopping" && stopping["stopping"] as? Bool == true, "\(stopping)")
    let late = try RawSocket(port: port)
    late.send(Self.chat(port))
    #expect(RawSocket.status(of: late.readAll()) == 503)
    await draining.value
    #expect(server.admissionState.inFlight == 0)
  }

  @Test func stoppingEndsARunningStreamWithATerminalErrorEvent() async throws {
    let responder = HardeningResponder()
    responder.holdSeconds = 30
    let (server, port) = try start(responder)
    defer { try? server.stop() }
    let socket = try RawSocket(port: port)
    socket.send(Self.chat(port, stream: true))
    #expect(socket.readUntil("Hello"))
    await server.drain(seconds: 0.2)
    let rest = socket.readAll()
    #expect(rest.contains("request_cancelled"), "\(rest.prefix(300))")
    #expect(!rest.contains("[DONE]"))
    #expect(await Self.wait(2) { server.admissionState.inFlight == 0 })
    #expect(await Self.wait(2) { responder.cancelledCount == 1 })
  }

  @Test func closingTheConnectionStopsGenerationWithinASecondAndFreesTheSlot() async throws {
    let responder = HardeningResponder()
    responder.holdSeconds = 30
    let (server, port) = try start(responder)
    defer { try? server.stop() }
    var socket: RawSocket? = try RawSocket(port: port)
    socket?.send(Self.chat(port, stream: true))
    #expect(socket?.readUntil("Hello") == true)
    #expect(server.admissionState.inFlight == 1)
    socket = nil
    let closed = ContinuousClock.now
    #expect(await Self.wait(1) { responder.cancelledCount == 1 })
    #expect(closed.duration(to: .now) < .seconds(1.2))
    #expect(await Self.wait(1) { server.admissionState.inFlight == 0 })
    #expect(await Self.wait(1) { server.connectionCounts.normal == 0 })
  }
}

extension String {
  fileprivate var asPort: UInt16 { UInt16(self) ?? 0 }
}

// MARK: Rows 2259, 2268, 2284

@Suite(.serialized) struct EngineServerSecretsAndMetricsTests {
  static func temporaryDirectory() throws -> URL {
    let url = FileManager.default.temporaryDirectory.appendingPathComponent("engine-hardening-\(UUID().uuidString)", isDirectory: true)
    try FileManager.default.createDirectory(at: url, withIntermediateDirectories: true)
    return url
  }
  static func hex(_ length: Int = 64, _ character: Character = "a") -> String { String(repeating: String(character), count: length) }

  // 2284 - key file
  @Test func theKeyFileIsOwnerOnlyHoldsTheTokenAndIsNeverWorldReadable() throws {
    let directory = try Self.temporaryDirectory()
    defer { try? FileManager.default.removeItem(at: directory) }
    let token = try EngineAccessToken(initial: Self.hex(), directory: directory)
    let file = directory.appendingPathComponent(EngineAccessToken.fileName)
    #expect(try String(contentsOf: file, encoding: .utf8) == Self.hex())
    let mode = (try FileManager.default.attributesOfItem(atPath: file.path)[.posixPermissions] as? NSNumber)?.intValue ?? 0
    #expect(mode & 0o777 == 0o600)
    #expect(token.current == Self.hex())
  }

  @Test func matchingIsExactAndRejectsAnyDifferenceOrLength() throws {
    let token = try EngineAccessToken(initial: Self.hex(), directory: nil)
    #expect(token.matches(Self.hex()))
    #expect(!token.matches(Self.hex(64, "b")))
    #expect(!token.matches(Self.hex(63)))
    #expect(!token.matches(Self.hex() + "a"))
    #expect(!token.matches(""))
    #expect(!token.matches(String(repeating: "a", count: 4_000)))
  }

  @Test func rotatingReplacesTheFileAndInvalidatesTheOldTokenWithoutARestart() async throws {
    let directory = try Self.temporaryDirectory()
    defer { try? FileManager.default.removeItem(at: directory) }
    let holder = try EngineAccessToken(initial: Self.hex(64, "c"), directory: directory)
    let server = LocalModelServer(responder: HardeningResponder(), port: 0, accessToken: Self.hex(64, "c"))
    server.accessTokenHolder = holder
    try server.start()
    defer { try? server.stop() }
    let endpointPort = try #require(server.endpoint?.port)
    let port = try #require(UInt16(endpointPort.description))
    func status(_ token: String) throws -> Int {
      let socket = try RawSocket(port: port)
      socket.send("GET /v1/models HTTP/1.1\r\nHost: 127.0.0.1:\(port)\r\nAuthorization: Bearer \(token)\r\nConnection: close\r\n\r\n")
      return RawSocket.status(of: socket.readAll())
    }
    #expect(try status(Self.hex(64, "c")) == 200)
    let next = try holder.rotate()
    #expect(next != Self.hex(64, "c") && LocalAPIKeyStore.valid(next))
    #expect(try status(Self.hex(64, "c")) == 401, "the old token is refused at once")
    #expect(try status(next) == 200)
    let file = directory.appendingPathComponent(EngineAccessToken.fileName)
    #expect(try String(contentsOf: file, encoding: .utf8) == next)
    let mode = (try FileManager.default.attributesOfItem(atPath: file.path)[.posixPermissions] as? NSNumber)?.intValue ?? 0
    #expect(mode & 0o777 == 0o600)
  }

  @Test func theTokenNeverReachesTheLog() throws {
    let log = EngineLog(directory: nil)
    let holder = try EngineAccessToken(initial: Self.hex(64, "d"), directory: nil)
    holder.log = log
    log.redact(Self.hex(64, "d"))
    let next = try holder.rotate()
    log.warn("test", ["note": .string("old \(Self.hex(64, "d")) new \(next)")])
    let text = log.recent().map { "\($0.fields)" }.joined()
    #expect(!text.contains(Self.hex(64, "d")) && !text.contains(next))
  }

  // 2268 - metrics file
  static func record(prompt: Int = 20, output: Int = 11, first: Double = 120, duration: Double = 1_120) -> LocalAPIRequestRecord {
    LocalAPIRequestRecord(id: UUID(), timestamp: Date(), method: "POST", route: "/v1/chat/completions", model: "fixture-model",
      status: 200, outcome: .completed, promptTokens: prompt, outputTokens: output, firstTextMilliseconds: first, durationMilliseconds: duration)
  }

  @Test func theMetricsLineHasTokensVisibleLatencyAndUnknownDecodeWithoutPhaseTiming() throws {
    let line = try #require(EngineMetricsFile.line(for: Self.record()))
    let object = try #require(try JSONSerialization.jsonObject(with: Data(line.utf8)) as? [String: Any])
    #expect(object["prompt_tokens"] as? Int == 20 && object["output_tokens"] as? Int == 11)
    #expect(object["time_to_first_token_ms"] as? Double == 120)
    #expect(object["decode_tokens_per_second"] == nil)
    #expect(object["route"] as? String == "/v1/chat/completions" && object["model"] as? String == "fixture-model")
    #expect(!line.contains("\n"))
  }

  @Test func withAFileChosenEachRequestAddsOneLineAndWithoutOneNothingIsWritten() throws {
    let directory = try Self.temporaryDirectory()
    defer { try? FileManager.default.removeItem(at: directory) }
    let path = directory.appendingPathComponent("nested/metrics.jsonl").path
    EngineMetricsFile.append(Self.record(), to: nil)
    EngineMetricsFile.append(Self.record(), to: "   ")
    EngineMetricsFile.append(Self.record(), to: "relative.jsonl")
    #expect(!FileManager.default.fileExists(atPath: path))
    #expect(!FileManager.default.fileExists(atPath: "relative.jsonl"))
    for _ in 0..<3 { EngineMetricsFile.append(Self.record(), to: path) }
    let lines = try String(contentsOfFile: path, encoding: .utf8).split(separator: "\n")
    #expect(lines.count == 3)
    #expect(lines.allSatisfy { (try? JSONSerialization.jsonObject(with: Data($0.utf8))) != nil })
    let mode = (try FileManager.default.attributesOfItem(atPath: path)[.posixPermissions] as? NSNumber)?.intValue ?? 0
    #expect(mode & 0o777 == 0o600)
  }
}

// MARK: Row 2256 - readiness checks, row 2259 - unsupported fields

@Suite(.serialized) struct EngineReadinessAndFieldsTests {
  @Test func theManifestModelIDIsReadFromTheCheckpointFolder() throws {
    let directory = try EngineServerSecretsAndMetricsTests.temporaryDirectory()
    defer { try? FileManager.default.removeItem(at: directory) }
    #expect(EngineLoadVerification.manifestModelID(directory: directory) == nil)
    try Data(#"{"model_type":"flint"}"#.utf8).write(to: directory.appendingPathComponent("config.json"))
    try Data(#"{"model_id":"flint-int4","checkpoint_files":{"model-00000.safetensors":"a"}}"#.utf8).write(to: directory.appendingPathComponent("flint-int4.json"))
    #expect(EngineLoadVerification.manifestModelID(directory: directory) == "flint-int4")
  }

  @Test func identityMatchesTheFolderOrCatalogIDWithASeparatorBoundary() {
    #expect(EngineLoadVerification.matches(manifestID: "flint-int4", folder: "RecursiveSI--flint-int4", catalogID: "x"))
    #expect(EngineLoadVerification.matches(manifestID: "flint-int4", folder: "x", catalogID: "recursivesi/flint-int4"))
    #expect(EngineLoadVerification.matches(manifestID: "flint-int4", folder: "flint-int4", catalogID: "x"))
    #expect(!EngineLoadVerification.matches(manifestID: "flint-int4", folder: "RecursiveSI--flint-int8", catalogID: "other"))
    #expect(!EngineLoadVerification.matches(manifestID: "int4", folder: "RecursiveSI--flint-int4", catalogID: "x"), "a suffix without a separator is not a match")
  }

  @Test func eachFailureNamesTheCheckThatFailed() {
    #expect(EngineLoadVerification.identityFailure(manifestID: "flint-int4", loaded: "other").message.hasPrefix("The identity check failed"))
    #expect(EngineLoadVerification.generationFailure("no token.").message.hasPrefix("The generation check failed"))
    #expect(EngineLoadVerification.generationFailure("x").code == "load_verification_failed")
  }

  @Test func anUnsupportedFieldIsServedAndWarnedOncePerDistinctNameForTheSession() async throws {
    let log = EngineLog(directory: nil)
    let server = LocalModelServer(responder: HardeningResponder(), port: 0, accessToken: EngineServerHardeningTests.token)
    server.engineLog = log
    try server.start()
    defer { try? server.stop() }
    let endpointPort = try #require(server.endpoint?.port)
    let port = try #require(UInt16(endpointPort.description))
    func send(_ extra: String) -> Int {
      let body = #"{"model":"fixture-model","messages":[{"role":"user","content":"hi"}],"temperature":0\#(extra)}"#
      let socket = try! RawSocket(port: port)
      socket.send(EngineServerHardeningTests.head(port, extra: "Content-Length: \(body.utf8.count)\r\n") + body)
      return RawSocket.status(of: socket.readAll())
    }
    #expect(send(#","modalities":["text"],"service_tier":"auto""#) == 200)
    #expect(send(#","modalities":["text"]"#) == 200)
    #expect(send(#","store":true,"modalities":["text"]"#) == 200)
    #expect(send("") == 200)
    let warned = log.recent().filter { $0.level == "warn" && $0.event == "api.unsupported_field" }
    let names = warned.compactMap { entry -> String? in if case .string(let value)? = entry.fields["field"] { return value }; return nil }
    #expect(names.sorted() == ["modalities", "service_tier", "store"], "\(names)")
    #expect(warned.count == 3, "exactly one warning per distinct field")
  }
}
