// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import Testing
@testable import OrvletEngine

/// Row 2131: a pinned revision is read at exactly that commit and fails closed (specs/flint-model-library.md).
@Suite struct HubPinnedRevisionRow2131Tests {
  static let repository = "owner/flint-like"
  static let pin = "3b93f9053b530488405ae9fca51d4900d6ce21f0"
  static let head = String(repeating: "e", count: 40)

  private func listing(sha: String) -> [String: Any] {
    ["id": Self.repository, "sha": sha, "gated": false, "cardData": ["license": "apache-2.0"], "pipeline_tag": "text-generation",
      "siblings": [["rfilename": "config.json", "size": 10, "blobId": String(repeating: "b", count: 40)]]]
  }

  @Test func readsTheNamedCommitNotTheCurrentOne() async throws {
    let server = FakeHubServer()
    try server.start()
    defer { server.stop() }
    server.json("/api/models/owner/flint-like", listing(sha: Self.head))
    server.json("/api/models/owner/flint-like/revision/\(Self.pin)", listing(sha: Self.pin))
    let client = HubClient(base: server.base)
    let details = try await HubPinnedRevision.details(client: client, repository: Self.repository, format: "mlx", card: false, revision: Self.pin)
    #expect(details.revision == Self.pin)
    #expect(server.requestCount("/api/models/owner/flint-like") == 0, "the current commit is never read for a pin")
  }

  @Test func anUnavailablePinFailsInsteadOfSelectingAnotherRevision() async throws {
    let server = FakeHubServer()
    try server.start()
    defer { server.stop() }
    // The current commit exists and would download fine; the pinned one is missing (404).
    server.json("/api/models/owner/flint-like", listing(sha: Self.head))
    let client = HubClient(base: server.base)
    do {
      _ = try await HubPinnedRevision.details(client: client, repository: Self.repository, format: "mlx", card: false, revision: Self.pin)
      Issue.record("an unavailable pin must not resolve")
    } catch let failure as CoreFailure {
      #expect(failure.code == "revision_unavailable")
      #expect(failure.message.contains("will not use another revision"))
    }
    #expect(server.requestCount("/api/models/owner/flint-like") == 0)
  }

  @Test func aHubAnswerForADifferentCommitIsRefused() async throws {
    let server = FakeHubServer()
    try server.start()
    defer { server.stop() }
    server.json("/api/models/owner/flint-like/revision/\(Self.pin)", listing(sha: Self.head))
    let client = HubClient(base: server.base)
    do {
      _ = try await HubPinnedRevision.details(client: client, repository: Self.repository, format: "mlx", card: false, revision: Self.pin)
      Issue.record("a mismatched commit must not resolve")
    } catch let failure as CoreFailure {
      #expect(failure.code == "revision_unavailable")
    }
  }

  @Test func onlyAFullCommitIdIsAPinAndModelScopeIsRefused() async throws {
    let client = HubClient(base: URL(string: "http://127.0.0.1:9")!)
    for bad in ["main", "3b93f905", String(repeating: "G", count: 40)] {
      do {
        _ = try await HubPinnedRevision.details(client: client, repository: Self.repository, format: "mlx", card: false, revision: bad)
        Issue.record("\(bad) is not a pin")
      } catch let failure as CoreFailure { #expect(failure.code == "invalid_input") }
    }
    let scope = HubClient(base: URL(string: "http://127.0.0.1:9")!, source: .modelscope)
    do {
      _ = try await HubPinnedRevision.details(client: scope, repository: Self.repository, format: "mlx", card: false, revision: Self.pin)
      Issue.record("ModelScope cannot serve a pin")
    } catch let failure as CoreFailure { #expect(failure.code == "revision_unavailable") }
  }
}

/// Real Hugging Face acceptance (network): off unless `ORVLET_ROW2131_REAL_HUB=1`. With
/// `ORVLET_ROW2131_DOWNLOAD_TO=<models folder>` it also downloads the pinned Flint build through the
/// production download manager (about 22.6 GB).
@Suite(.enabled(if: ProcessInfo.processInfo.environment["ORVLET_ROW2131_REAL_HUB"] == "1"))
struct HubPinnedRevisionRow2131RealHubTests {
  static let repository = "RecursiveSI/flint-int4"
  static let pin = "3b93f9053b530488405ae9fca51d4900d6ce21f0"

  @Test func theRealHubServesThePinAndRefusesAMissingOne() async throws {
    let client = HubClient()
    let details = try await HubPinnedRevision.details(client: client, repository: Self.repository, format: "mlx", card: false, revision: Self.pin)
    #expect(details.revision == Self.pin)
    #expect(details.license.id == "apache-2.0")
    let weights = details.files.filter { $0.path.hasSuffix(".safetensors") }
    #expect(weights.count == 5)
    #expect(details.files.reduce(0) { $0 + max(0, $1.size) } == 22_579_862_154)
    print("ROW2131 real pin: revision=\(details.revision) files=\(details.files.count) bytes=\(details.files.reduce(0) { $0 + max(0, $1.size) })")
    let missing = String(repeating: "0", count: 40)
    do {
      _ = try await HubPinnedRevision.details(client: client, repository: Self.repository, format: "mlx", card: false, revision: missing)
      Issue.record("a pin that does not exist must not resolve")
    } catch let failure as CoreFailure {
      #expect(failure.code == "revision_unavailable")
      print("ROW2131 real missing pin: \(failure.message)")
    }
  }

  @Test(.enabled(if: ProcessInfo.processInfo.environment["ORVLET_ROW2131_DOWNLOAD_TO"] != nil))
  func downloadsThePinnedBuildThroughTheProductionManager() async throws {
    let models = URL(fileURLWithPath: ProcessInfo.processInfo.environment["ORVLET_ROW2131_DOWNLOAD_TO"]!, isDirectory: true)
    let state = FileManager.default.temporaryDirectory.appendingPathComponent("orvlet-row2131-\(UUID().uuidString)", isDirectory: true)
    try FileManager.default.createDirectory(at: state, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: state) }
    let client = HubClient()
    let manager = ModelDownloadManager(client: client, stateDirectory: state, modelsDirectory: models,
      home: FileManager.default.homeDirectoryForCurrentUser)
    let details = try await HubPinnedRevision.details(client: client, repository: Self.repository, format: "mlx", card: false, revision: Self.pin)
    let started = try await manager.start(details: details, variant: nil, acceptLicense: nil, catalog: [])
    #expect(started.revision == Self.pin)
    let deadline = Date().addingTimeInterval(3 * 3600)
    var last = started
    while Date() < deadline {
      if let current = try await manager.list().first(where: { $0.id == started.id }) {
        last = current
        if ["completed", "failed", "cancelled"].contains(current.phase) { break }
      }
      try await Task.sleep(for: .seconds(5))
    }
    print("ROW2131 download: phase=\(last.phase) received=\(last.receivedBytes) total=\(last.totalBytes) revision=\(last.revision) error=\(last.error ?? "none") destination=\(last.destinationPath)")
    #expect(last.phase == "completed")
    #expect(last.revision == Self.pin)
  }
}
