// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// The 1024-point Walsh-Hadamard butterflies follow the stage order of MLX's `hadamard_n` kernel
// (ml-explore/mlx, MIT), the RMSNorm reductions follow MLX's `rms_single_row`/`rms_looped`
// partition, and the gated delta-rule recurrence is the mlx-swift-lm `gated_delta_step` kernel
// (ml-explore/mlx-swift-lm, MIT); see THIRD-PARTY-NOTICES.md. Modified by Orvlet: producers fused
// into the transform and the recurrence for the one-token decode of Prism Hadamard packs.

import Foundation
import MLX

/// Fused Metal kernels for the one-token decode step of a Prism Hadamard Qwen3.5 pack
/// (specs/orvlet-engine-prism-hadamard-qwen35.md, "Decode step"). Each kernel does in one launch
/// what the pinned decode does in a chain of launches, with the same float32 operations in the same
/// order where the chain's own kernels fix it (norm reductions, transform butterflies), so the
/// rotated activations they produce match the chain bit for bit; `NativePrismHadamardKernelTests`
/// checks each against its chain.
enum NativePrismHadamardKernels {
  /// The transform block every kernel here assumes (the reviewed pack's).
  static let block = 1024

  /// MLX's Sigmoid functor, the softplus MLX computes as `logaddexp(x, 0)` (with MLX's own log1p,
  /// from the JIT utilities every custom kernel includes), and the radix butterflies.
  /// Re-copied at the MLX v0.32.4 pin (2026-10-29): upstream #4461 made Sigmoid use
  /// `metal::precise::exp` so eager and compiled sigmoid agree; this copy follows.
  static let header = """
    METAL_FUNC float orvlet_sigmoid(float x) {
      auto y = 1 / (1 + metal::precise::exp(metal::abs(x)));
      return (x < 0) ? y : 1 - y;
    }

    METAL_FUNC float orvlet_softplus(float x) {
      if (metal::isnan(x)) { return metal::numeric_limits<float>::quiet_NaN(); }
      constexpr float inf = metal::numeric_limits<float>::infinity();
      float maxval = metal::max(x, 0.0f);
      float minval = metal::min(x, 0.0f);
      return (minval == -inf || maxval == inf) ? maxval : (maxval + log1p(metal::exp(minval - maxval)));
    }

    template <short R>
    METAL_FUNC void orvlet_radix(thread float* x) {
      constexpr short logR = __builtin_ctz(R);
      short h = 1;
      _Pragma("clang loop unroll(full)")
      for (short s = 0; s < logR; s++) {
        _Pragma("clang loop unroll(full)")
        for (short i = 0; i < R / 2; i++) {
          short k = i & (h - 1);
          short j = ((i - k) << 1) + k;
          float a = x[j];
          float b = x[j + h];
          x[j] = a + b;
          x[j + h] = a - b;
        }
        h <<= 1;
      }
    }

    // In-place 1024-point transform of `buf` in MLX's hadamard_n<float, 1024, 16, 4> order: two
    // radix-16 passes, then radix 4. Every thread of the threadgroup calls it (the barriers are
    // uniform); the first 64 threads do the butterflies. Unnormalized.
    METAL_FUNC void orvlet_wht1024(threadgroup float* buf, uint lid) {
      float x[16];
      const short i = short(lid);
      short h = 1;
      _Pragma("clang loop unroll(full)")
      for (short s = 0; s < 2; s++) {
        if (lid < 64) {
          short k = i & (h - 1);
          short j = ((i - k) << 4) + k;
          _Pragma("clang loop unroll(full)")
          for (short r = 0; r < 16; r++) { x[r] = buf[j + h * r]; }
          orvlet_radix<16>(x);
          _Pragma("clang loop unroll(full)")
          for (short r = 0; r < 16; r++) { buf[j + h * r] = x[r]; }
        }
        h <<= 4;
        threadgroup_barrier(mem_flags::mem_threadgroup);
      }
      if (lid < 64) {
        _Pragma("clang loop unroll(full)")
        for (short t = 0; t < 4; t++) {
          short index = i + t * 64;
          short k = index & (h - 1);
          short j = ((index - k) << 2) + k;
          _Pragma("clang loop unroll(full)")
          for (short r = 0; r < 4; r++) { x[r] = buf[j + h * r]; }
          orvlet_radix<4>(x);
          _Pragma("clang loop unroll(full)")
          for (short r = 0; r < 4; r++) { buf[j + h * r] = x[r]; }
        }
      }
      threadgroup_barrier(mem_flags::mem_threadgroup);
    }
    """

