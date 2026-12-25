// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Diffusion adapter training, part 1: settings, the licensed dataset, image decoding, the base-model
// fingerprint and the adapter artifact format (specs/diffusion-adapter-training-row-1559.md).
// Foundation, CoreGraphics and CryptoKit only, so most of it is unit-tested without a GPU.

import CoreGraphics
import CryptoKit
import Foundation
import ImageIO

enum DiffusionAdapterMode: String, Codable, Sendable, Equatable {
  case caption
  case pairedEdit = "paired-edit"
}

/// Everything that determines one training run. Saved verbatim as `settings.json`.
struct DiffusionAdapterSettingsRow1559: Codable, Sendable, Equatable {
  var mode: DiffusionAdapterMode = .caption
  var rank: Int = 4
  var alpha: Float = 4
  var steps: Int = 100
  var batchSize: Int = 1
  var learningRate: Float = 1e-4
  var warmupSteps: Int = 10
  var resolution: Int = 256
  var seed: UInt64 = 1
  var strength: Float = 0.75
  var guidance: Float = 7.5
  var captionDropout: Float = 0.1
  var previewSteps: Int = 20

  /// Square training size in pixels: a multiple of 64 from 64 to 512 (and of the pipeline's size multiple).
  static let resolutions: Set<Int> = Set(stride(from: 64, through: 512, by: 64))

  func validate() throws {
    func bad(_ message: String) -> CoreFailure { CoreFailure(code: "invalid_input", message: message) }
    guard (1 ... 64).contains(rank) else { throw bad("--rank must be from 1 to 64.") }
    guard alpha.isFinite, (0.25 ... 128).contains(alpha) else { throw bad("--alpha must be from 0.25 to 128.") }
    guard (1 ... 20_000).contains(steps) else { throw bad("--steps must be from 1 to 20000.") }
    guard (1 ... 8).contains(batchSize) else { throw bad("--batch must be from 1 to 8.") }
    guard learningRate.isFinite, learningRate > 0, learningRate <= 0.01 else {
      throw bad("--learning-rate must be above 0 and at most 0.01.")
    }
    guard Self.resolutions.contains(resolution) else { throw bad("--resolution must be a multiple of 64 from 64 to 512.") }
    guard seed <= UInt64(UInt32.max) else { throw bad("--seed must be from 0 to 4294967295.") }
    guard strength.isFinite, (0.2 ... 1).contains(strength) else { throw bad("--strength must be from 0.2 to 1.") }
    guard guidance.isFinite, (0 ... 30).contains(guidance) else { throw bad("--guidance must be from 0 to 30.") }
    guard captionDropout.isFinite, (0 ... 0.5).contains(captionDropout) else {
      throw bad("--caption-dropout must be from 0 to 0.5.")
    }
    guard (1 ... 50).contains(previewSteps) else { throw bad("--preview-steps must be from 1 to 50.") }
    guard warmupSteps >= 0, warmupSteps <= steps else { throw bad("The warmup must not exceed the steps.") }
  }

  /// LoRA strength, `alpha / rank`.
  var scale: Float { alpha / Float(rank) }
}

// MARK: Dataset

struct DiffusionAdapterItemRow1559: Sendable, Equatable {
  enum Split: String, Sendable { case train, validation }
  let index: Int
  let split: Split
  /// The captioned image (`caption` mode) or the source image (`paired-edit`).
  let imageURL: URL
  /// The target image, `paired-edit` only.
  let targetURL: URL?
  /// The caption or instruction.
  let prompt: String
  /// A short stable name for previews, `item-0003`.
  var name: String { String(format: "item-%04d", index) }
}

struct DiffusionAdapterDatasetRow1559: Sendable, Equatable {
  static let maximumItems = 4096
  static let maximumImageBytes = 24 << 20
  static let maximumTextBytes = 1000

  let mode: DiffusionAdapterMode
  let license: String
  let provenance: String
  let items: [DiffusionAdapterItemRow1559]
  /// SHA-256 of `dataset.json` and of every image, by relative path.
  let digests: [String: String]

  var train: [DiffusionAdapterItemRow1559] { items.filter { $0.split == .train } }
  var validation: [DiffusionAdapterItemRow1559] { items.filter { $0.split == .validation } }

