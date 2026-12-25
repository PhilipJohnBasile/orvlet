// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import CoreFoundation
import Foundation

/// The bounded ModelScope Hub API adapter used by explicit Model library requests. Downloads are
/// made available only when details include the API's resolved 40-character commit, a supported
/// SHA-256 for every selected file, and explicit license metadata.
enum ModelScopeCatalog {
  static let searchLimit = 40

  static func searchQuery(query: String, format: String, author: String?, task: String?, sort: String?) throws -> [URLQueryItem] {
    let text = query.trimmingCharacters(in: .whitespacesAndNewlines)
    guard text.utf8.count <= 200 else { throw CoreFailure(code: "invalid_input", message: "The search text is too long.") }
    guard HubCatalog.formats.contains(format) else { throw CoreFailure(code: "invalid_input", message: "Choose MLX or GGUF.") }
    // ModelScope filters by the repository's declared library (`library:mlx`, `library:gguf`);
    // parseSearch checks the tag again, so a result is never labeled with a format it lacks.
    var items = [URLQueryItem(name: "page_size", value: String(searchLimit)), URLQueryItem(name: "filter.library", value: format)]
    if !text.isEmpty { items.append(URLQueryItem(name: "search", value: text)) }
    if let author = author?.trimmingCharacters(in: .whitespacesAndNewlines), !author.isEmpty {
      guard HubModelFiles.safeComponent(author) else { throw CoreFailure(code: "invalid_input", message: "An author is not a valid ModelScope namespace.") }
      items.append(URLQueryItem(name: "owner", value: author))
    }
    if let task = task?.trimmingCharacters(in: .whitespacesAndNewlines), !task.isEmpty {
      guard HubModelFiles.safeComponent(task) else { throw CoreFailure(code: "invalid_input", message: "Unknown task.") }
      items.append(URLQueryItem(name: "filter.task", value: task))
    }
    let order: String
    switch sort {
    case "likes": order = "likes"
    case "lastModified": order = "last_modified"
    case "downloads", "trendingScore", nil: order = "downloads"
    default: order = "downloads"
    }
    items.append(URLQueryItem(name: "sort", value: order))
    return items
  }

  static func parseSearch(_ object: Any, format: String) throws -> [HubSearchResult] {
    let data = try payload(object, operation: "search")
    guard let items = (data["models"] ?? data["Models"]) as? [[String: Any]], items.count <= 1000 else {
      throw HubClient.failure("ModelScope returned a model list Orvlet cannot read.")
    }
    return try items.compactMap { item in
      guard let id = string(item["id"] ?? item["Path"] ?? item["path"]), HubModelFiles.validID(id) else {
        throw HubClient.failure("ModelScope returned a model without a valid owner/name identifier.")
      }
      let tags = strings(item["tags"] ?? item["Tags"] ?? item["tasks"] ?? item["tasks_list"], limit: 64)
      guard declaresLibrary(tags, format: format) else { return nil }
      let task = string(item["pipeline_tag"] ?? item["task"] ?? item["Task"])
      let gated = gatedValue(item)
      return HubSearchResult(
        source: .modelscope,
        id: id,
        author: string(item["owner"] ?? item["author"] ?? item["Owner"]) ?? String(id.split(separator: "/").first ?? ""),
        format: format,
        downloads: integerAsInt(item["downloads"] ?? item["Downloads"]) ?? 0,
        likes: integerAsInt(item["likes"] ?? item["Likes"]) ?? 0,
        lastModified: string(item["last_modified"] ?? item["lastModified"] ?? item["LastUpdatedTime"]),
        pipelineTag: task,
        gated: gated,
        license: HubLicense.fromModelScope(item),
        weightBytes: integer(item["weight_bytes"] ?? item["weights_size"] ?? item["WeightBytes"]),
        parameterCount: integer(item["parameter_count"] ?? item["parameterCount"] ?? item["Params"]),
        contextTokens: integerAsInt(item["context_tokens"] ?? item["contextLength"]),
        quantization: string(item["quantization"] ?? item["Quantization"]),
        tags: tags.filter { !$0.lowercased().hasPrefix("license:") }.prefix(16).map { String($0.prefix(64)) },
        description: string(item["description"] ?? item["Description"] ?? item["summary"] ?? item["Summary"] ?? item["ChineseName"]).map { String($0.prefix(600)) },
        architecture: string(item["model_type"] ?? item["ModelType"] ?? item["architecture"]).map { String($0.prefix(128)) })
    }
  }

