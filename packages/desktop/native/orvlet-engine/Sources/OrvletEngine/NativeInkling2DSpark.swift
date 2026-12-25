// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Exact 3-layer DSpark `rnn_hidden` Markov speculator for Thinking Machines Inkling-2-Mini
// (`specs/orvlet-engine-inkling-family.md`):
// - Strict 54-tensor BF16 `mtp.safetensors` schema validator & loader (plus embedded `mtp.*`
//   extraction for `mlx-community/Inkling-2-Mini-oQ4e-mtp`).
// - DFlare 4-tap FP32 softmax fusion (`alpha = softmax(fp32(fuse_weight))`) over target taps
//   `[5, 23, 41, 48]`.
// - 3-layer NeoX RoPE (`theta = 1e6`) draft transformer (`local_layer_ids = [0, 2]` SWA-1024,
//   layer `1` global, bidirectional over `[anchor, mask x 7]`, `sample_from_anchor = false`,
//   emitting mask positions `1..7`).
// - Folded rank-256 `rnn_hidden` Markov head: precomputes `W_fold = W_unembed @ W_hidden_out`
//   (`[201024, 256]`) & `b_fold = W_unembed @ b_hidden_out`, batches `[H_mask, f_rnn]` pre-projection
//   and `H_mask @ W_unembed^T + b_fold`, then runs 7 lightweight rank-256 GRU + folded-logit steps
//   with `softcap(30)` + `[:unpadded_vocab_size]` slice.
// - Exact 48-visit target rollback (`Inkling2RollbackCarrier`) + draft context commit of ONLY the
//   `a + 1` accepted target tap rows `F[0..a]` and `f_rnn = c^(3)[a]`.
// - Cost-aware adaptive verify width (`W1 / W2 / W4 / W8`) optimizing measured `emittedTokens / cycleMs`.
// - CoPyro suffix-copy proposal injection (up to 15–24 candidates on repetitive code/edits, verified
//   by the target so greedy output is 100% bit-identical to plain decode).
// - Self-contained `NativeInkling2ServingBridge` API for clean 2-line integration in `MLXEngine.swift`.

import Foundation
import MLX
import MLXLMCommon
import MLXNN

// MARK: - Configuration & 54-Tensor Schema Validation

struct Inkling2DSparkConfiguration: Equatable, Sendable {
  let hiddenSize: Int
  let numLayers: Int
  let numAttentionHeads: Int
  let numKeyValueHeads: Int
  let headDim: Int
  let mlpIntermediateSize: Int
  let vocabSize: Int
  let unpaddedVocabSize: Int
  let markovRank: Int
  let draftSteps: Int
  let slidingWindowSize: Int
  let localLayerIDs: Set<Int>
  let ropeTheta: Float
  let rmsNormEps: Float
  let finalLogitSoftcapping: Float?
  let tapVisits: [Int]

  /// Production Inkling-2-Mini 54-tensor DSpark configuration (`mtp.safetensors`).
  static func inkling2MiniDefault(from target: InklingConfiguration) -> Self {
    Self(
      hiddenSize: target.hiddenSize,
      numLayers: 3,
      numAttentionHeads: target.attentionHeads,
      numKeyValueHeads: target.kvHeads,
      headDim: target.headDim,
      mlpIntermediateSize: target.intermediateSize * 4,
      vocabSize: target.vocabSize,
      unpaddedVocabSize: target.unpaddedVocabSize,
      markovRank: 256,
      draftSteps: 7,
      slidingWindowSize: target.slidingWindowSize,
      localLayerIDs: [0, 2],
      ropeTheta: 1_000_000.0,
      rmsNormEps: target.rmsNormEps,
      finalLogitSoftcapping: target.finalLogitSoftcapping ?? 30.0,
      tapVisits: target.defaultTapVisits
    )
  }

  /// Expected canonical tensor names (exact 54 tensors for `numLayers == 3`).
  var expectedTensorNames: [String] {
    var names: [String] = [
      "fuse_weight",
      "mask_embed",
      "norm.weight",
    ]
    for l in 0 ..< numLayers {
      names.append(contentsOf: [
        "layers.\(l).dflare_norm.weight",
        "layers.\(l).input_layernorm.weight",
        "layers.\(l).post_attention_layernorm.weight",
        "layers.\(l).self_attn.q_proj.weight",
        "layers.\(l).self_attn.k_proj.weight",
        "layers.\(l).self_attn.v_proj.weight",
        "layers.\(l).self_attn.k_proj_ctx.weight",
        "layers.\(l).self_attn.v_proj_ctx.weight",
        "layers.\(l).self_attn.o_proj.weight",
        "layers.\(l).self_attn.q_norm.weight",
        "layers.\(l).self_attn.k_norm.weight",
        "layers.\(l).self_attn.k_norm_ctx.weight",
        "layers.\(l).mlp.gate_proj.weight",
        "layers.\(l).mlp.up_proj.weight",
        "layers.\(l).mlp.down_proj.weight",
      ])
    }
    names.append(contentsOf: [
      "markov_head.dflare_norm.weight",
      "markov_head.markov_w1",
      "markov_head.rnn_proj.weight",
      "markov_head.rnn_proj.bias",
      "markov_head.hidden_out.weight",
      "markov_head.hidden_out.bias",
    ])
    return names
  }
}

enum Inkling2DSparkSchema {
  static let expectedTensorCount = 54

  /// Normalizes a raw `mtp.safetensors` or embedded `mtp.*` key into canonical DSpark namespace.
  static func canonicalKey(_ rawKey: String) -> String {
    var k = rawKey
    for prefix in ["language_model.mtp.", "model.mtp.", "mtp.", "dspark.", "draft."] {
      if k.hasPrefix(prefix) {
        k = String(k.dropFirst(prefix.count))
        break
      }
    }
    if k == "markov_head.markov_w1.weight" {
      k = "markov_head.markov_w1"
    }
    return k
  }

  /// Infers `Inkling2DSparkConfiguration` directly from the 54 safetensors headers + target config
  /// (so custom MLP intermediate widths or miniature test dimensions work without hardcoded sizes)
  /// and strictly validates every single tensor name and shape.
  static func validateAndInfer(
    tensorShapes rawShapes: [String: [Int]],
    target: InklingConfiguration,
    draftSteps: Int = 7
  ) throws -> Inkling2DSparkConfiguration {
    var shapes: [String: [Int]] = [:]
    shapes.reserveCapacity(rawShapes.count)
    for (k, s) in rawShapes {
      shapes[canonicalKey(k)] = s
    }

    guard let fuseShape = shapes["fuse_weight"], fuseShape == [4, 4] else {
      throw CoreFailure(code: "invalid_model", message: "Inkling-2 DSpark schema requires fuse_weight [4, 4].")
    }
    guard let maskShape = shapes["mask_embed"], maskShape == [target.hiddenSize] else {
      throw CoreFailure(code: "invalid_model", message: "Inkling-2 DSpark schema requires mask_embed [\(target.hiddenSize)].")
    }
    guard let w1Shape = shapes["markov_head.markov_w1"], w1Shape.count == 2, w1Shape[0] == target.vocabSize, w1Shape[1] > 0 else {
      throw CoreFailure(code: "invalid_model", message: "Inkling-2 DSpark schema requires markov_head.markov_w1 [\(target.vocabSize), rank].")
    }
    let markovRank = w1Shape[1]
    guard let qShape = shapes["layers.0.self_attn.q_proj.weight"], qShape.count == 2, qShape[1] == target.hiddenSize,
      let kShape = shapes["layers.0.self_attn.k_proj.weight"], kShape.count == 2, kShape[1] == target.hiddenSize,
      let qNormShape = shapes["layers.0.self_attn.q_norm.weight"], qNormShape.count == 1, qNormShape[0] > 0,
      let gateShape = shapes["layers.0.mlp.gate_proj.weight"], gateShape.count == 2, gateShape[1] == target.hiddenSize
    else {
      throw CoreFailure(code: "invalid_model", message: "Inkling-2 DSpark schema missing layer 0 attention/MLP weights.")
    }
    let headDim = qNormShape[0]
    guard qShape[0].isMultiple(of: headDim), kShape[0].isMultiple(of: headDim) else {
      throw CoreFailure(code: "invalid_model", message: "Inkling-2 DSpark Q/K projections do not divide head_dim \(headDim).")
    }
    let numHeads = qShape[0] / headDim
    let numKVHeads = kShape[0] / headDim
    let mlpInter = gateShape[0]

    let cfg = Inkling2DSparkConfiguration(
      hiddenSize: target.hiddenSize,
      numLayers: 3,
      numAttentionHeads: numHeads,
      numKeyValueHeads: numKVHeads,
      headDim: headDim,
      mlpIntermediateSize: mlpInter,
      vocabSize: target.vocabSize,
      unpaddedVocabSize: target.unpaddedVocabSize,
      markovRank: markovRank,
      draftSteps: draftSteps,
      slidingWindowSize: target.slidingWindowSize,
      localLayerIDs: [0, 2],
      ropeTheta: 1_000_000.0,
      rmsNormEps: target.rmsNormEps,
      finalLogitSoftcapping: target.finalLogitSoftcapping ?? 30.0,
      tapVisits: target.defaultTapVisits
    )

    try validate(canonicalShapes: shapes, config: cfg)
    return cfg
  }

  static func validate(canonicalShapes shapes: [String: [Int]], config c: Inkling2DSparkConfiguration) throws {
    let qDim = c.numAttentionHeads * c.headDim
    let kvDim = c.numKeyValueHeads * c.headDim
    let D = c.hiddenSize
    let R = c.markovRank

    var expected: [String: [Int]] = [
      "fuse_weight": [4, 4],
      "mask_embed": [D],
      "norm.weight": [D],
      "markov_head.dflare_norm.weight": [D],
      "markov_head.markov_w1": [c.vocabSize, R],
      "markov_head.rnn_proj.weight": [3 * R, 2 * D + 2 * R],
      "markov_head.rnn_proj.bias": [3 * R],
      "markov_head.hidden_out.weight": [D, R],
      "markov_head.hidden_out.bias": [D],
    ]
    for l in 0 ..< c.numLayers {
      expected["layers.\(l).dflare_norm.weight"] = [D]
      expected["layers.\(l).input_layernorm.weight"] = [D]
      expected["layers.\(l).post_attention_layernorm.weight"] = [D]
      expected["layers.\(l).self_attn.q_proj.weight"] = [qDim, D]
      expected["layers.\(l).self_attn.k_proj.weight"] = [kvDim, D]
      expected["layers.\(l).self_attn.v_proj.weight"] = [kvDim, D]
      expected["layers.\(l).self_attn.k_proj_ctx.weight"] = [kvDim, D]
      expected["layers.\(l).self_attn.v_proj_ctx.weight"] = [kvDim, D]
      expected["layers.\(l).self_attn.o_proj.weight"] = [D, qDim]
      expected["layers.\(l).self_attn.q_norm.weight"] = [c.headDim]
      expected["layers.\(l).self_attn.k_norm.weight"] = [c.headDim]
      expected["layers.\(l).self_attn.k_norm_ctx.weight"] = [c.headDim]
      expected["layers.\(l).mlp.gate_proj.weight"] = [c.mlpIntermediateSize, D]
      expected["layers.\(l).mlp.up_proj.weight"] = [c.mlpIntermediateSize, D]
      expected["layers.\(l).mlp.down_proj.weight"] = [D, c.mlpIntermediateSize]
    }

    guard expected.count == Self.expectedTensorCount else {
      throw CoreFailure(code: "invalid_model", message: "Internal DSpark schema count mismatch (\(expected.count) != 54).")
    }

    for (name, wantShape) in expected.sorted(by: { $0.key < $1.key }) {
      guard let gotShape = shapes[name] else {
        throw CoreFailure(code: "invalid_model", message: "Inkling-2 DSpark sidecar missing required tensor '\(name)'.")
      }
      guard gotShape == wantShape else {
        throw CoreFailure(code: "invalid_model", message: "Inkling-2 DSpark tensor '\(name)' shape \(gotShape) != expected \(wantShape).")
      }
    }
  }
}

// MARK: - 3-Layer DFlare Draft Transformer (NeoX RoPE theta=1e6, SWA [0,2] + Global [1])

final class Inkling2DSparkAttention: Module {
  let numHeads: Int
  let numKVHeads: Int
  let headDim: Int
  let scale: Float
  let isLocal: Bool
  let slidingWindowSize: Int
  let rope: RoPE

  @ModuleInfo(key: "q_proj") var qProj: Linear
  @ModuleInfo(key: "k_proj") var kProj: Linear
  @ModuleInfo(key: "v_proj") var vProj: Linear
  @ModuleInfo(key: "k_proj_ctx") var kProjCtx: Linear
  @ModuleInfo(key: "v_proj_ctx") var vProjCtx: Linear
  @ModuleInfo(key: "o_proj") var oProj: Linear
  @ModuleInfo(key: "q_norm") var qNorm: RMSNorm
  @ModuleInfo(key: "k_norm") var kNorm: RMSNorm
  @ModuleInfo(key: "k_norm_ctx") var kNormCtx: RMSNorm

  init(_ c: Inkling2DSparkConfiguration, isLocal: Bool) {
    self.numHeads = c.numAttentionHeads
    self.numKVHeads = c.numKeyValueHeads
    self.headDim = c.headDim
    self.scale = Float(1.0 / sqrt(Double(c.headDim)))
    self.isLocal = isLocal
    self.slidingWindowSize = c.slidingWindowSize
    // NeoX RoPE (traditional: false), theta = 1e6
    self.rope = RoPE(dimensions: c.headDim, traditional: false, base: c.ropeTheta)

    let qDim = numHeads * headDim
    let kvDim = numKVHeads * headDim
    self._qProj.wrappedValue = Linear(c.hiddenSize, qDim, bias: false)
    self._kProj.wrappedValue = Linear(c.hiddenSize, kvDim, bias: false)
    self._vProj.wrappedValue = Linear(c.hiddenSize, kvDim, bias: false)
    self._kProjCtx.wrappedValue = Linear(c.hiddenSize, kvDim, bias: false)
    self._vProjCtx.wrappedValue = Linear(c.hiddenSize, kvDim, bias: false)
    self._oProj.wrappedValue = Linear(qDim, c.hiddenSize, bias: false)
    self._qNorm.wrappedValue = RMSNorm(dimensions: headDim, eps: c.rmsNormEps)
    self._kNorm.wrappedValue = RMSNorm(dimensions: headDim, eps: c.rmsNormEps)
    self._kNormCtx.wrappedValue = RMSNorm(dimensions: headDim, eps: c.rmsNormEps)
  }

  /// Projects accepted target context feature `c_l` (`[B, L, D]`), applies `k_norm_ctx` + NeoX RoPE
  /// at `offset`, and commits `(k_ctx, v_ctx)` into this layer's context KV cache.
  func commitContext(_ ctxFeature: MLXArray, cache: KVCache) {
    let B = ctxFeature.dim(0), L = ctxFeature.dim(1)
    let offset = cache.offset
    var kCtx = kNormCtx(kProjCtx(ctxFeature).reshaped([B, L, numKVHeads, headDim])).transposed(0, 2, 1, 3)
    kCtx = rope(kCtx, offset: offset)
    let vCtx = vProjCtx(ctxFeature).reshaped([B, L, numKVHeads, headDim]).transposed(0, 2, 1, 3)
    _ = cache.update(keys: kCtx, values: vCtx)
  }

  /// Bidirectional block self-attention over `[anchor, mask x 7]` attending to all visible
  /// committed context KV rows (trailing `slidingWindowSize` for local layers `0, 2`; full for
  /// global layer `1`) PLUS all `blockLen` self tokens (`mask: .none`).
  func callAsFunction(_ x: MLXArray, contextCache: KVCache) -> MLXArray {
    let B = x.dim(0), L = x.dim(1)
    let offset = contextCache.offset

    var q = qNorm(qProj(x).reshaped([B, L, numHeads, headDim])).transposed(0, 2, 1, 3)
    var kSelf = kNorm(kProj(x).reshaped([B, L, numKVHeads, headDim])).transposed(0, 2, 1, 3)
    let vSelf = vProj(x).reshaped([B, L, numKVHeads, headDim]).transposed(0, 2, 1, 3)
    q = rope(q, offset: offset)
    kSelf = rope(kSelf, offset: offset)

    let kAll: MLXArray
    let vAll: MLXArray
    if let sliding = contextCache as? Inkling2SlidingKVCache, let (kCtx, vCtx) = sliding.chronologicalKeysValues() {
      let len = kCtx.dim(2)
      let start = max(0, len - slidingWindowSize)
      let kVis = start > 0 ? kCtx[.ellipsis, start..., 0...] : kCtx
      let vVis = start > 0 ? vCtx[.ellipsis, start..., 0...] : vCtx
      kAll = concatenated([kVis.asType(kSelf.dtype), kSelf], axis: 2)
      vAll = concatenated([vVis.asType(vSelf.dtype), vSelf], axis: 2)
    } else if contextCache.offset > 0 {
      let st = contextCache.state
      if st.count == 2 {
        let kCtx = st[0], vCtx = st[1]
        let len = kCtx.dim(2)
        let start = isLocal ? max(0, len - slidingWindowSize) : 0
        let kVis = start > 0 ? kCtx[.ellipsis, start..., 0...] : kCtx
        let vVis = start > 0 ? vCtx[.ellipsis, start..., 0...] : vCtx
        kAll = concatenated([kVis.asType(kSelf.dtype), kSelf], axis: 2)
        vAll = concatenated([vVis.asType(vSelf.dtype), vSelf], axis: 2)
      } else {
        kAll = kSelf
        vAll = vSelf
      }
    } else {
      kAll = kSelf
      vAll = vSelf
    }

    let attended = MLXFast.scaledDotProductAttention(
      queries: q, keys: kAll, values: vAll, scale: scale, mask: .none
    )
    .transposed(0, 2, 1, 3)
    .reshaped([B, L, numHeads * headDim])
    return oProj(attended)
  }
}

