// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import MLXLMCommon
import MLXNN

/// Fused single-token attention over an 8-bit key/value cache (row 2267,
/// specs/orvlet-engine-cache-and-reasoning.md, "Fused 8-bit decode attention").
///
/// Clean-room Metal written for this engine; it reads MLX's affine 8-bit codes (four per uint32
/// word) with their per-group half scale and bias straight from the cache buffers, keeps an
/// online softmax per query head, and never materialises a score matrix or a dequantized history.
/// It is a two-pass split-K kernel: pass one handles a block of tokens per (key/value head,
/// block) and writes an unnormalised partial; pass two merges the blocks of every query head.
///
/// Every shape or dtype it does not cover (prefill, speculative verification, other head widths
/// or groups, batches, masks) goes to the pinned generic quantized attention instead.
enum NativeFusedInt8KVAttention {
  static let pipelineRevision = "fused-int8-kv-decode-v2"
  /// Tokens one threadgroup covers per pass-one block at long histories (v1 / multi-query).
  static let tokensPerBlock = 2048
  /// Sequence length threshold at which v2 switches from single-pass Flash-Decoding to split-K.
  static let splitKThreshold = 4096
  /// KV tile size processed per inner loop block in v2.
  static let v2BlockN = 64
  private static let threadgroupMemoryBudget = 30_000

  struct Geometry: Hashable {
    var headDim: Int
    var group: Int
    var repeats: Int
    var simdgroups: Int
    var tokensPerStep = 4
    var bits = 8
    var queryRows = 1
    /// Matrix-unit kernel: 8 query-head rows (padded) times 8-token tiles on simdgroup matrices.
    var matrix = false
  }

  /// The kernel geometry for a query/cache pair, or nil when the generic path must run.
  static func geometry(headDim: Int, group: Int, queryHeads: Int, kvHeads: Int, simdgroups limit: Int = 8,
    tokensPerStep: Int = 4, bits: Int = 8, queryRows: Int = 1) -> Geometry? {
    guard [4, 8].contains(bits), (1...4).contains(queryRows),
      [64, 128, 256].contains(headDim), [32, 64, 128].contains(group), headDim >= group, headDim.isMultiple(of: group),
      kvHeads > 0, queryHeads % kvHeads == 0 else { return nil }
    let repeats = queryHeads / kvHeads
    guard repeats >= 1, repeats <= 16 else { return nil }
    var simdgroups = limit
    while simdgroups >= 2, simdgroups * repeats * queryRows * headDim * 4 > threadgroupMemoryBudget { simdgroups /= 2 }
    guard simdgroups >= 2 else { return nil }
    return Geometry(headDim: headDim, group: group, repeats: repeats, simdgroups: simdgroups,
      tokensPerStep: tokensPerStep, bits: bits, queryRows: queryRows)
  }

  /// Optional per-shape tuning selection via `KernelShapeAutotuner`, respecting explicit
  /// `ORVLET_ENGINE_INT8_KV_BLOCK_TOKENS` / `ORVLET_ENGINE_INT8_KV_SIMDGROUPS` environment overrides.
  struct ShapeKey: Hashable, Sendable {
    let headDim: Int, group: Int, queryHeads: Int, kvHeads: Int, bits: Int, queryRows: Int, dtype: DType
    var text: String { "d\(headDim)/g\(group)/qh\(queryHeads)/kvh\(kvHeads)/b\(bits)/q\(queryRows)/\(dtype)" }
  }
  nonisolated(unsafe) private static var tunedConfigs: [ShapeKey: (blockTokens: Int, simdgroups: Int)] = [:]
  private static let tuneLock = NSLock()

  static func resolvedTuning(
    headDim: Int, group: Int, queryHeads: Int, kvHeads: Int, bits: Int, queryRows: Int, dtype: DType,
    defaultBlockTokens: Int = tokensPerBlock, defaultSimdgroups: Int = 8,
    autotuner: KernelShapeAutotuner? = nil
  ) -> (blockTokens: Int, simdgroups: Int) {
    let env = ProcessInfo.processInfo.environment
    let envBlock = env["ORVLET_ENGINE_INT8_KV_BLOCK_TOKENS"].flatMap(Int.init)
    let envSimd = env["ORVLET_ENGINE_INT8_KV_SIMDGROUPS"].flatMap(Int.init)
    if envBlock != nil || envSimd != nil {
      return (envBlock ?? defaultBlockTokens, envSimd ?? defaultSimdgroups)
    }
    let key = ShapeKey(
      headDim: headDim, group: group, queryHeads: queryHeads, kvHeads: kvHeads, bits: bits,
      queryRows: queryRows, dtype: dtype)
    if let cached = tuneLock.withLock({ tunedConfigs[key] }) {
      return cached
    }
    return (defaultBlockTokens, defaultSimdgroups)
  }

  @discardableResult
  static func autotune(
    queries: MLXArray, keys: (MLXArray, MLXArray, MLXArray?), values: (MLXArray, MLXArray, MLXArray?),
    scale: Float, group: Int, bits: Int = 8,
    with tuner: KernelShapeAutotuner? = KernelShapeAutotuner.fromEnvironment()
  ) -> (blockTokens: Int, simdgroups: Int) {
    let headDim = queries.dim(3)
    let queryHeads = queries.dim(1)
    let kvHeads = keys.0.dim(1)
    let queryRows = queries.dim(2)
    let dtype = keys.1.dtype
    let env = ProcessInfo.processInfo.environment
    if let b = env["ORVLET_ENGINE_INT8_KV_BLOCK_TOKENS"].flatMap(Int.init),
      let s = env["ORVLET_ENGINE_INT8_KV_SIMDGROUPS"].flatMap(Int.init)
    {
      return (b, s)
    }
    guard let tuner else {
      return resolvedTuning(
        headDim: headDim, group: group, queryHeads: queryHeads, kvHeads: kvHeads, bits: bits,
        queryRows: queryRows, dtype: dtype)
    }
    let key = ShapeKey(
      headDim: headDim, group: group, queryHeads: queryHeads, kvHeads: kvHeads, bits: bits,
      queryRows: queryRows, dtype: dtype)
    let candidates: [(block: Int, sg: Int)] = [(2048, 4), (1024, 4), (512, 4), (2048, 8)]
    let ids = candidates.map { "\($0.block)x\($0.sg)" }
    let chosenID = tuner.select(
      op: "orvlet_fused_quant_kv_attn", quant: "b\(bits)g\(group)", shape: key.text, variants: ids,
      tolerance: 1e-3
    ) { id in
      let idx = ids.firstIndex(of: id) ?? 0
      let c = candidates[idx]
      return decode(
        queries: queries, keys: keys, values: values, scale: scale, group: group, bits: bits,
        blockTokens: c.block, simdgroups: c.sg) ?? queries
    }
    let chosen = candidates[ids.firstIndex(of: chosenID) ?? 0]
    let pair = (blockTokens: chosen.block, simdgroups: chosen.sg)
    tuneLock.withLock { tunedConfigs[key] = pair }
    return pair
  }

  private static let lock = NSLock()
  nonisolated(unsafe) private static var kernels: [String: MLXFast.MLXFastKernel] = [:]
  nonisolated(unsafe) private static var scalarFloatArrays: [UInt32: MLXArray] = [:]
  nonisolated(unsafe) private static var windowArrays: [Int: MLXArray] = [:]
  nonisolated(unsafe) private static var zeroWindow = MLXArray([Int32(0)])
  nonisolated(unsafe) private static var emptySink = MLXArray([Float(0)])
  nonisolated(unsafe) private static var dummyBiasHalf = MLXArray.zeros([1, 1, 1, 1], dtype: .float16)
  nonisolated(unsafe) private static var dummyBiasBF16 = MLXArray.zeros([1, 1, 1, 1], dtype: .bfloat16)
  nonisolated(unsafe) private static var dummyBiasF32 = MLXArray.zeros([1, 1, 1, 1], dtype: .float32)

  private static func cached(_ key: String, _ make: () -> MLXFast.MLXFastKernel) -> MLXFast.MLXFastKernel {
    lock.lock(); defer { lock.unlock() }
    if let kernel = kernels[key] { return kernel }
    let kernel = make()
    kernels[key] = kernel
    return kernel
  }

  private static func cachedFloatScalar(_ value: Float) -> MLXArray {
    let bits = value.bitPattern
    return lock.withLock {
      if let arr = scalarFloatArrays[bits] { return arr }
      if scalarFloatArrays.count >= 128 { scalarFloatArrays.removeAll(keepingCapacity: true) }
      let arr = MLXArray([value])
      scalarFloatArrays[bits] = arr
      return arr
    }
  }

  private static func cachedWindowScalar(_ windowSize: Int?) -> MLXArray {
    guard let windowSize, windowSize > 0 else { return zeroWindow }
    return lock.withLock {
      if let arr = windowArrays[windowSize] { return arr }
      if windowArrays.count >= 64 { windowArrays.removeAll(keepingCapacity: true) }
      let arr = MLXArray([Int32(windowSize)])
      windowArrays[windowSize] = arr
      return arr
    }
  }

  private static func dummyBias(for dtype: DType) -> MLXArray {
    switch dtype {
    case .float16: dummyBiasHalf
    case .bfloat16: dummyBiasBF16
    default: dummyBiasF32
    }
  }

  private static func typeName(_ dtype: DType) -> String {
    switch dtype {
    case .bfloat16: "bfloat16_t"
    case .float16: "half"
    default: "float"
    }
  }

  private static func dtypeTag(_ dtype: DType) -> String {
    switch dtype {
    case .bfloat16: "bf16"
    case .float16: "fp16"
    default: "fp32"
    }
  }

  // MARK: - V2 Single-Pass / Split-K GQA Shared-KV Int8 Decode Kernel

  struct V2Geometry: Hashable {
    let headDim: Int
    let group: Int
    let repeats: Int
    let tChunks: Int
    let hpt: Int
    let headChunks: Int
    let splitK: Bool
    let hasBias: Bool
    let signedCodes: Bool
    let hasSinks: Bool
    let qDType: DType
    let kvDType: DType
    var nsg: Int { headChunks * tChunks }
  }

  private static func v2Tag(_ g: V2Geometry) -> String {
    "d\(g.headDim)_g\(g.group)_r\(g.repeats)_tc\(g.tChunks)_hpt\(g.hpt)_sk\(g.splitK ? 1 : 0)_hb\(g.hasBias ? 1 : 0)_sc\(g.signedCodes ? 1 : 0)_sn\(g.hasSinks ? 1 : 0)_\(dtypeTag(g.qDType))_\(dtypeTag(g.kvDType))"
  }

