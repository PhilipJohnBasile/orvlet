// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Idefics3 resize and prompt geometry informed by Transformers (Copyright 2025 Hugging Face Inc., Apache-2.0).

import CoreImage
import Foundation
import MLX
import MLXLMCommon
import MLXVLM

/// The Idefics3 connector consumes one span of image tokens for each emitted tile.
struct NativeIdeficsImageProcessor: UserInputProcessor {
  let base: any UserInputProcessor
  let tokenizer: any Tokenizer
  let model: Idefics3Configuration
  let configuration: Data

  private struct Settings: Decodable {
    struct Size: Decodable {
      let longestEdge: Int?
      let height: Int?
      let width: Int?
    }
    let size: Size
    let maxImageSize: Size
    let resample: Int?
    let doResize: Bool?
    let doImageSplitting: Bool?
    let doRescale: Bool?
    let rescaleFactor: Double?
    let doNormalize: Bool?
    let imageMean: [Float]
    let imageStd: [Float]
  }

  private struct Size {
    let width: Int
    let height: Int

    func aligned(to edge: Int) -> Self {
      func roundUp(_ length: Int) -> Int { ((length + edge - 1) / edge) * edge }
      let ratio = Double(width) / Double(height)
      if width >= height {
        let alignedWidth = roundUp(width)
        return Self(width: alignedWidth, height: roundUp(max(1, Int(Double(alignedWidth) / ratio))))
      }
      let alignedHeight = roundUp(height)
      return Self(width: roundUp(max(1, Int(Double(alignedHeight) * ratio))), height: alignedHeight)
    }

    func resized(longestEdge: Int) -> Self {
      func even(_ length: Int) -> Int { max(1, length + length % 2) }
      let ratio = Double(width) / Double(height)
      if width >= height { return Self(width: longestEdge, height: even(Int(Double(longestEdge) / ratio))) }
      return Self(width: even(Int(Double(longestEdge) * ratio)), height: longestEdge)
    }
  }

  private struct Tiles {
    let pixels: MLXArray
    let rows: Int
    let columns: Int
    let count: Int
  }

  private static func invalid(_ message: String) -> CoreFailure {
    NativeCheckpointImageProcessor.invalid(message)
  }

  func prepare(input: UserInput) async throws -> LMInput {
    guard !input.images.isEmpty else { return try await base.prepare(input: input) }
    guard input.videos.isEmpty, input.audios.isEmpty else {
      throw Self.invalid("Idefics3 image input cannot be combined with video or audio.")
    }
    let decoder = JSONDecoder()
    decoder.keyDecodingStrategy = .convertFromSnakeCase
    let settings = try decoder.decode(Settings.self, from: configuration)
    let edge = model.visionConfig.imageSize
    let patch = model.visionConfig.patchSize
    let scale = model.scaleFactor
    guard (1...4_096).contains(edge), settings.maxImageSize.longestEdge == edge,
      (1...edge).contains(patch), (1...edge).contains(scale), edge.isMultiple(of: patch * scale),
      model.visionConfig.numChannels == 3, (settings.resample ?? 1) == 1,
      settings.imageMean.count == 3, settings.imageStd.count == 3,
      settings.imageMean.allSatisfy(\.isFinite),
      settings.imageStd.allSatisfy({ $0.isFinite && $0 > 0 }),
      tokenizer.convertTokenToId("<image>") == model.imageTokenIndex else {
      throw Self.invalid("Invalid Idefics3 image processor or connector configuration.")
    }
    let rescale = settings.doRescale == false ? 1 : settings.rescaleFactor ?? (1 / 255.0)
    guard rescale.isFinite && rescale > 0 else { throw Self.invalid("Invalid Idefics3 image rescale factor.") }

    let promptInput = NativeCheckpointImageProcessor.screeningImageLabels(input, tokenizer: tokenizer)
    let messages = Qwen2VLMessageGenerator().generate(from: promptInput)
    let prompt = try tokenizer.applyChatTemplate(messages: messages, tools: input.tools,
      additionalContext: input.additionalContext)
    let locations = prompt.indices.filter { prompt[$0] == model.imageTokenIndex }
    guard locations.count == input.images.count else {
      throw Self.invalid("Idefics3 requires one template image placeholder per source image.")
    }

    let positionsAcrossTile = edge / patch / scale
    let tokensPerTile = positionsAcrossTile * positionsAcrossTile
    var tiles: [Tiles] = []
    var tokens: [Int] = []
    var offset = 0
    var remainingPixels = EngineImageLimits.maximumSourcePixels
    for (source, location) in zip(input.images, locations) {
      try Task.checkCancellation()
      let image = MediaProcessing.apply(try source.asCIImage(), processing: input.processing)
      let result = try prepareTiles(image, settings: settings, edge: edge, rescale: rescale,
        remainingPixels: remainingPixels)
      remainingPixels -= result.count * edge * edge
      tiles.append(result)
      tokens.append(contentsOf: prompt[offset..<location])
      tokens.append(contentsOf: try imagePrompt(rows: result.rows, columns: result.columns, tokensPerTile: tokensPerTile))
      offset = location + 1
    }
    tokens.append(contentsOf: prompt[offset...])
    let promptArray = MLXArray(tokens).expandedDimensions(axis: 0)
    let frames = tiles.map { THW($0.count, $0.rows, $0.columns) }
    return LMInput(text: .init(tokens: promptArray, mask: ones(like: promptArray)),
      image: .init(pixels: concatenated(tiles.map(\.pixels)), frames: frames))
  }

