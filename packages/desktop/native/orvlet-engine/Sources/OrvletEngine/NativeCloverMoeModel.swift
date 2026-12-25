// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Modified by Orvlet: native port of DiffuSpace's Clover block-diffusion MoE to public MLX
// Swift operations (specs/orvlet-engine-clover-moe.md). The commit path serves prefill and
// causal replay; the preview path serves one whole denoising block against read-only caches.
// Upstream reference: Diffuspace/Clover-35B-A3B-Preview modeling_clover_moe.py (Apache-2.0).

import Foundation
import MLX
import MLXLLM
import MLXLMCommon
import MLXNN

// MARK: - Rotary

/// GPT-J interleaved partial rotary: the first `rotaryDimensions` of each head rotate in
/// halves (`traditional: true`), the rest pass through, at absolute positions.
struct NativeCloverMoeRotary {
  let dimensions: Int
  let base: Float

  func apply(_ x: MLXArray, offset: Int) -> MLXArray {
    MLXFast.RoPE(x, dimensions: dimensions, traditional: true, base: base, scale: 1, offset: offset)
  }
}

// MARK: - Gated DeltaNet

/// Clover's Gated DeltaNet with the independent right convolution and the bidirectional
/// softmax preview over a clean-state bucket. Recurrent state stays F32 (`mamba_ssm_dtype`).
/// The commit recurrence is the per-token delta rule of the upstream reference; the preview
/// never mutates `cache`.
final class NativeCloverMoeGatedDeltaNet: Module {
  let geometry: NativeCloverMoeContract.LinearAttention
  let kernel: Int
  @ModuleInfo(key: "conv1d") var conv1d: Conv1d
  @ParameterInfo(key: "conv_right_weight") var convRightWeight: MLXArray
  @ModuleInfo(key: "in_proj_qkv") var inProjQKV: Linear
  @ModuleInfo(key: "in_proj_z") var inProjZ: Linear
  @ModuleInfo(key: "in_proj_b") var inProjB: Linear
  @ModuleInfo(key: "in_proj_a") var inProjA: Linear
  @ParameterInfo(key: "dt_bias") var dtBias: MLXArray
  @ParameterInfo(key: "A_log") var aLog: MLXArray
  @ParameterInfo(key: "bd_softmax_logit_scale") var logitScale: MLXArray
  @ParameterInfo(key: "bd_softmax_history_bias") var historyBias: MLXArray
  @ParameterInfo(key: "bd_softmax_history_c") var historyC: MLXArray
  @ModuleInfo(key: "norm") var norm: NativeQwen4ExpGatedNorm
  @ModuleInfo(key: "out_proj") var outProj: Linear

  init(_ c: NativeCloverMoeContract) {
    let g = c.linear
    geometry = g
    kernel = g.convolutionKernel
    _conv1d.wrappedValue = Conv1d(
      inputChannels: g.convolutionWidth, outputChannels: g.convolutionWidth,
      kernelSize: g.convolutionKernel, stride: 1, padding: 0, dilation: 1,
      groups: g.convolutionWidth, bias: false)
    _convRightWeight.wrappedValue = MLXArray.zeros([g.convolutionWidth, g.convolutionKernel - 1])
    _inProjQKV.wrappedValue = Linear(c.hiddenDimensions, g.convolutionWidth, bias: false)
    _inProjZ.wrappedValue = Linear(c.hiddenDimensions, g.valueWidth, bias: false)
    _inProjB.wrappedValue = Linear(c.hiddenDimensions, g.valueHeads, bias: false)
    _inProjA.wrappedValue = Linear(c.hiddenDimensions, g.valueHeads, bias: false)
    _dtBias.wrappedValue = MLXArray.ones([g.valueHeads])
    _aLog.wrappedValue = MLXArray.zeros([g.valueHeads])
    _logitScale.wrappedValue = MLXArray([Float](repeating: 10, count: g.valueHeads))
    _historyBias.wrappedValue = MLXArray([Float](repeating: 5, count: g.valueHeads))
    _historyC.wrappedValue = MLXArray.ones([g.valueHeads])
    _norm.wrappedValue = NativeQwen4ExpGatedNorm(
      dimensions: g.valueDimensions, eps: Float(c.normEpsilon), activation: .silu)
    _outProj.wrappedValue = Linear(g.valueWidth, c.hiddenDimensions, bias: false)
    super.init()
  }

