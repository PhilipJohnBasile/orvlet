// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import CryptoKit
import Foundation
import MLX
import MLXLLM
import MLXLMCommon
import MLXNN

/// Fused single-token decode for dense Qwen3 text models (specs/orvlet-engine-megakernel-decode-row-1582.md).
///
/// A decode step of the pinned Qwen3 graph dispatches about twenty-five GPU kernels per layer. This
/// file generates four Metal Shading Language kernels from the loaded model's geometry and runs the
/// 4-bit affine quantized projections inside them, so a layer needs seven dispatches (the attention
/// cache update and the scaled-dot-product attention stay on the pinned MLX operations, which own the
/// cache):
///
/// 1. `orvlet_mk_norm_qkv_rope`: input RMSNorm, the Q, K and V quantized projections, per-head QK
///    RMSNorm and RoPE, one threadgroup per head.
/// 2. `orvlet_mk_qmv_add`: a quantized projection with the residual add as its epilogue (o_proj and
///    down_proj).
/// 3. `orvlet_mk_norm_gate_up_swiglu`: post-attention RMSNorm, the gate and up projections and SwiGLU.
///
/// The weights are read in place; nothing is concatenated or copied. This is a segment fuser, not a
/// single-dispatch whole-step megakernel; the ledger row records that distinction, and the dispatch
/// counts are measured at the Metal compute encoder by the test suite, not counted from source.
enum MegakernelDecode {
  static let environmentKey = "ORVLET_ENGINE_MEGAKERNEL_DECODE"

  /// Opt-in: only the exact value "1" enables the fused path for a load.
  static var requested: Bool { ProcessInfo.processInfo.environment[environmentKey] == "1" }

  /// Threadgroup shapes. `projectionSimdgroups * projectionRows` output rows per threadgroup for the
  /// residual-epilogue projections; `ffnSimdgroups * ffnRows` channels for gate/up/SwiGLU; one
  /// threadgroup per head with `headSimdgroups` simdgroups for the QKV kernel.
  struct Tuning: Codable, Equatable, Sendable {
    var headSimdgroups = 8
    var projectionSimdgroups = 4
    var projectionRows = 2
    var ffnSimdgroups = 8
    var ffnRows = 1

    static let headSimdgroupChoices: Set<Int> = [2, 4, 8, 16]
    static let simdgroupChoices: Set<Int> = [1, 2, 4, 8, 16]
    static let rowRange = 1...8

    /// Why this tuning cannot be generated (control `load` `fusedDecode`, row 1627), or nil.
    var problem: String? {
      if !Self.headSimdgroupChoices.contains(headSimdgroups) { return "fusedDecode.headSimdgroups must be 2, 4, 8 or 16." }
      if !Self.simdgroupChoices.contains(projectionSimdgroups) { return "fusedDecode.projectionSimdgroups must be 1, 2, 4, 8 or 16." }
      if !Self.simdgroupChoices.contains(ffnSimdgroups) { return "fusedDecode.ffnSimdgroups must be 1, 2, 4, 8 or 16." }
      if !Self.rowRange.contains(projectionRows) { return "fusedDecode.projectionRows must be from 1 to 8." }
      if !Self.rowRange.contains(ffnRows) { return "fusedDecode.ffnRows must be from 1 to 8." }
      return nil
    }
  }

  /// One generated kernel's exact Metal source: the shared header, a newline, then the body.
  struct KernelSource: Equatable, Sendable {
    let name: String
    let source: String
    var sha256: String { SHA256.hash(data: Data(source.utf8)).map { String(format: "%02x", $0) }.joined() }
    var bytes: Int { source.utf8.count }
  }

  /// The four kernels' sources for one geometry and tuning, in dispatch order. A pure function of
  /// its inputs: the same engine build, checkpoint geometry and tuning give the same text.
  static func kernelSources(geometry g: Geometry, tuning: Tuning) -> [KernelSource] {
    func full(_ body: String) -> String { header + "\n" + body }
    return [
      KernelSource(name: "orvlet_mk_norm_qkv_rope", source: full(normQKVRopeSource(geometry: g, tuning: tuning))),
      KernelSource(name: "orvlet_mk_o_proj_add", source: full(qmvAddSource(
        inputWidth: g.qWidth, outputWidth: g.hidden, groupSize: g.groupSize, tuning: tuning))),
      KernelSource(name: "orvlet_mk_norm_gate_up_swiglu", source: full(normGateUpSwigluSource(geometry: g, tuning: tuning))),
      KernelSource(name: "orvlet_mk_down_proj_add", source: full(qmvAddSource(
        inputWidth: g.intermediate, outputWidth: g.hidden, groupSize: g.groupSize, tuning: tuning))),
    ]
  }

  struct Geometry: Equatable, Sendable {
    var layers: Int
    var hidden: Int
    var heads: Int
    var kvHeads: Int
    var headDim: Int
    var intermediate: Int
    var rmsEps: Float
    var ropeBase: Float
    var groupSize: Int
    var bits: Int

    var qWidth: Int { heads * headDim }
    var kvWidth: Int { kvHeads * headDim }
  }

  // MARK: Generated source

  /// Helpers shared by the generated kernels: the 4-bit affine dot product of one packed word.
  static let header = """
    inline float orvlet_q4(uint32_t w, const thread float* x) {
      return x[0] * float(w & 0xFu) + x[1] * float((w >> 4) & 0xFu) + x[2] * float((w >> 8) & 0xFu)
        + x[3] * float((w >> 12) & 0xFu) + x[4] * float((w >> 16) & 0xFu) + x[5] * float((w >> 20) & 0xFu)
        + x[6] * float((w >> 24) & 0xFu) + x[7] * float((w >> 28) & 0xFu);
    }
    template <typename T>
    inline float orvlet_row(const device uint32_t* W, const device T* S, const device T* B,
        int row, int k0, int KW, int KG, int GS, const thread float* x, float xsum) {
      uint32_t w = W[row * KW + (k0 >> 3)];
      float sc = float(S[row * KG + k0 / GS]);
      float bi = float(B[row * KG + k0 / GS]);
      return sc * orvlet_q4(w, x) + bi * xsum;
    }
    """

