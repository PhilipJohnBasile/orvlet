// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Architecture follows the DeepSeek V4 reference ported by Osaurus vmlx-swift (MIT);
// see THIRD-PARTY-NOTICES.md.
// Modified by Orvlet: public MLX Swift APIs, strict loading, and legacy JANGTQ routed
// experts admitted through NativeJANGTQ.swift.

import Foundation
import MLX
import MLXLLM
import MLXLMCommon
import MLXNN

/// MLA attention with grouped low-rank output projection, learned per-head
/// sink logits, inverse output RoPE, and (on compressor layers) pooled global
/// context selected by the sparse indexer.
final class NativeDeepseekV4Attention: Module {
  static func invalid(_ message: String) -> CoreFailure {
    .init(code: "invalid_model", message: message)
  }

  let config: NativeDeepseekV4Contract
  let numHeads: Int
  let headDim: Int
  let ropeDim: Int
  let oGroups: Int
  let oLoraRank: Int
  let compressRatio: Int
  let scale: Float

  @ModuleInfo(key: "wq_a") var wqA: Linear
  @ModuleInfo(key: "wq_b") var wqB: Linear
  @ModuleInfo(key: "wkv") var wkv: Linear
  @ModuleInfo(key: "wo_a") var woA: Linear
  @ModuleInfo(key: "wo_b") var woB: Linear
  /// Runs on `q_lora_rank` before `wq_b`, not on the head dim.
  @ModuleInfo(key: "q_norm") var qNorm: RMSNorm
  @ModuleInfo(key: "kv_norm") var kvNorm: RMSNorm
  /// One learned sink logit per head, only when `use_attn_sink` is set.
  @ParameterInfo(key: "attn_sink") var attnSink: MLXArray?
  @ModuleInfo(key: "compressor") var compressor: NativeDeepseekV4Compressor?
  @ModuleInfo(key: "indexer") var indexer: NativeDeepseekV4Indexer?
  let rope: NativeDeepseekV4RoPE

  init(_ config: NativeDeepseekV4Contract, layer: Int) throws {
    self.config = config
    self.numHeads = config.numAttentionHeads
    self.headDim = config.headDim
    self.ropeDim = config.qkRopeHeadDim
    self.oGroups = config.oGroups
    self.oLoraRank = config.oLoraRank
    self.compressRatio = config.compressRatio(layer: layer)
    self.scale = 1.0 / sqrt(Float(config.headDim))
    self._wqA.wrappedValue = Linear(config.hiddenSize, config.qLoraRank, bias: false)
    self._wqB.wrappedValue = Linear(config.qLoraRank, numHeads * headDim, bias: false)
    self._wkv.wrappedValue = Linear(config.hiddenSize, headDim, bias: false)
    self._woA.wrappedValue = Linear(
      numHeads * headDim / oGroups, oGroups * oLoraRank, bias: false)
    self._woB.wrappedValue = Linear(oGroups * oLoraRank, config.hiddenSize, bias: false)
    self._qNorm.wrappedValue = RMSNorm(dimensions: config.qLoraRank, eps: config.rmsNormEps)
    self._kvNorm.wrappedValue = RMSNorm(dimensions: headDim, eps: config.rmsNormEps)
    self._attnSink.wrappedValue = config.useAttnSink ? MLXArray.zeros([numHeads]) : nil
    self.rope = NativeDeepseekV4RoPE(
      dimensions: ropeDim,
      theta: config.ropeTheta(forLayer: layer),
      scale: compressRatio > 0 ? config.ropeScalingFactor : 1.0,
      originalMaxPosition: config.ropeScalingOriginalMax)
    if config.hasCompressor(layer: layer) {
      self._compressor.wrappedValue = try NativeDeepseekV4Compressor(
        config, compressRatio: compressRatio, headDim: headDim)
      if compressRatio == 4 {
        self._indexer.wrappedValue = try NativeDeepseekV4Indexer(
          config, compressRatio: compressRatio)
      }
    }
  }