  /// Commit path: `x [B, T, hidden]`, all positions valid. Slots 0 (convolution history)
  /// and 1 (recurrent state) of `cache`; the state advances by `T`.
  func commit(_ x: MLXArray, cache: ArraysCache?) -> MLXArray {
    let g = geometry
    let batch = x.dim(0), length = x.dim(1)
    let raw = inProjQKV(x)
    let history = kernel - 1
    let convState = cache?[0] ?? MLXArray.zeros([batch, history, g.convolutionWidth], dtype: x.dtype)
    let joined = concatenated([convState, raw], axis: 1)
    let mixed = silu(conv1d(joined))
    if let cache {
      cache[0] = joined[0..., (joined.dim(1) - history)..., 0...]
      cache.offset += length
    }
    let parts = split(mixed, indices: [g.keyWidth, 2 * g.keyWidth], axis: -1)
    var q = parts[0].reshaped(batch, length, g.keyHeads, g.keyDimensions)
    var k = parts[1].reshaped(batch, length, g.keyHeads, g.keyDimensions)
    let v = parts[2].reshaped(batch, length, g.valueHeads, g.valueDimensions)
    q = l2normHeads(q) * MLXArray(pow(Float(g.keyDimensions), -0.5)).asType(q.dtype)
    k = l2normHeads(k)
    let aProj = inProjA(x)
    let bProj = inProjB(x)
    let (output, nextState, _) = MLXLMCommon.gatedDeltaUpdate(
      q: q, k: k, v: v, a: aProj, b: bProj, aLog: aLog, dtBias: dtBias,
      state: cache?[1], mask: nil, useKernel: true)
    if let cache { cache[1] = nextState }
    let z = inProjZ(x).reshaped(batch, length, g.valueHeads, g.valueDimensions)
    let gated = norm(output.asType(x.dtype), gate: z)
    return outProj(gated.reshaped(batch, length, -1))
  }