  /// Input RMSNorm over the residual row into threadgroup memory `xs` (MLX's expression: the product
  /// with the weight is taken in the activation dtype), shared by the two normalized kernels.
  private static func normPrologue(width: Int, simdgroups: Int, eps: Float, input: String, weight: String) -> String {
    """
    constexpr int H = \(width);
    constexpr int SGN = \(simdgroups);
    constexpr int TGX = SGN * 32;
    constexpr float EPS = \(eps);
    uint lid = thread_position_in_threadgroup.x;
    uint sg = simdgroup_index_in_threadgroup;
    uint lane = thread_index_in_simdgroup;
    threadgroup T xs[H];
    threadgroup float red[SGN];
    {
      float acc = 0.0f;
      for (int i = int(lid); i < H; i += TGX) {
        float f = float(\(input)[i]);
        acc += f * f;
      }
      acc = simd_sum(acc);
      if (lane == 0) {
        red[sg] = acc;
      }
      threadgroup_barrier(mem_flags::mem_threadgroup);
      float total = 0.0f;
      for (int s = 0; s < SGN; ++s) {
        total += red[s];
      }
      float inv = metal::precise::rsqrt(total / float(H) + EPS);
      for (int i = int(lid); i < H; i += TGX) {
        xs[i] = \(weight)[i] * static_cast<T>(float(\(input)[i]) * inv);
      }
      threadgroup_barrier(mem_flags::mem_threadgroup);
    }
    """
  }

  /// Pre-normalized prologue: loads `x_norm` directly into threadgroup `xs` without recomputing RMSNorm in every threadgroup.
  private static func prenormPrologue(width: Int, simdgroups: Int, input: String) -> String {
    """
    constexpr int H = \(width);
    constexpr int SGN = \(simdgroups);
    constexpr int TGX = SGN * 32;
    uint lid = thread_position_in_threadgroup.x;
    uint sg = simdgroup_index_in_threadgroup;
    uint lane = thread_index_in_simdgroup;
    threadgroup T xs[H];
    threadgroup float red[SGN];
    for (int i = int(lid); i < H; i += TGX) {
      xs[i] = \(input)[i];
    }
    threadgroup_barrier(mem_flags::mem_threadgroup);
    """
  }

  /// Shared body for Q|K|V 4-bit projection, QK RMSNorm, and RoPE after `xs` is populated in threadgroup memory.
  private static func qkvRopeBody(geometry g: Geometry) -> String {
    let half = g.headDim / 2
    return """

      constexpr int D = \(g.headDim);
      constexpr int HALF = \(half);
      constexpr int NH = \(g.heads);
      constexpr int NKV = \(g.kvHeads);
      constexpr int GS = \(g.groupSize);
      constexpr int KW = H / 8;
      constexpr int KG = H / GS;
      constexpr int RPS = D / SGN;
      constexpr float EPS_QKV = \(g.rmsEps);
      constexpr float LOG2_BASE = \(log2(g.ropeBase));
      threadgroup T outv[D];
      uint g = threadgroup_position_in_grid.x;
      const device uint32_t* W;
      const device T* S;
      const device T* B;
      int row0;
      if (g < uint(NH)) {
        W = wq; S = sq; B = bq; row0 = int(g) * D;
      } else if (g < uint(NH + NKV)) {
        W = wk; S = sk; B = bk; row0 = int(g - uint(NH)) * D;
      } else {
        W = wv; S = sv; B = bv; row0 = int(g - uint(NH + NKV)) * D;
      }
      for (int rb = 0; rb < RPS; rb += 4) {
        float a[4] = {0.0f, 0.0f, 0.0f, 0.0f};
        int base = row0 + int(sg) * RPS + rb;
        for (int it = 0; it < H / 256; ++it) {
          int k0 = it * 256 + int(lane) * 8;
          float xv[8];
          float xsum = 0.0f;
          for (int j = 0; j < 8; ++j) {
            xv[j] = float(xs[k0 + j]);
            xsum += xv[j];
          }
          for (int r = 0; r < 4; ++r) {
            a[r] += orvlet_row<T>(W, S, B, base + r, k0, KW, KG, GS, xv, xsum);
          }
        }
        for (int r = 0; r < 4; ++r) {
          float t = simd_sum(a[r]);
          if (lane == 0) {
            outv[int(sg) * RPS + rb + r] = static_cast<T>(t);
          }
        }
      }
      threadgroup_barrier(mem_flags::mem_threadgroup);
      if (g >= uint(NH + NKV)) {
        uint vh = g - uint(NH + NKV);
        for (int i = int(lid); i < D; i += TGX) {
          v_out[vh * D + uint(i)] = outv[i];
        }
        return;
      }
      bool isQ = g < uint(NH);
      const device T* nrm = isQ ? qw : kw;
      float sumsq = 0.0f;
      for (int i = int(lid); i < HALF; i += TGX) {
        float a1 = float(outv[i]);
        float b1 = float(outv[i + HALF]);
        sumsq += a1 * a1 + b1 * b1;
      }
      float part = simd_sum(sumsq);
      if (lane == 0) {
        red[sg] = part;
      }
      threadgroup_barrier(mem_flags::mem_threadgroup);
      float total = 0.0f;
      for (int s = 0; s < SGN; ++s) {
        total += red[s];
      }
      float inv = metal::precise::rsqrt(total / float(D) + EPS_QKV);
      float position = float(offset[0]);
      for (int i = int(lid); i < HALF; i += TGX) {
        float a1 = float(outv[i]);
        float b1 = float(outv[i + HALF]);
        float n1 = float(nrm[i] * static_cast<T>(a1 * inv));
        float n2 = float(nrm[i + HALF] * static_cast<T>(b1 * inv));
        float d = float(i) / float(HALF);
        float inv_freq = metal::exp2(-d * LOG2_BASE);
        float theta = position * inv_freq;
        float c = metal::fast::cos(theta);
        float s = metal::fast::sin(theta);
        float r1 = n1 * c - n2 * s;
        float r2 = n1 * s + n2 * c;
        if (isQ) {
          q_out[g * D + uint(i)] = static_cast<T>(r1);
          q_out[g * D + uint(i + HALF)] = static_cast<T>(r2);
        } else {
          uint kh = g - uint(NH);
          k_out[kh * D + uint(i)] = static_cast<T>(r1);
          k_out[kh * D + uint(i + HALF)] = static_cast<T>(r2);
        }
      }
      """
  }

