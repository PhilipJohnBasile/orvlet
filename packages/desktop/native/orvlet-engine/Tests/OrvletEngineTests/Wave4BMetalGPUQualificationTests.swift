// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Wave 4B Real Apple Silicon Metal GPU Qualification Suite:
// 1. Always-on synthetic Metal `.gpu` vs `.cpu` numerical parity & contract tests for Wave 4B primitives:
//    - Bounded tiled DSA sparse gather (absorbed + unabsorbed, multi-tile, cached chunks, selection export/bypass)
//    - GLM-5.4 Joint Two-Bank Single-Softmax Sparse Attention (duplicate overlap preservation & exact p+j causality)
//    - GLM-5.4 Hybrid Local Window Ring Cache (`.snapshot` capture/restore across wraps & bit-exact verify undo journal)
//    - GLM-5.4 Pass-Bound Gated Progressive Updates (scalar-per-token & channelwise)
//    - Live Dory reduced-depth active owners (`P=1`, `P=2`) + Universal Prefix Checkpoints warm-vs-cold parity
//    - `ExactLeafSnapshot.independentContiguous` `-0.0` sign-bit preservation (F32/F16/BF16) on Metal GPU
//    - `Inkling2RollbackCarrier` + `LeafVerifyTransaction` (`cancelVerify` recovery past SWA ring wrap) on Metal GPU
// 2. Opt-in real-weight M5 Max Metal GPU qualification tests (read-only local checkpoints, zero downloads):
//    - `ORVLET_WAVE4B_GLM53_DIR`: GreenBitAI--GLM-5.3-Flash-4bit-paged (hybrid KDA + sparse MLA + MTP + universal prefix reuse)
//    - `ORVLET_WAVE4B_SENSENOVA_DIR`: sensenova--SenseNova-Loop-9B-Preview (2-pass shared-weight hybrid GatedDeltaNet + mHC + prefix reuse)
//    - `ORVLET_WAVE4B_IQUEST_DIR`: mlx-community--IQuest-Coder-V1-40B-Loop-Instruct-4bit (80L x 2-loop cross-pass RotatingKVCache(64) + prefix reuse)

import Foundation
import MLX
import MLXLLM
import MLXLMCommon
import MLXNN
import Testing
@testable import OrvletEngine

@Suite("Wave 4B Real Metal GPU Qualification", .serialized)
struct Wave4BMetalGPUQualificationTests {
  init() { MetalLibraryAnchor.register }

  /// Strict 1e-4 full-FP32 bar when `MLX_ENABLE_TF32=0` (matches `EngineMain` / `run-orvlet-engine-swift.mjs`);
  /// bare `swift test` defaults `MLX_ENABLE_TF32=1` on Apple Silicon NAX (TF32 matmul rounding ~1e-4..4e-4).
  private static var fp32MetalTolerance: Float {
    ProcessInfo.processInfo.environment["MLX_ENABLE_TF32"] == "0" ? 1e-4 : 1e-3
  }

  private static func deterministicTensor(_ tag: String, _ shape: [Int], scale: Float = 1.0) -> MLXArray {
    let offset = tag.utf8.enumerated().reduce(0) { $0 + ($1.offset + 1) * Int($1.element) } % 251
    let isNormWeight = tag.contains("norm") && tag.hasSuffix("weight")
    let count = shape.reduce(1, *)
    let values = (0 ..< count).map { n -> Float in
      let i = n + offset
      let raw = Float((i * 73 + (i * i) % 113) % 251 - 125) / 1024.0
      return (isNormWeight ? 1.0 : 0.0) + raw * scale
    }
    return MLXArray(values, shape)
  }

  private static func populateDeterministic(_ module: Module, prefix: String = "") throws {
    let values = module.parameters().flattened().map { (path, array) in
      (path, deterministicTensor(prefix + path, array.shape))
    }
    try module.update(parameters: ModuleParameters.unflattened(values), verify: [.all])
  }

