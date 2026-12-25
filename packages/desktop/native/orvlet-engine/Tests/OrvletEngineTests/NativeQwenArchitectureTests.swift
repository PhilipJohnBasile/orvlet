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
struct NativeQwenArchitectureTests {
  init() { MetalLibraryAnchor.register }

  private func data(_ changes: [String: Any] = [:]) throws -> Data {
    var config: [String: Any] = ["model_type": "qwen2_moe", "hidden_size": 8,
      "num_hidden_layers": 2, "intermediate_size": 16, "num_attention_heads": 2,
      "num_key_value_heads": 1, "vocab_size": 16, "num_experts": 2,
      "num_experts_per_tok": 1, "moe_intermediate_size": 4, "shared_expert_intermediate_size": 8]
    config.merge(changes) { _, new in new }
    return try JSONSerialization.data(withJSONObject: config)
  }

  @Test func invalidGeometryAndUnsupportedMathFailBeforeAllocation() throws {
    let invalid: [[String: Any]] = [["num_experts_per_tok": 3], ["num_attention_heads": 0],
      ["num_key_value_heads": 3], ["head_dim": 3], ["hidden_size": 7], ["moe_intermediate_size": -1],
      ["decoder_sparse_step": 0], ["mlp_only_layers": [3]], ["hidden_act": "gelu"],
      ["use_sliding_window": true], ["rope_scaling": ["type": "yarn", "factor": 2]],
      ["rope_scaling": ["type": "linear", "factor": 0]]]
    for changes in invalid {
      let input = try data(changes)
      #expect(throws: CoreFailure.self) { try NativeQwen2MoEConfiguration(data: input) }
    }
  }

  @Test func sparseCadenceAndDenseOnlyLayersSelectDifferentParameters() throws {
    let config = try NativeQwen2MoEConfiguration(data: data(["num_hidden_layers": 4,
      "decoder_sparse_step": 2, "mlp_only_layers": [3]]))
    let model = NativeQwen2MoEModel(config)
    let keys = Set(model.parameters().flattened().map(\.0))
    #expect(keys.contains("model.layers.0.mlp.up_proj.weight"))
    #expect(keys.contains("model.layers.1.mlp.switch_mlp.up_proj.weight"))
    #expect(keys.contains("model.layers.3.mlp.up_proj.weight"))
    #expect(!keys.contains("model.layers.3.mlp.switch_mlp.up_proj.weight"))
    #expect(keys.contains("model.layers.0.self_attn.q_proj.bias"))
    #expect(!keys.contains("model.layers.0.self_attn.q_norm.weight"))
  }

  @Test func routedMassAndSigmoidSharedExpertMatchHandCalculatedOutput() throws {
    for normalized in [false, true] {
      let config = try NativeQwen2MoEConfiguration(data: data(["hidden_size": 2,
        "num_attention_heads": 1, "moe_intermediate_size": 1, "shared_expert_intermediate_size": 1,
        "norm_topk_prob": normalized]))
      let block = NativeQwen2MoESparse(config)
      let weights: [String: MLXArray] = [
        "gate.weight": MLXArray([Float(log(3.0)), 0, 0, 0]).reshaped(2, 2),
        "switch_mlp.gate_proj.weight": MLXArray([Float(1), 0, 1, 0]).reshaped(2, 1, 2),
        "switch_mlp.up_proj.weight": MLXArray([Float(1), 0, 1, 0]).reshaped(2, 1, 2),
        "switch_mlp.down_proj.weight": MLXArray([Float(2), 0, 5, 0]).reshaped(2, 2, 1),
        "shared_expert.gate_proj.weight": MLXArray([Float(1), 0]).reshaped(1, 2),
        "shared_expert.up_proj.weight": MLXArray([Float(1), 0]).reshaped(1, 2),
        "shared_expert.down_proj.weight": MLXArray([Float(3), 0]).reshaped(2, 1),
        "shared_expert_gate.weight": MLXArray.zeros([1, 2]),
      ]
      try block.update(parameters: ModuleParameters.unflattened(weights), verify: .all)
      let output = block(MLXArray([Float(1), 0]).reshaped(1, 1, 2))
      eval(output)
      let expected = Float(((normalized ? 1.0 : 0.75) * 2 + 0.5 * 3) / (1 + Foundation.exp(-1.0)))
      #expect(abs(output[0, 0, 0].item(Float.self) - expected) < 0.00001)
      #expect(output[0, 0, 1].item(Float.self) == 0)
    }
  }

