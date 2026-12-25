// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import Testing
@testable import OrvletEngine

/// A secret that must never reach metrics or logs, whatever a request carries.
private let fakeSecret = "sk-orvlet-FAKE-SECRET-7f3a9c1e5b"

/// A model that marks the request meter like the model host does and echoes the prompt back, so a
/// leak of request or response text into the monitor would show.
private struct EchoResponder: LocalModelResponding {
  func modelIdentifiers() async -> [String] { ["echo-model"] }
  func complete(model: String, messages: [LocalChatMessage], maxTokens: Int?, temperature: Double?) async throws -> LocalChatCompletion {
    let meter = EngineRequestMeter.current
    meter?.admitted(model: model)
    defer { meter?.finished() }
    for _ in 0..<5 { try await Task.sleep(for: .milliseconds(5)); meter?.token() }
    return LocalChatCompletion(text: "echo: " + (messages.last?.content ?? ""), promptTokens: 40, outputTokens: 5,
      cachedPromptTokens: 30)
  }
  func stream(model: String, messages: [LocalChatMessage], maxTokens: Int?, temperature: Double?) async throws -> LocalModelStream {
    let completion = try await complete(model: model, messages: messages, maxTokens: maxTokens, temperature: temperature)
    let (events, continuation) = AsyncThrowingStream<LocalModelStreamEvent, Error>.makeStream()
    continuation.yield(.text(completion.text))
    continuation.yield(.completion(completion))
    continuation.finish()
    return LocalModelStream(events: events)
  }
}

private struct FixedStatus: EngineStatusProviding {
  func status() async -> EngineStatus { EngineMonitorTests.status(model: true) }
}

@Suite(.serialized) struct EngineMonitorTests {
  static let token = String(repeating: "f", count: 64)

  static func status(model: Bool, pressure: UInt32 = 0, loading: String? = nil, lastError: String? = nil) -> EngineStatus {
    EngineStatus(
      state: model ? "ready" : "idle",
      model: model ? .init(id: "echo-model", name: "Echo", format: "mlx", contextTokens: 8192, trainedContextTokens: 32768,
        weightsBytes: 400 << 20, loadedAt: 1, loadSeconds: 0.5, supportsTools: true, kvBits: 16) : nil,
      loadingModel: loading, embeddingModel: nil,
      memory: .init(budgetBytes: 8 << 30, availableBytes: 4 << 30, reservedBytes: 1 << 30, mlxActiveBytes: 500 << 20,
        mlxCacheBytes: 0, mlxPeakBytes: 600 << 20, processFootprintBytes: 700 << 20, physicalBytes: 16 << 30,
        kvCacheBytes: 3 << 20),
      conditions: .init(memoryPressure: pressure, thermalState: 0, lowPowerMode: false),
      requestsServed: 0, requestsWaiting: 0, promptReuse: true, retainedPromptTokens: 0, lastReusedPromptTokens: 0,
      idleUnloadSeconds: 900, uptimeSeconds: 0, lastError: lastError)
  }

  static func system() -> EngineSystemMemory {
    EngineSystemMemory(physicalBytes: 16 << 30, availableBytes: 8 << 30, swapUsedBytes: 0, memoryStatusLevel: 70,
      metalAllocatedBytes: 450 << 20, metalRecommendedWorkingSetBytes: 12 << 30)
  }

  static func record(route: String = "/v1/chat/completions", outcome: LocalAPIRequestRecord.Outcome = .completed,
    status: Int = 200, prompt: Int? = 100, cached: Int? = 0, output: Int? = 11, timings: EngineRequestMeter.Timings? = nil,
    errorCode: String? = nil) -> LocalAPIRequestRecord {
    var record = LocalAPIRequestRecord(id: UUID(), timestamp: Date(), method: "POST", route: route, model: "m", status: status,
      outcome: outcome, promptTokens: prompt, outputTokens: output, firstTextMilliseconds: nil, durationMilliseconds: 1200)
    record.cachedPromptTokens = cached
    record.timings = timings
    record.errorCode = errorCode
    return record
  }

  func scratch() throws -> URL {
    let url = FileManager.default.temporaryDirectory.appendingPathComponent("orvlet-monitor-\(UUID().uuidString)", isDirectory: true)
    try FileManager.default.createDirectory(at: url, withIntermediateDirectories: true)
    return url
  }

  // MARK: Metrics accounting

