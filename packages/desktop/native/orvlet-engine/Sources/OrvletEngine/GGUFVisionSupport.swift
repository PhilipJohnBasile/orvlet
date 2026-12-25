// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Accelerate
import CLabGGUF
import CoreGraphics
import Foundation

/// Packed 8-bit RGB24 image buffer (`width * height * 3` bytes, RGBRGBRGB…) ready for `mtmd_bitmap_init`.
struct GGUFVisionImage: Sendable, Equatable {
  let rgb: Data
  let width: UInt32
  let height: UInt32
}

/// GGUF chat vision helpers: sibling `mmproj*.gguf` discovery, `EngineImageInput`-validated RGB24
/// decoding, tool-result image hoisting, and ordered media-marker injection for llama.cpp `mtmd`.
enum GGUFVisionSupport {
  /// Refusal message required when a text-only GGUF model receives image input (specs/orvlet-engine-vision.md).
  static let unsupportedMessage = "This model does not support images."

  static func unsupportedFailure() -> CoreFailure {
    CoreFailure(code: "unavailable_capability", message: unsupportedMessage)
  }

  /// llama.cpp `mtmd`'s default media marker (`<__media__>`).
  static var defaultMarker: String {
    guard let marker = lab_gguf_model_vision_marker(nil) else { return "<__media__>" }
    let value = String(cString: marker)
    return value.isEmpty ? "<__media__>" : value
  }

  // MARK: - Sibling mmproj discovery

  /// Returns true when `url` is a standalone GGUF multimodal projector (`mmproj*.gguf`), which must
  /// never be treated as a standalone chat model.
  static func isProjectorFile(_ url: URL) -> Bool {
    let name = url.lastPathComponent.lowercased()
    return name.hasPrefix("mmproj") && name.hasSuffix(".gguf")
  }

  /// Discovers the best matching sibling `mmproj*.gguf` projector in the same directory as `modelURL`.
  /// Returns `nil` when `modelURL` is itself a projector file or no sibling projector exists.
  static func discoverProjector(for modelURL: URL) -> URL? {
    let standardized = modelURL.standardizedFileURL
    if isProjectorFile(standardized) { return nil }
    let resolved = standardized.resolvingSymlinksInPath()
    if isProjectorFile(resolved) { return nil }

    let isDirectory = (try? resolved.resourceValues(forKeys: [.isDirectoryKey]).isDirectory) ?? false
    let directory = isDirectory ? resolved : resolved.deletingLastPathComponent()
    guard let entries = try? FileManager.default.contentsOfDirectory(
      at: directory,
      includingPropertiesForKeys: [.isRegularFileKey, .isSymbolicLinkKey, .fileSizeKey],
      options: [.skipsHiddenFiles]
    ) else { return nil }

    let candidates = entries.filter { candidate in
      guard isProjectorFile(candidate) else { return false }
      let target = candidate.resolvingSymlinksInPath()
      guard let attrs = try? FileManager.default.attributesOfItem(atPath: target.path),
        attrs[.type] as? FileAttributeType == .typeRegular,
        let size = attrs[.size] as? NSNumber, size.uint64Value > 0
      else { return false }
      return true
    }
    guard !candidates.isEmpty else { return nil }
    if candidates.count == 1 { return candidates[0] }

    let modelStem = normalizedModelStem(for: isDirectory ? nil : standardized)
    return candidates.min { lhs, rhs in
      let lhsRank = candidateRank(lhs, modelStem: modelStem)
      let rhsRank = candidateRank(rhs, modelStem: modelStem)
      if lhsRank.stem != rhsRank.stem { return lhsRank.stem > rhsRank.stem }
      if lhsRank.precision != rhsRank.precision { return lhsRank.precision > rhsRank.precision }
      return lhs.lastPathComponent.localizedStandardCompare(rhs.lastPathComponent) == .orderedAscending
    }
  }

  private static let precisionTokens: Set<String> = [
    "f32", "fp32", "f16", "fp16", "bf16", "q8", "q8_0", "q6_k", "q5_k", "q5_k_m", "q4_k", "q4_k_m", "q4_0", "model"
  ]