  static func floatLiteral(_ value: Float) -> String {
    "as_type<float>(0x\(String(value.bitPattern, radix: 16))u)"
  }

  // MARK: - Residual add, RMSNorm and rotation

  /// `xr = WHT(gamma ⊙ (v · rsqrt(mean(v²) + eps))) / 32` per 1024-block, with `v = x (+ res)`.
  /// One 1024-thread threadgroup per block; each reduces the whole row with MLX's `rms_looped`
  /// partition (4 reads per thread per 4096-element pass), so every block gets the chain's exact
  /// inverse norm. Optional outputs: the sum `v` (`hout`) and the unrotated normed row (`xn`).
  /// The output product follows the kernel MLX picks for the width: above 4096 the pinned MLX 0.32.3
  /// metallib's ahead-of-time compiled `rms_looped` rounds as `(gamma · inv) · v`, not in its source's
  /// `w · (x · inv)` order, while `rms_single_row` (4096 and below) still rounds as `w · (x · inv)`
  /// (both measured by `NativePrismHadamardKernelTests.rmsNormFormulaProbe` at 5120 and 128).
  struct NormRotate {
    let width: Int
    let add: Bool
    let normOut: Bool
    let eps: Float
    let kernel: MLXFast.MLXFastKernel

    init(width: Int, add: Bool, normOut: Bool, eps: Float) {
      precondition(width % NativePrismHadamardKernels.block == 0)
      self.width = width
      self.add = add
      self.normOut = normOut
      self.eps = eps
      let value = add ? "(static_cast<float>(x[e]) + static_cast<float>(res[e]))" : "static_cast<float>(x[e])"
      // MLX picks `rms_looped` above 4096 and `rms_single_row` up to it; their compiled kernels round
      // the output product in different orders (see the type comment).
      let product = width > 4096 ? "(w[e] * local_inv[0]) * v" : "w[e] * (v * local_inv[0])"
      let source = """
        const uint lid = thread_position_in_threadgroup.x;
        const uint blk = threadgroup_position_in_grid.y;
        const uint lane = thread_index_in_simdgroup;
        const uint sg = simdgroup_index_in_threadgroup;
        threadgroup float local_sums[32];
        threadgroup float local_inv[1];
        threadgroup float buf[1024];
        float acc = 0.0f;
        for (uint r = 0; r < uint(W); r += 4096) {
          if (r + lid * 4 + 4 <= uint(W)) {
            for (int i = 0; i < 4; i++) {
              const uint e = r + lid * 4 + i;
              const float v = \(value);
              acc += v * v;
            }
          } else {
            for (int i = 0; i < 4; i++) {
              const uint e = r + lid * 4 + i;
              if (e < uint(W)) {
                const float v = \(value);
                acc += v * v;
              }
            }
          }
        }
        acc = simd_sum(acc);
        if (sg == 0) { local_sums[lane] = 0; }
        threadgroup_barrier(mem_flags::mem_threadgroup);
        if (lane == 0) { local_sums[sg] = acc; }
        threadgroup_barrier(mem_flags::mem_threadgroup);
        if (sg == 0) {
          acc = simd_sum(local_sums[lane]);
          if (lane == 0) { local_inv[0] = metal::precise::rsqrt(acc / uint(W) + \(NativePrismHadamardKernels.floatLiteral(eps))); }
        }
        threadgroup_barrier(mem_flags::mem_threadgroup);
        {
          const uint e = blk * 1024 + lid;
          const float v = \(value);
        \(add ? "  hout[e] = v;" : "")
          const float nv = \(product);
        \(normOut ? "  xn[e] = nv;" : "")
          buf[lid] = nv;
        }
        threadgroup_barrier(mem_flags::mem_threadgroup);
        orvlet_wht1024(buf, lid);
        out[blk * 1024 + lid] = buf[lid] * 0.03125f;
        """
      kernel = MLXFast.metalKernel(
        name: "orvlet_prism_norm_wht_a\(add ? 1 : 0)_n\(normOut ? 1 : 0)_l\(width > 4096 ? 1 : 0)_e\(String(eps.bitPattern, radix: 16))",
        inputNames: add ? ["x", "res", "w"] : ["x", "w"],
        outputNames: ["out"] + (add ? ["hout"] : []) + (normOut ? ["xn"] : []),
        source: source, header: NativePrismHadamardKernels.header)
    }

