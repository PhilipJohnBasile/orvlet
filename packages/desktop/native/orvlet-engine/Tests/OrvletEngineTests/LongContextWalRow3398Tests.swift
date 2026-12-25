// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Pure-CPU Swift unit tests (zero Metal/GPU execution) for row 3398,
// mirroring the shared TypeScript reference in
// `packages/shared/src/wave-a3/long-context-wal-and-cache-safety.ts`.

import Foundation
import Testing
@testable import OrvletEngine

@Suite(.serialized)
struct LongContextWalRow3398Tests {
  @Test func residencyRefreshesOnlyAfterIdleInterval() throws {
    let residency = try IdleResidency3398(now: 0)
    #expect(try !residency.observe(now: 0, idle: true))
    #expect(try !residency.observe(now: 500, idle: true))
    #expect(try residency.observe(now: 1000, idle: true))
    #expect(try !residency.observe(now: 1000, idle: false))
    #expect(throws: CoreFailure.self) { _ = try residency.observe(now: 999, idle: false) }
  }

  @Test func prefillAndCacheAccounting() throws {
    #expect(try admitPrefill3398(route: "sparse", sparseKernelReady: true, sparseBytes: 100, denseBytes: 200,
                                 availableBytes: 500, pendingReclaimBytes: 50, foreignDecodeReserveBytes: 50) == 100)
    #expect(throws: CoreFailure.self) {
      _ = try admitPrefill3398(route: "sparse", sparseKernelReady: false, sparseBytes: 100, denseBytes: 200,
                               availableBytes: 500, pendingReclaimBytes: 0, foreignDecodeReserveBytes: 0)
    }
    #expect(try resourcesToReclaim3398(resident: 500_000, incoming: 1000) == 500_000 - (498_999 - 1000))
    #expect(toolFinishReason3398(toolsDeclared: true, result: "valid") == "tool_calls")
    #expect(toolFinishReason3398(toolsDeclared: false, result: "valid") == "stop")
    #expect(try cacheDisposition3398(keepCacheInRam: "off", defaultKeep: false, active: 0, queued: 0, checkpoints: 0) == "spill")
    #expect(try cacheDisposition3398(keepCacheInRam: "off", defaultKeep: false, active: 1, queued: 0, checkpoints: 0) == "retain")
    #expect(try cachedSequenceLength3398([
      .init(kind: "KVCache", rank: 4, length: 10, absoluteOffset: nil),
      .init(kind: "RotatingKVCache", rank: 4, length: 4, absoluteOffset: 10),
    ]) == 10)
    #expect(try writeSavings3398(baselineBytes: 100, writtenBytes: 25) == .init(writtenBytes: 25, avoidedBytes: 75, avoidedFraction: 0.75))
    #expect(try engramReadAhead3398([[3, 1], [2, 3]], start: 0, count: 2) == [1, 2, 3])
  }

  @Test func checkpointWalRoundTripAndDamagedTail() throws {
    let first = try encodeCheckpoint3398(context: "ctx", tokens: 10, data: Data([1, 2, 3]), parent: nil)
    let second = try encodeCheckpoint3398(context: "ctx", tokens: 20, data: Data([4, 5]), parent: first.id)
    let wal = first.prepare + first.commit + second.prepare + second.commit
    let store: [String: Data] = [first.checkpoint.contentHash: Data([1, 2, 3]), second.checkpoint.contentHash: Data([4, 5])]
    let recovered = recoverCheckpoints3398(wal, context: "ctx") { store[$0] }
    #expect(recovered.latest?.tokens == 20)
    #expect(recovered.latestId == second.id)
    #expect(!recovered.damagedTail)
    #expect(recovered.safeBytes == wal.utf8.count)
    let damaged = recoverCheckpoints3398(wal + "garbage\n", context: "ctx") { store[$0] }
    #expect(damaged.latest?.tokens == 20 && damaged.damagedTail)
    let wrongContext = recoverCheckpoints3398(wal, context: "other") { store[$0] }
    #expect(wrongContext.latest == nil && wrongContext.safeBytes == 0)
  }

  @Test func visionSanitizerAcceptsMinimalPngAndJpeg() throws {
    var png: [UInt8] = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]
    png += [0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52, 0, 0, 0, 1, 0, 0, 0, 1, 8, 6, 0, 0, 0, 0, 0, 0, 0]
    png += [0, 0, 0, 1, 0x49, 0x44, 0x41, 0x54, 0, 0, 0, 0, 0]
    png += [0, 0, 0, 0, 0x49, 0x45, 0x4e, 0x44, 0, 0, 0, 0]
    let pngResult = try sanitizeVision3398(mime: "image/png", base64: Data(png).base64EncodedString(),
                                           maxBytes: 1024, maxDimension: 10, maxPixels: 100)
    #expect(pngResult.width == 1 && pngResult.height == 1)
    var jpeg: [UInt8] = [0xff, 0xd8, 0xff, 0xc0, 0, 8, 8, 0, 2, 0, 3, 0]
    jpeg += [0xff, 0xda, 0, 6, 1, 2, 3, 4, 0, 0xff, 0xd9]
    let jpegResult = try sanitizeVision3398(mime: "image/jpeg", base64: Data(jpeg).base64EncodedString(),
                                            maxBytes: 1024, maxDimension: 10, maxPixels: 100)
    #expect(jpegResult.width == 3 && jpegResult.height == 2)
    #expect(throws: CoreFailure.self) {
      _ = try sanitizeVision3398(mime: "image/png", base64: "!!!", maxBytes: 1024, maxDimension: 10, maxPixels: 100)
    }
  }
}
