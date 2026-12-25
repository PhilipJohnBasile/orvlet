// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Native MLX Swift implementation of `OVHaiLLM/Olala-v1.0-mini-7A1B` (`model_type: "olala"`,
// `specs/orvlet-engine-nov2026-models.md`).
//
// Faithfully implements `modeling_olala.py`:
// - Unit-normalized embeddings (`normalize_embeddings_ngpt`)
// - Hyperspherical `OlalaGeodesicNorm` residual updates (`geodesic_mixer`, `geodesic_mlp`)
// - `'M'` layers: `OlalaMamba3MimoFast` (MIMO rank-4 Mamba-3 with data-dependent rotary Q/K,
//   trapezoidal discretization, zero-centered B/C RMSNorm, and `ArraysCache(size: 4)` state)
// - `'V'` layers: `OlalaDifferentialTensorProductAttentionV2` (rank-4 TPA K/V factorization,
//   causal token shift, zero-centered Q/K RMSNorm, scalable softmax, softcap 150, completed-P
//   `1/head_dim` scaling, differential signal-minus-noise recombination, elementwise SiLU gate)
// - `OlalaMoE`: FP32 sigmoid + bias top-k router, down/up latent projection (`1536 -> 384 -> 1536`),
//   `gatherMM` over 256 routed ReLU² experts + shared ReLU² expert.

import Foundation
import MLX
import MLXLLM
import MLXLMCommon
import MLXNN

// MARK: - Configuration

struct OlalaConfiguration: Equatable, Sendable {
  let hiddenSize: Int
  let hiddenLayers: Int
  let attentionHeads: Int
  let numSignalHeadsDiff: Int
  let headDim: Int
  let tpaRank: Int
  let vocabSize: Int
  let maxPositionEmbeddings: Int
  let layersConfig: String
  let slidingWindowSize: Int
  let slwWsize: Int
  let softcapAttn: Float
  let scalableSoftmax: Bool
  let qkNorm: Bool
  let tokenShiftAttn: Bool
  let useCompletedP: Bool
  let gateAttn: Bool
  let zeroCenteredGate: Bool
  let zeroCenteredGamma: Bool
  let geodesicUpdate: Bool
  let normalizeEmbeddingsNGPT: Bool
  let normalizeEmbeddings: Bool
  let finalNorm: Bool
  let normEpsilon: Float
  let mambaDState: Int
  let mambaHeadDim: Int
  let mambaMimoDim: Int
  let mambaNGroups: Int
  let moe: Bool
  let numExperts: Int
  let expertsPerToken: Int
  let moeRoutedInputDim: Int
  let moeRoutedIntermediateSize: Int
  let moeRoutedScalingFactor: Float
  let moeSharedIntermediateSize: Int
  let intermediateSize: Int
  let tieWordEmbeddings: Bool

  var numNoiseHeads: Int { max(1, attentionHeads - numSignalHeadsDiff) }
  var snr: Int { max(1, numSignalHeadsDiff / numNoiseHeads) }

  static func invalid(_ msg: String) -> CoreFailure { CoreFailure(code: "invalid_model", message: msg) }

  static func decode(from data: Data) throws -> Self {
    guard let root = try JSONSerialization.jsonObject(with: data) as? [String: Any] else {
      throw invalid("Olala config.json is not a JSON object.")
    }
    let c = (root["text_config"] as? [String: Any]) ?? root
    func optInt(_ key: String) -> Int? { (c[key] as? Int) ?? (root[key] as? Int) }
    func optBool(_ key: String, _ fallback: Bool) -> Bool {
      (c[key] as? Bool) ?? (root[key] as? Bool) ?? fallback
    }
    func optFloat(_ key: String, _ fallback: Float) -> Float {
      ((c[key] as? NSNumber) ?? (root[key] as? NSNumber))?.floatValue ?? fallback
    }
    guard let hiddenSize = optInt("hidden_size"),
      let vocabSize = optInt("vocab_size"),
      hiddenSize > 0, vocabSize > 0
    else {
      throw invalid("Olala config.json lacks positive hidden_size or vocab_size.")
    }
    let rawLayersConfig = (c["layers_config"] as? String) ?? (root["layers_config"] as? String)
    let hiddenLayers = optInt("num_hidden_layers") ?? rawLayersConfig?.count ?? 0
    guard hiddenLayers > 0 else {
      throw invalid("Olala config.json lacks num_hidden_layers / layers_config.")
    }
    let layersConfig = rawLayersConfig ?? String(repeating: "V", count: hiddenLayers)
    guard layersConfig.count == hiddenLayers else {
      throw invalid("Olala layers_config length (\(layersConfig.count)) does not match num_hidden_layers (\(hiddenLayers)).")
    }
    let attentionHeads = optInt("num_attention_heads") ?? 48
    let numSignalHeadsDiff = optInt("num_signal_heads_diff") ?? (attentionHeads * 3 / 4)
    let headDim = optInt("head_dim") ?? 128
    let tpaRank = max(1, optInt("tpa_rank") ?? 4)
    let maxPos = optInt("max_position_embeddings") ?? 100_000
    let slidingWindow = optInt("sliding_window_size") ?? 65_536
    let slwWsize = optInt("slw_wsize") ?? 32_768
    let mambaDState = optInt("mamba_d_state") ?? optInt("ssm_d_state") ?? 128
    let mambaHeadDim = optInt("mamba_headdim") ?? optInt("ssm_d_head") ?? 64
    let mambaMimoDim = optInt("mamba_mimo_dim") ?? 4
    let mambaNGroups = optInt("mamba_ngroups") ?? 1
    let numExperts = optInt("moe_num_routed_experts") ?? optInt("num_experts") ?? 256
    let expertsPerToken = optInt("moe_num_active_experts") ?? optInt("num_experts_per_tok") ?? 6
    let moeRoutedInputDim = optInt("moe_routed_input_dim") ?? 0
    let moeRoutedIntermediateSize = optInt("moe_routed_intermediate_size") ?? optInt("moe_intermediate_size") ?? 768
    let moeSharedIntermediateSize = optInt("moe_shared_intermediate_size") ?? 0
    let intermediateSize = optInt("intermediate_size") ?? (hiddenSize * 2)

    return Self(
      hiddenSize: hiddenSize,
      hiddenLayers: hiddenLayers,
      attentionHeads: attentionHeads,
      numSignalHeadsDiff: numSignalHeadsDiff,
      headDim: headDim,
      tpaRank: tpaRank,
      vocabSize: vocabSize,
      maxPositionEmbeddings: maxPos,
      layersConfig: layersConfig,
      slidingWindowSize: slidingWindow,
      slwWsize: slwWsize,
      softcapAttn: optFloat("softcap_attn", 150.0),
      scalableSoftmax: optBool("scalable_softmax", true),
      qkNorm: optBool("qk_norm", true),
      tokenShiftAttn: optBool("token_shift_attn", true),
      useCompletedP: optBool("use_completed_p", true),
      gateAttn: optBool("gate_attn", true),
      zeroCenteredGate: optBool("zero_centered_gate", true),
      zeroCenteredGamma: optBool("zero_centered_gamma", true),
      geodesicUpdate: optBool("geodesic_update", true),
      normalizeEmbeddingsNGPT: optBool("normalize_embeddings_ngpt", true),
      normalizeEmbeddings: optBool("normalize_embeddings", false),
      finalNorm: optBool("final_norm", false),
      normEpsilon: optFloat("norm_epsilon", optFloat("rms_norm_eps", 1e-6)),
      mambaDState: mambaDState,
      mambaHeadDim: mambaHeadDim,
      mambaMimoDim: mambaMimoDim,
      mambaNGroups: mambaNGroups,
      moe: optBool("moe", true),
      numExperts: numExperts,
      expertsPerToken: expertsPerToken,
      moeRoutedInputDim: moeRoutedInputDim,
      moeRoutedIntermediateSize: moeRoutedIntermediateSize,
      moeRoutedScalingFactor: optFloat("moe_routed_scaling_factor", 2.45),
      moeSharedIntermediateSize: moeSharedIntermediateSize,
      intermediateSize: intermediateSize,
      tieWordEmbeddings: optBool("tie_word_embeddings", false))
  }
}

