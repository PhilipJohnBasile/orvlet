// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation

/// Durable background Responses (specs/openai-responses-hosted-tools.md, wave-5 addendum).
///
/// One directory per response under `{stateDirectory}/background-responses/`: `record.json`
/// (status machine + original request + latest response object, replaced atomically),
/// `events.jsonl` (one persisted event per line, fsynced on append) and `partial.json` (the
/// latest in-progress response snapshot). Terminal statuses are write-once and every write
/// carries the record's generation, so a duplicate or stale completion is rejected instead of
/// producing a second effect.
actor BackgroundResponseStore {
  struct Record: Sendable {
    let id: String
    var status: String
    var generation: Int
    let createdAt: Int
    let expiresAt: Int
    let model: String
    let usesMCP: Bool
    /// The named API key that created it through the key gateway; only that key may read, cancel or
    /// delete it there (nil: created with Orvlet's own token).
    var ownerKeyID: String? = nil
    /// The original request object, JSON-encoded; a restart regenerates from it.
    let request: Data
    /// The latest response object, JSON-encoded.
    var response: Data
    var isTerminal: Bool { BackgroundResponseStore.terminalStatuses.contains(status) }
  }

  static let terminalStatuses: Set<String> = ["completed", "incomplete", "failed", "cancelled", "expired"]
  static let defaultTTLSeconds = 24 * 60 * 60

  let directory: URL
  let ttlSeconds: Int
  private var records: [String: Record] = [:]

  init(stateDirectory: String, ttlSeconds: Int = BackgroundResponseStore.defaultTTLSeconds) {
    directory = URL(fileURLWithPath: stateDirectory).appendingPathComponent("background-responses", isDirectory: true)
    self.ttlSeconds = max(1, ttlSeconds)
    let manager = FileManager.default
    try? manager.createDirectory(at: directory, withIntermediateDirectories: true)
    for name in (try? manager.contentsOfDirectory(atPath: directory.path)) ?? [] where ResponsesAPI.validID(name) {
      let url = directory.appendingPathComponent(name).appendingPathComponent("record.json")
      guard let data = try? Data(contentsOf: url),
        let object = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
        let record = Self.decode(object) else { continue }
      records[record.id] = record
    }
  }

  private func folder(_ id: String) -> URL { directory.appendingPathComponent(id, isDirectory: true) }

  private static func decode(_ object: [String: Any]) -> Record? {
    guard let id = object["id"] as? String, let status = object["status"] as? String,
      let generation = object["generation"] as? Int, let createdAt = object["created_at"] as? Int,
      let expiresAt = object["expires_at"] as? Int, let model = object["model"] as? String,
      let request = object["request"], let response = object["response"],
      let requestData = try? JSONSerialization.data(withJSONObject: request),
      let responseData = try? JSONSerialization.data(withJSONObject: response) else { return nil }
    return Record(id: id, status: status, generation: generation, createdAt: createdAt, expiresAt: expiresAt,
      model: model, usesMCP: object["uses_mcp"] as? Bool ?? false, ownerKeyID: object["owner_key_id"] as? String,
      request: requestData, response: responseData)
  }

  private func persist(_ record: Record) {
    guard let request = try? JSONSerialization.jsonObject(with: record.request),
      let response = try? JSONSerialization.jsonObject(with: record.response) else { return }
    var object: [String: Any] = ["id": record.id, "status": record.status, "generation": record.generation,
      "created_at": record.createdAt, "expires_at": record.expiresAt, "model": record.model,
      "uses_mcp": record.usesMCP, "request": request, "response": response]
    if let owner = record.ownerKeyID { object["owner_key_id"] = owner }
    guard let data = try? JSONSerialization.data(withJSONObject: object, options: [.sortedKeys]) else { return }
    let folder = folder(record.id)
    try? FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
    let target = folder.appendingPathComponent("record.json")
    let temporary = folder.appendingPathComponent("record.json.tmp")
    guard (try? data.write(to: temporary)) != nil else { return }
    try? FileManager.default.setAttributes([.posixPermissions: 0o600], ofItemAtPath: temporary.path)
    if FileManager.default.fileExists(atPath: target.path) {
      _ = try? FileManager.default.replaceItemAt(target, withItemAt: temporary)
    } else {
      try? FileManager.default.moveItem(at: temporary, to: target)
    }
  }

  /// Creates a queued record; nil when the id already exists or the record cannot be encoded.
  func create(id: String, model: String, usesMCP: Bool, ownerKeyID: String? = nil, request: Data, response: Data, now: Int) -> Record? {
    guard records[id] == nil else { return nil }
    let record = Record(id: id, status: "queued", generation: 1, createdAt: now, expiresAt: now + ttlSeconds,
      model: model, usesMCP: usesMCP, ownerKeyID: ownerKeyID, request: request, response: response)
    records[id] = record
    persist(record)
    return record
  }

  func record(_ id: String) -> Record? { records[id] }

  func nonTerminalRecords() -> [Record] { records.values.filter { !$0.isTerminal }.sorted { $0.createdAt < $1.createdAt } }

  /// Starts a fresh generation for a restart resume: back to `queued`, events and partial cleared.
  func beginGeneration(_ id: String) -> Record? {
    guard var record = records[id], !record.isTerminal else { return nil }
    record.generation += 1
    record.status = "queued"
    records[id] = record
    persist(record)
    try? FileManager.default.removeItem(at: folder(id).appendingPathComponent("partial.json"))
    return record
  }

  @discardableResult
  func markInProgress(_ id: String, generation: Int) -> Bool {
    guard var record = records[id], !record.isTerminal, record.generation == generation else { return false }
    record.status = "in_progress"
    records[id] = record
    persist(record)
    return true
  }

  /// The write-once terminal write. False — changing nothing — when the record is already
  /// terminal or the writer's generation is stale (a duplicate completion delivery).
  @discardableResult
  func finish(_ id: String, generation: Int, status: String, response: Data) -> Bool {
    guard Self.terminalStatuses.contains(status), var record = records[id],
      !record.isTerminal, record.generation == generation else { return false }
    record.status = status
    record.response = response
    records[id] = record
    persist(record)
    return true
  }

  /// Cancels a non-terminal record, retaining `partial` (its status is patched to `cancelled`).
  /// Returns the record and whether this call changed it; a terminal record is returned unchanged.
  func cancel(_ id: String, partial: Data?) -> (record: Record, changed: Bool)? {
    guard var record = records[id] else { return nil }
    guard !record.isTerminal else { return (record, false) }
    record.status = "cancelled"
    record.generation += 1
    record.response = Self.patched(partial ?? record.response, status: "cancelled") ?? record.response
    records[id] = record
    persist(record)
    return (record, true)
  }

  /// Expires a non-terminal record whose deadline passed, retaining `partial`.
  func expireIfNeeded(_ id: String, now: Int, partial: Data?) -> (record: Record, changed: Bool)? {
    guard var record = records[id] else { return nil }
    guard !record.isTerminal, now >= record.expiresAt else { return (record, false) }
    record.status = "expired"
    record.generation += 1
    record.response = Self.patched(partial ?? record.response, status: "expired") ?? record.response
    records[id] = record
    persist(record)
    return (record, true)
  }

  private static func patched(_ data: Data, status: String) -> Data? {
    guard var object = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else { return nil }
    object["status"] = status
    return try? JSONSerialization.data(withJSONObject: object, options: [.sortedKeys])
  }

  @discardableResult
  func delete(_ id: String) -> Bool {
    guard records.removeValue(forKey: id) != nil else { return false }
    try? FileManager.default.removeItem(at: folder(id))
    return true
  }

  /// The latest in-progress snapshot the journal wrote, if any.
  nonisolated func partial(_ id: String) -> Data? {
    try? Data(contentsOf: directory.appendingPathComponent(id, isDirectory: true).appendingPathComponent("partial.json"))
  }

  /// Persisted event payloads with `sequence_number` after the given one, in file order.
  func events(_ id: String, startingAfter: Int) -> [Data] {
    guard let data = try? Data(contentsOf: folder(id).appendingPathComponent("events.jsonl")) else { return [] }
    return data.split(separator: UInt8(ascii: "\n")).compactMap { line in
      let payload = Data(line)
      guard let object = try? JSONSerialization.jsonObject(with: payload) as? [String: Any],
        let sequence = object["sequence_number"] as? Int, sequence > startingAfter else { return nil }
      return payload
    }
  }

  /// A fresh journal for one generation of one response (truncates the event log).
  nonisolated func makeJournal(_ id: String) -> BackgroundEventJournal {
    BackgroundEventJournal(folder: directory.appendingPathComponent(id, isDirectory: true))
  }
}

