// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import CryptoKit
import Darwin
import Foundation
#if !ORVLET_BLOB_CACHE_STANDALONE
import Testing
@testable import OrvletEngine
#endif

private struct BlobFixture {
  let root: URL; let models: URL; let state: URL; let installed: URL
  let bytes = Data("Disposable synthetic model bytes".utf8)
  var sha: String { SHA256.hash(data: bytes).map { String(format: "%02x", $0) }.joined() }
  var cached: URL { state.appendingPathComponent("model-blobs").appendingPathComponent(sha) }
  var source: URL { installed.appendingPathComponent("weights.safetensors") }
  init() throws {
    root = FileManager.default.temporaryDirectory.resolvingSymlinksInPath()
      .appendingPathComponent("orvlet-row1101-" + UUID().uuidString)
    models = root.appendingPathComponent("models"); state = root.appendingPathComponent("state")
    installed = models.appendingPathComponent("synthetic")
    for directory in [installed, state] { try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true) }
    try bytes.write(to: source)
    try manifest()
  }
  func manifest(path: String = "weights.safetensors", sha256: String? = nil) throws {
    let data = try JSONSerialization.data(withJSONObject: ["files": [["path": path, "size": bytes.count, "sha256": sha256 ?? sha]]])
    try data.write(to: installed.appendingPathComponent(".orvlet-model.json"))
  }
  func retain() async {
    await OwnedModelBlobCache.retain([.init(path: "weights.safetensors", size: Int64(bytes.count), sha256: sha)],
      installed: installed, models: models, state: state)
  }
  func removeFixtureModel() throws { try FileManager.default.removeItem(at: installed) }
  func clean() { try? FileManager.default.removeItem(at: root) }
}
private func require(_ value: Bool, _ message: String) throws {
  if !value { throw NSError(domain: "OwnedModelBlobCacheTests", code: 1, userInfo: [NSLocalizedDescriptionKey: message]) }
}
private func referencedAndOrphaned() async throws {
  let f = try BlobFixture(); defer { f.clean() }
  await f.retain()
  try require(await OwnedModelBlobCache.lookup(sha256: f.sha, size: Int64(f.bytes.count), models: f.models, state: f.state) == f.cached, "owned verified blob is reusable")
  try require(await OwnedModelBlobCache.prune(models: f.models, state: f.state) == 0, "installed reference protects blob")
  try require(try Data(contentsOf: f.source) == f.bytes, "retention does not change installed bytes")
  try f.removeFixtureModel()
  try require(await OwnedModelBlobCache.prune(models: f.models, state: f.state, enabled: false) == 0, "opt-out protects orphan")
  try require(await OwnedModelBlobCache.prune(models: f.models, state: f.state) == 1, "only unreferenced owned blob is removed")
  try require(!FileManager.default.fileExists(atPath: f.cached.path), "orphan cache link was reclaimed")
  try require(await OwnedModelBlobCache.prune(models: f.models, state: f.state) == 0, "pruning is idempotent")
}
private func uncertainReferences() async throws {
  for kind in ["malformed", "traversal", "bad-hash", "unknown-folder", "staging", "symlink", "missing-file"] {
    let f = try BlobFixture(); defer { f.clean() }; await f.retain()
    // Remove only the synthetic weight's own reference; every uncertainty must preserve cache.
    switch kind {
    case "malformed": try Data("{".utf8).write(to: f.installed.appendingPathComponent(".orvlet-model.json"))
    case "traversal": try f.manifest(path: "../outside")
    case "bad-hash": try f.manifest(sha256: "untrusted")
    case "unknown-folder": try FileManager.default.createDirectory(at: f.models.appendingPathComponent("imported"), withIntermediateDirectories: false)
    case "staging":
      let path = f.models.appendingPathComponent(".orvlet-downloads/pending")
      try FileManager.default.createDirectory(at: path, withIntermediateDirectories: true)
    case "symlink":
      try FileManager.default.removeItem(at: f.source)
      try FileManager.default.createSymbolicLink(at: f.source, withDestinationURL: f.cached)
    default: try FileManager.default.removeItem(at: f.source)
    }
    try require(await OwnedModelBlobCache.prune(models: f.models, state: f.state) == 0, "uncertain reference refused: " + kind)
    try require(FileManager.default.fileExists(atPath: f.cached.path), "uncertain blob preserved: " + kind)
  }
}
private func uncertainOwnership() async throws {
  for kind in ["changed", "unindexed", "broken-index", "symlink-cache", "root-replaced", "extra-link", "lock-busy", "index-symlink", "restored-timestamp"] {
    let f = try BlobFixture(); defer { f.clean() }; await f.retain(); try f.removeFixtureModel()
    var heldLock: Int32 = -1
    defer { if heldLock >= 0 { flock(heldLock, LOCK_UN); close(heldLock) } }
    switch kind {
    case "changed": try Data("User changed cache bytes".utf8).write(to: f.cached)
    case "restored-timestamp":
      var original = stat(); try require(lstat(f.cached.path, &original) == 0, "capture synthetic identity")
      try Data(repeating: 0x58, count: f.bytes.count).write(to: f.cached)
      let descriptor = open(f.cached.path, O_RDWR)
      try require(descriptor >= 0, "open changed synthetic blob")
      var times = [original.st_atimespec, original.st_mtimespec]
      let restored = times.withUnsafeMutableBufferPointer { futimens(descriptor, $0.baseAddress) }
      close(descriptor); try require(restored == 0, "restore synthetic modification time")
    case "unindexed":
      try Data("Unindexed user file".utf8).write(to: f.cached.deletingLastPathComponent().appendingPathComponent("unknown"))
    case "broken-index": try Data("{}".utf8).write(to: f.cached.deletingLastPathComponent().appendingPathComponent("ownership.json"))
    case "symlink-cache":
      let cache = f.cached.deletingLastPathComponent(), outside = f.root.appendingPathComponent("outside")
      try FileManager.default.moveItem(at: cache, to: outside)
      try FileManager.default.createSymbolicLink(at: cache, withDestinationURL: outside)
    case "index-symlink":
      let index = f.cached.deletingLastPathComponent().appendingPathComponent("ownership.json")
      let outside = f.root.appendingPathComponent("index-outside")
      try FileManager.default.moveItem(at: index, to: outside)
      try FileManager.default.createSymbolicLink(at: index, withDestinationURL: outside)
    case "root-replaced":
      try FileManager.default.moveItem(at: f.models, to: f.root.appendingPathComponent("old-models"))
      try FileManager.default.createDirectory(at: f.models, withIntermediateDirectories: false)
    case "extra-link": try FileManager.default.linkItem(at: f.cached, to: f.root.appendingPathComponent("user-link"))
    default:
      heldLock = open(f.cached.deletingLastPathComponent().appendingPathComponent("lock").path, O_RDWR)
      try require(heldLock >= 0 && flock(heldLock, LOCK_EX | LOCK_NB) == 0, "synthetic cache lock held")
    }
    let removed = await OwnedModelBlobCache.prune(models: f.models, state: f.state)
    if kind == "unindexed" {
      try require(removed == 1, "known orphan is reclaimed without adopting unknown file")
      try require(FileManager.default.fileExists(atPath: f.cached.deletingLastPathComponent().appendingPathComponent("unknown").path), "unknown file preserved")
    } else {
      try require(removed == 0, "uncertain ownership refused: " + kind)
      try require(FileManager.default.fileExists(atPath: f.cached.path), "uncertain bytes preserved: " + kind)
    }
  }
}
private func admissionRefusesUnverifiedOrForeignData() async throws {
  let f = try BlobFixture(); defer { f.clean() }
  await OwnedModelBlobCache.retain([.init(path: "weights.safetensors", size: Int64(f.bytes.count), sha256: String(repeating: "a", count: 64))], installed: f.installed, models: f.models, state: f.state)
  try require(await OwnedModelBlobCache.lookup(sha256: String(repeating: "a", count: 64), size: Int64(f.bytes.count), models: f.models, state: f.state) == nil, "unverified bytes not cached")
  await f.retain()
  try require(await OwnedModelBlobCache.lookup(sha256: f.sha, size: 1, models: f.models, state: f.state) == nil, "wrong size refused")
  try require(await OwnedModelBlobCache.lookup(sha256: "../escape", size: 1, models: f.models, state: f.state) == nil, "unsafe key refused")
  let outside = f.root.appendingPathComponent("outside"); try f.bytes.write(to: outside)
  await OwnedModelBlobCache.retain([.init(path: "outside", size: Int64(f.bytes.count), sha256: f.sha)], installed: f.root, models: f.models, state: f.state)
  try require(try Data(contentsOf: outside) == f.bytes, "outside source preserved")
  try require(await OwnedModelBlobCache.prune(models: f.models, state: nil) == 0, "absent state cannot prune")
}