  static func resolvedCommit(_ object: Any, repository: String) throws -> String? {
    guard HubModelFiles.validID(repository) else { throw CoreFailure(code: "invalid_input", message: "Choose a valid ModelScope model.") }
    let data = try payload(object, operation: "model details")
    let id = string(data["id"] ?? data["Path"] ?? data["path"])
    guard id == repository else { throw HubClient.failure("ModelScope returned details for a different model.") }
    return immutableCommit(data)
  }

  /// The repository at its current head commit, from `client` (a ModelScope `HubClient`). The
  /// model-details API states no commit, so the default branch's file tree names the head, and the
  /// file list used for sizes and checksums is read again pinned to that commit.
  static func details(client: HubClient, repository: String, format: String, card: Bool) async throws -> HubModelDetails {
    let parts = repository.split(separator: "/").map(String.init)
    let object = try await client.json(client.url(["openapi", "v1", "models"] + parts))
    var revision = try resolvedCommit(object, repository: repository)
    if revision == nil {
      let head = try await client.json(client.repoFilesURL(repository: repository, revision: defaultBranch))
      revision = treeHeadCommit(head)
    }
    var fileList: Any?
    var contradicted = false
    if let pinned = revision {
      let tree = try await client.json(client.repoFilesURL(repository: repository, revision: pinned))
      // A pinned tree that reports another head was not served at that commit: fail closed.
      contradicted = treeContradicts(tree, commit: pinned)
      if !contradicted { fileList = tree }
    }
    var details = try parseDetails(object, repository: repository, format: format, filesObject: fileList, revision: revision)
    if contradicted {
      details.unavailableReason = "ModelScope listed files for a different commit. Downloads are unavailable for this result."
    }
    guard HubModelFiles.immutableRevision(details.revision) != nil else { return details }
    if format == "mlx", card || details.unavailableReason == nil, details.files.contains(where: { $0.path == "config.json" }) {
      // Read on every details request, including the one a download starts from: a safetensors
      // checkpoint quantized for another runtime (bitsandbytes, NVFP4 compressed-tensors, GPTQ)
      // has the same file names as an MLX model and must not be downloaded as one.
      let config = try? await client.json(client.fileURL(repository: repository, revision: details.revision, path: "config.json"),
        maximumBytes: 1 << 20)
      if details.unavailableReason == nil {
        if config == nil {
          details.unavailableReason = "ModelScope did not return this model's config.json. Downloads are unavailable for this result."
        } else if let method = HubCatalog.nonMLXQuantization(config) {
          details.unavailableReason = "This repository is quantized with \(method), which MLX cannot load. Downloads are unavailable for this result."
        }
      }
      if card { HubCatalog.applyConfig(config, to: &details) }
    }
    guard card else { return details }
    if let readme = try? await client.data(
      client.fileURL(repository: repository, revision: details.revision, path: "README.md"), maximumBytes: 4 << 20) {
      let text = HubLicense.cardBody(String(decoding: readme, as: UTF8.self))
      details.card = String(text.prefix(512 * 1024))
      details.cardTruncated = text.count > 512 * 1024
    }
    return details
  }

  /// ModelScope's default branch, the revision its official Hub client reads when none is named.
  static let defaultBranch = "master"

  /// The full head commit named by a ModelScope file tree (`Data.LatestCommitter`). The legacy API
  /// may give only `ShortId`; it is expanded only when exactly one listed file revision (each a full
  /// 40-character commit) starts with it. Anything else is unresolved, so downloads stay unavailable.
  static func treeHeadCommit(_ object: Any) -> String? {
    guard let committer = latestCommitter(object) else { return nil }
    if let id = string(committer["Id"] ?? committer["id"])?.lowercased(), let commit = HubModelFiles.immutableRevision(id) {
      return commit
    }
    guard let short = shortCommit(committer) else { return nil }
    let matches = Set(treeFiles(object).compactMap { item -> String? in
      guard let value = string(item["Revision"] ?? item["revision"])?.lowercased() else { return nil }
      return HubModelFiles.immutableRevision(value)
    }.filter { $0.hasPrefix(short) })
    return matches.count == 1 ? matches.first : nil
  }

