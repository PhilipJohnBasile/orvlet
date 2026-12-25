// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Darwin
import Foundation

/// A per-name lock file shared by every Orvlet process on this Mac (specs/model-download-locks.md). The lock is an
/// advisory `flock` on a file under the models folder's `.orvlet-locks` directory: a second holder of the same name
/// waits (polling, never blocking a thread), and the kernel drops the lock when its holder exits or is killed, so a
/// killed first run never leaves a stale lock.
struct NamedFileLock: Sendable {
  let descriptor: Int32
  let path: String

  static func directory(under models: URL) -> URL { models.appendingPathComponent(".orvlet-locks", isDirectory: true) }

  /// Waits until the lock for `name` is free and takes it. Cancellation stops the wait. `timeout` nil waits indefinitely.
  static func acquire(name: String, in directory: URL, timeout: TimeInterval? = nil, poll: TimeInterval = 0.1) async throws -> NamedFileLock {
    guard HubModelFiles.safeComponent(name) else { throw CoreFailure(code: "invalid_input", message: "\(name) is not a valid lock name.") }
    try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
    let path = directory.appendingPathComponent("\(name).lock").path
    let fd = open(path, O_CREAT | O_RDWR | O_CLOEXEC, 0o600)
    guard fd >= 0 else { throw CoreFailure(code: "io", message: "Orvlet could not open the lock for \(name): \(String(cString: strerror(errno))).") }
    let deadline = timeout.map { Date().addingTimeInterval($0) }
    while flock(fd, LOCK_EX | LOCK_NB) != 0 {
      guard errno == EWOULDBLOCK || errno == EINTR else {
        close(fd)
        throw CoreFailure(code: "io", message: "Orvlet could not lock \(name): \(String(cString: strerror(errno))).")
      }
      if let deadline, Date() >= deadline { close(fd); throw CoreFailure(code: "busy", message: "\(name) is being handled by another Orvlet window.") }
      do { try Task.checkCancellation(); try await Task.sleep(nanoseconds: UInt64(poll * 1_000_000_000)) } catch { close(fd); throw error }
    }
    return NamedFileLock(descriptor: fd, path: path)
  }

  func release() {
    flock(descriptor, LOCK_UN)
    close(descriptor)
  }

  /// Runs `body` while holding the lock.
  static func withLock<T>(name: String, in directory: URL, timeout: TimeInterval? = nil, _ body: () async throws -> T) async throws -> T {
    let lock = try await acquire(name: name, in: directory, timeout: timeout)
    defer { lock.release() }
    return try await body()
  }
}
