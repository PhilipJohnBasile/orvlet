// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation

/// The Model library's control methods (specs/orvlet-engine.md, "Model library, Browse and
/// Downloads"): selected-hub search and details on the user's request, downloads, and deleting
/// models from Orvlet's own folder.
final class EngineHub: Sendable {
  let client: HubClient
  private let modelScopeClient: HubClient
  private let clients: [ModelHubSource: HubClient]
  let downloads: ModelDownloadManager
  /// Decision datasets under the state directory (row 2471); nil without one.
  let datasets: EngineDatasets?
  private let host: EngineModelHost
  private let cachePreparation: Task<Void, Never>

  init(options: EngineOptions, host: EngineModelHost, client: HubClient? = nil, modelScopeClient: HubClient? = nil,
    freeSpace: @escaping @Sendable (URL) -> Int64? = ModelDownloadManager.availableCapacity, log: EngineLog? = nil,
    onDownloads: @escaping @Sendable ([ModelDownload]) -> Void) {
    let network = options.network ?? HubNetworkOptions()
    // Fixture hook (row 2666): a loopback Hub answers search, details and downloads, so an acceptance run can upgrade a
    // tiny installed model without reaching the internet. It is ignored unless it parses as a loopback HTTP(S) URL.
    let fixtureBase = ProcessInfo.processInfo.environment["ORVLET_ENGINE_HUB_BASE"].flatMap { HubNetworkOptions.mirrorURL($0) }
    let huggingFace = client ?? HubClient(base: fixtureBase, source: .huggingface, network: network)
    let modelScope = modelScopeClient ?? HubClient(source: .modelscope, network: network)
    self.client = huggingFace
    self.modelScopeClient = modelScope
    clients = [.huggingface: huggingFace, .modelscope: modelScope]
    self.host = host
    datasets = options.stateDirectory.map {
      EngineDatasets(directory: URL(fileURLWithPath: $0, isDirectory: true).appendingPathComponent("datasets", isDirectory: true), client: huggingFace)
    }
    downloads = ModelDownloadManager(
      clients: clients,
      fileMirrors: HubNetworkOptions.mirrorURL(network.huggingFaceMirror).map { [.huggingface: HubClient(base: $0, source: .huggingface, network: network)] } ?? [:],
      stateDirectory: options.stateDirectory.map { URL(fileURLWithPath: $0, isDirectory: true) },
      modelsDirectory: options.modelsDirectory.map { URL(fileURLWithPath: $0, isDirectory: true) },
      home: EngineUserDirectories.home(configured: options.home), freeSpace: freeSpace, onChange: onDownloads,
      onInstalled: { [host] in _ = await host.models(refresh: true) }, log: log)
    let manager = downloads
    cachePreparation = Task { await manager.prepareBlobCache() }
  }

  func configure(_ options: EngineOptions) async {
    let next = options.modelsDirectory.map { URL(fileURLWithPath: $0, isDirectory: true) }
    // Main configures every engine right after it starts. Startup maintenance belongs to the models
    // directory it started with, so only a different directory stops it (and waits for it).
    if Self.configureStopsPreparation(current: await downloads.currentModelsDirectory(), next: next) {
      cachePreparation.cancel()
      await cachePreparation.value
    }
    await downloads.setModelsDirectory(next)
  }

  /// Whether a configure that sets `next` must stop maintenance started for `current`.
  static func configureStopsPreparation(current: URL?, next: URL?) -> Bool {
    current?.standardizedFileURL.path != next?.standardizedFileURL.path
  }

  func search(source: ModelHubSource = .huggingface, query: String, format: String, author: String?, task: String?, sort: String?) async throws -> [HubSearchResult] {
    let client = client(for: source)
    if source == .modelscope {
      let items = try ModelScopeCatalog.searchQuery(query: query, format: format, author: author, task: task, sort: sort)
      let object = try await client.json(client.url(["openapi", "v1", "models"], query: items))
      return try ModelScopeCatalog.parseSearch(object, format: format)
    }
    let items = try HubCatalog.searchQuery(query: query, format: format, author: author, task: task, sort: sort)
    let object = try await client.json(client.url(["api", "models"], query: items))
    return try HubCatalog.parseSearch(object, format: format, source: source)
  }

  /// The repository at its current commit; with `card`, also its model card and (MLX) config.json.
  /// With `revision` the repository is read at exactly that commit (row 2131, specs/flint-model-library.md).
  /// A pin the Hub cannot serve fails with `revision_unavailable`; no other commit is ever used instead.
  func details(source: ModelHubSource = .huggingface, repository: String, format: String, card: Bool, revision: String? = nil) async throws -> HubModelDetails {
    let value = try await rawDetails(source: source, repository: repository, format: format, card: card, revision: revision)
    return try await HubCompanionLicense.enrich(value, client: client(for: source))
  }

