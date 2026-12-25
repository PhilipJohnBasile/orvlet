// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation

/// Row 2765 (specs/orvlet-engine-self-trained-draft-head.md): the local, opt-out decision layer around
/// idle draft-head training. It owns the corpus, the idle gate, the ship gate, per-checkpoint disk
/// persistence (when configured), and live serving metrics; `NativeDraftHeadTrainer` trains on the corpus.
final class NativeDraftTrainingCorpus: @unchecked Sendable {
  /// One finished turn: the prompt tokens the reply conditioned on, then the reply tokens.
  struct Sample: Codable, Equatable, Sendable {
    var tokens: [Int]
    var replyStart: Int
    var reply: [Int] { Array(tokens[replyStart...]) }
  }

  private let lock = NSLock()
  private let tokenBudget: Int
  private var optedOut: Bool
  private var samples: [String: [Sample]] = [:]
  private var counts: [String: Int] = [:]
  private var hydrated: Set<String> = []
  private var store: NativeDraftHeadStore?

  init(tokenBudget: Int = 200_000, optedOut: Bool = false, store: NativeDraftHeadStore? = nil) {
    self.tokenBudget = max(1, tokenBudget)
    self.optedOut = optedOut
    self.store = store
  }

  func attachStore(_ next: NativeDraftHeadStore?) {
    lock.withLock {
      store = next
      hydrated.removeAll()
      if optedOut { next?.removeCorpus(for: nil) }
    }
  }

  func setOptedOut(_ value: Bool) {
    let activeStore: NativeDraftHeadStore? = lock.withLock {
      optedOut = value
      if value {
        samples = [:]
        counts = [:]
        hydrated.removeAll()
      }
      return store
    }
    if value { activeStore?.removeCorpus(for: nil) }
  }

  var isOptedOut: Bool { lock.withLock { optedOut } }

  private func hydrateLocked(for identity: String) {
    guard !optedOut, !hydrated.contains(identity), let store else { return }
    hydrated.insert(identity)
    let loaded = store.loadCorpus(for: identity)
    guard !loaded.isEmpty else { return }
    var merged = loaded + (samples[identity] ?? [])
    var total = merged.reduce(0) { $0 + $1.tokens.count }
    while total > tokenBudget, merged.count > 1 {
      let dropped = merged.removeFirst()
      total -= dropped.tokens.count
    }
    samples[identity] = merged
    counts[identity] = total
  }

  /// Records one finished reply for `targetIdentity`; a no-op when opted out. `prompt` is the context the reply
  /// conditioned on (so a head sees the same hidden states it will see when drafting).
  func record(prompt: [Int] = [], reply: [Int], targetIdentity: String) {
    let toPersist: (store: NativeDraftHeadStore, samples: [Sample])? = lock.withLock {
      guard !optedOut, reply.count >= 2 else { return nil }
      hydrateLocked(for: targetIdentity)
      samples[targetIdentity, default: []].append(Sample(tokens: prompt + reply, replyStart: prompt.count))
      counts[targetIdentity, default: 0] += prompt.count + reply.count
      while counts[targetIdentity, default: 0] > tokenBudget, samples[targetIdentity]?.count ?? 0 > 1 {
        let dropped = samples[targetIdentity]!.removeFirst()
        counts[targetIdentity]! -= dropped.tokens.count
      }
      guard let store else { return nil }
      return (store, samples[targetIdentity] ?? [])
    }
    if let toPersist {
      _ = try? toPersist.store.saveCorpus(toPersist.samples, for: targetIdentity)
    }
  }

  /// Records one finished reply for `targetIdentity`; a no-op when opted out.
  func record(reply: [Int], targetIdentity: String) { record(prompt: [], reply: reply, targetIdentity: targetIdentity) }

