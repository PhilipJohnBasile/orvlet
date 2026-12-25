// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Loading and running the text-to-image pipelines (specs/orvlet-engine-images.md). The order of
// operations follows diffusers' `FluxPipeline` and `StableDiffusionPipeline` (Apache-2.0).

import Foundation
import CoreGraphics
import ImageIO
import MLX
import MLXNN
import Tokenizers

/// What one generation asks for, after `ImageGenerationRequest` validated it.
struct ImageJob: Sendable, Equatable {
  var prompt: String
  var negativePrompt: String?
  var width: Int
  var height: Int
  var steps: Int
  var seed: UInt64
  var guidanceScale: Float?
  var sourceImage: ImageGenerationPNGInput? = nil
  var maskImage: ImageGenerationPNGInput? = nil
  /// Reference images for conditioning (row 2691), in request order with their weights.
  var references: [ImageGenerationReference] = []
  var strength: Float? = nil
}

/// A loaded ControlNet and the prepared condition for one generation.
struct ImageControlRuntime {
  let network: StableDiffusionControlNet
  let pixels: ImageControlPixels
  let scale: Float
}

/// Progress of one image: `encoding` the prompt, each `denoising` step, `decoding` the latents.
struct ImageProgress: Sendable, Equatable {
  var phase: String
  var step: Int
  var steps: Int
}

/// A loaded pipeline. Not thread-safe: `EngineImageHost` runs one generation at a time.
protocol ImagePipeline: AnyObject {
  var family: ImageModelFamily { get }
  /// The family's defaults and limits.
  var defaultSteps: Int { get }
  var maximumSteps: Int { get }
  /// Side lengths must be multiples of this.
  var sizeMultiple: Int { get }
  /// The side of the square size used when a request names none.
  var defaultSide: Int { get }
  var defaultGuidance: Float? { get }
  var acceptsGuidance: Bool { get }
  var acceptsNegativePrompt: Bool { get }
  var supportsImageEditing: Bool { get }
  /// The denoiser whose attention and feed-forward layers can run in float16 (`ImageComputePrecision`).
  var computeDenoiser: Module? { get }
  /// RGB pixels `[H, W, 3]` as bytes, row-major.
  func generate(_ job: ImageJob, initialNoise: MLXArray?, progress: (ImageProgress) -> Void) throws -> [UInt8]
}

extension ImagePipeline {
  var supportsImageEditing: Bool { false }
  var computeDenoiser: Module? { nil }
}

extension ImageGenerationPNGInput {
  func rgbPixels(width: Int, height: Int) throws -> [UInt8] {
    let rgba = try renderedPixels(width: width, height: height, interpolation: .high)
    var rgb = [UInt8](repeating: 0, count: width * height * 3)
    for pixel in 0 ..< width * height {
      rgb[pixel * 3] = rgba[pixel * 4]
      rgb[pixel * 3 + 1] = rgba[pixel * 4 + 1]
      rgb[pixel * 3 + 2] = rgba[pixel * 4 + 2]
    }
    return rgb
  }

  func grayPixels(width: Int, height: Int, interpolation: CGInterpolationQuality = .high) throws -> [Float] {
    let rgba = try renderedPixels(width: width, height: height, interpolation: interpolation)
    return (0 ..< width * height).map { pixel in
      (0.299 * Float(rgba[pixel * 4]) + 0.587 * Float(rgba[pixel * 4 + 1]) + 0.114 * Float(rgba[pixel * 4 + 2])) / 255
    }
  }

  private func renderedPixels(width: Int, height: Int, interpolation: CGInterpolationQuality) throws -> [UInt8] {
    guard let source = CGImageSourceCreateWithData(data as CFData, [kCGImageSourceShouldCache: false] as CFDictionary),
      let image = CGImageSourceCreateImageAtIndex(source, 0, [kCGImageSourceShouldCacheImmediately: true] as CFDictionary),
      let colorSpace = CGColorSpace(name: CGColorSpace.sRGB) else {
      throw LocalAPIInputError.invalid("Could not decode the image input as a PNG.")
    }
    var rgba = [UInt8](repeating: 0, count: width * height * 4)
    let rendered = rgba.withUnsafeMutableBytes { buffer -> Bool in
      guard let context = CGContext(
        data: buffer.baseAddress,
        width: width,
        height: height,
        bitsPerComponent: 8,
        bytesPerRow: width * 4,
        space: colorSpace,
        bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue | CGBitmapInfo.byteOrder32Big.rawValue
      ) else { return false }
      let rect = CGRect(x: 0, y: 0, width: width, height: height)
      context.setFillColor(CGColor(srgbRed: 1, green: 1, blue: 1, alpha: 1))
      context.fill(rect)
      context.interpolationQuality = interpolation
      context.draw(image, in: rect)
      return true
    }
    guard rendered else { throw LocalAPIInputError.invalid("Could not process the image input.") }
    return rgba
  }
}

