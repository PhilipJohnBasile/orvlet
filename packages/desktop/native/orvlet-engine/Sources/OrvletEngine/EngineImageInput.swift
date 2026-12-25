// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import CoreGraphics
import CoreImage
import Foundation
import ImageIO

/// Bounds on image input (specs/orvlet-engine-vision.md, "Limits").
enum EngineImageLimits {
  static let maximumImages = 16
  static let maximumImageBytes = 10 << 20
  static let maximumTotalImageBytes = 24 << 20
  static let maximumSourcePixels = 40_000_000
  /// Source pixels of all images in one request together (four images at the per-image limit).
  static let maximumTotalSourcePixels = 4 * maximumSourcePixels
  static let maximumSide = 16_384
  /// A chat body may carry this much in all; everything except inline media data stays within
  /// `LocalAPIRequest.maximumBodyBytes`.
  static let maximumChatBodyBytes = 40 << 20
  /// Pixels an image is given to the model with at most (`detail` `auto` or `high`).
  static let defaultModelPixels = 1_048_576
  static let minimumModelPixels = 4_096
  private static let live = NSLock()
  nonisolated(unsafe) private static var livePixels = defaultModelPixels
  /// The live cap `POST /v1/vision/settings` sets; later requests use it, running ones keep theirs.
  static var modelPixels: Int { live.lock(); defer { live.unlock() }; return livePixels }
  static func setModelPixels(_ pixels: Int) throws {
    guard (minimumModelPixels...maximumSourcePixels).contains(pixels) else {
      throw LocalAPIInputError.invalid("max_image_pixels must be between \(minimumModelPixels) and \(maximumSourcePixels).")
    }
    live.lock(); livePixels = pixels; live.unlock()
  }
  /// The same at `detail: low`.
  static var lowDetailPixels: Int { min(262_144, modelPixels) }
  /// Tokens the memory admission counts for one image.
  static let admissionTokens = 2048
  static let lowDetailAdmissionTokens = 1024
  /// Base64 characters one image may take in a request.
  static var maximumEncodedImageBytes: Int { (maximumImageBytes + 2) / 3 * 4 }
  static let types = ["image/png", "image/jpeg", "image/gif", "image/webp"]
}

/// The desktop settings range for the same live ceiling (row 2637): a subset of the store's own
/// range, applied through `EngineImageLimits.setModelPixels` so the desktop setting and
/// `POST /v1/vision/settings` write one store (last writer wins).
enum EngineImageDesktopRange {
  static let minimumPixels = 65_536
  static let maximumPixels = 4_194_304
  static func isValid(_ pixels: Int) -> Bool { (minimumPixels...maximumPixels).contains(pixels) }
}

/// What a request's images have used so far, charged for each image before it is decoded, so the
/// request-wide limits stop a request before it decodes more than they allow.
final class EngineImageBudget {
  private(set) var images = 0
  private(set) var bytes = 0
  private(set) var pixels = 0

  func charge(bytes: Int, pixels: Int) throws {
    guard images < EngineImageLimits.maximumImages else { throw EngineImageInput.tooMany() }
    guard self.bytes + bytes <= EngineImageLimits.maximumTotalImageBytes else {
      throw LocalAPIInputError.invalid("The images in this request exceed the total size limit (\((self.bytes + bytes) >> 20) MiB); at most \(EngineImageLimits.maximumTotalImageBytes >> 20) MiB are accepted.")
    }
    guard self.pixels + pixels <= EngineImageLimits.maximumTotalSourcePixels else {
      throw LocalAPIInputError.invalid("The images in this request exceed the total pixel limit; at most \(EngineImageLimits.maximumTotalSourcePixels / 1_000_000) megapixels are accepted in one request. Send fewer or smaller images.")
    }
    images += 1
    self.bytes += bytes
    self.pixels += pixels
  }
}

/// A decoded image downscaled for the model, in sRGB without transparency. `CGImage` is immutable.
final class EnginePreparedImage: @unchecked Sendable {
  let image: CGImage
  init(_ image: CGImage) { self.image = image }
  var ciImage: CIImage { CIImage(cgImage: image) }
}

