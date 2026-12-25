// SPDX-License-Identifier: MIT
// Copyright © 2023 Apple Inc. Copyright 2026 Orvlet contributors.
// Swift adaptation of mlx-lm's qwen2_moe.py, using public MLX Swift primitives.
//
// Permission is hereby granted, free of charge, to any person obtaining a copy
// of this software and associated documentation files (the "Software"), to deal
// in the Software without restriction, including without limitation the rights
// to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
// copies of the Software, and to permit persons to whom the Software is
// furnished to do so, subject to the following conditions:
// The above copyright notice and this permission notice shall be included in all
// copies or substantial portions of the Software.
// THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
// IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
// FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
// AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
// LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
// OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
// SOFTWARE.

import Foundation
import MLX
import MLXLLM
import MLXLMCommon
import MLXNN

struct NativeQwen2MoEConfiguration {
  let hiddenSize: Int, hiddenLayers: Int, intermediateSize: Int, attentionHeads: Int
  let kvHeads: Int, headDimension: Int, vocabularySize: Int, numExperts: Int, topK: Int
  let expertSize: Int, sharedExpertSize: Int, sparseStep: Int, denseLayers: Set<Int>
  let epsilon: Float, ropeTheta: Float, ropeScale: Float
  let normalizeTopK: Bool, tiedEmbeddings: Bool, qkvBias: Bool, ropeTraditional: Bool

  init(data: Data) throws {
    guard let value = try JSONSerialization.jsonObject(with: data) as? [String: Any],
      value["model_type"] as? String == "qwen2_moe" else { throw Self.invalid("Expected qwen2_moe configuration.") }
    func integer(_ name: String, default fallback: Int? = nil, maximum: Int = 1_048_576) throws -> Int {
      guard let number = value[name] as? Int ?? fallback, number > 0, number <= maximum else {
        throw Self.invalid("Qwen2 MoE requires a positive \(name) no larger than \(maximum).")
      }
      return number
    }
    hiddenSize = try integer("hidden_size", maximum: 65_536)
    hiddenLayers = try integer("num_hidden_layers", maximum: 1024)
    intermediateSize = try integer("intermediate_size")
    attentionHeads = try integer("num_attention_heads", maximum: 1024)
    kvHeads = try integer("num_key_value_heads", default: attentionHeads, maximum: 1024)
    guard hiddenSize % attentionHeads == 0, attentionHeads % kvHeads == 0 else {
      throw Self.invalid("Qwen2 MoE attention dimensions must divide evenly.")
    }
    headDimension = try integer("head_dim", default: hiddenSize / attentionHeads, maximum: 4096)
    guard headDimension % 2 == 0 else { throw Self.invalid("Qwen2 MoE requires an even rotary head dimension.") }
    vocabularySize = try integer("vocab_size", maximum: 4_194_304)
    numExperts = try integer("num_experts", maximum: 4096)
    topK = try integer("num_experts_per_tok", maximum: numExperts)
    expertSize = try integer("moe_intermediate_size")
    sharedExpertSize = try integer("shared_expert_intermediate_size")
    sparseStep = try integer("decoder_sparse_step", default: 1, maximum: hiddenLayers)
    let dense = value["mlp_only_layers"] as? [Int] ?? []
    for index in dense where !(0..<hiddenLayers).contains(index) {
      throw Self.invalid("Qwen2 MoE dense layer indexes must name existing layers.")
    }
    denseLayers = Set(dense)
    epsilon = (value["rms_norm_eps"] as? NSNumber)?.floatValue ?? 1e-6
    let rotary = value["rope_parameters"] as? [String: Any] ?? value["rope_scaling"] as? [String: Any]
    ropeTheta = (rotary?["rope_theta"] as? NSNumber)?.floatValue ?? (value["rope_theta"] as? NSNumber)?.floatValue ?? 1_000_000
    let rotaryType = rotary?["rope_type"] as? String ?? rotary?["type"] as? String ?? "default"
    guard ["default", "linear"].contains(rotaryType) else {
      throw Self.invalid("Qwen2 MoE does not implement this rotary scaling variant: \(rotaryType).")
    }
    let factor = (rotary?["factor"] as? NSNumber)?.floatValue ?? 1
    guard epsilon.isFinite, epsilon > 0, ropeTheta.isFinite, ropeTheta > 0, factor.isFinite, factor > 0 else {
      throw Self.invalid("Qwen2 MoE normalization and rotary parameters must be finite and positive.")
    }
    ropeScale = rotaryType == "linear" ? 1 / factor : 1
    normalizeTopK = value["norm_topk_prob"] as? Bool ?? false
    tiedEmbeddings = value["tie_word_embeddings"] as? Bool ?? false
    qkvBias = value["qkv_bias"] as? Bool ?? true
    ropeTraditional = value["rope_traditional"] as? Bool ?? false
    guard value["use_sliding_window"] as? Bool != true,
      !(value["layer_types"] as? [String] ?? []).contains(where: { $0 != "full_attention" }),
      (value["hidden_act"] as? String ?? "silu") == "silu" else {
      throw Self.invalid("Qwen2 MoE requires full attention and the SiLU activation.")
    }
  }