// MARK: - Olala Norms & Geodesic Residual Update

private final class OlalaInnerRMSNorm: Module {
  let eps: Float
  let zeroCentered: Bool
  @ParameterInfo(key: "weight") var weight: MLXArray

  init(dimensions: Int, eps: Float, zeroCentered: Bool) {
    self.eps = eps
    self.zeroCentered = zeroCentered
    self._weight.wrappedValue = zeroCentered
      ? MLXArray.zeros([dimensions])
      : MLXArray.ones([dimensions])
  }

  func callAsFunction(_ x: MLXArray) -> MLXArray {
    let base = MLXFast.rmsNorm(x, weight: MLXArray.mlxNone, eps: eps)
    let scale = zeroCentered ? (MLXArray(Float(1.0)).asType(weight.dtype) + weight) : weight
    return base * scale.asType(x.dtype)
  }
}

private final class OlalaNormModule: Module {
  @ModuleInfo(key: "norm") var norm: OlalaInnerRMSNorm

  init(dimensions: Int, eps: Float, zeroCentered: Bool) {
    self._norm.wrappedValue = OlalaInnerRMSNorm(dimensions: dimensions, eps: eps, zeroCentered: zeroCentered)
  }

  func callAsFunction(_ x: MLXArray) -> MLXArray { norm(x) }
}

private final class OlalaGeodesicNorm: Module {
  let layerIdx: Int
  let clampMax: Float = Float.pi / 4.0

  @ParameterInfo(key: "scale") var scale: MLXArray
  @ParameterInfo(key: "bias") var bias: MLXArray
  @ParameterInfo(key: "prosres_scalar") var prosresScalar: MLXArray

  init(layerIdx: Int) {
    self.layerIdx = layerIdx
    self._scale.wrappedValue = MLXArray(Float(1.0))
    self._bias.wrappedValue = MLXArray(Float(0.0))
    self._prosresScalar.wrappedValue = MLXArray(Float(1.0))
  }

  func callAsFunction(residual x: MLXArray, update g: MLXArray) -> MLXArray {
    let xf = x.asType(.float32)
    let gf = g.asType(.float32)
    let xNormSq = maximum(sum(xf * xf, axis: -1, keepDims: true), MLXArray(Float(1e-12)))
    let projCoeff = sum(xf * gf, axis: -1, keepDims: true) / xNormSq
    let gradient = gf - projCoeff * xf
    let tangentNorm = sqrt(sum(gradient * gradient, axis: -1, keepDims: true))
    let safeTangent = maximum(tangentNorm, MLXArray(Float(1e-8)))
    let unitTangent = gradient / safeTangent
    let r = sqrt(sum(xf * xf, axis: -1, keepDims: true))
    let safeR = maximum(r, MLXArray(Float(1e-6)))
    var theta = minimum(safeTangent / safeR, MLXArray(clampMax))
    let invDepth = Float(1.0 / Double(layerIdx + 1))
    theta = minimum((theta * scale.asType(.float32) + bias.asType(.float32)) * invDepth, MLXArray(clampMax))
    let out = xf * cos(theta) + unitTangent * safeR * sin(theta)
    return out.asType(x.dtype)
  }
}

// MARK: - Differential Tensor Product Attention V2 ('V' Layers)

private final class OlalaDiffTPAttention: Module {
  let numHeads: Int
  let numSignalHeads: Int
  let numNoiseHeads: Int
  let snr: Int
  let headDim: Int
  let rank: Int
  let slwWsize: Int
  let softcap: Float
  let softmaxScale: Float
  let useQKNorm: Bool
  let useTokenShift: Bool
  let useScalableSoftmax: Bool

  @ModuleInfo(key: "c_q") var cQ: Linear
  @ModuleInfo(key: "W_A_k") var wAk: Linear
  @ModuleInfo(key: "W_A_v") var wAv: Linear
  @ModuleInfo(key: "W_B_k") var wBk: Linear
  @ModuleInfo(key: "W_B_v") var wBv: Linear
  @ModuleInfo(key: "shift_proj_k") var shiftProjK: Linear?
  @ModuleInfo(key: "shift_proj_v") var shiftProjV: Linear?
  @ModuleInfo(key: "q_norm") var qNorm: OlalaNormModule?
  @ModuleInfo(key: "k_norm") var kNorm: OlalaNormModule?
  @ParameterInfo(key: "softmax_scaler") var softmaxScaler: MLXArray
  @ModuleInfo(key: "lambda_proj") var lambdaProj: Linear

