// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import MLXLLM
import MLXLMCommon
import MLXNN
import Testing
@testable import OrvletEngine

private final class DraftHeadTestBox<T>: @unchecked Sendable {
  private let lock = NSLock()
  private var storage: T
  init(_ value: T) { storage = value }
  var value: T {
    get { lock.withLock { storage } }
    set { lock.withLock { storage = newValue } }
  }
}

/// Row 2765 (specs/orvlet-engine-self-trained-draft-head.md).
struct NativeDraftHeadSelfTrainingRow2765Tests {
  private func makeTempDir(_ label: String) throws -> URL {
    let dir = FileManager.default.temporaryDirectory
      .appendingPathComponent("orvlet-row2765-\(label)-\(UUID().uuidString)", isDirectory: true)
    try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
    return dir
  }

  @Test func optOutRecordsNothingAndClearsTheCorpus() {
    let corpus = NativeDraftTrainingCorpus(optedOut: true)
    corpus.record(reply: [1, 2, 3], targetIdentity: "m")
    #expect(corpus.tokenCount(for: "m") == 0)
    corpus.setOptedOut(false)
    corpus.record(reply: [1, 2, 3], targetIdentity: "m")
    #expect(corpus.tokenCount(for: "m") == 3)
    corpus.setOptedOut(true)
    #expect(corpus.replies(for: "m").isEmpty)
  }

  @Test func optOutSuppressesPersistedCorpusAndClearsDiskCorpus() throws {
    let dir = try makeTempDir("optout")
    defer { try? FileManager.default.removeItem(at: dir) }
    let store = NativeDraftHeadStore(stateDirectory: dir)
    let service = NativeDraftHeadSelfTraining(corpus: NativeDraftTrainingCorpus(), optedOut: true, store: store)
    service.capture(prompt: [1, 2], reply: [3, 4, 5], model: "ckpt-1")
    #expect(service.corpus.sampleCount(for: "ckpt-1") == 0)
    #expect(store.loadCorpus(for: "ckpt-1").isEmpty)

    service.setEnabled(true)
    service.capture(prompt: [1, 2], reply: [3, 4, 5], model: "ckpt-1")
    #expect(service.corpus.sampleCount(for: "ckpt-1") == 1)
    #expect(store.loadCorpus(for: "ckpt-1").count == 1)
    #expect(store.corpusDiskBytes(for: "ckpt-1") > 0)

    service.setEnabled(false)
    #expect(service.corpus.sampleCount(for: "ckpt-1") == 0)
    #expect(store.loadCorpus(for: "ckpt-1").isEmpty)
    #expect(store.corpusDiskBytes(for: "ckpt-1") == 0)
  }

  @Test func corpusIsPerIdentityAndBounded() {
    let corpus = NativeDraftTrainingCorpus(tokenBudget: 10)
    for _ in 0..<5 { corpus.record(reply: [1, 2, 3, 4], targetIdentity: "a") }
    corpus.record(reply: [9, 9], targetIdentity: "b")
    #expect(corpus.tokenCount(for: "a") <= 10)
    #expect(corpus.replies(for: "b") == [[9, 9]])
  }

  @Test func idleGateNeedsNoActiveRequestEnoughQuietAndHealthyConditions() {
    let gate = NativeIdleTrainingGate(idleSeconds: 60)
    let now = Date()
    let quiet = now.addingTimeInterval(-61)
    #expect(gate.mayTrain(lastActivity: quiet, now: now, activeRequests: 0))
    #expect(!gate.mayTrain(lastActivity: quiet, now: now, activeRequests: 1))
    #expect(!gate.mayTrain(lastActivity: now.addingTimeInterval(-10), now: now, activeRequests: 0))

    // Full thermal, memory-pressure, and power-policy gates.
    #expect(gate.mayTrain(lastActivity: quiet, now: now, activeRequests: 0, thermalState: 0, memoryPressure: 0, backgroundPaused: false))
    #expect(gate.mayTrain(lastActivity: quiet, now: now, activeRequests: 0, thermalState: 1, memoryPressure: 0, backgroundPaused: false))
    #expect(!gate.mayTrain(lastActivity: quiet, now: now, activeRequests: 0, thermalState: 2, memoryPressure: 0, backgroundPaused: false))
    #expect(!gate.mayTrain(lastActivity: quiet, now: now, activeRequests: 0, thermalState: 0, memoryPressure: 1, backgroundPaused: false))
    #expect(!gate.mayTrain(lastActivity: quiet, now: now, activeRequests: 0, thermalState: 0, memoryPressure: 0, backgroundPaused: true))
  }

