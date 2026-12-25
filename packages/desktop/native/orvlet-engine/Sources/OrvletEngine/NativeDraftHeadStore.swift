// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import CryptoKit
import Foundation
import MLX

/// Row 2765 (specs/orvlet-engine-self-trained-draft-head.md): per-checkpoint isolated local disk store
/// under `{stateDirectory}/draft-heads/<sha256(checkpointIdentity)>/`.
///
/// Strict invariants:
/// - Owner-only permissions (`0700` dirs, `0600` files) and excluded from Time Machine backups.
/// - Atomic writes (write to temp file in the same directory, then rename) so an interrupted round or
///   crash never corrupts an existing verified draft head or manifest.
/// - Keyed strictly by canonical checkpoint identity (`LocalMLXModel.identity`), never by display name
///   or filesystem path alone.
/// - Never reads, modifies, or deletes anything outside `{stateDirectory}/draft-heads/`. Base model
///   weights are untouched.
final class NativeDraftHeadStore: @unchecked Sendable {
  static let schemaVersion = 1
  static let headFilename = "head.safetensors"
  static let manifestFilename = "manifest.json"
  static let corpusFilename = "corpus.json"
  static let defaultMaxDiskBytesPerCheckpoint = 4 * 1024 * 1024
  static let defaultMaxTotalDiskBytes = 32 * 1024 * 1024

  struct Manifest: Codable, Equatable, Sendable {
    var version: Int = NativeDraftHeadStore.schemaVersion
    var checkpointIdentity: String
    var modelId: String?
    var hiddenSize: Int
    var vocabularySize: Int
    var roundsCompleted: Int
    var baselineRate: Double
    var shippedRate: Double
    var lastRoundRate: Double
    var acceptanceDelta: Double
    var corpusSamples: Int
    var corpusTokens: Int
    var verificationMode: String
    var headFile: String?
    var headSha256: String?
    var updatedAt: Double
  }

  private struct PersistedCorpus: Codable {
    var version: Int = NativeDraftHeadStore.schemaVersion
    var checkpointIdentity: String
    var samples: [NativeDraftTrainingCorpus.Sample]
  }

  let rootDirectory: URL
  let maxDiskBytesPerCheckpoint: Int
  let maxTotalDiskBytes: Int
  private let lock = NSLock()

  init(stateDirectory: URL, maxDiskBytesPerCheckpoint: Int = defaultMaxDiskBytesPerCheckpoint,
    maxTotalDiskBytes: Int = defaultMaxTotalDiskBytes) {
    self.rootDirectory = stateDirectory.appendingPathComponent("draft-heads", isDirectory: true)
    self.maxDiskBytesPerCheckpoint = max(4096, maxDiskBytesPerCheckpoint)
    self.maxTotalDiskBytes = max(self.maxDiskBytesPerCheckpoint, maxTotalDiskBytes)
  }

  convenience init(stateDirectory: String, maxDiskBytesPerCheckpoint: Int = defaultMaxDiskBytesPerCheckpoint,
    maxTotalDiskBytes: Int = defaultMaxTotalDiskBytes) {
    self.init(stateDirectory: URL(fileURLWithPath: stateDirectory, isDirectory: true),
      maxDiskBytesPerCheckpoint: maxDiskBytesPerCheckpoint, maxTotalDiskBytes: maxTotalDiskBytes)
  }

  static func checkpointHash(for identity: String) -> String {
    SHA256.hash(data: Data(identity.utf8)).map { String(format: "%02x", $0) }.joined()
  }

  func checkpointDirectory(for identity: String) -> URL {
    rootDirectory.appendingPathComponent(Self.checkpointHash(for: identity), isDirectory: true)
  }