  static func load(_ folder: URL) throws -> DiffusionAdapterDatasetRow1559 {
    func bad(_ message: String) -> CoreFailure { CoreFailure(code: "invalid_input", message: "dataset.json: " + message) }
    let root = folder.resolvingSymlinksInPath().standardizedFileURL
    let manifest = root.appendingPathComponent("dataset.json")
    guard let data = try? Data(contentsOf: manifest), data.count <= 8 << 20,
      let json = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] else {
      throw bad("is missing, larger than 8 MiB or not a JSON object.")
    }
    if let unknown = Set(json.keys).subtracting(["mode", "license", "provenance", "items"]).sorted().first {
      throw bad("has an unsupported key \(unknown).")
    }
    guard let modeName = json["mode"] as? String, let mode = DiffusionAdapterMode(rawValue: modeName) else {
      throw bad("mode must be caption or paired-edit.")
    }
    func text(_ key: String) throws -> String {
      guard let value = (json[key] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines), !value.isEmpty,
        value.count <= 500 else {
        throw bad("\(key) is required: say which license or terms cover these images (at most 500 characters).")
      }
      return value
    }
    let license = try text("license"), provenance = try text("provenance")
    guard let raw = json["items"] as? [[String: Any]], !raw.isEmpty, raw.count <= maximumItems else {
      throw bad("items must be a list of 1 to \(maximumItems) objects.")
    }
    var digests = ["dataset.json": sha256(data)]
    var items: [DiffusionAdapterItemRow1559] = []
    let imageKeys: Set<String> = mode == .caption ? ["image", "caption", "split"] : ["source", "target", "instruction", "split"]
    func resolve(_ value: Any?, label: String, index: Int) throws -> URL {
      guard let relative = value as? String, !relative.isEmpty, relative.utf8.count <= 512, !relative.hasPrefix("/"),
        !relative.contains("\0") else {
        throw bad("item \(index) needs a relative \(label) path.")
      }
      let url = root.appendingPathComponent(relative).resolvingSymlinksInPath().standardizedFileURL
      guard url.path.hasPrefix(root.path + "/") else {
        throw bad("item \(index) \(label) leaves the dataset folder.")
      }
      guard ["png", "jpg", "jpeg"].contains(url.pathExtension.lowercased()) else {
        throw bad("item \(index) \(label) must be a PNG or JPEG file.")
      }
      guard let attributes = try? FileManager.default.attributesOfItem(atPath: url.path),
        attributes[.type] as? FileAttributeType == .typeRegular,
        let size = (attributes[.size] as? NSNumber)?.intValue, size > 0, size <= maximumImageBytes else {
        throw bad("item \(index) \(label) is missing, empty or larger than 24 MiB.")
      }
      if digests[relative] == nil {
        guard let bytes = try? Data(contentsOf: url) else { throw bad("item \(index) \(label) could not be read.") }
        digests[relative] = sha256(bytes)
      }
      return url
    }
    for (index, entry) in raw.enumerated() {
      if let unknown = Set(entry.keys).subtracting(imageKeys).sorted().first {
        throw bad("item \(index) has an unsupported key \(unknown) for \(mode.rawValue) mode.")
      }
      let promptKey = mode == .caption ? "caption" : "instruction"
      guard let prompt = (entry[promptKey] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines),
        !prompt.isEmpty, prompt.utf8.count <= maximumTextBytes else {
        throw bad("item \(index) needs a \(promptKey) of at most \(maximumTextBytes) bytes.")
      }
      let splitName = entry["split"] as? String ?? "train"
      guard let split = DiffusionAdapterItemRow1559.Split(rawValue: splitName) else {
        throw bad("item \(index) split must be train or validation.")
      }
      let image = try resolve(entry[mode == .caption ? "image" : "source"], label: mode == .caption ? "image" : "source", index: index)
      let target = mode == .pairedEdit ? try resolve(entry["target"], label: "target", index: index) : nil
      items.append(.init(index: index, split: split, imageURL: image, targetURL: target, prompt: prompt))
    }
    guard items.contains(where: { $0.split == .train }), items.contains(where: { $0.split == .validation }) else {
      throw bad("needs at least one train item and one validation (held-out) item.")
    }
    return DiffusionAdapterDatasetRow1559(
      mode: mode, license: license, provenance: provenance, items: items, digests: digests)
  }

  static func sha256(_ data: Data) -> String {
    SHA256.hash(data: data).map { String(format: "%02x", $0) }.joined()
  }
}

// MARK: Images

