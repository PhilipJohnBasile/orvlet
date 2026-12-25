// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import CryptoKit
import Darwin
import Foundation

/// The key Main hands the engine for sealed cold-tier snapshots (specs/orvlet-engine-cache-and-reasoning.md,
/// "Encrypted cold snapshots"). It lives in engine memory only and is never logged or written.
struct PromptCacheSealingKey: Sendable {
  /// 16 lowercase hexadecimal characters, random (never derived from the key).
  let keyId: String
  let key: SymmetricKey

  init?(keyId: String, base64Key: String) {
    guard Self.validKeyId(keyId), base64Key.utf8.count == 44,
      var bytes = Data(base64Encoded: base64Key), bytes.count == 32 else { return nil }
    self.keyId = keyId
    key = SymmetricKey(data: bytes)
    bytes.withUnsafeMutableBytes { buffer in
      if let base = buffer.baseAddress { _ = memset_s(base, buffer.count, 0, buffer.count) }
    }
  }

  init?(keyId: String, key: SymmetricKey) {
    guard Self.validKeyId(keyId), key.bitCount == 256 else { return nil }
    self.keyId = keyId
    self.key = key
  }

  static func validKeyId(_ value: String) -> Bool {
    value.utf8.count == 16 && value.utf8.allSatisfy { (48...57).contains($0) || (97...102).contains($0) }
  }

  /// The key id's 8 raw bytes, as the header stores them.
  var keyIdBytes: Data {
    var bytes = Data(capacity: 8)
    var index = keyId.startIndex
    while index < keyId.endIndex {
      let next = keyId.index(index, offsetBy: 2)
      bytes.append(UInt8(keyId[index..<next], radix: 16) ?? 0)
      index = next
    }
    return bytes
  }
}

/// Whether the cold tier seals snapshots and with which key. `required` with no key keeps the tier
/// inactive: nothing is read or written, so encryption never falls back to plaintext.
struct AutomaticPromptCacheSealing: Sendable, Equatable {
  let required: Bool
  let key: PromptCacheSealingKey?

  static let off = AutomaticPromptCacheSealing(required: false, key: nil)

  /// The key snapshots are sealed with now, or nil for plaintext snapshots.
  var activeKey: PromptCacheSealingKey? { required ? key : nil }
  /// False only when sealing is required and its key is not here.
  var usable: Bool { !required || key != nil }

  static func == (lhs: Self, rhs: Self) -> Bool {
    lhs.required == rhs.required && lhs.key?.keyId == rhs.key?.keyId
  }
}

/// What a sealed snapshot is bound to. It is computed from the restoring request, never read from
/// the file, so a snapshot renamed or written for another identity fails authentication.
struct PromptCacheSnapshotBinding: Sendable, Equatable {
  let role: String
  let cacheIdentityDigest: String
  let modelIdentity: String
  let cacheMode: String
  let partition: String
  /// `owner` for the owner's own requests, else the gateway caller scope (EngineCallerScope).
  let owner: String

  var canonicalBytes: Data {
    var data = Data("orvlet.prompt-cache.binding.v1".utf8)
    for field in [role, cacheIdentityDigest, modelIdentity, cacheMode, partition, owner] {
      let bytes = Data(field.utf8)
      withUnsafeBytes(of: UInt32(bytes.count).bigEndian) { data.append(contentsOf: $0) }
      data.append(bytes)
    }
    return data
  }
}

/// The sealed snapshot format: a 64-byte header, then AES-256-GCM chunks of at most 4 MiB, each
/// followed by its tag, under a per-file key derived with HKDF-SHA256 from the engine's key and a
/// random salt (specs/orvlet-engine-cache-and-reasoning.md, "Encrypted cold snapshots").
enum PromptCacheSnapshotSeal {
  static let magic = Data("ORVPCS1\0".utf8)
  static let headerBytes = 64
  static let chunkBytes = 4 << 20
  static let tagBytes = 16
  static let saltBytes = 32
  static let derivationInfo = Data("orvlet.prompt-cache.snapshot.v1".utf8)

  enum Failure: Error, Equatable {
    /// Not a sealed snapshot of this format, or its length does not match its header.
    case malformed
    /// Sealed with another key (its key id differs).
    case otherKey
    /// A chunk failed authentication: the wrong key, a changed byte, or another identity.
    case authentication
    case tooLarge
    case io
  }

  /// The ciphertext length for a plaintext of `length` bytes, or nil on overflow.
  static func sealedLength(plaintext length: UInt64) -> UInt64? {
    guard length > 0 else { return nil }
    let chunks = (length + UInt64(chunkBytes) - 1) / UInt64(chunkBytes)
    let (tags, tagOverflow) = chunks.multipliedReportingOverflow(by: UInt64(tagBytes))
    let (body, bodyOverflow) = length.addingReportingOverflow(tags)
    let (total, totalOverflow) = body.addingReportingOverflow(UInt64(headerBytes))
    return tagOverflow || bodyOverflow || totalOverflow ? nil : total
  }