  @Test func headShipsOnlyOnARisingAcceptanceTrend() {
    var ledger = NativeDraftHeadRoundLedger()
    #expect(!ledger.shouldShip(incumbentRate: 0.5))
    ledger.record(proposed: 100, accepted: 55)
    ledger.record(proposed: 100, accepted: 62)
    #expect(ledger.shouldShip(incumbentRate: 0.5))
    ledger.record(proposed: 100, accepted: 58)
    #expect(!ledger.shouldShip(incumbentRate: 0.5))
  }

  @Test func corpusKeepsPromptContextAndSplitsReplies() {
    let corpus = NativeDraftTrainingCorpus()
    corpus.record(prompt: [5, 6, 7], reply: [8, 9, 10], targetIdentity: "m")
    let sample = corpus.samples(for: "m")[0]
    #expect(sample.tokens == [5, 6, 7, 8, 9, 10] && sample.replyStart == 3 && sample.reply == [8, 9, 10])
    #expect(corpus.replies(for: "m") == [[8, 9, 10]])
    #expect(corpus.tokenCount(for: "m") == 6)
  }

  @Test func captureIsANoOpWhenDisabledAndInterruptsOnNewRequestsOrPressure() {
    let service = NativeDraftHeadSelfTraining(corpus: NativeDraftTrainingCorpus(), optedOut: true)
    service.capture(prompt: [1], reply: [2, 3], model: "m")
    #expect(service.corpus.tokenCount(for: "m") == 0)
    service.setEnabled(true)
    let t0 = Date()
    service.capture(prompt: [1], reply: [2, 3], model: "m", now: t0)
    #expect(service.corpus.tokenCount(for: "m") == 3)
    #expect(!service.mayTrain(gate: NativeIdleTrainingGate(idleSeconds: 60), now: t0.addingTimeInterval(10)))
    #expect(service.mayTrain(gate: NativeIdleTrainingGate(idleSeconds: 60), now: t0.addingTimeInterval(61)))

    // Preempted by a live user request.
    let stillIdle = service.uninterrupted()
    #expect(stillIdle())
    service.noteRequestStarted()
    #expect(!stillIdle())

    // Preempted by a thermal/memory condition callback flipping mid-round.
    let healthy = DraftHeadTestBox(true)
    let withConditions = service.uninterrupted { healthy.value }
    #expect(withConditions())
    healthy.value = false
    #expect(!withConditions())

    // Preempted by explicit notePreemption().
    let pre = service.uninterrupted()
    #expect(pre())
    service.notePreemption()
    #expect(!pre())

    service.setEnabled(false)
    #expect(service.corpus.replies(for: "m").isEmpty)
    #expect(!service.mayTrain(gate: NativeIdleTrainingGate(idleSeconds: 0), now: Date().addingTimeInterval(5)))
  }

