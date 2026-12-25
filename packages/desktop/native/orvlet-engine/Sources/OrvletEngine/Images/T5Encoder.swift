// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// The T5 v1.1 encoder FLUX uses for its prompt sequence (Hugging Face transformers
// `T5EncoderModel` parameter names, Apache-2.0): RMS layer norms without a mean, unscaled attention
// with a shared relative position bias, and a gated-GELU feed-forward.

import Foundation
import MLX
import MLXNN

struct T5Configuration: Sendable, Equatable {
  var vocabularySize: Int
  var modelChannels: Int
  var keyValueChannels: Int
  var feedForwardChannels: Int
  var heads: Int
  var layers: Int
  var buckets: Int
  var maxDistance: Int
  var eps: Float
  var gated: Bool
  var tanhGELU: Bool

  init(json: [String: Any]) throws {
    vocabularySize = json["vocab_size"] as? Int ?? 32_128
    modelChannels = json["d_model"] as? Int ?? 4096
    keyValueChannels = json["d_kv"] as? Int ?? 64
    feedForwardChannels = json["d_ff"] as? Int ?? 10_240
    heads = json["num_heads"] as? Int ?? 64
    layers = json["num_layers"] as? Int ?? 24
    buckets = json["relative_attention_num_buckets"] as? Int ?? 32
    maxDistance = json["relative_attention_max_distance"] as? Int ?? 128
    eps = Float(json["layer_norm_epsilon"] as? Double ?? 1e-6)
    let projection = json["feed_forward_proj"] as? String ?? "gated-gelu"
    switch projection {
    case "gated-gelu": gated = true; tanhGELU = true
    case "relu": gated = false; tanhGELU = false
    default:
      throw ImageModelFailure.invalidModel("The T5 encoder uses the feed-forward \(projection), which the Orvlet Engine does not implement.")
    }
    guard (1...128).contains(layers), buckets >= 4, maxDistance > buckets / 4 else {
      throw ImageModelFailure.invalidModel("The T5 encoder configuration is outside what the Orvlet Engine supports.")
    }
  }
}

/// T5's layer norm: scale only, no mean subtraction, variance in float32.
final class T5LayerNorm: Module, UnaryLayer {
  let eps: Float
  let weight: MLXArray

  init(_ channels: Int, eps: Float) {
    self.eps = eps
    weight = MLXArray.ones([channels])
  }

  func callAsFunction(_ x: MLXArray) -> MLXArray {
    let variance = mean(x.asType(.float32).square(), axis: -1, keepDims: true)
    return weight * (x.asType(.float32) * rsqrt(variance + eps)).asType(weight.dtype)
  }
}

final class T5Attention: Module {
  let heads: Int
  let keyValueChannels: Int
  @ModuleInfo(key: "q") var q: Linear
  @ModuleInfo(key: "k") var k: Linear
  @ModuleInfo(key: "v") var v: Linear
  @ModuleInfo(key: "o") var o: Linear
  @ModuleInfo(key: "relative_attention_bias") var relativeBias: Embedding?

  init(_ configuration: T5Configuration, hasRelativeBias: Bool) {
    heads = configuration.heads
    keyValueChannels = configuration.keyValueChannels
    let inner = configuration.heads * configuration.keyValueChannels
    _q.wrappedValue = Linear(configuration.modelChannels, inner, bias: false)
    _k.wrappedValue = Linear(configuration.modelChannels, inner, bias: false)
    _v.wrappedValue = Linear(configuration.modelChannels, inner, bias: false)
    _o.wrappedValue = Linear(inner, configuration.modelChannels, bias: false)
    _relativeBias.wrappedValue = hasRelativeBias
      ? Embedding(embeddingCount: configuration.buckets, dimensions: configuration.heads) : nil
  }

  func callAsFunction(_ x: MLXArray, bias: MLXArray) -> MLXArray {
    let (batch, length) = (x.dim(0), x.dim(1))
    func split(_ t: MLXArray) -> MLXArray { t.reshaped(batch, length, heads, keyValueChannels).transposed(0, 2, 1, 3) }
    // T5 does not scale the scores; the position bias is added before the softmax.
    let attended = MLXFast.scaledDotProductAttention(
      queries: split(q(x)), keys: split(k(x)), values: split(v(x)), scale: 1, mask: .array(bias.asType(x.dtype)))
    return o(attended.transposed(0, 2, 1, 3).reshaped(batch, length, heads * keyValueChannels))
  }
}

final class T5SelfAttentionLayer: Module {
  @ModuleInfo(key: "SelfAttention") var attention: T5Attention
  @ModuleInfo(key: "layer_norm") var layerNorm: T5LayerNorm

  init(_ configuration: T5Configuration, hasRelativeBias: Bool) {
    _attention.wrappedValue = T5Attention(configuration, hasRelativeBias: hasRelativeBias)
    _layerNorm.wrappedValue = T5LayerNorm(configuration.modelChannels, eps: configuration.eps)
  }
}

final class T5DenseGatedActDense: Module, UnaryLayer {
  let gated: Bool
  let tanhGELU: Bool
  private let activation: @Sendable (MLXArray) -> MLXArray
  @ModuleInfo(key: "wi_0") var wi0: Linear?
  @ModuleInfo(key: "wi_1") var wi1: Linear?
  @ModuleInfo(key: "wi") var wi: Linear?
  @ModuleInfo(key: "wo") var wo: Linear