  func callAsFunction(_ x: MLXArray, cache: KVCache?) -> MLXArray {
    let B = x.dim(0)
    let L = x.dim(1)
    let offset = cache?.offset ?? 0

    // Q: low-rank up-projection, per-head unit-weight RMSNorm, single latent
    // KV head broadcast to every query head.
    let qResidual = qNorm(wqA(x))
    var q = wqB(qResidual).reshaped(B, L, numHeads, headDim)
    if !config.isV41 {
      q = MLXFast.rmsNorm(
        q, weight: MLXArray.ones([headDim], dtype: q.dtype), eps: config.rmsNormEps)
    }
    q = q.transposed(0, 2, 1, 3)
    var kv = kvNorm(wkv(x)).reshaped(B, L, 1, headDim).transposed(0, 2, 1, 3)

    let (cosT, sinT) = rope.cosSin(offset: offset, length: L)
    let cosQ = cosT.expandedDimensions(axes: [0, 1])
    let sinQ = sinT.expandedDimensions(axes: [0, 1])
    q = NativeDeepseekV4Math.applyPartialRoPE(q, cos: cosQ, sin: sinQ, dimensions: ropeDim)
    kv = NativeDeepseekV4Math.applyPartialRoPE(kv, cos: cosQ, sin: sinQ, dimensions: ropeDim)

    // K and V are the same latent row; the sliding window owns the local keys.
    var keys = kv
    if let cache {
      (keys, _) = cache.update(keys: kv, values: kv)
    }
    var fullKV = keys
    let windowLen = fullKV.dim(2)

    // Pooled global context (compressor layers): every completed chunk becomes
    // an extra key/value; ratio-4 layers keep only indexer-selected rows.
    var poolMask: MLXArray? = nil
    if compressRatio > 0 {
      let v4Cache = cache as? NativeDeepseekV4Cache
      if v4Cache != nil || L >= compressRatio {
        if let comp = compressor {
          let pooledAll = comp(x, rope: rope, cache: v4Cache, startPos: offset)
          let W = pooledAll.dim(1)
          var topK: MLXArray? = nil
          if compressRatio == 4, let idx = indexer {
            topK = idx(
              x, qResidual: qResidual, rope: rope, positionRope: rope,
              cache: v4Cache, startPos: offset)
          }
          if W > 0 {
            if L == 1 {
              var pooled = pooledAll
              if let tk = topK {
                let k = tk.dim(-1)
                let pooledBroad = broadcast(
                  pooled.expandedDimensions(axes: [1, 2]), to: [B, 1, L, W, headDim])
                let idxBroad = broadcast(
                  tk.expandedDimensions(axes: [1, 4]), to: [B, 1, L, k, headDim])
                pooled = takeAlong(pooledBroad, idxBroad, axis: 3).reshaped(B, 1, k, headDim)
              } else {
                pooled = pooled.expandedDimensions(axis: 1)
              }
              fullKV = concatenated([fullKV, pooled], axis: 2)
            } else {
              var compMask = NativeDeepseekV4Math.compressedVisibility(
                batch: B, queryLength: L, queryOffset: offset, keyLength: W,
                ratio: compressRatio)
              if let tk = topK {
                compMask = MLX.logicalAnd(
                  compMask, NativeDeepseekV4Math.indexerSelectionMask(topk: tk, compressedLen: W))
              }
              poolMask = compMask
              fullKV = concatenated([fullKV, pooledAll.expandedDimensions(axis: 1)], axis: 2)
            }
          }
        }
      }
    }

    if L > 1 {
      // Multi-token queries see only their sliding window of local keys and
      // only pool rows whose summarized window has fully ended.
      var mask = NativeDeepseekV4Math.buildWindowMask(
        batch: B, queries: L, offset: offset, window: config.slidingWindow, keyLength: windowLen)
      if let poolMask {
        mask = concatenated([mask, poolMask], axis: -1)
      }
      return finish(q: q, fullKV: fullKV, mask: .array(mask), cosT: cosT, sinT: sinT)
    }
    // Single-token decode: every cached row is causally visible, including the
    // selected pool rows the indexer already screened.
    return finish(q: q, fullKV: fullKV, mask: .none, cosT: cosT, sinT: sinT)
  }

  private func finish(
    q: MLXArray, fullKV: MLXArray,
    mask: MLXFast.ScaledDotProductAttentionMaskMode, cosT: MLXArray, sinT: MLXArray
  ) -> MLXArray {
    let attended = MLXFast.scaledDotProductAttention(
      queries: q, keys: fullKV, values: fullKV, scale: scale, mask: mask,
      sinks: config.useAttnSink ? attnSink?.asType(q.dtype) : nil)
    return outMath(attended, cosT: cosT, sinT: sinT)
  }

  /// Inverse partial RoPE on the attention output, then the grouped low-rank
  /// output projection (`bsgd,grd->bsgr`) followed by `wo_b`.
  private func outMath(_ sdpaOut: MLXArray, cosT: MLXArray, sinT: MLXArray) -> MLXArray {
    let B = sdpaOut.dim(0)
    let L = sdpaOut.dim(2)
    let cosI = cosT.expandedDimensions(axes: [0, 1])
    let sinI = sinT.expandedDimensions(axes: [0, 1])
    var output = NativeDeepseekV4Math.applyPartialRoPE(
      sdpaOut, cos: cosI, sin: sinI, dimensions: ropeDim, inverse: true)
    output = output.transposed(0, 2, 1, 3).reshaped(B, L, numHeads * headDim)
    let groupFeat = (numHeads * headDim) / oGroups
    let oReshape = output.reshaped(B, L, oGroups, groupFeat)
    let oA: MLXArray
    if let qwo = woA as? QuantizedLinear {
      // A packed quantized weight cannot be reshaped element-wise; dispatch
      // per-group slabs through the fused quantized matmul instead.
      let xT = oReshape.transposed(2, 0, 1, 3)
      let wPacked = qwo.weight.reshaped(oGroups, oLoraRank, -1).expandedDimensions(axis: 1)
      let wScales = qwo.scales.reshaped(oGroups, oLoraRank, -1).expandedDimensions(axis: 1)
      let wBiases = qwo.biases?.reshaped(oGroups, oLoraRank, -1).expandedDimensions(axis: 1)
      let outQ = quantizedMM(
        xT, wPacked, scales: wScales, biases: wBiases,
        transpose: true, groupSize: qwo.groupSize, bits: qwo.bits, mode: qwo.mode)
      oA = outQ.transposed(1, 2, 0, 3).reshaped(B, L, oGroups * oLoraRank)
    } else {
      let woaW = woA.weight.reshaped(oGroups, oLoraRank, groupFeat)
      oA = einsum("bsgd,grd->bsgr", oReshape, woaW).reshaped(B, L, oGroups * oLoraRank)
    }
    return woB(oA)
  }
}

// MARK: - MoE gate (sqrtsoftplus scoring + hash routing)

final class NativeDeepseekV4MoEGate: Module {
  let config: NativeDeepseekV4Contract
  let topK: Int
  let isHashLayer: Bool