  /// Preview path over one fixed block: read-only clean state, bidirectional convolution and
  /// the softmax history bucket. `valid [B, T]` masks the block's positions.
  func preview(_ x: MLXArray, valid: MLXArray, cache: ArraysCache?) -> MLXArray {
    let g = geometry
    let batch = x.dim(0), length = x.dim(1)
    let raw = inProjQKV(x)
    let history = kernel - 1
    let convState = cache?[0] ?? MLXArray.zeros([batch, history, g.convolutionWidth], dtype: x.dtype)
    let joined = concatenated([convState, raw], axis: 1)
    // The depthwise convolution evaluates over the stored activation dtype; the right
    // convolution and the activation follow in F32, as the reference accumulates them.
    var mixed = conv1d(joined).asType(.float32)
    // The independent right convolution: position t adds each later position's projection.
    let reach = min(history, length - 1)
    if reach > 0 {
      for distance in 1...reach {
        let taps = raw[0..., distance..<length, 0...] * convRightWeight[0..., (distance - 1)]
        mixed[0..., 0..<(length - distance), 0...] =
          mixed[0..., 0..<(length - distance), 0...] + taps
      }
    }
    mixed = silu(mixed)
    let validFloat = valid.expandedDimensions(axis: -1).expandedDimensions(axis: -1).asType(.float32)
    mixed = mixed * valid.expandedDimensions(axis: -1).asType(mixed.dtype)
    let parts = split(mixed, indices: [g.keyWidth, 2 * g.keyWidth], axis: -1)
    var q = parts[0].reshaped(batch, length, g.keyHeads, g.keyDimensions)
    var k = parts[1].reshaped(batch, length, g.keyHeads, g.keyDimensions)
    let v = parts[2].reshaped(batch, length, g.valueHeads, g.valueDimensions)
    q = l2normHeads(q)
    k = l2normHeads(k)
    let rates = -exp(aLog.asType(.float32))
      * softplus(inProjA(x).asType(.float32) + dtBias.asType(.float32))
    let qf = duplicatedHeads(q.asType(.float32), from: g.keyHeads, to: g.valueHeads)
    let kf = duplicatedHeads(k.asType(.float32), from: g.keyHeads, to: g.valueHeads)
    let vf = v.asType(.float32)
    let state = cache?[1]
      ?? MLXArray.zeros([batch, g.valueHeads, g.valueDimensions, g.keyDimensions], dtype: .float32)
    // Clean-state readout, gate-decayed at each block position.
    let scale = MLXArray(pow(Float(g.keyDimensions), -0.5))
    let cleanOutput = einsum("blhk,bhvk->blhv", qf * scale, state)
    let decay = exp(rates).expandedDimensions(axis: -1)
    let blockHistory = cleanOutput * decay
    // Bidirectional softmax over the block's own keys plus one history key.
    var logits = einsum("blhk,bshk->bhls", qf, kf)
    logits = logits * logitScale.asType(.float32).reshaped(1, g.valueHeads, 1, 1)
    let invalid = logicalNot(valid)[0..., .newAxis, .newAxis, 0...]
    logits = MLX.where(invalid, MLXArray(-Float.infinity), logits)
    let validBlock = maximum(valid.sum(axis: -1), MLXArray(1)).asType(.float32)
    let sizeLog = log(validBlock / Float(32))
    let historyLogit = broadcast(
      (historyBias.asType(.float32) + historyC.asType(.float32) * sizeLog)
        .reshaped(1, g.valueHeads, 1, 1),
      to: [1, g.valueHeads, length, 1])
    let weights = softmax(concatenated([logits, historyLogit], axis: -1), axis: -1, precise: true)
    let local = einsum("bhls,bshv->blhv", weights[.ellipsis, ..<length], vf * validFloat)
    let historyWeight = weights[.ellipsis, length].transposed(0, 2, 1)
    let output = (local + historyWeight.expandedDimensions(axis: -1) * blockHistory) * validFloat
    let z = inProjZ(x).reshaped(batch, length, g.valueHeads, g.valueDimensions)
    let gated = norm(output.asType(x.dtype), gate: z)
    return outProj(gated.reshaped(batch, length, -1))
  }

  private func l2normHeads(_ x: MLXArray) -> MLXArray {
    let f = x.asType(.float32)
    return (f * rsqrt((f * f).sum(axis: -1, keepDims: true) + MLXArray(Float(1e-6)))).asType(x.dtype)
  }

  /// `repeat_interleave` over the head axis (second to last): every source head duplicated
  /// consecutively, so value head `h` reads key/query head `h / (to / from)` (the upstream
  /// layout; `tiled` would repeat the whole array instead).
  private func duplicatedHeads(_ x: MLXArray, from: Int, to: Int) -> MLXArray {
    precondition(to.isMultiple(of: from) && from > 0)
    let repeats = to / from
    var parts: [MLXArray] = []
    parts.reserveCapacity(to)
    for head in 0..<from {
      let slice = x[.ellipsis, head..<(head + 1), 0...]
      parts.append(contentsOf: [MLXArray](repeating: slice, count: repeats))
    }
    return concatenated(parts, axis: x.ndim - 2)
  }
}

// MARK: - Full attention

/// Clover's full attention: query and per-head sigmoid output gate share `q_proj`, zero-
/// centered q/k norms, GPT-J partial rotary over absolute positions.
final class NativeCloverMoeAttention: Module {
  let heads: Int
  let kvHeads: Int
  let headDimensions: Int
  let rotary: NativeCloverMoeRotary
  @ModuleInfo(key: "q_proj") var queryProjection: Linear
  @ModuleInfo(key: "k_proj") var keyProjection: Linear
  @ModuleInfo(key: "v_proj") var valueProjection: Linear
  @ModuleInfo(key: "o_proj") var outputProjection: Linear
  @ModuleInfo(key: "q_norm") var queryNorm: NativeQwen4ExpRMSNorm
  @ModuleInfo(key: "k_norm") var keyNorm: NativeQwen4ExpRMSNorm