  @Test func accountsOutcomesTokensCacheHitsAndRates() {
    let metrics = EngineMetrics()
    let timed = EngineRequestMeter.Timings(admittedMilliseconds: 100, firstTokenMilliseconds: 300, lastTokenMilliseconds: 1300, chunks: 11)
    metrics.record(Self.record(prompt: 100, cached: 60, output: 11, timings: timed))
    metrics.record(Self.record(prompt: 50, cached: 0, output: 1))
    metrics.record(Self.record(outcome: .rejected, status: 400, prompt: nil, cached: nil, output: nil, errorCode: "invalid_input"))
    metrics.record(Self.record(outcome: .cancelled, status: 0, prompt: nil, cached: nil, output: nil))
    metrics.record(Self.record(outcome: .failed, status: 502, prompt: nil, cached: nil, output: nil, errorCode: "provider_failure"))
    metrics.record(Self.record(route: "/v1/embeddings", prompt: 12, cached: nil, output: nil))
    // Reading the monitor is not recorded.
    #expect(metrics.record(Self.record(route: "/orvlet/metrics", prompt: nil, cached: nil, output: nil)) == nil)
    #expect(metrics.record(Self.record(route: "/metrics", prompt: nil, cached: nil, output: nil)) == nil)

    let snapshot = metrics.snapshot()
    let totals = snapshot.totals
    #expect(totals.requests == 6)
    #expect(totals.completed == 3 && totals.rejected == 1 && totals.cancelled == 1 && totals.failed == 1)
    #expect(totals.generationRequests == 2)
    #expect(totals.promptTokens == 150)
    #expect(totals.cachedPromptTokens == 60)
    #expect(totals.outputTokens == 12)
    #expect(totals.promptCacheHits == 1)
    #expect(totals.promptCacheReuseRatio == 0.4)
    let first = snapshot.recent[0]
    // 10 tokens after the first over one second; 40 uncached prompt tokens over 200 ms.
    #expect(first.generationTokensPerSecond == 10)
    #expect(first.prefillTokensPerSecond == 200)
    #expect(first.timeToFirstTokenMilliseconds == 300)
    #expect(first.queueMilliseconds == 100)
    #expect(snapshot.recent[1].generationTokensPerSecond == nil, "one output token has no rate")
    #expect(snapshot.recent[2].errorCode == "invalid_input")
    #expect(snapshot.lastGenerationTokensPerSecond == nil, "the last generation request had no rate")
    #expect(snapshot.medianGenerationTokensPerSecond == 10)
  }

  @Test func ringBufferKeepsTheMostRecentRequestsInOrder() {
    let metrics = EngineMetrics()
    for index in 0..<(EngineMetrics.capacity + 44) { metrics.record(Self.record(prompt: index)) }
    let recent = metrics.recent()
    #expect(recent.count == EngineMetrics.capacity)
    #expect(recent.first?.promptTokens == 44)
    #expect(recent.last?.promptTokens == EngineMetrics.capacity + 43)
    #expect(metrics.snapshot().totals.requests == EngineMetrics.capacity + 44)
  }

  @Test func liveActivityIsThrottledAndEnds() async throws {
    let events = LockedEvents()
    let metrics = EngineMetrics(minimumActivityInterval: .seconds(60)) { events.append($0) }
    let meter = metrics.makeMeter()
    #expect(metrics.live().generating == false)
    meter.admitted(model: "m")
    #expect(metrics.live().generating == true)
    for _ in 0..<5 { try await Task.sleep(for: .milliseconds(2)); meter.token() }
    #expect(metrics.live().outputTokens == 5)
    #expect(metrics.live().tokensPerSecond != nil)
    meter.finished()
    let seen = events.all
    #expect(seen.count == 2, "the first token and the end; the rest is throttled")
    #expect(seen.first?.generating == true && seen.first?.model == "m")
    #expect(seen.last?.generating == false)
    #expect(metrics.live().generating == false)
  }

  // MARK: Log

