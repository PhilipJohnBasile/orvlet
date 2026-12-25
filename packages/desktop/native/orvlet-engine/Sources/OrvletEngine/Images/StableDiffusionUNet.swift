// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Stable Diffusion 1.x/2.x's `UNet2DConditionModel` (diffusers parameter names, Apache-2.0),
// configuration-driven so distilled variants (fewer blocks, no mid block) load too.

import Foundation
import MLX
import MLXNN

struct StableDiffusionUNetConfiguration: Sendable, Equatable {
  var inChannels: Int
  var outChannels: Int
  var blockOutChannels: [Int]
  var layersPerBlock: Int
  var downBlocks: [String]
  var upBlocks: [String]
  var hasMidBlock: Bool
  var crossAttentionChannels: Int
  var heads: [Int]
  var groups: Int
  var eps: Float
  var linearProjection: Bool
  var transformerLayers: Int
  /// The latent side it was trained at (64 → 512 pixels).
  var sampleSize: Int

  init(json: [String: Any]) throws {
    sampleSize = min(max(json["sample_size"] as? Int ?? 64, 32), 256)
    inChannels = json["in_channels"] as? Int ?? 4
    outChannels = json["out_channels"] as? Int ?? 4
    blockOutChannels = json["block_out_channels"] as? [Int] ?? [320, 640, 1280, 1280]
    layersPerBlock = json["layers_per_block"] as? Int ?? 2
    downBlocks = json["down_block_types"] as? [String] ?? []
    upBlocks = json["up_block_types"] as? [String] ?? []
    let mid = json["mid_block_type"]
    hasMidBlock = mid is NSNull ? false : (mid as? String ?? "UNetMidBlock2DCrossAttn") == "UNetMidBlock2DCrossAttn"
    if let midName = mid as? String, midName != "UNetMidBlock2DCrossAttn" {
      throw ImageModelFailure.invalidModel("The UNet mid block \(midName) is not supported.")
    }
    crossAttentionChannels = json["cross_attention_dim"] as? Int ?? 768
    let count = blockOutChannels.count
    // diffusers reads `attention_head_dim` as the number of heads when `num_attention_heads` is absent.
    let headSetting = json["num_attention_heads"] is NSNull || json["num_attention_heads"] == nil
      ? json["attention_head_dim"] : json["num_attention_heads"]
    if let single = headSetting as? Int { heads = Array(repeating: single, count: count) }
    else if let list = headSetting as? [Int], list.count == count { heads = list }
    else { heads = Array(repeating: 8, count: count) }
    groups = json["norm_num_groups"] as? Int ?? 32
    eps = Float(json["norm_eps"] as? Double ?? 1e-5)
    linearProjection = json["use_linear_projection"] as? Bool ?? false
    transformerLayers = json["transformer_layers_per_block"] as? Int ?? 1
    let supportedDown: Set<String> = ["CrossAttnDownBlock2D", "DownBlock2D"]
    let supportedUp: Set<String> = ["CrossAttnUpBlock2D", "UpBlock2D"]
    guard count >= 2, count <= 6, downBlocks.count == count, upBlocks.count == count,
      downBlocks.allSatisfy(supportedDown.contains), upBlocks.allSatisfy(supportedUp.contains),
      (1...4).contains(layersPerBlock), transformerLayers == 1,
      json["class_embed_type"] == nil || json["class_embed_type"] is NSNull,
      json["addition_embed_type"] == nil || json["addition_embed_type"] is NSNull,
      zip(blockOutChannels, heads).allSatisfy({ $0 % $1 == 0 && $0 % groups == 0 }) else {
      throw ImageModelFailure.invalidModel("This UNet's configuration (SDXL, class or addition embeddings, other block types) is not supported.")
    }
  }

  /// How many times the latent grid is halved.
  var downsamplings: Int { blockOutChannels.count - 1 }
}

/// `BasicTransformerBlock`: self-attention, cross-attention to the prompt, GEGLU feed-forward.
final class StableDiffusionTransformerBlock: Module {
  @ModuleInfo(key: "norm1") var norm1: LayerNorm
  @ModuleInfo(key: "attn1") var attn1: DiffusionAttention
  @ModuleInfo(key: "norm2") var norm2: LayerNorm
  @ModuleInfo(key: "attn2") var attn2: DiffusionAttention
  @ModuleInfo(key: "norm3") var norm3: LayerNorm
  @ModuleInfo(key: "ff") var feedForward: StableDiffusionGEGLU