  /// Gate projection `(nRoutedExperts, hiddenSize)`, computed in fp32.
  @ParameterInfo(key: "weight") var weight: MLXArray
  /// Noaux selection bias (non-hash layers only): picks the experts, never
  /// scales their weights. Published packs ship none on hash layers.
  @ParameterInfo(key: "bias") var bias: MLXArray?
  /// Hash routing table `(vocabSize, numExpertsPerTok)`, hash layers only.
  @ParameterInfo(key: "tid2eid") var tid2eid: MLXArray?

  init(_ config: NativeDeepseekV4Contract, layer: Int) {
    self.config = config
    self.topK = config.numExpertsPerTok
    self.isHashLayer = config.isHashLayer(layer)
    self._weight.wrappedValue = MLXArray.zeros(
      [config.nRoutedExperts, config.hiddenSize], dtype: .float32)
    self._bias.wrappedValue =
      isHashLayer ? nil : MLXArray.zeros([config.nRoutedExperts], dtype: .float32)
    self._tid2eid.wrappedValue =
      isHashLayer ? MLXArray.zeros([config.vocabSize, topK], dtype: .int32) : nil
  }

  /// Returns `(indices, scores)` with `indices` `(B, L, topK)` int32 and
  /// `scores` `(B, L, topK)` float32.
  func callAsFunction(_ x: MLXArray, inputIds: MLXArray?) -> (MLXArray, MLXArray) {
    let logits = x.asType(.float32).matmul(weight.asType(.float32).transposed())
    if isHashLayer, let ids = inputIds, let tid2eid {
      // Hash layers route through the pre-stamped table but weight each
      // selected expert by its own per-token sqrtsoftplus score.
      let scores = NativeDeepseekV4Math.sqrtSoftplus(logits)
      let indices = tid2eid[ids].asType(.int32)
      var weights = takeAlong(scores, indices, axis: -1)
      if config.normTopkProb {
        weights = weights / (weights.sum(axis: -1, keepDims: true) + 1e-20)
      }
      weights = weights * config.routedScalingFactor
      return (indices, weights.asType(.float32))
    }
    return NativeDeepseekV4Math.sqrtSoftplusSelect(
      logits: logits, bias: bias, topK: topK,
      normalize: config.normTopkProb, routingScale: config.routedScalingFactor)
  }
}

// MARK: - Dense MLP (shared expert) with DSV4 limited SwiGLU

final class NativeDeepseekV4DenseMLP: Module, UnaryLayer {
  @ModuleInfo(key: "gate_proj") var gateProj: Linear
  @ModuleInfo(key: "up_proj") var upProj: Linear
  @ModuleInfo(key: "down_proj") var downProj: Linear
  let swigluLimit: Float

  init(hiddenSize: Int, intermediateSize: Int, swigluLimit: Float) {
    self.swigluLimit = swigluLimit
    self._gateProj.wrappedValue = Linear(hiddenSize, intermediateSize, bias: false)
    self._upProj.wrappedValue = Linear(hiddenSize, intermediateSize, bias: false)
    self._downProj.wrappedValue = Linear(intermediateSize, hiddenSize, bias: false)
  }

  func callAsFunction(_ x: MLXArray) -> MLXArray {
    downProj(
      NativeDeepseekV4Math.limitedSwiGLU(
        gate: gateProj(x), up: upProj(x), limit: swigluLimit))
  }
}

// MARK: - MoE (SwitchGLU or JANGTQ routed + shared expert)

final class NativeDeepseekV4MoE: Module, UnaryLayer {
  let config: NativeDeepseekV4Contract
  let swigluLimit: Float
  let gate: NativeDeepseekV4MoEGate
  /// Canonical stacked expert storage: an affine `SwitchGLU`, whose leaf
  /// projections run directly so the limited-SwiGLU clamp and the fp32 route
  /// weighting keep their reference order around the down projection, or a
  /// `NativeJANGTQSwitchGLU` for legacy JANGTQ codebook packs.
  @ModuleInfo(key: "switch_mlp") var switchMLP: Module
  @ModuleInfo(key: "shared_experts") var sharedExperts: NativeDeepseekV4DenseMLP

  init(
    _ config: NativeDeepseekV4Contract, layer: Int, routedExperts: NativeJANGTQSwitchGLU? = nil
  ) {
    self.config = config
    self.swigluLimit = config.swigluLimit
    self.gate = NativeDeepseekV4MoEGate(config, layer: layer)
    if let routedExperts {
      self._switchMLP.wrappedValue = routedExperts
    } else {
      self._switchMLP.wrappedValue = SwitchGLU(
        inputDims: config.hiddenSize,
        hiddenDims: config.moeIntermediateSize,
        numExperts: config.nRoutedExperts,
        bias: false)
    }
    self._sharedExperts.wrappedValue = NativeDeepseekV4DenseMLP(
      hiddenSize: config.hiddenSize,
      intermediateSize: config.moeIntermediateSize * config.nSharedExperts,
      swigluLimit: config.swigluLimit)
  }

  /// Replaces the affine placeholder when the checkpoint itself declares
  /// legacy JANGTQ banks (`NativeDeepseekV4Model.sanitize`).
  func adoptJANGTQ(_ experts: NativeJANGTQSwitchGLU) {
    do {
      try update(modules: ModuleChildren.unflattened(["switch_mlp": experts]), verify: .none)
    } catch {
      preconditionFailure("DeepSeek V4 switch_mlp accepts any expert module: \(error)")
    }
  }