  /// Whether a tree requested at `commit` reports a different head commit (the pin was not honored).
  static func treeContradicts(_ object: Any, commit: String) -> Bool {
    guard let committer = latestCommitter(object) else { return false }
    if let id = string(committer["Id"] ?? committer["id"])?.lowercased(), HubModelFiles.immutableRevision(id) != nil {
      return id != commit
    }
    guard let short = shortCommit(committer) else { return false }
    return !commit.hasPrefix(short)
  }

  private static func latestCommitter(_ object: Any) -> [String: Any]? {
    guard let root = object as? [String: Any], root["Success"] as? Bool != false, root["success"] as? Bool != false,
      let data = (root["Data"] ?? root["data"]) as? [String: Any] else { return nil }
    return (data["LatestCommitter"] ?? data["latestCommitter"]) as? [String: Any]
  }

  private static func shortCommit(_ committer: [String: Any]) -> String? {
    guard let short = string(committer["ShortId"] ?? committer["shortId"])?.lowercased(), (7...40).contains(short.count),
      short.utf8.allSatisfy({ (48...57).contains($0) || (97...102).contains($0) }) else { return nil }
    return short
  }

  private static func treeFiles(_ object: Any) -> [[String: Any]] {
    guard let root = object as? [String: Any], let data = (root["Data"] ?? root["data"]) as? [String: Any],
      let files = (data["Files"] ?? data["files"]) as? [[String: Any]], files.count <= 50_000 else { return [] }
    return files
  }