final class Inkling2DSparkMLP: Module, UnaryLayer {
  @ModuleInfo(key: "gate_proj") var gateProj: Linear
  @ModuleInfo(key: "up_proj") var upProj: Linear
  @ModuleInfo(key: "down_proj") var downProj: Linear

  init(_ c: Inkling2DSparkConfiguration) {
    self._gateProj.wrappedValue = Linear(c.hiddenSize, c.mlpIntermediateSize, bias: false)
    self._upProj.wrappedValue = Linear(c.hiddenSize, c.mlpIntermediateSize, bias: false)
    self._downProj.wrappedValue = Linear(c.mlpIntermediateSize, c.hiddenSize, bias: false)
  }

  func callAsFunction(_ x: MLXArray) -> MLXArray {
    downProj(silu(gateProj(x)) * upProj(x))
  }
}

final class Inkling2DSparkLayer: Module {
  private struct PostVariant: Hashable, Sendable {
    let length: Int
    let dtype: String
  }

  private final class FusedCache: @unchecked Sendable {
    let dflareNorm = NativeFP32NormWeightCache()
    let inputNorm = NativeFP32NormWeightCache()
    let postAttnNorm = NativeFP32NormWeightCache()
    let postStage = NativeCompiledDecodeStage<PostVariant>(maxEntries: 8)
  }

  let isLocal: Bool
  private let fusedCache = FusedCache()
  @ModuleInfo(key: "dflare_norm") var dflareNorm: RMSNorm
  @ModuleInfo(key: "input_layernorm") var inputLayerNorm: RMSNorm
  @ModuleInfo(key: "post_attention_layernorm") var postAttentionLayerNorm: RMSNorm
  @ModuleInfo(key: "self_attn") var selfAttn: Inkling2DSparkAttention
  @ModuleInfo(key: "mlp") var mlp: Inkling2DSparkMLP

  init(_ c: Inkling2DSparkConfiguration, layerIdx: Int) {
    self.isLocal = c.localLayerIDs.contains(layerIdx)
    self._dflareNorm.wrappedValue = RMSNorm(dimensions: c.hiddenSize, eps: c.rmsNormEps)
    self._inputLayerNorm.wrappedValue = RMSNorm(dimensions: c.hiddenSize, eps: c.rmsNormEps)
    self._postAttentionLayerNorm.wrappedValue = RMSNorm(dimensions: c.hiddenSize, eps: c.rmsNormEps)
    self._selfAttn.wrappedValue = Inkling2DSparkAttention(c, isLocal: isLocal)
    self._mlp.wrappedValue = Inkling2DSparkMLP(c)
  }

  func prepareFusedCaches() {
    fusedCache.postStage.clear()
    var toEval: [MLXArray] = []
    if let w = fusedCache.dflareNorm.prepare(from: dflareNorm) { toEval.append(w) }
    if let w = fusedCache.inputNorm.prepare(from: inputLayerNorm) { toEval.append(w) }
    if let w = fusedCache.postAttnNorm.prepare(from: postAttentionLayerNorm) { toEval.append(w) }
    if !toEval.isEmpty { eval(toEval) }
  }

  func applyDFlareNorm(_ fusedRaw: MLXArray) -> MLXArray {
    fusedCache.dflareNorm.apply(dflareNorm, to: fusedRaw)
  }

  func commitFusedFeature(_ fusedRaw: MLXArray, cache: KVCache) {
    let normed = applyDFlareNorm(fusedRaw)
    selfAttn.commitContext(normed, cache: cache)
  }

  func callAsFunction(_ x: MLXArray, contextCache: KVCache) -> MLXArray {
    let (mlpOut, summed) = forwardWithResidual(hidden: x, residual: nil, contextCache: contextCache)
    return (mlpOut.asType(.float32) + summed.asType(.float32)).asType(x.dtype)
  }

  /// Exact trained Inkling-2 DSpark residual-carry step: accumulates `hidden + residual` in FP32
  /// before `input_layernorm` and `post_attention_layernorm`, returning `(mlpOut, summed)`.
  func forwardWithResidual(
    hidden: MLXArray,
    residual: MLXArray?,
    contextCache: KVCache
  ) -> (hidden: MLXArray, residual: MLXArray) {
    let dtype = hidden.dtype
    let sumIn: MLXArray
    if let residual {
      sumIn = hidden.asType(.float32) + residual.asType(.float32)
    } else {
      sumIn = hidden.asType(.float32)
    }
    let attn = selfAttn(fusedCache.inputNorm.apply(inputLayerNorm, to: sumIn).asType(dtype), contextCache: contextCache)
    let L = hidden.dim(1)
    let canCompile = (L <= NativeCompiledDecodeStage<PostVariant>.maxCompiledTokens)
      && NativeInkling2Kernels.envFlagNotZero("ORVLET_INKLING2_COMPILED_DECODE")
    let out = fusedCache.postStage.run(
      variant: PostVariant(length: L, dtype: String(describing: dtype)),
      enabled: canCompile,
      inputs: [sumIn, attn]
    ) { [unowned self] ins in
      let sIn = ins[0], aOut = ins[1]
      let sumMid = sIn.asType(dtype).asType(.float32) + aOut.asType(.float32)
      let mlpOut = self.mlp(self.fusedCache.postAttnNorm.apply(self.postAttentionLayerNorm, to: sumMid).asType(dtype))
      return [mlpOut, sumMid.asType(dtype)]
    }
    return (out[0], out[1])
  }
}

// MARK: - Folded Rank-256 `rnn_hidden` Markov Head

final class Inkling2DSparkMarkovHead: Module {
  private struct MarkovVariant: Hashable, Sendable {
    let steps: Int
    let vUnpad: Int
    let fastDType: String
  }

  private final class FoldedCache: @unchecked Sendable {
    var wFoldF32: MLXArray?
    var wFoldFast: MLXArray?
    var bFoldF32: MLXArray?
    var bFoldFast: MLXArray?
    var wStatic: MLXArray?
    var wStateTok: MLXArray?
    var bRnnF32: MLXArray?
    var fastDType: DType = .float32
    let dflareNorm = NativeFP32NormWeightCache()
    let recurrenceStage = NativeCompiledDecodeStage<MarkovVariant>(maxEntries: 8)
  }

  let hiddenSize: Int
  let vocabSize: Int
  let unpaddedVocabSize: Int
  let markovRank: Int
  let finalLogitSoftcapping: Float?

  @ModuleInfo(key: "dflare_norm") var dflareNorm: RMSNorm
  @ModuleInfo(key: "markov_w1") var markovW1: MLXArray
  @ModuleInfo(key: "rnn_proj") var rnnProj: Linear
  @ModuleInfo(key: "hidden_out") var hiddenOut: Linear

  /// Precomputed folded projections stored outside MLX `Module` reflection in contiguous `[N, K]`
  /// layout (`W_fold [V_unpad, R]`, `b_fold`, and split `rnn_proj` `[3R, 2R]` / `[3R, 2D]`) so
  /// decode `matmul(x, w.transposed())` dispatches MLX's coalesced `gemv` instead of `gemv_t`.
  private let folded = FoldedCache()

  init(_ c: Inkling2DSparkConfiguration) {
    self.hiddenSize = c.hiddenSize
    self.vocabSize = c.vocabSize
    self.unpaddedVocabSize = c.unpaddedVocabSize
    self.markovRank = c.markovRank
    self.finalLogitSoftcapping = c.finalLogitSoftcapping

    self._dflareNorm.wrappedValue = RMSNorm(dimensions: c.hiddenSize, eps: c.rmsNormEps)
    self._markovW1.wrappedValue = MLXArray.zeros([c.vocabSize, c.markovRank], dtype: .bfloat16)
    self._rnnProj.wrappedValue = Linear(2 * c.hiddenSize + 2 * c.markovRank, 3 * c.markovRank, bias: true)
    self._hiddenOut.wrappedValue = Linear(c.markovRank, c.hiddenSize, bias: true)
  }

  /// Precomputes `W_fold = W_unembed @ W_hidden_out` (`[V_unpad, R]`), `b_fold = W_unembed @ b_hidden_out`
  /// (`[V_unpad]`), contiguous `[V_unpad, R]` `W_fold` (in BF16 for BF16 heads, FP32 for FP32 heads),
  /// and the contiguous `[3R, 2R]` / `[3R, 2D]` column splits of `rnn_proj.weight` once after loading.
  /// Passing the target's `lmHead` module supports both BF16 `Linear` and quantized `QuantizedLinear`
  /// (`oQ4e-mtp`) without dequantizing `W_unembed`.
  func precomputeFoldedProjection(using targetLMHead: Linear) {
    let wOutT = hiddenOut.weight.transposed() // [R, D]
    let projectedW = targetLMHead(wOutT) // [R, V_pad]
    let vUnpad = min(unpaddedVocabSize, projectedW.dim(-1))
    let wFoldT_raw = projectedW[0..., ..<vUnpad] // [R, V_unpad]
    // Use `projectedW.dtype` (BF16 for both BF16 `Linear` and 8-bit `QuantizedLinear` `lm_head`,
    // whose raw packed `.weight.dtype` is `.uint32`).
    let fastDType: DType = (projectedW.dtype == .bfloat16 || projectedW.dtype == .float16)
      ? .bfloat16 : .float32
    let wFoldF32 = contiguous(wFoldT_raw.transposed().asType(.float32)) // [V_unpad, R]
    let wFoldFast = fastDType == .float32 ? wFoldF32 : contiguous(wFoldT_raw.transposed().asType(fastDType)) // [V_unpad, R]

    let bFoldF32: MLXArray
    if let bOut = hiddenOut.bias {
      let projectedB = targetLMHead(bOut.reshaped([1, hiddenSize])).reshaped([-1])[..<vUnpad]
      bFoldF32 = projectedB.asType(.float32)
    } else {
      bFoldF32 = MLXArray.zeros([vUnpad], dtype: .float32)
    }
    let bFoldFast = bFoldF32.asType(fastDType)

    // Exact Inkling-2 `rnn_hidden` column layout (`[3R, 2R + 2D]`):
    //   columns `0 ..< 2R`            -> `[state (R), markov_w1[prev] (R)]`
    //   columns `2R ..< (2R + 2D)`    -> `[h_mask (D), f_rnn (D)]`
    let wRnn = rnnProj.weight.asType(.float32) // [3R, 2R + 2D]
    let R = markovRank
    let D2 = 2 * hiddenSize
    let wStateTok = contiguous(wRnn[0..., 0 ..< (2 * R)]) // [3R, 2R]
    let wStatic = contiguous(wRnn[0..., (2 * R) ..< (2 * R + D2)]) // [3R, 2D]
    let bRnnF32 = rnnProj.bias?.asType(.float32) ?? MLXArray.zeros([3 * R], dtype: .float32)

    folded.wFoldF32 = wFoldF32
    folded.wFoldFast = wFoldFast
    folded.bFoldF32 = bFoldF32
    folded.bFoldFast = bFoldFast
    folded.wStatic = wStatic
    folded.wStateTok = wStateTok
    folded.bRnnF32 = bRnnF32
    folded.fastDType = fastDType
    folded.recurrenceStage.clear()
    var toEval = [wFoldFast, bFoldFast, wStatic, wStateTok, bRnnF32]
    if let dw = folded.dflareNorm.prepare(from: dflareNorm) { toEval.append(dw) }
    eval(toEval)
  }

  func prepareFusedCaches() {
    folded.recurrenceStage.clear()
    if let dw = folded.dflareNorm.prepare(from: dflareNorm) {
      eval(dw)
    }
  }

  func applyDFlareNorm(_ fusedRaw: MLXArray) -> MLXArray {
    folded.dflareNorm.apply(dflareNorm, to: fusedRaw)
  }

  var isFoldedReady: Bool {
    folded.wFoldFast != nil && folded.bFoldFast != nil
      && folded.wStatic != nil && folded.wStateTok != nil
      && folded.bRnnF32 != nil
  }

  /// Builds the entire `count`-step folded Markov proposal graph on GPU with ZERO intermediate
  /// CPU↔GPU sync stalls, returning a 1D `Int32` MLXArray of shape `[steps]`.
  ///
  /// Implements Thinking Machines' exact `rnn_hidden` 3-split `(gate, candidate, output)` recurrence:
  ///   `update = [state, markov_w1[prev]] @ W[:, :2R]^T + [h_mask, f_rnn] @ W[:, 2R:]^T + b`
  ///   `gate = sigmoid(update[0..<R])`
  ///   `state = gate * state + (1 - gate) * tanh(update[R..<2R])`
  ///   `signal = tanh(update[2R..<3R])`
  ///   `logits = base_logits + signal @ W_fold^T + b_fold`
  func proposeFoldedTokensGPU(
    hMask: MLXArray,
    fRnn: MLXArray,
    anchorToken: Int,
    targetLMHead: Linear,
    count: Int
  ) -> MLXArray {
    if !isFoldedReady {
      precomputeFoldedProjection(using: targetLMHead)
    }
    let steps = min(count, hMask.dim(0))
    guard steps > 0 else { return MLXArray([Int32]()) }

    let D = hiddenSize
    let R = markovRank
    let fastDType = folded.fastDType
    let hSlice = hMask[..<steps] // [steps, D]
    let fBroadcast = broadcast(fRnn.reshaped([1, D]), to: [steps, D])
    let staticInput = concatenated([hSlice, fBroadcast], axis: -1).asType(.float32) // [steps, 2D]
    let bias = folded.bRnnF32!

    let staticGates = matmul(staticInput, folded.wStatic!.transposed()) + bias // [steps, 3R]
    let rawBase = targetLMHead(hSlice) // [steps, V_pad]
    let vUnpad = min(unpaddedVocabSize, rawBase.dim(-1))
    let baseLogits = rawBase[0..., ..<vUnpad].asType(fastDType) + folded.bFoldFast!.reshaped([1, vUnpad]) // [steps, V_unpad]

    let anchorScalar = MLXArray(Int32(anchorToken))
    let canCompile = (steps <= NativeCompiledDecodeStage<MarkovVariant>.maxCompiledTokens)
      && NativeInkling2Kernels.envFlagNotZero("ORVLET_INKLING2_COMPILED_DECODE")
    let out = folded.recurrenceStage.run(
      variant: MarkovVariant(steps: steps, vUnpad: vUnpad, fastDType: String(describing: fastDType)),
      enabled: canCompile,
      inputs: [staticGates, baseLogits, anchorScalar]
    ) { [unowned self] ins in
      let sGates = ins[0], bLogits = ins[1]
      var prevToken = ins[2]
      let wStateTokT = self.folded.wStateTok!.transposed() // [2R, 3R] view over contiguous [3R, 2R]
      let wFoldFastT = self.folded.wFoldFast!.transposed() // [R, V_unpad] view over contiguous [V_unpad, R]
      let oneFast = MLXArray(Float(1.0)).asType(fastDType)
      var state = MLXArray.zeros([1, R], dtype: fastDType)
      var tokenArrs: [MLXArray] = []
      tokenArrs.reserveCapacity(steps)
      for k in 0 ..< steps {
        let ePrev = self.markovW1[prevToken].reshaped([1, R]).asType(fastDType)
        let recInput = concatenated([state, ePrev], axis: -1).asType(.float32) // [1, 2R]
        let update = (matmul(recInput, wStateTokT) + sGates[k ..< (k + 1)]).asType(fastDType) // [1, 3R]
        let gate = sigmoid(update[0..., 0 ..< R].asType(.float32)).asType(fastDType)
        let cand = tanh(update[0..., R ..< (2 * R)].asType(.float32)).asType(fastDType)
        state = gate * state + (oneFast - gate) * cand
        let signal = tanh(update[0..., (2 * R) ..< (3 * R)].asType(.float32)).asType(fastDType)
        let combined = bLogits[k ..< (k + 1)] + matmul(signal, wFoldFastT) // [1, V_unpad]
        let tokArr = argMax(combined, axis: -1).asType(.int32) // [1]
        tokenArrs.append(tokArr)
        prevToken = tokArr[0]
      }
      return [concatenated(tokenArrs, axis: 0)]
    }
    return out[0]
  }

  /// Fast hot-path proposal returning only the greedy token IDs (`[count]`) with a single GPU sync.
  func proposeFoldedTokensOnly(
    hMask: MLXArray,
    fRnn: MLXArray,
    anchorToken: Int,
    targetLMHead: Linear,
    count: Int
  ) -> [Int] {
    let arr = proposeFoldedTokensGPU(
      hMask: hMask, fRnn: fRnn, anchorToken: anchorToken, targetLMHead: targetLMHead, count: count)
    guard arr.size > 0 else { return [] }
    eval(arr)
    return arr.asArray(Int32.self).map(Int.init)
  }