enum DiffusionAdapterImageRow1559 {
  /// RGB bytes `[side, side, 3]`: the file's center square resized to `side`.
  static func squarePixels(_ url: URL, side: Int) throws -> [UInt8] {
    guard let source = CGImageSourceCreateWithURL(url as CFURL, [kCGImageSourceShouldCache: false] as CFDictionary),
      let image = CGImageSourceCreateImageAtIndex(source, 0, [kCGImageSourceShouldCacheImmediately: true] as CFDictionary),
      let colorSpace = CGColorSpace(name: CGColorSpace.sRGB) else {
      throw CoreFailure(code: "invalid_input", message: "\(url.lastPathComponent) could not be decoded as an image.")
    }
    let edge = min(image.width, image.height)
    guard edge >= 64 else {
      throw CoreFailure(code: "invalid_input", message: "\(url.lastPathComponent) is smaller than 64 pixels.")
    }
    let crop = CGRect(x: (image.width - edge) / 2, y: (image.height - edge) / 2, width: edge, height: edge)
    guard let square = image.cropping(to: crop) else {
      throw CoreFailure(code: "invalid_input", message: "\(url.lastPathComponent) could not be cropped.")
    }
    var rgba = [UInt8](repeating: 0, count: side * side * 4)
    let drawn = rgba.withUnsafeMutableBytes { buffer -> Bool in
      guard let context = CGContext(
        data: buffer.baseAddress, width: side, height: side, bitsPerComponent: 8, bytesPerRow: side * 4,
        space: colorSpace, bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue | CGBitmapInfo.byteOrder32Big.rawValue)
      else { return false }
      context.setFillColor(CGColor(srgbRed: 1, green: 1, blue: 1, alpha: 1))
      context.fill(CGRect(x: 0, y: 0, width: side, height: side))
      context.interpolationQuality = .high
      context.draw(square, in: CGRect(x: 0, y: 0, width: side, height: side))
      return true
    }
    guard drawn else { throw CoreFailure(code: "failed", message: "Could not render \(url.lastPathComponent).") }
    var rgb = [UInt8](repeating: 0, count: side * side * 3)
    for pixel in 0 ..< side * side {
      rgb[pixel * 3] = rgba[pixel * 4]
      rgb[pixel * 3 + 1] = rgba[pixel * 4 + 1]
      rgb[pixel * 3 + 2] = rgba[pixel * 4 + 2]
    }
    return rgb
  }

  static func pngData(rgb: [UInt8], side: Int) throws -> Data {
    guard rgb.count == side * side * 3, let colorSpace = CGColorSpace(name: CGColorSpace.sRGB) else {
      throw CoreFailure(code: "failed", message: "Unexpected pixel buffer size.")
    }
    var rgba = [UInt8](repeating: 255, count: side * side * 4)
    for pixel in 0 ..< side * side {
      rgba[pixel * 4] = rgb[pixel * 3]
      rgba[pixel * 4 + 1] = rgb[pixel * 3 + 1]
      rgba[pixel * 4 + 2] = rgb[pixel * 3 + 2]
    }
    let image: CGImage? = rgba.withUnsafeMutableBytes { buffer in
      CGContext(
        data: buffer.baseAddress, width: side, height: side, bitsPerComponent: 8, bytesPerRow: side * 4,
        space: colorSpace, bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue | CGBitmapInfo.byteOrder32Big.rawValue)?
        .makeImage()
    }
    let output = NSMutableData()
    guard let image, let destination = CGImageDestinationCreateWithData(output, "public.png" as CFString, 1, nil) else {
      throw CoreFailure(code: "failed", message: "Could not create a PNG encoder.")
    }
    CGImageDestinationAddImage(destination, image, nil)
    guard CGImageDestinationFinalize(destination) else {
      throw CoreFailure(code: "failed", message: "Could not encode a PNG.")
    }
    return output as Data
  }

  /// Mean squared error between two RGB byte buffers, on a 0...1 scale.
  static func meanSquaredError(_ lhs: [UInt8], _ rhs: [UInt8]) -> Double {
    precondition(lhs.count == rhs.count && !lhs.isEmpty)
    var sum = 0.0
    for index in lhs.indices {
      let difference = (Double(lhs[index]) - Double(rhs[index])) / 255
      sum += difference * difference
    }
    return sum / Double(lhs.count)
  }
}

// MARK: Base model

/// The base families an adapter can be trained for. The raw value is the `orvlet.family` metadata.
enum DiffusionAdapterFamilyRow1559: String, Sendable, Equatable {
  case stableDiffusion = "stable-diffusion"
  case flux2Klein = "flux2-klein"

