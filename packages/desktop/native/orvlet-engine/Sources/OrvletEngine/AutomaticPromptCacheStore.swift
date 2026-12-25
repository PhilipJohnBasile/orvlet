// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import CryptoKit
import Darwin
import Foundation

/// A disk entry is scoped to one opaque prompt partition, one complete engine cache identity, and
/// one side of a speculative pair. Neither the raw session id nor its prompt-cache key is accepted.
struct AutomaticPromptCacheIdentity: Hashable, Sendable {
  let partition: String
  let cacheKey: String
  let role: Role
  /// A sealed snapshot (`.sealed`, specs/orvlet-engine-cache-and-reasoning.md, "Encrypted cold
  /// snapshots") rather than a plaintext safetensors file.
  let sealed: Bool

  enum Role: String, Hashable, Sendable { case main, draft }

  init(partition: PromptCachePartition, cacheKey: String, role: Role = .main, sealed: Bool = false) {
    self.partition = partition.id
    self.cacheKey = cacheKey
    self.role = role
    self.sealed = sealed
  }

  var partitionDigest: String { Self.digest(Data(partition.utf8)) }
  var cacheKeyDigest: String { Self.digest(Data(cacheKey.utf8)) }

  var fileName: String {
    let material = Data((cacheKey + "\0" + role.rawValue).utf8)
    let kind: AutomaticPromptCacheStore.SnapshotKind = sealed ? .sealed : .plaintext
    return partitionDigest + "-" + Self.digest(material) + "." + kind.fileExtension
  }

  private static func digest(_ data: Data) -> String {
    SHA256.hash(data: data).map { String(format: "%02x", $0) }.joined()
  }
}

/// Bounded private disk tier for engine-owned prompt-cache snapshots. Tensor serialization and
/// model compatibility validation stay with the engine; this type owns only files, quotas and LRU.
final class AutomaticPromptCacheStore: @unchecked Sendable {
  static let maximumCount = 32
  static let maximumFileBytes: UInt64 = 4 << 30
  static let maximumTotalBytes: UInt64 = 16 << 30
  /// The size cap in force (row 2606): the user's setting, never above `maximumTotalBytes`.
  let totalByteLimit: UInt64
  static let freeSpaceReserve: UInt64 = 1 << 30
  static let folderName = "prompt-cache-tier"
  static let fileExtension = "safetensors"
  static let sealedFileExtension = "sealed"
  /// A cold snapshot unused this long is removed when the engine starts (row 2234,
  /// specs/orvlet-engine-cache-and-reasoning.md, "Cold snapshot expiry and backups").
  static let snapshotExpirySeconds: TimeInterval = 14 * 24 * 60 * 60

  /// Plaintext safetensors snapshots, or snapshots sealed with the engine's prompt-cache key.
  enum SnapshotKind: Sendable, CaseIterable {
    case plaintext, sealed
    var fileExtension: String { self == .sealed ? AutomaticPromptCacheStore.sealedFileExtension : AutomaticPromptCacheStore.fileExtension }
  }

  struct Entry: Sendable, Equatable {
    let fileName: String
    let bytes: UInt64
    let lastUsedAt: Date
  }

  /// Marks the cold-tier folder excluded from Time Machine and other backups (row 2234). This is
  /// an injectable port: tests supply a recorder and never touch the owner's real backup settings;
  /// only the shipped default below writes the system exclusion attribute.
  typealias BackupExclusion = @Sendable (URL) throws -> Void

  /// The production port: the folder's own URL resource value; nothing else on the Mac is touched.
  static let excludeFolderFromBackups: BackupExclusion = { url in
    try (url as NSURL).setResourceValue(NSNumber(value: true), forKey: .isExcludedFromBackupKey)
  }

  let folder: URL
  private let readAvailableCapacity: @Sendable (URL) throws -> Int64?
  private let excludeFromBackups: BackupExclusion
  /// Applies the exclusion once per store instance; the attribute persists on the folder.
  private var exclusionApplied = false
  /// A host may serve several resident MLX models through this one store. Keep quota trimming,
  /// atomic replacement and clear ordered across those engines as well as within one engine.
  private let fileLock = NSRecursiveLock()