  /// Runs the exact 7-step (or `count`-step) `rnn_hidden` Markov proposal head using precomputed
  /// `W_fold`/`b_fold` and a single batched `[H_mask, f_rnn]` pre-projection, returning
  /// `(tokens [count], logits [count, unpaddedVocabSize])`.
  func proposeFolded(
    hMask: MLXArray,
    fRnn: MLXArray,
    anchorToken: Int,
    targetLMHead: Linear,
    count: Int
  ) -> (tokens: [Int], logits: MLXArray) {
    if !isFoldedReady {
      precomputeFoldedProjection(using: targetLMHead)
    }
    let steps = min(count, hMask.dim(0))
    guard steps > 0 else {
      return ([], MLXArray.zeros([0, unpaddedVocabSize], dtype: .float32))
    }

    let D = hiddenSize
    let R = markovRank
    let fastDType = folded.fastDType
    let hSlice = hMask[..<steps] // [steps, D]
    let fBroadcast = broadcast(fRnn.reshaped([1, D]), to: [steps, D])
    let staticInput = concatenated([hSlice, fBroadcast], axis: -1).asType(.float32) // [steps, 2D]
    let bias = folded.bRnnF32!

    // 1. Batched pre-projection of `[H_mask, f_rnn]` into static RNN conditioning AND base logits.
    let staticGates = matmul(staticInput, folded.wStatic!.transposed()) + bias // [steps, 3R]
    let rawBase = targetLMHead(hSlice) // [steps, V_pad]
    let vUnpad = min(unpaddedVocabSize, rawBase.dim(-1))
    let baseLogits = rawBase[0..., ..<vUnpad].asType(.float32) + folded.bFoldF32!.reshaped([1, vUnpad]) // [steps, V_unpad]

    let wStateTokT = folded.wStateTok!.transposed() // [2R, 3R] view over contiguous [3R, 2R]
    let wFoldT = folded.wFoldF32!.transposed() // [R, V_unpad] view over contiguous [V_unpad, R]

    var prevToken = anchorToken
    var state = MLXArray.zeros([1, R], dtype: fastDType)
    var proposed: [Int] = []
    proposed.reserveCapacity(steps)
    var stepLogits: [MLXArray] = []
    stepLogits.reserveCapacity(steps)

    // 2. Lightweight serial rank-256 `(gate, candidate, output)` RNN + folded-logit loop.
    for k in 0 ..< steps {
      let ePrev = markovW1[prevToken].reshaped([1, R]).asType(fastDType)
      let recInput = concatenated([state, ePrev], axis: -1).asType(.float32)
      let update = (matmul(recInput, wStateTokT) + staticGates[k ..< (k + 1)]).asType(fastDType)

      let gateRaw = update[0..., 0 ..< R].asType(.float32)
      let candRaw = update[0..., R ..< (2 * R)].asType(.float32)
      let outRaw = update[0..., (2 * R) ..< (3 * R)].asType(.float32)

      let gate = sigmoid(gateRaw).asType(fastDType)
      let cand = tanh(candRaw).asType(fastDType)
      state = gate * state + (MLXArray(Float(1.0)).asType(fastDType) - gate) * cand
      let signal = tanh(outRaw).asType(fastDType)

      let combined = baseLogits[k ..< (k + 1)] + matmul(signal.asType(.float32), wFoldT) // [1, V_unpad]
      let (capped, argmaxArr) = NativeInkling2Kernels.fusedSoftcapSliceArgmax(
        logits: combined, softcap: finalLogitSoftcapping, unpaddedVocabSize: vUnpad)
      eval(argmaxArr)
      let tok = Int(argmaxArr.reshaped([-1])[0].item(UInt32.self))
      proposed.append(tok)
      stepLogits.append(capped)
      prevToken = tok
    }

    return (proposed, concatenated(stepLogits, axis: 0))
  }

  /// Runs the exact folded rank-256 `rnn_hidden` Markov proposal head under active sampling
  /// (`temperature > 0`, `topK`, `topP`) and/or a rollback-capable constraint (`NativeDSparkGrammar`),
  /// returning `(tokens, probabilities)` where `probabilities[k]` is the exact proposal law `q_k`
  /// from which `tokens[k]` was drawn (`draw: 2`). Rolls `grammar` back over all speculative draft
  /// tokens before returning so the caller's committed constraint state is never polluted.
  func proposeFoldedSampled(
    hMask: MLXArray,
    fRnn: MLXArray,
    anchorToken: Int,
    targetLMHead: Linear,
    count: Int,
    sampling: NativeDSparkSampling,
    random: NativeDSparkRandom,
    position: Int,
    grammar: (any NativeDSparkGrammar)? = nil
  ) -> (tokens: [Int], probabilities: [[Double]]) {
    if !isFoldedReady {
      precomputeFoldedProjection(using: targetLMHead)
    }
    let steps = min(count, hMask.dim(0))
    guard steps > 0 else { return ([], []) }

    let D = hiddenSize
    let R = markovRank
    let fastDType = folded.fastDType
    let hSlice = hMask[..<steps]
    let fBroadcast = broadcast(fRnn.reshaped([1, D]), to: [steps, D])
    let staticInput = concatenated([hSlice, fBroadcast], axis: -1).asType(.float32)
    let bias = folded.bRnnF32!

    let staticGates = matmul(staticInput, folded.wStatic!.transposed()) + bias
    let rawBase = targetLMHead(hSlice)
    let vUnpad = min(unpaddedVocabSize, rawBase.dim(-1))
    let baseLogits = rawBase[0..., ..<vUnpad].asType(.float32) + folded.bFoldF32!.reshaped([1, vUnpad])

    let wStateTokT = folded.wStateTok!.transposed()
    let wFoldT = folded.wFoldF32!.transposed()

    var prevToken = anchorToken
    var state = MLXArray.zeros([1, R], dtype: fastDType)
    var proposed: [Int] = []
    proposed.reserveCapacity(steps)
    var probabilities: [[Double]] = []
    probabilities.reserveCapacity(steps)
    var advanced = 0
    defer {
      if advanced > 0 { grammar?.rollback(advanced) }
    }

    for k in 0 ..< steps {
      let ePrev = markovW1[prevToken].reshaped([1, R]).asType(fastDType)
      let recInput = concatenated([state, ePrev], axis: -1).asType(.float32)
      let update = (matmul(recInput, wStateTokT) + staticGates[k ..< (k + 1)]).asType(fastDType)

      let gate = sigmoid(update[0..., 0 ..< R].asType(.float32)).asType(fastDType)
      let cand = tanh(update[0..., R ..< (2 * R)].asType(.float32)).asType(fastDType)
      state = gate * state + (MLXArray(Float(1.0)).asType(fastDType) - gate) * cand
      let signal = tanh(update[0..., (2 * R) ..< (3 * R)].asType(.float32)).asType(fastDType)

      let combined = baseLogits[k ..< (k + 1)] + matmul(signal.asType(.float32), wFoldT)
      var capped = combined[0..., ..<vUnpad].asType(.float32)
      if let cap = finalLogitSoftcapping, cap > 0 {
        capped = tanh(capped / cap) * cap
      }
      eval(capped)
      let row = capped.reshaped([-1]).asArray(Float.self)
      let plain = sampling.distribution(row)
      var q = grammar.map { NativeDSparkVerifier.masked(plain, $0) } ?? plain
      var tok = random.sample(q, position: position + k, draw: 2)
      if !(q.indices.contains(tok) && q[tok] > 0) {
        let best = row.indices.filter { grammar?.allows($0) ?? true }.max { row[$0] < row[$1] } ?? 0
        q = [Double](repeating: 0, count: row.count)
        if q.indices.contains(best) { q[best] = 1.0 }
        tok = best
      }
      proposed.append(tok)
      probabilities.append(q)
      grammar?.advance(tok)
      advanced += 1
      prevToken = tok
    }
    return (proposed, probabilities)
  }

  /// Runs the exact folded rank-256 `rnn_hidden` Markov proposal head under greedy decoding with
  /// an active `NativeDSparkGrammar` (JSON schema and/or `thinkingBudget`), rolling `grammar` back
  /// over all speculative draft tokens before returning.
  func proposeFoldedConstrainedGreedy(
    hMask: MLXArray,
    fRnn: MLXArray,
    anchorToken: Int,
    targetLMHead: Linear,
    count: Int,
    grammar: any NativeDSparkGrammar
  ) -> [Int] {
    if !isFoldedReady {
      precomputeFoldedProjection(using: targetLMHead)
    }
    let steps = min(count, hMask.dim(0))
    guard steps > 0 else { return [] }

    let D = hiddenSize
    let R = markovRank
    let fastDType = folded.fastDType
    let hSlice = hMask[..<steps]
    let fBroadcast = broadcast(fRnn.reshaped([1, D]), to: [steps, D])
    let staticInput = concatenated([hSlice, fBroadcast], axis: -1).asType(.float32)
    let bias = folded.bRnnF32!

    let staticGates = matmul(staticInput, folded.wStatic!.transposed()) + bias
    let rawBase = targetLMHead(hSlice)
    let vUnpad = min(unpaddedVocabSize, rawBase.dim(-1))
    let baseLogits = rawBase[0..., ..<vUnpad].asType(.float32) + folded.bFoldF32!.reshaped([1, vUnpad])

    let wStateTokT = folded.wStateTok!.transposed()
    let wFoldT = folded.wFoldF32!.transposed()

    var prevToken = anchorToken
    var state = MLXArray.zeros([1, R], dtype: fastDType)
    var proposed: [Int] = []
    proposed.reserveCapacity(steps)
    var advanced = 0
    defer {
      if advanced > 0 { grammar.rollback(advanced) }
    }

    for k in 0 ..< steps {
      let ePrev = markovW1[prevToken].reshaped([1, R]).asType(fastDType)
      let recInput = concatenated([state, ePrev], axis: -1).asType(.float32)
      let update = (matmul(recInput, wStateTokT) + staticGates[k ..< (k + 1)]).asType(fastDType)

      let gate = sigmoid(update[0..., 0 ..< R].asType(.float32)).asType(fastDType)
      let cand = tanh(update[0..., R ..< (2 * R)].asType(.float32)).asType(fastDType)
      state = gate * state + (MLXArray(Float(1.0)).asType(fastDType) - gate) * cand
      let signal = tanh(update[0..., (2 * R) ..< (3 * R)].asType(.float32)).asType(fastDType)

      let combined = baseLogits[k ..< (k + 1)] + matmul(signal.asType(.float32), wFoldT)
      var capped = combined[0..., ..<vUnpad].asType(.float32)
      if let cap = finalLogitSoftcapping, cap > 0 {
        capped = tanh(capped / cap) * cap
      }
      eval(capped)
      let row = capped.reshaped([-1]).asArray(Float.self)
      let tok = row.indices.filter { grammar.allows($0) }.max { row[$0] < row[$1] }
        ?? row.indices.max { row[$0] < row[$1] }
        ?? 0
      proposed.append(tok)
      grammar.advance(tok)
      advanced += 1
      prevToken = tok
    }
    return proposed
  }

  /// Unfolded exact mathematical reference (projects through full `hidden_out` + `targetLMHead` on
  /// every step) for unit-test equivalence verification against `proposeFolded`.
  func proposeUnfoldedReference(
    hMask: MLXArray,
    fRnn: MLXArray,
    anchorToken: Int,
    targetLMHead: Linear,
    count: Int
  ) -> (tokens: [Int], logits: MLXArray) {
    let steps = min(count, hMask.dim(0))
    guard steps > 0 else {
      return ([], MLXArray.zeros([0, unpaddedVocabSize], dtype: .float32))
    }
    let D = hiddenSize
    let R = markovRank
    let fastDType: DType = (targetLMHead.weight.dtype == .bfloat16 || targetLMHead.weight.dtype == .float16)
      ? .bfloat16 : .float32
    var prevToken = anchorToken
    var state = MLXArray.zeros([1, R], dtype: fastDType)
    var proposed: [Int] = []
    var stepLogits: [MLXArray] = []

    let wRnn = rnnProj.weight.asType(.float32)
    let bRnn = rnnProj.bias?.asType(.float32) ?? MLXArray.zeros([3 * R], dtype: .float32)
    let wRecTok = wRnn[0..., 0 ..< (2 * R)]
    let wCond = wRnn[0..., (2 * R) ..< (2 * R + 2 * D)]

    for k in 0 ..< steps {
      let hk = hMask[k ..< (k + 1)].asType(.float32)
      let fr = fRnn.reshaped([1, D]).asType(.float32)
      let ePrev = markovW1[prevToken].reshaped([1, R]).asType(fastDType)
      let condIn = concatenated([hk, fr], axis: -1)
      let recIn = concatenated([state, ePrev], axis: -1).asType(.float32)
      let update = (matmul(recIn, wRecTok.transposed()) + matmul(condIn, wCond.transposed()) + bRnn).asType(fastDType)

      let gate = sigmoid(update[0..., 0 ..< R].asType(.float32)).asType(fastDType)
      let cand = tanh(update[0..., R ..< (2 * R)].asType(.float32)).asType(fastDType)
      state = gate * state + (MLXArray(Float(1.0)).asType(fastDType) - gate) * cand
      let signal = tanh(update[0..., (2 * R) ..< (3 * R)].asType(.float32)).asType(fastDType)

      let deltaH = hiddenOut(signal.asType(hiddenOut.weight.dtype)).asType(.float32)
      let hOut = hk + deltaH
      let raw = targetLMHead(hOut.asType(targetLMHead.weight.dtype))
      let vUnpad = min(unpaddedVocabSize, raw.dim(-1))
      var logits = raw[0..., ..<vUnpad].asType(.float32)
      if let cap = finalLogitSoftcapping, cap > 0 {
        logits = tanh(logits / cap) * cap
      }
      let tok = Int(argMax(logits, axis: -1)[0].item(UInt32.self))
      proposed.append(tok)
      stepLogits.append(logits)
      prevToken = tok
    }

    return (proposed, concatenated(stepLogits, axis: 0))
  }
}

// MARK: - Complete 3-Layer DSpark Module

final class Inkling2DSparkModel: Module {
  let config: Inkling2DSparkConfiguration
  private let normCache = NativeFP32NormWeightCache()

  @ModuleInfo(key: "fuse_weight") var fuseWeight: MLXArray
  @ModuleInfo(key: "mask_embed") var maskEmbed: MLXArray
  @ModuleInfo(key: "layers") var layers: [Inkling2DSparkLayer]
  @ModuleInfo(key: "norm") var norm: RMSNorm
  @ModuleInfo(key: "markov_head") var markovHead: Inkling2DSparkMarkovHead

  init(_ config: Inkling2DSparkConfiguration) {
    self.config = config
    self._fuseWeight.wrappedValue = MLXArray.zeros([4, 4], dtype: .bfloat16)
    self._maskEmbed.wrappedValue = MLXArray.zeros([config.hiddenSize], dtype: .bfloat16)
    self._layers.wrappedValue = (0 ..< config.numLayers).map { Inkling2DSparkLayer(config, layerIdx: $0) }
    self._norm.wrappedValue = RMSNorm(dimensions: config.hiddenSize, eps: config.rmsNormEps)
    self._markovHead.wrappedValue = Inkling2DSparkMarkovHead(config)
  }

  func prepareFusedCaches() {
    if let w = normCache.prepare(from: norm) { eval(w) }
    for layer in layers { layer.prepareFusedCaches() }
    markovHead.prepareFusedCaches()
  }

  /// Creates the 3 draft layer context KV caches (`[0, 2]` SWA-1024, `[1]` global).
  func newContextCaches() -> [KVCache] {
    (0 ..< config.numLayers).map { idx -> KVCache in
      config.localLayerIDs.contains(idx)
        ? Inkling2SlidingKVCache(windowSize: config.slidingWindowSize, rollbackSlack: 0)
        : KVCacheSimple()
    }
  }

  /// Applies DFlare 4-tap FP32 softmax fusion (`alpha = softmax(fp32(fuse_weight), axis: -1)`),
  /// commits ONLY the `keptCount` (`a + 1`) accepted target tap rows into the 3 draft layer context
  /// caches (pre-slicing local SWA layers `[0, 2]` to the trailing `slidingWindowSize` rows and
  /// fusing only the final row `a` for `f_rnn`), and returns `f_rnn = c^(3)[a]` (`[D]`).
  func commitAcceptedTaps(
    _ taps: [MLXArray],
    keptCount: Int,
    contextCaches: [KVCache]
  ) throws -> MLXArray {
    guard taps.count == 4, contextCaches.count == config.numLayers, keptCount >= 1 else {
      throw CoreFailure(code: "provider_failure", message: "Inkling-2 DSpark requires 4 target taps and 3 draft context caches.")
    }
    let alpha = softmax(fuseWeight.asType(.float32), axis: -1).asType(fuseWeight.dtype).asType(.float32) // [4, 4]
    let fullSliced = taps.map { $0[0..., 0 ..< keptCount, 0...].asType(.float32) }
    let fullStacked = MLX.stacked(fullSliced, axis: -2) // [B, keptCount, 4, D]

    let swaWindow = config.slidingWindowSize
    let tailSkip = max(0, keptCount - swaWindow)
    let tailStacked = tailSkip > 0 ? fullStacked[0..., tailSkip ..< keptCount, 0..., 0...] : fullStacked

    for l in 0 ..< config.numLayers {
      let isLocal = config.localLayerIDs.contains(l)
      let src: MLXArray
      if isLocal && tailSkip > 0, let slidingCache = contextCaches[l] as? Inkling2SlidingKVCache {
        slidingCache.advanceOffset(by: tailSkip)
        src = tailStacked
      } else {
        src = fullStacked
      }
      let w = alpha[l].reshaped([1, 1, 4, 1])
      let fusedRaw = sum(src * w, axis: -2) // [B, len, D] FP32
      let dt = layers[l].dflareNorm.weight.dtype
      let normed = layers[l].applyDFlareNorm(fusedRaw).asType(dt)
      layers[l].selfAttn.commitContext(normed, cache: contextCaches[l])
    }

    // Markov head only needs the final accepted position `keptCount - 1`!
    let lastRow = fullStacked[0..., (keptCount - 1) ..< keptCount, 0..., 0...] // [B, 1, 4, D]
    let wMarkov = alpha[3].reshaped([1, 1, 4, 1])
    let fusedMarkov = sum(lastRow * wMarkov, axis: -2)
    let dtM = markovHead.dflareNorm.weight.dtype
    let c3 = markovHead.applyDFlareNorm(fusedMarkov).asType(dtM) // [B, 1, D]
    return c3[0, 0, 0...] // f_rnn = c^(3)[a]
  }

