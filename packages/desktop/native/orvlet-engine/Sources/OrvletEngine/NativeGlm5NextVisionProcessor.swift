// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Adapted from Osaurus vmlx-swift Glm5Next (MIT); see THIRD-PARTY-NOTICES.md.
// Modified by Orvlet: config-checked processor, media splice, vision-loader registration.

import AVFoundation
import CoreImage
import Foundation
import MLX
import MLXLMCommon
import MLXVLM

// MARK: - Media prefill

extension NativeGlm5NextModel: VLMModel, VLMImageFeatureStoreAttaching {}

extension NativeGlm5NextModel {
  /// Runs the tower once per grid, writes its rows onto the placeholders and
  /// prefills the decoder over the spliced embeddings in chunks.
  func prepareMedia(
    _ input: LMInput, tower: NativeGlm5NextVisionTower, cache: [KVCache], prefill: PrefillParameters
  ) throws -> PrepareResult {
    let tokens = input.text.tokens
    guard tokens.ndim == 1 || (tokens.ndim == 2 && tokens.dim(0) == 1), input.text.mask == nil,
      cache.allSatisfy({ $0.offset == 0 })
    else {
      throw CoreFailure(code: "invalid_input", message: "GLM 5 media input must be one uncached prompt.")
    }
    let ids = tokens.reshaped(1, -1)
    let dtype = tower.patchEmbed.proj.weight.dtype
    func encode(_ pixels: MLXArray?, _ grids: [THW]?) throws -> MLXArray? {
      guard let pixels else { return nil }
      guard let grids, !grids.isEmpty, grids.map(\.product).reduce(0, +) == pixels.dim(0) else {
        throw CoreFailure(code: "invalid_input", message: "The GLM 5 media patches do not match their grids.")
      }
      var offset = 0
      let encoded = try grids.map { grid -> MLXArray in
        defer { offset += grid.product }
        let patches = pixels[offset..<(offset + grid.product)].asType(dtype)
        // One entry per grid: the tower encodes each grid independently.
        guard let store = imageFeatureStore else { return try tower(patches, grid: grid) }
        return try store.features(
          pixels: patches, context: "glm5_next:\(grid.t)x\(grid.h)x\(grid.w)", featureDType: dtype
        ) { try tower(patches, grid: grid) }
      }
      return encoded.count == 1 ? encoded[0] : concatenated(encoded, axis: 0)
    }
    let embeddings = try Self.splice(
      ids: ids.reshaped(-1).asArray(Int.self), embeddings: text.embedding(ids),
      image: (tower.contract.imageTokenId, try encode(input.image?.pixels, input.image?.frames)),
      video: (tower.contract.videoTokenId, try encode(input.video?.pixels, input.video?.frames)))
    let total = embeddings.dim(1)
    let processed = try prefill.forEachChunk(total: total, reserving: 1) { range in
      _ = hiddenStates(embeddings[0..., range], cache: cache.isEmpty ? nil : cache)
      asyncEval(cache)
    }
    if processed > 0 { eval(cache) }
    let last = hiddenStates(embeddings[0..., processed...], cache: cache.isEmpty ? nil : cache)
    prefill.progress?(total, total)
    return .logits(LMOutput(logits: head(last[0..., (last.dim(1) - 1)..., 0...])))
  }

  /// Writes each kind's feature rows onto its own placeholder ids in order;
  /// begin/end markers keep their embeddings. Counts must match exactly.
  static func splice(
    ids: [Int], embeddings: MLXArray, image: (Int, MLXArray?), video: (Int?, MLXArray?)
  ) throws -> MLXArray {
    var result = embeddings
    for (token, features) in [(Optional(image.0), image.1), video] {
      let positions = token.map { token in ids.indices.filter { ids[$0] == token } } ?? []
      let rows = features?.dim(0) ?? 0
      guard positions.count == rows, features == nil || token != nil else {
        throw CoreFailure(
          code: "invalid_input",
          message: "The prompt reserves \(positions.count) GLM 5 media positions but the vision tower produced \(rows).")
      }
      guard let features, !positions.isEmpty else { continue }
      result[0..., MLXArray(positions.map(Int32.init)), 0...] = features.asType(result.dtype)[.newAxis]
    }
    return result
  }
}

// MARK: - Processor configuration and math

