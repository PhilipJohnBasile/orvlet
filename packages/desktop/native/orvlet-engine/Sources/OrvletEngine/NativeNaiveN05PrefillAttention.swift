// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX

/// Fused prefill attention for the Naive-N0.5 192/128 head geometry: one
/// Metal kernel computes masked logits, the attention-sink softmax and the
/// value product with an online (flash) softmax, so no logits tensor reaches
/// device memory. Each threadgroup owns 32 query rows of one head (4
/// simdgroups x 8 rows) and walks only the key blocks the layer's
/// `MaskLayout` admits (the window for sliding layers, the causal prefix
/// otherwise); the explicit `allowed` mask (causal, window, padding and the
/// sparse indexer selection) is applied per element. Q.K and P.V use 8x8 F32
/// `simdgroup_matrix` products on F32 copies of the operands; logits and
/// softmax are F32 throughout and only the output is rounded to the input
/// dtype. Value scale multiplies the F32 output instead of rounding V first.
/// Compared with `referenceAttention` only rounding differs: the reference
/// rounds logits and probabilities to the input dtype, this path does not.
enum NativeNaiveN05PrefillAttention {
  static let rowsPerGroup = 32
  static let keyBlock = 32

  /// Shapes this kernel serves: batch 1, f16/bf16, GQA grouping, head dims
  /// that are multiples of 8 and small enough for the threadgroup tiles.
  static func admits(query: MLXArray, key: MLXArray, value: MLXArray, allowed: MLXArray) -> Bool {
    guard query.ndim == 4, key.ndim == 4, value.ndim == 4, allowed.ndim == 3,
      query.dim(0) == 1, key.dim(0) == 1, value.dim(0) == 1, allowed.dim(0) == 1,
      [.float16, .bfloat16].contains(query.dtype),
      key.dtype == query.dtype, value.dtype == query.dtype,
      key.dim(1) > 0, query.dim(1).isMultiple(of: key.dim(1)), value.dim(1) == key.dim(1),
      query.dim(3) == key.dim(3), query.dim(3).isMultiple(of: 8), query.dim(3) <= 256,
      value.dim(3).isMultiple(of: 8), value.dim(3) <= 256,
      key.dim(2) == value.dim(2), key.dim(2) > 0, query.dim(2) > 0,
      allowed.dim(1) == query.dim(2), allowed.dim(2) == key.dim(2)
    else { return false }
    return true
  }

