// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import CryptoKit
import Foundation

// Row 1702 (specs/orvlet-engine-tensorfold-rows-1702-1706.md): an opt-in cross-request token-ID
// suffix Recall store. Each tokenizer gets its own partition, keyed by a fingerprint of the served
// model's tokenizer files, so a model with a different vocabulary never reads or fails on another
// model's tokens. A partition persists as owner-only append-only chunk files.

/// A tokenizer fingerprint. Two models share a Recall partition only when `vocabDigest` and
/// `vocabSize` agree; `firstServedModel` is informational.
struct NativeRecallTokenizerIdentity: Codable, Equatable, Sendable {
  let vocabDigest: String
  let vocabSize: Int
  let firstServedModel: String

  static func compute(vocabulary: [String], merges: [String] = [], addedTokens: [String] = [], modelID: String) -> Self {
    let payload = (vocabulary + ["|"] + merges + ["|"] + addedTokens).joined(separator: "\n")
    return Self(vocabDigest: hex(SHA256.hash(data: Data(payload.utf8))), vocabSize: vocabulary.count, firstServedModel: modelID)
  }

  /// The fingerprint of a served model's tokenizer: SHA-256 over its tokenizer files (vocabulary,
  /// merges and added tokens all live in them) and the vocabulary size. Without tokenizer files the
  /// decoded text of every token id is hashed instead.
  static func forModel(directory: URL?, vocabularySize: Int, modelID: String, decode: (Int) -> String) -> Self {
    var hasher = SHA256()
    hasher.update(data: Data("orvlet-recall-tokenizer-1|\(vocabularySize)|".utf8))
    var hashedFiles = false
    if let directory {
      for name in ["tokenizer.json", "tokenizer.model", "vocab.json", "merges.txt", "added_tokens.json"] {
        let url = directory.appendingPathComponent(name).resolvingSymlinksInPath()
        guard let data = try? Data(contentsOf: url, options: .mappedIfSafe), !data.isEmpty else { continue }
        hasher.update(data: Data("\(name)|\(data.count)|".utf8))
        hasher.update(data: data)
        hashedFiles = true
      }
    }
    if !hashedFiles {
      for id in 0 ..< max(0, vocabularySize) { hasher.update(data: Data((decode(id) + "\u{0}").utf8)) }
    }
    return Self(vocabDigest: hex(hasher.finalize()), vocabSize: vocabularySize, firstServedModel: modelID)
  }

  /// `vocab_size` from a model folder's config.json (or its `text_config`).
  static func declaredVocabularySize(_ directory: URL?) -> Int? {
    guard let directory, let data = try? Data(contentsOf: directory.appendingPathComponent("config.json")),
      let root = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else { return nil }
    return (root["vocab_size"] as? Int) ?? ((root["text_config"] as? [String: Any])?["vocab_size"] as? Int)
  }

  private static func hex<D: Sequence>(_ digest: D) -> String where D.Element == UInt8 {
    digest.map { String(format: "%02x", $0) }.joined()
  }
}

/// How the engine was asked to run Recall (`--recall`, `--recall-dir`, `--recall-gib`,
/// `--recall-read-only`, or the hello options of the same names).
struct NativeRecallConfigurationRow1702: Equatable, Sendable {
  static let defaultGib = 0.0625
  var directory: URL?
  var gib: Double = defaultGib
  var readOnly = false