  /// Runs the 3-layer bidirectional draft transformer ALWAYS over the full trained block
  /// `[anchorEmbed, mask_embed x config.draftSteps]` with FP32 residual carry (`sample_from_anchor = false`),
  /// returning hidden states for mask positions `1 ..< 1 + steps`.
  func draftBlockHidden(
    anchorEmbedding: MLXArray,
    contextCaches: [KVCache],
    draftSteps: Int? = nil
  ) -> MLXArray {
    let requested = draftSteps ?? config.draftSteps
    let blockMasks = max(requested, config.draftSteps)
    let D = config.hiddenSize
    let dtype = maskEmbed.dtype
    let anchorRow = anchorEmbedding.reshaped([1, 1, D]).asType(dtype)
    let masks = broadcast(maskEmbed.reshaped([1, 1, D]), to: [1, blockMasks, D])
    var h = concatenated([anchorRow, masks], axis: 1) // [1, 1 + blockMasks, D]
    var residual: MLXArray? = nil
    for l in 0 ..< config.numLayers {
      (h, residual) = layers[l].forwardWithResidual(hidden: h, residual: residual, contextCache: contextCaches[l])
    }
    let finalSum: MLXArray = residual.map { h.asType(.float32) + $0.asType(.float32) } ?? h.asType(.float32)
    let normed = normCache.apply(norm, to: finalSum).asType(dtype)
    // `sample_from_anchor = false`: emit mask positions `1 ..< 1 + requested`.
    return normed[0, 1 ..< (1 + requested), 0...] // [requested, D]
  }

  /// Loads canonical 54-tensor weights (stripping `mtp.` / `model.mtp.` prefixes) into this module.
  func loadSanitized(weights: [String: MLXArray]) throws {
    var mapped: [String: MLXArray] = [:]
    mapped.reserveCapacity(weights.count)
    for (k, v) in weights {
      mapped[Inkling2DSparkSchema.canonicalKey(k)] = v
    }
    try update(parameters: ModuleParameters.unflattened(mapped), verify: .all)
    prepareFusedCaches()
    eval(self)
  }
}

// MARK: - Cost-Aware Adaptive Verify Width (W1 / W2 / W4 / W8)

enum Inkling2VerifyWidth: Int, CaseIterable, Sendable {
  case w1 = 1
  case w2 = 2
  case w4 = 4
  case w8 = 8

  /// Number of speculative draft tokens proposed (`W - 1`).
  var draftCount: Int { rawValue - 1 }
}

/// Cost-aware adaptive verify width controller over `{W1, W2, W4, W8}` optimizing measured
/// `emittedTokens / cycleMs` via decayed EWMA with periodic exploration.
struct Inkling2AdaptiveWidthController: Sendable, Equatable {
  static let ewmaAlpha: Double = 0.30
  static let explorationInterval: Int = 24

  private(set) var throughputTokPerMs: [Inkling2VerifyWidth: Double] = [:]
  private(set) var observations: [Inkling2VerifyWidth: Int] = [:]
  private(set) var roundCount: Int = 0
  private var preferredOrder: [Inkling2VerifyWidth] = [.w8, .w4]

  /// Selects the next verify width (`W1`, `W2`, `W4`, or `W8`), bounded by `maxDraftTokens + 1`.
  /// When `breakEvenPolicy` and `contextDepth` are supplied, automatically falls back to `.w1`
  /// (serial decode) once context depth / MoE unique-expert `u(M)` crosses serial break-even.
  mutating func nextWidth(
    maxDraftTokens: Int,
    contextDepth: Int? = nil,
    expectedAcceptance: Double? = nil,
    breakEvenPolicy: NativeSpeculativeBreakEvenPolicy? = nil
  ) -> Inkling2VerifyWidth {
    roundCount += 1
    let eligible = Inkling2VerifyWidth.allCases.filter { $0.draftCount <= maxDraftTokens }
    guard !eligible.isEmpty else { return .w1 }
    if let contextDepth, let breakEvenPolicy {
      let alpha = expectedAcceptance ?? 0.65
      let allowedDrafts = breakEvenPolicy.recommendedDraftCount(
        atContextDepth: contextDepth,
        expectedAcceptance: alpha,
        maxDraftCount: maxDraftTokens)
      if allowedDrafts == 0 {
        return .w1
      }
    }

    // Warm up W8 -> W4 -> W1 (or eligible subset) so every regime has a measured tok/ms point.
    for candidate in preferredOrder where eligible.contains(candidate) {
      if (observations[candidate] ?? 0) == 0 {
        return candidate
      }
    }

    // Periodic probe to adapt when generation transitions (e.g. prose <-> code).
    if roundCount.isMultiple(of: Self.explorationInterval) {
      let leastObserved = eligible.min { (observations[$0] ?? 0) < (observations[$1] ?? 0) }
      if let probe = leastObserved { return probe }
    }

    return eligible.max { lhs, rhs in
      let a = throughputTokPerMs[lhs] ?? 0
      let b = throughputTokPerMs[rhs] ?? 0
      return a != b ? a < b : lhs.rawValue < rhs.rawValue
    } ?? .w8
  }

  /// Records a completed round's `emittedTokens` and `cycleMs` for `width`.
  mutating func record(width: Inkling2VerifyWidth, emittedTokens: Int, cycleMs: Double) {
    let safeMs = max(cycleMs, 1e-4)
    let rate = Double(max(1, emittedTokens)) / safeMs
    observations[width, default: 0] += 1
    if let prev = throughputTokPerMs[width] {
      throughputTokPerMs[width] = (1.0 - Self.ewmaAlpha) * prev + Self.ewmaAlpha * rate
    } else {
      throughputTokPerMs[width] = rate
    }
  }
}

// MARK: - CoPyro Suffix-Copy Proposal Injection

/// Suffix-copy candidate proposer (CoPyro) that matches trailing n-grams against prompt + generated
/// token history to propose up to 15–24 exact-verified copy continuations on repetitive code,
/// structured JSON, or edit spans.
///
/// Every injected candidate passes through exact target verification + rollback, so greedy output
/// is 100% bit-identical to plain target-only greedy decoding.
struct Inkling2CoPyroMatcher: Sendable {
  let maxHistoryTokens: Int
  let minMatchLength: Int
  let maxCopyCandidates: Int
  let nGramLengths: [Int]

  private var history: [Int] = []
  /// Maps packed n-gram hash -> most recent end indices in `history` (bounded tail per bucket).
  private var indexByLength: [Int: [UInt64: [Int]]] = [:]
  private let maxBucketEntries = 8

  init(
    maxHistoryTokens: Int = 16_384,
    minMatchLength: Int = 3,
    maxCopyCandidates: Int = 24,
    nGramLengths: [Int] = [6, 4, 3]
  ) {
    self.maxHistoryTokens = max(64, maxHistoryTokens)
    self.minMatchLength = max(2, minMatchLength)
    self.maxCopyCandidates = max(1, min(32, maxCopyCandidates))
    self.nGramLengths = nGramLengths.sorted(by: >)
  }

  private static func hashGram(_ tokens: [Int], end: Int, length: Int) -> UInt64 {
    var h: UInt64 = 14_695_981_039_346_656_037
    for i in (end - length) ..< end {
      h ^= UInt64(bitPattern: Int64(tokens[i]))
      h &*= 1_099_511_628_211
    }
    return h
  }

  mutating func append(_ tokens: [Int]) {
    for tok in tokens {
      append(tok)
    }
  }

  mutating func append(_ token: Int) {
    if history.count >= maxHistoryTokens {
      // Compact oldest half and rebuild index cleanly.
      let keep = maxHistoryTokens / 2
      history = Array(history.suffix(keep))
      rebuildIndex()
    }
    history.append(token)
    let end = history.count
    for n in nGramLengths where end >= n {
      let key = Self.hashGram(history, end: end, length: n)
      var bucket = indexByLength[n, default: [:]][key] ?? []
      bucket.append(end)
      if bucket.count > maxBucketEntries {
        bucket.removeFirst(bucket.count - maxBucketEntries)
      }
      indexByLength[n, default: [:]][key] = bucket
    }
  }

  private mutating func rebuildIndex() {
    indexByLength.removeAll(keepingCapacity: true)
    let count = history.count
    for n in nGramLengths where count >= n {
      var map: [UInt64: [Int]] = [:]
      for end in n ... count {
        let key = Self.hashGram(history, end: end, length: n)
        var bucket = map[key] ?? []
        bucket.append(end)
        if bucket.count > maxBucketEntries {
          bucket.removeFirst(bucket.count - maxBucketEntries)
        }
        map[key] = bucket
      }
      indexByLength[n] = map
    }
  }

  /// Searches for the longest / most recent suffix match ending with `anchor` (not yet appended to
  /// `history`, or matching the trailing suffix `history + [anchor]`) and returns up to
  /// `min(maxCopyCandidates, limit)` continuation tokens.
  func propose(anchor: Int, limit: Int) -> (tokens: [Int], matchLength: Int)? {
    let cap = min(maxCopyCandidates, limit)
    guard cap > 0, history.count >= minMatchLength else { return nil }

    // Construct a lightweight virtual view of the trailing `maxN` tokens ending at `anchor`.
    let maxN = nGramLengths.first ?? minMatchLength
    let tailCount = min(history.count, maxN - 1)
    let suffix = Array(history[(history.count - tailCount)...]) + [anchor]

    for n in nGramLengths where n >= minMatchLength && suffix.count >= n {
      let queryStart = suffix.count - n
      var h: UInt64 = 14_695_981_039_346_656_037
      for i in queryStart ..< suffix.count {
        h ^= UInt64(bitPattern: Int64(suffix[i]))
        h &*= 1_099_511_628_211
      }
      guard let candidates = indexByLength[n]?[h] else { continue }
      // Check most recent occurrence first; verify exact token equality (zero hash collision risk).
      for matchEnd in candidates.reversed() {
        let matchStart = matchEnd - n
        guard matchStart >= 0, matchEnd < history.count else { continue }
        var exact = true
        for j in 0 ..< n where history[matchStart + j] != suffix[queryStart + j] {
          exact = false
          break
        }
        if !exact { continue }
        let avail = min(cap, history.count - matchEnd)
        if avail > 0 {
          return (Array(history[matchEnd ..< (matchEnd + avail)]), n)
        }
      }
    }
    return nil
  }
}

// MARK: - Complete Speculative Decode Engine & Serving Bridge

struct Inkling2DSparkRoundReceipt: Sendable, Equatable {
  let width: Int
  let proposedCount: Int
  let acceptedCount: Int
  let usedCoPyro: Bool
  let cycleMs: Double
}

struct Inkling2DSparkGenerationResult: Sendable {
  let tokens: [Int]
  let rounds: [Inkling2DSparkRoundReceipt]
  let totalProposed: Int
  let totalAccepted: Int
  let coPyroRounds: Int
  let coPyroAccepted: Int
  let finalAdaptiveWidths: [Inkling2VerifyWidth: Double]
  let finalTargetOffset: Int
  let finalDraftContextLength: Int
  var cachedPromptTokens: Int = 0

  var acceptanceRate: Double {
    totalProposed == 0 ? 0 : Double(totalAccepted) / Double(totalProposed)
  }
}

/// Complete Inkling-2-Mini DSpark + CoPyro speculative decoding runtime.
/// Exclusively accessed through `MLXEngine` actor and `ModelContainer.perform`.
final class Inkling2DSparkEngine: @unchecked Sendable {
  let target: InklingModel
  let draft: Inkling2DSparkModel
  let rollbackSlack: Int

  init(target: InklingModel, draft: Inkling2DSparkModel, rollbackSlack: Int = 32) {
    self.target = target
    self.draft = draft
    self.rollbackSlack = max(24, rollbackSlack)
    self.draft.prepareFusedCaches()
    self.draft.markovHead.precomputeFoldedProjection(using: target.lmHead)
  }

  /// Runs greedy speculative decoding with exact 48-visit rollback (`Inkling2RollbackCarrier`),
  /// DSpark 3-layer DFlare + folded rank-256 `rnn_hidden` Markov head, adaptive `W1/W2/W4/W8` width
  /// selection, and optional CoPyro suffix-copy proposal injection.
  ///
  /// When `fixedWidth != nil`, pins every round to that width (e.g. `.w8` for deterministic parity
  /// verification across full/partial/zero acceptance).
  func generateGreedy(
    promptTokens: [Int],
    maxNewTokens: Int,
    prefillChunkSize: Int = 512,
    fixedWidth: Inkling2VerifyWidth? = nil,
    enableCoPyro: Bool = true,
    coPyroMinMatchLength: Int = 3,
    coPyroMaxCandidates: Int = 24,
    eosTokenIDs: Set<Int> = [],
    overrideDraftProposal: ((Int, [Int]) -> [Int])? = nil
  ) throws -> Inkling2DSparkGenerationResult {
    guard !promptTokens.isEmpty, maxNewTokens > 0 else {
      return Inkling2DSparkGenerationResult(
        tokens: [], rounds: [], totalProposed: 0, totalAccepted: 0,
        coPyroRounds: 0, coPyroAccepted: 0, finalAdaptiveWidths: [:],
        finalTargetOffset: 0, finalDraftContextLength: 0)
    }

    let carrier = Inkling2RollbackCarrier(configuration: target.args, rollbackSlack: rollbackSlack)
    let draftCaches = draft.newContextCaches()
    let tapVisits = draft.config.tapVisits

    // 1. Batched prefill (projecting `lm_head` ONLY for the last prompt token!) + commit all
    //    prompt target taps into the 3 draft layer context caches.
    let promptArr = MLXArray(promptTokens.map(Int32.init)).reshaped([1, promptTokens.count])
    let (_, firstToken, promptTaps) = target.prefillLastTokenLogits(
      promptArr, cache: carrier.caches, chunkSize: prefillChunkSize, tapVisits: tapVisits)
    var fRnn = try draft.commitAcceptedTaps(promptTaps, keptCount: promptTokens.count, contextCaches: draftCaches)
    eval(fRnn)

    var generated: [Int] = [firstToken]
    if eosTokenIDs.contains(firstToken) {
      let draftOffset = draftCaches.first?.offset ?? 0
      return Inkling2DSparkGenerationResult(
        tokens: generated, rounds: [], totalProposed: 0, totalAccepted: 0,
        coPyroRounds: 0, coPyroAccepted: 0, finalAdaptiveWidths: [:],
        finalTargetOffset: carrier.offset, finalDraftContextLength: draftOffset)
    }
    var anchor = firstToken
    var adaptive = Inkling2AdaptiveWidthController()
    var coPyro = Inkling2CoPyroMatcher(
      minMatchLength: coPyroMinMatchLength,
      maxCopyCandidates: min(coPyroMaxCandidates, rollbackSlack))
    coPyro.append(promptTokens)

    var receipts: [Inkling2DSparkRoundReceipt] = []
    var totalProposed = 0
    var totalAccepted = 0
    var coPyroRounds = 0
    var coPyroAccepted = 0
    var roundIdx = 0

    // 2. Speculative decode loop.
    while generated.count < maxNewTokens {
      let remaining = maxNewTokens - generated.count
      let roundStart = Date.timeIntervalSinceReferenceDate
      let maxDraftAllowed = min(remaining - 1, rollbackSlack)

      let selectedWidth: Inkling2VerifyWidth
      if let fixedWidth {
        selectedWidth = fixedWidth
      } else {
        selectedWidth = adaptive.nextWidth(maxDraftTokens: min(maxDraftAllowed, draft.config.draftSteps))
      }

      var proposed: [Int] = []
      var usedCoPyro = false

      if maxDraftAllowed > 0 {
        if enableCoPyro, fixedWidth == nil,
          let copy = coPyro.propose(anchor: anchor, limit: min(maxDraftAllowed, coPyroMaxCandidates))
        {
          proposed = copy.tokens
          usedCoPyro = true
        } else if selectedWidth.draftCount > 0 {
          let steps = min(selectedWidth.draftCount, maxDraftAllowed, draft.config.draftSteps)
          if steps > 0 {
            let anchorEmbed = target.embedTextTokens(MLXArray([Int32(anchor)]).reshaped([1, 1]))
            let hMask = draft.draftBlockHidden(anchorEmbedding: anchorEmbed, contextCaches: draftCaches, draftSteps: steps)
            proposed = draft.markovHead.proposeFoldedTokensOnly(
              hMask: hMask, fRnn: fRnn, anchorToken: anchor, targetLMHead: target.lmHead, count: steps)
          }
        }
        if let overrideDraftProposal {
          proposed = Array(overrideDraftProposal(roundIdx, proposed).prefix(maxDraftAllowed))
        }
      }

      let blockTokens = [anchor] + proposed
      let M = blockTokens.count
      try carrier.beginVerify(blockLength: M)

      let blockArr = MLXArray(blockTokens.map(Int32.init)).reshaped([1, M])
      let (argmaxArr, blockTaps) = target.forwardForVerifyArgmaxOnly(
        blockArr, cache: carrier.caches, tapVisits: tapVisits)
      eval(argmaxArr)
      let targetArgmax = argmaxArr.reshaped([-1]).asArray(UInt32.self).map(Int.init)

      // Exact greedy verification: accept prefix where target agrees with proposed draft.
      var accepted = 0
      while accepted < proposed.count && proposed[accepted] == targetArgmax[accepted] {
        accepted += 1
      }
      let bonusToken = targetArgmax[accepted]
      let keptCount = accepted + 1

      // Exact 48-visit target rollback + commit ONLY `F[0..accepted]` to the 3 draft caches.
      try carrier.commitVerify(acceptedDrafts: accepted, blockLength: M)
      try carrier.assertConsistent()
      fRnn = try draft.commitAcceptedTaps(blockTaps, keptCount: keptCount, contextCaches: draftCaches)
      eval(fRnn)

      // Commit accepted tokens to CoPyro history and output stream.
      let emittedThisRound = Array(proposed.prefix(accepted)) + [bonusToken]
      coPyro.append(anchor)
      coPyro.append(Array(proposed.prefix(accepted)))
      var hitEOS = false
      for tok in emittedThisRound {
        generated.append(tok)
        if eosTokenIDs.contains(tok) {
          hitEOS = true
          break
        }
      }
      anchor = bonusToken

      let cycleMs = (Date.timeIntervalSinceReferenceDate - roundStart) * 1000.0
      if !usedCoPyro, let w = Inkling2VerifyWidth(rawValue: M) {
        adaptive.record(width: w, emittedTokens: emittedThisRound.count, cycleMs: cycleMs)
      }
      totalProposed += proposed.count
      totalAccepted += accepted
      if usedCoPyro {
        coPyroRounds += 1
        coPyroAccepted += accepted
      }
      receipts.append(Inkling2DSparkRoundReceipt(
        width: M, proposedCount: proposed.count, acceptedCount: accepted,
        usedCoPyro: usedCoPyro, cycleMs: cycleMs))
      roundIdx += 1
      if hitEOS { break }
    }

    let draftOffset = draftCaches.first?.offset ?? 0
    return Inkling2DSparkGenerationResult(
      tokens: Array(generated.prefix(maxNewTokens)),
      rounds: receipts,
      totalProposed: totalProposed,
      totalAccepted: totalAccepted,
      coPyroRounds: coPyroRounds,
      coPyroAccepted: coPyroAccepted,
      finalAdaptiveWidths: adaptive.throughputTokPerMs,
      finalTargetOffset: carrier.offset,
      finalDraftContextLength: draftOffset
    )
  }

