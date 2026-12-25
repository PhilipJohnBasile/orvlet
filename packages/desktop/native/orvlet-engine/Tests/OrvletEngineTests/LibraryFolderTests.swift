// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
import Foundation
import Testing
@testable import OrvletEngine

private actor FolderScanProbe {
  var started = false
  var continuation: CheckedContinuation<Void, Never>?
  func scan(_ options: EngineOptions) async -> EngineCatalogScan {
    if options.libraryFolders?.first?.id == "old" {
      started = true
      await withCheckedContinuation { continuation = $0 }
    }
    let id = options.libraryFolders?.first?.id ?? "empty"
    return EngineCatalogScan(entries: [.init(id: id, name: id, source: "library", format: "mlx", path: "/\(id)", sizeBytes: 0, quantization: nil)], folders: [])
  }
  func resume() { continuation?.resume(); continuation = nil }
}

/// Counts scans and holds each one until released.
private actor CountingScanProbe {
  var scans = 0
  var continuations: [CheckedContinuation<Void, Never>] = []
  func scan(_ options: EngineOptions) async -> EngineCatalogScan {
    scans += 1
    await withCheckedContinuation { continuations.append($0) }
    return EngineCatalogScan(entries: [.init(id: "m", name: "m", source: "library", format: "mlx", path: "/m", sizeBytes: 0, quantization: nil)], folders: [])
  }
  func resumeAll() { for continuation in continuations { continuation.resume() }; continuations = [] }
}

@Suite(.serialized) struct LibraryFolderTests {
  init() { MetalLibraryAnchor.register }

  private func fixture() throws -> URL {
    let root = FileManager.default.temporaryDirectory.appendingPathComponent("orvlet-library-folders-\(UUID().uuidString)")
    try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
    return root
  }
  private func model(_ path: URL) throws {
    try FileManager.default.createDirectory(at: path, withIntermediateDirectories: true)
    try Data("{}".utf8).write(to: path.appendingPathComponent("config.json"))
    try Data("{}".utf8).write(to: path.appendingPathComponent("tokenizer.json"))
    try Data([1]).write(to: path.appendingPathComponent("model.safetensors"))
  }

  @Test func savedOrderStableIDsDedupAndReadOnlyContainment() throws {
    let root = try fixture()
    defer { try? FileManager.default.removeItem(at: root) }
    let a = root.appendingPathComponent("a"), b = root.appendingPathComponent("b")
    try model(a.appendingPathComponent("same")); try model(b.appendingPathComponent("same"))
    let folders = [EngineLibraryFolder(id: "a", path: a.path), .init(id: "b", path: b.path)]
    let first = EngineLibraryDiscovery.scan(existing: [], folders: folders)
    let second = EngineLibraryDiscovery.scan(existing: [], folders: Array(folders.reversed()))
    #expect(first.entries.map(\.id) == ["library/a/same", "library/b/same"])
    #expect(second.entries.map(\.id) == first.entries.reversed().map(\.id))
    #expect(first.entries.allSatisfy { $0.deletable == false && $0.libraryFolderId != nil })
    #expect(throws: CoreFailure.self) { try ModelLibraryInfo.delete(first.entries[0], modelsDirectory: a) }
    let alias = root.appendingPathComponent("alias")
    try FileManager.default.createSymbolicLink(at: alias, withDestinationURL: a)
    let dedup = EngineLibraryDiscovery.scan(existing: first.entries, folders: [.init(id: "alias", path: alias.path)])
    #expect(dedup.entries == first.entries)
    #expect(dedup.folders.first?.modelCount == 0)
    #expect(FileManager.default.fileExists(atPath: a.appendingPathComponent("same/model.safetensors").path))
  }

  @Test func rootModelUnavailableBoundsAndSymlinkEscape() throws {
    let root = try fixture()
    defer { try? FileManager.default.removeItem(at: root) }
    let direct = root.appendingPathComponent("direct"), scan = root.appendingPathComponent("scan")
    try model(direct); try FileManager.default.createDirectory(at: scan, withIntermediateDirectories: true)
    try FileManager.default.createSymbolicLink(at: scan.appendingPathComponent("escape"), withDestinationURL: direct)
    try model(scan.appendingPathComponent(".hidden"))
    let found = EngineLibraryDiscovery.scan(existing: [], folders: [.init(id: "direct", path: direct.path), .init(id: "scan", path: scan.path), .init(id: "offline", path: root.appendingPathComponent("offline").path)])
    #expect(found.entries.map(\.id) == ["library/direct/_root"])
    #expect(found.folders.map(\.state) == ["ready", "ready", "unavailable"])
    try model(scan.appendingPathComponent("deep/model"))
    #expect(EngineLibraryDiscovery.scan(existing: [], folders: [.init(id: "scan", path: scan.path)], maxDepth: 1).folders.first?.state == "truncated")
    #expect(EngineLibraryDiscovery.scan(existing: [], folders: [.init(id: "scan", path: scan.path)], maxEntries: 1).folders.first?.state == "truncated")
  }

