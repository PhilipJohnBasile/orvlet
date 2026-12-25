// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import CryptoKit
import CoreFoundation
import Darwin
import Foundation

/// Optional verified download reuse, owned by ModelDownloadManager. Installed bytes never change:
/// deduplication only replaces a verified identical file with a hard link to the same bytes.
/// Filesystem work stays off the download actor; no process, network or model is started.
enum OwnedModelBlobCache {
  struct File: Sendable { let path: String; let size: Int64; let sha256: String }
  struct Identity: Codable, Equatable, Sendable {
    let device: Int64; let inode: UInt64; let size: Int64; let seconds: Int64; let nanoseconds: Int64
    init(_ value: stat) {
      device = Int64(value.st_dev); inode = UInt64(value.st_ino); size = Int64(value.st_size)
      seconds = Int64(value.st_mtimespec.tv_sec); nanoseconds = Int64(value.st_mtimespec.tv_nsec)
    }
  }
  private struct Index: Codable {
    let version: Int; let modelsPath: String; let modelsDevice: Int64; let modelsInode: UInt64
    var blobs: [String: Identity]
  }
  /// Why a maintenance attempt preserved everything; reported to the Engine log.
  private struct Refusal: Error {
    let reason: String
    static let uncertain = Refusal(reason: "uncertain")
    static let unknownFolder = Refusal(reason: "a folder in the models directory has no readable Orvlet manifest")
    static let staging = Refusal(reason: "a download is staged")
    static let budget = Refusal(reason: "the maintenance budget was exhausted")
    static let cancelled = Refusal(reason: "cancelled")
    static let busy = Refusal(reason: "another owner holds the cache lock")
    static let ownership = Refusal(reason: "the cache ownership index does not match this models directory")
  }
  /// One maintenance attempt: what it did, or why it preserved everything.
  struct Outcome: Sendable, Equatable {
    var removed = 0
    var deduplicated = 0
    var reclaimedBytes: Int64 = 0
    var refusal: String?
  }
  private struct Budget {
    var scans = 33; var entries = 32_768; var metadataBytes = 32 << 20
    var verificationBytes: Int64 = 128 << 30
  }
  private static func offActor<T: Sendable>(_ work: @escaping @Sendable () -> T) async -> T {
    let task = Task.detached(priority: .utility, operation: work)
    return await withTaskCancellationHandler(operation: { await task.value }, onCancel: { task.cancel() })
  }
  private static let directory = "model-blobs"
  private static let indexName = "ownership.json"

  static func retain(_ entries: [File], installed: URL, models: URL, state: URL?) async {
    await offActor {
      try? withCache(models: models, state: state, create: true) { cache, index in
        for entry in entries where hash(entry.sha256) && safePath(entry.path) && entry.size > 0 {
          let source = installed.appendingPathComponent(entry.path)
          guard source.standardizedFileURL.path == source.resolvingSymlinksInPath().path,
            source.path.hasPrefix(models.path + "/"),
            let identity = try? verified(source, size: entry.size, sha256: entry.sha256) else { continue }
          // A cache filename is immutable: existing/unindexed data is never adopted or replaced.
          var existing = stat()
          if fstatat(cache, entry.sha256, &existing, AT_SYMLINK_NOFOLLOW) == 0 { continue }
          guard errno == ENOENT, linkat(AT_FDCWD, source.path, cache, entry.sha256, 0) == 0 else { continue }
          var linked = stat()
          guard fstatat(cache, entry.sha256, &linked, AT_SYMLINK_NOFOLLOW) == 0,
            linked.st_mode & S_IFMT == S_IFREG, Identity(linked) == identity else {
            _ = unlinkat(cache, entry.sha256, 0); continue
          }
          index.blobs[entry.sha256] = identity
          try persist(index, cache: cache)
        }
      }
    }
  }

