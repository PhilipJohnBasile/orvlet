// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import CryptoKit
import Foundation
import Testing
@testable import OrvletEngine

/// Stat-stamped verification of model shards at load (specs/model-integrity-stamps.md, rows 2244 and 2250).
@Suite(.serialized) struct ModelIntegrityStampRow2244Tests {
  static func sha(_ data: Data) -> String { SHA256.hash(data: data).map { String(format: "%02x", $0) }.joined() }

  static func folder() throws -> (URL, [String: Data]) {
    let url = FileManager.default.temporaryDirectory.appendingPathComponent("integrity-\(UUID().uuidString)")
    try FileManager.default.createDirectory(at: url, withIntermediateDirectories: true)
    var contents: [String: Data] = [:]
    for index in 0..<3 {
      let name = "model-0000\(index).safetensors"
      let data = Data((0..<4096).map { UInt8(($0 + index * 7) % 251) })
      try data.write(to: url.appendingPathComponent(name))
      contents[name] = data
    }
    let manifest: [String: Any] = ["checkpoint_files": contents.mapValues { sha($0) }]
    try JSONSerialization.data(withJSONObject: manifest).write(to: url.appendingPathComponent("flint-int4.json"))
    return (url, contents)
  }

  @Test func theFirstLoadHashesEveryShardAndTheSecondReadsNone() async throws {
    let (url, contents) = try Self.folder()
    defer { try? FileManager.default.removeItem(at: url) }
    let first = try await ModelIntegrity.verify(url)
    #expect(first.hashed.sorted() == contents.keys.sorted() && first.stamped.isEmpty)
    let second = try await ModelIntegrity.verify(url)
    #expect(second.hashed.isEmpty && second.stamped.sorted() == contents.keys.sorted())
  }

  @Test func touchingOneByteForcesAFullCheckOfThatFileOnly() async throws {
    let (url, contents) = try Self.folder()
    defer { try? FileManager.default.removeItem(at: url) }
    _ = try await ModelIntegrity.verify(url)
    // Rewrite the same bytes: the content is intact but the stat differs, so that shard is hashed again and passes.
    let name = "model-00001.safetensors"
    try await Task.sleep(nanoseconds: 20_000_000)
    let handle = try FileHandle(forWritingTo: url.appendingPathComponent(name))
    try handle.seek(toOffset: 10)
    try handle.write(contentsOf: contents[name]!.subdata(in: 10..<11))
    try handle.close()
    let report = try await ModelIntegrity.verify(url)
    #expect(report.hashed == [name])
    #expect(report.stamped.sorted() == ["model-00000.safetensors", "model-00002.safetensors"])
  }

  @Test func aChangedByteFailsNamingTheFileAndIsNotStamped() async throws {
    let (url, _) = try Self.folder()
    defer { try? FileManager.default.removeItem(at: url) }
    _ = try await ModelIntegrity.verify(url)
    try await Task.sleep(nanoseconds: 20_000_000)
    let name = "model-00002.safetensors"
    let handle = try FileHandle(forWritingTo: url.appendingPathComponent(name))
    try handle.seek(toOffset: 100)
    try handle.write(contentsOf: Data([0xFF]))
    try handle.close()
    await #expect(throws: CoreFailure.self) { _ = try await ModelIntegrity.verify(url) }
    do { _ = try await ModelIntegrity.verify(url); Issue.record("expected a checksum failure") } catch let failure as CoreFailure {
      #expect(failure.code == "checksum" && failure.message.contains(name))
    }
  }

  @Test func aFolderWithoutRecordedHashesIsNotChecked() async throws {
    let url = FileManager.default.temporaryDirectory.appendingPathComponent("integrity-none-\(UUID().uuidString)")
    try FileManager.default.createDirectory(at: url, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: url) }
    try Data("x".utf8).write(to: url.appendingPathComponent("model.safetensors"))
    #expect(try await ModelIntegrity.verify(url) == ModelIntegrity.Report())
  }

  /// The real 22.6 GB build: a first full check, then a stamp-only check in well under a second, then one touched
  /// byte hashes that shard again. Opt-in: ORVLET_ENGINE_TEST_FLINT_FOLDER (never downloads anything).
  @Test func theRealFlintBuildIsStampedAndTouchingOneByteForcesAFullCheck() async throws {
    guard let path = ProcessInfo.processInfo.environment["ORVLET_ENGINE_TEST_FLINT_FOLDER"] else { return }
    let folder = URL(fileURLWithPath: path)
    let first = try await ModelIntegrity.verify(folder)
    let started = Date()
    let second = try await ModelIntegrity.verify(folder)
    let elapsed = Date().timeIntervalSince(started)
    print("ROW2244 first hashed=\(first.hashed.count) stamped=\(first.stamped.count); second hashed=\(second.hashed.count) stamped=\(second.stamped.count) in \(elapsed)s")
    #expect(second.hashed.isEmpty && !second.stamped.isEmpty && elapsed < 1)
    // Touch one byte of the smallest weight shard in a CLONE-FREE way: rewrite its first byte with itself.
    let shard = try #require(second.stamped.filter { $0.hasSuffix(".safetensors") }.min { (ModelIntegrity.fileStamp(folder.appendingPathComponent($0))?.size ?? 0) < (ModelIntegrity.fileStamp(folder.appendingPathComponent($1))?.size ?? 0) })
    let handle = try FileHandle(forUpdating: folder.appendingPathComponent(shard))
    let byte = try #require(try handle.read(upToCount: 1))
    try handle.seek(toOffset: 0)
    try handle.write(contentsOf: byte)
    try handle.close()
    let third = try await ModelIntegrity.verify(folder)
    print("ROW2244 third hashed=\(third.hashed)")
    #expect(third.hashed == [shard])
  }
}