  init(channels: Int, heads: Int, contextChannels: Int) {
    let headChannels = channels / heads
    _norm1.wrappedValue = LayerNorm(dimensions: channels)
    _attn1.wrappedValue = DiffusionAttention(queryChannels: channels, heads: heads, headChannels: headChannels, projectionBias: false)
    _norm2.wrappedValue = LayerNorm(dimensions: channels)
    _attn2.wrappedValue = DiffusionAttention(
      queryChannels: channels, contextChannels: contextChannels, heads: heads, headChannels: headChannels, projectionBias: false)
    _norm3.wrappedValue = LayerNorm(dimensions: channels)
    _feedForward.wrappedValue = StableDiffusionGEGLU(channels)
  }

  func callAsFunction(_ x: MLXArray, context: MLXArray) -> MLXArray {
    var h = x + attn1(norm1(x))
    h = h + attn2(norm2(h), context: context)
    return h + feedForward(norm3(h))
  }
}

/// `FeedForward` with GEGLU: `ff.net.0.proj` (renamed `proj_in`) and `ff.net.2` (`proj_out`).
final class StableDiffusionGEGLU: Module, UnaryLayer {
  @ModuleInfo(key: "proj_in") var projIn: Linear
  @ModuleInfo(key: "proj_out") var projOut: Linear

  init(_ channels: Int) {
    _projIn.wrappedValue = ComputeLinear(channels, channels * 8)
    _projOut.wrappedValue = ComputeLinear(channels * 4, channels)
  }

  func callAsFunction(_ x: MLXArray) -> MLXArray {
    let parts = split(projIn(x), parts: 2, axis: -1)
    return projOut(parts[0] * gelu(parts[1]))
  }
}

/// `Transformer2DModel` for one resolution: group norm, 1×1 (or linear) projection in, the
/// transformer block, projection out, residual.
final class StableDiffusionSpatialTransformer: Module {
  let linearProjection: Bool
  @ModuleInfo(key: "norm") var norm: GroupNorm
  @ModuleInfo(key: "proj_in") var projIn: Module
  @ModuleInfo(key: "transformer_blocks") var blocks: [StableDiffusionTransformerBlock]
  @ModuleInfo(key: "proj_out") var projOut: Module

  init(channels: Int, heads: Int, contextChannels: Int, groups: Int, linearProjection: Bool) {
    self.linearProjection = linearProjection
    _norm.wrappedValue = diffusionGroupNorm(channels, groups: groups, eps: 1e-6)
    _projIn.wrappedValue = linearProjection ? Linear(channels, channels) : Conv2d(inputChannels: channels, outputChannels: channels, kernelSize: 1)
    _blocks.wrappedValue = [StableDiffusionTransformerBlock(channels: channels, heads: heads, contextChannels: contextChannels)]
    _projOut.wrappedValue = linearProjection ? Linear(channels, channels) : Conv2d(inputChannels: channels, outputChannels: channels, kernelSize: 1)
  }

  func callAsFunction(_ x: MLXArray, context: MLXArray) -> MLXArray {
    let (batch, height, width, channels) = (x.dim(0), x.dim(1), x.dim(2), x.dim(3))
    // Both projections are per-position, so either form works on channels-last tensors.
    var h = (projIn as! UnaryLayer)(norm(x)).reshaped(batch, height * width, channels)
    for block in blocks { h = block(h, context: context) }
    h = (projOut as! UnaryLayer)(h.reshaped(batch, height, width, channels))
    return x + h
  }
}

final class StableDiffusionDownBlock: Module {
  @ModuleInfo(key: "resnets") var resnets: [DiffusionResnetBlock]
  @ModuleInfo(key: "attentions") var attentions: [StableDiffusionSpatialTransformer]
  @ModuleInfo(key: "downsamplers") var downsamplers: [DiffusionDownsample]