  static func lookup(sha256: String, size: Int64, models: URL, state: URL?) async -> URL? {
    await offActor {
      guard hash(sha256), size > 0 else { return nil }
      return try? withCache(models: models, state: state, create: false) { cache, index in
        var value = stat()
        guard let identity = index.blobs[sha256], identity.size == size,
          fstatat(cache, sha256, &value, AT_SYMLINK_NOFOLLOW) == 0,
          value.st_mode & S_IFMT == S_IFREG, Identity(value) == identity,
          let state else { throw Refusal.uncertain }
        return state.appendingPathComponent(directory).appendingPathComponent(sha256)
      }
    }
  }

  @discardableResult
  static func prune(models: URL, state: URL?, enabled: Bool = true) async -> Int {
    await pruneReport(models: models, state: state, enabled: enabled).removed
  }

  /// Prunes like `prune` and says why an attempt removed nothing when it refused.
  static func pruneReport(models: URL, state: URL?, enabled: Bool = true) async -> Outcome {
    guard enabled else { return Outcome() }
    guard !Task.isCancelled else { return Outcome(refusal: Refusal.cancelled.reason) }
    if !cacheExists(state) { return Outcome() }
    return await offActor {
      outcome { try withCache(models: models, state: state, create: false) { cache, index in
        var budget = Budget()
        let references = try installedReferences(models, budget: &budget)
        var removed = 0
        var cancelled = false
        let candidates = index.blobs.keys.filter { !references.contains($0) }.sorted().prefix(16)
        for name in candidates {
          guard !Task.isCancelled else { cancelled = true; break }
          guard let identity = index.blobs[name] else { throw Refusal.uncertain }
          var value = stat()
          guard fstatat(cache, name, &value, AT_SYMLINK_NOFOLLOW) == 0,
            value.st_mode & S_IFMT == S_IFREG, value.st_nlink == 1,
            Identity(value) == identity else { continue }
          // Recheck the complete reference set immediately before each unlink; cache insertions
          // use this same exclusive lock. Additional hard links are independently preserved.
          guard try !installedReferences(models, budget: &budget).contains(name),
            identity.size <= budget.verificationBytes / 2 else { continue }
          budget.verificationBytes -= identity.size * 2
          let checked = try? verified(name, directory: cache, size: identity.size, sha256: name)
          // A cancelled digest is a stop, not a mismatch: say so instead of ending silently.
          guard !Task.isCancelled else { cancelled = true; break }
          guard checked == identity else { continue }
          if removeMatched(name, identity: identity, cache: cache, stillUnreferenced: {
            try !installedReferences(models, budget: &budget).contains(name)
          }) { index.blobs.removeValue(forKey: name); removed += 1 }
        }
        if removed > 0 { try persist(index, cache: cache) }
        return Outcome(removed: removed, refusal: cancelled ? Refusal.cancelled.reason : nil)
      } }
    }
  }

  /// Finds installed files that are byte-identical copies (same size, then the same SHA-256) and
  /// replaces every copy but one with a hard link to an owned cache entry, so the duplicate takes
  /// no extra space. Only files listed in validated Orvlet manifests under the models directory are
  /// considered; Hugging Face, Ollama, LM Studio and other caches are never read for this or written.
  /// Bounded and cancellable; any uncertainty preserves every file.
  static func deduplicate(models: URL, state: URL?, enabled: Bool = true, minimumBytes: Int64 = 1 << 20) async -> Outcome {
    guard enabled else { return Outcome() }
    guard !Task.isCancelled else { return Outcome(refusal: Refusal.cancelled.reason) }
    return await offActor {
      // A models directory that does not exist yet (a fresh install) holds nothing to merge.
      var root = stat()
      if lstat(models.path, &root) != 0, errno == ENOENT { return Outcome() }
      // A read-only look first, so a library without duplicates never gains a cache directory.
      var preview = Budget()
      let files: [InstalledFile]
      do { files = try installedFiles(models, budget: &preview) } catch { return outcome { throw error } }
      guard !duplicateGroups(files, minimumBytes: minimumBytes).isEmpty else { return Outcome() }
      return outcome { try withCache(models: models, state: state, create: true) { cache, index in
        var budget = Budget()
        var result = Outcome()
        let groups = duplicateGroups(try installedFiles(models, budget: &budget), minimumBytes: minimumBytes).prefix(16)
        // Work already done stays done (each admission is persisted); a stop preserves the rest.
        groups: for group in groups {
          // Hash each distinct inode once; identical sizes are only candidates.
          var byDigest: [String: [InstalledFile]] = [:]
          var seen: Set<UInt64> = []
          for file in group where seen.insert(file.identity.inode).inserted {
            guard !Task.isCancelled else { result.refusal = Refusal.cancelled.reason; break groups }
            // The digest, and the recheck of a replaced copy before it is removed.
            guard file.identity.size * 2 <= budget.verificationBytes else { result.refusal = Refusal.budget.reason; break groups }
            budget.verificationBytes -= file.identity.size * 2
            guard let digest = try? digestIdentity(file) else { continue }
            // A manifest that names another digest is not trusted for merging.
            if let declared = file.sha256, declared != digest.sha256 { continue }
            byDigest[digest.sha256, default: []].append(file)
          }
          for (sha256, copies) in byDigest.sorted(by: { $0.key < $1.key }) where copies.count > 1 {
            guard let canonical = try canonicalEntry(sha256, copies: copies, cache: cache, index: &index) else { continue }
            for copy in copies where copy.identity.inode != canonical.inode {
              guard !Task.isCancelled else { result.refusal = Refusal.cancelled.reason; break groups }
              if let reclaimed = replaceWithLink(copy, sha256: sha256, canonical: canonical, cache: cache) {
                result.deduplicated += 1
                result.reclaimedBytes += reclaimed
              }
            }
          }
        }
        return result
      } }
    }
  }