  /// Clears in-memory and persisted corpus for one checkpoint identity (or all when `identity == nil`).
  /// Returns the number of samples cleared.
  @discardableResult
  func clear(identity: String? = nil) -> Int {
    let (cleared, activeStore): (Int, NativeDraftHeadStore?) = lock.withLock {
      if let identity {
        hydrateLocked(for: identity)
        let n = samples[identity]?.count ?? 0
        samples.removeValue(forKey: identity)
        counts.removeValue(forKey: identity)
        hydrated.insert(identity)
        return (n, store)
      }
      let n = samples.values.reduce(0) { $0 + $1.count }
      samples = [:]
      counts = [:]
      hydrated.removeAll()
      return (n, store)
    }
    activeStore?.removeCorpus(for: identity)
    return cleared
  }

  func tokenCount(for identity: String) -> Int {
    lock.withLock {
      hydrateLocked(for: identity)
      return counts[identity] ?? 0
    }
  }

  func sampleCount(for identity: String) -> Int {
    lock.withLock {
      hydrateLocked(for: identity)
      return samples[identity]?.count ?? 0
    }
  }

  func replies(for identity: String) -> [[Int]] {
    lock.withLock {
      hydrateLocked(for: identity)
      return (samples[identity] ?? []).map(\.reply)
    }
  }

  func samples(for identity: String) -> [Sample] {
    lock.withLock {
      hydrateLocked(for: identity)
      return samples[identity] ?? []
    }
  }

  func diskBytes(for identity: String) -> UInt64 {
    let activeStore = lock.withLock { store }
    return activeStore?.corpusDiskBytes(for: identity) ?? 0
  }
}

/// The process-wide, opt-out capture point the MLX text path feeds at request completion, the activity clock
/// the idle gate reads, the per-checkpoint disk store, and live serving statistics.
final class NativeDraftHeadSelfTraining: @unchecked Sendable {
  static let shared = NativeDraftHeadSelfTraining(
    optedOut: ProcessInfo.processInfo.environment["ORVLET_ENGINE_DRAFT_HEAD_TRAINING"] == "0")

  /// Configured idle wait before an automatic training round starts (`ORVLET_ENGINE_DRAFT_HEAD_IDLE_SECONDS`,
  /// default 120 seconds).
  static func configuredIdleSeconds() -> TimeInterval {
    if let raw = ProcessInfo.processInfo.environment["ORVLET_ENGINE_DRAFT_HEAD_IDLE_SECONDS"],
      let value = Double(raw), value.isFinite, value >= 0 {
      return value
    }
    return NativeIdleTrainingGate.defaultIdleSeconds
  }

  struct LiveStats: Equatable, Sendable {
    var proposed: Int = 0
    var accepted: Int = 0
  }

  let corpus: NativeDraftTrainingCorpus
  private let lock = NSLock()
  private var epoch = 0
  private var lastActivity = Date()
  private var trainingActive = false
  private var storeStorage: NativeDraftHeadStore?
  private var liveStats: [String: LiveStats] = [:]
  private var inMemoryManifests: [String: NativeDraftHeadStore.Manifest] = [:]

  init(corpus: NativeDraftTrainingCorpus = NativeDraftTrainingCorpus(), optedOut: Bool = false,
    store: NativeDraftHeadStore? = nil) {
    self.corpus = corpus
    self.storeStorage = store
    if let store { corpus.attachStore(store) }
    corpus.setOptedOut(optedOut)
  }

  var store: NativeDraftHeadStore? { lock.withLock { storeStorage } }

  func configure(stateDirectory: String?) {
    let next = stateDirectory.flatMap { trimmed -> NativeDraftHeadStore? in
      let clean = trimmed.trimmingCharacters(in: .whitespacesAndNewlines)
      return clean.isEmpty ? nil : NativeDraftHeadStore(stateDirectory: clean)
    }
    lock.withLock { storeStorage = next }
    corpus.attachStore(next)
  }

  var enabled: Bool { !corpus.isOptedOut }

  func setEnabled(_ value: Bool) {
    if !value { lock.withLock { epoch += 1; trainingActive = false } }
    corpus.setOptedOut(!value)
  }