    /// Returns `(rotated, sum or nil, normed or nil)`; all float32 `[1, 1, width]`.
    func callAsFunction(_ x: MLXArray, residual: MLXArray?, gamma: MLXArray) -> (MLXArray, MLXArray?, MLXArray?) {
      precondition((residual != nil) == add)
      let inputs: [MLXArray] = add ? [x, residual!, gamma] : [x, gamma]
      let count = 1 + (add ? 1 : 0) + (normOut ? 1 : 0)
      // The input dtype is part of the template so each dtype gets its own kernel name: MLX keys its
      // kernel library by name, and a name rebuilt for another dtype would release a pipeline that
      // an unretained command buffer may still use.
      let outputs = kernel(
        inputs, template: [("W", width), ("InT", x.dtype)], grid: (1024, width / 1024, 1), threadGroup: (1024, 1, 1),
        outputShapes: Array(repeating: [1, 1, width], count: count),
        outputDTypes: Array(repeating: DType.float32, count: count))
      return (outputs[0], add ? outputs[1] : nil, normOut ? outputs[count - 1] : nil)
    }
  }

  // MARK: - SwiGLU and rotation (MLP down projection input)

  /// `out = WHT(silu(gate) ⊙ up) / 32` per 1024-block. The down projection's signs live in the up
  /// rows (folded at load).
  struct SwiGLURotate {
    let width: Int
    let kernel: MLXFast.MLXFastKernel

    init(width: Int) {
      precondition(width % NativePrismHadamardKernels.block == 0)
      self.width = width
      kernel = MLXFast.metalKernel(
        name: "orvlet_prism_swiglu_wht", inputNames: ["gate", "up"], outputNames: ["out"],
        source: """
          const uint lid = thread_position_in_threadgroup.x;
          const uint blk = threadgroup_position_in_grid.y;
          threadgroup float buf[1024];
          {
            const uint e = blk * 1024 + lid;
            const float g = static_cast<float>(gate[GOFF + e]);
            const float u = static_cast<float>(up[UOFF + e]);
            buf[lid] = (g * orvlet_sigmoid(g)) * u;
          }
          threadgroup_barrier(mem_flags::mem_threadgroup);
          orvlet_wht1024(buf, lid);
          out[blk * 1024 + lid] = buf[lid] * 0.03125f;
          """, header: NativePrismHadamardKernels.header)
    }

    /// `gate` and `up` may be one array (the concatenated projection: gate at 0, up at `width`).
    func callAsFunction(gate: MLXArray, gateOffset: Int, up: MLXArray, upOffset: Int) -> MLXArray {
      kernel([gate, up], template: [("GOFF", gateOffset), ("UOFF", upOffset)], grid: (1024, width / 1024, 1),
        threadGroup: (1024, 1, 1), outputShapes: [[1, 1, width]], outputDTypes: [.float32])[0]
    }
  }

  // MARK: - Attention output gate and rotation (o_proj input)

  /// `out = WHT((o ⊙ sigmoid(gate)) ⊙ s) / 32` per 1024-block: `o` is the attention output
  /// (`[1, heads, 1, headDim]`, head-major), `gate` the second half of each head's q_proj row.
  struct GateRotate {
    let heads: Int
    let headDim: Int
    let kernel: MLXFast.MLXFastKernel