  init(inputs: Int, outputs: Int, configuration: StableDiffusionUNetConfiguration, heads: Int, attention: Bool, downsample: Bool) {
    let time = configuration.blockOutChannels[0] * 4
    _resnets.wrappedValue = (0 ..< configuration.layersPerBlock).map { index in
      DiffusionResnetBlock(inputs: index == 0 ? inputs : outputs, outputs: outputs, timeEmbeddingChannels: time,
        groups: configuration.groups, eps: configuration.eps)
    }
    _attentions.wrappedValue = attention ? (0 ..< configuration.layersPerBlock).map { _ in
      StableDiffusionSpatialTransformer(channels: outputs, heads: heads, contextChannels: configuration.crossAttentionChannels,
        groups: configuration.groups, linearProjection: configuration.linearProjection)
    } : []
    _downsamplers.wrappedValue = downsample ? [DiffusionDownsample(channels: outputs)] : []
  }

  func callAsFunction(_ x: MLXArray, time: MLXArray, context: MLXArray, skips: inout [MLXArray]) -> MLXArray {
    var h = x
    for (index, resnet) in resnets.enumerated() {
      h = resnet(h, timeEmbedding: time)
      if index < attentions.count { h = attentions[index](h, context: context) }
      skips.append(h)
    }
    if let downsampler = downsamplers.first {
      h = downsampler(h)
      skips.append(h)
    }
    return h
  }
}

final class StableDiffusionUpBlock: Module {
  @ModuleInfo(key: "resnets") var resnets: [DiffusionResnetBlock]
  @ModuleInfo(key: "attentions") var attentions: [StableDiffusionSpatialTransformer]
  @ModuleInfo(key: "upsamplers") var upsamplers: [DiffusionUpsample]

  init(inputs: Int, previousOutputs: Int, outputs: Int, configuration: StableDiffusionUNetConfiguration, heads: Int,
    attention: Bool, upsample: Bool) {
    let time = configuration.blockOutChannels[0] * 4
    let layers = configuration.layersPerBlock + 1
    _resnets.wrappedValue = (0 ..< layers).map { index in
      let skip = index == layers - 1 ? inputs : outputs
      let input = index == 0 ? previousOutputs : outputs
      return DiffusionResnetBlock(inputs: input + skip, outputs: outputs, timeEmbeddingChannels: time,
        groups: configuration.groups, eps: configuration.eps)
    }
    _attentions.wrappedValue = attention ? (0 ..< layers).map { _ in
      StableDiffusionSpatialTransformer(channels: outputs, heads: heads, contextChannels: configuration.crossAttentionChannels,
        groups: configuration.groups, linearProjection: configuration.linearProjection)
    } : []
    _upsamplers.wrappedValue = upsample ? [DiffusionUpsample(channels: outputs)] : []
  }

  func callAsFunction(_ x: MLXArray, time: MLXArray, context: MLXArray, skips: inout [MLXArray]) -> MLXArray {
    var h = x
    for (index, resnet) in resnets.enumerated() {
      h = resnet(concatenated([h, skips.removeLast()], axis: -1), timeEmbedding: time)
      if index < attentions.count { h = attentions[index](h, context: context) }
    }
    if let upsampler = upsamplers.first { h = upsampler(h) }
    return h
  }
}

final class StableDiffusionMidBlock: Module {
  @ModuleInfo(key: "resnets") var resnets: [DiffusionResnetBlock]
  @ModuleInfo(key: "attentions") var attentions: [StableDiffusionSpatialTransformer]

  init(channels: Int, configuration: StableDiffusionUNetConfiguration, heads: Int) {
    let time = configuration.blockOutChannels[0] * 4
    _resnets.wrappedValue = (0 ..< 2).map { _ in
      DiffusionResnetBlock(inputs: channels, outputs: channels, timeEmbeddingChannels: time, groups: configuration.groups,
        eps: configuration.eps)
    }
    _attentions.wrappedValue = [StableDiffusionSpatialTransformer(channels: channels, heads: heads,
      contextChannels: configuration.crossAttentionChannels, groups: configuration.groups,
      linearProjection: configuration.linearProjection)]
  }

  func callAsFunction(_ x: MLXArray, time: MLXArray, context: MLXArray) -> MLXArray {
    let h = attentions[0](resnets[0](x, timeEmbedding: time), context: context)
    return resnets[1](h, timeEmbedding: time)
  }
}

