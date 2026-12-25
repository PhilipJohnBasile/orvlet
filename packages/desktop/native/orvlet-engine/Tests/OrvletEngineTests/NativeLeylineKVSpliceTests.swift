// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// AX-5: Leyline (specs/context-shift-kv.md) — closed-form inverse RoPE delta rotation and in-place
// multi-layer splice, proven against fresh per-position RoPE at the shifted positions.

import Foundation
import MLX
import MLXLMCommon
import Testing
@testable import OrvletEngine

/// Deterministic 24-bit linear congruential source so a trace never depends on wall-clock seed state.
private struct LeylineLCG {
  var state: UInt64
  mutating func next() -> Float {
    state = state &* 6_364_136_223_846_793_005 &+ 1_442_695_040_888_963_407
    let fraction = Float(state >> 40) / Float(1 << 24)
    return fraction * 2 - 1
  }
}

@Suite struct NativeLeylineKVSpliceTests {
  private static func makeKeys(
    _ rng: inout LeylineLCG, heads: Int, tokens: Int, dim: Int
  ) -> MLXArray {
    var flat: [Float] = []
    flat.reserveCapacity(heads * tokens * dim)
    for _ in 0..<(heads * tokens * dim) { flat.append(rng.next()) }
    return MLXArray(flat).reshaped([1, heads, tokens, dim])
  }

  private static func close(_ left: [Float], _ right: [Float], tolerance: Float = 1e-5) -> Bool {
    guard left.count == right.count else { return false }
    for (a, b) in zip(left, right) where abs(a - b) > tolerance { return false }
    return true
  }

