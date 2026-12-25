// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX

/// Clean-room OCP FP8 (`e4m3fn`) Value Island, Multi-Head GQA Shared-KV Attention, and 16 KB
/// Threadgroup Scratchpad Coalesced Q·K Metal kernels (specs/hybrid-ane-gpu-acceleration.md).
///
/// Public Metal / MLXFast APIs only. Every unsupported shape fails closed (returns nil or falls back
/// to the standard reference path) without corrupting cache state.
enum NativeHybridFP8Attention {
  static let pipelineRevision = "hybrid-int8k-fp8v-gqa-v1"
  /// 64 × 64 float32 scores = 16,384 bytes (exact 16 KB on-chip threadgroup scratchpad).
  static let qkScratchpadTileQ = 64
  static let qkScratchpadTileK = 64
  static let qkScratchpadBytes = qkScratchpadTileQ * qkScratchpadTileK * MemoryLayout<Float>.size
  /// Maximum finite magnitude representable in OCP FP8 `e4m3fn`: 2^8 * (1 + 6/8) = 448.0.
  static let fp8E4M3MaxFinite: Float = 448.0

  // MARK: - OCP FP8 e4m3fn Reference Codec (Bit-Exact with Metal Header)

  /// Exact round-to-nearest-even float32 -> OCP FP8 `e4m3fn` byte.
  /// Clamps out-of-range magnitudes and ±Inf cleanly to ±448.0 (`0x7E` / `0xFE`) and maps NaN to `0x00`
  /// so downstream attention never suffers NaN/Inf explosions.
  static func encodeFP8E4M3FN(_ value: Float) -> UInt8 {
    let bits = value.bitPattern
    let sign: UInt32 = (bits >> 24) & 0x80
    let absBits: UInt32 = bits & 0x7FFF_FFFF
    // NaN -> 0x00 (safe, no NaN propagation)
    if absBits > 0x7F80_0000 { return 0 }
    // >= 448.0 or Inf -> saturate cleanly to ±448.0 (0x7E / 0xFE)
    if absBits >= 0x43E0_0000 { return UInt8(sign | 0x7E) }
    // Subnormal range (< 2^-6 = 0x3C800000): multiples of 2^-9
    if absBits < 0x3C80_0000 {
      let ax = Float(bitPattern: absBits)
      let scaled = ax * 512.0  // exact exponent shift by +9
      let fl = floor(scaled)
      let rem = scaled - fl
      var q = UInt32(fl)
      if rem > 0.5 || (rem == 0.5 && (q & 1) != 0) { q += 1 }
      if q >= 8 { return UInt8(sign | 0x08) }
      return UInt8(sign | q)
    }
    // Normal range: exp32 in 121...135 -> exp8 in 1...15
    let exp32 = (absBits >> 23) & 0xFF
    var exp8 = exp32 - 120
    let man32 = absBits & 0x7F_FFFF
    var man8 = man32 >> 20
    let rem = man32 & 0xF_FFFF
    if rem > 0x8_0000 || (rem == 0x8_0000 && (man8 & 1) != 0) {
      man8 += 1
      if man8 == 8 {
        man8 = 0
        exp8 += 1
      }
    }
    if exp8 > 15 || (exp8 == 15 && man8 > 6) {
      return UInt8(sign | 0x7E)
    }
    return UInt8(sign | (exp8 << 3) | man8)
  }

  /// Exact OCP FP8 `e4m3fn` byte -> float32 decode (maps `0x7F`/`0xFF` NaN codes to `0.0`).
  static func decodeFP8E4M3FN(_ code: UInt8) -> Float {
    let raw = UInt32(code)
    let sign: UInt32 = (raw & 0x80) << 24
    let exp8: UInt32 = (raw >> 3) & 0x0F
    let man8: UInt32 = raw & 0x07
    if exp8 == 0 {
      if man8 == 0 { return Float(bitPattern: sign) }
      let mag = Float(man8) * 0.001953125  // 2^-9
      return sign != 0 ? -mag : mag
    }
    if exp8 == 15 && man8 == 7 { return 0.0 }
    let exp32 = exp8 + 120
    let man32 = man8 << 20
    return Float(bitPattern: sign | (exp32 << 23) | man32)
  }

  /// Shared Metal helper functions bit-identical to `encodeFP8E4M3FN` / `decodeFP8E4M3FN`.
  static let fp8MetalHeader = """
    static inline uchar orvlet_f32_to_fp8_e4m3fn(float x) {
      uint bits = as_type<uint>(x);
      uint sign = (bits >> 24) & 0x80u;
      uint abs_bits = bits & 0x7FFFFFFFu;
      if (abs_bits > 0x7F800000u) { return 0u; }
      if (abs_bits >= 0x43E00000u) { return uchar(sign | 0x7Eu); }
      if (abs_bits < 0x3C800000u) {
        float ax = as_type<float>(abs_bits);
        float scaled = ax * 512.0f;
        float fl = floor(scaled);
        float rem = scaled - fl;
        uint q = uint(fl);
        if (rem > 0.5f || (rem == 0.5f && (q & 1u) != 0u)) { q += 1u; }
        if (q >= 8u) { return uchar(sign | 0x08u); }
        return uchar(sign | q);
      }
      uint exp32 = (abs_bits >> 23) & 0xFFu;
      uint exp8 = exp32 - 120u;
      uint man32 = abs_bits & 0x7FFFFFu;
      uint man8 = man32 >> 20;
      uint rem = man32 & 0xFFFFFu;
      if (rem > 0x80000u || (rem == 0x80000u && (man8 & 1u) != 0u)) {
        man8 += 1u;
        if (man8 == 8u) { man8 = 0u; exp8 += 1u; }
      }
      if (exp8 > 15u || (exp8 == 15u && man8 > 6u)) {
        return uchar(sign | 0x7Eu);
      }
      return uchar(sign | (exp8 << 3) | man8);
    }

    static inline float orvlet_fp8_e4m3fn_to_f32(uchar code) {
      uint raw = uint(code);
      uint sign = (raw & 0x80u) << 24;
      uint exp8 = (raw >> 3) & 0x0Fu;
      uint man8 = raw & 0x07u;
      if (exp8 == 0u) {
        if (man8 == 0u) { return as_type<float>(sign); }
        float mag = float(man8) * 0.001953125f;
        return (sign != 0u) ? -mag : mag;
      }
      if (exp8 == 15u && man8 == 7u) { return 0.0f; }
      uint exp32 = exp8 + 120u;
      uint man32 = man8 << 20;
      return as_type<float>(sign | (exp32 << 23) | man32);
    }
    """

