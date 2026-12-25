// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import Security

/// The engine's bearer token (row 2284, specs/orvlet-engine-server-hardening.md): one current value, kept in a
/// `0600` file in the engine's state folder, compared in constant time and never logged. Rotation replaces the
/// value and the file at once, so the old token stops working without restarting anything; everything inside
/// the engine that calls the server (LAN sharing, API keys) reads the current value.
final class EngineAccessToken: @unchecked Sendable {
  static let fileName = "access-key"
  private let lock = NSLock()
  private var value: String
  let fileURL: URL?
  /// The running engine's token (one engine per process); the control channel rotates it.
  nonisolated(unsafe) static var active: EngineAccessToken?
  /// Gets every new token registered for redaction, so it can never reach a log line.
  var log: EngineLog?

  /// `directory` is the engine's state folder; nil keeps the token in memory only.
  init(initial: String, directory: URL?) throws {
    guard LocalAPIKeyStore.valid(initial) else { throw LocalModelServer.Failure.invalidAccessToken }
    value = initial
    fileURL = directory?.appendingPathComponent(Self.fileName)
    try persist()
  }

  var current: String { lock.withLock { value } }

  /// Whether `supplied` is the current token: every byte of a fixed width is compared, so neither the length nor
  /// the position of a mismatch changes the time taken.
  func matches(_ supplied: String) -> Bool {
    let expected = Array(current.utf8)
    let given = Array(supplied.utf8)
    var difference = UInt8(expected.count == given.count ? 0 : 1)
    for index in 0..<max(expected.count, 128) {
      let left = index < expected.count ? expected[index] : 0
      let right = index < given.count ? given[index] : 0
      difference |= left ^ right
    }
    return difference == 0 && given.count <= 128
  }

  /// A new random token (256 bits, hex). The old one is invalid from the moment this returns.
  func rotate() throws -> String {
    var bytes = [UInt8](repeating: 0, count: 32)
    guard SecRandomCopyBytes(kSecRandomDefault, bytes.count, &bytes) == errSecSuccess else {
      throw CoreFailure(code: "internal_error", message: "The system could not produce a random key.")
    }
    let next = bytes.map { String(format: "%02x", $0) }.joined()
    let previous = lock.withLock { () -> String in
      let old = value
      value = next
      return old
    }
    do { try persist() } catch {
      lock.withLock { value = previous }
      throw error
    }
    log?.redact(next)
    return next
  }

  /// Writes the token to its file: created owner-only, replaced atomically, never world-readable.
  private func persist() throws {
    guard let fileURL else { return }
    try FileManager.default.createDirectory(at: fileURL.deletingLastPathComponent(), withIntermediateDirectories: true,
      attributes: [.posixPermissions: 0o700])
    let temporary = fileURL.deletingLastPathComponent().appendingPathComponent(".\(Self.fileName).\(UUID().uuidString).tmp")
    guard FileManager.default.createFile(atPath: temporary.path, contents: Data(current.utf8), attributes: [.posixPermissions: 0o600]) else {
      throw CoreFailure(code: "internal_error", message: "The engine key file could not be written.")
    }
    _ = chmod(temporary.path, 0o600)
    if rename(temporary.path, fileURL.path) != 0 {
      try? FileManager.default.removeItem(at: temporary)
      throw CoreFailure(code: "internal_error", message: "The engine key file could not be replaced.")
    }
  }
}
