// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import MLXLMCommon
import MLXNN

/// Row 2252 (specs/orvlet-engine-gdn-interleaved-prefill-row-2252.md): a Gated DeltaNet prefill
/// step that interleaves four independent recurrences per lane.
///
/// The pinned single-recurrence kernel (`gated_delta_step` in mlx-swift-lm) gives each lane one
/// `(batch, head, value-dim)` state chain and walks the `T` steps in strict program order: every
/// step waits on the previous step's Kahan accumulator, two `simd_sum` reductions and the state
/// update, so the lane's arithmetic pipeline stalls between dependent operations. This kernel keeps
/// four independent chains (`n = 4 * z + r`) in each lane and interleaves their per-step work, so
/// one chain's pending results are covered by the other chains' instructions. Each chain executes
/// exactly the operations of the original kernel in the same order — the Kahan block keeps the
/// original `#pragma clang fp reassociate(off) contract(off)` region, each reduction happens in the
/// same per-chain sequence, and the state update keeps the original expression forms — so the
/// output state is bitwise equal to the single-recurrence kernel's.
///
/// Admission is strict: no padding mask (callers with a mask keep the pinned path), `Dk` a multiple
/// of 32, `Hv` a multiple of `Hk`, `B * Hv` a multiple of four, `Dv` a multiple of four, a
/// multi-token (prefill) step, and float16/bfloat16 inputs. Anything else falls back to the pinned
/// `gatedDeltaUpdate`.
enum NativeGDNInterleavedPrefill {
  /// Independent recurrences each lane interleaves (row 2252).
  static let recurrencesPerLane = 4

  private static let kernel = MLXFast.metalKernel(
    name: "orvlet_gdn_interleaved_prefill_v1",
    inputNames: ["q", "k", "v", "g", "beta", "state_in", "T"],
    outputNames: ["y", "state_out"],
    source: """
      auto dk_idx = thread_position_in_threadgroup.x;
      auto dv_idx = thread_position_in_grid.y;
      auto zg = thread_position_in_grid.z;
      constexpr int n_per_t = Dk / 32;

      // Base offsets of the four independent (batch, head) chains this lane interleaves.
      int q_ofs[4], k_ofs[4], v_ofs[4], y_ofs[4], g_ofs[4], s_ofs[4];
      for (int r = 0; r < 4; ++r) {
        int n = 4 * int(zg) + r;
        int b_idx = n / Hv;
        int hv_idx = n % Hv;
        int hk_idx = hv_idx / (Hv / Hk);
        q_ofs[r] = (b_idx * T * Hk + hk_idx) * Dk;
        k_ofs[r] = q_ofs[r];
        v_ofs[r] = (b_idx * T * Hv + hv_idx) * Dv;
        y_ofs[r] = v_ofs[r];
        g_ofs[r] = b_idx * T * Hv + hv_idx;
        s_ofs[r] = (n * Dv + dv_idx) * Dk;
      }

      float state[4][n_per_t];
      for (int r = 0; r < 4; ++r) {
        for (int i = 0; i < n_per_t; ++i) {
          state[r][i] = static_cast<float>(state_in[s_ofs[r] + n_per_t * dk_idx + i]);
        }
      }

      for (int t = 0; t < T; ++t) {
        float kv[4] = {0.0f, 0.0f, 0.0f, 0.0f};
        {
          // Preserve Kahan summation under Metal's default fast math, exactly as the
          // single-recurrence kernel does; the four chains stay independent inside the region.
          #pragma clang fp reassociate(off)
          #pragma clang fp contract(off)
          float comp[4] = {0.0f, 0.0f, 0.0f, 0.0f};
          int q_step[4], k_step[4];
          for (int r = 0; r < 4; ++r) {
            q_step[r] = q_ofs[r] + t * Hk * Dk;
            k_step[r] = q_step[r];
          }
          for (int i = 0; i < n_per_t; ++i) {
            auto s_idx = n_per_t * dk_idx + i;
            for (int r = 0; r < 4; ++r) {
              state[r][i] = state[r][i] * g[g_ofs[r] + t * Hv];
              auto product = state[r][i] * k[k_step[r] + s_idx];
              auto corrected = product - comp[r];
              auto next_sum = kv[r] + corrected;
              comp[r] = (next_sum - kv[r]) - corrected;
              kv[r] = next_sum;
            }
          }
        }
        float delta[4];
        for (int r = 0; r < 4; ++r) {
          kv[r] = simd_sum(kv[r]);
          delta[r] = (v[v_ofs[r] + t * Hv * Dv + dv_idx] - kv[r]) * beta[g_ofs[r] + t * Hv];
        }

        float out[4] = {0.0f, 0.0f, 0.0f, 0.0f};
        for (int r = 0; r < 4; ++r) {
          auto base = q_ofs[r] + t * Hk * Dk;
          for (int i = 0; i < n_per_t; ++i) {
            auto s_idx = n_per_t * dk_idx + i;
            state[r][i] = state[r][i] + k[base + s_idx] * delta[r];
            out[r] += state[r][i] * q[base + s_idx];
          }
        }
        for (int r = 0; r < 4; ++r) {
          out[r] = simd_sum(out[r]);
          if (thread_index_in_simdgroup == 0) {
            y[y_ofs[r] + t * Hv * Dv + dv_idx] = static_cast<InT>(out[r]);
          }
        }
      }

      for (int r = 0; r < 4; ++r) {
        for (int i = 0; i < n_per_t; ++i) {
          state_out[s_ofs[r] + n_per_t * dk_idx + i] = static_cast<float>(state[r][i]);
        }
      }
    """)