/// The synchronous event sink of one background generation: appends each event to
/// `events.jsonl` (fsynced), keeps the latest response snapshot in `partial.json`, and refuses
/// further events once closed (cancel, expiry or shutdown), which stops the generation loop.
final class BackgroundEventJournal: @unchecked Sendable {
  private let lock = NSLock()
  private let eventsURL: URL
  private let partialURL: URL
  private var handle: FileHandle?
  private var closed = false
  private var base: [String: Any]?
  private var messageID: String?
  private var messageIndex: Int?
  private var text = ""
  /// Finished non-message output items (tool listings and calls) by output index, so a partial
  /// result keeps them with their sources and artifacts.
  private var doneItems: [Int: [String: Any]] = [:]
  private var final: Data?

  init(folder: URL) {
    eventsURL = folder.appendingPathComponent("events.jsonl")
    partialURL = folder.appendingPathComponent("partial.json")
    try? FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
    FileManager.default.createFile(atPath: eventsURL.path, contents: nil, attributes: [.posixPermissions: 0o600])
    handle = try? FileHandle(forWritingTo: eventsURL)
  }

  func append(_ type: String, _ payload: [String: Any]) -> Bool {
    lock.lock()
    defer { lock.unlock() }
    guard !closed, let handle, let line = try? JSONSerialization.data(withJSONObject: payload, options: [.sortedKeys]) else { return false }
    do {
      try handle.write(contentsOf: line + Data("\n".utf8))
      try handle.synchronize()
    } catch { return false }
    if let response = payload["response"] as? [String: Any] {
      if type == "response.created" || type == "response.in_progress" { base = response }
      if type.hasPrefix("response.completed") || type == "response.incomplete" || type == "response.failed" {
        final = try? JSONSerialization.data(withJSONObject: response, options: [.sortedKeys])
      }
    }
    if type == "response.output_item.added", let item = payload["item"] as? [String: Any],
      item["type"] as? String == "message" {
      messageID = item["id"] as? String
      messageIndex = payload["output_index"] as? Int
    }
    if type == "response.output_item.done", let item = payload["item"] as? [String: Any],
      item["type"] as? String != "message", let index = payload["output_index"] as? Int { doneItems[index] = item }
    if type == "response.output_text.delta" { text += payload["delta"] as? String ?? "" }
    if let snapshot = partialObject(), let data = try? JSONSerialization.data(withJSONObject: snapshot, options: [.sortedKeys]) {
      try? data.write(to: partialURL, options: [.atomic])
      try? FileManager.default.setAttributes([.posixPermissions: 0o600], ofItemAtPath: partialURL.path)
    }
    return true
  }

