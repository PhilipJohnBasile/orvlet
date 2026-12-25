// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Pure-CPU parity and contract tests for Row 3335 (`specs/orvlet-engine-llama4-row3335.md`):
// `llama4` (MoE + iRoPE chunked attention + temperature tuning + vision tower), `llama4_text`,
// and `mllama` (Llama 3.2 Vision cross-attention VLM).

import Foundation
import MLX
import MLXLLM
import MLXLMCommon
import MLXNN
import MLXVLM
import Testing
@testable import OrvletEngine

@Suite struct NativeLlama4Row3335Tests {
  private static func lcgTensor(shape: [Int], seed: UInt32) -> MLXArray {
    let count = shape.reduce(1, *)
    var state = seed
    var vals = [Float]()
    vals.reserveCapacity(count)
    for _ in 0..<count {
      state = state &* 1_664_525 &+ 1_013_904_223
      let v = Float(state >> 8) / Float(1 << 24) * 0.2 - 0.1
      vals.append(v)
    }
    return MLXArray(vals, shape)
  }

  private static func fillDeterministic(_ model: Module, baseSeed: UInt32) throws -> Int {
    let flat = model.parameters().flattened().sorted { $0.0 < $1.0 }
    var updates: [String: MLXArray] = [:]
    let normSuffixes = [
      "norm.weight", "layernorm.weight", "ln_1.weight", "ln_2.weight", "ln_f.weight",
      "layernorm_pre.weight", "layernorm_post.weight",
    ]
    for (idx, (key, value)) in flat.enumerated() {
      var tensor = lcgTensor(shape: value.shape, seed: baseSeed &+ UInt32(idx) &* 997)
      if normSuffixes.contains(where: { key.hasSuffix($0) }) {
        tensor = tensor + Float(1.0)
      }
      updates[key] = tensor
    }
    try model.update(parameters: ModuleParameters.unflattened(updates), verify: .all)
    eval(model)
    return flat.count
  }

  private static func assertClose(_ actual: [Float], _ expected: [Float], tol: Float = 1e-4, _ label: String) {
    #expect(actual.count == expected.count, "\(label): count mismatch \(actual.count) vs \(expected.count)")
    var maxDiff: Float = 0
    for (a, e) in zip(actual, expected) {
      maxDiff = max(maxDiff, abs(a - e))
    }
    #expect(maxDiff <= tol, "\(label): maxDiff \(maxDiff) > \(tol); actual=\(actual) expected=\(expected)")
  }

