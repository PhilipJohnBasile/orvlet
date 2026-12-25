// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Image processors & registration for DeepSeek-OCR (`deepseekocr`) and
// DeepSeek-VL2 (`deepseek_vl_v2`).

import CoreGraphics
import CoreImage
import Foundation
import MLX
import MLXLMCommon
import MLXVLM

// MARK: - Message Generator & Image Normalization Helpers

/// Formats multimodal chat turns as plain strings containing `<image>` placeholders
/// expected by DeepSeek-OCR and DeepSeek-VL2 Jinja templates.
struct NativeDeepSeekVisionMessageGenerator: MessageGenerator {
  let imageToken: String
  /// When non-nil, emits this plain non-special sentinel exclusively for attached `message.images`
  /// slots (replacing up to `message.images.count` explicit `imageToken` occurrences in messages
  /// that carry images and prepending any remaining slots), leaving unattached user-typed
  /// `<image>` strings subject to `ControlTokenGuard`.
  let slotSentinel: String?

  init(imageToken: String = "<image>", slotSentinel: String? = nil) {
    self.imageToken = imageToken
    self.slotSentinel = slotSentinel
  }

  func generate(message: Chat.Message) -> MLXLMCommon.Message {
    if let slotSentinel {
      guard !message.images.isEmpty else {
        return [
          "role": message.role.rawValue,
          "content": message.content,
        ]
      }
      var content = message.content
      var replaced = 0
      while replaced < message.images.count, let range = content.range(of: imageToken) {
        let needsLeadSpace: Bool = {
          guard range.lowerBound > content.startIndex else { return false }
          let prev = content[content.index(before: range.lowerBound)]
          return prev.isLetter || prev.isNumber
        }()
        let needsTrailSpace: Bool = {
          guard range.upperBound < content.endIndex else { return false }
          let next = content[range.upperBound]
          return next.isLetter || next.isNumber
        }()
        let token = (needsLeadSpace ? " " : "") + slotSentinel + (needsTrailSpace ? " " : "")
        content.replaceSubrange(range, with: token)
        replaced += 1
      }
      let missingCount = max(0, message.images.count - replaced)
      let prefix = missingCount > 0
        ? Array(repeating: slotSentinel, count: missingCount).joined(separator: "\n") + "\n"
        : ""
      return [
        "role": message.role.rawValue,
        "content": prefix + content,
      ]
    }
    let existingPlaceholders = message.content.components(separatedBy: imageToken).count - 1
    let missingCount = max(0, message.images.count - existingPlaceholders)
    let prefix = missingCount > 0 ? Array(repeating: imageToken, count: missingCount).joined(separator: "\n") + "\n" : ""
    return [
      "role": message.role.rawValue,
      "content": prefix + message.content,
    ]
  }
}

private enum NativeDeepSeekImageHelper {
  static func srgbColorSpace() -> CGColorSpace {
    CGColorSpace(name: CGColorSpace.sRGB)!
  }

  static func padAndResizeToSRGB(
    _ image: CIImage,
    targetWidth: Int,
    targetHeight: Int,
    padMean: [Float]
  ) -> CIImage {
    let extent = image.extent
    let srcW = max(1.0, extent.width)
    let srcH = max(1.0, extent.height)
    let scale = min(Double(targetWidth) / srcW, Double(targetHeight) / srcH)
    let scaledW = max(1.0, (srcW * scale).rounded())
    let scaledH = max(1.0, (srcH * scale).rounded())
    let originCorrected = image.transformed(by: CGAffineTransform(translationX: -extent.origin.x, y: -extent.origin.y))
    let resized = originCorrected.resampled(to: CGSize(width: scaledW, height: scaledH), method: .bicubic)

    let offsetX = ((Double(targetWidth) - scaledW) * 0.5).rounded(.down)
    let offsetY = ((Double(targetHeight) - scaledH) * 0.5).rounded(.down)
    let placed = resized.transformed(by: CGAffineTransform(translationX: offsetX, y: offsetY))

    let r = CGFloat(padMean.indices.contains(0) ? padMean[0] : 0.5)
    let g = CGFloat(padMean.indices.contains(1) ? padMean[1] : 0.5)
    let b = CGFloat(padMean.indices.contains(2) ? padMean[2] : 0.5)
    let canvasRect = CGRect(x: 0, y: 0, width: targetWidth, height: targetHeight)
    let background = CIImage(color: CIColor(red: r, green: g, blue: b, alpha: 1.0, colorSpace: srgbColorSpace())!)
      .cropped(to: canvasRect)
    return placed.composited(over: background).cropped(to: canvasRect)
  }

