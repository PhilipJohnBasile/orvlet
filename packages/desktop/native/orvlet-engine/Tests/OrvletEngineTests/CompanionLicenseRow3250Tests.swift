// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import CryptoKit
import Foundation
import Testing
@testable import OrvletEngine

@Suite(.serialized) struct CompanionLicenseRow3250Tests {
  private let revision = String(repeating: "a", count: 40)
  private func file(_ path: String, _ text: String) -> HubFile {
    let data = Data(text.utf8)
    return HubFile(path: path, size: Int64(data.count),
      sha256: SHA256.hash(data: data).map { String(format: "%02x", $0) }.joined(),
      gitOid: Insecure.SHA1.hash(data: Data("blob \(data.count)\0".utf8) + data).map { String(format: "%02x", $0) }.joined())
  }
  private func fixture(card: String?) -> (HubModelDetails, [String: String]) {
    var bodies = ["config.json": "{}", "model.safetensors": "target fixture", "tokenizer.json": "{}",
      "README.md": "---\nlicense: apache-2.0\n---\nTarget terms", "draft/config.json": "{\"architectures\":[\"DFlash2DraftModel\"],\"dflash_config\":{}}", "draft/model.safetensors": "draft fixture"]
    if let card { bodies["draft/README.md"] = card }
    let files = bodies.map { file($0.key, $0.value) }.sorted { $0.path < $1.path }
    return (HubModelDetails(source: .huggingface, id: "owner/component", revision: revision, format: "mlx", gated: "false",
      license: HubLicense.classify(id: "apache-2.0"), pipelineTag: nil, files: files.filter { !$0.path.hasPrefix("draft/") },
      totalBytes: 0, variants: [], weightBytes: nil, contextTokens: nil, quantization: nil, shape: nil, capabilities: [],
      drafter: HubCatalog.mlxCompanionDrafter(files)), bodies)
  }
  private func server(_ bodies: [String: String]) throws -> FakeHubServer {
    let server = FakeHubServer(); try server.start()
    for (path, text) in bodies { server.file("/owner/component/resolve/\(revision)/\(path)", Data(text.utf8)) }
    return server
  }

  @Test func companionCardOverridesTargetAndBindsExactChecksummedEvidence() async throws {
    let (raw, bodies) = fixture(card: "---\nlicense: cc-by-nc-4.0\n---\nCompanion terms")
    let server = try server(bodies); defer { server.stop() }
    let client = HubClient(base: server.base); defer { client.invalidate() }
    let details = try await HubCompanionLicense.enrich(raw, client: client)
    let terms = try #require(details.drafter?.licenseEvidence)
    #expect(details.drafter?.kind == "dflash2")
    #expect(terms.scope == "companion-card")
    #expect(terms.license.id == "cc-by-nc-4.0")
    #expect(terms.license.requiresAcceptance)
    #expect(terms.revision == revision)
    #expect(terms.evidenceFiles.map(\.path) == ["draft/README.md"])
    #expect(server.requestCount("/owner/component/resolve/\(revision)/draft/README.md") == 1)
    server.file("/owner/component/resolve/\(revision)/draft/README.md", Data("changed response".utf8))
    await #expect(throws: CoreFailure.self) { try await HubCompanionLicense.enrich(raw, client: client) }
  }

  @Test func repositoryScopeIsExplicitAndSeparateUnknownFilesNeverInheritTargetTerms() async throws {
    let (details, bodies) = fixture(card: nil)
    let terms = try HubCompanionLicense.repositoryTerms(details)
    #expect(terms.scope == "repository")
    #expect(terms.license.id == "apache-2.0")
    var raw = details
    var companion = try #require(raw.drafter)
    companion = HubCompanionDrafter(kind: companion.kind, files: companion.files + [file("draft/LICENSE", "Separate terms")], totalBytes: companion.totalBytes + 14)
    raw.drafter = companion
    let server = try server(bodies); defer { server.stop() }
    let client = HubClient(base: server.base); defer { client.invalidate() }
    let unknown = try await HubCompanionLicense.enrich(raw, client: client)
    #expect(unknown.drafter?.licenseEvidence?.scope == "companion-files")
    #expect(unknown.drafter?.licenseEvidence?.license.category == "unknown")
    #expect(unknown.drafter?.licenseEvidence?.license.requiresAcceptance == true)
    let prose = "Review the companion-specific terms referenced here."
    let (proseDetails, _) = fixture(card: prose)
    server.file("/owner/component/resolve/\(revision)/draft/README.md", Data(prose.utf8))
    let unstructured = try await HubCompanionLicense.enrich(proseDetails, client: client)
    #expect(unstructured.drafter?.licenseEvidence?.scope == "companion-files")
    #expect(unstructured.drafter?.licenseEvidence?.license.category == "unknown")
  }

