// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

// Row 2298: the hybrid row view reuses the previous shared forward's stacked recurrent state when the
// same rows meet again untouched, and concatenates otherwise. Either way the stacked values are the rows'
// own states in row order.

import Foundation
import MLX
import MLXLMCommon
import Testing
@testable import OrvletEngine

@Suite(.serialized) struct MLXRowBatchStickyStateRow2298Tests {
  init() { MetalLibraryAnchor.register }

  private func row(_ seed: UInt64) -> MambaCache {
    let cache = MambaCache()
    cache.state = [MLXRandom.normal([1, 3, 8], key: MLXRandom.key(seed)), MLXRandom.normal([1, 2, 4, 4], key: MLXRandom.key(seed + 100))]
    cache.offset = 5
    return cache
  }

  private func concatenatedStates(_ rows: [MambaCache]) -> [MLXArray] {
    (0..<rows[0].state.count).map { slot in concatenated(rows.map { $0.state[slot] }, axis: 0) }
  }

  /// One shared step: merge, a stand-in recurrence (new arrays, as the model writes them), split.
  private func step(_ rows: [MambaCache]) throws -> MLXRowBatchMambaPlan {
    let plan = try #require(MLXRowBatchMamba.merge(rows))
    plan.merged.state = plan.merged.state.map { $0 * 0.5 + 1 }
    MLXRowBatchMamba.split(plan, tokens: 1, savesCheckpoints: false)
    return plan
  }

  @Test func untouchedRowsReuseTheStackedState() throws {
    let rows = [row(1), row(2), row(3)]
    #expect(MLXRowBatchMamba.reusableStack(rows) == nil)
    let first = try step(rows)
    let stacked = try #require(MLXRowBatchMamba.reusableStack(rows))
    // The same arrays the previous forward produced, and equal to the rows' own states in order.
    #expect(zip(stacked, first.merged.state).allSatisfy { $0 === $1 })
    for (reused, expected) in zip(stacked, concatenatedStates(rows)) {
      #expect(MLX.all(reused .== expected).item(Bool.self))
    }
    // A second step through the reuse path still gives each row its own result.
    let before = rows.map { $0.state.map { $0 * 0.5 + 1 } }
    _ = try step(rows)
    for (index, cache) in rows.enumerated() {
      for (value, expected) in zip(cache.state, before[index]) { #expect(MLX.all(value .== expected).item(Bool.self)) }
      #expect(cache.offset == 6 + 1)
    }
  }

  @Test func anyChangeFallsBackToConcatenation() throws {
    let rows = [row(4), row(5)]
    _ = try step(rows)
    // A different row order, a row set of another size, or a row whose state was replaced.
    #expect(MLXRowBatchMamba.reusableStack(Array(rows.reversed())) == nil)
    #expect(MLXRowBatchMamba.reusableStack([rows[0]]) == nil)
    #expect(MLXRowBatchMamba.reusableStack(rows + [row(6)]) == nil)
    rows[1].state = rows[1].state.map { $0 + 0 }
    #expect(MLXRowBatchMamba.reusableStack(rows) == nil)
    let plan = try #require(MLXRowBatchMamba.merge(rows))
    for (merged, expected) in zip(plan.merged.state, concatenatedStates(rows)) {
      #expect(MLX.all(merged .== expected).item(Bool.self))
    }
  }
}