  init(_ args: OlalaConfiguration) {
    self.numHeads = args.attentionHeads
    self.numSignalHeads = args.numSignalHeadsDiff
    self.numNoiseHeads = args.numNoiseHeads
    self.snr = args.snr
    self.headDim = args.headDim
    self.rank = args.tpaRank
    self.slwWsize = args.slwWsize
    self.softcap = args.softcapAttn
    self.softmaxScale = args.useCompletedP ? (1.0 / Float(args.headDim)) : pow(Float(args.headDim), -0.5)
    self.useQKNorm = args.qkNorm
    self.useTokenShift = args.tokenShiftAttn
    self.useScalableSoftmax = args.scalableSoftmax

    self._cQ.wrappedValue = Linear(args.hiddenSize, numHeads * headDim, bias: false)
    self._wAk.wrappedValue = Linear(args.hiddenSize, numNoiseHeads * rank, bias: false)
    self._wAv.wrappedValue = Linear(args.hiddenSize, numNoiseHeads * rank, bias: false)
    self._wBk.wrappedValue = Linear(args.hiddenSize, rank * headDim, bias: false)
    self._wBv.wrappedValue = Linear(args.hiddenSize, rank * headDim, bias: false)
    if args.tokenShiftAttn {
      self._shiftProjK.wrappedValue = Linear(args.hiddenSize, numNoiseHeads, bias: false)
      self._shiftProjV.wrappedValue = Linear(args.hiddenSize, numNoiseHeads, bias: false)
    } else {
      self._shiftProjK.wrappedValue = nil
      self._shiftProjV.wrappedValue = nil
    }
    if args.qkNorm {
      self._qNorm.wrappedValue = OlalaNormModule(dimensions: headDim, eps: args.normEpsilon, zeroCentered: args.zeroCenteredGamma)
      self._kNorm.wrappedValue = OlalaNormModule(dimensions: headDim, eps: args.normEpsilon, zeroCentered: args.zeroCenteredGamma)
    } else {
      self._qNorm.wrappedValue = nil
      self._kNorm.wrappedValue = nil
    }
    self._softmaxScaler.wrappedValue = MLXArray.ones([numHeads], dtype: .float32)
    self._lambdaProj.wrappedValue = Linear(args.hiddenSize, numNoiseHeads, bias: false)
  }

  func callAsFunction(_ x: MLXArray, cache: KVCache?) -> MLXArray {
    let B = x.dim(0), L = x.dim(1)
    let kvCache: KVCache?
    let shiftCache: ArraysCache?
    if let list = cache as? CacheList {
      kvCache = list[0]
      shiftCache = list[1] as? ArraysCache
    } else {
      kvCache = cache
      shiftCache = nil
    }
    let prevOffset = kvCache?.offset ?? 0

    var q = cQ(x).reshaped([B, L, numHeads, headDim])
    let ak = wAk(x).reshaped([B, L, numNoiseHeads, rank])
    let av = wAv(x).reshaped([B, L, numNoiseHeads, rank])
    let bk = wBk(x).reshaped([B, L, rank, headDim])
    let bv = wBv(x).reshaped([B, L, rank, headDim])
    let invRank = MLXArray(Float(1.0) / Float(rank)).asType(ak.dtype)
    var k = matmul(ak, bk) * invRank
    var v = matmul(av, bv) * invRank

    if useTokenShift, let shiftProjK, let shiftProjV {
      var alphaK = sigmoid(shiftProjK(x).asType(.float32)).asType(k.dtype).expandedDimensions(axis: -1)
      var alphaV = sigmoid(shiftProjV(x).asType(.float32)).asType(v.dtype).expandedDimensions(axis: -1)
      let kLast = shiftCache?[0]
      let vLast = shiftCache?[1]
      var kPrev: MLXArray
      var vPrev: MLXArray
      if L == 1 {
        kPrev = kLast ?? MLXArray.zeros(like: k)
        vPrev = vLast ?? MLXArray.zeros(like: v)
      } else {
        let firstK = kLast ?? MLXArray.zeros([B, 1, numNoiseHeads, headDim], dtype: k.dtype)
        let firstV = vLast ?? MLXArray.zeros([B, 1, numNoiseHeads, headDim], dtype: v.dtype)
        kPrev = concatenated([firstK, k[0..., ..<(L - 1), 0..., 0...]], axis: 1)
        vPrev = concatenated([firstV, v[0..., ..<(L - 1), 0..., 0...]], axis: 1)
      }
      if let shiftCache {
        shiftCache[0] = k[0..., (L - 1) ..< L, 0..., 0...]
        shiftCache[1] = v[0..., (L - 1) ..< L, 0..., 0...]
      }
      if prevOffset == 0 {
        let posIds = MLXArray(0 ..< L).reshaped([1, L, 1, 1])
        let isStart = posIds .== MLXArray(Int32(0))
        let zero = MLXArray(Float(0.0)).asType(k.dtype)
        kPrev = which(isStart, zero, kPrev)
        vPrev = which(isStart, zero, vPrev)
        alphaK = which(isStart, zero, alphaK)
        alphaV = which(isStart, zero, alphaV)
      }
      let one = MLXArray(Float(1.0)).asType(k.dtype)
      k = alphaK * kPrev + (one - alphaK) * k
      v = alphaV * vPrev + (one - alphaV) * v
    }

    if useQKNorm, let qNorm, let kNorm {
      q = qNorm(q)
      k = kNorm(k)
    }

    if useScalableSoftmax {
      let pos = (MLXArray(0 ..< L).asType(.float32) + Float(prevOffset)) + Float(1.0)
      let capped = slwWsize > 0 ? minimum(pos, MLXArray(Float(slwWsize))) : pos
      let logPos = log(capped).reshaped([1, L, 1, 1])
      let scaler = softmaxScaler.asType(.float32).reshaped([1, 1, numHeads, 1]) * logPos
      q = (q.asType(.float32) * scaler).asType(q.dtype)
    }

    let qT = q.transposed(0, 2, 1, 3) // [B, H, L, D]
    var kT = k.transposed(0, 2, 1, 3) // [B, Hkv, L, D]
    var vT = v.transposed(0, 2, 1, 3)
    if let kvCache {
      (kT, vT) = kvCache.update(keys: kT, values: vT)
    }

    let S = kT.dim(2)
    let endPos = kvCache?.offset ?? L
    let qPos = MLXArray(0 ..< L) + Int32(endPos - L)
    let kPos = MLXArray(0 ..< S) + Int32(endPos - S)
    let dist = qPos.expandedDimensions(axis: -1) - kPos.expandedDimensions(axis: 0)
    var visible = logicalAnd(dist .>= MLXArray(Int32(0)), kPos.expandedDimensions(axis: 0) .>= MLXArray(Int32(0)))
    if slwWsize > 0 {
      visible = logicalAnd(visible, dist .<= MLXArray(Int32(slwWsize)))
    }

    let groupSize = numHeads / numNoiseHeads // snr + 1 = 4
    let qGrouped = qT.asType(.float32).reshaped([B, numNoiseHeads, groupSize, L, headDim])
    let kGrouped = kT.asType(.float32).expandedDimensions(axis: 2)
    let vGrouped = vT.asType(.float32).expandedDimensions(axis: 2)
    var scores = matmul(qGrouped, kGrouped.swappedAxes(-1, -2)) * softmaxScale
    if softcap > 0 {
      scores = tanh(scores / softcap) * softcap
    }
    let maskF32 = which(visible.reshaped([1, 1, 1, L, S]), MLXArray(Float(0.0)), MLXArray(-Float.infinity))
    let probs = softmax(scores + maskF32, axis: -1, precise: true)
    let attended = matmul(probs, vGrouped).transposed(0, 3, 1, 2, 4) // [B, L, Hkv, snr+1, D]

    let sig = attended[0..., 0..., 0..., ..<snr, 0...]
    let noi = attended[0..., 0..., 0..., snr ..< (snr + 1), 0...]
    let lam = sigmoid(lambdaProj(x).asType(.float32)).reshaped([B, L, numNoiseHeads, 1, 1])
    let diffOut = (sig - lam * noi).asType(x.dtype).reshaped([B, L, numSignalHeads, headDim])
    return diffOut
  }
}

