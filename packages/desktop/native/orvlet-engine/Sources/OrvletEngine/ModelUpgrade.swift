// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation

/// Upgrading an installed model to a newer pinned revision with a kept backup (row 2666, specs/model-revision-store.md,
/// "Upgrade and rollback"). The model's public name is a link into `.revisions/<manifest sha256>` (row 2286). An upgrade downloads the
/// newer revision into staging like any download; only after every file verified does the link move to the new revision directory, so
/// the old revision is never touched and stays as the backup. `rollback` moves the link back.
enum ModelUpgrade {
  /// Whether `folder` is a link now. A fresh URL, because a URL object caches the resource values it was asked for once.
  private static func isLink(_ folder: URL) -> Bool {
    (try? URL(fileURLWithPath: folder.path).resourceValues(forKeys: [.isSymbolicLinkKey]).isSymbolicLink) == true
  }

  /// The folder name's file recording which digest the link pointed at before the last swap.
  static func previousFile(models: URL, folder: String) -> URL {
    models.appendingPathComponent(ModelRevisionStore.directoryName, isDirectory: true).appendingPathComponent(".previous-" + folder)
  }

  /// Makes the installed folder a content-addressed link if it is still a plain folder (a download from before revisions, or one with files
  /// the hub lists without a SHA-256). A folder without a download record is left alone.
  static func prepare(_ folder: URL, models: URL) throws {
    if isLink(folder) { return }
    _ = try ModelRevisionStore.adopt(folder, models: models, allowGitOids: true)
  }

  /// The revision recorded for the installed folder, after checking that it is a linked, content-addressed copy of `repository`
  /// from the same source at a different revision.
  static func installedRevision(of folder: URL, repository: String, source: ModelHubSource, newRevision: String, models: URL) throws -> String {
    func refuse(_ message: String) -> CoreFailure { CoreFailure(code: "invalid_input", message: message) }
    guard isLink(folder) else {
      throw refuse("\(folder.lastPathComponent) is not a content-addressed model, so it cannot be upgraded with a backup.")
    }
    let recordURL = folder.appendingPathComponent(".orvlet-model.json")
    guard let data = try? Data(contentsOf: recordURL), let record = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
      record["repository"] as? String == repository, (record["source"] as? String ?? "huggingface") == source.rawValue,
      let revision = record["revision"] as? String else {
      throw refuse("\(folder.lastPathComponent) was not downloaded from \(repository), so it cannot be upgraded.")
    }
    guard revision != newRevision else { throw refuse("\(repository) is already at revision \(newRevision.prefix(8)).") }
    return revision
  }

  /// Moves the verified staging folder into `.revisions` and points `folder` at it. Returns false when the new revision has the same
  /// manifest as the installed one (nothing to swap). Throws before touching the link when the staged files have no manifest.
  static func swap(staging: URL, folder: URL, models: URL) throws -> Bool {
    let fm = FileManager.default
    guard let digest = try ModelRevisionStore.manifestDigest(staging, allowGitOids: true) else {
      throw CoreFailure(code: "unavailable", message: "This revision lists files without a SHA-256, so it cannot be kept next to the installed one. The installed model is unchanged.")
    }
    let revisions = models.appendingPathComponent(ModelRevisionStore.directoryName, isDirectory: true)
    try fm.createDirectory(at: revisions, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
    let target = revisions.appendingPathComponent(digest, isDirectory: true)
    let oldDestination = try fm.destinationOfSymbolicLink(atPath: folder.path)
    let oldTarget = (oldDestination.hasPrefix("/") ? URL(fileURLWithPath: oldDestination) : folder.deletingLastPathComponent().appendingPathComponent(oldDestination)).standardizedFileURL
    if oldTarget.path == target.standardizedFileURL.path {
      try? fm.removeItem(at: staging)
      return false
    }
    if !fm.fileExists(atPath: target.path) {
      guard rename(staging.path, target.path) == 0 else {
        throw CoreFailure(code: "install", message: "Orvlet could not move the upgrade into place: \(String(cString: strerror(errno))). The installed model is unchanged.")
      }
    } else {
      try? fm.removeItem(at: staging)
    }
    try repoint(folder, to: target)
    try Data(oldTarget.lastPathComponent.utf8).write(to: previousFile(models: models, folder: folder.lastPathComponent), options: .atomic)
    return true
  }

  /// Points `folder` back at the revision it linked to before the last upgrade (or rollback). Calling it again undoes the rollback.
  @discardableResult
  static func rollback(folder: URL, models: URL) throws -> String {
    let fm = FileManager.default
    let marker = previousFile(models: models, folder: folder.lastPathComponent)
    guard let previous = (try? String(contentsOf: marker, encoding: .utf8))?.trimmingCharacters(in: .whitespacesAndNewlines),
      previous.range(of: "^[0-9a-f]{64}$", options: .regularExpression) != nil else {
      throw CoreFailure(code: "invalid_input", message: "\(folder.lastPathComponent) has no previous revision to go back to.")
    }
    let target = models.appendingPathComponent(ModelRevisionStore.directoryName, isDirectory: true).appendingPathComponent(previous, isDirectory: true)
    guard fm.fileExists(atPath: target.path) else {
      throw CoreFailure(code: "unavailable", message: "The previous revision of \(folder.lastPathComponent) has been removed.")
    }
    let current = try fm.destinationOfSymbolicLink(atPath: folder.path)
    try repoint(folder, to: target)
    try Data(URL(fileURLWithPath: current).lastPathComponent.utf8).write(to: marker, options: .atomic)
    return previous
  }

  /// Replaces the link atomically (a new link renamed over the old one), so a reader never sees the name missing.
  private static func repoint(_ folder: URL, to target: URL) throws {
    let fm = FileManager.default
    let temporary = folder.deletingLastPathComponent().appendingPathComponent(".upgrade-" + UUID().uuidString)
    try fm.createSymbolicLink(at: temporary, withDestinationURL: target)
    guard rename(temporary.path, folder.path) == 0 else {
      try? fm.removeItem(at: temporary)
      throw CoreFailure(code: "install", message: "Orvlet could not switch \(folder.lastPathComponent) to the other revision: \(String(cString: strerror(errno))).")
    }
  }
}