  /// Renders `[1, H, W, 3]` normalized Float32 HWC tensor directly in sRGB (single tone-curve
  /// conversion via `CGColorSpace.sRGB`), clamping bicubic ringing to `[0, 1]` before MLX channel
  /// normalization `(x - mean) / std`.
  static func toNormalizedHWC(_ image: CIImage, width: Int, height: Int, mean: [Float], std: [Float]) throws -> MLXArray {
    let cropped = image.cropped(to: CGRect(x: 0, y: 0, width: width, height: height))
    let nchw = clip(cropped.asMLXArray(colorSpace: srgbColorSpace()), min: 0.0, max: 1.0)
    let hwc = nchw.transposed(0, 2, 3, 1)
    let meanArr = MLXArray([
      mean.indices.contains(0) ? mean[0] : 0.5,
      mean.indices.contains(1) ? mean[1] : 0.5,
      mean.indices.contains(2) ? mean[2] : 0.5,
    ], [1, 1, 1, 3])
    let stdArr = MLXArray([
      std.indices.contains(0) ? std[0] : 0.5,
      std.indices.contains(1) ? std[1] : 0.5,
      std.indices.contains(2) ? std[2] : 0.5,
    ], [1, 1, 1, 3])
    return (hwc - meanArr) / stdArr
  }

  /// Ensures checkpoints whose chat template omits BOS (such as `DeepSeek-OCR-4bit/chat_template.jinja`)
  /// still begin with the tokenizer's declared `bosToken` id at position 0.
  static func ensureLeadingBOS(_ tokens: inout [Int], tokenizer: any Tokenizer) {
    guard let bosId = tokenizer.bosToken.flatMap({ tokenizer.convertTokenToId($0) }),
      tokens.first != bosId
    else { return }
    tokens.insert(bosId, at: 0)
  }

  /// Resolves the canonical `imageTokenId` (preferring `convertTokenToId` for special added tokens
  /// such as DeepSeek-OCR's `<image>` = 128815) and the placeholder token subsequence that actually
  /// appears inside `promptTokens` after `applyChatTemplate`.
  static func resolveImagePlaceholder(
    in promptTokens: [Int],
    imageToken: String,
    expectedCount: Int,
    tokenizer: any Tokenizer
  ) -> (placeholderTokens: [Int], imageTokenId: Int)? {
    let specialId = tokenizer.convertTokenToId(imageToken)
    let encodedPlain = tokenizer.encode(text: imageToken, addSpecialTokens: false)
    let encodedSpecialRaw = tokenizer.encode(text: imageToken, addSpecialTokens: true)
    let bosId = tokenizer.bosToken.flatMap { tokenizer.convertTokenToId($0) }
    let eosId = tokenizer.eosToken.flatMap { tokenizer.convertTokenToId($0) }
    var encodedSpecial = encodedSpecialRaw
    if let bosId, encodedSpecial.first == bosId, encodedSpecial.count > 1 {
      encodedSpecial.removeFirst()
    }
    if let eosId, encodedSpecial.last == eosId, encodedSpecial.count > 1 {
      encodedSpecial.removeLast()
    }
    let newlinePrefix = tokenizer.encode(text: "\n", addSpecialTokens: false)
    let encodedAfterNewlineRaw = tokenizer.encode(text: "\n" + imageToken, addSpecialTokens: false)
    let encodedAfterNewline: [Int]
    if !newlinePrefix.isEmpty, encodedAfterNewlineRaw.starts(with: newlinePrefix),
      encodedAfterNewlineRaw.count > newlinePrefix.count
    {
      encodedAfterNewline = Array(encodedAfterNewlineRaw.dropFirst(newlinePrefix.count))
    } else {
      encodedAfterNewline = []
    }
    let encodedWithLeadingSpace = tokenizer.encode(text: " " + imageToken, addSpecialTokens: false)
    let encodedWithSpaces = tokenizer.encode(text: " " + imageToken + " ", addSpecialTokens: false)

    guard let canonicalId = specialId ?? encodedPlain.last ?? encodedSpecial.last else {
      return nil
    }

    var candidates: [[Int]] = []
    if let specialId { candidates.append([specialId]) }
    if !encodedPlain.isEmpty { candidates.append(encodedPlain) }
    if !encodedSpecial.isEmpty { candidates.append(encodedSpecial) }
    if !encodedAfterNewline.isEmpty { candidates.append(encodedAfterNewline) }
    if !encodedWithLeadingSpace.isEmpty { candidates.append(encodedWithLeadingSpace) }
    if !encodedWithSpaces.isEmpty { candidates.append(encodedWithSpaces) }

    var seen = Set<[Int]>()
    var uniqueCandidates: [[Int]] = []
    for candidate in candidates where !candidate.isEmpty && seen.insert(candidate).inserted {
      uniqueCandidates.append(candidate)
    }

    for candidate in uniqueCandidates {
      if promptTokens.ranges(of: candidate).count == expectedCount {
        return (candidate, canonicalId)
      }
    }
    return (uniqueCandidates.first ?? [canonicalId], canonicalId)
  }