  // MARK: - Existing duplicates

  private struct InstalledFile: Sendable {
    let folder: URL; let path: String; let sha256: String?; let identity: Identity
  }

  /// Candidate sets: the same size, then the same manifest SHA-256 (recorded when the download was
  /// verified). A file without a recorded digest joins every same-size set and is hashed. Copies
  /// that already share one inode are not candidates, so a deduplicated library is not re-read.
  private static func duplicateGroups(_ files: [InstalledFile], minimumBytes: Int64) -> [[InstalledFile]] {
    let candidates = files.filter { $0.identity.size >= max(1, minimumBytes) && !$0.path.contains("/") }
    var groups: [[InstalledFile]] = []
    for sameSize in Dictionary(grouping: candidates, by: { $0.identity.size }).values {
      let unknown = sameSize.filter { $0.sha256 == nil }
      let sets = unknown.isEmpty ? Array(Dictionary(grouping: sameSize, by: { $0.sha256! }).values) : [sameSize]
      groups += sets.filter { Set($0.map { "\($0.identity.device):\($0.identity.inode)" }).count > 1 }
    }
    return groups.sorted { $0[0].identity.size > $1[0].identity.size }
  }

  private static func digestIdentity(_ file: InstalledFile) throws -> (sha256: String, identity: Identity) {
    let descriptor = open(file.folder.appendingPathComponent(file.path).path, O_RDONLY | O_NOFOLLOW | O_NONBLOCK | O_CLOEXEC)
    guard descriptor >= 0 else { throw Refusal.uncertain }
    let handle = FileHandle(fileDescriptor: descriptor, closeOnDealloc: true)
    defer { try? handle.close() }
    var before = stat()
    guard fstat(descriptor, &before) == 0, before.st_mode & S_IFMT == S_IFREG, Identity(before) == file.identity
    else { throw Refusal.uncertain }
    var digest = SHA256()
    while let bytes = try handle.read(upToCount: 4 << 20), !bytes.isEmpty {
      guard !Task.isCancelled else { throw Refusal.cancelled }; digest.update(data: bytes)
    }
    var after = stat()
    guard fstat(descriptor, &after) == 0, Identity(before) == Identity(after) else { throw Refusal.uncertain }
    return (digest.finalize().map({ String(format: "%02x", $0) }).joined(), Identity(after))
  }