/// One half (`image_processor` / `video_processor`) of the processor config.
struct NativeGlm5NextImageProcessing: Sendable, Equatable {
  let mean: [Float]
  let std: [Float]
  let patchSize: Int
  let mergeSize: Int
  let temporalPatchSize: Int
  let minImageTokens: Int
  let maxImageTokens: Int

  var factor: Int { patchSize * mergeSize }
  var pixelsPerToken: Int { factor * factor }

  init(_ o: [String: Any]) throws {
    func int(_ name: String) throws -> Int {
      guard let value = (o[name] as? NSNumber)?.intValue, value > 0, value <= 1 << 24 else {
        throw CoreFailure(code: "invalid_model", message: "The GLM 5 processor config requires a positive \(name).")
      }
      return value
    }
    func triple(_ name: String) throws -> [Float] {
      guard let values = o[name] as? [NSNumber], values.count == 3 else {
        throw CoreFailure(code: "invalid_model", message: "The GLM 5 processor config requires three \(name) values.")
      }
      return values.map { $0.floatValue }
    }
    mean = try triple("image_mean")
    std = try triple("image_std")
    patchSize = try int("patch_size")
    mergeSize = try int("merge_size")
    temporalPatchSize = try int("temporal_patch_size")
    minImageTokens = try int("min_image_tokens")
    maxImageTokens = try int("max_image_tokens")
    guard std.allSatisfy({ $0 > 0 }), minImageTokens <= maxImageTokens else {
      throw CoreFailure(code: "invalid_model", message: "The GLM 5 processor config is not admitted.")
    }
  }

  /// `smart_resize` for one image with the token budget converted to pixels.
  func targetSize(height: Int, width: Int) throws -> (height: Int, width: Int) {
    try Self.targetSize(
      height: height, width: width, factor: factor,
      minPixels: minImageTokens * pixelsPerToken, maxPixels: maxImageTokens * pixelsPerToken)
  }

  static func targetSize(height: Int, width: Int, factor: Int, minPixels: Int, maxPixels: Int) throws
    -> (height: Int, width: Int)
  {
    guard height >= factor, width >= factor, max(height, width) / min(height, width) <= 200 else {
      throw CoreFailure(
        code: "invalid_input",
        message: "GLM 5 images must be at least \(factor) pixels on each side with an aspect ratio under 200.")
    }
    // Python `round` (half to even), as Hugging Face `smart_resize` computes it.
    var h = max(factor, Int((Double(height) / Double(factor)).rounded(.toNearestOrEven)) * factor)
    var w = max(factor, Int((Double(width) / Double(factor)).rounded(.toNearestOrEven)) * factor)
    if h * w > maxPixels {
      let beta = (Double(height * width) / Double(maxPixels)).squareRoot()
      h = Int((Double(height) / beta / Double(factor)).rounded(.down)) * factor
      w = Int((Double(width) / beta / Double(factor)).rounded(.down)) * factor
    } else if h * w < minPixels {
      let beta = (Double(minPixels) / Double(height * width)).squareRoot()
      h = Int((Double(height) * beta / Double(factor)).rounded(.up)) * factor
      w = Int((Double(width) * beta / Double(factor)).rounded(.up)) * factor
    }
    guard h > 0, w > 0 else {
      throw CoreFailure(code: "invalid_input", message: "This image cannot be resized for GLM 5.")
    }
    return (h, w)
  }

  /// Video `smart_resize`: the largest aligned frame whose whole-clip pixel
  /// count fits the clip's token budget.
  static func videoCanvas(
    frameCount: Int, height: Int, width: Int, temporalFactor: Int, factor: Int, minTokens: Int, maxTokens: Int
  ) -> (height: Int, width: Int) {
    let perToken = temporalFactor * factor * factor
    let minPixels = minTokens * perToken, maxPixels = maxTokens * perToken
    func align(_ value: Int) -> Int { Int((Double(value) / Double(factor)).rounded(.up)) * factor }
    let frames = max(temporalFactor, Int((Double(frameCount) / Double(temporalFactor)).rounded(.toNearestOrEven)) * temporalFactor)
    var h = align(height), w = align(width)
    if frames * h * w < minPixels, frameCount > 0, height > 0, width > 0 {
      let scale = (Double(minPixels) / Double(frameCount * height * width)).squareRoot()
      h = align(max(1, Int((Double(height) * scale).rounded(.up))))
      w = align(max(1, Int((Double(width) * scale).rounded(.up))))
    }
    guard frames * h * w > maxPixels else { return (h, w) }
    var low = 1, high = height, best = (height: factor, width: factor)
    while low <= high {
      let content = (low + high) / 2
      let contentWidth = max(1, Int((Double(width) * Double(content) / Double(height)).rounded(.down)))
      let candidate = (height: align(content), width: align(contentWidth))
      if frames * candidate.height * candidate.width <= maxPixels {
        best = candidate
        low = content + 1
      } else {
        high = content - 1
      }
    }
    return best
  }