  private func imagePrompt(rows: Int, columns: Int, tokensPerTile: Int) throws -> [Int] {
    let padding = "<fake_token_around_image>"
    let global = "<global-img>"
    guard tokenizer.convertTokenToId(padding) != nil, tokenizer.convertTokenToId(global) != nil else {
      throw Self.invalid("Idefics3 tokenizer is missing the tile boundary tokens.")
    }
    let image = String(repeating: "<image>", count: tokensPerTile)
    var expansion = ""
    for row in 0..<rows {
      for column in 0..<columns {
        let position = "<row_\(row + 1)_col_\(column + 1)>"
        guard tokenizer.convertTokenToId(position) != nil else {
          throw Self.invalid("Idefics3 tile grid exceeds the tokenizer's position tokens.")
        }
        expansion += padding + position + image
      }
      expansion += "\n"
    }
    if rows > 0 { expansion += "\n" }
    expansion += padding + global + image + padding
    let tokens = tokenizer.encode(text: expansion, addSpecialTokens: false)
    guard !tokens.contains(where: { $0 == tokenizer.unknownTokenId }),
      tokens.filter({ $0 == model.imageTokenIndex }).count == (rows * columns + 1) * tokensPerTile else {
      throw Self.invalid("Idefics3 template tokens disagree with the connector's tile geometry.")
    }
    return tokens
  }

  private func prepareTiles(_ original: CIImage, settings: Settings, edge: Int,
    rescale: Double, remainingPixels: Int) throws -> Tiles {
    let context = CIContext(options: [.cacheIntermediates: false])
    guard let cg = original.cgImage ?? context.createCGImage(original, from: original.extent,
      format: .RGBA8, colorSpace: CGColorSpace(name: CGColorSpace.sRGB)) else {
      throw Self.invalid("Could not recover Idefics3 source RGB pixels.")
    }
    var size = Size(width: cg.width, height: cg.height)
    var rgb = try NativeCLIPImagePreprocessor.rgb(cg, maximumPixels: EngineImageLimits.maximumSourcePixels,
      maximumSide: EngineImageLimits.maximumSide)
    func resized(_ target: Size) throws -> [UInt8] {
      guard (1...4_096).contains(target.width), (1...4_096).contains(target.height) else {
        throw Self.invalid("Idefics3 image resize exceeds its supported canvas.")
      }
      if target.width == size.width, target.height == size.height { return rgb }
      return try NativeCLIPImagePreprocessor.resize(rgb, width: size.width, height: size.height,
        toWidth: target.width, toHeight: target.height, kernel: .pillowLanczos)
    }
    if settings.doResize != false {
      let target: Size
      if let longest = settings.size.longestEdge, (1...4_096).contains(longest) {
        target = size.resized(longestEdge: longest)
      } else if let width = settings.size.width, let height = settings.size.height {
        target = Size(width: width, height: height)
      } else { throw Self.invalid("Idefics3 needs a valid checkpoint resize size.") }
      rgb = try resized(target)
      size = target
    }
    var rows = 0
    var columns = 0
    if settings.doImageSplitting != false {
      let aligned = size.aligned(to: edge)
      rgb = try resized(aligned)
      size = aligned
      if aligned.width > edge || aligned.height > edge {
        rows = aligned.height / edge
        columns = aligned.width / edge
      }
    }
    let count = rows * columns + 1
    guard count <= remainingPixels / (edge * edge) else {
      throw Self.invalid("Idefics3 images exceed the total processed pixel limit.")
    }
    func tile(_ source: [UInt8], stride: Int, x: Int, y: Int) throws -> MLXArray {
      var pixels: [Float] = []
      pixels.reserveCapacity(edge * edge * 3)
      for row in y..<y + edge {
        if row.isMultiple(of: 64) { try Task.checkCancellation() }
        let start = (row * stride + x) * 3
        for offset in 0..<edge * 3 {
          let value = Float(Double(source[start + offset]) * rescale)
          let channel = offset % 3
          pixels.append(settings.doNormalize == false ? value :
            (value - settings.imageMean[channel]) / settings.imageStd[channel])
        }
      }
      return MLXArray(pixels, [1, edge, edge, 3])
    }
    var pixels: [MLXArray] = []
    for row in 0..<rows {
      for column in 0..<columns {
        pixels.append(try tile(rgb, stride: size.width, x: column * edge, y: row * edge))
      }
    }
    let global = try resized(Size(width: edge, height: edge))
    pixels.append(try tile(global, stride: edge, x: 0, y: 0))
    return Tiles(pixels: concatenated(pixels), rows: rows, columns: columns, count: count)
  }
}
