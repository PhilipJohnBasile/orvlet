// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Fused asymmetric quantized-KV FlashDecoding Metal kernel (specs/asymmetric-kv-and-snapmla.md,
// ledger row #3270). Supports any combination of key precision (FP16/BF16, affine Int8, affine
// Int4) and value precision (FP16/BF16, affine Int8, affine Int4, TurboQuant 4-bit, TurboQuant
// 3-bit) for single-token decode without materializing dequantized history in device memory.
//
// Key optimizations:
// - `threadgroup` codebook caching for TurboQuant 3/4-bit (zero per-thread register spill)
// - Register-aware head tiling (`hpt=3` for D=256 so repeats=6 splits cleanly across 2 simdgroups sharing L1; `hpt=4` for D<=128)
// - 2-token unrolled inner loop for D<=128 (higher memory-level parallelism without spilling D=256)
// - Single post-reduction `[B, Q_HEADS, 1, D] @ R^T` inverse rotation for TurboQuant values
// - Single-dispatch Metal `tailMergeKernel` merging a 32-token unquantized FP16/BF16 tail via exact base-2 LSE

import Foundation
import MLX
import MLXLMCommon

enum NativeFusedAsymmetricKVAttention {
  enum KeyMode: Int, Hashable {
    case raw16 = 0
    case affine8 = 1
    case affine4 = 2
  }

  enum ValueMode: Int, Hashable {
    case raw16 = 0
    case affine8 = 1
    case affine4 = 2
    case turboQuant4 = 3
    case turboQuant3 = 4
  }

  struct Geometry: Hashable {
    let headDim: Int
    let group: Int
    let repeats: Int
    let tChunks: Int
    let hpt: Int
    let headChunks: Int
    let splitK: Bool
    let emitLSE: Bool
    let keyMode: KeyMode
    let valueMode: ValueMode
    let qDType: DType
    let kvDType: DType
    var nsg: Int { headChunks * tChunks }
  }

  static let splitKThreshold = 1024
  static let blockN = 64

  private static let lock = NSLock()
  nonisolated(unsafe) private static var kernels: [String: MLXFast.MLXFastKernel] = [:]
  nonisolated(unsafe) private static var scalarFloatArrays: [UInt32: MLXArray] = [:]
  nonisolated(unsafe) private static var windowArrays: [Int: MLXArray] = [:]
  nonisolated(unsafe) private static var tailCountArrays: [Int: MLXArray] = [:]
  nonisolated(unsafe) private static var zeroWindow = MLXArray([Int32(0)])
  nonisolated(unsafe) private static var dummyFloat = MLXArray([Float(0)])
  nonisolated(unsafe) private static var dummyHalf = MLXArray.zeros([1, 1, 1, 1], dtype: .float16)
  nonisolated(unsafe) private static var dummyBF16 = MLXArray.zeros([1, 1, 1, 1], dtype: .bfloat16)
  nonisolated(unsafe) private static var dummyF32 = MLXArray.zeros([1, 1, 1, 1], dtype: .float32)