  private static let kernel = MLXFast.metalKernel(
    name: "orvlet_naive_n05_prefill_attention_v1",
    inputNames: ["q", "k", "v", "mask", "sinks", "params", "scales"],
    outputNames: ["out"],
    source: """
      // params: [queryOffset, keyOffset, window (0 = none)]; scales: [scale, valueScale]
      constexpr int BQ = 32, BK = 32, LDK = D + 8, LDV = DV + 8;
      constexpr int DF = D / 8, VF = DV / 8;
      threadgroup T Ks[BK * LDK];
      threadgroup T Vs[BK * LDV];
      const uint tid = thread_index_in_threadgroup;
      const uint sg = simdgroup_index_in_threadgroup;
      const ushort lane = thread_index_in_simdgroup;
      const int head = int(threadgroup_position_in_grid.y);
      const int kvHead = head / (HEADS / KV_HEADS);
      const int q0 = int(threadgroup_position_in_grid.x) * BQ;
      // simdgroup_matrix 8x8 thread layout (as in MLX steel): row fm, cols fn, fn + 1.
      const short qid = lane / 4;
      const short fm = (qid & 4) + ((lane / 2) % 4);
      const short fn = (qid & 2) * 2 + (lane % 2) * 2;
      const int row = q0 + int(sg) * 8 + fm;
      const bool rowOK = row < ROWS;
      const float scale = scales[0], valueScale = scales[1];
      const int queryOffset = params[0], keyOffset = params[1], window = params[2];

      // Key range every row of this block may admit.
      int lo = 0;
      int hi = metal::min(KEYS, metal::max(0, queryOffset + metal::min(q0 + BQ, ROWS) - keyOffset));
      if (window > 0) lo = metal::max(0, queryOffset + q0 - (window - 1) - keyOffset);

      simdgroup_matrix<float, 8, 8> Q[DF];
      {
        auto qr = q + (size_t(head) * ROWS + size_t(metal::min(row, ROWS - 1))) * D;
        for (int i = 0; i < DF; ++i) {
          thread auto& e = Q[i].thread_elements();
          e[0] = rowOK ? float(qr[i * 8 + fn]) * scale : 0.0f;
          e[1] = rowOK ? float(qr[i * 8 + fn + 1]) * scale : 0.0f;
        }
      }
      simdgroup_matrix<float, 8, 8> O[VF];
      for (int i = 0; i < VF; ++i) O[i] = simdgroup_matrix<float, 8, 8>(0.0f);
      // Running max and denominator; the sink is a key with logit `sink` and no value.
      float m = HAS_SINK ? float(sinks[head]) : -INFINITY;
      float l = HAS_SINK ? 1.0f : 0.0f;

      auto kBase = k + size_t(kvHead) * KEYS * D;
      auto vBase = v + size_t(kvHead) * KEYS * DV;
      auto maskRow = mask + size_t(metal::min(row, ROWS - 1)) * KEYS;
      for (int k0 = lo; k0 < hi; k0 += BK) {
        threadgroup_barrier(mem_flags::mem_threadgroup);
        for (int i = int(tid); i < BK * D; i += 128) {
          int r = i / D, c = i % D, key = k0 + r;
          Ks[r * LDK + c] = key < KEYS ? kBase[size_t(key) * D + c] : T(0);
        }
        for (int i = int(tid); i < BK * DV; i += 128) {
          int r = i / DV, c = i % DV, key = k0 + r;
          Vs[r * LDV + c] = key < KEYS ? vBase[size_t(key) * DV + c] : T(0);
        }
        threadgroup_barrier(mem_flags::mem_threadgroup);
        simdgroup_matrix<float, 8, 8> S[4];
        for (int j = 0; j < 4; ++j) {
          S[j] = simdgroup_matrix<float, 8, 8>(0.0f);
          for (int i = 0; i < DF; ++i) {
            // B operand: rows = head dims i*8.., cols = keys j*8..
            simdgroup_matrix<float, 8, 8> Kt;
            thread auto& e = Kt.thread_elements();
            e[0] = float(Ks[(j * 8 + fn) * LDK + i * 8 + fm]);
            e[1] = float(Ks[(j * 8 + fn + 1) * LDK + i * 8 + fm]);
            simdgroup_multiply_accumulate(S[j], Q[i], Kt, S[j]);
          }
        }
        // Mask, block row max.
        float blockMax = -INFINITY;
        for (int j = 0; j < 4; ++j) {
          thread auto& e = S[j].thread_elements();
          for (int t = 0; t < 2; ++t) {
            int key = k0 + j * 8 + fn + t;
            bool ok = rowOK && key < hi && maskRow[key];
            e[t] = ok ? e[t] : -INFINITY;
            blockMax = metal::max(blockMax, e[t]);
          }
        }
        blockMax = metal::max(blockMax, simd_shuffle_xor(blockMax, 1));
        blockMax = metal::max(blockMax, simd_shuffle_xor(blockMax, 8));
        // No branch around simdgroup products: a row with nothing admitted yet
        // keeps m = -inf, and `base` 0 makes its factor and weights exactly 0.
        float next = metal::max(m, blockMax);
        float base = next == -INFINITY ? 0.0f : next;
        float factor = metal::exp(m - base);
        float blockSum = 0.0f;
        for (int j = 0; j < 4; ++j) {
          thread auto& e = S[j].thread_elements();
          for (int t = 0; t < 2; ++t) {
            e[t] = metal::exp(e[t] - base);
            blockSum += e[t];
          }
        }
        blockSum += simd_shuffle_xor(blockSum, 1);
        blockSum += simd_shuffle_xor(blockSum, 8);
        l = l * factor + blockSum;
        m = next;
        for (int i = 0; i < VF; ++i) {
          thread auto& e = O[i].thread_elements();
          e[0] *= factor;
          e[1] *= factor;
        }
        for (int j = 0; j < 4; ++j) {
          for (int i = 0; i < VF; ++i) {
            // B operand: rows = keys j*8.., cols = value dims i*8..
            simdgroup_matrix<float, 8, 8> Vt;
            thread auto& e = Vt.thread_elements();
            e[0] = float(Vs[(j * 8 + fm) * LDV + i * 8 + fn]);
            e[1] = float(Vs[(j * 8 + fm) * LDV + i * 8 + fn + 1]);
            simdgroup_multiply_accumulate(O[i], S[j], Vt, O[i]);
          }
        }
      }
      if (!rowOK) return;
      float norm = l > 0.0f ? valueScale / l : 0.0f;
      device T* outRow = out + (size_t(head) * ROWS + size_t(row)) * DV;
      for (int i = 0; i < VF; ++i) {
        thread auto& e = O[i].thread_elements();
        outRow[i * 8 + fn] = T(e[0] * norm);
        outRow[i * 8 + fn + 1] = T(e[1] * norm);
      }
      """)