final class StableDiffusionUNet: Module {
  let configuration: StableDiffusionUNetConfiguration
  @ModuleInfo(key: "conv_in") var convIn: Conv2d
  @ModuleInfo(key: "time_embedding") var timeEmbedding: DiffusionMLPEmbedding
  @ModuleInfo(key: "down_blocks") var downBlocks: [StableDiffusionDownBlock]
  @ModuleInfo(key: "mid_block") var midBlock: StableDiffusionMidBlock?
  @ModuleInfo(key: "up_blocks") var upBlocks: [StableDiffusionUpBlock]
  @ModuleInfo(key: "conv_norm_out") var convNormOut: GroupNorm
  @ModuleInfo(key: "conv_out") var convOut: Conv2d

  init(_ configuration: StableDiffusionUNetConfiguration) {
    self.configuration = configuration
    let channels = configuration.blockOutChannels
    _convIn.wrappedValue = Conv2d(inputChannels: configuration.inChannels, outputChannels: channels[0], kernelSize: 3, padding: 1)
    _timeEmbedding.wrappedValue = DiffusionMLPEmbedding(channels[0], channels[0] * 4)
    var output = channels[0]
    _downBlocks.wrappedValue = configuration.downBlocks.enumerated().map { index, type in
      let input = output
      output = channels[index]
      return StableDiffusionDownBlock(inputs: input, outputs: output, configuration: configuration,
        heads: configuration.heads[index], attention: type == "CrossAttnDownBlock2D", downsample: index < channels.count - 1)
    }
    _midBlock.wrappedValue = configuration.hasMidBlock
      ? StableDiffusionMidBlock(channels: channels.last!, configuration: configuration, heads: configuration.heads.last!) : nil
    let reversed = Array(channels.reversed()), reversedHeads = Array(configuration.heads.reversed())
    output = reversed[0]
    _upBlocks.wrappedValue = configuration.upBlocks.enumerated().map { index, type in
      let previous = output
      output = reversed[index]
      let input = reversed[min(index + 1, reversed.count - 1)]
      return StableDiffusionUpBlock(inputs: input, previousOutputs: previous, outputs: output, configuration: configuration,
        heads: reversedHeads[index], attention: type == "CrossAttnUpBlock2D", upsample: index < reversed.count - 1)
    }
    _convNormOut.wrappedValue = diffusionGroupNorm(channels[0], groups: configuration.groups, eps: configuration.eps)
    _convOut.wrappedValue = Conv2d(inputChannels: channels[0], outputChannels: configuration.outChannels, kernelSize: 3, padding: 1)
  }

  /// The predicted noise for channels-last latents `[B, h, w, 4]` at integer `timestep` values `[B]`.
  /// A ControlNet's residuals are added to every skip connection and to the mid block output.
  func callAsFunction(_ latents: MLXArray, timestep: MLXArray, context: MLXArray,
    control: ControlNetResiduals? = nil) -> MLXArray {
    let dtype = convIn.weight.dtype
    let features = diffusionTimestepEmbedding(
      timestep, dimensions: configuration.blockOutChannels[0], flipSinToCos: true, downscaleFreqShift: 0).asType(dtype)
    let time = timeEmbedding(features)
    let context = context.asType(dtype)
    var h = convIn(latents.asType(dtype))
    var skips = [h]
    for block in downBlocks { h = block(h, time: time, context: context, skips: &skips) }
    if let control {
      precondition(control.down.count == skips.count && midBlock != nil, "ControlNet residuals do not match this UNet")
      skips = zip(skips, control.down).map { $0 + $1.asType(dtype) }
    }
    if let midBlock { h = midBlock(h, time: time, context: context) }
    if let control { h = h + control.mid.asType(dtype) }
    for block in upBlocks { h = block(h, time: time, context: context, skips: &skips) }
    return convOut(silu(convNormOut(h)))
  }

  static func rename(_ key: String) -> String {
    key.replacingOccurrences(of: ".to_out.0.", with: ".to_out.")
      .replacingOccurrences(of: ".ff.net.0.proj.", with: ".ff.proj_in.")
      .replacingOccurrences(of: ".ff.net.2.", with: ".ff.proj_out.")
  }
}