/// One image from a chat request, already checked and prepared for the model.
public struct LocalImageInput: Sendable, Equatable {
  public enum Detail: String, Sendable { case auto, low, high }
  /// The decoded bytes the request carried.
  let data: Data
  /// The media type detected from the bytes.
  let mediaType: String
  let detail: Detail
  /// Base64 characters the image took in the request body.
  let encodedBytes: Int
  let sourceWidth: Int
  let sourceHeight: Int
  let prepared: EnginePreparedImage

  var modelWidth: Int { prepared.image.width }
  var modelHeight: Int { prepared.image.height }
  var admissionTokens: Int {
    detail == .low ? EngineImageLimits.lowDetailAdmissionTokens : EngineImageLimits.admissionTokens
  }

  public static func == (lhs: Self, rhs: Self) -> Bool { lhs.data == rhs.data && lhs.detail == rhs.detail }
}

/// Parsing and checking of OpenAI `image_url` parts and Anthropic `image` blocks
/// (specs/orvlet-engine-vision.md). Nothing is fetched: only base64 data in the request is accepted.
enum EngineImageInput {
  private static func invalid(_ message: String) -> LocalAPIInputError { .invalid(message) }

  // MARK: OpenAI

  /// A user message's content: a string, or text and `image_url` parts. Images come back in order.
  static func openAIUserContent(_ value: Any?, budget: EngineImageBudget = .init()) throws
    -> (text: String, images: [LocalImageInput], videos: [LocalVideoInput], audio: LocalAudioInput?) {
    if let text = value as? String { return (text, [], [], nil) }
    guard let parts = value as? [[String: Any]], !parts.isEmpty else {
      throw invalid("Content must be text, or a list of text and image_url parts.")
    }
    var text = "", images: [LocalImageInput] = [], videos: [LocalVideoInput] = []
    var audio: LocalAudioInput?
    for part in parts {
      switch part["type"] as? String {
      case "text":
        guard let value = part["text"] as? String else { throw invalid("A text part needs a text string.") }
        text += value
      case "image_url":
        guard images.count < EngineImageLimits.maximumImages else { throw tooMany() }
        images.append(try openAIImage(part["image_url"], budget: budget))
      case "video_url":
        guard videos.isEmpty else { throw invalid("The Orvlet Engine accepts one video per request.") }
        videos.append(try LocalVideoInput.openAI(part["video_url"]))
      case "input_audio":
        guard audio == nil else { throw invalid("The Orvlet Engine accepts one audio input per request.") }
        let parsed = try EngineAudioInput.openAI(part["input_audio"])
        text += parsed.placeholder
        audio = parsed
      default:
        throw invalid("Only text, image_url, video_url and input_audio content parts are supported. Files and other content are refused rather than dropped.")
      }
    }
    return (text, images, videos, audio)
  }

  /// `{"url": "data:…", "detail"?}` or a bare URL string.
  static func openAIImage(_ value: Any?, budget: EngineImageBudget = .init()) throws -> LocalImageInput {
    let url: String, detail: LocalImageInput.Detail
    if let bare = value as? String {
      url = bare; detail = .auto
    } else if let object = value as? [String: Any], let value = object["url"] as? String {
      guard Set(object.keys).isSubset(of: ["url", "detail"]) else { throw invalid("image_url takes only url and detail.") }
      url = value
      if let raw = object["detail"], !(raw is NSNull) {
        guard let name = raw as? String, let parsed = LocalImageInput.Detail(rawValue: name) else {
          throw invalid("image_url.detail must be auto, low or high.")
        }
        detail = parsed
      } else { detail = .auto }
    } else {
      throw invalid("image_url must be {\"url\": \"data:image/png;base64,…\"}.")
    }
    return try dataURL(url, detail: detail, budget: budget)
  }

