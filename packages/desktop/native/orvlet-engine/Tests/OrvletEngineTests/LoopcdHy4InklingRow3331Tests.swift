// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Pure-CPU Swift unit tests (zero Metal/GPU execution) for rows
// 3331/3333/3334, mirroring the shared TypeScript reference in
// `packages/shared/test/council-r4-seat1-wave-a4a.test.ts`.

import Foundation
import Testing
@testable import OrvletEngine

@Suite(.serialized)
struct LoopcdHy4InklingRow3331Tests {
  private let loopOptions = LoopCDSchedule3331(
    earlyLoop: 1, finalLoop: 3, maxLoops: 3, enabled: true, strength: 0.5,
    maxStrength: 0.5, plausibility: exp(-2), temperature: 2)

  @Test func loopCDContrastsAndMasks() throws {
    #expect(try loopContrastiveLogits3331([2, 0, -99], [4, 2, 1], loopOptions) == [2.5, 1.5, -Double.infinity])
    var disabled = loopOptions
    disabled.enabled = false
    #expect(try loopContrastiveLogits3331([2, 0, -99], [4, 2, 1], disabled) == [2, 1, 0.5])
    #expect(throws: CoreFailure.self) {
      _ = try loopContrastiveLogits3331([0], [0], LoopCDSchedule3331(
        earlyLoop: 3, finalLoop: 3, maxLoops: 3, enabled: true, strength: 0.5,
        maxStrength: 0.5, plausibility: exp(-2), temperature: 2))
    }
    #expect(throws: CoreFailure.self) {
      _ = try loopContrastiveLogits3331([0], [0], LoopCDSchedule3331(
        earlyLoop: 1, finalLoop: 4, maxLoops: 3, enabled: true, strength: 0.5,
        maxStrength: 0.5, plausibility: exp(-2), temperature: 2))
    }
    #expect(throws: CoreFailure.self) {
      _ = try loopContrastiveLogits3331([0], [0], LoopCDSchedule3331(
        earlyLoop: 1, finalLoop: 3, maxLoops: 3, enabled: true, strength: 1,
        maxStrength: 0.5, plausibility: exp(-2), temperature: 2))
    }
    #expect(throws: CoreFailure.self) { _ = try loopContrastiveLogits3331([.nan], [0], loopOptions) }
    #expect(throws: CoreFailure.self) { _ = try loopContrastiveLogits3331([0], [Double.greatestFiniteMagnitude], loopOptions) }
    #expect(throws: CoreFailure.self) {
      _ = try loopContrastiveLogits3331([0], [0], LoopCDSchedule3331(
        earlyLoop: 1, finalLoop: 3, maxLoops: 3, enabled: true, strength: 0.5,
        maxStrength: 0.5, plausibility: exp(-2), temperature: 0))
    }
  }

  private func hy4Manifest() -> Hy4Manifest3331 {
    let sha = String(repeating: "a", count: 64)
    return Hy4Manifest3331(
      quantization: "oQ4e", engram: "BF16", drafter: "Lightning MTP",
      contextLimit: 200_000, draftWindow: 4,
      weights: [.init(id: "model", bytes: 17, sha256: sha)],
      engramShards: [.init(id: "engram", bytes: 64, sha256: sha)],
      entries: [
        .init(tokens: [1, 2], shard: "engram", offset: 0, bytes: 32),
        .init(tokens: [2, 3], shard: "engram", offset: 0, bytes: 32),
        .init(tokens: [3, 4], shard: "engram", offset: 62, bytes: 2),
      ])
  }

  @Test func hy4AdmissionBindsDigestsAndBlocks() throws {
    let sha = String(repeating: "a", count: 64)
    let manifest = hy4Manifest()
    let digests = ["model": sha, "engram": sha]
    let index = try admitHy4Engram3331(manifest, measuredDigests: digests)
    #expect(try index.plan(contextTokens: 199_996, draft: [[1, 2], [2, 3], [5], [3, 4]], byteBudget: 34)
            == Hy4Plan3331(blocks: [.init(shard: "engram", offset: 0, bytes: 32),
                                    .init(shard: "engram", offset: 62, bytes: 2)], bytesUsed: 34))
    #expect(try index.plan(contextTokens: 0, draft: [[1, 2], [3, 4]], byteBudget: 2)
            == Hy4Plan3331(blocks: [.init(shard: "engram", offset: 62, bytes: 2)], bytesUsed: 2))
    #expect(throws: CoreFailure.self) { _ = try index.plan(contextTokens: 199_999, draft: [[1], [2]], byteBudget: 34) }
    #expect(throws: CoreFailure.self) { _ = try index.plan(contextTokens: 0, draft: [[1], [2], [3], [4], [5]], byteBudget: 34) }
    #expect(throws: CoreFailure.self) { _ = try admitHy4Engram3331(manifest, measuredDigests: ["model": sha]) }
    var tooBig = manifest
    tooBig.contextLimit = 256_001
    #expect(throws: CoreFailure.self) { _ = try admitHy4Engram3331(tooBig, measuredDigests: digests) }
    var overrun = manifest
    overrun.entries = [.init(tokens: [1], shard: "engram", offset: 62, bytes: 4)]
    #expect(throws: CoreFailure.self) { _ = try admitHy4Engram3331(overrun, measuredDigests: digests) }
  }

  private func inklingConfig() -> InklingBatch3331 {
    var visits: [InklingVisit3331] = []
    for _ in 0..<16 {
      visits.append(.init(kind: "global", bytesPerToken: 2, window: nil))
      visits.append(.init(kind: "swa", bytesPerToken: 2, window: 128))
      visits.append(.init(kind: "conv", bytesPerToken: 2, window: 4))
    }
    return InklingBatch3331(
      quantization: "oQ4e", drafter: "DSpark", slots: [128_000, 256_000], visits: visits,
      umaBytes: 15_000_000, wiredLimitBytes: 14_000_000, osHeadroomBytes: 2_000_000,
      trunkBytes: 100, scratchBytesPerSlot: 10,
      expertsTotal: 16, expertsActivePerSlot: 2, expertsBytesPerExpert: 100, ssd: nil)
  }

  @Test func inklingPricesVisitsSlotsAndSSD() throws {
    let config = inklingConfig()
    let all = try planInklingBatch3331(config)
    #expect(all.slotBytes == [4_100_234, 8_196_234])
    #expect(all.residentExperts == 16)
    #expect(all.pagingBytes == 0)
    var paged = config
    paged.ssd = .init(residentExperts: 3, bytesPerSecond: 1000, readLatencyMs: 2)
    let pagedPlan = try planInklingBatch3331(paged)
    #expect(pagedPlan.offloadedExperts == 13)
    #expect(pagedPlan.activeExperts == 4)
    #expect(pagedPlan.pagingBytes == 400)
    #expect(pagedPlan.coldReadLatencyMs == 408)
    #expect(all.wiredBytes - pagedPlan.wiredBytes == 900)
    var headroom = config
    headroom.osHeadroomBytes = 3_000_000
    #expect(throws: CoreFailure.self) { _ = try planInklingBatch3331(headroom) }
    var lowSlot = config
    lowSlot.slots = [127_999]
    #expect(throws: CoreFailure.self) { _ = try planInklingBatch3331(lowSlot) }
    var highSlot = config
    highSlot.slots = [256_001]
    #expect(throws: CoreFailure.self) { _ = try planInklingBatch3331(highSlot) }
    var shortVisits = config
    shortVisits.visits = Array(config.visits.dropFirst())
    #expect(throws: CoreFailure.self) { _ = try planInklingBatch3331(shortVisits) }
  }
}
