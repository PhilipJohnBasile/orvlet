// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

// Run with: node packages/desktop/scripts/run-orvlet-engine-swift.mjs test --filter NativeGDNInterleavedPrefillRow2252Tests
// specs/orvlet-engine-gdn-interleaved-prefill-row-2252.md: the interleaved GDN prefill step over
// 2048 tokens and 32 heads is at least 1.4x faster than the pinned single-recurrence kernel with a
// bitwise-equal output state.

import Foundation
import MLX
import MLXLMCommon
import Testing
@testable import OrvletEngine

@Suite(.serialized) struct NativeGDNInterleavedPrefillRow2252Tests {
  init() { MetalLibraryAnchor.register }

  /// The row's shape: 2048-token prefill, 32 value heads, GQA 16 key heads, 192/128 head dims
  /// (the Qwen3.5-family GDN geometry).
  private enum Shape {
    static let batch = 1
    static let tokens = 2048
    static let keyHeads = 16
    static let valueHeads = 32
    static let keyDim = 192
    static let valueDim = 128
    static let dtype = DType.float16
  }

  /// Deterministic, bounded inputs (no NaN/Inf under float16) shared by both paths.
  private func inputs() -> (q: MLXArray, k: MLXArray, v: MLXArray, a: MLXArray, b: MLXArray,
    aLog: MLXArray, dtBias: MLXArray)
  {
    let qk = sin(MLXArray(Int32(0) ..< Int32(Shape.batch * Shape.tokens * Shape.keyHeads * Shape.keyDim))
      .reshaped(Shape.batch, Shape.tokens, Shape.keyHeads, Shape.keyDim) * Float32(0.017))
      * MLXArray(Float32(0.5))
    let qkHalf = qk.asType(Shape.dtype)
    let v = cos(MLXArray(Int32(0) ..< Int32(Shape.batch * Shape.tokens * Shape.valueHeads * Shape.valueDim))
      .reshaped(Shape.batch, Shape.tokens, Shape.valueHeads, Shape.valueDim) * Float32(0.011))
      * MLXArray(Float32(0.5))
    let vHalf = v.asType(Shape.dtype)
    let a = (sin(MLXArray(Int32(0) ..< Int32(Shape.batch * Shape.tokens * Shape.valueHeads))
      .reshaped(Shape.batch, Shape.tokens, Shape.valueHeads) * Float32(0.031)) * MLXArray(Float32(0.25)))
      .asType(Shape.dtype)
    let b = (cos(MLXArray(Int32(0) ..< Int32(Shape.batch * Shape.tokens * Shape.valueHeads))
      .reshaped(Shape.batch, Shape.tokens, Shape.valueHeads) * Float32(0.013)) * MLXArray(Float32(0.25)))
      .asType(Shape.dtype)
    let aLog = MLXArray([Float32](repeating: -2.5, count: Shape.valueHeads))
    let dtBias = MLXArray([Float32](repeating: 0.125, count: Shape.valueHeads))
    eval(qkHalf, vHalf, a, b, aLog, dtBias)
    return (qkHalf, qkHalf, vHalf, a, b, aLog, dtBias)
  }

  private func bitwise(_ left: MLXArray, _ right: MLXArray, _ label: String) {
    #expect(left.shape == right.shape, "\(label) shape \(left.shape) vs \(right.shape)")
    let equal = (left .== right).all()
    eval(equal)
    #expect(equal.item(Bool.self), "\(label) not bitwise equal")
  }

