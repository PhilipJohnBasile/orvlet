// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Philip John Basile. Licensed under the Apache License, Version 2.0.
// Modified for the Orvlet Engine: taken from ModelHubManager.discoverLocalModels, returning engine
// catalog entries; adds LM Studio MLX folders and Orvlet's own models folder.

import Foundation

/// A model already on this Mac that the engine can name in `/v1/models`.
struct EngineCatalogEntry: Codable, Equatable, Sendable {
  /// The name a request uses: the Hugging Face repository (`mlx-community/Qwen3-8B-4bit`),
  /// `ollama/<name>:<tag>`, `lmstudio/<path>` or `orvlet/<folder>`.
  let id: String
  let name: String
  /// Where it was found: `huggingface`, `ollama`, `lmstudio` or `orvlet`.
  let source: String
  /// `mlx`, `gguf` or `safetensors`.
  let format: String
  let path: String
  let sizeBytes: Int64
  var quantization: String?
  /// `chat`, `embedding` or `unsupported`.
  var kind: String = "chat"
  /// Why it can or cannot be loaded, in plain English.
  var readiness: String = ""
  /// The trained context window, from the model's configuration or GGUF metadata.
  var contextTokens: Int?
  /// Explicit native-policy ceiling beyond the trained window; load still requires acknowledgement.
  var extendedContextTokens: Int?
  /// The Hugging Face repository it came from, when known (Model library).
  var repository: String?
  /// The license its model card or Orvlet's download record states (Model library).
  var license: HubLicense?
  /// `text`, `tools`, `reasoning`, `vision`, `embedding`.
  var capabilities: [String]?
  /// The KV-cache shape for the fit estimate: MLX from config.json, GGUF bytes per token.
  var layers: Int?
  var kvHeads: Int?
  var headSize: Int?
  var kvBytesPerToken: UInt64?
  /// Only models in Orvlet's own models folder may be deleted by Orvlet.
  var deletable: Bool?
  /// The checkpoint declares a built-in multi-token prediction head (row 2454): MLX `config.json`
  /// names nextn/MTP layers, or a GGUF carries nextn draft layers.
  var mtp: Bool?
  var libraryFolderId: String?
  /// Installed declarations, never a compatibility or performance qualification.
  var accelerationComponents: [LibraryAccelerationComponent]?
  /// What an image model accepts (sizes, count, edits, settings), read from its configuration.
  var imageOptions: ImageModelOptions?
  /// The reasoning controls the chat template declares (`/v1/models`, specs/orvlet-engine-model-list-row-2022.md).
  var reasoningControls: EngineReasoningControls?
  /// The build requantized its routed experts below the projection width (rows 2124/2220: Flint
  /// `mlx_export.routed_expert_bits` of 2 or 3 against 4-bit projections), so the model library
  /// labels it a reduced-quality variant.
  var reducedQuality: Bool?

  var location: URL { URL(fileURLWithPath: path) }
}