  // MARK: - Result Types

  /// Output of the single fused prep pass (`orvlet_attn_prep8qv_fp8`).
  struct PreparedHybridKV {
    let kCodes: MLXArray   // [B, kvHeads, T, headDim / 4] uint32
    let kScales: MLXArray  // [B, kvHeads, T, headDim / groupSize] float16/bfloat16/float32
    let kBiases: MLXArray  // [B, kvHeads, T, headDim / groupSize] float16/bfloat16/float32
    let vCodes: MLXArray   // [B, kvHeads, T, headDim / 4] uint32
    let vScales: MLXArray  // [B, kvHeads, T, headDim / groupSize] float16/bfloat16/float32
    let vBiases: MLXArray  // [B, kvHeads, T, headDim / groupSize] float16/bfloat16/float32
    let vFP8: MLXArray     // [B, kvHeads, T, headDim] uint8 (OCP e4m3fn, 1 B/val)
    let groupSize: Int
    let vFP8Bytes: Int
    let vFP16ReferenceBytes: Int
    var vBytesSaved: Int { vFP16ReferenceBytes - vFP8Bytes }
  }

  /// Quantized affine INT8 tensor bundle used by the 16 KB Q·K scratchpad kernel.
  struct QuantizedInt8Tensor {
    let codes: MLXArray    // [B, heads, seq, headDim / 4] uint32
    let scales: MLXArray   // [B, heads, seq, headDim / groupSize] float16/bfloat16/float32
    let biases: MLXArray   // [B, heads, seq, headDim / groupSize] float16/bfloat16/float32
    let groupSize: Int
  }

  /// Output & DRAM-savings telemetry of `gqaHybridAttention`.
  struct GQAAttentionResult {
    let output: MLXArray                // [B, queryHeads, Q, headDim]
    let vBytesSaved: Int
    let gqaReadReductionFactor: Double
    let usedFP8ValueIsland: Bool
  }

  // MARK: - Kernel Cache

  private static let lock = NSLock()
  nonisolated(unsafe) private static var kernels: [String: MLXFast.MLXFastKernel] = [:]

  private static func cached(_ key: String, _ make: () -> MLXFast.MLXFastKernel) -> MLXFast.MLXFastKernel {
    lock.withLock {
      if let existing = kernels[key] { return existing }
      let created = make()
      kernels[key] = created
      return created
    }
  }

