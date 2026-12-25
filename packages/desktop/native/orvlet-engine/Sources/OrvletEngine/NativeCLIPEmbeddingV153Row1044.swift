// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import CoreGraphics
import CoreFoundation
import CryptoKit
import Foundation
import MLX
import MLXNN

/// Read-only validation for a local Hugging Face CLIP dual-encoder folder. This is deliberately a
/// separate model family from the engine's text-only MLX Embedders loader.
struct NativeCLIPEmbeddingSelection: Sendable {
  struct Configuration: Sendable {
    let text: CLIPTextConfiguration
    let vision: CLIPTextConfiguration
    let imageSize: Int
    let cropSize: Int
    let patchSize: Int
    let projectionSize: Int
    let imageMean: [Float]
    let imageStd: [Float]
    let checkpointGeometry: HF2000CLIPCheckpoint.Geometry
    let textPooling: HF2000CLIPCheckpoint.TextPooling
  }

  let directory: URL
  let configuration: Configuration
  let identity: String
  let weightBytes: UInt64
  let scratchBytes: UInt64
  let files: [(String, LocalMLXModel.FileIdentity)]

  static func isCandidate(_ directory: URL) -> Bool {
    let url = directory.standardizedFileURL.appendingPathComponent("config.json")
    guard let identity = try? LocalMLXModel.fileIdentity(url), identity.size <= 1 << 20,
      let data = try? Data(contentsOf: url), (try? LocalMLXModel.fileIdentity(url)) == identity,
      let config = try? json(data, name: "config.json") else { return false }
    return config["model_type"] as? String == "clip" && config["architectures"] as? [String] == ["CLIPModel"]
  }

  static func readiness(_ directory: URL) -> NativeModelReadiness? {
    let root = directory.standardizedFileURL
    guard root.isFileURL,
      FileManager.default.fileExists(atPath: root.appendingPathComponent("model.safetensors").path),
      !FileManager.default.fileExists(atPath: root.appendingPathComponent("model.safetensors.index.json").path),
      let configURL = try? LocalMLXModel.fileIdentity(root.appendingPathComponent("config.json")), configURL.size <= 1 << 20,
      let data = try? Data(contentsOf: root.appendingPathComponent("config.json")),
      let config = try? json(data, name: "config.json"), config["model_type"] as? String == "clip",
      config["architectures"] as? [String] == ["CLIPModel"], config["auto_map"] == nil,
      config["quantization_config"] == nil, config["quantization"] == nil,
      FileManager.default.fileExists(atPath: root.appendingPathComponent("preprocessor_config.json").path),
      FileManager.default.fileExists(atPath: root.appendingPathComponent("tokenizer_config.json").path),
      FileManager.default.fileExists(atPath: root.appendingPathComponent("vocab.json").path),
      FileManager.default.fileExists(atPath: root.appendingPathComponent("merges.txt").path) else { return nil }
    return .init(loader: nil,
      reason: "CLIP image/text dual encoder (local safetensors); vectors are projected into the checkpoint's shared space.",
      embeddingCandidate: true, notForChat: true)
  }

