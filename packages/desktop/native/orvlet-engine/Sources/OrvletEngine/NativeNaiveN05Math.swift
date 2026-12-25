// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Reference math follows the Naive-N0.5-Flash vendor revision ported by Osaurus
// (vmlx-swift, MIT); see THIRD-PARTY-NOTICES.md.
// Modified by Orvlet: public MLX Swift operations, grouped prefill and fused decode attention,
// exact decode masks, a paired KV/indexer cache and fused Metal kernels.

import Foundation
import MLX
import MLXLMCommon
import MLXNN

/// Naive-N0.5 reference operations. Optimized paths must match these results.
enum NativeNaiveN05Math {
  /// One forward's positions only. Reusing these lazy arrays across layers
  /// avoids rebuilding identical trigonometric graphs; nothing survives into
  /// the next decode step or into a restored KV cache.
  final class RotaryTables {
    private struct Key: Hashable {
      let dimensions: Int
      let theta: Double
      let dtype: DType
    }
    private let positions: MLXArray
    private var values: [Key: (MLXArray, MLXArray)] = [:]
    init(positions: MLXArray) {
      self.positions = positions
    }
    func phases(dimensions: Int, theta: Double, dtype: DType) -> (MLXArray, MLXArray) {
      let key = Key(dimensions: dimensions, theta: theta, dtype: dtype)
      if let found = values[key] { return found }
      let result = NativeNaiveN05Math.rotaryPhases(
        positions: positions, dimensions: dimensions, theta: theta, dtype: dtype)
      values[key] = result
      return result
    }
  }

  /// E4M3FN-style rounding for indexer activations (fp8_e4m3 declared packs).
  static func roundIndexerFP8(_ input: MLXArray) -> MLXArray {
    let x = input.asType(.float32)
    let scale = maximum(abs(x).max(axis: -1, keepDims: true), 1e-4) / 448
    let normalized = clip(x / scale, min: -448, max: 448)
    // E4M3FN subnormal spacing is 2^-9; normals have three mantissa bits.
    let exponent = maximum(floor(log2(maximum(abs(normalized), 1.0 / 512))), -6)
    let spacing = pow(MLXArray(Float(2)), exponent - 3)
    return round(normalized / spacing) * spacing * scale
  }

  /// One-launch `roundIndexerFP8` over contiguous rows of `D` (a multiple of 32)
  /// with F32 output. Operations mirror the element-wise MLX kernels: correctly
  /// rounded division (fast division differs in ~46% of elements), precise log2
  /// and pow, rint.
  static let indexerFP8Kernel = MLXFast.metalKernel(
    name: "orvlet_naive_n05_indexer_fp8_v2", inputNames: ["x"], outputNames: ["out"],
    source: """
      uint lane = thread_index_in_simdgroup;
      size_t base = size_t(threadgroup_position_in_grid.y) * D;
      float v[D / 32];
      float m = 0.0f;
      for (uint k = 0; k < D / 32; k++) {
        v[k] = float(x[base + lane + 32 * k]);
        m = metal::max(m, metal::abs(v[k]));
      }
      m = simd_max(m);
      float scale = metal::precise::divide(metal::max(m, 1e-4f), 448.0f);
      for (uint k = 0; k < D / 32; k++) {
        float n = metal::precise::divide(v[k], scale);
        n = metal::min(metal::max(n, -448.0f), 448.0f);
        float e = metal::max(
            metal::floor(metal::precise::log2(metal::max(metal::abs(n), 0.001953125f))), -6.0f);
        float spacing = metal::precise::pow(2.0f, e - 3.0f);
        float r = metal::rint(metal::precise::divide(n, spacing)) * spacing;
        out[base + lane + 32 * k] = r * scale;
      }
      """, ensureRowContiguous: false)

  static func usesFusedIndexerFP8(_ x: MLXArray) -> Bool {
    !referenceDecode && x.ndim >= 1 && x.dim(-1) > 0 && x.dim(-1).isMultiple(of: 32)
      && x.dim(-1) <= 512 && [.float16, .bfloat16, .float32].contains(x.dtype)
      && Device.defaultDevice().deviceType == .gpu
  }

  /// `roundIndexerFP8` (last axis) in one launch when admitted.
  static func roundIndexerFP8Fused(_ input: MLXArray) -> MLXArray {
    guard usesFusedIndexerFP8(input) else { return roundIndexerFP8(input) }
    let depth = input.dim(-1)
    return indexerFP8Kernel(
      [contiguous(input)], template: [("D", depth)],
      grid: (32, input.size / depth, 1), threadGroup: (32, 1, 1),
      outputShapes: [input.shape], outputDTypes: [.float32])[0]
  }

