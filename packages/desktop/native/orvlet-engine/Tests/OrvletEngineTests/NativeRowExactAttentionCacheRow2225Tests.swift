// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import MLXLMCommon
import Testing
@testable import OrvletEngine

/// Row 2225, hybrid targets (specs/orvlet-engine-hybrid-row-exact-verify-row-2225.md): a multi-row attention call through the row-exact view
/// equals the same tokens attended one at a time, bit for bit, at a width where MLX's stock multi-row kernel does not.
struct NativeRowExactAttentionCacheRow2225Tests {
  private func tensors(rows: Int, prefix: Int, seed: UInt64) -> (q: MLXArray, k: MLXArray, v: MLXArray, pk: MLXArray, pv: MLXArray) {
    let key = MLXRandom.key(seed)
    let parts = MLXRandom.split(key: key, into: 5)
    let heads = 24, kvHeads = 4, dim = 64
    return (
      MLXRandom.normal([1, heads, rows, dim], key: parts[0]).asType(.float16),
      MLXRandom.normal([1, kvHeads, rows, dim], key: parts[1]).asType(.float16),
      MLXRandom.normal([1, kvHeads, rows, dim], key: parts[2]).asType(.float16),
      MLXRandom.normal([1, kvHeads, prefix, dim], key: parts[3]).asType(.float16),
      MLXRandom.normal([1, kvHeads, prefix, dim], key: parts[4]).asType(.float16))
  }

  @Test func eachRowEqualsOneTokenAttentionAtWidthsPastTheVectorKernelBound() {
    let scale: Float = 1 / 8
    for rows in [2, 5, 6, 8, 16] {
      let t = tensors(rows: rows, prefix: 40, seed: UInt64(2225 + rows))
      // Reference: the one-token calls plain decoding makes.
      let referenceCache = KVCacheSimple()
      _ = referenceCache.update(keys: t.pk, values: t.pv)
      var expected: [MLXArray] = []
      for row in 0 ..< rows {
        let (keys, values) = referenceCache.update(keys: t.k[0..., 0..., row ..< (row + 1), 0...], values: t.v[0..., 0..., row ..< (row + 1), 0...])
        expected.append(MLXFast.scaledDotProductAttention(queries: t.q[0..., 0..., row ..< (row + 1), 0...], keys: keys, values: values, scale: scale, mask: .none))
      }
      let reference = concatenated(expected, axis: 2)
      // The view: one call over all rows.
      let cache = KVCacheSimple()
      _ = cache.update(keys: t.pk, values: t.pv)
      let view = NativeRowExactAttentionCache(cache)
      let output = view.updateAndAttend(queries: t.q, keys: t.k, values: t.v, scale: scale, mask: .causal)
      eval(reference, output)
      #expect(output.shape == reference.shape)
      #expect(output.asType(.float32).asArray(Float.self) == reference.asType(.float32).asArray(Float.self), "rows \(rows) must be bitwise equal to one-token attention")
      #expect(cache.offset == 40 + rows, "the view appends the block to the wrapped cache once")
    }
  }

  @Test func theViewSharesStateWithTheWrappedCacheAndPassesRecurrentCachesThrough() {
    let plain = KVCacheSimple()
    let mamba = MambaCache()
    let wrapped = NativeRowExactAttentionCache.wrapping([plain, mamba])
    #expect(wrapped.count == 2)
    #expect((wrapped[0] as? NativeRowExactAttentionCache)?.inner === plain)
    #expect((wrapped[1] as? MambaCache) === mamba, "a recurrent cache is not wrapped")
    let t = tensors(rows: 3, prefix: 0, seed: 7)
    _ = wrapped[0].update(keys: t.k, values: t.v)
    #expect(plain.offset == 3, "an update through the view lands in the wrapped cache")
    #expect(wrapped[0].trim(1) == 1 && plain.offset == 2, "trimming through the view trims the wrapped cache")
  }
}