  init(_ c: NativeCloverMoeContract) {
    heads = c.attentionHeads
    kvHeads = c.kvHeads
    headDimensions = c.headDimensions
    rotary = NativeCloverMoeRotary(dimensions: c.rotaryDimensions, base: Float(c.ropeTheta))
    _queryProjection.wrappedValue = Linear(c.hiddenDimensions, heads * headDimensions * 2, bias: false)
    _keyProjection.wrappedValue = Linear(c.hiddenDimensions, kvHeads * headDimensions, bias: false)
    _valueProjection.wrappedValue = Linear(c.hiddenDimensions, kvHeads * headDimensions, bias: false)
    _outputProjection.wrappedValue = Linear(heads * headDimensions, c.hiddenDimensions, bias: false)
    _queryNorm.wrappedValue = NativeQwen4ExpRMSNorm(
      dimensions: headDimensions, eps: Float(c.normEpsilon), shift: 1)
    _keyNorm.wrappedValue = NativeQwen4ExpRMSNorm(
      dimensions: headDimensions, eps: Float(c.normEpsilon), shift: 1)
    super.init()
  }

  private func projections(_ x: MLXArray) -> (q: MLXArray, gate: MLXArray, k: MLXArray, v: MLXArray) {
    let batch = x.dim(0), length = x.dim(1)
    let split = queryProjection(x).reshaped(batch, length, heads, headDimensions * 2)
      .split(parts: 2, axis: -1)
    let q = queryNorm(split[0]).transposed(0, 2, 1, 3)
    let gate = split[1].reshaped(batch, length, -1)
    let k = keyNorm(keyProjection(x).reshaped(batch, length, kvHeads, headDimensions))
      .transposed(0, 2, 1, 3)
    let v = valueProjection(x).reshaped(batch, length, kvHeads, headDimensions).transposed(0, 2, 1, 3)
    return (q, gate, k, v)
  }

  /// Commit path: append to the cache and attend causally.
  func commit(_ x: MLXArray, cache: KVCacheSimple) -> MLXArray {
    let batch = x.dim(0), length = x.dim(1)
    let start = cache.offset
    var (q, gate, k, v) = projections(x)
    q = rotary.apply(q, offset: start)
    k = rotary.apply(k, offset: start)
    let (allKeys, allValues) = cache.update(keys: k, values: v)
    let mask: MLXFast.ScaledDotProductAttentionMaskMode = length > 1 ? .causal : .none
    let attended = MLXFast.scaledDotProductAttention(
      queries: q, keys: allKeys, values: allValues, scale: pow(Float(headDimensions), -0.5),
      mask: mask)
    let merged = attended.transposed(0, 2, 1, 3).reshaped(batch, length, -1)
    return outputProjection(merged * sigmoid(gate))
  }

  /// Preview path: read-only prefix keys/values plus the draft block; every block query sees
  /// the whole prefix and the whole block.
  func preview(_ x: MLXArray, cache: KVCacheSimple?) -> MLXArray {
    let batch = x.dim(0), length = x.dim(1)
    let start = cache?.offset ?? 0
    var (q, gate, k, v) = projections(x)
    q = rotary.apply(q, offset: start)
    k = rotary.apply(k, offset: start)
    var prefixKeys: MLXArray?, prefixValues: MLXArray?
    if let state = cache?.state, state.count >= 2 {
      (prefixKeys, prefixValues) = (state[0], state[1])
    }
    let allKeys = prefixKeys.map { concatenated([$0, k], axis: 2) } ?? k
    let allValues = prefixValues.map { concatenated([$0, v], axis: 2) } ?? v
    let total = allKeys.dim(2)
    let allow = MLXArray.ones([batch, 1, length, total], dtype: .bool)
    let attended = MLXFast.scaledDotProductAttention(
      queries: q, keys: allKeys, values: allValues, scale: pow(Float(headDimensions), -0.5),
      mask: .array(allow))
    let merged = attended.transposed(0, 2, 1, 3).reshaped(batch, length, -1)
    return outputProjection(merged * sigmoid(gate))
  }
}