  private static func normalizedModelStem(for modelURL: URL?) -> String {
    guard let modelURL else { return "" }
    let filename = modelURL.lastPathComponent
    let base = GGUFArtifactSet.splitName(filename)?.prefix ?? modelURL.deletingPathExtension().lastPathComponent
    return base.lowercased()
  }

  private static func candidateRank(_ projectorURL: URL, modelStem: String) -> (stem: Int, precision: Int) {
    let lower = projectorURL.deletingPathExtension().lastPathComponent.lowercased()
    var remainder = lower
    if remainder.hasPrefix("mmproj") {
      remainder = String(remainder.dropFirst("mmproj".count))
      remainder = remainder.trimmingCharacters(in: CharacterSet(charactersIn: "-_."))
    }
    let precision = precisionScore(remainder)
    let stemRank: Int
    if remainder.isEmpty || isGenericProjectorTag(remainder) {
      stemRank = 1
    } else if !modelStem.isEmpty {
      let projectorModelPart = stripTrailingPrecision(remainder)
      if projectorModelPart.isEmpty || isGenericProjectorTag(projectorModelPart) {
        stemRank = 1
      } else if modelStem == projectorModelPart
        || modelStem.hasPrefix(projectorModelPart)
        || modelStem.contains(projectorModelPart)
        || projectorModelPart.contains(modelStem) {
        stemRank = 2
      } else {
        stemRank = 0
      }
    } else {
      stemRank = 0
    }
    return (stemRank, precision)
  }

  private static func isGenericProjectorTag(_ tag: String) -> Bool {
    let parts = tag.split(whereSeparator: { $0 == "-" || $0 == "_" || $0 == "." }).map(String.init)
    return !parts.isEmpty && parts.allSatisfy { precisionTokens.contains($0) || $0 == "vision" }
  }

  private static func stripTrailingPrecision(_ tag: String) -> String {
    var parts = tag.split(whereSeparator: { $0 == "-" || $0 == "_" }).map(String.init)
    while let last = parts.last, precisionTokens.contains(last) {
      parts.removeLast()
    }
    return parts.joined(separator: "-")
  }

  private static func precisionScore(_ tag: String) -> Int {
    let parts = tag.split(whereSeparator: { $0 == "-" || $0 == "_" || $0 == "." }).map(String.init)
    if parts.contains("f32") || parts.contains("fp32") { return 4 }
    if parts.contains("f16") || parts.contains("fp16") { return 3 }
    if parts.contains("bf16") { return 2 }
    if parts.contains("q8_0") || parts.contains("q8") { return 1 }
    // Handle underscore-joined q8_0 when split on '_'
    if tag.contains("q8_0") { return 1 }
    return 0
  }

  // MARK: - RGB24 encoding

  /// Converts an already-validated `LocalImageInput` (sRGB, EXIF-oriented, downscaled within model
  /// pixel budget, composited onto white) into tightly packed RGB24 bytes for `mtmd_bitmap_init`.
  static func encodeRGB24(from image: LocalImageInput) throws -> GGUFVisionImage {
    try encodeRGB24(from: image.prepared.image)
  }

  /// Validates and decodes raw encoded image bytes (PNG, JPEG, GIF, WebP) through `EngineImageInput`
  /// limits and returns packed RGB24 bytes for `mtmd_bitmap_init`.
  static func decodeRGB24(
    data: Data,
    mediaType: String,
    detail: LocalImageInput.Detail = .auto,
    budget: EngineImageBudget = .init()
  ) throws -> GGUFVisionImage {
    let encodedBytes = (data.count + 2) / 3 * 4
    let decoded = try EngineImageInput.decode(
      data,
      declared: mediaType.lowercased(),
      detail: detail,
      encodedBytes: encodedBytes,
      budget: budget
    )
    return try encodeRGB24(from: decoded)
  }

