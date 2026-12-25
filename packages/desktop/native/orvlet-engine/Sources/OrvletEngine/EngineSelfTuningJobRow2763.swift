// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Row 2763 (specs/self-tuning-engine-row2763.md): the production host job behind "Tune for this Mac". It reloads
// the model per arm, runs one frozen prompt set with greedy decoding, decides with EngineSelfTuning.decide, writes
// the history entry and leaves the setting in force loaded. The canary re-runs the adopted setting against the arm
// that was measured at adoption time and rolls back a real regression. Nothing leaves the Mac.
import Foundation

extension EngineModelHost {
  static let selfTuningOutputTokens = 96
  static let selfTuningRepeats = 3
  static let selfTuningPromptSetID = "orvlet-selftune-edit-chat-v1"

  /// Fallback frozen workload used only when a manual `tuneAB` runs before any user turn was captured on the model.
  static let selfTuningPrompts = [EngineModelHost.tuningEditPrompt, EngineModelHost.tuningChatPrompt]

  static var fallbackSelfTuningPromptSet: EngineSelfTuning.PromptSet {
    EngineSelfTuning.PromptSet(
      id: selfTuningPromptSetID,
      turns: selfTuningPrompts.map { EngineSelfTuning.CapturedTurn(prompt: $0, maxTokens: selfTuningOutputTokens) }
    )
  }

  /// Single pure path from the caller's load profile, the staged tuner's saved pick, and the self-tuning history
  /// to the realized `NativeLoadProfile` on a live slot. Because this always starts from `callerProfile` rather than
  /// the already-mutated `slot.profile`, rolling back an adopted knob removes it from the live slot cleanly.
  static func effectiveSelfTuningProfile(
    callerProfile: NativeLoadProfile,
    saved: EngineModelTuner.Knobs,
    history: [EngineSelfTuning.Entry]
  ) -> NativeLoadProfile {
    let withSaved = saved.filling(defaultsOf: callerProfile)
    let selfTuned = EngineSelfTuning.inForce(history)
    return selfTuned.isDefault ? withSaved : selfTuned.applied(to: withSaved)
  }

  /// The knobs one candidate names, layered on the settings in force. A candidate that changes nothing is refused
  /// by the caller so an A/B always compares two different settings.
  static func selfTuningCandidate(_ candidate: EngineSelfTuning.Candidate, base: EngineModelTuner.Knobs,
    format: String, flint: Bool) -> EngineModelTuner.Knobs {
    var knobs = base
    switch candidate {
    case .compiledGraphs:
      knobs.compiledGraphs = true
    case .promptLookup:
      knobs.promptLookupTokens = NativePromptLookupIterator.largestProposalTokens
      // A resident Flint kernel takes precedence over prompt lookup, so the copy-heavy path needs the native route.
      if flint { knobs.flintKernel = false }
    case .mtp:
      knobs.mtpDepth = 2
    case .nativePath:
      knobs.flintKernel = false
    case .mlock:
      knobs.mlock = true
    case .learnedResidency:
      break
    }
    return knobs
  }

  static func selfTuningAcceptsFormat(_ candidate: EngineSelfTuning.Candidate, format: String) -> Bool {
    format != "gguf" || candidate == .mlock
  }

  /// Picks the next compatible candidate whose resulting knobs have not already been judged in `history`.
  static func nextUntriedSelfTuningCandidate(
    format: String,
    supportsMTP: Bool,
    flint: Bool,
    callerProfile: NativeLoadProfile,
    saved: EngineModelTuner.Knobs,
    history: [EngineSelfTuning.Entry]
  ) -> EngineSelfTuning.Candidate? {
    let currentEffective = effectiveSelfTuningProfile(callerProfile: callerProfile, saved: saved, history: history)
    let base = EngineSelfTuning.inForce(history)
    let withSaved = saved.filling(defaultsOf: callerProfile)
    let order: [EngineSelfTuning.Candidate] = [.promptLookup, .compiledGraphs, .mtp, .nativePath, .mlock]
    for candidate in order {
      guard selfTuningAcceptsFormat(candidate, format: format) else { continue }
      if candidate == .mtp, !supportsMTP { continue }
      if candidate == .nativePath, !flint { continue }
      let candidateKnobs = selfTuningCandidate(candidate, base: base, format: format, flint: flint)
      let candidateEffective = candidateKnobs.applied(to: withSaved)
      guard candidateEffective != currentEffective else { continue }
      if history.contains(where: { $0.learnedResidencyPlan == nil && $0.knobs == candidateKnobs }) { continue }
      return candidate
    }
    return nil
  }

