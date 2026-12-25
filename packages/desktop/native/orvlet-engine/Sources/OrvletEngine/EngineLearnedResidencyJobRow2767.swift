// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Row 2767 (specs/self-learning-residency-row-2767.md): the host side of learned residency. The
// status op reports what was recorded and what the plan would do; the frozen-state A/B loads the
// model once without the plan and once with it, runs the same frozen prompts greedily, and keeps
// the plan only when row 2763's gate (same output hash, a median gain beyond noise) accepts it.
// A rejected plan is never applied; an adopted one is re-checked by the same job.

import Foundation


struct EngineLearnedResidencyStatus: Codable, Equatable, Sendable {
  struct ArmStats: Codable, Equatable, Sendable {
    var tokensPerSecond: Double?
    var missesPerRoutedCall: Double?
    var misses: UInt64
    var hits: UInt64
    var pinnedExperts: Int
    var prewarmedExperts: UInt64
  }

  var model: String
  /// False when this model does not stream routed experts from disk: nothing can be learned.
  var streamsExperts: Bool
  var recording: Bool
  var sessions: Int
  var decodeCalls: Int
  var prefillCalls: Int
  var distinctExperts: Int
  var decodeMisses: Int
  var layers: Int
  var prefixes: Int
  /// The plan the recorded counts give on this load's pools, applied or not.
  var planID: String?
  var pinnedExperts: Int
  var hotExperts: Int
  var prefetchDepth: Int
  var prewarmedPrefixes: Int
  /// Whether this load runs with the plan.
  var applied: Bool
  var adoption: NativeLearnedResidency.Adoption?
  var note: String?
}

extension EngineModelHost {
  /// What was recorded for the loaded model and what the plan would do with it.
  func learnedResidencyStatus(model: String?) async throws -> EngineLearnedResidencyStatus {
    let slot = try tuningSlot(model)
    let status = await slot.engine.status()
    let identity = status.modelIdentity ?? slot.identity
    let registry = NativeLearnedResidency.Registry.shared
    let session = registry.session(identity: identity)
    let profile = registry.profileStore?.load(identity: identity)
    let groups = await slot.engine.learnedResidencyGroups()
    let plan = profile.flatMap { NativeLearnedResidency.plan(profile: $0, groups: groups) }
    var note: String?
    if !NativeLearnedResidency.enabled {
      note = "Learned residency is turned off for this engine process."
    } else if registry.profileStore == nil {
      note = "The engine has no state folder, so nothing is recorded."
    } else if groups.isEmpty {
      note = "This model keeps every expert in memory; only prompt-prefix reuse is recorded."
    } else if plan == nil {
      note = "Not enough recorded use yet: a plan needs \(NativeLearnedResidency.minimumSessions) sessions and \(NativeLearnedResidency.minimumDecodeCalls) routed decode calls."
    }
    return EngineLearnedResidencyStatus(model: slot.entry.id, streamsExperts: !groups.isEmpty, recording: session != nil,
      sessions: profile?.sessions ?? 0, decodeCalls: profile?.decodeCalls ?? 0, prefillCalls: profile?.prefillCalls ?? 0,
      distinctExperts: profile?.distinctExperts ?? 0, decodeMisses: profile?.decodeMisses ?? 0,
      layers: profile?.layerCalls.count ?? 0, prefixes: profile?.prefixes.count ?? 0, planID: plan?.id,
      pinnedExperts: plan?.pinnedExperts ?? 0, hotExperts: plan?.hotExperts ?? 0, prefetchDepth: plan?.prefetchDepth ?? 1,
      prewarmedPrefixes: plan?.prefixFiles.count ?? 0, applied: session?.applied != nil, adoption: profile?.adoption, note: note)
  }

