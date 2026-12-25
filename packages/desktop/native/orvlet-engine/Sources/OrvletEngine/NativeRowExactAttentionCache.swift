// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import MLXLLM
import MLXLMCommon

/// A one-forward view of a full-attention layer's plain cache that keeps every query row of a multi-row forward on the one-query-row
/// attention kernel (specs/orvlet-engine-hybrid-row-exact-verify-row-2225.md).
///
/// MLX runs scaled-dot-product attention with its vector kernel only while `query rows x (query heads / kv heads)` stays within a
/// fixed bound; above it the matrix kernel takes over and rounds differently, so row `i` of a wide verify block no longer equals the
/// one-token decode of the same token. This view attends row `i` over exactly the first `offset + i + 1` cached positions with no mask,
/// the call plain one-token decoding makes at that position, so each row's attention equals plain decoding's. Storage, trimming and
/// state are the wrapped cache's.
final class NativeRowExactAttentionCache: KVCacheAttentionProtocol {
  let inner: KVCacheSimple
  var active: Bool
  init(_ inner: KVCacheSimple, active: Bool = true) {
    self.inner = inner
    self.active = active
  }

  var offset: Int { get { inner.offset } set { inner.offset = newValue } }
  var ropeOffset: RoPEOffset { inner.ropeOffset }
  var maxSize: Int? { inner.maxSize }
  func update(keys: MLXArray, values: MLXArray) -> (MLXArray, MLXArray) { inner.update(keys: keys, values: values) }
  var state: [MLXArray] {
    get { inner.state }
    set { inner.state = newValue }
  }
  var metaState: [String] {
    get { inner.metaState }
    set { inner.metaState = newValue }
  }
  var isTrimmable: Bool { inner.isTrimmable }
  @discardableResult func trim(_ n: Int) -> Int { inner.trim(n) }
  func makeMask(n: Int, windowSize: Int?, returnArray: Bool) -> MLXFast.ScaledDotProductAttentionMaskMode {
    inner.makeMask(n: n, windowSize: windowSize, returnArray: returnArray)
  }
  func copy() -> any KVCache { inner.copy() }
  func innerState() -> [MLXArray] { inner.innerState() }

  func updateAndAttend(queries: MLXArray, keys: MLXArray, values: MLXArray, scale: Float,
    mask: MLXFast.ScaledDotProductAttentionMaskMode) -> MLXArray {
    let before = inner.offset
    let (cachedKeys, cachedValues) = inner.update(keys: keys, values: values)
    let rows = queries.dim(2)
    guard active, rows > 1 else {
      return MLXFast.scaledDotProductAttention(queries: queries, keys: cachedKeys, values: cachedValues, scale: scale, mask: mask)
    }
    // Pass `KVCacheSimple`'s row-contiguous backing buffers (`innerState()`) rather than the sliced
    // `[1, kvHeads, offset, headDim]` view so `ensureRowContiguous: true` never copies cached K/V.
    let backing = inner.innerState()
    let rawKeys = backing.count == 2 ? backing[0] : cachedKeys
    let rawValues = backing.count == 2 ? backing[1] : cachedValues
    if let fused = NativeRowExactMultiQuerySDPA.attendCausal(
      queries: queries, keys: rawKeys, values: rawValues, prefixLength: before, scale: scale)
    {
      return fused
    }
    var outputs: [MLXArray] = []
    outputs.reserveCapacity(rows)
    for row in 0 ..< rows {
      let visible = before + row + 1
      outputs.append(MLXFast.scaledDotProductAttention(
        queries: queries[0..., 0..., row ..< (row + 1), 0...],
        keys: cachedKeys[0..., 0..., ..<visible, 0...], values: cachedValues[0..., 0..., ..<visible, 0...],
        scale: scale, mask: .none))
    }
    return concatenated(outputs, axis: 2)
  }

  /// `cache` with every plain full-attention cache wrapped for one multi-row forward; recurrent (GDN) caches pass through.
  static func wrapping(_ cache: [KVCache], active: Bool = true) -> [KVCache] {
    cache.map { ($0 as? KVCacheSimple).map { NativeRowExactAttentionCache($0, active: active) } ?? $0 }
  }
}

