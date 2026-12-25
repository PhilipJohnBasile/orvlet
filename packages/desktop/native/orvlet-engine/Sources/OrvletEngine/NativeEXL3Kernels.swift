// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Metal decode of the EXL3 trellis format (exllamav3@151539c7, MIT); see
// specs/exl3-sushi-packs.md. Independent implementation.

import Foundation
import MLX

/// Metal kernels for EXL3 banks. Every launch passes the total thread count as
/// `grid` (MLX `metalKernel` semantics), so partial threadgroups are guarded.
final class NativeEXL3Kernels: @unchecked Sendable {
  static let shared = NativeEXL3Kernels()

  /// Codeword extraction and codebook decode shared by every kernel; the
  /// Swift oracle is `NativeEXL3Reference`.
  private static let header = """
    inline uint orvlet_exl3_codeword(const device uint16_t* tile, uint n, uint p) {
        uint total = 16u * n;
        uint words = n >> 1;
        uint end = (((p + 1u) * n) >> 4) + total;
        uint first = (end - 16u) >> 5;
        uint last = (end - 1u) >> 5;
        uint shift = (last + 1u) * 32u - end;
        uint i0 = first % words, i1 = last % words;
        uint a = uint(tile[2u * i0]) | (uint(tile[2u * i0 + 1u]) << 16);
        uint b = uint(tile[2u * i1]) | (uint(tile[2u * i1 + 1u]) << 16);
        ulong merged = (ulong(a) << 32) | ulong(b);
        return uint(merged >> shift) & 0xffffu;
    }
    inline uint orvlet_exl3_slot(uint r, uint c) {
        return (((c & 7u) << 2) + ((r & 7u) >> 1)) * 8u + ((c >> 3) << 2) + ((r >> 3) << 1) + (r & 1u);
    }
    inline half orvlet_exl3_value(uint cw, uint mask, int codebook) {
        cw &= mask;
        if (codebook == 1) {
            uint x = ((cw * 0xCBAC1FEDu) & 0x8fff8fffu) ^ 0x3b603b60u;
            float lo = float(as_type<half>(ushort(x & 0xffffu)));
            float hi = float(as_type<half>(ushort(x >> 16)));
            return half(lo + hi);
        }
        uint x = cw * 0x83DCD12Du;
        uint sum = (x & 0xffu) + ((x >> 8) & 0xffu) + ((x >> 16) & 0xffu) + (x >> 24) + 0x6400u;
        float h = float(as_type<half>(ushort(sum)));
        return half(h * float(as_type<half>(ushort(0x1eee))) + float(as_type<half>(ushort(0xc931))));
    }
    """

  /// One expert's inner matrix `[IN, OUT]` as f16 (test oracle and the
  /// dequantized fallback). Thread per weight.
  private let dequantKernel = MLXFast.metalKernel(
    name: "orvlet_exl3_dequant_v1", inputNames: ["trellis", "expert"], outputNames: ["out"],
    source: """
      uint gid = thread_position_in_grid.x;
      if (gid >= uint(IN * OUT)) return;
      uint k = gid / uint(OUT), o = gid % uint(OUT);
      uint e = expert[0];
      if (e >= uint(EXPERTS)) { out[gid] = half(NAN); return; }
      uint tile = (e * uint(IN / 16) + k / 16u) * uint(OUT / 16) + o / 16u;
      const device uint16_t* t = trellis + size_t(tile) * uint(N);
      uint cw = orvlet_exl3_codeword(t, uint(N), orvlet_exl3_slot(k % 16u, o % 16u));
      out[gid] = orvlet_exl3_value(cw, uint(MASK), CODEBOOK);
      """, header: header, ensureRowContiguous: true)

  /// Inner GEMV over gathered rows: `out[row, o] = sum_k x[row, k] W0[e_row][k, o]`.
  /// One simdgroup per output element; lanes split the 16-row k tiles and
  /// reduce with `simd_sum` in F32.
  private let gemvKernel = MLXFast.metalKernel(
    name: "orvlet_exl3_inner_gemv_v1", inputNames: ["x", "trellis", "experts"], outputNames: ["out"],
    source: """
      uint gid = thread_position_in_grid.x;
      uint item = gid >> 5;
      uint lane = thread_index_in_simdgroup;
      bool live = item < uint(ROWS * OUT);
      uint row = live ? item / uint(OUT) : 0u;
      uint o = live ? item % uint(OUT) : 0u;
      uint e = live ? experts[row] : 0u;
      bool valid = live && e < uint(EXPERTS);
      float acc = 0.0f;
      if (valid) {
          const device float* xr = x + size_t(row) * uint(IN);
          uint c = o % 16u;
          size_t base = (size_t(e) * uint(IN / 16)) * uint(OUT / 16) + o / 16u;
          for (uint tk = lane; tk < uint(IN / 16); tk += 32u) {
              const device uint16_t* t = trellis + (base + size_t(tk) * uint(OUT / 16)) * uint(N);
              for (uint r = 0; r < 16u; ++r) {
                  uint cw = orvlet_exl3_codeword(t, uint(N), orvlet_exl3_slot(r, c));
                  acc += xr[tk * 16u + r] * float(orvlet_exl3_value(cw, uint(MASK), CODEBOOK));
              }
          }
      }
      float total = simd_sum(acc);
      if (live && lane == 0) out[item] = valid ? total : NAN;
      """, header: header, ensureRowContiguous: true)

