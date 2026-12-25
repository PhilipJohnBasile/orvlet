// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Darwin
import Foundation
import MLX
import MLXLMCommon

/// Cold-KV storage I/O policy and macOS `F_NOCACHE` descriptor helpers (row 3456,
/// specs/dec-2026-audit-council-upgrades.md), mirroring `resolveColdKvStoragePolicy` in
/// `packages/services/src/model-foundry/tensorDeltaSync.ts`.
///
/// Cold KV spills and SSD prefix-cache snapshots can stream gigabytes through the file system.
/// Setting `fcntl(fd, F_NOCACHE, 1)` on macOS keeps those sequential cold-KV reads and writes
/// from evicting hot model weights out of Apple Silicon unified page cache. Failures from `fcntl`
/// are logged cleanly without paths or secrets and degrade safely to buffered I/O.
enum NativeColdKVStoragePolicy {
  /// Default sequential segment size (4 MiB), matching `tensorDeltaSync.ts`.
  static let defaultSegmentBytes = 4 << 20

  #if os(macOS)
  static let isDarwinHost = true
  #else
  static let isDarwinHost = false
  #endif

  struct Policy: Equatable, Sendable {
    let useFNocache: Bool
    let segmentBytes: Int
    let prewarmInitialWeightPages: Bool
    let reason: String
  }

  enum Role: String, Sendable {
    case read
    case write
    case readWrite = "read-write"
  }

  struct Metrics: Equatable, Sendable {
    var appliedReads = 0
    var appliedWrites = 0
    var appliedReadWrites = 0
    var failures = 0

    var totalApplied: Int { appliedReads + appliedWrites + appliedReadWrites }
  }

  struct Event: Equatable, Sendable {
    let role: Role
    let scope: String
    let succeeded: Bool
    let errnoValue: Int32
  }

  private static let lock = NSLock()
  nonisolated(unsafe) private static var _metrics = Metrics()
  @TaskLocal private static var taskObserver: (@Sendable (Event) -> Void)?
  @TaskLocal private static var taskErrorLogger: (@Sendable (String) -> Void)?

  static var metrics: Metrics {
    lock.withLock { _metrics }
  }

  static func resetMetricsForTesting() {
    lock.withLock { _metrics = Metrics() }
  }

  /// Installs a task-local test observer and optional error-log sink while running `body`,
  /// keeping concurrent test suites isolated from one another.
  static func withObserverForTesting<T>(
    _ observer: (@Sendable (Event) -> Void)?,
    errorLogger: (@Sendable (String) -> Void)? = nil,
    _ body: () throws -> T
  ) rethrows -> T {
    try $taskObserver.withValue(observer) {
      try $taskErrorLogger.withValue(errorLogger) {
        try body()
      }
    }
  }

  /// Resolves cold-KV storage policy hints (mirrors `resolveColdKvStoragePolicy` in TS).
  static func resolve(
    isDarwin: Bool = isDarwinHost,
    isExternalOrNetworkVolume: Bool = false,
    coldKvActive: Bool
  ) -> Policy {
    let useFNocache = isDarwin && coldKvActive
    let prewarmInitialWeightPages = isExternalOrNetworkVolume
    var reasons: [String] = []
    if useFNocache {
      reasons.append("Enable macOS F_NOCACHE on cold KV SSD segments to preserve unified weight page cache.")
    }
    if prewarmInitialWeightPages {
      reasons.append("Pre-warm initial weight pages before Metal dispatch to prevent slow-disk GPU watchdogs.")
    }
    if reasons.isEmpty {
      reasons.append("Standard internal-NVMe buffered I/O policy.")
    }
    return Policy(
      useFNocache: useFNocache,
      segmentBytes: defaultSegmentBytes,
      prewarmInitialWeightPages: prewarmInitialWeightPages,
      reason: reasons.joined(separator: " ")
    )
  }

  /// Applies `fcntl(descriptor, F_NOCACHE, 1)` on macOS cold-KV file descriptors.
  /// Returns `true` when `F_NOCACHE` was enabled, `false` when unavailable or if `fcntl` failed
  /// (errors are logged cleanly without paths/secrets and never abort the caller's I/O).
  @discardableResult
  static func applyNoCache(
    to descriptor: Int32,
    role: Role,
    scope: String,
    isDarwin: Bool = isDarwinHost
  ) -> Bool {
    guard resolve(isDarwin: isDarwin, coldKvActive: true).useFNocache else { return false }
    #if os(macOS)
    let result = Darwin.fcntl(descriptor, F_NOCACHE, 1)
    if result == 0 {
      lock.withLock {
        switch role {
        case .read: _metrics.appliedReads += 1
        case .write: _metrics.appliedWrites += 1
        case .readWrite: _metrics.appliedReadWrites += 1
        }
      }
      taskObserver?(Event(role: role, scope: scope, succeeded: true, errnoValue: 0))
      return true
    }
    let err = errno
    let description = String(cString: strerror(err))
    let line = "[orvlet-engine] cold-kv F_NOCACHE failed (\(scope), role=\(role.rawValue), errno=\(err)): \(description)"
    lock.withLock { _metrics.failures += 1 }
    if let logger = taskErrorLogger {
      logger(line)
    } else {
      try? FileHandle.standardError.write(contentsOf: Data((line + "\n").utf8))
    }
    taskObserver?(Event(role: role, scope: scope, succeeded: false, errnoValue: err))
    return false
    #else
    return false
    #endif
  }