  /// Renders the chat prompt and resolves exact placeholder token spans for `cleanInput.images`.
  /// When `ControlTokenGuard` neutralizes literal `<image>` special tokens inside user content
  /// strings (causing `< expectedCount` matches), retries with a per-call plain ASCII non-special
  /// sentinel emitted exclusively for attached `message.images` so prompt-injection protection on
  /// unattached user text stays intact while real attached images expand cleanly to `imageTokenId`.
  static func renderPromptAndResolvePlaceholders(
    cleanInput: UserInput,
    imageToken: String,
    tokenizer: any Tokenizer,
    modelLabel: String
  ) throws -> (promptTokens: [Int], placeholderTokens: [Int], imageTokenId: Int) {
    let messages = NativeDeepSeekVisionMessageGenerator(imageToken: imageToken).generate(from: cleanInput)
    let promptTokens = try tokenizer.applyChatTemplate(
      messages: messages, tools: cleanInput.tools, additionalContext: cleanInput.additionalContext)
    guard !cleanInput.images.isEmpty else {
      return (promptTokens, [], 0)
    }
    guard let resolved = resolveImagePlaceholder(
      in: promptTokens,
      imageToken: imageToken,
      expectedCount: cleanInput.images.count,
      tokenizer: tokenizer)
    else {
      throw VLMError.processing("\(modelLabel) tokenizer could not encode \(imageToken).")
    }
    if promptTokens.ranges(of: resolved.placeholderTokens).count == cleanInput.images.count {
      return (promptTokens, resolved.placeholderTokens, resolved.imageTokenId)
    }

    let sentinel = "ORVLETIMGSLOT\(UUID().uuidString.replacingOccurrences(of: "-", with: ""))"
    let sentinelMessages = NativeDeepSeekVisionMessageGenerator(
      imageToken: imageToken, slotSentinel: sentinel
    ).generate(from: cleanInput)
    let sentinelPromptTokens = try tokenizer.applyChatTemplate(
      messages: sentinelMessages, tools: cleanInput.tools, additionalContext: cleanInput.additionalContext)
    if let resolvedSentinel = resolveImagePlaceholder(
      in: sentinelPromptTokens,
      imageToken: sentinel,
      expectedCount: cleanInput.images.count,
      tokenizer: tokenizer),
      sentinelPromptTokens.ranges(of: resolvedSentinel.placeholderTokens).count == cleanInput.images.count
    {
      return (sentinelPromptTokens, resolvedSentinel.placeholderTokens, resolved.imageTokenId)
    }
    return (promptTokens, resolved.placeholderTokens, resolved.imageTokenId)
  }

  static func expandImagePlaceholders(
    in promptTokens: [Int],
    placeholderTokens: [Int],
    expandedCounts: [Int],
    imageTokenId: Int
  ) throws -> [Int] {
    let ranges = promptTokens.ranges(of: placeholderTokens)
    guard ranges.count == expandedCounts.count else {
      throw VLMError.processing(
        "Image placeholder count (\(ranges.count)) does not match image count (\(expandedCounts.count)).")
    }
    var result = [Int]()
    var cursor = promptTokens.startIndex
    for (range, count) in zip(ranges, expandedCounts) {
      result.append(contentsOf: promptTokens[cursor..<range.lowerBound])
      result.append(contentsOf: repeatElement(imageTokenId, count: count))
      cursor = range.upperBound
    }
    if cursor < promptTokens.endIndex {
      result.append(contentsOf: promptTokens[cursor...])
    }
    return result
  }

