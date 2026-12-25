// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import MLXLLM
import MLXLMCommon
import MLXNN
import Testing

@testable import OrvletEngine

@Suite struct NativeMiMoV2FlashTests {
  // MARK: - Deterministic Bit-Exact Weight Generator (SplitMix64)

  private static func splitMix64(_ state: inout UInt64) -> UInt64 {
    state &+= 0x9E37_79B9_7F4A_7C15
    var z = state
    z = (z ^ (z >> 30)) &* 0xBF58_476D_1CE4_E5B9
    z = (z ^ (z >> 27)) &* 0x94D0_49BB_1331_11EB
    return z ^ (z >> 31)
  }

  private static func detTensor(key: String, shape: [Int], scale: Float = 0.35) -> MLXArray {
    var seed: UInt64 = 0xCBF2_9CE4_8422_2325
    for byte in key.utf8 {
      seed ^= UInt64(byte)
      seed &*= 0x100_0000_01B3
    }
    let count = shape.reduce(1, *)
    var values = [Float]()
    values.reserveCapacity(count)
    let isNorm = key.contains("layernorm.weight") || key == "model.norm.weight"
    let isSink = key.contains("attention_sink_bias")
    for _ in 0..<count {
      let z = splitMix64(&seed)
      let u = Float(z >> 40) / Float(16_777_216.0)
      if isNorm {
        values.append(Float(0.8) + Float(0.4) * u)
      } else if isSink {
        values.append((u - Float(0.5)) * Float(0.4))
      } else {
        values.append((u - Float(0.5)) * Float(2.0 * scale))
      }
    }
    return MLXArray(values, shape).asType(.float32)
  }

  private static func parityConfigJSON(
    addFullSinkBias: Bool = true,
    addSwaSinkBias: Bool = true
  ) -> [String: Any] {
    [
      "model_type": "mimo_v2_flash",
      "num_experts_per_tok": 2,
      "hybrid_layer_pattern": [0, 1],
      "moe_layer_freq": [0, 1],
      "add_swa_attention_sink_bias": addSwaSinkBias,
      "add_full_attention_sink_bias": addFullSinkBias,
      "sliding_window_size": 3,
      "vocab_size": 32,
      "hidden_size": 16,
      "intermediate_size": 24,
      "moe_intermediate_size": 12,
      "num_hidden_layers": 2,
      "num_attention_heads": 4,
      "num_key_value_heads": 2,
      "n_shared_experts": 1,
      "n_routed_experts": 4,
      "routed_scaling_factor": 1.5,
      "topk_method": "noaux_tc",
      "scoring_func": "sigmoid",
      "norm_topk_prob": true,
      "n_group": 2,
      "topk_group": 1,
      "max_position_embeddings": 64,
      "layernorm_epsilon": 1e-5,
      "rope_theta": 10000.0,
      "swa_rope_theta": 5000.0,
      "swa_num_attention_heads": 2,
      "swa_num_key_value_heads": 1,
      "head_dim": 8,
      "v_head_dim": 12,
      "swa_head_dim": 8,
      "swa_v_head_dim": 6,
      "partial_rotary_factor": 0.5,
      "attention_value_scale": 1.25,
    ]
  }

  private static func encodeJSON(_ object: [String: Any]) throws -> Data {
    try JSONSerialization.data(withJSONObject: object)
  }

  // MARK: - Registration & Readiness

  @Test func registrationCompatibilityAndMarkers() async throws {
    await NativePopularModelFamiliesRegistration.registerAll()
    #expect(NativeModelFamilies.language.contains("mimo_v2_flash"))
    #expect(await LLMTypeRegistry.shared.contains("mimo_v2_flash"))

    let data = try Self.encodeJSON(Self.parityConfigJSON())
    let model = try await LLMTypeRegistry.shared.createModel(configuration: data, modelType: "mimo_v2_flash")
    #expect(model is NativeMiMoV2FlashModel)

    let assessment = await NativeModelReadiness.assess(data, hasProcessor: false)
    #expect(assessment.loader == .language)
    #expect(ArchitectureModelPatches.endOfTurnCandidates["mimo_v2_flash"]?.contains("<|im_end|>") == true)
  }

  // MARK: - Validation & Refusals