  /// Frames `[F, C, H, W]` (padded by repeating the last to whole temporal
  /// patches) to block-major rows `[t*h*w, C*T*p*p]` and their grid.
  static func patchify(_ frames: MLXArray, patchSize p: Int, mergeSize m: Int, temporalPatchSize tp: Int) throws
    -> (MLXArray, THW)
  {
    var x = frames
    let height = x.dim(2), width = x.dim(3), channels = x.dim(1)
    guard x.ndim == 4, height.isMultiple(of: p * m), width.isMultiple(of: p * m) else {
      throw CoreFailure(code: "invalid_input", message: "GLM 5 frames do not align with the patch grid.")
    }
    if !x.dim(0).isMultiple(of: tp) {
      x = concatenated([x, tiled(x[(x.dim(0) - 1)...], repetitions: [tp - x.dim(0) % tp, 1, 1, 1])])
    }
    let t = x.dim(0) / tp, h = height / p, w = width / p
    x = x.reshaped(t, tp, channels, h / m, m, p, w / m, m, p).transposed(0, 3, 6, 4, 7, 2, 1, 5, 8)
    return (x.reshaped(t * h * w, channels * tp * p * p), THW(t, h, w))
  }

  static func timestampMarkup(_ seconds: Double) -> String { String(format: "%.1f seconds", seconds) }
}

/// Glm5NextProcessor: chat template, per-image grids, placeholder expansion;
/// a video becomes one image block per temporal patch followed by its
/// timestamp, as the reference processor writes it.
struct NativeGlm5NextProcessor: UserInputProcessor {
  static let processorType = "Glm5NextProcessor"
  static let maxFrames = 2048

  let image: NativeGlm5NextImageProcessing
  let video: NativeGlm5NextImageProcessing
  let fps: Double
  let tokenizer: any Tokenizer
  let imageToken: Int
  let imageStart: Int?
  let imageEnd: Int?
  let videoToken: Int?

  init(configuration data: Data, tokenizer: any Tokenizer) throws {
    guard let root = try JSONSerialization.jsonObject(with: data) as? [String: Any] else {
      throw CoreFailure(code: "invalid_model", message: "The GLM 5 processor config is not a JSON object.")
    }
    let imageHalf = root["image_processor"] as? [String: Any] ?? root
    let videoHalf = root["video_processor"] as? [String: Any]
    image = try NativeGlm5NextImageProcessing(imageHalf)
    video = try videoHalf.map(NativeGlm5NextImageProcessing.init) ?? image
    let declared = (videoHalf?["fps"] as? NSNumber)?.doubleValue ?? 2
    guard declared.isFinite, declared > 0, declared <= 60 else {
      throw CoreFailure(code: "invalid_model", message: "The GLM 5 video fps is not admitted.")
    }
    fps = declared
    guard let token = tokenizer.convertTokenToId("<|image|>") else {
      throw CoreFailure(code: "invalid_model", message: "This tokenizer has no GLM 5 <|image|> token.")
    }
    self.tokenizer = tokenizer
    imageToken = token
    imageStart = tokenizer.convertTokenToId("<|begin_of_image|>")
    imageEnd = tokenizer.convertTokenToId("<|end_of_image|>")
    videoToken = tokenizer.convertTokenToId("<|video|>")
  }

  private func pixels(_ source: CIImage, height: Int, width: Int, _ config: NativeGlm5NextImageProcessing) -> MLXArray {
    var processed = MediaProcessing.inSRGBToneCurveSpace(source)
    processed = MediaProcessing.resampleBicubic(processed, to: CGSize(width: width, height: height))
    let m = config.mean.map { CGFloat($0) }, s = config.std.map { CGFloat($0) }
    processed = MediaProcessing.normalize(processed, mean: (m[0], m[1], m[2]), std: (s[0], s[1], s[2]))
    return MediaProcessing.asMLXArray(processed)
  }

