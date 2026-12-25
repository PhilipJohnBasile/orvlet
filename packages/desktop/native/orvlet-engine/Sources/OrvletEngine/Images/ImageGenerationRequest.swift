// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// `POST /v1/images/generations` (specs/orvlet-engine-images.md, "API"): OpenAI's request shape with
// the engine's limits. Settings the engine cannot honor are refused with 400, never dropped.

import Foundation
import ImageIO

struct ImageGenerationRequest: Sendable, Equatable {
  static let maximumImageBytes = 24 * 1024 * 1024
  /// One reference image is at most 8 MiB: four references plus a source and a mask stay bounded.
  static let maximumReferenceBytes = 8 * 1024 * 1024
  static let maximumEncodedImageBytes = (maximumImageBytes + 2) / 3 * 4
  /// Four bounded base64 PNGs, the prompt and the rest of the JSON request.
  static let maximumBodyBytes = 128 * 1024 * 1024
  static let maximumPromptCharacters = 4000
  static let sideRange = 256 ... 4096
  /// About 16.8 megapixels (4096 × 4096), the API's text-to-image range (row 2601).
  static let maximumPixels = 4096 * 4096
  /// About 4.2 megapixels (2048 × 2048) when an edit carries a reference image or mask (row 2601).
  static let maximumPixelsWithReferences = 2048 * 2048
  static let maximumImages = 4
  static let maximumSteps = 100

  let model: String?
  let prompt: String
  let negativePrompt: String?
  let count: Int
  /// nil when `size` is absent or `auto`: the family's native size.
  let width: Int?
  let height: Int?
  let steps: Int?
  let seed: UInt64?
  let guidanceScale: Float?
  let loras: [DiffusionLoRASelectionV153]
  let sourceImage: ImageGenerationPNGInput?
  let maskImage: ImageGenerationPNGInput?
  /// Reference images for conditioning (row 2691): blended into the starting latent in request order.
  let referenceImages: [ImageGenerationReference]
  let strength: Float?
  /// A ControlNet condition (specs/orvlet-engine-controlnet-row1282-v153.md).
  let control: ImageGenerationControl?
  /// Opt-in float16 attention and feed-forward compute (specs/image-fp16-compute-row2631.md).
  let computePrecision: ImageComputePrecision
  /// With float16 compute: also generate the first image at the default precision and report speed and pixel difference.
  let comparePrecision: Bool
  /// `b64_json` (inline, nothing written) or `url` (a file in the engine's images folder).
  let responseFormat: String
  /// Server-sent progress events, then the result.
  let stream: Bool

  static let allowedKeys: Set<String> = [
    "model", "prompt", "negative_prompt", "n", "size", "steps", "seed", "guidance_scale", "response_format", "stream",
    "output_format", "quality", "style", "image", "mask", "strength", "loras", "control", "compute_precision", "compare_precision",
    "references",
  ]

