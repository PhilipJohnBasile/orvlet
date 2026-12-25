// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Pure-CPU Swift unit tests (zero Metal/GPU execution) for row 3381
// cache-safety contracts, mirroring the shared TypeScript reference
// in `packages/shared/src/wave-a3/long-context-wal-and-cache-safety.ts`.

import Foundation
import Testing
@testable import OrvletEngine

@Suite(.serialized)
struct CacheSafetyRow3381Tests {

  @Test func fullSequenceLengthRequiresAgreementAcrossMembers() throws {
    let members = [
      CacheMember3381(kind: .kvCache, rank: 4, length: 128, absoluteOffset: 128),
      CacheMember3381(kind: .batchKVCache, rank: 4, length: 128, absoluteOffset: nil),
      CacheMember3381(kind: .rotatingKVCache, rank: 4, length: 32, absoluteOffset: 128),
    ]
    #expect(try cachedSequenceLength3381(members: members, previousLength: 100) == 128)
    #expect(throws: CoreFailure.self) {
      _ = try cachedSequenceLength3381(members: members, previousLength: 129)
    }
    #expect(throws: CoreFailure.self) {
      _ = try cachedSequenceLength3381(members: [
        CacheMember3381(kind: .kvCache, rank: 4, length: 128, absoluteOffset: 64),
      ])
    }
    #expect(throws: CoreFailure.self) {
      _ = try cachedSequenceLength3381(members: [
        CacheMember3381(kind: .kvCache, rank: 4, length: 128, absoluteOffset: nil),
        CacheMember3381(kind: .kvCache, rank: 4, length: 64, absoluteOffset: nil),
      ])
    }
  }

  @Test func boundarySnapshotSkipsOnlyRankFourFullCachesWithDurableDeltas() throws {
    let members = [
      CacheMember3381(kind: .kvCache, rank: 4, length: 128, absoluteOffset: nil),
      CacheMember3381(kind: .batchKVCache, rank: 4, length: 128, absoluteOffset: nil),
    ]
    let skipped = try boundarySnapshot3381(members: members, durableDeltas: true, snapshotBytes: 1000, deltaBytes: 200)
    #expect(skipped.skip)
    #expect(skipped.writtenBytes == 200)
    #expect(skipped.avoidedBytes == 1000)
    let notSkipped = try boundarySnapshot3381(members: members, durableDeltas: false, snapshotBytes: 1000, deltaBytes: 200)
    #expect(!notSkipped.skip && notSkipped.writtenBytes == 1200)
    let rotating = try boundarySnapshot3381(
      members: [CacheMember3381(kind: .rotatingKVCache, rank: 4, length: 32, absoluteOffset: 128)],
      durableDeltas: true, snapshotBytes: 1000, deltaBytes: 200)
    #expect(!rotating.skip)
  }

  @Test func engramReadAheadCollectsSortedUniqueRows() throws {
    #expect(try engramReadAhead3381(verifyRows: [[3, 1], [2, 3], [9]], start: 0, count: 2) == [1, 2, 3])
    #expect(try engramReadAhead3381(verifyRows: [[3, 1], [2, 3], [9]], start: 2, count: 1) == [9])
    #expect(throws: CoreFailure.self) {
      _ = try engramReadAhead3381(verifyRows: [[1]], start: 0, count: 2)
    }
    #expect(throws: CoreFailure.self) {
      _ = try engramReadAhead3381(verifyRows: [[-1]], start: 0, count: 1)
    }
  }
}