// MARK: - Mamba-3 MIMO ('M' Layers)

private func olalaMamba3Rotate(_ x: MLXArray, cosA: MLXArray, sinA: MLXArray) -> MLXArray {
  let n = cosA.dim(-1)
  let half = x.dim(-1) / 2
  let x0 = x[.ellipsis, ..<n]
  let x1 = x[.ellipsis, half ..< (half + n)]
  var parts: [MLXArray] = [x0 * cosA - x1 * sinA]
  if n < half { parts.append(x[.ellipsis, n ..< half]) }
  parts.append(x0 * sinA + x1 * cosA)
  if half + n < x.dim(-1) { parts.append(x[.ellipsis, (half + n)...]) }
  return concatenated(parts, axis: -1)
}

private final class OlalaMamba3Mimo: Module {
  let dModel: Int
  let dInner: Int
  let headDim: Int
  let nHeads: Int
  let dState: Int
  let mimoDim: Int
  let nGroups: Int
  let numRopeAngles: Int
  let aFloor: Float = 1e-4

  @ModuleInfo(key: "in_proj") var inProj: Linear
  @ModuleInfo(key: "in_proj_dyn") var inProjDyn: Linear
  @ParameterInfo(key: "B_bias") var bBias: MLXArray
  @ParameterInfo(key: "C_bias") var cBias: MLXArray
  @ModuleInfo(key: "B_norm") var bNorm: OlalaNormModule
  @ModuleInfo(key: "C_norm") var cNorm: OlalaNormModule
  @ParameterInfo(key: "in_proj_mimo_x") var inProjMimoX: MLXArray
  @ParameterInfo(key: "in_proj_mimo_z") var inProjMimoZ: MLXArray
  @ParameterInfo(key: "out_proj_mimo") var outProjMimo: MLXArray
  @ParameterInfo(key: "dt_bias") var dtBias: MLXArray
  @ParameterInfo(key: "D") var dSkip: MLXArray

  init(_ args: OlalaConfiguration) {
    self.dModel = args.hiddenSize
    self.dInner = 2 * args.hiddenSize
    self.headDim = args.mambaHeadDim
    self.nHeads = max(1, dInner / headDim)
    self.dState = args.mambaDState
    self.mimoDim = args.mambaMimoDim
    self.nGroups = args.mambaNGroups
    var splitSize = Int(Double(dState) * 0.5)
    if splitSize % 2 != 0 { splitSize -= 1 }
    self.numRopeAngles = max(1, splitSize / 2)

    self._inProj.wrappedValue = Linear(dModel, dInner * 2 + 3 * nHeads, bias: false)
    self._inProjDyn.wrappedValue = Linear(dModel, 2 * nGroups * dState * mimoDim + numRopeAngles, bias: false)
    self._bBias.wrappedValue = MLXArray.ones([nHeads, mimoDim, dState], dtype: .float32)
    self._cBias.wrappedValue = MLXArray.ones([nHeads, mimoDim, dState], dtype: .float32)
    self._bNorm.wrappedValue = OlalaNormModule(dimensions: dState, eps: args.normEpsilon, zeroCentered: args.zeroCenteredGamma)
    self._cNorm.wrappedValue = OlalaNormModule(dimensions: dState, eps: args.normEpsilon, zeroCentered: args.zeroCenteredGamma)
    self._inProjMimoX.wrappedValue = MLXArray.ones([nHeads, mimoDim, headDim], dtype: .float32) / Float(mimoDim)
    self._inProjMimoZ.wrappedValue = MLXArray.ones([nHeads, mimoDim, headDim], dtype: .float32)
    self._outProjMimo.wrappedValue = MLXArray.ones([nHeads, mimoDim, headDim], dtype: .float32) / Float(mimoDim)
    self._dtBias.wrappedValue = MLXArray.zeros([nHeads], dtype: .float32)
    self._dSkip.wrappedValue = MLXArray.ones([nHeads], dtype: .float32)
  }