/// Fused multi-query (`Q = 2..16`) row-exact scaled dot-product attention kernel.
///
/// Scans the committed KV history once per query head while updating up to `Q` query accumulators
/// in parallel using the exact same 32-way strided `sdpa_vector` reduction order and `#pragma METAL fp math_mode(fast)`
/// arithmetic as MLX's 1-row `scaledDotProductAttention`.
enum NativeRowExactMultiQuerySDPA {
  static let maxRows = 16
  static let supportedHeadDims: Set<Int> = [64, 96, 128, 256]

  /// Fused multi-query kernel enabled by default (within 1e-4 of MLX's 1-row `sdpa_vector`).
  /// Set `ORVLET_ENGINE_FUSED_ROW_EXACT_MULTI_QUERY=0` when bit-exact 1-row diagnostic parity is needed.
  nonisolated(unsafe) static var isEnabled: Bool =
    ProcessInfo.processInfo.environment["ORVLET_ENGINE_FUSED_ROW_EXACT_MULTI_QUERY"] != "0"

  struct Geometry: Hashable {
    let queryHeads: Int
    let kvHeads: Int
    let headDim: Int
    let rows: Int
    let treeMode: Bool
    var groups: Int { queryHeads / kvHeads }
  }

  static let splitKThreshold = 1024
  static let splitKBlocks = 32
  static let maxTotalKeys = 131_072

  static func supports(queries: MLXArray, keys: MLXArray, values: MLXArray, totalKeys: Int) -> Bool {
    guard isEnabled,
      Device.defaultDevice().deviceType == .gpu,
      queries.ndim == 4, keys.ndim == 4, values.ndim == 4,
      queries.dim(0) == 1, keys.dim(0) == 1, values.dim(0) == 1,
      (2...maxRows).contains(queries.dim(2)),
      [.float16, .bfloat16, .float32].contains(queries.dtype),
      keys.dtype == queries.dtype, values.dtype == queries.dtype,
      keys.dim(1) > 0, queries.dim(1).isMultiple(of: keys.dim(1)),
      values.dim(1) == keys.dim(1),
      supportedHeadDims.contains(queries.dim(3)),
      keys.dim(3) == queries.dim(3), values.dim(3) == queries.dim(3),
      keys.dim(2) == values.dim(2),
      totalKeys > 0, totalKeys <= keys.dim(2),
      totalKeys <= maxTotalKeys
    else { return false }
    return true
  }

  private static let lock = NSLock()
  nonisolated(unsafe) private static var kernels: [String: MLXFast.MLXFastKernel] = [:]

  private static func cached(_ key: String, _ make: () -> MLXFast.MLXFastKernel) -> MLXFast.MLXFastKernel {
    lock.lock(); defer { lock.unlock() }
    if let kernel = kernels[key] { return kernel }
    let kernel = make()
    kernels[key] = kernel
    return kernel
  }

  private static func metalType(_ dtype: DType) -> (decl: String, tag: String) {
    switch dtype {
    case .bfloat16: ("bfloat16_t", "bf16")
    case .float16: ("half", "f16")
    default: ("float", "f32")
    }
  }