  /// `UnaryLayer` shim: hash layers need the request's token ids, so this
  /// entry point serves the non-hash gate only.
  func callAsFunction(_ x: MLXArray) -> MLXArray {
    callAsFunction(x, inputIds: nil)
  }

  func callAsFunction(_ x: MLXArray, inputIds: MLXArray?) -> MLXArray {
    let (indices, scores) = gate(x, inputIds: inputIds)
    let routed: MLXArray
    if let jangtq = switchMLP as? NativeJANGTQSwitchGLU {
      // The vendor scored down kernel applies the route weights and sums the
      // routes in fp32: the same fp32 routed reduction as the affine path.
      routed = jangtq.reduced(x, indices: indices, scores: scores)
    } else {
      routed = NativeDeepseekV4Math.reduceRoutedExpertsFP32(
        routedExperts(x, indices: indices, scores: scores))
    }
    return NativeDeepseekV4Math.addSharedExpertFP32(
      routed, shared: sharedExperts(x), outputDType: x.dtype)
  }

  private func routedExperts(_ x: MLXArray, indices: MLXArray, scores: MLXArray) -> MLXArray {
    guard let (gateProj, upProj, downProj) = expertProjections() else {
      return MLXArray.zeros(indices.shape + [x.dim(-1)], dtype: x.dtype)
    }
    var expanded = MLX.expandedDimensions(x, axes: [-2, -3])
    // Mirror SwitchGLU's dispatch: sort the assignments so the gathered
    // matmuls stay dense, and keep the scores aligned with the sorted rows.
    let doSort = indices.size >= 64
    var idx = indices
    var inverseOrder = MLXArray()
    var alignedScores = scores
    if doSort {
      alignedScores = scores.flattened()[argSort(indices.flattened())]
      (expanded, idx, inverseOrder) = gatherSort(x: expanded, indices: indices)
    }
    let xUp = upProj(expanded, idx, sortedIndices: doSort)
    let xGate = gateProj(expanded, idx, sortedIndices: doSort)
    let activated = NativeDeepseekV4Math.scoredLimitedSwiGLU(
      gate: xGate, up: xUp, scores: alignedScores, limit: swigluLimit)
    var out = downProj(activated, idx, sortedIndices: doSort)
    if doSort {
      out = scatterUnsort(x: out, invOrder: inverseOrder, shape: indices.shape)
    }
    return MLX.squeezed(out, axis: -2)
  }

  private final class ExpertProjectionCache: @unchecked Sendable {
    var cached: (SwitchLinear, SwitchLinear, SwitchLinear)?
  }

  private let projectionCache = ExpertProjectionCache()

  override func update(
    parameters: ModuleParameters, verify: Module.VerifyUpdate, path: [String] = [], modulePath: [String] = []
  ) throws -> Self {
    projectionCache.cached = nil
    return try super.update(parameters: parameters, verify: verify, path: path, modulePath: modulePath)
  }

  override func update(
    modules: ModuleChildren, verify: Module.VerifyUpdate, path: [String] = [], modulePath: [String] = []
  ) throws -> Self {
    projectionCache.cached = nil
    return try super.update(modules: modules, verify: verify, path: path, modulePath: modulePath)
  }

  /// Resolves the `SwitchGLU` leaves once after weight/module updates and caches them outside MLX
  /// parameter reflection so decode avoids 58x/token `leafModules().flattened()` walks.
  private func expertProjections() -> (SwitchLinear, SwitchLinear, SwitchLinear)? {
    if let hit = projectionCache.cached {
      return hit
    }
    var found: [String: SwitchLinear] = [:]
    for (name, module) in switchMLP.leafModules().flattened() {
      if let linear = module as? SwitchLinear {
        found[name] = linear
      }
    }
    guard let gateProj = found["gate_proj"], let upProj = found["up_proj"],
      let downProj = found["down_proj"]
    else {
      NativeForwardFailureLatch.recordCurrent(
        code: "provider_failure",
        message: "DeepSeek V4 switch_mlp is missing its expert projections.")
      return nil
    }
    let triplet = (gateProj, upProj, downProj)
    projectionCache.cached = triplet
    return triplet
  }
}

// MARK: - mHC Hyper-Connection (per-block collapse + expand)

final class NativeDeepseekV4HyperConnection: Module {
  let hcMult: Int
  let hcIters: Int
  let hcEps: Float
  /// `rms_norm_eps` of the unweighted input norm, distinct from `hc_eps`.
  let hcNormEps: Float
  /// `hc_{attn,ffn}_fn`: `((2 + hcMult) * hcMult, hcMult * hiddenSize)`.
  @ParameterInfo(key: "fn") var fn: MLXArray
  /// `hc_{attn,ffn}_scale`: `(3,)`.
  @ParameterInfo(key: "scale") var scale: MLXArray
  /// `hc_{attn,ffn}_base`: `((2 + hcMult) * hcMult,)`.
  @ParameterInfo(key: "base") var base: MLXArray

  init(_ config: NativeDeepseekV4Contract) {
    self.hcMult = config.hcMult
    self.hcIters = config.hcSinkhornIters
    self.hcEps = config.hcEps
    self.hcNormEps = config.rmsNormEps
    let mixHc = (2 + config.hcMult) * config.hcMult
    self._fn.wrappedValue = MLXArray.zeros([mixHc, config.hcMult * config.hiddenSize])
    self._scale.wrappedValue = MLXArray.zeros([3])
    self._base.wrappedValue = MLXArray.zeros([mixHc])
  }

