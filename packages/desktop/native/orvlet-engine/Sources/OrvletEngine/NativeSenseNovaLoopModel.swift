// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Native MLX Swift implementation of `sensenova/SenseNova-Loop-9B-Preview` (`model_type: "sensenova_loop"`,
// `specs/orvlet-engine-nov2026-models.md`).
//
// Matches Hugging Face `modeling_sensenova_loop.py` (`SenseNovaLoopForConditionalGeneration`):
// - Qwen3.5 hybrid backbone: 3/4 `linear_attention` (GatedDeltaNet via `MLXLMCommon.gatedDeltaUpdate`)
//   and 1/4 `full_attention` (gated Q projection, partial RoPE, zero-centered Q/K RMSNorm).
// - Shared-weight looping (`loop_settings`: `0..<start`, `(start..<end) * eval_count`, `end..<L`)
//   where every logical visit owns an independent `MambaCache` or `KVCacheSimple` slot.
// - FP32 Sinkhorn multi-stream residual routing (`mhc_attn`, `mhc_ffn`) across `[mhc.start, mhc.end)`.
// - Strips `model.visual.*` and `mtp.*` on text loads, shifts zero-centered RMSNorm weights by `+1`,
//   and transposes depthwise `conv1d.weight` to `[C, K, 1]`.

import Foundation
import MLX
import MLXLLM
import MLXLMCommon
import MLXNN

// MARK: - Configuration

struct SenseNovaLoopMHCSettings: Equatable, Sendable {
  let start: Int
  let end: Int
  let streams: Int
  let iterations: Int
  let fixedIdentity: Bool
  let preScale: Float
}

struct SenseNovaLoopConfiguration: Equatable, Sendable {
  let hiddenSize: Int
  let intermediateSize: Int
  let hiddenLayers: Int
  let attentionHeads: Int
  let kvHeads: Int
  let headDim: Int
  let linearNumKeyHeads: Int
  let linearNumValueHeads: Int
  let linearKeyHeadDim: Int
  let linearValueHeadDim: Int
  let linearConvKernelDim: Int
  let vocabSize: Int
  let maxPositionEmbeddings: Int
  let rmsNormEps: Float
  let ropeTheta: Float
  let partialRotaryFactor: Float
  let ropeScaling: [String: StringOrNumber]?
  let attentionBias: Bool
  let tieWordEmbeddings: Bool
  let layerTypes: [String]
  let loopStart: Int
  let loopEnd: Int
  let loopEvalCount: Int
  let mhc: SenseNovaLoopMHCSettings?

  var executionPlan: [Int] {
    var plan: [Int] = []
    plan.append(contentsOf: 0 ..< loopStart)
    for _ in 0 ..< loopEvalCount {
      plan.append(contentsOf: loopStart ..< loopEnd)
    }
    plan.append(contentsOf: loopEnd ..< hiddenLayers)
    return plan
  }

  static func invalid(_ msg: String) -> CoreFailure { CoreFailure(code: "invalid_model", message: msg) }