private func boundedAndCancelledMaintenance() async throws {
  let f = try BlobFixture(); defer { f.clean() }
  var files: [OwnedModelBlobCache.File] = []
  for number in 0..<17 {
    let bytes = Data("Disposable extra blob \(number)".utf8), path = "extra-\(number)"
    let sha = SHA256.hash(data: bytes).map { String(format: "%02x", $0) }.joined()
    try bytes.write(to: f.installed.appendingPathComponent(path))
    files.append(.init(path: path, size: Int64(bytes.count), sha256: sha))
  }
  await OwnedModelBlobCache.retain(files, installed: f.installed, models: f.models, state: f.state)
  try f.removeFixtureModel()
  // A fresh install whose models directory does not exist yet is not a refusal.
  let fresh = f.root.appendingPathComponent("not-created-yet")
  try require(await OwnedModelBlobCache.deduplicate(models: fresh, state: f.state, minimumBytes: 1) == OwnedModelBlobCache.Outcome(),
    "a missing models directory has nothing to merge and is not refused")
  let cancelled = Task {
    withUnsafeCurrentTask { $0?.cancel() }
    return await OwnedModelBlobCache.prune(models: f.models, state: f.state)
  }
  try require(await cancelled.value == 0, "already-cancelled maintenance preserves every blob")
  try require(await OwnedModelBlobCache.prune(models: f.models, state: f.state) == 16, "one attempt is capped at16 orphans")
  try require(await OwnedModelBlobCache.prune(models: f.models, state: f.state) == 1, "later normal attempt reclaims remaining orphan")
  let g = try BlobFixture(); defer { g.clean() }; await g.retain(); try g.removeFixtureModel()
  for number in 0..<4097 {
    try FileManager.default.createDirectory(at: g.models.appendingPathComponent("unknown-\(number)"), withIntermediateDirectories: false)
  }
  try require(await OwnedModelBlobCache.prune(models: g.models, state: g.state) == 0, "excessive root enumeration refuses pruning")
  try require(FileManager.default.fileExists(atPath: g.cached.path), "budget refusal preserves owned orphan")
}


