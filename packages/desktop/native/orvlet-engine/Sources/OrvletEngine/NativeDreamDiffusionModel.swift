// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Native MLX Swift port of Dream / DiffuCoder-7B (`DreamModel`, bidirectional non-causal
// transformer backbone) for iterative denoising diffusion decoding
// (specs/orvlet-engine-dream-diffusion-row-2988.md).
// Upstream reference: apple/DiffuCoder-7B-cpGRPO modeling_dream.py (Apache-2.0).

import Foundation
import MLX
import MLXLLM
import MLXLMCommon
import MLXNN

/// Minimal bidirectional forwarding surface shared by `NativeDreamDiffusionModel` and synthetic
/// CPU test models driving `NativeDreamDiffusionMachine`.
protocol NativeDreamDiffusionForwarding: AnyObject {
  var contract: NativeDreamDiffusionContract { get }
  /// Full bidirectional (non-causal) forward pass returning unshifted logits `[1, L, V]`.
  func forwardBidirectional(_ inputs: MLXArray) -> MLXArray
}

// MARK: - Bidirectional self-attention

/// Full bidirectional grouped-query self-attention (`is_causal = False` in `modeling_dream.py`):
/// Q/K/V projections carry biases, `o_proj` has no bias, standard NeoX RoPE is applied over the
/// full canvas (`offset: 0`), and attention uses `mask: .none` so every position attends to both
/// left and right context.
final class NativeDreamAttention: Module {
  let heads: Int
  let kvHeads: Int
  let headDim: Int
  let ropeTheta: Float
  let scale: Float

  @ModuleInfo(key: "q_proj") var queryProjection: Linear
  @ModuleInfo(key: "k_proj") var keyProjection: Linear
  @ModuleInfo(key: "v_proj") var valueProjection: Linear
  @ModuleInfo(key: "o_proj") var outputProjection: Linear

  init(_ contract: NativeDreamDiffusionContract) {
    heads = contract.attentionHeads
    kvHeads = contract.kvHeads
    headDim = contract.headDim
    ropeTheta = Float(contract.ropeTheta)
    scale = pow(Float(contract.headDim), -0.5)
    _queryProjection.wrappedValue = Linear(contract.hiddenSize, heads * headDim, bias: true)
    _keyProjection.wrappedValue = Linear(contract.hiddenSize, kvHeads * headDim, bias: true)
    _valueProjection.wrappedValue = Linear(contract.hiddenSize, kvHeads * headDim, bias: true)
    _outputProjection.wrappedValue = Linear(heads * headDim, contract.hiddenSize, bias: false)
    super.init()
  }

  func callAsFunction(_ x: MLXArray) -> MLXArray {
    let batch = x.dim(0)
    let length = x.dim(1)
    var queries = queryProjection(x)
      .reshaped(batch, length, heads, headDim)
      .transposed(0, 2, 1, 3)
    var keys = keyProjection(x)
      .reshaped(batch, length, kvHeads, headDim)
      .transposed(0, 2, 1, 3)
    let values = valueProjection(x)
      .reshaped(batch, length, kvHeads, headDim)
      .transposed(0, 2, 1, 3)

    queries = MLXFast.RoPE(
      queries, dimensions: headDim, traditional: false, base: ropeTheta, scale: 1, offset: 0)
    keys = MLXFast.RoPE(
      keys, dimensions: headDim, traditional: false, base: ropeTheta, scale: 1, offset: 0)

    let attended = MLXFast.scaledDotProductAttention(
      queries: queries, keys: keys, values: values, scale: scale, mask: .none)
    let merged = attended.transposed(0, 2, 1, 3).reshaped(batch, length, -1)
    return outputProjection(merged)
  }
}

// MARK: - SwiGLU MLP

final class NativeDreamMLP: Module, UnaryLayer {
  @ModuleInfo(key: "gate_proj") var gate: Linear
  @ModuleInfo(key: "up_proj") var up: Linear
  @ModuleInfo(key: "down_proj") var down: Linear

  init(_ contract: NativeDreamDiffusionContract) {
    _gate.wrappedValue = Linear(contract.hiddenSize, contract.intermediateSize, bias: false)
    _up.wrappedValue = Linear(contract.hiddenSize, contract.intermediateSize, bias: false)
    _down.wrappedValue = Linear(contract.intermediateSize, contract.hiddenSize, bias: false)
    super.init()
  }

  func callAsFunction(_ x: MLXArray) -> MLXArray {
    down(silu(gate(x)) * up(x))
  }
}

// MARK: - Decoder layer & base model

final class NativeDreamDecoderLayer: Module {
  @ModuleInfo(key: "self_attn") var attention: NativeDreamAttention
  @ModuleInfo(key: "mlp") var mlp: NativeDreamMLP
  @ModuleInfo(key: "input_layernorm") var inputLayerNorm: RMSNorm
  @ModuleInfo(key: "post_attention_layernorm") var postAttentionLayerNorm: RMSNorm

  init(_ contract: NativeDreamDiffusionContract) {
    _attention.wrappedValue = NativeDreamAttention(contract)
    _mlp.wrappedValue = NativeDreamMLP(contract)
    _inputLayerNorm.wrappedValue = RMSNorm(
      dimensions: contract.hiddenSize, eps: Float(contract.rmsNormEps))
    _postAttentionLayerNorm.wrappedValue = RMSNorm(
      dimensions: contract.hiddenSize, eps: Float(contract.rmsNormEps))
    super.init()
  }