  /// One threadgroup per head of the Q|K|V row. Input RMSNorm, the head's 4-bit projection rows, then
  /// (Q and K) per-head RMSNorm and non-traditional RoPE with MLX's frequency formula, or (V) a copy.
  static func normQKVRopeSource(geometry g: Geometry, tuning: Tuning) -> String {
    normPrologue(width: g.hidden, simdgroups: tuning.headSimdgroups, eps: g.rmsEps, input: "h", weight: "nw")
      + qkvRopeBody(geometry: g)
  }

  /// Pre-normalized Q|K|V projection + QK RMSNorm + RoPE reading `x_norm` directly without per-threadgroup RMSNorm recomputation.
  static func qkvRopeSource(geometry g: Geometry, tuning: Tuning) -> String {
    prenormPrologue(width: g.hidden, simdgroups: tuning.headSimdgroups, input: "x_norm")
      + qkvRopeBody(geometry: g)
  }

  /// `out = res + (x @ W^T)` for a 4-bit affine projection; the product is rounded to the activation
  /// dtype before the add, as the unfused graph stores it.
  static func qmvAddSource(inputWidth: Int, outputWidth: Int, groupSize: Int, tuning: Tuning) -> String {
    """
    constexpr int K = \(inputWidth);
    constexpr int N = \(outputWidth);
    constexpr int GS = \(groupSize);
    constexpr int SGN = \(tuning.projectionSimdgroups);
    constexpr int ROWS = \(tuning.projectionRows);
    constexpr int KW = K / 8;
    constexpr int KG = K / GS;
    uint sg = simdgroup_index_in_threadgroup;
    uint lane = thread_index_in_simdgroup;
    int base = (int(threadgroup_position_in_grid.x) * SGN + int(sg)) * ROWS;
    if (base >= N) {
      return;
    }
    float a[ROWS];
    for (int r = 0; r < ROWS; ++r) {
      a[r] = 0.0f;
    }
    for (int it = 0; it < K / 256; ++it) {
      int k0 = it * 256 + int(lane) * 8;
      float xv[8];
      float xsum = 0.0f;
      for (int j = 0; j < 8; ++j) {
        xv[j] = float(x[k0 + j]);
        xsum += xv[j];
      }
      for (int r = 0; r < ROWS; ++r) {
        a[r] += orvlet_row<T>(W, S, B, min(base + r, N - 1), k0, KW, KG, GS, xv, xsum);
      }
    }
    for (int r = 0; r < ROWS; ++r) {
      float t = simd_sum(a[r]);
      if (lane == 0 && base + r < N) {
        T product = static_cast<T>(t);
        out[base + r] = static_cast<T>(float(res[base + r]) + float(product));
      }
    }
    """
  }

  /// Shared body for gate and up projections and `silu(gate) * up` after `xs` is populated in threadgroup memory.
  private static func gateUpSwigluBody(geometry g: Geometry, tuning: Tuning) -> String {
    """

      constexpr int I = \(g.intermediate);
      constexpr int GS = \(g.groupSize);
      constexpr int ROWS = \(tuning.ffnRows);
      constexpr int KW = H / 8;
      constexpr int KG = H / GS;
      int base = (int(threadgroup_position_in_grid.x) * SGN + int(sg)) * ROWS;
      if (base >= I) {
        return;
      }
      float ga[ROWS];
      float ua[ROWS];
      for (int r = 0; r < ROWS; ++r) {
        ga[r] = 0.0f;
        ua[r] = 0.0f;
      }
      for (int it = 0; it < H / 256; ++it) {
        int k0 = it * 256 + int(lane) * 8;
        float xv[8];
        float xsum = 0.0f;
        for (int j = 0; j < 8; ++j) {
          xv[j] = float(xs[k0 + j]);
          xsum += xv[j];
        }
        for (int r = 0; r < ROWS; ++r) {
          int row = min(base + r, I - 1);
          ga[r] += orvlet_row<T>(wg, sg_, bg, row, k0, KW, KG, GS, xv, xsum);
          ua[r] += orvlet_row<T>(wu, su, bu, row, k0, KW, KG, GS, xv, xsum);
        }
      }
      for (int r = 0; r < ROWS; ++r) {
        float gt = simd_sum(ga[r]);
        float ut = simd_sum(ua[r]);
        if (lane == 0 && base + r < I) {
          T gate = static_cast<T>(gt);
          T up = static_cast<T>(ut);
          T e = metal::exp(metal::abs(gate));
          T y = static_cast<T>(1) / (static_cast<T>(1) + e);
          T sgm = (gate < static_cast<T>(0)) ? y : static_cast<T>(1) - y;
          T s = gate * sgm;
          out[base + r] = s * up;
        }
      }
      """
  }