  init(
    stateDirectory: URL,
    readAvailableCapacity: @escaping @Sendable (URL) throws -> Int64? = { url in
      try url.resourceValues(forKeys: [.volumeAvailableCapacityForImportantUsageKey])
        .volumeAvailableCapacityForImportantUsage
    },
    excludeFromBackups: @escaping BackupExclusion = AutomaticPromptCacheStore.excludeFolderFromBackups,
    maximumTotalBytes: UInt64 = AutomaticPromptCacheStore.maximumTotalBytes
  ) {
    totalByteLimit = min(max(maximumTotalBytes, 1), Self.maximumTotalBytes)
    folder = stateDirectory.appendingPathComponent(Self.folderName, isDirectory: true)
    self.readAvailableCapacity = readAvailableCapacity
    self.excludeFromBackups = excludeFromBackups
  }

  /// Keeps paired snapshot reads, clears and replacements outside an observable half-commit.
  func withExclusiveTransaction<T>(_ operation: () throws -> T) rethrows -> T {
    fileLock.lock(); defer { fileLock.unlock() }
    return try operation()
  }

  /// Creates the private folder when needed and rejects a symbolic link in its place.
  /// Row 2767: asks the kernel to read the named cold snapshots (plain file names in this folder,
  /// never a path or a link) into its file cache ahead of their restore. Returns the bytes advised.
  /// A hint only: the restore validates every file exactly as it would without it.
  @discardableResult
  func prewarm(files: [String]) -> Int64 {
    var advised: Int64 = 0
    for name in files where !name.isEmpty && !name.contains("/") && name != "." && name != ".." {
      let descriptor = open(folder.appendingPathComponent(name).path, O_RDONLY | O_NOFOLLOW | O_CLOEXEC)
      guard descriptor >= 0 else { continue }
      defer { close(descriptor) }
      var info = stat()
      guard fstat(descriptor, &info) == 0, info.st_mode & S_IFMT == S_IFREG, info.st_size > 0 else { continue }
      var advice = radvisory(ra_offset: 0, ra_count: Int32(clamping: info.st_size))
      if fcntl(descriptor, F_RDADVISE, &advice) == 0 { advised += Int64(advice.ra_count) }
    }
    return advised
  }