  @Test func nativeValidationAndStaleScanDiscard() async throws {
    for folders in [[EngineLibraryFolder(id: "a", path: "/")], [EngineLibraryFolder(id: "../bad", path: "/valid")], [.init(id: "a", path: "relative")], [.init(id: "a", path: "/a/../b")], [.init(id: "a", path: "/a"), .init(id: "b", path: "/a/")]] {
      #expect(throws: CoreFailure.self) { try EngineLibraryFolder.validate(folders) }
    }
    let probe = FolderScanProbe()
    var options = EngineOptions(); options.home = "/nonexistent"; options.libraryFolders = [.init(id: "old", path: "/old")]
    let host = EngineModelHost(governor: EngineGovernor(observeSystem: false), options: options, scanCatalog: { await probe.scan($0) })
    let scan = Task { await host.models() }
    for _ in 0..<500 { if await probe.started { break }; try await Task.sleep(for: .milliseconds(2)) }
    #expect(await probe.started)
    options.libraryFolders = [.init(id: "new", path: "/new")]
    try await host.configure(options)
    await probe.resume()
    #expect(await scan.value.map(\.id) == ["new"])
    #expect(await host.models().map(\.id) == ["new"])
  }

  /// Callers that need the catalog while a scan runs share that scan (engine-perf 2026-10-24: the
  /// startup scan and a first control `load` used to scan the same folders twice, concurrently).
  @Test func concurrentCatalogReadersShareOneInFlightScan() async throws {
    let probe = CountingScanProbe()
    var options = EngineOptions(); options.home = "/nonexistent"
    let host = EngineModelHost(governor: EngineGovernor(observeSystem: false), options: options, scanCatalog: { await probe.scan($0) })
    let first = Task { await host.models() }
    for _ in 0..<500 { if await probe.scans == 1 { break }; try await Task.sleep(for: .milliseconds(2)) }
    let second = Task { await host.models() }
    let third = Task { await host.entry("m") }
    try await Task.sleep(for: .milliseconds(50))
    #expect(await probe.scans == 1)
    await probe.resumeAll()
    #expect(await first.value.map(\.id) == ["m"])
    #expect(await second.value.map(\.id) == ["m"])
    #expect(await third.value?.id == "m")
    #expect(await probe.scans == 1)
    // A refresh still scans again.
    let refreshed = Task { await host.models(refresh: true) }
    for _ in 0..<500 { if await probe.scans == 2 { break }; try await Task.sleep(for: .milliseconds(2)) }
    await probe.resumeAll()
    #expect(await refreshed.value.map(\.id) == ["m"])
    #expect(await probe.scans == 2)
  }

  @Test func realAddedRootLoadsGeneratesAndRemovalRefusesResident() async throws {
    guard let path = ProcessInfo.processInfo.environment["ORVLET_ENGINE_TEST_LIBRARY_FOLDER"] else {
      print("skipped: set ORVLET_ENGINE_TEST_LIBRARY_FOLDER for real library-root generation")
      return
    }
    var options = EngineOptions(); options.home = "/nonexistent"; options.idleUnloadSeconds = 0
    options.libraryFolders = [.init(id: "offline", path: "/nonexistent-volume"), .init(id: "real", path: path)]
    let host = EngineModelHost(governor: EngineGovernor(observeSystem: false), options: options)
    let entry = try #require(await host.models().first(where: { $0.kind == "chat" && $0.source == "library" }))
    #expect(entry.id.hasPrefix("library/real/"))
    _ = try await host.load(entry.id)
    let result = try await host.complete(model: entry.id, messages: [.init(role: .user, content: "Reply with the word hello. /no_think")], maxTokens: 16, temperature: 0)
    #expect(!result.text.isEmpty)
    options.libraryFolders = []
    try await host.configure(options)
    do { _ = try await host.load(entry.id); Issue.record("Removed root reused a resident model") }
    catch let error as CoreFailure { #expect(error.code == "model_not_found") }
    _ = try await host.unload()
  }
}
