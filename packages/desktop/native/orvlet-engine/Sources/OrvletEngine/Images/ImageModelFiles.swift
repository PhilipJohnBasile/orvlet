// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Image models on this Mac (specs/orvlet-engine-images.md, "Models"): diffusers-format pipeline
// folders, found read-only in the Hugging Face cache and Orvlet's models folder, and judged from
// their files alone.

import Foundation

/// A failure to read or run an image model; reaches clients as a 400 (the model) or 502.
enum ImageModelFailure {
  static func invalidModel(_ message: String) -> CoreFailure { CoreFailure(code: "unavailable_capability", message: message) }
}

/// The families the engine implements.
enum ImageModelFamily: String, Codable, Sendable, CaseIterable {
  /// FLUX.1 [schnell] and [dev] (`FluxPipeline`).
  case flux
  /// Stable Diffusion 1.x/2.x and distilled variants (`StableDiffusionPipeline`).
  case stableDiffusion = "stable-diffusion"
  /// FLUX.2 [klein] 4B and 9B (`Flux2KleinPipeline`), text-to-image only.
  case flux2Klein = "flux2-klein"

  var pipelineClass: String {
    switch self {
    case .flux: "FluxPipeline"
    case .stableDiffusion: "StableDiffusionPipeline"
    case .flux2Klein: "Flux2KleinPipeline"
    }
  }

  /// Components the pipeline needs, and whether each holds weights.
  var components: [(name: String, weights: Bool)] {
    switch self {
    case .flux:
      [("transformer", true), ("text_encoder", true), ("text_encoder_2", true), ("vae", true), ("tokenizer", false),
       ("tokenizer_2", false), ("scheduler", false)]
    case .stableDiffusion:
      [("unet", true), ("text_encoder", true), ("vae", true), ("tokenizer", false), ("scheduler", false)]
    case .flux2Klein:
      [("transformer", true), ("text_encoder", true), ("vae", true), ("tokenizer", false), ("scheduler", false)]
    }
  }

  var displayName: String {
    switch self {
    case .flux: "FLUX.1"
    case .stableDiffusion: "Stable Diffusion"
    case .flux2Klein: "FLUX.2 Klein"
    }
  }
}

/// What a folder holds, judged from its files; `family == nil` means it cannot be loaded and
/// `reason` says why.
struct ImageModelInspection: Sendable, Equatable {
  var family: ImageModelFamily?
  var reason: String
  var weightsBytes: UInt64
  var weightFiles: [URL]
}

enum ImageModelFiles {
  /// Whether a folder is a diffusers pipeline at all (`model_index.json` naming a pipeline class), or
  /// a standalone diffusers ControlNet (`config.json` naming `ControlNetModel`).
  static func pipelineClass(_ folder: URL) -> String? {
    if let name = HubModelFiles.json(folder.appendingPathComponent("model_index.json"))?["_class_name"] as? String {
      return name
    }
    let model = HubModelFiles.json(folder.appendingPathComponent("config.json"))?["_class_name"] as? String
    return model == ImageControlNetFiles.className ? model : nil
  }

  /// Stable Diffusion can edit inputs only when its VAE has the moment-projection weights needed
  /// to map encoder output to the latent distribution. Match AutoencoderKLConfiguration's default.
  static func vaeSupportsImageEncoding(at folder: URL) -> Bool {
    guard let configuration = HubModelFiles.json(folder.appendingPathComponent("vae/config.json")) else { return false }
    return configuration["use_quant_conv"] as? Bool ?? true
  }

  /// FLUX.2 Klein supports image editing and reference conditioning when its `vae/` safetensors
  /// include both `encoder.*` and `quant_conv.*` tensors (header-only check, row #2591).
  static func flux2KleinVAECanEncode(at folder: URL) -> Bool {
    let vaeDir = folder.appendingPathComponent("vae", isDirectory: true)
    guard case .success(let files) = weightFiles(in: vaeDir) else { return false }
    var hasEncoder = false
    var hasQuantConv = false
    for file in files {
      guard let keys = SafetensorsHeader.keys(file) else { continue }
      for key in keys {
        if key.hasPrefix("encoder.") { hasEncoder = true }
        else if key.hasPrefix("quant_conv.") { hasQuantConv = true }
        if hasEncoder && hasQuantConv { return true }
      }
    }
    return false
  }

