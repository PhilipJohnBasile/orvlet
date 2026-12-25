// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation

/// One repository at one commit, as the neural speech installer needs it.
struct NeuralSpeechListing: Sendable, Equatable {
  let revision: String
  let files: [HubFile]
  let license: HubLicense?
}

/// Where the installer gets files. The engine uses Hugging Face through `HubClient`; tests use a fake.
protocol NeuralSpeechFileSource: Sendable {
  /// The repository's files at exactly `revision` (a 40-character commit).
  func listing(repository: String, revision: String) async throws -> NeuralSpeechListing
  /// Writes exactly `file` to `destination` (replacing anything there), reporting bytes written.
  func download(repository: String, revision: String, file: HubFile, to destination: URL,
    progress: @escaping @Sendable (Int64) -> Void) async throws
}

/// Hugging Face through the engine's own client: Orvlet's proxy and certificate settings, no
/// cookies, no token, no retries. Each file is checked against the listing's checksum.
struct HubNeuralSpeechFileSource: NeuralSpeechFileSource {
  let client: HubClient

  func listing(repository: String, revision pinned: String) async throws -> NeuralSpeechListing {
    let parts = repository.split(separator: "/").map(String.init)
    let object = try await client.json(client.url(["api", "models"] + parts + ["revision", pinned],
      query: [URLQueryItem(name: "blobs", value: "true")]))
    guard let item = object as? [String: Any], item["id"] as? String == repository,
      let revision = HubModelFiles.immutableRevision(item["sha"] as? String), revision == pinned,
      let siblings = item["siblings"] as? [[String: Any]], siblings.count <= 50_000 else {
      throw HubClient.failure("Hugging Face did not return \(repository)'s files at a fixed commit.")
    }
    guard HubCatalog.gatedValue(item["gated"]) == "false" else {
      throw HubClient.failure("\(repository) is gated on Hugging Face and Orvlet does not download gated models.")
    }
    var files: [HubFile] = []
    for sibling in siblings {
      guard let path = sibling["rfilename"] as? String else { continue }
      let lfs = sibling["lfs"] as? [String: Any]
      let size = (sibling["size"] as? NSNumber)?.int64Value ?? (lfs?["size"] as? NSNumber)?.int64Value ?? -1
      let sha = (lfs?["sha256"] as? String).flatMap { HubCatalog.validHash($0, length: 64) ? $0.lowercased() : nil }
      let oid = (sibling["blobId"] as? String).flatMap { HubCatalog.validHash($0, length: 40) ? $0.lowercased() : nil }
      files.append(HubFile(path: path, size: size, sha256: sha, gitOid: oid))
    }
    return NeuralSpeechListing(revision: revision, files: files, license: HubLicense.fromHub(item))
  }

  func download(repository: String, revision: String, file: HubFile, to destination: URL,
    progress: @escaping @Sendable (Int64) -> Void) async throws {
    try? FileManager.default.removeItem(at: destination)
    let url = client.fileURL(repository: repository, revision: revision, path: file.path)
    let transfer = try await client.download(url, into: destination, offset: 0, maximumBytes: file.size, progress: progress)
    guard transfer.written == file.size else {
      throw CoreFailure(code: "incomplete", message: "\(file.path) ended after \(transfer.written) of \(file.size) bytes.")
    }
    if let linked = transfer.linkedETag, HubCatalog.validHash(linked, length: 64), let sha = file.sha256, linked.lowercased() != sha {
      throw CoreFailure(code: "checksum", message: "Hugging Face served \(file.path) with a different checksum than its file list.")
    }
  }
}