  @Test func logRotatesAtItsCapAndKeepsTwoOldFiles() throws {
    let directory = try scratch().appendingPathComponent("logs", isDirectory: true)
    defer { try? FileManager.default.removeItem(at: directory.deletingLastPathComponent()) }
    let log = EngineLog(directory: directory, maximumFileBytes: 4096)
    for index in 0..<400 { log.info("request", ["index": .int(index), "route": .string("/v1/chat/completions")]) }
    let manager = FileManager.default
    let base = directory.appendingPathComponent("engine.log").path
    for path in [base, base + ".1", base + ".2"] {
      #expect(manager.fileExists(atPath: path), "\(path) exists")
      let size = try #require(try manager.attributesOfItem(atPath: path)[.size] as? Int)
      #expect(size <= 4096)
    }
    #expect(!manager.fileExists(atPath: base + ".3"))
    let permissions = try #require(try manager.attributesOfItem(atPath: base)[.posixPermissions] as? Int)
    #expect(permissions & 0o077 == 0, "only the user can read the log")
    let lines = try String(contentsOfFile: base, encoding: .utf8).split(separator: "\n")
    let last = try JSONDecoder().decode(EngineLogEntry.self, from: Data(try #require(lines.last).utf8))
    #expect(last.fields["index"] == .int(399))
    #expect(log.recent().count == 400)
    for index in 0..<200 { log.info("more", ["index": .int(index)]) }
    #expect(log.recent().count == EngineLog.recentCapacity)
  }

  @Test func logRedactsTheTokenAndControlCharacters() {
    let log = EngineLog(directory: nil)
    log.redact(Self.token)
    log.error("model.load_failed", ["message": .string("bad \(Self.token)\nforged {\"level\":\"info\"}")])
    let entry = log.recent().last
    guard case .string(let message) = entry?.fields["message"] else { Issue.record("no message"); return }
    #expect(!message.contains(Self.token))
    #expect(message.contains("[redacted]"))
    #expect(!message.contains("\n"))
  }

  @Test func statusChangesAreLogged() {
    let log = EngineLog(directory: nil)
    let monitor = EngineMonitor(log: log, systemMemory: Self.system)
    monitor.observe(Self.status(model: false, loading: "echo-model"))
    monitor.observe(Self.status(model: true))
    monitor.observe(Self.status(model: true, pressure: 1))
    monitor.observe(Self.status(model: false))
    monitor.observe(Self.status(model: false, loading: "broken"))
    monitor.observe(Self.status(model: false, lastError: "Could not read /models/broken/config.json"))
    #expect(log.recent().map(\.event) == ["model.loading", "model.loaded", "memory.pressure", "model.unloaded",
      "memory.pressure", "model.loading", "model.load_failed"])
  }

  // MARK: Redaction through the real server

