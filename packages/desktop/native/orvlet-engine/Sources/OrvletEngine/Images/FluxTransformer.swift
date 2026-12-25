// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// The FLUX.1 rectified-flow transformer (diffusers `FluxTransformer2DModel` parameter names and
// computation, Apache-2.0): 19 dual-stream blocks over text and image tokens, 38 single-stream
// blocks, 3-axis rotary position embeddings.

import Foundation
import MLX
import MLXNN

struct FluxTransformerConfiguration: Sendable, Equatable {
  var inChannels: Int
  var outChannels: Int
  var layers: Int
  var singleLayers: Int
  var headChannels: Int
  var heads: Int
  var jointAttentionChannels: Int
  var pooledProjectionChannels: Int
  var guidanceEmbeds: Bool
  var ropeAxes: [Int]

  var innerChannels: Int { heads * headChannels }

  init(json: [String: Any]) throws {
    inChannels = json["in_channels"] as? Int ?? 64
    outChannels = json["out_channels"] as? Int ?? inChannels
    layers = json["num_layers"] as? Int ?? 19
    singleLayers = json["num_single_layers"] as? Int ?? 38
    headChannels = json["attention_head_dim"] as? Int ?? 128
    heads = json["num_attention_heads"] as? Int ?? 24
    jointAttentionChannels = json["joint_attention_dim"] as? Int ?? 4096
    pooledProjectionChannels = json["pooled_projection_dim"] as? Int ?? 768
    guidanceEmbeds = json["guidance_embeds"] as? Bool ?? false
    ropeAxes = json["axes_dims_rope"] as? [Int] ?? [16, 56, 56]
    let patch = json["patch_size"] as? Int ?? 1
    guard patch == 1, ropeAxes.count == 3, ropeAxes.reduce(0, +) == headChannels, ropeAxes.allSatisfy({ $0 % 2 == 0 }),
      inChannels % 4 == 0, (1...64).contains(layers), (0...128).contains(singleLayers), headChannels % 2 == 0 else {
      throw ImageModelFailure.invalidModel("The FLUX transformer configuration is outside what the Orvlet Engine supports.")
    }
  }
}

/// Rotary position embedding tables for FLUX's (text, row, column) token ids.
enum FluxRotaryEmbedding {
  /// - Parameter ids: `[S, 3]` positions (float).
  /// - Returns: `cos` and `sin`, each `[S, headChannels]`, float32, repeated pairwise.
  static func tables(ids: MLXArray, axes: [Int], theta: Float = 10_000) -> (cos: MLXArray, sin: MLXArray) {
    var cosines: [MLXArray] = [], sines: [MLXArray] = []
    for (axis, dimensions) in axes.enumerated() {
      let exponents = MLXArray(stride(from: 0, to: dimensions, by: 2).map { Float($0) / Float(dimensions) })
      let frequencies = 1 / pow(MLXArray(theta), exponents)
      let angles = ids[0..., axis].asType(.float32).expandedDimensions(axis: 1) * frequencies.expandedDimensions(axis: 0)
      cosines.append(repeated(cos(angles), count: 2, axis: 1))
      sines.append(repeated(sin(angles), count: 2, axis: 1))
    }
    return (concatenated(cosines, axis: -1), concatenated(sines, axis: -1))
  }

  /// Rotates `[B, S, H, D]` by the tables (`[S, D]`), pairing channels (2i, 2i + 1).
  static func apply(_ x: MLXArray, cos: MLXArray, sin: MLXArray) -> MLXArray {
    let shape = x.shape
    let pairs = x.asType(.float32).reshaped(Array(shape.dropLast()) + [shape.last! / 2, 2])
    let real = pairs[.ellipsis, 0], imaginary = pairs[.ellipsis, 1]
    let rotated = stacked([-imaginary, real], axis: -1).reshaped(shape)
    let c = cos[.newAxis, 0..., .newAxis, 0...], s = sin[.newAxis, 0..., .newAxis, 0...]
    return (x.asType(.float32) * c + rotated * s).asType(x.dtype)
  }
}

