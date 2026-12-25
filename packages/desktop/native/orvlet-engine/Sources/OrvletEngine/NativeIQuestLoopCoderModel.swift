// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import MLXLLM
import MLXLMCommon
import MLXNN

/// Native MLX Swift port of `iquestloopcoder` (IQuest-Coder-V1-40B-Loop-Instruct, row 2987),
/// matching `mlx_lm/models/iquestloopcoder.py`.
///
/// The model runs its `num_hidden_layers` transformer blocks twice (`loop_num == 2`):
/// - Loop 1 executes global causal attention and writes into `num_hidden_layers` full `KVCacheSimple` caches.
/// - Loop 2 queries both Loop 1's global `(k1, v1)` and a local `RotatingKVCache(maxSize: loop_window_size)`
///   and mixes them per head via `sigmoid(query @ weight^T + bias)` from `model.gate_projections.{i}`.
struct IQuestLoopCoderConfiguration: Codable, Sendable {
  let modelType: String
  let hiddenSize: Int
  let hiddenLayers: Int
  let intermediateSize: Int
  let attentionHeads: Int
  let kvHeads: Int
  let headDim: Int
  let rmsNormEps: Float
  let vocabularySize: Int
  let maxPositionEmbeddings: Int
  let attentionBias: Bool
  let mlpBias: Bool
  let ropeTheta: Float
  let ropeScaling: [String: StringOrNumber]?
  let tieWordEmbeddings: Bool
  let loopNum: Int
  let loopWindowSize: Int

  enum CodingKeys: String, CodingKey {
    case modelType = "model_type"
    case hiddenSize = "hidden_size"
    case hiddenLayers = "num_hidden_layers"
    case intermediateSize = "intermediate_size"
    case attentionHeads = "num_attention_heads"
    case kvHeads = "num_key_value_heads"
    case headDim = "head_dim"
    case rmsNormEps = "rms_norm_eps"
    case vocabularySize = "vocab_size"
    case maxPositionEmbeddings = "max_position_embeddings"
    case attentionBias = "attention_bias"
    case mlpBias = "mlp_bias"
    case ropeTheta = "rope_theta"
    case ropeScaling = "rope_scaling"
    case tieWordEmbeddings = "tie_word_embeddings"
    case loopNum = "loop_num"
    case loopWindowSize = "loop_window_size"
  }

  init(from decoder: Decoder) throws {
    let c = try decoder.container(keyedBy: CodingKeys.self)
    modelType = try c.decodeIfPresent(String.self, forKey: .modelType) ?? "iquestloopcoder"
    hiddenSize = try c.decode(Int.self, forKey: .hiddenSize)
    hiddenLayers = try c.decode(Int.self, forKey: .hiddenLayers)
    intermediateSize = try c.decode(Int.self, forKey: .intermediateSize)
    attentionHeads = try c.decode(Int.self, forKey: .attentionHeads)
    kvHeads = try c.decodeIfPresent(Int.self, forKey: .kvHeads) ?? attentionHeads
    headDim = try c.decodeIfPresent(Int.self, forKey: .headDim) ?? (hiddenSize / max(1, attentionHeads))
    rmsNormEps = try c.decodeIfPresent(Float.self, forKey: .rmsNormEps) ?? 1e-5
    vocabularySize = try c.decode(Int.self, forKey: .vocabularySize)
    maxPositionEmbeddings = try c.decodeIfPresent(Int.self, forKey: .maxPositionEmbeddings) ?? 131_072
    attentionBias = try c.decodeIfPresent(Bool.self, forKey: .attentionBias) ?? false
    mlpBias = try c.decodeIfPresent(Bool.self, forKey: .mlpBias) ?? false
    ropeTheta = try c.decodeIfPresent(Float.self, forKey: .ropeTheta) ?? 500_000.0
    ropeScaling = try c.decodeIfPresent([String: StringOrNumber].self, forKey: .ropeScaling)
    tieWordEmbeddings = try c.decodeIfPresent(Bool.self, forKey: .tieWordEmbeddings) ?? false
    loopNum = try c.decodeIfPresent(Int.self, forKey: .loopNum) ?? 2
    loopWindowSize = try c.decodeIfPresent(Int.self, forKey: .loopWindowSize) ?? 64
    guard loopNum == 2 else {
      throw CoreFailure(code: "invalid_input",
        message: "iquestloopcoder supports loop_num == 2 only; this checkpoint declares loop_num == \(loopNum).")
    }
    guard hiddenLayers > 0, attentionHeads > 0, kvHeads > 0, headDim > 0, vocabularySize > 0, loopWindowSize > 0 else {
      throw CoreFailure(code: "invalid_input",
        message: "iquestloopcoder config.json has invalid non-positive model or loop dimensions.")
    }
  }
}

final class IQuestLoopGateProjection: Module {
  let numHeads: Int
  let headDim: Int
  var weight: MLXArray
  var bias: MLXArray

  init(numHeads: Int, headDim: Int) {
    self.numHeads = numHeads
    self.headDim = headDim
    self.weight = MLXArray.zeros([numHeads, headDim])
    self.bias = MLXArray.zeros([numHeads])
  }