  /// `data:<type>[;parameters];base64,<data>`. Every other scheme is refused, never fetched.
  static func dataURL(_ url: String, detail: LocalImageInput.Detail, budget: EngineImageBudget = .init()) throws -> LocalImageInput {
    guard url.count >= 5, url.prefix(5).lowercased() == "data:" else {
      throw invalid("Remote and file image URLs are not fetched by the Orvlet Engine. Send the image inline as a data URL (data:image/png;base64,…).")
    }
    guard let comma = url.firstIndex(of: ",") else { throw invalid("The image data URL has no data.") }
    let header = url[url.index(url.startIndex, offsetBy: 5)..<comma]
    let fields = header.split(separator: ";", omittingEmptySubsequences: false).map { $0.trimmingCharacters(in: .whitespaces).lowercased() }
    guard fields.count >= 2, fields.last == "base64", let type = fields.first else {
      throw invalid("Image data URLs must be base64 encoded (data:image/png;base64,…).")
    }
    return try base64(String(url[url.index(after: comma)...]), mediaType: type, detail: detail, budget: budget)
  }

  // MARK: Anthropic

  /// `{"type": "image", "source": {"type": "base64", "media_type", "data"}}`.
  static func anthropicImage(_ block: [String: Any], budget: EngineImageBudget = .init()) throws -> LocalImageInput {
    guard let source = block["source"] as? [String: Any] else { throw invalid("An image block needs a source.") }
    switch source["type"] as? String {
    case "base64":
      guard let type = source["media_type"] as? String, let data = source["data"] as? String else {
        throw invalid("A base64 image source needs media_type and data.")
      }
      return try base64(data, mediaType: type.lowercased(), detail: .auto, budget: budget)
    case "url":
      throw invalid("Image URLs are not fetched by the Orvlet Engine. Send the image as a base64 source.")
    default:
      throw invalid("Only base64 image sources are supported.")
    }
  }

  // MARK: Refusals outside user messages

  /// Whether content (a string or a list of parts or blocks) carries an image.
  static func containsImage(_ value: Any?) -> Bool {
    guard let parts = value as? [[String: Any]] else { return false }
    return parts.contains { ["image_url", "image", "input_image"].contains($0["type"] as? String ?? "") }
  }

  static func containsAudio(_ value: Any?) -> Bool {
    guard let parts = value as? [[String: Any]] else { return false }
    return parts.contains { ["input_audio", "audio", "audio_url"].contains($0["type"] as? String ?? "") }
  }

  static func refuseOutsideUser(_ value: Any?, role: String) throws {
    guard containsImage(value) else { return }
    throw invalid("Images are accepted in user messages only, not in \(role) content; they are refused rather than dropped.")
  }

  static func refuseAudioOutsideUser(_ value: Any?, role: String) throws {
    guard containsAudio(value) else { return }
    throw invalid("Audio is accepted in user messages only, not in \(role) content; it is refused rather than dropped.")
  }

  /// A tool result's content: a string, or text blocks and images (an OpenAI `image_url` part or an
  /// Anthropic `image` block). Nothing else is accepted, so nothing is dropped.
  static func toolResultContent(_ value: Any?, budget: EngineImageBudget) throws -> (text: String, images: [LocalImageInput]) {
    if let text = value as? String { return (text, []) }
    guard let parts = value as? [[String: Any]], !parts.isEmpty else { throw invalid("Content must be text or text and image blocks.") }
    var text = "", images: [LocalImageInput] = []
    for part in parts {
      switch part["type"] as? String {
      case "text":
        guard let value = part["text"] as? String else { throw invalid("A text part needs a text string.") }
        text += value
      case "image":
        guard images.count < EngineImageLimits.maximumImages else { throw tooMany() }
        images.append(try anthropicImage(part, budget: budget))
      case "image_url":
        guard images.count < EngineImageLimits.maximumImages else { throw tooMany() }
        images.append(try openAIImage(part["image_url"], budget: budget))
      default:
        throw invalid("Only text and image content is supported in a tool result. Other media must not be dropped.")
      }
    }
    return (text, images)
  }

