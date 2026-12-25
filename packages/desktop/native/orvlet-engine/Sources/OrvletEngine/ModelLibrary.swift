// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Darwin
import Foundation

/// What the Model library shows about a model on this Mac beyond what loading needs: its source
/// repository, license, capabilities and KV-cache shape, read from small local files only
/// (specs/orvlet-engine.md, "Models on this Mac"). Nothing here writes to any store.
enum ModelLibraryInfo {
  static func enrich(_ entry: inout EngineCatalogEntry, ggufTemplate: String?) {
    let location = entry.location
    let folder = entry.format == "gguf" ? location.deletingLastPathComponent() : location
    entry.deletable = entry.source == "orvlet"
    entry.repository = repository(of: entry, folder: folder) ?? entry.repository

    // License: Orvlet's download record, else the model card next to it, else Ollama's license layer.
    if entry.source == "orvlet", let record = HubModelFiles.json(folder.appendingPathComponent(".orvlet-model.json")) {
      let license = record["license"] as? [String: Any]
      entry.license = HubLicense.classify(id: license?["id"] as? String, name: license?["name"] as? String,
        link: license?["link"] as? String)
      if entry.repository == nil { entry.repository = record["repository"] as? String }
    } else if entry.source == "ollama" {
      entry.license = ollamaLicense(entry)
    }
    if entry.license == nil, let card = smallText(folder.appendingPathComponent("README.md"), maximumBytes: 256 * 1024) {
      entry.license = HubLicense.fromModelCard(card)
    }

    entry.accelerationComponents = LibraryAccelerationComponent.discover(entry, folder: folder)

    // Capabilities.
    if entry.kind == "embedding" {
      entry.capabilities = ["embedding"]
    } else {
      var capabilities = ["text"]
      var hasVision = false
      let template: String
      if entry.format == "gguf" {
        template = ggufTemplate ?? ""
      } else {
        let config = HubModelFiles.json(folder.appendingPathComponent("tokenizer_config.json"))
        template = (config?["chat_template"] as? String)
          ?? smallText(folder.appendingPathComponent("chat_template.jinja"), maximumBytes: 1 << 20) ?? ""
        let modelConfig = HubModelFiles.json(folder.appendingPathComponent("config.json")) ?? [:]
        let hasNonEmptyVisionConfig = (modelConfig["vision_config"] as? [String: Any]).map { !$0.isEmpty } ?? false
        if hasNonEmptyVisionConfig
          || FileManager.default.fileExists(atPath: folder.appendingPathComponent("preprocessor_config.json").path)
          || FileManager.default.fileExists(atPath: folder.appendingPathComponent("processor_config.json").path) {
          hasVision = true
        }
        let text = (modelConfig["text_config"] as? [String: Any])
          ?? (modelConfig["llm_config"] as? [String: Any]) ?? modelConfig
        let heads = (text["num_attention_heads"] as? Int)
          ?? (text["num_attention_heads"] as? [Int])?.max()
          ?? (text["num_attention_heads_per_layer"] as? [Int])?.max()
        // A config that writes 0 means "unset" (GLM-5.3-Flash ships head_dim: 0); a zero must never
        // reach the listing because the shared schema rejects it and one entry hides the whole list.
        let positive = { (value: Int?) in value.flatMap { $0 > 0 ? $0 : nil } }
        let inferredLayers = (text["num_hidden_layers"] as? Int)
          ?? (text["layers_block_type"] as? [String])?.count
          ?? (text["layers_config"] as? String)?.count
          ?? (text["hybrid_override_pattern"] as? String)?.count
          ?? (text["hybrid_override_pattern"] as? [String])?.joined().count
        entry.layers = positive(inferredLayers)
        let rawKVHeads = positive((text["num_key_value_heads"] as? Int) ?? (text["num_key_value_heads"] as? [Int])?.max())
        let geometryKVHeads = rawKVHeads == nil ? positive((try? KVCacheGeometry(config: modelConfig))?.kvHeads) : nil
        entry.kvHeads = rawKVHeads ?? geometryKVHeads ?? positive(heads)
        let hidden = positive(text["hidden_size"] as? Int)
        let headDim = positive(text["head_dim"] as? Int)
        entry.headSize = headDim ?? ((hidden != nil && (heads ?? 0) > 0) ? hidden! / heads! : nil)
        // The shape product above counts every layer; a checkpoint mixing full and linear attention
        // also states what only its growing layers cost (specs/orvlet-engine-qwen38-27b-mlx-4bit.md).
        if let bytes = hybridKVBytesPerToken(config: modelConfig) { entry.kvBytesPerToken = bytes }
      }
      capabilities += HubCatalog.templateCapabilities(template)
      entry.reasoningControls = EngineReasoningControls.read(template: template)
      if entry.format != "gguf" {
        // An MLX model's tool support is decided exactly as its load decides it (specs/orvlet-engine.md,
        // `supports_tools`), so the listing never offers tools the loaded model would refuse.
        let family = HubModelFiles.json(folder.appendingPathComponent("config.json"))?["model_type"] as? String ?? ""
        let tools = NativeModelLoadConfiguration.supportsTools(directory: folder, label: LocalMLXModel.displayName(folder), family: family)
        if !tools { capabilities.removeAll { $0 == "tools" } }
        else if !capabilities.contains("tools") {
          capabilities.insert("tools", at: capabilities.firstIndex(of: "reasoning") ?? capabilities.endIndex)
        }
      }
      if hasVision && !capabilities.contains("vision") {
        capabilities.append("vision")
      }
      entry.capabilities = capabilities
    }
  }

