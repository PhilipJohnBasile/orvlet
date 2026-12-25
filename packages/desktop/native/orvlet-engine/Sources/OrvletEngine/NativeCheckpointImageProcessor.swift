// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import CoreImage
import Foundation
import MLX
import MLXLMCommon
import MLXVLM

/// One immutable adapter inside the existing ModelContext; the base owns framing and geometry.
struct NativeCheckpointImageProcessor: UserInputProcessor {
  enum Kind: Sendable { case qwen, gemma3, gemma4, gemma4Unified }
  struct Plan: Sendable {
    let kind: Kind
    let patch: Int
    let merge: Int
    let temporal: Int
    let mean: [Float]
    let std: [Float]
    let rescale: Double
    let normalize: Bool
    let canvas: Int?
  }
  let base: any UserInputProcessor
  let configuration: Data

  static func wrap(_ base: any UserInputProcessor, directory: URL, tokenizer: any Tokenizer,
    idefics: Idefics3Configuration?, pixtral: NativePixtralImageProcessor.Geometry? = nil) async throws -> any UserInputProcessor {
    let expectedType: String
    switch base {
    case is Qwen2VLProcessor: expectedType = "Qwen2VLProcessor"
    case is Qwen25VLProcessor: expectedType = "Qwen2_5_VLProcessor"
    case is Qwen3VLProcessor: expectedType = "Qwen3VLProcessor"
    case is Gemma3Processor: expectedType = "Gemma3Processor"
    case is Gemma4Processor: expectedType = "Gemma4Processor"
    case is Gemma4UnifiedProcessor: expectedType = "Gemma4UnifiedProcessor"
    case is Idefics3Processor: expectedType = "Idefics3Processor"
    case is PixtralProcessor, is Mistral3VLMProcessor:
      guard let pixtral else { return base }
      return try await NativePixtralImageProcessor.wrap(base, directory: directory, tokenizer: tokenizer, geometry: pixtral)
    default: return base
    }
    guard let data = try await readMetadata(directory, names: ["preprocessor_config.json", "processor_config.json"]),
      let root = try JSONSerialization.jsonObject(with: data) as? [String: Any],
      root["processor_class"] as? String == expectedType
    else { return base }
    if expectedType == "Idefics3Processor" {
      guard let idefics else { return base }
      return NativeIdeficsImageProcessor(base: base, tokenizer: tokenizer, model: idefics, configuration: data)
    }
    return Self(base: base, configuration: data)
  }

  static func readMetadata(_ directory: URL, names: [String]) async throws -> Data? {
    try Task.checkCancellation()
    let data: Data? = try await withCheckedThrowingContinuation { continuation in
      DispatchQueue.global(qos: .utility).async {
        do {
          for name in names {
            let handle: FileHandle
            do { handle = try FileHandle(forReadingFrom: directory.appendingPathComponent(name)) }
            catch let error as CocoaError
              where error.code == .fileNoSuchFile || error.code == .fileReadNoSuchFile { continue }
            defer { try? handle.close() }
            let data = try handle.read(upToCount: 1_048_577) ?? Data()
            guard data.count <= 1_048_576 else { throw invalid("Image processor metadata exceeds 1 MiB.") }
            continuation.resume(returning: data)
            return
          }
          continuation.resume(returning: nil)
        } catch { continuation.resume(throwing: error) }
      }
    }
    try Task.checkCancellation()
    return data
  }

  static func screeningImageLabels(_ input: UserInput, tokenizer: any Tokenizer) -> UserInput {
    guard case .chat(let messages) = input.prompt else { return input }
    var result = input
    result.prompt = .chat(messages.map { original in
      var message = original
      for index in message.images.indices {
        guard let label = message.images[index].label else { continue }
        let encoded = tokenizer.encode(text: label, addSpecialTokens: false)
        if tokenizer.decode(tokenIds: encoded, skipSpecialTokens: true) != tokenizer.decode(tokenIds: encoded) {
          message.images[index].label = nil
        }
      }
      return message
    })
    return result
  }

  static func invalid(_ message: String) -> CoreFailure {
    CoreFailure(code: "invalid_input", message: message)
  }

