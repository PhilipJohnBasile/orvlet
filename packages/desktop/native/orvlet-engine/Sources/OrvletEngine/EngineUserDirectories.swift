// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation

/// The user home and caches folder the engine writes under
/// (specs/orvlet-engine-user-directories.md).
///
/// Foundation's `NSHomeDirectory()` and `FileManager.urls(for: .cachesDirectory, ...)` read the
/// account's home from the user database and ignore `HOME`, so an engine started with an isolated
/// `HOME` would still write the account's real `~/Library/Caches`. Every engine path that derives
/// from the user's home goes through here instead. Main always passes Node's `homedir()`, which is
/// `HOME`, so normal use resolves to the same folder Foundation would.
enum EngineUserDirectories {
  /// The configured home (engine option `home`), else an absolute `HOME`, else the account's home.
  static func home(configured: String? = nil,
    environment: [String: String] = ProcessInfo.processInfo.environment) -> URL
  {
    for candidate in [configured, environment["HOME"]] {
      if let path = candidate?.trimmingCharacters(in: .whitespacesAndNewlines), path.hasPrefix("/") {
        return URL(fileURLWithPath: path, isDirectory: true).standardizedFileURL
      }
    }
    return URL(fileURLWithPath: NSHomeDirectory(), isDirectory: true).standardizedFileURL
  }

  /// `<home>/Library/Caches` for the same resolution as `home(configured:environment:)`.
  static func caches(configured: String? = nil,
    environment: [String: String] = ProcessInfo.processInfo.environment) -> URL
  {
    home(configured: configured, environment: environment)
      .appendingPathComponent("Library/Caches", isDirectory: true)
  }
}
