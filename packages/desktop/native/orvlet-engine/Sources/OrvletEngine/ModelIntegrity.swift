// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Darwin
import Foundation

/// Checks a model folder's files against their recorded SHA-256 at load, and skips re-reading files that have not
/// changed since the last full check (specs/model-integrity-stamps.md). The expected hashes come from the folder's
/// download record (`.orvlet-model.json`) or the Flint manifest (`flint-int4.json`, `checkpoint_files`). After a full
/// check the folder keeps `.orvlet-verified.json`: per file the size, device, inode, modification and change times
/// (nanoseconds) and the hash, taken from the stat recorded BEFORE hashing. A later load compares the stamp with the
/// file's current stat; only a file whose stat differs is hashed again.
enum ModelIntegrity {
  struct Stamp: Codable, Equatable, Sendable {
    var size: UInt64
    var device: UInt64
    var inode: UInt64
    var mtimeNs: Int64
    var ctimeNs: Int64
    var sha256: String
  }
  struct Report: Equatable, Sendable {
    /// Files read and hashed in full.
    var hashed: [String] = []
    /// Files accepted by their stamp without being read.
    var stamped: [String] = []
  }
  static let stampFile = ".orvlet-verified.json"
  /// Multi-gigabyte shards: hashing is the point of the stamp.
  static let verifiableSuffixes = [".safetensors", ".gguf", ".bin"]

  static func expectedHashes(_ folder: URL) -> [String: String] {
    var expected: [String: String] = [:]
    func take(_ name: String, _ value: Any?) {
      guard let sha = (value as? String)?.lowercased(), sha.count == 64, sha.allSatisfy(\.isHexDigit),
        HubModelFiles.safeComponent(name), verifiableSuffixes.contains(where: { name.hasSuffix($0) }) else { return }
      expected[name] = sha
    }
    if let files = HubModelFiles.json(folder.appendingPathComponent(".orvlet-model.json"))?["files"] as? [[String: Any]] {
      for file in files { if let path = file["path"] as? String { take(path, file["sha256"]) } }
    }
    if let files = HubModelFiles.json(folder.appendingPathComponent("flint-int4.json"))?["checkpoint_files"] as? [String: Any] {
      for (name, sha) in files { take(name, sha) }
    }
    return expected
  }

  static func fileStamp(_ url: URL) -> Stamp? {
    var info = Darwin.stat()
    guard Darwin.lstat(url.resolvingSymlinksInPath().path, &info) == 0, (info.st_mode & S_IFMT) == S_IFREG else { return nil }
    return Stamp(size: UInt64(info.st_size), device: UInt64(info.st_dev), inode: UInt64(info.st_ino),
      mtimeNs: Int64(info.st_mtimespec.tv_sec) * 1_000_000_000 + Int64(info.st_mtimespec.tv_nsec),
      ctimeNs: Int64(info.st_ctimespec.tv_sec) * 1_000_000_000 + Int64(info.st_ctimespec.tv_nsec), sha256: "")
  }

  private static func readStamps(_ folder: URL) -> [String: Stamp] {
    guard let data = try? Data(contentsOf: folder.appendingPathComponent(stampFile)),
      let decoded = try? JSONDecoder().decode([String: Stamp].self, from: data) else { return [:] }
    return decoded
  }

  /// Verifies the folder. Throws `checksum`, naming the file, when a hashed file does not match its recorded hash.
  static func verify(_ folder: URL) async throws -> Report {
    let expected = expectedHashes(folder)
    guard !expected.isEmpty else { return Report() }
    var stamps = readStamps(folder)
    var report = Report()
    var changed = false
    for (name, sha) in expected.sorted(by: { $0.key < $1.key }) {
      let url = folder.appendingPathComponent(name)
      guard var current = fileStamp(url) else { continue }  // a missing shard is reported by the completeness checks
      current.sha256 = sha
      if let known = stamps[name], known == current {
        report.stamped.append(name)
        continue
      }
      // The stat is recorded before hashing; `digest` also refuses a file that changed while it was read.
      let digest = try await ModelDownloadManager.digest(url, gitBlobSize: nil)
      guard digest.sha256 == sha else {
        stamps[name] = nil
        throw CoreFailure(code: "checksum", message: "\(name) does not match its recorded SHA-256. The file changed or is damaged; download the model again.")
      }
      stamps[name] = current
      report.hashed.append(name)
      changed = true
    }
    if changed, let data = try? JSONEncoder().encode(stamps) {
      // A folder that cannot be written is simply hashed again next time.
      try? data.write(to: folder.appendingPathComponent(stampFile), options: .atomic)
    }
    return report
  }
}