  /// Packs a [rows, keys] bool mask into [rows, ceil(keys / 32)] UInt32 words
  /// (bit b of word w = key 32w + b; keys past the end are 0).
  private static let packKernel = MLXFast.metalKernel(
    name: "orvlet_naive_n05_mask_pack_v1", inputNames: ["mask"], outputNames: ["out"],
    source: """
      uint w = thread_position_in_grid.x, r = thread_position_in_grid.y;
      if (w >= WORDS || r >= ROWS) return;
      uint bits = 0u;
      for (uint b = 0; b < 32u; ++b) {
        uint key = w * 32u + b;
        if (key < KEYS && mask[size_t(r) * KEYS + key]) bits |= 1u << b;
      }
      out[size_t(r) * WORDS + w] = bits;
      """)

  static func packedMask(_ allowed: MLXArray) -> MLXArray {
    let rows = allowed.dim(-2), keys = allowed.dim(-1), words = (keys + 31) / 32
    return packKernel(
      [contiguous(allowed.reshaped(rows, keys).asType(.bool))],
      template: [("ROWS", rows), ("KEYS", keys), ("WORDS", words)],
      grid: (words, rows, 1), threadGroup: (min(words, 256), 1, 1),
      outputShapes: [[rows, words]], outputDTypes: [.uint32])[0]
  }