  private static func v2DecodeKernel(_ g: V2Geometry) -> MLXFast.MLXFastKernel {
    let tag = v2Tag(g)
    return cached("v2-dec-" + tag) {
      let dpl = g.headDim / 32
      let wpl = max(1, dpl / 4)
      let lanesPerWord = dpl < 4 ? (4 / dpl) : 1
      let shEntries = g.tChunks > 1 ? (g.nsg * g.hpt * g.headDim) : 1
      let shHeadEntries = g.tChunks > 1 ? (g.nsg * g.hpt) : 1
      let outNames = g.splitK ? ["partials", "maxs", "sums"] : ["out"]
      let directWriteT1 = g.splitK ? """
        const long slot = long(q_slot) * num_splits + split_idx;
        for (int i = 0; i < DPL; i++) {
          partials[slot * HEAD_DIM + elem_off + i] = o[r][i];
        }
        if (lane == 0) { maxs[slot] = m[r]; sums[slot] = l[r]; }
        """ : """
        const float inv = (l[r] > 0.0f) ? (1.0f / l[r]) : 0.0f;
        const long out_base = long(q_slot) * HEAD_DIM + elem_off;
        for (int i = 0; i < DPL; i++) {
          out[out_base + i] = static_cast<Q_T>(o[r][i] * inv);
        }
        """
      let reduceWriteTN = g.splitK ? """
        const long slot = long(q_slot) * num_splits + split_idx;
        for (int i = 0; i < DPL; i++) {
          partials[slot * HEAD_DIM + elem_off + i] = acc[i];
        }
        if (lane == 0) { maxs[slot] = gmax; sums[slot] = denom; }
        """ : """
        const float inv = (denom > 0.0f) ? (1.0f / denom) : 0.0f;
        const long out_base = long(q_slot) * HEAD_DIM + elem_off;
        for (int i = 0; i < DPL; i++) {
          out[out_base + i] = static_cast<Q_T>(acc[i] * inv);
        }
        """
      return MLXFast.metalKernel(
        name: "orvlet_fused_int8_kv_gqa_decode_v2_\(tag)",
        inputNames: ["q", "kw", "ks", "kb", "vw", "vs", "vb", "scale_log2e", "window_buf", "sinks"],
        outputNames: outNames,
        source: """
          #pragma METAL fp math_mode(fast)
          typedef \(typeName(g.qDType)) Q_T;
          typedef \(typeName(g.kvDType)) KV_T;
          constexpr int HEAD_DIM = \(g.headDim);
          constexpr int GROUP = \(g.group);
          constexpr int REPEATS = \(g.repeats);
          constexpr int HPT = \(g.hpt);
          constexpr int HEAD_CHUNKS = \(g.headChunks);
          constexpr int T_CHUNKS = \(g.tChunks);
          constexpr int NSG = \(g.nsg);
          constexpr int DPL = \(dpl);
          constexpr int WPL = \(wpl);
          constexpr int LANES_PER_WORD = \(lanesPerWord);
          constexpr int BLOCK_N = \(v2BlockN);
          constexpr bool HAS_BIAS = \(g.hasBias ? "true" : "false");
          constexpr bool SIGNED_CODES = \(g.signedCodes ? "true" : "false");
          constexpr bool HAS_SINKS = \(g.hasSinks ? "true" : "false");
          constexpr float NEG = -1.0e30f;

          const uint lane = thread_index_in_simdgroup;
          const int sg = int(thread_position_in_threadgroup.y);
          const int bh_kv = int(threadgroup_position_in_grid.x);
          const int KV_HEADS = int(kw_shape[1]);
          const int Q_HEADS = int(q_shape[1]);
          const int batch = bh_kv / KV_HEADS;
          const int kv_head = bh_kv % KV_HEADS;
          const int split_idx = int(threadgroup_position_in_grid.z);
          const int num_splits = int(threadgroups_per_grid.z);

          const int hc = sg % HEAD_CHUNKS;
          const int t_chunk = sg / HEAD_CHUNKS;
          const int h0 = hc * HPT;
          const int h_count = min(HPT, REPEATS - h0);

          const int total = int(kw_shape[2]);
          const int win = window_buf[0];
          const int tok_begin = (win > 0 && total > win) ? (total - win) : 0;
          const int active_span = total - tok_begin;
          const int chunk = (active_span + num_splits - 1) / num_splits;
          const int block_start = min(total, tok_begin + split_idx * chunk);
          const int block_end = min(total, block_start + chunk);
          const int block_len = block_end - block_start;
          const int sub = (block_len + T_CHUNKS - 1) / T_CHUNKS;
          const int lo = min(block_end, block_start + t_chunk * sub);
          const int hi = min(block_end, lo + sub);

          const int elem_off = int(lane) * DPL;
          const int gidx = elem_off / GROUP;
          const int word_idx_base = elem_off / 4;
          const int sub_word_shift = (int(lane) % LANES_PER_WORD) * DPL * 8;
          const float sc_log2 = scale_log2e[0];

          const long q_b_str = q_strides[0];
          const long q_h_str = q_strides[1];
          const long q_d_str = q_strides[3];

          float qv[HPT][DPL];
          float qsum[HPT];
          for (int r = 0; r < h_count; r++) {
            const int qh = kv_head * REPEATS + h0 + r;
            const long q_base = long(batch) * q_b_str + long(qh) * q_h_str + long(elem_off) * q_d_str;
            float s = 0.0f;
            for (int i = 0; i < DPL; i++) {
              const float val = float(q[q_base + long(i) * q_d_str]) * sc_log2;
              qv[r][i] = val;
              s += val;
            }
            qsum[r] = s;
          }

          float m[HPT];
          float l[HPT];
          float vb_acc[HPT];
          float o[HPT][DPL];
          const bool apply_sink = HAS_SINKS && (split_idx == 0) && (t_chunk == 0);
          for (int r = 0; r < h_count; r++) {
            if (apply_sink) {
              const int qh = kv_head * REPEATS + h0 + r;
              m[r] = float(sinks[qh]) * 1.4426950408889634f;
              l[r] = 1.0f;
            } else {
              m[r] = NEG;
              l[r] = 0.0f;
            }
            vb_acc[r] = 0.0f;
            for (int i = 0; i < DPL; i++) { o[r][i] = 0.0f; }
          }

          const long kw_bh = long(batch) * kw_strides[0] + long(kv_head) * kw_strides[1];
          const long vw_bh = long(batch) * vw_strides[0] + long(kv_head) * vw_strides[1];
          const long kw_t = kw_strides[2];
          const long vw_t = vw_strides[2];
          const long kw_d = kw_strides[3];
          const long vw_d = vw_strides[3];

          const long ks_bh = long(batch) * ks_strides[0] + long(kv_head) * ks_strides[1];
          const long vs_bh = long(batch) * vs_strides[0] + long(kv_head) * vs_strides[1];
          const long ks_t = ks_strides[2];
          const long vs_t = vs_strides[2];
          const long ks_d = ks_strides[3];
          const long vs_d = vs_strides[3];

          const long kb_bh = HAS_BIAS ? (long(batch) * kb_strides[0] + long(kv_head) * kb_strides[1]) : 0;
          const long vb_bh = HAS_BIAS ? (long(batch) * vb_strides[0] + long(kv_head) * vb_strides[1]) : 0;
          const long kb_t = HAS_BIAS ? kb_strides[2] : 0;
          const long vb_t = HAS_BIAS ? vb_strides[2] : 0;
          const long kb_d = HAS_BIAS ? kb_strides[3] : 0;
          const long vb_d = HAS_BIAS ? vb_strides[3] : 0;

          const long gs_off_k = long(gidx) * ks_d;
          const long gs_off_v = long(gidx) * vs_d;
          const long gb_off_k = HAS_BIAS ? long(gidx) * kb_d : 0;
          const long gb_off_v = HAS_BIAS ? long(gidx) * vb_d : 0;

          #define UNPACK_CODE(WORD, BYTE_IDX) (SIGNED_CODES ? float(int(int8_t(((WORD) >> (8 * (BYTE_IDX))) & 0xFFu))) : float(((WORD) >> (8 * (BYTE_IDX))) & 0xFFu))
          #define PROCESS_TOKEN(KW_ARR, VW_ARR, KSC, KBI, VSC, VBI) \\
            do { \\
              float kc[DPL]; \\
              if (DPL < 4) { \\
                for (int b = 0; b < DPL; b++) { kc[b] = UNPACK_CODE((KW_ARR)[0], b); } \\
              } else { \\
                for (int w = 0; w < WPL; w++) { \\
                  for (int b = 0; b < 4; b++) { kc[w * 4 + b] = UNPACK_CODE((KW_ARR)[w], b); } \\
                } \\
              } \\
              float fac[HPT]; \\
              float p_scaled[HPT]; \\
              for (int r = 0; r < h_count; r++) { \\
                float dot = 0.0f; \\
                for (int i = 0; i < DPL; i++) { dot = fma(qv[r][i], kc[i], dot); } \\
                const float score = simd_sum(fma((KSC), dot, (KBI) * qsum[r])); \\
                const float new_max = max(m[r], score); \\
                const float factor = fast::exp2(m[r] - new_max); \\
                const float p = fast::exp2(score - new_max); \\
                l[r] = fma(l[r], factor, p); \\
                m[r] = new_max; \\
                vb_acc[r] = fma(vb_acc[r], factor, p * (VBI)); \\
                fac[r] = factor; \\
                p_scaled[r] = p * (VSC); \\
              } \\
              float vc[DPL]; \\
              if (DPL < 4) { \\
                for (int b = 0; b < DPL; b++) { vc[b] = UNPACK_CODE((VW_ARR)[0], b); } \\
              } else { \\
                for (int w = 0; w < WPL; w++) { \\
                  for (int b = 0; b < 4; b++) { vc[w * 4 + b] = UNPACK_CODE((VW_ARR)[w], b); } \\
                } \\
              } \\
              for (int r = 0; r < h_count; r++) { \\
                const float f = fac[r]; \\
                const float ps = p_scaled[r]; \\
                for (int i = 0; i < DPL; i++) { \\
                  o[r][i] = fma(o[r][i], f, ps * vc[i]); \\
                } \\
              } \\
            } while (0)

          for (int t0 = lo; t0 < hi; t0 += BLOCK_N) {
            const int t_end = min(hi, t0 + BLOCK_N);
            int t = t0;
            for (; t + 1 < t_end; t += 2) {
              uint kw0[WPL], vw0[WPL], kw1[WPL], vw1[WPL];
              const long k_r0 = kw_bh + long(t) * kw_t;
              const long v_r0 = vw_bh + long(t) * vw_t;
              const long k_r1 = k_r0 + kw_t;
              const long v_r1 = v_r0 + vw_t;
              for (int w = 0; w < WPL; w++) {
                const long kwo = long(word_idx_base + w) * kw_d;
                const long vwo = long(word_idx_base + w) * vw_d;
                kw0[w] = kw[k_r0 + kwo] >> sub_word_shift;
                vw0[w] = vw[v_r0 + vwo] >> sub_word_shift;
                kw1[w] = kw[k_r1 + kwo] >> sub_word_shift;
                vw1[w] = vw[v_r1 + vwo] >> sub_word_shift;
              }
              const long ks_idx0 = ks_bh + long(t) * ks_t + gs_off_k;
              const long vs_idx0 = vs_bh + long(t) * vs_t + gs_off_v;
              const float ksc0 = float(ks[ks_idx0]);
              const float vsc0 = float(vs[vs_idx0]);
              const float ksc1 = float(ks[ks_idx0 + ks_t]);
              const float vsc1 = float(vs[vs_idx0 + vs_t]);
              const float kbi0 = HAS_BIAS ? float(kb[kb_bh + long(t) * kb_t + gb_off_k]) : 0.0f;
              const float vbi0 = HAS_BIAS ? float(vb[vb_bh + long(t) * vb_t + gb_off_v]) : 0.0f;
              const float kbi1 = HAS_BIAS ? float(kb[kb_bh + long(t + 1) * kb_t + gb_off_k]) : 0.0f;
              const float vbi1 = HAS_BIAS ? float(vb[vb_bh + long(t + 1) * vb_t + gb_off_v]) : 0.0f;
              PROCESS_TOKEN(kw0, vw0, ksc0, kbi0, vsc0, vbi0);
              PROCESS_TOKEN(kw1, vw1, ksc1, kbi1, vsc1, vbi1);
            }
            for (; t < t_end; t++) {
              uint kw0[WPL], vw0[WPL];
              const long k_r0 = kw_bh + long(t) * kw_t;
              const long v_r0 = vw_bh + long(t) * vw_t;
              for (int w = 0; w < WPL; w++) {
                kw0[w] = kw[k_r0 + long(word_idx_base + w) * kw_d] >> sub_word_shift;
                vw0[w] = vw[v_r0 + long(word_idx_base + w) * vw_d] >> sub_word_shift;
              }
              const float ksc0 = float(ks[ks_bh + long(t) * ks_t + gs_off_k]);
              const float vsc0 = float(vs[vs_bh + long(t) * vs_t + gs_off_v]);
              const float kbi0 = HAS_BIAS ? float(kb[kb_bh + long(t) * kb_t + gb_off_k]) : 0.0f;
              const float vbi0 = HAS_BIAS ? float(vb[vb_bh + long(t) * vb_t + gb_off_v]) : 0.0f;
              PROCESS_TOKEN(kw0, vw0, ksc0, kbi0, vsc0, vbi0);
            }
          }
          #undef PROCESS_TOKEN
          #undef UNPACK_CODE

          for (int r = 0; r < h_count; r++) {
            const float bt = vb_acc[r];
            for (int i = 0; i < DPL; i++) { o[r][i] += bt; }
          }

          if (T_CHUNKS == 1) {
            for (int r = 0; r < h_count; r++) {
              const int q_slot = batch * Q_HEADS + kv_head * REPEATS + h0 + r;
              \(directWriteT1)
            }
            return;
          }

          threadgroup float o_sh[\(shEntries)];
          threadgroup float m_sh[\(shHeadEntries)];
          threadgroup float l_sh[\(shHeadEntries)];
          for (int r = 0; r < h_count; r++) {
            const int sh_slot = (hc * T_CHUNKS + t_chunk) * HPT + r;
            for (int i = 0; i < DPL; i++) {
              o_sh[sh_slot * HEAD_DIM + elem_off + i] = o[r][i];
            }
            if (lane == 0) {
              m_sh[sh_slot] = m[r];
              l_sh[sh_slot] = l[r];
            }
          }
          threadgroup_barrier(mem_flags::mem_threadgroup);

          if (t_chunk == 0) {
            for (int r = 0; r < h_count; r++) {
              float gmax = NEG;
              for (int tc = 0; tc < T_CHUNKS; tc++) {
                gmax = max(gmax, m_sh[(hc * T_CHUNKS + tc) * HPT + r]);
              }
              float denom = 0.0f;
              float acc[DPL];
              for (int i = 0; i < DPL; i++) { acc[i] = 0.0f; }
              for (int tc = 0; tc < T_CHUNKS; tc++) {
                const int sh_slot = (hc * T_CHUNKS + tc) * HPT + r;
                const float w = fast::exp2(m_sh[sh_slot] - gmax);
                denom += w * l_sh[sh_slot];
                for (int i = 0; i < DPL; i++) {
                  acc[i] = fma(w, o_sh[sh_slot * HEAD_DIM + elem_off + i], acc[i]);
                }
              }
              const int q_slot = batch * Q_HEADS + kv_head * REPEATS + h0 + r;
              \(reduceWriteTN)
            }
          }
          """,
        ensureRowContiguous: false)
    }
  }