  static func decode(from data: Data) throws -> Self {
    guard let root = try JSONSerialization.jsonObject(with: data) as? [String: Any] else {
      throw invalid("SenseNova-Loop config.json is not a JSON object.")
    }
    guard let loop = root["loop_settings"] as? [String: Any],
      let start = loop["start"] as? Int,
      let end = loop["end"] as? Int,
      let evalCount = loop["eval_count"] as? Int
    else {
      throw invalid("SenseNova-Loop config requires explicit loop_settings (start, end, eval_count).")
    }
    let text = (root["text_config"] as? [String: Any]) ?? root
    guard let hiddenLayers = text["num_hidden_layers"] as? Int,
      let hiddenSize = (text["hidden_size"] as? Int) ?? (root["hidden_size"] as? Int),
      let attentionHeads = text["num_attention_heads"] as? Int,
      let vocabSize = (text["vocab_size"] as? Int) ?? (root["vocab_size"] as? Int),
      hiddenLayers > 0, hiddenSize > 0, attentionHeads > 0, vocabSize > 0
    else {
      throw invalid("SenseNova-Loop config lacks core text_config dimensions.")
    }
    guard start >= 0, start < end, end <= hiddenLayers, evalCount >= 1 else {
      throw invalid("Invalid SenseNova-Loop interval [\(start), \(end)) or eval_count=\(evalCount).")
    }
    if let counts = loop["counts"] as? [Int], counts != [evalCount] {
      throw invalid("SenseNova-Loop requires fixed-count loop_settings.counts == [eval_count].")
    }
    let layerTypes = (text["layer_types"] as? [String]) ?? Array(repeating: "full_attention", count: hiddenLayers)
    guard layerTypes.count == hiddenLayers,
      Set(layerTypes).isSubset(of: ["full_attention", "linear_attention"]),
      layerTypes.contains("full_attention")
    else {
      throw invalid("SenseNova-Loop layer_types must contain valid full_attention/linear_attention entries with at least one full_attention layer.")
    }

    var mhc: SenseNovaLoopMHCSettings?
    if let rawMhc = (root["mhc"] as? [String: Any]) ?? (text["mhc"] as? [String: Any]) {
      guard let ms = rawMhc["start"] as? Int, let me = rawMhc["end"] as? Int,
        let streams = rawMhc["streams"] as? Int, let iterations = rawMhc["iterations"] as? Int,
        let fixedIdentity = rawMhc["fixed_identity"] as? Bool,
        ms >= 0, ms < me, me <= hiddenLayers, [2, 4].contains(streams), iterations >= 1
      else {
        throw invalid("Invalid SenseNova-Loop mHC configuration.")
      }
      let preScale = (rawMhc["pre_scale"] as? NSNumber)?.floatValue ?? 1.0
      guard preScale.isFinite && preScale > 0 else {
        throw invalid("SenseNova-Loop mHC pre_scale must be positive and finite.")
      }
      let boundaries = [0, start, end, hiddenLayers]
      let insidePhase = zip(boundaries, boundaries.dropFirst()).contains { ms >= $0.0 && me <= $0.1 }
      guard insidePhase else {
        throw invalid("SenseNova-Loop mHC range [\(ms), \(me)) cannot cross a Loop phase boundary.")
      }
      mhc = SenseNovaLoopMHCSettings(
        start: ms, end: me, streams: streams, iterations: iterations, fixedIdentity: fixedIdentity, preScale: preScale)
    }

    let kvHeads = (text["num_key_value_heads"] as? Int) ?? attentionHeads
    let headDim = (text["head_dim"] as? Int) ?? (hiddenSize / max(1, attentionHeads))
    let intermediateSize = (text["intermediate_size"] as? Int) ?? (hiddenSize * 3)
    let linearNumKeyHeads = (text["linear_num_key_heads"] as? Int) ?? 16
    let linearNumValueHeads = (text["linear_num_value_heads"] as? Int) ?? 32
    let linearKeyHeadDim = (text["linear_key_head_dim"] as? Int) ?? 128
    let linearValueHeadDim = (text["linear_value_head_dim"] as? Int) ?? 128
    let linearConvKernelDim = (text["linear_conv_kernel_dim"] as? Int) ?? 4
    let maxPos = (text["max_position_embeddings"] as? Int) ?? 262_144
    let rmsNormEps = (text["rms_norm_eps"] as? NSNumber)?.floatValue ?? 1e-6
    let attentionBias = (text["attention_bias"] as? Bool) ?? false
    let tieWordEmbeddings = (text["tie_word_embeddings"] as? Bool) ?? (root["tie_word_embeddings"] as? Bool) ?? false

    let rawRope = (text["rope_parameters"] as? [String: Any]) ?? (text["rope_scaling"] as? [String: Any])
    let ropeTheta = (rawRope?["rope_theta"] as? NSNumber)?.floatValue
      ?? (text["rope_theta"] as? NSNumber)?.floatValue ?? 10_000_000.0
    let partialRotaryFactor = (rawRope?["partial_rotary_factor"] as? NSNumber)?.floatValue
      ?? (text["partial_rotary_factor"] as? NSNumber)?.floatValue ?? 0.25
    var ropeScaling: [String: StringOrNumber]?
    if let rawRope {
      var parsed: [String: StringOrNumber] = [:]
      for (k, v) in rawRope {
        if let s = v as? String { parsed[k] = .string(s) }
        else if let arr = v as? [Int] { parsed[k] = .ints(arr) }
        else if let n = v as? NSNumber {
          let objCType = String(cString: n.objCType)
          if objCType == "c" || objCType == "B" { parsed[k] = .bool(n.boolValue) }
          else if floor(n.doubleValue) == n.doubleValue && abs(n.doubleValue) < 1e9 { parsed[k] = .int(n.intValue) }
          else { parsed[k] = .float(n.floatValue) }
        }
      }
      if parsed["type"] == nil, let rt = parsed["rope_type"] { parsed["type"] = rt }
      ropeScaling = parsed.isEmpty ? nil : parsed
    }

    return Self(
      hiddenSize: hiddenSize,
      intermediateSize: intermediateSize,
      hiddenLayers: hiddenLayers,
      attentionHeads: attentionHeads,
      kvHeads: kvHeads,
      headDim: headDim,
      linearNumKeyHeads: linearNumKeyHeads,
      linearNumValueHeads: linearNumValueHeads,
      linearKeyHeadDim: linearKeyHeadDim,
      linearValueHeadDim: linearValueHeadDim,
      linearConvKernelDim: linearConvKernelDim,
      vocabSize: vocabSize,
      maxPositionEmbeddings: maxPos,
      rmsNormEps: rmsNormEps,
      ropeTheta: ropeTheta,
      partialRotaryFactor: partialRotaryFactor,
      ropeScaling: ropeScaling,
      attentionBias: attentionBias,
      tieWordEmbeddings: tieWordEmbeddings,
      layerTypes: layerTypes,
      loopStart: start,
      loopEnd: end,
      loopEvalCount: evalCount,
      mhc: mhc)
  }
}