  /// The owned cache entry every copy will share: the indexed entry when it still matches, or the
  /// first copy admitted now exactly as a verified download is.
  private static func canonicalEntry(_ sha256: String, copies: [InstalledFile], cache: Int32,
    index: inout Index) throws -> Identity? {
    var value = stat()
    if let identity = index.blobs[sha256] {
      guard fstatat(cache, sha256, &value, AT_SYMLINK_NOFOLLOW) == 0, value.st_mode & S_IFMT == S_IFREG,
        Identity(value) == identity else { return nil }
      return identity
    }
    // A cache filename is immutable: an unindexed file there is never adopted or replaced.
    guard fstatat(cache, sha256, &value, AT_SYMLINK_NOFOLLOW) != 0, errno == ENOENT else { return nil }
    let first = copies[0]
    let folder = open(first.folder.path, O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC)
    guard folder >= 0 else { return nil }
    defer { close(folder) }
    guard linkat(folder, first.path, cache, sha256, 0) == 0 else { return nil }
    guard fstatat(cache, sha256, &value, AT_SYMLINK_NOFOLLOW) == 0, value.st_mode & S_IFMT == S_IFREG,
      Identity(value).inode == first.identity.inode, Identity(value).size == first.identity.size,
      (try? verified(sha256, directory: cache, size: first.identity.size, sha256: sha256)) != nil else {
      _ = unlinkat(cache, sha256, 0); return nil
    }
    index.blobs[sha256] = Identity(value)
    try persist(index, cache: cache)
    return Identity(value)
  }

  /// Atomically swaps one verified copy for a hard link to the canonical entry, then removes the
  /// swapped-out copy only when it is still exactly the bytes that were hashed. Returns the bytes
  /// freed (0 when another hard link still holds the old copy), or nil when nothing changed.
  private static func replaceWithLink(_ copy: InstalledFile, sha256: String, canonical: Identity, cache: Int32) -> Int64? {
    let folder = open(copy.folder.path, O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC)
    guard folder >= 0 else { return nil }
    defer { close(folder) }
    let temporary = ".orvlet-dedup-" + UUID().uuidString
    guard linkat(cache, sha256, folder, temporary, 0) == 0 else { return nil }
    var linked = stat(), current = stat()
    guard fstatat(folder, temporary, &linked, AT_SYMLINK_NOFOLLOW) == 0, linked.st_ino == canonical.inode,
      fstatat(folder, copy.path, &current, AT_SYMLINK_NOFOLLOW) == 0, current.st_mode & S_IFMT == S_IFREG,
      Identity(current) == copy.identity,
      renameatx_np(folder, temporary, folder, copy.path, UInt32(RENAME_SWAP)) == 0 else {
      _ = unlinkat(folder, temporary, 0); return nil
    }
    // `temporary` now names the old copy. It must still be exactly the hashed bytes (identity and a
    // second digest, so a same-size edit with a restored timestamp is caught); otherwise swap back.
    var old = stat()
    guard fstatat(folder, temporary, &old, AT_SYMLINK_NOFOLLOW) == 0, Identity(old) == copy.identity,
      (try? verified(temporary, directory: folder, size: copy.identity.size, sha256: sha256)) == copy.identity else {
      _ = renameatx_np(folder, temporary, folder, copy.path, UInt32(RENAME_SWAP))
      return nil
    }
    let freed: Int64 = old.st_nlink == 1 ? Int64(old.st_size) : 0
    guard unlinkat(folder, temporary, 0) == 0 else { return 0 }
    return freed
  }

  private static func cacheExists(_ state: URL?) -> Bool {
    guard let state else { return false }
    var value = stat()
    return lstat(state.appendingPathComponent(directory).path, &value) == 0
  }

  private static func outcome(_ body: () throws -> Outcome) -> Outcome {
    do { return try body() } catch let refusal as Refusal { return Outcome(refusal: refusal.reason) } catch {
      return Outcome(refusal: Refusal.uncertain.reason)
    }
  }

