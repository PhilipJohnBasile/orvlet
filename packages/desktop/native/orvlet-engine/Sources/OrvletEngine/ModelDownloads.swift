// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Philip John Basile. Licensed under the Apache License, Version 2.0.
// Modified for the Orvlet Engine: the verify-before-install flow, streamed SHA-256 with file
// identity checks, content-hash ETag check and download phases of the earlier project's HubResumeFiles.swift and
// HubDownloads.swift, rewritten as one actor with a JSON download list, a staging folder per
// download, Git blob checks, cache de-duplication, a free-space gate and a concurrency limit.

import CryptoKit
import Darwin
import Foundation

/// One download in the Model library (specs/orvlet-engine.md, "Model library, Browse and Downloads").
struct ModelDownload: Codable, Sendable, Equatable {
  /// Nil in older persisted records; these are interpreted as Hugging Face.
  var source: ModelHubSource? = nil
  var runPlan: NativeDownloadRunPlan? = nil
  let id: String
  let repository: String
  let revision: String
  /// `mlx` or `gguf`.
  let format: String
  let variant: String?
  let displayName: String
  let license: HubLicense
  let files: [HubFile]
  /// The companion drafter's files, when the repository ships one; nil for older records.
  var drafterFiles: [HubFile]? = nil
  /// The drafter's bytes; nil when there is no drafter.
  var drafterBytes: Int64? = nil
  var drafterLicenseEvidence: HubCompanionLicense? = nil
  var drafterLicenseAcceptance: String? = nil
  var drafterKind: String? = nil
  /// True once a drafter file failed verification; the plain model is still installed.
  var drafterFailed: Bool? = nil
  let totalBytes: Int64
  let stagingPath: String
  let destinationPath: String
  /// `queued`, `downloading`, `verifying`, `paused`, `completed`, `failed` or `cancelled`.
  var phase: String
  var receivedBytes: Int64 = 0
  /// Bytes taken from another app's cache instead of the network.
  var reusedBytes: Int64 = 0
  var currentFile: String?
  var error: String?
  var note: String?
  var bytesPerSecond: Double?
  let createdAt: Double
  var updatedAt: Double
  /// The Library id once installed (`orvlet/<folder>` or `orvlet/<folder>/<file>.gguf`).
  var installedModelId: String?
  /// The name of the installed model folder this download upgrades (row 2666); nil for an ordinary download.
  var upgradeOf: String? = nil

  var hubSource: ModelHubSource { source ?? .huggingface }

  /// Every file this download moves: the model first, then its companion drafter.
  var allFiles: [HubFile] { files + (drafterFiles ?? []) }

  var isActive: Bool { ["queued", "downloading", "verifying"].contains(phase) }
}

