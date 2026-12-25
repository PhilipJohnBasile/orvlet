// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Darwin
import Foundation
import Testing
@testable import OrvletEngine

@Suite(.serialized) struct AutomaticPromptCacheStoreTests {
  private enum WriteFailure: Error { case expected }

  private func withStore(_ body: (AutomaticPromptCacheStore, URL) throws -> Void) throws {
    let state = FileManager.default.temporaryDirectory
      .appendingPathComponent("orvlet-prompt-tier-\(UUID().uuidString)", isDirectory: true)
    defer { try? FileManager.default.removeItem(at: state) }
    try FileManager.default.createDirectory(at: state, withIntermediateDirectories: true)
    try body(AutomaticPromptCacheStore(stateDirectory: state), state)
  }

  private func identity(_ key: String, partition: String = "tier-task", role: AutomaticPromptCacheIdentity.Role = .main)
    -> AutomaticPromptCacheIdentity {
    AutomaticPromptCacheIdentity(
      partition: PromptCachePartition(key: partition, salt: nil), cacheKey: key, role: role)
  }

  @Test func writesPrivateAtomicFilesAndReplacesOnlyTheSelectedEntry() throws {
    try withStore { store, state in
      let first = identity("model-a/upstream/policy-v3")
      let firstEntry = try store.save(first, estimatedBytes: 5) { url in
        try Data("first".utf8).write(to: url)
      }
      let file = try #require(try store.existing(first))
      var info = stat()
      #expect(lstat(file.path, &info) == 0 && info.st_mode & 0o777 == 0o600)
      #expect(lstat(store.folder.path, &info) == 0 && info.st_mode & 0o777 == 0o700)
      #expect(file.deletingLastPathComponent().path == state.appendingPathComponent("prompt-cache-tier").resolvingSymlinksInPath().path)
      #expect(try Data(contentsOf: file) == Data("first".utf8))
      #expect(!firstEntry.fileName.contains("tier-task") && !firstEntry.fileName.contains("model-a"))

      #expect(throws: WriteFailure.self) {
        try store.save(first, estimatedBytes: 4) { url in
          try Data("partial".utf8).write(to: url)
          throw WriteFailure.expected
        }
      }
      #expect(try Data(contentsOf: file) == Data("first".utf8), "a failed temporary write leaves the previous cache intact")

      let replacement = try store.save(first, estimatedBytes: 6) { url in
        try Data("second".utf8).write(to: url)
      }
      #expect(replacement.fileName == firstEntry.fileName)
      #expect(try Data(contentsOf: file) == Data("second".utf8))
      #expect(try store.list().count == 1)
    }
  }

  @Test func hashesAllPathMaterialAndRejectsSymlinkFoldersAndFiles() throws {
    try withStore { store, state in
      let regular = identity("identity", partition: "../outside")
      let path = try store.fileURL(for: regular)
      #expect(path.deletingLastPathComponent().path == store.folder.resolvingSymlinksInPath().path)
      #expect(!path.lastPathComponent.contains("outside"))
      #expect(path.lastPathComponent.hasSuffix(".safetensors"))
    }
  }

  @Test func refusesASymbolicLinkInPlaceOfTheCacheFolder() throws {
    let parent = FileManager.default.temporaryDirectory.appendingPathComponent("orvlet-prompt-tier-link-\(UUID().uuidString)")
    let target = parent.appendingPathComponent("target", isDirectory: true)
    let state = parent.appendingPathComponent("state", isDirectory: true)
    defer { try? FileManager.default.removeItem(at: parent) }
    try FileManager.default.createDirectory(at: target, withIntermediateDirectories: true)
    try FileManager.default.createDirectory(at: state, withIntermediateDirectories: true)
    try FileManager.default.createSymbolicLink(at: state.appendingPathComponent(AutomaticPromptCacheStore.folderName),
      withDestinationURL: target)
    let store = AutomaticPromptCacheStore(stateDirectory: state)
    #expect(throws: (any Error).self) { _ = try store.prepareFolder() }
    #expect(try FileManager.default.contentsOfDirectory(atPath: target.path).isEmpty)
  }

  @Test func rejectsASymbolicLinkAtAnEntryPathWithoutFollowingIt() throws {
    try withStore { store, _ in
      let item = identity("key")
      let target = FileManager.default.temporaryDirectory.appendingPathComponent("orvlet-cache-target-\(UUID().uuidString)")
      defer { try? FileManager.default.removeItem(at: target) }
      try Data("keep".utf8).write(to: target)
      let path = try store.fileURL(for: item)
      try FileManager.default.createSymbolicLink(at: path, withDestinationURL: target)
      #expect(throws: (any Error).self) { _ = try store.existing(item) }
      #expect(try Data(contentsOf: target) == Data("keep".utf8))
    }
  }

  @Test func clearUnlinksAValidCacheNameSymlinkWithoutDeletingItsTarget() throws {
    try withStore { store, _ in
      let item = identity("symlink-clear")
      let target = FileManager.default.temporaryDirectory.appendingPathComponent("orvlet-cache-clear-target-\(UUID().uuidString)")
      defer { try? FileManager.default.removeItem(at: target) }
      try Data("keep".utf8).write(to: target)
      let path = try store.fileURL(for: item)
      try FileManager.default.createSymbolicLink(at: path, withDestinationURL: target)

      try store.clear()

      var info = stat()
      #expect(lstat(path.path, &info) != 0)
      #expect(try Data(contentsOf: target) == Data("keep".utf8))
    }
  }

  @Test func removingAnEntryUnlinksItsSymbolicLinkWithoutFollowingIt() throws {
    try withStore { store, _ in
      let item = identity("symlink-remove")
      let target = FileManager.default.temporaryDirectory.appendingPathComponent("orvlet-cache-remove-target-\(UUID().uuidString)")
      defer { try? FileManager.default.removeItem(at: target) }
      try Data("keep".utf8).write(to: target)
      let path = try store.fileURL(for: item)
      try FileManager.default.createSymbolicLink(at: path, withDestinationURL: target)

      try store.remove(item)

      var info = stat()
      #expect(lstat(path.path, &info) != 0)
      #expect(try Data(contentsOf: target) == Data("keep".utf8))
    }
  }

  @Test func removesBothSpeculativeRolesOnlyForTheSelectedPartition() throws {
    try withStore { store, _ in
      let selected = PromptCachePartition(key: "selected", salt: nil)
      let other = PromptCachePartition(key: "other", salt: nil)
      let selectedDigest = AutomaticPromptCacheIdentity(partition: selected, cacheKey: "model/a").partitionDigest
      let otherDigest = AutomaticPromptCacheIdentity(partition: other, cacheKey: "model/a").partitionDigest
      let selectedTemporary = store.folder.appendingPathComponent(".tmp-\(selectedDigest)-\(UUID().uuidString).safetensors")
      let otherTemporary = store.folder.appendingPathComponent(".tmp-\(otherDigest)-\(UUID().uuidString).safetensors")
      let records = [
        AutomaticPromptCacheIdentity(partition: selected, cacheKey: "model/a", role: .main),
        AutomaticPromptCacheIdentity(partition: selected, cacheKey: "model/a", role: .draft),
        AutomaticPromptCacheIdentity(partition: selected, cacheKey: "model/b", role: .main),
        AutomaticPromptCacheIdentity(partition: other, cacheKey: "model/a", role: .main),
      ]
      for (index, item) in records.enumerated() {
        let value = Data([UInt8(index + 1)])
        try store.save(item, estimatedBytes: 1) { try value.write(to: $0) }
      }
      try Data("partial selected write".utf8).write(to: selectedTemporary)
      try Data("partial other write".utf8).write(to: otherTemporary)
      try store.remove(partition: selected)
      #expect(try store.existing(records[0]) == nil)
      #expect(try store.existing(records[1]) == nil)
      #expect(try store.existing(records[2]) == nil)
      #expect(try store.existing(records[3]) != nil)
      #expect(!FileManager.default.fileExists(atPath: selectedTemporary.path))
      #expect(FileManager.default.fileExists(atPath: otherTemporary.path))
      try store.clear()
      #expect(!FileManager.default.fileExists(atPath: otherTemporary.path))
    }
  }

  @Test func keepsTheAutomaticTierBoundedAndRejectsOversizedSnapshots() throws {
    try withStore { store, _ in
      var oversizedWriterCalled = false
      #expect(throws: (any Error).self) {
        try store.save(identity("oversized"), estimatedBytes: AutomaticPromptCacheStore.maximumFileBytes + 1) { _ in
          oversizedWriterCalled = true
        }
      }
      #expect(!oversizedWriterCalled)

      for index in 0...AutomaticPromptCacheStore.maximumCount {
        let item = identity("cache-key-\(index)", partition: "partition-\(index)")
        let byte = Data([UInt8(index & 0xff)])
        try store.save(item, estimatedBytes: 1) { try byte.write(to: $0) }
      }
      #expect(try store.list().count == AutomaticPromptCacheStore.maximumCount)
      #expect(try store.existing(identity("cache-key-\(AutomaticPromptCacheStore.maximumCount)",
        partition: "partition-\(AutomaticPromptCacheStore.maximumCount)")) != nil)
      try store.clear()
      #expect(try store.list().isEmpty)
    }
  }

  @Test func quotaTrimmingPreservesBothProtectedSpeculativeSnapshots() throws {
    try withStore { store, _ in
      let partition = PromptCachePartition(key: "pair-quota", salt: nil)
      let main = AutomaticPromptCacheIdentity(partition: partition, cacheKey: "model/draft", role: .main)
      let draft = AutomaticPromptCacheIdentity(partition: partition, cacheKey: "model/draft", role: .draft)
      try store.save(main, estimatedBytes: 1) { try Data([1]).write(to: $0) }
      let mainURL = try #require(try store.existing(main))
      try FileManager.default.setAttributes([.modificationDate: Date(timeIntervalSince1970: 1)],
        ofItemAtPath: mainURL.path)
      for index in 0..<(AutomaticPromptCacheStore.maximumCount - 1) {
        let other = identity("filler-\(index)", partition: "filler-\(index)")
        try store.save(other, estimatedBytes: 1) { try Data([UInt8(index + 2)]).write(to: $0) }
      }

      try store.save(draft, estimatedBytes: 1,
        protecting: [main.fileName, draft.fileName]) { try Data([99]).write(to: $0) }

      #expect(try store.existing(main) != nil)
      #expect(try store.existing(draft) != nil)
      #expect(try store.list().count == AutomaticPromptCacheStore.maximumCount)
    }
  }

  @Test func refusesPersistenceWhenFreeCapacityCannotBeVerified() throws {
    let state = FileManager.default.temporaryDirectory
      .appendingPathComponent("orvlet-prompt-tier-capacity-\(UUID().uuidString)", isDirectory: true)
    defer { try? FileManager.default.removeItem(at: state) }
    let store = AutomaticPromptCacheStore(stateDirectory: state, readAvailableCapacity: { _ in nil })
    var writerCalled = false
    #expect(throws: (any Error).self) {
      try store.save(identity("capacity-unavailable"), estimatedBytes: 1) { _ in writerCalled = true }
    }
    #expect(!writerCalled)
    #expect(try store.list().isEmpty)
  }
}