  func callAsFunction(_ x: MLXArray) -> MLXArray {
    let h = x + attention(inputLayerNorm(x))
    return h + mlp(postAttentionLayerNorm(h))
  }
}

final class NativeDreamBaseModel: Module {
  @ModuleInfo(key: "embed_tokens") var embedTokens: Embedding
  @ModuleInfo(key: "layers") var layers: [NativeDreamDecoderLayer]
  @ModuleInfo(key: "norm") var norm: RMSNorm

  init(_ contract: NativeDreamDiffusionContract) {
    _embedTokens.wrappedValue = Embedding(
      embeddingCount: contract.vocabularySize, dimensions: contract.hiddenSize)
    _layers.wrappedValue = (0..<contract.layerCount).map { _ in NativeDreamDecoderLayer(contract) }
    _norm.wrappedValue = RMSNorm(dimensions: contract.hiddenSize, eps: Float(contract.rmsNormEps))
    super.init()
  }

  func callAsFunction(_ tokens: MLXArray) -> MLXArray {
    var hidden = embedTokens(tokens)
    for layer in layers {
      hidden = layer(hidden)
    }
    return norm(hidden)
  }
}

// MARK: - Dream / DiffuCoder diffusion model

/// Native Dream / DiffuCoder-7B diffusion language model (`model_type: "Dream"` / `"dream"`).
/// Uses full bidirectional self-attention and keeps no autoregressive KV cache across steps.
final class NativeDreamDiffusionModel: Module, LLMModel, KVCacheDimensionProvider, LoRAModel,
  NativeDreamDiffusionForwarding
{
  let contract: NativeDreamDiffusionContract
  @ModuleInfo(key: "model") var model: NativeDreamBaseModel
  @ModuleInfo(key: "lm_head") var lmHead: Linear?

  init(_ contract: NativeDreamDiffusionContract) {
    self.contract = contract
    _model.wrappedValue = NativeDreamBaseModel(contract)
    _lmHead.wrappedValue = contract.tieWordEmbeddings
      ? nil
      : Linear(contract.hiddenSize, contract.vocabularySize, bias: false)
    super.init()
  }

  var kvHeads: [Int] { [Int](repeating: contract.kvHeads, count: contract.layerCount) }
  var loraLayers: [Module] { model.layers }

  /// DiffuCoder-7B uses the Qwen2.5 ChatML `<tool_call>\n{"name": ..., "arguments": ...}\n</tool_call>`
  /// envelope (JSON tool call format).
  var toolCallFormat: ToolCallFormat? { .json }

  /// Bidirectional iterative denoising recomputes full-canvas attention each step and keeps no
  /// autoregressive KV cache.
  func newCache(parameters: GenerateParameters?) -> [KVCache] { [] }

  func forwardBidirectional(_ inputs: MLXArray) -> MLXArray {
    let tokens = inputs.ndim == 1 ? inputs.expandedDimensions(axis: 0) : inputs
    precondition(tokens.ndim == 2, "Dream expects [batch, tokens] input ids")
    let hidden = model(tokens)
    if let lmHead {
      return lmHead(hidden)
    }
    return model.embedTokens.asLinear(hidden)
  }

  /// Dream / DiffuCoder shifted-logit alignment (`generation_utils.py:411`):
  /// `logits = cat([rawLogits[:, :1, :], rawLogits[:, :-1, :]], axis: 1)` so position `p >= 1`
  /// is predicted from hidden state `p - 1`.
  static func shiftedLogits(_ rawLogits: MLXArray) -> MLXArray {
    precondition(rawLogits.ndim == 3, "Dream shiftedLogits expects [batch, seq, vocab]")
    let length = rawLogits.dim(1)
    guard length > 1 else { return rawLogits }
    return concatenated(
      [rawLogits[0..., 0..<1, 0...], rawLogits[0..., 0..<(length - 1), 0...]],
      axis: 1)
  }

  func callAsFunction(_ inputs: MLXArray, cache: [KVCache]?) -> MLXArray {
    forwardBidirectional(inputs)
  }

  func sanitize(weights: [String: MLXArray]) -> [String: MLXArray] {
    var sanitized: [String: MLXArray] = [:]
    sanitized.reserveCapacity(weights.count)
    for (key, value) in weights {
      if key.contains("self_attn.rotary_emb.inv_freq") {
        continue
      }
      if contract.tieWordEmbeddings && (key == "lm_head.weight" || key.hasPrefix("lm_head.")) {
        continue
      }
      sanitized[key] = value
    }
    return sanitized
  }
}

// MARK: - Registration

/// Registers both `"Dream"` (exact checkpoint spelling in DiffuCoder-7B) and `"dream"` in
/// `LLMTypeRegistry.shared`. Construction strictly validates `NativeDreamDiffusionContract`.
enum NativeDreamDiffusionArchitectureRegistration {
  private static let registration = Task {
    for modelType in ["Dream", "dream"] {
      await LLMTypeRegistry.shared.registerModelType(modelType) { data in
        try NativeDreamDiffusionModel.make(configuration: data)
      }
    }
  }

  static func register() async { await registration.value }
}

extension NativeDreamDiffusionModel {
  static func make(configuration data: Data) throws -> NativeDreamDiffusionModel {
    try NativeDreamDiffusionModel(NativeDreamDiffusionContract(data: data))
  }
}