  init(body: Data) throws {
    guard body.count <= Self.maximumBodyBytes,
      let value = try? JSONSerialization.jsonObject(with: body) as? [String: Any] else {
      throw LocalAPIInputError.invalid("Image generation takes a JSON object of at most 68 MiB with valid fields.")
    }
    if let unknown = Set(value.keys).subtracting(Self.allowedKeys).sorted().first {
      throw LocalAPIInputError.invalid("The field \(unknown) is not supported by the Orvlet Engine's image generation.")
    }
    if let raw = value["model"], !(raw is NSNull) {
      guard let model = raw as? String, !model.isEmpty, model.utf8.count <= 2048 else {
        throw LocalAPIInputError.invalid("model must be a model id.")
      }
      self.model = model
    } else {
      model = nil
    }
    guard let prompt = value["prompt"] as? String,
      !prompt.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
      prompt.count <= Self.maximumPromptCharacters else {
      throw LocalAPIInputError.invalid("prompt must be 1–\(Self.maximumPromptCharacters) characters.")
    }
    self.prompt = prompt
    if let raw = value["negative_prompt"], !(raw is NSNull) {
      guard let negative = raw as? String, negative.count <= Self.maximumPromptCharacters else {
        throw LocalAPIInputError.invalid("negative_prompt must be at most \(Self.maximumPromptCharacters) characters.")
      }
      negativePrompt = negative
    } else {
      negativePrompt = nil
    }
    count = try Self.integer(value["n"], name: "n", range: 1 ... Self.maximumImages) ?? 1
    (width, height) = try Self.size(value["size"]).map { ($0.0 as Int?, $0.1 as Int?) } ?? (nil, nil)
    steps = try Self.integer(value["steps"], name: "steps", range: 1 ... Self.maximumSteps)
    if let raw = value["seed"], !(raw is NSNull) {
      guard let number = raw as? NSNumber, CFGetTypeID(number) != CFBooleanGetTypeID(),
        let seed = UInt64(exactly: number.doubleValue), seed <= UInt64(UInt32.max) else {
        throw LocalAPIInputError.invalid("seed must be an integer from 0 to 4294967295.")
      }
      self.seed = seed
    } else {
      seed = nil
    }
    if let raw = value["guidance_scale"], !(raw is NSNull) {
      guard let number = raw as? NSNumber, CFGetTypeID(number) != CFBooleanGetTypeID(), number.doubleValue.isFinite,
        (0 ... 30).contains(number.doubleValue) else {
        throw LocalAPIInputError.invalid("guidance_scale must be a number from 0 to 30.")
      }
      guidanceScale = number.floatValue
    } else {
      guidanceScale = nil
    }
    if let raw = value["loras"] {
      guard let selections = raw as? [[String: Any]], selections.count <= DiffusionLoRAsV153.maximumCount else {
        throw LocalAPIInputError.invalid("loras must be an array of at most four local image LoRAs.")
      }
      var paths = Set<String>()
      loras = try selections.map { selection in
        guard Set(selection.keys) == ["path", "scale"], let path = selection["path"] as? String,
          path.hasPrefix("/"), !path.contains("\0"), path.utf8.count <= 4096,
          URL(fileURLWithPath: path).pathExtension.lowercased() == "safetensors",
          paths.insert(path).inserted, let scale = selection["scale"] as? NSNumber,
          CFGetTypeID(scale) != CFBooleanGetTypeID(), scale.doubleValue.isFinite,
          (-4 ... 4).contains(scale.doubleValue) else {
          throw LocalAPIInputError.invalid("Each image LoRA needs a unique absolute safetensors path and a scale from -4 to 4.")
        }
        return DiffusionLoRASelectionV153(path: path, scale: scale.floatValue)
      }
    } else { loras = [] }
    if let raw = value["compute_precision"], !(raw is NSNull) {
      guard let name = raw as? String, let mode = ImageComputePrecision(rawValue: name) else {
        throw LocalAPIInputError.invalid("compute_precision must be default or float16_attention_ffn.")
      }
      computePrecision = mode
    } else {
      computePrecision = .default
    }
    if let raw = value["compare_precision"], !(raw is NSNull) {
      guard let flag = raw as? NSNumber, CFGetTypeID(flag) == CFBooleanGetTypeID() else {
        throw LocalAPIInputError.invalid("compare_precision must be true or false.")
      }
      comparePrecision = flag.boolValue
    } else {
      comparePrecision = false
    }
    if comparePrecision, computePrecision == .default {
      throw LocalAPIInputError.invalid("compare_precision requires compute_precision float16_attention_ffn.")
    }
    let format = value["response_format"] as? String ?? "b64_json"
    guard value["response_format"] == nil || value["response_format"] is String, ["b64_json", "url"].contains(format) else {
      throw LocalAPIInputError.invalid("response_format must be b64_json or url.")
    }
    responseFormat = format
    if let raw = value["stream"], !(raw is NSNull) {
      guard let flag = raw as? NSNumber, CFGetTypeID(flag) == CFBooleanGetTypeID() else {
        throw LocalAPIInputError.invalid("stream must be true or false.")
      }
      stream = flag.boolValue
    } else {
      stream = false
    }
    if let output = value["output_format"], output as? String != "png" {
      throw LocalAPIInputError.invalid("The Orvlet Engine writes PNG images only (output_format png).")
    }
    if let quality = value["quality"], !["auto", "standard"].contains(quality as? String ?? "") {
      throw LocalAPIInputError.invalid("quality is not adjustable; use steps.")
    }
    if let style = value["style"], !(style is NSNull) {
      throw LocalAPIInputError.invalid("style is not supported; describe the style in the prompt.")
    }

    sourceImage = try Self.png(value["image"], name: "image")
    maskImage = try Self.png(value["mask"], name: "mask")
    if maskImage != nil, sourceImage == nil {
      throw LocalAPIInputError.invalid("mask requires image.")
    }
    if let sourceImage, let maskImage,
      sourceImage.width != maskImage.width || sourceImage.height != maskImage.height {
      throw LocalAPIInputError.invalid("mask must have the same dimensions as image.")
    }
    referenceImages = try Self.references(value["references"])
    if let raw = value["strength"], !(raw is NSNull) {
      guard let number = raw as? NSNumber, CFGetTypeID(number) != CFBooleanGetTypeID(), number.doubleValue.isFinite,
        number.doubleValue > 0, number.doubleValue <= 1 else {
        throw LocalAPIInputError.invalid("strength must be a number greater than 0 and at most 1.")
      }
      guard sourceImage != nil || !referenceImages.isEmpty else { throw LocalAPIInputError.invalid("strength requires image or references.") }
      strength = number.floatValue
    } else {
      strength = nil
    }
    control = try value["control"].flatMap { $0 is NSNull ? nil : try ImageGenerationControl(json: $0) }
    if control != nil, sourceImage != nil {
      throw LocalAPIInputError.invalid("control cannot be combined with image, mask or strength.")
    }
    if !referenceImages.isEmpty, sourceImage != nil || maskImage != nil || control != nil {
      throw LocalAPIInputError.invalid("references cannot be combined with image, mask or control.")
    }
  }