enum ImagePipelineLoader {
  static func load(_ folder: URL, family: ImageModelFamily, loras: [ResolvedDiffusionLoRAV153] = []) async throws -> any ImagePipeline {
    switch family {
    case .flux: return try await FluxImagePipeline(folder: folder, loras: loras)
    case .stableDiffusion: return try StableDiffusionImagePipeline(folder: folder, loras: loras)
    case .flux2Klein:
      return try await Flux2KleinImagePipelineRow1414(
        folder: folder,
        loras: loras,
        supportsImageEncoding: ImageModelFiles.flux2KleinVAECanEncode(at: folder))
    }
  }

  /// A component's JSON configuration. diffusers writes `Infinity` and `-Infinity` (Python's JSON
  /// extension) into some scheduler configurations, so JSON5 is accepted.
  static func config(_ folder: URL, _ component: String, file: String = "config.json") throws -> [String: Any] {
    let url = folder.appendingPathComponent(component).appendingPathComponent(file)
    guard let data = try? Data(contentsOf: url), data.count <= 1 << 20,
      let json = (try? JSONSerialization.jsonObject(with: data, options: [.json5Allowed])) as? [String: Any] else {
      throw ImageModelFailure.invalidModel("\(component)/\(file) is missing or not JSON.")
    }
    return json
  }

  /// Loads a component's safetensors into `module`: keys filtered and renamed, PyTorch convolution
  /// kernels `[O, I, kh, kw]` transposed to MLX's `[O, kh, kw, I]`, floating tensors cast to `dtype`,
  /// every parameter required and every shape checked, then evaluated.
  static func loadWeights(
    _ module: Module, directory: URL, dtype: DType, keep: (String) -> Bool = { _ in true },
    rename: (String) -> String = { $0 }, alias: [String: String] = [:],
    loras: [ResolvedDiffusionLoRAV153] = [], family: ImageModelFamily? = nil, scalarCounters: Set<String> = []
  ) throws {
    let files: [URL]
    switch ImageModelFiles.weightFiles(in: directory) {
    case .success(let found): files = found
    case .failure(let failure): throw failure
    }
    // Only the CLIP component may carry its admitted, discarded original I64 position buffer.
    // Denoiser and LoRA preflights retain their strict floating-only default.
    let clipPositions = (module as? CLIPTextEncoder)?.configuration.maxPositions
    _ = try DiffusionLoRAsV153.largestFloat32WeightBytes(
      in: files, clipPositionCount: clipPositions, scalarCounters: scalarCounters)
    var weights: [String: MLXArray] = [:]
    for file in files {
      for (rawKey, value) in try loadArrays(url: file, stream: .cpu) {
        let key = alias[rawKey] ?? rawKey
        guard keep(key) else { continue }
        var array = value
        if array.ndim == 4 { array = array.transposed(0, 2, 3, 1) }
        if array.dtype.isFloatingPoint { array = array.asType(dtype) }
        let canonicalKey = rename(key)
        guard HF2000DiffusionWeightKeys.insert(array, forKey: canonicalKey, into: &weights) else {
          throw ImageModelFailure.invalidModel(
            "\(directory.lastPathComponent)'s weights contain duplicate parameter \(canonicalKey).")
        }
      }
    }
    try Task.checkCancellation()
    if !loras.isEmpty {
      guard let family else { throw LocalAPIInputError.invalid("Image LoRAs may adapt the denoiser only.") }
      try DiffusionLoRAsV153.merge(into: &weights, loras: loras, family: family)
      try Task.checkCancellation()
    }
    do {
      try module.update(parameters: ModuleParameters.unflattened(weights), verify: [.all])
    } catch {
      throw ImageModelFailure.invalidModel(
        "\(directory.lastPathComponent)'s weights do not match the architecture the Orvlet Engine expects (\(error)).")
    }
    eval(module)
    try Task.checkCancellation()
  }

  /// `[H, W, 3]` floats in 0…1 to bytes.
  static func bytes(_ image: MLXArray) -> [UInt8] {
    let scaled = (image.asType(.float32) * 255).round()
    let clipped = clip(scaled, min: 0, max: 255).asType(.uint8)
    eval(clipped)
    return clipped.asArray(UInt8.self)
  }
}