  private func ensureDirectory(_ url: URL) throws {
    let fm = FileManager.default
    if !fm.fileExists(atPath: url.path) {
      try fm.createDirectory(at: url, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
    } else {
      try? fm.setAttributes([.posixPermissions: 0o700], ofItemAtPath: url.path)
    }
    var mutable = url
    var values = URLResourceValues()
    values.isExcludedFromBackup = true
    try? mutable.setResourceValues(values)
  }

  private func atomicWrite(_ data: Data, to destination: URL) throws {
    let directory = destination.deletingLastPathComponent()
    try ensureDirectory(directory)
    let tmp = directory.appendingPathComponent(".\(destination.lastPathComponent).tmp-\(UUID().uuidString)")
    try data.write(to: tmp, options: [])
    try? FileManager.default.setAttributes([.posixPermissions: 0o600], ofItemAtPath: tmp.path)
    do {
      _ = try FileManager.default.replaceItemAt(destination, withItemAt: tmp, backupItemName: nil, options: [])
      try? FileManager.default.setAttributes([.posixPermissions: 0o600], ofItemAtPath: destination.path)
    } catch {
      try? FileManager.default.removeItem(at: tmp)
      throw error
    }
  }

  private static func sha256Hex(of url: URL) throws -> String {
    let data = try Data(contentsOf: url)
    return SHA256.hash(data: data).map { String(format: "%02x", $0) }.joined()
  }

  private static func fileSize(of url: URL) -> UInt64 {
    ((try? FileManager.default.attributesOfItem(atPath: url.path))?[.size] as? NSNumber)?.uint64Value ?? 0
  }

  private static func directorySize(of url: URL) -> UInt64 {
    let fm = FileManager.default
    guard let entries = try? fm.contentsOfDirectory(at: url, includingPropertiesForKeys: [.fileSizeKey], options: [.skipsHiddenFiles]) else {
      return 0
    }
    return entries.reduce(0) { sum, item in
      let size = (try? item.resourceValues(forKeys: [.fileSizeKey]).fileSize) ?? 0
      return sum + UInt64(max(0, size))
    }
  }

  // MARK: Corpus persistence

  /// Atomically writes token-ID-only samples for `identity`, trimming oldest samples to fit
  /// `maxDiskBytesPerCheckpoint` and pruning oldest other checkpoints' corpora if total bytes
  /// exceed `maxTotalDiskBytes`. Returns the written file size in bytes.
  @discardableResult
  func saveCorpus(_ samples: [NativeDraftTrainingCorpus.Sample], for identity: String) throws -> UInt64 {
    try lock.withLock {
      let dir = checkpointDirectory(for: identity)
      let file = dir.appendingPathComponent(Self.corpusFilename)
      if samples.isEmpty {
        try? FileManager.default.removeItem(at: file)
        return 0
      }
      var trimmed = samples
      let encoder = JSONEncoder()
      var encoded = try encoder.encode(PersistedCorpus(checkpointIdentity: identity, samples: trimmed))
      while encoded.count > maxDiskBytesPerCheckpoint, trimmed.count > 1 {
        let drop = max(1, trimmed.count / 4)
        trimmed.removeFirst(min(drop, trimmed.count - 1))
        encoded = try encoder.encode(PersistedCorpus(checkpointIdentity: identity, samples: trimmed))
      }
      if encoded.count > maxDiskBytesPerCheckpoint {
        try? FileManager.default.removeItem(at: file)
        return 0
      }
      try ensureDirectory(rootDirectory)
      try atomicWrite(encoded, to: file)
      enforceTotalDiskBudgetLocked(preserving: Self.checkpointHash(for: identity))
      return UInt64(encoded.count)
    }
  }

  func loadCorpus(for identity: String) -> [NativeDraftTrainingCorpus.Sample] {
    lock.withLock {
      let file = checkpointDirectory(for: identity).appendingPathComponent(Self.corpusFilename)
      guard let data = try? Data(contentsOf: file), data.count <= maxDiskBytesPerCheckpoint,
        let decoded = try? JSONDecoder().decode(PersistedCorpus.self, from: data),
        decoded.version == Self.schemaVersion,
        decoded.checkpointIdentity == identity else { return [] }
      return decoded.samples.filter { $0.replyStart >= 0 && $0.replyStart <= $0.tokens.count && $0.reply.count >= 2 }
    }
  }

  func corpusDiskBytes(for identity: String) -> UInt64 {
    lock.withLock {
      Self.fileSize(of: checkpointDirectory(for: identity).appendingPathComponent(Self.corpusFilename))
    }
  }

  /// Removes persisted `corpus.json` for one checkpoint or all checkpoints (leaves promoted heads alone).
  func removeCorpus(for identity: String?) {
    lock.withLock {
      let fm = FileManager.default
      if let identity {
        let file = checkpointDirectory(for: identity).appendingPathComponent(Self.corpusFilename)
        try? fm.removeItem(at: file)
        return
      }
      guard let children = try? fm.contentsOfDirectory(at: rootDirectory, includingPropertiesForKeys: nil) else { return }
      for child in children {
        try? fm.removeItem(at: child.appendingPathComponent(Self.corpusFilename))
      }
    }
  }

  // MARK: Promoted head + manifest persistence

  /// Atomically writes `head.safetensors` and `manifest.json` after verifying finite weights and computing SHA-256.
  /// If writing fails, any previously shipped `head.safetensors` and `manifest.json` remain intact.
  @discardableResult
  func savePromotedHead(_ head: NativeDraftHead, manifest base: Manifest) throws -> Manifest {
    guard head.isFinite() else {
      throw CoreFailure(code: "invalid_input", message: "Refused to persist a draft head with non-finite weights.")
    }
    return try lock.withLock {
      try ensureDirectory(rootDirectory)
      let dir = checkpointDirectory(for: base.checkpointIdentity)
      try ensureDirectory(dir)
      let headURL = dir.appendingPathComponent(Self.headFilename)
      let tmpHead = dir.appendingPathComponent(".\(Self.headFilename).tmp-\(UUID().uuidString).safetensors")
      let wi = head.wi.asType(.float32)
      let wo = head.wo.asType(.float32)
      eval(wi, wo)
      do {
        try MLX.save(arrays: ["wi": wi, "wo": wo], metadata: [
          "format": "orvlet-draft-head",
          "version": String(Self.schemaVersion),
          "checkpoint_identity": base.checkpointIdentity,
          "hidden_size": String(base.hiddenSize),
          "vocabulary_size": String(base.vocabularySize),
        ], url: tmpHead)
        try? FileManager.default.setAttributes([.posixPermissions: 0o600], ofItemAtPath: tmpHead.path)
        let sha = try Self.sha256Hex(of: tmpHead)
        _ = try FileManager.default.replaceItemAt(headURL, withItemAt: tmpHead, backupItemName: nil, options: [])
        try? FileManager.default.setAttributes([.posixPermissions: 0o600], ofItemAtPath: headURL.path)
        var updated = base
        updated.version = Self.schemaVersion
        updated.headFile = Self.headFilename
        updated.headSha256 = sha
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.prettyPrinted, .sortedKeys]
        let manifestData = try encoder.encode(updated)
        try atomicWrite(manifestData, to: dir.appendingPathComponent(Self.manifestFilename))
        enforceTotalDiskBudgetLocked(preserving: Self.checkpointHash(for: base.checkpointIdentity))
        return updated
      } catch {
        try? FileManager.default.removeItem(at: tmpHead)
        throw error
      }
    }
  }

