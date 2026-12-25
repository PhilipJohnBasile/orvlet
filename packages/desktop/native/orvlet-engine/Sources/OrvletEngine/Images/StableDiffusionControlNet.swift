// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Stable Diffusion 1.x/2.x `ControlNetModel` (diffusers parameter names and forward order,
// Apache-2.0; specs/orvlet-engine-controlnet-row1282-v153.md). It reuses the UNet's down and mid
// blocks; only the conditioning embedding and the zero-initialized 1×1 output convolutions are new.

import Foundation
import MLX
import MLXNN

/// A local ControlNet's configuration, with the structure its base UNet must share.
struct StableDiffusionControlNetConfiguration: Sendable, Equatable {
  var unet: StableDiffusionUNetConfiguration
  var conditioningChannels: Int
  var conditioningEmbeddingChannels: [Int]

  init(json: [String: Any]) throws {
    guard json["_class_name"] as? String == "ControlNetModel" else {
      throw ImageModelFailure.invalidModel("This folder is not a diffusers ControlNetModel.")
    }
    guard (json["controlnet_conditioning_channel_order"] as? String ?? "rgb") == "rgb",
      !(json["global_pool_conditions"] as? Bool ?? false) else {
      throw ImageModelFailure.invalidModel("This ControlNet's conditioning options (BGR order or pooled conditions) are not supported.")
    }
    // A ControlNet has no up path. Mirror the down blocks so the shared UNet validation applies.
    var mirrored = json
    let down = json["down_block_types"] as? [String] ?? []
    mirrored["up_block_types"] = down.reversed().map { $0.replacingOccurrences(of: "Down", with: "Up") }
    unet = try StableDiffusionUNetConfiguration(json: mirrored)
    guard unet.inChannels == 4, unet.hasMidBlock else {
      throw ImageModelFailure.invalidModel("This ControlNet's input or mid block does not match Stable Diffusion.")
    }
    conditioningChannels = json["conditioning_channels"] as? Int ?? 3
    conditioningEmbeddingChannels = json["conditioning_embedding_out_channels"] as? [Int] ?? [16, 32, 96, 256]
    guard conditioningChannels == 3, (1...6).contains(conditioningEmbeddingChannels.count),
      conditioningEmbeddingChannels.allSatisfy({ (1...4096).contains($0) }) else {
      throw ImageModelFailure.invalidModel("This ControlNet's conditioning embedding is not supported.")
    }
  }

  /// Whether this ControlNet's residuals line up with the base UNet's skip connections.
  func matches(_ base: StableDiffusionUNetConfiguration) -> Bool {
    unet.blockOutChannels == base.blockOutChannels && unet.layersPerBlock == base.layersPerBlock
      && unet.downBlocks == base.downBlocks && unet.hasMidBlock == base.hasMidBlock
      && unet.crossAttentionChannels == base.crossAttentionChannels && unet.heads == base.heads
      && unet.linearProjection == base.linearProjection && unet.inChannels == base.inChannels
  }

  /// The family the residual layout belongs to, for the catalog and refusals.
  var baseDescription: String {
    unet.crossAttentionChannels == 1024 ? "Stable Diffusion 2.x" : "Stable Diffusion 1.x"
  }
}

/// `ControlNetConditioningEmbedding`: a small strided convolution stack from pixels to latents.
final class ControlNetConditioningEmbedding: Module {
  @ModuleInfo(key: "conv_in") var convIn: Conv2d
  @ModuleInfo(key: "blocks") var blocks: [Conv2d]
  @ModuleInfo(key: "conv_out") var convOut: Conv2d

  init(conditioningChannels: Int, channels: [Int], outputs: Int) {
    _convIn.wrappedValue = Conv2d(inputChannels: conditioningChannels, outputChannels: channels[0], kernelSize: 3, padding: 1)
    var blocks: [Conv2d] = []
    for index in 0 ..< channels.count - 1 {
      blocks.append(Conv2d(inputChannels: channels[index], outputChannels: channels[index], kernelSize: 3, padding: 1))
      blocks.append(Conv2d(inputChannels: channels[index], outputChannels: channels[index + 1], kernelSize: 3, stride: 2, padding: 1))
    }
    _blocks.wrappedValue = blocks
    _convOut.wrappedValue = Conv2d(inputChannels: channels.last!, outputChannels: outputs, kernelSize: 3, padding: 1)
  }