    init(heads: Int, headDim: Int) {
      precondition((heads * headDim) % NativePrismHadamardKernels.block == 0)
      self.heads = heads
      self.headDim = headDim
      kernel = MLXFast.metalKernel(
        name: "orvlet_prism_gate_wht", inputNames: ["o", "q", "signs"], outputNames: ["out"],
        source: """
          const uint lid = thread_position_in_threadgroup.x;
          const uint blk = threadgroup_position_in_grid.y;
          threadgroup float buf[1024];
          {
            const uint e = blk * 1024 + lid;
            const uint head = e / D;
            const float gate = static_cast<float>(q[head * 2 * D + D + (e % D)]);
            buf[lid] = (static_cast<float>(o[e]) * orvlet_sigmoid(gate)) * signs[e];
          }
          threadgroup_barrier(mem_flags::mem_threadgroup);
          orvlet_wht1024(buf, lid);
          out[blk * 1024 + lid] = buf[lid] * 0.03125f;
          """, header: NativePrismHadamardKernels.header)
    }

    /// `q` is the q_proj output (`[.., heads · 2 · headDim]`, query then gate per head).
    func callAsFunction(_ o: MLXArray, q: MLXArray, signs: MLXArray) -> MLXArray {
      let width = heads * headDim
      return kernel([o, q, signs], template: [("D", headDim)], grid: (1024, width / 1024, 1),
        threadGroup: (1024, 1, 1), outputShapes: [[1, 1, width]], outputDTypes: [.float32])[0]
    }
  }

  // MARK: - Gated RMSNorm and rotation (GDN out_proj input)

  /// `out = WHT((silu(z) ⊙ (w ⊙ (y · rsqrt(mean_head(y²) + eps)))) ⊙ s) / 32` per 1024-block: the
  /// per-head norm of `Qwen3NextRMSNormGated` (one simdgroup per 128-wide head, MLX's
  /// `rms_single_row` partition), its float32 SwiGLU gate and the out_proj signs.
  struct GatedNormRotate {
    let heads: Int
    let headDim: Int
    let eps: Float
    let kernel: MLXFast.MLXFastKernel

    init(heads: Int, headDim: Int, eps: Float) {
      precondition(headDim == 128 && (heads * headDim) % NativePrismHadamardKernels.block == 0)
      self.heads = heads
      self.headDim = headDim
      self.eps = eps
      kernel = MLXFast.metalKernel(
        name: "orvlet_prism_gated_norm_wht_e\(String(eps.bitPattern, radix: 16))",
        inputNames: ["y", "z", "w", "signs"], outputNames: ["out"],
        source: """
          const uint lid = thread_position_in_threadgroup.x;
          const uint blk = threadgroup_position_in_grid.y;
          const uint lane = thread_index_in_simdgroup;
          const uint sg = simdgroup_index_in_threadgroup;
          threadgroup float buf[1024];
          if (lid < 256) {
            // Simdgroup sg normalizes head blk * 8 + sg; lane owns its 4 consecutive values.
            const uint base = blk * 1024 + sg * 128 + lane * 4;
            float v[4];
            float acc = 0.0f;
            for (int i = 0; i < 4; i++) {
              v[i] = static_cast<float>(y[base + i]);
              acc += v[i] * v[i];
            }
            acc = simd_sum(acc);
            const float inv = metal::precise::rsqrt(acc / 128u + \(NativePrismHadamardKernels.floatLiteral(eps)));
            for (int i = 0; i < 4; i++) {
              const uint e = base + i;
              const float n = w[lane * 4 + i] * (v[i] * inv);
              const float g = static_cast<float>(z[ZOFF + e]);
              buf[sg * 128 + lane * 4 + i] = ((g * orvlet_sigmoid(g)) * n) * signs[e];
            }
          }
          threadgroup_barrier(mem_flags::mem_threadgroup);
          orvlet_wht1024(buf, lid);
          out[blk * 1024 + lid] = buf[lid] * 0.03125f;
          """, header: NativePrismHadamardKernels.header)
    }

    /// `z` starts at element `zOffset` of its array (the qkv|z projection output).
    func callAsFunction(_ y: MLXArray, z: MLXArray, zOffset: Int, weight: MLXArray, signs: MLXArray) -> MLXArray {
      let width = heads * headDim
      return kernel([y, z, weight, signs], template: [("ZOFF", zOffset)], grid: (1024, width / 1024, 1),
        threadGroup: (1024, 1, 1), outputShapes: [[1, 1, width]], outputDTypes: [.float32])[0]
    }
  }

  // MARK: - Gated DeltaNet step

