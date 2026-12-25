// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Shared Apple Silicon MLX Swift hot-path decode acceleration primitives usable across all
// OrvletEngine MoE and hybrid model families (`specs/orvlet-engine-inkling-family.md`,
// `specs/orvlet-engine-hy4-flash.md`, `specs/orvlet-engine-emerging-engines.md`):
// 1. `NativeHotPathLHSIndexCache`: pre-cached constant `uint32` `lhsIndices` for unsorted
//    `gatherQuantizedMM` / `gatherMM` decode & speculative verify calls (eliminates 80-180 GPU
//    `arange` launches per token across MoE models).
// 2. `NativeFP32NormWeightCache`: shadow FP32 `RMSNorm.weight` cache outside MLX `Module`
//    reflection (eliminates silent GPU BF16->FP32 weight casts in MLX `fast.cpp` on FP32 inputs).
// 3. `NativeHotPathTopKRouter` (`orvlet_hotpath_route_topk_v1`): 1-simdgroup fused sigmoid/softmax
//    + correction bias + deterministic lowest-index top-K + optional normalization & route_scale.
// 4. `NativeHotPathCausalShortConv` (`orvlet_hotpath_sconv4_v1`): zero-concat two-pointer
//    `(state, x)` 4-tap depthwise causal short convolution emitting `(out, window)` with optional
//    fused FP32 residual addition and configurable output dtype.
// 5. `NativeHotPathWeightedMoESum` (`orvlet_hotpath_weighted_moe_sum_v1`): single-launch FP32
//    weighted MoE expert reduction `[ROWS, K, D] x [ROWS, K] -> [ROWS, D]`.
// 6. `NativeCompiledDecodeStage`: leak-free per-layer/per-stage `MLX.compile(..., shapeless: false)`
//    cache bounded to decode/verify widths (`L <= 16`) with automatic C++ `CompileCache` eviction
//    on `clear()` / model unload.

import Foundation
import MLX
import MLXNN

// MARK: - Lock-Free Environment Flags

enum NativeDecodeHotPathFlags {
  @inline(__always)
  static func envFlagNotZero(_ name: UnsafePointer<CChar>) -> Bool {
    guard let ptr = getenv(name) else { return true }
    return !(ptr[0] == 0x30 && ptr[1] == 0)
  }

  @inline(__always)
  static var gpuAvailable: Bool {
    Device.defaultDevice().deviceType == .gpu
  }

  @inline(__always)
  static var routeTopKEnabled: Bool {
    gpuAvailable && envFlagNotZero("ORVLET_HOTPATH_ROUTE_TOPK")
  }

  @inline(__always)
  static var shortConvEnabled: Bool {
    gpuAvailable && envFlagNotZero("ORVLET_HOTPATH_SHORT_CONV")
  }

  @inline(__always)
  static var weightedMoESumEnabled: Bool {
    gpuAvailable && envFlagNotZero("ORVLET_HOTPATH_WEIGHTED_MOE_SUM")
  }

  @inline(__always)
  static var mhcSinkhornEnabled: Bool {
    gpuAvailable && envFlagNotZero("ORVLET_HOTPATH_MHC_SINKHORN")
  }

  @inline(__always)
  static var compiledDecodeStagesEnabled: Bool {
    gpuAvailable
      && EngineCompiledGraphCache.shared.isEnabled
      && envFlagNotZero("ORVLET_COMPILED_DECODE_STAGES")
  }
}

// MARK: - 1. Pre-Cached Constant `lhsIndices` for Unsorted `gatherQuantizedMM` / `gatherMM`

/// Caches host-built materialized `.uint32` `lhsIndices` tensors for unsorted `gatherQuantizedMM` /
/// `gatherMM` decode and speculative verify steps (`totalBatchRows <= 32`), preventing MLX's
/// `indices_or_default` from launching a GPU `arange` + broadcast kernel on every expert matmul.
enum NativeHotPathLHSIndexCache {
  private struct Key: Hashable {
    let batchDims: [Int]
    let rhsDims: [Int]
  }

  private final class Storage: @unchecked Sendable {
    let lock = NSLock()
    var map: [Key: MLXArray] = [:]
  }

  private static let storage = Storage()
  private static let maxCachedEntries = 128

  /// Returns a materialized `.uint32` `lhsIndices` matching MLX's default `gather_qmm` LHS indexing
  /// (`arange(prod(batchDims))` reshaped to `batchDims` and broadcast against `rhsDims`), or `nil`
  /// for large prefill shapes where sorting / default indexing is preferred.
  static func indices(lhsBatchDims: [Int], rhsDims: [Int]) -> MLXArray? {
    let batchCount = lhsBatchDims.reduce(1, *)
    let rhsCount = rhsDims.reduce(1, *)
    guard batchCount > 0, batchCount <= 32, rhsCount > 0, rhsCount <= 512 else { return nil }
    guard let broadcastShape = broadcastShapes(lhsBatchDims, rhsDims) else { return nil }

    let key = Key(batchDims: lhsBatchDims, rhsDims: rhsDims)
    return storage.lock.withLock {
      if let hit = storage.map[key] {
        return hit
      }
      if storage.map.count >= maxCachedEntries {
        storage.map.removeAll(keepingCapacity: true)
      }
      // Build exact broadcast values on host once so `MLX.compile` traces treat it as a constant.
      let total = broadcastShape.reduce(1, *)
      var values = [UInt32](repeating: 0, count: total)
      let padCount = broadcastShape.count - lhsBatchDims.count
      let paddedBatch = Array(repeating: 1, count: padCount) + lhsBatchDims
      var batchStrides = [Int](repeating: 1, count: paddedBatch.count)
      for i in stride(from: paddedBatch.count - 2, through: 0, by: -1) {
        batchStrides[i] = batchStrides[i + 1] * paddedBatch[i + 1]
      }
      var outStrides = [Int](repeating: 1, count: broadcastShape.count)
      for i in stride(from: broadcastShape.count - 2, through: 0, by: -1) {
        outStrides[i] = outStrides[i + 1] * broadcastShape[i + 1]
      }
      for flat in 0 ..< total {
        var rem = flat
        var srcIdx = 0
        for dim in 0 ..< broadcastShape.count {
          let coord = rem / outStrides[dim]
          rem %= outStrides[dim]
          if paddedBatch[dim] > 1 {
            srcIdx += coord * batchStrides[dim]
          }
        }
        values[flat] = UInt32(srcIdx)
      }
      let arr = MLXArray(values, broadcastShape)
      eval(arr)
      storage.map[key] = arr
      return arr
    }
  }

  private static func broadcastShapes(_ a: [Int], _ b: [Int]) -> [Int]? {
    let n = max(a.count, b.count)
    var out = [Int](repeating: 1, count: n)
    for i in 0 ..< n {
      let da = i < (n - a.count) ? 1 : a[i - (n - a.count)]
      let db = i < (n - b.count) ? 1 : b[i - (n - b.count)]
      if da == db {
        out[i] = da
      } else if da == 1 {
        out[i] = db
      } else if db == 1 {
        out[i] = da
      } else {
        return nil
      }
    }
    return out
  }
}

// MARK: - 2. Shadow FP32 `RMSNorm` Weight Cache

/// Holds a materialized FP32 copy of an `RMSNorm` module's weight outside MLX `Module` reflection
/// so calling `apply(_:to:)` on FP32 activations dispatches `MLXFast.rmsNorm` with matching FP32
/// weights instead of triggering a per-call GPU BF16->FP32 weight cast in `mlx/fast.cpp`.
final class NativeFP32NormWeightCache: @unchecked Sendable {
  private var weightF32: MLXArray?

