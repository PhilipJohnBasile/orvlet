// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Row 2765 (specs/orvlet-engine-self-trained-draft-head.md): EngineModelHost idle scheduler,
// preemption, status projection, and Reset/Remove action for the session-learned draft head.

import Foundation

struct EngineDraftHeadResetResult: Codable, Sendable, Equatable {
  let removedArtifacts: Int
  let clearedSamples: Int
  let status: EngineStatus
}

extension EngineModelHost {
  /// Preempts any scheduled or running idle draft-head training round immediately.
  func cancelIdleDraftHeadTraining(for modelID: String? = nil) {
    guard modelID == nil || draftHeadTrainingModelID == modelID else { return }
    draftHeadTrainingGeneration &+= 1
    draftHeadTrainingTask?.cancel()
    draftHeadTrainingTask = nil
    draftHeadTrainingModelID = nil
    NativeDraftHeadSelfTraining.shared.notePreemption()
  }

  /// Arms one coalesced idle-time draft-head training task after an eligible user turn completes.
  func scheduleIdleDraftHeadTraining(modelID: String, checkpointIdentity: String) {
    guard NativeDraftHeadSelfTraining.shared.enabled else { return }
    guard !EngineSelfTuning.isInternalProbe, !tuningBypass, modelTuning.phase != .running else { return }
    guard slots[modelID]?.identity == checkpointIdentity else { return }
    let delaySeconds = NativeDraftHeadSelfTraining.configuredIdleSeconds()
    draftHeadTrainingGeneration &+= 1
    let generation = draftHeadTrainingGeneration
    draftHeadTrainingModelID = modelID
    draftHeadTrainingTask?.cancel()
    draftHeadTrainingTask = Task(priority: .utility) { [weak self] in
      if delaySeconds > 0 {
        do { try await Task.sleep(for: .seconds(delaySeconds)) } catch { return }
      }
      guard !Task.isCancelled else { return }
      await self?.runScheduledDraftHeadTraining(
        generation: generation,
        modelID: modelID,
        checkpointIdentity: checkpointIdentity,
        idleSeconds: delaySeconds
      )
    }
  }

  private func runScheduledDraftHeadTraining(
    generation: UInt64,
    modelID: String,
    checkpointIdentity: String,
    idleSeconds: TimeInterval
  ) async {
    guard generation == draftHeadTrainingGeneration else { return }
    defer {
      if generation == draftHeadTrainingGeneration {
        draftHeadTrainingTask = nil
        draftHeadTrainingModelID = nil
      }
    }
    let conditions = systemConditionsSnapshot()
    let gatePolicy = NativeIdleTrainingGate(idleSeconds: idleSeconds)
    guard NativeDraftHeadSelfTraining.shared.mayTrain(
      gate: gatePolicy,
      now: Date(),
      activeRequests: activeWork,
      thermalState: conditions.thermalState,
      memoryPressure: conditions.memoryPressure,
      backgroundPaused: EnginePower.shared.backgroundPaused
    ) else { return }
    guard !gateBusy, modelTuning.phase != .running,
      let slot = slots[modelID], slot.identity == checkpointIdentity else { return }
    // Never queue ahead of client requests: take the exclusive turn only if immediately idle.
    guard tryEnterExclusiveTurnForBackground() else { return }
    guard generation == draftHeadTrainingGeneration,
      NativeDraftHeadSelfTraining.shared.enabled,
      slots[modelID]?.identity == checkpointIdentity else {
      release(shared: false)
      return
    }
    NativeDraftHeadSelfTraining.shared.setTraining(true)
    await publishStatus()
    let readConditions = systemConditionsProvider()
    let shouldContinue = NativeDraftHeadSelfTraining.shared.uninterrupted {
      let current = readConditions()
      return current.thermalState < 2 && current.memoryPressure == 0 && !EnginePower.shared.backgroundPaused
    }
    defer {
      NativeDraftHeadSelfTraining.shared.setTraining(false)
      release(shared: false)
    }
    let outcome = await slot.engine.runSessionDraftHeadTrainingRound(
      checkpointIdentity: checkpointIdentity,
      modelId: modelID,
      shouldContinue: shouldContinue
    )
    if let outcome {
      try? FileHandle.standardError.write(contentsOf: Data(
        "[orvlet-engine] draft-head round \(outcome.roundsCompleted) for \(modelID): held-out \(String(format: "%.1f", outcome.roundRate * 100))% (shipped=\(outcome.shipped), interrupted=\(outcome.interrupted))\n".utf8
      ))
    }
    await publishStatus()
  }

  /// Control `resetDraftHeadSelfTraining`: cancels any running round, removes learned corpus and
  /// persisted draft-head artifacts for one model (or all models), and detaches active heads without
  /// touching base model weights.
  func resetDraftHeadSelfTraining(model: String? = nil) async throws -> EngineDraftHeadResetResult {
    cancelIdleDraftHeadTraining()
    try await acquire()
    defer { release() }
    var totalRemoved = 0
    var totalCleared = 0
    if let model, !model.isEmpty {
      var targets = Set<String>()
      for (id, slot) in slots where id == model || slot.alias == model || slot.identity == model {
        targets.insert(slot.identity)
      }
      for stored in NativeDraftHeadSelfTraining.shared.store?.checkpointIdentities(matchingModel: model) ?? [] {
        targets.insert(stored)
      }
      for identity in targets {
        let result = NativeDraftHeadSelfTraining.shared.reset(checkpointIdentity: identity)
        totalRemoved += result.removedArtifacts
        totalCleared += result.clearedSamples
      }
      for slot in slots.values where targets.contains(slot.identity) {
        await slot.engine.detachSessionDraftHead()
      }
    } else {
      let result = NativeDraftHeadSelfTraining.shared.reset(checkpointIdentity: nil)
      totalRemoved = result.removedArtifacts
      totalCleared = result.clearedSamples
      for slot in slots.values {
        await slot.engine.detachSessionDraftHead()
      }
    }
    await publishStatus()
    return EngineDraftHeadResetResult(
      removedArtifacts: totalRemoved,
      clearedSamples: totalCleared,
      status: await status()
    )
  }

  func draftHeadSelfTrainingStatus(selected: EngineModelSlot?, selectedEngine: NativeMLXEngine) async
    -> EngineStatus.DraftHeadSelfTrainingStatus {
    let engineInfo = await selectedEngine.sessionDraftHeadState()
    let conditions = systemConditionsSnapshot()
    return NativeDraftHeadSelfTraining.shared.statusSnapshot(
      modelId: selected?.entry.id,
      checkpointIdentity: selected?.identity,
      supported: engineInfo.supported,
      unsupportedReason: engineInfo.unsupportedReason,
      activeDraftHead: engineInfo.active,
      verificationMode: engineInfo.verificationMode,
      powerPaused: EnginePower.shared.backgroundPaused,
      memoryPressure: conditions.memoryPressure
    )
  }
}
