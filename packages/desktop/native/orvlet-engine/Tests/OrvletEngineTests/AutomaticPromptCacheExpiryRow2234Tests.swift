// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

// Run with: node packages/desktop/scripts/run-orvlet-engine-swift.mjs test --filter AutomaticPromptCacheExpiryRow2234Tests
// specs/orvlet-engine-cache-and-reasoning.md, "Cold snapshot expiry and backups": snapshots unused
// for 14 days are removed when the engine starts, and the cold-tier folder is excluded from Time
// Machine through an injectable port, so tests never touch the owner's real backup settings.

import Foundation
import Testing
@testable import OrvletEngine

@Suite(.serialized) struct AutomaticPromptCacheExpiryRow2234Tests {
  private func withStore(_ exclude: AutomaticPromptCacheStore.BackupExclusion? = nil,
    _ body: (AutomaticPromptCacheStore, URL) throws -> Void) throws {
    let state = FileManager.default.temporaryDirectory
      .appendingPathComponent("orvlet-prompt-tier-expiry-\(UUID().uuidString)", isDirectory: true)
    defer { try? FileManager.default.removeItem(at: state) }
    try FileManager.default.createDirectory(at: state, withIntermediateDirectories: true)
    let excluded = ExclusionRecorder()
    let store = AutomaticPromptCacheStore(stateDirectory: state,
      excludeFromBackups: exclude ?? { url in excluded.recorded.append(url.path) })
    try body(store, state)
  }

  private func identity(_ key: String) -> AutomaticPromptCacheIdentity {
    AutomaticPromptCacheIdentity(partition: PromptCachePartition(key: "expiry-task", salt: nil), cacheKey: key)
  }

  private final class ExclusionRecorder: @unchecked Sendable {
    private let lock = NSLock()
    private var paths: [String] = []
    var recorded: [String] {
      get { lock.withLock { paths } }
      set { lock.withLock { paths = newValue } }
    }
  }

  @Test func theColdTierFolderIsExcludedFromBackupsThroughTheInjectedPort() throws {
    let recorder = ExclusionRecorder()
    try withStore({ url in recorder.recorded.append(url.path) }) { store, _ in
      _ = try store.prepareFolder()
      // The port receives the real cold-tier folder, once per store instance; the default OS
      // exclusion (Time Machine settings the owner keeps) is never reached from this test.
      #expect(recorder.recorded == [store.folder.resolvingSymlinksInPath().path])
      _ = try store.prepareFolder()
      #expect(recorder.recorded.count == 1, "the exclusion is applied once per store instance")
    }
  }

  @Test func aFailingExclusionPortFailsTheFolderPreparation() throws {
    try withStore({ _ in throw EngineAPIFailure.invalid("backup exclusion refused") }) { store, _ in
      do {
        _ = try store.prepareFolder()
        Issue.record("a refused backup exclusion must fail folder preparation")
      } catch let failure as EngineAPIFailure {
        #expect(failure.message.contains("excluded from backups"))
      }
    }
  }

  @Test func snapshotsUnusedForFourteenDaysAreRemovedAndFreshOnesAreKept() throws {
    try withStore { store, _ in
      let old = identity("model-a/old-snapshot")
      let fresh = identity("model-a/fresh-snapshot")
      let scratch = store.folder.appendingPathComponent(".tmp-\(String(repeating: "a", count: 64))-\(UUID().uuidString).safetensors")
      try store.save(old, estimatedBytes: 4) { url in try Data("old!".utf8).write(to: url) }
      try store.save(fresh, estimatedBytes: 5) { url in try Data("fresh".utf8).write(to: url) }
      try FileManager.default.createDirectory(at: store.folder, withIntermediateDirectories: true)
      try Data("scratch".utf8).write(to: scratch)

      let calendar = Calendar(identifier: .gregorian)
      let fifteenDaysAgo = calendar.date(byAdding: .day, value: -15, to: Date())!
      try FileManager.default.setAttributes([.modificationDate: fifteenDaysAgo],
        ofItemAtPath: try #require(try store.existing(old)).path)

      let cutoff = Date(timeIntervalSinceNow: -AutomaticPromptCacheStore.snapshotExpirySeconds)
      #expect(AutomaticPromptCacheStore.snapshotExpirySeconds == 14 * 24 * 60 * 60)
      #expect(try store.removeSnapshotsUnused(since: cutoff) == 1)
      #expect(try store.existing(old) == nil, "a snapshot unused for over 14 days is removed")
      #expect(try store.existing(fresh) != nil, "a snapshot used within 14 days is kept")
      #expect(FileManager.default.fileExists(atPath: scratch.path), "expiry never removes scratch files")
    }
  }

  @Test func theSweepRemovesExactlyTheFilesOlderThanTheCutoff() throws {
    try withStore { store, _ in
      let barely = identity("model-a/barely-old")
      try store.save(barely, estimatedBytes: 4) { url in try Data("edge".utf8).write(to: url) }
      let justInside = Date(timeIntervalSinceNow: -AutomaticPromptCacheStore.snapshotExpirySeconds + 60)
      try FileManager.default.setAttributes([.modificationDate: justInside],
        ofItemAtPath: try #require(try store.existing(barely)).path)
      let cutoff = Date(timeIntervalSinceNow: -AutomaticPromptCacheStore.snapshotExpirySeconds)
      #expect(try store.removeSnapshotsUnused(since: cutoff) == 0)
    }
  }

  @Test func theEngineHostExpiresColdSnapshotsWhenTheTierExists() async throws {
    let state = FileManager.default.temporaryDirectory
      .appendingPathComponent("orvlet-prompt-tier-host-\(UUID().uuidString)", isDirectory: true)
    defer { try? FileManager.default.removeItem(at: state) }
    try FileManager.default.createDirectory(at: state, withIntermediateDirectories: true)
    let folder = state.appendingPathComponent(AutomaticPromptCacheStore.folderName, isDirectory: true)
    try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
    let staleName = String(repeating: "b", count: 64) + "-" + String(repeating: "c", count: 64) + ".safetensors"
    let stale = folder.appendingPathComponent(staleName, isDirectory: false)
    try Data("stale".utf8).write(to: stale)
    let fifteenDaysAgo = Calendar(identifier: .gregorian).date(byAdding: .day, value: -15, to: Date())!
    try FileManager.default.setAttributes([.modificationDate: fifteenDaysAgo], ofItemAtPath: stale.path)

    var options = EngineOptions()
    options.automaticPromptCachePersistence = true
    options.stateDirectory = state.path
    options.home = "/nonexistent"
    let host = EngineModelHost(governor: EngineGovernor(observeSystem: false), options: options)
    await host.expireColdSnapshots()
    #expect(!FileManager.default.fileExists(atPath: stale.path), "engine start removes 14-day-old cold snapshots")

    // With persistence off there is no store and the sweep changes nothing on disk.
    try Data("stale".utf8).write(to: stale)
    try FileManager.default.setAttributes([.modificationDate: fifteenDaysAgo], ofItemAtPath: stale.path)
    var offOptions = EngineOptions()
    offOptions.home = "/nonexistent"
    offOptions.stateDirectory = state.path
    let offHost = EngineModelHost(governor: EngineGovernor(observeSystem: false), options: offOptions)
    await offHost.expireColdSnapshots()
    #expect(FileManager.default.fileExists(atPath: stale.path))
  }
}
