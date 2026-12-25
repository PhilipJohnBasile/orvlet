// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Custom fused Metal kernels (K1-K6), Row 1704 five-gate contract specs, grouped/sorted multi-row
// MoE execution, and `MLX.compile` decode acceleration for Thinking Machines Inkling-2-Mini
// (`specs/orvlet-engine-inkling-family.md`):
// - K1 (`orvlet_inkling2_sconv_clip_v1`): fused 4-tap static/dynamic `sconv` + Q/K/R L2-clip
//   (`22.6274` / `8.0`) + unweighted V RMSNorm + global log-scaling `tau(t)`.
// - K2 (`orvlet_inkling2_situ_moe_v1`): fused FP32 `SiTU` (`(4*tanh(g/4))*sigmoid(g)*(25*tanh(u/25))`)
//   with raw uncapped `g` in `sigmoid(g)`, paired with multi-row `gatherQMM`.
// - K3 (`orvlet_inkling2_attnres_mix_v1` & `orvlet_inkling2_attnres_gate_v1`): fused FP32 `AttnRes`
//   depth-attention mix and rank-64 cross-pass `MessageGate` (`(1 - tanh(f))*x + tanh(g)*m`).
// - K4 (`orvlet_inkling2_softcap_slice_argmax_v1`): fused device-side `softcap(30)` +
//   `[:unpadded_vocab_size]` slice + argmax.
// - K5 (`orvlet_inkling2_relbias_mask_v1`): fused relative-position bias gather + SWA/causal ring
//   visibility + per-query attention sink subtraction (`bias - sink`) emitting native `T` SDPA masks.
// - K6 (`orvlet_inkling2_sconv_residual_v1`): fused 4-tap post-attention / post-MLP causal short
//   convolution + residual scaling (`(conv4(window) + x_0) / sqrt(5)`).

import Foundation
import MLX
import MLXLMCommon
import MLXNN

enum NativeInkling2Kernels {
  /// Lock-free C `getenv` check (`!= "0"`), avoiding `ProcessInfo.processInfo.environment` copying
  /// the entire process environment dictionary on every kernel call.
  @inline(__always)
  static func envFlagNotZero(_ name: UnsafePointer<CChar>) -> Bool {
    guard let ptr = getenv(name) else { return true }
    return !(ptr[0] == 0x30 && ptr[1] == 0)
  }

  /// Lock-free C `getenv` opt-in check (`== "1"`).
  @inline(__always)
  static func envFlagIsOne(_ name: UnsafePointer<CChar>) -> Bool {
    guard let ptr = getenv(name) else { return false }
    return ptr[0] == 0x31 && ptr[1] == 0
  }

  /// Global kill-switch (`ORVLET_INKLING2_METAL_KERNELS=0` forces pure MLX reference math).
  @inline(__always)
  static var metalKernelsEnabled: Bool {
    envFlagNotZero("ORVLET_INKLING2_METAL_KERNELS") && Device.defaultDevice().deviceType == .gpu
  }

  // MARK: - Pre-Evaluated Hot-Path Constant Buffers (Zero Per-Token Allocations)

  private final class ConstantCache: @unchecked Sendable {
    let lock = NSLock()
    var onesByLen: [Int: MLXArray] = [:]
    var unitWeightByDim: [Int: MLXArray] = [:]
    var k2CapsByKey: [UInt64: MLXArray] = [:]
    var k4ParamsByKey: [UInt32: MLXArray] = [:]
    var k6ParamsByKey: [UInt32: MLXArray] = [:]
    var k8ScaleByKey: [UInt32: MLXArray] = [:]
    var epsByKey: [UInt32: MLXArray] = [:]
  }

  private static let cache = ConstantCache()

  nonisolated(unsafe) private static let defaultEps1e6F32: MLXArray = {
    let a = MLXArray([Float(1e-6), Float(0.0)])
    eval(a)
    return a
  }()

  static func epsBufF32(eps: Float) -> MLXArray {
    if eps == 1e-6 { return defaultEps1e6F32 }
    let key = eps.bitPattern
    return cache.lock.withLock {
      if let hit = cache.epsByKey[key] { return hit }
      let a = MLXArray([eps, Float(0.0)])
      eval(a)
      cache.epsByKey[key] = a
      return a
    }
  }

  nonisolated(unsafe) static let dummyZeroF32: MLXArray = {
    let a = MLXArray.zeros([1], dtype: .float32)
    eval(a)
    return a
  }()

  nonisolated(unsafe) private static let onesLen1F32: MLXArray = {
    let a = MLXArray.ones([1], dtype: .float32)
    eval(a)
    return a
  }()

  nonisolated(unsafe) private static let onesLen8F32: MLXArray = {
    let a = MLXArray.ones([8], dtype: .float32)
    eval(a)
    return a
  }()

  nonisolated(unsafe) private static let unitWeight2304F32: MLXArray = {
    let a = MLXArray.ones([2304], dtype: .float32)
    eval(a)
    return a
  }()

  nonisolated(unsafe) private static let k2DefaultCapsF32: MLXArray = {
    let a = MLXArray([Float(4.0), Float(25.0)])
    eval(a)
    return a
  }()

  nonisolated(unsafe) private static let k4DefaultParamsF32: MLXArray = {
    let a = MLXArray([Float(30.0), Float(0.0)])
    eval(a)
    return a
  }()

  nonisolated(unsafe) private static let k6DefaultParamsF32: MLXArray = {
    let a = MLXArray([Float(1.0 / sqrt(5.0)), Float(0.0)])
    eval(a)
    return a
  }()

  static func onesF32(length: Int) -> MLXArray {
    if length == 1 { return onesLen1F32 }
    if length == 8 { return onesLen8F32 }
    return cache.lock.withLock {
      if let hit = cache.onesByLen[length] { return hit }
      let a = MLXArray.ones([length], dtype: .float32)
      eval(a)
      cache.onesByLen[length] = a
      return a
    }
  }

  static func unitWeightF32(dim: Int) -> MLXArray {
    if dim == 2304 { return unitWeight2304F32 }
    return cache.lock.withLock {
      if let hit = cache.unitWeightByDim[dim] { return hit }
      let a = MLXArray.ones([dim], dtype: .float32)
      eval(a)
      cache.unitWeightByDim[dim] = a
      return a
    }
  }

  static func k2CapsF32(gateSoftcap: Float?, upSoftcap: Float?) -> MLXArray {
    let g = gateSoftcap ?? 0.0
    let u = upSoftcap ?? 0.0
    if g == 4.0 && u == 25.0 { return k2DefaultCapsF32 }
    let key = (UInt64(g.bitPattern) << 32) | UInt64(u.bitPattern)
    return cache.lock.withLock {
      if let hit = cache.k2CapsByKey[key] { return hit }
      let a = MLXArray([g, u])
      eval(a)
      cache.k2CapsByKey[key] = a
      return a
    }
  }

  static func k4ParamsF32(softcap: Float?) -> MLXArray {
    let c = softcap ?? 0.0
    if c == 30.0 { return k4DefaultParamsF32 }
    let key = c.bitPattern
    return cache.lock.withLock {
      if let hit = cache.k4ParamsByKey[key] { return hit }
      let a = MLXArray([c, Float(0.0)])
      eval(a)
      cache.k4ParamsByKey[key] = a
      return a
    }
  }

  static func k6ParamsF32(invScale: Float) -> MLXArray {
    if invScale == Float(1.0 / sqrt(5.0)) { return k6DefaultParamsF32 }
    let key = invScale.bitPattern
    return cache.lock.withLock {
      if let hit = cache.k6ParamsByKey[key] { return hit }
      let a = MLXArray([invScale, Float(0.0)])
      eval(a)
      cache.k6ParamsByKey[key] = a
      return a
    }
  }

  static func k8ScaleBufF32(scale: Float) -> MLXArray {
    let key = scale.bitPattern
    return cache.lock.withLock {
      if let hit = cache.k8ScaleByKey[key] { return hit }
      let a = MLXArray([scale, Float(0.0)])
      eval(a)
      cache.k8ScaleByKey[key] = a
      return a
    }
  }

  // MARK: - K1: Fused 4-Tap sconv + L2-Clip / Unweighted RMSNorm + Global tau(t)

