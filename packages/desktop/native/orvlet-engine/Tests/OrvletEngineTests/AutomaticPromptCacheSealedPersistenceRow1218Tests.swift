// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import CryptoKit
import Foundation
import MLX
import MLXLMCommon
import Testing
@testable import OrvletEngine

/// Sealed cold-tier persistence and restore with real MLX arrays (no model): the payload never
/// reaches the disk in plaintext, the current key and identity restore identical arrays, and every
/// other key, identity or a changed byte installs nothing (specs/orvlet-engine-cache-and-reasoning.md,
/// "Encrypted cold snapshots").
@Suite(.serialized) struct AutomaticPromptCacheSealedPersistenceRow1218Tests {
  init() { MetalLibraryAnchor.register }

  /// Distinctive token ids: their decimal list would be visible in a plaintext snapshot's metadata.
  private static let tokens = [918_273, 645_501, 733_219, 402_118, 557_301, 600_127]
  private static let cacheKey = "model/upstream/policy/row-1218"

  private func sealingKey(_ id: String = "a1b2c3d4e5f60718", byte: UInt8 = 0x5a) -> PromptCacheSealingKey {
    PromptCacheSealingKey(keyId: id, key: SymmetricKey(data: Data(repeating: byte, count: 32)))!
  }

  /// One layer whose keys and values carry a recognizable float pattern.
  private func markedCache() -> [KVCache] {
    let count = Self.tokens.count * 4
    let keys = MLXArray((0..<count).map { Float($0) * 1.25 + 1218.5 }, [1, 1, Self.tokens.count, 4])
    let values = MLXArray((0..<count).map { Float($0) * -0.75 + 4096.25 }, [1, 1, Self.tokens.count, 4])
    let layer = KVCacheSimple()
    _ = layer.update(keys: keys, values: values)
    return [layer]
  }

  private func makeStore() throws -> (AutomaticPromptCacheStore, URL) {
    let state = FileManager.default.temporaryDirectory
      .appendingPathComponent("orvlet-sealed-cache-\(UUID().uuidString)", isDirectory: true)
    try FileManager.default.createDirectory(at: state, withIntermediateDirectories: true)
    return (AutomaticPromptCacheStore(stateDirectory: state), state)
  }

  private func context(_ store: AutomaticPromptCacheStore, governor: EngineGovernor, sealing: PromptCacheSealingKey?,
    model: String = "model-identity-1218", owner: String = "owner") -> NativeAutomaticPromptCache.Context {
    .init(store: store, core: governor, cacheKey: Self.cacheKey, modelIdentity: model, cacheMode: "upstream",
      cost: KVCacheCost(bytesPerToken: 1_024), contextTokens: 128, vocabularySize: 16, sealing: sealing, owner: owner)
  }

  /// Stages the marked cache as one committed request of `partition` and persists it.
  @discardableResult
  private func persist(_ context: NativeAutomaticPromptCache.Context, partition: PromptCachePartition,
    governor: EngineGovernor, hooks: NativeAutomaticPromptCache.PersistenceHooks? = nil) async -> (Bool, [KVCache]) {
    let reuse = NativePromptReuse()
    let cache = markedCache()
    let admission = reuse.begin(partition: partition)
    _ = reuse.take(admission: admission, key: Self.cacheKey, partition: partition, prompt: Self.tokens)
    _ = reuse.stage(admission: admission, key: Self.cacheKey, partition: partition, prompt: Self.tokens,
      cache: cache, boundary: CacheAndReasoningTests.boundary(tokens: Self.tokens.count))
    _ = reuse.commit(reserve: CacheAndReasoningTests.reserve(governor))
    let saved = await NativeAutomaticPromptCache.persist(context: context, partition: partition,
      admission: admission, entry: reuse.retained(partition), reuse: reuse, hooks: hooks)
    return (saved, cache)
  }