  /// True when the checkpoint names the Flint architecture (one small synchronous read, the same pattern as
  /// `mentionsMTPHead`).
  static func mentionsFlintArchitecture(_ directory: URL) -> Bool {
    guard let data = try? Data(contentsOf: directory.appendingPathComponent("config.json")), data.count < (1 << 20),
      let text = String(data: data, encoding: .utf8)?.lowercased() else { return false }
    return text.contains("flintforcausallm") || text.contains("\"flint")
  }

  static func selfTuningTimestamp(_ date: Date = Date()) -> String {
    let formatter = ISO8601DateFormatter()
    formatter.formatOptions = [.withInternetDateTime]
    return formatter.string(from: date)
  }

  func resolveABPromptSet(directory: String, modelIdentity: String, automatic: Bool) throws -> EngineSelfTuning.PromptSet {
    let workload = EngineSelfTuning.WorkloadStore(stateDirectory: directory)
    if let frozen = try workload.freeze(modelIdentity: modelIdentity) { return frozen }
    if automatic {
      throw CoreFailure(code: "invalid_input", message: "Not enough captured user turns to freeze a self-tuning workload.")
    }
    return Self.fallbackSelfTuningPromptSet
  }

  func resolveCanaryPromptSet(directory: String, promptSetID: String) throws -> EngineSelfTuning.PromptSet {
    let workload = EngineSelfTuning.WorkloadStore(stateDirectory: directory)
    if let loaded = workload.loadPromptSet(id: promptSetID) { return loaded }
    if promptSetID == Self.selfTuningPromptSetID { return Self.fallbackSelfTuningPromptSet }
    throw CoreFailure(code: "invalid_input",
      message: "The frozen prompt set '\(promptSetID)' for this adopted change is missing; run a new A/B.")
  }