  /// nil when Recall is off. Read-only alone also turns Recall on (it drafts from an existing store).
  static func parse(arguments: [String], options: EngineOptions) throws -> Self? {
    func value(_ flag: String) throws -> String? {
      guard let index = arguments.firstIndex(of: flag) else { return nil }
      guard index + 1 < arguments.count, !arguments[index + 1].hasPrefix("--") else {
        throw CoreFailure(code: "invalid_input", message: "\(flag) needs a value.")
      }
      return arguments[index + 1]
    }
    let readOnly = arguments.contains("--recall-read-only") || options.recallReadOnly == true
    let directoryText = try value("--recall-dir") ?? options.recallDirectory
    let gibText = try value("--recall-gib")
    let enabled = arguments.contains("--recall") || options.recall == true || readOnly
    guard enabled else {
      if directoryText != nil || gibText != nil || options.recallGib != nil {
        throw CoreFailure(code: "invalid_input", message: "--recall-dir and --recall-gib need --recall.")
      }
      return nil
    }
    var configuration = Self(readOnly: readOnly)
    if let gibText {
      guard let gib = Double(gibText) else { throw CoreFailure(code: "invalid_input", message: "--recall-gib must be a number.") }
      configuration.gib = gib
    } else if let gib = options.recallGib {
      configuration.gib = gib
    }
    guard configuration.gib.isFinite, configuration.gib > 0, configuration.gib <= 1024 else {
      throw CoreFailure(code: "invalid_input", message: "--recall-gib must be greater than 0 and at most 1024.")
    }
    if let directoryText {
      guard directoryText.hasPrefix("/") else { throw CoreFailure(code: "invalid_input", message: "--recall-dir must be an absolute path.") }
      configuration.directory = URL(fileURLWithPath: directoryText, isDirectory: true).standardizedFileURL
    } else if let state = options.stateDirectory {
      configuration.directory = URL(fileURLWithPath: state, isDirectory: true).appendingPathComponent("recall", isDirectory: true)
    }
    return configuration
  }
}

/// The engine's Recall service: one store per tokenizer fingerprint, created on first use.
final class NativeRecallServiceRow1702: @unchecked Sendable {
  @TaskLocal static var active: NativeRecallServiceRow1702?

  let configuration: NativeRecallConfigurationRow1702
  private let lock = NSLock()
  private var partitions: [String: NativeRecallStoreRow1702] = [:]
  private var refusals: [String: String] = [:]
  private var identities: [String: NativeRecallTokenizerIdentity] = [:]
  private var lastUsed: String?
  private let chunkTokens: Int
  /// Free bytes on the store's volume; replaceable in tests.
  var freeDiskBytes: @Sendable (URL) -> Int64? = NativeRecallStoreRow1702.volumeFreeBytes

  init(_ configuration: NativeRecallConfigurationRow1702, chunkTokens: Int = NativeRecallStoreRow1702.defaultChunkTokens) throws {
    self.configuration = configuration
    self.chunkTokens = chunkTokens
    if let directory = configuration.directory {
      try NativeRecallStoreRow1702.ownerOnlyDirectory(directory)
      attachExisting(directory)
    }
  }

  /// Opens the partitions a previous run left, so GET /v1/recall reports them and DELETE clears them
  /// before any request names their tokenizer.
  private func attachExisting(_ directory: URL) {
    let names = (try? FileManager.default.contentsOfDirectory(atPath: directory.path)) ?? []
    for name in names.sorted() where name.hasPrefix("tokenizer-") {
      let folder = directory.appendingPathComponent(name, isDirectory: true)
      guard let data = try? Data(contentsOf: folder.appendingPathComponent("identity.json")),
        let identity = try? JSONDecoder().decode(NativeRecallTokenizerIdentity.self, from: data) else {
        refusals[name] = "The Recall partition \(name) has no readable identity.json."
        continue
      }
      guard name == "tokenizer-" + String(identity.vocabDigest.prefix(16)) else {
        refusals[name] = "The Recall partition \(name) records a different tokenizer than its name."
        continue
      }
      do {
        partitions[identity.vocabDigest] = try NativeRecallStoreRow1702(identity: identity, readOnly: configuration.readOnly,
          directory: folder, recallGib: configuration.gib, chunkTokens: chunkTokens)
      } catch {
        refusals[identity.vocabDigest] = LocalModelServer.message(for: error)
      }
    }
  }