  /// Chat templates read images in user turns, so the images a tool result carried follow the run of
  /// tool results in one user message that names the calls; the tool result keeps its text and a note.
  static func hoistToolResultImages(_ messages: [LocalChatMessage]) -> [LocalChatMessage] {
    var output: [LocalChatMessage] = []
    var images: [LocalImageInput] = [], ids: [String] = []
    func flush() {
      guard !images.isEmpty else { return }
      var user = LocalChatMessage(role: .user, content: "The image\(images.count == 1 ? "" : "s") above came from tool call\(ids.count == 1 ? "" : "s") \(ids.joined(separator: ", ")).")
      user.images = images
      output.append(user)
      images = []; ids = []
    }
    for message in messages {
      if message.role != .tool { flush() }
      guard message.role == .tool, !message.images.isEmpty else { output.append(message); continue }
      images += message.images
      ids.append(message.toolCallID ?? "unknown")
      let note = "[\(message.images.count) image(s) returned; shown in the next user message]"
      var copy = LocalChatMessage(role: .tool, content: message.content + (message.content.isEmpty ? "" : "\n") + note,
        toolCalls: message.toolCalls, toolCallID: message.toolCallID, toolResultIsError: message.toolResultIsError)
      copy.reasoning = message.reasoning
      output.append(copy)
    }
    flush()
    return output
  }

  static func refuseInToolResult(_ value: Any?) throws {
    guard containsImage(value) else { return }
    throw invalid("Images inside a tool_result are not supported by the Orvlet Engine; they are refused rather than dropped. Send the image in a user message.")
  }

  static func refuseAudioInToolResult(_ value: Any?) throws {
    guard containsAudio(value) else { return }
    throw invalid("Audio inside a tool_result is not supported by the Orvlet Engine; it is refused rather than dropped. Send audio in a user message.")
  }

  // MARK: Decoding

  static func base64(_ text: String, mediaType: String, detail: LocalImageInput.Detail,
    budget: EngineImageBudget = .init()) throws -> LocalImageInput {
    guard EngineImageLimits.types.contains(mediaType) else {
      throw invalid("Unsupported image type \(mediaType). Send PNG, JPEG, GIF or WebP.")
    }
    guard text.utf8.count <= EngineImageLimits.maximumEncodedImageBytes + 1024 else { throw tooLarge() }
    guard let data = Data(base64Encoded: text) ?? Data(base64Encoded: text.filter { !$0.isWhitespace }) else {
      throw invalid("Invalid image data: it is not valid base64.")
    }
    return try decode(data, declared: mediaType, detail: detail, encodedBytes: text.utf8.count, budget: budget)
  }

  static func decode(_ data: Data, declared: String, detail: LocalImageInput.Detail, encodedBytes: Int,
    budget: EngineImageBudget = .init()) throws -> LocalImageInput {
    guard !data.isEmpty else { throw invalid("Invalid image: it is empty.") }
    guard data.count <= EngineImageLimits.maximumImageBytes else { throw tooLarge() }
    // The size a PNG, JPEG, GIF or WebP header declares is checked before ImageIO sees the bytes.
    if let header = try headerSize(data) { try checkPixels(width: header.width, height: header.height) }
    guard let source = CGImageSourceCreateWithData(data as CFData, [kCGImageSourceShouldCache: false] as CFDictionary),
      CGImageSourceGetCount(source) >= 1, let type = CGImageSourceGetType(source) as String?,
      let detected = mediaType(uti: type) else {
      throw invalid("Could not decode the image as PNG, JPEG, GIF or WebP.")
    }
    guard detected == declared else {
      throw invalid("Unsupported image type: the declared type does not match the image bytes.")
    }
    guard let properties = CGImageSourceCopyPropertiesAtIndex(source, 0, nil) as? [CFString: Any],
      let width = (properties[kCGImagePropertyPixelWidth] as? NSNumber)?.intValue,
      let height = (properties[kCGImagePropertyPixelHeight] as? NSNumber)?.intValue, width > 0, height > 0 else {
      throw invalid("Could not read the image size.")
    }
    try checkPixels(width: width, height: height)
    // Charged before decoding, so a request stops at its first image beyond the request-wide limits.
    try budget.charge(bytes: data.count, pixels: width * height)
    let pixelBudget = detail == .low ? EngineImageLimits.lowDetailPixels : EngineImageLimits.modelPixels
    let image = try prepare(source, width: width, height: height, pixelBudget: pixelBudget)
    return LocalImageInput(data: data, mediaType: detected, detail: detail, encodedBytes: encodedBytes,
      sourceWidth: width, sourceHeight: height, prepared: EnginePreparedImage(image))
  }