/// Downloads, validates and removes the neural speech model (specs/neural-voice-synthesis.md,
/// "Model and network boundary"). Only a user action starts a download; nothing here runs at startup
/// or because of a speech request.
actor NeuralSpeechInstaller {
  enum Phase: String, Sendable { case notInstalled = "not_installed", downloading, installed, failed, unavailable }

  struct Status: Sendable {
    var phase: Phase
    var receivedBytes: Int64 = 0
    var totalBytes: Int64 = 0
    var filesDone = 0
    var filesTotal = 0
    var error: String?
    var manifest: NeuralSpeechModel.Manifest?
    var license: HubLicense?

    var json: [String: Any] {
      var object: [String: Any] = [
        "model": NeuralSpeechModel.modelID, "name": NeuralSpeechModel.displayName,
        "expected_bytes": NeuralSpeechModel.expectedBytes, "state": phase.rawValue,
        "voices": NeuralSpeechModel.voices.map(\.json),
        "emotions": NeuralSpeechControls.Emotion.allCases.map(\.rawValue),
        "languages": NeuralSpeechModel.languages,
      ]
      if phase == .downloading || phase == .failed {
        object["received_bytes"] = receivedBytes; object["total_bytes"] = totalBytes
        object["files_done"] = filesDone; object["files_total"] = filesTotal
      }
      if let error { object["error"] = error }
      if let manifest {
        object["installed"] = ["revision": manifest.revision, "tokenizer_revision": manifest.tokenizerRevision,
          "bytes": manifest.bytes, "installed_at": manifest.installedAt]
      }
      // The licence is surfaced before any download too: until a live listing replaces it, the
      // pinned conversion repository's stated licence (none, so `unknown`) is what Download shows.
      let shownLicense = license ?? NeuralSpeechModel.modelLicense
      if let id = shownLicense.id { object["license"] = id }
      var details: [String: Any] = ["category": shownLicense.category,
        "requiresAcceptance": shownLicense.requiresAcceptance, "summary": shownLicense.summary]
      if let id = shownLicense.id { details["id"] = id }
      if let name = shownLicense.name { details["name"] = name }
      if let link = shownLicense.link { details["link"] = link }
      object["license_details"] = details
      object["upstream_repository"] = NeuralSpeechModel.upstreamRepository
      object["upstream_license"] = NeuralSpeechModel.upstreamLicenseID
      return object
    }
  }

  /// Extra free space kept on the volume beyond the download itself.
  static let freeSpaceMarginBytes: Int64 = 1 << 30

  nonisolated let layout: NeuralSpeechModel.Layout?
  private let source: (any NeuralSpeechFileSource)?
  private let freeSpace: @Sendable (URL) -> Int64?
  private let now: @Sendable () -> Date
  private var current: Status
  private var job: Task<Void, Never>?
  private var jobID = 0

  /// `stateDirectory` nil means the engine has no data folder: neural speech is unavailable.
  init(stateDirectory: URL?, source: (any NeuralSpeechFileSource)?,
    freeSpace: @escaping @Sendable (URL) -> Int64? = { ModelDownloadManager.availableCapacity($0) },
    now: @escaping @Sendable () -> Date = { Date() }) {
    layout = stateDirectory.map(NeuralSpeechModel.Layout.init(stateDirectory:))
    self.source = source
    self.freeSpace = freeSpace
    self.now = now
    current = Status(phase: .notInstalled)
    if layout == nil { current = Status(phase: .unavailable, error: "The Orvlet Engine has no data folder for neural speech.") }
    // A download an earlier engine left unfinished cannot be resumed: delete only its staging folder.
    if let staging = layout?.staging, FileManager.default.fileExists(atPath: staging.path) {
      try? FileManager.default.removeItem(at: staging)
    }
  }

  /// The current state, refreshed from disk when no download is running.
  func status() -> Status {
    guard let layout, job == nil else { return current }
    switch NeuralSpeechModel.validate(layout) {
    case .success(let manifest):
      current = Status(phase: .installed, manifest: manifest, license: current.license)
    case .failure(let failure):
      if current.phase != .failed {
        // An installed folder that no longer validates is reported, not silently treated as absent.
        let exists = FileManager.default.fileExists(atPath: layout.installed.path)
        current = Status(phase: exists ? .failed : .notInstalled, error: exists ? failure.message : nil)
      }
    }
    return current
  }

  /// The installed model folders, or the reason they cannot be used. Never touches the network.
  func installedFolders() throws -> (model: URL, tokenizer: URL, manifest: NeuralSpeechModel.Manifest) {
    guard let layout else { throw NeuralSpeechModel.unavailable("The Orvlet Engine has no data folder for neural speech.") }
    if job != nil { throw NeuralSpeechModel.unavailable("The neural speech model is still downloading.") }
    switch NeuralSpeechModel.validate(layout) {
    case .success(let manifest): return (layout.modelFolder, layout.tokenizerFolder, manifest)
    case .failure(let failure): throw failure
    }
  }

  /// Starts the download (the user's Download action). `acceptLicense` is that action's licence
  /// acceptance: it must repeat the listed licence's acceptance key when the licence requires
  /// acceptance, exactly as a model download's does (`ModelDownloadManager.start`).
  func start(acceptLicense: String? = nil) throws -> Status {
    guard let layout else { throw NeuralSpeechModel.unavailable("The Orvlet Engine has no data folder for neural speech.") }
    guard let source else { throw NeuralSpeechModel.unavailable("This engine cannot download the neural speech model.") }
    guard job == nil else { throw CoreFailure(code: "conflict", message: "The neural speech model is already downloading.") }
    if case .success = NeuralSpeechModel.validate(layout) {
      throw CoreFailure(code: "conflict", message: "The neural speech model is already installed.")
    }
    jobID += 1
    let id = jobID
    current = Status(phase: .downloading)
    job = Task { [weak self] in
      await self?.run(id: id, layout: layout, source: source, acceptLicense: acceptLicense)
    }
    return current
  }

  /// Cancels a running download; its staging files are deleted.
  func cancel() async -> Status {
    guard let running = job else { return status() }
    running.cancel()
    await running.value
    return current
  }

  /// Deletes the installed model (only Orvlet's own `installed` folder).
  func remove() throws -> Status {
    guard let layout else { throw NeuralSpeechModel.unavailable("The Orvlet Engine has no data folder for neural speech.") }
    guard job == nil else { throw CoreFailure(code: "conflict", message: "Cancel the download before removing the model.") }
    if FileManager.default.fileExists(atPath: layout.installed.path) {
      try FileManager.default.removeItem(at: layout.installed)
    }
    current = Status(phase: .notInstalled)
    return current
  }

  /// Waits for a running download to end (tests).
  func waitForJob() async { await job?.value }

  private func run(id: Int, layout: NeuralSpeechModel.Layout, source: any NeuralSpeechFileSource, acceptLicense: String?) async {
    do {
      try await install(id: id, layout: layout, source: source, acceptLicense: acceptLicense)
      let manifest = try NeuralSpeechModel.validate(layout).get()
      finish(id, Status(phase: .installed, manifest: manifest, license: current.license))
    } catch {
      try? FileManager.default.removeItem(at: layout.staging)
      if error is CancellationError || Task.isCancelled {
        finish(id, Status(phase: .notInstalled))
      } else {
        var failed = current
        failed.phase = .failed
        failed.error = String(LocalModelServer.message(for: error).prefix(2_000))
        finish(id, failed)
      }
    }
  }

  private func finish(_ id: Int, _ status: Status) {
    guard id == jobID else { return }
    current = status
    job = nil
  }

  private func progress(_ id: Int, _ change: (inout Status) -> Void) {
    guard id == jobID, current.phase == .downloading else { return }
    change(&current)
  }

  private func install(id: Int, layout: NeuralSpeechModel.Layout, source: any NeuralSpeechFileSource, acceptLicense: String?) async throws {
    let files = FileManager.default
    try? files.removeItem(at: layout.staging)
    let modelListing = try await source.listing(repository: NeuralSpeechModel.repository, revision: NeuralSpeechModel.revision)
    try Task.checkCancellation()
    let tokenizerListing = try await source.listing(repository: NeuralSpeechModel.tokenizerRepository,
      revision: NeuralSpeechModel.tokenizerRevision)
    try Task.checkCancellation()
    // The same gate as a model download (`ModelDownloadManager.start`): an unknown or restrictive
    // licence needs the user's acceptance, carried by the Download action as the licence's
    // acceptance key. A listing that states no licence is `unknown` (key `none`), never permissive.
    let license = modelListing.license ?? HubLicense.classify(id: nil)
    progress(id) { $0.license = license }
    if license.requiresAcceptance, acceptLicense != license.acceptanceKey {
      throw CoreFailure(code: "license_not_accepted",
        message: "Accept the license (\(license.name ?? license.id ?? "none stated")) before downloading \(NeuralSpeechModel.repository).")
    }
    let modelFiles = try NeuralSpeechModel.selectModelFiles(modelListing.files)
    let tokenizerFiles = try NeuralSpeechModel.selectTokenizerFiles(tokenizerListing.files)
    let plan: [(repository: String, revision: String, folder: String, file: HubFile)] =
      modelFiles.map { (NeuralSpeechModel.repository, modelListing.revision, NeuralSpeechModel.Layout.modelFolderName, $0) }
      + tokenizerFiles.map { (NeuralSpeechModel.tokenizerRepository, tokenizerListing.revision, NeuralSpeechModel.Layout.tokenizerFolderName, $0) }
    let total = plan.reduce(Int64(0)) { $0 + $1.file.size }
    progress(id) { $0.totalBytes = total; $0.filesTotal = plan.count; $0.license = license }

    try files.createDirectory(at: layout.staging, withIntermediateDirectories: true)
    if let available = freeSpace(layout.staging), available < total + Self.freeSpaceMarginBytes {
      throw CoreFailure(code: "disk_full", message:
        "Not enough free space: the neural speech model needs \(ModelDownloadManager.format(total)) plus \(ModelDownloadManager.format(Self.freeSpaceMarginBytes)) to spare, and \(ModelDownloadManager.format(available)) is free.")
    }

    var completed: Int64 = 0
    var manifestFiles: [NeuralSpeechModel.Manifest.File] = []
    for (index, entry) in plan.enumerated() {
      try Task.checkCancellation()
      let relative = entry.folder + "/" + entry.file.path
      let final = layout.staging.appendingPathComponent(relative)
      let part = layout.staging.appendingPathComponent(relative + ".part")
      try files.createDirectory(at: final.deletingLastPathComponent(), withIntermediateDirectories: true)
      let before = completed
      try await source.download(repository: entry.repository, revision: entry.revision, file: entry.file, to: part) { [weak self] written in
        Task { await self?.progress(id) { $0.receivedBytes = before + min(written, entry.file.size) } }
      }
      try Task.checkCancellation()
      do {
        try await ModelDownloadManager.verify(entry.file, at: part)
      } catch {
        try? files.removeItem(at: part)
        throw error
      }
      try files.moveItem(at: part, to: final)
      completed += entry.file.size
      manifestFiles.append(.init(path: relative, size: entry.file.size, sha256: entry.file.sha256, gitOid: entry.file.gitOid))
      progress(id) { $0.receivedBytes = completed; $0.filesDone = index + 1 }
    }
    try Task.checkCancellation()
    let manifest = NeuralSpeechModel.Manifest(
      model: NeuralSpeechModel.modelID, repository: NeuralSpeechModel.repository, revision: modelListing.revision,
      tokenizerRepository: NeuralSpeechModel.tokenizerRepository, tokenizerRevision: tokenizerListing.revision,
      installedAt: now().timeIntervalSince1970, files: manifestFiles)
    let encoder = JSONEncoder()
    encoder.outputFormatting = [.prettyPrinted, .sortedKeys]
    try encoder.encode(manifest).write(to: layout.staging.appendingPathComponent(NeuralSpeechModel.Layout.manifestName), options: .atomic)
    if files.fileExists(atPath: layout.installed.path) { try files.removeItem(at: layout.installed) }
    try files.moveItem(at: layout.staging, to: layout.installed)
  }
}