  /// The tensor-name prefix and module folder of the adapted denoiser.
  var denoiserPrefix: String { self == .stableDiffusion ? "unet." : "transformer." }
  var denoiserFolder: String { self == .stableDiffusion ? "unet" : "transformer" }
}

/// What a training or evaluation run needs to know about the local base before it loads weights.
struct DiffusionAdapterBaseRow1559: Sendable, Equatable {
  let folder: URL
  /// SHA-256 over the denoiser `config.json` bytes and the sorted (name, size) of its weight files.
  let fingerprint: String
  var family: DiffusionAdapterFamilyRow1559 = .stableDiffusion
  /// A step-distilled FLUX.2 Klein checkpoint (always false for Stable Diffusion).
  var isDistilled: Bool = false

  static func inspect(_ folderURL: URL) throws -> DiffusionAdapterBaseRow1559 {
    let folder = folderURL.resolvingSymlinksInPath().standardizedFileURL
    func refuse(_ message: String) -> CoreFailure { CoreFailure(code: "unavailable_capability", message: message) }
    guard ImageModelFiles.pipelineClass(folder) != nil else {
      throw refuse("\(folder.lastPathComponent) is not a Diffusers pipeline folder.")
    }
    let inspection = ImageModelFiles.inspect(folder)
    if inspection.family == .flux2Klein {
      let architecture = try ImageModelFiles.flux2KleinArchitecture(folder)
      let fingerprint = try denoiserFingerprint(folder: folder, component: "transformer")
      return .init(folder: folder, fingerprint: fingerprint, family: .flux2Klein, isDistilled: architecture.isDistilled)
    }
    guard inspection.family == .stableDiffusion else {
      let family = inspection.family?.displayName ?? "an unsupported pipeline"
      throw refuse("Adapter training supports Stable Diffusion 1.x/2.x and FLUX.2 Klein only; \(folder.lastPathComponent) is \(family). "
        + "FLUX.1 and SDXL-style models are not trainable in this engine.")
    }
    let unetConfiguration: [String: Any]
    do {
      unetConfiguration = try ImagePipelineLoader.config(folder, "unet")
      let parsed = try StableDiffusionUNetConfiguration(json: unetConfiguration)
      guard parsed.inChannels == 4, parsed.outChannels == 4 else {
        throw refuse("This UNet takes \(parsed.inChannels) input channels (an inpainting or conditioned variant); only 4-channel Stable Diffusion UNets are supported.")
      }
    }
    let scheduler = try ImagePipelineLoader.config(folder, "scheduler", file: "scheduler_config.json")
    _ = try trainingAlphasCumulative(scheduler)
    guard ImageModelFiles.vaeSupportsImageEncoding(at: folder) else {
      throw refuse("This model's VAE cannot encode images (no quant_conv), so it cannot be trained here.")
    }
    return .init(folder: folder, fingerprint: try denoiserFingerprint(folder: folder, component: "unet"))
  }

  /// SHA-256 of a denoiser's `config.json` bytes and the sorted (file name, size) pairs of its weights.
  static func denoiserFingerprint(folder: URL, component: String) throws -> String {
    func refuse(_ message: String) -> CoreFailure { CoreFailure(code: "unavailable_capability", message: message) }
    let denoiserFolder = folder.appendingPathComponent(component)
    let files: [URL]
    switch ImageModelFiles.weightFiles(in: denoiserFolder) {
    case .success(let found): files = found
    case .failure(let failure): throw failure
    }
    guard let configBytes = try? Data(contentsOf: denoiserFolder.appendingPathComponent("config.json")) else {
      throw refuse("\(component)/config.json could not be read.")
    }
    var hasher = SHA256()
    hasher.update(data: configBytes)
    for file in files.sorted(by: { $0.lastPathComponent < $1.lastPathComponent }) {
      let size = (try? FileManager.default.attributesOfItem(atPath: file.resolvingSymlinksInPath().path))?[.size]
        as? NSNumber
      hasher.update(data: Data("\n\(file.lastPathComponent):\(size?.int64Value ?? -1)".utf8))
    }
    return hasher.finalize().map { String(format: "%02x", $0) }.joined()
  }