  static func stackTileGroups(_ groups: [[MLXArray]]) -> MLXArray? {
    guard let maxTiles = groups.map(\.count).max(), maxTiles > 0 else { return nil }
    let sample = groups.first(where: { !$0.isEmpty })![0]
    let (h, w, c) = (sample.dim(1), sample.dim(2), sample.dim(3))
    let paddedImages: [MLXArray] = groups.map { tiles in
      let base = tiles.isEmpty ? zeros([1, h, w, c], dtype: sample.dtype) : concatenated(tiles, axis: 0)
      let current = tiles.count
      if current < maxTiles {
        let zerosTail = zeros([maxTiles - current, h, w, c], dtype: sample.dtype)
        return concatenated(tiles.isEmpty ? [zerosTail] : [base, zerosTail], axis: 0)
      }
      return base
    }
    return stacked(paddedImages, axis: 0)  // [N_images, maxTiles, H, W, 3]
  }
}

// MARK: - DeepSeek-OCR Processor Configuration & Pipeline

struct NativeDeepSeekOCRProcessorConfiguration: Codable, Sendable {
  let candidateResolutions: [[Int]]
  let patchSize: Int
  let downsampleRatio: Int
  let imageMean: [Float]
  let imageStd: [Float]
  let imageToken: String
  let explicitLocalSize: Int?
  let explicitCropping: Bool?

  var baseSize: Int { candidateResolutions.first?.first ?? 1024 }
  var localSize: Int { explicitLocalSize ?? (baseSize < 640 ? baseSize : 640) }
  var cropping: Bool { explicitCropping ?? true }

  enum CodingKeys: String, CodingKey {
    case candidateResolutions = "candidate_resolutions"
    case patchSize = "patch_size"
    case downsampleRatio = "downsample_ratio"
    case imageMean = "image_mean"
    case imageStd = "image_std"
    case imageToken = "image_token"
    case explicitLocalSize = "image_size"
    case explicitCropping = "cropping"
  }

  init(from decoder: Decoder) throws {
    let c = try decoder.container(keyedBy: CodingKeys.self)
    candidateResolutions = try c.decodeIfPresent([[Int]].self, forKey: .candidateResolutions) ?? [[1024, 1024]]
    patchSize = try c.decodeIfPresent(Int.self, forKey: .patchSize) ?? 16
    downsampleRatio = try c.decodeIfPresent(Int.self, forKey: .downsampleRatio) ?? 4
    imageMean = try c.decodeIfPresent([Float].self, forKey: .imageMean) ?? [0.5, 0.5, 0.5]
    imageStd = try c.decodeIfPresent([Float].self, forKey: .imageStd) ?? [0.5, 0.5, 0.5]
    imageToken = try c.decodeIfPresent(String.self, forKey: .imageToken) ?? "<image>"
    explicitLocalSize = try c.decodeIfPresent(Int.self, forKey: .explicitLocalSize)
    explicitCropping = try c.decodeIfPresent(Bool.self, forKey: .explicitCropping)
    guard baseSize > 0, patchSize > 0, downsampleRatio > 0 else {
      throw CoreFailure(code: "invalid_input", message: "DeepSeek-OCR processor geometry must be positive.")
    }
  }
}

struct NativeDeepSeekOCRProcessor: UserInputProcessor {
  static let processorType = "DeepseekOCRProcessor"
  let config: NativeDeepSeekOCRProcessorConfiguration
  let tokenizer: any Tokenizer

  init(_ config: NativeDeepSeekOCRProcessorConfiguration, tokenizer: any Tokenizer) {
    self.config = config
    self.tokenizer = tokenizer
  }

  static func closestAspectRatio(
    aspectRatio: Double, ratios: [(Int, Int)], width: Int, height: Int, tileSize: Int
  ) -> (Int, Int) {
    var bestDiff = Double.infinity
    var best = (1, 1)
    let area = Double(width * height)
    for ratio in ratios {
      let targetAspect = Double(ratio.0) / Double(ratio.1)
      let diff = abs(aspectRatio - targetAspect)
      if diff < bestDiff {
        bestDiff = diff
        best = ratio
      } else if diff == bestDiff && area > 0.5 * Double(tileSize * tileSize * ratio.0 * ratio.1) {
        best = ratio
      }
    }
    return best
  }

