// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import CryptoKit
import Foundation
import Testing
@testable import OrvletEngine

private func hex(_ bytes: some Sequence<UInt8>) -> String { bytes.map { String(format: "%02x", $0) }.joined() }
private func sha256(_ data: Data) -> String { hex(SHA256.hash(data: data)) }
private func gitOid(_ data: Data) -> String {
  var hasher = Insecure.SHA1()
  hasher.update(data: Data("blob \(data.count)\0".utf8))
  hasher.update(data: data)
  return hex(hasher.finalize())
}

private func temporaryDirectory() throws -> URL {
  let url = FileManager.default.temporaryDirectory.appendingPathComponent("orvlet-hub-tests-\(UUID().uuidString)", isDirectory: true)
  try FileManager.default.createDirectory(at: url, withIntermediateDirectories: true)
  return url
}

/// A repository served by the fake Hub: `owner/tiny-mlx` at a fixed commit.
private struct FixtureRepository {
  static let repository = "owner/tiny-mlx"
  static let revision = String(repeating: "a", count: 40)
  let config = Data(#"{"model_type":"qwen3","num_hidden_layers":2,"num_attention_heads":4,"num_key_value_heads":2,"hidden_size":64,"max_position_embeddings":4096}"#.utf8)
  let tokenizer = Data(#"{"model":{"type":"BPE"}}"#.utf8)
  let weights: Data = {
    var generator = SystemRandomNumberGenerator()
    return Data((0..<(3 << 20)).map { _ in UInt8.random(in: 0...255, using: &generator) })
  }()
  let readme = Data("---\nlicense: llama3.1\nlicense_link: https://example.com/license\n---\n# Tiny\nA test model.\n".utf8)
  /// A DFlash 2 companion package in the repository's `draft/` folder.
  let draftConfig = Data(#"{"model_type":"qwen3","architectures":["DFlash2DraftModel"],"dflash_config":{"block_size":8,"conv_kernel_size":3,"conv_group_size":64,"mask_token_id":1,"selector_rank":8,"selector_top_k":4,"target_layer_ids":[1]}}"#.utf8)
  let draftWeights: Data = {
    var generator = SystemRandomNumberGenerator()
    return Data((0..<(512 << 10)).map { _ in UInt8.random(in: 0...255, using: &generator) })
  }()

  func listing(license: String? = nil, gated: Any = false, corruptSha: Bool = false, draft: Bool = false,
    corruptDraftSha: Bool = false) -> [String: Any] {
    var card: [String: Any] = [:]
    if let license { card["license"] = license }
    var siblings: [[String: Any]] = [
      ["rfilename": ".gitattributes", "size": 10, "blobId": String(repeating: "b", count: 40)],
      ["rfilename": "config.json", "size": config.count, "blobId": gitOid(config)],
      ["rfilename": "tokenizer.json", "size": tokenizer.count, "blobId": gitOid(tokenizer)],
      ["rfilename": "model.safetensors", "size": weights.count, "blobId": String(repeating: "c", count: 40),
        "lfs": ["sha256": corruptSha ? String(repeating: "0", count: 64) : sha256(weights), "size": weights.count]],
      ["rfilename": "README.md", "size": readme.count, "blobId": gitOid(readme)],
      ["rfilename": "pytorch_model.bin", "size": 5, "blobId": String(repeating: "d", count: 40)],
    ]
    if draft {
      siblings.append(["rfilename": "draft/config.json", "size": draftConfig.count, "blobId": gitOid(draftConfig)])
      siblings.append(["rfilename": "draft/model.safetensors", "size": draftWeights.count, "blobId": String(repeating: "e", count: 40),
        "lfs": ["sha256": corruptDraftSha ? String(repeating: "0", count: 64) : sha256(draftWeights), "size": draftWeights.count]])
    }
    return [
      "id": Self.repository, "sha": Self.revision, "gated": gated, "cardData": card, "pipeline_tag": "text-generation",
      "siblings": siblings,
    ]
  }

  func serve(on server: FakeHubServer, license: String? = "apache-2.0", corruptSha: Bool = false, draft: Bool = false,
    corruptDraftSha: Bool = false) {
    server.json("/api/models/owner/tiny-mlx", listing(license: license, corruptSha: corruptSha, draft: draft, corruptDraftSha: corruptDraftSha))
    let prefix = "/owner/tiny-mlx/resolve/\(Self.revision)/"
    server.file(prefix + "config.json", config)
    server.file(prefix + "tokenizer.json", tokenizer)
    server.file(prefix + "model.safetensors", weights)
    server.file(prefix + "README.md", readme)
    if draft {
      server.file(prefix + "draft/config.json", draftConfig)
      server.file(prefix + "draft/model.safetensors", draftWeights)
    }
  }
  static var weightsPath: String { "/owner/tiny-mlx/resolve/\(revision)/model.safetensors" }
}

private final class Fixture: @unchecked Sendable {
  let server = FakeHubServer()
  let root: URL
  let models: URL
  let state: URL
  let home: URL
  let repository = FixtureRepository()
  var free: Int64? = 1 << 40

  init() throws {
    root = try temporaryDirectory()
    models = root.appendingPathComponent("models", isDirectory: true)
    state = root.appendingPathComponent("engine", isDirectory: true)
    home = root.appendingPathComponent("home", isDirectory: true)
    try FileManager.default.createDirectory(at: models, withIntermediateDirectories: true)
    try FileManager.default.createDirectory(at: home, withIntermediateDirectories: true)
    try server.start()
  }

  func manager() -> (HubClient, ModelDownloadManager) {
    let client = HubClient(base: server.base)
    let manager = ModelDownloadManager(client: client, stateDirectory: state, modelsDirectory: models, home: home,
      freeSpace: { [weak self] _ in self?.free })
    return (client, manager)
  }

  func details(_ client: HubClient) async throws -> HubModelDetails {
    let object = try await client.json(client.url(["api", "models", "owner", "tiny-mlx"], query: [URLQueryItem(name: "blobs", value: "true")]))
    return try HubCatalog.parseDetails(object, repository: FixtureRepository.repository, format: "mlx")
  }

  deinit {
    server.stop()
    try? FileManager.default.removeItem(at: root)
  }
}

private func waitFor(_ manager: ModelDownloadManager, id: String, timeout: TimeInterval = 20,
  _ predicate: (ModelDownload) -> Bool) async throws -> ModelDownload {
  let deadline = Date().addingTimeInterval(timeout)
  while Date() < deadline {
    if let download = try await manager.list().first(where: { $0.id == id }), predicate(download) { return download }
    try await Task.sleep(for: .milliseconds(20))
  }
  let last = try await manager.list().first(where: { $0.id == id })
  Issue.record("Timed out; last phase \(last?.phase ?? "none"), error \(last?.error ?? "none")")
  throw CancellationError()
}

@Suite struct HubCatalogTests {
  @Test func searchQueryPinsFormatAndRefusesUnsafeInput() throws {
    let items = try HubCatalog.searchQuery(query: " qwen ", format: "gguf", author: "unsloth", task: "text-generation", sort: "likes")
    let pairs = items.map { "\($0.name)=\($0.value ?? "")" }
    #expect(pairs.contains("filter=gguf"))
    #expect(pairs.contains("search=qwen"))
    #expect(pairs.contains("author=unsloth"))
    #expect(pairs.contains("pipeline_tag=text-generation"))
    #expect(pairs.contains("sort=likes"))
    #expect(pairs.contains("limit=40"))
    #expect(throws: CoreFailure.self) { try HubCatalog.searchQuery(query: "x", format: "onnx", author: nil, task: nil, sort: nil) }
    #expect(throws: CoreFailure.self) { try HubCatalog.searchQuery(query: "x", format: "mlx", author: "a/b", task: nil, sort: nil) }
    // An unknown sort falls back to downloads.
    let fallback = try HubCatalog.searchQuery(query: "", format: "mlx", author: nil, task: nil, sort: "random")
    #expect(fallback.contains { $0.name == "sort" && $0.value == "downloads" })
    #expect(!fallback.contains { $0.name == "search" })
  }

  @Test func parsesSearchResults() throws {
    let listing: [[String: Any]] = [
      ["id": "mlx-community/Qwen3-0.6B-4bit", "downloads": 18035, "likes": 14, "gated": false,
        "cardData": ["license": "apache-2.0"], "pipeline_tag": "text-generation",
        "safetensors": ["parameters": ["U32": 100, "BF16": 10], "total": 110],
        "tags": ["mlx", "4-bit", "license:apache-2.0", "base_model:Qwen/Qwen3-0.6B"]],
      ["id": "meta-llama/Llama-3.2-1B", "gated": "manual", "tags": ["license:llama3.2"]],
      ["id": "not a repo"],
    ]
    let results = try HubCatalog.parseSearch(listing, format: "mlx")
    #expect(results.count == 2)
    // Packed U32 parameters with a 4-bit tag: bits per parameter plus group scales, not U32 width.
    #expect(results[0].weightBytes == Int64((110.0 * (0.5 + 4.0 / 64)).rounded()))
    #expect(HubCatalog.listingWeightBytes(["parameters": ["BF16": 10], "total": 10], id: "o/m", tags: []) == Int64(20))
    #expect(HubCatalog.listingWeightBytes(["parameters": ["U32": 10], "total": 10], id: "o/m", tags: []) == nil)
    #expect(HubCatalog.quantizationBits(id: "o/Model-8bit", tags: []) == 8)
    #expect(results[0].quantization == "4-bit")
    #expect(results[0].license.category == "permissive")
    #expect(!results[0].tags.contains { $0.hasPrefix("license:") || $0.hasPrefix("base_model:") })
    #expect(results[1].gated == "manual")
    #expect(results[1].license.id == "llama3.2")
    #expect(results[1].license.requiresAcceptance)
    #expect(throws: CoreFailure.self) { try HubCatalog.parseSearch(["id": "x"], format: "mlx") }
  }

  @Test func classifiesLicenses() {
    #expect(HubLicense.classify(id: "Apache-2.0").category == "permissive")
    #expect(!HubLicense.classify(id: "mit").requiresAcceptance)
    #expect(HubLicense.classify(id: "gpl-3.0").category == "copyleft")
    #expect(!HubLicense.classify(id: "gpl-3.0").requiresAcceptance)
    #expect(HubLicense.classify(id: "cc-by-nc-4.0").category == "non-commercial")
    #expect(HubLicense.classify(id: "other", name: "qwen-research").category == "non-commercial")
    #expect(HubLicense.classify(id: "llama3.1").category == "restrictive")
    #expect(HubLicense.classify(id: "gemma").requiresAcceptance)
    #expect(HubLicense.classify(id: "creativeml-openrail-m").requiresAcceptance)
    let none = HubLicense.classify(id: nil)
    #expect(none.category == "unknown" && none.requiresAcceptance && none.acceptanceKey == "none")
    #expect(HubLicense.classify(id: "mit", link: "http://insecure.example").link == nil)
    let card = HubLicense.fromModelCard("---\nlicense: 'cc-by-nc-sa-4.0'\ntags:\n  - license: mit\n---\n# Body")
    #expect(card?.id == "cc-by-nc-sa-4.0")
    #expect(HubLicense.fromModelCard("# No front matter") == nil)
    #expect(HubLicense.cardBody("---\nlicense: mit\n---\n# Title\nText") == "# Title\nText")
  }

  @Test func groupsGGUFVariantsAndLeavesProjectorsOut() {
    let sha = String(repeating: "e", count: 64)
    let files = [
      HubFile(path: "M-Q4_K_M.gguf", size: 100, sha256: sha, gitOid: nil),
      HubFile(path: "M-Q8_0-00001-of-00002.gguf", size: 200, sha256: sha, gitOid: nil),
      HubFile(path: "M-Q8_0-00002-of-00002.gguf", size: 50, sha256: sha, gitOid: nil),
      HubFile(path: "BF16/M-BF16-00001-of-00002.gguf", size: 400, sha256: sha, gitOid: nil),
      HubFile(path: "mmproj-M-F16.gguf", size: 10, sha256: sha, gitOid: nil),
      HubFile(path: "M-Q2_K.gguf", size: 20, sha256: nil, gitOid: nil),
    ]
    let variants = HubCatalog.ggufVariants(files)
    #expect(variants.map(\.name) == ["M-Q2_K", "M-Q4_K_M", "M-Q8_0", "BF16/M-BF16"])
    #expect(variants.first { $0.name == "M-Q8_0" }?.totalBytes == 250)
    #expect(variants.first { $0.name == "M-Q8_0" }?.unavailableReason == nil)
    #expect(variants.first { $0.name == "M-Q4_K_M" }?.quantization == "Q4_K_M")
    #expect(variants.first { $0.name == "M-Q2_K" }?.unavailableReason != nil)
    #expect(variants.first { $0.name == "BF16/M-BF16" }?.unavailableReason != nil)
  }

  @Test func detailsSelectOnlyRuntimeFilesAndRefuseGatedRepositories() throws {
    let fixture = FixtureRepository()
    let details = try HubCatalog.parseDetails(fixture.listing(license: "mit"), repository: FixtureRepository.repository, format: "mlx")
    #expect(details.files.map(\.path) == ["README.md", "config.json", "model.safetensors", "tokenizer.json"])
    #expect(details.unavailableReason == nil)
    #expect(details.totalBytes == Int64(fixture.config.count + fixture.tokenizer.count + fixture.weights.count + fixture.readme.count))
    let gated = try HubCatalog.parseDetails(fixture.listing(license: "mit", gated: "auto"), repository: FixtureRepository.repository, format: "mlx")
    #expect(gated.unavailableReason?.contains("gated") == true)
    #expect(throws: CoreFailure.self) {
      try HubCatalog.parseDetails(fixture.listing(), repository: "other/repo", format: "mlx")
    }
  }

  @Test func detailsListACompanionDrafterSeparatelyFromTheTarget() throws {
    let fixture = FixtureRepository()
    let details = try HubCatalog.parseDetails(fixture.listing(draft: true), repository: FixtureRepository.repository, format: "mlx")
    let drafter = try #require(details.drafter)
    #expect(drafter.kind == "unclassified", "file names alone do not identify the draft family")
    #expect(drafter.files.map(\.path) == ["draft/config.json", "draft/model.safetensors"])
    #expect(drafter.totalBytes == Int64(fixture.draftConfig.count + fixture.draftWeights.count))
    // The target's own size stays separate; the dialog adds the drafter for its combined size.
    #expect(details.totalBytes == Int64(fixture.config.count + fixture.tokenizer.count + fixture.weights.count + fixture.readme.count))
    // A repository without draft/config.json has no companion.
    #expect(try HubCatalog.parseDetails(fixture.listing(), repository: FixtureRepository.repository, format: "mlx").drafter == nil)
  }
}

@Suite(.serialized) struct ModelDownloadTests {
  @Test func legacyDownloadRecordsWithoutASourceResumeAsHuggingFace() throws {
    let bytes = Data(#"{"id":"legacy","repository":"owner/model","revision":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","format":"mlx","displayName":"owner/model","license":{"id":"mit","category":"permissive","requiresAcceptance":false,"summary":"ok"},"files":[],"totalBytes":0,"stagingPath":"/tmp/stage","destinationPath":"/tmp/model","phase":"paused","receivedBytes":0,"reusedBytes":0,"createdAt":1,"updatedAt":1}"#.utf8)
    let legacy = try JSONDecoder().decode(ModelDownload.self, from: bytes)
    #expect(legacy.source == nil)
    #expect(legacy.hubSource == .huggingface)

    let modelScopeFolder = ModelDownloadManager.folderName(repository: "owner/model", variant: nil, source: .modelscope)
    #expect(modelScopeFolder == "modelscope--owner--model")
  }

  @Test func wispMTPFilesAreVerifiedAndInstalledTogether() async throws {
    for corrupt in [false, true] {
      let fixture = try Fixture()
      fixture.repository.serve(on: fixture.server)
      var listing = fixture.repository.listing(license: "apache-2.0")
      var siblings = try #require(listing["siblings"] as? [[String: Any]])
      let required = ["mtp_config.json", "mtp.safetensors", "d2t.npy"]
      for name in required + ["scripts/load.py", "examples/README.md", "t2d.npy"] {
        let data = Data(name.utf8)
        siblings.append(["rfilename": name, "size": data.count, "blobId": gitOid(data),
          "lfs": ["oid": "sha256:" + (corrupt && name == "d2t.npy" ? String(repeating: "0", count: 64) : sha256(data))]])
        if name == "d2t.npy" { siblings[siblings.count - 1].removeValue(forKey: "blobId") }
        fixture.server.file("/owner/tiny-mlx/resolve/\(FixtureRepository.revision)/" + name, data)
      }
      listing["siblings"] = siblings
      let details = try HubCatalog.parseDetails(listing, repository: FixtureRepository.repository, format: "mlx")
      #expect(Set(details.files.map(\.path)) == Set(required + ["config.json", "tokenizer.json", "model.safetensors", "README.md"]))
      let (_, manager) = fixture.manager()
      let started = try await manager.start(details: details, variant: nil, acceptLicense: nil, catalog: [],
        requestedFiles: required + ["config.json", "tokenizer.json", "model.safetensors"])
      let done = try await waitFor(manager, id: started.id) { ["completed", "failed"].contains($0.phase) }
      let installed = fixture.models.appendingPathComponent("owner--tiny-mlx")
      #expect(done.phase == (corrupt ? "failed" : "completed"))
      if corrupt {
        #expect(!FileManager.default.fileExists(atPath: installed.path))
      } else {
        #expect(!FileManager.default.fileExists(atPath: installed.appendingPathComponent("README.md").path))
        for name in required {
          #expect(try Data(contentsOf: installed.appendingPathComponent(name)) == Data(name.utf8))
        }
      }
      await manager.shutdown()
    }
  }

  @Test func downloadsVerifiesAndInstallsAfterAnInterruptedTransferResumesWithRange() async throws {
    let fixture = try Fixture()
    fixture.repository.serve(on: fixture.server)
    fixture.server.cutAfter[FixtureRepository.weightsPath] = 1 << 20
    let (client, manager) = fixture.manager()
    let details = try await fixture.details(client)
    let started = try await manager.start(details: details, variant: nil, acceptLicense: nil, catalog: [])
    let failed = try await waitFor(manager, id: started.id) { $0.phase == "failed" }
    #expect(failed.error != nil)
    let part = URL(fileURLWithPath: failed.stagingPath).appendingPathComponent("model.safetensors.part")
    // The server sent 1 MiB before cutting the connection; URLSession may drop bytes it had not yet
    // delivered when the connection is lost, so the part holds at most that much, and the resume
    // asks for exactly what is missing from it.
    let kept = ModelDownloadManager.size(part)
    #expect(kept <= 1 << 20)

    _ = try await manager.resume(started.id)
    let done = try await waitFor(manager, id: started.id) { $0.phase == "completed" }
    #expect(fixture.server.ranges(FixtureRepository.weightsPath) == [nil, kept > 0 ? "bytes=\(kept)-" : nil])
    #expect(done.installedModelId == "orvlet/owner--tiny-mlx")
    let installed = fixture.models.appendingPathComponent("owner--tiny-mlx")
    let weights = try Data(contentsOf: installed.appendingPathComponent("model.safetensors"))
    #expect(sha256(weights) == sha256(fixture.repository.weights))
    #expect(!FileManager.default.fileExists(atPath: installed.appendingPathComponent("pytorch_model.bin").path))
    let record = try #require(HubModelFiles.json(installed.appendingPathComponent(".orvlet-model.json")))
    #expect(record["revision"] as? String == FixtureRepository.revision)
    #expect(!FileManager.default.fileExists(atPath: fixture.models.appendingPathComponent(".orvlet-downloads").path))

    // The Library now has it, so a second download is refused as a duplicate.
    let entry = EngineCatalogEntry(id: "orvlet/owner--tiny-mlx", name: "owner--tiny-mlx", source: "orvlet", format: "mlx",
      path: installed.path, sizeBytes: 0, quantization: nil)
    await #expect(throws: CoreFailure.self) {
      _ = try await manager.start(details: details, variant: nil, acceptLicense: nil, catalog: [entry])
    }
    await manager.shutdown()
  }

  @Test func aServerThatIgnoresRangeRestartsTheFileFromZero() async throws {
    let fixture = try Fixture()
    fixture.repository.serve(on: fixture.server)
    fixture.server.cutAfter[FixtureRepository.weightsPath] = 512 * 1024
    let (client, manager) = fixture.manager()
    let started = try await manager.start(details: try await fixture.details(client), variant: nil, acceptLicense: nil, catalog: [])
    _ = try await waitFor(manager, id: started.id) { $0.phase == "failed" }
    fixture.server.ignoreRange = true
    _ = try await manager.resume(started.id)
    _ = try await waitFor(manager, id: started.id) { $0.phase == "completed" }
    let weights = try Data(contentsOf: fixture.models.appendingPathComponent("owner--tiny-mlx/model.safetensors"))
    #expect(weights == fixture.repository.weights)
    await manager.shutdown()
  }

  @Test func pauseKeepsThePartialFileAndResumeFinishesIt() async throws {
    let fixture = try Fixture()
    fixture.repository.serve(on: fixture.server)
    fixture.server.chunkDelay = 0.02
    let (client, manager) = fixture.manager()
    let started = try await manager.start(details: try await fixture.details(client), variant: nil, acceptLicense: nil, catalog: [])
    _ = try await waitFor(manager, id: started.id) { $0.currentFile == "model.safetensors" && $0.receivedBytes > 300_000 }
    _ = try await manager.pause(started.id)
    let paused = try await waitFor(manager, id: started.id) { $0.phase == "paused" }
    let part = URL(fileURLWithPath: paused.stagingPath).appendingPathComponent("model.safetensors.part")
    let kept = ModelDownloadManager.size(part)
    #expect(kept > 0 && kept < Int64(fixture.repository.weights.count))
    fixture.server.chunkDelay = 0
    _ = try await manager.resume(started.id)
    _ = try await waitFor(manager, id: started.id) { $0.phase == "completed" }
    #expect(fixture.server.ranges(FixtureRepository.weightsPath).last == "bytes=\(kept)-")
    await manager.shutdown()
  }

  /// Row 2829: cancelling a transfer in flight returns promptly (not after the slow body ends) and
  /// leaves neither partial files nor an installed folder behind.
  @Test func cancellingMidTransferStopsQuicklyAndRemovesPartialFiles() async throws {
    let fixture = try Fixture()
    fixture.repository.serve(on: fixture.server)
    fixture.server.chunkDelay = 0.5
    let (client, manager) = fixture.manager()
    let started = try await manager.start(details: try await fixture.details(client), variant: nil, acceptLicense: nil, catalog: [])
    let busy = try await waitFor(manager, id: started.id) { $0.currentFile == "model.safetensors" && $0.receivedBytes > 0 }
    let staging = URL(fileURLWithPath: busy.stagingPath)
    #expect(FileManager.default.fileExists(atPath: staging.path))
    let began = Date()
    let result = try await manager.cancel(started.id)
    let elapsed = Date().timeIntervalSince(began)
    #expect(elapsed < 2.0, "cancel took \(elapsed) s")
    #expect(result.phase == "cancelled")
    #expect(!FileManager.default.fileExists(atPath: staging.path))
    #expect(!FileManager.default.fileExists(atPath: fixture.models.appendingPathComponent("owner--tiny-mlx").path))
    await manager.shutdown()
  }

  /// Row 2464: a cancelled pull is listed, and Retry starts the same repository and files again from zero.
  @Test func aCancelledDownloadCanBeRetriedFromTheList() async throws {
    let fixture = try Fixture()
    fixture.repository.serve(on: fixture.server)
    fixture.server.chunkDelay = 0.05
    let (client, manager) = fixture.manager()
    let details = try await fixture.details(client)
    let started = try await manager.start(details: details, variant: nil, acceptLicense: nil, catalog: [])
    _ = try await waitFor(manager, id: started.id) { $0.currentFile == "model.safetensors" && $0.receivedBytes > 0 }
    let cancelled = try await manager.cancel(started.id)
    #expect(cancelled.phase == "cancelled")
    #expect(cancelled.repository == details.id)
    fixture.server.chunkDelay = 0
    let retried = try await manager.resume(started.id)
    #expect(retried.phase == "queued" || retried.phase == "downloading")
    let completed = try await waitFor(manager, id: started.id) { $0.phase == "completed" }
    #expect(completed.installedModelId != nil)
    let weights = try Data(contentsOf: fixture.models.appendingPathComponent("owner--tiny-mlx/model.safetensors"))
    #expect(weights == fixture.repository.weights)
    await manager.shutdown()
  }

  @Test func aChecksumMismatchFailsAndDiscardsTheFile() async throws {
    let fixture = try Fixture()
    fixture.repository.serve(on: fixture.server, corruptSha: true)
    let (client, manager) = fixture.manager()
    let started = try await manager.start(details: try await fixture.details(client), variant: nil, acceptLicense: nil, catalog: [])
    let failed = try await waitFor(manager, id: started.id) { $0.phase == "failed" }
    #expect(failed.error?.contains("SHA-256") == true)
    let staging = URL(fileURLWithPath: failed.stagingPath)
    #expect(!FileManager.default.fileExists(atPath: staging.appendingPathComponent("model.safetensors.part").path))
    #expect(!FileManager.default.fileExists(atPath: staging.appendingPathComponent("model.safetensors").path))
    #expect(!FileManager.default.fileExists(atPath: fixture.models.appendingPathComponent("owner--tiny-mlx").path))
    _ = try await manager.cancel(started.id)
    #expect(!FileManager.default.fileExists(atPath: staging.path))
    await manager.shutdown()
  }

  @Test func restrictiveLicensesNeedTheirIdentifierAccepted() async throws {
    let fixture = try Fixture()
    fixture.repository.serve(on: fixture.server, license: "llama3.1")
    let (client, manager) = fixture.manager()
    let details = try await fixture.details(client)
    #expect(details.license.requiresAcceptance)
    await #expect(throws: CoreFailure.self) {
      _ = try await manager.start(details: details, variant: nil, acceptLicense: nil, catalog: [])
    }
    await #expect(throws: CoreFailure.self) {
      _ = try await manager.start(details: details, variant: nil, acceptLicense: "apache-2.0", catalog: [])
    }
    let started = try await manager.start(details: details, variant: nil, acceptLicense: "llama3.1", catalog: [])
    _ = try await waitFor(manager, id: started.id) { $0.phase == "completed" }
    await manager.shutdown()
  }

