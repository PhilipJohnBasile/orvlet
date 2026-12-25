// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Adapted from Osaurus vmlx-swift DeepseekV4 math (MIT); see THIRD-PARTY-NOTICES.md.
// Modified by Orvlet: public MLX Swift operations and Orvlet cache integration.

import Foundation
import MLX
import MLXLMCommon
import MLXNN

/// Correctness-required DeepSeek V4 math. Each helper is pure (no module state,
/// no cache) so it is unit-testable with synthetic tensors.
///
/// Reference semantics come from the Osaurus vmlx-swift `DeepseekV4MathHelpers`
/// eager paths and the authoritative `sqrtsoftplus_select` selector body in
/// `DeepseekV4.swift`. Compiled-region machinery, Metal kernels, the stage
/// profiler, layer tracing, weight checksums, tiled pool attention and e4m3 QAT
/// round-trips are intentionally not ported.
enum NativeDeepseekV4Math {
  static func invalid(_ message: String) -> CoreFailure {
    .init(code: "invalid_model", message: message)
  }

  // MARK: - Partial RoPE (traditional / interleaved)

  /// Apply traditional/interleaved RoPE on the trailing `dimensions` of the
  /// last axis; the first `headDim - dimensions` dims pass through.
  ///
  /// DSV4 rotates ADJACENT pairs `(x[..., 0], x[..., 1])`, `(x[..., 2], x[..., 3])`,
  /// ... (`traditional=True` in the Python reference) — NOT split-half
  /// `(x[..., :D/2], x[..., D/2:])`. The wrong convention scrambles positional
  /// information across the head dim and the model decodes repeating-token
  /// loops. `inverse` flips the sin sign (conjugate rotation) and is used on
  /// attention OUTPUT so the residual-stream contribution is position-agnostic.
  ///
  /// `cos`/`sin` broadcast over the leading axes and match `(..., L, dimensions/2)`.
  static func applyPartialRoPE(
    _ x: MLXArray, cos: MLXArray, sin: MLXArray, dimensions: Int,
    inverse: Bool = false
  ) -> MLXArray {
    let headDim = x.dim(-1)
    precondition(dimensions >= 0 && dimensions <= headDim,
      "DeepSeek V4 partial RoPE dimension must be within the head dim")
    let noPoseDim = headDim - dimensions
    if noPoseDim == 0 {
      return rotateHalf(x, cos: cos, sin: sin, inverse: inverse)
    }
    let nope = x[.ellipsis, 0..<noPoseDim]
    let pe = x[.ellipsis, noPoseDim...]
    let rotated = rotateHalf(pe, cos: cos, sin: sin, inverse: inverse)
    return concatenated([nope, rotated], axis: -1)
  }

  /// Traditional/interleaved rotation of adjacent pairs. Despite the historical
  /// `rotateHalf` name in the reference, this reshapes the last axis from `D` to
  /// `(D/2, 2)` so the trailing pair is the `(real, imag)` tuple of each
  /// rotation — it is NOT the split-half RoPE variant.
  private static func rotateHalf(
    _ x: MLXArray, cos: MLXArray, sin: MLXArray, inverse: Bool
  ) -> MLXArray {
    // Cast cos/sin to the activation dtype before applying RoPE: the frequency
    // table is built in fp32, but promoting Q/K to fp32 here would drag the
    // whole residual stream up with it on layer 0.
    let c = cos.asType(x.dtype)
    let sinForDirection = inverse ? -sin : sin
    let s = sinForDirection.asType(x.dtype)
    let lastDim = x.dim(-1)
    precondition(lastDim.isMultiple(of: 2),
      "DeepSeek V4 interleaved RoPE requires an even rotation width")
    let halfDim = lastDim / 2
    let xPaired = x.reshaped(Array(x.shape.dropLast()) + [halfDim, 2])
    let x0 = xPaired[.ellipsis, 0]
    let x1 = xPaired[.ellipsis, 1]
    let r0 = x0 * c - x1 * s
    let r1 = x0 * s + x1 * c
    return stacked([r0, r1], axis: -1).reshaped(x.shape)
  }

  // MARK: - YaRN RoPE frequency table

