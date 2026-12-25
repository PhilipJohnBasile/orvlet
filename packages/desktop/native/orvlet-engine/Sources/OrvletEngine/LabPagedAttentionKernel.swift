// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import Metal
import MLX

/// Decode attention that reads keys and values in place from a paged cache's page pools
/// (specs/orvlet-engine-paged-kv-row-1121.md, "Decode attention kernel").
///
/// The kernels are MLX's own decode attention (`sdpa_vector` and the split-K `sdpa_vector_2pass`
/// pair, mlx-swift's `mlx-generated/metal/sdpa_vector.h`) with one change: a key or value row is
/// found through the page table instead of a sequence stride. The same arithmetic in the same order,
/// the same split choice per device and length, the same intermediate dtypes and the same
/// floating-point mode make the result bitwise equal to the contiguous cache's attention whenever
/// one dispatch binds every chunk.
///
/// A pool chunk is one MLX array `[pages, kvHeads, pageSize, headDim]`. A page table entry names a
/// page as `(chunk << 16) | slot`, where `chunk` indexes the chunks bound to that dispatch. A history
/// with more chunks than one dispatch binds runs the first pass once per chunk group and merges all
/// of their splits in the second pass.
enum LabPagedAttentionKernel {
  /// Chunks bound to one dispatch: each chunk binds a key and a value buffer, plus the query,
  /// scale, range, table and three output buffers, inside Metal's 31-buffer limit.
  static let maximumChunksPerDispatch = 12

  struct Geometry: Hashable {
    let queryHeads: Int
    let kvHeads: Int
    let headDim: Int
    let pageSize: Int
    var groups: Int { queryHeads / kvHeads }
  }

  /// Whether the kernel handles this geometry (otherwise the cache uses its gathered path): the
  /// head dimensions MLX's decode kernels are instantiated for.
  static func supports(queryHeads: Int, kvHeads: Int, headDim: Int) -> Bool {
    kvHeads > 0 && queryHeads % kvHeads == 0 && [64, 96, 128, 256].contains(headDim)
  }

  /// The last letter of the GPU architecture name (`applegpu_g17s` → `s`), as MLX picks its split.
  static let deviceClass: Character = {
    MTLCreateSystemDefaultDevice()?.architecture.name.last ?? "g"
  }()

  /// MLX's rule (`sdpa_vector_2pass` in scaled_dot_product_attention.cpp) for a split-K pass.
  static func usesTwoPass(keys: Int, queryHeads: Int, kvHeads: Int) -> Bool {
    ((deviceClass == "d" || deviceClass == "s") && keys >= 1024) || (kvHeads < queryHeads && keys >= 4096)
  }