  private static func metalType(_ dtype: DType) -> String {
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

  // MARK: - 1. Fused Prep Pass (`orvlet_attn_prep8qv_fp8`)

  private static func prepKernel(headDim: Int, groupSize: Int, dtype: DType) -> MLXFast.MLXFastKernel {
    let key = "prep8qv_fp8_d\(headDim)_g\(groupSize)_\(dtypeTag(dtype))"
    return cached(key) {
      let st = metalType(dtype)
      let groups = headDim / groupSize
      let wordsPerGroup = groupSize / 4
      return MLXFast.metalKernel(
        name: "orvlet_attn_prep8qv_fp8_d\(headDim)_g\(groupSize)_\(dtypeTag(dtype))",
        inputNames: ["k_in", "v_in"],
        outputNames: ["kw", "ks", "kb", "vw", "vs", "vb", "vfp8"],
        source: """
          typedef \(st) S;
          constexpr int HEAD_DIM = \(headDim);
          constexpr int GROUP = \(groupSize);
          constexpr int GROUPS = \(groups);
          constexpr int WPG = \(wordsPerGroup);
          const int g_linear = int(thread_position_in_grid.x);
          const int total_groups = int(k_in_shape[0]) * int(k_in_shape[1]) * int(k_in_shape[2]) * GROUPS;
          if (g_linear >= total_groups) { return; }
          const int g = g_linear % GROUPS;
          const int row = g_linear / GROUPS;
          const long elem_base = long(row) * HEAD_DIM + long(g) * GROUP;
          const long word_base = long(row) * (HEAD_DIM / 4) + long(g) * WPG;

          float kmin = float(k_in[elem_base]);
          float kmax = kmin;
          float vmin = float(v_in[elem_base]);
          float vmax = vmin;
          for (int i = 1; i < GROUP; i++) {
            float kv = float(k_in[elem_base + i]);
            float vv = float(v_in[elem_base + i]);
            kmin = min(kmin, kv);
            kmax = max(kmax, kv);
            vmin = min(vmin, vv);
            vmax = max(vmax, vv);
          }
          const float kscale = (kmax > kmin) ? ((kmax - kmin) / 255.0f) : 0.0f;
          const float kinv = (kscale > 0.0f) ? (1.0f / kscale) : 0.0f;
          const float vscale = (vmax > vmin) ? ((vmax - vmin) / 255.0f) : 0.0f;
          const float vinv = (vscale > 0.0f) ? (1.0f / vscale) : 0.0f;
          ks[g_linear] = static_cast<S>(kscale);
          kb[g_linear] = static_cast<S>(kmin);
          vs[g_linear] = static_cast<S>(vscale);
          vb[g_linear] = static_cast<S>(vmin);

          for (int w = 0; w < WPG; w++) {
            uint kpacked = 0u;
            uint vpacked = 0u;
            for (int b = 0; b < 4; b++) {
              const int off = w * 4 + b;
              const float kv = float(k_in[elem_base + off]);
              const float vv = float(v_in[elem_base + off]);
              const uint kc = (kscale > 0.0f) ? uint(clamp(rint((kv - kmin) * kinv), 0.0f, 255.0f)) : 0u;
              const uint vc = (vscale > 0.0f) ? uint(clamp(rint((vv - vmin) * vinv), 0.0f, 255.0f)) : 0u;
              kpacked |= (kc << (b * 8));
              vpacked |= (vc << (b * 8));
              vfp8[elem_base + off] = orvlet_f32_to_fp8_e4m3fn(vv);
            }
            kw[word_base + w] = kpacked;
            vw[word_base + w] = vpacked;
          }
          """,
        header: fp8MetalHeader,
        ensureRowContiguous: true)
    }
  }

  /// Single fused GPU pass emitting affine INT8 K/V + scales/biases AND GPU-only 1-byte OCP FP8
  /// `e4m3fn` V (`-50%` V DRAM bytes vs an FP16 GPU V copy).
  static func prepInt8KVAndFP8V(
    keys: MLXArray, values: MLXArray, groupSize: Int = 32
  ) -> PreparedHybridKV? {
    guard keys.ndim == 4, values.ndim == 4, keys.shape == values.shape, keys.dtype == values.dtype,
      [DType.float16, .bfloat16, .float32].contains(keys.dtype),
      [32, 64, 128].contains(groupSize)
    else { return nil }
    let b = keys.dim(0), kvHeads = keys.dim(1), seq = keys.dim(2), headDim = keys.dim(3)
    guard b > 0, kvHeads > 0, seq > 0, headDim >= groupSize, headDim.isMultiple(of: groupSize),
      headDim.isMultiple(of: 4)
    else { return nil }

    let groups = headDim / groupSize
    let words = headDim / 4
    let totalGroups = b * kvHeads * seq * groups
    let tg = min(256, max(32, totalGroups))
    let gridX = ((totalGroups + tg - 1) / tg) * tg
    let kernel = prepKernel(headDim: headDim, groupSize: groupSize, dtype: keys.dtype)
    let outs = kernel(
      [keys, values],
      grid: (gridX, 1, 1),
      threadGroup: (tg, 1, 1),
      outputShapes: [
        [b, kvHeads, seq, words],
        [b, kvHeads, seq, groups],
        [b, kvHeads, seq, groups],
        [b, kvHeads, seq, words],
        [b, kvHeads, seq, groups],
        [b, kvHeads, seq, groups],
        [b, kvHeads, seq, headDim],
      ],
      outputDTypes: [.uint32, keys.dtype, keys.dtype, .uint32, keys.dtype, keys.dtype, .uint8])
    let elements = b * kvHeads * seq * headDim
    return PreparedHybridKV(
      kCodes: outs[0], kScales: outs[1], kBiases: outs[2],
      vCodes: outs[3], vScales: outs[4], vBiases: outs[5],
      vFP8: outs[6], groupSize: groupSize,
      vFP8Bytes: elements,
      vFP16ReferenceBytes: elements * 2)
  }

  /// Helper to quantize a single 4D tensor (`[B, H, S, D]`) into affine INT8 codes + scales + biases.
  static func quantizeInt8(_ tensor: MLXArray, groupSize: Int = 32) -> QuantizedInt8Tensor? {
    guard let prepared = prepInt8KVAndFP8V(keys: tensor, values: tensor, groupSize: groupSize) else { return nil }
    return QuantizedInt8Tensor(
      codes: prepared.kCodes, scales: prepared.kScales, biases: prepared.kBiases, groupSize: groupSize)
  }

  // MARK: - 2. Cache-Resume Rebuild (`orvlet_kv8_v_to_fp8`)

  private static func rebuildFP8Kernel(headDim: Int, groupSize: Int, dtype: DType) -> MLXFast.MLXFastKernel {
    let key = "kv8_v_to_fp8_d\(headDim)_g\(groupSize)_\(dtypeTag(dtype))"
    return cached(key) {
      let st = metalType(dtype)
      let groups = headDim / groupSize
      let wordsPerGroup = groupSize / 4
      return MLXFast.metalKernel(
        name: "orvlet_kv8_v_to_fp8_d\(headDim)_g\(groupSize)_\(dtypeTag(dtype))",
        inputNames: ["vw", "vs", "vb"],
        outputNames: ["vfp8"],
        source: """
          typedef \(st) S;
          constexpr int HEAD_DIM = \(headDim);
          constexpr int GROUP = \(groupSize);
          constexpr int GROUPS = \(groups);
          constexpr int WPG = \(wordsPerGroup);
          const int g_linear = int(thread_position_in_grid.x);
          const int total_groups = int(vs_shape[0]) * int(vs_shape[1]) * int(vs_shape[2]) * GROUPS;
          if (g_linear >= total_groups) { return; }
          const int g = g_linear % GROUPS;
          const int row = g_linear / GROUPS;
          const long elem_base = long(row) * HEAD_DIM + long(g) * GROUP;
          const long word_base = long(row) * (HEAD_DIM / 4) + long(g) * WPG;
          const float sc = float(vs[g_linear]);
          const float bi = float(vb[g_linear]);
          for (int w = 0; w < WPG; w++) {
            const uint packed = vw[word_base + w];
            for (int b = 0; b < 4; b++) {
              const float val = fma(float((packed >> (b * 8)) & 0xFFu), sc, bi);
              vfp8[elem_base + w * 4 + b] = orvlet_f32_to_fp8_e4m3fn(val);
            }
          }
          """,
        header: fp8MetalHeader,
        ensureRowContiguous: true)
    }
  }

  /// Reconstructs GPU-only FP8 `e4m3fn` V straight from persisted affine INT8 V + scales/biases on
  /// prompt-cache resume.
  static func rebuildFP8VFromInt8(
    vCodes: MLXArray, vScales: MLXArray, vBiases: MLXArray, groupSize: Int = 32
  ) -> MLXArray? {
    guard vCodes.ndim == 4, vScales.ndim == 4, vBiases.ndim == 4,
      vCodes.dtype == .uint32, vScales.dtype == vBiases.dtype,
      [DType.float16, .bfloat16, .float32].contains(vScales.dtype),
      [32, 64, 128].contains(groupSize)
    else { return nil }
    let b = vCodes.dim(0), kvHeads = vCodes.dim(1), seq = vCodes.dim(2)
    let headDim = vCodes.dim(3) * 4
    let groups = headDim / groupSize
    guard b > 0, kvHeads > 0, seq > 0, headDim >= groupSize, headDim.isMultiple(of: groupSize),
      vScales.shape == [b, kvHeads, seq, groups], vBiases.shape == [b, kvHeads, seq, groups]
    else { return nil }

    let totalGroups = b * kvHeads * seq * groups
    let tg = min(256, max(32, totalGroups))
    let gridX = ((totalGroups + tg - 1) / tg) * tg
    let kernel = rebuildFP8Kernel(headDim: headDim, groupSize: groupSize, dtype: vScales.dtype)
    let outs = kernel(
      [vCodes, vScales, vBiases],
      grid: (gridX, 1, 1),
      threadGroup: (tg, 1, 1),
      outputShapes: [[b, kvHeads, seq, headDim]],
      outputDTypes: [.uint8])
    return outs[0]
  }

  // MARK: - 3. 16 KB Threadgroup Scratchpad Coalesced Q·K (`orvlet_attn_qk8_tg_coalesced`)

  /// Shared exact group-wise INT8 Q·K dot-product body used by both the 16 KB scratchpad kernel and
  /// the direct non-scratchpad reference so both evaluate identical IEEE operations in identical order.
  private static func qk8DotExpression(groups: Int, wordsPerGroup: Int, groupSize: Int) -> String {
    """
      float acc = 0.0f;
      for (int g = 0; g < \(groups); g++) {
        const float q_sc = float(qs[q_gbase + g]);
        const float q_bi = float(qb[q_gbase + g]);
        const float k_sc = float(ks[k_gbase + g]);
        const float k_bi = float(kb[k_gbase + g]);
        uint dot_i = 0u;
        uint qsum_i = 0u;
        uint ksum_i = 0u;
        for (int w = 0; w < \(wordsPerGroup); w++) {
          const uint qw_word = qw[q_wbase + g * \(wordsPerGroup) + w];
          const uint kw_word = kw[k_wbase + g * \(wordsPerGroup) + w];
          const uint q0 = qw_word & 0xFFu;
          const uint q1 = (qw_word >> 8) & 0xFFu;
          const uint q2 = (qw_word >> 16) & 0xFFu;
          const uint q3 = (qw_word >> 24) & 0xFFu;
          const uint k0 = kw_word & 0xFFu;
          const uint k1 = (kw_word >> 8) & 0xFFu;
          const uint k2 = (kw_word >> 16) & 0xFFu;
          const uint k3 = (kw_word >> 24) & 0xFFu;
          dot_i += q0 * k0 + q1 * k1 + q2 * k2 + q3 * k3;
          qsum_i += q0 + q1 + q2 + q3;
          ksum_i += k0 + k1 + k2 + k3;
        }
        const float g_val =
          (q_sc * k_sc) * float(dot_i)
          + (q_sc * k_bi) * float(qsum_i)
          + (q_bi * k_sc) * float(ksum_i)
          + float(\(groupSize)) * (q_bi * k_bi);
        acc += g_val;
      }
      const float score_val = acc * scale_buf[0];
    """
  }

  private static func qkCoalescedKernel(
    headDim: Int, groupSize: Int, repeats: Int, dtype: DType
  ) -> MLXFast.MLXFastKernel {
    let key = "qk8_tg_coalesced_d\(headDim)_g\(groupSize)_r\(repeats)_\(dtypeTag(dtype))"
    return cached(key) {
      let groups = headDim / groupSize
      let wordsPerGroup = groupSize / 4
      let words = headDim / 4
      return MLXFast.metalKernel(
        name: "orvlet_attn_qk8_tg_coalesced_d\(headDim)_g\(groupSize)_r\(repeats)_\(dtypeTag(dtype))",
        inputNames: ["qw", "qs", "qb", "kw", "ks", "kb", "scale_buf"],
        outputNames: ["scores"],
        source: """
          constexpr int TILE_Q = \(qkScratchpadTileQ);
          constexpr int TILE_K = \(qkScratchpadTileK);
          constexpr int WORDS = \(words);
          constexpr int GROUPS = \(groups);
          constexpr int REPEATS = \(repeats);

          // Exact 16 KB on-chip threadgroup scratchpad: 64 * 64 * 4 bytes = 16,384 bytes.
          threadgroup float tg_scores[TILE_Q * TILE_K];

          const int tile_k = int(threadgroup_position_in_grid.x) * TILE_K;
          const int tile_q = int(threadgroup_position_in_grid.y) * TILE_Q;
          const int bh_q = int(threadgroup_position_in_grid.z);
          const int lx = int(thread_position_in_threadgroup.x);
          const int ly = int(thread_position_in_threadgroup.y);
          const int tid = ly * 16 + lx;

          const int Q_LEN = int(qw_shape[2]);
          const int K_LEN = int(kw_shape[2]);
          const int Q_HEADS = int(qw_shape[1]);
          const int KV_HEADS = int(kw_shape[1]);
          const int batch = bh_q / Q_HEADS;
          const int qh = bh_q % Q_HEADS;
          const int kvh = qh / REPEATS;
          const int bh_k = batch * KV_HEADS + kvh;

          // Stage 1: Compute 4x4 tiled sub-blocks per thread into the 16 KB scratchpad.
          for (int sq = 0; sq < 4; sq++) {
            const int local_q = ly * 4 + sq;
            const int gq = tile_q + local_q;
            for (int sk = 0; sk < 4; sk++) {
              const int local_k = lx * 4 + sk;
              const int gk = tile_k + local_k;
              if (gq < Q_LEN && gk < K_LEN) {
                const long q_row = long(bh_q) * Q_LEN + gq;
                const long k_row = long(bh_k) * K_LEN + gk;
                const long q_wbase = q_row * WORDS;
                const long k_wbase = k_row * WORDS;
                const long q_gbase = q_row * GROUPS;
                const long k_gbase = k_row * GROUPS;
                \(qk8DotExpression(groups: groups, wordsPerGroup: wordsPerGroup, groupSize: groupSize))
                tg_scores[local_q * TILE_K + local_k] = score_val;
              }
            }
          }

          threadgroup_barrier(mem_flags::mem_threadgroup);

          // Stage 2: Reorder & flush contiguous row-major bursts (adjacent lanes write adjacent K).
          for (int idx = tid; idx < TILE_Q * TILE_K; idx += 256) {
            const int local_q = idx / TILE_K;
            const int local_k = idx % TILE_K;
            const int gq = tile_q + local_q;
            const int gk = tile_k + local_k;
            if (gq < Q_LEN && gk < K_LEN) {
              scores[(long(bh_q) * Q_LEN + gq) * K_LEN + gk] = tg_scores[idx];
            }
          }
          """,
        ensureRowContiguous: true)
    }
  }

  private static func qkDirectReferenceKernel(
    headDim: Int, groupSize: Int, repeats: Int, dtype: DType
  ) -> MLXFast.MLXFastKernel {
    let key = "qk8_direct_ref_d\(headDim)_g\(groupSize)_r\(repeats)_\(dtypeTag(dtype))"
    return cached(key) {
      let groups = headDim / groupSize
      let wordsPerGroup = groupSize / 4
      let words = headDim / 4
      return MLXFast.metalKernel(
        name: "orvlet_attn_qk8_direct_ref_d\(headDim)_g\(groupSize)_r\(repeats)_\(dtypeTag(dtype))",
        inputNames: ["qw", "qs", "qb", "kw", "ks", "kb", "scale_buf"],
        outputNames: ["scores"],
        source: """
          constexpr int WORDS = \(words);
          constexpr int GROUPS = \(groups);
          constexpr int REPEATS = \(repeats);

          const int gk = int(thread_position_in_grid.x);
          const int gq = int(thread_position_in_grid.y);
          const int bh_q = int(thread_position_in_grid.z);
          const int Q_LEN = int(qw_shape[2]);
          const int K_LEN = int(kw_shape[2]);
          if (gq >= Q_LEN || gk >= K_LEN) { return; }

          const int Q_HEADS = int(qw_shape[1]);
          const int KV_HEADS = int(kw_shape[1]);
          const int batch = bh_q / Q_HEADS;
          const int qh = bh_q % Q_HEADS;
          const int kvh = qh / REPEATS;
          const int bh_k = batch * KV_HEADS + kvh;

          const long q_row = long(bh_q) * Q_LEN + gq;
          const long k_row = long(bh_k) * K_LEN + gk;
          const long q_wbase = q_row * WORDS;
          const long k_wbase = k_row * WORDS;
          const long q_gbase = q_row * GROUPS;
          const long k_gbase = k_row * GROUPS;
          \(qk8DotExpression(groups: groups, wordsPerGroup: wordsPerGroup, groupSize: groupSize))
          scores[(long(bh_q) * Q_LEN + gq) * K_LEN + gk] = score_val;
          """,
        ensureRowContiguous: true)
    }
  }

  /// Computes INT8 `Q·K` scores using the 16 KB on-chip threadgroup scratchpad for coalesced
  /// row-major write-back with fused Q/K group scales. Provably bit-exact vs `qkInt8DirectReference`.
  static func qkInt8ThreadgroupCoalesced(
    queries: QuantizedInt8Tensor, keys: QuantizedInt8Tensor, scale: Float
  ) -> MLXArray? {
    runQKInt8(queries: queries, keys: keys, scale: scale, useScratchpad: true)
  }

  /// Direct non-scratchpad reference kernel for strict bit-exactness verification (`maxAbsDiff == 0`).
  static func qkInt8DirectReference(
    queries: QuantizedInt8Tensor, keys: QuantizedInt8Tensor, scale: Float
  ) -> MLXArray? {
    runQKInt8(queries: queries, keys: keys, scale: scale, useScratchpad: false)
  }

  private static func runQKInt8(
    queries: QuantizedInt8Tensor, keys: QuantizedInt8Tensor, scale: Float, useScratchpad: Bool
  ) -> MLXArray? {
    guard queries.groupSize == keys.groupSize, [32, 64, 128].contains(queries.groupSize),
      queries.codes.ndim == 4, keys.codes.ndim == 4,
      queries.codes.dtype == .uint32, keys.codes.dtype == .uint32,
      queries.scales.dtype == keys.scales.dtype,
      queries.codes.dim(0) == keys.codes.dim(0),
      queries.codes.dim(3) == keys.codes.dim(3)
    else { return nil }
    let b = queries.codes.dim(0)
    let qHeads = queries.codes.dim(1), kvHeads = keys.codes.dim(1)
    let qLen = queries.codes.dim(2), kLen = keys.codes.dim(2)
    let headDim = queries.codes.dim(3) * 4
    guard b > 0, qHeads > 0, kvHeads > 0, qHeads % kvHeads == 0, qLen > 0, kLen > 0,
      headDim >= queries.groupSize, headDim.isMultiple(of: queries.groupSize)
    else { return nil }
    let repeats = qHeads / kvHeads
    let scaleBuf = MLXArray([scale])
    let bhQ = b * qHeads

    if useScratchpad {
      let tilesK = (kLen + qkScratchpadTileK - 1) / qkScratchpadTileK
      let tilesQ = (qLen + qkScratchpadTileQ - 1) / qkScratchpadTileQ
      let kernel = qkCoalescedKernel(
        headDim: headDim, groupSize: queries.groupSize, repeats: repeats, dtype: queries.scales.dtype)
      let outs = kernel(
        [queries.codes, queries.scales, queries.biases, keys.codes, keys.scales, keys.biases, scaleBuf],
        grid: (tilesK * 16, tilesQ * 16, bhQ),
        threadGroup: (16, 16, 1),
        outputShapes: [[b, qHeads, qLen, kLen]],
        outputDTypes: [.float32])
      return outs[0]
    } else {
      let tgX = 16, tgY = 16
      let gridX = ((kLen + tgX - 1) / tgX) * tgX
      let gridY = ((qLen + tgY - 1) / tgY) * tgY
      let kernel = qkDirectReferenceKernel(
        headDim: headDim, groupSize: queries.groupSize, repeats: repeats, dtype: queries.scales.dtype)
      let outs = kernel(
        [queries.codes, queries.scales, queries.biases, keys.codes, keys.scales, keys.biases, scaleBuf],
        grid: (gridX, gridY, bhQ),
        threadGroup: (tgX, tgY, 1),
        outputShapes: [[b, qHeads, qLen, kLen]],
        outputDTypes: [.float32])
      return outs[0]
    }
  }

  // MARK: - 4. GQA Multi-Head Shared-KV INT8-K / FP8-V Attention (`orvlet_hybrid_int8k_fp8v_gqa_attn`)

  private static func gqaKernel(
    headDim: Int, groupSize: Int, repeats: Int, simdgroups: Int, causal: Bool,
    scaleDType: DType, outDType: DType
  ) -> MLXFast.MLXFastKernel {
    let key = "gqa_i8k_fp8v_d\(headDim)_g\(groupSize)_r\(repeats)_s\(simdgroups)_c\(causal ? 1 : 0)_\(dtypeTag(scaleDType))_\(dtypeTag(outDType))"
    return cached(key) {
      let outType = metalType(outDType)
      let dpl = headDim / 32
      let wpl = max(1, dpl / 4)
      let lanesPerWord = dpl < 4 ? (4 / dpl) : 1
      let words = headDim / 4
      let groups = headDim / groupSize
      return MLXFast.metalKernel(
        name: "orvlet_hybrid_int8k_fp8v_gqa_attn_d\(headDim)_g\(groupSize)_r\(repeats)_s\(simdgroups)_c\(causal ? 1 : 0)_\(dtypeTag(outDType))",
        inputNames: ["q", "kw", "ks", "kb", "vfp8"],
        outputNames: ["out"],
        source: """
          typedef \(outType) OUT_T;
          constexpr int HEAD_DIM = \(headDim);
          constexpr int GROUP = \(groupSize);
          constexpr int GROUPS = \(groups);
          constexpr int WORDS = \(words);
          constexpr int REPEATS = \(repeats);
          constexpr int NSG = \(simdgroups);
          constexpr int DPL = \(dpl);
          constexpr int WPL = \(wpl);
          constexpr int LANES_PER_WORD = \(lanesPerWord);
          constexpr bool CAUSAL = \(causal ? "true" : "false");
          constexpr float NEG = -1.0e30f;

          const uint lane = thread_index_in_simdgroup;
          const int sg = int(thread_position_in_threadgroup.y);
          const int kv_head = int(threadgroup_position_in_grid.x);
          const int q_row = int(threadgroup_position_in_grid.y);
          const int batch = int(threadgroup_position_in_grid.z);

          const int Q_HEADS = int(q_shape[1]);
          const int Q_LEN = int(q_shape[2]);
          const int KV_HEADS = int(kw_shape[1]);
          const int K_LEN = int(kw_shape[2]);

          const int causal_limit = CAUSAL ? min(K_LEN, K_LEN - Q_LEN + q_row + 1) : K_LEN;
          const int sub = (causal_limit + NSG - 1) / NSG;
          const int lo = min(causal_limit, sg * sub);
          const int hi = min(causal_limit, lo + sub);

          const int elem_off = int(lane) * DPL;
          const int gidx = elem_off / GROUP;
          const int word_off = elem_off / 4;
          const int sub_shift = (int(lane) % LANES_PER_WORD) * DPL * 8;

          // Load all REPEATS query heads sharing this KV head into registers once.
          float qv[REPEATS][DPL];
          float qsum[REPEATS];
          for (int r = 0; r < REPEATS; r++) {
            const int qh = kv_head * REPEATS + r;
            const long q_base = ((long(batch) * Q_HEADS + qh) * Q_LEN + q_row) * HEAD_DIM + elem_off;
            float s = 0.0f;
            for (int i = 0; i < DPL; i++) {
              float val = q[q_base + i];
              qv[r][i] = val;
              s += val;
            }
            qsum[r] = s;
          }

          float m[REPEATS];
          float l[REPEATS];
          float o[REPEATS][DPL];
          for (int r = 0; r < REPEATS; r++) {
            m[r] = NEG;
            l[r] = 0.0f;
            for (int i = 0; i < DPL; i++) { o[r][i] = 0.0f; }
          }

          const long kv_head_row_base = (long(batch) * KV_HEADS + kv_head) * K_LEN;

          // Single shared pass over INT8 K + FP8 V serving ALL REPEATS query heads simultaneously.
          for (int t = lo; t < hi; t++) {
            const long row_idx = kv_head_row_base + t;
            const long kw_base = row_idx * WORDS + word_off;
            const long kg_base = row_idx * GROUPS + gidx;
            const long vf_base = row_idx * HEAD_DIM + elem_off;

            float kc[DPL];
            if (DPL < 4) {
              const uint packed = kw[kw_base] >> sub_shift;
              for (int b = 0; b < DPL; b++) { kc[b] = float((packed >> (b * 8)) & 0xFFu); }
            } else {
              for (int w = 0; w < WPL; w++) {
                const uint packed = kw[kw_base + w];
                for (int b = 0; b < 4; b++) {
                  kc[w * 4 + b] = float((packed >> (b * 8)) & 0xFFu);
                }
              }
            }
            const float ksc = float(ks[kg_base]);
            const float kbi = float(kb[kg_base]);

            float vv[DPL];
            for (int i = 0; i < DPL; i++) {
              vv[i] = orvlet_fp8_e4m3fn_to_f32(vfp8[vf_base + i]);
            }

            for (int r = 0; r < REPEATS; r++) {
              float dot = 0.0f;
              for (int i = 0; i < DPL; i++) { dot = fma(qv[r][i], kc[i], dot); }
              const float score = simd_sum(fma(ksc, dot, kbi * qsum[r]));
              const float new_max = max(m[r], score);
              const float factor = exp2(m[r] - new_max);
              const float p_f32 = exp2(score - new_max);
              // Quantize probability P through OCP FP8 e4m3fn using an exact 2^8 exponent shift
              // (p_f32 in [0, 1] -> [0, 256] < 448 max finite) to preserve full normal precision
              // down to 2^-14 before P·V accumulation in FP32.
              const float p_fp8 = orvlet_fp8_e4m3fn_to_f32(orvlet_f32_to_fp8_e4m3fn(p_f32 * 256.0f)) * (1.0f / 256.0f);
              l[r] = l[r] * factor + p_fp8;
              m[r] = new_max;
              for (int i = 0; i < DPL; i++) {
                o[r][i] = fma(p_fp8, vv[i], o[r][i] * factor);
              }
            }
          }

          if (NSG == 1) {
            for (int r = 0; r < REPEATS; r++) {
              const int qh = kv_head * REPEATS + r;
              const long out_base = ((long(batch) * Q_HEADS + qh) * Q_LEN + q_row) * HEAD_DIM + elem_off;
              const float inv = (l[r] > 0.0f) ? (1.0f / l[r]) : 0.0f;
              for (int i = 0; i < DPL; i++) {
                out[out_base + i] = static_cast<OUT_T>(o[r][i] * inv);
              }
            }
            return;
          }

          threadgroup float o_sh[NSG * REPEATS * HEAD_DIM];
          threadgroup float m_sh[NSG * REPEATS];
          threadgroup float l_sh[NSG * REPEATS];
          for (int r = 0; r < REPEATS; r++) {
            for (int i = 0; i < DPL; i++) {
              o_sh[(sg * REPEATS + r) * HEAD_DIM + elem_off + i] = o[r][i];
            }
            if (lane == 0) {
              m_sh[sg * REPEATS + r] = m[r];
              l_sh[sg * REPEATS + r] = l[r];
            }
          }
          threadgroup_barrier(mem_flags::mem_threadgroup);

          const int tid = sg * 32 + int(lane);
          for (int idx = tid; idx < REPEATS * HEAD_DIM; idx += NSG * 32) {
            const int r = idx / HEAD_DIM;
            const int d = idx % HEAD_DIM;
            float gmax = NEG;
            for (int s = 0; s < NSG; s++) { gmax = max(gmax, m_sh[s * REPEATS + r]); }
            float acc = 0.0f;
            float denom = 0.0f;
            for (int s = 0; s < NSG; s++) {
              const float w = fast::exp2(m_sh[s * REPEATS + r] - gmax);
              acc += w * o_sh[(s * REPEATS + r) * HEAD_DIM + d];
              denom += w * l_sh[s * REPEATS + r];
            }
            const int qh = kv_head * REPEATS + r;
            const long out_idx = ((long(batch) * Q_HEADS + qh) * Q_LEN + q_row) * HEAD_DIM + d;
            out[out_idx] = static_cast<OUT_T>(denom > 0.0f ? (acc / denom) : 0.0f);
          }
          """,
        header: fp8MetalHeader,
        ensureRowContiguous: true)
    }
  }

  /// Fused multi-head GQA attention reading INT8 K and FP8 `e4m3fn` V ONCE across all
  /// `repeats = queryHeads / kvHeads` query heads with FP8 softmax probabilities into FP32 accumulation.
  /// Returns `nil` when the shape is outside coverage so callers can fall back cleanly.
  static func gqaHybridAttention(
    queries: MLXArray,
    kCodes: MLXArray, kScales: MLXArray, kBiases: MLXArray,
    vFP8: MLXArray,
    scale: Float,
    groupSize: Int = 32,
    causal: Bool = false,
    recordTelemetry: Bool = true
  ) -> GQAAttentionResult? {
    guard queries.ndim == 4, kCodes.ndim == 4, kScales.ndim == 4, kBiases.ndim == 4, vFP8.ndim == 4,
      kCodes.dtype == .uint32, vFP8.dtype == .uint8,
      kScales.dtype == kBiases.dtype,
      [DType.float16, .bfloat16, .float32].contains(queries.dtype),
      [32, 64, 128].contains(groupSize)
    else { return nil }

    let b = queries.dim(0), queryHeads = queries.dim(1), qLen = queries.dim(2), headDim = queries.dim(3)
    let kvHeads = kCodes.dim(1), kLen = kCodes.dim(2)
    guard b > 0, queryHeads > 0, kvHeads > 0, qLen > 0, kLen > 0,
      queryHeads % kvHeads == 0,
      [64, 128, 256].contains(headDim), headDim >= groupSize, headDim.isMultiple(of: groupSize),
      kCodes.dim(0) == b, kCodes.dim(3) * 4 == headDim,
      kScales.shape == [b, kvHeads, kLen, headDim / groupSize],
      kBiases.shape == [b, kvHeads, kLen, headDim / groupSize],
      vFP8.shape == [b, kvHeads, kLen, headDim],
      !causal || kLen >= qLen
    else { return nil }

    let repeats = queryHeads / kvHeads
    guard (1...16).contains(repeats) else { return nil }

    // Choose simdgroup count within the 28 KB threadgroup memory envelope.
    var simdgroups = kLen >= 256 ? 4 : (kLen >= 64 ? 2 : 1)
    while simdgroups > 1 && simdgroups * repeats * headDim * 4 > 28_672 {
      simdgroups /= 2
    }

    let log2e: Float = 1.4426950408889634
    let qScaled = queries.asType(.float32) * (scale * log2e)
    let kernel = gqaKernel(
      headDim: headDim, groupSize: groupSize, repeats: repeats, simdgroups: simdgroups,
      causal: causal, scaleDType: kScales.dtype, outDType: queries.dtype)
    let outs = kernel(
      [qScaled, kCodes, kScales, kBiases, vFP8],
      grid: (32 * kvHeads, simdgroups * qLen, b),
      threadGroup: (32, simdgroups, 1),
      outputShapes: [[b, queryHeads, qLen, headDim]],
      outputDTypes: [queries.dtype])

    let vBytesSaved = b * kvHeads * kLen * headDim  // 2 B (FP16) - 1 B (FP8) = 1 B saved/elem
    let readReduction = Double(repeats)
    if recordTelemetry {
      NativeHybridANEGPUAccelerator.shared.recordFP8AttentionStats(
        vBytesSaved: UInt64(vBytesSaved), gqaReadReduction: readReduction)
    }
    return GQAAttentionResult(
      output: outs[0],
      vBytesSaved: vBytesSaved,
      gqaReadReductionFactor: readReduction,
      usedFP8ValueIsland: true)
  }

  /// Convenience FP32 reference scaled dot-product attention for GQA verification tests and fallback.
  static func fp32ReferenceAttention(
    queries: MLXArray, keys: MLXArray, values: MLXArray, scale: Float, causal: Bool = false
  ) -> MLXArray {
    let b = queries.dim(0), qHeads = queries.dim(1), qLen = queries.dim(2), headDim = queries.dim(3)
    let kvHeads = keys.dim(1), kLen = keys.dim(2)
    let repeats = qHeads / kvHeads
    let q32 = queries.asType(.float32)
    let k32 = keys.asType(.float32)
    let v32 = values.asType(.float32)
    let kExp: MLXArray
    let vExp: MLXArray
    if repeats == 1 {
      kExp = k32
      vExp = v32
    } else {
      kExp = MLX.repeated(k32, count: repeats, axis: 1)
      vExp = MLX.repeated(v32, count: repeats, axis: 1)
    }
    var scores = MLX.matmul(q32, kExp.transposed(0, 1, 3, 2)) * scale
    if causal {
      let qPos = MLXArray(Int32(kLen - qLen)..<Int32(kLen)).reshaped([1, 1, qLen, 1])
      let kPos = MLXArray(Int32(0)..<Int32(kLen)).reshaped([1, 1, 1, kLen])
      let mask = kPos .> qPos
      scores = MLX.which(mask, MLXArray(Float(-1.0e30)), scores)
    }
    let probs = MLX.softmax(scores, axis: -1)
    let out = MLX.matmul(probs, vExp)
    precondition(out.shape == [b, qHeads, qLen, headDim])
    return out
  }
}