  /// Post-attention RMSNorm, the gate and up projections, and `silu(gate) * up` with MLX's sigmoid
  /// expression and activation-dtype rounding after each operation.
  static func normGateUpSwigluSource(geometry g: Geometry, tuning: Tuning) -> String {
    normPrologue(width: g.hidden, simdgroups: tuning.ffnSimdgroups, eps: g.rmsEps, input: "h", weight: "nw")
      + gateUpSwigluBody(geometry: g, tuning: tuning)
  }

  /// Pre-normalized gate/up/SwiGLU reading `x_norm` directly without per-threadgroup RMSNorm recomputation.
  static func gateUpSwigluSource(geometry g: Geometry, tuning: Tuning) -> String {
    prenormPrologue(width: g.hidden, simdgroups: tuning.ffnSimdgroups, input: "x_norm")
      + gateUpSwigluBody(geometry: g, tuning: tuning)
  }

  /// Autotunes `MegakernelDecode.Tuning` using `KernelShapeAutotuner` (preserving explicit environment overrides).
  @discardableResult
  static func autotune(
    geometry g: Geometry, defaultTuning: Tuning = Tuning(),
    with tuner: KernelShapeAutotuner? = KernelShapeAutotuner.fromEnvironment()
  ) -> Tuning {
    let env = ProcessInfo.processInfo.environment
    var base = defaultTuning
    if let hs = env["ORVLET_ENGINE_MK_HEAD_SIMDGROUPS"].flatMap(Int.init), Tuning.headSimdgroupChoices.contains(hs) {
      base.headSimdgroups = hs
    }
    if let ps = env["ORVLET_ENGINE_MK_PROJ_SIMDGROUPS"].flatMap(Int.init), Tuning.simdgroupChoices.contains(ps) {
      base.projectionSimdgroups = ps
    }
    if let pr = env["ORVLET_ENGINE_MK_PROJ_ROWS"].flatMap(Int.init), Tuning.rowRange.contains(pr) {
      base.projectionRows = pr
    }
    if let fs = env["ORVLET_ENGINE_MK_FFN_SIMDGROUPS"].flatMap(Int.init), Tuning.simdgroupChoices.contains(fs) {
      base.ffnSimdgroups = fs
    }
    if let fr = env["ORVLET_ENGINE_MK_FFN_ROWS"].flatMap(Int.init), Tuning.rowRange.contains(fr) {
      base.ffnRows = fr
    }
    guard let tuner else { return base }
    let candidates: [Tuning] = [
      base,
      Tuning(headSimdgroups: 4, projectionSimdgroups: 4, projectionRows: 2, ffnSimdgroups: 8, ffnRows: 1),
      Tuning(headSimdgroups: 8, projectionSimdgroups: 8, projectionRows: 1, ffnSimdgroups: 8, ffnRows: 2),
    ]
    let ids = candidates.map { "h\($0.headSimdgroups)_p\($0.projectionSimdgroups)x\($0.projectionRows)_f\($0.ffnSimdgroups)x\($0.ffnRows)" }
    let x = MLXRandom.normal([1, 1, g.qWidth], key: MLXRandom.key(1582)).asType(.float16)
    let res = MLXRandom.normal([1, 1, g.hidden], key: MLXRandom.key(1583)).asType(.float16)
    let (w, s, b) = MLX.quantized(
      (MLXRandom.normal([g.hidden, g.qWidth], key: MLXRandom.key(1584)) * 0.05).asType(.float16),
      groupSize: g.groupSize, bits: 4)
    let proj = QuantizedProjection(
      weight: w, scales: s, biases: b ?? MLXArray.zeros(like: s),
      groupSize: g.groupSize, bits: 4, inputWidth: g.qWidth, outputWidth: g.hidden)
    let chosenID = tuner.select(
      op: "orvlet_mk_decode", quant: "b\(g.bits)g\(g.groupSize)",
      shape: "h\(g.hidden)_q\(g.qWidth)_i\(g.intermediate)", variants: ids, tolerance: 1e-2
    ) { id in
      let idx = ids.firstIndex(of: id) ?? 0
      let k = Kernels(geometry: g, tuning: candidates[idx])
      return k.oProjectionAdd(x, residual: res, proj)
    }
    return candidates[ids.firstIndex(of: chosenID) ?? 0]
  }

  /// The generated kernels for one geometry. Compilation is deferred by MLX to first use.
  struct Kernels {
    let geometry: Geometry
    let tuning: Tuning
    private let qkvKernel: MLXFast.MLXFastKernel
    private let prenormQKVKernel: MLXFast.MLXFastKernel
    private let ffnKernel: MLXFast.MLXFastKernel
    private let prenormFFNKernel: MLXFast.MLXFastKernel
    private let oKernel: MLXFast.MLXFastKernel
    private let downKernel: MLXFast.MLXFastKernel

