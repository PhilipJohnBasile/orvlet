// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import Testing
@testable import OrvletEngine

/// Per-model locks shared between Orvlet processes (specs/model-download-locks.md). The "other window" is a real second
/// process holding the same lock file.
@Suite(.serialized) struct NamedFileLockRow2253Tests {
  static func directory() -> URL { FileManager.default.temporaryDirectory.appendingPathComponent("locks-\(UUID().uuidString)", isDirectory: true) }

  /// A separate process that takes the lock, prints READY, then holds it for `seconds`.
  static func holder(_ path: String, seconds: Double) throws -> Process {
    let process = Process()
    process.executableURL = URL(fileURLWithPath: "/usr/bin/python3")
    process.arguments = ["-c", "import fcntl,sys,time,os\nfd=os.open(sys.argv[1],os.O_CREAT|os.O_RDWR)\nfcntl.flock(fd,fcntl.LOCK_EX)\nprint('READY',flush=True)\ntime.sleep(float(sys.argv[2]))", path, String(seconds)]
    let pipe = Pipe()
    process.standardOutput = pipe
    try process.run()
    _ = pipe.fileHandleForReading.availableData  // READY
    return process
  }

  @Test func aSecondHolderWaitsForTheFirstProcessAndThenProceeds() async throws {
    let dir = Self.directory()
    try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: dir) }
    let other = try Self.holder(dir.appendingPathComponent("flint.lock").path, seconds: 1.5)
    defer { other.terminate() }
    let started = Date()
    let lock = try await NamedFileLock.acquire(name: "flint", in: dir)
    let waited = Date().timeIntervalSince(started)
    lock.release()
    #expect(waited >= 1.0 && waited < 5, "waited \(waited) s")
  }

  @Test func aKilledHolderReleasesTheLock() async throws {
    let dir = Self.directory()
    try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: dir) }
    let other = try Self.holder(dir.appendingPathComponent("flint.lock").path, seconds: 60)
    await #expect(throws: CoreFailure.self) { _ = try await NamedFileLock.acquire(name: "flint", in: dir, timeout: 0.4) }
    kill(other.processIdentifier, SIGKILL)
    other.waitUntilExit()
    let lock = try await NamedFileLock.acquire(name: "flint", in: dir, timeout: 3)
    lock.release()
  }

  @Test func differentNamesDoNotBlockEachOtherAndUnsafeNamesAreRefused() async throws {
    let dir = Self.directory()
    defer { try? FileManager.default.removeItem(at: dir) }
    let a = try await NamedFileLock.acquire(name: "model-a", in: dir)
    let b = try await NamedFileLock.acquire(name: "model-b", in: dir, timeout: 0.5)
    a.release(); b.release()
    await #expect(throws: CoreFailure.self) { _ = try await NamedFileLock.acquire(name: "../escape", in: dir) }
  }

  @Test func twoDownloadRunsOfTheSameFolderNeverRunTogether() async throws {
    let dir = Self.directory()
    defer { try? FileManager.default.removeItem(at: dir) }
    actor Probe { var active = 0; var peak = 0; func enter() { active += 1; peak = max(peak, active) }; func leave() { active -= 1 } }
    let probe = Probe()
    await withTaskGroup(of: Void.self) { group in
      for _ in 0..<4 {
        group.addTask {
          _ = try? await NamedFileLock.withLock(name: "RecursiveSI--flint-int4", in: dir) {
            await probe.enter(); try await Task.sleep(nanoseconds: 80_000_000); await probe.leave()
          }
        }
      }
    }
    #expect(await probe.peak == 1)
  }
}