  func plan() throws -> Plan {
    guard let root = try JSONSerialization.jsonObject(with: configuration) as? [String: Any],
      let type = root["processor_class"] as? String else { throw Self.invalid("Missing image processor declaration.") }
    let image = (root["image_processor"] as? [String: Any] ?? [:]).merging(root) { _, root in root }
    let kind: Kind
    switch type {
    case "Gemma3Processor": kind = .gemma3
    case "Gemma4Processor": kind = .gemma4
    case "Gemma4UnifiedProcessor": kind = .gemma4Unified
    default: kind = .qwen
    }
    let resample = kind == .gemma3 ? 2 : 3
    guard (image["resample"] as? Int ?? resample) == resample,
      image["do_resize"] as? Bool != false else {
      throw Self.invalid("This image processor's resize policy is not supported by the native pixel adapter.")
    }
    var canvas: Int?
    if kind == .gemma3 {
      guard image["do_pan_and_scan"] as? Bool != true else {
        throw Self.invalid("Gemma 3 pan-and-scan needs crop framing that this processor does not support.")
      }
      guard let size = image["size"] as? [String: Int], let height = size["height"],
        size["width"] == height, (1...4_096).contains(height) else {
        throw Self.invalid("Gemma 3 needs a bounded square image canvas.")
      }
      canvas = height
    }
    let mean = (image["image_mean"] as? [Double] ?? [0.5, 0.5, 0.5]).map(Float.init)
    let std = (image["image_std"] as? [Double] ?? [0.5, 0.5, 0.5]).map(Float.init)
    var patch = image["patch_size"] as? Int ?? (kind == .qwen ? 14 : 16)
    if kind == .gemma4Unified {
      let pool = image["pooling_kernel_size"] as? Int ?? 3
      guard (1...128).contains(patch), (1...16).contains(pool) else {
        throw Self.invalid("Invalid Unified model patch geometry.")
      }
      patch = image["model_patch_size"] as? Int ?? patch * pool
    }
    let merge = image["merge_size"] as? Int ?? 2
    let temporal = image["temporal_patch_size"] as? Int ?? 2
    let rescale = image["do_rescale"] as? Bool == false ? 1 : image["rescale_factor"] as? Double ?? 1 / 255.0
    guard mean.count == 3, std.count == 3, mean.allSatisfy(\.isFinite),
      std.allSatisfy({ $0.isFinite && $0 > 0 }), rescale.isFinite, rescale > 0,
      (1...128).contains(patch), (1...16).contains(merge), (1...16).contains(temporal)
    else { throw Self.invalid("Invalid image processor pixel configuration.") }
    return Plan(kind: kind, patch: patch, merge: merge, temporal: temporal,
      mean: mean, std: std, rescale: rescale,
      normalize: image["do_normalize"] as? Bool ?? (kind == .qwen || kind == .gemma3), canvas: canvas)
  }