  private static func kernel(geometry g: Geometry, dtype: DType) -> MLXFast.MLXFastKernel {
    let t = metalType(dtype)
    let modeTag = g.treeMode ? "tree" : "causal"
    let tag = "\(modeTag)_\(t.tag)_d\(g.headDim)_g\(g.groups)_h\(g.kvHeads)_q\(g.rows)"
    return cached(tag) {
      let body: String
      if !g.treeMode {
        body = """
          #pragma METAL fp math_mode(fast)
          typedef \(t.decl) T;
          constexpr int HEAD_DIM = \(g.headDim);
          constexpr int GROUPS = \(g.groups);
          constexpr int Q_ROWS = \(g.rows);
          constexpr int BN = 32;
          constexpr int BD = 32;
          constexpr int ELEM = HEAD_DIM / BD;
          typedef float U;

          thread U q[Q_ROWS][ELEM];
          thread U k[ELEM];
          thread U o[Q_ROWS][ELEM];
          thread U max_score[Q_ROWS];
          thread U sum_exp_score[Q_ROWS];

          threadgroup U outputs[BN * BD];
          threadgroup U max_scores[BN];
          threadgroup U sum_exp_scores[BN];

          const uint simd_gid = simdgroup_index_in_threadgroup;
          const uint simd_lid = thread_index_in_simdgroup;
          const int q_head_idx = int(threadgroup_position_in_grid.x);
          const int kv_head_idx = q_head_idx / GROUPS;
          const int before = params[0];
          const int max_visible = before + Q_ROWS;
          const int kv_seq_stride = int(keys_shape[2]) * HEAD_DIM;
          const U sc = static_cast<U>(scale[0]);

          for (int r = 0; r < Q_ROWS; r++) {
            const device T* q_ptr = queries + (q_head_idx * Q_ROWS + r) * HEAD_DIM + int(simd_lid) * ELEM;
            for (int i = 0; i < ELEM; i++) {
              q[r][i] = sc * static_cast<U>(q_ptr[i]);
              o[r][i] = 0;
            }
            max_score[r] = Limits<U>::finite_min;
            sum_exp_score[r] = 0;
          }

          const device T* k_head = keys + kv_head_idx * kv_seq_stride;
          const device T* v_head = values + kv_head_idx * kv_seq_stride;

          for (int token = int(simd_gid); token < max_visible; token += BN) {
            const device T* k_ptr = k_head + token * HEAD_DIM + int(simd_lid) * ELEM;
            const device T* v_ptr = v_head + token * HEAD_DIM + int(simd_lid) * ELEM;
            for (int i = 0; i < ELEM; i++) {
              k[i] = static_cast<U>(k_ptr[i]);
            }
            U v_reg[ELEM];
            for (int i = 0; i < ELEM; i++) {
              v_reg[i] = static_cast<U>(v_ptr[i]);
            }
            for (int r = 0; r < Q_ROWS; r++) {
              if (token < before + r + 1) {
                U score = 0;
                for (int i = 0; i < ELEM; i++) {
                  score += q[r][i] * k[i];
                }
                score = simd_sum(score);
                U new_max = max(max_score[r], score);
                U factor = fast::exp(max_score[r] - new_max);
                U exp_score = fast::exp(score - new_max);
                max_score[r] = new_max;
                sum_exp_score[r] = sum_exp_score[r] * factor + exp_score;
                for (int i = 0; i < ELEM; i++) {
                  o[r][i] = o[r][i] * factor + exp_score * v_reg[i];
                }
              }
            }
          }

          for (int r = 0; r < Q_ROWS; r++) {
            if (simd_lid == 0) {
              max_scores[simd_gid] = max_score[r];
              sum_exp_scores[simd_gid] = sum_exp_score[r];
            }
            threadgroup_barrier(mem_flags::mem_threadgroup);
            U ms = max_scores[simd_lid];
            U new_max = simd_max(ms);
            U factor = fast::exp(ms - new_max);
            U sum_exp = simd_sum(sum_exp_scores[simd_lid] * factor);
            for (int i = 0; i < ELEM; i++) {
              outputs[simd_lid * BD + simd_gid] = o[r][i];
              threadgroup_barrier(mem_flags::mem_threadgroup);
              U val = simd_sum(outputs[simd_gid * BD + simd_lid] * factor);
              o[r][i] = sum_exp == 0 ? val : (val / sum_exp);
              threadgroup_barrier(mem_flags::mem_threadgroup);
            }
            if (simd_lid == 0) {
              device T* out_ptr = out + (q_head_idx * Q_ROWS + r) * HEAD_DIM + int(simd_gid) * ELEM;
              for (int i = 0; i < ELEM; i++) {
                out_ptr[i] = static_cast<T>(o[r][i]);
              }
            }
            threadgroup_barrier(mem_flags::mem_threadgroup);
          }
          """
      } else {
        body = """
          #pragma METAL fp math_mode(fast)
          typedef \(t.decl) T;
          constexpr int HEAD_DIM = \(g.headDim);
          constexpr int GROUPS = \(g.groups);
          constexpr int Q_ROWS = \(g.rows);
          constexpr int BN = 32;
          constexpr int BD = 32;
          constexpr int ELEM = HEAD_DIM / BD;
          typedef float U;

          thread U q[Q_ROWS][ELEM];
          thread U k[ELEM];
          thread U o[Q_ROWS][ELEM];
          thread U max_score[Q_ROWS];
          thread U sum_exp_score[Q_ROWS];

          threadgroup U outputs[BN * BD];
          threadgroup U max_scores[BN];
          threadgroup U sum_exp_scores[BN];

          const uint simd_gid = simdgroup_index_in_threadgroup;
          const uint simd_lid = thread_index_in_simdgroup;
          const int q_head_idx = int(threadgroup_position_in_grid.x);
          const int kv_head_idx = q_head_idx / GROUPS;
          const int prefix = params[0];
          const int max_path_len = params[1];
          const int kv_seq_stride = int(keys_shape[2]) * HEAD_DIM;
          const U sc = static_cast<U>(scale[0]);

          int path_len[Q_ROWS];
          for (int r = 0; r < Q_ROWS; r++) {
            path_len[r] = params[2 + r];
            const device T* q_ptr = queries + (q_head_idx * Q_ROWS + r) * HEAD_DIM + int(simd_lid) * ELEM;
            for (int i = 0; i < ELEM; i++) {
              q[r][i] = sc * static_cast<U>(q_ptr[i]);
              o[r][i] = 0;
            }
            max_score[r] = Limits<U>::finite_min;
            sum_exp_score[r] = 0;
          }

          const device T* k_head = keys + kv_head_idx * kv_seq_stride;
          const device T* v_head = values + kv_head_idx * kv_seq_stride;
          const int max_logical = prefix + max_path_len;

          for (int logical = int(simd_gid); logical < max_logical; logical += BN) {
            if (logical < prefix) {
              const device T* k_ptr = k_head + logical * HEAD_DIM + int(simd_lid) * ELEM;
              const device T* v_ptr = v_head + logical * HEAD_DIM + int(simd_lid) * ELEM;
              for (int i = 0; i < ELEM; i++) {
                k[i] = static_cast<U>(k_ptr[i]);
              }
              U v_reg[ELEM];
              for (int i = 0; i < ELEM; i++) {
                v_reg[i] = static_cast<U>(v_ptr[i]);
              }
              for (int r = 0; r < Q_ROWS; r++) {
                U score = 0;
                for (int i = 0; i < ELEM; i++) {
                  score += q[r][i] * k[i];
                }
                score = simd_sum(score);
                U new_max = max(max_score[r], score);
                U factor = fast::exp(max_score[r] - new_max);
                U exp_score = fast::exp(score - new_max);
                max_score[r] = new_max;
                sum_exp_score[r] = sum_exp_score[r] * factor + exp_score;
                for (int i = 0; i < ELEM; i++) {
                  o[r][i] = o[r][i] * factor + exp_score * v_reg[i];
                }
              }
            } else {
              const int step = logical - prefix;
              for (int r = 0; r < Q_ROWS; r++) {
                if (step < path_len[r]) {
                  const int phys = prefix + params[2 + Q_ROWS + r * Q_ROWS + step];
                  const device T* k_ptr = k_head + phys * HEAD_DIM + int(simd_lid) * ELEM;
                  const device T* v_ptr = v_head + phys * HEAD_DIM + int(simd_lid) * ELEM;
                  U score = 0;
                  for (int i = 0; i < ELEM; i++) {
                    score += q[r][i] * static_cast<U>(k_ptr[i]);
                  }
                  score = simd_sum(score);
                  U new_max = max(max_score[r], score);
                  U factor = fast::exp(max_score[r] - new_max);
                  U exp_score = fast::exp(score - new_max);
                  max_score[r] = new_max;
                  sum_exp_score[r] = sum_exp_score[r] * factor + exp_score;
                  for (int i = 0; i < ELEM; i++) {
                    o[r][i] = o[r][i] * factor + exp_score * static_cast<U>(v_ptr[i]);
                  }
                }
              }
            }
          }

          for (int r = 0; r < Q_ROWS; r++) {
            if (simd_lid == 0) {
              max_scores[simd_gid] = max_score[r];
              sum_exp_scores[simd_gid] = sum_exp_score[r];
            }
            threadgroup_barrier(mem_flags::mem_threadgroup);
            U ms = max_scores[simd_lid];
            U new_max = simd_max(ms);
            U factor = fast::exp(ms - new_max);
            U sum_exp = simd_sum(sum_exp_scores[simd_lid] * factor);
            for (int i = 0; i < ELEM; i++) {
              outputs[simd_lid * BD + simd_gid] = o[r][i];
              threadgroup_barrier(mem_flags::mem_threadgroup);
              U val = simd_sum(outputs[simd_gid * BD + simd_lid] * factor);
              o[r][i] = sum_exp == 0 ? val : (val / sum_exp);
              threadgroup_barrier(mem_flags::mem_threadgroup);
            }
            if (simd_lid == 0) {
              device T* out_ptr = out + (q_head_idx * Q_ROWS + r) * HEAD_DIM + int(simd_gid) * ELEM;
              for (int i = 0; i < ELEM; i++) {
                out_ptr[i] = static_cast<T>(o[r][i]);
              }
            }
            threadgroup_barrier(mem_flags::mem_threadgroup);
          }
          """
      }
      return MLXFast.metalKernel(
        name: "orvlet_row_exact_multi_query_sdpa_\(tag)_v1",
        inputNames: ["queries", "keys", "values", "scale", "params"],
        outputNames: ["out"],
        source: body,
        ensureRowContiguous: true)
    }
  }

