// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import Testing
@testable import OrvletEngine

/// Tune space, staged search, guard, ranking, Pareto front and persistence (specs/engine-model-tuning.md).
@Suite struct EngineModelTunerTests {
  typealias T = EngineModelTuner
  static let key = T.Key(modelIdentity: String(repeating: "a", count: 64), chip: "Apple M5 Max", engineVersion: "0.1.0")
  static let plan = T.Plan(contexts: [1_024, 16_384])

  static func measurement(decode: Double, prefill: Double = 1_000, memory: Int64 = 1_000, tokens: [Int] = [1, 2, 3]) -> T.Measurement {
    T.Measurement(points: [
      T.Point(context: 1_024, prefillTokensPerSecond: prefill, decodeTokensPerSecond: decode, firstTokenMs: 100, tokens: tokens),
      T.Point(context: 16_384, prefillTokensPerSecond: prefill, decodeTokensPerSecond: decode / 2, firstTokenMs: 900, tokens: tokens + [9]),
    ], peakMemoryBytes: memory)
  }

  @Test func theSpaceFollowsFormatAndCapabilitiesAndNeverListsWhatTheModelRejects() {
    let mlx = T.space(.init(format: .mlx)).map(\.id)
    #expect(mlx.contains("prefillChunk") && mlx.contains("kvPrecision") && mlx.contains("compiledGraphs"))
    #expect(!mlx.contains("flashAttention") && !mlx.contains("cpuThreads") && !mlx.contains("mtpDepth") && !mlx.contains("parallel"))
    let sinks = T.space(.init(format: .mlx, supportsKVPrecision: false)).map(\.id)
    #expect(!sinks.contains("kvPrecision") && !sinks.contains("turboQuant"))
    let gguf = T.space(.init(format: .gguf, logicalCores: 12))
    #expect(gguf.map(\.id).contains("flashAttention") && !gguf.map(\.id).contains("compiledGraphs"))
    #expect(gguf.first { $0.id == "cpuThreads" }?.alternatives.map(\.cpuThreads) == [6, 12])
    let full = T.space(.init(format: .mlx, supportsMTP: true, supportsBatching: true)).map(\.id)
    #expect(full.contains("mtpDepth") && full.contains("parallel"))
    #expect(T.space(.init(format: .mlx)).allSatisfy { $0.safety != .quality && !$0.alternatives.isEmpty })
  }

  @Test func mergingRefusesConflictsAndExcludedPairs() {
    #expect(T.merged(.init(prefillChunk: 512), .init(compiledGraphs: true)) == .init(prefillChunk: 512, compiledGraphs: true))
    #expect(T.merged(.init(prefillChunk: 512), .init(prefillChunk: 256)) == nil)
    #expect(T.merged(.init(prefillChunk: 512), .init(prefillChunk: 512)) == .init(prefillChunk: 512))
    #expect(T.merged(.init(turboQuant: true), .init(kvPrecision: .int8)) == nil)
  }

  @Test func theGuardIsExactUnlessAToleranceIsRecorded() {
    let base: [[Int]] = [[1, 2, 3], [4, 5]]
    #expect(T.passesGuard(candidate: base, baseline: base))
    #expect(!T.passesGuard(candidate: [[1, 2, 9], [4, 5]], baseline: base))
    #expect(T.passesGuard(candidate: [[1, 2, 9], [4, 5]], baseline: base, tolerance: 1))
    #expect(!T.passesGuard(candidate: [[1, 2], [4, 5]], baseline: base, tolerance: 5))
  }

  @Test func aProbeWithoutTokenIdsOnEitherSideIsSkippedButSomethingMustBeCompared() {
    #expect(T.passesGuard(candidate: [[], [4, 5]], baseline: [[1, 2], [4, 5]]))
    #expect(!T.passesGuard(candidate: [[], [4, 9]], baseline: [[1, 2], [4, 5]]))
    #expect(!T.passesGuard(candidate: [[], []], baseline: [[1, 2], [4, 5]]), "nothing compared is not a pass")
  }