  /// The 16-bit cache bytes one token adds to an MLX checkpoint that mixes full-attention layers with
  /// linear-attention layers (Qwen3.5/3.6/3.8, Qwen3-Next): `KVCacheGeometry`'s growing layers only, the
  /// arithmetic the load path uses. Nil for every other layout (all full attention, sliding windows,
  /// latent attention, pooled caches, or a configuration the geometry cannot read), whose fit estimate
  /// keeps the shape product (specs/orvlet-engine.md, "Models on this Mac").
  static func hybridKVBytesPerToken(config: [String: Any]) -> UInt64? {
    guard let geometry = try? KVCacheGeometry(config: config), geometry.stateLayers > 0,
      geometry.fullAttentionLayers > 0, geometry.fullAttentionLayers < geometry.layers,
      geometry.slidingLayers == 0, geometry.latent == nil, geometry.compressedPoolBytesPerToken == 0,
      geometry.sharedLatentBytesPerLayer == nil else { return nil }
    let bytes = geometry.kvBytesPerToken
    return bytes > 0 ? bytes : nil
  }

  /// The repository a model came from, from where the store keeps it.
  static func repository(of entry: EngineCatalogEntry, folder: URL) -> String? {
    let parts = entry.id.split(separator: "/").map(String.init)
    switch entry.source {
    case "huggingface":
      return parts.count >= 2 ? parts[0] + "/" + parts[1] : nil
    case "lmstudio":
      return parts.count >= 3 ? parts[1] + "/" + parts[2] : nil
    default:
      return nil
    }
  }