  var isTraining: Bool { lock.withLock { trainingActive } }

  func setTraining(_ value: Bool) { lock.withLock { trainingActive = value } }

  /// Called when a request takes the model: it resets the idle clock and interrupts a running training round.
  func noteRequestStarted(now: Date = Date()) { lock.withLock { epoch += 1; lastActivity = now } }

  /// Called on thermal escalation, memory pressure warning/critical, or unload: interrupts a running round.
  func notePreemption() { lock.withLock { epoch += 1 } }

  /// Records a finished ordinary chat turn. A no-op when the user opted out.
  func capture(prompt: [Int], reply: [Int], model: String, now: Date = Date()) {
    guard enabled else { return }
    corpus.record(prompt: prompt, reply: reply, targetIdentity: model)
    lock.withLock { lastActivity = now }
  }

  func mayTrain(gate: NativeIdleTrainingGate = NativeIdleTrainingGate(), now: Date = Date()) -> Bool {
    enabled && lock.withLock { gate.mayTrain(lastActivity: lastActivity, now: now, activeRequests: 0) }
  }

  func mayTrain(
    gate: NativeIdleTrainingGate,
    now: Date = Date(),
    activeRequests: Int,
    thermalState: UInt32,
    memoryPressure: UInt32,
    backgroundPaused: Bool
  ) -> Bool {
    enabled && lock.withLock {
      gate.mayTrain(
        lastActivity: lastActivity,
        now: now,
        activeRequests: activeRequests,
        thermalState: thermalState,
        memoryPressure: memoryPressure,
        backgroundPaused: backgroundPaused
      )
    }
  }

  /// True while enabled and no request/preemption has occurred since this call; a training round polls it between steps.
  func uninterrupted(conditions: (@Sendable () -> Bool)? = nil) -> @Sendable () -> Bool {
    let start = lock.withLock { epoch }
    return { [self] in
      guard enabled, lock.withLock({ epoch }) == start else { return false }
      return conditions?() ?? true
    }
  }

  func recordManifest(_ manifest: NativeDraftHeadStore.Manifest) {
    lock.withLock { inMemoryManifests[manifest.checkpointIdentity] = manifest }
  }

  func manifest(for checkpointIdentity: String) -> NativeDraftHeadStore.Manifest? {
    if let loaded = store?.loadManifest(for: checkpointIdentity) { return loaded }
    return lock.withLock { inMemoryManifests[checkpointIdentity] }
  }

  func recordLiveVerification(checkpointIdentity: String, proposed: Int, accepted: Int) {
    guard proposed > 0 else { return }
    lock.withLock {
      var stats = liveStats[checkpointIdentity] ?? LiveStats()
      stats.proposed += proposed
      stats.accepted += accepted
      liveStats[checkpointIdentity] = stats
    }
  }

  func liveVerification(for checkpointIdentity: String) -> LiveStats {
    lock.withLock { liveStats[checkpointIdentity] ?? LiveStats() }
  }

  /// Clears in-memory and persisted corpus, ledgers, and promoted draft heads for one checkpoint (or all).
  /// Never touches base model weights.
  @discardableResult
  func reset(checkpointIdentity: String? = nil) -> (removedArtifacts: Int, clearedSamples: Int) {
    lock.withLock {
      epoch += 1
      trainingActive = false
      if let checkpointIdentity {
        liveStats.removeValue(forKey: checkpointIdentity)
        inMemoryManifests.removeValue(forKey: checkpointIdentity)
      } else {
        liveStats.removeAll()
        inMemoryManifests.removeAll()
      }
    }
    let clearedSamples = corpus.clear(identity: checkpointIdentity)
    let removed = store?.removeArtifacts(for: checkpointIdentity).removedCheckpoints ?? 0
    return (removed, clearedSamples)
  }

