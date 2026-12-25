// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation

/// A user-named speaker centroid. The vector is stored only when the user explicitly creates or
/// updates a voiceprint; source audio and transcript text are not part of this value.
struct LocalVoiceprintProfile: Codable, Sendable, Equatable, Identifiable {
  let id: UUID
  var displayName: String
  var centroid: [Float]
  var sampleCount: Int
  /// The person the user confirmed consented to this voiceprint, and when. Absent in profiles saved
  /// before consent was recorded; the engine API always sets both.
  let consentPerson: String?
  let consentConfirmedAt: Double?

  init(id: UUID = UUID(), displayName: String, centroid: [Float], sampleCount: Int = 1,
    consentPerson: String? = nil, consentConfirmedAt: Double? = nil) throws {
    let name = displayName.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !name.isEmpty, name.count <= 80, !name.unicodeScalars.contains(where: CharacterSet.controlCharacters.contains) else {
      throw LocalAPIInputError.invalid("A speaker profile name must contain 1 to 80 printable characters.")
    }
    guard sampleCount > 0, sampleCount <= 1_000_000 else {
      throw LocalAPIInputError.invalid("A speaker profile has an invalid sample count.")
    }
    self.id = id
    self.displayName = name
    self.centroid = try Self.normalized(centroid)
    self.sampleCount = sampleCount
    if let consentPerson { _ = try Self.validatedName(consentPerson) }
    guard consentConfirmedAt?.isFinite ?? true else {
      throw LocalAPIInputError.invalid("A speaker profile has an invalid consent time.")
    }
    self.consentPerson = consentPerson?.trimmingCharacters(in: .whitespacesAndNewlines)
    self.consentConfirmedAt = consentConfirmedAt
  }

  private enum CodingKeys: String, CodingKey { case id, displayName, centroid, sampleCount, consentPerson, consentConfirmedAt }

  init(from decoder: Decoder) throws {
    let values = try decoder.container(keyedBy: CodingKeys.self)
    try self.init(
      id: values.decode(UUID.self, forKey: .id),
      displayName: values.decode(String.self, forKey: .displayName),
      centroid: values.decode([Float].self, forKey: .centroid),
      sampleCount: values.decode(Int.self, forKey: .sampleCount),
      consentPerson: values.decodeIfPresent(String.self, forKey: .consentPerson),
      consentConfirmedAt: values.decodeIfPresent(Double.self, forKey: .consentConfirmedAt))
  }

  func encode(to encoder: Encoder) throws {
    var values = encoder.container(keyedBy: CodingKeys.self)
    try values.encode(id, forKey: .id)
    try values.encode(displayName, forKey: .displayName)
    try values.encode(centroid, forKey: .centroid)
    try values.encode(sampleCount, forKey: .sampleCount)
    try values.encodeIfPresent(consentPerson, forKey: .consentPerson)
    try values.encodeIfPresent(consentConfirmedAt, forKey: .consentConfirmedAt)
  }

  mutating func rename(_ name: String) throws {
    let checked = try Self.validatedName(name)
    displayName = checked
  }

  mutating func incorporate(_ newCentroid: [Float]) throws {
    guard sampleCount < 1_000_000 else {
      throw LocalAPIInputError.invalid("This speaker profile has reached its sample limit.")
    }
    let incoming = try Self.normalized(newCentroid)
    guard incoming.count == centroid.count else {
      throw LocalAPIInputError.invalid("Speaker voiceprints have incompatible vector dimensions.")
    }
    let count = Float(sampleCount)
    let nextCount = Float(sampleCount + 1)
    centroid = try Self.normalized(zip(centroid, incoming).map { pair in (pair.0 * count + pair.1) / nextCount })
    sampleCount += 1
  }

  private static func validatedName(_ name: String) throws -> String {
    let trimmed = name.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty, trimmed.count <= 80, !trimmed.unicodeScalars.contains(where: CharacterSet.controlCharacters.contains) else {
      throw LocalAPIInputError.invalid("A speaker profile name must contain 1 to 80 printable characters.")
    }
    return trimmed
  }

  static func normalized(_ vector: [Float]) throws -> [Float] {
    guard !vector.isEmpty, vector.count <= 16_384, vector.allSatisfy(\.isFinite) else {
      throw LocalAPIInputError.invalid("A speaker voiceprint must be a finite, nonempty vector.")
    }
    let squaredNorm = vector.reduce(Float.zero) { $0 + $1 * $1 }
    guard squaredNorm.isFinite, squaredNorm > 0 else {
      throw LocalAPIInputError.invalid("A speaker voiceprint must have nonzero magnitude.")
    }
    let magnitude = sqrt(squaredNorm)
    guard magnitude.isFinite, magnitude > 0 else {
      throw LocalAPIInputError.invalid("A speaker voiceprint must have nonzero magnitude.")
    }
    return vector.map { $0 / magnitude }
  }
}

struct LocalVoiceprintSuggestion: Sendable, Equatable {
  let profileID: UUID
  let displayName: String
  /// Cosine distance between unit-normalized centroids; valid range is 0...2.
  let distance: Float
}