  /// Collapse `(B, L, hcMult, hiddenSize)` to `(B, L, hiddenSize)` plus the
  /// expand coefficients.
  func collapse(_ h: MLXArray) -> (x: MLXArray, post: MLXArray, comb: MLXArray) {
    NativeDeepseekV4Math.hcPreGraph(
      x: h, fn: fn, base: base, scale: scale,
      eps: hcEps, iters: hcIters, normEps: hcNormEps)
  }

  func coefficients(_ h: MLXArray) -> (pre: MLXArray, post: MLXArray, comb: MLXArray) {
    let flat = h.reshaped(h.dim(0), h.dim(1), hcMult * h.dim(-1)).asType(.float32)
    let inverseRMS = rsqrt((flat * flat).mean(axis: -1, keepDims: true) + hcNormEps)
    return NativeDeepseekV4Math.hcSplitSinkhornOps(
      mixes: flat.matmul(fn.asType(.float32).transposed()) * inverseRMS,
      scale: scale, base: base, hcMult: hcMult, iters: hcIters, eps: hcEps)
  }

  /// Expand the block output back into the residual stream.
  func expand(blockOut: MLXArray, residual: MLXArray, post: MLXArray, comb: MLXArray) -> MLXArray {
    NativeDeepseekV4Math.hcExpand(post: post, out: blockOut, comb: comb, residual: residual)
  }
}

// MARK: - HyperHead (top-of-model mHC reduce)

final class NativeDeepseekV4HyperHead: Module {
  let hcEps: Float
  @ParameterInfo(key: "hc_head_fn") var fn: MLXArray
  @ParameterInfo(key: "hc_head_base") var base: MLXArray
  @ParameterInfo(key: "hc_head_scale") var scale: MLXArray

  init(_ config: NativeDeepseekV4Contract) {
    self.hcEps = config.rmsNormEps
    self._fn.wrappedValue = MLXArray.zeros([config.hcMult, config.hcMult * config.hiddenSize])
    self._base.wrappedValue = MLXArray.zeros([config.hcMult])
    self._scale.wrappedValue = MLXArray.zeros([1])
  }

  /// Reduce `(B, L, hcMult, hiddenSize)` to `(B, L, hiddenSize)`.
  func reduce(_ h: MLXArray) -> MLXArray {
    NativeDeepseekV4Math.hcReduce(
      headFn: fn, headBase: base, headScale: scale, x: h, eps: hcEps)
  }
}

// MARK: - Decoder layer (mHC wrap over attn + MoE)

final class NativeDeepseekV4DecoderLayer: Module {
  @ModuleInfo(key: "self_attn") var selfAttn: NativeDeepseekV4Attention
  @ModuleInfo(key: "mlp") var mlp: NativeDeepseekV4MoE
  @ModuleInfo(key: "input_layernorm") var inputLayerNorm: RMSNorm
  @ModuleInfo(key: "post_attention_layernorm") var postAttentionLayerNorm: RMSNorm
  @ModuleInfo(key: "attn_hc") var attnHC: NativeDeepseekV4HyperConnection
  @ModuleInfo(key: "ffn_hc") var ffnHC: NativeDeepseekV4HyperConnection

  init(
    _ config: NativeDeepseekV4Contract, layer: Int,
    jangtq: (layout: NativeJANGTQLayout, tables: NativeJANGTQRuntimeTables)? = nil
  ) throws {
    self._selfAttn.wrappedValue = try NativeDeepseekV4Attention(config, layer: layer)
    self._mlp.wrappedValue = NativeDeepseekV4MoE(
      config, layer: layer,
      routedExperts: jangtq.map {
        NativeJANGTQSwitchGLU(layout: $0.layout, layer: layer, tables: $0.tables)
      })
    self._inputLayerNorm.wrappedValue = RMSNorm(
      dimensions: config.hiddenSize, eps: config.rmsNormEps)
    self._postAttentionLayerNorm.wrappedValue = RMSNorm(
      dimensions: config.hiddenSize, eps: config.rmsNormEps)
    self._attnHC.wrappedValue = NativeDeepseekV4HyperConnection(config)
    self._ffnHC.wrappedValue = NativeDeepseekV4HyperConnection(config)
  }

  /// `h` is `(B, L, hcMult, hiddenSize)`.
  func callAsFunction(_ h: MLXArray, cache: KVCache?, inputIds: MLXArray?) -> MLXArray {
    let residualA = h
    let (xA, postA, combA) = attnHC.collapse(h)
    let attnOut = selfAttn(inputLayerNorm(xA), cache: cache)
    let hA = attnHC.expand(blockOut: attnOut, residual: residualA, post: postA, comb: combA)
    let residualF = hA
    let (xF, postF, combF) = ffnHC.collapse(hA)
    let ffnOut = mlp(postAttentionLayerNorm(xF), inputIds: inputIds)
    return ffnHC.expand(blockOut: ffnOut, residual: residualF, post: postF, comb: combF)
  }

  // V4.1's pre-mix comes from the preceding sublayer. Attention starts with a one-hot mix.
  func forwardV41(_ h: MLXArray, pre: MLXArray, cache: KVCache?) -> (MLXArray, MLXArray) {
    let a = attnHC.coefficients(h)
    let x = Self.collapseV41(h, pre: pre)
    let attention = selfAttn(inputLayerNorm(x), cache: cache)
    let next = attnHC.expand(blockOut: attention, residual: h, post: a.post, comb: a.comb)
    let f = ffnHC.coefficients(next)
    let output = mlp(postAttentionLayerNorm(Self.collapseV41(next, pre: a.pre)))
    return (ffnHC.expand(blockOut: output, residual: next, post: f.post, comb: f.comb), f.pre)
  }