  /// Template parameters:
  /// - `T`: element type (`float`, `float16_t`, `bfloat16_t`)
  /// - `L`: query sequence length (`>= 1`)
  /// - `H`: number of heads (`numKVHeads` for K/V, `numHeads` for Q/R)
  /// - `D`: per-head dimension (`16`, `64`, `128`, etc., `<= 1024`)
  /// - `DO_CONV`: `1` to apply causal 4-tap convolution over `window[b, l..l+3, h, d]`, `0` to read `window[b, l, h, d]` directly
  /// - `DO_DYN`: `1` for lag-major dynamic convolution (`w[0]` = lag 0, `/ 3.0`), `0` for static causal convolution (`w[3]` = lag 0, `/ sqrt(5)`)
  /// - `HAS_SCALE`: `1` to apply per-head/channel `scale[h, d]` before L2-clip
  /// - `IS_RMS`: `1` for unweighted RMSNorm (V), `0` for L2-clip (Q/K/R)
  /// - `STRIDE_L`: time stride of `window` (`L + 3` when `DO_CONV == 1`, `L` when `DO_CONV == 0`)
  ///
  /// Inputs:
  /// - `window`: `[B, STRIDE_L, H, D]` of `T`
  /// - `weight`: `[H * D, 4]` of `float` (static conv taps; unused dummy `[1]` when `DO_CONV == 0`)
  /// - `dyn_weight`: `[B, L, H, 4]` of `float` (lag-major dynamic taps; unused dummy `[1]` when `DO_DYN == 0`)
  /// - `scale`: `[H, D]` of `float` (per-channel clip scale; unused dummy `[1]` when `HAS_SCALE == 0`)
  /// - `tau`: `[L]` of `float` (position log-scale; `1.0` when sliding/unscaled)
  /// - `params`: `[4]` of `float` (`[inv_conv_scale, threshold, eps, 0.0]`)
  /// Output:
  /// - `out`: `[B, L, H, D]` of `T`
  static let k1SconvClipRegistration = NativeRegisteredMetalKernel(
    name: "orvlet_inkling2_sconv_clip_v1",
    inputNames: ["window", "weight", "dyn_weight", "scale", "tau", "params"],
    outputNames: ["out"],
    source: #"""
    uint row = threadgroup_position_in_grid.y;
    uint tid = thread_position_in_threadgroup.x;
    uint tpg = threads_per_threadgroup.x;
    uint lane = thread_index_in_simdgroup;
    uint sg = simdgroup_index_in_threadgroup;
    uint num_sg = (tpg + 31u) / 32u;

    uint h = row % uint(H);
    uint bl = row / uint(H);
    uint l = bl % uint(L);
    uint b = bl / uint(L);

    float inv_conv_scale = params[0];
    float threshold = params[1];
    float eps = params[2];
    float tau_val = tau[l];

    float cached[4];
    int count = 0;
    float local_sq = 0.0f;

    uint base_ch = h * uint(D);
    uint dyn_base = ((b * uint(L) + l) * uint(H) + h) * 4u;

    for (uint d = tid; d < uint(D); d += tpg) {
      float val;
      if (DO_CONV == 1) {
        uint idx3 = (((b * uint(STRIDE_L) + l + 0u) * uint(H) + h) * uint(D) + d);
        uint idx2 = (((b * uint(STRIDE_L) + l + 1u) * uint(H) + h) * uint(D) + d);
        uint idx1 = (((b * uint(STRIDE_L) + l + 2u) * uint(H) + h) * uint(D) + d);
        uint idx0 = (((b * uint(STRIDE_L) + l + 3u) * uint(H) + h) * uint(D) + d);
        float x3 = float(window[idx3]);
        float x2 = float(window[idx2]);
        float x1 = float(window[idx1]);
        float x0 = float(window[idx0]);
        uint w_base = (base_ch + d) * 4u;
        if (DO_DYN == 1) {
          float w0 = float(weight[w_base + 0u]) + float(dyn_weight[dyn_base + 0u]);
          float w1 = float(weight[w_base + 1u]) + float(dyn_weight[dyn_base + 1u]);
          float w2 = float(weight[w_base + 2u]) + float(dyn_weight[dyn_base + 2u]);
          float w3 = float(weight[w_base + 3u]) + float(dyn_weight[dyn_base + 3u]);
          val = (x0 * w0 + x1 * w1 + x2 * w2 + x3 * w3 + x0) * inv_conv_scale;
        } else {
          float w0 = float(weight[w_base + 0u]);
          float w1 = float(weight[w_base + 1u]);
          float w2 = float(weight[w_base + 2u]);
          float w3 = float(weight[w_base + 3u]);
          val = (x3 * w0 + x2 * w1 + x1 * w2 + x0 * w3 + x0) * inv_conv_scale;
        }
      } else {
        uint idx = (((b * uint(STRIDE_L) + l) * uint(H) + h) * uint(D) + d);
        val = float(window[idx]);
      }
      if (HAS_SCALE == 1) {
        val = val * float(scale[base_ch + d]);
      }
      if (count < 4) {
        cached[count] = val;
      }
      count += 1;
      local_sq += val * val;
    }

    threadgroup float tg_sum[32];
    float sg_total = simd_sum(local_sq);
    if (lane == 0u) {
      tg_sum[sg] = sg_total;
    }
    threadgroup_barrier(mem_flags::mem_threadgroup);

    if (sg == 0u) {
      float v = (lane < num_sg) ? tg_sum[lane] : 0.0f;
      float total = simd_sum(v);
      if (lane == 0u) {
        tg_sum[0] = total;
      }
    }
    threadgroup_barrier(mem_flags::mem_threadgroup);

    float sum_sq = tg_sum[0];
    float factor;
    if (IS_RMS == 1) {
      factor = rsqrt(sum_sq / float(D) + eps);
    } else {
      float norm = sqrt(sum_sq);
      float raw = threshold / (norm + eps);
      factor = isnan(norm) ? norm : ((raw < 1.0f) ? raw : 1.0f);
    }
    float combined = factor * tau_val;

    uint out_row_base = row * uint(D);
    int idx_c = 0;
    for (uint d = tid; d < uint(D); d += tpg) {
      float val = cached[idx_c];
      idx_c += 1;
      out[out_row_base + d] = T(val * combined);
    }
    """#
  )

  static let k1SconvClipKernel = k1SconvClipRegistration.make()

  /// Zero-concat two-pointer `(state [B, 3, H, D], x [B, L, H, D])` K1 kernel emitting BOTH:
  /// - `out [B, L, H, D]` of `T` (4-tap static/dynamic sconv + L2-clip or unweighted RMSNorm + `tau`)
  /// - `window [B, L + 3, H, D]` of `T` (`[state, x]` for O(1) `nextState` and speculative rollback)
  /// Eliminates 96 `concatenated([past, kRaw/vRaw], axis: 1)` dispatches per token across 48 visits.
  static let k1SconvClipNoCatRegistration = NativeRegisteredMetalKernel(
    name: "orvlet_inkling2_sconv_clip_nocat_v1",
    inputNames: ["state", "x", "weight", "dyn_weight", "tau", "params"],
    outputNames: ["out", "window"],
    source: #"""
    uint row = threadgroup_position_in_grid.y;
    uint tid = thread_position_in_threadgroup.x;
    uint tpg = threads_per_threadgroup.x;
    uint lane = thread_index_in_simdgroup;
    uint sg = simdgroup_index_in_threadgroup;
    uint num_sg = (tpg + 31u) / 32u;

    uint h = row % uint(H);
    uint bl = row / uint(H);
    uint l = bl % uint(L);
    uint b = bl / uint(L);

    float inv_conv_scale = params[0];
    float threshold = params[1];
    float eps = params[2];
    float tau_val = tau[l];

    constexpr uint STRIDE_L = uint(L) + 3u;
    uint base_ch = h * uint(D);
    uint dyn_base = ((b * uint(L) + l) * uint(H) + h) * 4u;

    float cached[4];
    int count = 0;
    float local_sq = 0.0f;

    for (uint d = tid; d < uint(D); d += tpg) {
      if (l == 0u) {
        for (uint p = 0u; p < 3u; ++p) {
          T sv = state[(((b * 3u + p) * uint(H) + h) * uint(D) + d)];
          window[(((b * STRIDE_L + p) * uint(H) + h) * uint(D) + d)] = sv;
        }
      }
      T cur = x[(((b * uint(L) + l) * uint(H) + h) * uint(D) + d)];
      window[(((b * STRIDE_L + l + 3u) * uint(H) + h) * uint(D) + d)] = cur;

      float x3 = (l + 0u < 3u)
        ? float(state[(((b * 3u + l + 0u) * uint(H) + h) * uint(D) + d)])
        : float(x[(((b * uint(L) + l - 3u) * uint(H) + h) * uint(D) + d)]);
      float x2 = (l + 1u < 3u)
        ? float(state[(((b * 3u + l + 1u) * uint(H) + h) * uint(D) + d)])
        : float(x[(((b * uint(L) + l - 2u) * uint(H) + h) * uint(D) + d)]);
      float x1 = (l + 2u < 3u)
        ? float(state[(((b * 3u + l + 2u) * uint(H) + h) * uint(D) + d)])
        : float(x[(((b * uint(L) + l - 1u) * uint(H) + h) * uint(D) + d)]);
      float x0 = float(cur);

      uint w_base = (base_ch + d) * 4u;
      float val;
      if (DO_DYN == 1) {
        float w0 = float(weight[w_base + 0u]) + float(dyn_weight[dyn_base + 0u]);
        float w1 = float(weight[w_base + 1u]) + float(dyn_weight[dyn_base + 1u]);
        float w2 = float(weight[w_base + 2u]) + float(dyn_weight[dyn_base + 2u]);
        float w3 = float(weight[w_base + 3u]) + float(dyn_weight[dyn_base + 3u]);
        val = (x0 * w0 + x1 * w1 + x2 * w2 + x3 * w3 + x0) * inv_conv_scale;
      } else {
        float w0 = float(weight[w_base + 0u]);
        float w1 = float(weight[w_base + 1u]);
        float w2 = float(weight[w_base + 2u]);
        float w3 = float(weight[w_base + 3u]);
        val = (x3 * w0 + x2 * w1 + x1 * w2 + x0 * w3 + x0) * inv_conv_scale;
      }
      if (count < 4) {
        cached[count] = val;
      }
      count += 1;
      local_sq += val * val;
    }

    threadgroup float tg_sum[32];
    float sg_total = simd_sum(local_sq);
    if (lane == 0u) {
      tg_sum[sg] = sg_total;
    }
    threadgroup_barrier(mem_flags::mem_threadgroup);

    if (sg == 0u) {
      float v = (lane < num_sg) ? tg_sum[lane] : 0.0f;
      float total = simd_sum(v);
      if (lane == 0u) {
        tg_sum[0] = total;
      }
    }
    threadgroup_barrier(mem_flags::mem_threadgroup);

    float sum_sq = tg_sum[0];
    float factor;
    if (IS_RMS == 1) {
      factor = rsqrt(sum_sq / float(D) + eps);
    } else {
      float norm = sqrt(sum_sq);
      float raw = threshold / (norm + eps);
      factor = isnan(norm) ? norm : ((raw < 1.0f) ? raw : 1.0f);
    }
    float combined = factor * tau_val;

    uint out_row_base = row * uint(D);
    int idx_c = 0;
    for (uint d = tid; d < uint(D); d += tpg) {
      float val = cached[idx_c];
      idx_c += 1;
      out[out_row_base + d] = T(val * combined);
    }
    """#
  )

  static let k1SconvClipNoCatKernel = k1SconvClipNoCatRegistration.make()

  /// Zero-concat K1 entry point reading `(state [B, 3, H, D]?, x [B, L, H, D])` directly and
  /// returning `(out [B, L, H, D], window [B, L + 3, H, D])` in a single Metal launch.
  static func fusedSconvClipNoCat(
    x: MLXArray,
    state: MLXArray?,
    weight: MLXArray,
    dynamicWeight: MLXArray?,
    tau: MLXArray?,
    invConvScale: Float,
    threshold: Float,
    eps: Float,
    isRMSNorm: Bool,
    precomputedParams: MLXArray? = nil
  ) -> (out: MLXArray, window: MLXArray) {
    let B = x.dim(0), L = x.dim(1), H = x.dim(2), D = x.dim(3)
    let dt = x.dtype
    let past = state.map { ($0.dtype == dt ? $0 : $0.asType(dt)).reshaped([B, 3, H, D]) }
      ?? MLXArray.zeros([B, 3, H, D], dtype: dt)
    guard metalKernelsEnabled, L > 0, D > 0, D <= 1024,
      [.float32, .float16, .bfloat16].contains(dt)
    else {
      let win = concatenated([past, x], axis: 1)
      let out = referenceSconvClip(
        window: win, weight: weight, dynamicWeight: dynamicWeight, scale: nil, tau: tau,
        invConvScale: invConvScale, threshold: threshold, eps: eps, isRMSNorm: isRMSNorm)
      return (out, win)
    }

    let tgX = min(256, max(32, ((D + 31) / 32) * 32))
    let wArg = weight.dtype == .float32 ? weight : weight.asType(.float32)
    let dynArg: MLXArray = dynamicWeight.map { $0.dtype == .float32 ? $0 : $0.asType(.float32) } ?? dummyZeroF32
    let tauArg: MLXArray = tau.map { ($0.dtype == .float32 ? $0 : $0.asType(.float32)).reshaped([L]) } ?? onesF32(length: L)
    let params = precomputedParams ?? MLXArray([invConvScale, threshold, eps, Float(0.0)])

    let outputs = k1SconvClipNoCatKernel(
      [past, x, wArg, dynArg, tauArg, params],
      template: [
        ("T", dt),
        ("L", L),
        ("H", H),
        ("D", D),
        ("DO_DYN", dynamicWeight != nil ? 1 : 0),
        ("IS_RMS", isRMSNorm ? 1 : 0),
      ],
      grid: (tgX, B * L * H, 1),
      threadGroup: (tgX, 1, 1),
      outputShapes: [[B, L, H, D], [B, L + 3, H, D]],
      outputDTypes: [dt, dt]
    )
    return (outputs[0], outputs[1])
  }

  /// Executes fused K1 on Apple Silicon GPU, falling back to exact FP32 MLX reference when
  /// disabled or when `D > 1024`.
  static func fusedSconvClip(
    window: MLXArray,
    weight: MLXArray?,
    dynamicWeight: MLXArray?,
    scale: MLXArray?,
    tau: MLXArray?,
    invConvScale: Float,
    threshold: Float,
    eps: Float,
    isRMSNorm: Bool,
    precomputedParams: MLXArray? = nil
  ) -> MLXArray {
    let B = window.dim(0)
    let strideL = window.dim(1)
    let H = window.dim(2)
    let D = window.dim(3)
    let doConv = weight != nil
    let doDyn = dynamicWeight != nil
    let L = doConv ? (strideL - 3) : strideL
    let hasScale = scale != nil

    guard metalKernelsEnabled, L > 0, D > 0, D <= 1024,
      [.float32, .float16, .bfloat16].contains(window.dtype)
    else {
      return referenceSconvClip(
        window: window, weight: weight, dynamicWeight: dynamicWeight, scale: scale, tau: tau,
        invConvScale: invConvScale, threshold: threshold, eps: eps, isRMSNorm: isRMSNorm)
    }

    let tgX = min(256, max(32, ((D + 31) / 32) * 32))
    let wArg: MLXArray = weight.map { $0.dtype == .float32 ? $0 : $0.asType(.float32) } ?? dummyZeroF32
    let dynArg: MLXArray = dynamicWeight.map { $0.dtype == .float32 ? $0 : $0.asType(.float32) } ?? dummyZeroF32
    let scaleArg: MLXArray = scale.map { $0.dtype == .float32 ? $0 : $0.asType(.float32) } ?? dummyZeroF32
    let tauArg: MLXArray = tau.map { ($0.dtype == .float32 ? $0 : $0.asType(.float32)).reshaped([L]) } ?? onesF32(length: L)
    let params = precomputedParams ?? MLXArray([invConvScale, threshold, eps, Float(0.0)])

    let outputs = k1SconvClipKernel(
      [window, wArg, dynArg, scaleArg, tauArg, params],
      template: [
        ("T", window.dtype),
        ("L", L),
        ("H", H),
        ("D", D),
        ("DO_CONV", doConv ? 1 : 0),
        ("DO_DYN", doDyn ? 1 : 0),
        ("HAS_SCALE", hasScale ? 1 : 0),
        ("IS_RMS", isRMSNorm ? 1 : 0),
        ("STRIDE_L", strideL),
      ],
      grid: (tgX, B * L * H, 1),
      threadGroup: (tgX, 1, 1),
      outputShapes: [[B, L, H, D]],
      outputDTypes: [window.dtype]
    )
    return outputs[0]
  }

  static func referenceSconvClip(
    window: MLXArray,
    weight: MLXArray?,
    dynamicWeight: MLXArray?,
    scale: MLXArray?,
    tau: MLXArray?,
    invConvScale: Float,
    threshold: Float,
    eps: Float,
    isRMSNorm: Bool
  ) -> MLXArray {
    let B = window.dim(0), strideL = window.dim(1), H = window.dim(2), D = window.dim(3)
    let dtype = window.dtype
    let wf = window.asType(.float32)
    var val: MLXArray
    if let weight {
      let L = strideL - 3
      let x3 = wf[0..., 0 ..< L, 0..., 0...]
      let x2 = wf[0..., 1 ..< (1 + L), 0..., 0...]
      let x1 = wf[0..., 2 ..< (2 + L), 0..., 0...]
      let x0 = wf[0..., 3 ..< (3 + L), 0..., 0...]
      let w4 = weight.asType(.float32).reshaped([1, 1, H, D, 4])
      if let dyn = dynamicWeight {
        let d4 = dyn.asType(.float32).reshaped([B, L, H, 1, 4])
        let wt = w4 + d4
        val = (
          x0 * wt[.ellipsis, 0] + x1 * wt[.ellipsis, 1]
          + x2 * wt[.ellipsis, 2] + x3 * wt[.ellipsis, 3] + x0
        ) * invConvScale
      } else {
        val = (
          x3 * w4[.ellipsis, 0] + x2 * w4[.ellipsis, 1]
          + x1 * w4[.ellipsis, 2] + x0 * w4[.ellipsis, 3] + x0
        ) * invConvScale
      }
    } else {
      val = wf
    }
    if let scale {
      val = val * scale.asType(.float32).reshaped([1, 1, H, D])
    }
    let sumSq = sum(val * val, axis: -1, keepDims: true)
    let factor: MLXArray
    if isRMSNorm {
      factor = rsqrt(sumSq / Float(D) + MLXArray(eps))
    } else {
      let norm = sqrt(sumSq)
      let raw = MLXArray(threshold) / (norm + MLXArray(eps))
      factor = which(isNaN(norm), norm, minimum(raw, MLXArray(Float(1.0))))
    }
    var out = val * factor
    if let tau {
      out = out * tau.asType(.float32).reshaped([1, out.dim(1), 1, 1])
    }
    return out.asType(dtype)
  }

  // MARK: - K2: Fused FP32 SiTU Activation & Grouped/Sorted Multi-Row MoE

  /// Fused `SiTU(g, u) = (gateCap * tanh(g / gateCap)) * sigmoid(g) * (upCap * tanh(u / upCap))`
  /// using **raw uncapped `g`** in `sigmoid(g)`, with optional per-row NVFP4 `outer_scale` folding
  /// (`HAS_OUTER_SCALE == 1`) so NVFP4 expert activations never materialize a separate full-width multiply.
  static let k2SituRegistration = NativeRegisteredMetalKernel(
    name: "orvlet_inkling2_situ_moe_v1",
    inputNames: ["gate_up", "caps", "outer_scale"],
    outputNames: ["out"],
    source: #"""
    uint idx = thread_position_in_grid.x;
    uint total = uint(ROWS) * uint(INTER);
    if (idx >= total) {
      return;
    }
    uint row = idx / uint(INTER);
    uint col = idx % uint(INTER);
    uint row_base = row * uint(2 * INTER);
    float g;
    float u;
    if (INTERLEAVED == 1) {
      g = float(gate_up[row_base + 2u * col]);
      u = float(gate_up[row_base + 2u * col + 1u]);
    } else {
      g = float(gate_up[row_base + col]);
      u = float(gate_up[row_base + uint(INTER) + col]);
    }
    if (HAS_OUTER_SCALE == 1) {
      float s = float(outer_scale[row]);
      g *= s;
      u *= s;
    }
    float g_cap_val = caps[0];
    float u_cap_val = caps[1];
    float g_capped = g;
    if (g_cap_val > 0.0f) {
      float gs = g / g_cap_val;
      float gt = (fabs(gs) > 20.0f) ? copysign(1.0f, gs) : tanh(gs);
      g_capped = g_cap_val * gt;
    }
    float u_capped = u;
    if (u_cap_val > 0.0f) {
      float us = u / u_cap_val;
      float ut = (fabs(us) > 20.0f) ? copysign(1.0f, us) : tanh(us);
      u_capped = u_cap_val * ut;
    }
    float sig_g = (g >= 0.0f)
      ? (1.0f / (1.0f + exp(-g)))
      : (exp(g) / (1.0f + exp(g)));
    out[idx] = T(g_capped * sig_g * u_capped);
    """#
  )

  static let k2SituKernel = k2SituRegistration.make()

  /// Applies fused K2 SiTU to `gateUp` of shape `[..., 2 * inter]`, returning `[..., inter]`.
  /// When `outerScale` (`[rows]` FP32) is supplied, folds per-expert NVFP4 scaling into K2.
  static func fusedSiTU(
    gateUp: MLXArray,
    gateSoftcap: Float?,
    upSoftcap: Float?,
    interleaved: Bool = false,
    outerScale: MLXArray? = nil
  ) -> MLXArray {
    let shape = gateUp.shape
    let width = shape.last ?? 0
    let inter = width / 2
    let rows = shape.dropLast().reduce(1, *)
    guard metalKernelsEnabled, rows > 0, inter > 0, width == 2 * inter,
      [.float32, .float16, .bfloat16].contains(gateUp.dtype)
    else {
      return referenceSiTU(
        gateUp: gateUp, gateSoftcap: gateSoftcap, upSoftcap: upSoftcap,
        interleaved: interleaved, outerScale: outerScale)
    }

    let flat = gateUp.reshaped([rows, width])
    let caps = k2CapsF32(gateSoftcap: gateSoftcap, upSoftcap: upSoftcap)
    let scaleArg: MLXArray = outerScale.map {
      ($0.dtype == .float32 ? $0 : $0.asType(.float32)).reshaped([rows])
    } ?? dummyZeroF32
    let total = rows * inter
    let tg = min(256, max(32, ((total + 31) / 32) * 32))
    let gridX = ((total + tg - 1) / tg) * tg
    let out = k2SituKernel(
      [flat, caps, scaleArg],
      template: [
        ("T", gateUp.dtype),
        ("ROWS", rows),
        ("INTER", inter),
        ("INTERLEAVED", interleaved ? 1 : 0),
        ("HAS_OUTER_SCALE", outerScale != nil ? 1 : 0),
      ],
      grid: (gridX, 1, 1),
      threadGroup: (tg, 1, 1),
      outputShapes: [[rows, inter]],
      outputDTypes: [gateUp.dtype]
    )[0]
    var outShape = Array(shape.dropLast())
    outShape.append(inter)
    return out.reshaped(outShape)
  }

  static func referenceSiTU(
    gateUp: MLXArray,
    gateSoftcap: Float?,
    upSoftcap: Float?,
    interleaved: Bool = false,
    outerScale: MLXArray? = nil
  ) -> MLXArray {
    let dtype = gateUp.dtype
    let inter = gateUp.dim(-1) / 2
    var g: MLXArray
    var u: MLXArray
    if interleaved {
      g = gateUp[.ellipsis, .stride(from: 0, by: 2)].asType(.float32)
      u = gateUp[.ellipsis, .stride(from: 1, by: 2)].asType(.float32)
    } else {
      g = gateUp[.ellipsis, ..<inter].asType(.float32)
      u = gateUp[.ellipsis, inter...].asType(.float32)
    }
    if let outerScale {
      let s = outerScale.asType(.float32).reshaped(Array(gateUp.shape.dropLast()) + [1])
      g = g * s
      u = u * s
    }
    let gCap = gateSoftcap.flatMap { $0 > 0 ? tanh(g / $0) * $0 : nil } ?? g
    let uCap = upSoftcap.flatMap { $0 > 0 ? tanh(u / $0) * $0 : nil } ?? u
    return (gCap * sigmoid(g) * uCap).asType(dtype)
  }

  /// Grouped/sorted multi-row MoE execution across decode, W2/W4/W8 verify, and prefill.
  /// Folds NVFP4 `outer_scale_multiplier` into K2 SiTU (`gate_up_proj`) and tiny `[B, L, K]`
  /// router weights (`down_proj`), and reduces routed expert outputs in 1 launch via `NativeHotPathWeightedMoESum`.
  ///
  /// When `rowExact == true` (Row 3285 speculative verify):
  /// - Packed GPU experts (`InklingPackedSwitchLinear`) stay on unsorted `M == 1` `gather_qmv`
  ///   even for CoPyro verify blocks (`totalTokens >= 16`) instead of switching to `gather_qmm_rhs_nax`.
  /// - CPU or unquantized `SwitchLinear` experts execute per row (`L == 1`) so every verify row
  ///   matches 1-token decode bit-for-bit.
  static func executeMoE(
    x: MLXArray,
    indices: MLXArray,
    weights: MLXArray,
    gateUpProj: SwitchLinear,
    downProj: SwitchLinear,
    gateSoftcap: Float?,
    upSoftcap: Float?,
    interleaved: Bool = false,
    rowExact: Bool = false
  ) -> MLXArray {
    let B = x.dim(0), L = x.dim(1), D = x.dim(2)
    let K = indices.dim(-1)
    let totalTokens = B * L

    let packedGateUp = gateUpProj as? InklingPackedSwitchLinear
    let packedDown = downProj as? InklingPackedSwitchLinear
    let bothPackedGPU = (packedGateUp != nil) && (packedDown != nil)
      && (Device.defaultDevice().deviceType == .gpu)

    if rowExact && L > 1 && !bothPackedGPU {
      var rows: [MLXArray] = []
      rows.reserveCapacity(L)
      for t in 0 ..< L {
        rows.append(executeMoE(
          x: x[0..., t ..< (t + 1), 0...],
          indices: indices[0..., t ..< (t + 1), 0...],
          weights: weights[0..., t ..< (t + 1), 0...],
          gateUpProj: gateUpProj,
          downProj: downProj,
          gateSoftcap: gateSoftcap,
          upSoftcap: upSoftcap,
          interleaved: interleaved,
          rowExact: false))
      }
      return concatenated(rows, axis: 1)
    }

    // Single-token decode, W2/W4/W8 verify blocks (`totalTokens < 16`), and packed GPU CoPyro
    // verify blocks (`rowExact && bothPackedGPU`): skip sort/unsort overhead and run direct
    // `M == 1` `gather_qmv` (with cached `lhsIndices`) + fused K2 SiTU + single-launch weighted sum.
    if totalTokens < 16 || (rowExact && bothPackedGPU) {
      let expanded = x.expandedDimensions(axes: [-2, -3])
      let gateUp: MLXArray
      let w13Scale: MLXArray?
      if let pGU = packedGateUp, let mult = pGU.outerScaleMultiplierF32 {
        gateUp = pGU.callUnscaled(expanded, indices, sortedIndices: false)
        w13Scale = mult[indices]
      } else {
        gateUp = gateUpProj(expanded, indices, sortedIndices: false)
        w13Scale = nil
      }
      let activated = fusedSiTU(
        gateUp: gateUp, gateSoftcap: gateSoftcap, upSoftcap: upSoftcap,
        interleaved: interleaved, outerScale: w13Scale)
      let expertOut: MLXArray
      let effWeights: MLXArray
      if let pDown = packedDown, let mult = pDown.outerScaleMultiplierF32 {
        expertOut = pDown.callUnscaled(activated, indices, sortedIndices: false).squeezed(axis: -2)
        effWeights = weights.asType(.float32) * mult[indices]
      } else {
        expertOut = downProj(activated, indices, sortedIndices: false).squeezed(axis: -2)
        effWeights = weights
      }
      return NativeHotPathWeightedMoESum.reduce(experts: expertOut, weights: effWeights, outputDType: x.dtype)
    }

    // Multi-row prefill (`totalTokens >= 16`): sort by expert ID for coalesced gatherQMM.
    let xFlat = x.reshaped([totalTokens, D])
    let idxFlat = indices.reshaped([totalTokens * K])
    let order = argSort(idxFlat)
    let sortedExperts = idxFlat[order]
    let sortedTokenIdx = floorDivide(order, MLXArray(Int32(K)))
    let xSorted = xFlat[sortedTokenIdx].expandedDimensions(axis: -2) // [T*K, 1, D]

    let gateUpSorted: MLXArray
    let w13ScaleSorted: MLXArray?
    if let pGU = packedGateUp, let mult = pGU.outerScaleMultiplierF32 {
      gateUpSorted = pGU.callUnscaled(xSorted, sortedExperts, sortedIndices: true)
      w13ScaleSorted = mult[sortedExperts]
    } else {
      gateUpSorted = gateUpProj(xSorted, sortedExperts, sortedIndices: true)
      w13ScaleSorted = nil
    }
    let activatedSorted = fusedSiTU(
      gateUp: gateUpSorted, gateSoftcap: gateSoftcap, upSoftcap: upSoftcap,
      interleaved: interleaved, outerScale: w13ScaleSorted)

    let downSorted: MLXArray
    let effWeights: MLXArray
    if let pDown = packedDown, let mult = pDown.outerScaleMultiplierF32 {
      downSorted = pDown.callUnscaled(activatedSorted, sortedExperts, sortedIndices: true).squeezed(axis: -2)
      effWeights = weights.asType(.float32) * mult[indices]
    } else {
      downSorted = downProj(activatedSorted, sortedExperts, sortedIndices: true).squeezed(axis: -2)
      effWeights = weights
    }

    let invOrder = argSort(order)
    let restored = downSorted[invOrder].reshaped([B, L, K, D])
    return NativeHotPathWeightedMoESum.reduce(experts: restored, weights: effWeights, outputDType: x.dtype)
  }

  // MARK: - K3: Fused FP32 AttnRes Depth-Attention Mix & Cross-Pass MessageGate

  /// Fused FP32 AttnRes depth-attention mix over `N` normalized depth blocks (`stacked: [ROWS, N, D]`)
  /// against `Q` learned queries (`query: [Q, D]`), emitting `[ROWS, Q, D]` with zero materialized
  /// intermediate score or probability matrices.
  static let k3AttnResMixRegistration = NativeRegisteredMetalKernel(
    name: "orvlet_inkling2_attnres_mix_v1",
    inputNames: ["stacked", "query"],
    outputNames: ["out"],
    source: #"""
    uint row_q = threadgroup_position_in_grid.y;
    uint tid = thread_position_in_threadgroup.x;
    uint tpg = threads_per_threadgroup.x;
    uint lane = thread_index_in_simdgroup;
    uint sg = simdgroup_index_in_threadgroup;
    uint num_sg = (tpg + 31u) / 32u;

    uint q = row_q % uint(Q);
    uint row = row_q / uint(Q);
    float inv_sqrt_d = rsqrt(float(D));

    threadgroup float tg_sum[32];
    threadgroup float tg_w[32];

    for (int n = 0; n < N; ++n) {
      float local_dot = 0.0f;
      uint s_base = (row * uint(N) + uint(n)) * uint(D);
      uint q_base = q * uint(D);
      for (uint d = tid; d < uint(D); d += tpg) {
        local_dot += float(stacked[s_base + d]) * float(query[q_base + d]);
      }
      float sg_total = simd_sum(local_dot);
      if (lane == 0u) {
        tg_sum[sg] = sg_total;
      }
      threadgroup_barrier(mem_flags::mem_threadgroup);
      if (sg == 0u) {
        float v = (lane < num_sg) ? tg_sum[lane] : 0.0f;
        float dot_val = simd_sum(v);
        if (lane == 0u) {
          tg_w[n] = dot_val * inv_sqrt_d;
        }
      }
      threadgroup_barrier(mem_flags::mem_threadgroup);
    }

    if (tid == 0u) {
      float max_s = tg_w[0];
      bool any_nan = isnan(max_s);
      for (int n = 1; n < N; ++n) {
        float s = tg_w[n];
        if (isnan(s)) { any_nan = true; }
        if (s > max_s) { max_s = s; }
      }
      if (any_nan) {
        for (int n = 0; n < N; ++n) { tg_w[n] = NAN; }
      } else {
        float denom = 0.0f;
        for (int n = 0; n < N; ++n) {
          float e = exp(tg_w[n] - max_s);
          tg_w[n] = e;
          denom += e;
        }
        float inv_denom = 1.0f / denom;
        for (int n = 0; n < N; ++n) {
          tg_w[n] *= inv_denom;
        }
      }
    }
    threadgroup_barrier(mem_flags::mem_threadgroup);

    uint out_base = row_q * uint(D);
    for (uint d = tid; d < uint(D); d += tpg) {
      float acc = 0.0f;
      for (int n = 0; n < N; ++n) {
        acc += tg_w[n] * float(stacked[(row * uint(N) + uint(n)) * uint(D) + d]);
      }
      out[out_base + d] = T(acc);
    }
    """#
  )

  static let k3AttnResMixKernel = k3AttnResMixRegistration.make()

  /// Zero-concat, zero-transpose, 1-barrier FP32 AttnRes depth-attention mix reading up to 8
  /// completed `[ROWS, D]` block buffers (`b0..b7`) plus `p` directly without stacking or copying.
  /// Template args: `NB` (`0...8` completed blocks; total sources `NS = NB + 1`), `Q`, `D`.
  static let k3AttnResDirectRegistration = NativeRegisteredMetalKernel(
    name: "orvlet_inkling2_attnres_direct_v1",
    inputNames: ["b0", "b1", "b2", "b3", "b4", "b5", "b6", "b7", "p", "query"],
    outputNames: ["out"],
    source: #"""
    uint row_q = threadgroup_position_in_grid.y;
    uint tid = thread_position_in_threadgroup.x;
    uint tpg = threads_per_threadgroup.x;
    uint lane = thread_index_in_simdgroup;
    uint sg = simdgroup_index_in_threadgroup;
    uint num_sg = (tpg + 31u) / 32u;

    uint q = row_q % uint(Q);
    uint row = row_q / uint(Q);
    float inv_sqrt_d = rsqrt(float(D));
    constexpr int NS = NB + 1;

    size_t r_base = (size_t)row * uint(D);
    size_t q_base = (size_t)q * uint(D);

    float dots[9];
    for (int n = 0; n < NS; ++n) { dots[n] = 0.0f; }

    for (uint d = tid; d < uint(D); d += tpg) {
      float qv = float(query[q_base + d]);
      if (NB > 0) { dots[0] += float(b0[r_base + d]) * qv; }
      if (NB > 1) { dots[1] += float(b1[r_base + d]) * qv; }
      if (NB > 2) { dots[2] += float(b2[r_base + d]) * qv; }
      if (NB > 3) { dots[3] += float(b3[r_base + d]) * qv; }
      if (NB > 4) { dots[4] += float(b4[r_base + d]) * qv; }
      if (NB > 5) { dots[5] += float(b5[r_base + d]) * qv; }
      if (NB > 6) { dots[6] += float(b6[r_base + d]) * qv; }
      if (NB > 7) { dots[7] += float(b7[r_base + d]) * qv; }
      dots[NB] += float(p[r_base + d]) * qv;
    }

    threadgroup float tg_red[9][32];
    for (int n = 0; n < NS; ++n) {
      float s = simd_sum(dots[n]);
      if (lane == 0u) {
        tg_red[n][sg] = s;
      }
    }
    threadgroup_barrier(mem_flags::mem_threadgroup);

    threadgroup float tg_w[9];
    if (tid == 0u) {
      float max_s = -INFINITY;
      bool any_nan = false;
      for (int n = 0; n < NS; ++n) {
        float tot = 0.0f;
        for (uint s = 0u; s < num_sg; ++s) { tot += tg_red[n][s]; }
        float sc = tot * inv_sqrt_d;
        tg_w[n] = sc;
        if (isnan(sc)) { any_nan = true; }
        if (sc > max_s) { max_s = sc; }
      }
      if (any_nan) {
        for (int n = 0; n < NS; ++n) { tg_w[n] = NAN; }
      } else {
        float denom = 0.0f;
        for (int n = 0; n < NS; ++n) {
          float e = exp(tg_w[n] - max_s);
          tg_w[n] = e;
          denom += e;
        }
        float inv_denom = 1.0f / denom;
        for (int n = 0; n < NS; ++n) { tg_w[n] *= inv_denom; }
      }
    }
    threadgroup_barrier(mem_flags::mem_threadgroup);

    float w_reg[9];
    for (int n = 0; n < NS; ++n) { w_reg[n] = tg_w[n]; }

    size_t out_base = (size_t)row_q * uint(D);
    for (uint d = tid; d < uint(D); d += tpg) {
      float acc = w_reg[NB] * float(p[r_base + d]);
      if (NB > 0) { acc += w_reg[0] * float(b0[r_base + d]); }
      if (NB > 1) { acc += w_reg[1] * float(b1[r_base + d]); }
      if (NB > 2) { acc += w_reg[2] * float(b2[r_base + d]); }
      if (NB > 3) { acc += w_reg[3] * float(b3[r_base + d]); }
      if (NB > 4) { acc += w_reg[4] * float(b4[r_base + d]); }
      if (NB > 5) { acc += w_reg[5] * float(b5[r_base + d]); }
      if (NB > 6) { acc += w_reg[6] * float(b6[r_base + d]); }
      if (NB > 7) { acc += w_reg[7] * float(b7[r_base + d]); }
      out[out_base + d] = acc;
    }
    """#
  )

  static let k3AttnResDirectKernel = k3AttnResDirectRegistration.make()

  /// Zero-concat, zero-transpose AttnRes depth mix over a Swift array of completed FP32 `[B, L, D]`
  /// block states plus `partialBlockStates [B, L, D]`, returning `[B, L, Q, D]` FP32.
  static func fusedAttnResMixDirect(
    blocks: [MLXArray],
    partialBlockStates: MLXArray,
    query: MLXArray
  ) -> MLXArray {
    let B = partialBlockStates.dim(0), L = partialBlockStates.dim(1), D = partialBlockStates.dim(2)
    let pF32 = partialBlockStates.dtype == .float32 ? partialBlockStates : partialBlockStates.asType(.float32)
    let qMat = (query.dtype == .float32 ? query : query.asType(.float32)).reshaped([-1, D])
    let Q = qMat.dim(0)

    // With 0 completed blocks, softmax over 1 source is identically 1.0 (0 Metal dispatches).
    if blocks.isEmpty {
      if Q == 1 {
        return pF32.expandedDimensions(axis: 2)
      }
      return broadcast(pF32.expandedDimensions(axis: 2), to: [B, L, Q, D])
    }

    let NB = blocks.count
    guard metalKernelsEnabled, NB <= 8, Q >= 1, B * L > 0, D > 0 else {
      let stacked = concatenated(blocks.map { $0.asType(.float32).expandedDimensions(axis: 0) }, axis: 0)
      return fusedAttnResMix(blockStates: stacked, partialBlockStates: pF32, query: qMat)
    }

    let pFlat = pF32.reshaped([B * L, D])
    var inputs: [MLXArray] = []
    inputs.reserveCapacity(10)
    for i in 0 ..< 8 {
      if i < NB {
        let bi = blocks[i]
        inputs.append((bi.dtype == .float32 ? bi : bi.asType(.float32)).reshaped([B * L, D]))
      } else {
        inputs.append(pFlat)
      }
    }
    inputs.append(pFlat)
    inputs.append(qMat)

    let tgX = min(256, max(32, ((D + 31) / 32) * 32))
    let out = k3AttnResDirectKernel(
      inputs,
      template: [("NB", NB), ("Q", Q), ("D", D)],
      grid: (tgX, B * L * Q, 1),
      threadGroup: (tgX, 1, 1),
      outputShapes: [[B * L, Q, D]],
      outputDTypes: [.float32]
    )[0]
    return out.reshaped([B, L, Q, D])
  }

  /// Fused FP32 cross-pass `MessageGate` combiner:
  /// `out = (1 - tanh(forget_raw)) * x + tanh(gain_raw) * m`.
  static let k3MessageGateRegistration = NativeRegisteredMetalKernel(
    name: "orvlet_inkling2_attnres_gate_v1",
    inputNames: ["x", "m", "forget_raw", "gain_raw"],
    outputNames: ["out"],
    source: #"""
    uint idx = thread_position_in_grid.x;
    if (idx >= uint(TOTAL)) {
      return;
    }
    float xv = float(x[idx]);
    float mv = float(m[idx]);
    float fr = float(forget_raw[idx]);
    float gr = float(gain_raw[idx]);
    float fv = (fabs(fr) > 20.0f) ? copysign(1.0f, fr) : tanh(fr);
    float gv = (fabs(gr) > 20.0f) ? copysign(1.0f, gr) : tanh(gr);
    out[idx] = T((1.0f - fv) * xv + gv * mv);
    """#
  )

  static let k3MessageGateKernel = k3MessageGateRegistration.make()

  /// Executes K3 fused FP32 AttnRes depth attention (`blockStates: [N_prev, B, L, D]?`,
  /// `partialBlockStates: [B, L, D]`, `query: [Q, D]` -> `[B, L, Q, D]` FP32).
  static func fusedAttnResMix(
    blockStates: MLXArray?,
    partialBlockStates: MLXArray,
    query: MLXArray
  ) -> MLXArray {
    let B = partialBlockStates.dim(0), L = partialBlockStates.dim(1), D = partialBlockStates.dim(2)
    let qMat = query.asType(.float32).reshaped([-1, D])
    let Q = qMat.dim(0)
    let stacked: MLXArray
    if let blockStates {
      stacked = concatenated([blockStates.asType(.float32), partialBlockStates.asType(.float32).expandedDimensions(axis: 0)], axis: 0)
    } else {
      stacked = partialBlockStates.asType(.float32).expandedDimensions(axis: 0)
    }
    let N = stacked.dim(0)
    // stacked: [N, B, L, D] -> moved: [B * L, N, D]
    let moved = stacked.transposed(1, 2, 0, 3).reshaped([B * L, N, D])

    guard metalKernelsEnabled, N >= 1, N <= 32, Q >= 1, B * L > 0, D > 0 else {
      return referenceAttnResMix(moved: moved, query: qMat, batch: B, length: L)
    }

    let tgX = min(256, max(32, ((D + 31) / 32) * 32))
    let out = k3AttnResMixKernel(
      [moved, qMat],
      template: [("T", DType.float32), ("N", N), ("Q", Q), ("D", D)],
      grid: (tgX, B * L * Q, 1),
      threadGroup: (tgX, 1, 1),
      outputShapes: [[B * L, Q, D]],
      outputDTypes: [.float32]
    )[0]
    return out.reshaped([B, L, Q, D])
  }

  static func referenceAttnResMix(moved: MLXArray, query: MLXArray, batch B: Int, length L: Int) -> MLXArray {
    let D = moved.dim(-1)
    let N = moved.dim(1)
    let Q = query.dim(0)
    let moved4 = moved.reshaped([B, L, N, D]).asType(.float32)
    let q = query.asType(.float32)
    let qT = q.transposed()
    let scale = Float(1.0 / sqrt(Double(D)))
    if Inkling2VerifyExactness.enabled && L > 1 {
      var rows: [MLXArray] = []
      rows.reserveCapacity(L)
      for i in 0 ..< L {
        let rowMoved = moved4[0..., i ..< (i + 1), 0..., 0...]
        let rowLogits = matmul(rowMoved, qT) * scale
        let rowWeights = softmax(rowLogits, axis: -2, precise: true)
        rows.append(matmul(rowWeights.swappedAxes(-1, -2), rowMoved).reshaped([B, 1, Q, D]))
      }
      return concatenated(rows, axis: 1)
    }
    let logits = matmul(moved4, qT) * scale
    let weights = softmax(logits, axis: -2, precise: true)
    return matmul(weights.swappedAxes(-1, -2), moved4).reshaped([B, L, Q, D])
  }

  /// Executes K3 fused FP32 cross-pass `MessageGate` combiner.
  static func fusedMessageGateCombine(
    x: MLXArray,
    message: MLXArray,
    forgetRaw: MLXArray,
    gainRaw: MLXArray
  ) -> MLXArray {
    let total = x.size
    guard metalKernelsEnabled, total > 0,
      [.float32, .float16, .bfloat16].contains(x.dtype)
    else {
      return referenceMessageGateCombine(x: x, message: message, forgetRaw: forgetRaw, gainRaw: gainRaw)
    }
    let tg = min(256, max(32, ((total + 31) / 32) * 32))
    let gridX = ((total + tg - 1) / tg) * tg
    let out = k3MessageGateKernel(
      [x.asType(.float32), message.asType(.float32), forgetRaw.asType(.float32), gainRaw.asType(.float32)],
      template: [("T", DType.float32), ("TOTAL", total)],
      grid: (gridX, 1, 1),
      threadGroup: (tg, 1, 1),
      outputShapes: [x.shape],
      outputDTypes: [.float32]
    )[0]
    return out
  }

  static func referenceMessageGateCombine(
    x: MLXArray,
    message: MLXArray,
    forgetRaw: MLXArray,
    gainRaw: MLXArray
  ) -> MLXArray {
    let forget = tanh(forgetRaw.asType(.float32))
    let gain = tanh(gainRaw.asType(.float32))
    return (1.0 - forget) * x.asType(.float32) + gain * message.asType(.float32)
  }

  // MARK: - K3c & K3d: Zero-Copy Fused MessageGate Prep & Packed Combine

  /// Clean-room K3c (`orvlet_inkling2_msggate_prep_v1`): reads `x` (`[BL, D]` when `X_SHARED == 1`,
  /// or `[BL, S, D]` when `X_SHARED == 0`) and `m` (`[BL, M_STRIDE, D]` at stream `M_OFF + s`)
  /// directly with ZERO broadcast, ZERO transpose, ZERO concat, and ZERO intermediate casts;
  /// computes both unweighted FP32 RMSNorms simultaneously in registers with 1 threadgroup barrier
  /// and writes contiguous `[S, BL, 2 * D]` in `OUT_T` (`down_proj` weight dtype).
  static let k3MsgGatePrepRegistration = NativeRegisteredMetalKernel(
    name: "orvlet_inkling2_msggate_prep_v1",
    inputNames: ["x", "m", "params"],
    outputNames: ["out"],
    source: #"""
    uint row = threadgroup_position_in_grid.y;
    uint tid = thread_position_in_threadgroup.x;
    uint tpg = threads_per_threadgroup.x;
    uint lane = thread_index_in_simdgroup;
    uint sg = simdgroup_index_in_threadgroup;
    uint num_sg = (tpg + 31u) / 32u;

    uint s = row / uint(BL);
    uint bl = row % uint(BL);
    float eps = params[0];

    size_t x_base = (X_SHARED == 1)
      ? ((size_t)bl * uint(D))
      : (((size_t)bl * uint(S) + s) * uint(D));
    size_t m_base = ((size_t)bl * uint(M_STRIDE) + (uint(M_OFF) + s)) * uint(D);

    float xv_reg[12];
    float mv_reg[12];
    float sx = 0.0f;
    float sm = 0.0f;
    uint slot = 0u;
    for (uint d = tid; d < uint(D); d += tpg) {
      float xv = float(x[x_base + d]);
      float mv = float(m[m_base + d]);
      if (slot < 12u) {
        xv_reg[slot] = xv;
        mv_reg[slot] = mv;
      }
      slot += 1u;
      sx += xv * xv;
      sm += mv * mv;
    }

    threadgroup float tg_sx[32];
    threadgroup float tg_sm[32];
    float sg_x = simd_sum(sx);
    float sg_m = simd_sum(sm);
    if (lane == 0u) {
      tg_sx[sg] = sg_x;
      tg_sm[sg] = sg_m;
    }
    threadgroup_barrier(mem_flags::mem_threadgroup);

    float tot_x = 0.0f;
    float tot_m = 0.0f;
    for (uint k = 0u; k < num_sg; ++k) {
      tot_x += tg_sx[k];
      tot_m += tg_sm[k];
    }
    float rx = rsqrt(tot_x / float(D) + eps);
    float rm = rsqrt(tot_m / float(D) + eps);

    size_t out_base = (size_t)row * uint(2 * D);
    slot = 0u;
    for (uint d = tid; d < uint(D); d += tpg) {
      float xv = (slot < 12u) ? xv_reg[slot] : float(x[x_base + d]);
      float mv = (slot < 12u) ? mv_reg[slot] : float(m[m_base + d]);
      slot += 1u;
      out[out_base + d] = OUT_T(xv * rx);
      out[out_base + uint(D) + d] = OUT_T(mv * rm);
    }
    """#
  )

  static let k3MsgGatePrepKernel = k3MsgGatePrepRegistration.make()

  /// Clean-room K3d (`orvlet_inkling2_msggate_combine_packed_v1`): reads `x` (`[BL, D]` or
  /// `[BL, S, D]`), `m` (`[BL, M_STRIDE, D]` at stream `M_OFF + s`), and packed `fg` (`[S, BL, 2*D]`)
  /// directly with ZERO slices, ZERO broadcasts, ZERO transposes, and ZERO FP32 pre-casts, emitting
  /// `[S, BL, D]` FP32 `(1 - tanh(forget)) * x + tanh(gain) * m`.
  static let k3MsgGateCombinePackedRegistration = NativeRegisteredMetalKernel(
    name: "orvlet_inkling2_msggate_combine_packed_v1",
    inputNames: ["x", "m", "fg"],
    outputNames: ["out"],
    source: #"""
    uint d = thread_position_in_grid.x;
    uint row = thread_position_in_grid.y;
    if (d >= uint(D) || row >= uint(S * BL)) {
      return;
    }
    uint s = row / uint(BL);
    uint bl = row % uint(BL);
    size_t x_base = (X_SHARED == 1)
      ? ((size_t)bl * uint(D))
      : (((size_t)bl * uint(S) + s) * uint(D));
    size_t m_base = ((size_t)bl * uint(M_STRIDE) + (uint(M_OFF) + s)) * uint(D);
    size_t fg_base = (size_t)row * uint(2 * D);

    float xv = float(x[x_base + d]);
    float mv = float(m[m_base + d]);
    float fr = float(fg[fg_base + d]);
    float gr = float(fg[fg_base + uint(D) + d]);
    float fv = (fabs(fr) > 20.0f) ? copysign(1.0f, fr) : tanh(fr);
    float gv = (fabs(gr) > 20.0f) ? copysign(1.0f, gr) : tanh(gr);
    out[(size_t)row * uint(D) + d] = (1.0f - fv) * xv + gv * mv;
    """#
  )

  static let k3MsgGateCombinePackedKernel = k3MsgGateCombinePackedRegistration.make()

  /// Zero-copy fused `MessageGate` input prep returning `[S, BL, 2 * D]` in `outputDType`.
  static func fusedMessageGatePrep(
    x: MLXArray,
    messages: MLXArray,
    streams S: Int,
    xShared: Bool,
    mStride: Int,
    mOffset: Int,
    eps: Float,
    outputDType: DType
  ) -> MLXArray {
    let D = x.dim(-1)
    let BL = xShared ? (x.size / max(1, D)) : (x.size / max(1, S * D))
    guard metalKernelsEnabled, BL > 0, S > 0, D > 0,
      [.float32, .float16, .bfloat16].contains(x.dtype),
      [.float32, .float16, .bfloat16].contains(messages.dtype),
      [.float32, .float16, .bfloat16].contains(outputDType)
    else {
      let xFlat: MLXArray
      if xShared {
        xFlat = broadcast(x.reshaped([1, BL, D]), to: [S, BL, D])
      } else {
        xFlat = x.reshaped([BL, S, D]).transposed(1, 0, 2)
      }
      let mFlat = contiguous(messages.reshaped([BL, mStride, D])[0..., mOffset ..< (mOffset + S), 0...].transposed(1, 0, 2))
      let nx = inklingUnweightedRMSNorm(contiguous(xFlat).asType(.float32), eps: eps)
      let nm = inklingUnweightedRMSNorm(mFlat.asType(.float32), eps: eps)
      return concatenated([nx, nm], axis: -1).asType(outputDType)
    }

    let xArg = xShared ? x.reshaped([BL, D]) : x.reshaped([BL, S, D])
    let mArg = messages.reshaped([BL, mStride, D])
    let params = epsBufF32(eps: eps)
    let tgX = min(256, max(32, ((D + 31) / 32) * 32))
    return k3MsgGatePrepKernel(
      [xArg, mArg, params],
      template: [
        ("X_T", xArg.dtype),
        ("M_T", mArg.dtype),
        ("OUT_T", outputDType),
        ("BL", BL),
        ("S", S),
        ("D", D),
        ("X_SHARED", xShared ? 1 : 0),
        ("M_STRIDE", mStride),
        ("M_OFF", mOffset),
      ],
      grid: (tgX, S * BL, 1),
      threadGroup: (tgX, 1, 1),
      outputShapes: [[S, BL, 2 * D]],
      outputDTypes: [outputDType]
    )[0]
  }

  /// Zero-copy packed `MessageGate` combiner reading `[S, BL, 2 * D]` `fg` directly and returning
  /// `[S, BL, D]` FP32.
  static func fusedMessageGateCombinePacked(
    x: MLXArray,
    messages: MLXArray,
    fgPacked: MLXArray,
    streams S: Int,
    xShared: Bool,
    mStride: Int,
    mOffset: Int
  ) -> MLXArray {
    let D = x.dim(-1)
    let BL = xShared ? (x.size / max(1, D)) : (x.size / max(1, S * D))
    guard metalKernelsEnabled, BL > 0, S > 0, D > 0,
      [.float32, .float16, .bfloat16].contains(x.dtype),
      [.float32, .float16, .bfloat16].contains(messages.dtype),
      [.float32, .float16, .bfloat16].contains(fgPacked.dtype)
    else {
      let xFlat: MLXArray = xShared
        ? broadcast(x.reshaped([1, BL, D]), to: [S, BL, D])
        : x.reshaped([BL, S, D]).transposed(1, 0, 2)
      let mFlat = messages.reshaped([BL, mStride, D])[0..., mOffset ..< (mOffset + S), 0...].transposed(1, 0, 2)
      let fgFlat = fgPacked.reshaped([S, BL, 2 * D])
      let forgetRaw = contiguous(fgFlat[0..., 0..., ..<D])
      let gainRaw = contiguous(fgFlat[0..., 0..., D...])
      return referenceMessageGateCombine(
        x: xFlat, message: mFlat, forgetRaw: forgetRaw, gainRaw: gainRaw)
    }

    let xArg = xShared ? x.reshaped([BL, D]) : x.reshaped([BL, S, D])
    let mArg = messages.reshaped([BL, mStride, D])
    let fgArg = fgPacked.reshaped([S, BL, 2 * D])
    let tgX = min(256, max(32, ((D + 31) / 32) * 32))
    let gridX = ((D + tgX - 1) / tgX) * tgX
    return k3MsgGateCombinePackedKernel(
      [xArg, mArg, fgArg],
      template: [
        ("X_T", xArg.dtype),
        ("M_T", mArg.dtype),
        ("FG_T", fgArg.dtype),
        ("BL", BL),
        ("S", S),
        ("D", D),
        ("X_SHARED", xShared ? 1 : 0),
        ("M_STRIDE", mStride),
        ("M_OFF", mOffset),
      ],
      grid: (gridX, S * BL, 1),
      threadGroup: (tgX, 1, 1),
      outputShapes: [[S, BL, D]],
      outputDTypes: [.float32]
    )[0]
  }

  // MARK: - K4: Device-Side Fused softcap(30) + [:unpaddedVocab] Slice + Argmax

  /// Fused `tanh(x / cap) * cap`, slicing out padded vocabulary `[V_UNPAD ..< V_PAD]`, and
  /// computing exact lowest-index-tie-breaking `argmax` on device in one single pass over logits.
  static let k4SoftcapSliceArgmaxRegistration = NativeRegisteredMetalKernel(
    name: "orvlet_inkling2_softcap_slice_argmax_v1",
    inputNames: ["logits", "params"],
    outputNames: ["capped", "argmax_id"],
    source: #"""
    uint row = threadgroup_position_in_grid.y;
    uint tid = thread_position_in_threadgroup.x;
    uint tpg = threads_per_threadgroup.x;
    uint lane = thread_index_in_simdgroup;
    uint sg = simdgroup_index_in_threadgroup;
    uint num_sg = (tpg + 31u) / 32u;

    float cap = params[0];
    uint in_base = row * uint(V_PAD);
    uint out_base = row * uint(V_UNPAD);

    float best_val = -INFINITY;
    uint best_idx = 0u;
    bool has_valid = false;

    for (uint j = tid; j < uint(V_UNPAD); j += tpg) {
      float v = float(logits[in_base + j]);
      float c = v;
      if (cap > 0.0f) {
        float vs = v / cap;
        float vt = (fabs(vs) > 20.0f) ? copysign(1.0f, vs) : tanh(vs);
        c = cap * vt;
      }
      capped[out_base + j] = c;
      if (!isnan(c)) {
        if (!has_valid || c > best_val || (c == best_val && j < best_idx)) {
          best_val = c;
          best_idx = j;
          has_valid = true;
        }
      }
    }

    for (ushort offset = 16; offset > 0; offset >>= 1) {
      float other_val = simd_shuffle_down(best_val, offset);
      uint other_idx = simd_shuffle_down(best_idx, offset);
      uint other_valid = simd_shuffle_down(has_valid ? 1u : 0u, offset);
      if (other_valid != 0u) {
        if (!has_valid || other_val > best_val || (other_val == best_val && other_idx < best_idx)) {
          best_val = other_val;
          best_idx = other_idx;
          has_valid = true;
        }
      }
    }

    threadgroup float tg_val[32];
    threadgroup uint tg_idx[32];
    threadgroup uint tg_valid[32];

    if (lane == 0u) {
      tg_val[sg] = best_val;
      tg_idx[sg] = best_idx;
      tg_valid[sg] = has_valid ? 1u : 0u;
    }
    threadgroup_barrier(mem_flags::mem_threadgroup);

    if (tid == 0u) {
      float final_val = -INFINITY;
      uint final_idx = 0u;
      bool final_valid = false;
      for (uint s = 0u; s < num_sg; ++s) {
        if (tg_valid[s] != 0u) {
          float sv = tg_val[s];
          uint si = tg_idx[s];
          if (!final_valid || sv > final_val || (sv == final_val && si < final_idx)) {
            final_val = sv;
            final_idx = si;
            final_valid = true;
          }
        }
      }
      argmax_id[row] = final_idx;
    }
    """#
  )

  static let k4SoftcapSliceArgmaxKernel = k4SoftcapSliceArgmaxRegistration.make()

  /// Applies K4 fused `softcap(cap)` + `[:unpaddedVocabSize]` slice + device argmax.
  /// Returns `(cappedSlicedLogits [..., unpaddedVocabSize] F32, argmaxTokenIDs [...] U32)`.
  static func fusedSoftcapSliceArgmax(
    logits: MLXArray,
    softcap: Float?,
    unpaddedVocabSize: Int
  ) -> (logits: MLXArray, argmax: MLXArray) {
    let shape = logits.shape
    let vPad = shape.last ?? 0
    let vUnpad = min(unpaddedVocabSize, vPad)
    let rows = shape.dropLast().reduce(1, *)
    guard metalKernelsEnabled, rows > 0, vUnpad > 0,
      [.float32, .float16, .bfloat16].contains(logits.dtype)
    else {
      return referenceSoftcapSliceArgmax(
        logits: logits, softcap: softcap, unpaddedVocabSize: unpaddedVocabSize)
    }

    let flat = logits.reshaped([rows, vPad])
    let params = k4ParamsF32(softcap: softcap)
    let outputs = k4SoftcapSliceArgmaxKernel(
      [flat, params],
      template: [
        ("T", logits.dtype),
        ("V_PAD", vPad),
        ("V_UNPAD", vUnpad),
      ],
      grid: (256, rows, 1),
      threadGroup: (256, 1, 1),
      outputShapes: [[rows, vUnpad], [rows]],
      outputDTypes: [.float32, .uint32]
    )
    var outShape = Array(shape.dropLast())
    outShape.append(vUnpad)
    let idShape = Array(shape.dropLast())
    return (
      outputs[0].reshaped(outShape),
      idShape.isEmpty ? outputs[1].reshaped([]) : outputs[1].reshaped(idShape)
    )
  }

  static func referenceSoftcapSliceArgmax(
    logits: MLXArray,
    softcap: Float?,
    unpaddedVocabSize: Int
  ) -> (logits: MLXArray, argmax: MLXArray) {
    let vPad = logits.dim(-1)
    let vUnpad = min(unpaddedVocabSize, vPad)
    var sliced = contiguous(logits[.ellipsis, ..<vUnpad].asType(.float32))
    if let cap = softcap, cap > 0 {
      sliced = tanh(sliced / cap) * cap
    }
    let ids = argMax(sliced, axis: -1).asType(.uint32)
    return (sliced, ids)
  }

  // MARK: - K5: Fused Relative-Position Bias + Ring/SWA Visibility + Sink Subtraction

  /// Single-launch relative-position bias gather + SWA/causal wrapped-ring visibility + optional
  /// per-query sink subtraction (`bias - sink`), writing native `T` (`bfloat16`/`float16`/`float32`)
  /// SDPA masks directly from `[B, L, Hq, R]` `position_bias` and `[B, L, Hq]` `sinks` with runtime
  /// dimension metadata (zero Metal shader recompilation as KV cache length `S` grows).
  ///
  /// `meta` (`[11]` `uint32`):
  /// `[q_start, end_pos, sliding_window, is_ring, ring_write_cursor, ring_valid_count, B, Hq, L, S, R]`
  static let k5RelBiasMaskRegistration = NativeRegisteredMetalKernel(
    name: "orvlet_inkling2_relbias_mask_v1",
    inputNames: ["position_bias", "sinks", "meta"],
    outputNames: ["out"],
    source: #"""
    uint s = thread_position_in_grid.x;
    uint row = thread_position_in_grid.y;
    uint B = meta[6];
    uint HQ = meta[7];
    uint L = meta[8];
    uint S = meta[9];
    uint R = meta[10];
    if (s >= S || row >= B * HQ * L) {
      return;
    }

    uint l = row % L;
    uint tmp = row / L;
    uint h = tmp % HQ;
    uint b = tmp / HQ;

    int q_start = int(meta[0]);
    int end_pos = int(meta[1]);
    int sliding_window = int(meta[2]);
    uint is_ring = meta[3];
    int ring_write_cursor = int(meta[4]);
    int ring_valid_count = int(meta[5]);

    int q_pos = q_start + int(l);
    int k_pos;
    if (is_ring != 0u) {
      int cap = int(S);
      int rem = (ring_write_cursor - 1 - int(s)) % cap;
      int dist_ring = (rem < 0) ? (rem + cap) : rem;
      k_pos = (dist_ring < ring_valid_count) ? (end_pos - 1 - dist_ring) : -1;
    } else {
      k_pos = end_pos - int(S) + int(s);
    }

    int d = q_pos - k_pos;
    bool vis = (k_pos >= 0) && (d >= 0) && (sliding_window <= 0 || d < sliding_window);
    if (!vis) {
      out[row * S + s] = T(-INFINITY);
      return;
    }

    uint blh = (b * L + l) * HQ + h;
    float val = (d < int(R)) ? float(position_bias[blh * R + uint(d)]) : 0.0f;
    if (SUB_SINK == 1) {
      val -= float(sinks[blh]);
    }
    out[row * S + s] = T(val);
    """#
  )

  static let k5RelBiasMaskKernel = k5RelBiasMaskRegistration.make()

  /// Computes `[B, Hq, L, S]` SDPA mask with relative-position bias and optional per-query sink
  /// subtraction in a single Metal launch (or exact FP32 reference fallback).
  static func fusedRelBiasMask(
    positionBias: MLXArray,
    sinks: MLXArray?,
    qStart: Int,
    endPos: Int,
    slidingWindow: Int,
    isRing: Bool,
    ringWriteCursor: Int,
    ringValidCount: Int,
    returnedLength S: Int,
    outputDType: DType
  ) -> MLXArray {
    let B = positionBias.dim(0)
    let L = positionBias.dim(1)
    let HQ = positionBias.dim(2)
    let R = positionBias.dim(3)
    let subSink = sinks != nil

    guard metalKernelsEnabled, B > 0, L > 0, HQ > 0, S > 0, R > 0,
      qStart >= 0, endPos >= 0, slidingWindow >= 0, ringWriteCursor >= 0, ringValidCount >= 0,
      [.float32, .float16, .bfloat16].contains(outputDType)
    else {
      return referenceRelBiasMask(
        positionBias: positionBias, sinks: sinks, qStart: qStart, endPos: endPos,
        slidingWindow: slidingWindow, isRing: isRing, ringWriteCursor: ringWriteCursor,
        ringValidCount: ringValidCount, returnedLength: S, outputDType: outputDType)
    }

    let pbTyped = positionBias.dtype == outputDType ? positionBias : positionBias.asType(outputDType)
    let sinkArg: MLXArray
    if let sinks {
      sinkArg = sinks.dtype == outputDType ? sinks : sinks.asType(outputDType)
    } else {
      sinkArg = dummyZeroF32.asType(outputDType)
    }
    let meta = MLXArray([
      UInt32(qStart), UInt32(endPos), UInt32(slidingWindow),
      UInt32(isRing ? 1 : 0), UInt32(ringWriteCursor), UInt32(ringValidCount),
      UInt32(B), UInt32(HQ), UInt32(L), UInt32(S), UInt32(R),
    ])
    let tgX = min(256, max(32, ((S + 31) / 32) * 32))
    let gridX = ((S + tgX - 1) / tgX) * tgX
    let out = k5RelBiasMaskKernel(
      [pbTyped, sinkArg, meta],
      template: [
        ("T", outputDType),
        ("SUB_SINK", subSink ? 1 : 0),
      ],
      grid: (gridX, B * HQ * L, 1),
      threadGroup: (tgX, 1, 1),
      outputShapes: [[B, HQ, L, S]],
      outputDTypes: [outputDType]
    )[0]
    return out
  }

  static func referenceRelBiasMask(
    positionBias: MLXArray,
    sinks: MLXArray?,
    qStart: Int,
    endPos: Int,
    slidingWindow: Int,
    isRing: Bool,
    ringWriteCursor: Int,
    ringValidCount: Int,
    returnedLength S: Int,
    outputDType: DType
  ) -> MLXArray {
    let B = positionBias.dim(0), L = positionBias.dim(1), HQ = positionBias.dim(2), R = positionBias.dim(3)
    let qPos = MLXArray(0 ..< Int32(L)) + Int32(qStart)
    let kPos: MLXArray
    if isRing {
      var positions = [Int32](repeating: -1, count: S)
      for j in 0 ..< S {
        let dist = (ringWriteCursor - 1 - j + S) % S
        if dist < ringValidCount {
          positions[j] = Int32(endPos - 1 - dist)
        }
      }
      kPos = MLXArray(positions)
    } else {
      kPos = MLXArray(0 ..< Int32(S)) + Int32(endPos - S)
    }
    let kPosRow = kPos.expandedDimensions(axis: 0)
    let distance = qPos.expandedDimensions(axis: -1) - kPosRow
    var visible = logicalAnd(distance .>= MLXArray(Int32(0)), kPosRow .>= MLXArray(Int32(0)))
    if slidingWindow > 0 {
      visible = logicalAnd(visible, distance .< MLXArray(Int32(slidingWindow)))
    }
    let clippedDist = clip(distance, min: Int32(0), max: Int32(R - 1))
    let distBroadcast = broadcast(clippedDist.reshaped([1, 1, L, S]), to: [B, HQ, L, S])
    let biasGathered = takeAlong(positionBias.transposed(0, 2, 1, 3), distBroadcast, axis: -1)
    let inRange = distance.reshaped([1, 1, L, S]) .< MLXArray(Int32(R))
    var bias = which(inRange, biasGathered.asType(.float32), MLXArray(Float(0.0)))
    if let sinks {
      let sinkSub = sinks.asType(.float32).transposed(0, 2, 1).expandedDimensions(axis: -1)
      bias = bias - sinkSub
    }
    let negInf = MLXArray(-Float.infinity)
    return which(visible.reshaped([1, 1, L, S]), bias, negInf).asType(outputDType)
  }

  // MARK: - K6: Fused 4-Tap Post-Attention / Post-MLP Short Convolution + Residual Scaling

  /// Single-launch 4-tap depthwise causal short convolution + residual scaling
  /// `out[b, l, c] = T((x3*w0 + x2*w1 + x1*w2 + x0*w3 + x0) * inv_scale)` with runtime `[B, L, C]`
  /// metadata so Metal compiles only 1 pipeline per output dtype across all sequence lengths.
  static let k6SconvResidualRegistration = NativeRegisteredMetalKernel(
    name: "orvlet_inkling2_sconv_residual_v1",
    inputNames: ["window", "weight", "params", "dims"],
    outputNames: ["out"],
    source: #"""
    uint c = thread_position_in_grid.x;
    uint bl = thread_position_in_grid.y;
    uint B = dims[0];
    uint L = dims[1];
    uint C = dims[2];
    if (c >= C || bl >= B * L) {
      return;
    }
    uint l = bl % L;
    uint b = bl / L;
    uint strideL = L + 3u;
    float x3 = float(window[(b * strideL + l + 0u) * C + c]);
    float x2 = float(window[(b * strideL + l + 1u) * C + c]);
    float x1 = float(window[(b * strideL + l + 2u) * C + c]);
    float x0 = float(window[(b * strideL + l + 3u) * C + c]);
    uint wb = c * 4u;
    float acc = x3 * weight[wb + 0u]
      + x2 * weight[wb + 1u]
      + x1 * weight[wb + 2u]
      + x0 * weight[wb + 3u]
      + x0;
    out[bl * C + c] = T(acc * params[0]);
    """#
  )

  static let k6SconvResidualKernel = k6SconvResidualRegistration.make()

  // MARK: - K8: Clean-Room Tiled Banded FlashAttention Prefill Kernel (Zero 4D Mask DRAM)

  /// Clean-room tiled Metal FlashAttention prefill kernel fusing relative-position bias lookup
  /// and per-query online-softmax attention sinks (`m = sink`, `l = 1.0`, `O = 0`) with bounded
  /// `O(WINDOW)` key loops on sliding layers and zero 4D mask DRAM materialization.
  ///
  /// Threadgroup layout: `256` threads = `8` simdgroups × `32` lanes = `8` queries per threadgroup
  /// sharing `BK = 8` FP32 `K_tile` + `V_tile` buffers (`8 KB` threadgroup memory for `D = 128`).
  ///
  /// `meta` (`[12]` `uint32`):
  /// `[q_start, end_pos, sliding_window, is_ring, ring_write_cursor, ring_valid_count, B, HQ, HKV, L, S, R]`
  static let k8FlashBandedRegistration = NativeRegisteredMetalKernel(
    name: "orvlet_inkling2_flash_banded_v1",
    inputNames: ["q", "k", "v", "rel", "sinks", "meta", "scale_buf"],
    outputNames: ["out"],
    source: #"""
    constexpr uint NSG = 8u;
    constexpr uint BK = 8u;
    constexpr uint ELEMS = uint(D) / 32u;

    uint tid = thread_position_in_threadgroup.x;
    uint lane = thread_index_in_simdgroup;
    uint sg = simdgroup_index_in_threadgroup;
    uint qt = threadgroup_position_in_grid.y;
    uint bh = threadgroup_position_in_grid.z;

    int q_start = int(meta[0]);
    int end_pos = int(meta[1]);
    int sliding_window = int(meta[2]);
    uint is_ring = meta[3];
    int ring_write_cursor = int(meta[4]);
    int ring_valid_count = int(meta[5]);
    uint HQ = meta[7];
    uint HKV = meta[8];
    uint L = meta[9];
    uint S = meta[10];
    uint R = meta[11];

    uint h = bh % HQ;
    uint b = bh / HQ;
    uint hk = h / (HQ / HKV);

    uint q_row = qt * NSG + sg;
    bool row_ok = q_row < L;
    int q_pos = q_start + int(q_row);
    float scale = scale_buf[0];

    float q_reg[ELEMS];
    float o_reg[ELEMS];
    for (uint i = 0u; i < ELEMS; ++i) {
      o_reg[i] = 0.0f;
      if (row_ok) {
        size_t q_idx = (((size_t)b * HQ + h) * L + q_row) * uint(D) + lane * ELEMS + i;
        q_reg[i] = float(q[q_idx]);
      } else {
        q_reg[i] = 0.0f;
      }
    }

    size_t blh = row_ok ? (((size_t)b * L + q_row) * HQ + h) : 0;
    float m = row_ok ? float(sinks[blh]) : 0.0f;
    float l_denom = 1.0f;

    int k_begin = 0;
    int k_end = int(S);
    if (is_ring == 0u) {
      int k_base_pos = end_pos - int(S);
      int first_q_pos = q_start + int(qt * NSG);
      int last_q_pos = q_start + int(min(qt * NSG + NSG, L) - 1u);
      if (sliding_window > 0) {
        k_begin = max(0, first_q_pos - sliding_window + 1 - k_base_pos);
      }
      k_end = min(int(S), max(0, last_q_pos - k_base_pos + 1));
    }

    threadgroup float K_tile[BK * D];
    threadgroup float V_tile[BK * D];
    threadgroup int k_pos_tile[BK];

    size_t kv_head_base = ((size_t)b * HKV + hk) * S * uint(D);

    for (int k0 = k_begin; k0 < k_end; k0 += int(BK)) {
      if (tid < BK) {
        int ks = k0 + int(tid);
        if (ks < k_end) {
          if (is_ring != 0u) {
            int cap = int(S);
            int rem = (ring_write_cursor - 1 - ks) % cap;
            int dist_ring = (rem < 0) ? (rem + cap) : rem;
            k_pos_tile[tid] = (dist_ring < ring_valid_count) ? (end_pos - 1 - dist_ring) : -1;
          } else {
            k_pos_tile[tid] = end_pos - int(S) + ks;
          }
        } else {
          k_pos_tile[tid] = -1;
        }
      }
      for (uint idx = tid; idx < BK * uint(D); idx += 256u) {
        uint tk = idx / uint(D);
        uint d = idx % uint(D);
        int ks = k0 + int(tk);
        if (ks < k_end) {
          size_t off = kv_head_base + (size_t)ks * uint(D) + d;
          K_tile[idx] = float(k[off]);
          V_tile[idx] = float(v[off]);
        } else {
          K_tile[idx] = 0.0f;
          V_tile[idx] = 0.0f;
        }
      }
      threadgroup_barrier(mem_flags::mem_threadgroup);

      if (row_ok) {
        uint valid_k = uint(min(int(BK), k_end - k0));
        for (uint tk = 0u; tk < valid_k; ++tk) {
          int kp = k_pos_tile[tk];
          int dist = q_pos - kp;
          if (kp >= 0 && dist >= 0 && (sliding_window <= 0 || dist < sliding_window)) {
            float dot = 0.0f;
            uint tile_base = tk * uint(D) + lane * ELEMS;
            for (uint i = 0u; i < ELEMS; ++i) {
              dot += q_reg[i] * K_tile[tile_base + i];
            }
            float score = simd_sum(dot) * scale;
            if (uint(dist) < R) {
              score += float(rel[blh * R + uint(dist)]);
            }
            float m_new = (isnan(m) || isnan(score)) ? NAN : max(m, score);
            float alpha = exp(m - m_new);
            float p = exp(score - m_new);
            l_denom = l_denom * alpha + p;
            m = m_new;
            for (uint i = 0u; i < ELEMS; ++i) {
              o_reg[i] = o_reg[i] * alpha + p * V_tile[tile_base + i];
            }
          }
        }
      }
      threadgroup_barrier(mem_flags::mem_threadgroup);
    }

    if (row_ok) {
      float inv_l = 1.0f / l_denom;
      size_t out_base = (((size_t)b * HQ + h) * L + q_row) * uint(D) + lane * ELEMS;
      for (uint i = 0u; i < ELEMS; ++i) {
        out[out_base + i] = T(o_reg[i] * inv_l);
      }
    }
    """#
  )

  static let k8FlashBandedKernel = k8FlashBandedRegistration.make()

  /// Executes clean-room K8 tiled banded FlashAttention prefill (`L >= 32`, `D in {64, 128}`)
  /// returning `[B, HQ, L, D]` in `q.dtype` with zero 4D mask DRAM allocation.
  static func flashBandedAttention(
    queries q: MLXArray,
    keys k: MLXArray,
    values v: MLXArray,
    positionBias rel: MLXArray,
    sinks: MLXArray,
    scale: Float,
    qStart: Int,
    endPos: Int,
    slidingWindow: Int,
    isRing: Bool,
    ringWriteCursor: Int,
    ringValidCount: Int
  ) -> MLXArray? {
    let B = q.dim(0), HQ = q.dim(1), L = q.dim(2), D = q.dim(3)
    let HKV = k.dim(1), S = k.dim(2), R = rel.dim(3)
    let dt = q.dtype
    guard metalKernelsEnabled,
      envFlagIsOne("ORVLET_INKLING2_FLASH_BANDED"),
      (D == 64 || D == 128),
      HQ > 0, HKV > 0, HQ.isMultiple(of: HKV),
      L > 0, S > 0, R > 0,
      [.float32, .float16, .bfloat16].contains(dt)
    else {
      return nil
    }

    let kT = k.dtype == dt ? k : k.asType(dt)
    let vT = v.dtype == dt ? v : v.asType(dt)
    let relT = rel.dtype == dt ? rel : rel.asType(dt)
    let sinkT = sinks.dtype == dt ? sinks : sinks.asType(dt)
    let meta = MLXArray([
      UInt32(qStart), UInt32(endPos), UInt32(slidingWindow),
      UInt32(isRing ? 1 : 0), UInt32(ringWriteCursor), UInt32(ringValidCount),
      UInt32(B), UInt32(HQ), UInt32(HKV), UInt32(L), UInt32(S), UInt32(R),
    ])
    let scaleBuf = k8ScaleBufF32(scale: scale)
    let qTiles = (L + 7) / 8
    return k8FlashBandedKernel(
      [q, kT, vT, relT, sinkT, meta, scaleBuf],
      template: [("T", dt), ("D", D)],
      grid: (256, qTiles, B * HQ),
      threadGroup: (256, 1, 1),
      outputShapes: [[B, HQ, L, D]],
      outputDTypes: [dt]
    )[0]
  }

  static func fusedShortConv4(
    window: MLXArray,
    weightF32: MLXArray,
    invScale: Float,
    outputDType: DType
  ) -> MLXArray {
    let B = window.dim(0)
    let L = window.dim(1) - 3
    let C = window.dim(2)
    guard metalKernelsEnabled, B > 0, L > 0, C > 0,
      [.float32, .float16, .bfloat16].contains(outputDType)
    else {
      return referenceShortConv4(window: window, weightF32: weightF32, invScale: invScale, outputDType: outputDType)
    }

    let winTyped = window.dtype == outputDType ? window : window.asType(outputDType)
    let wF32 = weightF32.dtype == .float32 ? weightF32 : weightF32.asType(.float32)
    let params = k6ParamsF32(invScale: invScale)
    let dims = MLXArray([UInt32(B), UInt32(L), UInt32(C)])
    let tgX = min(256, max(32, ((C + 31) / 32) * 32))
    let gridX = ((C + tgX - 1) / tgX) * tgX
    let out = k6SconvResidualKernel(
      [winTyped, wF32, params, dims],
      template: [("T", outputDType)],
      grid: (gridX, B * L, 1),
      threadGroup: (tgX, 1, 1),
      outputShapes: [[B, L, C]],
      outputDTypes: [outputDType]
    )[0]
    return out
  }

  static func referenceShortConv4(
    window: MLXArray,
    weightF32: MLXArray,
    invScale: Float,
    outputDType: DType
  ) -> MLXArray {
    let L = window.dim(1) - 3
    let wf = window.asType(.float32)
    let w = weightF32.asType(.float32).reshaped([1, 1, window.dim(2), 4])
    let x3 = wf[0..., 0 ..< L, 0...]
    let x2 = wf[0..., 1 ..< (1 + L), 0...]
    let x1 = wf[0..., 2 ..< (2 + L), 0...]
    let x0 = wf[0..., 3 ..< (3 + L), 0...]
    let out = (x3 * w[.ellipsis, 0] + x2 * w[.ellipsis, 1] + x1 * w[.ellipsis, 2] + x0 * w[.ellipsis, 3] + x0) * invScale
    return out.asType(outputDType)
  }

  // MARK: - Row 1704 Five-Gate Kernel Contract Specs (K1-K8 + Shared Decode Hot-Path)

  /// Builds complete `NativeKernelContractRow1704.KernelSpec` entries for all Inkling-2 and shared
  /// hot-path decode custom Metal kernels (`K1`, `K1v2`, `K2`, `K3a`, `K3aDirect`, `K3b`, `K4`,
  /// `K5`, `K6`, `K8`, plus `route_topk`, `sconv4`, `weighted_moe_sum`), verifying all 5 gates:
  /// non-finite propagation, determinism + 64-byte canary guards, shape accuracy + production MLX
  /// bit-equality, FP32 accumulation, and Apple Silicon M1–M5 hardware limits.
  static func row1704ContractSpecs() -> [NativeKernelContractRow1704.KernelSpec] {
    [
      k1ContractSpec(),
      k1NoCatContractSpec(),
      k2ContractSpec(),
      k3MixContractSpec(),
      k3DirectContractSpec(),
      k3GateContractSpec(),
      k3MsgGatePrepContractSpec(),
      k3MsgGateCombinePackedContractSpec(),
      k4ContractSpec(),
      k5ContractSpec(),
      k6ContractSpec(),
      k8FlashBandedContractSpec(),
    ] + NativeDecodeHotPathKernelContracts.row1704ContractSpecs()
  }

  private static func k1ContractSpec() -> NativeKernelContractRow1704.KernelSpec {
    var rng = NativeKernelContractRow1704.SeededValues(seed: 2026_1123_1)
    func makeLaunch(
      type: NativeKernelContractRow1704.Scalar,
      L: Int, H: Int, D: Int,
      doConv: Bool, doDyn: Bool, hasScale: Bool, isRMS: Bool,
      windowVals: [Double]? = nil
    ) -> NativeKernelContractRow1704.Launch {
      let strideL = doConv ? (L + 3) : L
      let winCount = strideL * H * D
      let win = windowVals ?? (0 ..< winCount).map { _ in type.round(rng.uniform(-2.0, 2.0)) }
      let wVals = doConv ? (0 ..< H * D * 4).map { _ in Double(Float(rng.uniform(-0.5, 0.5))) } : [0.0]
      let dynVals = doDyn ? (0 ..< L * H * 4).map { _ in Double(Float(rng.uniform(-0.3, 0.3))) } : [0.0]
      let sVals = hasScale ? (0 ..< H * D).map { _ in Double(Float(rng.uniform(0.5, 1.5))) } : [1.0]
      let tauVals = (0 ..< L).map { idx in Double(Float(1.0 + 0.1 * log(max(1.0, Double(idx + 1))))) }
      let invScale = doDyn ? (1.0 / 3.0) : (1.0 / sqrt(5.0))
      let params = [Double(Float(invScale)), Double(Float(22.627417)), Double(Float(1e-6)), 0.0]
      let tgX = min(256, max(32, ((D + 31) / 32) * 32))
      return NativeKernelContractRow1704.Launch(
        inputs: [
          .init(type: type, shape: [1, strideL, H, D], values: win),
          .init(type: .float32, shape: doConv ? [H * D, 4] : [1], values: wVals),
          .init(type: .float32, shape: doDyn ? [1, L, H, 4] : [1], values: dynVals),
          .init(type: .float32, shape: hasScale ? [H, D] : [1], values: sVals),
          .init(type: .float32, shape: [L], values: tauVals),
          .init(type: .float32, shape: [4], values: params),
        ],
        outputs: [.init(type: type, shape: [1, L, H, D])],
        template: [
          ("T", .type(type)), ("L", .int(L)), ("H", .int(H)), ("D", .int(D)),
          ("DO_CONV", .int(doConv ? 1 : 0)), ("DO_DYN", .int(doDyn ? 1 : 0)),
          ("HAS_SCALE", .int(hasScale ? 1 : 0)), ("IS_RMS", .int(isRMS ? 1 : 0)),
          ("STRIDE_L", .int(strideL)),
        ],
        grid: (tgX, L * H, 1),
        threadgroup: (tgX, 1, 1)
      )
    }

    func reference(_ launch: NativeKernelContractRow1704.Launch) -> NativeKernelContractRow1704.Expectation {
      let type = launch.inputs[0].type
      let L = NativeKernelContractRow1704.templateInt(launch, "L")
      let H = NativeKernelContractRow1704.templateInt(launch, "H")
      let D = NativeKernelContractRow1704.templateInt(launch, "D")
      let doConv = NativeKernelContractRow1704.templateInt(launch, "DO_CONV") == 1
      let doDyn = NativeKernelContractRow1704.templateInt(launch, "DO_DYN") == 1
      let hasScale = NativeKernelContractRow1704.templateInt(launch, "HAS_SCALE") == 1
      let isRMS = NativeKernelContractRow1704.templateInt(launch, "IS_RMS") == 1
      let strideL = NativeKernelContractRow1704.templateInt(launch, "STRIDE_L")
      let win = launch.inputs[0].values
      let w = launch.inputs[1].values
      let dw = launch.inputs[2].values
      let sc = launch.inputs[3].values
      let tau = launch.inputs[4].values
      let invScale = launch.inputs[5].values[0]
      let threshold = launch.inputs[5].values[1]
      let eps = launch.inputs[5].values[2]
      var want = [Double](repeating: 0, count: L * H * D)
      var bound = want
      for l in 0 ..< L {
        for h in 0 ..< H {
          var vals = [Double](repeating: 0, count: D)
          var sumSq = 0.0
          for d in 0 ..< D {
            var v: Double
            if doConv {
              let x3 = win[((l + 0) * H + h) * D + d]
              let x2 = win[((l + 1) * H + h) * D + d]
              let x1 = win[((l + 2) * H + h) * D + d]
              let x0 = win[((l + 3) * H + h) * D + d]
              let wb = (h * D + d) * 4
              if doDyn {
                let db = (l * H + h) * 4
                v = (x0 * (w[wb + 0] + dw[db + 0]) + x1 * (w[wb + 1] + dw[db + 1])
                  + x2 * (w[wb + 2] + dw[db + 2]) + x3 * (w[wb + 3] + dw[db + 3]) + x0) * invScale
              } else {
                v = (x3 * w[wb + 0] + x2 * w[wb + 1] + x1 * w[wb + 2] + x0 * w[wb + 3] + x0) * invScale
              }
            } else {
              v = win[(l * H + h) * D + d]
            }
            if hasScale { v *= sc[h * D + d] }
            vals[d] = v
            sumSq += v * v
          }
          let factor: Double
          if isRMS {
            factor = 1.0 / (sumSq / Double(D) + eps).squareRoot()
          } else {
            let norm = sumSq.squareRoot()
            factor = norm.isNaN ? .nan : min(threshold / (norm + eps), 1.0)
          }
          for d in 0 ..< D {
            let y = vals[d] * factor * tau[l]
            let idx = (l * H + h) * D + d
            want[idx] = y
            bound[idx] = abs(y) * (2 * type.unitRoundoff + NativeKernelContractRow1704.gamma(D + 16, .float32))
              + 4 * type.underflowHalfSpacing + 1e-5
          }
        }
      }
      _ = strideL
      return .init(want: [want], bound: [bound])
    }

    var special = makeLaunch(type: .float32, L: 2, H: 2, D: 64, doConv: false, doDyn: false, hasScale: true, isRMS: false)
    special.inputs[0].values[0 * 64 + 3] = .nan
    special.inputs[0].values[1 * 64 + 5] = .infinity

    let cases: [NativeKernelContractRow1704.Case] = [
      ("sconv_static_k_clip_bf16", makeLaunch(type: .bfloat16, L: 4, H: 4, D: 128, doConv: true, doDyn: false, hasScale: false, isRMS: false)),
      ("sconv_static_v_rms_f16", makeLaunch(type: .float16, L: 4, H: 4, D: 128, doConv: true, doDyn: false, hasScale: false, isRMS: true)),
      ("sconv_dyn_k_clip_f32", makeLaunch(type: .float32, L: 8, H: 2, D: 128, doConv: true, doDyn: true, hasScale: false, isRMS: false)),
      ("q_clip_tau_bf16", makeLaunch(type: .bfloat16, L: 8, H: 4, D: 128, doConv: false, doDyn: false, hasScale: true, isRMS: false)),
      ("r_clip_tau_f32_d16", makeLaunch(type: .float32, L: 1, H: 8, D: 16, doConv: false, doDyn: false, hasScale: true, isRMS: false)),
    ].map { .init(label: $0.0, launch: $0.1, expectation: reference($0.1)) }

    // Gate 4 (FP32 accumulation): integer squares reaching 2^20 + 255 * 63^2
    let accVals = [1024.0] + [Double](repeating: 63.0, count: 255)
    let accLaunch = makeLaunch(
      type: .float16, L: 1, H: 1, D: 256, doConv: false, doDyn: false, hasScale: false, isRMS: true,
      windowVals: accVals)
    var accLaunchNoTau = accLaunch
    accLaunchNoTau.inputs[4].values = [1.0]
    let accExp = reference(accLaunchNoTau)
    func simulateAcc(_ simType: NativeKernelContractRow1704.Scalar) -> [[Double]] {
      var s = 0.0
      for v in accVals { s = simType.round(s + simType.round(v * v)) }
      let inv = Double(Float(1.0 / (Float(s) / 256.0 + Float(1e-6)).squareRoot()))
      return [accVals.map { NativeKernelContractRow1704.Scalar.float16.round(NativeKernelContractRow1704.Scalar.float16.round($0 * inv)) }]
    }

    return .init(
      name: k1SconvClipRegistration.name,
      registration: k1SconvClipRegistration,
      plantedFor: nil,
      nonFinite: [.init(label: "f32 NaN/+Inf", launch: special, expectation: reference(special))],
      repeatLaunch: makeLaunch(type: .bfloat16, L: 8, H: 4, D: 128, doConv: true, doDyn: false, hasScale: false, isRMS: false),
      shapes: cases,
      accumulation: .init(
        label: "f16 D=256 unweighted RMSNorm integer squares to 2^20",
        launch: accLaunchNoTau,
        expectation: accExp,
        simulations: [("fp16 accumulator", simulateAcc(.float16)), ("bf16 accumulator", simulateAcc(.bfloat16))]),
      production: { launch in
        let type = launch.inputs[0].type
        let template: [(String, any KernelTemplateArg)] = launch.template.map { key, val in
          switch val {
          case .int(let v): (key, v)
          case .type(let t): (key, t.dtype)
          }
        }
        let out = k1SconvClipKernel(
          launch.inputs.map(NativeKernelContractRow1704.mlxArray),
          template: template, grid: launch.grid, threadGroup: launch.threadgroup,
          outputShapes: launch.outputs.map(\.shape), outputDTypes: [type.dtype])
        return out.map { NativeKernelContractRow1704.doubles($0, type) }
      }
    )
  }

  private static func k1NoCatContractSpec() -> NativeKernelContractRow1704.KernelSpec {
    var rng = NativeKernelContractRow1704.SeededValues(seed: 2026_1123_15)
    func makeLaunch(
      type: NativeKernelContractRow1704.Scalar,
      L: Int, H: Int, D: Int,
      doDyn: Bool, isRMS: Bool,
      stateVals: [Double]? = nil,
      xVals: [Double]? = nil,
      weightVals: [Double]? = nil,
      invScaleOverride: Double? = nil
    ) -> NativeKernelContractRow1704.Launch {
      let state = stateVals ?? (0 ..< 3 * H * D).map { _ in type.round(rng.uniform(-2.0, 2.0)) }
      let x = xVals ?? (0 ..< L * H * D).map { _ in type.round(rng.uniform(-2.0, 2.0)) }
      let wVals = weightVals ?? (0 ..< H * D * 4).map { _ in Double(Float(rng.uniform(-0.5, 0.5))) }
      let dynVals = doDyn ? (0 ..< L * H * 4).map { _ in Double(Float(rng.uniform(-0.3, 0.3))) } : [0.0]
      let tauVals = (0 ..< L).map { _ in 1.0 }
      let invScale = invScaleOverride ?? (doDyn ? (1.0 / 3.0) : (1.0 / sqrt(5.0)))
      let params = [Double(Float(invScale)), Double(Float(22.627417)), Double(Float(1e-6)), 0.0]
      let tgX = min(256, max(32, ((D + 31) / 32) * 32))
      return .init(
        inputs: [
          .init(type: type, shape: [1, 3, H, D], values: state),
          .init(type: type, shape: [1, L, H, D], values: x),
          .init(type: .float32, shape: [H * D, 4], values: wVals),
          .init(type: .float32, shape: doDyn ? [1, L, H, 4] : [1], values: dynVals),
          .init(type: .float32, shape: [L], values: tauVals),
          .init(type: .float32, shape: [4], values: params),
        ],
        outputs: [
          .init(type: type, shape: [1, L, H, D]),
          .init(type: type, shape: [1, L + 3, H, D]),
        ],
        template: [
          ("T", .type(type)), ("L", .int(L)), ("H", .int(H)), ("D", .int(D)),
          ("DO_DYN", .int(doDyn ? 1 : 0)), ("IS_RMS", .int(isRMS ? 1 : 0)),
        ],
        grid: (tgX, L * H, 1),
        threadgroup: (tgX, 1, 1)
      )
    }

    func reference(_ launch: NativeKernelContractRow1704.Launch) -> NativeKernelContractRow1704.Expectation {
      let type = launch.inputs[0].type
      let L = NativeKernelContractRow1704.templateInt(launch, "L")
      let H = NativeKernelContractRow1704.templateInt(launch, "H")
      let D = NativeKernelContractRow1704.templateInt(launch, "D")
      let doDyn = NativeKernelContractRow1704.templateInt(launch, "DO_DYN") == 1
      let isRMS = NativeKernelContractRow1704.templateInt(launch, "IS_RMS") == 1
      let state = launch.inputs[0].values
      let x = launch.inputs[1].values
      let w = launch.inputs[2].values
      let dw = launch.inputs[3].values
      let tau = launch.inputs[4].values
      let invScale = launch.inputs[5].values[0]
      let threshold = launch.inputs[5].values[1]
      let eps = launch.inputs[5].values[2]

      let strideL = L + 3
      var wantWin = [Double](repeating: 0, count: strideL * H * D)
      var boundWin = wantWin
      for t in 0 ..< strideL {
        for h in 0 ..< H {
          for d in 0 ..< D {
            let idx = (t * H + h) * D + d
            let val = t < 3 ? state[(t * H + h) * D + d] : x[((t - 3) * H + h) * D + d]
            wantWin[idx] = val
            boundWin[idx] = abs(val) * type.unitRoundoff + type.underflowHalfSpacing
          }
        }
      }

      var wantOut = [Double](repeating: 0, count: L * H * D)
      var boundOut = wantOut
      for l in 0 ..< L {
        for h in 0 ..< H {
          var vals = [Double](repeating: 0, count: D)
          var sumSq = 0.0
          for d in 0 ..< D {
            let x3 = wantWin[((l + 0) * H + h) * D + d]
            let x2 = wantWin[((l + 1) * H + h) * D + d]
            let x1 = wantWin[((l + 2) * H + h) * D + d]
            let x0 = wantWin[((l + 3) * H + h) * D + d]
            let wb = (h * D + d) * 4
            let v: Double
            if doDyn {
              let db = (l * H + h) * 4
              v = (x0 * (w[wb + 0] + dw[db + 0]) + x1 * (w[wb + 1] + dw[db + 1])
                + x2 * (w[wb + 2] + dw[db + 2]) + x3 * (w[wb + 3] + dw[db + 3]) + x0) * invScale
            } else {
              v = (x3 * w[wb + 0] + x2 * w[wb + 1] + x1 * w[wb + 2] + x0 * w[wb + 3] + x0) * invScale
            }
            vals[d] = v
            sumSq += v * v
          }
          let factor: Double
          if isRMS {
            factor = 1.0 / (sumSq / Double(D) + eps).squareRoot()
          } else {
            let norm = sumSq.squareRoot()
            factor = norm.isNaN ? .nan : min(threshold / (norm + eps), 1.0)
          }
          for d in 0 ..< D {
            let y = vals[d] * factor * tau[l]
            let idx = (l * H + h) * D + d
            wantOut[idx] = y
            boundOut[idx] = abs(y) * (2 * type.unitRoundoff + NativeKernelContractRow1704.gamma(D + 16, .float32))
              + 4 * type.underflowHalfSpacing + 1e-5
          }
        }
      }
      return .init(want: [wantOut, wantWin], bound: [boundOut, boundWin])
    }

    var special = makeLaunch(type: .float32, L: 2, H: 2, D: 64, doDyn: false, isRMS: false)
    special.inputs[1].values[3] = .nan
    special.inputs[1].values[64 + 5] = .infinity

    let cases: [NativeKernelContractRow1704.Case] = [
      ("nocat_static_k_bf16_l1", makeLaunch(type: .bfloat16, L: 1, H: 8, D: 128, doDyn: false, isRMS: false)),
      ("nocat_static_v_f16_l8", makeLaunch(type: .float16, L: 8, H: 4, D: 128, doDyn: false, isRMS: true)),
      ("nocat_dyn_k_f32_l4", makeLaunch(type: .float32, L: 4, H: 4, D: 64, doDyn: true, isRMS: false)),
    ].map { .init(label: $0.0, launch: $0.1, expectation: reference($0.1)) }

    // Gate 4 (FP32 accumulation): exact integer squares to 2^20 with zero conv weights & invScale = 1.
    let accVals = [1024.0] + [Double](repeating: 63.0, count: 255)
    let accLaunch = makeLaunch(
      type: .float16, L: 1, H: 1, D: 256, doDyn: false, isRMS: true,
      stateVals: [Double](repeating: 0.0, count: 3 * 256),
      xVals: accVals,
      weightVals: [Double](repeating: 0.0, count: 256 * 4),
      invScaleOverride: 1.0)
    let accExp = reference(accLaunch)
    func simulateAcc(_ simType: NativeKernelContractRow1704.Scalar) -> [[Double]] {
      var s = 0.0
      for v in accVals { s = simType.round(s + simType.round(v * v)) }
      let inv = Double(Float(1.0 / (Float(s) / 256.0 + Float(1e-6)).squareRoot()))
      let outSim = accVals.map { NativeKernelContractRow1704.Scalar.float16.round(NativeKernelContractRow1704.Scalar.float16.round($0 * inv)) }
      let winSim = [Double](repeating: 0.0, count: 3 * 256) + accVals
      return [outSim, winSim]
    }

    return .init(
      name: k1SconvClipNoCatRegistration.name,
      registration: k1SconvClipNoCatRegistration,
      plantedFor: nil,
      nonFinite: [.init(label: "f32 NaN/+Inf", launch: special, expectation: reference(special))],
      repeatLaunch: makeLaunch(type: .bfloat16, L: 8, H: 4, D: 128, doDyn: false, isRMS: false),
      shapes: cases,
      accumulation: .init(
        label: "f16 D=256 unweighted RMSNorm integer squares to 2^20",
        launch: accLaunch,
        expectation: accExp,
        simulations: [("fp16 accumulator", simulateAcc(.float16)), ("bf16 accumulator", simulateAcc(.bfloat16))]),
      production: { launch in
        let type = launch.inputs[0].type
        let template: [(String, any KernelTemplateArg)] = launch.template.map { key, val in
          switch val {
          case .int(let v): (key, v)
          case .type(let t): (key, t.dtype)
          }
        }
        let out = k1SconvClipNoCatKernel(
          launch.inputs.map(NativeKernelContractRow1704.mlxArray),
          template: template, grid: launch.grid, threadGroup: launch.threadgroup,
          outputShapes: launch.outputs.map(\.shape), outputDTypes: [type.dtype, type.dtype])
        return out.map { NativeKernelContractRow1704.doubles($0, type) }
      }
    )
  }

  private static func k2ContractSpec() -> NativeKernelContractRow1704.KernelSpec {
    var rng = NativeKernelContractRow1704.SeededValues(seed: 2026_1123_2)
    func makeLaunch(
      type: NativeKernelContractRow1704.Scalar,
      rows: Int, inter: Int, interleaved: Bool, hasOuterScale: Bool = false
    ) -> NativeKernelContractRow1704.Launch {
      let vals = (0 ..< rows * 2 * inter).map { _ in type.round(rng.uniform(-12.0, 12.0)) }
      let scales = hasOuterScale ? (0 ..< rows).map { _ in Double(Float(rng.uniform(0.25, 2.0))) } : [1.0]
      let total = rows * inter
      let tg = min(256, max(32, ((total + 31) / 32) * 32))
      return .init(
        inputs: [
          .init(type: type, shape: [rows, 2 * inter], values: vals),
          .init(type: .float32, shape: [2], values: [4.0, 25.0]),
          .init(type: .float32, shape: [hasOuterScale ? rows : 1], values: scales),
        ],
        outputs: [.init(type: type, shape: [rows, inter])],
        template: [
          ("T", .type(type)), ("ROWS", .int(rows)), ("INTER", .int(inter)),
          ("INTERLEAVED", .int(interleaved ? 1 : 0)),
          ("HAS_OUTER_SCALE", .int(hasOuterScale ? 1 : 0)),
        ],
        grid: (((total + tg - 1) / tg) * tg, 1, 1),
        threadgroup: (tg, 1, 1)
      )
    }
    func reference(_ launch: NativeKernelContractRow1704.Launch) -> NativeKernelContractRow1704.Expectation {
      let type = launch.inputs[0].type
      let rows = NativeKernelContractRow1704.templateInt(launch, "ROWS")
      let inter = NativeKernelContractRow1704.templateInt(launch, "INTER")
      let interleaved = NativeKernelContractRow1704.templateInt(launch, "INTERLEAVED") == 1
      let hasScale = NativeKernelContractRow1704.templateInt(launch, "HAS_OUTER_SCALE") == 1
      let src = launch.inputs[0].values
      let gCapVal = launch.inputs[1].values[0], uCapVal = launch.inputs[1].values[1]
      let scales = launch.inputs[2].values
      var want = [Double](repeating: 0, count: rows * inter), bound = want
      for r in 0 ..< rows {
        let base = r * 2 * inter
        let sc = hasScale ? scales[r] : 1.0
        for c in 0 ..< inter {
          let g = (interleaved ? src[base + 2 * c] : src[base + c]) * sc
          let u = (interleaved ? src[base + 2 * c + 1] : src[base + inter + c]) * sc
          let gc = gCapVal > 0 ? gCapVal * tanh(g / gCapVal) : g
          let uc = uCapVal > 0 ? uCapVal * tanh(u / uCapVal) : u
          let sig = g >= 0 ? (1.0 / (1.0 + exp(-g))) : (exp(g) / (1.0 + exp(g)))
          let y = gc * sig * uc
          let idx = r * inter + c
          want[idx] = y
          bound[idx] = abs(y) * (2 * type.unitRoundoff + 5e-5) + 4 * type.underflowHalfSpacing + 1e-5
        }
      }
      return .init(want: [want], bound: [bound])
    }
    var special = makeLaunch(type: .float32, rows: 1, inter: 16, interleaved: false, hasOuterScale: true)
    special.inputs[0].values[0] = .nan
    special.inputs[0].values[1] = .infinity
    special.inputs[0].values[2] = -.infinity
    special.inputs[0].values[16 + 3] = .nan

    let shapes: [NativeKernelContractRow1704.Case] = [
      ("split_bf16_8x1152", makeLaunch(type: .bfloat16, rows: 8, inter: 1152, interleaved: false, hasOuterScale: false)),
      ("split_bf16_outer_scale_8x1152", makeLaunch(type: .bfloat16, rows: 8, inter: 1152, interleaved: false, hasOuterScale: true)),
      ("interleaved_f16_4x64", makeLaunch(type: .float16, rows: 4, inter: 64, interleaved: true, hasOuterScale: false)),
      ("split_f32_3x37", makeLaunch(type: .float32, rows: 3, inter: 37, interleaved: false, hasOuterScale: true)),
    ].map { .init(label: $0.0, launch: $0.1, expectation: reference($0.1)) }

    return .init(
      name: k2SituRegistration.name,
      registration: k2SituRegistration,
      plantedFor: nil,
      nonFinite: [.init(label: "f32 NaN/+Inf/-Inf", launch: special, expectation: reference(special))],
      repeatLaunch: makeLaunch(type: .bfloat16, rows: 8, inter: 256, interleaved: false, hasOuterScale: true),
      shapes: shapes,
      accumulationNotApplicable: "elementwise SiTU activation with no reduction",
      production: { launch in
        let type = launch.inputs[0].type
        let template: [(String, any KernelTemplateArg)] = launch.template.map { key, val in
          switch val {
          case .int(let v): (key, v)
          case .type(let t): (key, t.dtype)
          }
        }
        let out = k2SituKernel(
          launch.inputs.map(NativeKernelContractRow1704.mlxArray),
          template: template, grid: launch.grid, threadGroup: launch.threadgroup,
          outputShapes: launch.outputs.map(\.shape), outputDTypes: [type.dtype])
        return out.map { NativeKernelContractRow1704.doubles($0, type) }
      }
    )
  }

  private static func k3MixContractSpec() -> NativeKernelContractRow1704.KernelSpec {
    var rng = NativeKernelContractRow1704.SeededValues(seed: 2026_1123_3)
    func makeLaunch(rows: Int, n: Int, q: Int, d: Int, stackedVals: [Double]? = nil, qVals: [Double]? = nil) -> NativeKernelContractRow1704.Launch {
      let s = stackedVals ?? (0 ..< rows * n * d).map { _ in Double(Float(rng.uniform(-1.5, 1.5))) }
      let qv = qVals ?? (0 ..< q * d).map { _ in Double(Float(rng.uniform(-1.0, 1.0))) }
      let tgX = min(256, max(32, ((d + 31) / 32) * 32))
      return .init(
        inputs: [
          .init(type: .float32, shape: [rows, n, d], values: s),
          .init(type: .float32, shape: [q, d], values: qv),
        ],
        outputs: [.init(type: .float32, shape: [rows, q, d])],
        template: [("T", .type(.float32)), ("N", .int(n)), ("Q", .int(q)), ("D", .int(d))],
        grid: (tgX, rows * q, 1),
        threadgroup: (tgX, 1, 1)
      )
    }
    func reference(_ launch: NativeKernelContractRow1704.Launch) -> NativeKernelContractRow1704.Expectation {
      let rows = launch.inputs[0].shape[0]
      let N = NativeKernelContractRow1704.templateInt(launch, "N")
      let Q = NativeKernelContractRow1704.templateInt(launch, "Q")
      let D = NativeKernelContractRow1704.templateInt(launch, "D")
      let s = launch.inputs[0].values, qv = launch.inputs[1].values
      let invSqrt = 1.0 / Double(D).squareRoot()
      var want = [Double](repeating: 0, count: rows * Q * D), bound = want
      for r in 0 ..< rows {
        for qi in 0 ..< Q {
          var scores = [Double](repeating: 0, count: N)
          for n in 0 ..< N {
            var dot = 0.0
            for d in 0 ..< D { dot += s[(r * N + n) * D + d] * qv[qi * D + d] }
            scores[n] = dot * invSqrt
          }
          let anyNaN = scores.contains(where: \.isNaN)
          var weights = [Double](repeating: .nan, count: N)
          if !anyNaN {
            let maxS = scores.max() ?? 0
            let exps = scores.map { exp($0 - maxS) }
            let sumE = exps.reduce(0, +)
            weights = exps.map { $0 / sumE }
          }
          for d in 0 ..< D {
            var acc = 0.0
            for n in 0 ..< N { acc += weights[n] * s[(r * N + n) * D + d] }
            let idx = (r * Q + qi) * D + d
            want[idx] = acc
            bound[idx] = abs(acc) * NativeKernelContractRow1704.gamma(D + 32, .float32) + 1e-4
          }
        }
      }
      return .init(want: [want], bound: [bound])
    }
    var special = makeLaunch(rows: 2, n: 3, q: 1, d: 64)
    special.inputs[0].values[3] = .nan

    let shapes: [NativeKernelContractRow1704.Case] = [
      ("q1_n4_d256", makeLaunch(rows: 2, n: 4, q: 1, d: 256)),
      ("q3_n5_d128", makeLaunch(rows: 4, n: 5, q: 3, d: 128)),
      ("q4_n3_d64", makeLaunch(rows: 8, n: 3, q: 4, d: 64)),
    ].map { .init(label: $0.0, launch: $0.1, expectation: reference($0.1)) }

    return .init(
      name: k3AttnResMixRegistration.name,
      registration: k3AttnResMixRegistration,
      plantedFor: nil,
      nonFinite: [.init(label: "f32 NaN row", launch: special, expectation: reference(special))],
      repeatLaunch: makeLaunch(rows: 4, n: 4, q: 3, d: 128),
      shapes: shapes,
      accumulationNotApplicable: "all inputs and dot-product reductions are natively float32",
      production: { launch in
        let template: [(String, any KernelTemplateArg)] = launch.template.map { key, val in
          switch val {
          case .int(let v): (key, v)
          case .type(let t): (key, t.dtype)
          }
        }
        let out = k3AttnResMixKernel(
          launch.inputs.map(NativeKernelContractRow1704.mlxArray),
          template: template, grid: launch.grid, threadGroup: launch.threadgroup,
          outputShapes: launch.outputs.map(\.shape), outputDTypes: [.float32])
        return out.map { NativeKernelContractRow1704.doubles($0, .float32) }
      }
    )
  }

  private static func k3GateContractSpec() -> NativeKernelContractRow1704.KernelSpec {
    var rng = NativeKernelContractRow1704.SeededValues(seed: 2026_1123_4)
    func makeLaunch(total: Int) -> NativeKernelContractRow1704.Launch {
      let x = (0 ..< total).map { _ in Double(Float(rng.uniform(-3.0, 3.0))) }
      let m = (0 ..< total).map { _ in Double(Float(rng.uniform(-3.0, 3.0))) }
      let f = (0 ..< total).map { _ in Double(Float(rng.uniform(-2.0, 2.0))) }
      let g = (0 ..< total).map { _ in Double(Float(rng.uniform(-2.0, 2.0))) }
      let tg = min(256, max(32, ((total + 31) / 32) * 32))
      return .init(
        inputs: [
          .init(type: .float32, shape: [total], values: x),
          .init(type: .float32, shape: [total], values: m),
          .init(type: .float32, shape: [total], values: f),
          .init(type: .float32, shape: [total], values: g),
        ],
        outputs: [.init(type: .float32, shape: [total])],
        template: [("T", .type(.float32)), ("TOTAL", .int(total))],
        grid: (((total + tg - 1) / tg) * tg, 1, 1),
        threadgroup: (tg, 1, 1)
      )
    }
    func reference(_ launch: NativeKernelContractRow1704.Launch) -> NativeKernelContractRow1704.Expectation {
      let x = launch.inputs[0].values, m = launch.inputs[1].values
      let f = launch.inputs[2].values, g = launch.inputs[3].values
      var want = [Double](repeating: 0, count: x.count), bound = want
      for i in x.indices {
        let y = (1.0 - tanh(f[i])) * x[i] + tanh(g[i]) * m[i]
        want[i] = y
        bound[i] = abs(y) * 1e-5 + 1e-6
      }
      return .init(want: [want], bound: [bound])
    }
    var special = makeLaunch(total: 32)
    special.inputs[0].values[0] = .nan
    special.inputs[2].values[1] = .infinity
    special.inputs[3].values[2] = -.infinity
    let shapes: [NativeKernelContractRow1704.Case] = [
      ("len_2304", makeLaunch(total: 2304)),
      ("len_37", makeLaunch(total: 37)),
    ].map { .init(label: $0.0, launch: $0.1, expectation: reference($0.1)) }

    return .init(
      name: k3MessageGateRegistration.name,
      registration: k3MessageGateRegistration,
      plantedFor: nil,
      nonFinite: [.init(label: "f32 NaN/+Inf/-Inf", launch: special, expectation: reference(special))],
      repeatLaunch: makeLaunch(total: 512),
      shapes: shapes,
      accumulationNotApplicable: "elementwise MessageGate combination with no reduction",
      production: { launch in
        let template: [(String, any KernelTemplateArg)] = launch.template.map { key, val in
          switch val {
          case .int(let v): (key, v)
          case .type(let t): (key, t.dtype)
          }
        }
        let out = k3MessageGateKernel(
          launch.inputs.map(NativeKernelContractRow1704.mlxArray),
          template: template, grid: launch.grid, threadGroup: launch.threadgroup,
          outputShapes: launch.outputs.map(\.shape), outputDTypes: [.float32])
        return out.map { NativeKernelContractRow1704.doubles($0, .float32) }
      }
    )
  }

  private static func k4ContractSpec() -> NativeKernelContractRow1704.KernelSpec {
    var rng = NativeKernelContractRow1704.SeededValues(seed: 2026_1123_5)
    func makeLaunch(type: NativeKernelContractRow1704.Scalar, rows: Int, vPad: Int, vUnpad: Int, cap: Double = 30.0) -> NativeKernelContractRow1704.Launch {
      var vals = (0 ..< rows * vPad).map { _ in type.round(rng.uniform(-40.0, 40.0)) }
      // Place an intentionally huge logit inside the padded tail [vUnpad..<vPad] to prove it is
      // strictly masked/sliced away and never wins argmax!
      for r in 0 ..< rows where vUnpad < vPad {
        vals[r * vPad + vUnpad] = type.round(500.0)
      }
      return .init(
        inputs: [
          .init(type: type, shape: [rows, vPad], values: vals),
          .init(type: .float32, shape: [2], values: [cap, 0.0]),
        ],
        outputs: [
          .init(type: .float32, shape: [rows, vUnpad]),
          .init(type: .uint32, shape: [rows]),
        ],
        template: [("T", .type(type)), ("V_PAD", .int(vPad)), ("V_UNPAD", .int(vUnpad))],
        grid: (256, rows, 1),
        threadgroup: (256, 1, 1)
      )
    }
    func reference(_ launch: NativeKernelContractRow1704.Launch) -> NativeKernelContractRow1704.Expectation {
      let rows = launch.inputs[0].shape[0]
      let vPad = NativeKernelContractRow1704.templateInt(launch, "V_PAD")
      let vUnpad = NativeKernelContractRow1704.templateInt(launch, "V_UNPAD")
      let src = launch.inputs[0].values
      let cap = launch.inputs[1].values[0]
      var capped = [Double](repeating: 0, count: rows * vUnpad), bound = capped
      var ids = [Double](repeating: 0, count: rows)
      for r in 0 ..< rows {
        var bestVal = -Double.infinity
        var bestIdx = 0
        var hasValid = false
        for j in 0 ..< vUnpad {
          let v = src[r * vPad + j]
          let c = cap > 0 ? cap * tanh(v / cap) : v
          let idx = r * vUnpad + j
          capped[idx] = c
          bound[idx] = abs(c) * 1e-5 + 1e-5
          if !c.isNaN && (!hasValid || c > bestVal) {
            bestVal = c
            bestIdx = j
            hasValid = true
          }
        }
        ids[r] = Double(bestIdx)
      }
      return .init(want: [capped, ids], bound: [bound, [Double](repeating: 0, count: rows)], exactOutputs: [1])
    }
    var special = makeLaunch(type: .float32, rows: 2, vPad: 64, vUnpad: 58)
    special.inputs[0].values[0] = .nan
    special.inputs[0].values[5] = .infinity
    special.inputs[0].values[64 + 2] = -.infinity

    let shapes: [NativeKernelContractRow1704.Case] = [
      ("bf16_w8_1024_to_990", makeLaunch(type: .bfloat16, rows: 8, vPad: 1024, vUnpad: 990)),
      ("f32_w1_2048_to_2000", makeLaunch(type: .float32, rows: 1, vPad: 2048, vUnpad: 2000)),
    ].map { .init(label: $0.0, launch: $0.1, expectation: reference($0.1)) }

    return .init(
      name: k4SoftcapSliceArgmaxRegistration.name,
      registration: k4SoftcapSliceArgmaxRegistration,
      plantedFor: nil,
      nonFinite: [.init(label: "f32 NaN/+Inf/-Inf", launch: special, expectation: reference(special))],
      repeatLaunch: makeLaunch(type: .float32, rows: 4, vPad: 512, vUnpad: 490),
      shapes: shapes,
      accumulationNotApplicable: "comparison-based argmax reduction with no floating-point sum",
      production: { launch in
        let template: [(String, any KernelTemplateArg)] = launch.template.map { key, val in
          switch val {
          case .int(let v): (key, v)
          case .type(let t): (key, t.dtype)
          }
        }
        let out = k4SoftcapSliceArgmaxKernel(
          launch.inputs.map(NativeKernelContractRow1704.mlxArray),
          template: template, grid: launch.grid, threadGroup: launch.threadgroup,
          outputShapes: launch.outputs.map(\.shape), outputDTypes: [.float32, .uint32])
        return [
          NativeKernelContractRow1704.doubles(out[0], .float32),
          NativeKernelContractRow1704.doubles(out[1], .uint32),
        ]
      }
    )
  }

  private static func k5ContractSpec() -> NativeKernelContractRow1704.KernelSpec {
    var rng = NativeKernelContractRow1704.SeededValues(seed: 2026_1123_6)
    func makeLaunch(
      type: NativeKernelContractRow1704.Scalar,
      B: Int, HQ: Int, L: Int, S: Int, R: Int,
      qStart: Int, endPos: Int, slidingWindow: Int,
      isRing: Bool, ringWriteCursor: Int, ringValidCount: Int,
      subSink: Bool
    ) -> NativeKernelContractRow1704.Launch {
      let pbVals = (0 ..< B * L * HQ * R).map { _ in type.round(rng.uniform(-4.0, 4.0)) }
      let sinkVals = subSink
        ? (0 ..< B * L * HQ).map { _ in type.round(rng.uniform(-2.0, 2.0)) }
        : [0.0]
      let metaVals: [Double] = [
        Double(qStart), Double(endPos), Double(slidingWindow),
        Double(isRing ? 1 : 0), Double(ringWriteCursor), Double(ringValidCount),
        Double(B), Double(HQ), Double(L), Double(S), Double(R),
      ]
      let tgX = min(256, max(32, ((S + 31) / 32) * 32))
      let gridX = ((S + tgX - 1) / tgX) * tgX
      return .init(
        inputs: [
          .init(type: type, shape: [B, L, HQ, R], values: pbVals),
          .init(type: type, shape: subSink ? [B, L, HQ] : [1], values: sinkVals),
          .init(type: .uint32, shape: [11], values: metaVals),
        ],
        outputs: [.init(type: type, shape: [B, HQ, L, S])],
        template: [("T", .type(type)), ("SUB_SINK", .int(subSink ? 1 : 0))],
        grid: (gridX, B * HQ * L, 1),
        threadgroup: (tgX, 1, 1)
      )
    }

    func reference(_ launch: NativeKernelContractRow1704.Launch) -> NativeKernelContractRow1704.Expectation {
      let type = launch.inputs[0].type
      let pb = launch.inputs[0].values
      let sinks = launch.inputs[1].values
      let meta = launch.inputs[2].values.map { Int($0) }
      let subSink = NativeKernelContractRow1704.templateInt(launch, "SUB_SINK") == 1
      let qStart = meta[0], endPos = meta[1], slidingWindow = meta[2]
      let isRing = meta[3] != 0, ringCursor = meta[4], ringValid = meta[5]
      let B = meta[6], HQ = meta[7], L = meta[8], S = meta[9], R = meta[10]
      var want = [Double](repeating: 0, count: B * HQ * L * S), bound = want
      for b in 0 ..< B {
        for h in 0 ..< HQ {
          for l in 0 ..< L {
            let qPos = qStart + l
            let blh = (b * L + l) * HQ + h
            let row = (b * HQ + h) * L + l
            for s in 0 ..< S {
              let kPos: Int
              if isRing {
                let distRing = (ringCursor - 1 - s + S) % S
                kPos = distRing < ringValid ? (endPos - 1 - distRing) : -1
              } else {
                kPos = endPos - S + s
              }
              let d = qPos - kPos
              let vis = (kPos >= 0) && (d >= 0) && (slidingWindow <= 0 || d < slidingWindow)
              let outIdx = row * S + s
              if !vis {
                want[outIdx] = -.infinity
                bound[outIdx] = 0
              } else {
                var val = d < R ? pb[blh * R + d] : 0.0
                if subSink { val -= sinks[blh] }
                want[outIdx] = val
                bound[outIdx] = abs(val) * (2 * type.unitRoundoff + 1e-6) + 4 * type.underflowHalfSpacing + 1e-6
              }
            }
          }
        }
      }
      return .init(want: [want], bound: [bound])
    }

    var special = makeLaunch(
      type: .float32, B: 1, HQ: 2, L: 2, S: 8, R: 8,
      qStart: 6, endPos: 8, slidingWindow: 0, isRing: false, ringWriteCursor: 0, ringValidCount: 8, subSink: true)
    special.inputs[0].values[0] = .nan
    special.inputs[0].values[1] = .infinity
    special.inputs[1].values[1] = -.infinity

    // Verify masked `-Inf` positions across causal upper triangle, SWA horizon, and rolled-back ring slots!
    let maskedRing = makeLaunch(
      type: .bfloat16, B: 1, HQ: 4, L: 4, S: 40, R: 32,
      qStart: 96, endPos: 100, slidingWindow: 32, isRing: true, ringWriteCursor: 11, ringValidCount: 35, subSink: true)

    // Gate 3 (shapes) checks finite per-element ULP bounds + production MLX bit-equality across
    // decode/wrapped-ring/global/no-sink geometries (all visible positions finite; masked -Inf
    // verified in Gate 1 nonFinite above).
    let shapes: [NativeKernelContractRow1704.Case] = [
      (
        "global_bf16_decode_sink",
        makeLaunch(
          type: .bfloat16, B: 1, HQ: 8, L: 1, S: 135, R: 128,
          qStart: 134, endPos: 135, slidingWindow: 0, isRing: false, ringWriteCursor: 0, ringValidCount: 135, subSink: true)
      ),
      (
        "swa_wrapped_ring_bf16_sink",
        makeLaunch(
          type: .bfloat16, B: 1, HQ: 4, L: 1, S: 32, R: 32,
          qStart: 99, endPos: 100, slidingWindow: 32, isRing: true, ringWriteCursor: 11, ringValidCount: 32, subSink: true)
      ),
      (
        "swa_f16_no_sink",
        makeLaunch(
          type: .float16, B: 1, HQ: 4, L: 1, S: 32, R: 32,
          qStart: 31, endPos: 32, slidingWindow: 32, isRing: false, ringWriteCursor: 0, ringValidCount: 32, subSink: false)
      ),
    ].map { .init(label: $0.0, launch: $0.1, expectation: reference($0.1)) }

    return .init(
      name: k5RelBiasMaskRegistration.name,
      registration: k5RelBiasMaskRegistration,
      plantedFor: nil,
      nonFinite: [
        .init(label: "f32 NaN/+Inf/-Inf + causal -Inf", launch: special, expectation: reference(special)),
        .init(label: "bf16 wrapped-ring rollback + SWA -Inf", launch: maskedRing, expectation: reference(maskedRing)),
      ],
      repeatLaunch: maskedRing,
      shapes: shapes,
      accumulationNotApplicable: "elementwise bias gather and sink subtraction with no reduction",
      production: { launch in
        let type = launch.inputs[0].type
        let template: [(String, any KernelTemplateArg)] = launch.template.map { key, val in
          switch val {
          case .int(let v): (key, v)
          case .type(let t): (key, t.dtype)
          }
        }
        let out = k5RelBiasMaskKernel(
          launch.inputs.map(NativeKernelContractRow1704.mlxArray),
          template: template, grid: launch.grid, threadGroup: launch.threadgroup,
          outputShapes: launch.outputs.map(\.shape), outputDTypes: [type.dtype])
        return out.map { NativeKernelContractRow1704.doubles($0, type) }
      }
    )
  }

  private static func k6ContractSpec() -> NativeKernelContractRow1704.KernelSpec {
    var rng = NativeKernelContractRow1704.SeededValues(seed: 2026_1123_7)
    func makeLaunch(type: NativeKernelContractRow1704.Scalar, B: Int, L: Int, C: Int) -> NativeKernelContractRow1704.Launch {
      let win = (0 ..< B * (L + 3) * C).map { _ in type.round(rng.uniform(-2.0, 2.0)) }
      let weight = (0 ..< C * 4).map { _ in Double(Float(rng.uniform(-0.5, 0.5))) }
      let invScale = Double(Float(1.0 / sqrt(5.0)))
      let tgX = min(256, max(32, ((C + 31) / 32) * 32))
      let gridX = ((C + tgX - 1) / tgX) * tgX
      return .init(
        inputs: [
          .init(type: type, shape: [B, L + 3, C], values: win),
          .init(type: .float32, shape: [C, 4], values: weight),
          .init(type: .float32, shape: [2], values: [invScale, 0.0]),
          .init(type: .uint32, shape: [3], values: [Double(B), Double(L), Double(C)]),
        ],
        outputs: [.init(type: type, shape: [B, L, C])],
        template: [("T", .type(type))],
        grid: (gridX, B * L, 1),
        threadgroup: (tgX, 1, 1)
      )
    }

    func reference(_ launch: NativeKernelContractRow1704.Launch) -> NativeKernelContractRow1704.Expectation {
      let outType = launch.outputs[0].type
      let win = launch.inputs[0].values
      let w = launch.inputs[1].values
      let invScale = launch.inputs[2].values[0]
      let B = Int(launch.inputs[3].values[0])
      let L = Int(launch.inputs[3].values[1])
      let C = Int(launch.inputs[3].values[2])
      let strideL = L + 3
      var want = [Double](repeating: 0, count: B * L * C), bound = want
      for b in 0 ..< B {
        for l in 0 ..< L {
          for c in 0 ..< C {
            let x3 = win[(b * strideL + l + 0) * C + c]
            let x2 = win[(b * strideL + l + 1) * C + c]
            let x1 = win[(b * strideL + l + 2) * C + c]
            let x0 = win[(b * strideL + l + 3) * C + c]
            let wb = c * 4
            let y = (x3 * w[wb + 0] + x2 * w[wb + 1] + x1 * w[wb + 2] + x0 * w[wb + 3] + x0) * invScale
            let idx = (b * L + l) * C + c
            want[idx] = y
            bound[idx] = abs(y) * (2 * outType.unitRoundoff + 1e-5) + 4 * outType.underflowHalfSpacing + 1e-5
          }
        }
      }
      return .init(want: [want], bound: [bound])
    }

    var special = makeLaunch(type: .float32, B: 1, L: 2, C: 16)
    special.inputs[0].values[3 * 16 + 0] = .nan
    special.inputs[0].values[3 * 16 + 1] = .infinity
    special.inputs[0].values[3 * 16 + 2] = -.infinity

    let shapes: [NativeKernelContractRow1704.Case] = [
      ("sconv4_bf16_w1_2304", makeLaunch(type: .bfloat16, B: 1, L: 1, C: 2304)),
      ("sconv4_bf16_w8_2304", makeLaunch(type: .bfloat16, B: 1, L: 8, C: 2304)),
      ("sconv4_f16_l4_64", makeLaunch(type: .float16, B: 1, L: 4, C: 64)),
    ].map { .init(label: $0.0, launch: $0.1, expectation: reference($0.1)) }

    return .init(
      name: k6SconvResidualRegistration.name,
      registration: k6SconvResidualRegistration,
      plantedFor: nil,
      nonFinite: [.init(label: "f32 NaN/+Inf/-Inf", launch: special, expectation: reference(special))],
      repeatLaunch: makeLaunch(type: .bfloat16, B: 1, L: 8, C: 256),
      shapes: shapes,
      accumulationNotApplicable: "fixed 4-tap depthwise convolution with 5 FP32 terms",
      production: { launch in
        let outType = launch.outputs[0].type
        let template: [(String, any KernelTemplateArg)] = launch.template.map { key, val in
          switch val {
          case .int(let v): (key, v)
          case .type(let t): (key, t.dtype)
          }
        }
        let out = k6SconvResidualKernel(
          launch.inputs.map(NativeKernelContractRow1704.mlxArray),
          template: template, grid: launch.grid, threadGroup: launch.threadgroup,
          outputShapes: launch.outputs.map(\.shape), outputDTypes: [outType.dtype])
        return out.map { NativeKernelContractRow1704.doubles($0, outType) }
      }
    )
  }

  private static func k3DirectContractSpec() -> NativeKernelContractRow1704.KernelSpec {
    var rng = NativeKernelContractRow1704.SeededValues(seed: 2026_1123_16)
    func makeLaunch(rows: Int, nb: Int, q: Int, d: Int) -> NativeKernelContractRow1704.Launch {
      let pVals = (0 ..< rows * d).map { _ in Double(Float(rng.uniform(-1.5, 1.5))) }
      var inputs: [NativeKernelContractRow1704.Tensor] = []
      for i in 0 ..< 8 {
        let vals = i < nb ? (0 ..< rows * d).map { _ in Double(Float(rng.uniform(-1.5, 1.5))) } : pVals
        inputs.append(.init(type: .float32, shape: [rows, d], values: vals))
      }
      inputs.append(.init(type: .float32, shape: [rows, d], values: pVals))
      let qv = (0 ..< q * d).map { _ in Double(Float(rng.uniform(-1.0, 1.0))) }
      inputs.append(.init(type: .float32, shape: [q, d], values: qv))
      let tgX = min(256, max(32, ((d + 31) / 32) * 32))
      return .init(
        inputs: inputs,
        outputs: [.init(type: .float32, shape: [rows, q, d])],
        template: [("NB", .int(nb)), ("Q", .int(q)), ("D", .int(d))],
        grid: (tgX, rows * q, 1),
        threadgroup: (tgX, 1, 1)
      )
    }

    func reference(_ launch: NativeKernelContractRow1704.Launch) -> NativeKernelContractRow1704.Expectation {
      let rows = launch.inputs[8].shape[0]
      let NB = NativeKernelContractRow1704.templateInt(launch, "NB")
      let Q = NativeKernelContractRow1704.templateInt(launch, "Q")
      let D = NativeKernelContractRow1704.templateInt(launch, "D")
      let NS = NB + 1
      let qv = launch.inputs[9].values
      let invSqrt = 1.0 / Double(D).squareRoot()
      var want = [Double](repeating: 0, count: rows * Q * D), bound = want
      for r in 0 ..< rows {
        for qi in 0 ..< Q {
          var scores = [Double](repeating: 0, count: NS)
          for n in 0 ..< NS {
            let src = n < NB ? launch.inputs[n].values : launch.inputs[8].values
            var dot = 0.0
            for d in 0 ..< D { dot += src[r * D + d] * qv[qi * D + d] }
            scores[n] = dot * invSqrt
          }
          let anyNaN = scores.contains(where: \.isNaN)
          var weights = [Double](repeating: .nan, count: NS)
          if !anyNaN {
            let maxS = scores.max() ?? 0
            let exps = scores.map { exp($0 - maxS) }
            let sumE = exps.reduce(0, +)
            weights = exps.map { $0 / sumE }
          }
          for d in 0 ..< D {
            var acc = 0.0
            for n in 0 ..< NS {
              let src = n < NB ? launch.inputs[n].values : launch.inputs[8].values
              acc += weights[n] * src[r * D + d]
            }
            let idx = (r * Q + qi) * D + d
            want[idx] = acc
            bound[idx] = abs(acc) * NativeKernelContractRow1704.gamma(D + 32, .float32) + 1e-4
          }
        }
      }
      return .init(want: [want], bound: [bound])
    }

    var special = makeLaunch(rows: 2, nb: 3, q: 1, d: 64)
    special.inputs[0].values[5] = .nan

    let shapes: [NativeKernelContractRow1704.Case] = [
      ("direct_nb1_q1_d64", makeLaunch(rows: 2, nb: 1, q: 1, d: 64)),
      ("direct_nb4_q3_d128", makeLaunch(rows: 4, nb: 4, q: 3, d: 128)),
      ("direct_nb8_q4_d64", makeLaunch(rows: 2, nb: 8, q: 4, d: 64)),
    ].map { .init(label: $0.0, launch: $0.1, expectation: reference($0.1)) }

    return .init(
      name: k3AttnResDirectRegistration.name,
      registration: k3AttnResDirectRegistration,
      plantedFor: nil,
      nonFinite: [.init(label: "f32 NaN block", launch: special, expectation: reference(special))],
      repeatLaunch: makeLaunch(rows: 4, nb: 4, q: 3, d: 128),
      shapes: shapes,
      accumulationNotApplicable: "all inputs and dot-product reductions are natively float32",
      production: { launch in
        let template: [(String, any KernelTemplateArg)] = launch.template.map { key, val in
          switch val {
          case .int(let v): (key, v)
          case .type(let t): (key, t.dtype)
          }
        }
        let out = k3AttnResDirectKernel(
          launch.inputs.map(NativeKernelContractRow1704.mlxArray),
          template: template, grid: launch.grid, threadGroup: launch.threadgroup,
          outputShapes: launch.outputs.map(\.shape), outputDTypes: [.float32])
        return out.map { NativeKernelContractRow1704.doubles($0, .float32) }
      }
    )
  }

  private static func k3MsgGatePrepContractSpec() -> NativeKernelContractRow1704.KernelSpec {
    var rng = NativeKernelContractRow1704.SeededValues(seed: 2026_1124_1)
    func makeLaunch(
      xType: NativeKernelContractRow1704.Scalar,
      outType: NativeKernelContractRow1704.Scalar,
      bl: Int, s: Int, d: Int, xShared: Bool, mStride: Int, mOff: Int,
      xVals: [Double]? = nil, mVals: [Double]? = nil
    ) -> NativeKernelContractRow1704.Launch {
      let xCount = xShared ? (bl * d) : (bl * s * d)
      let x = xVals ?? (0 ..< xCount).map { _ in xType.round(rng.uniform(-2.0, 2.0)) }
      let m = mVals ?? (0 ..< bl * mStride * d).map { _ in Double(Float(rng.uniform(-2.0, 2.0))) }
      let tgX = min(256, max(32, ((d + 31) / 32) * 32))
      return .init(
        inputs: [
          .init(type: xType, shape: xShared ? [bl, d] : [bl, s, d], values: x),
          .init(type: .float32, shape: [bl, mStride, d], values: m),
          .init(type: .float32, shape: [2], values: [1e-6, 0.0]),
        ],
        outputs: [.init(type: outType, shape: [s, bl, 2 * d])],
        template: [
          ("X_T", .type(xType)),
          ("M_T", .type(.float32)),
          ("OUT_T", .type(outType)),
          ("BL", .int(bl)),
          ("S", .int(s)),
          ("D", .int(d)),
          ("X_SHARED", .int(xShared ? 1 : 0)),
          ("M_STRIDE", .int(mStride)),
          ("M_OFF", .int(mOff)),
        ],
        grid: (tgX, s * bl, 1),
        threadgroup: (tgX, 1, 1)
      )
    }

    func reference(_ launch: NativeKernelContractRow1704.Launch) -> NativeKernelContractRow1704.Expectation {
      let outType = launch.outputs[0].type
      let bl = NativeKernelContractRow1704.templateInt(launch, "BL")
      let S = NativeKernelContractRow1704.templateInt(launch, "S")
      let D = NativeKernelContractRow1704.templateInt(launch, "D")
      let xShared = NativeKernelContractRow1704.templateInt(launch, "X_SHARED") == 1
      let mStride = NativeKernelContractRow1704.templateInt(launch, "M_STRIDE")
      let mOff = NativeKernelContractRow1704.templateInt(launch, "M_OFF")
      let x = launch.inputs[0].values
      let m = launch.inputs[1].values
      let eps = launch.inputs[2].values[0]
      var want = [Double](repeating: 0, count: S * bl * 2 * D), bound = want
      for s in 0 ..< S {
        for r in 0 ..< bl {
          let xBase = xShared ? (r * D) : ((r * S + s) * D)
          let mBase = (r * mStride + (mOff + s)) * D
          var sx = 0.0, sm = 0.0
          for d in 0 ..< D {
            sx += x[xBase + d] * x[xBase + d]
            sm += m[mBase + d] * m[mBase + d]
          }
          let rx = 1.0 / (sx / Double(D) + eps).squareRoot()
          let rm = 1.0 / (sm / Double(D) + eps).squareRoot()
          let oBase = (s * bl + r) * 2 * D
          for d in 0 ..< D {
            let yx = x[xBase + d] * rx
            let ym = m[mBase + d] * rm
            want[oBase + d] = yx
            want[oBase + D + d] = ym
            let bx = abs(yx) * (2 * outType.unitRoundoff + NativeKernelContractRow1704.gamma(D + 16, .float32))
              + 4 * outType.underflowHalfSpacing + 1e-5
            let bm = abs(ym) * (2 * outType.unitRoundoff + NativeKernelContractRow1704.gamma(D + 16, .float32))
              + 4 * outType.underflowHalfSpacing + 1e-5
            bound[oBase + d] = bx
            bound[oBase + D + d] = bm
          }
        }
      }
      return .init(want: [want], bound: [bound])
    }

    var special = makeLaunch(xType: .float32, outType: .float32, bl: 2, s: 3, d: 64, xShared: true, mStride: 4, mOff: 0)
    special.inputs[0].values[3] = .nan
    special.inputs[1].values[64 + 2] = .infinity

    let shapes: [NativeKernelContractRow1704.Case] = [
      ("qkv_sliding_shared_bf16_d2304", makeLaunch(xType: .float32, outType: .bfloat16, bl: 1, s: 3, d: 2304, xShared: true, mStride: 4, mOff: 0)),
      ("qkv_global_3stream_f32_l8", makeLaunch(xType: .float32, outType: .float32, bl: 8, s: 3, d: 256, xShared: false, mStride: 4, mOff: 0)),
      ("mlp_stream3_f16_l4", makeLaunch(xType: .float32, outType: .float16, bl: 4, s: 1, d: 128, xShared: true, mStride: 4, mOff: 3)),
    ].map { .init(label: $0.0, launch: $0.1, expectation: reference($0.1)) }

    let accVals = [1024.0] + [Double](repeating: 63.0, count: 255)
    let accLaunch = makeLaunch(
      xType: .float16, outType: .float16, bl: 1, s: 1, d: 256, xShared: true, mStride: 1, mOff: 0,
      xVals: accVals, mVals: accVals)
    let accExp = reference(accLaunch)
    func simulateAcc(_ simType: NativeKernelContractRow1704.Scalar) -> [[Double]] {
      var s = 0.0
      for v in accVals { s = simType.round(s + simType.round(v * v)) }
      let inv = Double(Float(1.0 / (Float(s) / 256.0 + Float(1e-6)).squareRoot()))
      let half = accVals.map { NativeKernelContractRow1704.Scalar.float16.round(NativeKernelContractRow1704.Scalar.float16.round($0 * inv)) }
      return [half + half]
    }

    return .init(
      name: k3MsgGatePrepRegistration.name,
      registration: k3MsgGatePrepRegistration,
      plantedFor: nil,
      nonFinite: [.init(label: "f32 NaN/+Inf", launch: special, expectation: reference(special))],
      repeatLaunch: makeLaunch(xType: .float32, outType: .bfloat16, bl: 4, s: 3, d: 256, xShared: true, mStride: 4, mOff: 0),
      shapes: shapes,
      accumulation: .init(
        label: "f16 D=256 dual unweighted RMSNorm integer squares to 2^20",
        launch: accLaunch,
        expectation: accExp,
        simulations: [("fp16 accumulator", simulateAcc(.float16)), ("bf16 accumulator", simulateAcc(.bfloat16))]),
      production: { launch in
        let outType = launch.outputs[0].type
        let template: [(String, any KernelTemplateArg)] = launch.template.map { key, val in
          switch val {
          case .int(let v): (key, v)
          case .type(let t): (key, t.dtype)
          }
        }
        let out = k3MsgGatePrepKernel(
          launch.inputs.map(NativeKernelContractRow1704.mlxArray),
          template: template, grid: launch.grid, threadGroup: launch.threadgroup,
          outputShapes: launch.outputs.map(\.shape), outputDTypes: [outType.dtype])
        return out.map { NativeKernelContractRow1704.doubles($0, outType) }
      }
    )
  }

  private static func k3MsgGateCombinePackedContractSpec() -> NativeKernelContractRow1704.KernelSpec {
    var rng = NativeKernelContractRow1704.SeededValues(seed: 2026_1124_2)
    func makeLaunch(
      fgType: NativeKernelContractRow1704.Scalar,
      bl: Int, s: Int, d: Int, xShared: Bool, mStride: Int, mOff: Int
    ) -> NativeKernelContractRow1704.Launch {
      let xCount = xShared ? (bl * d) : (bl * s * d)
      let x = (0 ..< xCount).map { _ in Double(Float(rng.uniform(-3.0, 3.0))) }
      let m = (0 ..< bl * mStride * d).map { _ in Double(Float(rng.uniform(-3.0, 3.0))) }
      let fg = (0 ..< s * bl * 2 * d).map { _ in fgType.round(rng.uniform(-2.5, 2.5)) }
      let tgX = min(256, max(32, ((d + 31) / 32) * 32))
      let gridX = ((d + tgX - 1) / tgX) * tgX
      return .init(
        inputs: [
          .init(type: .float32, shape: xShared ? [bl, d] : [bl, s, d], values: x),
          .init(type: .float32, shape: [bl, mStride, d], values: m),
          .init(type: fgType, shape: [s, bl, 2 * d], values: fg),
        ],
        outputs: [.init(type: .float32, shape: [s, bl, d])],
        template: [
          ("X_T", .type(.float32)),
          ("M_T", .type(.float32)),
          ("FG_T", .type(fgType)),
          ("BL", .int(bl)),
          ("S", .int(s)),
          ("D", .int(d)),
          ("X_SHARED", .int(xShared ? 1 : 0)),
          ("M_STRIDE", .int(mStride)),
          ("M_OFF", .int(mOff)),
        ],
        grid: (gridX, s * bl, 1),
        threadgroup: (tgX, 1, 1)
      )
    }

    func reference(_ launch: NativeKernelContractRow1704.Launch) -> NativeKernelContractRow1704.Expectation {
      let bl = NativeKernelContractRow1704.templateInt(launch, "BL")
      let S = NativeKernelContractRow1704.templateInt(launch, "S")
      let D = NativeKernelContractRow1704.templateInt(launch, "D")
      let xShared = NativeKernelContractRow1704.templateInt(launch, "X_SHARED") == 1
      let mStride = NativeKernelContractRow1704.templateInt(launch, "M_STRIDE")
      let mOff = NativeKernelContractRow1704.templateInt(launch, "M_OFF")
      let x = launch.inputs[0].values
      let m = launch.inputs[1].values
      let fg = launch.inputs[2].values
      var want = [Double](repeating: 0, count: S * bl * D), bound = want
      for s in 0 ..< S {
        for r in 0 ..< bl {
          let xBase = xShared ? (r * D) : ((r * S + s) * D)
          let mBase = (r * mStride + (mOff + s)) * D
          let fgBase = (s * bl + r) * 2 * D
          let oBase = (s * bl + r) * D
          for d in 0 ..< D {
            let y = (1.0 - tanh(fg[fgBase + d])) * x[xBase + d] + tanh(fg[fgBase + D + d]) * m[mBase + d]
            want[oBase + d] = y
            bound[oBase + d] = abs(y) * 1e-5 + 1e-6
          }
        }
      }
      return .init(want: [want], bound: [bound])
    }

    var special = makeLaunch(fgType: .float32, bl: 1, s: 3, d: 32, xShared: true, mStride: 4, mOff: 0)
    special.inputs[0].values[0] = .nan
    special.inputs[2].values[1] = .infinity
    special.inputs[2].values[32 + 2] = -.infinity

    let shapes: [NativeKernelContractRow1704.Case] = [
      ("qkv_sliding_packed_bf16_d2304", makeLaunch(fgType: .bfloat16, bl: 1, s: 3, d: 2304, xShared: true, mStride: 4, mOff: 0)),
      ("qkv_global_packed_f32_l8", makeLaunch(fgType: .float32, bl: 8, s: 3, d: 128, xShared: false, mStride: 4, mOff: 0)),
      ("mlp_packed_f32_l4", makeLaunch(fgType: .float32, bl: 4, s: 1, d: 64, xShared: true, mStride: 4, mOff: 3)),
    ].map { .init(label: $0.0, launch: $0.1, expectation: reference($0.1)) }

    return .init(
      name: k3MsgGateCombinePackedRegistration.name,
      registration: k3MsgGateCombinePackedRegistration,
      plantedFor: nil,
      nonFinite: [.init(label: "f32 NaN/+Inf/-Inf", launch: special, expectation: reference(special))],
      repeatLaunch: makeLaunch(fgType: .bfloat16, bl: 4, s: 3, d: 256, xShared: true, mStride: 4, mOff: 0),
      shapes: shapes,
      accumulationNotApplicable: "elementwise packed MessageGate combine with no reduction",
      production: { launch in
        let template: [(String, any KernelTemplateArg)] = launch.template.map { key, val in
          switch val {
          case .int(let v): (key, v)
          case .type(let t): (key, t.dtype)
          }
        }
        let out = k3MsgGateCombinePackedKernel(
          launch.inputs.map(NativeKernelContractRow1704.mlxArray),
          template: template, grid: launch.grid, threadGroup: launch.threadgroup,
          outputShapes: launch.outputs.map(\.shape), outputDTypes: [.float32])
        return out.map { NativeKernelContractRow1704.doubles($0, .float32) }
      }
    )
  }

  private static func k8FlashBandedContractSpec() -> NativeKernelContractRow1704.KernelSpec {
    var rng = NativeKernelContractRow1704.SeededValues(seed: 2026_1123_18)
    func makeLaunch(
      type: NativeKernelContractRow1704.Scalar,
      B: Int, HQ: Int, HKV: Int, L: Int, S: Int, D: Int, R: Int,
      qStart: Int, endPos: Int, slidingWindow: Int,
      isRing: Bool, ringWriteCursor: Int, ringValidCount: Int,
      qVals: [Double]? = nil, kVals: [Double]? = nil, vVals: [Double]? = nil,
      relVals: [Double]? = nil, sinkVals: [Double]? = nil
    ) -> NativeKernelContractRow1704.Launch {
      let q = qVals ?? (0 ..< B * HQ * L * D).map { _ in type.round(rng.uniform(-1.0, 1.0)) }
      let k = kVals ?? (0 ..< B * HKV * S * D).map { _ in type.round(rng.uniform(-1.0, 1.0)) }
      let v = vVals ?? (0 ..< B * HKV * S * D).map { _ in type.round(rng.uniform(-1.0, 1.0)) }
      let rel = relVals ?? (0 ..< B * L * HQ * R).map { _ in type.round(rng.uniform(-0.5, 0.5)) }
      let sinks = sinkVals ?? (0 ..< B * L * HQ).map { _ in type.round(rng.uniform(-1.0, 1.0)) }
      let meta: [Double] = [
        Double(qStart), Double(endPos), Double(slidingWindow),
        Double(isRing ? 1 : 0), Double(ringWriteCursor), Double(ringValidCount),
        Double(B), Double(HQ), Double(HKV), Double(L), Double(S), Double(R),
      ]
      let scale = Double(Float(1.0 / sqrt(Double(D))))
      let qTiles = (L + 7) / 8
      return .init(
        inputs: [
          .init(type: type, shape: [B, HQ, L, D], values: q),
          .init(type: type, shape: [B, HKV, S, D], values: k),
          .init(type: type, shape: [B, HKV, S, D], values: v),
          .init(type: type, shape: [B, L, HQ, R], values: rel),
          .init(type: type, shape: [B, L, HQ], values: sinks),
          .init(type: .uint32, shape: [12], values: meta),
          .init(type: .float32, shape: [2], values: [scale, 0.0]),
        ],
        outputs: [.init(type: type, shape: [B, HQ, L, D])],
        template: [("T", .type(type)), ("D", .int(D))],
        grid: (256, qTiles, B * HQ),
        threadgroup: (256, 1, 1)
      )
    }

    func reference(_ launch: NativeKernelContractRow1704.Launch) -> NativeKernelContractRow1704.Expectation {
      let type = launch.inputs[0].type
      let q = launch.inputs[0].values
      let k = launch.inputs[1].values
      let v = launch.inputs[2].values
      let rel = launch.inputs[3].values
      let sinks = launch.inputs[4].values
      let meta = launch.inputs[5].values.map { Int($0) }
      let scale = launch.inputs[6].values[0]
      let qStart = meta[0], endPos = meta[1], slidingWindow = meta[2]
      let isRing = meta[3] != 0, ringCursor = meta[4], ringValid = meta[5]
      let B = meta[6], HQ = meta[7], HKV = meta[8], L = meta[9], S = meta[10], R = meta[11]
      let D = NativeKernelContractRow1704.templateInt(launch, "D")
      let group = HQ / HKV

      var kPositions = [Int](repeating: -1, count: S)
      for s in 0 ..< S {
        if isRing {
          let dist = (ringCursor - 1 - s + S) % S
          kPositions[s] = dist < ringValid ? (endPos - 1 - dist) : -1
        } else {
          kPositions[s] = endPos - S + s
        }
      }

      var want = [Double](repeating: 0, count: B * HQ * L * D), bound = want
      for b in 0 ..< B {
        for h in 0 ..< HQ {
          let hk = h / group
          for l in 0 ..< L {
            let qPos = qStart + l
            let blh = (b * L + l) * HQ + h
            let qBase = ((b * HQ + h) * L + l) * D
            var maxS = sinks[blh]
            var visKeys: [(Int, Double)] = []
            for s in 0 ..< S {
              let kp = kPositions[s]
              let dist = qPos - kp
              if kp >= 0 && dist >= 0 && (slidingWindow <= 0 || dist < slidingWindow) {
                let kBase = ((b * HKV + hk) * S + s) * D
                var dot = 0.0
                for d in 0 ..< D { dot += q[qBase + d] * k[kBase + d] }
                var sc = dot * scale
                if dist < R { sc += rel[blh * R + dist] }
                visKeys.append((s, sc))
                if sc.isNaN || maxS.isNaN { maxS = .nan } else if sc > maxS { maxS = sc }
              }
            }
            var denom = exp(sinks[blh] - maxS)
            var outAcc = [Double](repeating: 0.0, count: D)
            for (s, sc) in visKeys {
              let p = exp(sc - maxS)
              denom += p
              let vBase = ((b * HKV + hk) * S + s) * D
              for d in 0 ..< D { outAcc[d] += p * v[vBase + d] }
            }
            for d in 0 ..< D {
              let y = outAcc[d] / denom
              let oi = qBase + d
              want[oi] = y
              bound[oi] = abs(y) * (4 * type.unitRoundoff + NativeKernelContractRow1704.gamma(D + S + 16, .float32))
                + 8 * type.underflowHalfSpacing + 1e-4
            }
          }
        }
      }
      return .init(want: [want], bound: [bound])
    }

    var special = makeLaunch(
      type: .float32, B: 1, HQ: 2, HKV: 1, L: 8, S: 12, D: 64, R: 8,
      qStart: 4, endPos: 12, slidingWindow: 0, isRing: false, ringWriteCursor: 0, ringValidCount: 12)
    special.inputs[0].values[0] = .nan
    special.inputs[2].values[0] = .infinity

    let shapes: [NativeKernelContractRow1704.Case] = [
      (
        "global_causal_bf16_d128_l32",
        makeLaunch(
          type: .bfloat16, B: 1, HQ: 4, HKV: 2, L: 32, S: 48, D: 128, R: 32,
          qStart: 16, endPos: 48, slidingWindow: 0, isRing: false, ringWriteCursor: 0, ringValidCount: 48)
      ),
      (
        "swa_banded_f16_d64_l24",
        makeLaunch(
          type: .float16, B: 1, HQ: 4, HKV: 2, L: 24, S: 40, D: 64, R: 16,
          qStart: 16, endPos: 40, slidingWindow: 16, isRing: false, ringWriteCursor: 0, ringValidCount: 40)
      ),
      (
        "swa_wrapped_ring_bf16_d128_l12",
        makeLaunch(
          type: .bfloat16, B: 1, HQ: 4, HKV: 2, L: 12, S: 36, D: 128, R: 24,
          qStart: 88, endPos: 100, slidingWindow: 24, isRing: true, ringWriteCursor: 15, ringValidCount: 30)
      ),
    ].map { .init(label: $0.0, launch: $0.1, expectation: reference($0.1)) }

    // Gate 4 (FP32 accumulation): 128 equal-weight keys with V[0]=65504.0 and V[1..127]=250.0.
    // FP16 accumulation overflows to +Inf; BF16 rounds 65536+250 back to 65536 (miss >160x bound);
    // FP32 preserves (65504 + 127*250) / 128 = 759.80 within 1 ULP of FP16.
    let accS = 128, accD = 64
    var accV = [Double](repeating: 250.0, count: accS * accD)
    for d in 0 ..< accD { accV[d] = 65504.0 }
    let accLaunch = makeLaunch(
      type: .float16, B: 1, HQ: 1, HKV: 1, L: 1, S: accS, D: accD, R: 8,
      qStart: accS - 1, endPos: accS, slidingWindow: 0, isRing: false, ringWriteCursor: 0, ringValidCount: accS,
      qVals: [Double](repeating: 0.0, count: accD),
      kVals: [Double](repeating: 0.0, count: accS * accD),
      vVals: accV,
      relVals: [Double](repeating: 0.0, count: 8),
      sinkVals: [-20.0])
    let accExp = reference(accLaunch)
    func simulateAcc(_ simType: NativeKernelContractRow1704.Scalar) -> [[Double]] {
      var o = 0.0
      var l = exp(-20.0)
      for s in 0 ..< accS {
        let v0 = s == 0 ? 65504.0 : 250.0
        l = simType.round(l + 1.0)
        o = simType.round(o + v0)
      }
      let outVal = NativeKernelContractRow1704.Scalar.float16.round(o / l)
      return [[Double](repeating: outVal, count: accD)]
    }

    return .init(
      name: k8FlashBandedRegistration.name,
      registration: k8FlashBandedRegistration,
      plantedFor: nil,
      nonFinite: [.init(label: "f32 NaN Q / +Inf V", launch: special, expectation: reference(special))],
      repeatLaunch: makeLaunch(
        type: .bfloat16, B: 1, HQ: 4, HKV: 2, L: 16, S: 32, D: 128, R: 16,
        qStart: 16, endPos: 32, slidingWindow: 16, isRing: false, ringWriteCursor: 0, ringValidCount: 32),
      shapes: shapes,
      accumulation: .init(
        label: "f16 S=128 online softmax value sum 65504 + 127*250",
        launch: accLaunch,
        expectation: accExp,
        simulations: [("fp16 accumulator", simulateAcc(.float16)), ("bf16 accumulator", simulateAcc(.bfloat16))]),
      production: { launch in
        let type = launch.inputs[0].type
        let template: [(String, any KernelTemplateArg)] = launch.template.map { key, val in
          switch val {
          case .int(let v): (key, v)
          case .type(let t): (key, t.dtype)
          }
        }
        let out = k8FlashBandedKernel(
          launch.inputs.map(NativeKernelContractRow1704.mlxArray),
          template: template, grid: launch.grid, threadGroup: launch.threadgroup,
          outputShapes: launch.outputs.map(\.shape), outputDTypes: [type.dtype])
        return out.map { NativeKernelContractRow1704.doubles($0, type) }
      }
    )
  }
}

// MARK: - MLX.compile Fused Decode Graph Cache

/// Owns compiled fixed-shape elementwise/decode subgraphs for `InklingModel`, honoring
/// `EngineCompiledGraphCache` enablement and qualifying compiled output against the uncompiled
/// reference before caching.
final class Inkling2CompiledDecodeCache: @unchecked Sendable {
  private struct Key: Hashable {
    let tag: String
    let shapes: [[Int]]
    let dtypes: [String]
  }

  private let lock = NSLock()
  private var compiled: [Key: @Sendable ([MLXArray]) -> [MLXArray]] = [:]
  private var rejected: Set<Key> = []

  func run(
    tag: String,
    inputs: [MLXArray],
    rtol: Double = 1e-2,
    atol: Double = 1e-2,
    reference: @escaping @Sendable ([MLXArray]) -> [MLXArray]
  ) -> [MLXArray] {
    guard EngineCompiledGraphCache.shared.isEnabled,
      Device.defaultDevice().deviceType == .gpu,
      NativeInkling2Kernels.envFlagNotZero("ORVLET_INKLING2_COMPILED_DECODE")
    else {
      return reference(inputs)
    }

    let key = Key(tag: tag, shapes: inputs.map(\.shape), dtypes: inputs.map { String(describing: $0.dtype) })
    let existing: (@Sendable ([MLXArray]) -> [MLXArray])? = lock.withLock {
      if rejected.contains(key) { return nil }
      return compiled[key]
    }
    if let fn = existing {
      return fn(inputs)
    }
    if lock.withLock({ rejected.contains(key) }) {
      return reference(inputs)
    }

    // Qualify compiled function against reference on first encounter for this exact shape/dtype.
    let expected = reference(inputs)
    eval(expected)
    let fn = MLX.compile(shapeless: false, reference)
    let actual = fn(inputs)
    eval(actual)
    var ok = actual.count == expected.count
    if ok {
      for (lhs, rhs) in zip(actual, expected) {
        guard lhs.shape == rhs.shape, lhs.dtype == rhs.dtype else { ok = false; break }
        if !allClose(lhs.asType(.float32), rhs.asType(.float32), rtol: rtol, atol: atol, equalNaN: true).item(Bool.self) {
          ok = false
          break
        }
      }
    }
    lock.withLock {
      if ok {
        compiled[key] = fn
      } else {
        rejected.insert(key)
      }
    }
    return expected
  }

  func reset() {
    lock.withLock {
      compiled.removeAll()
      rejected.removeAll()
    }
  }
}