  private func rawDetails(source: ModelHubSource, repository: String, format: String, card: Bool, revision: String?) async throws -> HubModelDetails {
    guard HubModelFiles.validID(repository) else {
      throw CoreFailure(code: "invalid_input", message: "A model is named owner/name.")
    }
    if let revision {
      return try await HubPinnedRevision.details(client: client(for: source), repository: repository, format: format, card: card, revision: revision)
    }
    let client = client(for: source)
    let parts = repository.split(separator: "/").map(String.init)
    if source == .modelscope {
      return try await ModelScopeCatalog.details(client: client, repository: repository, format: format, card: card)
    }
    let object = try await client.json(client.url(["api", "models"] + parts, query: [URLQueryItem(name: "blobs", value: "true")]))
    var details = try HubCatalog.parseDetails(object, repository: repository, format: format, source: source)
    guard card else { return details }
    if format == "mlx", details.files.contains(where: { $0.path == "config.json" }) {
      let config = try? await client.json(client.fileURL(repository: repository, revision: details.revision, path: "config.json"),
        maximumBytes: 1 << 20)
      HubCatalog.applyConfig(config, to: &details)
    }
    let limit = 512 * 1024
    if let readme = try? await client.data(
      client.fileURL(repository: repository, revision: details.revision, path: "README.md"), maximumBytes: 4 << 20) {
      let text = HubLicense.cardBody(String(decoding: readme, as: UTF8.self))
      details.card = String(text.prefix(limit))
      details.cardTruncated = text.count > limit
    }
    return details
  }

  func startDownload(source: ModelHubSource = .huggingface, repository: String, format: String, variant: String?, acceptLicense: String?, revision: String? = nil, withProjector: Bool = false, files: [String]? = nil, acceptCompanionLicense: String? = nil, expectedRevision: String? = nil, runPlan: NativeDownloadRunPlan? = nil) async throws -> ModelDownload {
    // The commit, files and license are read again now, so what was shown cannot be swapped later.
    let details = try await details(source: source, repository: repository, format: format, card: false, revision: revision)
    if let expectedRevision, details.revision != expectedRevision {
      throw CoreFailure(code: "revision_unavailable", message: "The repository revision changed after preview. Reload Details and review the new target and companion before downloading.")
    }
    let catalog = await host.models(refresh: true)
    _ = try runPlan?.validated(budget: await host.status().memory.budgetBytes)
    return try await downloads.start(details: details, variant: variant, acceptLicense: acceptLicense, catalog: catalog, withProjector: withProjector, requestedFiles: files, acceptCompanionLicense: acceptCompanionLicense, runPlan: runPlan)
  }

  /// Row 2666: reads the repository again (the current commit, or the pin in `revision`) and downloads it beside the installed copy in
  /// `folder`. The link moves to the new revision only after every file verified; the old revision stays as the backup.
  func upgradeModel(source: ModelHubSource = .huggingface, repository: String, folder: String, format: String, revision: String? = nil, acceptCompanionLicense: String? = nil, expectedRevision: String? = nil) async throws -> ModelDownload {
    let details = try await details(source: source, repository: repository, format: format, card: false, revision: revision)
    if let expectedRevision, details.revision != expectedRevision {
      throw CoreFailure(code: "revision_unavailable", message: "The repository revision changed after preview. Review its new target and companion details before upgrading.")
    }
    let catalog = await host.models(refresh: true)
    var retainedPlan: NativeDownloadRunPlan?
    var variant: String?
    var withProjector = false
    if !folder.contains("/"), HubCatalog.safePath(folder), let models = await downloads.currentModelsDirectory() {
      let installed = models.appendingPathComponent(folder, isDirectory: true)
      retainedPlan = try await NativeDownloadRunPlan.read(at: installed, container: true).map { $0.rebinding(revision: details.revision) }
      if format == "gguf" {
        let manifest = installed.appendingPathComponent(".orvlet-model.json")
        let values = try? manifest.resourceValues(forKeys: [.isRegularFileKey, .isSymbolicLinkKey, .fileSizeKey])
        guard values?.isRegularFile == true, values?.isSymbolicLink != true, (values?.fileSize ?? 0) <= 8 * 1024 * 1024,
          let record = HubModelFiles.json(manifest), record["repository"] as? String == repository,
          (record["source"] as? String ?? ModelHubSource.huggingface.rawValue) == source.rawValue,
          record["format"] as? String == "gguf",
          let installedVariant = record["variant"] as? String,
          let target = details.variants.first(where: { $0.name == installedVariant }) else {
          throw CoreFailure(code: "invalid_input", message: "The exact installed GGUF variant is unavailable at the reviewed revision.")
        }
        variant = target.name
        withProjector = record["projector"] is String
      }
    }
    return try await downloads.start(details: details, variant: variant, acceptLicense: details.license.acceptanceKey, catalog: catalog,
      upgradeOf: folder, withProjector: withProjector, acceptCompanionLicense: acceptCompanionLicense, runPlan: retainedPlan)
  }

  /// Row 2666: points `folder` back at the revision it had before its last upgrade; again undoes the rollback.
  func rollbackModel(folder: String) async throws -> [EngineCatalogEntry] {
    guard let models = await downloads.currentModelsDirectory(), HubCatalog.safePath(folder), !folder.contains("/") else {
      throw CoreFailure(code: "invalid_input", message: "Name an installed model folder.")
    }
    try ModelUpgrade.rollback(folder: models.appendingPathComponent(folder, isDirectory: true), models: models)
    return await host.models(refresh: true)
  }

  func requireDatasets() throws -> EngineDatasets {
    guard let datasets else { throw CoreFailure(code: "unavailable", message: "This engine has no state directory for datasets.") }
    return datasets
  }

  func deleteModel(_ id: String) async throws -> [EngineCatalogEntry] {
    let models = try await host.deleteModel(id)
    await downloads.prepareBlobCache()
    return models
  }

  func shutdown() async {
    cachePreparation.cancel()
    await cachePreparation.value
    await downloads.shutdown()
    client.invalidate()
    modelScopeClient.invalidate()
  }

  private func client(for source: ModelHubSource) -> HubClient { clients[source] ?? client }
}
