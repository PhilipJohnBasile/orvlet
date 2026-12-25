// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import MLXLMCommon
import Testing
@testable import OrvletEngine

/// Row 2267 fused 8-bit decode attention (specs/orvlet-engine-cache-and-reasoning.md, "Fused 8-bit
/// decode attention"): equivalence of the Metal kernel with the pinned quantized attention and the
/// 16-bit reference, cache-wrapper behaviour, and an opt-in kernel micro-benchmark.
@Suite(.serialized) struct Row2267FusedInt8DecodeTests {
  init() { MetalLibraryAnchor.register }

  private static func rms(_ a: MLXArray, _ b: MLXArray) -> Float {
    let diff = a.asType(.float32) - b.asType(.float32)
    let denominator = sqrt(mean(b.asType(.float32) * b.asType(.float32)))
    return (sqrt(mean(diff * diff)) / maximum(denominator, MLXArray(Float(1e-9)))).item(Float.self)
  }

  private func fill(_ cache: NativeFusedInt8KVCache, kvHeads: Int, headDim: Int, tokens: Int, seed: UInt64,
    dtype: DType) -> (MLXArray, MLXArray) {
    let keys = (MLXRandom.normal([1, kvHeads, tokens, headDim], key: MLXRandom.key(seed)) * 2).asType(dtype)
    let values = MLXRandom.normal([1, kvHeads, tokens, headDim], key: MLXRandom.key(seed + 1)).asType(dtype)
    _ = cache.updateQuantized(keys: keys, values: values)
    return (keys, values)
  }