  static func dynamicCropGrid(
    width: Int, height: Int, tileSize: Int, minNum: Int = 2, maxNum: Int = 9
  ) -> (Int, Int) {
    var ratioSet = Set<Int>()
    var ratios = [(Int, Int)]()
    for n in minNum...maxNum {
      for i in 1...n {
        for j in 1...n where i * j <= maxNum && i * j >= minNum {
          let key = i * 1000 + j
          if ratioSet.insert(key).inserted { ratios.append((i, j)) }
        }
      }
    }
    ratios.sort { ($0.0 * $0.1) < ($1.0 * $1.1) }
    let aspect = Double(width) / Double(max(1, height))
    return closestAspectRatio(aspectRatio: aspect, ratios: ratios, width: width, height: height, tileSize: tileSize)
  }

  func prepare(input: UserInput) async throws -> LMInput {
    guard input.videos.isEmpty else {
      throw VLMError.processing("DeepSeek-OCR does not support video inputs.")
    }
    let cleanInput = NativeCheckpointImageProcessor.screeningImageLabels(input, tokenizer: tokenizer)
    let rendered = try NativeDeepSeekImageHelper.renderPromptAndResolvePlaceholders(
      cleanInput: cleanInput,
      imageToken: config.imageToken,
      tokenizer: tokenizer,
      modelLabel: "DeepSeek-OCR")
    var promptTokens = rendered.promptTokens
    NativeDeepSeekImageHelper.ensureLeadingBOS(&promptTokens, tokenizer: tokenizer)

    if cleanInput.images.isEmpty {
      return LMInput(tokens: MLXArray(promptTokens))
    }

    let tokenPieces = rendered.placeholderTokens
    let imageTokenId = rendered.imageTokenId

    let baseSize = config.baseSize
    let localSize = config.localSize
    let queriesBase = Int(ceil(Double(baseSize / config.patchSize) / Double(config.downsampleRatio)))
    let queriesLocal = Int(ceil(Double(localSize / config.patchSize) / Double(config.downsampleRatio)))

    var globalViews = [MLXArray]()
    var localGroups = [[MLXArray]]()
    var frames = [THW]()
    var expandedTokenCounts = [Int]()

    for imageInput in cleanInput.images {
      let rawCI = MediaProcessing.apply(try imageInput.asCIImage(), processing: cleanInput.processing)
      let srcW = max(1, Int(rawCI.extent.width.rounded()))
      let srcH = max(1, Int(rawCI.extent.height.rounded()))

      let paddedGlobal = NativeDeepSeekImageHelper.padAndResizeToSRGB(
        rawCI, targetWidth: baseSize, targetHeight: baseSize, padMean: config.imageMean)
      globalViews.append(try NativeDeepSeekImageHelper.toNormalizedHWC(
        paddedGlobal, width: baseSize, height: baseSize, mean: config.imageMean, std: config.imageStd))

      var cropW = 1
      var cropH = 1
      var tileTensors = [MLXArray]()
      if config.cropping && (srcW > localSize || srcH > localSize) {
        (cropW, cropH) = Self.dynamicCropGrid(width: srcW, height: srcH, tileSize: localSize)
        let targetW = cropW * localSize
        let targetH = cropH * localSize
        let originCorrected = rawCI.transformed(
          by: CGAffineTransform(translationX: -rawCI.extent.origin.x, y: -rawCI.extent.origin.y))
        let stretched = originCorrected.resampled(to: CGSize(width: targetW, height: targetH), method: .bicubic)
        for row in 0..<cropH {
          for col in 0..<cropW {
            // CoreImage uses bottom-left origin; flip row indexing so tile 0 is top-left matches PIL.crop.
            let ciY = Double((cropH - 1 - row) * localSize)
            let rect = CGRect(x: Double(col * localSize), y: ciY, width: Double(localSize), height: Double(localSize))
            let tile = stretched.cropped(to: rect)
              .transformed(by: CGAffineTransform(translationX: -rect.origin.x, y: -rect.origin.y))
            tileTensors.append(try NativeDeepSeekImageHelper.toNormalizedHWC(
              tile, width: localSize, height: localSize, mean: config.imageMean, std: config.imageStd))
          }
        }
      }

      let hasCrops = cropW > 1 || cropH > 1
      let globalTokens = queriesBase * (queriesBase + 1) + 1
      let localTokens = hasCrops ? (queriesLocal * cropH) * (queriesLocal * cropW + 1) : 0
      expandedTokenCounts.append(globalTokens + localTokens)
      frames.append(THW(hasCrops ? (cropW * cropH) : 0, cropH, cropW))
      localGroups.append(tileTensors)
    }

    promptTokens = try NativeDeepSeekImageHelper.expandImagePlaceholders(
      in: promptTokens,
      placeholderTokens: tokenPieces,
      expandedCounts: expandedTokenCounts,
      imageTokenId: imageTokenId)

    let tokenArray = MLXArray(promptTokens).expandedDimensions(axis: 0)
    let mask = ones(like: tokenArray).asType(.int8)
    let pixels = concatenated(globalViews, axis: 0)
    let localStorage = NativeDeepSeekImageHelper.stackTileGroups(localGroups)
    return LMInput(
      text: .init(tokens: tokenArray, mask: mask),
      image: .init(pixels: pixels, positionIds: localStorage, frames: frames))
  }
}