  @Test func refusesWhenTheVolumeLacksSpace() async throws {
    let fixture = try Fixture()
    fixture.repository.serve(on: fixture.server)
    fixture.free = 10 << 20
    let (client, manager) = fixture.manager()
    let started = try await manager.start(details: try await fixture.details(client), variant: nil, acceptLicense: nil, catalog: [])
    let failed = try await waitFor(manager, id: started.id) { $0.phase == "failed" }
    #expect(failed.error?.contains("Not enough free space") == true)
    #expect(fixture.server.requestCount(FixtureRepository.weightsPath) == 0)
    await manager.shutdown()
  }

  @Test func unfinishedDownloadsComeBackPausedAfterARestart() async throws {
    let fixture = try Fixture()
    fixture.repository.serve(on: fixture.server)
    fixture.server.chunkDelay = 0.02
    let (client, first) = fixture.manager()
    let started = try await first.start(details: try await fixture.details(client), variant: nil, acceptLicense: nil, catalog: [])
    _ = try await waitFor(first, id: started.id) { $0.currentFile == "model.safetensors" && $0.receivedBytes > 200_000 }
    // A second engine cannot take the list while the first holds it.
    let (_, other) = fixture.manager()
    await #expect(throws: CoreFailure.self) { _ = try await other.list() }
    await first.shutdown()

    fixture.server.chunkDelay = 0
    let (_, second) = fixture.manager()
    let restored = try #require(try await second.list().first { $0.id == started.id })
    #expect(restored.phase == "paused")
    #expect(restored.note?.contains("Resume") == true)
    #expect(restored.receivedBytes > 0)
    _ = try await second.resume(started.id)
    _ = try await waitFor(second, id: started.id) { $0.phase == "completed" }
    await second.shutdown()
  }

