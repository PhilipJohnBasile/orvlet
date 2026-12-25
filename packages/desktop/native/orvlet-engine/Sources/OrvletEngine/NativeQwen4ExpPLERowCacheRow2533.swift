// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation

/// Row 2533: how a streamed per-layer n-gram (PLE) table is held in memory.
///
/// `bounded(bytes:)` keeps a least-recently-used cache of decoded rows no larger than `bytes`
/// (the table itself stays on disk and misses are read with `pread`). `off` turns the row cache
/// off and loads the whole table into memory on first use, for Macs where it fits.
enum NativeQwen4ExpPLERowCachePolicy: Equatable, Sendable {
  case bounded(bytes: Int)
  case off

  /// 64 MiB: small next to any model that needs streaming, large enough to hold the hot rows of a
  /// decode loop.
  static let defaultBytes = 64 << 20

  /// The Settings choice (engine option `pleRowCacheMiB`): nil defers to the environment, 0 is `off`,
  /// a positive size is the budget in MiB. Applied to tables opened after it is set.
  static let configuredMiB = LockedBox<Int?>(nil)

  /// The policy a table opened now uses: the saved setting, else the environment, else the default.
  static func current(_ environment: [String: String] = ProcessInfo.processInfo.environment) -> Self {
    guard let configured = configuredMiB.value else { return fromEnvironment(environment) }
    if configured == 0 { return .off }
    if configured > 0, configured <= 1 << 20 { return .bounded(bytes: configured << 20) }
    return fromEnvironment(environment)
  }

  /// `ORVLET_QWEN4_PLE_ROW_CACHE_MB`: a size in MiB, or `off` / `0` to load the whole table.
  /// Unset or unreadable values use the default size.
  static func fromEnvironment(_ environment: [String: String] = ProcessInfo.processInfo.environment) -> Self {
    guard let raw = environment["ORVLET_QWEN4_PLE_ROW_CACHE_MB"]?.trimmingCharacters(in: .whitespaces).lowercased()
    else { return .bounded(bytes: defaultBytes) }
    if raw == "off" || raw == "0" { return .off }
    if let megabytes = Int(raw), megabytes > 0, megabytes <= 1 << 20 { return .bounded(bytes: megabytes << 20) }
    return .bounded(bytes: defaultBytes)
  }
}

/// Thread-safe LRU of decoded rows with a byte budget. Counters let a run prove the bound.
final class NativeQwen4ExpPLERowCache: @unchecked Sendable {
  struct Counters: Equatable, Sendable {
    var hits = 0
    var misses = 0
    var evictions = 0
    var residentRows = 0
    var residentBytes = 0
  }

  private final class Node {
    let row: Int64
    var values: [Float]
    var previous: Node?
    var next: Node?
    init(row: Int64, values: [Float]) { self.row = row; self.values = values }
  }

  let budgetBytes: Int
  private let rowBytes: Int
  private let lock = NSLock()
  private var nodes: [Int64: Node] = [:]
  private var newest: Node?
  private var oldest: Node?
  private var counters = Counters()

  init(budgetBytes: Int, rowDimensions: Int) {
    self.budgetBytes = budgetBytes
    rowBytes = max(1, rowDimensions * MemoryLayout<Float>.size)
  }

  var snapshot: Counters { lock.lock(); defer { lock.unlock() }; return counters }

  func lookup(_ row: Int64) -> [Float]? {
    lock.lock(); defer { lock.unlock() }
    guard let node = nodes[row] else { counters.misses += 1; return nil }
    counters.hits += 1
    moveToFront(node)
    return node.values
  }

  func insert(_ row: Int64, _ values: [Float]) {
    guard rowBytes <= budgetBytes else { return }
    lock.lock(); defer { lock.unlock() }
    if let existing = nodes[row] { existing.values = values; moveToFront(existing); return }
    let node = Node(row: row, values: values)
    nodes[row] = node
    node.next = newest
    newest?.previous = node
    newest = node
    if oldest == nil { oldest = node }
    while nodes.count * rowBytes > budgetBytes, let victim = oldest {
      oldest = victim.previous
      oldest?.next = nil
      if newest === victim { newest = nil }
      nodes[victim.row] = nil
      counters.evictions += 1
    }
    counters.residentRows = nodes.count
    counters.residentBytes = nodes.count * rowBytes
  }

  private func moveToFront(_ node: Node) {
    guard newest !== node else { return }
    node.previous?.next = node.next
    node.next?.previous = node.previous
    if oldest === node { oldest = node.previous }
    node.previous = nil
    node.next = newest
    newest?.previous = node
    newest = node
  }
}
