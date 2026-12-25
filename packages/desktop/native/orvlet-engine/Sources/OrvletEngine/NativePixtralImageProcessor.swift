// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Pixtral resize and prompt geometry informed by Transformers (Copyright 2024 Hugging Face Inc., Apache-2.0).

import CoreImage
import Foundation
import MLX
import MLXLMCommon
import MLXVLM

struct NativePixtralImageProcessor: UserInputProcessor {
  struct Geometry: Sendable {
    let patchSize: Int
    let spatialMergeSize: Int
    let maximumEdge: Int
    let imageTokenIndex: Int

    init(_ config: Mistral3VLMConfiguration) {
      patchSize = config.visionConfig.patchSize
      spatialMergeSize = config.spatialMergeSize
      maximumEdge = config.visionConfig.imageSize
      imageTokenIndex = config.imageTokenIndex
    }

    init(_ config: PixtralConfiguration) {
      patchSize = config.visionConfig.patchSize
      spatialMergeSize = 1
      maximumEdge = config.visionConfig.imageSize
      imageTokenIndex = config.imageTokenIndex
    }

    init?(_ model: any LanguageModel) {
      if let mistral = model as? Mistral3VLM { self.init(mistral.config) }
      else if let pixtral = model as? PixtralVLM { self.init(pixtral.config) }
      else { return nil }
    }
  }

  private struct Settings: Decodable {
    struct ImageSettings: Decodable {
      struct Size: Decodable {
        let longestEdge: Int?
        let height: Int?
        let width: Int?
      }
      let size: Size
      let resample: Int?
      let doResize: Bool?
      let doRescale: Bool?
      let rescaleFactor: Double?
      let doNormalize: Bool?
      let imageMean: [Float]
      let imageStd: [Float]
    }
    let imageProcessor: ImageSettings
    let patchSize: Int?
    let spatialMergeSize: Int?
    let imageToken: String?
    let imageBreakToken: String?
    let imageEndToken: String?
  }

  let base: any UserInputProcessor
  let tokenizer: any Tokenizer
  let geometry: Geometry
  let configuration: Data

  static func wrap(_ base: any UserInputProcessor, directory: URL, tokenizer: any Tokenizer,
    geometry: Geometry) async throws -> any UserInputProcessor {
    async let main = NativeCheckpointImageProcessor.readMetadata(directory, names: ["processor_config.json"])
    async let flat = NativeCheckpointImageProcessor.readMetadata(directory, names: ["preprocessor_config.json"])
    let (mainData, flatData) = try await (main, flat)
    let metadata = try mainData.flatMap { try JSONSerialization.jsonObject(with: $0) as? [String: Any] }
    let flatImage = try flatData.flatMap { try JSONSerialization.jsonObject(with: $0) as? [String: Any] }
    var root = metadata ?? [:]
    let type = root["processor_class"] as? String ?? flatImage?["processor_class"] as? String
    guard type == "PixtralProcessor" || type == "Mistral3Processor" else { return base }
    root["image_processor"] = root["image_processor"] ?? flatImage
    guard root["image_processor"] != nil else { return base }
    return Self(base: base, tokenizer: tokenizer, geometry: geometry,
      configuration: try JSONSerialization.data(withJSONObject: root))
  }

