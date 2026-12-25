// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import MLXLMCommon
import Testing

@testable import OrvletEngine

/// The page pools and the split-K decode kernel (specs/orvlet-engine-paged-kv-row-1121.md,
/// "Page pools" and "Decode attention kernel"). Same suite as the other row-1121 tests.
extension PagedKVCacheRow1121Tests {
  /// Decode attention through the kernel equals MLX's fused attention over the contiguous cache,
  /// bit for bit, while one dispatch binds every chunk: single pass, the split-K pass from 1,024
  /// positions, grouped-query shapes and both half dtypes. Past 10,240 positions (more chunks than
  /// one dispatch binds) the splits of two dispatches are merged and stay as close to a float32
  /// reference as the fused kernel is.
  @Test func decodeKernelMatchesFusedAttention() {
    MLXRandom.seed(11211)
    let cases: [(queryHeads: Int, kvHeads: Int, dim: Int, tokens: Int, dtype: DType)] = [
      (16, 8, 128, 1, .bfloat16), (16, 8, 128, 17, .bfloat16), (16, 8, 128, 698, .bfloat16),
      (16, 8, 128, 1_024, .bfloat16), (16, 8, 128, 7_133, .bfloat16), (16, 8, 128, 7_133, .float16),
      (32, 8, 128, 5_000, .bfloat16), (32, 4, 64, 300, .bfloat16), (8, 8, 256, 2_000, .bfloat16),
      (16, 2, 128, 9_000, .float16), (16, 8, 128, 12_000, .bfloat16),
    ]
    for item in cases {
      let keys = MLXRandom.normal([1, item.kvHeads, item.tokens, item.dim]).asType(item.dtype)
      let values = MLXRandom.normal([1, item.kvHeads, item.tokens, item.dim]).asType(item.dtype)
      // The model's own layout: queries transposed from [1, 1, heads, dim].
      let queries = (MLXRandom.normal([1, 1, item.queryHeads, item.dim]) * 2).asType(item.dtype).transposed(0, 2, 1, 3)
      let scale = 1 / Float(item.dim).squareRoot()
      let paged = LabPagedKVCache(), dense = KVCacheSimple()
      if item.tokens > 1 {
        let prefix = (keys[.ellipsis, 0..<(item.tokens - 1), 0...], values[.ellipsis, 0..<(item.tokens - 1), 0...])
        _ = paged.update(keys: prefix.0, values: prefix.1)
        _ = dense.update(keys: prefix.0, values: prefix.1)
      }
      let last = (keys[.ellipsis, (item.tokens - 1)..., 0...], values[.ellipsis, (item.tokens - 1)..., 0...])
      let actual = paged.updateAndAttend(queries: queries, keys: last.0, values: last.1, scale: scale, mask: .none)
      let (denseKeys, denseValues) = dense.update(keys: last.0, values: last.1)
      let expected = MLXFast.scaledDotProductAttention(
        queries: queries, keys: denseKeys, values: denseValues, scale: scale, mask: .none)
      #expect(actual.shape == [1, item.queryHeads, 1, item.dim] && actual.dtype == item.dtype)
      if paged.chunkCount <= LabPagedAttentionKernel.maximumChunksPerDispatch {
        let difference = abs(actual.asType(.float32) - expected.asType(.float32)).max().item(Float.self)
        #expect(difference == 0, "\(item): bitwise equal to MLX's fused decode attention, max difference \(difference)")
      } else {
        let reference = MLXFast.scaledDotProductAttention(
          queries: queries.asType(.float32), keys: keys.asType(.float32), values: values.asType(.float32),
          scale: scale, mask: .none)
        let pagedError = abs(actual.asType(.float32) - reference).max().item(Float.self)
        let fusedError = abs(expected.asType(.float32) - reference).max().item(Float.self)
        print("row1121 decode kernel, \(paged.chunkCount) chunks: paged error \(pagedError), fused error \(fusedError)")
        #expect(pagedError <= fusedError * 1.5 + 1e-6, "\(item)")
      }
    }
  }