  /// Restores into a fresh hot store, as a new request of `partition` after an engine restart.
  private func restore(_ context: NativeAutomaticPromptCache.Context, partition: PromptCachePartition,
    role: AutomaticPromptCacheIdentity.Role = .main) async -> (Bool, [KVCache]?) {
    let reuse = NativePromptReuse()
    let admission = reuse.begin(partition: partition)
    let restored = await NativeAutomaticPromptCache.restore(context: context, role: role, partition: partition,
      admission: admission, prompt: Self.tokens, schedule: NativePromptSchedule.standard(tokens: Self.tokens.count),
      reuse: reuse)
    return (restored, reuse.retained(partition)?.cache)
  }

  private func files(_ store: AutomaticPromptCacheStore) throws -> [URL] {
    try FileManager.default.contentsOfDirectory(at: store.folder, includingPropertiesForKeys: nil)
  }

  /// Every byte pattern that identifies the payload: the token list and the arrays' raw bytes.
  private func plaintextNeedles(_ cache: [KVCache]) -> [Data] {
    let tokenList = Data(Self.tokens.map(String.init).joined(separator: ",").utf8)
    let arrays = cache[0].state.map { $0.asData(access: .copy).data.prefix(48) }
    return [tokenList, Data("orvlet.tokens".utf8)] + arrays
  }

  private func contains(_ haystack: Data, any needles: [Data]) -> Bool {
    needles.contains { haystack.range(of: $0) != nil }
  }