  /// One-launch router selection: MLX's sigmoid on F32 logits, then the first
  /// `K` entries of the stable ascending argsort of `-(p + correction)` (the
  /// pinned MLX runs GPU `argPartition` as a stable merge argsort), and the
  /// unbiased probabilities at those entries, in that order. One simdgroup per
  /// row of `E` experts; ties go to the lower expert index, as in a stable sort.
  static let routerRegistration = NativeRegisteredMetalKernel(
    name: "orvlet_naive_n05_router_topk_v1", inputNames: ["logits", "correction"],
    outputNames: ["indices", "picked"],
    source: """
      uint lane = thread_index_in_simdgroup;
      size_t row = threadgroup_position_in_grid.y;
      float p[E / 32];
      float n[E / 32];
      uint used = 0;
      for (uint k = 0; k < E / 32; k++) {
        uint e = lane + 32 * k;
        float x = logits[row * E + e];
        // MLX v0.32.4 (2026-10-29 pin bump, upstream #4461): Sigmoid uses precise::exp so eager
        // and compiled sigmoid agree; the reference this kernel must match bit for bit moved with
        // it. The EXP_FAST branch stays the fast diagnostic variant.
        float y = 1.0f / (1.0f + (EXP_FAST ? metal::fast::exp(metal::abs(x)) : metal::precise::exp(metal::abs(x))));
        p[k] = (x < 0) ? y : 1.0f - y;
        n[k] = -(p[k] + correction[e]);
      }
      for (uint r = 0; r < K; r++) {
        float best = INFINITY;
        uint index = E;
        for (uint k = 0; k < E / 32; k++) {
          uint e = lane + 32 * k;
          if ((used & (1u << k)) == 0 && (n[k] < best || (n[k] == best && e < index))) {
            best = n[k];
            index = e;
          }
        }
        for (ushort offset = 16; offset > 0; offset >>= 1) {
          float otherBest = simd_shuffle_down(best, offset);
          uint otherIndex = simd_shuffle_down(index, offset);
          if (otherBest < best || (otherBest == best && otherIndex < index)) {
            best = otherBest;
            index = otherIndex;
          }
        }
        index = simd_broadcast(index, 0);
        if (lane == index % 32) {
          uint k = index / 32;
          used |= 1u << k;
          indices[row * K + r] = index;
          picked[row * K + r] = p[k];
        }
      }
      """, ensureRowContiguous: true)
  static let routerKernel = routerRegistration.make()

  static func usesFusedRouter(_ logits: MLXArray, routes: Int) -> Bool {
    !referenceDecode && logits.ndim >= 1 && logits.dtype == .float32
      && logits.dim(-1) >= 32 && logits.dim(-1) <= 1024 && logits.dim(-1).isMultiple(of: 32)
      && routes > 0 && routes <= logits.dim(-1) && Device.defaultDevice().deviceType == .gpu
  }

  /// Fused `argPartition(-(sigmoid(logits) + correction))[..<routes]` and the
  /// gathered `sigmoid(logits)`; `fastExp` is a diagnostic variant only.
  static func routerTopK(
    logits: MLXArray, correction: MLXArray, routes: Int, fastExp: Bool = false
  ) -> (indices: MLXArray, picked: MLXArray) {
    let experts = logits.dim(-1), rows = logits.size / experts
    var shape = logits.shape
    shape[shape.count - 1] = routes
    let out = routerKernel(
      [logits, correction.asType(.float32)],
      template: [("E", experts), ("K", routes), ("EXP_FAST", fastExp ? 1 : 0)],
      grid: (32, rows, 1), threadGroup: (32, 1, 1),
      outputShapes: [shape, shape], outputDTypes: [.uint32, .float32])
    return (out[0], out[1])
  }

