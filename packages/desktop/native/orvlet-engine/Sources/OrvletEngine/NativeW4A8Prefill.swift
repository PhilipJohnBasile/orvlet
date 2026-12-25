// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import Metal
import MLX
import MLXLMCommon
import MLXNN

/// Opt-in W4A8 (4-bit affine weights, dynamic per-group INT8 activations) prefill GEMM on Apple M5+
/// matrix units (specs/orvlet-engine-w4a8-prefill-row2152.md).
///
/// Strict default-off: stays inactive unless explicitly opted in (`ORVLET_ENGINE_W4A8_PREFILL=1` or
/// `EngineOptions.w4a8Prefill = true`), running on Apple M5+ (`ChipProfile.generation >= 5` with
/// Metal 4 tensor ops), `M >= prefillMinTokens` (128), and the load-time logit-difference safety
/// gate passes. Decode and short sequences (`M < 128`) stay untouched on FP16/BF16.
enum NativeW4A8Prefill {
  /// Minimum sequence rows (`M`) required to engage W4A8 activation quantization and GEMM.
  /// Lowered from 128 to 64 once inline-unpack dense NAX eliminates the transient `[N, K]` global buffer.
  static let prefillMinTokens = 64
  /// Upper row bound where inline threadgroup 4-bit weight unpack beats two-pass `[N, K]` macro-block unpack.
  static let inlineUnpackMaxRows = 384
  static let supportedGroupSizes: Set<Int> = [32, 64]
  static let supportedBits = 4
  static let defaultMaxLogitDifference: Float = 0.5
  static let defaultMeanLogitDifference: Float = 0.05

  /// Process-level option propagated from `EngineOptions.w4a8Prefill` (`hello` / `configure`).
  static let optionEnabled = LockedBox(false)

  /// Deterministic test overrides (never set in production).
  @TaskLocal static var enabledOverride: Bool?
  @TaskLocal static var chipProfileOverride: ChipProfile?

  /// Telemetry and gate outcome recorded at model load / calibration time.
  struct Status: Codable, Sendable, Equatable {
    let optedIn: Bool
    let eligibleChip: Bool
    let active: Bool
    let gatePassed: Bool
    let wrappedLayers: Int
    let probedShapes: Int
    let maxLogitDiff: Float?
    let meanLogitDiff: Float?
    let top1Match: Bool?
    let fallbackReason: String?
  }

  /// Outcome of a single logit-difference safety check.
  struct GateResult: Sendable, Equatable {
    let passed: Bool
    let maxDiff: Float
    let meanDiff: Float
    let top1Match: Bool
    let reason: String?
  }

  /// Tile geometry for `orvlet_w4a8_prefill_gemm_v2`.
  struct TileConfig: Hashable, Sendable {
    let bm: Int
    let bn: Int
    let bk: Int
    let wm: Int
    let wn: Int
    var simdgroups: Int { wm * wn }
    var threads: Int { simdgroups * 32 }
  }

  /// Default tile aligned to the quantization group size (`BK == groupSize`).
  static func defaultTile(k: Int, groupSize: Int = 64) -> TileConfig {
    let bk = supportedGroupSizes.contains(groupSize) ? groupSize : 64
    return TileConfig(bm: 64, bn: 64, bk: bk, wm: 2, wn: 2)
  }

  /// Whether the environment or engine option requests W4A8 prefill.
  static func isOptedIn(
    environment: [String: String] = ProcessInfo.processInfo.environment,
    optionFlag: Bool = optionEnabled.value,
    explicitOverride: Bool? = enabledOverride
  ) -> Bool {
    if let explicitOverride { return explicitOverride }
    return environment["ORVLET_ENGINE_W4A8_PREFILL"] == "1" || optionFlag
  }

  /// Metal 4 tensor ops availability on the active system Metal device.
  static let metal4TensorOpsAvailable: Bool = {
    guard #available(macOS 26.2, *), let device = MTLCreateSystemDefaultDevice() else { return false }
    return device.supportsFamily(.apple10)
  }()

  /// True only on Apple M5+ (generation >= 5, excluding A-series / MacBook Neo) with Metal 4 tensor ops.
  static func isChipEligible(_ profile: ChipProfile = chipProfileOverride ?? .current) -> Bool {
    guard profile.generation >= 5, profile.hasGPUTensorOps else { return false }
    if !profile.simulated && chipProfileOverride == nil {
      return metal4TensorOpsAvailable
    }
    return true
  }

  /// Effective runtime enablement: opted in AND chip-eligible.
  static var isEnabled: Bool {
    isOptedIn() && isChipEligible()
  }

  /// Whether a `QuantizedLinear` or `QuantizedSwitchLinear` shape and quantization layout is eligible for W4A8 prefill.
  /// Supports both 4-bit `.affine` (`groupSize` in `{32, 64}`, `hasBiases == true`) and exact
  /// 4-bit `.mxfp4` (`groupSize == 32`, `hasBiases == false`, E8M0 `uint8` scales, `arXiv:2611.00486`).
  static func supports(
    inputWidth k: Int,
    outputWidth n: Int,
    groupSize: Int,
    bits: Int,
    mode: QuantizationMode = .affine,
    hasBiases: Bool = true,
    hasGlobalScale: Bool = false
  ) -> Bool {
    guard bits == supportedBits,
      !hasGlobalScale,
      k > 0, n > 0,
      n.isMultiple(of: 8)
    else { return false }
    switch mode {
    case .affine:
      return hasBiases && supportedGroupSizes.contains(groupSize) && k.isMultiple(of: max(64, groupSize))
    case .mxfp4:
      return !hasBiases && groupSize == 32 && k.isMultiple(of: 64)
    default:
      return false
    }
  }

  // MARK: - Kernel Cache & Helpers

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

  private static func dtypeTag(_ dtype: DType) -> String {
    switch dtype {
    case .bfloat16: "bf16"
    case .float16: "fp16"
    case .uint32: "u32"
    case .int32: "i32"
    case .uint8: "u8"
    default: "fp32"
    }
  }

  private static func metalType(_ dtype: DType) -> String {
    switch dtype {
    case .bfloat16: "bfloat16_t"
    case .float16: "half"
    case .uint32: "uint"
    case .int32: "int"
    case .uint8: "uint8_t"
    default: "float"
    }
  }

  // MARK: - 1. Dynamic Per-Group INT8 Activation Quantizers (`orvlet_quantize_act_int8_v2`)

  private static func perTokenQuantizeKernel(groupSize: Int, dtype: DType) -> MLXFast.MLXFastKernel {
    let key = "quantize_act_int8_tok_g\(groupSize)_\(dtypeTag(dtype))"
    return cached(key) {
      let st = metalType(dtype)
      let tpg = groupSize / 8
      return MLXFast.metalKernel(
        name: "orvlet_quantize_act_int8_v1_\(key)",
        inputNames: ["x"],
        outputNames: ["qx", "x_scale", "x_sums"],
        source: """
          typedef \(st) S;
          typedef vec<S, 4> S4;
          constexpr int GS = \(groupSize), TPG = \(tpg);
          const int M = int(x_shape[0]), K = int(x_shape[1]);
          const int m = int(threadgroup_position_in_grid.y);
          if (m >= M) { return; }
          const uint tid = thread_index_in_threadgroup;
          const uint sg = tid >> 5u, lane = tid & 31u;
          threadgroup float sg_max[4];

          float amax = 0.0f;
          const int num_groups = K / GS;
          const int ll = int(lane) % TPG;

          for (int k0 = 0; k0 < K; k0 += 1024) {
            const int idx = k0 + int(tid) * 8;
            if (idx < K) {
              uint4 raw = *reinterpret_cast<const device uint4*>(reinterpret_cast<const device uint8_t*>(x + size_t(m) * K + idx));
              const float4 f0 = float4(as_type<S4>(raw.xy));
              const float4 f1 = float4(as_type<S4>(raw.zw));
              const float4 mx = max(abs(f0), abs(f1));
              amax = max(amax, max(max(mx.x, mx.y), max(mx.z, mx.w)));
            }
          }
          amax = simd_max(amax);
          if (lane == 0u) { sg_max[sg] = amax; }
          threadgroup_barrier(mem_flags::mem_threadgroup);
          if (tid == 0u) { sg_max[0] = max(max(sg_max[0], sg_max[1]), max(sg_max[2], sg_max[3])); }
          threadgroup_barrier(mem_flags::mem_threadgroup);
          amax = sg_max[0];
          const float inv = (amax > 0.0f) ? (127.0f / amax) : 0.0f;
          if (tid == 0u) { x_scale[m] = (amax > 0.0f) ? (amax / 127.0f) : 0.0f; }
          for (int k0 = 0; k0 < K; k0 += 1024) {
            const int idx = k0 + int(tid) * 8;
            if (idx >= K) { continue; }
            uint4 raw = *reinterpret_cast<const device uint4*>(reinterpret_cast<const device uint8_t*>(x + size_t(m) * K + idx));
            const float4 f0 = float4(as_type<S4>(raw.xy));
            const float4 f1 = float4(as_type<S4>(raw.zw));
            const float4 q0 = (amax > 0.0f) ? clamp(rint(f0 * inv), -127.0f, 127.0f) : float4(0.0f);
            const float4 q1 = (amax > 0.0f) ? clamp(rint(f1 * inv), -127.0f, 127.0f) : float4(0.0f);
            const char4 c0(int8_t(q0.x), int8_t(q0.y), int8_t(q0.z), int8_t(q0.w));
            const char4 c1(int8_t(q1.x), int8_t(q1.y), int8_t(q1.z), int8_t(q1.w));
            *reinterpret_cast<device uint2*>(qx + size_t(m) * K + idx) = uint2(as_type<uint>(c0), as_type<uint>(c1));
            const float4 s4 = f0 + f1;
            float gsum = (s4.x + s4.y) + (s4.z + s4.w);
            _Pragma("clang loop unroll(full)")
            for (int d = (TPG >> 1); d > 0; d >>= 1) { gsum += simd_shuffle_xor(gsum, uint16_t(d)); }
            if (ll == 0) { x_sums[size_t(m) * num_groups + (idx / GS)] = gsum; }
          }
          """,
        header: "#include <metal_stdlib>\n",
        ensureRowContiguous: true
      )
    }
  }

  /// Vectorized per-group INT8 activation quantizer: each thread processes 8 FP16/BF16 values
  /// (`uint4` load, `uint2` store) or 4 FP32 values, isolating channel outliers to their own
  /// `groupSize`-wide group while producing exact FP32 `x_scales` and FP32 `x_sums`.
  private static func perGroupQuantizeKernel(groupSize: Int, dtype: DType) -> MLXFast.MLXFastKernel {
    let is16Bit = dtype == .float16 || dtype == .bfloat16
    let key = "quantize_act_int8_grp_v2_g\(groupSize)_\(dtypeTag(dtype))"
    return cached(key) {
      let st = metalType(dtype)
      if is16Bit {
        let threadsPerGroup = groupSize / 8 // 8 threads for gs=64, 4 threads for gs=32
        let groupsPerSimd = 32 / threadsPerGroup
        return MLXFast.metalKernel(
          name: "orvlet_quantize_act_int8_v2_\(key)",
          inputNames: ["x"],
          outputNames: ["qx", "x_scales", "x_sums"],
          source: """
            typedef \(st) S;
            typedef vec<S, 4> S4;
            constexpr int GS = \(groupSize);
            constexpr int TPG = \(threadsPerGroup);
            constexpr int GPS = \(groupsPerSimd);
            const int m = int(x_shape[0]);
            const int k = int(x_shape[1]);
            const int groups_per_row = k / GS;
            const int total_groups = m * groups_per_row;
            const int simd_idx = int(thread_position_in_grid.y);
            const int lane = int(thread_index_in_simdgroup);
            const int sub_g = lane / TPG;
            const int sub_l = lane % TPG;
            const int g_idx = simd_idx * GPS + sub_g;
            if (g_idx >= total_groups) { return; }

            const long base = long(g_idx) * GS + long(sub_l) * 8;
            const uint4 raw = *reinterpret_cast<const device uint4*>(reinterpret_cast<const device uint8_t*>(x + base));
            const float4 f0 = float4(as_type<S4>(raw.xy));
            const float4 f1 = float4(as_type<S4>(raw.zw));
            const float4 mx = max(abs(f0), abs(f1));
            float amax = max(max(mx.x, mx.y), max(mx.z, mx.w));
            const float4 s4 = f0 + f1;
            float sum = (s4.x + s4.y) + (s4.z + s4.w);

            _Pragma("clang loop unroll(full)")
            for (int d = (TPG >> 1); d > 0; d >>= 1) {
              amax = max(amax, simd_shuffle_xor(amax, uint16_t(d)));
              sum += simd_shuffle_xor(sum, uint16_t(d));
            }

            const float inv = (amax > 0.0f) ? (127.0f / amax) : 0.0f;
            const float4 q0 = (amax > 0.0f) ? clamp(rint(f0 * inv), -127.0f, 127.0f) : float4(0.0f);
            const float4 q1 = (amax > 0.0f) ? clamp(rint(f1 * inv), -127.0f, 127.0f) : float4(0.0f);
            const char4 c0(int8_t(q0.x), int8_t(q0.y), int8_t(q0.z), int8_t(q0.w));
            const char4 c1(int8_t(q1.x), int8_t(q1.y), int8_t(q1.z), int8_t(q1.w));
            *reinterpret_cast<device uint2*>(qx + base) = uint2(as_type<uint>(c0), as_type<uint>(c1));

            if (sub_l == 0) {
              x_scales[g_idx] = (amax > 0.0f) ? (amax / 127.0f) : 0.0f;
              x_sums[g_idx] = sum;
            }
            """,
          header: "#include <metal_stdlib>\n",
          ensureRowContiguous: true
        )
      }
      let threadsPerGroup = groupSize / 4
      let groupsPerSimd = 32 / threadsPerGroup
      return MLXFast.metalKernel(
        name: "orvlet_quantize_act_int8_v2_\(key)",
        inputNames: ["x"],
        outputNames: ["qx", "x_scales", "x_sums"],
        source: """
          typedef \(st) S;
          constexpr int GS = \(groupSize);
          constexpr int TPG = \(threadsPerGroup);
          constexpr int GPS = \(groupsPerSimd);
          const int m = int(x_shape[0]);
          const int k = int(x_shape[1]);
          const int groups_per_row = k / GS;
          const int total_groups = m * groups_per_row;
          const int simd_idx = int(thread_position_in_grid.y);
          const int lane = int(thread_index_in_simdgroup);
          const int sub_g = lane / TPG;
          const int sub_l = lane % TPG;
          const int g_idx = simd_idx * GPS + sub_g;
          if (g_idx >= total_groups) { return; }

          const long base = long(g_idx) * GS + long(sub_l) * 4;
          const device S* xp = x + base;
          const float4 vf = float4(float(xp[0]), float(xp[1]), float(xp[2]), float(xp[3]));
          const float4 av = abs(vf);
          float amax = max(max(av.x, av.y), max(av.z, av.w));
          float sum = (vf.x + vf.y) + (vf.z + vf.w);

          _Pragma("clang loop unroll(full)")
          for (int d = (TPG >> 1); d > 0; d >>= 1) {
            amax = max(amax, simd_shuffle_xor(amax, uint16_t(d)));
            sum += simd_shuffle_xor(sum, uint16_t(d));
          }

          const float inv = (amax > 0.0f) ? (127.0f / amax) : 0.0f;
          const float4 qf = (amax > 0.0f) ? clamp(rint(vf * inv), -127.0f, 127.0f) : float4(0.0f);
          const char4 qc = char4(int8_t(qf.x), int8_t(qf.y), int8_t(qf.z), int8_t(qf.w));
          *reinterpret_cast<device char4*>(qx + base) = qc;

          if (sub_l == 0) {
            x_scales[g_idx] = (amax > 0.0f) ? (amax / 127.0f) : 0.0f;
            x_sums[g_idx] = sum;
          }
          """,
        header: "#include <metal_stdlib>\n",
        ensureRowContiguous: true
      )
    }
  }

