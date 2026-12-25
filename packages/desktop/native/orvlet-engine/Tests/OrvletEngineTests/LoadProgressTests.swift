// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import Testing
@testable import OrvletEngine

/// Load progress and load cancellation (specs/orvlet-engine-load-progress.md). The loopback cases use a
/// fake responder that reports load events the way `EngineModelHost` does; real MLX and GGUF loads are in
/// `LoadProgressModelTests`.
private struct LoadingResponder: LocalModelResponding {
  var fails = false
  func modelIdentifiers() async -> [String] { ["fixture-model"] }
  func complete(model: String, messages: [LocalChatMessage], maxTokens: Int?, temperature: Double?) async throws -> LocalChatCompletion {
    LocalChatCompletion(text: "ok", promptTokens: 4, outputTokens: 1)
  }
  func stream(model: String, messages: [LocalChatMessage], maxTokens: Int?, temperature: Double?) async throws -> LocalModelStream {
    throw CoreFailure(code: "unavailable_capability", message: "unused")
  }
  func complete(model: String, request: LocalInferenceRequest) async throws -> LocalChatCompletion {
    LocalChatCompletion(text: "ok", promptTokens: 4, outputTokens: 1)
  }
  func stream(model: String, request: LocalInferenceRequest) async throws -> LocalModelStream {
    let observer = EngineLoadObserver.current
    observer?(EngineLoadProgress(loadId: "l1", model: model, phase: .started))
    var evicting = EngineLoadProgress(loadId: "l1", model: model, phase: .evicting)
    evicting.evictedModel = "older-model"
    observer?(evicting)
    for value in [0.25, 0.5] {
      var event = EngineLoadProgress(loadId: "l1", model: model, phase: .progress)
      event.fraction = value; event.estimated = false
      observer?(event)
    }
    if fails {
      var cancelled = EngineLoadProgress(loadId: "l1", model: model, phase: .cancelled)
      cancelled.error = .init(code: "load_cancelled", message: EngineLoadProgress.cancelledMessage)
      observer?(cancelled)
      throw CoreFailure(code: "load_cancelled", message: EngineLoadProgress.cancelledMessage)
    }
    observer?(EngineLoadProgress(loadId: "l1", model: model, phase: .succeeded))
    let (events, continuation) = AsyncThrowingStream<LocalModelStreamEvent, Error>.makeStream()
    continuation.yield(.text("ok"))
    continuation.yield(.completion(LocalChatCompletion(text: "ok", promptTokens: 4, outputTokens: 1)))
    continuation.finish()
    return LocalModelStream(events: events)
  }
}

@Suite(.serialized) struct LoadProgressTests {
  static let token = String(repeating: "2", count: 64)

  private func frames(_ port: UInt16, _ body: [String: Any]) async throws -> (status: Int, text: String, objects: [[String: Any]]) {
    let reply = try await http(port, "POST", path: "/v1/chat/completions", token: Self.token,
      body: try JSONSerialization.data(withJSONObject: body), contentType: "application/json")
    let text = String(decoding: reply.body, as: UTF8.self)
    let objects = text.split(separator: "\n").filter { $0.hasPrefix("data: {") }
      .compactMap { try? JSONSerialization.jsonObject(with: Data($0.dropFirst(6).utf8)) as? [String: Any] }
    return (reply.status, text, objects)
  }

  @Test func eventsEncodeWithoutAbsentFieldsAndUseSnakeCaseOnTheHTTPWire() throws {
    var event = EngineLoadProgress(loadId: "abc", model: "m", phase: .evicting, at: Date(timeIntervalSince1970: 1))
    event.evictedModel = "old"
    let object = try #require(try JSONSerialization.jsonObject(with: JSONEncoder().encode(event)) as? [String: Any])
    #expect(Set(object.keys) == ["loadId", "model", "phase", "at", "evictedModel"])
    #expect(object["at"] as? Double == 1000)
    #expect(event.wire["evicted_model"] as? String == "old")
    #expect(event.wire["phase"] as? String == "evicting")
    #expect(!event.isTerminal)
    #expect(EngineLoadProgress(loadId: "a", model: "m", phase: .cancelled).isTerminal)
  }

  @Test func throttleLimitsRateAndRequiresARise() {
    final class Clock: @unchecked Sendable { var now = Date(timeIntervalSince1970: 0) }
    let clock = Clock()
    let throttle = EngineLoadProgressThrottle(clock: { clock.now })
    #expect(throttle.admit(0.1) == 0.1)
    #expect(throttle.admit(0.5) == nil, "within 250 ms")
    clock.now += 0.3
    #expect(throttle.admit(0.105) == nil, "rose by less than 0.01")
    #expect(throttle.admit(0.5) == 0.5)
    clock.now += 0.3
    #expect(throttle.admit(2) == 1, "clamped")
    clock.now += 0.3
    #expect(throttle.admit(.nan) == nil)
  }

  @Test func mlxEstimateIsCappedAndNeverNegative() {
    #expect(EngineMLXLoadEstimate.fraction(baseline: 100, current: 50, weightsBytes: 1000) == 0)
    #expect(EngineMLXLoadEstimate.fraction(baseline: 100, current: 600, weightsBytes: 1000) == 0.5)
    #expect(EngineMLXLoadEstimate.fraction(baseline: 0, current: 5000, weightsBytes: 1000) == 0.99)
    #expect(EngineMLXLoadEstimate.fraction(baseline: 0, current: 5000, weightsBytes: 0) == nil)
  }