  static func inspect(_ directory: URL) async throws -> Self {
    let root = directory.standardizedFileURL
    guard root.isFileURL, root.path.hasPrefix("/") else { throw invalid("Choose a local CLIP model folder.") }
    let required = ["config.json", "preprocessor_config.json", "tokenizer_config.json", "vocab.json", "merges.txt", "model.safetensors"]
      + ["special_tokens_map.json"].filter { FileManager.default.fileExists(atPath: root.appendingPathComponent($0).path) }
    var identities: [(String, LocalMLXModel.FileIdentity)] = []
    var contents: [String: Data] = [:]
    for name in required {
      let url = root.appendingPathComponent(name)
      let before = try LocalMLXModel.fileIdentity(url)
      let limit: UInt64 = name == "model.safetensors" ? 4 << 30 : name == "vocab.json" || name == "merges.txt" ? 16 << 20 : 1 << 20
      guard before.size > 0, before.size <= limit else { throw invalid("CLIP artifact exceeds its safe load bound: \(name).") }
      if name != "model.safetensors" {
        let data = try Data(contentsOf: url)
        guard UInt64(data.count) == before.size, try LocalMLXModel.fileIdentity(url) == before else {
          throw invalid("CLIP files changed during inspection.")
        }
        contents[name] = data
      }
      identities.append((name, before))
    }
    guard !FileManager.default.fileExists(atPath: root.appendingPathComponent("model.safetensors.index.json").path) else {
      throw invalid("Sharded CLIP checkpoints need a separate bounded admission path.")
    }
    let config = try Self.json(contents["config.json"]!, name: "config.json")
    guard config["model_type"] as? String == "clip",
      config["architectures"] as? [String] == ["CLIPModel"],
      config["auto_map"] == nil, config["quantization_config"] == nil, config["quantization"] == nil,
      let textConfig = config["text_config"] as? [String: Any],
      let visionConfig = config["vision_config"] as? [String: Any] else {
      throw invalid("Choose an unquantized CLIPModel with text_config and vision_config; custom-code models are refused.")
    }
    // Validate numbers before the shared constructor's head-dimension division.
    let geometry = try HF2000CLIPCheckpoint.Geometry(config)
    let text = try CLIPTextConfiguration(json: ["text_config": textConfig])
    let vision = try CLIPTextConfiguration(json: ["text_config": visionConfig])
    try Self.validate(text, name: "text")
    try Self.validate(vision, name: "vision")
    guard text.maxPositions == 77 else { throw invalid("This CLIP adapter supports the standard 77-position text context.") }
    let safeTensorFiles = try FileManager.default.contentsOfDirectory(at: root, includingPropertiesForKeys: nil)
      .filter { $0.pathExtension == "safetensors" }
    guard safeTensorFiles.count == 1, safeTensorFiles[0].lastPathComponent == "model.safetensors" else {
      throw invalid("Select one unsharded model.safetensors CLIP checkpoint.")
    }
    let imageSize = try Self.integer(visionConfig, "image_size", range: 16...1024)
    let patchSize = try Self.integer(visionConfig, "patch_size", range: 1...128)
    guard imageSize.isMultiple(of: patchSize) else { throw invalid("The CLIP image size must be divisible by the patch size.") }
    let visionTokens = (imageSize / patchSize) * (imageSize / patchSize) + 1
    guard visionTokens <= 4097 else { throw invalid("This CLIP image resolution needs an unsupported vision attention window.") }
    let projectionSize = try Self.integer(config, "projection_dim", range: 1...4096)
    let preprocessor = try Self.json(contents["preprocessor_config.json"]!, name: "preprocessor_config.json")
    let crop = try Self.size(preprocessor["crop_size"], fallback: imageSize, name: "crop_size")
    let resize = try Self.size(preprocessor["size"], fallback: imageSize, name: "size")
    guard crop == imageSize, resize == imageSize,
      try Self.flag(preprocessor, "do_resize", fallback: true),
      try Self.flag(preprocessor, "do_center_crop", fallback: true),
      try Self.flag(preprocessor, "do_rescale", fallback: true),
      try Self.flag(preprocessor, "do_normalize", fallback: true),
      try Self.flag(preprocessor, "do_convert_rgb", fallback: true),
      try Self.integer(preprocessor, "resample", fallback: 3) == 3,
      abs(try Self.decimal(preprocessor, "rescale_factor", fallback: 1.0 / 255.0) - (1.0 / 255.0)) < 1e-9 else {
      throw invalid("This CLIP image preprocessor needs resize, center crop, RGB, rescale and bicubic normalization support.")
    }
    let mean = try Self.channelValues(preprocessor["image_mean"], fallback: [0.48145466, 0.4578275, 0.40821073], name: "image_mean")
    let std = try Self.channelValues(preprocessor["image_std"], fallback: [0.26862954, 0.26130258, 0.27577711], name: "image_std")
    guard std.allSatisfy({ $0 > 0 }) else { throw invalid("CLIP image standard deviations must be positive.") }
    let tokenizer = try CLIPTokenizer(directory: root, maxLength: text.maxPositions)
    try tokenizer.validateVocabulary(size: text.vocabularySize)
    let pooling = try HF2000CLIPCheckpoint.textPooling(textConfig, vocabulary: text.vocabularySize,
      start: tokenizer.startOfText, end: tokenizer.endOfText, padding: tokenizer.padding)
    let weights = try LocalMLXModel.fileIdentity(root.appendingPathComponent("model.safetensors"))
    try HF2000CLIPCheckpoint.inspectWeights(root.appendingPathComponent("model.safetensors"),
      fileBytes: weights.size, geometry: geometry)
    let activationBytes = try LocalMLXModel.checkedProduct([
      UInt64(visionTokens), UInt64(visionTokens), UInt64(vision.heads), UInt64(max(1, vision.layers)), 16,
    ])
    let scratch = max(UInt64(256 << 20), activationBytes + UInt64(imageSize * imageSize * 3 * 32))
    let digest = try await Self.digest(root: root, identities: identities)
    let result = Self(directory: root, configuration: .init(text: text, vision: vision, imageSize: imageSize,
      cropSize: crop, patchSize: patchSize, projectionSize: projectionSize, imageMean: mean, imageStd: std,
      checkpointGeometry: geometry, textPooling: pooling),
      identity: digest, weightBytes: weights.size, scratchBytes: scratch, files: identities)
    try result.validate()
    return result
  }

