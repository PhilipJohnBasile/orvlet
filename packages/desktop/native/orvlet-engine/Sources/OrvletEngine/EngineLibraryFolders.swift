// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation

struct EngineLibraryFolder: Codable, Equatable, Sendable {
  let id: String
  let path: String

  static func validate(_ folders: [Self]) throws {
    var ids = Set<String>(), paths = Set<String>()
    guard folders.count <= 32, folders.reduce(0, { $0 + $1.path.utf8.count }) <= 16 * 1024 else {
      throw CoreFailure(code: "invalid_parameters", message: "Library folders exceed the 32-folder or 16 KiB path limit.")
    }
    for folder in folders {
      guard folder.id.range(of: "^[a-z0-9][a-z0-9-]{0,63}$", options: .regularExpression) != nil,
        folder.path.hasPrefix("/"), folder.path.count <= 4096,
        folder.path.trimmingCharacters(in: .whitespacesAndNewlines) == folder.path,
        !folder.path.unicodeScalars.contains(where: { $0.value < 32 || $0.value == 127 }),
        !folder.path.split(separator: "/").contains(".."),
        folder.path.split(separator: "/").contains(where: { $0 != "." }),
        ids.insert(folder.id).inserted,
        paths.insert(URL(fileURLWithPath: folder.path).standardizedFileURL.path).inserted else {
        throw CoreFailure(code: "invalid_parameters", message: "Library folders require unique IDs and absolute folder paths without parent traversal or control characters.")
      }
    }
  }
}

struct EngineLibraryFolderStatus: Codable, Equatable, Sendable {
  let id: String
  let path: String
  var state: String
  var modelCount: Int = 0
  var detail: String?
}

struct EngineCatalogScan: Sendable {
  var entries: [EngineCatalogEntry]
  var folders: [EngineLibraryFolderStatus]
}

/// Only discovery reads added roots. Downloads and deletion never receive these directories.
enum EngineLibraryDiscovery {
  static func scan(existing: [EngineCatalogEntry], folders: [EngineLibraryFolder],
    maxDepth: Int = 16, maxEntries: Int = 50_000) -> EngineCatalogScan {
    var result = EngineCatalogScan(entries: existing, folders: [])
    var seen = Set(existing.map { $0.location.resolvingSymlinksInPath().standardizedFileURL.path })
    let fm = FileManager.default
    for folder in folders {
      let root = URL(fileURLWithPath: folder.path, isDirectory: true).resolvingSymlinksInPath().standardizedFileURL
      var status = EngineLibraryFolderStatus(id: folder.id, path: folder.path, state: "ready")
      var directory: ObjCBool = false
      guard fm.fileExists(atPath: root.path, isDirectory: &directory), directory.boolValue,
        fm.isReadableFile(atPath: root.path) else {
        status.state = "unavailable"; status.detail = "This folder is unavailable or unreadable. Reconnect its volume and refresh."
        result.folders.append(status); continue
      }
      var queue: [(URL, Int)] = [(root, 0)], visited = Set<String>(), count = 0
      while let (url, depth) = queue.popLast() {
        count += 1
        guard count <= maxEntries else { status.state = "truncated"; break }
        let canonical = url.resolvingSymlinksInPath().standardizedFileURL
        guard canonical.path == root.path || canonical.path.hasPrefix(root.path + "/"),
          visited.insert(canonical.path).inserted else { continue }
        var isDirectory: ObjCBool = false
        guard fm.fileExists(atPath: url.path, isDirectory: &isDirectory) else { continue }
        let relative = canonical.path == root.path ? "_root" : String(canonical.path.dropFirst(root.path.count + 1))
        let id = "library/\(folder.id)/\(relative)"
        guard id.count <= 2048 else { status.state = "truncated"; continue }
        var entry: EngineCatalogEntry?
        // A tokenizer-less weights folder is listed for assessment (HubModelFiles.weightsOnly) and
        // still scanned for models inside it, since the assessment may drop it.
        var keepScanning = false
        if isDirectory.boolValue, ImageModelFiles.pipelineClass(url) != nil {
          entry = EngineCatalogEntry(id: id, name: url.lastPathComponent, source: "library", format: "diffusers",
            path: canonical.path, sizeBytes: HubModelFiles.size(url), quantization: nil)
        } else if isDirectory.boolValue, HubModelFiles.complete(url) {
          entry = ModelDiscovery.folderEntry(id: id, name: url.lastPathComponent, source: "library", folder: canonical)
        } else if !isDirectory.boolValue, url.pathExtension.lowercased() == "gguf",
          GGUFArtifactSet.isPrimary(url), HubModelFiles.complete(url) {
          entry = EngineCatalogEntry(id: id, name: url.deletingPathExtension().lastPathComponent,
            source: "library", format: "gguf", path: canonical.path, sizeBytes: HubModelFiles.size(url), quantization: nil)
        } else if isDirectory.boolValue, HubModelFiles.weightsOnly(url) {
          entry = ModelDiscovery.folderEntry(id: id, name: url.lastPathComponent, source: "library", folder: canonical)
          keepScanning = true
        }
        if var entry {
          if seen.insert(canonical.path).inserted {
            entry.libraryFolderId = folder.id; entry.deletable = false
            // Not counted when the assessment may still drop it.
            result.entries.append(entry); if !keepScanning { status.modelCount += 1 }
          }
          if !keepScanning { continue }
        }
        if isDirectory.boolValue {
          guard depth < maxDepth else { status.state = "truncated"; continue }
          do {
            let children = try fm.contentsOfDirectory(at: url, includingPropertiesForKeys: nil, options: [.skipsHiddenFiles])
            let remaining = max(0, maxEntries - count - queue.count)
            if children.count > remaining { status.state = "truncated" }
            queue += children.sorted { $0.path < $1.path }.prefix(remaining).reversed().map { ($0, depth + 1) }
          } catch {
            status.state = url == root ? "unavailable" : "truncated"
            status.detail = "Some folders could not be read. Check access and refresh."
          }
        }
      }
      if status.state == "truncated", status.detail == nil {
        status.detail = "The scan reached its directory or entry limit. Add a more specific folder to include remaining models."
      }
      result.folders.append(status)
    }
    return result
  }
}
