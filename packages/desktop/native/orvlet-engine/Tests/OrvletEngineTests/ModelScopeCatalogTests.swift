// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import CryptoKit
import Foundation
import Testing
@testable import OrvletEngine

@Suite struct ModelScopeCatalogTests {
  private let commit = String(repeating: "a", count: 40)
  private let digest = String(repeating: "b", count: 64)

  @Test func searchUsesTheDocumentedBoundedModelScopeParametersAndEnvelope() throws {
    let query = try ModelScopeCatalog.searchQuery(query: "Qwen 3", format: "mlx", author: "Qwen",
      task: "text-generation", sort: "lastModified")
    #expect(query.contains(URLQueryItem(name: "search", value: "Qwen 3")))
    #expect(query.contains(URLQueryItem(name: "owner", value: "Qwen")))
    #expect(query.contains(URLQueryItem(name: "filter.task", value: "text-generation")))
    #expect(query.contains(URLQueryItem(name: "page_size", value: "40")))
    #expect(query.contains(URLQueryItem(name: "filter.library", value: "mlx")))
    #expect(try ModelScopeCatalog.searchQuery(query: "", format: "gguf", author: nil, task: nil, sort: nil)
      .contains(URLQueryItem(name: "filter.library", value: "gguf")))

    // Live-shape items (2026-10-11 search "Qwen3-0.6B-4bit"): bitsandbytes and NVFP4 safetensors
    // repositories carry no `library:mlx` tag and must not be listed as MLX.
    let results = try ModelScopeCatalog.parseSearch([
      "success": true,
      "data": ["models": [[
        "id": "Qwen/Tiny", "downloads": 12, "likes": 4, "license": "Apache License 2.0",
        "tasks": ["text-generation"], "visibility": "public",
        "tags": ["license:apache-2.0", "library:mlx", "library:safetensors"],
      ], [
        "id": "unsloth/Qwen3-0.6B-unsloth-bnb-4bit", "license": "apache-2.0", "gated": false,
        "tags": ["license:apache-2.0", "library:transformer", "library:safetensors", "library:pytorch"],
      ], [
        "id": "Ex0bit/Qwen3.6-35B-A3B-PRISM-NVFP4", "license": "apache-2.0", "gated": false,
        "tags": ["library:safetensors", "library:pytorch", "custom_tag:nvfp4", "custom_tag:compressed-tensors"],
      ], [
        "id": "owner/untagged", "license": "apache-2.0", "gated": false,
      ]]],
    ], format: "mlx")
    #expect(results.map(\.id) == ["Qwen/Tiny"])
    #expect(try ModelScopeCatalog.parseSearch([
      "data": ["models": [["id": "Qwen/Tiny", "tags": ["library:mlx"]], ["id": "Qwen/Tiny-GGUF", "tags": ["library:gguf"]]]],
    ], format: "gguf").map(\.id) == ["Qwen/Tiny-GGUF"])
    #expect(results.count == 1)
    #expect(results[0].source == .modelscope)
    #expect(results[0].id == "Qwen/Tiny")
    #expect(results[0].license.id == "apache-2.0")
    #expect(results[0].gated == "false")
  }

  @Test func detailsAcceptOnlyAResolvedCommitSHA256AndLicenseMetadata() throws {
    let object: [String: Any] = [
      "success": true,
      "data": [
        "id": "Qwen/Tiny", "Revision": commit, "visibility": "public", "license": "Apache License 2.0",
        "tasks": ["text-generation"], "tags": ["library:mlx", "library:safetensors"],
      ],
    ]
    let fileList: [String: Any] = [
      "Code": 200,
      "Data": [
        ["Path": "config.json", "Size": 12, "Sha256": digest],
        ["Path": "tokenizer.json", "Size": 10, "Sha256": digest],
        ["Path": "model.safetensors", "Size": 20, "Sha256": digest],
      ],
    ]
    let files = try ModelScopeCatalog.parseFiles(fileList)
    let details = try ModelScopeCatalog.parseDetails(object, repository: "Qwen/Tiny", format: "mlx", filesObject: fileList)
    #expect(details.source == .modelscope)
    #expect(details.revision == commit)
    #expect(files.count == 3)
    #expect(details.files.count == 3)
    #expect(details.unavailableReason == nil)

    // The same files under a repository ModelScope does not tag as MLX are not offered as MLX.
    var untagged = object
    untagged["data"] = ["id": "Qwen/Tiny", "Revision": commit, "visibility": "public", "license": "Apache License 2.0",
      "tags": ["library:transformer", "library:safetensors", "library:pytorch"]]
    let foreign = try ModelScopeCatalog.parseDetails(untagged, repository: "Qwen/Tiny", format: "mlx", filesObject: fileList)
    #expect(foreign.unavailableReason?.contains("not list this repository as an MLX model") == true)
  }

  @Test func detailsFailClosedForBranchRevisionsMissingHashesOrMissingLicense() throws {
    let files: [[String: Any]] = [
      ["rfilename": "config.json", "size": 12, "sha256": digest],
      ["rfilename": "tokenizer.json", "size": 10, "sha256": digest],
      ["rfilename": "model.safetensors", "size": 20],
    ]
    let withoutCommit: [String: Any] = [
      "data": ["id": "Qwen/Tiny", "Revision": "master", "visibility": "public", "license": "MIT License", "siblings": files],
    ]
    let unresolved = try ModelScopeCatalog.parseDetails(withoutCommit, repository: "Qwen/Tiny", format: "mlx")
    #expect(unresolved.unavailableReason?.contains("immutable commit") == true)

    let withoutLicense: [String: Any] = [
      "data": ["id": "Qwen/Tiny", "Revision": commit, "visibility": "public", "siblings": files],
    ]
    let unlicensed = try ModelScopeCatalog.parseDetails(withoutLicense, repository: "Qwen/Tiny", format: "mlx")
    #expect(unlicensed.unavailableReason?.contains("license metadata") == true)
  }

  @Test func detailsDoNotTreatTheAmbiguousShaFieldAsASHA256() throws {
    let files: [[String: Any]] = [
      ["rfilename": "config.json", "size": 12, "sha": digest],
      ["rfilename": "tokenizer.json", "size": 10, "sha": digest],
      ["rfilename": "model.safetensors", "size": 20, "sha": digest],
    ]
    let details = try ModelScopeCatalog.parseDetails([
      "data": ["id": "Qwen/Tiny", "Revision": commit, "visibility": "public", "license": "MIT License", "siblings": files],
    ], repository: "Qwen/Tiny", format: "mlx")
    #expect(details.unavailableReason?.contains("checksum") == true)
  }

  @Test func downloadURLPinsRepositoryRevisionAndEncodesTheFilePath() {
    let base = URL(string: "https://modelscope.example")!
    let client = HubClient(base: base, source: .modelscope)
    let url = client.fileURL(repository: "Qwen/Tiny", revision: commit, path: "model.safetensors")
    #expect(url.path == "/api/v1/models/Qwen/Tiny/repo")
    #expect(URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems == [
      URLQueryItem(name: "Revision", value: commit), URLQueryItem(name: "FilePath", value: "model.safetensors"),
    ])
    let filesURL = client.repoFilesURL(repository: "Qwen/Tiny", revision: commit)
    #expect(filesURL.path == "/api/v1/models/Qwen/Tiny/repo/files")
    #expect(URLComponents(url: filesURL, resolvingAgainstBaseURL: false)?.queryItems == [
      URLQueryItem(name: "Revision", value: commit), URLQueryItem(name: "Recursive", value: "True"),
    ])
  }
  // MARK: Head commit from the live API shape (row 496)

  /// The legacy file tree's shape as ModelScope serves it: per-file `Revision` is the last commit that
  /// touched the file, and `LatestCommitter` names the head by `ShortId` with an empty `Id`.
  private static func tree(head: String, short: String? = nil, id: String = "", files: [(String, Data, String)]) -> [String: Any] {
    [
      "Code": 200, "Success": true, "Message": "success",
      "Data": [
        "Files": files.map { path, data, revision -> [String: Any] in
          ["Name": path, "Path": path, "Size": data.count, "Type": "blob", "Revision": revision,
           "Sha256": SHA256.hash(data: data).map { String(format: "%02x", $0) }.joined()]
        } + [["Name": "docs", "Path": "docs", "Size": 0, "Type": "tree", "Revision": head]],
        "LatestCommitter": ["Id": id, "ShortId": short ?? String(head.prefix(8)), "Message": "Upload folder"],
      ],
    ]
  }

  @Test func treeHeadCommitExpandsTheShortIdOnlyWhenExactlyOneListedRevisionMatches() {
    let head = "5f700db26b727cc2d7dd357d624e7b44392a5d37"
    let older = "46f43b201bc91f09467111517ddcda5b57144d20"
    let files = [("config.json", Data("{}".utf8), older), ("model.safetensors", Data([1, 2]), head)]
    #expect(ModelScopeCatalog.treeHeadCommit(Self.tree(head: head, files: files)) == head)
    // A full Id wins over ShortId expansion.
    #expect(ModelScopeCatalog.treeHeadCommit(Self.tree(head: head, short: "0000000", id: older, files: files)) == older)
    // A head that touched no listed file cannot be expanded: unresolved, not guessed.
    #expect(ModelScopeCatalog.treeHeadCommit(Self.tree(head: head, short: "abcdef12", files: files)) == nil)
    // Too-short, non-hex or ambiguous short ids are refused.
    #expect(ModelScopeCatalog.treeHeadCommit(Self.tree(head: head, short: "5f70", files: files)) == nil)
    #expect(ModelScopeCatalog.treeHeadCommit(Self.tree(head: head, short: "master!", files: files)) == nil)
    let twin = "5f700db2" + String(repeating: "f", count: 32)
    let ambiguous = files + [("tokenizer.json", Data("x".utf8), twin)]
    #expect(ModelScopeCatalog.treeHeadCommit(Self.tree(head: head, files: ambiguous)) == nil)
    // A failed response names no head.
    #expect(ModelScopeCatalog.treeHeadCommit(["Success": false, "Data": ["LatestCommitter": ["Id": head]]]) == nil)

    #expect(!ModelScopeCatalog.treeContradicts(Self.tree(head: head, files: files), commit: head))
    #expect(ModelScopeCatalog.treeContradicts(Self.tree(head: older, files: files), commit: head))
    #expect(ModelScopeCatalog.treeContradicts(Self.tree(head: head, short: "0000000", id: older, files: files), commit: head))
    #expect(!ModelScopeCatalog.treeContradicts(["Data": ["Files": []]], commit: head))
  }

  private struct LiveShapeRepository {
    static let repository = "owner/tiny"
    static let head = "5f700db26b727cc2d7dd357d624e7b44392a5d37"
    static let older = "46f43b201bc91f09467111517ddcda5b57144d20"
    var config = Data(#"{"model_type":"qwen3","num_hidden_layers":2,"num_attention_heads":4,"num_key_value_heads":2,"hidden_size":64}"#.utf8)
    let tokenizer = Data(#"{"model":{"type":"BPE"}}"#.utf8)
    let readme = Data("# Tiny\nA test model.\n".utf8)
    let weights: Data = {
      var generator = SystemRandomNumberGenerator()
      return Data((0..<(2 << 20)).map { _ in UInt8.random(in: 0...255, using: &generator) })
    }()

    var files: [(String, Data, String)] {
      [("config.json", config, Self.older), ("tokenizer.json", tokenizer, Self.older), ("README.md", readme, Self.older),
       ("model.safetensors", weights, Self.head)]
    }

    /// The model-details API response, which has no commit field (as observed live on 2026-10-11).
    static var openAPIDetails: [String: Any] { [
      "success": true, "request_id": "test",
      "data": ["id": repository, "license": "apache-2.0", "gated": false, "private": false, "tasks": ["text-generation"],
        "tags": ["library:mlx", "license:apache-2.0"]],
    ] }

    func serve(on server: FakeHubServer, pinnedHead: String = Self.head) {
      server.json("/openapi/v1/models/owner/tiny", Self.openAPIDetails)
      // The fake server routes by path only, so the default-branch and pinned trees share one answer.
      server.json("/api/v1/models/owner/tiny/repo/files", ModelScopeCatalogTests.tree(head: pinnedHead, files: files))
      for (path, data, _) in files { server.file(target: Self.fileTarget(path), data) }
    }

    /// Files are served only at the pinned head: `/api/v1/models/<id>/repo?Revision=<commit>&FilePath=<path>`.
    static func fileTarget(_ path: String) -> String {
      "/api/v1/models/owner/tiny/repo?Revision=\(head)&FilePath=\(path)"
    }
  }

  @Test func detailsResolveTheHeadFromTheDefaultBranchTreeAndPinTheFileListToIt() async throws {
    let server = FakeHubServer()
    try server.start()
    defer { server.stop() }
    let repository = LiveShapeRepository()
    repository.serve(on: server)
    let client = HubClient(base: server.base, source: .modelscope)
    defer { client.invalidate() }

    let details = try await ModelScopeCatalog.details(client: client, repository: LiveShapeRepository.repository, format: "mlx", card: false)
    #expect(details.source == .modelscope)
    #expect(details.revision == LiveShapeRepository.head)
    #expect(details.unavailableReason == nil)
    #expect(Set(details.files.map(\.path)) == ["config.json", "tokenizer.json", "README.md", "model.safetensors"])
    #expect(details.files.allSatisfy { $0.sha256?.count == 64 })
    let targets = server.requestTargets()
    #expect(targets == [
      "/openapi/v1/models/owner/tiny",
      "/api/v1/models/owner/tiny/repo/files?Revision=master&Recursive=True",
      "/api/v1/models/owner/tiny/repo/files?Revision=\(LiveShapeRepository.head)&Recursive=True",
      LiveShapeRepository.fileTarget("config.json"),
    ])
  }

  @Test func nonMLXQuantizationNamesForeignCheckpointsAndAcceptsMLXConfigs() {
    // Shapes of live config.json files read on 2026-10-11.
    #expect(HubCatalog.nonMLXQuantization(["quantization_config": ["quant_method": "bitsandbytes", "_load_in_4bit": true]]) == "bitsandbytes")
    #expect(HubCatalog.nonMLXQuantization(["quantization_config": ["quant_method": "compressed-tensors", "config_groups": [:]]])
      == "compressed-tensors")
    #expect(HubCatalog.nonMLXQuantization(["text_config": ["quantization_config": ["quant_method": "gptq", "bits": 4]]]) == "gptq")
    #expect(HubCatalog.nonMLXQuantization(["quantization_config": ["load_in_4bit": true]]) == "an unrecognized method")
    #expect(HubCatalog.nonMLXQuantization(["quantization": ["group_size": 64, "bits": 4], "quantization_config": ["group_size": 64, "bits": 4]]) == nil)
    #expect(HubCatalog.nonMLXQuantization(["quantization": ["group_size": 16, "bits": 4, "mode": "nvfp4"]]) == nil)
    #expect(HubCatalog.nonMLXQuantization(["model_type": "qwen3"]) == nil)
    #expect(HubCatalog.nonMLXQuantization(nil) == nil)
  }

  @Test func aCheckpointQuantizedForAnotherRuntimeIsNotDownloadableAsMLX() async throws {
    let foreign: [(String, String)] = [
      (#"{"model_type":"qwen3","quantization_config":{"quant_method":"bitsandbytes","_load_in_4bit":true,"bnb_4bit_quant_type":"nf4"}}"#,
       "bitsandbytes"),
      (#"{"model_type":"qwen3_5_moe","quantization_config":{"quant_method":"compressed-tensors","format":"nvfp4-pack-quantized"}}"#,
       "compressed-tensors"),
    ]
    for (config, method) in foreign {
      let server = FakeHubServer()
      try server.start()
      defer { server.stop() }
      var repository = LiveShapeRepository()
      repository.config = Data(config.utf8)
      repository.serve(on: server)
      let client = HubClient(base: server.base, source: .modelscope)
      defer { client.invalidate() }
      // Both the Details request (card) and the request a download starts from (no card) refuse it.
      for card in [true, false] {
        let details = try await ModelScopeCatalog.details(client: client, repository: LiveShapeRepository.repository, format: "mlx", card: card)
        #expect(details.unavailableReason?.contains("quantized with \(method)") == true)
      }
      let manager = ModelDownloadManager(clients: [.modelscope: client], stateDirectory: nil, modelsDirectory: nil,
        home: FileManager.default.temporaryDirectory)
      let details = try await ModelScopeCatalog.details(client: client, repository: LiveShapeRepository.repository, format: "mlx", card: false)
      await #expect(throws: CoreFailure.self) {
        _ = try await manager.start(details: details, variant: nil, acceptLicense: nil, catalog: [])
      }
      #expect(!server.requestTargets().contains { $0.contains("FilePath=model.safetensors") })
    }

    // A config.json that cannot be read fails closed too.
    let server = FakeHubServer()
    try server.start()
    defer { server.stop() }
    let repository = LiveShapeRepository()
    server.json("/openapi/v1/models/owner/tiny", LiveShapeRepository.openAPIDetails)
    server.json("/api/v1/models/owner/tiny/repo/files", ModelScopeCatalogTests.tree(head: LiveShapeRepository.head, files: repository.files))
    let client = HubClient(base: server.base, source: .modelscope)
    defer { client.invalidate() }
    let details = try await ModelScopeCatalog.details(client: client, repository: LiveShapeRepository.repository, format: "mlx", card: false)
    #expect(details.unavailableReason?.contains("config.json") == true)
  }

  @Test func anUnresolvableHeadOrAPinnedTreeThatReportsAnotherHeadDisablesDownload() async throws {
    let repository = LiveShapeRepository()
    let tree = "/api/v1/models/owner/tiny/repo/files"
    do {
      let server = FakeHubServer()
      try server.start()
      defer { server.stop() }
      server.json("/openapi/v1/models/owner/tiny", LiveShapeRepository.openAPIDetails)
      server.json(tree, ModelScopeCatalogTests.tree(head: LiveShapeRepository.head, short: "abcdef12", files: repository.files))
      let client = HubClient(base: server.base, source: .modelscope)
      defer { client.invalidate() }
      let details = try await ModelScopeCatalog.details(client: client, repository: LiveShapeRepository.repository, format: "mlx", card: false)
      #expect(details.unavailableReason?.contains("immutable commit") == true)
      // Only the default-branch tree was read; nothing was requested at a guessed commit.
      #expect(server.requestTargets().count == 2)
    }
    do {
      let server = FakeHubServer()
      try server.start()
      defer { server.stop() }
      server.json("/openapi/v1/models/owner/tiny", LiveShapeRepository.openAPIDetails)
      server.json(tree + "?Revision=master&Recursive=True", ModelScopeCatalogTests.tree(head: LiveShapeRepository.head, files: repository.files))
      server.json(tree + "?Revision=\(LiveShapeRepository.head)&Recursive=True",
        ModelScopeCatalogTests.tree(head: LiveShapeRepository.older, files: repository.files))
      let client = HubClient(base: server.base, source: .modelscope)
      defer { client.invalidate() }
      let details = try await ModelScopeCatalog.details(client: client, repository: LiveShapeRepository.repository, format: "mlx", card: false)
      #expect(details.unavailableReason?.contains("different commit") == true)
      let manager = ModelDownloadManager(clients: [.modelscope: client], stateDirectory: nil, modelsDirectory: nil,
        home: FileManager.default.temporaryDirectory)
      await #expect(throws: CoreFailure.self) {
        _ = try await manager.start(details: details, variant: nil, acceptLicense: nil, catalog: [])
      }
      #expect(!server.requestTargets().contains { $0.contains("FilePath=") })
    }
  }

  @Test func aLiveShapeModelScopeDownloadResumesWithRangeVerifiesSHA256AndInstallsAtTheHead() async throws {
    let server = FakeHubServer()
    try server.start()
    defer { server.stop() }
    let repository = LiveShapeRepository()
    repository.serve(on: server)
    let weightsTarget = LiveShapeRepository.fileTarget("model.safetensors")
    server.cutAfter[weightsTarget] = 1 << 20
    let client = HubClient(base: server.base, source: .modelscope)
    let root = FileManager.default.temporaryDirectory.appendingPathComponent("orvlet-modelscope-\(UUID().uuidString)", isDirectory: true)
    defer { try? FileManager.default.removeItem(at: root) }
    let models = root.appendingPathComponent("models", isDirectory: true)
    let home = root.appendingPathComponent("home", isDirectory: true)
    try FileManager.default.createDirectory(at: models, withIntermediateDirectories: true)
    try FileManager.default.createDirectory(at: home, withIntermediateDirectories: true)
    let manager = ModelDownloadManager(clients: [.modelscope: client], stateDirectory: root.appendingPathComponent("engine"),
      modelsDirectory: models, home: home, freeSpace: { _ in 1 << 40 })

    let details = try await ModelScopeCatalog.details(client: client, repository: LiveShapeRepository.repository, format: "mlx", card: false)
    let started = try await manager.start(details: details, variant: nil, acceptLicense: nil, catalog: [])
    #expect(started.hubSource == .modelscope)
    #expect(started.revision == LiveShapeRepository.head)
    func wait(_ predicate: (ModelDownload) -> Bool) async throws -> ModelDownload {
      let deadline = Date().addingTimeInterval(20)
      while Date() < deadline {
        if let download = try await manager.list().first(where: { $0.id == started.id }), predicate(download) { return download }
        try await Task.sleep(for: .milliseconds(20))
      }
      Issue.record("Timed out waiting for the ModelScope download")
      throw CancellationError()
    }
    let failed = try await wait { $0.phase == "failed" }
    let kept = ModelDownloadManager.size(URL(fileURLWithPath: failed.stagingPath).appendingPathComponent("model.safetensors.part"))
    #expect(kept <= 1 << 20)
    _ = try await manager.resume(started.id)
    let done = try await wait { $0.phase == "completed" }
    #expect(server.ranges(target: weightsTarget) == [nil, kept > 0 ? "bytes=\(kept)-" : nil])
    #expect(done.installedModelId == "orvlet/modelscope--owner--tiny")
    let installed = models.appendingPathComponent("modelscope--owner--tiny")
    #expect(try Data(contentsOf: installed.appendingPathComponent("model.safetensors")) == repository.weights)
    let record = try #require(HubModelFiles.json(installed.appendingPathComponent(".orvlet-model.json")))
    #expect(record["source"] as? String == "modelscope")
    #expect(record["revision"] as? String == LiveShapeRepository.head)
    // Every file was requested at the pinned head commit, never at the branch name.
    #expect(!server.requestTargets().contains { $0.contains("FilePath=") && !$0.contains("Revision=\(LiveShapeRepository.head)") })
    await manager.shutdown()
    client.invalidate()
  }
}