  /// Runs one frozen-state A/B and appends its history entry. `candidate` is an `EngineSelfTuning.Candidate` raw
  /// value. Returns while the job runs; status is the shared tuning progress.
  func startSelfTuningAB(model: String?, candidate rawCandidate: String?, automatic: Bool = false) async throws -> EngineModelTuner.Progress {
    guard modelTuning.phase != .running else {
      throw CoreFailure(code: "busy_service", message: "A tuning or self-tuning job is already running.")
    }
    guard let directory = options.stateDirectory else {
      throw CoreFailure(code: "unavailable_capability", message: "Self-tuning needs the engine's state folder.")
    }
    guard let rawCandidate, let candidate = EngineSelfTuning.Candidate(rawValue: rawCandidate) else {
      throw CoreFailure(code: "invalid_input",
        message: "candidate must be one of \(EngineSelfTuning.Candidate.allCases.map(\.rawValue).joined(separator: ", ")).")
    }
    let slot = try tuningSlot(model)
    // Row 2767: the learned residency plan keeps the settings and compares the cache policy.
    if candidate == .learnedResidency { return try await startLearnedResidencyAB(slot: slot, automatic: automatic) }
    guard Self.selfTuningAcceptsFormat(candidate, format: slot.entry.format) else {
      throw CoreFailure(code: "unavailable_capability", message: "\(candidate.rawValue) needs an MLX model.")
    }
    if candidate == .mtp, !(slot.entry.mtp == true || Self.mentionsMTPHead(slot.entry.location)) {
      throw CoreFailure(code: "unavailable_capability", message: "This model has no MTP head.")
    }
    let flint = Self.mentionsFlintArchitecture(slot.entry.location)
    if candidate == .nativePath, !flint {
      throw CoreFailure(code: "unavailable_capability", message: "This model has no Flint kernel; the native path is its only path.")
    }
    let key = await tuningKey(slot.entry)
    let store = EngineSelfTuning.HistoryStore(stateDirectory: directory)
    let history = store.load(modelIdentity: key.modelIdentity)
    let saved = await savedTuning(for: slot.entry)?.chosen ?? EngineModelTuner.Knobs()
    let callerProfile = slot.callerProfile
    let currentEffective = Self.effectiveSelfTuningProfile(callerProfile: callerProfile, saved: saved, history: history)
    let base = EngineSelfTuning.inForce(history)
    let knobs = Self.selfTuningCandidate(candidate, base: base, format: slot.entry.format, flint: flint)
    let candidateEffective = knobs.applied(to: saved.filling(defaultsOf: callerProfile))
    guard candidateEffective != currentEffective else {
      throw CoreFailure(code: "invalid_input", message: "\(candidate.rawValue) is already the setting in force for this model.")
    }
    let promptSet = try resolveABPromptSet(directory: directory, modelIdentity: key.modelIdentity, automatic: automatic)
    let id = slot.entry.id, alias = slot.alias
    let frozen = EngineSelfTuning.Frozen(promptSetID: promptSet.id, seed: 0, repeats: Self.selfTuningRepeats)
    autoSelfTuningRunning = automatic
    modelTuning = EngineModelTuner.Progress(phase: .running, index: 0, total: 3,
      current: "A/B: current settings", stage: "ab")
    modelTuningTask = Task { [self] in
      do {
        try await EngineSelfTuning.$isInternalProbe.withValue(true) {
          try await NativeLearnedResidency.$suppressRecording.withValue(true) {
            let current = try await measureSelfTuningProfile(id: id, alias: alias, callerProfile: callerProfile,
              effectiveProfile: currentEffective, promptSet: promptSet)
            try Task.checkCancellation()
            setSelfTuningProgress(index: 1, total: 3, current: "A/B: \(candidate.rawValue)")
            let measured = try await measureSelfTuningProfile(id: id, alias: alias, callerProfile: callerProfile,
              effectiveProfile: candidateEffective, promptSet: promptSet)
            let decision = EngineSelfTuning.decide(current: current, candidate: measured)
            let entry = EngineSelfTuning.entry(id: UUID().uuidString, at: Self.selfTuningTimestamp(), knobs: knobs,
              decision: decision, current: current, candidate: measured, frozen: frozen)
            try store.append(entry, modelIdentity: key.modelIdentity)
            if decision.verdict == .adopted { noteCanaryBaseline(modelIdentity: key.modelIdentity) }
            setSelfTuningProgress(index: 2, total: 3, current: "A/B: applying the setting in force")
            let finalEffective = Self.effectiveSelfTuningProfile(callerProfile: callerProfile, saved: saved,
              history: store.load(modelIdentity: key.modelIdentity))
            try await reloadPreservingCallerProfile(id: id, callerProfile: callerProfile, effectiveProfile: finalEffective, alias: alias)
            autoSelfTuningRunning = false
            modelTuning = EngineModelTuner.Progress(phase: .done, index: 3, total: 3,
              current: decision.verdict == .adopted ? "Adopted \(candidate.rawValue): \(entry.reason)" : "Kept the current settings: \(entry.reason)",
              stage: "ab")
            modelTuningTask = nil
          }
        }
      } catch is CancellationError {
        let restored = Self.effectiveSelfTuningProfile(callerProfile: callerProfile, saved: saved,
          history: store.load(modelIdentity: key.modelIdentity))
        await finishSelfTuningFailure(callerProfile: callerProfile, effectiveProfile: restored, id: id, alias: alias,
          progress: .init(phase: .cancelled, total: 3, current: "A/B cancelled; the model keeps its previous settings.", stage: "ab"))
      } catch {
        let restored = Self.effectiveSelfTuningProfile(callerProfile: callerProfile, saved: saved,
          history: store.load(modelIdentity: key.modelIdentity))
        await finishSelfTuningFailure(callerProfile: callerProfile, effectiveProfile: restored, id: id, alias: alias,
          progress: .init(phase: .failed, total: 3, current: (error as? CoreFailure)?.message ?? "\(error)",
            error: (error as? CoreFailure)?.message ?? "\(error)", stage: "ab"))
      }
    }
    return modelTuning
  }