  private static func withCache<T>(models: URL, state: URL?, create: Bool,
    _ body: (Int32, inout Index) throws -> T) throws -> T {
    guard let state, models.isFileURL, state.isFileURL,
      models.standardizedFileURL.path == models.resolvingSymlinksInPath().path,
      state.standardizedFileURL.path == state.resolvingSymlinksInPath().path else { throw Refusal.uncertain }
    let modelFD = open(models.path, O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC)
    guard modelFD >= 0 else { throw Refusal.uncertain }
    defer { close(modelFD) }
    var modelIdentity = stat()
    guard fstat(modelFD, &modelIdentity) == 0 else { throw Refusal.uncertain }
    let stateFD = open(state.path, O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC)
    guard stateFD >= 0 else { throw Refusal.uncertain }
    defer { close(stateFD) }
    let created = create && mkdirat(stateFD, directory, 0o700) == 0
    let cache = openat(stateFD, directory, O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC)
    guard cache >= 0 else { throw Refusal.uncertain }
    defer { close(cache) }
    var cacheIdentity = stat()
    guard fstat(cache, &cacheIdentity) == 0, cacheIdentity.st_uid == getuid(),
      cacheIdentity.st_mode & 0o077 == 0 else { throw Refusal.uncertain }
    if !created {
      // Refuse an existing directory before creating even a lock file in it.
      let existing = try JSONDecoder().decode(Index.self, from: read(indexName, directory: cache, maximum: 16 << 20))
      guard existing.version == 1, existing.modelsPath == models.path,
        existing.modelsDevice == Int64(modelIdentity.st_dev), existing.modelsInode == UInt64(modelIdentity.st_ino)
        else { throw Refusal.ownership }
    }
    let lock = openat(cache, "lock", O_CREAT | O_RDWR | O_NOFOLLOW | O_CLOEXEC, 0o600)
    guard lock >= 0 else { throw Refusal.uncertain }
    defer { close(lock) }
    var lockIdentity = stat()
    guard fstat(lock, &lockIdentity) == 0, lockIdentity.st_mode & S_IFMT == S_IFREG,
      lockIdentity.st_nlink == 1, lockIdentity.st_uid == getuid() else { throw Refusal.uncertain }
    guard flock(lock, LOCK_EX | LOCK_NB) == 0 else { throw Refusal.busy }
    defer { flock(lock, LOCK_UN) }
    var index: Index
    if created {
      index = Index(version: 1, modelsPath: models.path, modelsDevice: Int64(modelIdentity.st_dev),
        modelsInode: UInt64(modelIdentity.st_ino), blobs: [:])
      try persist(index, cache: cache)
    } else {
      index = try JSONDecoder().decode(Index.self, from: read(indexName, directory: cache, maximum: 16 << 20))
    }
    guard index.version == 1, index.modelsPath == models.path,
      index.modelsDevice == Int64(modelIdentity.st_dev), index.modelsInode == UInt64(modelIdentity.st_ino),
      index.blobs.count <= 100_000, index.blobs.keys.allSatisfy({ hash($0) }),
      index.blobs.values.allSatisfy({ $0.size > 0 }) else { throw Refusal.uncertain }
    // A renamed/replaced cache root cannot authorize work on the stale descriptor.
    var named = stat()
    guard fstatat(stateFD, directory, &named, AT_SYMLINK_NOFOLLOW) == 0,
      named.st_dev == cacheIdentity.st_dev, named.st_ino == cacheIdentity.st_ino else { throw Refusal.uncertain }
    return try body(cache, &index)
  }

  private static func boundedChildren(_ directory: URL, maximum: Int) throws -> [URL] {
    var failed = false
    guard let enumerator = FileManager.default.enumerator(at: directory, includingPropertiesForKeys: nil,
      options: [.skipsSubdirectoryDescendants], errorHandler: { _, _ in failed = true; return false })
      else { throw Refusal.uncertain }
    var children: [URL] = []
    while let child = enumerator.nextObject() as? URL {
      guard !Task.isCancelled, children.count < maximum else { throw Refusal.uncertain }
      children.append(child)
    }
    guard !failed else { throw Refusal.uncertain }
    return children
  }

  private static func installedReferences(_ models: URL, budget: inout Budget) throws -> Set<String> {
    Set(try installedFiles(models, budget: &budget).compactMap(\.sha256))
  }

