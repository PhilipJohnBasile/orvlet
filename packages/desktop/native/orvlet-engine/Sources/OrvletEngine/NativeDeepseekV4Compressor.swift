// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Adapted from Osaurus vmlx-swift DeepseekV4 math (MIT); see THIRD-PARTY-NOTICES.md.
// Modified by Orvlet: public MLX Swift operations and Orvlet cache integration.

import Foundation
import MLX
import MLXLMCommon
import MLXNN

/// YaRN/plain RoPE frequency tables for DeepSeek V4, with the single-entry
/// shared cos/sin memo from the reference runtime: every same-geometry layer
/// asks for the identical window per forward pass, and publishing a pending
/// graph node to two callers would let both drive `eval` on one array.
final class NativeDeepseekV4RoPE {
  struct TableKey: Hashable {
    let dimensions: Int
    let theta: Float
    let scale: Double
    let originalMaxPosition: Int
    let betaFast: Float
    let betaSlow: Float
  }

  private struct StridedKey: Hashable {
    let table: TableKey
    let stride: Int
  }

  private static let tableLock = NSLock()
  nonisolated(unsafe) private static var tables:
    [TableKey: (offset: Int, length: Int, cos: MLXArray, sin: MLXArray)] = [:]
  nonisolated(unsafe) private static var stridedTables:
    [StridedKey: (base: Int, count: Int, cos: MLXArray, sin: MLXArray)] = [:]

  let dim: Int
  private let key: TableKey
  private let invFreq: MLXArray

  init(
    dimensions: Int, theta: Float, scale: Double, originalMaxPosition: Int,
    betaFast: Float = 32, betaSlow: Float = 1
  ) {
    self.dim = dimensions
    self.key = TableKey(
      dimensions: dimensions, theta: theta, scale: scale,
      originalMaxPosition: originalMaxPosition,
      betaFast: betaFast, betaSlow: betaSlow)
    self.invFreq = NativeDeepseekV4Math.yarnInvFreq(
      dimensions: dimensions, theta: theta, scale: scale,
      originalMaxPosition: originalMaxPosition,
      betaFast: betaFast, betaSlow: betaSlow)
  }

  /// Cos/sin tables for positions `[offset, offset + length)`, shape
  /// `(length, dim/2)`.
  func cosSin(offset: Int, length: Int) -> (cos: MLXArray, sin: MLXArray) {
    Self.tableLock.lock()
    defer { Self.tableLock.unlock() }
    if let entry = Self.tables[key], entry.offset == offset, entry.length == length {
      return (entry.cos, entry.sin)
    }
    let positions = MLXArray(Int32(offset)..<Int32(offset + length)).asType(.float32)
    let angles = positions.expandedDimensions(axis: -1)
      * invFreq.expandedDimensions(axis: 0)
    let c = cos(angles)
    let s = sin(angles)
    // Materialize before publishing so concurrent requests never eval the same
    // pending node.
    MLX.eval(c, s)
    Self.tables[key] = (offset, length, c, s)
    return (c, s)
  }

  /// Strided variant for the compressor's pooled-row positions
  /// (`base + k * stride`, k in `0..<count`), shape `(count, dim/2)`.
  func cosSin(base: Int, count: Int, stride: Int) -> (cos: MLXArray, sin: MLXArray) {
    let stridedKey = StridedKey(table: key, stride: stride)
    Self.tableLock.lock()
    defer { Self.tableLock.unlock() }
    if let entry = Self.stridedTables[stridedKey], entry.base == base, entry.count == count {
      return (entry.cos, entry.sin)
    }
    let positions =
      MLXArray(Int32(0)..<Int32(count)).asType(.float32) * Float(stride)
      + Float(base)
    let angles = positions.expandedDimensions(axis: -1)
      * invFreq.expandedDimensions(axis: 0)
    let c = cos(angles)
    let s = sin(angles)
    MLX.eval(c, s)
    Self.stridedTables[stridedKey] = (base, count, c, s)
    return (c, s)
  }
}

// MARK: - Compressor

/// Projects input `x` through `wkv` + `wgate`, accumulates raw windows until a
/// full `compressRatio`-chunk is ready, then pools the chunk via
/// softmax(gate)-weighted sum. For `compressRatio == 4` the projections are
/// 2× widened (overlap mode) so each pool spans TWO adjacent chunks. After
/// pooling, applies the absolute position embedding (APE) and partial RoPE at
/// the chunk positions. Newly completed windows are appended to the cache pool
/// when a `NativeDeepseekV4Cache` is provided.
final class NativeDeepseekV4Compressor: Module {
  static func invalid(_ message: String) -> CoreFailure {
    .init(code: "invalid_model", message: message)
  }