  /// Packs tightly stored 32-bit RGBA (`width * height * 4` bytes, `[R, G, B, X]` per pixel) into
  /// tightly packed 24-bit RGB24 (`width * height * 3` bytes, `[R, G, B]` per pixel) using Accelerate
  /// SIMD conversion (`vImageConvert_RGBA8888toRGB888`), with a bounds-checked contiguous pointer
  /// fallback if Accelerate reports an error.
  static func packRGB24(fromRGBA rgba: UnsafeBufferPointer<UInt8>, width: Int, height: Int) throws -> Data {
    guard width > 0, height > 0 else {
      throw LocalAPIInputError.invalid("Could not read the image size.")
    }
    let (pixelCount, pixelOverflow) = width.multipliedReportingOverflow(by: height)
    let (rgbaBytes, rgbaOverflow) = pixelCount.multipliedReportingOverflow(by: 4)
    let (rgbBytes, rgbOverflow) = pixelCount.multipliedReportingOverflow(by: 3)
    guard !pixelOverflow, !rgbaOverflow, !rgbOverflow, rgba.count >= rgbaBytes,
      let srcBase = rgba.baseAddress
    else {
      throw LocalAPIInputError.invalid("Could not convert the RGBA buffer to RGB24.")
    }

    var rgb = Data(count: rgbBytes)
    let converted = rgb.withUnsafeMutableBytes { dstRaw -> Bool in
      guard let dstBase = dstRaw.baseAddress else { return false }
      var srcBuffer = vImage_Buffer(
        data: UnsafeMutableRawPointer(mutating: srcBase),
        height: vImagePixelCount(height),
        width: vImagePixelCount(width),
        rowBytes: width * 4
      )
      var dstBuffer = vImage_Buffer(
        data: dstBase,
        height: vImagePixelCount(height),
        width: vImagePixelCount(width),
        rowBytes: width * 3
      )
      if vImageConvert_RGBA8888toRGB888(&srcBuffer, &dstBuffer, vImage_Flags(kvImageNoFlags)) == kvImageNoError {
        return true
      }
      let dst = dstBase.assumingMemoryBound(to: UInt8.self)
      var srcOffset = 0
      var dstOffset = 0
      for _ in 0..<pixelCount {
        dst[dstOffset] = srcBase[srcOffset]
        dst[dstOffset + 1] = srcBase[srcOffset + 1]
        dst[dstOffset + 2] = srcBase[srcOffset + 2]
        srcOffset += 4
        dstOffset += 3
      }
      return true
    }
    guard converted else {
      throw LocalAPIInputError.invalid("Could not render the image to RGB24.")
    }
    return rgb
  }

  /// Renders a `CGImage` onto an sRGB white background and extracts packed 3-byte-per-pixel RGB24.
  static func encodeRGB24(from cgImage: CGImage) throws -> GGUFVisionImage {
    let width = cgImage.width
    let height = cgImage.height
    guard width > 0, height > 0 else {
      throw LocalAPIInputError.invalid("Could not read the image size.")
    }
    try EngineImageInput.checkPixels(width: width, height: height)

    let bytesPerRow = width * 4
    var rgba = Data(count: bytesPerRow * height)
    guard let space = CGColorSpace(name: CGColorSpace.sRGB) else {
      throw LocalAPIInputError.invalid("Could not process the image.")
    }
    let bitmapInfo = CGImageAlphaInfo.noneSkipLast.rawValue | CGBitmapInfo.byteOrder32Big.rawValue
    let drawn: Bool = rgba.withUnsafeMutableBytes { buffer in
      guard let base = buffer.baseAddress,
        let context = CGContext(
          data: base,
          width: width,
          height: height,
          bitsPerComponent: 8,
          bytesPerRow: bytesPerRow,
          space: space,
          bitmapInfo: bitmapInfo
        )
      else { return false }
      let rect = CGRect(x: 0, y: 0, width: width, height: height)
      context.setFillColor(CGColor(srgbRed: 1, green: 1, blue: 1, alpha: 1))
      context.fill(rect)
      context.interpolationQuality = .high
      context.draw(cgImage, in: rect)
      return true
    }
    guard drawn else {
      throw LocalAPIInputError.invalid("Could not render the image to RGB24.")
    }

    let rgb = try rgba.withUnsafeBytes { rawBuffer -> Data in
      let typed = rawBuffer.bindMemory(to: UInt8.self)
      return try packRGB24(fromRGBA: typed, width: width, height: height)
    }
    return GGUFVisionImage(rgb: rgb, width: UInt32(width), height: UInt32(height))
  }

