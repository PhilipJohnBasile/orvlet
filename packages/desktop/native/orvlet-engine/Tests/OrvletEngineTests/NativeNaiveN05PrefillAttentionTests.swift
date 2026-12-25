// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import Testing
@testable import OrvletEngine

/// Fused 192/128 prefill attention kernel against the CPU F32 reference:
/// ragged query blocks, GQA groups, sinks, sliding windows with nonzero
/// query/key offsets, sparse indexer masks and rows with no admitted key.
@Suite(.serialized)
struct NativeNaiveN05PrefillAttentionTests {
  init() { MetalLibraryAnchor.register }

  private func relativeError(_ a: MLXArray, _ b: MLXArray) -> Float {
    let a32 = a.asType(.float32), b32 = b.asType(.float32)
    let difference = sqrt(sum(square(a32 - b32))).item(Float.self)
    return difference / max(sqrt(sum(square(b32))).item(Float.self), 1e-12)
  }

  private func reference(
    _ q: MLXArray, _ k: MLXArray, _ v: MLXArray, _ allowed: MLXArray, _ sink: MLXArray?
  ) -> MLXArray {
    Device.withDefaultDevice(.cpu) {
      NativeNaiveN05Math.referenceAttention(
        query: q.asType(.float32), key: k.asType(.float32), value: v.asType(.float32),
        allowed: allowed, sink: sink, valueScale: 0.707)
    }
  }

