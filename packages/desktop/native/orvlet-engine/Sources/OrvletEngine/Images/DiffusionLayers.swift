// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Building blocks shared by the image pipelines (specs/orvlet-engine-images.md). The layer
// structure and parameter names follow Hugging Face diffusers (Apache-2.0, "Provenance" in the
// spec) so diffusers-format safetensors load without renaming; the code is written for MLX Swift
// with channels-last (NHWC) tensors.

import Foundation
import MLX
import MLXNN

/// Sinusoidal timestep features, as diffusers `get_timestep_embedding` computes them.
/// - Parameters:
///   - timesteps: shape `[N]` (fractional values allowed).
///   - flipSinToCos: `cos, sin` order when true.
///   - downscaleFreqShift: the frequency shift (0 for FLUX and Stable Diffusion's UNet).
func diffusionTimestepEmbedding(
  _ timesteps: MLXArray, dimensions: Int, flipSinToCos: Bool, downscaleFreqShift: Float, scale: Float = 1,
  maxPeriod: Float = 10_000
) -> MLXArray {
  let half = dimensions / 2
  let exponent = -log(maxPeriod) * MLXArray(0 ..< half).asType(.float32) / (Float(half) - downscaleFreqShift)
  var arguments = timesteps.asType(.float32).expandedDimensions(axis: 1) * exp(exponent).expandedDimensions(axis: 0)
  arguments = arguments * scale
  let sine = sin(arguments), cosine = cos(arguments)
  var embedding = flipSinToCos ? concatenated([cosine, sine], axis: -1) : concatenated([sine, cosine], axis: -1)
  if dimensions % 2 == 1 { embedding = padded(embedding, widths: [.init((0, 0)), .init((0, 1))]) }
  return embedding
}

/// `linear_1 → SiLU → linear_2` (diffusers `TimestepEmbedding` and `PixArtAlphaTextProjection`).
final class DiffusionMLPEmbedding: Module, UnaryLayer {
  @ModuleInfo(key: "linear_1") var linear1: Linear
  @ModuleInfo(key: "linear_2") var linear2: Linear

  init(_ inputs: Int, _ outputs: Int) {
    _linear1.wrappedValue = Linear(inputs, outputs)
    _linear2.wrappedValue = Linear(outputs, outputs)
  }

  func callAsFunction(_ x: MLXArray) -> MLXArray { linear2(silu(linear1(x))) }
}

/// The group normalization diffusers uses, over channels-last tensors.
func diffusionGroupNorm(_ channels: Int, groups: Int = 32, eps: Float) -> GroupNorm {
  GroupNorm(groupCount: groups, dimensions: channels, eps: eps, affine: true, pytorchCompatible: true)
}

/// diffusers `ResnetBlock2D` (default "default" time embedding norm, no up/down sampling inside).
final class DiffusionResnetBlock: Module {
  @ModuleInfo(key: "norm1") var norm1: GroupNorm
  @ModuleInfo(key: "conv1") var conv1: Conv2d
  @ModuleInfo(key: "time_emb_proj") var timeEmbeddingProjection: Linear?
  @ModuleInfo(key: "norm2") var norm2: GroupNorm
  @ModuleInfo(key: "conv2") var conv2: Conv2d
  @ModuleInfo(key: "conv_shortcut") var shortcut: Conv2d?

  init(inputs: Int, outputs: Int, timeEmbeddingChannels: Int?, groups: Int = 32, eps: Float) {
    _norm1.wrappedValue = diffusionGroupNorm(inputs, groups: groups, eps: eps)
    _conv1.wrappedValue = Conv2d(inputChannels: inputs, outputChannels: outputs, kernelSize: 3, padding: 1)
    _timeEmbeddingProjection.wrappedValue = timeEmbeddingChannels.map { Linear($0, outputs) }
    _norm2.wrappedValue = diffusionGroupNorm(outputs, groups: groups, eps: eps)
    _conv2.wrappedValue = Conv2d(inputChannels: outputs, outputChannels: outputs, kernelSize: 3, padding: 1)
    _shortcut.wrappedValue = inputs == outputs ? nil : Conv2d(inputChannels: inputs, outputChannels: outputs, kernelSize: 1)
  }