  let compressRatio: Int
  let headDim: Int
  let outDim: Int
  let overlap: Bool

  @ModuleInfo(key: "wkv") var wkv: Linear
  @ModuleInfo(key: "wgate") var wgate: Linear
  /// APE: `(compressRatio, outDim)` learned positional bias inside each pool
  /// window.
  @ParameterInfo(key: "ape") var ape: MLXArray
  @ModuleInfo(key: "norm") var norm: RMSNorm

  init(_ config: NativeDeepseekV4Contract, compressRatio: Int, headDim: Int) throws {
    guard compressRatio > 0 else {
      throw Self.invalid(
        "DeepSeek V4 compressor requires compress_ratio > 0; plain SWA layers do not carry one.")
    }
    guard headDim > 0 else {
      throw Self.invalid("DeepSeek V4 compressor requires a positive head dim.")
    }
    self.compressRatio = compressRatio
    self.headDim = headDim
    self.overlap = compressRatio == 4
    self.outDim = headDim * (overlap ? 2 : 1)
    self._wkv.wrappedValue = Linear(config.hiddenSize, outDim, bias: false)
    self._wgate.wrappedValue = Linear(config.hiddenSize, outDim, bias: false)
    self._ape.wrappedValue = MLXArray.zeros([compressRatio, outDim])
    self._norm.wrappedValue = RMSNorm(dimensions: headDim, eps: config.rmsNormEps)
  }

  /// Forward. Returns the branch's full active pool `(B, rows, headDim)`,
  /// including rows completed by earlier calls when a cache is provided.
  func callAsFunction(
    _ x: MLXArray,
    rope: NativeDeepseekV4RoPE,
    cache: NativeDeepseekV4Cache?,
    startPos: Int,
    branch: NativeDeepseekV4Cache.BranchKey = .compressor
  ) -> MLXArray {
    let B = x.dim(0)

    // The official 0731 runtime stages the compressor projections and pooling
    // state in fp32 — the cast must precede the linears, not merely follow.
    let projectionInput = x.asType(.float32)
    var kv = wkv(projectionInput)
    var gate = wgate(projectionInput)

    var poolBase = startPos
    let alreadyWindowed: Bool
    if let cache, overlap {
      let positions = MLXArray(Int32(startPos)..<Int32(startPos + gate.dim(1)))
      let apeRows = ape.asType(gate.dtype)[positions % Int32(compressRatio)]
      gate = gate + apeRows.expandedDimensions(axis: 0)
      let accumulated = accumulateOverlapWindows(
        kv: kv, gate: gate, cache: cache, branch: branch,
        ratio: compressRatio, startPos: startPos)
      kv = accumulated.kvRows
      gate = accumulated.gateRows
      poolBase = accumulated.poolBase
      alreadyWindowed = true
    } else {
      // Accumulate windows. When a cache is present, prepend the unused-tail
      // buffers from prior calls and stash the new tail.
      if let cache {
        let (bufKV, bufGate) = cache.getBuffers(branch)
        if let bKV = bufKV, bKV.dim(1) > 0, let bGate = bufGate {
          kv = concatenated([bKV, kv], axis: 1)
          gate = concatenated([bGate, gate], axis: 1)
          poolBase -= bKV.dim(1)
        }
        let total = kv.dim(1)
        let usable = (total / compressRatio) * compressRatio
        let tailKV = usable < total ? kv[0..., usable..., 0...] : nil
        let tailGate = usable < total ? gate[0..., usable..., 0...] : nil
        cache.setBuffers(branch, kv: tailKV, gate: tailGate)
        kv = kv[0..., 0..<usable, 0...]
        gate = gate[0..., 0..<usable, 0...]
      } else {
        let total = kv.dim(1)
        let usable = (total / compressRatio) * compressRatio
        kv = kv[0..., 0..<usable, 0...]
        gate = gate[0..., 0..<usable, 0...]
      }
      alreadyWindowed = false
    }

    if kv.dim(1) == 0 {
      if let cache, let pooled = cache.getPooled(branch) {
        return pooled
      }
      return MLXArray.zeros([B, 0, headDim], dtype: x.dtype)
    }

    let W: Int
    var kvWin: MLXArray
    var gateWin: MLXArray
    if alreadyWindowed {
      W = kv.dim(1)
      kvWin = kv
      gateWin = gate
    } else {
      W = kv.dim(1) / compressRatio
      kvWin = kv.reshaped(B, W, compressRatio, outDim)
      gateWin = gate.reshaped(B, W, compressRatio, outDim) + ape.asType(gate.dtype)
      if overlap {
        kvWin = overlapTransform(kvWin, fillValue: 0.0)
        // For gate, the pre-allocated fill is -inf so softmax assigns zero mass
        // to the padding half.
        gateWin = overlapTransform(gateWin, fillValue: -Float.infinity)
      }
    }

    let weights = softmax(gateWin.asType(.float32), axis: 2, precise: true)
      .asType(kvWin.dtype)
    var pooled = (kvWin * weights).sum(axis: 2)
    pooled = norm(pooled.asType(x.dtype))

    // Apply RoPE at the chunk centers (position = chunkIdx * ratio + poolBase).
    let (cosT, sinT) = rope.cosSin(
      base: poolBase, count: pooled.dim(1), stride: compressRatio)
    let cosP = cosT.expandedDimensions(axes: [0])
    let sinP = sinT.expandedDimensions(axes: [0])
    pooled = NativeDeepseekV4Math.applyPartialRoPE(
      pooled, cos: cosP, sin: sinP, dimensions: rope.dim)

    if let cache {
      return cache.appendPooled(branch, value: pooled)
    }
    return pooled
  }

