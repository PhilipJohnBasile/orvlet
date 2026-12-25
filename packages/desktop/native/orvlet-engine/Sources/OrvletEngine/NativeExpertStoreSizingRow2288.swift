// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Darwin
import Foundation

/// Sizing the streamed-expert cache beyond its reservation (row 2288,
/// specs/orvlet-engine-memory-mapped-weights-v153-row-1116.md, "Store sizing waits for a previous
/// engine's memory").
///
/// Before this, a load gave the store whatever the governor reported free minus the context's
/// turn estimate. Two things were wrong. The turn estimate prices the key/value cache with its
/// linear per-token cost only; a hybrid cache's indexer and sliding windows cost more, so the
/// store could take bytes the configured context later needs. And when the engine had just been
/// restarted, the previous process's wired memory was still returning to the system: a probe taken
/// in the first milliseconds saw little free and the store started too small, which a reload
/// cannot correct without another restart.
///
/// This type prices the configured context from the model's own cache geometry, leaves the
/// working-memory reserve and the store's margin untouched, and waits a stated time for the
/// previous engine's memory to come back before it sizes.
enum NativeExpertStoreSizing {
  /// How long a restart waits for the previous engine's memory to return. Long enough for a
  /// 96 GB pack's wired pages to be reclaimed, short enough that a busy Mac does not stall a load.
  static let returnTimeout: TimeInterval = 5
  static let pollInterval: TimeInterval = 0.2
  /// A record older than this is not from the restart this load follows.
  static let recordFreshness: TimeInterval = 120

  /// A previous engine's last unload: the bytes it released and what the system reported free
  /// afterwards. Written under `<home>/Library/Caches/orvlet-engine/last-exit.json`, the same
  /// engine-owned folder as the model-identity cache; no model name or path is stored.
  struct ExitRecord: Codable, Sendable, Equatable {
    let pid: Int32
    let at: TimeInterval
    let releasedBytes: UInt64
    let returnedAvailableBytes: UInt64

    static let relativePath = "orvlet-engine/last-exit.json"
    static let maximumBytes = 4 * 1024
  }

  /// The configured context's whole cache price, from the model's geometry at the chosen precision
  /// (fused full-attention, sliding windows, indexer state and recurrent state included).
  static func kvReserveBytes(cache: KVCacheCost, tokens: Int) throws -> UInt64 {
    try cache.bytes(tokens: max(0, tokens))
  }

  /// Bytes the store may take: what is free beyond the KV reserve, the turn's working memory and
  /// the margin, rounded down to whole experts and capped by the experts not yet resident.
  static func spareBytes(
    available: UInt64, kvReserve: UInt64, working: UInt64, margin: UInt64,
    expertBytes: UInt64, ceiling: UInt64
  ) -> UInt64 {
    let (reserve, overflow) = kvReserve.addingReportingOverflow(working)
    guard !overflow, expertBytes > 0, ceiling > 0 else { return 0 }
    let (keep, keepOverflow) = reserve.addingReportingOverflow(margin)
    guard !keepOverflow, available > keep else { return 0 }
    let spare = (available - keep) / expertBytes * expertBytes
    return min(spare, ceiling / expertBytes * expertBytes)
  }

  /// The bytes this load must leave free before it sizes the store: the configured context's cache,
  /// the turn's working memory, the margin, and the store's own one-layer floor.
  static func keepFreeBytes(
    kvReserve: UInt64, working: UInt64, margin: UInt64, storeFloor: UInt64
  ) -> UInt64 {
    [kvReserve, working, margin, storeFloor].reduce(0) { total, next in
      let sum = total.addingReportingOverflow(next)
      return sum.overflow ? UInt64.max : sum.partialValue
    }
  }

  /// Waits up to `returnTimeout` for free memory to reach `minimumBytes` or the previous engine's
  /// recorded post-exit level, whichever is larger. A record from this process, a stale record, or
  /// no record returns after one probe: only a restart follows another engine's exit.
  ///
  /// `now`, `probe` and `sleep` are injected so the wait is a deterministic function in tests.
  @discardableResult
  static func waitForReturn(
    record: ExitRecord?, minimumBytes: UInt64,
    now: () -> TimeInterval = { Date().timeIntervalSince1970 },
    probe: () -> UInt64,
    sleep: (TimeInterval) -> Void = { interval in
      usleep(useconds_t(max(0, interval) * 1_000_000))
    }
  ) -> (availableBytes: UInt64, waited: TimeInterval, settled: Bool) {
    let started = now()
    var available = probe()
    guard let record, record.pid != getpid(), started - record.at >= 0,
      started - record.at <= recordFreshness
    else { return (available, 0, available >= minimumBytes) }
    let target = max(minimumBytes, record.returnedAvailableBytes)
    let deadline = started + returnTimeout
    while available < target {
      let current = now()
      guard current < deadline else { break }
      sleep(min(pollInterval, deadline - current))
      available = probe()
    }
    return (available, max(0, now() - started), available >= target)
  }

  /// Writes this engine's last unload for the next process. A failure is not a load failure: the
  /// next load simply starts without a wait.
  static func recordExit(
    releasedBytes: UInt64, availableBytes: UInt64,
    caches: URL = EngineUserDirectories.caches(),
    now: @autoclosure () -> TimeInterval = Date().timeIntervalSince1970
  ) {
    guard releasedBytes > 0 else { return }
    let record = ExitRecord(
      pid: getpid(), at: now(), releasedBytes: releasedBytes, returnedAvailableBytes: availableBytes)
    let url = caches.appendingPathComponent(ExitRecord.relativePath)
    guard let data = try? JSONEncoder().encode(record), data.count <= ExitRecord.maximumBytes else { return }
    try? FileManager.default.createDirectory(
      at: url.deletingLastPathComponent(), withIntermediateDirectories: true)
    try? data.write(to: url, options: .atomic)
  }

  /// The previous engine's record, or nil when there is none, it is oversized, or it is malformed.
  static func loadExitRecord(
    caches: URL = EngineUserDirectories.caches()
  ) -> ExitRecord? {
    let url = caches.appendingPathComponent(ExitRecord.relativePath)
    guard let values = try? url.resourceValues(forKeys: [.fileSizeKey]),
      let size = values.fileSize, size > 0, size <= ExitRecord.maximumBytes,
      let data = try? Data(contentsOf: url),
      let record = try? JSONDecoder().decode(ExitRecord.self, from: data),
      record.pid > 0, record.releasedBytes > 0, record.at > 0
    else { return nil }
    return record
  }
}