  /// Whether one interleaved launch can serve this step with the original kernel's semantics.
  static func admits(q: MLXArray, k: MLXArray, v: MLXArray, state: MLXArray?, tokens: Int) -> Bool {
    guard tokens > 1, q.ndim == 4, k.ndim == 4, v.ndim == 4,
      q.shape == k.shape, q.dim(1) == tokens, v.dim(1) == tokens, q.dim(0) == v.dim(0),
      [.float16, .bfloat16].contains(q.dtype), v.dtype == q.dtype,
      q.dim(3) > 0, q.dim(3).isMultiple(of: 32),
      q.dim(2) > 0, v.dim(2).isMultiple(of: q.dim(2)),
      v.dim(3) > 0, v.dim(3).isMultiple(of: 4),
      q.dim(0) * v.dim(2) >= recurrencesPerLane,
      (q.dim(0) * v.dim(2)).isMultiple(of: recurrencesPerLane)
    else { return false }
    if let state {
      guard state.ndim == 4, state.shape == [q.dim(0), v.dim(2), v.dim(3), q.dim(3)],
        state.dtype == .float32 else { return false }
    }
    return true
  }

  /// The interleaved prefill step, or nil when the pinned `gatedDeltaUpdate` must serve this input.
  /// `state == nil` starts from a zero state exactly as the pinned entry does; the returned state
  /// is float32 and the output tensor carries the input dtype.
  static func gatedDeltaUpdate(q: MLXArray, k: MLXArray, v: MLXArray, a: MLXArray, b: MLXArray,
    aLog: MLXArray, dtBias: MLXArray, state: MLXArray?) -> (MLXArray, MLXArray)?
  {
    let tokens = q.dim(1)
    guard admits(q: q, k: k, v: v, state: state, tokens: tokens) else { return nil }
    // The same elementwise chains as the pinned entry (its compiled g builder was verified
    // bitwise against this unfused chain on the real decode/prefill shapes).
    let beta = sigmoid(b).asType(.float32)
    let g = exp(-exp(aLog.asType(.float32)) * softplus(a + dtBias))
    guard g.ndim == 3, g.dim(0) == q.dim(0), g.dim(1) == tokens, g.dim(2) == v.dim(2),
      beta.shape == g.shape else { return nil }
    let initial = state ?? MLXArray.zeros([q.dim(0), v.dim(2), v.dim(3), q.dim(3)], dtype: .float32)
    let stateIn = initial.dtype == .float32 ? initial : initial.asType(.float32)
    let template: [(String, any KernelTemplateArg)] = [
      ("InT", q.dtype), ("StT", DType.float32), ("Dk", q.dim(3)), ("Dv", v.dim(3)),
      ("Hk", q.dim(2)), ("Hv", v.dim(2)),
    ]
    let outputs = kernel([q, k, v, g, beta, stateIn, MLXArray(tokens)],
      template: template,
      grid: (32, v.dim(3), q.dim(0) * v.dim(2) / recurrencesPerLane),
      threadGroup: (32, 4, 1),
      outputShapes: [[q.dim(0), tokens, v.dim(2), v.dim(3)], stateIn.shape],
      outputDTypes: [q.dtype, .float32])
    return (outputs[0], outputs[1])
  }
}
