// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// FLUX.2 Klein's patch-normalized latent decoder. The VAE decoder weights keep Diffusers' names;
// its image encoder is loaded only for adapter training and evaluation (row 1559), which turn dataset
// images into the packed, BatchNorm-normalized tokens the transformer denoises.

import Foundation
import MLX
import MLXNN

struct Flux2KleinVAEConfigurationRow1414: Sendable, Equatable {
  let autoencoder: AutoencoderKLConfiguration
  let batchNormEpsilon: Float
  let patchSize: [Int]

  init(json: [String: Any]) throws {
    guard json["_class_name"] as? String == "AutoencoderKLFlux2" else {
      throw ImageModelFailure.invalidModel("FLUX.2 Klein requires an AutoencoderKLFlux2 VAE.")
    }
    autoencoder = try AutoencoderKLConfiguration(json: json)
    batchNormEpsilon = Float(json["batch_norm_eps"] as? Double ?? 0)
    patchSize = json["patch_size"] as? [Int] ?? []
    guard autoencoder.latentChannels == 32,
      autoencoder.downsampling == 8,
      autoencoder.groups == 32,
      autoencoder.usePostQuantConv,
      autoencoder.useQuantConv,
      autoencoder.midBlockAttention,
      batchNormEpsilon == 1e-4,
      patchSize == [2, 2],
      (json["in_channels"] as? Int ?? 0) == 3,
      (json["out_channels"] as? Int ?? 0) == 3 else {
      throw ImageModelFailure.invalidModel("The FLUX.2 Klein VAE configuration is unsupported.")
    }
  }
}

private final class Flux2KleinLatentStatisticsRow1414: Module {
  @ParameterInfo(key: "running_mean") var runningMean: MLXArray
  @ParameterInfo(key: "running_var") var runningVariance: MLXArray

  init(featureCount: Int) {
    _runningMean.wrappedValue = MLXArray.zeros([featureCount])
    _runningVariance.wrappedValue = MLXArray.ones([featureCount])
  }
}

private final class Flux2KleinVAEDecoderWeightsRow1414: Module {
  @ModuleInfo(key: "decoder") var decoder: AutoencoderDecoder
  @ModuleInfo(key: "post_quant_conv") var postQuantConv: Conv2d
  @ModuleInfo(key: "bn") var latentStatistics: Flux2KleinLatentStatisticsRow1414
  @ModuleInfo(key: "encoder") var encoder: AutoencoderEncoder?
  @ModuleInfo(key: "quant_conv") var quantConv: Conv2d?

  init(configuration: Flux2KleinVAEConfigurationRow1414, supportsEncoding: Bool = false) {
    let vae = configuration.autoencoder
    _encoder.wrappedValue = supportsEncoding ? AutoencoderEncoder(vae) : nil
    _quantConv.wrappedValue = supportsEncoding
      ? Conv2d(inputChannels: vae.latentChannels * 2, outputChannels: vae.latentChannels * 2, kernelSize: 1) : nil
    _decoder.wrappedValue = AutoencoderDecoder(vae)
    _postQuantConv.wrappedValue = Conv2d(
      inputChannels: vae.latentChannels, outputChannels: vae.latentChannels, kernelSize: 1)
    _latentStatistics.wrappedValue = Flux2KleinLatentStatisticsRow1414(
      featureCount: vae.latentChannels * configuration.patchSize.reduce(1, *))
  }
}

/// Decoder-only FLUX.2 Klein VAE adapter. Transformer output tokens are BN-normalized patch vectors.
final class Flux2KleinVAERow1414 {
  let configuration: Flux2KleinVAEConfigurationRow1414
  let dtype: DType
  private let weights: Flux2KleinVAEDecoderWeightsRow1414

  init(folder: URL, dtype: DType = .bfloat16, supportsEncoding: Bool = false) throws {
    self.dtype = dtype
    configuration = try Flux2KleinVAEConfigurationRow1414(json: ImagePipelineLoader.config(folder, "vae"))
    weights = Flux2KleinVAEDecoderWeightsRow1414(configuration: configuration, supportsEncoding: supportsEncoding)
    try ImagePipelineLoader.loadWeights(
      weights,
      directory: folder.appendingPathComponent("vae"),
      dtype: dtype,
      keep: {
        $0.hasPrefix("decoder.") || $0.hasPrefix("post_quant_conv.")
          || $0 == "bn.running_mean" || $0 == "bn.running_var"
          || (supportsEncoding && ($0.hasPrefix("encoder.") || $0.hasPrefix("quant_conv.")))
      },
      rename: AutoencoderKL.rename,
      scalarCounters: ["bn.num_batches_tracked"])
  }

