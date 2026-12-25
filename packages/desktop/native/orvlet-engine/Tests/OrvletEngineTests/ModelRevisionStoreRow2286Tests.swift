// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import Testing
@testable import OrvletEngine

/// Content-addressed model revisions (specs/model-revision-store.md).
@Suite struct ModelRevisionStoreRow2286Tests {
  static func models() throws -> URL {
    let url = FileManager.default.temporaryDirectory.appendingPathComponent("revisions-\(UUID().uuidString)")
    try FileManager.default.createDirectory(at: url, withIntermediateDirectories: true)
    return url
  }

  static func model(in models: URL, name: String, manifest: [String: String]) throws -> URL {
    let folder = models.appendingPathComponent(name)
    try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
    try Data("weights-\(name)".utf8).write(to: folder.appendingPathComponent("model-00000.safetensors"))
    let json = try JSONSerialization.data(withJSONObject: ["model_id": "flint-int4", "checkpoint_files": manifest], options: [.sortedKeys])
    try json.write(to: folder.appendingPathComponent("flint-int4.json"))
    return folder
  }

  @Test func twoRevisionsCoexistAndRemovingOneKeepsTheOther() throws {
    let models = try Self.models()
    defer { try? FileManager.default.removeItem(at: models) }
    let a = try Self.model(in: models, name: "flint-a", manifest: ["model-00000.safetensors": "aaa"])
    let b = try Self.model(in: models, name: "flint-b", manifest: ["model-00000.safetensors": "bbb"])
    let dirA = try #require(try ModelRevisionStore.adopt(a, models: models))
    let dirB = try #require(try ModelRevisionStore.adopt(b, models: models))
    #expect(dirA != dirB)
    #expect(dirA.lastPathComponent.count == 64)
    // The public names still open as folders.
    #expect(FileManager.default.fileExists(atPath: a.appendingPathComponent("flint-int4.json").path))
    #expect(ModelRevisionStore.revisions(models: models).map(\.names).sorted { $0.first ?? "" < $1.first ?? "" } == [["flint-a"], ["flint-b"]])
    #expect(ModelRevisionStore.revisions(models: models).count == 2)
    try ModelRevisionStore.remove(digest: dirA.lastPathComponent, models: models)
    #expect(!FileManager.default.fileExists(atPath: dirA.path))
    #expect((try? FileManager.default.destinationOfSymbolicLink(atPath: a.path)) == nil)
    #expect(FileManager.default.fileExists(atPath: dirB.appendingPathComponent("model-00000.safetensors").path))
    #expect(FileManager.default.fileExists(atPath: b.appendingPathComponent("flint-int4.json").path))
    #expect(ModelRevisionStore.revisions(models: models).count == 1)
  }

  @Test func theAddressIsTheManifestHashAndNothingElse() throws {
    let models = try Self.models()
    defer { try? FileManager.default.removeItem(at: models) }
    let one = try Self.model(in: models, name: "one", manifest: ["model-00000.safetensors": "same"])
    let two = try Self.model(in: models, name: "two", manifest: ["model-00000.safetensors": "same"])
    #expect(try ModelRevisionStore.manifestDigest(one) == ModelRevisionStore.manifestDigest(two))
    _ = try ModelRevisionStore.adopt(one, models: models)
    // The same manifest already has its revision: the second folder is left exactly where it was.
    #expect(try ModelRevisionStore.adopt(two, models: models) == nil)
    #expect(FileManager.default.fileExists(atPath: two.appendingPathComponent("model-00000.safetensors").path))
    #expect((try? FileManager.default.destinationOfSymbolicLink(atPath: two.path)) == nil)
  }

  @Test func aFolderWithoutAManifestIsLeftAlone() throws {
    let models = try Self.models()
    defer { try? FileManager.default.removeItem(at: models) }
    let folder = models.appendingPathComponent("plain")
    try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
    #expect(try ModelRevisionStore.adopt(folder, models: models) == nil)
    #expect(throws: CoreFailure.self) { try ModelRevisionStore.remove(digest: "../x", models: models) }
  }

  @Test func theRealFlintManifestGetsAStableAddress() throws {
    guard let path = ProcessInfo.processInfo.environment["ORVLET_ENGINE_TEST_FLINT_FOLDER"] else { return }
    let real = URL(fileURLWithPath: path)
    let digest = try #require(try ModelRevisionStore.manifestDigest(real))
    #expect(digest.count == 64)
    #expect(try ModelRevisionStore.manifestDigest(real) == digest)
    print("ROW2286 real flint manifest digest \(digest)")
  }
}