  private func check(headDim: Int, group: Int, kvHeads: Int, repeats: Int, tokens: Int, dtype: DType,
    blockTokens: Int = 512) throws {
    let cache = NativeFusedInt8KVCache(groupSize: group)
    let (keys, values) = fill(cache, kvHeads: kvHeads, headDim: headDim, tokens: tokens, seed: 2267, dtype: dtype)
    let queries = (MLXRandom.normal([1, kvHeads * repeats, 1, headDim], key: MLXRandom.key(7)) * 1.5).asType(dtype)
    let scale = 1 / Float(headDim).squareRoot()
    // Append one more token through the cache so the view covers a non-aligned, grown buffer.
    let newKeys = (MLXRandom.normal([1, kvHeads, 1, headDim], key: MLXRandom.key(11)) * 2).asType(dtype)
    let newValues = MLXRandom.normal([1, kvHeads, 1, headDim], key: MLXRandom.key(12)).asType(dtype)
    let (qk, qv) = cache.updateQuantized(keys: newKeys, values: newValues)
    let fused = try #require(NativeFusedInt8KVAttention.decode(
      queries: queries, keys: qk, values: qv, scale: scale, group: group, blockTokens: blockTokens))
    let scalar = try #require(NativeFusedInt8KVAttention.decode(
      queries: queries, keys: qk, values: qv, scale: scale, group: group, blockTokens: blockTokens, matrix: false))
    let generic = quantizedScaledDotProductAttention(
      queries: queries, quantizedKeys: qk, quantizedValues: qv, scale: scale, mask: .none,
      groupSize: group, bits: 8, mode: .affine)
    let fullKeys = concatenated([keys, newKeys], axis: 2)
    let fullValues = concatenated([values, newValues], axis: 2)
    let reference = MLXFast.scaledDotProductAttention(
      queries: queries, keys: fullKeys, values: fullValues, scale: scale, mask: .none)
    eval(fused, scalar, generic, reference)
    #expect(Self.rms(scalar, generic) < (dtype == .float32 ? 1e-4 : (dtype == .bfloat16 ? 2e-2 : 6e-3)),
      "scalar kernel vs generic")
    #expect(fused.shape == generic.shape && fused.dtype == dtype)
    let toGeneric = Self.rms(fused, generic)
    let toReference = Self.rms(fused, reference)
    print("[row 2267] fused d\(headDim) g\(group) kv\(kvHeads)x\(repeats) T\(tokens + 1) \(dtype): "
      + "vs quantized-generic \(toGeneric), vs fp reference \(toReference)")
    // Same codes, same math: only summation order and exp2 differ from the pinned path.
    #expect(toGeneric < (dtype == .float32 ? 1e-4 : (dtype == .bfloat16 ? 2e-2 : 6e-3)), "fused vs generic \(toGeneric)")
    // The reference is the unquantized cache, so the bound is the 8-bit quantization error.
    #expect(toReference < 0.03, "fused vs fp reference \(toReference)")
  }

  @Test func matchesThePinnedQuantizedAttentionAndTheFullPrecisionReference() throws {
    try check(headDim: 128, group: 32, kvHeads: 8, repeats: 7, tokens: 4_000, dtype: .float16)
    try check(headDim: 128, group: 32, kvHeads: 8, repeats: 7, tokens: 4_000, dtype: .bfloat16)
    try check(headDim: 128, group: 32, kvHeads: 4, repeats: 6, tokens: 1_500, dtype: .float32)
  }

  @Test func coversOtherGroupsHeadWidthsAndShortOrOddHistories() throws {
    try check(headDim: 128, group: 64, kvHeads: 2, repeats: 4, tokens: 777, dtype: .float16)
    try check(headDim: 128, group: 128, kvHeads: 2, repeats: 4, tokens: 300, dtype: .float16)
    try check(headDim: 256, group: 32, kvHeads: 2, repeats: 4, tokens: 1_023, dtype: .float16)
    try check(headDim: 128, group: 32, kvHeads: 4, repeats: 1, tokens: 5, dtype: .float16)
    try check(headDim: 128, group: 32, kvHeads: 8, repeats: 7, tokens: 1, dtype: .float16)
    try check(headDim: 128, group: 32, kvHeads: 8, repeats: 7, tokens: 40_000, dtype: .float16, blockTokens: 256)
  }

  @Test func aPrefillChunkMatchesThePinnedQuantizedAttention() throws {
    for dtype in [DType.float16, .bfloat16] {
      let cache = NativeFusedInt8KVCache(groupSize: 32)
      _ = fill(cache, kvHeads: 8, headDim: 128, tokens: 900, seed: 77, dtype: dtype)
      let queries = MLXRandom.normal([1, 56, 96, 128], key: MLXRandom.key(5)).asType(dtype)
      let newKeys = (MLXRandom.normal([1, 8, 96, 128], key: MLXRandom.key(6)) * 2).asType(dtype)
      let newValues = MLXRandom.normal([1, 8, 96, 128], key: MLXRandom.key(7)).asType(dtype)
      let mirror = NativeFusedInt8KVCache(groupSize: 32)
      mirror.state = cache.state
      mirror.metaState = cache.metaState
      let scale: Float = 0.088
      let fused = cache.updateAndAttend(queries: queries, keys: newKeys, values: newValues, scale: scale, mask: .causal)
      NativeFusedInt8KVCache.fusedPrefillEnabled = false
      defer { NativeFusedInt8KVCache.fusedPrefillEnabled = true }
      let pinned = mirror.updateAndAttend(queries: queries, keys: newKeys, values: newValues, scale: scale, mask: .causal)
      eval(fused, pinned)
      let difference = Self.rms(fused, pinned)
      print("[row 2267] prefill chunk \(dtype): fused vs pinned \(difference)")
      #expect(fused.shape == pinned.shape && difference < (dtype == .bfloat16 ? 2e-2 : 6e-3), "\(difference)")
    }
  }

  @Test func aDecodeTailGivesTheSameAnswersAndTheSameFlushedStateAsPerTokenQuantization() throws {
    for dtype in [DType.float16, .bfloat16] {
      let steps = 150 // crosses two tail flushes
      func run(tail: Bool) -> ([MLXArray], [MLXArray], Int) {
        NativeFusedInt8KVCache.tailEnabled = tail
        defer { NativeFusedInt8KVCache.tailEnabled = false }
        let cache = NativeFusedInt8KVCache(groupSize: 32)
        _ = fill(cache, kvHeads: 8, headDim: 128, tokens: 900, seed: 41, dtype: dtype)
        var outputs: [MLXArray] = []
        for step in 0..<steps {
          let q = (MLXRandom.normal([1, 56, 1, 128], key: MLXRandom.key(UInt64(1000 + step))) * 1.5).asType(dtype)
          let k = (MLXRandom.normal([1, 8, 1, 128], key: MLXRandom.key(UInt64(2000 + step))) * 2).asType(dtype)
          let v = MLXRandom.normal([1, 8, 1, 128], key: MLXRandom.key(UInt64(3000 + step))).asType(dtype)
          let out = cache.updateAndAttend(queries: q, keys: k, values: v, scale: 0.088, mask: .none)
          eval(out)
          outputs.append(out)
        }
        let offset = cache.offset
        let state = cache.state
        eval(state)
        return (outputs, state, offset)
      }
      let (withTail, tailState, tailOffset) = run(tail: true)
      let (without, plainState, plainOffset) = run(tail: false)
      #expect(tailOffset == 900 + steps && plainOffset == 900 + steps)
      var worst: Float = 0
      for (a, b) in zip(withTail, without) { worst = max(worst, Self.rms(a, b)) }
      print("[row 2267] tail vs per-token \(dtype): worst step RMS \(worst), state arrays \(tailState.count)")
      #expect(worst < (dtype == .bfloat16 ? 2e-2 : 6e-3), "worst step \(worst)")
      #expect(tailState.count == plainState.count)
      for (a, b) in zip(tailState, plainState) {
        #expect(a.shape == b.shape && a.dtype == b.dtype)
        #expect(a.asType(.float32).sum().item(Float.self) == b.asType(.float32).sum().item(Float.self),
          "a flushed block quantizes exactly like single tokens")
      }
    }
  }

  @Test func coversNothingItCannotDoSoThePinnedPathStillRuns() {
    #expect(NativeFusedInt8KVAttention.geometry(headDim: 64, group: 32, queryHeads: 8, kvHeads: 2) != nil)
    #expect(NativeFusedInt8KVAttention.geometry(headDim: 96, group: 32, queryHeads: 8, kvHeads: 2) == nil)
    #expect(NativeFusedInt8KVAttention.geometry(headDim: 128, group: 32, queryHeads: 9, kvHeads: 2) == nil)
    #expect(NativeFusedInt8KVAttention.geometry(headDim: 128, group: 32, queryHeads: 56, kvHeads: 8) != nil)
    let cache = NativeFusedInt8KVCache(groupSize: 32)
    _ = fill(cache, kvHeads: 2, headDim: 128, tokens: 64, seed: 3, dtype: .float16)
    // A multi-token query (prefill or verification) must go through the pinned path.
    let queries = MLXRandom.normal([1, 4, 8, 128], key: MLXRandom.key(5)).asType(.float16)
    let keys = MLXRandom.normal([1, 2, 8, 128], key: MLXRandom.key(6)).asType(.float16)
    let output = cache.updateAndAttend(queries: queries, keys: keys, values: keys, scale: 0.1, mask: .causal)
    eval(output)
    #expect(output.shape == [1, 4, 8, 128])
  }

  /// Exact FP32 dequantized reference for GQA decode (supports optional sliding window and sinks).
  private static func fp32DequantizedReference(
    queries: MLXArray, keys: (MLXArray, MLXArray, MLXArray?), values: (MLXArray, MLXArray, MLXArray?),
    scale: Float, group: Int, signedCodes: Bool = false, windowSize: Int? = nil, sinks: MLXArray? = nil
  ) -> MLXArray {
    let b = queries.dim(0), qHeads = queries.dim(1), headDim = queries.dim(3)
    let kvHeads = keys.0.dim(1), total = keys.0.dim(2)
    let repeats = qHeads / kvHeads
    let kDeq: MLXArray
    let vDeq: MLXArray
    if signedCodes {
      // Unpack int8 codes (-128...127) in Swift for exact reference
      let kw = keys.0.asArray(UInt32.self)
      let vw = values.0.asArray(UInt32.self)
      let ks = keys.1.asType(.float32).asArray(Float.self)
      let vs = values.1.asType(.float32).asArray(Float.self)
      let groups = headDim / group
      var kArr = [Float](repeating: 0, count: b * kvHeads * total * headDim)
      var vArr = [Float](repeating: 0, count: b * kvHeads * total * headDim)
      for row in 0..<(b * kvHeads * total) {
        for d in 0..<headDim {
          let w = kw[row * (headDim / 4) + (d / 4)]
          let byte = Int8(bitPattern: UInt8((w >> ((d % 4) * 8)) & 0xFF))
          kArr[row * headDim + d] = Float(byte) * ks[row * groups + (d / group)]
          let vwWord = vw[row * (headDim / 4) + (d / 4)]
          let vByte = Int8(bitPattern: UInt8((vwWord >> ((d % 4) * 8)) & 0xFF))
          vArr[row * headDim + d] = Float(vByte) * vs[row * groups + (d / group)]
        }
      }
      kDeq = MLXArray(kArr, [b, kvHeads, total, headDim])
      vDeq = MLXArray(vArr, [b, kvHeads, total, headDim])
    } else {
      kDeq = dequantized(keys.0, scales: keys.1, biases: keys.2, groupSize: group, bits: 8, mode: .affine).asType(.float32)
      vDeq = dequantized(values.0, scales: values.1, biases: values.2, groupSize: group, bits: 8, mode: .affine).asType(.float32)
    }
    let start = (windowSize != nil && windowSize! > 0 && total > windowSize!) ? (total - windowSize!) : 0
    let kWin = start > 0 ? kDeq[0..., 0..., start..<total, 0...] : kDeq
    let vWin = start > 0 ? vDeq[0..., 0..., start..<total, 0...] : vDeq
    let kExp = repeats == 1 ? kWin : MLX.repeated(kWin, count: repeats, axis: 1)
    let vExp = repeats == 1 ? vWin : MLX.repeated(vWin, count: repeats, axis: 1)
    let q32 = queries.asType(.float32)
    let scores = MLX.matmul(q32, kExp.transposed(0, 1, 3, 2)) * scale
    let probs: MLXArray
    if let sinks {
      let sinkCol = sinks.asType(.float32).reshaped([1, qHeads, 1, 1])
      let sinkBroadcast = MLX.broadcast(sinkCol, to: [b, qHeads, 1, 1])
      let combined = concatenated([scores, sinkBroadcast], axis: -1)
      let allProbs = MLX.softmax(combined, axis: -1)
      probs = allProbs[0..., 0..., 0..., 0..<kWin.dim(2)]
    } else {
      probs = MLX.softmax(scores, axis: -1)
    }
    return MLX.matmul(probs, vExp).asType(queries.dtype)
  }

  @Test func v2SplitKAndSinglePassParityAcrossContextsHeadDimsGroupsAndGQARepeats() throws {
    let cases: [(tokens: Int, headDim: Int, group: Int, kvHeads: Int, repeats: Int, dtype: DType)] = [
      (128, 128, 32, 2, 4, .float16),
      (128, 64, 32, 2, 8, .float16),
      (4_096, 128, 32, 2, 6, .float16),
      (4_096, 128, 64, 2, 8, .bfloat16),
      (16_384, 128, 32, 2, 8, .float16),
      (16_384, 256, 64, 2, 4, .float16),
      (32_768, 128, 32, 2, 6, .float16),
      (32_768, 256, 32, 2, 8, .bfloat16),
      (65_536, 128, 32, 2, 8, .float16),
      (65_536, 128, 64, 2, 4, .bfloat16),
      (4_096, 128, 32, 1, 12, .float16), // exercises v2 scalar fallback for repeats > 8
    ]
    for (idx, c) in cases.enumerated() {
      let keys = (MLXRandom.normal([1, c.kvHeads, c.tokens, c.headDim], key: MLXRandom.key(UInt64(500 + idx * 3))) * 1.5).asType(c.dtype)
      let values = MLXRandom.normal([1, c.kvHeads, c.tokens, c.headDim], key: MLXRandom.key(UInt64(501 + idx * 3))).asType(c.dtype)
      let queries = (MLXRandom.normal([1, c.kvHeads * c.repeats, 1, c.headDim], key: MLXRandom.key(UInt64(502 + idx * 3))) * 1.2).asType(c.dtype)
      let cache = NativeFusedInt8KVCache(groupSize: c.group)
      let (qk, qv) = cache.updateQuantized(keys: keys, values: values)
      let scale = 1.0 / Float(c.headDim).squareRoot()
      let got = try #require(NativeFusedInt8KVAttention.decodeV2(
        queries: queries, keys: qk, values: qv, scale: scale, group: c.group))
      let ref = Self.fp32DequantizedReference(queries: queries, keys: qk, values: qv, scale: scale, group: c.group)
      eval(got, ref)
      #expect(got.shape == [1, c.kvHeads * c.repeats, 1, c.headDim] && got.dtype == c.dtype)
      let maxAbsDiff = MLX.max(MLX.abs(got.asType(.float32) - ref.asType(.float32))).item(Float.self)
      let limit: Float = c.dtype == .bfloat16 ? 5e-3 : 2e-3
      print("[row 2267 v2] T=\(c.tokens) d=\(c.headDim) g=\(c.group) r=\(c.repeats) \(c.dtype): maxAbsDiff=\(maxAbsDiff)")
      #expect(maxAbsDiff.isFinite && maxAbsDiff < limit,
        "case \(c) maxAbsDiff=\(maxAbsDiff) >= \(limit)")
    }
  }

  @Test func v2SupportsSymmetricInt8SlidingWindowRoPEAndExtremeLogitsWithSinks() throws {
    let kvHeads = 2, repeats = 4, qHeads = kvHeads * repeats, headDim = 128, group = 32, tokens = 5_000
    let scale = 1.0 / Float(headDim).squareRoot()

    // 1. Symmetric INT8 (biases == nil, signed int8 codes)
    let rawK = (MLXRandom.normal([1, kvHeads, tokens, headDim], key: MLXRandom.key(901)) * 2.0).asType(.float16)
    let rawV = (MLXRandom.normal([1, kvHeads, tokens, headDim], key: MLXRandom.key(902)) * 1.5).asType(.float16)
    let q = MLXRandom.normal([1, qHeads, 1, headDim], key: MLXRandom.key(903)).asType(.float16)
    func packSignedInt8(_ t: MLXArray) -> (MLXArray, MLXArray, MLXArray?) {
      let grouped = t.asType(.float32).reshaped([1, kvHeads, tokens, headDim / group, group])
      let amax = maximum(MLX.max(MLX.abs(grouped), axis: -1, keepDims: true), MLXArray(Float(1e-6)))
      let sc = (amax / 127.0).asType(.float16)
      let qInts = MLX.clip(MLX.round(grouped / sc.asType(.float32)), min: -127, max: 127).asType(.int8)
      let flat = qInts.reshaped([1, kvHeads, tokens, headDim]).asArray(Int8.self)
      var words = [UInt32](repeating: 0, count: flat.count / 4)
      for i in 0..<words.count {
        let b0 = UInt32(UInt8(bitPattern: flat[i * 4 + 0]))
        let b1 = UInt32(UInt8(bitPattern: flat[i * 4 + 1])) << 8
        let b2 = UInt32(UInt8(bitPattern: flat[i * 4 + 2])) << 16
        let b3 = UInt32(UInt8(bitPattern: flat[i * 4 + 3])) << 24
        words[i] = b0 | b1 | b2 | b3
      }
      return (MLXArray(words, [1, kvHeads, tokens, headDim / 4]), sc.reshaped([1, kvHeads, tokens, headDim / group]), nil)
    }
    let symK = packSignedInt8(rawK)
    let symV = packSignedInt8(rawV)
    let symGot = try #require(NativeFusedInt8KVAttention.decodeV2(
      queries: q, keys: symK, values: symV, scale: scale, group: group, signedCodes: true))
    let symRef = Self.fp32DequantizedReference(
      queries: q, keys: symK, values: symV, scale: scale, group: group, signedCodes: true)
    eval(symGot, symRef)
    let symDiff = MLX.max(MLX.abs(symGot.asType(.float32) - symRef.asType(.float32))).item(Float.self)
    #expect(symDiff.isFinite && symDiff < 2e-3, "symmetric int8 maxAbsDiff=\(symDiff)")

    // 2. Extreme logits + attention sinks + sliding window (zero NaN/Inf)
    let extremeQ = (MLXRandom.normal([1, qHeads, 1, headDim], key: MLXRandom.key(904)) * 200.0).asType(.float16)
    let extremeK = (MLXRandom.normal([1, kvHeads, tokens, headDim], key: MLXRandom.key(905)) * 200.0).asType(.float16)
    let cache = NativeFusedInt8KVCache(groupSize: group)
    let (ek, ev) = cache.updateQuantized(keys: extremeK, values: rawV)
    let sinks = MLXArray([Float](repeating: 4.5, count: qHeads), [qHeads])
    let winGot = try #require(NativeFusedInt8KVAttention.decodeV2(
      queries: extremeQ, keys: ek, values: ev, scale: scale, group: group, windowSize: 512, sinks: sinks))
    let winRef = Self.fp32DequantizedReference(
      queries: extremeQ, keys: ek, values: ev, scale: scale, group: group, windowSize: 512, sinks: sinks)
    eval(winGot, winRef)
    let winVals = winGot.asType(.float32).asArray(Float.self)
    let allFinite = winVals.allSatisfy { $0.isFinite }
    #expect(allFinite, "extreme logits + sinks produced NaN/Inf")
    let winDiff = MLX.max(MLX.abs(winGot.asType(.float32) - winRef.asType(.float32))).item(Float.self)
    #expect(winDiff < 2e-3, "extreme + sink + window maxAbsDiff=\(winDiff)")

    // 3. NativeFusedInt8KVCache sliding-window + RoPE integration via makeMask + updateAndAttend
    let ropeCache = NativeFusedInt8KVCache(groupSize: group)
    let preK = MLXFast.RoPE(rawK[0..., 0..., 0..<1024, 0...], dimensions: headDim, traditional: false, base: 10000.0, scale: 1.0, offset: 0)
    _ = ropeCache.updateQuantized(keys: preK, values: rawV[0..., 0..., 0..<1024, 0...])
    let stepQ = MLXFast.RoPE(q, dimensions: headDim, traditional: false, base: 10000.0, scale: 1.0, offset: ropeCache.offset)
    let stepK = MLXFast.RoPE(rawK[0..., 0..., 1024..<1025, 0...], dimensions: headDim, traditional: false, base: 10000.0, scale: 1.0, offset: ropeCache.offset)
    let stepV = rawV[0..., 0..., 1024..<1025, 0...]
    let maskMode = ropeCache.makeMask(n: 1, windowSize: 256, returnArray: false)
    let cacheOut = ropeCache.updateAndAttend(queries: stepQ, keys: stepK, values: stepV, scale: scale, mask: maskMode)
    eval(cacheOut)
    let state = try #require(ropeCache.getQuantizedState())
    let cacheRef = Self.fp32DequantizedReference(
      queries: stepQ, keys: state.0, values: state.1, scale: scale, group: group, windowSize: 256)
    eval(cacheRef)
    let cacheDiff = MLX.max(MLX.abs(cacheOut.asType(.float32) - cacheRef.asType(.float32))).item(Float.self)
    #expect(cacheDiff.isFinite && cacheDiff < 2e-3, "cache sliding-window + RoPE diff=\(cacheDiff)")
  }

  @Test func theWrapperKeepsOffsetStateTrimAndCopyOfThePinnedCache() throws {
    let cache = NativeFusedInt8KVCache(groupSize: 32)
    _ = fill(cache, kvHeads: 2, headDim: 128, tokens: 100, seed: 9, dtype: .float16)
    #expect(cache.offset == 100 && cache.isTrimmable)
    #expect(cache.metaState.count == 4 && cache.metaState[2] == "32" && cache.metaState[3] == "8")
    #expect(cache.trim(30) == 30 && cache.offset == 70)
    let copy = try #require(cache.copy() as? NativeFusedInt8KVCache)
    #expect(copy.offset == 70 && copy.groupSize == 32 && copy.bits == 8)
    #expect(copy.state.count == cache.state.count)
    let restored = NativeFusedInt8KVCache(groupSize: 32)
    restored.state = cache.state
    restored.metaState = cache.metaState
    #expect(restored.offset == 70)
    #expect(cache is QuantizedKVCacheProtocol && cache is KVCacheAttentionProtocol)
  }

  /// Kernel-only timing at a Nanbeige-like geometry (8 key/value heads, 56 query heads, 128 wide):
  /// 16-bit fused SDPA, the pinned quantized path and this kernel over the same history.
  /// Opt-in: `ORVLET_ENGINE_TEST_ROW2267_BENCH=1`.
  @Test(.enabled(if: ProcessInfo.processInfo.environment["ORVLET_ENGINE_TEST_ROW2267_BENCH"] != nil))
  func kernelMicroBenchmark() throws {
    let kvHeads = 8, repeats = 7, headDim = 128
    let tokens = Int(ProcessInfo.processInfo.environment["ORVLET_ENGINE_TEST_ROW2267_BENCH_TOKENS"] ?? "") ?? 65_536
    let dtype = DType.bfloat16
    // Six distinct histories used round-robin, so layers do not re-read one cache-resident buffer.
    let sets = 6
    var fullKeys: [MLXArray] = [], fullValues: [MLXArray] = []
    var quantKeys: [(MLXArray, MLXArray, MLXArray?)] = [], quantValues: [(MLXArray, MLXArray, MLXArray?)] = []
    for set in 0..<sets {
      let keys = (MLXRandom.normal([1, kvHeads, tokens, headDim], key: MLXRandom.key(UInt64(10 + set))) * 2).asType(dtype)
      let values = MLXRandom.normal([1, kvHeads, tokens, headDim], key: MLXRandom.key(UInt64(100 + set))).asType(dtype)
      let cache = NativeFusedInt8KVCache(groupSize: 32)
      let (qk, qv) = cache.updateQuantized(keys: keys, values: values)
      eval(keys, values, qk.0, qk.1, qk.2!, qv.0, qv.1, qv.2!)
      fullKeys.append(keys); fullValues.append(values); quantKeys.append(qk); quantValues.append(qv)
    }
    let queries = MLXRandom.normal([1, kvHeads * repeats, 1, headDim], key: MLXRandom.key(3)).asType(dtype)
    eval(queries)
    func time(_ label: String, layers: Int = 52, _ body: (Int) -> MLXArray) {
      for i in 0..<3 { eval(body(i % sets)) }
      var best = Double.infinity
      for _ in 0..<5 {
        let start = Date()
        var outputs: [MLXArray] = []
        for layer in 0..<layers { outputs.append(body(layer % sets)) }
        eval(outputs)
        best = min(best, Date().timeIntervalSince(start))
      }
      print("[row 2267] bench T=\(tokens) \(label): \(String(format: "%.2f", best * 1000)) ms per \(layers) layers")
    }
    time("fp16/bf16 fused SDPA") { i in
      MLXFast.scaledDotProductAttention(queries: queries, keys: fullKeys[i], values: fullValues[i], scale: 0.088,
        mask: .none)
    }
    time("pinned quantized") { i in
      quantizedScaledDotProductAttention(queries: queries, quantizedKeys: quantKeys[i], quantizedValues: quantValues[i],
        scale: 0.088, mask: .none, groupSize: 32, bits: 8, mode: .affine)
    }
    for (sg, splits) in [(2, 16), (2, 32), (2, 64), (4, 16), (4, 24), (4, 32), (4, 64)] {
      time("fused int8 v2 mma sg=\(sg) splits=\(splits)") { i in
        NativeFusedInt8KVAttention.decodeV2(
          queries: queries, keys: quantKeys[i], values: quantValues[i], scale: 0.088, group: 32,
          tChunksOverride: sg, numSplitsOverride: splits, useMatrix: true)!
      }
    }
    time("fused int8 v2 default") { i in
      NativeFusedInt8KVAttention.decode(
        queries: queries, keys: quantKeys[i], values: quantValues[i], scale: 0.088, group: 32)!
    }
    // GQA 8:1 (kvHeads=8, qHeads=64, headDim=128) comparison vs FP16/BF16 SDPA
    let q8 = MLXRandom.normal([1, kvHeads * 8, 1, headDim], key: MLXRandom.key(77)).asType(dtype)
    eval(q8)
    time("GQA 8:1 fp16/bf16 fused SDPA") { i in
      MLXFast.scaledDotProductAttention(queries: q8, keys: fullKeys[i], values: fullValues[i], scale: 0.088, mask: .none)
    }
    time("GQA 8:1 fused int8 v2 default") { i in
      NativeFusedInt8KVAttention.decode(
        queries: q8, keys: quantKeys[i], values: quantValues[i], scale: 0.088, group: 32)!
    }
    for (block, groups, step) in [(2048, 8, 4), (1024, 8, 4)] {
      time("fused int8 v1 scalar block \(block) simdgroups \(groups) step \(step)") { i in
        NativeFusedInt8KVAttention.decode(queries: queries, keys: quantKeys[i], values: quantValues[i], scale: 0.088,
          group: 32, blockTokens: block, simdgroups: groups, tokensPerStep: step, matrix: false)!
      }
    }
  }
}