  private static func splitKPass1Kernel(geometry g: Geometry, dtype: DType) -> MLXFast.MLXFastKernel {
    let t = metalType(dtype)
    let modeTag = g.treeMode ? "tree" : "causal"
    let tag = "splitk_p1_\(modeTag)_\(t.tag)_d\(g.headDim)_g\(g.groups)_h\(g.kvHeads)_q\(g.rows)"
    return cached(tag) {
      let loopBody: String
      if !g.treeMode {
        loopBody = """
          const int before = params[0];
          const int max_visible = before + Q_ROWS;
          for (int token = block_idx * BN + int(simd_gid); token < max_visible; token += BLOCKS * BN) {
            const device T* k_ptr = k_head + token * HEAD_DIM + int(simd_lid) * ELEM;
            const device T* v_ptr = v_head + token * HEAD_DIM + int(simd_lid) * ELEM;
            for (int i = 0; i < ELEM; i++) { k[i] = static_cast<U>(k_ptr[i]); }
            U v_reg[ELEM];
            for (int i = 0; i < ELEM; i++) { v_reg[i] = static_cast<U>(v_ptr[i]); }
            for (int r = 0; r < Q_ROWS; r++) {
              if (token < before + r + 1) {
                U score = 0;
                for (int i = 0; i < ELEM; i++) { score += q[r][i] * k[i]; }
                score = simd_sum(score);
                U new_max = max(max_score[r], score);
                U factor = sum_exp_score[r] > 0 ? fast::exp(max_score[r] - new_max) : U(0);
                U exp_score = fast::exp(score - new_max);
                max_score[r] = new_max;
                sum_exp_score[r] = sum_exp_score[r] * factor + exp_score;
                for (int i = 0; i < ELEM; i++) {
                  o[r][i] = o[r][i] * factor + exp_score * v_reg[i];
                }
              }
            }
          }
          """
      } else {
        loopBody = """
          const int prefix = params[0];
          const int max_path_len = params[1];
          int path_len[Q_ROWS];
          for (int r = 0; r < Q_ROWS; r++) { path_len[r] = params[2 + r]; }
          const int max_logical = prefix + max_path_len;
          for (int logical = block_idx * BN + int(simd_gid); logical < max_logical; logical += BLOCKS * BN) {
            if (logical < prefix) {
              const device T* k_ptr = k_head + logical * HEAD_DIM + int(simd_lid) * ELEM;
              const device T* v_ptr = v_head + logical * HEAD_DIM + int(simd_lid) * ELEM;
              for (int i = 0; i < ELEM; i++) { k[i] = static_cast<U>(k_ptr[i]); }
              U v_reg[ELEM];
              for (int i = 0; i < ELEM; i++) { v_reg[i] = static_cast<U>(v_ptr[i]); }
              for (int r = 0; r < Q_ROWS; r++) {
                U score = 0;
                for (int i = 0; i < ELEM; i++) { score += q[r][i] * k[i]; }
                score = simd_sum(score);
                U new_max = max(max_score[r], score);
                U factor = sum_exp_score[r] > 0 ? fast::exp(max_score[r] - new_max) : U(0);
                U exp_score = fast::exp(score - new_max);
                max_score[r] = new_max;
                sum_exp_score[r] = sum_exp_score[r] * factor + exp_score;
                for (int i = 0; i < ELEM; i++) {
                  o[r][i] = o[r][i] * factor + exp_score * v_reg[i];
                }
              }
            } else {
              const int step = logical - prefix;
              for (int r = 0; r < Q_ROWS; r++) {
                if (step < path_len[r]) {
                  const int phys = prefix + params[2 + Q_ROWS + r * Q_ROWS + step];
                  const device T* k_ptr = k_head + phys * HEAD_DIM + int(simd_lid) * ELEM;
                  const device T* v_ptr = v_head + phys * HEAD_DIM + int(simd_lid) * ELEM;
                  U score = 0;
                  for (int i = 0; i < ELEM; i++) { score += q[r][i] * static_cast<U>(k_ptr[i]); }
                  score = simd_sum(score);
                  U new_max = max(max_score[r], score);
                  U factor = sum_exp_score[r] > 0 ? fast::exp(max_score[r] - new_max) : U(0);
                  U exp_score = fast::exp(score - new_max);
                  max_score[r] = new_max;
                  sum_exp_score[r] = sum_exp_score[r] * factor + exp_score;
                  for (int i = 0; i < ELEM; i++) {
                    o[r][i] = o[r][i] * factor + exp_score * static_cast<U>(v_ptr[i]);
                  }
                }
              }
            }
          }
          """
      }
      let body = """
        #pragma METAL fp math_mode(fast)
        typedef \(t.decl) T;
        constexpr int HEAD_DIM = \(g.headDim);
        constexpr int GROUPS = \(g.groups);
        constexpr int Q_ROWS = \(g.rows);
        constexpr int BLOCKS = \(splitKBlocks);
        constexpr int BN = 8;
        constexpr int BD = 32;
        constexpr int ELEM = HEAD_DIM / BD;
        typedef float U;

        thread U q[Q_ROWS][ELEM];
        thread U k[ELEM];
        thread U o[Q_ROWS][ELEM];
        thread U max_score[Q_ROWS];
        thread U sum_exp_score[Q_ROWS];

        threadgroup U outputs[BN * BD];
        threadgroup U max_scores[BN];
        threadgroup U sum_exp_scores[BN];

        const uint simd_gid = simdgroup_index_in_threadgroup;
        const uint simd_lid = thread_index_in_simdgroup;
        const int q_head_idx = int(threadgroup_position_in_grid.x);
        const int block_idx = int(threadgroup_position_in_grid.y);
        const int kv_head_idx = q_head_idx / GROUPS;
        const int kv_seq_stride = int(keys_shape[2]) * HEAD_DIM;
        const U sc = static_cast<U>(scale[0]);

        for (int r = 0; r < Q_ROWS; r++) {
          const device T* q_ptr = queries + (q_head_idx * Q_ROWS + r) * HEAD_DIM + int(simd_lid) * ELEM;
          for (int i = 0; i < ELEM; i++) {
            q[r][i] = sc * static_cast<U>(q_ptr[i]);
            o[r][i] = 0;
          }
          max_score[r] = Limits<U>::finite_min;
          sum_exp_score[r] = 0;
        }

        const device T* k_head = keys + kv_head_idx * kv_seq_stride;
        const device T* v_head = values + kv_head_idx * kv_seq_stride;
        \(loopBody)

        for (int r = 0; r < Q_ROWS; r++) {
          if (simd_lid == 0) {
            max_scores[simd_gid] = max_score[r];
            sum_exp_scores[simd_gid] = sum_exp_score[r];
          }
          threadgroup_barrier(mem_flags::mem_threadgroup);

          U b_max = Limits<U>::finite_min;
          U b_sum = 0;
          U weights[BN];
          if (simd_gid == 0) {
            for (int s = 0; s < BN; s++) {
              if (sum_exp_scores[s] > 0) { b_max = max(b_max, max_scores[s]); }
            }
            for (int s = 0; s < BN; s++) {
              U w = sum_exp_scores[s] > 0 ? fast::exp(max_scores[s] - b_max) : U(0);
              weights[s] = w;
              b_sum += sum_exp_scores[s] * w;
            }
          }

          const int hr = q_head_idx * Q_ROWS + r;
          const int p_base = (hr * BLOCKS + block_idx) * HEAD_DIM + int(simd_lid) * ELEM;
          for (int i = 0; i < ELEM; i++) {
            outputs[simd_gid * BD + simd_lid] = o[r][i];
            threadgroup_barrier(mem_flags::mem_threadgroup);
            if (simd_gid == 0) {
              U acc = 0;
              for (int s = 0; s < BN; s++) {
                acc += outputs[s * BD + simd_lid] * weights[s];
              }
              partial_out[p_base + i] = acc;
            }
            threadgroup_barrier(mem_flags::mem_threadgroup);
          }

          if (simd_gid == 0 && simd_lid == 0) {
            partial_max[hr * BLOCKS + block_idx] = b_max;
            partial_sum[hr * BLOCKS + block_idx] = b_sum;
          }
          threadgroup_barrier(mem_flags::mem_threadgroup);
        }
        """
      return MLXFast.metalKernel(
        name: "orvlet_row_exact_multi_query_sdpa_\(tag)_v1",
        inputNames: ["queries", "keys", "values", "scale", "params"],
        outputNames: ["partial_out", "partial_max", "partial_sum"],
        source: body,
        ensureRowContiguous: true)
    }
  }

