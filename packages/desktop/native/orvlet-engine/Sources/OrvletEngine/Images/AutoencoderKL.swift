// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// diffusers' `AutoencoderKL` (Apache-2.0; parameter names kept), for turning Stable Diffusion
// source images into latents and FLUX/Stable Diffusion latents into pixels.

import Foundation
import MLX
import MLXNN

struct AutoencoderKLConfiguration: Sendable, Equatable {
  var blockOutChannels: [Int]
  var layersPerBlock: Int
  var latentChannels: Int
  var outChannels: Int
  var groups: Int
  var scalingFactor: Float
  var shiftFactor: Float
  var usePostQuantConv: Bool
  var useQuantConv: Bool
  var midBlockAttention: Bool

  /// How much smaller the latent grid is than the image (8 for 4-level VAEs).
  var downsampling: Int { 1 << (blockOutChannels.count - 1) }

  init(json: [String: Any]) throws {
    guard let channels = json["block_out_channels"] as? [Int], !channels.isEmpty, channels.count <= 8,
      channels.allSatisfy({ (1...4096).contains($0) }) else {
      throw ImageModelFailure.invalidModel("The VAE configuration has no usable block_out_channels.")
    }
    blockOutChannels = channels
    layersPerBlock = json["layers_per_block"] as? Int ?? 2
    latentChannels = json["latent_channels"] as? Int ?? 4
    outChannels = json["out_channels"] as? Int ?? 3
    groups = json["norm_num_groups"] as? Int ?? 32
    scalingFactor = Float(json["scaling_factor"] as? Double ?? 0.18215)
    shiftFactor = Float(json["shift_factor"] as? Double ?? 0)
    usePostQuantConv = json["use_post_quant_conv"] as? Bool ?? true
    useQuantConv = json["use_quant_conv"] as? Bool ?? true
    midBlockAttention = json["mid_block_add_attention"] as? Bool ?? true
    guard (1...4).contains(layersPerBlock), (1...64).contains(latentChannels), outChannels == 3,
      channels.allSatisfy({ $0 % groups == 0 }) else {
      throw ImageModelFailure.invalidModel("The VAE configuration is outside what the Orvlet Engine supports.")
    }
  }
}

/// A single-head self-attention over the latent grid with a residual (the VAE's mid block).
final class AutoencoderAttention: Module {
  @ModuleInfo(key: "group_norm") var groupNorm: GroupNorm
  @ModuleInfo(key: "to_q") var toQ: Linear
  @ModuleInfo(key: "to_k") var toK: Linear
  @ModuleInfo(key: "to_v") var toV: Linear
  @ModuleInfo(key: "to_out") var toOut: Linear

  init(channels: Int, groups: Int) {
    _groupNorm.wrappedValue = diffusionGroupNorm(channels, groups: groups, eps: 1e-6)
    _toQ.wrappedValue = Linear(channels, channels)
    _toK.wrappedValue = Linear(channels, channels)
    _toV.wrappedValue = Linear(channels, channels)
    _toOut.wrappedValue = Linear(channels, channels)
  }

  func callAsFunction(_ x: MLXArray) -> MLXArray {
    let (batch, height, width, channels) = (x.dim(0), x.dim(1), x.dim(2), x.dim(3))
    let h = groupNorm(x).reshaped(batch, height * width, channels)
    let q = toQ(h).expandedDimensions(axis: 1), k = toK(h).expandedDimensions(axis: 1), v = toV(h).expandedDimensions(axis: 1)
    let attended = MLXFast.scaledDotProductAttention(
      queries: q, keys: k, values: v, scale: 1 / Float(channels).squareRoot(), mask: .none)
    return x + toOut(attended.squeezed(axis: 1)).reshaped(batch, height, width, channels)
  }
}

final class AutoencoderMidBlock: Module {
  @ModuleInfo(key: "resnets") var resnets: [DiffusionResnetBlock]
  @ModuleInfo(key: "attentions") var attentions: [AutoencoderAttention]

  init(channels: Int, groups: Int, attention: Bool) {
    _resnets.wrappedValue = (0 ..< 2).map { _ in
      DiffusionResnetBlock(inputs: channels, outputs: channels, timeEmbeddingChannels: nil, groups: groups, eps: 1e-6)
    }
    _attentions.wrappedValue = attention ? [AutoencoderAttention(channels: channels, groups: groups)] : []
  }

  func callAsFunction(_ x: MLXArray) -> MLXArray {
    var h = resnets[0](x)
    if let attention = attentions.first { h = attention(h) }
    return resnets[1](h)
  }
}

final class AutoencoderUpBlock: Module {
  @ModuleInfo(key: "resnets") var resnets: [DiffusionResnetBlock]
  @ModuleInfo(key: "upsamplers") var upsamplers: [DiffusionUpsample]