  /// Ratio-4 overlap accumulation for the stateful decode path.
  ///
  /// DSV4's overlap compressor needs the previous complete window for the left
  /// half of the next pooled row. A plain remainder buffer works during large
  /// prefill chunks but corrupts single-token decode: every completed decode
  /// row would otherwise get a zero left half at the call boundary.
  private func accumulateOverlapWindows(
    kv: MLXArray,
    gate: MLXArray,
    cache: NativeDeepseekV4Cache,
    branch: NativeDeepseekV4Cache.BranchKey,
    ratio: Int,
    startPos: Int
  ) -> (kvRows: MLXArray, gateRows: MLXArray, poolBase: Int) {
    let B = kv.dim(0)

    func emptyRows(_ poolBase: Int) -> (kvRows: MLXArray, gateRows: MLXArray, poolBase: Int) {
      (
        MLXArray.zeros([B, 0, 2 * ratio, headDim], dtype: kv.dtype),
        MLXArray.zeros([B, 0, 2 * ratio, headDim], dtype: gate.dtype),
        poolBase
      )
    }

    func makeRow(
      prevKV: MLXArray?,
      prevGate: MLXArray?,
      curKV: MLXArray,
      curGate: MLXArray
    ) -> (MLXArray, MLXArray) {
      let leftKV: MLXArray
      let leftGate: MLXArray
      if let prevKV, let prevGate {
        leftKV = prevKV[0..., 0..., 0..<headDim]
        leftGate = prevGate[0..., 0..., 0..<headDim]
      } else {
        leftKV = MLXArray.zeros([B, ratio, headDim], dtype: kv.dtype)
        leftGate = MLXArray.full(
          [B, ratio, headDim],
          values: MLXArray(-Float.infinity).asType(gate.dtype))
      }
      let rightKV = curKV[0..., 0..., headDim...]
      let rightGate = curGate[0..., 0..., headDim...]
      return (
        concatenated([leftKV, rightKV], axis: 1).expandedDimensions(axis: 1),
        concatenated([leftGate, rightGate], axis: 1).expandedDimensions(axis: 1)
      )
    }

    if startPos == 0 {
      let usable = (kv.dim(1) / ratio) * ratio
      let remainderKV = usable < kv.dim(1) ? kv[0..., usable..., 0...] : nil
      let remainderGate = usable < gate.dim(1) ? gate[0..., usable..., 0...] : nil
      if usable >= ratio {
        let lastKV = kv[0..., (usable - ratio)..<usable, 0...]
        let lastGate = gate[0..., (usable - ratio)..<usable, 0...]
        cache.setBuffers(
          branch,
          kv: remainderKV != nil
            ? concatenated([lastKV, remainderKV!], axis: 1) : lastKV,
          gate: remainderGate != nil
            ? concatenated([lastGate, remainderGate!], axis: 1) : lastGate)
      } else {
        cache.setBuffers(branch, kv: remainderKV, gate: remainderGate)
      }
      guard usable > 0 else { return emptyRows(startPos) }
      let rows = usable / ratio
      let fullKV = kv[0..., 0..<usable, 0...].reshaped(B, rows, ratio, outDim)
      let fullGate = gate[0..., 0..<usable, 0...].reshaped(B, rows, ratio, outDim)
      return (
        overlapTransform(fullKV, fillValue: 0.0),
        overlapTransform(fullGate, fillValue: -Float.infinity),
        startPos
      )
    }

    let (bufKV, bufGate) = cache.getBuffers(branch)
    var prevKV: MLXArray? = nil
    var prevGate: MLXArray? = nil
    var partialKV = bufKV
    var partialGate = bufGate
    if let bKV = bufKV, bKV.dim(1) >= ratio, let bGate = bufGate {
      prevKV = bKV[0..., 0..<ratio, 0...]
      prevGate = bGate[0..., 0..<ratio, 0...]
      partialKV = bKV.dim(1) > ratio ? bKV[0..., ratio..., 0...] : nil
      partialGate = bGate.dim(1) > ratio ? bGate[0..., ratio..., 0...] : nil
    }

    let priorPartialLen = partialKV?.dim(1) ?? 0
    var currentKV =
      if let partialKV, partialKV.dim(1) > 0 {
        concatenated([partialKV, kv], axis: 1)
      } else {
        kv
      }
    var currentGate =
      if let partialGate, partialGate.dim(1) > 0 {
        concatenated([partialGate, gate], axis: 1)
      } else {
        gate
      }

    var kvRows: [MLXArray] = []
    var gateRows: [MLXArray] = []
    while currentKV.dim(1) >= ratio {
      let curKV = currentKV[0..., 0..<ratio, 0...]
      let curGate = currentGate[0..., 0..<ratio, 0...]
      let row = makeRow(prevKV: prevKV, prevGate: prevGate, curKV: curKV, curGate: curGate)
      kvRows.append(row.0)
      gateRows.append(row.1)
      prevKV = curKV
      prevGate = curGate
      currentKV = currentKV.dim(1) > ratio
        ? currentKV[0..., ratio..., 0...]
        : MLXArray.zeros([B, 0, outDim], dtype: kv.dtype)
      currentGate = currentGate.dim(1) > ratio
        ? currentGate[0..., ratio..., 0...]
        : MLXArray.zeros([B, 0, outDim], dtype: gate.dtype)
    }

    if let prevKV, let prevGate {
      cache.setBuffers(
        branch,
        kv: currentKV.dim(1) > 0 ? concatenated([prevKV, currentKV], axis: 1) : prevKV,
        gate: currentGate.dim(1) > 0 ? concatenated([prevGate, currentGate], axis: 1) : prevGate)
    } else {
      cache.setBuffers(
        branch,
        kv: currentKV.dim(1) > 0 ? currentKV : nil,
        gate: currentGate.dim(1) > 0 ? currentGate : nil)
    }

    let poolBase = max(0, startPos - priorPartialLen)
    guard !kvRows.isEmpty else { return emptyRows(poolBase) }
    return (concatenated(kvRows, axis: 1), concatenated(gateRows, axis: 1), poolBase)
  }