  func prepare(input: UserInput) async throws -> LMInput {
    guard !input.images.isEmpty else { return try await base.prepare(input: input) }
    let plan = try plan()
    let prepared = try await base.prepare(input: input)
    guard let image = prepared.image, let frames = image.frames, frames.count == input.images.count else {
      throw Self.invalid("The image processor did not return one geometry per source image.")
    }
    var corrected: [MLXArray] = []
    for (source, frame) in zip(input.images, frames) {
      try Task.checkCancellation()
      let multiplier = plan.kind == .qwen ? plan.patch : 1
      guard (1...(16_384 / multiplier)).contains(frame.w),
        (1...(16_384 / multiplier)).contains(frame.h), frame.t == 1 else {
        throw Self.invalid("The image processor returned unsupported pixel geometry.")
      }
      let width = frame.w * multiplier
      let height = frame.h * multiplier
      guard width <= 16_777_216 / height else {
        throw Self.invalid("The image processor returned unsupported pixel geometry.")
      }
      let decoded = try source.asCIImage()
      let original = plan.kind == .gemma3 ? decoded : MediaProcessing.apply(decoded, processing: input.processing)
      let context = CIContext(options: [.cacheIntermediates: false])
      guard let cg = original.cgImage ?? context.createCGImage(original, from: original.extent,
        format: .RGBA8, colorSpace: CGColorSpace(name: CGColorSpace.sRGB)) else {
        throw Self.invalid("Could not recover source RGB pixels.")
      }
      let rgb = try NativeCLIPImagePreprocessor.rgb(cg, maximumPixels: 40_000_000, maximumSide: 16_384)
      let kernel: NativeCLIPImagePreprocessor.ResizeKernel
      switch plan.kind {
      case .gemma3: kernel = .torchvisionBilinear
      case .gemma4Unified: kernel = .torchvisionBicubic
      case .qwen, .gemma4: kernel = .pillowBicubic
      }
      let torchvision = kernel != .pillowBicubic
      let resized = try NativeCLIPImagePreprocessor.resize(rgb, width: cg.width,
        height: cg.height, toWidth: width, toHeight: height, kernel: kernel)
      let area = width * height
      var values = [Float](repeating: 0, count: area * 3)
      let inverseScale = Float(1 / plan.rescale)
      for index in 0..<area {
        for channel in 0..<3 {
          let byte = resized[index * 3 + channel]
          let value: Float
          if torchvision && plan.normalize {
            value = (Float(byte) - plan.mean[channel] * inverseScale) / (plan.std[channel] * inverseScale)
          } else {
            let scaled = torchvision ? Float(byte) * Float(plan.rescale) : Float(Double(byte) * plan.rescale)
            value = plan.normalize ? (scaled - plan.mean[channel]) / plan.std[channel] : scaled
          }
          values[channel * area + index] = value
        }
      }
      var pixels = MLXArray(values, [1, 3, height, width])
      switch plan.kind {
      case .gemma3:
        guard height == plan.canvas, width == plan.canvas else {
          throw Self.invalid("Gemma 3 frame dimensions disagree with its configured canvas.")
        }
      case .qwen:
        guard frame.h.isMultiple(of: plan.merge), frame.w.isMultiple(of: plan.merge) else {
          throw Self.invalid("Image patches do not match the processor's merge size.")
        }
        // Checkpoint layout: merged spatial cells, then RGB, temporal copies and patch pixels.
        pixels = tiled(pixels, repetitions: [plan.temporal, 1, 1, 1])
          .reshaped([1, plan.temporal, 3, frame.h / plan.merge, plan.merge, plan.patch,
            frame.w / plan.merge, plan.merge, plan.patch])
          .transposed(0, 3, 6, 4, 7, 2, 1, 5, 8)
          .reshaped([frame.h * frame.w, 3 * plan.temporal * plan.patch * plan.patch])
      case .gemma4:
        let bottom = image.pixels.dim(2) - height
        let right = image.pixels.dim(3) - width
        guard bottom >= 0, right >= 0 else {
          throw Self.invalid("The image frame exceeds the processor's padded canvas.")
        }
        if bottom > 0 || right > 0 {
          pixels = MLX.padded(pixels, widths: [0, 0, .init((0, bottom)), .init((0, right))])
        }
      case .gemma4Unified:
        let patch = plan.patch
        let rows = height / patch
        let columns = width / patch
        let count = rows * columns
        let budget = image.pixels.dim(1)
        guard height.isMultiple(of: patch), width.isMultiple(of: patch), count <= budget else {
          throw Self.invalid("Unified image patches disagree with the processor's admitted layout.")
        }
        pixels = pixels.reshaped([1, 3, rows, patch, columns, patch])
          .transposed(0, 2, 4, 3, 5, 1).reshaped([1, count, patch * patch * 3])
        if count < budget {
          pixels = MLX.padded(pixels, widths: [0, .init((0, budget - count)), 0])
        }
      }
      corrected.append(pixels)
    }
    let pixels = concatenated(corrected, axis: 0)
    guard pixels.shape == image.pixels.shape else {
      throw Self.invalid("Corrected image pixels disagree with the processor's admitted layout.")
    }
    try Task.checkCancellation()
    return LMInput(text: prepared.text,
      image: .init(pixels: pixels, positionIds: image.positionIds, frames: frames),
      video: prepared.video, audio: prepared.audio)
  }
}