  /// Every file listed by a validated Orvlet manifest under the models directory. Any folder or
  /// entry that cannot be validated refuses the whole attempt.
  private static func installedFiles(_ models: URL, budget: inout Budget) throws -> [InstalledFile] {
    guard !Task.isCancelled else { throw Refusal.cancelled }
    guard budget.scans > 0 else { throw Refusal.budget }
    budget.scans -= 1
    let children = try boundedChildren(models, maximum: min(4096, budget.entries))
    budget.entries -= children.count
    var files: [InstalledFile] = []
    for child in children {
      guard !Task.isCancelled else { throw Refusal.cancelled }
      if child.lastPathComponent == ".orvlet-downloads" {
        var staging = stat()
        guard lstat(child.path, &staging) == 0, staging.st_mode & S_IFMT == S_IFDIR else { throw Refusal.uncertain }
        guard try boundedChildren(child, maximum: 1).isEmpty else { throw Refusal.staging }
        continue
      }
      // Imported/unknown model folders may contain user data; uncertainty prevents reclamation.
      var folder = stat()
      if child.lastPathComponent.hasPrefix(".") {
        guard lstat(child.path, &folder) == 0, folder.st_mode & S_IFMT == S_IFREG else { throw Refusal.uncertain }
        continue
      }
      guard lstat(child.path, &folder) == 0, folder.st_mode & S_IFMT == S_IFDIR else { throw Refusal.unknownFolder }
      let descriptor = open(child.path, O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC)
      guard descriptor >= 0 else { throw Refusal.uncertain }
      defer { close(descriptor) }
      guard budget.metadataBytes > 0 else { throw Refusal.budget }
      guard let data = try? read(".orvlet-model.json", directory: descriptor, maximum: min(16 << 20, budget.metadataBytes))
      else { throw Refusal.unknownFolder }
      budget.metadataBytes -= data.count
      guard let manifest = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
        let entries = manifest["files"] as? [[String: Any]], !entries.isEmpty, entries.count <= budget.entries else { throw Refusal.unknownFolder }
      budget.entries -= entries.count
      for entry in entries {
        guard !Task.isCancelled else { throw Refusal.cancelled }
        guard let path = entry["path"] as? String, safePath(path),
          let size = entry["size"] as? NSNumber, CFGetTypeID(size) != CFBooleanGetTypeID(),
          size.int64Value >= 0, size.doubleValue == Double(size.int64Value) else { throw Refusal.uncertain }
        let file = child.appendingPathComponent(path)
        var identity = stat()
        guard file.standardizedFileURL.path == file.resolvingSymlinksInPath().path,
          lstat(file.path, &identity) == 0, identity.st_mode & S_IFMT == S_IFREG,
          identity.st_size == size.int64Value else { throw Refusal.uncertain }
        if let sha256 = entry["sha256"] as? String {
          guard hash(sha256) else { throw Refusal.uncertain }
          files.append(InstalledFile(folder: child, path: path, sha256: sha256, identity: Identity(identity)))
        } else {
          guard let gitOid = entry["gitOid"] as? String, hash(gitOid, count: 40) else { throw Refusal.uncertain }
          files.append(InstalledFile(folder: child, path: path, sha256: nil, identity: Identity(identity)))
        }
      }
    }
    return files
  }

  private static func verified(_ source: URL, size: Int64, sha256: String) throws -> Identity {
    let descriptor = open(source.path, O_RDONLY | O_NOFOLLOW | O_NONBLOCK | O_CLOEXEC)
    guard descriptor >= 0 else { throw Refusal.uncertain }
    return try verified(descriptor, size: size, sha256: sha256)
  }

  private static func verified(_ name: String, directory: Int32, size: Int64, sha256: String) throws -> Identity {
    let descriptor = openat(directory, name, O_RDONLY | O_NOFOLLOW | O_NONBLOCK | O_CLOEXEC)
    guard descriptor >= 0 else { throw Refusal.uncertain }
    return try verified(descriptor, size: size, sha256: sha256)
  }