  func validate() throws {
    for name in ["special_tokens_map.json"] {
      guard FileManager.default.fileExists(atPath: directory.appendingPathComponent(name).path)
        == files.contains(where: { $0.0 == name }) else {
        throw Self.invalid("CLIP tokenizer artifact set changed. Select and verify the model again.")
      }
    }
    for (name, identity) in files where try LocalMLXModel.fileIdentity(directory.appendingPathComponent(name)) != identity {
      throw Self.invalid("CLIP model changed: \(name). Select and verify the model again.")
    }
  }

  private static func digest(root: URL, identities: [(String, LocalMLXModel.FileIdentity)]) async throws -> String {
    var hasher = SHA256()
    hasher.update(data: Data((NativeCLIPImagePreprocessor.identityVersion + "\0").utf8))
    for (name, identity) in identities.sorted(by: { $0.0 < $1.0 }) {
      let url = root.appendingPathComponent(name)
      guard try LocalMLXModel.fileIdentity(url) == identity else { throw invalid("CLIP files changed while their identity was read.") }
      hasher.update(data: Data((name + "\0" + String(identity.size) + "\0").utf8))
      let handle = try FileHandle(forReadingFrom: url)
      do {
        while let block = try handle.read(upToCount: 4 << 20), !block.isEmpty {
          try Task.checkCancellation()
          hasher.update(data: block)
          await Task.yield()
        }
        try handle.close()
      } catch { try? handle.close(); throw error }
      guard try LocalMLXModel.fileIdentity(url) == identity else { throw invalid("CLIP files changed while their identity was read.") }
    }
    return hasher.finalize().map { String(format: "%02x", $0) }.joined()
  }

  private static func json(_ data: Data, name: String) throws -> [String: Any] {
    guard let object = try? JSONSerialization.jsonObject(with: data), let parsed = object as? [String: Any] else {
      throw invalid("CLIP \(name) is not a JSON object.")
    }
    return parsed
  }

  private static func validate(_ configuration: CLIPTextConfiguration, name: String) throws {
    guard (2...262_144).contains(configuration.vocabularySize),
      (1...4096).contains(configuration.hiddenSize), (1...32_768).contains(configuration.intermediateSize),
      (1...64).contains(configuration.heads), (1...64).contains(configuration.layers),
      (4...1024).contains(configuration.maxPositions), configuration.hiddenSize.isMultiple(of: configuration.heads),
      configuration.layerNormEps.isFinite, configuration.layerNormEps > 0 else {
      throw invalid("The CLIP \(name) transformer geometry is outside the supported bounds.")
    }
  }

  private static func integer(_ object: [String: Any], _ key: String, range: ClosedRange<Int>) throws -> Int {
    guard let number = object[key] as? NSNumber, CFGetTypeID(number) != CFBooleanGetTypeID(),
      number.doubleValue.rounded() == number.doubleValue, range.contains(number.intValue) else {
      throw invalid("Invalid CLIP model geometry: \(key).")
    }
    return number.intValue
  }

  private static func integer(_ object: [String: Any], _ key: String, fallback: Int) throws -> Int {
    guard let raw = object[key] else { return fallback }
    guard let number = raw as? NSNumber, CFGetTypeID(number) != CFBooleanGetTypeID(),
      number.doubleValue.rounded() == number.doubleValue, number.doubleValue >= Double(Int.min),
      number.doubleValue <= Double(Int.max) else { throw invalid("Invalid CLIP image processor \(key).") }
    return number.intValue
  }