  /// `h = a + b` (rounded to T, as MLX's add) and `rmsNorm(h, weight, eps)` in
  /// one launch. The reduction repeats MLX's `rms_single_row` exactly (4 reads
  /// per thread, `D / 4` threads, simd_sum per simdgroup, then a simd_sum of
  /// the simdgroup sums, `precise::rsqrt`), so both outputs equal the separate
  /// add and `MLXFast.rmsNorm` bit for bit for F16/BF16 (F32 measured different
  /// and keeps the separate operations). Rows up to 4096 (MLX's single-row limit).
  static let addRMSNormRegistration = NativeRegisteredMetalKernel(
    name: "orvlet_naive_n05_add_rms_v1", inputNames: ["a", "b", "weight", "eps"],
    outputNames: ["sum", "normed"],
    source: """
      threadgroup float local_inv_mean[1];
      threadgroup float local_sums[32];
      uint lid = thread_position_in_threadgroup.x;
      uint lane = thread_index_in_simdgroup;
      uint group = simdgroup_index_in_threadgroup;
      size_t base = size_t(threadgroup_position_in_grid.y) * D + lid * 4;
      T h[4];
      float acc = 0;
      for (int i = 0; i < 4; i++) {
        if (lid * 4 + i < D) {
          h[i] = a[base + i] + b[base + i];
          sum[base + i] = h[i];
          float xi = h[i];
          acc += xi * xi;
        }
      }
      acc = simd_sum(acc);
      if (group == 0) { local_sums[lane] = 0; }
      threadgroup_barrier(mem_flags::mem_threadgroup);
      if (lane == 0) { local_sums[group] = acc; }
      threadgroup_barrier(mem_flags::mem_threadgroup);
      if (group == 0) {
        acc = simd_sum(local_sums[lane]);
        if (lane == 0) { local_inv_mean[0] = metal::precise::rsqrt(acc / D + eps[0]); }
      }
      threadgroup_barrier(mem_flags::mem_threadgroup);
      for (int i = 0; i < 4; i++) {
        if (lid * 4 + i < D) {
          normed[base + i] = weight[lid * 4 + i] * static_cast<T>(h[i] * local_inv_mean[0]);
        }
      }
      """, ensureRowContiguous: true)
  static let addRMSNormKernel = addRMSNormRegistration.make()

  static func usesFusedAddRMSNorm(_ a: MLXArray, _ b: MLXArray, weight: MLXArray) -> Bool {
    !referenceDecode && a.shape == b.shape && a.dtype == b.dtype && weight.dtype == a.dtype
      && [.float16, .bfloat16].contains(a.dtype) && a.ndim >= 1
      && weight.ndim == 1 && weight.dim(0) == a.dim(-1) && a.dim(-1).isMultiple(of: 128)
      && a.dim(-1) >= 128 && a.dim(-1) <= 4096 && Device.defaultDevice().deviceType == .gpu
  }

  private static let epsilonLock = NSLock()
  nonisolated(unsafe) private static var epsilonArrays: [UInt32: MLXArray] = [:]

  /// One shared scalar per epsilon, so a forward does not upload it per layer.
  private static func epsilonArray(_ eps: Float) -> MLXArray {
    epsilonLock.withLock {
      if let found = epsilonArrays[eps.bitPattern] { return found }
      let array = MLXArray([eps])
      eval(array)
      epsilonArrays[eps.bitPattern] = array
      return array
    }
  }

  /// `(a + b, rmsNorm(a + b))`; falls back to the separate operations.
  static func addRMSNorm(_ a: MLXArray, _ b: MLXArray, weight: MLXArray, eps: Float)
    -> (sum: MLXArray, normed: MLXArray)
  {
    guard usesFusedAddRMSNorm(a, b, weight: weight) else {
      let h = a + b
      return (h, MLXFast.rmsNorm(h, weight: weight, eps: eps))
    }
    let depth = a.dim(-1)
    let out = addRMSNormKernel(
      [a, b, weight, epsilonArray(eps)],
      template: [("T", a.dtype), ("D", depth)],
      grid: (depth / 4, a.size / depth, 1), threadGroup: (depth / 4, 1, 1),
      outputShapes: [a.shape, a.shape], outputDTypes: [a.dtype, a.dtype])
    return (out[0], out[1])
  }

  /// GPTNeoX half-rotation on only the prefix; positions may differ per batch.
  private static func rotaryPhases(
    positions: MLXArray, dimensions: Int, theta: Double, dtype: DType
  ) -> (MLXArray, MLXArray) {
    let inverse = exp(-MLXArray(0..<dimensions / 2).asType(.float32)
      * (Float(2 * log(theta)) / Float(dimensions)))
    let angle = positions.asType(.float32).expandedDimensions(axis: -1) * inverse
    return (cos(angle).expandedDimensions(axis: 1).asType(dtype),
      sin(angle).expandedDimensions(axis: 1).asType(dtype))
  }

  static func rotary(
    _ x: MLXArray, positions: MLXArray, dimensions: Int, theta: Double,
    tables: RotaryTables? = nil
  ) -> MLXArray {
    precondition(dimensions > 0 && dimensions.isMultiple(of: 2) && dimensions <= x.dim(-1))
    let (c, s) = tables?.phases(dimensions: dimensions, theta: theta, dtype: x.dtype)
      ?? rotaryPhases(positions: positions, dimensions: dimensions, theta: theta, dtype: x.dtype)
    let a = x[.ellipsis, ..<(dimensions / 2)]
    let b = x[.ellipsis, (dimensions / 2)..<dimensions]
    let rotated = concatenated([a * c - b * s, b * c + a * s], axis: -1)
    return dimensions == x.dim(-1)
      ? rotated : concatenated([rotated, x[.ellipsis, dimensions...]], axis: -1)
  }