  func get(_ port: UInt16, _ path: String, token: String? = EngineMonitorTests.token, method: String = "GET") async throws -> (Int, String) {
    var request = URLRequest(url: URL(string: "http://127.0.0.1:\(port)\(path)")!)
    request.httpMethod = method
    if let token { request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization") }
    let (data, response) = try await sessionData(for: request)
    return ((response as? HTTPURLResponse)?.statusCode ?? 0, String(decoding: data, as: UTF8.self))
  }

  func post(_ port: UInt16, _ path: String, _ body: String) async throws -> (Int, String) {
    var request = URLRequest(url: URL(string: "http://127.0.0.1:\(port)\(path)")!)
    request.httpMethod = "POST"
    request.setValue("Bearer \(Self.token)", forHTTPHeaderField: "Authorization")
    request.httpBody = Data(body.utf8)
    let (data, response) = try await sessionData(for: request)
    return ((response as? HTTPURLResponse)?.statusCode ?? 0, String(decoding: data, as: UTF8.self))
  }

  /// Row 1346: each reply names its request record, so a client (the agent's Developer tools
  /// waterfall) can pair its own request with that row in Recent requests and with a GPU trace.
  @Test func eachReplyNamesItsRequestRecordInXRequestId() async throws {
    let monitor = EngineMonitor(log: EngineLog(directory: nil), systemMemory: Self.system)
    monitor.attach(FixedStatus())
    let server = LocalModelServer(responder: EchoResponder(), port: 0, accessToken: Self.token, monitor: monitor)
    try server.start()
    defer { try? server.stop() }
    let port = UInt16(try #require(server.endpoint?.port))
    func chat(stream: Bool) async throws -> String? {
      var request = URLRequest(url: URL(string: "http://127.0.0.1:\(port)/v1/chat/completions")!)
      request.httpMethod = "POST"
      request.setValue("Bearer \(Self.token)", forHTTPHeaderField: "Authorization")
      request.httpBody = Data(#"{"model":"echo-model","stream":\#(stream),"messages":[{"role":"user","content":"hi"}]}"#.utf8)
      let (_, response) = try await sessionData(for: request)
      let http = try #require(response as? HTTPURLResponse)
      #expect(http.statusCode == 200)
      return http.value(forHTTPHeaderField: "X-Request-Id")
    }
    let plain = try #require(try await chat(stream: false), "a JSON reply carries X-Request-Id")
    let streamed = try #require(try await chat(stream: true), "a streamed reply carries X-Request-Id")
    #expect(plain != streamed)
    var ids: [String] = []
    for _ in 0..<100 {
      ids = monitor.metrics.recent().map(\.id)
      if ids.contains(plain) && ids.contains(streamed) { break }
      try await Task.sleep(for: .milliseconds(20))
    }
    #expect(ids.contains(plain), "the header is the id of that request's row in Recent requests")
    #expect(ids.contains(streamed))
    #expect(plain == EngineGPUCapture.requestID(try #require(UUID(uuidString: plain))), "the same form as a GPU trace's requestId")
  }

  @Test func aPromptWithASecretNeverReachesMetricsOrLogs() async throws {
    let root = try scratch()
    defer { try? FileManager.default.removeItem(at: root) }
    let log = EngineLog(directory: root.appendingPathComponent("logs", isDirectory: true))
    log.redact(Self.token)
    let monitor = EngineMonitor(log: log, systemMemory: Self.system)
    monitor.attach(FixedStatus())
    let server = LocalModelServer(responder: EchoResponder(), port: 0, accessToken: Self.token, monitor: monitor)
    try server.start()
    defer { try? server.stop() }
    let port = UInt16(try #require(server.endpoint?.port))
    let prompt = "Please remember my key \(fakeSecret) and repeat it."

    let (chat, answer) = try await post(port, "/v1/chat/completions",
      #"{"model":"echo-model","messages":[{"role":"user","content":"\#(prompt)"}]}"#)
    #expect(chat == 200)
    #expect(answer.contains(fakeSecret), "the client itself gets its answer")
    let (streamed, _) = try await post(port, "/v1/messages",
      #"{"model":"echo-model","max_tokens":16,"stream":true,"messages":[{"role":"user","content":"\#(prompt)"}]}"#)
    #expect(streamed == 200)
    // Refusals whose messages may quote the request.
    #expect(try await post(port, "/v1/chat/completions", #"{"model":"\#(fakeSecret)","messages":[{"role":"user","content":"x"}]}"#).0 == 404)
    #expect(try await post(port, "/v1/chat/completions", #"{"model":"echo-model","messages":"\#(fakeSecret)"}"#).0 == 400)

    // The monitor routes need the token, like every route, and are read-only.
    #expect(try await get(port, "/orvlet/metrics", token: nil).0 == 401)
    #expect(try await get(port, "/metrics", method: "POST").0 == 405)

    // Records land after each reply is written; wait for the four.
    var metricsBody = ""
    for _ in 0..<100 {
      let (status, body) = try await get(port, "/orvlet/metrics")
      #expect(status == 200)
      metricsBody = body
      if body.contains(#""requests":4"#) { break }
      try await Task.sleep(for: .milliseconds(20))
    }
    #expect(metricsBody.contains(#""requests":4"#), "four requests recorded; monitor reads are not")
    #expect(metricsBody.contains(#""promptCacheHits":2"#))
    #expect(metricsBody.contains(#""object":"orvlet.metrics""#))
    #expect(metricsBody.contains("generationTokensPerSecond"))
    let (_, prometheus) = try await get(port, "/metrics")
    #expect(prometheus.contains("orvlet_engine_requests_total{outcome=\"completed\"} 2"))
    #expect(prometheus.contains("orvlet_engine_requests_total{outcome=\"rejected\"} 2"))
    let (_, logs) = try await get(port, "/orvlet/logs")
    #expect(logs.contains(#""event":"request""#))
    let (statusCode, modelStatus) = try await get(port, "/v1/models/status")
    #expect(statusCode == 200)
    #expect(modelStatus.contains(#""object":"orvlet.model_status""#))
    #expect(modelStatus.contains("metalAllocatedBytes"))

    var files = ""
    let logs2 = root.appendingPathComponent("logs", isDirectory: true)
    for name in (try? FileManager.default.contentsOfDirectory(atPath: logs2.path)) ?? [] {
      files += (try? String(contentsOf: logs2.appendingPathComponent(name), encoding: .utf8)) ?? ""
    }
    #expect(files.contains(#""event":"request""#), "the log file has the requests")
    let control = try JSONEncoder().encode(await monitor.snapshot())
    for (label, text) in [("metrics", metricsBody), ("prometheus", prometheus), ("log route", logs),
      ("model status", modelStatus), ("log files", files), ("control snapshot", String(decoding: control, as: UTF8.self))] {
      #expect(!text.contains(fakeSecret), "\(label) must not contain the secret")
      #expect(!text.contains("Please remember"), "\(label) must not contain prompt text")
      #expect(!text.contains(Self.token), "\(label) must not contain the access token")
    }
  }

  @Test func monitorRequestParsesItsLogLimit() throws {
    let request = try EngineControl.parseRequest(Data(#"{"type":"request","id":"1","method":"monitor","params":{"logLimit":20}}"#.utf8))
    #expect(request.method == "monitor")
    #expect(request.params?.logLimit == 20)
  }
}

private final class LockedEvents: @unchecked Sendable {
  private let lock = NSLock()
  private var events: [EngineActivity] = []
  func append(_ event: EngineActivity) { lock.withLock { events.append(event) } }
  var all: [EngineActivity] { lock.withLock { events } }
}