/// Two installed copies of the same verified bytes (made before the cache existed) and an
/// external cache holding the same bytes.
private struct DuplicateFixture {
  let root: URL; let models: URL; let state: URL; let external: URL
  let bytes = Data((0..<4096).map { UInt8($0 % 251) })
  var sha: String { SHA256.hash(data: bytes).map { String(format: "%02x", $0) }.joined() }
  var cached: URL { state.appendingPathComponent("model-blobs").appendingPathComponent(sha) }
  func weights(_ folder: String) -> URL { models.appendingPathComponent(folder).appendingPathComponent("model.safetensors") }
  init(folders: [String] = ["copy-a", "copy-b"]) throws {
    root = FileManager.default.temporaryDirectory.resolvingSymlinksInPath()
      .appendingPathComponent("orvlet-row1101-dup-" + UUID().uuidString)
    models = root.appendingPathComponent("models"); state = root.appendingPathComponent("state")
    let digest = SHA256.hash(data: bytes).map { String(format: "%02x", $0) }.joined()
    external = root.appendingPathComponent("home/.cache/huggingface/hub/blobs").appendingPathComponent(digest)
    try FileManager.default.createDirectory(at: state, withIntermediateDirectories: true)
    try FileManager.default.createDirectory(at: external.deletingLastPathComponent(), withIntermediateDirectories: true)
    try bytes.write(to: external)
    for folder in folders { try install(folder, bytes: bytes) }
  }
  func install(_ folder: String, bytes: Data, declared: String? = nil) throws {
    let directory = models.appendingPathComponent(folder)
    try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
    try bytes.write(to: directory.appendingPathComponent("model.safetensors"))
    let digest = declared ?? SHA256.hash(data: bytes).map { String(format: "%02x", $0) }.joined()
    let manifest = ["files": [["path": "model.safetensors", "size": bytes.count, "sha256": digest]]]
    try JSONSerialization.data(withJSONObject: manifest).write(to: directory.appendingPathComponent(".orvlet-model.json"))
  }
  func inode(_ url: URL) -> (inode: UInt64, links: UInt16) {
    var value = stat(); _ = lstat(url.path, &value); return (UInt64(value.st_ino), value.st_nlink)
  }
  func clean() { try? FileManager.default.removeItem(at: root) }
}

