// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import MLXLLM
import MLXLMCommon
import MLXNN
import Testing
@testable import OrvletEngine

@Suite struct NativeBailingLing3Row3336Tests {
  private static var realLing30TinyPath: String? {
    guard let root = ProcessInfo.processInfo.environment["ORVLET_LOCAL_MODELS_DIR"],
      !root.isEmpty
    else {
      return nil
    }
    return URL(fileURLWithPath: root, isDirectory: true)
      .appendingPathComponent("inclusionAI--Ling-3.0-tiny", isDirectory: true).path
  }

  // MARK: - Deterministic Weight Generator (Matches Python mlx_lm CPU Golden Oracle)

  private static func fnv1a32(_ text: String) -> UInt32 {
    var h: UInt32 = 2_166_136_261
    for byte in text.utf8 {
      h ^= UInt32(byte)
      h = h &* 16_777_619
    }
    return h
  }

  private static func canonicalWeightKey(_ key: String) -> String {
    key.replacingOccurrences(of: ".mlp.gate.gate_proj.", with: ".mlp.gate.")
  }

  private static func populateDeterministicWeights(
    for model: NativeBailingBaseModel,
    baseSeed: UInt32
  ) throws {
    let flat = model.parameters().flattened()
    var updated: [String: MLXArray] = [:]
    updated.reserveCapacity(flat.count)
    for (key, arr) in flat {
      let canon = canonicalWeightKey(key)
      let seed = (fnv1a32(canon) &+ baseSeed) & 0xFFFF
      let count = arr.size
      let scale: Double
      let bias: Double
      if key.hasSuffix(".A_log") {
        scale = 0.3
        bias = 0.5
      } else if key.hasSuffix(".dt_bias") {
        scale = 0.1
        bias = 0.0
      } else if key.hasSuffix(".expert_bias") {
        scale = 0.05
        bias = 0.0
      } else if arr.ndim == 1 && key.hasSuffix(".weight") {
        scale = 0.05
        bias = 1.0
      } else {
        scale = 0.08
        bias = 0.0
      }
      var values = [Float](repeating: 0, count: count)
      let seedTerm = Double(seed) * 0.13
      for i in 0..<count {
        values[i] = Float(bias + sin(Double(i + 1) * 0.37 + seedTerm) * scale)
      }
      updated[key] = MLXArray(values).reshaped(arr.shape).asType(.float32)
    }
    try model.update(parameters: ModuleParameters.unflattened(updated), verify: [.all])
    eval(model)
  }

  // MARK: - Tiny Test Configs (Exact Shapes Matching Python mlx_lm Golden Run)

  private static func tinyV3Config() -> [String: Any] {
    [
      "model_type": "bailing_hybrid",
      "architectures": ["BailingMoeV3ForCausalLM"],
      "vocab_size": 32,
      "hidden_size": 16,
      "intermediate_size": 24,
      "moe_intermediate_size": 12,
      "moe_shared_expert_intermediate_size": 12,
      "num_hidden_layers": 4,
      "num_attention_heads": 2,
      "num_key_value_heads": 2,
      "num_experts": 4,
      "num_experts_per_tok": 2,
      "num_shared_experts": 1,
      "first_k_dense_replace": 1,
      "n_group": 2,
      "topk_group": 1,
      "routed_scaling_factor": 2.5,
      "layer_group_size": 4,
      "head_dim": 8,
      "q_lora_rank": 8,
      "kv_lora_rank": 8,
      "qk_nope_head_dim": 4,
      "qk_rope_head_dim": 4,
      "v_head_dim": 4,
      "short_conv_kernel_size": 4,
      "kda_lower_bound": -5.0,
      "kda_safe_gate": true,
      "no_kda_lora": true,
      "rms_norm_eps": 1e-6,
      "rope_theta": 10_000.0,
      "max_position_embeddings": 1024,
      "rope_interleave": true,
      "tie_word_embeddings": false,
    ]
  }

  private static func tinyHybridGLAConfig() -> [String: Any] {
    [
      "model_type": "bailing_hybrid",
      "architectures": ["BailingHybridForCausalLM"],
      "vocab_size": 32,
      "hidden_size": 16,
      "intermediate_size": 24,
      "moe_intermediate_size": 12,
      "moe_shared_expert_intermediate_size": 12,
      "num_hidden_layers": 4,
      "num_attention_heads": 2,
      "num_key_value_heads": 2,
      "num_experts": 4,
      "num_experts_per_tok": 2,
      "num_shared_experts": 1,
      "n_group": 2,
      "topk_group": 1,
      "first_k_dense_replace": 1,
      "layer_group_size": 4,
      "group_norm_size": 1,
      "rms_norm_eps": 1e-6,
      "rope_theta": 10_000.0,
      "max_position_embeddings": 1024,
      "routed_scaling_factor": 2.5,
      "head_dim": 8,
      "q_lora_rank": 8,
      "kv_lora_rank": 8,
      "qk_rope_head_dim": 4,
      "qk_nope_head_dim": 4,
      "v_head_dim": 4,
      "rope_interleave": true,
      "partial_rotary_factor": 0.5,
      "use_qkv_bias": false,
      "use_bias": false,
      "use_qk_norm": true,
      "score_function": "sigmoid",
      "norm_topk_prob": true,
      "moe_router_enable_expert_bias": true,
      "tie_word_embeddings": false,
    ]
  }