  /// `[{ "image": <base64 PNG>, "weight": 0–2 }]`, one to four references in the order they reach the model.
  private static func references(_ raw: Any?) throws -> [ImageGenerationReference] {
    guard let raw, !(raw is NSNull) else { return [] }
    guard let entries = raw as? [[String: Any]], (1 ... 4).contains(entries.count) else {
      throw LocalAPIInputError.invalid("references must be an array of one to four objects.")
    }
    var seen = Set<String>()
    return try entries.map { entry in
      if let unknown = Set(entry.keys).subtracting(["image", "weight"]).sorted().first {
        throw LocalAPIInputError.invalid("The reference field \(unknown) is not supported.")
      }
      guard let encoded = entry["image"] as? String, !encoded.isEmpty, seen.insert(encoded).inserted else {
        throw LocalAPIInputError.invalid("Each reference needs a distinct image and optional weight.")
      }
      guard let data = Data(base64Encoded: encoded), data.count <= maximumReferenceBytes else {
        throw LocalAPIInputError.invalid("A reference image must be a base64 PNG no larger than 8 MiB.")
      }
      guard data.starts(with: [0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]),
        let source = CGImageSourceCreateWithData(data as CFData, [kCGImageSourceShouldCache: false] as CFDictionary),
        CGImageSourceGetCount(source) == 1,
        CGImageSourceGetType(source) as String? == "public.png",
        let properties = CGImageSourceCopyPropertiesAtIndex(source, 0, nil) as? [CFString: Any],
        let width = (properties[kCGImagePropertyPixelWidth] as? NSNumber)?.intValue,
        let height = (properties[kCGImagePropertyPixelHeight] as? NSNumber)?.intValue,
        sideRange.contains(width), sideRange.contains(height), width * height <= maximumPixelsWithReferences else {
        throw LocalAPIInputError.invalid("A reference image must decode as a PNG with sides from 256 to 4096 pixels and at most 2048×2048 pixels.")
      }
      var weight: Float = 1
      if let raw = entry["weight"], !(raw is NSNull) {
        guard let number = raw as? NSNumber, CFGetTypeID(number) != CFBooleanGetTypeID(), number.doubleValue.isFinite,
          (0 ... 2).contains(number.doubleValue) else {
          throw LocalAPIInputError.invalid("A reference weight must be a number from 0 to 2.")
        }
        weight = number.floatValue
      }
      return ImageGenerationReference(png: ImageGenerationPNGInput(data: data, width: width, height: height), weight: weight)
    }
  }

  private static func integer(_ raw: Any?, name: String, range: ClosedRange<Int>) throws -> Int? {
    guard let raw, !(raw is NSNull) else { return nil }
    guard let number = raw as? NSNumber, CFGetTypeID(number) != CFBooleanGetTypeID(),
      let integer = Int(exactly: number.doubleValue), range.contains(integer) else {
      throw LocalAPIInputError.invalid("\(name) must be an integer from \(range.lowerBound) to \(range.upperBound).")
    }
    return integer
  }