// MARK: - FP32 Sinkhorn mHC Router

private func senseNovaSinkhorn(_ logits: MLXArray, iterations: Int) -> MLXArray {
  var x = logits.asType(.float32)
  for _ in 0 ..< max(1, iterations) {
    x = x - logSumExp(x, axis: -1, keepDims: true)
    x = x - logSumExp(x, axis: -2, keepDims: true)
  }
  return exp(x)
}

final class SenseNovaMHCRouter: Module {
  let streams: Int
  let iterations: Int
  let fixedIdentity: Bool
  let preScale: Float

  @ParameterInfo(key: "weight") var weight: MLXArray
  @ParameterInfo(key: "bias") var bias: MLXArray

  init(dim: Int, settings: SenseNovaLoopMHCSettings) {
    self.streams = settings.streams
    self.iterations = settings.iterations
    self.fixedIdentity = settings.fixedIdentity
    self.preScale = settings.preScale
    let outSize = 2 * streams + (fixedIdentity ? 0 : streams * streams)
    self._weight.wrappedValue = MLXArray.zeros([outSize, streams * dim], dtype: .float32)
    var initBias = Array(repeating: Float(0.0), count: outSize)
    let probs: [Float] = streams == 2 ? [0.25, 0.75] : [0.0625, 0.1875, 0.25, 0.5]
    for i in 0 ..< streams {
      initBias[i] = log(probs[i] / (1 - probs[i]))
    }
    if !fixedIdentity {
      let diag = log((1.0 - Float(streams - 1) / 16.0) * 16.0)
      for i in 0 ..< streams {
        initBias[2 * streams + i * streams + i] = diag
      }
    }
    self._bias.wrappedValue = MLXArray(initBias)
  }