  func callAsFunction(_ hiddenStates: MLXArray, cache: KVCache?) -> MLXArray {
    let B = hiddenStates.dim(0), L = hiddenStates.dim(1)
    let perHead = inProj(hiddenStates).reshaped([B, L, nHeads, 2 * headDim + 3])
    let zAll = perHead[.ellipsis, ..<headDim].asType(.float32)
    let xAll = perHead[.ellipsis, headDim ..< (2 * headDim)].asType(.float32)
    let dtRaw = perHead[.ellipsis, 2 * headDim].asType(.float32)
    let aRaw = perHead[.ellipsis, 2 * headDim + 1].asType(.float32)
    let trapRaw = perHead[.ellipsis, 2 * headDim + 2].asType(.float32)

    let bcAngle = inProjDyn(hiddenStates)
    let bcSpan = nGroups * mimoDim * dState
    // Matches modeling_olala.py: rearrange(B, "b (r g s) -> b r g s", g=ngroups, r=mimo_dim)
    var bAll = bcAngle[.ellipsis, ..<bcSpan].reshaped([B, L, mimoDim, nGroups, dState])
    var cAll = bcAngle[.ellipsis, bcSpan ..< (2 * bcSpan)].reshaped([B, L, mimoDim, nGroups, dState])
    let angleRaw = bcAngle[.ellipsis, (2 * bcSpan)...].asType(.float32) // [B, L, A]

    bAll = bNorm(bAll).asType(.float32) // [B, L, R, G, N]
    cAll = cNorm(cAll).asType(.float32)
    if nGroups != nHeads {
      let rep = nHeads / nGroups
      bAll = repeated(bAll, count: rep, axis: 3)
      cAll = repeated(cAll, count: rep, axis: 3)
    }
    let aVal = minimum(-softplus(aRaw), MLXArray(-aFloor)) // [B, L, H]
    let dtVal = softplus(dtRaw + dtBias.asType(.float32).reshaped([1, 1, nHeads])) // [B, L, H]
    let trapVal = sigmoid(trapRaw) // [B, L, H]
    let angleStepAll = tanh(angleRaw).expandedDimensions(axis: 2) * dtVal.expandedDimensions(axis: -1) * Float.pi // [B, L, H, A]

    let stateCache = cache as? ArraysCache
    var angleState = stateCache?[0]?.asType(.float32) ?? MLXArray.zeros([B, nHeads, numRopeAngles], dtype: .float32)
    var ssmState = stateCache?[1]?.asType(.float32) ?? MLXArray.zeros([B, nHeads, headDim, dState], dtype: .float32)
    var kState = stateCache?[2]?.asType(.float32) ?? MLXArray.zeros([B, nHeads, mimoDim, dState], dtype: .float32)
    var vState = stateCache?[3]?.asType(.float32) ?? MLXArray.zeros([B, nHeads, headDim], dtype: .float32)

    let bBiasH = bBias.asType(.float32).expandedDimensions(axis: 0) // [1, H, R, N]
    let cBiasH = cBias.asType(.float32).expandedDimensions(axis: 0)
    let mimoXH = inProjMimoX.asType(.float32).expandedDimensions(axis: 0) // [1, H, R, P]
    let mimoZH = inProjMimoZ.asType(.float32).expandedDimensions(axis: 0)
    let mimoOutH = outProjMimo.asType(.float32).expandedDimensions(axis: 0)
    let dSkipH = dSkip.asType(.float32).reshaped([1, nHeads, 1, 1])

    let seqOut: MLXArray
    if L == 1 {
      let dtT = dtVal[0..., 0, 0...] // [B, H]
      let aT = aVal[0..., 0, 0...]
      let trapT = trapVal[0..., 0, 0...]
      let xT = xAll[0..., 0, 0..., 0...] // [B, H, P]
      let zT = zAll[0..., 0, 0..., 0...]
      let bT = bAll[0..., 0, 0..., 0..., 0...].swappedAxes(1, 2) // [B, H, R, N]
      let cT = cAll[0..., 0, 0..., 0..., 0...].swappedAxes(1, 2)

      angleState = angleState + angleStepAll[0..., 0, 0..., 0...]
      let cosA = cos(angleState).expandedDimensions(axis: 2) // [B, H, 1, A]
      let sinA = sin(angleState).expandedDimensions(axis: 2)
      let cRot = olalaMamba3Rotate(cT + cBiasH, cosA: cosA, sinA: sinA)
      let bRot = olalaMamba3Rotate(bT + bBiasH, cosA: cosA, sinA: sinA)

      let alpha = exp(aT * dtT)
      let beta = (MLXArray(Float(1.0)) - trapT) * dtT * alpha
      let gamma = trapT * dtT

      let xv = xT.expandedDimensions(axis: 2) * mimoXH // [B, H, R, P]
      let xs = vState.expandedDimensions(axis: 2) * mimoXH
      let uCurr = matmul((xv * gamma.reshaped([B, nHeads, 1, 1])).swappedAxes(-1, -2), bRot)
      let uPrev = matmul((xs * beta.reshaped([B, nHeads, 1, 1])).swappedAxes(-1, -2), kState)
      ssmState = ssmState * alpha.reshaped([B, nHeads, 1, 1]) + uCurr + uPrev

      let oFromState = matmul(ssmState, cRot.swappedAxes(-1, -2)).swappedAxes(-1, -2)
      let o = (oFromState + xv * dSkipH) * silu(zT.expandedDimensions(axis: 2) * mimoZH)
      seqOut = sum(o * mimoOutH, axis: 2).reshaped([B, 1, dInner])
      kState = bRot
      vState = xT
    } else {
      // Exact chunked parallel Mamba-3 MIMO recurrence (block=64), matching _mamba3_mimo_torch_segment
      let anglesAll = cumsum(angleStepAll, axis: 1) + angleState.expandedDimensions(axis: 1) // [B, L, H, A]
      angleState = anglesAll[0..., L - 1, 0..., 0...]
      let cosAll = cos(anglesAll).transposed(0, 2, 1, 3).expandedDimensions(axis: 3) // [B, H, L, 1, A]
      let sinAll = sin(anglesAll).transposed(0, 2, 1, 3).expandedDimensions(axis: 3)

      // [B, L, R, H, N] -> [B, H, L, R, N]
      let bBHL = bAll.transposed(0, 3, 1, 2, 4)
      let cBHL = cAll.transposed(0, 3, 1, 2, 4)
      let bRotAll = olalaMamba3Rotate(bBHL + bBiasH.expandedDimensions(axis: 2), cosA: cosAll, sinA: sinAll)
      let cRotAll = olalaMamba3Rotate(cBHL + cBiasH.expandedDimensions(axis: 2), cosA: cosAll, sinA: sinAll)

      // xAll, zAll: [B, L, H, P] -> [B, H, L, P]
      let xBHL = xAll.transposed(0, 2, 1, 3)
      let zBHL = zAll.transposed(0, 2, 1, 3)
      let vBHL = xBHL.expandedDimensions(axis: 3) * mimoXH.expandedDimensions(axis: 2) // [B, H, L, R, P]

      let adtBHL = (aVal * dtVal).transposed(0, 2, 1) // [B, H, L]
      let gamBHL = (trapVal * dtVal).transposed(0, 2, 1) // [B, H, L]
      let dltBHL = ((MLXArray(Float(1.0)) - trapVal) * dtVal).transposed(0, 2, 1) // [B, H, L]

      let block = 64
      var chunkOutputs: [MLXArray] = []
      chunkOutputs.reserveCapacity((L + block - 1) / block)
      var c0 = 0
      while c0 < L {
        let c1 = min(c0 + block, L)
        let C = c1 - c0
        let qc = cRotAll[0..., 0..., c0 ..< c1, 0..., 0...] // [B, H, C, R, N]
        let kc = bRotAll[0..., 0..., c0 ..< c1, 0..., 0...]
        let vc = vBHL[0..., 0..., c0 ..< c1, 0..., 0...] // [B, H, C, R, P]
        let adtC = adtBHL[0..., 0..., c0 ..< c1] // [B, H, C]
        let gamC = gamBHL[0..., 0..., c0 ..< c1]
        let dltC = dltBHL[0..., 0..., c0 ..< c1]

        // Fold u_{c0-1} into ssmState before the chunk's cumulative decay: h_0 = a_0 * (h_{-1} + dlt_0 * u_{-1}) + gam_0 * u_0
        let xsPrev = vState.expandedDimensions(axis: 2) * mimoXH // [B, H, R, P]
        let uPrevFold = matmul((xsPrev * dltC[0..., 0..., 0].reshaped([B, nHeads, 1, 1])).swappedAxes(-1, -2), kState)
        let hFolded = ssmState + uPrevFold

        let cs = cumsum(adtC, axis: -1) // [B, H, C]
        let dltNext: MLXArray
        if C > 1 {
          dltNext = concatenated([dltC[0..., 0..., 1...], MLXArray.zeros([B, nHeads, 1], dtype: .float32)], axis: -1)
        } else {
          dltNext = MLXArray.zeros([B, nHeads, 1], dtype: .float32)
        }
        let idx = MLXArray(0 ..< C)
        let causal = idx.expandedDimensions(axis: 1) .>= idx.expandedDimensions(axis: 0) // [C, C]
        let strict = idx.expandedDimensions(axis: 1) .> idx.expandedDimensions(axis: 0) // [C, C]
        let diff = cs.expandedDimensions(axis: -1) - cs.expandedDimensions(axis: -2) // [B, H, C, C]
        let decay = exp(which(causal.reshaped([1, 1, C, C]), diff, MLXArray(-Float.infinity)))
        let strictF = strict.asType(.float32).reshaped([1, 1, C, C])
        let w = decay * (gamC.expandedDimensions(axis: -2) + dltNext.expandedDimensions(axis: -2) * strictF) // [B, H, C, C]

        let qcFlat = qc.reshaped([B, nHeads, C * mimoDim, dState])
        let kcFlat = kc.reshaped([B, nHeads, C * mimoDim, dState])
        let vcFlat = vc.reshaped([B, nHeads, C * mimoDim, headDim])
        let scores = matmul(qcFlat, kcFlat.swappedAxes(-1, -2)).reshaped([B, nHeads, C, mimoDim, C, mimoDim])
        let wScores = (scores * w.reshaped([B, nHeads, C, 1, C, 1])).reshaped([B, nHeads, C * mimoDim, C * mimoDim])
        let oIntra = matmul(wScores, vcFlat).reshaped([B, nHeads, C, mimoDim, headDim])
        let oCarry = exp(cs).reshaped([B, nHeads, C, 1, 1])
          * matmul(qcFlat, hFolded.swappedAxes(-1, -2)).reshaped([B, nHeads, C, mimoDim, headDim])
        chunkOutputs.append(oIntra + oCarry)

        let csLast = cs[0..., 0..., (C - 1) ..< C] // [B, H, 1]
        let notLast = (idx .< MLXArray(Int32(C - 1))).asType(.float32).reshaped([1, 1, C])
        let wEnd = exp(csLast - cs) * (gamC + dltNext * notLast) // [B, H, C]
        let vcWeighted = (vc * wEnd.reshaped([B, nHeads, C, 1, 1])).reshaped([B, nHeads, C * mimoDim, headDim])
        let uEnd = matmul(vcWeighted.swappedAxes(-1, -2), kcFlat) // [B, H, P, N]
        ssmState = hFolded * exp(csLast).reshaped([B, nHeads, 1, 1]) + uEnd
        kState = kc[0..., 0..., C - 1, 0..., 0...]
        vState = xBHL[0..., 0..., c1 - 1, 0...]
        c0 = c1
      }

      let oAll = chunkOutputs.count == 1 ? chunkOutputs[0] : concatenated(chunkOutputs, axis: 2) // [B, H, L, R, P]
      let oGated = (oAll + vBHL * dSkipH.expandedDimensions(axis: 2))
        * silu(zBHL.expandedDimensions(axis: 3) * mimoZH.expandedDimensions(axis: 2))
      // Sum over R -> [B, H, L, P] -> [B, L, H*P]
      let yBHL = sum(oGated * mimoOutH.expandedDimensions(axis: 2), axis: 3)
      seqOut = yBHL.transposed(0, 2, 1, 3).reshaped([B, L, dInner])
    }

    let twoPi = Float(2.0 * Double.pi)
    angleState = angleState - floor(angleState / twoPi) * twoPi
    if let stateCache {
      stateCache[0] = angleState
      stateCache[1] = ssmState
      stateCache[2] = kState.asType(hiddenStates.dtype)
      stateCache[3] = vState.asType(hiddenStates.dtype)
    }
    return seqOut.asType(hiddenStates.dtype)
  }
}