/// Finds models that other tools already downloaded, read-only and without copying them:
/// Ollama's manifests and blobs, LM Studio's model folders, the Hugging Face cache and the Orvlet
/// models folder. Nothing here writes to those stores or starts a download.
enum ModelDiscovery {
  static func discover(home: URL, orvletModels: URL?) -> [EngineCatalogEntry] {
    var discovered: [EngineCatalogEntry] = []
    let fileManager = FileManager.default

    // 1. Ollama: ~/.ollama/models/manifests (GGUF blobs).
    // Store roots may be symbolic links (a cache moved to another disk); listing needs the target.
    let ollamaManifests = home.appendingPathComponent(".ollama/models/manifests/registry.ollama.ai/library", isDirectory: true)
      .resolvingSymlinksInPath()
    for dir in (try? fileManager.contentsOfDirectory(at: ollamaManifests, includingPropertiesForKeys: nil)) ?? [] {
      let family = dir.lastPathComponent
      for tagFile in (try? fileManager.contentsOfDirectory(at: dir, includingPropertiesForKeys: nil)) ?? [] {
        let tag = tagFile.lastPathComponent
        var blobURL: URL?
        if let json = HubModelFiles.json(tagFile), let layers = json["layers"] as? [[String: Any]] {
          for layer in layers {
            if let mediaType = layer["mediaType"] as? String, mediaType.contains("model"),
              let digest = layer["digest"] as? String {
              let blob = home.appendingPathComponent(".ollama/models/blobs/" + digest.replacingOccurrences(of: ":", with: "-"))
              if fileManager.fileExists(atPath: blob.path) { blobURL = blob }
            }
          }
        }
        guard let blobURL, HubModelFiles.complete(blobURL) else { continue }
        discovered.append(EngineCatalogEntry(
          id: "ollama/\(family):\(tag)", name: "\(family):\(tag)", source: "ollama", format: "gguf",
          path: blobURL.path, sizeBytes: HubModelFiles.size(blobURL), quantization: nil))
      }
    }

    EngineLoadTrace.mark("catalog.discover.ollama \(discovered.count)")
    // 2. LM Studio: ~/.lmstudio/models and ~/.cache/lm-studio/models (GGUF files and MLX folders).
    for root in [home.appendingPathComponent(".lmstudio/models", isDirectory: true),
      home.appendingPathComponent(".cache/lm-studio/models", isDirectory: true)].map({ $0.resolvingSymlinksInPath() })
      where fileManager.fileExists(atPath: root.path) {
      for fileURL in scanDirectoryForGGUF(at: root) {
        discovered.append(EngineCatalogEntry(
          id: "lmstudio/" + relative(fileURL, to: root), name: fileURL.deletingPathExtension().lastPathComponent,
          source: "lmstudio", format: "gguf", path: fileURL.path, sizeBytes: HubModelFiles.size(fileURL), quantization: nil))
      }
      // MLX folders are two levels down: <publisher>/<model>.
      for publisher in HubModelFiles.contents(of: root) {
        for folder in HubModelFiles.contents(of: publisher)
        where HubModelFiles.complete(folder) || HubModelFiles.weightsOnly(folder) {
          discovered.append(folderEntry(
            id: "lmstudio/" + relative(folder, to: root), name: folder.lastPathComponent, source: "lmstudio", folder: folder))
        }
      }
    }

    EngineLoadTrace.mark("catalog.discover.lmstudio \(discovered.count)")
    // 3. Hugging Face cache: ~/.cache/huggingface/hub (MLX or safetensors snapshots, GGUF files).
    let hfHub = home.appendingPathComponent(".cache/huggingface/hub", isDirectory: true).resolvingSymlinksInPath()
    // Each repository is inspected on its own (read-only metadata and file checks), so the cache is
    // inspected concurrently and the entries are appended in the listing's order, as before. A cache
    // with ~180 repositories took ~1.4 s serially (docs/parity-workstreams/receipts/engine-perf-20261024/load/).
    let modelDirs = (try? fileManager.contentsOfDirectory(at: hfHub, includingPropertiesForKeys: nil)) ?? []
    let perRepository = UnsafeMutableBufferPointer<[EngineCatalogEntry]>.allocate(capacity: modelDirs.count)
    perRepository.initialize(repeating: [])
    defer { perRepository.deinitialize(); perRepository.deallocate() }
    DispatchQueue.concurrentPerform(iterations: modelDirs.count) { index in
      let modelDir = modelDirs[index]
      let dirName = modelDir.lastPathComponent
      let repositoryStarted = DispatchTime.now().uptimeNanoseconds
      defer {
        let elapsed = Double(DispatchTime.now().uptimeNanoseconds &- repositoryStarted) / 1e9
        if elapsed > 0.02 { EngineLoadTrace.mark(String(format: "catalog.discover-slow %.3f %@", elapsed, modelDir.path)) }
      }
      guard dirName.hasPrefix("models--"), let snapshot = HubModelFiles.snapshot(in: modelDir, includingWeightsOnly: true) else { return }
      let repository = dirName.replacingOccurrences(of: "models--", with: "").replacingOccurrences(of: "--", with: "/")
      var entries: [EngineCatalogEntry] = []
      if HubModelFiles.complete(snapshot) || HubModelFiles.weightsOnly(snapshot) {
        entries.append(folderEntry(id: repository, name: repository, source: "huggingface", folder: snapshot))
      }
      for item in HubModelFiles.ggufFiles(in: snapshot) {
        entries.append(EngineCatalogEntry(
          id: repository + "/" + relative(item, to: snapshot), name: item.deletingPathExtension().lastPathComponent,
          source: "huggingface", format: "gguf", path: item.path, sizeBytes: HubModelFiles.size(item), quantization: nil))
      }
      perRepository[index] = entries
    }
    for entries in perRepository { discovered += entries }

    EngineLoadTrace.mark("catalog.discover.huggingface \(discovered.count)")
    // 4. Orvlet's own models folder: one folder per model, or GGUF files.
    if let orvletModels = orvletModels?.resolvingSymlinksInPath() {
      for folder in HubModelFiles.contents(of: orvletModels) {
        if HubModelFiles.complete(folder) || HubModelFiles.weightsOnly(folder), folder.pathExtension.lowercased() != "gguf" {
          discovered.append(folderEntry(id: "orvlet/" + folder.lastPathComponent, name: folder.lastPathComponent,
            source: "orvlet", folder: folder))
        }
      }
      for fileURL in scanDirectoryForGGUF(at: orvletModels) {
        discovered.append(EngineCatalogEntry(
          id: "orvlet/" + relative(fileURL, to: orvletModels), name: fileURL.deletingPathExtension().lastPathComponent,
          source: "orvlet", format: "gguf", path: fileURL.path, sizeBytes: HubModelFiles.size(fileURL), quantization: nil))
      }
    }

    EngineLoadTrace.mark("catalog.discover.orvlet-folder \(discovered.count)")
    // 5. Image pipelines (diffusers folders) in the Hugging Face cache and Orvlet's folder.
    discovered += ImageModelFiles.discover(home: home, orvletModels: orvletModels)

    EngineLoadTrace.mark("catalog.discover.images \(discovered.count)")
    var seenPaths = Set<String>(), seenIDs = Set<String>()
    return discovered.filter {
      seenPaths.insert($0.location.resolvingSymlinksInPath().path).inserted && seenIDs.insert($0.id).inserted
    }
  }