  /// Expands the template's single placeholders, in conversation order.
  static func expand(_ tokens: [Int], token: Int, with replacements: [[Int]]) throws -> [Int] {
    guard tokens.filter({ $0 == token }).count == replacements.count else {
      throw CoreFailure(code: "invalid_input", message: "The GLM 5 prompt has a different number of media placeholders than attachments.")
    }
    var next = replacements.makeIterator()
    return tokens.flatMap { $0 == token ? next.next()! : [$0] }
  }

  func prepare(input: UserInput) async throws -> LMInput {
    let messages = NativeGlm5NextMessageGenerator().generate(from: input)
    var prompt = try tokenizer.applyChatTemplate(
      messages: messages, tools: input.tools, additionalContext: input.additionalContext)
    guard input.images.isEmpty || input.videos.isEmpty, input.videos.count <= 1 else {
      throw CoreFailure(code: "unavailable_capability", message: "GLM 5 accepts images or one video per request, not both.")
    }
    if let clip = input.videos.first {
      guard let videoToken else {
        throw CoreFailure(code: "unavailable_capability", message: "This GLM 5 tokenizer has no <|video|> token.")
      }
      let (patches, grids, seconds) = try await preprocess(video: clip)
      var block: [Int] = []
      for (grid, second) in zip(grids, seconds) {
        block += [imageStart].compactMap { $0 }
        block += Array(repeating: imageToken, count: grid.product / (video.mergeSize * video.mergeSize))
        block += [imageEnd].compactMap { $0 }
        block += tokenizer.encode(text: NativeGlm5NextImageProcessing.timestampMarkup(second), addSpecialTokens: false)
      }
      prompt = try Self.expand(prompt, token: videoToken, with: [block])
      return LMInput(text: .init(tokens: MLXArray(prompt.map(Int32.init))), image: .init(pixels: patches, frames: grids))
    }
    guard !input.images.isEmpty else { return LMInput(tokens: MLXArray(prompt.map(Int32.init))) }
    var patches: [MLXArray] = [], grids: [THW] = [], runs: [[Int]] = []
    for attachment in input.images {
      let source = try attachment.asCIImage()
      let (h, w) = try image.targetSize(height: Int(source.extent.height), width: Int(source.extent.width))
      let frame = pixels(source, height: h, width: w, image)
      let (rows, grid) = try NativeGlm5NextImageProcessing.patchify(
        tiled(frame, repetitions: [image.temporalPatchSize, 1, 1, 1]), patchSize: image.patchSize,
        mergeSize: image.mergeSize, temporalPatchSize: image.temporalPatchSize)
      patches.append(rows)
      grids.append(grid)
      runs.append(Array(repeating: imageToken, count: grid.product / (image.mergeSize * image.mergeSize)))
    }
    prompt = try Self.expand(prompt, token: imageToken, with: runs)
    return LMInput(
      text: .init(tokens: MLXArray(prompt.map(Int32.init))),
      image: .init(pixels: patches.count == 1 ? patches[0] : concatenated(patches, axis: 0), frames: grids))
  }

  /// Samples at `fps`, sizes every frame against the whole-clip budget and
  /// patchifies each temporal patch on its own (`t == 1` grids).
  private func preprocess(video clip: UserInput.Video) async throws -> (MLXArray, [THW], [Double]) {
    func metadata(_ asset: AVAsset) async throws -> (Double, CGSize) {
      let duration = try await CMTimeGetSeconds(asset.load(.duration))
      let size = try await asset.loadTracks(withMediaType: .video).first?.load(.naturalSize) ?? .zero
      return (duration, size)
    }
    let duration: Double, natural: CGSize
    switch clip.source {
    case .frames(let frames):
      guard let first = frames.first, let last = frames.last else {
        throw CoreFailure(code: "invalid_input", message: "The video has no frames.")
      }
      duration = CMTimeGetSeconds(last.timeStamp - first.timeStamp)
      natural = try first.image.asCIImage().extent.size
    case .avAsset(let asset): (duration, natural) = try await metadata(asset)
    case .url(let url): (duration, natural) = try await metadata(AVURLAsset(url: url))
    }
    let sampled = min(Self.maxFrames, max(1, Int((duration * fps).rounded(.down))))
    let canvas = NativeGlm5NextImageProcessing.videoCanvas(
      frameCount: sampled, height: Int(natural.height), width: Int(natural.width),
      temporalFactor: video.temporalPatchSize, factor: video.factor,
      minTokens: video.minImageTokens, maxTokens: video.maxImageTokens)
    let config = video
    let sequence = try await MediaProcessing.asProcessedSequence(
      clip, targetFPS: { [fps] _ in fps }, maxFrames: Self.maxFrames
    ) { frame in
      var processed = MediaProcessing.inSRGBToneCurveSpace(try frame.image.asCIImage())
      processed = MediaProcessing.resampleBicubic(processed, to: CGSize(width: canvas.width, height: canvas.height))
      let m = config.mean.map { CGFloat($0) }, s = config.std.map { CGFloat($0) }
      processed = MediaProcessing.normalize(processed, mean: (m[0], m[1], m[2]), std: (s[0], s[1], s[2]))
      return .init(image: .ciImage(processed), timeStamp: frame.timeStamp)
    }
    guard !sequence.frames.isEmpty else {
      throw CoreFailure(code: "invalid_input", message: "The video decoded to no frames.")
    }
    var chunks: [MLXArray] = [], grids: [THW] = [], seconds: [Double] = []
    for start in stride(from: 0, to: sequence.frames.count, by: config.temporalPatchSize) {
      let slice = concatenated(Array(sequence.frames[start..<min(start + config.temporalPatchSize, sequence.frames.count)]))
      let (rows, grid) = try NativeGlm5NextImageProcessing.patchify(
        slice, patchSize: config.patchSize, mergeSize: config.mergeSize, temporalPatchSize: config.temporalPatchSize)
      chunks.append(rows)
      grids.append(grid)
      seconds.append(CMTimeGetSeconds(sequence.timestamps[min(start, sequence.timestamps.count - 1)]))
    }
    return (concatenated(chunks), grids, seconds)
  }
}

