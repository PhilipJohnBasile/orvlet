// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Philip John Basile.

import Foundation
import Testing
@testable import OrvletEngine

/// LM Studio often symlinks model folders, or the files inside them, from elsewhere
/// (specs/orvlet-engine.md, "Symlinked model folders").
@Suite struct SymlinkedModelFolderTests {
  /// A real tiny-model folder stand-in (config, tokenizer, weights) so no model is required.
  private func realFolder(in parent: URL, name: String) throws -> URL {
    let url = parent.appendingPathComponent(name, isDirectory: true)
    try FileManager.default.createDirectory(at: url, withIntermediateDirectories: true)
    try Data(#"{"architectures":["Qwen3ForCausalLM"],"model_type":"qwen3","quantization":{"bits":4,"group_size":64}}"#.utf8)
      .write(to: url.appendingPathComponent("config.json"))
    try Data("{}".utf8).write(to: url.appendingPathComponent("tokenizer.json"))
    try Data("{}".utf8).write(to: url.appendingPathComponent("tokenizer_config.json"))
    try Data([1, 2, 3, 4]).write(to: url.appendingPathComponent("model.safetensors"))
    return url
  }

  private func sandbox() throws -> URL {
    let url = FileManager.default.temporaryDirectory.appendingPathComponent("orvlet-symlink-" + UUID().uuidString, isDirectory: true)
    try FileManager.default.createDirectory(at: url, withIntermediateDirectories: true)
    return url
  }

  @Test func discoveryListsSymlinkedFoldersAndFolderOfSymlinkedFiles() throws {
    let box = try sandbox(); defer { try? FileManager.default.removeItem(at: box) }
    let elsewhere = box.appendingPathComponent("elsewhere", isDirectory: true)
    try FileManager.default.createDirectory(at: elsewhere, withIntermediateDirectories: true)
    let real = try realFolder(in: elsewhere, name: "real")
    let publisher = box.appendingPathComponent("home/.lmstudio/models/pub", isDirectory: true)
    try FileManager.default.createDirectory(at: publisher, withIntermediateDirectories: true)
    try FileManager.default.createSymbolicLink(at: publisher.appendingPathComponent("linked"), withDestinationURL: real)
    let files = publisher.appendingPathComponent("filelinks", isDirectory: true)
    try FileManager.default.createDirectory(at: files, withIntermediateDirectories: true)
    for name in try FileManager.default.contentsOfDirectory(atPath: real.path) {
      try FileManager.default.createSymbolicLink(at: files.appendingPathComponent(name), withDestinationURL: real.appendingPathComponent(name))
    }
    let listed = ModelDiscovery.discover(home: box.appendingPathComponent("home"), orvletModels: nil)
    let linkedEntry = listed.first { $0.id == "lmstudio/pub/linked" }
    let fileLinksEntry = listed.first { $0.id == "lmstudio/pub/filelinks" }
    #expect(linkedEntry != nil)
    #expect(fileLinksEntry != nil)
    let expectedBytes = HubModelFiles.size(real)
    #expect(expectedBytes > 0)
    #expect(linkedEntry?.sizeBytes == expectedBytes)
    #expect(fileLinksEntry?.sizeBytes == expectedBytes)
  }

  @Test func discoveryFollowsSymlinkedPublishersAndGGUFFolders() throws {
    let box = try sandbox(); defer { try? FileManager.default.removeItem(at: box) }
    let elsewhere = box.appendingPathComponent("elsewhere", isDirectory: true)
    let publisherTarget = elsewhere.appendingPathComponent("pubtarget", isDirectory: true)
    try FileManager.default.createDirectory(at: publisherTarget, withIntermediateDirectories: true)
    _ = try realFolder(in: publisherTarget, name: "inner")
    let gguf = elsewhere.appendingPathComponent("ggufmodel", isDirectory: true)
    try FileManager.default.createDirectory(at: gguf, withIntermediateDirectories: true)
    try Data("GGUF".utf8 + [3, 0, 0, 0, 0, 0, 0, 0]).write(to: gguf.appendingPathComponent("tiny-Q4_K_M.gguf"))
    let models = box.appendingPathComponent("home/.lmstudio/models", isDirectory: true)
    try FileManager.default.createDirectory(at: models, withIntermediateDirectories: true)
    try FileManager.default.createSymbolicLink(at: models.appendingPathComponent("linkedpub"), withDestinationURL: publisherTarget)
    try FileManager.default.createSymbolicLink(at: models.appendingPathComponent("ggufpub"), withDestinationURL: gguf)
    // A loop back to the models root must end rather than repeat.
    try FileManager.default.createSymbolicLink(at: models.appendingPathComponent("loop"), withDestinationURL: models)
    let listed = ModelDiscovery.discover(home: box.appendingPathComponent("home"), orvletModels: nil)
    #expect(listed.contains { $0.id == "lmstudio/linkedpub/inner" })
    #expect(listed.contains { $0.id == "lmstudio/ggufpub/tiny-Q4_K_M.gguf" && $0.format == "gguf" })
  }

  @Test func inspectionOfASymlinkedFolderMatchesTheRealFolder() async throws {
    guard let source = ProcessInfo.processInfo.environment["ORVLET_ENGINE_TEST_QWEN3_DIR"] else {
      print("skip: ORVLET_ENGINE_TEST_QWEN3_DIR is not set"); return
    }
    let box = try sandbox(); defer { try? FileManager.default.removeItem(at: box) }
    let real = URL(fileURLWithPath: source, isDirectory: true)
    let linked = box.appendingPathComponent("linked")
    try FileManager.default.createSymbolicLink(at: linked, withDestinationURL: real)
    let files = box.appendingPathComponent("filelinks", isDirectory: true)
    try FileManager.default.createDirectory(at: files, withIntermediateDirectories: true)
    for name in try FileManager.default.contentsOfDirectory(atPath: real.path) {
      try FileManager.default.createSymbolicLink(at: files.appendingPathComponent(name), withDestinationURL: real.appendingPathComponent(name))
    }
    let expected = try await LocalMLXModel.inspect(real)
    for candidate in [linked, files] {
      let selection = try await LocalMLXModel.inspect(candidate)
      #expect(selection.weightsBytes == expected.weightsBytes)
      #expect(selection.identity == expected.identity)
    }
  }

  @Test func aDanglingSymlinkFailsWithAClearError() async throws {
    let box = try sandbox(); defer { try? FileManager.default.removeItem(at: box) }
    let dangling = box.appendingPathComponent("dangling")
    try FileManager.default.createSymbolicLink(at: dangling, withDestinationURL: box.appendingPathComponent("missing", isDirectory: true))
    do { _ = try await LocalMLXModel.inspect(dangling); Issue.record("expected failure") }
    catch { #expect("\(error)".contains("missing or looping")) }
  }

  @Test func aSymlinkLoopFailsWithoutHanging() async throws {
    let box = try sandbox(); defer { try? FileManager.default.removeItem(at: box) }
    let a = box.appendingPathComponent("a"), b = box.appendingPathComponent("b")
    try FileManager.default.createSymbolicLink(at: a, withDestinationURL: b)
    try FileManager.default.createSymbolicLink(at: b, withDestinationURL: a)
    do { _ = try await LocalMLXModel.inspect(a); Issue.record("expected failure") }
    catch { #expect("\(error)".contains("missing or looping")) }
    #expect(!HubModelFiles.complete(a))
  }
}