  /// `WIDTHxHEIGHT`, each side 256–4096 and a multiple of 8, at most about 16.8 megapixels.
  /// Families narrow the multiple (FLUX 16, Stable Diffusion by its UNet depth).
  static func size(_ raw: Any?) throws -> (Int, Int)? {
    guard let raw, !(raw is NSNull), raw as? String != "auto" else { return nil }
    guard let text = raw as? String else {
      throw LocalAPIInputError.invalid("size must be WIDTHxHEIGHT, for example 1024x1024.")
    }
    let parts = text.lowercased().split(separator: "x", omittingEmptySubsequences: false)
    guard parts.count == 2, parts.allSatisfy({ !$0.isEmpty && $0.allSatisfy(\.isASCII) && $0.allSatisfy(\.isNumber) }),
      let width = Int(parts[0]), let height = Int(parts[1]) else {
      throw LocalAPIInputError.invalid("size must be WIDTHxHEIGHT, for example 1024x1024.")
    }
    guard sideRange.contains(width), sideRange.contains(height) else {
      throw LocalAPIInputError.invalid("Each side of size must be from \(sideRange.lowerBound) to \(sideRange.upperBound) pixels.")
    }
    guard width % 8 == 0, height % 8 == 0 else {
      throw LocalAPIInputError.invalid("Each side of size must be a multiple of 8 pixels.")
    }
    guard width * height <= maximumPixels else {
      throw LocalAPIInputError.invalid("size may have at most \(maximumPixels) pixels (4096x4096).")
    }
    return (width, height)
  }

  /// The job for one loaded pipeline, with its family's defaults and limits applied. Refuses what
  /// the family cannot honor with `unavailable_capability` (still 400), so a client can tell "this
  /// model cannot do that" from a malformed request (`invalid_input`).
  func job(for pipeline: any ImagePipeline, seed: UInt64) throws -> ImageJob {
    let multiple = pipeline.sizeMultiple
    if sourceImage != nil, !pipeline.supportsImageEditing {
      throw Self.unsupported("\(pipeline.family.displayName) does not support image-to-image or masked edits.")
    }
    if !referenceImages.isEmpty, !pipeline.supportsImageEditing {
      throw Self.unsupported("\(pipeline.family.displayName) does not accept reference images; choose a Stable Diffusion 1.x/2.x image model.")
    }
    let width = self.width ?? sourceImage?.width ?? referenceImages.first?.png.width ?? pipeline.defaultSide
    let height = self.height ?? sourceImage?.height ?? referenceImages.first?.png.height ?? pipeline.defaultSide
    if sourceImage != nil || maskImage != nil || !referenceImages.isEmpty, width * height > Self.maximumPixelsWithReferences {
      throw LocalAPIInputError.invalid(
        "With a reference image, size may have at most \(Self.maximumPixelsWithReferences) pixels (2048x2048).")
    }
    guard width % multiple == 0, height % multiple == 0 else {
      throw Self.unsupported("\(pipeline.family.displayName) needs each side of size to be a multiple of \(multiple) pixels.")
    }
    let steps = self.steps ?? pipeline.defaultSteps
    guard steps <= pipeline.maximumSteps else {
      throw Self.unsupported("\(pipeline.family.displayName) takes at most \(pipeline.maximumSteps) steps.")
    }
    if guidanceScale != nil, !pipeline.acceptsGuidance {
      throw Self.unsupported("\(pipeline.family.displayName) is guidance-distilled here and takes no guidance_scale.")
    }
    if control != nil, pipeline.family != .stableDiffusion {
      throw Self.unsupported("\(pipeline.family.displayName) does not support ControlNet conditioning; choose a Stable Diffusion 1.x/2.x image model.")
    }
    if let negativePrompt, !negativePrompt.isEmpty, !pipeline.acceptsNegativePrompt {
      throw Self.unsupported("\(pipeline.family.displayName) does not use a negative_prompt.")
    }
    return ImageJob(prompt: prompt, negativePrompt: negativePrompt, width: width, height: height, steps: steps,
      seed: seed, guidanceScale: guidanceScale ?? pipeline.defaultGuidance, sourceImage: sourceImage,
      maskImage: maskImage, references: referenceImages, strength: sourceImage == nil && referenceImages.isEmpty ? nil : (strength ?? 0.75))
  }

