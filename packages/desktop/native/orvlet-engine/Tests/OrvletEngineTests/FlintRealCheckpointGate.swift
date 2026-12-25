// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Testing

/// Real-weight Flint tests load a 22 GB checkpoint each. Suites run in parallel by default, so several loading at once
/// oversubscribe memory and the Engine's admission (correctly) refuses; this gate lets one such test run at a time.
actor FlintRealCheckpointGate {
  static let shared = FlintRealCheckpointGate()
  private var busy = false
  private var waiters: [CheckedContinuation<Void, Never>] = []

  func acquire() async {
    if !busy { busy = true; return }
    await withCheckedContinuation { waiters.append($0) }
  }

  func release() {
    if waiters.isEmpty { busy = false } else { waiters.removeFirst().resume() }
  }
}

struct FlintRealCheckpointTrait: TestTrait, TestScoping {
  func provideScope(for test: Test, testCase: Test.Case?, performing function: @Sendable () async throws -> Void) async throws {
    await FlintRealCheckpointGate.shared.acquire()
    do { try await function() } catch { await FlintRealCheckpointGate.shared.release(); throw error }
    await FlintRealCheckpointGate.shared.release()
  }
}

extension Trait where Self == FlintRealCheckpointTrait {
  static var flintCheckpoint: Self { Self() }
}
