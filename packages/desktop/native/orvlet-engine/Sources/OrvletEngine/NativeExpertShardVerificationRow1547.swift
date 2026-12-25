// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import CryptoKit
import Darwin
import Foundation

/// Integrity of the shards a streaming load reads experts from (row 1547,
/// specs/orvlet-engine-memory-mapped-weights-v153-row-1116.md, "Shard integrity"). A streamed
/// expert is re-read from SSD on every cache miss for the life of the load, so a damaged byte
/// would change answers silently. Each streamed shard clone is hashed and compared with the
/// pack's recorded download digest before the load completes; a mismatch refuses the load.
enum NativeExpertShardVerification {
  struct Shard: Sendable {
    let name: String
    let descriptor: Int32
  }

  struct Report: Sendable, Equatable {
    var verified = 0
    var cached = 0
    var unrecorded = 0
    var bytesRead: UInt64 = 0
  }

  static let cachePrefix = "row1547-expert-shard-sha256-v1:"
  static let chunkBytes = 8 << 20
  static let parallelShards = 4

  /// The recorded SHA-256 of each file, keyed by its path in the pack: the Orvlet download record
  /// first, then the Hugging Face client's per-file download metadata. Only 64-hex digests count.
  static func recorded(directory: URL) -> [String: String] {
    var digests: [String: String] = [:]
    let metadata = directory.appendingPathComponent(".cache/huggingface/download", isDirectory: true)
    if let names = try? FileManager.default.contentsOfDirectory(atPath: metadata.path) {
      for name in names where name.hasSuffix(".metadata") {
        let url = metadata.appendingPathComponent(name)
        guard let size = (try? FileManager.default.attributesOfItem(atPath: url.path))?[.size] as? NSNumber,
          size.intValue <= 4096, let text = try? String(contentsOf: url, encoding: .utf8) else { continue }
        // Lines: commit hash, etag, timestamp. A Git LFS file's etag is its SHA-256.
        let lines = text.split(separator: "\n", omittingEmptySubsequences: false)
        guard lines.count >= 2 else { continue }
        let etag = lines[1].trimmingCharacters(in: CharacterSet(charactersIn: "\" \t\r")).lowercased()
        if isDigest(etag) { digests[String(name.dropLast(".metadata".count))] = etag }
      }
    }
    let record = directory.appendingPathComponent(".orvlet-model.json")
    if let size = (try? FileManager.default.attributesOfItem(atPath: record.path))?[.size] as? NSNumber,
      size.intValue <= 16 << 20, let data = try? Data(contentsOf: record),
      let root = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
      let files = root["files"] as? [[String: Any]] {
      for file in files {
        if let path = file["path"] as? String, let sha = (file["sha256"] as? String)?.lowercased(), isDigest(sha) {
          digests[path] = sha
        }
      }
    }
    return digests
  }

  static func isDigest(_ text: String) -> Bool {
    text.utf8.count == 64 && text.utf8.allSatisfy { (48...57).contains($0) || (97...102).contains($0) }
  }

  /// SHA-256 of a whole file read through `descriptor` with `pread` from offset 0, so the bytes
  /// hashed are the bytes the store later serves. Cancellation is checked per chunk.
  @concurrent static func sha256(descriptor: Int32) async throws -> (digest: String, bytes: UInt64) {
    var hasher = SHA256()
    var buffer = [UInt8](repeating: 0, count: chunkBytes)
    var offset: off_t = 0
    while true {
      try Task.checkCancellation()
      let count = buffer.withUnsafeMutableBytes { pread(descriptor, $0.baseAddress!, chunkBytes, offset) }
      if count < 0 {
        if errno == EINTR { continue }
        throw CoreFailure(code: "model_changed", message: "A model file could not be read while verifying streamed experts. Reload the model.")
      }
      if count == 0 { break }
      buffer.withUnsafeBytes { hasher.update(bufferPointer: UnsafeRawBufferPointer(rebasing: $0[0..<count])) }
      offset += off_t(count)
    }
    return (hasher.finalize().map { String(format: "%02x", $0) }.joined(), UInt64(offset))
  }

  /// Verifies every streamed shard with a recorded digest. A shard whose source identity (name,
  /// size, inode, modification time) was verified before is not re-read.
  static func verify(directory: URL, shards: [Shard], cache: LocalMLXIdentityCache = .shared) async throws -> Report {
    let expected = recorded(directory: directory)
    var report = Report()
    var pending: [(Shard, String, String)] = []
    for shard in shards {
      guard let digest = expected[shard.name] else { report.unrecorded += 1; continue }
      let identity = try LocalMLXModel.fileIdentity(directory.appendingPathComponent(shard.name))
      let key = cachePrefix + LocalMLXIdentityCache.key([identity])
      if cache.lookup(key) == digest { report.cached += 1; report.verified += 1; continue }
      pending.append((shard, digest, key))
    }
    try await withThrowingTaskGroup(of: (String, String, String, String, UInt64).self) { group in
      var next = 0
      func add() {
        let (shard, digest, key) = pending[next]
        next += 1
        group.addTask {
          let read = try await sha256(descriptor: shard.descriptor)
          return (shard.name, digest, read.digest, key, read.bytes)
        }
      }
      while next < min(parallelShards, pending.count) { add() }
      while let (name, digest, actual, key, bytes) = try await group.next() {
        report.bytesRead &+= bytes
        guard actual == digest else {
          group.cancelAll()
          throw CoreFailure(
            code: "model_changed",
            message: "\(name) does not match its recorded download digest (expected \(digest), read \(actual)). The model files are damaged; download the model again.")
        }
        report.verified += 1
        cache.store(key, identity: digest)
        if next < pending.count { add() }
      }
    }
    return report
  }
}