  /// Streaming greedy DSpark generation that invokes `onProgress` right after prefill (`firstToken`)
  /// and after every verification round so OpenAI/Orvlet SSE callers receive live TTFT and tokens.
  /// Returns `false` from `onProgress` to stop early (e.g. matched client stop sequence).
  func generateGreedyStreaming(
    promptTokens: [Int],
    maxNewTokens: Int,
    fixedWidth: Inkling2VerifyWidth? = nil,
    enableCoPyro: Bool = true,
    coPyroMinMatchLength: Int = 6,
    coPyroMaxCandidates: Int = 24,
    prefillChunkSize: Int = 512,
    eosTokenIDs: Set<Int> = [],
    reuse: NativePromptReuse? = nil,
    reuseKey: String = "",
    partition: PromptCachePartition = .default,
    structuralPin: Int? = nil,
    maxCheckpoints: Int = NativePromptCheckpointPolicy.defaultMaxCheckpoints,
    onProgress: ([Int]) async -> Bool
  ) async throws -> Inkling2DSparkGenerationResult {
    try await generateStreaming(
      promptTokens: promptTokens,
      maxNewTokens: maxNewTokens,
      fixedWidth: fixedWidth,
      enableCoPyro: enableCoPyro,
      coPyroMinMatchLength: coPyroMinMatchLength,
      coPyroMaxCandidates: coPyroMaxCandidates,
      prefillChunkSize: prefillChunkSize,
      eosTokenIDs: eosTokenIDs,
      sampling: nil,
      seededSampler: nil,
      constraint: nil,
      reuse: reuse,
      reuseKey: reuseKey,
      partition: partition,
      structuralPin: structuralPin,
      maxCheckpoints: maxCheckpoints,
      onProgress: onProgress)
  }

  /// Unified streaming Inkling-2 DSpark generation supporting both zero-sync greedy decoding and
  /// Row 3356 production agent turns (`temp > 0` lossless rejection sampling via
  /// `Inkling2StochasticVerifier`, `responseFormat` JSON schema grammar, and `thinkingBudget`
  /// rollback-exact constraint), participating atomically in `NativePromptReuse` with
  /// `Inkling2DFlareRing` preservation across prefix-cache hits and sampling-compatible exact-end replay.
  func generateStreaming(
    promptTokens: [Int],
    maxNewTokens: Int,
    fixedWidth: Inkling2VerifyWidth? = nil,
    enableCoPyro: Bool = true,
    coPyroMinMatchLength: Int = 6,
    coPyroMaxCandidates: Int = 24,
    prefillChunkSize: Int = 512,
    eosTokenIDs: Set<Int> = [],
    sampling: NativeDSparkSampling? = nil,
    seededSampler: (any LogitSampler)? = nil,
    constraint: (any NativeDSparkGrammar)? = nil,
    reuse: NativePromptReuse? = nil,
    reuseKey: String = "",
    partition: PromptCachePartition = .default,
    structuralPin: Int? = nil,
    maxCheckpoints: Int = NativePromptCheckpointPolicy.defaultMaxCheckpoints,
    onProgress: ([Int]) async -> Bool
  ) async throws -> Inkling2DSparkGenerationResult {
    guard !promptTokens.isEmpty, maxNewTokens > 0 else {
      return Inkling2DSparkGenerationResult(
        tokens: [], rounds: [], totalProposed: 0, totalAccepted: 0,
        coPyroRounds: 0, coPyroAccepted: 0, finalAdaptiveWidths: [:],
        finalTargetOffset: 0, finalDraftContextLength: 0, cachedPromptTokens: 0)
    }

    let effectiveSampling: NativeDSparkSampling? = sampling.flatMap { $0.temperature > 0 ? $0 : nil }
    let hasStochasticOrConstrained = (effectiveSampling != nil) || (constraint != nil)
    let tapVisits = draft.config.tapVisits
    let stepSize = max(1, prefillChunkSize)
    let fixedPrefill = PrefillParameters(stepSize: stepSize, chunking: .remainder)
    let fixedSchedule = NativePromptSchedule.standard(
      tokens: promptTokens.count, prefill: fixedPrefill, reservesFinalToken: true, evenTail: false)
    let admission = reuse?.begin(partition: partition)
    let reused: NativePromptReuse.Prefix? = if let reuse, let admission, let fixedSchedule {
      reuse.take(admission: admission, key: reuseKey, partition: partition,
        prompt: promptTokens, schedule: fixedSchedule)
    } else { nil }

    let carrier: Inkling2RollbackCarrier
    let draftCaches: [KVCache]
    var cachedPromptTokens = 0
    var inheritedTarget: [NativeUniversalPromptCheckpoints.Checkpoint] = []
    var inheritedDraft: [NativeInkling2DSparkKept.DraftCheckpoint] = []
    var exactReplayState: (greedyFirstToken: Int, fRnn: MLXArray, boundary: NativePromptBoundaryRow)? = nil

    if let reused, let keptDSpark = reused.inklingDSpark,
      let adopted = Inkling2RollbackCarrier(
        configuration: target.args, rollbackSlack: rollbackSlack, adopting: reused.cache),
      keptDSpark.draftCaches.count == draft.config.numLayers,
      Inkling2DFlareRing.aligned(keptDSpark.draftCaches, at: reused.tokens)
    {
      if reused.tokens == promptTokens.count, let boundary = reused.boundary,
        boundary.logits.dim(-1) == target.args.unpaddedVocabSize,
        keptDSpark.fRnn.shape == [target.args.hiddenSize],
        all(isFinite(keptDSpark.fRnn)).item(Bool.self)
      {
        carrier = adopted
        draftCaches = keptDSpark.draftCaches
        cachedPromptTokens = promptTokens.count
        inheritedTarget = reused.universal
        inheritedDraft = reused.inklingDSparkDraftChunks
        exactReplayState = (keptDSpark.firstToken, keptDSpark.fRnn, boundary)
      } else if reused.tokens > 0, reused.tokens < promptTokens.count,
        fixedSchedule?.remaining(after: reused.tokens) != nil
      {
        carrier = adopted
        draftCaches = keptDSpark.draftCaches
        cachedPromptTokens = reused.tokens
        inheritedTarget = reused.universal
        inheritedDraft = reused.inklingDSparkDraftChunks
      } else {
        carrier = Inkling2RollbackCarrier(configuration: target.args, rollbackSlack: rollbackSlack)
        draftCaches = draft.newContextCaches()
      }
    } else {
      carrier = Inkling2RollbackCarrier(configuration: target.args, rollbackSlack: rollbackSlack)
      draftCaches = draft.newContextCaches()
    }

    let targetPlan = NativeUniversalPromptCheckpoints.Plan.inspect(carrier.caches)
    let policy = NativePromptCheckpointPolicy(maxCheckpoints: maxCheckpoints, structuralPin: structuralPin)
    let targetRecorder: NativeUniversalCheckpointRecorder? = if reuse != nil, let targetPlan, let fixedSchedule {
      NativeUniversalCheckpointRecorder(
        plan: targetPlan, schedule: fixedSchedule, step: stepSize, policy: policy, inherited: inheritedTarget)
    } else { nil }
    let wantedPositions: Set<Int> = if let fixedSchedule {
      Set(policy.wantedPositions(schedule: fixedSchedule, step: stepSize))
    } else { [] }
    var capturedDraftChunks: [NativeInkling2DSparkKept.DraftCheckpoint] = []

    func selectFirstToken(from logits: MLXArray, greedyHint: Int?) -> Int {
      if let activeSampling = effectiveSampling {
        if let seededSampler, constraint == nil {
          return seededSampler.sample(logits: logits.reshaped([1, -1])).reshaped([-1])[0].item(Int.self)
        }
        let row = logits.reshaped([-1]).asType(.float32).asArray(Float.self)
        let plain = activeSampling.distribution(row)
        let dist = constraint.map { NativeDSparkVerifier.masked(plain, $0) } ?? plain
        let rand = NativeDSparkRandom(seed: activeSampling.seed ?? activeSampling.unseededKey)
        return rand.sample(dist, position: promptTokens.count, draw: 1)
      }
      if let constraint {
        let row = logits.reshaped([-1]).asType(.float32).asArray(Float.self)
        return row.indices.filter { constraint.allows($0) }.max { row[$0] < row[$1] }
          ?? greedyHint
          ?? row.indices.max { row[$0] < row[$1] }
          ?? 0
      }
      if let greedyHint { return greedyHint }
      let arg = argMax(logits.reshaped([-1]), axis: -1)
      eval(arg)
      return Int(arg.item(Int32.self))
    }

    let greedyFirstToken: Int
    let firstToken: Int
    var fRnn: MLXArray
    var boundaryRow: NativePromptBoundaryRow? = nil

    if let replay = exactReplayState {
      greedyFirstToken = replay.greedyFirstToken
      firstToken = selectFirstToken(from: replay.boundary.logits, greedyHint: replay.greedyFirstToken)
      fRnn = replay.fRnn
      boundaryRow = replay.boundary
      targetRecorder?.promptEnded(cache: carrier.caches)
    } else {
      let suffixTokens = cachedPromptTokens > 0 ? Array(promptTokens[cachedPromptTokens...]) : promptTokens
      let chunksToRun: [Int]
      if let fixedSchedule, cachedPromptTokens > 0, let rem = fixedSchedule.remaining(after: cachedPromptTokens) {
        chunksToRun = rem
      } else if let fixedSchedule {
        chunksToRun = fixedSchedule.chunks
      } else {
        chunksToRun = [suffixTokens.count]
      }
      var lastFRnn: MLXArray? = nil
      let suffixArr = MLXArray(suffixTokens.map(Int32.init)).reshaped([1, suffixTokens.count])
      let (lastLogits, sampledGreedyFirst) = try target.prefillScheduledLastTokenLogits(
        suffixArr,
        cache: carrier.caches,
        chunks: chunksToRun,
        startingAt: cachedPromptTokens,
        tapVisits: tapVisits
      ) { absEnd, chunkLen, chunkTaps in
        lastFRnn = try draft.commitAcceptedTaps(chunkTaps, keptCount: chunkLen, contextCaches: draftCaches)
        if absEnd < promptTokens.count, wantedPositions.contains(absEnd) {
          targetRecorder?.chunkEnded(at: absEnd, cache: carrier.caches)
          if !capturedDraftChunks.contains(where: { $0.position == absEnd }),
            !inheritedDraft.contains(where: { $0.position == absEnd }),
            let draftSnap = Inkling2DFlareRing.capture(draftCaches, position: absEnd)
          {
            capturedDraftChunks.append(draftSnap)
          }
        }
      }
      guard let computedFRnn = lastFRnn else {
        throw CoreFailure(code: "provider_failure", message: "Inkling-2 DSpark prefill produced no Markov context vector.")
      }
      greedyFirstToken = sampledGreedyFirst
      firstToken = selectFirstToken(from: lastLogits, greedyHint: sampledGreedyFirst)
      fRnn = computedFRnn
      eval(fRnn)
      if let fixedSchedule {
        boundaryRow = NativePromptBoundaryRow(lastLogits, schedule: fixedSchedule)
      }
      targetRecorder?.promptEnded(cache: carrier.caches)
    }

    // Advance active grammar / thinking-budget constraint over the committed first token.
    constraint?.advance(firstToken)

    // Pre-decode prompt-end snapshot of target + draft state BEFORE decode mutates any ring/conv buffer.
    let preDecodeDraftEnd: NativeInkling2DSparkKept.DraftCheckpoint? = reuse != nil
      ? Inkling2DFlareRing.capture(draftCaches, position: promptTokens.count) : nil
    let preDecodeFRnn: MLXArray? = reuse != nil ? ExactLeafSnapshot.independentContiguous(fRnn) : nil
    if let preDecodeFRnn { eval(preDecodeFRnn) }

    func stageContinuationIfEligible() {
      guard let reuse, let admission, let boundaryRow, let preDecodeDraftEnd, let preDecodeFRnn,
        let targetBundle = targetRecorder?.checkpoints else { return }
      var draftByPos: [Int: NativeInkling2DSparkKept.DraftCheckpoint] = [:]
      for item in inheritedDraft where item.position < promptTokens.count { draftByPos[item.position] = item }
      for item in capturedDraftChunks where item.position < promptTokens.count { draftByPos[item.position] = item }
      let targetPositions = Set(targetBundle.chunks.map(\.position))
      let alignedDraftChunks = draftByPos.values
        .filter { targetPositions.contains($0.position) }
        .sorted { $0.position < $1.position }
      let alignedPositions = Set(alignedDraftChunks.map(\.position))
      let alignedTargetBundle = NativeUniversalPromptCheckpoints(
        plan: targetBundle.plan,
        chunks: targetBundle.chunks.filter { alignedPositions.contains($0.position) },
        end: targetBundle.end,
        structuralPin: targetBundle.structuralPin)
      let keptDSpark = NativeInkling2DSparkKept(
        draftCaches: draftCaches,
        draftChunks: alignedDraftChunks,
        draftEnd: preDecodeDraftEnd,
        fRnn: preDecodeFRnn,
        firstToken: greedyFirstToken)
      if alignedTargetBundle.rewindToEnd(carrier.caches), Inkling2DFlareRing.restore(draftCaches, to: preDecodeDraftEnd) {
        _ = reuse.stage(
          admission: admission,
          key: reuseKey,
          partition: partition,
          prompt: promptTokens,
          cache: carrier.caches,
          boundary: boundaryRow,
          universal: alignedTargetBundle,
          inklingDSpark: keptDSpark)
      }
    }

    var generated: [Int] = [firstToken]
    let firstEOS = eosTokenIDs.contains(firstToken)
    let keepGoingAfterFirst = firstEOS ? false : await onProgress(generated)
    if firstEOS || !keepGoingAfterFirst || generated.count >= maxNewTokens {
      eval(fRnn)
      let finalTargetOffset = carrier.offset
      let draftOffset = draftCaches.first?.offset ?? 0
      if !Task.isCancelled { stageContinuationIfEligible() }
      return Inkling2DSparkGenerationResult(
        tokens: generated, rounds: [], totalProposed: 0, totalAccepted: 0,
        coPyroRounds: 0, coPyroAccepted: 0, finalAdaptiveWidths: [:],
        finalTargetOffset: finalTargetOffset, finalDraftContextLength: draftOffset,
        cachedPromptTokens: cachedPromptTokens)
    }

    var anchor = firstToken
    var adaptive = Inkling2AdaptiveWidthController()
    let useCoPyro = enableCoPyro && !hasStochasticOrConstrained
    var coPyro = Inkling2CoPyroMatcher(
      minMatchLength: coPyroMinMatchLength,
      maxCopyCandidates: min(coPyroMaxCandidates, rollbackSlack))
    if useCoPyro {
      coPyro.append(promptTokens)
    }
    let samplingRandom: NativeDSparkRandom? = effectiveSampling.map {
      NativeDSparkRandom(seed: $0.seed ?? $0.unseededKey)
    }

    var receipts: [Inkling2DSparkRoundReceipt] = []
    var totalProposed = 0
    var totalAccepted = 0
    var coPyroRounds = 0
    var coPyroAccepted = 0

    while generated.count < maxNewTokens {
      try Task.checkCancellation()
      let remaining = maxNewTokens - generated.count
      let roundStart = Date.timeIntervalSinceReferenceDate
      let maxDraftAllowed = min(remaining - 1, rollbackSlack)
      let roundPosition = promptTokens.count + generated.count

      let selectedWidth: Inkling2VerifyWidth = fixedWidth
        ?? adaptive.nextWidth(maxDraftTokens: min(maxDraftAllowed, draft.config.draftSteps))

      var proposed: [Int] = []
      var proposedProbs: [[Double]] = []
      var proposedGPU: MLXArray? = nil
      var usedCoPyro = false
      let anchorArr = MLXArray([Int32(anchor)])

      if maxDraftAllowed > 0 {
        if useCoPyro, fixedWidth == nil,
          let copy = coPyro.propose(anchor: anchor, limit: min(maxDraftAllowed, coPyroMaxCandidates))
        {
          proposed = copy.tokens
          usedCoPyro = true
        } else if selectedWidth.draftCount > 0 {
          let steps = min(selectedWidth.draftCount, maxDraftAllowed, draft.config.draftSteps)
          if steps > 0 {
            let anchorEmbed = target.embedTextTokens(anchorArr.reshaped([1, 1]))
            let hMask = draft.draftBlockHidden(anchorEmbedding: anchorEmbed, contextCaches: draftCaches, draftSteps: steps)
            if let activeSampling = effectiveSampling, let rand = samplingRandom {
              let drafted = draft.markovHead.proposeFoldedSampled(
                hMask: hMask, fRnn: fRnn, anchorToken: anchor, targetLMHead: target.lmHead,
                count: steps, sampling: activeSampling, random: rand,
                position: roundPosition, grammar: constraint)
              proposed = drafted.tokens
              proposedProbs = drafted.probabilities
            } else if let constraint {
              proposed = draft.markovHead.proposeFoldedConstrainedGreedy(
                hMask: hMask, fRnn: fRnn, anchorToken: anchor, targetLMHead: target.lmHead,
                count: steps, grammar: constraint)
            } else {
              proposedGPU = draft.markovHead.proposeFoldedTokensGPU(
                hMask: hMask, fRnn: fRnn, anchorToken: anchor, targetLMHead: target.lmHead, count: steps)
            }
          }
        }
      }

      let M: Int
      let blockArr: MLXArray
      if let pGPU = proposedGPU {
        M = 1 + pGPU.dim(0)
        blockArr = concatenated([anchorArr, pGPU], axis: 0).reshaped([1, M])
      } else {
        let blockTokens = [anchor] + proposed
        M = blockTokens.count
        blockArr = MLXArray(blockTokens.map(Int32.init)).reshaped([1, M])
      }
      try carrier.beginVerify(blockLength: M)

      let accepted: Int
      let bonusToken: Int
      let blockTaps: [MLXArray]

      if hasStochasticOrConstrained {
        let (logitsArr, _, verifyTaps) = target.forwardForVerify(
          blockArr, cache: carrier.caches, tapVisits: tapVisits)
        eval(logitsArr)
        blockTaps = verifyTaps
        if let activeSampling = effectiveSampling {
          if let seededSampler, constraint == nil {
            var acc = 0
            var nextTok = 0
            for idx in 0 ... proposed.count {
              let sampledTok = seededSampler.sample(logits: logitsArr[0, idx ..< (idx + 1), 0...])
                .reshaped([-1])[0].item(Int.self)
              if idx < proposed.count && proposed[idx] == sampledTok {
                acc += 1
              } else {
                nextTok = sampledTok
                break
              }
            }
            accepted = acc
            bonusToken = nextTok
          } else {
            let vUnpad = logitsArr.dim(-1)
            let flat = logitsArr.reshaped([M, vUnpad]).asType(.float32).asArray(Float.self)
            var targetRows: [[Float]] = []
            targetRows.reserveCapacity(M)
            for r in 0 ..< M {
              targetRows.append(Array(flat[(r * vUnpad) ..< ((r + 1) * vUnpad)]))
            }
            let outcome = try Inkling2StochasticVerifier.verify(
              draft: proposed,
              proposal: proposedProbs,
              targetLogits: targetRows,
              sampling: activeSampling,
              position: roundPosition,
              grammar: constraint)
            accepted = outcome.accepted
            bonusToken = outcome.next
          }
        } else {
          let vUnpad = logitsArr.dim(-1)
          let flat = logitsArr.reshaped([M, vUnpad]).asType(.float32).asArray(Float.self)
          var targetRows: [[Float]] = []
          targetRows.reserveCapacity(M)
          for r in 0 ..< M {
            targetRows.append(Array(flat[(r * vUnpad) ..< ((r + 1) * vUnpad)]))
          }
          let outcome = try NativeDSparkVerifier.greedy(
            draft: proposed, targetLogits: targetRows, grammar: constraint)
          accepted = outcome.accepted
          bonusToken = outcome.next
        }
      } else {
        let (argmaxArr, verifyTaps) = target.forwardForVerifyArgmaxOnly(
          blockArr, cache: carrier.caches, tapVisits: tapVisits)
        blockTaps = verifyTaps
        if let pGPU = proposedGPU {
          // Single CPU↔GPU sync covering the entire draft transformer + 7-step Markov head + target verify!
          eval(pGPU, argmaxArr)
          proposed = pGPU.asArray(Int32.self).map(Int.init)
        } else {
          eval(argmaxArr)
        }
        let targetArgmax = argmaxArr.reshaped([-1]).asArray(UInt32.self).map(Int.init)
        var acc = 0
        while acc < proposed.count && proposed[acc] == targetArgmax[acc] {
          acc += 1
        }
        accepted = acc
        bonusToken = targetArgmax[acc]
      }
      let keptCount = accepted + 1

      let emittedThisRound = Array(proposed.prefix(accepted)) + [bonusToken]
      if useCoPyro {
        coPyro.append(anchor)
        coPyro.append(Array(proposed.prefix(accepted)))
      }
      var hitEOS = false
      for tok in emittedThisRound {
        generated.append(tok)
        if eosTokenIDs.contains(tok) {
          hitEOS = true
          break
        }
      }
      anchor = bonusToken

      let visibleSoFar = hitEOS ? Array(generated.dropLast()) : Array(generated.prefix(maxNewTokens))
      let keepGoing = await onProgress(visibleSoFar)

      try carrier.commitVerify(acceptedDrafts: accepted, blockLength: M)
      try carrier.assertConsistent()
      // Enqueue draft context commit lazily so it pipelines straight into the next round's draft
      // step without forcing an intermediate CPU<->GPU synchronization barrier.
      fRnn = try draft.commitAcceptedTaps(blockTaps, keptCount: keptCount, contextCaches: draftCaches)

      let cycleMs = (Date.timeIntervalSinceReferenceDate - roundStart) * 1000.0
      if !usedCoPyro, let w = Inkling2VerifyWidth(rawValue: M) {
        adaptive.record(width: w, emittedTokens: emittedThisRound.count, cycleMs: cycleMs)
      }
      totalProposed += proposed.count
      totalAccepted += accepted
      if usedCoPyro {
        coPyroRounds += 1
        coPyroAccepted += accepted
      }
      receipts.append(Inkling2DSparkRoundReceipt(
        width: M, proposedCount: proposed.count, acceptedCount: accepted,
        usedCoPyro: usedCoPyro, cycleMs: cycleMs))

      if hitEOS || !keepGoing {
        eval(fRnn)
        break
      }
    }

    let finalTargetOffset = carrier.offset
    let draftOffset = draftCaches.first?.offset ?? 0
    if !Task.isCancelled { stageContinuationIfEligible() }
    return Inkling2DSparkGenerationResult(
      tokens: Array(generated.prefix(maxNewTokens)),
      rounds: receipts,
      totalProposed: totalProposed,
      totalAccepted: totalAccepted,
      coPyroRounds: coPyroRounds,
      coPyroAccepted: coPyroAccepted,
      finalAdaptiveWidths: adaptive.throughputTokPerMs,
      finalTargetOffset: finalTargetOffset,
      finalDraftContextLength: draftOffset,
      cachedPromptTokens: cachedPromptTokens
    )
  }
}