  /// Adds whether each entry is a chat model this engine can load, from its metadata only.
  static func assess(_ entries: [EngineCatalogEntry]) async -> [EngineCatalogEntry] {
    var assessed: [EngineCatalogEntry] = []
    for var entry in entries {
      let entryStarted = DispatchTime.now().uptimeNanoseconds
      defer {
        let elapsed = Double(DispatchTime.now().uptimeNanoseconds &- entryStarted) / 1e9
        if elapsed > 0.02 { EngineLoadTrace.mark(String(format: "catalog.assess-slow %.3f %@", elapsed, entry.location.path)) }
      }
      if entry.format == "diffusers" {
        // Image models (specs/orvlet-engine-images.md): kind `image` or `unsupported`.
        ImageModelFiles.assess(&entry)
        let capabilities = entry.capabilities
        ModelLibraryInfo.enrich(&entry, ggufTemplate: nil)
        entry.capabilities = capabilities
        assessed.append(entry)
        continue
      }
      let weightsOnly = entry.format != "gguf" && HubModelFiles.weightsOnly(entry.location)
      let readiness = await NativeModelReadiness.inspect(entry.location)
      entry.readiness = readiness.reason
      if weightsOnly {
        // Listed only to name a family with no native port; any other tokenizer-less folder
        // stays unlisted as before (HubModelFiles.weightsOnly).
        guard readiness.unimplementedFamily != nil else { continue }
        entry.kind = "unsupported"
        ModelLibraryInfo.enrich(&entry, ggufTemplate: nil)
        assessed.append(entry)
        continue
      }
      var template: String?
      if entry.format == "gguf", readiness.canLoad, let metadata = try? GGUFModelMetadata.inspect(entry.location) {
        entry.contextTokens = metadata.contextTokens
        entry.kvBytesPerToken = metadata.kvBytesPerToken > 0 ? metadata.kvBytesPerToken : nil
        entry.quantization = metadata.quantization ?? entry.quantization
        // GGUF nextn layers are the checkpoint's own MTP head (row 2454).
        entry.mtp = metadata.draftLayers > 0
        template = metadata.template
      }
      // MLX checkpoints declare an MTP head in config.json only; the load-time tuner uses the same read.
      if entry.format != "gguf" && readiness.canLoad {
        entry.mtp = EngineModelHost.mentionsMTPHead(entry.location)
      }
      if readiness.embeddingCandidate { entry.kind = "embedding" }
      else if readiness.canLoad && readiness.canChat { entry.kind = "chat" }
      else { entry.kind = "unsupported" }
      ModelLibraryInfo.enrich(&entry, ggufTemplate: template)
      EngineVisionLoader.adjustCapabilities(&entry, readiness: readiness)
      assessed.append(entry)
    }
    return assessed
  }