  @Test func registersLlama4AndMllamaInRegistriesAndModelFit() async throws {
    await NativePopularModelFamiliesRegistration.registerAll()

    for lang in ["llama4", "llama4_text"] {
      #expect(NativeModelFamilies.language.contains(lang))
      #expect(NativeModelFamilies.registered(lang))
      #expect(await LLMTypeRegistry.shared.contains(lang))
    }
    for vis in ["llama4", "mllama"] {
      #expect(NativeModelFamilies.vision.contains(vis))
      #expect(NativeModelFamilies.registered(vis))
      #expect(await VLMTypeRegistry.shared.contains(vis))
    }

    // Llama 4 Scout-shaped config: 48 layers -> 36 chunked (8192) + 12 global NoPE
    let llama4Config: [String: Any] = [
      "model_type": "llama4",
      "text_config": [
        "model_type": "llama4_text",
        "hidden_size": 5120,
        "num_hidden_layers": 48,
        "num_attention_heads": 40,
        "num_key_value_heads": 8,
        "head_dim": 128,
        "attention_chunk_size": 8192,
        "max_position_embeddings": 10_485_760,
        "vocab_size": 202_048,
      ] as [String: Any],
      "vision_config": [
        "model_type": "llama4_vision_model",
        "hidden_size": 1408,
        "image_size": 336,
        "patch_size": 14,
        "num_attention_heads": 16,
        "num_hidden_layers": 34,
      ] as [String: Any],
    ]
    let l4Geom = try KVCacheGeometry(config: llama4Config)
    #expect(l4Geom.layers == 48)
    #expect(l4Geom.slidingLayers == 36)
    #expect(l4Geom.fullAttentionLayers == 12)
    #expect(l4Geom.slidingWindow == 8192)
    #expect(l4Geom.refusesQuantizedKV == true)
    let l4Readiness = await NativeModelReadiness.assess(
      try JSONSerialization.data(withJSONObject: llama4Config), hasProcessor: true
    )
    #expect(l4Readiness.loader == .vision)

    // Mllama 11B-shaped config: 40 layers with 8 cross-attention layers -> 32 self-attention KV layers
    let mllamaConfig: [String: Any] = [
      "model_type": "mllama",
      "text_config": [
        "model_type": "mllama",
        "hidden_size": 4096,
        "num_hidden_layers": 40,
        "num_attention_heads": 32,
        "num_key_value_heads": 8,
        "max_position_embeddings": 131_072,
        "vocab_size": 128_256,
        "cross_attention_layers": [3, 8, 13, 18, 23, 28, 33, 38],
      ] as [String: Any],
      "vision_config": [
        "hidden_size": 1280,
        "image_size": 560,
        "patch_size": 14,
        "num_attention_heads": 16,
        "num_hidden_layers": 32,
      ] as [String: Any],
    ]
    let mlGeom = try KVCacheGeometry(config: mllamaConfig)
    #expect(mlGeom.layers == 40)
    #expect(mlGeom.fullAttentionLayers == 32)
    #expect(mlGeom.slidingLayers == 0)
    #expect(mlGeom.refusesQuantizedKV == true)
    let mlReadiness = await NativeModelReadiness.assess(
      try JSONSerialization.data(withJSONObject: mllamaConfig), hasProcessor: true
    )
    #expect(mlReadiness.loader == .vision)
  }

  @Test func llama4TextMoEAndIRoPEMatchesPythonMLXLMOnCPU() async throws {
    await NativePopularModelFamiliesRegistration.registerAll()
    let cfg: [String: Any] = [
      "model_type": "llama4",
      "text_config": [
        "model_type": "llama4_text",
        "attention_bias": false,
        "attention_chunk_size": 4,
        "head_dim": 8,
        "hidden_size": 16,
        "interleave_moe_layer_step": 2,
        "intermediate_size": 24,
        "intermediate_size_mlp": 32,
        "max_position_embeddings": 128,
        "num_attention_heads": 2,
        "num_experts_per_tok": 1,
        "num_hidden_layers": 4,
        "num_key_value_heads": 1,
        "num_local_experts": 4,
        "rms_norm_eps": 1e-5,
        "rope_theta": 500_000.0,
        "use_qk_norm": true,
        "vocab_size": 32,
        "attn_temperature_tuning": 4,
        "floor_scale": 4,
        "attn_scale": 0.25,
      ] as [String: Any],
    ]
    let data = try JSONSerialization.data(withJSONObject: cfg)
    let created = try await LLMTypeRegistry.shared.createModel(configuration: data, modelType: "llama4")
    let model = try #require(created as? NativeLlama4Model)

    try Device.withDefaultDevice(.cpu) {
      let paramCount = try Self.fillDeterministic(model, baseSeed: 1001)
      #expect(paramCount == 47)

      let prefillTokens = MLXArray([Int32(1), 5, 12, 3, 7, 2], [1, 6])
      let decodeToken = MLXArray([Int32(9)], [1, 1])
      let fullTokens = concatenated([prefillTokens, decodeToken], axis: 1)

      let fullOut = model(fullTokens, cache: nil)
      let cache = try model.newCache(parameters: nil)
      #expect(cache.count == 4)
      #expect(cache[0] is NativeLlama4ChunkedKVCache)
      #expect(cache[3] is KVCacheSimple)

      let preOut = model(prefillTokens, cache: cache)
      let decOut = model(decodeToken, cache: cache)
      eval(fullOut, preOut, decOut)

      // Full vs cached equivalence across chunk boundary (len 6 + 1 > chunk 4)
      let equivDiff = MLX.max(MLX.abs(fullOut[0..., 6..<7, 0...] - decOut)).item(Float.self)
      #expect(equivDiff < 1e-5, "Full vs cached diff \(equivDiff)")

      // Exact parity with Python `mlx_lm.models.llama4`
      let preSlice = preOut[0, 5, 0..<8].asArray(Float.self)
      let decSlice = decOut[0, 0, 0..<8].asArray(Float.self)
      Self.assertClose(
        preSlice,
        [-0.1110763, 0.0935594, -0.1453711, 0.2090283, 0.0529698, -0.2206535, 0.1208227, -0.0886754],
        "llama4 prefill"
      )
      Self.assertClose(
        decSlice,
        [0.4053278, -0.0776928, -0.1179217, -0.0835534, 0.1842692, 0.0253435, -0.1061829, 0.1443945],
        "llama4 decode"
      )

      // Sanitization: fused HF 3D gate_up_proj + down_proj + vision stripping
      let rawWeights: [String: MLXArray] = [
        "vision_model.patch_embedding.linear.weight": MLXArray.zeros([16, 12]),
        "multi_modal_projector.linear_1.weight": MLXArray.zeros([16, 32]),
        "model.embed_tokens.weight": MLXArray.zeros([32, 16]),
        "language_model.model.layers.1.feed_forward.experts.gate_up_proj": MLXArray.zeros([4, 16, 48]),
        "language_model.model.layers.1.feed_forward.experts.down_proj": MLXArray.zeros([4, 24, 16]),
      ]
      let sanitized = model.sanitize(weights: rawWeights)
      #expect(sanitized["vision_model.patch_embedding.linear.weight"] == nil)
      #expect(sanitized["multi_modal_projector.linear_1.weight"] == nil)
      #expect(sanitized["language_model.model.embed_tokens.weight"]?.shape == [32, 16])
      #expect(sanitized["language_model.model.layers.1.feed_forward.experts.gate_proj.weight"]?.shape == [4, 24, 16])
      #expect(sanitized["language_model.model.layers.1.feed_forward.experts.up_proj.weight"]?.shape == [4, 24, 16])
      #expect(sanitized["language_model.model.layers.1.feed_forward.experts.down_proj.weight"]?.shape == [4, 16, 24])
    }
  }