private func existingDuplicatesAreMerged() async throws {
  let f = try DuplicateFixture(); defer { f.clean() }
  let externalBefore = f.inode(f.external)
  try require(f.inode(f.weights("copy-a")).inode != f.inode(f.weights("copy-b")).inode, "fixture copies start separate")
  let outcome = await OwnedModelBlobCache.deduplicate(models: f.models, state: f.state, minimumBytes: 1)
  try require(outcome.refusal == nil && outcome.deduplicated == 1 && outcome.reclaimedBytes == Int64(f.bytes.count),
    "one existing duplicate merged: \(outcome)")
  let a = f.inode(f.weights("copy-a")), b = f.inode(f.weights("copy-b")), cached = f.inode(f.cached)
  try require(a.inode == b.inode && b.inode == cached.inode && cached.links == 3, "both copies and the owned entry share one inode")
  for folder in ["copy-a", "copy-b"] {
    try require(try Data(contentsOf: f.weights(folder)) == f.bytes, "installed bytes unchanged: " + folder)
  }
  let externalAfter = f.inode(f.external)
  try require(externalAfter.inode == externalBefore.inode && externalAfter.links == 1, "external cache never linked or changed")
  try require(try Data(contentsOf: f.external) == f.bytes, "external cache bytes unchanged")
  let again = await OwnedModelBlobCache.deduplicate(models: f.models, state: f.state, minimumBytes: 1)
  try require(again == OwnedModelBlobCache.Outcome(), "a merged library is not re-read or changed: \(again)")
  // Ownership and pruning keep working on the merged entry.
  try require(await OwnedModelBlobCache.prune(models: f.models, state: f.state) == 0, "referenced merged entry kept")
  try FileManager.default.removeItem(at: f.models.appendingPathComponent("copy-a"))
  try require(await OwnedModelBlobCache.prune(models: f.models, state: f.state) == 0, "still referenced by copy-b")
  try require(try Data(contentsOf: f.weights("copy-b")) == f.bytes, "remaining copy intact after the other is deleted")
  try FileManager.default.removeItem(at: f.models.appendingPathComponent("copy-b"))
  try require(await OwnedModelBlobCache.prune(models: f.models, state: f.state) == 1, "orphaned merged entry pruned")
}

