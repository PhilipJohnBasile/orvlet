// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// TEMPORARY per-group prefill cost table at the real Naive-N0.5-Flash-JANGH2
// shapes (2048-token chunk). Remove after measurement.

import Foundation
import MLX
import MLXNN
import Testing
@testable import OrvletEngine

@Suite(.serialized)
struct NativeNaiveN05PrefillCostTests {
  init() { MetalLibraryAnchor.register }

  static let enabled = ProcessInfo.processInfo.environment["ORVLET_N05_PREFILL_COST"] == "1"

  private func ms(_ body: () -> MLXArray) -> Double {
    eval(body())
    eval(body())
    var best = Double.infinity
    for _ in 0..<5 {
      let started = DispatchTime.now().uptimeNanoseconds
      eval(body())
      best = min(best, Double(DispatchTime.now().uptimeNanoseconds - started) / 1e6)
    }
    return best
  }

  @Test(.enabled(if: NativeNaiveN05PrefillCostTests.enabled))
  func prefillChunkGroupCosts() throws {
    let tokens = 2048, hidden = 4096, vocab = 152_576
    let slidingLayers = 40, sparseLayers = 8, routedLayers = 47
    func report(_ name: String, _ value: Double, _ calls: Int) {
      print(String(format: "N05COST %-28@ %8.2f ms/call x%3d = %8.1f ms", name as NSString, value, calls, value * Double(calls)))
    }
    let x = MLXRandom.normal([tokens, hidden], key: MLXRandom.key(1)).asType(.bfloat16)
    eval(x)

    // lm_head (4096 x 152576) full chunk vs last position only.
    let headWeight = MLXRandom.normal([hidden, vocab], key: MLXRandom.key(2)).asType(.bfloat16)
    eval(headWeight)
    report("lm-head full T=2048", ms { matmul(x, headWeight) }, 1)
    report("lm-head last row", ms { matmul(x[(tokens - 1)..., 0...], headWeight) }, 1)

    // Attention projections (sliding geometry: kv=8; sparse: kv=4).
    for (tag, kv) in [("swa", 8), ("sparse", 4)] {
      let wq = MLXRandom.normal([hidden, 64 * 192], key: MLXRandom.key(3)).asType(.bfloat16)
      let wk = MLXRandom.normal([hidden, kv * 192], key: MLXRandom.key(4)).asType(.bfloat16)
      let wv = MLXRandom.normal([hidden, kv * 128], key: MLXRandom.key(5)).asType(.bfloat16)
      let wo = MLXRandom.normal([64 * 128, hidden], key: MLXRandom.key(6)).asType(.bfloat16)
      eval(wq, wk, wv, wo)
      let calls = tag == "swa" ? slidingLayers : sparseLayers
      report("q-proj \(tag)", ms { matmul(x, wq) }, calls)
      report("k-proj \(tag)", ms { matmul(x, wk) }, calls)
      report("v-proj \(tag)", ms { matmul(x, wv) }, calls)
      let y = MLXRandom.normal([tokens, 64 * 128], key: MLXRandom.key(7)).asType(.bfloat16)
      eval(y)
      report("o-proj \(tag)", ms { matmul(y, wo) }, calls)
    }

    // Rotary (dims 64) on sliding q and on indexer q.
    let phases = NativeNaiveN05Math.RotaryTables(
      positions: MLXArray(0..<tokens).expandedDimensions(axis: 0))
    let qFull = MLXRandom.normal([1, 64, tokens, 192], key: MLXRandom.key(8)).asType(.bfloat16)
    eval(qFull)
    report("rotary q swa", ms {
      NativeNaiveN05Math.rotary(
        qFull, positions: MLXArray(0..<tokens).expandedDimensions(axis: 0), dimensions: 64,
        theta: 10_000, tables: phases)
    }, 2 * slidingLayers + 2 * sparseLayers)

    // Norms and router.
    let norm = RMSNorm(dimensions: hidden, eps: 1e-5)
    report("rmsnorm", ms { norm(x) }, 2 * (slidingLayers + sparseLayers) + 1)
    let routerWeight = MLXRandom.normal([hidden, 256], key: MLXRandom.key(9)).asType(.float32)
    let correction = MLXRandom.normal([256], key: MLXRandom.key(10)).asType(.float32)
    eval(routerWeight, correction)
    report("router", ms {
      let probabilities = sigmoid(matmul(x.asType(.float32), routerWeight))
      let indices = argPartition(
        -(probabilities + correction), kth: 7, axis: -1)[.ellipsis, ..<8]
      return takeAlong(probabilities, indices, axis: -1)
    }, routedLayers)

    // Sliding attention at the two chunk geometries (past=0 -> K=2048, past>=127 -> K=2175).
    for (tag, past, keyCount) in [("past=0", 0, tokens), ("past=2048", 2048, tokens + 127)] {
      let q = MLXRandom.normal([1, 64, tokens, 192], key: MLXRandom.key(11)).asType(.bfloat16)
      let k = MLXRandom.normal([1, 8, keyCount, 192], key: MLXRandom.key(12)).asType(.bfloat16)
      let v = MLXRandom.normal([1, 8, keyCount, 128], key: MLXRandom.key(13)).asType(.bfloat16)
      let sink = MLXRandom.normal([64], key: MLXRandom.key(14)).asType(.bfloat16)
      let padding = MLXArray.ones([1, past + tokens], dtype: .bool)
      eval(q, k, v, sink, padding)
      let keyOffset = past - min(past, 127)
      let layout = NativeNaiveN05Math.MaskLayout(queryOffset: past, keyOffset: keyOffset, window: 128)
      report("swa allowedMask \(tag)", ms {
        NativeNaiveN05Math.allowedMask(
          padding: padding, queryOffset: past, length: tokens, keyOffset: keyOffset,
          keyLength: keyCount, window: 128)
      }, slidingLayers)
      let allowed = NativeNaiveN05Math.allowedMask(
        padding: padding, queryOffset: past, length: tokens, keyOffset: keyOffset,
        keyLength: keyCount, window: 128)
      eval(allowed)
      report("swa core \(tag)", ms {
        NativeNaiveN05Math.attention(
          query: q, key: k, value: v, allowed: allowed, sink: sink, valueScale: 0.707,
          layout: layout)
      }, slidingLayers)
      for chunk in [512, 256, 128, 64, 32] {
        report("swa core qc=\(chunk) \(tag)", ms {
          NativeNaiveN05Math.groupedAttention(
            query: q, key: k, value: v, allowed: allowed, sink: sink, valueScale: 0.707,
            layout: layout, queryChunk: chunk)
        }, slidingLayers)
      }
      let shift = 127 - min(past, 127)
      let flat = (0..<tokens * 128).map { i -> Int32 in
        Int32(max(0, min(keyCount - 1, i / 128 - shift + i % 128)))
      }
      let windows = MLXArray(flat).reshaped([tokens, 128])
      eval(windows)
      report("swa gather \(tag)", ms {
        let kg = take(k, windows, axis: 2)
        let vg = take(v, windows, axis: 2)
        let qq = q.reshaped(1, 8, 8, tokens, 192).transposed(0, 1, 3, 2, 4)
        let logits = matmul(qq, kg.swappedAxes(3, 4)) * Float(1 / sqrt(192.0))
        let probabilities = softmax(logits.asType(.float32), axis: -1).asType(.bfloat16)
        return matmul(probabilities, vg).transposed(0, 1, 3, 2, 4).reshaped(1, 64, tokens, 128)
      }, slidingLayers)
    }

    // Sparse (full) attention + indexer + sparseMask at K=2048/4096.
    for (tag, past, keyCount) in [("past=0", 0, tokens), ("past=2048", 2048, tokens * 2)] {
      let q = MLXRandom.normal([1, 64, tokens, 192], key: MLXRandom.key(15)).asType(.bfloat16)
      let k = MLXRandom.normal([1, 4, keyCount, 192], key: MLXRandom.key(16)).asType(.bfloat16)
      let v = MLXRandom.normal([1, 4, keyCount, 128], key: MLXRandom.key(17)).asType(.bfloat16)
      let padding = MLXArray.ones([1, past + tokens], dtype: .bool)
      eval(q, k, v, padding)
      let layout = NativeNaiveN05Math.MaskLayout(queryOffset: past, keyOffset: 0, window: nil)
      report("sparse allowedMask \(tag)", ms {
        NativeNaiveN05Math.allowedMask(
          padding: padding, queryOffset: past, length: tokens, keyOffset: 0,
          keyLength: keyCount, window: nil)
      }, sparseLayers)
      let allowed = NativeNaiveN05Math.allowedMask(
        padding: padding, queryOffset: past, length: tokens, keyOffset: 0,
        keyLength: keyCount, window: nil)
      eval(allowed)
      report("sparse core \(tag)", ms {
        NativeNaiveN05Math.attention(
          query: q, key: k, value: v, allowed: allowed, sink: nil, valueScale: 0.707,
          layout: layout)
      }, sparseLayers)
      for chunk in [512, 256, 128, 64] {
        report("sparse core qc=\(chunk) \(tag)", ms {
          NativeNaiveN05Math.groupedAttention(
            query: q, key: k, value: v, allowed: allowed, sink: nil, valueScale: 0.707,
            layout: layout, queryChunk: chunk)
        }, sparseLayers)
      }
      let iq = MLXRandom.normal([1, 16, tokens, 128], key: MLXRandom.key(18)).asType(.float32)
      let ik = MLXRandom.normal([1, 1, keyCount, 128], key: MLXRandom.key(19)).asType(.float32)
      let iw = MLXRandom.normal([1, tokens, 16], key: MLXRandom.key(20)).asType(.float32)
      eval(iq, ik, iw)
      report("indexer scores \(tag)", ms {
        let scores = maximum(matmul(iq, ik.swappedAxes(-1, -2)), 0)
        return (scores * iw.transposed(0, 2, 1).expandedDimensions(axis: -1)).sum(axis: 1)
      }, sparseLayers)
      let scores = maximum(matmul(iq, ik.swappedAxes(-1, -2)), 0)
      let summed = (scores * iw.transposed(0, 2, 1).expandedDimensions(axis: -1)).sum(axis: 1)
      eval(summed)
      report("sparseMask \(tag)", ms {
        NativeNaiveN05Math.sparseMask(scores: summed, allowed: allowed, topK: 2048)
      }, sparseLayers)
    }
  }
}