  func route(_ residual: MLXArray) -> (branch: MLXArray, post: MLXArray, mix: MLXArray) {
    let batch = residual.dim(0), seqLen = residual.dim(1), dims = residual.dim(3)
    let flat = residual.reshaped([batch, seqLen, streams * dims]).asType(.float32)
    let norm = flat * rsqrt(mean(flat * flat, axis: -1, keepDims: true) + MLXArray(Float(1e-6)))
    let logits = matmul(norm, weight.asType(.float32).transposed()) + bias.asType(.float32)
    let pre = sigmoid(logits[.ellipsis, ..<streams])
    let post = MLXArray(Float(2.0)) * sigmoid(logits[.ellipsis, streams ..< (2 * streams)])
    let mix: MLXArray
    if fixedIdentity {
      mix = broadcast(MLXArray.identity(streams, type: Float.self).reshaped([1, 1, streams, streams]), to: [batch, seqLen, streams, streams])
    } else {
      let mixLogits = logits[.ellipsis, (2 * streams)...].reshaped([batch, seqLen, streams, streams])
      mix = senseNovaSinkhorn(mixLogits, iterations: iterations)
    }
    var branch = matmul(pre.asType(residual.dtype).expandedDimensions(axis: -2), residual).squeezed(axis: -2)
    if preScale != 1.0 {
      branch = branch * preScale
    }
    return (branch, post, mix)
  }

  static func merge(residual: MLXArray, branch: MLXArray, post: MLXArray, mix: MLXArray) -> MLXArray {
    let mixed = matmul(mix.asType(residual.dtype), residual)
    let update = post.asType(branch.dtype).expandedDimensions(axis: -1) * branch.expandedDimensions(axis: -2)
    return mixed + update
  }
}

// MARK: - Qwen3.5-Faithful Submodules

private final class SenseNovaRMSNormGated: Module {
  let eps: Float
  @ParameterInfo(key: "weight") var weight: MLXArray

  init(dimensions: Int, eps: Float) {
    self.eps = eps
    self._weight.wrappedValue = MLXArray.ones([dimensions])
  }

  func callAsFunction(_ x: MLXArray, gate: MLXArray) -> MLXArray {
    let normed = MLXFast.rmsNorm(x, weight: weight, eps: eps)
    return normed * silu(gate.asType(.float32)).asType(normed.dtype)
  }
}

private final class SenseNovaGatedDeltaNet: Module {
  let hiddenSize: Int
  let numVHeads: Int
  let numKHeads: Int
  let headKDim: Int
  let headVDim: Int
  let keyDim: Int
  let valueDim: Int
  let convKernelSize: Int
  let convDim: Int

  @ModuleInfo(key: "conv1d") var conv1d: Conv1d
  @ModuleInfo(key: "in_proj_qkv") var inProjQKV: Linear
  @ModuleInfo(key: "in_proj_z") var inProjZ: Linear
  @ModuleInfo(key: "in_proj_b") var inProjB: Linear
  @ModuleInfo(key: "in_proj_a") var inProjA: Linear
  @ParameterInfo(key: "dt_bias") var dtBias: MLXArray
  @ParameterInfo(key: "A_log") var aLog: MLXArray
  @ModuleInfo(key: "norm") var norm: SenseNovaRMSNormGated
  @ModuleInfo(key: "out_proj") var outProj: Linear