  func callAsFunction(_ x: MLXArray, timeEmbedding: MLXArray? = nil) -> MLXArray {
    // The VAE decoder's convolutions may run through the Apple tensor bridge when a host opted in
    // (specs/orvlet-engine-apple-tensor-bridge.md); otherwise these are the plain MLX convolutions.
    var h = conv1.bridgedWhenEnabled(silu(norm1(x)))
    if let timeEmbedding, let timeEmbeddingProjection {
      h = h + timeEmbeddingProjection(silu(timeEmbedding))[0..., .newAxis, .newAxis, 0...]
    }
    h = conv2.bridgedWhenEnabled(silu(norm2(h)))
    return (shortcut?.bridgedWhenEnabled(x) ?? x) + h
  }
}

/// Nearest-neighbour 2× upsampling followed by a 3×3 convolution (diffusers `Upsample2D`).
final class DiffusionUpsample: Module, UnaryLayer {
  @ModuleInfo(key: "conv") var conv: Conv2d

  init(channels: Int) {
    _conv.wrappedValue = Conv2d(inputChannels: channels, outputChannels: channels, kernelSize: 3, padding: 1)
  }

  func callAsFunction(_ x: MLXArray) -> MLXArray {
    conv.bridgedWhenEnabled(repeated(repeated(x, count: 2, axis: 1), count: 2, axis: 2))
  }
}

/// A strided 3×3 convolution (diffusers `Downsample2D` with `padding=1`).
final class DiffusionDownsample: Module, UnaryLayer {
  @ModuleInfo(key: "conv") var conv: Conv2d

  init(channels: Int) {
    _conv.wrappedValue = Conv2d(inputChannels: channels, outputChannels: channels, kernelSize: 3, stride: 2, padding: 1)
  }

  func callAsFunction(_ x: MLXArray) -> MLXArray { conv(x) }
}

/// Multi-head attention with diffusers' `to_q`, `to_k`, `to_v`, `to_out.0` projections
/// (`to_out.0` is renamed `to_out` when the weights load).
final class DiffusionAttention: Module {
  let heads: Int
  @ModuleInfo(key: "to_q") var toQ: Linear
  @ModuleInfo(key: "to_k") var toK: Linear
  @ModuleInfo(key: "to_v") var toV: Linear
  @ModuleInfo(key: "to_out") var toOut: Linear

  init(queryChannels: Int, contextChannels: Int? = nil, heads: Int, headChannels: Int, projectionBias: Bool) {
    self.heads = heads
    let inner = heads * headChannels
    _toQ.wrappedValue = ComputeLinear(queryChannels, inner, bias: projectionBias)
    _toK.wrappedValue = ComputeLinear(contextChannels ?? queryChannels, inner, bias: projectionBias)
    _toV.wrappedValue = ComputeLinear(contextChannels ?? queryChannels, inner, bias: projectionBias)
    _toOut.wrappedValue = ComputeLinear(inner, queryChannels)
  }

  /// `x` is `[B, T, C]`; `context` defaults to `x`.
  func callAsFunction(_ x: MLXArray, context: MLXArray? = nil) -> MLXArray {
    let source = context ?? x
    let (batch, length) = (x.dim(0), x.dim(1))
    let q = toQ(x), k = toK(source), v = toV(source)
    let headChannels = q.dim(-1) / heads
    func split(_ t: MLXArray) -> MLXArray {
      t.reshaped(batch, t.dim(1), heads, headChannels).transposed(0, 2, 1, 3)
    }
    let attended = MLXFast.scaledDotProductAttention(
      queries: split(q), keys: split(k), values: split(v), scale: 1 / Float(headChannels).squareRoot(), mask: .none)
    return toOut(attended.transposed(0, 2, 1, 3).reshaped(batch, length, heads * headChannels))
  }
}

/// Converts channels-first image tensors to channels-last and back.
enum DiffusionLayout {
  static func toChannelsLast(_ x: MLXArray) -> MLXArray { x.transposed(0, 2, 3, 1) }
  static func toChannelsFirst(_ x: MLXArray) -> MLXArray { x.transposed(0, 3, 1, 2) }
}