  @Test func fusedPrefillMatchesReferenceAcrossWindowsSinksSparseAndEmptyRows() throws {
    var seed: UInt64 = 900
    var worst: [DType: Float] = [:]
    var groupedWorst: [DType: Float] = [:]
    var v2Worst: [DType: Float] = [:]
    // (heads, kv heads, window, query offset, key offset, query rows, key rows)
    let shapes: [(Int, Int, Int?, Int, Int, Int, Int)] = [
      (16, 4, nil, 0, 0, 70, 70), (16, 4, nil, 230, 0, 70, 300),
      (16, 2, nil, 0, 0, 33, 33), (8, 8, nil, 0, 0, 1, 1),
      (16, 8, 16, 0, 0, 70, 70), (16, 8, 16, 15, 0, 40, 55), (16, 8, 16, 100, 85, 40, 55),
      (16, 8, 128, 2048, 1921, 97, 224),
    ]
    for (heads, kvHeads, window, queryOffset, keyOffset, rows, keyRows) in shapes {
      for sparse in [false, true] {
        for withSink in [true, false] {
          seed += 1
          let parts = MLXRandom.split(key: MLXRandom.key(seed), into: 5)
          let q = MLXRandom.normal([1, heads, rows, 192], key: parts[0])
          let k = MLXRandom.normal([1, kvHeads, keyRows, 192], key: parts[1])
          let v = MLXRandom.normal([1, kvHeads, keyRows, 128], key: parts[2])
          let sink = withSink ? MLXRandom.normal([heads], key: parts[3]) : nil
          let padding = MLXArray.ones([1, keyOffset + keyRows], dtype: .bool)
          var allowed = NativeNaiveN05Math.allowedMask(
            padding: padding, queryOffset: queryOffset, length: rows,
            keyOffset: keyOffset, keyLength: keyRows, window: window)
          if sparse {
            let scores = MLXRandom.normal([1, rows, keyRows], key: parts[4])
            allowed = NativeNaiveN05Math.sparseMask(scores: scores, allowed: allowed, topK: 24)
            // Rows 3 and 5 admit no key at all.
            let rowIndex = MLXArray(0..<rows).reshaped(1, rows, 1)
            allowed = allowed .&& (rowIndex .!= 3) .&& (rowIndex .!= 5)
          }
          let layout = NativeNaiveN05Math.MaskLayout(
            queryOffset: queryOffset, keyOffset: keyOffset, window: window)
          let want = reference(q, k, v, allowed, sink)
          for dtype in [DType.float16, .bfloat16] {
            let label = "\(dtype) h \(heads)/\(kvHeads) w \(String(describing: window)) rows \(rows) sparse \(sparse) sink \(withSink)"
            let (qd, kd, vd) = (q.asType(dtype), k.asType(dtype), v.asType(dtype))
            for (withLayout, simdgroups, perKV) in [
              (true, nil, false), (false, nil, false), (true, 4, false), (true, 8, false),
              (false, 8, false), (true, nil, true), (false, nil, true),
            ] as [(Bool, Int?, Bool)] {
              let got = try #require(NativeNaiveN05PrefillAttention.attention(
                query: qd, key: kd, value: vd, allowed: allowed, sink: sink,
                valueScale: 0.707, layout: withLayout ? layout : nil, simdgroups: simdgroups,
                perKVHead: perKV), "\(label) not admitted")
              if simdgroups != nil || perKV {
                let error = relativeError(got, want)
                v2Worst[dtype] = max(v2Worst[dtype] ?? 0, error)
                #expect(!isNaN(got).any().item(Bool.self), "\(label) v2 NaN")
                #expect(error <= (dtype == .bfloat16 ? 6e-3 : 1.5e-3), "\(label) v2 \(String(describing: simdgroups)) perKV \(perKV): \(error)")
                continue
              }
              #expect(got.shape == [1, heads, rows, 128] && got.dtype == dtype)
              #expect(!isNaN(got).any().item(Bool.self), "\(label) NaN")
              let error = relativeError(got, want)
              worst[dtype] = max(worst[dtype] ?? 0, error)
              #expect(error <= (dtype == .bfloat16 ? 4e-3 : 1e-3), "\(label) layout \(withLayout): \(error)")
            }
            if sparse && rows > 5 {
              // Rows without an admitted key are exactly zero, with or without a sink.
              let got = NativeNaiveN05PrefillAttention.attention(
                query: qd, key: kd, value: vd, allowed: allowed, sink: sink,
                valueScale: 0.707, layout: layout)!
              #expect(abs(got[0..., 0..., 3..<4, 0...]).max().item(Float.self) == 0, "\(label) row 3")
            }
            let grouped = NativeNaiveN05Math.groupedAttention(
              query: qd, key: kd, value: vd, allowed: allowed, sink: sink, valueScale: 0.707,
              layout: layout)
            groupedWorst[dtype] = max(groupedWorst[dtype] ?? 0, relativeError(grouped, want))
          }
        }
      }
    }
    print("NativeNaiveN05 fused prefill worst relative error: \(worst); v2: \(v2Worst); grouped MLX-op path: \(groupedWorst)")
  }

  /// Row-chunked indexer scores match the single-pass scores to F32 rounding.
  @Test func indexerScoresChunkedEqualSinglePass() throws {
    let contract = try NativeNaiveN05Contract(data: NativeJANGHDecodeTests.contractData(bits: 2))
    let indexer = NativeNaiveN05Indexer(contract)
    let parts = MLXRandom.split(key: MLXRandom.key(77), into: 3)
    let q = MLXRandom.normal([1, 16, 300, 128], key: parts[0])
    let k = MLXRandom.normal([1, 1, 700, 128], key: parts[1])
    let w = MLXRandom.normal([1, 300, 16], key: parts[2])
    let whole = indexer.scores(query: q, keys: k, weights: w, budget: Int.max)
    for budget in [16 * 700 * 7, 16 * 700 * 64, 16 * 700 * 299] {
      let chunked = indexer.scores(query: q, keys: k, weights: w, budget: budget)
      #expect(chunked.shape == [1, 300, 700])
      let difference = abs(chunked - whole).max().item(Float.self)
      let scale = abs(whole).max().item(Float.self)
      let allowed = MLXArray.ones([1, 300, 700], dtype: .bool)
      let flips = (NativeNaiveN05Math.sparseMask(scores: chunked, allowed: allowed, topK: 64)
        .!= NativeNaiveN05Math.sparseMask(scores: whole, allowed: allowed, topK: 64))
        .asType(.int32).sum().item(Int32.self)
      print("N05INDEXER budget \(budget): max diff \(difference) of \(scale), top-64 selection flips \(flips)")
      #expect(difference <= 1e-6 * scale, "budget \(budget)")
    }
  }

  /// Real indexer shapes (env-gated): 2048 query rows, 16 heads, dim 128,
  /// top-2048 over 4096 and 16384 keys; chunk budget 2^25 elements.
  @Test(.enabled(if: ProcessInfo.processInfo.environment["ORVLET_N05_PREFILL_COST"] == "1"))
  func indexerScoresChunkedAtRealShapes() throws {
    let contract = try NativeNaiveN05Contract(data: NativeJANGHDecodeTests.contractData(bits: 2))
    let indexer = NativeNaiveN05Indexer(contract)
    for keys in [4096, 16384] {
      let parts = MLXRandom.split(key: MLXRandom.key(UInt64(keys)), into: 3)
      let q = NativeNaiveN05Math.roundIndexerFP8(MLXRandom.normal([1, 16, 2048, 128], key: parts[0]))
      let k = NativeNaiveN05Math.roundIndexerFP8(MLXRandom.normal([1, 1, keys, 128], key: parts[1]))
      let w = MLXRandom.normal([1, 2048, 16], key: parts[2]) * 0.25
      eval(q, k, w)
      Memory.peakMemory = 0
      let base = Memory.activeMemory
      let whole = indexer.scores(query: q, keys: k, weights: w, budget: .max)
      eval(whole)
      let wholePeak = Memory.peakMemory - base
      Memory.peakMemory = 0
      let chunked = indexer.scores(query: q, keys: k, weights: w, budget: 1 << 25)
      eval(chunked)
      let chunkedPeak = Memory.peakMemory - base
      let difference = abs(chunked - whole).max().item(Float.self)
      let scale = abs(whole).max().item(Float.self)
      let past = keys - 2048
      let allowed = NativeNaiveN05Math.allowedMask(
        padding: MLXArray.ones([1, keys], dtype: .bool), queryOffset: past, length: 2048,
        keyOffset: 0, keyLength: keys, window: nil)
      let flips = (NativeNaiveN05Math.sparseMask(scores: chunked, allowed: allowed, topK: 2048)
        .!= NativeNaiveN05Math.sparseMask(scores: whole, allowed: allowed, topK: 2048))
        .asType(.int32).sum().item(Int32.self)
      print(String(format: "N05INDEXER keys %d: max diff %.3g of %.3g, top-2048 flips %d of %d, peak %.2f GB single vs %.2f GB chunked",
        keys, difference, scale, flips, 2048 * keys, Double(wholePeak) / 1e9, Double(chunkedPeak) / 1e9))
      #expect(difference <= 1e-5 * scale)
    }
  }

  @Test func fusedPrefillRefusesUnsupportedShapes() {
    let q = MLXArray.zeros([2, 4, 3, 192], dtype: .bfloat16)
    let k = MLXArray.zeros([2, 2, 3, 192], dtype: .bfloat16)
    let v = MLXArray.zeros([2, 2, 3, 128], dtype: .bfloat16)
    let allowed = MLXArray.ones([2, 3, 3], dtype: .bool)
    #expect(!NativeNaiveN05PrefillAttention.admits(query: q, key: k, value: v, allowed: allowed))
    #expect(!NativeNaiveN05PrefillAttention.admits(
      query: q[0..<1].asType(.float32), key: k[0..<1].asType(.float32),
      value: v[0..<1].asType(.float32), allowed: allowed[0..<1]))
    #expect(NativeNaiveN05PrefillAttention.admits(
      query: q[0..<1], key: k[0..<1], value: v[0..<1], allowed: allowed[0..<1]))
  }

  /// Real-shape timing (env-gated): 2048-row chunk, 64 heads, sliding window
  /// 128 over 8 KV heads and sparse top-2048 over 4 KV heads.
  @Test(.enabled(if: ProcessInfo.processInfo.environment["ORVLET_N05_PREFILL_COST"] == "1"))
  func fusedPrefillTiming() {
    func ms(_ body: () -> MLXArray) -> Double {
      eval(body()); eval(body())
      var best = Double.infinity
      for _ in 0..<5 {
        let started = DispatchTime.now().uptimeNanoseconds
        eval(body())
        best = min(best, Double(DispatchTime.now().uptimeNanoseconds - started) / 1e6)
      }
      return best
    }
    let rows = 2048
    for (tag, kvHeads, window, past, keys) in [
      ("swa past=2048", 8, 128 as Int?, 2048, 2048 + 127), ("sparse past=0", 4, nil, 0, 2048),
      ("sparse past=2048", 4, nil, 2048, 4096), ("sparse past=14336", 4, nil, 14336, 16384),
    ] {
      let q = MLXRandom.normal([1, 64, rows, 192], key: MLXRandom.key(1)).asType(.bfloat16)
      let k = MLXRandom.normal([1, kvHeads, keys, 192], key: MLXRandom.key(2)).asType(.bfloat16)
      let v = MLXRandom.normal([1, kvHeads, keys, 128], key: MLXRandom.key(3)).asType(.bfloat16)
      let sink = window != nil ? MLXRandom.normal([64], key: MLXRandom.key(4)) : nil
      let keyOffset = past + rows - keys
      var allowed = NativeNaiveN05Math.allowedMask(
        padding: MLXArray.ones([1, past + rows], dtype: .bool), queryOffset: past, length: rows,
        keyOffset: keyOffset, keyLength: keys, window: window)
      if window == nil {
        allowed = NativeNaiveN05Math.sparseMask(
          scores: MLXRandom.normal([1, rows, keys], key: MLXRandom.key(5)), allowed: allowed,
          topK: 2048)
      }
      eval(q, k, v, allowed)
      let layout = NativeNaiveN05Math.MaskLayout(queryOffset: past, keyOffset: keyOffset, window: window)
      let fused = ms {
        NativeNaiveN05PrefillAttention.attention(
          query: q, key: k, value: v, allowed: allowed, sink: sink, valueScale: 0.707,
          layout: layout)!
      }
      let v2four = ms {
        NativeNaiveN05PrefillAttention.attention(
          query: q, key: k, value: v, allowed: allowed, sink: sink, valueScale: 0.707,
          layout: layout, simdgroups: 4)!
      }
      let v2eight = ms {
        NativeNaiveN05PrefillAttention.attention(
          query: q, key: k, value: v, allowed: allowed, sink: sink, valueScale: 0.707,
          layout: layout, simdgroups: 8)!
      }
      let perKV = ms {
        NativeNaiveN05PrefillAttention.attention(
          query: q, key: k, value: v, allowed: allowed, sink: sink, valueScale: 0.707,
          layout: layout, perKVHead: true)!
      }
      print(String(format: "N05ATTN %@: v2 nsg4 %.2f ms, v2 nsg8 %.2f ms, v2 per-KV-head %.2f ms",
        tag as NSString, v2four, v2eight, perKV))
      let grouped = ms {
        NativeNaiveN05Math.groupedAttention(
          query: q, key: k, value: v, allowed: allowed, sink: sink, valueScale: 0.707,
          layout: layout)
      }
      let chunk64 = window == nil ? Double.nan : ms {
        NativeNaiveN05Math.groupedAttention(
          query: q, key: k, value: v, allowed: allowed, sink: sink, valueScale: 0.707,
          layout: layout, queryChunk: 64)
      }
      print(String(format: "N05ATTN %@: fused %.2f ms, grouped %.2f ms, grouped qc64 %.2f ms",
        tag as NSString, fused, grouped, chunk64))
    }
  }
}