  /// One-launch `rotary` for a projection still in [B, L, H, D] layout (before
  /// the head transpose). Each product, difference and sum is rounded to the
  /// tensor dtype exactly as the separate MLX element-wise ops round them, so
  /// the result equals `rotary(x.transposed(0, 2, 1, 3), ...)` bit for bit.
  static let rotaryRegistration = NativeRegisteredMetalKernel(
    name: "orvlet_naive_n05_rotary_blhd_v1", inputNames: ["x", "cosines", "sines"],
    outputNames: ["out"],
    source: """
      uint i = thread_position_in_grid.x;
      if (i >= TOTAL) { return; }
      uint j = i % D;
      if (j >= DIMS) { out[i] = x[i]; return; }
      uint t = (i / (D * H)) * HALF + (j % HALF);
      T c = cosines[t];
      T s = sines[t];
      if (j < HALF) {
        T a = x[i];
        T b = x[i + HALF];
        T p = a * c;
        T q = b * s;
        out[i] = p - q;
      } else {
        T a = x[i - HALF];
        T b = x[i];
        T p = b * c;
        T q = a * s;
        out[i] = p + q;
      }
      """, ensureRowContiguous: true)
  static let rotaryKernel = rotaryRegistration.make()

  /// TEMPORARY A/B switch: ORVLET_N05_REFERENCE_DECODE=1 restores the previous decode path.
  static let referenceDecode = ProcessInfo.processInfo.environment["ORVLET_N05_REFERENCE_DECODE"] == "1"

  static func usesFusedRotary(_ x: MLXArray) -> Bool {
    !referenceDecode && x.ndim == 4 && [.float16, .bfloat16].contains(x.dtype) && x.size < Int(UInt32.max)
      && Device.defaultDevice().deviceType == .gpu
  }

  /// `rotary` on `x` in [B, L, H, D] layout; returns [B, L, H, D].
  static func rotaryBLHD(
    _ x: MLXArray, positions: MLXArray, dimensions: Int, theta: Double,
    tables: RotaryTables? = nil
  ) -> MLXArray {
    precondition(dimensions > 0 && dimensions.isMultiple(of: 2) && dimensions <= x.dim(-1))
    guard usesFusedRotary(x) else {
      return rotary(
        x.transposed(0, 2, 1, 3), positions: positions, dimensions: dimensions, theta: theta,
        tables: tables
      ).transposed(0, 2, 1, 3)
    }
    let (c, s) = tables?.phases(dimensions: dimensions, theta: theta, dtype: x.dtype)
      ?? rotaryPhases(positions: positions, dimensions: dimensions, theta: theta, dtype: x.dtype)
    // Phases are [B, 1, L, dims/2]; a batch of one broadcasts over B.
    let rows = [x.dim(0), 1, x.dim(1), dimensions / 2]
    let cosines = contiguous(broadcast(c, to: rows))
    let sines = contiguous(broadcast(s, to: rows))
    return rotaryKernel(
      [contiguous(x), cosines, sines],
      template: [
        ("T", x.dtype), ("TOTAL", x.size), ("D", x.dim(3)), ("H", x.dim(2)),
        ("DIMS", dimensions), ("HALF", dimensions / 2),
      ],
      grid: ((x.size + 255) / 256 * 256, 1, 1), threadGroup: (256, 1, 1),
      outputShapes: [x.shape], outputDTypes: [x.dtype])[0]
  }

  static func maskPositionRange(start: Int, count: Int) -> MLXArray {
    precondition(count >= 0)
    return MLXArray(start..<(start + count))
  }

  static func allowedMask(
    padding: MLXArray, queryOffset: Int, length: Int, keyOffset: Int, keyLength: Int,
    window: Int?
  ) -> MLXArray {
    let q = maskPositionRange(start: queryOffset, count: length)
      .expandedDimensions(axis: -1)
    let k = maskPositionRange(start: keyOffset, count: keyLength)
    var mask = q .>= k
    if let window { mask = mask .&& (q - k .< window) }
    return mask.expandedDimensions(axis: 0)
      .&& padding[0..., keyOffset ..< keyOffset + keyLength].expandedDimensions(axis: 1)
  }