    init(geometry: Geometry, tuning: Tuning = Tuning()) {
      self.geometry = geometry
      self.tuning = tuning
      qkvKernel = MLXFast.metalKernel(
        name: "orvlet_mk_norm_qkv_rope",
        inputNames: ["h", "nw", "wq", "sq", "bq", "wk", "sk", "bk", "wv", "sv", "bv", "qw", "kw", "offset"],
        outputNames: ["q_out", "k_out", "v_out"],
        source: MegakernelDecode.normQKVRopeSource(geometry: geometry, tuning: tuning),
        header: MegakernelDecode.header, ensureRowContiguous: true)
      prenormQKVKernel = MLXFast.metalKernel(
        name: "orvlet_mk_qkv_rope",
        inputNames: ["x_norm", "wq", "sq", "bq", "wk", "sk", "bk", "wv", "sv", "bv", "qw", "kw", "offset"],
        outputNames: ["q_out", "k_out", "v_out"],
        source: MegakernelDecode.qkvRopeSource(geometry: geometry, tuning: tuning),
        header: MegakernelDecode.header, ensureRowContiguous: true)
      ffnKernel = MLXFast.metalKernel(
        name: "orvlet_mk_norm_gate_up_swiglu",
        inputNames: ["h", "nw", "wg", "sg_", "bg", "wu", "su", "bu"], outputNames: ["out"],
        source: MegakernelDecode.normGateUpSwigluSource(geometry: geometry, tuning: tuning),
        header: MegakernelDecode.header, ensureRowContiguous: true)
      prenormFFNKernel = MLXFast.metalKernel(
        name: "orvlet_mk_gate_up_swiglu",
        inputNames: ["x_norm", "wg", "sg_", "bg", "wu", "su", "bu"], outputNames: ["out"],
        source: MegakernelDecode.gateUpSwigluSource(geometry: geometry, tuning: tuning),
        header: MegakernelDecode.header, ensureRowContiguous: true)
      oKernel = Kernels.projectionKernel(
        name: "orvlet_mk_o_proj_add", input: geometry.qWidth, output: geometry.hidden, geometry: geometry,
        tuning: tuning)
      downKernel = Kernels.projectionKernel(
        name: "orvlet_mk_down_proj_add", input: geometry.intermediate, output: geometry.hidden, geometry: geometry,
        tuning: tuning)
    }

    private static func projectionKernel(
      name: String, input: Int, output: Int, geometry: Geometry, tuning: Tuning
    ) -> MLXFast.MLXFastKernel {
      MLXFast.metalKernel(
        name: name, inputNames: ["x", "res", "W", "S", "B"], outputNames: ["out"],
        source: MegakernelDecode.qmvAddSource(
          inputWidth: input, outputWidth: output, groupSize: geometry.groupSize, tuning: tuning),
        header: MegakernelDecode.header, ensureRowContiguous: true)
    }

    /// Input RMSNorm of the residual row `h` ([1,1,hidden]), the Q/K/V projections, QK norm and RoPE
    /// at cache position `offset`. Returns Q `[1,heads,1,D]`, K and V `[1,kvHeads,1,D]`.
    func normQKVRope(
      _ h: MLXArray, norm: MLXArray, q: QuantizedProjection, k: QuantizedProjection, v: QuantizedProjection,
      qNorm: MLXArray, kNorm: MLXArray, offset: MLXArray
    ) -> (q: MLXArray, k: MLXArray, v: MLXArray) {
      let g = geometry
      let threads = tuning.headSimdgroups * 32
      let out = qkvKernel(
        [h, norm, q.weight, q.scales, q.biases, k.weight, k.scales, k.biases, v.weight, v.scales, v.biases,
          qNorm, kNorm, offset],
        template: [("T", h.dtype)], grid: ((g.heads + 2 * g.kvHeads) * threads, 1, 1), threadGroup: (threads, 1, 1),
        outputShapes: [[1, g.heads, 1, g.headDim], [1, g.kvHeads, 1, g.headDim], [1, g.kvHeads, 1, g.headDim]],
        outputDTypes: [h.dtype, h.dtype, h.dtype])
      return (out[0], out[1], out[2])
    }

    /// Pre-normalized Q/K/V projections, QK norm and RoPE reading `xNorm` (`[1,1,hidden]`) directly without
    /// redundant per-threadgroup RMSNorm recomputation.
    func qkvRope(
      _ xNorm: MLXArray, q: QuantizedProjection, k: QuantizedProjection, v: QuantizedProjection,
      qNorm: MLXArray, kNorm: MLXArray, offset: MLXArray
    ) -> (q: MLXArray, k: MLXArray, v: MLXArray) {
      let g = geometry
      let threads = tuning.headSimdgroups * 32
      let out = prenormQKVKernel(
        [xNorm, q.weight, q.scales, q.biases, k.weight, k.scales, k.biases, v.weight, v.scales, v.biases,
          qNorm, kNorm, offset],
        template: [("T", xNorm.dtype)], grid: ((g.heads + 2 * g.kvHeads) * threads, 1, 1), threadGroup: (threads, 1, 1),
        outputShapes: [[1, g.heads, 1, g.headDim], [1, g.kvHeads, 1, g.headDim], [1, g.kvHeads, 1, g.headDim]],
        outputDTypes: [xNorm.dtype, xNorm.dtype, xNorm.dtype])
      return (out[0], out[1], out[2])
    }

    private func project(_ kernel: MLXFast.MLXFastKernel, _ x: MLXArray, _ residual: MLXArray, _ w: QuantizedProjection)
      -> MLXArray
    {
      let rowsPerGroup = tuning.projectionSimdgroups * tuning.projectionRows
      let groups = (geometry.hidden + rowsPerGroup - 1) / rowsPerGroup
      let threads = tuning.projectionSimdgroups * 32
      return kernel(
        [x, residual, w.weight, w.scales, w.biases], template: [("T", residual.dtype)],
        grid: (groups * threads, 1, 1), threadGroup: (threads, 1, 1), outputShapes: [residual.shape],
        outputDTypes: [residual.dtype])[0]
    }

    /// `residual + o_proj(attended)`; `attended` holds `heads * headDim` values.
    func oProjectionAdd(_ attended: MLXArray, residual: MLXArray, _ w: QuantizedProjection) -> MLXArray {
      project(oKernel, attended, residual, w)
    }

    /// `residual + down_proj(activated)`; `activated` holds `intermediate` values.
    func downProjectionAdd(_ activated: MLXArray, residual: MLXArray, _ w: QuantizedProjection) -> MLXArray {
      project(downKernel, activated, residual, w)
    }

