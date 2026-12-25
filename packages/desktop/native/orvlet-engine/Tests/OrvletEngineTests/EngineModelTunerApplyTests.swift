// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

@testable import OrvletEngine
import Foundation
import Testing

@Suite struct EngineModelTunerApplyTests {
  typealias T = EngineModelTuner

  /// A real staged search over fake measurements, so the profile has the shape the engine saves.
  static func profile(key: T.Key = EngineModelTunerTests.key) async throws -> T.Profile {
    var profile = try await T.run(goal: .fastest, budget: .standard, capabilities: .init(format: .mlx), key: key, plan: EngineModelTunerTests.plan, progress: { _ in }) { knobs, _ in
      EngineModelTunerTests.measurement(decode: knobs.isDefault ? 100 : 130)
    }
    profile.modelID = "library/mlx/m"
    profile.osVersion = "macOS 26.0"
    return profile
  }

  @Test func applyingAnotherGoalSwitchesToItsMeasuredPickAndNeverToAnUnmeasuredOne() async throws {
    let saved = try await Self.profile()
    let balancedPick = try #require(saved.byGoal?["balanced"])
    let applied = try T.applying(goal: .balanced, to: saved)
    #expect(applied.goal == .balanced)
    #expect(applied.chosen == balancedPick)
    #expect(applied.candidates == saved.candidates)

    var tampered = saved
    tampered.byGoal?["bestQuality"] = T.Knobs(prefillChunk: 7)
    #expect(throws: T.ApplyFailure.pickNotMeasured) { try T.applying(goal: .bestQuality, to: tampered) }
    var missing = saved
    missing.byGoal = nil
    #expect(throws: T.ApplyFailure.noPickForGoal("fastest")) { try T.applying(goal: .fastest, to: missing) }
  }

  @Test func staleReasonsNameTheEngineModelAndMacOSChanges() async throws {
    let saved = try await Self.profile()
    let key = EngineModelTunerTests.key
    #expect(T.staleReasons(of: saved, key: key, osVersion: "macOS 26.0").isEmpty)
    #expect(T.staleReasons(of: saved, key: T.Key(modelIdentity: key.modelIdentity, chip: key.chip, engineVersion: "0.2.0"), osVersion: "macOS 26.0") == ["The Orvlet Engine was updated."])
    #expect(T.staleReasons(of: saved, key: T.Key(modelIdentity: String(repeating: "b", count: 64), chip: key.chip, engineVersion: key.engineVersion), osVersion: "macOS 26.0") == ["The model files changed."])
    #expect(T.staleReasons(of: saved, key: key, osVersion: "macOS 26.1") == ["macOS was updated."])
    var untagged = saved
    untagged.osVersion = nil
    #expect(T.staleReasons(of: untagged, key: key, osVersion: "macOS 99").isEmpty, "a profile saved before macOS was recorded is not called stale for it")
  }

  @Test func theStoreFindsTheNewestProfileForTheSameModelWhoseKeyChanged() async throws {
    let directory = FileManager.default.temporaryDirectory.appendingPathComponent("tuner-apply-\(UUID().uuidString)").path
    defer { try? FileManager.default.removeItem(atPath: directory) }
    let store = T.Store(stateDirectory: directory)
    let oldKey = T.Key(modelIdentity: EngineModelTunerTests.key.modelIdentity, chip: EngineModelTunerTests.key.chip, engineVersion: "0.0.9")
    try store.save(try await Self.profile(key: oldKey))
    let current = T.Key(modelIdentity: oldKey.modelIdentity, chip: oldKey.chip, engineVersion: "0.1.0")
    #expect(store.load(current) == nil, "a profile from another engine version is not applied at load")
    let stale = try #require(store.loadStale(modelID: "library/mlx/m", chip: current.chip, current: current, osVersion: "macOS 26.0"))
    #expect(stale.stale == true)
    #expect(stale.staleReasons == ["The Orvlet Engine was updated."])
    #expect(store.loadStale(modelID: "library/mlx/other", chip: current.chip, current: current, osVersion: "macOS 26.0") == nil)
    #expect(store.loadStale(modelID: "library/mlx/m", chip: "Apple M4", current: current, osVersion: "macOS 26.0") == nil)
    try store.save(try await Self.profile(key: current))
    #expect(store.loadStale(modelID: "library/mlx/m", chip: current.chip, current: current, osVersion: "macOS 26.0")?.key == oldKey, "the current profile is never its own stale copy")
  }

  @Test func aProfileSavedBeforeTheStaleFieldsExistStillDecodes() throws {
    let old = #"{"key":{"modelIdentity":"a","chip":"c","engineVersion":"0.1.0"},"goal":"fastest","chosen":{},"baseline":{"tokens":[]},"result":{"tokens":[]},"candidates":[],"createdAt":"2026-10-26T00:00:00Z"}"#
    let profile = try JSONDecoder().decode(T.Profile.self, from: Data(old.utf8))
    #expect(profile.modelID == nil && profile.osVersion == nil && profile.stale == nil && profile.staleReasons == nil)
  }
}
