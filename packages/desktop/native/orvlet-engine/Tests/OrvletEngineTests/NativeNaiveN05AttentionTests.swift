// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import Metal
import Testing
@testable import OrvletEngine

/// Fused 192/128 decode SDPA (patches/mlx-swift-sdpa-vector-192-128-*) against
/// the independent reference attention, with sinks, window and sparse masks.
@Suite(.serialized)
struct NativeNaiveN05AttentionTests {
  init() { MetalLibraryAnchor.register }

  private static let dtypes: [DType] = [.float32, .float16, .bfloat16]

  private func relativeError(_ a: MLXArray, _ b: MLXArray) -> Float {
    let a32 = a.asType(.float32)
    let b32 = b.asType(.float32)
    let difference = sqrt(sum(square(a32 - b32))).item(Float.self)
    let scale = sqrt(sum(square(b32))).item(Float.self)
    return difference / max(scale, 1e-12)
  }

  private func inputs(
    dtype: DType, heads: Int, kvHeads: Int, queryLength: Int, keyLength: Int, seed: UInt64
  ) -> (MLXArray, MLXArray, MLXArray, MLXArray) {
    let key = MLXRandom.key(seed)
    let parts = MLXRandom.split(key: key, into: 4)
    let q = MLXRandom.normal([1, heads, queryLength, 192], key: parts[0]).asType(dtype)
    let k = MLXRandom.normal([1, kvHeads, keyLength, 192], key: parts[1]).asType(dtype)
    let v = MLXRandom.normal([1, kvHeads, keyLength, 128], key: parts[2]).asType(dtype)
    let sink = MLXRandom.normal([heads], key: parts[3])
    return (q, k, v, sink)
  }

  /// Reference attention runs in float32 on the CPU so the bound measures the
  /// fused kernel, not the reference's own rounding: on the test GPU the f32
  /// reference matmul itself deviates by about 1.6e-3 relative for q >= 2.
  private func reference(
    _ q: MLXArray, _ k: MLXArray, _ v: MLXArray, _ allowed: MLXArray, _ sink: MLXArray?
  ) -> MLXArray {
    Device.withDefaultDevice(.cpu) {
      NativeNaiveN05Math.referenceAttention(
        query: q.asType(.float32), key: k.asType(.float32), value: v.asType(.float32),
        allowed: allowed, sink: sink, valueScale: 0.707)
    }
  }