  /// `revision`, when given, is the commit the caller resolved and pinned `filesObject` to; without
  /// it the details response's own commit field is used.
  static func parseDetails(_ object: Any, repository: String, format: String, filesObject: Any? = nil,
    revision resolved: String? = nil) throws -> HubModelDetails {
    guard HubModelFiles.validID(repository), HubCatalog.formats.contains(format) else {
      throw CoreFailure(code: "invalid_input", message: "Choose a valid ModelScope model and format.")
    }
    let data = try payload(object, operation: "model details")
    let id = string(data["id"] ?? data["Path"] ?? data["path"])
    guard id == repository else { throw HubClient.failure("ModelScope returned details for a different model.") }
    let listedFiles: [HubFile]?
    if let filesObject {
      listedFiles = try parseFiles(filesObject)
    } else if let rawFiles = data["siblings"] ?? data["files"] ?? data["Files"] {
      guard let items = rawFiles as? [[String: Any]], items.count <= 50_000 else {
        throw HubClient.failure("ModelScope did not return a bounded file list for this model.")
      }
      listedFiles = items.compactMap(parseFile)
    } else {
      listedFiles = nil
    }

    let revision = resolved.flatMap { HubModelFiles.immutableRevision($0.lowercased()) } ?? immutableCommit(data)
    let files = listedFiles ?? []
    let license = HubLicense.fromModelScope(data)
    let hasLicenseMetadata = license.id != nil || license.name != nil || license.link != nil
    let gated = gatedValue(data)
    let pipeline = string(data["pipeline_tag"] ?? data["task"] ?? (data["tasks"] as? [String])?.first)
    let tags = strings(data["tags"] ?? data["Tags"], limit: 64)
    let capabilities = capabilities(pipeline: pipeline, tags: tags)
    let downloads = integerAsInt(data["downloads"] ?? data["Downloads"])
    let likes = integerAsInt(data["likes"] ?? data["Likes"])
    let lastModified = string(data["last_modified"] ?? data["lastModified"] ?? data["LastUpdatedTime"])
    let parameterCount = integer(data["parameter_count"] ?? data["parameterCount"] ?? data["Params"])
    let architecture = string(data["model_type"] ?? data["ModelType"] ?? data["architecture"]).map { String($0.prefix(128)) }
    let description = string(data["description"] ?? data["Description"] ?? data["summary"] ?? data["Summary"] ?? data["ChineseName"]).map { String($0.prefix(1000)) }
    let finalRevision = revision ?? "unresolved"
    var details: HubModelDetails
    if format == "gguf" {
      let variants = HubCatalog.ggufVariants(files)
      details = HubModelDetails(
        source: .modelscope,
        id: repository,
        revision: finalRevision,
        format: format,
        gated: gated,
        license: license,
        pipelineTag: pipeline,
        files: files.filter { HubModelFiles.safeDownloadPath($0.path) && ($0.path.lowercased().hasSuffix(".gguf") || $0.path.lowercased() == "readme.md") },
        totalBytes: 0,
        variants: variants,
        weightBytes: nil,
        contextTokens: integerAsInt(data["context_tokens"] ?? data["contextLength"]),
        quantization: nil,
        shape: nil,
        capabilities: capabilities,
        downloads: downloads,
        likes: likes,
        lastModified: lastModified,
        parameterCount: parameterCount,
        architecture: architecture,
        description: description)
      if listedFiles == nil {
        details.unavailableReason = "ModelScope did not return a file list. Downloads are unavailable for this result."
      } else if variants.isEmpty {
        details.unavailableReason = "This ModelScope repository has no safe GGUF files."
      }
    } else {
      let selected = HubCatalog.mlxFiles(files)
      let weights = selected.filter { $0.path.hasSuffix(".safetensors") }
      details = HubModelDetails(
        source: .modelscope,
        id: repository,
        revision: finalRevision,
        format: format,
        gated: gated,
        license: license,
        pipelineTag: pipeline,
        files: selected,
        totalBytes: selected.reduce(0) { $0 + max(0, $1.size) },
        variants: [],
        weightBytes: weights.isEmpty ? nil : weights.reduce(0) { $0 + max(0, $1.size) },
        contextTokens: integerAsInt(data["context_tokens"] ?? data["contextLength"]),
        quantization: string(data["quantization"] ?? data["Quantization"]),
        shape: nil,
        capabilities: capabilities,
        downloads: downloads,
        likes: likes,
        lastModified: lastModified,
        parameterCount: parameterCount,
        architecture: architecture,
        description: description)
      details.unavailableReason = listedFiles == nil
        ? "ModelScope did not return a file list. Downloads are unavailable for this result."
        : HubCatalog.mlxProblem(selected, source: .modelscope)
          ?? (declaresLibrary(tags, format: "mlx") ? nil : "ModelScope does not list this repository as an MLX model. Downloads are unavailable for this result.")
    }
    if revision == nil {
      details.unavailableReason = "ModelScope did not return a resolved immutable commit. Downloads are unavailable for this result."
    } else if !hasLicenseMetadata {
      details.unavailableReason = "ModelScope did not return license metadata. Downloads are unavailable for this result."
    } else if gated != "false" {
      details.unavailableReason = "This model is gated or its ModelScope visibility is unknown. Orvlet does not download gated models."
    }
    return details
  }

  static func parseFiles(_ object: Any) throws -> [HubFile] {
    let items: [[String: Any]]
    if let direct = object as? [[String: Any]] {
      items = direct
    } else if let root = object as? [String: Any] {
      if root["success"] as? Bool == false || root["Success"] as? Bool == false {
        let message = string(root["message"] ?? root["Message"])
        throw HubClient.failure("ModelScope could not list repository files\(message.map { ": \($0)" } ?? ".")")
      }
      let payload = root["data"] ?? root["Data"] ?? root
      if let array = payload as? [[String: Any]] {
        items = array
      } else if let dictionary = payload as? [String: Any],
        let array = (dictionary["files"] ?? dictionary["Files"] ?? dictionary["siblings"]) as? [[String: Any]] {
        items = array
      } else {
        throw HubClient.failure("ModelScope returned a file list Orvlet cannot read.")
      }
    } else {
      throw HubClient.failure("ModelScope returned a file list Orvlet cannot read.")
    }
    guard items.count <= 50_000 else { throw HubClient.failure("ModelScope returned too many repository files.") }
    return items.compactMap(parseFile)
  }

