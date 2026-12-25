// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import CryptoKit
import Foundation
import MLX
import MLXLMCommon
import MLXVLM
import Testing
@testable import OrvletEngine

@Suite(.serialized) struct VisionPixelParityRow2431Tests {
  init() { MetalLibraryAnchor.register }

  private struct GemmaBatch {
    let processor: any UserInputProcessor
    var inputs: [UserInput.Image] = []
    var pixels: [MLXArray] = []
  }

  private struct TiledImage {
    let processor: any UserInputProcessor
    let input: UserInput.Image
    let pixels: MLXArray
    let frame: THW
  }

  @Test(.enabled(if: ProcessInfo.processInfo.environment["ORVLET_ROW2431_REAL_WEIGHTS"] == "1"))
  func correctedPixelsReachRealVisionModels() async throws {
    let directory = try #require(ProcessInfo.processInfo.environment["ORVLET_VISION_REFERENCE_DIR"])
    let root = URL(fileURLWithPath: directory)
    let reference = try #require(JSONSerialization.jsonObject(with: Data(contentsOf:
      root.appendingPathComponent("reference.json"))) as? [String: Any])
    let cases = try #require(reference["records"] as? [[String: Any]])
    var folders = Set<String>()
    for record in cases {
      let path = try #require(record["folder"] as? String)
      guard folders.insert(path).inserted else { continue }
      let folder = URL(fileURLWithPath: path, isDirectory: true)
      let file = try #require(record["image"] as? String)
      let png = try Data(contentsOf: root.appendingPathComponent(file))
      let image = try EngineImageInput.base64(png.base64EncodedString(), mediaType: "image/png",
        detail: .auto).prepared
      let model = try await LocalMLXModel.inspect(folder)
      try #require(model.loader == .vision)
      let container = try await EngineVisionLoader.load(model, loader: model.loader)
      let generated = try await container.perform { context -> Int in
        try #require(context.processor is NativeCheckpointImageProcessor || context.processor is NativeIdeficsImageProcessor ||
          context.processor is NativePixtralImageProcessor)
        let input = try await context.processor.prepare(input: UserInput(chat:
          [.user("Describe the image.", images: [.ciImage(image.ciImage)])]))
        try #require(input.image != nil)
        var iterator = try TokenIterator(input: input, model: context.model,
          cache: try context.model.newCache(parameters: nil),
          parameters: GenerateParameters(maxTokens: 2, temperature: 0))
        var count = 0
        while iterator.next() != nil { count += 1 }
        return count
      }
      #expect(generated == 2)
      print("ROW2431_REAL_MODEL \(folder.lastPathComponent) generated=\(generated)")
    }
    #expect(!folders.isEmpty)
  }

  @Test(.enabled(if: ProcessInfo.processInfo.environment["ORVLET_VISION_REFERENCE_DIR"] != nil))
  func completePreparedPixelsMatchReference() async throws {
    let directory = try #require(ProcessInfo.processInfo.environment["ORVLET_VISION_REFERENCE_DIR"])
    let root = URL(fileURLWithPath: directory)
    let reference = try #require(JSONSerialization.jsonObject(with: Data(contentsOf:
      root.appendingPathComponent("reference.json"))) as? [String: Any])
    let cases = try #require(reference["records"] as? [[String: Any]])
    try #require(!cases.isEmpty)
    var report: [[String: Any]] = []
    var gemmaBatches: [URL: GemmaBatch] = [:]
    var tiledImages: [URL: [String: TiledImage]] = [:]
    for record in cases {
      let folder = URL(fileURLWithPath: try #require(record["folder"] as? String))
      let file = try #require(record["image"] as? String)
      let png = try Data(contentsOf: root.appendingPathComponent(file))
      let image = try EngineImageInput.base64(png.base64EncodedString(), mediaType: "image/png",
        detail: .auto).prepared.ciImage
      let configURL = ["preprocessor_config.json", "processor_config.json"]
        .map { folder.appendingPathComponent($0) }.first { FileManager.default.fileExists(atPath: $0.path) }
      let data = try Data(contentsOf: #require(configURL))
      let config = try #require(JSONSerialization.jsonObject(with: data) as? [String: Any])
      let processorType = try #require(config["processor_class"] as? String)
      let tokenizer = try await NativeMLXTokenizerLoader().load(from: folder)
      let modelData = try Data(contentsOf: folder.appendingPathComponent("config.json"))
      let modelConfig = try #require(JSONSerialization.jsonObject(with: modelData) as? [String: Any])
      let factoryType = processorType == "PixtralProcessor" && modelConfig["model_type"] as? String == "mistral3"
        ? "Mistral3Processor" : processorType
      let base = try await VLMProcessorTypeRegistry.shared.createModel(
        configuration: data, processorType: factoryType, tokenizer: tokenizer)
      let idefics = processorType == "Idefics3Processor" ? try JSONDecoder().decode(Idefics3Configuration.self,
        from: modelData) : nil
      let pixtral: NativePixtralImageProcessor.Geometry?
      switch modelConfig["model_type"] as? String {
      case "mistral3":
        pixtral = .init(try JSONDecoder().decode(Mistral3VLMConfiguration.self, from: modelData))
      case "pixtral":
        pixtral = .init(try JSONDecoder().decode(PixtralConfiguration.self, from: modelData))
      default: pixtral = nil
      }
      let processor = try await NativeCheckpointImageProcessor.wrap(base, directory: folder,
        tokenizer: tokenizer, idefics: idefics, pixtral: pixtral)
      let prepared = try await processor.prepare(input: UserInput(chat:
        [.user("Describe the image.", images: [.ciImage(image)])]))
      let preparedImage = try #require(prepared.image)
      let frames = try #require(preparedImage.frames)
      try #require(frames.count == 1)
      let frame = frames[0]
      let pixels = preparedImage.pixels.asType(.float32)
      let output = try #require(record["outputs"] as? [String: [String: Any]])
      let expected = try #require(output["pixel_values"])
      let shape = try #require(expected["shape"] as? [Int])
      let raw = try Data(contentsOf: root.appendingPathComponent(try #require(expected["file"] as? String)))
      try #require(raw.count == shape.reduce(1, *) * 4)
      let digest = SHA256.hash(data: raw).map { String(format: "%02x", $0) }.joined()
      try #require(digest == expected["sha256"] as? String)
      let target = MLXArray(raw, shape, type: Float.self)
      let actual: MLXArray
      if processorType == "PixtralProcessor" || processorType == "Mistral3Processor" {
        #expect([frame.h, frame.w] == output["image_sizes"]?["values"] as? [Int])
        let span = try #require(output["image_span"]?["values"] as? [Int])
        let markers = Set(span)
        let ids = prepared.text.tokens.asArray(Int32.self).map(Int.init)
        let first = try #require(ids.firstIndex(where: markers.contains))
        let last = try #require(ids.lastIndex(where: markers.contains))
        #expect(Array(ids[first...last]) == span)
        actual = pixels
      } else if processorType == "Idefics3Processor" {
        let rows = try #require(output["rows"]?["values"] as? [Int])
        let cols = try #require(output["cols"]?["values"] as? [Int])
        #expect(rows == [frame.h])
        #expect(cols == [frame.w])
        #expect(frame.t == frame.h * frame.w + 1)
        let ids = try #require(output["input_ids"]?["values"] as? [Int])
        #expect(prepared.text.tokens.asArray(Int32.self).map(Int.init) == ids)
        if let mask = output["pixel_attention_mask"] {
          let binary = try Data(contentsOf: root.appendingPathComponent(try #require(mask["file"] as? String)))
          let maskDigest = SHA256.hash(data: binary).map { String(format: "%02x", $0) }.joined()
          try #require(maskDigest == mask["sha256"] as? String)
          #expect(binary.count == pixels.dim(0) * pixels.dim(1) * pixels.dim(2))
          #expect(binary.allSatisfy { $0 == 1 })
        }
        tiledImages[folder, default: [:]][file] = TiledImage(processor: processor, input: .ciImage(image),
          pixels: pixels, frame: frame)
        actual = pixels.transposed(0, 3, 1, 2).expandedDimensions(axis: 0)
      } else if processorType == "Gemma4Processor" {
        let nested = config["image_processor"] as? [String: Any] ?? config
        let patch = try #require(nested["patch_size"] as? Int)
        let height = pixels.dim(2), width = pixels.dim(3)
        try #require(height.isMultiple(of: patch) && width.isMultiple(of: patch))
        #expect(frame.h == height && frame.w == width)
        let count = height / patch * (width / patch)
        let positions = try #require(output["image_position_ids"]?["values"] as? [Int])
        let expectedWidth = positions.enumerated().filter { $0.offset.isMultiple(of: 2) }.map(\.element).max()
        let expectedHeight = positions.enumerated().filter { !$0.offset.isMultiple(of: 2) }.map(\.element).max()
        #expect(width / patch == (expectedWidth ?? -1) + 1)
        #expect(height / patch == (expectedHeight ?? -1) + 1)
        let patched = pixels.reshaped([1, 3, height / patch, patch, width / patch, patch])
          .transposed(0, 2, 4, 3, 5, 1).reshaped([1, count, patch * patch * 3])
        try #require(count <= shape[1])
        actual = concatenated([patched, MLXArray.zeros([1, shape[1] - count, shape[2]])], axis: 1)
        gemmaBatches[folder, default: GemmaBatch(processor: processor)].inputs.append(.ciImage(image))
        gemmaBatches[folder, default: GemmaBatch(processor: processor)].pixels.append(pixels)
      } else if processorType == "Gemma4UnifiedProcessor" {
        let expectedPositions = try #require(output["image_position_ids"]?["values"] as? [Int])
        let positions = try #require(preparedImage.positionIds)
        let actualPositions = positions.asArray(Int32.self).map(Int.init)
        #expect(actualPositions == expectedPositions)
        let counts = try #require(output["num_soft_tokens_per_image"]?["values"] as? [Int])
        #expect(counts == [actualPositions.filter { $0 >= 0 }.count / 2])
        gemmaBatches[folder, default: GemmaBatch(processor: processor)].inputs.append(.ciImage(image))
        gemmaBatches[folder, default: GemmaBatch(processor: processor)].pixels.append(pixels)
        actual = pixels
      } else if processorType == "Gemma3Processor" {
        #expect(output["num_crops"]?["values"] as? [Int] == [0])
        #expect(frame.t == 1 && frame.h == pixels.dim(2) && frame.w == pixels.dim(3))
        gemmaBatches[folder, default: GemmaBatch(processor: processor)].inputs.append(.ciImage(image))
        gemmaBatches[folder, default: GemmaBatch(processor: processor)].pixels.append(pixels)
        actual = pixels
      } else {
        #expect([frame.t, frame.h, frame.w] == output["image_grid_thw"]?["values"] as? [Int])
        actual = pixels
      }
      try #require(actual.shape == target.shape)
      let error = max(abs(actual - target)).item(Float.self)
      let meanError = mean(abs(actual - target)).item(Float.self)
      report.append(["folder":folder.lastPathComponent,"image":file,"processorType":processorType,
        "nativeShape":pixels.shape,"canonicalShape":actual.shape,"referenceShape":target.shape,
        "maximumAbsoluteError":error,"meanAbsoluteError":meanError])
      #expect(error == 0, "\(folder.lastPathComponent) \(file): maximum pixel error \(error)")
    }
    let result = try JSONSerialization.data(withJSONObject: report, options: [.prettyPrinted, .sortedKeys])
    try result.write(to: root.appendingPathComponent("native-comparison.json"))
    print("ROW2431_PIXELS " + String(decoding: result, as: UTF8.self))

    for batch in reference["tiledBatches"] as? [[String: Any]] ?? [] {
      let path = try #require(batch["folder"] as? String)
      let fixtures = try #require(tiledImages[URL(fileURLWithPath: path)])
      let files = try #require(batch["images"] as? [String])
      let tiled = try files.map { try #require(fixtures[$0]) }
      let processor = try #require(tiled.first?.processor)
      let prepared = try await processor.prepare(input: UserInput(chat:
        [.user("Compare the images.", images: tiled.map(\.input))]))
      let image = try #require(prepared.image)
      let ids = try #require(batch["inputIds"] as? [Int])
      #expect(prepared.text.tokens.asArray(Int32.self).map(Int.init) == ids)
      #expect(image.frames?.map { [$0.t, $0.h, $0.w] } == tiled.map { [$0.frame.t, $0.frame.h, $0.frame.w] })
      let expected = concatenated(tiled.map(\.pixels))
      try #require(image.pixels.shape == expected.shape)
      #expect(max(abs(image.pixels - expected)).item(Float.self) == 0)
    }

    for fixture in gemmaBatches.values where fixture.inputs.count > 1 {
      let batch = try await fixture.processor.prepare(input: UserInput(chat:
        [.user("Describe these images.", images: fixture.inputs)]))
      let batchPixels = try #require(batch.image?.pixels)
      if fixture.pixels.first?.ndim == 3 {
        let expected = concatenated(fixture.pixels, axis: 0)
        try #require(batchPixels.shape == expected.shape)
        #expect(max(abs(batchPixels - expected)).item(Float.self) == 0)
        continue
      }
      let maxHeight = try #require(fixture.pixels.map { $0.dim(2) }.max())
      let maxWidth = try #require(fixture.pixels.map { $0.dim(3) }.max())
      try #require(batchPixels.shape == [fixture.pixels.count, 3, maxHeight, maxWidth])
      for (index, image) in fixture.pixels.enumerated() {
        let padded = MLX.padded(image, widths: [
          0, 0, .init((0, maxHeight - image.dim(2))), .init((0, maxWidth - image.dim(3))),
        ])
        #expect(max(abs(batchPixels[index] - padded[0])).item(Float.self) == 0)
      }
    }
  }
}
