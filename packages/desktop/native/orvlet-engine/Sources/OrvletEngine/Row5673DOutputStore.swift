// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Darwin
import Foundation

/// Optional engine-owned GLB output. Names are generated here; request fields never choose a path.
struct Row5673DOutputStore: Sendable {
  static let folderName = "scenes3d"
  static let maximumFiles = 200
  private static let writeLock = NSLock()

  let root: URL
  let directory: URL

  init?(stateDirectory: String?) {
    guard let stateDirectory, !stateDirectory.isEmpty else { return nil }
    root = URL(fileURLWithPath: stateDirectory, isDirectory: true).standardizedFileURL
    directory = root.appendingPathComponent(Self.folderName, isDirectory: true)
  }

  func prepare() throws -> URL {
    let manager = FileManager.default
    if !manager.fileExists(atPath: root.path) {
      try manager.createDirectory(at: root, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
    }
    let descriptor = try openDirectory()
    _ = close(descriptor)
    return directory
  }

  func write(_ data: Data, now: Date = Date()) throws -> URL {
    Self.writeLock.lock()
    defer { Self.writeLock.unlock() }
    guard data.count >= 20, data.count <= Row5673DScene.maximumGLBBytes else {
      throw CoreFailure(code: "provider_failure", message: "The generated 3D asset has an invalid size.")
    }
    _ = try prepare()
    let folderDescriptor = try openDirectory()
    defer { _ = close(folderDescriptor) }
    let folder = directory
    let existing = try FileManager.default.contentsOfDirectory(at: folder, includingPropertiesForKeys: nil)
    let generated = existing.filter { $0.lastPathComponent.hasPrefix("scene-") && $0.pathExtension == "glb" }
    guard generated.count < Self.maximumFiles else {
      throw CoreFailure(code: "resource_pressure", message: "The engine's 3D output folder already has 200 scenes. Move or remove an old scene before saving another.")
    }
    let formatter = DateFormatter()
    formatter.locale = Locale(identifier: "en_US_POSIX")
    formatter.timeZone = TimeZone(identifier: "UTC")
    formatter.dateFormat = "yyyyMMdd-HHmmss"
    let name = "scene-\(formatter.string(from: now))-\(UUID().uuidString.prefix(8).lowercased()).glb"
    let file = folder.appendingPathComponent(name)
    let descriptor = openat(folderDescriptor, name, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW | O_CLOEXEC, 0o600)
    guard descriptor >= 0 else {
      throw CoreFailure(code: "provider_failure", message: "The 3D asset could not be saved in the engine's output folder.")
    }
    guard fchmod(descriptor, 0o600) == 0 else {
      _ = close(descriptor)
      _ = unlinkat(folderDescriptor, name, 0)
      throw CoreFailure(code: "provider_failure", message: "The 3D asset permissions could not be set safely.")
    }
    let written = data.withUnsafeBytes { bytes -> Bool in
      guard let base = bytes.baseAddress else { return false }
      var offset = 0
      while offset < bytes.count {
        let count = Darwin.write(descriptor, base.advanced(by: offset), bytes.count - offset)
        if count < 0, errno == EINTR { continue }
        guard count > 0 else { return false }
        offset += count
      }
      return fsync(descriptor) == 0
    }
    let closed = close(descriptor) == 0
    guard written, closed else {
      _ = unlinkat(folderDescriptor, name, 0)
      throw CoreFailure(code: "provider_failure", message: "The 3D asset could not be saved in the engine's output folder.")
    }
    return file
  }

  private func openDirectory() throws -> Int32 {
    let rootDescriptor = open(root.path, O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC)
    guard rootDescriptor >= 0 else {
      throw CoreFailure(code: "permission_denied", message: "The engine's state folder is not a plain folder; nothing was written.")
    }
    defer { _ = close(rootDescriptor) }
    guard mkdirat(rootDescriptor, Self.folderName, 0o700) == 0 || errno == EEXIST else {
      throw CoreFailure(code: "provider_failure", message: "The engine's 3D output folder could not be created.")
    }
    let descriptor = openat(rootDescriptor, Self.folderName, O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC)
    guard descriptor >= 0 else {
      throw CoreFailure(code: "permission_denied", message: "The engine's 3D output folder is not a plain folder; nothing was written.")
    }
    var status = stat()
    guard fstat(descriptor, &status) == 0, (status.st_mode & S_IFMT) == S_IFDIR else {
      _ = close(descriptor)
      throw CoreFailure(code: "permission_denied", message: "The engine's 3D output folder is not a plain folder; nothing was written.")
    }
    guard fchmod(descriptor, 0o700) == 0 else {
      _ = close(descriptor)
      throw CoreFailure(code: "permission_denied", message: "The engine's 3D output folder permissions could not be set safely.")
    }
    return descriptor
  }
}
