// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import MLXLLM
import MLXLMCommon
import Testing
@testable import OrvletEngine

/// Wave 4B-1 Pure-CPU Verification Suite:
/// 1. Unified `LoopedExecutionSchedule`, `CacheReadBinding` (cross-pass read-only borrow), and `ScheduleFingerprint`
/// 2. Live Dory reduced-depth active-owner allocation (`A_i + P * A_r + A_o`) & universal prefix-cache hit at P=1/2/4
/// 3. Bit-exact `ExactLeafSnapshot.independentContiguous` (`-0.0` preservation + buffer detachment)
/// 4. Two-phase atomic `TransactionalPromptLeaf` restore (universal & paired Inkling-2 + DSpark)
/// 5. Exact `retainedBytes` (`end.bytes` / `draftEnd.bytes`) & MARCONI joint-bundle eviction denominator
/// 6. `MambaCache` offset validation & `Glm5Next` MTP universal checkpoint reuse
/// 7. `Inkling2RollbackCarrier` + `LeafVerifyTransaction` (`commitVerify` fail-closed, `cancelVerify` full rollback,
///    `conv.offset == kv.offset` consistency) & `InklingModel` short-cache refusal
/// 8. Engine loop-guard auto-early-close (`EngineReasoningControl.requestLoopGuardEnd`) & immediate answer-transition
///    tool-call recovery (`ReasoningTextSplitter.appendObservingTransition` + `NativeReasoningToolCallRecovery`)
///
/// Strictly pure CPU (`Device.withDefaultDevice(.cpu)`): zero Metal kernels, zero real checkpoints, zero GPU usage.
@Suite("Wave 4B-1 Looped Schedule, Dory Active Owners, Transactional Checkpoints & Loop Guard", .serialized)
struct LoopedScheduleAndCheckpointHardeningWave4Tests {

  // MARK: - Helpers

  private static func reserve(_ governor: EngineGovernor) -> (Int, UInt64) throws -> NativeMemoryLease {
    { tokens, extraBytes in
      try governor.reserveModelMemory(
        NativeMemoryEstimate(cacheBytes: UInt64(max(1, tokens)) * 64, overheadBytes: extraBytes),
        job: UUID().uuidString)
    }
  }

  private static func testBoundary(tokens: Int, schedule: NativePromptSchedule) -> NativePromptBoundaryRow {
    _ = tokens
    let logits = MLXArray((0..<16).map { Float($0 + 1) * 0.25 }, [1, 1, 16])
    eval(logits)
    return NativePromptBoundaryRow(logits, vocabularySize: 16, schedule: schedule)!
  }

  private static func makeTinyDoryConfig() throws -> NativeDoryModelConfiguration {
    // 6 physical layers:
    // - input (2):      [0: sliding_attention, 1: mlp]          -> A_i = 1
    // - recurrent (2):  [2: full_attention, 3: sliding_attention] -> A_r = 2
    // - output (2):     [4: full_attention, 5: mlp]             -> A_o = 1
    // Default loops = 2, maximumLoops = 4:
    // - P = 1 -> 1 + 1*2 + 1 = 4 active KV owners
    // - P = 2 -> 1 + 2*2 + 1 = 6 active KV owners
    // - P = 4 -> 1 + 4*2 + 1 = 10 active KV owners
    let object: [String: Any] = [
      "model_type": "dory",
      "hidden_size": 32,
      "intermediate_size": 64,
      "num_hidden_layers": 6,
      "num_attention_heads": 4,
      "num_key_value_heads": 2,
      "head_dim": 8,
      "vocab_size": 64,
      "max_position_embeddings": 256,
      "n_input_layers": 2,
      "n_recurrent_layers": 2,
      "n_output_layers": 2,
      "n_recurrent_loops": 2,
      "recurrent_kv_cache_mode": "per_loop",
      "sliding_window": 8,
      "initializer_range": 0.02,
      "ngpt_alpha_init": 0.05,
      "tie_word_embeddings": false,
      "layer_types": [
        "sliding_attention", "mlp",
        "full_attention", "sliding_attention",
        "full_attention", "mlp",
      ],
      "rope_parameters": [
        "sliding_attention": ["rope_theta": 10_000, "partial_rotary_factor": 1],
        "full_attention": ["rope_theta": 10_000_000, "partial_rotary_factor": 1],
      ],
    ]
    let data = try JSONSerialization.data(withJSONObject: object)
    return try NativeDoryModelConfiguration(data: data)
  }

  private static func makeTinyInklingConfig(
    slidingWindow: Int = 6,
    numPasses: Int = 2,
    isVarloop: Bool = true
  ) throws -> InklingConfiguration {
    let object: [String: Any] = [
      "model_type": "inkling2_loop",
      "text_config": [
        "model_type": "inkling2_loop_text",
        "hidden_size": 32,
        "num_hidden_layers": 4,
        "vocab_size": 64,
        "unpadded_vocab_size": 60,
        "num_attention_heads": 4,
        "num_key_value_heads": 2,
        "head_dim": 8,
        "swa_num_attention_heads": 4,
        "swa_num_key_value_heads": 2,
        "swa_head_dim": 8,
        "sliding_window_size": slidingWindow,
        "local_layer_ids": [0, 1, 2],
        "d_rel": 8,
        "rel_extent": 8,
        "sconv_kernel_size": 4,
        "n_layers_per_attn_res_block": 2,
        "max_position_embeddings": 256,
        "n_routed_experts": 4,
        "num_experts_per_tok": 2,
        "n_shared_experts": 0,
        "intermediate_size": 32,
        "dense_intermediate_size": 48,
        "dense_mlp_idx": 0,
        "mlp_gate_softcap": 4.0,
        "mlp_up_softcap": 25.0,
        "final_logit_softcapping": 30.0,
        "loop_config": [
          "core_start": 1,
          "core_end": 3,
          "num_passes": numPasses,
          "gate_rank": 8,
          "is_varloop": isVarloop,
        ],
      ] as [String: Any],
    ]
    let data = try JSONSerialization.data(withJSONObject: object)
    return try InklingConfiguration.decode(from: data)
  }

  // MARK: - 1. Unified LoopedExecutionSchedule, CacheReadBinding & ScheduleFingerprint