/// Applies the edit mask again in output pixel space. Latent preservation keeps unmasked regions
/// visually stable, but VAE decode is lossy and cannot promise exact source-pixel preservation.
enum ImageMaskCompositor {
  static func composite(generated: [UInt8], source: [UInt8], mask: [Float]) throws -> [UInt8] {
    guard generated.count == source.count, generated.count == mask.count * 3 else {
      throw LocalAPIInputError.invalid("The generated image, source image, and mask dimensions do not match.")
    }
    var output = generated
    for pixel in mask.indices {
      let edit = min(max(mask[pixel], 0), 1)
      let preserve = 1 - edit
      for channel in 0 ..< 3 {
        let index = pixel * 3 + channel
        output[index] = UInt8((Float(generated[index]) * edit + Float(source[index]) * preserve).rounded())
      }
    }
    return output
  }
}

private extension DType {
  var isFloatingPoint: Bool { self == .float32 || self == .float16 || self == .bfloat16 || self == .float64 }
}

// MARK: - FLUX.1

final class FluxImagePipeline: ImagePipeline {
  let family = ImageModelFamily.flux
  let transformer: FluxTransformer
  var computeDenoiser: Module? { transformer }
  let clip: CLIPTextEncoder
  let t5: T5Encoder
  let vae: AutoencoderKL
  let clipTokenizer: CLIPTokenizer
  let t5Tokenizer: any Tokenizer
  let schedulerConfiguration: [String: Any]
  let t5PadToken: Int
  let t5EndToken: Int
  /// FLUX.1 [schnell] encodes 256 T5 tokens; [dev] 512.
  let maxSequenceLength: Int

  var defaultSteps: Int { transformer.configuration.guidanceEmbeds ? 28 : 4 }
  var maximumSteps: Int { 50 }
  var sizeMultiple: Int { 2 * vae.configuration.downsampling }
  var defaultSide: Int { 1024 }
  var defaultGuidance: Float? { transformer.configuration.guidanceEmbeds ? 3.5 : nil }
  var acceptsGuidance: Bool { transformer.configuration.guidanceEmbeds }
  var acceptsNegativePrompt: Bool { false }

  /// - Parameter precision: bfloat16 as FLUX ships; float32 for the reference comparison tests.
  init(folder: URL, precision: DType = .bfloat16, loras: [ResolvedDiffusionLoRAV153] = []) async throws {
    let transformerConfiguration = try FluxTransformerConfiguration(json: ImagePipelineLoader.config(folder, "transformer"))
    transformer = FluxTransformer(transformerConfiguration)
    try ImagePipelineLoader.loadWeights(transformer, directory: folder.appendingPathComponent("transformer"),
      dtype: precision, rename: FluxTransformer.rename, loras: loras, family: .flux)
    try Task.checkCancellation()
    let clipConfiguration = try CLIPTextConfiguration(json: ImagePipelineLoader.config(folder, "text_encoder"))
    clip = CLIPTextEncoder(clipConfiguration)
    try ImagePipelineLoader.loadWeights(clip, directory: folder.appendingPathComponent("text_encoder"), dtype: precision,
      keep: CLIPTextEncoder.keep, rename: CLIPTextEncoder.rename)
    let t5Configuration = try T5Configuration(json: ImagePipelineLoader.config(folder, "text_encoder_2"))
    t5 = T5Encoder(t5Configuration)
    try ImagePipelineLoader.loadWeights(t5, directory: folder.appendingPathComponent("text_encoder_2"), dtype: precision,
      keep: T5Encoder.keep, rename: T5Encoder.rename, alias: Self.sharedEmbeddingAlias(folder))
    try Task.checkCancellation()
    // diffusers runs FLUX's VAE in the pipeline's bfloat16 (it upcasts only float16).
    vae = AutoencoderKL(try AutoencoderKLConfiguration(json: ImagePipelineLoader.config(folder, "vae")))
    try ImagePipelineLoader.loadWeights(vae, directory: folder.appendingPathComponent("vae"),
      dtype: precision == .float16 ? .float32 : precision, keep: vae.keep, rename: AutoencoderKL.rename)
    clipTokenizer = try CLIPTokenizer(directory: folder.appendingPathComponent("tokenizer"))
    do {
      t5Tokenizer = try await AutoTokenizer.from(modelFolder: folder.appendingPathComponent("tokenizer_2"))
    } catch {
      throw ImageModelFailure.invalidModel("The T5 tokenizer could not be read (\(error)).")
    }
    schedulerConfiguration = try ImagePipelineLoader.config(folder, "scheduler", file: "scheduler_config.json")
    let pad = t5Tokenizer.convertTokenToId("<pad>"), end = t5Tokenizer.eosTokenId ?? t5Tokenizer.convertTokenToId("</s>")
    guard let pad, let end else { throw ImageModelFailure.invalidModel("The T5 tokenizer has no <pad> or </s> token.") }
    t5PadToken = pad
    t5EndToken = end
    maxSequenceLength = transformerConfiguration.guidanceEmbeds ? 512 : 256
  }

