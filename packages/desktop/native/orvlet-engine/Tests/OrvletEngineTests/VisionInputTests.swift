// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import CoreGraphics
import CoreText
import Foundation
import ImageIO
import Testing
import UniformTypeIdentifiers
@testable import OrvletEngine

/// A solid image with a line of white text, drawn with CoreGraphics.
func visionTestImage(width: Int = 256, height: Int = 256, red: CGFloat = 0.9, green: CGFloat = 0.05, blue: CGFloat = 0.05,
  text: String? = "HELLO", type: UTType = .png) -> Data {
  let space = CGColorSpace(name: CGColorSpace.sRGB)!
  let context = CGContext(data: nil, width: width, height: height, bitsPerComponent: 8, bytesPerRow: 0, space: space,
    bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)!
  context.setFillColor(CGColor(srgbRed: red, green: green, blue: blue, alpha: 1))
  context.fill(CGRect(x: 0, y: 0, width: width, height: height))
  if let text {
    let font = CTFontCreateWithName("Helvetica-Bold" as CFString, CGFloat(height) / 6, nil)
    let attributed = CFAttributedStringCreate(nil, text as CFString, [
      kCTFontAttributeName: font, kCTForegroundColorAttributeName: CGColor(srgbRed: 1, green: 1, blue: 1, alpha: 1),
    ] as CFDictionary)!
    let line = CTLineCreateWithAttributedString(attributed)
    let bounds = CTLineGetBoundsWithOptions(line, [])
    context.textPosition = CGPoint(x: (CGFloat(width) - bounds.width) / 2, y: CGFloat(height) / 2 - bounds.height / 3)
    CTLineDraw(line, context)
  }
  let image = context.makeImage()!
  let data = NSMutableData()
  let destination = CGImageDestinationCreateWithData(data, type.identifier as CFString, 1, nil)!
  CGImageDestinationAddImage(destination, image, nil)
  CGImageDestinationFinalize(destination)
  return data as Data
}

func visionDataURL(_ data: Data, type: String = "image/png") -> String {
  "data:\(type);base64," + data.base64EncodedString()
}

@Suite struct VisionInputTests {
  private func body(_ object: [String: Any]) throws -> Data { try JSONSerialization.data(withJSONObject: object) }

  private func openAI(_ content: Any, role: String = "user") throws -> LocalAPIRequest {
    try LocalAPIRequest(body: body(["model": "m", "messages": [["role": role, "content": content]]]), anthropic: false)
  }

  private func anthropic(_ blocks: [[String: Any]], role: String = "user") throws -> LocalAPIRequest {
    try LocalAPIRequest(body: body(["model": "m", "max_tokens": 16, "messages": [["role": role, "content": blocks]]]), anthropic: true)
  }

  private func refusal(_ body: () throws -> Any) -> String {
    do { _ = try body(); return "accepted" } catch { return String(describing: error) }
  }

  @Test func openAIImagePartsParse() throws {
    let png = visionTestImage()
    let request = try openAI([
      ["type": "text", "text": "What is "],
      ["type": "image_url", "image_url": ["url": visionDataURL(png), "detail": "low"]],
      ["type": "text", "text": "this?"],
      ["type": "image_url", "image_url": visionDataURL(visionTestImage(type: .jpeg), type: "image/jpeg")],
    ])
    let message = try #require(request.inference.messages.first)
    #expect(message.content == "What is this?")
    #expect(message.images.count == 2)
    #expect(message.images[0].mediaType == "image/png")
    #expect(message.images[0].detail == .low)
    #expect(message.images[1].mediaType == "image/jpeg")
    #expect(message.images[0].sourceWidth == 256 && message.images[0].modelWidth == 256)
    #expect(EngineImageInput.hasImages(request.inference))
    #expect(EngineImageInput.admissionTokens(request.inference) == 1024 + 2048)
  }

  @Test func anthropicImageBlocksParse() throws {
    let png = visionTestImage()
    let request = try anthropic([
      ["type": "image", "source": ["type": "base64", "media_type": "image/png", "data": png.base64EncodedString()]],
      ["type": "text", "text": "Describe it."],
    ])
    let message = try #require(request.inference.messages.last)
    #expect(message.role == .user)
    #expect(message.content == "Describe it.")
    #expect(message.images.count == 1)
    // An image alone is a message too.
    let alone = try anthropic([["type": "image", "source": ["type": "base64", "media_type": "image/png", "data": png.base64EncodedString()]]])
    #expect(alone.inference.messages.last?.images.count == 1)
  }

