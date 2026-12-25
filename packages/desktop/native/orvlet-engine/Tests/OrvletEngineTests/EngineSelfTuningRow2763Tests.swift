// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

@testable import OrvletEngine
import Foundation
import Testing

@Suite struct EngineSelfTuningRow2763Tests {
  typealias S = EngineSelfTuning
  static let out: [[Int]] = [[1, 2, 3], [4, 5]]
  static func arm(_ speeds: [Double], _ outputs: [[Int]] = out) -> S.Arm { S.Arm(outputs: outputs, tokensPerSecond: speeds) }
  static let frozen = S.Frozen(promptSetID: "set-a", seed: 7, repeats: 3)

  @Test func identicalOutputsAndAClearGainAdopt() {
    let d = S.decide(current: Self.arm([100, 101, 99]), candidate: Self.arm([120, 121, 119]))
    #expect(d.verdict == .adopted)
    #expect(d.reason == .wonAB)
    #expect(abs((d.gain ?? 0) - 0.2) < 0.001)
  }

  @Test func aFasterButDifferentOutputIsRejected() {
    let d = S.decide(current: Self.arm([100, 100, 100]), candidate: Self.arm([200, 200, 200], [[1, 2, 4], [4, 5]]))
    #expect(d.verdict == .rejected)
    #expect(d.reason == .outputsDiffer)
  }

  @Test func hashCoversPromptBoundaries() {
    #expect(Self.arm([1], [[1, 2], [3]]).outputHash != Self.arm([1], [[1], [2, 3]]).outputHash)
    #expect(Self.arm([1]).outputHash == Self.arm([9]).outputHash)
  }

  @Test func gainsInsideNoiseOrBelowTheMinimumAreRejected() {
    let noisy = S.decide(current: Self.arm([90, 100, 110]), candidate: Self.arm([100, 110, 120]))
    #expect(noisy.verdict == .rejected)
    #expect(noisy.reason == .belowNoise)
    let small = S.decide(current: Self.arm([100, 100, 100]), candidate: Self.arm([101, 101, 101]))
    #expect(small.reason == .belowMinimumGain)
    let slower = S.decide(current: Self.arm([100, 100, 100]), candidate: Self.arm([90, 90, 90]))
    #expect(slower.reason == .slower)
    let few = S.decide(current: Self.arm([100]), candidate: Self.arm([150]))
    #expect(few.reason == .tooFewRepeats)
  }

  @Test func canaryRegressesOnSlowdownBeyondNoiseOrAnyHashChange() {
    let adopted = Self.arm([120, 121, 119])
    #expect(!S.canaryRegressed(adopted: adopted, canary: Self.arm([119, 120, 118])))
    #expect(S.canaryRegressed(adopted: adopted, canary: Self.arm([100, 100, 100])))
    #expect(!S.canaryRegressed(adopted: Self.arm([100, 120, 140]), canary: Self.arm([100, 105, 110])), "inside noise")
    #expect(S.canaryRegressed(adopted: adopted, canary: Self.arm([120, 120, 120], [[9]])))
  }

  @Test func historyReplayGivesTheSettingInForce() {
    let a = S.entry(id: "1", at: "t1", knobs: .init(prefillChunk: 512),
      decision: .init(verdict: .adopted, reason: .wonAB, gain: 0.1, noise: 0.01), current: Self.arm([1, 1, 1]), candidate: Self.arm([2, 2, 2]), frozen: Self.frozen)
    let b = S.entry(id: "2", at: "t2", knobs: .init(kvPrecision: .int4),
      decision: .init(verdict: .rejected, reason: .outputsDiffer, gain: nil, noise: 0), current: Self.arm([1, 1, 1]), candidate: Self.arm([2, 2, 2], [[0]]), frozen: Self.frozen)
    let c = S.entry(id: "3", at: "t3", knobs: .init(prefillChunk: 1024),
      decision: .init(verdict: .adopted, reason: .wonAB, gain: 0.1, noise: 0.01), current: Self.arm([1, 1, 1]), candidate: Self.arm([2, 2, 2]), frozen: Self.frozen)
    #expect(S.inForce([a, b]).prefillChunk == 512)
    #expect(S.inForce([a, b, c]).prefillChunk == 1024)
    let rolled = S.rollback(of: c, id: "4", at: "t4", canary: Self.arm([1, 1, 1]))
    #expect(S.inForce([a, b, c, rolled]).prefillChunk == 512)
    #expect(S.inForce([a, b, c, rolled, S.rollback(of: a, id: "5", at: "t5", canary: Self.arm([1]))]).isDefault)
    #expect(b.gainPercent == nil && a.gainPercent == 10)
  }

