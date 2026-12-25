// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import Testing
@testable import OrvletEngine

/// A real tuning pass on one local model (row 2303). Opt-in, never downloads: `ORVLET_ENGINE_TEST_TUNE_FOLDER` is
/// a read-only model folder; `ORVLET_ENGINE_TEST_TUNE_GOAL` picks the goal (default fastest).
@Suite(.serialized) struct EngineModelTunerRealModelTests {
  init() { MetalLibraryAnchor.register }

  @Test func aRealModelIsTunedSavedAppliedAndReverted() async throws {
    guard let folder = ProcessInfo.processInfo.environment["ORVLET_ENGINE_TEST_TUNE_FOLDER"] else { print("skipped: set ORVLET_ENGINE_TEST_TUNE_FOLDER"); return }
    let goal = ProcessInfo.processInfo.environment["ORVLET_ENGINE_TEST_TUNE_GOAL"] ?? "fastest"
    let contextTokens = Int(ProcessInfo.processInfo.environment["ORVLET_ENGINE_TEST_TUNE_CONTEXT"] ?? "") ?? 20_480
    let state = FileManager.default.temporaryDirectory.appendingPathComponent("tune-state-\(UUID().uuidString)")
    defer { try? FileManager.default.removeItem(at: state) }
    var options = EngineOptions()
    options.home = "/nonexistent"
    options.stateDirectory = state.path
    options.libraryFolders = [EngineLibraryFolder(id: "tune", path: folder)]
      + (ProcessInfo.processInfo.environment["ORVLET_ENGINE_TEST_TUNE_EXTRA_FOLDERS"] ?? "").split(separator: ",").enumerated().map { EngineLibraryFolder(id: "extra\($0.offset)", path: String($0.element)) }
    let host = EngineModelHost(governor: EngineGovernor(observeSystem: false), options: options)
    let entry = try #require(await host.models(refresh: true).first {
      URL(fileURLWithPath: $0.path).resolvingSymlinksInPath().path == URL(fileURLWithPath: folder).resolvingSymlinksInPath().path
    })
    _ = try await host.load(entry.id, profile: NativeLoadProfile(context: .tokens(contextTokens)))
    let budget = ProcessInfo.processInfo.environment["ORVLET_ENGINE_TEST_TUNE_BUDGET"] ?? "quick"
    _ = try await host.startModelTuning(model: entry.id, goal: goal, budget: budget)
    var last = -1
    let deadline = ContinuousClock.now + .seconds(60 * 60)
    while await host.modelTuning.phase == .running, ContinuousClock.now < deadline {
      let progress = await host.modelTuning
      if progress.index != last { last = progress.index; print("TUNE progress \(progress.index + 1)/\(progress.total) \(progress.current ?? "")") }
      try await Task.sleep(for: .seconds(2))
    }
    let done = await host.modelTuning
    #expect(done.phase == .done, "\(done.error ?? "")")
    let profile = try #require(done.profile)
    func fmt(_ v: Double?) -> String { v.map { String(format: "%.1f", $0) } ?? "-" }
    print("TUNE significant \(String(describing: profile.significant)) noise \(fmt((profile.noiseBand ?? 0) * 100))% exhausted \(String(describing: profile.budgetExhausted)) elapsed \(fmt(profile.elapsedSeconds)) s pareto \(profile.pareto ?? []) byGoal \(profile.byGoal?.mapValues(\.summary) ?? [:])")
    print("TUNE model \(entry.id) goal \(goal) chosen: \(profile.chosen.summary)")
    for c in profile.candidates {
      let m = c.measurement
      let points = (m?.points ?? []).map { "\($0.context / 1024)K prefill \(fmt($0.prefillTokensPerSecond)) decode \(fmt($0.decodeTokensPerSecond)) ttft \(fmt($0.firstTokenMs)) ms" }.joined(separator: "; ")
      print("TUNE \(c.status.rawValue) [\(c.stage ?? "-")] \(c.knobs.summary): \(points) edit \(fmt(m?.editDecodeTokensPerSecond)) chat \(fmt(m?.chatDecodeTokensPerSecond)) tok/s peak \(m?.peakMemoryBytes.map { String($0 / 1_048_576) } ?? "-") MiB \(c.reason ?? "")")
    }
    #expect(profile.candidates.first?.status == .baseline)
    #expect(profile.candidates.filter { $0.status == .passed }.allSatisfy { EngineModelTuner.passesGuard(candidate: $0.measurement!.tokens, baseline: profile.baseline.tokens) })
    // The saved profile is returned and applied by the next load that leaves the settings at their defaults.
    let result = try await host.modelTuningResult(model: entry.id)
    #expect(result.profile == profile)
    _ = try await host.load(entry.id, profile: NativeLoadProfile(context: .tokens(contextTokens)))
    let applied = await host.slots[entry.id]?.profile
    #expect(applied?.prefillChunk == profile.chosen.prefillChunk)
    #expect(applied?.kvPrecision == (profile.chosen.kvPrecision ?? .float16))
    #expect(applied?.compiledGraphs == profile.chosen.compiledGraphs)
    print("TUNE applied at load: prefillChunk \(String(describing: applied?.prefillChunk)) kv \(String(describing: applied?.kvPrecision.rawValue))")
    #expect(try await host.revertModelTuning(model: entry.id)["reverted"] == true)
    #expect(try await host.modelTuningResult(model: entry.id).profile == nil)
  }
}
