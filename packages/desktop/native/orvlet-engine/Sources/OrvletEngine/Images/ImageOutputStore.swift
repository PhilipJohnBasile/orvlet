// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Where generated images go (specs/orvlet-engine-images.md, "Outputs"): returned inline, or written
// only to the engine's own images folder under names the engine chooses. No request field names a
// path, so a request can never make the engine write anywhere else.

import CoreGraphics
import Darwin
import Foundation
import ImageIO
import UniformTypeIdentifiers

enum ImagePNG {
  /// RGB bytes `[H, W, 3]` to a PNG file's bytes.
  static func encode(_ pixels: [UInt8], width: Int, height: Int) throws -> Data {
    guard pixels.count == width * height * 3, let provider = CGDataProvider(data: Data(pixels) as CFData),
      let image = CGImage(width: width, height: height, bitsPerComponent: 8, bitsPerPixel: 24, bytesPerRow: width * 3,
        space: CGColorSpace(name: CGColorSpace.sRGB)!, bitmapInfo: CGBitmapInfo(rawValue: CGImageAlphaInfo.none.rawValue),
        provider: provider, decode: nil, shouldInterpolate: false, intent: .defaultIntent) else {
      throw CoreFailure(code: "provider_failure", message: "The generated image could not be encoded.")
    }
    let output = NSMutableData()
    guard let destination = CGImageDestinationCreateWithData(output as CFMutableData, UTType.png.identifier as CFString, 1, nil) else {
      throw CoreFailure(code: "provider_failure", message: "The generated image could not be encoded.")
    }
    CGImageDestinationAddImage(destination, image, nil)
    guard CGImageDestinationFinalize(destination) else {
      throw CoreFailure(code: "provider_failure", message: "The generated image could not be encoded.")
    }
    return output as Data
  }
}

/// `{stateDirectory}/images`: a private folder (0700) of PNG files (0600), newest 200 kept.
struct ImageOutputStore: Sendable {
  static let folderName = "images"
  static let keptFiles = 200
  let root: URL
  let directory: URL

  init?(stateDirectory: String?) {
    guard let stateDirectory, !stateDirectory.isEmpty else { return nil }
    root = URL(fileURLWithPath: stateDirectory, isDirectory: true).standardizedFileURL
    directory = root.appendingPathComponent(Self.folderName, isDirectory: true)
  }

  /// The folder, created if needed, refused when it is a symbolic link or resolves outside the
  /// engine's state directory.
  func prepare() throws -> URL {
    let manager = FileManager.default
    if !manager.fileExists(atPath: root.path) {
      try manager.createDirectory(at: root, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
    }
    var status = stat()
    if lstat(directory.path, &status) != 0 {
      guard mkdir(directory.path, 0o700) == 0 || errno == EEXIST else {
        throw CoreFailure(code: "provider_failure", message: "The engine's images folder could not be created.")
      }
      guard lstat(directory.path, &status) == 0 else {
        throw CoreFailure(code: "provider_failure", message: "The engine's images folder could not be created.")
      }
    }
    guard (status.st_mode & S_IFMT) == S_IFDIR else {
      throw CoreFailure(code: "permission_denied", message: "The engine's images folder is not a plain folder; nothing was written.")
    }
    let resolvedRoot = root.resolvingSymlinksInPath().path
    let resolved = directory.resolvingSymlinksInPath().path
    guard resolved == resolvedRoot + "/" + Self.folderName else {
      throw CoreFailure(code: "permission_denied", message: "The engine's images folder resolves outside the engine's data folder; nothing was written.")
    }
    return directory
  }

  /// Writes one PNG under a new engine-chosen name and returns its path. Never overwrites and never
  /// follows a link.
  func write(_ png: Data, now: Date = Date()) throws -> URL {
    let folder = try prepare()
    let formatter = DateFormatter()
    formatter.locale = Locale(identifier: "en_US_POSIX")
    formatter.timeZone = TimeZone(identifier: "UTC")
    formatter.dateFormat = "yyyyMMdd-HHmmss"
    let name = "image-\(formatter.string(from: now))-\(UUID().uuidString.prefix(8).lowercased()).png"
    let file = folder.appendingPathComponent(name)
    let descriptor = open(file.path, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW | O_CLOEXEC, 0o600)
    guard descriptor >= 0 else {
      throw CoreFailure(code: "provider_failure", message: "The image could not be saved in the engine's images folder.")
    }
    let handle = FileHandle(fileDescriptor: descriptor, closeOnDealloc: true)
    do { try handle.write(contentsOf: png) } catch {
      try? FileManager.default.removeItem(at: file)
      throw CoreFailure(code: "provider_failure", message: "The image could not be saved in the engine's images folder.")
    }
    try? handle.close()
    prune(folder)
    return file
  }

  /// Keeps the newest `keptFiles` engine images; other files in the folder are left alone.
  func prune(_ folder: URL) {
    let manager = FileManager.default
    let files = ((try? manager.contentsOfDirectory(at: folder, includingPropertiesForKeys: [.contentModificationDateKey])) ?? [])
      .filter { $0.lastPathComponent.hasPrefix("image-") && $0.pathExtension == "png" }
    guard files.count > Self.keptFiles else { return }
    let sorted = files.sorted {
      let lhs = (try? $0.resourceValues(forKeys: [.contentModificationDateKey]).contentModificationDate) ?? .distantPast
      let rhs = (try? $1.resourceValues(forKeys: [.contentModificationDateKey]).contentModificationDate) ?? .distantPast
      return lhs == rhs ? $0.lastPathComponent > $1.lastPathComponent : lhs > rhs
    }
    for file in sorted.dropFirst(Self.keptFiles) { try? manager.removeItem(at: file) }
  }
}