  /// Vectorized adaptive per-group INT8 activation quantizer tailored for dense NAX W4A8 GEMM
  /// (`K % 256 == 0`): each 32-lane simdgroup processes one 256-element macro-block (4 groups of 64
  /// or 8 groups of 32) in a single pass with zero barriers. Normal blocks (`blk_max <= 6 * blk_min`)
  /// share a single 256-wide scale (`xs_blk_t[b, m]`) so the GEMM executes one `BK=256` NAX op;
  /// any block with an activation outlier (e.g. Flint Layer 46 `~3e6`) quantizes strictly per-group
  /// `GS` into `xs_grp_t[g, m]` and signals exact per-group GEMM via `xs_blk_t[b, m] = -1.0f`.
  private static func perGroupQuantizeAdaptiveKernel(groupSize: Int, dtype: DType) -> MLXFast.MLXFastKernel {
    let key = "quantize_act_int8_adapt_v1_g\(groupSize)_\(dtypeTag(dtype))"
    return cached(key) {
      let st = metalType(dtype)
      let threadsPerGroup = groupSize / 8 // 8 for gs=64, 4 for gs=32
      let subGroups = 256 / groupSize
      return MLXFast.metalKernel(
        name: "orvlet_quantize_act_int8_adapt_v1_\(key)",
        inputNames: ["x"],
        outputNames: ["qx", "xs_blk_t", "xs_grp_t", "x_sums"],
        source: """
          typedef \(st) S;
          typedef vec<S, 4> S4;
          constexpr int GS = \(groupSize);
          constexpr int TPG = \(threadsPerGroup);
          constexpr int SUB_GROUPS = \(subGroups);
          const int M = int(x_shape[0]);
          const int K = int(x_shape[1]);
          const int num_blocks = K / 256;
          const int num_groups = K / GS;
          const int blk_idx = int(thread_position_in_grid.y);
          if (blk_idx >= M * num_blocks) { return; }

          const int row = blk_idx / num_blocks;
          const int b = blk_idx - row * num_blocks;
          const int lane = int(thread_index_in_simdgroup);
          const int sub_g = lane / TPG;
          const int sub_l = lane % TPG;

          const size_t base = size_t(row) * size_t(K) + size_t(b) * 256u + size_t(lane) * 8u;
          const uint4 raw = *reinterpret_cast<const device uint4*>(reinterpret_cast<const device uint8_t*>(x + base));
          const float4 f0 = float4(as_type<S4>(raw.xy));
          const float4 f1 = float4(as_type<S4>(raw.zw));
          const float4 mx = max(abs(f0), abs(f1));
          float g_amax = max(max(mx.x, mx.y), max(mx.z, mx.w));
          const float4 s4 = f0 + f1;
          float g_sum = (s4.x + s4.y) + (s4.z + s4.w);

          _Pragma("clang loop unroll(full)")
          for (int d = (TPG >> 1); d > 0; d >>= 1) {
            g_amax = max(g_amax, simd_shuffle_xor(g_amax, uint16_t(d)));
            g_sum += simd_shuffle_xor(g_sum, uint16_t(d));
          }

          const float blk_max = simd_max(g_amax);
          const float blk_min = simd_min(g_amax > 0.0f ? g_amax : FLT_MAX);
          const bool row_exact = (blk_max > 6.0f * blk_min);
          const float use_amax = row_exact ? g_amax : blk_max;
          const float inv = (use_amax > 0.0f) ? (127.0f / use_amax) : 0.0f;
          const float4 q0 = (use_amax > 0.0f) ? clamp(rint(f0 * inv), -127.0f, 127.0f) : float4(0.0f);
          const float4 q1 = (use_amax > 0.0f) ? clamp(rint(f1 * inv), -127.0f, 127.0f) : float4(0.0f);
          const char4 c0(int8_t(q0.x), int8_t(q0.y), int8_t(q0.z), int8_t(q0.w));
          const char4 c1(int8_t(q1.x), int8_t(q1.y), int8_t(q1.z), int8_t(q1.w));
          *reinterpret_cast<device uint2*>(qx + base) = uint2(as_type<uint>(c0), as_type<uint>(c1));

          if (sub_l == 0) {
            const int g = b * SUB_GROUPS + sub_g;
            xs_grp_t[size_t(g) * size_t(M) + size_t(row)] = (use_amax > 0.0f) ? (use_amax / 127.0f) : 0.0f;
            x_sums[size_t(row) * size_t(num_groups) + size_t(g)] = bfloat16_t(g_sum);
          }
          if (lane == 0) {
            xs_blk_t[size_t(b) * size_t(M) + size_t(row)] = row_exact ? -1.0f : ((blk_max > 0.0f) ? (blk_max / 127.0f) : 0.0f);
          }
          """,
        header: "#include <metal_stdlib>\n",
        ensureRowContiguous: true
      )
    }
  }

  /// Vectorized per-group INT8 activation quantizer tailored for dense NAX W4A8 GEMM (`K % 256 != 0` fallback).
  private static func perGroupQuantizeForNaxKernel(groupSize: Int, dtype: DType) -> MLXFast.MLXFastKernel {
    let key = "quantize_act_int8_nax_v3_g\(groupSize)_\(dtypeTag(dtype))"
    return cached(key) {
      let st = metalType(dtype)
      let threadsPerGroup = groupSize / 8 // 8 threads for gs=64, 4 threads for gs=32
      let groupsPerSimd = 32 / threadsPerGroup
      return MLXFast.metalKernel(
        name: "orvlet_quantize_act_int8_nax_v3_\(key)",
        inputNames: ["x"],
        outputNames: ["qx", "xs_t", "x_sums"],
        source: """
          typedef \(st) S;
          typedef vec<S, 4> S4;
          constexpr int GS = \(groupSize);
          constexpr int TPG = \(threadsPerGroup);
          constexpr int GPS = \(groupsPerSimd);
          const int m = int(x_shape[0]);
          const int k = int(x_shape[1]);
          const int groups_per_row = k / GS;
          const int total_groups = m * groups_per_row;
          const int simd_idx = int(thread_position_in_grid.y);
          const int lane = int(thread_index_in_simdgroup);
          const int sub_g = lane / TPG;
          const int sub_l = lane % TPG;
          const int g_idx = simd_idx * GPS + sub_g;
          if (g_idx >= total_groups) { return; }

          const long base = long(g_idx) * GS + long(sub_l) * 8;
          const uint4 raw = *reinterpret_cast<const device uint4*>(reinterpret_cast<const device uint8_t*>(x + base));
          const float4 f0 = float4(as_type<S4>(raw.xy));
          const float4 f1 = float4(as_type<S4>(raw.zw));
          const float4 mx = max(abs(f0), abs(f1));
          float amax = max(max(mx.x, mx.y), max(mx.z, mx.w));
          const float4 s4 = f0 + f1;
          float sum = (s4.x + s4.y) + (s4.z + s4.w);

          _Pragma("clang loop unroll(full)")
          for (int d = (TPG >> 1); d > 0; d >>= 1) {
            amax = max(amax, simd_shuffle_xor(amax, uint16_t(d)));
            sum += simd_shuffle_xor(sum, uint16_t(d));
          }

          const float inv = (amax > 0.0f) ? (127.0f / amax) : 0.0f;
          const float4 q0 = (amax > 0.0f) ? clamp(rint(f0 * inv), -127.0f, 127.0f) : float4(0.0f);
          const float4 q1 = (amax > 0.0f) ? clamp(rint(f1 * inv), -127.0f, 127.0f) : float4(0.0f);
          const char4 c0(int8_t(q0.x), int8_t(q0.y), int8_t(q0.z), int8_t(q0.w));
          const char4 c1(int8_t(q1.x), int8_t(q1.y), int8_t(q1.z), int8_t(q1.w));
          *reinterpret_cast<device uint2*>(qx + base) = uint2(as_type<uint>(c0), as_type<uint>(c1));

          if (sub_l == 0) {
            const int row = g_idx / groups_per_row;
            const int grp = g_idx - row * groups_per_row;
            xs_t[size_t(grp) * size_t(m) + size_t(row)] = (amax > 0.0f) ? (amax / 127.0f) : 0.0f;
            x_sums[g_idx] = bfloat16_t(sum);
          }
          """,
        header: "#include <metal_stdlib>\n",
        ensureRowContiguous: true
      )
    }
  }

  /// Quantizes `[M, K]` (or `[..., K]`) FP16/BF16/FP32 activations into symmetric INT8 codes,
  /// per-group FP32 scales, and exact FP32 per-group sums in one coalesced Metal pass.
  static func quantizeActivations(
    _ x: MLXArray,
    groupSize: Int,
    perToken: Bool = false
  ) -> (qx: MLXArray, scales: MLXArray, sums: MLXArray) {
    precondition(supportedGroupSizes.contains(groupSize), "Unsupported W4A8 groupSize \(groupSize)")
    let k = x.dim(-1)
    precondition(k > 0 && k.isMultiple(of: groupSize), "K=\(k) must be divisible by groupSize=\(groupSize)")
    let m = x.size / k
    let flat = x.reshaped(m, k)
    let groups = k / groupSize

    if perToken && (flat.dtype == .float16 || flat.dtype == .bfloat16) {
      let kernel = perTokenQuantizeKernel(groupSize: groupSize, dtype: flat.dtype)
      let outputs = kernel(
        [flat],
        grid: (32, m * 4, 1),
        threadGroup: (32, 4, 1),
        outputShapes: [[m, k], [m], [m, groups]],
        outputDTypes: [.int8, .float32, .float32]
      )
      return (outputs[0], outputs[1], outputs[2])
    }

    let is16Bit = flat.dtype == .float16 || flat.dtype == .bfloat16
    let totalGroups = m * groups
    let threadsPerGroup = is16Bit ? (groupSize / 8) : (groupSize / 4)
    let groupsPerSimd = 32 / threadsPerGroup
    let totalSimdGroups = (totalGroups + groupsPerSimd - 1) / groupsPerSimd
    let gridY = ((totalSimdGroups + 3) / 4) * 4
    let kernel = perGroupQuantizeKernel(groupSize: groupSize, dtype: flat.dtype)
    let outputs = kernel(
      [flat],
      grid: (32, gridY, 1),
      threadGroup: (32, 4, 1),
      outputShapes: [[m, k], [m, groups], [m, groups]],
      outputDTypes: [.int8, .float32, .float32]
    )
    return (outputs[0], outputs[1], outputs[2])
  }

  // MARK: - 2. Per-Group Inline-4bit-Unpack W4A8 Tiled Metal GEMM (`orvlet_w4a8_prefill_gemm_v2`)

  enum GemmBackend: String, Sendable {
    /// Metal 4 MPP `matmul2d` (`int8_t x int8_t -> int32_t`) per quantization group: selects inline
    /// threadgroup 4-bit weight unpack for small/medium prefill (`M <= inlineUnpackMaxRows` or
    /// non-256-aligned `K`) and adaptive `BK = 256` macro-blocks for wide prefill (`M > 384`).
    case naxPerGroup
    /// Metal 4 MPP `matmul2d` forcing inline threadgroup 4-bit weight unpack (zero `[N, K]` global buffer).
    case naxInlinePerGroup
    /// Exact `int8_t x int8_t` dot product via `simdgroup_multiply_accumulate` 8x8 tiles with
    /// FP32 per-group scaling/bias accumulation (zero `half` overflow; portable non-MPP fallback).
    case simdgroup8x8
  }

  private static let unpackHelperHeader = """
    #include <metal_stdlib>

    inline uint2 orvlet_w4a8_unpack_u4_to_i8(uint p) {
      const char4 c0(
        int8_t(int(p & 0xFu) - 8),
        int8_t(int((p >> 4u) & 0xFu) - 8),
        int8_t(int((p >> 8u) & 0xFu) - 8),
        int8_t(int((p >> 12u) & 0xFu) - 8));
      const char4 c1(
        int8_t(int((p >> 16u) & 0xFu) - 8),
        int8_t(int((p >> 20u) & 0xFu) - 8),
        int8_t(int((p >> 24u) & 0xFu) - 8),
        int8_t(int((p >> 28u) & 0xFu) - 8));
      return uint2(as_type<uint>(c0), as_type<uint>(c1));
    }

    // Exact FP4 E2M1 x2 integer codebook (arXiv:2611.00486): every FP4 E2M1 value
    // {0, +/-0.5, +/-1, +/-1.5, +/-2, +/-3, +/-4, +/-6} maps bit-identically to int8_t [-12, 12]
    // with group scale multiplied by 0.5 (exact power-of-two exponent shift, zero conversion error).
    constant constexpr int8_t ORVLET_E2M1_X2_LUT[16] = {
       0,  1,  2,  3,  4,  6,  8,  12,
       0, -1, -2, -3, -4, -6, -8, -12
    };

    inline uint2 orvlet_mxfp4_unpack_u4_to_i8_x2(uint p) {
      const char4 c0(
        ORVLET_E2M1_X2_LUT[(p >>  0u) & 0xFu],
        ORVLET_E2M1_X2_LUT[(p >>  4u) & 0xFu],
        ORVLET_E2M1_X2_LUT[(p >>  8u) & 0xFu],
        ORVLET_E2M1_X2_LUT[(p >> 12u) & 0xFu]);
      const char4 c1(
        ORVLET_E2M1_X2_LUT[(p >> 16u) & 0xFu],
        ORVLET_E2M1_X2_LUT[(p >> 20u) & 0xFu],
        ORVLET_E2M1_X2_LUT[(p >> 24u) & 0xFu],
        ORVLET_E2M1_X2_LUT[(p >> 28u) & 0xFu]);
      return uint2(as_type<uint>(c0), as_type<uint>(c1));
    }

    inline float orvlet_e8m0_to_float_half(uint8_t bits) {
      const uint32_t raw = (bits == 0u ? 0x00400000u : (uint32_t(bits) << 23u));
      return as_type<float>(raw) * 0.5f;
    }

    """

  /// Exact MXFP4 -> INT8 conversion kernel (`arXiv:2611.00486`): unpacks `[N, K / 8]` uint32 E2M1
  /// weights into exact `[N, K]` int8 `2 * c` in `[-12, 12]` and `[N, K / 32]` uint8 E8M0 scales
  /// into exact `[N, K / 32]` FP32 `0.5 * 2^(e - 127)` scales (`maxDiff == 0.0` vs FP32 dequant).
  private static func unpackMXFP4ExactKernel() -> MLXFast.MLXFastKernel {
    cached("unpack_mxfp4_exact_i8_v1") {
      MLXFast.metalKernel(
        name: "orvlet_unpack_mxfp4_exact_i8_v1",
        inputNames: ["w", "w_scales"],
        outputNames: ["qw", "ws"],
        source: """
          const int N = int(w_shape[0]);
          const int num_groups = int(w_scales_shape[1]);
          const int K = num_groups * 32;
          const int w_words_row = K / 8;
          const int n = int(threadgroup_position_in_grid.y);
          if (n >= N) { return; }
          const uint tid = thread_index_in_threadgroup;

          for (int g = int(tid); g < num_groups; g += 128) {
            const size_t gi = size_t(n) * size_t(num_groups) + size_t(g);
            ws[gi] = orvlet_e8m0_to_float_half(w_scales[gi]);
          }

          for (int wi = int(tid) * 2; wi < w_words_row; wi += 256) {
            const uint2 p2 = *reinterpret_cast<const device uint2*>(w + size_t(n) * size_t(w_words_row) + size_t(wi));
            const uint2 u0 = orvlet_mxfp4_unpack_u4_to_i8_x2(p2.x);
            const uint2 u1 = orvlet_mxfp4_unpack_u4_to_i8_x2(p2.y);
            *reinterpret_cast<device uint4*>(qw + size_t(n) * size_t(K) + size_t(wi) * 8u) = uint4(u0.x, u0.y, u1.x, u1.y);
          }
          """,
        header: unpackHelperHeader,
        ensureRowContiguous: true
      )
    }
  }