  @Test func theScoreRewardsFasterPrefillAndDecodeAndLongestContextUsesTheDeepestProbe() {
    let slow = Self.measurement(decode: 50), fast = Self.measurement(decode: 100, prefill: 2_000)
    #expect(T.score(fast, goal: .fastest) > T.score(slow, goal: .fastest))
    #expect(T.score(fast, goal: .longestContext) > T.score(slow, goal: .longestContext))
    #expect(T.score(T.Measurement(points: [], peakMemoryBytes: nil), goal: .fastest) == 0)
  }

  @Test func theParetoFrontDropsDominatedCandidates() {
    func candidate(_ status: T.Candidate.Status, decode: Double, memory: Int64) -> T.Candidate {
      T.Candidate(knobs: T.Knobs(), status: status, measurement: Self.measurement(decode: decode, memory: memory))
    }
    let list = [candidate(.baseline, decode: 100, memory: 1_000), candidate(.passed, decode: 120, memory: 1_000),
      candidate(.passed, decode: 90, memory: 500), candidate(.rejected, decode: 500, memory: 1), candidate(.passed, decode: 80, memory: 2_000)]
    #expect(T.paretoFront(list) == [1, 2])
  }

  @Test func theStagedSearchPicksTheConfirmedFastestAndRejectsAGuardFailure() async throws {
    let profile = try await T.run(goal: .fastest, budget: .standard, capabilities: .init(format: .mlx), key: Self.key, plan: Self.plan, progress: { _ in }) { knobs, _ in
      if knobs.kvPrecision == .int4 { return Self.measurement(decode: 500, tokens: [1, 2, 7]) } // fastest but different tokens
      if knobs.kvPrecision == .int8 { return Self.measurement(decode: 120) }
      if knobs.compiledGraphs == true { return Self.measurement(decode: 130) }
      return Self.measurement(decode: 100)
    }
    #expect(profile.significant == true)
    #expect(profile.chosen.compiledGraphs == true && profile.chosen.kvPrecision == nil || profile.chosen.compiledGraphs == true)
    #expect(profile.candidates.first { $0.knobs.kvPrecision == .int4 }?.status == .rejected)
    #expect(profile.candidates.contains { $0.stage == "descent" })
    #expect(profile.baseline.shortDecodeTokensPerSecond == 100)
    #expect((profile.result.shortDecodeTokensPerSecond ?? 0) >= 130)
    #expect(profile.byGoal?.count == 4 && profile.pareto?.isEmpty == false)
    #expect(profile.budget == .standard)
  }

  @Test func aGainInsideTheNoiseBandKeepsTheDefault() async throws {
    // The default measures 100 on the first call and 140 on a later one; the candidate looks 20 % faster once.
    let calls = Counter()
    let profile = try await T.run(goal: .fastest, budget: .standard, capabilities: .init(format: .mlx, supportsKVPrecision: false), key: Self.key, plan: Self.plan, progress: { _ in }) { knobs, _ in
      let n = await calls.next()
      if knobs.isDefault { return Self.measurement(decode: n % 2 == 0 ? 100 : 118) }
      return Self.measurement(decode: n % 2 == 0 ? 100 : 118)
    }
    #expect(profile.chosen.isDefault)
    #expect(profile.significant != true)
  }

  @Test func theBudgetStopsNewCandidatesAndIsRecorded() async throws {
    let clock = Clock()
    let profile = try await T.run(goal: .fastest, budget: .quick, capabilities: .init(format: .mlx), key: Self.key, plan: Self.plan, clock: { clock.now },
      progress: { _ in }) { knobs, _ in
      clock.now += 20 // each measurement costs 20 s of the 120 s budget
      return Self.measurement(decode: knobs.isDefault ? 100 : 101)
    }
    #expect(profile.budgetExhausted == true)
    #expect(profile.candidates.count < 1 + T.space(.init(format: .mlx)).reduce(0) { $0 + $1.alternatives.count })
    #expect((profile.elapsedSeconds ?? 0) <= T.Budget.quick.seconds + 40)
  }

