// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Content-addressed model checkpoints (ledger row 2286, specs/model-revision-store.md): a finished model
// folder is kept under `<models>/.revisions/<manifest sha256>` and its public name in the models folder
// becomes a link to that directory. Two revisions of one model therefore coexist, and removing a revision
// deletes only its own directory (and links that point at it). Reimplemented from observed behaviour only.
import CoreFoundation
import CryptoKit
import Foundation

enum ModelRevisionStore {
  static let directoryName = ".revisions"

  struct Revision: Equatable { let digest: String; let directory: URL; let names: [String] }

  /// SHA-256 of the checkpoint manifest: `flint-int4.json` bytes, else the sorted `name:sha256` lines of
  /// the download record. A folder with neither has no stable address and is left where it is.
  static func manifestDigest(_ folder: URL, allowGitOids: Bool = false) throws -> String? {
    let fm = FileManager.default
    let flint = folder.appendingPathComponent("flint-int4.json")
    let record = folder.appendingPathComponent(".orvlet-model.json")
    let data = try? Data(contentsOf: record)
    let object = data.flatMap { try? JSONSerialization.jsonObject(with: $0) as? [String: Any] }
    if object?["componentTransactionVersion"] == nil, fm.fileExists(atPath: flint.path) { return hex(SHA256.hash(data: try Data(contentsOf: flint))) }
    guard let json = object,
          let files = json["files"] as? [[String: Any]] else { return nil }
    // `allowGitOids` (row 2666): files the hub lists without a SHA-256 (small non-LFS files) count by their Git blob id.
    var lines = files.compactMap { file -> String? in
      guard let path = file["path"] as? String else { return nil }
      if let sha = file["sha256"] as? String, !sha.isEmpty { return "\(path):\(sha)" }
      if allowGitOids, let oid = file["gitOid"] as? String, !oid.isEmpty { return "\(path):git:\(oid)" }
      return nil
    }.sorted()
    guard !lines.isEmpty, lines.count == files.count else { return nil }
    if let rawVersion = json["componentTransactionVersion"] {
      guard let version = rawVersion as? NSNumber, CFGetTypeID(version) != CFBooleanGetTypeID(), version.intValue == 1, version.doubleValue == 1,
        let companion = json["drafter"] as? [String: Any], let kind = companion["kind"] as? String, ["dspark", "dflash2", "eagle3", "unclassified"].contains(kind),
        let parts = companion["files"] as? [[String: Any]], !parts.isEmpty, parts.count <= 512,
        let terms = companion["licenseEvidence"] as? [String: Any],
        let key = terms["acceptanceKey"] as? String, key.range(of: "^[a-f0-9]{64}$", options: .regularExpression) != nil else {
        throw CoreFailure(code: "unavailable", message: "The companion revision manifest is incomplete or unsupported; existing files were preserved.")
      }
      var paths = Set<String>()
      for part in parts {
        guard let path = part["path"] as? String, path.hasPrefix("draft/"), path.split(separator: "/").count == 2,
          HubModelFiles.safeComponent(String(path.dropFirst(6))), paths.insert(path).inserted else {
          throw CoreFailure(code: "unavailable", message: "The companion revision manifest has invalid or duplicate paths.")
        }
        if let sha = part["sha256"] as? String, !sha.isEmpty {
          guard sha.range(of: "^[a-f0-9]{64}$", options: .regularExpression) != nil else { throw CoreFailure(code: "unavailable", message: "Invalid companion SHA-256 in revision manifest.") }
          lines.append("\(path):\(sha)")
        } else if allowGitOids, let oid = part["gitOid"] as? String, !oid.isEmpty {
          guard oid.range(of: "^[a-f0-9]{40}$", options: .regularExpression) != nil else { throw CoreFailure(code: "unavailable", message: "Invalid companion Git identity in revision manifest.") }
          lines.append("\(path):git:\(oid)")
        }
        else { return nil }
      }
      let receipt = try JSONSerialization.data(withJSONObject: terms, options: [.sortedKeys])
      lines.append("@companion-v1:\(kind):\(hex(SHA256.hash(data: receipt)))")
    }
    return hex(SHA256.hash(data: Data(lines.sorted().joined(separator: "\n").utf8)))
  }

  /// Moves `folder` into `.revisions/<digest>` and leaves a link under its old name. When that revision already
  /// exists the folder is left untouched (never delete user data) and only the link is not made. Returns the
  /// revision directory, or nil when the folder has no manifest or is already a link.
  @discardableResult
  static func adopt(_ folder: URL, models: URL, allowGitOids: Bool = false) throws -> URL? {
    let fm = FileManager.default
    if (try? folder.resourceValues(forKeys: [.isSymbolicLinkKey]).isSymbolicLink) == true { return nil }
    guard let digest = try manifestDigest(folder, allowGitOids: allowGitOids) else { return nil }
    let revisions = models.appendingPathComponent(directoryName, isDirectory: true)
    try fm.createDirectory(at: revisions, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
    let target = revisions.appendingPathComponent(digest, isDirectory: true)
    guard !fm.fileExists(atPath: target.path) else { return nil }
    try fm.moveItem(at: folder, to: target)
    do {
      try fm.createSymbolicLink(at: folder, withDestinationURL: target)
    } catch {
      try? fm.moveItem(at: target, to: folder)
      throw error
    }
    return target
  }

  static func revisions(models: URL) -> [Revision] {
    let fm = FileManager.default
    let root = models.appendingPathComponent(directoryName, isDirectory: true)
    guard let digests = try? fm.contentsOfDirectory(atPath: root.path) else { return [] }
    let links = linkNames(models)
    return digests.filter { $0.range(of: "^[0-9a-f]{64}$", options: .regularExpression) != nil }.sorted().map { digest in
      let directory = root.appendingPathComponent(digest, isDirectory: true)
      let names = links.filter { $0.value == directory.standardizedFileURL.path }.map(\.key).sorted()
      return Revision(digest: digest, directory: directory, names: names)
    }
  }

  /// Deletes one revision's directory and the links that point at it; every other revision is untouched.
  static func remove(digest: String, models: URL) throws {
    guard digest.range(of: "^[0-9a-f]{64}$", options: .regularExpression) != nil else {
      throw CoreFailure(code: "invalid_revision", message: "A model revision is named by a 64-character hash.")
    }
    let fm = FileManager.default
    let directory = models.appendingPathComponent(directoryName, isDirectory: true).appendingPathComponent(digest, isDirectory: true)
    for (name, path) in linkNames(models) where path == directory.standardizedFileURL.path {
      try fm.removeItem(at: models.appendingPathComponent(name))
    }
    if fm.fileExists(atPath: directory.path) { try fm.removeItem(at: directory) }
  }

  private static func linkNames(_ models: URL) -> [String: String] {
    let fm = FileManager.default
    var out: [String: String] = [:]
    for name in (try? fm.contentsOfDirectory(atPath: models.path)) ?? [] where !name.hasPrefix(".") {
      let url = models.appendingPathComponent(name)
      guard let destination = try? fm.destinationOfSymbolicLink(atPath: url.path) else { continue }
      let resolved = destination.hasPrefix("/") ? URL(fileURLWithPath: destination) : url.deletingLastPathComponent().appendingPathComponent(destination)
      out[name] = resolved.standardizedFileURL.path
    }
    return out
  }

  private static func hex(_ digest: SHA256.Digest) -> String { digest.map { String(format: "%02x", $0) }.joined() }
}