// MARK: - Mixture of experts

/// Dense SwiGLU MLP (the shared expert).
final class NativeCloverMoeMLP: Module, UnaryLayer {
  @ModuleInfo(key: "gate_proj") var gate: Linear
  @ModuleInfo(key: "up_proj") var up: Linear
  @ModuleInfo(key: "down_proj") var down: Linear

  init(dimensions: Int, hidden: Int) {
    _gate.wrappedValue = Linear(dimensions, hidden, bias: false)
    _up.wrappedValue = Linear(dimensions, hidden, bias: false)
    _down.wrappedValue = Linear(hidden, dimensions, bias: false)
    super.init()
  }

  func callAsFunction(_ x: MLXArray) -> MLXArray {
    down((silu(gate(x).asType(.float32)) * up(x).asType(.float32)).asType(x.dtype))
  }
}

/// Softmax-routed MoE with the gated shared expert. In preview mode the router coreset
/// masks the experts the block's cumulative top-p excludes before routing.
final class NativeCloverMoeSparseMoE: Module, UnaryLayer {
  let experts: Int
  let routes: Int
  let coreset: NativeCloverMoeContract.Coreset
  @ModuleInfo(key: "gate") var router: Linear
  @ModuleInfo(key: "switch_mlp") var switchMLP: SwitchGLU
  @ModuleInfo(key: "shared_expert") var shared: NativeCloverMoeMLP
  @ModuleInfo(key: "shared_expert_gate") var sharedGate: Linear

  init(_ c: NativeCloverMoeContract) {
    experts = c.expertCount
    routes = c.routes
    coreset = c.coreset
    _router.wrappedValue = Linear(c.hiddenDimensions, c.expertCount, bias: false)
    _switchMLP.wrappedValue = SwitchGLU(
      inputDims: c.hiddenDimensions, hiddenDims: c.expertDimensions, numExperts: c.expertCount)
    _shared.wrappedValue = NativeCloverMoeMLP(
      dimensions: c.hiddenDimensions, hidden: c.sharedExpertDimensions)
    _sharedGate.wrappedValue = Linear(c.hiddenDimensions, 1, bias: false)
    super.init()
  }

  func callAsFunction(_ x: MLXArray) -> MLXArray { routed(x, valid: nil) }

  /// `valid [B, T]` enables the preview coreset; nil routes every position as committed.
  func routed(_ x: MLXArray, valid: MLXArray?) -> MLXArray {
    let batch = x.dim(0), length = x.dim(1)
    var logits = router(x)
    if valid != nil, coreset.enabled { logits = coresetMask(logits, valid: valid!) }
    let probabilities = softmax(logits.asType(.float32), axis: -1, precise: true)
    let kth = experts - routes
    let indices = argPartition(probabilities, kth: kth, axis: -1)[.ellipsis, kth...]
    var scores = takeAlong(probabilities, indices, axis: -1)
    scores = scores / scores.sum(axis: -1, keepDims: true)
    let flat = x.reshaped(batch * length, -1)
    let selected = (switchMLP as SwitchGLU)(flat, indices.reshaped(batch * length, routes))
    let routed = (selected * scores.reshaped(batch * length, routes, 1).asType(selected.dtype))
      .sum(axis: -2).reshaped(batch, length, -1)
    return routed + sigmoid(sharedGate(x)) * shared(x)
  }

