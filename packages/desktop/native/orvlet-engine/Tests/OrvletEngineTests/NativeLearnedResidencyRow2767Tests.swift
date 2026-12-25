// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

// Row 2767 (specs/self-learning-residency-row-2767.md): the pure part of learned residency. The
// profile, plan, store, session folds and registry arms, without weights or a GPU.

import Foundation
import MLX
import Testing
@testable import OrvletEngine

@Suite(.serialized) struct NativeLearnedResidencyRow2767Tests {
  private func temporaryDirectory() throws -> String {
    let url = FileManager.default.temporaryDirectory.appendingPathComponent("row2767-\(UUID().uuidString)", isDirectory: true)
    try FileManager.default.createDirectory(at: url, withIntermediateDirectories: true)
    return url.path
  }

  /// A profile with `sessions` sessions where layer 0 uses experts 0..<hot often and the rest once.
  private func profile(sessions: Int, decodeCalls: Int = 1_000) -> NativeLearnedResidency.Profile {
    var profile = NativeLearnedResidency.Profile()
    profile.sessions = sessions
    profile.decodeCalls = decodeCalls
    profile.uses = [
      0: [0: 90, 1: 80, 2: 70, 3: 60, 4: 50, 5: 1, 6: 1],
      1: [10: 95, 11: 5, 12: 4, 13: 3],
    ]
    profile.layerCalls = [0: 500, 1: 500]
    profile.layerMisses = [0: 40, 1: 30]
    return profile
  }

  @Test func planRanksPinsAcrossLayersByMeasuredReuse() throws {
    // Two layers of 8 experts in one pool of 12 slots: spare 4, pins 3 (75 %), hot 1.
    let groups = [NativeLearnedResidency.Group(layers: [0, 1], slots: 12, layerExperts: 8)]
    let plan = try #require(NativeLearnedResidency.plan(profile: profile(sessions: 2), groups: groups))
    #expect(plan.pins == [0: [0, 1], 1: [10]])
    #expect(plan.hot == [0: [2]])
    #expect(plan.pinnedExperts == 3)
    // Experts used once never enter either tier.
    #expect(plan.pins.values.flatMap { $0 }.contains(5) == false)
    // Deterministic: the same profile and pools give the same id.
    let again = try #require(NativeLearnedResidency.plan(profile: profile(sessions: 2), groups: groups))
    #expect(again == plan)
    #expect(plan.id.count == 16)
  }

  @Test func shortTracesGiveNoPlan() {
    let groups = [NativeLearnedResidency.Group(layers: [0, 1], slots: 12, layerExperts: 8)]
    #expect(NativeLearnedResidency.plan(profile: profile(sessions: 1), groups: groups) == nil)
    #expect(NativeLearnedResidency.plan(profile: profile(sessions: 3, decodeCalls: 10), groups: groups) == nil)
    // A pool with no spare slot beyond one layer cannot pin anything.
    let tight = [NativeLearnedResidency.Group(layers: [0, 1], slots: 8, layerExperts: 8)]
    #expect(NativeLearnedResidency.plan(profile: profile(sessions: 2), groups: tight) == nil)
  }

  @Test func readAheadDepthFollowsMeasuredPrecision() throws {
    var accurate = profile(sessions: 2)
    accurate.readAheadFetched = 1_000
    accurate.readAheadUsed = 900
    accurate.layerMisses = [0: 900, 1: 900]
    let groups = [NativeLearnedResidency.Group(layers: [0, 1], slots: 12, layerExperts: 8)]
    #expect(NativeLearnedResidency.plan(profile: accurate, groups: groups)?.prefetchDepth == 3)
    var noisy = accurate
    noisy.readAheadUsed = 300
    #expect(NativeLearnedResidency.plan(profile: noisy, groups: groups)?.prefetchDepth == 1)
  }

  @Test func prefixesNeedRepeatedRestores() throws {
    var profile = profile(sessions: 2, decodeCalls: 0)
    profile.prefixes = ["a.cache": .init(restores: 3, tokens: 4_000, lastUsed: "2026-11-09T10:00:00Z"),
                        "b.cache": .init(restores: 1, tokens: 9_000, lastUsed: "2026-11-09T11:00:00Z")]
    let plan = try #require(NativeLearnedResidency.plan(profile: profile, groups: []))
    #expect(plan.prefixFiles == ["a.cache"])
    #expect(plan.pinnedExperts == 0)
  }

