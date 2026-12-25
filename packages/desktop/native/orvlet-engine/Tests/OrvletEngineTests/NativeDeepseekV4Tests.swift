// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import MLXLLM
import MLXLMCommon
import MLXNN
import Testing
@testable import OrvletEngine

@Suite(.serialized)
struct NativeDeepseekV4Tests {
  init() { MetalLibraryAnchor.register }

  private func data(_ changes: [String: Any] = [:]) throws -> Data {
    var config: [String: Any] = [
      "model_type": "deepseek_v4",
      "vocab_size": 64, "hidden_size": 64, "num_hidden_layers": 2,
      "num_attention_heads": 2, "num_key_value_heads": 1, "head_dim": 32,
      "qk_rope_head_dim": 8, "q_lora_rank": 16,
      "o_groups": 2, "o_lora_rank": 8,
      "n_routed_experts": 4, "n_shared_experts": 1, "num_experts_per_tok": 2,
      "moe_intermediate_size": 16, "num_hash_layers": 0,
      "hc_mult": 2, "hc_sinkhorn_iters": 2,
      "sliding_window": 8, "compress_ratios": [0, 4],
      "index_n_heads": 2, "index_head_dim": 16, "index_topk": 4,
      "max_position_embeddings": 128,
    ]
    config.merge(changes) { _, new in new }
    return try JSONSerialization.data(withJSONObject: config)
  }

  @Test func contractDecodesGeometryAndSchedules() throws {
    let contract = try NativeDeepseekV4Contract(data: data())
    #expect(contract.headDim == 32)
    #expect(contract.qkRopeHeadDim == 8)
    #expect(contract.numKeyValueHeads == 1)
    #expect(contract.scoringFunc == "sqrtsoftplus")
    #expect(contract.swigluLimit == 10)
    #expect(contract.routedScalingFactor == 1.5)
    #expect(contract.compressRatio(layer: 0) == 0)
    #expect(contract.compressRatio(layer: 1) == 4)
    #expect(contract.hasCompressor(layer: 1))
    #expect(!contract.hasCompressor(layer: 0))
    #expect(!contract.isHashLayer(0))
    #expect(contract.ropeTheta(forLayer: 1) == 160_000)
    #expect(contract.ropeTheta(forLayer: 0) == 10_000)
    #expect(contract.routedExpertBits(forLayer: 0) == 2)
    let scheduled = try NativeDeepseekV4Contract(data: data(["compress_ratios": [Int]()]))
    // The synthesized schedule keeps the first and last layers plain SWA.
    #expect(scheduled.compressRatio(layer: 0) == 0)
    #expect(scheduled.compressRatio(layer: 1) == 0)
    #expect(NativeDeepseekV4Contract.defaultCompressRatio(layerIdx: 1, numLayers: 43) == 128)
    #expect(NativeDeepseekV4Contract.defaultCompressRatio(layerIdx: 2, numLayers: 43) == 4)
  }

  @Test func bitPlanOverridesCascade() throws {
    let contract = try NativeDeepseekV4Contract(
      data: data([
        "routed_expert_bit_plan": [
          "default_bits": 4, "routed_layer_bits": ["1": 2]
        ]
      ]))
    #expect(contract.routedExpertDefaultBits == 4)
    #expect(contract.routedExpertBits(forLayer: 0) == 4)
    #expect(contract.routedExpertBits(forLayer: 1) == 2)
  }

  @Test func contractRefusesUnreviewedVariantsBeforeAllocation() throws {
    let invalid: [[String: Any]] = [
      ["model_type": "llama"],
      ["scoring_func": "softmax"],
      ["num_key_value_heads": 2],
      ["compress_ratios": [0, 3]],
      ["compress_ratios": Array(repeating: 4, count: 5)],
      ["qk_rope_head_dim": 7],
      ["num_experts_per_tok": 8],
      ["swiglu_limit": 0],
      ["num_hash_layers": 5],
      ["routed_expert_bits": 5],
      ["hc_sinkhorn_iters": 0],
    ]
    for changes in invalid {
      #expect(throws: CoreFailure.self) { try NativeDeepseekV4Contract(data: data(changes)) }
    }
  }

  @Test func modelExposesCanonicalVendorWeightPaths() throws {
    let model = try NativeDeepseekV4Model(try NativeDeepseekV4Contract(data: data()))
    let keys = Set(model.parameters().flattened().map(\.0))
    #expect(keys.contains("model.embed_tokens.weight"))
    #expect(keys.contains("model.norm.weight"))
    #expect(keys.contains("lm_head.weight"))
    #expect(keys.contains("model.hc_head.hc_head_fn"))
    #expect(keys.contains("model.layers.0.self_attn.wq_a.weight"))
    #expect(keys.contains("model.layers.0.self_attn.wkv.weight"))
    #expect(keys.contains("model.layers.0.self_attn.kv_norm.weight"))
    #expect(keys.contains("model.layers.0.mlp.gate.weight"))
    #expect(keys.contains("model.layers.0.mlp.switch_mlp.gate_proj.weight"))
    #expect(keys.contains("model.layers.0.mlp.shared_experts.gate_proj.weight"))
    #expect(keys.contains("model.layers.0.attn_hc.fn"))
    #expect(keys.contains("model.layers.0.ffn_hc.base"))
    // Layer 0 is plain sliding attention (compress ratio 0): no pool modules.
    #expect(!keys.contains("model.layers.0.self_attn.compressor.wkv.weight"))
    #expect(keys.contains("model.layers.1.self_attn.compressor.wkv.weight"))
  }