  @Test func invalidConfigurationThrowsCoreFailure() throws {
    func expectRefusal(_ mutate: (inout [String: Any]) -> Void) {
      var dict = Self.parityConfigJSON()
      mutate(&dict)
      do {
        let data = try Self.encodeJSON(dict)
        _ = try JSONDecoder.json5().decode(NativeMiMoV2FlashConfiguration.self, from: data)
        Issue.record("Expected invalid config to throw")
      } catch let error as CoreFailure {
        #expect(error.code == "invalid_input")
      } catch {
        Issue.record("Unexpected error type: \(error)")
      }
    }

    expectRefusal { $0["hybrid_layer_pattern"] = [0] }
    expectRefusal { $0["moe_layer_freq"] = [0] }
    expectRefusal { $0["scoring_func"] = "unknown_fn" }
    expectRefusal { $0["topk_method"] = "unsupported" }
    expectRefusal { $0["n_group"] = 3 } // 4 experts not divisible by 3
    expectRefusal { $0["sliding_window_size"] = 0 }
    expectRefusal { $0["partial_rotary_factor"] = 1.5 }
  }

  // MARK: - KVCacheGeometry Pricing & Sink Policy

  @Test func kvCacheGeometryPricesHybridValueDimsAndSinkQuantizationPolicy() throws {
    // Use head dimensions divisible by 64 so quantization eligibility depends strictly on sink bias policy.
    func quantGeometryDict(addFullSinkBias: Bool) -> [String: Any] {
      var dict = Self.parityConfigJSON(addFullSinkBias: addFullSinkBias, addSwaSinkBias: addFullSinkBias)
      dict["head_dim"] = 64
      dict["v_head_dim"] = 128
      dict["swa_head_dim"] = 64
      dict["swa_v_head_dim"] = 64
      return dict
    }

    let parityGeom = try KVCacheGeometry(config: Self.parityConfigJSON(addFullSinkBias: true, addSwaSinkBias: true))
    #expect(parityGeom.fullAttentionLayers == 1)
    #expect(parityGeom.slidingLayers == 1)
    #expect(parityGeom.slidingWindow == 3)
    // Full layer: kvHeads=2, headDim=8, valueHeadDim=12 -> fp16 = 2 * 2 * (8 + 12) = 80 B/token.
    #expect(parityGeom.layerBytesPerToken == 80)
    // Sliding layer: swaKvHeads=1, swaHeadDim=8, swaValueHeadDim=6 -> fp16 = 2 * 1 * (8 + 6) = 28 B/token.
    #expect(parityGeom.windowLayerBytesPerToken == 28)
    #expect(parityGeom.asymmetricLayerBytesPerToken(.q8kAffine4v) > 0)

    let sinkGeom = try KVCacheGeometry(config: quantGeometryDict(addFullSinkBias: true))
    #expect(sinkGeom.refusesQuantizedKV == true)
    #expect(sinkGeom.supports(KVCachePrecision.float16))
    #expect(!sinkGeom.supports(KVCachePrecision.int8))
    #expect(!sinkGeom.supports(AsymmetricKVPrecision.q8kAffine4v))

    // Without full-attention sink bias, quantized KV is permitted when dims align with quantization groups.
    let noFullSinkGeom = try KVCacheGeometry(config: quantGeometryDict(addFullSinkBias: false))
    #expect(noFullSinkGeom.refusesQuantizedKV != true)
    #expect(noFullSinkGeom.supports(KVCachePrecision.int8))
    #expect(noFullSinkGeom.supports(AsymmetricKVPrecision.q8kAffine4v))
  }

  // MARK: - Hybrid Cache Construction & Quantized KV Sink Refusal

  @Test func hybridCacheAndQuantizedKVRefusal() throws {
    let sinkCfg = try JSONDecoder.json5().decode(
      NativeMiMoV2FlashConfiguration.self,
      from: try Self.encodeJSON(Self.parityConfigJSON(addFullSinkBias: true, addSwaSinkBias: true)))
    let sinkModel = NativeMiMoV2FlashModel(sinkCfg)
    let caches = try sinkModel.newCache(parameters: nil)
    #expect(caches.count == 2)
    #expect(caches[0] is KVCacheSimple)
    #expect(caches[1] is RotatingKVCache)

    do {
      _ = try sinkModel.newCache(parameters: GenerateParameters(kvBits: 8, kvGroupSize: 64))
      Issue.record("Expected quantized KV cache to be refused when addFullAttentionSinkBias == true")
    } catch let error as CoreFailure {
      #expect(error.code == "invalid_input")
    }

    let safeCfg = try JSONDecoder.json5().decode(
      NativeMiMoV2FlashConfiguration.self,
      from: try Self.encodeJSON(Self.parityConfigJSON(addFullSinkBias: false, addSwaSinkBias: false)))
    let safeModel = NativeMiMoV2FlashModel(safeCfg)
    let safeCaches = try safeModel.newCache(parameters: GenerateParameters(kvBits: 8, kvGroupSize: 64))
    #expect(safeCaches.count == 2)
    #expect(safeCaches[0] is KVCacheSimple)
    #expect(safeCaches[1] is RotatingKVCache)
  }

