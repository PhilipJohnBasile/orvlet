// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import Testing
@testable import OrvletEngine

private actor EmbeddingBarrier {
  private var continuation: CheckedContinuation<Void, Never>?
  private(set) var entered = false
  private var calls = 0
  func block() async { entered = true; await withCheckedContinuation { continuation = $0 } }
  func blockSecondCall() async { calls += 1; if calls == 2 { await block() } }
  func blockFirstCall() async -> Bool {
    calls += 1
    let first = calls == 1
    if first { await block() }
    return first
  }
  func resume() { continuation?.resume(); continuation = nil }
  func waitUntilEntered() async throws {
    for _ in 0..<5000 { if entered { return }; try await Task.sleep(for: .milliseconds(1)) }
    throw CoreFailure(code: "test_timeout", message: "Embedding fixture did not reach its barrier.")
  }
}

private struct LifecycleEncoder: NativeSentenceEncoder {
  let dimensions = 3
  var barrier: EmbeddingBarrier? = nil
  func sentenceVector(_ text: String, policy: NativeEmbeddingInputPolicy, contextTokens: Int?) async throws -> (vector: [Double], promptTokens: Int)? {
    await barrier?.blockSecondCall()
    try Task.checkCancellation()
    return ([1, 0, 0], 3)
  }
}

private struct CheckpointLifecycleEncoder: NativeSentenceEncoder {
  let dimensions = 3
  var barrier: EmbeddingBarrier? = nil
  var checkpointPipeline: NativeCheckpointEmbeddingPipeline? {
    .init(tokenLimit: 128, truncationSide: "right", pooling: "mean", normalize: false)
  }
  func sentenceVector(_ text: String, policy: NativeEmbeddingInputPolicy, contextTokens: Int?) async throws -> (vector: [Double], promptTokens: Int)? {
    ([1, 0, 0], 3)
  }
  func checkpointSentenceVector(_ text: String) async throws -> (vector: [Double], promptTokens: Int)? {
    await barrier?.blockSecondCall()
    try Task.checkCancellation()
    return ([3, 4, 0], 3)
  }
}

private struct MultimodalLifecycleEncoder: NativeMultimodalEmbeddingEncoder {
  let dimensions = 3
  let multimodalIdentity = "sha256:" + String(repeating: "a", count: 64)
  var barrier: EmbeddingBarrier? = nil
  var failFirstCall = false
  func sentenceVector(_ text: String, policy: NativeEmbeddingInputPolicy, contextTokens: Int?) async throws -> (vector: [Double], promptTokens: Int)? {
    ([1, 0, 0], 1)
  }
  func multimodalVector(_ input: LocalMultimodalEmbeddingInput, maximumTextWindows: Int) async throws
    -> (vector: [Double], promptTokens: Int, textWindows: Int) {
    let first = await barrier?.blockFirstCall() ?? false
    try Task.checkCancellation()
    if first && failFirstCall {
      throw CoreFailure(code: "fixture_failure", message: "The multimodal lifecycle fixture failed.")
    }
    return ([1, 0, 0], 1, 1)
  }
}

@Suite(.serialized) struct EmbeddingLifecycleTests {
  init() { MetalLibraryAnchor.register }
  private func options() -> EngineOptions {
    var value = EngineOptions(); value.home = "/nonexistent"; value.embeddingModel = "encoder"; value.idleUnloadSeconds = 0
    return value
  }
  private func host(_ options: EngineOptions,
    loader: @escaping @Sendable (EngineCatalogEntry, EngineGovernor) async throws -> any NativeSentenceEncoder) -> EngineModelHost {
    EngineModelHost(governor: EngineGovernor(observeSystem: false), options: options, scanCatalog: { settings in
      var entry = EngineCatalogEntry(id: "encoder", name: "encoder", source: "library", format: "gguf", path: settings.home ?? "/fixture", sizeBytes: 0, quantization: nil)
      entry.kind = "embedding"
      return EngineCatalogScan(entries: [entry], folders: [])
    }, loadEmbedding: loader)
  }

