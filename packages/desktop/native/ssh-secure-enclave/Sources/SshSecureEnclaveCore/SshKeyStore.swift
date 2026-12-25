// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Darwin
import Foundation

/// One key file: public facts plus the Secure Enclave-wrapped blob (specs/ssh-agent-secure-enclave-v153-row-1155.md,
/// "Keys on disk"). The blob is not the private key and is useless without this Mac's Secure Enclave.
public struct SshKeyRecord: Codable, Equatable, Sendable {
  public let version: Int
  public let id: String
  public let keyProvider: String
  public let publicKey: String
  public let keyData: String
  public let createdAt: String

  public static let idPrefix = "app.orvlet.ssh.secureenclave."

  /// `app.orvlet.ssh.secureenclave.<lowercase uuid>`.
  public static func validId(_ id: String) -> Bool {
    guard id.hasPrefix(idPrefix) else { return false }
    let suffix = String(id.dropFirst(idPrefix.count))
    return suffix.count == 36 && UUID(uuidString: suffix) != nil && suffix == suffix.lowercased()
  }

  public var uuid: String { String(id.dropFirst(Self.idPrefix.count)) }
  public var comment: String { "orvlet-secure-enclave:\(uuid)" }

  public func publicKeyBytes() throws -> Data {
    guard let bytes = Data(base64Encoded: publicKey), bytes.count == 65, bytes.first == 0x04 else { throw SshKeyError.keyInvalid }
    return bytes
  }

  public func keyDataBytes() throws -> Data {
    guard let bytes = Data(base64Encoded: keyData), !bytes.isEmpty, bytes.count <= 16 * 1024 else { throw SshKeyError.keyInvalid }
    return bytes
  }
}

/// The key folder Main names. Only `<uuid>.json` files directly inside it are read or written; a
/// folder or file that is a symbolic link or owned by another user is refused.
public struct SshKeyStore {
  public let directory: URL
  static let maxKeys = 256

  public init(directory: URL) { self.directory = directory }

  private static func owned(_ path: String, directory: Bool) -> Bool {
    var info = stat()
    guard lstat(path, &info) == 0 else { return false }
    let type = info.st_mode & S_IFMT
    guard type == (directory ? S_IFDIR : S_IFREG) else { return false }
    return info.st_uid == getuid()
  }

  /// Creates the folder (0700) when absent; refuses one that is not a plain folder of this user.
  public func prepare() throws {
    var info = stat()
    if lstat(directory.path, &info) != 0 {
      do {
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
      } catch { throw SshKeyError.ioFailed }
    }
    guard Self.owned(directory.path, directory: true) else { throw SshKeyError.ioFailed }
    guard chmod(directory.path, 0o700) == 0 else { throw SshKeyError.ioFailed }
  }

  func fileURL(for id: String) -> URL {
    directory.appendingPathComponent("\(String(id.dropFirst(SshKeyRecord.idPrefix.count))).json")
  }

  /// Every readable key file, sorted by id. A missing folder means no keys; unreadable files are skipped.
  public func list() throws -> [SshKeyRecord] {
    var info = stat()
    if lstat(directory.path, &info) != 0 { return [] }
    guard Self.owned(directory.path, directory: true) else { throw SshKeyError.ioFailed }
    let names: [String]
    do { names = try FileManager.default.contentsOfDirectory(atPath: directory.path) } catch { throw SshKeyError.ioFailed }
    var records: [SshKeyRecord] = []
    for name in names.sorted() where name.hasSuffix(".json") {
      if records.count >= Self.maxKeys { break }
      let id = SshKeyRecord.idPrefix + String(name.dropLast(5))
      if let record = try? read(id: id) { records.append(record) }
    }
    return records.sorted { $0.id < $1.id }
  }

  public func read(id: String) throws -> SshKeyRecord {
    guard SshKeyRecord.validId(id) else { throw SshKeyError.invalidRequest }
    let url = fileURL(for: id)
    var info = stat()
    guard lstat(url.path, &info) == 0 else { throw SshKeyError.keyMissing }
    guard Self.owned(url.path, directory: false), info.st_size <= 64 * 1024 else { throw SshKeyError.keyInvalid }
    guard let data = FileManager.default.contents(atPath: url.path),
      let record = try? JSONDecoder().decode(SshKeyRecord.self, from: data),
      record.version == 1, record.id == id else { throw SshKeyError.keyInvalid }
    _ = try record.publicKeyBytes()
    _ = try record.keyDataBytes()
    return record
  }

  /// Writes a new key file atomically with mode 0600; never replaces an existing one.
  public func write(_ record: SshKeyRecord) throws {
    try prepare()
    let url = fileURL(for: record.id)
    guard !FileManager.default.fileExists(atPath: url.path) else { throw SshKeyError.ioFailed }
    let encoder = JSONEncoder()
    encoder.outputFormatting = [.sortedKeys]
    guard let data = try? encoder.encode(record) else { throw SshKeyError.ioFailed }
    let temporary = directory.appendingPathComponent(".\(record.uuid).\(getpid()).tmp")
    let fd = open(temporary.path, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW, 0o600)
    guard fd >= 0 else { throw SshKeyError.ioFailed }
    let written = data.withUnsafeBytes { Darwin.write(fd, $0.baseAddress, data.count) }
    let synced = fsync(fd) == 0
    close(fd)
    guard written == data.count, synced, rename(temporary.path, url.path) == 0 else {
      unlink(temporary.path)
      throw SshKeyError.ioFailed
    }
  }
}
