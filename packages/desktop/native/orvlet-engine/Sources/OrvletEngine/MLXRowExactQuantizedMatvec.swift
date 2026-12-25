// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// The Metal helper functions in `header` (pack factors, `load_vector`, `qdot`) are copied verbatim,
// renamed only, from MLX `mlx/backend/metal/kernels/quantized.h` (Copyright (c) 2023-2024 Apple Inc.,
// MIT License; see THIRD-PARTY-NOTICES), so each row's arithmetic is exactly MLX's `qmv_fast`.
// Re-copied at the MLX v0.32.4 pin (2026-10-29 owner-approved bump): upstream now accumulates the
// input-vector sum in the float accumulation type (`U(x[i])` casts) for bits 2-6, which is a bit
// change against the previous copy; `qdot` is unchanged for bits 2-8.

import Foundation
import MLX
import MLXLLM
import MLXVLM
import MLXLMCommon
import MLXNN

/// Row-exact batched quantized matrix-vector product for the MLX decode batch
/// (specs/orvlet-engine-mlx-continuous-batching-v153-row-678.md, "Shared projection kernel").
///
/// The pinned MLX multiplies a batch of 2-12 rows with its one-row `qmv` kernel once per row (the
/// engine's parity patch keeps MLX's `qmv_wide` off because it rounds differently), so a 4-row decode
/// step reads every weight four times. This kernel runs MLX's `qmv_fast` per-thread arithmetic for
/// up to eight rows in one dispatch: each threadgroup loads a weight block once and accumulates every
/// row with the same operations in the same order as the one-row kernel, so each row's result is
/// bit-for-bit what the one-row kernel returns. A load-time probe checks that equality on the loaded
/// model's own weights before the kernel is used.
enum MLXRowExactQuantizedMatvec {
  /// Prompt preparation retains the unmodified target's matrix arithmetic at every width.
  @TaskLocal static var isPrefill = false
  /// When true during a single-request unpadded prompt prefill forward where only the last token's
  /// logits are consumed, `lm_head` trims full 64-row `qmm_t` tiles before the final tile so the
  /// last token's logits remain bit-identical while skipping redundant vocabulary projection rows.
  @TaskLocal static var trimOutputHeadPrefill = false

  /// `ORVLET_ENGINE_BATCH_ROW_KERNEL=0` keeps MLX's per-row kernel (measurement and troubleshooting).
  static var enabled: Bool { ProcessInfo.processInfo.environment["ORVLET_ENGINE_BATCH_ROW_KERNEL"] != "0" }
  static let maximumRows = 8
  static let explicitTileOverride: Bool = {
    let parts = (ProcessInfo.processInfo.environment["ORVLET_ENGINE_BATCH_ROW_KERNEL_TILE"] ?? "").split(separator: "x").compactMap { Int($0) }
    return parts.count == 2 && [1, 2, 4].contains(parts[0]) && (1...8).contains(parts[1])
  }()
  /// Output rows per simdgroup and simdgroups per threadgroup. Neither changes any row's arithmetic
  /// (each output row is one lane-strided accumulation and one `simd_sum`), only the grid.
  /// `ORVLET_ENGINE_BATCH_ROW_KERNEL_TILE=<rows>x<simdgroups>` overrides them for measurement.
  /// Without an override the tile is this chip's row in `ChipTuning` (row 2843), so a chip that measures
  /// a different default does not need a code change; the per-shape autotuner (row 2764) refines it per model.
  static let tile: (rows: Int, simdgroups: Int) = {
    let parts = (ProcessInfo.processInfo.environment["ORVLET_ENGINE_BATCH_ROW_KERNEL_TILE"] ?? "").split(separator: "x").compactMap { Int($0) }
    if parts.count == 2, [1, 2, 4].contains(parts[0]), (1...8).contains(parts[1]) { return (parts[0], parts[1]) }
    let tuning = ChipTuning.current
    return (tuning.decodeTileRows, tuning.decodeTileSimdgroups)
  }()

  /// One tuned launch geometry per kernel shape (row 2764, `KernelShapeAutotuner`). A shape without
  /// an entry uses `tile`, the default variant.
  struct ShapeKey: Hashable, Sendable {
    let n: Int, k: Int, groupSize: Int, bits: Int, rows: Int, dtype: DType
    var text: String { "\(n)x\(k)/g\(groupSize)/b\(bits)/r\(rows)/\(dtype)" }
  }
  nonisolated(unsafe) private static var tileOverrides: [ShapeKey: (rows: Int, simdgroups: Int)] = [:]
  nonisolated(unsafe) private static var hasTileOverrides = false
  private static let tileLock = NSLock()

  static func tile(for key: ShapeKey) -> (rows: Int, simdgroups: Int) {
    if hasTileOverrides, let chosen = tileLock.withLock({ tileOverrides[key] }) {
      return chosen
    }
    if !explicitTileOverride {
      if key.rows > 4 {
        // Row 2972: single-pass TILE_M = 5...8 keeps register pressure inside Apple GPU's
        // high-occupancy tier by halving output rows per simdgroup (RPS = 2 -> 40 float regs/thread).
        if key.n >= 32768 && key.n % 16 == 0 { return (2, 8) }
        if key.n % 8 == 0 { return (2, 4) }
        if key.n % 4 == 0 { return (2, 2) }
      }
      if key.n >= 32768 && key.n % 16 == 0 { return (4, 4) }
      if key.n >= 4096 && key.n % 8 == 0 { return (4, 2) }
    }
    return tile
  }

