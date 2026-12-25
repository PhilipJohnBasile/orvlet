// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import Testing
@testable import OrvletEngine

@Suite struct SpeakerKitVoiceprintRow1190Tests {
  @Test func labelsAndAveragesOnlyExplicitlyAddedCentroids() throws {
    var registry = LocalVoiceprintRegistry()
    let profile = try registry.add(name: "  Ada  ", centroid: [3, 4])
    #expect(profile.displayName == "Ada")
    #expect(abs(profile.centroid[0] - 0.6) < 0.0001)
    #expect(abs(profile.centroid[1] - 0.8) < 0.0001)

    try registry.incorporate(id: profile.id, centroid: [0, 1])
    let updated = try #require(registry.profiles.first)
    #expect(updated.sampleCount == 2)
    #expect(abs(updated.centroid[0] - 0.31622776) < 0.0001)
    #expect(abs(updated.centroid[1] - 0.9486833) < 0.0001)
  }

  @Test func suggestionsRequireThresholdAndAnUnambiguousWinner() throws {
    var registry = LocalVoiceprintRegistry()
    let ada = try registry.add(name: "Ada", centroid: [1, 0])
    _ = try registry.add(name: "Grace", centroid: [0, 1])

    let match = try registry.suggestion(for: [0.99, 0.01], maximumDistance: 0.1, minimumSeparation: 0.1)
    #expect(match?.profileID == ada.id)
    #expect(match?.displayName == "Ada")
    #expect((match?.distance ?? 2) < 0.1)

    #expect(try registry.suggestion(for: [-1, 0], maximumDistance: 0.1, minimumSeparation: 0) == nil)

    var ambiguous = LocalVoiceprintRegistry()
    _ = try ambiguous.add(name: "Ada", centroid: [1, 0])
    _ = try ambiguous.add(name: "Grace", centroid: [1, 0.01])
    #expect(try ambiguous.suggestion(for: [1, 0], maximumDistance: 0.1, minimumSeparation: 0.1) == nil)
  }

  @Test func labelsCanBeRenamedAndProfilesRemoved() throws {
    var registry = LocalVoiceprintRegistry()
    let profile = try registry.add(name: "First name", centroid: [1, 2, 3])
    try registry.rename(id: profile.id, to: "Preferred name")
    #expect(registry.profiles.first?.displayName == "Preferred name")
    let removed = registry.remove(id: profile.id)
    #expect(removed)
    #expect(registry.profiles.isEmpty)
    let removedAgain = registry.remove(id: profile.id)
    #expect(!removedAgain)
  }

  @Test func rejectsInvalidNamesVectorsThresholdsAndDimensions() throws {
    #expect(throws: LocalAPIInputError.self) { try LocalVoiceprintProfile(displayName: "\n", centroid: [1]) }
    #expect(throws: LocalAPIInputError.self) { try LocalVoiceprintProfile(displayName: "Ada", centroid: []) }
    #expect(throws: LocalAPIInputError.self) { try LocalVoiceprintProfile(displayName: "Ada", centroid: [0, 0]) }
    #expect(throws: LocalAPIInputError.self) { try LocalVoiceprintProfile(displayName: "Ada", centroid: [.infinity]) }

    var registry = LocalVoiceprintRegistry()
    let profile = try registry.add(name: "Ada", centroid: [1, 0])
    #expect(throws: LocalAPIInputError.self) { try registry.incorporate(id: profile.id, centroid: [1, 0, 0]) }
    #expect(throws: LocalAPIInputError.self) {
      _ = try registry.suggestion(for: [1, 0], maximumDistance: .nan, minimumSeparation: 0)
    }
    #expect(try registry.suggestion(for: [1], maximumDistance: 0.1, minimumSeparation: 0) == nil)
  }

  @Test func rejectsUnsupportedRegistryVersionsAndDuplicateIDs() throws {
    let duplicateID = try #require(UUID(uuidString: "00000000-0000-0000-0000-000000000001"))
    let duplicate = try LocalVoiceprintProfile(
      id: duplicateID,
      displayName: "Ada", centroid: [1])
    let invalidDuplicateStore = Data(#"{"formatVersion":1,"profiles":[{"id":"00000000-0000-0000-0000-000000000001","displayName":"Ada","centroid":[1.0],"sampleCount":1},{"id":"00000000-0000-0000-0000-000000000001","displayName":"Grace","centroid":[1.0],"sampleCount":1}]}"#.utf8)
    #expect(throws: LocalAPIInputError.self) { try JSONDecoder().decode(LocalVoiceprintRegistry.self, from: invalidDuplicateStore) }
    let unsupported = Data(#"{"formatVersion":99,"profiles":[]}"#.utf8)
    #expect(throws: LocalAPIInputError.self) { try JSONDecoder().decode(LocalVoiceprintRegistry.self, from: unsupported) }
    #expect(duplicate.sampleCount == 1)
  }

  @Test func localStorePersistsProfilesWithPrivatePermissions() async throws {
    let directory = FileManager.default.temporaryDirectory.appendingPathComponent("voiceprint-test-\(UUID().uuidString)", isDirectory: true)
    defer { try? FileManager.default.removeItem(at: directory) }
    let file = directory.appendingPathComponent("voiceprints.json")
    let store = LocalVoiceprintProfileFileStore(fileURL: file)
    #expect(try await store.load().profiles.isEmpty)

    var registry = LocalVoiceprintRegistry()
    let profile = try registry.add(name: "Ada", centroid: [1, 2, 3])
    try await store.save(registry)
    try registry.rename(id: profile.id, to: "Ada Lovelace")
    try await store.save(registry)

    let restored = try await store.load()
    #expect(restored.profiles.count == 1)
    #expect(restored.profiles.first?.displayName == "Ada Lovelace")
    let attributes = try FileManager.default.attributesOfItem(atPath: file.path)
    #expect((attributes[.posixPermissions] as? NSNumber)?.intValue == 0o600)
  }

  @Test func corruptLocalStoreIsNotSilentlyReset() async throws {
    let directory = FileManager.default.temporaryDirectory.appendingPathComponent("voiceprint-corrupt-test-\(UUID().uuidString)", isDirectory: true)
    defer { try? FileManager.default.removeItem(at: directory) }
    try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
    let file = directory.appendingPathComponent("voiceprints.json")
    let bytes = Data(#"{"formatVersion":99,"profiles":[]}"#.utf8)
    try bytes.write(to: file)
    let store = LocalVoiceprintProfileFileStore(fileURL: file)

    await #expect(throws: LocalAPIInputError.self) { try await store.load() }
    #expect(try Data(contentsOf: file) == bytes)
  }
}
