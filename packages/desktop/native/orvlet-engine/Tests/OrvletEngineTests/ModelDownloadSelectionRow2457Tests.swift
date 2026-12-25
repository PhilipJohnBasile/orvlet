// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Row 2457: the downloader's per-file picker. The engine intersects the picked Hub paths with the
// repository, refuses a path the repository does not list, keeps a GGUF variant's required split
// files and its chosen vision projector, and downloads only the picked MLX files.

import Foundation
import Testing
@testable import OrvletEngine

private func testFile(_ path: String, size: Int64 = 4) -> HubFile {
  HubFile(path: path, size: size, sha256: nil, gitOid: String(repeating: "a", count: 40))
}

private func testManager() throws -> ModelDownloadManager {
  let root = FileManager.default.temporaryDirectory.appendingPathComponent("orvlet-2457-\(UUID().uuidString)", isDirectory: true)
  let models = root.appendingPathComponent("models", isDirectory: true)
  let state = root.appendingPathComponent("state", isDirectory: true)
  try FileManager.default.createDirectory(at: models, withIntermediateDirectories: true)
  return ModelDownloadManager(stateDirectory: state, modelsDirectory: models, home: root, freeSpace: { _ in 1 << 40 })
}

private func mlxDetails(files: [HubFile]) -> HubModelDetails {
  HubModelDetails(
    source: .huggingface, id: "owner/picked-mlx", revision: String(repeating: "b", count: 40),
    format: "mlx", gated: "false", license: HubLicense.classify(id: "apache-2.0"), pipelineTag: nil,
    files: files, totalBytes: files.reduce(0) { $0 + $1.size }, variants: [], weightBytes: nil,
    contextTokens: nil, quantization: nil, shape: nil, capabilities: [])
}

private func ggufDetails(variant: HubFile, projector: HubFile, extras: [HubFile]) -> HubModelDetails {
  HubModelDetails(
    source: .huggingface, id: "owner/picked-gguf", revision: String(repeating: "c", count: 40),
    format: "gguf", gated: "false", license: HubLicense.classify(id: "apache-2.0"), pipelineTag: nil,
    files: [variant, projector] + extras, totalBytes: (([variant, projector] + extras).reduce(0) { $0 + $1.size }),
    variants: [HubGGUFVariant(name: "Q4_K_M", quantization: "Q4_K_M", files: [variant], totalBytes: variant.size,
      unavailableReason: nil, projector: projector)],
    weightBytes: nil, contextTokens: nil, quantization: nil, shape: nil, capabilities: ["vision"])
}

@Suite struct ModelDownloadSelectionRow2457Tests {
  @Test func mlxDownloadsOnlyThePickedFiles() async throws {
    let config = testFile("config.json", size: 12)
    let weights = testFile("model.safetensors", size: 64)
    let readme = testFile("README.md", size: 8)
    let details = mlxDetails(files: [config, weights, readme])
    let manager = try testManager()
    let download = try await manager.start(details: details, variant: nil, acceptLicense: nil, catalog: [],
      requestedFiles: ["config.json", "model.safetensors"])
    #expect(download.files.map(\.path) == ["config.json", "model.safetensors"])
    #expect(download.totalBytes == 76)
  }

  @Test func anUnlistedPathIsRefused() async throws {
    let details = mlxDetails(files: [testFile("config.json")])
    let manager = try testManager()
    do {
      _ = try await manager.start(details: details, variant: nil, acceptLicense: nil, catalog: [],
        requestedFiles: ["../secrets.json"])
      Issue.record("an unlisted path was accepted")
    } catch is CoreFailure {
      // Expected: the path is refused before any file is scheduled.
    }
  }

  @Test func ggufKeepsTheVariantAndAddsPickedSideFilesAndProjector() async throws {
    let variant = testFile("Q4_K_M/model.gguf", size: 100)
    let projector = testFile("mmproj-F16.gguf", size: 20)
    let tokenizer = testFile("tokenizer.json", size: 5)
    let readme = testFile("README.md", size: 3)
    let details = ggufDetails(variant: variant, projector: projector, extras: [tokenizer, readme])
    let manager = try testManager()
    let download = try await manager.start(details: details, variant: "Q4_K_M", acceptLicense: nil, catalog: [],
      withProjector: true, requestedFiles: ["tokenizer.json", "README.md"])
    #expect(Set(download.files.map(\.path)) == ["Q4_K_M/model.gguf", "tokenizer.json", "mmproj-F16.gguf", "README.md"])
    #expect(download.totalBytes == 128)
  }

  @Test func ggufWithoutAPickKeepsTheLegacySet() async throws {
    let variant = testFile("Q4_K_M/model.gguf", size: 100)
    let projector = testFile("mmproj-F16.gguf", size: 20)
    let readme = testFile("README.md", size: 3)
    let details = ggufDetails(variant: variant, projector: projector, extras: [readme])
    let manager = try testManager()
    let download = try await manager.start(details: details, variant: "Q4_K_M", acceptLicense: nil, catalog: [])
    #expect(download.files.map(\.path) == ["Q4_K_M/model.gguf", "README.md"])
  }
}
