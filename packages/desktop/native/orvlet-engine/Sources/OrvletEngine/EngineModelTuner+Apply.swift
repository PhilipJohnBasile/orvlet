// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Tuner v2 (specs/engine-model-tuning.md, "Apply and stale detection"): switch a saved profile to another goal's
// measured pick, and tell when a saved profile no longer matches this engine version, the model's files or macOS.
import Foundation

extension EngineModelTuner {
  enum ApplyFailure: Error, Equatable {
    case noPickForGoal(String)
    case pickNotMeasured
  }

  /// The profile with another goal's pick chosen. The pick must be the default or a candidate that passed the
  /// guard, so applying can never select a setting that changed the output; its measurement becomes the result.
  static func applying(goal: Goal, to profile: Profile) throws -> Profile {
    guard let knobs = profile.byGoal?[goal.rawValue] else { throw ApplyFailure.noPickForGoal(goal.rawValue) }
    guard let match = profile.candidates.first(where: { ($0.status == .passed || $0.status == .baseline) && $0.knobs == knobs && $0.measurement != nil }),
      let measurement = match.measurement else { throw ApplyFailure.pickNotMeasured }
    var out = profile
    out.goal = goal
    out.chosen = knobs
    out.result = measurement
    return out
  }

  /// Why a profile read for `key` is out of date; empty when it still matches.
  static func staleReasons(of profile: Profile, key: Key, osVersion: String) -> [String] {
    var reasons: [String] = []
    if profile.key.engineVersion != key.engineVersion { reasons.append("The Orvlet Engine was updated.") }
    if profile.key.modelIdentity != key.modelIdentity { reasons.append("The model files changed.") }
    if let tuned = profile.osVersion, tuned != osVersion { reasons.append("macOS was updated.") }
    return reasons
  }

  static var currentOSVersion: String { ProcessInfo.processInfo.operatingSystemVersionString }
}

extension EngineModelTuner.Store {
  /// The newest saved profile for this model and chip whose key no longer matches `key` (the engine or the model
  /// changed), flagged stale with its reasons; nil when there is none.
  func loadStale(modelID: String, chip: String, current key: EngineModelTuner.Key, osVersion: String) -> EngineModelTuner.Profile? {
    let files = (try? FileManager.default.contentsOfDirectory(at: directory, includingPropertiesForKeys: nil)) ?? []
    let found = files.filter { $0.pathExtension == "json" }.compactMap { url -> EngineModelTuner.Profile? in
      guard let data = try? Data(contentsOf: url), let profile = try? JSONDecoder().decode(EngineModelTuner.Profile.self, from: data) else { return nil }
      return profile.modelID == modelID && profile.key.chip == chip && profile.key != key ? profile : nil
    }.max { $0.createdAt < $1.createdAt }
    guard var profile = found else { return nil }
    profile.stale = true
    profile.staleReasons = EngineModelTuner.staleReasons(of: profile, key: key, osVersion: osVersion)
    return profile
  }
}