  @Test func reusesAMatchingHuggingFaceCacheBlobByHardLink() async throws {
    let fixture = try Fixture()
    fixture.repository.serve(on: fixture.server)
    let blobs = fixture.home.appendingPathComponent(".cache/huggingface/hub/models--someone--copy/blobs", isDirectory: true)
    try FileManager.default.createDirectory(at: blobs, withIntermediateDirectories: true)
    let blob = blobs.appendingPathComponent(sha256(fixture.repository.weights))
    try fixture.repository.weights.write(to: blob)
    let (client, manager) = fixture.manager()
    let started = try await manager.start(details: try await fixture.details(client), variant: nil, acceptLicense: nil, catalog: [])
    let done = try await waitFor(manager, id: started.id) { $0.phase == "completed" }
    #expect(done.reusedBytes == Int64(fixture.repository.weights.count))
    #expect(fixture.server.requestCount(FixtureRepository.weightsPath) == 0)
    let installed = fixture.models.appendingPathComponent("owner--tiny-mlx/model.safetensors")
    let a = try FileManager.default.attributesOfItem(atPath: installed.path)[.systemFileNumber] as? NSNumber
    let b = try FileManager.default.attributesOfItem(atPath: blob.path)[.systemFileNumber] as? NSNumber
    #expect(a == b)
    // The cache's own file is unchanged.
    #expect(try Data(contentsOf: blob) == fixture.repository.weights)
    await manager.shutdown()
  }