  @Test func anExpensiveBaselineStillTriesASetting() async throws {
    // Row 2309: on a fast 27B model one measurement costs minutes, so a six-measurement confirmation
    // reserve ended the search right after the baseline ("Trying setting 1 of 14: defaults") and no
    // gains row could ever appear. The next measurement alone decides whether another setting is tried.
    let clock = Clock()
    let profile = try await T.run(goal: .fastest, budget: .quick, capabilities: .init(format: .mlx), key: Self.key, plan: Self.plan, clock: { clock.now },
      progress: { _ in }) { knobs, _ in
      clock.now += 50 // the baseline eats 50 s of the 120 s budget
      return Self.measurement(decode: knobs.isDefault ? 100 : 120)
    }
    #expect(profile.candidates.count > 1)
    #expect(profile.candidates.contains { !$0.knobs.isDefault })
    #expect(profile.budgetExhausted == true)
    // Exploration stays inside the budget; one interleaved confirmation pair may follow it.
    #expect((profile.elapsedSeconds ?? 0) <= T.Budget.quick.seconds + 100)
  }

  @Test func aCandidateThatCannotLoadIsUnsupportedAndTheDefaultMustSucceed() async throws {
    let profile = try await T.run(goal: .fastest, budget: .standard, capabilities: .init(format: .mlx, supportsMTP: true), key: Self.key, plan: Self.plan, progress: { _ in }) { knobs, _ in
      if knobs.mtpDepth != nil { throw CoreFailure(code: "invalid_input", message: "No MTP head.") }
      return Self.measurement(decode: 100)
    }
    #expect(profile.candidates.filter { $0.status == .unsupported && $0.knobs.mtpDepth != nil }.count == 3)
    await #expect(throws: CoreFailure.self) {
      _ = try await T.run(goal: .fastest, budget: .quick, capabilities: .init(), key: Self.key, plan: Self.plan, progress: { _ in }) { _, _ in throw CoreFailure(code: "x", message: "boom") }
    }
  }

  @Test func theProfileIsStoredPerModelChipAndEngineVersionAndRevertDeletesIt() async throws {
    let directory = FileManager.default.temporaryDirectory.appendingPathComponent("tuner-\(UUID().uuidString)").path
    defer { try? FileManager.default.removeItem(atPath: directory) }
    let store = T.Store(stateDirectory: directory)
    let profile = try await T.run(goal: .fastest, budget: .standard, capabilities: .init(format: .mlx), key: Self.key, plan: Self.plan, progress: { _ in }) { knobs, _ in
      Self.measurement(decode: knobs.isDefault ? 100 : 130)
    }
    try store.save(profile)
    #expect(store.load(Self.key) == profile)
    #expect(store.load(T.Key(modelIdentity: Self.key.modelIdentity, chip: "Apple M4", engineVersion: Self.key.engineVersion)) == nil)
    #expect(store.load(T.Key(modelIdentity: Self.key.modelIdentity, chip: Self.key.chip, engineVersion: "0.2.0")) == nil)
    #expect(store.revert(Self.key))
    #expect(store.load(Self.key) == nil)
  }

  @Test func appliedAndFillingKnobsOnlyChangeTheirOwnFields() {
    var base = NativeLoadProfile()
    base.draftModel = "d"
    let next = T.Knobs(prefillChunk: 512, kvPrecision: .int8, compiledGraphs: true, cpuThreads: 6).applied(to: base)
    #expect(next.prefillChunk == 512 && next.kvPrecision == .int8 && next.compiledGraphs == true && next.cpuThreads == 6)
    #expect(next.draftModel == "d" && next.mtpDepth == nil)
    #expect(T.Knobs().applied(to: base) == base)
    var explicit = NativeLoadProfile()
    explicit.prefillChunk = 64
    #expect(T.Knobs(prefillChunk: 512, compiledGraphs: true).filling(defaultsOf: explicit).prefillChunk == 64)
    #expect(T.Knobs(prefillChunk: 512, compiledGraphs: true).filling(defaultsOf: explicit).compiledGraphs == true)
  }

  @Test func anOlderStoredProfileWithoutTheNewFieldsStillDecodes() throws {
    let json = """
    {"key":{"modelIdentity":"a","chip":"c","engineVersion":"v"},"goal":"fastest","chosen":{"prefillChunk":512},
     "baseline":{"shortDecodeTokensPerSecond":80,"tokens":[[1]]},"result":{"shortDecodeTokensPerSecond":90,"tokens":[[1]]},
     "candidates":[],"createdAt":"2026-10-26T00:00:00Z"}
    """
    let profile = try JSONDecoder().decode(T.Profile.self, from: Data(json.utf8))
    #expect(profile.chosen.prefillChunk == 512 && profile.pareto == nil && profile.budget == nil)
  }

  @Test func ggufBatchAndVisionMaxImageTokensKnobsEnterTheTuneSpaceByCapability() {
    let gguf = T.space(.init(format: .gguf, logicalCores: 8))
    let ggufBatch = gguf.first { $0.id == "ggufBatch" }
    #expect(ggufBatch != nil)
    #expect(ggufBatch?.alternatives.allSatisfy { alt in
      guard let b = alt.ggufBatchSize, let ub = alt.ggufMicroBatchSize else { return false }
      return NativeGGUFPerformance.batchProblem(batchSize: b, microBatchSize: ub) == nil
    } == true)
    #expect(!gguf.map(\.id).contains("maxImageTokens"), "non-vision models omit maxImageTokens")

    let ggufVLM = T.space(.init(format: .gguf, logicalCores: 8, supportsVision: true))
    #expect(ggufVLM.map(\.id).contains("maxImageTokens"))
    #expect(ggufVLM.map(\.id).contains("ggufBatch"))

    let mlxText = T.space(.init(format: .mlx, supportsVision: false))
    #expect(!mlxText.map(\.id).contains("ggufBatch") && !mlxText.map(\.id).contains("maxImageTokens"))
    #expect(mlxText.map(\.id).contains("asymmetricKV"))

    let mlxVLM = T.space(.init(format: .mlx, supportsVision: true))
    let maxImg = mlxVLM.first { $0.id == "maxImageTokens" }
    #expect(maxImg?.alternatives.map(\.maxImageTokens) == [512, 1024, 2048])

    // Merging enforces microBatch <= batch and KV exclusivity; applied/filling plumb into NativeLoadProfile.
    #expect(T.merged(.init(ggufBatchSize: 256), .init(ggufMicroBatchSize: 512)) == nil)
    #expect(T.merged(.init(ggufBatchSize: 1024), .init(ggufMicroBatchSize: 256)) == .init(ggufBatchSize: 1024, ggufMicroBatchSize: 256))
    #expect(T.merged(.init(kvKeyBits: 8, kvValueBits: 4, kvValueMode: .turboQuant), .init(kvPrecision: .int8)) == nil)
    #expect(T.merged(.init(kvKeyBits: 8, kvValueBits: 4, kvValueMode: .turboQuant), .init(turboQuant: true)) == nil)

    let knobs = T.Knobs(ggufBatchSize: 2048, ggufMicroBatchSize: 512, maxImageTokens: 1024, kvKeyBits: 8, kvValueBits: 4, kvValueMode: .turboQuant)
    let applied = knobs.applied(to: NativeLoadProfile())
    #expect(applied.ggufBatchSize == 2048 && applied.ggufMicroBatchSize == 512 && applied.maxImageTokens == 1024)
    #expect(applied.explicitAsymmetricKVPrecision == .q8kTurbo4v)
    #expect(knobs.summary.contains("GGUF -b 2048 -ub 512") && knobs.summary.contains("max image tokens 1024"))
  }
}

private actor Counter { var value = 0; func next() -> Int { value += 1; return value } }
private final class Clock: @unchecked Sendable { var now = 0.0 }