  private static func tinyMoeLinearConfig() -> [String: Any] {
    [
      "model_type": "bailing_moe_linear",
      "architectures": ["BailingMoeLinearForCausalLM"],
      "vocab_size": 32,
      "hidden_size": 16,
      "intermediate_size": 24,
      "moe_intermediate_size": 12,
      "moe_shared_expert_intermediate_size": 12,
      "num_hidden_layers": 4,
      "num_attention_heads": 2,
      "num_key_value_heads": 2,
      "head_dim": 8,
      "num_experts": 4,
      "num_experts_per_tok": 2,
      "num_shared_experts": 1,
      "n_group": 2,
      "topk_group": 1,
      "first_k_dense_replace": 1,
      "layer_group_size": 4,
      "group_norm_size": 1,
      "rms_norm_eps": 1e-6,
      "rope_theta": 10_000.0,
      "max_position_embeddings": 1024,
      "routed_scaling_factor": 2.5,
      "rope_traditional": false,
      "partial_rotary_factor": 0.5,
      "use_qkv_bias": false,
      "use_bias": false,
      "use_qk_norm": true,
      "score_function": "sigmoid",
      "norm_topk_prob": true,
      "moe_router_enable_expert_bias": true,
      "moe_router_enable_shared_expert": true,
      "tie_word_embeddings": false,
      "norm_head": false,
    ]
  }

  private static func maxAbsDiff(_ actual: [Float], _ expected: [Float]) -> Float {
    precondition(actual.count == expected.count)
    var best: Float = 0
    for i in 0..<actual.count {
      best = max(best, abs(actual[i] - expected[i]))
    }
    return best
  }

  // MARK: - 1. Numerical Parity Against Python mlx_lm CPU Golden Logits (All 3 Variants)

  @Test func mlxLmGoldenParityAllThreeVariantsOnPureCPU() async throws {
    await NativePopularModelFamiliesRegistration.registerAll()

    // Golden reference vectors generated by Python `mlx_lm.models.{bailing_moe_v3,bailing_hybrid,bailing_moe_linear}`
    // under `mx.set_default_device(mx.cpu)` on prompt=[[1,5,9,13]], step1=[[7]], step2=[[21]].
    struct GoldenCase {
      let name: String
      let config: [String: Any]
      let expectedType: AnyClass
      let baseSeed: UInt32
      let goldenPrefill: [Float]
      let goldenStep1: [Float]
      let goldenStep2: [Float]
    }

    let cases: [GoldenCase] = [
      GoldenCase(
        name: "bailing_moe_v3",
        config: Self.tinyV3Config(),
        expectedType: NativeBailingMoeV3Model.self,
        baseSeed: 101,
        goldenPrefill: [0.399179, 0.310336, 0.181006, 0.028062, -0.128543, -0.268378, -0.373201, -0.429336],
        goldenStep1: [-0.278165, -0.131642, 0.032055, 0.19157, 0.326093, 0.418074, 0.455513, 0.433526],
        goldenStep2: [0.585264, 0.686681, 0.698514, 0.619218, 0.45914, 0.239162, -0.012018, -0.261629]),
      GoldenCase(
        name: "bailing_hybrid",
        config: Self.tinyHybridGLAConfig(),
        expectedType: NativeBailingHybridGLAModel.self,
        baseSeed: 202,
        goldenPrefill: [0.559159, 0.297781, -0.002446, -0.302354, -0.562816, -0.749854, -0.839065, -0.818812],
        goldenStep1: [-0.84795, -0.917561, -0.867468, -0.704204, -0.44907, -0.135351, 0.196027, 0.501831],
        goldenStep2: [-0.141803, 0.177193, 0.473073, 0.707236, 0.849132, 0.880251, 0.796532, 0.608898]),
      GoldenCase(
        name: "bailing_moe_linear",
        config: Self.tinyMoeLinearConfig(),
        expectedType: NativeBailingMoeLinearModel.self,
        baseSeed: 303,
        goldenPrefill: [0.562676, 0.786522, 0.907758, 0.910568, 0.794585, 0.574941, 0.280289, -0.050928],
        goldenStep1: [0.151143, -0.159623, -0.449565, -0.680856, -0.823323, -0.858379, -0.781451, -0.602575],
        goldenStep2: [-0.65303, -0.837822, -0.913313, -0.869652, -0.712537, -0.462464, -0.152058, 0.178186]),
    ]

    for item in cases {
      let data = try JSONSerialization.data(withJSONObject: item.config)
      let modelType = try #require(item.config["model_type"] as? String)
      let created = try await LLMTypeRegistry.shared.createModel(configuration: data, modelType: modelType)
      let model = try #require(created as? NativeBailingBaseModel)
      #expect(type(of: model) === item.expectedType)

      try Device.withDefaultDevice(.cpu) {
        // Derived constants such as Lightning Attention slopes must NEVER appear as trainable/checkpoint parameters.
        #expect(!model.parameters().flattened().contains { $0.0.hasSuffix(".slope") })
        try Self.populateDeterministicWeights(for: model, baseSeed: item.baseSeed)
        let cache = try model.newCache(parameters: nil)
        #expect(cache.count == 4)
        #expect(cache[0] is MambaCache)
        #expect(cache[1] is MambaCache)
        #expect(cache[2] is MambaCache)
        #expect(cache[3] is KVCacheSimple)

        let prompt = MLXArray([Int32(1), 5, 9, 13]).reshaped(1, 4)
        let step1 = MLXArray([Int32(7)]).reshaped(1, 1)
        let step2 = MLXArray([Int32(21)]).reshaped(1, 1)

        let pOut = model(prompt, cache: cache)[0, -1, ..<8].asType(.float32)
        let s1Out = model(step1, cache: cache)[0, -1, ..<8].asType(.float32)
        let s2Out = model(step2, cache: cache)[0, -1, ..<8].asType(.float32)
        eval(pOut, s1Out, s2Out)

        let pDiff = Self.maxAbsDiff(pOut.asArray(Float.self), item.goldenPrefill)
        let s1Diff = Self.maxAbsDiff(s1Out.asArray(Float.self), item.goldenStep1)
        let s2Diff = Self.maxAbsDiff(s2Out.asArray(Float.self), item.goldenStep2)

        #expect(pDiff < 1e-4, "\(item.name) prefill diff vs Python mlx_lm: \(pDiff)")
        #expect(s1Diff < 1e-4, "\(item.name) decode step 1 diff vs Python mlx_lm: \(s1Diff)")
        #expect(s2Diff < 1e-4, "\(item.name) decode step 2 diff vs Python mlx_lm: \(s2Diff)")
      }
    }
  }