  /// Computes per-head sigmoid gate `sigmoid(query @ weight^T + bias)` with output shape `[B, H, L, 1]`.
  func callAsFunction(_ query: MLXArray) -> MLXArray {
    // query: [B, H, L, D]; weight: [H, D] -> [H, D, 1]; matmul -> [B, H, L, 1]
    let projected = matmul(query, weight.reshaped(numHeads, headDim, 1))
    let gateLogits = projected + bias.reshaped(1, numHeads, 1, 1)
    return sigmoid(gateLogits)
  }
}

private final class IQuestLoopAttention: Module {
  let args: IQuestLoopCoderConfiguration
  let scale: Float

  @ModuleInfo(key: "q_proj") var wq: Linear
  @ModuleInfo(key: "k_proj") var wk: Linear
  @ModuleInfo(key: "v_proj") var wv: Linear
  @ModuleInfo(key: "o_proj") var wo: Linear

  let rope: RoPELayer

  init(_ args: IQuestLoopCoderConfiguration) {
    self.args = args
    let headDim = args.headDim
    self.scale = pow(Float(headDim), -0.5)
    self._wq.wrappedValue = Linear(args.hiddenSize, args.attentionHeads * headDim, bias: args.attentionBias)
    self._wk.wrappedValue = Linear(args.hiddenSize, args.kvHeads * headDim, bias: args.attentionBias)
    self._wv.wrappedValue = Linear(args.hiddenSize, args.kvHeads * headDim, bias: args.attentionBias)
    self._wo.wrappedValue = Linear(args.attentionHeads * headDim, args.hiddenSize, bias: args.attentionBias)
    self.rope = initializeRope(
      dims: headDim,
      base: args.ropeTheta,
      traditional: false,
      scalingConfig: args.ropeScaling,
      maxPositionEmbeddings: args.maxPositionEmbeddings
    )
  }

  func qkv(_ x: MLXArray, offset: RoPEOffset) -> (MLXArray, MLXArray, MLXArray) {
    let (B, L) = (x.dim(0), x.dim(1))
    var queries = wq(x).reshaped(B, L, args.attentionHeads, args.headDim).transposed(0, 2, 1, 3)
    var keys = wk(x).reshaped(B, L, args.kvHeads, args.headDim).transposed(0, 2, 1, 3)
    let values = wv(x).reshaped(B, L, args.kvHeads, args.headDim).transposed(0, 2, 1, 3)
    queries = applyRotaryPosition(rope, to: queries, offset: offset)
    keys = applyRotaryPosition(rope, to: keys, offset: offset)
    return (queries, keys, values)
  }

  func projectOutput(_ attn: MLXArray, batch: Int, length: Int) -> MLXArray {
    wo(attn.transposed(0, 2, 1, 3).reshaped(batch, length, -1))
  }
}

private final class IQuestLoopMLP: Module, UnaryLayer {
  @ModuleInfo(key: "gate_proj") var gate: Linear
  @ModuleInfo(key: "up_proj") var up: Linear
  @ModuleInfo(key: "down_proj") var down: Linear

  init(_ args: IQuestLoopCoderConfiguration) {
    self._gate.wrappedValue = Linear(args.hiddenSize, args.intermediateSize, bias: args.mlpBias)
    self._up.wrappedValue = Linear(args.hiddenSize, args.intermediateSize, bias: args.mlpBias)
    self._down.wrappedValue = Linear(args.intermediateSize, args.hiddenSize, bias: args.mlpBias)
  }

  func callAsFunction(_ x: MLXArray) -> MLXArray {
    down(silu(gate(x)) * up(x))
  }
}

private final class IQuestLoopTransformerBlock: Module {
  @ModuleInfo(key: "self_attn") var attention: IQuestLoopAttention
  let mlp: IQuestLoopMLP
  @ModuleInfo(key: "input_layernorm") var inputLayerNorm: RMSNorm
  @ModuleInfo(key: "post_attention_layernorm") var postAttentionLayerNorm: RMSNorm

  init(_ args: IQuestLoopCoderConfiguration) {
    self._attention.wrappedValue = IQuestLoopAttention(args)
    self.mlp = IQuestLoopMLP(args)
    self._inputLayerNorm.wrappedValue = RMSNorm(dimensions: args.hiddenSize, eps: args.rmsNormEps)
    self._postAttentionLayerNorm.wrappedValue = RMSNorm(dimensions: args.hiddenSize, eps: args.rmsNormEps)
  }
}

final class IQuestLoopCoderInner: Module {
  @ModuleInfo(key: "embed_tokens") var embedTokens: Embedding
  fileprivate let layers: [IQuestLoopTransformerBlock]
  let norm: RMSNorm
  @ModuleInfo(key: "gate_projections") var gateProjections: [IQuestLoopGateProjection]
  let loopWindowSize: Int

