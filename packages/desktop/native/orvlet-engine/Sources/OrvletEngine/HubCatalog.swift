// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Philip John Basile. Licensed under the Apache License, Version 2.0.
// Modified for the Orvlet Engine: search query items from the earlier project's HubSearchFilters.swift, GGUF
// variant grouping and manifest checks from HubGGUFVariants.swift, and safetensors byte counts from
// HubInstallFit.swift; both supported hubs return source-tagged Codable results for the control
// channel.

import Foundation

enum ModelHubSource: String, Codable, Sendable {
  case huggingface
  case modelscope

  var displayName: String { self == .huggingface ? "Hugging Face" : "ModelScope" }
  var defaultBaseURL: URL {
    URL(string: self == .huggingface ? "https://huggingface.co" : "https://modelscope.cn")!
  }
}

/// A file of a repository at one commit, as the Hub lists it with `blobs=true`.
struct HubFile: Codable, Sendable, Equatable {
  let path: String
  let size: Int64
  /// The LFS object's SHA-256, for files stored in LFS.
  let sha256: String?
  /// The Git blob id (SHA-1 of `blob <size>\0<bytes>`), for every file.
  let gitOid: String?
}

/// One GGUF variant: a single file or a complete split set.
struct HubGGUFVariant: Codable, Sendable, Equatable {
  let name: String
  /// `Q4_K_M`, `Q8_0`, `BF16` … parsed from the file name, when recognizable.
  let quantization: String?
  let files: [HubFile]
  let totalBytes: Int64
  /// Why it cannot be downloaded, when it cannot.
  let unavailableReason: String?
  /// The repository's vision projector (`mmproj*.gguf`) for this variant, when one is listed in the same folder (row 2457).
  var projector: HubFile? = nil
}

/// A companion drafter that ships in the same repository (specs/orvlet-engine-companion-drafter-download-row-2290.md):
/// a `draft/` DFlash 2 package for an MLX target.
struct HubCompanionDrafter: Codable, Sendable, Equatable {
  /// A config-declared family, or unclassified until the pinned config is read.
  let kind: String
  let files: [HubFile]
  let totalBytes: Int64
  var licenseEvidence: HubCompanionLicense? = nil
}

struct HubSearchResult: Codable, Sendable, Equatable {
  let source: ModelHubSource
  let id: String
  let author: String
  /// `mlx` or `gguf`, the format that was searched.
  let format: String
  let downloads: Int
  let likes: Int
  let lastModified: String?
  let pipelineTag: String?
  /// `false`, `auto` or `manual`.
  let gated: String
  let license: HubLicense
  /// Bytes of the weights, from safetensors tensor counts (MLX) or the GGUF total of one variant.
  let weightBytes: Int64?
  let parameterCount: Int64?
  let contextTokens: Int?
  let quantization: String?
  let tags: [String]
  var description: String? = nil
  var architecture: String? = nil
}

struct HubModelDetails: Codable, Sendable, Equatable {
  struct Shape: Codable, Sendable, Equatable {
    let layers: Int?
    let kvHeads: Int?
    let headSize: Int?
    /// Only for a checkpoint that mixes full and linear attention: the 16-bit bytes per token of its
    /// growing layers (`ModelLibraryInfo.hybridKVBytesPerToken`); absent otherwise.
    var kvBytesPerToken: UInt64? = nil
  }
  let source: ModelHubSource
  let id: String
  let revision: String
  let format: String
  let gated: String
  let license: HubLicense
  let pipelineTag: String?
  /// Files an MLX download takes (empty for GGUF, which downloads one variant).
  let files: [HubFile]
  let totalBytes: Int64
  let variants: [HubGGUFVariant]
  let weightBytes: Int64?
  let contextTokens: Int?
  let quantization: String?
  let shape: Shape?
  let capabilities: [String]
  var downloads: Int? = nil
  var likes: Int? = nil
  var lastModified: String? = nil
  var parameterCount: Int64? = nil
  var architecture: String? = nil
  var description: String? = nil
  /// The model card without its front matter, at most 512 KiB; nil when the card could not be read.
  var card: String?
  var cardTruncated: Bool = false
  var measuredPlanSpeeds: [EnginePlanMeasurements.Point]? = nil
  var planCalibrationShape: EnginePlanCalibration.Shape? = nil
  var calibratedPlanSpeeds: [EnginePlanCalibration.Point]? = nil
  /// A companion drafter shipped beside the model (`draft/`); nil when the repository has none.
  var drafter: HubCompanionDrafter? = nil
  /// Why this repository cannot be downloaded, when it cannot.
  var unavailableReason: String?
}