  /// MLX merge-sort preserves left input on equality. Descending order is
  /// obtained by negating scores rather than reversing sorted equal keys.
  ///
  /// The optimized form selects the same set without index sorting or a
  /// scatter: a value partition yields the topK-th largest score, every key
  /// above it is kept, and keys equal to it are kept left-to-right until topK
  /// keys are selected, which is exactly the stable-sort tie order.
  static func sparseMask(scores: MLXArray, allowed: MLXArray, topK: Int) -> MLXArray {
    // Selecting every key cannot change the causal/padding mask. The scores
    // stay lazy and are never evaluated in this case.
    if scores.dim(-1) <= topK { return allowed }
    return allowed .&& sparseSelection(scores: which(allowed, scores, MLXArray(-Float.infinity)), topK: topK)
  }

  /// `sparseMask` when every key is admissible (single-token decode without
  /// padding): nil means "all keys", exactly as an all-true causal mask.
  static func sparseMask(scores: MLXArray, topK: Int) -> MLXArray? {
    scores.dim(-1) <= topK ? nil : sparseSelection(scores: scores, topK: topK)
  }

  private static func sparseSelection(scores masked: MLXArray, topK: Int) -> MLXArray {
    let threshold = -partitioned(-masked, kth: topK - 1, axis: -1)[
      .ellipsis, (topK - 1)..<topK]
    let above = masked .> threshold
    let tie = masked .== threshold
    let needed = MLXArray(Int32(topK)) - above.asType(.int32).sum(axis: -1, keepDims: true)
    let tieRank = cumsum(tie.asType(.int32), axis: -1)
    return above .|| (tie .&& (tieRank .<= needed))
  }

  /// Former argSort selection; test reference for `sparseMask`.
  static func referenceSparseMask(scores: MLXArray, allowed: MLXArray, topK: Int) -> MLXArray {
    if scores.dim(-1) <= topK { return allowed }
    let masked = which(allowed, scores, MLXArray(-Float.infinity))
    let selected = argSort(-masked, axis: -1)[.ellipsis, ..<min(topK, scores.dim(-1))]
    let picked = putAlong(
      MLXArray.zeros(scores.shape, dtype: .bool), selected,
      values: MLXArray(true), axis: -1)
    return allowed .&& picked
  }

  /// The pinned Metal vector kernel (patches/mlx-swift-sdpa-vector-192-128-*)
  /// supports asymmetric 192/128 heads only for short queries. Larger prefill
  /// retains the independent reference.
  static func usesAsymmetricDecodeSDPA(query: MLXArray, key: MLXArray, value: MLXArray) -> Bool {
    guard query.ndim == 4, key.ndim == 4, value.ndim == 4,
      query.dtype == key.dtype, query.dtype == value.dtype,
      [.float32, .float16, .bfloat16].contains(query.dtype),
      query.dim(-1) == 192, key.dim(-1) == 192, value.dim(-1) == 128,
      query.dim(0) == key.dim(0), key.dim(0) == value.dim(0),
      query.dim(1) > 0, key.dim(1) > 0, query.dim(1).isMultiple(of: key.dim(1)),
      key.dim(1) == value.dim(1), key.dim(2) == value.dim(2),
      query.dim(2) > 0, query.dim(2) <= 8, query.dim(2) <= key.dim(2)
    else { return false }
    return query.dim(2) <= 32 / (query.dim(1) / key.dim(1))
  }

  /// Positions behind an `allowedMask`: query row i is absolute position
  /// `queryOffset + i`, key column j is `keyOffset + j`. Declaring it lets
  /// grouped prefill skip key columns the causal/window mask always rejects.
  struct MaskLayout: Equatable {
    let queryOffset: Int
    let keyOffset: Int
    let window: Int?
  }