  /// Cumulative alphas of the checkpoint's own beta schedule (epsilon prediction only).
  static func trainingAlphasCumulative(_ configuration: [String: Any]) throws -> [Float] {
    let trainSteps = configuration["num_train_timesteps"] as? Int ?? 1000
    let start = configuration["beta_start"] as? Double ?? 0.00085
    let end = configuration["beta_end"] as? Double ?? 0.012
    let schedule = configuration["beta_schedule"] as? String ?? "scaled_linear"
    let prediction = configuration["prediction_type"] as? String ?? "epsilon"
    guard prediction == "epsilon" else {
      throw ImageModelFailure.invalidModel("This checkpoint predicts \(prediction); adapter training supports epsilon prediction only.")
    }
    guard (2 ... 10_000).contains(trainSteps) else {
      throw ImageModelFailure.invalidModel("The scheduler's num_train_timesteps is out of range.")
    }
    let betas: [Double]
    switch schedule {
    case "scaled_linear":
      betas = (0 ..< trainSteps).map { index in
        let t = Double(index) / Double(trainSteps - 1)
        let root = start.squareRoot() + t * (end.squareRoot() - start.squareRoot())
        return root * root
      }
    case "linear":
      betas = (0 ..< trainSteps).map { start + Double($0) / Double(trainSteps - 1) * (end - start) }
    default:
      throw ImageModelFailure.invalidModel("The beta schedule \(schedule) is not supported for training.")
    }
    var product = 1.0
    return betas.map { beta in
      product *= 1 - beta
      return Float(product)
    }
  }
}

// MARK: Adapter artifact

enum DiffusionAdapterArtifactRow1559 {
  static let format = "orvlet-diffusion-lora"
  static let version = "1"
  static let maximumHeaderBytes = 8 << 20

  struct Header: Equatable {
    var metadata: [String: String]
    var tensors: [String: (dtype: String, shape: [Int])]

    static func == (lhs: Header, rhs: Header) -> Bool {
      lhs.metadata == rhs.metadata && lhs.tensors.keys == rhs.tensors.keys
    }
  }

  /// Reads only the JSON header of a safetensors file.
  static func readHeader(_ file: URL) throws -> Header {
    func bad(_ message: String) -> CoreFailure {
      CoreFailure(code: "invalid_input", message: "\(file.lastPathComponent) \(message)")
    }
    guard let handle = try? FileHandle(forReadingFrom: file) else { throw bad("could not be opened.") }
    defer { try? handle.close() }
    guard let prefix = try? handle.read(upToCount: 8), prefix.count == 8 else { throw bad("is not a safetensors file.") }
    let length = prefix.enumerated().reduce(UInt64(0)) { $0 | (UInt64($1.element) << (8 * UInt64($1.offset))) }
    guard length > 0, length <= UInt64(maximumHeaderBytes),
      let bytes = try? handle.read(upToCount: Int(length)), bytes.count == Int(length),
      let json = (try? JSONSerialization.jsonObject(with: bytes)) as? [String: Any] else {
      throw bad("has an invalid or oversized safetensors header.")
    }
    var metadata: [String: String] = [:]
    var tensors: [String: (String, [Int])] = [:]
    for (key, value) in json {
      if key == "__metadata__" {
        guard let map = value as? [String: String] else { throw bad("has non-string metadata.") }
        metadata = map
        continue
      }
      guard let tensor = value as? [String: Any], let dtype = tensor["dtype"] as? String,
        let shape = tensor["shape"] as? [Int] else { throw bad("has malformed tensor \(key).") }
      tensors[key] = (dtype, shape)
    }
    return Header(metadata: metadata, tensors: tensors)
  }

