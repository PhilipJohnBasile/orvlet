// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Darwin
import CryptoKit
import CoreFoundation
import Foundation
import MLXLMCommon

/// A failure the cache and control routes answer with a specific HTTP status
/// (specs/orvlet-engine-cache-and-reasoning.md).
struct EngineAPIFailure: Error, CustomStringConvertible, Sendable {
  let status: Int
  let code: String
  let message: String
  var description: String { message }

  static func invalid(_ message: String) -> Self { .init(status: 400, code: "invalid_input", message: message) }
  static func notFound(_ message: String) -> Self { .init(status: 404, code: "not_found", message: message) }
  static func conflict(_ message: String) -> Self { .init(status: 409, code: "conflict", message: message) }
  static func insufficientStorage(_ message: String) -> Self { .init(status: 507, code: "insufficient_storage", message: message) }
}

/// Saved prompt-cache slots (specs/orvlet-engine-cache-and-reasoning.md, "Saved cache slots"): one
/// engine-owned folder, names that can never form a path, size caps, files 0600 in a 0700 folder.
struct PromptCacheSlots: Sendable {
  static let maximumCount = 16
  static let maximumSlotBytes: UInt64 = 4 << 30
  static let maximumTotalBytes: UInt64 = 16 << 30
  static let freeSpaceReserve: UInt64 = 1 << 30
  static let fileExtension = "safetensors"
  static let formatVersion = "3"
  static let ggufFormatVersion = "gguf-1"
  private static let maximumHeaderBytes = 16 << 20

  struct GGUFHeader: Sendable {
    let name: String
    let metadata: [String: String]
    let payloadBytes: Int
    let payloadOffset: UInt64
    let tokens: [Int32]
    fileprivate let fileIdentity: FileIdentity
    fileprivate let url: URL
  }

  fileprivate struct FileIdentity: Sendable, Equatable {
    let device: Int64
    let inode: UInt64
    let size: Int64
    let seconds: Int64
    let nanoseconds: Int64

    init(_ value: stat) {
      device = Int64(value.st_dev); inode = UInt64(value.st_ino); size = value.st_size
      seconds = Int64(value.st_mtimespec.tv_sec); nanoseconds = Int64(value.st_mtimespec.tv_nsec)
    }
  }

  struct Info: Codable, Sendable, Equatable {
    let name: String
    let bytes: UInt64
    let tokens: Int
    let model: String?
    let createdAt: Double?
  }

  /// `{stateDirectory}/cache-slots`.
  let folder: URL

  init(stateDirectory: URL) {
    folder = stateDirectory.appendingPathComponent("cache-slots", isDirectory: true)
  }

  /// A slot name: 1–64 ASCII letters, digits, `-` and `_`, starting with a letter or digit. It can
  /// never contain a separator, a dot or an encoded character.
  static func validName(_ name: String) -> Bool {
    guard (1...64).contains(name.utf8.count), let first = name.utf8.first else { return false }
    func alphanumeric(_ byte: UInt8) -> Bool { (48...57).contains(byte) || (65...90).contains(byte) || (97...122).contains(byte) }
    return alphanumeric(first) && name.utf8.allSatisfy { alphanumeric($0) || $0 == 45 || $0 == 95 }
  }