enum HubCatalog {
  static let searchLimit = 40
  static let sorts: Set<String> = ["downloads", "likes", "lastModified", "trendingScore"]
  static let formats: Set<String> = ["mlx", "gguf"]

  // MARK: Search

  static func searchQuery(query: String, format: String, author: String?, task: String?, sort: String?) throws -> [URLQueryItem] {
    let text = query.trimmingCharacters(in: .whitespacesAndNewlines)
    guard text.utf8.count <= 200 else { throw CoreFailure(code: "invalid_input", message: "The search text is too long.") }
    guard formats.contains(format) else { throw CoreFailure(code: "invalid_input", message: "Choose MLX or GGUF.") }
    var items = [URLQueryItem(name: "filter", value: format)]
    if !text.isEmpty { items.append(URLQueryItem(name: "search", value: text)) }
    if let author = author?.trimmingCharacters(in: .whitespacesAndNewlines), !author.isEmpty {
      guard HubModelFiles.safeComponent(author) else {
        throw CoreFailure(code: "invalid_input", message: "An author is a Hugging Face user or organization name.")
      }
      items.append(URLQueryItem(name: "author", value: author))
    }
    if let task = task?.trimmingCharacters(in: .whitespacesAndNewlines), !task.isEmpty {
      guard HubModelFiles.safeComponent(task) else { throw CoreFailure(code: "invalid_input", message: "Unknown task.") }
      items.append(URLQueryItem(name: "pipeline_tag", value: task))
    }
    let order = sort.flatMap { sorts.contains($0) ? $0 : nil } ?? "downloads"
    items.append(URLQueryItem(name: "sort", value: order))
    items.append(URLQueryItem(name: "direction", value: "-1"))
    items.append(URLQueryItem(name: "limit", value: String(searchLimit)))
    for expand in ["downloads", "likes", "gated", "cardData", "lastModified", "pipeline_tag", "tags", "safetensors", "gguf", "config"] {
      items.append(URLQueryItem(name: "expand[]", value: expand))
    }
    return items
  }

  static func parseSearch(_ object: Any, format: String, source: ModelHubSource = .huggingface) throws -> [HubSearchResult] {
    guard let items = object as? [[String: Any]], items.count <= 1000 else {
      throw HubClient.failure("\(source.displayName) returned search results Orvlet cannot read.")
    }
    return items.compactMap { item in
      guard let id = item["id"] as? String, HubModelFiles.validID(id) else { return nil }
      let tags = (item["tags"] as? [String] ?? []).prefix(64)
      let gguf = item["gguf"] as? [String: Any]
      let safetensors = item["safetensors"] as? [String: Any]
      let config = item["config"] as? [String: Any]
      let parameters = (safetensors?["total"] as? NSNumber)?.int64Value ?? (gguf?["total"] as? NSNumber)?.int64Value
      let weightBytes: Int64? = format == "gguf"
        ? nil  // The GGUF total counts parameters; each variant's size is known only from its files.
        : listingWeightBytes(safetensors, id: id, tags: Array(tags))
      let architecture = (gguf?["architecture"] as? String)
        ?? (config?["model_type"] as? String)
        ?? ((config?["architectures"] as? [String])?.first)
      return HubSearchResult(
        source: source, id: id, author: String(id.split(separator: "/").first ?? ""), format: format,
        downloads: (item["downloads"] as? NSNumber)?.intValue ?? 0, likes: (item["likes"] as? NSNumber)?.intValue ?? 0,
        lastModified: item["lastModified"] as? String, pipelineTag: item["pipeline_tag"] as? String,
        gated: gatedValue(item["gated"]), license: HubLicense.fromHub(item), weightBytes: weightBytes,
        parameterCount: parameters, contextTokens: (gguf?["context_length"] as? NSNumber)?.intValue,
        quantization: quantizationTag(Array(tags)),
        tags: tags.filter { !$0.hasPrefix("base_model:") && !$0.hasPrefix("license:") && !$0.hasPrefix("region:") }
          .prefix(16).map { String($0.prefix(64)) },
        architecture: architecture.map { String($0.prefix(128)) })
    }
  }