  func prepare(from norm: RMSNorm?) -> MLXArray? {
    guard let norm else {
      weightF32 = nil
      return nil
    }
    let w = norm.weight
    let wf = w.dtype == .float32 ? contiguous(w) : contiguous(w.asType(.float32))
    weightF32 = wf
    return wf
  }

  func clear() {
    weightF32 = nil
  }

  @inline(__always)
  func apply(_ norm: RMSNorm?, to x: MLXArray) -> MLXArray {
    guard let norm else { return x }
    if x.dtype == .float32, let wf = weightF32 {
      return MLXFast.rmsNorm(x, weight: wf, eps: norm.eps)
    }
    return norm(x)
  }
}

// MARK: - 3. Fused 1-Simdgroup Top-K MoE Router (`orvlet_hotpath_route_topk_v1`)

enum NativeHotPathTopKRouter {
  enum ScoreMode: Int, Sendable {
    /// FP32 `sigmoid(logits)` using `metal::precise::exp` (matches MLX v0.32.4 bit-for-bit).
    case sigmoid = 0
    /// Numerically stable FP32 `softmax(logits)`.
    case softmax = 1
  }

  /// Single-launch 1-simdgroup router kernel (`threadGroup = (32, 1, 1)` per token row).
  /// Template args:
  /// - `E`: number of experts (multiple of 32, `32 <= E <= 1024`)
  /// - `K`: selected experts per token (`1 <= K <= 32`)
  /// - `SCORE_MODE`: `0` = sigmoid, `1` = softmax
  /// - `HAS_BIAS`: `1` = rank by `score + bias[e]` while keeping unbiased `score` for weights
  /// - `NORMALIZE`: `1` = divide picked weights by `(sum + 1e-20f)` and multiply by `params[0]` (`route_scale`)
  static let registration = NativeRegisteredMetalKernel(
    name: "orvlet_hotpath_route_topk_v1",
    inputNames: ["logits", "bias", "params"],
    outputNames: ["indices", "weights"],
    source: #"""
    uint lane = thread_index_in_simdgroup;
    size_t row = threadgroup_position_in_grid.y;
    constexpr uint PER = uint(E) / 32u;

    float vals[PER];
    float scores[PER];
    float keys[PER];

    float local_max = -INFINITY;
    for (uint j = 0u; j < PER; ++j) {
      uint e = lane + 32u * j;
      float x = float(logits[row * uint(E) + e]);
      vals[j] = x;
      if (SCORE_MODE == 1) {
        if (x > local_max) { local_max = x; }
      }
    }

    if (SCORE_MODE == 1) {
      float row_max = simd_max(local_max);
      float local_sum = 0.0f;
      for (uint j = 0u; j < PER; ++j) {
        float ex = metal::precise::exp(vals[j] - row_max);
        scores[j] = ex;
        local_sum += ex;
      }
      float inv_sum = 1.0f / simd_sum(local_sum);
      for (uint j = 0u; j < PER; ++j) {
        uint e = lane + 32u * j;
        float s = scores[j] * inv_sum;
        scores[j] = s;
        keys[j] = (HAS_BIAS == 1) ? (s + float(bias[e])) : s;
      }
    } else {
      for (uint j = 0u; j < PER; ++j) {
        uint e = lane + 32u * j;
        float x = vals[j];
        float y = 1.0f / (1.0f + metal::precise::exp(metal::abs(x)));
        float s = (x < 0.0f) ? y : (1.0f - y);
        scores[j] = s;
        keys[j] = (HAS_BIAS == 1) ? (s + float(bias[e])) : s;
      }
    }

    uint used = 0u;
    uint chosen_idx[K];
    float chosen_score[K];
    float total_score = 0.0f;

    for (uint r = 0u; r < uint(K); ++r) {
      float best_key = -INFINITY;
      uint best_e = uint(E);
      for (uint j = 0u; j < PER; ++j) {
        uint e = lane + 32u * j;
        if ((used & (1u << j)) == 0u) {
          float kv = keys[j];
          if (kv > best_key || (kv == best_key && e < best_e)) {
            best_key = kv;
            best_e = e;
          }
        }
      }
      for (ushort offset = 16; offset > 0; offset >>= 1) {
        float other_key = simd_shuffle_down(best_key, offset);
        uint other_e = simd_shuffle_down(best_e, offset);
        if (other_key > best_key || (other_key == best_key && other_e < best_e)) {
          best_key = other_key;
          best_e = other_e;
        }
      }
      uint win_e = simd_broadcast(best_e, 0);
      float win_s = 0.0f;
      if (lane == (win_e % 32u)) {
        uint j = win_e / 32u;
        used |= (1u << j);
        win_s = scores[j];
      }
      win_s = simd_sum(win_s);
      chosen_idx[r] = win_e;
      chosen_score[r] = win_s;
      total_score += win_s;
    }

    if (lane == 0u) {
      float route_scale = params[0];
      float norm_factor = (NORMALIZE == 1) ? (route_scale / (total_score + 1e-20f)) : route_scale;
      size_t out_base = row * uint(K);
      for (uint r = 0u; r < uint(K); ++r) {
        indices[out_base + r] = chosen_idx[r];
        weights[out_base + r] = chosen_score[r] * norm_factor;
      }
    }
    """#
  )

  static let kernel = registration.make()

  private final class ScaleCache: @unchecked Sendable {
    let lock = NSLock()
    var byBits: [UInt32: MLXArray] = [:]
  }

  private static let scaleCache = ScaleCache()
  nonisolated(unsafe) private static let dummyBiasF32: MLXArray = {
    let a = MLXArray.zeros([1], dtype: .float32)
    eval(a)
    return a
  }()
  nonisolated(unsafe) private static let scaleOneF32: MLXArray = {
    let a = MLXArray([Float(1.0), Float(0.0)])
    eval(a)
    return a
  }()
  nonisolated(unsafe) private static let scaleEightF32: MLXArray = {
    let a = MLXArray([Float(8.0), Float(0.0)])
    eval(a)
    return a
  }()

  static func paramsF32(routeScale: Float) -> MLXArray {
    if routeScale == 1.0 { return scaleOneF32 }
    if routeScale == 8.0 { return scaleEightF32 }
    let key = routeScale.bitPattern
    return scaleCache.lock.withLock {
      if let hit = scaleCache.byBits[key] { return hit }
      let a = MLXArray([routeScale, Float(0.0)])
      eval(a)
      scaleCache.byBits[key] = a
      return a
    }
  }

  static func route(
    logits: MLXArray,
    bias: MLXArray?,
    topK: Int,
    scoreMode: ScoreMode = .sigmoid,
    normalize: Bool = true,
    routeScale: Float = 1.0
  ) -> (indices: MLXArray, weights: MLXArray) {
    let experts = logits.dim(-1)
    let rows = logits.size / max(1, experts)
    guard NativeDecodeHotPathFlags.routeTopKEnabled,
      rows > 0, experts >= 32, experts <= 1024, experts.isMultiple(of: 32),
      topK >= 1, topK <= 32, topK <= experts,
      [.float32, .float16, .bfloat16].contains(logits.dtype)
    else {
      return referenceRoute(
        logits: logits, bias: bias, topK: topK, scoreMode: scoreMode,
        normalize: normalize, routeScale: routeScale)
    }

    let flatLogits = logits.dtype == .float32 ? logits.reshaped([rows, experts]) : logits.asType(.float32).reshaped([rows, experts])
    let biasArg: MLXArray = bias.map { $0.dtype == .float32 ? $0 : $0.asType(.float32) } ?? dummyBiasF32
    let params = paramsF32(routeScale: routeScale)
    var outShape = logits.shape
    outShape[outShape.count - 1] = topK

    let outputs = kernel(
      [flatLogits, biasArg, params],
      template: [
        ("E", experts),
        ("K", topK),
        ("SCORE_MODE", scoreMode.rawValue),
        ("HAS_BIAS", bias != nil ? 1 : 0),
        ("NORMALIZE", normalize ? 1 : 0),
      ],
      grid: (32, rows, 1),
      threadGroup: (32, 1, 1),
      outputShapes: [[rows, topK], [rows, topK]],
      outputDTypes: [.uint32, .float32]
    )
    return (outputs[0].reshaped(outShape), outputs[1].reshaped(outShape))
  }

  static func referenceRoute(
    logits: MLXArray,
    bias: MLXArray?,
    topK: Int,
    scoreMode: ScoreMode = .sigmoid,
    normalize: Bool = true,
    routeScale: Float = 1.0
  ) -> (indices: MLXArray, weights: MLXArray) {
    let lf = logits.asType(.float32)
    let scores = scoreMode == .softmax ? softmax(lf, axis: -1, precise: true) : sigmoid(lf)
    let ranking = bias.map { scores + $0.asType(.float32) } ?? scores
    let indices = argPartition(-ranking, kth: topK - 1, axis: -1)[.ellipsis, ..<topK]
    var weights = takeAlong(scores, indices, axis: -1)
    if normalize {
      weights = weights / (sum(weights, axis: -1, keepDims: true) + MLXArray(Float(1e-20)))
    }
    return (indices, weights * routeScale)
  }

  static func row1704ContractSpec() -> NativeKernelContractRow1704.KernelSpec {
    var rng = NativeKernelContractRow1704.SeededValues(seed: 2026_1123_11)
    func makeLaunch(rows: Int, experts: Int, topK: Int, scoreMode: ScoreMode, hasBias: Bool, normalize: Bool, routeScale: Float) -> NativeKernelContractRow1704.Launch {
      let logits = (0 ..< rows * experts).map { _ in Double(Float(rng.uniform(-4.0, 4.0))) }
      let bias = hasBias ? (0 ..< experts).map { _ in Double(Float(rng.uniform(-0.25, 0.25))) } : [0.0]
      return .init(
        inputs: [
          .init(type: .float32, shape: [rows, experts], values: logits),
          .init(type: .float32, shape: [hasBias ? experts : 1], values: bias),
          .init(type: .float32, shape: [2], values: [Double(routeScale), 0.0]),
        ],
        outputs: [
          .init(type: .uint32, shape: [rows, topK]),
          .init(type: .float32, shape: [rows, topK]),
        ],
        template: [
          ("E", .int(experts)),
          ("K", .int(topK)),
          ("SCORE_MODE", .int(scoreMode.rawValue)),
          ("HAS_BIAS", .int(hasBias ? 1 : 0)),
          ("NORMALIZE", .int(normalize ? 1 : 0)),
        ],
        grid: (32, rows, 1),
        threadgroup: (32, 1, 1)
      )
    }

    func reference(_ launch: NativeKernelContractRow1704.Launch) -> NativeKernelContractRow1704.Expectation {
      let rows = launch.inputs[0].shape[0]
      let experts = launch.inputs[0].shape[1]
      let topK = launch.outputs[0].shape[1]
      let logits = launch.inputs[0].values
      let bias = launch.inputs[1].values
      let routeScale = launch.inputs[2].values[0]
      let scoreMode = launch.template.first { $0.0 == "SCORE_MODE" }.flatMap { if case .int(let v) = $0.1 { v } else { nil } } ?? 0
      let hasBias = (launch.template.first { $0.0 == "HAS_BIAS" }.flatMap { if case .int(let v) = $0.1 { v } else { nil } } ?? 0) == 1
      let normalize = (launch.template.first { $0.0 == "NORMALIZE" }.flatMap { if case .int(let v) = $0.1 { v } else { nil } } ?? 1) == 1

      var wantIdx = [Double](repeating: 0, count: rows * topK)
      var boundIdx = wantIdx
      var wantW = [Double](repeating: 0, count: rows * topK)
      var boundW = wantW

      for r in 0 ..< rows {
        var scores = [Double](repeating: 0, count: experts)
        if scoreMode == 1 {
          let rowSlice = (0 ..< experts).map { logits[r * experts + $0] }
          let maxV = rowSlice.max() ?? 0
          let exps = rowSlice.map { exp($0 - maxV) }
          let sumE = exps.reduce(0, +)
          for e in 0 ..< experts { scores[e] = exps[e] / sumE }
        } else {
          for e in 0 ..< experts {
            let x = logits[r * experts + e]
            let y = 1.0 / (1.0 + exp(abs(x)))
            scores[e] = x < 0 ? y : 1.0 - y
          }
        }
        var order = Array(0 ..< experts)
        order.sort { a, b in
          let ka = hasBias ? scores[a] + bias[a] : scores[a]
          let kb = hasBias ? scores[b] + bias[b] : scores[b]
          if ka != kb { return ka > kb }
          return a < b
        }
        let chosen = Array(order.prefix(topK))
        let total = chosen.reduce(0.0) { $0 + scores[$1] }
        let factor = normalize ? (routeScale / (total + 1e-20)) : routeScale
        for k in 0 ..< topK {
          let idx = r * topK + k
          wantIdx[idx] = Double(chosen[k])
          boundIdx[idx] = 0
          let w = scores[chosen[k]] * factor
          wantW[idx] = w
          boundW[idx] = abs(w) * 1e-4 + 1e-5
        }
      }
      return .init(want: [wantIdx, wantW], bound: [boundIdx, boundW])
    }

    var special = makeLaunch(rows: 1, experts: 32, topK: 4, scoreMode: .sigmoid, hasBias: true, normalize: true, routeScale: 1.0)
    // Extreme logits that saturate sigmoid cleanly to 0 and 1 without NaN.
    special.inputs[0].values[0] = 60.0
    special.inputs[0].values[1] = -60.0
    special.inputs[0].values[2] = 0.0

    let shapes: [NativeKernelContractRow1704.Case] = [
      ("sigmoid_e128_k8_l1", makeLaunch(rows: 1, experts: 128, topK: 8, scoreMode: .sigmoid, hasBias: true, normalize: true, routeScale: 1.0)),
      ("sigmoid_e128_k8_l8", makeLaunch(rows: 8, experts: 128, topK: 8, scoreMode: .sigmoid, hasBias: true, normalize: true, routeScale: 8.0)),
      ("softmax_e64_k4_l4", makeLaunch(rows: 4, experts: 64, topK: 4, scoreMode: .softmax, hasBias: false, normalize: false, routeScale: 1.0)),
    ].map { .init(label: $0.0, launch: $0.1, expectation: reference($0.1)) }

    return .init(
      name: registration.name,
      registration: registration,
      plantedFor: nil,
      nonFinite: [.init(label: "extreme logits saturation", launch: special, expectation: reference(special))],
      repeatLaunch: makeLaunch(rows: 8, experts: 128, topK: 8, scoreMode: .sigmoid, hasBias: true, normalize: true, routeScale: 1.0),
      shapes: shapes,
      accumulationNotApplicable: "top-k selection and K<=32 FP32 sum in lane 0",
      production: { launch in
        let template: [(String, any KernelTemplateArg)] = launch.template.map { key, val in
          switch val {
          case .int(let v): (key, v)
          case .type(let t): (key, t.dtype)
          }
        }
        let out = kernel(
          launch.inputs.map(NativeKernelContractRow1704.mlxArray),
          template: template, grid: launch.grid, threadGroup: launch.threadgroup,
          outputShapes: launch.outputs.map(\.shape), outputDTypes: [.uint32, .float32])
        return [
          NativeKernelContractRow1704.doubles(out[0], .uint32),
          NativeKernelContractRow1704.doubles(out[1], .float32),
        ]
      }
    )
  }
}

// MARK: - 4. Zero-Concat Two-Pointer Causal Short Convolution + Optional Fused FP32 Residual (`orvlet_hotpath_sconv4_v1`)

enum NativeHotPathCausalShortConv {
  /// Single-launch 4-tap depthwise causal short convolution reading `(state [B, 3, C], x [B, L, C])`
  /// directly with ZERO `concatenated([state, x], axis: 1)` allocation, emitting both:
  /// - `out [B, L, C]` in dtype `O`: `O(T((x3*w0 + x2*w1 + x1*w2 + x0*w3 + x0) * inv_scale) + residual)`
  ///   (when `HAS_RESIDUAL == 1`, rounds conv output to `T` first then adds `float(residual)` in FP32
  ///   before casting to `O`, preserving exact reference rounding while eliminating residual casts/adds).
  /// - `window [B, L + 3, C]` in dtype `T`: contiguous padded window `[state, x]` for O(1) `nextState`
  ///   and exact speculative rollback slicing.
  ///
  /// Template args: `T` (activation/x dtype), `O` (output dtype), `R` (residual dtype),
  /// `B`, `L`, `C`, `HAS_RESIDUAL` (`0` or `1`).
  static let registration = NativeRegisteredMetalKernel(
    name: "orvlet_hotpath_sconv4_v1",
    inputNames: ["state", "x", "weight", "residual", "params"],
    outputNames: ["out", "window"],
    source: #"""
    uint c = thread_position_in_grid.x;
    uint y = thread_position_in_grid.y;
    uint b = thread_position_in_grid.z;
    constexpr uint P = 3u;
    constexpr uint STRIDE_L = uint(L) + P;
    if (c >= uint(C) || y >= STRIDE_L || b >= uint(B)) {
      return;
    }

    size_t win_idx = ((size_t)b * STRIDE_L + y) * uint(C) + c;
    float own = (y < P)
      ? float(state[((size_t)b * P + y) * uint(C) + c])
      : float(x[((size_t)b * uint(L) + (y - P)) * uint(C) + c]);
    window[win_idx] = T(own);

    if (y < P) {
      return;
    }
    uint t = y - P;
    float x3 = (t + 0u < P)
      ? float(state[((size_t)b * P + t + 0u) * uint(C) + c])
      : float(x[((size_t)b * uint(L) + (t + 0u - P)) * uint(C) + c]);
    float x2 = (t + 1u < P)
      ? float(state[((size_t)b * P + t + 1u) * uint(C) + c])
      : float(x[((size_t)b * uint(L) + (t + 1u - P)) * uint(C) + c]);
    float x1 = (t + 2u < P)
      ? float(state[((size_t)b * P + t + 2u) * uint(C) + c])
      : float(x[((size_t)b * uint(L) + (t + 2u - P)) * uint(C) + c]);
    float x0 = own;

    uint wb = c * 4u;
    float acc = x3 * weight[wb + 0u]
      + x2 * weight[wb + 1u]
      + x1 * weight[wb + 2u]
      + x0 * weight[wb + 3u]
      + x0;
    float scaled = float(T(acc * params[0]));
    size_t out_idx = ((size_t)b * uint(L) + t) * uint(C) + c;
    if (HAS_RESIDUAL == 1) {
      float rv = float(residual[out_idx]);
      out[out_idx] = O(rv + scaled);
    } else {
      out[out_idx] = O(scaled);
    }
    """#
  )

  static let kernel = registration.make()

  private final class ParamCache: @unchecked Sendable {
    let lock = NSLock()
    var byBits: [UInt32: MLXArray] = [:]
  }

  private static let paramCache = ParamCache()
  nonisolated(unsafe) private static let invSqrt5Params: MLXArray = {
    let a = MLXArray([Float(1.0 / sqrt(5.0)), Float(0.0)])
    eval(a)
    return a
  }()

  static func paramsF32(invScale: Float) -> MLXArray {
    if invScale == Float(1.0 / sqrt(5.0)) { return invSqrt5Params }
    let key = invScale.bitPattern
    return paramCache.lock.withLock {
      if let hit = paramCache.byBits[key] { return hit }
      let a = MLXArray([invScale, Float(0.0)])
      eval(a)
      paramCache.byBits[key] = a
      return a
    }
  }

  /// Runs zero-concat 4-tap depthwise causal short convolution with optional fused FP32 residual.
  /// Returns `(out [B, L, C] of outputDType, window [B, L + 3, C] of x.dtype)`.
  static func apply4(
    x: MLXArray,
    state: MLXArray?,
    weightF32: MLXArray,
    invScale: Float,
    residual: MLXArray? = nil,
    outputDType: DType? = nil
  ) -> (out: MLXArray, window: MLXArray) {
    let B = x.dim(0), L = x.dim(1), C = x.dim(2)
    let actDType = x.dtype
    let outDType = outputDType ?? actDType
    let past = state.map { $0.dtype == actDType ? $0 : $0.asType(actDType) }
      ?? MLXArray.zeros([B, 3, C], dtype: actDType)

    guard NativeDecodeHotPathFlags.shortConvEnabled, B > 0, L > 0, C > 0,
      [.float32, .float16, .bfloat16].contains(actDType),
      [.float32, .float16, .bfloat16].contains(outDType)
    else {
      return reference4(
        x: x, state: past, weightF32: weightF32, invScale: invScale,
        residual: residual, outputDType: outDType)
    }

    let wF32 = weightF32.dtype == .float32 ? weightF32 : weightF32.asType(.float32)
    let hasRes = residual != nil
    let resArg = residual ?? x
    let params = paramsF32(invScale: invScale)
    let tgX = min(256, max(32, ((C + 31) / 32) * 32))
    let gridX = ((C + tgX - 1) / tgX) * tgX

    let outputs = kernel(
      [past, x, wF32, resArg, params],
      template: [
        ("T", actDType),
        ("O", outDType),
        ("R", resArg.dtype),
        ("B", B),
        ("L", L),
        ("C", C),
        ("HAS_RESIDUAL", hasRes ? 1 : 0),
      ],
      grid: (gridX, L + 3, B),
      threadGroup: (tgX, 1, 1),
      outputShapes: [[B, L, C], [B, L + 3, C]],
      outputDTypes: [outDType, actDType]
    )
    return (outputs[0], outputs[1])
  }

  static func reference4(
    x: MLXArray,
    state: MLXArray,
    weightF32: MLXArray,
    invScale: Float,
    residual: MLXArray? = nil,
    outputDType: DType
  ) -> (out: MLXArray, window: MLXArray) {
    let L = x.dim(1)
    let actDType = x.dtype
    let window = concatenated([state.asType(actDType), x], axis: 1)
    let wf = window.asType(.float32)
    let w = weightF32.asType(.float32).reshaped([1, 1, x.dim(2), 4])
    let x3 = wf[0..., 0 ..< L, 0...]
    let x2 = wf[0..., 1 ..< (1 + L), 0...]
    let x1 = wf[0..., 2 ..< (2 + L), 0...]
    let x0 = wf[0..., 3 ..< (3 + L), 0...]
    let conv = ((x3 * w[.ellipsis, 0] + x2 * w[.ellipsis, 1] + x1 * w[.ellipsis, 2] + x0 * w[.ellipsis, 3] + x0) * invScale).asType(actDType)
    let out: MLXArray
    if let residual {
      out = (residual.asType(.float32) + conv.asType(.float32)).asType(outputDType)
    } else {
      out = conv.asType(outputDType)
    }
    return (out, window)
  }

  static func row1704ContractSpec() -> NativeKernelContractRow1704.KernelSpec {
    var rng = NativeKernelContractRow1704.SeededValues(seed: 2026_1123_12)
    func makeLaunch(
      actType: NativeKernelContractRow1704.Scalar,
      outType: NativeKernelContractRow1704.Scalar,
      resType: NativeKernelContractRow1704.Scalar,
      B: Int, L: Int, C: Int, hasResidual: Bool
    ) -> NativeKernelContractRow1704.Launch {
      let state = (0 ..< B * 3 * C).map { _ in actType.round(rng.uniform(-2.0, 2.0)) }
      let x = (0 ..< B * L * C).map { _ in actType.round(rng.uniform(-2.0, 2.0)) }
      let weight = (0 ..< C * 4).map { _ in Double(Float(rng.uniform(-0.5, 0.5))) }
      let res = hasResidual
        ? (0 ..< B * L * C).map { _ in resType.round(rng.uniform(-2.0, 2.0)) }
        : x
      let actualResType = hasResidual ? resType : actType
      let invScale = Double(Float(1.0 / sqrt(5.0)))
      let tgX = min(256, max(32, ((C + 31) / 32) * 32))
      let gridX = ((C + tgX - 1) / tgX) * tgX
      return .init(
        inputs: [
          .init(type: actType, shape: [B, 3, C], values: state),
          .init(type: actType, shape: [B, L, C], values: x),
          .init(type: .float32, shape: [C, 4], values: weight),
          .init(type: actualResType, shape: [B, L, C], values: res),
          .init(type: .float32, shape: [2], values: [invScale, 0.0]),
        ],
        outputs: [
          .init(type: outType, shape: [B, L, C]),
          .init(type: actType, shape: [B, L + 3, C]),
        ],
        template: [
          ("T", .type(actType)),
          ("O", .type(outType)),
          ("R", .type(actualResType)),
          ("B", .int(B)),
          ("L", .int(L)),
          ("C", .int(C)),
          ("HAS_RESIDUAL", .int(hasResidual ? 1 : 0)),
        ],
        grid: (gridX, L + 3, B),
        threadgroup: (tgX, 1, 1)
      )
    }

    func reference(_ launch: NativeKernelContractRow1704.Launch) -> NativeKernelContractRow1704.Expectation {
      let actType = launch.inputs[0].type
      let outType = launch.outputs[0].type
      let state = launch.inputs[0].values
      let x = launch.inputs[1].values
      let w = launch.inputs[2].values
      let res = launch.inputs[3].values
      let invScale = launch.inputs[4].values[0]
      let B = launch.inputs[1].shape[0], L = launch.inputs[1].shape[1], C = launch.inputs[1].shape[2]
      let hasRes = (launch.template.first { $0.0 == "HAS_RESIDUAL" }.flatMap { if case .int(let v) = $0.1 { v } else { nil } } ?? 0) == 1
      let strideL = L + 3
      var wantWin = [Double](repeating: 0, count: B * strideL * C)
      var boundWin = wantWin
      var wantOut = [Double](repeating: 0, count: B * L * C)
      var boundOut = wantOut

      for b in 0 ..< B {
        for y in 0 ..< strideL {
          for c in 0 ..< C {
            let idx = (b * strideL + y) * C + c
            let val = y < 3 ? state[(b * 3 + y) * C + c] : x[(b * L + (y - 3)) * C + c]
            wantWin[idx] = val
            boundWin[idx] = abs(val) * actType.unitRoundoff + actType.underflowHalfSpacing
          }
        }
        for t in 0 ..< L {
          for c in 0 ..< C {
            let x3 = wantWin[(b * strideL + t + 0) * C + c]
            let x2 = wantWin[(b * strideL + t + 1) * C + c]
            let x1 = wantWin[(b * strideL + t + 2) * C + c]
            let x0 = wantWin[(b * strideL + t + 3) * C + c]
            let wb = c * 4
            let conv = actType.round((x3 * w[wb + 0] + x2 * w[wb + 1] + x1 * w[wb + 2] + x0 * w[wb + 3] + x0) * invScale)
            let oi = (b * L + t) * C + c
            let val = hasRes ? (res[oi] + conv) : conv
            wantOut[oi] = val
            boundOut[oi] = abs(val) * (4 * outType.unitRoundoff + 4 * actType.unitRoundoff + 1e-5) + 4 * outType.underflowHalfSpacing + 1e-4
          }
        }
      }
      return .init(want: [wantOut, wantWin], bound: [boundOut, boundWin])
    }

    var special = makeLaunch(actType: .float32, outType: .float32, resType: .float32, B: 1, L: 2, C: 16, hasResidual: true)
    special.inputs[1].values[0] = .nan
    special.inputs[1].values[1] = .infinity
    special.inputs[1].values[2] = -.infinity

    let shapes: [NativeKernelContractRow1704.Case] = [
      ("sconv4_nocat_res_f32_l1", makeLaunch(actType: .bfloat16, outType: .float32, resType: .bfloat16, B: 1, L: 1, C: 2304, hasResidual: true)),
      ("sconv4_nocat_res_bf16_l8", makeLaunch(actType: .bfloat16, outType: .bfloat16, resType: .float32, B: 1, L: 8, C: 2304, hasResidual: true)),
      ("sconv4_nocat_nores_f16_l4", makeLaunch(actType: .float16, outType: .float32, resType: .float16, B: 1, L: 4, C: 64, hasResidual: false)),
    ].map { .init(label: $0.0, launch: $0.1, expectation: reference($0.1)) }

    return .init(
      name: registration.name,
      registration: registration,
      plantedFor: nil,
      nonFinite: [.init(label: "f32 NaN/+Inf/-Inf", launch: special, expectation: reference(special))],
      repeatLaunch: makeLaunch(actType: .bfloat16, outType: .bfloat16, resType: .float32, B: 1, L: 8, C: 256, hasResidual: true),
      shapes: shapes,
      accumulationNotApplicable: "fixed 4-tap depthwise convolution with 5 FP32 terms and optional residual add",
      production: { launch in
        let outType = launch.outputs[0].type
        let winType = launch.outputs[1].type
        let template: [(String, any KernelTemplateArg)] = launch.template.map { key, val in
          switch val {
          case .int(let v): (key, v)
          case .type(let t): (key, t.dtype)
          }
        }
        let out = kernel(
          launch.inputs.map(NativeKernelContractRow1704.mlxArray),
          template: template, grid: launch.grid, threadGroup: launch.threadgroup,
          outputShapes: launch.outputs.map(\.shape), outputDTypes: [outType.dtype, winType.dtype])
        return [
          NativeKernelContractRow1704.doubles(out[0], outType),
          NativeKernelContractRow1704.doubles(out[1], winType),
        ]
      }
    )
  }
}

// MARK: - 5. Single-Launch Weighted MoE Reduction (`orvlet_hotpath_weighted_moe_sum_v1`)

enum NativeHotPathWeightedMoESum {
  /// Single-launch FP32 weighted MoE expert reduction:
  /// `out[row, d] = T_OUT(sum_{k=0..<K} float(experts[row, k, d]) * float(weights[row, k]))`.
  static let registration = NativeRegisteredMetalKernel(
    name: "orvlet_hotpath_weighted_moe_sum_v1",
    inputNames: ["experts", "weights"],
    outputNames: ["out"],
    source: #"""
    uint d = thread_position_in_grid.x;
    uint row = thread_position_in_grid.y;
    if (d >= uint(D) || row >= uint(ROWS)) {
      return;
    }
    size_t w_base = (size_t)row * uint(K);
    size_t e_row_base = (size_t)row * uint(K) * uint(D) + d;
    float acc = 0.0f;
    for (uint k = 0u; k < uint(K); ++k) {
      acc += float(experts[e_row_base + (size_t)k * uint(D)]) * float(weights[w_base + k]);
    }
    out[(size_t)row * uint(D) + d] = T_OUT(acc);
    """#
  )

  static let kernel = registration.make()

  /// Reduces `experts [..., K, D]` weighted by `weights [..., K]` into `[..., D]` of `outputDType`.
  static func reduce(experts: MLXArray, weights: MLXArray, outputDType: DType) -> MLXArray {
    let shape = experts.shape
    guard shape.count >= 2 else { return experts }
    let D = shape[shape.count - 1]
    let K = shape[shape.count - 2]
    let rows = shape.dropLast(2).reduce(1, *)
    guard NativeDecodeHotPathFlags.weightedMoESumEnabled,
      rows > 0, K >= 1, K <= 32, D > 0,
      [.float32, .float16, .bfloat16].contains(experts.dtype),
      [.float32, .float16, .bfloat16].contains(outputDType)
    else {
      let weighted = experts.asType(.float32) * weights.asType(.float32).expandedDimensions(axis: -1)
      return sum(weighted, axis: -2).asType(outputDType)
    }

    let flatExperts = experts.reshaped([rows, K, D])
    let flatWeights = weights.dtype == .float32 ? weights.reshaped([rows, K]) : weights.asType(.float32).reshaped([rows, K])
    let tgX = min(256, max(32, ((D + 31) / 32) * 32))
    let gridX = ((D + tgX - 1) / tgX) * tgX
    let out = kernel(
      [flatExperts, flatWeights],
      template: [
        ("T_IN", experts.dtype),
        ("T_OUT", outputDType),
        ("ROWS", rows),
        ("K", K),
        ("D", D),
      ],
      grid: (gridX, rows, 1),
      threadGroup: (tgX, 1, 1),
      outputShapes: [[rows, D]],
      outputDTypes: [outputDType]
    )[0]
    var outShape = Array(shape.dropLast(2))
    outShape.append(D)
    return out.reshaped(outShape)
  }

  static func row1704ContractSpec() -> NativeKernelContractRow1704.KernelSpec {
    var rng = NativeKernelContractRow1704.SeededValues(seed: 2026_1123_13)
    func makeLaunch(inType: NativeKernelContractRow1704.Scalar, outType: NativeKernelContractRow1704.Scalar, rows: Int, K: Int, D: Int) -> NativeKernelContractRow1704.Launch {
      let experts = (0 ..< rows * K * D).map { _ in inType.round(rng.uniform(-2.0, 2.0)) }
      let weights = (0 ..< rows * K).map { _ in Double(Float(rng.uniform(0.0, 1.5))) }
      let tgX = min(256, max(32, ((D + 31) / 32) * 32))
      let gridX = ((D + tgX - 1) / tgX) * tgX
      return .init(
        inputs: [
          .init(type: inType, shape: [rows, K, D], values: experts),
          .init(type: .float32, shape: [rows, K], values: weights),
        ],
        outputs: [.init(type: outType, shape: [rows, D])],
        template: [
          ("T_IN", .type(inType)),
          ("T_OUT", .type(outType)),
          ("ROWS", .int(rows)),
          ("K", .int(K)),
          ("D", .int(D)),
        ],
        grid: (gridX, rows, 1),
        threadgroup: (tgX, 1, 1)
      )
    }

    func reference(_ launch: NativeKernelContractRow1704.Launch) -> NativeKernelContractRow1704.Expectation {
      let outType = launch.outputs[0].type
      let rows = launch.inputs[0].shape[0], K = launch.inputs[0].shape[1], D = launch.inputs[0].shape[2]
      let e = launch.inputs[0].values, w = launch.inputs[1].values
      var want = [Double](repeating: 0, count: rows * D), bound = want
      for r in 0 ..< rows {
        for d in 0 ..< D {
          var acc = 0.0
          for k in 0 ..< K { acc += e[(r * K + k) * D + d] * w[r * K + k] }
          let idx = r * D + d
          want[idx] = acc
          bound[idx] = abs(acc) * (4 * outType.unitRoundoff + 1e-5) + 4 * outType.underflowHalfSpacing + 1e-5
        }
      }
      return .init(want: [want], bound: [bound])
    }

    var special = makeLaunch(inType: .float32, outType: .float32, rows: 1, K: 4, D: 16)
    special.inputs[0].values[0] = .nan
    special.inputs[0].values[1] = .infinity
    special.inputs[0].values[2] = -.infinity

    let shapes: [NativeKernelContractRow1704.Case] = [
      ("moe_sum_bf16_k8_l1", makeLaunch(inType: .bfloat16, outType: .bfloat16, rows: 1, K: 8, D: 2304)),
      ("moe_sum_bf16_k8_l8", makeLaunch(inType: .bfloat16, outType: .bfloat16, rows: 8, K: 8, D: 2304)),
      ("moe_sum_f16_k4_l4", makeLaunch(inType: .float16, outType: .float16, rows: 4, K: 4, D: 64)),
    ].map { .init(label: $0.0, launch: $0.1, expectation: reference($0.1)) }

    return .init(
      name: registration.name,
      registration: registration,
      plantedFor: nil,
      nonFinite: [.init(label: "f32 NaN/+Inf/-Inf", launch: special, expectation: reference(special))],
      repeatLaunch: makeLaunch(inType: .bfloat16, outType: .bfloat16, rows: 8, K: 8, D: 256),
      shapes: shapes,
      accumulationNotApplicable: "fixed K<=32 FP32 reduction per output channel",
      production: { launch in
        let outType = launch.outputs[0].type
        let template: [(String, any KernelTemplateArg)] = launch.template.map { key, val in
          switch val {
          case .int(let v): (key, v)
          case .type(let t): (key, t.dtype)
          }
        }
        let out = kernel(
          launch.inputs.map(NativeKernelContractRow1704.mlxArray),
          template: template, grid: launch.grid, threadGroup: launch.threadgroup,
          outputShapes: launch.outputs.map(\.shape), outputDTypes: [outType.dtype])
        return out.map { NativeKernelContractRow1704.doubles($0, outType) }
      }
    )
  }
}

// MARK: - 5b. Fused Register-Resident Split-Sinkhorn mHC Kernel (`orvlet_hotpath_mhc_sinkhorn_v1`)

/// Clean-room single-launch FP32 split-Sinkhorn mHC kernel shared across `DeepSeek-V4/V4.1` and
/// `GLM-5.3-Flash` (`glm5_next`). Replaces ~85 sequential GPU reductions/divisions per
/// `attn_hc`/`ffn_hc` block with 1 register-resident launch (1 thread per token row).
enum NativeHotPathSinkhornMHC {
  static let registration = NativeRegisteredMetalKernel(
    name: "orvlet_hotpath_mhc_sinkhorn_v1",
    inputNames: ["mixes", "scale", "base", "params"],
    outputNames: ["pre", "post", "comb"],
    source: #"""
    uint row = thread_position_in_grid.x;
    if (row >= uint(ROWS)) {
      return;
    }
    constexpr int MH = M;
    constexpr int MIX_W = (2 + MH) * MH;
    float eps = params[0];
    float s0 = float(scale[0]);
    float s1 = float(scale[1]);
    float s2 = float(scale[2]);
    size_t m_base = (size_t)row * uint(MIX_W);
    size_t p_base = (size_t)row * uint(MH);

    for (int i = 0; i < MH; ++i) {
      float xp = float(mixes[m_base + i]) * s0 + float(base[i]);
      float yp = 1.0f / (1.0f + metal::precise::exp(metal::abs(xp)));
      float sp = (xp < 0.0f) ? yp : (1.0f - yp);
      pre[p_base + i] = sp + eps;

      float xq = float(mixes[m_base + MH + i]) * s1 + float(base[MH + i]);
      float yq = 1.0f / (1.0f + metal::precise::exp(metal::abs(xq)));
      float sq = (xq < 0.0f) ? yq : (1.0f - yq);
      post[p_base + i] = sq * 2.0f;
    }

    float c[MH * MH];
    for (int r = 0; r < MH; ++r) {
      float row_max = -INFINITY;
      bool row_nan = false;
      for (int col = 0; col < MH; ++col) {
        int k = r * MH + col;
        float v = float(mixes[m_base + 2 * MH + k]) * s2 + float(base[2 * MH + k]);
        c[k] = v;
        if (isnan(v)) { row_nan = true; }
        if (v > row_max) { row_max = v; }
      }
      if (row_nan) {
        for (int col = 0; col < MH; ++col) { c[r * MH + col] = NAN; }
      } else {
        float sum_e = 0.0f;
        for (int col = 0; col < MH; ++col) {
          float e = metal::precise::exp(c[r * MH + col] - row_max);
          c[r * MH + col] = e;
          sum_e += e;
        }
        float inv_e = 1.0f / sum_e;
        for (int col = 0; col < MH; ++col) {
          c[r * MH + col] = c[r * MH + col] * inv_e + eps;
        }
      }
    }

    for (int col = 0; col < MH; ++col) {
      float cs = 0.0f;
      for (int r = 0; r < MH; ++r) { cs += c[r * MH + col]; }
      float denom = cs + eps;
      for (int r = 0; r < MH; ++r) { c[r * MH + col] /= denom; }
    }

    for (int it = 0; it < ITERS - 1; ++it) {
      for (int r = 0; r < MH; ++r) {
        float rs = 0.0f;
        for (int col = 0; col < MH; ++col) { rs += c[r * MH + col]; }
        float denom = rs + eps;
        for (int col = 0; col < MH; ++col) { c[r * MH + col] /= denom; }
      }
      for (int col = 0; col < MH; ++col) {
        float cs = 0.0f;
        for (int r = 0; r < MH; ++r) { cs += c[r * MH + col]; }
        float denom = cs + eps;
        for (int r = 0; r < MH; ++r) { c[r * MH + col] /= denom; }
      }
    }

    size_t c_base = (size_t)row * uint(MH * MH);
    for (int k = 0; k < MH * MH; ++k) {
      comb[c_base + k] = c[k];
    }
    """#
  )

  static let kernel = registration.make()

  private final class EpsCache: @unchecked Sendable {
    let lock = NSLock()
    var byBits: [UInt32: MLXArray] = [:]
  }

  private static let epsCache = EpsCache()
  nonisolated(unsafe) private static let eps1e6F32: MLXArray = {
    let a = MLXArray([Float(1e-6), Float(0.0)])
    eval(a)
    return a
  }()

  private static func paramsF32(eps: Float) -> MLXArray {
    if eps == 1e-6 { return eps1e6F32 }
    let key = eps.bitPattern
    return epsCache.lock.withLock {
      if let hit = epsCache.byBits[key] { return hit }
      let a = MLXArray([eps, Float(0.0)])
      eval(a)
      epsCache.byBits[key] = a
      return a
    }
  }

  static func compute(
    mixes: MLXArray,
    scale: MLXArray,
    base: MLXArray,
    hcMult: Int,
    iters: Int,
    eps: Float
  ) -> (pre: MLXArray, post: MLXArray, comb: MLXArray)? {
    let mixW = (2 + hcMult) * hcMult
    let leadShape = Array(mixes.shape.dropLast())
    let rows = leadShape.reduce(1, *)
    guard NativeDecodeHotPathFlags.mhcSinkhornEnabled,
      rows > 0, hcMult >= 2, hcMult <= 8, iters >= 1, mixes.dim(-1) == mixW,
      [.float32, .float16, .bfloat16].contains(mixes.dtype)
    else {
      return nil
    }
    let mF = mixes.dtype == .float32 ? mixes.reshaped([rows, mixW]) : mixes.asType(.float32).reshaped([rows, mixW])
    let sF = scale.dtype == .float32 ? scale.reshaped([3]) : scale.asType(.float32).reshaped([3])
    let bF = base.dtype == .float32 ? base.reshaped([mixW]) : base.asType(.float32).reshaped([mixW])
    let params = paramsF32(eps: eps)
    let tgX = min(256, max(32, ((rows + 31) / 32) * 32))
    let gridX = ((rows + tgX - 1) / tgX) * tgX
    let out = kernel(
      [mF, sF, bF, params],
      template: [("M", hcMult), ("ITERS", iters), ("ROWS", rows)],
      grid: (gridX, 1, 1),
      threadGroup: (tgX, 1, 1),
      outputShapes: [[rows, hcMult], [rows, hcMult], [rows, hcMult, hcMult]],
      outputDTypes: [.float32, .float32, .float32]
    )
    return (
      pre: out[0].reshaped(leadShape + [hcMult]),
      post: out[1].reshaped(leadShape + [hcMult]),
      comb: out[2].reshaped(leadShape + [hcMult, hcMult])
    )
  }

  static func row1704ContractSpec() -> NativeKernelContractRow1704.KernelSpec {
    var rng = NativeKernelContractRow1704.SeededValues(seed: 2026_1124_3)
    func makeLaunch(rows: Int, m: Int, iters: Int, eps: Double = 1e-6) -> NativeKernelContractRow1704.Launch {
      let mixW = (2 + m) * m
      let mixes = (0 ..< rows * mixW).map { _ in Double(Float(rng.uniform(-2.0, 2.0))) }
      let scale = [0.25, 0.35, 0.45]
      let base = (0 ..< mixW).map { _ in Double(Float(rng.uniform(-0.5, 0.5))) }
      let tgX = min(256, max(32, ((rows + 31) / 32) * 32))
      let gridX = ((rows + tgX - 1) / tgX) * tgX
      return .init(
        inputs: [
          .init(type: .float32, shape: [rows, mixW], values: mixes),
          .init(type: .float32, shape: [3], values: scale),
          .init(type: .float32, shape: [mixW], values: base),
          .init(type: .float32, shape: [2], values: [eps, 0.0]),
        ],
        outputs: [
          .init(type: .float32, shape: [rows, m]),
          .init(type: .float32, shape: [rows, m]),
          .init(type: .float32, shape: [rows, m, m]),
        ],
        template: [("M", .int(m)), ("ITERS", .int(iters)), ("ROWS", .int(rows))],
        grid: (gridX, 1, 1),
        threadgroup: (tgX, 1, 1)
      )
    }

    func reference(_ launch: NativeKernelContractRow1704.Launch) -> NativeKernelContractRow1704.Expectation {
      let rows = NativeKernelContractRow1704.templateInt(launch, "ROWS")
      let m = NativeKernelContractRow1704.templateInt(launch, "M")
      let iters = NativeKernelContractRow1704.templateInt(launch, "ITERS")
      let mixW = (2 + m) * m
      let mixes = launch.inputs[0].values
      let scale = launch.inputs[1].values
      let base = launch.inputs[2].values
      let eps = launch.inputs[3].values[0]

      var wantPre = [Double](repeating: 0, count: rows * m), boundPre = wantPre
      var wantPost = [Double](repeating: 0, count: rows * m), boundPost = wantPost
      var wantComb = [Double](repeating: 0, count: rows * m * m), boundComb = wantComb

      func sig(_ x: Double) -> Double {
        let y = 1.0 / (1.0 + exp(abs(x)))
        return x < 0 ? y : (1.0 - y)
      }

      for r in 0 ..< rows {
        let mBase = r * mixW
        for i in 0 ..< m {
          let p = sig(mixes[mBase + i] * scale[0] + base[i]) + eps
          let q = sig(mixes[mBase + m + i] * scale[1] + base[m + i]) * 2.0
          wantPre[r * m + i] = p
          boundPre[r * m + i] = abs(p) * 1e-5 + 1e-6
          wantPost[r * m + i] = q
          boundPost[r * m + i] = abs(q) * 1e-5 + 1e-6
        }
        var c = [Double](repeating: 0, count: m * m)
        for ri in 0 ..< m {
          var rowVals = [Double](repeating: 0, count: m)
          var hasNaN = false
          for ci in 0 ..< m {
            let v = mixes[mBase + 2 * m + ri * m + ci] * scale[2] + base[2 * m + ri * m + ci]
            rowVals[ci] = v
            if v.isNaN { hasNaN = true }
          }
          if hasNaN {
            for ci in 0 ..< m { c[ri * m + ci] = .nan }
          } else {
            let mx = rowVals.max() ?? 0
            let exps = rowVals.map { exp($0 - mx) }
            let sumE = exps.reduce(0, +)
            for ci in 0 ..< m { c[ri * m + ci] = exps[ci] / sumE + eps }
          }
        }
        func colNorm() {
          for ci in 0 ..< m {
            var s = 0.0
            for ri in 0 ..< m { s += c[ri * m + ci] }
            for ri in 0 ..< m { c[ri * m + ci] /= (s + eps) }
          }
        }
        func rowNorm() {
          for ri in 0 ..< m {
            var s = 0.0
            for ci in 0 ..< m { s += c[ri * m + ci] }
            for ci in 0 ..< m { c[ri * m + ci] /= (s + eps) }
          }
        }
        colNorm()
        for _ in 0 ..< max(iters - 1, 0) {
          rowNorm()
          colNorm()
        }
        for k in 0 ..< (m * m) {
          wantComb[r * m * m + k] = c[k]
          boundComb[r * m * m + k] = abs(c[k]) * 1e-4 + 1e-5
        }
      }
      return .init(want: [wantPre, wantPost, wantComb], bound: [boundPre, boundPost, boundComb])
    }

    var special = makeLaunch(rows: 2, m: 4, iters: 10)
    special.inputs[0].values[0] = .nan
    special.inputs[0].values[8 + 2] = .nan
    special.inputs[0].values[1] = .infinity
    special.inputs[0].values[2] = -.infinity

    let shapes: [NativeKernelContractRow1704.Case] = [
      ("mhc_m4_iters20_l1", makeLaunch(rows: 1, m: 4, iters: 20)),
      ("mhc_m4_iters10_l8", makeLaunch(rows: 8, m: 4, iters: 10, eps: 1e-5)),
      ("mhc_m2_iters20_l4", makeLaunch(rows: 4, m: 2, iters: 20)),
      ("mhc_m8_iters10_l2", makeLaunch(rows: 2, m: 8, iters: 10)),
    ].map { .init(label: $0.0, launch: $0.1, expectation: reference($0.1)) }

    return .init(
      name: registration.name,
      registration: registration,
      plantedFor: nil,
      nonFinite: [.init(label: "f32 NaN/+Inf/-Inf", launch: special, expectation: reference(special))],
      repeatLaunch: makeLaunch(rows: 8, m: 4, iters: 20),
      shapes: shapes,
      accumulationNotApplicable: "small M<=8 FP32 register-resident Sinkhorn normalizations",
      production: { launch in
        let template: [(String, any KernelTemplateArg)] = launch.template.map { key, val in
          switch val {
          case .int(let v): (key, v)
          case .type(let t): (key, t.dtype)
          }
        }
        let out = kernel(
          launch.inputs.map(NativeKernelContractRow1704.mlxArray),
          template: template, grid: launch.grid, threadGroup: launch.threadgroup,
          outputShapes: launch.outputs.map(\.shape), outputDTypes: [.float32, .float32, .float32])
        return out.map { NativeKernelContractRow1704.doubles($0, .float32) }
      }
    )
  }
}

// MARK: - 6. Leak-Free Per-Layer/Per-Stage `MLX.compile` Cache (`L <= 16`)

/// Model-/layer-owned fixed-shape `MLX.compile(..., shapeless: false)` cache bounded to decode and
/// speculative verify widths (`L <= maxCompiledTokens`).
///
/// Ownership invariant: closures passed to `run(variant:inputs:body:)` MUST capture owning modules
/// via `[unowned self]` or `[weak self]`. Calling `clear()` (on weight updates / `clearFusedProjections()`
/// / model unload) drops all compiled closure references, immediately invoking `CompiledFunction.deinit`
/// -> `mlx_detail_compile_erase` across every thread's C++ `CompileCache`.
final class NativeCompiledDecodeStage<Variant: Hashable & Sendable>: @unchecked Sendable {
  static var maxCompiledTokens: Int { 16 }

  private let lock = NSLock()
  private var stages: [Variant: ([MLXArray]) -> [MLXArray]] = [:]
  private let maxEntries: Int

  init(maxEntries: Int = 24) {
    self.maxEntries = max(1, maxEntries)
  }

  deinit {
    clear()
  }

  func run(
    variant: Variant,
    enabled: Bool,
    inputs: [MLXArray],
    body: @escaping ([MLXArray]) -> [MLXArray]
  ) -> [MLXArray] {
    guard enabled, NativeDecodeHotPathFlags.compiledDecodeStagesEnabled else {
      return body(inputs)
    }
    let fn: ([MLXArray]) -> [MLXArray] = lock.withLock {
      if let hit = stages[variant] {
        return hit
      }
      if stages.count >= maxEntries {
        stages.removeAll(keepingCapacity: true)
      }
      let compiled = MLX.compile(inputs: [], outputs: [], shapeless: false, body)
      stages[variant] = compiled
      return compiled
    }
    return fn(inputs)
  }

  func clear() {
    lock.withLock {
      stages.removeAll()
    }
  }

  var cachedVariantCount: Int {
    lock.withLock { stages.count }
  }
}

// MARK: - Row 1704 Aggregate Specs

enum NativeDecodeHotPathKernelContracts {
  static func row1704ContractSpecs() -> [NativeKernelContractRow1704.KernelSpec] {
    [
      NativeHotPathTopKRouter.row1704ContractSpec(),
      NativeHotPathCausalShortConv.row1704ContractSpec(),
      NativeHotPathWeightedMoESum.row1704ContractSpec(),
      NativeHotPathSinkhornMHC.row1704ContractSpec(),
    ]
  }
}