  /// MLX's block count for the split-K pass.
  static func blocks(keys n: Int, groups: Int) -> Int {
    let simds = groups
    switch deviceClass {
    case "s":
      guard n > 1024 && simds > 4 else { return 64 }
      return n <= 8192 ? 128 : n <= 32768 ? 256 : n <= 65536 ? 512 : 1024
    case "d":
      if simds <= 2 && n > 8192 { return 256 }
      if simds >= 6 { return n >= 65536 ? 1024 : n >= 16384 ? 512 : 128 }
      return 128
    default:
      return simds >= 4 ? 64 : 32
    }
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

  /// Source expression selecting pointer `prefix{chunk}` across `chunks` bound slab arguments.
  private static func chunkSelect(_ prefix: String, chunks: Int) -> String {
    (0..<(chunks - 1)).reversed().reduce("\(prefix)\(chunks - 1)") { rest, index in
      "(chunk == \(index)u ? \(prefix)\(index) : \(rest))"
    }
  }

  /// Source that sets `keyPage` and `valuePage` to row `token` (relative to `range[0]`) of the
  /// bound chunks, through the page table.
  private static func rowLookup(chunks: Int) -> String {
    return """
      uint entry = table[uint(token) / PAGE_SIZE];
      uint chunk = entry >> 16;
      size_t row = ((size_t(entry & 0xFFFFu) * KV_HEADS + kv_head_idx) * PAGE_SIZE + uint(token) % PAGE_SIZE) * HEAD_DIM;
      const device T* keyPage = \(chunkSelect("k", chunks: chunks)) + row;
      const device T* valuePage = \(chunkSelect("v", chunks: chunks)) + row;
      """
  }

  /// MLX's prebuilt Metal library is compiled with the Metal compiler's default fast math, while
  /// MLX compiles custom kernels with fast math off; the pragma restores the prebuilt kernels'
  /// floating-point mode, which makes the results bitwise equal (measured on every tested shape).
  static let prelude = "#pragma METAL fp math_mode(fast)\n"

  /// Constants written into the source instead of template arguments: MLX builds a templated
  /// kernel's name with a regular expression on every call, which costs more CPU time per layer
  /// than the attention itself at short histories.
  static func constants(_ dtype: DType, _ values: [(String, Int)]) -> String {
    let type: String
    switch dtype {
    case .bfloat16: type = "bfloat16_t"
    case .float16: type = "half"
    default: type = "float"
    }
    return prelude + "typedef \(type) T;\n" + values.map { "constexpr int \($0.0) = \($0.1);\n" }.joined()
  }

  static func metalTypeName(_ dtype: DType) -> String {
    switch dtype {
    case .bfloat16: "bf16"
    case .float16: "f16"
    default: "f32"
    }
  }

  private static func base(_ geometry: Geometry) -> [(String, Int)] {
    [("HEAD_DIM", geometry.headDim), ("GROUPS", geometry.groups), ("KV_HEADS", geometry.kvHeads),
     ("PAGE_SIZE", geometry.pageSize)]
  }

  private static func chunkNames(_ chunks: Int) -> [String] {
    (0..<chunks).map { "k\($0)" } + (0..<chunks).map { "v\($0)" }
  }

  /// `sdpa_vector`: one threadgroup of 32 simdgroups per query head.
  private static func singlePass(chunks: Int, _ geometry: Geometry, _ dtype: DType) -> MLXFast.MLXFastKernel {
    let tag = "c\(chunks)_\(metalTypeName(dtype))_d\(geometry.headDim)_g\(geometry.groups)_h\(geometry.kvHeads)_p\(geometry.pageSize)"
    return cached("single-" + tag) {
      MLXFast.metalKernel(
        name: "orvlet_paged_sdpa_vector_\(tag)_v1",
        inputNames: ["queries", "scale", "range", "table"] + chunkNames(chunks), outputNames: ["out"],
        source: constants(dtype, base(geometry)) + """
          constexpr int BN = 32;
          constexpr int BD = 32;
          constexpr int qk_per_thread = HEAD_DIM / BD;
          constexpr int v_per_thread = HEAD_DIM / BD;
          typedef float U;
          thread U q[qk_per_thread];
          thread U k[qk_per_thread];
          thread U o[v_per_thread];
          threadgroup U outputs[BN * BD];
          threadgroup U max_scores[BN];
          threadgroup U sum_exp_scores[BN];
          uint simd_gid = simdgroup_index_in_threadgroup;
          uint simd_lid = thread_index_in_simdgroup;
          const int q_batch_head_idx = threadgroup_position_in_grid.x;
          const int kv_head_idx = q_batch_head_idx / GROUPS;
          const int N = range[1] - range[0];
          const device T* query = queries + q_batch_head_idx * HEAD_DIM + simd_lid * qk_per_thread;
          device T* output = out + q_batch_head_idx * HEAD_DIM + simd_gid * v_per_thread;
          for (int i = 0; i < qk_per_thread; i++) {
            q[i] = static_cast<U>(scale[0]) * query[i];
          }
          for (int i = 0; i < v_per_thread; i++) {
            o[i] = 0;
          }
          U max_score = Limits<U>::finite_min;
          U sum_exp_score = 0;
          for (int token = simd_gid; token < N; token += BN) {
            \(rowLookup(chunks: chunks))
            const device T* keys = keyPage + simd_lid * qk_per_thread;
            const device T* values = valuePage + simd_lid * v_per_thread;
            for (int j = 0; j < qk_per_thread; j++) {
              k[j] = keys[j];
            }
            U score = 0;
            for (int j = 0; j < qk_per_thread; j++) {
              score += q[j] * k[j];
            }
            score = simd_sum(score);
            U new_max = max(max_score, score);
            U factor = fast::exp(max_score - new_max);
            U exp_score = fast::exp(score - new_max);
            max_score = new_max;
            sum_exp_score = sum_exp_score * factor + exp_score;
            for (int j = 0; j < v_per_thread; j++) {
              o[j] = o[j] * factor + exp_score * values[j];
            }
          }
          if (simd_lid == 0) {
            max_scores[simd_gid] = max_score;
            sum_exp_scores[simd_gid] = sum_exp_score;
          }
          threadgroup_barrier(mem_flags::mem_threadgroup);
          max_score = max_scores[simd_lid];
          U new_max = simd_max(max_score);
          U factor = fast::exp(max_score - new_max);
          sum_exp_score = simd_sum(sum_exp_scores[simd_lid] * factor);
          for (int i = 0; i < v_per_thread; i++) {
            outputs[simd_lid * BD + simd_gid] = o[i];
            threadgroup_barrier(mem_flags::mem_threadgroup);
            o[i] = simd_sum(outputs[simd_gid * BD + simd_lid] * factor);
            o[i] = sum_exp_score == 0 ? o[i] : (o[i] / sum_exp_score);
            threadgroup_barrier(mem_flags::mem_threadgroup);
          }
          if (simd_lid == 0) {
            for (int i = 0; i < v_per_thread; i++) {
              output[i] = static_cast<T>(o[i]);
            }
          }
          """,
        ensureRowContiguous: true)
    }
  }

  /// `sdpa_vector_2pass_1`: one simdgroup per query head of a kv head, `BLOCKS` strided splits.
  private static func firstPass(chunks: Int, blocks: Int, _ geometry: Geometry, _ dtype: DType) -> MLXFast.MLXFastKernel {
    let tag = "c\(chunks)_b\(blocks)_\(metalTypeName(dtype))_d\(geometry.headDim)_g\(geometry.groups)_h\(geometry.kvHeads)_p\(geometry.pageSize)"
    return cached("pass1-" + tag) {
      MLXFast.metalKernel(
        name: "orvlet_paged_sdpa_vector_2pass_1_\(tag)_v1",
        inputNames: ["queries", "scale", "range", "table"] + chunkNames(chunks),
        outputNames: ["partials", "sums", "maxs"],
        source: constants(dtype, base(geometry) + [("BLOCKS", blocks)]) + """
          constexpr int BD = 32;
          constexpr int qk_per_thread = HEAD_DIM / BD;
          constexpr int v_per_thread = HEAD_DIM / BD;
          typedef float U;
          thread U q[qk_per_thread];
          thread U o[v_per_thread] = {0};
          uint simd_lid = thread_index_in_simdgroup;
          const int kv_head_idx = threadgroup_position_in_grid.x;
          const int block_idx = threadgroup_position_in_grid.z;
          const int q_head_idx = GROUPS * kv_head_idx + thread_position_in_threadgroup.y;
          const int N = range[1] - range[0];
          const device T* query = queries + q_head_idx * HEAD_DIM + simd_lid * qk_per_thread;
          device T* out = partials + q_head_idx * BLOCKS * HEAD_DIM + block_idx * HEAD_DIM + simd_lid * v_per_thread;
          for (int i = 0; i < qk_per_thread; i++) {
            q[i] = static_cast<U>(scale[0]) * query[i];
          }
          U max_score = Limits<U>::finite_min;
          U sum_exp_score = 0;
          for (int token = block_idx; token < N; token += BLOCKS) {
            \(rowLookup(chunks: chunks))
            const device T* keys = keyPage + simd_lid * qk_per_thread;
            const device T* values = valuePage + simd_lid * v_per_thread;
            U score = 0;
            for (int i = 0; i < qk_per_thread; i++) {
              score += q[i] * keys[i];
            }
            score = simd_sum(score);
            U new_max = max(max_score, score);
            U factor = fast::exp(max_score - new_max);
            U exp_score = fast::exp(score - new_max);
            max_score = new_max;
            sum_exp_score = sum_exp_score * factor + exp_score;
            for (int i = 0; i < v_per_thread; i++) {
              o[i] = o[i] * factor + exp_score * values[i];
            }
          }
          if (simd_lid == 0) {
            sums[q_head_idx * BLOCKS + block_idx] = sum_exp_score;
            maxs[q_head_idx * BLOCKS + block_idx] = max_score;
          }
          for (int i = 0; i < v_per_thread; i++) {
            out[i] = static_cast<T>(o[i]);
          }
          """,
        ensureRowContiguous: true)
    }
  }

  /// GQA head-sharing rule for `sdpa_vector_2pass_1_gqa` (no mask or sinks, one query position,
  /// GQA factor 4 or 8, equal 64- or 128-wide query and value heads, at least 2048 keys): shares
  /// every paged K/V load across `HPT` query heads (4x–8x less KV memory traffic while keeping
  /// threadgroup reduction scratch <= 16 KiB).
  static func gqaHeadsPerThread(keys: Int, geometry: Geometry) -> Int? {
    guard keys >= 2048 else { return nil }
    switch (geometry.groups, geometry.headDim) {
    case (8, 64): return 8
    case (8, 128): return 4
    case (4, 64), (4, 128): return 4
    default: return nil
    }
  }

  /// `sdpa_vector_2pass_1_gqa`: each simdgroup owns a contiguous token sub-chunk of its block and
  /// computes `HPT` of its group's query heads, hoisting page-table and slab pointer selection
  /// once per `PAGE_SIZE` tokens so inner iterations stream linearly within each page.
  private static func firstPassGQA(chunks: Int, blocks: Int, headsPerThread: Int, _ geometry: Geometry, _ dtype: DType) -> MLXFast.MLXFastKernel {
    let tag = "c\(chunks)_b\(blocks)_t\(headsPerThread)_\(metalTypeName(dtype))_d\(geometry.headDim)_g\(geometry.groups)_h\(geometry.kvHeads)_p\(geometry.pageSize)"
    return cached("pass1gqa-" + tag) {
      MLXFast.metalKernel(
        name: "orvlet_paged_sdpa_vector_2pass_1_gqa_\(tag)_v2",
        inputNames: ["queries", "scale", "range", "table"] + chunkNames(chunks),
        outputNames: ["partials", "sums", "maxs"],
        source: constants(dtype, base(geometry) + [("BLOCKS", blocks), ("HPT", headsPerThread)]) + """
          constexpr int BD = 32;
          constexpr int qk_per_thread = HEAD_DIM / BD;
          constexpr int v_per_thread = HEAD_DIM / BD;
          constexpr int G = GROUPS;
          constexpr int NT = G / HPT;
          typedef float U;
          uint simd_lid = thread_index_in_simdgroup;
          const int kv_head_idx = threadgroup_position_in_grid.x;
          const int block_idx = threadgroup_position_in_grid.z;
          const int g = thread_position_in_threadgroup.y;
          const int cchunk = g / NT;
          const int h0 = (g % NT) * HPT;
          const int base_head = kv_head_idx * G;
          const int N = range[1] - range[0];
          const int block_tokens = (N + BLOCKS - 1) / BLOCKS;
          const int kstart = block_idx * block_tokens;
          const int kend = min(N, kstart + block_tokens);
          const int sub = (block_tokens + HPT - 1) / HPT;
          const int s0 = kstart + cchunk * sub;
          const int s1 = min(kend, s0 + sub);
          U q[HPT][qk_per_thread];
          for (int j = 0; j < HPT; j++) {
            const device T* qp = queries + (base_head + h0 + j) * HEAD_DIM + simd_lid * qk_per_thread;
            for (int i = 0; i < qk_per_thread; i++) {
              q[j][i] = static_cast<U>(scale[0]) * qp[i];
            }
          }
          U max_score[HPT];
          U sum_exp_score[HPT];
          U o[HPT][v_per_thread];
          for (int j = 0; j < HPT; j++) {
            max_score[j] = Limits<U>::finite_min;
            sum_exp_score[j] = 0;
            for (int i = 0; i < v_per_thread; i++) {
              o[j][i] = 0;
            }
          }
          int token = s0;
          while (token < s1) {
            const uint page_idx = uint(token) / PAGE_SIZE;
            const int page_slot = int(uint(token) % PAGE_SIZE);
            const int page_end = min(s1, token + (PAGE_SIZE - page_slot));
            const uint entry = table[page_idx];
            const uint chunk = entry >> 16;
            const size_t base_row = ((size_t(entry & 0xFFFFu) * KV_HEADS + kv_head_idx) * PAGE_SIZE + size_t(page_slot)) * HEAD_DIM;
            const device T* kp = (\(chunkSelect("k", chunks: chunks)) + base_row) + simd_lid * qk_per_thread;
            const device T* vp = (\(chunkSelect("v", chunks: chunks)) + base_row) + simd_lid * v_per_thread;
            for (; token < page_end; token++, kp += HEAD_DIM, vp += HEAD_DIM) {
              U kr[qk_per_thread];
              U vr[v_per_thread];
              for (int i = 0; i < qk_per_thread; i++) {
                kr[i] = kp[i];
              }
              for (int i = 0; i < v_per_thread; i++) {
                vr[i] = vp[i];
              }
              for (int j = 0; j < HPT; j++) {
                U score = 0;
                for (int i = 0; i < qk_per_thread; i++) {
                  score += q[j][i] * kr[i];
                }
                score = simd_sum(score);
                U new_max = max(max_score[j], score);
                U factor = fast::exp(max_score[j] - new_max);
                U exp_score = fast::exp(score - new_max);
                max_score[j] = new_max;
                sum_exp_score[j] = sum_exp_score[j] * factor + exp_score;
                for (int i = 0; i < v_per_thread; i++) {
                  o[j][i] = o[j][i] * factor + exp_score * vr[i];
                }
              }
            }
          }
          threadgroup U o_sh[G * HPT * HEAD_DIM];
          threadgroup U se_sh[G * HPT];
          threadgroup U mx_sh[G * HPT];
          for (int j = 0; j < HPT; j++) {
            int slot = (h0 + j) * HPT + cchunk;
            U inv = sum_exp_score[j] > 0 ? 1 / sum_exp_score[j] : 0;
            for (int i = 0; i < v_per_thread; i++) {
              o_sh[slot * HEAD_DIM + simd_lid * v_per_thread + i] = o[j][i] * inv;
            }
            if (simd_lid == 0) {
              se_sh[slot] = sum_exp_score[j];
              mx_sh[slot] = max_score[j];
            }
          }
          threadgroup_barrier(mem_flags::mem_threadgroup);
          U gmax = Limits<U>::finite_min;
          for (int s = 0; s < HPT; s++) {
            gmax = max(gmax, mx_sh[g * HPT + s]);
          }
          U denom = 0;
          U acc[v_per_thread] = {0};
          for (int s = 0; s < HPT; s++) {
            U w = se_sh[g * HPT + s] * fast::exp(mx_sh[g * HPT + s] - gmax);
            denom += w;
            for (int i = 0; i < v_per_thread; i++) {
              acc[i] += w * o_sh[(g * HPT + s) * HEAD_DIM + simd_lid * v_per_thread + i];
            }
          }
          const int o_offset = base_head + g;
          device T* op = partials + o_offset * BLOCKS * HEAD_DIM + block_idx * HEAD_DIM + simd_lid * v_per_thread;
          for (int i = 0; i < v_per_thread; i++) {
            op[i] = static_cast<T>(acc[i]);
          }
          if (simd_lid == 0) {
            sums[o_offset * BLOCKS + block_idx] = denom;
            maxs[o_offset * BLOCKS + block_idx] = gmax;
          }
          """,
        ensureRowContiguous: true)
    }
  }

  /// `sdpa_vector_2pass_2`: merges every split of a query head.
  private static func secondPass(_ geometry: Geometry, _ dtype: DType) -> MLXFast.MLXFastKernel {
    let tag = "\(metalTypeName(dtype))_d\(geometry.headDim)"
    return cached("pass2-" + tag) { MLXFast.metalKernel(
    name: "orvlet_paged_sdpa_vector_2pass_2_\(tag)_v1",
    inputNames: ["partials", "sums", "maxs"], outputNames: ["out"],
    source: constants(dtype, [("HEAD_DIM", geometry.headDim)]) + """
      constexpr int BN = 32;
      constexpr int BD = 32;
      constexpr int elem_per_thread = HEAD_DIM / BD;
      typedef float U;
      thread U o[elem_per_thread] = {0};
      threadgroup U outputs[BN * BD];
      uint simd_gid = simdgroup_index_in_threadgroup;
      uint simd_lid = thread_index_in_simdgroup;
      const int blocks = partials_shape[1];
      const int q_offset = threadgroup_position_in_grid.x;
      const device T* partial = partials + q_offset * blocks * HEAD_DIM + simd_gid * HEAD_DIM + simd_lid * elem_per_thread;
      const device float* sum = sums + q_offset * blocks;
      const device float* mx = maxs + q_offset * blocks;
      device T* output = out + q_offset * HEAD_DIM + simd_gid * elem_per_thread;
      U sum_exp_score = 0.0;
      U max_score = Limits<U>::finite_min;
      for (int b = 0; b < blocks / BN; ++b) {
        max_score = max(max_score, mx[simd_lid + BN * b]);
      }
      max_score = simd_max(max_score);
      for (int b = 0; b < blocks / BN; ++b) {
        U factor = fast::exp(mx[simd_lid + BN * b] - max_score);
        sum_exp_score += factor * sum[simd_lid + BN * b];
      }
      sum_exp_score = simd_sum(sum_exp_score);
      for (int b = 0; b < blocks / BN; ++b) {
        U factor = fast::exp(mx[simd_gid] - max_score);
        for (int i = 0; i < elem_per_thread; i++) {
          o[i] += factor * static_cast<U>(partial[i]);
        }
        mx += BN;
        sum += BN;
        partial += BN * HEAD_DIM;
      }
      for (int i = 0; i < elem_per_thread; i++) {
        outputs[simd_lid * BD + simd_gid] = o[i];
        threadgroup_barrier(mem_flags::mem_threadgroup);
        o[i] = simd_sum(outputs[simd_gid * BD + simd_lid]);
        o[i] = sum_exp_score == 0 ? o[i] : (o[i] / sum_exp_score);
        threadgroup_barrier(mem_flags::mem_threadgroup);
      }
      if (simd_lid == 0) {
        for (int i = 0; i < elem_per_thread; i++) {
          output[i] = static_cast<T>(o[i]);
        }
      }
      """,
    ensureRowContiguous: true) }
  }

  /// One dispatch: the tokens `[startToken, endToken)` (page aligned start), the page table of
  /// their pages and the pool chunks it names.
  struct Dispatch {
    let startToken: Int
    let endToken: Int
    let table: MLXArray
    let chunks: [Int]
  }

  /// Attention of one query position over `dispatches` (tokens in order), `[1, queryHeads, 1, headDim]`.
  static func decode(
    queries: MLXArray, scale: MLXArray, geometry: Geometry, dispatches: [Dispatch],
    keyChunks: [MLXArray], valueChunks: [MLXArray]
  ) -> MLXArray {
    precondition(!dispatches.isEmpty)
    let dtype = queries.dtype
    let total = dispatches.last!.endToken
    func inputs(_ dispatch: Dispatch) -> [MLXArray] {
      [queries, scale, MLXArray([Int32(dispatch.startToken), Int32(dispatch.endToken)]), dispatch.table]
        + dispatch.chunks.map { keyChunks[$0] } + dispatch.chunks.map { valueChunks[$0] }
    }
    let outputShape = [1, geometry.queryHeads, 1, geometry.headDim]
    if dispatches.count == 1, !usesTwoPass(keys: total, queryHeads: geometry.queryHeads, kvHeads: geometry.kvHeads) {
      let dispatch = dispatches[0]
      return singlePass(chunks: dispatch.chunks.count, geometry, dtype)(
        inputs(dispatch),
        grid: (geometry.queryHeads * 1024, 1, 1), threadGroup: (1024, 1, 1),
        outputShapes: [outputShape], outputDTypes: [dtype])[0]
    }
    var partials: [MLXArray] = [], sums: [MLXArray] = [], maxs: [MLXArray] = []
    for dispatch in dispatches {
      let keys = dispatch.endToken - dispatch.startToken
      let blocks = Self.blocks(keys: keys, groups: geometry.groups)
      let pass = Self.gqaHeadsPerThread(keys: keys, geometry: geometry).map {
        firstPassGQA(chunks: dispatch.chunks.count, blocks: blocks, headsPerThread: $0, geometry, dtype)
      } ?? firstPass(chunks: dispatch.chunks.count, blocks: blocks, geometry, dtype)
      let result = pass(
        inputs(dispatch),
        grid: (geometry.kvHeads * 32, geometry.groups, blocks), threadGroup: (32, geometry.groups, 1),
        outputShapes: [[geometry.queryHeads, blocks, geometry.headDim], [geometry.queryHeads, blocks],
          [geometry.queryHeads, blocks]],
        outputDTypes: [dtype, .float32, .float32])
      partials.append(result[0]); sums.append(result[1]); maxs.append(result[2])
    }
    func join(_ arrays: [MLXArray]) -> MLXArray { arrays.count == 1 ? arrays[0] : concatenated(arrays, axis: 1) }
    return secondPass(geometry, dtype)(
      [join(partials), join(sums), join(maxs)],
      grid: (geometry.queryHeads * 1024, 1, 1), threadGroup: (1024, 1, 1),
      outputShapes: [outputShape], outputDTypes: [dtype])[0]
  }

  // MARK: Multi-Query (Q = 1..16) Direct Paged Attention

  static let maxMultiQueryRows = 16

  /// Single-pass paged multi-query (`sdpa_vector` layout): one threadgroup of 1024 threads (32 simdgroups)
  /// per query head, scanning all `Q_ROWS` query positions in one pass over the page table with causal
  /// (`abs_tok <= query_pos`) and optional sliding-window (`abs_tok >= query_pos - window + 1`) masking.
  private static func singlePassMultiQuery(
    chunks: Int, queryRows: Int, _ geometry: Geometry, _ dtype: DType
  ) -> MLXFast.MLXFastKernel {
    let tag = "mq_c\(chunks)_q\(queryRows)_\(metalTypeName(dtype))_d\(geometry.headDim)_g\(geometry.groups)_h\(geometry.kvHeads)_p\(geometry.pageSize)"
    return cached("single-" + tag) {
      MLXFast.metalKernel(
        name: "orvlet_paged_sdpa_vector_\(tag)_v1",
        inputNames: ["queries", "scale", "range", "table"] + chunkNames(chunks),
        outputNames: ["out"],
        source: constants(dtype, base(geometry) + [("Q_ROWS", queryRows)]) + """
          constexpr int BN = 32;
          constexpr int BD = 32;
          constexpr int qk_per_thread = HEAD_DIM / BD;
          constexpr int v_per_thread = HEAD_DIM / BD;
          typedef float U;
          thread U q[Q_ROWS][qk_per_thread];
          thread U k[qk_per_thread];
          thread U o[Q_ROWS][v_per_thread];
          thread U max_score[Q_ROWS];
          thread U sum_exp_score[Q_ROWS];
          threadgroup U outputs[BN * BD];
          threadgroup U max_scores[BN];
          threadgroup U sum_exp_scores[BN];
          uint simd_gid = simdgroup_index_in_threadgroup;
          uint simd_lid = thread_index_in_simdgroup;
          const int q_head_idx = threadgroup_position_in_grid.x;
          const int kv_head_idx = q_head_idx / GROUPS;
          const int start_tok = range[0];
          const int N = range[1] - start_tok;
          const int total_offset = range[2];
          const int window = range[3];
          const U sc = static_cast<U>(scale[0]);
          for (int r = 0; r < Q_ROWS; r++) {
            const device T* query = queries + (q_head_idx * Q_ROWS + r) * HEAD_DIM + simd_lid * qk_per_thread;
            for (int i = 0; i < qk_per_thread; i++) {
              q[r][i] = sc * static_cast<U>(query[i]);
            }
            for (int i = 0; i < v_per_thread; i++) {
              o[r][i] = 0;
            }
            max_score[r] = Limits<U>::finite_min;
            sum_exp_score[r] = 0;
          }
          for (int token = simd_gid; token < N; token += BN) {
            const int abs_tok = start_tok + token;
            \(rowLookup(chunks: chunks))
            const device T* keys = keyPage + simd_lid * qk_per_thread;
            const device T* values = valuePage + simd_lid * v_per_thread;
            for (int j = 0; j < qk_per_thread; j++) {
              k[j] = keys[j];
            }
            U v_reg[v_per_thread];
            for (int j = 0; j < v_per_thread; j++) {
              v_reg[j] = values[j];
            }
            for (int r = 0; r < Q_ROWS; r++) {
              const int q_pos = total_offset - Q_ROWS + r;
              const bool causal_ok = abs_tok <= q_pos;
              const bool win_ok = (window <= 0) || (abs_tok >= q_pos - window + 1);
              if (causal_ok && win_ok) {
                U score = 0;
                for (int j = 0; j < qk_per_thread; j++) {
                  score += q[r][j] * k[j];
                }
                score = simd_sum(score);
                U new_max = max(max_score[r], score);
                U factor = fast::exp(max_score[r] - new_max);
                U exp_score = fast::exp(score - new_max);
                max_score[r] = new_max;
                sum_exp_score[r] = sum_exp_score[r] * factor + exp_score;
                for (int j = 0; j < v_per_thread; j++) {
                  o[r][j] = o[r][j] * factor + exp_score * v_reg[j];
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
            for (int i = 0; i < v_per_thread; i++) {
              outputs[simd_lid * BD + simd_gid] = o[r][i];
              threadgroup_barrier(mem_flags::mem_threadgroup);
              o[r][i] = simd_sum(outputs[simd_gid * BD + simd_lid] * factor);
              o[r][i] = sum_exp == 0 ? o[r][i] : (o[r][i] / sum_exp);
              threadgroup_barrier(mem_flags::mem_threadgroup);
            }
            if (simd_lid == 0) {
              device T* output = out + (q_head_idx * Q_ROWS + r) * HEAD_DIM + simd_gid * v_per_thread;
              for (int i = 0; i < v_per_thread; i++) {
                output[i] = static_cast<T>(o[r][i]);
              }
            }
            threadgroup_barrier(mem_flags::mem_threadgroup);
          }
          """,
        ensureRowContiguous: true)
    }
  }

  /// Split-K pass 1 for multi-query (`Q = 1..16`): one simdgroup per query head of a kv head,
  /// `BLOCKS` strided splits, updating all `Q_ROWS` query positions in parallel.
  private static func firstPassMultiQuery(
    chunks: Int, blocks: Int, queryRows: Int, _ geometry: Geometry, _ dtype: DType
  ) -> MLXFast.MLXFastKernel {
    let tag = "mq_c\(chunks)_b\(blocks)_q\(queryRows)_\(metalTypeName(dtype))_d\(geometry.headDim)_g\(geometry.groups)_h\(geometry.kvHeads)_p\(geometry.pageSize)"
    return cached("pass1-" + tag) {
      MLXFast.metalKernel(
        name: "orvlet_paged_sdpa_vector_2pass_1_\(tag)_v1",
        inputNames: ["queries", "scale", "range", "table"] + chunkNames(chunks),
        outputNames: ["partials", "sums", "maxs"],
        source: constants(dtype, base(geometry) + [("BLOCKS", blocks), ("Q_ROWS", queryRows)]) + """
          constexpr int BD = 32;
          constexpr int qk_per_thread = HEAD_DIM / BD;
          constexpr int v_per_thread = HEAD_DIM / BD;
          typedef float U;
          thread U q[Q_ROWS][qk_per_thread];
          thread U o[Q_ROWS][v_per_thread];
          thread U max_score[Q_ROWS];
          thread U sum_exp_score[Q_ROWS];
          uint simd_lid = thread_index_in_simdgroup;
          const int kv_head_idx = threadgroup_position_in_grid.x;
          const int block_idx = threadgroup_position_in_grid.z;
          const int q_head_idx = GROUPS * kv_head_idx + thread_position_in_threadgroup.y;
          const int start_tok = range[0];
          const int N = range[1] - start_tok;
          const int total_offset = range[2];
          const int window = range[3];
          const U sc = static_cast<U>(scale[0]);
          for (int r = 0; r < Q_ROWS; r++) {
            const device T* query = queries + (q_head_idx * Q_ROWS + r) * HEAD_DIM + simd_lid * qk_per_thread;
            for (int i = 0; i < qk_per_thread; i++) {
              q[r][i] = sc * static_cast<U>(query[i]);
            }
            for (int i = 0; i < v_per_thread; i++) {
              o[r][i] = 0;
            }
            max_score[r] = Limits<U>::finite_min;
            sum_exp_score[r] = 0;
          }
          for (int token = block_idx; token < N; token += BLOCKS) {
            const int abs_tok = start_tok + token;
            \(rowLookup(chunks: chunks))
            const device T* keys = keyPage + simd_lid * qk_per_thread;
            const device T* values = valuePage + simd_lid * v_per_thread;
            U k_reg[qk_per_thread];
            U v_reg[v_per_thread];
            for (int i = 0; i < qk_per_thread; i++) { k_reg[i] = keys[i]; }
            for (int i = 0; i < v_per_thread; i++) { v_reg[i] = values[i]; }
            for (int r = 0; r < Q_ROWS; r++) {
              const int q_pos = total_offset - Q_ROWS + r;
              const bool causal_ok = abs_tok <= q_pos;
              const bool win_ok = (window <= 0) || (abs_tok >= q_pos - window + 1);
              if (causal_ok && win_ok) {
                U score = 0;
                for (int i = 0; i < qk_per_thread; i++) {
                  score += q[r][i] * k_reg[i];
                }
                score = simd_sum(score);
                U new_max = max(max_score[r], score);
                U factor = fast::exp(max_score[r] - new_max);
                U exp_score = fast::exp(score - new_max);
                max_score[r] = new_max;
                sum_exp_score[r] = sum_exp_score[r] * factor + exp_score;
                for (int i = 0; i < v_per_thread; i++) {
                  o[r][i] = o[r][i] * factor + exp_score * v_reg[i];
                }
              }
            }
          }
          for (int r = 0; r < Q_ROWS; r++) {
            const int q_slot = q_head_idx * Q_ROWS + r;
            if (simd_lid == 0) {
              sums[q_slot * BLOCKS + block_idx] = sum_exp_score[r];
              maxs[q_slot * BLOCKS + block_idx] = max_score[r];
            }
            device T* out = partials + q_slot * BLOCKS * HEAD_DIM + block_idx * HEAD_DIM + simd_lid * v_per_thread;
            for (int i = 0; i < v_per_thread; i++) {
              out[i] = static_cast<T>(o[r][i]);
            }
          }
          """,
        ensureRowContiguous: true)
    }
  }

  /// Direct paged multi-query attention (`1 <= queryLength <= 16`) over `dispatches` with causal masking
  /// (`tokenIndex < totalOffset - queryLength + qRow + 1`) and optional sliding window (`windowSize`).
  static func attendMultiQuery(
    queries: MLXArray, scale: MLXArray, geometry: Geometry, dispatches: [Dispatch],
    keyChunks: [MLXArray], valueChunks: [MLXArray], windowSize: Int? = nil
  ) -> MLXArray {
    precondition(!dispatches.isEmpty)
    let queryLength = queries.dim(2)
    precondition((1...maxMultiQueryRows).contains(queryLength))
    let total = dispatches.last!.endToken
    if queryLength == 1, windowSize == nil {
      return decode(
        queries: queries, scale: scale, geometry: geometry, dispatches: dispatches,
        keyChunks: keyChunks, valueChunks: valueChunks)
    }
    let dtype = queries.dtype
    let windowVal = windowSize ?? 0
    func inputs(_ dispatch: Dispatch) -> [MLXArray] {
      [queries, scale,
       MLXArray([Int32(dispatch.startToken), Int32(dispatch.endToken), Int32(total), Int32(windowVal)]),
       dispatch.table]
        + dispatch.chunks.map { keyChunks[$0] } + dispatch.chunks.map { valueChunks[$0] }
    }
    let outputShape = [1, geometry.queryHeads, queryLength, geometry.headDim]
    if dispatches.count == 1, !usesTwoPass(keys: total, queryHeads: geometry.queryHeads, kvHeads: geometry.kvHeads) {
      let dispatch = dispatches[0]
      return singlePassMultiQuery(chunks: dispatch.chunks.count, queryRows: queryLength, geometry, dtype)(
        inputs(dispatch),
        grid: (geometry.queryHeads * 1024, 1, 1), threadGroup: (1024, 1, 1),
        outputShapes: [outputShape], outputDTypes: [dtype])[0]
    }
    let totalQuerySlots = geometry.queryHeads * queryLength
    var partials: [MLXArray] = [], sums: [MLXArray] = [], maxs: [MLXArray] = []
    for dispatch in dispatches {
      let keys = dispatch.endToken - dispatch.startToken
      let blocks = Self.blocks(keys: keys, groups: geometry.groups)
      let pass = firstPassMultiQuery(
        chunks: dispatch.chunks.count, blocks: blocks, queryRows: queryLength, geometry, dtype)
      let result = pass(
        inputs(dispatch),
        grid: (geometry.kvHeads * 32, geometry.groups, blocks), threadGroup: (32, geometry.groups, 1),
        outputShapes: [[totalQuerySlots, blocks, geometry.headDim], [totalQuerySlots, blocks], [totalQuerySlots, blocks]],
        outputDTypes: [dtype, .float32, .float32])
      partials.append(result[0]); sums.append(result[1]); maxs.append(result[2])
    }
    func join(_ arrays: [MLXArray]) -> MLXArray { arrays.count == 1 ? arrays[0] : concatenated(arrays, axis: 1) }
    return secondPass(geometry, dtype)(
      [join(partials), join(sums), join(maxs)],
      grid: (totalQuerySlots * 1024, 1, 1), threadGroup: (1024, 1, 1),
      outputShapes: [outputShape], outputDTypes: [dtype])[0]
  }
}
