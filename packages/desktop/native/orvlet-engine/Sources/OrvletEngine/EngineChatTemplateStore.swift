// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation

/// The engine's only template-override writer. File work leaves the actor executor.
actor EngineChatTemplateStore {
  static let maximumRevision = 9_007_199_254_740_990
  struct Record: Codable, Sendable {
    let schemaVersion: Int
    let model: String
    let format: String
    let baseFingerprint: String
    let revision: Int
    let overrides: EngineChatTemplateSources
  }
  private let directory: String?
  private var writing = false
  private var waiters: [CheckedContinuation<Void, Never>] = []
  init(directory: String?) { self.directory = directory }

  func hasOverrides(model: String, format: String) async throws -> Bool {
    guard directory != nil else { return false }
    let base = EngineChatTemplateBase(model: model, format: format == "gguf" ? "gguf" : "mlx", path: "", fingerprint: "", installed: .init())
    return try await read(base).map { !$0.overrides.isEmpty } ?? false
  }

  private func file(_ model: String, create: Bool) async throws -> URL {
    guard let directory else { throw CoreFailure(code: "unavailable_capability", message: "This engine has no template settings folder.") }
    return try await Task.detached(priority: .utility) {
      let root = URL(fileURLWithPath: directory, isDirectory: true).appendingPathComponent("chat-templates", isDirectory: true)
      if create { try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700]) }
      if FileManager.default.fileExists(atPath: root.path) {
        let attrs = try root.resourceValues(forKeys: [.isSymbolicLinkKey, .isDirectoryKey])
        guard attrs.isSymbolicLink != true, attrs.isDirectory == true else { throw Self.invalid("The template settings folder is not a plain directory.") }
      }
      let result = root.appendingPathComponent(EngineChatTemplateBase.hash(Data(model.utf8)) + ".json")
      if FileManager.default.fileExists(atPath: result.path) {
        let attrs = try result.resourceValues(forKeys: [.isSymbolicLinkKey, .isRegularFileKey, .fileSizeKey])
        guard attrs.isSymbolicLink != true, attrs.isRegularFile == true, (attrs.fileSize ?? Int.max) <= 128_000 else {
          throw Self.invalid("The saved template is not a regular bounded file.")
        }
      }
      return result
    }.value
  }

  func read(_ base: EngineChatTemplateBase) async throws -> Record? {
    let url = try await file(base.model, create: false)
    return try await Task.detached(priority: .utility) {
      guard FileManager.default.fileExists(atPath: url.path) else { return nil }
      do {
        let record = try JSONDecoder().decode(Record.self, from: Data(contentsOf: url))
        guard record.schemaVersion == 1, record.model == base.model, record.format == base.format,
          record.revision > 0, record.revision <= Self.maximumRevision, record.baseFingerprint.count == 64 else { throw Self.invalid("The saved template record is invalid.") }
        try record.overrides.validate()
        return record
      } catch { throw Self.invalid("The saved template cannot be read. Its file was preserved; restore or repair it before editing.") }
    }.value
  }

  func binding(_ base: EngineChatTemplateBase) async throws -> EngineChatTemplateBinding {
    let record = try await read(base)
    if let record, !record.overrides.isEmpty, record.baseFingerprint != base.fingerprint {
      throw Self.invalid("This model's tokenizer changed after its template was saved. Open Edit chat template to revalidate or reset the override.")
    }
    return try base.binding(record?.overrides ?? .init())
  }

  func save(_ base: EngineChatTemplateBase, edit: EngineChatTemplateEdit) async throws -> Record {
    if writing { await withCheckedContinuation { waiters.append($0) } } else { writing = true }
    defer { if waiters.isEmpty { writing = false } else { waiters.removeFirst().resume() } }
    try Task.checkCancellation()
    let current = try await read(base)
    guard edit.expectedRevision == (current?.revision ?? 0), edit.baseFingerprint == base.fingerprint else {
      throw CoreFailure(code: "conflict", message: "The template or model changed in another window. Refresh the template before saving; your draft has been kept.")
    }
    guard (current?.revision ?? 0) < Self.maximumRevision else {
      throw Self.invalid("This template has reached the maximum supported revision. Its saved state was preserved.")
    }
    try edit.overrides.validate()
    let record = Record(schemaVersion: 1, model: base.model, format: base.format, baseFingerprint: base.fingerprint,
      revision: (current?.revision ?? 0) + 1, overrides: edit.overrides)
    let url = try await file(base.model, create: true)
    try await Task.detached(priority: .utility) {
      let encoder = JSONEncoder(); encoder.outputFormatting = [.sortedKeys, .prettyPrinted]
      let bytes = try encoder.encode(record)
      let temporary = url.deletingLastPathComponent().appendingPathComponent("." + UUID().uuidString + ".tmp")
      do {
        try bytes.write(to: temporary, options: .withoutOverwriting)
        try FileManager.default.setAttributes([.posixPermissions: 0o600], ofItemAtPath: temporary.path)
        if rename(temporary.path, url.path) != 0 { throw Self.invalid("The template could not be saved. The previous revision is unchanged.") }
      } catch { try? FileManager.default.removeItem(at: temporary); throw error }
    }.value
    return record
  }

  private nonisolated static func invalid(_ text: String) -> CoreFailure { .init(code: "invalid_input", message: text) }
}
