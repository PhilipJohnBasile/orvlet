// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Adapted from Osaurus vmlx-swift Glm5Next (MIT); see THIRD-PARTY-NOTICES.md.
// Modified by Orvlet: glm5_next backbone (KDA, absorbed MLA, pooled indexer, mHC, JANGH2/affine MoE)
// with an optional vision tower for the vision loader.

import Foundation
import MLX
import MLXLLM
import MLXLMCommon
import MLXNN
import MLXVLM

// MARK: - Kimi Delta Attention recurrence

/// KDA recurrence: the gated delta rule with a PER KEY CHANNEL decay
/// (`[B, T, H, Dk]`). Per step `S <- S * g; v' = beta (v - S^T k);
/// S <- S + k v'^T; o = S^T q`. The Metal kernel runs the whole segment in one
/// dispatch with an F32 state; decay and beta stay F32 into the kernel.
enum NativeGlm5NextKDA {
  private static let kernel = MLXFast.metalKernel(
    name: "orvlet_glm5_next_kda_v1",
    inputNames: ["q", "k", "v", "g", "beta", "state_in", "T"],
    outputNames: ["y", "state_out"],
    source: """
      auto n = thread_position_in_grid.z;
      auto b_idx = n / H;
      auto h_idx = n % H;
      constexpr int n_per_t = Dk / 32;
      auto q_ = q + b_idx * T * H * Dk + h_idx * Dk;
      auto k_ = k + b_idx * T * H * Dk + h_idx * Dk;
      auto v_ = v + b_idx * T * H * Dv + h_idx * Dv;
      y += b_idx * T * H * Dv + h_idx * Dv;
      auto dk_idx = thread_position_in_threadgroup.x;
      auto dv_idx = thread_position_in_grid.y;
      auto g_ = g + b_idx * T * H * Dk + h_idx * Dk;
      auto beta_ = beta + b_idx * T * H;
      auto i_state = state_in + (n * Dv + dv_idx) * Dk;
      auto o_state = state_out + (n * Dv + dv_idx) * Dk;
      float state[n_per_t];
      for (int i = 0; i < n_per_t; ++i) {
        state[i] = static_cast<float>(i_state[n_per_t * dk_idx + i]);
      }
      for (int t = 0; t < T; ++t) {
        float kv_mem = 0.0f;
        for (int i = 0; i < n_per_t; ++i) {
          auto s_idx = n_per_t * dk_idx + i;
          state[i] = state[i] * static_cast<float>(g_[s_idx]);
          kv_mem += state[i] * static_cast<float>(k_[s_idx]);
        }
        kv_mem = simd_sum(kv_mem);
        auto delta = (static_cast<float>(v_[dv_idx]) - kv_mem) * static_cast<float>(beta_[h_idx]);
        float out = 0.0f;
        for (int i = 0; i < n_per_t; ++i) {
          auto s_idx = n_per_t * dk_idx + i;
          state[i] = state[i] + static_cast<float>(k_[s_idx]) * delta;
          out += state[i] * static_cast<float>(q_[s_idx]);
        }
        out = simd_sum(out);
        if (thread_index_in_simdgroup == 0) { y[dv_idx] = static_cast<InT>(out); }
        q_ += H * Dk;
        k_ += H * Dk;
        v_ += H * Dv;
        y += H * Dv;
        g_ += H * Dk;
        beta_ += H;
      }
      for (int i = 0; i < n_per_t; ++i) {
        o_state[n_per_t * dk_idx + i] = static_cast<float>(state[i]);
      }
      """)

  /// Safe-gate multiplicative decay: `exp(lower * sigmoid(exp(A_log) * (f + dt_bias)))`,
  /// bounded to `(exp(lower), 1)`.
  static func decay(fRaw: MLXArray, aLog: MLXArray, dtBias: MLXArray, lowerBound: Float) -> MLXArray {
    let heads = aLog.dim(0), dk = fRaw.dim(-1)
    let x = fRaw.asType(.float32) + dtBias.reshaped(heads, dk).asType(.float32)
    let a = exp(aLog.asType(.float32)).reshaped(1, 1, heads, 1)
    return exp(MLXArray(lowerBound) * sigmoid(a * x))
  }

  /// One segment through the Metal kernel. `q`, `k`: `[B, T, H, Dk]` (L2
  /// normalized, `q` scaled); `v`: `[B, T, H, Dv]`; `g`: `[B, T, H, Dk]`;
  /// `beta`: `[B, T, H]`; `state`: `[B, H, Dv, Dk]` F32.
  static func update(
    q: MLXArray, k: MLXArray, v: MLXArray, g: MLXArray, beta: MLXArray, state: MLXArray
  ) -> (MLXArray, MLXArray) {
    let b = q.dim(0), t = q.dim(1), h = q.dim(2), dk = q.dim(3), dv = v.dim(3)
    precondition(dk.isMultiple(of: 32), "glm5_next KDA requires 32-aligned key channels")
    let outputs = kernel(
      [q, k, v, g.asType(.float32), beta.asType(.float32), state.asType(.float32), MLXArray(t)],
      template: [("InT", q.dtype), ("Dk", dk), ("Dv", dv), ("H", h)],
      grid: (32, dv, b * h), threadGroup: (32, 4, 1),
      outputShapes: [[b, t, h, dv], [b, h, dv, dk]], outputDTypes: [q.dtype, .float32])
    return (outputs[0], outputs[1])
  }

  /// Step-by-step MLX-ops oracle of `update` (tests only; F32 throughout).
  static func reference(
    q: MLXArray, k: MLXArray, v: MLXArray, g: MLXArray, beta: MLXArray, state: MLXArray
  ) -> (MLXArray, MLXArray) {
    var s = state.asType(.float32)
    var outputs: [MLXArray] = []
    for t in 0..<q.dim(1) {
      let qt = q[0..., t].asType(.float32), kt = k[0..., t].asType(.float32)
      let vt = v[0..., t].asType(.float32), gt = g[0..., t].asType(.float32)
      let bt = beta[0..., t].asType(.float32)
      s = s * gt.expandedDimensions(axis: 2)
      let memory = (s * kt.expandedDimensions(axis: 2)).sum(axis: -1)
      let delta = (vt - memory) * bt.expandedDimensions(axis: -1)
      s = s + delta.expandedDimensions(axis: -1) * kt.expandedDimensions(axis: 2)
      outputs.append((s * qt.expandedDimensions(axis: 2)).sum(axis: -1))
    }
    return (stacked(outputs, axis: 1).asType(q.dtype), s)
  }
}

/// KDA output norm: weighted RMSNorm times an F32 sigmoid gate, cast once.
final class NativeGlm5NextGatedNorm: Module {
  @ParameterInfo(key: "weight") var weight: MLXArray
  let eps: Float

  init(dimensions: Int, eps: Float) {
    self.eps = eps
    _weight.wrappedValue = MLXArray.ones([dimensions])
    super.init()
  }

  func callAsFunction(_ x: MLXArray, gate: MLXArray) -> MLXArray {
    (MLXFast.rmsNorm(x, weight: weight.asType(x.dtype), eps: eps) * sigmoid(gate.asType(.float32)))
      .asType(x.dtype)
  }
}

/// GLM 5.x linear-attention layer (KDA with low-rank f/g gates and three
/// depthwise short convolutions). Cache slot 0 holds the packed q|k|v
/// convolution history, slot 1 the F32 recurrent state.
final class NativeGlm5NextLinearAttention: Module {
  let heads: Int
  let headDim: Int
  let kernelSize: Int
  let lowerBound: Float