  @Test func llama4TextDenseMatchesPythonMLXLMOnCPU() async throws {
    await NativePopularModelFamiliesRegistration.registerAll()
    let cfg: [String: Any] = [
      "model_type": "llama4_text",
      "hidden_size": 16,
      "num_attention_heads": 2,
      "num_hidden_layers": 2,
      "vocab_size": 32,
      "intermediate_size": 24,
      "intermediate_size_mlp": 32,
      "num_key_value_heads": 1,
      "rms_norm_eps": 1e-5,
      "rope_theta": 500_000.0,
      "head_dim": 8,
      "tie_word_embeddings": false,
      "no_rope_layers": [1, 0],
      "use_qk_norm": true,
    ]
    let data = try JSONSerialization.data(withJSONObject: cfg)
    let created = try await LLMTypeRegistry.shared.createModel(configuration: data, modelType: "llama4_text")
    let model = try #require(created as? NativeLlama4TextModel)

    try Device.withDefaultDevice(.cpu) {
      let paramCount = try Self.fillDeterministic(model, baseSeed: 2001)
      #expect(paramCount == 21)

      let prefillTokens = MLXArray([Int32(1), 5, 12, 3, 7, 2], [1, 6])
      let decodeToken = MLXArray([Int32(9)], [1, 1])
      let fullTokens = concatenated([prefillTokens, decodeToken], axis: 1)

      let fullOut = model(fullTokens, cache: nil)
      let cache = try model.newCache(parameters: nil)
      let preOut = model(prefillTokens, cache: cache)
      let decOut = model(decodeToken, cache: cache)
      eval(fullOut, preOut, decOut)

      let equivDiff = MLX.max(MLX.abs(fullOut[0..., 6..<7, 0...] - decOut)).item(Float.self)
      #expect(equivDiff < 1e-5)

      Self.assertClose(
        preOut[0, 5, 0..<8].asArray(Float.self),
        [0.1954723, 0.0765139, -0.1575358, -0.3209165, -0.1849966, 0.242117, -0.0772917, -0.1209886],
        "llama4_text prefill"
      )
      Self.assertClose(
        decOut[0, 0, 0..<8].asArray(Float.self),
        [-0.0520263, -0.3580622, -0.0967143, 0.1728467, -0.0190655, -0.0174699, 0.1021588, 0.0722425],
        "llama4_text decode"
      )

      // Sanitization normalizes `lm_head.weight` -> `output.weight`
      let sanitized = model.sanitize(weights: ["lm_head.weight": MLXArray.zeros([32, 16])])
      #expect(sanitized["output.weight"]?.shape == [32, 16])
    }
  }