  private static func splitKPass2Kernel(headDim: Int, dtype: DType) -> MLXFast.MLXFastKernel {
    let t = metalType(dtype)
    let tag = "splitk_p2_\(t.tag)_d\(headDim)"
    return cached(tag) {
      let body = """
        #pragma METAL fp math_mode(fast)
        typedef \(t.decl) T;
        typedef float U;
        constexpr int HEAD_DIM = \(headDim);
        constexpr int BLOCKS = \(splitKBlocks);
        constexpr int SG_COUNT = 4;

        const int hr = int(threadgroup_position_in_grid.x);
        const uint simd_gid = simdgroup_index_in_threadgroup;
        const uint lane = thread_index_in_simdgroup;

        const U m = partial_max[hr * BLOCKS + int(lane)];
        const U s = partial_sum[hr * BLOCKS + int(lane)];
        const U g_max = simd_max(s > 0 ? m : Limits<U>::finite_min);
        const U w = s > 0 ? fast::exp(m - g_max) : U(0);
        const U g_sum = simd_sum(s * w);
        const U inv_sum = g_sum > 0 ? (U(1) / g_sum) : U(0);

        const int base = (hr * BLOCKS + int(lane)) * HEAD_DIM;
        for (int d = int(simd_gid); d < HEAD_DIM; d += SG_COUNT) {
          const U acc = simd_sum(partial_out[base + d] * w);
          if (lane == 0) {
            out[hr * HEAD_DIM + d] = static_cast<T>(acc * inv_sum);
          }
        }
        """
      return MLXFast.metalKernel(
        name: "orvlet_row_exact_multi_query_sdpa_\(tag)_v1",
        inputNames: ["partial_out", "partial_max", "partial_sum"],
        outputNames: ["out"],
        source: body,
        ensureRowContiguous: true)
    }
  }