  /// Per-row H128 with the expert's channel scale: mode 0 scales then rotates
  /// (`suh` side), mode 1 rotates then scales (`svh` side). Thread per block.
  private let rotateKernel = MLXFast.metalKernel(
    name: "orvlet_exl3_h128_v1", inputNames: ["x", "scale", "experts"], outputNames: ["out"],
    source: """
      uint gid = thread_position_in_grid.x;
      if (gid >= uint(ROWS * (DIM / 128))) return;
      uint row = gid / uint(DIM / 128), block = gid % uint(DIM / 128);
      uint e = experts[row];
      size_t offset = size_t(row) * uint(DIM) + block * 128u;
      if (e >= uint(EXPERTS)) { for (uint i = 0; i < 128u; ++i) out[offset + i] = NAN; return; }
      const device half* s = scale + size_t(e) * uint(DIM) + block * 128u;
      float v[128];
      for (uint i = 0; i < 128u; ++i) v[i] = MODE == 0 ? x[offset + i] * float(s[i]) : x[offset + i];
      for (uint h = 1; h < 128u; h <<= 1) {
          for (uint i = 0; i < 128u; i += 2u * h) {
              for (uint j = i; j < i + h; ++j) {
                  float a = v[j], b = v[j + h];
                  v[j] = a + b;
                  v[j + h] = a - b;
              }
          }
      }
      for (uint i = 0; i < 128u; ++i) {
          float r = v[i] * 0.08838834764831845f;
          out[offset + i] = MODE == 0 ? r : r * float(s[i]);
      }
      """, ensureRowContiguous: true)

  private func check(_ condition: Bool, _ message: String) throws {
    if !condition { throw NativeEXL3Error.invalid(message) }
  }

  /// `[E, in/16, out/16, n]` U16 bank, one expert → `[in, out]` F16.
  func dequantize(trellis: MLXArray, expert: Int, decode: NativeEXL3Decode) throws -> MLXArray {
    try check(trellis.ndim == 4 && trellis.dtype == .uint16 && (0..<trellis.dim(0)).contains(expert),
      "invalid EXL3 dequantize operands")
    let rate = try NativeEXL3Rate(halfwords: trellis.dim(3))
    let input = trellis.dim(1) * 16, output = trellis.dim(2) * 16
    let total = input * output
    return dequantKernel(
      [trellis, MLXArray([UInt32(expert)])],
      template: [("IN", input), ("OUT", output), ("N", rate.halfwords), ("EXPERTS", trellis.dim(0)),
                 ("MASK", Int(decode.mask)), ("CODEBOOK", decode.codebook.kernelIndex)],
      grid: (total, 1, 1), threadGroup: (min(256, total), 1, 1),
      outputShapes: [[input, output]], outputDTypes: [.float16])[0]
  }

  /// Inner GEMV: `x` `[rows, in]` F32, `experts` `[rows]` U32 → `[rows, out]` F32.
  /// Out-of-range expert ids produce NaN rows rather than out-of-bounds reads.
  func innerGEMV(_ x: MLXArray, trellis: MLXArray, experts: MLXArray, decode: NativeEXL3Decode) throws -> MLXArray {
    try check(trellis.ndim == 4 && trellis.dtype == .uint16 && x.ndim == 2 && x.dtype == .float32
      && experts.ndim == 1 && experts.dtype == .uint32 && experts.dim(0) == x.dim(0)
      && x.dim(1) == trellis.dim(1) * 16 && x.dim(0) > 0, "invalid EXL3 GEMV operands")
    let rate = try NativeEXL3Rate(halfwords: trellis.dim(3))
    let rows = x.dim(0), input = x.dim(1), output = trellis.dim(2) * 16
    let total = rows.multipliedReportingOverflow(by: output * 32)
    try check(!total.overflow && total.partialValue <= Int(Int32.max), "EXL3 GEMV grid overflow")
    return gemvKernel(
      [x, trellis, experts],
      template: [("ROWS", rows), ("IN", input), ("OUT", output), ("N", rate.halfwords),
                 ("EXPERTS", trellis.dim(0)), ("MASK", Int(decode.mask)),
                 ("CODEBOOK", decode.codebook.kernelIndex)],
      grid: (total.partialValue, 1, 1), threadGroup: (256, 1, 1),
      outputShapes: [[rows, output]], outputDTypes: [.float32])[0]
  }

  /// H128 rotation of `[rows, dim]` F32 with `scale` `[E, dim]` F16 gathered by
  /// `experts`; `scaleFirst` selects the input (`suh`) side.
  func rotate(_ x: MLXArray, scale: MLXArray, experts: MLXArray, scaleFirst: Bool) throws -> MLXArray {
    try check(x.ndim == 2 && x.dtype == .float32 && scale.ndim == 2 && scale.dtype == .float16
      && scale.dim(1) == x.dim(1) && x.dim(1).isMultiple(of: 128) && experts.dtype == .uint32
      && experts.shape == [x.dim(0)] && x.dim(0) > 0, "invalid EXL3 rotation operands")
    let rows = x.dim(0), dim = x.dim(1), total = rows * (dim / 128)
    return rotateKernel(
      [x, scale, experts],
      template: [("ROWS", rows), ("DIM", dim), ("EXPERTS", scale.dim(0)), ("MODE", scaleFirst ? 0 : 1)],
      grid: (total, 1, 1), threadGroup: (min(64, total), 1, 1),
      outputShapes: [[rows, dim]], outputDTypes: [.float32])[0]
  }
}
