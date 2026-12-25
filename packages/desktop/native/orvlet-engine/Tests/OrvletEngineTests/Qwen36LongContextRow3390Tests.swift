// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Pure-CPU Swift unit tests (zero Metal/GPU execution) for row 3390
// Qwen3.6 ultra-long-context decode planning, mirroring the shared
// TypeScript reference in
// `packages/shared/src/wave-a4/holo4-mrope-opencode-and-qwen36-longctx.ts`.

import Foundation
import Testing
@testable import OrvletEngine

@Suite(.serialized)
struct Qwen36LongContextRow3390Tests {

  private func plan(requested: Int, uma: Int, clamp: Bool = false, minContext: Int = 4096) throws -> Qwen36LongContextPlan3390 {
    try planQwen36UltraLongContextDecode3390(
      requestedContextTokens: requested,
      minContextTokens: minContext,
      unifiedMemoryBytes: uma,
      osReserveBytes: 8 * 1024 * 1024 * 1024,
      residentModelBytes: 20 * 1024 * 1024 * 1024,
      activeWeightBytesPerStep: 1024 * 1024 * 1024,
      memoryBandwidthGBs: 200,
      clampOnOom: clamp)
  }

  @Test func standardRegimeAdmitsWithinSafeCeiling() throws {
    let plan = try plan(requested: 8192, uma: 128 * 1024 * 1024 * 1024)
    #expect(plan.regime == .standard)
    #expect(plan.admittedContextTokens == 8192)
    #expect(plan.maxSafeContextTokens == 262_144)
    #expect(!plan.clamped)
    #expect(plan.kvBytesPerToken == 20_480)
    #expect(plan.kvPageBytes == 20_971_520)
    #expect(plan.totalKvPages == 8)
    #expect(plan.recurrentStateBytes == 62_914_560)
    #expect(plan.prefillChunkTokens == 2048)
    #expect(plan.decodeKvTileTokens == 4096)
    #expect(plan.decodeSplitPartitions == 2)
    #expect(plan.headroomBytes == 106_606_624_768)
    #expect(plan.rooflineTokensPerSec > 153 && plan.rooflineTokensPerSec < 154)
  }

  @Test func ultraLongRegimeUsesSmallerChunksAndTiles() throws {
    let plan = try plan(requested: 131_072, uma: 128 * 1024 * 1024 * 1024)
    #expect(plan.regime == .ultraLong131k249k)
    #expect(plan.prefillChunkTokens == 1024)
    #expect(plan.decodeKvTileTokens == 2048)
    #expect(plan.decodeSplitPartitions == 64)
  }

  @Test func clampOnOomAdmitsSafeCeilingAndRejectsWithoutIt() throws {
    let smallUma = 2 * 1024 * 1024 * 1024
    let clamped = try planQwen36UltraLongContextDecode3390(
      requestedContextTokens: 131_072,
      unifiedMemoryBytes: smallUma,
      osReserveBytes: 256 * 1024 * 1024,
      residentModelBytes: 512 * 1024 * 1024,
      activeWeightBytesPerStep: 1024 * 1024,
      workingScratchpadBytes: 0,
      memoryBandwidthGBs: 100,
      clampOnOom: true)
    #expect(clamped.clamped)
    #expect(clamped.admittedContextTokens == 62_464)
    #expect(clamped.maxSafeContextTokens == 62_464)
    #expect(throws: CoreFailure.self) {
      _ = try planQwen36UltraLongContextDecode3390(
        requestedContextTokens: 131_072,
        unifiedMemoryBytes: smallUma,
        osReserveBytes: 256 * 1024 * 1024,
        residentModelBytes: 512 * 1024 * 1024,
        activeWeightBytesPerStep: 1024 * 1024,
        workingScratchpadBytes: 0,
        memoryBandwidthGBs: 100)
    }
    #expect(throws: CoreFailure.self) {
      _ = try planQwen36UltraLongContextDecode3390(
        requestedContextTokens: 131_072,
        minContextTokens: 65_536,
        unifiedMemoryBytes: smallUma,
        osReserveBytes: 256 * 1024 * 1024,
        residentModelBytes: 512 * 1024 * 1024,
        activeWeightBytesPerStep: 1024 * 1024,
        workingScratchpadBytes: 0,
        memoryBandwidthGBs: 100,
        clampOnOom: true)
    }
  }

  @Test func invalidGeometryAndInputsFail() throws {
    var bad = Qwen36Geometry3390.defaults
    bad = Qwen36Geometry3390(numLayers: 40, numFullAttentionLayers: 10, numRecurrentLayers: 29,
                             numKvHeads: 2, headDim: 256, kvDtypeBytes: 2,
                             recurrentStateBytesPerLayer: 2 * 1024 * 1024, pageTokens: 1024,
                             maxPositionEmbeddings: 262_144)
    #expect(throws: CoreFailure.self) {
      _ = try planQwen36UltraLongContextDecode3390(
        geometry: bad, requestedContextTokens: 8192,
        unifiedMemoryBytes: 128 * 1024 * 1024 * 1024,
        osReserveBytes: 8 * 1024 * 1024 * 1024,
        residentModelBytes: 20 * 1024 * 1024 * 1024,
        activeWeightBytesPerStep: 1024 * 1024 * 1024,
        memoryBandwidthGBs: 200)
    }
    #expect(throws: CoreFailure.self) { _ = try plan(requested: 0, uma: 128 * 1024 * 1024 * 1024) }
    #expect(throws: CoreFailure.self) { _ = try plan(requested: 262_145, uma: 128 * 1024 * 1024 * 1024) }
  }
}