/// Runs the engine's downloads. One instance per engine; every change is saved to the download
/// list and announced through `onChange`.
actor ModelDownloadManager {
  static let maximumConcurrent = 2
  static let freeSpaceMarginBytes: Int64 = 1 << 30
  static let maximumDownloads = 200

  private let clients: [ModelHubSource: HubClient]
  /// A configured mirror serves file bytes only (row 2464); listings, hashes and revisions always come from the hub itself.
  private let fileMirrors: [ModelHubSource: HubClient]
  /// Downloads that fell back from their mirror to the hub; they stay on the hub.
  private var mirrorDisabled = Set<String>()
  private let stateDirectory: URL?
  private var modelsDirectory: URL?
  private let home: URL
  private let freeSpace: @Sendable (URL) -> Int64?
  private let onChange: @Sendable ([ModelDownload]) -> Void
  private let onInstalled: @Sendable () async -> Void
  private let concurrency: Int
  private let pruneModelBlobs: Bool
  private let log: EngineLog?

  private var downloads: [String: ModelDownload] = [:]
  private var loaded = false
  private var lockDescriptor: Int32 = -1
  private var lockedByOther = false
  private var workers: [String: Task<Void, Never>] = [:]
  /// What a stopped worker should leave its download as (`paused` or `cancelled`).
  private var stopRequests: [String: String] = [:]
  private var lastAnnounce = Date.distantPast
  private var lastSave = Date.distantPast
  private var announceScheduled = false

  init(client: HubClient? = nil, clients: [ModelHubSource: HubClient]? = nil, fileMirrors: [ModelHubSource: HubClient] = [:], stateDirectory: URL?, modelsDirectory: URL?, home: URL,
    concurrency: Int = ModelDownloadManager.maximumConcurrent,
    pruneModelBlobs: Bool = ProcessInfo.processInfo.environment["ORVLET_NOPRUNE"] != "1",
    freeSpace: @escaping @Sendable (URL) -> Int64? = ModelDownloadManager.availableCapacity,
    onChange: @escaping @Sendable ([ModelDownload]) -> Void = { _ in },
    onInstalled: @escaping @Sendable () async -> Void = {}, log: EngineLog? = nil) {
    self.clients = clients ?? client.map { [.huggingface: $0] } ?? [:]
    self.fileMirrors = fileMirrors
    self.stateDirectory = stateDirectory; self.modelsDirectory = modelsDirectory
    self.home = home; self.concurrency = max(1, concurrency); self.freeSpace = freeSpace
    self.pruneModelBlobs = pruneModelBlobs
    self.log = log
    self.onChange = onChange; self.onInstalled = onInstalled
  }

  func setModelsDirectory(_ url: URL?) { modelsDirectory = url }
  func currentModelsDirectory() -> URL? { modelsDirectory }

  /// Startup/deletion maintenance uses the existing locked owner: merge existing identical copies,
  /// then prune unreferenced owned entries. Cache uncertainty is harmless and is logged.
  func prepareBlobCache() async {
    guard (try? ensureLoaded()) != nil, stateDirectory != nil, let modelsDirectory else { return }
    report("deduplicate", await OwnedModelBlobCache.deduplicate(models: modelsDirectory, state: stateDirectory, enabled: pruneModelBlobs))
    report("prune", await OwnedModelBlobCache.pruneReport(models: modelsDirectory, state: stateDirectory, enabled: pruneModelBlobs))
  }

  /// One Engine log line per maintenance attempt that did or refused something.
  private func report(_ operation: String, _ outcome: OwnedModelBlobCache.Outcome) {
    if let refusal = outcome.refusal {
      log?.info("model_blobs.\(operation)_refused", ["reason": .string(refusal), "removed": .int(outcome.removed),
        "deduplicated": .int(outcome.deduplicated)])
    } else if outcome.removed > 0 {
      log?.info("model_blobs.pruned", ["removed": .int(outcome.removed)])
    } else if outcome.deduplicated > 0 {
      log?.info("model_blobs.deduplicated", ["files": .int(outcome.deduplicated), "reclaimedBytes": .int(Int(outcome.reclaimedBytes))])
    }
  }

  // MARK: Listing

  func list() throws -> [ModelDownload] {
    try ensureLoaded()
    return sorted()
  }

  private func sorted() -> [ModelDownload] {
    downloads.values.sorted { $0.createdAt == $1.createdAt ? $0.id < $1.id : $0.createdAt > $1.createdAt }
  }

  // MARK: Commands

  /// Starts downloading a repository (MLX) or one GGUF variant. `details` is what the Hub says about
  /// the repository now; `catalog` is the Library, for de-duplication.
  func start(details: HubModelDetails, variant: String?, acceptLicense: String?, catalog: [EngineCatalogEntry], upgradeOf: String? = nil, withProjector: Bool = false, requestedFiles: [String]? = nil, acceptCompanionLicense: String? = nil, runPlan: NativeDownloadRunPlan? = nil) throws -> ModelDownload {
    try ensureLoaded()
    guard let models = modelsDirectory else {
      throw CoreFailure(code: "invalid_input", message: "Orvlet has no models folder. Choose one in Settings → Model library.")
    }
    if let reason = details.unavailableReason { throw CoreFailure(code: "unavailable", message: reason) }
    if details.license.requiresAcceptance, acceptLicense != details.license.acceptanceKey {
      throw CoreFailure(code: "license_not_accepted",
        message: "Accept the license (\(details.license.name ?? details.license.id ?? "none stated")) before downloading \(details.id).")
    }
    let companionTerms = try details.drafter.map { try $0.licenseEvidence ?? HubCompanionLicense.repositoryTerms(details) }
    var companionAcceptance = acceptCompanionLicense
    if let terms = companionTerms {
      guard terms.source == details.source, terms.repository == details.id, terms.revision == details.revision else {
        throw CoreFailure(code: "unavailable", message: "Companion terms do not identify this exact repository revision.")
      }
      if companionAcceptance == nil, upgradeOf != nil {
        companionAcceptance = downloads.values.first {
          $0.phase == "completed" && $0.hubSource == details.source && $0.repository == details.id
            && $0.drafterLicenseEvidence?.acceptanceKey == terms.acceptanceKey
            && $0.drafterLicenseAcceptance == terms.acceptanceKey
        }?.drafterLicenseAcceptance
      }
      if terms.license.requiresAcceptance && companionAcceptance != terms.acceptanceKey {
        throw CoreFailure(code: "license_not_accepted", message: "Review and accept the companion package license before downloading or upgrading. Target license acceptance does not accept separate companion terms.")
      }
    }
    var files: [HubFile]
    var chosen: HubGGUFVariant?
    // Row 2457: the exact Hub paths the user picked. Unknown paths are refused instead of being
    // turned into a request for something the repository does not list.
    let picked = requestedFiles.map(Set.init)
    if let picked {
      for path in picked where !details.files.contains(where: { $0.path == path }) {
        throw CoreFailure(code: "invalid_input", message: "The repository does not list \(path).")
      }
    }
    func add(_ file: HubFile) {
      if !files.contains(where: { $0.path == file.path }) { files.append(file) }
    }
    if details.format == "gguf" {
      guard let variant, let match = details.variants.first(where: { $0.name == variant }) else {
        throw CoreFailure(code: "invalid_input", message: "Choose a GGUF variant to download.")
      }
      if let reason = match.unavailableReason { throw CoreFailure(code: "unavailable", message: reason) }
      chosen = match
      // A split GGUF set is required as a whole: every variant file stays, whatever the picker says.
      files = match.files
      if let first = match.files.first, let signature = details.files.first(where: { $0.path == first.path + ModelArtifactSignature.filename }) { files.append(signature) }
      // A picked side file (tokenizer, template, card) rides along; another `.gguf` is another model.
      if let picked {
        for file in details.files where picked.contains(file.path) && !file.path.lowercased().hasSuffix(".gguf") { add(file) }
      }
      // Row 2457: a vision model's projector comes with it when asked for, verified like every file.
      if withProjector {
        guard let projector = match.projector else {
          throw CoreFailure(code: "unavailable", message: "\(details.id) lists no vision projector (mmproj) with a SHA-256 beside \(match.name).")
        }
        add(projector)
      }
    } else {
      let candidates = HubCatalog.mlxFiles(details.files)
      files = picked.map { paths in candidates.filter { paths.contains($0.path) } } ?? candidates
    }
    let card = details.files.first { $0.path.lowercased() == "readme.md" }
    // A legacy request (no picker) keeps the GGUF card; a chosen file list takes only what it names.
    if details.format == "gguf", let card, picked == nil || picked?.contains(card.path) == true { add(card) }
    // A companion drafter (a `draft/` DFlash 2 package) is part of this download; the plain model
    // stays usable if it later fails verification.
    if companionTerms != nil {
      for file in details.files where !file.path.contains("/") && HubCompanionLicense.evidenceFile(file) { add(file) }
    }
    let drafterFiles = details.drafter?.files ?? []
    files.append(contentsOf: drafterFiles)
    guard !files.isEmpty else { throw CoreFailure(code: "unavailable", message: "There is nothing to download.") }
    for file in files where !Self.verifiable(file, source: details.source) {
      throw CoreFailure(code: "unavailable", message: "\(details.source.displayName) did not list a supported checksum and size for \(file.path).")
    }
    if let existing = Self.alreadyOnThisMac(repository: details.id, format: details.format, variant: chosen, source: details.source, catalog: catalog), upgradeOf == nil {
      throw CoreFailure(code: "already_downloaded", message: "\(details.id) is already on this Mac (\(existing)). Load it from the Library.")
    }
    if let running = downloads.values.first(where: {
      $0.hubSource == details.source && $0.repository == details.id && $0.variant == chosen?.name && !["completed", "cancelled"].contains($0.phase)
    }) {
      throw CoreFailure(code: "already_downloading", message: "\(running.displayName) is already in Downloads.")
    }
    guard downloads.count < Self.maximumDownloads else {
      throw CoreFailure(code: "invalid_input", message: "The download list is full. Remove finished downloads first.")
    }
    _ = try runPlan?.validated(revision: details.revision, variant: chosen?.name, checkVariant: true)
    let folder = Self.folderName(repository: details.id, variant: chosen?.name, source: details.source)
    let destination = models.appendingPathComponent(folder, isDirectory: true)
    if let upgradeOf {
      guard upgradeOf == folder, downloads.values.allSatisfy({ $0.upgradeOf != upgradeOf || !$0.isActive }) else {
        throw CoreFailure(code: "invalid_input", message: "\(upgradeOf) is not the installed copy of \(details.id), or it is already being upgraded.")
      }
      try ModelUpgrade.prepare(destination, models: models)
      _ = try ModelUpgrade.installedRevision(of: destination, repository: details.id, source: details.source, newRevision: details.revision, models: models)
    } else {
      guard !FileManager.default.fileExists(atPath: destination.path) else {
        throw CoreFailure(code: "already_downloaded", message: "\(folder) already exists in the models folder.")
      }
    }
    let id = UUID().uuidString.lowercased()
    let staging = models.appendingPathComponent(".orvlet-downloads", isDirectory: true).appendingPathComponent(id, isDirectory: true)
    let now = Date().timeIntervalSince1970
    let download = ModelDownload(
      source: details.source, runPlan: runPlan, id: id, repository: details.id, revision: details.revision, format: details.format, variant: chosen?.name,
      displayName: chosen.map { "\(details.id) (\($0.name))" } ?? details.id, license: details.license, files: files.filter { !drafterFiles.contains($0) },
      drafterFiles: drafterFiles.isEmpty ? nil : drafterFiles,
      drafterBytes: drafterFiles.isEmpty ? nil : drafterFiles.reduce(0) { $0 + $1.size },
      drafterLicenseEvidence: companionTerms, drafterLicenseAcceptance: companionAcceptance == companionTerms?.acceptanceKey ? companionAcceptance : nil,
      drafterKind: details.drafter?.kind,
      totalBytes: files.reduce(0) { $0 + $1.size }, stagingPath: staging.path, destinationPath: destination.path,
      phase: "queued", createdAt: now, updatedAt: now, upgradeOf: upgradeOf)
    downloads[id] = download
    try save(force: true)
    announce(force: true)
    schedule()
    return downloads[id] ?? download
  }

  func pause(_ id: String) throws -> ModelDownload {
    try ensureLoaded()
    guard var download = downloads[id] else { throw Self.unknown }
    guard download.isActive else { return download }
    if workers[id] != nil {
      stopRequests[id] = "paused"
      workers[id]?.cancel()
    } else {
      download.phase = "paused"; download.bytesPerSecond = nil; download.updatedAt = Date().timeIntervalSince1970
      downloads[id] = download
      try save(force: true); announce(force: true)
    }
    return downloads[id] ?? download
  }

  /// Pauses every active download (the menu bar extra's Pause All Downloads).
  func pauseAll() throws {
    try ensureLoaded()
    for download in downloads.values where download.isActive { _ = try pause(download.id) }
  }

  func resume(_ id: String) throws -> ModelDownload {
    try ensureLoaded()
    guard var download = downloads[id] else { throw Self.unknown }
    guard ["paused", "failed", "cancelled"].contains(download.phase) else { return download }
    if !(download.drafterFiles ?? []).isEmpty {
      guard let terms = download.drafterLicenseEvidence,
        terms.source == download.hubSource, terms.repository == download.repository, terms.revision == download.revision,
        !terms.license.requiresAcceptance || download.drafterLicenseAcceptance == terms.acceptanceKey else {
        throw CoreFailure(code: "license_not_accepted", message: "This companion download has no retained license admission. Review its current details and start a new download; existing partial bytes were preserved.")
      }
    }
    // Cancelling deletes the staging folder (row 2829), so a cancelled pull restarts from zero rather than
    // continuing a partial file. Paused and failed pulls keep their bytes and resume where they stopped.
    if download.phase == "cancelled" {
      download.receivedBytes = 0
      download.reusedBytes = 0
    }
    download.phase = "queued"; download.error = nil; download.note = nil
    download.updatedAt = Date().timeIntervalSince1970
    downloads[id] = download
    try save(force: true); announce(force: true)
    schedule()
    return downloads[id] ?? download
  }

  func cancel(_ id: String) async throws -> ModelDownload {
    try ensureLoaded()
    guard var download = downloads[id] else { throw Self.unknown }
    if let worker = workers[id] {
      stopRequests[id] = "cancelled"
      worker.cancel()
      await worker.value
      return downloads[id] ?? download
    }
    guard download.phase != "completed" else { return download }
    try? FileManager.default.removeItem(atPath: download.stagingPath)
    Self.removeEmptyParent(of: URL(fileURLWithPath: download.stagingPath))
    download.phase = "cancelled"; download.bytesPerSecond = nil; download.currentFile = nil
    download.updatedAt = Date().timeIntervalSince1970
    downloads[id] = download
    try save(force: true); announce(force: true)
    return download
  }

  /// Removes a finished, failed, paused or cancelled download from the list; an unfinished one
  /// also gives up its staging folder.
  func remove(_ id: String) async throws -> [ModelDownload] {
    try ensureLoaded()
    guard let download = downloads[id] else { throw Self.unknown }
    if download.isActive || workers[id] != nil {
      throw CoreFailure(code: "busy", message: "Pause or cancel the download before removing it.")
    }
    if download.phase != "completed" {
      try? FileManager.default.removeItem(atPath: download.stagingPath)
      Self.removeEmptyParent(of: URL(fileURLWithPath: download.stagingPath))
    }
    downloads.removeValue(forKey: id)
    try save(force: true); announce(force: true)
    return sorted()
  }

  /// Stops every transfer (engine shutdown). Unfinished downloads are saved as paused.
  func shutdown() async {
    for (id, worker) in workers { stopRequests[id] = "shutdown"; worker.cancel() }
    for worker in workers.values { await worker.value }
    try? save(force: true)
    releaseOwnership()
  }

  /// Gives up the download list so another engine (or a test) can take it over.
  func releaseOwnership() {
    if lockDescriptor >= 0 {
      flock(lockDescriptor, LOCK_UN)
      close(lockDescriptor)
      lockDescriptor = -1
    }
    loaded = false
    downloads = [:]
  }

  // MARK: Scheduling

  private func schedule() {
    let running = workers.count
    guard running < concurrency else { return }
    let queued = downloads.values.filter { $0.phase == "queued" && workers[$0.id] == nil }
      .sorted { $0.updatedAt < $1.updatedAt }
    for download in queued.prefix(concurrency - running) {
      let id = download.id
      workers[id] = Task { [weak self] in await self?.run(id) }
    }
  }

  private func run(_ id: String) async {
    do {
      // One download of a given model folder at a time across every Orvlet window (specs/model-download-locks.md): a second
      // run waits on the lock, then finds the first run's finished folder and completes without downloading it again.
      var lock: NamedFileLock?
      if let models = modelsDirectory {
        lock = try await NamedFileLock.acquire(name: URL(fileURLWithPath: downloads[id]?.destinationPath ?? id).lastPathComponent, in: NamedFileLock.directory(under: models))
      }
      defer { lock?.release() }
      if try adoptFinishedFolder(id) { await onInstalled(); workers.removeValue(forKey: id); stopRequests.removeValue(forKey: id); try? save(force: true); announce(force: true); schedule(); return }
      try await transfer(id)
      try await install(id)
    } catch {
      finish(id, error: error)
    }
    workers.removeValue(forKey: id)
    stopRequests.removeValue(forKey: id)
    try? save(force: true)
    announce(force: true)
    schedule()
  }

  /// Another window finished this very folder while this run waited on its lock: complete without downloading again.
  private func adoptFinishedFolder(_ id: String) throws -> Bool {
    guard let download = downloads[id], download.upgradeOf == nil else { return false }
    let destination = URL(fileURLWithPath: download.destinationPath, isDirectory: true)
    guard FileManager.default.fileExists(atPath: destination.path), HubModelFiles.complete(destination) || download.format == "gguf" && FileManager.default.fileExists(atPath: destination.path) else { return false }
    try ModelFinishedDownload.validate(download, destination: destination, models: modelsDirectory)
    try? FileManager.default.removeItem(atPath: download.stagingPath)
    Self.removeEmptyParent(of: URL(fileURLWithPath: download.stagingPath))
    let folder = destination.lastPathComponent
    var modelID = "orvlet/\(folder)"
    if download.format == "gguf", let first = download.files.first(where: { $0.path.lowercased().hasSuffix(".gguf") }) { modelID = "orvlet/\(folder)/\(first.path)" }
    update(id) { $0.phase = "completed"; $0.installedModelId = modelID; $0.receivedBytes = $0.totalBytes; $0.currentFile = nil }
    return true
  }

  private func finish(_ id: String, error: Error) {
    guard var download = downloads[id] else { return }
    let stop = stopRequests[id]
    if error is CancellationError || stop != nil {
      if stop == "cancelled" {
        try? FileManager.default.removeItem(atPath: download.stagingPath)
        Self.removeEmptyParent(of: URL(fileURLWithPath: download.stagingPath))
        download.phase = "cancelled"
      } else {
        download.phase = "paused"
        if stop == "shutdown" { download.note = Self.stoppedNote }
      }
    } else {
      download.phase = "failed"
      download.error = LocalModelServer.message(for: error)
    }
    download.bytesPerSecond = nil
    download.updatedAt = Date().timeIntervalSince1970
    downloads[id] = download
  }

  private func update(_ id: String, _ change: (inout ModelDownload) -> Void) {
    guard var download = downloads[id] else { return }
    change(&download)
    download.updatedAt = Date().timeIntervalSince1970
    downloads[id] = download
  }

  // MARK: Transfer

  /// Downloads through the configured mirror when there is one. If the mirror fails or serves bytes that do not verify, the file's partial
  /// data is dropped and the rest of the download comes from the hub itself, with a note saying so (row 2464). Every file is checked against
  /// the hub's hash either way; a mirror is never trusted for content.
  private func transfer(_ id: String) async throws {
    do {
      try await transferFiles(id)
    } catch {
      guard let download = downloads[id], let mirror = fileMirrors[download.hubSource], !mirrorDisabled.contains(id),
        !(error is CancellationError), !Task.isCancelled, (error as? CoreFailure)?.code != "disk_full" else { throw error }
      mirrorDisabled.insert(id)
      if let current = download.currentFile {
        try? FileManager.default.removeItem(at: URL(fileURLWithPath: download.stagingPath, isDirectory: true).appendingPathComponent(current + ".part"))
      }
      let host = mirror.base.host ?? "the mirror"
      update(id) { $0.note = "\(host) did not deliver a verified file (\(Self.message(error))); the rest comes from \(download.hubSource.displayName)." }
      try await transferFiles(id)
    }
  }

  private static func message(_ error: Error) -> String { (error as? CoreFailure)?.message ?? error.localizedDescription }

  private func transferFiles(_ id: String) async throws {
    guard let download = downloads[id] else { throw Self.unknown }
    let staging = URL(fileURLWithPath: download.stagingPath, isDirectory: true)
    try FileManager.default.createDirectory(at: staging, withIntermediateDirectories: true)
    update(id) { $0.phase = "downloading"; $0.error = nil }
    announce(force: true)

    // Free space: what is still missing plus a margin must fit the volume.
    let present = download.allFiles.reduce(Int64(0)) { sum, file in sum + Self.presentBytes(file, staging: staging) }
    let missing = max(0, download.totalBytes - present)
    if let available = freeSpace(staging), available < missing + Self.freeSpaceMarginBytes {
      throw CoreFailure(code: "disk_full", message: "Not enough free space: \(Self.format(missing)) still to download plus \(Self.format(Self.freeSpaceMarginBytes)) to spare, and \(Self.format(available)) is free on this volume.")
    }

    var completed: Int64 = 0
    let drafterPaths = Set(download.drafterFiles?.map(\.path) ?? [])
    var drafterFailed = false
    for file in download.allFiles {
      try Task.checkCancellation()
      if drafterFailed && drafterPaths.contains(file.path) { continue }
      let final = staging.appendingPathComponent(file.path)
      let part = staging.appendingPathComponent(file.path + ".part")
      try FileManager.default.createDirectory(at: final.deletingLastPathComponent(), withIntermediateDirectories: true)
      if Self.size(final) == file.size {
        completed += file.size
        continue
      }
      update(id) { $0.currentFile = file.path }
      let before = completed
      // The owned cache is optional; all reused bytes still pass the existing checksum gate.
      let ownedBlob: URL?
      if Self.size(part) <= 0, let sha = file.sha256, let modelsDirectory {
        ownedBlob = await OwnedModelBlobCache.lookup(sha256: sha, size: file.size, models: modelsDirectory, state: stateDirectory)
      } else { ownedBlob = nil }
      if Self.size(part) <= 0, let sha = file.sha256,
        let blob = ownedBlob ?? Self.cachedBlob(sha256: sha, size: file.size, home: home) {
        try? FileManager.default.removeItem(at: part)
        if (try? FileManager.default.linkItem(at: blob, to: part)) != nil {
          update(id) { $0.phase = "verifying"; $0.receivedBytes = before + file.size; $0.reusedBytes += file.size }
          announce(force: true)
          if (try? await Self.verify(file, at: part)) != nil {
            try FileManager.default.moveItem(at: part, to: final)
            completed += file.size
            update(id) { $0.phase = "downloading" }
            continue
          }
          // A cached file that does not verify is not used; download it instead.
          try? FileManager.default.removeItem(at: part)
          update(id) { $0.phase = "downloading"; $0.reusedBytes -= file.size }
        }
      }
      let offset = max(0, Self.size(part))
      if offset > file.size { try? FileManager.default.removeItem(at: part) }
      let resumeAt = offset > file.size ? 0 : offset
      guard let sourceClient = clients[download.hubSource] ?? clients[.huggingface] ?? clients.values.first else {
        throw CoreFailure(code: "unavailable", message: "Orvlet has no client for the selected model source.")
      }
      let fileClient = mirrorDisabled.contains(id) ? sourceClient : (fileMirrors[download.hubSource] ?? sourceClient)
      let url = fileClient.fileURL(repository: download.repository, revision: download.revision, path: file.path)
      let started = Date()
      let transfer: HubClient.Transfer
      if resumeAt == file.size && file.size > 0 {
        transfer = HubClient.Transfer(written: resumeAt, linkedETag: nil, resumed: true)
      } else {
        transfer = try await fileClient.download(url, into: part, offset: resumeAt, maximumBytes: file.size) { [weak self] written in
          Task { await self?.progress(id, received: before + written, since: started, startBytes: resumeAt, written: written) }
        }
      }
      guard transfer.written == file.size else {
        throw CoreFailure(code: "incomplete", message: "\(file.path) ended after \(transfer.written) of \(file.size) bytes. Resume to continue.")
      }
      if download.hubSource == .huggingface, let linked = transfer.linkedETag, HubCatalog.validHash(linked, length: 64), let sha = file.sha256, linked.lowercased() != sha {
        try? FileManager.default.removeItem(at: part)
        if drafterPaths.contains(file.path) {
          drafterFailed = true
          update(id) { $0.drafterFailed = true; $0.note = Self.drafterFailedNote }
          continue
        }
        throw CoreFailure(code: "checksum", message: "Hugging Face served \(file.path) with a different checksum than its file list. Retry the download.")
      }
      update(id) { $0.phase = "verifying"; $0.receivedBytes = before + file.size; $0.bytesPerSecond = nil }
      announce(force: true)
      do {
        try await Self.verify(file, at: part)
      } catch {
        try? FileManager.default.removeItem(at: part)
        if drafterPaths.contains(file.path) {
          drafterFailed = true
          update(id) { $0.drafterFailed = true; $0.note = Self.drafterFailedNote }
          continue
        }
        throw error
      }
      try FileManager.default.moveItem(at: part, to: final)
      completed += file.size
      update(id) { $0.phase = "downloading" }
      try? save(force: false)
    }
    update(id) { $0.receivedBytes = completed; $0.currentFile = nil; $0.bytesPerSecond = nil }
  }

  private func progress(_ id: String, received: Int64, since: Date, startBytes: Int64, written: Int64) {
    guard let download = downloads[id], download.phase == "downloading" else { return }
    let elapsed = Date().timeIntervalSince(since)
    update(id) {
      $0.receivedBytes = min(received, download.totalBytes)
      $0.bytesPerSecond = elapsed > 0.5 ? Double(written - startBytes) / elapsed : nil
    }
    announce(force: false)
    try? save(force: false)
  }

  // MARK: Install

  private func install(_ id: String) async throws {
    guard let download = downloads[id] else { throw Self.unknown }
    try Task.checkCancellation()
    let staging = URL(fileURLWithPath: download.stagingPath, isDirectory: true)
    let destination = URL(fileURLWithPath: download.destinationPath, isDirectory: true)
    _ = try download.runPlan?.validated(revision: download.revision, variant: download.variant, checkVariant: true)
    if download.drafterFailed == true {
      try? FileManager.default.removeItem(at: staging.appendingPathComponent("draft", isDirectory: true))
    }
    let installedDrafter = download.drafterFailed == true ? nil : download.drafterFiles
    var record: [String: Any] = [
      "source": download.hubSource.rawValue, "repository": download.repository, "revision": download.revision, "format": download.format,
      "variant": download.variant as Any, "downloadedAt": ISO8601DateFormatter().string(from: Date()),
      "license": ["id": download.license.id as Any, "name": download.license.name as Any, "link": download.license.link as Any],
      "files": download.files.map { ["path": $0.path, "size": $0.size, "sha256": $0.sha256 as Any, "gitOid": $0.gitOid as Any] },
    ]
    if let plan = download.runPlan { record["runPlan"] = try JSONSerialization.jsonObject(with: JSONEncoder().encode(plan)) }
    if let projector = download.files.first(where: { ($0.path as NSString).lastPathComponent.lowercased().hasPrefix("mmproj") && $0.path.lowercased().hasSuffix(".gguf") }) {
      record["projector"] = projector.path
    }
    if let installedDrafter {
      record["drafter"] = [
        "kind": download.drafterKind ?? "unclassified",
        "files": installedDrafter.map { ["path": $0.path, "size": $0.size, "sha256": $0.sha256 as Any, "gitOid": $0.gitOid as Any] },
      ]
    }
    if installedDrafter != nil, let terms = download.drafterLicenseEvidence {
      guard var drafter = record["drafter"] as? [String: Any] else { throw CoreFailure(code: "io", message: "Companion transaction metadata was not retained.") }
      drafter["licenseEvidence"] = try JSONSerialization.jsonObject(with: JSONEncoder().encode(terms))
      if let acceptance = download.drafterLicenseAcceptance { drafter["licenseAcceptance"] = acceptance }
      record["drafter"] = drafter
      record["componentTransactionVersion"] = 1
    }
    let data = try JSONSerialization.data(withJSONObject: record, options: [.prettyPrinted, .sortedKeys])
    try data.write(to: staging.appendingPathComponent(".orvlet-model.json"), options: .atomic)
    if download.upgradeOf == nil {
      guard !FileManager.default.fileExists(atPath: destination.path) else {
        throw CoreFailure(code: "already_downloaded", message: "\(destination.lastPathComponent) appeared in the models folder during the download. Remove one of them and retry.")
      }
    }
    let signedLocation = download.format == "gguf"
      ? staging.appendingPathComponent(download.files.first(where: { $0.path.lowercased().hasSuffix(".gguf") })!.path) : staging
    _ = try await ModelArtifactSignature.verify(signedLocation)
    if download.upgradeOf != nil, let modelsDirectory {
      // Row 2666: the verified new revision becomes the model's link target; the old revision stays as the backup.
      let swapped = try ModelUpgrade.swap(staging: staging, folder: destination, models: modelsDirectory)
      Self.removeEmptyParent(of: staging)
      update(id) {
        $0.phase = "completed"; $0.installedModelId = "orvlet/\(destination.lastPathComponent)"; $0.receivedBytes = $0.totalBytes; $0.currentFile = nil
        $0.note = swapped ? "Upgraded to revision \(download.revision.prefix(8)); the previous revision is kept as a backup." : "This revision has the same files as the installed one; nothing changed."
      }
      try? save(force: true)
      announce(force: true)
      await onInstalled()
      return
    }
    // Same volume (the staging folder is inside the models folder): an atomic rename.
    guard rename(staging.path, destination.path) == 0 else {
      throw CoreFailure(code: "install", message: "Orvlet could not move the download into place: \(String(cString: strerror(errno))).")
    }
    Self.removeEmptyParent(of: staging)
    let folder = destination.lastPathComponent
    let modelID: String
    if download.format == "gguf", let first = download.files.first(where: { $0.path.lowercased().hasSuffix(".gguf") }) {
      modelID = "orvlet/\(folder)/\(first.path)"
    } else {
      modelID = "orvlet/\(folder)"
    }
    update(id) {
      $0.phase = "completed"; $0.installedModelId = modelID; $0.receivedBytes = $0.totalBytes; $0.currentFile = nil
    }
    try? save(force: true)
    announce(force: true)
    if let modelsDirectory {
      let owned = download.files + (installedDrafter ?? [])
      let files = owned.compactMap { file in file.sha256.map {
        OwnedModelBlobCache.File(path: file.path, size: file.size, sha256: $0)
      } }
      await OwnedModelBlobCache.retain(files, installed: destination, models: modelsDirectory, state: stateDirectory)
      report("prune", await OwnedModelBlobCache.pruneReport(models: modelsDirectory, state: stateDirectory, enabled: pruneModelBlobs))
    }
    if let modelsDirectory { _ = try? ModelRevisionStore.adopt(destination, models: modelsDirectory) }
    await onInstalled()
  }

  // MARK: Persistence and ownership

  private var stateFile: URL? { stateDirectory?.appendingPathComponent("downloads.json") }

  private func ensureLoaded() throws {
    if lockedByOther {
      throw CoreFailure(code: "busy", message: "Downloads are managed by another Orvlet instance.")
    }
    guard !loaded else { return }
    if let stateDirectory {
      try FileManager.default.createDirectory(at: stateDirectory, withIntermediateDirectories: true)
      let fd = open(stateDirectory.appendingPathComponent("downloads.lock").path, O_CREAT | O_RDWR | O_CLOEXEC, 0o600)
      guard fd >= 0 else { throw CoreFailure(code: "io", message: "Orvlet could not open its download list.") }
      guard flock(fd, LOCK_EX | LOCK_NB) == 0 else {
        close(fd)
        lockedByOther = true
        throw CoreFailure(code: "busy", message: "Downloads are managed by another Orvlet instance.")
      }
      lockDescriptor = fd
    }
    loaded = true
    guard let stateFile, let data = try? Data(contentsOf: stateFile) else { return }
    guard let saved = try? JSONDecoder().decode([ModelDownload].self, from: data) else {
      try? FileHandle.standardError.write(contentsOf: Data("[orvlet-engine] ignored an unreadable download list\n".utf8))
      return
    }
    for var download in saved.prefix(Self.maximumDownloads) {
      if download.isActive {
        download.phase = "paused"
        download.note = Self.stoppedNote
      }
      download.bytesPerSecond = nil
      if download.phase != "completed" {
        let staging = URL(fileURLWithPath: download.stagingPath, isDirectory: true)
        download.receivedBytes = download.allFiles.reduce(0) { $0 + Self.presentBytes($1, staging: staging) }
      }
      downloads[download.id] = download
    }
  }

  private func save(force: Bool) throws {
    guard let stateFile, loaded, !lockedByOther else { return }
    let now = Date()
    guard force || now.timeIntervalSince(lastSave) >= 5 else { return }
    lastSave = now
    let encoder = JSONEncoder()
    encoder.outputFormatting = [.sortedKeys]
    try encoder.encode(sorted()).write(to: stateFile, options: .atomic)
  }

  private func announce(force: Bool) {
    let now = Date()
    if force || now.timeIntervalSince(lastAnnounce) >= 0.25 {
      lastAnnounce = now
      onChange(sorted())
    } else if !announceScheduled {
      announceScheduled = true
      Task { [weak self] in
        try? await Task.sleep(for: .milliseconds(250))
        await self?.flushAnnounce()
      }
    }
  }

  private func flushAnnounce() {
    announceScheduled = false
    lastAnnounce = Date()
    onChange(sorted())
  }

  // MARK: Checks

  static let stoppedNote = "Paused when the Orvlet Engine stopped. Resume to continue."
  static let drafterFailedNote = "The companion drafter could not be verified and was not installed; the model is usable without it."
  static let unknown = CoreFailure(code: "invalid_input", message: "No such download.")

  static func verifiable(_ file: HubFile, source: ModelHubSource = .huggingface) -> Bool {
    guard file.size >= 0, HubCatalog.safePath(file.path) else { return false }
    if source == .modelscope { return file.sha256.map { HubCatalog.validHash($0, length: 64) } == true }
    return file.sha256 != nil || file.gitOid != nil
  }

  /// Checks a finished file: SHA-256 for LFS files, the Git blob id for the others.
  static func verify(_ file: HubFile, at url: URL) async throws {
    let digests = try await digest(url, gitBlobSize: file.sha256 == nil ? file.size : nil)
    if let expected = file.sha256 {
      guard digests.sha256 == expected else {
        throw CoreFailure(code: "checksum", message: "\(file.path) does not match its SHA-256 checksum. Retry the download.")
      }
    } else if let expected = file.gitOid {
      guard digests.gitOid == expected else {
        throw CoreFailure(code: "checksum", message: "\(file.path) does not match its checksum. Retry the download.")
      }
    } else {
      throw CoreFailure(code: "checksum", message: "\(file.path) has no checksum to verify.")
    }
  }

  /// Streams a file once; also computes the Git blob id when `gitBlobSize` is given. The file must
  /// not change while it is read.
  static func digest(_ url: URL, gitBlobSize: Int64?) async throws -> (sha256: String, gitOid: String?) {
    let hex = { (bytes: any Sequence<UInt8>) in bytes.map { String(format: "%02x", $0) }.joined() }
    if size(url) == 0 {
      return (hex(SHA256.hash(data: Data())), gitBlobSize.map { _ in hex(Insecure.SHA1.hash(data: Data("blob 0\0".utf8))) })
    }
    let identity = try LocalMLXModel.fileIdentity(url)
    let fd = open(url.path, O_RDONLY | O_CLOEXEC)
    guard fd >= 0 else { throw CoreFailure(code: "checksum", message: "Cannot read \(url.lastPathComponent) to verify it.") }
    let handle = FileHandle(fileDescriptor: fd, closeOnDealloc: true)
    defer { try? handle.close() }
    var sha256 = SHA256()
    var sha1 = gitBlobSize.map { size -> Insecure.SHA1 in
      var hasher = Insecure.SHA1()
      hasher.update(data: Data("blob \(size)\0".utf8))
      return hasher
    }
    while let data = try handle.read(upToCount: 4 << 20), !data.isEmpty {
      try Task.checkCancellation()
      sha256.update(data: data)
      sha1?.update(data: data)
      await Task.yield()
    }
    guard try LocalMLXModel.fileIdentity(url) == identity else {
      throw CoreFailure(code: "checksum", message: "\(url.lastPathComponent) changed while it was verified.")
    }
    return (hex(sha256.finalize()), sha1.map { hex($0.finalize()) })
  }

  /// A file with this SHA-256 and size in the Hugging Face cache or Ollama's blobs, read-only.
  static func cachedBlob(sha256: String, size: Int64, home: URL) -> URL? {
    let files = FileManager.default
    var candidates = [home.appendingPathComponent(".ollama/models/blobs/sha256-" + sha256)]
    let hub = home.appendingPathComponent(".cache/huggingface/hub", isDirectory: true).resolvingSymlinksInPath()
    for repository in (try? files.contentsOfDirectory(at: hub, includingPropertiesForKeys: nil)) ?? []
    where repository.lastPathComponent.hasPrefix("models--") {
      candidates.append(repository.appendingPathComponent("blobs/" + sha256))
    }
    return candidates.first { candidate in
      guard let values = try? candidate.resourceValues(forKeys: [.isRegularFileKey, .fileSizeKey, .isSymbolicLinkKey]),
        values.isRegularFile == true, values.isSymbolicLink != true else { return false }
      return Int64(values.fileSize ?? -1) == size
    }
  }

  /// Where the Library already has this repository (or this GGUF variant's files), if it does.
  static func alreadyOnThisMac(repository: String, format: String, variant: HubGGUFVariant?, source: ModelHubSource = .huggingface, catalog: [EngineCatalogEntry]) -> String? {
    let folder = folderName(repository: repository, variant: variant?.name, source: source)
    for entry in catalog {
      if format == "gguf", let variant {
        guard entry.format == "gguf" else { continue }
        let names = Set(variant.files.map { ($0.path as NSString).lastPathComponent })
        let entryName = (entry.path as NSString).lastPathComponent
        let sameRepository = (source == .huggingface && (entry.repository == repository || entry.id.hasPrefix("lmstudio/\(repository)/")))
          || entry.id.hasPrefix("orvlet/\(folder)/")
        if sameRepository && names.contains(entryName) { return sourceName(entry.source) }
      } else if format != "gguf" && entry.format != "gguf" {
        if (source == .huggingface && (entry.id == repository || entry.id == "lmstudio/\(repository)" || entry.repository == repository))
          || entry.id == "orvlet/\(folder)" {
          return sourceName(entry.source)
        }
      }
    }
    return nil
  }

  static func sourceName(_ source: String) -> String {
    switch source {
    case "huggingface": "Hugging Face cache"
    case "modelscope": "ModelScope"
    case "lmstudio": "LM Studio"
    case "ollama": "Ollama"
    default: "Orvlet's models folder"
    }
  }

  /// `<owner>--<repo>`, plus `--<variant>` for a GGUF variant, limited to safe characters.
  static func folderName(repository: String, variant: String?, source: ModelHubSource = .huggingface) -> String {
    let raw = repository.replacingOccurrences(of: "/", with: "--")
    let base = source == .modelscope ? "modelscope--" + raw : raw
    guard let variant else { return base }
    let tail = (variant as NSString).lastPathComponent
    let safe = String(tail.unicodeScalars.map { scalar -> Character in
      let value = scalar.value
      let ok = (48...57).contains(value) || (65...90).contains(value) || (97...122).contains(value) || value == 45 || value == 46 || value == 95
      return ok ? Character(scalar) : "_"
    })
    return base + "--" + safe
  }

  static func presentBytes(_ file: HubFile, staging: URL) -> Int64 {
    let final = staging.appendingPathComponent(file.path)
    if size(final) == file.size { return file.size }
    return min(file.size, max(0, size(staging.appendingPathComponent(file.path + ".part"))))
  }

  static func size(_ url: URL) -> Int64 {
    // Resource values are cached on the URL object: a size read before a transfer would otherwise be
    // returned again after it (a part read as empty was then hashed as empty and failed its checksum).
    var url = url
    url.removeAllCachedResourceValues()
    guard let values = try? url.resourceValues(forKeys: [.isRegularFileKey, .fileSizeKey]), values.isRegularFile == true else { return -1 }
    return Int64(values.fileSize ?? 0)
  }

  static func removeEmptyParent(of staging: URL) {
    let parent = staging.deletingLastPathComponent()
    guard parent.lastPathComponent == ".orvlet-downloads",
      let entries = try? FileManager.default.contentsOfDirectory(atPath: parent.path), entries.isEmpty else { return }
    try? FileManager.default.removeItem(at: parent)
  }

  /// Free space on the volume holding `url` (or its nearest existing ancestor).
  static func availableCapacity(_ url: URL) -> Int64? {
    var candidate = url
    while !FileManager.default.fileExists(atPath: candidate.path), candidate.pathComponents.count > 1 {
      candidate.deleteLastPathComponent()
    }
    return (try? candidate.resourceValues(forKeys: [.volumeAvailableCapacityForImportantUsageKey]))?
      .volumeAvailableCapacityForImportantUsage
  }

  static func format(_ bytes: Int64) -> String {
    ByteCountFormatter.string(fromByteCount: bytes, countStyle: .file)
  }
}