  @Test func downloadsACompanionDrafterIntoTheModelFolderAndRecordsIt() async throws {
    let fixture = try Fixture()
    fixture.repository.serve(on: fixture.server, draft: true)
    let (client, manager) = fixture.manager()
    let details = try await fixture.details(client)
    let drafter = try #require(details.drafter)
    let started = try await manager.start(details: details, variant: nil, acceptLicense: nil, catalog: [])
    #expect(started.totalBytes == details.totalBytes + drafter.totalBytes)
    #expect(started.drafterBytes == drafter.totalBytes)
    let done = try await waitFor(manager, id: started.id) { $0.phase == "completed" }
    #expect(done.note == nil)
    let installed = fixture.models.appendingPathComponent("owner--tiny-mlx")
    #expect(try Data(contentsOf: installed.appendingPathComponent("draft/config.json")) == fixture.repository.draftConfig)
    #expect(try Data(contentsOf: installed.appendingPathComponent("draft/model.safetensors")) == fixture.repository.draftWeights)
    #expect(try Data(contentsOf: installed.appendingPathComponent("model.safetensors")) == fixture.repository.weights)
    let record = try #require(HubModelFiles.json(installed.appendingPathComponent(".orvlet-model.json")))
    let recorded = try #require(record["drafter"] as? [String: Any])
    #expect(recorded["kind"] as? String == "dflash2")
    #expect((recorded["files"] as? [[String: Any]])?.count == 2)
    await manager.shutdown()
  }

  @Test func aCorruptCompanionDrafterLeavesThePlainModelInstalled() async throws {
    let fixture = try Fixture()
    fixture.repository.serve(on: fixture.server, draft: true, corruptDraftSha: true)
    let (client, manager) = fixture.manager()
    let details = try await fixture.details(client)
    let started = try await manager.start(details: details, variant: nil, acceptLicense: nil, catalog: [])
    let done = try await waitFor(manager, id: started.id) { $0.phase == "completed" }
    #expect(done.note?.contains("drafter could not be verified") == true)
    let installed = fixture.models.appendingPathComponent("owner--tiny-mlx")
    #expect(try Data(contentsOf: installed.appendingPathComponent("model.safetensors")) == fixture.repository.weights)
    #expect(!FileManager.default.fileExists(atPath: installed.appendingPathComponent("draft").path))
    let record = try #require(HubModelFiles.json(installed.appendingPathComponent(".orvlet-model.json")))
    #expect(record["drafter"] == nil)
    // The plain model is still a complete library entry.
    #expect(HubModelFiles.complete(installed))
    await manager.shutdown()
  }