  // MARK: Details

  /// Parses `/api/models/<id>?blobs=true`: the commit, files with checksums, license and gating.
  static func parseDetails(_ object: Any, repository: String, format: String, source: ModelHubSource = .huggingface) throws -> HubModelDetails {
    guard let item = object as? [String: Any], item["id"] as? String == repository, HubModelFiles.validID(repository),
      let revision = HubModelFiles.immutableRevision(item["sha"] as? String),
      let siblings = item["siblings"] as? [[String: Any]], siblings.count <= 50_000 else {
      throw HubClient.failure("\(source.displayName) did not return this model's files at a fixed commit.")
    }
    guard formats.contains(format) else { throw CoreFailure(code: "invalid_input", message: "Choose MLX or GGUF.") }
    var files: [HubFile] = []
    for sibling in siblings {
      guard let path = sibling["rfilename"] as? String else { continue }
      let lfs = sibling["lfs"] as? [String: Any]
      let size = (sibling["size"] as? NSNumber)?.int64Value ?? (lfs?["size"] as? NSNumber)?.int64Value ?? -1
      let digest = (lfs?["sha256"] ?? lfs?["oid"] ?? sibling["sha256"]) as? String
      let sha = digest.flatMap { value -> String? in
        let hash = value.hasPrefix("sha256:") ? String(value.dropFirst(7)) : value
        return validHash(hash, length: 64) ? hash.lowercased() : nil
      }
      let oid = (sibling["blobId"] as? String).flatMap { validHash($0, length: 40) ? $0.lowercased() : nil }
      files.append(HubFile(path: path, size: size, sha256: sha, gitOid: oid))
    }
    let config = item["config"] as? [String: Any] ?? [:]
    let tags = item["tags"] as? [String] ?? []
    let gguf = item["gguf"] as? [String: Any]
    let safetensors = item["safetensors"] as? [String: Any]
    let downloads = (item["downloads"] as? NSNumber)?.intValue
    let likes = (item["likes"] as? NSNumber)?.intValue
    let lastModified = item["lastModified"] as? String
    let parameterCount = (safetensors?["total"] as? NSNumber)?.int64Value ?? (gguf?["total"] as? NSNumber)?.int64Value
    let architecture = ((gguf?["architecture"] as? String)
      ?? (config["model_type"] as? String)
      ?? ((config["architectures"] as? [String])?.first)).map { String($0.prefix(128)) }
    var capabilities = ["text"]
    let template = (gguf?["chat_template"] as? String)
      ?? ((config["tokenizer_config"] as? [String: Any])?["chat_template"] as? String)
      ?? (config["chat_template_jinja"] as? String) ?? ""
    capabilities += templateCapabilities(template)
    if files.contains(where: { ["preprocessor_config.json", "processor_config.json"].contains($0.path) })
      || (item["pipeline_tag"] as? String) == "image-text-to-text" { capabilities.append("vision") }
    if ["feature-extraction", "sentence-similarity"].contains(item["pipeline_tag"] as? String ?? "") {
      capabilities = ["embedding"]
    }
    let gated = gatedValue(item["gated"])
    var details: HubModelDetails
    if format == "gguf" {
      let variants = ggufVariants(files)
      details = HubModelDetails(
        source: source, id: repository, revision: revision, format: format, gated: gated, license: HubLicense.fromHub(item),
        // Row 2457: a GGUF picker offers the variant files and the small side files (tokenizer,
        // template, card, license) the repository lists safely; another `.gguf` is another model.
        pipelineTag: item["pipeline_tag"] as? String,
        files: files.filter { file in
          guard HubModelFiles.safeDownloadPath(file.path) else { return false }
          return file.path.lowercased().hasSuffix(".gguf") || file.path.hasSuffix(ModelArtifactSignature.filename)
            || !mlxFiles([file]).isEmpty
        },
        totalBytes: 0, variants: variants,
        weightBytes: nil, contextTokens: (gguf?["context_length"] as? NSNumber)?.intValue, quantization: nil, shape: nil,
        capabilities: Array(Set(capabilities)).sorted(),
        downloads: downloads, likes: likes, lastModified: lastModified,
        parameterCount: parameterCount, architecture: architecture)
      if variants.isEmpty { details.unavailableReason = "This repository has no GGUF files." }
    } else {
      let selected = mlxFiles(files)
      let weights = selected.filter { $0.path.hasSuffix(".safetensors") }
      let bits = (config["quantization_config"] as? [String: Any])?["bits"] as? Int
      details = HubModelDetails(
        source: source, id: repository, revision: revision, format: format, gated: gated, license: HubLicense.fromHub(item),
        pipelineTag: item["pipeline_tag"] as? String, files: selected,
        totalBytes: selected.reduce(0) { $0 + max(0, $1.size) }, variants: [],
        weightBytes: weights.isEmpty ? nil : weights.reduce(0) { $0 + max(0, $1.size) }, contextTokens: nil,
        quantization: bits.map { "\($0)-bit" } ?? quantizationTag(tags), shape: nil,
        capabilities: Array(Set(capabilities)).sorted(),
        downloads: downloads, likes: likes, lastModified: lastModified,
        parameterCount: parameterCount, architecture: architecture,
        drafter: mlxCompanionDrafter(files))
      details.unavailableReason = mlxProblem(selected, source: source)
    }
    if gated != "false" {
      details.unavailableReason = "This model is gated on \(source.displayName) and Orvlet does not download gated models."
    }
    return details
  }