  static func folderEntry(id: String, name: String, source: String, folder: URL) -> EngineCatalogEntry {
    let config = HubModelFiles.json(folder.appendingPathComponent("config.json")) ?? [:]
    let bits = (config["quantization"] as? [String: Any])?["bits"] as? Int
    let sidecar = HubModelFiles.json(folder.appendingPathComponent("hf_quant_config.json"))
    let modelOpt = NativeModelOptImport.layout(config, sidecar: sidecar)
    let text = (config["text_config"] as? [String: Any])
      ?? (config["llm_config"] as? [String: Any])
    let context = (text?["max_position_embeddings"] ?? config["max_position_embeddings"]
      ?? text?["model_max_length"] ?? config["model_max_length"]) as? Int
    let ceiling = min((try? KVCacheGeometry(config: config))?.extendedContextTokens ?? 0, LocalMLXModel.maximumContextTokens)
    let extended = context.flatMap { ceiling >= 512 && ceiling > $0 ? ceiling : nil }
    let quantization = bits.map { "\($0)-bit" } ?? modelOpt?.algorithm.rawValue
    let draftConfig = HubModelFiles.json(folder.appendingPathComponent("draft_config.json"))
    let draftType = ((draftConfig?["draft_type"] as? String) ?? (config["draft_type"] as? String))?.lowercased()
    let parentLower = folder.deletingLastPathComponent().lastPathComponent.lowercased()
    let inferredRepo: String? =
      draftType == "nonian_qwen2_eagle3"
        || (folder.lastPathComponent.lowercased() == "editor" && parentLower.contains("nonian"))
      ? "Nonian-1.0/editor"
      : nil
    var entry = EngineCatalogEntry(
      id: id, name: name, source: source, format: bits == nil ? "safetensors" : "mlx", path: folder.path,
      sizeBytes: HubModelFiles.size(folder), quantization: quantization, contextTokens: context,
      extendedContextTokens: extended)
    if let inferredRepo { entry.repository = inferredRepo }
    // Rows 2124/2220: a requantized Flint build records its routed-expert width in mlx_export; a
    // width below the projections' declared width marks it reduced quality in the model library.
    if let expertBits = (config["mlx_export"] as? [String: Any])?["routed_expert_bits"] as? Int {
      entry.reducedQuality = expertBits < (bits ?? 4)
    }
    return entry
  }

  private static func relative(_ url: URL, to root: URL) -> String {
    let path = url.standardizedFileURL.path, base = root.standardizedFileURL.path + "/"
    return path.hasPrefix(base) ? String(path.dropFirst(base.count)) : url.lastPathComponent
  }

  private static func scanDirectoryForGGUF(at directory: URL) -> [URL] {
    HubModelFiles.files(under: directory).filter {
      $0.pathExtension.lowercased() == "gguf" && GGUFArtifactSet.isPrimary($0) && HubModelFiles.complete($0)
    }.sorted { $0.path < $1.path }
  }
}