  func statusSnapshot(
    modelId: String?,
    checkpointIdentity: String?,
    supported: Bool,
    unsupportedReason: String?,
    activeDraftHead: Bool,
    verificationMode: String?,
    powerPaused: Bool,
    memoryPressure: UInt32
  ) -> EngineStatus.DraftHeadSelfTrainingStatus {
    let isOn = enabled
    let running = isTraining
    let state: String = !isOn ? "disabled" : running ? "training" : (powerPaused || memoryPressure > 0) ? "paused" : "idle"
    let samples = checkpointIdentity.map { corpus.sampleCount(for: $0) } ?? 0
    let tokens = checkpointIdentity.map { corpus.tokenCount(for: $0) } ?? 0
    let corpusBytes = checkpointIdentity.map { corpus.diskBytes(for: $0) } ?? 0
    let manifest = checkpointIdentity.flatMap { self.manifest(for: $0) }
    let live = checkpointIdentity.map { liveVerification(for: $0) } ?? LiveStats()
    let disk = store?.diskSummary() ?? NativeDraftHeadStore.DiskSummary(checkpoints: 0, totalBytes: 0)
    return EngineStatus.DraftHeadSelfTrainingStatus(
      enabled: isOn,
      state: state,
      modelId: modelId,
      checkpointIdentity: checkpointIdentity,
      supported: supported,
      unsupportedReason: unsupportedReason,
      corpusSamples: samples,
      corpusTokens: tokens,
      corpusDiskBytes: corpusBytes,
      roundsCompleted: manifest?.roundsCompleted ?? 0,
      baselineAcceptance: manifest?.baselineRate,
      shippedAcceptance: manifest?.headFile != nil ? manifest?.shippedRate : nil,
      acceptanceDelta: manifest?.headFile != nil ? manifest?.acceptanceDelta : nil,
      lastRoundAcceptance: manifest?.lastRoundRate,
      activeDraftHead: activeDraftHead,
      verificationMode: activeDraftHead ? verificationMode : nil,
      liveProposed: live.proposed,
      liveAccepted: live.accepted,
      storedCheckpoints: disk.checkpoints,
      storedDiskBytes: disk.totalBytes
    )
  }
}

struct NativeIdleTrainingGate: Sendable {
  static let defaultIdleSeconds: TimeInterval = 120
  var idleSeconds: TimeInterval = defaultIdleSeconds

  /// True when training may run: no request has been active for `idleSeconds`.
  func mayTrain(lastActivity: Date, now: Date, activeRequests: Int) -> Bool {
    activeRequests == 0 && now.timeIntervalSince(lastActivity) >= idleSeconds
  }

  /// Full system-condition gate: idle for `idleSeconds`, no active requests, thermal nominal/fair,
  /// normal memory pressure, and power policy allows background work.
  func mayTrain(
    lastActivity: Date,
    now: Date,
    activeRequests: Int,
    thermalState: UInt32,
    memoryPressure: UInt32,
    backgroundPaused: Bool
  ) -> Bool {
    mayTrain(lastActivity: lastActivity, now: now, activeRequests: activeRequests)
      && thermalState < 2
      && memoryPressure == 0
      && !backgroundPaused
  }
}

/// Acceptance per training round, measured on a held-out slice; decides whether a candidate head ships.
struct NativeDraftHeadRoundLedger: Sendable {
  struct Round: Equatable, Sendable { var proposed: Int; var accepted: Int
    var rate: Double { proposed > 0 ? Double(accepted) / Double(proposed) : 0 } }
  private(set) var rounds: [Round] = []
  var minimumGain = 0.01

  mutating func record(proposed: Int, accepted: Int) { rounds.append(Round(proposed: proposed, accepted: accepted)) }

  /// The candidate (latest round) replaces the incumbent head only if it beats the incumbent's acceptance
  /// by `minimumGain` and did not regress against the previous round.
  func shouldShip(incumbentRate: Double) -> Bool {
    guard let last = rounds.last else { return false }
    if rounds.count >= 2, last.rate < rounds[rounds.count - 2].rate { return false }
    return last.rate >= incumbentRate + minimumGain
  }
}