    /// `silu(gate_proj(rmsNorm(h))) * up_proj(rmsNorm(h))`, `intermediate` values.
    func normGateUpSwiglu(_ h: MLXArray, norm: MLXArray, gate: QuantizedProjection, up: QuantizedProjection)
      -> MLXArray
    {
      let g = geometry
      let channels = tuning.ffnSimdgroups * tuning.ffnRows
      let groups = (g.intermediate + channels - 1) / channels
      let threads = tuning.ffnSimdgroups * 32
      return ffnKernel(
        [h, norm, gate.weight, gate.scales, gate.biases, up.weight, up.scales, up.biases],
        template: [("T", h.dtype)], grid: (groups * threads, 1, 1), threadGroup: (threads, 1, 1),
        outputShapes: [[1, 1, g.intermediate]], outputDTypes: [h.dtype])[0]
    }

    /// Pre-normalized `silu(gate_proj(xNorm)) * up_proj(xNorm)` reading `xNorm` directly without
    /// redundant per-threadgroup RMSNorm recomputation.
    func gateUpSwiglu(_ xNorm: MLXArray, gate: QuantizedProjection, up: QuantizedProjection)
      -> MLXArray
    {
      let g = geometry
      let channels = tuning.ffnSimdgroups * tuning.ffnRows
      let groups = (g.intermediate + channels - 1) / channels
      let threads = tuning.ffnSimdgroups * 32
      return prenormFFNKernel(
        [xNorm, gate.weight, gate.scales, gate.biases, up.weight, up.scales, up.biases],
        template: [("T", xNorm.dtype)], grid: (groups * threads, 1, 1), threadGroup: (threads, 1, 1),
        outputShapes: [[1, 1, g.intermediate]], outputDTypes: [xNorm.dtype])[0]
    }
  }

  // MARK: Weights

  struct QuantizedProjection {
    let weight: MLXArray
    let scales: MLXArray
    let biases: MLXArray
    let groupSize: Int
    let bits: Int
    /// Input features (columns of the dense matrix) and output rows.
    let inputWidth: Int
    let outputWidth: Int
  }

  struct LayerWeights {
    let q: QuantizedProjection
    let k: QuantizedProjection
    let v: QuantizedProjection
    let o: QuantizedProjection
    let gate: QuantizedProjection
    let up: QuantizedProjection
    let down: QuantizedProjection
    let inputNorm: MLXArray
    let postNorm: MLXArray
    let qNorm: MLXArray
    let kNorm: MLXArray
  }

  struct Weights {
    let geometry: Geometry
    let layers: [LayerWeights]
    let finalNorm: MLXArray
    let embed: Embedding
    let head: UnaryLayer?
  }

  /// Reads the loaded Qwen3 text model through its public module tree. Returns a reason string when
  /// the model is not supported, so the caller keeps the unfused graph.
  static func extract(from model: any LanguageModel) -> Result<Weights, MegakernelUnsupported> {
    guard type(of: model) == Qwen3Model.self, let module = model as? Module else {
      return .failure(.init("not a dense Qwen3 text model"))
    }
    var modules: [String: Module] = [:]
    for (name, item) in module.namedModules() { modules[name] = item }
    guard let embed = modules["model.embed_tokens"] as? Embedding else { return .failure(.init("no token embedding")) }
    guard let finalNorm = modules["model.norm"] as? RMSNorm else { return .failure(.init("no final norm")) }
    var layerCount = 0
    while modules["model.layers.\(layerCount).self_attn.q_proj"] != nil { layerCount += 1 }
    guard layerCount > 0 else { return .failure(.init("no decoder layers")) }

    func projection(_ key: String) -> QuantizedProjection? {
      guard let layer = modules[key] as? QuantizedLinear, layer.bias == nil, let biases = layer.biases,
        layer.mode == .affine, layer.bits == 4
      else { return nil }
      let (outputWidth, inputWidth) = layer.shape
      return QuantizedProjection(
        weight: layer.weight, scales: layer.scales, biases: biases, groupSize: layer.groupSize, bits: layer.bits,
        inputWidth: inputWidth, outputWidth: outputWidth)
    }

    var layers: [LayerWeights] = []
    var geometry: Geometry?
    for index in 0..<layerCount {
      let p = "model.layers.\(index)."
      guard let q = projection(p + "self_attn.q_proj"), let k = projection(p + "self_attn.k_proj"),
        let v = projection(p + "self_attn.v_proj"), let o = projection(p + "self_attn.o_proj"),
        let gate = projection(p + "mlp.gate_proj"), let up = projection(p + "mlp.up_proj"),
        let down = projection(p + "mlp.down_proj")
      else { return .failure(.init("layer \(index) is not a 4-bit affine-quantized Qwen3 block")) }
      guard let qNorm = modules[p + "self_attn.q_norm"] as? RMSNorm, let kNorm = modules[p + "self_attn.k_norm"] as? RMSNorm,
        let inputNorm = modules[p + "input_layernorm"] as? RMSNorm,
        let postNorm = modules[p + "post_attention_layernorm"] as? RMSNorm
      else { return .failure(.init("layer \(index) is missing a norm")) }
      guard let rope = modules[p + "self_attn.rope"] else { return .failure(.init("layer \(index) has no RoPE module")) }
      guard type(of: rope) == RoPE.self, let ropeBase = Self.ropeParameters(rope) else {
        return .failure(.init("layer \(index) uses a scaled or non-standard RoPE"))
      }
      guard [q, k, v, o, gate, up, down].allSatisfy({ $0.groupSize == q.groupSize }) else {
        return .failure(.init("layer \(index) quantization is not uniform"))
      }
      let headDim = qNorm.weight.dim(0)
      let hidden = q.inputWidth
      let layerGeometry = Geometry(
        layers: layerCount, hidden: hidden, heads: q.outputWidth / headDim, kvHeads: k.outputWidth / headDim,
        headDim: headDim, intermediate: gate.outputWidth, rmsEps: inputNorm.eps, ropeBase: ropeBase,
        groupSize: q.groupSize, bits: q.bits)
      let shapesAgree =
        q.outputWidth % headDim == 0 && k.outputWidth % headDim == 0 && k.outputWidth == v.outputWidth
        && k.inputWidth == q.inputWidth && v.inputWidth == q.inputWidth && gate.inputWidth == q.inputWidth
        && up.inputWidth == q.inputWidth && up.outputWidth == gate.outputWidth
        && o.inputWidth == q.outputWidth && o.outputWidth == hidden && down.inputWidth == gate.outputWidth
        && down.outputWidth == hidden
      guard shapesAgree else { return .failure(.init("layer \(index) has unexpected projection shapes")) }
      if let geometry, geometry != layerGeometry {
        return .failure(.init("layer \(index) differs from layer 0"))
      }
      geometry = layerGeometry
      layers.append(LayerWeights(
        q: q, k: k, v: v, o: o, gate: gate, up: up, down: down, inputNorm: inputNorm.weight,
        postNorm: postNorm.weight, qNorm: qNorm.weight, kNorm: kNorm.weight))
    }
    guard let geometry else { return .failure(.init("no geometry")) }
    guard geometry.headDim % 64 == 0, geometry.headDim <= 256, geometry.hidden % 256 == 0, geometry.hidden <= 4096,
      geometry.qWidth % 256 == 0, geometry.intermediate % 256 == 0, geometry.heads % geometry.kvHeads == 0,
      geometry.groupSize % 8 == 0, 256 % geometry.groupSize == 0 || geometry.groupSize % 256 == 0
    else { return .failure(.init("unsupported head, hidden or group dimension")) }
    let head: UnaryLayer? = (modules["lm_head"] as? UnaryLayer)
    if modules["lm_head"] != nil, head == nil { return .failure(.init("unsupported language-model head")) }
    return .success(Weights(geometry: geometry, layers: layers, finalNorm: finalNorm.weight, embed: embed, head: head))
  }