  static func setTile(_ chosen: (rows: Int, simdgroups: Int)?, for key: ShapeKey) {
    tileLock.withLock {
      tileOverrides[key] = chosen
      hasTileOverrides = !tileOverrides.isEmpty
    }
  }

  static func clearTileOverrides() {
    tileLock.withLock { tileOverrides = [:]; hasTileOverrides = false }
  }

  /// The variant space: output rows per simdgroup 1/2/4 times 1/2/4/8 simdgroups (threadgroup of 32 to
  /// 256 threads). Candidate zero is the default tile. A variant is legal only when its tile divides
  /// the output width. No variant changes any row's arithmetic, so every one must match bit for bit.
  static func tileVariants(n: Int, rows: Int = 2) -> [(rows: Int, simdgroups: Int)] {
    let rowChoices = rows > 4 ? [2, 4] : [1, 2, 4]
    let seed: (rows: Int, simdgroups: Int) = rows > 4
      ? (n >= 32768 && n % 16 == 0 ? (2, 8) : (n % 8 == 0 ? (2, 4) : tile))
      : tile
    var all: [(rows: Int, simdgroups: Int)] = [seed]
    for r in rowChoices {
      for g in [1, 2, 4, 8] where n % (r * g) == 0 && !(r == seed.rows && g == seed.simdgroups) { all.append((r, g)) }
    }
    return all
  }

  static func tileID(_ t: (rows: Int, simdgroups: Int)) -> String { "\(t.rows)x\(t.simdgroups)" }

  /// Picks and installs the tile for one shape by timing every legal variant on the layer's own
  /// weights (or the cache). Returns the chosen tile.
  @discardableResult
  static func autotune(_ layer: MLXRowExactQuantizedLinear, rows: Int, with tuner: KernelShapeAutotuner) -> (rows: Int, simdgroups: Int) {
    let (n, k) = layer.shape
    let key = ShapeKey(n: n, k: k, groupSize: layer.groupSize, bits: layer.bits, rows: rows, dtype: layer.scales.dtype)
    let variants = tileVariants(n: n, rows: rows)
    guard let biases = layer.biases else { return tile }
    let x = (MLXRandom.normal([rows, k], key: MLXRandom.key(UInt64(2764 + rows))) * 0.5).asType(layer.scales.dtype)
    let dims = MLXArray([Int32(k), Int32(n)])
    let ids = variants.map(tileID)
    let (tileM, lastM, nTiles) = rowTile(for: rows)
    let lastZ = (tileM == lastM) ? 0 : (nTiles - 1)
    let chosenID = tuner.select(op: "orvlet_row_exact_qmv", quant: "b\(layer.bits)g\(layer.groupSize)", shape: key.text, variants: ids) { id in
      let t = variants[ids.firstIndex(of: id) ?? 0]
      return kernel([x, layer.weight, layer.scales, biases, dims],
        template: [
          ("T", x.dtype), ("GS", layer.groupSize), ("BITS", layer.bits),
          ("TILE_M", tileM), ("LAST_M", lastM), ("LAST_Z", lastZ),
          ("RPS", t.rows), ("NSG", t.simdgroups)
        ],
        grid: (32, t.simdgroups * (n / (t.rows * t.simdgroups)), nTiles), threadGroup: (32, t.simdgroups, 1),
        outputShapes: [[rows, n]], outputDTypes: [x.dtype])[0]
    }
    let chosen = variants[ids.firstIndex(of: chosenID) ?? 0]
    setTile(chosen, for: key)
    return chosen
  }