  /// The folder, created 0700 when missing. A symbolic link in its place is refused.
  func prepareFolder() throws -> URL {
    var info = stat()
    if lstat(folder.path, &info) == 0 {
      guard info.st_mode & S_IFMT == S_IFDIR else {
        throw EngineAPIFailure.invalid("The engine's cache-slot folder is not a plain folder; remove \(folder.lastPathComponent) and retry.")
      }
    } else {
      try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true,
        attributes: [.posixPermissions: 0o700])
    }
    chmod(folder.path, 0o700)
    return folder.resolvingSymlinksInPath()
  }

  /// The file of a slot, confined to the folder. Anything that is not a valid name, resolves
  /// outside the folder, or is a symbolic link is refused.
  func file(_ name: String) throws -> URL {
    guard Self.validName(name) else {
      throw EngineAPIFailure.invalid("A slot name is 1–64 letters, digits, '-' or '_', starting with a letter or digit.")
    }
    let resolvedFolder = try prepareFolder()
    let file = resolvedFolder.appendingPathComponent(name + "." + Self.fileExtension, isDirectory: false)
    guard file.deletingLastPathComponent().standardizedFileURL.path == resolvedFolder.standardizedFileURL.path else {
      throw EngineAPIFailure.invalid("The slot must stay in the engine's cache-slot folder.")
    }
    var info = stat()
    if lstat(file.path, &info) == 0, info.st_mode & S_IFMT != S_IFREG {
      throw EngineAPIFailure.invalid("The slot \(name) is not a plain file in the engine's folder.")
    }
    return file
  }

  func list() -> [Info] {
    guard let names = try? FileManager.default.contentsOfDirectory(atPath: folder.path) else { return [] }
    return names.sorted().compactMap { entry -> Info? in
      guard entry.hasSuffix("." + Self.fileExtension) else { return nil }
      let name = String(entry.dropLast(Self.fileExtension.count + 1))
      guard Self.validName(name) else { return nil }
      let url = folder.appendingPathComponent(entry)
      var info = stat()
      guard lstat(url.path, &info) == 0, info.st_mode & S_IFMT == S_IFREG else { return nil }
      let metadata = Self.readMetadata(url)
      return Info(name: name, bytes: UInt64(info.st_size), tokens: Int(metadata["orvlet.tokenCount"] ?? "") ?? 0,
        model: metadata["orvlet.modelId"], createdAt: Double(metadata["orvlet.createdAt"] ?? ""))
    }
  }

  func summary() -> PromptCacheStats.Slots {
    let slots = list()
    return .init(count: slots.count, bytes: slots.reduce(0) { $0 + $1.bytes }, maximumCount: Self.maximumCount,
      maximumBytes: Self.maximumTotalBytes)
  }

  /// Writes a cache to a slot: checked against the caps with `estimatedBytes` first, written under
  /// a temporary name, made 0600, checked again and renamed into place.
  func save(name: String, cache: [KVCache], metadata: [String: String], estimatedBytes: UInt64, boundary: NativePromptBoundaryRow? = nil) throws -> Info {
    let target = try file(name)
    let others = list().filter { $0.name != name }
    guard estimatedBytes <= Self.maximumSlotBytes else {
      throw EngineAPIFailure.insufficientStorage("This cache needs about \(estimatedBytes) bytes; a slot holds at most \(Self.maximumSlotBytes).")
    }
    guard others.count < Self.maximumCount else {
      throw EngineAPIFailure.insufficientStorage("There are already \(Self.maximumCount) slots. Erase one first.")
    }
    let used = others.reduce(0) { $0 + $1.bytes }
    guard used + estimatedBytes <= Self.maximumTotalBytes else {
      throw EngineAPIFailure.insufficientStorage("Slots may use at most \(Self.maximumTotalBytes) bytes together; \(used) are used.")
    }
    if let free = try? folder.resourceValues(forKeys: [.volumeAvailableCapacityForImportantUsageKey])
      .volumeAvailableCapacityForImportantUsage, free >= 0, UInt64(free) < estimatedBytes + Self.freeSpaceReserve {
      throw EngineAPIFailure.insufficientStorage("The volume has \(free) bytes free; saving needs about \(estimatedBytes) plus 1 GiB to spare.")
    }
    let temporary = target.deletingLastPathComponent()
      .appendingPathComponent(".tmp-" + UUID().uuidString + "." + Self.fileExtension)
    defer { try? FileManager.default.removeItem(at: temporary) }
    var stored = metadata
    stored["orvlet.format"] = Self.formatVersion
    // The runtime and build that produced these keys and values; restore requires the same one.
    stored[NativePromptCacheRuntime.metadataKey] = NativePromptCacheRuntime.identity
    try savePromptCache(url: temporary, cache: cache, metadata: stored, state: boundary?.snapshotState)
    chmod(temporary.path, 0o600)
    let written = UInt64((try? FileManager.default.attributesOfItem(atPath: temporary.path)[.size] as? NSNumber)?.uint64Value ?? 0)
    guard written <= Self.maximumSlotBytes, used + written <= Self.maximumTotalBytes else {
      throw EngineAPIFailure.insufficientStorage("The saved cache (\(written) bytes) exceeds the slot limits; nothing was kept.")
    }
    guard rename(temporary.path, target.path) == 0 else {
      throw CoreFailure(code: "provider_failure", message: "Could not save the slot: \(String(cString: strerror(errno))).")
    }
    return Info(name: name, bytes: written, tokens: Int(metadata["orvlet.tokenCount"] ?? "") ?? 0,
      model: metadata["orvlet.modelId"], createdAt: Double(metadata["orvlet.createdAt"] ?? ""))
  }

  /// Writes llama.cpp's opaque single-sequence state in a strict one-tensor safetensors envelope.
  /// The extension and slot name remain shared with existing MLX slots; the explicit backend tag
  /// prevents the MLX loader from treating opaque bytes as a key/value tensor tree.
  func saveGGUF(name: String, state: Data, tokens: [Int32], metadata: [String: String]) throws -> Info {
    guard !state.isEmpty, UInt64(state.count) <= Self.maximumSlotBytes,
      (1...32768).contains(tokens.count), Set(metadata.keys).isSubset(of: Self.ggufMetadataKeys) else {
      throw EngineAPIFailure.invalid("The GGUF cache state or its metadata is invalid.")
    }
    let target = try file(name)
    var stored = metadata
    stored["orvlet.backend"] = "gguf"
    stored["orvlet.format"] = Self.ggufFormatVersion
    stored["orvlet.tokenCount"] = String(tokens.count)
    stored["orvlet.tokens"] = tokens.map(String.init).joined(separator: ",")
    stored["orvlet.stateSHA256"] = Self.digest(state)
    guard Self.validGGUFMetadata(stored, tokens: tokens) else {
      throw EngineAPIFailure.invalid("The GGUF cache state metadata exceeds the supported bounds.")
    }
    let header = try Self.ggufTensorHeader(stateBytes: state.count, metadata: stored)
    let (estimated, overflow) = UInt64(state.count).addingReportingOverflow(UInt64(header.count) + 8)
    guard !overflow, estimated <= Self.maximumSlotBytes else {
      throw EngineAPIFailure.insufficientStorage("This cache exceeds the 4 GiB per-slot limit.")
    }
    let others = list().filter { $0.name != name }
    guard others.count < Self.maximumCount else {
      throw EngineAPIFailure.insufficientStorage("There are already \(Self.maximumCount) slots. Erase one first.")
    }
    let used = others.reduce(0) { $0 + $1.bytes }
    guard used + estimated <= Self.maximumTotalBytes else {
      throw EngineAPIFailure.insufficientStorage("Slots may use at most \(Self.maximumTotalBytes) bytes together; \(used) are used.")
    }
    if let free = try? folder.resourceValues(forKeys: [.volumeAvailableCapacityForImportantUsageKey])
      .volumeAvailableCapacityForImportantUsage, free >= 0, UInt64(free) < estimated + Self.freeSpaceReserve {
      throw EngineAPIFailure.insufficientStorage("The volume has \(free) bytes free; saving needs about \(estimated) plus 1 GiB to spare.")
    }
    let temporary = target.deletingLastPathComponent()
      .appendingPathComponent(".tmp-" + UUID().uuidString + "." + Self.fileExtension)
    let descriptor = Darwin.open(temporary.path, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW, mode_t(0o600))
    guard descriptor >= 0 else {
      throw CoreFailure(code: "provider_failure", message: "Could not create a temporary GGUF slot file.")
    }
    _ = NativeColdKVStoragePolicy.applyNoCache(to: descriptor, role: .write, scope: "gguf-slot-write")
    let handle = FileHandle(fileDescriptor: descriptor, closeOnDealloc: true)
    defer { try? handle.close(); try? FileManager.default.removeItem(at: temporary) }
    try handle.write(contentsOf: Self.lengthPrefix(header.count))
    try handle.write(contentsOf: header)
    try handle.write(contentsOf: state)
    try handle.synchronize()
    try handle.close()
    chmod(temporary.path, 0o600)
    let written = UInt64((try? FileManager.default.attributesOfItem(atPath: temporary.path)[.size] as? NSNumber)?.uint64Value ?? 0)
    guard written == estimated, written <= Self.maximumSlotBytes, used + written <= Self.maximumTotalBytes else {
      throw EngineAPIFailure.insufficientStorage("The saved GGUF cache exceeds the slot limits; nothing was kept.")
    }
    guard rename(temporary.path, target.path) == 0 else {
      throw CoreFailure(code: "provider_failure", message: "Could not save the GGUF slot: \(String(cString: strerror(errno))).")
    }
    return Info(name: name, bytes: written, tokens: tokens.count,
      model: stored["orvlet.modelId"], createdAt: Double(stored["orvlet.createdAt"] ?? ""))
  }

  /// Reads and validates the bounded header before the caller reserves memory for its state data.
  func inspectGGUF(_ name: String) throws -> GGUFHeader {
    let url = try existing(name)
    let descriptor = Darwin.open(url.path, O_RDONLY | O_NONBLOCK | O_NOFOLLOW)
    guard descriptor >= 0 else { throw Self.invalidGGUFSlot() }
    let handle = FileHandle(fileDescriptor: descriptor, closeOnDealloc: true)
    defer { try? handle.close() }
    var status = stat()
    guard fstat(descriptor, &status) == 0, status.st_mode & S_IFMT == S_IFREG,
      status.st_size >= 8, UInt64(status.st_size) <= Self.maximumSlotBytes,
      let prefix = try handle.read(upToCount: 8), prefix.count == 8 else { throw Self.invalidGGUFSlot() }
    let length = prefix.enumerated().reduce(UInt64(0)) { $0 | (UInt64($1.element) << (8 * UInt64($1.offset))) }
    guard length > 0, length <= Self.maximumHeaderBytes, length <= UInt64(status.st_size) - 8,
      let header = try handle.read(upToCount: Int(length)), header.count == Int(length),
      let object = try JSONSerialization.jsonObject(with: header) as? [String: Any], object.count == 2,
      let stored = object["__metadata__"] as? [String: String],
      stored.count == Self.ggufMetadataKeys.count, stored.keys.allSatisfy({ $0.hasPrefix("1.") }),
      let tensor = object["gguf_state"] as? [String: Any], tensor.count == 3,
      tensor["dtype"] as? String == "U8",
      let shape = tensor["shape"] as? [Any], shape.count == 1,
      let offsets = tensor["data_offsets"] as? [Any], offsets.count == 2 else { throw Self.invalidGGUFSlot() }
    let payloadLength = UInt64(status.st_size) - 8 - length
    guard let shapeBytes = Self.integer(shape[0], maximum: Self.maximumSlotBytes), shapeBytes == payloadLength,
      Self.integer(offsets[0], maximum: payloadLength) == 0,
      Self.integer(offsets[1], maximum: payloadLength) == payloadLength,
      payloadLength > 0, payloadLength <= UInt64(Int.max) else { throw Self.invalidGGUFSlot() }
    let metadata = Dictionary(uniqueKeysWithValues: stored.filter { $0.key.hasPrefix("1.") }
      .map { (String($0.key.dropFirst(2)), $0.value) })
    let tokens = try Self.ggufTokens(metadata)
    guard Self.validGGUFMetadata(metadata, tokens: tokens) else { throw Self.invalidGGUFSlot() }
    return GGUFHeader(name: name, metadata: metadata, payloadBytes: Int(payloadLength), payloadOffset: 8 + length,
      tokens: tokens, fileIdentity: FileIdentity(status), url: url)
  }

  /// Reads the state only after the caller has admitted its temporary memory. The open file and
  /// path identity are checked before and after the read to reject replacement races.
  func readGGUFState(_ header: GGUFHeader) throws -> Data {
    let descriptor = Darwin.open(header.url.path, O_RDONLY | O_NONBLOCK | O_NOFOLLOW)
    guard descriptor >= 0 else { throw EngineAPIFailure.conflict("The saved GGUF slot changed before restore.") }
    _ = NativeColdKVStoragePolicy.applyNoCache(to: descriptor, role: .read, scope: "gguf-slot-read")
    let handle = FileHandle(fileDescriptor: descriptor, closeOnDealloc: true)
    defer { try? handle.close() }
    var before = stat()
    guard fstat(descriptor, &before) == 0, before.st_mode & S_IFMT == S_IFREG,
      FileIdentity(before) == header.fileIdentity else {
      throw EngineAPIFailure.conflict("The saved GGUF slot changed before restore.")
    }
    try handle.seek(toOffset: header.payloadOffset)
    guard let data = try handle.read(upToCount: header.payloadBytes), data.count == header.payloadBytes else {
      throw Self.invalidGGUFSlot()
    }
    var after = stat(), pathAfter = stat()
    guard fstat(descriptor, &after) == 0, lstat(header.url.path, &pathAfter) == 0,
      FileIdentity(after) == header.fileIdentity, FileIdentity(pathAfter) == header.fileIdentity,
      Self.digest(data) == header.metadata["orvlet.stateSHA256"] else {
      throw EngineAPIFailure.conflict("The saved GGUF slot changed or failed its integrity check. No cache was replaced.")
    }
    return data
  }

  /// The pinned public snapshot format must contain exactly our one raw-row array, never
  /// opaque model continuation state that cannot be copied or charged through this contract.
  static func hasBoundaryState(_ metadata: [String: String]) -> Bool {
    metadata.filter { $0.key.hasPrefix("__mlx_lm_state_") } == [
      "__mlx_lm_state_version": "1", "__mlx_lm_state_count": "1",
      "__mlx_lm_state_0_key": NativePromptBoundaryRow.stateKey.id,
    ]
  }

  /// The slot's file when it exists (404 otherwise).
  func existing(_ name: String) throws -> URL {
    let url = try file(name)
    guard FileManager.default.fileExists(atPath: url.path) else { throw EngineAPIFailure.notFound("There is no slot named \(name).") }
    return url
  }

  func erase(_ name: String) throws {
    let url = try existing(name)
    try FileManager.default.removeItem(at: url)
  }

  /// The safetensors header's user metadata (`1.<key>` as `savePromptCache` writes it), read without
  /// loading any tensor.
  static func readMetadata(_ url: URL) -> [String: String] {
    let descriptor = Darwin.open(url.path, O_RDONLY | O_NONBLOCK | O_NOFOLLOW)
    guard descriptor >= 0 else { return [:] }
    let handle = FileHandle(fileDescriptor: descriptor, closeOnDealloc: true)
    defer { try? handle.close() }
    var status = stat()
    guard fstat(descriptor, &status) == 0, status.st_mode & S_IFMT == S_IFREG,
      status.st_size >= 8, UInt64(status.st_size) <= Self.maximumSlotBytes else { return [:] }
    guard let lengthBytes = try? handle.read(upToCount: 8), lengthBytes.count == 8 else { return [:] }
    let length = lengthBytes.enumerated().reduce(UInt64(0)) { $0 | (UInt64($1.element) << (8 * UInt64($1.offset))) }
    guard length > 0, length <= 16 << 20, length <= UInt64(status.st_size) - 8,
      let header = try? handle.read(upToCount: Int(length)), header.count == Int(length) else { return [:] }
    return userMetadata(header: header)
  }

  /// The same user metadata from a snapshot held in memory (a decrypted sealed snapshot).
  static func readMetadata(data: Data) -> [String: String] {
    guard data.count >= 8, UInt64(data.count) <= Self.maximumSlotBytes else { return [:] }
    let base = data.startIndex
    let length = data[base..<(base + 8)].enumerated().reduce(UInt64(0)) { $0 | (UInt64($1.element) << (8 * UInt64($1.offset))) }
    guard length > 0, length <= 16 << 20, length <= UInt64(data.count) - 8 else { return [:] }
    return userMetadata(header: data.subdata(in: (base + 8)..<(base + 8 + Int(length))))
  }

  private static func userMetadata(header: Data) -> [String: String] {
    guard let object = (try? JSONSerialization.jsonObject(with: header)) as? [String: Any],
      let metadata = object["__metadata__"] as? [String: String] else { return [:] }
    var result: [String: String] = [:]
    for (key, value) in metadata where key.hasPrefix("1.") { result[String(key.dropFirst(2))] = value }
    return result
  }

  private static let ggufMetadataKeys: Set<String> = [
    "orvlet.backend", "orvlet.format", "orvlet.model", "orvlet.modelId", "orvlet.runtimeRevision",
    "orvlet.cacheMode", "orvlet.kvType", "orvlet.partition", "orvlet.contextTokens", "orvlet.batchTokens",
    "orvlet.flashAttention", "orvlet.contextShift", "orvlet.tokenCount", "orvlet.tokens",
    "orvlet.stateSHA256", "orvlet.createdAt",
  ]

  private static func validGGUFMetadata(_ metadata: [String: String], tokens: [Int32]) -> Bool {
    guard Set(metadata.keys) == ggufMetadataKeys,
      metadata["orvlet.backend"] == "gguf", metadata["orvlet.format"] == ggufFormatVersion,
      let model = metadata["orvlet.model"], !model.isEmpty,
      let modelID = metadata["orvlet.modelId"], !modelID.isEmpty,
      let revision = metadata["orvlet.runtimeRevision"], !revision.isEmpty,
      metadata["orvlet.cacheMode"] == "gguf-metal-fresh-kv",
      metadata["orvlet.kvType"] == "fp16",
      let partition = metadata["orvlet.partition"], PromptCachePartition(id: partition) != nil,
      let context = Int(metadata["orvlet.contextTokens"] ?? ""), (128...32768).contains(context),
      let batch = Int(metadata["orvlet.batchTokens"] ?? ""), (512...32768).contains(batch),
      ["auto", "on", "off"].contains(metadata["orvlet.flashAttention"] ?? ""),
      ["true", "false"].contains(metadata["orvlet.contextShift"] ?? ""),
      Int(metadata["orvlet.tokenCount"] ?? "") == tokens.count,
      metadata["orvlet.tokens"] == tokens.map(String.init).joined(separator: ","),
      let digest = metadata["orvlet.stateSHA256"], digest.count == 64,
      digest.utf8.allSatisfy({ (48...57).contains($0) || (97...102).contains($0) }),
      let createdAt = Double(metadata["orvlet.createdAt"] ?? ""), createdAt.isFinite, createdAt >= 0,
      !tokens.isEmpty, tokens.count <= 32768, tokens.count < context else { return false }
    let bytes = metadata.reduce(0) { $0 + $1.key.utf8.count + $1.value.utf8.count }
    return bytes <= 1 << 20
  }

  private static func ggufTokens(_ metadata: [String: String]) throws -> [Int32] {
    guard let raw = metadata["orvlet.tokens"], !raw.isEmpty else { throw invalidGGUFSlot() }
    let parts = raw.split(separator: ",", omittingEmptySubsequences: false)
    guard (1...32768).contains(parts.count) else { throw invalidGGUFSlot() }
    var tokens: [Int32] = []; tokens.reserveCapacity(parts.count)
    for part in parts {
      guard let token = Int32(part), String(token) == part else { throw invalidGGUFSlot() }
      tokens.append(token)
    }
    return tokens
  }

  private static func ggufTensorHeader(stateBytes: Int, metadata: [String: String]) throws -> Data {
    let tagged = Dictionary(uniqueKeysWithValues: metadata.map { ("1." + $0.key, $0.value) })
    let object: [String: Any] = [
      "__metadata__": tagged,
      "gguf_state": ["dtype": "U8", "shape": [stateBytes], "data_offsets": [0, stateBytes]],
    ]
    var data = try JSONSerialization.data(withJSONObject: object, options: [.sortedKeys])
    while data.count % 8 != 0 { data.append(0x20) }
    guard data.count <= maximumHeaderBytes else { throw EngineAPIFailure.invalid("GGUF cache metadata exceeds the header limit.") }
    return data
  }

  private static func lengthPrefix(_ length: Int) -> Data {
    let value = UInt64(length)
    return Data((0..<8).map { UInt8(truncatingIfNeeded: value >> (8 * $0)) })
  }

  private static func digest(_ data: Data) -> String {
    SHA256.hash(data: data).map { String(format: "%02x", $0) }.joined()
  }

  private static func integer(_ value: Any, maximum: UInt64) -> UInt64? {
    guard let number = value as? NSNumber, CFGetTypeID(number) != CFBooleanGetTypeID() else { return nil }
    let value = number.doubleValue
    guard value.isFinite, value >= 0, value <= Double(maximum), value.rounded(.towardZero) == value else { return nil }
    return UInt64(value)
  }

  private static func invalidGGUFSlot() -> EngineAPIFailure {
    .invalid("The saved GGUF slot has an invalid header or state boundary. No cache was replaced.")
  }
}