  /// Exact bit-lossless MXFP4 -> INT8 conversion (`qw = 2*c` in `[-12, 12]`, `ws = 0.5 * e8m0`).
  static func unpackMXFP4ToInt8(weight: MLXArray, scales: MLXArray) -> (qw: MLXArray, ws: MLXArray) {
    let n = weight.dim(0)
    let numGroups = scales.dim(1)
    let k = numGroups * 32
    let kernel = unpackMXFP4ExactKernel()
    let outputs = kernel(
      [weight, scales],
      grid: (128, n, 1),
      threadGroup: (128, 1, 1),
      outputShapes: [[n, k], [n, numGroups]],
      outputDTypes: [.int8, .float32]
    )
    return (outputs[0], outputs[1])
  }

  /// Adaptive 4-bit affine unpack for `K % 256 == 0`: each 32-lane simdgroup unpacks one
  /// 256-weight macro-block (`32` packed `uint32` words = 1 word / 8 weights per lane) with zero
  /// threadgroup memory or barriers. Normal blocks (`ws_max <= 8 * ws_min`) rescale 4-bit weights
  /// `[-8, 7]` into `int8_t [-120, 105]` (`ws_blk = ws_max / 15`, preserving 5–7 bits of weight
  /// precision) so the GEMM executes one `BK=256` NAX op; blocks with large weight-scale jumps
  /// (e.g. outlier channel `1e-7` vs `0.01`) emit exact `q - 8`, store exact per-group `ws_grp_t`,
  /// and signal exact per-group GEMM via `ws_blk_t[b, n] = -1.0f`.
  private static func unpackW4AdaptiveKernel(groupSize: Int, scaleDType: DType) -> MLXFast.MLXFastKernel {
    let key = "unpack_w4_adapt_v1_g\(groupSize)_\(dtypeTag(scaleDType))"
    let st = metalType(scaleDType)
    let threadsPerGroup = groupSize / 8 // 8 for gs=64, 4 for gs=32
    let subGroups = 256 / groupSize
    return cached(key) {
      MLXFast.metalKernel(
        name: "orvlet_unpack_w4_adapt_i8_v1_\(key)",
        inputNames: ["w", "w_scales", "w_biases"],
        outputNames: ["qw", "ws_blk_t", "ws_grp_t", "wb"],
        source: """
          typedef \(st) SCALE_T;
          constexpr int GS = \(groupSize);
          constexpr int TPG = \(threadsPerGroup);
          constexpr int SUB_GROUPS = \(subGroups);
          const int N = int(w_shape[0]);
          const int num_groups = int(w_scales_shape[1]);
          const int K = num_groups * GS;
          const int num_blocks = K / 256;
          const int w_words_row = K / 8;
          const int n = int(threadgroup_position_in_grid.y);
          if (n >= N) { return; }

          const uint sg = simdgroup_index_in_threadgroup;
          const uint lane = thread_index_in_simdgroup;
          const int sub_g = int(lane) / TPG;
          const int sub_l = int(lane) % TPG;

          for (int b = int(sg); b < num_blocks; b += 4) {
            const int g = b * SUB_GROUPS + sub_g;
            const size_t gi = size_t(n) * size_t(num_groups) + size_t(g);
            const float ws = float(w_scales[gi]);
            const float wb_raw = float(w_biases[gi]);

            const float aws = abs(ws);
            const float ws_max = simd_max(aws);
            const float ws_min = simd_min(aws > 0.0f ? aws : FLT_MAX);
            const bool col_exact = (ws_max > 8.0f * ws_min);

            const uint p = w[size_t(n) * size_t(w_words_row) + size_t(b) * 32u + lane];
            uint2 u;
            if (col_exact) {
              u = orvlet_w4a8_unpack_u4_to_i8(p);
            } else {
              const float ratio = (ws_max > 0.0f) ? (ws * (15.0f / ws_max)) : 0.0f;
              const char4 c0(
                int8_t(rint(float(int(p & 0xFu) - 8) * ratio)),
                int8_t(rint(float(int((p >> 4u) & 0xFu) - 8) * ratio)),
                int8_t(rint(float(int((p >> 8u) & 0xFu) - 8) * ratio)),
                int8_t(rint(float(int((p >> 12u) & 0xFu) - 8) * ratio)));
              const char4 c1(
                int8_t(rint(float(int((p >> 16u) & 0xFu) - 8) * ratio)),
                int8_t(rint(float(int((p >> 20u) & 0xFu) - 8) * ratio)),
                int8_t(rint(float(int((p >> 24u) & 0xFu) - 8) * ratio)),
                int8_t(rint(float(int((p >> 28u) & 0xFu) - 8) * ratio)));
              u = uint2(as_type<uint>(c0), as_type<uint>(c1));
            }
            *reinterpret_cast<device uint2*>(qw + size_t(n) * size_t(K) + size_t(b) * 256u + size_t(lane) * 8u) = u;

            if (sub_l == 0) {
              const float ws_blk = (ws_max > 0.0f) ? (ws_max / 15.0f) : 0.0f;
              ws_grp_t[size_t(g) * size_t(N) + size_t(n)] = col_exact ? ws : ws_blk;
              wb[gi] = bfloat16_t(fma(8.0f, ws, wb_raw));
            }
            if (lane == 0u) {
              const float ws_blk = (ws_max > 0.0f) ? (ws_max / 15.0f) : 0.0f;
              ws_blk_t[size_t(b) * size_t(N) + size_t(n)] = col_exact ? -1.0f : ws_blk;
            }
          }
          """,
        header: unpackHelperHeader,
        ensureRowContiguous: true
      )
    }
  }

  /// Exact 4-bit affine unpack (`qw = int8_t(int(q) - 8)` in `[-8, 7]`) with zero re-quantization
  /// loss, coalesced `[num_groups, N]` FP32 weight scales (`ws_t`), and `[N, num_groups]` BF16
  /// centered biases (`wb`) for the hoisted MPP bias epilogue. Transient per prefill call.
  private static func unpackW4ExactKernel(groupSize: Int, scaleDType: DType) -> MLXFast.MLXFastKernel {
    let key = "unpack_w4_exact_v4_g\(groupSize)_\(dtypeTag(scaleDType))"
    let st = metalType(scaleDType)
    return cached(key) {
      MLXFast.metalKernel(
        name: "orvlet_unpack_w4_exact_i8_v2_\(key)",
        inputNames: ["w", "w_scales", "w_biases"],
        outputNames: ["qw", "ws_t", "wb"],
        source: """
          typedef \(st) SCALE_T;
          constexpr int GS = \(groupSize);
          const int N = int(w_shape[0]);
          const int num_groups = int(w_scales_shape[1]);
          const int K = num_groups * GS;
          const int w_words_row = K / 8;
          const int n = int(threadgroup_position_in_grid.y);
          if (n >= N) { return; }
          const uint tid = thread_index_in_threadgroup; // 0..127

          for (int g = int(tid); g < num_groups; g += 128) {
            const size_t gi = size_t(n) * size_t(num_groups) + size_t(g);
            const float ws = float(w_scales[gi]);
            ws_t[size_t(g) * size_t(N) + size_t(n)] = ws;
            wb[gi] = bfloat16_t(fma(8.0f, ws, float(w_biases[gi])));
          }

          for (int wi = int(tid) * 2; wi < w_words_row; wi += 256) {
            const uint2 p2 = *reinterpret_cast<const device uint2*>(w + size_t(n) * size_t(w_words_row) + size_t(wi));
            const uint2 u0 = orvlet_w4a8_unpack_u4_to_i8(p2.x);
            const uint2 u1 = orvlet_w4a8_unpack_u4_to_i8(p2.y);
            *reinterpret_cast<device uint4*>(qw + size_t(n) * size_t(K) + size_t(wi) * 8u) = uint4(u0.x, u0.y, u1.x, u1.y);
          }
          """,
        header: unpackHelperHeader,
        ensureRowContiguous: true
      )
    }
  }

  /// High-throughput adaptive per-group MPP `matmul2d` W4A8 GEMM (`K % 256 == 0`):
  /// executes one `BK=256` NAX `matmul2d` (`mode::multiply`) per macro-block when all 32 rows and
  /// 32 columns of the simdgroup tile have tight scale spread (`xs_blk_t >= 0 && ws_blk_t >= 0`),
  /// and seamlessly switches to exact per-group `BK=GS` (`64` or `32`) NAX accumulation whenever
  /// ANY row or column in the tile signals an activation or weight outlier (`< 0.0f`).
  private static func buildNaxAdaptiveDenseSource(
    groupSize: Int,
    numGroups: Int,
    outDType: DType
  ) -> String {
    let outT = metalType(outDType)
    let subGroups = 256 / groupSize
    let useMPPBias = numGroups >= 32 && numGroups.isMultiple(of: 32)
    let biasK = useMPPBias ? (numGroups.isMultiple(of: 64) ? 64 : 32) : 0
    let biasPhase = useMPPBias ? """
      {
        using TXS = metal::tensor<device bfloat16_t, metal::dextents<int32_t, 2>, metal::tensor_inline>;
        using TWB = metal::tensor<device bfloat16_t, metal::dextents<int32_t, 2>, metal::tensor_inline>;
        constexpr auto bdesc = mpp::tensor_ops::matmul2d_descriptor(
            SM, SN, \(biasK), false, true, true, mpp::tensor_ops::matmul2d_descriptor::mode::multiply_accumulate);
        mpp::tensor_ops::matmul2d<bdesc, metal::execution_simdgroup> bop;
        auto b_acc = bop.get_destination_cooperative_tensor<TXS, TWB, float>();
        const uint16_t bcap = b_acc.get_capacity();
        _Pragma("clang loop unroll(full)")
        for (uint16_t i = 0; i < bcap; ++i) { b_acc[i] = 0.0f; }
        for (int g0 = 0; g0 < num_groups; g0 += \(biasK)) {
          TXS txs(const_cast<device bfloat16_t*>(x_sums) + size_t(m0) * size_t(num_groups) + g0,
                  metal::dextents<int32_t, 2>(\(biasK), valid_sm), metal::array<int32_t, 2>{1, num_groups});
          TWB twb(const_cast<device bfloat16_t*>(wb) + size_t(n0) * size_t(num_groups) + g0,
                  metal::dextents<int32_t, 2>(\(biasK), valid_sn), metal::array<int32_t, 2>{1, num_groups});
          bop.run(txs, twb, b_acc);
        }
        _Pragma("clang loop unroll(full)")
        for (uint16_t i = 0; i < bcap; ++i) {
          if (!b_acc.is_valid_element(i)) continue;
          auto id = b_acc.get_multidimensional_index(i);
          const int lr = int(id[1]), lc = int(id[0]);
          const int gm = m0 + lr, gn = n0 + lc;
          if (gm < M && gn < N) {
            out[size_t(gm) * size_t(N) + size_t(gn)] = static_cast<OUT_T>(my_c[lr * int(SN) + lc] + b_acc[i]);
          }
        }
      }
      """ : """
      {
        const int total_elems = valid_sm * valid_sn;
        for (int e = int(lane); e < total_elems; e += 32) {
          const int lr = e / valid_sn;
          const int lc = e % valid_sn;
          const int gm = m0 + lr, gn = n0 + lc;
          float bsum = 0.0f;
          const device bfloat16_t* xp = x_sums + size_t(gm) * size_t(num_groups);
          const device bfloat16_t* wp = wb + size_t(gn) * size_t(num_groups);
          for (int g = 0; g < num_groups; ++g) {
            bsum = fma(float(xp[g]), float(wp[g]), bsum);
          }
          out[size_t(gm) * size_t(N) + size_t(gn)] = static_cast<OUT_T>(my_c[lr * int(SN) + lc] + bsum);
        }
      }
      """

    return """
      typedef \(outT) OUT_T;
      constexpr uint BM = 64u, BN = 64u, BLK = 256u, GS = \(groupSize)u, SM = 32u, SN = 32u;
      constexpr int SUB_GROUPS = \(subGroups);
      const int M = int(qx_shape[0]);
      const int K = int(qx_shape[1]);
      const int N = int(qw_shape[0]);
      const int num_blocks = K / int(BLK);
      const int num_groups = K / int(GS);
      const uint sg = simdgroup_index_in_threadgroup;
      const uint lane = thread_index_in_simdgroup;

      // 8-wide tile swizzle along N/M for L2 reuse of qx and qw.
      const uint gx = threadgroup_position_in_grid.x;
      const uint gy = threadgroup_position_in_grid.y;
      const uint grid_x = threadgroups_per_grid.x;
      const uint swizzle = 8u;
      const uint block_id = gy * grid_x + gx;
      const uint tiles_m = threadgroups_per_grid.y;
      const uint group_tiles = swizzle * tiles_m;
      const uint group_id = block_id / group_tiles;
      const uint first_x = group_id * swizzle;
      const uint group_w = min(swizzle, grid_x - first_x);
      const uint in_group = block_id - group_id * group_tiles;
      const uint tx = first_x + (in_group % group_w);
      const uint ty = in_group / group_w;

      const int m0 = int(ty) * int(BM) + int((sg >> 1u) * SM);
      const int n0 = int(tx) * int(BN) + int((sg & 1u) * SN);
      if (m0 >= M || n0 >= N) { return; }
      const int valid_sm = max(0, min(int(SM), M - m0));
      const int valid_sn = max(0, min(int(SN), N - n0));
      const bool aligned = (valid_sm == int(SM)) && (valid_sn == int(SN));
      const int gm_lane = m0 + int(lane);
      const int gn_lane = n0 + int(lane);
      const bool m_ok = gm_lane < M;
      const bool n_ok = gn_lane < N;

      threadgroup float C_tg[4u * SM * SN];
      threadgroup float* my_c = C_tg + sg * (SM * SN);

      {
        constexpr auto desc_blk = mpp::tensor_ops::matmul2d_descriptor(
            SM, SN, BLK, false, true, true, mpp::tensor_ops::matmul2d_descriptor::mode::multiply);
        constexpr auto desc_grp = mpp::tensor_ops::matmul2d_descriptor(
            SM, SN, GS, false, true, true, mpp::tensor_ops::matmul2d_descriptor::mode::multiply);
        mpp::tensor_ops::matmul2d<desc_blk, metal::execution_simdgroup> op_blk;
        mpp::tensor_ops::matmul2d<desc_grp, metal::execution_simdgroup> op_grp;
        using TA_BS = metal::tensor<device int8_t, metal::extents<int32_t, int32_t(BLK), int32_t(SM)>, metal::tensor_inline>;
        using TB_BS = metal::tensor<device int8_t, metal::extents<int32_t, int32_t(BLK), int32_t(SN)>, metal::tensor_inline>;
        using TA_GS = metal::tensor<device int8_t, metal::extents<int32_t, int32_t(GS), int32_t(SM)>, metal::tensor_inline>;
        using TB_GS = metal::tensor<device int8_t, metal::extents<int32_t, int32_t(GS), int32_t(SN)>, metal::tensor_inline>;
        using TA_D = metal::tensor<device int8_t, metal::dextents<int32_t, 2>, metal::tensor_inline>;
        using TB_D = metal::tensor<device int8_t, metal::dextents<int32_t, 2>, metal::tensor_inline>;
        auto c_i32 = op_blk.get_destination_cooperative_tensor<TA_BS, TB_BS, int32_t>();
        const uint16_t cap = c_i32.get_capacity();
        float acc_f[32];
        _Pragma("clang loop unroll(full)")
        for (uint16_t i = 0; i < cap; ++i) { acc_f[i] = 0.0f; }

        const device int8_t* qx_base = qx + size_t(m0) * size_t(K);
        const device int8_t* qw_base = qw + size_t(n0) * size_t(K);

        if (aligned) {
          for (int b = 0; b < num_blocks; ++b) {
            if ((b & 3) == 0) { threadgroup_barrier(mem_flags::mem_none); }
            const float my_xs_blk = xs_blk_t[size_t(b) * size_t(M) + size_t(gm_lane)];
            const float my_ws_blk = ws_blk_t[size_t(b) * size_t(N) + size_t(gn_lane)];
            if (!simd_any(my_xs_blk < 0.0f || my_ws_blk < 0.0f)) {
              const int k0 = b * int(BLK);
              TA_BS ta(const_cast<device int8_t*>(qx_base) + k0,
                       metal::extents<int32_t, int32_t(BLK), int32_t(SM)>(), metal::array<int32_t, 2>{1, K});
              TB_BS tb(const_cast<device int8_t*>(qw_base) + k0,
                       metal::extents<int32_t, int32_t(BLK), int32_t(SN)>(), metal::array<int32_t, 2>{1, K});
              op_blk.run(ta, tb, c_i32);
              _Pragma("clang loop unroll(full)")
              for (uint16_t i = 0; i < cap; ++i) {
                if (!c_i32.is_valid_element(i)) continue;
                auto id = c_i32.get_multidimensional_index(i);
                const float xs = simd_shuffle(my_xs_blk, uint16_t(id[1]));
                const float ws = simd_shuffle(my_ws_blk, uint16_t(id[0]));
                acc_f[i] = fma(float(c_i32[i]), xs * ws, acc_f[i]);
              }
            } else {
              for (int s = 0; s < SUB_GROUPS; ++s) {
                const int g = b * SUB_GROUPS + s;
                const int k0 = g * int(GS);
                TA_GS ta(const_cast<device int8_t*>(qx_base) + k0,
                         metal::extents<int32_t, int32_t(GS), int32_t(SM)>(), metal::array<int32_t, 2>{1, K});
                TB_GS tb(const_cast<device int8_t*>(qw_base) + k0,
                         metal::extents<int32_t, int32_t(GS), int32_t(SN)>(), metal::array<int32_t, 2>{1, K});
                op_grp.run(ta, tb, c_i32);
                const float my_xs = xs_grp_t[size_t(g) * size_t(M) + size_t(gm_lane)];
                const float my_ws = ws_grp_t[size_t(g) * size_t(N) + size_t(gn_lane)];
                _Pragma("clang loop unroll(full)")
                for (uint16_t i = 0; i < cap; ++i) {
                  if (!c_i32.is_valid_element(i)) continue;
                  auto id = c_i32.get_multidimensional_index(i);
                  const float xs = simd_shuffle(my_xs, uint16_t(id[1]));
                  const float ws = simd_shuffle(my_ws, uint16_t(id[0]));
                  acc_f[i] = fma(float(c_i32[i]), xs * ws, acc_f[i]);
                }
              }
            }
          }
        } else {
          for (int b = 0; b < num_blocks; ++b) {
            const float my_xs_blk = m_ok ? xs_blk_t[size_t(b) * size_t(M) + size_t(gm_lane)] : 0.0f;
            const float my_ws_blk = n_ok ? ws_blk_t[size_t(b) * size_t(N) + size_t(gn_lane)] : 0.0f;
            if (!simd_any(my_xs_blk < 0.0f || my_ws_blk < 0.0f)) {
              const int k0 = b * int(BLK);
              TA_D ta(const_cast<device int8_t*>(qx_base) + k0,
                      metal::dextents<int32_t, 2>(BLK, valid_sm), metal::array<int32_t, 2>{1, K});
              TB_D tb(const_cast<device int8_t*>(qw_base) + k0,
                      metal::dextents<int32_t, 2>(BLK, valid_sn), metal::array<int32_t, 2>{1, K});
              op_blk.run(ta, tb, c_i32);
              _Pragma("clang loop unroll(full)")
              for (uint16_t i = 0; i < cap; ++i) {
                if (!c_i32.is_valid_element(i)) continue;
                auto id = c_i32.get_multidimensional_index(i);
                const float xs = simd_shuffle(my_xs_blk, uint16_t(id[1]));
                const float ws = simd_shuffle(my_ws_blk, uint16_t(id[0]));
                acc_f[i] = fma(float(c_i32[i]), xs * ws, acc_f[i]);
              }
            } else {
              for (int s = 0; s < SUB_GROUPS; ++s) {
                const int g = b * SUB_GROUPS + s;
                const int k0 = g * int(GS);
                TA_D ta(const_cast<device int8_t*>(qx_base) + k0,
                        metal::dextents<int32_t, 2>(GS, valid_sm), metal::array<int32_t, 2>{1, K});
                TB_D tb(const_cast<device int8_t*>(qw_base) + k0,
                        metal::dextents<int32_t, 2>(GS, valid_sn), metal::array<int32_t, 2>{1, K});
                op_grp.run(ta, tb, c_i32);
                const float my_xs = m_ok ? xs_grp_t[size_t(g) * size_t(M) + size_t(gm_lane)] : 0.0f;
                const float my_ws = n_ok ? ws_grp_t[size_t(g) * size_t(N) + size_t(gn_lane)] : 0.0f;
                _Pragma("clang loop unroll(full)")
                for (uint16_t i = 0; i < cap; ++i) {
                  if (!c_i32.is_valid_element(i)) continue;
                  auto id = c_i32.get_multidimensional_index(i);
                  const float xs = simd_shuffle(my_xs, uint16_t(id[1]));
                  const float ws = simd_shuffle(my_ws, uint16_t(id[0]));
                  acc_f[i] = fma(float(c_i32[i]), xs * ws, acc_f[i]);
                }
              }
            }
          }
        }

        _Pragma("clang loop unroll(full)")
        for (uint16_t i = 0; i < cap; ++i) {
          if (!c_i32.is_valid_element(i)) continue;
          auto id = c_i32.get_multidimensional_index(i);
          my_c[int(id[1]) * int(SN) + int(id[0])] = acc_f[i];
        }
      }
      simdgroup_barrier(mem_flags::mem_threadgroup);
      \(biasPhase)
      """
  }

