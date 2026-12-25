// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLXLMCommon

/// Decision datasets: download from the Hub, import from a file and sample (row 2471, specs/orvlet-engine-datasets.md).
/// A dataset is a folder of JSONL, JSON-array or CSV files under the engine's state directory plus a record. Hub files are
/// pinned to a commit and verified like model files. Rows are counted once, so a sample reads each file twice at most.
struct DatasetRecord: Codable, Sendable, Equatable {
  struct File: Codable, Sendable, Equatable {
    var path: String
    var format: String
    var rows: Int
    var bytes: Int64
  }
  var name: String
  /// `huggingface` or `import`.
  var source: String
  var repository: String?
  var revision: String?
  var files: [File]
  var rows: Int
  /// Files the Hub listed that this engine cannot read (Parquet, archives), by path.
  var skipped: [String]
  var createdAt: Double
}

actor EngineDatasets {
  static let maximumSampleRows = 1_000
  static let maximumFileBytes: Int64 = 1 << 30
  static let maximumTotalBytes: Int64 = 4 << 30
  static let readableExtensions: Set<String> = ["jsonl", "json", "csv"]

  private let directory: URL
  private let client: HubClient?

  init(directory: URL, client: HubClient? = nil) {
    self.directory = directory
    self.client = client
  }

  static func validName(_ name: String) -> Bool {
    name.range(of: "^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$", options: .regularExpression) != nil
  }

  private func folder(_ name: String) -> URL { directory.appendingPathComponent(name, isDirectory: true) }
  private func recordURL(_ name: String) -> URL { folder(name).appendingPathComponent("dataset.json") }

  func list() -> [DatasetRecord] {
    let names = (try? FileManager.default.contentsOfDirectory(atPath: directory.path)) ?? []
    return names.compactMap { try? record(named: $0) }.sorted { $0.name < $1.name }
  }

  func record(named name: String) throws -> DatasetRecord {
    guard Self.validName(name), let data = try? Data(contentsOf: recordURL(name)),
      let record = try? JSONDecoder().decode(DatasetRecord.self, from: data) else {
      throw CoreFailure(code: "not_found", message: "No dataset named \(name).")
    }
    return record
  }

  func delete(_ name: String) throws {
    _ = try record(named: name)
    try FileManager.default.removeItem(at: folder(name))
  }

  // MARK: Import

  /// Copies one local JSONL, JSON or CSV file into a new dataset.
  func importFile(path: String, name: String) throws -> DatasetRecord {
    guard Self.validName(name) else { throw CoreFailure(code: "invalid_input", message: "A dataset name is 1 to 64 letters, digits, dots, dashes or underscores.") }
    guard path.hasPrefix("/") else { throw CoreFailure(code: "invalid_input", message: "Name the file by its absolute path.") }
    let source = URL(fileURLWithPath: path)
    let values = try? source.resourceValues(forKeys: [.isRegularFileKey, .fileSizeKey])
    guard values?.isRegularFile == true, let size = values?.fileSize else { throw CoreFailure(code: "invalid_input", message: "That is not a readable file.") }
    guard Int64(size) <= Self.maximumFileBytes else { throw CoreFailure(code: "invalid_input", message: "A dataset file can be at most 1 GiB.") }
    guard !FileManager.default.fileExists(atPath: folder(name).path) else { throw CoreFailure(code: "already_exists", message: "A dataset named \(name) exists.") }
    let format = try Self.format(of: source.lastPathComponent)
    let target = folder(name)
    try FileManager.default.createDirectory(at: target, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
    do {
      let copy = target.appendingPathComponent(source.lastPathComponent)
      try FileManager.default.copyItem(at: source, to: copy)
      let rows = try Self.countRows(copy, format: format)
      let record = DatasetRecord(name: name, source: "import", repository: nil, revision: nil,
        files: [.init(path: source.lastPathComponent, format: format, rows: rows, bytes: Int64(size))], rows: rows, skipped: [],
        createdAt: Date().timeIntervalSince1970)
      try write(record)
      return record
    } catch {
      try? FileManager.default.removeItem(at: target)
      throw error
    }
  }

  // MARK: Download

  /// Downloads a Hub dataset at its current (or the given) commit: every readable data file, each verified against the Hub's hash.
  func download(repository: String, revision: String?, name: String?) async throws -> DatasetRecord {
    guard let client else { throw CoreFailure(code: "unavailable", message: "This engine has no Hub client for datasets.") }
    guard HubModelFiles.validID(repository) else { throw CoreFailure(code: "invalid_input", message: "A dataset is named owner/name.") }
    let name = name ?? repository.replacingOccurrences(of: "/", with: "--")
    guard Self.validName(name) else { throw CoreFailure(code: "invalid_input", message: "A dataset name is 1 to 64 letters, digits, dots, dashes or underscores.") }
    guard !FileManager.default.fileExists(atPath: folder(name).path) else { throw CoreFailure(code: "already_exists", message: "A dataset named \(name) exists.") }
    let parts = repository.split(separator: "/").map(String.init)
    var path = ["api", "datasets"] + parts
    if let revision {
      guard HubModelFiles.immutableRevision(revision) != nil else { throw CoreFailure(code: "invalid_input", message: "A revision is a full 40-character commit id.") }
      path += ["revision", revision]
    }
    let object = try await client.json(client.url(path, query: [URLQueryItem(name: "blobs", value: "true")]))
    guard let item = object as? [String: Any], item["id"] as? String == repository,
      let commit = HubModelFiles.immutableRevision(item["sha"] as? String), let siblings = item["siblings"] as? [[String: Any]],
      siblings.count <= 20_000 else {
      throw CoreFailure(code: "unavailable", message: "The Hub did not return this dataset's files at a fixed commit.")
    }
    var wanted: [HubFile] = []
    var skipped: [String] = []
    for sibling in siblings {
      guard let relative = sibling["rfilename"] as? String, HubCatalog.safePath(relative) else { continue }
      let ext = (relative as NSString).pathExtension.lowercased()
      guard !relative.hasPrefix("."), relative.lowercased() != "readme.md", !relative.hasSuffix(".gitattributes") else { continue }
      guard Self.readableExtensions.contains(ext) else { skipped.append(relative); continue }
      let lfs = sibling["lfs"] as? [String: Any]
      let size = (sibling["size"] as? NSNumber)?.int64Value ?? (lfs?["size"] as? NSNumber)?.int64Value ?? -1
      let sha = (lfs?["sha256"] as? String).flatMap { HubCatalog.validHash($0, length: 64) ? $0.lowercased() : nil }
      let oid = (sibling["blobId"] as? String).flatMap { HubCatalog.validHash($0, length: 40) ? $0.lowercased() : nil }
      let file = HubFile(path: relative, size: size, sha256: sha, gitOid: oid)
      guard size > 0, size <= Self.maximumFileBytes, ModelDownloadManager.verifiable(file) else {
        throw CoreFailure(code: "unavailable", message: "The Hub did not list a usable size and checksum for \(relative).")
      }
      wanted.append(file)
    }
    guard !wanted.isEmpty else { throw CoreFailure(code: "unavailable", message: "\(repository) has no JSONL, JSON or CSV files this engine can read.") }
    guard wanted.reduce(0, { $0 + $1.size }) <= Self.maximumTotalBytes else { throw CoreFailure(code: "invalid_input", message: "That dataset is larger than 4 GiB.") }
    let target = folder(name)
    try FileManager.default.createDirectory(at: target, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
    do {
      var entries: [DatasetRecord.File] = []
      for file in wanted {
        let final = target.appendingPathComponent(file.path)
        try FileManager.default.createDirectory(at: final.deletingLastPathComponent(), withIntermediateDirectories: true)
        let part = final.appendingPathExtension("part")
        try? FileManager.default.removeItem(at: part)
        let url = client.url(["datasets"] + parts + ["resolve", commit] + file.path.split(separator: "/").map(String.init))
        let transfer = try await client.download(url, into: part, offset: 0, maximumBytes: file.size) { _ in }
        guard transfer.written == file.size else { throw CoreFailure(code: "incomplete", message: "\(file.path) ended early. Try again.") }
        try await ModelDownloadManager.verify(file, at: part)
        try FileManager.default.moveItem(at: part, to: final)
        let format = try Self.format(of: file.path)
        entries.append(.init(path: file.path, format: format, rows: try Self.countRows(final, format: format), bytes: file.size))
      }
      let record = DatasetRecord(name: name, source: "huggingface", repository: repository, revision: commit, files: entries,
        rows: entries.reduce(0) { $0 + $1.rows }, skipped: skipped, createdAt: Date().timeIntervalSince1970)
      try write(record)
      return record
    } catch {
      try? FileManager.default.removeItem(at: target)
      throw error
    }
  }

  // MARK: Sample

  /// `count` rows chosen without replacement by a seeded generator, in file order. The same dataset, count and seed give the same rows.
  func sample(name: String, count: Int, seed: UInt64) throws -> [MLXLMCommon.JSONValue] {
    let rows = try sampleRows(name: name, count: count, seed: seed)
    guard JSONSerialization.isValidJSONObject(rows) else { throw CoreFailure(code: "invalid_input", message: "A sampled row is not valid JSON.") }
    return try JSONDecoder().decode([MLXLMCommon.JSONValue].self, from: JSONSerialization.data(withJSONObject: rows))
  }

  private func sampleRows(name: String, count: Int, seed: UInt64) throws -> [Any] {
    let record = try record(named: name)
    guard (1...Self.maximumSampleRows).contains(count) else {
      throw CoreFailure(code: "invalid_input", message: "Ask for 1 to \(Self.maximumSampleRows) rows.")
    }
    let chosen = Self.chooseIndices(total: record.rows, count: min(count, record.rows), seed: seed)
    var picked = chosen[...]
    var rows: [Any] = []
    var offset = 0
    for file in record.files {
      let end = offset + file.rows
      var local = Set<Int>()
      while let next = picked.first, next < end { local.insert(next - offset); picked = picked.dropFirst() }
      if !local.isEmpty {
        rows.append(contentsOf: try Self.readRows(folder(name).appendingPathComponent(file.path), format: file.format, indices: local))
      }
      offset = end
    }
    return rows
  }

  /// Floyd's algorithm over a SplitMix64 stream: `count` distinct indices below `total`, sorted.
  static func chooseIndices(total: Int, count: Int, seed: UInt64) -> [Int] {
    guard total > 0, count > 0 else { return [] }
    var state = seed
    func next() -> UInt64 {
      state &+= 0x9E37_79B9_7F4A_7C15
      var z = state
      z = (z ^ (z >> 30)) &* 0xBF58_476D_1CE4_E5B9
      z = (z ^ (z >> 27)) &* 0x94D0_49BB_1331_11EB
      return z ^ (z >> 31)
    }
    var chosen = Set<Int>()
    for j in (total - count)..<total {
      let t = Int(next() % UInt64(j + 1))
      chosen.insert(chosen.contains(t) ? j : t)
    }
    return chosen.sorted()
  }

  // MARK: Reading

  static func format(of name: String) throws -> String {
    let ext = (name as NSString).pathExtension.lowercased()
    guard readableExtensions.contains(ext) else { throw CoreFailure(code: "invalid_input", message: "Datasets are JSONL, JSON (an array) or CSV files.") }
    return ext
  }

  static func countRows(_ file: URL, format: String) throws -> Int {
    switch format {
    case "json": return try jsonArray(file).count
    case "csv": return max(0, csvRecords(try String(contentsOf: file, encoding: .utf8)).count - 1)
    default: return try lines(file).filter { !$0.trimmingCharacters(in: .whitespaces).isEmpty }.count
    }
  }

  private static func lines(_ file: URL) throws -> [String] {
    let text = try String(contentsOf: file, encoding: .utf8)
    return text.split(whereSeparator: \.isNewline).map(String.init)
  }

  private static func jsonArray(_ file: URL) throws -> [Any] {
    guard let array = try JSONSerialization.jsonObject(with: Data(contentsOf: file)) as? [Any] else {
      throw CoreFailure(code: "invalid_input", message: "\(file.lastPathComponent) is not a JSON array of rows.")
    }
    return array
  }

  static func readRows(_ file: URL, format: String, indices: Set<Int>) throws -> [Any] {
    switch format {
    case "json":
      let array = try jsonArray(file)
      return indices.sorted().compactMap { $0 < array.count ? array[$0] : nil }
    case "csv":
      let records = csvRecords(try String(contentsOf: file, encoding: .utf8))
      guard let header = records.first else { return [] }
      return indices.sorted().compactMap { index -> Any? in
        guard index + 1 < records.count else { return nil }
        let values = records[index + 1]
        return Dictionary(uniqueKeysWithValues: header.enumerated().map { ($1, $0 < values.count ? values[$0] : "") })
      }
    default:
      let rows = try lines(file).filter { !$0.trimmingCharacters(in: .whitespaces).isEmpty }
      return indices.sorted().compactMap { index -> Any? in
        guard index < rows.count else { return nil }
        return try? JSONSerialization.jsonObject(with: Data(rows[index].utf8), options: [.fragmentsAllowed])
      }
    }
  }

  /// CSV records: commas, double-quoted fields (`""` is a quote) that may contain commas and line breaks, `\n`, `\r\n` or `\r` between records.
  /// Blank lines are skipped. The first record is the header.
  static func csvRecords(_ text: String) -> [[String]] {
    var records: [[String]] = []
    var fields: [String] = []
    var current = ""
    var quoted = false
    var started = false
    var previous: Character?
    var iterator = text.unicodeScalars.makeIterator()
    var pending = iterator.next()
    func endRecord() {
      if started || !fields.isEmpty { fields.append(current); records.append(fields) }
      fields = []; current = ""; started = false
    }
    while let scalar = pending {
      pending = iterator.next()
      let character = Character(scalar)
      if quoted {
        if character == "\"" {
          if let next = pending, Character(next) == "\"" { current.append("\""); pending = iterator.next() } else { quoted = false }
        } else { current.append(character) }
      } else if character == "\"" { quoted = true; started = true
      } else if character == "," { fields.append(current); current = ""; started = true
      } else if character == "\n" || character == "\r" {
        // \r\n is one break (a \n right after a \r adds nothing).
        if !(character == "\n" && previous == "\r") { endRecord() }
      } else { current.append(character); started = true }
      previous = character
    }
    endRecord()
    return records
  }

  private func write(_ record: DatasetRecord) throws {
    let data = try JSONEncoder().encode(record)
    try data.write(to: recordURL(record.name), options: .atomic)
  }
}