  // MARK: - Chat message preparation

  struct PreparedChat: Sendable {
    let messages: [LocalChatMessage]
    let images: [LocalImageInput]
  }

  /// Validates request-wide media bounds, hoists tool-result images into a follow-up user turn, and
  /// injects one `marker` per image in exact conversation order before each message's text.
  static func prepareMessages(
    _ messages: [LocalChatMessage],
    marker: String = defaultMarker
  ) throws -> PreparedChat {
    guard !marker.isEmpty else {
      throw CoreFailure(code: "provider_failure", message: "The GGUF vision marker is empty.")
    }
    guard messages.allSatisfy({ $0.videos.isEmpty }) else {
      throw CoreFailure(
        code: "unavailable_capability",
        message: "The loaded GGUF model does not support video input; video was refused rather than dropped."
      )
    }
    guard messages.allSatisfy({ $0.audios.isEmpty }) else {
      throw CoreFailure(
        code: "unavailable_capability",
        message: "The loaded GGUF model does not support audio input; audio was refused rather than dropped."
      )
    }
    for message in messages where !message.images.isEmpty {
      guard message.role == .user || message.role == .tool else {
        throw LocalAPIInputError.invalid(
          "Images are accepted in user messages only, not in \(message.role.rawValue) content; they are refused rather than dropped."
        )
      }
    }

    let allImages = messages.flatMap(\.images)
    guard allImages.count <= EngineImageLimits.maximumImages else {
      throw EngineImageInput.tooMany()
    }
    let totalBytes = allImages.reduce(0) { $0 + $1.data.count }
    guard totalBytes <= EngineImageLimits.maximumTotalImageBytes else {
      throw LocalAPIInputError.invalid(
        "The images in this request exceed the total size limit (\(totalBytes >> 20) MiB); at most \(EngineImageLimits.maximumTotalImageBytes >> 20) MiB are accepted."
      )
    }

    let hoisted = EngineImageInput.hoistToolResultImages(messages)
    var orderedImages: [LocalImageInput] = []
    orderedImages.reserveCapacity(allImages.count)

    let prepared: [LocalChatMessage] = hoisted.map { message in
      guard !message.images.isEmpty else { return message }
      orderedImages.append(contentsOf: message.images)
      let markers = Array(repeating: marker, count: message.images.count).joined(separator: "\n")
      let content = message.content.isEmpty ? markers : "\(markers)\n\(message.content)"
      var copy = LocalChatMessage(
        role: message.role,
        content: content,
        toolCalls: message.toolCalls,
        toolCallID: message.toolCallID,
        toolResultIsError: message.toolResultIsError
      )
      copy.reasoning = message.reasoning
      return copy
    }

    return PreparedChat(messages: prepared, images: orderedImages)
  }

  /// Prepares a `LocalInferenceRequest` for GGUF multimodal chat, refusing images when the loaded
  /// GGUF model has no vision projector attached.
  static func prepareRequest(
    _ request: LocalInferenceRequest,
    supportsVision: Bool,
    marker: String = defaultMarker
  ) throws -> (request: LocalInferenceRequest, images: [LocalImageInput]) {
    let hasImages = request.messages.contains { !$0.images.isEmpty }
    let hasVideos = request.messages.contains { !$0.videos.isEmpty }
    if hasVideos {
      throw CoreFailure(
        code: "unavailable_capability",
        message: "The loaded GGUF model does not support video input; video was refused rather than dropped."
      )
    }
    guard hasImages else { return (request, []) }
    guard supportsVision else { throw unsupportedFailure() }

    let prepared = try prepareMessages(request.messages, marker: marker)
    var updated = request
    updated.messages = prepared.messages
    return (updated, prepared.images)
  }
}
