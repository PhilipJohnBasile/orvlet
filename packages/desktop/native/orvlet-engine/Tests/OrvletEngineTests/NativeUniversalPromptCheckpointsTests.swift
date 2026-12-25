// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import MLXLLM
import MLXLMCommon
import Testing
@testable import OrvletEngine

/// Pure-CPU verification suite for Phase 1 Universal Bit-Exact Prefix Checkpointing
/// (`specs/native-sampling-cache-qualification.md`, `specs/orvlet-engine-cache-and-reasoning.md`,
/// `specs/orvlet-engine-inkling-family.md`).
///
/// Every test runs inside `Device.withDefaultDevice(.cpu)` (zero Metal / zero GPU execution).
@Suite(.serialized) struct NativeUniversalPromptCheckpointsTests {

  private static func testBoundary(tokens: Int, schedule: NativePromptSchedule?) -> NativePromptBoundaryRow {
    let logits = MLXArray((0..<8).map { Float($0 + 1) * 0.25 }, [1, 1, 8])
    return NativePromptBoundaryRow(logits, vocabularySize: 8, schedule: schedule)!
  }

  private static func reserve(_ governor: EngineGovernor) -> (Int, UInt64) throws -> NativeMemoryLease {
    { tokens, extraBytes in
      try governor.reserveModelMemory(
        NativeMemoryEstimate(cacheBytes: UInt64(max(1, tokens)) * 64, overheadBytes: extraBytes),
        job: UUID().uuidString)
    }
  }

  // MARK: - 1. CachePath & Plan Classification

  @Test func cachePathWalksCompositeCacheListAndClassifiesLeavesCorrectly() throws {
    try Device.withDefaultDevice(.cpu) {
      // Pure append-only full-attention caches stay on the zero-overhead ordinary trim path (`Plan == nil`).
      let pureFull: [KVCache] = [
        KVCacheSimple(),
        NativeFlintMixedKVCache(groupSize: 32, keyBits: 8, valueBits: 4),
        NativeGlm5NextIndexedCache(),
      ]
      #expect(NativeUniversalPromptCheckpoints.Plan.inspect(pureFull) == nil)

      // Composite `CacheList` (Inkling-2 layout): SWA + conv + global + conv.
      let inklingLike: [KVCache] = [
        CacheList(Inkling2SlidingKVCache(windowSize: 16, rollbackSlack: 4), Inkling2ConvStreamCache(kernelSize: 4)),
        CacheList(KVCacheSimple(), Inkling2ConvStreamCache(kernelSize: 4)),
      ]
      let plan = try #require(NativeUniversalPromptCheckpoints.Plan.inspect(inklingLike))
      #expect(plan.appendOnlyPaths == [CachePath(layer: 1, leaf: 0)])
      #expect(plan.snapshotPaths == [
        CachePath(layer: 0, leaf: 0),
        CachePath(layer: 0, leaf: 1),
        CachePath(layer: 1, leaf: 1),
      ])
      #expect(plan.allLeafPaths.count == 4)