  // MARK: - 2. Prefill + 1-Token Decode vs Full-Sequence Equivalence (All 3 Variants)

  @Test func prefillPlusDecodeMatchesFullSequenceAllThreeVariantsOnPureCPU() throws {
    let variants: [(String, [String: Any], UInt32)] = [
      ("bailing_moe_v3", Self.tinyV3Config(), 101),
      ("bailing_hybrid", Self.tinyHybridGLAConfig(), 202),
      ("bailing_moe_linear", Self.tinyMoeLinearConfig(), 303),
    ]

    for (name, configObj, seed) in variants {
      let data = try JSONSerialization.data(withJSONObject: configObj)
      let model = try NativeBailingLing3ArchitectureRegistration.createModel(configurationData: data)

      try Device.withDefaultDevice(.cpu) {
        try Self.populateDeterministicWeights(for: model, baseSeed: seed)

        let full = MLXArray([Int32(1), 5, 9, 13, 7, 21]).reshaped(1, 6)
        let fullLogits = model(full, cache: nil).asType(.float32)
        eval(fullLogits)

        let cache = try model.newCache(parameters: nil)
        let pLogits = model(full[0..., ..<4], cache: cache).asType(.float32)
        let d1Logits = model(full[0..., 4..<5], cache: cache).asType(.float32)
        let d2Logits = model(full[0..., 5..<6], cache: cache).asType(.float32)
        let stitched = concatenated([pLogits, d1Logits, d2Logits], axis: 1)
        eval(stitched)

        let diff = abs(fullLogits - stitched).max().item(Float.self)
        #expect(diff < 1e-4, "\(name) cached prefill+decode diverged from full forward by \(diff)")
      }
    }
  }

  // MARK: - 3. Recurrent & KV Cache Rollback Equivalence (All 3 Variants)

