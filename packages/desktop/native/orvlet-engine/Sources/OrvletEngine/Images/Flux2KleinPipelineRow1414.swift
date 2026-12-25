// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// FLUX.2 Klein text-to-image (specs/orvlet-engine-flux2-klein-row1414.md). The order of operations
// follows diffusers' `Flux2KleinPipeline` (Apache-2.0): Qwen3 prompt states, packed 128-channel
// noise, the empirical-mu FlowMatch Euler loop, BatchNorm denormalization and the Klein VAE decode.

import Foundation
import MLX
import MLXNN

final class Flux2KleinImagePipelineRow1414: ImagePipeline {
  let family = ImageModelFamily.flux2Klein
  let architecture: Flux2KleinArchitectureRow1414
  let transformer: Flux2KleinTransformerRow1414
  var computeDenoiser: Module? { transformer }
  let encoder: Flux2KleinQwen3EncoderRow1414
  let vae: Flux2KleinVAERow1414
  let schedulerConfiguration: [String: Any]

  var defaultSteps: Int { architecture.isDistilled ? 4 : 50 }
  var maximumSteps: Int { 50 }
  /// The VAE's 8× downsampling and the 2×2 latent patches.
  var sizeMultiple: Int { 2 * vae.configuration.autoencoder.downsampling }
  var defaultSide: Int { 1024 }
  var defaultGuidance: Float? { architecture.isDistilled ? nil : 4 }
  var acceptsGuidance: Bool { !architecture.isDistilled }
  var acceptsNegativePrompt: Bool { !architecture.isDistilled }
  var supportsImageEditing: Bool { vae.canEncode }

  /// - Parameter precision: bfloat16 as Klein ships; float32 for reference comparisons.
  /// - Parameters:
  ///   - loras: adapters merged into the transformer weights while they load (row 1559).
  ///   - supportsImageEncoding: also loads the VAE encoder, which adapter training and evaluation use
  ///     to turn dataset images into packed latents. Generation does not need it.
  init(folder: URL, precision: DType = .bfloat16, loras: [ResolvedDiffusionLoRAV153] = [],
    supportsImageEncoding: Bool = false) async throws {
    architecture = try ImageModelFiles.flux2KleinArchitecture(folder)
    schedulerConfiguration = try ImagePipelineLoader.config(folder, "scheduler", file: "scheduler_config.json")
    _ = try Flux2KleinScheduleRow1414(steps: 1, imageTokens: 1, configuration: schedulerConfiguration)
    transformer = Flux2KleinTransformerRow1414(configuration: architecture, dtype: precision)
    try ImagePipelineLoader.loadWeights(transformer, directory: folder.appendingPathComponent("transformer"),
      dtype: precision, rename: Flux2KleinTransformerRow1414.rename,
      loras: loras, family: .flux2Klein)
    try Task.checkCancellation()
    encoder = try await Flux2KleinQwen3EncoderRow1414(folder: folder, configuration: architecture, dtype: precision)
    try Task.checkCancellation()
    vae = try Flux2KleinVAERow1414(folder: folder, dtype: precision, supportsEncoding: supportsImageEncoding)
    try Task.checkCancellation()
  }

  /// Packed `[1, (H/16)*(W/16), 128]` noise for one seed, row-major over the latent grid.
  func noise(width: Int, height: Int, seed: UInt64) -> MLXArray {
    let rows = height / sizeMultiple, columns = width / sizeMultiple
    return MLXRandom.normal([1, rows * columns, architecture.imageChannels], key: MLXRandom.key(seed))
  }