  @ModuleInfo(key: "q_proj") var qProj: Linear
  @ModuleInfo(key: "k_proj") var kProj: Linear
  @ModuleInfo(key: "v_proj") var vProj: Linear
  @ModuleInfo(key: "q_conv1d") var qConv: Conv1d
  @ModuleInfo(key: "k_conv1d") var kConv: Conv1d
  @ModuleInfo(key: "v_conv1d") var vConv: Conv1d
  @ParameterInfo(key: "A_log") var aLog: MLXArray
  @ParameterInfo(key: "dt_bias") var dtBias: MLXArray
  @ModuleInfo(key: "f_a_proj") var fAProj: Linear
  @ModuleInfo(key: "f_b_proj") var fBProj: Linear
  @ModuleInfo(key: "b_proj") var bProj: Linear
  @ModuleInfo(key: "g_a_proj") var gAProj: Linear
  @ModuleInfo(key: "g_b_proj") var gBProj: Linear
  @ModuleInfo(key: "o_norm") var oNorm: NativeGlm5NextGatedNorm
  @ModuleInfo(key: "o_proj") var oProj: Linear

  init(_ c: NativeGlm5NextContract) {
    heads = c.linearHeads
    headDim = c.linearHeadDim
    kernelSize = c.convolutionKernel
    lowerBound = c.gateLowerBound
    let width = c.linearHeads * c.linearHeadDim, hidden = c.hiddenSize, taps = c.convolutionKernel
    let conv = {
      Conv1d(
        inputChannels: width, outputChannels: width, kernelSize: taps, stride: 1,
        padding: 0, dilation: 1, groups: width, bias: false)
    }
    _qProj.wrappedValue = Linear(hidden, width, bias: false)
    _kProj.wrappedValue = Linear(hidden, width, bias: false)
    _vProj.wrappedValue = Linear(hidden, width, bias: false)
    _qConv.wrappedValue = conv()
    _kConv.wrappedValue = conv()
    _vConv.wrappedValue = conv()
    _aLog.wrappedValue = MLXArray.zeros([heads])
    _dtBias.wrappedValue = MLXArray.zeros([width])
    _fAProj.wrappedValue = Linear(hidden, headDim, bias: false)
    _fBProj.wrappedValue = Linear(headDim, width, bias: false)
    _bProj.wrappedValue = Linear(hidden, heads, bias: false)
    _gAProj.wrappedValue = Linear(hidden, headDim, bias: false)
    _gBProj.wrappedValue = Linear(headDim, width, bias: false)
    _oNorm.wrappedValue = NativeGlm5NextGatedNorm(dimensions: headDim, eps: c.rmsNormEps)
    _oProj.wrappedValue = Linear(width, hidden, bias: false)
    super.init()
  }

  func callAsFunction(_ x: MLXArray, cache: ArraysCache?) -> MLXArray {
    let b = x.dim(0), t = x.dim(1), width = heads * headDim
    let mixed = concatenated([qProj(x), kProj(x), vProj(x)], axis: -1)
    let history = kernelSize - 1
    let convState = cache?[0] ?? MLXArray.zeros([b, history, 3 * width], dtype: mixed.dtype)
    let convInput = concatenated([convState.asType(mixed.dtype), mixed], axis: 1)
    var q = silu(qConv(convInput[0..., 0..., ..<width])).reshaped(b, t, heads, headDim)
    var k = silu(kConv(convInput[0..., 0..., width..<(2 * width)])).reshaped(b, t, heads, headDim)
    let v = silu(vConv(convInput[0..., 0..., (2 * width)...])).reshaped(b, t, heads, headDim)
    // Per-head L2 norm (eps 1e-6 on the sum of squares) as an unweighted
    // RMSNorm with eps / D; q also carries the 1/sqrt(D) attention scale.
    let inverse = pow(Float(headDim), -0.5), eps = Float(1e-6) / Float(headDim)
    q = MLXArray(inverse * inverse).asType(q.dtype) * MLXFast.rmsNorm(q, weight: .mlxNone, eps: eps)
    k = MLXArray(inverse).asType(k.dtype) * MLXFast.rmsNorm(k, weight: .mlxNone, eps: eps)
    let g = NativeGlm5NextKDA.decay(
      fRaw: fBProj(fAProj(x)).reshaped(b, t, heads, headDim), aLog: aLog, dtBias: dtBias,
      lowerBound: lowerBound)
    let beta = sigmoid(bProj(x).asType(.float32))
    let state = cache?[1] ?? MLXArray.zeros([b, heads, headDim, headDim], dtype: .float32)
    let (y, next) = NativeGlm5NextKDA.update(q: q, k: k, v: v, g: g, beta: beta, state: state)
    if let cache {
      cache[0] = convInput[0..., (convInput.dim(1) - history)..., 0...]
      cache[1] = next
      cache.offset += t
    }
    let gate = gBProj(gAProj(x)).reshaped(b, t, heads, headDim)
    return oProj(oNorm(y.asType(x.dtype), gate: gate).reshaped(b, t, -1))
  }
}

// MARK: - Latent + indexer cache

/// Transactional cache of one sparse-attention layer: the shared MLA latent
/// (`[B, 1, N, kv_lora_rank]`, values a 1-wide stub) and the indexer's packed
/// rows (`[B, N, 2 * index_head_dim + 1]`: key, pool-gate score, validity),
/// appended, trimmed, copied and restored together so selection never indexes
/// a different position than the latent it gathers.
final class NativeGlm5NextIndexedCache: KVCache {
  static let identifier = "glm5-next-latent-indexer-v1"
  private var kv = KVCacheSimple()
  private var packedStorage: MLXArray?
  private(set) var indexCount = 0

  init() {}

  var offset: Int { kv.offset }
  var maxSize: Int? { nil }

  func innerState() -> [MLXArray] { kv.innerState() + [packedStorage].compactMap { $0 } }

  /// Appends this segment's indexer rows (before its latent) and returns the
  /// whole packed history.
  func appendIndexer(_ rows: MLXArray) -> MLXArray {
    precondition(indexCount == kv.offset, "glm5_next indexer lane is out of step with its latent")
    precondition(rows.ndim == 3, "glm5_next indexer rows must be [B, T, width]")
    let previous = indexCount, end = previous + rows.dim(1)
    if let storage = packedStorage {
      precondition(
        storage.dim(0) == rows.dim(0) && storage.dim(2) == rows.dim(2),
        "glm5_next indexer geometry changed")
    }
    if packedStorage == nil || end > packedStorage!.dim(1) || packedStorage!.dtype != rows.dtype {
      let step = max(1, kv.step)
      let capacity = (rows.dim(1) + step - 1) / step * step
      let fresh = MLXArray.zeros([rows.dim(0), capacity, rows.dim(2)], dtype: rows.dtype)
      if let storage = packedStorage, previous > 0 {
        packedStorage = concatenated(
          [storage[0..., ..<previous, 0...].asType(rows.dtype), fresh], axis: 1)
      } else {
        packedStorage = fresh
      }
    }
    packedStorage![0..., previous..<end, 0...] = rows
    indexCount = end
    return packedStorage![0..., ..<end, 0...]
  }

  /// Appends the segment's latent and returns the whole latent history.
  func appendLatent(_ latent: MLXArray) -> MLXArray {
    precondition(
      latent.ndim == 4 && latent.dim(1) == 1 && indexCount == kv.offset + latent.dim(2),
      "glm5_next latent must follow its indexer rows")
    let stub = MLXArray.zeros([latent.dim(0), 1, latent.dim(2), 1], dtype: latent.dtype)
    return kv.update(keys: latent, values: stub).0
  }

  func update(keys: MLXArray, values: MLXArray) -> (MLXArray, MLXArray) {
    preconditionFailure("glm5_next caches append the indexer rows and the latent transactionally")
  }

  var state: [MLXArray] {
    get {
      let pair = kv.state
      guard pair.count == 2, let packedStorage else { return [] }
      return pair + [packedStorage[0..., ..<indexCount, 0...]]
    }
    set {
      guard !newValue.isEmpty else {
        kv = KVCacheSimple()
        packedStorage = nil
        indexCount = 0
        return
      }
      precondition(
        newValue.count == 3 && newValue[0].ndim == 4 && newValue[0].dim(1) == 1
          && newValue[1].ndim == 4 && newValue[2].ndim == 3
          && newValue[2].dim(1) == newValue[0].dim(2) && newValue[2].dim(0) == newValue[0].dim(0),
        "invalid glm5_next cache state")
      kv.state = [newValue[0], newValue[1]]
      packedStorage = newValue[2]
      indexCount = newValue[2].dim(1)
    }
  }

