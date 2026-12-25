// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import Testing
@testable import OrvletEngine

/// The model-test fixture walk (row 1114 verifier finding): a Hugging Face hub layout under the hidden
/// `.cache` folder must be found, or the GGUF model tests print "skipped:" and pass without a model.
struct TestModelHomeFilesTests {
  @Test func ggufFilesAreFoundInAFlatHomeAndInItsHuggingFaceCache() throws {
    let manager = FileManager.default
    let root = manager.temporaryDirectory.appendingPathComponent("orvlet-test-home-\(UUID().uuidString)", isDirectory: true)
    defer { try? manager.removeItem(at: root) }
    let home = root.appendingPathComponent("home", isDirectory: true)
    try manager.createDirectory(at: home, withIntermediateDirectories: true)
    try Data("flat".utf8).write(to: home.appendingPathComponent("Flat-Q4_K_M.gguf"))

    // A real hub repository: snapshot files are symlinks into `blobs`, as huggingface_hub writes them.
    let hub = home.appendingPathComponent(".cache/huggingface/hub", isDirectory: true)
    let repository = hub.appendingPathComponent("models--org--hub-model", isDirectory: true)
    let blobs = repository.appendingPathComponent("blobs", isDirectory: true)
    let snapshot = repository.appendingPathComponent("snapshots/0123abcd", isDirectory: true)
    try manager.createDirectory(at: blobs, withIntermediateDirectories: true)
    try manager.createDirectory(at: snapshot, withIntermediateDirectories: true)
    try Data("blob".utf8).write(to: blobs.appendingPathComponent("d2bfbee4"))
    try manager.createSymbolicLink(atPath: snapshot.appendingPathComponent("Hub-UD-Q4_K_XL.gguf").path,
      withDestinationPath: "../../blobs/d2bfbee4")
    // Split sets contribute only their first part.
    try Data("1".utf8).write(to: snapshot.appendingPathComponent("Split-00001-of-00002.gguf"))
    try Data("2".utf8).write(to: snapshot.appendingPathComponent("Split-00002-of-00002.gguf"))

    // An isolated test home links a whole repository folder into its hub.
    let elsewhere = root.appendingPathComponent("elsewhere/models--org--linked/snapshots/fedc", isDirectory: true)
    try manager.createDirectory(at: elsewhere, withIntermediateDirectories: true)
    try Data("linked".utf8).write(to: elsewhere.appendingPathComponent("Linked-Q8_0.gguf"))
    try manager.createSymbolicLink(at: hub.appendingPathComponent("models--org--linked"),
      withDestinationURL: root.appendingPathComponent("elsewhere/models--org--linked"))

    let names = Set(try TestModelHomeFiles.ggufFiles(in: home).map(\.lastPathComponent))
    #expect(names == ["Flat-Q4_K_M.gguf", "Hub-UD-Q4_K_XL.gguf", "Split-00001-of-00002.gguf", "Linked-Q8_0.gguf"])
  }

  @Test func aHomeWithoutAHubYieldsOnlyItsFlatFiles() throws {
    let manager = FileManager.default
    let home = manager.temporaryDirectory.appendingPathComponent("orvlet-test-home-\(UUID().uuidString)", isDirectory: true)
    defer { try? manager.removeItem(at: home) }
    try manager.createDirectory(at: home.appendingPathComponent("nested", isDirectory: true), withIntermediateDirectories: true)
    try Data("a".utf8).write(to: home.appendingPathComponent("nested/A-Q4_0.gguf"))
    try Data("b".utf8).write(to: home.appendingPathComponent(".hidden.gguf"))
    #expect(try TestModelHomeFiles.ggufFiles(in: home).map(\.lastPathComponent) == ["A-Q4_0.gguf"])
    #expect(try TestModelHomeFiles.hubSnapshots(in: home).isEmpty)
  }
}
