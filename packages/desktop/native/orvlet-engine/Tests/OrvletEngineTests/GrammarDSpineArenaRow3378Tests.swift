// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Pure-CPU Swift unit tests (zero Metal/GPU execution) for row 3378
// DSpine validation, PLE pack/unpack, and decode-arena planning,
// mirroring the shared TypeScript reference in
// `packages/shared/src/wave-a4/grammar-specdec-dspine-and-arena.ts`.

import Foundation
import Testing
@testable import OrvletEngine

@Suite(.serialized)
struct GrammarDSpineArenaRow3378Tests {

  @Test func dSpineAdmitsOnlyBonusPositionSchedules() throws {
    let schedule = try validateDSpine3378(backend: "DSpine", batchWidth: 8, draftTokens: 3, verifyPositions: 4)
    #expect(schedule.batchWidth == 8)
    #expect(throws: CoreFailure.self) {
      _ = try validateDSpine3378(backend: "MTP", batchWidth: 8, draftTokens: 3, verifyPositions: 4)
    }
    #expect(throws: CoreFailure.self) {
      _ = try validateDSpine3378(backend: "DSpine", batchWidth: 1, draftTokens: 1, verifyPositions: 2)
    }
    #expect(throws: CoreFailure.self) {
      _ = try validateDSpine3378(backend: "DSpine", batchWidth: 8, draftTokens: 8, verifyPositions: 9)
    }
    #expect(throws: CoreFailure.self) {
      _ = try validateDSpine3378(backend: "DSpine", batchWidth: 8, draftTokens: 3, verifyPositions: 3)
    }
  }

  @Test func plePackUnpackRoundTripsAndEnforcesTolerance() throws {
    let codebook: [[Double]] = [[0, 0], [1, 0], [0, 1], [1, 1]]
    let indices = [0, 1, 2, 3, 1]
    let packed = try packPle3378(bits: 2, codebook: codebook, indices: indices, originals: indices.map { codebook[$0] }, tolerance: 0)
    #expect(packed == [228, 1])
    let unpacked = try unpackPle3378(bits: 2, codebook: codebook, packed: packed, count: indices.count)
    #expect(unpacked.indices == indices)
    #expect(unpacked.vectors == indices.map { codebook[$0] })
    #expect(throws: CoreFailure.self) {
      _ = try packPle3378(bits: 2, codebook: codebook, indices: [0], originals: [[0.5, 0]], tolerance: 0.1)
    }
    #expect(throws: CoreFailure.self) {
      _ = try unpackPle3378(bits: 2, codebook: codebook, packed: [228, 0b100], count: indices.count)
    }
    #expect(throws: CoreFailure.self) {
      _ = try packPle3378(bits: 3, codebook: codebook, indices: indices, originals: indices.map { codebook[$0] }, tolerance: 0)
    }
  }

  @Test func decodeArenaAlignsRegionsWithinBudget() throws {
    let plan = try planDecodeArena3378(regions: [
      DecodeArenaRegion3378(name: "kv", bytes: 100, alignment: 64),
      DecodeArenaRegion3378(name: "scratch", bytes: 32, alignment: 16),
      DecodeArenaRegion3378(name: "head", bytes: 8, alignment: 8),
    ], budget: 256)
    #expect(plan.offsets == ["kv": 0, "scratch": 112, "head": 144])
    #expect(plan.capacity == 152)
    #expect(throws: CoreFailure.self) {
      _ = try planDecodeArena3378(regions: [
        DecodeArenaRegion3378(name: "kv", bytes: 100, alignment: 64),
        DecodeArenaRegion3378(name: "kv", bytes: 8, alignment: 8),
      ], budget: 256)
    }
    #expect(throws: CoreFailure.self) {
      _ = try planDecodeArena3378(regions: [
        DecodeArenaRegion3378(name: "kv", bytes: 100, alignment: 24),
      ], budget: 256)
    }
    #expect(throws: CoreFailure.self) {
      _ = try planDecodeArena3378(regions: [
        DecodeArenaRegion3378(name: "kv", bytes: 300, alignment: 64),
      ], budget: 256)
    }
  }
}