  @Test func requestParserHandlesDraftTrainingExcludedFlag() throws {
    #expect(LocalModelServer.knownChatFields.contains("orvlet_draft_training_excluded"))
    let parse: ([String: Any]) throws -> LocalAPIRequest = { object in
      let data = try JSONSerialization.data(withJSONObject: object)
      return try LocalAPIRequest(body: data, anthropic: false)
    }
    let excluded = try parse([
      "model": "qwen3-4b",
      "messages": [["role": "user", "content": "hi"]],
      "orvlet_draft_training_excluded": true,
    ])
    #expect(excluded.inference.draftTrainingExcluded == true)

    let normal = try parse([
      "model": "qwen3-4b",
      "messages": [["role": "user", "content": "hi"]],
    ])
    #expect(normal.inference.draftTrainingExcluded == false)

    #expect(throws: LocalAPIInputError.self) {
      _ = try parse([
        "model": "qwen3-4b",
        "messages": [["role": "user", "content": "hi"]],
        "orvlet_draft_training_excluded": "yes",
      ])
    }
    #expect(throws: LocalAPIInputError.self) {
      _ = try parse([
        "model": "qwen3-4b",
        "messages": [["role": "user", "content": "hi"]],
        "orvlet_draft_training_excluded": NSNull(),
      ])
    }
  }

  @Test func storeIsolatesCheckpointsEnforcesBudgetVerifiesIntegrityAndLeavesBaseWeightsUntouched() throws {
    try Device.withDefaultDevice(.cpu) {
      let root = try makeTempDir("store")
      defer { try? FileManager.default.removeItem(at: root) }
      let stateDir = root.appendingPathComponent("engine-state", isDirectory: true)
      let modelsDir = root.appendingPathComponent("models/qwen3-tiny", isDirectory: true)
      try FileManager.default.createDirectory(at: modelsDir, withIntermediateDirectories: true)
      let baseWeightFile = modelsDir.appendingPathComponent("model.safetensors")
      let baseWeightSentinel = Data("FROZEN-BASE-MODEL-WEIGHTS".utf8)
      try baseWeightSentinel.write(to: baseWeightFile)

      let store = NativeDraftHeadStore(
        stateDirectory: stateDir,
        maxDiskBytesPerCheckpoint: 4096,
        maxTotalDiskBytes: 8192
      )
      // Two distinct checkpoints never collide even if their model display names were identical.
      #expect(NativeDraftHeadStore.checkpointHash(for: "mlx:/models/qwen3@revA")
        != NativeDraftHeadStore.checkpointHash(for: "mlx:/models/qwen3@revB"))

      let manySamples = (0..<80).map { i in
        NativeDraftTrainingCorpus.Sample(tokens: Array(repeating: i % 50, count: 40), replyStart: 5)
      }
      let written = try store.saveCorpus(manySamples, for: "mlx:/models/qwen3@revA")
      #expect(written > 0 && written <= 4096)
      let reloaded = store.loadCorpus(for: "mlx:/models/qwen3@revA")
      #expect(!reloaded.isEmpty && reloaded.count < manySamples.count, "oldest samples trimmed to disk budget")
      #expect(store.loadCorpus(for: "mlx:/models/qwen3@revB").isEmpty)

      // Save promoted head + manifest, then verify strict identity/shape/hash checks.
      let head = NativeDraftHead(hiddenSize: 16, seed: 42)
      let manifest = NativeDraftHeadStore.Manifest(
        checkpointIdentity: "mlx:/models/qwen3@revA",
        modelId: "qwen3-tiny",
        hiddenSize: 16,
        vocabularySize: 64,
        roundsCompleted: 2,
        baselineRate: 0.10,
        shippedRate: 0.45,
        lastRoundRate: 0.45,
        acceptanceDelta: 0.35,
        corpusSamples: 10,
        corpusTokens: 400,
        verificationMode: "batched",
        headFile: nil,
        headSha256: nil,
        updatedAt: Date().timeIntervalSince1970
      )
      let savedManifest = try store.savePromotedHead(head, manifest: manifest)
      #expect(savedManifest.headFile == NativeDraftHeadStore.headFilename)
      #expect((savedManifest.headSha256?.count ?? 0) == 64)

      let verified = store.loadVerifiedHead(
        for: "mlx:/models/qwen3@revA", expectedHiddenSize: 16, expectedVocabularySize: 64)
      #expect(verified != nil)
      #expect(store.loadVerifiedHead(for: "mlx:/models/qwen3@revB", expectedHiddenSize: 16, expectedVocabularySize: 64) == nil)
      #expect(store.loadVerifiedHead(for: "mlx:/models/qwen3@revA", expectedHiddenSize: 32, expectedVocabularySize: 64) == nil)
      #expect(store.loadVerifiedHead(for: "mlx:/models/qwen3@revA", expectedHiddenSize: 16, expectedVocabularySize: 128) == nil)
      #expect(store.checkpointIdentities(matchingModel: "qwen3-tiny") == ["mlx:/models/qwen3@revA"])

      // Tampering with head.safetensors triggers SHA-256 mismatch -> nil (safe fallback).
      let headURL = store.checkpointDirectory(for: "mlx:/models/qwen3@revA")
        .appendingPathComponent(NativeDraftHeadStore.headFilename)
      try Data("corrupted-bytes".utf8).write(to: headURL)
      #expect(store.loadVerifiedHead(for: "mlx:/models/qwen3@revA", expectedHiddenSize: 16, expectedVocabularySize: 64) == nil)

      // Save another checkpoint and verify targeted removal leaves the other intact, then full reset clears all.
      _ = try store.saveCorpus([NativeDraftTrainingCorpus.Sample(tokens: [1, 2, 3, 4], replyStart: 1)], for: "mlx:/models/qwen3@revB")
      let singleRemoved = store.removeArtifacts(for: "mlx:/models/qwen3@revA")
      #expect(singleRemoved.removedCheckpoints == 1)
      #expect(store.loadManifest(for: "mlx:/models/qwen3@revA") == nil)
      #expect(store.loadCorpus(for: "mlx:/models/qwen3@revB").count == 1)

      let restRemoved = store.removeArtifacts(for: nil)
      #expect(restRemoved.removedCheckpoints == 1)
      #expect(store.diskSummary().checkpoints == 0)

      // Base model weights must remain untouched byte-for-byte.
      #expect(try Data(contentsOf: baseWeightFile) == baseWeightSentinel)
    }
  }
}