/// Two-layer feed-forward with tanh-approximated GELU (`ff.net.0.proj`, `ff.net.2`, renamed on load).
final class FluxFeedForward: Module, UnaryLayer {
  @ModuleInfo(key: "proj_in") var projIn: Linear
  @ModuleInfo(key: "proj_out") var projOut: Linear

  init(_ channels: Int) {
    _projIn.wrappedValue = ComputeLinear(channels, channels * 4)
    _projOut.wrappedValue = ComputeLinear(channels * 4, channels)
  }

  func callAsFunction(_ x: MLXArray) -> MLXArray { projOut(geluApproximate(projIn(x))) }
}

/// `AdaLayerNormZero` (6 modulation vectors) and its single-stream variant (3).
final class FluxAdaNorm: Module {
  let chunks: Int
  @ModuleInfo(key: "linear") var linear: Linear

  init(_ channels: Int, chunks: Int) {
    self.chunks = chunks
    _linear.wrappedValue = Linear(channels, channels * chunks)
  }

  /// The modulation vectors, each `[B, 1, C]`.
  func modulation(_ embedding: MLXArray) -> [MLXArray] {
    split(linear(silu(embedding)), parts: chunks, axis: -1).map { $0.expandedDimensions(axis: 1) }
  }
}

func fluxLayerNorm(_ x: MLXArray) -> MLXArray {
  MLXFast.layerNorm(x, weight: nil, bias: nil, eps: 1e-6)
}

final class FluxJointAttention: Module {
  let heads: Int
  let headChannels: Int
  @ModuleInfo(key: "to_q") var toQ: Linear
  @ModuleInfo(key: "to_k") var toK: Linear
  @ModuleInfo(key: "to_v") var toV: Linear
  @ModuleInfo(key: "norm_q") var normQ: RMSNorm
  @ModuleInfo(key: "norm_k") var normK: RMSNorm
  @ModuleInfo(key: "to_out") var toOut: Linear
  @ModuleInfo(key: "add_q_proj") var addQ: Linear
  @ModuleInfo(key: "add_k_proj") var addK: Linear
  @ModuleInfo(key: "add_v_proj") var addV: Linear
  @ModuleInfo(key: "norm_added_q") var normAddedQ: RMSNorm
  @ModuleInfo(key: "norm_added_k") var normAddedK: RMSNorm
  @ModuleInfo(key: "to_add_out") var toAddOut: Linear

  init(_ configuration: FluxTransformerConfiguration) {
    heads = configuration.heads
    headChannels = configuration.headChannels
    let c = configuration.innerChannels
    _toQ.wrappedValue = ComputeLinear(c, c); _toK.wrappedValue = ComputeLinear(c, c); _toV.wrappedValue = ComputeLinear(c, c)
    _normQ.wrappedValue = RMSNorm(dimensions: headChannels, eps: 1e-6)
    _normK.wrappedValue = RMSNorm(dimensions: headChannels, eps: 1e-6)
    _toOut.wrappedValue = ComputeLinear(c, c)
    _addQ.wrappedValue = ComputeLinear(c, c); _addK.wrappedValue = ComputeLinear(c, c); _addV.wrappedValue = ComputeLinear(c, c)
    _normAddedQ.wrappedValue = RMSNorm(dimensions: headChannels, eps: 1e-6)
    _normAddedK.wrappedValue = RMSNorm(dimensions: headChannels, eps: 1e-6)
    _toAddOut.wrappedValue = ComputeLinear(c, c)
  }

