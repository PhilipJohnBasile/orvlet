// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import CryptoKit
import Foundation
import MLXLMCommon
import Testing
@testable import OrvletEngine

@Suite(.serialized) struct EngineDatasetsRow2471Tests {
  private func temporary() throws -> URL {
    let url = FileManager.default.temporaryDirectory.appendingPathComponent("orvlet-datasets-\(UUID().uuidString)", isDirectory: true)
    try FileManager.default.createDirectory(at: url, withIntermediateDirectories: true)
    return url
  }

  private func hex(_ data: Data) -> String { SHA256.hash(data: data).map { String(format: "%02x", $0) }.joined() }

  /// Sampled rows as plain Foundation values.
  private func plain(_ rows: [MLXLMCommon.JSONValue]) throws -> [Any] {
    try JSONSerialization.jsonObject(with: JSONEncoder().encode(rows)) as? [Any] ?? []
  }

  private let jsonl = Data((0..<50).map { #"{"id":\#($0),"text":"row \#($0)"}"# }.joined(separator: "\n").appending("\n").utf8)
  private let csv = Data(("name,note\n" + (0..<20).map { "n\($0),\"hello, \"\"\($0)\"\"\"" }.joined(separator: "\n") + "\n").utf8)

  @Test func importCountsRowsAndSamplesAreSeededDistinctAndInFileOrder() async throws {
    let root = try temporary()
    defer { try? FileManager.default.removeItem(at: root) }
    let source = root.appendingPathComponent("decisions.jsonl")
    try jsonl.write(to: source)
    let datasets = EngineDatasets(directory: root.appendingPathComponent("datasets"))
    let record = try await datasets.importFile(path: source.path, name: "decisions")
    #expect(record.rows == 50 && record.files.first?.format == "jsonl")
    let first = try plain(await datasets.sample(name: "decisions", count: 10, seed: 7))
    let again = try plain(await datasets.sample(name: "decisions", count: 10, seed: 7))
    let other = try plain(await datasets.sample(name: "decisions", count: 10, seed: 8))
    func ids(_ rows: [Any]) -> [Int] { rows.compactMap { ($0 as? [String: Any])?["id"] as? Int } }
    #expect(ids(first) == ids(again))
    #expect(ids(first) != ids(other))
    #expect(Set(ids(first)).count == 10 && ids(first) == ids(first).sorted())
    #expect(try await datasets.sample(name: "decisions", count: 500, seed: 1).count == 50)
    #expect(await datasets.list().map(\.name) == ["decisions"])
  }

  @Test func csvRowsAreObjectsKeyedByTheHeaderWithQuotedFields() async throws {
    let root = try temporary()
    defer { try? FileManager.default.removeItem(at: root) }
    let source = root.appendingPathComponent("notes.csv")
    try csv.write(to: source)
    let datasets = EngineDatasets(directory: root.appendingPathComponent("datasets"))
    let record = try await datasets.importFile(path: source.path, name: "notes")
    #expect(record.rows == 20)
    let all = try plain(await datasets.sample(name: "notes", count: 20, seed: 1))
    let third = try #require(all[3] as? [String: String])
    #expect(third == ["name": "n3", "note": "hello, \"3\""])
  }

  @Test func csvFieldsMayHoldCommasQuotesAndLineBreaks() {
    let text = "a,b\r\n1,\"line one\nline two, with comma\"\n2,\"say \"\"hi\"\"\"\n\n3,\n"
    #expect(EngineDatasets.csvRecords(text) == [["a", "b"], ["1", "line one\nline two, with comma"], ["2", "say \"hi\""], ["3", ""]])
  }

  @Test func importRefusesBadNamesPathsFormatsAndDuplicates() async throws {
    let root = try temporary()
    defer { try? FileManager.default.removeItem(at: root) }
    let source = root.appendingPathComponent("d.jsonl")
    try jsonl.write(to: source)
    let parquet = root.appendingPathComponent("d.parquet")
    try Data([1, 2, 3]).write(to: parquet)
    let datasets = EngineDatasets(directory: root.appendingPathComponent("datasets"))
    for bad in ["", ".hidden", "a/b", "../x", String(repeating: "a", count: 65)] {
      await #expect(throws: CoreFailure.self) { _ = try await datasets.importFile(path: source.path, name: bad) }
    }
    await #expect(throws: CoreFailure.self) { _ = try await datasets.importFile(path: "relative.jsonl", name: "x") }
    await #expect(throws: CoreFailure.self) { _ = try await datasets.importFile(path: parquet.path, name: "p") }
    _ = try await datasets.importFile(path: source.path, name: "ok")
    await #expect(throws: CoreFailure.self) { _ = try await datasets.importFile(path: source.path, name: "ok") }
    try await datasets.delete("ok")
    #expect(await datasets.list().isEmpty)
    await #expect(throws: CoreFailure.self) { try await datasets.delete("ok") }
  }

  @Test func floydsSampleIsDistinctBoundedAndCoversTheWholeRangeWhenAskedForAll() {
    let all = EngineDatasets.chooseIndices(total: 12, count: 12, seed: 3)
    #expect(all == Array(0..<12))
    let some = EngineDatasets.chooseIndices(total: 1_000, count: 100, seed: 42)
    #expect(Set(some).count == 100 && some.allSatisfy { (0..<1_000).contains($0) } && some == some.sorted())
    #expect(EngineDatasets.chooseIndices(total: 0, count: 5, seed: 1).isEmpty)
  }

  @Test func downloadFetchesPinnedReadableFilesVerifiesThemAndSkipsParquet() async throws {
    let root = try temporary()
    defer { try? FileManager.default.removeItem(at: root) }
    let server = FakeHubServer()
    try server.start()
    defer { server.stop() }
    let revision = String(repeating: "d", count: 40)
    let repository = "owner/decisions"
    func listing(corrupt: Bool = false) -> [String: Any] {
      ["id": repository, "sha": revision, "siblings": [
        ["rfilename": "README.md", "size": 5, "blobId": String(repeating: "1", count: 40)],
        ["rfilename": "data/train.jsonl", "size": jsonl.count, "blobId": String(repeating: "2", count: 40),
          "lfs": ["sha256": corrupt ? String(repeating: "0", count: 64) : hex(jsonl), "size": jsonl.count]],
        ["rfilename": "extra.csv", "size": csv.count, "blobId": String(repeating: "3", count: 40), "lfs": ["sha256": hex(csv), "size": csv.count]],
        ["rfilename": "data/train.parquet", "size": 10, "blobId": String(repeating: "4", count: 40), "lfs": ["sha256": String(repeating: "5", count: 64), "size": 10]],
      ]]
    }
    server.json("/api/datasets/owner/decisions", listing())
    server.file("/datasets/owner/decisions/resolve/\(revision)/data/train.jsonl", jsonl)
    server.file("/datasets/owner/decisions/resolve/\(revision)/extra.csv", csv)
    let datasets = EngineDatasets(directory: root.appendingPathComponent("datasets"), client: HubClient(base: server.base))
    let record = try await datasets.download(repository: repository, revision: nil, name: nil)
    #expect(record.name == "owner--decisions" && record.revision == revision)
    #expect(record.rows == 70 && record.files.map(\.path).sorted() == ["data/train.jsonl", "extra.csv"])
    #expect(record.skipped == ["data/train.parquet"])
    #expect(server.requestCount("/datasets/owner/decisions/resolve/\(revision)/data/train.parquet") == 0)
    let rows = try await datasets.sample(name: record.name, count: 70, seed: 1)
    #expect(rows.count == 70)

    // A file whose bytes do not match the Hub's hash fails the whole download and leaves nothing behind.
    server.json("/api/datasets/owner/decisions", listing(corrupt: true))
    await #expect(throws: CoreFailure.self) { _ = try await datasets.download(repository: repository, revision: nil, name: "again") }
    #expect(await datasets.list().map(\.name) == ["owner--decisions"])
    #expect(!FileManager.default.fileExists(atPath: root.appendingPathComponent("datasets/again").path))
  }
}