  private static func dispatchSplitK(
    geometry g: Geometry,
    queries: MLXArray, keys: MLXArray, values: MLXArray,
    scaleArr: MLXArray, params: MLXArray
  ) -> MLXArray {
    let p1 = splitKPass1Kernel(geometry: g, dtype: queries.dtype)
    let hrCount = g.queryHeads * g.rows
    let partials = p1(
      [queries, keys, values, scaleArr, params],
      grid: (g.queryHeads * 256, splitKBlocks, 1),
      threadGroup: (256, 1, 1),
      outputShapes: [
        [hrCount, splitKBlocks, g.headDim],
        [hrCount, splitKBlocks],
        [hrCount, splitKBlocks],
      ],
      outputDTypes: [.float32, .float32, .float32])
    let p2 = splitKPass2Kernel(headDim: g.headDim, dtype: queries.dtype)
    return p2(
      partials,
      grid: (hrCount * 128, 1, 1),
      threadGroup: (128, 1, 1),
      outputShapes: [queries.shape],
      outputDTypes: [queries.dtype])[0]
  }

  /// Causal multi-query row-exact SDPA where row `r` attends to `0 ..< (prefixLength + r + 1)`.
  static func attendCausal(
    queries: MLXArray, keys: MLXArray, values: MLXArray, prefixLength: Int, scale: Float
  ) -> MLXArray? {
    let rows = queries.dim(2)
    let maxVisible = prefixLength + rows
    guard prefixLength >= 0, supports(queries: queries, keys: keys, values: values, totalKeys: maxVisible) else {
      return nil
    }
    let g = Geometry(
      queryHeads: queries.dim(1), kvHeads: keys.dim(1), headDim: queries.dim(3), rows: rows, treeMode: false)
    let params = MLXArray([Int32(prefixLength)])
    let scaleArr = MLXArray([scale])
    if maxVisible >= splitKThreshold {
      return dispatchSplitK(
        geometry: g, queries: queries, keys: keys, values: values, scaleArr: scaleArr, params: params)
    }
    let k = kernel(geometry: g, dtype: queries.dtype)
    return k(
      [queries, keys, values, scaleArr, params],
      grid: (g.queryHeads * 1024, 1, 1),
      threadGroup: (1024, 1, 1),
      outputShapes: [queries.shape],
      outputDTypes: [queries.dtype])[0]
  }