  /// Experimental v2: input-dtype Q/K/V/P simdgroup matrices (F32
  /// accumulation), hardware `simdgroup_load` of K^T and V tiles, vectorized
  /// tile loads, NSG simdgroups of 8 rows per threadgroup.
  private static let kernelV2 = MLXFast.metalKernel(
    name: "orvlet_naive_n05_prefill_attention_v2b",
    inputNames: ["q", "k", "v", "mask", "sinks", "params", "scales"],
    outputNames: ["out"],
    source: """
      // params: [queryOffset, keyOffset, window (0 = none)]; scales: [scale, valueScale]
      constexpr int BK = 32, LDK = D + 8, LDV = DV + 8;
      // GQA: the NSG simdgroups are the query heads of one KV head (8 rows each),
      // so every K/V tile serves the whole group; otherwise NSG x 8 rows of one head.
      constexpr int DF = D / 8, VF = DV / 8, NT = NSG * 32, BQ = GQA ? 8 : NSG * 8;
      typedef simdgroup_matrix<T, 8, 8> TMat;
      typedef simdgroup_matrix<float, 8, 8> FMat;
      typedef vec<T, 8> T8;
      threadgroup T Ks[BK * LDK];
      threadgroup T Vs[BK * LDV];
      const int tid = int(thread_index_in_threadgroup);
      const int sg = int(simdgroup_index_in_threadgroup);
      const ushort lane = thread_index_in_simdgroup;
      const int head = GQA ? int(threadgroup_position_in_grid.y) * NSG + sg
                           : int(threadgroup_position_in_grid.y);
      const int kvHead = head / (HEADS / KV_HEADS);
      const int q0 = int(threadgroup_position_in_grid.x) * BQ;
      // simdgroup_matrix 8x8 thread layout (as in MLX steel): row fm, cols fn, fn + 1.
      const short qid = lane / 4;
      const short fm = (qid & 4) + ((lane / 2) % 4);
      const short fn = (qid & 2) * 2 + (lane % 2) * 2;
      const int row = q0 + (GQA ? 0 : sg * 8) + fm;
      const bool rowOK = row < ROWS;
      const float scale = scales[0], valueScale = scales[1];
      const int queryOffset = params[0], keyOffset = params[1], window = params[2];

      // Key range every row of this block may admit.
      int lo = 0;
      int hi = metal::min(KEYS, metal::max(0, queryOffset + metal::min(q0 + BQ, ROWS) - keyOffset));
      if (window > 0) lo = metal::max(0, queryOffset + q0 - (window - 1) - keyOffset);

      TMat Q[DF];
      {
        auto qr = q + (size_t(head) * ROWS + size_t(metal::min(row, ROWS - 1))) * D;
        for (int i = 0; i < DF; ++i) {
          thread auto& e = Q[i].thread_elements();
          e[0] = qr[i * 8 + fn];
          e[1] = qr[i * 8 + fn + 1];
        }
      }
      FMat O[VF];
      for (int i = 0; i < VF; ++i) O[i] = FMat(0.0f);
      // Running max and denominator; the sink is a key with logit `sink` and no value.
      float m = HAS_SINK ? float(sinks[head]) : -INFINITY;
      float l = HAS_SINK ? 1.0f : 0.0f;

      auto kBase = k + size_t(kvHead) * KEYS * D;
      auto vBase = v + size_t(kvHead) * KEYS * DV;
      auto maskRow = mask + size_t(metal::min(row, ROWS - 1)) * WORDS;
      // Blocks start on 32-key boundaries so each row reads one packed mask word.
      for (int k0 = lo & ~31; k0 < hi; k0 += BK) {
        threadgroup_barrier(mem_flags::mem_threadgroup);
        for (int idx = tid; idx < BK * DF; idx += NT) {
          int r = idx / DF, c = (idx % DF) * 8, key = k0 + r;
          T8 value = key < KEYS ? *(reinterpret_cast<const device T8*>(kBase + size_t(key) * D + c)) : T8(0);
          *(reinterpret_cast<threadgroup T8*>(Ks + r * LDK + c)) = value;
        }
        for (int idx = tid; idx < BK * VF; idx += NT) {
          int r = idx / VF, c = (idx % VF) * 8, key = k0 + r;
          T8 value = key < KEYS ? *(reinterpret_cast<const device T8*>(vBase + size_t(key) * DV + c)) : T8(0);
          *(reinterpret_cast<threadgroup T8*>(Vs + r * LDV + c)) = value;
        }
        threadgroup_barrier(mem_flags::mem_threadgroup);
        // Four independent accumulators per head-dim step (no 24-deep MMA chain).
        FMat S[4];
        for (int j = 0; j < 4; ++j) S[j] = FMat(0.0f);
        for (int i = 0; i < DF; ++i) {
          TMat Kt[4];
          for (int j = 0; j < 4; ++j)
            // B operand: K^T block, rows = head dims i*8.., cols = keys j*8..
            simdgroup_load(Kt[j], Ks + (j * 8) * LDK + i * 8, LDK, ulong2(0, 0), true);
          for (int j = 0; j < 4; ++j) simdgroup_multiply_accumulate(S[j], Q[i], Kt[j], S[j]);
        }
        // Scale, mask, block row max.
        const uint bits = rowOK ? uint(maskRow[k0 / 32]) : 0u;
        float blockMax = -INFINITY;
        for (int j = 0; j < 4; ++j) {
          thread auto& e = S[j].thread_elements();
          for (int t = 0; t < 2; ++t) {
            int bit = j * 8 + fn + t;
            bool ok = ((bits >> uint(bit)) & 1u) != 0u && k0 + bit < hi;
            e[t] = ok ? e[t] * scale : -INFINITY;
            blockMax = metal::max(blockMax, e[t]);
          }
        }
        blockMax = metal::max(blockMax, simd_shuffle_xor(blockMax, 1));
        blockMax = metal::max(blockMax, simd_shuffle_xor(blockMax, 8));
        // No branch around simdgroup products: a row with nothing admitted yet
        // keeps m = -inf, and `base` 0 makes its factor and weights exactly 0.
        float next = metal::max(m, blockMax);
        float base = next == -INFINITY ? 0.0f : next;
        float factor = metal::exp(m - base);
        float blockSum = 0.0f;
        TMat P[4];
        for (int j = 0; j < 4; ++j) {
          thread auto& e = S[j].thread_elements();
          thread auto& p = P[j].thread_elements();
          for (int t = 0; t < 2; ++t) {
            float w = metal::exp(e[t] - base);
            blockSum += w;
            p[t] = T(w);
          }
        }
        blockSum += simd_shuffle_xor(blockSum, 1);
        blockSum += simd_shuffle_xor(blockSum, 8);
        l = l * factor + blockSum;
        m = next;
        for (int i = 0; i < VF; ++i) {
          thread auto& e = O[i].thread_elements();
          e[0] *= factor;
          e[1] *= factor;
        }
        for (int j = 0; j < 4; ++j) {
          for (int i = 0; i < VF; ++i) {
            // B operand: V block, rows = keys j*8.., cols = value dims i*8..
            TMat Vt;
            simdgroup_load(Vt, Vs + (j * 8) * LDV + i * 8, LDV);
            simdgroup_multiply_accumulate(O[i], P[j], Vt, O[i]);
          }
        }
      }
      if (!rowOK) return;
      float norm = l > 0.0f ? valueScale / l : 0.0f;
      device T* outRow = out + (size_t(head) * ROWS + size_t(row)) * DV;
      for (int i = 0; i < VF; ++i) {
        thread auto& e = O[i].thread_elements();
        outRow[i * 8 + fn] = T(e[0] * norm);
        outRow[i * 8 + fn + 1] = T(e[1] * norm);
      }
      """)

