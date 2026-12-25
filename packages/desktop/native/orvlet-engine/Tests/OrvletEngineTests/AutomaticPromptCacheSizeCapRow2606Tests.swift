// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import Testing
@testable import OrvletEngine

/// Row 2606: the on-disk prompt cache honours a user size cap and reports what it uses.
@Suite(.serialized) struct AutomaticPromptCacheSizeCapRow2606Tests {
  private func identity(_ key: String) -> AutomaticPromptCacheIdentity {
    AutomaticPromptCacheIdentity(partition: PromptCachePartition(key: "cap-\(key)", salt: nil), cacheKey: key, role: .main)
  }

  private func withStore(cap: UInt64, _ body: (AutomaticPromptCacheStore) throws -> Void) throws {
    let state = FileManager.default.temporaryDirectory.appendingPathComponent("orvlet-cap-\(UUID().uuidString)", isDirectory: true)
    defer { try? FileManager.default.removeItem(at: state) }
    try FileManager.default.createDirectory(at: state, withIntermediateDirectories: true)
    try body(AutomaticPromptCacheStore(stateDirectory: state, maximumTotalBytes: cap))
  }

  @Test func oldestSnapshotsGoWhenTheCapWouldBePassed() throws {
    try withStore(cap: 6) { store in
      for index in 0..<4 {
        let data = Data(repeating: UInt8(index), count: 2)
        try store.save(identity("k\(index)"), estimatedBytes: 2) { try data.write(to: $0) }
        Thread.sleep(forTimeInterval: 0.02)
      }
      let usage = try store.diskUsage()
      #expect(usage.bytes <= 6)
      #expect(usage.files == 3)
      #expect(try store.existing(identity("k0")) == nil, "the oldest snapshot was trimmed")
      #expect(try store.existing(identity("k3")) != nil)
      #expect(store.totalByteLimit == 6)
    }
  }

  @Test func aSnapshotLargerThanTheCapIsRefusedAndTheCapNeverExceedsTheEngineMaximum() throws {
    try withStore(cap: 4) { store in
      var called = false
      #expect(throws: (any Error).self) {
        try store.save(identity("big"), estimatedBytes: 5) { _ in called = true }
      }
      #expect(!called)
    }
    try withStore(cap: UInt64.max) { store in
      #expect(store.totalByteLimit == AutomaticPromptCacheStore.maximumTotalBytes)
    }
  }
}