  func prepareFolder() throws -> URL {
    fileLock.lock(); defer { fileLock.unlock() }
    var info = stat()
    if lstat(folder.path, &info) == 0 {
      guard info.st_mode & S_IFMT == S_IFDIR else {
        throw EngineAPIFailure.invalid("The engine's prompt-cache folder is not a plain folder.")
      }
    } else {
      guard errno == ENOENT else {
        throw EngineAPIFailure.invalid("The engine's prompt-cache folder could not be inspected.")
      }
      try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true,
        attributes: [.posixPermissions: 0o700])
    }
    guard chmod(folder.path, 0o700) == 0 else {
      throw EngineAPIFailure.invalid("The engine's prompt-cache folder could not be made private.")
    }
    // Row 2234: the cold tier stays out of Time Machine and other backups, through the injected
    // port so tests never write the owner's real backup settings.
    if !exclusionApplied {
      do { try excludeFromBackups(folder) }
      catch { throw EngineAPIFailure.invalid("The engine's prompt-cache folder could not be excluded from backups.") }
      exclusionApplied = true
    }
    let resolved = folder.resolvingSymlinksInPath().standardizedFileURL
    guard resolved.isFileURL else { throw EngineAPIFailure.invalid("The engine's prompt-cache folder is invalid.") }
    return resolved
  }

  /// A fixed-length digest path; request-provided text never becomes a path component.
  func fileURL(for identity: AutomaticPromptCacheIdentity, allowingSymbolicLink: Bool = false) throws -> URL {
    fileLock.lock(); defer { fileLock.unlock() }
    guard PromptCachePartition(id: identity.partition) != nil,
      !identity.cacheKey.isEmpty, identity.cacheKey.utf8.count <= 4096 else {
      throw EngineAPIFailure.invalid("The automatic prompt-cache identity is invalid.")
    }
    let directory = try prepareFolder()
    let url = directory.appendingPathComponent(identity.fileName, isDirectory: false)
    guard url.deletingLastPathComponent().standardizedFileURL.path == directory.path else {
      throw EngineAPIFailure.invalid("The automatic prompt cache must stay in its engine folder.")
    }
    var info = stat()
    if lstat(url.path, &info) == 0, info.st_mode & S_IFMT != S_IFREG,
      !(allowingSymbolicLink && info.st_mode & S_IFMT == S_IFLNK) {
      throw EngineAPIFailure.invalid("The automatic prompt cache is not a plain file.")
    }
    return url
  }

  /// Returns and touches one cold entry. A miss never scans or reads tensor payloads.
  func existing(_ identity: AutomaticPromptCacheIdentity) throws -> URL? {
    fileLock.lock(); defer { fileLock.unlock() }
    let url = try fileURL(for: identity)
    var info = stat()
    guard lstat(url.path, &info) == 0 else {
      if errno == ENOENT { return nil }
      throw EngineAPIFailure.invalid("The automatic prompt cache could not be inspected.")
    }
    guard info.st_mode & S_IFMT == S_IFREG, info.st_size >= 0,
      UInt64(info.st_size) <= Self.maximumFileBytes else {
      throw EngineAPIFailure.invalid("The automatic prompt cache is not a valid plain file.")
    }
    try? FileManager.default.setAttributes([.modificationDate: Date()], ofItemAtPath: url.path)
    return url
  }

  func existingOffActor(_ identity: AutomaticPromptCacheIdentity) async throws -> URL? {
    try await Task.detached(priority: .utility) { try self.existing(identity) }.value
  }

  func removeOffActor(_ identity: AutomaticPromptCacheIdentity) async throws {
    try await Task.detached(priority: .utility) { try self.remove(identity) }.value
  }

  /// Removes regular snapshots (not scratch files) whose last use is older than `cutoff` (row 2234,
  /// cold snapshot expiry). Returns how many were removed; a file that changed underfoot is kept.
  @discardableResult
  func removeSnapshotsUnused(since cutoff: Date) throws -> Int {
    fileLock.lock(); defer { fileLock.unlock() }
    let directory = try prepareFolder()
    var removed = 0
    for entry in try contents(in: directory) where entry.lastUsedAt < cutoff {
      let url = directory.appendingPathComponent(entry.fileName, isDirectory: false)
      var info = stat()
      guard lstat(url.path, &info) == 0, info.st_mode & S_IFMT == S_IFREG else { continue }
      guard let attributes = try? FileManager.default.attributesOfItem(atPath: url.path),
        let modified = attributes[.modificationDate] as? Date, modified < cutoff else { continue }
      try FileManager.default.removeItem(at: url)
      removed += 1
    }
    return removed
  }

  func removeSnapshotsUnusedOffActor(since cutoff: Date) async throws -> Int {
    try await Task.detached(priority: .utility) { try self.removeSnapshotsUnused(since: cutoff) }.value
  }

  /// Atomically writes a serialized snapshot. The writer must include the engine's compatibility
  /// metadata in the snapshot so the load path can fail closed before installing any cache arrays.
  /// Protected names still count toward quotas but cannot be evicted during a paired replacement.
  @discardableResult
  func save(
    _ identity: AutomaticPromptCacheIdentity,
    estimatedBytes: UInt64,
    commitRename: ((URL, URL, () throws -> Void) throws -> Bool)? = nil,
    protecting protectedFileNames: Set<String> = [],
    write: (URL) throws -> Void
  ) throws -> Entry {
    fileLock.lock(); defer { fileLock.unlock() }
    guard estimatedBytes > 0, estimatedBytes <= min(Self.maximumFileBytes, totalByteLimit) else {
      throw EngineAPIFailure.insufficientStorage("This prompt cache exceeds the automatic cache file limit.")
    }
    let target = try fileURL(for: identity)
    let (estimatedRequirement, estimateOverflow) = estimatedBytes.addingReportingOverflow(Self.freeSpaceReserve)
    guard !estimateOverflow else {
      throw EngineAPIFailure.insufficientStorage("The automatic prompt-cache size could not be reserved safely.")
    }
    try removeTemporaryFiles(partitionDigest: identity.partitionDigest)
    try ensureFreeSpace(minimumAvailable: estimatedRequirement)
    let kind: SnapshotKind = identity.sealed ? .sealed : .plaintext
    let temporary = target.deletingLastPathComponent()
      .appendingPathComponent(".tmp-" + identity.partitionDigest + "-" + UUID().uuidString + "." + kind.fileExtension)
    defer { try? FileManager.default.removeItem(at: temporary) }

    try write(temporary)
    guard chmod(temporary.path, 0o600) == 0 else {
      throw CoreFailure(code: "provider_failure", message: "The prompt cache could not be made private.")
    }
    var info = stat()
    guard lstat(temporary.path, &info) == 0, info.st_mode & S_IFMT == S_IFREG, info.st_size > 0 else {
      throw EngineAPIFailure.invalid("The prompt-cache writer did not create a plain file.")
    }
    let written = UInt64(info.st_size)
    guard written <= Self.maximumFileBytes else {
      throw EngineAPIFailure.insufficientStorage("This prompt cache exceeds the automatic cache file limit.")
    }
    try ensureFreeSpace(minimumAvailable: Self.freeSpaceReserve)
    var didRename = false
    let renameSnapshot = { () throws -> Void in
      try self.trimToLimits(excluding: target.lastPathComponent, protecting: protectedFileNames, addingBytes: written)
      guard rename(temporary.path, target.path) == 0 else {
        throw CoreFailure(code: "provider_failure", message: "Could not commit the automatic prompt cache: \(String(cString: strerror(errno))).")
      }
      didRename = true
    }
    do {
      if let commitRename {
        guard try commitRename(temporary, target, renameSnapshot) else {
          throw CoreFailure(code: "conflict", message: "The automatic prompt-cache request was superseded before it could be saved.")
        }
      } else {
        try renameSnapshot()
      }
      var committed = stat()
      guard lstat(target.path, &committed) == 0, committed.st_mode & S_IFMT == S_IFREG,
        committed.st_size > 0, UInt64(committed.st_size) <= Self.maximumFileBytes else {
        throw EngineAPIFailure.invalid("The committed automatic prompt cache is not valid.")
      }
      return Entry(fileName: target.lastPathComponent, bytes: UInt64(committed.st_size), lastUsedAt: Date())
    } catch {
      // A failure after the rename must not leave an unreported half-committed snapshot behind.
      if didRename { try? FileManager.default.removeItem(at: target) }
      throw error
    }
  }

  func remove(_ identity: AutomaticPromptCacheIdentity) throws {
    fileLock.lock(); defer { fileLock.unlock() }
    let url = try fileURL(for: identity, allowingSymbolicLink: true)
    var info = stat()
    guard lstat(url.path, &info) == 0 else {
      if errno == ENOENT { return }
      throw EngineAPIFailure.invalid("The automatic prompt cache could not be inspected.")
    }
    guard info.st_mode & S_IFMT == S_IFREG || info.st_mode & S_IFMT == S_IFLNK else {
      throw EngineAPIFailure.invalid("The automatic prompt cache is not a plain file.")
    }
    try FileManager.default.removeItem(at: url)
  }

  /// Removes the main and draft snapshots for one opaque partition, across model/cache identities.
  func remove(partition: PromptCachePartition) throws {
    fileLock.lock(); defer { fileLock.unlock() }
    let directory = try prepareFolder()
    let digest = AutomaticPromptCacheIdentity(partition: partition, cacheKey: "unused").partitionDigest
    let prefixes = [digest + "-", ".tmp-" + digest + "-"]
    for name in try FileManager.default.contentsOfDirectory(atPath: directory.path)
      where prefixes.contains(where: name.hasPrefix) && (Self.validFileName(name) || Self.validTemporaryFileName(name)) {
      let url = directory.appendingPathComponent(name, isDirectory: false)
      var info = stat()
      guard lstat(url.path, &info) == 0 else {
        if errno == ENOENT { continue }
        throw EngineAPIFailure.invalid("The automatic prompt cache could not be inspected.")
      }
      guard info.st_mode & S_IFMT == S_IFREG || info.st_mode & S_IFMT == S_IFLNK else {
        throw EngineAPIFailure.invalid("The automatic prompt cache contains a non-file entry.")
      }
      try FileManager.default.removeItem(at: url)
    }
  }

  /// What a zero-wipe measured, file by file (specs/orvlet-engine-cache-and-reasoning.md, "Session
  /// wipe"). `verifiedZero` counts files whose full length was read back as zero bytes after the
  /// overwrite was flushed; `failed` counts files that could not be overwritten and verified (each is
  /// still unlinked). Nothing here names a path, partition or key.
  struct WipeReceipt: Sendable, Equatable {
    var files = 0
    var bytes: UInt64 = 0
    var verifiedZero = 0
    var failed = 0
    var scratchFiles = 0
    /// Files with another hard link: unlinked, never written (their blocks are another name's).
    var shared = 0

    mutating func add(_ other: WipeReceipt) {
      files += other.files
      bytes += other.bytes
      verifiedZero += other.verifiedZero
      failed += other.failed
      scratchFiles += other.scratchFiles
      shared += other.shared
    }
  }

  private static let wipeChunkBytes = 1 << 20
  /// Tests only: runs between the `lstat` of a file and its `open`, to model a name being swapped.
  var wipeOpenHookForTesting: ((URL) -> Void)?

  /// Overwrites one regular file with zeros in place, flushes it, reads it back to check that every
  /// byte is zero, then unlinks it. A symbolic link is unlinked without being followed; a file with
  /// another hard link is only unlinked; the opened descriptor must be the inspected inode. The overwrite
  /// is of the file's own blocks as the file system exposes them; it is not a claim about
  /// copy-on-write snapshots, wear levelling or encrypted volumes.
  private func wipeFile(at url: URL, scratch: Bool) -> WipeReceipt {
    var receipt = WipeReceipt()
    var info = stat()
    guard lstat(url.path, &info) == 0 else { return receipt }
    guard info.st_mode & S_IFMT == S_IFREG else {
      // Never a recursive removal: a directory goes only when empty; anything else loses its name.
      if info.st_mode & S_IFMT == S_IFDIR { _ = rmdir(url.path) } else { _ = unlink(url.path) }
      return receipt
    }
    receipt.files = 1
    if scratch { receipt.scratchFiles = 1 }
    // Another hard link means these blocks are also another name's, which the engine does not own:
    // drop only the engine's name.
    guard info.st_nlink <= 1 else {
      receipt.shared = 1
      _ = unlink(url.path)
      return receipt
    }
    let length = UInt64(max(0, info.st_size))
    var succeeded = false
    wipeOpenHookForTesting?(url)
    var writer = open(url.path, O_WRONLY | O_NOFOLLOW)
    if writer >= 0 {
      // The opened file must be the inode that was inspected, still with a single name.
      var opened = stat()
      if fstat(writer, &opened) != 0 || opened.st_dev != info.st_dev || opened.st_ino != info.st_ino
        || opened.st_nlink > 1 || opened.st_mode & S_IFMT != S_IFREG {
        close(writer)
        writer = -1
      }
    }
    if writer >= 0 {
      var written: UInt64 = 0
      var failed = false
      let zeros = [UInt8](repeating: 0, count: Self.wipeChunkBytes)
      while written < length, !failed {
        let count = Int(min(UInt64(Self.wipeChunkBytes), length - written))
        let done = zeros.withUnsafeBytes { pwrite(writer, $0.baseAddress, count, off_t(written)) }
        if done <= 0 { failed = true } else { written += UInt64(done) }
      }
      // F_FULLFSYNC asks the drive to flush its cache; fall back to fsync where it is refused.
      let flushed = failed ? false : (fcntl(writer, F_FULLFSYNC) == 0 || fsync(writer) == 0)
      close(writer)
      if !failed, flushed {
        var reader = open(url.path, O_RDONLY | O_NOFOLLOW)
        var readBack = stat()
        if reader >= 0, fstat(reader, &readBack) != 0 || readBack.st_dev != info.st_dev || readBack.st_ino != info.st_ino {
          close(reader)
          reader = -1
        }
        if reader >= 0 {
          var offset: UInt64 = 0
          var clean = true
          var buffer = [UInt8](repeating: 0xFF, count: Self.wipeChunkBytes)
          while offset < length, clean {
            let count = Int(min(UInt64(Self.wipeChunkBytes), length - offset))
            let got = buffer.withUnsafeMutableBytes { pread(reader, $0.baseAddress, count, off_t(offset)) }
            if got != count || buffer[0..<count].contains(where: { $0 != 0 }) { clean = false } else { offset += UInt64(got) }
          }
          close(reader)
          succeeded = clean && offset == length
        }
      }
    }
    if succeeded {
      receipt.bytes = length
      receipt.verifiedZero = 1
    } else {
      receipt.failed = 1
    }
    _ = unlink(url.path)
    return receipt
  }

  /// Zero-wipes the main and draft snapshots and temporary scratch files of one opaque partition, or
  /// of every partition when `partition` is nil. Other partitions' files are never opened. With
  /// `kind`, only snapshots of that kind; with `keepingSealedKeyId`, a complete sealed snapshot that
  /// names that key id is kept (a key change wipes only the snapshots of other keys).
  func wipe(partition: PromptCachePartition?, kind: SnapshotKind? = nil, keepingSealedKeyId: String? = nil) throws -> WipeReceipt {
    fileLock.lock(); defer { fileLock.unlock() }
    let directory = try prepareFolder()
    var prefixes: [String]?
    if let partition {
      let digest = AutomaticPromptCacheIdentity(partition: partition, cacheKey: "unused").partitionDigest
      prefixes = [digest + "-", ".tmp-" + digest + "-"]
    }
    var receipt = WipeReceipt()
    for name in try FileManager.default.contentsOfDirectory(atPath: directory.path)
      where Self.validFileName(name) || Self.validTemporaryFileName(name) {
      if let prefixes, !prefixes.contains(where: name.hasPrefix) { continue }
      let url = directory.appendingPathComponent(name, isDirectory: false)
      let nameKind = Self.kind(of: name)
      if let kind, nameKind != kind { continue }
      if let keepingSealedKeyId, nameKind == .sealed, Self.validFileName(name),
        PromptCacheSnapshotSeal.keyId(of: url) == keepingSealedKeyId { continue }
      receipt.add(wipeFile(at: url, scratch: Self.validTemporaryFileName(name)))
    }
    return receipt
  }

  func wipeOffActor(_ partition: PromptCachePartition?, kind: SnapshotKind?, keepingSealedKeyId: String?) async throws -> WipeReceipt {
    try await Task.detached(priority: .utility) {
      try self.wipe(partition: partition, kind: kind, keepingSealedKeyId: keepingSealedKeyId)
    }.value
  }

  /// The kind a snapshot or scratch file name holds, by its extension.
  static func kind(of name: String) -> SnapshotKind? {
    SnapshotKind.allCases.first { name.hasSuffix("." + $0.fileExtension) }
  }

  func wipeOffActor(_ partition: PromptCachePartition?) async throws -> WipeReceipt {
    try await Task.detached(priority: .utility) { try self.wipe(partition: partition) }.value
  }

  func removePartitionOffActor(_ partition: PromptCachePartition) async throws {
    try await Task.detached(priority: .utility) { try self.remove(partition: partition) }.value
  }

  func clear() throws {
    fileLock.lock(); defer { fileLock.unlock() }
    let directory = try prepareFolder()
    for name in try FileManager.default.contentsOfDirectory(atPath: directory.path)
      where Self.validFileName(name) || Self.validTemporaryFileName(name) {
      let url = directory.appendingPathComponent(name, isDirectory: false)
      var info = stat()
      guard lstat(url.path, &info) == 0 else {
        if errno == ENOENT { continue }
        throw EngineAPIFailure.invalid("The automatic prompt cache could not be inspected.")
      }
      guard info.st_mode & S_IFMT == S_IFREG || info.st_mode & S_IFMT == S_IFLNK else {
        throw EngineAPIFailure.invalid("The automatic prompt cache contains a non-file entry.")
      }
      try FileManager.default.removeItem(at: url)
    }
  }

  /// Files and bytes now on disk, for the engine status (row 2606).
  func diskUsage() throws -> (files: Int, bytes: UInt64) {
    let entries = try list()
    return (entries.count, entries.reduce(UInt64(0)) { $0 &+ $1.bytes })
  }

  func clearOffActor() async throws {
    try await Task.detached(priority: .utility) { try self.clear() }.value
  }

  func list() throws -> [Entry] {
    fileLock.lock(); defer { fileLock.unlock() }
    return try contents(in: prepareFolder()).sorted {
      if $0.lastUsedAt == $1.lastUsedAt { return $0.fileName < $1.fileName }
      return $0.lastUsedAt > $1.lastUsedAt
    }
  }

  private func ensureFreeSpace(minimumAvailable: UInt64) throws {
    guard let free = try readAvailableCapacity(folder), free >= 0,
      UInt64(free) >= minimumAvailable else {
      throw EngineAPIFailure.insufficientStorage("The volume must keep 1 GiB free while saving automatic prompt caches.")
    }
  }

  private func removeTemporaryFiles(partitionDigest: String) throws {
    let directory = try prepareFolder()
    let prefix = ".tmp-" + partitionDigest + "-"
    for name in try FileManager.default.contentsOfDirectory(atPath: directory.path)
      where name.hasPrefix(prefix) && Self.validTemporaryFileName(name) {
      let url = directory.appendingPathComponent(name, isDirectory: false)
      var info = stat()
      guard lstat(url.path, &info) == 0 else {
        if errno == ENOENT { continue }
        throw EngineAPIFailure.invalid("The automatic prompt cache could not be inspected.")
      }
      guard info.st_mode & S_IFMT == S_IFREG || info.st_mode & S_IFMT == S_IFLNK else {
        throw EngineAPIFailure.invalid("The automatic prompt cache contains a non-file temporary entry.")
      }
      try FileManager.default.removeItem(at: url)
    }
  }

  private func contents(in directory: URL) throws -> [Entry] {
    let names: [String]
    do { names = try FileManager.default.contentsOfDirectory(atPath: directory.path) }
    catch { throw CoreFailure(code: "provider_failure", message: "The automatic prompt-cache folder could not be read.") }
    var result: [Entry] = []
    for name in names where Self.validFileName(name) {
      let url = directory.appendingPathComponent(name, isDirectory: false)
      var info = stat()
      guard lstat(url.path, &info) == 0 else {
        if errno == ENOENT { continue }
        throw EngineAPIFailure.invalid("The automatic prompt cache could not be inspected.")
      }
      // Leave symbolic links untouched. Never follow or count them as engine snapshots.
      guard info.st_mode & S_IFMT == S_IFREG, info.st_size >= 0 else { continue }
      let attributes = try FileManager.default.attributesOfItem(atPath: url.path)
      let date = attributes[.modificationDate] as? Date ?? .distantPast
      result.append(Entry(fileName: name, bytes: UInt64(info.st_size), lastUsedAt: date))
    }
    return result
  }

  private func trimToLimits(excluding newest: String, protecting protectedFileNames: Set<String>, addingBytes: UInt64) throws {
    let directory = try prepareFolder()
    var entries = try contents(in: directory).filter { $0.fileName != newest }
    var total = try entries.reduce(UInt64(0)) { sum, entry in
      let (next, overflow) = sum.addingReportingOverflow(entry.bytes)
      guard !overflow else {
        throw EngineAPIFailure.insufficientStorage("The automatic prompt-cache size exceeds its safe quota.")
      }
      return next
    }
    while entries.count + 1 > Self.maximumCount || total > totalByteLimit &- min(addingBytes, totalByteLimit) {
      guard let oldest = entries.filter({ !protectedFileNames.contains($0.fileName) }).min(by: {
        if $0.lastUsedAt == $1.lastUsedAt { return $0.fileName < $1.fileName }
        return $0.lastUsedAt < $1.lastUsedAt
      }) else {
        throw EngineAPIFailure.insufficientStorage("The protected automatic prompt-cache snapshots exceed their safe quota.")
      }
      try FileManager.default.removeItem(at: directory.appendingPathComponent(oldest.fileName))
      entries.removeAll { $0.fileName == oldest.fileName }
      total = total >= oldest.bytes ? total - oldest.bytes : 0
    }
  }

  private static func validFileName(_ name: String) -> Bool {
    guard let kind = kind(of: name) else { return false }
    let fileExtension = kind.fileExtension
    let parts = name.split(separator: "-", omittingEmptySubsequences: false)
    guard parts.count == 2, parts[0].count == 64,
      parts[1].count == 64 + fileExtension.count + 1,
      parts[0].utf8.allSatisfy(isLowerHex),
      parts[1].prefix(64).utf8.allSatisfy(isLowerHex),
      String(parts[1].suffix(fileExtension.count + 1)) == "." + fileExtension else { return false }
    return true
  }

  private static func validTemporaryFileName(_ name: String) -> Bool {
    guard let kind = kind(of: name) else { return false }
    let pieces = name.split(separator: "-", omittingEmptySubsequences: false)
    guard pieces.count == 7, pieces[0] == ".tmp", pieces[1].count == 64,
      pieces[1].utf8.allSatisfy({ (48...57).contains($0) || (97...102).contains($0) }),
      pieces[2].count == 8, pieces[3].count == 4, pieces[4].count == 4,
      pieces[5].count == 4, pieces[6].hasSuffix("." + kind.fileExtension) else { return false }
    let final = String(pieces[6].dropLast(kind.fileExtension.count + 1))
    let uuidPieces = Array(pieces[2...5]) + [Substring(final)]
    return final.count == 12 && uuidPieces.allSatisfy {
      $0.utf8.allSatisfy { (48...57).contains($0) || (65...70).contains($0) }
    }
  }

  private static func isLowerHex(_ value: UInt8) -> Bool {
    (48...57).contains(value) || (97...102).contains(value)
  }
}