  /// Some T5 checkpoints store the tied embedding only as `encoder.embed_tokens.weight`.
  private static func sharedEmbeddingAlias(_ folder: URL) -> [String: String] {
    let directory = folder.appendingPathComponent("text_encoder_2")
    var keys = Set<String>()
    for base in ["model", "diffusion_pytorch_model"] {
      if let map = HubModelFiles.json(directory.appendingPathComponent("\(base).safetensors.index.json"))?["weight_map"] as? [String: String] {
        keys.formUnion(map.keys)
      }
    }
    if keys.isEmpty, case .success(let files) = ImageModelFiles.weightFiles(in: directory) {
      for file in files { keys.formUnion(SafetensorsHeader.keys(file) ?? []) }
    }
    return keys.contains("shared.weight") || !keys.contains("encoder.embed_tokens.weight")
      ? [:] : ["encoder.embed_tokens.weight": "shared.weight"]
  }

  /// T5 ids: the prompt, truncated to leave room for `</s>`, then `</s>` and padding.
  func t5Tokens(_ prompt: String) -> [Int] {
    // An empty prompt has no tokens (swift-transformers' Metaspace would emit a lone "▁").
    let ids = prompt.isEmpty ? [] : t5Tokenizer.encode(text: prompt, addSpecialTokens: false)
    let kept = Array(ids.prefix(maxSequenceLength - 1)) + [t5EndToken]
    return kept + Array(repeating: t5PadToken, count: maxSequenceLength - kept.count)
  }

  func encode(_ prompt: String) -> (text: MLXArray, pooled: MLXArray) {
    let clipIDs = MLXArray(clipTokenizer.encode(prompt).map(Int32.init)).reshaped(1, -1)
    let pooled = clip(clipIDs, endOfText: clipTokenizer.endOfText).pooled
    let t5IDs = MLXArray(t5Tokens(prompt).map(Int32.init)).reshaped(1, -1)
    let text = t5(t5IDs)
    eval(pooled, text)
    return (text, pooled)
  }

  /// Packs `[1, 16, h, w]` latents into `[1, (h/2)(w/2), 64]` tokens.
  static func pack(_ latents: MLXArray) -> MLXArray {
    let (b, c, h, w) = (latents.dim(0), latents.dim(1), latents.dim(2), latents.dim(3))
    return latents.reshaped(b, c, h / 2, 2, w / 2, 2).transposed(0, 2, 4, 1, 3, 5).reshaped(b, (h / 2) * (w / 2), c * 4)
  }

  /// The inverse of `pack`, returning channels-last `[1, h, w, 16]`.
  static func unpack(_ tokens: MLXArray, height: Int, width: Int) -> MLXArray {
    let (b, channels) = (tokens.dim(0), tokens.dim(2) / 4)
    return tokens.reshaped(b, height / 2, width / 2, channels, 2, 2).transposed(0, 3, 1, 4, 2, 5)
      .reshaped(b, channels, height, width).transposed(0, 2, 3, 1)
  }

  /// Rotary tables for `textLength` text tokens (position 0) and the image grid.
  static func rope(textLength: Int, gridHeight: Int, gridWidth: Int, axes: [Int]) -> (cos: MLXArray, sin: MLXArray) {
    var ids = [Float](repeating: 0, count: textLength * 3)
    ids.reserveCapacity((textLength + gridHeight * gridWidth) * 3)
    for row in 0 ..< gridHeight {
      for column in 0 ..< gridWidth { ids += [0, Float(row), Float(column)] }
    }
    return FluxRotaryEmbedding.tables(ids: MLXArray(ids).reshaped(-1, 3), axes: axes)
  }

  func denoise(text: MLXArray, pooled: MLXArray, noise: MLXArray, job: ImageJob, progress: (ImageProgress) -> Void) throws -> MLXArray {
    let latentHeight = noise.dim(2), latentWidth = noise.dim(3)
    var latents = Self.pack(noise).asType(.float32)
    let rope = Self.rope(textLength: text.dim(1), gridHeight: latentHeight / 2, gridWidth: latentWidth / 2,
      axes: transformer.configuration.ropeAxes)
    let schedule = FlowMatchSchedule(steps: job.steps, imageTokens: latents.dim(1), configuration: schedulerConfiguration)
    let guidance = transformer.configuration.guidanceEmbeds ? MLXArray([job.guidanceScale ?? 3.5]) : nil
    for index in 0 ..< schedule.steps {
      try Task.checkCancellation()
      let sigma = schedule.sigmas[index]
      let prediction = transformer(latents: latents, text: text, pooled: pooled, sigma: MLXArray([sigma]),
        guidance: guidance, rope: rope)
      latents = latents + (schedule.sigmas[index + 1] - sigma) * prediction.asType(.float32)
      eval(latents)
      progress(.init(phase: "denoising", step: index + 1, steps: schedule.steps))
    }
    return Self.unpack(latents, height: latentHeight, width: latentWidth)
  }

