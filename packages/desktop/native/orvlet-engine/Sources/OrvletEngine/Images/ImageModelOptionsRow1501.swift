// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// What an image model on this Mac accepts, read from its own configuration files before it is loaded
// (specs/orvlet-engine-images.md, "Options of the chosen model"). The Images panel offers only these
// sizes, counts, edits and settings; the route still checks every request against the loaded pipeline.

import Foundation

struct ImageModelOptions: Codable, Equatable, Sendable {
  /// `flux`, `stable-diffusion` or `flux2-klein`.
  var family: String
  var familyName: String
  /// The size `auto` (or no size) produces.
  var nativeWidth: Int
  var nativeHeight: Int
  /// Each side must be a multiple of this.
  var sizeMultiple: Int
  var minSide: Int
  var maxSide: Int
  var maxPixels: Int
  /// Images per request (`n`).
  var maxImages: Int
  var defaultSteps: Int
  var maxSteps: Int
  /// `guidance_scale` is accepted.
  var guidance: Bool
  var negativePrompt: Bool
  /// Image-to-image and masked edits (`image`, `mask`, `strength`).
  var editing: Bool
  /// Why editing is not available, when it is not.
  var editingReason: String?
  /// ControlNet conditioning.
  var control: Bool
  /// The JSON caption shape the family was trained on (row 2653); nil for a family with a free-text prompt.
  var structuredCaption: ImageStructuredCaption?

  /// The caption shape of a family, or nil when its prompt is free text.
  static func caption(for family: ImageModelFamily) -> ImageStructuredCaption? {
    family == .flux2Klein ? ImageCaptionSchemasRow2653.flux2 : nil
  }

  /// The options of a folder of a supported family, or nil when its configuration cannot be read
  /// (the request route then reports the problem when the model loads).
  static func read(folder: URL, family: ImageModelFamily) -> ImageModelOptions? {
    do {
      switch family {
      case .flux:
        let vae = try AutoencoderKLConfiguration(json: ImagePipelineLoader.config(folder, "vae"))
        let transformer = try FluxTransformerConfiguration(json: ImagePipelineLoader.config(folder, "transformer"))
        return options(family, side: 1024, multiple: 2 * vae.downsampling,
          defaultSteps: transformer.guidanceEmbeds ? 28 : 4, maxSteps: 50, guidance: transformer.guidanceEmbeds,
          negativePrompt: false, editingReason: "FLUX.1 makes images from text only in the Orvlet Engine; it has no image-to-image or masked edits.",
          control: false)
      case .stableDiffusion:
        let vae = try AutoencoderKLConfiguration(json: ImagePipelineLoader.config(folder, "vae"))
        let unet = try StableDiffusionUNetConfiguration(json: ImagePipelineLoader.config(folder, "unet"))
        let multiple = vae.downsampling << unet.downsamplings
        return options(family, side: max(multiple, vae.downsampling * unet.sampleSize), multiple: multiple,
          defaultSteps: 25, maxSteps: 100, guidance: true, negativePrompt: true,
          editingReason: vae.useQuantConv ? nil : "This Stable Diffusion VAE is decode-only (use_quant_conv is false), so it cannot read a source image.",
          control: true)
      case .flux2Klein:
        let architecture = try ImageModelFiles.flux2KleinArchitecture(folder)
        let vae = try Flux2KleinVAEConfigurationRow1414(json: ImagePipelineLoader.config(folder, "vae"))
        let canEncode = ImageModelFiles.flux2KleinVAECanEncode(at: folder)
        return options(family, side: 1024, multiple: 2 * vae.autoencoder.downsampling,
          defaultSteps: architecture.isDistilled ? 4 : 50, maxSteps: 50, guidance: !architecture.isDistilled,
          negativePrompt: !architecture.isDistilled,
          editingReason: canEncode ? nil : "This FLUX.2 Klein VAE does not include encoder weights for image-to-image or reference edits.",
          control: false)
      }
    } catch {
      return nil
    }
  }

  private static func options(_ family: ImageModelFamily, side: Int, multiple: Int, defaultSteps: Int, maxSteps: Int,
    guidance: Bool, negativePrompt: Bool, editingReason: String?, control: Bool) -> ImageModelOptions {
    ImageModelOptions(
      family: family.rawValue, familyName: family.displayName, nativeWidth: side, nativeHeight: side,
      sizeMultiple: multiple, minSide: ImageGenerationRequest.sideRange.lowerBound,
      maxSide: ImageGenerationRequest.sideRange.upperBound, maxPixels: ImageGenerationRequest.maximumPixels,
      maxImages: ImageGenerationRequest.maximumImages, defaultSteps: defaultSteps,
      maxSteps: min(maxSteps, ImageGenerationRequest.maximumSteps), guidance: guidance, negativePrompt: negativePrompt,
      editing: editingReason == nil, editingReason: editingReason, control: control, structuredCaption: caption(for: family))
  }

  /// The same facts from a loaded pipeline: the options read from files must agree with it.
  static func of(_ pipeline: any ImagePipeline) -> ImageModelOptions {
    ImageModelOptions(
      family: pipeline.family.rawValue, familyName: pipeline.family.displayName,
      nativeWidth: pipeline.defaultSide, nativeHeight: pipeline.defaultSide, sizeMultiple: pipeline.sizeMultiple,
      minSide: ImageGenerationRequest.sideRange.lowerBound, maxSide: ImageGenerationRequest.sideRange.upperBound,
      maxPixels: ImageGenerationRequest.maximumPixels, maxImages: ImageGenerationRequest.maximumImages,
      defaultSteps: pipeline.defaultSteps, maxSteps: min(pipeline.maximumSteps, ImageGenerationRequest.maximumSteps),
      guidance: pipeline.acceptsGuidance, negativePrompt: pipeline.acceptsNegativePrompt,
      editing: pipeline.supportsImageEditing, editingReason: nil, control: pipeline.family == .stableDiffusion,
      structuredCaption: caption(for: pipeline.family))
  }
}