  static func collapseV41(_ h: MLXArray, pre: MLXArray) -> MLXArray {
    (h.asType(.float32) * pre.expandedDimensions(axis: -1)).sum(axis: -2).asType(h.dtype)
  }
}

// MARK: - Inner model

final class NativeDeepseekV4Inner: Module {
  let config: NativeDeepseekV4Contract
  @ModuleInfo(key: "embed_tokens") var embedTokens: Embedding
  let layers: [NativeDeepseekV4DecoderLayer]
  @ModuleInfo(key: "hc_head") var hcHead: NativeDeepseekV4HyperHead?
  @ModuleInfo(key: "norm") var norm: RMSNorm

  init(
    _ config: NativeDeepseekV4Contract,
    jangtq: (layout: NativeJANGTQLayout, tables: NativeJANGTQRuntimeTables)? = nil
  ) throws {
    self.config = config
    self._embedTokens.wrappedValue = Embedding(
      embeddingCount: config.vocabSize, dimensions: config.hiddenSize)
    self.layers = try (0..<config.numHiddenLayers).map {
      try NativeDeepseekV4DecoderLayer(config, layer: $0, jangtq: jangtq)
    }
    self._hcHead.wrappedValue = config.isV41 ? nil : NativeDeepseekV4HyperHead(config)
    self._norm.wrappedValue = RMSNorm(dimensions: config.hiddenSize, eps: config.rmsNormEps)
  }

  func callAsFunction(_ inputs: MLXArray, cache: [KVCache]?) -> MLXArray {
    // Tile the embedding to `hcMult` parallel residual copies.
    var h = embedTokens(inputs).expandedDimensions(axis: -2)
    h = repeated(h, count: config.hcMult, axis: -2)
    if let hcHead {
      for (i, layer) in layers.enumerated() {
        h = layer(h, cache: cache?[i], inputIds: inputs)
      }
      return norm(hcHead.reduce(h))
    }
    var pre = MLXArray((0..<config.hcMult).map { $0 == 0 ? Float(1) : 0 })
    for (i, layer) in layers.enumerated() {
      let result = layer.forwardV41(h, pre: pre, cache: cache?[i])
      h = result.0
      pre = result.1
    }
    return norm(NativeDeepseekV4DecoderLayer.collapseV41(h, pre: pre))
  }
}

// MARK: - Model