// MARK: - Self-Contained Serving Bridge (Clean 2-Line Hook Point for `MLXEngine.swift`)

/// Artifact descriptor for an Inkling-2-Mini DSpark sidecar (`mtp.safetensors`) or embedded
/// `mtp.*` tensors inside an `oQ4e-mtp` checkpoint.
struct NativeInkling2DSparkArtifact: Sendable, Equatable {
  enum Source: Sendable, Equatable {
    case sidecarFile(URL)
    case embeddedShards([URL])
  }

  let source: Source
  let configuration: Inkling2DSparkConfiguration
}

/// Self-contained serving bridge exposing Inkling-2-Mini DSpark detection, loading, and greedy
/// speculative generation without coupling to `MLXEngine.swift`.
///
/// Coordinator 2-line integration hook inside `MLXEngine.swift` (after AX-B merges):
/// ```swift
/// if let inklingResult = try NativeInkling2ServingBridge.tryServeGreedyIfApplicable(
///   model: context.model, directory: selection.directory, promptTokens: promptTokens, maxTokens: maximumTokens) { ... }
/// ```
enum NativeInkling2ServingBridge {
  static let sidecarFilename = "mtp.safetensors"

  /// Header-only detection and 54-tensor schema validation of `mtp.safetensors` (or embedded
  /// `mtp.*` tensors inside `oQ4e-mtp`) in `directory`.
  static func detectArtifact(
    in directory: URL,
    targetConfiguration: InklingConfiguration
  ) throws -> NativeInkling2DSparkArtifact? {
    let sidecarURL = directory.appendingPathComponent(sidecarFilename)
    if FileManager.default.fileExists(atPath: sidecarURL.path) {
      let header = try NativeSafetensorsHeaders.read(sidecarURL)
      let shapes = Dictionary(uniqueKeysWithValues: header.tensors.map { ($0.key, $0.value.shape) })
      let cfg = try Inkling2DSparkSchema.validateAndInfer(tensorShapes: shapes, target: targetConfiguration)
      return NativeInkling2DSparkArtifact(source: .sidecarFile(sidecarURL), configuration: cfg)
    }

    // Check for embedded `mtp.*` tensors inside `oQ4e-mtp` shards.
    let index = try NativeSafetensorsHeaders.index(in: directory)
    var mtpShapes: [String: [Int]] = [:]
    var mtpFiles: Set<String> = []
    for (name, (_, tensor)) in index where name.hasPrefix("mtp.") || name.hasPrefix("model.mtp.") || name.hasPrefix("language_model.mtp.") {
      mtpShapes[name] = tensor.shape
      mtpFiles.insert(tensor.file)
    }
    guard !mtpShapes.isEmpty else { return nil }
    let cfg = try Inkling2DSparkSchema.validateAndInfer(tensorShapes: mtpShapes, target: targetConfiguration)
    let urls = mtpFiles.sorted().map { directory.appendingPathComponent($0) }
    return NativeInkling2DSparkArtifact(source: .embeddedShards(urls), configuration: cfg)
  }

  /// Loads and binds a validated `Inkling2DSparkEngine` to `target`.
  static func load(target: InklingModel, directory: URL) throws -> Inkling2DSparkEngine? {
    guard let artifact = try detectArtifact(in: directory, targetConfiguration: target.args) else {
      return nil
    }
    var rawWeights: [String: MLXArray] = [:]
    switch artifact.source {
    case .sidecarFile(let url):
      rawWeights = try loadArrays(url: url)
    case .embeddedShards(let urls):
      for url in urls {
        let loaded = try loadArrays(url: url)
        for (k, v) in loaded where k.hasPrefix("mtp.") || k.hasPrefix("model.mtp.") || k.hasPrefix("language_model.mtp.") {
          rawWeights[k] = v
        }
      }
    }
    let draftModel = Inkling2DSparkModel(artifact.configuration)
    try draftModel.loadSanitized(weights: rawWeights)
    return Inkling2DSparkEngine(target: target, draft: draftModel)
  }

  /// Returns whether `request` can be served losslessly through the greedy Inkling-2-Mini DSpark path.
  static func accepts(_ request: LocalInferenceRequest, agentFeatures: AgentFeatures? = nil) -> Bool {
    if let agentFeatures { return acceptsProductionAgent(request, features: agentFeatures) }
    guard NativeInkling2Kernels.envFlagNotZero("ORVLET_INKLING2_DSPARK") else { return false }
    guard (request.temperature ?? 0.7) == 0,
      request.enabledTools.isEmpty,
      request.responseFormat == nil,
      request.thinkingBudget == nil,
      request.rawPrompt == nil,
      request.logprobs == nil,
      request.forcedReply == nil,
      request.forcedReplyTokens == nil,
      !EngineImageInput.hasImages(request),
      !EngineImageInput.hasAudio(request),
      !request.returnProgress
    else { return false }
    return true
  }

  /// Production agent execution features supported by `NativeInkling2ServingBridge.generate(...)`.
  static let supportedAgentFeatures: AgentFeatures = [.sampled, .toolProtocol, .jsonMatcher, .thinkingBudget]

  /// The serving caller must supply its actual execution features. The existing greedy entry point
  /// cannot consume sampled or grammar-conditioned rows.
  struct AgentFeatures: OptionSet, Sendable {
    let rawValue: UInt8
    static let sampled = Self(rawValue: 1)
    static let toolProtocol = Self(rawValue: 2)
    static let jsonMatcher = Self(rawValue: 4)
    static let thinkingBudget = Self(rawValue: 8)
  }

  static func acceptsProductionAgent(_ request: LocalInferenceRequest, features: AgentFeatures) -> Bool {
    let temperature = request.temperature ?? 0.7
    guard NativeInkling2Kernels.envFlagNotZero("ORVLET_INKLING2_DSPARK"),
      NativeSpeculativeGeneration.hasSupportedSampling(request, allowResponseFormat: true, allowThinking: true),
      !EngineImageInput.hasImages(request), request.forcedReply == nil, request.forcedReplyTokens == nil,
      !request.returnProgress, temperature >= 0, Float(temperature).isFinite,
      temperature == 0 || (Float(temperature) > 0 && features.contains(.sampled)),
      !request.needsToolProtocol || features.contains(.toolProtocol),
      request.thinkingBudget.map({ $0 >= 0 && features.contains(.thinkingBudget) }) ?? true,
      request.thinkingReserve == nil, request.reasoningLoop == .off, !request.loopGuard,
      request.sampling.minP == nil, request.sampling.presencePenalty == nil,
      request.sampling.frequencyPenalty == nil, request.sampling.repetitionPenalty == nil,
      (request.sampling.topK ?? 0) >= 0, (0 < (request.sampling.topP ?? 1)),
      (request.sampling.topP ?? 1) <= 1 else { return false }
    if let format = request.responseFormat {
      guard features.contains(.jsonMatcher), (try? format.compiled()) != nil else { return false }
    }
    switch request.toolChoice {
    case .required, .named: return !request.enabledTools.isEmpty
    default: return true
    }
  }

  /// Splits raw Inkling token text (decoded with `skipSpecialTokens: false`) into `(reasoning, answer)`
  /// matching Inkling's `<|content_thinking|> ... <|end_message|> / <|content_text|>` protocol.
  private static func splitInklingReasoning(raw: String, startsInsideThinking: Bool) -> (reasoning: String, answer: String) {
    let startTag = "<|content_thinking|>"
    let endTags = ["<|content_text|>", "<|end_message|>", "<|content_model_end_sampling|>", "<|endoftext|>"]
    var s = raw
    var inThinking = startsInsideThinking
    var reasoning = ""
    var answer = ""
    while !s.isEmpty {
      if inThinking {
        var earliestRange: Range<String.Index>? = nil
        for tag in endTags {
          if let r = s.range(of: tag) {
            if earliestRange == nil || r.lowerBound < earliestRange!.lowerBound {
              earliestRange = r
            }
          }
        }
        if let r = earliestRange {
          reasoning += s[..<r.lowerBound]
          s = String(s[r.upperBound...])
          inThinking = false
        } else {
          reasoning += s
          s = ""
        }
      } else {
        if let r = s.range(of: startTag) {
          answer += s[..<r.lowerBound]
          s = String(s[r.upperBound...])
          inThinking = true
        } else {
          answer += s
          s = ""
        }
      }
    }
    // Strip any stray Inkling control markers from visible answer text.
    for tag in [startTag] + endTags + ["<|message_model|>", "<|start_message|>", "<|content_invoke_tool_json|>", "<|content_invoke_tool_text|>"] {
      answer = answer.replacingOccurrences(of: tag, with: "")
      reasoning = reasoning.replacingOccurrences(of: tag, with: "")
    }
    return (reasoning, answer)
  }