  /// Fused MLX SDPA for eligible decode shapes; the fused prefill kernel
  /// (`NativeNaiveN05PrefillAttention`) for batch-1 f16/bf16 prefill; grouped
  /// chunked attention otherwise (reference attention only for shapes
  /// without a GQA grouping).
  static func attention(
    query: MLXArray, key: MLXArray, value: MLXArray, allowed suppliedAllowed: MLXArray?,
    sink: MLXArray?, valueScale: Float?, layout: MaskLayout? = nil
  ) -> MLXArray {
    // nil admits every key (single-token decode): no mask, and the row has a key.
    if suppliedAllowed == nil, usesAsymmetricDecodeSDPA(query: query, key: key, value: value) {
      var v = value
      if let valueScale { v = v * MLXArray(valueScale, dtype: v.dtype) }
      return MLXFast.scaledDotProductAttention(
        queries: query, keys: key, values: v,
        scale: Float(1 / sqrt(Double(query.dim(-1)))),
        mask: MLXArray?.none, sinks: sink?.asType(query.dtype))
    }
    let allowed = suppliedAllowed
      ?? MLXArray.ones([query.dim(0), query.dim(2), key.dim(2)], dtype: .bool)
    guard usesAsymmetricDecodeSDPA(query: query, key: key, value: value) else {
      guard query.ndim == 4, key.ndim == 4, value.ndim == 4, key.dim(1) > 0,
        query.dim(1).isMultiple(of: key.dim(1)), key.dim(1) == value.dim(1)
      else {
        return referenceAttention(
          query: query, key: key, value: value, allowed: allowed, sink: sink,
          valueScale: valueScale)
      }
      if let fused = NativeNaiveN05PrefillAttention.attention(
        query: query, key: key, value: value, allowed: allowed, sink: sink,
        valueScale: valueScale, layout: layout)
      { return fused }
      return groupedAttention(
        query: query, key: key, value: value, allowed: allowed, sink: sink,
        valueScale: valueScale, layout: layout)
    }
    var v = value
    if let valueScale { v = v * MLXArray(valueScale, dtype: v.dtype) }
    let result = MLXFast.scaledDotProductAttention(
      queries: query, keys: key, values: v,
      scale: Float(1 / sqrt(Double(query.dim(-1)))),
      mask: allowed.expandedDimensions(axis: 1), sinks: sink?.asType(query.dtype))
    // A false bool mask becomes a finite minimum in SDPA, so an all-masked row
    // without a sink would average V. Preserve the reference zero output.
    let hasKey = allowed.any(axis: -1).expandedDimensions(axis: 1).expandedDimensions(axis: -1)
    return which(hasKey, result, MLXArray.zeros(result.shape, dtype: result.dtype))
  }

  /// Prefill attention equal to `referenceAttention` up to float summation
  /// order. Queries are grouped per KV head ([B, kv, groups*rows, D]) so K/V
  /// are never repeated, and processed in query-row chunks so the logits of a
  /// chunk stay within `logitBudget` elements. With a `layout`, each chunk
  /// multiplies only the key columns the causal (and sliding-window) mask can
  /// admit; excluded columns are exactly zero after the reference softmax.
  /// Logits keep the query dtype as in the reference; softmax (with the sink
  /// column) runs in F32 and an all-masked row without a sink yields zero.
  static func groupedAttention(
    query: MLXArray, key: MLXArray, value: MLXArray, allowed: MLXArray, sink: MLXArray?,
    valueScale: Float?, layout: MaskLayout?, logitBudget: Int = 1 << 26,
    queryChunk: Int? = nil
  ) -> MLXArray {
    let batch = query.dim(0), heads = query.dim(1), rows = query.dim(2)
    let depth = query.dim(3), kvHeads = key.dim(1), groups = heads / kvHeads
    let keyCount = key.dim(2), valueDepth = value.dim(3)
    precondition(allowed.ndim == 3 && allowed.dim(1) == rows && allowed.dim(2) == keyCount)
    var v = value
    if let valueScale { v = v * MLXArray(valueScale, dtype: v.dtype) }
    let scale = Float(1 / sqrt(Double(depth)))
    let grouped = query.reshaped(batch, kvHeads, groups, rows, depth)
    let sinkColumn = sink.map { $0.asType(query.dtype).reshaped(1, kvHeads, groups, 1, 1) }
    let span: Int
    if let window = layout?.window { span = min(keyCount, 512 + window - 1) } else { span = keyCount }
    let chunk = max(1, min(
      rows, queryChunk ?? (layout?.window != nil ? 512 : max(32, logitBudget / max(1, heads * span)))))
    var outputs: [MLXArray] = []
    for start in stride(from: 0, to: rows, by: chunk) {
      let end = min(rows, start + chunk), count = end - start
      var low = 0, high = keyCount
      if let layout {
        high = min(keyCount, max(0, layout.queryOffset + end - layout.keyOffset))
        if let window = layout.window {
          low = min(keyCount, max(0, layout.queryOffset + start - (window - 1) - layout.keyOffset))
        }
        if high <= low { low = 0; high = max(1, min(keyCount, high)) }
      }
      let width = high - low
      let q = grouped[0..., 0..., 0..., start..<end, 0...].reshaped(batch, kvHeads, groups * count, depth)
      let k = key[0..., 0..., low..<high, 0...]
      var logits = (matmul(q, k.swappedAxes(-1, -2)) * scale)
        .reshaped(batch, kvHeads, groups, count, width)
      let mask = allowed[0..., start..<end, low..<high].expandedDimensions(axes: [1, 2])
      logits = which(mask, logits, MLXArray(-Float.infinity, dtype: logits.dtype))
      if let sinkColumn {
        logits = concatenated(
          [logits, broadcast(sinkColumn, to: [batch, kvHeads, groups, count, 1])], axis: -1)
      }
      let probabilities =
        nanToNum(softmax(logits.asType(.float32), axis: -1), nan: 0)[.ellipsis, ..<width]
        .asType(v.dtype).reshaped(batch, kvHeads, groups * count, width)
      outputs.append(
        matmul(probabilities, v[0..., 0..., low..<high, 0...])
          .reshaped(batch, kvHeads, groups, count, valueDepth))
    }
    let joined = outputs.count == 1 ? outputs[0] : concatenated(outputs, axis: 3)
    return joined.reshaped(batch, heads, rows, valueDepth)
  }