  @Test func recurrentAndKVCacheRollbackEquivalenceAllThreeVariantsOnPureCPU() throws {
    let variants: [(String, [String: Any], UInt32)] = [
      ("bailing_moe_v3", Self.tinyV3Config(), 101),
      ("bailing_hybrid", Self.tinyHybridGLAConfig(), 202),
      ("bailing_moe_linear", Self.tinyMoeLinearConfig(), 303),
    ]

    for (name, configObj, seed) in variants {
      let data = try JSONSerialization.data(withJSONObject: configObj)
      let model = try NativeBailingLing3ArchitectureRegistration.createModel(configurationData: data)
      #expect(model.maximumNativeTargetCacheRewind >= 4)

      try Device.withDefaultDevice(.cpu) {
        try Self.populateDeterministicWeights(for: model, baseSeed: seed)

        let prefix = MLXArray([Int32(1), 5, 9, 13]).reshaped(1, 4)
        let verifyBlock = MLXArray([Int32(7), 21, 3]).reshaped(1, 3)
        let followA = MLXArray([Int32(11)]).reshaped(1, 1)
        let followB = MLXArray([Int32(19)]).reshaped(1, 1)

        // Clean reference runs for kept=0 (abort), kept=1, kept=2.
        func cleanDecode(_ seq: [Int32]) throws -> MLXArray {
          let c = try model.newCache(parameters: nil)
          let pOut = model(MLXArray(Array(seq.prefix(4))).reshaped(1, 4), cache: c)
          eval(pOut)
          var last = pOut
          for tok in seq.dropFirst(4) {
            last = model(MLXArray([tok]).reshaped(1, 1), cache: c)
            eval(last)
          }
          return last.asType(.float32)
        }

        let refAfterAbort = try cleanDecode([1, 5, 9, 13, 7])
        let refAfterKeep1 = try cleanDecode([1, 5, 9, 13, 7, 11])
        let refAfterKeep2 = try cleanDecode([1, 5, 9, 13, 7, 21, 19])

        // (a) Verify NativeRecurrentCheckpoints recognizes cache layout (3 MambaCache + 1 KVCacheSimple).
        let cache = try model.newCache(parameters: nil)
        #expect(NativeRecurrentCheckpoints.recurrentLayers(cache) == [0, 1, 2])
        let session = NativeBailingRollbackSession(cache: cache)

        let prefillOut = model(prefix, cache: cache)
        eval(prefillOut)
        let prefixSnap = session.snapshot()
        #expect(prefixSnap.offset == 4)

        // (b) Speculative verify 3 tokens -> commitVerify(keptTokens: 1) -> decode followA.
        let v1 = try session.runVerifyForward(model: model, tokens: verifyBlock)
        eval(v1)
        try session.commitVerify(keptTokens: 1)
        #expect(session.currentOffset == 5)
        let afterKeep1 = model(followA, cache: cache).asType(.float32)
        eval(afterKeep1)
        let diffKeep1 = abs(afterKeep1 - refAfterKeep1).max().item(Float.self)
        #expect(diffKeep1 < 1e-5, "\(name) commitVerify(kept=1) diverged by \(diffKeep1)")

        // (c) Restore snapshot back to offset 4 -> verify 3 tokens -> commitVerify(keptTokens: 2) -> decode followB.
        try session.restore(prefixSnap)
        #expect(session.currentOffset == 4)
        let v2 = try session.runVerifyForward(model: model, tokens: verifyBlock)
        eval(v2)
        try session.commitVerify(keptTokens: 2)
        #expect(session.currentOffset == 6)
        let afterKeep2 = model(followB, cache: cache).asType(.float32)
        eval(afterKeep2)
        let diffKeep2 = abs(afterKeep2 - refAfterKeep2).max().item(Float.self)
        #expect(diffKeep2 < 1e-5, "\(name) commitVerify(kept=2) diverged by \(diffKeep2)")

        // (d) Restore snapshot back to offset 4 -> verify 3 tokens -> abortVerify() -> decode [7].
        try session.restore(prefixSnap)
        let v3 = try session.runVerifyForward(model: model, tokens: verifyBlock)
        eval(v3)
        try session.abortVerify()
        #expect(session.currentOffset == 4)
        let afterAbort = model(MLXArray([Int32(7)]).reshaped(1, 1), cache: cache).asType(.float32)
        eval(afterAbort)
        let diffAbort = abs(afterAbort - refAfterAbort).max().item(Float.self)
        #expect(diffAbort < 1e-5, "\(name) abortVerify diverged by \(diffAbort)")

        // (e) Verify `MambaCache.orvletSpeculativeCheckpoints()` contract & authoritative KVCacheSimple
        //     offset synchronization: simulate `MLXLMCommon.rewindSpeculativePromptCache` trimming
        //     `KVCacheSimple` by 2 tokens and restoring `MambaCache` state to prefix 1 while leaving
        //     `MambaCache.offset` at the pre-verify offset (4) — GLA RoPE must STILL stay exact!
        try session.restore(prefixSnap)
        let v4 = NativeBailingSpeculativeVerifyContext.$checkpointCount.withValue(3) {
          model(verifyBlock, cache: cache)
        }
        eval(v4)
        for entry in cache {
          if entry.isTrimmable {
            #expect(entry.trim(2) == 2)
          } else if let mamba = entry as? MambaCache {
            let saved = mamba.orvletSpeculativeCheckpoints()
            #expect(saved.map(\.prefix) == [1, 2, 3])
            let cp = try #require(saved.first(where: { $0.prefix == 1 }))
            mamba.state = [cp.conv, cp.recurrent]
            // Intentionally leave `mamba.offset = 4` (pre-verify offset, mirroring MambaCache's
            // internal `restoreSpeculativeCheckpoint`) to verify KVCacheSimple drives GLA RoPE.
            mamba.offset = 4
          }
        }
        let afterNativeRewind = model(followA, cache: cache).asType(.float32)
        eval(afterNativeRewind)
        let diffNativeRewind = abs(afterNativeRewind - refAfterKeep1).max().item(Float.self)
        #expect(diffNativeRewind < 1e-5, "\(name) MambaCache speculative checkpoint rewind diverged by \(diffNativeRewind)")
      }
    }
  }

  // MARK: - 4. Weight Sanitization (HF Ling-3.0-tiny Layout + norm_head)