  /// Adds what config.json says: the trained context and the KV-cache shape.
  static func applyConfig(_ object: Any?, to details: inout HubModelDetails) {
    guard let root = object as? [String: Any] else { return }
    let config = root["text_config"] as? [String: Any] ?? root
    let context = (config["max_position_embeddings"] ?? root["max_position_embeddings"]
      ?? config["model_max_length"] ?? root["model_max_length"]) as? Int
    let positive = { (value: Int?) in value.flatMap { $0 > 0 ? $0 : nil } }
    let layers = positive(config["num_hidden_layers"] as? Int)
    let heads = positive(config["num_attention_heads"] as? Int)
    let kvHeads = positive((config["num_key_value_heads"] as? Int) ?? heads)
    let hidden = positive(config["hidden_size"] as? Int)
    let headSize = positive(config["head_dim"] as? Int) ?? ((hidden != nil && heads != nil && heads! > 0) ? hidden! / heads! : nil)
    let bits = ((root["quantization"] ?? root["quantization_config"]) as? [String: Any])?["bits"] as? Int
    let architecture = ((root["model_type"] as? String)
      ?? (config["model_type"] as? String)
      ?? ((root["architectures"] as? [String])?.first)).map { String($0.prefix(128)) } ?? details.architecture
    details = HubModelDetails(
      source: details.source, id: details.id, revision: details.revision, format: details.format, gated: details.gated, license: details.license,
      pipelineTag: details.pipelineTag, files: details.files, totalBytes: details.totalBytes, variants: details.variants,
      weightBytes: details.weightBytes, contextTokens: context ?? details.contextTokens,
      quantization: bits.map { "\($0)-bit" } ?? details.quantization,
      shape: HubModelDetails.Shape(layers: layers, kvHeads: kvHeads, headSize: headSize,
        kvBytesPerToken: ModelLibraryInfo.hybridKVBytesPerToken(config: root)),
      capabilities: root["vision_config"] != nil && !details.capabilities.contains("vision")
        ? (details.capabilities + ["vision"]).sorted() : details.capabilities,
      downloads: details.downloads, likes: details.likes, lastModified: details.lastModified,
      parameterCount: details.parameterCount, architecture: architecture, description: details.description,
      card: details.card, cardTruncated: details.cardTruncated, drafter: details.drafter,
      unavailableReason: details.unavailableReason)
    details.planCalibrationShape = EnginePlanCalibration.Shape.parse(root)
  }