// MARK: - DeepSeek-VL2 Processor Configuration & Pipeline

struct NativeDeepSeekVLV2ProcessorConfiguration: Codable, Sendable {
  let candidateResolutions: [[Int]]
  let patchSize: Int
  let downsampleRatio: Int
  let imageMean: [Float]
  let imageStd: [Float]
  let imageToken: String
  let tileTag: String
  let explicitCropping: Bool?

  var baseSize: Int { candidateResolutions.first?.first ?? 384 }
  var cropping: Bool { explicitCropping ?? true }

  enum CodingKeys: String, CodingKey {
    case candidateResolutions = "candidate_resolutions"
    case patchSize = "patch_size"
    case downsampleRatio = "downsample_ratio"
    case imageMean = "image_mean"
    case imageStd = "image_std"
    case imageToken = "image_token"
    case tileTag = "tile_tag"
    case explicitCropping = "cropping"
  }

  init(from decoder: Decoder) throws {
    let c = try decoder.container(keyedBy: CodingKeys.self)
    candidateResolutions = try c.decodeIfPresent([[Int]].self, forKey: .candidateResolutions) ?? [[384, 384]]
    patchSize = try c.decodeIfPresent(Int.self, forKey: .patchSize) ?? 16
    downsampleRatio = try c.decodeIfPresent(Int.self, forKey: .downsampleRatio) ?? 2
    imageMean = try c.decodeIfPresent([Float].self, forKey: .imageMean) ?? [0.5, 0.5, 0.5]
    imageStd = try c.decodeIfPresent([Float].self, forKey: .imageStd) ?? [0.5, 0.5, 0.5]
    imageToken = try c.decodeIfPresent(String.self, forKey: .imageToken) ?? "<image>"
    tileTag = try c.decodeIfPresent(String.self, forKey: .tileTag) ?? "2D"
    explicitCropping = try c.decodeIfPresent(Bool.self, forKey: .explicitCropping)
    guard baseSize > 0, patchSize > 0, downsampleRatio > 0 else {
      throw CoreFailure(code: "invalid_input", message: "DeepSeek-VL2 processor geometry must be positive.")
    }
  }
}

struct NativeDeepSeekVLV2Processor: UserInputProcessor {
  static let processorType = "DeepseekVLV2Processor"
  let config: NativeDeepSeekVLV2ProcessorConfiguration
  let tokenizer: any Tokenizer

  init(_ config: NativeDeepSeekVLV2ProcessorConfiguration, tokenizer: any Tokenizer) {
    self.config = config
    self.tokenizer = tokenizer
  }

  static func selectBestResolution(
    imageSize: (Int, Int), candidates: [(Int, Int)]
  ) -> (Int, Int) {
    let origW = Double(max(1, imageSize.0))
    let origH = Double(max(1, imageSize.1))
    var bestFit = candidates.first ?? (384, 384)
    var maxEffective = -1.0
    var minWasted = Double.infinity

    for (w, h) in candidates {
      let scale = min(Double(w) / origW, Double(h) / origH)
      let downW = Double(Int(origW * scale))
      let downH = Double(Int(origH * scale))
      let effective = min(downW * downH, origW * origH)
      let wasted = Double(w * h) - effective
      if effective > maxEffective || (effective == maxEffective && wasted < minWasted) {
        maxEffective = effective
        minWasted = wasted
        bestFit = (w, h)
      }
    }
    return bestFit
  }

