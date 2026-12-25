// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// FLUX.2 Klein rectified-flow loop for packed latent tokens. The caller supplies an empty-prompt
// embedding only for non-distilled checkpoints that use classifier-free guidance.

import MLX

struct Flux2KleinDenoiserRow1414 {
  let transformer: Flux2KleinTransformerRow1414

  func denoise(
    prompt: MLXArray,
    emptyPrompt: MLXArray?,
    guidanceScale: Float?,
    latents initialLatents: MLXArray,
    gridHeight: Int,
    gridWidth: Int,
    schedule: Flux2KleinScheduleRow1414,
    referenceTokens: [Flux2KleinReferenceLatentRow1414] = [],
    startIndex: Int = 0,
    preserve: (source: MLXArray, noise: MLXArray, mask: MLXArray)? = nil,
    progress: (ImageProgress) -> Void
  ) throws -> MLXArray {
    guard initialLatents.ndim == 3,
      gridHeight > 0,
      gridWidth > 0,
      initialLatents.dim(1) == gridHeight * gridWidth,
      initialLatents.dim(2) == transformer.configuration.imageChannels,
      prompt.ndim == 3,
      prompt.dim(2) == transformer.configuration.jointAttentionDimension,
      prompt.dim(0) == initialLatents.dim(0) else {
      throw ImageModelFailure.invalidModel("The FLUX.2 Klein denoiser received incompatible prompt or latent shapes.")
    }
    let useGuidance = emptyPrompt != nil && (guidanceScale ?? 1) > 1
    if useGuidance, let emptyPrompt,
      emptyPrompt.ndim != 3
        || emptyPrompt.dim(0) != initialLatents.dim(0)
        || emptyPrompt.dim(2) != transformer.configuration.jointAttentionDimension {
      throw ImageModelFailure.invalidModel("The FLUX.2 Klein negative-prompt shape does not match the model context.")
    }

    let clampedStart = max(0, min(startIndex, schedule.steps))
    let activeSteps = max(1, schedule.steps - clampedStart)
    var latents = initialLatents.asType(.float32)
    for index in clampedStart ..< schedule.steps {
      try Task.checkCancellation()
      let sigma = schedule.sigmas[index]
      let nextSigma = schedule.sigmas[index + 1]
      let positivePrediction = try transformer(
        latents: latents, context: prompt, sigma: sigma, gridHeight: gridHeight, gridWidth: gridWidth,
        referenceTokens: referenceTokens)
      let prediction: MLXArray
      if useGuidance, let emptyPrompt {
        let negativePrediction = try transformer(
          latents: latents, context: emptyPrompt, sigma: sigma, gridHeight: gridHeight, gridWidth: gridWidth,
          referenceTokens: referenceTokens)
        prediction = Self.classifierFreeGuidance(
          unconditional: negativePrediction,
          conditional: positivePrediction,
          scale: guidanceScale ?? 1)
      } else {
        prediction = positivePrediction
      }
      latents = latents + (nextSigma - sigma) * prediction.asType(.float32)
      if let preserve {
        let anchored = (1 - nextSigma) * preserve.source + nextSigma * preserve.noise
        latents = preserve.mask * latents + (1 - preserve.mask) * anchored
      }
      eval(latents)
      progress(.init(phase: "denoising", step: index - clampedStart + 1, steps: activeSteps))
    }
    try Task.checkCancellation()
    return latents
  }

  static func classifierFreeGuidance(unconditional: MLXArray, conditional: MLXArray, scale: Float) -> MLXArray {
    unconditional + scale * (conditional - unconditional)
  }
}
