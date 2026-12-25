// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Stable Diffusion's AutoencoderKL encoder, matching the diffusers parameter names and NHWC
// execution used by the Orvlet Engine's decoder. FLUX remains decode-only.

import MLX
import MLXNN

final class AutoencoderDownsample: Module, UnaryLayer {
  @ModuleInfo(key: "conv") var conv: Conv2d

  init(channels: Int) {
    _conv.wrappedValue = Conv2d(inputChannels: channels, outputChannels: channels, kernelSize: 3, stride: 2)
  }

  func callAsFunction(_ x: MLXArray) -> MLXArray {
    // diffusers' VAE downsampler pads only the right and bottom edges before a padding-free stride-2 conv.
    conv(padded(x, widths: [.init((0, 0)), .init((0, 1)), .init((0, 1)), .init((0, 0))]))
  }
}

final class AutoencoderDownBlock: Module {
  @ModuleInfo(key: "resnets") var resnets: [DiffusionResnetBlock]
  @ModuleInfo(key: "downsamplers") var downsamplers: [AutoencoderDownsample]

  init(inputs: Int, outputs: Int, layers: Int, groups: Int, downsample: Bool) {
    _resnets.wrappedValue = (0 ..< layers).map { index in
      DiffusionResnetBlock(inputs: index == 0 ? inputs : outputs, outputs: outputs, timeEmbeddingChannels: nil,
        groups: groups, eps: 1e-6)
    }
    _downsamplers.wrappedValue = downsample ? [AutoencoderDownsample(channels: outputs)] : []
  }

  func callAsFunction(_ x: MLXArray) -> MLXArray {
    var h = x
    for resnet in resnets { h = resnet(h); eval(h) }
    if let downsampler = downsamplers.first { h = downsampler(h); eval(h) }
    return h
  }
}

final class AutoencoderEncoder: Module {
  @ModuleInfo(key: "conv_in") var convIn: Conv2d
  @ModuleInfo(key: "down_blocks") var downBlocks: [AutoencoderDownBlock]
  @ModuleInfo(key: "mid_block") var midBlock: AutoencoderMidBlock
  @ModuleInfo(key: "conv_norm_out") var convNormOut: GroupNorm
  @ModuleInfo(key: "conv_out") var convOut: Conv2d

  init(_ configuration: AutoencoderKLConfiguration) {
    let channels = configuration.blockOutChannels
    _convIn.wrappedValue = Conv2d(inputChannels: configuration.outChannels, outputChannels: channels[0], kernelSize: 3, padding: 1)
    var previous = channels[0]
    _downBlocks.wrappedValue = channels.enumerated().map { index, output in
      defer { previous = output }
      return AutoencoderDownBlock(inputs: previous, outputs: output, layers: configuration.layersPerBlock,
        groups: configuration.groups, downsample: index < channels.count - 1)
    }
    _midBlock.wrappedValue = AutoencoderMidBlock(
      channels: channels.last!, groups: configuration.groups, attention: configuration.midBlockAttention)
    _convNormOut.wrappedValue = diffusionGroupNorm(channels.last!, groups: configuration.groups, eps: 1e-6)
    _convOut.wrappedValue = Conv2d(inputChannels: channels.last!, outputChannels: configuration.latentChannels * 2,
      kernelSize: 3, padding: 1)
  }

  func callAsFunction(_ pixels: MLXArray) -> MLXArray {
    var h = convIn(pixels)
    eval(h)
    for block in downBlocks { h = block(h) }
    h = midBlock(h)
    eval(h)
    return convOut(silu(convNormOut(h)))
  }
}

extension AutoencoderKL {
  /// Encodes RGB pixels in `[-1, 1]` into a deterministic posterior sample in the model's scaled
  /// latent space. A per-request seed makes image edits reproducible without touching global RNG.
  func encode(_ pixels: MLXArray, seed: UInt64) throws -> MLXArray {
    guard let encoder, let quantConv else {
      throw CoreFailure(code: "unavailable_capability", message: "This image model cannot encode source images.")
    }
    let moments = quantConv(encoder(pixels)).asType(.float32)
    let distribution = split(moments, parts: 2, axis: -1)
    let mean = distribution[0]
    let logVariance = clip(distribution[1], min: -30, max: 20)
    let noise = MLXRandom.normal(mean.shape, key: MLXRandom.key(seed ^ 0xA5A5_A5A5_A5A5_A5A5))
    let sample = (mean + exp(logVariance * 0.5) * noise) * configuration.scalingFactor
    eval(sample)
    return sample
  }
}