  @Test func llama4VisionAndMultimodalFusionMatchesPythonMLXVLMOnCPU() async throws {
    await NativePopularModelFamiliesRegistration.registerAll()
    let cfg: [String: Any] = [
      "model_type": "llama4",
      "image_token_id": 30,
      "image_token_index": 30,
      "text_config": [
        "model_type": "llama4_text",
        "attention_bias": false,
        "attention_chunk_size": 4,
        "head_dim": 8,
        "hidden_size": 16,
        "interleave_moe_layer_step": 2,
        "intermediate_size": 24,
        "intermediate_size_mlp": 32,
        "max_position_embeddings": 128,
        "num_attention_heads": 2,
        "num_experts_per_tok": 1,
        "num_hidden_layers": 4,
        "num_key_value_heads": 1,
        "num_local_experts": 4,
        "rms_norm_eps": 1e-5,
        "rope_theta": 500_000.0,
        "use_qk_norm": true,
        "vocab_size": 32,
        "attn_temperature_tuning": 4,
        "floor_scale": 4,
        "attn_scale": 0.25,
      ] as [String: Any],
      "vision_config": [
        "model_type": "llama4_vision_model",
        "hidden_size": 16,
        "image_size": 8,
        "intermediate_size": 64,
        "norm_eps": 1e-5,
        "num_attention_heads": 2,
        "num_channels": 3,
        "num_hidden_layers": 1,
        "patch_size": 2,
        "pixel_shuffle_ratio": 0.5,
        "projector_input_dim": 32,
        "projector_output_dim": 32,
        "rope_theta": 10_000.0,
        "vision_output_dim": 32,
      ] as [String: Any],
    ]
    let data = try JSONSerialization.data(withJSONObject: cfg)
    let created = try await VLMTypeRegistry.shared.createModel(configuration: data, modelType: "llama4")
    let model = try #require(created as? NativeLlama4VLM)

    try Device.withDefaultDevice(.cpu) {
      let paramCount = try Self.fillDeterministic(model, baseSeed: 3001)
      #expect(paramCount == 73)

      let mmIds = MLXArray([Int32(1), 30, 30, 30, 30, 5], [1, 6])
      let mmPix = Self.lcgTensor(shape: [1, 3, 8, 8], seed: 3555)
      let cache = try model.newCache(parameters: nil)

      let prep = try model.prepare(
        LMInput(text: .init(tokens: mmIds), image: .init(pixels: mmPix)),
        cache: cache,
        state: nil,
        prefill: PrefillParameters()
      )
      guard case .logits(let preOut) = prep else {
        Issue.record("Expected .logits from NativeLlama4VLM prepare")
        return
      }
      let decOut = model(LMInput.Text(tokens: MLXArray([Int32(9)], [1, 1])), cache: cache, state: preOut.state)
      eval(preOut.logits, decOut.logits)

      Self.assertClose(
        preOut.logits[0, 5, 0..<8].asArray(Float.self),
        [0.1701478, 0.3236139, 0.0651056, -0.1678657, 0.1834789, -0.0238319, -0.2635388, -0.0929246],
        "llama4_vlm prefill"
      )
      Self.assertClose(
        decOut.logits[0, 0, 0..<8].asArray(Float.self),
        [0.0907701, 0.1974081, -0.1693144, 0.0242808, 0.482919, 0.1644529, -0.0496895, 0.2569768],
        "llama4_vlm decode"
      )
    }
  }