  @Test func plaintextControlShowsTheScanFindsThePayload() async throws {
    let (store, state) = try makeStore()
    defer { try? FileManager.default.removeItem(at: state) }
    let governor = EngineGovernor(observeSystem: false)
    let partition = PromptCachePartition(key: "row-1218-plain", salt: nil)
    let (saved, cache) = await persist(context(store, governor: governor, sealing: nil), partition: partition, governor: governor)
    #expect(saved)
    let written = try files(store)
    #expect(written.map(\.pathExtension) == ["safetensors"])
    // Row 2237: a plain key/value snapshot is a manifest over content-keyed block files; the
    // payload lives in the shared block folder.
    let blocks = (try? FileManager.default.contentsOfDirectory(
      at: NativeColdKVBlocks.folder(for: written[0]), includingPropertiesForKeys: nil)) ?? []
    #expect(!blocks.isEmpty)
    let payload = try ([written[0]] + blocks).map { try Data(contentsOf: $0) }
    #expect(payload.contains { contains($0, any: plaintextNeedles(cache)) },
      "the same scan finds the payload in the plaintext blocks")
  }

  @Test func sealedSnapshotHasNoPlaintextOnDiskAndRestoresIdenticalArrays() async throws {
    let (store, state) = try makeStore()
    defer { try? FileManager.default.removeItem(at: state) }
    let governor = EngineGovernor(observeSystem: false)
    let partition = PromptCachePartition(key: "row-1218-sealed", salt: nil)
    let sealedContext = context(store, governor: governor, sealing: sealingKey())
    // Scan the scratch file too, after it is written and before it is renamed into place.
    let scratchClean = ManagedFlag()
    var needles: [Data] = []
    needles = plaintextNeedles(markedCache())
    let captured = needles
    let hooks = NativeAutomaticPromptCache.PersistenceHooks(afterWrite: { _ in
      let names = (try? FileManager.default.contentsOfDirectory(at: store.folder, includingPropertiesForKeys: nil)) ?? []
      let scratch = names.filter { $0.lastPathComponent.hasPrefix(".tmp-") }
      scratchClean.set(!scratch.isEmpty && scratch.allSatisfy { url in
        guard let bytes = try? Data(contentsOf: url) else { return false }
        return !captured.contains { bytes.range(of: $0) != nil } && url.pathExtension == "sealed"
      })
    })
    let (saved, original) = await persist(sealedContext, partition: partition, governor: governor, hooks: hooks)
    #expect(saved)
    #expect(scratchClean.value, "the scratch file is already sealed before its rename")
    let written = try files(store)
    #expect(written.count == 1 && written[0].pathExtension == "sealed")
    let bytes = try Data(contentsOf: written[0])
    #expect(!contains(bytes, any: plaintextNeedles(original)), "no token id list, metadata or array bytes on disk")
    #expect(PromptCacheSnapshotSeal.keyId(of: written[0]) == "a1b2c3d4e5f60718")

    let (restored, cache) = await restore(sealedContext, partition: partition)
    #expect(restored)
    let restoredState = try #require(cache?.first?.state)
    let originalState = original[0].state
    #expect(restoredState.count == originalState.count)
    for (lhs, rhs) in zip(restoredState, originalState) {
      #expect(lhs.shape == rhs.shape && lhs.dtype == rhs.dtype)
      #expect(lhs.asData(access: .copy).data == rhs.asData(access: .copy).data, "bit-identical arrays")
    }
    #expect(cache?.first?.offset == Self.tokens.count)
  }

  @Test func anotherKeyOwnerModelPartitionRoleOrAChangedByteInstallsNothing() async throws {
    let governor = EngineGovernor(observeSystem: false)
    let partition = PromptCachePartition(key: "row-1218-foreign", salt: nil)
    let other = PromptCachePartition(key: "row-1218-other", salt: nil)

    // Each case starts from a fresh store holding one valid sealed snapshot.
    func seeded() async throws -> (AutomaticPromptCacheStore, URL, URL) {
      let (store, state) = try makeStore()
      _ = await persist(context(store, governor: governor, sealing: sealingKey()), partition: partition, governor: governor)
      return (store, state, try files(store)[0])
    }

    var outcomes: [String: (restored: Bool, fileLeft: Bool)] = [:]
    func check(_ name: String, context: NativeAutomaticPromptCache.Context, partition target: PromptCachePartition,
      role: AutomaticPromptCacheIdentity.Role = .main,
      prepare: (AutomaticPromptCacheStore, URL) throws -> Void = { _, _ in }) async throws {
      let (store, state, _) = try await seeded()
      defer { try? FileManager.default.removeItem(at: state) }
      let rebound = NativeAutomaticPromptCache.Context(store: store, core: governor, cacheKey: context.cacheKey,
        modelIdentity: context.modelIdentity, cacheMode: context.cacheMode, cost: context.cost,
        contextTokens: context.contextTokens, vocabularySize: context.vocabularySize, sealing: context.sealing,
        owner: context.owner)
      try prepare(store, try files(store)[0])
      let (restored, cache) = await restore(rebound, partition: target, role: role)
      outcomes[name] = (restored && cache != nil, !(try files(store)).isEmpty)
    }
    let base = context(AutomaticPromptCacheStore(stateDirectory: FileManager.default.temporaryDirectory), governor: governor,
      sealing: sealingKey())

    try await check("same id, another key", context: context(base.store, governor: governor, sealing: sealingKey(byte: 0x5b)), partition: partition)
    try await check("another key id", context: context(base.store, governor: governor, sealing: sealingKey("0000000000000001")), partition: partition)
    try await check("another owner", context: context(base.store, governor: governor, sealing: sealingKey(), owner: "key:gateway-caller"), partition: partition)
    try await check("another model", context: context(base.store, governor: governor, sealing: sealingKey(), model: "model-identity-other"), partition: partition)
    // A snapshot moved under another partition's or role's name keeps its original binding.
    try await check("renamed to another partition", context: base, partition: other) { store, file in
      let target = try store.fileURL(for: base.identity(partition: other, role: .main))
      try FileManager.default.moveItem(at: file, to: target)
    }
    try await check("renamed to the draft role", context: base, partition: partition, role: .draft) { store, file in
      let draftName = try store.fileURL(for: base.identity(partition: partition, role: .draft))
      try FileManager.default.moveItem(at: file, to: draftName)
    }
    try await check("one changed ciphertext byte", context: base, partition: partition) { _, file in
      var bytes = try Data(contentsOf: file)
      bytes[PromptCacheSnapshotSeal.headerBytes + 3] ^= 0x01
      try bytes.write(to: file)
    }
    try await check("a plaintext file under the sealed name", context: base, partition: partition) { _, file in
      try Data("{\"__metadata__\": {}}".utf8).write(to: file)
    }

    for (name, outcome) in outcomes {
      #expect(!outcome.restored, "\(name): nothing is installed")
    }
    #expect(outcomes.count == 8)
    // Failed authentication removes the unusable file (a cache miss, never an error to the request).
    for name in ["same id, another key", "another key id", "another owner", "another model", "one changed ciphertext byte"] {
      #expect(outcomes[name]?.fileLeft == false, "\(name): the unusable snapshot is removed")
    }
  }

  @Test func requiredSealingWithoutAKeyNeitherWritesNorReads() async throws {
    let (store, state) = try makeStore()
    defer { try? FileManager.default.removeItem(at: state) }
    let governor = EngineGovernor(observeSystem: false)
    let partition = PromptCachePartition(key: "row-1218-keyless", salt: nil)
    // Seed a sealed snapshot with the key, then drop the key: the engine has no context at all.
    _ = await persist(context(store, governor: governor, sealing: sealingKey()), partition: partition, governor: governor)
    let engine = NativeMLXEngine(core: governor, promptReuse: true, automaticPromptCacheStore: store,
      automaticPromptCachePersistenceEnabled: true,
      automaticPromptCacheSealing: AutomaticPromptCacheSealing(required: true, key: nil))
    #expect(await engine.automaticPromptCacheUsableForTesting == false)
    try await engine.configureAutomaticPromptCachePersistence(true, store: store,
      sealing: AutomaticPromptCacheSealing(required: true, key: sealingKey()))
    #expect(await engine.automaticPromptCacheUsableForTesting == true)
    #expect(try files(store).count == 1, "configuring the key alone never removes the current key's snapshot")
  }

  @Test func modeAndKeyChangesWipeOnlyTheOtherSnapshots() async throws {
    let (store, state) = try makeStore()
    defer { try? FileManager.default.removeItem(at: state) }
    let governor = EngineGovernor(observeSystem: false)
    let partition = PromptCachePartition(key: "row-1218-modes", salt: nil)
    _ = await persist(context(store, governor: governor, sealing: nil), partition: partition, governor: governor)
    _ = await persist(context(store, governor: governor, sealing: sealingKey()), partition: PromptCachePartition(key: "row-1218-modes-2", salt: nil), governor: governor)
    _ = await persist(context(store, governor: governor, sealing: sealingKey("1111111111111111", byte: 1)),
      partition: PromptCachePartition(key: "row-1218-modes-3", salt: nil), governor: governor)
    #expect(try files(store).count == 3)

    // Sealing on with the current key: plaintext and the other key's snapshots are wiped.
    let receipt = try store.wipe(partition: nil, kind: .plaintext)
    #expect(receipt.files == 1 && receipt.verifiedZero == 1)
    _ = try store.wipe(partition: nil, kind: .sealed, keepingSealedKeyId: "a1b2c3d4e5f60718")
    let left = try files(store)
    #expect(left.count == 1 && PromptCacheSnapshotSeal.keyId(of: left[0]) == "a1b2c3d4e5f60718")
    // Sealing off: the sealed snapshot goes too.
    _ = try store.wipe(partition: nil, kind: .sealed)
    #expect(try files(store).isEmpty)
  }
}

private final class ManagedFlag: @unchecked Sendable {
  private let lock = NSLock()
  private var flag = false
  var value: Bool { lock.withLock { flag } }
  func set(_ value: Bool) { lock.withLock { flag = value } }
}
