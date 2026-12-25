// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import Testing

@testable import OrvletEngine

/// Row 2401: a paged cache reserves index space for the whole serving context at load and
/// commits key/value blocks only as tokens are written, so resident memory grows with the
/// history rather than with the reservation.
@Suite(.serialized) struct LabPagedKVReservationRow2401Tests {
  init() { MetalLibraryAnchor.register }

  /// Eight heads of 128 half-precision values: one 16-token K or V page is 32 KiB, and a
  /// page pair (keys and values) is 64 KiB.
  static let heads = 8
  static let headDim = 128

  static func keys(tokens: Int, seed: Int = 0) -> MLXArray {
    MLXArray((0..<(tokens * heads * headDim)).map { Float(($0 + seed) % 17) / 17 })
      .reshaped([1, heads, tokens, headDim])
  }

  @Test func reservationCostsIndexSlotsAndNoKeyValueBlocks() {
    let cache = LabPagedKVCache()
    cache.reserve(positions: 4096)

    #expect(cache.reservedPositions == 4096)
    #expect(cache.reservedPages == 256)
    #expect(cache.committedPages == 0, "the reservation must not commit a key/value block")
    #expect(cache.committedBytes == 0)
    #expect(cache.reservedBytes == nil, "geometry is unknown before the first block exists")
    #expect(cache.reservedPageTableBytes >= 256 * MemoryLayout<Int>.size)
    #expect(cache.pageCount == 0)
    #expect(cache.chunkCount == 0)
  }

  @Test func committedBytesGrowWithWrittenTokensNotWithTheReservation() {
    Memory.clearCache()
    let baseline = Memory.activeMemory
    let reserved = LabPagedKVCache()
    reserved.reserve(positions: 4096)
    Memory.clearCache()
    let afterReservation = Memory.activeMemory
    #expect(
      afterReservation - baseline < 1 << 20,
      "a full-context reservation must not allocate key/value memory (delta \(afterReservation - baseline) bytes)")

    // One token commits the first block, not the whole context.
    _ = reserved.update(keys: Self.keys(tokens: 1), values: Self.keys(tokens: 1, seed: 3))
    let firstPageBytes = reserved.committedBytes
    let pageBytes = firstPageBytes / max(1, reserved.committedPages)
    #expect(reserved.committedPages > 0)
    #expect(firstPageBytes > 0)
    #expect(
      reserved.reservedBytes == reserved.reservedPages * pageBytes,
      "a 4096-position reservation is 256 page pairs of this geometry")
    #expect(firstPageBytes < reserved.reservedBytes!, "one written token must cost a fraction of the reservation")

    // Written tokens commit more blocks; the reservation itself does not change.
    _ = reserved.update(
      keys: Self.keys(tokens: 4095), values: Self.keys(tokens: 4095, seed: 3))
    #expect(reserved.reservedPositions == 4096)
    #expect(reserved.offset == 4096)
    #expect(reserved.committedPages >= 256)
    let fullBytes = reserved.committedBytes
    #expect(fullBytes >= reserved.reservedBytes!)

    Memory.clearCache()
    let committed = Memory.activeMemory
    #expect(
      committed > afterReservation,
      "resident MLX memory must grow with written tokens, not at reservation time")
  }

  @Test func reservationDoesNotChangeAttentionOrTrim() {
    let prefix = Self.keys(tokens: 35)
    let prefixValues = Self.keys(tokens: 35, seed: 5)
    let nextKeys = Self.keys(tokens: 3, seed: 7)
    let nextValues = Self.keys(tokens: 3, seed: 11)
    let queries = MLXArray((0..<(8 * 3 * 128)).map { Float($0 % 13) / 13 })
      .reshaped([1, 8, 3, 128])

    func run(reserve: Int) -> (MLXArray, LabPagedKVCache) {
      let cache = LabPagedKVCache()
      cache.reserve(positions: reserve)
      _ = cache.update(keys: prefix, values: prefixValues)
      let mask = cache.makeMask(n: 3, windowSize: nil, returnArray: false)
      let output = cache.updateAndAttend(
        queries: queries, keys: nextKeys, values: nextValues, scale: 0.5, mask: mask)
      return (output, cache)
    }

    let (reservedOutput, reserved) = run(reserve: 4096)
    let (plainOutput, plain) = run(reserve: 0)
    #expect(reservedOutput.allClose(plainOutput, rtol: 0, atol: 0).item(Bool.self))
    #expect(reserved.offset == plain.offset)
    #expect(reserved.committedPages == plain.committedPages)
    #expect(reserved.trim(4) == 4)
    #expect(reserved.reservedPositions == 4096, "trimming history keeps the context reservation")
  }

  @Test func copyKeepsTheReservationAndItsOwnCommit() {
    let reserved = LabPagedKVCache()
    reserved.reserve(positions: 2048)
    _ = reserved.update(keys: Self.keys(tokens: 17), values: Self.keys(tokens: 17, seed: 2))
    let copy = reserved.copy() as! LabPagedKVCache
    #expect(copy.reservedPositions == 2048)
    #expect(copy.committedPages == reserved.committedPages)
    // The copy shares the first block until either side writes past it; then it allocates its own.
    _ = copy.update(keys: Self.keys(tokens: 300, seed: 3), values: Self.keys(tokens: 300, seed: 4))
    #expect(copy.poolCapacityPages > reserved.poolCapacityPages, "the copy commits its own block")
    #expect(reserved.poolCapacityPages == 16, "the original keeps the one block it wrote")
    #expect(reserved.reservedPositions == 2048)
  }
}