  @Test func loopedExecutionScheduleActiveOwnersReadBindingsAndFingerprint() throws {
    let doryCfg = try Self.makeTinyDoryConfig()
    let s1 = doryCfg.executionSchedule(loops: 1)
    let s2 = doryCfg.executionSchedule(loops: 2)
    let s4 = doryCfg.executionSchedule(loops: 4)

    #expect(s1.activePasses == 1 && s1.maxPasses == 4 && s1.activeOwnerCount == 4 && s1.visits.count == 6)
    #expect(s2.activePasses == 2 && s2.maxPasses == 4 && s2.activeOwnerCount == 6 && s2.visits.count == 8)
    #expect(s4.activePasses == 4 && s4.maxPasses == 4 && s4.activeOwnerCount == 10 && s4.visits.count == 12)
    #expect(s1.appendOnlyOwners.count == 2 && s1.boundedWindowOwners.count == 2)
    #expect(s2.appendOnlyOwners.count == 3 && s2.boundedWindowOwners.count == 3)
    #expect(s4.appendOnlyOwners.count == 5 && s4.boundedWindowOwners.count == 5)
    #expect(Set([s1.fingerprint, s2.fingerprint, s4.fingerprint]).count == 3)
    #expect(s1.fingerprint == doryCfg.executionSchedule(forEffort: "low").fingerprint)
    #expect(s2.fingerprint == doryCfg.executionSchedule(forEffort: "medium").fingerprint)
    #expect(s4.fingerprint == doryCfg.executionSchedule(forEffort: "high").fingerprint)

    // Inkling schedule carries 2 leaf owners (KV + 4-stream sconv) per logical visit and reacts to varloop passes.
    let inkCfg = try Self.makeTinyInklingConfig(numPasses: 2, isVarloop: true)
    let ink2 = inkCfg.executionSchedule(overridePasses: 2, rollbackSlack: 8)
    let ink3 = inkCfg.executionSchedule(overridePasses: 3, rollbackSlack: 8)
    #expect(ink2.visits.count == 6 && ink2.activeOwnerCount == 12 && ink2.recurrentStateOwners.count == 6)
    #expect(ink3.visits.count == 8 && ink3.activeOwnerCount == 16 && ink3.recurrentStateOwners.count == 8)
    #expect(ink2.fingerprint != ink3.fingerprint)

    // Explicit read-only cross-pass CacheReadBinding borrows Pass 0 owner without duplicating mutable owners.
    let owners = [
      CacheOwnerDescriptor(ownerIndex: 0, physicalLayer: 0, passIndex: 0, kind: .appendOnly, label: "loop1_kv"),
      CacheOwnerDescriptor(ownerIndex: 1, physicalLayer: 0, passIndex: 1, kind: .boundedWindow(windowSize: 64), label: "loop2_local_kv"),
    ]
    let borrowed = try LoopedExecutionSchedule(
      modelFamily: "iquest_loopcoder",
      activePasses: 2,
      maxPasses: 2,
      visits: [
        LogicalVisit(visitIndex: 0, physicalLayer: 0, passIndex: 0, phase: .recurrentCore, writeOwnerIndices: [0]),
        LogicalVisit(
          visitIndex: 1, physicalLayer: 0, passIndex: 1, phase: .recurrentCore,
          writeOwnerIndices: [1],
          readBindings: [CacheReadBinding(sourceOwnerIndex: 0, sourcePassIndex: 0, role: "global_cross_pass_kv")]),
      ],
      owners: owners)
    let unborrowed = try LoopedExecutionSchedule(
      modelFamily: "iquest_loopcoder",
      activePasses: 2,
      maxPasses: 2,
      visits: [
        LogicalVisit(visitIndex: 0, physicalLayer: 0, passIndex: 0, phase: .recurrentCore, writeOwnerIndices: [0]),
        LogicalVisit(visitIndex: 1, physicalLayer: 0, passIndex: 1, phase: .recurrentCore, writeOwnerIndices: [1]),
      ],
      owners: owners)
    #expect(borrowed.activeOwnerCount == 2)
    #expect(borrowed.readBindings.count == 1 && borrowed.readBindings[0].sourceOwnerIndex == 0)
    #expect(borrowed.fingerprint != unborrowed.fingerprint)

    // Self-aliasing read binding (reading an owner that the same visit mutates) must be refused.
    #expect(throws: CoreFailure.self) {
      _ = try LoopedExecutionSchedule(
        modelFamily: "invalid_self_alias",
        activePasses: 1,
        maxPasses: 1,
        visits: [
          LogicalVisit(
            visitIndex: 0, physicalLayer: 0, passIndex: 0, phase: .recurrentCore,
            writeOwnerIndices: [0],
            readBindings: [CacheReadBinding(sourceOwnerIndex: 0, sourcePassIndex: 0)]),
        ],
        owners: [owners[0]])
    }
  }

  // MARK: - 2. Dory Reduced-Depth Active-Owner Allocation & Universal Prefix-Cache Hit (CPU)

  @Test func doryReducedDepthAllocatesActiveOwnersOnlyAndHitsUniversalPrefixCache() throws {
    try Device.withDefaultDevice(.cpu) {
      MLXRandom.seed(2026_1124_01)
      let cfg = try Self.makeTinyDoryConfig()
      let model = NativeDoryModel(cfg)
      eval(model)

      // ModelFit virtual layer helper matches active owners for P=1/2/4 while KVCacheGeometry(config:)
      // stays conservatively priced at P_max = 4 for load admission.
      let v1 = KVCacheGeometry.doryVirtualLayerCounts(
        layerTypes: cfg.layerTypes, inputLayers: cfg.inputLayers,
        recurrentLayers: cfg.recurrentLayers, outputLayers: cfg.outputLayers, loops: 1)
      let v2 = KVCacheGeometry.doryVirtualLayerCounts(
        layerTypes: cfg.layerTypes, inputLayers: cfg.inputLayers,
        recurrentLayers: cfg.recurrentLayers, outputLayers: cfg.outputLayers, loops: 2)
      let v4 = KVCacheGeometry.doryVirtualLayerCounts(
        layerTypes: cfg.layerTypes, inputLayers: cfg.inputLayers,
        recurrentLayers: cfg.recurrentLayers, outputLayers: cfg.outputLayers, loops: 4)
      #expect(v1.full == 2 && v1.sliding == 2 && v1.activeOwners == 4)
      #expect(v2.full == 3 && v2.sliding == 3 && v2.activeOwners == 6)
      #expect(v4.full == 5 && v4.sliding == 5 && v4.activeOwners == 10)
      let fitCfg: [String: Any] = [
        "model_type": "dory", "hidden_size": 32, "num_hidden_layers": 6,
        "num_attention_heads": 4, "num_key_value_heads": 2, "head_dim": 8,
        "max_position_embeddings": 256,
        "n_input_layers": 2, "n_recurrent_layers": 2, "n_output_layers": 2,
        "n_recurrent_loops": 2, "sliding_window": 8, "layer_types": cfg.layerTypes,
      ]
      let geo = try KVCacheGeometry(config: fitCfg)
      #expect(geo.fullAttentionLayers == 5 && geo.slidingLayers == 5, "ModelFit admission must remain conservative at P_max=4")

      // Exercise BOTH reduced depths (P=1 low effort -> 4 owners, P=2 medium effort -> 6 owners).
      for (loops, expectedOwners) in [(1, 4), (2, 6)] {
        try NativeDoryLoopSelection.withResolved(model, loops: loops) {
          let cache = try model.newCache(parameters: nil)
          #expect(cache.count == expectedOwners)
          #expect(model.kvHeads.count == expectedOwners)
          try model.validateCache(cache)

          let plan = try #require(NativeUniversalPromptCheckpoints.Plan.inspect(cache))
          let prefill = PrefillParameters(stepSize: 8, chunking: .remainder)
          let prompt1 = Array(1...18)
          let schedule1 = try #require(NativePromptSchedule.standard(tokens: prompt1.count, prefill: prefill, reservesFinalToken: true))
          #expect(schedule1.chunks == [8, 8, 1, 1])

          let recorder = NativeUniversalCheckpointRecorder(plan: plan, schedule: schedule1, step: 8)
          var cursor = 0
          for count in schedule1.chunks {
            let chunk = MLXArray(prompt1[cursor..<(cursor + count)].map(Int32.init)).reshaped([1, count])
            let out = model(chunk, cache: cache)
            eval(out, cache)
            cursor += count
            if cursor < prompt1.count {
              recorder.chunkEnded(at: cursor, cache: cache)
            }
          }
          recorder.promptEnded(cache: cache)

          // ZERO idle offset-0 slots! Every active owner advanced to prompt1.count.
          #expect(cache.allSatisfy { $0.offset == prompt1.count })
          let kept = try #require(recorder.checkpoints)
          #expect(kept.chunks.map(\.position) == [8, 16] && kept.end.position == 18)

          // Stage & commit into NativePromptReuse under the schedule fingerprint key; Turn 2 at the
          // same depth diverges at token 16 -> MUST HIT checkpoint 16, while another depth misses!
          let store = NativePromptReuse()
          let governor = EngineGovernor(observeSystem: false)
          let scheduleKey = "dory-test/schedule:" + model.executionSchedule().fingerprint.keyComponent
          let otherDepthKey = "dory-test/schedule:" + model.executionSchedule(loops: loops == 1 ? 4 : 1).fingerprint.keyComponent
          let admission1 = store.begin(partition: .default)
          #expect(store.stage(
            admission: admission1, key: scheduleKey, prompt: prompt1, cache: cache,
            boundary: Self.testBoundary(tokens: prompt1.count, schedule: schedule1),
            universal: kept))
          #expect(store.commit(reserve: Self.reserve(governor)))

          let prompt2 = Array(prompt1.prefix(16)) + [40, 41, 42]
          let schedule2 = try #require(NativePromptSchedule.standard(tokens: prompt2.count, prefill: prefill, reservesFinalToken: true))
          // Verify a cross-depth turn (different ScheduleFingerprint) misses cleanly on an isolated store.
          let crossStore = NativePromptReuse()
          let crossAdmission = crossStore.begin(partition: .default)
          #expect(crossStore.stage(
            admission: crossAdmission, key: scheduleKey, prompt: prompt1, cache: cache,
            boundary: Self.testBoundary(tokens: prompt1.count, schedule: schedule1),
            universal: kept))
          #expect(crossStore.commit(reserve: Self.reserve(governor)))
          #expect(crossStore.take(
            admission: crossStore.begin(partition: .default), key: otherDepthKey, prompt: prompt2, schedule: schedule2) == nil,
            "Cross-depth Dory turn must not reuse another loop depth's active-owner cache")

          let reused = try #require(store.take(
            admission: store.begin(partition: .default), key: scheduleKey, prompt: prompt2, schedule: schedule2))
          #expect(reused.tokens == 16)
          #expect(reused.cache.count == expectedOwners)
          #expect(reused.cache.allSatisfy { $0.offset == 16 })

          // Forward remaining suffix on the exact fixed schedule `[2, 1]` and compare against cold Turn 2.
          let remaining = try #require(schedule2.remaining(after: 16))
          var warmCursor = 16
          var warmLogits: MLXArray?
          for count in remaining {
            let chunk = MLXArray(prompt2[warmCursor..<(warmCursor + count)].map(Int32.init)).reshaped([1, count])
            warmLogits = model(chunk, cache: reused.cache)
            eval(warmLogits!, reused.cache)
            warmCursor += count
          }

          let coldCache = try model.newCache(parameters: nil)
          var coldCursor = 0
          var coldLogits: MLXArray?
          for count in schedule2.chunks {
            let chunk = MLXArray(prompt2[coldCursor..<(coldCursor + count)].map(Int32.init)).reshaped([1, count])
            coldLogits = model(chunk, cache: coldCache)
            eval(coldLogits!, coldCache)
            coldCursor += count
          }
          let warmLast = try #require(warmLogits)[0, -1].asType(.float32)
          let coldLast = try #require(coldLogits)[0, -1].asType(.float32)
          let maxDiff = abs(warmLast - coldLast).max().item(Float.self)
          #expect(maxDiff.isFinite && maxDiff < 1e-4, "Dory P=\(loops) warm prefix reuse diverged from cold: maxDiff=\(maxDiff)")
        }
      }

      // Mismatched cache count (e.g. 4-loop cache passed into 1-loop forward) must fail closed via
      // NativeForwardFailureLatch and validateCache without mutating any cache slot!
      let cacheP4 = try model.newCache(parameters: nil, loops: 4)
      #expect(cacheP4.count == 10)
      NativeDoryLoopSelection.withResolved(model, loops: 1) {
        #expect(throws: CoreFailure.self) {
          try model.validateCache(cacheP4)
        }
        let latch = NativeForwardFailureLatch()
        NativeForwardFailureLatch.$current.withValue(latch) {
          let out = model(MLXArray([Int32(1), 2, 3]).reshaped([1, 3]), cache: cacheP4)
          eval(out)
        }
        #expect(latch.recordedFailure != nil)
        #expect(cacheP4.allSatisfy { $0.offset == 0 }, "Mismatched Dory forward must not mutate any cache slot")
      }
    }
  }

  // MARK: - 3. Strict Bit-Exact Detachment (-0.0 Sign Bits & Independent Buffers)

  @Test func independentContiguousPreservesNegativeZeroSignBitsAndDetachesBuffers() throws {
    try Device.withDefaultDevice(.cpu) {
      // Use 32-element tensors (64-128 bytes) so Foundation Data stays heap-backed rather than
      // inline small-Data stack storage when inspecting backing buffer spans.
      let f32Values: [Float] = [Float(-0.0), Float(0.0), Float(-1.5), Float(3.25)]
        + (4..<32).map { Float($0) * -0.25 }
      let f32 = MLXArray(f32Values, [4, 8])
      let f32Detached = ExactLeafSnapshot.independentContiguous(f32)
      eval(f32, f32Detached)
      let f32SrcBytes = f32.reshaped([-1]).view(dtype: .uint8).asArray(UInt8.self)
      let f32DetBytes = f32Detached.reshaped([-1]).view(dtype: .uint8).asArray(UInt8.self)
      #expect(f32DetBytes == f32SrcBytes)
      // Verify -0.0 sign bit actually survived (float32 bit pattern 0x80000000).
      let f32Bits = f32Detached.reshaped([-1]).view(dtype: .uint32).asArray(UInt32.self)
      #expect(f32Bits[0] == 0x8000_0000 && f32Bits[1] == 0x0000_0000)

      // FP16: -0.0 (0x8000), +0.0 (0x0000), -2.0, 0.5, ...
      let f16Values: [Float16] = [Float16(-0.0), Float16(0.0), Float16(-2.0), Float16(0.5)]
        + (4..<32).map { Float16($0) * Float16(0.25) }
      let f16 = MLXArray(f16Values, [4, 8])
      let f16Detached = ExactLeafSnapshot.independentContiguous(f16)
      eval(f16, f16Detached)
      let f16Bits = f16Detached.reshaped([-1]).view(dtype: .uint16).asArray(UInt16.self)
      #expect(f16Bits[0] == 0x8000 && f16Bits[1] == 0x0000)

      // BF16: raw uint16 bits [0x8000 (-0.0), 0x0000 (+0.0), 0xbf80 (-1.0), 0x3f80 (+1.0), ...]
      let bf16Raw: [UInt16] = [0x8000, 0x0000, 0xbf80, 0x3f80]
        + (4..<32).map { UInt16(0x3f80 + $0) }
      let bf16 = MLXArray(bf16Raw, [4, 8]).view(dtype: .bfloat16)
      let bf16Detached = ExactLeafSnapshot.independentContiguous(bf16)
      eval(bf16, bf16Detached)
      let bf16Bits = bf16Detached.reshaped([-1]).view(dtype: .uint16).asArray(UInt16.self)
      #expect(bf16Bits == bf16Raw)

      // Verify genuine buffer detachment purely on CPU via backing buffer spans (zero GPU calls):
      // hold both MLXArrayData values alive together so their backing address ranges are directly comparable.
      func assertDisjointContiguous(source: MLXArray, detached: MLXArray) throws {
        let srcData = source.asData(access: .noCopy)
        let detData = detached.asData(access: .noCopy)
        func span(of data: MLXArray.MLXArrayData, itemSize: Int) -> (start: UInt, end: UInt, contiguous: Bool)? {
          guard let base = data.data.withUnsafeBytes({ $0.baseAddress }) else { return nil }
          let shape = data.shape, strides = data.strides
          var expectedStrides = Array(repeating: 1, count: shape.count)
          for idx in stride(from: shape.count - 2, through: 0, by: -1) {
            expectedStrides[idx] = expectedStrides[idx + 1] * shape[idx + 1]
          }
          let lastElem = zip(shape, strides).reduce(0) { $0 + ($1.0 - 1) * max(0, $1.1) }
          let start = UInt(bitPattern: base)
          return (start, start + UInt((lastElem + 1) * itemSize), strides == expectedStrides)
        }
        let s = try #require(span(of: srcData, itemSize: source.itemSize))
        let d = try #require(span(of: detData, itemSize: detached.itemSize))
        #expect(d.contiguous)
        let overlaps = s.start < d.end && d.start < s.end
        #expect(!overlaps, "Detached copy must occupy an independent backing buffer from source")
      }
      try assertDisjointContiguous(source: f32, detached: f32Detached)
      try assertDisjointContiguous(source: f16, detached: f16Detached)
      try assertDisjointContiguous(source: bf16, detached: bf16Detached)
    }
  }

  // MARK: - 4. Two-Phase Atomic Restore (Universal & Paired Inkling-2 + DSpark)

  @Test func twoPhaseAtomicRestorePreservesAppendOnlyLeavesAndTargetCachesOnFailure() throws {
    try Device.withDefaultDevice(.cpu) {
      // Part A: Universal restore with corrupted bounded snapshot must NOT trim append-only leaf!
      let full = KVCacheSimple()
      let rotating = RotatingKVCache(maxSize: 8, keep: 2, step: 4)
      let cache: [KVCache] = [full, rotating]
      let plan = try #require(NativeUniversalPromptCheckpoints.Plan.inspect(cache))

      let k32 = MLXArray((0..<(32 * 4)).map(Float.init), [1, 1, 32, 4])
      let v32 = MLXArray((0..<(32 * 4)).map { Float($0) * 0.5 }, [1, 1, 32, 4])
      _ = full.update(keys: k32, values: v32)
      _ = rotating.update(keys: k32, values: v32)
      let cp32 = try #require(NativeUniversalPromptCheckpoints.capture(cache, plan: plan, position: 32))

      // Advance both to offset 40.
      let k8 = MLXArray.ones([1, 1, 8, 4])
      _ = full.update(keys: k8, values: k8)
      _ = rotating.update(keys: k8, values: k8)
      eval(full.innerState() + rotating.innerState())
      #expect(full.offset == 40 && rotating.offset == 40)

      let end40 = try #require(NativeUniversalPromptCheckpoints.capture(cache, plan: plan, position: 40))
      _ = NativeUniversalPromptCheckpoints(plan: plan, chunks: [cp32], end: end40, structuralPin: nil)

      // Construct a corrupted checkpoint at 32 with mismatched RotatingKVCache maxSize metadata (99 != 8).
      let corruptSnap = ExactLeafSnapshot.rotating(
        keys: MLXArray.zeros([1, 1, 8, 4]),
        values: MLXArray.zeros([1, 1, 8, 4]),
        metaState: ["2", "99", "4", "32", "0"])
      let corruptCP = NativeUniversalPromptCheckpoints.Checkpoint(
        position: 32,
        snapshots: [plan.snapshotPaths[0]: corruptSnap],
        pinned: false)

      #expect(!NativeUniversalPromptCheckpoints.restore(cache, plan: plan, to: corruptCP))
      // Append-only full cache MUST still be at offset 40 — never partially trimmed before snapshot validation!
      #expect(full.offset == 40 && rotating.offset == 40)

      // Valid checkpoint still restores cleanly.
      #expect(NativeUniversalPromptCheckpoints.restore(cache, plan: plan, to: cp32))
      #expect(full.offset == 32 && rotating.offset == 32)

      // Part B: Paired Inkling-2 target + DSpark draft restore atomicity in NativePromptReuse.
      let tSWA = Inkling2SlidingKVCache(windowSize: 8, rollbackSlack: 4)
      let tConv0 = Inkling2ConvStreamCache(kernelSize: 4)
      let tFull = KVCacheSimple()
      let tConv1 = Inkling2ConvStreamCache(kernelSize: 4)
      let targetCache: [KVCache] = [CacheList(tSWA, tConv0), CacheList(tFull, tConv1)]
      let targetPlan = try #require(NativeUniversalPromptCheckpoints.Plan.inspect(targetCache))

      let dSWA = Inkling2SlidingKVCache(windowSize: 8, rollbackSlack: 0)
      let dFull = KVCacheSimple()
      let draftCaches: [KVCache] = [dSWA, dFull]

      let prefill = PrefillParameters(stepSize: 32, chunking: .remainder)
      let prompt1 = Array(1...70)
      let schedule1 = try #require(NativePromptSchedule.standard(tokens: 70, prefill: prefill, reservesFinalToken: true))
      let recorder = NativeUniversalCheckpointRecorder(plan: targetPlan, schedule: schedule1, step: 32)
      var draftChunks: [NativeInkling2DSparkKept.DraftCheckpoint] = []

      var pos = 0
      for count in schedule1.chunks {
        let k = MLXArray((0..<(count * 4)).map { Float($0 + pos) }, [1, 1, count, 4])
        let v = MLXArray((0..<(count * 4)).map { Float($0 + pos) * 0.5 }, [1, 1, count, 4])
        _ = tSWA.update(keys: k, values: v)
        _ = tFull.update(keys: k, values: v)
        _ = dSWA.update(keys: k, values: v)
        _ = dFull.update(keys: k, values: v)
        tConv0[0] = MLXArray(Array(repeating: Float(pos + count), count: 6), [1, 3, 2])
        tConv1[0] = MLXArray(Array(repeating: Float(pos + count), count: 6), [1, 3, 2])
        pos += count
        tConv0.offset = pos
        tConv1.offset = pos
        if pos < 70 {
          recorder.chunkEnded(at: pos, cache: targetCache)
          // Intentionally corrupt draft checkpoint 64 (wrong windowSize) while keeping 32 valid!
          if pos == 32, let dSnap = NativeInkling2DSparkKept.captureDraftCheckpoint(draftCaches, position: 32) {
            draftChunks.append(dSnap)
          } else if pos == 64 {
            draftChunks.append(NativeInkling2DSparkKept.DraftCheckpoint(
              position: 64,
              localSnapshots: [0: .inklingSliding(
                keys: MLXArray.zeros([1, 1, 8, 4]),
                values: MLXArray.zeros([1, 1, 8, 4]),
                windowSize: 99,
                rollbackSlack: 0,
                offset: 64)]))
          }
        }
      }
      recorder.promptEnded(cache: targetCache)
      let draftEnd = try #require(NativeInkling2DSparkKept.captureDraftCheckpoint(draftCaches, position: 70))
      let keptTarget = try #require(recorder.checkpoints)
      let keptDSpark = NativeInkling2DSparkKept(
        draftCaches: draftCaches, draftChunks: draftChunks, draftEnd: draftEnd,
        fRnn: ExactLeafSnapshot.independentContiguous(MLXArray([Float(1), 2, 3, 4])),
        firstToken: 11)

      let store = NativePromptReuse()
      let governor = EngineGovernor(observeSystem: false)
      let admission = store.begin(partition: .default)
      #expect(store.stage(
        admission: admission, key: "inkling-atomic", prompt: prompt1, cache: targetCache,
        boundary: Self.testBoundary(tokens: 70, schedule: schedule1),
        universal: keptTarget, inklingDSpark: keptDSpark))
      #expect(store.commit(reserve: Self.reserve(governor)))

      // Turn 2 diverges at 66 -> selects target checkpoint 64 + corrupt draft checkpoint 64.
      // Because prepareRestore fails on draft 64 BEFORE commit, store.take returns nil AND
      // targetCache MUST remain untouched at offset 70!
      let prompt2 = Array(prompt1.prefix(66)) + [901, 902, 903, 904]
      let schedule2 = try #require(NativePromptSchedule.standard(tokens: prompt2.count, prefill: prefill, reservesFinalToken: true))
      let result = store.take(
        admission: store.begin(partition: .default), key: "inkling-atomic", prompt: prompt2, schedule: schedule2)
      #expect(result == nil)
      #expect(CachePath.leaves(in: targetCache).allSatisfy { $0.cache.offset == 70 },
        "Failed paired DSpark prepare must not mutate target caches")
      #expect(dSWA.offset == 70 && dFull.offset == 70)
    }
  }

  // MARK: - 5. Exact retainedBytes Accounting & MARCONI Joint-Bundle Eviction

  @Test func exactRetainedBytesAndMarconiJointBundleEviction() throws {
    try Device.withDefaultDevice(.cpu) {
      let swa = Inkling2SlidingKVCache(windowSize: 8, rollbackSlack: 4)
      let full = KVCacheSimple()
      let cache: [KVCache] = [swa, full]
      let plan = try #require(NativeUniversalPromptCheckpoints.Plan.inspect(cache))

      var checkpoints: [NativeUniversalPromptCheckpoints.Checkpoint] = []
      for pos in [32, 64, 96, 128] {
        let k = MLXArray.ones([1, 1, 32, 4])
        _ = swa.update(keys: k, values: k)
        _ = full.update(keys: k, values: k)
        let cp = try #require(NativeUniversalPromptCheckpoints.capture(cache, plan: plan, position: pos))
        checkpoints.append(cp)
      }
      // Three interior checkpoints [32, 64, 96] + end 128 -> Tail-1 (96) is protected while 32 & 64 compete in Tier 1.
      let interior = [checkpoints[0], checkpoints[1], checkpoints[2]]
      let end = checkpoints[3]
      let kept = NativeUniversalPromptCheckpoints(plan: plan, chunks: interior, end: end, structuralPin: nil)

      let chunksOnlyBytes = interior.reduce(UInt64(0)) { $0 + $1.bytes }
      #expect(end.bytes > 0)
      #expect(kept.retainedBytes == chunksOnlyBytes + end.bytes)
      #expect(kept.retainedBytes > chunksOnlyBytes)

      // Draft bundle retainedBytes must include draftEnd.bytes!
      let dSWA = Inkling2SlidingKVCache(windowSize: 8, rollbackSlack: 0)
      _ = dSWA.update(keys: MLXArray.ones([1, 1, 32, 4]), values: MLXArray.ones([1, 1, 32, 4]))
      let dChunk = try #require(NativeInkling2DSparkKept.captureDraftCheckpoint([dSWA], position: 32))
      let dEnd = try #require(NativeInkling2DSparkKept.captureDraftCheckpoint([dSWA], position: 32))
      let fRnn = MLXArray([Float(1), 2, 3, 4])
      let dsparkKept = NativeInkling2DSparkKept(
        draftCaches: [dSWA], draftChunks: [dChunk], draftEnd: dEnd, fRnn: fRnn, firstToken: 7)
      let liveDraftBytes = UInt64(dSWA.innerState().reduce(0) { $0 + $1.nbytes })
      #expect(dEnd.bytes > 0)
      #expect(dsparkKept.retainedBytes == liveDraftBytes + dChunk.bytes + dEnd.bytes + UInt64(fRnn.nbytes))

      // MARCONI joint-bundle eviction: equal gap (32 each) and equal target bytes for Tier-1 candidates
      // 32 and 64 (96 is Tail-1), but position 64 carries a heavy paired draft checkpoint -> position 64
      // has strictly lower utility `gap / (targetBytes + draftBytes)` and MUST be evicted first!
      var heavy64 = kept
      let freed64Opt = heavy64.evictLowestUtilityCheckpoint(
        additionalBytesByPosition: [32: 100, 64: 100_000])
      let freed64 = try #require(freed64Opt)
      #expect(freed64 == checkpoints[1].bytes + 100_000)
      #expect(heavy64.chunks.map(\.position) == [32, 96])

      // Reversing the paired draft weight makes position 32 the lower-utility candidate and evicts 32!
      var heavy32 = kept
      let freed32Opt = heavy32.evictLowestUtilityCheckpoint(
        additionalBytesByPosition: [32: 100_000, 64: 100])
      let freed32 = try #require(freed32Opt)
      #expect(freed32 == checkpoints[0].bytes + 100_000)
      #expect(heavy32.chunks.map(\.position) == [64, 96])
    }
  }

  // MARK: - 6. MambaCache Offset Validation & Glm5Next MTP Universal Reuse

  @Test func mambaOffsetValidationAndGlm5NextMTPUniversalReuse() throws {
    try Device.withDefaultDevice(.cpu) {
      let mamba = MambaCache()
      mamba.state = [
        MLXArray(Array(repeating: Float(16), count: 8), [1, 2, 4]),
        MLXArray(Array(repeating: Float(116), count: 8), [1, 1, 2, 4]),
      ]
      mamba.offset = 12
      // Mismatched offset (12 != 16) must refuse snapshot capture!
      #expect(mamba.capturePromptSnapshot(at: 16) == nil)
      mamba.offset = 16
      let mambaSnap = try #require(mamba.capturePromptSnapshot(at: 16))
      #expect(mamba.prepareRestore(mambaSnap, at: 32) == nil)

      // Mixed Glm5Next indexed + Mamba hybrid cache qualifies for MTP universal reuse.
      let indexed = NativeGlm5NextIndexedCache()
      let hybridMamba = MambaCache()
      let mixedCache: [KVCache] = [indexed, hybridMamba]
      #expect(NativeMTPGeneration.supportsUniversalPromptReuse(cache: mixedCache))

      let plan = try #require(NativeUniversalPromptCheckpoints.Plan.inspect(mixedCache))
      #expect(plan.appendOnlyPaths.count == 1 && plan.snapshotPaths.count == 1)

      let prefill = PrefillParameters(stepSize: 16, chunking: .remainder)
      let prompt1 = Array(1...40)
      let schedule1 = try #require(NativePromptSchedule.standard(tokens: 40, prefill: prefill, reservesFinalToken: true))
      let recorder = NativeUniversalCheckpointRecorder(plan: plan, schedule: schedule1, step: 16)

      var pos = 0
      for count in schedule1.chunks {
        _ = indexed.appendIndexer(MLXArray.ones([1, count, 8], dtype: .float32))
        _ = indexed.appendLatent(MLXArray.ones([1, 1, count, 4], dtype: .float32))
        pos += count
        hybridMamba.state = [
          MLXArray(Array(repeating: Float(pos), count: 8), [1, 2, 4]),
          MLXArray(Array(repeating: Float(pos + 100), count: 8), [1, 1, 2, 4]),
        ]
        hybridMamba.offset = pos
        if pos < 40 {
          recorder.chunkEnded(at: pos, cache: mixedCache)
        }
      }
      recorder.promptEnded(cache: mixedCache)
      let keptUniversal = try #require(recorder.checkpoints)
      #expect(keptUniversal.chunks.map(\.position) == [16, 32] && keptUniversal.end.position == 40)

      // Stage universal checkpoints WITH mtpHidden into NativePromptReuse (previously rejected!).
      let hidden = MLXArray.ones([1, 40, 16], dtype: .bfloat16)
      eval(hidden)
      let store = NativePromptReuse()
      let governor = EngineGovernor(observeSystem: false)
      let admission1 = store.begin(partition: .default)
      #expect(store.stage(
        admission: admission1, key: "glm5-next-mtp", prompt: prompt1, cache: mixedCache,
        boundary: Self.testBoundary(tokens: 40, schedule: schedule1),
        universal: keptUniversal, mtpHidden: hidden))
      #expect(store.commit(reserve: Self.reserve(governor)))

      // Take for a Turn-2 continuation (`prompt1 + [90, 91]`) and verify resolvePromptReuse rewinds
      // smoothly when the hidden-row lease shortens the prefix to <= 20 tokens (snaps to universal checkpoint 16!).
      let prompt2 = prompt1 + [90, 91]
      try EnginePrefillChunk.$current.withValue(16) {
        let schedule2 = try #require(NativePromptSchedule.standard(
          tokens: prompt2.count, prefill: NativePromptBoundary.prefill, reservesFinalToken: true))
        let taken = try #require(store.take(
          admission: store.begin(partition: .default), key: "glm5-next-mtp", prompt: prompt2, schedule: schedule2))
        // Turn 2 (`prompt2`, 42 tokens, schedule `[16, 16, 9, 1]`) aligns to complete grid boundary 32 on `take`,
        // preserving `mtpHidden` and the universal checkpoint ladder `[16, 32]`.
        #expect(taken.tokens == 32 && taken.mtpHidden != nil && taken.universal.map(\.position) == [16, 32])

        // 16 bf16 elements = 32 bytes/token -> lease 640 bytes fits at most 20 tokens -> snaps to universal checkpoint 16.
        let resolution = NativeMTPGeneration.resolvePromptReuse(
          taken: taken, promptTokens: prompt2, schedule: schedule2, leaseBytes: 640)
        guard case .warm(let resolved) = resolution else {
          Issue.record("Expected mixed Glm5Next+Mamba MTP turn to reuse universal checkpoint 16")
          return
        }
        #expect(resolved.prefix.tokens == 16)
        #expect(indexed.offset == 16 && hybridMamba.offset == 16)
        #expect(hybridMamba.state[0].asArray(Float.self) == Array(repeating: Float(16), count: 8))
        #expect(resolved.retainedHidden.shape == [1, 16, 16])

        // NativeMTPReusedPromptBoundary zeroes NativeGlm5NextIndexedCache & MambaCache offsets on init
        // so KVCacheStorage does not double-count reusedTokens, and restores them cleanly on deinit.
        let dummyBoundary = NativeDoryModel(try Self.makeTinyDoryConfig())
        do {
          let boundaryWrapper = NativeMTPReusedPromptBoundary(
            boundary: dummyBoundary, cache: mixedCache, reusedTokens: 16)
          _ = boundaryWrapper
          #expect(indexed.offset == 0 && hybridMamba.offset == 0)
        }
        #expect(indexed.offset == 16 && hybridMamba.offset == 16)
      }
    }
  }

  // MARK: - 7. Inkling2RollbackCarrier, LeafVerifyTransaction, CancelVerify & Short-Cache Refusal

  @Test func inklingRollbackCarrierTransactionsCancelVerifyAndShortCacheRefusal() throws {
    try Device.withDefaultDevice(.cpu) {
      // Part A: LeafVerifyTransaction contract on KVCacheSimple, Inkling2SlidingKVCache, Inkling2ConvStreamCache.
      let simple = KVCacheSimple()
      _ = simple.update(keys: MLXArray.ones([1, 1, 10, 4]), values: MLXArray.ones([1, 1, 10, 4]))
      #expect(simple.verifyRollbackHorizon == .unbounded)
      let simpleTx = try #require(simple.beginVerifyTransaction(blockLength: 4))
      _ = simple.update(keys: MLXArray.ones([1, 1, 4, 4]), values: MLXArray.ones([1, 1, 4, 4]))
      #expect(simpleTx.prepareKeep(count: 5) == nil)
      let simpleKeep = try #require(simpleTx.prepareKeep(count: 2))
      #expect(simpleKeep.commit() && simple.offset == 12 && simpleTx.isFinalized)

      // Sliding cache with rollbackSlack = 4 pushed past wrap + compaction during verify, then ABORTED losslessly!
      let swa = Inkling2SlidingKVCache(windowSize: 6, rollbackSlack: 4, step: 4)
      #expect(swa.verifyRollbackHorizon == .bounded(maxRejectedTokens: 4))
      for stepIdx in 0..<80 {
        let val = Float(stepIdx + 1)
        let k = MLXArray(Array(repeating: val, count: 4), [1, 1, 1, 4])
        _ = swa.update(keys: k, values: k)
      }
      eval(swa.innerState())
      let preAbortWindow = try #require(swa.chronologicalKeysValues()).0.asArray(Float.self)
      let preAbortOffset = swa.offset
      let swaTx = try #require(swa.beginVerifyTransaction(blockLength: 5))
      let verifyK = MLXArray(Array(repeating: Float(999), count: 5 * 4), [1, 1, 5, 4])
      _ = swa.update(keys: verifyK, values: verifyK)
      eval(swa.innerState())
      let swaAbort = try #require(swaTx.prepareAbort())
      #expect(swaAbort.commit())
      #expect(swa.offset == preAbortOffset)
      #expect(try #require(swa.chronologicalKeysValues()).0.asArray(Float.self) == preAbortWindow)

      // Conv stream cache verify transaction: commit fails closed without beginVerify; prepareAbort restores exact state & offset.
      let conv = Inkling2ConvStreamCache(kernelSize: 4)
      #expect(conv.verifyRollbackHorizon == .stashedWindow(lagTokens: 3))
      #expect(throws: CoreFailure.self) {
        try conv.commitVerify(keptTokens: 1)
      }
      let origConv0 = MLXArray((0..<6).map(Float.init), [1, 3, 2])
      conv[0] = origConv0
      conv.offset = 10
      let convTx = try #require(conv.beginVerifyTransaction(blockLength: 3))
      conv.recordVerifyWindow(MLXArray.ones([1, 6, 2]), stream: 0)
      conv[0] = MLXArray(Array(repeating: Float(77), count: 6), [1, 3, 2])
      conv.offset = 13
      let convAbort = try #require(convTx.prepareAbort())
      #expect(convAbort.commit())
      #expect(conv.offset == 10 && !conv.hasPendingVerifyTransaction)
      #expect(conv[0]?.asArray(Float.self) == origConv0.asArray(Float.self))

      // Part B: Tiny synthetic InklingModel + Inkling2RollbackCarrier on CPU.
      MLXRandom.seed(2026_1124_07)
      let cfg = try Self.makeTinyInklingConfig(slidingWindow: 6, numPasses: 2, isVarloop: true)
      let target = InklingModel(cfg)
      eval(target)

      let carrier = Inkling2RollbackCarrier(configuration: cfg, rollbackSlack: 8)
      let refCarrier = Inkling2RollbackCarrier(configuration: cfg, rollbackSlack: 8)

      // Prefill 10 tokens (> slidingWindow = 6, so SWA wraps immediately).
      let prompt = MLXArray([Int32(1), 4, 7, 11, 15, 19, 23, 27, 31, 35]).reshaped([1, 10])
      _ = target(prompt, cache: carrier.caches)
      _ = target(prompt, cache: refCarrier.caches)
      eval(carrier.caches + refCarrier.caches)

      // Conv offsets must advance in lockstep with KV offsets!
      try carrier.assertConsistent()
      #expect(carrier.offset == 10)

      // commitVerify with NO active beginVerify must FAIL CLOSED!
      #expect(throws: CoreFailure.self) {
        try carrier.commitVerify(acceptedDrafts: 0, blockLength: 4)
      }

      // Run a 4-token verify forward, then CANCEL it -> both KV & 4-stream conv states & offsets roll back completely!
      try carrier.beginVerify(blockLength: 4)
      let badBlock = MLXArray([Int32(5), 9, 13, 17]).reshaped([1, 4])
      let (verifyLogits, _, _) = target.forwardForVerify(badBlock, cache: carrier.caches)
      eval(verifyLogits)
      #expect(carrier.offset == 14)

      carrier.cancelVerify()
      try carrier.assertConsistent()
      #expect(carrier.offset == 10)

      // Next real decode token MUST match clean refCarrier bit-for-bit after cancelVerify!
      let nextTok = MLXArray([Int32(42)]).reshaped([1, 1])
      let afterCancel = target(nextTok, cache: carrier.caches)
      let cleanRef = target(nextTok, cache: refCarrier.caches)
      eval(afterCancel, cleanRef)
      let diff = abs(afterCancel.asType(.float32) - cleanRef.asType(.float32)).max().item(Float.self)
      #expect(diff.isFinite && diff < 1e-5, "Logits diverged after cancelVerify: maxDiff=\(diff)")

      // Manually diverging one conv stream's offset from KV offset must be caught by assertConsistent().
      if let list = carrier.caches[0] as? CacheList, let c0 = list[1] as? Inkling2ConvStreamCache {
        c0.offset += 1
      }
      #expect(throws: CoreFailure.self) {
        try carrier.assertConsistent()
      }

      // Part C: Short/mismatched cache refusal on InklingModel (varloop overridePasses: 3 needs 8 visits,
      // passing 2-pass cache of 6 visits must fail closed via NativeForwardFailureLatch with zero mutation!).
      let shortCache = target.newCache(overridePasses: 2, rollbackSlack: 8)
      #expect(shortCache.count == 6)
      #expect(throws: CoreFailure.self) {
        try target.validateCache(shortCache, overridePasses: 3)
      }
      let latch = NativeForwardFailureLatch()
      NativeForwardFailureLatch.$current.withValue(latch) {
        let out = target(MLXArray([Int32(1), 2]).reshaped([1, 2]), cache: shortCache, overridePasses: 3)
        eval(out)
      }
      #expect(latch.recordedFailure != nil)
      #expect(CachePath.leaves(in: shortCache).allSatisfy { $0.cache.offset == 0 },
        "Short Inkling cache refusal must not mutate any cache leaf")
    }
  }

  // MARK: - 8. Engine Loop-Guard Auto-Early-Close & Answer-Transition Tool-Call Recovery

  @Test func engineLoopGuardAutoEarlyCloseAndAnswerTransitionToolCallRecovery() throws {
    try Device.withDefaultDevice(.cpu) {
      // Part A: EngineReasoningControl auto-early-close & temporary loopCountOverride lifecycle.
      let control = EngineReasoningControl(completionID: "chatcmpl-loop-guard", partition: .default)
      final class Counter: @unchecked Sendable {
        var calls = 0
      }
      let onEndCounter = Counter()

      // Idle/notThinking refuses cleanly.
      control.begin(thinking: false, armed: false) { onEndCounter.calls += 1 }
      #expect(control.requestLoopGuardEnd(loopCountOverride: 1) == .notThinking)
      #expect(onEndCounter.calls == 0 && !control.closedByLoopGuard && control.loopCountOverride == nil)

      // Thinking but unarmed refuses cleanly.
      control.begin(thinking: true, armed: false) { onEndCounter.calls += 1 }
      #expect(control.requestLoopGuardEnd(loopCountOverride: 1) == .notArmed)
      #expect(onEndCounter.calls == 0 && !control.closedByLoopGuard && control.loopCountOverride == nil)

      // Armed thinking turn: requestLoopGuardEnd transitions .armed -> .ending, installs override, fires onEnd once.
      control.begin(thinking: true, armed: true) { onEndCounter.calls += 1 }
      let processor = ReasoningControlProcessor(
        start: [10], ends: [[11]], forced: [11, 12], promptTokens: [1, 10, 2], control: control)
      #expect(processor.inside && !processor.isForcing)

      #expect(control.requestLoopGuardEnd(loopCountOverride: 1) == .loopClosed)
      #expect(onEndCounter.calls == 1)
      #expect(control.currentState == .ending && control.endRequested)
      #expect(control.closedByLoopGuard)
      #expect(control.loopCountOverride == 1)
      #expect(control.effectiveLoopCount(defaultLoops: 4) == 1)

      // Subsequent loop-guard or HTTP end calls report alreadyEnding without re-firing onEnd.
      #expect(control.requestLoopGuardEnd(loopCountOverride: 2) == .alreadyEnding)
      #expect(control.requestEnd() == .alreadyEnding)
      #expect(onEndCounter.calls == 1 && control.loopCountOverride == 1)

      // ReasoningControlProcessor immediately forces the closing delimiter on the very next logits step!
      let logits = MLXArray.zeros([1, 20], dtype: .float32)
      let forcedStep0 = processor.process(logits: logits)
      eval(forcedStep0)
      #expect(processor.isForcing)
      #expect(argMax(forcedStep0, axis: -1).item(Int.self) == 11)
      processor.didSample(token: MLXArray([Int32(11)]))
      let forcedStep1 = processor.process(logits: logits)
      eval(forcedStep1)
      #expect(argMax(forcedStep1, axis: -1).item(Int.self) == 12)
      processor.didSample(token: MLXArray([Int32(12)]))

      // Once closing tokens finish, finishReasoning clears loopCountOverride while keeping closedByLoopGuard receipt.
      #expect(control.currentState == .over)
      #expect(control.loopCountOverride == nil)
      #expect(control.effectiveLoopCount(defaultLoops: 4) == 4)
      #expect(control.closedByLoopGuard)
      #expect(control.requestLoopGuardEnd(loopCountOverride: 1) == .alreadyOver)

      // Next begin(...) resets both receipt and override.
      control.begin(thinking: true, armed: true)
      #expect(!control.closedByLoopGuard && control.loopCountOverride == nil)

      // Part B: Immediate answer-transition tool-call recovery via ReasoningTextSplitter + NativeReasoningToolCallRecovery.
      let tools: [[String: any Sendable]] = [[
        "type": "function",
        "function": [
          "name": "read_file",
          "description": "Read a file",
          "parameters": [
            "type": "object",
            "properties": ["path": ["type": "string"]],
            "required": ["path"],
          ] as [String: any Sendable],
        ] as [String: any Sendable],
      ]]

      var splitter = ReasoningTextSplitter(start: "<think>", end: "</think>", startsInside: true)
      var reasoningAcc = ""
      var answerAcc = ""

      let r1 = NativeReasoningToolCallRecovery.appendAndRecoverIfNeeded(
        chunk: "Let me inspect the file: <tool_call>{\"name\":\"read_file\",\"arguments\":{\"path\":\"a.txt\"}}</tool_call>",
        splitter: &splitter, reasoningText: &reasoningAcc, answerText: &answerAcc,
        format: .json, tools: tools, dedicatedOpenerCount: 1)
      #expect(!r1.split.transitionedToAnswer && r1.recoveredCalls == nil)

      // Exact closing chunk with empty answer recovers immediately!
      let r2 = NativeReasoningToolCallRecovery.appendAndRecoverIfNeeded(
        chunk: "</think>\n\n",
        splitter: &splitter, reasoningText: &reasoningAcc, answerText: &answerAcc,
        format: .json, tools: tools, dedicatedOpenerCount: 1)
      #expect(r2.split.transitionedToAnswer && r2.split.transitionedToEmptyAnswer)
      let recovered = try #require(r2.recoveredCalls)
      #expect(recovered.count == 1 && recovered[0].name == "read_file")

      // Row 1694 dedicated-opener gate: opener count 0 refuses recovery even at transition!
      let blockedByOpener = NativeReasoningToolCallRecovery.recoverOnAnswerTransition(
        transitionedToAnswer: true,
        reasoningText: reasoningAcc,
        answerText: "",
        format: .json,
        tools: tools,
        dedicatedOpenerCount: 0)
      #expect(blockedByOpener == nil)

      // Non-empty answer text after </think> refuses recovery (never hijacks a real answer).
      var splitterWithAnswer = ReasoningTextSplitter(start: "<think>", end: "</think>", startsInside: true)
      var rText = "", aText = ""
      let rAns = NativeReasoningToolCallRecovery.appendAndRecoverIfNeeded(
        chunk: "<tool_call>{\"name\":\"read_file\",\"arguments\":{\"path\":\"a.txt\"}}</tool_call></think>\nHere is the summary.",
        splitter: &splitterWithAnswer, reasoningText: &rText, answerText: &aText,
        format: .json, tools: tools, dedicatedOpenerCount: 1)
      #expect(rAns.split.transitionedToAnswer && !rAns.split.transitionedToEmptyAnswer)
      #expect(rAns.recoveredCalls == nil)

      // Undeclared tool name fails closed (Row 2258).
      let undeclared = NativeReasoningToolCallRecovery.recoverOnAnswerTransition(
        transitionedToAnswer: true,
        reasoningText: "<tool_call>{\"name\":\"shell_exec\",\"arguments\":{\"cmd\":\"ls\"}}</tool_call>",
        answerText: "",
        format: .json,
        tools: tools,
        dedicatedOpenerCount: 1)
      #expect(undeclared == nil)
    }
  }
}
