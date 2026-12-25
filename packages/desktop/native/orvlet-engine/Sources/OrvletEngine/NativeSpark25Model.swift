// SPDX-License-Identifier: MIT
// Copyright © 2026 Apple Inc. Copyright 2026 Orvlet contributors.
// Swift adaptation of mlx-lm 0.32.2's spark2_5.py, using public MLX Swift primitives.
// See specs/orvlet-engine-trending-architectures-20261024.md.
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

struct NativeSpark25Configuration {
  struct Rope { let base: Float; let dimensions: Int }
  let hiddenSize: Int, intermediateSize: Int, hiddenLayers: Int, attentionHeads: Int
  let kvHeads: Int, headDimension: Int, vocabularySize: Int, slidingWindow: Int
  let layerTypes: [String]
  let rope: [String: Rope]
  let epsilon: Float
  let attentionBias: Bool, mlpBias: Bool, tiedEmbeddings: Bool

  static let sliding = "sliding_attention", full = "full_attention"

  init(data: Data) throws {
    guard let value = try JSONSerialization.jsonObject(with: data) as? [String: Any],
      value["model_type"] as? String == "spark2_5" else { throw Self.invalid("Expected spark2_5 configuration.") }
    func integer(_ name: String, maximum: Int = 1_048_576) throws -> Int {
      guard let number = value[name] as? Int, number > 0, number <= maximum else {
        throw Self.invalid("Spark 2.5 requires a positive \(name) no larger than \(maximum).")
      }
      return number
    }
    hiddenSize = try integer("hidden_size", maximum: 65_536)
    intermediateSize = try integer("intermediate_size")
    hiddenLayers = try integer("num_hidden_layers", maximum: 1024)
    attentionHeads = try integer("num_attention_heads", maximum: 1024)
    kvHeads = try integer("num_key_value_heads", maximum: 1024)
    headDimension = try integer("head_dim", maximum: 4096)
    vocabularySize = try integer("vocab_size", maximum: 4_194_304)
    slidingWindow = try integer("sliding_window", maximum: 4_194_304)
    guard attentionHeads % kvHeads == 0 else {
      throw Self.invalid("Spark 2.5 attention heads must be divisible by key/value heads.")
    }
    if let declared = value["layer_types"] as? [String] {
      layerTypes = declared
    } else {
      let pattern = [Self.sliding, Self.sliding, Self.sliding, Self.full]
      layerTypes = (0..<hiddenLayers).map { pattern[$0 % pattern.count] }
    }
    guard layerTypes.count == hiddenLayers, layerTypes.allSatisfy({ [Self.sliding, Self.full].contains($0) }) else {
      throw Self.invalid("Spark 2.5 layer_types must name one sliding_attention or full_attention entry per layer.")
    }
    guard let parameters = value["rope_parameters"] as? [String: Any] else {
      throw Self.invalid("Spark 2.5 requires per-layer-type rope_parameters.")
    }
    var ropes: [String: Rope] = [:]
    for type in Set(layerTypes) {
      guard let entry = parameters[type] as? [String: Any] else {
        throw Self.invalid("Spark 2.5 rope_parameters is missing \(type).")
      }
      let base = (entry["rope_theta"] as? NSNumber)?.floatValue ?? 10_000
      let factor = (entry["partial_rotary_factor"] as? NSNumber)?.doubleValue ?? 1
      let dimensions = Int(Double(headDimension) * factor)
      guard base.isFinite, base > 0, factor.isFinite, dimensions > 0, dimensions <= headDimension, dimensions % 2 == 0 else {
        throw Self.invalid("Spark 2.5 has an invalid rotary dimension for \(type).")
      }
      ropes[type] = Rope(base: base, dimensions: dimensions)
    }
    rope = ropes
    epsilon = (value["rms_norm_eps"] as? NSNumber)?.floatValue ?? 1e-6
    guard epsilon.isFinite, epsilon > 0 else { throw Self.invalid("Spark 2.5 requires a positive rms_norm_eps.") }
    attentionBias = value["attention_bias"] as? Bool ?? false
    mlpBias = value["mlp_bias"] as? Bool ?? false
    tiedEmbeddings = value["tie_word_embeddings"] as? Bool ?? true
    guard (value["hidden_act"] as? String ?? "gelu") == "gelu",
      value["headwise_attn_output_gate"] as? Bool ?? true,
      (value["gate_attn_act_mode"] as? String ?? "sigmoid") == "sigmoid" else {
      throw Self.invalid("Spark 2.5 requires GELU, head-wise attention output gates and sigmoid gating.")
    }
  }