  /// Re-runs the setting in force against the arm measured when it was adopted. A regression writes a rolled-back
  /// entry and restores the previous setting on the live slot; a pass leaves the history unchanged.
  func startSelfTuningCanary(model: String?, automatic: Bool = false) async throws -> EngineModelTuner.Progress {
    guard modelTuning.phase != .running else {
      throw CoreFailure(code: "busy_service", message: "A tuning or self-tuning job is already running.")
    }
    guard let directory = options.stateDirectory else {
      throw CoreFailure(code: "unavailable_capability", message: "Self-tuning needs the engine's state folder.")
    }
    let slot = try tuningSlot(model)
    let key = await tuningKey(slot.entry)
    let store = EngineSelfTuning.HistoryStore(stateDirectory: directory)
    let history = store.load(modelIdentity: key.modelIdentity)
    guard let adopted = EngineSelfTuning.activeAdopted(history), let arm = adopted.arm else {
      throw CoreFailure(code: "model_not_found", message: "No adopted change on this model to re-check. Run a safe A/B first.")
    }
    let saved = await savedTuning(for: slot.entry)?.chosen ?? EngineModelTuner.Knobs()
    let statusBefore = await slot.engine.status()
    let residencyIdentity = statusBefore.modelIdentity ?? slot.identity
    let hasResidencyPlan = adopted.learnedResidencyPlan != nil
    let promptSet = try resolveCanaryPromptSet(directory: directory, promptSetID: adopted.promptSetID)
    let id = slot.entry.id, alias = slot.alias
    let callerProfile = slot.callerProfile
    let adoptedEffective = Self.effectiveSelfTuningProfile(callerProfile: callerProfile, saved: saved, history: history)
    autoSelfTuningRunning = automatic
    modelTuning = EngineModelTuner.Progress(phase: .running, index: 0, total: 2, current: "Canary: re-running the adopted setting", stage: "ab")
    modelTuningTask = Task { [self] in
      do {
        try await EngineSelfTuning.$isInternalProbe.withValue(true) {
          try await NativeLearnedResidency.$suppressRecording.withValue(true) {
            if hasResidencyPlan { try await dropLearnedResidencyArm(id) }
            let canary = try await measureSelfTuningProfile(id: id, alias: alias, callerProfile: callerProfile,
              effectiveProfile: adoptedEffective, promptSet: promptSet)
            noteCanaryBaseline(modelIdentity: key.modelIdentity)
            if EngineSelfTuning.canaryRegressed(adopted: arm, canary: canary) {
              let entry = EngineSelfTuning.rollback(of: adopted, id: UUID().uuidString, at: Self.selfTuningTimestamp(), canary: canary)
              try store.append(entry, modelIdentity: key.modelIdentity)
              if hasResidencyPlan {
                if let residencyStore = NativeLearnedResidency.Registry.shared.profileStore,
                  var profile = residencyStore.load(identity: residencyIdentity) {
                  profile.adoption?.verdict = .rolledBack
                  profile.adoption?.at = entry.at
                  profile.adoption?.reason = entry.reason
                  try? residencyStore.save(profile, identity: residencyIdentity)
                }
                try await dropLearnedResidencyArm(id)
              }
              let rolledBackEffective = Self.effectiveSelfTuningProfile(callerProfile: callerProfile, saved: saved,
                history: store.load(modelIdentity: key.modelIdentity))
              try await reloadPreservingCallerProfile(id: id, callerProfile: callerProfile, effectiveProfile: rolledBackEffective, alias: alias)
              autoSelfTuningRunning = false
              modelTuning = EngineModelTuner.Progress(phase: .done, index: 2, total: 2,
                current: "Rolled back: \(entry.reason)", stage: "ab")
            } else {
              autoSelfTuningRunning = false
              modelTuning = EngineModelTuner.Progress(phase: .done, index: 2, total: 2,
                current: "Canary passed: the adopted setting still matches its measurement.", stage: "ab")
            }
            modelTuningTask = nil
          }
        }
      } catch is CancellationError {
        let restored = Self.effectiveSelfTuningProfile(callerProfile: callerProfile, saved: saved,
          history: store.load(modelIdentity: key.modelIdentity))
        await finishSelfTuningFailure(callerProfile: callerProfile, effectiveProfile: restored, id: id, alias: alias,
          progress: .init(phase: .cancelled, total: 2, current: "Canary cancelled; nothing changed.", stage: "ab"))
      } catch {
        let restored = Self.effectiveSelfTuningProfile(callerProfile: callerProfile, saved: saved,
          history: store.load(modelIdentity: key.modelIdentity))
        await finishSelfTuningFailure(callerProfile: callerProfile, effectiveProfile: restored, id: id, alias: alias,
          progress: .init(phase: .failed, total: 2, current: (error as? CoreFailure)?.message ?? "\(error)",
            error: (error as? CoreFailure)?.message ?? "\(error)", stage: "ab"))
      }
    }
    return modelTuning
  }

  private func setSelfTuningProgress(index: Int, total: Int, current: String) {
    guard modelTuning.phase == .running else { return }
    modelTuning.index = index
    modelTuning.total = total
    modelTuning.current = current
  }

  func reloadPreservingCallerProfile(id: String, callerProfile: NativeLoadProfile, effectiveProfile: NativeLoadProfile, alias: String?) async throws {
    tuningBypass = true
    tuningCallerProfile = callerProfile
    defer {
      tuningBypass = false
      tuningCallerProfile = nil
    }
    _ = try await load(id, profile: effectiveProfile, alias: alias)
  }