  private static func naxAdaptiveGemmKernel(
    groupSize: Int,
    numGroups: Int,
    outDType: DType
  ) -> MLXFast.MLXFastKernel {
    let biasK = (numGroups >= 32 && numGroups.isMultiple(of: 32)) ? (numGroups.isMultiple(of: 64) ? 64 : 32) : 0
    let key = "w4a8_nax_adapt_v3_g\(groupSize)_bk\(biasK)_\(dtypeTag(outDType))"
    return cached(key) {
      let header = """
        #include <metal_tensor>
        #include <MetalPerformancePrimitives/MetalPerformancePrimitives.h>

        """
      let source = buildNaxAdaptiveDenseSource(groupSize: groupSize, numGroups: numGroups, outDType: outDType)
      return MLXFast.metalKernel(
        name: "orvlet_w4a8_prefill_gemm_v2_\(key)",
        inputNames: ["qx", "xs_blk_t", "xs_grp_t", "x_sums", "qw", "ws_blk_t", "ws_grp_t", "wb"],
        outputNames: ["out"],
        source: source,
        header: header,
        ensureRowContiguous: true
      )
    }
  }

  /// High-throughput dense per-group MPP `matmul2d` W4A8 GEMM (`BM=64, BN=64, SM=32, SN=32, BK=GS`,
  /// `mode::multiply`, static interior tensor extents, 8-wide L2 tile swizzle, coalesced `[G, M]` /
  /// `[G, N]` FP32 scales via `simd_shuffle`, and hoisted BF16 MPP `matmul2d` bias epilogue).
  private static func buildNaxPerGroupDenseSource(
    groupSize: Int,
    numGroups: Int,
    outDType: DType
  ) -> String {
    let outT = metalType(outDType)
    let useMPPBias = numGroups >= 32 && numGroups.isMultiple(of: 32)
    let biasK = useMPPBias ? (numGroups.isMultiple(of: 64) ? 64 : 32) : 0
    let biasPhase = useMPPBias ? """
      {
        using TXS = metal::tensor<device bfloat16_t, metal::dextents<int32_t, 2>, metal::tensor_inline>;
        using TWB = metal::tensor<device bfloat16_t, metal::dextents<int32_t, 2>, metal::tensor_inline>;
        constexpr auto bdesc = mpp::tensor_ops::matmul2d_descriptor(
            SM, SN, \(biasK), false, true, true, mpp::tensor_ops::matmul2d_descriptor::mode::multiply_accumulate);
        mpp::tensor_ops::matmul2d<bdesc, metal::execution_simdgroup> bop;
        auto b_acc = bop.get_destination_cooperative_tensor<TXS, TWB, float>();
        const uint16_t bcap = b_acc.get_capacity();
        _Pragma("clang loop unroll(full)")
        for (uint16_t i = 0; i < bcap; ++i) { b_acc[i] = 0.0f; }
        for (int g0 = 0; g0 < num_groups; g0 += \(biasK)) {
          TXS txs(const_cast<device bfloat16_t*>(x_sums) + size_t(m0) * size_t(num_groups) + g0,
                  metal::dextents<int32_t, 2>(\(biasK), valid_sm), metal::array<int32_t, 2>{1, num_groups});
          TWB twb(const_cast<device bfloat16_t*>(wb) + size_t(n0) * size_t(num_groups) + g0,
                  metal::dextents<int32_t, 2>(\(biasK), valid_sn), metal::array<int32_t, 2>{1, num_groups});
          bop.run(txs, twb, b_acc);
        }
        _Pragma("clang loop unroll(full)")
        for (uint16_t i = 0; i < bcap; ++i) {
          if (!b_acc.is_valid_element(i)) continue;
          auto id = b_acc.get_multidimensional_index(i);
          const int lr = int(id[1]), lc = int(id[0]);
          const int gm = m0 + lr, gn = n0 + lc;
          if (gm < M && gn < N) {
            out[size_t(gm) * size_t(N) + size_t(gn)] = static_cast<OUT_T>(my_c[lr * int(SN) + lc] + b_acc[i]);
          }
        }
      }
      """ : """
      {
        const int total_elems = valid_sm * valid_sn;
        for (int e = int(lane); e < total_elems; e += 32) {
          const int lr = e / valid_sn;
          const int lc = e % valid_sn;
          const int gm = m0 + lr, gn = n0 + lc;
          float bsum = 0.0f;
          const device bfloat16_t* xp = x_sums + size_t(gm) * size_t(num_groups);
          const device bfloat16_t* wp = wb + size_t(gn) * size_t(num_groups);
          for (int g = 0; g < num_groups; ++g) {
            bsum = fma(float(xp[g]), float(wp[g]), bsum);
          }
          out[size_t(gm) * size_t(N) + size_t(gn)] = static_cast<OUT_T>(my_c[lr * int(SN) + lc] + bsum);
        }
      }
      """

    return """
      typedef \(outT) OUT_T;
      constexpr uint BM = 64u, BN = 64u, BK = \(groupSize)u, SM = 32u, SN = 32u;
      const int M = int(qx_shape[0]);
      const int K = int(qx_shape[1]);
      const int N = int(qw_shape[0]);
      const int num_groups = K / int(BK);
      const uint sg = simdgroup_index_in_threadgroup;
      const uint lane = thread_index_in_simdgroup;

      // 8-wide tile swizzle along N/M for L2 reuse of qx and qw.
      const uint gx = threadgroup_position_in_grid.x;
      const uint gy = threadgroup_position_in_grid.y;
      const uint grid_x = threadgroups_per_grid.x;
      const uint swizzle = 8u;
      const uint block_id = gy * grid_x + gx;
      const uint tiles_m = threadgroups_per_grid.y;
      const uint group_tiles = swizzle * tiles_m;
      const uint group_id = block_id / group_tiles;
      const uint first_x = group_id * swizzle;
      const uint group_w = min(swizzle, grid_x - first_x);
      const uint in_group = block_id - group_id * group_tiles;
      const uint tx = first_x + (in_group % group_w);
      const uint ty = in_group / group_w;

      const int m0 = int(ty) * int(BM) + int((sg >> 1u) * SM);
      const int n0 = int(tx) * int(BN) + int((sg & 1u) * SN);
      if (m0 >= M || n0 >= N) { return; }
      const int valid_sm = max(0, min(int(SM), M - m0));
      const int valid_sn = max(0, min(int(SN), N - n0));
      const bool aligned = (valid_sm == int(SM)) && (valid_sn == int(SN));
      const int gm_lane = m0 + int(lane);
      const int gn_lane = n0 + int(lane);
      const bool m_ok = gm_lane < M;
      const bool n_ok = gn_lane < N;

      threadgroup float C_tg[4u * SM * SN];
      threadgroup float* my_c = C_tg + sg * (SM * SN);

      {
        constexpr auto desc = mpp::tensor_ops::matmul2d_descriptor(
            SM, SN, BK, false, true, true, mpp::tensor_ops::matmul2d_descriptor::mode::multiply);
        mpp::tensor_ops::matmul2d<desc, metal::execution_simdgroup> op;
        using TA_S = metal::tensor<device int8_t, metal::extents<int32_t, int32_t(BK), int32_t(SM)>, metal::tensor_inline>;
        using TB_S = metal::tensor<device int8_t, metal::extents<int32_t, int32_t(BK), int32_t(SN)>, metal::tensor_inline>;
        using TA_D = metal::tensor<device int8_t, metal::dextents<int32_t, 2>, metal::tensor_inline>;
        using TB_D = metal::tensor<device int8_t, metal::dextents<int32_t, 2>, metal::tensor_inline>;
        auto c_i32 = op.get_destination_cooperative_tensor<TA_S, TB_S, int32_t>();
        const uint16_t cap = c_i32.get_capacity();
        float acc_f[32];
        _Pragma("clang loop unroll(full)")
        for (uint16_t i = 0; i < cap; ++i) { acc_f[i] = 0.0f; }

        const device int8_t* qx_base = qx + size_t(m0) * size_t(K);
        const device int8_t* qw_base = qw + size_t(n0) * size_t(K);

        if (aligned) {
          for (int g = 0; g < num_groups; ++g) {
            if ((g & 3) == 0) { threadgroup_barrier(mem_flags::mem_none); }
            const int k0 = g * int(BK);
            TA_S ta(const_cast<device int8_t*>(qx_base) + k0,
                    metal::extents<int32_t, int32_t(BK), int32_t(SM)>(), metal::array<int32_t, 2>{1, K});
            TB_S tb(const_cast<device int8_t*>(qw_base) + k0,
                    metal::extents<int32_t, int32_t(BK), int32_t(SN)>(), metal::array<int32_t, 2>{1, K});
            op.run(ta, tb, c_i32);

            const float my_xs = xs_t[size_t(g) * size_t(M) + size_t(gm_lane)];
            const float my_ws = ws_t[size_t(g) * size_t(N) + size_t(gn_lane)];
            _Pragma("clang loop unroll(full)")
            for (uint16_t i = 0; i < cap; ++i) {
              if (!c_i32.is_valid_element(i)) continue;
              auto id = c_i32.get_multidimensional_index(i);
              const float xs = simd_shuffle(my_xs, uint16_t(id[1]));
              const float ws = simd_shuffle(my_ws, uint16_t(id[0]));
              acc_f[i] = fma(float(c_i32[i]), xs * ws, acc_f[i]);
            }
          }
        } else {
          for (int g = 0; g < num_groups; ++g) {
            const int k0 = g * int(BK);
            TA_D ta(const_cast<device int8_t*>(qx_base) + k0,
                    metal::dextents<int32_t, 2>(BK, valid_sm), metal::array<int32_t, 2>{1, K});
            TB_D tb(const_cast<device int8_t*>(qw_base) + k0,
                    metal::dextents<int32_t, 2>(BK, valid_sn), metal::array<int32_t, 2>{1, K});
            op.run(ta, tb, c_i32);

            const float my_xs = m_ok ? xs_t[size_t(g) * size_t(M) + size_t(gm_lane)] : 0.0f;
            const float my_ws = n_ok ? ws_t[size_t(g) * size_t(N) + size_t(gn_lane)] : 0.0f;
            _Pragma("clang loop unroll(full)")
            for (uint16_t i = 0; i < cap; ++i) {
              if (!c_i32.is_valid_element(i)) continue;
              auto id = c_i32.get_multidimensional_index(i);
              const float xs = simd_shuffle(my_xs, uint16_t(id[1]));
              const float ws = simd_shuffle(my_ws, uint16_t(id[0]));
              acc_f[i] = fma(float(c_i32[i]), xs * ws, acc_f[i]);
            }
          }
        }

        _Pragma("clang loop unroll(full)")
        for (uint16_t i = 0; i < cap; ++i) {
          if (!c_i32.is_valid_element(i)) continue;
          auto id = c_i32.get_multidimensional_index(i);
          my_c[int(id[1]) * int(SN) + int(id[0])] = acc_f[i];
        }
      }
      simdgroup_barrier(mem_flags::mem_threadgroup);
      \(biasPhase)
      """
  }