  @Test func weightSanitizationCoversHFExpertsGateSplitKvBConv1dMTPAndNormHead() throws {
    try Device.withDefaultDevice(.cpu) {
      let v3Data = try JSONSerialization.data(withJSONObject: Self.tinyV3Config())
      let v3Model = try NativeBailingLing3ArchitectureRegistration.createModel(configurationData: v3Data)

      // Build synthetic raw HF-format weights matching `inclusionAI--Ling-3.0-tiny`:
      // - per-expert `mlp.experts.{0..3}.{gate,up,down}_proj.weight`
      // - `mlp.gate.weight` (not yet `gate.gate_proj.weight`)
      // - `attention.kv_b_proj.weight` [num_heads * (nope + v), kv_lora_rank] = [2 * 8, 8]
      // - PyTorch channel-middle `[C, 1, 4]` `*_conv1d.weight`
      // - trailing MTP layer `model.layers.4.*` (must be stripped)
      var raw: [String: MLXArray] = [:]
      for (key, arr) in v3Model.parameters().flattened() {
        if key.contains(".mlp.switch_mlp.") { continue }
        if key.contains(".mlp.gate.gate_proj.") {
          let hfKey = key.replacingOccurrences(of: ".mlp.gate.gate_proj.", with: ".mlp.gate.")
          raw[hfKey] = MLXArray.ones(arr.shape, dtype: .float32) * Float(0.05)
        } else if key.contains(".attention.embed_q.") || key.contains(".attention.unembed_out.") {
          continue
        } else if key.contains("_conv1d.weight") {
          // PyTorch layout [C, 1, K] instead of MLX [C, K, 1].
          raw[key] = MLXArray.ones([arr.dim(0), 1, arr.dim(1)], dtype: .float32) * Float(0.05)
        } else {
          raw[key] = MLXArray.ones(arr.shape, dtype: .float32) * Float(0.05)
        }
      }
      for layer in 1..<4 {
        for expert in 0..<4 {
          raw["model.layers.\(layer).mlp.experts.\(expert).gate_proj.weight"] = MLXArray.ones([12, 16], dtype: .float32) * Float(0.02)
          raw["model.layers.\(layer).mlp.experts.\(expert).up_proj.weight"] = MLXArray.ones([12, 16], dtype: .float32) * Float(0.02)
          raw["model.layers.\(layer).mlp.experts.\(expert).down_proj.weight"] = MLXArray.ones([16, 12], dtype: .float32) * Float(0.02)
        }
      }
      raw["model.layers.3.attention.kv_b_proj.weight"] = MLXArray.ones([16, 8], dtype: .float32) * Float(0.03)
      raw["model.layers.4.attention.q_proj.weight"] = MLXArray.ones([16, 16], dtype: .float32)

      let sanitized = v3Model.sanitize(weights: raw)
      #expect(sanitized["model.layers.4.attention.q_proj.weight"] == nil)
      #expect(sanitized["model.layers.3.attention.kv_b_proj.weight"] == nil)
      #expect(sanitized["model.layers.3.attention.embed_q.weight"]?.shape == [2, 8, 4])
      #expect(sanitized["model.layers.3.attention.unembed_out.weight"]?.shape == [2, 4, 8])
      #expect(sanitized["model.layers.0.attention.q_conv1d.weight"]?.shape == [16, 4, 1])
      #expect(sanitized["model.layers.1.mlp.switch_mlp.gate_proj.weight"]?.shape == [4, 12, 16])
      #expect(sanitized["model.layers.1.mlp.gate.gate_proj.weight"]?.shape == [4, 16])
      #expect(sanitized["model.layers.1.mlp.gate.weight"] == nil)

      // Strict `.all` update proves 100% schema match with zero missing or unhandled keys.
      try v3Model.update(parameters: ModuleParameters.unflattened(sanitized), verify: [.all])
      let logits = v3Model(MLXArray([Int32(1), 2]).reshaped(1, 2), cache: nil)
      eval(logits)
      #expect(logits.shape == [1, 2, 32])

      // Verify `norm_head == true` column-wise L2 normalization on `bailing_moe_linear`.
      var linCfg = Self.tinyMoeLinearConfig()
      linCfg["norm_head"] = true
      let linData = try JSONSerialization.data(withJSONObject: linCfg)
      let linModel = try NativeBailingLing3ArchitectureRegistration.createModel(configurationData: linData)
      let rawLM = MLXArray([Float(3.0), 4.0, 0.0, 5.0]).reshaped(2, 2)
      let normSanitized = linModel.sanitize(weights: ["lm_head.weight": rawLM])
      let normed = try #require(normSanitized["lm_head.weight"])
      eval(normed)
      let colNorms = sqrt((normed * normed).sum(axis: 0)).asArray(Float.self)
      #expect(abs(colNorms[0] - 1.0) < 1e-5)
      #expect(abs(colNorms[1] - 1.0) < 1e-5)
    }
  }

  // MARK: - 5. ModelFit Pricing, Registration, Conventions, and Refusal Matrix