  func generate(_ job: ImageJob, initialNoise: MLXArray?, progress: (ImageProgress) -> Void) throws -> [UInt8] {
    guard job.sourceImage == nil else {
      throw LocalAPIInputError.invalid("FLUX.1 does not support image-to-image or masked edits in this engine.")
    }
    progress(.init(phase: "encoding", step: 0, steps: job.steps))
    let (text, pooled) = encode(job.prompt)
    try Task.checkCancellation()
    // Latents are 1/8 of the image (FLUX's VAE) and packed in 2×2 patches.
    let factor = 2 * vae.configuration.downsampling
    let latentHeight = 2 * (job.height / factor), latentWidth = 2 * (job.width / factor)
    let noise = initialNoise ?? MLXRandom.normal([1, vae.configuration.latentChannels, latentHeight, latentWidth],
      key: MLXRandom.key(job.seed))
    let latents = try denoise(text: text, pooled: pooled, noise: noise, job: job, progress: progress)
    progress(.init(phase: "decoding", step: job.steps, steps: job.steps))
    let image = vae.decode(latents.asType(.float32))
    return ImagePipelineLoader.bytes(image[0])
  }
}

// MARK: - Stable Diffusion 1.x / 2.x

final class StableDiffusionImagePipeline: ImagePipeline {
  let family = ImageModelFamily.stableDiffusion
  let unet: StableDiffusionUNet
  var computeDenoiser: Module? { unet }
  let clip: CLIPTextEncoder
  let vae: AutoencoderKL
  let tokenizer: CLIPTokenizer
  let schedulerConfiguration: [String: Any]
  let sampler: StableDiffusionSampler

  var defaultSteps: Int { 25 }
  var maximumSteps: Int { 100 }
  var sizeMultiple: Int { vae.configuration.downsampling << unet.configuration.downsamplings }
  var defaultSide: Int { max(sizeMultiple, vae.configuration.downsampling * unet.configuration.sampleSize) }
  var defaultGuidance: Float? { 7.5 }
  var acceptsGuidance: Bool { true }
  var acceptsNegativePrompt: Bool { true }
  var supportsImageEditing: Bool { vae.canEncode }

  /// - Parameter precision: float16 for the UNet and text encoder (the VAE always runs in float32).
  init(folder: URL, precision: DType = .float16, loras: [ResolvedDiffusionLoRAV153] = [],
    sampler: StableDiffusionSampler? = nil) throws {
    schedulerConfiguration = try ImagePipelineLoader.config(folder, "scheduler", file: "scheduler_config.json")
    self.sampler = try StableDiffusionSampler.resolve(configuration: schedulerConfiguration, override: sampler)
    unet = StableDiffusionUNet(try StableDiffusionUNetConfiguration(json: ImagePipelineLoader.config(folder, "unet")))
    try ImagePipelineLoader.loadWeights(unet, directory: folder.appendingPathComponent("unet"), dtype: precision,
      rename: StableDiffusionUNet.rename, loras: loras, family: .stableDiffusion)
    try Task.checkCancellation()
    clip = CLIPTextEncoder(try CLIPTextConfiguration(json: ImagePipelineLoader.config(folder, "text_encoder")))
    try ImagePipelineLoader.loadWeights(clip, directory: folder.appendingPathComponent("text_encoder"), dtype: precision,
      keep: CLIPTextEncoder.keep, rename: CLIPTextEncoder.rename)
    vae = AutoencoderKL(
      try AutoencoderKLConfiguration(json: ImagePipelineLoader.config(folder, "vae")), supportsEncoding: true)
    try ImagePipelineLoader.loadWeights(vae, directory: folder.appendingPathComponent("vae"), dtype: .float32,
      keep: vae.keep, rename: AutoencoderKL.rename)
    tokenizer = try CLIPTokenizer(directory: folder.appendingPathComponent("tokenizer"),
      maxLength: clip.configuration.maxPositions)
  }

  /// A pipeline from components that are already built. Tests use it to run the real edit path
  /// (VAE encode, masked latent denoising, decode, pixel compositing) with tiny random weights.
  init(unet: StableDiffusionUNet, clip: CLIPTextEncoder, vae: AutoencoderKL, tokenizer: CLIPTokenizer,
    schedulerConfiguration: [String: Any], sampler: StableDiffusionSampler? = nil) throws {
    self.unet = unet
    self.clip = clip
    self.vae = vae
    self.tokenizer = tokenizer
    self.schedulerConfiguration = schedulerConfiguration
    self.sampler = try StableDiffusionSampler.resolve(configuration: schedulerConfiguration, override: sampler)
  }