// MARK: - Olala ReLU² Shared + Latent Routed MoE

private final class OlalaReLUSqMLP: Module, UnaryLayer {
  @ModuleInfo(key: "fc_1") var fc1: Linear
  @ModuleInfo(key: "fc_2") var fc2: Linear

  init(hiddenSize: Int, intermediateSize: Int) {
    self._fc1.wrappedValue = Linear(hiddenSize, intermediateSize, bias: false)
    self._fc2.wrappedValue = Linear(intermediateSize, hiddenSize, bias: false)
  }

  func callAsFunction(_ x: MLXArray) -> MLXArray {
    let h = maximum(fc1(x), MLXArray(Float(0.0)).asType(x.dtype))
    return fc2(h * h)
  }
}

private final class OlalaParallelExpertWeights: Module {
  @ParameterInfo(key: "weight") var weight: MLXArray
  init(numExperts: Int, outDim: Int, inDim: Int) {
    self._weight.wrappedValue = MLXArray.zeros([numExperts, outDim, inDim])
  }
}

private final class OlalaRoutedExpertsModule: Module {
  @ModuleInfo(key: "experts") var experts: OlalaParallelExpertWeights
  @ModuleInfo(key: "output_experts") var outputExperts: OlalaParallelExpertWeights

  init(numExperts: Int, inputDim: Int, hiddenDim: Int) {
    self._experts.wrappedValue = OlalaParallelExpertWeights(numExperts: numExperts, outDim: hiddenDim, inDim: inputDim)
    self._outputExperts.wrappedValue = OlalaParallelExpertWeights(numExperts: numExperts, outDim: inputDim, inDim: hiddenDim)
  }