  /// Overlap transform for `compressRatio == 4`. Expands `(B, W, R, outDim)` to
  /// `(B, W, 2R, headDim)` where the first `R` rows are the first half of the
  /// previous window's output and the last `R` rows are the current window's
  /// second half — each pool sees both chunks. `fillValue` occupies the
  /// previous window at position 0.
  private func overlapTransform(_ x: MLXArray, fillValue: Float) -> MLXArray {
    let B = x.dim(0)
    let W = x.dim(1)
    let R = x.dim(2)
    let firstHalfAll = x[0..., 0..., 0..., 0..<headDim]
    let fillWindow = MLXArray.full(
      [B, 1, R, headDim], values: MLXArray(fillValue).asType(x.dtype))
    let shifted = concatenated(
      [fillWindow, firstHalfAll[0..., 0..<(W - 1), 0..., 0...]],
      axis: 1)
    let secondHalfAll = x[0..., 0..., 0..., headDim...]
    return concatenated([shifted, secondHalfAll], axis: 2)
  }
}

// MARK: - Indexer

/// Per-query top-k selector over the Compressor's pooled output. Only present
/// on `compressRatio == 4` layers. Given `x` and `qResidual` (the post-`q_norm`
/// low-rank Q), projects Q into `nHeads * headDim`, scores against the
/// Compressor's pooled keys, weights by a per-head coefficient from
/// `weights_proj`, and returns the top-`indexTopk` indices per query position.
final class NativeDeepseekV4Indexer: Module {
  static func invalid(_ message: String) -> CoreFailure {
    .init(code: "invalid_model", message: message)
  }

  let nHeads: Int
  let headDim: Int
  let topK: Int
  let compressRatio: Int
  let scale: Float

  @ModuleInfo(key: "wq_b") var wqB: Linear
  @ModuleInfo(key: "weights_proj") var weightsProj: Linear
  @ModuleInfo(key: "compressor") var compressor: NativeDeepseekV4Compressor