  @Test func ropeDeltaRotationMatchesFreshRoPEInBothModes() {
    let dim = 32
    let theta = 10_000.0
    var rng = LeylineLCG(state: 0x5EED_2026_0106_5)
    for traditional in [true, false] {
      for delta in [1, 3, 7, 17] {
        for position in [0, 5, 31, 100] where position >= delta {
          let base = Self.makeKeys(&rng, heads: 2, tokens: 1, dim: dim)
          // Fresh RoPE at the shifted position.
          let fresh = NativeLeylineRoPE.forward(
            base, positions: [position - delta], theta: theta, dim: dim, traditional: traditional)
          // Closed-form: forward at the original position, then inverse-delta rotate.
          let atPosition = NativeLeylineRoPE.forward(
            base, positions: [position], theta: theta, dim: dim, traditional: traditional)
          let shifted = NativeLeylineRoPE.rotate(
            atPosition, shift: -delta, theta: theta, dim: dim, traditional: traditional)
          #expect(
            Self.close(fresh.asArray(Float.self), shifted.asArray(Float.self)),
            "traditional=\(traditional) position=\(position) delta=\(delta)")
        }
      }
    }
  }

  private func splicedCache(
    traditional: Bool, directive: LeylineKVDirective, layerCount: Int = 2
  ) throws -> (
    caches: [KVCacheSimple], bases: [MLXArray], beforeKeys: [MLXArray], beforeValues: [MLXArray],
    theta: Double, dim: Int
  )
  {
    let heads = 2
    let dim = 32
    let tokens = 64
    let theta = 10_000.0
    var caches: [KVCacheSimple] = []
    var bases: [MLXArray] = []
    var beforeKeys: [MLXArray] = []
    var beforeValues: [MLXArray] = []
    for layer in 0..<layerCount {
      var rng = LeylineLCG(state: 0xA11CE &+ UInt64(layer) &* 0x9E37_79B9)
      let base = Self.makeKeys(&rng, heads: heads, tokens: tokens, dim: dim)
      let keys = NativeLeylineRoPE.forward(
        base, positions: Array(0..<tokens), theta: theta, dim: dim, traditional: traditional)
      var values: [Float] = []
      for _ in 0..<(heads * tokens * dim) { values.append(rng.next()) }
      let valuesArray = MLXArray(values).reshaped([1, heads, tokens, dim])
      let cache = KVCacheSimple()
      cache.state = [keys, valuesArray]
      caches.append(cache)
      bases.append(base)
      beforeKeys.append(keys)
      beforeValues.append(valuesArray)
    }
    return (caches, bases, beforeKeys, beforeValues, theta, dim)
  }

  @Test func spliceShrinksMultiLayerCacheAndMatchesFreshRoPE() throws {
    let directive = LeylineKVDirective(
      kind: .spliceDelete, startToken: 10, endToken: 20, reason: "evict a middle turn")
    let (caches, bases, beforeKeys, beforeValues, theta, dim) = try splicedCache(
      traditional: true, directive: directive)
    let summary = try NativeLeylineKVSplicer.spliceInPlace(
      caches: caches, directives: [directive], ropeTheta: theta, headDim: dim, traditional: true)

    #expect(summary.totalRemovedTokens == 10)
    #expect(summary.finalOffset == 54)

    for layer in caches.indices {
      let cache = caches[layer]
      #expect(cache.offset == 54)
      let state = cache.state
      #expect(state.count == 2)
      let newKeys = state[0]
      let newValues = state[1]
      #expect(newKeys.dim(2) == 54)

      // Prefix keys are bit-identical; values are only shifted, never rotated.
      let prefixKeys = newKeys[.ellipsis, 0..<10, 0...].asArray(Float.self)
      let expectedPrefix = beforeKeys[layer][.ellipsis, 0..<10, 0...].asArray(Float.self)
      #expect(prefixKeys == expectedPrefix)

      // The suffix, freshly RoPE-encoded at its shifted positions 10..<54.
      let expectedSuffix = NativeLeylineRoPE.forward(
        bases[layer][.ellipsis, 20..., 0...], positions: Array(10..<54), theta: theta, dim: dim,
        traditional: true)
      let actualSuffix = newKeys[.ellipsis, 10..., 0...].asArray(Float.self)
      #expect(
        Self.close(actualSuffix, expectedSuffix.asArray(Float.self)),
        "layer \(layer) suffix must match fresh RoPE at shifted positions")

      // Values are only shifted, never rotated: [0,10) then [20,64) with unchanged bytes.
      let expectedValues = concatenated(
        [beforeValues[layer][.ellipsis, 0..<10, 0...], beforeValues[layer][.ellipsis, 20..., 0...]],
        axis: 2)
      #expect(newValues.asArray(Float.self) == expectedValues.asArray(Float.self))
    }
  }

  @Test func neoXHalfSplitSpliceMatchesFreshRoPE() throws {
    let directive = LeylineKVDirective(
      kind: .spliceDelete, startToken: 24, endToken: 40, reason: "NeoX splice")
    let (caches, bases, _, _, theta, dim) = try splicedCache(
      traditional: false, directive: directive)
    _ = try NativeLeylineKVSplicer.spliceInPlace(
      caches: caches, directives: [directive], ropeTheta: theta, headDim: dim, traditional: false)
    let cache = caches[0]
    let newKeys = cache.state[0]
    #expect(newKeys.dim(2) == 48)
    let expectedSuffix = NativeLeylineRoPE.forward(
      bases[0][.ellipsis, 40..., 0...], positions: Array(24..<48), theta: theta, dim: dim,
      traditional: false)
    let actualSuffix = newKeys[.ellipsis, 24..., 0...].asArray(Float.self)
    #expect(Self.close(actualSuffix, expectedSuffix.asArray(Float.self)))
  }

  @Test func prefixTrimShiftsEverythingAndRotates() throws {
    let directive = LeylineKVDirective(
      kind: .prefixTrim, startToken: 0, endToken: 8, reason: "context shift")
    let (caches, bases, _, _, theta, dim) = try splicedCache(
      traditional: true, directive: directive)
    _ = try NativeLeylineKVSplicer.spliceInPlace(
      caches: caches, directives: [directive], ropeTheta: theta, headDim: dim, traditional: true)
    let cache = caches[0]
    #expect(cache.offset == 56)
    let newKeys = cache.state[0]
    let expected = NativeLeylineRoPE.forward(
      bases[0][.ellipsis, 8..., 0...], positions: Array(0..<56), theta: theta, dim: dim,
      traditional: true)
    #expect(Self.close(newKeys.asArray(Float.self), expected.asArray(Float.self)))
  }

  @Test func multipleDisjointDirectivesCompose() throws {
    let directives = [
      LeylineKVDirective(kind: .spliceDelete, startToken: 5, endToken: 8, reason: "a"),
      LeylineKVDirective(kind: .spliceDelete, startToken: 20, endToken: 25, reason: "b"),
    ]
    let (caches, bases, _, _, theta, dim) = try splicedCache(
      traditional: true, directive: directives[0])
    _ = try NativeLeylineKVSplicer.spliceInPlace(
      caches: caches, directives: directives, ropeTheta: theta, headDim: dim, traditional: true)
    #expect(caches[0].offset == 56)  // 64 - 3 - 5
    // Survivors in new order: [0,1,2,3,4] [8..<20 -> 5..<17] [25..<64 -> 17..<56]
    let survivors = concatenated(
      [
        bases[0][.ellipsis, 0..<5, 0...],
        bases[0][.ellipsis, 8..<20, 0...],
        bases[0][.ellipsis, 25..<64, 0...],
      ], axis: 2)
    var shifted: [Int] = []
    shifted.append(contentsOf: 0..<5)
    shifted.append(contentsOf: 5..<17)
    shifted.append(contentsOf: 17..<56)
    let expected = NativeLeylineRoPE.forward(
      survivors, positions: shifted, theta: theta, dim: dim, traditional: true)
    #expect(Self.close(caches[0].state[0].asArray(Float.self), expected.asArray(Float.self)))
  }

  @Test func overlappingOutOfBoundsAndUnsortedDirectivesFailClosed() throws {
    let directive = LeylineKVDirective(
      kind: .spliceDelete, startToken: 10, endToken: 20, reason: "x")
    let (caches, _, _, _, theta, dim) = try splicedCache(
      traditional: true, directive: directive)

    let overlapping = [
      directive,
      LeylineKVDirective(kind: .spliceDelete, startToken: 15, endToken: 25, reason: "overlap"),
    ]
    #expect(throws: NativeLeylineKVSplicer.SpliceError.overlappingDirectives) {
      try NativeLeylineKVSplicer.spliceInPlace(
        caches: caches, directives: overlapping, ropeTheta: theta, headDim: dim, traditional: true)
    }

    let outOfBounds = [
      LeylineKVDirective(kind: .spliceDelete, startToken: 10, endToken: 200, reason: "oob"),
    ]
    #expect(throws: NativeLeylineKVSplicer.SpliceError.outOfBounds(directive: outOfBounds[0], offset: 64)) {
      try NativeLeylineKVSplicer.spliceInPlace(
        caches: caches, directives: outOfBounds, ropeTheta: theta, headDim: dim, traditional: true)
    }

    let unsorted = [
      LeylineKVDirective(kind: .spliceDelete, startToken: 20, endToken: 30, reason: "later"),
      LeylineKVDirective(kind: .spliceDelete, startToken: 5, endToken: 8, reason: "earlier"),
    ]
    #expect(throws: NativeLeylineKVSplicer.SpliceError.unsortedDirectives) {
      try NativeLeylineKVSplicer.spliceInPlace(
        caches: caches, directives: unsorted, ropeTheta: theta, headDim: dim, traditional: true)
    }

    let badSpan = [LeylineKVDirective(kind: .spliceDelete, startToken: 20, endToken: 10, reason: "bad")]
    #expect(throws: NativeLeylineKVSplicer.SpliceError.invalidSpan(directive: badSpan[0])) {
      try NativeLeylineKVSplicer.spliceInPlace(
        caches: caches, directives: badSpan, ropeTheta: theta, headDim: dim, traditional: true)
    }

    let badPrefix = [LeylineKVDirective(kind: .prefixTrim, startToken: 3, endToken: 8, reason: "bad")]
    #expect(throws: NativeLeylineKVSplicer.SpliceError.prefixTrimNotAtZero(directive: badPrefix[0])) {
      try NativeLeylineKVSplicer.spliceInPlace(
        caches: caches, directives: badPrefix, ropeTheta: theta, headDim: dim, traditional: true)
    }
  }
}