  private static func v2ReduceKernel(headDim: Int, outDType: DType, simdgroups: Int = 8) -> MLXFast.MLXFastKernel {
    let key = "v2-red-d\(headDim)-s\(simdgroups)-\(dtypeTag(outDType))"
    return cached(key) {
      let dpl = headDim / 32
      return MLXFast.metalKernel(
        name: "orvlet_fused_int8_kv_gqa_decode_reduce_v2_d\(headDim)_s\(simdgroups)_\(dtypeTag(outDType))",
        inputNames: ["partials", "maxs", "sums"],
        outputNames: ["out"],
        source: """
          #pragma METAL fp math_mode(fast)
          typedef \(typeName(outDType)) OUT_T;
          constexpr int HEAD_DIM = \(headDim);
          constexpr int DPL = \(dpl);
          constexpr int R_SG = \(simdgroups);
          constexpr float NEG = -1.0e30f;

          const int q_slot = int(threadgroup_position_in_grid.x);
          const int sg = int(thread_position_in_threadgroup.y);
          const uint lane = thread_index_in_simdgroup;
          const int blocks = int(maxs_shape[1]);
          const int elem_off = int(lane) * DPL;

          float local_max = NEG;
          for (int b = int(lane); b < blocks; b += 32) {
            local_max = max(local_max, maxs[long(q_slot) * blocks + b]);
          }
          const float gmax = simd_max(local_max);

          float acc[DPL];
          for (int i = 0; i < DPL; i++) { acc[i] = 0.0f; }
          float denom = 0.0f;
          for (int b = sg; b < blocks; b += R_SG) {
            const float w = fast::exp2(maxs[long(q_slot) * blocks + b] - gmax);
            denom += w * sums[long(q_slot) * blocks + b];
            const long p_base = (long(q_slot) * blocks + b) * HEAD_DIM + elem_off;
            for (int i = 0; i < DPL; i++) {
              acc[i] = fma(w, partials[p_base + i], acc[i]);
            }
          }

          threadgroup float red_o[R_SG * HEAD_DIM];
          threadgroup float red_l[R_SG];
          for (int i = 0; i < DPL; i++) {
            red_o[sg * HEAD_DIM + elem_off + i] = acc[i];
          }
          if (lane == 0) { red_l[sg] = denom; }
          threadgroup_barrier(mem_flags::mem_threadgroup);

          if (sg == 0) {
            float total_denom = 0.0f;
            for (int s = 0; s < R_SG; s++) { total_denom += red_l[s]; }
            const float inv = (total_denom > 0.0f) ? (1.0f / total_denom) : 0.0f;
            const long out_base = long(q_slot) * HEAD_DIM + elem_off;
            for (int i = 0; i < DPL; i++) {
              float sum_o = 0.0f;
              for (int s = 0; s < R_SG; s++) {
                sum_o += red_o[s * HEAD_DIM + elem_off + i];
              }
              out[out_base + i] = static_cast<OUT_T>(sum_o * inv);
            }
          }
          """,
        ensureRowContiguous: true)
    }
  }