  init(_ config: NativeDeepseekV4Contract, compressRatio: Int) throws {
    guard config.indexNHeads > 0, config.indexHeadDim > 0, config.indexTopk > 0 else {
      throw Self.invalid("DeepSeek V4 indexer requires positive head and top-k geometry.")
    }
    self.nHeads = config.indexNHeads
    self.headDim = config.indexHeadDim
    self.topK = config.indexTopk
    self.compressRatio = compressRatio
    self.scale = 1.0 / sqrt(Float(headDim))
    self._wqB.wrappedValue = Linear(
      config.qLoraRank, nHeads * headDim, bias: false)
    self._weightsProj.wrappedValue = Linear(
      config.hiddenSize, nHeads, bias: false)
    self._compressor.wrappedValue = try NativeDeepseekV4Compressor(
      config, compressRatio: compressRatio, headDim: config.indexHeadDim)
  }

  /// Always advances the indexer's private compressor branch. Returns top-k
  /// indices shape `(B, L, k)` only after the pool exceeds `topK`; while every
  /// row remains visible it returns nil without running the score path.
  func callAsFunction(
    _ x: MLXArray,
    qResidual: MLXArray,
    rope: NativeDeepseekV4RoPE,
    positionRope: NativeDeepseekV4RoPE,
    cache: NativeDeepseekV4Cache?,
    startPos: Int
  ) -> MLXArray? {
    let pooled = compressor(
      x, rope: rope, cache: cache,
      startPos: startPos, branch: .indexer)
    let pooledLen = pooled.dim(1)
    if pooledLen == 0 { return nil }

    let B = x.dim(0)
    let L = x.dim(1)
    // Returning nil tells attention to use every pooled row directly; no Q
    // projection, score matmul, or arg-partition runs. This check must occur
    // only after `compressor(...)` so incremental window growth keeps the full
    // pre-topK history when learned selection first activates.
    if pooledLen <= topK {
      return nil
    }

    var q = wqB(qResidual)
      .reshaped(B, L, nHeads, headDim)
      .transposed(0, 2, 1, 3)
    // Partial RoPE on Q using the plain (non-compressor) RoPE.
    let (cosT, sinT) = positionRope.cosSin(offset: startPos, length: L)
    let cosQ = cosT.expandedDimensions(axes: [0, 1])
    let sinQ = sinT.expandedDimensions(axes: [0, 1])
    q = NativeDeepseekV4Math.applyPartialRoPE(
      q, cos: cosQ, sin: sinQ, dimensions: rope.dim)

    // weights: (B, L, nHeads) * nHeads^-0.5.
    let wRaw = weightsProj(x).asType(.float32)
      * Float(1 / sqrt(Double(nHeads)))

    // scores: (B, nHeads, L, pooledLen). q is (B, nHeads, L, headDim); pooled
    // is (B, pooledLen, headDim). The matmul runs in the pool's native dtype
    // (selection logits tolerate storage rounding) and the head-weighted sum
    // happens after the fp32 cast.
    let pooledBroad = pooled.expandedDimensions(axis: 1)
    var scores = q.asType(pooled.dtype)
      .matmul(pooledBroad.swappedAxes(-1, -2))
      .asType(.float32)
    scores = maximum(scores, MLXArray(Float(0))) * MLXArray(scale)

    // Reshape scores sum axis: (B, 1, L, nHeads) multiply → sum.
    let wExpanded = wRaw.swappedAxes(-1, -2).expandedDimensions(axis: -1)
    scores = (scores * wExpanded).sum(axis: 1)  // (B, L, pooledLen)
    scores = NativeDeepseekV4Math.causalMaskedIndexerScores(
      scores, offset: startPos, ratio: compressRatio)

    let k = min(topK, pooled.dim(1))
    return argPartition(-scores, kth: k - 1, axis: -1)[.ellipsis, 0..<k]
      .asType(.int32)
  }
}

// MARK: - Cache

/// Per-layer composite cache: a `RotatingKVCache` local sliding window plus
/// persistent compressor/indexer pool state and incomplete-window buffers.
/// Multi-call stateful: each prefill step accumulates raw-token windows until a
/// full `compressRatio`-sized chunk is ready, then pools and stores. The pooled
/// sequence grows across calls so turn 2 and beyond see the full history
/// summary.
///
/// Pool storage is plain dense here (the reference's q8 segments / BF16 hot
/// tier are functionally identical but not required for correctness). The
/// `state`/`metaState` round-trip layout is kept so prompt-cache snapshots can
/// persist the composite (`metaState` trailer tag `dsv4_cache_v1`).
final class NativeDeepseekV4Cache: KVCache, AsymmetricKVAllocationReporting {
  static func invalid(_ message: String) -> CoreFailure {
    .init(code: "invalid_model", message: message)
  }

  enum BranchKey: Hashable {
    case compressor
    case indexer
  }

  /// Local sliding-window cache (compress-ratio agnostic).
  let local: RotatingKVCache
  let slidingWindow: Int
  /// Per-layer `compress_ratio`; the proportional pool-row truncation in
  /// `trim` needs it and the snapshot stamps it as a metaState entry.
  let compressRatio: Int

