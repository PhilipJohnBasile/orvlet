// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import CryptoKit
import Darwin
import Foundation
import Testing
@testable import OrvletEngine

/// Streamed expert shards are checked against the pack's recorded download digests (row 1547).
struct NativeExpertShardVerificationRow1547Tests {
  private func folder() throws -> URL {
    let url = FileManager.default.temporaryDirectory.appendingPathComponent("orvlet-row1547-\(UUID().uuidString)", isDirectory: true)
    try FileManager.default.createDirectory(at: url, withIntermediateDirectories: true)
    return url
  }

  private func sha(_ data: Data) -> String { SHA256.hash(data: data).map { String(format: "%02x", $0) }.joined() }

  private func write(_ data: Data, _ name: String, in directory: URL) throws {
    try data.write(to: directory.appendingPathComponent(name))
  }

  private func huggingFaceMetadata(_ name: String, etag: String, in directory: URL) throws {
    let folder = directory.appendingPathComponent(".cache/huggingface/download", isDirectory: true)
    try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
    try Data("6e56b97538fcfb2f4cb11c1072028e0ba05d5a7e\n\(etag)\n1792505852.7\n".utf8)
      .write(to: folder.appendingPathComponent(name + ".metadata"))
  }

  private func open(_ name: String, in directory: URL) -> NativeExpertShardVerification.Shard {
    NativeExpertShardVerification.Shard(name: name, descriptor: Darwin.open(directory.appendingPathComponent(name).path, O_RDONLY))
  }

  @Test func recordedDigestsComeFromTheOrvletRecordThenHuggingFaceMetadata() throws {
    let directory = try folder()
    defer { try? FileManager.default.removeItem(at: directory) }
    let a = String(repeating: "a", count: 64), b = String(repeating: "b", count: 64), c = String(repeating: "c", count: 64)
    try huggingFaceMetadata("one.safetensors", etag: a, in: directory)
    try huggingFaceMetadata("two.safetensors", etag: b, in: directory)
    try huggingFaceMetadata("config.json", etag: "e560e48874508c123e231c077a894325bf8120a9", in: directory)
    let record: [String: Any] = ["files": [["path": "two.safetensors", "sha256": c.uppercased()], ["path": "three.safetensors", "sha256": NSNull()]]]
    try JSONSerialization.data(withJSONObject: record).write(to: directory.appendingPathComponent(".orvlet-model.json"))
    let digests = NativeExpertShardVerification.recorded(directory: directory)
    #expect(digests == ["one.safetensors": a, "two.safetensors": c])
  }

  @Test func matchingShardsVerifyOnceAndAreThenCached() async throws {
    let directory = try folder(), caches = try folder()
    defer { try? FileManager.default.removeItem(at: directory); try? FileManager.default.removeItem(at: caches) }
    let one = Data((0..<(NativeExpertShardVerification.chunkBytes + 17)).map { UInt8(truncatingIfNeeded: $0 &* 7) })
    let two = Data("second shard".utf8)
    try write(one, "one.safetensors", in: directory)
    try write(two, "two.safetensors", in: directory)
    try write(Data("unrecorded".utf8), "three.safetensors", in: directory)
    try huggingFaceMetadata("one.safetensors", etag: sha(one), in: directory)
    try huggingFaceMetadata("two.safetensors", etag: sha(two), in: directory)
    let shards = ["one.safetensors", "two.safetensors", "three.safetensors"].map { open($0, in: directory) }
    defer { for shard in shards { close(shard.descriptor) } }
    let cache = LocalMLXIdentityCache(caches: caches)
    let first = try await NativeExpertShardVerification.verify(directory: directory, shards: shards, cache: cache)
    #expect(first == .init(verified: 2, cached: 0, unrecorded: 1, bytesRead: UInt64(one.count + two.count)))
    let second = try await NativeExpertShardVerification.verify(directory: directory, shards: shards, cache: cache)
    #expect(second == .init(verified: 2, cached: 2, unrecorded: 1, bytesRead: 0))
  }

  @Test func aDamagedShardRefusesWithModelChangedNamingTheShard() async throws {
    let directory = try folder(), caches = try folder()
    defer { try? FileManager.default.removeItem(at: directory); try? FileManager.default.removeItem(at: caches) }
    var bytes = Data(repeating: 0x5a, count: 4096)
    try huggingFaceMetadata("one.safetensors", etag: sha(bytes), in: directory)
    bytes[2048] ^= 0xff
    try write(bytes, "one.safetensors", in: directory)
    let shard = open("one.safetensors", in: directory)
    defer { close(shard.descriptor) }
    do {
      _ = try await NativeExpertShardVerification.verify(directory: directory, shards: [shard], cache: LocalMLXIdentityCache(caches: caches))
      Issue.record("A damaged shard verified.")
    } catch let failure as CoreFailure {
      #expect(failure.code == "model_changed")
      #expect(failure.message.contains("one.safetensors does not match its recorded download digest"))
    }
  }

  @Test func aShardVerifiedBeforeIsReadAgainAfterItChanges() async throws {
    let directory = try folder(), caches = try folder()
    defer { try? FileManager.default.removeItem(at: directory); try? FileManager.default.removeItem(at: caches) }
    let good = Data(repeating: 1, count: 1000)
    try write(good, "one.safetensors", in: directory)
    try huggingFaceMetadata("one.safetensors", etag: sha(good), in: directory)
    let cache = LocalMLXIdentityCache(caches: caches)
    var shard = open("one.safetensors", in: directory)
    _ = try await NativeExpertShardVerification.verify(directory: directory, shards: [shard], cache: cache)
    close(shard.descriptor)
    // Replace the file (new inode and modification time): the cached verification no longer applies.
    try FileManager.default.removeItem(at: directory.appendingPathComponent("one.safetensors"))
    try write(Data(repeating: 2, count: 1000), "one.safetensors", in: directory)
    shard = open("one.safetensors", in: directory)
    defer { close(shard.descriptor) }
    await #expect(throws: CoreFailure.self) {
      try await NativeExpertShardVerification.verify(directory: directory, shards: [shard], cache: cache)
    }
  }
}