/// A tiny random Qwen3 trains a head on a deterministic synthetic workload on CPU: held-out acceptance
/// rises across rounds, real `head.safetensors` persists & reloads cleanly, ship gate rejects non-improving
/// rounds without clobbering the incumbent, and production `NativeDraftHeadIterator` preserves 100%
/// identical target tokens (including automatic fallback on corrupted head weights).
@Suite(.serialized) struct NativeDraftHeadTrainerRow2765Tests {
  init() { MetalLibraryAnchor.register }

  private func tinyTarget() throws -> (model: Qwen3Model, target: NativeDraftHeadTarget) {
    let json = #"{"hidden_size":48,"num_hidden_layers":2,"intermediate_size":96,"num_attention_heads":4,"rms_norm_eps":1e-6,"vocab_size":96,"num_key_value_heads":2,"head_dim":12,"tie_word_embeddings":true}"#
    let config = try JSONDecoder().decode(Qwen3Configuration.self, from: Data(json.utf8))
    MLXRandom.seed(7)
    let model = Qwen3Model(config)
    eval(model)
    return (model, try NativeDraftHeadTarget(model: model))
  }

  private func buildSyntheticCorpus(targetIdentity: String) -> (corpus: NativeDraftTrainingCorpus, prompts: [[Int]]) {
    let corpus = NativeDraftTrainingCorpus()
    var generator = NativeDraftHeadSplitMix(state: 11)
    let successor = (0..<96).shuffled(using: &generator)
    var prompts: [[Int]] = []
    for _ in 0..<60 {
      let prompt = (0..<6).map { _ in Int.random(in: 0..<96, using: &generator) }
      prompts.append(prompt)
      var reply = [successor[prompt.last!]]
      while reply.count < 64 { reply.append(successor[reply.last!]) }
      corpus.record(prompt: prompt, reply: reply, targetIdentity: targetIdentity)
    }
    return (corpus, prompts)
  }

  // The tiny-model mechanics run on the CPU stream so they do not depend on GPU scheduling under a busy machine.
  @Test func trainingRaisesHeldOutAcceptanceAndKeepsOutputIdentical() throws {
    try Device.withDefaultDevice(.cpu) { try trainingRaisesHeldOutAcceptance() }
  }