  private var compBufferKV: MLXArray?
  private var compBufferGate: MLXArray?
  private var compPool: MLXArray?
  private var idxBufferKV: MLXArray?
  private var idxBufferGate: MLXArray?
  private var idxPool: MLXArray?

  let snap: NativeSnapMLACache?
  private var allocation: AsymmetricKVAllocation?
  private var reportedBytes = 0
  private(set) var rowDType: DType = .float16

  func attachAllocationIfNeeded(_ counter: AsymmetricKVAllocation) {
    guard snap != nil, allocation == nil else { return }
    allocation = counter
    recordAllocation()
  }

  private func recordAllocation() {
    guard let allocation else { return }
    let bytes = innerState().reduce(0) { $0 + $1.nbytes }
    allocation.adjust(by: bytes - reportedBytes)
    reportedBytes = bytes
  }

  deinit { allocation?.adjust(by: -reportedBytes) }

  init(slidingWindow: Int, compressRatio: Int, snap: NativeSnapMLACache? = nil,
    allocation: AsymmetricKVAllocation? = nil) throws {
    self.snap = snap
    self.allocation = allocation
    guard slidingWindow > 0 else {
      throw Self.invalid("DeepSeek V4 cache requires a positive sliding window.")
    }
    guard compressRatio > 0 || (compressRatio == 0 && snap != nil) else {
      throw Self.invalid(
        "DeepSeek V4 cache requires compress_ratio > 0; cr=0 layers use a plain RotatingKVCache.")
    }
    self.slidingWindow = slidingWindow
    self.compressRatio = compressRatio
    self.local = RotatingKVCache(maxSize: slidingWindow, keep: 0)
  }

  // KVCache protocol — the local rotating window owns the sliding state.
  var offset: Int { local.offset }
  var maxSize: Int? { local.maxSize }

  func update(keys: MLXArray, values: MLXArray) -> (MLXArray, MLXArray) {
    guard let snap else { return local.update(keys: keys, values: values) }
    rowDType = keys.dtype
    let encoded = snap.packV4Row(keys)
    let stored = local.update(keys: encoded.latent, values: encoded.rope)
    recordAllocation()
    let shared = snap.unpackV4Row(stored.0, rope: stored.1, dtype: rowDType)
    return (shared, shared)
  }

  /// Round-trip layout:
  ///   index 0..<localCount   — `local.state` (rotating window)
  ///   index localCount + 0   — compPooled (or the empty zero-row sentinel)
  ///   index localCount + 1   — compBufferKV (or empty)
  ///   index localCount + 2   — compBufferGate (or empty)
  ///   index localCount + 3   — idxPooled
  ///   index localCount + 4   — idxBufferKV
  ///   index localCount + 5   — idxBufferGate
  ///
  /// `metaState` carries the entry tag list + `compress_ratio` + `sliding_window`
  /// so deserialization knows where to split.
  var state: [MLXArray] {
    get {
      let localState = local.state
      return localState
        + [serializableArray(compPool),
          serializableArray(compBufferKV),
          serializableArray(compBufferGate),
          serializableArray(idxPool),
          serializableArray(idxBufferKV),
          serializableArray(idxBufferGate)]
    }
    set {
      precondition(newValue.count >= 6,
        "DeepSeek V4 cache state expects at least 6 trailing pool slots")
      let split = newValue.count - 6
      local.state = Array(newValue[0..<split])
      compPool = nullableFromArray(newValue[split + 0])
      compBufferKV = nullableFromArray(newValue[split + 1])
      compBufferGate = nullableFromArray(newValue[split + 2])
      idxPool = nullableFromArray(newValue[split + 3])
      idxBufferKV = nullableFromArray(newValue[split + 4])
      idxBufferGate = nullableFromArray(newValue[split + 5])
      recordAllocation()
    }
  }

  var metaState: [String] {
    get {
      let prefix = snap == nil ? local.metaState : local.metaState + [String(describing: rowDType)]
      return prefix + [
        snap == nil ? "dsv4_cache_v1" : "dsv4_snap_v1",
        String(compressRatio),
        String(slidingWindow),
      ]
    }
    set {
      // Strip the DSV4 trailer if present and pass the rest to local.
      // `compressRatio`/`slidingWindow` are init-time invariants of the
      // surrounding layer, so the trailer values are informational.
      if snap != nil, newValue.count >= 4, newValue[newValue.count - 3] == "dsv4_snap_v1" {
        let type = newValue[newValue.count - 4]
        rowDType = type == String(describing: DType.bfloat16) ? .bfloat16
          : type == String(describing: DType.float32) ? .float32 : .float16
        local.metaState = Array(newValue.dropLast(4))
      } else if newValue.count >= 3,
        newValue[newValue.count - 3] == "dsv4_cache_v1"
      {
        local.metaState = Array(newValue[0..<(newValue.count - 3)])
      } else {
        local.metaState = newValue
      }
    }
  }