  static let header = #"""
template <int bits, int wsize = 8>
inline constexpr short orvlet_rx_pack_factor() {
  return (bits == 3 || bits == 5) ? 8 : (bits == 6 ? 4 : wsize / bits);
}

template <int bits, int wsize = 8>
inline constexpr short orvlet_rx_bytes_per_pack() {
  constexpr int power_of_2_bits = (bits & (bits - 1)) == 0;
  return power_of_2_bits ? (wsize / 8) : (bits == 5 ? 5 : 3);
}

template <typename T, typename U, int values_per_thread, int bits>
inline U orvlet_rx_load_vector(const device T* x, thread U* x_thread) {
  static_assert(
      bits == 2 || bits == 3 || bits == 4 || bits == 5 || bits == 6 ||
          bits == 8,
      "Template undefined for bits not in {2, 3, 4, 5, 6, 8}");

  U sum = 0;

  if (bits == 2) {
    for (int i = 0; i < values_per_thread; i += 4) {
      sum += U(x[i]) + U(x[i + 1]) + U(x[i + 2]) + U(x[i + 3]);
      x_thread[i] = x[i];
      x_thread[i + 1] = x[i + 1] / 4.0f;
      x_thread[i + 2] = x[i + 2] / 16.0f;
      x_thread[i + 3] = x[i + 3] / 64.0f;
    }
  }

  else if (bits == 3) {
    for (int i = 0; i < values_per_thread; i += 8) {
      sum += U(x[i]) + U(x[i + 1]) + U(x[i + 2]) + U(x[i + 3]) + U(x[i + 4]) +
          U(x[i + 5]) + U(x[i + 6]) + U(x[i + 7]);
      x_thread[i] = x[i];
      x_thread[i + 1] = x[i + 1] / 8.0f;
      x_thread[i + 2] = x[i + 2] / 64.0f;
      x_thread[i + 3] = x[i + 3] / 2.0f;
      x_thread[i + 4] = x[i + 4] / 16.0f;
      x_thread[i + 5] = x[i + 5] / 128.0f;
      x_thread[i + 6] = x[i + 6] / 4.0f;
      x_thread[i + 7] = x[i + 7] / 32.0f;
    }
  }

  else if (bits == 4) {
    for (int i = 0; i < values_per_thread; i += 4) {
      sum += U(x[i]) + U(x[i + 1]) + U(x[i + 2]) + U(x[i + 3]);
      x_thread[i] = x[i];
      x_thread[i + 1] = x[i + 1] / 16.0f;
      x_thread[i + 2] = x[i + 2] / 256.0f;
      x_thread[i + 3] = x[i + 3] / 4096.0f;
    }
  }

  else if (bits == 5) {
    for (int i = 0; i < values_per_thread; i += 8) {
      sum += U(x[i]) + U(x[i + 1]) + U(x[i + 2]) + U(x[i + 3]) + U(x[i + 4]) +
          U(x[i + 5]) + U(x[i + 6]) + U(x[i + 7]);
      x_thread[i] = x[i];
      x_thread[i + 1] = x[i + 1] / 32.0f;
      x_thread[i + 2] = x[i + 2] / 4.0f;
      x_thread[i + 3] = x[i + 3] / 128.0f;
      x_thread[i + 4] = x[i + 4] / 16.0f;
      x_thread[i + 5] = x[i + 5] / 2.0f;
      x_thread[i + 6] = x[i + 6] / 64.0f;
      x_thread[i + 7] = x[i + 7] / 8.0f;
    }
  }

  else if (bits == 6) {
    for (int i = 0; i < values_per_thread; i += 4) {
      sum += U(x[i]) + U(x[i + 1]) + U(x[i + 2]) + U(x[i + 3]);
      x_thread[i] = x[i];
      x_thread[i + 1] = x[i + 1] / 64.0f;
      x_thread[i + 2] = x[i + 2] / 16.0f;
      x_thread[i + 3] = x[i + 3] / 4.0f;
    }
  }

  else if (bits == 8) {
    for (int i = 0; i < values_per_thread; i++) {
      sum += x[i];
      x_thread[i] = x[i];
    }
  }

  return sum;
}

template <typename U, int values_per_thread, int bits>
inline U orvlet_rx_qdot(
    const thread uint8_t* w,
    const thread U* x_thread,
    U scale,
    U bias,
    U sum) {
  static_assert(
      bits == 2 || bits == 3 || bits == 4 || bits == 5 || bits == 6 ||
          bits == 8,
      "Template undefined for bits not in {2, 3, 4, 5, 6, 8}");

  U accum = 0;

  if (bits == 2) {
    for (int i = 0; i < (values_per_thread / 4); i++) {
      accum +=
          (x_thread[4 * i] * (w[i] & 0x03) +
           x_thread[4 * i + 1] * (w[i] & 0x0c) +
           x_thread[4 * i + 2] * (w[i] & 0x30) +
           x_thread[4 * i + 3] * (w[i] & 0xc0));
    }
  }

  else if (bits == 3) {
    for (int i = 0; i < (values_per_thread / 8); i++) {
      x_thread += 8 * i;
      w += 3 * i;

      accum += (w[0] & 0x07) * x_thread[0];
      accum += (w[0] & 0x38) * x_thread[1];
      accum += (w[0] & 0xc0) * x_thread[2];
      accum += (w[1] & 0x01) * (x_thread[2] * 256.0f);

      accum += (w[1] & 0x0e) * x_thread[3];
      accum += (w[1] & 0x70) * x_thread[4];
      accum += (w[1] & 0x80) * x_thread[5];
      accum += (w[2] & 0x03) * (x_thread[5] * 256.0f);

      accum += (w[2] & 0x1c) * x_thread[6];
      accum += (w[2] & 0xe0) * x_thread[7];
    }
  }

  else if (bits == 4) {
    const thread uint16_t* ws = (const thread uint16_t*)w;
    for (int i = 0; i < (values_per_thread / 4); i++) {
      accum +=
          (x_thread[4 * i] * (ws[i] & 0x000f) +
           x_thread[4 * i + 1] * (ws[i] & 0x00f0) +
           x_thread[4 * i + 2] * (ws[i] & 0x0f00) +
           x_thread[4 * i + 3] * (ws[i] & 0xf000));
    }
  }

  else if (bits == 5) {
    for (int i = 0; i < (values_per_thread / 8); i++) {
      x_thread += 8 * i;
      w += 5 * i;

      accum += (w[0] & 0x1f) * x_thread[0];
      accum += (w[0] & 0xe0) * x_thread[1];
      accum += (w[1] & 0x3) * (x_thread[1] * 256.0f);
      accum += (w[1] & 0x7c) * x_thread[2];
      accum += (w[1] & 0x80) * x_thread[3];
      accum += (w[2] & 0xf) * (x_thread[3] * 256.0f);
      accum += (w[2] & 0xf0) * x_thread[4];
      accum += (w[3] & 0x1) * (x_thread[4] * 256.0f);
      accum += (w[3] & 0x3e) * x_thread[5];
      accum += (w[3] & 0xc0) * x_thread[6];
      accum += (w[4] & 0x7) * (x_thread[6] * 256.0f);
      accum += (w[4] & 0xf8) * x_thread[7];
    }
  }

  else if (bits == 6) {
    for (int i = 0; i < (values_per_thread / 4); i++) {
      x_thread += 4 * i;
      w += 3 * i;

      accum += (w[0] & 0x3f) * x_thread[0];

      accum += (w[0] & 0xc0) * x_thread[1];
      accum += (w[1] & 0x0f) * (x_thread[1] * 256.0f);

      accum += (w[1] & 0xf0) * x_thread[2];
      accum += (w[2] & 0x03) * (x_thread[2] * 256.0f);

      accum += (w[2] & 0xfc) * x_thread[3];
    }
  }

  else if (bits == 8) {
    for (int i = 0; i < values_per_thread; i++) {
      accum += x_thread[i] * w[i];
    }
  }

  return scale * accum + sum * bias;
}

// Orvlet: for 4 and 8 bits each masked weight value is converted once per output row and k block,
// and every input row then forms qdot's products and sums, in qdot's order, over those same exact
// values (an integer below 2^16 converts to float exactly), so the result is qdot's.
template <int values_per_thread, int bits>
inline void orvlet_rx_weight_values(const thread uint8_t* w, thread float* wv) {
  if (bits == 4) {
    const thread uint16_t* ws = (const thread uint16_t*)w;
    for (int i = 0; i < (values_per_thread / 4); i++) {
      wv[4 * i] = (ws[i] & 0x000f);
      wv[4 * i + 1] = (ws[i] & 0x00f0);
      wv[4 * i + 2] = (ws[i] & 0x0f00);
      wv[4 * i + 3] = (ws[i] & 0xf000);
    }
  } else {
    for (int i = 0; i < values_per_thread; i++) {
      wv[i] = w[i];
    }
  }
}

template <int values_per_thread, int bits>
inline float orvlet_rx_qdot_values(
    const thread float* wv,
    const thread float* x_thread,
    float scale,
    float bias,
    float sum) {
  float accum = 0;
  if (bits == 4) {
    for (int i = 0; i < (values_per_thread / 4); i++) {
      accum +=
          (x_thread[4 * i] * wv[4 * i] +
           x_thread[4 * i + 1] * wv[4 * i + 1] +
           x_thread[4 * i + 2] * wv[4 * i + 2] +
           x_thread[4 * i + 3] * wv[4 * i + 3]);
    }
  } else {
    for (int i = 0; i < values_per_thread; i++) {
      accum += x_thread[i] * wv[i];
    }
  }
  return scale * accum + sum * bias;
}
"""#

  static let source = #"""
  constexpr int group_size = GS;
  constexpr int bits = BITS;
  constexpr int SIMD_SIZE = 32;
  constexpr int packs_per_thread = bits == 2 ? 1 : 2;
  constexpr int num_simdgroups = NSG;
  constexpr int results_per_simdgroup = RPS;
  constexpr int pack_factor = orvlet_rx_pack_factor<bits, 32>();
  constexpr int bytes_per_pack = orvlet_rx_bytes_per_pack<bits, 32>();
  constexpr int values_per_thread = pack_factor * packs_per_thread;
  constexpr int block_size = values_per_thread * SIMD_SIZE;
  constexpr int scale_step_per_thread = group_size / values_per_thread;
  constexpr int thread_bytes = packs_per_thread * bytes_per_pack;
  constexpr int thread_words = (thread_bytes + 3) / 4;
  typedef float U;