  var metaState: [String] {
    get { [Self.identifier] }
    set { precondition(newValue == [Self.identifier], "invalid glm5_next cache metadata") }
  }

  var isTrimmable: Bool { true }

  @discardableResult
  func trim(_ n: Int) -> Int {
    let trimmed = kv.trim(n)
    indexCount -= trimmed
    return trimmed
  }

  func makeMask(n: Int, windowSize: Int?, returnArray: Bool) -> MLXFast.ScaledDotProductAttentionMaskMode {
    n > 1 ? .causal : .none
  }

  func copy() -> any KVCache {
    let result = NativeGlm5NextIndexedCache()
    result.kv = kv.copy() as! KVCacheSimple
    result.packedStorage = packedStorage.map { $0[0..., ..<indexCount, 0...] * 1 }
    result.indexCount = indexCount
    return result
  }
}

// MARK: - Indexer

/// Learned sparse-key indexer with key-pool compression: one shared key head
/// (`wk` + `k_norm`), queries from the attention's low-rank trunk (`wq_b`),
/// per-head weights (`weights_proj`), and a learned per-channel softmax over
/// each pool of `index_kpool` keys (`_gate` score plus `_ape` slot code).
/// Pools are laid out from position 0 because this producer never pads.
final class NativeGlm5NextIndexer: Module {
  let heads: Int
  let headDim: Int
  let topK: Int
  let pool: Int

  @ModuleInfo(key: "wq_b") var wqB: Linear
  @ModuleInfo(key: "wk") var wk: Linear
  @ModuleInfo(key: "k_norm") var kNorm: LayerNorm
  @ModuleInfo(key: "weights_proj") var weightsProj: Linear
  @ParameterInfo(key: "index_kpool_compress_ape") var poolCode: MLXArray
  @ParameterInfo(key: "index_kpool_compress_gate") var poolGate: MLXArray

  init(_ c: NativeGlm5NextContract) {
    heads = c.indexHeads
    headDim = c.indexHeadDim
    topK = c.indexTopK
    pool = c.indexPool
    _wqB.wrappedValue = Linear(c.qLoraRank, heads * headDim, bias: false)
    _wk.wrappedValue = Linear(c.hiddenSize, headDim, bias: false)
    _kNorm.wrappedValue = LayerNorm(dimensions: headDim)
    _weightsProj.wrappedValue = Linear(c.hiddenSize, heads, bias: false)
    _poolCode.wrappedValue = MLXArray.zeros([pool, headDim])
    _poolGate.wrappedValue = MLXArray.zeros([headDim, c.hiddenSize])
    super.init()
  }

  /// This segment's packed rows `[B, T, 2 * headDim + 1]`.
  func rows(_ hidden: MLXArray) -> MLXArray {
    let k = kNorm(wk(hidden))
    let gate = matmul(hidden, poolGate.transposed()).asType(k.dtype)
    let valid = MLXArray.ones([hidden.dim(0), hidden.dim(1), 1], dtype: k.dtype)
    return concatenated([k, gate, valid], axis: -1)
  }

  /// Raw token indices each query may attend to, `[B, S, topK + pool - 1]`
  /// Int32 with -1 for "none": the top `topK / pool` complete, visible pools
  /// plus the incomplete visible tail.
  func select(packed: MLXArray, qResid: MLXArray, hidden: MLXArray, queryOffset: Int) -> MLXArray {
    let b = packed.dim(0), n = packed.dim(1), s = hidden.dim(1)
    let keys = packed[.ellipsis, ..<headDim]
    let gate = packed[.ellipsis, headDim..<(2 * headDim)]
    let validKeys = packed[.ellipsis, 2 * headDim] .!= MLXArray(Float(0)).asType(packed.dtype)

    let poolCount = (n + pool - 1) / pool
    let poolIndices = arange(poolCount * pool, dtype: .int32).reshaped(poolCount, pool)
    let safe = clip(poolIndices, min: MLXArray(Int32(0)), max: MLXArray(Int32(n - 1))).reshaped(-1)
    let groupedKeys = take(keys, safe, axis: 1).reshaped(b, poolCount, pool, headDim)
    let groupedGate = take(gate, safe, axis: 1).reshaped(b, poolCount, pool, headDim)
    let groupedValid = take(validKeys, safe, axis: 1).reshaped(b, poolCount, pool)
      .&& (poolIndices .< MLXArray(Int32(n)))
    let poolValid = groupedValid.all(axis: -1)

    // Learned weighted average per feature channel over the pool members.
    let dtype = packed.dtype
    var logits = groupedGate + poolCode.asType(dtype)[.newAxis, .newAxis]
    logits = MLX.where(
      groupedValid.expandedDimensions(axis: -1), logits,
      MLXArray(-Float.greatestFiniteMagnitude).asType(dtype))
    var probabilities = softmax(logits, axis: 2, precise: true)
    probabilities = MLX.where(isNaN(probabilities), MLXArray(Float(0)).asType(dtype), probabilities)
    let pooled = (probabilities * groupedKeys).sum(axis: 2)

    // ReLU(q . pool / sqrt(D)) weighted across heads.
    let q = wqB(qResid).reshaped(b, s, heads, headDim)
    var scores = matmul(q.asType(dtype), pooled.swappedAxes(-1, -2).expandedDimensions(axis: 1))
      .asType(.float32)
    scores = maximum(scores * (1 / sqrt(Float(headDim))), MLXArray(Float(0)))
    let weights = weightsProj(hidden).asType(.float32) * (1 / sqrt(Float(heads)))
    var indexScores = matmul(weights.expandedDimensions(axis: -2), scores).squeezed(axis: -2)

    // A pool is a candidate only when its last token is visible.
    let causal = arange(n, dtype: .int32)[.newAxis, 0...]
      .<= (arange(s, dtype: .int32) + MLXArray(Int32(queryOffset)))[0..., .newAxis]
    let visible = causal[.newAxis] .&& validKeys[0..., .newAxis, 0...]
    let poolEnd = clip(
      poolIndices[0..., pool - 1], min: MLXArray(Int32(0)), max: MLXArray(Int32(n - 1)))
    let candidates = take(visible, poolEnd, axis: -1) .&& poolValid.expandedDimensions(axis: 1)
    indexScores = MLX.where(candidates, indexScores, MLXArray(-Float.greatestFiniteMagnitude))

    let selectCount = min(topK / pool, poolCount)
    let selected = argSort(-indexScores, axis: -1)[.ellipsis, ..<selectCount]
    let selectedValid = takeAlong(candidates, selected, axis: -1)
    var expanded = take(poolIndices, selected, axis: 0).reshaped(b, s, selectCount * pool)
    let keep = repeated(selectedValid.expandedDimensions(axis: -1), count: pool, axis: -1)
      .reshaped(b, s, selectCount * pool)
    expanded = MLX.where(keep, expanded, MLXArray(Int32(-1)))

    let width = topK + pool - 1
    if pool > 1 {
      // Tokens after the last complete visible pool.
      let visibleCount = visible.asType(.int32).sum(axis: -1)
      let tailCount = visibleCount % MLXArray(Int32(pool))
      let offsets = arange(pool - 1, dtype: .int32)
      var tail = (visibleCount - tailCount).expandedDimensions(axis: -1) + offsets
      let within = offsets[.newAxis, .newAxis, 0...] .< tailCount.expandedDimensions(axis: -1)
      tail = MLX.where(within .&& (tail .< MLXArray(Int32(n))), tail, MLXArray(Int32(-1)))
      expanded = concatenated([expanded, tail], axis: -1)
    }
    if expanded.dim(-1) < width {
      expanded = concatenated(
        [expanded, MLXArray.full([b, s, width - expanded.dim(-1)], values: MLXArray(Int32(-1)))],
        axis: -1)
    }
    return expanded[.ellipsis, ..<width]
  }
}