  @Test func queuedConfigurationAndCancelledLoadsCannotRestoreAResidentEncoder() async throws {
    for mode in ["selection", "root", "cancel"] {
      let barrier = EmbeddingBarrier()
      var settings = options()
      let owner = host(settings) { _, _ in await barrier.block(); return LifecycleEncoder() }
      let task = Task { try await owner.embed(model: "encoder", inputs: ["hello"], options: .init(keepAlive: .pinned)) }
      try await barrier.waitUntilEntered()
      if mode == "cancel" {
        task.cancel()
        await barrier.resume()
        await #expect(throws: (any Error).self) { try await task.value }
      } else {
        if mode == "selection" { settings.embeddingModel = nil }
        else { settings.home = "/changed-root" }
        let configure = Task { try await owner.configure(settings) }
        for _ in 0..<5000 {
          if await owner.queuedTurnWaitersForTesting() == 1 { break }
          try await Task.sleep(for: .milliseconds(1))
        }
        #expect(await owner.queuedTurnWaitersForTesting() == 1)
        await barrier.resume()
        _ = try await task.value
        try await configure.value
      }
      #expect(await owner.status().embeddingModel == nil)
      await owner.shutdown()
    }
  }

  @Test func checkpointProfileDoesNotLeakIntoDefaultRequestsOrPermitWindowOverrides() async throws {
    let owner = host(options()) { _, _ in CheckpointLifecycleEncoder() }
    let (raw, _) = try await owner.embed(model: "encoder", inputs: ["raw"], options: .init(profile: .checkpoint))
    #expect(raw.vectors == [[3, 4, 0]])
    #expect(raw.checkpointPipeline?.normalize == false)
    let (product, _) = try await owner.embed(model: "encoder", inputs: ["default"])
    #expect(product.vectors == [[1, 0, 0]] && product.checkpointPipeline == nil)
    #expect(await owner.configuredEmbeddingModel() == "encoder")
    await #expect(throws: (any Error).self) {
      try await owner.embed(model: "encoder", inputs: ["invalid"], options: .init(contextTokens: 32, profile: .checkpoint))
    }
    await owner.shutdown()
  }

  @Test func checkpointCancellationReleasesTheSameTurnBeforeDefaultRetry() async throws {
    let barrier = EmbeddingBarrier()
    let owner = host(options()) { _, _ in CheckpointLifecycleEncoder(barrier: barrier) }
    let active = Task { try await owner.embed(model: "encoder", inputs: ["first", "second"], options: .init(profile: .checkpoint)) }
    try await barrier.waitUntilEntered()
    active.cancel()
    await barrier.resume()
    await #expect(throws: (any Error).self) { try await active.value }
    let (retry, _) = try await owner.embed(model: "encoder", inputs: ["after cancellation"])
    #expect(retry.vectors == [[1, 0, 0]] && retry.checkpointPipeline == nil)
    #expect(await owner.status().requestsWaiting == 0)
    await owner.shutdown()
  }

  @Test func expiryWaitsForActiveLeaseAndNewerHintInvalidatesQueuedExpiry() async throws {
    let barrier = EmbeddingBarrier()
    let owner = host(options()) { _, _ in LifecycleEncoder(barrier: barrier) }
    _ = try await owner.embed(model: "encoder", inputs: ["first"], options: .init(keepAlive: .seconds(0.05)))
    let second = Task { try await owner.embed(model: "encoder", inputs: ["second"], options: .init(keepAlive: .pinned)) }
    try await barrier.waitUntilEntered()
    try await Task.sleep(for: .milliseconds(100))
    #expect(await owner.status().embeddingModel == "encoder")
    await barrier.resume()
    _ = try await second.value
    try await Task.sleep(for: .milliseconds(50))
    #expect(await owner.status().embeddingModel == "encoder")
    await owner.unloadIfIdle()
    #expect(await owner.status().embeddingModel == "encoder")
    _ = try await owner.embed(model: "encoder", inputs: ["release"], options: .init(keepAlive: .seconds(0)))
    #expect(await owner.status().embeddingModel == nil)
    #expect(await owner.configuredEmbeddingModel() == "encoder")
    await owner.shutdown()
  }

  @Test func queuedRequestCannotRetargetTheSameIdentifierToAnotherRoot() async throws {
    var settings = options()
    let owner = host(settings) { _, _ in LifecycleEncoder() }
    try await owner.beginImageTurn()
    settings.home = "/different-root"
    let configure = Task { try await owner.configure(settings) }
    for _ in 0..<5000 {
      if await owner.status().requestsWaiting == 1 { break }
      try await Task.sleep(for: .milliseconds(1))
    }
    #expect(await owner.status().requestsWaiting == 1)
    let queued = Task { try await owner.embed(model: "encoder", inputs: ["queued"]) }
    for _ in 0..<5000 {
      if await owner.status().requestsWaiting == 2 { break }
      try await Task.sleep(for: .milliseconds(1))
    }
    #expect(await owner.status().requestsWaiting == 2)
    await owner.endImageTurn(counted: false)
    try await configure.value
    await #expect(throws: (any Error).self) { try await queued.value }
    #expect(await owner.status().embeddingModel == nil)
    _ = try await owner.embed(model: "encoder", inputs: ["new request"])
    #expect(await owner.status().embeddingModel == "encoder")
    await owner.shutdown()
  }

  @Test func positiveExpiryAndOmittedHintRespectTheirSeparatePolicies() async throws {
    let owner = host(options()) { _, _ in LifecycleEncoder() }
    _ = try await owner.embed(model: "encoder", inputs: ["expire"], options: .init(keepAlive: .seconds(0.02)))
    for _ in 0..<200 {
      if await owner.status().embeddingModel == nil { break }
      try await Task.sleep(for: .milliseconds(5))
    }
    #expect(await owner.status().embeddingModel == nil)
    _ = try await owner.embed(model: "encoder", inputs: ["pin"], options: .init(keepAlive: .pinned))
    _ = try await owner.embed(model: "encoder", inputs: ["existing behavior"])
    await owner.unloadIfIdle()
    #expect(await owner.status().embeddingModel == nil)
    #expect(await owner.configuredEmbeddingModel() == "encoder")
    await owner.shutdown()
  }

  @Test func durationParsingAndBoundaryTokenLayoutsAreExact() throws {
    #expect(try NativeEmbeddingKeepAlive.parse(0) == .seconds(0))
    #expect(try NativeEmbeddingKeepAlive.parse("-0") == .seconds(0))
    #expect(try NativeEmbeddingKeepAlive.parse("+0") == .seconds(0))
    #expect(try NativeEmbeddingKeepAlive.parse(-1) == .pinned)
    #expect(try NativeEmbeddingKeepAlive.parse("-1s") == .pinned)
    #expect(try NativeEmbeddingKeepAlive.parse("1h30m250ms") == .seconds(5400.25))
    #expect(try NativeEmbeddingKeepAlive.parse("500µs") == .seconds(0.0005))
    let invalid: [Any] = [true, NSNull(), "bad", "1m trailing", "1", "1ms2", "1..5s", "1e999h"]
    for value in invalid {
      #expect(throws: (any Error).self) { try NativeEmbeddingKeepAlive.parse(value) }
    }
    let plain: [Int32] = [10, 11]
    let eos = try NativeGGUFEncoder.boundaries(plain: plain, decorated: [10, 11, 2], empty: [2])
    #expect(eos.0.isEmpty && eos.1 == [2])
    let both = try NativeGGUFEncoder.boundaries(plain: plain, decorated: [1, 10, 11, 2, 3], empty: [1, 2, 3])
    #expect(both.0 == [1] && both.1 == [2, 3])
    #expect(throws: (any Error).self) { try NativeGGUFEncoder.boundaries(plain: plain, decorated: [1, 12, 2], empty: [1, 2]) }
  }
}