  const int in_vec_size = dims[0];
  const int out_vec_size = dims[1];
  const uint simd_gid = simdgroup_index_in_threadgroup;
  const uint simd_lid = thread_index_in_simdgroup;
  const int m_base = int(threadgroup_position_in_grid.z) * TILE_M;

  const device uint8_t* ws = (const device uint8_t*)w;
  thread U x_thread[values_per_thread];
  thread U result[TILE_M][results_per_simdgroup];
  #pragma clang loop unroll(full)
  for (int m = 0; m < TILE_M; m++) {
    #pragma clang loop unroll(full)
    for (int row = 0; row < results_per_simdgroup; row++) {
      result[m][row] = 0;
    }
  }

  const int in_vec_size_w = in_vec_size * bytes_per_pack / pack_factor;
  const int in_vec_size_g = in_vec_size / group_size;
  const int out_row = threadgroup_position_in_grid.y * (num_simdgroups * results_per_simdgroup) +
      simd_gid * results_per_simdgroup;

  ws += out_row * in_vec_size_w + simd_lid * packs_per_thread * bytes_per_pack;
  const device T* sc = scales + out_row * in_vec_size_g + simd_lid / scale_step_per_thread;
  const device T* bi = biases + out_row * in_vec_size_g + simd_lid / scale_step_per_thread;
  const device T* xp = x + m_base * in_vec_size + simd_lid * values_per_thread;