  /// The quantization method of a safetensors checkpoint made for another runtime, from its
  /// config.json; nil for MLX models. MLX writes `quantization` (bits, group size, mode) and may
  /// mirror it in `quantization_config` without `quant_method`; bitsandbytes, GPTQ, AWQ, FP8 and
  /// compressed-tensors (NVFP4) checkpoints name `quantization_config.quant_method` instead.
  static func nonMLXQuantization(_ object: Any?) -> String? {
    guard let root = object as? [String: Any] else { return nil }
    for config in [root, root["text_config"] as? [String: Any]].compactMap({ $0 }) {
      if config["quantization"] is [String: Any] { return nil }
      guard let quantization = config["quantization_config"] as? [String: Any] else { continue }
      if let method = quantization["quant_method"] as? String, !method.trimmingCharacters(in: .whitespaces).isEmpty {
        return String(method.prefix(64))
      }
      if quantization["bits"] == nil { return "an unrecognized method" }
    }
    return nil
  }

  // MARK: File selection

  /// The files an MLX or safetensors download takes: weights, configuration, tokenizer, chat
  /// template, model card and license. No pickles, no code, nothing nested except the sentence
  /// encoder's pooling configuration.
  static func mlxFiles(_ files: [HubFile]) -> [HubFile] {
    files.filter { file in
      if file.path == ModelArtifactSignature.filename || file.path == "1_Pooling/config.json" { return true }
      guard !file.path.contains("/"), HubModelFiles.safeComponent(file.path) else { return false }
      let name = file.path.lowercased()
      if file.path == "d2t.npy" || name == "notice" { return true }
      if name == "readme.md" || name.hasPrefix("license") || name == "tokenizer.model" { return true }
      return [".safetensors", ".json", ".tiktoken", ".txt", ".jinja"].contains { name.hasSuffix($0) }
    }.sorted { $0.path < $1.path }
  }

  /// The `draft/` DFlash 2 package that ships beside an MLX target. Only a package with its own
  /// config, at least one safetensors shard and verifiable checksums is offered; a malformed
  /// companion is left out rather than making the target undownloadable
  /// (specs/orvlet-engine-companion-drafter-download-row-2290.md).
  static func mlxCompanionDrafter(_ files: [HubFile]) -> HubCompanionDrafter? {
    let prefix = "draft/"
    let prefixed = files.filter { $0.path.hasPrefix(prefix) }
    guard prefixed.contains(where: { $0.path == prefix + "config.json" }) else { return nil }
    let selected = prefixed.filter { file in
      let parts = file.path.split(separator: "/", omittingEmptySubsequences: false)
      guard parts.count == 2, let name = parts.last.map(String.init), HubModelFiles.safeComponent(name) else { return false }
      let lower = name.lowercased()
      return HubCompanionLicense.evidenceFile(file) || [".safetensors", ".json", ".tiktoken", ".txt", ".model"].contains { lower.hasSuffix($0) }
    }.sorted { $0.path < $1.path }
    guard selected.contains(where: { $0.path.hasSuffix(".safetensors") }) else { return nil }
    guard selected.allSatisfy({ file in
      file.size > 0 && file.gitOid != nil && (!file.path.hasSuffix(".safetensors") || file.sha256 != nil)
    }) else { return nil }
    return HubCompanionDrafter(kind: "unclassified", files: selected, totalBytes: selected.reduce(0) { $0 + $1.size })
  }

  static func mlxProblem(_ files: [HubFile], source: ModelHubSource = .huggingface) -> String? {    let names = Set(files.map(\.path))
    guard names.contains("config.json") else { return "This repository has no config.json, so it is not an MLX or safetensors model." }
    guard files.contains(where: { $0.path.hasSuffix(".safetensors") }) else { return "This repository has no safetensors weights." }
    let hasSlowBPE = names.contains("vocab.json") && names.contains("merges.txt") && names.contains("tokenizer_config.json")
    guard names.contains("tokenizer.json") || names.contains("tokenizer.model") || hasSlowBPE else { return "This repository has no tokenizer." }
    let bad: HubFile?
    if source == .modelscope {
      bad = files.first(where: { $0.size <= 0 || $0.sha256 == nil })
    } else {
      bad = files.first { file in
        if file.path == "d2t.npy", file.sha256 != nil { return file.size <= 0 }
        return file.size < 0 || file.gitOid == nil || (file.path.hasSuffix(".safetensors") && file.sha256 == nil)
      }
    }
    if let bad {
      return "\(source.displayName) did not list a supported size and checksum for \(bad.path)."
    }
    return nil
  }