  /// `coreset_torch`: keep the experts whose cumulative block probability (over the valid
  /// tokens' top-k scores, descending, stable) stays under `topP`, always keeping the top-1.
  private func coresetMask(_ logits: MLXArray, valid: MLXArray) -> MLXArray {
    let batch = logits.dim(0), length = logits.dim(1)
    let f = logits.asType(.float32)
    let probabilities = softmax(f, axis: -1, precise: true)
    let kth = experts - routes
    let ids = argPartition(f, kth: kth, axis: -1)[.ellipsis, kth...]
    let scores = takeAlong(probabilities, ids, axis: -1) * valid.expandedDimensions(axis: -1).asType(.float32)
    // Per-expert totals [B, E] over the block's routed assignments.
    var totals = MLXArray.zeros([batch, experts], dtype: .float32)
    let expertIndex = MLXArray.arange(experts, dtype: .int32).reshaped(1, 1, experts)
    for slot in 0..<routes {
      let chosen = ids[0..., 0..., slot].expandedDimensions(axis: -1)
      let oneHot = expertIndex .== chosen
      let slotScores = scores[0..., 0..., slot].expandedDimensions(axis: -1)
      totals = totals + (oneHot.asType(.float32) * slotScores).sum(axis: 1)
    }
    let probs = totals / maximum(totals.sum(axis: -1, keepDims: true), MLXArray(Float(1e-9)))
    let order = argSort(-probs, axis: -1)
    let sorted = takeAlong(probs, order, axis: -1)
    let keep = (cumsum(sorted, axis: -1) - sorted) .< MLXArray(Float(coreset.topP))
    let allowed = putAlong(
      MLXArray.zeros([batch, experts], dtype: .bool), order, values: keep, axis: -1)
    let maskBlocked = broadcast(
      logicalNot(allowed).expandedDimensions(axis: 1), to: [batch, length, experts])
    return MLX.where(maskBlocked, MLXArray(-Float.infinity).asType(logits.dtype), logits)
  }
}

// MARK: - Decoder and model

final class NativeCloverMoeDecoderLayer: Module {
  let kind: NativeCloverMoeContract.LayerKind
  @ModuleInfo(key: "linear_attn") var linearAttention: NativeCloverMoeGatedDeltaNet?
  @ModuleInfo(key: "self_attn") var attention: NativeCloverMoeAttention?
  @ModuleInfo(key: "mlp") var mlp: NativeCloverMoeSparseMoE
  @ModuleInfo(key: "input_layernorm") var inputNorm: NativeQwen4ExpRMSNorm
  @ModuleInfo(key: "post_attention_layernorm") var postAttentionNorm: NativeQwen4ExpRMSNorm

  init(_ c: NativeCloverMoeContract, kind: NativeCloverMoeContract.LayerKind) {
    self.kind = kind
    _linearAttention.wrappedValue = kind == .linear ? NativeCloverMoeGatedDeltaNet(c) : nil
    _attention.wrappedValue = kind == .full ? NativeCloverMoeAttention(c) : nil
    _mlp.wrappedValue = NativeCloverMoeSparseMoE(c)
    _inputNorm.wrappedValue = NativeQwen4ExpRMSNorm(
      dimensions: c.hiddenDimensions, eps: Float(c.normEpsilon), shift: 1)
    _postAttentionNorm.wrappedValue = NativeQwen4ExpRMSNorm(
      dimensions: c.hiddenDimensions, eps: Float(c.normEpsilon), shift: 1)
    super.init()
  }

  func commit(_ x: MLXArray, cache: KVCache?) -> MLXArray {
    let hidden = inputNorm(x)
    let mixed: MLXArray
    if let linear = linearAttention {
      mixed = linear.commit(hidden, cache: cache as? ArraysCache)
    } else if let full = attention, let kv = cache as? KVCacheSimple {
      mixed = full.commit(hidden, cache: kv)
    } else {
      NativeForwardFailureLatch.recordCurrent(
        code: "provider_failure",
        message: "Clover decoder layer cache kind mismatch during commit.")
      return MLXArray.zeros(like: x)
    }
    let afterAttention = x + mixed
    let mlpInput = postAttentionNorm(afterAttention)
    return afterAttention + mlp.routed(mlpInput, valid: nil)
  }