  init(inputs: Int, outputs: Int, layers: Int, groups: Int, upsample: Bool) {
    _resnets.wrappedValue = (0 ..< layers).map { index in
      DiffusionResnetBlock(inputs: index == 0 ? inputs : outputs, outputs: outputs, timeEmbeddingChannels: nil,
        groups: groups, eps: 1e-6)
    }
    _upsamplers.wrappedValue = upsample ? [DiffusionUpsample(channels: outputs)] : []
  }

  /// Evaluated layer by layer: a decoder graph evaluated whole keeps every full-resolution
  /// intermediate alive at once (measured 4.6 GB above the weights at 512×512).
  func callAsFunction(_ x: MLXArray) -> MLXArray {
    var h = x
    for resnet in resnets { h = resnet(h); eval(h) }
    if let upsampler = upsamplers.first { h = upsampler(h); eval(h) }
    return h
  }
}

final class AutoencoderDecoder: Module {
  @ModuleInfo(key: "conv_in") var convIn: Conv2d
  @ModuleInfo(key: "mid_block") var midBlock: AutoencoderMidBlock
  @ModuleInfo(key: "up_blocks") var upBlocks: [AutoencoderUpBlock]
  @ModuleInfo(key: "conv_norm_out") var convNormOut: GroupNorm
  @ModuleInfo(key: "conv_out") var convOut: Conv2d

  init(_ configuration: AutoencoderKLConfiguration) {
    let reversed = Array(configuration.blockOutChannels.reversed())
    _convIn.wrappedValue = Conv2d(
      inputChannels: configuration.latentChannels, outputChannels: reversed[0], kernelSize: 3, padding: 1)
    _midBlock.wrappedValue = AutoencoderMidBlock(
      channels: reversed[0], groups: configuration.groups, attention: configuration.midBlockAttention)
    var previous = reversed[0]
    _upBlocks.wrappedValue = reversed.enumerated().map { index, channels in
      defer { previous = channels }
      return AutoencoderUpBlock(inputs: previous, outputs: channels, layers: configuration.layersPerBlock + 1,
        groups: configuration.groups, upsample: index < reversed.count - 1)
    }
    _convNormOut.wrappedValue = diffusionGroupNorm(configuration.blockOutChannels[0], groups: configuration.groups, eps: 1e-6)
    _convOut.wrappedValue = Conv2d(
      inputChannels: configuration.blockOutChannels[0], outputChannels: configuration.outChannels, kernelSize: 3, padding: 1)
  }

  func callAsFunction(_ z: MLXArray) -> MLXArray {
    var h = midBlock(convIn(z))
    eval(h)
    for block in upBlocks { h = block(h) }
    return convOut(silu(convNormOut(h)))
  }
}

/// The decoder, optional Stable Diffusion encoder/`quant_conv`, and the VAE's `post_quant_conv`.
final class AutoencoderKL: Module {
  let configuration: AutoencoderKLConfiguration
  @ModuleInfo(key: "encoder") var encoder: AutoencoderEncoder?
  @ModuleInfo(key: "quant_conv") var quantConv: Conv2d?
  @ModuleInfo(key: "decoder") var decoder: AutoencoderDecoder
  @ModuleInfo(key: "post_quant_conv") var postQuantConv: Conv2d?
  var canEncode: Bool { encoder != nil && quantConv != nil }

  static func rename(_ key: String) -> String { HF2000DiffusionWeightKeys.vae(key) }

  init(_ configuration: AutoencoderKLConfiguration, supportsEncoding: Bool = false) {
    self.configuration = configuration
    let canEncode = supportsEncoding && configuration.useQuantConv
    _encoder.wrappedValue = canEncode ? AutoencoderEncoder(configuration) : nil
    _quantConv.wrappedValue = canEncode
      ? Conv2d(inputChannels: configuration.latentChannels * 2, outputChannels: configuration.latentChannels * 2, kernelSize: 1)
      : nil
    _decoder.wrappedValue = AutoencoderDecoder(configuration)
    _postQuantConv.wrappedValue = configuration.usePostQuantConv
      ? Conv2d(inputChannels: configuration.latentChannels, outputChannels: configuration.latentChannels, kernelSize: 1)
      : nil
  }

  /// Latents `[B, h, w, C]` (already in the model's latent space) to pixels in 0…1, `[B, H, W, 3]`.
  func decode(_ latents: MLXArray) -> MLXArray {
    // Computed in the decoder's own precision (float32, or bfloat16 for FLUX as diffusers runs it).
    var z = (latents.asType(.float32) / configuration.scalingFactor + configuration.shiftFactor)
      .asType(decoder.convIn.weight.dtype)
    if let postQuantConv { z = postQuantConv(z) }
    return clip(decoder(z).asType(.float32) / 2 + 0.5, min: 0, max: 1)
  }

  /// FLUX stays decode-only; Stable Diffusion loads encoder weights only when its VAE has quant_conv.
  func keep(_ key: String) -> Bool {
    if key.hasPrefix("decoder.") { return true }
    if key.hasPrefix("post_quant_conv.") { return postQuantConv != nil }
    if canEncode && (key.hasPrefix("encoder.") || key.hasPrefix("quant_conv.")) { return true }
    return false
  }
}