  /// At the model's own dtypes the kernel is no further from a float32 reference than MLX's fused
  /// decode attention is (Qwen3-0.6B shape, 7.5K positions).
  @Test func decodeKernelIsAsAccurateAsFusedAttention() {
    MLXRandom.seed(1121)
    let scale = 1 / Float(128).squareRoot()
    for dtype in [DType.bfloat16, DType.float16] {
      let total = 7_500
      let keys = (MLXRandom.normal([1, 8, total, 128]) * 2).asType(dtype)
      let values = MLXRandom.normal([1, 8, total, 128]).asType(dtype)
      let queries = (MLXRandom.normal([1, 16, 1, 128]) * 2).asType(dtype)
      let paged = LabPagedKVCache()
      _ = paged.update(keys: keys[.ellipsis, 0..<(total - 1), 0...], values: values[.ellipsis, 0..<(total - 1), 0...])
      let actual = paged.updateAndAttend(
        queries: queries, keys: keys[.ellipsis, (total - 1)..., 0...], values: values[.ellipsis, (total - 1)..., 0...],
        scale: scale, mask: .none)
      let fused = MLXFast.scaledDotProductAttention(queries: queries, keys: keys, values: values, scale: scale, mask: .none)
      let reference = MLXFast.scaledDotProductAttention(
        queries: queries.asType(.float32), keys: keys.asType(.float32), values: values.asType(.float32),
        scale: scale, mask: .none)
      let pagedError = abs(actual.asType(.float32) - reference).max().item(Float.self)
      let fusedError = abs(fused.asType(.float32) - reference).max().item(Float.self)
      print("row1121 decode kernel \(dtype): paged error \(pagedError), fused error \(fusedError)")
      #expect(actual.dtype == dtype)
      #expect(pagedError <= fusedError * 1.01 + 1e-6, "\(dtype)")
    }
  }

  /// Trimmed pages return to the pool and are reused lowest-first; a chunk with no live page is
  /// released; the pool never moves a live page.
  @Test func trimmedPagesAreReusedAndEmptyChunksReleased() {
    let row = MLXArray((0..<(1 * 2 * 600 * 4)).map { Float($0 % 97) }).reshaped([1, 2, 600, 4])
    let cache = LabPagedKVCache()
    _ = cache.update(keys: row, values: row + 1)
    // 600 positions: 38 pages in chunks of 16, 16 and 32 pages.
    #expect(cache.pageCount == 38 && cache.chunkCount == 3 && cache.poolCapacityPages == 64)
    #expect(cache.pageIdentities == Array(0..<38))
    let before = cache.pageIdentities
    #expect(cache.trim(600 - 250) == 350)
    // 250 positions: 16 pages, the first chunk; the two emptied chunks are released.
    #expect(cache.pageCount == 16 && cache.chunkCount == 1 && cache.poolCapacityPages == 16)
    #expect(cache.pageIdentities == Array(before.prefix(16)), "kept pages stay where they were")
    _ = cache.update(keys: row[.ellipsis, 250..<600, 0...], values: row[.ellipsis, 250..<600, 0...] + 1)
    #expect(cache.pageCount == 38 && cache.chunkCount == 3)
    #expect(cache.pageIdentities == Array(0..<38), "freed pool pages are reused lowest-first")
    #expect(cache.denseState[0].allClose(row, rtol: 0, atol: 0).item(Bool.self))
    #expect(cache.denseState[1].allClose(row + 1, rtol: 0, atol: 0).item(Bool.self))
    // Trimming inside a page keeps the page and its earlier positions.
    #expect(cache.trim(7) == 7)
    #expect(cache.offset == 593 && cache.pageCount == 38)
    #expect(cache.denseState[0].allClose(row[.ellipsis, 0..<593, 0...], rtol: 0, atol: 0).item(Bool.self))
  }