  static func checkPixels(width: Int, height: Int) throws {
    guard width <= EngineImageLimits.maximumSide, height <= EngineImageLimits.maximumSide,
      width * height <= EngineImageLimits.maximumSourcePixels else {
      throw invalid("The image exceeds the pixel limit (\(width)×\(height)); at most \(EngineImageLimits.maximumSourcePixels / 1_000_000) megapixels and \(EngineImageLimits.maximumSide) pixels per side are accepted.")
    }
  }

  /// The size a PNG (IHDR), JPEG (the first SOF frame header), GIF (logical screen) or extended WebP
  /// (VP8X canvas) header declares, read from the bytes without decoding. Nil for other formats and
  /// simple WebP (whose 14-bit sizes cannot exceed the side limit); ImageIO decides for those. A PNG or
  /// JPEG whose header cannot be read is refused.
  static func headerSize(_ data: Data) throws -> (width: Int, height: Int)? {
    let bytes = [UInt8](data)
    func be16(_ at: Int) -> Int { Int(bytes[at]) << 8 | Int(bytes[at + 1]) }
    func be32(_ at: Int) -> Int { be16(at) << 16 | be16(at + 2) }
    func le16(_ at: Int) -> Int { Int(bytes[at]) | Int(bytes[at + 1]) << 8 }
    func le24(_ at: Int) -> Int { le16(at) | Int(bytes[at + 2]) << 16 }
    func unreadable() -> LocalAPIInputError { invalid("Could not decode the image: its header does not declare a valid size.") }
    if bytes.starts(with: [0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]) {
      guard bytes.count >= 24, bytes[12...15].elementsEqual(Array("IHDR".utf8)) else { throw unreadable() }
      let width = be32(16), height = be32(20)
      guard width > 0, height > 0 else { throw unreadable() }
      return (width, height)
    }
    if bytes.starts(with: [0xFF, 0xD8]) {
      let frames: Set<UInt8> = [0xC0, 0xC1, 0xC2, 0xC3, 0xC5, 0xC6, 0xC7, 0xC9, 0xCA, 0xCB, 0xCD, 0xCE, 0xCF]
      var index = 2
      while index + 1 < bytes.count {
        guard bytes[index] == 0xFF else { throw unreadable() }
        let marker = bytes[index + 1]
        if marker == 0xFF { index += 1; continue }
        index += 2
        if marker == 0x01 || (0xD0...0xD7).contains(marker) { continue }
        guard marker != 0xD9, marker != 0xDA, index + 1 < bytes.count else { throw unreadable() }
        let length = be16(index)
        guard length >= 2 else { throw unreadable() }
        if frames.contains(marker) {
          guard length >= 7, index + 6 < bytes.count else { throw unreadable() }
          let height = be16(index + 3), width = be16(index + 5)
          guard width > 0, height > 0 else { throw unreadable() }
          return (width, height)
        }
        index += length
      }
      throw unreadable()
    }
    if bytes.count >= 10, bytes.starts(with: Array("GIF8".utf8)) {
      return (le16(6), le16(8))
    }
    if bytes.count >= 30, bytes.starts(with: Array("RIFF".utf8)), bytes[8...15].elementsEqual(Array("WEBPVP8X".utf8)) {
      return (le24(24) + 1, le24(27) + 1)
    }
    return nil
  }

  static func mediaType(uti: String) -> String? {
    switch uti {
    case "public.png": "image/png"
    case "public.jpeg": "image/jpeg"
    case "com.compuserve.gif": "image/gif"
    case "org.webmproject.webp": "image/webp"
    default: nil
    }
  }

  /// The longest side that keeps `width × height` (in either orientation) within `pixelBudget`.
  static func longestSide(width: Int, height: Int, pixelBudget: Int) -> Int {
    let longest = max(width, height)
    guard width * height > pixelBudget else { return longest }
    let scale = (Double(pixelBudget) / Double(width * height)).squareRoot()
    var side = max(1, Int((Double(longest) * scale).rounded(.down)))
    // The short side is rounded up by ImageIO; step down until the product fits.
    while side > 1 {
      let short = Int((Double(min(width, height)) * Double(side) / Double(longest)).rounded(.up))
      if side * max(1, short) <= pixelBudget { break }
      side -= 1
    }
    return side
  }