  /// `RoPE` keeps its parameters private; read them by reflection and accept only the plain
  /// non-traditional, unscaled form whose MSL this file reproduces.
  private static func ropeParameters(_ rope: Module) -> Float? {
    var base: Float?
    var scale: Float?
    var traditional: Bool?
    for child in Mirror(reflecting: rope).children {
      switch child.label {
      case "base": base = child.value as? Float
      case "scale": scale = child.value as? Float
      case "traditional": traditional = child.value as? Bool
      default: break
      }
    }
    guard traditional == false, scale == 1, let base, base > 1 else { return nil }
    return base
  }
}

struct MegakernelUnsupported: Error, Equatable, CustomStringConvertible {
  let reason: String
  init(_ reason: String) { self.reason = reason }
  var description: String { reason }
}

/// Decorates a supported Qwen3 model: single-row single-token decode runs the fused step; everything
/// else (prefill chunks, several rows, unfamiliar caches) forwards to the base unchanged.
final class MegakernelDecodeModel: Module, LanguageModel {
  let base: any LanguageModel
  private let weights: MegakernelDecode.Weights
  private let kernels: MegakernelDecode.Kernels
  private let counters = NativeLockedCount()
  private let fallbackCounters = NativeLockedCount()
  /// Tests only: forces the base graph so one process can compare both paths.
  var forcesBase = false
  /// Controls whether a dedicated 1-threadgroup `MLXFast.rmsNorm` pass produces `x_norm` once per norm
  /// instead of recomputing RMSNorm across all `32..1536` threadgroups. Defaults to `true` unless
  /// `ORVLET_ENGINE_MK_FUSED_RMSNORM=1` is set (for example when checking legacy 7-dispatch-per-layer telemetry).
  var usesSeparateRMSNorm = ProcessInfo.processInfo.environment["ORVLET_ENGINE_MK_FUSED_RMSNORM"] != "1"

  var toolCallFormat: ToolCallFormat? { base.toolCallFormat }
  var reasoningConfig: ReasoningConfig? { base.reasoningConfig }
  var geometry: MegakernelDecode.Geometry { weights.geometry }
  /// Fused decode steps and forwards that used the base graph.
  var fusedSteps: Int { counters.withLock { $0 } }
  var baseForwards: Int { fallbackCounters.withLock { $0 } }
  var tuning: MegakernelDecode.Tuning { kernels.tuning }
  /// The generated kernels this decorator dispatches (specs/orvlet-engine-megakernel-decode-row-1582.md,
  /// "Load option and kernel sources").
  var kernelSources: [MegakernelDecode.KernelSource] { MegakernelDecode.kernelSources(geometry: geometry, tuning: tuning) }

  private init(base: any LanguageModel, weights: MegakernelDecode.Weights, tuning: MegakernelDecode.Tuning) {
    self.base = base
    self.weights = weights
    kernels = MegakernelDecode.Kernels(geometry: weights.geometry, tuning: tuning)
    super.init()
  }

  /// Wraps `model` when it is a supported Qwen3 text model; the reason is returned otherwise.
  static func make(wrapping model: any LanguageModel, tuning: MegakernelDecode.Tuning = .init())
    -> Result<MegakernelDecodeModel, MegakernelUnsupported>
  {
    guard Device.defaultDevice().deviceType == .gpu else { return .failure(.init("no GPU device")) }
    switch MegakernelDecode.extract(from: model) {
    case .failure(let reason): return .failure(reason)
    case .success(let weights): return .success(MegakernelDecodeModel(base: model, weights: weights, tuning: tuning))
    }
  }

  /// The model a plain MLX forward would see, with this decorator removed.
  static func unwrapped(_ model: any LanguageModel) -> any LanguageModel {
    (model as? MegakernelDecodeModel)?.base ?? model
  }