  /// YaRN inverse-frequency table.
  ///
  /// `factor` (here `scale`) of 1.0 returns the plain table. The correction
  /// ramp matches the pinned DSV4 source's `find_correction_range`:
  /// `betaFast` owns the low index and `betaSlow` the high index (reversing
  /// them collapses the intended ramp into a clamped step for the production
  /// parameters), and `high = min(..., dimensions - 1)` follows the source.
  static func yarnInvFreq(
    dimensions: Int, theta: Float, scale: Double, originalMaxPosition: Int,
    betaFast: Float = 32, betaSlow: Float = 1
  ) -> MLXArray {
    let factor = Float(scale)
    let dimF = Float(dimensions)
    let halfDim = dimensions / 2
    var invFreq = [Float]()
    invFreq.reserveCapacity(halfDim)
    for i in 0..<halfDim {
      let exponent = Float(2 * i) / dimF
      invFreq.append(1.0 / pow(theta, exponent))
    }
    let invFreqArr = MLXArray(invFreq)
    if factor == 1.0 {
      return invFreqArr
    }

    let twoPi = Float.pi * 2
    func correctionDim(_ beta: Float) -> Float {
      dimF * log(Float(originalMaxPosition) / (beta * twoPi)) / (2.0 * log(theta))
    }
    let low = max(0.0, floor(correctionDim(betaFast)))
    let high = min(Float(dimensions - 1), ceil(correctionDim(betaSlow)))
    let rangeWidth = max(high - low, 0.001)

    var ramp = [Float]()
    ramp.reserveCapacity(halfDim)
    for i in 0..<halfDim {
      let t = (Float(i) - low) / rangeWidth
      ramp.append(max(0.0, min(1.0, t)))
    }
    let rampArr = MLXArray(ramp)
    let smooth = MLXArray(Float(1.0)) - rampArr
    let scaled = invFreqArr / factor
    return scaled * (MLXArray(Float(1.0)) - smooth) + invFreqArr * smooth
  }

  // MARK: - sqrtsoftplus (MoE gate scoring)

  /// `sqrt(softplus(x)) = sqrt(log(1 + exp(x)))` — DSV4's routing score.
  /// `logAddExp(x, 0)` carries the overflow branch for large `x`.
  static func sqrtSoftplus(_ x: MLXArray) -> MLXArray {
    sqrt(logAddExp(x, MLXArray(Float(0))))
  }

  /// Top-k over sqrtsoftplus scores with a selection-only noaux bias.
  ///
  /// `bias` is used ONLY to pick the indices — once picked, the UNBIASED score
  /// is the expert weight. Using biased weights breaks coherence.
  ///
  /// Returns `(indices, weights)` with `indices` int32 `(..., topK)` and
  /// `weights` float32 `(..., topK)`.
  static func sqrtSoftplusSelect(
    logits: MLXArray, bias: MLXArray?, topK: Int, normalize: Bool,
    routingScale: Float
  ) -> (MLXArray, MLXArray) {
    precondition(topK > 0, "DeepSeek V4 sqrtsoftplus selection requires topK > 0")
    let scores = sqrtSoftplus(logits)
    let biased = bias.map { scores + $0 } ?? scores
    // argPartition returns unordered top-k; the reference keeps that order and
    // relies on the merge being deterministic for cache-hit byte equivalence.
    let topKIndices = argPartition(-biased, kth: topK - 1, axis: -1)[.ellipsis, 0..<topK]
      .asType(.int32)
    var weights = takeAlong(scores, topKIndices, axis: -1)
    if topK > 1 && normalize {
      weights = weights / weights.sum(axis: -1, keepDims: true)
    }
    weights = weights * routingScale
    return (topKIndices, weights.asType(.float32))
  }

  // MARK: - DSV4 limited SwiGLU

  /// `silu(min(gate, limit)) * clip(up, ±limit)`. The clamp, SiLU and multiply
  /// run in fp32 and cast back to the gate dtype only at the end — a precision
  /// contract across the 43-layer MoE stack.
  static func limitedSwiGLU(gate: MLXArray, up: MLXArray, limit: Float) -> MLXArray {
    let outputType = gate.dtype
    if limit > 0 {
      let gateF32 = minimum(gate.asType(.float32), limit)
      let upF32 = minimum(maximum(up.asType(.float32), -limit), limit)
      return (silu(gateF32) * upF32).asType(outputType)
    }
    return (silu(gate.asType(.float32)) * up.asType(.float32)).asType(outputType)
  }