  private static func cached(_ key: String, _ make: () -> MLXFast.MLXFastKernel) -> MLXFast.MLXFastKernel {
    lock.withLock {
      if let existing = kernels[key] { return existing }
      let created = make()
      kernels[key] = created
      return created
    }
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

  private static func cachedTailCountScalar(_ count: Int) -> MLXArray {
    lock.withLock {
      if let arr = tailCountArrays[count] { return arr }
      if tailCountArrays.count >= 128 { tailCountArrays.removeAll(keepingCapacity: true) }
      let arr = MLXArray([Int32(count)])
      tailCountArrays[count] = arr
      return arr
    }
  }

  private static func dummyArray(for dtype: DType) -> MLXArray {
    switch dtype {
    case .float16: dummyHalf
    case .bfloat16: dummyBF16
    default: dummyF32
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

  private static func tag(_ g: Geometry) -> String {
    "v2_d\(g.headDim)_g\(g.group)_r\(g.repeats)_tc\(g.tChunks)_hpt\(g.hpt)_sk\(g.splitK ? 1 : 0)_lse\(g.emitLSE ? 1 : 0)_km\(g.keyMode.rawValue)_vm\(g.valueMode.rawValue)_\(dtypeTag(g.qDType))_\(dtypeTag(g.kvDType))"
  }

  private static func tokenBody(g: Geometry, tVar: String) -> String {
    let loadKey: String
    switch g.keyMode {
    case .raw16:
      loadKey = """
        const long k_row = k0_bh + long(\(tVar)) * k0_t + long(elem_off) * k0_d;
        float kc[DPL];
        for (int i = 0; i < DPL; i++) { kc[i] = float(k0[k_row + long(i) * k0_d]); }
        """
    case .affine8:
      loadKey = """
        const long k_row = k0_bh + long(\(tVar)) * k0_t;
        float kc[DPL];
        if (DPL < 4) {
          const uint w0 = k0[k_row + long(k_word_idx8) * k0_d] >> k_shift8;
          for (int b = 0; b < DPL; b++) { kc[b] = float((w0 >> (8 * b)) & 0xFFu); }
        } else if (KWPL8 == 2 && k0_d == 1 && (((k_row + k_word_idx8) & 1) == 0)) {
          const uint2 w01 = *reinterpret_cast<const device uint2*>(k0 + k_row + k_word_idx8);
          kc[0] = float(w01.x & 0xFFu);
          kc[1] = float((w01.x >> 8) & 0xFFu);
          kc[2] = float((w01.x >> 16) & 0xFFu);
          kc[3] = float((w01.x >> 24) & 0xFFu);
          kc[4] = float(w01.y & 0xFFu);
          kc[5] = float((w01.y >> 8) & 0xFFu);
          kc[6] = float((w01.y >> 16) & 0xFFu);
          kc[7] = float((w01.y >> 24) & 0xFFu);
        } else {
          for (int w = 0; w < KWPL8; w++) {
            const uint x = k0[k_row + long(k_word_idx8 + w) * k0_d];
            kc[w * 4 + 0] = float(x & 0xFFu);
            kc[w * 4 + 1] = float((x >> 8) & 0xFFu);
            kc[w * 4 + 2] = float((x >> 16) & 0xFFu);
            kc[w * 4 + 3] = float((x >> 24) & 0xFFu);
          }
        }
        const float ksc = float(k1[k1_bh + long(\(tVar)) * k1_t + gs_off_k1]);
        const float kbi = float(k2[k2_bh + long(\(tVar)) * k2_t + gs_off_k2]);
        """
    case .affine4:
      loadKey = """
        const long k_row = k0_bh + long(\(tVar)) * k0_t;
        const uint kw = k0[k_row + long(k_word_idx4) * k0_d] >> k_shift4;
        float kc[DPL];
        for (int i = 0; i < DPL; i++) { kc[i] = float((kw >> (4 * i)) & 0xFu); }
        const float ksc = float(k1[k1_bh + long(\(tVar)) * k1_t + gs_off_k1]);
        const float kbi = float(k2[k2_bh + long(\(tVar)) * k2_t + gs_off_k2]);
        """
    }

    let loadValue: String
    switch g.valueMode {
    case .raw16:
      loadValue = """
        const long v_row = v0_bh + long(\(tVar)) * v0_t + long(elem_off) * v0_d;
        float vc[DPL];
        for (int i = 0; i < DPL; i++) { vc[i] = float(v0[v_row + long(i) * v0_d]); }
        const float vsc = 1.0f;
        """
    case .affine8:
      loadValue = """
        const long v_row = v0_bh + long(\(tVar)) * v0_t;
        float vc[DPL];
        if (DPL < 4) {
          const uint w0 = v0[v_row + long(v_word_idx8) * v0_d] >> v_shift8;
          for (int b = 0; b < DPL; b++) { vc[b] = float((w0 >> (8 * b)) & 0xFFu); }
        } else if (VWPL8 == 2 && v0_d == 1 && (((v_row + v_word_idx8) & 1) == 0)) {
          const uint2 w01 = *reinterpret_cast<const device uint2*>(v0 + v_row + v_word_idx8);
          vc[0] = float(w01.x & 0xFFu);
          vc[1] = float((w01.x >> 8) & 0xFFu);
          vc[2] = float((w01.x >> 16) & 0xFFu);
          vc[3] = float((w01.x >> 24) & 0xFFu);
          vc[4] = float(w01.y & 0xFFu);
          vc[5] = float((w01.y >> 8) & 0xFFu);
          vc[6] = float((w01.y >> 16) & 0xFFu);
          vc[7] = float((w01.y >> 24) & 0xFFu);
        } else {
          for (int w = 0; w < VWPL8; w++) {
            const uint x = v0[v_row + long(v_word_idx8 + w) * v0_d];
            vc[w * 4 + 0] = float(x & 0xFFu);
            vc[w * 4 + 1] = float((x >> 8) & 0xFFu);
            vc[w * 4 + 2] = float((x >> 16) & 0xFFu);
            vc[w * 4 + 3] = float((x >> 24) & 0xFFu);
          }
        }
        const float vsc = float(v1[v1_bh + long(\(tVar)) * v1_t + gs_off_v1]);
        const float vbi = float(v2[v2_bh + long(\(tVar)) * v2_t + gs_off_v2]);
        """
    case .affine4:
      loadValue = """
        const long v_row = v0_bh + long(\(tVar)) * v0_t;
        const uint vw = v0[v_row + long(v_word_idx4) * v0_d] >> v_shift4;
        float vc[DPL];
        for (int i = 0; i < DPL; i++) { vc[i] = float((vw >> (4 * i)) & 0xFu); }
        const float vsc = float(v1[v1_bh + long(\(tVar)) * v1_t + gs_off_v1]);
        const float vbi = float(v2[v2_bh + long(\(tVar)) * v2_t + gs_off_v2]);
        """
    case .turboQuant4:
      loadValue = """
        const long v_row = v0_bh + long(\(tVar)) * v0_t;
        float vc[DPL];
        if (VBPL4 == 4 && v0_d == 1 && (((v_row + v_byte_off4) & 3) == 0)) {
          const uint packed4 = *reinterpret_cast<const device uint*>(v0 + v_row + v_byte_off4);
          for (int i = 0; i < 8; i++) {
            vc[i] = cb[(packed4 >> (4 * i)) & 0x0Fu];
          }
        } else if (VBPL4 == 2 && v0_d == 1 && (((v_row + v_byte_off4) & 1) == 0)) {
          const uint packed2 = uint(*reinterpret_cast<const device ushort*>(v0 + v_row + v_byte_off4));
          for (int i = 0; i < 4; i++) {
            vc[i] = cb[(packed2 >> (4 * i)) & 0x0Fu];
          }
        } else {
          for (int j = 0; j < VBPL4; j++) {
            const uint byte_val = uint(v0[v_row + long(v_byte_off4 + j) * v0_d]);
            vc[2 * j] = cb[byte_val & 0x0Fu];
            vc[2 * j + 1] = cb[(byte_val >> 4) & 0x0Fu];
          }
        }
        const float vsc = float(v1[v1_bh + long(\(tVar)) * v1_t]);
        """
    case .turboQuant3:
      loadValue = """
        const long v_row = v0_bh + long(\(tVar)) * v0_t;
        const uint b0 = uint(v0[v_row + long(v_byte_off3) * v0_d]);
        const uint b1 = uint(v0[v_row + long(v_byte_off3 + 1) * v0_d]);
        const uint b2 = uint(v0[v_row + long(v_byte_off3 + 2) * v0_d]);
        const uint pack = b0 | (b1 << 8) | (b2 << 16);
        float vc[DPL];
        for (int i = 0; i < DPL; i++) {
          vc[i] = cb[(pack >> (3 * (v_in_grp3 + i))) & 0x7u];
        }
        const float vsc = float(v1[v1_bh + long(\(tVar)) * v1_t]);
        """
    }

    let scoreLine = g.keyMode == .raw16
      ? "const float score = simd_sum(dot);"
      : "const float score = simd_sum(fma(ksc, dot, kbi * qsum[r]));"
    let vHasBias = g.valueMode == .affine8 || g.valueMode == .affine4
    let biasFold = vHasBias ? "vb_acc[r] = fma(vb_acc[r], factor, p * vbi);" : ""

    return """
      {
        \(loadKey)
        \(loadValue)
        for (int r = 0; r < h_count; r++) {
          float dot = 0.0f;
          for (int i = 0; i < DPL; i++) { dot = fma(qv[r][i], kc[i], dot); }
          \(scoreLine)
          const float new_max = max(m[r], score);
          const float factor = fast::exp2(m[r] - new_max);
          const float p = fast::exp2(score - new_max);
          l[r] = fma(l[r], factor, p);
          m[r] = new_max;
          \(biasFold)
          const float ps = p * vsc;
          for (int i = 0; i < DPL; i++) {
            o[r][i] = fma(o[r][i], factor, ps * vc[i]);
          }
        }
      }
      """
  }

  private static func decodeKernel(_ g: Geometry) -> MLXFast.MLXFastKernel {
    let kTag = tag(g)
    return cached("asym-dec-" + kTag) {
      let dpl = g.headDim / 32
      let kwpl8 = max(1, dpl / 4)
      let vwpl8 = max(1, dpl / 4)
      let vBpl4 = dpl / 2
      let shEntries = g.tChunks > 1 ? (g.nsg * g.hpt * g.headDim) : 1
      let shHeadEntries = g.tChunks > 1 ? (g.nsg * g.hpt) : 1
      let outNames = g.splitK ? ["partials", "maxs", "sums"] : (g.emitLSE ? ["out", "lse"] : ["out"])
      let isTQ = g.valueMode == .turboQuant4 || g.valueMode == .turboQuant3
      let vHasBias = g.valueMode == .affine8 || g.valueMode == .affine4

      let lseWriteT1 = g.emitLSE
        ? "if (lane == 0) { lse[q_slot] = (l[r] > 0.0f) ? (m[r] + log2(l[r])) : NEG; }"
        : ""
      let lseWriteTN = g.emitLSE
        ? "if (lane == 0) { lse[q_slot] = (denom > 0.0f) ? (gmax + log2(denom)) : NEG; }"
        : ""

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
          out[out_base + i] = static_cast<OUT_T>(o[r][i] * inv);
        }
        \(lseWriteT1)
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
          out[out_base + i] = static_cast<OUT_T>(acc[i] * inv);
        }
        \(lseWriteTN)
        """

      let cbDecl: String
      if g.valueMode == .turboQuant4 {
        cbDecl = """
          threadgroup float cb[16];
          if (sg == 0 && lane < 16) { cb[lane] = v_cb[lane]; }
          threadgroup_barrier(mem_flags::mem_threadgroup);
          """
      } else if g.valueMode == .turboQuant3 {
        cbDecl = """
          threadgroup float cb[8];
          if (sg == 0 && lane < 8) { cb[lane] = v_cb[lane]; }
          threadgroup_barrier(mem_flags::mem_threadgroup);
          """
      } else {
        cbDecl = ""
      }

      let outType = (isTQ || g.emitLSE) ? "float" : typeName(g.qDType)
      let biasAddLoop = vHasBias
        ? "for (int r = 0; r < h_count; r++) { const float bt = vb_acc[r]; for (int i = 0; i < DPL; i++) { o[r][i] += bt; } }"
        : ""

      let bodyT0 = tokenBody(g: g, tVar: "t")
      let innerLoop: String
      if g.headDim <= 128 {
        let bodyT1 = tokenBody(g: g, tVar: "(t + 1)")
        innerLoop = """
          int t = t0;
          for (; t + 1 < t_end; t += 2) {
            \(bodyT0)
            \(bodyT1)
          }
          for (; t < t_end; t++) {
            \(bodyT0)
          }
          """
      } else {
        innerLoop = """
          for (int t = t0; t < t_end; t++) {
            \(bodyT0)
          }
          """
      }

      return MLXFast.metalKernel(
        name: "orvlet_fused_asym_kv_decode_\(kTag)",
        inputNames: ["q", "k0", "k1", "k2", "v0", "v1", "v2", "v_cb", "scale_log2e", "window_buf"],
        outputNames: outNames,
        source: """
          #pragma METAL fp math_mode(fast)
          typedef \(typeName(g.qDType)) Q_T;
          typedef \(outType) OUT_T;
          constexpr int HEAD_DIM = \(g.headDim);
          constexpr int GROUP = \(g.group);
          constexpr int REPEATS = \(g.repeats);
          constexpr int HPT = \(g.hpt);
          constexpr int HEAD_CHUNKS = \(g.headChunks);
          constexpr int T_CHUNKS = \(g.tChunks);
          constexpr int NSG = \(g.nsg);
          constexpr int DPL = \(dpl);
          constexpr int KWPL8 = \(kwpl8);
          constexpr int VWPL8 = \(vwpl8);
          constexpr int VBPL4 = \(vBpl4);
          constexpr int BLOCK_N = \(blockN);
          constexpr float NEG = -1.0e30f;

          const uint lane = thread_index_in_simdgroup;
          const int sg = int(thread_position_in_threadgroup.y);
          const int Q_LEN = int(q_shape[2]);
          const int bh_kv_q = int(threadgroup_position_in_grid.x);
          const int bh_kv = bh_kv_q / Q_LEN;
          const int q_row = bh_kv_q % Q_LEN;
          const int KV_HEADS = int(k0_shape[1]);
          const int Q_HEADS = int(q_shape[1]);
          const int batch = bh_kv / KV_HEADS;
          const int kv_head = bh_kv % KV_HEADS;
          const int split_idx = int(threadgroup_position_in_grid.z);
          const int num_splits = int(threadgroups_per_grid.z);

          \(cbDecl)

          const int hc = sg % HEAD_CHUNKS;
          const int t_chunk = sg / HEAD_CHUNKS;
          const int h0 = hc * HPT;
          const int h_count = min(HPT, REPEATS - h0);

          const int total = int(k0_shape[2]);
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
          const int k_word_idx8 = elem_off / 4;
          const int k_shift8 = (elem_off % 4) * 8;
          const int k_word_idx4 = elem_off / 8;
          const int k_shift4 = (elem_off % 8) * 4;
          const int v_word_idx8 = elem_off / 4;
          const int v_shift8 = (elem_off % 4) * 8;
          const int v_word_idx4 = elem_off / 8;
          const int v_shift4 = (elem_off % 8) * 4;
          const int v_byte_off4 = elem_off / 2;
          const int v_byte_off3 = (elem_off / 8) * 3;
          const int v_in_grp3 = elem_off % 8;
          const float sc_log2 = scale_log2e[0];

          const long q_b_str = q_strides[0];
          const long q_h_str = q_strides[1];
          const long q_r_str = q_strides[2];
          const long q_d_str = q_strides[3];

          float qv[HPT][DPL];
          float qsum[HPT];
          for (int r = 0; r < h_count; r++) {
            const int qh = kv_head * REPEATS + h0 + r;
            const long q_base = long(batch) * q_b_str + long(qh) * q_h_str + long(q_row) * q_r_str + long(elem_off) * q_d_str;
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
          for (int r = 0; r < h_count; r++) {
            m[r] = NEG;
            l[r] = 0.0f;
            vb_acc[r] = 0.0f;
            for (int i = 0; i < DPL; i++) { o[r][i] = 0.0f; }
          }

          const long k0_bh = long(batch) * k0_strides[0] + long(kv_head) * k0_strides[1];
          const long k0_t = k0_strides[2];
          const long k0_d = k0_strides[3];
          const long k1_bh = long(batch) * k1_strides[0] + long(kv_head) * k1_strides[1];
          const long k1_t = k1_strides[2];
          const long gs_off_k1 = long(gidx) * k1_strides[3];
          const long k2_bh = long(batch) * k2_strides[0] + long(kv_head) * k2_strides[1];
          const long k2_t = k2_strides[2];
          const long gs_off_k2 = long(gidx) * k2_strides[3];

          const long v0_bh = long(batch) * v0_strides[0] + long(kv_head) * v0_strides[1];
          const long v0_t = v0_strides[2];
          const long v0_d = v0_strides[3];
          const long v1_bh = long(batch) * v1_strides[0] + long(kv_head) * v1_strides[1];
          const long v1_t = v1_strides[2];
          const long gs_off_v1 = long(gidx) * v1_strides[3];
          const long v2_bh = long(batch) * v2_strides[0] + long(kv_head) * v2_strides[1];
          const long v2_t = v2_strides[2];
          const long gs_off_v2 = long(gidx) * v2_strides[3];

          for (int t0 = lo; t0 < hi; t0 += BLOCK_N) {
            const int t_end = min(hi, t0 + BLOCK_N);
            \(innerLoop)
          }

          \(biasAddLoop)

          if (T_CHUNKS == 1) {
            for (int r = 0; r < h_count; r++) {
              const int q_slot = (batch * Q_HEADS + kv_head * REPEATS + h0 + r) * Q_LEN + q_row;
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
              const int q_slot = (batch * Q_HEADS + kv_head * REPEATS + h0 + r) * Q_LEN + q_row;
              \(reduceWriteTN)
            }
          }
          """,
        ensureRowContiguous: false)
    }
  }

  private static func reduceKernel(
    headDim: Int, outDType: DType, emitLSE: Bool, simdgroups: Int = 8
  ) -> MLXFast.MLXFastKernel {
    let key = "asym-red-v2-d\(headDim)-s\(simdgroups)-lse\(emitLSE ? 1 : 0)-\(dtypeTag(outDType))"
    return cached(key) {
      let dpl = headDim / 32
      let outNames = emitLSE ? ["out", "lse"] : ["out"]
      let lseWrite = emitLSE
        ? "if (lane == 0) { lse[q_slot] = (total_denom > 0.0f) ? (gmax + log2(total_denom)) : NEG; }"
        : ""
      return MLXFast.metalKernel(
        name: "orvlet_fused_asym_kv_reduce_v2_d\(headDim)_s\(simdgroups)_lse\(emitLSE ? 1 : 0)_\(dtypeTag(outDType))",
        inputNames: ["partials", "maxs", "sums"],
        outputNames: outNames,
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
              float total_o = 0.0f;
              for (int s = 0; s < R_SG; s++) { total_o += red_o[s * HEAD_DIM + elem_off + i]; }
              out[out_base + i] = static_cast<OUT_T>(total_o * inv);
            }
            \(lseWrite)
          }
          """,
        ensureRowContiguous: false)
    }
  }

  /// Single-dispatch Metal kernel that computes exact attention over the small unquantized
  /// FP16/BF16 tail (`<= 32` tokens) and merges it with `(out_hist, lse_hist)` in base-2 LSE space.
  private static func tailMergeKernel(headDim: Int, qDType: DType) -> MLXFast.MLXFastKernel {
    let key = "asym-tail-v3-d\(headDim)-\(dtypeTag(qDType))"
    return cached(key) {
      let dpl = headDim / 32
      return MLXFast.metalKernel(
        name: "orvlet_fused_asym_kv_tail_merge_v3_d\(headDim)_\(dtypeTag(qDType))",
        inputNames: ["q", "tk", "tv", "out_hist", "lse_hist", "scale_log2e", "tail_count_buf"],
        outputNames: ["out"],
        source: """
          #pragma METAL fp math_mode(fast)
          typedef \(typeName(qDType)) OUT_T;
          constexpr int HEAD_DIM = \(headDim);
          constexpr int DPL = \(dpl);
          constexpr float NEG = -1.0e30f;

          const int q_slot = int(threadgroup_position_in_grid.x);
          const uint lane = thread_index_in_simdgroup;
          const int Q_HEADS = int(q_shape[1]);
          const int Q_LEN = int(q_shape[2]);
          const int KV_HEADS = int(tk_shape[1]);
          const int REPEATS = Q_HEADS / KV_HEADS;
          const int q_row = q_slot % Q_LEN;
          const int bh_q = q_slot / Q_LEN;
          const int batch = bh_q / Q_HEADS;
          const int qh = bh_q % Q_HEADS;
          const int kv_head = qh / REPEATS;
          const int elem_off = int(lane) * DPL;
          const float sc_log2 = scale_log2e[0];
          const int t_count = tail_count_buf[0];
          const int row_t_count = (t_count - Q_LEN) + q_row + 1;

          const long q_base = long(batch) * q_strides[0] + long(qh) * q_strides[1] + long(q_row) * q_strides[2] + long(elem_off) * q_strides[3];
          float qv[DPL];
          for (int i = 0; i < DPL; i++) {
            qv[i] = float(q[q_base + long(i) * q_strides[3]]) * sc_log2;
          }

          const long tk_bh = long(batch) * tk_strides[0] + long(kv_head) * tk_strides[1];
          const long tk_t = tk_strides[2];
          const long tk_d = tk_strides[3];
          const long tv_bh = long(batch) * tv_strides[0] + long(kv_head) * tv_strides[1];
          const long tv_t = tv_strides[2];
          const long tv_d = tv_strides[3];

          float m = NEG;
          float l = 0.0f;
          float o[DPL];
          for (int i = 0; i < DPL; i++) { o[i] = 0.0f; }

          for (int t = 0; t < row_t_count; t++) {
            float dot = 0.0f;
            const long k_row = tk_bh + long(t) * tk_t + long(elem_off) * tk_d;
            for (int i = 0; i < DPL; i++) {
              dot = fma(qv[i], float(tk[k_row + long(i) * tk_d]), dot);
            }
            const float score = simd_sum(dot);
            const float new_max = max(m, score);
            const float factor = fast::exp2(m - new_max);
            const float p = fast::exp2(score - new_max);
            l = fma(l, factor, p);
            m = new_max;
            const long v_row = tv_bh + long(t) * tv_t + long(elem_off) * tv_d;
            for (int i = 0; i < DPL; i++) {
              o[i] = fma(o[i], factor, p * float(tv[v_row + long(i) * tv_d]));
            }
          }

          const float lse_h = lse_hist[q_slot];
          const float lse_t = (l > 0.0f) ? (m + log2(l)) : NEG;
          const float m_both = max(lse_h, lse_t);
          const float w_h = fast::exp2(lse_h - m_both);
          const float w_t = fast::exp2(lse_t - m_both);
          const float inv_w = 1.0f / (w_h + w_t);
          const float inv_l = (l > 0.0f) ? (1.0f / l) : 0.0f;

          const long oh_base = long(q_slot) * out_hist_strides[0] + long(elem_off) * out_hist_strides[1];
          const long out_base = long(q_slot) * HEAD_DIM + elem_off;
          for (int i = 0; i < DPL; i++) {
            const float oh = float(out_hist[oh_base + long(i) * out_hist_strides[1]]);
            const float ot = o[i] * inv_l;
            out[out_base + i] = static_cast<OUT_T>((w_h * oh + w_t * ot) * inv_w);
          }
          """,
        ensureRowContiguous: false)
    }
  }

  /// Executes fused single-token asymmetric KV decode attention, optionally merging a small
  /// unquantized FP16/BF16 tail via exact log-sum-exp so single-token decode avoids per-token
  /// quantization kernel overhead.
  static func decode(
    queries: MLXArray,
    keyStorage: NativeAsymmetricKVCache.Storage,
    valueStorage: NativeAsymmetricKVCache.Storage,
    precision: AsymmetricKVPrecision,
    rotationSeed: UInt64,
    scale: Float,
    windowSize: Int? = nil,
    tail: (keys: MLXArray, values: MLXArray, count: Int)? = nil
  ) -> MLXArray? {
    guard queries.ndim == 4, queries.dim(0) >= 1, (1...16).contains(queries.dim(2)),
      [DType.float16, .bfloat16, .float32].contains(queries.dtype)
    else { return nil }

    let batch = queries.dim(0)
    let queryHeads = queries.dim(1)
    let qLen = queries.dim(2)
    let headDim = queries.dim(3)
    let group = precision.groupSize
    guard [64, 128, 256].contains(headDim), [32, 64, 128].contains(group),
      headDim >= group, headDim.isMultiple(of: group)
    else { return nil }

    let keyMode: KeyMode
    let k0: MLXArray, k1: MLXArray, k2: MLXArray
    let kvHeads: Int
    let total: Int
    let kvDType: DType

    switch keyStorage {
    case .raw(let a):
      guard a.ndim == 4, a.dim(0) == batch, a.dim(3) == headDim,
        [DType.float16, .bfloat16, .float32].contains(a.dtype)
      else { return nil }
      keyMode = .raw16
      kvHeads = a.dim(1)
      total = a.dim(2)
      kvDType = a.dtype
      k0 = a; k1 = dummyArray(for: kvDType); k2 = dummyArray(for: kvDType)
    case .affine(let w, let s, let b):
      guard w.ndim == 4, w.dtype == .uint32, w.dim(0) == batch,
        s.dtype == b.dtype, s.shape == b.shape,
        [DType.float16, .bfloat16, .float32].contains(s.dtype),
        s.dim(3) * group == headDim
      else { return nil }
      if precision.keyBits == 8 && w.dim(3) * 4 == headDim {
        keyMode = .affine8
      } else if precision.keyBits == 4 && w.dim(3) * 8 == headDim {
        keyMode = .affine4
      } else {
        return nil
      }
      kvHeads = w.dim(1)
      total = w.dim(2)
      kvDType = s.dtype
      k0 = w; k1 = s; k2 = b
    case .turboQuant:
      return nil
    }

    guard total >= 1, kvHeads > 0, queryHeads % kvHeads == 0 else { return nil }
    let repeats = queryHeads / kvHeads
    guard (1...16).contains(repeats) else { return nil }

    let hasTail = (tail?.count ?? 0) > 0
    if qLen > 1 {
      guard hasTail, (tail?.count ?? 0) >= qLen else { return nil }
    }
    if let tail, hasTail {
      guard windowSize == nil, tail.keys.ndim == 4, tail.values.ndim == 4,
        tail.keys.dim(0) == batch, tail.keys.dim(1) == kvHeads, tail.keys.dim(3) == headDim,
        tail.values.dim(0) == batch, tail.values.dim(1) == kvHeads, tail.values.dim(3) == headDim,
        tail.count <= tail.keys.dim(2), tail.count <= tail.values.dim(2)
      else { return nil }
    }

    let valueMode: ValueMode
    let v0: MLXArray, v1: MLXArray, v2: MLXArray
    var vCodebook = dummyFloat

    switch valueStorage {
    case .raw(let a):
      guard a.ndim == 4, a.dim(0) == batch, a.dim(1) == kvHeads, a.dim(2) == total, a.dim(3) == headDim,
        [DType.float16, .bfloat16, .float32].contains(a.dtype)
      else { return nil }
      valueMode = .raw16
      v0 = a; v1 = dummyArray(for: kvDType); v2 = dummyArray(for: kvDType)
    case .affine(let w, let s, let b):
      guard w.ndim == 4, w.dtype == .uint32, w.dim(0) == batch, w.dim(1) == kvHeads, w.dim(2) == total,
        s.dtype == b.dtype, s.shape == b.shape,
        [DType.float16, .bfloat16, .float32].contains(s.dtype),
        s.dim(3) * group == headDim
      else { return nil }
      if precision.valueBits == 8 && w.dim(3) * 4 == headDim {
        valueMode = .affine8
      } else if precision.valueBits == 4 && w.dim(3) * 8 == headDim {
        valueMode = .affine4
      } else {
        return nil
      }
      v0 = w; v1 = s; v2 = b
    case .turboQuant(let packed, let norms):
      guard packed.ndim == 4, packed.dtype == .uint8,
        packed.dim(0) == batch, packed.dim(1) == kvHeads, packed.dim(2) == total,
        norms.ndim == 4, norms.dim(0) == batch, norms.dim(1) == kvHeads, norms.dim(2) == total, norms.dim(3) == 1
      else { return nil }
      if precision.valueBits == 4 && packed.dim(3) == headDim / 2 {
        valueMode = .turboQuant4
        vCodebook = NativeTurboQuantCodec.codebook(dim: headDim, bits: 4).centroids
      } else if precision.valueBits == 3 && packed.dim(3) == (headDim / 8) * 3 {
        valueMode = .turboQuant3
        vCodebook = NativeTurboQuantCodec.codebook(dim: headDim, bits: 3).centroids
      } else {
        return nil
      }
      v0 = packed; v1 = norms; v2 = dummyArray(for: kvDType)
    }

    let isTQ = valueMode == .turboQuant4 || valueMode == .turboQuant3
    let activeSpan = (windowSize != nil && windowSize! > 0 && total > windowSize!) ? windowSize! : total
    let (geom, numSplits) = selectGeometry(
      headDim: headDim, group: group, repeats: repeats, activeSpan: activeSpan,
      batch: batch, kvHeads: kvHeads, emitLSE: hasTail,
      keyMode: keyMode, valueMode: valueMode, qDType: queries.dtype, kvDType: kvDType)

    let log2e: Float = 1.4426950408889634
    let scaleBuf = cachedFloatScalar(scale * log2e)
    let winBuf = cachedWindowScalar(windowSize)
    let totalQuerySlots = batch * queryHeads * qLen
    let finalOutDType: DType = (isTQ || hasTail) ? .float32 : queries.dtype

    let inputs: [MLXArray] = [queries, k0, k1, k2, v0, v1, v2, vCodebook, scaleBuf, winBuf]
    let pass1 = decodeKernel(geom)
    var attended: MLXArray
    var lseHist: MLXArray? = nil

    if !geom.splitK {
      let shapes = hasTail ? [[totalQuerySlots, headDim], [totalQuerySlots]] : [[totalQuerySlots, headDim]]
      let dtypes: [DType] = hasTail ? [finalOutDType, .float32] : [finalOutDType]
      let outs = pass1(
        inputs,
        grid: (32 * batch * kvHeads * qLen, geom.nsg, 1),
        threadGroup: (32, geom.nsg, 1),
        outputShapes: shapes,
        outputDTypes: dtypes)
      attended = outs[0].reshaped([batch, queryHeads, qLen, headDim])
      if hasTail { lseHist = outs[1] }
    } else {
      let first = pass1(
        inputs,
        grid: (32 * batch * kvHeads * qLen, geom.nsg, numSplits),
        threadGroup: (32, geom.nsg, 1),
        outputShapes: [[totalQuerySlots, numSplits, headDim], [totalQuerySlots, numSplits], [totalQuerySlots, numSplits]],
        outputDTypes: [.float32, .float32, .float32])
      let rsg = 8
      let reduce = reduceKernel(headDim: headDim, outDType: finalOutDType, emitLSE: hasTail, simdgroups: rsg)
      let shapes = hasTail ? [[totalQuerySlots, headDim], [totalQuerySlots]] : [[totalQuerySlots, headDim]]
      let dtypes: [DType] = hasTail ? [finalOutDType, .float32] : [finalOutDType]
      let outs = reduce(
        [first[0], first[1], first[2]],
        grid: (32 * totalQuerySlots, rsg, 1),
        threadGroup: (32, rsg, 1),
        outputShapes: shapes,
        outputDTypes: dtypes)
      attended = outs[0].reshaped([batch, queryHeads, qLen, headDim])
      if hasTail { lseHist = outs[1] }
    }

    if isTQ {
      // Single O(Q_HEADS * qLen * D^2) inverse orthogonal rotation after split-K merge instead of O(T * D^2).
      let rot = NativeTurboQuantCodec.rotation(dim: headDim, seed: rotationSeed)
      attended = matmul(attended, rot.inverse)
    }

    if let tail, hasTail, let lseHist {
      // Single-dispatch fused Metal causal tail attention + exact base-2 LSE merge.
      let merge = tailMergeKernel(headDim: headDim, qDType: queries.dtype)
      let outHist2D = attended.reshaped([totalQuerySlots, headDim])
      let tCountBuf = cachedTailCountScalar(tail.count)
      let merged = merge(
        [queries, tail.keys, tail.values, outHist2D, lseHist, scaleBuf, tCountBuf],
        grid: (32 * totalQuerySlots, 1, 1),
        threadGroup: (32, 1, 1),
        outputShapes: [[totalQuerySlots, headDim]],
        outputDTypes: [queries.dtype])[0]
      return merged.reshaped([batch, queryHeads, qLen, headDim])
    }

    return attended.dtype == queries.dtype ? attended : attended.asType(queries.dtype)
  }

  /// Register-aware geometry selection:
  /// - `D=256` (`DPL=8`, e.g. `Qwen3.8-27B` with `repeats=6`): `hpt=2, headChunks=3, tChunks=2`
  ///   (`nsg=6` simdgroups = 192 threads/threadgroup) cuts per-thread register footprint while
  ///   tripling active simdgroups per threadgroup.
  /// - `D<=128` (`DPL<=4`): `hpt=4`.
  static func selectGeometry(
    headDim: Int, group: Int, repeats: Int, activeSpan: Int,
    batch: Int = 1, kvHeads: Int = 1, emitLSE: Bool = false,
    keyMode: KeyMode = .affine8, valueMode: ValueMode = .turboQuant4,
    qDType: DType = .float16, kvDType: DType = .float16
  ) -> (geometry: Geometry, numSplits: Int) {
    let hpt = min(repeats, headDim == 256 ? 2 : 4)
    let headChunks = (repeats + hpt - 1) / hpt
    let splitK = activeSpan >= splitKThreshold
    let tChunks: Int = {
      if headDim == 256 {
        return (activeSpan >= 128 && headChunks <= 4) ? 2 : 1
      }
      if !splitK {
        if headChunks == 1 { return activeSpan >= 128 ? 4 : 1 }
        return 1
      }
      return headChunks == 1 ? 2 : 1
    }()
    let numSplits: Int = {
      if !splitK { return 1 }
      let maxReasonableSplits = max(2, (activeSpan + blockN - 1) / blockN)
      let desired = max(2, 2048 / max(1, batch * kvHeads * tChunks))
      return min(256, min(maxReasonableSplits, desired))
    }()
    let geom = Geometry(
      headDim: headDim, group: group, repeats: repeats, tChunks: tChunks,
      hpt: hpt, headChunks: headChunks, splitK: splitK, emitLSE: emitLSE,
      keyMode: keyMode, valueMode: valueMode, qDType: qDType, kvDType: kvDType)
    return (geom, numSplits)
  }

  // MARK: - Fused SnapMLA Absorbed-Latent Decode Kernel (Row #3270)

  struct SnapMLAGeometry: Hashable {
    let kvLoraRank: Int
    let qkRopeHeadDim: Int
    let group: Int
    let repeats: Int
    let tChunks: Int
    let hpt: Int
    let headChunks: Int
    let splitK: Bool
    let emitLSE: Bool
    let latentMode: ValueMode
    let qDType: DType
    let kvDType: DType
    let ropeDType: DType
    var nsg: Int { headChunks * tChunks }
  }

  private static func snapTag(_ g: SnapMLAGeometry) -> String {
    "snap_v1_l\(g.kvLoraRank)_r\(g.qkRopeHeadDim)_g\(g.group)_rep\(g.repeats)_tc\(g.tChunks)_hpt\(g.hpt)_sk\(g.splitK ? 1 : 0)_lse\(g.emitLSE ? 1 : 0)_lm\(g.latentMode.rawValue)_\(dtypeTag(g.qDType))_\(dtypeTag(g.kvDType))_\(dtypeTag(g.ropeDType))"
  }

  private static func snapTokenBody(g: SnapMLAGeometry, tVar: String) -> String {
    let loadLatent: String
    switch g.latentMode {
    case .raw16:
      loadLatent = """
        const long l_row = l0_bh + long(\(tVar)) * l0_t + long(l_elem_off) * l0_d;
        float lc[LDPL];
        for (int i = 0; i < LDPL; i++) { lc[i] = float(l0[l_row + long(i) * l0_d]); }
        const float lsc = 1.0f;
        """
    case .affine8:
      loadLatent = """
        const long l_row = l0_bh + long(\(tVar)) * l0_t;
        float lc[LDPL];
        if (LDPL < 4) {
          const uint w0 = l0[l_row + long(l_word_idx8) * l0_d] >> l_shift8;
          for (int b = 0; b < LDPL; b++) { lc[b] = float((w0 >> (8 * b)) & 0xFFu); }
        } else {
          for (int w = 0; w < LWPL8; w++) {
            const uint x = l0[l_row + long(l_word_idx8 + w) * l0_d];
            lc[w * 4 + 0] = float(x & 0xFFu);
            lc[w * 4 + 1] = float((x >> 8) & 0xFFu);
            lc[w * 4 + 2] = float((x >> 16) & 0xFFu);
            lc[w * 4 + 3] = float((x >> 24) & 0xFFu);
          }
        }
        const float lsc = float(l1[l1_bh + long(\(tVar)) * l1_t + gs_off_l1]);
        const float lbi = float(l2[l2_bh + long(\(tVar)) * l2_t + gs_off_l2]);
        """
    case .affine4:
      loadLatent = """
        const long l_row = l0_bh + long(\(tVar)) * l0_t;
        float lc[LDPL];
        if (LDPL < 8) {
          const uint lw = l0[l_row + long(l_word_idx4) * l0_d] >> l_shift4;
          for (int i = 0; i < LDPL; i++) { lc[i] = float((lw >> (4 * i)) & 0xFu); }
        } else {
          for (int w = 0; w < LWPL4; w++) {
            const uint lw = l0[l_row + long(l_word_idx4 + w) * l0_d];
            for (int i = 0; i < 8; i++) { lc[w * 8 + i] = float((lw >> (4 * i)) & 0xFu); }
          }
        }
        const float lsc = float(l1[l1_bh + long(\(tVar)) * l1_t + gs_off_l1]);
        const float lbi = float(l2[l2_bh + long(\(tVar)) * l2_t + gs_off_l2]);
        """
    case .turboQuant4:
      loadLatent = """
        const long l_row = l0_bh + long(\(tVar)) * l0_t;
        float lc[LDPL];
        if (LBPL4 >= 4 && (LBPL4 % 4 == 0) && l0_d == 1 && (((l_row + l_byte_off4) & 3) == 0)) {
          const device uint* p32 = reinterpret_cast<const device uint*>(l0 + l_row + l_byte_off4);
          for (int w = 0; w < (LBPL4 / 4); w++) {
            const uint packed4 = p32[w];
            for (int i = 0; i < 8; i++) {
              lc[w * 8 + i] = cb[(packed4 >> (4 * i)) & 0x0Fu];
            }
          }
        } else {
          for (int j = 0; j < LBPL4; j++) {
            const uint byte_val = uint(l0[l_row + long(l_byte_off4 + j) * l0_d]);
            lc[2 * j] = cb[byte_val & 0x0Fu];
            lc[2 * j + 1] = cb[(byte_val >> 4) & 0x0Fu];
          }
        }
        const float lsc = float(l1[l1_bh + long(\(tVar)) * l1_t]);
        """
    case .turboQuant3:
      loadLatent = """
        const long l_row = l0_bh + long(\(tVar)) * l0_t;
        float lc[LDPL];
        if (LDPL >= 8) {
          for (int g8 = 0; g8 < (LDPL / 8); g8++) {
            const int boff = l_byte_off3 + g8 * 3;
            const uint b0 = uint(l0[l_row + long(boff) * l0_d]);
            const uint b1 = uint(l0[l_row + long(boff + 1) * l0_d]);
            const uint b2 = uint(l0[l_row + long(boff + 2) * l0_d]);
            const uint pack = b0 | (b1 << 8) | (b2 << 16);
            for (int i = 0; i < 8; i++) {
              lc[g8 * 8 + i] = cb[(pack >> (3 * i)) & 0x7u];
            }
          }
        } else {
          const uint b0 = uint(l0[l_row + long(l_byte_off3) * l0_d]);
          const uint b1 = uint(l0[l_row + long(l_byte_off3 + 1) * l0_d]);
          const uint b2 = uint(l0[l_row + long(l_byte_off3 + 2) * l0_d]);
          const uint pack = b0 | (b1 << 8) | (b2 << 16);
          for (int i = 0; i < LDPL; i++) {
            lc[i] = cb[(pack >> (3 * (l_in_grp3 + i))) & 0x7u];
          }
        }
        const float lsc = float(l1[l1_bh + long(\(tVar)) * l1_t]);
        """
    }

    let loadRope = """
      const long r_row = r0_bh + long(\(tVar)) * r0_t + long(r_elem_off) * r0_d;
      float rc[RDPL];
      for (int i = 0; i < RDPL; i++) { rc[i] = float(r0[r_row + long(i) * r0_d]); }
      """

    let lHasBias = g.latentMode == .affine8 || g.latentMode == .affine4
    let scoreLine: String
    if g.latentMode == .raw16 {
      scoreLine = "const float score = simd_sum(dot_l + dot_r);"
    } else if lHasBias {
      scoreLine = "const float score = simd_sum(fma(lsc, dot_l, fma(lbi, qnsum[r], dot_r)));"
    } else {
      scoreLine = "const float score = simd_sum(fma(lsc, dot_l, dot_r));"
    }
    let biasFold = lHasBias ? "lb_acc[r] = fma(lb_acc[r], factor, p * lbi);" : ""

    return """
      {
        \(loadLatent)
        \(loadRope)
        for (int r = 0; r < h_count; r++) {
          float dot_l = 0.0f;
          for (int i = 0; i < LDPL; i++) { dot_l = fma(qn[r][i], lc[i], dot_l); }
          float dot_r = 0.0f;
          for (int i = 0; i < RDPL; i++) { dot_r = fma(qp[r][i], rc[i], dot_r); }
          \(scoreLine)
          const float new_max = max(m[r], score);
          const float factor = fast::exp2(m[r] - new_max);
          const float p = fast::exp2(score - new_max);
          l[r] = fma(l[r], factor, p);
          m[r] = new_max;
          \(biasFold)
          const float ps = p * lsc;
          for (int i = 0; i < LDPL; i++) {
            o[r][i] = fma(o[r][i], factor, ps * lc[i]);
          }
        }
      }
      """
  }

  private static func decodeSnapMLAKernel(_ g: SnapMLAGeometry) -> MLXFast.MLXFastKernel {
    let kTag = snapTag(g)
    return cached("snapmla-dec-" + kTag) {
      let ldpl = g.kvLoraRank / 32
      let rdpl = g.qkRopeHeadDim / 32
      let lwpl8 = max(1, ldpl / 4)
      let lwpl4 = max(1, ldpl / 8)
      let lBpl4 = ldpl / 2
      let shEntries = g.tChunks > 1 ? (g.nsg * g.hpt * g.kvLoraRank) : 1
      let shHeadEntries = g.tChunks > 1 ? (g.nsg * g.hpt) : 1
      let outNames = g.splitK ? ["partials", "maxs", "sums"] : (g.emitLSE ? ["out", "lse"] : ["out"])
      let isTQ = g.latentMode == .turboQuant4 || g.latentMode == .turboQuant3
      let lHasBias = g.latentMode == .affine8 || g.latentMode == .affine4

      let lseWriteT1 = g.emitLSE
        ? "if (lane == 0) { lse[q_slot] = (l[r] > 0.0f) ? (m[r] + log2(l[r])) : NEG; }"
        : ""
      let lseWriteTN = g.emitLSE
        ? "if (lane == 0) { lse[q_slot] = (denom > 0.0f) ? (gmax + log2(denom)) : NEG; }"
        : ""

      let directWriteT1 = g.splitK ? """
        const long slot = long(q_slot) * num_splits + split_idx;
        for (int i = 0; i < LDPL; i++) {
          partials[slot * LATENT_DIM + l_elem_off + i] = o[r][i];
        }
        if (lane == 0) { maxs[slot] = m[r]; sums[slot] = l[r]; }
        """ : """
        const float inv = (l[r] > 0.0f) ? (1.0f / l[r]) : 0.0f;
        const long out_base = long(q_slot) * LATENT_DIM + l_elem_off;
        for (int i = 0; i < LDPL; i++) {
          out[out_base + i] = static_cast<OUT_T>(o[r][i] * inv);
        }
        \(lseWriteT1)
        """

      let reduceWriteTN = g.splitK ? """
        const long slot = long(q_slot) * num_splits + split_idx;
        for (int i = 0; i < LDPL; i++) {
          partials[slot * LATENT_DIM + l_elem_off + i] = acc[i];
        }
        if (lane == 0) { maxs[slot] = gmax; sums[slot] = denom; }
        """ : """
        const float inv = (denom > 0.0f) ? (1.0f / denom) : 0.0f;
        const long out_base = long(q_slot) * LATENT_DIM + l_elem_off;
        for (int i = 0; i < LDPL; i++) {
          out[out_base + i] = static_cast<OUT_T>(acc[i] * inv);
        }
        \(lseWriteTN)
        """

      let cbDecl: String
      if g.latentMode == .turboQuant4 {
        cbDecl = """
          threadgroup float cb[16];
          if (sg == 0 && lane < 16) { cb[lane] = l_cb[lane]; }
          threadgroup_barrier(mem_flags::mem_threadgroup);
          """
      } else if g.latentMode == .turboQuant3 {
        cbDecl = """
          threadgroup float cb[8];
          if (sg == 0 && lane < 8) { cb[lane] = l_cb[lane]; }
          threadgroup_barrier(mem_flags::mem_threadgroup);
          """
      } else {
        cbDecl = ""
      }

      let outType = (isTQ || g.emitLSE) ? "float" : typeName(g.qDType)
      let biasAddLoop = lHasBias
        ? "for (int r = 0; r < h_count; r++) { const float bt = lb_acc[r]; for (int i = 0; i < LDPL; i++) { o[r][i] += bt; } }"
        : ""
      let bodyT0 = snapTokenBody(g: g, tVar: "t")

      return MLXFast.metalKernel(
        name: "orvlet_fused_snapmla_decode_\(kTag)",
        inputNames: ["q_nope", "q_pe", "l0", "l1", "l2", "r0", "l_cb", "scale_log2e", "window_buf"],
        outputNames: outNames,
        source: """
          #pragma METAL fp math_mode(fast)
          typedef \(typeName(g.qDType)) Q_T;
          typedef \(outType) OUT_T;
          constexpr int LATENT_DIM = \(g.kvLoraRank);
          constexpr int ROPE_DIM = \(g.qkRopeHeadDim);
          constexpr int GROUP = \(g.group);
          constexpr int REPEATS = \(g.repeats);
          constexpr int HPT = \(g.hpt);
          constexpr int HEAD_CHUNKS = \(g.headChunks);
          constexpr int T_CHUNKS = \(g.tChunks);
          constexpr int LDPL = \(ldpl);
          constexpr int RDPL = \(rdpl);
          constexpr int LWPL8 = \(lwpl8);
          constexpr int LWPL4 = \(lwpl4);
          constexpr int LBPL4 = \(lBpl4);
          constexpr int BLOCK_N = \(blockN);
          constexpr float NEG = -1.0e30f;

          const uint lane = thread_index_in_simdgroup;
          const int sg = int(thread_position_in_threadgroup.y);
          const int Q_LEN = int(q_nope_shape[2]);
          const int bh_kv_q = int(threadgroup_position_in_grid.x);
          const int bh_kv = bh_kv_q / Q_LEN;
          const int q_row = bh_kv_q % Q_LEN;
          const int KV_HEADS = int(l0_shape[1]);
          const int Q_HEADS = int(q_nope_shape[1]);
          const int batch = bh_kv / KV_HEADS;
          const int kv_head = bh_kv % KV_HEADS;
          const int split_idx = int(threadgroup_position_in_grid.z);
          const int num_splits = int(threadgroups_per_grid.z);

          \(cbDecl)

          const int hc = sg % HEAD_CHUNKS;
          const int t_chunk = sg / HEAD_CHUNKS;
          const int h0 = hc * HPT;
          const int h_count = min(HPT, REPEATS - h0);

          const int total = int(l0_shape[2]);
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

          const int l_elem_off = int(lane) * LDPL;
          const int r_elem_off = int(lane) * RDPL;
          const int gidx = l_elem_off / GROUP;
          const int l_word_idx8 = l_elem_off / 4;
          const int l_shift8 = (l_elem_off % 4) * 8;
          const int l_word_idx4 = l_elem_off / 8;
          const int l_shift4 = (l_elem_off % 8) * 4;
          const int l_byte_off4 = l_elem_off / 2;
          const int l_byte_off3 = (l_elem_off / 8) * 3;
          const int l_in_grp3 = l_elem_off % 8;
          const float sc_log2 = scale_log2e[0];

          float qn[HPT][LDPL];
          float qp[HPT][RDPL];
          float qnsum[HPT];
          for (int r = 0; r < h_count; r++) {
            const int qh = kv_head * REPEATS + h0 + r;
            const long qn_base = long(batch) * q_nope_strides[0] + long(qh) * q_nope_strides[1] + long(q_row) * q_nope_strides[2] + long(l_elem_off) * q_nope_strides[3];
            float s = 0.0f;
            for (int i = 0; i < LDPL; i++) {
              const float val = float(q_nope[qn_base + long(i) * q_nope_strides[3]]) * sc_log2;
              qn[r][i] = val;
              s += val;
            }
            qnsum[r] = s;
            const long qp_base = long(batch) * q_pe_strides[0] + long(qh) * q_pe_strides[1] + long(q_row) * q_pe_strides[2] + long(r_elem_off) * q_pe_strides[3];
            for (int i = 0; i < RDPL; i++) {
              qp[r][i] = float(q_pe[qp_base + long(i) * q_pe_strides[3]]) * sc_log2;
            }
          }

          float m[HPT];
          float l[HPT];
          float lb_acc[HPT];
          float o[HPT][LDPL];
          for (int r = 0; r < h_count; r++) {
            m[r] = NEG;
            l[r] = 0.0f;
            lb_acc[r] = 0.0f;
            for (int i = 0; i < LDPL; i++) { o[r][i] = 0.0f; }
          }

          const long l0_bh = long(batch) * l0_strides[0] + long(kv_head) * l0_strides[1];
          const long l0_t = l0_strides[2];
          const long l0_d = l0_strides[3];
          const long l1_bh = long(batch) * l1_strides[0] + long(kv_head) * l1_strides[1];
          const long l1_t = l1_strides[2];
          const long gs_off_l1 = long(gidx) * l1_strides[3];
          const long l2_bh = long(batch) * l2_strides[0] + long(kv_head) * l2_strides[1];
          const long l2_t = l2_strides[2];
          const long gs_off_l2 = long(gidx) * l2_strides[3];

          const long r0_bh = long(batch) * r0_strides[0] + long(kv_head) * r0_strides[1];
          const long r0_t = r0_strides[2];
          const long r0_d = r0_strides[3];

          for (int t0 = lo; t0 < hi; t0 += BLOCK_N) {
            const int t_end = min(hi, t0 + BLOCK_N);
            for (int t = t0; t < t_end; t++) {
              \(bodyT0)
            }
          }

          \(biasAddLoop)

          if (T_CHUNKS == 1) {
            for (int r = 0; r < h_count; r++) {
              const int q_slot = (batch * Q_HEADS + kv_head * REPEATS + h0 + r) * Q_LEN + q_row;
              \(directWriteT1)
            }
            return;
          }

          threadgroup float o_sh[\(shEntries)];
          threadgroup float m_sh[\(shHeadEntries)];
          threadgroup float l_sh[\(shHeadEntries)];
          for (int r = 0; r < h_count; r++) {
            const int sh_slot = (hc * T_CHUNKS + t_chunk) * HPT + r;
            for (int i = 0; i < LDPL; i++) {
              o_sh[sh_slot * LATENT_DIM + l_elem_off + i] = o[r][i];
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
              float acc[LDPL];
              for (int i = 0; i < LDPL; i++) { acc[i] = 0.0f; }
              for (int tc = 0; tc < T_CHUNKS; tc++) {
                const int sh_slot = (hc * T_CHUNKS + tc) * HPT + r;
                const float w = fast::exp2(m_sh[sh_slot] - gmax);
                denom += w * l_sh[sh_slot];
                for (int i = 0; i < LDPL; i++) {
                  acc[i] = fma(w, o_sh[sh_slot * LATENT_DIM + l_elem_off + i], acc[i]);
                }
              }
              const int q_slot = (batch * Q_HEADS + kv_head * REPEATS + h0 + r) * Q_LEN + q_row;
              \(reduceWriteTN)
            }
          }
          """,
        ensureRowContiguous: false)
    }
  }

  /// Single-dispatch Metal kernel that computes exact absorbed-MLA attention over the small
  /// unquantized `(tailLatent, tailRope)` buffer (`<= 32` tokens) and merges it with
  /// `(out_hist, lse_hist)` in base-2 LSE space.
  private static func tailMergeSnapMLAKernel(
    kvLoraRank: Int, qkRopeHeadDim: Int, qDType: DType
  ) -> MLXFast.MLXFastKernel {
    let key = "snapmla-tail-v2-l\(kvLoraRank)-r\(qkRopeHeadDim)-\(dtypeTag(qDType))"
    return cached(key) {
      let ldpl = kvLoraRank / 32
      let rdpl = qkRopeHeadDim / 32
      return MLXFast.metalKernel(
        name: "orvlet_fused_snapmla_tail_merge_v2_l\(kvLoraRank)_r\(qkRopeHeadDim)_\(dtypeTag(qDType))",
        inputNames: ["q_nope", "q_pe", "tl", "tr", "out_hist", "lse_hist", "scale_log2e", "tail_count_buf"],
        outputNames: ["out"],
        source: """
          #pragma METAL fp math_mode(fast)
          typedef \(typeName(qDType)) OUT_T;
          constexpr int LATENT_DIM = \(kvLoraRank);
          constexpr int LDPL = \(ldpl);
          constexpr int RDPL = \(rdpl);
          constexpr float NEG = -1.0e30f;

          const int q_slot = int(threadgroup_position_in_grid.x);
          const uint lane = thread_index_in_simdgroup;
          const int Q_HEADS = int(q_nope_shape[1]);
          const int Q_LEN = int(q_nope_shape[2]);
          const int KV_HEADS = int(tl_shape[1]);
          const int REPEATS = Q_HEADS / KV_HEADS;
          const int q_row = q_slot % Q_LEN;
          const int bh_q = q_slot / Q_LEN;
          const int batch = bh_q / Q_HEADS;
          const int qh = bh_q % Q_HEADS;
          const int kv_head = qh / REPEATS;
          const int l_elem_off = int(lane) * LDPL;
          const int r_elem_off = int(lane) * RDPL;
          const float sc_log2 = scale_log2e[0];
          const int t_count = tail_count_buf[0];
          const int row_t_count = (t_count - Q_LEN) + q_row + 1;

          const long qn_base = long(batch) * q_nope_strides[0] + long(qh) * q_nope_strides[1] + long(q_row) * q_nope_strides[2] + long(l_elem_off) * q_nope_strides[3];
          float qn[LDPL];
          for (int i = 0; i < LDPL; i++) {
            qn[i] = float(q_nope[qn_base + long(i) * q_nope_strides[3]]) * sc_log2;
          }
          const long qp_base = long(batch) * q_pe_strides[0] + long(qh) * q_pe_strides[1] + long(q_row) * q_pe_strides[2] + long(r_elem_off) * q_pe_strides[3];
          float qp[RDPL];
          for (int i = 0; i < RDPL; i++) {
            qp[i] = float(q_pe[qp_base + long(i) * q_pe_strides[3]]) * sc_log2;
          }

          const long tl_bh = long(batch) * tl_strides[0] + long(kv_head) * tl_strides[1];
          const long tl_t = tl_strides[2];
          const long tl_d = tl_strides[3];
          const long tr_bh = long(batch) * tr_strides[0] + long(kv_head) * tr_strides[1];
          const long tr_t = tr_strides[2];
          const long tr_d = tr_strides[3];

          float m = NEG;
          float l = 0.0f;
          float o[LDPL];
          for (int i = 0; i < LDPL; i++) { o[i] = 0.0f; }

          for (int t = 0; t < row_t_count; t++) {
            float dot_l = 0.0f;
            float lc[LDPL];
            const long l_row = tl_bh + long(t) * tl_t + long(l_elem_off) * tl_d;
            for (int i = 0; i < LDPL; i++) {
              const float v = float(tl[l_row + long(i) * tl_d]);
              lc[i] = v;
              dot_l = fma(qn[i], v, dot_l);
            }
            float dot_r = 0.0f;
            const long r_row = tr_bh + long(t) * tr_t + long(r_elem_off) * tr_d;
            for (int i = 0; i < RDPL; i++) {
              dot_r = fma(qp[i], float(tr[r_row + long(i) * tr_d]), dot_r);
            }
            const float score = simd_sum(dot_l + dot_r);
            const float new_max = max(m, score);
            const float factor = fast::exp2(m - new_max);
            const float p = fast::exp2(score - new_max);
            l = fma(l, factor, p);
            m = new_max;
            for (int i = 0; i < LDPL; i++) {
              o[i] = fma(o[i], factor, p * lc[i]);
            }
          }

          const float lse_h = lse_hist[q_slot];
          const float lse_t = (l > 0.0f) ? (m + log2(l)) : NEG;
          const float m_both = max(lse_h, lse_t);
          const float w_h = fast::exp2(lse_h - m_both);
          const float w_t = fast::exp2(lse_t - m_both);
          const float inv_w = 1.0f / (w_h + w_t);
          const float inv_l = (l > 0.0f) ? (1.0f / l) : 0.0f;

          const long oh_base = long(q_slot) * out_hist_strides[0] + long(l_elem_off) * out_hist_strides[1];
          const long out_base = long(q_slot) * LATENT_DIM + l_elem_off;
          for (int i = 0; i < LDPL; i++) {
            const float oh = float(out_hist[oh_base + long(i) * out_hist_strides[1]]);
            const float ot = o[i] * inv_l;
            out[out_base + i] = static_cast<OUT_T>((w_h * oh + w_t * ot) * inv_w);
          }
          """,
        ensureRowContiguous: false)
    }
  }

  /// Executes fused single-token SnapMLA decode attention for absorbed MLA (`kvLoraRank` + `qkRopeHeadDim`),
  /// pre-rotating `qNope` once (`qNopeRot = qNope @ R`) for `.turboQuant4`/`.turboQuant3` latents so the
  /// Metal kernel reads the shared quantized latent + FP16/BF16 `k_pe` once per token across all query
  /// heads, computes key dot products and value accumulation in one pass, and applies one post-reduction `R^T`.
  static func decodeSnapMLA(
    queries: MLXArray,
    latentStorage: NativeSnapMLACache.LatentStorage,
    ropeStorage: MLXArray,
    kvLoraRank: Int,
    qkRopeHeadDim: Int,
    precision: AsymmetricKVPrecision,
    rotationSeed: UInt64,
    scale: Float,
    windowSize: Int? = nil,
    tail: (latent: MLXArray, rope: MLXArray, count: Int)? = nil
  ) -> MLXArray? {
    let totalDim = kvLoraRank + qkRopeHeadDim
    guard queries.ndim == 4, queries.dim(0) >= 1, (1...16).contains(queries.dim(2)), queries.dim(3) == totalDim,
      [DType.float16, .bfloat16, .float32].contains(queries.dtype),
      [64, 128, 256, 512].contains(kvLoraRank),
      [32, 64, 128].contains(qkRopeHeadDim)
    else { return nil }

    let batch = queries.dim(0)
    let queryHeads = queries.dim(1)
    let qLen = queries.dim(2)
    let group = precision.groupSize
    guard [32, 64, 128].contains(group), kvLoraRank >= group, kvLoraRank.isMultiple(of: group)
    else { return nil }

    guard ropeStorage.ndim == 4, ropeStorage.dim(0) == batch, ropeStorage.dim(3) == qkRopeHeadDim,
      [DType.float16, .bfloat16, .float32].contains(ropeStorage.dtype)
    else { return nil }
    let kvHeads = ropeStorage.dim(1)
    let total = ropeStorage.dim(2)
    guard total >= 1, kvHeads > 0, queryHeads % kvHeads == 0 else { return nil }
    let repeats = queryHeads / kvHeads
    guard (1...32).contains(repeats) else { return nil }

    let hasTail = (tail?.count ?? 0) > 0
    if qLen > 1 {
      guard hasTail, (tail?.count ?? 0) >= qLen else { return nil }
    }
    if let tail, hasTail {
      guard windowSize == nil, tail.latent.ndim == 4, tail.rope.ndim == 4,
        tail.latent.dim(0) == batch, tail.latent.dim(1) == kvHeads, tail.latent.dim(3) == kvLoraRank,
        tail.rope.dim(0) == batch, tail.rope.dim(1) == kvHeads, tail.rope.dim(3) == qkRopeHeadDim,
        tail.count <= tail.latent.dim(2), tail.count <= tail.rope.dim(2)
      else { return nil }
    }

    let latentMode: ValueMode
    let l0: MLXArray, l1: MLXArray, l2: MLXArray
    let kvDType: DType
    var lCodebook = dummyFloat

    switch latentStorage {
    case .raw(let a):
      guard a.ndim == 4, a.dim(0) == batch, a.dim(1) == kvHeads, a.dim(2) == total, a.dim(3) == kvLoraRank,
        [DType.float16, .bfloat16, .float32].contains(a.dtype)
      else { return nil }
      latentMode = .raw16
      kvDType = a.dtype
      l0 = a; l1 = dummyArray(for: kvDType); l2 = dummyArray(for: kvDType)
    case .affine(let w, let s, let b):
      guard w.ndim == 4, w.dtype == .uint32, w.dim(0) == batch, w.dim(1) == kvHeads, w.dim(2) == total,
        s.dtype == b.dtype, s.shape == b.shape,
        [DType.float16, .bfloat16, .float32].contains(s.dtype),
        s.dim(3) * group == kvLoraRank
      else { return nil }
      if precision.valueBits == 8 && w.dim(3) * 4 == kvLoraRank {
        latentMode = .affine8
      } else if precision.valueBits == 4 && w.dim(3) * 8 == kvLoraRank {
        latentMode = .affine4
      } else {
        return nil
      }
      kvDType = s.dtype
      l0 = w; l1 = s; l2 = b
    case .turboQuant(let packed, let norms):
      guard packed.ndim == 4, packed.dtype == .uint8,
        packed.dim(0) == batch, packed.dim(1) == kvHeads, packed.dim(2) == total,
        norms.ndim == 4, norms.dim(0) == batch, norms.dim(1) == kvHeads, norms.dim(2) == total, norms.dim(3) == 1,
        [DType.float16, .bfloat16, .float32].contains(norms.dtype)
      else { return nil }
      if precision.valueBits == 4 && packed.dim(3) == kvLoraRank / 2 {
        latentMode = .turboQuant4
        lCodebook = NativeTurboQuantCodec.codebook(dim: kvLoraRank, bits: 4).centroids
      } else if precision.valueBits == 3 && packed.dim(3) == (kvLoraRank / 8) * 3 {
        latentMode = .turboQuant3
        lCodebook = NativeTurboQuantCodec.codebook(dim: kvLoraRank, bits: 3).centroids
      } else {
        return nil
      }
      kvDType = norms.dtype
      l0 = packed; l1 = norms; l2 = dummyArray(for: kvDType)
    }

    let isTQ = latentMode == .turboQuant4 || latentMode == .turboQuant3
    let qNopeRaw = queries[.ellipsis, ..<kvLoraRank]
    let qPe = queries[.ellipsis, kvLoraRank ..< totalDim]
    let rotPair = isTQ ? NativeTurboQuantCodec.rotation(dim: kvLoraRank, seed: rotationSeed) : nil
    let qNopeHist: MLXArray
    if let rotPair {
      // Pre-rotate qNope once: qNopeRot = qNope @ R, so (qNope @ R) . z_t * norm_t == qNope . ((z_t * norm_t) @ R^T).
      qNopeHist = matmul(qNopeRaw.asType(.float32), rotPair.forward).asType(queries.dtype)
    } else {
      qNopeHist = qNopeRaw
    }

    let hpt = min(repeats, kvLoraRank >= 256 ? (repeats <= 20 ? 2 : 4) : 4)
    let headChunks = (repeats + hpt - 1) / hpt
    let activeSpan = (windowSize != nil && windowSize! > 0 && total > windowSize!) ? windowSize! : total
    let splitK = activeSpan >= splitKThreshold
    let tChunks: Int = (headChunks == 1 && activeSpan >= 128) ? 2 : 1
    let numSplits: Int = {
      if !splitK { return 1 }
      let maxReasonableSplits = max(2, (activeSpan + blockN - 1) / blockN)
      let desired = max(2, 2048 / max(1, batch * kvHeads * tChunks))
      return min(256, min(maxReasonableSplits, desired))
    }()

    let geom = SnapMLAGeometry(
      kvLoraRank: kvLoraRank, qkRopeHeadDim: qkRopeHeadDim, group: group, repeats: repeats,
      tChunks: tChunks, hpt: hpt, headChunks: headChunks, splitK: splitK, emitLSE: hasTail,
      latentMode: latentMode, qDType: queries.dtype, kvDType: kvDType, ropeDType: ropeStorage.dtype)

    let log2e: Float = 1.4426950408889634
    let scaleBuf = cachedFloatScalar(scale * log2e)
    let winBuf = cachedWindowScalar(windowSize)
    let totalQuerySlots = batch * queryHeads * qLen
    let finalOutDType: DType = (isTQ || hasTail) ? .float32 : queries.dtype

    let inputs: [MLXArray] = [qNopeHist, qPe, l0, l1, l2, ropeStorage, lCodebook, scaleBuf, winBuf]
    let pass1 = decodeSnapMLAKernel(geom)
    var attended: MLXArray
    var lseHist: MLXArray? = nil

    if !splitK {
      let shapes = hasTail ? [[totalQuerySlots, kvLoraRank], [totalQuerySlots]] : [[totalQuerySlots, kvLoraRank]]
      let dtypes: [DType] = hasTail ? [finalOutDType, .float32] : [finalOutDType]
      let outs = pass1(
        inputs,
        grid: (32 * batch * kvHeads * qLen, geom.nsg, 1),
        threadGroup: (32, geom.nsg, 1),
        outputShapes: shapes,
        outputDTypes: dtypes)
      attended = outs[0].reshaped([batch, queryHeads, qLen, kvLoraRank])
      if hasTail { lseHist = outs[1] }
    } else {
      let first = pass1(
        inputs,
        grid: (32 * batch * kvHeads * qLen, geom.nsg, numSplits),
        threadGroup: (32, geom.nsg, 1),
        outputShapes: [[totalQuerySlots, numSplits, kvLoraRank], [totalQuerySlots, numSplits], [totalQuerySlots, numSplits]],
        outputDTypes: [.float32, .float32, .float32])
      let rsg = 8
      let reduce = reduceKernel(headDim: kvLoraRank, outDType: finalOutDType, emitLSE: hasTail, simdgroups: rsg)
      let shapes = hasTail ? [[totalQuerySlots, kvLoraRank], [totalQuerySlots]] : [[totalQuerySlots, kvLoraRank]]
      let dtypes: [DType] = hasTail ? [finalOutDType, .float32] : [finalOutDType]
      let outs = reduce(
        [first[0], first[1], first[2]],
        grid: (32 * totalQuerySlots, rsg, 1),
        threadGroup: (32, rsg, 1),
        outputShapes: shapes,
        outputDTypes: dtypes)
      attended = outs[0].reshaped([batch, queryHeads, qLen, kvLoraRank])
      if hasTail { lseHist = outs[1] }
    }

    if let rotPair {
      // Single O(Q_HEADS * qLen * kvLoraRank^2) inverse orthogonal rotation after split-K reduction.
      attended = matmul(attended, rotPair.inverse)
    }

    if let tail, hasTail, let lseHist {
      let merge = tailMergeSnapMLAKernel(kvLoraRank: kvLoraRank, qkRopeHeadDim: qkRopeHeadDim, qDType: queries.dtype)
      let outHist2D = attended.reshaped([totalQuerySlots, kvLoraRank])
      let tCountBuf = cachedTailCountScalar(tail.count)
      let merged = merge(
        [qNopeRaw, qPe, tail.latent, tail.rope, outHist2D, lseHist, scaleBuf, tCountBuf],
        grid: (32 * totalQuerySlots, 1, 1),
        threadGroup: (32, 1, 1),
        outputShapes: [[totalQuerySlots, kvLoraRank]],
        outputDTypes: [queries.dtype])[0]
      return merged.reshaped([batch, queryHeads, qLen, kvLoraRank])
    }

    return attended.dtype == queries.dtype ? attended : attended.asType(queries.dtype)
  }
}
