// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation

extension LocalVoiceprintProfile {
  /// Metadata only. The centroid is never returned by any route, log or export.
  var json: [String: Any] {
    var object: [String: Any] = ["id": id.uuidString.lowercased(), "name": displayName, "dimension": centroid.count,
      "samples": sampleCount]
    if let consentPerson, let consentConfirmedAt {
      object["consent"] = ["person": consentPerson, "confirmed_at": consentConfirmedAt]
    } else {
      object["consent"] = NSNull()
    }
    return object
  }
}

/// The matching policy for suggestions (specs/speakerkit-voiceprint-diarization-v153-row-1190.md,
/// "Identity matching").
enum SpeakerVoiceprintMatching {
  /// Largest cosine distance accepted as the same person. Calibrated on AMI meetings recorded on this
  /// Mac (docs/parity-workstreams/receipts/missing-easiest-first-20261009/row1190/README.md).
  static let maximumDistance: Float = 0.5
  /// The runner-up must be at least this much farther away, or the match is ambiguous.
  static let minimumSeparation: Float = 0.1
}

/// The engine's one voiceprint owner: the `LocalVoiceprintRegistry` in
/// `<state>/speaker-diarization/voiceprints.json`, persisted by `LocalVoiceprintProfileFileStore`
/// (0600 in a 0700 folder, replaced atomically). Never logged, exported or synced. An unreadable file
/// disables suggestions and changes without being rewritten, until the user deletes all voiceprints.
actor SpeakerVoiceprintStore {
  enum State: Sendable {
    case ready(LocalVoiceprintRegistry)
    case corrupt(String)
  }

  nonisolated let url: URL?
  private let file: LocalVoiceprintProfileFileStore?
  private var cached: State?

  init(stateDirectory: URL?) {
    url = stateDirectory.map { SpeakerDiarizationModel.folder($0).appendingPathComponent("voiceprints.json") }
    file = url.map(LocalVoiceprintProfileFileStore.init(fileURL:))
  }

  func state() async -> State {
    if let cached { return cached }
    let loaded: State
    if let file {
      do { loaded = .ready(try await file.load()) } catch { loaded = .corrupt(LocalModelServer.message(for: error)) }
    } else {
      loaded = .ready(LocalVoiceprintRegistry())
    }
    cached = loaded
    return loaded
  }

  func profiles() async -> [LocalVoiceprintProfile] {
    if case .ready(let registry) = await state() { return registry.profiles }
    return []
  }

  func enroll(name: String, consentPerson rawPerson: String, centroid: [Float], now: Date = Date()) async throws -> LocalVoiceprintProfile {
    let person = rawPerson.trimmingCharacters(in: .whitespacesAndNewlines)
    guard person.compare(name.trimmingCharacters(in: .whitespacesAndNewlines),
      options: [.caseInsensitive, .diacriticInsensitive]) == .orderedSame else {
      throw CoreFailure(code: "invalid_input", message: "Consent must name the person whose voiceprint is saved.")
    }
    var registry = try await writable()
    let profile = try registry.add(name: name, centroid: centroid, consentPerson: person,
      consentConfirmedAt: now.timeIntervalSince1970)
    try await save(registry)
    return profile
  }

  func rename(id: UUID, to name: String) async throws -> LocalVoiceprintProfile {
    var registry = try await writable()
    guard registry.profiles.contains(where: { $0.id == id }) else {
      throw CoreFailure(code: "not_found", message: "No saved voiceprint has this ID.")
    }
    try registry.rename(id: id, to: name)
    try await save(registry)
    return registry.profiles.first { $0.id == id }!
  }

  /// Deletes one voiceprint; the file is rewritten without it.
  func remove(id: UUID) async throws {
    var registry = try await writable()
    guard registry.remove(id: id) else { throw CoreFailure(code: "not_found", message: "No saved voiceprint has this ID.") }
    try await save(registry)
  }

  /// Deletes every voiceprint, including an unreadable file (the user's explicit choice).
  func removeAll() throws {
    guard let url else { throw Self.noFolder }
    if FileManager.default.fileExists(atPath: url.path) { try FileManager.default.removeItem(at: url) }
    cached = .ready(LocalVoiceprintRegistry())
  }

  private static let noFolder = SpeakerDiarizationModel.unavailable("The Orvlet Engine has no data folder for voiceprints.")

  private func writable() async throws -> LocalVoiceprintRegistry {
    guard file != nil else { throw Self.noFolder }
    switch await state() {
    case .ready(let registry): return registry
    case .corrupt(let reason):
      throw CoreFailure(code: "conflict", message: "The voiceprint file is unreadable (\(reason)). Remove all voiceprints to start again.")
    }
  }

  private func save(_ registry: LocalVoiceprintRegistry) async throws {
    guard let file else { throw Self.noFolder }
    try await file.save(registry)
    cached = .ready(registry)
  }
}