  private func trainingRaisesHeldOutAcceptance() throws {
    let (_, target) = try tinyTarget()
    let (corpus, prompts) = buildSyntheticCorpus(targetIdentity: "tiny")
    var settings = NativeDraftHeadTrainer.Settings()
    settings.stepsPerRound = 25; settings.batchSize = 128; settings.learningRate = 3e-3
    let trainer = NativeDraftHeadTrainer(target: target, settings: settings)
    #expect(trainer.prepare(samples: corpus.samples(for: "tiny")))
    #expect(trainer.heldOutExampleCount > 0 && trainer.trainExampleCount > trainer.heldOutExampleCount)
    var reports: [NativeDraftHeadTrainer.RoundReport] = []
    for _ in 0..<4 { reports.append(try #require(trainer.runRound())) }
    print("[row2765-tiny] baseline=\(trainer.baselineRate) rounds=\(reports.map { String(format: "%.3f", $0.rate) }) loss=\(reports.map { String(format: "%.3f", $0.trainLoss) })")
    #expect(reports.last!.rate > trainer.baselineRate + 0.15, "held-out acceptance must rise above the untrained head")
    #expect(reports.last!.rate >= reports.first!.rate)
    #expect(reports.map(\.rate) == reports.map(\.rate).sorted(), "acceptance must not regress between rounds")
    #expect(trainer.shipped != nil)

    // Every emitted token is the target's own argmax: speculative text equals plain greedy text.
    var drafted = 0
    for prompt in prompts.suffix(8) {
      let plain = NativeDraftHeadSpeculator.plain(target: target, prompt: prompt, maxTokens: 48)
      let spec = NativeDraftHeadSpeculator.speculative(target: target, head: trainer.head, prompt: prompt, maxTokens: 48)
      let exact = NativeDraftHeadSpeculator.speculative(target: target, head: trainer.head, prompt: prompt, maxTokens: 48,
        verification: .exact)
      #expect(spec.tokens == plain)
      #expect(exact.tokens == plain)
      #expect(exact.accepted == spec.accepted, "both verification modes accept the same drafts")
      drafted += spec.proposed
    }
    #expect(drafted > 0)
  }

  @Test func persistedArtifactShipGateRejectionAndProductionIteratorVerification() throws {
    try Device.withDefaultDevice(.cpu) {
      let dir = FileManager.default.temporaryDirectory
        .appendingPathComponent("orvlet-row2765-e2e-\(UUID().uuidString)", isDirectory: true)
      defer { try? FileManager.default.removeItem(at: dir) }
      try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)

      let (model, target) = try tinyTarget()
      let identity = "mlx:/synthetic/qwen3-tiny@cpu"
      let store = NativeDraftHeadStore(stateDirectory: dir)
      let (corpus, prompts) = buildSyntheticCorpus(targetIdentity: identity)
      corpus.attachStore(store)
      let samples = corpus.samples(for: identity)
      _ = try store.saveCorpus(samples, for: identity)

      var settings = NativeDraftHeadTrainer.Settings()
      settings.stepsPerRound = 20; settings.batchSize = 128; settings.learningRate = 3e-3
      let trainer1 = NativeDraftHeadTrainer(target: target, settings: settings)
      #expect(trainer1.prepare(samples: samples))
      let r1 = try #require(trainer1.runRound())
      #expect(r1.shipped && r1.rate > trainer1.baselineRate)
      let promoted1 = try #require(trainer1.shipped)

      // Persist round 1 head atomically.
      let qualifiedMode = NativeDraftHeadSpeculator.qualifyVerificationMode(
        target: target, head: promoted1, prompts: Array(prompts.suffix(4)), maxTokens: 24)
      #expect(qualifiedMode == .batched, "float32 CPU tiny target qualifies for batched verification")
      let m1 = try store.savePromotedHead(promoted1, manifest: NativeDraftHeadStore.Manifest(
        checkpointIdentity: identity,
        modelId: "qwen3-tiny",
        hiddenSize: target.hiddenSize,
        vocabularySize: target.vocabularySize,
        roundsCompleted: 1,
        baselineRate: trainer1.baselineRate,
        shippedRate: r1.rate,
        lastRoundRate: r1.rate,
        acceptanceDelta: r1.rate - trainer1.baselineRate,
        corpusSamples: samples.count,
        corpusTokens: corpus.tokenCount(for: identity),
        verificationMode: qualifiedMode.rawValue,
        headFile: nil,
        headSha256: nil,
        updatedAt: Date().timeIntervalSince1970
      ))

      // Round 2 resumes from the reloaded persisted safetensors head and raises acceptance further.
      let loaded1 = try #require(store.loadVerifiedHead(
        for: identity, expectedHiddenSize: target.hiddenSize, expectedVocabularySize: target.vocabularySize))
      let trainer2 = NativeDraftHeadTrainer(
        target: target,
        settings: settings,
        initialHead: loaded1.head,
        initialShippedRate: loaded1.manifest.shippedRate,
        initialBaselineRate: loaded1.manifest.baselineRate
      )
      #expect(trainer2.prepare(samples: samples))
      let r2 = try #require(trainer2.runRound())
      #expect(r2.rate >= r1.rate)
      let activeManifest: NativeDraftHeadStore.Manifest
      if r2.shipped, let promoted2 = trainer2.shipped {
        activeManifest = try store.savePromotedHead(promoted2, manifest: NativeDraftHeadStore.Manifest(
          checkpointIdentity: identity,
          modelId: "qwen3-tiny",
          hiddenSize: target.hiddenSize,
          vocabularySize: target.vocabularySize,
          roundsCompleted: 2,
          baselineRate: loaded1.manifest.baselineRate,
          shippedRate: r2.rate,
          lastRoundRate: r2.rate,
          acceptanceDelta: r2.rate - loaded1.manifest.baselineRate,
          corpusSamples: samples.count,
          corpusTokens: corpus.tokenCount(for: identity),
          verificationMode: qualifiedMode.rawValue,
          headFile: nil,
          headSha256: nil,
          updatedAt: Date().timeIntervalSince1970
        ))
      } else {
        activeManifest = m1
      }
      let incumbentSha = try #require(activeManifest.headSha256)

      // Ship gate rejects a non-improving round (incumbentRate = 0.999) and preserves the exact previous head.
      let loadedIncumbent = try #require(store.loadVerifiedHead(
        for: identity, expectedHiddenSize: target.hiddenSize, expectedVocabularySize: target.vocabularySize))
      var tinyStepSettings = settings
      tinyStepSettings.stepsPerRound = 2
      let nonImprovingTrainer = NativeDraftHeadTrainer(
        target: target,
        settings: tinyStepSettings,
        initialHead: loadedIncumbent.head,
        initialShippedRate: 0.999,
        initialBaselineRate: loadedIncumbent.manifest.baselineRate
      )
      #expect(nonImprovingTrainer.prepare(samples: samples))
      let r3 = try #require(nonImprovingTrainer.runRound())
      #expect(!r3.shipped, "non-improving round must not pass ship gate")
      #expect(nonImprovingTrainer.shippedRate == 0.999, "shippedRate stays at incumbent floor after rejected round")
      var rejectedManifest = activeManifest
      rejectedManifest.roundsCompleted += 1
      rejectedManifest.lastRoundRate = r3.rate
      rejectedManifest.headFile = nil
      rejectedManifest.headSha256 = nil
      try store.saveManifest(rejectedManifest)
      let afterRejection = try #require(store.loadVerifiedHead(
        for: identity, expectedHiddenSize: target.hiddenSize, expectedVocabularySize: target.vocabularySize))
      #expect(afterRejection.manifest.headSha256 == incumbentSha, "rejected round keeps previous verified head intact")

      // Production NativeDraftHeadIterator produces 100% token-for-token identical tokens in both .batched and .exact modes.
      let params = GenerateParameters(maxTokens: 32, temperature: 0)
      let components = GenerationComponents()
      for prompt in prompts.suffix(4) {
        let plain = NativeDraftHeadSpeculator.plain(target: target, prompt: prompt, maxTokens: 32)
        let lmInput = LMInput(tokens: MLXArray(prompt.map(Int32.init)))

        var batchedIter = try NativeDraftHeadIterator.prepare(
          target: target,
          head: afterRejection.head,
          verification: .batched,
          input: lmInput,
          cache: model.newCache(parameters: params),
          parameters: params,
          components: components
        )
        var batchedTokens: [Int] = []
        while let tok = batchedIter.next() { batchedTokens.append(tok) }
        #expect(batchedTokens == plain, "batched iterator output must be token-for-token identical to plain target")
        let batchedTelemetry = try #require(batchedIter.speculativeDecodingTelemetry)
        #expect(batchedTelemetry.draftTokenCount > 0)
        #expect(batchedTelemetry.emittedTokenCount == plain.count)
        if batchedTelemetry.acceptedDraftTokenCount > 0 {
          #expect(batchedTelemetry.targetModelCallCount < plain.count)
        }

        var exactIter = try NativeDraftHeadIterator.prepare(
          target: target,
          head: afterRejection.head,
          verification: .exact,
          input: lmInput,
          cache: model.newCache(parameters: params),
          parameters: params,
          components: components
        )
        var exactTokens: [Int] = []
        while let tok = exactIter.next() { exactTokens.append(tok) }
        #expect(exactTokens == plain, "exact iterator output must be token-for-token identical to plain target")
      }

      // Automatic fallback on non-finite / corrupted draft head still emits 100% identical target tokens.
      let fallbackCalls = DraftHeadTestBox(0)
      let nanWi = MLXArray.full([2 * target.hiddenSize, target.hiddenSize], values: MLXArray(Float.nan))
      let nanWo = MLXArray.full([target.hiddenSize, target.hiddenSize], values: MLXArray(Float.nan))
      let brokenHead = NativeDraftHead(wi: nanWi, wo: nanWo)
      #expect(!brokenHead.isFinite())
      let prompt = prompts.last!
      let plain = NativeDraftHeadSpeculator.plain(target: target, prompt: prompt, maxTokens: 20)
      let fallbackParams = GenerateParameters(maxTokens: 20, temperature: 0)
      var fallbackIter = try NativeDraftHeadIterator.prepare(
        target: target,
        head: brokenHead,
        verification: .batched,
        input: LMInput(tokens: MLXArray(prompt.map(Int32.init))),
        cache: model.newCache(parameters: fallbackParams),
        parameters: fallbackParams,
        components: components,
        onFallback: { fallbackCalls.value += 1 }
      )
      var fallbackTokens: [Int] = []
      while let tok = fallbackIter.next() { fallbackTokens.append(tok) }
      #expect(fallbackTokens == plain, "corrupted head fallback must keep target output 100% identical")
      #expect(fallbackCalls.value == 1, "onFallback fires once to detach broken head")
    }
  }

  @Test func interruptedRoundShipsNothing() throws {
    try Device.withDefaultDevice(.cpu) { try interruptedRound() }
  }

  private func interruptedRound() throws {
    let (_, target) = try tinyTarget()
    let corpus = NativeDraftTrainingCorpus()
    for seed in 0..<20 {
      corpus.record(prompt: [seed % 90 + 1, 3, 5], reply: (0..<32).map { ($0 * 7 + seed) % 90 }, targetIdentity: "tiny")
    }
    let trainer = NativeDraftHeadTrainer(target: target)
    #expect(trainer.prepare(samples: corpus.samples(for: "tiny")))
    let report = try #require(trainer.runRound(shouldContinue: { false }))
    #expect(report.interrupted && report.steps == 0 && !report.shipped)
    #expect(trainer.shipped == nil && trainer.ledger.rounds.isEmpty)
  }
}