  static func ollamaLicense(_ entry: EngineCatalogEntry) -> HubLicense? {
    // ollama/<family>:<tag>; manifests sit beside the blobs folder.
    let name = entry.id.dropFirst("ollama/".count)
    guard let colon = name.lastIndex(of: ":") else { return nil }
    let family = String(name[..<colon]), tag = String(name[name.index(after: colon)...])
    let models = entry.location.deletingLastPathComponent().deletingLastPathComponent()
    let manifest = models.appendingPathComponent("manifests/registry.ollama.ai/library")
      .appendingPathComponent(family).appendingPathComponent(tag)
    guard HubModelFiles.safeComponent(family), HubModelFiles.safeComponent(tag),
      let layers = HubModelFiles.json(manifest)?["layers"] as? [[String: Any]],
      let digest = layers.first(where: { ($0["mediaType"] as? String)?.hasSuffix("license") == true })?["digest"] as? String
    else { return nil }
    let blob = models.appendingPathComponent("blobs/" + digest.replacingOccurrences(of: ":", with: "-"))
    guard let text = smallText(blob, maximumBytes: 64 * 1024, prefixOnly: true) else { return nil }
    let first = text.split(separator: "\n").map { $0.trimmingCharacters(in: .whitespaces) }.first { !$0.isEmpty } ?? ""
    let lowered = text.prefix(4096).lowercased()
    let id: String? =
      lowered.contains("apache license") ? "apache-2.0"
      : lowered.contains("mit license") ? "mit"
      : lowered.contains("llama 3") || lowered.contains("llama 2") ? "llama"
      : lowered.contains("gemma") ? "gemma"
      : nil
    return HubLicense.classify(id: id, name: String(first.prefix(120)))
  }

  static func smallText(_ url: URL, maximumBytes: Int, prefixOnly: Bool = false) -> String? {
    guard let handle = try? FileHandle(forReadingFrom: url) else { return nil }
    defer { try? handle.close() }
    guard let data = try? handle.read(upToCount: maximumBytes + 1) else { return nil }
    if data.count > maximumBytes && !prefixOnly { return nil }
    return String(decoding: data.prefix(maximumBytes), as: UTF8.self)
  }

  // MARK: Delete

  /// Deletes a model from Orvlet's own models folder: its top-level folder, or a GGUF file (with its
  /// split set) placed directly in the folder. Anything else is refused, and so is any path that
  /// does not resolve inside the models folder.
  static func delete(_ entry: EngineCatalogEntry, modelsDirectory: URL) throws -> Int64 {
    guard entry.source == "orvlet", entry.deletable == true else {
      throw CoreFailure(code: "not_deletable",
        message: "Orvlet deletes only models in its own models folder. Remove \(entry.name) in the app that downloaded it.")
    }
    let root = modelsDirectory.standardizedFileURL.resolvingSymlinksInPath()
    let target = entry.location.standardizedFileURL
    let rootPath = root.path.hasSuffix("/") ? root.path : root.path + "/"
    // The first path component below the models folder is what is deleted.
    let resolvedTargetParent = target.deletingLastPathComponent().resolvingSymlinksInPath().path
    let resolvedTarget = resolvedTargetParent + "/" + target.lastPathComponent
    guard resolvedTarget.hasPrefix(rootPath) else {
      throw CoreFailure(code: "not_deletable", message: "\(entry.name) is not inside Orvlet's models folder.")
    }
    let relative = String(resolvedTarget.dropFirst(rootPath.count))
    let parts = relative.split(separator: "/").map(String.init)
    guard let first = parts.first, !first.hasPrefix("."), first != "..", !parts.contains("..") else {
      throw CoreFailure(code: "not_deletable", message: "\(entry.name) is not inside Orvlet's models folder.")
    }
    let top = root.appendingPathComponent(first)
    var info = stat()
    guard lstat(top.path, &info) == 0 else {
      throw CoreFailure(code: "model_not_found", message: "\(entry.name) is no longer in the models folder.")
    }
    guard info.st_mode & S_IFMT != S_IFLNK else {
      throw CoreFailure(code: "not_deletable", message: "\(first) is a link to another place. Remove the link in Finder.")
    }
    var victims: [URL] = [top]
    if parts.count == 1, let split = GGUFArtifactSet.splitName(first) {
      victims = (1...split.count).map { root.appendingPathComponent(split.filename($0)) }
    }
    let bytes = HubModelFiles.size(parts.count == 1 ? entry.location : top)
    for victim in victims where FileManager.default.fileExists(atPath: victim.path) {
      try FileManager.default.removeItem(at: victim)
    }
    return bytes
  }
}