  for (int k = 0; k < in_vec_size; k += block_size) {
    // This thread's packed weights, scale and bias of each of its output rows, read once and
    // reused for every input row in this threadgroup's row tile.
    thread uint32_t wreg[results_per_simdgroup][thread_words];
    thread U s[results_per_simdgroup];
    thread U b[results_per_simdgroup];
    #pragma clang loop unroll(full)
    for (int row = 0; row < results_per_simdgroup; row++) {
      const device uint8_t* wl = ws + row * in_vec_size_w;
      if (bytes_per_pack == 4) {
        #pragma clang loop unroll(full)
        for (int i = 0; i < thread_words; i++) {
          wreg[row][i] = ((const device uint32_t*)wl)[i];
        }
      } else {
        thread uint8_t* dst = (thread uint8_t*)wreg[row];
        #pragma clang loop unroll(full)
        for (int i = 0; i < thread_bytes; i++) {
          dst[i] = wl[i];
        }
      }
      s[row] = sc[row * in_vec_size_g];
      b[row] = bi[row * in_vec_size_g];
    }
    const int valid_m = (TILE_M == LAST_M || int(threadgroup_position_in_grid.z) < LAST_Z) ? TILE_M : LAST_M;
    #pragma clang loop unroll(full)
    for (int m = 0; m < TILE_M; m++) {
      if (TILE_M == LAST_M || m < valid_m) {
        U sum = orvlet_rx_load_vector<T, U, values_per_thread, bits>(xp + m * in_vec_size, x_thread);
        #pragma clang loop unroll(full)
        for (int row = 0; row < results_per_simdgroup; row++) {
          result[m][row] += orvlet_rx_qdot<U, values_per_thread, bits>(
              (const thread uint8_t*)wreg[row], x_thread, s[row], b[row], sum);
        }
      }
    }
    ws += block_size * bytes_per_pack / pack_factor;
    sc += block_size / group_size;
    bi += block_size / group_size;
    xp += block_size;
  }