  @Test func storeRoundTripsPrivatelyPerChipAndModel() throws {
    let directory = try temporaryDirectory()
    let store = NativeLearnedResidency.Store(stateDirectory: directory, chip: "Apple M5 Max")
    try store.save(profile(sessions: 2), identity: "model-a")
    #expect(store.load(identity: "model-a") == profile(sessions: 2))
    #expect(store.load(identity: "model-b") == nil)
    #expect(NativeLearnedResidency.Store(stateDirectory: directory, chip: "Apple M4").load(identity: "model-a") == nil)
    let attributes = try FileManager.default.attributesOfItem(atPath: store.url(identity: "model-a").path)
    #expect((attributes[.posixPermissions] as? NSNumber)?.intValue == 0o600)
    // Counts only: the file names no prompt text.
    let text = try String(contentsOf: store.url(identity: "model-a"), encoding: .utf8)
    #expect(!text.contains("prompt\":\""))
  }

  @Test func foldsAddOnlyNewCountsAndCountOneSessionPerLoad() throws {
    let directory = try temporaryDirectory()
    let store = NativeLearnedResidency.Store(stateDirectory: directory, chip: "test")
    let session = NativeLearnedResidency.Session(identity: "m", store: store)
    session.record(layer: 0, tokens: 1, experts: [1, 2], misses: 1)
    session.record(layer: 0, tokens: 7, experts: [1, 2, 3], misses: 3)
    let first = try #require(session.fold(readAheadFetched: 10, readAheadUsed: 6, bytesRead: 100, capacitySlots: 64, at: "t1"))
    #expect(first.sessions == 1)
    #expect(first.decodeCalls == 1)
    #expect(first.prefillCalls == 1)
    #expect(first.uses == [0: [1: 1, 2: 1]])
    #expect(first.readAheadFetched == 10)
    // A second fold of the same load adds only what is new and keeps one session.
    session.record(layer: 0, tokens: 1, experts: [2], misses: 0)
    let second = try #require(session.fold(readAheadFetched: 15, readAheadUsed: 9, bytesRead: 150, capacitySlots: 64, at: "t2"))
    #expect(second.sessions == 1)
    #expect(second.decodeCalls == 2)
    #expect(second.uses == [0: [1: 1, 2: 2]])
    #expect(second.readAheadFetched == 15)
    #expect(second.readAheadUsed == 9)
    #expect(second.bytesRead == 150)
    // Nothing new: the saved profile is unchanged.
    #expect(session.fold(readAheadFetched: 15, readAheadUsed: 9, bytesRead: 150, capacitySlots: 64, at: "t3") == second)
    // A new load is a new session.
    let next = NativeLearnedResidency.Session(identity: "m", store: store)
    next.record(layer: 1, tokens: 1, experts: [4], misses: 1)
    #expect(next.fold(readAheadFetched: 0, readAheadUsed: 0, bytesRead: 0, capacitySlots: 64, at: "t4")?.sessions == 2)
  }

  @Test func armsDecideWhetherThePlanApplies() throws {
    let directory = try temporaryDirectory()
    let store = NativeLearnedResidency.Store(stateDirectory: directory, chip: "test")
    var saved = profile(sessions: 2)
    try store.save(saved, identity: "m")
    let groups = [NativeLearnedResidency.Group(layers: [0, 1], slots: 12, layerExperts: 8)]
    // Not adopted: the automatic arm keeps the plain cache, the learned arm applies the candidate.
    #expect(NativeLearnedResidency.Session(identity: "m", store: store).plan(groups: groups) == nil)
    #expect(NativeLearnedResidency.Session(identity: "m", store: store, arm: .learned).plan(groups: groups) != nil)
    #expect(NativeLearnedResidency.Session(identity: "m", store: store, arm: .current).plan(groups: groups) == nil)
    saved.adoption = .init(verdict: .adopted, planID: "x", at: "t", reason: "gain", gainPercent: 8, noisePercent: 1,
      currentTokensPerSecond: 10, learnedTokensPerSecond: 10.8, currentMissesPerToken: 2, learnedMissesPerToken: 1,
      pinnedExperts: 3, decodeCallsAtDecision: 1_000)
    try store.save(saved, identity: "m")
    let adopted = NativeLearnedResidency.Session(identity: "m", store: store)
    #expect(adopted.plan(groups: groups) != nil)
    #expect(adopted.applied != nil)
    saved.adoption?.verdict = .rejected
    try store.save(saved, identity: "m")
    #expect(NativeLearnedResidency.Session(identity: "m", store: store).plan(groups: groups) == nil)
  }