  /// Routed DSV4 expert activation: the route score is multiplied while the
  /// limited-SwiGLU result is still fp32, then cast to the expert activation
  /// dtype before the quantized down projection.
  static func scoredLimitedSwiGLU(
    gate: MLXArray, up: MLXArray, scores: MLXArray, limit: Float
  ) -> MLXArray {
    let outputType = gate.dtype
    let scoreF32 = scores.asType(.float32)[.ellipsis, .newAxis, .newAxis]
    if limit > 0 {
      let gateF32 = minimum(gate.asType(.float32), limit)
      let upF32 = minimum(maximum(up.asType(.float32), -limit), limit)
      return (silu(gateF32) * upF32 * scoreF32).asType(outputType)
    }
    let body = silu(gate.asType(.float32)) * up.asType(.float32) * scoreF32
    return body.asType(outputType)
  }

  // MARK: - MoE routed/shared accumulation

  /// Routed expert outputs already include their per-route weights before the
  /// quantized down projection. Accumulate the expert axis in fp32; the caller
  /// adds the shared expert in fp32 and casts only once afterward.
  static func reduceRoutedExpertsFP32(_ routed: MLXArray) -> MLXArray {
    routed.asType(.float32).sum(axis: -2)
  }

  static func addSharedExpertFP32(
    _ routed: MLXArray, shared: MLXArray, outputDType: DType
  ) -> MLXArray {
    (routed.asType(.float32) + shared.asType(.float32)).asType(outputDType)
  }

  // MARK: - LM head fp32 matmul

  /// The reference `ParallelHead.get_logits` performs the lm_head matmul in
  /// fp32 — 4096-wide hidden contraction drops ~0.5 ULP per logit in bf16/fp16
  /// and flips arithmetic-style next-token answers. Quantized heads use the
  /// fused quantized matmul with fp32 activations (fp32 accumulation, packed
  /// weight reads); plain heads cast both sides to f32. Logits stay f32.
  static func lmHeadFP32(_ h: MLXArray, head: Linear) -> MLXArray {
    if let q = head as? QuantizedLinear {
      let hF32 = h.asType(.float32)
      var out = quantizedMM(
        hF32, q.weight, scales: q.scales, biases: q.biases,
        transpose: true,
        groupSize: q.groupSize, bits: q.bits, mode: q.mode)
      if let b = q.bias {
        out = out + b.asType(.float32)
      }
      return out
    }
    let wF32 = head.weight.asType(.float32)
    let hF32 = h.asType(.float32)
    var out = hF32.matmul(wF32.transposed())
    if let b = head.bias {
      out = out + b.asType(.float32)
    }
    return out
  }

  // MARK: - mHC split-Sinkhorn (collapse matrices)

