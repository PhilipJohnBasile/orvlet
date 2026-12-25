// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
import Foundation
import Testing
@testable import OrvletEngine

@Suite(.serialized) struct ContextAdmissionTests {
  init() { MetalLibraryAnchor.register }

  @Test func countsAreStrictAndGrowthIsBoundedAndIdempotent() throws {
    let valid = try EngineContextAdmissionRequest.parse(Data(#"{"model":"fixture","requiredContextTokens":50000}"#.utf8))
    #expect(valid.requiredContextTokens == 50000)
    for value in ["true", "0", "-1", "1.5", "1048577", #""50000""#] {
      #expect(throws: (any Error).self) {
        try EngineContextAdmissionRequest.parse(Data("{\"model\":\"fixture\",\"requiredContextTokens\":\(value)}".utf8))
      }
    }
    #expect(EngineContextAdmissionPolicy.target(current: 32768, required: 50000, trained: 131072, automatic: true) == 65536)
    #expect(EngineContextAdmissionPolicy.target(current: 32768, required: 40000, trained: 40960, automatic: true) == 40960)
    #expect(EngineContextAdmissionPolicy.target(current: 65536, required: 50000, trained: 131072, automatic: true) == nil)
    #expect(EngineContextAdmissionPolicy.target(current: 32768, required: 50000, trained: 131072, automatic: false) == nil)
    #expect(EngineContextAdmissionPolicy.target(current: 32768, required: 150000, trained: 131072, automatic: true) == nil)
  }

  @Test func gatewayCannotResizeAndMalformedInputNeverReachesTheOwner() async {
    let fixture = AdmissionFixture()
    let body = Data(#"{"model":"fixture","requiredContextTokens":50000}"#.utf8)
    let forbidden = await EngineCallerScope.$current.withValue("key:test") {
      await EngineContextAdmissionAPI.serve(method: "POST", body: body, engine: fixture)
    }
    #expect(forbidden.status == 403)
    #expect(await fixture.calls == 0)
    let malformed = await EngineContextAdmissionAPI.serve(method: "POST", body: Data("{}".utf8), engine: fixture)
    #expect(malformed.status == 400)
    #expect(await fixture.calls == 0)
    let good = await EngineContextAdmissionAPI.serve(method: "POST", body: body, engine: fixture)
    #expect(good.status == 200)
    #expect(good.body["contextTokens"] as? Int == 65536)
    #expect(await fixture.calls == 1)
  }

  @Test func cancelledAdmissionWaitsForExistingExclusiveWorkAndReleasesItsQueueEntry() async throws {
    let host = EngineModelHost(governor: EngineGovernor(observeSystem: false), options: EngineOptions())
    try await host.acquire()
    let request = Task { try await host.admitContext(.init(model: "not-loaded", requiredContextTokens: 50000)) }
    for _ in 0..<500 where await host.status().requestsWaiting == 0 { try await Task.sleep(for: .milliseconds(2)) }
    #expect(await host.status().requestsWaiting == 1)
    request.cancel()
    await #expect(throws: (any Error).self) { try await request.value }
    #expect(await host.status().requestsWaiting == 0)
    await host.release()
    #expect(await host.status().model == nil)
  }

  @Test func nonMemoryConfigureWaitsForGenerationAndAppliesAfterTheSameGate() async throws {
    let host = EngineModelHost(governor: EngineGovernor(observeSystem: false), options: EngineOptions())
    await host.configureTurnsForTesting(sharedCapacity: 2)
    try await host.acquire(shared: true)
    var next = EngineOptions(); next.promptReuse = false; next.idleUnloadSeconds = 12
    let operation = EngineConfigureOperation(requestID: "context-configure")
    let configure = Task {
      do {
        try await host.configure(next, request: operation)
        operation.finish(.completed(operation.requestID, status: await host.status()))
      } catch { operation.finish(operation.outcomeForFailure(error)) }
    }
    operation.attach(configure)
    for _ in 0..<500 where await host.queuedTurnWaitersForTesting() == 0 { try await Task.sleep(for: .milliseconds(2)) }
    #expect(await host.queuedTurnWaitersForTesting() == 1)
    #expect(!operation.mutationApplied)
    #expect(await host.options.promptReuse)
    await host.release(shared: true)
    await configure.value
    #expect(operation.outcome?.state == .completed)
    #expect(operation.mutationApplied)
    #expect(await host.options.promptReuse == false)
    #expect(await host.options.idleUnloadSeconds == 12)
    #expect(await host.queuedTurnWaitersForTesting() == 0)
  }

  @Test func cancellingQueuedNonMemoryConfigurePreservesAllOptions() async throws {
    let initial = EngineOptions()
    let host = EngineModelHost(governor: EngineGovernor(observeSystem: false), options: initial)
    try await host.acquire()
    var next = initial; next.promptReuse = false; next.idleUnloadSeconds = 12
    let operation = EngineConfigureOperation(requestID: "context-configure-cancel")
    let configure = Task {
      do {
        try await host.configure(next, request: operation)
        operation.finish(.completed(operation.requestID, status: await host.status()))
      } catch { operation.finish(operation.outcomeForFailure(error)) }
    }
    operation.attach(configure)
    for _ in 0..<500 where await host.queuedTurnWaitersForTesting() == 0 { try await Task.sleep(for: .milliseconds(2)) }
    #expect(await host.queuedTurnWaitersForTesting() == 1)
    let outcome = await operation.cancelAndWait()
    await configure.value
    #expect(outcome.state == .cancelled && outcome.mutationApplied == false)
    #expect(await host.options == initial)
    #expect(await host.queuedTurnWaitersForTesting() == 0)
    await host.release()
  }

  @Test func invalidConfigureIsRejectedBeforeWaitingForTheGate() async throws {
    let initial = EngineOptions()
    let host = EngineModelHost(governor: EngineGovernor(observeSystem: false), options: initial)
    try await host.acquire()
    var next = initial; next.cacheLimitBytes = -1
    let operation = EngineConfigureOperation(requestID: "context-configure-invalid")
    await #expect(throws: (any Error).self) { try await host.configure(next, request: operation) }
    #expect(!operation.mutationApplied)
    #expect(await host.options == initial)
    #expect(await host.queuedTurnWaitersForTesting() == 0)
    await host.release()
  }

  @Test func idleEncoderRetirementPreservesActiveTurnsAndExplicitHints() async throws {
    var options = EngineOptions(); options.home = "/nonexistent"; options.embeddingModel = "encoder"
    let host = EngineModelHost(governor: EngineGovernor(observeSystem: false), options: options,
      scanCatalog: { _ in
        var entry = EngineCatalogEntry(id: "encoder", name: "encoder", source: "library", format: "gguf",
          path: "/fixture", sizeBytes: 0, quantization: nil)
        entry.kind = "embedding"
        return EngineCatalogScan(entries: [entry], folders: [])
      }, loadEmbedding: { _, _ in AdmissionEncoder() })
    _ = try await host.embed(model: "encoder", inputs: ["fixture"])
    try await host.acquire()
    await host.unloadIfIdle()
    #expect(await host.status().embeddingModel == "encoder")
    await host.release()
    for hint: NativeEmbeddingKeepAlive in [.pinned, .seconds(60)] {
      _ = try await host.embed(model: "encoder", inputs: ["fixture"], options: .init(keepAlive: hint))
      await host.unloadIfIdle()
      #expect(await host.status().embeddingModel == "encoder")
    }
    _ = try await host.embed(model: "encoder", inputs: ["fixture"])
    await host.unloadIfIdle()
    #expect(await host.status().embeddingModel == nil)
    #expect(await host.configuredEmbeddingModel() == "encoder")
    await host.shutdown()
  }
}

private struct AdmissionEncoder: NativeSentenceEncoder {
  let dimensions = 3
  func sentenceVector(_ text: String, policy: NativeEmbeddingInputPolicy, contextTokens: Int?) async throws -> (vector: [Double], promptTokens: Int)? {
    ([1, 0, 0], 1)
  }
}

private actor AdmissionFixture: EngineContextAdmitting {
  var calls = 0
  func admitContext(_ request: EngineContextAdmissionRequest) async throws -> EngineContextAdmissionResult {
    calls += 1
    return .init(model: request.model, outcome: "expanded", previousContextTokens: 32768,
      contextTokens: 65536, trainedContextTokens: 131072)
  }
}