  @Test func historyPersistsInOrderAndIsCapped() throws {
    let dir = FileManager.default.temporaryDirectory.appendingPathComponent("selftune-\(UUID().uuidString)").path
    defer { try? FileManager.default.removeItem(atPath: dir) }
    let store = S.HistoryStore(stateDirectory: dir)
    #expect(store.load(modelIdentity: "m").isEmpty)
    for i in 0..<(S.HistoryStore.cap + 5) {
      let e = S.entry(id: "\(i)", at: "t\(i)", knobs: .init(prefillChunk: 256),
        decision: .init(verdict: .rejected, reason: .belowNoise, gain: 0.04, noise: 0.05), current: Self.arm([1, 1, 1]), candidate: Self.arm([1, 1, 1]), frozen: Self.frozen)
      try store.append(e, modelIdentity: "m")
    }
    let loaded = store.load(modelIdentity: "m")
    #expect(loaded.count == S.HistoryStore.cap)
    #expect(loaded.first?.id == "5" && loaded.last?.id == "\(S.HistoryStore.cap + 4)")
    #expect(store.load(modelIdentity: "other").isEmpty)
  }

  @Test func aRollbackRestoresTheSettingTheABStartedFromNotBareDefaults() {
    let saved = EngineModelTuner.Knobs(prefillChunk: 512, mlock: true)
    let adopted = S.entry(id: "a", at: "t1", knobs: .init(prefillChunk: 512, mlock: true, promptLookupTokens: 8),
      decision: .init(verdict: .adopted, reason: .wonAB, gain: 0.1, noise: 0.01), current: Self.arm([1, 1, 1]),
      candidate: Self.arm([2, 2, 2]), frozen: Self.frozen)
    let rolled = S.rollback(of: adopted, id: "b", at: "t2", canary: Self.arm([1, 1, 1]))
    #expect(S.inForce([adopted], base: saved) == .init(prefillChunk: 512, mlock: true, promptLookupTokens: 8))
    #expect(S.inForce([adopted, rolled], base: saved) == saved, "a rollback restores the saved pick the A/B started from")
  }