  static func unsupported(_ message: String) -> CoreFailure {
    CoreFailure(code: "unavailable_capability", message: message)
  }

  private static func png(_ raw: Any?, name: String) throws -> ImageGenerationPNGInput? {
    guard let raw, !(raw is NSNull) else { return nil }
    guard let encoded = raw as? String, !encoded.isEmpty, encoded.utf8.count <= maximumEncodedImageBytes else {
      throw LocalAPIInputError.invalid("\(name) must be a base64 PNG no larger than 24 MiB.")
    }
    guard let data = Data(base64Encoded: encoded), data.count <= maximumImageBytes else {
      throw LocalAPIInputError.invalid("\(name) is not valid bounded base64 PNG data.")
    }
    guard data.starts(with: [0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]),
      let source = CGImageSourceCreateWithData(data as CFData, [kCGImageSourceShouldCache: false] as CFDictionary),
      CGImageSourceGetCount(source) == 1,
      CGImageSourceGetType(source) as String? == "public.png",
      let properties = CGImageSourceCopyPropertiesAtIndex(source, 0, nil) as? [CFString: Any],
      let width = (properties[kCGImagePropertyPixelWidth] as? NSNumber)?.intValue,
      let height = (properties[kCGImagePropertyPixelHeight] as? NSNumber)?.intValue,
      sideRange.contains(width), sideRange.contains(height), width * height <= maximumPixelsWithReferences else {
      throw LocalAPIInputError.invalid("\(name) must decode as a PNG with sides from 256 to 4096 pixels and at most 2048×2048 pixels.")
    }
    return ImageGenerationPNGInput(data: data, width: width, height: height)
  }
}

struct ImageGenerationPNGInput: Sendable, Equatable {
  let data: Data
  let width: Int
  let height: Int
}

/// One reference image for conditioning and how much of the starting latent it supplies (row 2691).
struct ImageGenerationReference: Sendable, Equatable {
  let png: ImageGenerationPNGInput
  let weight: Float
}

/// `control`: `{"model": <local ControlNet id, optional>, "type": "canny" | "lineart" | "depth" | "pose",
/// "image": <base64 PNG>, "scale": 0…2 (default 1)}`. Without `model` the engine uses the one local
/// ControlNet for that condition that fits the image model, and refuses when there are none or
/// several. Every key is checked; nothing is dropped.
struct ImageGenerationControl: Sendable, Equatable {
  static let scaleRange: ClosedRange<Double> = 0 ... 2
  let model: String?
  let mode: ImageControlMode
  let png: Data
  let scale: Float

  init(json raw: Any) throws {
    guard let value = raw as? [String: Any] else {
      throw LocalAPIInputError.invalid("control must be an object with model, type and image.")
    }
    if let unknown = Set(value.keys).subtracting(["model", "type", "image", "scale"]).sorted().first {
      throw LocalAPIInputError.invalid("The control field \(unknown) is not supported.")
    }
    var model: String?
    if let raw = value["model"], !(raw is NSNull) {
      guard let id = raw as? String, !id.isEmpty, id.utf8.count <= 2048 else {
        throw LocalAPIInputError.invalid("control.model must be the id of a local ControlNet model.")
      }
      model = id
    }
    guard let type = value["type"] as? String, let mode = ImageControlMode(rawValue: type) else {
      throw LocalAPIInputError.invalid("control.type must be canny, lineart, depth or pose.")
    }
    guard let encoded = value["image"] as? String, !encoded.isEmpty,
      encoded.utf8.count <= ImageGenerationRequest.maximumEncodedImageBytes,
      let png = Data(base64Encoded: encoded), !png.isEmpty, png.count <= ImageControlCondition.maximumPNGBytes else {
      throw LocalAPIInputError.invalid("control.image must be a base64 PNG no larger than 24 MiB.")
    }
    if let raw = value["scale"], !(raw is NSNull) {
      guard let number = raw as? NSNumber, CFGetTypeID(number) != CFBooleanGetTypeID(), number.doubleValue.isFinite,
        Self.scaleRange.contains(number.doubleValue) else {
        throw LocalAPIInputError.invalid("control.scale must be a number from 0 to 2.")
      }
      scale = number.floatValue
    } else {
      scale = 1
    }
    self.model = model
    self.mode = mode
    self.png = png
  }
}