  // MARK: - Weight Sanitization (FP8 Dequant, Expert Stacking, MTP Stripping)

  @Test func sanitizeDequantizesFP8StacksExpertsAndStripsMTP() throws {
    let cfg = try JSONDecoder.json5().decode(
      NativeMiMoV2FlashConfiguration.self,
      from: try Self.encodeJSON(Self.parityConfigJSON()))
    let model = NativeMiMoV2FlashModel(cfg)

    var rawWeights = [String: MLXArray]()
    // Populate base expected tensors except switch_mlp (supply individual experts instead).
    for (k, v) in model.parameters().flattened() {
      if k.contains(".mlp.switch_mlp.") { continue }
      rawWeights[k] = Self.detTensor(key: k, shape: v.shape)
    }

    // Supply per-expert weights for layer 1 (MoE layer) to test stacking into switch_mlp.
    for proj in ["gate_proj", "up_proj", "down_proj"] {
      let inDim = proj == "down_proj" ? cfg.moeIntermediateSize : cfg.hiddenSize
      let outDim = proj == "down_proj" ? cfg.hiddenSize : cfg.moeIntermediateSize
      for e in 0..<(cfg.nRoutedExperts ?? 4) {
        let key = "model.layers.1.mlp.experts.\(e).\(proj).weight"
        rawWeights[key] = Self.detTensor(key: key, shape: [outDim, inDim])
      }
    }

    // Replace layer 0 gate_proj with a blockwise-scaled FP8 weight + weight_scale_inv.
    let fp8TargetKey = "model.layers.0.mlp.gate_proj.weight"
    let expectedBF16 = Self.detTensor(key: fp8TargetKey, shape: [cfg.intermediateSize, cfg.hiddenSize])
    let scaleVal: Float = 0.25
    rawWeights[fp8TargetKey] = toFP8(expectedBF16 / scaleVal)
    rawWeights["model.layers.0.mlp.gate_proj.weight_scale_inv"] = MLXArray([scaleVal], [1, 1])

    // Add MTP speculation + rotary_emb.inv_freq keys that must be stripped.
    rawWeights["model.mtp.layers.0.weight"] = MLXArray.zeros([4, 4])
    rawWeights["model.layers.0.self_attn.rotary_emb.inv_freq"] = MLXArray.zeros([4])

    let sanitized = model.sanitize(weights: rawWeights)
    #expect(sanitized["model.mtp.layers.0.weight"] == nil)
    #expect(sanitized["model.layers.0.self_attn.rotary_emb.inv_freq"] == nil)
    #expect(sanitized["model.layers.1.mlp.experts.0.gate_proj.weight"] == nil)
    #expect(sanitized["model.layers.1.mlp.switch_mlp.gate_proj.weight"]?.shape == [4, 12, 16])

    let dequantized = try #require(sanitized[fp8TargetKey])
    let fp8MaxDiff = abs(dequantized.asType(.float32) - expectedBF16).max().item(Float.self)
    #expect(fp8MaxDiff < 0.08)

    try model.update(parameters: ModuleParameters.unflattened(sanitized), verify: .all)
    eval(model)
  }

  // MARK: - Numerical Parity vs Independent Python / NumPy Reference (MLX_ENABLE_TF32=0)