  func generate(_ job: ImageJob, initialNoise: MLXArray?, progress: (ImageProgress) -> Void) throws -> [UInt8] {
    guard job.width % sizeMultiple == 0, job.height % sizeMultiple == 0 else {
      throw LocalAPIInputError.invalid("FLUX.2 Klein needs each side of size to be a multiple of \(sizeMultiple) pixels.")
    }
    let hasEditInputs = job.sourceImage != nil || job.maskImage != nil || !job.references.isEmpty
    if hasEditInputs {
      guard supportsImageEditing else {
        throw LocalAPIInputError.invalid("This FLUX.2 Klein VAE was loaded without encoder weights for image editing or reference conditioning.")
      }
    }
    progress(.init(phase: "encoding", step: 0, steps: job.steps))
    let prompt = try encoder.encode(job.prompt)
    let guidance = acceptsGuidance ? job.guidanceScale : nil
    let emptyPrompt = (guidance ?? 1) > 1 ? try encoder.encode(job.negativePrompt ?? "") : nil
    try Task.checkCancellation()

    let gridHeight = job.height / sizeMultiple, gridWidth = job.width / sizeMultiple
    let baseNoise = (initialNoise ?? noise(width: job.width, height: job.height, seed: job.seed)).asType(.float32)
    let schedule = try Flux2KleinScheduleRow1414(
      steps: job.steps, imageTokens: gridHeight * gridWidth, configuration: schedulerConfiguration)

    var referenceTokens: [Flux2KleinReferenceLatentRow1414] = []
    var startLatents = baseNoise
    var startIndex = 0
    var preserve: (source: MLXArray, noise: MLXArray, mask: MLXArray)? = nil
    var sourcePixelsForOutput: [UInt8]? = nil
    var outputMask: [Float]? = nil

    func encodeImage(_ png: ImageGenerationPNGInput) throws -> (latents: MLXArray, rgbBytes: [UInt8]) {
      let bytes = try png.rgbPixels(width: job.width, height: job.height)
      let values = bytes.map { Float($0) / 127.5 - 1 }
      let pixels = MLXArray(values).reshaped(1, job.height, job.width, 3)
      eval(pixels)
      let encoded = try vae.encode(pixels).asType(.float32)
      return (encoded, bytes)
    }

    if let sourceImage = job.sourceImage {
      let encoded = try encodeImage(sourceImage)
      sourcePixelsForOutput = encoded.rgbBytes
      referenceTokens.append(Flux2KleinReferenceLatentRow1414(
        latents: encoded.latents, gridHeight: gridHeight, gridWidth: gridWidth))
      let strength = job.strength ?? 0.75
      let activeSteps = max(1, min(job.steps, Int((Double(job.steps) * Double(strength)).rounded(.down))))
      startIndex = max(job.steps - activeSteps, 0)
      let sigmaStart = schedule.sigmas[startIndex]
      startLatents = (1 - sigmaStart) * encoded.latents + sigmaStart * baseNoise
      if let maskImage = job.maskImage {
        let maskPixels = try maskImage.grayPixels(width: job.width, height: job.height)
        outputMask = maskPixels
        var tokenMask = [Float](repeating: 0, count: gridHeight * gridWidth)
        for row in 0 ..< gridHeight {
          for column in 0 ..< gridWidth {
            // Sample the center pixel of each 16x16 patch token (matching Stable Diffusion's latent stride).
            let py = min(job.height - 1, row * sizeMultiple + sizeMultiple / 2)
            let px = min(job.width - 1, column * sizeMultiple + sizeMultiple / 2)
            tokenMask[row * gridWidth + column] = maskPixels[py * job.width + px]
          }
        }
        let maskArray = MLXArray(tokenMask).reshaped(1, gridHeight * gridWidth, 1)
        preserve = (source: encoded.latents, noise: baseNoise, mask: maskArray)
      }
    } else if !job.references.isEmpty {
      for reference in job.references {
        try Task.checkCancellation()
        let encoded = try encodeImage(reference.png)
        referenceTokens.append(Flux2KleinReferenceLatentRow1414(
          latents: encoded.latents, gridHeight: gridHeight, gridWidth: gridWidth))
      }
    }

    let denoised = try Flux2KleinDenoiserRow1414(transformer: transformer).denoise(
      prompt: prompt, emptyPrompt: emptyPrompt, guidanceScale: guidance, latents: startLatents,
      gridHeight: gridHeight, gridWidth: gridWidth, schedule: schedule,
      referenceTokens: referenceTokens, startIndex: startIndex, preserve: preserve,
      progress: progress)
    progress(.init(phase: "decoding", step: job.steps, steps: job.steps))
    let image = try vae.decode(denoised.asType(vae.dtype), imageHeight: job.height, imageWidth: job.width)
    let decoded = ImagePipelineLoader.bytes(image[0])
    if let sourcePixelsForOutput, let outputMask {
      return try ImageMaskCompositor.composite(generated: decoded, source: sourcePixelsForOutput, mask: outputMask)
    }
    return decoded
  }
}
