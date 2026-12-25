// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import CryptoKit
import Darwin
import Foundation
import Testing
@testable import OrvletEngine

/// The sealed cold-snapshot format (specs/orvlet-engine-cache-and-reasoning.md, "Encrypted cold
/// snapshots"): authenticated chunks, per-file keys, request-bound additional data. No model needed.
@Suite struct PromptCacheSnapshotSealRow1218Tests {
  private static let marker = Data("ORVLET-SYNTHETIC-PLAINTEXT-MARKER-1218".utf8)

  private func key(_ id: String = "0123456789abcdef", byte: UInt8 = 7) -> PromptCacheSealingKey {
    PromptCacheSealingKey(keyId: id, key: SymmetricKey(data: Data(repeating: byte, count: 32)))!
  }

  private func binding(role: String = "main", identity: String = String(repeating: "a", count: 64),
    model: String = "model-sha", mode: String = "upstream", partition: String = "pc-0123456789abcdef",
    owner: String = "owner") -> PromptCacheSnapshotBinding {
    PromptCacheSnapshotBinding(role: role, cacheIdentityDigest: identity, modelIdentity: model,
      cacheMode: mode, partition: partition, owner: owner)
  }

  /// Three chunks (two full, one partial), each repeating the marker.
  private func payload() -> Data {
    var data = Data()
    while data.count < 2 * PromptCacheSnapshotSeal.chunkBytes + 12_345 { data.append(Self.marker) }
    return data.prefix(2 * PromptCacheSnapshotSeal.chunkBytes + 12_345)
  }

  private func scratch() throws -> URL {
    let folder = FileManager.default.temporaryDirectory.appendingPathComponent("orvlet-seal-\(UUID().uuidString)", isDirectory: true)
    try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
    return folder
  }

  @Test func sealedBytesHoldNoPlaintextAndOpenToTheSameBytes() throws {
    let folder = try scratch()
    defer { try? FileManager.default.removeItem(at: folder) }
    let url = folder.appendingPathComponent("snapshot.sealed")
    let plaintext = payload()
    try PromptCacheSnapshotSeal.seal(plaintext, key: key(), binding: binding(), to: url, maximumPlaintext: 1 << 30)
    let sealed = try Data(contentsOf: url)
    #expect(sealed.range(of: Self.marker) == nil, "no plaintext marker reaches the disk")
    #expect(UInt64(sealed.count) == PromptCacheSnapshotSeal.sealedLength(plaintext: UInt64(plaintext.count)))
    #expect(sealed.prefix(8) == Data("ORVPCS1\0".utf8))
    var info = stat()
    #expect(lstat(url.path, &info) == 0 && info.st_mode & 0o777 == 0o600)
    #expect(PromptCacheSnapshotSeal.keyId(of: url) == "0123456789abcdef")
    let opened = try PromptCacheSnapshotSeal.open(url, key: key(), binding: binding(), maximumPlaintext: 1 << 30)
    #expect(opened == plaintext)
    #expect(try PromptCacheSnapshotSeal.plaintextLength(of: url, key: key(), maximumPlaintext: 1 << 30) == UInt64(plaintext.count))
    // Two seals of the same bytes differ (fresh salt, so a fresh per-file key).
    let second = folder.appendingPathComponent("second.sealed")
    try PromptCacheSnapshotSeal.seal(plaintext, key: key(), binding: binding(), to: second, maximumPlaintext: 1 << 30)
    #expect(try Data(contentsOf: second).suffix(64) != sealed.suffix(64))
  }