// MARK: - Sparse attention (MLA without RoPE)

/// Thread-safe load-time derived arrays; weight updates clear them.
final class NativeGlm5NextDerived: @unchecked Sendable {
  private let lock = NSLock()
  private var stored: (MLXArray, MLXArray)?
  func clear() { lock.withLock { stored = nil } }
  func value(_ make: () -> (MLXArray, MLXArray)) -> (MLXArray, MLXArray) {
    lock.withLock {
      if let stored { return stored }
      let made = make()
      stored = made
      return made
    }
  }
}

/// DeepSeek-style MLA with `qk_rope_head_dim == 0`, caching only the shared
/// `kv_a` latent. Dense prefill re-expands the latent with `kv_b_proj`;
/// decode and sparse steps attend in latent space (`W_k` folded into the
/// query, `W_v` into the output) over the indexer's gathered rows.
final class NativeGlm5NextSparseAttention: Module {
  let heads: Int
  let nope: Int
  let valueDim: Int
  let scale: Float
  private let factors = NativeGlm5NextDerived()

  @ModuleInfo(key: "q_a_proj") var qAProj: Linear
  @ModuleInfo(key: "q_a_layernorm") var qANorm: RMSNorm
  @ModuleInfo(key: "q_b_proj") var qBProj: Linear
  @ModuleInfo(key: "kv_a_proj_with_mqa") var kvAProj: Linear
  @ModuleInfo(key: "kv_a_layernorm") var kvANorm: RMSNorm
  @ModuleInfo(key: "kv_b_proj") var kvBProj: Linear
  @ModuleInfo(key: "o_proj") var oProj: Linear
  @ModuleInfo(key: "indexer") var indexer: NativeGlm5NextIndexer

  /// Rows gathered per tile bound the transient of the sparse path.
  static let gatherElementBudget = 268_435_456

  init(_ c: NativeGlm5NextContract) {
    heads = c.attentionHeads
    nope = c.qkNopeHeadDim
    valueDim = c.valueHeadDim
    scale = pow(Float(nope), -0.5)
    _qAProj.wrappedValue = Linear(c.hiddenSize, c.qLoraRank, bias: false)
    _qANorm.wrappedValue = RMSNorm(dimensions: c.qLoraRank, eps: c.rmsNormEps)
    _qBProj.wrappedValue = Linear(c.qLoraRank, heads * nope, bias: false)
    _kvAProj.wrappedValue = Linear(c.hiddenSize, c.kvLoraRank, bias: false)
    _kvANorm.wrappedValue = RMSNorm(dimensions: c.kvLoraRank, eps: c.rmsNormEps)
    _kvBProj.wrappedValue = Linear(c.kvLoraRank, heads * (nope + valueDim), bias: false)
    _oProj.wrappedValue = Linear(heads * valueDim, c.hiddenSize, bias: false)
    _indexer.wrappedValue = NativeGlm5NextIndexer(c)
    super.init()
  }

  @discardableResult
  override func update(
    parameters: ModuleParameters, verify: VerifyUpdate, path: [String] = [],
    modulePath: [String] = []
  ) throws -> Self {
    if parameters["kv_b_proj"] != nil { factors.clear() }
    return try super.update(parameters: parameters, verify: verify, path: path, modulePath: modulePath)
  }

  /// Dequantized per-head `kv_b_proj` halves `[H, nope, rank]` and `[H, v, rank]`.
  private func kvFactors() -> (MLXArray, MLXArray) {
    factors.value {
      var w = kvBProj.weight
      if let q = kvBProj as? QuantizedLinear {
        w = dequantized(
          w, scales: q.scales, biases: q.biases, groupSize: q.groupSize, bits: q.bits, mode: q.mode)
      }
      w = w.reshaped(heads, nope + valueDim, -1)
      let k = w[0..., ..<nope, 0...], v = w[0..., nope..., 0...]
      eval(k, v)
      return (k, v)
    }
  }

  func callAsFunction(_ x: MLXArray, cache: NativeGlm5NextIndexedCache?) -> MLXArray {
    let b = x.dim(0), t = x.dim(1)
    let past = cache?.offset ?? 0
    let qResid = qANorm(qAProj(x))
    let rows = indexer.rows(x)
    let packed = cache?.appendIndexer(rows) ?? rows
    // At or below index_topk every pool plus the tail is selected, which is
    // exactly causal attention; selection runs only past it.
    let selected =
      past + t > indexer.topK
      ? indexer.select(packed: packed, qResid: qResid, hidden: x, queryOffset: past) : nil

    let q = qBProj(qResid).reshaped(b, t, heads, nope).transposed(0, 2, 1, 3)
    var latent = kvANorm(kvAProj(x)).expandedDimensions(axis: 1)
    if let cache { latent = cache.appendLatent(latent) }
    let total = latent.dim(2)

    let out: MLXArray
    if t > 1, selected == nil {
      let kv = kvBProj(latent[0..., 0]).reshaped(b, total, heads, nope + valueDim)
        .transposed(0, 2, 1, 3)
      out = MLXFast.scaledDotProductAttention(
        queries: q, keys: kv[.ellipsis, ..<nope], values: kv[.ellipsis, nope...],
        scale: scale, mask: .causal)
    } else {
      let (wk, wv) = kvFactors()
      let qEff = matmul(q, wk.expandedDimensions(axis: 0).asType(q.dtype))
      let attended: MLXArray
      if let selected {
        attended = gatherAttention(queries: qEff, latent: latent, indices: selected, past: past)
      } else {
        attended = MLXFast.scaledDotProductAttention(
          queries: qEff, keys: latent, values: latent, scale: scale, mask: .none)
      }
      out = matmul(attended, wv.expandedDimensions(axis: 0).swappedAxes(-1, -2).asType(attended.dtype))
    }
    return oProj(out.transposed(0, 2, 1, 3).reshaped(b, t, heads * valueDim))
  }

  /// Each query row becomes a batch element over its own gathered latent rows;
  /// causality and validity are enforced by an additive bias.
  private func gatherAttention(
    queries: MLXArray, latent: MLXArray, indices: MLXArray, past: Int
  ) -> MLXArray {
    let b = queries.dim(0), h = queries.dim(1), s = queries.dim(2), rank = queries.dim(3)
    let k = indices.dim(-1)
    let flat = latent[0..., 0]
    let total = flat.dim(1)
    let tile = max(1, min(s, Self.gatherElementBudget / max(k * rank, 1)))
    var outputs: [MLXArray] = []
    var start = 0
    while start < s {
      let stop = min(start + tile, s), rows = stop - start
      let idx = indices[0..., start..<stop]
      let valid = (idx .>= MLXArray(Int32(0))) .&& (idx .< MLXArray(Int32(total)))
      let safe = MLX.where(valid, idx, MLXArray(Int32(0)))
      let offsets = (arange(b, dtype: .int32) * MLXArray(Int32(total))).reshaped(b, 1)
      let flatIndex = (safe.reshaped(b, rows * k) + offsets).reshaped(-1)
      let keys = take(flat.reshaped(b * total, rank), flatIndex, axis: 0).reshaped(b * rows, 1, k, rank)
      let q = queries[0..., 0..., start..<stop].transposed(0, 2, 1, 3).reshaped(b * rows, 1, h, rank)
      let position = (arange(rows, dtype: .int32) + MLXArray(Int32(start + past))).reshaped(1, rows, 1)
      let allowed = valid .&& (idx .<= position)
      let bias = MLX.where(allowed, MLXArray(Float(0)), MLXArray(-Float.greatestFiniteMagnitude))
        .reshaped(b * rows, 1, 1, k).asType(q.dtype)
      let attended = MLXFast.scaledDotProductAttention(
        queries: q, keys: keys, values: keys, scale: scale, mask: .array(bias))
      outputs.append(attended.reshaped(b, rows, h, rank).transposed(0, 2, 1, 3))
      start = stop
    }
    return outputs.count == 1 ? outputs[0] : concatenated(outputs, axis: 2)
  }
}