  private static func decimal(_ object: [String: Any], _ key: String, fallback: Double) throws -> Double {
    guard let raw = object[key] else { return fallback }
    guard let number = raw as? NSNumber, CFGetTypeID(number) != CFBooleanGetTypeID(), number.doubleValue.isFinite else {
      throw invalid("Invalid CLIP image processor \(key).")
    }
    return number.doubleValue
  }

  private static func flag(_ object: [String: Any], _ key: String, fallback: Bool) throws -> Bool {
    guard let raw = object[key] else { return fallback }
    guard let number = raw as? NSNumber, CFGetTypeID(number) == CFBooleanGetTypeID() else {
      throw invalid("Invalid CLIP image processor \(key).")
    }
    return number.boolValue
  }

  private static func size(_ value: Any?, fallback: Int, name: String) throws -> Int {
    if let number = value as? NSNumber, CFGetTypeID(number) != CFBooleanGetTypeID(),
      number.doubleValue.rounded() == number.doubleValue, (16...1024).contains(number.intValue) { return number.intValue }
    if let object = value as? [String: Any] {
      let candidate = object["shortest_edge"] ?? object["height"]
      guard let number = candidate as? NSNumber, CFGetTypeID(number) != CFBooleanGetTypeID(),
        number.doubleValue.rounded() == number.doubleValue, (16...1024).contains(number.intValue) else {
        throw invalid("Invalid CLIP image processor \(name).")
      }
      if let width = object["width"] as? NSNumber, width.intValue != number.intValue {
        throw invalid("Non-square CLIP image processor \(name) is unsupported.")
      }
      if let height = object["height"] as? NSNumber, height.intValue != number.intValue {
        throw invalid("Non-square CLIP image processor \(name) is unsupported.")
      }
      return number.intValue
    }
    guard value == nil else { throw invalid("Invalid CLIP image processor \(name).") }
    return fallback
  }

  private static func channelValues(_ value: Any?, fallback: [Float], name: String) throws -> [Float] {
    guard let value else { return fallback }
    guard let values = value as? [NSNumber] else { throw invalid("CLIP \(name) must be a three-channel array.") }
    let result = values.map { $0.floatValue }
    guard values.count == 3, values.allSatisfy({ CFGetTypeID($0) != CFBooleanGetTypeID() }),
      result.allSatisfy(\.isFinite) else { throw invalid("CLIP \(name) must have three finite channels.") }
    return result
  }

  static func invalid(_ message: String) -> CoreFailure { .init(code: "invalid_input", message: message) }
}

enum NativeCLIPTextWindows {
  static func split(_ content: [Int], capacity: Int, maximumWindows: Int) throws -> [[Int]] {
    guard capacity > 0, maximumWindows > 0, !content.isEmpty else {
      throw LocalAPIInputError.invalid("CLIP text needs non-empty tokens and a positive window capacity.")
    }
    let count = (content.count + capacity - 1) / capacity
    guard count <= maximumWindows else {
      throw LocalAPIInputError.invalid("This CLIP text exceeds the bounded tokenizer-window limit.")
    }
    return stride(from: 0, to: content.count, by: capacity).map { start in
      Array(content[start ..< min(content.count, start + capacity)])
    }
  }
}

/// CLIP vision tower and both trained projection heads. Text tower modules and tokenizer are shared
/// with the existing diffusion CLIP implementation in `Images/CLIPTextEncoder.swift`.
final class NativeCLIPDualEncoderModel: Module {
  @ModuleInfo(key: "text_model") var textModel: CLIPTextTransformer
  @ModuleInfo(key: "vision_model") var visionModel: NativeCLIPVisionTransformer
  @ModuleInfo(key: "text_projection") var textProjection: Linear
  @ModuleInfo(key: "visual_projection") var visualProjection: Linear
  @ParameterInfo(key: "logit_scale") var logitScale: MLXArray
  private let textPooling: HF2000CLIPCheckpoint.TextPooling

  init(_ selection: NativeCLIPEmbeddingSelection.Configuration) {
    _textModel.wrappedValue = CLIPTextTransformer(selection.text)
    _visionModel.wrappedValue = NativeCLIPVisionTransformer(selection.vision,
      imageSize: selection.imageSize, patchSize: selection.patchSize)
    _textProjection.wrappedValue = Linear(selection.text.hiddenSize, selection.projectionSize, bias: false)
    _visualProjection.wrappedValue = Linear(selection.vision.hiddenSize, selection.projectionSize, bias: false)
    _logitScale.wrappedValue = MLXArray(Float(0))
    textPooling = selection.textPooling
  }