  /// Shared Metal kernel body for per-group inline-unpack MPP `matmul2d` W4A8 GEMM (dense affine,
  /// grouped MoE `SwitchGLU`, and exact zero-bias MXFP4 `arXiv:2611.00486`).
  private static func buildNaxPerGroupSource(
    groupSize: Int,
    outDType: DType,
    scaleDType: DType,
    isSwitch: Bool,
    isMXFP4: Bool = false
  ) -> String {
    let outT = metalType(outDType)
    let scaleT = metalType(scaleDType)
    let unpackFn = isMXFP4 ? "orvlet_mxfp4_unpack_u4_to_i8_x2" : "orvlet_w4a8_unpack_u4_to_i8"
    let biasBaseDecl = isMXFP4 ? "" : (isSwitch
      ? "const device SCALE_T* wb_base = w_biases + size_t(expert) * size_t(N) * size_t(num_groups);"
      : "const device SCALE_T* wb_base = w_biases;")
    let tileHeader = isSwitch ? """
      const uint tile_idx = threadgroup_position_in_grid.z;
      const uint expert = tiles[tile_idx * 3u];
      const int row_base = int(tiles[tile_idx * 3u + 1u]);
      const int tile_rows = int(tiles[tile_idx * 3u + 2u]);
      if (tile_rows == 0) { return; }
      const int row_limit = row_base + tile_rows;
      const int N = int(w_shape[1]);
      const int n0 = int(threadgroup_position_in_grid.x) * 64;
      if (n0 >= N) { return; }
      const device uint* w_base = w + size_t(expert) * size_t(N) * size_t(w_words_row);
      const device SCALE_T* ws_base = w_scales + size_t(expert) * size_t(N) * size_t(num_groups);
      \(biasBaseDecl)
      """ : """
      const int M = int(qx_shape[0]);
      const int N = int(w_shape[0]);
      const int row_base = int(threadgroup_position_in_grid.y) * 64;
      const int n0 = int(threadgroup_position_in_grid.x) * 64;
      if (row_base >= M || n0 >= N) { return; }
      const int row_limit = min(row_base + 64, M);
      const int tile_rows = row_limit - row_base;
      const device uint* w_base = w;
      const device SCALE_T* ws_base = w_scales;
      \(biasBaseDecl)
      """

    let loadBlock = groupSize == 64 ? """
      {
        const uint row = tid >> 1u;
        const uint col = (tid & 1u) * 32u;
        const int gm = row_base + int(row);
        if (gm < row_limit) {
          const device uint4* xsrc = reinterpret_cast<const device uint4*>(qx + size_t(gm) * size_t(K) + k0 + int(col));
          threadgroup uint4* xdst = reinterpret_cast<threadgroup uint4*>(X_tg + row * BK + col);
          xdst[0] = xsrc[0];
          xdst[1] = xsrc[1];
        } else {
          threadgroup uint4* xdst = reinterpret_cast<threadgroup uint4*>(X_tg + row * BK + col);
          xdst[0] = uint4(0u);
          xdst[1] = uint4(0u);
        }
        const int gn = n0 + int(row);
        if (gn < N) {
          const uint4 p4 = *reinterpret_cast<const device uint4*>(w_base + size_t(gn) * size_t(w_words_row) + ((k0 + int(col)) >> 3));
          threadgroup uint2* wdst = reinterpret_cast<threadgroup uint2*>(W_tg + row * BK + col);
          wdst[0] = \(unpackFn)(p4.x);
          wdst[1] = \(unpackFn)(p4.y);
          wdst[2] = \(unpackFn)(p4.z);
          wdst[3] = \(unpackFn)(p4.w);
        } else {
          threadgroup uint4* wdst = reinterpret_cast<threadgroup uint4*>(W_tg + row * BK + col);
          wdst[0] = uint4(0u);
          wdst[1] = uint4(0u);
        }
      }
      """ : """
      {
        const uint row = tid >> 1u;
        const uint col = (tid & 1u) * 16u;
        const int gm = row_base + int(row);
        if (gm < row_limit) {
          *reinterpret_cast<threadgroup uint4*>(X_tg + row * BK + col) =
              *reinterpret_cast<const device uint4*>(qx + size_t(gm) * size_t(K) + k0 + int(col));
        } else {
          *reinterpret_cast<threadgroup uint4*>(X_tg + row * BK + col) = uint4(0u);
        }
        const int gn = n0 + int(row);
        if (gn < N) {
          const uint2 p2 = *reinterpret_cast<const device uint2*>(w_base + size_t(gn) * size_t(w_words_row) + ((k0 + int(col)) >> 3));
          threadgroup uint2* wdst = reinterpret_cast<threadgroup uint2*>(W_tg + row * BK + col);
          wdst[0] = \(unpackFn)(p2.x);
          wdst[1] = \(unpackFn)(p2.y);
        } else {
          *reinterpret_cast<threadgroup uint4*>(W_tg + row * BK + col) = uint4(0u);
        }
      }
      """

    let tgBiasDecls = isMXFP4 ? "" : """
      threadgroup float tg_xsum[BM];
      threadgroup float tg_wb[BN];
      """
    let loadXSum = isMXFP4 ? "" : "tg_xsum[tid] = x_sums[xgi];"
    let zeroXSum = isMXFP4 ? "" : "tg_xsum[tid] = 0.0f;"
    let loadWScaleAndBias = isMXFP4 ? """
            tg_ws[c] = orvlet_e8m0_to_float_half(ws_base[wgi]);
      """ : """
            const float ws = float(ws_base[wgi]);
            tg_ws[c] = ws;
            tg_wb[c] = fma(8.0f, ws, float(wb_base[wgi]));
      """
    let zeroWBias = isMXFP4 ? "" : "tg_wb[c] = 0.0f;"
    let accumExpr = isMXFP4
      ? "acc_f[i] = fma(float(c_i32[i]), tg_xs[lr] * tg_ws[lc], acc_f[i]);"
      : "acc_f[i] = fma(float(c_i32[i]), tg_xs[lr] * tg_ws[lc], fma(tg_xsum[lr], tg_wb[lc], acc_f[i]));"

    return """
      typedef \(outT) OUT_T;
      typedef \(scaleT) SCALE_T;
      constexpr uint BM = 64u, BN = 64u, BK = \(groupSize)u, SM = 32u, SN = 32u;
      const int K = int(qx_shape[1]);
      const int num_groups = K / int(BK);
      const int w_words_row = K / 8;
      \(tileHeader)

      const uint tid = thread_index_in_threadgroup;
      const uint sg = simdgroup_index_in_threadgroup;
      const uint sm = (sg >> 1u) * 32u;
      const uint sn = (sg & 1u) * 32u;
      const bool sg_active = (int(sm) < tile_rows) && (n0 + int(sn) < N);

      threadgroup int8_t X_tg[BM * BK];
      threadgroup int8_t W_tg[BN * BK];
      threadgroup float tg_xs[BM];
      threadgroup float tg_ws[BN];
      \(tgBiasDecls)

      using TA = metal::tensor<threadgroup int8_t, metal::dextents<int32_t, 2>, metal::tensor_inline>;
      using TB = metal::tensor<threadgroup int8_t, metal::dextents<int32_t, 2>, metal::tensor_inline>;
      constexpr auto desc = mpp::tensor_ops::matmul2d_descriptor(
          SM, SN, BK, false, true, false, mpp::tensor_ops::matmul2d_descriptor::mode::multiply_accumulate);
      mpp::tensor_ops::matmul2d<desc, metal::execution_simdgroup> op;
      TA ta(X_tg + sm * BK, metal::dextents<int32_t, 2>(BK, SM), metal::array<int32_t, 2>{1, int32_t(BK)});
      TB tb(W_tg + sn * BK, metal::dextents<int32_t, 2>(BK, SN), metal::array<int32_t, 2>{1, int32_t(BK)});
      auto c_i32 = op.get_destination_cooperative_tensor<TA, TB, int32_t>();
      const uint16_t cap = c_i32.get_capacity();
      float acc_f[64];
      _Pragma("clang loop unroll(full)")
      for (uint16_t i = 0; i < cap; ++i) { acc_f[i] = 0.0f; }

      for (int g = 0; g < num_groups; ++g) {
        const int k0 = g * int(BK);
        \(loadBlock)
        if (tid < 64u) {
          const int gm = row_base + int(tid);
          if (gm < row_limit) {
            const size_t xgi = size_t(gm) * size_t(num_groups) + size_t(g);
            tg_xs[tid] = x_scales[xgi];
            \(loadXSum)
          } else {
            tg_xs[tid] = 0.0f;
            \(zeroXSum)
          }
        } else {
          const uint c = tid - 64u;
          const int gn = n0 + int(c);
          if (gn < N) {
            const size_t wgi = size_t(gn) * size_t(num_groups) + size_t(g);
            \(loadWScaleAndBias)
          } else {
            tg_ws[c] = 0.0f;
            \(zeroWBias)
          }
        }
        threadgroup_barrier(mem_flags::mem_threadgroup);

        if (sg_active) {
          _Pragma("clang loop unroll(full)")
          for (uint16_t i = 0; i < cap; ++i) { c_i32[i] = 0; }
          op.run(ta, tb, c_i32);
          _Pragma("clang loop unroll(full)")
          for (uint16_t i = 0; i < cap; ++i) {
            if (!c_i32.is_valid_element(i)) continue;
            auto id = c_i32.get_multidimensional_index(i);
            const uint lr = sm + uint(id[1]);
            const uint lc = sn + uint(id[0]);
            \(accumExpr)
          }
        }
        threadgroup_barrier(mem_flags::mem_threadgroup);
      }

      if (!sg_active) { return; }
      _Pragma("clang loop unroll(full)")
      for (uint16_t i = 0; i < cap; ++i) {
        if (!c_i32.is_valid_element(i)) continue;
        auto id = c_i32.get_multidimensional_index(i);
        const int gm = row_base + int(sm + uint(id[1]));
        const int gn = n0 + int(sn + uint(id[0]));
        if (gm < row_limit && gn < N) {
          out[size_t(gm) * size_t(N) + size_t(gn)] = static_cast<OUT_T>(acc_f[i]);
        }
      }
      """
  }

  private static func naxInlineDenseGemmKernel(
    groupSize: Int,
    outDType: DType,
    scaleDType: DType
  ) -> MLXFast.MLXFastKernel {
    let key = "w4a8_nax_inline_dense_v1_g\(groupSize)_\(dtypeTag(outDType))_s\(dtypeTag(scaleDType))"
    return cached(key) {
      let header = unpackHelperHeader + """
        #include <metal_tensor>
        #include <MetalPerformancePrimitives/MetalPerformancePrimitives.h>

        """
      let source = buildNaxPerGroupSource(groupSize: groupSize, outDType: outDType, scaleDType: scaleDType, isSwitch: false)
      return MLXFast.metalKernel(
        name: "orvlet_w4a8_nax_inline_v1_\(key)",
        inputNames: ["qx", "x_scales", "x_sums", "w", "w_scales", "w_biases"],
        outputNames: ["out"],
        source: source,
        header: header,
        ensureRowContiguous: true
      )
    }
  }

  private static func naxInlineMXFP4GemmKernel(outDType: DType) -> MLXFast.MLXFastKernel {
    let key = "w4a8_nax_inline_mxfp4_v1_\(dtypeTag(outDType))"
    return cached(key) {
      let header = unpackHelperHeader + """
        #include <metal_tensor>
        #include <MetalPerformancePrimitives/MetalPerformancePrimitives.h>

        """
      let source = buildNaxPerGroupSource(groupSize: 32, outDType: outDType, scaleDType: .uint8, isSwitch: false, isMXFP4: true)
      return MLXFast.metalKernel(
        name: "orvlet_w4a8_nax_inline_mxfp4_v1_\(key)",
        inputNames: ["qx", "x_scales", "w", "w_scales"],
        outputNames: ["out"],
        source: source,
        header: header,
        ensureRowContiguous: true
      )
    }
  }

  private static func naxPerGroupGemmKernel(
    groupSize: Int,
    numGroups: Int,
    outDType: DType
  ) -> MLXFast.MLXFastKernel {
    let biasK = (numGroups >= 32 && numGroups.isMultiple(of: 32)) ? (numGroups.isMultiple(of: 64) ? 64 : 32) : 0
    let key = "w4a8_nax_pergrp_v5_g\(groupSize)_bk\(biasK)_\(dtypeTag(outDType))"
    return cached(key) {
      let header = """
        #include <metal_tensor>
        #include <MetalPerformancePrimitives/MetalPerformancePrimitives.h>

        """
      let source = buildNaxPerGroupDenseSource(groupSize: groupSize, numGroups: numGroups, outDType: outDType)
      return MLXFast.metalKernel(
        name: "orvlet_w4a8_prefill_gemm_v2_\(key)",
        inputNames: ["qx", "xs_t", "x_sums", "qw", "ws_t", "wb"],
        outputNames: ["out"],
        source: source,
        header: header,
        ensureRowContiguous: true
      )
    }
  }