  @Test func findsModelsAlreadyInOtherCaches() {
    let sha = String(repeating: "f", count: 64)
    let variant = HubGGUFVariant(name: "M-Q4_K_M", quantization: "Q4_K_M",
      files: [HubFile(path: "M-Q4_K_M.gguf", size: 1, sha256: sha, gitOid: nil)], totalBytes: 1, unavailableReason: nil)
    var hf = EngineCatalogEntry(id: "org/Model-MLX", name: "org/Model-MLX", source: "huggingface", format: "mlx",
      path: "/x", sizeBytes: 1, quantization: nil)
    hf.repository = "org/Model-MLX"
    let lmstudio = EngineCatalogEntry(id: "lmstudio/org/Model-GGUF/M-Q4_K_M.gguf", name: "M-Q4_K_M", source: "lmstudio",
      format: "gguf", path: "/y/M-Q4_K_M.gguf", sizeBytes: 1, quantization: nil)
    #expect(ModelDownloadManager.alreadyOnThisMac(repository: "org/Model-MLX", format: "mlx", variant: nil, catalog: [hf]) == "Hugging Face cache")
    #expect(ModelDownloadManager.alreadyOnThisMac(repository: "org/Model-GGUF", format: "gguf", variant: variant, catalog: [lmstudio]) == "LM Studio")
    #expect(ModelDownloadManager.alreadyOnThisMac(repository: "org/Other", format: "mlx", variant: nil, catalog: [hf, lmstudio]) == nil)
    #expect(ModelDownloadManager.folderName(repository: "org/Model-GGUF", variant: "BF16/M BF16") == "org--Model-GGUF--M_BF16")
    #expect(ModelDownloadManager.folderName(repository: "org/Model-GGUF", variant: "Q4_K_M", source: .modelscope) == "modelscope--org--Model-GGUF--Q4_K_M")
  }
}