  private static func v2MatrixKernel(_ g: V2Geometry) -> MLXFast.MLXFastKernel {
    let tag = "mma_" + v2Tag(g)
    return cached("v2-mma-" + tag) {
      let d = g.headDim
      let dc = d / 8
      let lds = d + 4
      let epl = d / 4
      let wpl = epl / 4
      let gpl = epl >= g.group ? (epl / g.group) : 1
      let epg = epl >= g.group ? g.group : epl
      let wpg = epg / 4
      let nsg = g.tChunks
      let stgOffset = (8 * d + nsg * 8 * lds <= 7168) ? (8 * d) : 0
      let poolSize = max(stgOffset + nsg * 8 * lds, nsg * 8 * d)
      let outNames = g.splitK ? ["partials", "maxs", "sums"] : ["out"]
      let writeOut = g.splitK ? """
        const long slot = long(q_slot) * num_splits + split_idx;
        partials[slot * D + d_idx] = num;
        if (d_idx == 0) { maxs[slot] = gmax; sums[slot] = denom; }
        """ : """
        const float inv = (denom > 0.0f) ? (1.0f / denom) : 0.0f;
        out[long(q_slot) * D + d_idx] = static_cast<Q_T>(num * inv);
        """
      return MLXFast.metalKernel(
        name: "orvlet_fused_int8_kv_gqa_decode_v2_\(tag)",
        inputNames: ["q", "kw", "ks", "kb", "vw", "vs", "vb", "scale_log2e", "window_buf", "sinks"],
        outputNames: outNames,
        source: """
          #pragma METAL fp math_mode(fast)
          typedef \(typeName(g.qDType)) Q_T;
          typedef \(typeName(g.kvDType)) KV_T;
          constexpr int D = \(d);
          constexpr int DC = \(dc);
          constexpr int GROUP = \(g.group);
          constexpr int REPEATS = \(g.repeats);
          constexpr int R_CHUNK = \(min(8, g.repeats));
          constexpr int NSG = \(nsg);
          constexpr int LDS = \(lds);
          constexpr int EPL = \(epl);
          constexpr int WPL = \(wpl);
          constexpr int GPL = \(gpl);
          constexpr int EPG = \(epg);
          constexpr int WPG = \(wpg);
          constexpr int STG_OFFSET = \(stgOffset);
          constexpr int POOL = \(poolSize);
          constexpr bool HAS_BIAS = \(g.hasBias ? "true" : "false");
          constexpr bool SIGNED_CODES = \(g.signedCodes ? "true" : "false");
          constexpr bool HAS_SINKS = \(g.hasSinks ? "true" : "false");
          constexpr float NEG = -1.0e30f;

          const uint lane = thread_index_in_simdgroup;
          const int sg = int(thread_position_in_threadgroup.y);
          const int tid = sg * 32 + int(lane);
          const int bh_kv = int(threadgroup_position_in_grid.x);
          const int KV_HEADS = int(kw_shape[1]);
          const int Q_HEADS = int(q_shape[1]);
          const int batch = bh_kv / KV_HEADS;
          const int kv_head = bh_kv % KV_HEADS;
          const int split_idx = int(threadgroup_position_in_grid.z);
          const int num_splits = int(threadgroups_per_grid.z);

          const int total = int(kw_shape[2]);
          const int win = window_buf[0];
          const int tok_begin = (win > 0 && total > win) ? (total - win) : 0;
          const int active_span = total - tok_begin;
          const int chunk = (active_span + num_splits - 1) / num_splits;
          const int block_start = min(total, tok_begin + split_idx * chunk);
          const int block_end = min(total, block_start + chunk);
          const int block_len = block_end - block_start;
          const int sub = (block_len + NSG - 1) / NSG;
          const int lo = min(block_end, block_start + sg * sub);
          const int hi = min(block_end, lo + sub);

          threadgroup float pool[POOL];
          threadgroup float ssm[NSG * 64];
          threadgroup float psm[NSG * 64];
          threadgroup float fac_sh[NSG * 8];
          threadgroup float m_sh[NSG * 8];
          threadgroup float l_sh[NSG * 8];
          threadgroup float cal_sh[64];

          const float sc_log2 = scale_log2e[0];
          const long q_b_str = q_strides[0];
          const long q_h_str = q_strides[1];
          const long q_d_str = q_strides[3];
          for (int idx = tid; idx < 8 * D; idx += NSG * 32) {
            const int r = idx / D;
            const int di = idx % D;
            if (r < R_CHUNK) {
              const int qh = kv_head * REPEATS + r;
              pool[idx] = float(q[long(batch) * q_b_str + long(qh) * q_h_str + long(di) * q_d_str]) * sc_log2;
            } else {
              pool[idx] = 0.0f;
            }
          }
          if (tid < 64) { cal_sh[tid] = float(tid / 8); }
          threadgroup_barrier(mem_flags::mem_threadgroup);

          simdgroup_float8x8 cal;
          simdgroup_load(cal, cal_sh, 8);
          const int row0 = int(cal.thread_elements()[0]);
          const int row1 = int(cal.thread_elements()[1]);
          simdgroup_float8x8 qf[DC];
          for (int kc = 0; kc < DC; kc++) { simdgroup_load(qf[kc], pool + kc * 8, D); }
          if (STG_OFFSET == 0) {
            threadgroup_barrier(mem_flags::mem_threadgroup);
          }
          simdgroup_float8x8 acc[DC];
          for (int kc = 0; kc < DC; kc++) { acc[kc] = make_filled_simdgroup_matrix<float, 8, 8>(0.0f); }

          const long kw_bh = long(batch) * kw_strides[0] + long(kv_head) * kw_strides[1];
          const long ks_bh = long(batch) * ks_strides[0] + long(kv_head) * ks_strides[1];
          const long vw_bh = long(batch) * vw_strides[0] + long(kv_head) * vw_strides[1];
          const long vs_bh = long(batch) * vs_strides[0] + long(kv_head) * vs_strides[1];
          const long kw_t = kw_strides[2];
          const long ks_t = ks_strides[2];
          const long vw_t = vw_strides[2];
          const long vs_t = vs_strides[2];
          const long kb_bh = HAS_BIAS ? (long(batch) * kb_strides[0] + long(kv_head) * kb_strides[1]) : 0;
          const long vb_bh = HAS_BIAS ? (long(batch) * vb_strides[0] + long(kv_head) * vb_strides[1]) : 0;
          const long kb_t = HAS_BIAS ? kb_strides[2] : 0;
          const long vb_t = HAS_BIAS ? vb_strides[2] : 0;
          const long kw_d = kw_strides[3];
          const long vw_d = vw_strides[3];
          const long ks_d = ks_strides[3];
          const long vs_d = vs_strides[3];
          const long kb_d = HAS_BIAS ? kb_strides[3] : 0;
          const long vb_d = HAS_BIAS ? vb_strides[3] : 0;

          threadgroup float* stg = pool + STG_OFFSET + sg * 8 * LDS;
          const int jt = int(lane) >> 2;
          const int cl = int(lane) & 3;
          const int srow = int(lane) >> 2;
          const int scol = (int(lane) & 3) * 2;
          float m_run = (HAS_SINKS && split_idx == 0 && sg == 0 && srow < R_CHUNK)
            ? (float(sinks[kv_head * REPEATS + srow]) * 1.4426950408889634f)
            : NEG;
          float l_run = (HAS_SINKS && split_idx == 0 && sg == 0 && srow < R_CHUNK) ? 1.0f : 0.0f;

          #define DEC_WORD(X, SC, BI) (SIGNED_CODES ? (float4(float(int(int8_t((X) & 255u))), float(int(int8_t(((X) >> 8) & 255u))), float(int(int8_t(((X) >> 16) & 255u))), float(int(int8_t((X) >> 24)))) * (SC) + (BI)) : (float4(float((X) & 255u), float(((X) >> 8) & 255u), float(((X) >> 16) & 255u), float((X) >> 24)) * (SC) + (BI)))

          for (int tb = lo; tb < hi; tb += 8) {
            const int t = min(tb + jt, hi - 1);
            for (int gi = 0; gi < GPL; gi++) {
              const int gidx = (cl * EPL + gi * EPG) / GROUP;
              const float sc = float(ks[ks_bh + long(t) * ks_t + long(gidx) * ks_d]);
              const float bi = HAS_BIAS ? float(kb[kb_bh + long(t) * kb_t + long(gidx) * kb_d]) : 0.0f;
              const long k_word_base = kw_bh + long(t) * kw_t + long(cl * WPL + gi * WPG) * kw_d;
              threadgroup float4* dp = (threadgroup float4*)(stg + jt * LDS + cl * EPL + gi * EPG);
              if (kw_d == 1) {
                const device uint4* wp = (const device uint4*)(kw + k_word_base);
                for (int v = 0; v < WPG / 4; v++) {
                  const uint4 w = wp[v];
                  for (int e = 0; e < 4; e++) {
                    const uint x = w[e];
                    dp[v * 4 + e] = DEC_WORD(x, sc, bi);
                  }
                }
              } else {
                for (int w = 0; w < WPG; w++) {
                  const uint x = kw[k_word_base + long(w) * kw_d];
                  dp[w] = DEC_WORD(x, sc, bi);
                }
              }
            }
            simdgroup_barrier(mem_flags::mem_threadgroup);
            simdgroup_float8x8 sfrag = make_filled_simdgroup_matrix<float, 8, 8>(0.0f);
            for (int kc = 0; kc < DC; kc++) {
              simdgroup_float8x8 kt;
              simdgroup_load(kt, stg + kc * 8, LDS, ulong2(0, 0), true);
              simdgroup_multiply_accumulate(sfrag, qf[kc], kt, sfrag);
            }
            simdgroup_store(sfrag, ssm + sg * 64, 8);
            simdgroup_barrier(mem_flags::mem_threadgroup);
            {
              const float s0 = ssm[sg * 64 + srow * 8 + scol];
              const float s1 = ssm[sg * 64 + srow * 8 + scol + 1];
              const bool v0 = (tb + scol) < hi;
              const bool v1 = (tb + scol + 1) < hi;
              float lm = max(v0 ? s0 : NEG, v1 ? s1 : NEG);
              lm = max(lm, simd_shuffle_xor(lm, ushort(1)));
              lm = max(lm, simd_shuffle_xor(lm, ushort(2)));
              const float new_max = max(m_run, lm);
              const float factor = fast::exp2(m_run - new_max);
              const float p0 = v0 ? fast::exp2(s0 - new_max) : 0.0f;
              const float p1 = v1 ? fast::exp2(s1 - new_max) : 0.0f;
              float ls = p0 + p1;
              ls += simd_shuffle_xor(ls, ushort(1));
              ls += simd_shuffle_xor(ls, ushort(2));
              l_run = l_run * factor + ls;
              m_run = new_max;
              psm[sg * 64 + srow * 8 + scol] = p0;
              psm[sg * 64 + srow * 8 + scol + 1] = p1;
              if (cl == 0) { fac_sh[sg * 8 + srow] = factor; }
            }
            for (int gi = 0; gi < GPL; gi++) {
              const int gidx = (cl * EPL + gi * EPG) / GROUP;
              const float sc = float(vs[vs_bh + long(t) * vs_t + long(gidx) * vs_d]);
              const float bi = HAS_BIAS ? float(vb[vb_bh + long(t) * vb_t + long(gidx) * vb_d]) : 0.0f;
              const long v_word_base = vw_bh + long(t) * vw_t + long(cl * WPL + gi * WPG) * vw_d;
              threadgroup float4* dp = (threadgroup float4*)(stg + jt * LDS + cl * EPL + gi * EPG);
              if (vw_d == 1) {
                const device uint4* wp = (const device uint4*)(vw + v_word_base);
                for (int v = 0; v < WPG / 4; v++) {
                  const uint4 w = wp[v];
                  for (int e = 0; e < 4; e++) {
                    const uint x = w[e];
                    dp[v * 4 + e] = DEC_WORD(x, sc, bi);
                  }
                }
              } else {
                for (int w = 0; w < WPG; w++) {
                  const uint x = vw[v_word_base + long(w) * vw_d];
                  dp[w] = DEC_WORD(x, sc, bi);
                }
              }
            }
            simdgroup_barrier(mem_flags::mem_threadgroup);
            simdgroup_float8x8 pfrag;
            simdgroup_load(pfrag, psm + sg * 64, 8);
            const float f0 = fac_sh[sg * 8 + row0];
            const float f1 = fac_sh[sg * 8 + row1];
            for (int kc = 0; kc < DC; kc++) {
              acc[kc].thread_elements()[0] *= f0;
              acc[kc].thread_elements()[1] *= f1;
              simdgroup_float8x8 vt;
              simdgroup_load(vt, stg + kc * 8, LDS);
              simdgroup_multiply_accumulate(acc[kc], pfrag, vt, acc[kc]);
            }
            simdgroup_barrier(mem_flags::mem_threadgroup);
          }
          #undef DEC_WORD

          if (cl == 0) { m_sh[sg * 8 + srow] = m_run; l_sh[sg * 8 + srow] = l_run; }
          threadgroup_barrier(mem_flags::mem_threadgroup);
          for (int kc = 0; kc < DC; kc++) { simdgroup_store(acc[kc], pool + (sg * 8) * D + kc * 8, D); }
          threadgroup_barrier(mem_flags::mem_threadgroup);
          for (int idx = tid; idx < R_CHUNK * D; idx += NSG * 32) {
            const int r = idx / D;
            const int d_idx = idx % D;
            float gmax = NEG;
            for (int s = 0; s < NSG; s++) { gmax = max(gmax, m_sh[s * 8 + r]); }
            float num = 0.0f;
            float denom = 0.0f;
            for (int s = 0; s < NSG; s++) {
              const float w = fast::exp2(m_sh[s * 8 + r] - gmax);
              num += w * pool[(s * 8 + r) * D + d_idx];
              denom += w * l_sh[s * 8 + r];
            }
            const int q_slot = batch * Q_HEADS + kv_head * REPEATS + r;
            \(writeOut)
          }
          """,
        header: "#include <metal_simdgroup_matrix>\n",
        ensureRowContiguous: false)
    }
  }

  /// V2 Flash-Decoding / Split-K GQA Shared-KV Int8 single-token decode kernel.
  static func decodeV2(
    queries: MLXArray, keys: (MLXArray, MLXArray, MLXArray?), values: (MLXArray, MLXArray, MLXArray?),
    scale: Float, group: Int, signedCodes: Bool = false, windowSize: Int? = nil, sinks: MLXArray? = nil,
    tChunksOverride: Int? = nil, numSplitsOverride: Int? = nil, hptOverride: Int? = nil,
    useMatrix: Bool = true
  ) -> MLXArray? {
    guard queries.ndim == 4, queries.dim(0) >= 1, queries.dim(2) == 1,
      keys.0.ndim == 4, values.0.ndim == 4,
      keys.0.dtype == .uint32, values.0.dtype == .uint32,
      keys.1.dtype == values.1.dtype,
      [DType.float16, .bfloat16, .float32].contains(queries.dtype),
      [DType.float16, .bfloat16, .float32].contains(keys.1.dtype),
      (keys.2 == nil) == (values.2 == nil)
    else { return nil }
    if let kb = keys.2, let vb = values.2 {
      guard kb.dtype == keys.1.dtype, vb.dtype == values.1.dtype,
        kb.shape == keys.1.shape, vb.shape == values.1.shape else { return nil }
    }
    let batch = queries.dim(0)
    let queryHeads = queries.dim(1)
    let headDim = queries.dim(3)
    let kvHeads = keys.0.dim(1)
    let total = keys.0.dim(2)
    guard total >= 1, [64, 128, 256].contains(headDim), [32, 64, 128].contains(group),
      headDim >= group, headDim.isMultiple(of: group),
      kvHeads > 0, queryHeads % kvHeads == 0,
      keys.0.dim(0) == batch, values.0.dim(0) == batch,
      keys.0.dim(3) * 4 == headDim, values.0.dim(3) * 4 == headDim,
      values.0.dim(1) == kvHeads, values.0.dim(2) == total,
      keys.1.dim(0) == batch, keys.1.dim(1) == kvHeads, keys.1.dim(2) == total,
      keys.1.dim(3) * group == headDim,
      values.1.dim(0) == batch, values.1.dim(1) == kvHeads, values.1.dim(2) == total,
      values.1.dim(3) * group == headDim
    else { return nil }
    let repeats = queryHeads / kvHeads
    guard (1...16).contains(repeats) else { return nil }
    if let sinks {
      guard sinks.size == queryHeads, [DType.float16, .bfloat16, .float32].contains(sinks.dtype) else { return nil }
    }

    let hpt: Int = {
      if let override = hptOverride, override >= 1 { return min(repeats, override) }
      return min(repeats, 4)
    }()
    let canMatrix = useMatrix && repeats <= 8
    let headChunks = canMatrix ? 1 : (repeats + hpt - 1) / hpt
    let activeSpan = (windowSize != nil && windowSize! > 0 && total > windowSize!) ? windowSize! : total
    let splitK = (numSplitsOverride != nil && numSplitsOverride! > 1) || activeSpan >= splitKThreshold

    let tChunks: Int = {
      if let override = tChunksOverride, override >= 1 {
        return canMatrix ? min(override, headDim == 256 ? 2 : 4) : override
      }
      if canMatrix {
        return activeSpan >= 128 ? 2 : 1
      }
      if !splitK {
        if headChunks == 1 { return activeSpan >= 128 ? 4 : 1 }
        if headChunks == 2 { return activeSpan >= 128 ? 2 : 1 }
        return 1
      }
      return headChunks == 1 ? 2 : 1
    }()

    let numSplits: Int = {
      if let override = numSplitsOverride, override >= 1 {
        return splitK ? max(2, override) : 1
      }
      if !splitK { return 1 }
      let maxReasonableSplits = max(2, (activeSpan + v2BlockN - 1) / v2BlockN)
      let targetSimdgroups = canMatrix ? 512 : 2048
      let desired = max(2, targetSimdgroups / max(1, batch * kvHeads * tChunks))
      return min(256, min(maxReasonableSplits, desired))
    }()

    let hasBias = keys.2 != nil
    let kvDType = keys.1.dtype
    let geom = V2Geometry(
      headDim: headDim, group: group, repeats: repeats, tChunks: tChunks,
      hpt: canMatrix ? min(repeats, 8) : hpt, headChunks: headChunks,
      splitK: splitK, hasBias: hasBias, signedCodes: signedCodes, hasSinks: sinks != nil,
      qDType: queries.dtype, kvDType: kvDType)

    let log2e: Float = 1.4426950408889634
    let scaleBuf = cachedFloatScalar(scale * log2e)
    let winBuf = cachedWindowScalar(windowSize)
    let sinkBuf = sinks?.asType(.float32).reshaped([queryHeads]) ?? emptySink
    let kbArr = keys.2 ?? dummyBias(for: kvDType)
    let vbArr = values.2 ?? dummyBias(for: kvDType)
    let totalQuerySlots = batch * queryHeads

    let inputs: [MLXArray] = [
      queries, keys.0, keys.1, kbArr, values.0, values.1, vbArr, scaleBuf, winBuf, sinkBuf,
    ]
    let pass1 = canMatrix ? v2MatrixKernel(geom) : v2DecodeKernel(geom)
    if !splitK {
      let outs = pass1(
        inputs,
        grid: (32 * batch * kvHeads, geom.nsg, 1),
        threadGroup: (32, geom.nsg, 1),
        outputShapes: [[totalQuerySlots, headDim]],
        outputDTypes: [queries.dtype])
      return outs[0].reshaped([batch, queryHeads, 1, headDim])
    }

    let first = pass1(
      inputs,
      grid: (32 * batch * kvHeads, geom.nsg, numSplits),
      threadGroup: (32, geom.nsg, 1),
      outputShapes: [[totalQuerySlots, numSplits, headDim], [totalQuerySlots, numSplits], [totalQuerySlots, numSplits]],
      outputDTypes: [.float32, .float32, .float32])
    let rsg = 8
    let reduce = v2ReduceKernel(headDim: headDim, outDType: queries.dtype, simdgroups: rsg)
    let out = reduce(
      [first[0], first[1], first[2]],
      grid: (32 * totalQuerySlots, rsg, 1),
      threadGroup: (32, rsg, 1),
      outputShapes: [[totalQuerySlots, headDim]],
      outputDTypes: [queries.dtype])
    return out[0].reshaped([batch, queryHeads, 1, headDim])
  }