  private static func dsaConfig(absorbed: Bool, topK: Int = 4) -> [String: Any] {
    var json: [String: Any] = [
      "model_type": "glm_moe_dsa",
      "vocab_size": 17,
      "hidden_size": 16,
      "intermediate_size": 24,
      "moe_intermediate_size": 12,
      "num_hidden_layers": 3,
      "num_attention_heads": 4,
      "num_key_value_heads": 4,
      "n_shared_experts": 1,
      "n_routed_experts": 4,
      "routed_scaling_factor": 2.5,
      "num_experts_per_tok": 2,
      "first_k_dense_replace": 3,
      "n_group": 1,
      "topk_group": 1,
      "norm_topk_prob": true,
      "kv_lora_rank": 8,
      "q_lora_rank": 8,
      "qk_rope_head_dim": 4,
      "qk_nope_head_dim": 4,
      "v_head_dim": 4,
      "max_position_embeddings": 2048,
      "rms_norm_eps": 1e-5,
      "attention_bias": false,
      "index_n_heads": 2,
      "index_head_dim": 6,
      "index_topk": topK,
      "indexer_types": ["full", "shared", "full"],
      "rope_parameters": ["rope_type": "default", "rope_theta": 10000],
      "rope_interleave": true,
      "indexer_rope_interleave": true,
    ]
    if absorbed {
      json["quantization"] = ["group_size": 32, "bits": 4]
    }
    return json
  }

  private static func makeTinyDoryConfig() throws -> NativeDoryModelConfiguration {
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
    return try NativeDoryModelConfiguration(data: JSONSerialization.data(withJSONObject: object))
  }