  init(_ configuration: T5Configuration) {
    gated = configuration.gated
    tanhGELU = configuration.tanhGELU
    // Keep compiled scalars with the model instead of MLXNN's process-static cache.
    activation = configuration.gated
      ? compile(shapeless: true) { x in
          0.5 * x * (1 + tanh(sqrt(2 / Float.pi) * (x + 0.044715 * x ** 3)))
        }
      : compile(shapeless: true) { x in maximum(x, 0) }
    let (d, ff) = (configuration.modelChannels, configuration.feedForwardChannels)
    _wi0.wrappedValue = configuration.gated ? Linear(d, ff, bias: false) : nil
    _wi1.wrappedValue = configuration.gated ? Linear(d, ff, bias: false) : nil
    _wi.wrappedValue = configuration.gated ? nil : Linear(d, ff, bias: false)
    _wo.wrappedValue = Linear(ff, d, bias: false)
  }

  func callAsFunction(_ x: MLXArray) -> MLXArray {
    if gated, let wi0, let wi1 {
      let gate = wi0(x), up = wi1(x)
      let activated = tanhGELU ? T5GatedGeluMetalKernel.apply(gate, up, activation: activation) : activation(gate) * up
      return wo(activated)
    }
    return wo(activation(wi!(x)))
  }
}

final class T5FeedForwardLayer: Module {
  @ModuleInfo(key: "DenseReluDense") var dense: T5DenseGatedActDense
  @ModuleInfo(key: "layer_norm") var layerNorm: T5LayerNorm

  init(_ configuration: T5Configuration) {
    _dense.wrappedValue = T5DenseGatedActDense(configuration)
    _layerNorm.wrappedValue = T5LayerNorm(configuration.modelChannels, eps: configuration.eps)
  }
}

/// transformers names the two sub-layers `layer.0` and `layer.1`; they load as `self_attention`
/// and `feed_forward` (`T5Encoder.rename`).
final class T5Block: Module {
  @ModuleInfo(key: "self_attention") var selfAttention: T5SelfAttentionLayer
  @ModuleInfo(key: "feed_forward") var feedForward: T5FeedForwardLayer

  init(_ configuration: T5Configuration, hasRelativeBias: Bool) {
    _selfAttention.wrappedValue = T5SelfAttentionLayer(configuration, hasRelativeBias: hasRelativeBias)
    _feedForward.wrappedValue = T5FeedForwardLayer(configuration)
  }

  func callAsFunction(_ x: MLXArray, bias: MLXArray) -> MLXArray {
    var h = x + selfAttention.attention(selfAttention.layerNorm(x), bias: bias)
    h = h + feedForward.dense(feedForward.layerNorm(h))
    return h
  }
}

final class T5Stack: Module {
  @ModuleInfo(key: "block") var blocks: [T5Block]
  @ModuleInfo(key: "final_layer_norm") var finalLayerNorm: T5LayerNorm

  init(_ configuration: T5Configuration) {
    _blocks.wrappedValue = (0 ..< configuration.layers).map { T5Block(configuration, hasRelativeBias: $0 == 0) }
    _finalLayerNorm.wrappedValue = T5LayerNorm(configuration.modelChannels, eps: configuration.eps)
  }
}

final class T5Encoder: Module {
  let configuration: T5Configuration
  @ModuleInfo(key: "shared") var shared: Embedding
  @ModuleInfo(key: "encoder") var encoder: T5Stack

  init(_ configuration: T5Configuration) {
    self.configuration = configuration
    _shared.wrappedValue = Embedding(embeddingCount: configuration.vocabularySize, dimensions: configuration.modelChannels)
    _encoder.wrappedValue = T5Stack(configuration)
  }

  /// `[B, T]` token ids to the encoder's last hidden state `[B, T, d_model]`. No attention mask:
  /// FLUX encodes its padded prompt without one.
  func callAsFunction(_ tokens: MLXArray) -> MLXArray {
    let length = tokens.dim(1)
    var h = shared(tokens)
    guard let table = encoder.blocks.first?.selfAttention.attention.relativeBias else { return h }
    let buckets = MLXArray(Self.relativeBuckets(length: length, buckets: configuration.buckets,
      maxDistance: configuration.maxDistance)).reshaped(length, length)
    // [T, T, heads] → [1, heads, T, T]
    let bias = table(buckets).transposed(2, 0, 1).expandedDimensions(axis: 0)
    for block in encoder.blocks { h = block(h, bias: bias) }
    return encoder.finalLayerNorm(h)
  }

  /// T5's bidirectional relative position buckets, row-major `[query][key]`.
  static func relativeBuckets(length: Int, buckets total: Int, maxDistance: Int) -> [Int32] {
    let buckets = total / 2
    let maxExact = buckets / 2
    var result: [Int32] = []
    result.reserveCapacity(length * length)
    for query in 0 ..< length {
      for key in 0 ..< length {
        let relative = key - query
        var bucket = relative > 0 ? buckets : 0
        let distance = abs(relative)
        if distance < maxExact {
          bucket += distance
        } else {
          // Float32 arithmetic in transformers' order (the divisor is a double converted to float).
          let divisor = Float(Foundation.log(Double(maxDistance) / Double(maxExact)))
          let scaled = log(Float(distance) / Float(maxExact)) / divisor * Float(buckets - maxExact)
          bucket += min(maxExact + Int(scaled), buckets - 1)
        }
        result.append(Int32(bucket))
      }
    }
    return result
  }

  /// `encoder.embed_tokens` is tied to `shared`; the decoder is not part of an encoder model.
  static func keep(_ key: String) -> Bool { key.hasPrefix("shared.") || (key.hasPrefix("encoder.") && !key.hasPrefix("encoder.embed_tokens")) }

  static func rename(_ key: String) -> String {
    key.replacingOccurrences(of: ".layer.0.", with: ".self_attention.")
      .replacingOccurrences(of: ".layer.1.", with: ".feed_forward.")
  }
}