  @Test func mllamaCrossAttentionVLMMatchesPythonMLXVLMOnCPU() async throws {
    await NativePopularModelFamiliesRegistration.registerAll()
    let cfg: [String: Any] = [
      "model_type": "mllama",
      "image_token_index": 30,
      "vocab_size": 32,
      "text_config": [
        "model_type": "mllama",
        "vocab_size": 32,
        "hidden_size": 16,
        "intermediate_size": 24,
        "num_hidden_layers": 2,
        "num_attention_heads": 2,
        "num_key_value_heads": 1,
        "rms_norm_eps": 1e-6,
        "rope_theta": 10_000.0,
        "cross_attention_layers": [1],
      ] as [String: Any],
      "vision_config": [
        "image_size": 4,
        "patch_size": 2,
        "num_channels": 3,
        "hidden_size": 16,
        "intermediate_size": 24,
        "num_hidden_layers": 2,
        "num_attention_heads": 2,
        "max_num_tiles": 2,
        "max_aspect_ratio_id": 4,
        "num_global_layers": 1,
        "norm_eps": 1e-5,
        "vision_output_dim": 32,
        "intermediate_layers_indices": [0],
      ] as [String: Any],
    ]
    let data = try JSONSerialization.data(withJSONObject: cfg)
    let created = try await VLMTypeRegistry.shared.createModel(configuration: data, modelType: "mllama")
    let model = try #require(created as? NativeMllamaVLM)

    try Device.withDefaultDevice(.cpu) {
      let paramCount = try Self.fillDeterministic(model, baseSeed: 4001)
      #expect(paramCount == 78)

      let mlIds = MLXArray([Int32(1), 30, 5, 7], [1, 4])
      let mlPix = Self.lcgTensor(shape: [1, 1, 2, 3, 4, 4], seed: 4555)
      let arIds = MLXArray([Int32(1)], [1, 1])
      let arMask = MLXArray([Int32(1), 0], [1, 1, 2])
      let crossMask = MLXArray([Float(1), 0, 1, 0, 1, 0, 1, 0], [1, 4, 1, 2])

      let outNoCache = model.forward(
        inputIds: mlIds,
        pixelValues: mlPix,
        aspectRatioIds: arIds,
        aspectRatioMask: arMask,
        crossAttentionMask: crossMask,
        cache: nil
      )
      eval(outNoCache)
      Self.assertClose(
        outNoCache[0, 3, 0..<8].asArray(Float.self),
        [0.1027844, 0.1951601, -0.1650306, -0.23986, -0.3095619, 0.4517227, 0.1887917, 0.5009627],
        "mllama prefill"
      )

      // Cached prefill + 1-token decode reusing cached cross-attention vision K/V
      let cache = try model.newCache(parameters: nil)
      #expect(cache[0] is KVCacheSimple)
      #expect(cache[1] is NativeMllamaCrossAttentionCache)
      let preOut = model.forward(
        inputIds: mlIds,
        pixelValues: mlPix,
        aspectRatioIds: arIds,
        aspectRatioMask: arMask,
        crossAttentionMask: crossMask,
        cache: cache
      )
      let decOut = model(LMInput.Text(tokens: MLXArray([Int32(9)], [1, 1])), cache: cache, state: nil)
      eval(preOut, decOut.logits)
      #expect(decOut.logits.shape == [1, 1, 32])
      #expect(cache[1].offset == 10) // 2 tiles * (4 patches + 1 cls) = 10 vision tokens cached

      // Sanitization: vision_model -> vision_tower and PyTorch Conv2d [O, I, kH, kW] -> [O, kH, kW, I]
      let sanitized = model.sanitize(weights: [
        "vision_model.patch_embedding.weight": MLXArray.zeros([16, 3, 2, 2]),
        "vision_model.position_ids": MLXArray.zeros([5]),
      ])
      #expect(sanitized["vision_tower.patch_embedding.weight"]?.shape == [16, 2, 2, 3])
      #expect(sanitized["vision_tower.position_ids"] == nil)
    }
  }
}