  /// First frame, EXIF orientation applied, downscaled within the budget and drawn on white in sRGB.
  private static func prepare(_ source: CGImageSource, width: Int, height: Int, pixelBudget: Int) throws -> CGImage {
    let side = longestSide(width: width, height: height, pixelBudget: pixelBudget)
    let options: [CFString: Any] = [
      kCGImageSourceCreateThumbnailFromImageAlways: true,
      kCGImageSourceCreateThumbnailWithTransform: true,
      kCGImageSourceThumbnailMaxPixelSize: side,
      kCGImageSourceShouldCacheImmediately: true,
    ]
    guard let decoded = CGImageSourceCreateThumbnailAtIndex(source, 0, options as CFDictionary) else {
      throw invalid("Could not decode the image.")
    }
    var outWidth = decoded.width, outHeight = decoded.height
    if outWidth * outHeight > pixelBudget {
      let scale = (Double(pixelBudget) / Double(outWidth * outHeight)).squareRoot()
      outWidth = max(1, Int((Double(outWidth) * scale).rounded(.down)))
      outHeight = max(1, Int((Double(outHeight) * scale).rounded(.down)))
    }
    guard let space = CGColorSpace(name: CGColorSpace.sRGB),
      let context = CGContext(data: nil, width: outWidth, height: outHeight, bitsPerComponent: 8, bytesPerRow: 0,
        space: space, bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue) else {
      throw invalid("Could not process the image.")
    }
    let rect = CGRect(x: 0, y: 0, width: outWidth, height: outHeight)
    context.setFillColor(CGColor(srgbRed: 1, green: 1, blue: 1, alpha: 1))
    context.fill(rect)
    context.interpolationQuality = .high
    context.draw(decoded, in: rect)
    guard let image = context.makeImage() else { throw invalid("Could not process the image.") }
    return image
  }

  // MARK: Request-wide limits

  /// Checks every image in the conversation together, and that the rest of the body stays within
  /// the text limit.
  static func validate(_ messages: [LocalChatMessage], bodyBytes: Int) throws {
    let images = messages.flatMap(\.images), videos = messages.flatMap(\.videos), audios = messages.flatMap(\.audios)
    guard videos.count <= 1 else { throw invalid("The Orvlet Engine accepts one video per request (the whole conversation).") }
    guard audios.count <= EngineAudioInput.maximumAudioParts else { throw invalid("The Orvlet Engine accepts one audio input per request (the whole conversation).") }
    guard messages.allSatisfy({ $0.audios.isEmpty || $0.role == .user }) else {
      throw invalid("Audio is accepted in user messages only; audio in other messages is refused rather than dropped.")
    }
    guard videos.isEmpty || audios.isEmpty else {
      throw invalid("The Orvlet Engine does not accept audio and video together in one request.")
    }
    guard videos.isEmpty || images.isEmpty else {
      throw invalid("A request may carry images or one video, not both: the model's processor takes one kind of media per prompt.")
    }
    guard images.count <= EngineImageLimits.maximumImages else { throw tooMany() }
    let total = images.reduce(0) { $0 + $1.data.count }
    guard total <= EngineImageLimits.maximumTotalImageBytes else {
      throw invalid("The images in this request exceed the total size limit (\(total >> 20) MiB); at most \(EngineImageLimits.maximumTotalImageBytes >> 20) MiB are accepted.")
    }
    let totalAudioBytes = audios.reduce(0) { $0 + $1.data.count }
    guard totalAudioBytes <= EngineAudioInput.maximumAudioBytes else { throw invalid("The audio in this request exceeds 24 MiB.") }
    let encoded = images.reduce(0) { $0 + $1.encodedBytes } + videos.reduce(0) { $0 + $1.encodedBytes }
      + audios.reduce(0) { $0 + $1.encodedBytes }
    guard bodyBytes - encoded <= LocalAPIRequest.maximumBodyBytes else {
      throw invalid("The request exceeds 8 MiB without its inline media. Shorten the conversation or tool schemas.")
    }
  }