  /// Serves one OpenAI/Orvlet chat turn (greedy or Row 3356 production agent turn with `temp > 0`
  /// lossless rejection sampling, `enabledTools`, `responseFormat` JSON matcher, and active
  /// `thinkingBudget`) through a warm-loaded `Inkling2DSparkEngine`, participating atomically in
  /// `NativePromptReuse` with `Inkling2DFlareRing` preservation when `reuse != nil`.
  static func generate(
    main: ModelContainer,
    engine: Inkling2DSparkEngine,
    request: LocalInferenceRequest,
    contextLimit: Int,
    vocabulary: StructuredOutputVocabulary? = nil,
    reuse: NativePromptReuse? = nil,
    reuseKey: String = "",
    prefillChunkSize: Int = 512,
    maxCheckpoints: Int = NativePromptCheckpointPolicy.defaultMaxCheckpoints,
    onReasoning: (@Sendable (String) async -> Void)? = nil,
    onSnapshot: @escaping @Sendable (String) async -> Void
  ) async throws -> LocalChatCompletion {
    let completion: LocalChatCompletion = try await main.perform { (context: ModelContext) async throws -> LocalChatCompletion in
      let started = ContinuousClock.now
      let (input, tools) = try await NativeChatInput.prepare(context: context, request: request)
      guard input.image == nil, input.video == nil, input.audio == nil else {
        throw CoreFailure(code: "unavailable_capability", message: "Inkling-2 DSpark serves text-only turns.")
      }
      let promptTokens = input.text.tokens.asArray(Int.self)
      let maximumTokens = try LocalAPIRequest.outputTokens(
        requested: request.maxTokens, promptTokens: promptTokens.count, contextTokens: contextLimit)
      var eosIDs = context.configuration.eosTokenIds
      if let eos = context.tokenizer.eosTokenId { eosIDs.insert(eos) }
      if let endSamp = DedicatedMarkerCounter.dedicatedID(Inkling2Chat.endSampling, tokenizer: context.tokenizer) {
        eosIDs.insert(endSamp)
      }
      if let endText = DedicatedMarkerCounter.dedicatedID(Inkling2Chat.endOfText, tokenizer: context.tokenizer) {
        eosIDs.insert(endText)
      }
      // Never treat `<|end_message|>` as an EOS terminator; it closes thinking/text/tool frames.
      if let endMsg = DedicatedMarkerCounter.dedicatedID(Inkling2Chat.endMessage, tokenizer: context.tokenizer) {
        eosIDs.remove(endMsg)
      }

      let temperature = Float(request.temperature ?? 0.7)
      var sampling: NativeDSparkSampling? = temperature > 0
        ? NativeDSparkSampling(
            temperature: temperature,
            topK: request.sampling.topK ?? 0,
            topP: Float(request.sampling.topP ?? 1),
            seed: request.sampling.seed.map { UInt64(truncatingIfNeeded: $0) })
        : nil
      sampling?.unseededKey = UInt64.random(in: 0 ... UInt64.max)

      let splitReasoning = (request.thinking == true) || (request.thinkingBudget != nil)
      let reasoningConfig = context.configuration.reasoningConfig
      let startDelimiter = reasoningConfig?.startDelimiter ?? Inkling2Chat.contentThinking
      let endDelimiter = reasoningConfig?.endDelimiter ?? Inkling2Chat.endMessage
      let startTokens: [Int] = DedicatedMarkerCounter.dedicatedID(startDelimiter, tokenizer: context.tokenizer).map { [$0] }
        ?? context.tokenizer.encode(text: startDelimiter, addSpecialTokens: false)
      let forcedCloseTokens: [Int] = {
        if let transition = reasoningConfig?.budgetTransition {
          let forcedText = transition.beforeEndDelimiter + endDelimiter + transition.afterEndDelimiter
          let encoded = context.tokenizer.encode(text: forcedText, addSpecialTokens: false)
          if !encoded.isEmpty { return encoded }
        }
        if let dedicatedEnd = DedicatedMarkerCounter.dedicatedID(endDelimiter, tokenizer: context.tokenizer) {
          return [dedicatedEnd]
        }
        return context.tokenizer.encode(text: endDelimiter, addSpecialTokens: false)
      }()
      let implicitEnds = reasoningConfig?.implicitEndDelimiters ?? [
        Inkling2Chat.contentText,
        Inkling2Chat.contentInvokeToolJSON,
        Inkling2Chat.contentInvokeToolText,
        Inkling2Chat.endSampling,
      ]
      let endTokenSequences: [[Int]] = ([endDelimiter] + implicitEnds).compactMap { marker in
        if let id = DedicatedMarkerCounter.dedicatedID(marker, tokenizer: context.tokenizer) { return [id] }
        let enc = context.tokenizer.encode(text: marker, addSpecialTokens: false)
        return enc.isEmpty ? nil : enc
      }

      let promptTail = splitReasoning
        ? context.tokenizer.decode(tokenIds: Array(promptTokens.suffix(16)), skipSpecialTokens: false)
        : ""
      let startsInsideThinking = splitReasoning && (
        ReasoningControlProcessor.endsInside(promptTokens, start: startTokens, ends: endTokenSequences)
        || (promptTail.contains(startDelimiter) && !promptTail.hasSuffix(Inkling2Chat.contentText))
      )

      let structuredGrammar = try NativeDSparkStructuredGrammar.make(
        request: request, vocabulary: vocabulary, tokenizer: context.tokenizer)

      let needsConstraint = (structuredGrammar != nil) || (request.thinkingBudget != nil)
      let budgetController: Inkling2ThinkingBudgetController? = if needsConstraint && (request.thinkingBudget != nil || splitReasoning) {
        Inkling2ThinkingBudgetController(
          budget: request.thinkingBudget,
          startTokens: startTokens,
          endTokenSequences: endTokenSequences,
          forcedCloseTokens: forcedCloseTokens,
          startsInsideThinking: startsInsideThinking)
      } else { nil }

      var leadingFrameIDs: Set<Int> = []
      var closingFrameIDs: Set<Int> = []
      var specialControlIDs = eosIDs
      for marker in [Inkling2Chat.messageModel, Inkling2Chat.contentText] {
        if let id = DedicatedMarkerCounter.dedicatedID(marker, tokenizer: context.tokenizer) {
          leadingFrameIDs.insert(id)
          specialControlIDs.insert(id)
        }
      }
      for marker in [Inkling2Chat.endMessage, Inkling2Chat.endSampling, Inkling2Chat.endOfText] {
        if let id = DedicatedMarkerCounter.dedicatedID(marker, tokenizer: context.tokenizer) {
          closingFrameIDs.insert(id)
          specialControlIDs.insert(id)
        }
      }
      for marker in [Inkling2Chat.contentThinking, Inkling2Chat.contentInvokeToolJSON, Inkling2Chat.contentInvokeToolText] {
        if let id = DedicatedMarkerCounter.dedicatedID(marker, tokenizer: context.tokenizer) {
          specialControlIDs.insert(id)
        }
      }

      let constraint: Inkling2AgentConstraint? = if needsConstraint {
        Inkling2AgentConstraint(
          budgetController: budgetController,
          structuredGrammar: structuredGrammar,
          eosTokenIDs: eosIDs,
          leadingFrameTokenIDs: leadingFrameIDs,
          closingFrameTokenIDs: closingFrameIDs,
          specialControlTokenIDs: specialControlIDs,
          allowThinking: splitReasoning,
          thinkingStartTokenID: startTokens.count == 1 ? startTokens[0] : nil)
      } else { nil }

      let seededSampler: (any LogitSampler)? = if let activeSampling = sampling,
        let seed = activeSampling.seed, constraint == nil
      {
        GenerateParameters(
          temperature: activeSampling.temperature,
          topP: activeSampling.topP,
          topK: activeSampling.topK,
          seed: seed).sampler()
      } else { nil }

      let needsToolProtocol = request.needsToolProtocol
      let allowedToolNames: Set<String>? = needsToolProtocol
        ? (Inkling2StreamParser.allowedNames(from: tools) ?? Set(request.enabledTools.map(\.name)))
        : nil
      let dedicatedToolJSONID = needsToolProtocol
        ? DedicatedMarkerCounter.dedicatedID(Inkling2Chat.contentInvokeToolJSON, tokenizer: context.tokenizer)
        : nil
      let dedicatedToolTextID = needsToolProtocol
        ? DedicatedMarkerCounter.dedicatedID(Inkling2Chat.contentInvokeToolText, tokenizer: context.tokenizer)
        : nil

      var toolDetokenizer = NaiveStreamingDetokenizer(tokenizer: context.tokenizer)
      var toolParser = Inkling2StreamParser(
        allowedToolNames: allowedToolNames,
        trackThinkingTags: splitReasoning)
      var parsedRawToolText = ""
      var parsedToolCalls: [LocalToolCall] = []
      var rejectedToolCall = false
      var sampledToolOpeners = 0
      var dispatchedToolCalls = 0
      var parsedToolTokenCount = 0

      if needsToolProtocol && startsInsideThinking {
        for event in toolParser.append(Inkling2Chat.contentThinking) {
          if case .text(let chunk) = event { parsedRawToolText += chunk }
        }
      }

      func consumeToolEvents(_ events: [Inkling2StreamParser.Event]) {
        for event in events {
          switch event {
          case .text(let chunk):
            parsedRawToolText += chunk
          case .toolCall(let id, let name, let arguments):
            if dedicatedToolJSONID != nil || dedicatedToolTextID != nil {
              guard sampledToolOpeners > dispatchedToolCalls else { continue }
            }
            dispatchedToolCalls += 1
            parsedToolCalls.append(LocalToolCall(id: id, name: name, arguments: arguments))
          case .rejected:
            if dedicatedToolJSONID != nil || dedicatedToolTextID != nil {
              guard sampledToolOpeners > dispatchedToolCalls else { continue }
            }
            dispatchedToolCalls += 1
            rejectedToolCall = true
          }
        }
      }

      func pumpToolTokens(_ tokens: [Int]) {
        guard needsToolProtocol, tokens.count > parsedToolTokenCount else { return }
        for tok in tokens[parsedToolTokenCount...] {
          if tok == dedicatedToolJSONID || tok == dedicatedToolTextID {
            sampledToolOpeners += 1
          }
          toolDetokenizer.append(token: tok)
          if let chunk = toolDetokenizer.next() {
            consumeToolEvents(toolParser.append(chunk))
          }
        }
        parsedToolTokenCount = tokens.count
      }

      let coPyroEnabled = request.copyProposalInjection ?? true
      let stopSeqs = request.stop.filter { !$0.isEmpty }
      var matchedStop: String? = nil
      var lastEmittedAnswer = ""
      var lastEmittedReasoning = ""
      let structuralPin = NativePromptStructuralBoundary.detect(
        promptTokens: promptTokens, request: request, tokenizer: context.tokenizer, step: max(1, prefillChunkSize))
      let result = try await engine.generateStreaming(
        promptTokens: promptTokens,
        maxNewTokens: maximumTokens,
        enableCoPyro: coPyroEnabled,
        prefillChunkSize: max(1, prefillChunkSize),
        eosTokenIDs: eosIDs,
        sampling: sampling,
        seededSampler: seededSampler,
        constraint: constraint,
        reuse: reuse,
        reuseKey: reuseKey,
        partition: request.cachePartition,
        structuralPin: structuralPin,
        maxCheckpoints: maxCheckpoints
      ) { visibleSoFar in
        var reasoningSoFar: String
        var answerSoFar: String
        if needsToolProtocol {
          pumpToolTokens(visibleSoFar)
          if splitReasoning {
            (reasoningSoFar, answerSoFar) = splitInklingReasoning(raw: parsedRawToolText, startsInsideThinking: false)
          } else {
            reasoningSoFar = ""
            answerSoFar = Inkling2Chat.stripControlMarkers(parsedRawToolText, stripThinkingSpans: true)
          }
        } else {
          let rawDecoded = context.tokenizer.decode(tokenIds: visibleSoFar, skipSpecialTokens: false)
          if splitReasoning {
            (reasoningSoFar, answerSoFar) = splitInklingReasoning(raw: rawDecoded, startsInsideThinking: startsInsideThinking)
          } else {
            reasoningSoFar = ""
            answerSoFar = Inkling2Chat.stripControlMarkers(rawDecoded, stripThinkingSpans: true)
          }
        }
        var stopped = false
        for seq in stopSeqs {
          if let range = answerSoFar.range(of: seq) {
            answerSoFar = String(answerSoFar[..<range.lowerBound])
            matchedStop = seq
            stopped = true
            break
          }
        }
        if splitReasoning, !reasoningSoFar.isEmpty, reasoningSoFar != lastEmittedReasoning {
          lastEmittedReasoning = reasoningSoFar
          await onReasoning?(reasoningSoFar)
        }
        if answerSoFar != lastEmittedAnswer {
          lastEmittedAnswer = answerSoFar
          await onSnapshot(answerSoFar)
        }
        return !stopped
      }
      let hitEOS = result.tokens.last.map { eosIDs.contains($0) } ?? false
      let visibleTokens = hitEOS ? Array(result.tokens.dropLast()) : result.tokens
      let rawFinal = context.tokenizer.decode(tokenIds: visibleTokens, skipSpecialTokens: false)

      var finalReasoning: String
      var text: String
      if needsToolProtocol {
        pumpToolTokens(visibleTokens)
        consumeToolEvents(toolParser.finish())
        if !request.parallelTools && parsedToolCalls.count > 1 {
          parsedToolCalls = Array(parsedToolCalls.prefix(1))
        }
        if splitReasoning {
          (finalReasoning, text) = splitInklingReasoning(raw: parsedRawToolText, startsInsideThinking: false)
        } else {
          finalReasoning = ""
          text = Inkling2Chat.stripControlMarkers(parsedRawToolText, stripThinkingSpans: true)
        }
      } else if splitReasoning {
        (finalReasoning, text) = splitInklingReasoning(raw: rawFinal, startsInsideThinking: startsInsideThinking)
      } else {
        finalReasoning = ""
        text = Inkling2Chat.stripControlMarkers(rawFinal, stripThinkingSpans: true)
      }

      let reachedLengthLimit = !hitEOS && matchedStop == nil && result.tokens.count >= maximumTokens
      var finishReason: String
      if needsToolProtocol {
        finishReason = NativeAPIGeneration.classifyNativeToolTurnFinishReason(
          toolsDeclared: true,
          parsedCalls: parsedToolCalls,
          rawOutput: rawFinal,
          rejectedByParser: rejectedToolCall,
          reachedLengthLimit: reachedLengthLimit
        ).rawValue
      } else {
        finishReason = (hitEOS || matchedStop != nil) ? "stop" : (reachedLengthLimit ? "length" : "stop")
      }

      if parsedToolCalls.isEmpty {
        if let seq = matchedStop, let range = text.range(of: seq) {
          text = String(text[..<range.lowerBound])
        } else {
          for seq in stopSeqs {
            if let range = text.range(of: seq) {
              text = String(text[..<range.lowerBound])
              if finishReason != "invalid_tool_call" { finishReason = "stop" }
              matchedStop = seq
              break
            }
          }
        }
      }
      if splitReasoning, !finalReasoning.isEmpty, finalReasoning != lastEmittedReasoning {
        await onReasoning?(finalReasoning)
      }
      if text != lastEmittedAnswer {
        await onSnapshot(text)
      }
      let elapsed = started.duration(to: ContinuousClock.now).components
      let totalMs = Int(elapsed.seconds * 1000 + elapsed.attoseconds / 1_000_000_000_000_000)
      try? FileHandle.standardError.write(contentsOf: Data(("[orvlet-engine] request: \(promptTokens.count) prompt tokens"
        + " (\(result.cachedPromptTokens) reused), \(request.enabledTools.count) tools, inkling2-dspark accepted \(result.totalAccepted) of \(result.totalProposed),"
        + " \(result.tokens.count) output tokens in \(totalMs) ms\n").utf8))
      var built = LocalChatCompletion(
        text: text,
        promptTokens: promptTokens.count,
        outputTokens: result.tokens.count,
        finishReason: finishReason,
        toolCalls: parsedToolCalls,
        stopSequence: parsedToolCalls.isEmpty ? matchedStop : nil,
        cachedPromptTokens: result.cachedPromptTokens)
      if splitReasoning {
        if !finalReasoning.isEmpty {
          built.reasoning = finalReasoning
        }
        if let budgetController {
          built.reasoningTokens = budgetController.modelThinkingTokens
        } else {
          built.reasoningTokens = finalReasoning.isEmpty
            ? 0
            : context.tokenizer.encode(text: finalReasoning, addSpecialTokens: false).count
        }
        if budgetController?.closedByBudget == true {
          built.thinkingClosedBy = "thinking_budget"
        }
      }
      built.draftUsage = LocalDraftUsage(
        modelID: "inkling2-dspark",
        acceptedTokens: result.totalAccepted,
        rejectedTokens: max(0, result.totalProposed - result.totalAccepted))
      return built
    }
    return completion
  }