  /// Updates `manifest.json` (for example after a non-shipping round) without altering any existing `head.safetensors`.
  func saveManifest(_ manifest: Manifest) throws {
    try lock.withLock {
      try ensureDirectory(rootDirectory)
      let dir = checkpointDirectory(for: manifest.checkpointIdentity)
      try ensureDirectory(dir)
      var updated = manifest
      updated.version = Self.schemaVersion
      // Preserve any existing verified head pointer if the caller did not specify one.
      if updated.headFile == nil, let existing = loadManifestUnlocked(for: manifest.checkpointIdentity) {
        updated.headFile = existing.headFile
        updated.headSha256 = existing.headSha256
      }
      let encoder = JSONEncoder()
      encoder.outputFormatting = [.prettyPrinted, .sortedKeys]
      try atomicWrite(try encoder.encode(updated), to: dir.appendingPathComponent(Self.manifestFilename))
    }
  }

  func loadManifest(for identity: String) -> Manifest? {
    lock.withLock { loadManifestUnlocked(for: identity) }
  }

  /// Returns stored checkpoint identities whose manifest matches `modelId` or `checkpointIdentity`.
  func checkpointIdentities(matchingModel model: String) -> [String] {
    lock.withLock {
      let fm = FileManager.default
      guard let children = try? fm.contentsOfDirectory(at: rootDirectory, includingPropertiesForKeys: [.isDirectoryKey], options: [.skipsHiddenFiles]) else {
        return []
      }
      var matched: [String] = []
      for child in children {
        let isDir = (try? child.resourceValues(forKeys: [.isDirectoryKey]).isDirectory) ?? false
        guard isDir else { continue }
        let manifestURL = child.appendingPathComponent(Self.manifestFilename)
        guard let data = try? Data(contentsOf: manifestURL), data.count <= 256 * 1024,
          let manifest = try? JSONDecoder().decode(Manifest.self, from: data),
          manifest.version == Self.schemaVersion else { continue }
        if manifest.modelId == model || manifest.checkpointIdentity == model {
          matched.append(manifest.checkpointIdentity)
        }
      }
      return matched
    }
  }

  private func loadManifestUnlocked(for identity: String) -> Manifest? {
    let url = checkpointDirectory(for: identity).appendingPathComponent(Self.manifestFilename)
    guard let data = try? Data(contentsOf: url), data.count <= 256 * 1024,
      let manifest = try? JSONDecoder().decode(Manifest.self, from: data),
      manifest.version == Self.schemaVersion,
      manifest.checkpointIdentity == identity else { return nil }
    return manifest
  }