  @Test func modelFitPricingRegistryConventionsAndConfigRefusalMatrix() async throws {
    await NativePopularModelFamiliesRegistration.registerAll()

    for family in ["bailing_hybrid", "bailing_moe_linear", "bailing_moe_v3"] {
      #expect(NativeModelFamilies.language.contains(family))
      #expect(NativeModelFamilies.registered(family))
      #expect(await LLMTypeRegistry.shared.contains(family))
      #expect(ChatConventionsRegistry.shared.toolCallFormat(modelId: "inclusionAI/test", modelType: family) == .glm4)
      #expect(ChatConventionsRegistry.shared.reasoningConfig(modelId: "inclusionAI/test", modelType: family) == .thinkTagsWithEnableThinking)
      #expect(NativeModelLoadConfiguration.reasoningConfig(label: "inclusionAI/test", family: family) == .thinkTagsWithEnableThinking)
      #expect(ArchitectureModelPatches.endOfTurnCandidates[family]?.contains("<|role_end|>") == true)
    }

    // 1. KVCacheGeometry pricing for all 3 sub-variants.
    var v3Full = Self.tinyV3Config()
    v3Full["model_type"] = "bailing_moe_v3"
    let v3Geo = try KVCacheGeometry(config: v3Full)
    #expect(v3Geo.fullAttentionLayers == 1)
    #expect(v3Geo.stateLayers == 3)
    #expect(v3Geo.refusesQuantizedKV == true)
    // Absorbed MLA KV per token: 1 * (8 + 4) * 2 = 24 bytes/tok.
    #expect(v3Geo.kvBytesPerToken == 24)
    // KDA state per layer: 3 * (3 * 2 * 8) * 2 + 2 * 8 * 8 * 4 = 288 + 512 = 800 bytes.
    #expect(v3Geo.stateBytesPerLayer == 800)

    let hybridGeo = try KVCacheGeometry(config: Self.tinyHybridGLAConfig())
    #expect(hybridGeo.fullAttentionLayers == 1)
    #expect(hybridGeo.stateLayers == 3)
    #expect(hybridGeo.refusesQuantizedKV == true)
    #expect(hybridGeo.kvBytesPerToken == 24)
    // GLA FP32 state per layer (no conv): 2 * 8 * 8 * 4 = 512 bytes.
    #expect(hybridGeo.stateBytesPerLayer == 512)

    let linGeo = try KVCacheGeometry(config: Self.tinyMoeLinearConfig())
    #expect(linGeo.fullAttentionLayers == 1)
    #expect(linGeo.stateLayers == 3)
    #expect(linGeo.refusesQuantizedKV != true)
    // GQA KV per token: 1 * 2 * 8 * 2 * 2 = 64 bytes/tok.
    #expect(linGeo.kvBytesPerToken == 64)
    // GLA FP32 state per layer: 2 * (16 / 2)^2 * 4 = 512 bytes.
    #expect(linGeo.stateBytesPerLayer == 512)

    // 2. NativeModelReadiness admits valid configs and refuses malformed ones.
    for cfg in [v3Full, Self.tinyHybridGLAConfig(), Self.tinyMoeLinearConfig()] {
      let data = try JSONSerialization.data(withJSONObject: cfg)
      let readiness = await NativeModelReadiness.assess(data, hasProcessor: false)
      #expect(readiness.loader == .language)
      #expect(readiness.unimplementedFamily == nil)
    }

    var badKdaGate = Self.tinyV3Config()
    badKdaGate["kda_safe_gate"] = false
    let badKdaData = try JSONSerialization.data(withJSONObject: badKdaGate)
    #expect(throws: CoreFailure.self) {
      _ = try NativeBailingConfiguration.decode(badKdaData)
    }
    let badReadiness = await NativeModelReadiness.assess(badKdaData, hasProcessor: false)
    #expect(badReadiness.loader == nil)