  /// Restores the effective setting in force after a cancelled or failed job while preserving `callerProfile`.
  private func finishSelfTuningFailure(callerProfile: NativeLoadProfile, effectiveProfile: NativeLoadProfile,
    id: String, alias: String?, progress: EngineModelTuner.Progress) async {
    autoSelfTuningRunning = false
    await EngineSelfTuning.$isInternalProbe.withValue(true) {
      try? await reloadPreservingCallerProfile(id: id, callerProfile: callerProfile, effectiveProfile: effectiveProfile, alias: alias)
    }
    modelTuning = progress
    modelTuningTask = nil
  }

  /// Loads one arm and measures the frozen prompt set greedily. One speed sample per round across all turns in the
  /// prompt set, so the noise band reflects run-to-run variance rather than differences between prompts.
  func measureSelfTuningProfile(id: String, alias: String?, callerProfile: NativeLoadProfile,
    effectiveProfile: NativeLoadProfile, promptSet: EngineSelfTuning.PromptSet) async throws -> EngineSelfTuning.Arm {
    try await reloadPreservingCallerProfile(id: id, callerProfile: callerProfile, effectiveProfile: effectiveProfile, alias: alias)
    let thinking: Bool? = await alwaysReasons(model: id) ? nil : false
    // A warm-up keeps first-use kernel compilation out of the timed rounds.
    _ = try await EngineBenchmark.measure(host: self, model: id, messages: [LocalChatMessage(role: .user, content: "Say hello.")],
      maxTokens: 4, thinking: thinking, cachePartitionKey: UUID().uuidString)
    var outputs: [[Int]] = Array(repeating: [], count: promptSet.turns.count)
    var speeds: [Double] = []
    for round in 0..<Self.selfTuningRepeats {
      try Task.checkCancellation()
      var tokens = 0.0, milliseconds = 0.0
      for (index, turn) in promptSet.turns.enumerated() {
        let (run, text) = try await EngineBenchmark.measure(host: self, model: id,
          messages: turn.localMessages, maxTokens: turn.maxTokens,
          thinking: thinking, cachePartitionKey: UUID().uuidString, includeReasoning: true)
        let scalars = text.unicodeScalars.map { Int($0.value) }
        if round == 0 {
          outputs[index] = scalars
        } else if outputs[index] != scalars {
          throw CoreFailure(code: "nondeterministic", message: "Greedy output changed between identical runs, so the setting cannot be compared.")
        }
        if let rate = run.decodeTokensPerSecond ?? run.generationTokensPerSecond, rate > 0, run.outputTokens > 0 {
          tokens += Double(run.outputTokens)
          milliseconds += Double(run.outputTokens) / rate * 1_000
        }
      }
      if tokens > 0, milliseconds > 0 { speeds.append(tokens / (milliseconds / 1_000)) }
    }
    guard speeds.count >= EngineSelfTuning.Policy().minimumRepeats else {
      throw CoreFailure(code: "provider_failure", message: "The engine did not report a decode rate for every A/B repeat.")
    }
    return EngineSelfTuning.Arm(outputs: outputs, tokensPerSecond: speeds)
  }

  // MARK: Automatic idle scheduling & user-turn preemption

  /// Cancels any queued automatic self-tuning timer and preempts a running automatic background job when an
  /// external request arrives. Internal A/B/canary probes carry `EngineSelfTuning.isInternalProbe == true`.
  func cancelAutoSelfTuningForIncomingRequest() {
    guard !EngineSelfTuning.isInternalProbe else { return }
    autoSelfTuningGeneration &+= 1
    autoSelfTuningTask?.cancel()
    autoSelfTuningTask = nil
    if autoSelfTuningRunning, modelTuning.phase == .running {
      modelTuningTask?.cancel()
    }
  }

  func cancelAutoSelfTuningIfUnloading(_ modelID: String? = nil) {
    guard !EngineSelfTuning.isInternalProbe, !tuningBypass else { return }
    if modelID == nil || autoSelfTuningModelID == modelID {
      autoSelfTuningGeneration &+= 1
      autoSelfTuningTask?.cancel()
      autoSelfTuningTask = nil
      autoSelfTuningModelID = nil
    }
  }

