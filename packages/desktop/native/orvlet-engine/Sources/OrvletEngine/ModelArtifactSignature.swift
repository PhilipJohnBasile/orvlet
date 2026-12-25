// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
import CryptoKit
import Darwin
import Foundation

/// Open Ed25519 format, independent of the model loader (specs/model-artifact-signatures.md).
enum ModelArtifactSignature {
  static let filename = ".orvlet-signature.json"
  static let domain = Data("orvlet.model-artifacts.v1\n".utf8)
  static let maximumBytes = 256 * 1024
  struct File: Codable, Equatable, Sendable { let path: String; let size: UInt64; let sha256: String }
  struct Manifest: Sendable { let publisher: String; let entrypoint: String; let files: [File] }
  struct Identity: Equatable, Sendable {
    let device: Int32; let inode: UInt64; let size: Int64; let modified: Int; let modifiedNS: Int; let changed: Int; let changedNS: Int
    init(_ s: stat) { device = s.st_dev; inode = s.st_ino; size = s.st_size; modified = s.st_mtimespec.tv_sec; modifiedNS = s.st_mtimespec.tv_nsec; changed = s.st_ctimespec.tv_sec; changedNS = s.st_ctimespec.tv_nsec }
  }
  struct Receipt: Sendable {
    let root: URL; let sidecar: URL; let envelope: Data; let publisher: String; let fingerprint: String; let publicKey: String
    let files: [String: Identity]
  }
  static func invalid(_ text: String) -> CoreFailure { .init(code: "model_signature", message: text) }
  static func hex(_ data: some Sequence<UInt8>) -> String { data.map { String(format: "%02x", $0) }.joined() }
  static func canonical(_ object: Any) throws -> Data { try JSONSerialization.data(withJSONObject: object, options: [.sortedKeys, .withoutEscapingSlashes]) }
  static func safePath(_ path: String) -> Bool {
    !path.isEmpty && path.utf8.count <= 1024 && path.utf8.allSatisfy { (32...126).contains($0) && $0 != 92 && $0 != 58 }
      && !path.hasPrefix("/") && path.split(separator: "/", omittingEmptySubsequences: false).allSatisfy { !$0.isEmpty && $0 != "." && $0 != ".." }
  }
  static func paths(_ location: URL) -> (root: URL, sidecar: URL, entrypoint: String) {
    var metadata = stat()
    let exists = stat(location.path, &metadata) == 0
    let regularFile = exists && metadata.st_mode & S_IFMT == S_IFREG
    // A `.base` directory bundle is signed as one unit without modifying it: the sidecar sits
    // beside the bundle, the bundle name is the entrypoint and manifest paths are prefixed by it.
    if location.pathExtension.lowercased() == "base", exists, metadata.st_mode & S_IFMT == S_IFDIR {
      let name = location.lastPathComponent
      let root = location.deletingLastPathComponent()
      return (root, root.appendingPathComponent(name + filename), name)
    }
    if location.pathExtension.lowercased() == "gguf" || regularFile {
      let split = GGUFArtifactSet.splitName(location.lastPathComponent)
      let name = split?.filename(1) ?? location.lastPathComponent
      let root = location.deletingLastPathComponent()
      return (root, root.appendingPathComponent(name + filename), name)
    }
    return (location, location.appendingPathComponent(filename), ".")
  }
  static func present(_ location: URL) throws -> Bool {
    var s = stat()
    if lstat(paths(location).sidecar.path, &s) == 0 { return true }
    guard errno == ENOENT else { throw invalid("The model signature cannot be inspected.") }
    return false
  }
  static func versionOne(_ value: Any?) -> Bool {
    guard let number = value as? NSNumber, CFGetTypeID(number) != CFBooleanGetTypeID() else { return false }
    return number.doubleValue == 1
  }
  static func identity(_ url: URL) throws -> Identity {
    var s = stat()
    guard lstat(url.path, &s) == 0, s.st_mode & S_IFMT == S_IFREG else { throw invalid("A signed model contains a missing file, symbolic link or nonregular artifact: \(url.lastPathComponent).") }
    return Identity(s)
  }
  /// Every path component is opened relative to an anchored directory, without following links.
  static func openFile(root: URL, path: String) throws -> Int32 {
    guard safePath(path) else { throw invalid("The manifest contains an unsafe artifact path.") }
    var directory = open(root.path, O_RDONLY | O_DIRECTORY | O_CLOEXEC | O_NOFOLLOW)
    guard directory >= 0 else { throw invalid("The signed model root is unavailable or is a symbolic link.") }
    defer { close(directory) }
    let parts = path.split(separator: "/").map(String.init)
    for part in parts.dropLast() {
      let next = openat(directory, part, O_RDONLY | O_DIRECTORY | O_CLOEXEC | O_NOFOLLOW)
      guard next >= 0 else { throw invalid("A signed artifact directory is unavailable or is a symbolic link.") }
      close(directory); directory = next
    }
    let fd = openat(directory, parts.last!, O_RDONLY | O_CLOEXEC | O_NOFOLLOW)
    guard fd >= 0 else { throw invalid("A signed artifact cannot be opened without following a symbolic link.") }
    var s = stat()
    guard fstat(fd, &s) == 0, s.st_mode & S_IFMT == S_IFREG else { close(fd); throw invalid("A signed artifact is not a regular file.") }
    return fd
  }
  static func readEnvelope(root: URL, sidecar: URL) throws -> Data {
    let fd = try openFile(root: root, path: sidecar.lastPathComponent)
    let handle = FileHandle(fileDescriptor: fd, closeOnDealloc: true); defer { try? handle.close() }
    let bytes = try handle.read(upToCount: maximumBytes + 1) ?? Data()
    guard bytes.count <= maximumBytes else { throw invalid("The model signature exceeds 256 KiB.") }
    return bytes
  }
  static func decode(_ envelope: Data, entrypoint: String) throws -> (Manifest, String, String) {
    var raw = envelope; if raw.last == 10 { raw.removeLast() }
    guard let object = try JSONSerialization.jsonObject(with: raw) as? [String: Any],
      Set(object.keys) == ["version", "algorithm", "publicKey", "signature", "payload"],
      try canonical(object) == raw, versionOne(object["version"]), object["algorithm"] as? String == "Ed25519",
      let publicText = object["publicKey"] as? String, let key = Data(base64Encoded: publicText), key.count == 32, key.base64EncodedString() == publicText,
      let signatureText = object["signature"] as? String, let signature = Data(base64Encoded: signatureText), signature.count == 64, signature.base64EncodedString() == signatureText,
      let payloadText = object["payload"] as? String, let payload = Data(base64Encoded: payloadText), payload.base64EncodedString() == payloadText,
      let publicKey = try? Curve25519.Signing.PublicKey(rawRepresentation: key),
      publicKey.isValidSignature(signature, for: domain + payload) else { throw invalid("The Ed25519 model signature is malformed or invalid.") }
    guard let body = try JSONSerialization.jsonObject(with: payload) as? [String: Any],
      Set(body.keys) == ["version", "publisher", "entrypoint", "files"], try canonical(body) == payload,
      versionOne(body["version"]), body["entrypoint"] as? String == entrypoint,
      let publisher = body["publisher"] as? String, (1...256).contains(publisher.utf8.count),
      publisher.utf8.allSatisfy({ (32...126).contains($0) }), !publisher.trimmingCharacters(in: .whitespaces).isEmpty,
      let rows = body["files"] as? [[String: Any]], (1...512).contains(rows.count) else { throw invalid("The signed model manifest is malformed or names another entrypoint.") }
    var files: [File] = []
    for row in rows {
      guard Set(row.keys) == ["path", "size", "sha256"], let path = row["path"] as? String, safePath(path),
        let size = row["size"] as? NSNumber, CFGetTypeID(size) != CFBooleanGetTypeID(), size.doubleValue >= 0,
        size.doubleValue <= 9_007_199_254_740_991, size.doubleValue.rounded() == size.doubleValue,
        let digest = row["sha256"] as? String, digest.count == 64, digest.allSatisfy({ "0123456789abcdef".contains($0) }) else { throw invalid("The manifest contains an invalid file record.") }
      files.append(File(path: path, size: size.uint64Value, sha256: digest))
    }
    guard files.map(\.path) == files.map(\.path).sorted(), Set(files.map(\.path)).count == files.count else { throw invalid("Manifest paths must be distinct and sorted.") }
    return (Manifest(publisher: publisher, entrypoint: entrypoint, files: files), hex(SHA256.hash(data: key)), publicText)
  }
  static func inventory(root: URL, entrypoint: String) throws -> [String: Identity] {
    if entrypoint != "." {
      var bundleMetadata = stat()
      if entrypoint.lowercased().hasSuffix(".base"),
        lstat(root.appendingPathComponent(entrypoint).path, &bundleMetadata) == 0,
        bundleMetadata.st_mode & S_IFMT == S_IFDIR {
        return try directoryInventory(root: root, base: entrypoint)
      }
      let split = GGUFArtifactSet.splitName(entrypoint)
      guard split == nil || ((1...256).contains(split!.count) && split!.number == 1) else { throw invalid("Invalid signed GGUF shard set.") }
      let names = split.map { split in (1...split.count).map { split.filename($0) } } ?? [entrypoint]
      return try Dictionary(uniqueKeysWithValues: names.map { ($0, try identity(root.appendingPathComponent($0))) })
    }
    return try directoryInventory(root: root, base: "")
  }
  /// Every regular file under `root/base` (or `root` when `base` is empty), keyed by its
  /// root-relative path. The walked directory itself must be a real directory, not a link.
  static func directoryInventory(root: URL, base: String) throws -> [String: Identity] {
    var rootMetadata = stat()
    let baseURL = base.isEmpty ? root : root.appendingPathComponent(base)
    guard lstat(baseURL.path, &rootMetadata) == 0, rootMetadata.st_mode & S_IFMT == S_IFDIR else { throw invalid("The signed model root must be a real directory.") }
    var result: [String: Identity] = [:]
    var visited = 0
    func walk(_ prefix: String, depth: Int) throws {
      guard depth <= 32, visited <= 4096 else { throw invalid("The signed model directory tree exceeds its bounded inventory.") }
      let directory = prefix.isEmpty ? root : root.appendingPathComponent(prefix)
      for name in try FileManager.default.contentsOfDirectory(atPath: directory.path) {
        let path = prefix.isEmpty ? name : prefix + "/" + name
        if prefix == base && [".orvlet-model.json", ".DS_Store", ".git"].contains(name) { continue }
        if prefix == base && base.isEmpty && name == filename { continue }
        visited += 1
        guard safePath(path) else { throw invalid("The signed model contains an unsafe path.") }
        let url = root.appendingPathComponent(path)
        var s = stat(); guard lstat(url.path, &s) == 0 else { throw invalid("An artifact changed during inventory.") }
        if s.st_mode & S_IFMT == S_IFDIR { try walk(path, depth: depth + 1); continue }
        guard result.count < 512 else { throw invalid("The signed model has more than 512 artifacts.") }
        result[path] = try identity(url)
      }
    }
    try walk(base, depth: 0)
    return result
  }
  static func unchanged(_ receipt: Receipt, entrypoint: String) throws -> Bool {
    try readEnvelope(root: receipt.root, sidecar: receipt.sidecar) == receipt.envelope && inventory(root: receipt.root, entrypoint: entrypoint) == receipt.files
  }
  static func verify(_ location: URL, onFile: (@Sendable (String) -> Void)? = nil) async throws -> Receipt? {
    guard try present(location) else { return nil }
    let (root, sidecar, entrypoint) = paths(location)
    let envelope = try readEnvelope(root: root, sidecar: sidecar)
    let (manifest, fingerprint, publicKey) = try decode(envelope, entrypoint: entrypoint)
    let files = try inventory(root: root, entrypoint: entrypoint)
    guard Set(files.keys) == Set(manifest.files.map(\.path)) else { throw invalid("The signature does not cover exactly the model's artifact set.") }
    for file in manifest.files {
      try Task.checkCancellation()
      let fd = try openFile(root: root, path: file.path)
      let handle = FileHandle(fileDescriptor: fd, closeOnDealloc: true)
      defer { try? handle.close() }
      var before = stat(); guard fstat(fd, &before) == 0, Identity(before) == files[file.path], UInt64(before.st_size) == file.size else { throw invalid("A signed model file changed before verification.") }
      var hash = SHA256()
      while let chunk = try handle.read(upToCount: 4 << 20), !chunk.isEmpty {
        try Task.checkCancellation(); hash.update(data: chunk); await Task.yield()
      }
      var after = stat()
      guard fstat(fd, &after) == 0, Identity(after) == Identity(before), hex(hash.finalize()) == file.sha256 else { throw invalid("Model artifact \(file.path) changed or does not match its signed SHA-256.") }
      onFile?(file.path)
    }
    try Task.checkCancellation()
    let receipt = Receipt(root: root, sidecar: sidecar, envelope: envelope, publisher: manifest.publisher, fingerprint: fingerprint, publicKey: publicKey, files: files)
    guard try unchanged(receipt, entrypoint: entrypoint) else { throw invalid("The signed model changed during verification. Verify it again.") }
    return receipt
  }
}