  func callAsFunction(image: MLXArray, text: MLXArray, rope: (cos: MLXArray, sin: MLXArray)) -> (image: MLXArray, text: MLXArray) {
    let batch = image.dim(0), textLength = text.dim(1)
    func heads(_ t: MLXArray) -> MLXArray { t.reshaped(batch, t.dim(1), self.heads, headChannels) }
    let q = concatenated([normAddedQ(heads(addQ(text))), normQ(heads(toQ(image)))], axis: 1)
    let k = concatenated([normAddedK(heads(addK(text))), normK(heads(toK(image)))], axis: 1)
    let v = concatenated([heads(addV(text)), heads(toV(image))], axis: 1)
    let attended = fluxAttention(q: q, k: k, v: v, rope: rope, headChannels: headChannels)
    let textOut = attended[0..., ..<textLength, 0...], imageOut = attended[0..., textLength..., 0...]
    return (toOut(imageOut), toAddOut(textOut))
  }
}

/// Rotary embedding, then scaled dot-product attention; `[B, S, H, D]` in, `[B, S, H·D]` out.
func fluxAttention(q: MLXArray, k: MLXArray, v: MLXArray, rope: (cos: MLXArray, sin: MLXArray), headChannels: Int) -> MLXArray {
  let (batch, length, heads) = (q.dim(0), q.dim(1), q.dim(2))
  let rq = FluxRotaryEmbedding.apply(q, cos: rope.cos, sin: rope.sin).transposed(0, 2, 1, 3)
  let rk = FluxRotaryEmbedding.apply(k, cos: rope.cos, sin: rope.sin).transposed(0, 2, 1, 3)
  let attended = MLXFast.scaledDotProductAttention(
    queries: rq, keys: rk, values: v.transposed(0, 2, 1, 3), scale: 1 / Float(headChannels).squareRoot(), mask: .none)
  return attended.transposed(0, 2, 1, 3).reshaped(batch, length, heads * headChannels)
}

final class FluxTransformerBlock: Module {
  @ModuleInfo(key: "norm1") var norm1: FluxAdaNorm
  @ModuleInfo(key: "norm1_context") var norm1Context: FluxAdaNorm
  @ModuleInfo(key: "attn") var attention: FluxJointAttention
  @ModuleInfo(key: "ff") var feedForward: FluxFeedForward
  @ModuleInfo(key: "ff_context") var feedForwardContext: FluxFeedForward

  init(_ configuration: FluxTransformerConfiguration) {
    let c = configuration.innerChannels
    _norm1.wrappedValue = FluxAdaNorm(c, chunks: 6)
    _norm1Context.wrappedValue = FluxAdaNorm(c, chunks: 6)
    _attention.wrappedValue = FluxJointAttention(configuration)
    _feedForward.wrappedValue = FluxFeedForward(c)
    _feedForwardContext.wrappedValue = FluxFeedForward(c)
  }

  func callAsFunction(image: MLXArray, text: MLXArray, embedding: MLXArray, rope: (cos: MLXArray, sin: MLXArray))
    -> (image: MLXArray, text: MLXArray) {
    let m = norm1.modulation(embedding)  // shift, scale, gate (attention); shift, scale, gate (MLP)
    let c = norm1Context.modulation(embedding)
    let normImage = fluxLayerNorm(image) * (1 + m[1]) + m[0]
    let normText = fluxLayerNorm(text) * (1 + c[1]) + c[0]
    let attended = attention(image: normImage, text: normText, rope: rope)
    var image = image + m[2] * attended.image
    image = image + m[5] * feedForward(fluxLayerNorm(image) * (1 + m[4]) + m[3])
    var text = text + c[2] * attended.text
    text = text + c[5] * feedForwardContext(fluxLayerNorm(text) * (1 + c[4]) + c[3])
    return (image, text)
  }
}

final class FluxSingleAttention: Module {
  let heads: Int
  let headChannels: Int
  @ModuleInfo(key: "to_q") var toQ: Linear
  @ModuleInfo(key: "to_k") var toK: Linear
  @ModuleInfo(key: "to_v") var toV: Linear
  @ModuleInfo(key: "norm_q") var normQ: RMSNorm
  @ModuleInfo(key: "norm_k") var normK: RMSNorm