  /// Captures a completed real user chat turn into `WorkloadStore` and arms the quiet-time self-tuning scheduler.
  func noteCompletedUserTurn(turn: EngineRequestTurn, request: LocalInferenceRequest, reply: LocalChatCompletion) async {
    guard !EngineSelfTuning.isInternalProbe, !tuningBypass, modelTuning.phase != .running, qualitySearchDepth == 0 else { return }
    guard !request.oneShot, request.rawPrompt == nil, request.stageClocks == nil,
      request.qualificationInputTokenIDs == nil, !request.qualificationTokenIDsRequested else { return }
    guard reply.outputTokens > 0,
      let directory = options.stateDirectory,
      let slot = slots[turn.modelID],
      let captured = EngineSelfTuning.CapturedTurn(
        messages: request.messages, maxTokens: request.maxTokens ?? Self.selfTuningOutputTokens) else { return }
    let key = await tuningKey(slot.entry)
    try? EngineSelfTuning.WorkloadStore(stateDirectory: directory).record(captured, modelIdentity: key.modelIdentity)
    turnsSinceLastCanary[key.modelIdentity, default: 0] += 1
    scheduleAutoSelfTuning(modelID: turn.modelID, entryPath: slot.entry.path, modelIdentity: key.modelIdentity)
  }

  private func scheduleAutoSelfTuning(modelID: String, entryPath: String, modelIdentity: String) {
    guard options.stateDirectory != nil, let delay = EngineSelfTuning.autoIdleDelay() else { return }
    autoSelfTuningGeneration &+= 1
    let generation = autoSelfTuningGeneration
    autoSelfTuningModelID = modelID
    autoSelfTuningTask?.cancel()
    autoSelfTuningTask = Task { [weak self] in
      try? await Task.sleep(for: delay)
      guard !Task.isCancelled else { return }
      await self?.runScheduledAutoSelfTuning(generation: generation, modelID: modelID, entryPath: entryPath, modelIdentity: modelIdentity)
    }
  }

  private func runScheduledAutoSelfTuning(generation: UInt64, modelID: String, entryPath: String, modelIdentity: String) async {
    guard generation == autoSelfTuningGeneration,
      activeWork == 0,
      !gateBusy,
      modelTuning.phase != .running,
      !EnginePower.shared.backgroundPaused,
      let directory = options.stateDirectory,
      let slot = slots[modelID],
      slot.entry.path == entryPath else { return }
    let history = EngineSelfTuning.HistoryStore(stateDirectory: directory).load(modelIdentity: modelIdentity)
    let saved = await savedTuning(for: slot.entry)?.chosen ?? EngineModelTuner.Knobs()
    if let adopted = EngineSelfTuning.activeAdopted(history), adopted.arm != nil,
      turnsSinceLastCanary[modelIdentity, default: 0] >= 1 {
      let interval = EngineSelfTuning.autoCanaryInterval()
      let due = lastCanaryCheckedAt[modelIdentity].map { ContinuousClock.now - $0 >= interval } ?? true
      if due {
        _ = try? await startSelfTuningCanary(model: modelID, automatic: true)
        return
      }
    }
    let capturedTurns = EngineSelfTuning.WorkloadStore(stateDirectory: directory).loadTurns(modelIdentity: modelIdentity)
    guard capturedTurns.count >= EngineSelfTuning.autoMinimumTurns() else { return }
    if NativeLearnedResidency.enabled, let residencyStore = NativeLearnedResidency.Registry.shared.profileStore {
      let groups = await slot.engine.learnedResidencyGroups()
      if !groups.isEmpty {
        await slot.engine.foldLearnedResidency()
        let status = await slot.engine.status()
        let identity = status.modelIdentity ?? slot.identity
        if let profile = residencyStore.load(identity: identity),
          let plan = NativeLearnedResidency.plan(profile: profile, groups: groups),
          plan.pinnedExperts > 0,
          !history.contains(where: { $0.learnedResidencyPlan == plan.id }) {
          _ = try? await startSelfTuningAB(model: modelID, candidate: EngineSelfTuning.Candidate.learnedResidency.rawValue, automatic: true)
          return
        }
      }
    }
    let supportsMTP = slot.entry.format != "gguf" && (slot.entry.mtp == true || Self.mentionsMTPHead(slot.entry.location))
    let flint = Self.mentionsFlintArchitecture(slot.entry.location)
    if let next = Self.nextUntriedSelfTuningCandidate(
      format: slot.entry.format,
      supportsMTP: supportsMTP,
      flint: flint,
      callerProfile: slot.callerProfile,
      saved: saved,
      history: history
    ) {
      _ = try? await startSelfTuningAB(model: modelID, candidate: next.rawValue, automatic: true)
    }
  }
}