  /// Pure-op split-Sinkhorn over `mixes` of shape `(..., (2 + hcMult) * hcMult)`.
  ///
  ///   pre  = sigmoid(mixes[..., :hc] * scale[0] + base[:hc]) + eps
  ///   post = 2 * sigmoid(mixes[..., hc:2hc] * scale[1] + base[hc:2hc])
  ///   comb = softmax(mixes[..., 2hc:] * scale[2] + base[2hc:], axis=-1) + eps
  ///          col-normalize; repeat (iters-1)x { row-normalize; col-normalize }
  ///
  /// The mix width is `(2 + hcMult) * hcMult`, NOT `3 * hcMult`.
  static func hcSplitSinkhornOps(
    mixes: MLXArray, scale: MLXArray, base: MLXArray, hcMult: Int,
    iters: Int = 20, eps: Float = 1e-6
  ) -> (pre: MLXArray, post: MLXArray, comb: MLXArray) {
    let mh = hcMult
    let mixHc = (2 + mh) * mh
    precondition(
      mixes.dim(-1) == mixHc,
      "DeepSeek V4 mHC mixes last dim must be (2+hcMult)*hcMult = \(mixHc), got \(mixes.dim(-1))")

    if let fused = NativeHotPathSinkhornMHC.compute(
      mixes: mixes, scale: scale, base: base, hcMult: mh, iters: iters, eps: eps)
    {
      return fused
    }

    // fp32 throughout: the Sinkhorn iterations underflow in fp16 on the
    // post-softmax row/col normalizations.
    let mixesF = mixes.asType(.float32)
    let scaleF = scale.asType(.float32)
    let baseF = base.asType(.float32)

    let preScale = scaleF[0]
    let postScale = scaleF[1]
    let combScale = scaleF[2]

    let basePre = baseF[0..<mh]
    let basePost = baseF[mh..<(2 * mh)]
    let baseComb = baseF[(2 * mh)...]

    let mixPre = mixesF[.ellipsis, 0..<mh]
    let mixPost = mixesF[.ellipsis, mh..<(2 * mh)]
    let mixCombFlat = mixesF[.ellipsis, (2 * mh)...]

    let pre = sigmoid(mixPre * preScale + basePre) + eps
    let post = sigmoid(mixPost * postScale + basePost) * Float(2.0)

    let leadShape = Array(mixCombFlat.shape.dropLast())
    var combRaw = mixCombFlat * combScale
    combRaw = combRaw.reshaped(leadShape + [mh, mh]) + baseComb.reshaped([mh, mh])
    var comb = softmax(combRaw, axis: -1) + eps
    comb = sinkhornColNormalize(comb, eps: eps)
    for _ in 0..<max(iters - 1, 0) {
      comb = sinkhornRowNormalize(comb, eps: eps)
      comb = sinkhornColNormalize(comb, eps: eps)
    }
    return (pre: pre, post: post, comb: comb)
  }

  private static func sinkhornRowNormalize(_ x: MLXArray, eps: Float) -> MLXArray {
    let rowSum = x.sum(axis: -1, keepDims: true)
    return x / (rowSum + eps)
  }

  private static func sinkhornColNormalize(_ x: MLXArray, eps: Float) -> MLXArray {
    let colSum = x.sum(axis: -2, keepDims: true)
    return x / (colSum + eps)
  }

  /// mHC pre (collapse). Mirrors Python `_hc_pre_impl`:
  ///   x_flat   = flatten(h, axis=2)               # (B, L, hc*hidden)
  ///   x_normed = x_flat * rsqrt(mean(x_flat^2) + normEps)
  ///   mixes    = x_normed @ fn.T                  # (B, L, (2+hc)*hc)
  ///   pre, post, comb = split-sinkhorn(mixes)
  ///   y        = sum(pre[..., None] * x_flat.reshape(B, L, hc, hidden), axis=2)
  ///
  /// `x` must be `(B, L, hcMult, hiddenSize)`; `hcMult`/`hiddenSize` are read
  /// off its trailing axes. `normEps` is the epsilon of the UNWEIGHTED input
  /// RMS norm, which the reference reads from `rms_norm_eps` while `eps` is
  /// `hc_eps` — DSV4 ships both at 1e-6 so the distinction is invisible there,
  /// but GLM-5.3 does not, so it stays explicit. When omitted it falls back to
  /// `eps`.
  static func hcPreGraph(
    x: MLXArray, fn: MLXArray, base: MLXArray, scale: MLXArray,
    eps: Float, iters: Int, normEps: Float? = nil
  ) -> (x: MLXArray, post: MLXArray, comb: MLXArray) {
    precondition(x.ndim == 4,
      "DeepSeek V4 mHC pre expects x shaped (B, L, hcMult, hiddenSize)")
    let B = x.dim(0)
    let L = x.dim(1)
    let hcMult = x.dim(-2)
    let hiddenSize = x.dim(-1)
    let xFlat = x.reshaped(B, L, hcMult * hiddenSize).asType(.float32)
    let reciprocalRMS = rsqrt(
      (xFlat * xFlat).mean(axis: -1, keepDims: true) + (normEps ?? eps))
    let mixes = xFlat.matmul(fn.asType(.float32).transposed()) * reciprocalRMS
    let (pre, post, comb) = hcSplitSinkhornOps(
      mixes: mixes, scale: scale, base: base,
      hcMult: hcMult, iters: iters, eps: eps)
    let xReshape = xFlat.reshaped(B, L, hcMult, hiddenSize)
    let y = (pre.expandedDimensions(axis: -1) * xReshape).sum(axis: -2)
    return (x: y.asType(x.dtype), post: post, comb: comb)
  }