  /// Loads and strictly verifies a promoted draft head for `identity`. Returns nil (triggering clean
  /// fallback to normal target decoding) on any identity, shape, hash, or finiteness mismatch.
  func loadVerifiedHead(for identity: String, expectedHiddenSize: Int, expectedVocabularySize: Int)
    -> (head: NativeDraftHead, manifest: Manifest)? {
    lock.withLock {
      guard let manifest = loadManifestUnlocked(for: identity),
        manifest.hiddenSize == expectedHiddenSize,
        manifest.vocabularySize == expectedVocabularySize,
        let headFile = manifest.headFile, headFile == Self.headFilename,
        let expectedSha = manifest.headSha256, !expectedSha.isEmpty else { return nil }
      let headURL = checkpointDirectory(for: identity).appendingPathComponent(headFile)
      guard FileManager.default.fileExists(atPath: headURL.path),
        let actualSha = try? Self.sha256Hex(of: headURL),
        actualSha == expectedSha else { return nil }
      guard let arrays = try? MLX.loadArrays(url: headURL),
        let wi = arrays["wi"], let wo = arrays["wo"],
        wi.shape == [2 * expectedHiddenSize, expectedHiddenSize],
        wo.shape == [expectedHiddenSize, expectedHiddenSize] else { return nil }
      let head = NativeDraftHead(wi: wi.asType(.float32), wo: wo.asType(.float32))
      guard head.isFinite() else { return nil }
      return (head, manifest)
    }
  }

  // MARK: Removal and disk accounting

  /// Deletes learned artifacts under `{stateDirectory}/draft-heads/` (either one checkpoint or all).
  /// Never touches anything outside `rootDirectory`.
  @discardableResult
  func removeArtifacts(for identity: String?) -> (removedCheckpoints: Int, removedBytes: UInt64) {
    lock.withLock {
      let fm = FileManager.default
      if let identity {
        let dir = checkpointDirectory(for: identity)
        guard fm.fileExists(atPath: dir.path) else { return (0, 0) }
        let bytes = Self.directorySize(of: dir)
        try? fm.removeItem(at: dir)
        return (1, bytes)
      }
      guard let children = try? fm.contentsOfDirectory(at: rootDirectory, includingPropertiesForKeys: nil) else {
        return (0, 0)
      }
      var count = 0
      var bytes: UInt64 = 0
      for child in children {
        bytes += Self.directorySize(of: child)
        if (try? fm.removeItem(at: child)) != nil { count += 1 }
      }
      return (count, bytes)
    }
  }

  struct DiskSummary: Equatable, Sendable {
    var checkpoints: Int
    var totalBytes: UInt64
  }

  func diskSummary() -> DiskSummary {
    lock.withLock {
      let fm = FileManager.default
      guard let children = try? fm.contentsOfDirectory(at: rootDirectory, includingPropertiesForKeys: [.isDirectoryKey], options: [.skipsHiddenFiles]) else {
        return DiskSummary(checkpoints: 0, totalBytes: 0)
      }
      var count = 0
      var bytes: UInt64 = 0
      for child in children {
        let isDir = (try? child.resourceValues(forKeys: [.isDirectoryKey]).isDirectory) ?? false
        guard isDir else { continue }
        let size = Self.directorySize(of: child)
        if size > 0 { count += 1; bytes += size }
      }
      return DiskSummary(checkpoints: count, totalBytes: bytes)
    }
  }

  private func enforceTotalDiskBudgetLocked(preserving protectedDirName: String) {
    let fm = FileManager.default
    guard let children = try? fm.contentsOfDirectory(at: rootDirectory, includingPropertiesForKeys: [.contentModificationDateKey, .isDirectoryKey], options: [.skipsHiddenFiles]) else {
      return
    }
    var entries: [(url: URL, modified: Date, size: UInt64)] = []
    var total: UInt64 = 0
    for child in children {
      let vals = try? child.resourceValues(forKeys: [.contentModificationDateKey, .isDirectoryKey])
      guard vals?.isDirectory == true else { continue }
      let size = Self.directorySize(of: child)
      total += size
      if child.lastPathComponent != protectedDirName {
        entries.append((child, vals?.contentModificationDate ?? .distantPast, size))
      }
    }
    guard total > UInt64(maxTotalDiskBytes) else { return }
    entries.sort { $0.modified < $1.modified }
    // Evict other checkpoints' corpus files first, then whole stale directories if still over budget.
    for entry in entries {
      if total <= UInt64(maxTotalDiskBytes) { break }
      let corpus = entry.url.appendingPathComponent(Self.corpusFilename)
      let corpusSize = Self.fileSize(of: corpus)
      if corpusSize > 0 {
        try? fm.removeItem(at: corpus)
        total = total > corpusSize ? total - corpusSize : 0
      }
    }
    for entry in entries {
      if total <= UInt64(maxTotalDiskBytes) { break }
      let remaining = Self.directorySize(of: entry.url)
      try? fm.removeItem(at: entry.url)
      total = total > remaining ? total - remaining : 0
    }
  }
}
