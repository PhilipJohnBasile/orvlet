// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation

/// The readiness checks that follow a model load (row 2256, specs/orvlet-engine-server-hardening.md): the loaded
/// checkpoint's identity must match its manifest, and one short test generation must complete. The engine
/// reports `ready` only after both, and a failure names which check failed.
enum EngineLoadVerification {
  static let failureCode = "load_verification_failed"

  /// The `model_id` of the checkpoint's manifest (`flint-int4.json` and the like: a JSON file in the folder with a
  /// `model_id` string and a `checkpoint_files` table); nil when the folder has no manifest.
  static func manifestModelID(directory: URL) -> String? {
    guard let names = try? FileManager.default.contentsOfDirectory(atPath: directory.path) else { return nil }
    for name in names.sorted() where name.hasSuffix(".json") && name != "config.json" && !name.hasPrefix("tokenizer") {
      guard let data = FileManager.default.contents(atPath: directory.appendingPathComponent(name).path), data.count <= 1 << 20,
        let object = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any], object["checkpoint_files"] != nil,
        let id = object["model_id"] as? String, !id.isEmpty else { continue }
      return id
    }
    return nil
  }

  /// Whether a manifest's model id names the model that loaded: the folder or catalog id is that id, or ends with it
  /// after a separator (`RecursiveSI--flint-int4`, `org/flint-int4`).
  static func matches(manifestID: String, folder: String, catalogID: String) -> Bool {
    let wanted = manifestID.lowercased()
    for candidate in [folder, catalogID] {
      let lower = candidate.lowercased()
      if lower == wanted { return true }
      for separator in ["--", "/", ":", "_"] where lower.hasSuffix(separator + wanted) { return true }
    }
    return false
  }

  static func identityFailure(manifestID: String, loaded: String) -> CoreFailure {
    CoreFailure(code: failureCode, message: "The identity check failed: this checkpoint's manifest names \(manifestID), which is not the model that loaded (\(loaded)). The model was unloaded.")
  }

  static func generationFailure(_ detail: String) -> CoreFailure {
    CoreFailure(code: failureCode, message: "The generation check failed: \(detail) The model was unloaded.")
  }
}