// MARK: - Feed-forward

enum NativeGlm5NextActivation {
  /// `silu(min(gate, limit)) * clip(up, -limit, limit)`, bounds in operand dtype.
  static func clampedSwiGLU(gate: MLXArray, up: MLXArray, limit: Float?) -> MLXArray {
    guard let limit else { return silu(gate) * up }
    let bound = MLXArray(limit).asType(up.dtype)
    return silu(minimum(gate, MLXArray(limit).asType(gate.dtype))) * clip(up, min: -bound, max: bound)
  }
}

final class NativeGlm5NextMLP: Module, UnaryLayer {
  let limit: Float?
  @ModuleInfo(key: "gate_proj") var gate: Linear
  @ModuleInfo(key: "up_proj") var up: Linear
  @ModuleInfo(key: "down_proj") var down: Linear

  init(hidden: Int, intermediate: Int, limit: Float?) {
    self.limit = limit
    _gate.wrappedValue = Linear(hidden, intermediate, bias: false)
    _up.wrappedValue = Linear(hidden, intermediate, bias: false)
    _down.wrappedValue = Linear(intermediate, hidden, bias: false)
    super.init()
  }

  func callAsFunction(_ x: MLXArray) -> MLXArray {
    down(NativeGlm5NextActivation.clampedSwiGLU(gate: gate(x), up: up(x), limit: limit))
  }
}

/// Routed experts that compute the router-weighted sum.
protocol NativeGlm5NextRoutedExperts: Module {
  func callRouted(_ input: MLXArray, indices: MLXArray, scores: MLXArray) -> MLXArray
}

/// Ordinary MLX routed experts (`SwitchLinear`, quantized to affine by the
/// loader when the checkpoint carries scales) with the clamped SwiGLU.
final class NativeGlm5NextSwitchGLU: Module, NativeGlm5NextRoutedExperts {
  let limit: Float?
  @ModuleInfo(key: "gate_proj") var gate: SwitchLinear
  @ModuleInfo(key: "up_proj") var up: SwitchLinear
  @ModuleInfo(key: "down_proj") var down: SwitchLinear

  init(_ c: NativeGlm5NextContract) {
    limit = c.swigluLimit
    _gate.wrappedValue = SwitchLinear(
      inputDims: c.hiddenSize, outputDims: c.expertDimensions, numExperts: c.expertCount, bias: false)
    _up.wrappedValue = SwitchLinear(
      inputDims: c.hiddenSize, outputDims: c.expertDimensions, numExperts: c.expertCount, bias: false)
    _down.wrappedValue = SwitchLinear(
      inputDims: c.expertDimensions, outputDims: c.hiddenSize, numExperts: c.expertCount, bias: false)
    super.init()
    self.train(false)
  }

  func callRouted(_ input: MLXArray, indices: MLXArray, scores: MLXArray) -> MLXArray {
    let width = input.dim(-1), routes = indices.dim(-1), tokens = input.size / width
    let flatIds = indices.reshaped(-1)
    var x = input.reshaped(tokens, 1, 1, width)
    var ids = indices.reshaped(tokens, routes)
    var inverse: MLXArray?
    let sort = flatIds.size >= 64
    if sort {
      // Expert-sorted rows let gatherMM stream each expert's weights once.
      if let packed = NativeMoEPrefillPacking.pack(
        input.reshaped(tokens, width), indices: ids, layout: .glm5NextSwitch, training: training
      ) {
        inverse = packed.inverse
        x = packed.input.reshaped(-1, 1, 1, width)
        ids = packed.ids.reshaped(-1, 1)
      } else {
        let order = argSort(flatIds)
        inverse = argSort(order)
        x = take(input.reshaped(tokens, width), floorDivide(order, MLXArray(UInt32(routes))), axis: 0)
          .reshaped(-1, 1, 1, width)
        ids = take(flatIds, order).reshaped(-1, 1)
      }
    }
    let h = NativeGlm5NextActivation.clampedSwiGLU(
      gate: gate(x, ids, sortedIndices: sort), up: up(x, ids, sortedIndices: sort), limit: limit)
    var y = down(h, ids, sortedIndices: sort)
    if let inverse { y = take(y.reshaped(-1, width), inverse, axis: 0) }
    let routed = y.reshaped(tokens, routes, width)
    let weighted = NativeHotPathWeightedMoESum.reduce(
      experts: routed, weights: scores.reshaped(tokens, routes), outputDType: input.dtype)
    return weighted.reshaped(input.shape)
  }
}

/// JANGH2 codebook banks for one glm5_next `switch_mlp`, computed by the
/// shared Metal decode (fused gate/up with the SwiGLU clamp + weighted down)
/// and expert-run prefill kernels.
final class NativeGlm5NextJANGHExperts: Module, NativeGlm5NextRoutedExperts {
  @ModuleInfo(key: "gate_proj") var gate: NativeJANGHProjection
  @ModuleInfo(key: "up_proj") var up: NativeJANGHProjection
  @ModuleInfo(key: "down_proj") var down: NativeJANGHProjection
  private let block: NativeJANGHRoutedBlock
  private let hidden: Int

  init(banks: NativeJANGHFormatContract, layer: Int, c: NativeGlm5NextContract) throws {
    let parent = "model.layers.\(layer).mlp.switch_mlp"
    func bits(_ role: String) throws -> Int {
      guard let projection = banks.projections[parent + "." + role] else {
        throw NativeJANGHMetadata.invalid("missing JANGH projection \(parent).\(role)")
      }
      return projection.bits
    }
    _gate.wrappedValue = NativeJANGHProjection(
      experts: c.expertCount, input: c.hiddenSize, output: c.expertDimensions, bits: try bits("gate_proj"))
    _up.wrappedValue = NativeJANGHProjection(
      experts: c.expertCount, input: c.hiddenSize, output: c.expertDimensions, bits: try bits("up_proj"))
    _down.wrappedValue = NativeJANGHProjection(
      experts: c.expertCount, input: c.expertDimensions, output: c.hiddenSize, bits: try bits("down_proj"))
    hidden = c.hiddenSize
    block = try NativeJANGHRoutedBlock(
      contract: banks, parentModule: parent, gate: _gate.wrappedValue, up: _up.wrappedValue,
      down: _down.wrappedValue, hiddenDimensions: c.hiddenSize, activationLimit: c.swigluLimit)
    super.init()
    self.train(false)
  }

  func callRouted(_ input: MLXArray, indices: MLXArray, scores: MLXArray) -> MLXArray {
    let tokens = input.size / hidden, routes = indices.dim(-1)
    precondition(
      input.dim(-1) == hidden && indices.shape == scores.shape && indices.size == tokens * routes,
      "JANGH routed input does not match the admitted glm5_next architecture")
    do {
      return try block.routed(
        input.reshaped(tokens, hidden), indices: indices.reshaped(tokens, routes).asType(.uint32),
        scores: scores.reshaped(tokens, routes).asType(.float32), outputDType: input.dtype, training: training
      ).reshaped(input.shape)
    } catch {
      // Module forwards are non-throwing; fail closed via the request latch instead of aborting.
      NativeForwardFailureLatch.recordCurrent(
        code: "provider_failure",
        message: "JANGH routed execution rejected an admitted glm5_next bank: \(error)")
      return MLXArray.zeros(input.shape, dtype: input.dtype)
    }
  }
}

/// Router weight (`mlp.gate.weight`, never quantized).
final class NativeGlm5NextRouter: Module {
  @ParameterInfo(key: "weight") var weight: MLXArray
  init(experts: Int, hidden: Int) {
    _weight.wrappedValue = MLXArray.zeros([experts, hidden])
    super.init()
  }
}

