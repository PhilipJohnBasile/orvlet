// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import Testing
@testable import OrvletEngine

/// Real, complete pull of the packaged Flint pin through a mirror, with the Hub unreachable
/// (row 2464). Enabled only when `ORVLET_ROW2464_REAL_MIRROR_FOLDER` names an installed
/// `RecursiveSI/flint-int4` folder at the shipped pin; the test copies nothing and deletes its
/// download afterwards. `docs/parity-workstreams/receipts/w64-20261030/2464/real-mirror-pull.log`.
@Suite(.enabled(if: ProcessInfo.processInfo.environment["ORVLET_ROW2464_REAL_MIRROR_FOLDER"] != nil))
struct PinnedModelMirrorRealRunRow2464Tests {
  static let repository = "RecursiveSI/flint-int4"
  static let pin = "3b93f9053b530488405ae9fca51d4900d6ce21f0"

  @Test(.timeLimit(.minutes(30)))
  func flintPullsThroughTheMirrorFromPackagedDigestsWithTheHubUnreachable() async throws {
    let source = URL(fileURLWithPath: ProcessInfo.processInfo.environment["ORVLET_ROW2464_REAL_MIRROR_FOLDER"]!, isDirectory: true)
    let entry = try #require(PinnedModelCatalog.packaged.entry(repository: Self.repository, format: "mlx", revision: Self.pin))
    let mirror = FakeHubServer()
    try mirror.start()
    defer { mirror.stop() }
    for file in entry.files {
      mirror.streamFile("/RecursiveSI/flint-int4/resolve/\(Self.pin)/\(file.path)", source.appendingPathComponent(file.path))
    }
    // An HTTP server that answers every Hub request with 404: reading Hugging Face would fail the pull.
    let hub = FakeHubServer()
    try hub.start()
    defer { hub.stop() }
    let client = HubClient(base: hub.base)
    let details = try await HubPinnedRevision.details(client: client, repository: Self.repository, format: "mlx",
      card: false, revision: Self.pin)
    #expect(details.files.count == entry.files.count)
    #expect(hub.requestTargets().isEmpty)

    let root = FileManager.default.temporaryDirectory.appendingPathComponent("orvlet-row2464-\(UUID().uuidString)", isDirectory: true)
    let models = root.appendingPathComponent("models", isDirectory: true)
    let state = root.appendingPathComponent("engine", isDirectory: true)
    try FileManager.default.createDirectory(at: models, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: root) }
    let manager = ModelDownloadManager(client: client, fileMirrors: [.huggingface: HubClient(base: mirror.base)],
      stateDirectory: state, modelsDirectory: models, home: root, freeSpace: { _ in 1 << 42 })
    let started = try await manager.start(details: details, variant: nil, acceptLicense: details.license.acceptanceKey, catalog: [])
    var last = started
    let deadline = Date().addingTimeInterval(25 * 60)
    while Date() < deadline {
      if let current = try await manager.list().first(where: { $0.id == started.id }) {
        last = current
        if ["completed", "failed", "cancelled"].contains(current.phase) { break }
      }
      try await Task.sleep(for: .seconds(2))
    }
    print("ROW2464 real mirror pull: phase=\(last.phase) received=\(last.receivedBytes) total=\(last.totalBytes) error=\(last.error ?? "none") note=\(last.note ?? "none")")
    #expect(last.phase == "completed")
    #expect(last.error == nil)
    #expect(hub.requestTargets().isEmpty, "the mirror served every file and the Hub was never read: \(hub.requestTargets())")
    let installed = URL(fileURLWithPath: last.destinationPath, isDirectory: true)
    for file in entry.files {
      #expect(FileManager.default.fileExists(atPath: installed.appendingPathComponent(file.path).path), "\(file.path)")
    }
    let record = try #require(HubModelFiles.json(installed.appendingPathComponent(".orvlet-model.json")))
    #expect(record["repository"] as? String == Self.repository)
    #expect(record["revision"] as? String == Self.pin)
    #expect((record["files"] as? [[String: Any]])?.count == entry.files.count)
  }
}