  func callAsFunction(_ x: MLXArray, weights: MLXArray, indices: MLXArray) -> MLXArray {
    // x: [N, Din], indices: [N, K], weights: [N, K]
    let xExp = x.expandedDimensions(axis: -2).expandedDimensions(axis: -2) // [N, 1, 1, Din]
    let wInT = experts.weight.swappedAxes(-1, -2) // [E, Din, H]
    let wOutT = outputExperts.weight.swappedAxes(-1, -2) // [E, H, Din]
    var h = gatherMM(xExp, wInT, rhsIndices: indices) // [N, K, 1, H]
    h = maximum(h, MLXArray(Float(0.0)).asType(h.dtype))
    h = h * h
    let y = gatherMM(h, wOutT, rhsIndices: indices).squeezed(axis: -2) // [N, K, Din]
    let weighted = y.asType(.float32) * weights.asType(.float32).expandedDimensions(axis: -1)
    return sum(weighted, axis: -2).asType(x.dtype)
  }
}

private final class OlalaMoEBlock: Module, UnaryLayer {
  let numExperts: Int
  let topK: Int
  let routedScalingFactor: Float
  let hasLatentProj: Bool

  @ModuleInfo(key: "moe_gate") var moeGate: Linear
  @ParameterInfo(key: "expert_bias") var expertBias: MLXArray
  @ModuleInfo(key: "down_proj") var downProj: Linear?
  @ModuleInfo(key: "up_proj") var upProj: Linear?
  @ModuleInfo(key: "experts") var experts: OlalaRoutedExpertsModule
  @ModuleInfo(key: "shared_experts") var sharedExperts: OlalaReLUSqMLP?

  init(_ args: OlalaConfiguration) {
    self.numExperts = args.numExperts
    self.topK = min(args.expertsPerToken, args.numExperts)
    self.routedScalingFactor = args.moeRoutedScalingFactor
    self.hasLatentProj = args.moeRoutedInputDim > 0
    let expertIn = hasLatentProj ? args.moeRoutedInputDim : args.hiddenSize
    self._moeGate.wrappedValue = Linear(args.hiddenSize, args.numExperts, bias: false)
    self._expertBias.wrappedValue = MLXArray.zeros([args.numExperts], dtype: .float32)
    if hasLatentProj {
      self._downProj.wrappedValue = Linear(args.hiddenSize, args.moeRoutedInputDim, bias: false)
      self._upProj.wrappedValue = Linear(args.moeRoutedInputDim, args.hiddenSize, bias: false)
    } else {
      self._downProj.wrappedValue = nil
      self._upProj.wrappedValue = nil
    }
    self._experts.wrappedValue = OlalaRoutedExpertsModule(
      numExperts: args.numExperts, inputDim: expertIn, hiddenDim: args.moeRoutedIntermediateSize)
    if args.moeSharedIntermediateSize > 0 {
      self._sharedExperts.wrappedValue = OlalaReLUSqMLP(
        hiddenSize: args.hiddenSize, intermediateSize: args.moeSharedIntermediateSize)
    } else {
      self._sharedExperts.wrappedValue = nil
    }
  }

  func callAsFunction(_ x: MLXArray) -> MLXArray {
    let B = x.dim(0), L = x.dim(1), D = x.dim(2)
    let flat = x.reshaped([B * L, D])
    let logits = matmul(flat.asType(.float32), moeGate.weight.asType(.float32).transposed())
    let scores = sigmoid(logits)
    let routing = scores + expertBias.asType(.float32)
    let topIndices = argPartition(-routing, kth: topK - 1, axis: -1)[.ellipsis, ..<topK]
    var probs = takeAlong(scores, topIndices, axis: -1)
    if topK > 1 {
      probs = probs / (sum(probs, axis: -1, keepDims: true) + MLXArray(Float(1e-20)))
    }
    probs = (probs * routedScalingFactor).asType(x.dtype)

    let x0 = downProj?(flat) ?? flat
    var outExperts = experts(x0, weights: probs, indices: topIndices)
    if let upProj { outExperts = upProj(outExperts) }
    let combined = sharedExperts.map { $0(flat) + outExperts } ?? outExperts
    return combined.reshaped([B, L, D])
  }
}

// MARK: - MonoBlock & Top-Level OlalaModel

private final class OlalaMonoBlock: Module {
  let isAttention: Bool
  let useGate: Bool
  let gateBias: Float
  let numSignalHeads: Int
  let headDim: Int
  let geodesicUpdate: Bool

  @ModuleInfo(key: "mixer") var mixer: Module
  @ModuleInfo(key: "gate_proj") var gateProj: Linear?
  @ModuleInfo(key: "mixer_proj") var mixerProj: Linear
  @ModuleInfo(key: "geodesic_mixer") var geodesicMixer: OlalaGeodesicNorm?
  @ModuleInfo(key: "geodesic_mlp") var geodesicMLP: OlalaGeodesicNorm?
  @ModuleInfo(key: "input_norm") var inputNorm: OlalaNormModule?
  @ModuleInfo(key: "postmixer_norm") var postmixerNorm: OlalaNormModule?
  @ModuleInfo(key: "mlp") var mlp: Module