  func textVector(_ input: MLXArray) throws -> MLXArray {
    let length = input.dim(1)
    var hidden = textModel.embeddings.tokenEmbedding(input)
      + textModel.embeddings.positionEmbedding(MLXArray(0 ..< length))[.newAxis]
    let positions = MLXArray(0 ..< length)
    let mask = MLX.which(positions.expandedDimensions(axis: 0) .> positions.expandedDimensions(axis: 1),
      MLXArray(-Float.infinity), MLXArray(Float(0))).asType(hidden.dtype)
    for layer in textModel.encoder.layers { hidden = layer(hidden, mask: mask) }
    hidden = textModel.finalLayerNorm(hidden)
    let tokenIds = input.asArray(Int32.self)
    let position = try textPooling.position(in: tokenIds.map(Int.init))
    let pooled = hidden[0..., position, 0...]
    return textProjection(pooled)
  }

  func imageVector(_ input: MLXArray) -> MLXArray {
    var hidden = visionModel.embeddings(input)
    hidden = visionModel.preLayerNorm(hidden)
    let length = hidden.dim(1)
    let mask = MLXArray.zeros([length, length])
    for layer in visionModel.encoder.layers { hidden = layer(hidden, mask: mask) }
    let pooled = visionModel.postLayerNorm(hidden[0..., 0, 0...])
    return visualProjection(pooled)
  }
}

final class NativeCLIPVisionTransformer: Module {
  @ModuleInfo(key: "embeddings") var embeddings: NativeCLIPVisionEmbeddings
  @ModuleInfo(key: "pre_layrnorm") var preLayerNorm: LayerNorm
  @ModuleInfo(key: "encoder") var encoder: CLIPEncoder
  @ModuleInfo(key: "post_layernorm") var postLayerNorm: LayerNorm

  init(_ configuration: CLIPTextConfiguration, imageSize: Int, patchSize: Int) {
    _embeddings.wrappedValue = NativeCLIPVisionEmbeddings(configuration, imageSize: imageSize, patchSize: patchSize)
    _preLayerNorm.wrappedValue = LayerNorm(dimensions: configuration.hiddenSize, eps: configuration.layerNormEps)
    _encoder.wrappedValue = CLIPEncoder(configuration)
    _postLayerNorm.wrappedValue = LayerNorm(dimensions: configuration.hiddenSize, eps: configuration.layerNormEps)
  }
}

final class NativeCLIPVisionEmbeddings: Module {
  @ModuleInfo(key: "class_embedding") var classEmbedding: Embedding
  @ModuleInfo(key: "patch_embedding") var patchEmbedding: Conv2d
  @ModuleInfo(key: "position_embedding") var positionEmbedding: Embedding
  private let imageSize: Int

  init(_ configuration: CLIPTextConfiguration, imageSize: Int, patchSize: Int) {
    self.imageSize = imageSize
    _classEmbedding.wrappedValue = Embedding(embeddingCount: 1, dimensions: configuration.hiddenSize)
    _patchEmbedding.wrappedValue = Conv2d(inputChannels: 3, outputChannels: configuration.hiddenSize,
      kernelSize: IntOrPair(patchSize), stride: IntOrPair(patchSize), bias: false)
    _positionEmbedding.wrappedValue = Embedding(embeddingCount: (imageSize / patchSize) * (imageSize / patchSize) + 1,
      dimensions: configuration.hiddenSize)
  }

  func callAsFunction(_ image: MLXArray) -> MLXArray {
    let batch = image.dim(0)
    let patchMap = patchEmbedding(image)
    var patches = patchMap.reshaped(batch, -1, patchMap.dim(-1))
    let cls = broadcast(classEmbedding.weight, to: [batch, 1, classEmbedding.weight.dim(-1)])
    patches = MLX.concatenated([cls, patches], axis: 1)
    return patches + positionEmbedding.weight[.newAxis]
  }
}