  private static func verified(_ descriptor: Int32, size: Int64, sha256: String) throws -> Identity {
    let handle = FileHandle(fileDescriptor: descriptor, closeOnDealloc: true)
    defer { try? handle.close() }
    var before = stat()
    guard !Task.isCancelled, fstat(descriptor, &before) == 0, before.st_mode & S_IFMT == S_IFREG, before.st_size == size else { throw Refusal.uncertain }
    var digest = SHA256()
    while let bytes = try handle.read(upToCount: 4 << 20), !bytes.isEmpty {
      guard !Task.isCancelled else { throw Refusal.uncertain }; digest.update(data: bytes)
    }
    var after = stat()
    guard fstat(descriptor, &after) == 0, Identity(before) == Identity(after),
      digest.finalize().map({ String(format: "%02x", $0) }).joined() == sha256 else { throw Refusal.uncertain }
    return Identity(after)
  }

  private static func removeMatched(_ name: String, identity: Identity, cache: Int32,
    stillUnreferenced: () throws -> Bool) -> Bool {
    let quarantine = ".prune-" + UUID().uuidString
    guard renameatx_np(cache, name, cache, quarantine, UInt32(RENAME_EXCL)) == 0 else { return false }
    var moved = stat()
    guard fstatat(cache, quarantine, &moved, AT_SYMLINK_NOFOLLOW) == 0,
      moved.st_mode & S_IFMT == S_IFREG, moved.st_nlink == 1, Identity(moved) == identity,
      (try? verified(quarantine, directory: cache, size: identity.size, sha256: name)) == identity else {
      // Restore without overwriting a newly appeared file. If restoration fails, preserve the
      // quarantine entry; uncertain data is never unlinked, including after a crash.
      _ = renameatx_np(cache, quarantine, cache, name, UInt32(RENAME_EXCL))
      return false
    }
    if !Task.isCancelled, (try? stillUnreferenced()) == true,
      unlinkat(cache, quarantine, 0) == 0 { return true }
    _ = renameatx_np(cache, quarantine, cache, name, UInt32(RENAME_EXCL))
    return false
  }

  private static func read(_ name: String, directory: Int32, maximum: Int) throws -> Data {
    let descriptor = openat(directory, name, O_RDONLY | O_NOFOLLOW | O_NONBLOCK | O_CLOEXEC)
    guard descriptor >= 0 else { throw Refusal.uncertain }
    let handle = FileHandle(fileDescriptor: descriptor, closeOnDealloc: true)
    defer { try? handle.close() }
    var before = stat()
    guard fstat(descriptor, &before) == 0, before.st_mode & S_IFMT == S_IFREG,
      before.st_size > 0, before.st_size <= maximum else { throw Refusal.uncertain }
    let bytes = try handle.read(upToCount: maximum + 1) ?? Data()
    var after = stat()
    guard bytes.count == Int(before.st_size), fstat(descriptor, &after) == 0,
      Identity(before) == Identity(after) else { throw Refusal.uncertain }
    return bytes
  }

  private static func persist(_ index: Index, cache: Int32) throws {
    let temporary = ".ownership-" + UUID().uuidString
    let descriptor = openat(cache, temporary, O_CREAT | O_EXCL | O_WRONLY | O_NOFOLLOW | O_CLOEXEC, 0o600)
    guard descriptor >= 0 else { throw Refusal.uncertain }
    defer { close(descriptor); _ = unlinkat(cache, temporary, 0) }
    let bytes = try JSONEncoder().encode(index)
    try bytes.withUnsafeBytes { buffer in
      var offset = 0
      while offset < buffer.count {
        let written = Darwin.write(descriptor, buffer.baseAddress!.advanced(by: offset), buffer.count - offset)
        guard written > 0 else { throw Refusal.uncertain }; offset += written
      }
    }
    guard fsync(descriptor) == 0, renameat(cache, temporary, cache, indexName) == 0 else { throw Refusal.uncertain }
  }

  private static func hash(_ value: String, count: Int = 64) -> Bool {
    value.count == count && value.utf8.allSatisfy { (48...57).contains($0) || (97...102).contains($0) }
  }
  private static func safePath(_ value: String) -> Bool {
    value == "1_Pooling/config.json" || (!value.isEmpty && value != "." && value != ".." && value.utf8.allSatisfy {
      (48...57).contains($0) || (65...90).contains($0) || (97...122).contains($0) || [45, 46, 95].contains($0)
    })
  }
}