  struct ShapeKey: Hashable, Sendable {
    let heads: Int, kvHeads: Int, depth: Int, valueDepth: Int, rows: Int, keys: Int, hasWindow: Bool, dtype: DType
    var text: String { "h\(heads)/kvh\(kvHeads)/d\(depth)/dv\(valueDepth)/q\(rows)/k\(keys)/w\(hasWindow ? 1 : 0)/\(dtype)" }
  }
  nonisolated(unsafe) private static var tunedVariants: [ShapeKey: String] = [:]
  private static let tuneLock = NSLock()

  /// Select the default hardware MMA + packed bitmask variant (`v3` per-KV-head when the GQA ratio
  /// fits a threadgroup, otherwise `v2` 4-simdgroup MMA) for an admitted prefill shape.
  static func defaultVariant(
    heads: Int, kvHeads: Int, hasWindow: Bool
  ) -> (simdgroups: Int?, perKVHead: Bool) {
    let group = heads / max(1, kvHeads)
    if (2...8).contains(group) {
      return (nil, true)
    }
    return (4, false)
  }

  /// Autotunes between `v3` (per-KV-head MMA), `v2` (4-simdgroup MMA), `v2_8` (8-simdgroup MMA), and `v1`.
  @discardableResult
  static func autotune(
    query: MLXArray, key: MLXArray, value: MLXArray, allowed: MLXArray, sink: MLXArray?,
    valueScale: Float?, layout: NativeNaiveN05Math.MaskLayout?,
    with tuner: KernelShapeAutotuner? = KernelShapeAutotuner.fromEnvironment()
  ) -> String {
    let heads = query.dim(1), kvHeads = key.dim(1), depth = query.dim(3), valueDepth = value.dim(3)
    let hasWindow = layout?.window != nil
    let def = defaultVariant(heads: heads, kvHeads: kvHeads, hasWindow: hasWindow)
    let defName = def.perKVHead ? "v3" : "v2"
    guard let tuner, admits(query: query, key: key, value: value, allowed: allowed) else {
      return defName
    }
    let keyObj = ShapeKey(
      heads: heads, kvHeads: kvHeads, depth: depth, valueDepth: valueDepth, rows: query.dim(2), keys: key.dim(2), hasWindow: hasWindow,
      dtype: query.dtype)
    var variants: [String] = [defName]
    for candidate in ["v3", "v2", "v2_8", "v1"] where !variants.contains(candidate) {
      if candidate == "v3" && (heads / max(1, kvHeads)) * 32 > 1024 { continue }
      variants.append(candidate)
    }
    let tolerance: Float = query.dtype == .bfloat16 ? 1.5e-2 : 3e-3
    let chosen = tuner.select(
      op: "orvlet_naive_n05_prefill_attn", quant: "\(query.dtype)", shape: keyObj.text,
      variants: variants, tolerance: tolerance
    ) { variant in
      switch variant {
      case "v3":
        return attention(
          query: query, key: key, value: value, allowed: allowed, sink: sink,
          valueScale: valueScale, layout: layout, simdgroups: nil, perKVHead: true) ?? query
      case "v2_8":
        return attention(
          query: query, key: key, value: value, allowed: allowed, sink: sink,
          valueScale: valueScale, layout: layout, simdgroups: 8, perKVHead: false) ?? query
      case "v1":
        return runV1(
          query: query, key: key, value: value, allowed: allowed, sink: sink,
          valueScale: valueScale, layout: layout)
      default:
        return attention(
          query: query, key: key, value: value, allowed: allowed, sink: sink,
          valueScale: valueScale, layout: layout, simdgroups: 4, perKVHead: false) ?? query
      }
    }
    tuneLock.withLock { tunedVariants[keyObj] = chosen }
    return chosen
  }