  private static func tag(_ g: Geometry, _ dtype: DType) -> String {
    "b\(g.bits)_q\(g.queryRows)_d\(g.headDim)_g\(g.group)_r\(g.repeats)_s\(g.simdgroups)_t\(g.tokensPerStep)\(g.matrix ? "_mma" : "")_\(typeName(dtype))"
  }

  private static func constants(_ g: Geometry, _ dtype: DType) -> String {
    "typedef \(typeName(dtype)) S;\n"
      + "constexpr int HEAD_DIM = \(g.headDim);\nconstexpr int GROUP = \(g.group);\n"
      + "constexpr int REPEATS = \(g.repeats);\nconstexpr int NSG = \(g.simdgroups);\n"
      + "constexpr int TB = \(g.tokensPerStep);\nconstexpr int BITS = \(g.bits);\n"
      + "constexpr int Q_ROWS = \(g.queryRows);\n"
  }

  /// Pass one (scalar / vector SIMD). Threadgroup (32, NSG, 1); one threadgroup per (key/value head, token block).
  /// Supports `BITS == 8` (4 codes per uint32) and `BITS == 4` (8 codes per uint32), plus `Q_ROWS in 1...4`
  /// with causal masking `t < (total - Q_ROWS + q_row + 1)`.
  private static func firstPass(_ g: Geometry, _ dtype: DType) -> MLXFast.MLXFastKernel {
    cached("pass1-" + tag(g, dtype)) {
      MLXFast.metalKernel(
        name: "orvlet_int8_kv_decode_pass1_\(tag(g, dtype))_v1",
        inputNames: ["q", "kw", "ks", "kb", "vw", "vs", "vb"],
        outputNames: ["partials", "maxs", "sums"],
        source: constants(g, dtype) + """
          constexpr int DPL = HEAD_DIM / 32;
          constexpr int CODES_PER_WORD = 32 / BITS;
          constexpr uint CODE_MASK = (1u << BITS) - 1u;
          constexpr int WPL = DPL >= CODES_PER_WORD ? (DPL / CODES_PER_WORD) : 1;
          constexpr int LANES_PER_WORD = CODES_PER_WORD > DPL ? (CODES_PER_WORD / DPL) : 1;
          constexpr int R = REPEATS;
          constexpr int QR = R * Q_ROWS;
          constexpr float NEG = -1.0e30f;
          const uint lane = thread_index_in_simdgroup;
          const int sg = thread_position_in_threadgroup.y;
          const int kv_head = threadgroup_position_in_grid.x;
          const int block = threadgroup_position_in_grid.z;
          const int blocks = threadgroups_per_grid.z;
          const int total = int(kw_shape[2]);
          const int chunk = (total + blocks - 1) / blocks;
          const int block_start = block * chunk;
          const int block_end = min(total, block_start + chunk);
          const int sub = (block_end - block_start + NSG - 1) / NSG;
          const int lo = min(block_end, block_start + sg * sub);
          const int hi = min(block_end, lo + sub);
          const int gidx = (int(lane) * DPL) / GROUP;
          const int word_idx_base = (int(lane) * DPL) / CODES_PER_WORD;
          const int sub_word_shift = ((int(lane) % LANES_PER_WORD) * DPL) * BITS;

          const long kw_h = long(kv_head) * kw_strides[1];
          const long ks_h = long(kv_head) * ks_strides[1];
          const long kb_h = long(kv_head) * kb_strides[1];
          const long vw_h = long(kv_head) * vw_strides[1];
          const long vs_h = long(kv_head) * vs_strides[1];
          const long vb_h = long(kv_head) * vb_strides[1];
          const long kw_t = kw_strides[2];
          const long ks_t = ks_strides[2];
          const long kb_t = kb_strides[2];
          const long vw_t = vw_strides[2];
          const long vs_t = vs_strides[2];
          const long vb_t = vb_strides[2];

          float qv[QR][DPL];
          float qsum[QR];
          for (int qr = 0; qr < QR; qr++) {
            const int r = qr / Q_ROWS;
            const int qrow = qr % Q_ROWS;
            qsum[qr] = 0.0f;
            for (int i = 0; i < DPL; i++) {
              // The scale and log2(e) are folded in so softmax can use exp2.
              float x = q[((kv_head * R + r) * Q_ROWS + qrow) * HEAD_DIM + int(lane) * DPL + i];
              qv[qr][i] = x;
              qsum[qr] += x;
            }
          }
          float m[QR];
          float l[QR];
          float o[QR][DPL];
          for (int qr = 0; qr < QR; qr++) {
            m[qr] = NEG;
            l[qr] = 0.0f;
            for (int i = 0; i < DPL; i++) { o[qr][i] = 0.0f; }
          }

          for (int t0 = lo; t0 < hi; t0 += TB) {
            uint kword[TB][WPL];
            uint vword[TB][WPL];
            float kscale[TB];
            float kbias[TB];
            float vscale[TB];
            float vbias[TB];
            int tok_pos[TB];
            bool valid[TB];
            for (int j = 0; j < TB; j++) {
              valid[j] = (t0 + j) < hi;
              const int t = valid[j] ? (t0 + j) : (hi - 1);
              tok_pos[j] = t;
              for (int w = 0; w < WPL; w++) {
                kword[j][w] = kw[kw_h + long(t) * kw_t + word_idx_base + w] >> sub_word_shift;
                vword[j][w] = vw[vw_h + long(t) * vw_t + word_idx_base + w] >> sub_word_shift;
              }
              kscale[j] = float(ks[ks_h + long(t) * ks_t + gidx]);
              kbias[j] = float(kb[kb_h + long(t) * kb_t + gidx]);
              vscale[j] = float(vs[vs_h + long(t) * vs_t + gidx]);
              vbias[j] = float(vb[vb_h + long(t) * vb_t + gidx]);
            }
            float score[TB][QR];
            for (int j = 0; j < TB; j++) {
              float kc[DPL];
              if (CODES_PER_WORD >= DPL) {
                for (int b = 0; b < DPL; b++) {
                  kc[b] = float((kword[j][0] >> (BITS * b)) & CODE_MASK);
                }
              } else {
                for (int w = 0; w < WPL; w++) {
                  for (int b = 0; b < CODES_PER_WORD; b++) {
                    kc[w * CODES_PER_WORD + b] = float((kword[j][w] >> (BITS * b)) & CODE_MASK);
                  }
                }
              }
              for (int qr = 0; qr < QR; qr++) {
                float dot = 0.0f;
                for (int i = 0; i < DPL; i++) { dot = fma(qv[qr][i], kc[i], dot); }
                score[j][qr] = simd_sum(fma(kscale[j], dot, kbias[j] * qsum[qr]));
              }
            }
            for (int qr = 0; qr < QR; qr++) {
              const int qrow = qr % Q_ROWS;
              const int causal_limit = total - Q_ROWS + qrow + 1;
              float new_max = m[qr];
              for (int j = 0; j < TB; j++) {
                if (valid[j] && tok_pos[j] < causal_limit) {
                  new_max = max(new_max, score[j][qr]);
                }
              }
              const float factor = fast::exp2(m[qr] - new_max);
              float p[TB];
              float psum = 0.0f;
              for (int j = 0; j < TB; j++) {
                p[j] = (valid[j] && tok_pos[j] < causal_limit) ? fast::exp2(score[j][qr] - new_max) : 0.0f;
                psum += p[j];
              }
              l[qr] = l[qr] * factor + psum;
              m[qr] = new_max;
              for (int i = 0; i < DPL; i++) { o[qr][i] *= factor; }
              for (int j = 0; j < TB; j++) {
                const float ps = p[j] * vscale[j];
                const float pb = p[j] * vbias[j];
                if (CODES_PER_WORD >= DPL) {
                  for (int b = 0; b < DPL; b++) {
                    o[qr][b] = fma(ps, float((vword[j][0] >> (BITS * b)) & CODE_MASK), o[qr][b] + pb);
                  }
                } else {
                  for (int w = 0; w < WPL; w++) {
                    for (int b = 0; b < CODES_PER_WORD; b++) {
                      const int idx = w * CODES_PER_WORD + b;
                      o[qr][idx] = fma(ps, float((vword[j][w] >> (BITS * b)) & CODE_MASK), o[qr][idx] + pb);
                    }
                  }
                }
              }
            }
          }

          threadgroup float o_sh[NSG * QR * HEAD_DIM];
          threadgroup float m_sh[NSG * QR];
          threadgroup float l_sh[NSG * QR];
          for (int qr = 0; qr < QR; qr++) {
            for (int i = 0; i < DPL; i++) {
              o_sh[(sg * QR + qr) * HEAD_DIM + int(lane) * DPL + i] = o[qr][i];
            }
            if (lane == 0) { m_sh[sg * QR + qr] = m[qr]; l_sh[sg * QR + qr] = l[qr]; }
          }
          threadgroup_barrier(mem_flags::mem_threadgroup);
          const int tid = sg * 32 + int(lane);
          for (int idx = tid; idx < QR * HEAD_DIM; idx += NSG * 32) {
            const int qr = idx / HEAD_DIM;
            const int r = qr / Q_ROWS;
            const int qrow = qr % Q_ROWS;
            const int d = idx % HEAD_DIM;
            float gmax = NEG;
            for (int s = 0; s < NSG; s++) { gmax = max(gmax, m_sh[s * QR + qr]); }
            float acc = 0.0f;
            float denom = 0.0f;
            for (int s = 0; s < NSG; s++) {
              const float w = fast::exp2(m_sh[s * QR + qr] - gmax);
              acc += w * o_sh[(s * QR + qr) * HEAD_DIM + d];
              denom += w * l_sh[s * QR + qr];
            }
            const int slot = ((kv_head * R + r) * Q_ROWS + qrow) * blocks + block;
            partials[slot * HEAD_DIM + d] = acc;
            if (d == 0) { maxs[slot] = gmax; sums[slot] = denom; }
          }
          """,
        ensureRowContiguous: false)
    }
  }