  static func inspect(_ folder: URL) -> ImageModelInspection {
    guard let className = pipelineClass(folder) else {
      return .init(family: nil, reason: "This folder is not a diffusers pipeline (no model_index.json).", weightsBytes: 0, weightFiles: [])
    }
    guard let family = ImageModelFamily.allCases.first(where: { $0.pipelineClass == className }) else {
      return .init(family: nil, reason: "\(className) is not an image pipeline the Orvlet Engine implements (FLUX.1, FLUX.2 Klein and Stable Diffusion 1.x/2.x are).",
        weightsBytes: 0, weightFiles: [])
    }
    var files: [URL] = []
    for component in family.components {
      let directory = folder.appendingPathComponent(component.name, isDirectory: true)
      guard FileManager.default.fileExists(atPath: directory.path) else {
        return .init(family: nil, reason: "The \(component.name) folder is missing.", weightsBytes: 0, weightFiles: [])
      }
      if component.weights {
        guard HubModelFiles.json(directory.appendingPathComponent("config.json")) != nil else {
          return .init(family: nil, reason: "\(component.name)/config.json is missing.", weightsBytes: 0, weightFiles: [])
        }
        switch weightFiles(in: directory) {
        case .success(let found): files += found
        case .failure(let failure): return .init(family: nil, reason: "\(component.name): \(failure.message)", weightsBytes: 0, weightFiles: [])
        }
      }
    }
    let tokenizer = folder.appendingPathComponent("tokenizer", isDirectory: true)
    let slowTokenizer = HubModelFiles.nonemptyFile(tokenizer.appendingPathComponent("vocab.json"))
      && HubModelFiles.nonemptyFile(tokenizer.appendingPathComponent("merges.txt"))
    if family == .flux2Klein {
      guard HubModelFiles.nonemptyFile(tokenizer.appendingPathComponent("tokenizer.json")),
        HubModelFiles.nonemptyFile(tokenizer.appendingPathComponent("tokenizer_config.json")) else {
        return .init(family: nil, reason: "The Qwen3 tokenizer (tokenizer/tokenizer.json and tokenizer_config.json) is missing.",
          weightsBytes: 0, weightFiles: [])
      }
      if let problem = flux2KleinProblem(folder) {
        return .init(family: nil, reason: problem, weightsBytes: 0, weightFiles: [])
      }
    } else if !(slowTokenizer || HubModelFiles.nonemptyFile(tokenizer.appendingPathComponent("tokenizer.json"))) {
      return .init(family: nil, reason: "The CLIP tokenizer (tokenizer/vocab.json and merges.txt, or tokenizer.json) is missing.",
        weightsBytes: 0, weightFiles: [])
    }
    if family == .flux {
      guard HubModelFiles.nonemptyFile(folder.appendingPathComponent("tokenizer_2/tokenizer.json")) else {
        return .init(family: nil, reason: "The T5 tokenizer (tokenizer_2/tokenizer.json) is missing.", weightsBytes: 0, weightFiles: [])
      }
    }
    let bytes = files.reduce(UInt64(0)) { $0 + UInt64(max(HubModelFiles.size($1), 0)) }
    return .init(family: family, reason: "\(family.displayName) text-to-image pipeline (safetensors).", weightsBytes: bytes, weightFiles: files)
  }

  /// FLUX.2 Klein's transformer, Qwen3 encoder, VAE and scheduler configurations must validate together
  /// as a supported 4B or 9B model; the size is never inferred from the folder or repository name.
  static func flux2KleinProblem(_ folder: URL) -> String? {
    do {
      _ = try flux2KleinArchitecture(folder)
      _ = try Flux2KleinVAEConfigurationRow1414(json: ImagePipelineLoader.config(folder, "vae"))
      _ = try Flux2KleinScheduleRow1414(steps: 4, imageTokens: 4096,
        configuration: ImagePipelineLoader.config(folder, "scheduler", file: "scheduler_config.json"))
      return nil
    } catch let failure as CoreFailure {
      return failure.message
    } catch {
      return "The FLUX.2 Klein configuration could not be read."
    }
  }

  static func flux2KleinArchitecture(_ folder: URL) throws -> Flux2KleinArchitectureRow1414 {
    // diffusers' Flux2KleinPipeline defaults an omitted `is_distilled` to false.
    let index = HubModelFiles.json(folder.appendingPathComponent("model_index.json")) ?? [:]
    return try Flux2KleinArchitectureRow1414(
      transformer: ImagePipelineLoader.config(folder, "transformer"),
      textEncoder: ImagePipelineLoader.config(folder, "text_encoder"),
      isDistilled: index["is_distilled"] as? Bool ?? false)
  }

  /// The safetensors of one component: a single `diffusion_pytorch_model.safetensors` or
  /// `model.safetensors`, or the shards an index names. The diffusers `fp16` variant
  /// (`diffusion_pytorch_model.fp16.safetensors`) is used when no default file exists. PyTorch
  /// pickles (`.bin`, `.ckpt`) are never loaded: they can run code when read.
  static func weightFiles(in directory: URL) -> Result<[URL], CoreFailure> {
    for base in ["diffusion_pytorch_model", "model", "diffusion_pytorch_model.fp16", "model.fp16"] {
      let index = directory.appendingPathComponent("\(base).safetensors.index.json")
      if FileManager.default.fileExists(atPath: index.path) {
        guard let map = HubModelFiles.json(index)?["weight_map"] as? [String: String], !map.isEmpty else {
          return .failure(ImageModelFailure.invalidModel("\(index.lastPathComponent) has no weight map."))
        }
        var shards: [URL] = []
        for name in Set(map.values).sorted() {
          guard HubModelFiles.safeComponent(name), name.hasSuffix(".safetensors") else {
            return .failure(ImageModelFailure.invalidModel("\(index.lastPathComponent) names an unsafe file."))
          }
          let shard = directory.appendingPathComponent(name)
          guard HubModelFiles.nonemptyFile(shard) else {
            return .failure(ImageModelFailure.invalidModel("The weight file \(name) is missing or incomplete."))
          }
          shards.append(shard)
        }
        return .success(shards)
      }
      let single = directory.appendingPathComponent("\(base).safetensors")
      if HubModelFiles.nonemptyFile(single) { return .success([single]) }
    }
    let names = (try? FileManager.default.contentsOfDirectory(atPath: directory.path)) ?? []
    if names.contains(where: { $0.hasSuffix(".bin") || $0.hasSuffix(".ckpt") || $0.hasSuffix(".pt") }) {
      return .failure(ImageModelFailure.invalidModel(
        "the weights are PyTorch pickle files, which the Orvlet Engine does not load. Use a copy of the model in safetensors format."))
    }
    return .failure(ImageModelFailure.invalidModel("no safetensors weights were found."))
  }