  /// Official hyper-connection residual expansion. PyTorch broadcasts the
  /// first `comb` axis against the residual HC axis and sums that axis, which
  /// is algebraically `combᵀ @ residual`, NOT `comb @ residual`.
  static func hcExpandResidual(comb: MLXArray, residual: MLXArray) -> MLXArray {
    comb.asType(.float32).swappedAxes(-1, -2)
      .matmul(residual.asType(.float32))
  }

  /// mHC post (expand). Mirrors Python `_hc_post`:
  ///   y = post[..., None] * out[..., None, :] + combᵀ @ residual
  ///
  /// `out` is `(B, L, hiddenSize)`; `residual` is `(B, L, hcMult, hiddenSize)`;
  /// the result is `(B, L, hcMult, hiddenSize)` in `out`'s dtype.
  static func hcExpand(
    post: MLXArray, out: MLXArray, comb: MLXArray, residual: MLXArray
  ) -> MLXArray {
    let combResid = hcExpandResidual(comb: comb, residual: residual)
    return (
      post.asType(.float32).expandedDimensions(axis: -1)
        * out.asType(.float32).expandedDimensions(axis: -2)
        + combResid
    ).asType(out.dtype)
  }

  /// HyperHead reduce, `(B, L, hcMult, hiddenSize) -> (B, L, hiddenSize)`.
  /// Mirrors Python `_hc_head_reduce`:
  ///   x_flat   = flatten(x, axis=2)
  ///   x_normed = rms_norm(x_flat, ones, eps)     # unweighted, fp32
  ///   mixes    = x_normed @ headFn.T
  ///   pre      = sigmoid(mixes * headScale + headBase) + eps
  ///   y        = sum(pre[..., None] * x_flat.reshape(B, L, hc, hidden), axis=2)
  /// NO sum-to-1 normalization — the sigmoid weights are used as-is.
  static func hcReduce(
    headFn: MLXArray, headBase: MLXArray, headScale: MLXArray,
    x: MLXArray, eps: Float
  ) -> MLXArray {
    precondition(x.ndim == 4,
      "DeepSeek V4 HyperHead reduce expects x shaped (B, L, hcMult, hiddenSize)")
    let dtype = x.dtype
    let B = x.dim(0)
    let L = x.dim(1)
    let hcMult = x.dim(-2)
    let hiddenSize = x.dim(-1)
    let xFlat = x.reshaped(B, L, hcMult * hiddenSize)
    // Keep the wide RMS reduction and the tiny gate projection in fp32: Apple
    // GPUs differ in implicit bf16 accumulation over hcMult*hiddenSize spans.
    let xNormed = MLXFast.rmsNorm(
      xFlat.asType(.float32),
      weight: MLXArray.ones([hcMult * hiddenSize], dtype: .float32),
      eps: eps)
    let mixes = xNormed.matmul(headFn.asType(.float32).transposed())
    let pre = sigmoid(mixes * headScale.asType(.float32) + headBase.asType(.float32))
      + MLXArray(eps)
    let xReshape = xFlat.reshaped(B, L, hcMult, hiddenSize)
    return (pre.asType(dtype).expandedDimensions(axis: -1) * xReshape).sum(axis: -2)
      .asType(dtype)
  }

  // MARK: - Compressor + Indexer attention masks
  //
  // Visibility from query at raw position `q` to a key:
  //
  //   - Window key at raw position `r`:  q - window < r <= q
  //   - Compressed key at chunk index `k` covering raw range
  //     [k*ratio, (k+1)*ratio):  (k + 1) * ratio <= q + 1
  //
  // All helpers return 4D bool arrays of shape (B, 1, S, L_kv) that broadcast
  // onto SDPA attention scores (B, H, S, L_kv). Building 4D directly avoids
  // SDPA broadcast bugs.