  init(_ args: SenseNovaLoopConfiguration) {
    self.hiddenSize = args.hiddenSize
    self.numVHeads = args.linearNumValueHeads
    self.numKHeads = args.linearNumKeyHeads
    self.headKDim = args.linearKeyHeadDim
    self.headVDim = args.linearValueHeadDim
    self.keyDim = headKDim * numKHeads
    self.valueDim = headVDim * numVHeads
    self.convKernelSize = args.linearConvKernelDim
    self.convDim = keyDim * 2 + valueDim

    self._conv1d.wrappedValue = Conv1d(
      inputChannels: convDim, outputChannels: convDim, kernelSize: convKernelSize,
      stride: 1, padding: 0, dilation: 1, groups: convDim, bias: false)
    self._inProjQKV.wrappedValue = Linear(hiddenSize, convDim, bias: false)
    self._inProjZ.wrappedValue = Linear(hiddenSize, valueDim, bias: false)
    self._inProjB.wrappedValue = Linear(hiddenSize, numVHeads, bias: false)
    self._inProjA.wrappedValue = Linear(hiddenSize, numVHeads, bias: false)
    self._dtBias.wrappedValue = MLXArray.ones([numVHeads])
    self._aLog.wrappedValue = MLXArray.zeros([numVHeads])
    self._norm.wrappedValue = SenseNovaRMSNormGated(dimensions: headVDim, eps: args.rmsNormEps)
    self._outProj.wrappedValue = Linear(valueDim, hiddenSize, bias: false)
  }

  func callAsFunction(_ inputs: MLXArray, cache: MambaCache?) -> MLXArray {
    let B = inputs.dim(0), S = inputs.dim(1)
    let qkv = inProjQKV(inputs)
    let z = inProjZ(inputs).reshaped([B, S, numVHeads, headVDim])
    let b = inProjB(inputs)
    let a = inProjA(inputs)

    let convState = cache?[0] ?? MLXArray.zeros([B, convKernelSize - 1, convDim], dtype: qkv.dtype)
    let convInput = concatenated([convState, qkv], axis: 1)
    let newConvState = contiguous(convInput[0..., (-(convKernelSize - 1))..., 0...])
    let convOut = silu(conv1d(convInput))

    let convSplit = MLX.split(convOut, indices: [keyDim, 2 * keyDim], axis: -1)
    let q = convSplit[0].reshaped([B, S, numKHeads, headKDim])
    let k = convSplit[1].reshaped([B, S, numKHeads, headKDim])
    let v = convSplit[2].reshaped([B, S, numVHeads, headVDim])

    let dtype = q.dtype
    let invScale = pow(Float(headKDim), -0.5)
    let qNormed = MLXArray(invScale * invScale).asType(dtype) * MLXFast.rmsNorm(q, weight: MLXArray.mlxNone, eps: 1e-6)
    let kNormed = MLXArray(invScale).asType(dtype) * MLXFast.rmsNorm(k, weight: MLXArray.mlxNone, eps: 1e-6)

    let (out, newRecState, _) = gatedDeltaUpdate(
      q: qNormed, k: kNormed, v: v, a: a, b: b, aLog: aLog, dtBias: dtBias,
      state: cache?[1], mask: nil, useKernel: true)
    if let cache {
      cache[0] = newConvState
      cache[1] = newRecState
      cache.advance(S)
    }
    return outProj(norm(out, gate: z).reshaped([B, S, -1]))
  }
}

private final class SenseNovaFullAttention: Module {
  let numHeads: Int
  let kvHeads: Int
  let headDim: Int
  let scale: Float

  @ModuleInfo(key: "q_proj") var qProj: Linear
  @ModuleInfo(key: "k_proj") var kProj: Linear
  @ModuleInfo(key: "v_proj") var vProj: Linear
  @ModuleInfo(key: "o_proj") var oProj: Linear
  @ModuleInfo(key: "q_norm") var qNorm: RMSNorm
  @ModuleInfo(key: "k_norm") var kNorm: RMSNorm
  let rope: RoPELayer