  @Test func remoteAndNonDataURLsAreRefused() {
    for url in ["https://example.com/a.png", "http://127.0.0.1/a.png", "file:///etc/passwd", "ftp://x/a.png", "blob:abc"] {
      let text = refusal { try openAI([["type": "image_url", "image_url": ["url": url]]]) }
      #expect(text.contains("not fetched"), "\(url): \(text)")
    }
    let anthropicURL = refusal {
      try anthropic([["type": "image", "source": ["type": "url", "url": "https://example.com/a.png"]]])
    }
    #expect(anthropicURL.contains("not fetched"))
    #expect(refusal { try anthropic([["type": "image", "source": ["type": "file", "file_id": "f"]]]) }.contains("base64"))
    #expect(refusal { try openAI([["type": "image_url", "image_url": ["url": "data:image/png,abc"]]]) }.contains("base64"))
  }

  @Test func typesAndBytesAreChecked() {
    let png = visionTestImage()
    #expect(refusal { try openAI([["type": "image_url", "image_url": ["url": visionDataURL(png, type: "image/bmp")]]]) }
      .contains("Unsupported image type"))
    #expect(refusal { try openAI([["type": "image_url", "image_url": ["url": "data:image/png;base64,!!!"]]]) }
      .contains("base64"))
    let text = Data("not an image at all".utf8)
    #expect(refusal { try openAI([["type": "image_url", "image_url": ["url": visionDataURL(text)]]]) }
      .contains("Could not decode"))
    let tiff = visionTestImage(type: .tiff)
    #expect(refusal { try openAI([["type": "image_url", "image_url": ["url": visionDataURL(tiff)]]]) }
      .contains("Could not decode"))
    #expect(refusal { try openAI([["type": "image_url", "image_url": ["url": visionDataURL(png), "detail": "max"]]]) }
      .contains("detail"))
    #expect(refusal { try openAI([["type": "input_audio", "input_audio": [:]]]) }.contains("base64 data string"))
    let audioPart: [String: Any] = ["type": "input_audio", "input_audio": ["data": "AA==", "format": "wav"]]
    #expect(refusal { try anthropic([audioPart]) }.contains("Other media must not be dropped."))
  }

  @Test func mismatchedDeclaredTypeIsRefusedBeforeBudgetCharge() throws {
    let png = visionTestImage()
    let budget = EngineImageBudget()
    #expect(refusal {
      try EngineImageInput.openAIImage(visionDataURL(png, type: "image/jpeg"), budget: budget)
    }.contains("does not match"))
    #expect(budget.images == 0 && budget.bytes == 0 && budget.pixels == 0)
    #expect(refusal {
      try anthropic([["type": "image", "source": ["type": "base64", "media_type": "image/jpeg",
        "data": png.base64EncodedString()]]])
    }.contains("does not match"))
    let valid = try EngineImageInput.openAIImage(visionDataURL(png), budget: budget)
    #expect(valid.mediaType == "image/png" && budget.images == 1)
  }

  @Test func imagesOutsideUserMessagesAreRefused() throws {
    let part: [String: Any] = ["type": "image_url", "image_url": ["url": visionDataURL(visionTestImage())]]
    #expect(refusal { try openAI([part], role: "system") }.contains("user messages only"))
    let assistant = refusal {
      try LocalAPIRequest(body: body(["messages": [["role": "user", "content": "hi"], ["role": "assistant", "content": [part]],
        ["role": "user", "content": "again"]]]), anthropic: false)
    }
    #expect(assistant.contains("user messages only"))
    let block: [String: Any] = ["type": "image", "source": ["type": "base64", "media_type": "image/png",
      "data": visionTestImage().base64EncodedString()]]
    // Images in a tool_result are accepted since row 2163 (hoisted into a user turn); see ToolResultImageTests.
    let toolResult = try LocalAPIRequest(body: body(["max_tokens": 16, "messages": [
      ["role": "user", "content": "go"],
      ["role": "assistant", "content": [["type": "tool_use", "id": "t1", "name": "shot", "input": [:]]]],
      ["role": "user", "content": [["type": "tool_result", "tool_use_id": "t1", "content": [block]]]],
    ]]), anthropic: true)
    #expect(toolResult.inference.messages.map(\.role) == [.user, .assistant, .tool, .user])
    #expect(toolResult.inference.messages[2].images.isEmpty && toolResult.inference.messages[3].images.count == 1)
    #expect(refusal { try LocalAPIRequest(body: body(["max_tokens": 16, "system": [block],
      "messages": [["role": "user", "content": "hi"]]]), anthropic: true) }.contains("user messages only"))
    #expect(refusal { try anthropic([block], role: "assistant") }.contains("user messages only"))
  }

  @Test func countAndSizeLimits() throws {
    let small = visionDataURL(visionTestImage(width: 16, height: 16, text: nil))
    let parts = Array(repeating: ["type": "image_url", "image_url": ["url": small]] as [String: Any],
      count: EngineImageLimits.maximumImages)
    #expect(try openAI(parts).inference.messages[0].images.count == EngineImageLimits.maximumImages)
    #expect(refusal { try openAI(parts + [parts[0]]) }.contains("does not support images beyond 16"))
    // Across messages, the whole conversation counts.
    let split = refusal {
      try LocalAPIRequest(body: body(["messages": [["role": "user", "content": parts], ["role": "assistant", "content": "ok"],
        ["role": "user", "content": [parts[0]]]]]), anthropic: false)
    }
    #expect(split.contains("does not support images beyond 16"))
    // One image above 10 MiB of bytes.
    var big = Data(visionTestImage(width: 8, height: 8, text: nil))
    big.append(Data(count: EngineImageLimits.maximumImageBytes))
    #expect(refusal { try EngineImageInput.decode(big, declared: "image/png", detail: .auto, encodedBytes: 0) }.contains("exceeds 10 MiB"))
  }

  /// The conversation's image count is checked before any image is decoded: 17 undecodable images
  /// spread over messages are refused for their number, not for the first one's bytes.
  @Test func imageCountIsCheckedBeforeDecoding() throws {
    let garbage = visionDataURL(Data("not an image at all".utf8))
    var messages: [[String: Any]] = []
    for index in 0...EngineImageLimits.maximumImages {
      if index > 0 { messages.append(["role": "assistant", "content": "ok"]) }
      messages.append(["role": "user", "content": [["type": "image_url", "image_url": ["url": garbage]]]])
    }
    #expect(refusal { try LocalAPIRequest(body: body(["messages": messages]), anthropic: false) }
      .contains("does not support images beyond 16"))
    let block: [String: Any] = ["type": "image", "source": ["type": "base64", "media_type": "image/png",
      "data": Data("not an image at all".utf8).base64EncodedString()]]
    let anthropicMessages = messages.map { message -> [String: Any] in
      message["role"] as? String == "user" ? ["role": "user", "content": [block]] : message
    }
    #expect(refusal { try LocalAPIRequest(body: body(["max_tokens": 16, "messages": anthropicMessages]), anthropic: true) }
      .contains("does not support images beyond 16"))
    // Sixteen are still decoded (and here refused for their bytes).
    #expect(refusal { try LocalAPIRequest(body: body(["messages": Array(messages.suffix(31))]), anthropic: false) }
      .contains("Could not decode"))
  }

  /// All images of a request together are held to 4 × 40 megapixels of source pixels.
  @Test func totalSourcePixelsAreLimited() throws {
    // 6000 × 6000 = 36 MP each, highly compressible: four fit, five do not.
    let url = visionDataURL(visionTestImage(width: 6000, height: 6000, text: nil))
    let part: [String: Any] = ["type": "image_url", "image_url": ["url": url, "detail": "low"]]
    #expect(try openAI(Array(repeating: part, count: 4)).inference.messages[0].images.count == 4)
    #expect(refusal { try openAI(Array(repeating: part, count: 5)) }.contains("total pixel limit"))
  }

  /// A PNG or JPEG header declaring a size above the limits is refused from the header, before
  /// ImageIO decodes anything, even when the rest of the file is not a valid image.
  @Test func headerSizeIsCheckedBeforeDecoding() throws {
    func be32(_ value: Int) -> [UInt8] { [UInt8(value >> 24 & 0xFF), UInt8(value >> 16 & 0xFF), UInt8(value >> 8 & 0xFF), UInt8(value & 0xFF)] }
    // A PNG signature and an IHDR of 20,000 × 20,000 followed by junk.
    var png: [UInt8] = [0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A] + be32(13) + Array("IHDR".utf8)
    png += be32(20_000) + be32(20_000) + [8, 6, 0, 0, 0] + [0, 0, 0, 0] + Array(repeating: 0x42, count: 64)
    #expect(refusal { try EngineImageInput.decode(Data(png), declared: "image/png", detail: .auto, encodedBytes: 0) }
      .contains("exceeds the pixel limit (20000×20000)"))
    // A JPEG with an APP0 segment then a baseline SOF0 of 60,000 × 60,000 and no scan data.
    var jpeg: [UInt8] = [0xFF, 0xD8, 0xFF, 0xE0, 0x00, 0x10] + Array("JFIF".utf8) + [0, 1, 1, 0, 0, 1, 0, 1, 0, 0]
    jpeg += [0xFF, 0xC0, 0x00, 0x11, 8, 0xEA, 0x60, 0xEA, 0x60, 3, 1, 0x22, 0, 2, 0x11, 1, 3, 0x11, 1]
    jpeg += Array(repeating: 0x42, count: 64)
    #expect(refusal { try EngineImageInput.decode(Data(jpeg), declared: "image/jpeg", detail: .auto, encodedBytes: 0) }
      .contains("exceeds the pixel limit (60000×60000)"))
    // Real files report their own size.
    #expect(try EngineImageInput.headerSize(visionTestImage(width: 300, height: 200, text: nil))! == (300, 200))
    #expect(try EngineImageInput.headerSize(visionTestImage(width: 300, height: 200, text: nil, type: .jpeg))! == (300, 200))
    #expect(try EngineImageInput.headerSize(visionTestImage(width: 300, height: 200, text: nil, type: .gif))! == (300, 200))
    // A PNG signature without an IHDR is refused.
    #expect(refusal { try EngineImageInput.headerSize(Data(png.prefix(12) + Array("tEXt".utf8) + Array(repeating: 0, count: 16))) }
      .contains("does not declare a valid size"))
  }

  @Test func liveResolutionCapChangesNextImage() throws {
    defer { try? EngineImageLimits.setModelPixels(EngineImageLimits.defaultModelPixels) }
    let png = visionTestImage(width: 2000, height: 1000, text: nil)
    let before = try EngineImageInput.decode(png, declared: "image/png", detail: .auto, encodedBytes: 0)
    try EngineImageLimits.setModelPixels(65_536)
    let after = try EngineImageInput.decode(png, declared: "image/png", detail: .auto, encodedBytes: 0)
    #expect(after.modelWidth * after.modelHeight <= 65_536)
    #expect(after.modelWidth * after.modelHeight < before.modelWidth * before.modelHeight)
    #expect(refusal { try EngineImageLimits.setModelPixels(10) }.contains("max_image_pixels"))
  }

  @Test func pixelLimitAndDownscale() throws {
    // 5000 × 3000: accepted and downscaled within the model budget, aspect kept.
    let large = try EngineImageInput.decode(visionTestImage(width: 5000, height: 3000, text: nil), declared: "image/png",
      detail: .auto, encodedBytes: 0)
    #expect(large.sourceWidth == 5000 && large.sourceHeight == 3000)
    #expect(large.modelWidth * large.modelHeight <= EngineImageLimits.modelPixels)
    #expect(large.modelWidth > large.modelHeight)
    #expect(abs(Double(large.modelWidth) / Double(large.modelHeight) - 5.0 / 3.0) < 0.02)
    let low = try EngineImageInput.decode(visionTestImage(width: 5000, height: 3000, text: nil), declared: "image/png",
      detail: .low, encodedBytes: 0)
    #expect(low.modelWidth * low.modelHeight <= EngineImageLimits.lowDetailPixels)
    // The prepared image is opaque sRGB.
    #expect(large.prepared.image.alphaInfo == .noneSkipLast)
    // Above 40 megapixels: refused before decoding (a highly compressible 7000 × 7000 PNG).
    let huge = visionTestImage(width: 7000, height: 7000, text: nil)
    #expect(refusal { try EngineImageInput.decode(huge, declared: "image/png", detail: .auto, encodedBytes: 0) }
      .contains("exceeds the pixel limit"))
    for (w, h) in [(1, 1), (1025, 1025), (4096, 1), (3000, 5000), (1000, 1049)] {
      let side = EngineImageInput.longestSide(width: w, height: h, pixelBudget: EngineImageLimits.modelPixels)
      let short = Int((Double(min(w, h)) * Double(side) / Double(max(w, h))).rounded(.up))
      #expect(side * max(1, short) <= EngineImageLimits.modelPixels || w * h <= EngineImageLimits.modelPixels)
    }
  }

  @Test func bodyLimitAllowsImagesButNotLargeText() throws {
    let text = String(repeating: "a", count: LocalAPIRequest.maximumBodyBytes)
    #expect(refusal { try openAI(text) }.contains("8 MiB without its inline media"))
    // About 11 MiB of body, nearly all image data: accepted (the image is noise, so it stays large).
    var generator = SystemRandomNumberGenerator()
    let noise = (0..<(1720 * 1720 * 4)).map { _ in UInt8.random(in: 0...255, using: &generator) }
    let provider = CGDataProvider(data: Data(noise) as CFData)!
    let image = CGImage(width: 1720, height: 1720, bitsPerComponent: 8, bitsPerPixel: 32, bytesPerRow: 1720 * 4,
      space: CGColorSpace(name: CGColorSpace.sRGB)!, bitmapInfo: CGBitmapInfo(rawValue: CGImageAlphaInfo.noneSkipLast.rawValue),
      provider: provider, decode: nil, shouldInterpolate: false, intent: .defaultIntent)!
    let data = NSMutableData()
    let destination = CGImageDestinationCreateWithData(data, UTType.png.identifier as CFString, 1, nil)!
    CGImageDestinationAddImage(destination, image, nil)
    CGImageDestinationFinalize(destination)
    let png = data as Data
    try #require(png.count > LocalAPIRequest.maximumBodyBytes && png.count <= EngineImageLimits.maximumImageBytes)
    let request = try openAI([["type": "image_url", "image_url": ["url": visionDataURL(png)]]])
    #expect(request.inference.messages[0].images.first?.data.count == png.count)
    // Beyond 40 MiB the body is refused outright.
    let oversized = Data(count: EngineImageLimits.maximumChatBodyBytes + 1)
    #expect(refusal { try LocalAPIRequest(body: oversized, anthropic: false) }.contains("40 MiB"))
  }

  @Test func textModelsRefuseImages() throws {
    let request = try openAI([["type": "image_url", "image_url": ["url": visionDataURL(visionTestImage())]]]).inference
    #expect(throws: CoreFailure.self) { try EngineVisionLoader.checkImages(request, acceptsImages: false, gguf: false) }
    #expect(throws: CoreFailure.self) { try EngineVisionLoader.checkImages(request, acceptsImages: false, gguf: true) }
    try EngineVisionLoader.checkImages(request, acceptsImages: true, gguf: false)
    let text = try openAI("hi").inference
    try EngineVisionLoader.checkImages(text, acceptsImages: false, gguf: true)
    do { try EngineVisionLoader.checkImages(request, acceptsImages: false, gguf: false) } catch let error as CoreFailure {
      // The agent's image offload recognizes this wording (model-errors.ts IMAGE_REJECTION_PATTERNS).
      #expect(error.message.lowercased().contains("does not support images"))
      #expect(LocalModelServer.status(for: error) == 400)
    }
  }

  @Test func loaderDecision() async throws {
    func assess(_ config: [String: Any], processor: Bool) async throws -> NativeModelReadiness {
      await NativeModelReadiness.assess(try JSONSerialization.data(withJSONObject: config), hasProcessor: processor)
    }
    let text: [String: Any] = ["hidden_size": 64, "num_hidden_layers": 2, "num_attention_heads": 4, "num_key_value_heads": 2,
      "max_position_embeddings": 4096, "vocab_size": 100]
    // A vision-only family (SmolVLM) loads with the vision loader.
    var smol = ["model_type": "smolvlm", "text_config": text, "vision_config": ["hidden_size": 32]] as [String: Any]
    #expect(try await assess(smol, processor: true).loader == .vision)
    smol["model_type"] = "qwen2_5_vl"
    #expect(try await assess(smol.merging(text) { a, _ in a }, processor: true).loader == .vision)
    // A family with a text implementation: vision only with a vision_config and a processor.
    var gemma = text
    gemma["model_type"] = "gemma3"
    #expect(try await assess(gemma, processor: false).loader == .language)
    gemma["vision_config"] = ["hidden_size": 32]
    gemma["text_config"] = text
    #expect(try await assess(gemma, processor: false).loader == .language)
    #expect(try await assess(gemma, processor: true).loader == .vision)
    // Discovery reports vision only for what the engine accepts images for.
    var entry = EngineCatalogEntry(id: "x", name: "x", source: "orvlet", format: "mlx", path: "/x", sizeBytes: 1, quantization: nil)
    entry.capabilities = ["text", "vision", "tools"]
    EngineVisionLoader.adjustCapabilities(&entry, readiness: .init(loader: .language, reason: ""))
    #expect(entry.capabilities == ["text", "tools"])
    EngineVisionLoader.adjustCapabilities(&entry, readiness: .init(loader: .vision, reason: ""))
    #expect(entry.capabilities == ["text", "tools", "vision"])
    entry.kind = "unsupported"
    entry.capabilities = ["text", "vision"]
    EngineVisionLoader.adjustCapabilities(&entry, readiness: .init(loader: nil, reason: ""))
    #expect(entry.capabilities == ["text", "vision"])
  }
}
