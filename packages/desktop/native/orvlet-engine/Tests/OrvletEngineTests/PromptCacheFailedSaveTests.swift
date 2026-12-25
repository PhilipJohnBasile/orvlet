// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import Testing
@testable import OrvletEngine

/// A failed cold-tier save is never recorded as saved (specs/orvlet-engine-cache-and-reasoning.md,
/// "Failed cold-tier saves"). The real-weight test needs ORVLET_ENGINE_TEST_LIBRARY_FOLDER
/// (Qwen3-0.6B-4bit).
@Suite(.serialized) struct PromptCacheFailedSaveTests {
  init() { MetalLibraryAnchor.register }

  final class Reasons: @unchecked Sendable {
    private let lock = NSLock()
    private var storage: [String] = []
    func add(_ reason: String) { lock.withLock { storage.append(reason) } }
    var all: [String] { lock.withLock { storage } }
  }

  /// Free space that reads as plentiful until `afterCalls` reads, then as exhausted: a disk that fills
  /// while the snapshot is being written.
  final class FillingDisk: @unchecked Sendable {
    private let lock = NSLock()
    private var calls = 0
    private let afterCalls: Int
    init(afterCalls: Int) { self.afterCalls = afterCalls }
    func available() -> Int64 {
      lock.withLock { calls += 1; return calls > afterCalls ? 10 : Int64(100) << 30 }
    }
  }

  private func fixture(disk: FillingDisk?) throws -> (AutomaticPromptCacheStore, URL, NativeAutomaticPromptCache.Context, NativePromptReuse,
    PromptCachePartition, NativePromptReuse.Admission) {
    let state = FileManager.default.temporaryDirectory.appendingPathComponent("orvlet-failed-save-\(UUID().uuidString)", isDirectory: true)
    try FileManager.default.createDirectory(at: state, withIntermediateDirectories: true)
    let store = disk.map { disk in AutomaticPromptCacheStore(stateDirectory: state, readAvailableCapacity: { _ in disk.available() }) }
      ?? AutomaticPromptCacheStore(stateDirectory: state)
    let governor = EngineGovernor(observeSystem: false)
    let reuse = NativePromptReuse()
    let partition = PromptCachePartition(key: "failed-save", salt: nil)
    let key = "model/upstream/policy"
    let tokens = [1, 2, 3, 4]
    let admission = reuse.begin(partition: partition)
    _ = reuse.take(admission: admission, key: key, partition: partition, prompt: tokens)
    _ = reuse.stage(admission: admission, key: key, partition: partition, prompt: tokens,
      cache: CacheAndReasoningTests.cache(tokens.count), boundary: CacheAndReasoningTests.boundary(tokens: tokens.count))
    _ = reuse.commit(reserve: CacheAndReasoningTests.reserve(governor))
    let context = NativeAutomaticPromptCache.Context(store: store, core: governor, cacheKey: key, modelIdentity: "m",
      cacheMode: "upstream", cost: KVCacheCost(bytesPerToken: 1_024), contextTokens: 128, vocabularySize: 16)
    return (store, state, context, reuse, partition, admission)
  }

  @Test func aSaveRefusedForDiskSpaceRecordsNoEntryAndIsLogged() async throws {
    let (store, state, context, reuse, partition, admission) = try fixture(disk: FillingDisk(afterCalls: 0))
    defer { try? FileManager.default.removeItem(at: state) }
    let reasons = Reasons()
    let saved = await NativeAutomaticPromptCache.persist(context: context, partition: partition, admission: admission,
      entry: reuse.retained(partition), reuse: reuse, onFailure: { reasons.add($0) })
    #expect(!saved)
    #expect(reasons.all.count == 1 && !reasons.all[0].isEmpty, "\(reasons.all)")
    #expect(try store.existing(context.identity(partition: partition, role: .main)) == nil)
    #expect(try store.list().isEmpty)
  }

  @Test func aDiskThatFillsDuringTheWriteLeavesNoEntryAndNoTemporaryFile() async throws {
    let (store, state, context, reuse, partition, admission) = try fixture(disk: FillingDisk(afterCalls: 1))
    defer { try? FileManager.default.removeItem(at: state) }
    let reasons = Reasons()
    let saved = await NativeAutomaticPromptCache.persist(context: context, partition: partition, admission: admission,
      entry: reuse.retained(partition), reuse: reuse, onFailure: { reasons.add($0) })
    #expect(!saved)
    #expect(reasons.all.count == 1, "\(reasons.all)")
    #expect(try store.existing(context.identity(partition: partition, role: .main)) == nil)
    #expect(try FileManager.default.contentsOfDirectory(atPath: store.folder.path).isEmpty)
  }

  @Test func aSaveSupersededBeforeItsRenameRecordsNoEntryAndIsLogged() async throws {
    let (store, state, context, reuse, partition, admission) = try fixture(disk: nil)
    defer { try? FileManager.default.removeItem(at: state) }
    let reasons = Reasons()
    let hooks = NativeAutomaticPromptCache.PersistenceHooks(beforeRename: { _ in _ = reuse.clear(partition) })
    let saved = await NativeAutomaticPromptCache.persist(context: context, partition: partition, admission: admission,
      entry: reuse.retained(partition), reuse: reuse, hooks: hooks, onFailure: { reasons.add($0) })
    #expect(!saved && reasons.all.count == 1, "\(reasons.all)")
    #expect(try store.existing(context.identity(partition: partition, role: .main)) == nil)
  }