  init(_ args: SenseNovaLoopConfiguration) {
    self.numHeads = args.attentionHeads
    self.kvHeads = args.kvHeads
    self.headDim = args.headDim
    self.scale = pow(Float(args.headDim), -0.5)
    self._qProj.wrappedValue = Linear(args.hiddenSize, args.attentionHeads * args.headDim * 2, bias: args.attentionBias)
    self._kProj.wrappedValue = Linear(args.hiddenSize, args.kvHeads * args.headDim, bias: args.attentionBias)
    self._vProj.wrappedValue = Linear(args.hiddenSize, args.kvHeads * args.headDim, bias: args.attentionBias)
    self._oProj.wrappedValue = Linear(args.attentionHeads * args.headDim, args.hiddenSize, bias: args.attentionBias)
    self._qNorm.wrappedValue = RMSNorm(dimensions: args.headDim, eps: args.rmsNormEps)
    self._kNorm.wrappedValue = RMSNorm(dimensions: args.headDim, eps: args.rmsNormEps)
    let ropeDims = max(1, Int(Float(args.headDim) * args.partialRotaryFactor))
    self.rope = initializeRope(
      dims: ropeDims, base: args.ropeTheta, traditional: false,
      scalingConfig: args.ropeScaling, maxPositionEmbeddings: args.maxPositionEmbeddings)
  }

  func callAsFunction(_ x: MLXArray, mask: MLXFast.ScaledDotProductAttentionMaskMode, cache: KVCache?) -> MLXArray {
    let B = x.dim(0), L = x.dim(1)
    let qSplit = qProj(x).reshaped([B, L, numHeads, -1]).split(parts: 2, axis: -1)
    var q = qNorm(qSplit[0]).transposed(0, 2, 1, 3)
    let gate = qSplit[1].reshaped([B, L, -1])
    var k = kNorm(kProj(x).reshaped([B, L, kvHeads, headDim])).transposed(0, 2, 1, 3)
    let v = vProj(x).reshaped([B, L, kvHeads, headDim]).transposed(0, 2, 1, 3)

    let offset = cache?.ropeOffset
    q = applyRotaryPosition(rope, to: q, offset: offset)
    k = applyRotaryPosition(rope, to: k, offset: offset)
    let attended = attentionWithCacheUpdate(queries: q, keys: k, values: v, cache: cache, scale: scale, mask: mask)
      .transposed(0, 2, 1, 3)
      .reshaped([B, L, -1])
    return oProj(attended * sigmoid(gate.asType(.float32)).asType(attended.dtype))
  }
}

private final class SenseNovaDenseMLP: Module, UnaryLayer {
  @ModuleInfo(key: "gate_proj") var gateProj: Linear
  @ModuleInfo(key: "up_proj") var upProj: Linear
  @ModuleInfo(key: "down_proj") var downProj: Linear

  init(_ args: SenseNovaLoopConfiguration) {
    self._gateProj.wrappedValue = Linear(args.hiddenSize, args.intermediateSize, bias: false)
    self._upProj.wrappedValue = Linear(args.hiddenSize, args.intermediateSize, bias: false)
    self._downProj.wrappedValue = Linear(args.intermediateSize, args.hiddenSize, bias: false)
  }

  func callAsFunction(_ x: MLXArray) -> MLXArray {
    downProj(silu(gateProj(x)) * upProj(x))
  }
}

// MARK: - Decoder Block & Top-Level Model

private final class SenseNovaLoopBlock: Module {
  let physicalIdx: Int
  let isLinear: Bool
  let mhcSettings: SenseNovaLoopMHCSettings?

  @ModuleInfo(key: "self_attn") var selfAttn: SenseNovaFullAttention?
  @ModuleInfo(key: "linear_attn") var linearAttn: SenseNovaGatedDeltaNet?
  @ModuleInfo(key: "mlp") var mlp: SenseNovaDenseMLP
  @ModuleInfo(key: "input_layernorm") var inputLayerNorm: RMSNorm
  @ModuleInfo(key: "post_attention_layernorm") var postAttentionLayerNorm: RMSNorm
  @ModuleInfo(key: "mhc_attn") var mhcAttn: SenseNovaMHCRouter?
  @ModuleInfo(key: "mhc_ffn") var mhcFFN: SenseNovaMHCRouter?

