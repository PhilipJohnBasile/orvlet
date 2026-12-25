// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation

/// Private, versioned local persistence for user-confirmed speaker voiceprints. Callers keep the
/// single mutable registry in EngineSpeechHost and await every load/save; filesystem work runs off
/// the actor executor. A failed read never resets or rewrites the existing file.
actor LocalVoiceprintProfileFileStore {
  static let maximumFileBytes = 4 * 1024 * 1024
  private let fileURL: URL

  init(fileURL: URL) {
    self.fileURL = fileURL
  }

  func load() async throws -> LocalVoiceprintRegistry {
    let fileURL = self.fileURL
    return try await Task.detached(priority: .utility) {
      let fileManager = FileManager.default
      guard fileManager.fileExists(atPath: fileURL.path) else { return LocalVoiceprintRegistry() }
      let attributes = try fileManager.attributesOfItem(atPath: fileURL.path)
      guard let size = attributes[.size] as? NSNumber,
        size.intValue >= 0, size.intValue <= Self.maximumFileBytes else {
        throw LocalAPIInputError.invalid("The local speaker profile store exceeds its size limit.")
      }
      let handle = try FileHandle(forReadingFrom: fileURL)
      let data: Data
      do {
        data = try handle.readToEnd() ?? Data()
        try handle.close()
      } catch {
        try? handle.close()
        throw error
      }
      guard data.count <= Self.maximumFileBytes else {
        throw LocalAPIInputError.invalid("The local speaker profile store exceeds its size limit.")
      }
      return try JSONDecoder().decode(LocalVoiceprintRegistry.self, from: data)
    }.value
  }

  func save(_ registry: LocalVoiceprintRegistry) async throws {
    let data = try JSONEncoder().encode(registry)
    guard data.count <= Self.maximumFileBytes else {
      throw LocalAPIInputError.invalid("The local speaker profile store exceeds its size limit.")
    }
    let fileURL = self.fileURL
    try await Task.detached(priority: .utility) {
      let fileManager = FileManager.default
      let directory = fileURL.deletingLastPathComponent()
      try fileManager.createDirectory(at: directory, withIntermediateDirectories: true,
        attributes: [.posixPermissions: 0o700])
      try fileManager.setAttributes([.posixPermissions: 0o700], ofItemAtPath: directory.path)

      let temporary = directory.appendingPathComponent(".voiceprints-\(UUID().uuidString).tmp")
      guard fileManager.createFile(atPath: temporary.path, contents: nil, attributes: [.posixPermissions: 0o600]) else {
        throw CoreFailure(code: "provider_failure", message: "The local speaker profile store could not be staged.")
      }
      let handle = try FileHandle(forWritingTo: temporary)
      do {
        try handle.write(contentsOf: data)
        try handle.synchronize()
        try handle.close()
      } catch {
        try? handle.close()
        try? fileManager.removeItem(at: temporary)
        throw error
      }
      do {
        if fileManager.fileExists(atPath: fileURL.path) {
          _ = try fileManager.replaceItemAt(fileURL, withItemAt: temporary)
        } else {
          try fileManager.moveItem(at: temporary, to: fileURL)
        }
      } catch {
        try? fileManager.removeItem(at: temporary)
        throw CoreFailure(code: "provider_failure", message: "The local speaker profile store could not be replaced safely.")
      }
    }.value
  }
}
