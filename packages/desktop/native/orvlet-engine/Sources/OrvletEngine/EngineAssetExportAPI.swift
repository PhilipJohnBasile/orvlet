// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Darwin
import Foundation

/// Local export of the assets the engine generated (row 2690, specs/orvlet-engine-asset-export-row2690.md):
/// `GET /v1/assets` lists PNG images and GLB 3D scenes saved in the state directory, `GET /v1/assets/{kind}/{name}`
/// returns one file. Names are checked against the engine's own file-name patterns, files are opened without following
/// links, and nothing outside `{stateDirectory}/images` and `{stateDirectory}/scenes3d` is reachable. An API key never
/// reaches these routes (they are not in `EngineAPIKeys.routes`).
enum EngineAssetExportAPI {
  static let route = "/v1/assets"
  static let maximumListed = 400
  static let maximumFileBytes = 64 * 1024 * 1024

  struct Kind {
    let id: String
    let folder: String
    let prefix: String
    let fileExtension: String
    let mime: String
    let format: String
    let output: String
  }

  /// `output` is the standard output item type a client previews: an image or a 3D model.
  static let kinds: [Kind] = [
    Kind(id: "images", folder: "images", prefix: "image-", fileExtension: "png", mime: "image/png", format: "png", output: "image"),
    Kind(id: "scenes3d", folder: "scenes3d", prefix: "scene-", fileExtension: "glb", mime: "model/gltf-binary", format: "glb", output: "model-3d"),
  ]

  static func route(for path: String) -> String? {
    path == route || path == route + "/" || path.hasPrefix(route + "/") ? route : nil
  }

  /// The standard 3D output item for a saved scene: what any 3D-producing step reports (row 2690).
  static func threeDOutputItem(fileName: String, bytes: Int) -> [String: Any] {
    ["type": "model-3d", "format": "glb", "mime": "model/gltf-binary", "bytes": bytes,
     "asset": "scenes3d/\(fileName)", "url": "\(route)/scenes3d/\(fileName)"]
  }

  static func validName(_ name: String, for kind: Kind) -> Bool {
    guard name.hasPrefix(kind.prefix), name.hasSuffix("." + kind.fileExtension), name.count <= 128 else { return false }
    return name.unicodeScalars.allSatisfy { ("a"..."z").contains($0) || ("A"..."Z").contains($0) || ("0"..."9").contains($0) || $0 == "-" || $0 == "." }
  }

  static func list(stateDirectory: String?) -> [String: Any] {
    guard let stateDirectory, !stateDirectory.isEmpty else { return ["object": "list", "data": [Any]()] }
    var items: [(created: Double, json: [String: Any])] = []
    for kind in kinds {
      let folder = URL(fileURLWithPath: stateDirectory, isDirectory: true).appendingPathComponent(kind.folder, isDirectory: true)
      let names = (try? FileManager.default.contentsOfDirectory(atPath: folder.path)) ?? []
      for name in names where validName(name, for: kind) {
        var status = stat()
        guard lstat(folder.appendingPathComponent(name).path, &status) == 0, (status.st_mode & S_IFMT) == S_IFREG else { continue }
        let created = Double(status.st_mtimespec.tv_sec)
        items.append((created, ["id": "\(kind.id)/\(name)", "object": "asset", "kind": kind.id, "name": name, "type": kind.output, "format": kind.format,
          "mime": kind.mime, "bytes": Int(status.st_size), "created": Int(created), "url": "\(route)/\(kind.id)/\(name)"]))
      }
    }
    let newest = items.sorted { $0.created == $1.created ? ($0.json["id"] as! String) > ($1.json["id"] as! String) : $0.created > $1.created }
    return ["object": "list", "data": newest.prefix(maximumListed).map(\.json)]
  }

  enum Read {
    case file(Data, mime: String)
    case missing
    case invalid
  }

  static func read(path: String, stateDirectory: String?) -> Read {
    let parts = path.dropFirst(route.count).split(separator: "/", omittingEmptySubsequences: true).map(String.init)
    guard parts.count == 2, let kind = kinds.first(where: { $0.id == parts[0] }), validName(parts[1], for: kind) else { return .invalid }
    guard let stateDirectory, !stateDirectory.isEmpty else { return .missing }
    let rootDescriptor = open(stateDirectory, O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC)
    guard rootDescriptor >= 0 else { return .missing }
    defer { _ = close(rootDescriptor) }
    let folderDescriptor = openat(rootDescriptor, kind.folder, O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC)
    guard folderDescriptor >= 0 else { return .missing }
    defer { _ = close(folderDescriptor) }
    let descriptor = openat(folderDescriptor, parts[1], O_RDONLY | O_NOFOLLOW | O_CLOEXEC)
    guard descriptor >= 0 else { return .missing }
    defer { _ = close(descriptor) }
    var status = stat()
    guard fstat(descriptor, &status) == 0, (status.st_mode & S_IFMT) == S_IFREG, Int(status.st_size) <= maximumFileBytes else { return .missing }
    let handle = FileHandle(fileDescriptor: descriptor, closeOnDealloc: false)
    guard let data = try? handle.readToEnd() else { return .missing }
    return .file(data, mime: kind.mime)
  }
}