  private var usesOriginalPNDM: Bool { sampler == .pndm }

  /// The ControlNet of the generation that is running; set only inside `generate(_:initialNoise:control:progress:)`.
  private var activeControl: (network: StableDiffusionControlNet, condition: MLXArray, scale: Float)?

  /// One UNet evaluation, with the active ControlNet's residuals for the same latents, timestep and
  /// prompt context (both guidance halves see the same control image).
  private func predict(_ latents: MLXArray, timestep: MLXArray, context: MLXArray) -> MLXArray {
    guard let activeControl else { return unet(latents, timestep: timestep, context: context) }
    let batch = latents.dim(0)
    let condition = batch == 1 ? activeControl.condition
      : concatenated(Array(repeating: activeControl.condition, count: batch), axis: 0)
    let residuals = activeControl.network(latents, timestep: timestep, context: context, condition: condition,
      scale: activeControl.scale)
    return unet(latents, timestep: timestep, context: context, control: residuals)
  }

  /// Generates with a loaded, compatible ControlNet conditioning every denoising step.
  func generate(_ job: ImageJob, initialNoise: MLXArray?, control: ImageControlRuntime?,
    progress: (ImageProgress) -> Void) throws -> [UInt8] {
    guard let control else { return try generate(job, initialNoise: initialNoise, progress: progress) }
    guard job.sourceImage == nil else {
      throw LocalAPIInputError.invalid("A control image cannot be combined with image editing.")
    }
    guard control.network.configuration.matches(unet.configuration) else {
      throw ImageModelFailure.invalidModel("The ControlNet does not match this Stable Diffusion UNet.")
    }
    guard control.pixels.width == job.width, control.pixels.height == job.height else {
      throw LocalAPIInputError.invalid("The control image was not prepared at the generation size.")
    }
    let condition = MLXArray(control.pixels.rgb).reshaped(1, job.height, job.width, 3)
    eval(condition)
    activeControl = (control.network, condition, control.scale)
    defer { activeControl = nil }
    return try generate(job, initialNoise: initialNoise, progress: progress)
  }

  func encode(_ prompt: String) -> MLXArray {
    let ids = MLXArray(tokenizer.encode(prompt).map(Int32.init)).reshaped(1, -1)
    return clip(ids, endOfText: tokenizer.endOfText).hidden
  }

  func denoise(
    context: MLXArray,
    unconditional: MLXArray?,
    noise: MLXArray,
    job: ImageJob,
    startIndex: Int = 0,
    preserve: (source: MLXArray, noise: MLXArray, mask: MLXArray)? = nil,
    progress: (ImageProgress) -> Void
  ) throws -> MLXArray {
    if usesOriginalPNDM {
      return try denoiseOriginalPNDM(context: context, unconditional: unconditional, noise: noise,
        job: job, startIndex: startIndex, preserve: preserve, progress: progress)
    }
    let schedule = try DPMSolverSchedule(steps: job.steps, configuration: schedulerConfiguration)
    let guidance = job.guidanceScale ?? 7.5
    let pairedContext = unconditional.map { concatenated([$0, context], axis: 0) }
    var latents = noise.asType(.float32)
    var previous: MLXArray?
    for index in startIndex ..< schedule.steps {
      try Task.checkCancellation()
      let timestep = schedule.timesteps[index]
      let noisePrediction: MLXArray
      if let pairedContext {
        let both = predict(concatenated([latents, latents], axis: 0), timestep: MLXArray([Float(timestep), Float(timestep)]),
          context: pairedContext).asType(.float32)
        let parts = split(both, parts: 2, axis: 0)
        noisePrediction = parts[0] + guidance * (parts[1] - parts[0])
      } else {
        noisePrediction = predict(latents, timestep: MLXArray([Float(timestep)]), context: context).asType(.float32)
      }
      let (alpha, sigma) = DPMSolverSchedule.alphaSigma(schedule.sigmas[index])
      let prediction = (latents - Float(sigma) * noisePrediction) / Float(alpha)
      let second = schedule.usesSecondOrder(index: index) && previous != nil
      let c = schedule.coefficients(index: index, secondOrder: second)
      var next = Float(c.sample) * latents + Float(c.current) * prediction
      if second, let previous { next = next + Float(c.difference) * (prediction - previous) }
      latents = next
      if let preserve {
        let (alphaNext, sigmaNext) = DPMSolverSchedule.alphaSigma(schedule.sigmas[index + 1])
        let sourceAtNextStep = Float(alphaNext) * preserve.source + Float(sigmaNext) * preserve.noise
        latents = preserve.mask * latents + (1 - preserve.mask) * sourceAtNextStep
      }
      previous = prediction
      eval(latents, prediction)
      progress(.init(phase: "denoising", step: index + 1, steps: schedule.steps))
    }
    return latents
  }

