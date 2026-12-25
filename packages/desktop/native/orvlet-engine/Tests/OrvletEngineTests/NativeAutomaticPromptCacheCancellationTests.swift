// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import Testing
@testable import OrvletEngine

private final class PersistenceBarrier: @unchecked Sendable {
  private let condition = NSCondition()
  private var entered = false
  private var released = false

  func block() {
    condition.lock()
    entered = true
    condition.broadcast()
    while !released { condition.wait() }
    condition.unlock()
  }

  private func hasEntered() -> Bool {
    condition.lock()
    defer { condition.unlock() }
    return entered
  }

  func waitUntilEntered() async throws {
    for _ in 0..<5_000 {
      if hasEntered() { return }
      try await Task.sleep(for: .milliseconds(1))
    }
    throw CoreFailure(code: "test_timeout", message: "Automatic prompt-cache persistence did not reach its barrier.")
  }

  func resume() {
    condition.lock()
    released = true
    condition.broadcast()
    condition.unlock()
  }
}

@Suite(.serialized) struct NativeAutomaticPromptCacheCancellationTests {
  init() { MetalLibraryAnchor.register }

  @Test func cancellationDuringSnapshotWriteLeavesNoColdEntry() async throws {
    let (store, state) = try makeStore()
    defer { try? FileManager.default.removeItem(at: state) }
    let governor = EngineGovernor(observeSystem: false)
    let reuse = NativePromptReuse()
    let partition = PromptCachePartition(key: "cancel-write", salt: nil)
    let key = "model/upstream/policy"
    let admission = stage(reuse, governor: governor, partition: partition, key: key)
    let context = makeContext(store: store, governor: governor, key: key, model: "model-a")
    let barrier = PersistenceBarrier()
    defer { barrier.resume() }
    let hooks = NativeAutomaticPromptCache.PersistenceHooks(afterWrite: { role in
      if role == .main { barrier.block() }
    })

    let task = Task {
      await NativeAutomaticPromptCache.persist(context: context, partition: partition,
        admission: admission, entry: reuse.retained(partition), reuse: reuse, hooks: hooks)
    }
    try await barrier.waitUntilEntered()
    task.cancel()
    barrier.resume()

    let persisted = await task.value
    #expect(!persisted)
    #expect(try store.existing(context.identity(partition: partition, role: .main)) == nil)
    #expect(try FileManager.default.contentsOfDirectory(atPath: store.folder.path).isEmpty)
  }

  @Test func cancellationAfterStagingButBeforeFirstRenameLeavesNoColdEntry() async throws {
    let (store, state) = try makeStore()
    defer { try? FileManager.default.removeItem(at: state) }
    let governor = EngineGovernor(observeSystem: false)
    let reuse = NativePromptReuse()
    let partition = PromptCachePartition(key: "cancel-before-rename", salt: nil)
    let key = "model/upstream/policy"
    let admission = stage(reuse, governor: governor, partition: partition, key: key)
    let context = makeContext(store: store, governor: governor, key: key, model: "model-a")
    let barrier = PersistenceBarrier()
    defer { barrier.resume() }
    let hooks = NativeAutomaticPromptCache.PersistenceHooks(beforeRename: { role in
      if role == .main { barrier.block() }
    })

    let task = Task {
      await NativeAutomaticPromptCache.persist(context: context, partition: partition,
        admission: admission, entry: reuse.retained(partition), reuse: reuse, hooks: hooks)
    }
    try await barrier.waitUntilEntered()
    task.cancel()
    barrier.resume()

    let persisted = await task.value
    #expect(!persisted)
    #expect(try store.existing(context.identity(partition: partition, role: .main)) == nil)
    #expect(try FileManager.default.contentsOfDirectory(atPath: store.folder.path).isEmpty)
  }