  init(_ args: OlalaConfiguration, layerIdx: Int, symbol: Character) {
    self.isAttention = (symbol == "V" || symbol == "A")
    self.geodesicUpdate = args.geodesicUpdate
    if isAttention {
      let attn = OlalaDiffTPAttention(args)
      self._mixer.wrappedValue = attn
      self.numSignalHeads = attn.numSignalHeads
      self.headDim = attn.headDim
      self.useGate = args.gateAttn
      self.gateBias = args.zeroCenteredGate ? 1.15 : 0.0
      self._gateProj.wrappedValue = useGate
        ? Linear(args.hiddenSize, numSignalHeads * headDim, bias: false)
        : nil
      self._mixerProj.wrappedValue = Linear(numSignalHeads * headDim, args.hiddenSize, bias: false)
    } else {
      let mamba = OlalaMamba3Mimo(args)
      self._mixer.wrappedValue = mamba
      self.numSignalHeads = mamba.nHeads
      self.headDim = mamba.headDim
      self.useGate = false
      self.gateBias = 0.0
      self._gateProj.wrappedValue = nil
      self._mixerProj.wrappedValue = Linear(mamba.dInner, args.hiddenSize, bias: false)
    }
    if geodesicUpdate {
      self._geodesicMixer.wrappedValue = OlalaGeodesicNorm(layerIdx: layerIdx)
      self._geodesicMLP.wrappedValue = OlalaGeodesicNorm(layerIdx: layerIdx)
      self._inputNorm.wrappedValue = nil
      self._postmixerNorm.wrappedValue = nil
    } else {
      self._geodesicMixer.wrappedValue = nil
      self._geodesicMLP.wrappedValue = nil
      self._inputNorm.wrappedValue = OlalaNormModule(dimensions: args.hiddenSize, eps: args.normEpsilon, zeroCentered: args.zeroCenteredGamma)
      self._postmixerNorm.wrappedValue = OlalaNormModule(dimensions: args.hiddenSize, eps: args.normEpsilon, zeroCentered: args.zeroCenteredGamma)
    }
    self._mlp.wrappedValue = args.moe
      ? OlalaMoEBlock(args)
      : OlalaReLUSqMLP(hiddenSize: args.hiddenSize, intermediateSize: args.intermediateSize)
  }

  func callAsFunction(_ hiddenStates: MLXArray, cache: KVCache?) -> MLXArray {
    let B = hiddenStates.dim(0), L = hiddenStates.dim(1)
    let xIn = inputNorm?(hiddenStates) ?? hiddenStates
    var yMixer: MLXArray
    if let attn = mixer as? OlalaDiffTPAttention {
      yMixer = attn(xIn, cache: cache) // [B, L, numSignalHeads, headDim]
      if useGate, let gateProj {
        let g = gateProj(xIn).reshaped([B, L, numSignalHeads, headDim])
        yMixer = (yMixer.asType(.float32) * silu(g.asType(.float32) + gateBias)).asType(yMixer.dtype)
      }
      yMixer = yMixer.reshaped([B, L, -1])
    } else {
      yMixer = (mixer as! OlalaMamba3Mimo)(xIn, cache: cache)
    }
    yMixer = mixerProj(yMixer)
    let afterMixer = geodesicMixer?(residual: hiddenStates, update: yMixer) ?? (hiddenStates + yMixer)
    let mlpIn = postmixerNorm?(afterMixer) ?? afterMixer
    let yMLP = (mlp as! UnaryLayer)(mlpIn)
    return geodesicMLP?(residual: afterMixer, update: yMLP) ?? (afterMixer + yMLP)
  }
}

private final class OlalaInnerModel: Module {
  let args: OlalaConfiguration
  @ModuleInfo(key: "embedding") var embedding: Embedding
  fileprivate let layers: [OlalaMonoBlock]
  @ModuleInfo(key: "final_norm") var finalNorm: OlalaNormModule?

  init(_ args: OlalaConfiguration) {
    self.args = args
    self._embedding.wrappedValue = Embedding(embeddingCount: args.vocabSize, dimensions: args.hiddenSize)
    self.layers = Array(args.layersConfig).enumerated().map { idx, sym in
      OlalaMonoBlock(args, layerIdx: idx, symbol: sym)
    }
    self._finalNorm.wrappedValue = args.finalNorm
      ? OlalaNormModule(dimensions: args.hiddenSize, eps: args.normEpsilon, zeroCentered: args.zeroCenteredGamma)
      : nil
  }

  func callAsFunction(_ inputs: MLXArray, cache: [KVCache]?) -> MLXArray {
    var h = embedding(inputs)
    if args.normalizeEmbeddings {
      let hf = h.asType(.float32)
      let norm = maximum(sqrt(sum(hf * hf, axis: -1, keepDims: true)), MLXArray(Float(1e-12)))
      h = (hf / norm * Float(sqrt(Double(args.hiddenSize)))).asType(h.dtype)
    }
    if args.normalizeEmbeddingsNGPT {
      let hf = h.asType(.float32)
      let norm = maximum(sqrt(sum(hf * hf, axis: -1, keepDims: true)), MLXArray(Float(1e-12)))
      h = (hf / norm).asType(h.dtype)
    }
    for (idx, layer) in layers.enumerated() {
      let c = cache != nil && idx < cache!.count ? cache![idx] : nil
      h = layer(h, cache: c)
    }
    return finalNorm?(h) ?? h
  }
}

final class OlalaModel: Module, LLMModel, KVCacheDimensionProvider {
  let args: OlalaConfiguration
  let kvHeads: [Int]
  @ModuleInfo(key: "model") private var model: OlalaInnerModel
  @ModuleInfo(key: "lm_head") var lmHead: Linear?

  init(_ args: OlalaConfiguration) {
    self.args = args
    self.kvHeads = Array(args.layersConfig).map { ($0 == "V" || $0 == "A") ? args.numNoiseHeads : 0 }
    self._model.wrappedValue = OlalaInnerModel(args)
    self._lmHead.wrappedValue = args.tieWordEmbeddings ? nil : Linear(args.hiddenSize, args.vocabSize, bias: false)
  }

  var loraLayers: [Module] { model.layers }

  func callAsFunction(_ inputs: MLXArray, cache: [KVCache]?) -> MLXArray {
    let hidden = model(inputs, cache: cache)
    if let lmHead { return lmHead(hidden) }
    return model.embedding.asLinear(hidden)
  }

  func newCache(parameters: GenerateParameters?) -> [KVCache] {
    model.layers.map { layer in
      if layer.isAttention {
        let kv: KVCache = args.slwWsize > 0
          ? RotatingKVCache(maxSize: args.slwWsize)
          : KVCacheSimple()
        return CacheList(kv, ArraysCache(size: 2))
      }
      return ArraysCache(size: 4)
    }
  }

  func sanitize(weights: [String: MLXArray]) -> [String: MLXArray] {
    var out = weights
    if args.tieWordEmbeddings { out.removeValue(forKey: "lm_head.weight") }
    return out
  }
}