  @Test func interleavedStepIsAdmittedForTheRowShapeAndRefusesWhatItCannotServe() {
    let input = inputs()
    #expect(NativeGDNInterleavedPrefill.admits(q: input.q, k: input.k, v: input.v, state: nil,
      tokens: Shape.tokens))
    #expect(NativeGDNInterleavedPrefill.recurrencesPerLane == 4)
    // A single-token (decode) step keeps the pinned path.
    #expect(!NativeGDNInterleavedPrefill.admits(q: input.q[0..., ..<1], k: input.k[0..., ..<1],
      v: input.v[0..., ..<1], state: nil, tokens: 1))
    // A key dimension that is not a multiple of 32 cannot split over the 32 dk lanes.
    let oddDim = input.q[0 ..< 1, 0 ..< 1, 0 ..< 1, 0 ..< 48]
    #expect(!NativeGDNInterleavedPrefill.admits(q: oddDim, k: oddDim, v: input.v, state: nil,
      tokens: Shape.tokens))
    // A value-head count that is not a multiple of four cannot form the four-chain groups.
    let oddHeads = input.v[0..., 0..., 0 ..< 30, 0...]
    #expect(!NativeGDNInterleavedPrefill.admits(q: input.q, k: input.k, v: oddHeads, state: nil,
      tokens: Shape.tokens))
    // A state of the wrong geometry or precision keeps the pinned path.
    let wrongState = MLXArray.zeros([1, Shape.valueHeads, Shape.valueDim, Shape.keyDim])
    #expect(!NativeGDNInterleavedPrefill.admits(q: input.q, k: input.k, v: input.v,
      state: wrongState.asType(.float16), tokens: Shape.tokens))
  }

  @Test func outputStateIsBitwiseEqualToTheSingleRecurrenceKernel() {
    let input = inputs()
    let reference = gatedDeltaUpdate(q: input.q, k: input.k, v: input.v, a: input.a, b: input.b,
      aLog: input.aLog, dtBias: input.dtBias, state: nil, mask: nil, useKernel: true)
    let interleaved = try! #require(NativeGDNInterleavedPrefill.gatedDeltaUpdate(q: input.q,
      k: input.k, v: input.v, a: input.a, b: input.b, aLog: input.aLog, dtBias: input.dtBias,
      state: nil))
    bitwise(interleaved.0, reference.0, "y")
    bitwise(interleaved.1, reference.1, "state")

    // Also from a carried state (a later chunk of the same prefill).
    let carried = reference.1.asType(.float32)
    let nextQ = (input.q * MLXArray(Float32(0.99))).asType(Shape.dtype)
    let nextReference = gatedDeltaUpdate(q: nextQ, k: nextQ, v: input.v, a: input.a, b: input.b,
      aLog: input.aLog, dtBias: input.dtBias, state: carried, mask: nil, useKernel: true)
    let nextInterleaved = try! #require(NativeGDNInterleavedPrefill.gatedDeltaUpdate(q: nextQ,
      k: nextQ, v: input.v, a: input.a, b: input.b, aLog: input.aLog, dtBias: input.dtBias,
      state: carried))
    bitwise(nextInterleaved.0, nextReference.0, "y from carried state")
    bitwise(nextInterleaved.1, nextReference.1, "state from carried state")
  }

  @Test func interleavedStepSpeedIsAtLeastOnePointFourTimesTheSingleRecurrenceKernel() {
    let input = inputs()
    // Warm both paths (kernel JIT) before timing.
    let warmSingle = gatedDeltaUpdate(q: input.q, k: input.k, v: input.v, a: input.a, b: input.b,
      aLog: input.aLog, dtBias: input.dtBias, state: nil, mask: nil, useKernel: true)
    eval(warmSingle.0, warmSingle.1)
    let warmInterleaved = try! #require(NativeGDNInterleavedPrefill.gatedDeltaUpdate(q: input.q,
      k: input.k, v: input.v, a: input.a, b: input.b, aLog: input.aLog, dtBias: input.dtBias,
      state: nil))
    eval(warmInterleaved.0, warmInterleaved.1)

    func bestOfFive(_ body: () -> (MLXArray, MLXArray)) -> Double {
      var best = Double.infinity
      for _ in 0 ..< 5 {
        let start = DispatchTime.now().uptimeNanoseconds
        let out = body()
        eval(out.0, out.1)
        best = min(best, Double(DispatchTime.now().uptimeNanoseconds - start) / 1e6)
      }
      return best
    }

    let single = bestOfFive {
      let out = gatedDeltaUpdate(q: input.q, k: input.k, v: input.v, a: input.a, b: input.b,
        aLog: input.aLog, dtBias: input.dtBias, state: nil, mask: nil, useKernel: true)
      return (out.0, out.1)
    }
    let interleaved = bestOfFive {
      NativeGDNInterleavedPrefill.gatedDeltaUpdate(q: input.q, k: input.k, v: input.v, a: input.a,
        b: input.b, aLog: input.aLog, dtBias: input.dtBias, state: nil)!
    }
    let speedup = single / interleaved
    print(String(format: "[row2252] GDN prefill %d tokens, %d heads: single-recurrence %.2f ms, "
      + "interleaved(4) %.2f ms, speedup %.2fx", Shape.tokens, Shape.valueHeads, single,
      interleaved, speedup))
    #expect(speedup >= 1.4, "interleaved step is only \(speedup)x the single-recurrence kernel (need >= 1.4x)")
  }
}
