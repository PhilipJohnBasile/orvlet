// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation

/// Removes temporary copy-on-write weight clones a crashed load left behind
/// (specs/orvlet-engine-memory-mapped-weights-v153-row-1116.md, "Crash leftovers").
enum MLXWeightMapCleanup {
  static let prefix = ".orvlet-mlx-weight-map-"
  static let minimumAge: TimeInterval = 60

  /// The exact clone name the patched MLX loader generates: the prefix and 32 lowercase hex digits.
  static func isCloneName(_ name: String) -> Bool {
    guard name.hasPrefix(prefix) else { return false }
    let suffix = name.utf8.dropFirst(prefix.utf8.count)
    return suffix.count == 32 && suffix.allSatisfy { (48...57).contains($0) || (97...102).contains($0) }
  }

  /// Removes stale clones directly inside each folder. Returns the paths removed.
  @discardableResult
  static func removeStale(in folders: [URL], now: Date = Date()) -> [String] {
    let fileManager = FileManager.default
    var removed: [String] = []
    for folder in Set(folders.map(\.standardizedFileURL)) {
      guard let names = try? fileManager.contentsOfDirectory(atPath: folder.path) else { continue }
      for name in names where isCloneName(name) {
        let path = folder.appendingPathComponent(name).path
        // lstat: never follow a link. st_ctime, not mtime: a clone inherits its source's mtime.
        var status = stat()
        guard lstat(path, &status) == 0, (status.st_mode & S_IFMT) == S_IFREG else { continue }
        let changed = Date(timeIntervalSince1970: TimeInterval(status.st_ctimespec.tv_sec)
          + TimeInterval(status.st_ctimespec.tv_nsec) / 1e9)
        guard now.timeIntervalSince(changed) > minimumAge else { continue }
        do {
          try fileManager.removeItem(atPath: path)
          removed.append(path)
        } catch {
          try? FileHandle.standardError.write(contentsOf: Data("[orvlet-engine] could not remove a stale weight clone: \(LocalModelServer.message(for: error))\n".utf8))
        }
      }
    }
    return removed
  }
}

extension EngineModelHost {
  /// Startup sweep over the folders that hold MLX catalog entries.
  func removeStaleWeightMapClones() async -> [String] {
    let folders = await models().filter { $0.format == "mlx" }.map { entry -> URL in
      var isDirectory: ObjCBool = false
      let url = entry.location.resolvingSymlinksInPath()
      FileManager.default.fileExists(atPath: url.path, isDirectory: &isDirectory)
      return isDirectory.boolValue ? url : url.deletingLastPathComponent()
    }
    return MLXWeightMapCleanup.removeStale(in: folders)
  }
}