  func prepare(input: UserInput) async throws -> LMInput {
    guard !input.images.isEmpty else { return try await base.prepare(input: input) }
    guard input.images.count == 1 else { throw VLMError.singleImageAllowed }
    guard input.videos.isEmpty, input.audios.isEmpty else { throw VLMError.singleMediaTypeAllowed }
    let decoder = JSONDecoder()
    decoder.keyDecodingStrategy = .convertFromSnakeCase
    let settings = try decoder.decode(Settings.self, from: configuration)
    let image = settings.imageProcessor
    guard (1...128).contains(geometry.patchSize), (1...16).contains(geometry.spatialMergeSize),
      (1...16_384).contains(geometry.maximumEdge),
      (settings.patchSize ?? geometry.patchSize) == geometry.patchSize,
      (settings.spatialMergeSize ?? geometry.spatialMergeSize) == geometry.spatialMergeSize,
      (image.resample ?? 3) == 3,
      image.imageMean.count == 3, image.imageStd.count == 3,
      image.imageMean.allSatisfy(\.isFinite), image.imageStd.allSatisfy({ $0.isFinite && $0 > 0 }) else {
      throw NativeCheckpointImageProcessor.invalid("Invalid Pixtral image or vision tower configuration.")
    }
    let stride = geometry.patchSize * geometry.spatialMergeSize
    guard stride <= geometry.maximumEdge else {
      throw NativeCheckpointImageProcessor.invalid("Pixtral merge grid exceeds the vision tower's canvas.")
    }
    let source = MediaProcessing.apply(try input.images[0].asCIImage(), processing: input.processing)
    let context = CIContext(options: [.cacheIntermediates: false])
    guard let cg = source.cgImage ?? context.createCGImage(source, from: source.extent,
      format: .RGBA8, colorSpace: CGColorSpace(name: CGColorSpace.sRGB)) else {
      throw NativeCheckpointImageProcessor.invalid("Could not recover Pixtral source RGB pixels.")
    }
    var (height, width) = (cg.height, cg.width)
    if image.doResize != false {
      let maxH = image.size.longestEdge ?? image.size.height ?? geometry.maximumEdge
      let maxW = image.size.longestEdge ?? image.size.width ?? geometry.maximumEdge
      guard (1...16_384).contains(maxH), (1...16_384).contains(maxW) else {
        throw NativeCheckpointImageProcessor.invalid("Invalid Pixtral resize bounds.")
      }
      let ratio = max(Double(height) / Double(maxH), Double(width) / Double(maxW))
      if ratio > 1 {
        height = Int((Double(height) / ratio).rounded(.down))
        width = Int((Double(width) / ratio).rounded(.down))
      }
      height = (height + stride - 1) / stride * stride
      width = (width + stride - 1) / stride * stride
    }
    guard (stride...geometry.maximumEdge).contains(height), (stride...geometry.maximumEdge).contains(width),
      width <= 16_777_216 / height else {
      throw NativeCheckpointImageProcessor.invalid("Pixtral dimensions exceed the vision tower's supported canvas.")
    }
    let tokens = try expandPrompt(input, settings: settings, rows: height / stride, columns: width / stride)
    let rgb = try NativeCLIPImagePreprocessor.rgb(cg, maximumPixels: EngineImageLimits.maximumSourcePixels,
      maximumSide: EngineImageLimits.maximumSide)
    let resized = try NativeCLIPImagePreprocessor.resize(rgb, width: cg.width, height: cg.height,
      toWidth: width, toHeight: height, kernel: .torchvisionBicubic)
    let normalize = image.doNormalize != false
    let rescale = image.doRescale == false ? 1 : image.rescaleFactor ?? (1 / 255.0)
    guard rescale.isFinite && rescale > 0 else {
      throw NativeCheckpointImageProcessor.invalid("Invalid Pixtral pixel rescale factor.")
    }
    let inverse = Float(1 / rescale)
    let area = width * height
    var planar = [Float](repeating: 0, count: area * 3)
    for channel in 0..<3 {
      let mean = image.imageMean[channel] * inverse
      let std = image.imageStd[channel] * inverse
      for index in 0..<area {
        if index.isMultiple(of: 65_536) { try Task.checkCancellation() }
        let byte = Float(resized[index * 3 + channel])
        planar[channel * area + index] = normalize ? (byte - mean) / std : byte * Float(rescale)
      }
    }
    let prompt = MLXArray(tokens).expandedDimensions(axis: 0)
    return LMInput(text: .init(tokens: prompt, mask: ones(like: prompt)),
      image: .init(pixels: MLXArray(planar, [1, 3, height, width]), frames: [THW(1, height, width)]))
  }

  private func expandPrompt(_ input: UserInput, settings: Settings, rows: Int, columns: Int) throws -> [Int] {
    guard let image = tokenizer.convertTokenToId(settings.imageToken ?? "[IMG]"),
      let rowBreak = tokenizer.convertTokenToId(settings.imageBreakToken ?? "[IMG_BREAK]"),
      let end = tokenizer.convertTokenToId(settings.imageEndToken ?? "[IMG_END]"),
      image == geometry.imageTokenIndex, Set([image, rowBreak, end]).count == 3,
      ![image, rowBreak, end].contains(where: { $0 == tokenizer.unknownTokenId }) else {
      throw NativeCheckpointImageProcessor.invalid("Pixtral tokenizer is missing the expected image markers.")
    }
    let screened = NativeCheckpointImageProcessor.screeningImageLabels(input, tokenizer: tokenizer)
    let messages = Mistral3MessageGenerator().generate(from: screened)
    var tokens = try tokenizer.applyChatTemplate(messages: messages, tools: input.tools,
      additionalContext: input.additionalContext)
    guard let location = tokens.firstIndex(of: image), location == tokens.lastIndex(of: image),
      !tokens.contains(rowBreak), !tokens.contains(end) else {
      throw NativeCheckpointImageProcessor.invalid("Pixtral requires one template placeholder per source image.")
    }
    let row = Array(repeating: image, count: columns)
    var span: [Int] = []
    span.reserveCapacity(rows * (columns + 1))
    for index in 0..<rows {
      span.append(contentsOf: row)
      span.append(index == rows - 1 ? end : rowBreak)
    }
    tokens.replaceSubrange(location...location, with: span)
    return tokens
  }
}
