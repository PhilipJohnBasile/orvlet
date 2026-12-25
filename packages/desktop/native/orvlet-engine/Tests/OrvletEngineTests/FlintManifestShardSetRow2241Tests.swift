// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import Testing
@testable import OrvletEngine

/// The shard set of a Flint folder must equal its manifest (specs/flint-manifest-shard-set.md).
@Suite struct FlintManifestShardSetRow2241Tests {
  static func folder(manifest: [String: String], files: [String]) throws -> URL {
    let url = FileManager.default.temporaryDirectory.appendingPathComponent("flint-shards-\(UUID().uuidString)")
    try FileManager.default.createDirectory(at: url, withIntermediateDirectories: true)
    for file in files { try Data("x".utf8).write(to: url.appendingPathComponent(file)) }
    let json = try JSONSerialization.data(withJSONObject: ["model_id": "flint-int4", "checkpoint_files": manifest])
    try json.write(to: url.appendingPathComponent("flint-int4.json"))
    for name in ["config.json", "tokenizer.json", "tokenizer_config.json"] where !files.contains(name) {
      try Data("{}".utf8).write(to: url.appendingPathComponent(name))
    }
    return url
  }

  @Test func aFolderWhoseShardsAreExactlyTheManifestIsAccepted() throws {
    let url = try Self.folder(manifest: ["model-00000.safetensors": "a", "model-00001.safetensors": "b"], files: ["model-00000.safetensors", "model-00001.safetensors"])
    defer { try? FileManager.default.removeItem(at: url) }
    #expect(HubModelFiles.manifestProblem(url) == nil)
  }

  @Test func anExtraShardNotInTheManifestIsRefusedWithItsNameAndTheFolderIsNotComplete() throws {
    let url = try Self.folder(manifest: ["model-00000.safetensors": "a"], files: ["model-00000.safetensors", "model-00007.safetensors"])
    defer { try? FileManager.default.removeItem(at: url) }
    #expect(HubModelFiles.manifestProblem(url)?.contains("model-00007.safetensors") == true)
    #expect(!HubModelFiles.complete(url))
  }

  @Test func aManifestNameWithAPathSeparatorIsRefusedWithItsName() throws {
    for bad in ["../model-00000.safetensors", "sub/model-00000.safetensors", "a\\b.safetensors", "..safetensors"] {
      let url = try Self.folder(manifest: [bad: "a"], files: [])
      defer { try? FileManager.default.removeItem(at: url) }
      #expect(HubModelFiles.manifestProblem(url)?.contains(bad) == true, "\(bad)")
      #expect(!HubModelFiles.complete(url))
    }
  }

  @Test func aFolderWithoutAManifestIsNotChecked() throws {
    let url = FileManager.default.temporaryDirectory.appendingPathComponent("no-manifest-\(UUID().uuidString)")
    try FileManager.default.createDirectory(at: url, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: url) }
    #expect(HubModelFiles.manifestProblem(url) == nil)
  }

  @Test func theRealFlintFolderPassesWhenItIsPresent() throws {
    guard let folder = ProcessInfo.processInfo.environment["ORVLET_ENGINE_TEST_FLINT_FOLDER"] else { return }
    #expect(HubModelFiles.manifestProblem(URL(fileURLWithPath: folder)) == nil)
  }

  /// The real manifest and shards (symlinked, nothing copied) plus one stray shard: refused with the stray file's name.
  @Test func theRealFlintFolderWithAStrayShardIsRefused() throws {
    guard let folder = ProcessInfo.processInfo.environment["ORVLET_ENGINE_TEST_FLINT_FOLDER"] else { return }
    let real = URL(fileURLWithPath: folder)
    let clone = FileManager.default.temporaryDirectory.appendingPathComponent("flint-real-\(UUID().uuidString)")
    try FileManager.default.createDirectory(at: clone, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: clone) }
    for name in try FileManager.default.contentsOfDirectory(atPath: real.path) {
      try FileManager.default.createSymbolicLink(at: clone.appendingPathComponent(name), withDestinationURL: real.appendingPathComponent(name))
    }
    #expect(HubModelFiles.manifestProblem(clone) == nil)
    try Data("x".utf8).write(to: clone.appendingPathComponent("model-00099.safetensors"))
    #expect(HubModelFiles.manifestProblem(clone)?.contains("model-00099.safetensors") == true)
  }
}