  func prepare(input: UserInput) async throws -> LMInput {
    guard input.videos.isEmpty else {
      throw VLMError.processing("DeepSeek-VL2 does not support video inputs.")
    }
    let cleanInput = NativeCheckpointImageProcessor.screeningImageLabels(input, tokenizer: tokenizer)
    let rendered = try NativeDeepSeekImageHelper.renderPromptAndResolvePlaceholders(
      cleanInput: cleanInput,
      imageToken: config.imageToken,
      tokenizer: tokenizer,
      modelLabel: "DeepSeek-VL2")
    var promptTokens = rendered.promptTokens
    NativeDeepSeekImageHelper.ensureLeadingBOS(&promptTokens, tokenizer: tokenizer)

    if cleanInput.images.isEmpty {
      return LMInput(tokens: MLXArray(promptTokens))
    }

    let tokenPieces = rendered.placeholderTokens
    let imageTokenId = rendered.imageTokenId

    let tileSize = config.baseSize
    let candidates = config.candidateResolutions.compactMap { $0.count == 2 ? ($0[0], $0[1]) : nil }
    let q = Int(ceil(Double(tileSize / config.patchSize) / Double(config.downsampleRatio)))

    var globalViews = [MLXArray]()
    var localGroups = [[MLXArray]]()
    var frames = [THW]()
    var expandedCounts = [Int]()

    let useCropping = config.cropping && cleanInput.images.count <= 2
    for imageInput in cleanInput.images {
      let rawCI = MediaProcessing.apply(try imageInput.asCIImage(), processing: cleanInput.processing)
      let srcW = max(1, Int(rawCI.extent.width.rounded()))
      let srcH = max(1, Int(rawCI.extent.height.rounded()))

      let paddedGlobal = NativeDeepSeekImageHelper.padAndResizeToSRGB(
        rawCI, targetWidth: tileSize, targetHeight: tileSize, padMean: config.imageMean)
      globalViews.append(try NativeDeepSeekImageHelper.toNormalizedHWC(
        paddedGlobal, width: tileSize, height: tileSize, mean: config.imageMean, std: config.imageStd))

      let (bestW, bestH) = useCropping
        ? Self.selectBestResolution(imageSize: (srcW, srcH), candidates: candidates)
        : (tileSize, tileSize)
      let localPadded = NativeDeepSeekImageHelper.padAndResizeToSRGB(
        rawCI, targetWidth: bestW, targetHeight: bestH, padMean: config.imageMean)

      let wTiles = max(1, bestW / tileSize)
      let hTiles = max(1, bestH / tileSize)
      var tiles = [MLXArray]()
      for row in 0..<hTiles {
        for col in 0..<wTiles {
          let ciY = Double((hTiles - 1 - row) * tileSize)
          let rect = CGRect(x: Double(col * tileSize), y: ciY, width: Double(tileSize), height: Double(tileSize))
          let cropped = localPadded.cropped(to: rect)
            .transformed(by: CGAffineTransform(translationX: -rect.origin.x, y: -rect.origin.y))
          tiles.append(try NativeDeepSeekImageHelper.toNormalizedHWC(
            cropped, width: tileSize, height: tileSize, mean: config.imageMean, std: config.imageStd))
        }
      }

      if config.tileTag == "2D" {
        expandedCounts.append(q * (q + 1) + 1 + (hTiles * q) * (wTiles * q + 1))
      } else {
        expandedCounts.append(1 + q * q + (wTiles * hTiles) * (1 + q * q))
      }
      frames.append(THW(wTiles * hTiles, hTiles, wTiles))
      localGroups.append(tiles)
    }

    promptTokens = try NativeDeepSeekImageHelper.expandImagePlaceholders(
      in: promptTokens,
      placeholderTokens: tokenPieces,
      expandedCounts: expandedCounts,
      imageTokenId: imageTokenId)

    let tokenArray = MLXArray(promptTokens).expandedDimensions(axis: 0)
    let mask = ones(like: tokenArray).asType(.int8)
    let pixels = concatenated(globalViews, axis: 0)
    let localStorage = NativeDeepSeekImageHelper.stackTileGroups(localGroups)
    return LMInput(
      text: .init(tokens: tokenArray, mask: mask),
      image: .init(pixels: pixels, positionIds: localStorage, frames: frames))
  }
}