  init(_ args: SenseNovaLoopConfiguration, physicalIdx: Int) {
    self.physicalIdx = physicalIdx
    self.isLinear = args.layerTypes[physicalIdx] == "linear_attention"
    if isLinear {
      self._linearAttn.wrappedValue = SenseNovaGatedDeltaNet(args)
      self._selfAttn.wrappedValue = nil
    } else {
      self._selfAttn.wrappedValue = SenseNovaFullAttention(args)
      self._linearAttn.wrappedValue = nil
    }
    self._mlp.wrappedValue = SenseNovaDenseMLP(args)
    self._inputLayerNorm.wrappedValue = RMSNorm(dimensions: args.hiddenSize, eps: args.rmsNormEps)
    self._postAttentionLayerNorm.wrappedValue = RMSNorm(dimensions: args.hiddenSize, eps: args.rmsNormEps)
    if let mhc = args.mhc, physicalIdx >= mhc.start, physicalIdx < mhc.end {
      self.mhcSettings = mhc
      self._mhcAttn.wrappedValue = SenseNovaMHCRouter(dim: args.hiddenSize, settings: mhc)
      self._mhcFFN.wrappedValue = SenseNovaMHCRouter(dim: args.hiddenSize, settings: mhc)
    } else {
      self.mhcSettings = nil
      self._mhcAttn.wrappedValue = nil
      self._mhcFFN.wrappedValue = nil
    }
  }

  private func runMixer(_ x: MLXArray, mask: MLXFast.ScaledDotProductAttentionMaskMode, cache: KVCache?) -> MLXArray {
    if isLinear {
      return linearAttn!(x, cache: cache as? MambaCache)
    }
    return selfAttn!(x, mask: mask, cache: cache)
  }

  func callAsFunction(_ x: MLXArray, mask: MLXFast.ScaledDotProductAttentionMaskMode, cache: KVCache?) -> MLXArray {
    if let mhc = mhcSettings, let mhcAttn, let mhcFFN {
      var residual: MLXArray
      if physicalIdx == mhc.start {
        residual = broadcast(x.expandedDimensions(axis: -2), to: [x.dim(0), x.dim(1), mhc.streams, x.dim(2)])
      } else {
        residual = x.reshaped([x.dim(0), x.dim(1), mhc.streams, x.dim(2) / mhc.streams])
      }
      let (attnBranchIn, attnPost, attnMix) = mhcAttn.route(residual)
      let attnOut = runMixer(inputLayerNorm(attnBranchIn), mask: mask, cache: cache)
      residual = SenseNovaMHCRouter.merge(residual: residual, branch: attnOut, post: attnPost, mix: attnMix)
      let (ffnBranchIn, ffnPost, ffnMix) = mhcFFN.route(residual)
      let ffnOut = mlp(postAttentionLayerNorm(ffnBranchIn))
      residual = SenseNovaMHCRouter.merge(residual: residual, branch: ffnOut, post: ffnPost, mix: ffnMix)
      if physicalIdx == mhc.end - 1 {
        return mean(residual, axis: -2)
      }
      return residual.reshaped([x.dim(0), x.dim(1), -1])
    }
    let h = x + runMixer(inputLayerNorm(x), mask: mask, cache: cache)
    return h + mlp(postAttentionLayerNorm(h))
  }
}

private final class SenseNovaLoopInnerModel: Module {
  let args: SenseNovaLoopConfiguration
  @ModuleInfo(key: "embed_tokens") var embedTokens: Embedding
  fileprivate let layers: [SenseNovaLoopBlock]
  @ModuleInfo(key: "norm") var norm: RMSNorm