  /// Vendor reference attention with attention-sink and value-scale support.
  /// Keys are repeated per query group (192/128 head pairs are asymmetric).
  static func referenceAttention(
    query: MLXArray, key: MLXArray, value: MLXArray, allowed: MLXArray, sink: MLXArray?,
    valueScale: Float?
  ) -> MLXArray {
    let repeats = query.dim(1) / key.dim(1)
    let k = repeated(key, count: repeats, axis: 1)
    var v = repeated(value, count: repeats, axis: 1)
    if let valueScale { v = v * MLXArray(valueScale, dtype: v.dtype) }
    var logits = matmul(query, k.swappedAxes(-1, -2)) * Float(1 / sqrt(Double(query.dim(-1))))
    logits = which(
      allowed.expandedDimensions(axis: 1), logits,
      MLXArray(-Float.infinity, dtype: logits.dtype))
    if let sink {
      let column = broadcast(
        sink.asType(logits.dtype).reshaped(1, -1, 1, 1),
        to: [query.dim(0), query.dim(1), query.dim(2), 1])
      logits = concatenated([logits, column], axis: -1)
    }
    let probabilities =
      nanToNum(softmax(logits.asType(.float32), axis: -1), nan: 0)[.ellipsis, ..<key.dim(2)]
      .asType(v.dtype)
    return matmul(probabilities, v)
  }
}

/// Model-owned transactional pair: sparse indexer rows cannot be restored or
/// trimmed independently of attention KV. Sliding caches retain window-1 rows.
/// Values are stored already multiplied by the checkpoint's value scale (v2;
/// v1 snapshots stored unscaled values and are refused).
/// Full-history caches grow preallocated buffers in `step`-row blocks and write
/// new rows in place, so a decode step does not copy the whole history.
final class NativeNaiveN05Cache: KVCache {
  enum Failure: Error { case invalidGeometry, invalidCompanion }
  private(set) var offset: Int = 0
  var maxSize: Int? { window }
  let window: Int?
  let requiresIndexer: Bool
  static let step = 256
  /// Backing arrays; only the first `stored` rows along axis 2 are valid.
  private var storage: [MLXArray] = []
  private var stored = 0
  private var rows: [MLXArray] {
    storage.map { $0.dim(2) == stored ? $0 : $0[0..., 0..., ..<stored, 0...] }
  }

  init(window: Int?, requiresIndexer: Bool) {
    precondition(window == nil || window! > 0)
    self.window = window
    self.requiresIndexer = requiresIndexer
  }

  var keyOffset: Int { offset - stored }

  func innerState() -> [MLXArray] { rows }

  func makeMask(n: Int, windowSize: Int?, returnArray: Bool) -> MLXFast.ScaledDotProductAttentionMaskMode {
    let length = stored + n
    let padding = MLXArray.ones([1, offset + n], dtype: .bool)
    return .array(
      NativeNaiveN05Math.allowedMask(
        padding: padding, queryOffset: offset, length: n, keyOffset: keyOffset,
        keyLength: length, window: window ?? windowSize))
  }

  var diskCacheStateIdentifier: String {
    "naive-n05-paired-v2-window-\(window ?? 0)-indexer-\(requiresIndexer)"
  }

  var state: [MLXArray] {
    get { rows }
    set {
      precondition(newValue.isEmpty || valid(newValue, offset: offset))
      storage = newValue
      stored = newValue.first?.dim(2) ?? 0
    }
  }

  var metaState: [String] {
    get { [diskCacheStateIdentifier, String(offset)] }
    set {
      precondition(newValue.count == 2 && newValue[0] == diskCacheStateIdentifier)
      offset = Int(newValue[1])!
    }
  }