  /// Portable exact-integer `simdgroup_multiply_accumulate` 8x8 tile GEMM fallback (64x64 output tile,
  /// 4 simdgroups). Loads bounded `int8_t` activations (`[-127, 127]`) and centered 4-bit weights
  /// (`[-8, +7]`) into `half` (exact, zero `half` overflow at any activation scale), then applies
  /// per-group `x_scales`, `w_scales`, `x_sums`, and centered `wb` strictly in `float32`.
  private static func buildSimdgroupPerGroupSource(
    groupSize: Int,
    outDType: DType,
    scaleDType: DType,
    isSwitch: Bool,
    isMXFP4: Bool = false
  ) -> String {
    let outT = metalType(outDType)
    let scaleT = metalType(scaleDType)
    let biasBaseDecl = isMXFP4 ? "" : (isSwitch
      ? "const device SCALE_T* wb_base = w_biases + size_t(expert) * size_t(N) * size_t(num_groups);"
      : "const device SCALE_T* wb_base = w_biases;")
    let tileHeader = isSwitch ? """
      const uint tile_idx = threadgroup_position_in_grid.z;
      const uint expert = tiles[tile_idx * 3u];
      const int row_base = int(tiles[tile_idx * 3u + 1u]);
      const int tile_rows = int(tiles[tile_idx * 3u + 2u]);
      if (tile_rows == 0) { return; }
      const int row_limit = row_base + tile_rows;
      const int N = int(w_shape[1]);
      const int n0 = int(threadgroup_position_in_grid.x) * 64;
      if (n0 >= N) { return; }
      const device uint* w_base = w + size_t(expert) * size_t(N) * size_t(w_words_row);
      const device SCALE_T* ws_base = w_scales + size_t(expert) * size_t(N) * size_t(num_groups);
      \(biasBaseDecl)
      """ : """
      const int M = int(qx_shape[0]);
      const int N = int(w_shape[0]);
      const int row_base = int(threadgroup_position_in_grid.y) * 64;
      const int n0 = int(threadgroup_position_in_grid.x) * 64;
      if (row_base >= M || n0 >= N) { return; }
      const int row_limit = min(row_base + 64, M);
      const device uint* w_base = w;
      const device SCALE_T* ws_base = w_scales;
      \(biasBaseDecl)
      """
    let unpackHalf0 = isMXFP4
      ? "half(ORVLET_E2M1_X2_LUT[(packed0 >> (i * 4u)) & 0xFu])"
      : "half(int((packed0 >> (i * 4u)) & 0xFu) - 8)"
    let unpackHalf1 = isMXFP4
      ? "half(ORVLET_E2M1_X2_LUT[(packed1 >> (i * 4u)) & 0xFu])"
      : "half(int((packed1 >> (i * 4u)) & 0xFu) - 8)"
    let tgBiasDecls = isMXFP4 ? "" : """
      threadgroup float tg_xsum[BM];
      threadgroup float tg_wb[BN];
      """
    let loadXSum = isMXFP4 ? "" : "tg_xsum[tid] = x_sums[xgi];"
    let zeroXSum = isMXFP4 ? "" : "tg_xsum[tid] = 0.0f;"
    let loadWScaleAndBias = isMXFP4 ? """
            tg_ws[c] = orvlet_e8m0_to_float_half(ws_base[wgi]);
      """ : """
            const float ws = float(ws_base[wgi]);
            tg_ws[c] = ws;
            tg_wb[c] = fma(8.0f, ws, float(wb_base[wgi]));
      """
    let zeroWBias = isMXFP4 ? "" : "tg_wb[c] = 0.0f;"
    let accumExpr = isMXFP4
      ? "acc_reg[t] = fma(dot_tile[e], tg_xs[r] * tg_ws[c], acc_reg[t]);"
      : "acc_reg[t] = fma(dot_tile[e], tg_xs[r] * tg_ws[c], fma(tg_xsum[r], tg_wb[c], acc_reg[t]));"

    return """
      typedef \(outT) OUT_T;
      typedef \(scaleT) SCALE_T;
      constexpr uint BM = 64u, BN = 64u, BK = 32u, LDX = 36u, LDW = 36u;
      constexpr int GS = \(groupSize);
      const int K = int(qx_shape[1]);
      const int num_groups = K / GS;
      const int w_words_row = K / 8;
      \(tileHeader)

      const uint tid = thread_index_in_threadgroup;
      const uint sg = simdgroup_index_in_threadgroup;
      const uint sm = (sg >> 1u) * 32u;
      const uint sn = (sg & 1u) * 32u;

      threadgroup half Xs[BM * LDX];
      threadgroup half Ws[BN * LDW];
      threadgroup float dot_tile[64u * 64u];
      threadgroup float tg_xs[BM];
      threadgroup float tg_ws[BN];
      \(tgBiasDecls)

      float acc_reg[32];
      _Pragma("clang loop unroll(full)")
      for (uint t = 0u; t < 32u; ++t) { acc_reg[t] = 0.0f; }

      for (int g = 0; g < num_groups; ++g) {
        simdgroup_float8x8 dot[4][4];
        _Pragma("clang loop unroll(full)")
        for (uint i = 0u; i < 4u; ++i) {
          _Pragma("clang loop unroll(full)")
          for (uint j = 0u; j < 4u; ++j) {
            dot[i][j] = make_filled_simdgroup_matrix<float, 8, 8>(0.0f);
          }
        }

        for (int sub = 0; sub < GS; sub += int(BK)) {
          const int k0 = g * GS + sub;
          const uint xr = tid >> 1u;
          const uint xk = (tid & 1u) * 16u;
          const int gm = row_base + int(xr);
          if (gm < row_limit) {
            const device int8_t* src = qx + size_t(gm) * size_t(K) + k0 + int(xk);
            _Pragma("clang loop unroll(full)")
            for (uint i = 0u; i < 16u; ++i) {
              Xs[xr * LDX + xk + i] = half(src[i]);
            }
          } else {
            _Pragma("clang loop unroll(full)")
            for (uint i = 0u; i < 16u; ++i) { Xs[xr * LDX + xk + i] = half(0.0f); }
          }

          const int gn = n0 + int(xr);
          if (gn < N) {
            const uint w_word_base = uint(k0 + int(xk)) / 8u;
            const uint packed0 = w_base[size_t(gn) * size_t(w_words_row) + w_word_base];
            const uint packed1 = w_base[size_t(gn) * size_t(w_words_row) + w_word_base + 1u];
            _Pragma("clang loop unroll(full)")
            for (uint i = 0u; i < 8u; ++i) {
              Ws[xr * LDW + xk + i] = \(unpackHalf0);
              Ws[xr * LDW + xk + 8u + i] = \(unpackHalf1);
            }
          } else {
            _Pragma("clang loop unroll(full)")
            for (uint i = 0u; i < 16u; ++i) { Ws[xr * LDW + xk + i] = half(0.0f); }
          }

          threadgroup_barrier(mem_flags::mem_threadgroup);
          _Pragma("clang loop unroll(full)")
          for (uint kk = 0u; kk < BK; kk += 8u) {
            simdgroup_half8x8 a[4], b[4];
            _Pragma("clang loop unroll(full)")
            for (uint i = 0u; i < 4u; ++i) {
              simdgroup_load(a[i], Xs + (sm + 8u * i) * LDX + kk, LDX);
              simdgroup_load(b[i], Ws + (sn + 8u * i) * LDW + kk, LDW, ulong2(0, 0), true);
            }
            _Pragma("clang loop unroll(full)")
            for (uint i = 0u; i < 4u; ++i) {
              _Pragma("clang loop unroll(full)")
              for (uint j = 0u; j < 4u; ++j) {
                simdgroup_multiply_accumulate(dot[i][j], a[i], b[j], dot[i][j]);
              }
            }
          }
          threadgroup_barrier(mem_flags::mem_threadgroup);
        }

        _Pragma("clang loop unroll(full)")
        for (uint i = 0u; i < 4u; ++i) {
          _Pragma("clang loop unroll(full)")
          for (uint j = 0u; j < 4u; ++j) {
            simdgroup_store(dot[i][j], dot_tile + (sm + 8u * i) * 64u + sn + 8u * j, 64u);
          }
        }
        if (tid < 64u) {
          const int gm = row_base + int(tid);
          if (gm < row_limit) {
            const size_t xgi = size_t(gm) * size_t(num_groups) + size_t(g);
            tg_xs[tid] = x_scales[xgi];
            \(loadXSum)
          } else {
            tg_xs[tid] = 0.0f;
            \(zeroXSum)
          }
        } else {
          const uint c = tid - 64u;
          const int gn = n0 + int(c);
          if (gn < N) {
            const size_t wgi = size_t(gn) * size_t(num_groups) + size_t(g);
            \(loadWScaleAndBias)
          } else {
            tg_ws[c] = 0.0f;
            \(zeroWBias)
          }
        }
        threadgroup_barrier(mem_flags::mem_threadgroup);

        _Pragma("clang loop unroll(full)")
        for (uint t = 0u; t < 32u; ++t) {
          const uint e = t * 128u + tid;
          const uint r = e >> 6u;
          const uint c = e & 63u;
          \(accumExpr)
        }
        threadgroup_barrier(mem_flags::mem_threadgroup);
      }

      _Pragma("clang loop unroll(full)")
      for (uint t = 0u; t < 32u; ++t) {
        const uint e = t * 128u + tid;
        const uint r = e >> 6u;
        const uint c = e & 63u;
        const int gm = row_base + int(r);
        const int gn = n0 + int(c);
        if (gm < row_limit && gn < N) {
          out[size_t(gm) * size_t(N) + size_t(gn)] = static_cast<OUT_T>(acc_reg[t]);
        }
      }
      """
  }

  private static func simdgroupMXFP4GemmKernel(outDType: DType) -> MLXFast.MLXFastKernel {
    let key = "w4a8_simdgroup8x8_mxfp4_v1_\(dtypeTag(outDType))"
    return cached(key) {
      let header = unpackHelperHeader + "#include <metal_simdgroup_matrix>\n"
      let source = buildSimdgroupPerGroupSource(groupSize: 32, outDType: outDType, scaleDType: .uint8, isSwitch: false, isMXFP4: true)
      return MLXFast.metalKernel(
        name: "orvlet_w4a8_mxfp4_sg_v1_\(key)",
        inputNames: ["qx", "x_scales", "w", "w_scales"],
        outputNames: ["out"],
        source: source,
        header: header,
        ensureRowContiguous: true
      )
    }
  }

  private static func simdgroupGemmKernel(
    groupSize: Int, outDType: DType, scaleDType: DType
  ) -> MLXFast.MLXFastKernel {
    let key = "w4a8_simdgroup8x8_v2_g\(groupSize)_\(dtypeTag(outDType))_s\(dtypeTag(scaleDType))"
    return cached(key) {
      let header = "#include <metal_simdgroup_matrix>\n"
      let source = buildSimdgroupPerGroupSource(groupSize: groupSize, outDType: outDType, scaleDType: scaleDType, isSwitch: false)
      return MLXFast.metalKernel(
        name: "orvlet_w4a8_prefill_gemm_v2_\(key)",
        inputNames: ["qx", "x_scales", "x_sums", "w", "w_scales", "w_biases"],
        outputNames: ["out"],
        source: source,
        header: header,
        ensureRowContiguous: true
      )
    }
  }

  // MARK: - 2b. Zero-Sync GPU MoE SwitchGLU Expert Tiling & Grouped W4A8 GEMM

  private static func switchTilesKernel(indexDType: DType) -> MLXFast.MLXFastKernel {
    let key = "w4a8_switch_tiles_v1_\(dtypeTag(indexDType))"
    return cached(key) {
      let idxT = metalType(indexDType)
      return MLXFast.metalKernel(
        name: "orvlet_w4a8_switch_tiles_v1_\(key)",
        inputNames: ["indices", "meta"],
        outputNames: ["tiles"],
        source: """
          typedef \(idxT) IDX_T;
          const uint total_rows = uint(meta[0]);
          const uint num_experts = uint(meta[1]);
          const uint max_tiles = uint(meta[2]);
          const uint tid = thread_index_in_threadgroup;
          const uint total_words = max_tiles * 3u;
          for (uint i = tid; i < total_words; i += 128u) {
            tiles[i] = 0u;
          }
          threadgroup_barrier(mem_flags::mem_device);
          if (tid == 0u) {
            uint tile_idx = 0u;
            uint pos = 0u;
            while (pos < total_rows && tile_idx < max_tiles) {
              const uint e = uint(indices[pos]);
              if (e >= num_experts) { break; }
              uint lo = pos + 1u, hi = total_rows;
              while (lo < hi) {
                const uint mid = (lo + hi) >> 1u;
                if (uint(indices[mid]) <= e) { lo = mid + 1u; }
                else { hi = mid; }
              }
              const uint end = lo;
              for (uint r0 = pos; r0 < end && tile_idx < max_tiles; r0 += 64u) {
                const uint cnt = min(64u, end - r0);
                tiles[tile_idx * 3u] = e;
                tiles[tile_idx * 3u + 1u] = r0;
                tiles[tile_idx * 3u + 2u] = cnt;
                tile_idx += 1u;
              }
              pos = end;
            }
          }
          """,
        header: "#include <metal_stdlib>\n",
        ensureRowContiguous: true
      )
    }
  }

  private static func naxSwitchGemmKernel(
    groupSize: Int,
    outDType: DType,
    scaleDType: DType
  ) -> MLXFast.MLXFastKernel {
    let key = "w4a8_nax_switch_v1_g\(groupSize)_\(dtypeTag(outDType))_s\(dtypeTag(scaleDType))"
    return cached(key) {
      let header = unpackHelperHeader + """
        #include <metal_tensor>
        #include <MetalPerformancePrimitives/MetalPerformancePrimitives.h>

        """
      let source = buildNaxPerGroupSource(groupSize: groupSize, outDType: outDType, scaleDType: scaleDType, isSwitch: true)
      return MLXFast.metalKernel(
        name: "orvlet_w4a8_switch_gemm_v1_\(key)",
        inputNames: ["qx", "x_scales", "x_sums", "w", "w_scales", "w_biases", "tiles"],
        outputNames: ["out"],
        source: source,
        header: header,
        ensureRowContiguous: true
      )
    }
  }

  private static func simdgroupSwitchGemmKernel(
    groupSize: Int,
    outDType: DType,
    scaleDType: DType
  ) -> MLXFast.MLXFastKernel {
    let key = "w4a8_sg_switch_v1_g\(groupSize)_\(dtypeTag(outDType))_s\(dtypeTag(scaleDType))"
    return cached(key) {
      let header = "#include <metal_simdgroup_matrix>\n"
      let source = buildSimdgroupPerGroupSource(groupSize: groupSize, outDType: outDType, scaleDType: scaleDType, isSwitch: true)
      return MLXFast.metalKernel(
        name: "orvlet_w4a8_switch_gemm_v1_\(key)",
        inputNames: ["qx", "x_scales", "x_sums", "w", "w_scales", "w_biases", "tiles"],
        outputNames: ["out"],
        source: source,
        header: header,
        ensureRowContiguous: true
      )
    }
  }

  /// Dispatches the full per-group W4A8 prefill GEMM (`orvlet_quantize_act_int8_adapt_v1` /
  /// `orvlet_quantize_act_int8_v2` + `orvlet_w4a8_prefill_gemm_v2` with FP32 per-group accumulation).
  static func matmul(
    _ x: MLXArray,
    weight: MLXArray,
    scales: MLXArray,
    biases: MLXArray,
    groupSize: Int,
    tile: TileConfig? = nil,
    backend: GemmBackend? = nil
  ) -> MLXArray {
    let k = x.dim(-1)
    let n = weight.dim(0)
    let m = x.size / max(1, k)
    let chosenBackend = backend ?? ((metal4TensorOpsAvailable && k.isMultiple(of: 64) && (x.dtype == .float16 || x.dtype == .bfloat16)) ? .naxPerGroup : .simdgroup8x8)

    let output: MLXArray
    switch chosenBackend {
    case .naxInlinePerGroup:
      let (qx, xScales, xSums) = quantizeActivations(x, groupSize: groupSize, perToken: false)
      let gemm = naxInlineDenseGemmKernel(groupSize: groupSize, outDType: x.dtype, scaleDType: scales.dtype)
      let gridX = ((n + 63) / 64) * 32
      let gridY = ((m + 63) / 64) * 4
      output = gemm(
        [qx, xScales, xSums, weight, scales, biases],
        grid: (gridX, gridY, 1),
        threadGroup: (32, 4, 1),
        outputShapes: [[m, n]],
        outputDTypes: [x.dtype]
      )[0]
    case .naxPerGroup:
      let numGroups = k / groupSize
      let flat = x.reshaped(m, k)
      let gridX = ((n + 63) / 64) * 32
      let gridY = ((m + 63) / 64) * 4
      if m <= inlineUnpackMaxRows || !k.isMultiple(of: 256) {
        // Inline threadgroup 4-bit unpack: eliminates transient [N, K] global INT8 weight buffer
        // and cuts HBM weight traffic by 2.5x-5x for interactive/medium prefill chunks.
        let (qx, xScales, xSums) = quantizeActivations(x, groupSize: groupSize, perToken: false)
        let gemm = naxInlineDenseGemmKernel(groupSize: groupSize, outDType: x.dtype, scaleDType: scales.dtype)
        output = gemm(
          [qx, xScales, xSums, weight, scales, biases],
          grid: (gridX, gridY, 1),
          threadGroup: (32, 4, 1),
          outputShapes: [[m, n]],
          outputDTypes: [x.dtype]
        )[0]
      } else {
        let numBlocks = k / 256
        let totalBlocks = m * numBlocks
        let qGridY = ((totalBlocks + 3) / 4) * 4
        let qKernel = perGroupQuantizeAdaptiveKernel(groupSize: groupSize, dtype: flat.dtype)
        let quantized = qKernel(
          [flat],
          grid: (32, qGridY, 1),
          threadGroup: (32, 4, 1),
          outputShapes: [[m, k], [numBlocks, m], [numGroups, m], [m, numGroups]],
          outputDTypes: [.int8, .float32, .float32, .bfloat16]
        )
        let unpack = unpackW4AdaptiveKernel(groupSize: groupSize, scaleDType: scales.dtype)
        let unpacked = unpack(
          [weight, scales, biases],
          grid: (32, n * 4, 1),
          threadGroup: (32, 4, 1),
          outputShapes: [[n, k], [numBlocks, n], [numGroups, n], [n, numGroups]],
          outputDTypes: [.int8, .float32, .float32, .bfloat16]
        )
        let gemm = naxAdaptiveGemmKernel(groupSize: groupSize, numGroups: numGroups, outDType: x.dtype)
        output = gemm(
          [quantized[0], quantized[1], quantized[2], quantized[3], unpacked[0], unpacked[1], unpacked[2], unpacked[3]],
          grid: (gridX, gridY, 1),
          threadGroup: (32, 4, 1),
          outputShapes: [[m, n]],
          outputDTypes: [x.dtype]
        )[0]
      }
    case .simdgroup8x8:
      let (qx, xScales, xSums) = quantizeActivations(x, groupSize: groupSize, perToken: false)
      let gemm = simdgroupGemmKernel(groupSize: groupSize, outDType: x.dtype, scaleDType: scales.dtype)
      let gridX = ((n + 63) / 64) * 32
      let gridY = ((m + 63) / 64) * 4
      output = gemm(
        [qx, xScales, xSums, weight, scales, biases],
        grid: (gridX, gridY, 1),
        threadGroup: (32, 4, 1),
        outputShapes: [[m, n]],
        outputDTypes: [x.dtype]
      )[0]
    }
    return output.reshaped(x.shape.dropLast() + [n])
  }