/// `noaux_tc` sigmoid routing: the correction bias (a sibling of `gate`)
/// shifts the CHOICE only; weights come from the unshifted scores, are
/// optionally normalized and then scaled. The shared expert is always on.
final class NativeGlm5NextMoE: Module, UnaryLayer {
  let routes: Int
  let normalize: Bool
  let scaling: Float
  @ParameterInfo(key: "e_score_correction_bias") var correction: MLXArray
  @ModuleInfo(key: "gate") var router: NativeGlm5NextRouter
  @ModuleInfo(key: "switch_mlp") var experts: Module
  @ModuleInfo(key: "shared_experts") var shared: NativeGlm5NextMLP

  init(
    _ c: NativeGlm5NextContract, banks: NativeGlm5NextJANGHExperts?,
    paged: NativeGlm5NextPagedExperts? = nil
  ) {
    routes = c.routes
    normalize = c.normalizeRoutes
    scaling = c.routedScalingFactor
    _correction.wrappedValue = MLXArray.zeros([c.expertCount])
    _router.wrappedValue = NativeGlm5NextRouter(experts: c.expertCount, hidden: c.hiddenSize)
    _experts.wrappedValue = paged ?? banks ?? NativeGlm5NextSwitchGLU(c)
    _shared.wrappedValue = NativeGlm5NextMLP(
      hidden: c.hiddenSize, intermediate: c.expertDimensions * c.sharedExperts, limit: c.swigluLimit)
    super.init()
  }

  func callAsFunction(_ x: MLXArray) -> MLXArray {
    let logits = matmul(x, router.weight.transposed().asType(x.dtype))
    let (indices, scoresF32) = NativeHotPathTopKRouter.route(
      logits: logits, bias: correction, topK: routes,
      scoreMode: .sigmoid, normalize: routes > 1 && normalize, routeScale: scaling)
    let scores = scoresF32.asType(x.dtype)
    let routed = (experts as! any NativeGlm5NextRoutedExperts).callRouted(x, indices: indices, scores: scores)
    return routed + shared(x)
  }
}

// MARK: - Hyper-connections and decoder

/// Manifold hyper-connection (`attn_hc` / `ffn_hc`): the DeepSeek V4 Sinkhorn
/// collapse/expand with GLM's distinct `hc_eps` and `rms_norm_eps`.
final class NativeGlm5NextHyperConnection: Module {
  let iterations: Int
  let eps: Float
  let normEps: Float
  @ParameterInfo(key: "fn") var fn: MLXArray
  @ParameterInfo(key: "scale") var scale: MLXArray
  @ParameterInfo(key: "base") var base: MLXArray

  init(_ c: NativeGlm5NextContract) {
    iterations = c.hcSinkhornIterations
    eps = c.hcEps
    normEps = c.rmsNormEps
    let mix = (2 + c.hcMult) * c.hcMult
    _fn.wrappedValue = MLXArray.zeros([mix, c.hcMult * c.hiddenSize])
    _scale.wrappedValue = MLXArray.zeros([3])
    _base.wrappedValue = MLXArray.zeros([mix])
    super.init()
  }

  func callAsFunction(_ h: MLXArray, block: (MLXArray) -> MLXArray) -> MLXArray {
    let (x, post, comb) = NativeDeepseekV4Math.hcPreGraph(
      x: h, fn: fn, base: base, scale: scale, eps: eps, iters: iterations, normEps: normEps)
    return NativeDeepseekV4Math.hcExpand(post: post, out: block(x), comb: comb, residual: h)
  }
}

final class NativeGlm5NextDecoderLayer: Module {
  @ModuleInfo(key: "input_layernorm") var inputNorm: RMSNorm
  @ModuleInfo(key: "post_attention_layernorm") var postNorm: RMSNorm
  @ModuleInfo(key: "self_attn") var attention: Module
  @ModuleInfo(key: "mlp") var feedForward: Module
  @ModuleInfo(key: "attn_hc") var attentionHC: NativeGlm5NextHyperConnection
  @ModuleInfo(key: "ffn_hc") var feedForwardHC: NativeGlm5NextHyperConnection

  init(
    _ c: NativeGlm5NextContract, layer: Int, banks: NativeJANGHFormatContract?,
    paged: NativeGreenBitPagedPackage? = nil
  ) throws {
    _inputNorm.wrappedValue = RMSNorm(dimensions: c.hiddenSize, eps: c.rmsNormEps)
    _postNorm.wrappedValue = RMSNorm(dimensions: c.hiddenSize, eps: c.rmsNormEps)
    switch c.attentionKinds[layer] {
    case .linear: _attention.wrappedValue = NativeGlm5NextLinearAttention(c)
    case .sparse: _attention.wrappedValue = NativeGlm5NextSparseAttention(c)
    }
    switch c.feedForwardKinds[layer] {
    case .dense:
      _feedForward.wrappedValue = NativeGlm5NextMLP(
        hidden: c.hiddenSize, intermediate: c.intermediateSize, limit: c.swigluLimit)
    case .sparse:
      _feedForward.wrappedValue = NativeGlm5NextMoE(
        c, banks: try banks.map { try NativeGlm5NextJANGHExperts(banks: $0, layer: layer, c: c) },
        paged: try paged.map { try NativeGlm5NextPagedExperts(package: $0, layer: layer, c: c) })
    }
    _attentionHC.wrappedValue = NativeGlm5NextHyperConnection(c)
    _feedForwardHC.wrappedValue = NativeGlm5NextHyperConnection(c)
    super.init()
  }

  func callAsFunction(_ h: MLXArray, cache: KVCache?) -> MLXArray {
    let attended = attentionHC(h) { x in
      let normed = inputNorm(x)
      if let linear = attention as? NativeGlm5NextLinearAttention {
        return linear(normed, cache: cache as? ArraysCache)
      }
      return (attention as! NativeGlm5NextSparseAttention)(
        normed, cache: cache as? NativeGlm5NextIndexedCache)
    }
    return feedForwardHC(attended) { x in (feedForward as! UnaryLayer)(postNorm(x)) }
  }
}

final class NativeGlm5NextTextModel: Module {
  @ModuleInfo(key: "embed_tokens") var embedding: Embedding
  @ModuleInfo(key: "layers") var layers: [NativeGlm5NextDecoderLayer]
  @ModuleInfo(key: "norm") var norm: RMSNorm

  init(
    _ c: NativeGlm5NextContract, banks: NativeJANGHFormatContract?,
    paged: NativeGreenBitPagedPackage? = nil
  ) throws {
    _embedding.wrappedValue = Embedding(embeddingCount: c.vocabularySize, dimensions: c.hiddenSize)
    _layers.wrappedValue = try (0..<c.layerCount).map {
      try NativeGlm5NextDecoderLayer(c, layer: $0, banks: banks, paged: paged)
    }
    _norm.wrappedValue = RMSNorm(dimensions: c.hiddenSize, eps: c.rmsNormEps)
    super.init()
  }
}

// MARK: - Model

/// Text-only GLM 5.x (`glm5_next`): KDA linear attention interleaved with
/// rotary-free MLA plus a pooled sparse indexer, `noaux_tc` MoE (JANGH2 banks
/// or MLX affine experts) with a shared expert, and manifold hyper-connections
/// reduced by an unweighted mean. The `visual` tower is built only for the
/// vision loader; MTP layers are never built (specs/glm5-next-architecture.md).
final class NativeGlm5NextModel: Module, LLMModel {
  let contract: NativeGlm5NextContract
  @ModuleInfo(key: "model") var text: NativeGlm5NextTextModel
  @ModuleInfo(key: "lm_head") var head: Linear
  @ModuleInfo(key: "visual") var visual: NativeGlm5NextVisionTower?
  /// Engine-owned projected-feature cache (specs/orvlet-engine-vlm-feature-cache-v153-row-1041.md).
  var imageFeatureStore: (any VLMImageFeatureStore)?

  init(
    _ c: NativeGlm5NextContract, banks: NativeJANGHFormatContract? = nil,
    vision: NativeGlm5NextVisionContract? = nil, paged: NativeGreenBitPagedPackage? = nil
  ) throws {
    contract = c
    _text.wrappedValue = try NativeGlm5NextTextModel(c, banks: banks, paged: paged)
    _head.wrappedValue = Linear(c.hiddenSize, c.vocabularySize, bias: false)
    _visual.wrappedValue = vision.map(NativeGlm5NextVisionTower.init)
    super.init()
  }