  private static func invalid(_ message: String) -> CoreFailure { .init(code: "invalid_model", message: message) }
}

private final class NativeSpark25Attention: Module {
  let config: NativeSpark25Configuration
  let rope: RoPE
  let scale: Float
  @ModuleInfo(key: "q_k_v_proj") var qkv: Linear
  @ModuleInfo(key: "g_proj") var gate: Linear
  @ModuleInfo(key: "out_proj") var output: Linear

  init(_ config: NativeSpark25Configuration, type: String) {
    self.config = config
    let qSize = config.attentionHeads * config.headDimension
    let kvSize = config.kvHeads * config.headDimension
    scale = pow(Float(config.headDimension), -0.5)
    _qkv.wrappedValue = Linear(config.hiddenSize, qSize + 2 * kvSize, bias: config.attentionBias)
    _gate.wrappedValue = Linear(config.hiddenSize, config.attentionHeads, bias: config.attentionBias)
    _output.wrappedValue = Linear(qSize, config.hiddenSize, bias: config.attentionBias)
    let r = config.rope[type]!
    rope = RoPE(dimensions: r.dimensions, traditional: false, base: r.base)
  }

  func callAsFunction(_ input: MLXArray, mask: MLXFast.ScaledDotProductAttentionMaskMode, cache: KVCache?) -> MLXArray {
    let batch = input.dim(0), length = input.dim(1)
    let qSize = config.attentionHeads * config.headDimension
    let kvSize = config.kvHeads * config.headDimension
    let parts = split(qkv(input), indices: [qSize, qSize + kvSize], axis: -1)
    let queries = applyRotaryPosition(rope,
      to: parts[0].reshaped(batch, length, config.attentionHeads, -1).transposed(0, 2, 1, 3), offset: cache?.ropeOffset)
    let keys = applyRotaryPosition(rope,
      to: parts[1].reshaped(batch, length, config.kvHeads, -1).transposed(0, 2, 1, 3), offset: cache?.ropeOffset)
    let values = parts[2].reshaped(batch, length, config.kvHeads, -1).transposed(0, 2, 1, 3)
    let attended = attentionWithCacheUpdate(queries: queries, keys: keys, values: values,
      cache: cache, scale: scale, mask: mask).transposed(0, 2, 1, 3)
    // Head-wise sigmoid gate computed in float32, then cast back (reference parity).
    let g = sigmoid(gate(input).asType(.float32)).asType(attended.dtype)
    return output((attended * g.expandedDimensions(axis: -1)).reshaped(batch, length, -1))
  }
}

private final class NativeSpark25MLP: Module, UnaryLayer {
  @ModuleInfo(key: "gate_proj") var gate: Linear
  @ModuleInfo(key: "up_proj") var up: Linear
  @ModuleInfo(key: "down_proj") var down: Linear
  init(_ config: NativeSpark25Configuration) {
    _gate.wrappedValue = Linear(config.hiddenSize, config.intermediateSize, bias: config.mlpBias)
    _up.wrappedValue = Linear(config.hiddenSize, config.intermediateSize, bias: config.mlpBias)
    _down.wrappedValue = Linear(config.intermediateSize, config.hiddenSize, bias: config.mlpBias)
  }
  func callAsFunction(_ input: MLXArray) -> MLXArray { down(gelu(gate(input)) * up(input)) }
}

