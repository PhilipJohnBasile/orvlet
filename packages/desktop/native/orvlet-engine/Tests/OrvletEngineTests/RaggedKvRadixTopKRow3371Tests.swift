// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Pure-CPU Swift unit tests (zero Metal/GPU execution) for row 3371
// ragged per-row speculative KV tail rollback and the three-pass
// radix-histogram Float32 top-k, mirroring the shared TypeScript
// reference tests in `council-r4-seat1-wave-a4a.test.ts`.

import Foundation
import Testing
@testable import OrvletEngine

@Suite(.serialized)
struct RaggedKvRadixTopKRow3371Tests {

  @Test func raggedKvSettlingIsAtomicRowSpecificAndEpochScoped() throws {
    var batch = try RaggedKvBatch(rows: ["left": 100, "right": 20, "idle": 9])
    let first = try batch.begin(lengths: ["left": 8, "right": 6])
    #expect(first.writes == ["left": 100, "right": 20])
    let before = batch.snapshot()
    #expect(throws: CoreFailure.self) { _ = try batch.begin(lengths: ["left": 1]) }
    #expect(throws: CoreFailure.self) {
      try batch.settle(epoch: first.epoch, accepted: ["left": 2, "right": 7])
    }
    #expect(batch.snapshot() == before)
    try batch.settle(epoch: first.epoch, accepted: ["left": 0, "right": 6])
    #expect(batch.snapshot() == [
      "left": RaggedKvRowSnapshot(logicalEnd: 100, writtenEnd: 108, rollbackOffset: 8),
      "right": RaggedKvRowSnapshot(logicalEnd: 26, writtenEnd: 26, rollbackOffset: 0),
      "idle": RaggedKvRowSnapshot(logicalEnd: 9, writtenEnd: 9, rollbackOffset: 0),
    ])
    let second = try batch.begin(lengths: ["left": 1])
    #expect(second.writes["left"] == 100)
    #expect(throws: CoreFailure.self) {
      try batch.settle(epoch: first.epoch, accepted: ["left": 1])
    }
    try batch.settle(epoch: second.epoch, accepted: ["left": 1])
    #expect(batch.snapshot()["left"]?.rollbackOffset == 7)
    #expect(throws: CoreFailure.self) { _ = try batch.begin(lengths: ["right": 9]) }
  }

  @Test func raggedKvRejectsEmptyUnknownAndIncompleteInputs() throws {
    #expect(throws: CoreFailure.self) { _ = try RaggedKvBatch(rows: [:]) }
    #expect(throws: CoreFailure.self) { _ = try RaggedKvBatch(rows: ["": 1]) }
    #expect(throws: CoreFailure.self) { _ = try RaggedKvBatch(rows: ["row": -1]) }
    var batch = try RaggedKvBatch(rows: ["row": 4])
    #expect(throws: CoreFailure.self) { _ = try batch.begin(lengths: [:]) }
    #expect(throws: CoreFailure.self) { _ = try batch.begin(lengths: ["missing": 1]) }
    #expect(throws: CoreFailure.self) { _ = try batch.begin(lengths: ["row": 0]) }
    let draft = try batch.begin(lengths: ["row": 2])
    #expect(throws: CoreFailure.self) {
      try batch.settle(epoch: draft.epoch, accepted: [:])
    }
    #expect(batch.snapshot()["row"] == RaggedKvRowSnapshot(logicalEnd: 4, writtenEnd: 4, rollbackOffset: 0))
  }

  @Test func radixTopKMatchesStableFloat32SortingAcrossTiesSignsAndRanges() throws {
    var seed: UInt32 = 7621
    var bits = [UInt32](repeating: 0, count: 12_000)
    for index in bits.indices {
      seed = seed &* 1_664_525 &+ 1_013_904_223
      bits[index] = (seed & 0x7f800000) == 0x7f800000 ? 0 : seed
    }
    bits.replaceSubrange(0..<8, with: [0x80000000, 0, 0x80000001, 1, 0x7f7fffff, 0xff7fffff, 0x7f7fffff, 0])
    // Mirror the TS fixture: the score array starts at byte offset 4,
    // i.e. at the second generated word.
    let scores = bits.dropFirst().map { Float(bitPattern: $0) }
    let reference = scores.enumerated()
      .sorted { $0.element > $1.element || ($0.element == $1.element && $0.offset < $1.offset) }
      .map { UInt32($0.offset) }
    for k in [0, 1, 4, 1024, 6000, scores.count] {
      #expect(try radixFloat32TopK(scores: scores, k: k) == Array(reference.prefix(k)))
    }
    #expect(try radixFloat32TopK(scores: [-0.0, 0.0, -0.0, 0.0], k: 2) == [0, 1])
    #expect(throws: CoreFailure.self) { _ = try radixFloat32TopK(scores: [.infinity], k: 0) }
    #expect(throws: CoreFailure.self) { _ = try radixFloat32TopK(scores: [.nan], k: 1) }
    #expect(throws: CoreFailure.self) { _ = try radixFloat32TopK(scores: scores, k: scores.count + 1) }
  }
}