  var canEncode: Bool { weights.encoder != nil && weights.quantConv != nil }

  /// Encodes RGB pixels `[B, H, W, 3]` in `[-1, 1]` to the normalized `[B, (H/16)*(W/16), 128]` tokens
  /// the transformer denoises: the posterior mean (diffusers' `argmax` sampling), 2x2-patch-packed and
  /// BatchNorm-normalized, the inverse of `decode`. Deterministic.
  func encode(_ pixels: MLXArray) throws -> MLXArray {
    guard let encoder = weights.encoder, let quantConv = weights.quantConv else {
      throw CoreFailure(code: "unavailable_capability", message: "This FLUX.2 Klein VAE was loaded without its image encoder.")
    }
    let vae = configuration.autoencoder
    guard pixels.ndim == 4, pixels.dim(3) == 3, pixels.dim(1) % (vae.downsampling * 2) == 0,
      pixels.dim(2) % (vae.downsampling * 2) == 0 else {
      throw ImageModelFailure.invalidModel("The FLUX.2 Klein VAE encoder needs square-or-rectangular pixels in multiples of 16.")
    }
    let moments = quantConv(encoder(pixels.asType(dtype))).asType(.float32)
    let mean = moments[0..., 0..., 0..., ..<vae.latentChannels]
    let tokens = Flux2KleinPatchLayoutRow1414.pack(mean)
    let normalized = Self.normalize(
      tokens, mean: weights.latentStatistics.runningMean, variance: weights.latentStatistics.runningVariance,
      epsilon: configuration.batchNormEpsilon)
    eval(normalized)
    return normalized
  }

  /// Decodes normalized `[B, (h/2)*(w/2), 128]` transformer output tokens to `[B, H, W, 3]` pixels.
  func decode(_ tokens: MLXArray, imageHeight: Int, imageWidth: Int) throws -> MLXArray {
    let vae = configuration.autoencoder
    guard imageHeight > 0, imageWidth > 0,
      imageHeight % (vae.downsampling * 2) == 0,
      imageWidth % (vae.downsampling * 2) == 0,
      tokens.ndim == 3,
      tokens.dim(0) > 0,
      tokens.dim(1) == (imageHeight / vae.downsampling / 2) * (imageWidth / vae.downsampling / 2),
      tokens.dim(2) == vae.latentChannels * configuration.patchSize.reduce(1, *) else {
      throw ImageModelFailure.invalidModel("The FLUX.2 Klein VAE received an incompatible latent grid.")
    }

    let unnormalized = Self.denormalize(
      tokens,
      mean: weights.latentStatistics.runningMean,
      variance: weights.latentStatistics.runningVariance,
      epsilon: configuration.batchNormEpsilon)
    let latentHeight = imageHeight / vae.downsampling
    let latentWidth = imageWidth / vae.downsampling
    let latents = Flux2KleinPatchLayoutRow1414.unpack(
      unnormalized, height: latentHeight, width: latentWidth, channels: vae.latentChannels)
    return try decodeLatents(latents)
  }

  /// Decodes denormalized, unpatchified `[B, H/8, W/8, 32]` latents to `[B, H, W, 3]` pixels.
  func decodeLatents(_ latents: MLXArray) throws -> MLXArray {
    let decoded = weights.decoder(weights.postQuantConv(latents.asType(dtype))).asType(.float32)
    let pixels = clip(decoded / 2 + 0.5, min: 0, max: 1)
    eval(pixels)
    try Task.checkCancellation()
    return pixels
  }

  static func normalize(
    _ values: MLXArray, mean: MLXArray, variance: MLXArray, epsilon: Float
  ) -> MLXArray {
    let typedMean = mean.reshaped(1, 1, -1).asType(values.dtype)
    let standardDeviation = sqrt(variance.reshaped(1, 1, -1).asType(values.dtype) + epsilon)
    return (values - typedMean) / standardDeviation
  }

  static func denormalize(
    _ values: MLXArray, mean: MLXArray, variance: MLXArray, epsilon: Float
  ) -> MLXArray {
    let typedMean = mean.reshaped(1, 1, -1).asType(values.dtype)
    let standardDeviation = sqrt(variance.reshaped(1, 1, -1).asType(values.dtype) + epsilon)
    return values * standardDeviation + typedMean
  }
}