private final class NativeSpark25Layer: Module {
  let isSliding: Bool
  @ModuleInfo(key: "self_attn") var attention: NativeSpark25Attention
  let mlp: NativeSpark25MLP
  @ModuleInfo(key: "input_layernorm") var inputNorm: RMSNorm
  @ModuleInfo(key: "post_attention_layernorm") var postNorm: RMSNorm
  init(_ config: NativeSpark25Configuration, index: Int) {
    let type = config.layerTypes[index]
    isSliding = type == NativeSpark25Configuration.sliding
    _attention.wrappedValue = NativeSpark25Attention(config, type: type)
    mlp = NativeSpark25MLP(config)
    _inputNorm.wrappedValue = RMSNorm(dimensions: config.hiddenSize, eps: config.epsilon)
    _postNorm.wrappedValue = RMSNorm(dimensions: config.hiddenSize, eps: config.epsilon)
  }
  func callAsFunction(_ input: MLXArray, mask: MLXFast.ScaledDotProductAttentionMaskMode, cache: KVCache?) -> MLXArray {
    let residual = input + attention(inputNorm(input), mask: mask, cache: cache)
    return residual + mlp(postNorm(residual))
  }
}

private final class NativeSpark25Inner: Module {
  let config: NativeSpark25Configuration
  @ModuleInfo var embedding: Embedding
  let layers: [NativeSpark25Layer]
  let norm: RMSNorm
  init(_ config: NativeSpark25Configuration) {
    self.config = config
    _embedding.wrappedValue = Embedding(embeddingCount: config.vocabularySize, dimensions: config.hiddenSize)
    layers = (0..<config.hiddenLayers).map { NativeSpark25Layer(config, index: $0) }
    norm = RMSNorm(dimensions: config.hiddenSize, eps: config.epsilon)
  }
  func callAsFunction(_ input: MLXArray, cache: [KVCache]?) -> MLXArray {
    var hidden = embedding(input)
    let firstFull = layers.firstIndex { !$0.isSliding }
    let firstSliding = layers.firstIndex { $0.isSliding }
    let full = firstFull.map { createAttentionMask(h: hidden, cache: cache?[$0]) } ?? .none
    let sliding = firstSliding.map {
      createAttentionMask(h: hidden, cache: cache?[$0], windowSize: config.slidingWindow)
    } ?? .none
    for (index, layer) in layers.enumerated() {
      hidden = layer(hidden, mask: layer.isSliding ? sliding : full, cache: cache?[index])
    }
    return norm(hidden)
  }
}

final class NativeSpark25Model: Module, LLMModel, LoRAModel {
  let configuration: NativeSpark25Configuration
  let vocabularySize: Int
  private let model: NativeSpark25Inner
  @ModuleInfo(key: "lm_head") var head: Linear?
  var loraLayers: [Module] { model.layers }

  init(_ configuration: NativeSpark25Configuration) {
    self.configuration = configuration
    vocabularySize = configuration.vocabularySize
    model = NativeSpark25Inner(configuration)
    if !configuration.tiedEmbeddings {
      _head.wrappedValue = Linear(configuration.hiddenSize, configuration.vocabularySize, bias: false)
    }
  }
  func callAsFunction(_ inputs: MLXArray, cache: [KVCache]?) -> MLXArray {
    let hidden = model(inputs, cache: cache)
    return head?(hidden) ?? model.embedding.asLinear(hidden)
  }
  func newCache(parameters: GenerateParameters?) throws -> [KVCache] {
    try model.layers.map { layer in
      if layer.isSliding {
        return try makeSlidingWindowKVCache(parameters: parameters, window: configuration.slidingWindow)
      }
      return try makeAttentionKVCache(parameters: parameters)
    }
  }
  func sanitize(weights: [String: MLXArray]) -> [String: MLXArray] {
    var result = weights
    // Some MLX conversions rename the embedding to embed_tokens.
    for suffix in ["weight", "scales", "biases"] {
      if let tensor = result["model.embed_tokens.\(suffix)"], result["model.embedding.\(suffix)"] == nil {
        result["model.embedding.\(suffix)"] = tensor
        result["model.embed_tokens.\(suffix)"] = nil
      }
    }
    if configuration.tiedEmbeddings { result = result.filter { !$0.key.hasPrefix("lm_head.") } }
    return result.filter { !$0.key.contains("rotary_emb.inv_freq") }
  }
}

enum NativeSpark25ArchitectureRegistration {
  private static let registration = Task {
    await LLMTypeRegistry.shared.registerModelType("spark2_5") { data in
      NativeSpark25Model(try NativeSpark25Configuration(data: data))
    }
  }
  static func register() async { await registration.value }
}