  init(_ args: SenseNovaLoopConfiguration) {
    self.args = args
    self._embedTokens.wrappedValue = Embedding(embeddingCount: args.vocabSize, dimensions: args.hiddenSize)
    self.layers = (0 ..< args.hiddenLayers).map { SenseNovaLoopBlock(args, physicalIdx: $0) }
    self._norm.wrappedValue = RMSNorm(dimensions: args.hiddenSize, eps: args.rmsNormEps)
  }

  func callAsFunction(_ inputs: MLXArray, cache: [KVCache]?) -> MLXArray {
    var h = embedTokens(inputs)
    let plan = args.executionPlan
    let firstFullIdx = plan.firstIndex { args.layerTypes[$0] == "full_attention" }
    let fullCache = firstFullIdx.flatMap { idx in cache.flatMap { idx < $0.count ? $0[idx] : nil } }
    let mask = createAttentionMask(h: h, cache: fullCache)
    for (virtualIdx, physicalIdx) in plan.enumerated() {
      let c = cache != nil && virtualIdx < cache!.count ? cache![virtualIdx] : nil
      h = layers[physicalIdx](h, mask: mask, cache: c)
    }
    return norm(h)
  }
}

final class SenseNovaLoopModel: Module, LLMModel, KVCacheDimensionProvider {
  let args: SenseNovaLoopConfiguration
  let kvHeads: [Int]
  @ModuleInfo(key: "model") private var model: SenseNovaLoopInnerModel
  @ModuleInfo(key: "lm_head") var lmHead: Linear?

  init(_ args: SenseNovaLoopConfiguration) {
    self.args = args
    self.kvHeads = args.executionPlan.map { args.layerTypes[$0] == "full_attention" ? args.kvHeads : 0 }
    self._model.wrappedValue = SenseNovaLoopInnerModel(args)
    self._lmHead.wrappedValue = args.tieWordEmbeddings ? nil : Linear(args.hiddenSize, args.vocabSize, bias: false)
  }

  var loraLayers: [Module] { model.layers }

  func callAsFunction(_ inputs: MLXArray, cache: [KVCache]?) -> MLXArray {
    let hidden = model(inputs, cache: cache)
    if let lmHead { return lmHead(hidden) }
    return model.embedTokens.asLinear(hidden)
  }

  func newCache(parameters: GenerateParameters?) -> [KVCache] {
    args.executionPlan.map { physicalIdx in
      args.layerTypes[physicalIdx] == "linear_attention" ? MambaCache() : KVCacheSimple()
    }
  }

  func sanitize(weights: [String: MLXArray]) -> [String: MLXArray] {
    let shiftNormSuffixes = [
      ".input_layernorm.weight",
      ".post_attention_layernorm.weight",
      "model.norm.weight",
      ".q_norm.weight",
      ".k_norm.weight",
    ]
    let hasLanguageModelPrefix = weights.keys.contains { $0.hasPrefix("model.language_model.") }
    var out: [String: MLXArray] = [:]
    for (rawKey, rawVal) in weights {
      if rawKey.hasPrefix("model.visual.") || rawKey.hasPrefix("visual.")
        || rawKey.hasPrefix("vision_tower.") || rawKey.hasPrefix("mtp.") {
        continue
      }
      if args.tieWordEmbeddings && rawKey == "lm_head.weight" { continue }
      var key = rawKey
      if key.hasPrefix("model.language_model.") {
        key = key.replacingOccurrences(of: "model.language_model.", with: "model.")
      }
      var value = rawVal
      if key.contains("conv1d.weight") && value.ndim == 3 && value.dim(-1) != 1 {
        value = value.movedAxis(source: 2, destination: 1)
      }
      if hasLanguageModelPrefix && shiftNormSuffixes.contains(where: { key.hasSuffix($0) }) && value.ndim == 1 {
        value = value + MLXArray(1.0, dtype: value.dtype)
      }
      out[key] = value
    }
    return out
  }
}
