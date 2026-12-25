// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import MLXLLM
import MLXLMCommon
import Testing
@testable import OrvletEngine

/// Row 2143: a hybrid model's attention keys/values **and** its recurrent state (the Gated DeltaNet
/// layers' `MambaCache`) are written to the SSD cold tier, and a later engine restores both and reuses
/// the prefix (specs/orvlet-engine-hybrid-ssd-prefix-cache-row-2143.md). The deterministic proof runs
/// the real persistence codec and reuse store on a tiny random-weight Qwen3.5 network; the restart is a
/// second store, host and admission on the same state directory, as in the other persistence tests.
@Suite(.serialized) struct NativeHybridColdCacheRow2143Tests {
  init() { MetalLibraryAnchor.register }

  static let partition = PromptCachePartition(key: "row2143", salt: nil)
  static let key = "tiny/upstream/fixed-boundary-v4"

  /// A hybrid cache with recurrent state and attention keys, and the boundary row that describes it.
  private static func hybridEntry(_ model: any LanguageModel, prompt: [Int], store reuse: NativePromptReuse,
    governor: EngineGovernor) throws -> (tokens: [Int], boundary: NativePromptBoundaryRow) {
    let turn = try NativeRecurrentPromptCheckpointsTests.turn(model, prompt: prompt, generate: 4)
    let kept = try #require(turn.recorder.checkpoints)
    try #require(kept.rewindToEnd(turn.cache))
    let admission = reuse.begin(partition: partition)
    _ = reuse.take(admission: admission, key: Self.key, partition: partition, prompt: prompt)
    try #require(reuse.stage(admission: admission, key: Self.key, partition: partition, prompt: prompt,
      cache: turn.cache, boundary: turn.boundary.captured, recurrent: kept))
    try #require(reuse.commit(reserve: CacheAndReasoningTests.reserve(governor)))
    let boundary = try #require(reuse.retained(partition)?.boundary)
    return (prompt, boundary)
  }

  @Test func aHybridSnapshotRestoresAndItsPrefixIsReusedByALaterHost() async throws {
    let model = try NativeRecurrentPromptCheckpointsTests.tinyModel()
    let state = FileManager.default.temporaryDirectory.appendingPathComponent("orvlet-hybrid-\(UUID().uuidString)",
      isDirectory: true)
    try FileManager.default.createDirectory(at: state, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: state) }
    let governor = EngineGovernor(observeSystem: false)
    let store = AutomaticPromptCacheStore(stateDirectory: state)
    let context = NativeAutomaticPromptCache.Context(store: store, core: governor, cacheKey: Self.key, modelIdentity: "tiny",
      cacheMode: "upstream", cost: KVCacheCost(bytesPerToken: 4_096), contextTokens: 1_024, vocabularySize: 384)
    let prompt = NativeRecurrentPromptCheckpointsTests.prompt(96, seed: 3)

    // First engine: prefill, keep, and write the hybrid snapshot to the SSD tier.
    let first = NativePromptReuse()
    let entry = try Self.hybridEntry(model, prompt: prompt, store: first, governor: governor)
    let admission = first.begin(partition: Self.partition)
    let saved = await NativeAutomaticPromptCache.persist(context: context, partition: Self.partition,
      admission: admission, entry: first.retained(Self.partition), reuse: first)
    #expect(saved, "the hybrid snapshot reached the cold tier")
    #expect(try store.existing(context.identity(partition: Self.partition, role: .main)) != nil)

    // Second engine (a restart): a fresh store, host and admission on the same directory.
    let second = NativePromptReuse()
    let secondAdmission = second.begin(partition: Self.partition)
    let followUp = prompt + NativeRecurrentPromptCheckpointsTests.prompt(24, seed: 11).map { $0 + 1 }
    let schedule = try #require(NativePromptSchedule.forModel(model, tokens: followUp.count,
      prefill: NativeRecurrentPromptCheckpointsTests.prefill))
    let restored = await NativeAutomaticPromptCache.restore(context: context, role: .main, partition: Self.partition,
      admission: secondAdmission, prompt: followUp, schedule: schedule, reuse: second)
    #expect(restored, "the hybrid snapshot installed as a checkpointed entry")
    #expect(second.retainsRecurrentCheckpoints(Self.partition), "the restored entry carries the recurrent state")
    #expect(second.retainedDFlash(Self.partition) == nil, "a plain route's snapshot carries no DFlash 2 tail")

    let reused = try #require(second.take(admission: secondAdmission, key: Self.key, partition: Self.partition,
      prompt: followUp, schedule: schedule))
    #expect(reused.tokens == prompt.count,
      "the follow-up reuses the whole restored prompt (\(reused.tokens) of \(prompt.count))")
    // Attention keys/values and every recurrent layer sit at the restored prompt's end.
    let layers = try #require(NativeRecurrentCheckpoints.recurrentLayers(reused.cache))
    let recurrent = Set(layers)
    #expect(reused.cache.indices.filter { !recurrent.contains($0) }.allSatisfy { reused.cache[$0].offset == prompt.count })
    #expect(layers.allSatisfy { reused.cache[$0].offset == prompt.count })
    #expect(entry.tokens == prompt, "the snapshot holds the prompt it was saved at")
  }

  /// Row 2143 (DFlash 2 drafter ring): a DFlash 2 entry's retained target-feature tail is written with
  /// its cold snapshot and restored into a later engine's entry bit for bit, so the restarted route
  /// slices the drafter's window tail exactly as it would from a hot entry.
  @Test func aDFlashEntrysFeatureTailSurvivesARestart() async throws {
    let model = try NativeRecurrentPromptCheckpointsTests.tinyModel()
    let state = FileManager.default.temporaryDirectory.appendingPathComponent("orvlet-dflash-\(UUID().uuidString)",
      isDirectory: true)
    try FileManager.default.createDirectory(at: state, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: state) }
    let governor = EngineGovernor(observeSystem: false)
    let store = AutomaticPromptCacheStore(stateDirectory: state)
    let key = Self.key + "/draft:dflash-row2143"
    let context = NativeAutomaticPromptCache.Context(store: store, core: governor, cacheKey: key, modelIdentity: "tiny",
      cacheMode: "upstream", cost: KVCacheCost(bytesPerToken: 4_096), contextTokens: 1_024, vocabularySize: 384)
    let prompt = NativeRecurrentPromptCheckpointsTests.prompt(96, seed: 3)
    let turn = try NativeRecurrentPromptCheckpointsTests.turn(model, prompt: prompt, generate: 4)
    let kept = try #require(turn.recorder.checkpoints)
    try #require(kept.rewindToEnd(turn.cache))
    MLXRandom.seed(2143)
    let rows = 40
    let features = MLXRandom.normal([rows, 24]).asType(.bfloat16)
    eval(features)

    // First engine: a DFlash 2 turn keeps the prompt with its feature tail and saves it.
    let first = NativePromptReuse()
    let admission = first.begin(partition: Self.partition)
    _ = first.take(admission: admission, key: key, partition: Self.partition, prompt: prompt)
    try #require(first.stage(admission: admission, key: key, partition: Self.partition, prompt: prompt,
      cache: turn.cache, boundary: turn.boundary.captured, recurrent: kept,
      dflash: .init(features: features, featureStart: prompt.count - rows)))
    try #require(first.commit(reserve: CacheAndReasoningTests.reserve(governor)))
    let saveAdmission = first.begin(partition: Self.partition)
    let saved = await NativeAutomaticPromptCache.persist(context: context, partition: Self.partition,
      admission: saveAdmission, entry: first.retained(Self.partition), reuse: first)
    #expect(saved, "the DFlash 2 snapshot reached the cold tier")

    // Second engine (a restart): the restored entry carries the same tail, bit for bit.
    let second = NativePromptReuse()
    let secondAdmission = second.begin(partition: Self.partition)
    let schedule = try #require(NativePromptSchedule.forModel(model, tokens: prompt.count,
      prefill: NativeRecurrentPromptCheckpointsTests.prefill))
    let restored = await NativeAutomaticPromptCache.restore(context: context, role: .main, partition: Self.partition,
      admission: secondAdmission, prompt: prompt, schedule: schedule, reuse: second)
    #expect(restored, "the DFlash 2 snapshot installed after the restart")
    let tail = try #require(second.retainedDFlash(Self.partition), "the restored entry keeps the drafter ring source")
    #expect(tail.featureStart == prompt.count - rows)
    #expect(tail.features.shape == features.shape && tail.features.dtype == features.dtype)
    #expect(MLX.all(tail.features .== features).item(Bool.self), "the persisted feature rows are bit-identical")
    let prefix = try #require(second.take(admission: secondAdmission, key: key, partition: Self.partition,
      prompt: prompt, schedule: schedule))
    #expect(prefix.dflash?.featureStart == prompt.count - rows, "the route's take hands the tail on")
  }

  @Test func anUnqualifiedLayoutIsNotInstalledAsAHybridEntry() throws {
    let governor = EngineGovernor(observeSystem: false)
    let reuse = NativePromptReuse()
    let partition = Self.partition
    let admission = reuse.begin(partition: partition)
    _ = reuse.take(admission: admission, key: Self.key, partition: partition, prompt: [1, 2, 3])
    let boundary = CacheAndReasoningTests.boundary(tokens: 3)
    // Quantized keys are not a qualified hybrid layout, and a cache without recurrent state is not one
    // either; both are refused, so nothing can be resumed from them.
    let quantized: [KVCache] = [QuantizedKVCache(groupSize: 64, bits: 8), MambaCache()]
    #expect(!reuse.installRestoredHybrid(key: Self.key, partition: partition, tokens: [1, 2, 3], cache: quantized,
      boundary: boundary, lease: try CacheAndReasoningTests.reserve(governor)(3, 0), admission: admission))
    let plain: [KVCache] = [KVCacheSimple(), KVCacheSimple()]
    #expect(!reuse.installRestoredHybrid(key: Self.key, partition: partition, tokens: [1, 2, 3], cache: plain,
      boundary: boundary, lease: try CacheAndReasoningTests.reserve(governor)(3, 0), admission: admission))
    #expect(!reuse.retainsRecurrentCheckpoints(partition))
  }

  /// A `qwen3_5_moe`-style hybrid cache whose attention layers are asymmetric KV, beside one Gated
  /// DeltaNet layer. Deterministic state, so the round-trip must be bit-identical.
  private static func asymmetricHybridCache(rows: Int) throws -> [KVCache] {
    let asym = NativeAsymmetricKVCache(keyBits: 8, valueBits: 8, valueQuantMode: .affine, groupSize: 64)
    asym.append(keys: MLXRandom.normal([1, 2, rows, 64]).asType(.float16),
      values: MLXRandom.normal([1, 2, rows, 64]).asType(.float16))
    #expect(asym.offset == rows)
    let mamba = MambaCache()
    mamba.state = [MLXRandom.normal([1, rows, 16]).asType(.float32), MLXRandom.normal([1, 2, 16]).asType(.float32)]
    mamba.offset = rows
    return [asym, mamba]
  }

  @Test func anAsymmetricAttentionLayoutQualifiesForHybridReuse() throws {
    let cache = try Self.asymmetricHybridCache(rows: 6)
    // The asymmetric KV layer is attention; the MambaCache is the recurrent layer.
    #expect(NativeRecurrentCheckpoints.recurrentLayers(cache) == [1])
    #expect(NativeRecurrentCheckpoints.recurrentLayers([NativeAsymmetricKVCache(keyBits: 8, valueBits: 8), MambaCache()]) == [1])
    // Without a recurrent layer (or without attention) nothing qualifies.
    #expect(NativeRecurrentCheckpoints.recurrentLayers([NativeAsymmetricKVCache(keyBits: 8, valueBits: 8),
      NativeAsymmetricKVCache(keyBits: 8, valueBits: 8)]) == nil)
    #expect(NativeRecurrentCheckpoints.recurrentLayers([MambaCache(), MambaCache()]) == nil)
  }

  @Test func anAsymmetricHybridCacheRoundTripsBitIdenticallyThroughTheCodec() throws {
    MLXRandom.seed(2143)
    let cache = try Self.asymmetricHybridCache(rows: 7)
    let layout = try NativeCachePersistenceCodec.layout(cache)
    let encoded = try NativeCachePersistenceCodec.encode(cache, compression: .none)
    let restored = try NativeCachePersistenceCodec.decode(encoded.carriers, metadata: encoded.metadata,
      compression: .none, expectedLayout: layout)
    #expect(restored.count == cache.count)
    #expect(restored[0] is NativeAsymmetricKVCache && restored[1] is MambaCache)
    for index in cache.indices {
      #expect(restored[index].offset == cache[index].offset, "layer \(index) offset")
      let before = cache[index].state, after = restored[index].state
      #expect(before.count == after.count, "layer \(index) state count")
      for (slot, (x, y)) in zip(before, after).enumerated() {
        eval(x, y)
        #expect(x.shape == y.shape && x.dtype == y.dtype, "layer \(index) slot \(slot) geometry")
        #expect(MLX.all(x .== y).item(Bool.self), "layer \(index) slot \(slot) differs")
      }
    }
    // The asymmetric cache's storage layout (precision, mode, rotation seed) survives as identity.
    #expect((restored[0] as! NativeAsymmetricKVCache).keyBits == 8
      && (restored[0] as! NativeAsymmetricKVCache).valueBits == 8)
  }
}