  /// Exact MXFP4 -> INT8 NAX W4A8 prefill GEMM (`arXiv:2611.00486`, `groupSize = 32`, `uint8` E8M0
  /// scales, zero affine bias, inline threadgroup E2M1x2 unpack with zero `[N, K]` global buffer).
  static func mxfp4Matmul(
    _ x: MLXArray,
    weight: MLXArray,
    scales: MLXArray,
    backend: GemmBackend? = nil
  ) -> MLXArray {
    let k = x.dim(-1)
    let n = weight.dim(0)
    let m = x.size / max(1, k)
    let chosenBackend = backend ?? ((metal4TensorOpsAvailable && k.isMultiple(of: 64) && (x.dtype == .float16 || x.dtype == .bfloat16)) ? .naxInlinePerGroup : .simdgroup8x8)
    let (qx, xScales, _) = quantizeActivations(x, groupSize: 32, perToken: false)
    let gridX = ((n + 63) / 64) * 32
    let gridY = ((m + 63) / 64) * 4
    let gemm: MLXFast.MLXFastKernel = switch chosenBackend {
    case .naxPerGroup, .naxInlinePerGroup:
      naxInlineMXFP4GemmKernel(outDType: x.dtype)
    case .simdgroup8x8:
      simdgroupMXFP4GemmKernel(outDType: x.dtype)
    }
    let output = gemm(
      [qx, xScales, weight, scales],
      grid: (gridX, gridY, 1),
      threadGroup: (32, 4, 1),
      outputShapes: [[m, n]],
      outputDTypes: [x.dtype]
    )[0]
    return output.reshaped(x.shape.dropLast() + [n])
  }

  /// Dispatches grouped per-group W4A8 prefill GEMM over sorted MoE `SwitchGLU` expert assignments
  /// with zero host synchronization (`orvlet_w4a8_switch_tiles_v1` + `orvlet_w4a8_switch_gemm_v1`).
  static func switchMatmul(
    _ x: MLXArray,
    indices: MLXArray,
    weight: MLXArray,
    scales: MLXArray,
    biases: MLXArray,
    groupSize: Int,
    numExperts: Int,
    backend: GemmBackend? = nil
  ) -> MLXArray {
    let k = x.dim(-1)
    let n = weight.dim(1)
    let totalRows = x.size / max(1, k)
    let chosenBackend = backend ?? ((metal4TensorOpsAvailable && k.isMultiple(of: groupSize) && (x.dtype == .float16 || x.dtype == .bfloat16)) ? .naxPerGroup : .simdgroup8x8)

    let (qx, xScales, xSums) = quantizeActivations(x, groupSize: groupSize, perToken: false)
    let maxTiles = (totalRows + 63) / 64 + numExperts
    let meta = MLXArray([Int32(totalRows), Int32(numExperts), Int32(maxTiles)])
    let tileKernel = switchTilesKernel(indexDType: indices.dtype)
    let tiles = tileKernel(
      [indices, meta],
      grid: (128, 1, 1),
      threadGroup: (128, 1, 1),
      outputShapes: [[maxTiles, 3]],
      outputDTypes: [.uint32]
    )[0]

    let gemm: MLXFast.MLXFastKernel = switch chosenBackend {
    case .naxPerGroup, .naxInlinePerGroup:
      naxSwitchGemmKernel(groupSize: groupSize, outDType: x.dtype, scaleDType: scales.dtype)
    case .simdgroup8x8:
      simdgroupSwitchGemmKernel(groupSize: groupSize, outDType: x.dtype, scaleDType: scales.dtype)
    }
    let gridX = ((n + 63) / 64) * 32
    let output = gemm(
      [qx, xScales, xSums, weight, scales, biases, tiles],
      grid: (gridX, 4, maxTiles),
      threadGroup: (32, 4, 1),
      outputShapes: [[totalRows, n]],
      outputDTypes: [x.dtype]
    )[0]
    return output.reshaped(x.shape.dropLast() + [n])
  }

  // MARK: - 3. Load-Time Logit-Difference Safety Gate

  /// Compares W4A8 output/logits against an FP16/BF16 reference tensor and checks max diff,
  /// mean diff, finiteness, and top-1 argmax preservation.
  static func evaluateLogitDifferenceGate(
    w4a8: MLXArray,
    reference: MLXArray,
    maxLogitDifference: Float = defaultMaxLogitDifference,
    meanLogitDifference: Float = defaultMeanLogitDifference,
    requireTop1Match: Bool = true
  ) -> GateResult {
    let wF = w4a8.asType(.float32)
    let rF = reference.asType(.float32)
    guard wF.shape == rF.shape, wF.size > 0 else {
      return GateResult(passed: false, maxDiff: .infinity, meanDiff: .infinity, top1Match: false,
        reason: "shape mismatch (\(wF.shape) vs \(rF.shape))")
    }
    guard all(isFinite(wF)).item(Bool.self), all(isFinite(rF)).item(Bool.self) else {
      return GateResult(passed: false, maxDiff: .infinity, meanDiff: .infinity, top1Match: false,
        reason: "non-finite W4A8 or reference logits")
    }
    let diff = abs(wF - rF)
    let maxDiff = diff.max().item(Float.self)
    let meanDiff = diff.mean().item(Float.self)
    let lastDim = wF.dim(-1)
    let wRows = wF.reshaped(-1, lastDim)
    let rRows = rF.reshaped(-1, lastDim)
    let top1Match = all(argMax(wRows, axis: -1) .== argMax(rRows, axis: -1)).item(Bool.self)
    let passed = maxDiff <= maxLogitDifference && meanDiff <= meanLogitDifference && (!requireTop1Match || top1Match)
    var reason: String? = nil
    if !passed {
      var parts: [String] = []
      if maxDiff > maxLogitDifference {
        parts.append(String(format: "maxDiff %.4f > %.4f", maxDiff, maxLogitDifference))
      }
      if meanDiff > meanLogitDifference {
        parts.append(String(format: "meanDiff %.4f > %.4f", meanDiff, meanLogitDifference))
      }
      if requireTop1Match && !top1Match {
        parts.append("top-1 argmax mismatch")
      }
      reason = parts.joined(separator: "; ")
    }
    return GateResult(passed: passed, maxDiff: maxDiff, meanDiff: meanDiff, top1Match: top1Match, reason: reason)
  }

  private static func evaluateLayerOutputGate(
    w4a8Out: MLXArray,
    refOut: MLXArray,
    maxLogitDifference: Float,
    meanLogitDifference: Float
  ) -> GateResult {
    let numericGate = evaluateLogitDifferenceGate(
      w4a8: w4a8Out, reference: refOut,
      maxLogitDifference: maxLogitDifference, meanLogitDifference: meanLogitDifference,
      requireTop1Match: false
    )
    let rF = refOut.asType(.float32).reshaped(-1, refOut.dim(-1))
    let wF = w4a8Out.asType(.float32).reshaped(-1, w4a8Out.dim(-1))
    let top2 = sorted(rF, axis: -1)[0..., (rF.dim(-1) - 2)...]
    let margins = top2[0..., 1] - top2[0..., 0]
    let clearMask = margins .> Float(0.25)
    let hasClearRows = any(clearMask).item(Bool.self)
    let clearTop1: Bool
    if hasClearRows {
      let matches = argMax(wF, axis: -1) .== argMax(rF, axis: -1)
      clearTop1 = all(which(clearMask, matches, MLXArray(true))).item(Bool.self)
    } else {
      let bestRow = argMax(margins, axis: 0).item(Int.self)
      clearTop1 = argMax(wF[bestRow], axis: -1).item(Int.self) == argMax(rF[bestRow], axis: -1).item(Int.self)
    }
    let passed = numericGate.passed && clearTop1
    let reason = !numericGate.passed ? numericGate.reason : (!clearTop1 ? "top-1 argmax mismatch on high-margin row" : nil)
    return GateResult(passed: passed, maxDiff: numericGate.maxDiff, meanDiff: numericGate.meanDiff, top1Match: clearTop1, reason: reason)
  }

  /// Runs a bounded calibration probe on a `QuantizedLinear` layer's loaded weights at `rows = prefillMinTokens`.
  static func probeLayer(
    _ layer: QuantizedLinear,
    rows: Int = prefillMinTokens,
    maxLogitDifference: Float = defaultMaxLogitDifference,
    meanLogitDifference: Float = defaultMeanLogitDifference,
    injectFault: Bool = false
  ) -> GateResult {
    let (_, k) = layer.shape
    let key = MLXRandom.key(0x2152_CAFE)
    let dtype: DType
    var w4a8Out: MLXArray
    var refOut: MLXArray
    if layer.mode == .mxfp4 && layer.biases == nil && layer.scales.dtype == .uint8 {
      dtype = .bfloat16
      let x = (MLXRandom.normal([rows, k], key: key) * 0.25).asType(dtype)
      w4a8Out = mxfp4Matmul(x, weight: layer.weight, scales: layer.scales)
      refOut = quantizedMM(
        x, layer.weight, scales: layer.scales, biases: nil,
        transpose: true, groupSize: layer.groupSize, bits: layer.bits, mode: .mxfp4
      )
    } else if let biases = layer.biases {
      dtype = layer.scales.dtype == .float32 ? DType.float16 : layer.scales.dtype
      let x = (MLXRandom.normal([rows, k], key: key) * 0.25).asType(dtype)
      w4a8Out = matmul(x, weight: layer.weight, scales: layer.scales, biases: biases, groupSize: layer.groupSize)
      refOut = quantizedMM(
        x, layer.weight, scales: layer.scales, biases: biases,
        transpose: true, groupSize: layer.groupSize, bits: layer.bits, mode: layer.mode
      )
    } else {
      return GateResult(passed: false, maxDiff: .infinity, meanDiff: .infinity, top1Match: false,
        reason: "unsupported quantized layer layout (mode=\(layer.mode))")
    }
    if let bias = layer.bias {
      w4a8Out = w4a8Out + bias
      refOut = refOut + bias
    }
    if injectFault { w4a8Out = w4a8Out * 2.5 + 3.0 }
    eval(w4a8Out, refOut)
    return evaluateLayerOutputGate(
      w4a8Out: w4a8Out, refOut: refOut,
      maxLogitDifference: maxLogitDifference, meanLogitDifference: meanLogitDifference)
  }

  /// Extracts quantized tensors and geometry from a `QuantizedSwitchLinear` via public `Module.parameters()`.
  static func switchParameters(_ layer: QuantizedSwitchLinear) -> (
    weight: MLXArray, scales: MLXArray, biases: MLXArray, bias: MLXArray?,
    numExperts: Int, outputDims: Int, inputDims: Int
  )? {
    var weight: MLXArray?
    var scales: MLXArray?
    var biases: MLXArray?
    var bias: MLXArray?
    for (key, value) in layer.parameters().flattened() {
      switch key {
      case "weight": weight = value
      case "scales": scales = value
      case "biases": biases = value
      case "bias": bias = value
      default: break
      }
    }
    guard let weight, let scales, let biases, weight.ndim == 3, scales.ndim == 3, biases.ndim == 3 else {
      return nil
    }
    let numExperts = weight.dim(0)
    let outputDims = weight.dim(1)
    let inputDims = scales.dim(2) * layer.groupSize
    return (weight, scales, biases, bias, numExperts, outputDims, inputDims)
  }

  /// Runs a bounded calibration probe on a `QuantizedSwitchLinear` expert bank at `rows = prefillMinTokens`.
  static func probeSwitchLayer(
    _ layer: QuantizedSwitchLinear,
    rows: Int = prefillMinTokens,
    maxLogitDifference: Float = defaultMaxLogitDifference,
    meanLogitDifference: Float = defaultMeanLogitDifference,
    injectFault: Bool = false
  ) -> GateResult {
    guard let params = switchParameters(layer) else {
      return GateResult(passed: false, maxDiff: .infinity, meanDiff: .infinity, top1Match: false,
        reason: "missing QuantizedSwitchLinear affine tensors")
    }
    let dtype = params.scales.dtype == .float32 ? DType.float16 : params.scales.dtype
    let key = MLXRandom.key(0x2152_BEEF)
    let x = (MLXRandom.normal([rows, 1, params.inputDims], key: key) * 0.25).asType(dtype)
    let unsortedIndices = (0..<rows).map { UInt32(($0 * 17 + 3) % params.numExperts) }.sorted()
    let indices = MLXArray(unsortedIndices)
    var w4a8Out = switchMatmul(
      x, indices: indices, weight: params.weight, scales: params.scales, biases: params.biases,
      groupSize: layer.groupSize, numExperts: params.numExperts)
    if let bias = params.bias { w4a8Out = w4a8Out + bias[indices].expandedDimensions(axis: -2) }
    if injectFault { w4a8Out = w4a8Out * 2.5 + 3.0 }
    var refOut = MLX.gatherQuantizedMM(
      x, params.weight, scales: params.scales, biases: params.biases,
      rhsIndices: indices, transpose: true, groupSize: layer.groupSize, bits: layer.bits,
      mode: layer.mode, sortedIndices: true)
    if let bias = params.bias { refOut = refOut + bias[indices].expandedDimensions(axis: -2) }
    eval(w4a8Out, refOut)
    return evaluateLayerOutputGate(
      w4a8Out: w4a8Out, refOut: refOut,
      maxLogitDifference: maxLogitDifference, meanLogitDifference: meanLogitDifference)
  }