private func onlyVerifiedIdenticalCopiesAreMerged() async throws {
  // Same size, different bytes: different recorded digests, never merged (or read).
  let different = try DuplicateFixture(folders: ["copy-a"]); defer { different.clean() }
  try different.install("other", bytes: Data(different.bytes.reversed()))
  let none = await OwnedModelBlobCache.deduplicate(models: different.models, state: different.state, minimumBytes: 1)
  try require(none == OwnedModelBlobCache.Outcome(), "different bytes are not duplicates: \(none)")
  try require(!FileManager.default.fileExists(atPath: different.state.appendingPathComponent("model-blobs").path),
    "no cache is created when nothing is duplicated")
  // A manifest that claims the shared digest over different bytes is not trusted.
  let lying = try DuplicateFixture(folders: ["copy-a"]); defer { lying.clean() }
  try lying.install("tampered", bytes: Data(repeating: 0x41, count: lying.bytes.count), declared: lying.sha)
  let refused = await OwnedModelBlobCache.deduplicate(models: lying.models, state: lying.state, minimumBytes: 1)
  try require(refused.deduplicated == 0, "a mismatching recorded digest is never merged")
  try require(try Data(contentsOf: lying.weights("tampered")) == Data(repeating: 0x41, count: lying.bytes.count), "tampered file untouched")
  // Below the size floor nothing is considered.
  let small = try DuplicateFixture(); defer { small.clean() }
  let skipped = await OwnedModelBlobCache.deduplicate(models: small.models, state: small.state)
  try require(skipped == OwnedModelBlobCache.Outcome(), "files under the size floor are left alone")
  // Opt-out.
  let disabled = await OwnedModelBlobCache.deduplicate(models: small.models, state: small.state, enabled: false, minimumBytes: 1)
  try require(disabled == OwnedModelBlobCache.Outcome() && small.inode(small.weights("copy-a")).inode != small.inode(small.weights("copy-b")).inode,
    "disabled maintenance changes nothing")
}

private func uncertainLibrariesRefuseWithAReason() async throws {
  let f = try DuplicateFixture(); defer { f.clean() }
  try FileManager.default.createDirectory(at: f.models.appendingPathComponent("user-notes"), withIntermediateDirectories: false)
  let dedup = await OwnedModelBlobCache.deduplicate(models: f.models, state: f.state, minimumBytes: 1)
  try require(dedup.deduplicated == 0 && dedup.refusal?.contains("no readable Orvlet manifest") == true, "unknown folder refuses: \(dedup)")
  try require(f.inode(f.weights("copy-a")).inode != f.inode(f.weights("copy-b")).inode, "refusal changes nothing")
  // With an owned orphan present, pruning names the same reason.
  let g = try BlobFixture(); defer { g.clean() }
  await g.retain(); try g.removeFixtureModel()
  try FileManager.default.createDirectory(at: g.models.appendingPathComponent("user-notes"), withIntermediateDirectories: false)
  let prune = await OwnedModelBlobCache.pruneReport(models: g.models, state: g.state)
  try require(prune.removed == 0 && prune.refusal?.contains("no readable Orvlet manifest") == true, "prune refusal reason: \(prune)")
  try require(FileManager.default.fileExists(atPath: g.cached.path), "refused orphan preserved")
  // A fresh install whose models directory does not exist yet is not a refusal.
  let fresh = f.root.appendingPathComponent("not-created-yet")
  try require(await OwnedModelBlobCache.deduplicate(models: fresh, state: f.state, minimumBytes: 1) == OwnedModelBlobCache.Outcome(),
    "a missing models directory has nothing to merge and is not refused")
  let cancelled = Task {
    withUnsafeCurrentTask { $0?.cancel() }
    return await OwnedModelBlobCache.deduplicate(models: f.models, state: f.state, minimumBytes: 1)
  }
  try require(await cancelled.value.refusal == "cancelled", "cancelled deduplication reports it")
}