/// Emits the media items the GLM 5 template renders (`image` / `video`).
struct NativeGlm5NextMessageGenerator: MessageGenerator {
  func generate(message: Chat.Message) -> MLXLMCommon.Message {
    var result: MLXLMCommon.Message = [
      "role": message.role.rawValue,
      "content": [["type": "text", "text": message.content]]
        + message.images.map { _ in ["type": "image"] } + message.videos.map { _ in ["type": "video"] },
    ]
    addToolMetadata(to: &result, for: message)
    return result
  }
}

// MARK: - Vision loader registration

/// Registers glm5_next with the linked MLXVLM registries (model, processor
/// class and a processor-type resolver) once, and routes vision loads
/// through the same directory preflight as text loads.
enum NativeGlm5NextVisionRegistration {
  private static let registration = Task {
    await VLMTypeRegistry.shared.registerModelType(NativeGlm5NextContract.modelType) { data in
      precondition(orvletJANGHOwnedQuantizationRevision == 1)
      return try NativeGlm5NextModel.make(
        configuration: data, prepared: NativeGlm5NextPreflight.prepared, vision: true)
    }
    await VLMProcessorTypeRegistry.shared.registerProcessorType(NativeGlm5NextProcessor.processorType) {
      try NativeGlm5NextProcessor(configuration: $0, tokenizer: $1)
    }
    VLMProcessorLoadingRegistry.shared.register(
      ModelTypeProcessorResolver(processorTypes: [NativeGlm5NextContract.modelType: NativeGlm5NextProcessor.processorType]))
  }

  static func register() async { await registration.value }

  /// `.vision` only for a glm5_next folder with processor files and a
  /// declared, reviewed tower; everything else stays with the text loader.
  static func readiness(family: String, data: Data, hasProcessor: Bool) async -> NativeModelReadiness? {
    guard family == NativeGlm5NextContract.modelType, hasProcessor,
      let text = try? NativeGlm5NextContract(data: data),
      (try? NativeGlm5NextVisionContract.declared(in: data, textHiddenSize: text.hiddenSize)) != nil
    else { return nil }
    await register()
    return .init(loader: .vision, reason: "MLX vision model: accepts images and text. Files and memory are checked when loading.")
  }

  /// The container for a glm5_next vision load, or nil for other families.
  static func load(_ model: LocalMLXModel) async throws -> ModelContainer? {
    let config = HubModelFiles.json(model.directory.appendingPathComponent("config.json"))
    guard config?["model_type"] as? String == NativeGlm5NextContract.modelType else { return nil }
    await register()
    return try await NativeGlm5NextPreflight.loading(directory: model.directory) {
      ModelContainer(context: try await VLMModelFactory.shared._load(
        configuration: model.loadConfiguration.resolved,
        tokenizerLoader: NativeMLXTokenizerLoader(
          templates: model.chatTemplate?.sources, isolated: model.chatTemplate?.custom == true)))
    }
  }
}