  /// One frozen-state A/B of the learned plan against the plain cache policy. Returns while the job
  /// runs; status is the shared tuning progress and the decision is written to the profile and to
  /// the tuning history.
  func startLearnedResidencyAB(slot: EngineModelSlot, automatic: Bool = false) async throws -> EngineModelTuner.Progress {
    guard let directory = options.stateDirectory else {
      throw CoreFailure(code: "unavailable_capability", message: "Learned residency needs the engine's state folder.")
    }
    guard NativeLearnedResidency.enabled, let store = NativeLearnedResidency.Registry.shared.profileStore else {
      throw CoreFailure(code: "unavailable_capability", message: "Learned residency is turned off for this engine process.")
    }
    let before = await slot.engine.status()
    let identity = before.modelIdentity ?? slot.identity
    let groups = await slot.engine.learnedResidencyGroups()
    guard !groups.isEmpty else {
      throw CoreFailure(code: "unavailable_capability", message: "This model keeps every expert in memory, so there is no residency plan to measure.")
    }
    // Fold the running load first, so the plan under test includes everything recorded so far.
    await slot.engine.foldLearnedResidency()
    guard let profile = store.load(identity: identity), let plan = NativeLearnedResidency.plan(profile: profile, groups: groups),
      plan.pinnedExperts > 0 else {
      throw CoreFailure(code: "invalid_input",
        message: "Not enough recorded use to learn from yet: a plan needs \(NativeLearnedResidency.minimumSessions) sessions and \(NativeLearnedResidency.minimumDecodeCalls) routed decode calls.")
    }
    let key = await tuningKey(slot.entry)
    let history = EngineSelfTuning.HistoryStore(stateDirectory: directory)
    let existingHistory = history.load(modelIdentity: key.modelIdentity)
    let saved = await savedTuning(for: slot.entry)?.chosen ?? EngineModelTuner.Knobs()
    let knobs = EngineSelfTuning.inForce(existingHistory)
    let callerProfile = slot.callerProfile
    let effectiveProfile = Self.effectiveSelfTuningProfile(callerProfile: callerProfile, saved: saved, history: existingHistory)
    let promptSet = try resolveABPromptSet(directory: directory, modelIdentity: key.modelIdentity, automatic: automatic)
    let id = slot.entry.id, alias = slot.alias
    let frozen = EngineSelfTuning.Frozen(promptSetID: promptSet.id, seed: 0, repeats: Self.selfTuningRepeats)
    autoSelfTuningRunning = automatic
    modelTuning = EngineModelTuner.Progress(phase: .running, index: 0, total: 3, current: "A/B: plain expert cache", stage: "ab")
    modelTuningTask = Task { [self] in
      let registry = NativeLearnedResidency.Registry.shared
      defer { registry.setArm(.automatic) }
      do {
        try await EngineSelfTuning.$isInternalProbe.withValue(true) {
          registry.setArm(.current)
          try await dropLearnedResidencyArm(id)
          let current = try await measureSelfTuningProfile(id: id, alias: alias, callerProfile: callerProfile,
            effectiveProfile: effectiveProfile, promptSet: promptSet)
          let currentStats = await learnedResidencyArmStats(id: id, identity: identity, arm: current)
          try Task.checkCancellation()
          setLearnedResidencyProgress(index: 1, current: "A/B: learned residency plan \(plan.id)")
          registry.setArm(.learned)
          try await dropLearnedResidencyArm(id)
          let learned = try await measureSelfTuningProfile(id: id, alias: alias, callerProfile: callerProfile,
            effectiveProfile: effectiveProfile, promptSet: promptSet)
          let learnedStats = await learnedResidencyArmStats(id: id, identity: identity, arm: learned)
          registry.setArm(.automatic)
          let decision = EngineSelfTuning.decide(current: current, candidate: learned)
          let at = Self.selfTuningTimestamp()
          var entry = EngineSelfTuning.entry(id: UUID().uuidString, at: at, knobs: knobs, decision: decision,
            current: current, candidate: learned, frozen: frozen)
          entry.learnedResidencyPlan = plan.id
          try history.append(entry, modelIdentity: key.modelIdentity)
          if decision.verdict == .adopted { noteCanaryBaseline(modelIdentity: key.modelIdentity) }
          var next = store.load(identity: identity) ?? profile
          next.adoption = NativeLearnedResidency.Adoption(verdict: decision.verdict, planID: plan.id, at: at, reason: entry.reason,
            gainPercent: entry.gainPercent, noisePercent: entry.noisePercent, currentTokensPerSecond: currentStats.tokensPerSecond,
            learnedTokensPerSecond: learnedStats.tokensPerSecond, currentMissesPerToken: currentStats.missesPerRoutedCall,
            learnedMissesPerToken: learnedStats.missesPerRoutedCall, pinnedExperts: learnedStats.pinnedExperts,
            decodeCallsAtDecision: next.decodeCalls)
          try store.save(next, identity: identity)
          setLearnedResidencyProgress(index: 2, current: "A/B: loading the policy in force")
          // The next load reads the decision: adopted runs with the plan, rejected with the plain cache.
          try await dropLearnedResidencyArm(id)
          try await reloadPreservingCallerProfile(id: id, callerProfile: callerProfile, effectiveProfile: effectiveProfile, alias: alias)
          autoSelfTuningRunning = false
          modelTuning = EngineModelTuner.Progress(phase: .done, index: 3, total: 3,
            current: decision.verdict == .adopted
              ? "Adopted the learned residency plan (\(plan.pinnedExperts) experts kept): \(entry.reason)"
              : "Kept the plain expert cache: \(entry.reason)", stage: "ab")
          modelTuningTask = nil
        }
      } catch {
        autoSelfTuningRunning = false
        registry.setArm(.automatic)
        await EngineSelfTuning.$isInternalProbe.withValue(true) {
          try? await dropLearnedResidencyArm(id)
          try? await reloadPreservingCallerProfile(id: id, callerProfile: callerProfile, effectiveProfile: effectiveProfile, alias: alias)
        }
        let cancelled = error is CancellationError
        let message = (error as? CoreFailure)?.message ?? "\(error)"
        modelTuning = EngineModelTuner.Progress(phase: cancelled ? .cancelled : .failed, total: 3,
          current: cancelled ? "A/B cancelled; the expert cache keeps its previous policy." : message,
          error: cancelled ? nil : message, stage: "ab")
        modelTuningTask = nil
      }
    }
    return modelTuning
  }