  func callAsFunction(_ x: MLXArray) -> MLXArray {
    var h = silu(convIn(x))
    for block in blocks { h = silu(block(h)) }
    return convOut(h)
  }
}

/// Residuals for the base UNet: one per skip connection, plus one for the mid block.
struct ControlNetResiduals {
  var down: [MLXArray]
  var mid: MLXArray
}

final class StableDiffusionControlNet: Module {
  let configuration: StableDiffusionControlNetConfiguration
  @ModuleInfo(key: "conv_in") var convIn: Conv2d
  @ModuleInfo(key: "time_embedding") var timeEmbedding: DiffusionMLPEmbedding
  @ModuleInfo(key: "controlnet_cond_embedding") var conditionEmbedding: ControlNetConditioningEmbedding
  @ModuleInfo(key: "down_blocks") var downBlocks: [StableDiffusionDownBlock]
  @ModuleInfo(key: "controlnet_down_blocks") var controlDownBlocks: [Conv2d]
  @ModuleInfo(key: "mid_block") var midBlock: StableDiffusionMidBlock
  @ModuleInfo(key: "controlnet_mid_block") var controlMidBlock: Conv2d

  init(_ configuration: StableDiffusionControlNetConfiguration) {
    self.configuration = configuration
    let unet = configuration.unet
    let channels = unet.blockOutChannels
    _convIn.wrappedValue = Conv2d(inputChannels: unet.inChannels, outputChannels: channels[0], kernelSize: 3, padding: 1)
    _timeEmbedding.wrappedValue = DiffusionMLPEmbedding(channels[0], channels[0] * 4)
    _conditionEmbedding.wrappedValue = ControlNetConditioningEmbedding(
      conditioningChannels: configuration.conditioningChannels, channels: configuration.conditioningEmbeddingChannels,
      outputs: channels[0])
    var output = channels[0]
    var zeroConvolutions = [Conv2d(inputChannels: output, outputChannels: output, kernelSize: 1)]
    _downBlocks.wrappedValue = unet.downBlocks.enumerated().map { index, type in
      let input = output
      output = channels[index]
      let last = index == channels.count - 1
      for _ in 0 ..< unet.layersPerBlock + (last ? 0 : 1) {
        zeroConvolutions.append(Conv2d(inputChannels: output, outputChannels: output, kernelSize: 1))
      }
      return StableDiffusionDownBlock(inputs: input, outputs: output, configuration: unet,
        heads: unet.heads[index], attention: type == "CrossAttnDownBlock2D", downsample: !last)
    }
    _controlDownBlocks.wrappedValue = zeroConvolutions
    _midBlock.wrappedValue = StableDiffusionMidBlock(channels: channels.last!, configuration: unet, heads: unet.heads.last!)
    _controlMidBlock.wrappedValue = Conv2d(inputChannels: channels.last!, outputChannels: channels.last!, kernelSize: 1)
  }

  /// Residuals for channels-last latents `[B, h, w, 4]` and a control image `[B, H, W, 3]` in 0…1,
  /// multiplied by `scale`.
  func callAsFunction(
    _ latents: MLXArray, timestep: MLXArray, context: MLXArray, condition: MLXArray, scale: Float
  ) -> ControlNetResiduals {
    let dtype = convIn.weight.dtype
    let features = diffusionTimestepEmbedding(
      timestep, dimensions: configuration.unet.blockOutChannels[0], flipSinToCos: true, downscaleFreqShift: 0).asType(dtype)
    let time = timeEmbedding(features)
    let context = context.asType(dtype)
    var h = convIn(latents.asType(dtype)) + conditionEmbedding(condition.asType(dtype))
    var skips = [h]
    for block in downBlocks { h = block(h, time: time, context: context, skips: &skips) }
    h = midBlock(h, time: time, context: context)
    let down = zip(skips, controlDownBlocks).map { skip, convolution in convolution(skip) * scale }
    return ControlNetResiduals(down: down, mid: controlMidBlock(h) * scale)
  }

  static func rename(_ key: String) -> String { StableDiffusionUNet.rename(key) }
}