  @Test func abArmLoadsNeverTeachThePlanTheyTest() throws {
    let directory = try temporaryDirectory()
    let registry = NativeLearnedResidency.Registry()
    registry.configure(stateDirectory: directory, chip: "test")
    registry.setArm(.learned)
    let armSession = try #require(registry.begin(identity: "m"))
    armSession.record(layer: 0, tokens: 1, experts: [1], misses: 1)
    #expect(armSession.fold(readAheadFetched: 0, readAheadUsed: 0, bytesRead: 0, capacitySlots: 8, at: "t") == nil)
    #expect(registry.profileStore?.load(identity: "m") == nil)
    registry.setArm(.automatic)
    let session = try #require(registry.begin(identity: "m"))
    registry.notePrefix(identity: "m", file: "abc.cache", tokens: 512)
    registry.notePrefix(identity: "m", file: "../escape", tokens: 512)
    let saved = try #require(session.fold(readAheadFetched: 0, readAheadUsed: 0, bytesRead: 0, capacitySlots: 8, at: "t"))
    #expect(saved.prefixes.keys.sorted() == ["abc.cache"])
    registry.end(session)
    #expect(registry.session(identity: "m") == nil)
    // Without a state folder nothing is recorded.
    let off = NativeLearnedResidency.Registry()
    off.configure(stateDirectory: nil, chip: "test")
    #expect(off.begin(identity: "m") == nil)
  }