  private static func runV1(
    query: MLXArray, key: MLXArray, value: MLXArray, allowed: MLXArray, sink: MLXArray?,
    valueScale: Float?, layout: NativeNaiveN05Math.MaskLayout?
  ) -> MLXArray {
    let heads = query.dim(1), rows = query.dim(2), depth = query.dim(3)
    let keys = key.dim(2), valueDepth = value.dim(3)
    let offsets = layout.map { [Int32($0.queryOffset), Int32($0.keyOffset), Int32($0.window ?? 0)] }
      ?? [Int32(0), Int32(-keys), Int32(0)]
    let sinks = sink.map { $0.asType(query.dtype).reshaped(heads) }
      ?? MLXArray.zeros([heads], dtype: query.dtype)
    let groups = (rows + rowsPerGroup - 1) / rowsPerGroup
    return kernel(
      [contiguous(query), contiguous(key), contiguous(value), contiguous(allowed.asType(.bool)),
       sinks, MLXArray(offsets), MLXArray([Float(1 / sqrt(Double(depth))), valueScale ?? 1])],
      template: [
        ("T", query.dtype), ("D", depth), ("DV", valueDepth), ("HEADS", heads),
        ("KV_HEADS", key.dim(1)), ("ROWS", rows), ("KEYS", keys), ("HAS_SINK", sink != nil),
      ],
      grid: (groups * 128, heads, 1), threadGroup: (128, 1, 1),
      outputShapes: [[1, heads, rows, valueDepth]], outputDTypes: [query.dtype])[0]
  }