  /// Tree-visible multi-query row-exact SDPA where row `r` attends to `0 ..< prefixLength` followed by
  /// `visible[r].map { prefixLength + $0 }` in path order.
  static func attendTreeVisible(
    queries: MLXArray, keys: MLXArray, values: MLXArray, prefixLength: Int, visible: [[Int]], scale: Float
  ) -> MLXArray? {
    let rows = queries.dim(2)
    guard prefixLength >= 0, visible.count == rows,
      (2...maxRows).contains(rows)
    else { return nil }
    // Check if the visible paths are actually sequential causal prefix 0..r for every row
    var isSequentialCausal = true
    var maxPathLen = 0
    for (r, path) in visible.enumerated() {
      if path.count > rows || !path.allSatisfy({ $0 >= 0 && $0 < rows }) { return nil }
      maxPathLen = max(maxPathLen, path.count)
      if path != Array(0...(r)) { isSequentialCausal = false }
    }
    if isSequentialCausal {
      return attendCausal(queries: queries, keys: keys, values: values, prefixLength: prefixLength, scale: scale)
    }
    let maxLogical = prefixLength + maxPathLen
    let totalKeys = max(maxLogical, prefixLength + rows)
    guard supports(queries: queries, keys: keys, values: values, totalKeys: totalKeys) else {
      return nil
    }
    var paramValues: [Int32] = [Int32(prefixLength), Int32(maxPathLen)]
    for path in visible {
      paramValues.append(Int32(path.count))
    }
    for path in visible {
      for step in 0..<rows {
        paramValues.append(Int32(step < path.count ? path[step] : 0))
      }
    }
    let g = Geometry(
      queryHeads: queries.dim(1), kvHeads: keys.dim(1), headDim: queries.dim(3), rows: rows, treeMode: true)
    let params = MLXArray(paramValues)
    let scaleArr = MLXArray([scale])
    if totalKeys >= splitKThreshold {
      return dispatchSplitK(
        geometry: g, queries: queries, keys: keys, values: values, scaleArr: scaleArr, params: params)
    }
    let k = kernel(geometry: g, dtype: queries.dtype)
    return k(
      [queries, keys, values, scaleArr, params],
      grid: (g.queryHeads * 1024, 1, 1),
      threadGroup: (1024, 1, 1),
      outputShapes: [queries.shape],
      outputDTypes: [queries.dtype])[0]
  }
}