  /// One launch for everything between the input projections and the gated norm of a GDN layer:
  /// the 4-tap causal convolution over the conv state and the new qkv row (MLX's depthwise conv1d
  /// accumulation), SiLU, the per-head q/k RMSNorm and their scales, `beta = sigmoid(b)` and
  /// `g = exp(-exp(A_log) · softplus(a + dt_bias))`, the gated delta-rule update of the recurrent
  /// state (the mlx-swift-lm core sequential kernel's accumulation order), and the conv-state shift.
  ///
  /// Grid: one threadgroup per (value head, `ROWS` value rows); each simdgroup owns one value row and
  /// each lane 4 key dims. The first simdgroups compute the threadgroup's key head's q and k once
  /// into threadgroup memory.
  struct GatedDeltaStep {
    let keyHeads: Int
    let valueHeads: Int
    let keyDim: Int
    let valueDim: Int
    let kernelSize: Int
    let rows: Int
    let kernel: MLXFast.MLXFastKernel

    init(keyHeads: Int, valueHeads: Int, keyDim: Int, valueDim: Int, kernelSize: Int, rows: Int = 4,
      queryScale: Float, keyScale: Float) {
      precondition(keyDim == 128 && rows >= 3 && rows <= 32 && valueDim % rows == 0 && valueHeads % keyHeads == 0
        && kernelSize >= 2)
      self.keyHeads = keyHeads
      self.valueHeads = valueHeads
      self.keyDim = keyDim
      self.valueDim = valueDim
      self.kernelSize = kernelSize
      self.rows = rows
      let q = NativePrismHadamardKernels.floatLiteral(queryScale)
      let k = NativePrismHadamardKernels.floatLiteral(keyScale)
      let eps = NativePrismHadamardKernels.floatLiteral(1e-6)
      kernel = MLXFast.metalKernel(
        name: "orvlet_prism_gdn_step_r\(rows)",
        inputNames: ["qkv", "conv_state", "conv_w", "a", "b", "a_log", "dt_bias", "state_in"],
        outputNames: ["y", "state_out", "conv_out"],
        source: """
          // qkv [C]; conv_state [KS-1, C]; conv_w [C, KS]; a, b [Hv]; state [Hv, Dv, Dk].
          constexpr int C = 2 * Hk * Dk + Hv * Dv;
          const uint lane = thread_index_in_simdgroup;
          const uint sg = simdgroup_index_in_threadgroup;
          const uint hv = threadgroup_position_in_grid.z;
          const uint dv = threadgroup_position_in_grid.y * ROWS + sg;
          const uint hk = hv / (Hv / Hk);
          threadgroup float qk[2 * Dk];
          threadgroup float gates[2];

          // The causal convolution of one channel, as MLX's depthwise_conv_1d: float accumulation
          // over the taps in order, the oldest state row first and the new row last.
          #define ORVLET_CONV(channel, out_value) { \\
            float acc_ = 0.0; \\
            for (int t = 0; t < KS - 1; ++t) { acc_ += static_cast<float>(conv_state[t * C + (channel)]) * conv_w[(channel) * KS + t]; } \\
            acc_ += static_cast<float>(qkv[(channel)]) * conv_w[(channel) * KS + KS - 1]; \\
            out_value = acc_; }

          if (sg < 2) {
            // Simdgroup 0: this key head's queries; 1: its keys. SiLU, then RMSNorm with MLX's
            // rms_single_row partition (lane owns 4 consecutive dims), then the scale.
            const uint channel0 = sg * Hk * Dk + hk * Dk + lane * 4;
            float v[4];
            float acc = 0.0f;
            for (int i = 0; i < 4; i++) {
              float c;
              ORVLET_CONV(channel0 + i, c);
              v[i] = c * orvlet_sigmoid(c);
              acc += v[i] * v[i];
            }
            acc = simd_sum(acc);
            const float inv = metal::precise::rsqrt(acc / uint(Dk) + \(eps));
            const float scale = sg == 0 ? \(q) : \(k);
            for (int i = 0; i < 4; i++) { qk[sg * Dk + lane * 4 + i] = scale * (v[i] * inv); }
          } else if (sg == 2 && lane == 0) {
            const float bv = static_cast<float>(b[hv]);
            gates[0] = orvlet_sigmoid(bv);
            const float av = static_cast<float>(a[hv]) + static_cast<float>(dt_bias[hv]);
            gates[1] = metal::precise::exp(-metal::precise::exp(static_cast<float>(a_log[hv])) * orvlet_softplus(av));
          }
          threadgroup_barrier(mem_flags::mem_threadgroup);

          // This simdgroup's value channel.
          float vval;
          ORVLET_CONV(2 * Hk * Dk + hv * Dv + dv, vval);
          vval = vval * orvlet_sigmoid(vval);

          // The conv-state shift: rows move up one, the new qkv row enters last. Value channels by
          // their own simdgroup; q/k channels by the first row group of the key head's first value head.
          if (lane == 0) {
            const uint ch = 2 * Hk * Dk + hv * Dv + dv;
            for (int t = 0; t < KS - 2; ++t) { conv_out[t * C + ch] = conv_state[(t + 1) * C + ch]; }
            conv_out[(KS - 2) * C + ch] = qkv[ch];
          }
          if (hv % (Hv / Hk) == 0 && threadgroup_position_in_grid.y == 0 && sg < 2) {
            for (int i = 0; i < 4; i++) {
              const uint ch = sg * Hk * Dk + hk * Dk + lane * 4 + i;
              for (int t = 0; t < KS - 2; ++t) { conv_out[t * C + ch] = conv_state[(t + 1) * C + ch]; }
              conv_out[(KS - 2) * C + ch] = qkv[ch];
            }
          }

          // The recurrence for value row dv of head hv (mlx-swift-lm gated_delta_step, T = 1).
          constexpr int n_per_t = Dk / 32;
          const float g = gates[1];
          const float beta = gates[0];
          auto i_state = state_in + (hv * Dv + dv) * Dk;
          auto o_state = state_out + (hv * Dv + dv) * Dk;
          float state[n_per_t];
          for (int i = 0; i < n_per_t; ++i) { state[i] = static_cast<float>(i_state[n_per_t * lane + i]); }
          float kv_mem = 0.0f;
          // These decode geometries dispatch to MLX core's gated_delta_seq.
          for (int i = 0; i < n_per_t; ++i) {
            const uint s_idx = n_per_t * lane + i;
            state[i] = state[i] * g;
            kv_mem += state[i] * qk[Dk + s_idx];
          }
          kv_mem = simd_sum(kv_mem);
          const float delta = (vval - kv_mem) * beta;
          float out = 0.0f;
          for (int i = 0; i < n_per_t; ++i) {
            const uint s_idx = n_per_t * lane + i;
            state[i] = state[i] + qk[Dk + s_idx] * delta;
            out += state[i] * qk[s_idx];
          }
          out = simd_sum(out);
          if (lane == 0) { y[hv * Dv + dv] = out; }
          for (int i = 0; i < n_per_t; ++i) { o_state[n_per_t * lane + i] = state[i]; }
          #undef ORVLET_CONV
          """, header: NativePrismHadamardKernels.header)
    }