extension EmbeddingLifecycleTests {
  private func multimodalSettings(root: URL, state: URL) throws -> EngineOptions {
    try Data(#"{"model_type":"clip","architectures":["CLIPModel"]}"#.utf8)
      .write(to: root.appendingPathComponent("config.json"))
    var settings = options()
    settings.home = root.path
    settings.stateDirectory = state.path
    return settings
  }

  private func multimodalCompletionAndRepeat(_ outcome: String) async throws {
    let fixture = ModelSignatureTests(), root = try fixture.folder(), state = try fixture.folder()
    defer { try? FileManager.default.removeItem(at: root); try? FileManager.default.removeItem(at: state) }
    let settings = try multimodalSettings(root: root, state: state)
    let barrier = EmbeddingBarrier()
    let owner = host(settings) { _, _ in
      MultimodalLifecycleEncoder(barrier: barrier, failFirstCall: outcome == "error")
    }
    let input = LocalMultimodalEmbeddingInput(id: "fixture", content: .text("fixture"))
    let active = Task { try await owner.embedMultimodal(model: "encoder", inputs: [input]) }
    try await barrier.waitUntilEntered()
    let admitted = await owner.status()
    #expect(admitted.state == "busy" && admitted.embeddingModel == "encoder")
    #expect(admitted.model == nil && admitted.requestsWaiting == 0)
    #expect(await owner.gateBusy)
    if outcome == "cancel" { active.cancel() }
    await barrier.resume()
    switch outcome {
    case "success":
      let (result, descriptor) = try await active.value
      #expect(result.vectors == [[1, 0, 0]] && result.promptTokens == 1)
      #expect(descriptor.dimensions == 3 && descriptor.identity == MultimodalLifecycleEncoder().multimodalIdentity)
    case "error":
      do {
        _ = try await active.value
        Issue.record("The injected multimodal failure was not returned.")
      } catch let error as CoreFailure {
        #expect(error.code == "fixture_failure")
      }
    default:
      await #expect(throws: CancellationError.self) { try await active.value }
    }
    let terminal = await owner.status()
    #expect(terminal.state == "idle" && terminal.requestsWaiting == 0)
    #expect(terminal.requestsServed == (outcome == "success" ? 1 : 0))
    #expect(!(await owner.gateBusy))
    let (retry, _) = try await owner.embedMultimodal(model: "encoder", inputs: [input])
    #expect(retry.vectors == [[1, 0, 0]] && retry.promptTokens == 1)
    #expect(await owner.status().state == "idle")
    #expect(await owner.status().requestsWaiting == 0)
    #expect(!(await owner.gateBusy))
    #expect(await owner.configuredEmbeddingModel() == "encoder")
    await owner.shutdown()
  }

  @Test func admittedMultimodalSuccessReportsBusyAndReleasesBeforeRepeat() async throws {
    try await multimodalCompletionAndRepeat("success")
  }

  @Test func admittedMultimodalFailureReportsBusyAndReleasesBeforeRepeat() async throws {
    try await multimodalCompletionAndRepeat("error")
  }

  @Test func admittedMultimodalCancellationReportsBusyAndReleasesBeforeRepeat() async throws {
    try await multimodalCompletionAndRepeat("cancel")
  }

  @Test func queuedMultimodalCancellationHasNoActiveWorkAndKeepsTheHeldTurn() async throws {
    let fixture = ModelSignatureTests(), root = try fixture.folder(), state = try fixture.folder()
    defer { try? FileManager.default.removeItem(at: root); try? FileManager.default.removeItem(at: state) }
    let settings = try multimodalSettings(root: root, state: state)
    let owner = host(settings) { _, _ in MultimodalLifecycleEncoder() }
    let input = LocalMultimodalEmbeddingInput(id: "fixture", content: .text("fixture"))
    try await owner.acquire()
    let queued = Task { try await owner.embedMultimodal(model: "encoder", inputs: [input]) }
    for _ in 0..<5000 {
      if await owner.queuedTurnWaitersForTesting() == 1 { break }
      try await Task.sleep(for: .milliseconds(1))
    }
    #expect(await owner.queuedTurnWaitersForTesting() == 1)
    #expect(await owner.status().state == "idle")
    queued.cancel()
    await #expect(throws: CancellationError.self) { try await queued.value }
    let cancelled = await owner.status()
    #expect(cancelled.state == "idle" && cancelled.embeddingModel == nil && cancelled.requestsWaiting == 0)
    #expect(cancelled.requestsServed == 0)
    #expect(await owner.gateBusy)
    await owner.release()
    #expect(!(await owner.gateBusy))
    let (retry, _) = try await owner.embedMultimodal(model: "encoder", inputs: [input])
    #expect(retry.vectors == [[1, 0, 0]] && retry.promptTokens == 1)
    #expect(await owner.status().state == "idle")
    #expect(await owner.status().requestsWaiting == 0)
    #expect(!(await owner.gateBusy))
    await owner.shutdown()
  }

  @Test func signedEmbeddingAdmissionAndRevocationShareTheActiveTurn() async throws {
    let fixture = ModelSignatureTests(), root = try fixture.folder(), state = try fixture.folder()
    defer { try? FileManager.default.removeItem(at: root); try? FileManager.default.removeItem(at: state) }
    try Data("encoder artifact".utf8).write(to: root.appendingPathComponent("weights.bin"))
    let fingerprint = try fixture.sign(root)
    var settings = options(); settings.home = root.path; settings.stateDirectory = state.path
    let barrier = EmbeddingBarrier()
    let owner = host(settings) { _, _ in LifecycleEncoder(barrier: barrier) }
    await #expect(throws: CoreFailure.self) { try await owner.embed(model: "encoder", inputs: ["blocked"]) }
    #expect(await owner.status().embeddingModel == nil)
    _ = try await owner.modelSignature("encoder", fingerprint: fingerprint, decision: "trusted")
    _ = try await owner.embed(model: "encoder", inputs: ["warm"], options: .init(keepAlive: .pinned))
    let active = Task { try await owner.embed(model: "encoder", inputs: ["active"], options: .init(keepAlive: .pinned)) }
    try await barrier.waitUntilEntered()
    let revoked = Task { try await owner.modelSignature("encoder", fingerprint: fingerprint, decision: "revoked") }
    await barrier.resume()
    _ = try await active.value
    #expect(try await revoked.value.status == "revoked")
    #expect(await owner.status().embeddingModel == nil)
    await #expect(throws: CoreFailure.self) { try await owner.embed(model: "encoder", inputs: ["blocked again"]) }
    await owner.shutdown()
  }
}


private struct CLIPClassificationLifecycleEncoder: NativeCLIPClassifyingEncoder {
  let dimensions = 3
  let multimodalIdentity = "sha256:" + String(repeating: "a", count: 64)
  var barrier: EmbeddingBarrier
  var failFirstCall = false
  func sentenceVector(_ text: String, policy: NativeEmbeddingInputPolicy, contextTokens: Int?) async throws
    -> (vector: [Double], promptTokens: Int)? { ([1, 0, 0], 1) }
  func multimodalVector(_ input: LocalMultimodalEmbeddingInput, maximumTextWindows: Int) async throws
    -> (vector: [Double], promptTokens: Int, textWindows: Int) { ([1, 0, 0], 1, 1) }
  func classifyImage(_ image: LocalImageInput, labels: [String]) async throws -> NativeCLIPClassification {
    let first = await barrier.blockFirstCall()
    try Task.checkCancellation()
    if first && failFirstCall { throw CoreFailure(code: "fixture_failure", message: "The classification fixture failed.") }
    return .init(logits: [2, 2], probabilities: [0.5, 0.5], labelInputIDs: [[49406, 320, 49407], [49406, 320, 49407]], logitScale: 4)
  }
}

extension EmbeddingLifecycleTests {
  @Test(arguments: ["success", "error", "cancel"])
  func classificationSharesTheEmbeddingTurnAndReleasesBeforeRepeat(_ outcome: String) async throws {
    let fixture = ModelSignatureTests(), root = try fixture.folder(), state = try fixture.folder()
    defer { try? FileManager.default.removeItem(at: root); try? FileManager.default.removeItem(at: state) }
    let barrier = EmbeddingBarrier()
    let owner = host(try multimodalSettings(root: root, state: state)) { _, _ in
      CLIPClassificationLifecycleEncoder(barrier: barrier, failFirstCall: outcome == "error")
    }
    let image = try EngineImageInput.dataURL(visionDataURL(visionTestImage(width: 32, height: 32, text: nil)), detail: .auto)
    let active = Task { try await owner.classifyImage(model: "encoder", image: image, labels: ["one", "two"]) }
    try await barrier.waitUntilEntered()
    #expect(await owner.status().state == "busy")
    #expect(await owner.gateBusy)
    if outcome == "cancel" { active.cancel() }
    await barrier.resume()
    if outcome == "success" {
      let (result, descriptor) = try await active.value
      #expect(result.probabilities == [0.5, 0.5] && descriptor.id == "encoder")
    } else if outcome == "cancel" {
      await #expect(throws: CancellationError.self) { try await active.value }
    } else {
      await #expect(throws: CoreFailure.self) { try await active.value }
    }
    #expect(await owner.status().state == "idle")
    #expect(await owner.status().requestsWaiting == 0)
    #expect(await owner.status().requestsServed == (outcome == "success" ? 1 : 0))
    #expect(!(await owner.gateBusy))
    let (repeatResult, _) = try await owner.classifyImage(model: "encoder", image: image, labels: ["one", "two"])
    #expect(repeatResult.probabilities == [0.5, 0.5])
    #expect(await owner.configuredEmbeddingModel() == "encoder")
    let (embeddingResult, _) = try await owner.embedMultimodal(model: "encoder", inputs: [.init(id: "text", content: .text("one"))])
    #expect(embeddingResult.vectors == [[1, 0, 0]])
    #expect(await owner.status().state == "idle")
    #expect(!(await owner.gateBusy))
    await owner.shutdown()
  }
}