  /// Pass one on the matrix units (`headDim == 128` or `headDim == 256`, `Q_ROWS == 1`, `BITS == 8`).
  /// One threadgroup per (key/value head, token block); each simdgroup walks 8-token tiles:
  /// dequantises the tile's codes into threadgroup memory, forms the 8x8 score tile with
  /// `simdgroup_multiply_accumulate` (query heads padded to 8 rows), runs the online softmax on it
  /// and accumulates `P x V` into `DC` (`D / 8`) output fragments.
  private static func firstPassMatrix(_ g: Geometry, _ dtype: DType) -> MLXFast.MLXFastKernel {
    cached("pass1-" + tag(g, dtype)) {
      MLXFast.metalKernel(
        name: "orvlet_int8_kv_decode_pass1_\(tag(g, dtype))_v1",
        inputNames: ["q", "kw", "ks", "kb", "vw", "vs", "vb", "tk", "tv", "tn"],
        outputNames: ["partials", "maxs", "sums"],
        source: constants(g, dtype) + """
          constexpr int D = HEAD_DIM;
          constexpr int DC = D / 8;
          constexpr int R = REPEATS;
          constexpr int LDS = D + 4;
          constexpr int EPL = D / 4;
          constexpr int WPL = EPL / 4;
          constexpr int GPL = EPL >= GROUP ? EPL / GROUP : 1;
          constexpr int EPG = EPL >= GROUP ? GROUP : EPL;
          constexpr int WPG = EPG / 4;
          // At D == 256, staging sits after the 8*D query rows during the token loop, and after
          // the loop `pool` is reused as `NSG * 8 * D` floats to reduce across simdgroups.
          // Keep threadgroup memory within the 32 KB limit for both D == 128 and D == 256.
          constexpr int STG_OFFSET = (8 * D + NSG * 8 * LDS <= 7168) ? (8 * D) : 0;
          constexpr int POOL = (STG_OFFSET + NSG * 8 * LDS) > (NSG * 8 * D) ? (STG_OFFSET + NSG * 8 * LDS) : (NSG * 8 * D);
          constexpr float NEG = -1.0e30f;
          const uint lane = thread_index_in_simdgroup;
          const int sg = thread_position_in_threadgroup.y;
          const int tid = sg * 32 + int(lane);
          const int kv_head = threadgroup_position_in_grid.x;
          const int block = threadgroup_position_in_grid.z;
          const int blocks = threadgroups_per_grid.z;
          const int tq = int(kw_shape[2]);
          const int total = tq + tn[0];
          const int chunk = (total + blocks - 1) / blocks;
          const int block_start = block * chunk;
          const int block_end = min(total, block_start + chunk);
          const int sub = (block_end - block_start + NSG - 1) / NSG;
          const int lo = min(block_end, block_start + sg * sub);
          const int hi = min(block_end, lo + sub);

          threadgroup float pool[POOL];
          threadgroup float ssm[NSG * 64];
          threadgroup float psm[NSG * 64];
          threadgroup float fac_sh[NSG * 8];
          threadgroup float m_sh[NSG * 8];
          threadgroup float l_sh[NSG * 8];
          threadgroup float cal_sh[64];

          for (int idx = tid; idx < 8 * D; idx += NSG * 32) {
            const int r = idx / D;
            pool[idx] = r < R ? q[(kv_head * R + r) * D + (idx % D)] : 0.0f;
          }
          if (tid < 64) { cal_sh[tid] = float(tid / 8); }
          threadgroup_barrier(mem_flags::mem_threadgroup);

          simdgroup_float8x8 cal;
          simdgroup_load(cal, cal_sh, 8);
          const int row0 = int(cal.thread_elements()[0]);
          const int row1 = int(cal.thread_elements()[1]);
          simdgroup_float8x8 qf[DC];
          for (int kc = 0; kc < DC; kc++) { simdgroup_load(qf[kc], pool + kc * 8, D); }
          if (STG_OFFSET == 0) {
            threadgroup_barrier(mem_flags::mem_threadgroup);
          }
          simdgroup_float8x8 acc[DC];
          for (int kc = 0; kc < DC; kc++) { acc[kc] = make_filled_simdgroup_matrix<float, 8, 8>(0.0f); }

          const long kw_h = long(kv_head) * kw_strides[1];
          const long ks_h = long(kv_head) * ks_strides[1];
          const long kb_h = long(kv_head) * kb_strides[1];
          const long vw_h = long(kv_head) * vw_strides[1];
          const long vs_h = long(kv_head) * vs_strides[1];
          const long vb_h = long(kv_head) * vb_strides[1];
          const long kw_t = kw_strides[2];
          const long ks_t = ks_strides[2];
          const long kb_t = kb_strides[2];
          const long vw_t = vw_strides[2];
          const long vs_t = vs_strides[2];
          const long vb_t = vb_strides[2];
          const long tk_h = long(kv_head) * tk_strides[1];
          const long tv_h = long(kv_head) * tv_strides[1];
          const long tk_t = tk_strides[2];
          const long tv_t = tv_strides[2];

          threadgroup float* stg = pool + STG_OFFSET + sg * 8 * LDS;
          const int jt = int(lane) >> 2;
          const int cl = int(lane) & 3;
          const int srow = int(lane) >> 2;
          const int scol = (int(lane) & 3) * 2;
          float m_run = NEG;
          float l_run = 0.0f;

          for (int tb = lo; tb < hi; tb += 8) {
            const int t = min(tb + jt, hi - 1);
            if (t >= tq) {
              const int tt = t - tq;
              threadgroup float* dst = stg + jt * LDS + cl * EPL;
              for (int e = 0; e < EPL; e++) { dst[e] = float(tk[tk_h + long(tt) * tk_t + cl * EPL + e]); }
            } else {
              for (int gi = 0; gi < GPL; gi++) {
                const int gidx = (cl * EPL + gi * EPG) / GROUP;
                const float sc = float(ks[ks_h + long(t) * ks_t + gidx]);
                const float bi = float(kb[kb_h + long(t) * kb_t + gidx]);
                const device uint4* wp = (const device uint4*)(kw + kw_h + long(t) * kw_t + cl * WPL + gi * WPG);
                threadgroup float4* dp = (threadgroup float4*)(stg + jt * LDS + cl * EPL + gi * EPG);
                for (int v = 0; v < WPG / 4; v++) {
                  const uint4 w = wp[v];
                  for (int e = 0; e < 4; e++) {
                    const uint x = w[e];
                    dp[v * 4 + e] = float4(float(x & 255u), float((x >> 8) & 255u), float((x >> 16) & 255u),
                      float(x >> 24)) * sc + bi;
                  }
                }
              }
            }
            simdgroup_barrier(mem_flags::mem_threadgroup);
            simdgroup_float8x8 sfrag = make_filled_simdgroup_matrix<float, 8, 8>(0.0f);
            for (int kc = 0; kc < DC; kc++) {
              simdgroup_float8x8 kt;
              simdgroup_load(kt, stg + kc * 8, LDS, ulong2(0, 0), true);
              simdgroup_multiply_accumulate(sfrag, qf[kc], kt, sfrag);
            }
            simdgroup_store(sfrag, ssm + sg * 64, 8);
            simdgroup_barrier(mem_flags::mem_threadgroup);
            {
              const float s0 = ssm[sg * 64 + srow * 8 + scol];
              const float s1 = ssm[sg * 64 + srow * 8 + scol + 1];
              const bool v0 = (tb + scol) < hi;
              const bool v1 = (tb + scol + 1) < hi;
              float lm = max(v0 ? s0 : NEG, v1 ? s1 : NEG);
              lm = max(lm, simd_shuffle_xor(lm, ushort(1)));
              lm = max(lm, simd_shuffle_xor(lm, ushort(2)));
              const float new_max = max(m_run, lm);
              const float factor = fast::exp2(m_run - new_max);
              const float p0 = v0 ? fast::exp2(s0 - new_max) : 0.0f;
              const float p1 = v1 ? fast::exp2(s1 - new_max) : 0.0f;
              float ls = p0 + p1;
              ls += simd_shuffle_xor(ls, ushort(1));
              ls += simd_shuffle_xor(ls, ushort(2));
              l_run = l_run * factor + ls;
              m_run = new_max;
              psm[sg * 64 + srow * 8 + scol] = p0;
              psm[sg * 64 + srow * 8 + scol + 1] = p1;
              if (cl == 0) { fac_sh[sg * 8 + srow] = factor; }
            }
            simdgroup_barrier(mem_flags::mem_threadgroup);
            if (t >= tq) {
              const int tt = t - tq;
              threadgroup float* dst = stg + jt * LDS + cl * EPL;
              for (int e = 0; e < EPL; e++) { dst[e] = float(tv[tv_h + long(tt) * tv_t + cl * EPL + e]); }
            } else {
              for (int gi = 0; gi < GPL; gi++) {
                const int gidx = (cl * EPL + gi * EPG) / GROUP;
                const float sc = float(vs[vs_h + long(t) * vs_t + gidx]);
                const float bi = float(vb[vb_h + long(t) * vb_t + gidx]);
                const device uint4* wp = (const device uint4*)(vw + vw_h + long(t) * vw_t + cl * WPL + gi * WPG);
                threadgroup float4* dp = (threadgroup float4*)(stg + jt * LDS + cl * EPL + gi * EPG);
                for (int v = 0; v < WPG / 4; v++) {
                  const uint4 w = wp[v];
                  for (int e = 0; e < 4; e++) {
                    const uint x = w[e];
                    dp[v * 4 + e] = float4(float(x & 255u), float((x >> 8) & 255u), float((x >> 16) & 255u),
                      float(x >> 24)) * sc + bi;
                  }
                }
              }
            }
            simdgroup_barrier(mem_flags::mem_threadgroup);
            simdgroup_float8x8 pfrag;
            simdgroup_load(pfrag, psm + sg * 64, 8);
            const float f0 = fac_sh[sg * 8 + row0];
            const float f1 = fac_sh[sg * 8 + row1];
            for (int kc = 0; kc < DC; kc++) {
              acc[kc].thread_elements()[0] *= f0;
              acc[kc].thread_elements()[1] *= f1;
              simdgroup_float8x8 vt;
              simdgroup_load(vt, stg + kc * 8, LDS);
              simdgroup_multiply_accumulate(acc[kc], pfrag, vt, acc[kc]);
            }
            simdgroup_barrier(mem_flags::mem_threadgroup);
          }

          if (cl == 0) { m_sh[sg * 8 + srow] = m_run; l_sh[sg * 8 + srow] = l_run; }
          threadgroup_barrier(mem_flags::mem_threadgroup);
          for (int kc = 0; kc < DC; kc++) { simdgroup_store(acc[kc], pool + (sg * 8) * D + kc * 8, D); }
          threadgroup_barrier(mem_flags::mem_threadgroup);
          for (int idx = tid; idx < R * D; idx += NSG * 32) {
            const int r = idx / D;
            const int d = idx % D;
            float gmax = NEG;
            for (int s = 0; s < NSG; s++) { gmax = max(gmax, m_sh[s * 8 + r]); }
            float num = 0.0f;
            float denom = 0.0f;
            for (int s = 0; s < NSG; s++) {
              const float w = fast::exp2(m_sh[s * 8 + r] - gmax);
              num += w * pool[(s * 8 + r) * D + d];
              denom += w * l_sh[s * 8 + r];
            }
            const int slot = (kv_head * R + r) * blocks + block;
            partials[slot * D + d] = num;
            if (d == 0) { maxs[slot] = gmax; sums[slot] = denom; }
          }
          """,
        header: "#include <metal_simdgroup_matrix>\n",
        ensureRowContiguous: false)
    }
  }