  @Test func anotherKeyOrAnotherIdentityCannotOpenIt() throws {
    let folder = try scratch()
    defer { try? FileManager.default.removeItem(at: folder) }
    let url = folder.appendingPathComponent("snapshot.sealed")
    try PromptCacheSnapshotSeal.seal(payload(), key: key(), binding: binding(), to: url, maximumPlaintext: 1 << 30)
    #expect(throws: PromptCacheSnapshotSeal.Failure.authentication) {
      _ = try PromptCacheSnapshotSeal.open(url, key: key(byte: 8), binding: binding(), maximumPlaintext: 1 << 30)
    }
    #expect(throws: PromptCacheSnapshotSeal.Failure.otherKey) {
      _ = try PromptCacheSnapshotSeal.open(url, key: key("fedcba9876543210"), binding: binding(), maximumPlaintext: 1 << 30)
    }
    let foreign: [PromptCacheSnapshotBinding] = [
      binding(role: "draft"), binding(identity: String(repeating: "b", count: 64)), binding(model: "another-model"),
      binding(mode: "turboquant"), binding(partition: "pc-fedcba9876543210"), binding(owner: "key:gateway-caller"),
    ]
    for other in foreign {
      #expect(throws: PromptCacheSnapshotSeal.Failure.authentication) {
        _ = try PromptCacheSnapshotSeal.open(url, key: key(), binding: other, maximumPlaintext: 1 << 30)
      }
    }
  }

  @Test func anyChangedTruncatedOrReorderedByteFailsBeforeAnythingIsReturned() throws {
    let folder = try scratch()
    defer { try? FileManager.default.removeItem(at: folder) }
    let url = folder.appendingPathComponent("snapshot.sealed")
    try PromptCacheSnapshotSeal.seal(payload(), key: key(), binding: binding(), to: url, maximumPlaintext: 1 << 30)
    let original = try Data(contentsOf: url)
    let chunkSpan = PromptCacheSnapshotSeal.chunkBytes + PromptCacheSnapshotSeal.tagBytes
    let header = PromptCacheSnapshotSeal.headerBytes
    // Salt, reserved, length, a ciphertext byte of each chunk, the last tag byte.
    let offsets = [20, 53, 63, header + 100, header + chunkSpan + 5, header + 2 * chunkSpan + 7, original.count - 1]
    for offset in offsets {
      var changed = original
      changed[offset] ^= 0x01
      try changed.write(to: url)
      #expect(throws: (any Error).self) {
        _ = try PromptCacheSnapshotSeal.open(url, key: key(), binding: binding(), maximumPlaintext: 1 << 30)
      }
    }
    // Swapping the two full chunks keeps every length right but fails authentication.
    var swapped = original
    let first = original.subdata(in: header..<(header + chunkSpan))
    let secondChunk = original.subdata(in: (header + chunkSpan)..<(header + 2 * chunkSpan))
    swapped.replaceSubrange(header..<(header + chunkSpan), with: secondChunk)
    swapped.replaceSubrange((header + chunkSpan)..<(header + 2 * chunkSpan), with: first)
    try swapped.write(to: url)
    #expect(throws: PromptCacheSnapshotSeal.Failure.authentication) {
      _ = try PromptCacheSnapshotSeal.open(url, key: key(), binding: binding(), maximumPlaintext: 1 << 30)
    }
    // Dropping the last chunk and rewriting the declared length: the header is authenticated.
    var truncated = original.prefix(header + 2 * chunkSpan)
    let shorter = UInt64(2 * PromptCacheSnapshotSeal.chunkBytes).bigEndian
    withUnsafeBytes(of: shorter) { truncated.replaceSubrange(56..<64, with: $0) }
    try Data(truncated).write(to: url)
    #expect(throws: PromptCacheSnapshotSeal.Failure.authentication) {
      _ = try PromptCacheSnapshotSeal.open(url, key: key(), binding: binding(), maximumPlaintext: 1 << 30)
    }
    // A plain cut is refused by its length.
    try original.prefix(original.count - 1).write(to: url)
    #expect(throws: PromptCacheSnapshotSeal.Failure.malformed) {
      _ = try PromptCacheSnapshotSeal.open(url, key: key(), binding: binding(), maximumPlaintext: 1 << 30)
    }
    // Not a sealed snapshot at all.
    try Data("{\"not\": \"sealed\"}".utf8).write(to: url)
    #expect(throws: PromptCacheSnapshotSeal.Failure.malformed) {
      _ = try PromptCacheSnapshotSeal.open(url, key: key(), binding: binding(), maximumPlaintext: 1 << 30)
    }
  }

  @Test func sealingRefusesAnExistingPathAndOversizedInput() throws {
    let folder = try scratch()
    defer { try? FileManager.default.removeItem(at: folder) }
    let url = folder.appendingPathComponent("taken.sealed")
    try Data("x".utf8).write(to: url)
    #expect(throws: PromptCacheSnapshotSeal.Failure.io) {
      try PromptCacheSnapshotSeal.seal(Data(repeating: 1, count: 10), key: key(), binding: binding(), to: url, maximumPlaintext: 100)
    }
    #expect(throws: PromptCacheSnapshotSeal.Failure.tooLarge) {
      try PromptCacheSnapshotSeal.seal(Data(repeating: 1, count: 101), key: key(), binding: binding(),
        to: folder.appendingPathComponent("big.sealed"), maximumPlaintext: 100)
    }
    let small = folder.appendingPathComponent("small.sealed")
    try PromptCacheSnapshotSeal.seal(Data(repeating: 1, count: 100), key: key(), binding: binding(), to: small, maximumPlaintext: 100)
    #expect(throws: PromptCacheSnapshotSeal.Failure.tooLarge) {
      _ = try PromptCacheSnapshotSeal.open(small, key: key(), binding: binding(), maximumPlaintext: 99)
    }
  }

  @Test func onlyWellFormedKeysAreAccepted() {
    let valid = Data(repeating: 3, count: 32).base64EncodedString()
    #expect(PromptCacheSealingKey(keyId: "0123456789abcdef", base64Key: valid)?.keyId == "0123456789abcdef")
    #expect(PromptCacheSealingKey(keyId: "0123456789ABCDEF", base64Key: valid) == nil, "lowercase hex only")
    #expect(PromptCacheSealingKey(keyId: "0123456789abcde", base64Key: valid) == nil)
    #expect(PromptCacheSealingKey(keyId: "0123456789abcdef", base64Key: Data(repeating: 3, count: 16).base64EncodedString()) == nil)
    #expect(PromptCacheSealingKey(keyId: "0123456789abcdef", base64Key: "not base64!") == nil)
    #expect(AutomaticPromptCacheSealing(required: true, key: nil).usable == false, "required without a key keeps the tier inactive")
    #expect(AutomaticPromptCacheSealing(required: true, key: nil).activeKey == nil)
    #expect(AutomaticPromptCacheSealing(required: false, key: key()).activeKey == nil, "not required: plaintext snapshots")
    #expect(AutomaticPromptCacheSealing(required: true, key: key()).activeKey?.keyId == "0123456789abcdef")
  }
}