  private func valid(_ arrays: [MLXArray], offset: Int) -> Bool {
    if offset == 0 && arrays.isEmpty { return true }
    guard offset >= 0, arrays.count == (requiresIndexer ? 3 : 2),
      arrays.allSatisfy({ $0.ndim == 4 }), let key = arrays.first,
      key.dim(2) <= offset, arrays[1].dim(0) == key.dim(0),
      arrays[1].dim(1) == key.dim(1), arrays[1].dim(2) == key.dim(2)
    else { return false }
    if let window, key.dim(2) != min(offset, window - 1) { return false }
    if window == nil && key.dim(2) != offset { return false }
    if requiresIndexer {
      let index = arrays[2]
      guard index.dim(0) == key.dim(0), index.dim(1) == 1,
        index.dim(2) == key.dim(2), index.dtype == .float32
      else { return false }
    }
    return true
  }

  func append(
    keys: MLXArray, values: MLXArray, indexer: MLXArray?
  ) throws -> (MLXArray, MLXArray, MLXArray?) {
    guard keys.ndim == 4, values.ndim == 4, keys.dim(2) > 0,
      keys.shape.dropLast() == values.shape.dropLast() else { throw Failure.invalidGeometry }
    guard requiresIndexer == (indexer != nil) else { throw Failure.invalidCompanion }
    if let indexer {
      guard indexer.ndim == 4, indexer.dim(0) == keys.dim(0), indexer.dim(1) == 1,
        indexer.dim(2) == keys.dim(2), indexer.dtype == .float32
      else { throw Failure.invalidCompanion }
    }
    let incoming = [keys, values] + (indexer.map { [$0] } ?? [])
    if !rows.isEmpty {
      guard zip(rows, incoming).allSatisfy({ old, new in
        old.dim(0) == new.dim(0) && old.dim(1) == new.dim(1)
          && old.dim(3) == new.dim(3) && old.dtype == new.dtype
      }) else { throw Failure.invalidGeometry }
    }
    let added = keys.dim(2)
    let nextOffset = offset + added
    let full: [MLXArray]
    if let window {
      full = storage.isEmpty ? incoming : zip(rows, incoming).map { concatenated([$0, $1], axis: 2) }
      let start = max(0, full[0].dim(2) - (window - 1))
      storage = full.map { $0[0..., 0..., start..., 0...] }
      stored = storage[0].dim(2)
    } else {
      let needed = stored + added
      if storage.isEmpty || needed > storage[0].dim(2) {
        let capacity = (needed + Self.step - 1) / Self.step * Self.step
        storage = zip(rows, incoming).map { old, new in
          var shape = new.shape
          shape[2] = capacity - stored
          let blank = MLXArray.zeros(shape, dtype: new.dtype)
          return stored == 0 ? blank : concatenated([old, blank], axis: 2)
        }
        if storage.isEmpty {
          storage = incoming.map { new in
            var shape = new.shape
            shape[2] = capacity
            return MLXArray.zeros(shape, dtype: new.dtype)
          }
        }
      }
      for i in storage.indices { storage[i][0..., 0..., stored..<needed, 0...] = incoming[i] }
      stored = needed
      full = rows
    }
    offset = nextOffset
    return (full[0], full[1], requiresIndexer ? full[2] : nil)
  }

  func update(keys: MLXArray, values: MLXArray) -> (MLXArray, MLXArray) {
    precondition(!requiresIndexer, "Sparse Naive cache requires atomic companion append")
    let result = try! append(keys: keys, values: values, indexer: nil)
    return (result.0, result.1)
  }

  var isTrimmable: Bool { window == nil }

  func trim(_ n: Int) -> Int {
    guard n > 0, window == nil, !storage.isEmpty else { return 0 }
    let count = min(n, offset)
    stored -= count
    offset -= count
    return count
  }

  /// Validated snapshot restore that sets `offset` before validating and installing `storage` so
  /// `state`'s setter precondition can never trap on a fresh cache.
  func restorePromptWindowSnapshot(rows savedRows: [MLXArray], identifier: String, offset targetOffset: Int) -> Bool {
    guard identifier == diskCacheStateIdentifier, valid(savedRows, offset: targetOffset) else { return false }
    offset = targetOffset
    storage = savedRows
    stored = savedRows.first?.dim(2) ?? 0
    return true
  }

  func copy() -> any KVCache {
    let result = NativeNaiveN05Cache(window: window, requiresIndexer: requiresIndexer)
    // No in-place writes in this reference cache; immutable snapshots own their graph.
    result.storage = rows.map { $0 + MLXArray(0, dtype: $0.dtype) }
    result.stored = stored
    result.offset = offset
    return result
  }
}