  @Test func cancelLoadWithoutALoadCancelsNothing() async {
    var options = EngineOptions(); options.home = "/nonexistent"
    let host = EngineModelHost(governor: EngineGovernor(observeSystem: false), options: options,
      scanCatalog: { _ in EngineCatalogScan(entries: [], folders: []) })
    let result = await host.cancelLoad()
    #expect(result.cancelled == false && result.model == nil)
  }

  @Test func aFailedLoadReportsStartedThenFailed() async throws {
    let folder = FileManager.default.temporaryDirectory.appendingPathComponent("orvlet-load-progress-\(UUID().uuidString)")
    try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: folder) }
    try Data("{}".utf8).write(to: folder.appendingPathComponent("config.json"))
    var options = EngineOptions(); options.home = "/nonexistent"
    let host = EngineModelHost(governor: EngineGovernor(observeSystem: false), options: options,
      scanCatalog: { _ in
        EngineCatalogScan(entries: [EngineCatalogEntry(id: "broken", name: "broken", source: "library", format: "mlx",
          path: folder.path, sizeBytes: 1024, quantization: nil)], folders: [])
      })
    final class Events: @unchecked Sendable { let lock = NSLock(); var list: [EngineLoadProgress] = [] }
    let events = Events()
    await host.setLoadProgressHandler { event in events.lock.withLock { events.list.append(event) } }
    await #expect(throws: (any Error).self) { _ = try await host.load("broken") }
    let seen = events.lock.withLock { events.list }
    #expect(seen.map(\.phase) == [.started, .failed])
    #expect(seen.first?.format == "mlx" && seen.first?.weightsBytes == 1024)
    #expect(Set(seen.map(\.loadId)).count == 1)
    #expect(seen.last?.error?.code != nil && seen.last?.error?.code != "load_cancelled")
    #expect(await host.status().loadingModel == nil)
    #expect(await host.cancelLoad().cancelled == false, "the finished load is no longer cancellable")
  }

  @Test func streamedRequestReceivesLoadChunksBeforeItsAnswerWhenAskedFor() async throws {
    let server = LocalModelServer(responder: LoadingResponder(), port: 0, accessToken: Self.token)
    try server.start()
    defer { try? server.stop() }
    let port = UInt16(try #require(server.endpoint?.port))
    let messages: [[String: Any]] = [["role": "user", "content": "hi"]]
    let reply = try await frames(port, ["messages": messages, "stream": true, "return_load_progress": true])
    #expect(reply.status == 200)
    let loads = reply.objects.compactMap { $0["model_load"] as? [String: Any] }
    #expect(loads.map { $0["phase"] as? String } == ["started", "evicting", "progress", "progress", "succeeded"])
    #expect(loads[1]["evicted_model"] as? String == "older-model")
    #expect(loads[2]["fraction"] as? Double == 0.25 && loads[2]["estimated"] as? Bool == false)
    #expect(reply.objects.filter { $0["model_load"] != nil }.allSatisfy { ($0["choices"] as? [Any])?.isEmpty == true })
    let firstText = reply.objects.firstIndex { ((($0["choices"] as? [[String: Any]])?.first?["delta"] as? [String: Any])?["content"] as? String) == "ok" }
    let lastLoad = reply.objects.lastIndex { $0["model_load"] != nil }
    #expect(firstText != nil && lastLoad != nil && lastLoad! < firstText!)
    #expect(reply.text.contains("[DONE]"))
    // Without the flag nothing extra is sent; without streaming the flag is refused.
    let plain = try await frames(port, ["messages": messages, "stream": true])
    #expect(plain.objects.allSatisfy { $0["model_load"] == nil })
    #expect(try await frames(port, ["messages": messages, "return_load_progress": true]).status == 400)
    #expect(try await frames(port, ["messages": messages, "stream": true, "return_load_progress": "yes"]).status == 400)
  }

  @Test func aLoadThatFailsAfterTheStreamBeganEndsWithAnErrorFrameAndNoDone() async throws {
    let server = LocalModelServer(responder: LoadingResponder(fails: true), port: 0, accessToken: Self.token)
    try server.start()
    defer { try? server.stop() }
    let port = UInt16(try #require(server.endpoint?.port))
    let reply = try await frames(port, ["messages": [["role": "user", "content": "hi"]], "stream": true, "return_load_progress": true])
    #expect(reply.status == 200)
    let phases = reply.objects.compactMap { ($0["model_load"] as? [String: Any])?["phase"] as? String }
    #expect(phases == ["started", "evicting", "progress", "progress"], "terminal failures arrive as the error frame")
    let error = try #require(reply.objects.last?["error"] as? [String: Any])
    #expect(error["code"] as? String == "load_cancelled")
    #expect(!reply.text.contains("[DONE]"))
    // Without the flag the same failure is an HTTP status.
    let plain = try await frames(port, ["messages": [["role": "user", "content": "hi"]], "stream": true])
    #expect(plain.status == 409)
  }
}