  func preview(_ x: MLXArray, valid: MLXArray, cache: KVCache?) -> MLXArray {
    let hidden = inputNorm(x)
    let mixed: MLXArray
    if let linear = linearAttention {
      mixed = linear.preview(hidden, valid: valid, cache: cache as? ArraysCache)
    } else if let full = attention {
      mixed = full.preview(hidden, cache: cache as? KVCacheSimple)
    } else {
      NativeForwardFailureLatch.recordCurrent(
        code: "provider_failure",
        message: "Clover decoder layer cache kind mismatch during preview.")
      return MLXArray.zeros(like: x)
    }
    let afterAttention = x + mixed
    let mlpInput = postAttentionNorm(afterAttention)
    return afterAttention + mlp.routed(mlpInput, valid: valid)
  }
}

final class NativeCloverMoeTextModel: Module {
  @ModuleInfo(key: "embed_tokens") var embedding: Embedding
  @ModuleInfo(key: "layers") var layers: [NativeCloverMoeDecoderLayer]
  @ModuleInfo(key: "norm") var norm: NativeQwen4ExpRMSNorm

  init(_ c: NativeCloverMoeContract) {
    _embedding.wrappedValue = Embedding(embeddingCount: c.vocabularySize, dimensions: c.hiddenDimensions)
    _layers.wrappedValue = c.layerKinds.map { NativeCloverMoeDecoderLayer(c, kind: $0) }
    _norm.wrappedValue = NativeQwen4ExpRMSNorm(
      dimensions: c.hiddenDimensions, eps: Float(c.normEpsilon), shift: 1)
    super.init()
  }
}

/// Checkpoint namespace: `language_model.{model,lm_head}` (nested mlx-vlm spelling).
final class NativeCloverMoeLanguageModel: Module {
  @ModuleInfo(key: "model") var model: NativeCloverMoeTextModel
  @ModuleInfo(key: "lm_head") var head: Linear

  init(text: NativeCloverMoeTextModel, head: Linear) {
    _model.wrappedValue = text
    _head.wrappedValue = head
    super.init()
  }
}

/// Clover-35B-A3B-Preview text backbone (`clover_moe`): 30 Gated DeltaNet layers interleaved
/// with 10 gated full-attention layers, a 256-expert softmax MoE with a gated shared expert,
/// and block LowConfidence decoding (specs/orvlet-engine-clover-moe.md).
final class NativeCloverMoeModel: Module, LLMModel {
  let contract: NativeCloverMoeContract
  @ModuleInfo(key: "language_model") var language: Module

  init(_ c: NativeCloverMoeContract) throws {
    contract = c
    let text = NativeCloverMoeTextModel(c)
    let head = Linear(c.hiddenDimensions, c.vocabularySize, bias: false)
    _language.wrappedValue = NativeCloverMoeLanguageModel(text: text, head: head)
    super.init()
  }

  var text: NativeCloverMoeTextModel { (language as! NativeCloverMoeLanguageModel).model }
  var head: Linear { (language as! NativeCloverMoeLanguageModel).head }

  var loraLayers: [Module] { text.layers }

  /// The template's Qwen3-Coder XML function envelope (`<|tool_call><function=…>`).
  var toolCallFormat: ToolCallFormat? { .xmlFunction }

  /// Think-XML reasoning toggled by the template's `enable_thinking` flag (on by default;
  /// the generation prompt opens the span).
  var reasoningConfig: ReasoningConfig? {
    ReasoningConfig(
      startDelimiter: "<" + "think" + ">", endDelimiter: "</" + "think" + ">",
      promptStrategy: .templateFlag(key: "enable_thinking", defaultOn: true),
      isSpecialToken: true)
  }

  /// Linear layers keep a two-slot recurrent cache; full-attention layers keep an ordinary
  /// key/value cache (16-bit; the geometry refuses quantized storage for this family).
  func newCache(parameters: GenerateParameters?) throws -> [KVCache] {
    contract.layerKinds.map { kind in
      switch kind {
      case .linear: return MambaCache()
      case .full: return KVCacheSimple()
      }
    }
  }

