// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import Testing
@testable import OrvletEngine

/// Finds model files for opt-in model tests in an `ORVLET_ENGINE_TEST_MODEL_HOME`. The home may be a
/// flat folder of (links to) files, an engine home whose Hugging Face cache lives at
/// `.cache/huggingface/hub`, or both. The flat walk skips hidden entries, so the hub, which lives under
/// the hidden `.cache` folder, is walked explicitly: every `models--*/snapshots/<revision>` folder,
/// with symlinked repository and snapshot folders resolved. Without that, a hub-layout home made the
/// model tests print "skipped:" and pass without loading anything.
enum TestModelHomeFiles {
  /// Set to `1` to turn a missing model fixture into a test failure instead of a printed skip, so a
  /// run that is meant to load real models cannot pass without loading them.
  static var requiresModels: Bool { ProcessInfo.processInfo.environment["ORVLET_ENGINE_TEST_REQUIRE_MODELS"] == "1" }

  /// Reports a missing fixture: a recorded issue when models are required, a printed skip otherwise.
  static func missing(_ reason: String) {
    if requiresModels { Issue.record("ORVLET_ENGINE_TEST_REQUIRE_MODELS=1 but \(reason)") } else { print("skipped: \(reason)") }
  }

  /// Every primary GGUF file under `home`, sorted by path. Split GGUF sets contribute their first part.
  static func ggufFiles(in home: URL) throws -> [URL] {
    var candidates: [URL] = []
    for folder in try [home] + hubSnapshots(in: home) {
      guard let enumerator = FileManager.default.enumerator(at: folder, includingPropertiesForKeys: [.isRegularFileKey],
        options: [.skipsHiddenFiles, .skipsPackageDescendants]) else {
        throw CoreFailure(code: "invalid_input", message: "The model test folder cannot be read.")
      }
      for case let url as URL in enumerator where url.pathExtension.lowercased() == "gguf" && GGUFArtifactSet.isPrimary(url) {
        candidates.append(url)
      }
    }
    return candidates.sorted { $0.path < $1.path }
  }

  /// The snapshot folders of the Hugging Face cache under `home`, resolved through symlinks.
  static func hubSnapshots(in home: URL) throws -> [URL] {
    let manager = FileManager.default
    let hub = home.appendingPathComponent(".cache/huggingface/hub", isDirectory: true).resolvingSymlinksInPath()
    guard let repositories = try? manager.contentsOfDirectory(at: hub, includingPropertiesForKeys: nil) else { return [] }
    var snapshots: [URL] = []
    for repository in repositories where repository.lastPathComponent.hasPrefix("models--") {
      let folder = repository.resolvingSymlinksInPath().appendingPathComponent("snapshots", isDirectory: true)
      guard let revisions = try? manager.contentsOfDirectory(at: folder, includingPropertiesForKeys: nil,
        options: [.skipsHiddenFiles]) else { continue }
      snapshots += revisions.map { $0.resolvingSymlinksInPath() }
    }
    return snapshots.sorted { $0.path < $1.path }
  }
}