  func sparse(layer: Int) -> Bool { !denseLayers.contains(layer) && (layer + 1) % sparseStep == 0 }
  private static func invalid(_ message: String) -> CoreFailure { .init(code: "invalid_model", message: message) }
}

private final class NativeQwen2MoEAttention: Module {
  let config: NativeQwen2MoEConfiguration
  let rope: RoPE
  @ModuleInfo(key: "q_proj") var query: Linear
  @ModuleInfo(key: "k_proj") var key: Linear
  @ModuleInfo(key: "v_proj") var value: Linear
  @ModuleInfo(key: "o_proj") var output: Linear

  init(_ config: NativeQwen2MoEConfiguration) {
    self.config = config
    _query.wrappedValue = Linear(config.hiddenSize, config.attentionHeads * config.headDimension, bias: config.qkvBias)
    _key.wrappedValue = Linear(config.hiddenSize, config.kvHeads * config.headDimension, bias: config.qkvBias)
    _value.wrappedValue = Linear(config.hiddenSize, config.kvHeads * config.headDimension, bias: config.qkvBias)
    _output.wrappedValue = Linear(config.attentionHeads * config.headDimension, config.hiddenSize, bias: false)
    rope = RoPE(dimensions: config.headDimension, traditional: config.ropeTraditional,
      base: config.ropeTheta, scale: config.ropeScale)
  }

  func callAsFunction(_ input: MLXArray, mask: MLXFast.ScaledDotProductAttentionMaskMode, cache: KVCache?) -> MLXArray {
    let batch = input.dim(0), length = input.dim(1)
    let queries = applyRotaryPosition(rope,
      to: query(input).reshaped(batch, length, config.attentionHeads, -1).transposed(0, 2, 1, 3), offset: cache?.ropeOffset)
    let keys = applyRotaryPosition(rope,
      to: key(input).reshaped(batch, length, config.kvHeads, -1).transposed(0, 2, 1, 3), offset: cache?.ropeOffset)
    let values = value(input).reshaped(batch, length, config.kvHeads, -1).transposed(0, 2, 1, 3)
    let attended = attentionWithCacheUpdate(queries: queries, keys: keys, values: values,
      cache: cache, scale: pow(Float(config.headDimension), -0.5), mask: mask)
    return output(attended.transposed(0, 2, 1, 3).reshaped(batch, length, -1))
  }
}

private final class NativeQwen2MoEDense: Module, UnaryLayer {
  @ModuleInfo(key: "gate_proj") var gate: Linear
  @ModuleInfo(key: "up_proj") var up: Linear
  @ModuleInfo(key: "down_proj") var down: Linear
  init(dimensions: Int, hidden: Int) {
    _gate.wrappedValue = Linear(dimensions, hidden, bias: false)
    _up.wrappedValue = Linear(dimensions, hidden, bias: false)
    _down.wrappedValue = Linear(hidden, dimensions, bias: false)
  }
  func callAsFunction(_ input: MLXArray) -> MLXArray { down(silu(gate(input)) * up(input)) }
}

final class NativeQwen2MoESparse: Module, UnaryLayer {
  let config: NativeQwen2MoEConfiguration
  @ModuleInfo var gate: Linear
  @ModuleInfo(key: "switch_mlp") var experts: SwitchGLU
  @ModuleInfo(key: "shared_expert") private var shared: NativeQwen2MoEDense
  @ModuleInfo(key: "shared_expert_gate") var sharedGate: Linear
  init(_ config: NativeQwen2MoEConfiguration) {
    self.config = config
    _gate.wrappedValue = Linear(config.hiddenSize, config.numExperts, bias: false)
    _experts.wrappedValue = SwitchGLU(inputDims: config.hiddenSize, hiddenDims: config.expertSize, numExperts: config.numExperts)
    _shared.wrappedValue = NativeQwen2MoEDense(dimensions: config.hiddenSize, hidden: config.sharedExpertSize)
    _sharedGate.wrappedValue = Linear(config.hiddenSize, 1, bias: false)
  }
  func callAsFunction(_ input: MLXArray) -> MLXArray {
    let logits = gate(input)
    let probabilities = MLX.softmax(logits.asType(.float32), axis: -1, precise: true)
    let indices = MLX.argPartition(-probabilities, kth: config.topK - 1, axis: -1)[.ellipsis, ..<config.topK]
    var scores = MLX.takeAlong(probabilities, indices, axis: -1)
    if config.normalizeTopK { scores = scores / MLX.sum(scores, axis: -1, keepDims: true) }
    let routed = MLX.sum(experts(input, indices) * scores.asType(input.dtype).expandedDimensions(axis: -1), axis: -2)
    return routed + sigmoid(sharedGate(input)) * shared(input)
  }
}