  /// Size, inode and modification time of each weight file, to refuse a model whose files change
  /// while it is loaded.
  static func identity(_ files: [URL]) -> [String] {
    files.map { file in
      let resolved = file.resolvingSymlinksInPath()
      let attributes = (try? FileManager.default.attributesOfItem(atPath: resolved.path)) ?? [:]
      let size = (attributes[.size] as? NSNumber)?.int64Value ?? -1
      let inode = (attributes[.systemFileNumber] as? NSNumber)?.uint64Value ?? 0
      let modified = (attributes[.modificationDate] as? Date)?.timeIntervalSince1970 ?? 0
      return "\(resolved.path)|\(size)|\(inode)|\(modified)"
    }
  }

  // MARK: Discovery

  /// Diffusers pipelines in the Hugging Face cache (`refs/main` snapshot, else the newest) and in
  /// Orvlet's models folder. Read-only: nothing is copied, changed or downloaded.
  static func discover(home: URL, orvletModels: URL?) -> [EngineCatalogEntry] {
    var found: [EngineCatalogEntry] = []
    let fileManager = FileManager.default
    let hub = home.appendingPathComponent(".cache/huggingface/hub", isDirectory: true).resolvingSymlinksInPath()
    for modelDirectory in (try? fileManager.contentsOfDirectory(at: hub, includingPropertiesForKeys: nil)) ?? [] {
      let name = modelDirectory.lastPathComponent
      guard name.hasPrefix("models--"), let snapshot = pipelineSnapshot(in: modelDirectory) else { continue }
      let repository = name.replacingOccurrences(of: "models--", with: "").replacingOccurrences(of: "--", with: "/")
      found.append(entry(id: repository, name: repository, source: "huggingface", folder: snapshot, repository: repository))
    }
    if let orvletModels = orvletModels?.resolvingSymlinksInPath() {
      for folder in (try? fileManager.contentsOfDirectory(at: orvletModels, includingPropertiesForKeys: nil)) ?? []
      where !folder.lastPathComponent.hasPrefix(".") && pipelineClass(folder) != nil {
        found.append(entry(id: "orvlet/" + folder.lastPathComponent, name: folder.lastPathComponent, source: "orvlet",
          folder: folder, repository: nil))
      }
    }
    return found
  }

  private static func pipelineSnapshot(in model: URL) -> URL? {
    let snapshots = model.appendingPathComponent("snapshots")
    if let ref = try? String(contentsOf: model.appendingPathComponent("refs/main"), encoding: .utf8)
      .trimmingCharacters(in: .whitespacesAndNewlines), HubModelFiles.safeComponent(ref) {
      let main = snapshots.appendingPathComponent(ref)
      if pipelineClass(main) != nil { return main }
    }
    let candidates = (try? FileManager.default.contentsOfDirectory(at: snapshots, includingPropertiesForKeys: [.contentModificationDateKey])) ?? []
    return candidates.filter { pipelineClass($0) != nil }.sorted { $0.path > $1.path }.first
  }

  private static func entry(id: String, name: String, source: String, folder: URL, repository: String?) -> EngineCatalogEntry {
    var entry = EngineCatalogEntry(
      id: id, name: name, source: source, format: "diffusers", path: folder.path,
      sizeBytes: HubModelFiles.size(folder), quantization: nil)
    entry.repository = repository
    return entry
  }

  /// The catalog assessment of a diffusers entry: `image` when it can be loaded, `image-control`
  /// for a usable ControlNet.
  static func assess(_ entry: inout EngineCatalogEntry) {
    if pipelineClass(entry.location) == ImageControlNetFiles.className {
      ImageControlNetFiles.assess(&entry)
      return
    }
    let inspection = inspect(entry.location)
    entry.kind = inspection.family == nil ? "unsupported" : "image"
    entry.readiness = inspection.reason
    entry.capabilities = inspection.family == nil ? [] : ["image"]
    entry.imageOptions = inspection.family.flatMap { ImageModelOptions.read(folder: entry.location, family: $0) }
  }
}