  func sanitize(weights: [String: MLXArray]) -> [String: MLXArray] { base.sanitize(weights: weights) }
  func sanitize(weights: [String: MLXArray], metadata: [String: String]) -> [String: MLXArray] {
    base.sanitize(weights: weights, metadata: metadata)
  }
  func prepare() throws { try base.prepare() }
  func prepare(_ input: LMInput, cache: [KVCache], state: LMOutput.State?, prefill: PrefillParameters) throws
    -> PrepareResult
  {
    try base.prepare(input, cache: cache, state: state, prefill: prefill)
  }
  func newCache(parameters: GenerateParameters?) throws -> [KVCache] { try base.newCache(parameters: parameters) }

  func callAsFunction(_ input: LMInput.Text, cache: [KVCache]?, state: LMOutput.State?) -> LMOutput {
    if let logits = fusedLogits(tokens: input.tokens, cache: cache) {
      return LMOutput(logits: logits)
    }
    fallbackCounters.withLock { $0 += 1 }
    return base(input, cache: cache, state: state)
  }

  func callAsFunction(_ inputs: MLXArray, cache: [KVCache]?) -> MLXArray {
    if let logits = fusedLogits(tokens: inputs, cache: cache) { return logits }
    fallbackCounters.withLock { $0 += 1 }
    return base(inputs, cache: cache)
  }

  /// The fused step, or nil when this call is not a one-row one-token decode over plain caches.
  private func fusedLogits(tokens: MLXArray, cache: [KVCache]?) -> MLXArray? {
    guard !forcesBase, tokens.ndim == 2, tokens.dim(0) == 1, tokens.dim(1) == 1, let cache,
      cache.count == weights.layers.count, cache.allSatisfy({ type(of: $0) == KVCacheSimple.self })
    else { return nil }
    let g = weights.geometry
    var h = weights.embed(tokens)
    let dtype = h.dtype
    guard [.float16, .bfloat16, .float32].contains(dtype), h.shape == [1, 1, g.hidden],
      weights.finalNorm.dtype == dtype, weights.layers.allSatisfy({ Self.matches($0, dtype: dtype) })
    else { return nil }

    let position = cache[0].offset
    // Hoist position and nextPosition allocations out of the per-layer loop (2 allocations per token instead of 2 * numLayers).
    let offsets = MLXArray([Int32(position)])
    let nextOffsets = MLXArray([Int32(position + 1)])
    let attentionScale = Float(pow(Double(g.headDim), -0.5))
    for index in weights.layers.indices {
      let layer = weights.layers[index]
      let kv = cache[index]
      let layerOffset = kv.offset == position ? offsets : (kv.offset == position + 1 ? nextOffsets : MLXArray([Int32(kv.offset)]))
      let rotated: (q: MLXArray, k: MLXArray, v: MLXArray)
      if usesSeparateRMSNorm {
        let xNorm = MLXFast.rmsNorm(h, weight: layer.inputNorm, eps: g.rmsEps)
        rotated = kernels.qkvRope(
          xNorm, q: layer.q, k: layer.k, v: layer.v, qNorm: layer.qNorm, kNorm: layer.kNorm,
          offset: layerOffset)
      } else {
        rotated = kernels.normQKVRope(
          h, norm: layer.inputNorm, q: layer.q, k: layer.k, v: layer.v, qNorm: layer.qNorm, kNorm: layer.kNorm,
          offset: layerOffset)
      }
      let attended = attentionWithCacheUpdate(
        queries: rotated.q, keys: rotated.k, values: rotated.v, cache: kv, scale: attentionScale, mask: .none)
      let afterAttention = kernels.oProjectionAdd(attended, residual: h, layer.o)
      let activated: MLXArray
      if usesSeparateRMSNorm {
        let postNormed = MLXFast.rmsNorm(afterAttention, weight: layer.postNorm, eps: g.rmsEps)
        activated = kernels.gateUpSwiglu(postNormed, gate: layer.gate, up: layer.up)
      } else {
        activated = kernels.normGateUpSwiglu(afterAttention, norm: layer.postNorm, gate: layer.gate, up: layer.up)
      }
      h = kernels.downProjectionAdd(activated, residual: afterAttention, layer.down)
    }
    counters.withLock { $0 += 1 }
    let normed = MLXFast.rmsNorm(h, weight: weights.finalNorm, eps: g.rmsEps)
    if let head = weights.head { return head(normed) }
    return weights.embed.asLinear(normed)
  }

  private static func matches(_ layer: MegakernelDecode.LayerWeights, dtype: DType) -> Bool {
    let projections = [layer.q, layer.k, layer.v, layer.o, layer.gate, layer.up, layer.down]
    return layer.inputNorm.dtype == dtype && layer.postNorm.dtype == dtype && layer.qNorm.dtype == dtype
      && layer.kNorm.dtype == dtype
      && projections.allSatisfy { $0.scales.dtype == dtype && $0.biases.dtype == dtype && $0.weight.dtype == .uint32 }
  }
}

/// Installs the fused-decode decorator on the loaded container when its model is supported, and says
/// on stderr (the engine's diagnostic channel; no request or model content) whether it did.
@discardableResult
func installMegakernelDecode(container: ModelContainer, tuning: MegakernelDecode.Tuning = .init()) async
  -> Result<MegakernelDecodeModel, MegakernelUnsupported>
{
  final class Note: @unchecked Sendable {
    var text = ""
    var result: Result<MegakernelDecodeModel, MegakernelUnsupported> = .failure(.init("not attempted"))
  }
  let note = Note()
  await container.update { context in
    note.result = MegakernelDecodeModel.make(wrapping: context.model, tuning: tuning)
    switch note.result {
    case .success(let fused):
      context.model = fused
      let g = fused.geometry
      note.text = "megakernel decode installed (\(g.layers) layers, hidden \(g.hidden), \(g.bits)-bit group \(g.groupSize))"
    case .failure(let reason):
      note.text = "megakernel decode not installed: \(reason.reason)"
    }
  }
  try? FileHandle.standardError.write(contentsOf: Data("orvlet-engine: \(note.text)\n".utf8))
  return note.result
}