  /// The identity of a served model, cached by `key` (the model's load identity).
  func identity(key: String, compute: () -> NativeRecallTokenizerIdentity) -> NativeRecallTokenizerIdentity {
    if let known = lock.withLock({ identities[key] }) { return known }
    let value = compute()
    lock.withLock { identities[key] = value }
    return value
  }

  /// The partition for this tokenizer, or nil (with the reason kept for GET /v1/recall) when its
  /// directory cannot be attached. A refused partition never fails the request: it is served
  /// without Recall.
  func store(for identity: NativeRecallTokenizerIdentity) -> NativeRecallStoreRow1702? {
    lock.withLock {
      let key = identity.vocabDigest
      lastUsed = key
      if let store = partitions[key] { return store }
      if refusals[key] != nil { return nil }
      let directory = configuration.directory?.appendingPathComponent("tokenizer-" + String(key.prefix(16)), isDirectory: true)
      do {
        let store = try NativeRecallStoreRow1702(identity: identity, readOnly: configuration.readOnly, directory: directory,
          recallGib: configuration.gib, chunkTokens: chunkTokens)
        partitions[key] = store
        return store
      } catch {
        refusals[key] = LocalModelServer.message(for: error)
        return nil
      }
    }
  }

  func record(_ store: NativeRecallStoreRow1702, prompt: [Int32], resumedPrefix: Int, reply: [Int32]) {
    let free = store.directory.flatMap { freeDiskBytes($0) }
    store.recordTurn(prompt: prompt, resumedPrefix: resumedPrefix, reply: reply, freeDiskBytes: free)
  }

  func clear() throws {
    guard !configuration.readOnly else {
      throw CoreFailure(code: "conflict", message: "Recall store is read-only; DELETE /v1/recall refused.")
    }
    let stores = lock.withLock { Array(partitions.values) }
    for store in stores { try store.clear() }
  }

  func statusJSON() -> [String: Any] {
    let (stores, refused, last) = lock.withLock { (partitions, refusals, lastUsed) }
    let ordered = stores.sorted { $0.key < $1.key }.map { $0.value.statusJSON() }
    func total(_ key: String) -> Int { ordered.reduce(0) { $0 + (($1[key] as? Int) ?? 0) } }
    var status: [String: Any] = [
      "enabled": true,
      "readOnly": configuration.readOnly,
      "persistent": configuration.directory != nil,
      "directory": configuration.directory?.path ?? "",
      "recallGib": configuration.gib,
      "bytesOnDisk": total("bytesOnDisk"),
      "bytesInMemory": total("bytesInMemory"),
      "chunkCount": total("chunkCount"),
      "tokenCount": total("tokenCount"),
      "proposals": total("proposals"),
      "proposedTokens": total("proposedTokens"),
      "acceptedTokens": total("acceptedTokens"),
      "pausedForDisk": total("pausedForDisk"),
      "partitions": ordered,
      "refusedPartitions": refused.map { ["vocabDigest": $0.key, "reason": $0.value] },
    ]
    if let last, let active = stores[last]?.statusJSON() {
      status["tokenizerIdentity"] = active["tokenizerIdentity"]
      status["bandRates"] = active["bandRates"]
      status["probeEvery"] = active["probeEvery"]
    }
    return status
  }

  static var disabledStatus: [String: Any] { [
    "enabled": false, "readOnly": false, "persistent": false, "tokenCount": 0, "chunkCount": 0,
    "proposals": 0, "proposedTokens": 0, "acceptedTokens": 0,
  ] }
}

/// One tokenizer's rolling token-ID store. Chunk files (`chunk-NNNNNNNN.bin`, little-endian Int32,
/// `chunkTokens` ids each) are written append-only; the oldest file is removed when the store
/// exceeds its cap. Lookups use a 16-gram hash chain over the in-memory copy.
final class NativeRecallStoreRow1702: @unchecked Sendable {
  static let bands = [16, 32, 64]
  static let minMatch = 16
  static let dedupeRun = 128
  static let quietRounds = 4
  static let defaultChunkTokens = 1_048_576
  static let freeDiskFloor: Int64 = 4 << 30
  private static let chainWalk = 256