  @Test func gemma4StreamedStoreRecordsPrewarmsAndPreservesPinsAcrossPrefillStaging() throws {
    MetalLibraryAnchor.register
    let stateDir = try temporaryDirectory()
    defer { try? FileManager.default.removeItem(atPath: stateDir) }
    let packDir = try NativeGemma4ExpertStreamingRow1975Tests.directory()
    defer { try? FileManager.default.removeItem(at: packDir) }
    let resident = try NativeGemma4ExpertStreamingRow1975Tests.pack(at: packDir)

    let residencyStore = NativeLearnedResidency.Store(stateDirectory: stateDir, chip: "test")
    // 2 layers x 40 experts; pool of 52 slots -> spare = 12, pinBudget = 9, hot = 3.
    let hotLayer0: [UInt32] = [0, 1, 2, 3, 4, 5, 6, 7]
    let hotLayer1: [UInt32] = [10, 11, 12, 13, 14, 15, 16, 17]
    let token = MLXArray.ones([1, 1, 1, NativeGemma4ExpertStreamingRow1975Tests.width])

    for _ in 0..<2 {
      let session = NativeLearnedResidency.Session(identity: "gemma4-pack", store: residencyStore)
      let store = try NativeGemma4ExpertStore(directory: packDir, initialSlots: 52)
      store.attach(learned: session)
      store.allocatePool()
      let streamed = (0..<2).map { layer in
        (0..<3).map { NativeGemma4StreamedSwitchLinear(store: store, layer: layer, projection: $0, groupSize: 64, bits: 4) }
      }
      for _ in 0..<80 {
        for proj in 0..<3 {
          let out0 = streamed[0][proj](token, MLXArray(hotLayer0).reshaped(1, 8))
          let out1 = streamed[1][proj](token, MLXArray(hotLayer1).reshaped(1, 8))
          eval(out0, out1)
        }
      }
      let stats = store.statistics()
      _ = try #require(session.fold(readAheadFetched: Int(stats.prefetchedExperts ?? 0),
        readAheadUsed: Int(stats.prefetchHits ?? 0), bytesRead: stats.readBytes, capacitySlots: store.slotCount, at: "t"))
    }

    var profile = try #require(residencyStore.load(identity: "gemma4-pack"))
    #expect(profile.sessions == 2)
    #expect(profile.decodeCalls == 320)
    profile.adoption = .init(verdict: .adopted, planID: "p", at: "t", reason: "wonAB", gainPercent: 15, noisePercent: 1,
      currentTokensPerSecond: 20, learnedTokensPerSecond: 23, currentMissesPerToken: 4, learnedMissesPerToken: 1,
      pinnedExperts: 9, decodeCallsAtDecision: profile.decodeCalls)
    try residencyStore.save(profile, identity: "gemma4-pack")

    // Load with adopted plan and full prewarm allowance: 9 pinned experts pre-warmed into high slots 43..<52.
    let adoptedSession = NativeLearnedResidency.Session(identity: "gemma4-pack", store: residencyStore, arm: .automatic)
    let adoptedStore = try NativeGemma4ExpertStore(directory: packDir, initialSlots: 52)
    adoptedStore.attach(learned: adoptedSession)
    adoptedStore.allocatePool()
    let afterPrewarm = adoptedStore.statistics()
    #expect(afterPrewarm.pinnedExperts == 9)
    #expect((afterPrewarm.prewarmedExperts ?? 0) > 0)
    #expect(adoptedStore.unpinnedSlotCount == 52 - (afterPrewarm.pinnedExperts ?? 0))

    let streamedAdopted = (0..<2).map { layer in
      (0..<3).map { NativeGemma4StreamedSwitchLinear(store: adoptedStore, layer: layer, projection: $0, groupSize: 64, bits: 4) }
    }
    // Run a sorted prefill sweep across all 40 experts: must stage in unpinned slots without evicting pinned high slots.
    let prefillIds = MLXArray((0..<160).map { UInt32($0 * 40 / 160) })
    let prefillRows = MLXArray.ones([160, 1, NativeGemma4ExpertStreamingRow1975Tests.width])
    for layer in 0..<2 {
      for proj in 0..<3 {
        let want = resident[layer][proj](prefillRows, prefillIds, sortedIndices: true)
        let got = streamedAdopted[layer][proj](prefillRows, prefillIds, sortedIndices: true)
        eval(want, got)
        #expect(MLX.arrayEqual(want, got).item(Bool.self))
      }
    }
    #expect(adoptedStore.statistics().pinnedExperts == 9)

    // Pinned experts remain resident after the prefill sweep and produce bit-identical decode outputs.
    let missesBeforeDecode = adoptedStore.statistics().misses
    for proj in 0..<3 {
      let want = resident[0][proj](token, MLXArray(hotLayer0).reshaped(1, 8))
      let got = streamedAdopted[0][proj](token, MLXArray(hotLayer0).reshaped(1, 8))
      eval(want, got)
      #expect(MLX.arrayEqual(want, got).item(Bool.self))
    }
    let missesAfterDecode = adoptedStore.statistics().misses
    // Without pins all 8 experts x 3 projections = 24 reads would miss after prefill staging wiped slots 0..<40.
    #expect(missesAfterDecode - missesBeforeDecode < 24)
  }

  @Test func residentColdPrefixSessionFoldsAndBuildsPrewarmPlanWithoutExpertPools() throws {
    let stateDir = FileManager.default.temporaryDirectory
      .appendingPathComponent("orvlet-2767-resident-prefix-\(UUID().uuidString)", isDirectory: true).path
    defer { try? FileManager.default.removeItem(atPath: stateDir) }
    let store = NativeLearnedResidency.Store(stateDirectory: stateDir, chip: "test")
    for idx in 0..<2 {
      let session = NativeLearnedResidency.Session(identity: "resident-dense", store: store)
      session.notePrompt(tokens: 330)
      session.notePrefix(file: "digest_cold_a.safetensors", tokens: 320, at: "2026-11-15T0\(idx):00:00Z")
      _ = try #require(session.fold(readAheadFetched: 0, readAheadUsed: 0, bytesRead: 0, capacitySlots: 0, at: "2026-11-15T0\(idx):01:00Z"))
    }
    let profile = try #require(store.load(identity: "resident-dense"))
    #expect(profile.sessions == 2)
    #expect(profile.decodeCalls == 0)
    #expect(profile.prefixes["digest_cold_a.safetensors"]?.restores == 2)
    let plan = try #require(NativeLearnedResidency.plan(profile: profile, groups: []))
    #expect(plan.pinnedExperts == 0)
    #expect(plan.prefixFiles == ["digest_cold_a.safetensors"])
  }

  @Test func suppressRecordingSkipsInternalVerificationAndCanaryProbes() {
    let stateDir = FileManager.default.temporaryDirectory
      .appendingPathComponent("orvlet-2767-suppress-\(UUID().uuidString)", isDirectory: true).path
    defer { try? FileManager.default.removeItem(atPath: stateDir) }
    let store = NativeLearnedResidency.Store(stateDirectory: stateDir, chip: "test")
    let session = NativeLearnedResidency.Session(identity: "gemma4", store: store)
    NativeLearnedResidency.$suppressRecording.withValue(true) {
      session.record(layer: 0, tokens: 1, experts: [3, 7], misses: 2)
      session.notePrompt(tokens: 512)
      session.notePrefix(file: "probe_digest.safetensors", tokens: 128, at: "2026-11-16T00:00:00Z")
    }
    #expect(session.snapshot == NativeLearnedResidency.SessionCounts())
    _ = session.fold(readAheadFetched: 0, readAheadUsed: 0, bytesRead: 0, capacitySlots: 512, at: "2026-11-16T00:01:00Z")
    #expect(store.load(identity: "gemma4") == nil)
  }
}