  /// Writes `plaintext` sealed to a new file at `url` (created exclusively, mode 0600).
  static func seal(_ plaintext: Data, key: PromptCacheSealingKey, binding: PromptCacheSnapshotBinding,
    to url: URL, maximumPlaintext: UInt64) throws {
    guard !plaintext.isEmpty, UInt64(plaintext.count) <= maximumPlaintext,
      plaintext.count / chunkBytes < Int(UInt32.max) else { throw Failure.tooLarge }
    // A fresh random 256-bit value from the system generator (CryptoKit).
    let salt = SymmetricKey(size: .bits256).withUnsafeBytes { Data($0) }
    let header = makeHeader(key: key, salt: salt, length: UInt64(plaintext.count))
    let fileKey = derive(key: key, salt: salt)
    let associated = Data(SHA256.hash(data: header + binding.canonicalBytes))

    let descriptor = Darwin.open(url.path, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW | O_CLOEXEC, 0o600)
    guard descriptor >= 0 else { throw Failure.io }
    defer { close(descriptor) }
    _ = NativeColdKVStoragePolicy.applyNoCache(to: descriptor, role: .write, scope: "sealed-cold-kv-write")
    try writeAll(descriptor, header)
    let base = plaintext.startIndex
    var offset = 0
    var index: UInt32 = 0
    while offset < plaintext.count {
      let end = min(offset + chunkBytes, plaintext.count)
      let box = try AES.GCM.seal(plaintext[(base + offset)..<(base + end)], using: fileKey,
        nonce: nonce(index: index, final: end == plaintext.count), authenticating: associated)
      try writeAll(descriptor, box.ciphertext)
      try writeAll(descriptor, box.tag)
      offset = end
      index += 1
    }
  }

  /// The plaintext length a sealed file of this key declares, after checking its header and its
  /// exact file length (nothing is authenticated yet), so the caller can reserve the memory first.
  static func plaintextLength(of url: URL, key: PromptCacheSealingKey, maximumPlaintext: UInt64) throws -> UInt64 {
    let descriptor = Darwin.open(url.path, O_RDONLY | O_NOFOLLOW | O_CLOEXEC)
    guard descriptor >= 0 else { throw Failure.io }
    defer { close(descriptor) }
    _ = NativeColdKVStoragePolicy.applyNoCache(to: descriptor, role: .read, scope: "sealed-cold-kv-header-read")
    var info = stat()
    guard fstat(descriptor, &info) == 0, info.st_mode & S_IFMT == S_IFREG, info.st_size >= headerBytes else {
      throw Failure.malformed
    }
    let length = try validateHeader(try readExactly(descriptor, count: headerBytes), key: key,
      maximumPlaintext: maximumPlaintext)
    guard let expected = sealedLength(plaintext: length), UInt64(info.st_size) == expected else { throw Failure.malformed }
    return length
  }

  /// The key id a sealed file names, without authenticating it; nil when it is not one.
  static func keyId(of url: URL) -> String? {
    guard let header = try? readHeader(url), header.count == headerBytes, header.prefix(8) == magic else { return nil }
    return header.subdata(in: 8..<16).map { String(format: "%02x", $0) }.joined()
  }

  /// Authenticates every chunk of the file before returning the plaintext. Nothing is returned
  /// for a file of another key, format, length or identity.
  static func open(_ url: URL, key: PromptCacheSealingKey, binding: PromptCacheSnapshotBinding,
    maximumPlaintext: UInt64) throws -> Data {
    let descriptor = Darwin.open(url.path, O_RDONLY | O_NOFOLLOW | O_CLOEXEC)
    guard descriptor >= 0 else { throw Failure.io }
    defer { close(descriptor) }
    _ = NativeColdKVStoragePolicy.applyNoCache(to: descriptor, role: .read, scope: "sealed-cold-kv-read")
    var info = stat()
    guard fstat(descriptor, &info) == 0, info.st_mode & S_IFMT == S_IFREG, info.st_size >= headerBytes else {
      throw Failure.malformed
    }
    let header = try readExactly(descriptor, count: headerBytes)
    let length = try validateHeader(header, key: key, maximumPlaintext: maximumPlaintext)
    guard let expected = sealedLength(plaintext: length), UInt64(info.st_size) == expected else { throw Failure.malformed }
    let fileKey = derive(key: key, salt: header.subdata(in: 16..<48))
    let associated = Data(SHA256.hash(data: header + binding.canonicalBytes))

    var plaintext = Data(count: Int(length))
    var offset = 0
    var index: UInt32 = 0
    do {
      while offset < Int(length) {
        let count = min(chunkBytes, Int(length) - offset)
        let ciphertext = try readExactly(descriptor, count: count)
        let tag = try readExactly(descriptor, count: tagBytes)
        let box = try AES.GCM.SealedBox(nonce: nonce(index: index, final: offset + count == Int(length)),
          ciphertext: ciphertext, tag: tag)
        var chunk: Data
        do { chunk = try AES.GCM.open(box, using: fileKey, authenticating: associated) }
        catch { throw Failure.authentication }
        plaintext.withUnsafeMutableBytes { target in
          chunk.copyBytes(to: UnsafeMutableRawBufferPointer(rebasing: target[offset..<(offset + count)]))
        }
        zero(&chunk)
        offset += count
        index += 1
      }
    } catch {
      zero(&plaintext)
      throw error
    }
    return plaintext
  }