private final class NativeQwen2MoELayer: Module {
  @ModuleInfo(key: "self_attn") var attention: NativeQwen2MoEAttention
  @ModuleInfo(key: "input_layernorm") var inputNorm: RMSNorm
  @ModuleInfo(key: "post_attention_layernorm") var postNorm: RMSNorm
  let mlp: UnaryLayer
  init(_ config: NativeQwen2MoEConfiguration, index: Int) {
    _attention.wrappedValue = NativeQwen2MoEAttention(config)
    _inputNorm.wrappedValue = RMSNorm(dimensions: config.hiddenSize, eps: config.epsilon)
    _postNorm.wrappedValue = RMSNorm(dimensions: config.hiddenSize, eps: config.epsilon)
    mlp = config.sparse(layer: index) ? NativeQwen2MoESparse(config)
      : NativeQwen2MoEDense(dimensions: config.hiddenSize, hidden: config.intermediateSize)
  }
  func callAsFunction(_ input: MLXArray, mask: MLXFast.ScaledDotProductAttentionMaskMode, cache: KVCache?) -> MLXArray {
    let residual = input + attention(inputNorm(input), mask: mask, cache: cache)
    return residual + mlp(postNorm(residual))
  }
}

private final class NativeQwen2MoEInner: Module {
  @ModuleInfo(key: "embed_tokens") var embeddings: Embedding
  let layers: [NativeQwen2MoELayer]
  let norm: RMSNorm
  init(_ config: NativeQwen2MoEConfiguration) {
    _embeddings.wrappedValue = Embedding(embeddingCount: config.vocabularySize, dimensions: config.hiddenSize)
    layers = (0..<config.hiddenLayers).map { NativeQwen2MoELayer(config, index: $0) }
    norm = RMSNorm(dimensions: config.hiddenSize, eps: config.epsilon)
  }
  func callAsFunction(_ input: MLXArray, cache: [KVCache]?) -> MLXArray {
    var hidden = embeddings(input)
    let mask = createAttentionMask(h: hidden, cache: cache?.first)
    for (index, layer) in layers.enumerated() { hidden = layer(hidden, mask: mask, cache: cache?[index]) }
    return norm(hidden)
  }
}

final class NativeQwen2MoEModel: Module, LLMModel, KVCacheDimensionProvider, LoRAModel {
  let configuration: NativeQwen2MoEConfiguration
  let vocabularySize: Int
  let kvHeads: [Int]
  private let model: NativeQwen2MoEInner
  @ModuleInfo(key: "lm_head") var head: Linear?
  var loraLayers: [Module] { model.layers }

  init(_ configuration: NativeQwen2MoEConfiguration) {
    self.configuration = configuration
    vocabularySize = configuration.vocabularySize
    kvHeads = Array(repeating: configuration.kvHeads, count: configuration.hiddenLayers)
    model = NativeQwen2MoEInner(configuration)
    if !configuration.tiedEmbeddings { _head.wrappedValue = Linear(configuration.hiddenSize, configuration.vocabularySize, bias: false) }
  }
  func callAsFunction(_ inputs: MLXArray, cache: [KVCache]?) -> MLXArray {
    let hidden = model(inputs, cache: cache)
    return head?(hidden) ?? model.embeddings.asLinear(hidden)
  }
  func sanitize(weights: [String: MLXArray]) -> [String: MLXArray] {
    var result = weights.filter { !$0.key.hasSuffix(".rotary_emb.inv_freq") }
    if configuration.tiedEmbeddings { result = result.filter { !$0.key.hasPrefix("lm_head.") } }
    for layer in 0..<configuration.hiddenLayers where configuration.sparse(layer: layer) {
      let prefix = "model.layers.\(layer).mlp"
      // Preserve incomplete or conflicting sets. Strict parameter loading then reports them.
      for projection in ["gate_proj", "up_proj", "down_proj"] {
        for suffix in ["weight", "scales", "biases"] {
          let target = "\(prefix).switch_mlp.\(projection).\(suffix)"
          let source = (0..<configuration.numExperts).map { "\(prefix).experts.\($0).\(projection).\(suffix)" }
          let tensors = source.compactMap { result[$0] }
          if result[target] == nil, tensors.count == source.count,
            let shape = tensors.first?.shape, tensors.allSatisfy({ $0.shape == shape }) {
            result[target] = stacked(tensors)
            source.forEach { result[$0] = nil }
          }
        }
      }
      let fused = "\(prefix).experts.gate_up_proj"
      let down = "\(prefix).experts.down_proj"
      let target = "\(prefix).switch_mlp"
      if let tensor = result[fused], let downTensor = result[down],
        tensor.shape == [configuration.numExperts, configuration.expertSize * 2, configuration.hiddenSize],
        downTensor.shape == [configuration.numExperts, configuration.hiddenSize, configuration.expertSize],
        result["\(target).gate_proj.weight"] == nil, result["\(target).up_proj.weight"] == nil,
        result["\(target).down_proj.weight"] == nil {
        result["\(target).gate_proj.weight"] = tensor[0..., ..<configuration.expertSize, 0...]
        result["\(target).up_proj.weight"] = tensor[0..., configuration.expertSize..., 0...]
        result["\(target).down_proj.weight"] = downTensor
        result[fused] = nil
        result[down] = nil
      }
    }
    return result
  }
}