  let identity: NativeRecallTokenizerIdentity
  let readOnly: Bool
  let directory: URL?
  let recallGib: Double
  let chunkTokens: Int
  private let lock = NSLock()
  /// Token ids of chunks `firstChunk ..< firstChunk + chunkLengths.count`, concatenated.
  private var tokens: [Int32] = []
  private var chunkLengths: [Int] = []
  private var firstChunk = 0
  /// Hash chain: the latest start of each 16-gram, and for every start the previous one (-1: none).
  private var lastStart: [UInt64: Int] = [:]
  private var previousStart: [Int] = []
  private var landed: [Double] = [0.75, 2.0, 4.5]
  private var missed: [Double] = [0.5, 0.5, 0.5]
  private(set) var probeEvery: Int = 32
  private var sinceProbe: Int = 0
  private(set) var proposals: Int = 0
  private(set) var proposedTokens: Int = 0
  private(set) var acceptedTokens: Int = 0
  private(set) var pausedForDisk: Int = 0
  private var quietUntilByStream: [String: Int] = [:]

  init(identity: NativeRecallTokenizerIdentity, readOnly: Bool = false, directory: URL? = nil,
    recallGib: Double = NativeRecallConfigurationRow1702.defaultGib, chunkTokens: Int = NativeRecallStoreRow1702.defaultChunkTokens) throws {
    self.identity = identity
    self.readOnly = readOnly
    self.directory = directory
    self.recallGib = max(0.000_000_1, recallGib)
    self.chunkTokens = max(16, chunkTokens)
    if let directory { try attach(directory) }
  }