  /// Installs `NativeW4A8QuantizedLinear` and `NativeW4A8QuantizedSwitchLinear` on eligible 4-bit
  /// affine layers of `model` ONLY when explicitly opted in, chip-eligible (M5+), and the load-time
  /// logit-difference safety gate (per-shape probes plus optional full-model forward check on
  /// `verificationTokens`) passes. Returns a status receipt in all cases; fails closed to FP16 on any failure.
  @discardableResult
  static func installIfEnabled(
    on model: any LanguageModel,
    runtimeOptIn: Bool = false,
    profile: ChipProfile? = nil,
    maxLogitDifference: Float = defaultMaxLogitDifference,
    meanLogitDifference: Float = defaultMeanLogitDifference,
    injectFault: Bool = false,
    verificationTokens: [Int]? = nil
  ) -> Status {
    let resolvedProfile = profile ?? chipProfileOverride ?? .current
    let optedIn = isOptedIn(optionFlag: optionEnabled.value || runtimeOptIn)
    guard optedIn else {
      return Status(
        optedIn: false, eligibleChip: isChipEligible(resolvedProfile), active: false,
        gatePassed: false, wrappedLayers: 0, probedShapes: 0,
        maxLogitDiff: nil, meanLogitDiff: nil, top1Match: nil,
        fallbackReason: nil)
    }
    let chipOK = isChipEligible(resolvedProfile)
    guard chipOK else {
      return Status(
        optedIn: true, eligibleChip: false, active: false,
        gatePassed: false, wrappedLayers: 0, probedShapes: 0,
        maxLogitDiff: nil, meanLogitDiff: nil, top1Match: nil,
        fallbackReason: "Apple M5+ with Metal 4 tensor ops required (detected \(resolvedProfile.name.isEmpty ? "unknown" : resolvedProfile.name))")
    }
    guard Device.defaultDevice().deviceType == .gpu else {
      return Status(
        optedIn: true, eligibleChip: true, active: false,
        gatePassed: false, wrappedLayers: 0, probedShapes: 0,
        maxLogitDiff: nil, meanLogitDiff: nil, top1Match: nil,
        fallbackReason: "default MLX device is not GPU")
    }

    var originals: [(String, Module)] = []
    var replacements: [(String, Module)] = []
    var probedByShape: [String: GateResult] = [:]
    var worstMax: Float = 0
    var worstMean: Float = 0
    var allTop1 = true

    for (path, module) in model.leafModules().flattened().sorted(by: { $0.0 < $1.0 }) {
      if let layer = module as? QuantizedLinear, type(of: layer) == QuantizedLinear.self {
        let (n, k) = layer.shape
        guard supports(
          inputWidth: k, outputWidth: n, groupSize: layer.groupSize, bits: layer.bits,
          mode: layer.mode, hasBiases: layer.biases != nil, hasGlobalScale: layer.globalScale != nil
        ) else { continue }
        let shapeKey = "linear/\(n)x\(k)/g\(layer.groupSize)/\(layer.scales.dtype)"
        if probedByShape[shapeKey] == nil {
          let gate = probeLayer(
            layer, rows: prefillMinTokens,
            maxLogitDifference: maxLogitDifference, meanLogitDifference: meanLogitDifference,
            injectFault: injectFault)
          probedByShape[shapeKey] = gate
          if gate.maxDiff.isFinite { worstMax = max(worstMax, gate.maxDiff) }
          if gate.meanDiff.isFinite { worstMean = max(worstMean, gate.meanDiff) }
          allTop1 = allTop1 && gate.top1Match
          if !gate.passed {
            return Status(
              optedIn: true, eligibleChip: true, active: false,
              gatePassed: false, wrappedLayers: 0, probedShapes: probedByShape.count,
              maxLogitDiff: gate.maxDiff.isFinite ? gate.maxDiff : nil,
              meanLogitDiff: gate.meanDiff.isFinite ? gate.meanDiff : nil,
              top1Match: gate.top1Match,
              fallbackReason: "logit-difference gate failed on \(shapeKey): \(gate.reason ?? "threshold exceeded")")
          }
        }
        originals.append((path, layer))
        replacements.append((path, NativeW4A8QuantizedLinear(layer)))
      } else if let switchLayer = module as? QuantizedSwitchLinear,
        type(of: switchLayer) == QuantizedSwitchLinear.self,
        let params = switchParameters(switchLayer)
      {
        guard supports(
          inputWidth: params.inputDims, outputWidth: params.outputDims,
          groupSize: switchLayer.groupSize, bits: switchLayer.bits,
          mode: switchLayer.mode, hasBiases: true, hasGlobalScale: false
        ) else { continue }
        let shapeKey = "switch/\(params.numExperts)x\(params.outputDims)x\(params.inputDims)/g\(switchLayer.groupSize)/\(params.scales.dtype)"
        if probedByShape[shapeKey] == nil {
          let gate = probeSwitchLayer(
            switchLayer, rows: prefillMinTokens,
            maxLogitDifference: maxLogitDifference, meanLogitDifference: meanLogitDifference,
            injectFault: injectFault)
          probedByShape[shapeKey] = gate
          if gate.maxDiff.isFinite { worstMax = max(worstMax, gate.maxDiff) }
          if gate.meanDiff.isFinite { worstMean = max(worstMean, gate.meanDiff) }
          allTop1 = allTop1 && gate.top1Match
          if !gate.passed {
            return Status(
              optedIn: true, eligibleChip: true, active: false,
              gatePassed: false, wrappedLayers: 0, probedShapes: probedByShape.count,
              maxLogitDiff: gate.maxDiff.isFinite ? gate.maxDiff : nil,
              meanLogitDiff: gate.meanDiff.isFinite ? gate.meanDiff : nil,
              top1Match: gate.top1Match,
              fallbackReason: "logit-difference gate failed on \(shapeKey): \(gate.reason ?? "threshold exceeded")")
          }
        }
        if let wrapped = NativeW4A8QuantizedSwitchLinear(switchLayer) {
          originals.append((path, switchLayer))
          replacements.append((path, wrapped))
        }
      }
    }

    guard !replacements.isEmpty else {
      return Status(
        optedIn: true, eligibleChip: true, active: false,
        gatePassed: false, wrappedLayers: 0, probedShapes: 0,
        maxLogitDiff: nil, meanLogitDiff: nil, top1Match: nil,
        fallbackReason: "no eligible 4-bit affine QuantizedLinear or QuantizedSwitchLinear layers")
    }

    // Capture full-model FP16/BF16 reference final-token logits before installing W4A8 wrappers.
    var referenceFullLogits: MLXArray? = nil
    if let tokens = verificationTokens, tokens.count >= prefillMinTokens {
      do {
        let refCache = try model.newCache(parameters: nil)
        let input = LMInput.Text(tokens: MLXArray(tokens.map(Int32.init), [1, tokens.count]))
        let refOut = model(input, cache: refCache, state: nil)
        let lastRef = refOut.logits[0..., (refOut.logits.dim(1) - 1)..., 0...]
        eval(lastRef)
        referenceFullLogits = lastRef
      } catch {
        return Status(
          optedIn: true, eligibleChip: true, active: false,
          gatePassed: false, wrappedLayers: 0, probedShapes: probedByShape.count,
          maxLogitDiff: worstMax, meanLogitDiff: worstMean, top1Match: allTop1,
          fallbackReason: "full-model reference logit probe failed: \(error.localizedDescription)")
      }
    }

    do {
      try EngineOQQuantizer.replaceModules(in: model, replacements)
      model.invalidateCompiledTraces()
    } catch {
      return Status(
        optedIn: true, eligibleChip: true, active: false,
        gatePassed: false, wrappedLayers: 0, probedShapes: probedByShape.count,
        maxLogitDiff: worstMax, meanLogitDiff: worstMean, top1Match: allTop1,
        fallbackReason: "module replacement failed: \(error.localizedDescription)")
    }

    // Full-model end-to-end logit verification: catches cross-layer drift and real-activation outliers.
    if let tokens = verificationTokens, let refLogits = referenceFullLogits {
      let revert = {
        _ = try? EngineOQQuantizer.replaceModules(in: model, originals)
        model.invalidateCompiledTraces()
      }
      do {
        let w4a8Cache = try model.newCache(parameters: nil)
        let input = LMInput.Text(tokens: MLXArray(tokens.map(Int32.init), [1, tokens.count]))
        let w4a8Out = model(input, cache: w4a8Cache, state: nil)
        let lastW4A8 = w4a8Out.logits[0..., (w4a8Out.logits.dim(1) - 1)..., 0...]
        eval(lastW4A8)
        let fullGate = evaluateLogitDifferenceGate(
          w4a8: lastW4A8,
          reference: refLogits,
          maxLogitDifference: maxLogitDifference,
          meanLogitDifference: meanLogitDifference,
          requireTop1Match: true)
        if fullGate.maxDiff.isFinite { worstMax = max(worstMax, fullGate.maxDiff) }
        if fullGate.meanDiff.isFinite { worstMean = max(worstMean, fullGate.meanDiff) }
        allTop1 = allTop1 && fullGate.top1Match
        if !fullGate.passed {
          revert()
          return Status(
            optedIn: true, eligibleChip: true, active: false,
            gatePassed: false, wrappedLayers: 0, probedShapes: probedByShape.count,
            maxLogitDiff: fullGate.maxDiff.isFinite ? fullGate.maxDiff : nil,
            meanLogitDiff: fullGate.meanDiff.isFinite ? fullGate.meanDiff : nil,
            top1Match: fullGate.top1Match,
            fallbackReason: "full-model logit gate failed: \(fullGate.reason ?? "threshold exceeded")")
        }
      } catch {
        revert()
        return Status(
          optedIn: true, eligibleChip: true, active: false,
          gatePassed: false, wrappedLayers: 0, probedShapes: probedByShape.count,
          maxLogitDiff: worstMax, meanLogitDiff: worstMean, top1Match: false,
          fallbackReason: "full-model W4A8 logit probe failed: \(error.localizedDescription)")
      }
    }

    return Status(
      optedIn: true, eligibleChip: true, active: true,
      gatePassed: true, wrappedLayers: replacements.count, probedShapes: probedByShape.count,
      maxLogitDiff: worstMax, meanLogitDiff: worstMean, top1Match: allTop1,
      fallbackReason: nil)
  }
}

/// `QuantizedLinear` wrapper that routes prefill calls (`M >= NativeW4A8Prefill.prefillMinTokens`,
/// FP16/BF16, GPU) through the per-group W4A8 Metal pipeline while keeping decode (`M < 128`) and
/// unsupported shapes untouched on the inherited FP16/BF16 `QuantizedLinear` path.
final class NativeW4A8QuantizedLinear: QuantizedLinear {
  private let w4a8Eligible: Bool

  init(_ other: QuantizedLinear) {
    let (n, k) = other.shape
    w4a8Eligible = NativeW4A8Prefill.supports(
      inputWidth: k, outputWidth: n, groupSize: other.groupSize, bits: other.bits,
      mode: other.mode, hasBiases: other.biases != nil, hasGlobalScale: other.globalScale != nil)
    super.init(
      weight: other.weight, bias: other.bias, scales: other.scales, biases: other.biases,
      groupSize: other.groupSize, bits: other.bits, mode: other.mode, globalScale: other.globalScale)
    freeze()
  }

  override func callAsFunction(_ x: MLXArray) -> MLXArray {
    guard w4a8Eligible,
      Device.defaultDevice().deviceType == .gpu,
      x.ndim >= 2,
      x.dtype == .float16 || x.dtype == .bfloat16
    else {
      return super.callAsFunction(x)
    }
    let k = x.dim(-1)
    let rows = k > 0 ? (x.size / k) : 0
    guard rows >= NativeW4A8Prefill.prefillMinTokens else {
      return super.callAsFunction(x)
    }
    var result: MLXArray
    if mode == .mxfp4 && biases == nil && scales.dtype == .uint8 {
      result = NativeW4A8Prefill.mxfp4Matmul(x, weight: weight, scales: scales)
    } else if mode == .affine, let biases, x.dtype == scales.dtype || scales.dtype == .float32 {
      result = NativeW4A8Prefill.matmul(
        x, weight: weight, scales: scales, biases: biases, groupSize: groupSize)
    } else {
      return super.callAsFunction(x)
    }
    if let bias { result = result + bias }
    return result
  }
}

/// `SwitchLinear` wrapper that routes sorted MoE prefill dispatches (`totalRows >= 128`, FP16/BF16,
/// GPU) through the grouped per-group W4A8 Metal pipeline while keeping decode (`totalRows < 128`
/// or unsorted expert indices) bit-identical to `QuantizedSwitchLinear` (`MLX.gatherQuantizedMM`),
/// sharing the original quantized tensors with zero weight duplication.
final class NativeW4A8QuantizedSwitchLinear: SwitchLinear, Quantized {
  @ModuleInfo(key: "scales") var scales: MLXArray
  @ModuleInfo(key: "biases") var biases: MLXArray?

  let groupSize: Int
  let bits: Int
  let mode: QuantizationMode

  /// Boxed tensor references so MLXNN parameter reflection does not duplicate `SwitchLinear`'s
  /// registered `"weight"` and `"bias"` entries.
  private final class Tensors {
    let weight: MLXArray
    let bias: MLXArray?
    let numExperts: Int
    let outputDims: Int
    let inputDims: Int
    init(weight: MLXArray, bias: MLXArray?, numExperts: Int, outputDims: Int, inputDims: Int) {
      self.weight = weight
      self.bias = bias
      self.numExperts = numExperts
      self.outputDims = outputDims
      self.inputDims = inputDims
    }
  }

  private let tensors: Tensors
  private let w4a8Eligible: Bool

  init?(_ other: QuantizedSwitchLinear) {
    guard let params = NativeW4A8Prefill.switchParameters(other) else { return nil }
    self.groupSize = other.groupSize
    self.bits = other.bits
    self.mode = other.mode
    self._scales.wrappedValue = params.scales
    self._biases.wrappedValue = params.biases
    self.tensors = Tensors(
      weight: params.weight, bias: params.bias,
      numExperts: params.numExperts, outputDims: params.outputDims, inputDims: params.inputDims)
    self.w4a8Eligible = NativeW4A8Prefill.supports(
      inputWidth: params.inputDims, outputWidth: params.outputDims,
      groupSize: other.groupSize, bits: other.bits,
      mode: other.mode, hasBiases: true, hasGlobalScale: false)
    super.init(
      inputDims: params.inputDims, outputDims: params.outputDims, numExperts: params.numExperts,
      weight: params.weight, bias: params.bias)
    freeze()
  }

  override func callAsFunction(
    _ x: MLXArray, _ indices: MLXArray, sortedIndices: Bool = false
  ) -> MLXArray {
    if w4a8Eligible,
      sortedIndices,
      Device.defaultDevice().deviceType == .gpu,
      x.ndim >= 2,
      x.dtype == .float16 || x.dtype == .bfloat16,
      x.dtype == scales.dtype || scales.dtype == .float32,
      indices.ndim == 1,
      indices.dtype == .uint32 || indices.dtype == .int32,
      let biases
    {
      let k = x.dim(-1)
      let totalRows = k > 0 ? (x.size / k) : 0
      if totalRows >= NativeW4A8Prefill.prefillMinTokens,
        indices.dim(0) == totalRows,
        k == tensors.inputDims
      {
        var result = NativeW4A8Prefill.switchMatmul(
          x, indices: indices, weight: tensors.weight, scales: scales, biases: biases,
          groupSize: groupSize, numExperts: tensors.numExperts)
        if let bias = tensors.bias {
          let b = bias[indices]
          result = result + (result.ndim > b.ndim ? b.expandedDimensions(axis: -2) : b)
        }
        return result
      }
    }

    var result = MLX.gatherQuantizedMM(
      x,
      tensors.weight,
      scales: scales,
      biases: biases,
      rhsIndices: indices,
      transpose: true,
      groupSize: groupSize,
      bits: bits,
      mode: mode,
      sortedIndices: sortedIndices
    )
    if let bias = tensors.bias {
      let b = bias[indices]
      result = result + (result.ndim > b.ndim ? b.expandedDimensions(axis: -2) : b)
    }
    return result
  }
}