  /// Both arms load the same settings, so a plain `load` would keep the resident slot and the
  /// second arm would never read the arm the registry now forces. Each arm therefore starts from
  /// an unloaded slot; the unload also folds nothing, because A/B loads do not record.
  func dropLearnedResidencyArm(_ id: String) async throws {
    try await acquire()
    defer { release() }
    await unloadSlotOwned(id)
  }

  private func setLearnedResidencyProgress(index: Int, current: String) {
    guard modelTuning.phase == .running else { return }
    modelTuning.index = index
    modelTuning.current = current
  }

  /// One arm's cache counters, read from the load that just measured it.
  private func learnedResidencyArmStats(id: String, identity: String, arm: EngineSelfTuning.Arm) async -> EngineLearnedResidencyStatus.ArmStats {
    let cache = await slots[id]?.engine.status().expertCache
    let counts = NativeLearnedResidency.Registry.shared.session(identity: identity)?.snapshot
    let calls = counts?.decodeCalls ?? 0
    let misses = counts?.layerMisses.values.reduce(0, +) ?? 0
    return EngineLearnedResidencyStatus.ArmStats(tokensPerSecond: arm.medianSpeed,
      missesPerRoutedCall: calls > 0 ? Double(misses) / Double(calls) : nil, misses: cache?.misses ?? 0, hits: cache?.hits ?? 0,
      pinnedExperts: cache?.pinnedExperts ?? 0, prewarmedExperts: cache?.prewarmedExperts ?? 0)
  }
}