/// Native CLIP checkpoint loaded from a user-selected local model folder. Both modalities use its
/// real trained projections; returned vectors are finite and L2-normalized.
final class NativeCLIPEmbeddingModel: NativeSentenceEncoder, NativeCLIPClassifyingEncoder, @unchecked Sendable {
  let selection: NativeCLIPEmbeddingSelection
  let model: NativeCLIPDualEncoderModel
  private let resident: NativeMemoryLease
  private let mlxPoolLease: EngineMLXMemoryPool.Lease
  private let governor: EngineGovernor
  private let tokenizer: CLIPTokenizer
  let lock = NSLock()
  let dimensions: Int
  var multimodalIdentity: String { "sha256:" + selection.identity }

  private init(selection: NativeCLIPEmbeddingSelection, model: NativeCLIPDualEncoderModel,
    resident: NativeMemoryLease, governor: EngineGovernor, tokenizer: CLIPTokenizer, mlxPoolLease: EngineMLXMemoryPool.Lease) {
    self.selection = selection; self.model = model; self.resident = resident; self.governor = governor
    self.mlxPoolLease = mlxPoolLease
    self.tokenizer = tokenizer; dimensions = selection.configuration.projectionSize
  }

  static func load(_ selection: NativeCLIPEmbeddingSelection, core: EngineGovernor) async throws -> Self {
    try Task.checkCancellation(); try selection.validate()
    let resident = try core.reserveModelMemory(.init(weightsBytes: selection.weightBytes, overheadBytes: 256 << 20),
      job: UUID().uuidString)
    let scratch = try core.reserveModelMemory(.init(scratchBytes: selection.scratchBytes), job: UUID().uuidString)
    defer { withExtendedLifetime(scratch) {} }
    let mlxPoolLease = EngineMLXMemoryPool.shared.acquire()
    defer { withExtendedLifetime(mlxPoolLease) {} }
    let model = withRandomState(MLXRandom.RandomState(seed: 0)) {
      NativeCLIPDualEncoderModel(selection.configuration)
    }
    var values: [String: MLXArray] = [:]
    let file = selection.directory.appendingPathComponent("model.safetensors")
    for (rawKey, rawValue) in try MLX.loadArrays(url: file) {
      if HF2000CLIPCheckpoint.positionBuffers(selection.configuration.checkpointGeometry)[rawKey] != nil { continue }
      var key = rawKey, value = rawValue
      if rawKey == "vision_model.embeddings.class_embedding" {
        key += ".weight"
        value = value.reshaped(1, value.dim(0))
      }
      if rawKey == "vision_model.embeddings.patch_embedding.weight" {
        let size = selection.configuration.patchSize
        let channels = selection.configuration.vision.hiddenSize
        if value.shape == [channels, 3, size, size] { value = value.transposed(0, 2, 3, 1) }
        else if value.shape != [channels, size, size, 3] { throw NativeCLIPEmbeddingSelection.invalid("CLIP patch weights do not match the configured vision model.") }
      }
      guard rawKey.hasPrefix("text_model.") || rawKey.hasPrefix("vision_model.")
        || rawKey == "text_projection.weight" || rawKey == "visual_projection.weight" || rawKey == "logit_scale" else {
        throw NativeCLIPEmbeddingSelection.invalid("This CLIP checkpoint contains an unsupported tensor: \(rawKey).")
      }
      values[key] = value
    }
    do {
      try model.update(parameters: ModuleParameters.unflattened(values), verify: [.all])
    } catch {
      throw CoreFailure(code: "invalid_input", message: "The CLIP safetensors do not match their declared dual-encoder architecture.")
    }
    eval(model)
    try selection.validate(); try Task.checkCancellation()
    return Self(selection: selection, model: model, resident: resident, governor: core,
      tokenizer: try CLIPTokenizer(directory: selection.directory, maxLength: selection.configuration.text.maxPositions),
      mlxPoolLease: mlxPoolLease)
  }

  /// Text vectors: the checkpoint content digest, its text pooling and window, and the pinned runtime.
  func compatibilityIdentity(policy: NativeEmbeddingInputPolicy, contextTokens: Int?, checkpoint: Bool) -> KnowledgeEmbeddingIdentity? {
    guard !checkpoint else { return nil }
    let positions = selection.configuration.text.maxPositions
    let identity = KnowledgeEmbeddingIdentity(provider: "mlx-swift-clip-text-embedding-v1", model: selection.identity, language: "und",
      revision: 1, dimension: dimensions, systemVersion: NativeEmbeddingRuntime.mlx, strategy: "\(selection.configuration.textPooling)",
      normalization: "l2-v1", pipeline: "clip-text/positions\(positions)/token-weighted-window-mean")
    return policy.identity(identity, contextTokens: contextTokens.map { min($0, positions) })
  }