  @Test func fusedDecodeMatchesReferenceAcrossMasksSinksAndDtypes() throws {
    var seed: UInt64 = 1
    var worst: [DType: Float] = [:]
    for dtype in Self.dtypes {
      for (kvHeads, window) in [(4, nil), (8, 128)] as [(Int, Int?)] {
        for keyLength in [300, 2100] {
          for queryLength in 1...8 {
            for sparse in [false, true] {
              for withSink in [true, false] {
                seed += 1
                let (q, k, v, sink) = inputs(
                  dtype: dtype, heads: 64, kvHeads: kvHeads, queryLength: queryLength,
                  keyLength: keyLength, seed: seed)
                let padding = MLXArray.ones([1, keyLength], dtype: .bool)
                var allowed = NativeNaiveN05Math.allowedMask(
                  padding: padding, queryOffset: keyLength - queryLength, length: queryLength,
                  keyOffset: 0, keyLength: keyLength, window: window)
                if sparse {
                  let scores = MLXRandom.normal(
                    [1, queryLength, keyLength], key: MLXRandom.key(seed &+ 1000))
                  allowed = NativeNaiveN05Math.sparseMask(
                    scores: scores, allowed: allowed, topK: 64)
                }
                let gate = NativeNaiveN05Math.usesAsymmetricDecodeSDPA(query: q, key: k, value: v)
                #expect(gate == (queryLength * (64 / kvHeads) <= 32))
                let fused = NativeNaiveN05Math.attention(
                  query: q, key: k, value: v, allowed: allowed,
                  sink: withSink ? sink : nil, valueScale: 0.707)
                #expect(fused.dtype == dtype)
                #expect(fused.shape == [1, 64, queryLength, 128])
                // Ineligible shapes take grouped attention (tested below).
                let error = relativeError(
                  fused, reference(q, k, v, allowed, withSink ? sink : nil))
                worst[dtype] = max(worst[dtype] ?? 0, error)
                // bf16 output rounding alone (8 mantissa bits) is ~2e-3 relative;
                // grouped attention keeps reference-dtype logits, and its F32
                // GPU GEMM alone deviates ~1.6e-3 from the CPU reference.
                let bound: Float = gate
                  ? (dtype == .bfloat16 ? 4e-3 : 1e-3)
                  : (dtype == .bfloat16 ? 1e-2 : dtype == .float16 ? 2e-3 : 3e-3)
                #expect(
                  error <= bound,
                  "dtype \(dtype) kv \(kvHeads) kL \(keyLength) q \(queryLength) sparse \(sparse) sink \(withSink): \(error)"
                )
              }
            }
          }
        }
      }
    }
    print("NativeNaiveN05Attention worst relative error: \(worst)")
  }

  @Test func fusedDecodeZeroesAllMaskedRowsWithoutSink() throws {
    let (q, k, v, _) = inputs(
      dtype: .float16, heads: 64, kvHeads: 8, queryLength: 2, keyLength: 64, seed: 7)
    #expect(NativeNaiveN05Math.usesAsymmetricDecodeSDPA(query: q, key: k, value: v))
    let allowed = concatenated(
      [MLXArray.zeros([1, 1, 64], dtype: .bool), MLXArray.ones([1, 1, 64], dtype: .bool)], axis: 1)
    let fused = NativeNaiveN05Math.attention(
      query: q, key: k, value: v, allowed: allowed, sink: nil, valueScale: nil)
    #expect(abs(fused[0..., 0..., 0, 0...].asType(.float32)).max().item(Float.self) == 0)
    let expected = Device.withDefaultDevice(.cpu) {
      NativeNaiveN05Math.referenceAttention(
        query: q.asType(.float32), key: k.asType(.float32), value: v.asType(.float32),
        allowed: allowed, sink: nil, valueScale: nil)
    }
    #expect(relativeError(fused, expected) <= 1e-3)
  }

  /// The fused path must reach the patched vector kernels: the metallib that
  /// MLX loads must export them, and the eligible decode shape must evaluate
  /// through `MLXFast` without error (no fallback to an unknown kernel name).
  @Test func patchedMetallibExportsAsymmetricVectorKernels() throws {
    let resources = try #require(Bundle(for: MetalLibraryAnchor.self).resourceURL)
    let url = resources.appendingPathComponent(
      "mlx-swift_Cmlx.bundle/Contents/Resources/default.metallib")
    let device = try #require(MTLCreateSystemDefaultDevice())
    let names = Set(try device.makeLibrary(URL: url).functionNames)
    for type in ["float", "float16_t", "bfloat16_t"] {
      #expect(names.contains("sdpa_vector_\(type)_192_128"))
      #expect(names.contains("sdpa_vector_2pass_1_\(type)_192_128"))
      #expect(names.contains("sdpa_vector_2pass_2_\(type)_128"))
    }
    for keyLength in [64, 4096] {
      let (q, k, v, sink) = inputs(
        dtype: .bfloat16, heads: 64, kvHeads: 4, queryLength: 1, keyLength: keyLength, seed: 9)
      let out = MLXFast.scaledDotProductAttention(
        queries: q, keys: k, values: v, scale: Float(1 / sqrt(192.0)), mask: nil,
        sinks: sink.asType(.bfloat16))
      eval(out)
      #expect(out.shape == [1, 64, 1, 128])
    }
  }

  /// Grouped prefill attention (no K/V repeat, query-row chunks, key columns
  /// limited by the declared mask layout) against the reference: exact-F32 on
  /// the CPU within 1e-4, reduced precision on the GPU against F32 reference.
  @Test func groupedPrefillMatchesReferenceAcrossChunksSinksWindowsAndSparseMasks() throws {
    var seed: UInt64 = 500
    var worst: [DType: Float] = [:]
    // (kv heads, window, query offset, key offset, query rows, key rows)
    let shapes: [(Int, Int?, Int, Int, Int, Int)] = [
      (4, nil, 0, 0, 70, 70), (4, nil, 230, 0, 70, 300),
      (8, 16, 0, 0, 70, 70), (8, 16, 15, 0, 40, 55), (8, 16, 100, 85, 40, 55),
    ]
    for (kvHeads, window, queryOffset, keyOffset, rows, keyRows) in shapes {
      for sparse in [false, true] {
        for withSink in [true, false] {
          seed += 1
          let (q, k, v, sink) = inputs(
            dtype: .float32, heads: 64, kvHeads: kvHeads, queryLength: rows,
            keyLength: keyRows, seed: seed)
          let padding = MLXArray.ones([1, keyOffset + keyRows], dtype: .bool)
          var allowed = NativeNaiveN05Math.allowedMask(
            padding: padding, queryOffset: queryOffset, length: rows,
            keyOffset: keyOffset, keyLength: keyRows, window: window)
          if sparse {
            let scores = MLXRandom.normal([1, rows, keyRows], key: MLXRandom.key(seed &+ 9))
            allowed = NativeNaiveN05Math.sparseMask(scores: scores, allowed: allowed, topK: 24)
          }
          let layout = NativeNaiveN05Math.MaskLayout(
            queryOffset: queryOffset, keyOffset: keyOffset, window: window)
          let s = withSink ? sink : nil
          let want = reference(q, k, v, allowed, s)
          for chunk in [7, 32, rows] {
            let got = Device.withDefaultDevice(.cpu) {
              NativeNaiveN05Math.groupedAttention(
                query: q, key: k, value: v, allowed: allowed, sink: s, valueScale: 0.707,
                layout: layout, queryChunk: chunk)
            }
            #expect(got.shape == [1, 64, rows, 128])
            let error = abs(got - want).max().item(Float.self)
            #expect(error <= 1e-4, "f32 kv \(kvHeads) w \(String(describing: window)) chunk \(chunk): \(error)")
          }
          for dtype in [DType.float16, .bfloat16] {
            let got = NativeNaiveN05Math.attention(
              query: q.asType(dtype), key: k.asType(dtype), value: v.asType(dtype),
              allowed: allowed, sink: s, valueScale: 0.707, layout: layout)
            #expect(got.dtype == dtype)
            let error = relativeError(got, want)
            worst[dtype] = max(worst[dtype] ?? 0, error)
            #expect(error <= (dtype == .bfloat16 ? 1e-2 : 2e-3), "\(dtype) kv \(kvHeads): \(error)")
          }
        }
      }
    }
    print("NativeNaiveN05 grouped prefill worst relative error: \(worst)")
  }

  /// Partition-threshold selection equals the stable argSort selection,
  /// including heavy ties at the cut and rows with fewer allowed keys than topK.
  @Test func sparseMaskMatchesStableArgSortSelectionWithTies() throws {
    for (rows, keys, topK, levels) in [(33, 300, 64, 4.0), (17, 129, 128, 2.0), (40, 500, 24, 1000.0)] {
      let scores = round(MLXRandom.normal([2, rows, keys], key: MLXRandom.key(UInt64(keys))) * Float(levels))
      let padding = MLXArray.ones([2, keys], dtype: .bool)
      let allowed = NativeNaiveN05Math.allowedMask(
        padding: padding, queryOffset: keys - rows - 50, length: rows,
        keyOffset: 0, keyLength: keys, window: nil)
      let got = NativeNaiveN05Math.sparseMask(scores: scores, allowed: allowed, topK: topK)
      let want = NativeNaiveN05Math.referenceSparseMask(scores: scores, allowed: allowed, topK: topK)
      #expect(all(got .== want).item(Bool.self), "rows \(rows) keys \(keys) topK \(topK)")
    }
  }

  /// The one-launch rotary equals the element-wise reference bit for bit.
  @Test func fusedRotaryMatchesReferenceBitwise() throws {
    for dtype in [DType.bfloat16, .float16] {
      for (batch, length, heads, depth, dims, theta, start) in [
        (1, 1, 64, 192, 64, 1e7, 4351), (1, 7, 8, 192, 64, 1e4, 0), (2, 33, 16, 128, 64, 1e7, 900),
        (1, 1, 1, 128, 64, 1e7, 12), (1, 300, 4, 192, 64, 1e4, 2048),
      ] {
        let x = (MLXRandom.normal([batch, length, heads, depth], key: MLXRandom.key(UInt64(length)))
          * 3).asType(dtype)
        let positions = broadcast(
          MLXArray(Int32(start)..<Int32(start + length)).expandedDimensions(axis: 0),
          to: [batch, length]) + MLXArray(0..<Int32(batch)).expandedDimensions(axis: 1) * 5
        let tables = NativeNaiveN05Math.RotaryTables(positions: positions)
        #expect(NativeNaiveN05Math.usesFusedRotary(x))
        let fused = NativeNaiveN05Math.rotaryBLHD(
          x, positions: positions, dimensions: dims, theta: theta, tables: tables)
        let reference = NativeNaiveN05Math.rotary(
          x.transposed(0, 2, 1, 3), positions: positions, dimensions: dims, theta: theta,
          tables: tables
        ).transposed(0, 2, 1, 3)
        eval(fused, reference)
        #expect(fused.shape == reference.shape)
        #expect(arrayEqual(fused, reference).item(Bool.self), "\(dtype) \(x.shape)")
      }
    }
  }

  /// The one-launch indexer FP8 rounding equals the element-wise reference bit
  /// for bit (random rows at several scales, exact grid points and ties, zeros).
  @Test func fusedIndexerFP8MatchesReferenceBitwise() throws {
    var cases: [MLXArray] = []
    for (rows, scale) in [(1, Float(1)), (16, 3), (64, 1e-6), (33, 1e4), (7, 0.05), (512, 1)] {
      cases.append(MLXRandom.normal([rows, 128], key: MLXRandom.key(UInt64(rows))) * scale)
    }
    let grid = (0..<127).map { Float($0) * 0.5 + 0.25 } + [448]
    cases.append(MLXArray(grid).reshaped(1, 128))
    cases.append(MLXArray(grid.map { -$0 / 64 }).reshaped(1, 128))
    cases.append(MLXArray.zeros([2, 128]))
    for base in cases {
      for dtype in [DType.float32, .bfloat16, .float16] {
        let x = base.asType(dtype).reshaped(1, base.dim(0), 1, 128)
        #expect(NativeNaiveN05Math.usesFusedIndexerFP8(x))
        let fused = NativeNaiveN05Math.roundIndexerFP8Fused(x)
        let reference = NativeNaiveN05Math.roundIndexerFP8(x)
        eval(fused, reference)
        #expect(fused.dtype == reference.dtype && fused.shape == reference.shape)
        #expect(arrayEqual(fused, reference).item(Bool.self), "\(dtype) rows \(base.dim(0))")
      }
    }
  }

  /// The fused router selection equals sigmoid + stable argPartition + takeAlong
  /// bit for bit, including heavy ties. Prints the fast-exp variant for diagnosis.
  @Test func fusedRouterMatchesReferenceBitwise() throws {
    var cases: [(MLXArray, MLXArray)] = []
    for (rows, scale) in [(1, Float(1)), (7, 4), (33, 0.01), (512, 2)] {
      cases.append((
        MLXRandom.normal([rows, 256], key: MLXRandom.key(UInt64(rows))) * scale,
        MLXRandom.normal([256], key: MLXRandom.key(99)) * 0.1))
    }
    // Ties: quantized logits and a constant correction.
    cases.append((
      (MLXRandom.normal([16, 256], key: MLXRandom.key(5)) * 2).round(),
      MLXArray.zeros([256])))
    cases.append((MLXArray.zeros([3, 256]), MLXArray.zeros([256])))
    for fastExp in [false, true] {
      var mismatched = 0
      for (logits, correction) in cases {
        let probabilities = sigmoid(logits)
        let indices = argPartition(-(probabilities + correction), kth: 7, axis: -1)[.ellipsis, ..<8]
        let picked = takeAlong(probabilities, indices, axis: -1)
        #expect(NativeNaiveN05Math.usesFusedRouter(logits, routes: 8))
        let fused = NativeNaiveN05Math.routerTopK(
          logits: logits, correction: correction, routes: 8, fastExp: fastExp)
        eval(indices, picked, fused.indices, fused.picked)
        let equal = arrayEqual(fused.indices, indices.asType(.uint32)).item(Bool.self)
          && arrayEqual(fused.picked, picked).item(Bool.self)
        if !equal { mismatched += 1 }
        if !fastExp { #expect(equal, "rows \(logits.dim(0))") }
      }
      print("N05ROUTER fastExp=\(fastExp) mismatched cases \(mismatched) of \(cases.count)")
    }
  }

  /// Fused residual add + RMSNorm equals `a + b` and `MLXFast.rmsNorm` bit for bit.
  @Test func fusedAddRMSNormMatchesReferenceBitwise() throws {
    for dtype in [DType.bfloat16, .float16, .float32] {
      for (rows, depth, scale) in [(1, 4096, Float(1)), (5, 4096, 30), (3, 1024, 0.01), (64, 4096, 3)] {
        // F32 is not admitted (it measured different); its fallback is the reference itself.
        let a = (MLXRandom.normal([1, rows, depth], key: MLXRandom.key(UInt64(rows))) * scale).asType(dtype)
        let b = (MLXRandom.normal([1, rows, depth], key: MLXRandom.key(UInt64(rows + 7))) * scale).asType(dtype)
        let weight = (MLXRandom.normal([depth], key: MLXRandom.key(3)) * 0.5 + 1).asType(dtype)
        #expect(NativeNaiveN05Math.usesFusedAddRMSNorm(a, b, weight: weight) == (dtype != .float32))
        let fused = NativeNaiveN05Math.addRMSNorm(a, b, weight: weight, eps: 1e-5)
        let h = a + b
        let normed = MLXFast.rmsNorm(h, weight: weight, eps: 1e-5)
        eval(fused.sum, fused.normed, h, normed)
        #expect(arrayEqual(fused.sum, h).item(Bool.self), "sum \(dtype) \(rows)x\(depth)")
        #expect(arrayEqual(fused.normed, normed).item(Bool.self), "norm \(dtype) \(rows)x\(depth)")
      }
    }
  }
}