  /// Overwrites a buffer this process owns with zeros (best effort: it cannot reach copies made by
  /// the allocator or by MLX).
  static func zero(_ data: inout Data) {
    data.withUnsafeMutableBytes { buffer in
      if let base = buffer.baseAddress { _ = memset_s(base, buffer.count, 0, buffer.count) }
    }
  }

  // MARK: Format

  private static func makeHeader(key: PromptCacheSealingKey, salt: Data, length: UInt64) -> Data {
    var header = magic
    header.append(key.keyIdBytes)
    header.append(salt)
    withUnsafeBytes(of: UInt32(chunkBytes).bigEndian) { header.append(contentsOf: $0) }
    header.append(Data(count: 4))
    withUnsafeBytes(of: length.bigEndian) { header.append(contentsOf: $0) }
    return header
  }

  private static func validateHeader(_ header: Data, key: PromptCacheSealingKey, maximumPlaintext: UInt64) throws -> UInt64 {
    guard header.count == headerBytes, header.prefix(8) == magic else { throw Failure.malformed }
    guard header.subdata(in: 8..<16) == key.keyIdBytes else { throw Failure.otherKey }
    let chunk = header.subdata(in: 48..<52).reduce(UInt32(0)) { $0 << 8 | UInt32($1) }
    let reserved = header.subdata(in: 52..<56)
    let length = header.subdata(in: 56..<64).reduce(UInt64(0)) { $0 << 8 | UInt64($1) }
    guard chunk == UInt32(chunkBytes), reserved.allSatisfy({ $0 == 0 }) else { throw Failure.malformed }
    guard length > 0 else { throw Failure.malformed }
    guard length <= maximumPlaintext else { throw Failure.tooLarge }
    return length
  }

  private static func derive(key: PromptCacheSealingKey, salt: Data) -> SymmetricKey {
    HKDF<SHA256>.deriveKey(inputKeyMaterial: key.key, salt: salt, info: derivationInfo + key.keyIdBytes,
      outputByteCount: 32)
  }

  /// 7 zero bytes, the chunk index (big-endian) and a final-chunk flag: a per-file key never reuses one.
  private static func nonce(index: UInt32, final: Bool) throws -> AES.GCM.Nonce {
    var bytes = Data(count: 7)
    withUnsafeBytes(of: index.bigEndian) { bytes.append(contentsOf: $0) }
    bytes.append(final ? 1 : 0)
    return try AES.GCM.Nonce(data: bytes)
  }

  private static func readHeader(_ url: URL) throws -> Data {
    let descriptor = Darwin.open(url.path, O_RDONLY | O_NOFOLLOW | O_CLOEXEC)
    guard descriptor >= 0 else { throw Failure.io }
    defer { close(descriptor) }
    _ = NativeColdKVStoragePolicy.applyNoCache(to: descriptor, role: .read, scope: "sealed-cold-kv-header-read")
    return try readExactly(descriptor, count: headerBytes)
  }

  private static func readExactly(_ descriptor: Int32, count: Int) throws -> Data {
    var data = Data(count: count)
    var done = 0
    try data.withUnsafeMutableBytes { buffer in
      while done < count {
        let got = read(descriptor, buffer.baseAddress! + done, count - done)
        if got < 0, errno == EINTR { continue }
        guard got > 0 else { throw Failure.malformed }
        done += got
      }
    }
    return data
  }

  private static func writeAll(_ descriptor: Int32, _ data: Data) throws {
    try data.withUnsafeBytes { buffer in
      var done = 0
      while done < buffer.count {
        let wrote = write(descriptor, buffer.baseAddress! + done, buffer.count - done)
        if wrote < 0, errno == EINTR { continue }
        guard wrote > 0 else { throw Failure.io }
        done += wrote
      }
    }
  }
}