  @Test func theABJobLaysItsCandidateOnTheSettingInForce() {
    let base = EngineModelTuner.Knobs(prefillChunk: 512, mlock: false)
    let lookup = EngineModelHost.selfTuningCandidate(.promptLookup, base: base, format: "mlx", flint: false)
    #expect(lookup.prefillChunk == 512, "the rest of the setting in force is kept")
    #expect(lookup.promptLookupTokens == NativePromptLookupIterator.largestProposalTokens)
    #expect(lookup.flintKernel == nil, "a plain MLX model keeps its kernel choice")
    #expect(EngineModelHost.selfTuningCandidate(.promptLookup, base: base, format: "mlx", flint: true).flintKernel == false,
      "a Flint target needs the native path for prompt lookup")
    #expect(EngineModelHost.selfTuningCandidate(.compiledGraphs, base: base, format: "mlx", flint: false).compiledGraphs == true)
    #expect(EngineModelHost.selfTuningCandidate(.mtp, base: base, format: "safetensors", flint: false).mtpDepth == 2)
    #expect(EngineModelHost.selfTuningCandidate(.nativePath, base: base, format: "mlx", flint: true).flintKernel == false)
    #expect(EngineModelHost.selfTuningCandidate(.mlock, base: base, format: "mlx", flint: false).mlock == true)
    #expect(EngineModelHost.selfTuningCandidate(.mlock, base: base, format: "gguf", flint: false) == EngineModelTuner.Knobs(prefillChunk: 512, mlock: true),
      "mlock is the one candidate a GGUF model can take")
    #expect(EngineModelHost.selfTuningAcceptsFormat(.promptLookup, format: "mlx"))
    #expect(EngineModelHost.selfTuningAcceptsFormat(.promptLookup, format: "safetensors"))
    #expect(EngineModelHost.selfTuningAcceptsFormat(.mtp, format: "safetensors"))
    #expect(!EngineModelHost.selfTuningAcceptsFormat(.mtp, format: "gguf"))
    #expect(!EngineModelHost.selfTuningAcceptsFormat(.promptLookup, format: "gguf"))
    #expect(EngineModelHost.selfTuningAcceptsFormat(.mlock, format: "gguf"))
  }

  @Test func anAdoptedEntryKeepsTheArmItsCanaryIsMeasuredAgainst() throws {
    let current = Self.arm([100, 101, 99])
    let candidate = Self.arm([120, 121, 119])
    let decided = S.entry(id: "a", at: "t1", knobs: .init(compiledGraphs: true),
      decision: S.decide(current: current, candidate: candidate), current: current, candidate: candidate, frozen: Self.frozen)
    #expect(decided.verdict == .adopted)
    #expect(decided.arm == candidate, "the adopted entry stores its own arm")
    let rejected = S.entry(id: "b", at: "t2", knobs: .init(mlock: true),
      decision: S.decide(current: current, candidate: Self.arm([100, 101, 99], [[9]])), current: current,
      candidate: Self.arm([200], [[9]]), frozen: Self.frozen)
    #expect(rejected.arm == nil, "a rejected entry has no arm to compare against")
    // The history file keeps the arm and the canary uses it, so a real regression is judged against adoption time.
    let data = try JSONEncoder().encode([decided])
    let back = try JSONDecoder().decode([S.Entry].self, from: data)
    #expect(back == [decided])
    #expect(S.canaryRegressed(adopted: back[0].arm!, canary: Self.arm([60, 60, 60])))
    #expect(!S.canaryRegressed(adopted: back[0].arm!, canary: Self.arm([120, 120, 118])))
  }

  @Test func anEntryWrittenBeforeTheArmFieldStillDecodes() throws {
    let legacy = """
      [{"id":"old","at":"2026-10-01T10:00:00Z","knobs":{"prefillChunk":512},"verdict":"rejected","reason":"Noise",
       "noisePercent":1,"currentHash":"a","candidateHash":"b","promptSetID":"set"}]
      """
    let entries = try JSONDecoder().decode([S.Entry].self, from: Data(legacy.utf8))
    #expect(entries.count == 1)
    #expect(entries[0].arm == nil)
  }

  @Test func theFrozenWorkloadNamesBothPromptLookupCases() {
    #expect(EngineModelHost.selfTuningPrompts.count == 2)
    #expect(EngineModelHost.selfTuningPromptSetID == "orvlet-selftune-edit-chat-v1")
    #expect(EngineModelHost.selfTuningRepeats >= S.Policy().minimumRepeats)
  }

  @Test func effectiveSelfTuningProfileRemovesRolledBackKnobsFromTheLiveSlot() {
    var caller = NativeLoadProfile()
    caller.parallel = 4
    let emptySaved = EngineModelTuner.Knobs()
    let adopted = S.entry(id: "1", at: "t1", knobs: .init(promptLookupTokens: 8),
      decision: .init(verdict: .adopted, reason: .wonAB, gain: 0.25, noise: 0.01),
      current: Self.arm([100, 100, 100]), candidate: Self.arm([125, 125, 125]), frozen: Self.frozen)
    let before = EngineModelHost.effectiveSelfTuningProfile(callerProfile: caller, saved: emptySaved, history: [])
    #expect(before.parallel == 4)
    #expect(before.promptLookupTokens == nil)

    let active = EngineModelHost.effectiveSelfTuningProfile(callerProfile: caller, saved: emptySaved, history: [adopted])
    #expect(active.parallel == 4)
    #expect(active.promptLookupTokens == 8)

    let rolled = S.rollback(of: adopted, id: "2", at: "t2", canary: Self.arm([70, 70, 70]))
    let afterRollback = EngineModelHost.effectiveSelfTuningProfile(
      callerProfile: caller, saved: emptySaved, history: [adopted, rolled])
    #expect(afterRollback.parallel == 4)
    #expect(afterRollback.promptLookupTokens == nil,
      "rolling back to default knobs clears promptLookupTokens instead of leaving the mutated slot setting active")

    let saved = EngineModelTuner.Knobs(prefillChunk: 512, promptLookupTokens: 0)
    let withSaved = EngineModelHost.effectiveSelfTuningProfile(
      callerProfile: caller, saved: saved, history: [adopted, rolled])
    #expect(withSaved.parallel == 4)
    #expect(withSaved.prefillChunk == 512)
    #expect(withSaved.promptLookupTokens == 0)
  }

  @Test func workloadStoreCapturesDeduplicatesFreezesAndRefusesTraversal() throws {
    let dir = FileManager.default.temporaryDirectory.appendingPathComponent("selftune-work-\(UUID().uuidString)").path
    defer { try? FileManager.default.removeItem(atPath: dir) }
    let store = S.WorkloadStore(stateDirectory: dir)

    // Rejects empty user prompts, tool turns, and multimodal turns.
    #expect(S.CapturedTurn(messages: [LocalChatMessage(role: .user, content: "   ")], maxTokens: 64) == nil)
    #expect(S.CapturedTurn(messages: [LocalChatMessage(role: .tool, content: "ok", toolCallID: "c1")], maxTokens: 64) == nil)
    var withAudio = LocalChatMessage(role: .user, content: "transcribe")
    withAudio.audios = [LocalAudioInput(data: Data([1, 2]), format: .wav, encodedBytes: 2)]
    #expect(S.CapturedTurn(messages: [withAudio], maxTokens: 64) == nil)

    // Clamps maxTokens into 32...96 and keeps a deduplicated 4-turn ring buffer.
    for index in 1...5 {
      let turn = try #require(S.CapturedTurn(
        messages: [LocalChatMessage(role: .user, content: "Turn \(index)")],
        maxTokens: index == 1 ? 8 : 500))
      if index == 1 { #expect(turn.maxTokens == 32) } else { #expect(turn.maxTokens == 96) }
      try store.record(turn, modelIdentity: "model-a")
    }
    // Re-recording Turn 3 moves it to the newest slot without duplicating it.
    let repeatTurn3 = try #require(S.CapturedTurn(messages: [LocalChatMessage(role: .user, content: "Turn 3")], maxTokens: 64))
    try store.record(repeatTurn3, modelIdentity: "model-a")

    let turns = store.loadTurns(modelIdentity: "model-a")
    #expect(turns.count == S.WorkloadStore.cap)
    #expect(turns.map { $0.messages[0].content } == ["Turn 2", "Turn 4", "Turn 5", "Turn 3"])

    let frozen = try #require(try store.freeze(modelIdentity: "model-a"))
    #expect(frozen.id.hasPrefix("user-workload-"))
    #expect(frozen.turns == turns)
    #expect(store.loadPromptSet(id: frozen.id) == frozen)

    // Path traversal or malformed IDs are refused.
    #expect(store.loadPromptSet(id: "../secret") == nil)
    #expect(store.loadPromptSet(id: "bad/id") == nil)
    #expect(try store.freeze(modelIdentity: "missing-model") == nil)
  }

  @Test func nextUntriedCandidateAdvancesPastJudgedAndIncompatibleKnobs() {
    let caller = NativeLoadProfile()
    let saved = EngineModelTuner.Knobs()

    let first = EngineModelHost.nextUntriedSelfTuningCandidate(
      format: "mlx", supportsMTP: false, flint: false, callerProfile: caller, saved: saved, history: [])
    #expect(first == .promptLookup)

    let adoptedLookup = S.entry(id: "1", at: "t1",
      knobs: .init(promptLookupTokens: NativePromptLookupIterator.largestProposalTokens),
      decision: .init(verdict: .adopted, reason: .wonAB, gain: 0.2, noise: 0.01),
      current: Self.arm([100, 100, 100]), candidate: Self.arm([120, 120, 120]), frozen: Self.frozen)
    let second = EngineModelHost.nextUntriedSelfTuningCandidate(
      format: "mlx", supportsMTP: false, flint: false, callerProfile: caller, saved: saved, history: [adoptedLookup])
    #expect(second == .compiledGraphs, "layers compiledGraphs onto the adopted promptLookup setting")

    let rejectedGraphs = S.entry(id: "2", at: "t2",
      knobs: .init(compiledGraphs: true, promptLookupTokens: NativePromptLookupIterator.largestProposalTokens),
      decision: .init(verdict: .rejected, reason: .slower, gain: -0.05, noise: 0.01),
      current: Self.arm([120, 120, 120]), candidate: Self.arm([114, 114, 114]), frozen: Self.frozen)
    let third = EngineModelHost.nextUntriedSelfTuningCandidate(
      format: "mlx", supportsMTP: false, flint: false, callerProfile: caller, saved: saved,
      history: [adoptedLookup, rejectedGraphs])
    #expect(third == .mlock, "skips mtp and nativePath when unsupported and skips rejected compiledGraphs")

    // On GGUF, only mlock is eligible.
    let ggufPick = EngineModelHost.nextUntriedSelfTuningCandidate(
      format: "gguf", supportsMTP: false, flint: false, callerProfile: caller, saved: saved, history: [])
    #expect(ggufPick == .mlock)
  }

  @Test func automaticScheduleEnvironmentParsesAndDisablesCleanly() {
    #expect(S.autoIdleDelay(environment: [:]) == .seconds(45))
    #expect(S.autoIdleDelay(environment: ["ORVLET_ENGINE_AUTO_SELFTUNE_IDLE_SECONDS": "1.5"]) == .milliseconds(1_500))
    #expect(S.autoIdleDelay(environment: ["ORVLET_ENGINE_AUTO_SELFTUNE_IDLE_SECONDS": "0"]) == nil)
    #expect(S.autoIdleDelay(environment: ["ORVLET_ENGINE_AUTO_SELFTUNE_IDLE_SECONDS": "-5"]) == nil)

    #expect(S.autoCanaryInterval(environment: [:]) == .seconds(300))
    #expect(S.autoCanaryInterval(environment: ["ORVLET_ENGINE_AUTO_SELFTUNE_CANARY_SECONDS": "1"]) == .milliseconds(1_000))

    #expect(S.autoMinimumTurns(environment: [:]) == 2)
    #expect(S.autoMinimumTurns(environment: ["ORVLET_ENGINE_AUTO_SELFTUNE_MIN_TURNS": "3"]) == 3)
  }

  @Test func activeAdoptedFollowsStackAndRollbackPreservesLearnedResidencyPlan() {
    var residencyAdopted = S.entry(id: "r1", at: "t1", knobs: .init(),
      decision: .init(verdict: .adopted, reason: .wonAB, gain: 0.14, noise: 0.01),
      current: Self.arm([80, 80, 80]), candidate: Self.arm([91.2, 91.2, 91.2]), frozen: Self.frozen)
    residencyAdopted.learnedResidencyPlan = "plan-1234abcd"
    #expect(S.activeAdopted([residencyAdopted])?.id == "r1")
    #expect(S.activeAdopted([residencyAdopted])?.learnedResidencyPlan == "plan-1234abcd")

    let secondAdopted = S.entry(id: "k2", at: "t2", knobs: .init(promptLookupTokens: 8),
      decision: .init(verdict: .adopted, reason: .wonAB, gain: 0.25, noise: 0.01),
      current: Self.arm([91, 91, 91]), candidate: Self.arm([114, 114, 114]), frozen: Self.frozen)
    #expect(S.activeAdopted([residencyAdopted, secondAdopted])?.id == "k2")

    let secondRolledBack = S.rollback(of: secondAdopted, id: "rb2", at: "t3", canary: Self.arm([70, 70, 70]))
    #expect(S.activeAdopted([residencyAdopted, secondAdopted, secondRolledBack])?.id == "r1",
      "rolling back the top adoption restores the previous un-rolled-back adoption on the stack")

    let residencyRolledBack = S.rollback(of: residencyAdopted, id: "rb1", at: "t4", canary: Self.arm([60, 60, 60]))
    #expect(residencyRolledBack.learnedResidencyPlan == "plan-1234abcd",
      "rolling back a learned-residency adoption preserves learnedResidencyPlan for history rendering")
    #expect(S.activeAdopted([residencyAdopted, secondAdopted, secondRolledBack, residencyRolledBack]) == nil)
  }
}