  init(_ args: IQuestLoopCoderConfiguration) {
    precondition(args.loopNum == 2 && args.vocabularySize > 0)
    self._embedTokens.wrappedValue = Embedding(embeddingCount: args.vocabularySize, dimensions: args.hiddenSize)
    self.layers = (0..<args.hiddenLayers).map { _ in IQuestLoopTransformerBlock(args) }
    self.norm = RMSNorm(dimensions: args.hiddenSize, eps: args.rmsNormEps)
    self._gateProjections.wrappedValue = (0..<args.hiddenLayers).map { _ in
      IQuestLoopGateProjection(numHeads: args.attentionHeads, headDim: args.headDim)
    }
    self.loopWindowSize = args.loopWindowSize
  }

  func callAsFunction(_ inputs: MLXArray, cache: [KVCache]? = nil) -> MLXArray {
    let (B, L) = (inputs.dim(0), inputs.dim(1))
    var h = embedTokens(inputs)
    let layerCount = layers.count
    if let cache {
      precondition(cache.count == 2 * layerCount,
        "IQuestLoopCoder expects 2 * num_hidden_layers KV caches, got \(cache.count).")
    }

    let mask = createAttentionMask(h: h, cache: cache?.first)
    let windowMask = createAttentionMask(
      h: h,
      cache: cache.map { $0[layerCount] },
      windowSize: loopWindowSize
    )

    var loop1KV: [(MLXArray, MLXArray)] = []
    loop1KV.reserveCapacity(layerCount)

    // Loop 1: global causal attention across all layers, populating the first N caches.
    for i in 0..<layerCount {
      let layer = layers[i]
      let c1 = cache?[i]
      let hNorm = layer.inputLayerNorm(h)
      let offset = c1?.ropeOffset ?? .scalar(0)
      var (q1, k1, v1) = layer.attention.qkv(hNorm, offset: offset)
      if let c1 {
        (k1, v1) = c1.update(keys: k1, values: v1)
      }
      loop1KV.append((k1, v1))
      let attn1 = MLXFast.scaledDotProductAttention(
        queries: q1, keys: k1, values: v1, scale: layer.attention.scale, mask: mask
      )
      h = h + layer.attention.projectOutput(attn1, batch: B, length: L)
      h = h + layer.mlp(layer.postAttentionLayerNorm(h))
    }

    // Loop 2: gated blend of Loop 1 global K/V and local rotating-window K/V.
    for i in 0..<layerCount {
      let layer = layers[i]
      let gateProj = gateProjections[i]
      let c2 = cache?[layerCount + i]
      let (k1, v1) = loop1KV[i]
      let hNorm = layer.inputLayerNorm(h)
      let offset = c2?.ropeOffset ?? .scalar(0)
      var (q2, k2, v2) = layer.attention.qkv(hNorm, offset: offset)
      let gate = gateProj(q2)
      let attnGlobal = MLXFast.scaledDotProductAttention(
        queries: q2, keys: k1, values: v1, scale: layer.attention.scale, mask: mask
      )
      if let c2 {
        (k2, v2) = c2.update(keys: k2, values: v2)
      }
      let attnLocal = MLXFast.scaledDotProductAttention(
        queries: q2, keys: k2, values: v2, scale: layer.attention.scale, mask: windowMask
      )
      let one = MLXArray(Float(1.0)).asType(gate.dtype)
      let mixed = gate * attnGlobal + (one - gate) * attnLocal
      h = h + layer.attention.projectOutput(mixed, batch: B, length: L)
      h = h + layer.mlp(layer.postAttentionLayerNorm(h))
    }

    return norm(h)
  }
}

final class IQuestLoopCoderModel: Module, LLMModel, KVCacheDimensionProvider, LoRAModel {
  let vocabularySize: Int
  let kvHeads: [Int]
  let model: IQuestLoopCoderInner
  @ModuleInfo(key: "lm_head") var lmHead: Linear?
  let args: IQuestLoopCoderConfiguration

  var loraLayers: [Module] { model.layers }

  init(_ args: IQuestLoopCoderConfiguration) {
    self.args = args
    self.vocabularySize = args.vocabularySize
    self.kvHeads = Array(repeating: args.kvHeads, count: 2 * args.hiddenLayers)
    self.model = IQuestLoopCoderInner(args)
    if !args.tieWordEmbeddings {
      self._lmHead.wrappedValue = Linear(args.hiddenSize, args.vocabularySize, bias: false)
    }
  }

  func callAsFunction(_ inputs: MLXArray, cache: [KVCache]?) -> MLXArray {
    let out = model(inputs, cache: cache)
    if let lmHead { return lmHead(out) }
    return model.embedTokens.asLinear(out)
  }

  func sanitize(weights: [String: MLXArray]) -> [String: MLXArray] {
    weights.filter { key, _ in
      !key.contains("rotary_emb.inv_freq")
        && (!args.tieWordEmbeddings || !key.hasPrefix("lm_head."))
    }
  }

  func newCache(parameters: GenerateParameters?) throws -> [KVCache] {
    let full: [KVCache] = (0..<args.hiddenLayers).map { _ in KVCacheSimple() }
    let local: [KVCache] = (0..<args.hiddenLayers).map { _ in
      RotatingKVCache(maxSize: args.loopWindowSize, keep: 0)
    }
    return full + local
  }
}