  /// Refuses an artifact that is not an Orvlet diffusion LoRA for exactly this base. Header only.
  @discardableResult
  static func validate(_ file: URL, base: DiffusionAdapterBaseRow1559) throws -> (rank: Int, alpha: Float, mode: DiffusionAdapterMode) {
    func refuse(_ message: String) -> CoreFailure {
      CoreFailure(code: "invalid_input", message: "\(file.lastPathComponent) \(message)")
    }
    let header = try readHeader(file)
    guard header.metadata["orvlet.format"] == format else {
      throw refuse("is not an \(format) adapter (format metadata is missing or different); LoRA files from other tools must be loaded in the Images panel instead.")
    }
    guard header.metadata["orvlet.version"] == version else {
      throw refuse("has adapter format version \(header.metadata["orvlet.version"] ?? "none"); this engine reads version \(version).")
    }
    let family = header.metadata["orvlet.family"] ?? DiffusionAdapterFamilyRow1559.stableDiffusion.rawValue
    guard family == base.family.rawValue else {
      throw refuse("was trained for a \(family) model, not for \(base.folder.lastPathComponent) (\(base.family.rawValue)).")
    }
    guard header.metadata["orvlet.base_fingerprint"] == base.fingerprint else {
      throw refuse("was trained on a different base model (or on a fused or modified copy of it) and cannot be applied to \(base.folder.lastPathComponent). Applying it again could double-apply the adapter.")
    }
    guard let rank = header.metadata["orvlet.rank"].flatMap({ Int($0) }), (1 ... 64).contains(rank),
      let alpha = header.metadata["orvlet.alpha"].flatMap({ Float($0) }), alpha.isFinite, alpha > 0,
      let modeName = header.metadata["orvlet.mode"], let mode = DiffusionAdapterMode(rawValue: modeName) else {
      throw refuse("has missing or invalid rank, alpha or mode metadata.")
    }
    var pairs = 0
    for (key, tensor) in header.tensors {
      guard key.hasPrefix(base.family.denoiserPrefix) else {
        throw refuse("contains a tensor outside the \(base.family == .stableDiffusion ? "UNet" : "transformer") (\(key)); only denoiser adapters are accepted.")
      }
      if key.hasSuffix(".lora_A.weight") {
        guard tensor.dtype == "F32", tensor.shape.count == 2, tensor.shape[0] == rank else {
          throw refuse("has \(key) with an unexpected dtype or rank.")
        }
        pairs += 1
        let layer = String(key.dropLast(".lora_A.weight".count))
        guard let up = header.tensors[layer + ".lora_B.weight"], up.dtype == "F32", up.shape.count == 2,
          up.shape[1] == rank, header.tensors[layer + ".alpha"] != nil else {
          throw refuse("has an incomplete LoRA pair for \(layer).")
        }
        guard isAttentionProjection(layer, family: base.family) else {
          throw refuse("targets \(layer), which is not an attention projection.")
        }
      } else if !(key.hasSuffix(".lora_B.weight") || key.hasSuffix(".alpha")) {
        throw refuse("contains an unsupported tensor \(key).")
      }
    }
    guard pairs > 0 else { throw refuse("contains no LoRA pairs.") }
    return (rank, alpha, mode)
  }

  /// Attention projections an adapter of `family` may carry. Stable Diffusion: `attn1`/`attn2` projections.
  /// FLUX.2 Klein: double-block `attn` projections (image and context) and single-block `attn` projections.
  static func isAttentionProjection(_ layer: String, family: DiffusionAdapterFamilyRow1559) -> Bool {
    switch family {
    case .stableDiffusion:
      return layer.contains(".attn1.") || layer.contains(".attn2.")
    case .flux2Klein:
      let double: Set<String> = ["to_q", "to_k", "to_v", "to_out.0", "add_q_proj", "add_k_proj", "add_v_proj", "to_add_out"]
      let single: Set<String> = ["to_qkv_mlp_proj", "to_out.0"]
      func tail(_ prefix: String, _ allowed: Set<String>) -> Bool {
        guard layer.hasPrefix(prefix) else { return false }
        let parts = layer.dropFirst(prefix.count).split(separator: ".", maxSplits: 2, omittingEmptySubsequences: false)
        guard parts.count == 3, Int(parts[0]) != nil, parts[1] == "attn" else { return false }
        return allowed.contains(String(parts[2]))
      }
      return tail("transformer.transformer_blocks.", double) || tail("transformer.single_transformer_blocks.", single)
    }
  }

  static func fileSHA256(_ url: URL) throws -> String {
    let handle = try FileHandle(forReadingFrom: url)
    defer { try? handle.close() }
    var hasher = SHA256()
    while let chunk = try handle.read(upToCount: 4 << 20), !chunk.isEmpty { hasher.update(data: chunk) }
    return hasher.finalize().map { String(format: "%02x", $0) }.joined()
  }

  /// Refuses the same adapter bytes selected more than once, even from different paths.
  static func refuseDuplicateBytes(_ files: [URL]) throws {
    var seen: [String: String] = [:]
    for file in files {
      let digest = try fileSHA256(file)
      if let first = seen[digest] {
        throw CoreFailure(code: "invalid_input", message: "\(file.lastPathComponent) has the same bytes as \(first); selecting one adapter twice would apply it twice.")
      }
      seen[digest] = file.lastPathComponent
    }
  }
}
