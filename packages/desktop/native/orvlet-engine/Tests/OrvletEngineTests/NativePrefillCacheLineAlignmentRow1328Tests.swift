// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Testing
@testable import OrvletEngine

/// Row 1328: the aligned prefill step (specs/orvlet-engine-prefill-cache-line-alignment-row1328.md).
@Suite struct NativePrefillCacheLineAlignmentRow1328Tests {
  @Test func stepsRoundDownToTheTile() {
    #expect(NativePrefillCacheLineAlignment.aligned(2000) == 1984)
    #expect(NativePrefillCacheLineAlignment.aligned(2048) == 2048)
    #expect(NativePrefillCacheLineAlignment.aligned(2000, neuralAccelerators: true) == 1984)
    #expect(NativePrefillCacheLineAlignment.aligned(2020, neuralAccelerators: true) == 1984)
    #expect(NativePrefillCacheLineAlignment.aligned(100, neuralAccelerators: true) == 100)
    #expect(NativePrefillCacheLineAlignment.aligned(nil) == nil)
  }

  @Test func oddRowStridesNeedMoreTokensPerLine() {
    #expect(NativePrefillCacheLineAlignment.lineTokens(rowBytes: 128) == 1)
    #expect(NativePrefillCacheLineAlignment.lineTokens(rowBytes: 96) == 4)
    #expect(NativePrefillCacheLineAlignment.lineTokens(rowBytes: 2) == 64)
    // A 2-byte row needs 64 tokens per line; a 32-row tile alone would not be enough.
    #expect(NativePrefillCacheLineAlignment.aligned(1000, rowBytes: 2) == 960)
  }

  @Test func everyAlignedEdgeLandsOnALine() {
    for step in [130, 500, 777, 2000, 4097] {
      let aligned = try! #require(NativePrefillCacheLineAlignment.aligned(step, rowBytes: 96))
      #expect(aligned <= step && aligned > step - 64)
      #expect((aligned * 96) % NativePrefillCacheLineAlignment.cacheLineBytes == 0)
    }
  }
}