  var isTrimmable: Bool { local.isTrimmable }

  /// Proportional pool-row truncation matching the reference
  /// `dsv4_clear_rows` fix: pre-trim the contaminated pool rows survive
  /// multi-turn prefix-cache reuse. Incomplete-window buffers are
  /// start_pos-keyed and invalidated by ANY trim — clear unconditionally.
  @discardableResult
  func trim(_ n: Int) -> Int {
    defer { recordAllocation() }
    let rv = local.trim(n)
    compBufferKV = nil
    compBufferGate = nil
    idxBufferKV = nil
    idxBufferGate = nil
    if n <= 0 || compressRatio <= 0 {
      return rv
    }
    // Drop the trailing `max(1, n / compressRatio)` rows from each pool: the
    // most-recently-appended row may have been computed from a window
    // overlapping output tokens and would re-introduce contamination.
    let rowsToDrop = max(1, n / compressRatio)
    trimTrailingPoolRows(rowsToDrop)
    return rv
  }

  func innerState() -> [MLXArray] {
    local.innerState()
      + [compPool].compactMap { $0 }
      + [compBufferKV, compBufferGate, idxBufferKV, idxBufferGate].compactMap { $0 }
      + [idxPool].compactMap { $0 }
  }

  func makeMask(
    n: Int, windowSize: Int?, returnArray: Bool
  ) -> MLXFast.ScaledDotProductAttentionMaskMode {
    local.makeMask(n: n, windowSize: windowSize, returnArray: returnArray)
  }

  /// Captures the local rotating window, compressor/indexer pools, all four incomplete-window
  /// buffers, and packed row dtype atomically as independent contiguous buffers.
  func capturePromptDeepseekSnapshot() -> ExactLeafSnapshot? {
    let localState = local.state
    guard localState.isEmpty || localState.count == 2 else { return nil }
    let localKeys = localState.count == 2 ? ExactLeafSnapshot.independentContiguous(localState[0]) : nil
    let localValues = localState.count == 2 ? ExactLeafSnapshot.independentContiguous(localState[1]) : nil
    return .deepseekV4(
      localKeys: localKeys,
      localValues: localValues,
      localMetaState: local.metaState,
      rowDType: rowDType,
      compPool: compPool.map(ExactLeafSnapshot.independentContiguous),
      compBufferKV: compBufferKV.map(ExactLeafSnapshot.independentContiguous),
      compBufferGate: compBufferGate.map(ExactLeafSnapshot.independentContiguous),
      idxPool: idxPool.map(ExactLeafSnapshot.independentContiguous),
      idxBufferKV: idxBufferKV.map(ExactLeafSnapshot.independentContiguous),
      idxBufferGate: idxBufferGate.map(ExactLeafSnapshot.independentContiguous),
      compressRatio: compressRatio,
      slidingWindow: slidingWindow)
  }

  /// Atomically restores the local rotating ring, pools, and incomplete buffers without calling
  /// lossy `trim(_:)`.
  func restorePromptDeepseekSnapshot(_ snapshot: ExactLeafSnapshot, at position: Int) -> Bool {
    guard case .deepseekV4(
      let lk, let lv, let localMeta, let dt,
      let cp, let cbk, let cbg, let ip, let ibk, let ibg,
      let cr, let sw) = snapshot,
      cr == compressRatio, sw == slidingWindow,
      (5...7).contains(localMeta.count), Int(localMeta[3]) == position else { return false }
    if let lk, let lv {
      local.state = [ExactLeafSnapshot.independentContiguous(lk), ExactLeafSnapshot.independentContiguous(lv)]
    } else if lk != nil || lv != nil {
      return false
    }
    local.metaState = localMeta
    rowDType = dt
    compPool = cp.map(ExactLeafSnapshot.independentContiguous)
    compBufferKV = cbk.map(ExactLeafSnapshot.independentContiguous)
    compBufferGate = cbg.map(ExactLeafSnapshot.independentContiguous)
    idxPool = ip.map(ExactLeafSnapshot.independentContiguous)
    idxBufferKV = ibk.map(ExactLeafSnapshot.independentContiguous)
    idxBufferGate = ibg.map(ExactLeafSnapshot.independentContiguous)
    recordAllocation()
    return offset == position
  }