  @Test func acceptanceKeyChangesWithTermsButNotUnrelatedRevision() throws {
    let (details, _) = fixture(card: nil)
    let first = try HubCompanionLicense.repositoryTerms(details)
    let second = try HubCompanionLicense.make(details: details, scope: "repository", license: HubLicense.classify(id: "mit"), evidence: first.evidenceFiles)
    #expect(first.acceptanceKey != second.acceptanceKey)
    #expect(throws: CoreFailure.self) { try HubCompanionLicense.make(details: details, scope: "repository", license: details.license, evidence: first.evidenceFiles + first.evidenceFiles) }
    let encoded = try JSONEncoder().encode(details)
    var object = try #require(JSONSerialization.jsonObject(with: encoded) as? [String: Any])
    object["revision"] = String(repeating: "b", count: 40)
    let changedRevision = try JSONDecoder().decode(HubModelDetails.self, from: JSONSerialization.data(withJSONObject: object))
    #expect(try HubCompanionLicense.repositoryTerms(changedRevision).acceptanceKey == first.acceptanceKey)
  }

  @Test func ownerRefusesTargetOnlyAcceptanceThenRetainsCompanionTermsThroughInstall() async throws {
    let (raw, bodies) = fixture(card: "---\nlicense: cc-by-nc-4.0\n---\nCompanion terms")
    let server = try server(bodies); defer { server.stop() }
    let client = HubClient(base: server.base); defer { client.invalidate() }
    let details = try await HubCompanionLicense.enrich(raw, client: client)
    let terms = try #require(details.drafter?.licenseEvidence)
    let root = FileManager.default.temporaryDirectory.appendingPathComponent("companion-license-\(UUID().uuidString)")
    let models = root.appendingPathComponent("models"), state = root.appendingPathComponent("state")
    try FileManager.default.createDirectory(at: models, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: root) }
    let manager = ModelDownloadManager(client: client, stateDirectory: state, modelsDirectory: models, home: root, freeSpace: { _ in 1 << 40 })
    await #expect(throws: CoreFailure.self) {
      try await manager.start(details: details, variant: nil, acceptLicense: "cc-by-nc-4.0", catalog: [])
    }
    #expect(try await manager.list().isEmpty)
    let download = try await manager.start(details: details, variant: nil, acceptLicense: nil, catalog: [],
      requestedFiles: ["config.json", "model.safetensors", "tokenizer.json"], acceptCompanionLicense: terms.acceptanceKey)
    var result = download
    for _ in 0..<100 {
      result = try #require(try await manager.list().first)
      if ["completed", "failed"].contains(result.phase) { break }
      try await Task.sleep(for: .milliseconds(50))
    }
    await manager.shutdown()
    #expect(result.phase == "completed", "\(result.error ?? "no error")")
    #expect(result.files.contains { $0.path == "README.md" }, "required target license evidence cannot be unchecked")
    #expect(result.drafterLicenseEvidence == terms)
    #expect(result.drafterLicenseAcceptance == terms.acceptanceKey)
    let recordURL = URL(fileURLWithPath: result.destinationPath).appendingPathComponent(".orvlet-model.json")
    let record = try #require(JSONSerialization.jsonObject(with: Data(contentsOf: recordURL)) as? [String: Any])
    let companion = try #require(record["drafter"] as? [String: Any])
    #expect(companion["licenseAcceptance"] as? String == terms.acceptanceKey)
    #expect(FileManager.default.fileExists(atPath: URL(fileURLWithPath: result.destinationPath).appendingPathComponent("draft/README.md").path))
    let saved = try JSONDecoder().decode([ModelDownload].self, from: Data(contentsOf: state.appendingPathComponent("downloads.json")))
    #expect(saved.first?.drafterLicenseEvidence == terms)
    let nextRevision = String(repeating: "b", count: 40)
    var nextBodies = bodies; nextBodies["draft/model.safetensors"] = "updated draft fixture"
    for (path, text) in nextBodies { server.file("/owner/component/resolve/\(nextRevision)/\(path)", Data(text.utf8)) }
    var nextRaw = raw
    let allNext = nextBodies.map { file($0.key, $0.value) }
    let encoder = JSONEncoder()
    var nextObject = try #require(JSONSerialization.jsonObject(with: encoder.encode(nextRaw)) as? [String: Any])
    nextObject["revision"] = nextRevision
    nextObject["drafter"] = try JSONSerialization.jsonObject(with: encoder.encode(try #require(HubCatalog.mlxCompanionDrafter(allNext))))
    nextRaw = try JSONDecoder().decode(HubModelDetails.self, from: JSONSerialization.data(withJSONObject: nextObject))
    let next = try await HubCompanionLicense.enrich(nextRaw, client: client)
    #expect(next.drafter?.licenseEvidence?.acceptanceKey == terms.acceptanceKey)
    let folder = URL(fileURLWithPath: result.destinationPath)
    let oldLink = try FileManager.default.destinationOfSymbolicLink(atPath: folder.path)
    let upgraded = try await manager.start(details: next, variant: nil, acceptLicense: nil, catalog: [], upgradeOf: folder.lastPathComponent)
    var upgradeResult = upgraded
    for _ in 0..<100 {
      upgradeResult = try #require(try await manager.list().first { $0.id == upgraded.id })
      if ["completed", "failed"].contains(upgradeResult.phase) { break }
      try await Task.sleep(for: .milliseconds(50))
    }
    await manager.shutdown()
    #expect(upgradeResult.phase == "completed", "\(upgradeResult.error ?? "no error")")
    #expect(try FileManager.default.destinationOfSymbolicLink(atPath: folder.path) != oldLink)
    #expect(try String(contentsOf: folder.appendingPathComponent("draft/model.safetensors"), encoding: .utf8) == "updated draft fixture")
    _ = try ModelUpgrade.rollback(folder: folder, models: models)
    #expect(try FileManager.default.destinationOfSymbolicLink(atPath: folder.path) == oldLink)
    #expect(try String(contentsOf: folder.appendingPathComponent("draft/model.safetensors"), encoding: .utf8) == "draft fixture")
    let current = try #require(HubModelFiles.json(folder.appendingPathComponent(".orvlet-model.json")))
    #expect(current["revision"] as? String == revision)
    #expect((current["drafter"] as? [String: Any])?["licenseAcceptance"] as? String == terms.acceptanceKey)
    let changedRevision = String(repeating: "c", count: 40)
    var changedBodies = nextBodies; changedBodies["draft/README.md"] = "---\nlicense: other\nlicense_name: changed-restricted\n---\nChanged companion terms"
    for (path, text) in changedBodies { server.file("/owner/component/resolve/\(changedRevision)/\(path)", Data(text.utf8)) }
    nextObject["revision"] = changedRevision
    nextObject["drafter"] = try JSONSerialization.jsonObject(with: encoder.encode(try #require(HubCatalog.mlxCompanionDrafter(changedBodies.map { file($0.key, $0.value) }))))
    let changedRaw = try JSONDecoder().decode(HubModelDetails.self, from: JSONSerialization.data(withJSONObject: nextObject))
    let changed = try await HubCompanionLicense.enrich(changedRaw, client: client)
    #expect(changed.drafter?.licenseEvidence?.acceptanceKey != terms.acceptanceKey)
    #expect(changed.drafter?.licenseEvidence?.license.requiresAcceptance == true)
    await #expect(throws: CoreFailure.self) {
      try await manager.start(details: changed, variant: nil, acceptLicense: nil, catalog: [], upgradeOf: folder.lastPathComponent)
    }
    #expect(try FileManager.default.destinationOfSymbolicLink(atPath: folder.path) == oldLink)
    await manager.shutdown()

    // Restore a paused persisted fixture, then check mismatched and legacy receipts before any transfer.
    var paused = try #require(JSONSerialization.jsonObject(with: encoder.encode(download)) as? [String: Any])
    paused["phase"] = "paused"
    let staging = URL(fileURLWithPath: download.stagingPath)
    try FileManager.default.createDirectory(at: staging, withIntermediateDirectories: true)
    let sentinel = staging.appendingPathComponent("preserved-partial")
    try Data("retain partial bytes".utf8).write(to: sentinel)
    let networkBefore = server.requestTargets().count
    for legacy in [false, true] {
      if legacy { paused.removeValue(forKey: "drafterLicenseEvidence"); paused.removeValue(forKey: "drafterLicenseAcceptance") }
      else {
        var receipt = try #require(paused["drafterLicenseEvidence"] as? [String: Any])
        receipt["revision"] = changedRevision; paused["drafterLicenseEvidence"] = receipt
      }
      try JSONSerialization.data(withJSONObject: [paused]).write(to: state.appendingPathComponent("downloads.json"), options: .atomic)
      await #expect(throws: CoreFailure.self) { try await manager.resume(download.id) }
      await manager.shutdown()
      #expect(try String(contentsOf: sentinel, encoding: .utf8) == "retain partial bytes")
      #expect(server.requestTargets().count == networkBefore)
    }


  }

  @Test func componentOnlyChangesMustChangeNewTransactionAddressWithoutRewritingLegacyAddresses() throws {
    let folder = FileManager.default.temporaryDirectory.appendingPathComponent("companion-digest-\(UUID().uuidString)")
    try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: folder) }
    func digest(component: String, versioned: Bool) throws -> String? {
      var record: [String: Any] = ["files": [["path": "model.safetensors", "sha256": String(repeating: "a", count: 64)]],
        "drafter": ["kind": "dflash2", "files": [["path": "draft/model.safetensors", "sha256": component]],
          "licenseEvidence": ["acceptanceKey": String(repeating: "c", count: 64)]]]
      if versioned { record["componentTransactionVersion"] = 1 }
      try JSONSerialization.data(withJSONObject: record).write(to: folder.appendingPathComponent(".orvlet-model.json"))
      return try ModelRevisionStore.manifestDigest(folder, allowGitOids: true)
    }
    let first = try digest(component: String(repeating: "b", count: 64), versioned: true)
    #expect(first != (try digest(component: String(repeating: "d", count: 64), versioned: true)))
    let legacy = try digest(component: String(repeating: "b", count: 64), versioned: false)
    #expect(legacy == (try digest(component: String(repeating: "d", count: 64), versioned: false)))
    try Data("immutable Flint fixture".utf8).write(to: folder.appendingPathComponent("flint-int4.json"))
    let flintComponent = try digest(component: String(repeating: "b", count: 64), versioned: true)
    #expect(flintComponent != (try digest(component: String(repeating: "d", count: 64), versioned: true)))
    for invalid: Any in [2, true] {
      _ = try digest(component: String(repeating: "b", count: 64), versioned: true)
      let url = folder.appendingPathComponent(".orvlet-model.json")
      var record = try #require(HubModelFiles.json(url)); record["componentTransactionVersion"] = invalid
      try JSONSerialization.data(withJSONObject: record).write(to: url)
      #expect(throws: CoreFailure.self) { try ModelRevisionStore.manifestDigest(folder, allowGitOids: true) }
    }
    #expect(throws: CoreFailure.self) { try digest(component: "malformed", versioned: true) }

  }


  @Test func pinnedConfigurationDeclaresFamilyWithoutPromotingUnknownGraphs() async throws {
    for (config, expected) in [
      (["architectures": ["Qwen3DSparkModel"]] as [String: Any], "dspark"),
      (["speculators_model_type": "eagle3"] as [String: Any], "eagle3"),
      (["architectures": ["DFlashDraftModel"]] as [String: Any], "unclassified"),
      (["architectures": ["DFlash2DraftModel"], "dflash_config": false] as [String: Any], "unclassified")
    ] {
      var (raw, bodies) = fixture(card: nil)
      bodies["draft/config.json"] = String(decoding: try JSONSerialization.data(withJSONObject: config), as: UTF8.self)
      raw.drafter = HubCatalog.mlxCompanionDrafter(bodies.map { file($0.key, $0.value) })
      let server = try server(bodies); defer { server.stop() }
      let client = HubClient(base: server.base); defer { client.invalidate() }
      #expect(try await HubCompanionLicense.enrich(raw, client: client).drafter?.kind == expected)
    }
  }

}