final class NativeDeepseekV4Model: Module, LLMModel, KVCacheDimensionProvider, LoRAModel,
  AdditionalWeightFilesProviding
{
  let config: NativeDeepseekV4Contract
  let kvHeads: [Int]
  let model: NativeDeepseekV4Inner
  @ModuleInfo(key: "lm_head") var lmHead: Linear
  /// Admits the JANGTQ sidecar tables during strict loading; nil for affine packs.
  @ModuleInfo(key: "jangtq_runtime") var jangtqRuntime: NativeJANGTQRuntimeModule?
  let jangtqDeclaration: NativeJANGTQDeclaration
  /// The routed JANGTQ layout once declared by `config.json` or adopted from the
  /// checkpoint; nil while the routed experts are affine.
  private(set) var jangtqLayout: NativeJANGTQLayout?
  /// The single owner of this model's admitted sidecar tables.
  let jangtqTables: NativeJANGTQRuntimeTables

  init(
    _ config: NativeDeepseekV4Contract, jangtq declaration: NativeJANGTQDeclaration = .unstamped
  ) throws {
    self.config = config
    // Single latent KV head per layer.
    self.kvHeads = Array(repeating: 1, count: config.numHiddenLayers)
    self.jangtqDeclaration = declaration
    let layout = try declaration.stamp.map { _ in
      try NativeJANGTQLayout(contract: config, declaration: declaration)
    }
    self.jangtqLayout = layout
    let tables = NativeJANGTQRuntimeTables()
    self.jangtqTables = tables
    self.model = try NativeDeepseekV4Inner(
      config, jangtq: layout.map { (layout: $0, tables: tables) })
    self._lmHead.wrappedValue = Linear(config.hiddenSize, config.vocabSize, bias: false)
    self._jangtqRuntime.wrappedValue = layout.map {
      NativeJANGTQRuntimeModule(requirements: $0.requirements, tables: tables)
    }
  }

  var loraLayers: [Module] { model.layers }

  /// Declared for every pack: the loader ignores the name when the file is
  /// absent, and its tables are what reveal a JANGTQ pack whose stamp lives
  /// only in `jang_config.json`.
  var additionalWeightFiles: [String] { [NativeJANGTQFormat.sidecarFileName] }

  /// Compressor layers keep their pooled global context outside the local
  /// window, so each layer gets the cache topology its compress ratio needs:
  /// plain sliding-window rotation at ratio 0, the composite
  /// `NativeDeepseekV4Cache` otherwise. Both keep the architectural window and
  /// are not resized by requested cache capacities.
  func newCache(parameters: GenerateParameters?) throws -> [KVCache] {
    try (0..<config.numHiddenLayers).map { layer in
      let cr = config.compressRatio(layer: layer)
      if cr > 0 {
        return try NativeDeepseekV4Cache(slidingWindow: config.slidingWindow, compressRatio: cr)
      }
      return RotatingKVCache(maxSize: config.slidingWindow, keep: 0)
    }
  }

  func callAsFunction(_ inputs: MLXArray, cache: [KVCache]?) -> MLXArray {
    NativeDeepseekV4Math.lmHeadFP32(model(inputs, cache: cache), head: lmHead)
  }

  /// Remap DeepSeek V4 bundle key names onto module attribute paths and stack
  /// the per-expert weights into `switch_mlp`: affine `weight`/`scales`/`biases`
  /// and legacy JANGTQ `tq_packed`/`tq_norms` (prestacked banks spelled
  /// `packed`/`norms` are renamed). Training-only `mtp.*` heads, unused rotary
  /// tables and the derived `tq_bits` scalars are dropped; sidecar tables move
  /// under `jangtq_runtime` for strict admission. A checkpoint that carries
  /// JANGTQ banks or tables without a `config.json` stamp adopts JANGTQ experts
  /// here (the reference's sidecar auto-correction), before the strict update.
  /// mlx-lm conversions (mlx-community DeepSeek V4 packs) are already
  /// `model.`-prefixed and spell `attn_hc.fn`, `hc_head.fn`, `embed_tokens`,
  /// `lm_head` and `gate.e_score_correction_bias`. Map them onto the vendor
  /// layout the rename contract below already handles; vendor keys pass through.
  static func normalizeMLXLMLayout(_ weights: [String: MLXArray]) -> [String: MLXArray] {
    guard weights.keys.contains(where: { $0.hasPrefix("model.layers.") }) else { return weights }
    var out: [String: MLXArray] = [:]
    for (rawKey, value) in weights {
      var key = rawKey.hasPrefix("model.") ? String(rawKey.dropFirst("model.".count)) : rawKey
      if key.hasPrefix("embed_tokens.") { key = "embed." + key.dropFirst("embed_tokens.".count) }
      else if key.hasPrefix("lm_head.") { key = "head." + key.dropFirst("lm_head.".count) }
      else if key.hasPrefix("hc_head.") { key = "hc_head_" + key.dropFirst("hc_head.".count) }
      key = key.replacingOccurrences(of: ".attn_hc.", with: ".hc_attn_")
        .replacingOccurrences(of: ".ffn_hc.", with: ".hc_ffn_")
        .replacingOccurrences(of: ".hc_attn.", with: ".hc_attn_")
        .replacingOccurrences(of: ".hc_ffn.", with: ".hc_ffn_")
        .replacingOccurrences(of: ".ffn.gate.e_score_correction_bias", with: ".ffn.gate.bias")
      out[key] = value
    }
    return out
  }

  func sanitize(weights: [String: MLXArray]) -> [String: MLXArray] {
    let weights = Self.normalizeMLXLMLayout(weights)
    var out: [String: MLXArray] = [:]
    let projForW = ["w1": "gate_proj", "w2": "down_proj", "w3": "up_proj"]
    for (rawKey, value) in weights {
      if !config.isV41, rawKey.hasPrefix("mtp.") { continue }
      if rawKey == "rotary_emb.inv_freq" || rawKey.hasSuffix(".rotary_emb.inv_freq") { continue }
      if rawKey == "tq_bits" || rawKey.hasSuffix(".tq_bits") { continue }
      if NativeJANGTQFormat.isRuntimeTableKey(rawKey) {
        out[NativeJANGTQFormat.runtimeParameterPath(sidecarKey: rawKey)] = value
        continue
      }

      // Top-level (no `layers.N.` prefix).
      if rawKey == "embed.weight" || rawKey == "embed.scales" || rawKey == "embed.biases" {
        let suffix = String(rawKey.dropFirst("embed.".count))
        out["model.embed_tokens.\(suffix)"] = value
        continue
      }
      if rawKey.hasPrefix("head.") {
        let suffix = String(rawKey.dropFirst("head.".count))
        out["lm_head.\(suffix)"] = value
        continue
      }
      if rawKey == "norm.weight" {
        out["model.norm.weight"] = value
        continue
      }
      if rawKey == "hc_head_fn" || rawKey == "hc_head_base" || rawKey == "hc_head_scale" {
        out["model.hc_head.\(rawKey)"] = value
        continue
      }

      guard rawKey.hasPrefix("layers.") else {
        out["model.\(rawKey)"] = value
        continue
      }
      let afterLayers = rawKey.dropFirst("layers.".count)
      guard let dotIdx = afterLayers.firstIndex(of: ".") else { continue }
      let layerStr = String(afterLayers[..<dotIdx])
      guard Int(layerStr) != nil else { continue }
      let rest = String(afterLayers[afterLayers.index(after: dotIdx)...])
      let pfx = "model.layers.\(layerStr)"

      if rest == "attn_norm.weight" {
        out["\(pfx).input_layernorm.weight"] = value
        continue
      }
      if rest == "ffn_norm.weight" {
        out["\(pfx).post_attention_layernorm.weight"] = value
        continue
      }
      if rest.hasPrefix("hc_attn_") {
        let field = String(rest.dropFirst("hc_attn_".count))
        out["\(pfx).attn_hc.\(field)"] = value
        continue
      }
      if rest.hasPrefix("hc_ffn_") {
        let field = String(rest.dropFirst("hc_ffn_".count))
        out["\(pfx).ffn_hc.\(field)"] = value
        continue
      }
      if rest.hasPrefix("attn.") {
        let inner = String(rest.dropFirst("attn.".count))
        out["\(pfx).self_attn.\(inner)"] = value
        continue
      }
      if rest.hasPrefix("ffn.") {
        let inner = String(rest.dropFirst("ffn.".count))
        if inner.hasPrefix("gate.") {
          let field = String(inner.dropFirst("gate.".count))
          out["\(pfx).mlp.gate.\(field)"] = value
          continue
        }
        if inner.hasPrefix("shared_experts.") {
          let field = String(inner.dropFirst("shared_experts.".count))
          if let firstDot = field.firstIndex(of: "."), let proj = projForW[String(field[..<firstDot])] {
            let suffix = String(field[field.index(after: firstDot)...])
            out["\(pfx).mlp.shared_experts.\(proj).\(suffix)"] = value
            continue
          }
          out["\(pfx).mlp.shared_experts.\(field)"] = value
          continue
        }
        if inner.hasPrefix("experts.") {
          let after = String(inner.dropFirst("experts.".count))
          guard let eDot = after.firstIndex(of: ".") else { continue }
          let eStr = String(after[..<eDot])
          let tail = String(after[after.index(after: eDot)...])
          if let firstDot = tail.firstIndex(of: "."), let proj = projForW[String(tail[..<firstDot])] {
            let suffix = String(tail[tail.index(after: firstDot)...])
            out["\(pfx).mlp.experts.\(eStr).\(proj).\(suffix)"] = value
            continue
          }
          out["\(pfx).mlp.experts.\(eStr).\(tail)"] = value
          continue
        }
        out["\(pfx).mlp.\(inner)"] = value
        continue
      }
      out["\(pfx).\(rest)"] = value
    }

    // Prestacked JANGTQ banks spell their tensors without the `tq_` prefix.
    // A conflicting pair stays put so strict loading refuses it.
    for layer in 0..<config.numHiddenLayers {
      for projection in ["gate_proj", "up_proj", "down_proj"] {
        let base = "model.layers.\(layer).mlp.switch_mlp.\(projection)"
        for (legacy, canonical) in [("packed", "tq_packed"), ("norms", "tq_norms")] {
          if out["\(base).\(canonical)"] == nil,
            let bank = out.removeValue(forKey: "\(base).\(legacy)")
          {
            out["\(base).\(canonical)"] = bank
          }
        }
      }
    }

    // Stack per-expert weights and JANGTQ banks into `switch_mlp`. Incomplete
    // or conflicting sets are preserved; strict parameter loading reports them.
    for layer in 0..<config.numHiddenLayers {
      let prefix = "model.layers.\(layer).mlp"
      for projection in ["gate_proj", "up_proj", "down_proj"] {
        for suffix in ["weight", "scales", "biases", "tq_packed", "tq_norms"] {
          let target = "\(prefix).switch_mlp.\(projection).\(suffix)"
          let source = (0..<config.nRoutedExperts).map {
            "\(prefix).experts.\($0).\(projection).\(suffix)"
          }
          let tensors = source.compactMap { out[$0] }
          if out[target] == nil, tensors.count == source.count,
            let shape = tensors.first?.shape, tensors.allSatisfy({ $0.shape == shape })
          {
            out[target] = stacked(tensors)
            source.forEach { out[$0] = nil }
          }
        }
      }
    }

    if jangtqLayout == nil, Self.carriesJANGTQ(out) { adoptJANGTQ() }
    return out
  }

  /// Legacy JANGTQ banks or runtime tables in the loaded checkpoint.
  private static func carriesJANGTQ(_ weights: [String: MLXArray]) -> Bool {
    weights.keys.contains { key in
      key.hasPrefix(NativeJANGTQFormat.runtimeModuleKey + ".")
        || (key.hasPrefix("model.layers.") && key.contains(".mlp.")
          && (key.hasSuffix(".tq_packed") || key.hasSuffix(".tq_norms")))
    }
  }

  /// Swap every routed placeholder for JANGTQ experts laid out from the
  /// contract. Widths stay declared: a pack that disagrees is refused by the
  /// strict update, never reinterpreted.
  private func adoptJANGTQ() {
    let runtime: NativeJANGTQRuntimeModule
    do {
      let layout = try NativeJANGTQLayout(contract: config, declaration: jangtqDeclaration)
      for (index, layer) in model.layers.enumerated() {
        layer.mlp.adoptJANGTQ(
          NativeJANGTQSwitchGLU(layout: layout, layer: index, tables: jangtqTables))
      }
      runtime = NativeJANGTQRuntimeModule(requirements: layout.requirements, tables: jangtqTables)
      jangtqLayout = layout
    } catch {
      runtime = NativeJANGTQRuntimeModule(
        refusal: error as? CoreFailure ?? NativeJANGTQFormat.invalid("\(error)"),
        tables: jangtqTables)
    }
    do {
      try update(
        modules: ModuleChildren.unflattened([NativeJANGTQFormat.runtimeModuleKey: runtime]),
        verify: .none)
    } catch {
      preconditionFailure("DeepSeek V4 jangtq_runtime accepts its admission module: \(error)")
    }
  }
}

// MARK: - Registration

/// One registration task completes before callers query the shared MLX
/// registry or load a model. Construction validates the architecture contract
/// and, for a `weight_format` JANGTQ stamp, the routed bank layout.
enum NativeDeepseekV4ArchitectureRegistration {
  private static let registration = Task {
    await LLMTypeRegistry.shared.registerModelType("deepseek_v4") { data in
      try NativeDeepseekV4Model(
        NativeDeepseekV4Contract(data: data),
        jangtq: NativeJANGTQDeclaration(configuration: data))
    }
    await LLMTypeRegistry.shared.registerModelType("deepseek_v41") { data in
      let flattened = try NativeDeepseekV41Contract.plainTextConfiguration(data)
      return try NativeDeepseekV4Model(NativeDeepseekV4Contract(data: flattened))
    }
  }

  static func register() async { await registration.value }
}
