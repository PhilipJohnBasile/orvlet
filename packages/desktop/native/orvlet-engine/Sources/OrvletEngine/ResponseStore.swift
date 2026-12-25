// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation

/// Stored Responses API responses (specs/orvlet-engine-runtime-parity.md, "Stored responses").
///
/// Kept in this engine process's memory only: never written to disk and never logged, so a stored
/// response is gone when the engine stops or is replaced. Bounded by count and bytes; the least
/// recently stored or read response is evicted first. Values stay JSON-encoded, so nothing
/// non-Sendable crosses the actor boundary.
actor ResponseStore {
  struct Entry: Sendable {
    let id: String
    /// The response object exactly as it was answered.
    let response: Data
    /// The request's `input` items in the Responses item shape, oldest first, each with an `id`.
    let inputItems: Data
    /// The conversation a continuation (`previous_response_id`) sees: Chat Completions messages of
    /// every earlier turn and this one, then this response's output, without `instructions`.
    let conversation: Data

    var bytes: Int { response.count + inputItems.count + conversation.count }
  }

  static let defaultMaximumEntries = 256
  static let defaultMaximumBytes = 64 * 1024 * 1024
  static let maximumEntryBytes = 16 * 1024 * 1024

  let maximumEntries: Int
  let maximumBytes: Int
  private var entries: [String: Entry] = [:]
  /// Output and input item ids of stored responses, for `item_reference` input items: item id →
  /// (response id, the item's JSON).
  private var items: [String: (response: String, item: Data)] = [:]
  /// Bytes of each response's indexed item copies.
  private var itemBytes: [String: Int] = [:]
  /// Least recently stored or read first.
  private var order: [String] = []
  private var bytes = 0

  init(maximumEntries: Int = ResponseStore.defaultMaximumEntries, maximumBytes: Int = ResponseStore.defaultMaximumBytes) {
    self.maximumEntries = max(1, maximumEntries)
    self.maximumBytes = max(1, maximumBytes)
  }

  /// Whether an entry of this size can be stored at all.
  nonisolated func accepts(bytes: Int) -> Bool {
    bytes <= min(Self.maximumEntryBytes, maximumBytes)
  }

  /// Stores (or replaces) an entry, evicting the least recently used ones to stay within the bounds.
  /// Returns false, storing nothing, when the entry alone exceeds the per-entry bound.
  @discardableResult
  func store(_ entry: Entry) -> Bool {
    guard accepts(bytes: entry.bytes) else { return false }
    remove(entry.id)
    // Item ids are indexed for item_reference; an id another stored item already holds (a client can
    // send any id on its input items) is never overwritten: the first holder keeps it.
    var indexed: [(id: String, data: Data)] = [], seen = Set<String>()
    for item in Self.items(of: entry) where items[item.id] == nil && seen.insert(item.id).inserted { indexed.append(item) }
    // The indexed copies count toward the byte bound.
    let copies = indexed.reduce(0) { $0 + $1.data.count }
    guard accepts(bytes: entry.bytes + copies) else { return false }
    entries[entry.id] = entry
    order.append(entry.id)
    bytes += entry.bytes + copies
    itemBytes[entry.id] = copies
    for item in indexed { items[item.id] = (entry.id, item.data) }
    while entries.count > maximumEntries || bytes > maximumBytes, let oldest = order.first, oldest != entry.id {
      remove(oldest)
    }
    return true
  }

  /// The entry, marked as recently used; nil when unknown, evicted or deleted.
  func entry(_ id: String) -> Entry? {
    guard let entry = entries[id] else { return nil }
    if let index = order.firstIndex(of: id) { order.remove(at: index) }
    order.append(id)
    return entry
  }

  func delete(_ id: String) -> Bool {
    guard entries[id] != nil else { return false }
    remove(id)
    return true
  }

  var count: Int { entries.count }
  var storedBytes: Int { bytes }

  /// A stored response's input or output item by its id, as JSON; nil when unknown or evicted.
  func item(_ id: String) -> Data? { items[id]?.item }

  /// The items of a stored response that carry an id: its input items and its output items.
  private static func items(of entry: Entry) -> [(id: String, data: Data)] {
    let input = (try? JSONSerialization.jsonObject(with: entry.inputItems) as? [[String: Any]]) ?? []
    let output = ((try? JSONSerialization.jsonObject(with: entry.response) as? [String: Any])?["output"] as? [[String: Any]]) ?? []
    return (input + output).compactMap { item in
      guard let id = item["id"] as? String, !id.isEmpty, let data = try? JSONSerialization.data(withJSONObject: item) else { return nil }
      return (id, data)
    }
  }

  private func remove(_ id: String) {
    guard let entry = entries.removeValue(forKey: id) else { return }
    items = items.filter { $0.value.response != id }
    bytes -= entry.bytes + (itemBytes.removeValue(forKey: id) ?? 0)
    if let index = order.firstIndex(of: id) { order.remove(at: index) }
  }
}