  /// Precomputes applied norm weights in the activation dtype.
  func prepare() throws {
    var derived: [MLXArray] = []
    for case let norm as NativeQwen4ExpRMSNorm in modules() {
      derived.append(norm.prepareEffectiveWeight(dtype: norm.weight.dtype))
    }
    eval(derived)
  }

  func prepare(
    _ input: LMInput, cache: [KVCache], state: LMOutput.State?, prefill: PrefillParameters
  ) throws -> PrepareResult {
    let text = input.text
    let total = text.tokens.size
    let stepSize = prefill.resolvedStepSize()
    guard total > stepSize else { return .tokens(text) }
    var processed = 0
    try withPreparedCache(cache, lengths: text.sequenceLengths) {
      processed = try prefill.forEachChunk(total: total, reserving: 1) { range in
        _ = self.commit(text[.newAxis, range].tokens, cache: cache.isEmpty ? nil : cache)
        asyncEval(cache)
      }
      if processed > 0 { eval(cache) }
    }
    return .tokens(text[processed...])
  }

  func callAsFunction(_ inputs: MLXArray, cache: [KVCache]?) -> MLXArray {
    commit(inputs, cache: cache)
  }

  /// Causal commit forward (prefill and block replay).
  func commit(_ inputs: MLXArray, cache: [KVCache]?) -> MLXArray {
    let tokens = inputs.ndim == 1 ? inputs.expandedDimensions(axis: 0) : inputs
    precondition(tokens.ndim == 2, "Clover expects [batch, tokens] input ids")
    var hidden = text.embedding(tokens)
    for (index, layer) in text.layers.enumerated() {
      hidden = layer.commit(hidden, cache: cache?[index])
    }
    return head(text.norm(hidden))
  }

  /// Bidirectional preview forward over one block: the caches stay read-only.
  func preview(_ inputs: MLXArray, valid: MLXArray, cache: [KVCache]?) -> MLXArray {
    let tokens = inputs.ndim == 1 ? inputs.expandedDimensions(axis: 0) : inputs
    precondition(tokens.ndim == 2, "Clover expects [batch, tokens] input ids")
    var hidden = text.embedding(tokens)
    for (index, layer) in text.layers.enumerated() {
      hidden = layer.preview(hidden, valid: valid, cache: cache?[index])
    }
    return head(text.norm(hidden))
  }

  // MARK: Weights

  /// The pack already uses the nested namespace this model builds, so keys pass through;
  /// only the depthwise convolution's axis order needs normalizing. Unknown keys pass
  /// through so strict loading names them.
  func sanitize(weights: [String: MLXArray]) -> [String: MLXArray] {
    var output: [String: MLXArray] = [:]
    output.reserveCapacity(weights.count)
    for (key, value) in weights {
      if key.hasSuffix(".linear_attn.conv1d.weight"), value.ndim == 3, value.dim(-1) != 1 {
        // HF depthwise [C, 1, K] -> MLX Conv1d [C, K, 1].
        output[key] = value.movedAxis(source: 2, destination: 1)
      } else if key.hasSuffix(".linear_attn.conv_right_weight"), value.ndim == 3 {
        output[key] = value.squeezed(axis: 1)
      } else {
        output[key] = value
      }
    }
    return output
  }
}

// MARK: - Registration

/// One registration task completes before callers query the shared MLX registry or load a
/// model. Construction validates the architecture contract.
enum NativeCloverMoeArchitectureRegistration {
  private static let registration = Task {
    await LLMTypeRegistry.shared.registerModelType("clover_moe") { data in
      try NativeCloverMoeModel.make(configuration: data)
    }
  }

  static func register() async { await registration.value }
}

extension NativeCloverMoeModel {
  /// Builds the model the configuration declares, or refuses it.
  static func make(configuration data: Data) throws -> NativeCloverMoeModel {
    try NativeCloverMoeModel(NativeCloverMoeContract(data: data))
  }
}