  var loraLayers: [Module] { text.layers }

  /// GLM `<tool_call>name<arg_key>k</arg_key><arg_value>v</arg_value></tool_call>`,
  /// the format the reference resolves for every `glm5*` family.
  var toolCallFormat: ToolCallFormat? { .glm4 }

  /// The GLM 5 template prefills `<|assistant|><think>` unconditionally and
  /// has no off state; its `reasoning_effort` (low, high, else max) is a
  /// template kwarg, not budget enforcement, so no budget transition is declared.
  var reasoningConfig: ReasoningConfig? {
    // Delimiter literals stay split so this source never contains a complete
    // assistant reasoning span.
    ReasoningConfig(
      startDelimiter: "<" + "think" + ">", endDelimiter: "</" + "think" + ">",
      promptStrategy: .alwaysOn)
  }

  func newCache(parameters: GenerateParameters?) throws -> [KVCache] {
    contract.attentionKinds.map { kind -> KVCache in
      kind == .linear ? MambaCache() : NativeGlm5NextIndexedCache()
    }
  }

  /// Media input needs the `visual` tower; without it media is refused
  /// instead of answered without it.
  func prepare(
    _ input: LMInput, cache: [KVCache], state: LMOutput.State?, prefill: PrefillParameters
  ) throws -> PrepareResult {
    if input.image != nil || input.video != nil {
      guard let visual else {
        throw CoreFailure(
          code: "unavailable_capability",
          message: "This GLM 5 model was loaded text-only; its vision tower is not loaded.")
      }
      return try prepareMedia(input, tower: visual, cache: cache, prefill: prefill)
    }
    let stepSize = prefill.resolvedStepSize()
    let text = input.text
    let total = text.tokens.size
    guard total > stepSize else { return .tokens(text) }
    var processed = 0
    try withPreparedCache(cache, lengths: text.sequenceLengths) {
      var state = state
      processed = try prefill.forEachChunk(
        total: total, reserving: prefill.chunking == .remainder ? stepSize : 1
      ) { range in
        let output = self(text[.newAxis, range], cache: cache.isEmpty ? nil : cache, state: state)
        state = output.state
        asyncEval(cache)
      }
      if processed > 0 { eval(cache) }
    }
    return .tokens(text[processed...])
  }

  func callAsFunction(_ inputs: MLXArray, cache: [KVCache]?) -> MLXArray {
    let tokens = inputs.ndim == 1 ? inputs.expandedDimensions(axis: 0) : inputs
    precondition(tokens.ndim == 2, "glm5_next expects [batch, tokens] input ids")
    return head(hiddenStates(text.embedding(tokens), cache: cache))
  }

  func callAsFunction(_ input: LMInput.Text, cache: [KVCache]?, state: LMOutput.State?) -> LMOutput {
    guard state?[mtpEmitFlagKey] == true else { return LMOutput(logits: self(input.tokens, cache: cache)) }
    let ids = input.tokens.ndim == 1 ? input.tokens.expandedDimensions(axis: 0) : input.tokens
    let hidden: MLXArray
    let logits: MLXArray
    if state?[mtpCacheCheckpointIndexKey] == 1, ids.dim(1) == 2 {
      // Both positions follow the ordinary one-token schedule. On rejection the
      // recurrent leaves restore the state immediately after the bonus token.
      let first = hiddenStates(text.embedding(ids[0..., ..<1]), cache: cache)
      for case let leaf as MambaCache in cache ?? [] {
        if let conv = leaf[0], let recurrent = leaf[1] {
          leaf.orvletSaveSpeculativeCheckpoints([(1, conv, recurrent)], advancedBy: 2)
        }
      }
      let second = hiddenStates(text.embedding(ids[0..., 1...]), cache: cache)
      hidden = concatenated([first, second], axis: 1)
      logits = concatenated([head(first), head(second)], axis: 1)
    } else {
      hidden = hiddenStates(text.embedding(ids), cache: cache)
      logits = head(hidden)
    }
    var next = state ?? LMOutput.State()
    next[mtpLastHiddenStatesKey] = hidden
    next[mtpSharedKVStatesKey] = [:]
    next[mtpSharedKVSourceIndicesKey] = [:]
    next[mtpCacheCheckpointIndexKey] = nil
    return LMOutput(logits: logits, state: next)
  }

  /// Decoder over `[B, T, hidden]` input embeddings to final-normed states.
  func hiddenStates(_ embeddings: MLXArray, cache: [KVCache]?) -> MLXArray {
    if let cache {
      precondition(cache.count == contract.layerCount, "glm5_next cache layer count mismatch")
      for (layer, kind) in contract.attentionKinds.enumerated() {
        precondition(
          kind == .linear ? cache[layer] is ArraysCache : cache[layer] is NativeGlm5NextIndexedCache,
          "glm5_next cache kind mismatch at layer \(layer)")
      }
    }
    var hidden = repeated(embeddings.expandedDimensions(axis: -2), count: contract.hcMult, axis: -2)
    for (index, layer) in text.layers.enumerated() {
      hidden = layer(hidden, cache: cache?[index])
    }
    return text.norm(hidden.mean(axis: -2))
  }

  // MARK: Weights

  /// Vision tower / projector tensors (when no tower is built) and anything addressed
  /// to a layer at or past `num_hidden_layers` (the unbuilt MTP layers).
  static func isDropped(_ key: String, layerCount: Int) -> Bool {
    let stems = ["visual.", "vision_model.", "vision_tower.", "multi_modal_projector.", "mm_projector."]
    for prefix in ["", "model.", "language_model.", "model.language_model."]
    where stems.contains(where: { key.hasPrefix(prefix + $0) }) {
      return true
    }
    if NativeMTPModel.normalizedEmbeddedMTPName(key) != nil { return true }
    // The paged source carries an absorbed MLA form (`embed_q`/`unembed_out`) beside the
    // `q_b_proj`/`kv_b_proj` this implementation folds at run time; the absorbed copies are unused.
    if key.contains(".self_attn.embed_q.") || key.contains(".self_attn.unembed_out.") { return true }
    if let range = key.range(of: "layers.") {
      let digits = key[range.upperBound...].prefix { $0.isNumber }
      if let layer = Int(digits), layer >= layerCount { return true }
    }
    return false
  }

  /// Canonical name for raw Hugging Face, mlx-vlm and JANG spellings.
  static func canonicalKey(_ key: String) -> String {
    var key = key
    for (prefix, replacement) in [
      ("language_model.lm_head.", "lm_head."), ("model.language_model.", "model."),
      ("language_model.model.", "model."), ("language_model.", "model."),
    ] where key.hasPrefix(prefix) {
      key = replacement + key.dropFirst(prefix.count)
      break
    }
    // `attn_hc.hc_fn` -> `attn_hc.fn` (also `hc_scale`, `hc_base`).
    key = key.replacingOccurrences(of: "_hc.hc_", with: "_hc.")
    for role in ["attn", "ffn"] {
      for field in ["base", "scale", "fn"] where key.hasSuffix(".hc_" + role + "_" + field) {
        key = String(key.dropLast(("hc_" + role + "_" + field).count)) + role + "_hc." + field
      }
    }
    // The paged source groups the KDA forget gate's parameters under `forget_gate`.
    key = key.replacingOccurrences(of: ".self_attn.forget_gate.", with: ".self_attn.")
    // The router bias sits inside `gate` in the source checkpoint but directly on the MoE here.
    return key.replacingOccurrences(
      of: ".mlp.gate.e_score_correction_bias", with: ".mlp.e_score_correction_bias")
  }