  init(_ configuration: FluxTransformerConfiguration) {
    heads = configuration.heads
    headChannels = configuration.headChannels
    let c = configuration.innerChannels
    _toQ.wrappedValue = ComputeLinear(c, c); _toK.wrappedValue = ComputeLinear(c, c); _toV.wrappedValue = ComputeLinear(c, c)
    _normQ.wrappedValue = RMSNorm(dimensions: headChannels, eps: 1e-6)
    _normK.wrappedValue = RMSNorm(dimensions: headChannels, eps: 1e-6)
  }

  func callAsFunction(_ x: MLXArray, rope: (cos: MLXArray, sin: MLXArray)) -> MLXArray {
    func heads(_ t: MLXArray) -> MLXArray { t.reshaped(x.dim(0), x.dim(1), self.heads, headChannels) }
    return fluxAttention(q: normQ(heads(toQ(x))), k: normK(heads(toK(x))), v: heads(toV(x)), rope: rope,
      headChannels: headChannels)
  }
}

final class FluxSingleTransformerBlock: Module {
  @ModuleInfo(key: "norm") var norm: FluxAdaNorm
  @ModuleInfo(key: "proj_mlp") var projMLP: Linear
  @ModuleInfo(key: "attn") var attention: FluxSingleAttention
  @ModuleInfo(key: "proj_out") var projOut: Linear

  init(_ configuration: FluxTransformerConfiguration) {
    let c = configuration.innerChannels
    _norm.wrappedValue = FluxAdaNorm(c, chunks: 3)
    _projMLP.wrappedValue = ComputeLinear(c, c * 4)
    _attention.wrappedValue = FluxSingleAttention(configuration)
    _projOut.wrappedValue = ComputeLinear(c * 5, c)
  }

  func callAsFunction(_ x: MLXArray, embedding: MLXArray, rope: (cos: MLXArray, sin: MLXArray)) -> MLXArray {
    let m = norm.modulation(embedding)  // shift, scale, gate
    let normalized = fluxLayerNorm(x) * (1 + m[1]) + m[0]
    let mlp = geluApproximate(projMLP(normalized))
    let attended = attention(normalized, rope: rope)
    return x + m[2] * projOut(concatenated([attended, mlp], axis: -1))
  }
}

final class FluxTimeTextEmbedding: Module {
  @ModuleInfo(key: "timestep_embedder") var timestepEmbedder: DiffusionMLPEmbedding
  @ModuleInfo(key: "guidance_embedder") var guidanceEmbedder: DiffusionMLPEmbedding?
  @ModuleInfo(key: "text_embedder") var textEmbedder: DiffusionMLPEmbedding

  init(_ configuration: FluxTransformerConfiguration) {
    _timestepEmbedder.wrappedValue = DiffusionMLPEmbedding(256, configuration.innerChannels)
    _guidanceEmbedder.wrappedValue = configuration.guidanceEmbeds ? DiffusionMLPEmbedding(256, configuration.innerChannels) : nil
    _textEmbedder.wrappedValue = DiffusionMLPEmbedding(configuration.pooledProjectionChannels, configuration.innerChannels)
  }

  func callAsFunction(timestep: MLXArray, guidance: MLXArray?, pooled: MLXArray) -> MLXArray {
    func features(_ t: MLXArray) -> MLXArray {
      diffusionTimestepEmbedding(t, dimensions: 256, flipSinToCos: true, downscaleFreqShift: 0).asType(pooled.dtype)
    }
    var embedding = timestepEmbedder(features(timestep))
    if let guidanceEmbedder, let guidance { embedding = embedding + guidanceEmbedder(features(guidance)) }
    return embedding + textEmbedder(pooled)
  }
}