  @Test func miniatureForwardParityAcrossPrefillAndSlidingWindowDecode() throws {
    let cfg = try JSONDecoder.json5().decode(
      NativeMiMoV2FlashConfiguration.self,
      from: try Self.encodeJSON(Self.parityConfigJSON()))
    let model = NativeMiMoV2FlashModel(cfg)

    var weights = [String: MLXArray]()
    for (k, v) in model.parameters().flattened() {
      weights[k] = Self.detTensor(key: k, shape: v.shape)
    }
    try model.update(parameters: ModuleParameters.unflattened(weights), verify: .all)
    eval(model)

    let caches = try model.newCache(parameters: nil)
    // Exact logits computed via Python (`mlx_lm.models.mimo_v2_flash` + independent pure-NumPy, max diff 5.66e-7)
    // with `MLX_ENABLE_TF32=0` for prefill [1, 2, 3, 4, 5] followed by tokens 6, 7, 8 (exceeding SWA window = 3).
    let expectedSteps: [[Float]] = [
      [
        -0.06188139691948891, 0.706651508808136, -1.3305562734603882, 1.0237981081008911,
        0.3672614097595215, 0.8176847100257874, -0.0038857015315443277, 0.7259707450866699,
        -0.16446559131145477, -0.09367769211530685, -0.6417930126190186, 0.9596065878868103,
        -0.2933494746685028, 0.32368969917297363, 0.3021446466445923, -1.4422516822814941,
        0.928342342376709, 0.2267160266637802, 0.4020531475543976, -0.46696996688842773,
        -0.8831694722175598, -0.938215970993042, -0.4490183889865875, 0.45338955521583557,
        0.43686580657958984, 1.081695795059204, 1.340530514717102, -0.2638828456401825,
        -0.17241093516349792, 0.38901287317276, -0.14271442592144012, -1.1978734731674194,
      ],
      [
        0.8503463864326477, 0.11147338151931763, -0.4892697334289551, 0.3471373915672302,
        0.5904136896133423, 0.0057239532470703125, -0.39252790808677673, -0.4860188066959381,
        -0.6609339714050293, 0.7031725645065308, 0.17465871572494507, -0.2020549774169922,
        0.483907550573349, 0.553959846496582, -0.3623526990413666, -0.11512060463428497,
        0.9388667941093445, 0.8261080384254456, -1.0637038946151733, -1.118874192237854,
        0.7355451583862305, 0.14012350142002106, -1.1245261430740356, 1.3094961643218994,
        0.8249048590660095, -0.6325496435165405, -0.12919658422470093, 1.3660825490951538,
        -0.09224888682365417, 0.02925756573677063, -2.36588978767395, 1.0485148429870605,
      ],
      [
        0.9276638031005859, 0.11190477013587952, -0.8308236002922058, -0.23167061805725098,
        0.7714095711708069, 0.965834379196167, -0.6747735142707825, 1.7906665802001953,
        -0.26400256156921387, 0.17620399594306946, -0.22276455163955688, -0.8322898149490356,
        -1.1780487298965454, -0.11395806074142456, 1.5567913055419922, -0.3941871225833893,
        -0.24436861276626587, -0.04431512951850891, -0.5137813687324524, -0.5273150205612183,
        -0.2193974256515503, 0.7574951648712158, -0.7891411781311035, 1.4316047430038452,
        0.20861171185970306, 0.14730700850486755, 0.6815004348754883, 1.352760910987854,
        -0.9586287140846252, -0.2588641345500946, -1.193580150604248, 1.003105878829956,
      ],
      [
        1.4280242919921875, 0.4070677161216736, 0.3677994906902313, 0.8161576986312866,
        -0.4232390820980072, -0.43115416169166565, -0.33511579036712646, -0.641099214553833,
        0.6142962574958801, 0.7060691118240356, 0.2833974063396454, 0.3742414116859436,
        -0.06819897890090942, -0.027832046151161194, 0.610485315322876, 0.19306713342666626,
        0.038476213812828064, -0.5910983681678772, -0.8849126696586609, 0.716831624507904,
        0.5991291999816895, 0.8418517708778381, 0.43028587102890015, 1.0948987007141113,
        0.4847220182418823, -0.1720479428768158, 0.1941065490245819, -0.707338273525238,
        -0.44450461864471436, 0.26018226146698, -0.2702636420726776, 0.2969018816947937,
      ],
    ]

    let inputs: [[Int32]] = [[1, 2, 3, 4, 5], [6], [7], [8]]
    var worstDiff: Float = 0
    for (stepIndex, tokens) in inputs.enumerated() {
      let logits = model(MLXArray(tokens, [1, tokens.count]), cache: caches)
      let last = logits[0, -1, 0...].asType(.float32)
      eval(last)
      let actual = last.asArray(Float.self)
      let expected = expectedSteps[stepIndex]
      #expect(actual.count == expected.count)
      let maxDiff = zip(actual, expected).map { abs($0 - $1) }.max() ?? .infinity
      worstDiff = max(worstDiff, maxDiff)
      #expect(maxDiff <= 1e-4, "Step \(stepIndex) max abs logit diff \(maxDiff) exceeds 1e-4")
    }
    print("MiMoV2Flash max abs logit diff vs Python/NumPy: \(worstDiff)")
  }
}