  /// Maps checkpoint spellings onto this model's tree. Bare depthwise
  /// convolutions `[C, K]` gain `.weight` and a trailing channel axis, torch
  /// `[C, 1, K]` kernels move to MLX `[C, K, 1]`, and the bare `o_norm` vector
  /// gains `.weight`. Values are never rescaled. Unknown keys pass through so
  /// strict loading names them.
  func sanitize(weights: [String: MLXArray]) -> [String: MLXArray] {
    var output: [String: MLXArray] = [:]
    output.reserveCapacity(weights.count)
    // The paged source ships absorbed MLA forms (`embed_q`, `unembed_out`) instead of
    // `kv_b_proj`. Reconstruct the equivalent per-head projection from the two absorbed matrices
    // so the existing latent-space attention path runs unchanged.
    var absorbed: [String: [String: MLXArray]] = [:]
    func absorbedTensor(_ raw: String, _ value: MLXArray) -> Bool {
      for marker in [".self_attn.embed_q.", ".self_attn.unembed_out."] {
        if let range = raw.range(of: marker) {
          let stem = String(raw[..<range.lowerBound])
          let field = String(raw[range.upperBound...])
          guard ["weight", "scales", "biases"].contains(field) else { continue }
          absorbed[stem, default: [:]][marker == ".self_attn.embed_q." ? "embed." + field : "unembed." + field] = value
          return true
        }
      }
      return false
    }
    for (raw, value) in weights where absorbedTensor(raw, value) {}
    // The paged source stores the indexer projections at 8 bits while the trunk default is 4.
    // Dequantize exactly those three modules and keep them dense, so the per-layer quantization
    // map (whose keys carry a different namespace) cannot widen them to the trunk width.
    var denseIndexer: [String: [String: MLXArray]] = [:]
    for (raw, value) in weights {
      guard let range = raw.range(of: ".self_attn.indexer.") else { continue }
      let tail = String(raw[range.upperBound...])
      guard ["wq_b.weight", "wq_b.scales", "wq_b.biases",
        "wk.weight", "wk.scales", "wk.biases",
        "weights_proj.weight", "weights_proj.scales", "weights_proj.biases"].contains(tail)
      else { continue }
      let stem = String(raw[..<range.upperBound]) + String(tail.split(separator: ".")[0])
      let field = String(tail.split(separator: ".")[1])
      denseIndexer[stem, default: [:]][field] = value
    }
    var convertedIndexer = Set<String>()
    for (stem, fields) in denseIndexer {
      guard !Self.isDropped(stem + ".weight", layerCount: contract.layerCount) else { continue }
      let input = stem.hasSuffix(".wq_b") ? contract.qLoraRank : contract.hiddenSize
      guard let weight = fields["weight"], let scales = fields["scales"], let biases = fields["biases"],
        weight.dtype == .uint32, weight.ndim == 2, scales.ndim == 2,
        weight.dim(-1) * 4 == input, scales.dim(-1) * 64 == input
      else { continue }
      for field in fields.keys { convertedIndexer.insert(stem + "." + field) }
      output[Self.canonicalKey(stem + ".weight")] = dequantized(
        weight, scales: scales, biases: biases, groupSize: 64, bits: 8)
    }
    for (stem, fields) in absorbed {
      guard !Self.isDropped(stem + ".self_attn.kv_b_proj.weight", layerCount: contract.layerCount) else { continue }
      guard let eqW = fields["embed.weight"], let eqS = fields["embed.scales"],
        let eqB = fields["embed.biases"], let unW = fields["unembed.weight"],
        let unS = fields["unembed.scales"], let unB = fields["unembed.biases"],
        eqW.dtype == .uint32, unW.dtype == .uint32
      else { continue }
      let heads = contract.attentionHeads, rank = contract.kvLoraRank
      let nope = contract.qkNopeHeadDim, value = contract.valueHeadDim
      let eq = dequantized(eqW, scales: eqS, biases: eqB, groupSize: 64, bits: 4)
        .reshaped(heads, rank, nope)
      let un = dequantized(unW, scales: unS, biases: unB, groupSize: 64, bits: 4)
        .reshaped(heads, value, rank)
      var blocks: [MLXArray] = []
      blocks.reserveCapacity(heads)
      for head in 0..<heads {
        blocks.append(concatenated([eq[head].transposed(), un[head]], axis: 0))
      }
      output[Self.canonicalKey(stem + ".self_attn.kv_b_proj.weight")] = concatenated(blocks, axis: 0)
        .reshaped(heads * (nope + value), rank)
    }
    for (raw, value) in weights {
      // With the tower built, its tensors map onto `visual.` instead of being dropped.
      if let visual, let key = NativeGlm5NextVisionTower.canonicalKey(raw) {
        output[key] = visual.sanitize(key: key, value: value)
        continue
      }
      guard !convertedIndexer.contains(raw), !Self.isDropped(raw, layerCount: contract.layerCount) else { continue }
      var key = Self.canonicalKey(raw)
      var value = value
      // The paged source stores one fused KDA short convolution `[3C, K, 1]`; this model runs the
      // q/k/v convolutions as three modules over the concatenated channels.
      if key.hasSuffix(".self_attn.conv1d.weight"), value.ndim == 3, value.dim(0) % 3 == 0 {
        let width = value.dim(0) / 3
        let stem = String(key.dropLast(".conv1d.weight".count))
        output[stem + ".q_conv1d.weight"] = value[0..<width]
        output[stem + ".k_conv1d.weight"] = value[width..<(2 * width)]
        output[stem + ".v_conv1d.weight"] = value[(2 * width)...]
        continue
      }
      if ["q_conv1d", "k_conv1d", "v_conv1d"].contains(where: { key.hasSuffix(".self_attn." + $0) }) {
        key += ".weight"
        if value.ndim == 2 { value = value.expandedDimensions(axis: -1) }
      } else if key.hasSuffix("_conv1d.weight"), value.ndim == 3, value.dim(1) == 1, value.dim(2) != 1 {
        value = value.movedAxis(source: 1, destination: 2)
      } else if key.hasSuffix(".self_attn.o_norm") {
        key += ".weight"
      }
      output[key] = value
    }
    for layer in contract.routedLayers {
      NativeGlmExpertWeights.stack(&output, stem: "model.layers.\(layer).mlp", count: contract.expertCount)
    }
    return output
  }
}

// MARK: - Registration

/// One registration task completes before callers query the shared MLX
/// registry or load a model. Construction validates the architecture
/// contract; `NativeGlm5NextPreflight` admits the directory (JANGH2 bank
/// headers) before any weight byte is loaded.
enum NativeGlm5NextArchitectureRegistration {
  private static let registration = Task {
    await LLMTypeRegistry.shared.registerModelType(NativeGlm5NextContract.modelType) { data in
      // Unpatched checkouts cannot decode JANGH2 packs at all; refuse loudly.
      precondition(orvletJANGHOwnedQuantizationRevision == 1)
      return try NativeGlm5NextModel.make(configuration: data, prepared: NativeGlm5NextPreflight.prepared)
    }
  }

  static func register() async { await registration.value }
}

extension NativeGlm5NextModel {
  /// Builds the model the configuration declares, or refuses it.
  /// `vision` builds the `visual` tower (vision loader) and requires a
  /// declared, reviewed one.
  static func make(
    configuration data: Data, prepared: NativeGlm5NextPreparedBundle?, vision: Bool = false
  ) throws -> NativeGlm5NextModel {
    let contract = try NativeGlm5NextContract(data: data)
    if let prepared, prepared.configurationDigest != NativeGlm5NextPreparedBundle.digest(data) {
      throw NativeGlm5NextContract.invalid("config.json changed between admission and load.")
    }
    var tower: NativeGlm5NextVisionContract?
    if vision {
      guard let declared = try NativeGlm5NextVisionContract.declared(in: data, textHiddenSize: contract.hiddenSize)
      else { throw NativeGlm5NextContract.invalid("This glm5_next checkpoint declares no vision tower.") }
      tower = declared
    }
    let banks = try NativeGlm5NextBanks.admit(
      configuration: data, sidecar: prepared?.sidecar, architecture: contract)
    return try NativeGlm5NextModel(
      contract, banks: banks, vision: tower, paged: prepared?.paged)
  }
}