#if ORVLET_BLOB_CACHE_STANDALONE
// Existing standalone swiftc unit-test pattern; no Engine, package resolution or model runtime.
@main struct OwnedModelBlobCacheStandaloneTests {
  static func main() async throws {
    try await referencedAndOrphaned(); print("PASS referenced/orphaned/opt-out/idempotent")
    try await uncertainReferences(); print("PASS seven uncertain reference cases")
    try await uncertainOwnership(); print("PASS nine ownership preservation cases")
    try await admissionRefusesUnverifiedOrForeignData(); print("PASS digest/size/path/foreign/state admission")
    try await boundedAndCancelledMaintenance(); print("PASS candidate/root budgets and cancellation")
    try await existingDuplicatesAreMerged(); print("PASS existing duplicates merged into one owned inode")
    try await onlyVerifiedIdenticalCopiesAreMerged(); print("PASS only verified identical copies merged")
    try await uncertainLibrariesRefuseWithAReason(); print("PASS refusals carry a reason")
  }
}
#else
@Suite struct OwnedModelBlobCacheRow1101Tests {
  @Test func referencesAndPruning() async throws { try await referencedAndOrphaned() }
  @Test func uncertainReferenceRefusal() async throws { try await uncertainReferences() }
  @Test func ownershipPreservation() async throws { try await uncertainOwnership() }
  @Test func cacheAdmission() async throws { try await admissionRefusesUnverifiedOrForeignData() }
  @Test func boundedCancellation() async throws { try await boundedAndCancelledMaintenance() }
  @Test func existingDuplicates() async throws { try await existingDuplicatesAreMerged() }
  @Test func onlyIdenticalCopies() async throws { try await onlyVerifiedIdenticalCopiesAreMerged() }
  @Test func refusalReasons() async throws { try await uncertainLibrariesRefuseWithAReason() }
  /// Main configures each engine right after start; the same models directory must not stop the
  /// startup maintenance (it did, so the desktop app never pruned at startup), a different one must.
  @Test func configureKeepsStartupMaintenanceForTheSameFolder() {
    let models = URL(fileURLWithPath: "/tmp/orvlet-row1101/models", isDirectory: true)
    #expect(!EngineHub.configureStopsPreparation(current: models, next: URL(fileURLWithPath: "/tmp/orvlet-row1101/models/", isDirectory: true)))
    #expect(!EngineHub.configureStopsPreparation(current: nil, next: nil))
    #expect(EngineHub.configureStopsPreparation(current: models, next: URL(fileURLWithPath: "/tmp/orvlet-row1101/other", isDirectory: true)))
    #expect(EngineHub.configureStopsPreparation(current: models, next: nil))
  }
  /// Startup maintenance logs why it preserved an orphan (an unknown folder in the models directory).
  @Test func startupMaintenanceLogsARefusal() async throws {
    let f = try BlobFixture(); defer { f.clean() }
    await f.retain(); try f.removeFixtureModel()
    try FileManager.default.createDirectory(at: f.models.appendingPathComponent("user-notes"), withIntermediateDirectories: false)
    let log = EngineLog(directory: nil)
    let manager = ModelDownloadManager(stateDirectory: f.state, modelsDirectory: f.models, home: f.root, log: log)
    await manager.prepareBlobCache()
    let refusal = log.recent().first { $0.event == "model_blobs.prune_refused" }
    #expect(refusal?.fields["reason"] == .string("a folder in the models directory has no readable Orvlet manifest"))
    #expect(FileManager.default.fileExists(atPath: f.cached.path))
    try FileManager.default.removeItem(at: f.models.appendingPathComponent("user-notes"))
    await manager.prepareBlobCache()
    #expect(log.recent().contains { $0.event == "model_blobs.pruned" && $0.fields["removed"] == .int(1) })
    await manager.shutdown()
  }
}
#endif