  /// Writes `data` sequentially in 4 MiB segments through a Darwin file descriptor configured with
  /// `F_NOCACHE` (mode `0600`, never following symbolic links).
  static func writeData(
    _ data: Data,
    to url: URL,
    exclusive: Bool = false,
    scope: String,
    segmentBytes: Int = defaultSegmentBytes
  ) throws {
    let flags: Int32 = O_WRONLY | O_CREAT | O_NOFOLLOW | O_CLOEXEC | (exclusive ? O_EXCL : O_TRUNC)
    let descriptor = Darwin.open(url.path, flags, mode_t(0o600))
    guard descriptor >= 0 else {
      throw CoreFailure(code: "io", message: "Cold KV file could not be opened for writing (\(scope)).")
    }
    defer { Darwin.close(descriptor) }
    _ = applyNoCache(to: descriptor, role: .write, scope: scope)
    let chunkLimit = max(4096, segmentBytes)
    try data.withUnsafeBytes { raw in
      guard let base = raw.baseAddress else { return }
      var offset = 0
      while offset < raw.count {
        let count = min(chunkLimit, raw.count - offset)
        let wrote = Darwin.write(descriptor, base.advanced(by: offset), count)
        if wrote < 0, errno == EINTR { continue }
        guard wrote > 0 else {
          throw CoreFailure(code: "io", message: "Cold KV file write failed (\(scope)).")
        }
        offset += wrote
      }
    }
  }

  /// Reads a regular file sequentially in 4 MiB segments through a Darwin file descriptor configured
  /// with `F_NOCACHE`, never following symbolic links and enforcing `maximumBytes`.
  static func readData(
    from url: URL,
    maximumBytes: UInt64 = AutomaticPromptCacheStore.maximumFileBytes,
    scope: String,
    segmentBytes: Int = defaultSegmentBytes
  ) throws -> Data {
    let descriptor = Darwin.open(url.path, O_RDONLY | O_NOFOLLOW | O_CLOEXEC)
    guard descriptor >= 0 else {
      throw CoreFailure(code: "io", message: "Cold KV file could not be opened for reading (\(scope)).")
    }
    defer { Darwin.close(descriptor) }
    var info = stat()
    guard fstat(descriptor, &info) == 0, info.st_mode & S_IFMT == S_IFREG, info.st_size >= 0,
      UInt64(info.st_size) <= maximumBytes else {
      throw CoreFailure(code: "invalid_model", message: "Cold KV file is not a valid regular file (\(scope)).")
    }
    _ = applyNoCache(to: descriptor, role: .read, scope: scope)
    let total = Int(info.st_size)
    if total == 0 { return Data() }
    var buffer = Data(count: total)
    let chunkLimit = max(4096, segmentBytes)
    try buffer.withUnsafeMutableBytes { raw in
      guard let base = raw.baseAddress else { return }
      var offset = 0
      while offset < total {
        let count = min(chunkLimit, total - offset)
        let got = Darwin.read(descriptor, base.advanced(by: offset), count)
        if got < 0, errno == EINTR { continue }
        guard got > 0 else {
          throw CoreFailure(code: "io", message: "Cold KV file read truncated unexpectedly (\(scope)).")
        }
        offset += got
      }
    }
    return buffer
  }

  /// Serializes a prompt-cache snapshot and writes it with `F_NOCACHE`.
  static func savePromptCacheNoCache(
    url: URL,
    cache: [KVCache],
    metadata: [String: String] = [:],
    state: LMOutput.State? = nil,
    scope: String
  ) throws {
    let data = try savePromptCacheData(cache: cache, metadata: metadata, state: state)
    try writeData(data, to: url, exclusive: false, scope: scope)
  }

  /// Reads a prompt-cache snapshot with `F_NOCACHE` and materializes all lazy MLX arrays before
  /// the backing `Data` buffer is released.
  static func loadPromptCacheSnapshotNoCache(
    url: URL,
    maximumBytes: UInt64 = AutomaticPromptCacheStore.maximumFileBytes,
    scope: String
  ) throws -> PromptCacheSnapshot {
    let data = try readData(from: url, maximumBytes: maximumBytes, scope: scope)
    let snapshot = try loadPromptCacheSnapshot(data: data)
    var toEval: [MLXArray] = snapshot.cache.flatMap(\.state) + snapshot.cache.flatMap { $0.innerState() }
    if let state = snapshot.state {
      if let row = state[NativePromptBoundaryRow.stateKey] { toEval.append(row) }
      if let dflash = state[NativeAutomaticPromptCache.dflashFeaturesKey] { toEval.append(dflash) }
      if let pos = state[glm4vPrecomputedPositionIdsKey] { toEval.append(pos) }
      if let deltas = state[glm4vRopeDeltasKey] { toEval.append(deltas) }
    }
    if !toEval.isEmpty { eval(toEval) }
    return snapshot
  }
}