  private static func makeTinyInklingConfig(slidingWindow: Int = 6, numPasses: Int = 2) throws -> InklingConfiguration {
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
          "is_varloop": true,
        ],
      ] as [String: Any],
    ]
    return try InklingConfiguration.decode(from: JSONSerialization.data(withJSONObject: object))
  }

  private static func reserve(_ governor: EngineGovernor) -> (Int, UInt64) throws -> NativeMemoryLease {
    { tokens, extraBytes in
      try governor.reserveModelMemory(
        NativeMemoryEstimate(cacheBytes: UInt64(max(1, tokens)) * 64, overheadBytes: extraBytes),
        job: UUID().uuidString)
    }
  }

  private static func testBoundary(tokens: Int, schedule: NativePromptSchedule) -> NativePromptBoundaryRow {
    _ = tokens
    let logits = MLXArray((0 ..< 16).map { Float($0 + 1) * 0.25 }, [1, 1, 16])
    eval(logits)
    return NativePromptBoundaryRow(logits, vocabularySize: 16, schedule: schedule)!
  }

  // MARK: - 1. Metal GPU vs CPU Parity for Wave 4B-2 Tiled DSA & GLM-5.4 Primitives

  @Test(arguments: [false, true])
  func tiledDSASparseGatherAndSelectionBypassOnMetalGPUMatchCPU(absorbed: Bool) throws {
    let data = try JSONSerialization.data(withJSONObject: Self.dsaConfig(absorbed: absorbed, topK: 4))
    let config = try NativeGlmDSAConfiguration(data: data)

    let cpuOut: [Float] = try Device.withDefaultDevice(.cpu) {
      let attention = NativeGlmDSAAttention(config, layer: 0)
      try Self.populateDeterministic(attention, prefix: "gpu.dsa.\(absorbed).")
      let x = Self.deterministicTensor("gpu.dsa.x", [2, 18, 16], scale: 1.5)
      var sel: MLXArray?
      let y = attention(x, cache: nil, selection: &sel)
      eval(y)
      return y.asType(.float32).asArray(Float.self)
    }

    try Device.withDefaultDevice(.gpu) {
      #expect(Device.defaultDevice().deviceType == .gpu)
      let attention = NativeGlmDSAAttention(config, layer: 0)
      try Self.populateDeterministic(attention, prefix: "gpu.dsa.\(absorbed).")
      let x = Self.deterministicTensor("gpu.dsa.x", [2, 18, 16], scale: 1.5)
      let forcedMultiTileBudget = absorbed ? 3 * 2 * 4 * (8 + 4 + 4) : 3 * 2 * 4 * (8 + 4 + 4 * 9)

      var selFull: MLXArray?
      var selMulti: MLXArray?
      let gpuFull = attention(x, cache: nil, selection: &selFull)
      let gpuMulti = attention(x, cache: nil, selection: &selMulti, sparseGatherElementBudget: forcedMultiTileBudget)

      let gpuCache = KVCacheSimple()
      var s1: MLXArray?, s2: MLXArray?
      let c1 = attention(x[0..., ..<8, 0...], cache: gpuCache, selection: &s1)
      let c2 = attention(x[0..., 8..., 0...], cache: gpuCache, selection: &s2)
      let gpuCached = concatenated([c1, c2], axis: 1)
      eval(gpuFull, gpuMulti, gpuCached)

      let cpuArr = MLXArray(cpuOut, gpuFull.shape)
      let tol = Self.fp32MetalTolerance
      let fullVsCPU = abs(gpuFull.asType(.float32) - cpuArr).max().item(Float.self)
      let multiVsCPU = abs(gpuMulti.asType(.float32) - cpuArr).max().item(Float.self)
      let cachedVsCPU = abs(gpuCached.asType(.float32) - cpuArr).max().item(Float.self)
      #expect(fullVsCPU.isFinite && fullVsCPU < tol, "Metal GPU tiled DSA diverged from CPU: \(fullVsCPU) (tol=\(tol))")
      #expect(multiVsCPU.isFinite && multiVsCPU < tol, "Metal GPU multi-tile DSA diverged from CPU: \(multiVsCPU) (tol=\(tol))")
      #expect(cachedVsCPU.isFinite && cachedVsCPU < tol, "Metal GPU cached DSA diverged from CPU: \(cachedVsCPU) (tol=\(tol))")

      // Full-model Pass-1 selection export -> Pass-2 indexer bypass on Metal GPU.
      let model = NativeGlmDSAModel(config)
      try Self.populateDeterministic(model, prefix: "gpu.dsa.model.\(absorbed).")
      let ids = MLXArray([Int32(1), 4, 2, 6, 3, 7, 5, 9, 2, 8], [1, 10])
      let epoch = Glm54SelectionEpoch(epochID: 11)
      let pass1 = model.forward(
        ids,
        cache: nil,
        reusedSelections: nil,
        selectionSink: { layerIndex, queryRange, indices in
          try? epoch.record(physicalLayer: layerIndex, queryRange: queryRange, indices: indices, epochID: 11)
        }
      )
      let pass2 = model.forward(
        ids,
        cache: nil,
        reusedSelections: { layerIndex, queryRange in
          try? epoch.consume(physicalLayer: layerIndex, queryRange: queryRange, epochID: 11)
        },
        selectionSink: nil
      )
      eval(pass1, pass2)
      #expect(model.model.layers[0].attention.indexerInvocationCount == 1)
      #expect(model.model.layers[2].attention.indexerInvocationCount == 1)
      let bypassDiff = abs(pass1.asType(.float32) - pass2.asType(.float32)).max().item(Float.self)
      #expect(bypassDiff.isFinite && bypassDiff < 1e-5, "Metal GPU Pass-2 bypass differed by \(bypassDiff)")
      epoch.releaseAfterPass2()
      #expect(epoch.isReleased && epoch.retainedBytes == 0)
    }
  }

  @Test func glm54JointTwoBankHybridWindowAndProgressiveGateOnMetalGPU() throws {
    let b = 1, h = 4, hKV = 2, qLen = 6, tGlobal = 24, lLocal = 8, dk = 8, dv = 6
    let queryStart = 18
    let scale: Float = 1.0 / sqrt(Float(dk))
    let indexRows: [Int32] = [
      2, 16, 17, 18, 22, 23,
      3, 16, 17, 18, 19, 23,
      4, 16, 18, 19, 20, 23,
      5, 17, 18, 20, 21, 23,
      6, 17, 19, 20, 22, 23,
      7, 18, 19, 21, 22, 23,
    ]
    let localPosList = Array(16 ..< 24).map(Int32.init)

    let cpuRef: [Float] = try Device.withDefaultDevice(.cpu) {
      let out = try glm54JointTwoBankSparseAttention(
        queries: Self.deterministicTensor("gpu.joint.q", [b, h, qLen, dk], scale: 2.0),
        globalKeys: Self.deterministicTensor("gpu.joint.gk", [b, hKV, tGlobal, dk], scale: 2.0),
        globalValues: Self.deterministicTensor("gpu.joint.gv", [b, hKV, tGlobal, dv], scale: 2.0),
        globalIndices: MLXArray(indexRows, [1, 1, qLen, 6]),
        localKeys: Self.deterministicTensor("gpu.joint.lk", [b, hKV, lLocal, dk], scale: 2.5) + 0.35,
        localValues: Self.deterministicTensor("gpu.joint.lv", [b, hKV, lLocal, dv], scale: 2.5) - 0.45,
        localPositions: MLXArray(localPosList),
        queryStartPosition: queryStart,
        scale: scale,
        localWindowSize: 8
      )
      eval(out)
      return out.asType(.float32).asArray(Float.self)
    }

    try Device.withDefaultDevice(.gpu) {
      #expect(Device.defaultDevice().deviceType == .gpu)
      let queries = Self.deterministicTensor("gpu.joint.q", [b, h, qLen, dk], scale: 2.0)
      let globalKeys = Self.deterministicTensor("gpu.joint.gk", [b, hKV, tGlobal, dk], scale: 2.0)
      let globalValues = Self.deterministicTensor("gpu.joint.gv", [b, hKV, tGlobal, dv], scale: 2.0)
      let localKeys = Self.deterministicTensor("gpu.joint.lk", [b, hKV, lLocal, dk], scale: 2.5) + 0.35
      let localValues = Self.deterministicTensor("gpu.joint.lv", [b, hKV, lLocal, dv], scale: 2.5) - 0.45
      let globalIndices = MLXArray(indexRows, [1, 1, qLen, 6])
      let localPositions = MLXArray(localPosList)

      let gpuUntiled = try glm54JointTwoBankSparseAttention(
        queries: queries, globalKeys: globalKeys, globalValues: globalValues, globalIndices: globalIndices,
        localKeys: localKeys, localValues: localValues, localPositions: localPositions,
        queryStartPosition: queryStart, scale: scale, localWindowSize: 8)
      let gpuTiled = try glm54JointTwoBankSparseAttention(
        queries: queries, globalKeys: globalKeys, globalValues: globalValues, globalIndices: globalIndices,
        localKeys: localKeys, localValues: localValues, localPositions: localPositions,
        queryStartPosition: queryStart, scale: scale, localWindowSize: 8, queryTileSize: 2)
      eval(gpuUntiled, gpuTiled)

      let cpuArr = MLXArray(cpuRef, gpuUntiled.shape)
      let tol = Self.fp32MetalTolerance
      let errUntiled = abs(gpuUntiled.asType(.float32) - cpuArr).max().item(Float.self)
      let errTiled = abs(gpuTiled.asType(.float32) - cpuArr).max().item(Float.self)
      #expect(errUntiled.isFinite && errUntiled < tol, "Metal GPU joint two-bank untiled diff \(errUntiled) (tol=\(tol))")
      #expect(errTiled.isFinite && errTiled < tol, "Metal GPU joint two-bank tiled diff \(errTiled) (tol=\(tol))")

      // Strict causality check on Metal GPU: perturbing tokens > 18 must have ZERO leak into query 0.
      let perturbedGK = concatenated([globalKeys[0..., 0..., ..<19, 0...], globalKeys[0..., 0..., 19..., 0...] + 50.0], axis: 2)
      let perturbedLK = concatenated([localKeys[0..., 0..., ..<3, 0...], localKeys[0..., 0..., 3..., 0...] + 50.0], axis: 2)
      let perturbed = try glm54JointTwoBankSparseAttention(
        queries: queries, globalKeys: perturbedGK, globalValues: globalValues, globalIndices: globalIndices,
        localKeys: perturbedLK, localValues: localValues, localPositions: localPositions,
        queryStartPosition: queryStart, scale: scale, localWindowSize: 8)
      eval(perturbed)
      let leak = abs(perturbed[0..., 0..., 0 ..< 1, 0...] - gpuUntiled[0..., 0..., 0 ..< 1, 0...]).max().item(Float.self)
      #expect(leak == 0.0, "Metal GPU causality leak \(leak)")

      // Hybrid local window snapshot/restore + verify undo journal across ring wrap on Metal GPU.
      let w = 8
      for targetPos in [w - 1, w, w + 1, 2 * w + 5] {
        let g = KVCacheSimple()
        let l = Glm54HybridLocalWindowCache(capacity: w)
        let caches: [KVCache] = [g, l]
        let plan = try #require(NativeUniversalPromptCheckpoints.Plan.inspect(caches))
        let k = Self.deterministicTensor("gpu.win.k.\(targetPos)", [1, 2, targetPos, 4], scale: 3.0)
        let v = Self.deterministicTensor("gpu.win.v.\(targetPos)", [1, 2, targetPos, 4], scale: 3.0)
        _ = g.update(keys: k, values: v)
        _ = l.updateForPass2(keys: k, values: v)
        eval(g.innerState() + l.innerState())
        let snapBefore = try #require(l.chronologicalKeysValuesAndPositions())
        let expectedK = snapBefore.keys.asArray(Float.self)
        let expectedV = snapBefore.values.asArray(Float.self)
        let cp = try #require(NativeUniversalPromptCheckpoints.capture(caches, plan: plan, position: targetPos))

        let dec = Self.deterministicTensor("gpu.win.dec.\(targetPos)", [1, 2, 13, 4], scale: 5.0)
        _ = g.update(keys: dec, values: dec)
        _ = l.updateForPass2(keys: dec, values: dec)
        eval(g.innerState() + l.innerState())

        #expect(NativeUniversalPromptCheckpoints.restore(caches, plan: plan, to: cp))
        let restored = try #require(l.chronologicalKeysValuesAndPositions())
        #expect(restored.keys.asArray(Float.self) == expectedK)
        #expect(restored.values.asArray(Float.self) == expectedV)
      }

      // Verify undo journal on Metal GPU across post-wrap boundary & overflow.
      for (capacity, prefixLen, draftCount) in [(8, 22, 5), (4, 11, 6)] {
        let pK = Self.deterministicTensor("gpu.undo.pk.\(capacity)", [1, 2, prefixLen, 4], scale: 4.0)
        let pV = Self.deterministicTensor("gpu.undo.pv.\(capacity)", [1, 2, prefixLen, 4], scale: 4.0)
        let vK = Self.deterministicTensor("gpu.undo.vk.\(capacity)", [1, 2, draftCount, 4], scale: 4.0) + 10.0
        let vV = Self.deterministicTensor("gpu.undo.vv.\(capacity)", [1, 2, draftCount, 4], scale: 4.0) - 10.0
        for accepted in 0 ... draftCount {
          let truth = Glm54HybridLocalWindowCache(capacity: capacity)
          _ = truth.updateForPass2(keys: pK, values: pV)
          if accepted > 0 {
            _ = truth.updateForPass2(keys: vK[0..., 0..., 0 ..< accepted, 0...], values: vV[0..., 0..., 0 ..< accepted, 0...])
          }
          let cand = Glm54HybridLocalWindowCache(capacity: capacity)
          _ = cand.updateForPass2(keys: pK, values: pV)
          _ = try cand.updateForVerify(keys: vK, values: vV)
          try cand.commitVerify(acceptedDrafts: accepted, includesAnchor: false)
          eval(cand.innerState() + truth.innerState())
          let cC = try #require(cand.chronologicalKeysValuesAndPositions())
          let tC = try #require(truth.chronologicalKeysValuesAndPositions())
          #expect(cC.keys.asArray(Float.self) == tC.keys.asArray(Float.self))
          #expect(cC.values.asArray(Float.self) == tC.values.asArray(Float.self))
          #expect(cC.positions.asArray(Int32.self) == tC.positions.asArray(Int32.self))
        }
      }

      // Pass-bound Gated Progressive Updates on Metal GPU.
      let gate = Glm54GatedProgressiveUpdate(physicalLayer: 26, passIndex: 1, hiddenSize: 12, mode: .channelwise)
      try Self.populateDeterministic(gate, prefix: "gpu.gate.")
      let xPrev = Self.deterministicTensor("gpu.gate.prev", [2, 5, 12], scale: 2.0)
      let hCand = Self.deterministicTensor("gpu.gate.cand", [2, 5, 12], scale: 8.0)
      let (gpuGateOut, beta) = gate(previous: xPrev, candidate: hCand)
      let expected = xPrev + beta * (hCand - xPrev)
      eval(gpuGateOut, beta, expected)
      #expect(abs(gpuGateOut - expected).max().item(Float.self) < 1e-5)
    }
  }

  // MARK: - 2. Metal GPU Parity for Wave 4B-1 Dory Active Owners, -0.0 Detachment & Inkling Rollback

  @Test func doryActiveOwnersNegativeZeroDetachmentAndInklingRollbackOnMetalGPU() throws {
    try Device.withDefaultDevice(.gpu) {
      #expect(Device.defaultDevice().deviceType == .gpu)

      // A. Strict -0.0 sign-bit preservation on Metal GPU for F32, F16, BF16.
      let f32 = MLXArray([Float(-0.0), Float(0.0), Float(-1.5), Float(3.25)] + (4 ..< 32).map { Float($0) * -0.25 }, [4, 8])
      let f32Det = ExactLeafSnapshot.independentContiguous(f32)
      let f16 = MLXArray([Float16(-0.0), Float16(0.0), Float16(-2.0), Float16(0.5)] + (4 ..< 32).map { Float16($0) * Float16(0.25) }, [4, 8])
      let f16Det = ExactLeafSnapshot.independentContiguous(f16)
      let bf16Raw: [UInt16] = [0x8000, 0x0000, 0xbf80, 0x3f80] + (4 ..< 32).map { UInt16(0x3f80 + $0) }
      let bf16 = MLXArray(bf16Raw, [4, 8]).view(dtype: .bfloat16)
      let bf16Det = ExactLeafSnapshot.independentContiguous(bf16)
      eval(f32, f32Det, f16, f16Det, bf16, bf16Det)
      let f32Bits = f32Det.reshaped([-1]).view(dtype: .uint32).asArray(UInt32.self)
      let f16Bits = f16Det.reshaped([-1]).view(dtype: .uint16).asArray(UInt16.self)
      let bf16Bits = bf16Det.reshaped([-1]).view(dtype: .uint16).asArray(UInt16.self)
      #expect(f32Bits[0] == 0x8000_0000 && f32Bits[1] == 0x0000_0000, "F32 -0.0 sign bit must survive Metal GPU detachment")
      #expect(f16Bits[0] == 0x8000 && f16Bits[1] == 0x0000, "F16 -0.0 sign bit must survive Metal GPU detachment")
      #expect(bf16Bits == bf16Raw, "BF16 -0.0 sign bit must survive Metal GPU detachment")

      // B. Live Dory reduced-depth active owners (P=1, P=2) + Universal Prefix Cache on Metal GPU.
      MLXRandom.seed(2026_1125_01)
      let doryCfg = try Self.makeTinyDoryConfig()
      let dory = NativeDoryModel(doryCfg)
      eval(dory)

      for (loops, expectedOwners) in [(1, 4), (2, 6)] {
        try NativeDoryLoopSelection.withResolved(dory, loops: loops) {
          let cache = try dory.newCache(parameters: nil)
          #expect(cache.count == expectedOwners)
          let plan = try #require(NativeUniversalPromptCheckpoints.Plan.inspect(cache))
          let prefill = PrefillParameters(stepSize: 8, chunking: .remainder)
          let prompt1 = Array(1 ... 18)
          let schedule1 = try #require(NativePromptSchedule.standard(tokens: prompt1.count, prefill: prefill, reservesFinalToken: true))
          let recorder = NativeUniversalCheckpointRecorder(plan: plan, schedule: schedule1, step: 8)
          var cursor = 0
          for count in schedule1.chunks {
            let chunk = MLXArray(prompt1[cursor ..< (cursor + count)].map(Int32.init)).reshaped([1, count])
            let out = dory(chunk, cache: cache)
            eval(out, cache)
            cursor += count
            if cursor < prompt1.count { recorder.chunkEnded(at: cursor, cache: cache) }
          }
          recorder.promptEnded(cache: cache)
          let kept = try #require(recorder.checkpoints)

          let store = NativePromptReuse()
          let governor = EngineGovernor(observeSystem: false)
          let scheduleKey = "gpu-dory/schedule:" + dory.executionSchedule().fingerprint.keyComponent
          let admission1 = store.begin(partition: .default)
          #expect(store.stage(
            admission: admission1, key: scheduleKey, prompt: prompt1, cache: cache,
            boundary: Self.testBoundary(tokens: prompt1.count, schedule: schedule1), universal: kept))
          #expect(store.commit(reserve: Self.reserve(governor)))

          let prompt2 = Array(prompt1.prefix(16)) + [40, 41, 42]
          let schedule2 = try #require(NativePromptSchedule.standard(tokens: prompt2.count, prefill: prefill, reservesFinalToken: true))
          let reused = try #require(store.take(
            admission: store.begin(partition: .default), key: scheduleKey, prompt: prompt2, schedule: schedule2))
          #expect(reused.tokens == 16 && reused.cache.count == expectedOwners)

          var warmCursor = 16
          var warmLogits: MLXArray?
          for count in try #require(schedule2.remaining(after: 16)) {
            let chunk = MLXArray(prompt2[warmCursor ..< (warmCursor + count)].map(Int32.init)).reshaped([1, count])
            warmLogits = dory(chunk, cache: reused.cache)
            eval(warmLogits!, reused.cache)
            warmCursor += count
          }

          let coldCache = try dory.newCache(parameters: nil)
          var coldCursor = 0
          var coldLogits: MLXArray?
          for count in schedule2.chunks {
            let chunk = MLXArray(prompt2[coldCursor ..< (coldCursor + count)].map(Int32.init)).reshaped([1, count])
            coldLogits = dory(chunk, cache: coldCache)
            eval(coldLogits!, coldCache)
            coldCursor += count
          }
          let warmLast = try #require(warmLogits)[0, -1].asType(.float32)
          let coldLast = try #require(coldLogits)[0, -1].asType(.float32)
          let maxDiff = abs(warmLast - coldLast).max().item(Float.self)
          #expect(maxDiff.isFinite && maxDiff < 1e-3, "Metal GPU Dory P=\(loops) warm vs cold diff=\(maxDiff)")
        }
      }

      // C. Inkling2RollbackCarrier + LeafVerifyTransaction cancelVerify past SWA wrap on Metal GPU.
      MLXRandom.seed(2026_1125_02)
      let inkCfg = try Self.makeTinyInklingConfig(slidingWindow: 6, numPasses: 2)
      let ink = InklingModel(inkCfg)
      eval(ink)
      let carrier = Inkling2RollbackCarrier(configuration: inkCfg, rollbackSlack: 8)
      let refCarrier = Inkling2RollbackCarrier(configuration: inkCfg, rollbackSlack: 8)
      let prompt = MLXArray([Int32(1), 4, 7, 11, 15, 19, 23, 27, 31, 35]).reshaped([1, 10])
      _ = ink(prompt, cache: carrier.caches)
      _ = ink(prompt, cache: refCarrier.caches)
      eval(carrier.caches + refCarrier.caches)
      try carrier.assertConsistent()

      try carrier.beginVerify(blockLength: 4)
      let badBlock = MLXArray([Int32(5), 9, 13, 17]).reshaped([1, 4])
      let (vLogits, _, _) = ink.forwardForVerify(badBlock, cache: carrier.caches)
      eval(vLogits)
      carrier.cancelVerify()
      try carrier.assertConsistent()
      #expect(carrier.offset == 10)

      let nextTok = MLXArray([Int32(42)]).reshaped([1, 1])
      let afterCancel = ink(nextTok, cache: carrier.caches)
      let cleanRef = ink(nextTok, cache: refCarrier.caches)
      eval(afterCancel, cleanRef)
      let inkDiff = abs(afterCancel.asType(.float32) - cleanRef.asType(.float32)).max().item(Float.self)
      #expect(inkDiff.isFinite && inkDiff < 1e-3, "Metal GPU Inkling cancelVerify diff=\(inkDiff)")
    }
  }

  // MARK: - 3. Real Cached Checkpoint Qualification on M5 Max Metal GPU (Opt-In Env Vars)

  /// Builds a ~2,450-token deterministic shared system prompt so Turn 2 (divergent user query) crosses
  /// M5 Max's native `ChipTuning.current.prefillChunk` (`2048` tokens) and exercises real interior
  /// universal/recurrent checkpoint capture & restore at position `2048` (32x past `IQuestLoopCoder`'s
  /// `RotatingKVCache(64)` wrap boundary and across `SenseNova-Loop`'s 2-pass shared-weight GatedDeltaNet + mHC).
  private static func sharedLongSystemPrompt() -> String {
    var lines = [
      "You are Orvlet's local verification assistant. Follow every rule below precisely and answer concisely in plain English.",
    ]
    for i in 1 ... 72 {
      lines.append(
        "Rule \(i): Keep deterministic arithmetic accurate, avoid fabricating external APIs, verify index bounds before slicing buffers, and preserve lossless local cache state across turn boundaries."
      )
    }
    return lines.joined(separator: "\n")
  }

  private enum RealPrefixMode {
    /// >2048-token shared system prompt with a divergent Turn-2 user query (crosses M5 Max's native
    /// 2048-token prefill chunk grid to exercise interior universal/recurrent checkpoint restore).
    case divergentInteriorLongPrefix
    /// Compact exact-repeat prompt (avoids multi-minute USB-C paging of 159 GB `experts.bin` while
    /// proving real universal `end` checkpoint + boundary-row replay and identical greedy output).
    case exactBoundaryCompactPrefix
  }

  private static func runRealTwoTurnMetalGPUQualification(
    label: String,
    folder: String,
    maxTokens: Int = 24,
    mode: RealPrefixMode = .divergentInteriorLongPrefix
  ) async throws {
    var options = EngineOptions()
    options.home = "/nonexistent"
    options.promptReuse = true
    options.libraryFolders = [EngineLibraryFolder(id: label, path: folder)]
    let host = EngineModelHost(governor: EngineGovernor(observeSystem: false), options: options)
    let entry = try #require(await host.models(refresh: true).first {
      URL(fileURLWithPath: $0.path).standardizedFileURL.path == URL(fileURLWithPath: folder).standardizedFileURL.path
    }, "\(label): checkpoint not discovered at \(folder)")

    defer {
      Task {
        _ = try? await host.unload(model: entry.id)
        Memory.clearCache()
      }
    }

    let systemPrompt = mode == .divergentInteriorLongPrefix
      ? sharedLongSystemPrompt()
      : "You are Orvlet's local verification assistant. Answer concisely with the final numeric result."

    // Turn 1: Cold load + prefill + greedy decode.
    let turn1Messages = [
      LocalChatMessage(role: .system, content: systemPrompt),
      LocalChatMessage(role: .user, content: "What is 17 * 23? Reply with just the number."),
    ]
    let t1Start = Date.timeIntervalSinceReferenceDate
    let turn1 = try await host.complete(
      model: entry.id,
      messages: turn1Messages,
      maxTokens: maxTokens,
      temperature: 0
    )
    let t1Sec = Date.timeIntervalSinceReferenceDate - t1Start

    // Turn 2: Divergent interior-checkpoint hit (>2048) or exact universal boundary replay.
    let turn2Messages: [LocalChatMessage] = switch mode {
    case .divergentInteriorLongPrefix:
      [
        LocalChatMessage(role: .system, content: systemPrompt),
        LocalChatMessage(role: .user, content: "What is 19 * 21? Reply with just the number."),
      ]
    case .exactBoundaryCompactPrefix:
      turn1Messages
    }
    let t2Start = Date.timeIntervalSinceReferenceDate
    let turn2 = try await host.complete(
      model: entry.id,
      messages: turn2Messages,
      maxTokens: maxTokens,
      temperature: 0
    )
    let t2Sec = Date.timeIntervalSinceReferenceDate - t2Start

    let t1Snippet = (turn1.text.isEmpty ? (turn1.reasoning ?? "") : turn1.text)
      .replacingOccurrences(of: "\n", with: " ")
      .prefix(120)
    let t2Snippet = (turn2.text.isEmpty ? (turn2.reasoning ?? "") : turn2.text)
      .replacingOccurrences(of: "\n", with: " ")
      .prefix(120)

    print(
      """
      === WAVE4B REAL M5 MAX GPU [\(label)] ===
      modelId: \(entry.id)
      turn1: prompt=\(turn1.promptTokens) cached=\(turn1.cachedPromptTokens) out=\(turn1.outputTokens) finish=\(turn1.finishReason) elapsed=\(String(format: "%.2f", t1Sec))s mtp=\(String(describing: turn1.selfSpeculationUsage)) text="\(t1Snippet)"
      turn2: prompt=\(turn2.promptTokens) cached=\(turn2.cachedPromptTokens) out=\(turn2.outputTokens) finish=\(turn2.finishReason) elapsed=\(String(format: "%.2f", t2Sec))s mtp=\(String(describing: turn2.selfSpeculationUsage)) text="\(t2Snippet)"
      ==========================================
      """)

    let minChunk = ChipTuning.current.prefillChunk
    if mode == .divergentInteriorLongPrefix {
      #expect(turn1.promptTokens > minChunk, "\(label) Turn 1 prompt (\(turn1.promptTokens)) must exceed chip prefillChunk (\(minChunk))")
      #expect(turn2.cachedPromptTokens >= minChunk, "\(label) Turn 2 should hit interior checkpoint at >= \(minChunk), got \(turn2.cachedPromptTokens)")
    } else {
      #expect(turn2.cachedPromptTokens == turn1.promptTokens, "\(label) exact Turn 2 should reuse all \(turn1.promptTokens) prompt tokens, got \(turn2.cachedPromptTokens)")
      #expect(turn2.text == turn1.text && turn2.reasoning == turn1.reasoning, "\(label) exact universal boundary replay must match cold greedy output")
    }
    #expect(turn1.outputTokens > 0, "\(label) Turn 1 emitted zero tokens")
    #expect(turn2.outputTokens > 0, "\(label) Turn 2 emitted zero tokens")

    _ = try? await host.unload(model: entry.id)
    Memory.clearCache()
  }

  @Test func realGlm53FlashPagedMetalGPUAndUniversalPrefixReuse() async throws {
    guard let folder = ProcessInfo.processInfo.environment["ORVLET_WAVE4B_GLM53_DIR"], !folder.isEmpty else {
      print("skipped: set ORVLET_WAVE4B_GLM53_DIR")
      return
    }
    try await Self.runRealTwoTurnMetalGPUQualification(
      label: "GLM-5.3-Flash-4bit-paged",
      folder: folder,
      maxTokens: 8,
      mode: .exactBoundaryCompactPrefix
    )
  }

  @Test func realSenseNovaLoop9BMetalGPUAndUniversalPrefixReuse() async throws {
    guard let folder = ProcessInfo.processInfo.environment["ORVLET_WAVE4B_SENSENOVA_DIR"], !folder.isEmpty else {
      print("skipped: set ORVLET_WAVE4B_SENSENOVA_DIR")
      return
    }
    try await Self.runRealTwoTurnMetalGPUQualification(label: "SenseNova-Loop-9B-Preview", folder: folder, maxTokens: 24)
  }

  @Test func realIQuestLoopCoder40BMetalGPUAndUniversalPrefixReuse() async throws {
    guard let folder = ProcessInfo.processInfo.environment["ORVLET_WAVE4B_IQUEST_DIR"], !folder.isEmpty else {
      print("skipped: set ORVLET_WAVE4B_IQUEST_DIR")
      return
    }
    try await Self.runRealTwoTurnMetalGPUQualification(label: "IQuest-Coder-V1-40B-Loop-4bit", folder: folder, maxTokens: 24)
  }
}
