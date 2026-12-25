// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import CoreGraphics
import Foundation
import ImageIO
import MLX
import Testing
@testable import OrvletEngine

/// Independent coverage for mask-file inpainting (MFLUX row 1283, narrowed to the upstream
/// fill/inpainting API). The model-backed assertion is opt-in; request/job coverage stays local.
@Suite(.serialized) struct ImageMaskInpaintingRow1283ReviewerTests {
  init() { MetalLibraryAnchor.register }

  static let side = 256
  static let sourceRGB: [UInt8] = [40, 80, 160]
  static var tinySDModelPath: String? {
    ProcessInfo.processInfo.environment["ORVLET_ENGINE_TEST_TINY_SD"]
  }

  static func png(side: Int = 256, base: [UInt8], whiteRect: CGRect? = nil) throws -> Data {
    var pixels = [UInt8](repeating: 255, count: side * side * 4)
    for y in 0 ..< side {
      for x in 0 ..< side {
        let offset = (y * side + x) * 4
        let white = whiteRect?.contains(CGPoint(x: x, y: y)) == true
        let color = white ? [UInt8(255), 255, 255] : base
        pixels[offset] = color[0]
        pixels[offset + 1] = color[1]
        pixels[offset + 2] = color[2]
      }
    }
    let provider = try #require(CGDataProvider(data: Data(pixels) as CFData))
    let image = try #require(CGImage(width: side, height: side, bitsPerComponent: 8, bitsPerPixel: 32,
      bytesPerRow: side * 4, space: CGColorSpaceCreateDeviceRGB(),
      bitmapInfo: CGBitmapInfo(rawValue: CGImageAlphaInfo.last.rawValue | CGBitmapInfo.byteOrder32Big.rawValue),
      provider: provider, decode: nil, shouldInterpolate: false, intent: .defaultIntent))
    let result = NSMutableData()
    let destination = try #require(CGImageDestinationCreateWithData(result, "public.png" as CFString, 1, nil))
    CGImageDestinationAddImage(destination, image, nil)
    #expect(CGImageDestinationFinalize(destination))
    return result as Data
  }

  static func request(_ fields: [String: Any]) throws -> ImageGenerationRequest {
    try ImageGenerationRequest(body: JSONSerialization.data(withJSONObject: fields))
  }

  static func refusal(_ fields: [String: Any]) -> String? {
    do {
      _ = try request(fields)
      return nil
    } catch {
      return LocalModelServer.message(for: error)
    }
  }

  static func decodedRGB(_ data: Data) throws -> [UInt8] {
    let source = try #require(CGImageSourceCreateWithData(data as CFData, [kCGImageSourceShouldCache: false] as CFDictionary))
    let image = try #require(CGImageSourceCreateImageAtIndex(source, 0, [kCGImageSourceShouldCacheImmediately: true] as CFDictionary))
    let colorSpace = try #require(CGColorSpace(name: CGColorSpace.sRGB))
    var rgba = [UInt8](repeating: 0, count: Self.side * Self.side * 4)
    let rendered = rgba.withUnsafeMutableBytes { buffer -> Bool in
      guard let context = CGContext(data: buffer.baseAddress, width: Self.side, height: Self.side, bitsPerComponent: 8,
        bytesPerRow: Self.side * 4, space: colorSpace,
        bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue | CGBitmapInfo.byteOrder32Big.rawValue) else { return false }
      context.interpolationQuality = .none
      context.draw(image, in: CGRect(x: 0, y: 0, width: Self.side, height: Self.side))
      return true
    }
    #expect(rendered)
    return (0 ..< Self.side * Self.side).flatMap { pixel in
      [rgba[pixel * 4], rgba[pixel * 4 + 1], rgba[pixel * 4 + 2]]
    }
  }

  @Test func maskAndStrengthSurviveRequestValidationAndJobAdmission() throws {
    let sourceData = try Self.png(base: Self.sourceRGB)
    let maskData = try Self.png(base: [0, 0, 0], whiteRect: CGRect(x: 64, y: 64, width: 128, height: 128))
    let fields: [String: Any] = [
      "prompt": "replace the masked area with a red apple",
      "image": sourceData.base64EncodedString(),
      "mask": maskData.base64EncodedString(),
      "strength": 0.6,
    ]
    let source = ImageGenerationPNGInput(data: sourceData, width: Self.side, height: Self.side)
    let mask = ImageGenerationPNGInput(data: maskData, width: Self.side, height: Self.side)
    let job = try Self.request(fields).job(for: ReviewerImagePipeline(family: .stableDiffusion, supportsImageEditing: true), seed: 42)

    #expect(job.width == Self.side && job.height == Self.side)
    #expect(job.sourceImage == source)
    #expect(job.maskImage == mask)
    #expect(job.strength == 0.6)

    let defaultStrength = try Self.request([
      "prompt": "edit the source",
      "image": sourceData.base64EncodedString(),
    ]).job(for: ReviewerImagePipeline(family: .stableDiffusion, supportsImageEditing: true), seed: 42)
    #expect(defaultStrength.strength == 0.75)
  }

  @Test func maskInputsMustBePairedDimensionMatchedAndSupportedByTheSelectedFamily() throws {
    let source = try Self.png(base: Self.sourceRGB)
    let mask = try Self.png(base: [0, 0, 0])
    let otherSizeMask = try Self.png(side: 512, base: [0, 0, 0])

    #expect(Self.refusal(["prompt": "fill", "mask": mask.base64EncodedString()])?.contains("mask requires image") == true)
    #expect(Self.refusal(["prompt": "fill", "image": source.base64EncodedString(), "mask": otherSizeMask.base64EncodedString()])?
      .contains("same dimensions") == true)
    #expect(Self.refusal(["prompt": "fill", "image": source.base64EncodedString(), "strength": 0.4]) == nil)
    #expect(Self.refusal(["prompt": "fill", "strength": 0.4])?.contains("strength requires image") == true)

    let edit = try Self.request([
      "prompt": "fill",
      "image": source.base64EncodedString(),
      "mask": mask.base64EncodedString(),
    ])
    #expect(throws: (any Error).self) {
      try edit.job(for: ReviewerImagePipeline(family: .flux, supportsImageEditing: false), seed: 42)
    }
  }

  @Test(.enabled(if: ImageMaskInpaintingRow1283ReviewerTests.tinySDModelPath != nil,
    "set ORVLET_ENGINE_TEST_TINY_SD to a local Stable Diffusion test model"))
  func localStableDiffusionFillPreservesBlackMaskPixelsAndChangesWhiteMaskPixels() throws {
    guard let modelPath = Self.tinySDModelPath else { return }
    let whiteRect = CGRect(x: 80, y: 80, width: 96, height: 96)
    let sourceData = try Self.png(base: Self.sourceRGB)
    let maskData = try Self.png(base: [0, 0, 0], whiteRect: whiteRect)
    let sourcePixels = try Self.decodedRGB(sourceData)
    let source = ImageGenerationPNGInput(data: sourceData, width: Self.side, height: Self.side)
    let mask = ImageGenerationPNGInput(data: maskData, width: Self.side, height: Self.side)
    let pipeline = try StableDiffusionImagePipeline(folder: URL(fileURLWithPath: modelPath), precision: .float32)
    let job = ImageJob(prompt: "a detailed red apple", negativePrompt: nil, width: Self.side, height: Self.side,
      steps: 4, seed: 42, guidanceScale: 7.5, sourceImage: source, maskImage: mask, strength: 0.8)
    let result = try pipeline.generate(job, initialNoise: nil) { _ in }

    #expect(result.count == Self.side * Self.side * 3)
    var changedInside = 0
    var preservedOutside = true
    for y in 0 ..< Self.side {
      for x in 0 ..< Self.side {
        let offset = (y * Self.side + x) * 3
        let sourceRange = offset ..< offset + 3
        if whiteRect.contains(CGPoint(x: x, y: y)) {
          if result[offset ..< offset + 3].elementsEqual(sourcePixels[sourceRange]) == false {
            changedInside += 1
          }
        } else if result[offset ..< offset + 3].elementsEqual(sourcePixels[sourceRange]) == false {
          preservedOutside = false
        }
      }
    }
    #expect(changedInside > 0, "the white edit area must be regenerated")
    #expect(preservedOutside, "black mask pixels must remain byte-identical to the source")
    #expect(source.data == sourceData && mask.data == maskData, "inputs remain immutable")
  }
}

private final class ReviewerImagePipeline: ImagePipeline {
  let family: ImageModelFamily
  let supportsImageEditing: Bool

  init(family: ImageModelFamily, supportsImageEditing: Bool) {
    self.family = family
    self.supportsImageEditing = supportsImageEditing
  }

  var defaultSteps: Int { 4 }
  var maximumSteps: Int { 50 }
  var sizeMultiple: Int { 8 }
  var defaultSide: Int { 256 }
  var defaultGuidance: Float? { family == .flux ? 3.5 : 7.5 }
  var acceptsGuidance: Bool { family == .stableDiffusion }
  var acceptsNegativePrompt: Bool { family == .stableDiffusion }

  func generate(_ job: ImageJob, initialNoise: MLXArray?, progress: (ImageProgress) -> Void) throws -> [UInt8] {
    []
  }
}