@Suite struct ModelDeleteTests {
  @Test func deletesOnlyFromOrvletsOwnFolder() throws {
    let root = try temporaryDirectory()
    defer { try? FileManager.default.removeItem(at: root) }
    let models = root.appendingPathComponent("models", isDirectory: true)
    let outside = root.appendingPathComponent("elsewhere", isDirectory: true)
    let folder = models.appendingPathComponent("owner--tiny-mlx", isDirectory: true)
    try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
    try FileManager.default.createDirectory(at: outside, withIntermediateDirectories: true)
    try Data("x".utf8).write(to: folder.appendingPathComponent("model.safetensors"))
    try Data("y".utf8).write(to: outside.appendingPathComponent("model.safetensors"))

    func entry(_ id: String, source: String, path: URL, format: String = "mlx") -> EngineCatalogEntry {
      var entry = EngineCatalogEntry(id: id, name: id, source: source, format: format, path: path.path, sizeBytes: 1, quantization: nil)
      entry.deletable = source == "orvlet"
      return entry
    }
    // Another app's cache is never deleted, even if it claims to be deletable.
    var foreign = entry("lmstudio/a/b", source: "lmstudio", path: outside)
    foreign.deletable = true
    #expect(throws: CoreFailure.self) { try ModelLibraryInfo.delete(foreign, modelsDirectory: models) }
    // An Orvlet entry whose path is outside the models folder is refused.
    #expect(throws: CoreFailure.self) {
      try ModelLibraryInfo.delete(entry("orvlet/evil", source: "orvlet", path: outside), modelsDirectory: models)
    }
    // A top-level link that points elsewhere is refused and left alone.
    let link = models.appendingPathComponent("linked")
    try FileManager.default.createSymbolicLink(at: link, withDestinationURL: outside)
    #expect(throws: CoreFailure.self) {
      try ModelLibraryInfo.delete(entry("orvlet/linked", source: "orvlet", path: link), modelsDirectory: models)
    }
    #expect(FileManager.default.fileExists(atPath: outside.appendingPathComponent("model.safetensors").path))
    // Orvlet's own folder is deleted.
    _ = try ModelLibraryInfo.delete(entry("orvlet/owner--tiny-mlx", source: "orvlet", path: folder), modelsDirectory: models)
    #expect(!FileManager.default.fileExists(atPath: folder.path))
    #expect(FileManager.default.fileExists(atPath: outside.appendingPathComponent("model.safetensors").path))
    // A GGUF file inside a variant folder deletes the whole folder.
    let variant = models.appendingPathComponent("o--r--Q4", isDirectory: true)
    try FileManager.default.createDirectory(at: variant, withIntermediateDirectories: true)
    let file = variant.appendingPathComponent("m.gguf")
    try Data("GGUF".utf8).write(to: file)
    _ = try ModelLibraryInfo.delete(entry("orvlet/o--r--Q4/m.gguf", source: "orvlet", path: file, format: "gguf"), modelsDirectory: models)
    #expect(!FileManager.default.fileExists(atPath: variant.path))
  }

  @Test func readsLicenseAndCapabilitiesFromLocalFiles() throws {
    let root = try temporaryDirectory()
    defer { try? FileManager.default.removeItem(at: root) }
    let folder = root.appendingPathComponent("model", isDirectory: true)
    try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
    try Data("---\nlicense: gemma\n---\n# Card".utf8).write(to: folder.appendingPathComponent("README.md"))
    try Data(#"{"chat_template":"{% if tools %}<think>{% endif %}"}"#.utf8).write(to: folder.appendingPathComponent("tokenizer_config.json"))
    try Data(#"{"num_hidden_layers":28,"num_attention_heads":16,"num_key_value_heads":8,"head_dim":128}"#.utf8)
      .write(to: folder.appendingPathComponent("config.json"))
    var entry = EngineCatalogEntry(id: "org/model", name: "org/model", source: "huggingface", format: "mlx",
      path: folder.path, sizeBytes: 1, quantization: nil)
    ModelLibraryInfo.enrich(&entry, ggufTemplate: nil)
    #expect(entry.license?.id == "gemma")
    #expect(entry.capabilities == ["text", "tools", "reasoning"])
    #expect(entry.layers == 28 && entry.kvHeads == 8 && entry.headSize == 128)
    #expect(entry.deletable == false)
    #expect(entry.repository == "org/model")

    // Mounted library folders preserve their pre-populated repository identity across enrich().
    var libraryEntry = EngineCatalogEntry(id: "library/550e8400-e29b-41d4-a716-446655440000/editor",
      name: "Nonian-1.0/editor", source: "library", format: "mlx", path: folder.path, sizeBytes: 1, quantization: nil)
    libraryEntry.repository = "Nonian-1.0/editor"
    ModelLibraryInfo.enrich(&libraryEntry, ggufTemplate: nil)
    #expect(libraryEntry.repository == "Nonian-1.0/editor")
  }
}

extension ModelDownloadTests {
  @Test func signedDownloadsVerifyBeforeAtomicInstallAndPreserveFailures() async throws {
    for tampered in [false, true] {
      let fixture = try Fixture()
      fixture.repository.serve(on: fixture.server)
      let bundle = fixture.root.appendingPathComponent("signed-source")
      try FileManager.default.createDirectory(at: bundle, withIntermediateDirectories: true)
      for (name, data) in [("config.json", fixture.repository.config), ("tokenizer.json", fixture.repository.tokenizer), ("model.safetensors", fixture.repository.weights), ("README.md", fixture.repository.readme)] {
        try data.write(to: bundle.appendingPathComponent(name))
      }
      try ModelSignatureTests().sign(bundle)
      var envelope = try Data(contentsOf: bundle.appendingPathComponent(ModelArtifactSignature.filename))
      if tampered {
        var object = try #require(JSONSerialization.jsonObject(with: envelope) as? [String: Any])
        object["signature"] = Data(repeating: 0, count: 64).base64EncodedString()
        envelope = try ModelArtifactSignature.canonical(object)
      }
      var listing = fixture.repository.listing(license: "apache-2.0")
      var siblings = try #require(listing["siblings"] as? [[String: Any]])
      siblings.append(["rfilename": ModelArtifactSignature.filename, "size": envelope.count, "blobId": gitOid(envelope)])
      listing["siblings"] = siblings
      fixture.server.json("/api/models/owner/tiny-mlx", listing)
      fixture.server.file("/owner/tiny-mlx/resolve/\(FixtureRepository.revision)/" + ModelArtifactSignature.filename, envelope)
      let (client, manager) = fixture.manager()
      let started = try await manager.start(details: try await fixture.details(client), variant: nil, acceptLicense: nil, catalog: [])
      let done = try await waitFor(manager, id: started.id) { ["completed", "failed"].contains($0.phase) }
      #expect(done.phase == (tampered ? "failed" : "completed"))
      if tampered {
        #expect(done.error?.contains("signature") == true)
        #expect(FileManager.default.fileExists(atPath: done.stagingPath))
        #expect(!FileManager.default.fileExists(atPath: done.destinationPath))
      } else {
        let installed = URL(fileURLWithPath: done.destinationPath)
        #expect(try await ModelArtifactSignature.verify(installed)?.files.count == 4)
        #expect(await ModelSignatureTrust(directory: fixture.state.path).inspect(model: "download", location: installed).status == "unknown")
      }
    }
  }
}

extension HubCatalogTests {
  @Test func ggufSignatureSidecarsAreRetainedWithTheSelectedRepository() throws {
    let path = "model-Q4_K_M.gguf"
    let details = try HubCatalog.parseDetails(["id": "owner/gguf", "sha": String(repeating: "a", count: 40), "siblings": [
      ["rfilename": path, "size": 10, "blobId": String(repeating: "b", count: 40), "lfs": ["sha256": String(repeating: "c", count: 64), "size": 10]],
      ["rfilename": path + ModelArtifactSignature.filename, "size": 100, "blobId": String(repeating: "d", count: 40)]
    ]], repository: "owner/gguf", format: "gguf")
    // Picker-era semantics (b0ac8b9fe, row 2457): variant .gguf files are listed alongside sidecars.
    #expect(details.files.map(\.path) == [path, path + ModelArtifactSignature.filename])
  }
}

/// Row 2464: a configured Hugging Face mirror serves file bytes only; listings and hashes stay with the hub, and every file is verified.
@Suite(.serialized) struct ModelDownloadMirrorRow2464Tests {
  private func mirrorManager(_ fixture: Fixture, mirror: URL) -> (HubClient, ModelDownloadManager) {
    let client = HubClient(base: fixture.server.base)
    let manager = ModelDownloadManager(client: client, fileMirrors: [.huggingface: HubClient(base: mirror)],
      stateDirectory: fixture.state, modelsDirectory: fixture.models, home: fixture.home, freeSpace: { _ in 1 << 40 })
    return (client, manager)
  }

  @Test func aMirrorServesTheBytesAndThePrimaryServesNoFile() async throws {
    let fixture = try Fixture()
    fixture.repository.serve(on: fixture.server)
    let mirror = FakeHubServer()
    try mirror.start()
    defer { mirror.stop() }
    fixture.repository.serve(on: mirror)
    let (client, manager) = mirrorManager(fixture, mirror: mirror.base)
    let started = try await manager.start(details: try await fixture.details(client), variant: nil, acceptLicense: nil, catalog: [])
    let done = try await waitFor(manager, id: started.id) { $0.phase == "completed" }
    #expect(done.note == nil)
    #expect(mirror.requestCount(FixtureRepository.weightsPath) == 1)
    #expect(fixture.server.requestCount(FixtureRepository.weightsPath) == 0)
    let weights = try Data(contentsOf: fixture.models.appendingPathComponent("owner--tiny-mlx/model.safetensors"))
    #expect(sha256(weights) == sha256(fixture.repository.weights))
  }

  @Test func aMirrorThatServesWrongBytesIsDroppedAndTheHubDeliversTheFile() async throws {
    let fixture = try Fixture()
    fixture.repository.serve(on: fixture.server)
    let mirror = FakeHubServer()
    try mirror.start()
    defer { mirror.stop() }
    fixture.repository.serve(on: mirror)
    var wrong = fixture.repository.weights
    wrong[wrong.startIndex] ^= 0xFF
    mirror.file(FixtureRepository.weightsPath, wrong)
    let (client, manager) = mirrorManager(fixture, mirror: mirror.base)
    let started = try await manager.start(details: try await fixture.details(client), variant: nil, acceptLicense: nil, catalog: [])
    let done = try await waitFor(manager, id: started.id) { $0.phase == "completed" }
    #expect(done.note?.contains("127.0.0.1") == true, "\(done.note ?? "no note")")
    #expect(fixture.server.requestCount(FixtureRepository.weightsPath) >= 1)
    let weights = try Data(contentsOf: fixture.models.appendingPathComponent("owner--tiny-mlx/model.safetensors"))
    #expect(sha256(weights) == sha256(fixture.repository.weights))
  }

  @Test func aMirrorThatIsDownFallsBackToTheHub() async throws {
    let fixture = try Fixture()
    fixture.repository.serve(on: fixture.server)
    let (client, manager) = mirrorManager(fixture, mirror: URL(string: "http://127.0.0.1:9")!)
    let started = try await manager.start(details: try await fixture.details(client), variant: nil, acceptLicense: nil, catalog: [])
    let done = try await waitFor(manager, id: started.id) { $0.phase == "completed" }
    #expect(done.note != nil)
    #expect(fixture.server.requestCount(FixtureRepository.weightsPath) >= 1)
  }

  @Test func mirrorAddressesMustBeSafe() {
    #expect(HubNetworkOptions.mirrorURL("https://hf-mirror.example.org")?.host == "hf-mirror.example.org")
    #expect(HubNetworkOptions.mirrorURL(" https://mirror.example.org/hf ")?.path == "/hf")
    #expect(HubNetworkOptions.mirrorURL("http://127.0.0.1:8080") != nil)
    for bad in [nil, "", "http://mirror.example.org", "ftp://mirror.example.org", "https://user:pass@mirror.example.org",
      "https://mirror.example.org?token=1", "https://mirror.example.org#x", "mirror.example.org", "https://"] {
      #expect(HubNetworkOptions.mirrorURL(bad) == nil, "\(bad ?? "nil")")
    }
  }

  /// The packaged entry supplies the revision, file list, sizes and digests; the pull never reads Hugging Face.
  @Test func aPackagedPinPullsThroughTheMirrorWithoutAskingTheHub() async throws {
    let fixture = try Fixture()
    let client = HubClient(base: fixture.server.base)
    let mirror = FakeHubServer()
    try mirror.start()
    defer { mirror.stop() }
    fixture.repository.serve(on: mirror)
    // The packaged shape is built from the Hub's recorded listing, the way PinnedModelCatalog.flint was.
    let listing = fixture.repository.listing(license: "apache-2.0")
    let recorded = try HubCatalog.parseDetails(listing, repository: FixtureRepository.repository, format: "mlx")
    let catalog = PinnedModelCatalog(entries: [PinnedModel(repository: FixtureRepository.repository,
      revision: FixtureRepository.revision, format: "mlx", licenseID: "apache-2.0", files: recorded.files)])
    let pinned = try await HubPinnedRevision.details(client: client, repository: FixtureRepository.repository,
      format: "mlx", card: false, revision: FixtureRepository.revision, catalog: catalog)
    #expect(pinned.revision == FixtureRepository.revision)
    #expect(pinned.files.allSatisfy { $0.sha256 != nil || $0.gitOid != nil })
    #expect(fixture.server.requestTargets().isEmpty, "a packaged pin must be answered without the Hub: \(fixture.server.requestTargets())")

    let manager = ModelDownloadManager(client: client, fileMirrors: [.huggingface: HubClient(base: mirror.base)],
      stateDirectory: fixture.state, modelsDirectory: fixture.models, home: fixture.home, freeSpace: { _ in 1 << 40 })
    let started = try await manager.start(details: pinned, variant: nil, acceptLicense: nil, catalog: [])
    let done = try await waitFor(manager, id: started.id) { $0.phase == "completed" }
    #expect(done.revision == FixtureRepository.revision)
    #expect(done.note == nil)
    #expect(mirror.requestCount(FixtureRepository.weightsPath) == 1)
    #expect(fixture.server.requestTargets().isEmpty, "the mirror served every file: \(fixture.server.requestTargets())")
    let weights = try Data(contentsOf: fixture.models.appendingPathComponent("owner--tiny-mlx/model.safetensors"))
    #expect(sha256(weights) == sha256(fixture.repository.weights))
  }

  /// A pin the packaged catalog does not carry still reads the Hub, as before.
  @Test func aPinOutsideThePackagedCatalogStillReadsTheHub() async throws {
    let fixture = try Fixture()
    fixture.repository.serve(on: fixture.server)
    fixture.server.json("/api/models/owner/tiny-mlx/revision/\(FixtureRepository.revision)",
      fixture.repository.listing(license: "apache-2.0"))
    let mirror = FakeHubServer()
    try mirror.start()
    defer { mirror.stop() }
    fixture.repository.serve(on: mirror)
    let client = HubClient(base: fixture.server.base)
    let catalog = PinnedModelCatalog(entries: [PinnedModelCatalog.flint])
    _ = try await HubPinnedRevision.details(client: client, repository: FixtureRepository.repository,
      format: "mlx", card: false, revision: FixtureRepository.revision, catalog: catalog)
    #expect(fixture.server.requestCount("/api/models/owner/tiny-mlx/revision/\(FixtureRepository.revision)") == 1)
  }
}

/// Row 2666: upgrade an installed model to a newer revision with a kept backup, and roll back.
@Suite(.serialized) struct ModelUpgradeRow2666Tests {
  static let folder = "owner--tiny-mlx"
  static let newRevision = String(repeating: "b", count: 40)

  private func serveNewRevision(_ fixture: Fixture, _ repository: FixtureRepository, corruptSha: Bool = false) {
    var listing = repository.listing(license: "apache-2.0", corruptSha: corruptSha)
    listing["sha"] = Self.newRevision
    fixture.server.json("/api/models/owner/tiny-mlx", listing)
    let prefix = "/owner/tiny-mlx/resolve/\(Self.newRevision)/"
    fixture.server.file(prefix + "config.json", repository.config)
    fixture.server.file(prefix + "tokenizer.json", repository.tokenizer)
    fixture.server.file(prefix + "model.safetensors", repository.weights)
    fixture.server.file(prefix + "README.md", repository.readme)
  }

  private func install(_ fixture: Fixture) async throws -> (HubClient, ModelDownloadManager) {
    fixture.repository.serve(on: fixture.server, license: "apache-2.0")
    let (client, manager) = fixture.manager()
    let started = try await manager.start(details: try await fixture.details(client), variant: nil, acceptLicense: nil, catalog: [])
    _ = try await waitFor(manager, id: started.id) { $0.phase == "completed" }
    return (client, manager)
  }

  private func weights(_ fixture: Fixture) throws -> String {
    sha256(try Data(contentsOf: fixture.models.appendingPathComponent(Self.folder).appendingPathComponent("model.safetensors")))
  }

  @Test func upgradeSwapsAfterVerificationKeepsTheBackupAndRollsBack() async throws {
    let fixture = try Fixture()
    let (client, manager) = try await install(fixture)
    let oldHash = sha256(fixture.repository.weights)
    #expect(try weights(fixture) == oldHash)

    let next = FixtureRepository()
    serveNewRevision(fixture, next)
    let details = try await fixture.details(client)
    #expect(details.revision == Self.newRevision)
    let started = try await manager.start(details: details, variant: nil, acceptLicense: nil, catalog: [], upgradeOf: Self.folder)
    // While it downloads the installed model is untouched.
    let done = try await waitFor(manager, id: started.id) { $0.phase == "completed" }
    #expect(done.note?.contains("kept as a backup") == true, "\(done.note ?? "no note")")
    #expect(try weights(fixture) == sha256(next.weights))
    #expect(ModelRevisionStore.revisions(models: fixture.models).count == 2)
    #expect((try? fixture.models.appendingPathComponent(Self.folder).resourceValues(forKeys: [.isSymbolicLinkKey]).isSymbolicLink) == true)
    let record = try #require(HubModelFiles.json(fixture.models.appendingPathComponent(Self.folder).appendingPathComponent(".orvlet-model.json")))
    #expect(record["revision"] as? String == Self.newRevision)

    try ModelUpgrade.rollback(folder: fixture.models.appendingPathComponent(Self.folder), models: fixture.models)
    #expect(try weights(fixture) == oldHash)
    try ModelUpgrade.rollback(folder: fixture.models.appendingPathComponent(Self.folder), models: fixture.models)
    #expect(try weights(fixture) == sha256(next.weights))
  }

  @Test func aFailedUpgradeLeavesTheInstalledModelAlone() async throws {
    let fixture = try Fixture()
    let (client, manager) = try await install(fixture)
    let oldHash = sha256(fixture.repository.weights)
    serveNewRevision(fixture, FixtureRepository(), corruptSha: true)
    let started = try await manager.start(details: try await fixture.details(client), variant: nil, acceptLicense: nil, catalog: [], upgradeOf: Self.folder)
    let failed = try await waitFor(manager, id: started.id) { $0.phase == "failed" }
    #expect(failed.error != nil)
    #expect(try weights(fixture) == oldHash)
    // The installed folder was adopted as the one revision; no second revision was added.
    #expect(ModelRevisionStore.revisions(models: fixture.models).count == 1)
  }

  @Test func upgradeIsRefusedForTheSameRevisionAnUnlinkedFolderAndNoBackup() async throws {
    let fixture = try Fixture()
    let (client, manager) = try await install(fixture)
    do {
      _ = try await manager.start(details: try await fixture.details(client), variant: nil, acceptLicense: nil, catalog: [], upgradeOf: Self.folder)
      Issue.record("the installed revision is not an upgrade")
    } catch let failure as CoreFailure { #expect(failure.code == "invalid_input") }
    do {
      try ModelUpgrade.rollback(folder: fixture.models.appendingPathComponent(Self.folder), models: fixture.models)
      Issue.record("nothing to roll back to")
    } catch let failure as CoreFailure { #expect(failure.code == "invalid_input") }
    let plain = fixture.models.appendingPathComponent("plain--model")
    try FileManager.default.createDirectory(at: plain, withIntermediateDirectories: true)
    do {
      _ = try ModelUpgrade.installedRevision(of: plain, repository: "owner/tiny-mlx", source: .huggingface, newRevision: Self.newRevision, models: fixture.models)
      Issue.record("a plain folder cannot be upgraded with a backup")
    } catch let failure as CoreFailure { #expect(failure.code == "invalid_input") }
  }
}

/// Row 2457: a GGUF vision model's projector (mmproj) is chosen beside its model, downloaded on request and kept out of the model list.
@Suite(.serialized) struct GGUFProjectorRow2457Tests {
  static let revision = String(repeating: "c", count: 40)

  @Test func theProjectorBesideTheVariantIsChosenAndOtherFoldersAreIgnored() {
    let sha = String(repeating: "e", count: 64)
    let files = [
      HubFile(path: "M-Q4_K_M.gguf", size: 100, sha256: sha, gitOid: nil),
      HubFile(path: "mmproj-M-BF16.gguf", size: 12, sha256: sha, gitOid: nil),
      HubFile(path: "mmproj-M-F16.gguf", size: 14, sha256: sha, gitOid: nil),
      HubFile(path: "mmproj-M-F32.gguf", size: 28, sha256: sha, gitOid: nil),
      HubFile(path: "other/M-Q8_0.gguf", size: 300, sha256: sha, gitOid: nil),
      HubFile(path: "elsewhere/mmproj-M-F16.gguf", size: 9, sha256: sha, gitOid: nil),
    ]
    let variants = HubCatalog.ggufVariants(files)
    #expect(variants.first { $0.name == "M-Q4_K_M" }?.projector?.path == "mmproj-M-F16.gguf")
    #expect(variants.first { $0.name == "other/M-Q8_0" }?.projector?.path == "elsewhere/mmproj-M-F16.gguf" ? false : true)
    #expect(variants.first { $0.name == "other/M-Q8_0" }?.projector == nil)
    #expect(variants.allSatisfy { !$0.name.lowercased().contains("mmproj") })
  }

  @Test func aProjectorIsNeverAModelInTheLibraryScan() {
    #expect(!GGUFArtifactSet.isPrimary(URL(fileURLWithPath: "/m/mmproj-M-F16.gguf")))
    #expect(GGUFArtifactSet.isPrimary(URL(fileURLWithPath: "/m/M-Q4_K_M.gguf")))
    #expect(!GGUFArtifactSet.isPrimary(URL(fileURLWithPath: "/m/M-00002-of-00003.gguf")))
  }

  private func serve(_ fixture: Fixture, withProjector: Bool = true) -> (model: Data, projector: Data) {
    var generator = SystemRandomNumberGenerator()
    let model = Data((0..<(1 << 20)).map { _ in UInt8.random(in: 0...255, using: &generator) })
    let projector = Data((0..<(200 << 10)).map { _ in UInt8.random(in: 0...255, using: &generator) })
    var siblings: [[String: Any]] = [
      ["rfilename": "m-Q4_K_M.gguf", "size": model.count, "blobId": String(repeating: "1", count: 40), "lfs": ["sha256": sha256(model), "size": model.count]],
    ]
    if withProjector {
      siblings.append(["rfilename": "mmproj-m-F16.gguf", "size": projector.count, "blobId": String(repeating: "2", count: 40),
        "lfs": ["sha256": sha256(projector), "size": projector.count]])
    }
    fixture.server.json("/api/models/owner/vision-gguf", ["id": "owner/vision-gguf", "sha": Self.revision, "gated": false,
      "cardData": ["license": "apache-2.0"], "siblings": siblings])
    fixture.server.file("/owner/vision-gguf/resolve/\(Self.revision)/m-Q4_K_M.gguf", model)
    fixture.server.file("/owner/vision-gguf/resolve/\(Self.revision)/mmproj-m-F16.gguf", projector)
    return (model, projector)
  }

  private func details(_ client: HubClient) async throws -> HubModelDetails {
    let object = try await client.json(client.url(["api", "models", "owner", "vision-gguf"], query: [URLQueryItem(name: "blobs", value: "true")]))
    return try HubCatalog.parseDetails(object, repository: "owner/vision-gguf", format: "gguf")
  }

  @Test func theProjectorDownloadsWithTheModelOnRequestAndIsRecorded() async throws {
    let fixture = try Fixture()
    let served = serve(fixture)
    let (client, manager) = fixture.manager()
    let started = try await manager.start(details: try await details(client), variant: "m-Q4_K_M", acceptLicense: nil, catalog: [], withProjector: true)
    let done = try await waitFor(manager, id: started.id) { $0.phase == "completed" }
    let folder = URL(fileURLWithPath: done.destinationPath)
    #expect(sha256(try Data(contentsOf: folder.appendingPathComponent("m-Q4_K_M.gguf"))) == sha256(served.model))
    #expect(sha256(try Data(contentsOf: folder.appendingPathComponent("mmproj-m-F16.gguf"))) == sha256(served.projector))
    let record = try #require(HubModelFiles.json(folder.appendingPathComponent(".orvlet-model.json")))
    #expect(record["projector"] as? String == "mmproj-m-F16.gguf")
    #expect(done.installedModelId?.hasSuffix("/m-Q4_K_M.gguf") == true, "\(done.installedModelId ?? "none")")
  }

  @Test func withoutTheFlagOnlyTheModelComesAndAMissingProjectorIsRefused() async throws {
    let fixture = try Fixture()
    _ = serve(fixture)
    let (client, manager) = fixture.manager()
    let started = try await manager.start(details: try await details(client), variant: "m-Q4_K_M", acceptLicense: nil, catalog: [])
    let done = try await waitFor(manager, id: started.id) { $0.phase == "completed" }
    #expect(!FileManager.default.fileExists(atPath: URL(fileURLWithPath: done.destinationPath).appendingPathComponent("mmproj-m-F16.gguf").path))

    let bare = try Fixture()
    _ = serve(bare, withProjector: false)
    let (bareClient, bareManager) = bare.manager()
    do {
      _ = try await bareManager.start(details: try await details(bareClient), variant: "m-Q4_K_M", acceptLicense: nil, catalog: [], withProjector: true)
      Issue.record("a repository without a projector cannot satisfy the request")
    } catch let failure as CoreFailure { #expect(failure.code == "unavailable") }
  }
}

@Suite(.serialized) struct ModelFinishedDownloadRow2760Tests {
  @Test func waitingDownloadAdoptsOnlyTheExactCompletedTransactionAndPreservesOtherAttempts() async throws {
    for changed in ["matching", "matchingCompanion", "revision", "source", "size", "linked", "missingRecord"] {
      let fixture = try Fixture()
      fixture.repository.serve(on: fixture.server, draft: changed == "matchingCompanion")
      let lock = try await NamedFileLock.acquire(name: "owner--tiny-mlx", in: NamedFileLock.directory(under: fixture.models))
      let (client, manager) = fixture.manager()
      let details = try await fixture.details(client)
      let started = try await manager.start(details: details, variant: nil, acceptLicense: nil, catalog: [])
      let destination = URL(fileURLWithPath: started.destinationPath)
      let staging = URL(fileURLWithPath: started.stagingPath)
      try FileManager.default.createDirectory(at: destination, withIntermediateDirectories: true)
      try FileManager.default.createDirectory(at: staging, withIntermediateDirectories: true)
      let sentinel = staging.appendingPathComponent("retain-attempt.txt")
      try Data("waiting attempt".utf8).write(to: sentinel)
      let bodies = ["config.json": fixture.repository.config, "tokenizer.json": fixture.repository.tokenizer,
        "model.safetensors": fixture.repository.weights, "README.md": fixture.repository.readme]
      for (path, body) in bodies { try body.write(to: destination.appendingPathComponent(path)) }
      if changed == "matchingCompanion" {
        try FileManager.default.createDirectory(at: destination.appendingPathComponent("draft"), withIntermediateDirectories: true)
        try fixture.repository.draftConfig.write(to: destination.appendingPathComponent("draft/config.json"))
        try fixture.repository.draftWeights.write(to: destination.appendingPathComponent("draft/model.safetensors"))
      }
      var record: [String: Any] = ["source": changed == "source" ? "modelscope" : "huggingface",
        "repository": details.id, "revision": changed == "revision" ? String(repeating: "b", count: 40) : details.revision,
        "format": "mlx", "variant": NSNull(), "files": try JSONSerialization.jsonObject(with: JSONEncoder().encode(started.files))]
      if changed == "matchingCompanion", let files = started.drafterFiles, let terms = started.drafterLicenseEvidence {
        record["drafter"] = ["kind": started.drafterKind ?? "unclassified", "files": try JSONSerialization.jsonObject(with: JSONEncoder().encode(files)), "licenseEvidence": try JSONSerialization.jsonObject(with: JSONEncoder().encode(terms))]
      }
      if changed == "missingRecord" { record = [:] }
      try JSONSerialization.data(withJSONObject: record).write(to: destination.appendingPathComponent(".orvlet-model.json"))
      if changed == "size" { try Data("short".utf8).write(to: destination.appendingPathComponent("model.safetensors")) }
      if changed == "linked" {
        let model = destination.appendingPathComponent("model.safetensors"), outside = fixture.root.appendingPathComponent("outside.safetensors")
        try FileManager.default.moveItem(at: model, to: outside)
        try FileManager.default.createSymbolicLink(at: model, withDestinationURL: outside)
      }
      lock.release()
      let done = try await waitFor(manager, id: started.id) { ["completed", "failed"].contains($0.phase) }
      if changed == "matching" || changed == "matchingCompanion" { #expect(done.phase == "completed"); #expect(!FileManager.default.fileExists(atPath: sentinel.path)) }
      else { #expect(done.phase == "failed"); #expect(FileManager.default.fileExists(atPath: sentinel.path)); #expect(done.error?.contains("transaction") == true) }
      #expect(fixture.server.requestCount(FixtureRepository.weightsPath) == 0)
      #expect(FileManager.default.fileExists(atPath: destination.path))
      await manager.shutdown()
    }
  }
}