// MARK: - Registration & Processor Disambiguation

struct NativeDeepSeekVisionProcessorResolver: VLMProcessorLoadingResolver {
  func fallbackProcessorConfiguration(for context: VLMProcessorLoadingContext) throws -> VLMProcessorConfiguration? {
    guard ["deepseekocr", "deepseek_vl_v2"].contains(context.modelType) else { return nil }
    let root = (try? JSONSerialization.jsonObject(with: context.configurationData) as? [String: Any]) ?? [:]
    let proj = root["projector_config"] as? [String: Any] ?? [:]
    let vision = root["vision_config"] as? [String: Any] ?? [:]
    if context.modelType == "deepseekocr" {
      let baseSize = (vision["image_size"] as? Int) ?? 1024
      let payload: [String: Any] = [
        "candidate_resolutions": (root["candidate_resolutions"] as? [[Int]]) ?? [[baseSize, baseSize]],
        "patch_size": 16,
        "downsample_ratio": 4,
        "image_mean": [0.5, 0.5, 0.5],
        "image_std": [0.5, 0.5, 0.5],
        "image_token": "<image>",
      ]
      return VLMProcessorConfiguration(
        data: try JSONSerialization.data(withJSONObject: payload),
        processorType: NativeDeepSeekOCRProcessor.processorType)
    }
    let imgSize = (vision["image_size"] as? Int) ?? 384
    let payload: [String: Any] = [
      "candidate_resolutions": (root["candidate_resolutions"] as? [[Int]]) ?? [[imgSize, imgSize]],
      "patch_size": (vision["patch_size"] as? Int) ?? 16,
      "downsample_ratio": (proj["downsample_ratio"] as? Int) ?? 2,
      "image_mean": [0.5, 0.5, 0.5],
      "image_std": [0.5, 0.5, 0.5],
      "image_token": "<image>",
      "tile_tag": (root["tile_tag"] as? String) ?? "2D",
    ]
    return VLMProcessorConfiguration(
      data: try JSONSerialization.data(withJSONObject: payload),
      processorType: NativeDeepSeekVLV2Processor.processorType)
  }

  func processorType(
    for context: VLMProcessorLoadingContext, declaredProcessorType: String?
  ) throws -> String? {
    // `mlx-community/DeepSeek-OCR-4bit/processor_config.json` sets `"processor_class": "DeepseekVLV2Processor"`,
    // so route by `model_type` to ensure `deepseekocr` constructs `DeepseekOCRProcessor`.
    switch context.modelType {
    case "deepseekocr": return NativeDeepSeekOCRProcessor.processorType
    case "deepseek_vl_v2": return NativeDeepSeekVLV2Processor.processorType
    default: return nil
    }
  }
}

enum NativeDeepSeekVisionArchitectureRegistration {
  private static let registration = Task {
    if await !VLMTypeRegistry.shared.contains("deepseekocr") {
      await VLMTypeRegistry.shared.registerModelType("deepseekocr") { data in
        NativeDeepSeekOCRModel(try JSONDecoder.json5().decode(NativeDeepSeekOCRModelConfiguration.self, from: data))
      }
    }
    if await !VLMTypeRegistry.shared.contains("deepseek_vl_v2") {
      await VLMTypeRegistry.shared.registerModelType("deepseek_vl_v2") { data in
        NativeDeepSeekVLV2Model(try JSONDecoder.json5().decode(NativeDeepSeekVLV2ModelConfiguration.self, from: data))
      }
    }
    await VLMProcessorTypeRegistry.shared.registerProcessorType(NativeDeepSeekOCRProcessor.processorType) {
      data, tokenizer in
      NativeDeepSeekOCRProcessor(
        try JSONDecoder().decode(NativeDeepSeekOCRProcessorConfiguration.self, from: data), tokenizer: tokenizer)
    }
    await VLMProcessorTypeRegistry.shared.registerProcessorType(NativeDeepSeekVLV2Processor.processorType) {
      data, tokenizer in
      NativeDeepSeekVLV2Processor(
        try JSONDecoder().decode(NativeDeepSeekVLV2ProcessorConfiguration.self, from: data), tokenizer: tokenizer)
    }
    VLMProcessorLoadingRegistry.shared.register(NativeDeepSeekVisionProcessorResolver())
  }

  static func register() async { await registration.value }
}