final class FluxTransformer: Module {
  let configuration: FluxTransformerConfiguration
  @ModuleInfo(key: "time_text_embed") var timeTextEmbed: FluxTimeTextEmbedding
  @ModuleInfo(key: "context_embedder") var contextEmbedder: Linear
  @ModuleInfo(key: "x_embedder") var xEmbedder: Linear
  @ModuleInfo(key: "transformer_blocks") var blocks: [FluxTransformerBlock]
  @ModuleInfo(key: "single_transformer_blocks") var singleBlocks: [FluxSingleTransformerBlock]
  @ModuleInfo(key: "norm_out") var normOut: FluxAdaNormContinuous
  @ModuleInfo(key: "proj_out") var projOut: Linear

  init(_ configuration: FluxTransformerConfiguration) {
    self.configuration = configuration
    let c = configuration.innerChannels
    _timeTextEmbed.wrappedValue = FluxTimeTextEmbedding(configuration)
    _contextEmbedder.wrappedValue = Linear(configuration.jointAttentionChannels, c)
    _xEmbedder.wrappedValue = Linear(configuration.inChannels, c)
    _blocks.wrappedValue = (0 ..< configuration.layers).map { _ in FluxTransformerBlock(configuration) }
    _singleBlocks.wrappedValue = (0 ..< configuration.singleLayers).map { _ in FluxSingleTransformerBlock(configuration) }
    _normOut.wrappedValue = FluxAdaNormContinuous(c)
    _projOut.wrappedValue = Linear(c, configuration.outChannels)
  }

  /// One denoising prediction.
  /// - Parameters:
  ///   - latents: packed latents `[B, S_img, 64]`.
  ///   - text: T5 prompt embedding `[B, S_txt, 4096]`.
  ///   - pooled: CLIP pooled embedding `[B, 768]`.
  ///   - sigma: the current noise level (the scheduler's timestep ÷ 1000), `[B]`.
  ///   - guidance: FLUX.1-dev's distilled guidance scale, `[B]`, or nil.
  ///   - rope: rotary tables for the text ids followed by the image ids.
  func callAsFunction(latents: MLXArray, text: MLXArray, pooled: MLXArray, sigma: MLXArray, guidance: MLXArray?,
    rope: (cos: MLXArray, sin: MLXArray)) -> MLXArray {
    let dtype = xEmbedder.weight.dtype
    var image = xEmbedder(latents.asType(dtype))
    let embedding = timeTextEmbed(
      timestep: sigma.asType(dtype) * 1000, guidance: guidance.map { $0.asType(dtype) * 1000 }, pooled: pooled.asType(dtype))
    var context = contextEmbedder(text.asType(dtype))
    for block in blocks {
      (image, context) = block(image: image, text: context, embedding: embedding, rope: rope)
    }
    let textLength = context.dim(1)
    var joint = concatenated([context, image], axis: 1)
    for block in singleBlocks { joint = block(joint, embedding: embedding, rope: rope) }
    image = joint[0..., textLength..., 0...]
    return projOut(normOut(image, embedding: embedding))
  }

  /// diffusers keys to this module's: `to_out.0` → `to_out`, `ff.net.0.proj` → `ff.proj_in`,
  /// `ff.net.2` → `ff.proj_out` (and the same for `ff_context`).
  static func rename(_ key: String) -> String {
    key.replacingOccurrences(of: ".to_out.0.", with: ".to_out.")
      .replacingOccurrences(of: ".net.0.proj.", with: ".proj_in.")
      .replacingOccurrences(of: ".net.2.", with: ".proj_out.")
  }
}

/// `AdaLayerNormContinuous`: note the `scale, shift` order of its modulation.
final class FluxAdaNormContinuous: Module {
  @ModuleInfo(key: "linear") var linear: Linear

  init(_ channels: Int) {
    _linear.wrappedValue = Linear(channels, channels * 2)
  }

  func callAsFunction(_ x: MLXArray, embedding: MLXArray) -> MLXArray {
    let parts = split(linear(silu(embedding)), parts: 2, axis: -1)
    let scale = parts[0].expandedDimensions(axis: 1), shift = parts[1].expandedDimensions(axis: 1)
    return fluxLayerNorm(x) * (1 + scale) + shift
  }
}