  /// Whether ModelScope's tags declare the repository's library as `format` (`library:mlx`).
  static func declaresLibrary(_ tags: [String], format: String) -> Bool {
    tags.contains { $0.lowercased() == "library:\(format)" }
  }

  private static func payload(_ object: Any, operation: String) throws -> [String: Any] {
    guard let root = object as? [String: Any] else { throw HubClient.failure("ModelScope returned an unreadable response for \(operation).") }
    if root["success"] as? Bool == false {
      let message = string(root["message"] ?? root["Message"])
      throw HubClient.failure("ModelScope could not complete \(operation)\(message.map { ": \($0)" } ?? ".")")
    }
    let data = root["data"] as? [String: Any] ?? root["Data"] as? [String: Any] ?? root
    return data
  }

  private static func immutableCommit(_ object: [String: Any]) -> String? {
    for key in ["Revision", "revision", "commit_id", "commitId", "CommitId", "CommitID"] {
      guard let value = string(object[key])?.lowercased(), let commit = HubModelFiles.immutableRevision(value) else { continue }
      return commit
    }
    return nil
  }

  private static func parseFile(_ item: [String: Any]) -> HubFile? {
    guard let path = string(item["rfilename"] ?? item["path"] ?? item["Path"] ?? item["Name"]),
      HubCatalog.safePath(path), let size = integer(item["size"] ?? item["Size"], allowZero: false) else { return nil }
    // `sha` is ambiguous in older ModelScope responses. The current official Hub client recognizes
    // only Sha256/sha256 as expected SHA-256 metadata and verifies that digest over file bytes.
    let sha = string(item["Sha256"] ?? item["sha256"]).flatMap { value -> String? in
      let normalized = value.lowercased()
      return HubCatalog.validHash(normalized, length: 64) ? normalized : nil
    }
    return HubFile(path: path, size: size, sha256: sha, gitOid: nil)
  }

  private static func gatedValue(_ item: [String: Any]) -> String {
    if let value = item["gated"] as? Bool { return value ? "true" : "false" }
    if let value = string(item["gated"] ?? item["Gated"]), ["true", "false", "auto", "manual"].contains(value.lowercased()) {
      return value.lowercased()
    }
    switch item["visibility"] ?? item["Visibility"] {
    case let value as NSNumber:
      if value.intValue == 5 { return "false" }
      if value.intValue == 1 { return "true" }
    case let value as String:
      if value.lowercased() == "public" { return "false" }
      if ["private", "internal"].contains(value.lowercased()) { return "true" }
    default: break
    }
    return "unknown"
  }

  private static func capabilities(pipeline: String?, tags: [String]) -> [String] {
    let value = (pipeline ?? "") + " " + tags.joined(separator: " ")
    if value.localizedCaseInsensitiveContains("embedding") || value.localizedCaseInsensitiveContains("feature-extraction") {
      return ["embedding"]
    }
    return ["text"]
  }

  private static func string(_ value: Any?) -> String? {
    guard let value = value as? String else { return nil }
    let text = value.trimmingCharacters(in: .whitespacesAndNewlines)
    return !text.isEmpty && text.utf8.count <= 2048 ? text : nil
  }

  private static func strings(_ value: Any?, limit: Int) -> [String] {
    guard let values = value as? [String] else { return [] }
    return values.prefix(limit).compactMap { string($0) }
  }

  private static func integer(_ value: Any?, allowZero: Bool = true) -> Int64? {
    let result: Int64?
    if let number = value as? NSNumber, CFGetTypeID(number) != CFBooleanGetTypeID(), number.doubleValue.isFinite,
      number.doubleValue >= 0, number.doubleValue < Double(Int64.max),
      number.doubleValue.rounded(.towardZero) == number.doubleValue {
      result = number.int64Value
    } else if let text = value as? String {
      result = Int64(text)
    } else {
      result = nil
    }
    guard let result, result >= (allowZero ? 0 : 1) else { return nil }
    return result
  }

  private static func integerAsInt(_ value: Any?, allowZero: Bool = true) -> Int? {
    guard let result = integer(value, allowZero: allowZero) else { return nil }
    return Int(exactly: result)
  }
}