  /// Groups GGUF files into variants: one file, or a complete `-NNNNN-of-NNNNN` split set.
  /// Projectors (`mmproj`) are left out; the engine serves text. DFlash drafter files (`dflash-*`,
  /// as Meta's Muse Glimmer GGUF repository ships beside its models) are left out too: a drafter
  /// cannot hold a chat, and as the smallest file it would otherwise sort first.
  static func ggufVariants(_ files: [HubFile]) -> [HubGGUFVariant] {
    var groups: [String: [HubFile]] = [:]
    for file in files where file.path.lowercased().hasSuffix(".gguf") {
      let name = (file.path as NSString).lastPathComponent
      guard !isCompanionGGUF(name), safePath(file.path) else { continue }
      let parent = (file.path as NSString).deletingLastPathComponent
      let key = GGUFArtifactSet.splitName(name).map { (parent.isEmpty ? "" : parent + "/") + $0.prefix } ?? file.path
      groups[key, default: []].append(file)
    }
    return groups.map { key, members -> HubGGUFVariant in
      let ordered = members.sorted { $0.path < $1.path }
      var issue: String?
      var total: Int64 = 0
      for file in ordered {
        if file.size <= 0 { issue = "The hub did not list a size for every file." } else { total += file.size }
        if file.sha256 == nil { issue = "The hub did not list a SHA-256 checksum for every file." }
      }
      if let first = ordered.first, let split = GGUFArtifactSet.splitName((first.path as NSString).lastPathComponent) {
        let consistent = (1...256).contains(split.count) && ordered.count == split.count
          && ordered.enumerated().allSatisfy { index, file in
            let part = GGUFArtifactSet.splitName((file.path as NSString).lastPathComponent)
            return part?.number == index + 1 && part?.count == split.count && part?.prefix == split.prefix
          }
        if !consistent { issue = "This commit does not contain a complete, consistently numbered GGUF split set." }
      } else if ordered.count != 1 {
        issue = "Conflicting GGUF variant names."
      }
      let name = key.hasSuffix(".gguf") ? String(key.dropLast(5)) : key
      return HubGGUFVariant(name: name, quantization: quantization(of: name), files: ordered, totalBytes: total,
        unavailableReason: issue, projector: projector(for: ordered.first, among: files))
    }.sorted { $0.totalBytes == $1.totalBytes ? $0.name < $1.name : $0.totalBytes < $1.totalBytes }
  }

  /// The vision projector beside a model file: an `mmproj*.gguf` in the same folder, preferring F16, then BF16, then the smallest.
  static func projector(for model: HubFile?, among files: [HubFile]) -> HubFile? {
    guard let model else { return nil }
    let parent = (model.path as NSString).deletingLastPathComponent
    let candidates = files.filter {
      let name = ($0.path as NSString).lastPathComponent.lowercased()
      return name.hasPrefix("mmproj") && name.hasSuffix(".gguf") && ($0.path as NSString).deletingLastPathComponent == parent
        && safePath($0.path) && $0.size > 0 && $0.sha256 != nil
    }
    func rank(_ file: HubFile) -> Int {
      let name = file.path.lowercased()
      return name.contains("f16") && !name.contains("bf16") ? 0 : name.contains("bf16") ? 1 : 2
    }
    return candidates.min { rank($0) == rank($1) ? $0.size < $1.size : rank($0) < rank($1) }
  }

  /// A GGUF that only accompanies a model: a vision projector, a DFlash drafter, or an SSD Engram table container.
  static func isCompanionGGUF(_ name: String) -> Bool {
    let lower = name.lowercased()
    return lower.hasPrefix("mmproj") || lower.hasPrefix("dflash-") || lower.hasPrefix("engram-") || lower.contains("-engram-")
  }

  static func safePath(_ path: String) -> Bool {
    let parts = path.split(separator: "/", omittingEmptySubsequences: false)
    return path.utf8.count <= 1024 && (1...4).contains(parts.count) && parts.allSatisfy { HubModelFiles.safeComponent(String($0)) }
  }

  static func validHash(_ value: String, length: Int) -> Bool {
    value.utf8.count == length && value.lowercased().utf8.allSatisfy { (48...57).contains($0) || (97...102).contains($0) }
  }

  // MARK: Helpers