  /// Original skip-PRK PNDM: epsilon history and startup sample belong to this call only.
  private func denoiseOriginalPNDM(
    context: MLXArray, unconditional: MLXArray?, noise: MLXArray, job: ImageJob,
    startIndex: Int, preserve: (source: MLXArray, noise: MLXArray, mask: MLXArray)?,
    progress: (ImageProgress) -> Void
  ) throws -> MLXArray {
    let schedule = try HF2000PNDMSchedule(steps: job.steps, configuration: schedulerConfiguration)
    guard (0..<schedule.timesteps.count).contains(startIndex) else {
      throw LocalAPIInputError.invalid("PNDM start is outside this denoising schedule.")
    }
    let timesteps = Array(schedule.timesteps.dropFirst(startIndex))
    let guidance = job.guidanceScale ?? 7.5
    let pairedContext = unconditional.map { concatenated([$0, context], axis: 0) }
    var latents = noise.asType(.float32)
    var history: [MLXArray] = []
    var startupSample: MLXArray?
    for (counter, timestep) in timesteps.enumerated() {
      try Task.checkCancellation()
      let epsilon: MLXArray
      if let pairedContext {
        let both = predict(concatenated([latents, latents], axis: 0),
          timestep: MLXArray([Float(timestep), Float(timestep)]), context: pairedContext).asType(.float32)
        let parts = split(both, parts: 2, axis: 0)
        epsilon = parts[0] + guidance * (parts[1] - parts[0])
      } else {
        epsilon = predict(latents, timestep: MLXArray([Float(timestep)]), context: context).asType(.float32)
      }
      let update = try schedule.update(counter: counter, timestep: timestep, retainedPredictions: history.count)
      if update.appendPrediction {
        history = Array(history.suffix(update.retainPreviousPredictions))
        history.append(epsilon)
      }
      if update.saveStartupSample { startupSample = latents }
      var sample = latents
      if update.restoreStartupSample {
        guard let saved = startupSample else { throw ImageModelFailure.invalidModel("PNDM startup sample is missing.") }
        sample = saved
        startupSample = nil
      }
      let count = history.count
      let mixed: MLXArray
      switch update.mixture {
      case .first: mixed = epsilon
      case .startupAverage: mixed = (epsilon + history[count - 1]) / 2
      case .adamsBashforth2: mixed = (3 * history[count - 1] - history[count - 2]) / 2
      case .adamsBashforth3:
        mixed = (23 * history[count - 1] - 16 * history[count - 2] + 5 * history[count - 3]) / 12
      case .adamsBashforth4:
        mixed = (1 / Float(24)) * (55 * history[count - 1] - 59 * history[count - 2]
          + 37 * history[count - 3] - 9 * history[count - 4])
      }
      latents = update.sampleCoefficient * sample - (update.deltaAlpha * mixed) / update.epsilonDenominator
      if let preserve {
        let alpha = update.previousTimestep >= 0
          ? schedule.alphasCumulative[update.previousTimestep] : schedule.finalAlpha
        let sourceAtPrevious = alpha.squareRoot() * preserve.source + (Float(1) - alpha).squareRoot() * preserve.noise
        latents = preserve.mask * latents + (1 - preserve.mask) * sourceAtPrevious
      }
      eval(latents, epsilon)
      try Task.checkCancellation()
      // PLMS evaluates one duplicated startup timestep, so report actual model-call progress.
      progress(.init(phase: "denoising", step: counter + 1, steps: timesteps.count))
    }
    return latents
  }