  const int valid_m = (TILE_M == LAST_M || int(threadgroup_position_in_grid.z) < LAST_Z) ? TILE_M : LAST_M;
  #pragma clang loop unroll(full)
  for (int m = 0; m < TILE_M; m++) {
    if (TILE_M == LAST_M || m < valid_m) {
      #pragma clang loop unroll(full)
      for (int row = 0; row < results_per_simdgroup; row++) {
        U total = simd_sum(result[m][row]);
        if (simd_lid == 0) {
          y[(m_base + m) * out_vec_size + out_row + row] = static_cast<T>(total);
        }
      }
    }
  }
"""#

  private static let lock = NSLock()
  nonisolated(unsafe) private static var cachedKernel: MLXFast.MLXFastKernel?

  static var kernel: MLXFast.MLXFastKernel {
    lock.withLock {
      if let cachedKernel { return cachedKernel }
      let made = MLXFast.metalKernel(name: "orvlet_row_exact_qmv", inputNames: ["x", "w", "scales", "biases", "dims"],
        outputNames: ["y"], source: source, header: header, ensureRowContiguous: true)
      cachedKernel = made
      return made
    }
  }

  /// MLX's `qmv_fast` alignment: the product takes the fast one-row kernel only for these shapes.
  static func supports(inputWidth k: Int, outputWidth n: Int, groupSize: Int, bits: Int) -> Bool {
    guard [2, 3, 4, 5, 6, 8].contains(bits), [32, 64, 128].contains(groupSize), n > 0, n % 8 == 0,
      n % (tile.rows * tile.simdgroups) == 0 else { return false }
    let packFactor = (bits == 3 || bits == 5) ? 8 : (bits == 6 ? 4 : 32 / bits)
    let alignment = packFactor * (bits == 2 ? 1 : 2) * 32
    return k > 0 && k % alignment == 0 && k % groupSize == 0
  }

  /// Per-threadgroup input-row tile (row 2972): keeps all `1...maximumRows` (up to 8) rows in a
  /// single weight-streaming pass (`nTiles = 1`, `grid.z = 1`) so `B = 5...8` reads quantized
  /// weights once per step instead of twice. Register pressure stays within the occupancy tier
  /// because `rows > 4` pairs with register-lean `RPS = 2` tiles.
  static func rowTile(for rows: Int) -> (tileM: Int, lastM: Int, nTiles: Int) {
    let tileM = min(max(rows, 1), maximumRows)
    let nTiles = (rows + tileM - 1) / tileM
    let lastM = rows - (nTiles - 1) * tileM
    return (tileM, lastM, nTiles)
  }

  /// `x` holds `rows` contiguous rows of `k` values; the result has `rows` rows of `n` values.
  /// `dims` holds the input and output widths as two int32 values (made once per layer).
  static func apply(_ x: MLXArray, rows: Int, weight: MLXArray, scales: MLXArray, biases: MLXArray,
    groupSize: Int, bits: Int, n: Int, dims: MLXArray) -> MLXArray {
    let k = x.dim(-1)
    let chosen = tile(for: ShapeKey(n: n, k: k, groupSize: groupSize, bits: bits, rows: rows, dtype: x.dtype))
    let (tileM, lastM, nTiles) = rowTile(for: rows)
    let lastZ = (tileM == lastM) ? 0 : (nTiles - 1)
    var outShape = x.shape
    outShape[outShape.count - 1] = n
    return kernel([x, weight, scales, biases, dims],
      template: [
        ("T", x.dtype), ("GS", groupSize), ("BITS", bits),
        ("TILE_M", tileM), ("LAST_M", lastM), ("LAST_Z", lastZ),
        ("RPS", chosen.rows), ("NSG", chosen.simdgroups)
      ],
      grid: (32, chosen.simdgroups * (n / (chosen.rows * chosen.simdgroups)), nTiles),
      threadGroup: (32, chosen.simdgroups, 1),
      outputShapes: [outShape], outputDTypes: [x.dtype])[0]
  }
}

/// A `QuantizedLinear` that multiplies 2-8 rows with the row-exact kernel and leaves every other
/// shape (one row, prompt chunks, unsupported layouts) to MLX. It shares the original layer's arrays.
final class MLXRowExactQuantizedLinear: QuantizedLinear {
  private let rowExactShape: Bool
  private let isOutputHead: Bool
  /// The kernel's width argument, made once so a decode step creates no new host array. Boxed so
  /// MLXNN's reflection does not take it for a model parameter.
  private final class Dims { let value: MLXArray; init(_ value: MLXArray) { self.value = value } }
  private let rowExactDims: Dims
  /// Widest row count this layer's kernel handles. A plain batched load keeps the decode-step
  /// ceiling; an MTP load widens it to cover several streams' verify blocks and chunks wider runs.
  private let rowExactMaximumRows: Int

  /// The widest row count this layer's kernel handles (diagnostics and widen-in-place, row 2166).
  var maximumRows: Int { rowExactMaximumRows }

  init(_ other: QuantizedLinear, maximumRows: Int = MLXRowExactQuantizedMatvec.maximumRows, isOutputHead: Bool = false) {
    let (n, k) = other.shape
    rowExactDims = Dims(MLXArray([Int32(k), Int32(n)]))
    rowExactMaximumRows = max(2, maximumRows)
    self.isOutputHead = isOutputHead
    rowExactShape = other.mode == .affine && other.globalScale == nil && other.biases != nil
      && MLXRowExactQuantizedMatvec.supports(inputWidth: k, outputWidth: n, groupSize: other.groupSize, bits: other.bits)
    super.init(weight: other.weight, bias: other.bias, scales: other.scales, biases: other.biases,
      groupSize: other.groupSize, bits: other.bits, mode: other.mode, globalScale: other.globalScale)
    freeze()
  }

  /// Widens an already-installed layer (row 2166): a load may install the kernel for its verify
  /// blocks before a wide tree round asks for more rows. Shares the same arrays and re-probes the
  /// wider arithmetic on them.
  init(widening other: MLXRowExactQuantizedLinear, maximumRows: Int, isOutputHead: Bool? = nil) {
    let (n, k) = other.shape
    rowExactDims = Dims(MLXArray([Int32(k), Int32(n)]))
    rowExactMaximumRows = max(2, maximumRows)
    self.isOutputHead = isOutputHead ?? other.isOutputHead
    rowExactShape = other.mode == .affine && other.globalScale == nil && other.biases != nil
      && MLXRowExactQuantizedMatvec.supports(inputWidth: k, outputWidth: n, groupSize: other.groupSize, bits: other.bits)
    super.init(weight: other.weight, bias: other.bias, scales: other.scales, biases: other.biases,
      groupSize: other.groupSize, bits: other.bits, mode: other.mode, globalScale: other.globalScale)
    freeze()
  }

  /// Rows this layer multiplies with the row-exact kernel for input `x`, or nil for MLX's own path.
  /// More than the kernel's register block is split into several dispatches of at most
  /// `maximumRows`; each chunk still uses the one-row arithmetic, so a wide verify (several
  /// streams × their verified tokens) keeps every row bit-identical to a narrow one.
  func rowExactRows(_ x: MLXArray) -> Int? {
    guard !MLXRowExactQuantizedMatvec.isPrefill, Device.defaultDevice().deviceType == .gpu,
      rowExactShape, x.ndim >= 2, x.dtype == scales.dtype,
      x.dtype == .float16 || x.dtype == .bfloat16 || x.dtype == .float32 else { return nil }
    let rows = x.size / max(1, x.dim(-1))
    // A long prompt keeps MLX's own matmul so prefill is one dispatch and its arithmetic is
    // unchanged.
    return (2...rowExactMaximumRows).contains(rows) ? rows : nil
  }

  override func callAsFunction(_ x: MLXArray) -> MLXArray {
    if isOutputHead, MLXRowExactQuantizedMatvec.trimOutputHeadPrefill,
      x.ndim == 3, x.dim(0) == 1, x.dim(1) >= 97, mode == .affine, [4, 6, 8].contains(bits) {
      let start = ((x.dim(1) - 33) / 64) * 64
      if start > 0 {
        return super.callAsFunction(x[0..., start..., 0...])
      }
    }
    guard let rows = rowExactRows(x), let biases else { return super.callAsFunction(x) }
    let n = shape.0
    var result: MLXArray
    if rows <= MLXRowExactQuantizedMatvec.maximumRows {
      result = MLXRowExactQuantizedMatvec.apply(x, rows: rows, weight: weight, scales: scales, biases: biases,
        groupSize: groupSize, bits: bits, n: n, dims: rowExactDims.value)
    } else {
      let k = x.dim(-1)
      let flat = x.reshaped(rows, k)
      let width = MLXRowExactQuantizedMatvec.maximumRows
      var chunks: [MLXArray] = []
      chunks.reserveCapacity((rows + width - 1) / width)
      var start = 0
      while start < rows {
        let count = min(width, rows - start)
        if count == 1 {
          chunks.append(super.callAsFunction(flat[start..<(start + 1)]))
        } else {
          chunks.append(MLXRowExactQuantizedMatvec.apply(flat[start..<(start + count)], rows: count,
            weight: weight, scales: scales, biases: biases, groupSize: groupSize, bits: bits, n: n,
            dims: rowExactDims.value))
        }
        start += count
      }
      result = concatenated(chunks, axis: 0).reshaped(x.shape.dropLast() + [n])
    }
    if let bias { result = result + bias }
    return result
  }
}

extension MLXRowExactQuantizedMatvec {
  struct InstallReceipt: Sendable, Equatable {
    let layers: Int
    let probedShapes: Int
    /// Quantized linear layers the kernel cannot take over. An exact wide block must have zero:
    /// one MLX multi-row projection left in the model reintroduces the row-batch rounding the
    /// kernel exists to remove (row 2166).
    var unsupported: Int = 0
  }

  /// Replaces the model's eligible `QuantizedLinear` layers after probing, on the loaded weights, that
  /// the kernel returns bit-for-bit MLX's one-row results for every row count up to `rows`. Returns
  /// nil (nothing replaced) when any probe differs or no layer is eligible. `requireAll` also returns
  /// nil when any quantized projection is outside the kernel, the condition a wide verify needs.
  /// `unfusePreparedGDN`: when true (batched `requestedSlots > 1` loads, row 2972), replaces the
  /// underlying GDN input projections (`in_proj_{qkv,z,b,a}`) instead of leaving them on `prepare()`'s
  /// plain fused `QuantizedLinear` (which would otherwise run 1-row `qmv` `B` times per step);
  /// `Module.update` invalidates `fusedInputProjection` with zero weight copy. Solo speculative loads
  /// keep the default `false` so single-slot fused GDN preparation stays intact.
  /// A layer a previous install already took over is widened in place from the same arrays.
  static func install(on model: any LanguageModel, rows: Int,
    maximumRows: Int = MLXRowExactQuantizedMatvec.maximumRows,
    requireAll: Bool = false, unfusePreparedGDN: Bool = false,
    autotuner: KernelShapeAutotuner? = KernelShapeAutotuner.fromEnvironment()) throws -> InstallReceipt? {
    // The VLM target owns its prepared projection and positional arithmetic.
    guard !(model is MLXVLM.Qwen35), enabled, rows >= 2 else { return nil }
    let widest = min(rows, maximumRows)
    var replacements: [(String, Module)] = []
    var probed: [String: Bool] = [:]
    var distinctShapeLayers: [(key: String, candidate: MLXRowExactQuantizedLinear, baseline: QuantizedLinear)] = []
    var unsupported = 0
    var first: MLXRowExactQuantizedLinear?
    let preparedSources = unfusePreparedGDN ? Set<String>() : NativeGDNRecurrentReplay.preparedProjectionSources(model)
    for (path, module) in model.leafModules().flattened().sorted(by: { $0.0 < $1.0 }) {
      // These are storage views of one prepared physical projection, not independent forwards.
      // Keep fusion intact; wide all-projection qualification must decline this layout.
      if preparedSources.contains(path) { unsupported += 1; continue }
      let isHead = path == "lm_head" || path.hasSuffix(".lm_head")
      let baseline: QuantizedLinear
      let candidate: MLXRowExactQuantizedLinear
      if let installed = module as? MLXRowExactQuantizedLinear {
        baseline = installed
        candidate = MLXRowExactQuantizedLinear(widening: installed,
          maximumRows: max(installed.maximumRows, maximumRows), isOutputHead: isHead)
      } else if let layer = module as? QuantizedLinear, type(of: layer) == QuantizedLinear.self {
        baseline = layer
        candidate = MLXRowExactQuantizedLinear(layer, maximumRows: maximumRows, isOutputHead: isHead)
      } else {
        // A quantized projection with its own forward (streamed or adapted weights): it cannot be
        // taken over, so an exact wide block must not run on this model.
        if module is QuantizedLinear { unsupported += 1 }
        continue
      }
      let (n, k) = baseline.shape
      guard candidate.rowExactRows(MLXArray.zeros([2, k], dtype: baseline.scales.dtype)) != nil else {
        unsupported += 1
        continue
      }
      let key = "\(n)x\(k)/\(baseline.groupSize)/\(baseline.bits)/\(baseline.scales.dtype)"
      if probed[key] == nil {
        probed[key] = probe(candidate, original: baseline, rows: widest)
        distinctShapeLayers.append((key: key, candidate: candidate, baseline: baseline))
      }
      guard probed[key] == true else { return nil }
      if first == nil { first = candidate }
      replacements.append((path, candidate))
    }
    guard !replacements.isEmpty else { return nil }
    if requireAll, unsupported > 0 { return nil }
    // Row 2764 / 2972: the production tuner by default (on wherever the engine has a state folder);
    // an explicit nil installs the default tile without searching. When `widest > 4`, tune both
    // the wide single-pass regime (`5...widest`) and the narrow regime (`2...4`) separately so
    // `B = 8` selects its register-lean tile without penalizing `B = 2...4`.
    if let tuner = autotuner {
      var seen = Set<ShapeKey>()
      for (_, layer, _) in distinctShapeLayers {
        let key = ShapeKey(n: layer.shape.0, k: layer.shape.1, groupSize: layer.groupSize, bits: layer.bits, rows: widest, dtype: layer.scales.dtype)
        if seen.insert(key).inserted {
          let chosen = autotune(layer, rows: widest, with: tuner)
          let wideFloor = widest > 4 ? 5 : 2
          if wideFloor < widest {
            for count in wideFloor..<widest {
              let subKey = ShapeKey(n: layer.shape.0, k: layer.shape.1, groupSize: layer.groupSize, bits: layer.bits, rows: count, dtype: layer.scales.dtype)
              setTile(chosen, for: subKey)
            }
          }
          if widest > 4 {
            let narrowChosen = autotune(layer, rows: 4, with: tuner)
            for count in 2..<4 {
              let subKey = ShapeKey(n: layer.shape.0, k: layer.shape.1, groupSize: layer.groupSize, bits: layer.bits, rows: count, dtype: layer.scales.dtype)
              setTile(narrowChosen, for: subKey)
            }
          }
        }
      }
    }
    // Every distinct shape and row count up to the slots compiles and matches at load time so
    // staggered arrival transitions (2, 3, 4, ... rows) never stall on Metal compilation mid-run.
    for (_, candidate, baseline) in distinctShapeLayers {
      for count in 2..<widest where !probe(candidate, original: baseline, rows: count) { return nil }
    }
    try EngineOQQuantizer.replaceModules(in: model, replacements)
    model.invalidateCompiledTraces()
    let receipt = InstallReceipt(layers: replacements.count, probedShapes: probed.count, unsupported: unsupported)
    // Record the probed width, not the layer ceiling: a later request may ask for more rows than
    // this install verified on the weights.
    if unsupported == 0 { recordQualification(on: model, maximumRows: widest) }
    return receipt
  }

  private final class Qualification {
    weak var model: AnyObject?
    let maximumRows: Int
    init(model: AnyObject, maximumRows: Int) {
      self.model = model
      self.maximumRows = maximumRows
    }
  }

  nonisolated(unsafe) private static var qualifications: [ObjectIdentifier: Qualification] = [:]
  private static let qualificationLock = NSLock()

  /// The row width this model's projections were probed at by an install in this process, or 0.
  /// The tree iterator asks before re-probing on every request (row 2166).
  static func qualifiedMaximumRows(on model: any LanguageModel) -> Int {
    let identity = ObjectIdentifier(model as AnyObject)
    return qualificationLock.withLock {
      guard let entry = qualifications[identity], entry.model === model as AnyObject else { return 0 }
      return entry.maximumRows
    }
  }

  private static func recordQualification(on model: any LanguageModel, maximumRows: Int) {
    guard maximumRows > 0 else { return }
    let identity = ObjectIdentifier(model as AnyObject)
    qualificationLock.withLock {
      qualifications[identity] = Qualification(model: model as AnyObject, maximumRows: maximumRows)
    }
  }

  /// Compares the kernel's `rows`-row product with MLX's one-row product of each row.
  static func probe(_ candidate: MLXRowExactQuantizedLinear, original: QuantizedLinear, rows: Int) -> Bool {
    let (_, k) = original.shape
    let key = MLXRandom.key(UInt64(1120 + rows))
    let x = (MLXRandom.normal([rows, k], key: key) * 0.5).asType(original.scales.dtype)
    let batched = candidate(x)
    let singles = (0..<rows).map { index in
      quantizedMM(x[index..<(index + 1)], original.weight, scales: original.scales, biases: original.biases,
        transpose: true, groupSize: original.groupSize, bits: original.bits, mode: original.mode)
    }
    let reference = concatenated(singles, axis: 0)
    let equal = MLX.all(batched .== reference).item(Bool.self) && batched.shape == reference.shape
    return equal
  }
}