  private func partialObject() -> [String: Any]? {
    guard var snapshot = base else { return nil }
    snapshot["status"] = "in_progress"
    var output = doneItems
    if let messageID {
      output[messageIndex ?? (output.keys.max().map { $0 + 1 } ?? 0)] =
        ResponsesAPI.Context.messageItem(id: messageID, text: text, status: "in_progress")
      snapshot["output_text"] = text
    }
    if !output.isEmpty { snapshot["output"] = output.keys.sorted().compactMap { output[$0] } }
    return snapshot
  }

  /// The partial response produced so far, JSON-encoded (for cancel/expiry retention).
  func partialData() -> Data? {
    lock.lock()
    defer { lock.unlock() }
    return partialObject().flatMap { try? JSONSerialization.data(withJSONObject: $0, options: [.sortedKeys]) }
  }

  /// The final response object seen in a terminal event, JSON-encoded.
  func finalData() -> Data? { lock.withLock { final } }

  func close() {
    lock.lock()
    closed = true
    try? handle?.close()
    handle = nil
    lock.unlock()
  }
}

/// Running background generations by response id: their tasks and journals. Cancelling closes
/// the journal first, so a cancelled generation cannot write another event.
final class BackgroundTaskRegistry: @unchecked Sendable {
  private let lock = NSLock()
  private var tasks: [String: Task<Void, Never>] = [:]
  private var journals: [String: BackgroundEventJournal] = [:]

  func register(_ id: String, task: Task<Void, Never>, journal: BackgroundEventJournal) {
    lock.withLock { tasks[id] = task; journals[id] = journal }
  }

  func journal(_ id: String) -> BackgroundEventJournal? { lock.withLock { journals[id] } }

  func cancel(_ id: String) {
    let (task, journal) = lock.withLock { (tasks[id], journals[id]) }
    journal?.close()
    task?.cancel()
  }

  func cancelAll() {
    let all = lock.withLock { Array(tasks.keys) }
    for id in all { cancel(id) }
  }

  func remove(_ id: String) {
    lock.withLock { tasks[id] = nil; journals[id] = nil }
  }
}