  func generate(_ job: ImageJob, initialNoise: MLXArray?, progress: (ImageProgress) -> Void) throws -> [UInt8] {
    progress(.init(phase: "encoding", step: 0, steps: job.steps))
    let context = encode(job.prompt)
    let guidance = job.guidanceScale ?? 7.5
    let unconditional = guidance > 1 ? encode(job.negativePrompt ?? "") : nil
    eval(context)
    try Task.checkCancellation()
    let scale = vae.configuration.downsampling
    let latents: MLXArray
    var sourcePixelsForOutput: [UInt8]?
    var outputMask: [Float]?
    // A source image or several reference images supply the starting latent (row 2691): the source is
    // encoded as it is; references are each encoded at the output size and blended by weight.
    var editSource: MLXArray?
    if let sourceImage = job.sourceImage {
      guard supportsImageEditing else {
        throw LocalAPIInputError.invalid("This Stable Diffusion VAE cannot encode source images for editing.")
      }
      let sourceBytes = try sourceImage.rgbPixels(width: job.width, height: job.height)
      let sourceValues = sourceBytes.map { Float($0) / 127.5 - 1 }
      let sourcePixels = MLXArray(sourceValues).reshaped(1, job.height, job.width, 3)
      sourcePixelsForOutput = sourceBytes
      eval(sourcePixels)
      editSource = try vae.encode(sourcePixels, seed: job.seed)
    } else if !job.references.isEmpty {
      guard supportsImageEditing else {
        throw LocalAPIInputError.invalid("This Stable Diffusion VAE cannot encode reference images for conditioning.")
      }
      var blended: MLXArray?
      var total: Float = 0
      for reference in job.references {
        let bytes = try reference.png.rgbPixels(width: job.width, height: job.height)
        let values = bytes.map { Float($0) / 127.5 - 1 }
        let pixels = MLXArray(values).reshaped(1, job.height, job.width, 3)
        eval(pixels)
        let latent = try vae.encode(pixels, seed: job.seed)
        blended = blended.map { $0 + latent * reference.weight } ?? latent * reference.weight
        total += reference.weight
        try Task.checkCancellation()
      }
      guard let blended, total > 0 else {
        throw LocalAPIInputError.invalid("Reference images need at least one weight above 0.")
      }
      editSource = blended * (1 / total)
    }
    if let editSource {
      let noise = initialNoise ?? MLXRandom.normal(editSource.shape, key: MLXRandom.key(job.seed))
      let strength = job.strength ?? 0.75
      let activeSteps = max(1, min(job.steps, Int((Double(job.steps) * Double(strength)).rounded(.down))))
      let startIndex = max(job.steps - activeSteps, 0)
      let initialLatents: MLXArray
      if usesOriginalPNDM {
        let schedule = try HF2000PNDMSchedule(steps: job.steps, configuration: schedulerConfiguration)
        let coefficients = try schedule.noiseCoefficients(timestep: schedule.timesteps[startIndex])
        initialLatents = coefficients.sample * editSource + coefficients.noise * noise
      } else {
        let schedule = try DPMSolverSchedule(steps: job.steps, configuration: schedulerConfiguration)
        let (alpha, sigma) = DPMSolverSchedule.alphaSigma(schedule.sigmas[startIndex])
        initialLatents = Float(alpha) * editSource + Float(sigma) * noise
      }
      let mask: MLXArray?
      if let maskImage = job.maskImage {
        let outputMaskPixels = try maskImage.grayPixels(width: job.width, height: job.height)
        outputMask = outputMaskPixels
        var latentMask = [Float](repeating: 0, count: (job.height / scale) * (job.width / scale))
        for row in 0 ..< job.height / scale {
          for column in 0 ..< job.width / scale {
            latentMask[row * (job.width / scale) + column] = outputMaskPixels[(row * scale) * job.width + column * scale]
          }
        }
        mask = MLXArray(latentMask).reshaped(1, job.height / scale, job.width / scale, 1)
      } else {
        mask = nil
      }
      let preserve = mask.map { (source: editSource, noise: noise, mask: $0) }
      latents = try denoise(
        context: context,
        unconditional: unconditional,
        noise: initialLatents,
        job: job,
        startIndex: startIndex,
        preserve: preserve,
        progress: progress
      )
    } else {
      let noise = initialNoise ?? MLXRandom.normal(
        [1, job.height / scale, job.width / scale, unet.configuration.inChannels],
        key: MLXRandom.key(job.seed))
      latents = try denoise(context: context, unconditional: unconditional, noise: noise, job: job, progress: progress)
    }
    progress(.init(phase: "decoding", step: job.steps, steps: job.steps))
    let decoded = ImagePipelineLoader.bytes(EngineAppleTensorBridge.whileDecoding { vae.decode(latents) }[0])
    if let sourcePixelsForOutput, let outputMask {
      return try ImageMaskCompositor.composite(generated: decoded, source: sourcePixelsForOutput, mask: outputMask)
    }
    return decoded
  }
}

/// Reads the tensor names of a safetensors file from its JSON header, without loading tensors.
enum SafetensorsHeader {
  static func keys(_ file: URL) -> [String]? {
    guard let handle = try? FileHandle(forReadingFrom: file) else { return nil }
    defer { try? handle.close() }
    guard let prefix = try? handle.read(upToCount: 8), prefix.count == 8 else { return nil }
    let length = prefix.withUnsafeBytes { $0.loadUnaligned(as: UInt64.self) }.littleEndian
    guard length > 0, length < 100 << 20, let header = try? handle.read(upToCount: Int(length)),
      let json = (try? JSONSerialization.jsonObject(with: header)) as? [String: Any] else { return nil }
    return json.keys.filter { $0 != "__metadata__" }
  }
}