    /// `qkv` `[.., ≥C]` (its first C channels: the qkv|z projection output may be passed whole),
    /// `convState` `[1, KS-1, C]`, `convWeight` `[C, KS, 1]`, `a`/`b` `[.., Hv]`,
    /// `state` `[1, Hv, Dv, Dk]` float32. Returns `(y [1,1,Hv,Dv], state, convState)`.
    func callAsFunction(qkv: MLXArray, convState: MLXArray, convWeight: MLXArray, a: MLXArray, b: MLXArray,
      aLog: MLXArray, dtBias: MLXArray, state: MLXArray) -> (MLXArray, MLXArray, MLXArray) {
      let channels = 2 * keyHeads * keyDim + valueHeads * valueDim
      let outputs = kernel(
        [qkv, convState, convWeight, a, b, aLog, dtBias, state],
        template: [("Hk", keyHeads), ("Hv", valueHeads), ("Dk", keyDim), ("Dv", valueDim), ("KS", kernelSize),
          ("ROWS", rows)],
        grid: (32, valueDim, valueHeads), threadGroup: (32, rows, 1),
        outputShapes: [[1, 1, valueHeads, valueDim], state.shape, [1, kernelSize - 1, channels]],
        outputDTypes: [.float32, .float32, .float32])
      return (outputs[0], outputs[1], outputs[2])
    }
  }
}