    var badLowerBound = Self.tinyV3Config()
    badLowerBound["kda_lower_bound"] = 0.0
    #expect(throws: CoreFailure.self) {
      _ = try NativeBailingConfiguration.decode(badLowerBound)
    }

    var badInterleave = Self.tinyV3Config()
    badInterleave["rope_interleave"] = false
    #expect(throws: CoreFailure.self) {
      _ = try NativeBailingConfiguration.decode(badInterleave)
    }

    var badGroups = Self.tinyHybridGLAConfig()
    badGroups["n_group"] = 3 // does not divide num_experts=4
    #expect(throws: CoreFailure.self) {
      _ = try NativeBailingConfiguration.decode(badGroups)
    }
  }

  // MARK: - 6. Real On-Disk inclusionAI/Ling-3.0-tiny Read-Only Header & Schema Verification

  @Test func realLing30TinyCheckpointConfigAnd9283SafetensorsHeaderCompatibility() async throws {
    guard let path = Self.realLing30TinyPath else {
      print("skipped: ORVLET_LOCAL_MODELS_DIR is not set")
      return
    }
    let dir = URL(fileURLWithPath: path)
    let configURL = dir.appendingPathComponent("config.json")
    guard FileManager.default.fileExists(atPath: configURL.path) else {
      print("skipped: \(path) is not mounted")
      return
    }

    await NativePopularModelFamiliesRegistration.registerAll()

    // 1. Decode real config.json and verify exact geometry & readiness.
    let configData = try Data(contentsOf: configURL)
    let configObj = try #require(
      try JSONSerialization.jsonObject(with: configData) as? [String: Any])
    let cfg = try NativeBailingConfiguration.decode(configObj)
    #expect(cfg.modelType == "bailing_hybrid")
    #expect(cfg.variant == .bailingMoeV3)
    #expect(cfg.vocabSize == 157_184)
    #expect(cfg.hiddenSize == 1536)
    #expect(cfg.numHiddenLayers == 24)
    #expect(cfg.linearLayerCount == 18)
    #expect(cfg.globalLayerCount == 6)
    #expect(cfg.firstKDenseReplace == 1)
    #expect(cfg.numExperts == 128)
    #expect(cfg.numExpertsPerTok == 8)
    #expect(cfg.numSharedExperts == 1)
    #expect(cfg.kvLoraRank == 512)
    #expect(cfg.qLoraRank == 256)
    #expect(cfg.qkNopeHeadDim == 128)
    #expect(cfg.qkRopeHeadDim == 64)
    #expect(cfg.vHeadDim == 128)
    #expect(cfg.headDim == 128)
    #expect(cfg.shortConvKernelSize == 4)
    #expect(cfg.kdaSafeGate == true)
    #expect(cfg.kdaLowerBound == -5.0)
    #expect(cfg.noKdaLora == true)
    #expect(cfg.gatedAttentionGranularity == .headWise)

    let readiness = await NativeModelReadiness.inspect(dir)
    #expect(readiness.loader == .language)
    #expect(readiness.canLoad)
    #expect(NativeBailingPromptReuse.declares(directory: dir))

    // Exact ModelFit memory pricing for real Ling-3.0-tiny (MLX BF16 conv state + FP32 KDA matrix):
    // 6 MLA layers * (512 + 64) * 2 = 6,912 bytes/token;
    // 18 KDA layers * (3 * 3 * 2048 * 2 + 16 * 128 * 128 * 4) = 18 * 1,085,440 = 19,537,920 bytes.
    let geo = try KVCacheGeometry(config: configObj)
    #expect(geo.fullAttentionLayers == 6)
    #expect(geo.stateLayers == 18)
    #expect(geo.kvBytesPerToken == 6_912)
    #expect(geo.stateBytesPerLayer == 1_085_440)
    #expect(UInt64(geo.stateLayers) * geo.stateBytesPerLayer == 19_537_920)

    // 2. Read ONLY `model.safetensors.index.json` + JSON headers of the 32 shards (ZERO weight bytes!).
    let indexURL = dir.appendingPathComponent("model.safetensors.index.json")
    let indexData = try Data(contentsOf: indexURL)
    let indexObj = try #require(
      try JSONSerialization.jsonObject(with: indexData) as? [String: Any])
    let weightMap = try #require(indexObj["weight_map"] as? [String: String])
    #expect(weightMap.count == 9_283)

    var shardHeaders: [String: [String: Any]] = [:]
    var rawShapes: [String: [Int]] = [:]
    rawShapes.reserveCapacity(weightMap.count)
    for (tensor, shard) in weightMap {
      let headers: [String: Any]
      if let cached = shardHeaders[shard] {
        headers = cached
      } else {
        let loaded = try NativeSafetensorsIndex.shardHeaders(directory: dir, file: shard)
        shardHeaders[shard] = loaded
        headers = loaded
      }
      let entry = try #require(headers[tensor] as? [String: Any], "Missing header for \(tensor) in \(shard)")
      let shape = try #require(entry["shape"] as? [Int], "Missing shape for \(tensor)")
      rawShapes[tensor] = shape
    }
    #expect(shardHeaders.count == 32)
    #expect(rawShapes.count == 9_283)

    // 3. Simulate `sanitize(weights:)` shape transformations purely on header metadata and compare
    //    1-to-1 against every expected tensor name & shape of `NativeBailingMoeV3Model`.
    var sanitizedShapes: [String: [Int]] = [:]
    var expertStacks: [String: Int] = [:]
    for (key, shape) in rawShapes {
      if key.hasPrefix("model.layers.") {
        let rest = key.dropFirst("model.layers.".count)
        if let dot = rest.firstIndex(of: "."), let idx = Int(rest[..<dot]), idx >= cfg.numHiddenLayers {
          continue
        }
      }
      if key.contains(".mlp.experts.") {
        // e.g. model.layers.1.mlp.experts.42.gate_proj.weight -> model.layers.1.mlp.switch_mlp.gate_proj.weight
        let parts = key.split(separator: ".")
        guard parts.count == 8 else {
          Issue.record("Unexpected expert key format: \(key)")
          continue
        }
        let target = "\(parts[0]).\(parts[1]).\(parts[2]).\(parts[3]).switch_mlp.\(parts[6]).\(parts[7])"
        expertStacks[target, default: 0] += 1
        if sanitizedShapes[target] == nil {
          sanitizedShapes[target] = [cfg.numExperts] + shape
        }
        continue
      }
      if key.hasSuffix(".mlp.gate.weight") {
        let mapped = key.replacingOccurrences(of: ".mlp.gate.weight", with: ".mlp.gate.gate_proj.weight")
        sanitizedShapes[mapped] = shape
        continue
      }
      if key.hasSuffix(".attention.kv_b_proj.weight") {
        let prefix = String(key.dropLast("kv_b_proj.weight".count))
        #expect(shape == [cfg.numAttentionHeads * (cfg.qkNopeHeadDim! + cfg.vHeadDim!), cfg.kvLoraRank!])
        sanitizedShapes["\(prefix)embed_q.weight"] = [cfg.numAttentionHeads, cfg.kvLoraRank!, cfg.qkNopeHeadDim!]
        sanitizedShapes["\(prefix)unembed_out.weight"] = [cfg.numAttentionHeads, cfg.vHeadDim!, cfg.kvLoraRank!]
        continue
      }
      if key.contains("_conv1d.weight") && shape.count == 3 && shape[2] != 1 {
        sanitizedShapes[key] = [shape[0], shape[2], shape[1]]
        continue
      }
      sanitizedShapes[key] = shape
    }
    #expect(expertStacks.values.allSatisfy { $0 == cfg.numExperts })

    // Build expected parameter map analytically for `NativeBailingMoeV3Model` (avoiding allocating
    // 8B random tensors in RAM!).
    var expectedShapes: [String: [Int]] = [
      "model.word_embeddings.weight": [cfg.vocabSize, cfg.hiddenSize],
      "model.norm.weight": [cfg.hiddenSize],
      "lm_head.weight": [cfg.vocabSize, cfg.hiddenSize],
    ]
    let kdaWidth = cfg.numAttentionHeads * cfg.headDim
    for layer in 0..<cfg.numHiddenLayers {
      let lp = "model.layers.\(layer)"
      expectedShapes["\(lp).input_layernorm.weight"] = [cfg.hiddenSize]
      expectedShapes["\(lp).post_attention_layernorm.weight"] = [cfg.hiddenSize]
      if cfg.isGlobalLayer(layer) {
        let ap = "\(lp).attention"
        expectedShapes["\(ap).q_a_proj.weight"] = [cfg.qLoraRank!, cfg.hiddenSize]
        expectedShapes["\(ap).q_a_layernorm.weight"] = [cfg.qLoraRank!]
        expectedShapes["\(ap).q_b_proj.weight"] = [cfg.numAttentionHeads * (cfg.qkNopeHeadDim! + cfg.qkRopeHeadDim!), cfg.qLoraRank!]
        expectedShapes["\(ap).kv_a_proj_with_mqa.weight"] = [cfg.kvLoraRank! + cfg.qkRopeHeadDim!, cfg.hiddenSize]
        expectedShapes["\(ap).kv_a_layernorm.weight"] = [cfg.kvLoraRank!]
        expectedShapes["\(ap).embed_q.weight"] = [cfg.numAttentionHeads, cfg.kvLoraRank!, cfg.qkNopeHeadDim!]
        expectedShapes["\(ap).unembed_out.weight"] = [cfg.numAttentionHeads, cfg.vHeadDim!, cfg.kvLoraRank!]
        expectedShapes["\(ap).g_proj.weight"] = [cfg.numAttentionHeads, cfg.hiddenSize]
        expectedShapes["\(ap).dense.weight"] = [cfg.hiddenSize, cfg.numAttentionHeads * cfg.vHeadDim!]
      } else {
        let ap = "\(lp).attention"
        expectedShapes["\(ap).q_proj.weight"] = [kdaWidth, cfg.hiddenSize]
        expectedShapes["\(ap).k_proj.weight"] = [kdaWidth, cfg.hiddenSize]
        expectedShapes["\(ap).v_proj.weight"] = [kdaWidth, cfg.hiddenSize]
        expectedShapes["\(ap).f_proj.weight"] = [kdaWidth, cfg.hiddenSize]
        expectedShapes["\(ap).g_proj.weight"] = [kdaWidth, cfg.hiddenSize]
        expectedShapes["\(ap).b_proj.weight"] = [cfg.numAttentionHeads, cfg.hiddenSize]
        expectedShapes["\(ap).q_conv1d.weight"] = [kdaWidth, cfg.shortConvKernelSize, 1]
        expectedShapes["\(ap).k_conv1d.weight"] = [kdaWidth, cfg.shortConvKernelSize, 1]
        expectedShapes["\(ap).v_conv1d.weight"] = [kdaWidth, cfg.shortConvKernelSize, 1]
        expectedShapes["\(ap).A_log"] = [cfg.numAttentionHeads]
        expectedShapes["\(ap).dt_bias"] = [kdaWidth]
        expectedShapes["\(ap).o_norm.weight"] = [cfg.headDim]
        expectedShapes["\(ap).o_proj.weight"] = [cfg.hiddenSize, kdaWidth]
      }
      if cfg.isMoELayer(layer) {
        let mp = "\(lp).mlp"
        expectedShapes["\(mp).gate.gate_proj.weight"] = [cfg.numExperts, cfg.hiddenSize]
        expectedShapes["\(mp).gate.expert_bias"] = [cfg.numExperts]
        expectedShapes["\(mp).switch_mlp.gate_proj.weight"] = [cfg.numExperts, cfg.moeIntermediateSize, cfg.hiddenSize]
        expectedShapes["\(mp).switch_mlp.up_proj.weight"] = [cfg.numExperts, cfg.moeIntermediateSize, cfg.hiddenSize]
        expectedShapes["\(mp).switch_mlp.down_proj.weight"] = [cfg.numExperts, cfg.hiddenSize, cfg.moeIntermediateSize]
        let sharedW = cfg.moeSharedExpertIntermediateSize! * cfg.numSharedExperts
        expectedShapes["\(mp).shared_experts.gate_proj.weight"] = [sharedW, cfg.hiddenSize]
        expectedShapes["\(mp).shared_experts.up_proj.weight"] = [sharedW, cfg.hiddenSize]
        expectedShapes["\(mp).shared_experts.down_proj.weight"] = [cfg.hiddenSize, sharedW]
      } else {
        let mp = "\(lp).mlp"
        expectedShapes["\(mp).gate_proj.weight"] = [cfg.intermediateSize, cfg.hiddenSize]
        expectedShapes["\(mp).up_proj.weight"] = [cfg.intermediateSize, cfg.hiddenSize]
        expectedShapes["\(mp).down_proj.weight"] = [cfg.hiddenSize, cfg.intermediateSize]
      }
    }

    let missingKeys = Set(expectedShapes.keys).subtracting(sanitizedShapes.keys).sorted()
    let extraKeys = Set(sanitizedShapes.keys).subtracting(expectedShapes.keys).sorted()
    #expect(missingKeys.isEmpty, "Ling-3.0-tiny missing expected sanitized keys: \(missingKeys.prefix(10))")
    #expect(extraKeys.isEmpty, "Ling-3.0-tiny unexpected extra sanitized keys: \(extraKeys.prefix(10))")
    for (key, expectedShape) in expectedShapes {
      #expect(sanitizedShapes[key] == expectedShape, "Shape mismatch for \(key): got \(String(describing: sanitizedShapes[key])), expected \(expectedShape)")
    }
  }
}