  /// Tokens the memory admission counts for the request's non-text inputs.
  static func admissionTokens(_ request: LocalInferenceRequest) -> Int {
    request.messages.reduce(0) { total, message in
      total + message.images.reduce(0) { $0 + $1.admissionTokens }
        + message.videos.reduce(0) { $0 + ($1.plan?.tokens ?? LocalVideoInput.admissionTokens) }
        + message.audios.reduce(0) { $0 + ($1.plan?.admissionTokens ?? EngineAudioInput.maximumAudioSequenceTokens + 2) }
    }
  }

  /// Whether the request carries images or a video.
  static func hasImages(_ request: LocalInferenceRequest) -> Bool {
    request.messages.contains { !$0.images.isEmpty || !$0.videos.isEmpty }
  }

  static func hasVideo(_ request: LocalInferenceRequest) -> Bool {
    request.messages.contains { !$0.videos.isEmpty }
  }

  static func hasAudio(_ request: LocalInferenceRequest) -> Bool {
    request.messages.contains { !$0.audios.isEmpty }
  }

  /// Image parts (OpenAI `image_url`, Anthropic `image`) in a request's messages and system content,
  /// counted from the JSON before any image is decoded.
  static func countImageParts(_ messages: [[String: Any]], system: Any?) -> Int {
    func count(_ value: Any?) -> Int {
      guard let parts = value as? [[String: Any]] else { return 0 }
      return parts.filter { ["image_url", "image", "input_image"].contains($0["type"] as? String ?? "") }.count
    }
    return messages.reduce(count(system)) { $0 + count($1["content"]) }
  }

  /// Refuses a request with more images than the limit before any of them is decoded.
  static func checkImageCount(_ messages: [[String: Any]], system: Any?) throws {
    guard countImageParts(messages, system: system) <= EngineImageLimits.maximumImages else { throw tooMany() }
    guard LocalVideoInput.countParts(messages) <= 1 else { throw invalid("The Orvlet Engine accepts one video per request (the whole conversation).") }
    guard countAudioParts(messages, system: system) <= EngineAudioInput.maximumAudioParts else {
      throw invalid("The Orvlet Engine accepts one audio input per request (the whole conversation).")
    }
    guard !(LocalVideoInput.countParts(messages) > 0 && countAudioParts(messages, system: system) > 0) else {
      throw invalid("The Orvlet Engine does not accept audio and video together in one request.")
    }
    if containsAudio(system) { throw invalid("Audio is accepted in user messages only, not in system content; it is refused rather than dropped.") }
    for message in messages {
      let role = message["role"] as? String ?? "message"
      if role != "user", containsAudio(message["content"]) {
        throw invalid("Audio is accepted in user messages only, not in \(role) content; it is refused rather than dropped.")
      }
      if let parts = message["content"] as? [[String: Any]] {
        for part in parts where part["type"] as? String == "tool_result" {
          if containsAudio(part["content"]) {
            throw invalid("Audio inside a tool_result is not supported by the Orvlet Engine; it is refused rather than dropped. Send audio in a user message.")
          }
        }
      }
    }
  }

  static func countAudioParts(_ messages: [[String: Any]], system: Any? = nil) -> Int {
    func count(_ value: Any?) -> Int {
      guard let parts = value as? [[String: Any]] else { return 0 }
      return parts.reduce(0) { total, part in
        total + (part["type"] as? String == "input_audio" ? 1 : 0)
          + (part["type"] as? String == "tool_result" ? count(part["content"]) : 0)
      }
    }
    return messages.reduce(count(system)) { $0 + count($1["content"]) }
  }

  static func tooMany() -> LocalAPIInputError {
    invalid("The Orvlet Engine does not support images beyond \(EngineImageLimits.maximumImages) in one request (the whole conversation).")
  }

  private static func tooLarge() -> LocalAPIInputError {
    invalid("An image exceeds \(EngineImageLimits.maximumImageBytes >> 20) MiB. Send a smaller or compressed image.")
  }
}
