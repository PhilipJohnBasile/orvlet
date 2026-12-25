// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import CryptoKit
import Foundation
import MLX
import MLXLMCommon
import Testing
@testable import OrvletEngine

/// Persisted MLX key/value caches are bound to the runtime and build that wrote them (row 1540;
/// specs/orvlet-engine-cache-and-reasoning.md, "Runtime identity of persisted caches"). A saved slot
/// from another build, or one that never recorded its runtime, is refused and preserved; an automatic
/// cold snapshot from another build is a miss and is removed.
@Suite(.serialized) struct NativePromptCacheRuntimeTests {
  init() { MetalLibraryAnchor.register }

  private static let tokens = [7, 11, 13, 17, 19, 23]
  private static let cacheKey = "model/upstream/policy/row-1540"

  @Test func theIdentityNamesTheBoundRevisionsAndThisImagesLinkerUUID() throws {
    let identity = NativePromptCacheRuntime.identity
    #expect(identity.hasPrefix(NativeEmbeddingRuntime.mlx + "/build-"))
    let build = NativePromptCacheRuntime.buildIdentity
    #expect(!build.hasPrefix("process-"), "the engine image has an LC_UUID")
    #expect(UUID(uuidString: build) != nil && build == build.lowercased())
    #expect(NativePromptCacheRuntime.imageUUID(#dsohandle) == build, "tests link the engine code into the same image")
    #expect(NativePromptCacheRuntime.identity == identity, "stable within a process")
  }

  @Test func aSavedSlotRecordsTheRuntimeAndOnlyThatRuntimeRestoresIt() throws {
    let root = FileManager.default.temporaryDirectory.appendingPathComponent("orvlet-slot-runtime-\(UUID().uuidString)")
    defer { try? FileManager.default.removeItem(at: root) }
    let slots = PromptCacheSlots(stateDirectory: root)
    _ = try slots.save(name: "current", cache: CacheAndReasoningTests.cache(6),
      metadata: ["orvlet.tokenCount": "6", "orvlet.modelId": "m"], estimatedBytes: 6 * 16)
    let current = PromptCacheSlots.readMetadata(try slots.file("current"))
    #expect(current[NativePromptCacheRuntime.metadataKey] == NativePromptCacheRuntime.identity)
    try NativePromptCacheRuntime.requireCurrent(current, slot: "current")

    // A slot written before slots recorded their runtime (what an earlier engine build wrote), and
    // one from another build: both refused with 409 and left byte-for-byte unchanged.
    let legacy = try slots.file("legacy")
    try savePromptCache(url: legacy, cache: CacheAndReasoningTests.cache(6),
      metadata: ["orvlet.format": PromptCacheSlots.formatVersion, "orvlet.tokenCount": "6"])
    let other = try slots.file("other")
    try savePromptCache(url: other, cache: CacheAndReasoningTests.cache(6),
      metadata: ["orvlet.format": PromptCacheSlots.formatVersion, "orvlet.tokenCount": "6",
        NativePromptCacheRuntime.metadataKey: NativeEmbeddingRuntime.mlx + "/build-00000000-0000-0000-0000-000000000000"])
    for (name, url, text) in [("legacy", legacy, "did not record its runtime"), ("other", other, "another engine build")] {
      let before = try Data(contentsOf: url)
      do {
        try NativePromptCacheRuntime.requireCurrent(PromptCacheSlots.readMetadata(url), slot: name)
        Issue.record("\(name) was accepted")
      } catch let failure as EngineAPIFailure {
        #expect(failure.status == 409 && failure.message.contains(text) && failure.message.contains("preserved unchanged"))
      }
      #expect(try Data(contentsOf: url) == before)
    }
  }

  @Test func anAutomaticSnapshotFromAnotherBuildIsAMissAndIsRemoved() async throws {
    let state = FileManager.default.temporaryDirectory
      .appendingPathComponent("orvlet-cold-runtime-\(UUID().uuidString)", isDirectory: true)
    try FileManager.default.createDirectory(at: state, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: state) }
    let store = AutomaticPromptCacheStore(stateDirectory: state)
    let governor = EngineGovernor(observeSystem: false)
    let partition = PromptCachePartition(key: "runtime-1540", salt: nil)
    let writer = context(store, governor: governor, runtime: "runtime-a/build-1")

    #expect(await persist(writer, partition: partition, governor: governor))
    #expect(try store.existing(writer.identity(partition: partition, role: .main)) != nil)
    #expect(await restore(writer, partition: partition), "the writing runtime restores its own snapshot")

    #expect(await persist(writer, partition: partition, governor: governor))
    let rebuilt = context(store, governor: governor, runtime: "runtime-a/build-2")
    #expect(!(await restore(rebuilt, partition: partition)), "another build never installs the snapshot")
    #expect(try store.existing(rebuilt.identity(partition: partition, role: .main)) == nil, "the stale snapshot is removed")
    #expect(context(store, governor: governor).runtime == NativePromptCacheRuntime.identity, "the engine writes its own identity by default")
  }

  private func context(_ store: AutomaticPromptCacheStore, governor: EngineGovernor,
    runtime: String = NativePromptCacheRuntime.identity) -> NativeAutomaticPromptCache.Context {
    .init(store: store, core: governor, cacheKey: Self.cacheKey, modelIdentity: "model-identity-1540", cacheMode: "upstream",
      cost: KVCacheCost(bytesPerToken: 1_024), contextTokens: 128, vocabularySize: 16, runtime: runtime)
  }

  private func persist(_ context: NativeAutomaticPromptCache.Context, partition: PromptCachePartition,
    governor: EngineGovernor) async -> Bool {
    let reuse = NativePromptReuse()
    let admission = reuse.begin(partition: partition)
    _ = reuse.take(admission: admission, key: Self.cacheKey, partition: partition, prompt: Self.tokens)
    _ = reuse.stage(admission: admission, key: Self.cacheKey, partition: partition, prompt: Self.tokens,
      cache: CacheAndReasoningTests.cache(Self.tokens.count), boundary: CacheAndReasoningTests.boundary(tokens: Self.tokens.count))
    _ = reuse.commit(reserve: CacheAndReasoningTests.reserve(governor))
    return await NativeAutomaticPromptCache.persist(context: context, partition: partition,
      admission: admission, entry: reuse.retained(partition), reuse: reuse)
  }

  private func restore(_ context: NativeAutomaticPromptCache.Context, partition: PromptCachePartition) async -> Bool {
    let reuse = NativePromptReuse()
    let admission = reuse.begin(partition: partition)
    return await NativeAutomaticPromptCache.restore(context: context, role: .main, partition: partition,
      admission: admission, prompt: Self.tokens, schedule: NativePromptSchedule.standard(tokens: Self.tokens.count),
      reuse: reuse)
  }
}