  /// [1, heads, rows, valueDims] in the query dtype, or nil when the shape is
  /// not admitted (callers keep the MLX-op path). Automatically promotes to the
  /// hardware `simdgroup_matrix` MMA + packed bitmask kernel (`v3`/`v2`) when
  /// preconditions hold, while honoring explicit `ORVLET_TMP_ATTN` overrides.
  static func attention(
    query: MLXArray, key: MLXArray, value: MLXArray, allowed: MLXArray, sink: MLXArray?,
    valueScale: Float?, layout: NativeNaiveN05Math.MaskLayout?, simdgroups: Int? = nil,
    perKVHead: Bool = false
  ) -> MLXArray? {
    guard admits(query: query, key: key, value: value, allowed: allowed) else { return nil }
    let heads = query.dim(1), rows = query.dim(2), depth = query.dim(3)
    let keys = key.dim(2), valueDepth = value.dim(3)
    var resolvedSimdgroups = simdgroups
    var resolvedPerKVHead = perKVHead
    var forceV1 = false
    switch ProcessInfo.processInfo.environment["ORVLET_TMP_ATTN"] {
    case "off": return nil
    case "v1":
      forceV1 = true
      resolvedSimdgroups = nil
      resolvedPerKVHead = false
    case "v2":
      if resolvedSimdgroups == nil { resolvedSimdgroups = 4 }
    case "v3":
      resolvedPerKVHead = true
    case "swa2":
      if layout?.window == nil { return nil }
      if resolvedSimdgroups == nil { resolvedSimdgroups = 4 }
    default:
      if resolvedSimdgroups == nil && !resolvedPerKVHead {
        let keyObj = ShapeKey(
          heads: heads, kvHeads: key.dim(1), depth: depth, valueDepth: valueDepth, rows: rows, keys: keys,
          hasWindow: layout?.window != nil, dtype: query.dtype)
        if let tuned = tuneLock.withLock({ tunedVariants[keyObj] }) {
          switch tuned {
          case "v1": forceV1 = true
          case "v3": resolvedPerKVHead = true
          case "v2_8": resolvedSimdgroups = 8
          default: resolvedSimdgroups = 4
          }
        } else {
          let def = defaultVariant(heads: heads, kvHeads: key.dim(1), hasWindow: layout?.window != nil)
          resolvedSimdgroups = def.simdgroups
          resolvedPerKVHead = def.perKVHead
        }
      }
    }
    if forceV1 {
      return runV1(
        query: query, key: key, value: value, allowed: allowed, sink: sink,
        valueScale: valueScale, layout: layout)
    }
    // Without a layout every key column is a candidate.
    let offsets = layout.map { [Int32($0.queryOffset), Int32($0.keyOffset), Int32($0.window ?? 0)] }
      ?? [Int32(0), Int32(-keys), Int32(0)]
    let sinks = sink.map { $0.asType(query.dtype).reshaped(heads) }
      ?? MLXArray.zeros([heads], dtype: query.dtype)
    let inputs = [
      contiguous(query), contiguous(key), contiguous(value), contiguous(allowed.asType(.bool)),
      sinks, MLXArray(offsets), MLXArray([Float(1 / sqrt(Double(depth))), valueScale ?? 1]),
    ]
    if resolvedPerKVHead || resolvedSimdgroups != nil {
      let group = heads / key.dim(1)
      let nsg = resolvedPerKVHead ? group : resolvedSimdgroups!
      if nsg * 32 <= 1024 {
        let block = resolvedPerKVHead ? 8 : nsg * 8
        var packed = inputs
        packed[3] = packedMask(allowed)
        return kernelV2(
          packed,
          template: [
            ("T", query.dtype), ("D", depth), ("DV", valueDepth), ("HEADS", heads),
            ("KV_HEADS", key.dim(1)), ("ROWS", rows), ("KEYS", keys), ("HAS_SINK", sink != nil),
            ("NSG", nsg), ("WORDS", (keys + 31) / 32), ("GQA", resolvedPerKVHead),
          ],
          grid: ((rows + block - 1) / block * nsg * 32, resolvedPerKVHead ? key.dim(1) : heads, 1),
          threadGroup: (nsg * 32, 1, 1),
          outputShapes: [[1, heads, rows, valueDepth]], outputDTypes: [query.dtype])[0]
      }
    }
    return runV1(
      query: query, key: key, value: value, allowed: allowed, sink: sink,
      valueScale: valueScale, layout: layout)
  }
}