  @Test func canonicalExpertWeightsLoadStrictlyAndIncompleteSetsRemainRejected() throws {
    let model = NativeQwen2MoEModel(try NativeQwen2MoEConfiguration(data: data()))
    var canonical: [String: MLXArray] = [:]
    for (key, tensor) in model.parameters().flattened() {
      if key.contains(".switch_mlp.") {
        for expert in 0..<2 {
          canonical[key.replacingOccurrences(of: ".switch_mlp.", with: ".experts.\(expert).")] = tensor[expert]
        }
      } else { canonical[key] = tensor }
    }
    let sanitized = model.sanitize(weights: canonical)
    try model.update(parameters: ModuleParameters.unflattened(sanitized), verify: .all)
    canonical.removeValue(forKey: "model.layers.0.mlp.experts.1.up_proj.weight")
    let incomplete = model.sanitize(weights: canonical)
    #expect(incomplete["model.layers.0.mlp.experts.0.up_proj.weight"] != nil)
    #expect(incomplete["model.layers.0.mlp.switch_mlp.up_proj.weight"] == nil)
    #expect(throws: (any Error).self) {
      try model.update(parameters: ModuleParameters.unflattened(incomplete), verify: .all)
    }
  }

  @Test func fusedExpertSanitizationPreservesProjectionOrdering() throws {
    let model = NativeQwen2MoEModel(try NativeQwen2MoEConfiguration(data: data()))
    let combined = MLXArray(Array(0..<128).map(Float.init)).reshaped(2, 8, 8)
    let down = MLXArray.ones([2, 8, 4])
    let weights = model.sanitize(weights: ["model.layers.0.mlp.experts.gate_up_proj": combined,
      "model.layers.0.mlp.experts.down_proj": down])
    let gate = try #require(weights["model.layers.0.mlp.switch_mlp.gate_proj.weight"])
    let up = try #require(weights["model.layers.0.mlp.switch_mlp.up_proj.weight"])
    #expect(gate.shape == [2, 4, 8])
    #expect(gate[0, 0, 0].item(Float.self) == 0)
    #expect(up[0, 0, 0].item(Float.self) == 32)
    #expect(weights["model.layers.0.mlp.experts.gate_up_proj"] == nil)
  }

  @Test func quantizedDenseAndSparseLeavesReplaceAndCanonicalWeightsReload() throws {
    let configuration = try NativeQwen2MoEConfiguration(data: data([
      "hidden_size": 64, "intermediate_size": 64, "vocab_size": 64,
      "moe_intermediate_size": 64, "shared_expert_intermediate_size": 64,
      "mlp_only_layers": [0],
    ]))
    let original = NativeQwen2MoEModel(configuration)
    let replaceable = Set(original.leafModules().flattened().compactMap { path, module in
      module is Quantizable ? path : nil
    })
    #expect(replaceable.contains("model.layers.1.mlp.gate"))
    #expect(replaceable.contains("model.layers.0.mlp.gate_proj"))
    #expect(replaceable.contains("model.layers.1.mlp.shared_expert_gate"))
    #expect(replaceable.contains("model.embed_tokens") && replaceable.contains("lm_head"))
    // Uses the same module-replacement API as checkpoint loading. An unwrapped
    // router traps here even when ordinary float parameter loading succeeds.
    quantize(model: original, groupSize: 64, bits: 4)
    let replaced = Set(original.leafModules().flattened().compactMap { path, module in
      module is Quantized ? path : nil
    })
    #expect(replaced == replaceable)

    var canonical: [String: MLXArray] = [:]
    for (key, tensor) in original.parameters().flattened() {
      if key.contains(".switch_mlp.") {
        for expert in 0..<configuration.numExperts {
          canonical[key.replacingOccurrences(of: ".switch_mlp.", with: ".experts.\(expert).")] = tensor[expert]
        }
      } else { canonical[key] = tensor }
    }
    #expect(canonical["model.layers.1.mlp.gate.scales"] != nil)
    #expect(canonical["model.layers.1.mlp.experts.1.down_proj.biases"] != nil)
    let restored = NativeQwen2MoEModel(configuration)
    let sanitized = restored.sanitize(weights: canonical)
    quantize(model: restored, groupSize: 64, bits: 4,
      filter: { path, _ in sanitized[path + ".scales"] != nil })
    try restored.update(parameters: ModuleParameters.unflattened(sanitized), verify: .all)
    let restoredLeaves = Set(restored.leafModules().flattened().compactMap { path, module in
      module is Quantized ? path : nil
    })
    #expect(restoredLeaves == replaceable)
    let tokens = MLXArray([Int32(1), 2, 3]).reshaped(1, 3)
    let expected = original(tokens, cache: nil), actual = restored(tokens, cache: nil)
    eval(expected, actual)
    #expect(actual.shape == [1, 3, 64])
    #expect(actual.asArray(Float.self).allSatisfy { $0.isFinite })
    #expect(MLX.max(abs(expected - actual)).item(Float.self) < 0.00001)
  }

  @Test func cachedContinuationMatchesFullCausalForward() throws {
    let model = NativeQwen2MoEModel(try NativeQwen2MoEConfiguration(data: data()))
    // Explicit weights avoid dependence on other suites' global MLX random state.
    // Strict float32 equivalence needs MLX_ENABLE_TF32=0 at process launch, as in
    // upstream MLX's tests: M5 NAX prefill GEMM and decode GEMV otherwise differ in precision.
    // Bare `swift test` defaults MLX_ENABLE_TF32=1, so the bound relaxes to the
    // TF32 rounding scale (measured gaps ~1.6e-3) unless TF32 is off.
    let tolerance: Float = ProcessInfo.processInfo.environment["MLX_ENABLE_TF32"] == "0" ? 2e-4 : 3e-3
    var state: UInt64 = 0x7167656e326d6f65
    var weights: [String: MLXArray] = [:]
    for (key, tensor) in model.parameters().flattened().sorted(by: { $0.0 < $1.0 }) {
      if key.hasSuffix("norm.weight") {
        weights[key] = MLXArray.ones(tensor.shape, dtype: .float32)
      } else {
        let scale = 1 / sqrt(Float(tensor.shape.last ?? 1))
        let values = (0..<tensor.size).map { _ -> Float in
          state = state &* 6364136223846793005 &+ 1442695040888963407
          return (Float(state >> 40) / Float(1 << 23) - 1) * scale
        }
        weights[key] = MLXArray(values).reshaped(tensor.shape)
      }
    }
    try model.update(parameters: ModuleParameters.unflattened(weights), verify: .all)
    eval(model.parameters().flattened().map(\.1))
    let tokens = MLXArray([Int32(1), 2, 3, 4]).reshaped(1, 4)
    let whole = model(tokens, cache: nil)
    eval(whole)
    // Exercise both single-token decode and masked multi-token continuation.
    for split in [1, 2, 3] {
      let cache = try model.newCache(parameters: nil)
      #expect(cache.allSatisfy { $0 is KVCacheSimple })
      let first = model(tokens[0..., ..<split], cache: cache)
      eval([first] + cache.flatMap(\.state))
      #expect(cache.allSatisfy { $0.offset == split })
      #expect(MLX.max(abs(whole[0..., ..<split] - first)).item(Float.self) < tolerance)
      let next = model(tokens[0..., split...], cache: cache)
      eval([next] + cache.flatMap(\.state))
      #expect(next.shape == [1, 4 - split, 16])
      #expect(cache.allSatisfy { $0.offset == 4 })
      #expect(cache.flatMap(\.state).allSatisfy { $0.dtype == .float32 })
      #expect(MLX.max(abs(whole[0..., split...] - next)).item(Float.self) < tolerance)
    }
  }

  @Test func registrationsUseDistinctModelsAndCompleteBeforeReturning() async throws {
    await NativeQwenArchitectureRegistration.register()
    async let first: Void = NativeQwenArchitectureRegistration.register()
    async let second: Void = NativeQwenArchitectureRegistration.register()
    _ = await (first, second)
    #expect(await LLMTypeRegistry.shared.contains("qwen2_moe"))
    #expect(await LLMTypeRegistry.shared.contains("qwen3_5_moe_text"))
    let model = try await LLMTypeRegistry.shared.createModel(configuration: data(), modelType: "qwen2_moe")
    #expect(model is NativeQwen2MoEModel)
  }

  @Test func officialQwen38GeometryUsesSwishGDNWithSigmoidAttention() throws {
    // Architecture metadata from Qwen/Qwen3.8-2.4T-A95B; no checkpoint allocation.
    var config: [String: Any] = ["model_type": "qwen3_5_moe_text", "hidden_size": 8192,
      "num_hidden_layers": 92, "num_attention_heads": 64, "num_key_value_heads": 4,
      "head_dim": 256, "num_experts": 512, "num_experts_per_tok": 10,
      "moe_intermediate_size": 2048, "shared_expert_intermediate_size": 2048,
      "vocab_size": 248320, "full_attention_interval": 4, "linear_num_key_heads": 16,
      "linear_num_value_heads": 128, "linear_key_head_dim": 128, "linear_value_head_dim": 128,
      "linear_conv_kernel_dim": 4, "output_gate_type": "swish", "attn_output_gate": true,
      "rope_parameters": ["partial_rotary_factor": 0.25, "rope_type": "default", "rope_theta": 10000000]]
    try NativeQwenArchitectureRegistration.validateQwen35MoEText(JSONSerialization.data(withJSONObject: config))
    config["output_gate_type"] = "sigmoid"
    let wrongGDN = try JSONSerialization.data(withJSONObject: config)
    #expect(throws: CoreFailure.self) { try NativeQwenArchitectureRegistration.validateQwen35MoEText(wrongGDN) }
    config["output_gate_type"] = "swish"
    config["attn_output_gate"] = false
    let ungatedAttention = try JSONSerialization.data(withJSONObject: config)
    #expect(throws: CoreFailure.self) { try NativeQwenArchitectureRegistration.validateQwen35MoEText(ungatedAttention) }
  }

  @Test func qwen35FlatMoEUsesActualPublicHybridModelAndCache() async throws {
    let config = Data(#"{"model_type":"qwen3_5_moe_text","hidden_size":64,"num_hidden_layers":2,"intermediate_size":64,"num_attention_heads":2,"num_key_value_heads":1,"head_dim":32,"linear_num_value_heads":4,"linear_num_key_heads":2,"linear_key_head_dim":32,"linear_value_head_dim":32,"linear_conv_kernel_dim":4,"vocab_size":32,"full_attention_interval":2,"num_experts":2,"num_experts_per_tok":1,"moe_intermediate_size":32,"shared_expert_intermediate_size":32,"output_gate_type":"swish"}"#.utf8)
    await NativeQwenArchitectureRegistration.register()
    let model = try await LLMTypeRegistry.shared.createModel(configuration: config, modelType: "qwen3_5_moe_text")
    #expect(model is Qwen35MoEModel)
    let cache = try model.newCache(parameters: nil)
    #expect(cache.count == 2)
    #expect(cache[0] is MambaCache)
    #expect(!(cache[1] is MambaCache))
    let keys = Set(model.parameters().flattened().map(\.0))
    #expect(keys.contains("language_model.model.layers.0.mlp.switch_mlp.up_proj.weight"))
    let output = model(MLXArray([Int32(1), 2]).reshaped(1, 2), cache: cache)
    eval(output)
    #expect(output.shape == [1, 2, 32])
    #expect(output.asArray(Float.self).allSatisfy { $0.isFinite })
  }
}