  func copy() -> any KVCache {
    // Deep copy: clone local KV plus all pool/buffer slots so the snapshot is
    // fully independent of the original cache.
    guard let dup = try? NativeDeepseekV4Cache(
      slidingWindow: slidingWindow, compressRatio: compressRatio, snap: snap, allocation: allocation)
    else {
      preconditionFailure("DeepSeek V4 cache copy violated its own init invariants")
    }
    let localState = local.state
    if !localState.isEmpty {
      // RotatingKVCache writes decode tokens into its ring in place. An
      // ellipsis slice is only a view, so the retained checkpoint would be
      // overwritten before the snapshot is consumed; `* 1` forces independent
      // buffers that the snapshot caller materializes in one MLX.eval.
      dup.local.state = localState.map { $0 * 1 }
    }
    dup.local.metaState = local.metaState
    dup.compPool = compPool?[.ellipsis]
    dup.compBufferKV = compBufferKV?[.ellipsis]
    dup.compBufferGate = compBufferGate?[.ellipsis]
    dup.idxPool = idxPool?[.ellipsis]
    dup.idxBufferKV = idxBufferKV?[.ellipsis]
    dup.idxBufferGate = idxBufferGate?[.ellipsis]
    dup.rowDType = rowDType
    dup.recordAllocation()
    return dup
  }

  // MARK: - Compressor/Indexer state accessors

  func getBuffers(_ key: BranchKey) -> (kv: MLXArray?, gate: MLXArray?) {
    switch key {
    case .compressor: return (compBufferKV, compBufferGate)
    case .indexer: return (idxBufferKV, idxBufferGate)
    }
  }

  func setBuffers(_ key: BranchKey, kv: MLXArray?, gate: MLXArray?) {
    defer { recordAllocation() }
    switch key {
    case .compressor:
      compBufferKV = kv
      compBufferGate = gate
    case .indexer:
      idxBufferKV = kv
      idxBufferGate = gate
    }
  }

  /// The branch's full pooled history, `(B, rows, features)`, or nil when no
  /// window has completed yet.
  func getPooled(_ key: BranchKey) -> MLXArray? {
    switch key {
    case .compressor:
      guard let snap, let compPool else { return compPool }
      let split = compPool.dim(-1) - snap.ropeBytesPerToken
      let half = rowDType == .bfloat16 ? DType.bfloat16 : .float16
      return snap.unpackV4Row(compPool[.ellipsis, ..<split], rope: compPool[.ellipsis, split...].view(dtype: half),
        dtype: rowDType)
    case .indexer: return idxPool
    }
  }

  func setPooled(_ key: BranchKey, value: MLXArray?) {
    switch key {
    case .compressor:
      if let snap, let value {
        rowDType = value.dtype
        compPool = packedPoolRows(value, snap: snap)
      } else { compPool = value }
    case .indexer: idxPool = value
    }
    recordAllocation()
  }

  /// Append newly completed pooled rows and return the full active pool.
  func appendPooled(_ key: BranchKey, value: MLXArray) -> MLXArray {
    if value.dim(1) == 0 {
      return getPooled(key) ?? value
    }
    if key == .compressor, let snap {
      rowDType = value.dtype
      let packed = packedPoolRows(value, snap: snap)
      compPool = compPool.map { concatenated([$0, packed], axis: 1) } ?? packed
      recordAllocation()
      return getPooled(key)!
    }
    let merged = getPooled(key).map { concatenated([$0, value], axis: 1) } ?? value
    setPooled(key, value: merged)
    return merged
  }

  private func trimTrailingPoolRows(_ count: Int) {
    func trimmed(_ pool: MLXArray?) -> MLXArray? {
      guard let pool, pool.dim(1) > count else { return nil }
      return pool[0..., ..<(pool.dim(1) - count), 0...]
    }
    compPool = trimmed(compPool)
    idxPool = trimmed(idxPool)
  }

  private func packedPoolRows(_ rows: MLXArray, snap: NativeSnapMLACache) -> MLXArray {
    let encoded = snap.packV4Row(rows)
    return concatenated([encoded.latent, encoded.rope.view(dtype: .uint8)], axis: -1)
  }

  // MARK: - State (de)serialization helpers

  /// MLX state arrays cannot be nil, so a zero-row sentinel is substituted and
  /// recovered on the way back. Shape `(1, 0, 1)` fp32 — distinguishable from
  /// any real pool tensor by axis-1 size 0.
  private func serializableArray(_ arr: MLXArray?) -> MLXArray {
    guard let arr else {
      return MLXArray.zeros([1, 0, 1], dtype: .float32)
    }
    return arr
  }

  private func nullableFromArray(_ arr: MLXArray) -> MLXArray? {
    if arr.ndim >= 2 && arr.dim(1) == 0 {
      return nil
    }
    return arr
  }
}