  @Test func aSuccessfulSaveIsReportedSavedAndNotLogged() async throws {
    let (store, state, context, reuse, partition, admission) = try fixture(disk: nil)
    defer { try? FileManager.default.removeItem(at: state) }
    let reasons = Reasons()
    let saved = await NativeAutomaticPromptCache.persist(context: context, partition: partition, admission: admission,
      entry: reuse.retained(partition), reuse: reuse, onFailure: { reasons.add($0) })
    #expect(saved && reasons.all.isEmpty)
    #expect(try store.existing(context.identity(partition: partition, role: .main)) != nil)
  }

  private static let token = String(repeating: "7", count: 64)

  private func snapshotTokenCounts(in state: URL) -> Set<Int> {
    let folder = state.appendingPathComponent(AutomaticPromptCacheStore.folderName, isDirectory: true)
    let files = (try? FileManager.default.contentsOfDirectory(at: folder, includingPropertiesForKeys: nil)) ?? []
    return Set(files.filter { $0.pathExtension == AutomaticPromptCacheStore.fileExtension }.compactMap {
      PromptCacheSlots.readMetadata($0)["orvlet.tokenCount"].flatMap(Int.init)
    })
  }

  @Test func aLargeConversationIsSavedBeforeTheNextRequestReplacesItsSlotAndAFullDiskIsLogged() async throws {
    guard let folder = ProcessInfo.processInfo.environment["ORVLET_ENGINE_TEST_LIBRARY_FOLDER"] else {
      print("skipped: set ORVLET_ENGINE_TEST_LIBRARY_FOLDER with Qwen3-0.6B-4bit"); return
    }
    let state = FileManager.default.temporaryDirectory.appendingPathComponent("orvlet-failed-save-real-\(UUID().uuidString)", isDirectory: true)
    try FileManager.default.createDirectory(at: state, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: state) }
    var options = EngineOptions()
    options.home = "/nonexistent"
    options.libraryFolders = [.init(id: "failed-save", path: folder)]
    options.promptReuse = true
    options.stateDirectory = state.path
    options.automaticPromptCachePersistence = true
    let host = EngineModelHost(governor: EngineGovernor(observeSystem: false), options: options)
    let reasons = Reasons()
    await host.setCacheSaveFailureNotice { reasons.add($0) }
    let id = try #require(await host.models().first { $0.kind == "chat" && $0.libraryFolderId == "failed-save" }?.id)
    let server = LocalModelServer(responder: host, port: 0, accessToken: Self.token)
    try server.start()
    defer { try? server.stop() }
    _ = try await host.load(id)
    let port = UInt16(try #require(server.endpoint?.port))

    func chat(_ text: String) async throws -> Int {
      let body: [String: Any] = ["model": id, "temperature": 0, "max_tokens": 4, "prompt_cache_key": "failed-save-session",
        "orvlet_prompt_cache_eligible": true, "messages": [["role": "user", "content": text]]]
      return try await http(port, "POST", path: "/v1/chat/completions", token: Self.token,
        body: try JSONSerialization.data(withJSONObject: body), contentType: "application/json").status
    }
    let large = String(repeating: "The lighthouse keeper logged the tide, the weather and every passing ship. ", count: 200)
    let observed = Reasons()
    let poller = Task.detached {
      while !Task.isCancelled {
        for count in self.snapshotTokenCounts(in: state) { observed.add(String(count)) }
        try? await Task.sleep(for: .milliseconds(2))
      }
    }
    async let first = chat(large)
    try await Task.sleep(for: .milliseconds(50))
    async let second = chat("Say hi.")
    let (a, b) = try await (first, second)
    poller.cancel()
    #expect(a == 200 && b == 200)
    let counts = Set(observed.all.compactMap(Int.init))
    print("snapshot token counts observed on disk: \(counts.sorted()); failures logged: \(reasons.all)")
    #expect(counts.contains { $0 > 1_000 }, "the large conversation's snapshot reached disk before the next request replaced its slot")
    #expect(reasons.all.isEmpty, "no save failed in this run: \(reasons.all)")

    // A full state volume: the snapshot folder becomes a plain file, so saving cannot create it.
    let tier = state.appendingPathComponent(AutomaticPromptCacheStore.folderName)
    try? FileManager.default.removeItem(at: tier)
    FileManager.default.createFile(atPath: tier.path, contents: Data())
    #expect(try await chat(large + " Again.") == 200, "inference still succeeds when the save fails")
    print("failed save logged: \(reasons.all)")
    #expect(reasons.all.count == 1)
    var isDirectory: ObjCBool = false
    #expect(FileManager.default.fileExists(atPath: tier.path, isDirectory: &isDirectory) && !isDirectory.boolValue, "no entry was recorded")
    await host.shutdown()
  }
}