  func sentenceVector(_ text: String, policy: NativeEmbeddingInputPolicy, contextTokens: Int?) async throws
    -> (vector: [Double], promptTokens: Int)? {
    let clean = text.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !clean.isEmpty else { return nil }
    guard clean.utf8.count <= 65_536 else { throw LocalAPIInputError.invalid("CLIP text input exceeds 65,536 UTF-8 bytes.") }
    let tokens = try tokenizer.encodeUnbounded(clean)
    let width = min(contextTokens ?? selection.configuration.text.maxPositions, selection.configuration.text.maxPositions)
    guard width >= 4 else { throw LocalAPIInputError.invalid("This CLIP encoder needs at least four text positions.") }
    let content = Array(tokens.dropFirst().dropLast())
    let perWindow = width - 2
    let count = try policy.tokenCount(content.count, capacity: perWindow)
    let bounded = Array(content.prefix(count))
    guard !content.isEmpty else { throw LocalAPIInputError.invalid("CLIP text input contains no supported tokens.") }
    let windows = try NativeCLIPTextWindows.split(bounded, capacity: perWindow,
      maximumWindows: LocalMultimodalEmbeddingRequest.maximumTextWindows)
    let scratch = try governor.reserveModelMemory(.init(scratchBytes: selection.scratchBytes), job: UUID().uuidString)
    defer { withExtendedLifetime((resident, scratch, mlxPoolLease)) {} }
    try selection.validate(); try Task.checkCancellation()
    return try lock.withLock {
      var total = [Double](repeating: 0, count: dimensions)
      var weightedTokens = 0
      for chunk in windows {
        try Task.checkCancellation()
        let ids = [tokenizer.startOfText] + chunk + [tokenizer.endOfText]
        let output = try model.textVector(MLXArray(ids.map(Int32.init)).reshaped(1, ids.count))
        let vector = try Self.normalized(output)
        let weight = max(1, chunk.count)
        for index in total.indices { total[index] += vector[index] * Double(weight) }
        weightedTokens += weight
      }
      let norm = sqrt(total.reduce(0) { $0 + $1 * $1 })
      guard norm.isFinite, norm > 1e-10 else { throw NativeEmbeddingSelection.invalid("CLIP returned an empty text vector.") }
      try selection.validate(); try Task.checkCancellation()
      return (total.map { $0 / norm }, min(content.count, count) + 2 * windows.count)
    }
  }

  func multimodalVector(_ input: LocalMultimodalEmbeddingInput, maximumTextWindows: Int) async throws
    -> (vector: [Double], promptTokens: Int, textWindows: Int) {
    try selection.validate(); try Task.checkCancellation()
    var scratchBytes = selection.scratchBytes
    if case .image(let image) = input.content {
      scratchBytes += try NativeCLIPImagePreprocessor.workingBytes(width: image.sourceWidth,
        height: image.sourceHeight, size: selection.configuration.imageSize)
    }
    let scratch = try governor.reserveModelMemory(.init(scratchBytes: scratchBytes), job: UUID().uuidString)
    defer { withExtendedLifetime((resident, scratch, mlxPoolLease)) {} }
    return try lock.withLock {
      switch input.content {
      case .text(let value):
        let clean = value.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !clean.isEmpty, clean.utf8.count <= 65_536 else {
          throw LocalAPIInputError.invalid("Embedding text must contain 1–65,536 UTF-8 bytes.")
        }
        let ids = try tokenizer.encodeUnbounded(clean)
        let content = Array(ids.dropFirst().dropLast())
        let perWindow = selection.configuration.text.maxPositions - 2
        let windows = try NativeCLIPTextWindows.split(content, capacity: perWindow, maximumWindows: maximumTextWindows)
        var total = [Double](repeating: 0, count: dimensions), tokens = 0
        for chunk in windows {
          try Task.checkCancellation()
          let sequence = [tokenizer.startOfText] + chunk + [tokenizer.endOfText]
          let output = try model.textVector(MLXArray(sequence.map(Int32.init)).reshaped(1, sequence.count))
          let vector = try Self.normalized(output), weight = max(1, chunk.count)
          for index in total.indices { total[index] += vector[index] * Double(weight) }
          tokens += sequence.count
        }
        let norm = sqrt(total.reduce(0) { $0 + $1 * $1 })
        guard norm.isFinite, norm > 1e-10 else { throw NativeCLIPEmbeddingSelection.invalid("CLIP returned an empty text vector.") }
        return (total.map { $0 / norm }, tokens, windows.count)
      case .image(let image):
        let pixels = try NativeCLIPImagePreprocessor.tensor(image, configuration: selection.configuration)
        let output = model.imageVector(pixels)
        try selection.validate(); try Task.checkCancellation()
        return (try Self.normalized(output), 0, 0)
      }
    }
  }