  private func seededWeights(_ model: Module) -> [String: MLXArray] {
    var weights: [String: MLXArray] = [:]
    for (index, (key, tensor)) in model.parameters().flattened().enumerated() {
      let values = (0..<tensor.size).map {
        Float(sin(Double(index * 7 + $0) * 0.13)) * 0.08
      }
      var array = MLXArray(values).reshaped(tensor.shape)
      if tensor.dtype != array.dtype { array = array.asType(tensor.dtype) }
      weights[key] = array
    }
    return weights
  }

  @Test func forwardWithCacheContinuationMatchesFullSequence() throws {
    let contract = try NativeDeepseekV4Contract(data: data(["num_hash_layers": 1]))
    let model = try NativeDeepseekV4Model(contract)
    try model.update(
      parameters: ModuleParameters.unflattened(seededWeights(model)), verify: .all)
    let tokens = MLXArray([Int32(3), 11, 7, 25]).reshaped(1, 4)
    let full = model(tokens, cache: nil)
    eval(full)

    let cache = try model.newCache(parameters: nil)
    let first = model(MLXArray([Int32(3), 11]).reshaped(1, 2), cache: cache)
    eval(first)
    let second = model(MLXArray([Int32(7), 25]).reshaped(1, 2), cache: cache)
    eval(second)
    #expect(full.shape == [1, 4, contract.vocabSize])
    for position in 0..<2 {
      for token in 0..<contract.vocabSize {
        let want = full[0, 2 + position, token].item(Float.self)
        let got = second[0, position, token].item(Float.self)
        #expect(abs(got - want) <= 2e-2 * max(1, abs(want)))
      }
    }
  }

  @Test func sanitizeRenamesVendorKeysAndStacksExperts() throws {
    let model = try NativeDeepseekV4Model(try NativeDeepseekV4Contract(data: data()))
    let hidden = 64, experts = 4, intermediate = 16
    var vendor: [String: MLXArray] = [
      "embed.weight": MLXArray.zeros([64, hidden], dtype: .float16),
      "head.weight": MLXArray.zeros([64, hidden], dtype: .float16),
      "norm.weight": MLXArray.ones([hidden], dtype: .float16),
      "layers.0.attn_norm.weight": MLXArray.ones([hidden], dtype: .float16),
      "layers.0.ffn_norm.weight": MLXArray.ones([hidden], dtype: .float16),
      "hc_head_fn": MLXArray.zeros([2, 2 * hidden], dtype: .float16),
      "mtp.draft.weight": MLXArray.zeros([1], dtype: .float16),
    ]
    for expert in 0..<experts {
      vendor["layers.1.ffn.experts.\(expert).w1.weight"] = MLXArray.zeros(
        [intermediate, hidden], dtype: .float16)
      vendor["layers.1.ffn.experts.\(expert).w2.weight"] = MLXArray.zeros(
        [hidden, intermediate], dtype: .float16)
      vendor["layers.1.ffn.experts.\(expert).w3.weight"] = MLXArray.zeros(
        [intermediate, hidden], dtype: .float16)
    }
    let sanitized = model.sanitize(weights: vendor)
    #expect(sanitized["model.embed_tokens.weight"] != nil)
    #expect(sanitized["lm_head.weight"] != nil)
    #expect(sanitized["model.layers.0.input_layernorm.weight"] != nil)
    #expect(sanitized["model.layers.0.post_attention_layernorm.weight"] != nil)
    #expect(sanitized["model.hc_head.hc_head_fn"] != nil)
    #expect(sanitized["mtp.draft.weight"] == nil)
    let stacked = try #require(sanitized["model.layers.1.mlp.switch_mlp.gate_proj.weight"])
    #expect(stacked.shape == [experts, intermediate, hidden])
    #expect(sanitized["model.layers.1.mlp.switch_mlp.up_proj.weight"] != nil)
    #expect(sanitized["model.layers.1.mlp.switch_mlp.down_proj.weight"] != nil)
    #expect(sanitized["layers.1.ffn.experts.0.w1.weight"] == nil)
  }

  @Test func cacheGeometryPricesWindowAndPoolState() throws {
    let geometry = try KVCacheGeometry(
      config: try JSONSerialization.jsonObject(with: data()) as! [String: Any])
    // All layers are sliding-window over latent KV; only layer 1 pools.
    #expect(geometry.fullAttentionLayers == 0)
    #expect(geometry.slidingLayers == 2)
    #expect(geometry.slidingWindow == 8)
    let windowRow = UInt64(4 * 1 * 32)
    #expect(geometry.layerBytesPerToken == windowRow)
    // Layer 1 (ratio 4): compressor row (head_dim 32, F16) plus indexer row
    // (index_head_dim 16, F16), one row each per 4 tokens.
    let pooled = UInt64(32 * 2 / 4) + UInt64(16 * 2 / 4)
    #expect(geometry.compressedPoolBytesPerToken == pooled)
    let cost = geometry.cost(.float16)
    #expect(cost.bytesPerToken == pooled)
  }

  @Test func registrationAndReadinessAcceptOnlyDeepseekV4() async throws {
    await NativeDeepseekV4ArchitectureRegistration.register()
    let accepted = await NativeModelReadiness.assess(try data(), hasProcessor: false)
    #expect(accepted.loader == .language)
    let refused = await NativeModelReadiness.assess(
      try data(["model_type": "deepseek_v5"]), hasProcessor: false)
    #expect(refused.loader == nil)
    #expect(refused.reason.contains("does not yet implement"))
  }
}