  /// Per-query visibility into the local sliding-window cache.
  ///
  /// `keyLength` is the number of slots currently filled in the rotating cache
  /// (== `window` once the buffer wraps). The trailing `keyLength` raw positions
  /// map to raw token indices `(offset + queries) - keyLength + i` for slot `i`.
  /// Returns shape `(batch, 1, queries, keyLength)`.
  static func buildWindowMask(
    batch: Int, queries: Int, offset: Int, window: Int, keyLength: Int
  ) -> MLXArray {
    let qPos = MLXArray(Int32(offset)..<Int32(offset + queries))
      .expandedDimensions(axis: 0)
      .reshaped(1, queries)
    let cacheK = MLXArray(Int32(0)..<Int32(keyLength))
    let rawPosAtK = MLXArray(Int32((offset + queries) - keyLength)) + cacheK
    let qPos3 = qPos.expandedDimensions(axis: -1)
    let raw3 = rawPosAtK.expandedDimensions(axes: [0, 1])
    let lower = raw3 .> (qPos3 - MLXArray(Int32(window)))
    let upper = raw3 .<= qPos3
    let visible = logicalAnd(lower, upper)
    let v4 = visible.expandedDimensions(axis: 1)
    return broadcast(v4, to: [batch, 1, queries, keyLength])
  }

  /// Per-query causal visibility into the compressor's pooled chunks. Chunk `k`
  /// covers raw positions `[k*ratio, (k+1)*ratio)` and becomes visible to query
  /// `q` once that whole chunk has been observed: `(k+1)*ratio <= q+1`.
  /// Returns shape `(batch, 1, queryLength, keyLength)`.
  static func compressedVisibility(
    batch: Int, queryLength: Int, queryOffset: Int, keyLength: Int, ratio: Int
  ) -> MLXArray {
    let qPos = MLXArray(Int32(queryOffset)..<Int32(queryOffset + queryLength))
      .expandedDimensions(axis: 0)
      .reshaped(1, queryLength)
    let k = MLXArray(Int32(0)..<Int32(keyLength))
    let lhs = (k + MLXArray(Int32(1))) * MLXArray(Int32(ratio))
    let rhs = qPos + MLXArray(Int32(1))
    let lhs3 = lhs.expandedDimensions(axes: [0, 1])
    let rhs3 = rhs.expandedDimensions(axis: -1)
    let visible = lhs3 .<= rhs3
    let v4 = visible.expandedDimensions(axis: 1)
    return broadcast(v4, to: [batch, 1, queryLength, keyLength])
  }

  /// Apply DSV4's block-causal compressed-pool visibility before HSA indexer
  /// top-k selection. The later SDPA mask is still the final authority, but
  /// masking here prevents argpartition from spending the whole top-k budget on
  /// future chunks that are later filtered out.
  ///
  /// `scores` shape: `(B, S, compressedLen)`.
  static func causalMaskedIndexerScores(
    _ scores: MLXArray, offset: Int, ratio: Int
  ) -> MLXArray {
    let batch = scores.dim(0)
    let queryLength = scores.dim(1)
    let compressedLen = scores.dim(2)
    guard queryLength > 1, compressedLen > 0 else { return scores }

    let visible = compressedVisibility(
      batch: batch, queryLength: queryLength, queryOffset: offset,
      keyLength: compressedLen, ratio: ratio
    ).squeezed(axis: 1)
    let negLarge = MLXArray(Float(-1.0e30), dtype: scores.dtype)
    return which(visible, scores, negLarge)
  }

  /// AND the per-query indexer top-k selection onto a compressed visibility
  /// mask. `topk` is the indexer's `(B, S, K)` int array of selected chunk
  /// indices; returns `(B, 1, S, compressedLen)` bool — true only when chunk
  /// index `c` appears in `topk[b, s, :]`.
  static func indexerSelectionMask(topk: MLXArray, compressedLen: Int) -> MLXArray {
    let topk4 = topk.expandedDimensions(axis: -1)
    let kRange = MLXArray(Int32(0)..<Int32(compressedLen))
      .expandedDimensions(axes: [0, 1, 2])
    let eq = topk4 .== kRange
    let selected = eq.any(axis: -2)
    return selected.expandedDimensions(axis: 1)
  }
}