      // Unknown custom cache fails closed (`nil`).
      final class UnknownCustomCache: KVCache {
        var offset: Int = 0
        var maxSize: Int? { nil }
        func innerState() -> [MLXArray] { [] }
        func update(keys: MLXArray, values: MLXArray) -> (MLXArray, MLXArray) { (keys, values) }
        var state: [MLXArray] { get { [] } set {} }
        var metaState: [String] { get { [] } set {} }
        var isTrimmable: Bool { false }
        func trim(_ n: Int) -> Int { 0 }
        func makeMask(n: Int, windowSize: Int?, returnArray: Bool) -> MLXFast.ScaledDotProductAttentionMaskMode { .none }
        func copy() -> any KVCache { UnknownCustomCache() }
      }
      #expect(NativeUniversalPromptCheckpoints.Plan.inspect([KVCacheSimple(), UnknownCustomCache()]) == nil)
    }
  }

  // MARK: - 2. Inkling2SlidingKVCache Honest Trimmability & Post-Wrap Exact Snapshot

  @Test func inklingSlidingCacheReportsHonestTrimmabilityAndRestoresPostWrapOffset() throws {
    try Device.withDefaultDevice(.cpu) {
      let swa = Inkling2SlidingKVCache(windowSize: 8, rollbackSlack: 4, step: 8)
      #expect(swa.isTrimmable, "empty cache within slack is trimmable")

      // Write 4 tokens (<= rollbackSlack): still trimmable.
      let k1 = MLXArray((0..<(4 * 4)).map(Float.init), [1, 1, 4, 4])
      let v1 = MLXArray((0..<(4 * 4)).map { Float($0) * 0.5 }, [1, 1, 4, 4])
      _ = swa.update(keys: k1, values: v1)
      #expect(swa.offset == 4 && swa.isTrimmable)

      // Write 16 more tokens -> offset == 20 (> windowSize 8 and > rollbackSlack 4).
      let k2 = MLXArray((100..<(100 + 16 * 4)).map(Float.init), [1, 1, 16, 4])
      let v2 = MLXArray((200..<(200 + 16 * 4)).map(Float.init), [1, 1, 16, 4])
      _ = swa.update(keys: k2, values: v2)
      #expect(swa.offset == 20)
      #expect(!swa.isTrimmable, "past rollbackSlack must not claim unbounded exact trim")

      // Capture exact snapshot at offset 20.
      let snapshot = try #require(swa.capturePromptSnapshot(at: 20))
      let expectedWindow = try #require(swa.chronologicalKeysValues())
      let expectedK = expectedWindow.0.asArray(Float.self)
      let expectedV = expectedWindow.1.asArray(Float.self)

      // Simulate decode writing 30 more tokens (triggering periodic shift / eviction).
      for stepIdx in 0..<30 {
        let dk = MLXArray(Array(repeating: Float(500 + stepIdx), count: 4), [1, 1, 1, 4])
        let dv = MLXArray(Array(repeating: Float(600 + stepIdx), count: 4), [1, 1, 1, 4])
        _ = swa.update(keys: dk, values: dv)
      }
      #expect(swa.offset == 50)

      // Restore to offset 20: offset MUST stay 20 (never reset to local window len 12!), and tensors must match bit-for-bit.
      #expect(swa.restorePromptSnapshot(snapshot, at: 20))
      #expect(swa.offset == 20)
      let restoredWindow = try #require(swa.chronologicalKeysValues())
      #expect(restoredWindow.0.asArray(Float.self) == expectedK)
      #expect(restoredWindow.1.asArray(Float.self) == expectedV)
    }
  }

  // MARK: - 3. Inkling2ConvStreamCache Sparse Optional Slots & Stash Refusal

  @Test func inklingConvCachePreservesOptionalSlotsAndRefusesArmedVerifyStash() throws {
    try Device.withDefaultDevice(.cpu) {
      let conv = Inkling2ConvStreamCache(kernelSize: 4)
      let s0 = MLXArray((0..<6).map(Float.init), [1, 3, 2])
      let s2 = MLXArray((10..<16).map(Float.init), [1, 3, 2])
      conv[0] = s0
      conv[1] = nil
      conv[2] = s2
      conv[3] = nil
      conv.offset = 48

      // Armed verify stash must refuse capture.
      conv.stashVerifyWindow = true
      #expect(conv.capturePromptSnapshot(at: 48) == nil)
      conv.clearStashedWindows()

      let snapshot = try #require(conv.capturePromptSnapshot(at: 48))

      // Mutate all 4 slots and offset (simulating decode).
      for idx in 0..<4 {
        conv[idx] = MLXArray(Array(repeating: Float(99 + idx), count: 6), [1, 3, 2])
      }
      conv.offset = 80

      // Restore must bring back exact sparse optional slots `[non-nil, nil, non-nil, nil]` and `offset == 48`.
      #expect(conv.restorePromptSnapshot(snapshot, at: 48))
      #expect(conv.offset == 48)
      #expect(conv[0]?.asArray(Float.self) == s0.asArray(Float.self))
      #expect(conv[1] == nil)
      #expect(conv[2]?.asArray(Float.self) == s2.asArray(Float.self))
      #expect(conv[3] == nil)
    }
  }

  // MARK: - 4. RotatingKVCache Post-Wrap Snapshot & Flint O(1) Full Trim

  @Test func rotatingPostWrapAndFlintMixedSnapshotOnlyBoundedLayers() throws {
    try Device.withDefaultDevice(.cpu) {
      let rotating = RotatingKVCache(maxSize: 8, keep: 2, step: 4)
      let flintFull = NativeFlintMixedKVCache(groupSize: 32, keyBits: 8, valueBits: 4)
      let cache: [KVCache] = [rotating, flintFull]
      let plan = try #require(NativeUniversalPromptCheckpoints.Plan.inspect(cache))
      #expect(plan.appendOnlyPaths == [CachePath(layer: 1, leaf: 0)])
      #expect(plan.snapshotPaths == [CachePath(layer: 0, leaf: 0)])

      // Prefill 16 tokens (wraps `RotatingKVCache(maxSize: 8)` cleanly!).
      let k16 = MLXArray((0..<(16 * 32)).map { Float($0 % 29) * 0.1 }, [1, 1, 16, 32]).asType(.float16)
      let v16 = MLXArray((0..<(16 * 32)).map { Float(($0 + 7) % 31) * 0.1 }, [1, 1, 16, 32]).asType(.float16)
      _ = rotating.update(keys: k16, values: v16)
      _ = flintFull.updateMixed(keys: k16, values: v16)
      #expect(rotating.offset == 16 && flintFull.offset == 16)
      #expect(!rotating.isTrimmable, "wrapped RotatingKVCache is not trimmable")

      // Checkpoint MUST snapshot ONLY the rotating layer (0 bytes for the unbounded Flint mixed full layer!).
      let cp16 = try #require(NativeUniversalPromptCheckpoints.capture(cache, plan: plan, position: 16))
      #expect(cp16.snapshots.count == 1)
      #expect(cp16.snapshots[CachePath(layer: 1, leaf: 0)] == nil)
      let expectedRotK = rotating.state[0].asArray(Float16.self)
      let expectedRotV = rotating.state[1].asArray(Float16.self)
      let expectedRotMeta = rotating.metaState

      // Decode 10 more tokens (overwriting wrapped ring slots and growing Flint mixed full layer).
      for stepIdx in 0..<10 {
        let tk = MLXArray(Array(repeating: Float(stepIdx + 3), count: 32), [1, 1, 1, 32]).asType(.float16)
        let tv = MLXArray(Array(repeating: Float(stepIdx + 9), count: 32), [1, 1, 1, 32]).asType(.float16)
        _ = rotating.update(keys: tk, values: tv)
        _ = flintFull.updateMixed(keys: tk, values: tv)
      }
      #expect(rotating.offset == 26 && flintFull.offset == 26)

      // Restore to 16: full layer trimmed in O(1), wrapped rotating ring restored bit-identically.
      #expect(NativeUniversalPromptCheckpoints.restore(cache, plan: plan, to: cp16))
      #expect(rotating.offset == 16 && flintFull.offset == 16)
      #expect(rotating.metaState == expectedRotMeta)
      #expect(rotating.state[0].asArray(Float16.self) == expectedRotK)
      #expect(rotating.state[1].asArray(Float16.self) == expectedRotV)
    }
  }

  // MARK: - 5. GLM-5-Next, Windowed Naive N0.5, and DeepSeek V4 Leaves

  @Test func glm5NextNaiveWindowedAndDeepSeekV4RestoreAtomically() throws {
    try Device.withDefaultDevice(.cpu) {
      // A. GLM-5-Next indexed full attention + MambaCache
      let glmIdx = NativeGlm5NextIndexedCache()
      let mamba = MambaCache()
      let idxRows = MLXArray((0..<(12 * 4)).map(Float.init), [1, 12, 4])
      _ = glmIdx.appendIndexer(idxRows)
      _ = glmIdx.appendLatent(MLXArray((0..<(12 * 8)).map(Float.init), [1, 1, 12, 8]))
      mamba.state = [MLXArray((0..<12).map(Float.init), [1, 3, 4]), MLXArray((0..<16).map(Float.init), [1, 2, 2, 4])]
      mamba.offset = 12
      let glmCache: [KVCache] = [glmIdx, mamba]
      let glmPlan = try #require(NativeUniversalPromptCheckpoints.Plan.inspect(glmCache))
      #expect(glmPlan.appendOnlyPaths == [CachePath(layer: 0, leaf: 0)])
      #expect(glmPlan.snapshotPaths == [CachePath(layer: 1, leaf: 0)])
      let glmCP = try #require(NativeUniversalPromptCheckpoints.capture(glmCache, plan: glmPlan, position: 12))
      // Advance to 16
      _ = glmIdx.appendIndexer(MLXArray.zeros([1, 4, 4]))
      _ = glmIdx.appendLatent(MLXArray.zeros([1, 1, 4, 8]))
      mamba.state = [MLXArray.zeros([1, 3, 4]), MLXArray.zeros([1, 2, 2, 4])]
      mamba.offset = 16
      #expect(NativeUniversalPromptCheckpoints.restore(glmCache, plan: glmPlan, to: glmCP))
      #expect(glmIdx.offset == 12 && glmIdx.state[2].dim(1) == 12 && mamba.offset == 12)

      // B. Windowed Naive N0.5 (requires offset set BEFORE state so setter never traps)
      let naive = NativeNaiveN05Cache(window: 6, requiresIndexer: false)
      let nk = MLXArray((0..<(12 * 4)).map(Float.init), [1, 1, 12, 4])
      let nv = MLXArray((100..<(100 + 12 * 4)).map(Float.init), [1, 1, 12, 4])
      _ = try naive.append(keys: nk, values: nv, indexer: nil)
      #expect(naive.offset == 12)
      let naiveSnap = try #require(naive.capturePromptSnapshot(at: 12))
      let expectedNaiveK = naive.state[0].asArray(Float.self)
      // Restore into a brand-new fresh Naive N0.5 cache (offset == 0 initially — state-first would trap!).
      let freshNaive = NativeNaiveN05Cache(window: 6, requiresIndexer: false)
      #expect(freshNaive.restorePromptSnapshot(naiveSnap, at: 12))
      #expect(freshNaive.offset == 12 && freshNaive.state[0].asArray(Float.self) == expectedNaiveK)

      // C. DeepSeek V4 cache (local rotating ring + pools + incomplete buffers restored atomically)
      let dsv4 = try NativeDeepseekV4Cache(slidingWindow: 8, compressRatio: 4)
      let dk = MLXArray((0..<(10 * 8)).map(Float.init), [1, 1, 10, 8])
      let dv = MLXArray((200..<(200 + 10 * 8)).map(Float.init), [1, 1, 10, 8])
      _ = dsv4.update(keys: dk, values: dv)
      dsv4.setPooled(.compressor, value: MLXArray((0..<8).map(Float.init), [1, 2, 4]))
      dsv4.setBuffers(.compressor, kv: MLXArray((10..<18).map(Float.init), [1, 2, 4]),
        gate: MLXArray((20..<22).map(Float.init), [1, 2, 1]))
      dsv4.setPooled(.indexer, value: MLXArray((30..<38).map(Float.init), [1, 2, 4]))
      dsv4.setBuffers(.indexer, kv: MLXArray((40..<48).map(Float.init), [1, 2, 4]),
        gate: MLXArray((50..<52).map(Float.init), [1, 2, 1]))
      let dsv4Snap = try #require(dsv4.capturePromptSnapshot(at: 10))
      // Mutate and clear pools/buffers
      _ = dsv4.update(keys: MLXArray.zeros([1, 1, 6, 8]), values: MLXArray.zeros([1, 1, 6, 8]))
      dsv4.setPooled(.compressor, value: nil)
      dsv4.setBuffers(.compressor, kv: nil, gate: nil)
      dsv4.setBuffers(.indexer, kv: nil, gate: nil)
      #expect(dsv4.restorePromptSnapshot(dsv4Snap, at: 10))
      #expect(dsv4.offset == 10)
      #expect(dsv4.getPooled(.compressor)?.asArray(Float.self) == (0..<8).map(Float.init))
      #expect(dsv4.getBuffers(.compressor).kv?.asArray(Float.self) == (10..<18).map(Float.init))
      #expect(dsv4.getBuffers(.indexer).gate?.asArray(Float.self) == (50..<52).map(Float.init))
    }
  }

  // MARK: - 6. Fixed Cold Grid (`evenTail` Bug Fix) & Structural + Geometric Sparse Ladder

  @Test func fixedGridPreservesTrailingChunksAndLadderPinsSysToolsPlusGeometricRungs() throws {
    try Device.withDefaultDevice(.cpu) {
      // 19,000 tokens has `(19000 - 1) % 512 = 55 < 256`, which previously caused `evenTail: true`
      // to re-cut chunks 36 and 37 into non-512 chunks and drop BOTH `18,432` and `18,944`.
      let prefill = PrefillParameters(stepSize: 512, chunking: .remainder)
      let fixed = try #require(NativePromptSchedule.standard(tokens: 19_000, prefill: prefill, reservesFinalToken: true, evenTail: false))
      let evenCut = try #require(NativePromptSchedule.standard(tokens: 19_000, prefill: prefill, reservesFinalToken: true, evenTail: true))
      #expect(fixed.chunks.suffix(4) == [512, 512, 55, 1])
      #expect(evenCut.chunks.last == 1 && evenCut.chunks[evenCut.chunks.count - 2] != 512)

      // Tiny 1-layer CPU model to verify `preservesFixedGrid: false` vs `true` directly.
      let cfgJSON = """
        {"model_type":"qwen3_5_text","hidden_size":16,"num_hidden_layers":1,"intermediate_size":32,
         "num_attention_heads":2,"num_key_value_heads":1,"head_dim":8,"linear_num_value_heads":2,
         "linear_num_key_heads":2,"linear_key_head_dim":8,"linear_value_head_dim":8,
         "linear_conv_kernel_dim":4,"rms_norm_eps":1e-6,"vocab_size":32,"rope_theta":10000,
         "partial_rotary_factor":0.25,"max_position_embeddings":4096,"tie_word_embeddings":false,
         "full_attention_interval":4}
        """
      let cfg = try JSONDecoder().decode(Qwen35TextConfiguration.self, from: Data(cfgJSON.utf8))
      let tinyModel = Qwen35TextModel(cfg)
      #expect(NativePromptSchedule.prefill(fixed, model: tinyModel, tokens: 19_000,
        parameters: prefill, reused: false, preservesFixedGrid: false) == evenCut)
      let preserved = NativePromptSchedule.prefill(fixed, model: tinyModel, tokens: 19_000,
        parameters: prefill, reused: false, preservesFixedGrid: true)
      #expect(preserved == fixed)

      // Structural `sys+tools` pin detection + reverse geometric sparse ladder on 19,431 tokens.
      let schedule19k = try #require(NativePromptSchedule.standard(tokens: 19_431, prefill: prefill, reservesFinalToken: true))
      var tokens19k = Array(repeating: 10, count: 19_431)
      tokens19k[2_610] = 999 // end of system+tools message
      let pin = NativePromptStructuralBoundary.detect(promptTokens: tokens19k, boundaryTokenIDs: [999], step: 512)
      #expect(pin == 2_560)

      let policy = NativePromptCheckpointPolicy(maxCheckpoints: 7, structuralPin: pin)
      let wanted = policy.wantedPositions(schedule: schedule19k, step: 512)
      // Tail-1 = 18,944; Tail-2 = 18,432; geometric k=2..5 = 16,896, 14,848, 10,752, 2,560; pin = 2,560.
      #expect(wanted == [2_560, 10_752, 14_848, 16_896, 18_432, 18_944])

      // Short 140-token prompt at step=32 without pin keeps legacy `[96, 128]` (zero regressions on existing tests!).
      let shortSchedule = try #require(NativePromptSchedule.standard(tokens: 140, prefill: PrefillParameters(stepSize: 32, chunking: .remainder), reservesFinalToken: true))
      #expect(NativePromptCheckpointPolicy().wantedPositions(schedule: shortSchedule, step: 32) == [96, 128])
    }
  }

  // MARK: - 7. MARCONI Marginal-Utility Eviction & `.warning` Memory Pressure Trim

  @Test func marconiEvictionShedsLowUtilityUnprotectedCheckpointsBeforeEvictingPartitions() throws {
    try Device.withDefaultDevice(.cpu) {
      let swa = Inkling2SlidingKVCache(windowSize: 8, rollbackSlack: 4)
      let full = KVCacheSimple()
      let cache: [KVCache] = [swa, full]
      let plan = try #require(NativeUniversalPromptCheckpoints.Plan.inspect(cache))

      func makeCP(_ pos: Int, pinned: Bool = false) -> NativeUniversalPromptCheckpoints.Checkpoint {
        let k = MLXArray.zeros([1, 1, 8, 8], dtype: .float32)
        let v = MLXArray.zeros([1, 1, 8, 8], dtype: .float32)
        return NativeUniversalPromptCheckpoints.Checkpoint(
          position: pos,
          snapshots: [CachePath(layer: 0, leaf: 0): .inklingSliding(keys: k, values: v, windowSize: 8, rollbackSlack: 4, offset: pos)],
          pinned: pinned)
      }

      // Positions: pinned sys+tools=2560, unprotected 10752 (gap 8192), 14848 (gap 4096), 16896 (gap 2048), 18432 (gap 1536), Tail-1=18944.
      var bundle = NativeUniversalPromptCheckpoints(
        plan: plan,
        chunks: [
          makeCP(2_560, pinned: true),
          makeCP(10_752),
          makeCP(14_848),
          makeCP(16_896),
          makeCP(18_432),
          makeCP(18_944),
        ],
        end: makeCP(19_431),
        structuralPin: 2_560)

      // Lowest marginal utility unprotected checkpoint is `18,432` (smallest gap 1536 for equal bytes)!
      let evicted1 = bundle.evictLowestUtilityCheckpoint()
      let freed1 = try #require(evicted1)
      #expect(freed1 > 0)
      #expect(bundle.chunks.map(\.position) == [2_560, 10_752, 14_848, 16_896, 18_944])

      // Next lowest is `16,896` (gap 2048).
      _ = bundle.evictLowestUtilityCheckpoint()
      #expect(bundle.chunks.map(\.position) == [2_560, 10_752, 14_848, 18_944])

      // `.warning` memory pressure trims remaining unprotected interior checkpoints (`10752`, `14848`),
      // preserving ONLY `sys+tools` pin (`2560`) and Tail-1 (`18944`)!
      let warningFreed = bundle.trimUnprotectedForMemoryPressure()
      #expect(warningFreed > 0)
      #expect(bundle.chunks.map(\.position) == [2_560, 18_944])
    }
  }

  // MARK: - 8. Composite CacheList Multi-Turn Reuse + Wipe Inventory (Including Raw Boundary Logits)

  @Test func inklingCompositeCacheReusesExactAndPartialTurnsAndWipeIncludesBoundaryAndCheckpoints() throws {
    try Device.withDefaultDevice(.cpu) {
      let swa = Inkling2SlidingKVCache(windowSize: 8, rollbackSlack: 4)
      let conv0 = Inkling2ConvStreamCache(kernelSize: 4)
      let full = KVCacheSimple()
      let conv1 = Inkling2ConvStreamCache(kernelSize: 4)
      let cache: [KVCache] = [CacheList(swa, conv0), CacheList(full, conv1)]
      let plan = try #require(NativeUniversalPromptCheckpoints.Plan.inspect(cache))

      let prefill = PrefillParameters(stepSize: 32, chunking: .remainder)
      let prompt1 = Array(1...70)
      let schedule1 = try #require(NativePromptSchedule.standard(tokens: 70, prefill: prefill, reservesFinalToken: true))
      let recorder = NativeUniversalCheckpointRecorder(plan: plan, schedule: schedule1, step: 32)

      // Simulate fixed-schedule prefill `[32, 32, 5, 1]`.
      var pos = 0
      for count in schedule1.chunks {
        let k = MLXArray((0..<(count * 4)).map { Float($0 + pos) }, [1, 1, count, 4])
        let v = MLXArray((0..<(count * 4)).map { Float($0 + pos) * 0.5 }, [1, 1, count, 4])
        _ = swa.update(keys: k, values: v)
        _ = full.update(keys: k, values: v)
        conv0[0] = MLXArray(Array(repeating: Float(pos + count), count: 6), [1, 3, 2])
        conv1[0] = MLXArray(Array(repeating: Float(pos + count + 100), count: 6), [1, 3, 2])
        pos += count
        conv0.offset = pos
        conv1.offset = pos
        if pos < 70 { recorder.chunkEnded(at: pos, cache: cache) }
      }
      recorder.promptEnded(cache: cache)
      // Simulate decode advancing cache to 75.
      _ = swa.update(keys: MLXArray.zeros([1, 1, 5, 4]), values: MLXArray.zeros([1, 1, 5, 4]))
      _ = full.update(keys: MLXArray.zeros([1, 1, 5, 4]), values: MLXArray.zeros([1, 1, 5, 4]))
      conv0.offset = 75; conv1.offset = 75

      // Note: `CacheList.offset` is still 0, while leaf offsets are 75!
      #expect(cache[0].offset == 0)

      let kept = try #require(recorder.checkpoints)
      #expect(kept.chunks.map(\.position) == [32, 64] && kept.end.position == 70)
      #expect(kept.rewindToEnd(cache))
      #expect(CachePath.leaves(in: cache).allSatisfy { $0.cache.offset == 70 })

      let store = NativePromptReuse()
      let governor = EngineGovernor(observeSystem: false)
      let boundary1 = Self.testBoundary(tokens: 70, schedule: schedule1)
      let admission1 = store.begin(partition: .default)
      #expect(store.stage(admission: admission1, key: "inkling", prompt: prompt1, cache: cache,
        boundary: boundary1, universal: kept))
      #expect(store.commit(reserve: Self.reserve(governor)))
      #expect(store.retainsRecurrentCheckpoints(.default))

      // Verify wipe inventory includes raw boundary logits AND universal checkpoint arrays!
      let takenForWipe = store.takeForWipe(.default)
      let wipeArrays = NativeKVZeroizer.arrays(takenForWipe.removed)
      #expect(wipeArrays.contains { $0 === boundary1.logits }, "takeForWipe must include raw boundary logits")
      let cpArrays = NativeKVZeroizer.arrays(kept.carriers)
      #expect(cpArrays.allSatisfy { arr in wipeArrays.contains { $0 === arr } }, "takeForWipe must include universal checkpoints")

      // Re-stage and verify Turn-2 gen_prompt divergence at position 66 hits grid checkpoint 64!
      let admission2 = store.begin(partition: .default)
      #expect(store.stage(admission: admission2, key: "inkling", prompt: prompt1, cache: cache,
        boundary: boundary1, universal: kept))
      #expect(store.commit(reserve: Self.reserve(governor)))
      let prompt2 = Array(prompt1.prefix(66)) + Array(500...510)
      let schedule2 = try #require(NativePromptSchedule.standard(tokens: prompt2.count, prefill: prefill, reservesFinalToken: true))
      let reused = try #require(store.take(admission: store.begin(partition: .default), key: "inkling",
        prompt: prompt2, schedule: schedule2))
      #expect(reused.tokens == 64 && reused.boundary == nil)
      #expect(reused.universal.map(\.position) == [32, 64])
      #expect(CachePath.leaves(in: reused.cache).allSatisfy { $0.cache.offset == 64 })
      #expect(conv0[0]?.asArray(Float.self) == Array(repeating: Float(64), count: 6))
      #expect(conv1[0]?.asArray(Float.self) == Array(repeating: Float(164), count: 6))
    }
  }

  // MARK: - 9. Cold KV Blocks Persists Trailing-Chunk + Pinned Carriers for Turn-2 `gen_prompt` Hits

  @Test func coldKVBlocksRestoresTrailingChunkCarrierSoTurn2GenPromptDivergenceHitsAfterRestart() throws {
    let root = FileManager.default.temporaryDirectory
      .appendingPathComponent("orvlet-phase1-cold-carriers-\(UUID().uuidString)", isDirectory: true)
    let tier = root.appendingPathComponent(AutomaticPromptCacheStore.folderName, isDirectory: true)
    try FileManager.default.createDirectory(at: tier, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: root) }

    try Device.withDefaultDevice(.cpu) {
      let tokens1 = Array(0..<1_040) // complete 512-token grid ends: 512, 1024; end: 1040
      let prefill = PrefillParameters(stepSize: 512, chunking: .remainder)
      let schedule1 = try #require(NativePromptSchedule.standard(tokens: tokens1.count, prefill: prefill, reservesFinalToken: true))

      let full = KVCacheSimple()
      full.state = [
        MLXArray((0..<(1_040 * 4)).map { Float($0 % 53) }, [1, 1, 1_040, 4]),
        MLXArray((0..<(1_040 * 4)).map { Float(($0 + 3) % 59) }, [1, 1, 1_040, 4]),
      ]
      let mambaEnd = MambaCache()
      mambaEnd.state = [MLXArray(Array(repeating: Float(1040), count: 8), [1, 2, 4]),
                        MLXArray(Array(repeating: Float(2040), count: 8), [1, 1, 2, 4])]
      mambaEnd.offset = 1_040

      let mamba512 = MambaCache()
      mamba512.state = [MLXArray(Array(repeating: Float(512), count: 8), [1, 2, 4]),
                        MLXArray(Array(repeating: Float(1512), count: 8), [1, 1, 2, 4])]
      mamba512.offset = 512
      let mamba1024 = MambaCache()
      mamba1024.state = [MLXArray(Array(repeating: Float(1024), count: 8), [1, 2, 4]),
                         MLXArray(Array(repeating: Float(2024), count: 8), [1, 1, 2, 4])]
      mamba1024.offset = 1_024

      let boundary1 = Self.testBoundary(tokens: 1_040, schedule: schedule1)
      let url = tier.appendingPathComponent("snapshot.safetensors")
      let meta: [String: String] = [
        "orvlet.format": PromptCacheSlots.formatVersion,
        "orvlet.model": "hybrid-test",
        "orvlet.cacheMode": "upstream",
        "orvlet.tokenCount": "1040",
        "orvlet.tokens": tokens1.map(String.init).joined(separator: ","),
      ]
      _ = try NativeColdKVBlocks.write(
        cache: [full, mambaEnd],
        tokens: tokens1,
        identity: "hybrid-test|upstream|r|layout",
        metadata: meta,
        state: boundary1.snapshotState,
        extraCarriers: [(512, [mamba512]), (1_024, [mamba1024])],
        to: url)

      // GC must keep all blocks + end carrier + both checkpointCarriers while manifest exists!
      #expect(NativeColdKVBlocks.removeUnreferencedBlocks(in: tier) == 0)

      let readMeta = PromptCacheSlots.readMetadata(url)
      let restored = try #require(try NativeColdKVBlocks.restore(url: url, metadata: readMeta))
      #expect(restored.checkpointCarriers.map(\.position) == [512, 1_024])

      // Simulate restart into a fresh NativePromptReuse store.
      let restarted = NativePromptReuse()
      let governor = EngineGovernor(observeSystem: false)
      let admission = restarted.begin(partition: .default)
      let lease = try Self.reserve(governor)(1_040, boundary1.bytes)
      #expect(restarted.installRestoredHybrid(
        key: "hybrid", partition: .default, tokens: tokens1, cache: restored.cache,
        boundary: boundary1, lease: lease, admission: admission,
        restoredChunks: restored.checkpointCarriers))

      // Turn 2 replaces Turn 1's trailing 8-token `gen_prompt` (diverges at 1,032 < 1,040!).
      // Previously this got 0% cold-tier reuse; now it hits `1,024` immediately!
      let tokens2 = Array(tokens1.prefix(1_032)) + Array(9_000..<9_040)
      let schedule2 = try #require(NativePromptSchedule.standard(tokens: tokens2.count, prefill: prefill, reservesFinalToken: true))
      let reused = try #require(restarted.take(admission: admission, key: "hybrid",
        prompt: tokens2, schedule: schedule2))
      #expect(reused.tokens == 1_024)
      #expect(reused.cache[0].offset == 1_024 && reused.cache[1].offset == 1_024)
      #expect(reused.cache[1].state[0].asArray(Float.self) == Array(repeating: Float(1024), count: 8))

      // Removing the manifest lets GC collect all blocks + end carrier + both checkpointCarriers.
      try FileManager.default.removeItem(at: url)
      #expect(NativeColdKVBlocks.removeUnreferencedBlocks(in: tier) == 6, "3 KV blocks + 1 end carrier + 2 checkpoint carriers")
    }
  }

  // MARK: - 10. Atomic Inkling-2 DSpark Continuation Rewind & Exact Repeat

  @Test func inklingDSparkContinuationRewindsTargetAndDraftAtomicallyAndReplaysExactRepeat() throws {
    try Device.withDefaultDevice(.cpu) {
      let targetSWA = Inkling2SlidingKVCache(windowSize: 8, rollbackSlack: 4)
      let targetConv = Inkling2ConvStreamCache(kernelSize: 4)
      let targetFull = KVCacheSimple()
      let targetConv2 = Inkling2ConvStreamCache(kernelSize: 4)
      let targetCache: [KVCache] = [CacheList(targetSWA, targetConv), CacheList(targetFull, targetConv2)]
      let targetPlan = try #require(NativeUniversalPromptCheckpoints.Plan.inspect(targetCache))

      let draft0 = Inkling2SlidingKVCache(windowSize: 8, rollbackSlack: 0)
      let draft1 = KVCacheSimple()
      let draft2 = Inkling2SlidingKVCache(windowSize: 8, rollbackSlack: 0)
      let draftCaches: [KVCache] = [draft0, draft1, draft2]

      let prefill = PrefillParameters(stepSize: 32, chunking: .remainder)
      let prompt1 = Array(1...70)
      let schedule1 = try #require(NativePromptSchedule.standard(tokens: 70, prefill: prefill, reservesFinalToken: true))
      let recorder = NativeUniversalCheckpointRecorder(plan: targetPlan, schedule: schedule1, step: 32)
      var draftChunks: [NativeInkling2DSparkKept.DraftCheckpoint] = []

      var pos = 0
      for count in schedule1.chunks {
        let k = MLXArray((0..<(count * 4)).map { Float($0 + pos) }, [1, 1, count, 4])
        let v = MLXArray((0..<(count * 4)).map { Float($0 + pos) * 0.5 }, [1, 1, count, 4])
        _ = targetSWA.update(keys: k, values: v)
        _ = targetFull.update(keys: k, values: v)
        _ = draft0.update(keys: k, values: v)
        _ = draft1.update(keys: k, values: v)
        _ = draft2.update(keys: k, values: v)
        targetConv[0] = MLXArray(Array(repeating: Float(pos + count), count: 6), [1, 3, 2])
        targetConv2[0] = MLXArray(Array(repeating: Float(pos + count), count: 6), [1, 3, 2])
        pos += count
        targetConv.offset = pos
        targetConv2.offset = pos
        if pos < 70 {
          recorder.chunkEnded(at: pos, cache: targetCache)
          if let dSnap = NativeInkling2DSparkKept.captureDraftCheckpoint(draftCaches, position: pos) {
            draftChunks.append(dSnap)
          }
        }
      }
      recorder.promptEnded(cache: targetCache)
      let draftEnd = try #require(NativeInkling2DSparkKept.captureDraftCheckpoint(draftCaches, position: 70))
      // Draft checkpoint snapshots ONLY bounded layers [0, 2]; global draft layer 1 is trimmed in O(1) (0 B!).
      #expect(draftEnd.localSnapshots.keys.sorted() == [0, 2])
      let fRnn = ExactLeafSnapshot.independentContiguous(MLXArray([Float(1.25), Float(2.5), Float(3.75), Float(5.0)]))
      let keptTarget = try #require(recorder.checkpoints)
      let keptDSpark = NativeInkling2DSparkKept(
        draftCaches: draftCaches, draftChunks: draftChunks, draftEnd: draftEnd, fRnn: fRnn, firstToken: 42)

      // Advance both target and draft past prompt end (simulating speculative decode to 76).
      let extra = MLXArray.zeros([1, 1, 6, 4])
      _ = targetSWA.update(keys: extra, values: extra)
      _ = targetFull.update(keys: extra, values: extra)
      targetConv.offset = 76; targetConv2.offset = 76
      _ = draft0.update(keys: extra, values: extra)
      _ = draft1.update(keys: extra, values: extra)
      _ = draft2.update(keys: extra, values: extra)

      #expect(keptTarget.rewindToEnd(targetCache))
      #expect(keptDSpark.rewindToEnd())
      #expect(draft1.offset == 70 && draft0.offset == 70 && draft2.offset == 70)

      let store = NativePromptReuse()
      let governor = EngineGovernor(observeSystem: false)
      let boundary1 = Self.testBoundary(tokens: 70, schedule: schedule1)
      let a1 = store.begin(partition: .default)
      #expect(store.stage(admission: a1, key: "inkling/dspark", prompt: prompt1, cache: targetCache,
        boundary: boundary1, universal: keptTarget, inklingDSpark: keptDSpark))
      #expect(store.commit(reserve: Self.reserve(governor)))

      // 1) Exact repeat at 70 returns firstToken == 42 and exact fRnn with 0 forwards!
      let exact = try #require(store.take(admission: store.begin(partition: .default), key: "inkling/dspark",
        prompt: prompt1, schedule: schedule1))
      #expect(exact.tokens == 70 && exact.boundary != nil)
      #expect(exact.inklingDSpark?.firstToken == 42)
      #expect(exact.inklingDSpark?.fRnn.asArray(Float.self) == [1.25, 2.5, 3.75, 5.0])

      // 2) Re-stage and test partial Turn-2 append diverging at 66 -> atomically rewinds BOTH target and draft to 64!
      let a2 = store.begin(partition: .default)
      #expect(store.stage(admission: a2, key: "inkling/dspark", prompt: prompt1, cache: targetCache,
        boundary: boundary1, universal: keptTarget, inklingDSpark: keptDSpark))
      #expect(store.commit(reserve: Self.reserve(governor)))
      let prompt2 = Array(prompt1.prefix(66)) + [900, 901, 902, 903, 904, 905]
      let schedule2 = try #require(NativePromptSchedule.standard(tokens: prompt2.count, prefill: prefill, reservesFinalToken: true))
      let warm = try #require(store.take(admission: store.begin(partition: .default), key: "inkling/dspark",
        prompt: prompt2, schedule: schedule2))
      #expect(warm.tokens == 64 && warm.boundary == nil)
      #expect(CachePath.leaves(in: warm.cache).allSatisfy { $0.cache.offset == 64 })
      #expect(warm.inklingDSpark?.draftCaches.allSatisfy { $0.offset == 64 } == true)
      #expect(warm.inklingDSparkDraftChunks.map(\.position) == [32, 64])
    }
  }
}