  static func ownerOnlyDirectory(_ directory: URL) throws {
    let fm = FileManager.default
    var isDirectory: ObjCBool = false
    if fm.fileExists(atPath: directory.path, isDirectory: &isDirectory) {
      let values = try directory.resourceValues(forKeys: [.isSymbolicLinkKey])
      guard isDirectory.boolValue, values.isSymbolicLink != true else {
        throw CoreFailure(code: "invalid_input", message: "The Recall directory \(directory.path) is not a plain directory.")
      }
    } else {
      try fm.createDirectory(at: directory, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
    }
    try fm.setAttributes([.posixPermissions: 0o700], ofItemAtPath: directory.path)
  }

  static func volumeFreeBytes(_ url: URL) -> Int64? {
    guard let values = try? url.resourceValues(forKeys: [.volumeAvailableCapacityForImportantUsageKey, .volumeAvailableCapacityKey])
    else { return nil }
    return values.volumeAvailableCapacityForImportantUsage ?? values.volumeAvailableCapacity.map(Int64.init)
  }

  private func attach(_ directory: URL) throws {
    let fm = FileManager.default
    try Self.ownerOnlyDirectory(directory)
    let identityURL = directory.appendingPathComponent("identity.json")
    if fm.fileExists(atPath: identityURL.path) {
      guard let existing = try? JSONDecoder().decode(NativeRecallTokenizerIdentity.self, from: Data(contentsOf: identityURL)) else {
        throw CoreFailure(code: "invalid_input", message: "The Recall store at \(directory.path) has an unreadable identity.json.")
      }
      guard existing.vocabDigest == identity.vocabDigest, existing.vocabSize == identity.vocabSize else {
        throw CoreFailure(code: "invalid_input", message: "The Recall store at \(directory.path) was recorded for the tokenizer of "
          + "\(existing.firstServedModel), which differs from \(identity.firstServedModel).")
      }
    } else if !readOnly {
      try JSONEncoder().encode(identity).write(to: identityURL, options: .atomic)
      try fm.setAttributes([.posixPermissions: 0o600], ofItemAtPath: identityURL.path)
    }
    let names = try fm.contentsOfDirectory(atPath: directory.path)
      .filter { $0.hasPrefix("chunk-") && $0.hasSuffix(".bin") }.sorted()
    var expected: Int?
    for name in names {
      guard let index = Int(name.dropFirst(6).dropLast(4)) else { continue }
      if let expected, index != expected {
        throw CoreFailure(code: "invalid_input", message: "The Recall store at \(directory.path) has a gap at \(name).")
      }
      let data = try Data(contentsOf: directory.appendingPathComponent(name))
      let count = data.count / MemoryLayout<Int32>.size
      if expected == nil { firstChunk = index }
      data.withUnsafeBytes { raw in
        tokens.append(contentsOf: raw.bindMemory(to: Int32.self).prefix(count))
      }
      chunkLengths.append(count)
      expected = index + 1
      try? fm.setAttributes([.posixPermissions: 0o600], ofItemAtPath: directory.appendingPathComponent(name).path)
    }
    rebuildIndex()
  }

  private func chunkURL(_ index: Int) -> URL? {
    directory?.appendingPathComponent(String(format: "chunk-%08d.bin", index))
  }

  private static func gramHash(_ values: UnsafeBufferPointer<Int32>, _ start: Int) -> UInt64 {
    var h: UInt64 = 0xcbf2_9ce4_8422_2325
    for i in start ..< start + minMatch { h = (h ^ UInt64(UInt32(bitPattern: values[i]))) &* 0x100_0000_01b3 }
    return h
  }

  private static func gramHash(_ values: [Int32], _ start: Int) -> UInt64 {
    values.withUnsafeBufferPointer { gramHash($0, start) }
  }

  private func rebuildIndex() {
    lastStart.removeAll(keepingCapacity: true)
    previousStart = []
    previousStart.reserveCapacity(tokens.count)
    indexNewTokens(from: 0)
  }

  private func indexNewTokens(from oldCount: Int) {
    // Starts whose 16-gram became complete: oldCount - 15 ... tokens.count - 16.
    let firstNew = max(0, oldCount - Self.minMatch + 1)
    while previousStart.count < firstNew { previousStart.append(-1) }
    guard tokens.count >= Self.minMatch else { return }
    tokens.withUnsafeBufferPointer { buffer in
      for start in firstNew ... (tokens.count - Self.minMatch) {
        let key = Self.gramHash(buffer, start)
        if start < previousStart.count { previousStart[start] = lastStart[key] ?? -1 } else { previousStart.append(lastStart[key] ?? -1) }
        lastStart[key] = start
      }
    }
  }

  /// Starts in the store whose 16 tokens equal `values[start ..< start + 16]`, newest first.
  private func candidates(_ values: [Int32], _ start: Int) -> [Int] {
    var result: [Int] = []
    var cursor = lastStart[Self.gramHash(values, start)] ?? -1
    while cursor >= 0, result.count < Self.chainWalk {
      if tokens[cursor ..< cursor + Self.minMatch].elementsEqual(values[start ..< start + Self.minMatch]) { result.append(cursor) }
      cursor = cursor < previousStart.count ? previousStart[cursor] : -1
    }
    return result
  }

  /// Length of the run of `values` from `start` already stored contiguously (0 when under 128).
  private func storedRun(_ values: [Int32], _ start: Int) -> Int {
    guard values.count - start >= Self.dedupeRun, tokens.count >= Self.dedupeRun else { return 0 }
    var best = 0
    for candidate in candidates(values, start) {
      var length = 0
      while start + length < values.count, candidate + length < tokens.count, tokens[candidate + length] == values[start + length] {
        length += 1
      }
      best = max(best, length)
    }
    return best >= Self.dedupeRun ? best : 0
  }

  private func containsContiguous(_ values: [Int32]) -> Bool {
    guard tokens.count >= values.count else { return false }
    if values.count < Self.minMatch {
      for start in 0 ... (tokens.count - values.count) where tokens[start ..< start + values.count].elementsEqual(values) { return true }
      return false
    }
    return candidates(values, 0).contains { start in
      start + values.count <= tokens.count && tokens[start ..< start + values.count].elementsEqual(values)
    }
  }

  /// Appends the turn's uncached prompt suffix and reply, skipping runs of 128 or more ids the
  /// store already holds. Returns the number of ids appended.
  @discardableResult
  func recordTurn(prompt: [Int32], resumedPrefix: Int = 0, reply: [Int32], freeDiskBytes: Int64? = nil) -> Int {
    lock.withLock {
      if readOnly { return 0 }
      if let freeDiskBytes, freeDiskBytes < Self.freeDiskFloor { pausedForDisk += 1; return 0 }
      // The prompt prefix a kept cache covered is skipped only when the store already holds it.
      let prefix = Array(prompt.prefix(max(0, min(resumedPrefix, prompt.count))))
      let skip = !prefix.isEmpty && containsContiguous(prefix) ? prefix.count : 0
      let suffix = Array(prompt.dropFirst(skip)) + reply
      var added: [Int32] = []
      var index = 0
      while index < suffix.count {
        let run = storedRun(suffix, index)
        if run > 0 { index += run; continue }
        added.append(suffix[index])
        index += 1
      }
      guard !added.isEmpty else { return 0 }
      append(added)
      return added.count
    }
  }

  private func append(_ added: [Int32]) {
    let oldCount = tokens.count
    var remaining = added[...]
    while !remaining.isEmpty {
      if chunkLengths.isEmpty || chunkLengths[chunkLengths.count - 1] >= chunkTokens { chunkLengths.append(0) }
      let room = chunkTokens - chunkLengths[chunkLengths.count - 1]
      let piece = remaining.prefix(room)
      writeChunk(firstChunk + chunkLengths.count - 1, Array(piece))
      chunkLengths[chunkLengths.count - 1] += piece.count
      tokens.append(contentsOf: piece)
      remaining = remaining.dropFirst(piece.count)
    }
    let capTokens = max(chunkTokens, Int(recallGib * Double(1 << 30)) / MemoryLayout<Int32>.size)
    var evicted = false
    while tokens.count > capTokens, chunkLengths.count > 1 {
      let count = chunkLengths.removeFirst()
      tokens.removeFirst(count)
      if let url = chunkURL(firstChunk) { try? FileManager.default.removeItem(at: url) }
      firstChunk += 1
      evicted = true
    }
    if evicted { rebuildIndex() } else { indexNewTokens(from: oldCount) }
  }

  private func writeChunk(_ index: Int, _ ids: [Int32]) {
    guard let url = chunkURL(index) else { return }
    let data = ids.withUnsafeBufferPointer { Data(buffer: $0) }
    let fm = FileManager.default
    if !fm.fileExists(atPath: url.path) {
      _ = fm.createFile(atPath: url.path, contents: nil, attributes: [.posixPermissions: 0o600])
    }
    guard let handle = try? FileHandle(forWritingTo: url) else { return }
    defer { try? handle.close() }
    _ = try? handle.seekToEnd()
    try? handle.write(contentsOf: data)
  }

  static func bandIndex(for matchLength: Int) -> Int {
    if matchLength >= bands[2] { return 2 }
    if matchLength >= bands[1] { return 1 }
    return 0
  }

  static func expectedLanded(rate q: Double, count n: Int) -> Double {
    var total = 1.0
    var reach = 1.0
    for _ in 0 ..< n {
      reach *= q
      total += reach
    }
    return total
  }

  /// A stored continuation of the stream's trailing tokens when the band's landing rate prices it
  /// above the stream's recent accepted tokens per round (or on a probe).
  func propose(streamID: String, round: Int, context: [Int32], maxDraft: Int, recentHead: Double = 2.0)
    -> (draft: [Int32], band: Int, probing: Bool, matchLength: Int)? {
    lock.withLock {
      if let quietUntil = quietUntilByStream[streamID], round < quietUntil { return nil }
      guard context.count >= Self.minMatch, maxDraft > 0, tokens.count > Self.minMatch else { return nil }
      let tailStart = context.count - Self.minMatch
      var bestLength = 0
      var bestAfter = -1
      for candidate in candidates(context, tailStart) {
        let after = candidate + Self.minMatch
        guard after < tokens.count else { continue }
        var length = Self.minMatch
        while length < min(64, context.count), candidate - 1 - (length - Self.minMatch) >= 0,
          tokens[candidate - 1 - (length - Self.minMatch)] == context[context.count - 1 - length] {
          length += 1
        }
        if length > bestLength { bestLength = length; bestAfter = after }
      }
      guard bestAfter >= 0 else { return nil }
      let draft = Array(tokens[bestAfter ..< min(tokens.count, bestAfter + maxDraft)])
      let band = Self.bandIndex(for: bestLength)
      let rate = landed[band] / (landed[band] + missed[band])
      var probing = false
      if Self.expectedLanded(rate: rate, count: draft.count) <= recentHead {
        sinceProbe += 1
        if sinceProbe < probeEvery { return nil }
        sinceProbe = 0
        probing = true
      }
      return (draft, band, probing, bestLength)
    }
  }

  func observe(streamID: String, round: Int, band: Int, proposed: Int, accepted: Int, probing: Bool) {
    lock.withLock {
      landed[band] = 0.95 * landed[band] + Double(accepted)
      missed[band] = 0.95 * missed[band] + (accepted < proposed ? 1.0 : 0.0)
      proposals += 1
      proposedTokens += proposed
      acceptedTokens += accepted
      if probing { probeEvery = (2 * accepted >= proposed) ? 32 : min(1024, 2 * probeEvery) }
      if accepted == 0 { quietUntilByStream[streamID] = round + Self.quietRounds }
    }
  }

  func clear() throws {
    try lock.withLock {
      if readOnly { throw CoreFailure(code: "conflict", message: "Recall store is read-only; DELETE /v1/recall refused.") }
      for offset in chunkLengths.indices {
        if let url = chunkURL(firstChunk + offset) { try? FileManager.default.removeItem(at: url) }
      }
      tokens.removeAll()
      chunkLengths.removeAll()
      firstChunk = 0
      rebuildIndex()
      landed = [0.75, 2.0, 4.5]
      missed = [0.5, 0.5, 0.5]
      probeEvery = 32
      sinceProbe = 0
      proposals = 0
      proposedTokens = 0
      acceptedTokens = 0
      pausedForDisk = 0
      quietUntilByStream.removeAll()
    }
  }

  var tokenCount: Int { lock.withLock { tokens.count } }
  var chunkCount: Int { lock.withLock { chunkLengths.count } }
  var bandRates: [Double] { lock.withLock { (0 ..< 3).map { landed[$0] / (landed[$0] + missed[$0]) } } }

  func statusJSON() -> [String: Any] {
    lock.withLock {
      var bytesOnDisk = 0
      if directory != nil {
        for offset in chunkLengths.indices {
          if let url = chunkURL(firstChunk + offset),
            let size = (try? FileManager.default.attributesOfItem(atPath: url.path))?[.size] as? Int { bytesOnDisk += size }
        }
      }
      return [
        "readOnly": readOnly,
        "directory": directory?.path ?? "",
        "tokenizerIdentity": [
          "firstServedModel": identity.firstServedModel,
          "vocabSize": identity.vocabSize,
          "vocabDigest": identity.vocabDigest,
        ],
        "bytesOnDisk": bytesOnDisk,
        "bytesInMemory": tokens.count * MemoryLayout<Int32>.size,
        "chunkCount": chunkLengths.count,
        "tokenCount": tokens.count,
        "proposals": proposals,
        "proposedTokens": proposedTokens,
        "acceptedTokens": acceptedTokens,
        "pausedForDisk": pausedForDisk,
        "bandRates": (0 ..< 3).map { landed[$0] / (landed[$0] + missed[$0]) },
        "probeEvery": probeEvery,
      ]
    }
  }
}