  private static let toolsVariablePattern = try! NSRegularExpression(pattern: #"(?<![A-Za-z0-9_])tools(?![A-Za-z0-9_])"#)

  /// True when a chat template references a `tools` identifier (rather than only historical
  /// `tool_calls` or `<｜tool▁call▁begin｜>` markers that ignore tool definitions, as in
  /// DeepSeek-R1-Distill and DeepCoder templates).
  static func referencesToolsVariable(_ template: String) -> Bool {
    let range = NSRange(template.startIndex..., in: template)
    return toolsVariablePattern.firstMatch(in: template, range: range) != nil
  }

  /// `tools` and `reasoning` from a chat template's own words.
  static func templateCapabilities(_ template: String) -> [String] {
    var result: [String] = []
    if referencesToolsVariable(template) { result.append("tools") }
    if template.contains("<think>") || template.contains("enable_thinking") || template.contains("reasoning_content")
      || template.contains("[THINK]") || template.contains("<|START_THINKING|>") {
      result.append("reasoning")
    }
    return result
  }

  static func quantization(of name: String) -> String? {
    let pattern = #"(?i)(IQ[1-4]_[A-Z]+|Q[2-8]_K(_[SML]|_XL)?|Q[4-8]_[01]|Q[4-8]_K|BF16|F16|F32|MXFP4|TQ[12]_0)"#
    guard let range = name.range(of: pattern, options: .regularExpression) else { return nil }
    return name[range].uppercased()
  }

  static func quantizationTag(_ tags: [String]) -> String? {
    tags.first { ["2-bit", "3-bit", "4-bit", "5-bit", "6-bit", "8-bit"].contains($0) }
  }

  static func gatedValue(_ value: Any?) -> String {
    if let flag = value as? Bool { return flag ? "manual" : "false" }
    if let text = value as? String, ["auto", "manual"].contains(text) { return text }
    return "false"
  }

  /// The weights' size from a listing. The Hub counts logical parameters, also for MLX's packed
  /// quantized tensors (stored as U32), so for a quantized repository the size is the parameter
  /// count times its bits plus the 16-bit scale and bias of every 64-value group. Nil when the bits
  /// of a packed repository are not stated: no number is better than a wrong one.
  static func listingWeightBytes(_ safetensors: [String: Any]?, id: String, tags: [String]) -> Int64? {
    let counts = safetensors?["parameters"] as? [String: Any] ?? [:]
    let packed = counts.keys.contains { $0.uppercased() == "U32" }
    guard packed else { return tensorBytes(safetensors) }
    guard let bits = quantizationBits(id: id, tags: tags),
      let total = (safetensors?["total"] as? NSNumber)?.int64Value, total > 0 else { return nil }
    return Int64((Double(total) * (Double(bits) / 8 + 4.0 / 64)).rounded())
  }

  static func quantizationBits(id: String, tags: [String]) -> Int? {
    if let tag = quantizationTag(tags), let bits = Int(tag.prefix { $0.isNumber }) { return bits }
    guard let range = id.range(of: #"(?i)(^|[-_])([2-8])-?bit"#, options: .regularExpression) else { return nil }
    return Int(id[range].filter(\.isNumber))
  }

  /// The bytes of the tensors a listing's safetensors metadata counts (element counts by type).
  /// Nil when it names a type whose width is not known here.
  static func tensorBytes(_ safetensors: [String: Any]?) -> Int64? {
    guard let counts = safetensors?["parameters"] as? [String: Any], !counts.isEmpty else { return nil }
    let widths: [String: Int64] = [
      "F64": 8, "I64": 8, "U64": 8, "F32": 4, "I32": 4, "U32": 4, "F16": 2, "BF16": 2, "I16": 2, "U16": 2,
      "F8_E4M3": 1, "F8_E5M2": 1, "F8_E8M0": 1, "I8": 1, "U8": 1, "BOOL": 1,
    ]
    var total: Int64 = 0
    for (type, value) in counts {
      guard let width = widths[type.uppercased()], let count = (value as? NSNumber)?.int64Value, count >= 0,
        count <= Int64.max / 8 else { return nil }
      let (sum, overflow) = total.addingReportingOverflow(count * width)
      guard !overflow else { return nil }
      total = sum
    }
    return total > 0 ? total : nil
  }
}