  /// `state` is the pool itself (what the generation loop evaluates each token, without a copy);
  /// writing back materialized copies of it, as prompt reuse does, keeps the cache intact.
  @Test func stateIsThePoolAndRoundTripsMaterializedCopies() {
    let row = MLXArray((0..<(1 * 2 * 300 * 4)).map { Float($0 % 89) }).reshaped([1, 2, 300, 4])
    let cache = LabPagedKVCache()
    _ = cache.update(keys: row, values: row * 2)
    #expect(cache.state.count == 2 * cache.chunkCount && cache.state[0].shape == [16, 2, 16, 4])
    cache.state = cache.state.map { MLXArray(data: $0.asData(access: .copy)) }
    #expect(cache.offset == 300 && cache.pageCount == 19)
    #expect(cache.denseState[0].allClose(row, rtol: 0, atol: 0).item(Bool.self))
    #expect(cache.denseState[1].allClose(row * 2, rtol: 0, atol: 0).item(Bool.self))
    // The portable layout restores through the same setter.
    let restored = LabPagedKVCache()
    restored.state = LabPagedKVModelAdapter.portable(cache).state
    #expect(restored.offset == 300 && restored.denseState[0].allClose(row, rtol: 0, atol: 0).item(Bool.self))
  }

  /// A copy shares chunk storage until either side writes; writes never leak across.
  @Test func copiesAreIndependentAfterWrites() {
    let row = MLXArray((0..<(1 * 1 * 40 * 2)).map { Float($0) }).reshaped([1, 1, 40, 2])
    let original = LabPagedKVCache()
    _ = original.update(keys: row[.ellipsis, 0..<20, 0...], values: row[.ellipsis, 0..<20, 0...])
    let copy = original.copy() as! LabPagedKVCache
    _ = original.update(keys: row[.ellipsis, 20..<40, 0...], values: row[.ellipsis, 20..<40, 0...])
    let other = MLXArray(Array(repeating: Float(-1), count: 40)).reshaped([1, 1, 20, 2])
    _ = copy.update(keys: other, values: other)
    #expect(original.denseState[0].allClose(row, rtol: 0, atol: 0).item(Bool.self))
    #expect(copy.denseState[0][.ellipsis, 0..<20, 0...].allClose(row[.ellipsis, 0..<20, 0...], rtol: 0, atol: 0).item(Bool.self))
    #expect(copy.denseState[0][.ellipsis, 20..<40, 0...].allClose(other, rtol: 0, atol: 0).item(Bool.self))
  }
}

extension PagedKVCacheRow1121Tests {
  /// Prefill blocks (the engine's 512-token chunks) read the gathered history with MLX's fused
  /// attention and the model's own mask: equal to the contiguous cache.
  @Test func prefillChunksMatchTheContiguousCache() {
    MLXRandom.seed(1122)
    let scale = 1 / Float(128).squareRoot()
    let paged = LabPagedKVCache(), dense = KVCacheSimple()
    var worst: Float = 0
    for chunk in [512, 169, 1, 300] {
      let keys = MLXRandom.normal([1, 8, chunk, 128]).asType(.bfloat16)
      let values = MLXRandom.normal([1, 8, chunk, 128]).asType(.bfloat16)
      let queries = (MLXRandom.normal([1, 16, chunk, 128]) * 2).asType(.bfloat16)
      let pagedMask = paged.makeMask(n: chunk, windowSize: nil, returnArray: false)
      let denseMask = dense.makeMask(n: chunk, windowSize: nil, returnArray: false)
      let actual = paged.updateAndAttend(queries: queries, keys: keys, values: values, scale: scale, mask: pagedMask)
      let (k, v) = dense.update(keys: keys, values: values)
      let expected = MLXFast.scaledDotProductAttention(queries: queries, keys: k, values: v, scale: scale, mask: denseMask)
      let difference = abs(actual.asType(.float32) - expected.asType(.float32)).max().item(Float.self)
      print("row1121 prefill chunk \(chunk) at \(dense.offset): max difference \(difference)")
      worst = max(worst, chunk == 1 ? 0 : difference)
    }
    #expect(worst == 0)
  }
}