  /// Pass two. One threadgroup per (query head, query row), one thread per output element.
  private static func secondPass(_ g: Geometry, _ dtype: DType) -> MLXFast.MLXFastKernel {
    cached("pass2-" + tag(g, dtype)) {
      MLXFast.metalKernel(
        name: "orvlet_int8_kv_decode_pass2_\(tag(g, dtype))_v1",
        inputNames: ["partials", "maxs", "sums"], outputNames: ["out"],
        source: constants(g, dtype) + """
          const int head = threadgroup_position_in_grid.x;
          const int d = thread_position_in_threadgroup.x;
          const int blocks = int(maxs_shape[1]);
          float gmax = -1.0e30f;
          for (int b = 0; b < blocks; b++) { gmax = max(gmax, maxs[head * blocks + b]); }
          float acc = 0.0f;
          float denom = 0.0f;
          for (int b = 0; b < blocks; b++) {
            const float w = fast::exp2(maxs[head * blocks + b] - gmax);
            acc += w * partials[(head * blocks + b) * HEAD_DIM + d];
            denom += w * sums[head * blocks + b];
          }
          out[head * HEAD_DIM + d] = static_cast<S>(denom > 0.0f ? acc / denom : 0.0f);
          """,
        ensureRowContiguous: true)
    }
  }

  private static func emptyTail(_ heads: Int, _ headDim: Int, _ dtype: DType) -> MLXArray {
    MLXArray.zeros([1, heads, 1, headDim], dtype: dtype)
  }

  /// Attention of 1..4 query positions over the quantized cache, `[B, queryHeads, Q, headDim]`;
  /// nil when the shapes are outside the kernel's coverage.
  ///
  /// Single-token 8-bit decode (`Q == 1`, `bits == 8`, `tail == nil`, `matrix == true`) dispatches
  /// `orvlet_fused_int8_kv_gqa_decode_v2` (single-pass Flash-Decoding for `S < 4096`, split-K +
  /// parallel reduction for `S >= 4096`) with GQA shared-KV reads in registers.
  static func decode(
    queries: MLXArray, keys: (MLXArray, MLXArray, MLXArray?), values: (MLXArray, MLXArray, MLXArray?),
    scale: Float, group: Int, bits: Int = 8,
    blockTokens: Int? = nil, simdgroups: Int? = nil, tokensPerStep: Int = 4,
    matrix: Bool = true, tail: (keys: MLXArray, values: MLXArray, count: Int)? = nil,
    windowSize: Int? = nil, sinks: MLXArray? = nil, signedCodes: Bool = false
  ) -> MLXArray? {
    if matrix, bits == 8, queries.ndim == 4, queries.dim(2) == 1, tail == nil {
      let splitsOverride = blockTokens.map { bt -> Int in
        let total = keys.0.dim(2)
        let span = (windowSize != nil && windowSize! > 0 && total > windowSize!) ? windowSize! : total
        return max(1, min(256, (span + bt - 1) / bt))
      }
      if let v2 = decodeV2(
        queries: queries, keys: keys, values: values, scale: scale, group: group,
        signedCodes: signedCodes, windowSize: windowSize, sinks: sinks,
        tChunksOverride: simdgroups, numSplitsOverride: splitsOverride)
      {
        return v2
      }
    }
    guard queries.ndim == 4, queries.dim(0) == 1, (1...4).contains(queries.dim(2)),
      [4, 8].contains(bits), windowSize == nil, sinks == nil, !signedCodes,
      let kb = keys.2, values.2 != nil, keys.0.ndim == 4, values.0.ndim == 4,
      keys.0.dtype == .uint32, values.0.dtype == .uint32,
      keys.1.dtype == keys.2!.dtype, values.1.dtype == keys.1.dtype, values.2!.dtype == keys.1.dtype
    else { return nil }
    let headDim = queries.dim(3)
    let queryHeads = queries.dim(1)
    let queryRows = queries.dim(2)
    let kvHeads = keys.0.dim(1)
    let total = keys.0.dim(2)
    let codesPerWord = 32 / bits
    let dtype = keys.1.dtype
    let tuned = resolvedTuning(
      headDim: headDim, group: group, queryHeads: queryHeads, kvHeads: kvHeads, bits: bits,
      queryRows: queryRows, dtype: dtype,
      defaultBlockTokens: blockTokens ?? tokensPerBlock, defaultSimdgroups: simdgroups ?? 8)
    let resolvedBlockTokens = blockTokens ?? tuned.blockTokens
    let resolvedSimdgroups = simdgroups ?? tuned.simdgroups
    guard total >= queryRows, keys.0.dim(3) * codesPerWord == headDim, values.0.dim(3) * codesPerWord == headDim,
      values.0.dim(1) == kvHeads, values.0.dim(2) == total,
      keys.1.dim(3) * group == headDim, values.1.dim(3) * group == headDim,
      let found = geometry(
        headDim: headDim, group: group, queryHeads: queryHeads, kvHeads: kvHeads,
        simdgroups: resolvedSimdgroups, tokensPerStep: tokensPerStep, bits: bits, queryRows: queryRows)
    else { return nil }
    var g = found
    if matrix, bits == 8, queryRows == 1, [128, 256].contains(headDim), g.repeats <= 8 {
      g.matrix = true
      g.simdgroups = min(g.simdgroups, headDim == 256 ? 3 : 4)
    }
    if let tail {
      // Unquantized newest tokens read beside the cache (matrix kernel only).
      guard g.matrix, tail.keys.ndim == 4, tail.values.ndim == 4, tail.keys.dim(1) == kvHeads,
        tail.values.dim(1) == kvHeads, tail.keys.dim(3) == headDim, tail.values.dim(3) == headDim,
        tail.count >= 0, tail.count <= tail.keys.dim(2), tail.count <= tail.values.dim(2) else { return nil }
    }
    let tailCount = tail?.count ?? 0
    // Enough blocks to keep the GPU busy at short histories, resolvedBlockTokens tokens each at long ones.
    let span = total + tailCount
    let blocks = max(1, min(256, max((span + resolvedBlockTokens - 1) / resolvedBlockTokens, min(16, (span + 255) / 256))))
    let log2e: Float = 1.4426950408889634
    let totalQuerySlots = queryHeads * queryRows
    let q = (queries.asType(.float32) * (scale * log2e)).reshaped([totalQuerySlots, headDim])
    let first = (g.matrix
      ? firstPassMatrix(g, dtype)(
        [q, keys.0, keys.1, kb, values.0, values.1, values.2!,
         tail?.keys ?? emptyTail(kvHeads, headDim, dtype), tail?.values ?? emptyTail(kvHeads, headDim, dtype),
         MLXArray([Int32(tailCount)])],
        grid: (32 * kvHeads, g.simdgroups, blocks), threadGroup: (32, g.simdgroups, 1),
        outputShapes: [[totalQuerySlots, blocks, headDim], [totalQuerySlots, blocks], [totalQuerySlots, blocks]],
        outputDTypes: [.float32, .float32, .float32])
      : firstPass(g, dtype)(
      [q, keys.0, keys.1, kb, values.0, values.1, values.2!],
      grid: (32 * kvHeads, g.simdgroups, blocks), threadGroup: (32, g.simdgroups, 1),
      outputShapes: [[totalQuerySlots, blocks, headDim], [totalQuerySlots, blocks], [totalQuerySlots, blocks]],
      outputDTypes: [.float32, .float32, .float32]))
    let out = secondPass(g, dtype)(
      [first[0], first[1], first[2]], grid: (headDim * totalQuerySlots, 1, 1), threadGroup: (headDim, 1, 1),
      outputShapes: [[totalQuerySlots, headDim]], outputDTypes: [queries.dtype])
    return out[0].reshaped([1, queryHeads, queryRows, headDim])
  }
}

/// The 8-bit cache the engine builds in place of the pinned `QuantizedKVCache` for a load with
/// the fused decode kernel (row 2267). Stored bytes are exactly what `QuantizedKVCache` stores (it
/// owns one and delegates state, metadata, trimming and copying to it), so prompt reuse and group
/// accounting are unchanged. `QuantizedKVCache` is not `open`, so this wraps it.
///
/// Decode keeps the newest tokens (up to `tailCapacity`) unquantized in a small buffer that the
/// fused kernel reads beside the 8-bit history; when it fills, the whole block is quantized into the
/// pinned cache in one go. A decode step then costs the same two small slice updates as the
/// 16-bit cache instead of two quantizations and six slice updates per layer. Every other
/// operation first flushes the buffer, so what leaves the cache is always plain 8-bit state.
final class NativeFusedInt8KVCache: KVCacheAttentionProtocol, QuantizedKVCacheProtocol {
  static let tailCapacity = 64
  private let inner: QuantizedKVCache
  private var tailKeys: MLXArray?
  private var tailValues: MLXArray?
  private var tailCount = 0
  private var lastWindowSize: Int?
  /// Off only to measure the generic path in the same process.
  nonisolated(unsafe) static var fusedDecodeEnabled = true
  /// Opt-in (`ORVLET_ENGINE_INT8_KV_TAIL=1`): measured slower on Nanbeige4.3-33B at 67K (0.87x of
  /// 16-bit against 1.06x with per-token quantization), so it is off by default.
  nonisolated(unsafe) static var tailEnabled = ProcessInfo.processInfo.environment["ORVLET_ENGINE_INT8_KV_TAIL"] != nil
  /// Off only to measure the pinned prefill in the same process.
  nonisolated(unsafe) static var fusedPrefillEnabled = ProcessInfo.processInfo.environment["ORVLET_ENGINE_INT8_KV_PINNED_PREFILL"] == nil

  init(groupSize: Int, bits: Int = 8) {
    precondition(bits == 8)
    inner = QuantizedKVCache(groupSize: groupSize, bits: bits)
  }

  private init(adopting inner: QuantizedKVCache) {
    self.inner = inner
  }

  var offset: Int { inner.offset + tailCount }
  var maxSize: Int? { nil }
  var groupSize: Int { inner.groupSize }
  var bits: Int { inner.bits }
  var mode: QuantizationMode { inner.mode }

  func innerState() -> [MLXArray] {
    var arrays = inner.innerState()
    if tailCount > 0 { arrays.append(contentsOf: [tailKeys, tailValues].compactMap { $0 }) }
    return arrays
  }

  /// Quantizes the buffered tokens into the pinned cache.
  private func flushTail() {
    guard tailCount > 0, let keys = tailKeys, let values = tailValues else { return }
    _ = inner.updateQuantized(
      keys: keys[.ellipsis, ..<tailCount, 0...], values: values[.ellipsis, ..<tailCount, 0...])
    tailCount = 0
  }