  /// Self-contained one-shot greedy dispatch hook for `MLXEngine.swift`.
  static func tryServeGreedyIfApplicable(
    model: any LanguageModel,
    directory: URL,
    promptTokens: [Int],
    maxTokens: Int,
    enableCoPyro: Bool = true
  ) throws -> Inkling2DSparkGenerationResult? {
    guard let inkling = (model as? InklingModel) ?? (model as? Inkling2VLM)?.language,
      let engine = try load(target: inkling, directory: directory)
    else { return nil }
    return try engine.generateGreedy(
      promptTokens: promptTokens, maxNewTokens: maxTokens, enableCoPyro: enableCoPyro)
  }
}

// MARK: - Degenerate-Lane Semantic Witness (State Tensor + Token Parity)

/// Verifies degenerate speculative lanes (zero acceptance, partial acceptance, full acceptance,
/// and post-wrap rollback) on non-sentinel inputs against serial decode by comparing BOTH emitted
/// token sequences AND internal target KV + short-convolution state tensor contents, never merely
/// shapes or offset counters (`specs/orvlet-engine-dspark-speculation-row1583.md`).
enum NativeSpeculativeSemanticWitness {
  struct Report: Equatable, Sendable {
    let passed: Bool
    let tokensMatched: Bool
    let offsetsMatched: Bool
    let maxKVStateDiff: Float
    let maxConvStateDiff: Float
    let checkedKVLayers: Int
    let checkedConvStreams: Int
    let failureReasons: [String]
  }

  /// Compares two Inkling-2 target cache arrays (`serialCaches` vs `speculativeCaches`) and their
  /// emitted token sequences tensor-by-tensor across every SWA/full KV cache and every `sconv4`
  /// stream.
  static func verifyInklingCaches(
    serialTokens: [Int],
    speculativeTokens: [Int],
    serialCaches: [KVCache],
    speculativeCaches: [KVCache],
    tolerance: Float = 1e-4
  ) -> Report {
    var failures: [String] = []
    let tokensMatch = serialTokens == speculativeTokens
    if !tokensMatch {
      failures.append("emitted tokens diverged (serial=\(serialTokens.count), speculative=\(speculativeTokens.count))")
    }
    guard serialCaches.count == speculativeCaches.count else {
      failures.append("cache layer count mismatch (\(serialCaches.count) vs \(speculativeCaches.count))")
      return Report(
        passed: false, tokensMatched: tokensMatch, offsetsMatched: false,
        maxKVStateDiff: .infinity, maxConvStateDiff: .infinity,
        checkedKVLayers: 0, checkedConvStreams: 0, failureReasons: failures)
    }

    var offsetsMatch = true
    var maxKVDiff: Float = 0
    var maxConvDiff: Float = 0
    var kvCount = 0
    var convCount = 0

    for idx in 0 ..< serialCaches.count {
      guard let sList = serialCaches[idx] as? CacheList,
        let pList = speculativeCaches[idx] as? CacheList
      else {
        failures.append("layer \(idx) missing CacheList(kv, conv)")
        offsetsMatch = false
        continue
      }
      let sKV = sList[0]
      let pKV = pList[0]
      if sKV.offset != pKV.offset {
        offsetsMatch = false
        failures.append("layer \(idx) KV offset mismatch (\(sKV.offset) vs \(pKV.offset))")
      }
      let sState = sKV.state
      let pState = pKV.state
      if sState.count == pState.count {
        for (kIdx, (sa, pa)) in zip(sState, pState).enumerated() {
          // Compare the active trailing window when sliding caches retain extra rollback slack.
          let len = min(sa.dim(2), pa.dim(2))
          guard len > 0 else { continue }
          let sTail = sa[.ellipsis, (sa.dim(2) - len)..., 0...].asType(.float32)
          let pTail = pa[.ellipsis, (pa.dim(2) - len)..., 0...].asType(.float32)
          let diff = MLX.abs(sTail - pTail).max().item(Float.self)
          maxKVDiff = max(maxKVDiff, diff)
          if !diff.isFinite || diff > tolerance {
            failures.append("layer \(idx) KV tensor \(kIdx) diff \(diff) > \(tolerance)")
          }
        }
        kvCount += 1
      } else {
        failures.append("layer \(idx) KV tensor count mismatch (\(sState.count) vs \(pState.count))")
      }

      if let sConv = sList[1] as? Inkling2ConvStreamCache,
        let pConv = pList[1] as? Inkling2ConvStreamCache
      {
        for stream in 0 ..< Inkling2ConvStreamCache.streamCount {
          switch (sConv[stream], pConv[stream]) {
          case (nil, nil):
            continue
          case let (sa?, pa?):
            guard sa.shape == pa.shape else {
              failures.append("layer \(idx) conv stream \(stream) shape mismatch (\(sa.shape) vs \(pa.shape))")
              continue
            }
            let diff = MLX.abs(sa.asType(.float32) - pa.asType(.float32)).max().item(Float.self)
            maxConvDiff = max(maxConvDiff, diff)
            if !diff.isFinite || diff > tolerance {
              failures.append("layer \(idx) conv stream \(stream) diff \(diff) > \(tolerance)")
            }
            convCount += 1
          default:
            failures.append("layer \(idx) conv stream \(stream) nil mismatch")
          }
        }
      }
    }

    return Report(
      passed: failures.isEmpty,
      tokensMatched: tokensMatch,
      offsetsMatched: offsetsMatch,
      maxKVStateDiff: maxKVDiff,
      maxConvStateDiff: maxConvDiff,
      checkedKVLayers: kvCount,
      checkedConvStreams: convCount,
      failureReasons: failures)
  }
}

/// Rollback-exact thinking-budget and thinking-span controller for speculative Inkling-2 DSpark
/// decoding (Row 3356). Counts model-origin thinking tokens and forces `forcedCloseTokens` once
/// `modelThinkingTokens >= budget` (or immediately when `budget == 0` while inside thinking),
/// maintaining a state stack so speculative draft proposals never pollute committed counters.
final class Inkling2ThinkingBudgetController: NativeDSparkGrammar {
  private struct State: Equatable {
    var insideThinking: Bool
    var thinkingFinished: Bool
    var modelThinkingTokens: Int
    var forcingIndex: Int?
    var closedByBudget: Bool
    var pending: [Int]
  }

  let budget: Int?
  let startTokens: [Int]
  let endTokenSequences: [[Int]]
  let forcedCloseTokens: [Int]
  private var state: State
  private var history: [State] = []

  init(
    budget: Int?,
    startTokens: [Int],
    endTokenSequences: [[Int]],
    forcedCloseTokens: [Int],
    startsInsideThinking: Bool
  ) {
    self.budget = budget
    self.startTokens = startTokens
    self.endTokenSequences = endTokenSequences.filter { !$0.isEmpty }
    self.forcedCloseTokens = forcedCloseTokens
    var initial = State(
      insideThinking: startsInsideThinking,
      thinkingFinished: false,
      modelThinkingTokens: 0,
      forcingIndex: nil,
      closedByBudget: false,
      pending: [])
    if initial.insideThinking, let b = budget, b <= 0 {
      initial.closedByBudget = true
      if !forcedCloseTokens.isEmpty {
        initial.forcingIndex = 0
      } else {
        initial.insideThinking = false
        initial.thinkingFinished = true
      }
    }
    self.state = initial
  }

  var isInsideThinking: Bool { state.insideThinking }
  var isForcingClose: Bool { state.forcingIndex != nil }
  var hasFinishedThinking: Bool { state.thinkingFinished }
  var modelThinkingTokens: Int { state.modelThinkingTokens }
  var closedByBudget: Bool { state.closedByBudget }

  func allows(_ token: Int) -> Bool {
    if let idx = state.forcingIndex, idx < forcedCloseTokens.count {
      return token == forcedCloseTokens[idx]
    }
    return true
  }

  func advance(_ token: Int) {
    if history.count < NativeDSparkStructuredGrammar.maximumHistory {
      history.append(state)
    }
    if let idx = state.forcingIndex {
      if idx + 1 >= forcedCloseTokens.count {
        state.forcingIndex = nil
        state.insideThinking = false
        state.thinkingFinished = true
        state.pending.removeAll()
      } else {
        state.forcingIndex = idx + 1
      }
      return
    }
    if !state.insideThinking {
      guard !state.thinkingFinished, !startTokens.isEmpty else { return }
      state.pending.append(token)
      if state.pending == startTokens {
        state.pending.removeAll()
        state.insideThinking = true
        if let b = budget, b <= 0 {
          state.closedByBudget = true
          if !forcedCloseTokens.isEmpty {
            state.forcingIndex = 0
          } else {
            state.insideThinking = false
            state.thinkingFinished = true
          }
        }
      } else {
        state.pending = Self.longestProperPrefixSuffix(state.pending, of: [startTokens])
      }
      return
    }
    if state.modelThinkingTokens == 0 && state.pending.isEmpty && startTokens.count == 1 && token == startTokens[0] {
      return
    }
    state.pending.append(token)
    if endTokenSequences.contains(state.pending) {
      let extraPrefix = max(0, state.pending.count - 1)
      state.modelThinkingTokens = max(0, state.modelThinkingTokens - extraPrefix)
      state.pending.removeAll()
      state.insideThinking = false
      state.thinkingFinished = true
      return
    }
    state.pending = Self.longestProperPrefixSuffix(state.pending, of: endTokenSequences)
    state.modelThinkingTokens += 1
    if let b = budget, state.modelThinkingTokens >= b {
      state.closedByBudget = true
      if !forcedCloseTokens.isEmpty {
        state.forcingIndex = 0
      } else {
        state.insideThinking = false
        state.thinkingFinished = true
      }
    }
  }

  func rollback(_ count: Int) {
    for _ in 0 ..< max(0, count) {
      guard let prev = history.popLast() else { return }
      state = prev
    }
  }

  private static func longestProperPrefixSuffix(_ tokens: [Int], of sequences: [[Int]]) -> [Int] {
    let maximum = min(tokens.count, (sequences.map(\.count).max() ?? 1) - 1)
    guard maximum > 0 else { return [] }
    for length in stride(from: maximum, through: 1, by: -1) {
      let suffix = Array(tokens.suffix(length))
      if sequences.contains(where: { $0.count > length && $0.starts(with: suffix) }) {
        return suffix
      }
    }
    return []
  }
}

/// Composes `Inkling2ThinkingBudgetController` and `NativeDSparkStructuredGrammar` with Inkling-2
/// frame-marker / EOS handling and exact rollback for speculative DSpark turns (Row 3356).
final class Inkling2AgentConstraint: NativeDSparkGrammar {
  private struct StepUndo {
    let jsonStarted: Bool
    let jsonCompleted: Bool
    let advancedStructured: Bool
  }

  let budgetController: Inkling2ThinkingBudgetController?
  let structuredGrammar: NativeDSparkStructuredGrammar?
  let eosTokenIDs: Set<Int>
  let leadingFrameTokenIDs: Set<Int>
  let closingFrameTokenIDs: Set<Int>
  let specialControlTokenIDs: Set<Int>
  let allowThinking: Bool
  let thinkingStartTokenID: Int?

  private var jsonStarted = false
  private var jsonCompleted = false
  private var history: [StepUndo] = []

  init(
    budgetController: Inkling2ThinkingBudgetController?,
    structuredGrammar: NativeDSparkStructuredGrammar?,
    eosTokenIDs: Set<Int>,
    leadingFrameTokenIDs: Set<Int>,
    closingFrameTokenIDs: Set<Int>,
    specialControlTokenIDs: Set<Int>,
    allowThinking: Bool,
    thinkingStartTokenID: Int?
  ) {
    self.budgetController = budgetController
    self.structuredGrammar = structuredGrammar
    self.eosTokenIDs = eosTokenIDs
    self.leadingFrameTokenIDs = leadingFrameTokenIDs
    self.closingFrameTokenIDs = closingFrameTokenIDs
    self.specialControlTokenIDs = specialControlTokenIDs
    self.allowThinking = allowThinking
    self.thinkingStartTokenID = thinkingStartTokenID
  }

  func allows(_ token: Int) -> Bool {
    if let tracker = budgetController {
      if tracker.isForcingClose { return tracker.allows(token) }
      if tracker.isInsideThinking { return tracker.allows(token) }
    }
    guard let grammar = structuredGrammar else { return true }
    if jsonCompleted {
      return eosTokenIDs.contains(token) || closingFrameTokenIDs.contains(token)
    }
    if !jsonStarted {
      if allowThinking, let startID = thinkingStartTokenID, token == startID,
        budgetController?.hasFinishedThinking != true
      {
        return true
      }
      if leadingFrameTokenIDs.contains(token) { return true }
      if specialControlTokenIDs.contains(token) { return false }
      return grammar.allows(token)
    }
    if specialControlTokenIDs.contains(token) {
      return grammar.canEnd && (eosTokenIDs.contains(token) || closingFrameTokenIDs.contains(token))
    }
    return grammar.allows(token)
  }

  func advance(_ token: Int) {
    let wasThinking = (budgetController?.isInsideThinking == true) || (budgetController?.isForcingClose == true)
    let prevStarted = jsonStarted
    let prevCompleted = jsonCompleted
    var didAdvanceStructured = false

    budgetController?.advance(token)

    if !wasThinking, let grammar = structuredGrammar {
      if budgetController?.isInsideThinking == true {
        // Just entered a thinking span; keep JSON grammar idle until thinking closes.
      } else if !jsonCompleted {
        if !jsonStarted {
          if !leadingFrameTokenIDs.contains(token), !specialControlTokenIDs.contains(token), grammar.allows(token) {
            grammar.advance(token)
            jsonStarted = true
            didAdvanceStructured = true
          }
        } else {
          if specialControlTokenIDs.contains(token) {
            if grammar.canEnd && (eosTokenIDs.contains(token) || closingFrameTokenIDs.contains(token)) {
              jsonCompleted = true
            }
          } else if grammar.allows(token) {
            grammar.advance(token)
            didAdvanceStructured = true
          }
        }
      }
    }

    if history.count < NativeDSparkStructuredGrammar.maximumHistory {
      history.append(StepUndo(
        jsonStarted: prevStarted,
        jsonCompleted: prevCompleted,
        advancedStructured: didAdvanceStructured))
    }
  }

  func rollback(_ count: Int) {
    for _ in 0 ..< max(0, count) {
      guard let prev = history.popLast() else { return }
      budgetController?.rollback(1)
      if prev.advancedStructured {
        structuredGrammar?.rollback(1)
      }
      jsonStarted = prev.jsonStarted
      jsonCompleted = prev.jsonCompleted
    }
  }
}

/// Target rows include the committed prefix's grammar and thinking masks. q must be the law that
/// actually generated each proposal. A disallowed proposal goes through ordinary residual sampling.
enum Inkling2StochasticVerifier {
  static func verify(draft: [Int], proposal: [[Double]], targetLogits: [[Float]],
    sampling: NativeDSparkSampling, position: Int,
    grammar: (any NativeDSparkGrammar)? = nil) throws -> NativeDSparkVerifier.Outcome {
    guard position >= 0, position <= Int.max - draft.count, sampling.temperature > 0,
      sampling.temperature.isFinite, sampling.topK >= 0, sampling.topP > 0, sampling.topP <= 1,
      proposal.count == draft.count, targetLogits.count == draft.count + 1,
      let width = targetLogits.first?.count, width > 0,
      targetLogits.allSatisfy({ $0.count == width && $0.contains(where: \.isFinite)
        && $0.allSatisfy { $0.isFinite || $0 == -.infinity } }) else {
      throw CoreFailure(code: "invalid_input", message: "Invalid Inkling target verification rows.")
    }
    for (index, token) in draft.enumerated() {
      let q = proposal[index]
      guard q.count == width, q.indices.contains(token), q[token] > 0,
        q.allSatisfy({ $0.isFinite && $0 >= 0 && $0 <= 1 }),
        abs(q.reduce(0, +) - 1) <= 1e-12 else {
        throw CoreFailure(code: "invalid_input", message: "Invalid Inkling proposal distribution.")
      }
    }
    let random = NativeDSparkRandom(seed: sampling.seed ?? sampling.unseededKey)
    if sampling.seed != nil {
      return try NativeDSparkVerifier.seeded(draft: draft, targetLogits: targetLogits,
        sampling: sampling, random: random, position: position, grammar: grammar)
    }
    return try NativeDSparkVerifier.sampled(draft: draft, draftProbabilities: proposal,
      targetLogits: targetLogits, sampling: sampling, random: random, position: position, grammar: grammar)
  }
}

enum Inkling2DFlareRing {
  static func aligned(_ caches: [KVCache], at position: Int) -> Bool {
    position > 0 && caches.count == 3 && caches[0] is Inkling2SlidingKVCache
      && caches[1] is KVCacheSimple && caches[2] is Inkling2SlidingKVCache
      && caches.allSatisfy { $0.offset == position }
  }

  static func capture(_ caches: [KVCache], position: Int) -> NativeInkling2DSparkKept.DraftCheckpoint? {
    guard aligned(caches, at: position) else { return nil }
    return NativeInkling2DSparkKept.captureDraftCheckpoint(caches, position: position)
  }

  static func restore(_ caches: [KVCache], to snapshot: NativeInkling2DSparkKept.DraftCheckpoint) -> Bool {
    guard let current = caches.first?.offset, aligned(caches, at: current),
      snapshot.position > 0, snapshot.position <= current, Set(snapshot.localSnapshots.keys) == [0, 2]
    else { return false }
    return NativeInkling2DSparkKept.restoreDraftCaches(caches, to: snapshot)
  }
}