  func classifyImage(_ image: LocalImageInput, labels: [String]) async throws -> NativeCLIPClassification {
    try selection.validate(); try Task.checkCancellation()
    guard (2...LocalCLIPClassificationRequest.maximumLabels).contains(labels.count),
      labels.allSatisfy({ !$0.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty && $0.utf8.count <= LocalCLIPClassificationRequest.maximumLabelBytes }),
      labels.reduce(0, { $0 + $1.utf8.count }) <= LocalCLIPClassificationRequest.maximumCombinedLabelBytes,
      image.data.count <= LocalCLIPClassificationRequest.maximumImageBytes else {
      throw LocalAPIInputError.invalid("Classification needs one bounded image and 2–64 complete label prompts.")
    }
    let sequences = try labels.map { label -> [Int] in
      let ids = try tokenizer.encodeUnbounded(label)
      guard (2...selection.configuration.text.maxPositions).contains(ids.count) else {
        throw LocalAPIInputError.invalid("Each classification prompt must fit the original \(selection.configuration.text.maxPositions)-token CLIP window, including its start and end tokens. Shorten the prompt.")
      }
      return ids
    }
    let scratchBytes = selection.scratchBytes
      + (try NativeCLIPImagePreprocessor.workingBytes(width: image.sourceWidth, height: image.sourceHeight,
        size: selection.configuration.imageSize)) + UInt64(labels.count * dimensions * MemoryLayout<Float>.size * 2)
    let scratch = try governor.reserveModelMemory(.init(scratchBytes: scratchBytes), job: UUID().uuidString)
    defer { withExtendedLifetime((resident, scratch, mlxPoolLease)) {} }
    return try lock.withLock {
      var textVectors: [MLXArray] = []
      for ids in sequences {
        try Task.checkCancellation()
        let vector = try model.textVector(MLXArray(ids.map(Int32.init)).reshaped(1, ids.count))
        // Complete one tower before retaining its vector so the admitted scratch stays bounded.
        eval(vector)
        try Task.checkCancellation()
        textVectors.append(vector)
      }
      try Task.checkCancellation()
      let projectedText = MLX.concatenated(textVectors, axis: 0)
      let text = projectedText / sqrt(sum(projectedText * projectedText, axis: -1, keepDims: true))
      let pixels = try NativeCLIPImagePreprocessor.tensor(image, configuration: selection.configuration)
      let projected = model.imageVector(pixels)
      let imageVector = projected / sqrt(sum(projected * projected, axis: -1, keepDims: true))
      let logits = matmul(imageVector, text.transposed()) * exp(model.logitScale)
      let probabilities = softmax(logits, axis: -1)
      eval(logits, probabilities)
      try selection.validate(); try Task.checkCancellation()
      return NativeCLIPClassification(logits: logits.asArray(Float.self).map(Double.init),
        probabilities: probabilities.asArray(Float.self).map(Double.init), labelInputIDs: sequences,
        logitScale: Double(model.logitScale.item(Float.self)))
    }
  }

  private static func normalized(_ array: MLXArray) throws -> [Double] {
    eval(array)
    let values = array.asArray(Float.self).map(Double.init)
    guard values.count > 0, values.allSatisfy({ $0.isFinite }) else {
      throw CoreFailure(code: "provider_failure", message: "The CLIP model returned non-finite values.")
    }
    let norm = sqrt(values.reduce(0) { $0 + $1 * $1 })
    guard norm.isFinite, norm > 1e-10 else { throw CoreFailure(code: "provider_failure", message: "The CLIP model returned an empty vector.") }
    return values.map { $0 / norm }
  }
}