/// Persistent profile values and deterministic matching policy, independent of any inference SDK.
/// A caller must supply a locally reviewed distance threshold and separation margin; this type does
/// not invent a confidence cutoff or silently assign a name.
struct LocalVoiceprintRegistry: Codable, Sendable, Equatable {
  static let currentFormatVersion = 1
  static let maximumProfiles = 1_000

  private(set) var formatVersion: Int
  private(set) var profiles: [LocalVoiceprintProfile]

  init() {
    formatVersion = Self.currentFormatVersion
    profiles = []
  }

  private enum CodingKeys: String, CodingKey { case formatVersion, profiles }

  init(from decoder: Decoder) throws {
    let values = try decoder.container(keyedBy: CodingKeys.self)
    let version = try values.decode(Int.self, forKey: .formatVersion)
    let entries = try values.decode([LocalVoiceprintProfile].self, forKey: .profiles)
    guard version == Self.currentFormatVersion else {
      throw LocalAPIInputError.invalid("The local speaker profile store has an unsupported format version.")
    }
    try Self.validate(entries)
    formatVersion = version
    profiles = entries
  }

  mutating func add(name: String, centroid: [Float], consentPerson: String? = nil,
    consentConfirmedAt: Double? = nil) throws -> LocalVoiceprintProfile {
    guard profiles.count < Self.maximumProfiles else {
      throw LocalAPIInputError.invalid("The local speaker profile limit has been reached.")
    }
    let profile = try LocalVoiceprintProfile(displayName: name, centroid: centroid,
      consentPerson: consentPerson, consentConfirmedAt: consentConfirmedAt)
    if let dimension = profiles.first?.centroid.count, dimension != profile.centroid.count {
      throw LocalAPIInputError.invalid("Speaker voiceprints have incompatible vector dimensions.")
    }
    profiles.append(profile)
    return profile
  }

  mutating func rename(id: UUID, to name: String) throws {
    guard let index = profiles.firstIndex(where: { $0.id == id }) else {
      throw LocalAPIInputError.invalid("The local speaker profile was not found.")
    }
    try profiles[index].rename(name)
  }

  mutating func incorporate(id: UUID, centroid: [Float]) throws {
    guard let index = profiles.firstIndex(where: { $0.id == id }) else {
      throw LocalAPIInputError.invalid("The local speaker profile was not found.")
    }
    try profiles[index].incorporate(centroid)
  }

  @discardableResult
  mutating func remove(id: UUID) -> Bool {
    let originalCount = profiles.count
    profiles.removeAll { $0.id == id }
    return profiles.count != originalCount
  }

  /// Returns a suggestion only if the caller provides an explicitly accepted threshold and the
  /// best candidate is separated from the runner-up. A caller still presents the suggestion for
  /// confirmation before changing a transcript label.
  func suggestion(
    for centroid: [Float],
    maximumDistance: Float,
    minimumSeparation: Float
  ) throws -> LocalVoiceprintSuggestion? {
    guard maximumDistance.isFinite, (0...2).contains(maximumDistance),
      minimumSeparation.isFinite, (0...2).contains(minimumSeparation) else {
      throw LocalAPIInputError.invalid("Speaker matching needs a finite distance threshold and separation margin from 0 to 2.")
    }
    let distances = try distances(for: centroid)
    guard let best = distances.first, best.distance <= maximumDistance else { return nil }
    if let runnerUp = distances.dropFirst().first,
      runnerUp.distance - best.distance < minimumSeparation {
      return nil
    }
    return best
  }

  /// Every same-dimension profile's cosine distance to `centroid`, nearest first.
  func distances(for centroid: [Float]) throws -> [LocalVoiceprintSuggestion] {
    let candidate = try LocalVoiceprintProfile.normalized(centroid)
    return profiles.compactMap { profile -> LocalVoiceprintSuggestion? in
      guard profile.centroid.count == candidate.count else { return nil }
      let dot = zip(candidate, profile.centroid).reduce(Float.zero) { $0 + $1.0 * $1.1 }
      guard dot.isFinite else { return nil }
      let distance = min(2, max(0, 1 - dot))
      return LocalVoiceprintSuggestion(profileID: profile.id, displayName: profile.displayName, distance: distance)
    }.sorted { left, right in
      if left.distance == right.distance { return left.profileID.uuidString < right.profileID.uuidString }
      return left.distance < right.distance
    }
  }

  private static func validate(_ entries: [LocalVoiceprintProfile]) throws {
    guard entries.count <= maximumProfiles, Set(entries.map(\.id)).count == entries.count else {
      throw LocalAPIInputError.invalid("The local speaker profile store has too many profiles or duplicate IDs.")
    }
    let dimensions = Set(entries.map { $0.centroid.count })
    guard dimensions.count <= 1 else {
      throw LocalAPIInputError.invalid("The local speaker profile store has incompatible vector dimensions.")
    }
    for profile in entries {
      _ = try LocalVoiceprintProfile(
        id: profile.id,
        displayName: profile.displayName,
        centroid: profile.centroid,
        sampleCount: profile.sampleCount)
    }
  }
}