  @Test func cancellationBetweenPairHalvesRollsBackBeforeReadersCanObserveEitherHalf() async throws {
    let (store, state) = try makeStore()
    defer { try? FileManager.default.removeItem(at: state) }
    let governor = EngineGovernor(observeSystem: false)
    let main = NativePromptReuse(), draft = NativePromptReuse()
    let partition = PromptCachePartition(key: "cancel-between-halves", salt: nil)
    let key = "model/upstream/policy/draft:model-b"
    let admission = stagePair(main: main, draft: draft, governor: governor,
      partition: partition, key: key)
    let mainContext = makeContext(store: store, governor: governor, key: key, model: "model-a")
    let draftContext = makeContext(store: store, governor: governor, key: key, model: "model-b")
    let barrier = PersistenceBarrier()
    defer { barrier.resume() }
    let hooks = NativeAutomaticPromptCache.PersistenceHooks(afterMainRename: { barrier.block() })

    let task = Task {
      await NativeAutomaticPromptCache.persistPair(mainContext: mainContext, draftContext: draftContext,
        partition: partition, admission: admission, mainEntry: main.retained(partition),
        draftEntry: draft.retained(partition), mainReuse: main, draftReuse: draft, hooks: hooks)
    }
    try await barrier.waitUntilEntered()
    task.cancel()
    barrier.resume()

    let persisted = await task.value
    #expect(!persisted)
    #expect(try store.existing(mainContext.identity(partition: partition, role: .main)) == nil)
    #expect(try store.existing(draftContext.identity(partition: partition, role: .draft)) == nil)
    #expect(try FileManager.default.contentsOfDirectory(atPath: store.folder.path).isEmpty)
  }

  private func makeStore() throws -> (AutomaticPromptCacheStore, URL) {
    let state = FileManager.default.temporaryDirectory
      .appendingPathComponent("orvlet-prompt-cancel-\(UUID().uuidString)", isDirectory: true)
    try FileManager.default.createDirectory(at: state, withIntermediateDirectories: true)
    return (AutomaticPromptCacheStore(stateDirectory: state), state)
  }

  private func makeContext(store: AutomaticPromptCacheStore, governor: EngineGovernor,
    key: String, model: String) -> NativeAutomaticPromptCache.Context {
    .init(store: store, core: governor, cacheKey: key, modelIdentity: model, cacheMode: "upstream",
      cost: KVCacheCost(bytesPerToken: 1_024), contextTokens: 128, vocabularySize: 16)
  }

  private func stage(_ reuse: NativePromptReuse, governor: EngineGovernor,
    partition: PromptCachePartition, key: String) -> NativePromptReuse.Admission {
    let tokens = [1, 2, 3, 4]
    let boundary = CacheAndReasoningTests.boundary(tokens: tokens.count)
    let admission = reuse.begin(partition: partition)
    _ = reuse.take(admission: admission, key: key, partition: partition, prompt: tokens)
    _ = reuse.stage(admission: admission, key: key, partition: partition, prompt: tokens,
      cache: CacheAndReasoningTests.cache(tokens.count), boundary: boundary)
    _ = reuse.commit(reserve: CacheAndReasoningTests.reserve(governor))
    return admission
  }

  private func stagePair(main: NativePromptReuse, draft: NativePromptReuse,
    governor: EngineGovernor, partition: PromptCachePartition, key: String) -> NativePromptReuse.PairedAdmission {
    let tokens = [1, 2, 3, 4]
    let mainBoundary = CacheAndReasoningTests.boundary(tokens: tokens.count)
    let draftBoundary = CacheAndReasoningTests.boundary(tokens: tokens.count)
    let admission = NativePromptReuse.beginPaired(main: main, draft: draft, partition: partition)
    _ = NativePromptReuse.takePaired(main: main, draft: draft, key: key, partition: partition,
      prompt: tokens, admission: admission)
    _ = NativePromptReuse.stagePaired(main: main, draft: draft, key: key, partition: partition,
      prompt: tokens, mainCache: CacheAndReasoningTests.cache(tokens.count),
      draftCache: CacheAndReasoningTests.cache(tokens.count), mainBoundary: mainBoundary,
      draftBoundary: draftBoundary, admission: admission)
    _ = main.commit(reserve: CacheAndReasoningTests.reserve(governor))
    _ = draft.commit(reserve: CacheAndReasoningTests.reserve(governor))
    return admission
  }
}