  func updateQuantized(keys: MLXArray, values: MLXArray) -> (
    (MLXArray, MLXArray, MLXArray?), (MLXArray, MLXArray, MLXArray?)
  ) {
    flushTail()
    return inner.updateQuantized(keys: keys, values: values)
  }

  func getQuantizedState() -> ((MLXArray, MLXArray, MLXArray?), (MLXArray, MLXArray, MLXArray?))? {
    flushTail()
    return inner.getQuantizedState()
  }

  func update(keys: MLXArray, values: MLXArray) -> (MLXArray, MLXArray) {
    flushTail()
    let (quantizedKeys, quantizedValues) = inner.updateQuantized(keys: keys, values: values)
    let dequantizedKeys = dequantized(
      quantizedKeys.0, scales: quantizedKeys.1, biases: quantizedKeys.2,
      groupSize: inner.groupSize, bits: inner.bits, mode: inner.mode)
    let dequantizedValues = dequantized(
      quantizedValues.0, scales: quantizedValues.1, biases: quantizedValues.2,
      groupSize: inner.groupSize, bits: inner.bits, mode: inner.mode)
    return (dequantizedKeys.asType(keys.dtype), dequantizedValues.asType(values.dtype))
  }

  private static func acceptsCausalOrNoneMask(_ mask: MLXFast.ScaledDotProductAttentionMaskMode, queryRows: Int) -> Bool {
    switch mask {
    case .none: return queryRows == 1
    case .causal: return true
    default: return false
    }
  }

  func updateAndAttend(
    queries: MLXArray, keys: MLXArray, values: MLXArray, scale: Float,
    mask: MLXFast.ScaledDotProductAttentionMaskMode
  ) -> MLXArray {
    let windowSize = lastWindowSize
    lastWindowSize = nil
    if Self.fusedDecodeEnabled, Self.tailEnabled, queries.dim(2) == 1, keys.dim(2) == 1, keys.dim(0) == 1,
      windowSize == nil, case .none = mask, inner.offset > 0, let state = inner.getQuantizedState() {
      let capacity = Self.tailCapacity
      if tailKeys == nil || tailValues == nil || tailKeys!.dtype != keys.dtype
        || tailKeys!.dim(1) != keys.dim(1) || tailKeys!.dim(3) != keys.dim(3) || tailValues!.dim(3) != values.dim(3) {
        flushTail()
        tailKeys = MLXArray.zeros([1, keys.dim(1), capacity, keys.dim(3)], dtype: keys.dtype)
        tailValues = MLXArray.zeros([1, values.dim(1), capacity, values.dim(3)], dtype: values.dtype)
      }
      tailKeys![.ellipsis, tailCount ..< (tailCount + 1), 0...] = keys
      tailValues![.ellipsis, tailCount ..< (tailCount + 1), 0...] = values
      tailCount += 1
      if let fused = NativeFusedInt8KVAttention.decode(
        queries: queries, keys: state.0, values: state.1, scale: scale, group: inner.groupSize,
        tail: (tailKeys!, tailValues!, tailCount)) {
        if tailCount >= capacity { flushTail() }
        return fused
      }
      // The kernel does not cover this shape: the tail token is already buffered, so quantize it into
      // the pinned cache and attend over the whole cache the pinned way.
      flushTail()
      return pinnedAttention(queries: queries, scale: scale, mask: mask)
    }
    flushTail()
    let (quantizedKeys, quantizedValues) = inner.updateQuantized(keys: keys, values: values)
    let qRows = queries.dim(2)
    if Self.fusedDecodeEnabled, (1...4).contains(qRows), Self.acceptsCausalOrNoneMask(mask, queryRows: qRows),
      windowSize == nil || qRows == 1,
      let fused = NativeFusedInt8KVAttention.decode(
        queries: queries, keys: quantizedKeys, values: quantizedValues, scale: scale, group: inner.groupSize,
        bits: 8, windowSize: windowSize) {
      return fused
    }
    if Self.fusedPrefillEnabled, queries.dim(2) > 1, let kb = quantizedKeys.2, let vb = quantizedValues.2 {
      // A prefill chunk or verification pass outside 1...4: dequantize this layer's history once and run MLX's
      // fused attention, instead of the pinned path that materialises a chunk-by-history score
      // matrix and runs two quantized matmuls over it.
      let dequantizedKeys = dequantized(
        quantizedKeys.0, scales: quantizedKeys.1, biases: kb, groupSize: inner.groupSize, bits: inner.bits,
        mode: inner.mode)
      let dequantizedValues = dequantized(
        quantizedValues.0, scales: quantizedValues.1, biases: vb, groupSize: inner.groupSize, bits: inner.bits,
        mode: inner.mode)
      return MLXFast.scaledDotProductAttention(
        queries: queries, keys: dequantizedKeys.asType(queries.dtype), values: dequantizedValues.asType(queries.dtype),
        scale: scale, mask: mask)
    }
    return quantizedScaledDotProductAttention(
      queries: queries, quantizedKeys: quantizedKeys, quantizedValues: quantizedValues, scale: scale,
      mask: mask, groupSize: inner.groupSize, bits: inner.bits, mode: inner.mode)
  }

  /// Attention over the pinned cache as it stands (after the tail was flushed into it).
  private func pinnedAttention(
    queries: MLXArray, scale: Float, mask: MLXFast.ScaledDotProductAttentionMaskMode
  ) -> MLXArray {
    guard let state = inner.getQuantizedState() else {
      return MLXArray.zeros(queries.shape, dtype: queries.dtype)
    }
    return quantizedScaledDotProductAttention(
      queries: queries, quantizedKeys: state.0, quantizedValues: state.1, scale: scale, mask: mask,
      groupSize: inner.groupSize, bits: inner.bits, mode: inner.mode)
  }

  var state: [MLXArray] {
    get {
      flushTail()
      return inner.state
    }
    set {
      tailCount = 0
      inner.state = newValue
    }
  }

  var metaState: [String] {
    get {
      flushTail()
      return inner.metaState
    }
    set {
      tailCount = 0
      inner.metaState = newValue
    }
  }

  var isTrimmable: Bool { inner.isTrimmable }

  @discardableResult
  func trim(_ n: Int) -> Int {
    flushTail()
    return inner.trim(n)
  }

  func makeMask(n: Int, windowSize: Int?, returnArray: Bool) -> MLXFast.ScaledDotProductAttentionMaskMode {
    lastWindowSize = (n == 1) ? windowSize : nil
    if n == 1 { return .none }
    if returnArray || (windowSize != nil && n > windowSize!) {
      return .array(createCausalMask(n: n, offset: offset, windowSize: windowSize))
    }
    return .causal
  }

  func copy() -> any KVCache {
    flushTail()
    return NativeFusedInt8KVCache(adopting: inner.copy() as! QuantizedKVCache)
  }
}

/// Fused 4-bit KV cache wrapper that unpacks 4-bit nibbles (8 values per `uint32` word) inside
/// `NativeFusedInt8KVAttention` for single-token decode and small multi-query (`Q = 1..4`) verify,
/// with clean fallback to `quantizedScaledDotProductAttention` for unsupported shapes.
final class NativeFusedInt4KVCache: KVCacheAttentionProtocol, QuantizedKVCacheProtocol {
  private let inner: QuantizedKVCache
  nonisolated(unsafe) static var fusedDecodeEnabled = true
  nonisolated(unsafe) static var fusedPrefillEnabled =
    ProcessInfo.processInfo.environment["ORVLET_ENGINE_INT4_KV_PINNED_PREFILL"] == nil

  init(groupSize: Int, bits: Int = 4) {
    precondition(bits == 4)
    inner = QuantizedKVCache(groupSize: groupSize, bits: bits)
  }

  private init(adopting inner: QuantizedKVCache) {
    self.inner = inner
  }

  var offset: Int { inner.offset }
  var maxSize: Int? { nil }
  var groupSize: Int { inner.groupSize }
  var bits: Int { inner.bits }
  var mode: QuantizationMode { inner.mode }

  func innerState() -> [MLXArray] { inner.innerState() }

  func updateQuantized(keys: MLXArray, values: MLXArray) -> (
    (MLXArray, MLXArray, MLXArray?), (MLXArray, MLXArray, MLXArray?)
  ) {
    inner.updateQuantized(keys: keys, values: values)
  }

  func getQuantizedState() -> ((MLXArray, MLXArray, MLXArray?), (MLXArray, MLXArray, MLXArray?))? {
    inner.getQuantizedState()
  }

  func update(keys: MLXArray, values: MLXArray) -> (MLXArray, MLXArray) {
    let (quantizedKeys, quantizedValues) = inner.updateQuantized(keys: keys, values: values)
    let dequantizedKeys = dequantized(
      quantizedKeys.0, scales: quantizedKeys.1, biases: quantizedKeys.2,
      groupSize: inner.groupSize, bits: inner.bits, mode: inner.mode)
    let dequantizedValues = dequantized(
      quantizedValues.0, scales: quantizedValues.1, biases: quantizedValues.2,
      groupSize: inner.groupSize, bits: inner.bits, mode: inner.mode)
    return (dequantizedKeys.asType(keys.dtype), dequantizedValues.asType(values.dtype))
  }

  func updateAndAttend(
    queries: MLXArray, keys: MLXArray, values: MLXArray, scale: Float,
    mask: MLXFast.ScaledDotProductAttentionMaskMode
  ) -> MLXArray {
    let (quantizedKeys, quantizedValues) = inner.updateQuantized(keys: keys, values: values)
    let qRows = queries.dim(2)
    let isCausalOrNone: Bool = {
      switch mask {
      case .none: return qRows == 1
      case .causal: return true
      default: return false
      }
    }()
    if Self.fusedDecodeEnabled, (1...4).contains(qRows), isCausalOrNone,
      let fused = NativeFusedInt8KVAttention.decode(
        queries: queries, keys: quantizedKeys, values: quantizedValues, scale: scale, group: inner.groupSize,
        bits: 4)
    {
      return fused
    }
    if Self.fusedPrefillEnabled, qRows > 1, let kb = quantizedKeys.2, let vb = quantizedValues.2 {
      let dequantizedKeys = dequantized(
        quantizedKeys.0, scales: quantizedKeys.1, biases: kb, groupSize: inner.groupSize, bits: inner.bits,
        mode: inner.mode)
      let dequantizedValues = dequantized(
        quantizedValues.0, scales: quantizedValues.1, biases: vb, groupSize: inner.groupSize, bits: inner.bits,
        mode: inner.mode)
      return MLXFast.scaledDotProductAttention(
        queries: queries, keys: dequantizedKeys.asType(queries.dtype), values: dequantizedValues.asType(queries.dtype),
        scale: scale, mask: mask)
    }
    return quantizedScaledDotProductAttention(
      queries: queries, quantizedKeys: quantizedKeys, quantizedValues: quantizedValues, scale: scale,
      mask: mask, groupSize: inner.groupSize, bits: inner.bits, mode: inner.mode)
  }

  var state: [MLXArray] {
    get { inner.state }
    set { inner.state = newValue }
  }

  var metaState: [String] {
    get { inner.metaState }
    set { inner.metaState = newValue }
  }

  var isTrimmable: Bool { inner.isTrimmable }

  @discardableResult
  func trim(_ n: Int) -> Int { inner.trim(n) }

  func makeMask(n: Int, windowSize: Int?, returnArray: Bool) -> MLXFast.ScaledDotProductAttentionMaskMode {
    if n == 1 { return .none }
    if returnArray || (windowSize != nil && n > windowSize!) {
      return .array(createCausalMask(n: n, offset: offset, windowSize: windowSize))
    }
    return .causal
  }

  func copy() -> any KVCache {
    NativeFusedInt4KVCache(adopting: inner.copy() as! QuantizedKVCache)
  }
}
