// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation

/// Downloads, validates and removes the speaker diarization model
/// (specs/speakerkit-voiceprint-diarization-v153-row-1190.md, "Model and failure boundary"). Only the
/// user's Download action starts a download; diarization requests never do. Files come through the
/// same pinned, checksum-verified source as the neural speech model.
actor SpeakerDiarizationInstaller {
  enum Phase: String, Sendable { case notInstalled = "not_installed", downloading, installed, failed, unavailable }

  struct Status: Sendable {
    var phase: Phase
    var receivedBytes: Int64 = 0
    var totalBytes: Int64 = 0
    var error: String?
    var manifest: SpeakerDiarizationModel.Manifest?
    var license: HubLicense?

    var json: [String: Any] {
      var object: [String: Any] = [
        "model": SpeakerDiarizationModel.modelID, "name": SpeakerDiarizationModel.displayName,
        "repository": SpeakerDiarizationModel.repository, "revision": SpeakerDiarizationModel.revision,
        "expected_bytes": SpeakerDiarizationModel.expectedBytes, "state": phase.rawValue,
      ]
      if phase == .downloading || phase == .failed {
        object["received_bytes"] = receivedBytes; object["total_bytes"] = totalBytes
      }
      if let error { object["error"] = error }
      if let manifest {
        object["installed"] = ["revision": manifest.revision, "bytes": manifest.bytes, "installed_at": manifest.installedAt]
      }
      if let license, let id = license.id { object["license"] = id }
      return object
    }
  }

  nonisolated let layout: SpeakerDiarizationModel.Layout?
  private let source: (any NeuralSpeechFileSource)?
  private let now: @Sendable () -> Date
  private var current: Status
  private var job: Task<Void, Never>?
  private var jobID = 0

  init(stateDirectory: URL?, source: (any NeuralSpeechFileSource)?, now: @escaping @Sendable () -> Date = { Date() }) {
    layout = stateDirectory.map(SpeakerDiarizationModel.Layout.init(stateDirectory:))
    self.source = source
    self.now = now
    current = layout == nil
      ? Status(phase: .unavailable, error: "The Orvlet Engine has no data folder for speaker diarization.")
      : Status(phase: .notInstalled)
    if let staging = layout?.staging, FileManager.default.fileExists(atPath: staging.path) {
      try? FileManager.default.removeItem(at: staging)
    }
  }

  func status() -> Status {
    guard let layout, job == nil else { return current }
    switch SpeakerDiarizationModel.validate(layout) {
    case .success(let manifest):
      current = Status(phase: .installed, manifest: manifest, license: current.license)
    case .failure(let failure):
      if current.phase != .failed {
        let exists = FileManager.default.fileExists(atPath: layout.installed.path)
        current = Status(phase: exists ? .failed : .notInstalled, error: exists ? failure.message : nil)
      }
    }
    return current
  }

  /// The installed model folder, or why it cannot be used. Never touches the network.
  func installedFolder() throws -> (folder: URL, manifest: SpeakerDiarizationModel.Manifest) {
    guard let layout else { throw SpeakerDiarizationModel.unavailable("The Orvlet Engine has no data folder for speaker diarization.") }
    if job != nil { throw SpeakerDiarizationModel.unavailable("The speaker diarization model is still downloading.") }
    return (layout.installed, try SpeakerDiarizationModel.validate(layout).get())
  }

  func start() throws -> Status {
    guard let layout else { throw SpeakerDiarizationModel.unavailable("The Orvlet Engine has no data folder for speaker diarization.") }
    guard let source else { throw SpeakerDiarizationModel.unavailable("This engine cannot download the speaker diarization model.") }
    guard job == nil else { throw CoreFailure(code: "conflict", message: "The speaker diarization model is already downloading.") }
    if case .success = SpeakerDiarizationModel.validate(layout) {
      throw CoreFailure(code: "conflict", message: "The speaker diarization model is already installed.")
    }
    jobID += 1
    let id = jobID
    current = Status(phase: .downloading)
    job = Task { [weak self] in await self?.run(id: id, layout: layout, source: source) }
    return current
  }

  func cancel() async -> Status {
    guard let running = job else { return status() }
    running.cancel()
    await running.value
    return current
  }

  func remove() throws -> Status {
    guard let layout else { throw SpeakerDiarizationModel.unavailable("The Orvlet Engine has no data folder for speaker diarization.") }
    guard job == nil else { throw CoreFailure(code: "conflict", message: "Cancel the download before removing the model.") }
    if FileManager.default.fileExists(atPath: layout.installed.path) { try FileManager.default.removeItem(at: layout.installed) }
    current = Status(phase: .notInstalled)
    return current
  }

  func waitForJob() async { await job?.value }

  /// A failed download in one plain sentence. Orvlet's own failures keep their message; system errors
  /// give their description only, never the `userInfo` dump (task IDs, network interfaces).
  static func failureMessage(for error: Error) -> String {
    if let failure = error as? CoreFailure { return failure.message }
    if let url = error as? URLError {
      switch url.code {
      case .notConnectedToInternet, .networkConnectionLost, .cannotFindHost, .cannotConnectToHost, .dnsLookupFailed,
        .timedOut, .internationalRoamingOff, .dataNotAllowed:
        return "The download could not reach Hugging Face. Check the network connection and press Download again."
      default: break
      }
    }
    let system = error as NSError
    if system.domain == NSPOSIXErrorDomain, system.code == Int(EPERM) || system.code == Int(EACCES) {
      return "The download was blocked: this Mac did not allow the connection to Hugging Face. Check the firewall or network filter and press Download again."
    }
    let reason = system.localizedFailureReason ?? system.localizedDescription
    return "The download failed: \(reason)"
  }

  private func run(id: Int, layout: SpeakerDiarizationModel.Layout, source: any NeuralSpeechFileSource) async {
    do {
      try await install(id: id, layout: layout, source: source)
      finish(id, Status(phase: .installed, manifest: try SpeakerDiarizationModel.validate(layout).get(), license: current.license))
    } catch {
      try? FileManager.default.removeItem(at: layout.staging)
      if error is CancellationError || Task.isCancelled {
        finish(id, Status(phase: .notInstalled))
      } else {
        var failed = current
        failed.phase = .failed
        failed.error = String(Self.failureMessage(for: error).prefix(2_000))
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

  private func install(id: Int, layout: SpeakerDiarizationModel.Layout, source: any NeuralSpeechFileSource) async throws {
    let files = FileManager.default
    try? files.removeItem(at: layout.staging)
    let listing = try await source.listing(repository: SpeakerDiarizationModel.repository, revision: SpeakerDiarizationModel.revision)
    try Task.checkCancellation()
    if let license = listing.license, license.requiresAcceptance {
      throw CoreFailure(code: "license", message:
        "\(SpeakerDiarizationModel.repository) states the licence \(license.id ?? license.name ?? "unknown"), which Orvlet will not accept on your behalf. \(license.summary)")
    }
    let selected = try SpeakerDiarizationModel.selectFiles(listing.files)
    let total = selected.reduce(Int64(0)) { $0 + $1.size }
    progress(id) { $0.totalBytes = total; $0.license = listing.license }
    try files.createDirectory(at: layout.staging, withIntermediateDirectories: true)
    if let available = ModelDownloadManager.availableCapacity(layout.staging), available < total + (256 << 20) {
      throw CoreFailure(code: "disk_full", message:
        "Not enough free space for the speaker diarization model (\(ModelDownloadManager.format(total)) plus 256 MB to spare).")
    }
    var completed: Int64 = 0
    var manifestFiles: [SpeakerDiarizationModel.Manifest.File] = []
    for file in selected {
      try Task.checkCancellation()
      let final = layout.staging.appendingPathComponent(file.path)
      let part = layout.staging.appendingPathComponent(file.path + ".part")
      try files.createDirectory(at: final.deletingLastPathComponent(), withIntermediateDirectories: true)
      let before = completed
      try await source.download(repository: SpeakerDiarizationModel.repository, revision: listing.revision, file: file, to: part) { [weak self] written in
        Task { await self?.progress(id) { $0.receivedBytes = before + min(written, file.size) } }
      }
      try Task.checkCancellation()
      do {
        try await ModelDownloadManager.verify(file, at: part)
      } catch {
        try? files.removeItem(at: part)
        throw error
      }
      try files.moveItem(at: part, to: final)
      completed += file.size
      manifestFiles.append(.init(path: file.path, size: file.size, sha256: file.sha256, gitOid: file.gitOid))
      progress(id) { $0.receivedBytes = completed }
    }
    try Task.checkCancellation()
    let manifest = SpeakerDiarizationModel.Manifest(model: SpeakerDiarizationModel.modelID, repository: SpeakerDiarizationModel.repository,
      revision: listing.revision, installedAt: now().timeIntervalSince1970, files: manifestFiles)
    let encoder = JSONEncoder()
    encoder.outputFormatting = [.prettyPrinted, .sortedKeys]
    try encoder.encode(manifest).write(to: layout.staging.appendingPathComponent("manifest.json"), options: .atomic)
    if files.fileExists(atPath: layout.installed.path) { try files.removeItem(at: layout.installed) }
    try files.moveItem(at: layout.staging, to: layout.installed)
  }
}
