// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import MLXLLM
import MLXLMCommon
import MLXNN
import Testing

@testable import OrvletEngine

/// Native Raon-1 (`raon1_mini`, `raon1_nano`) pure-CPU parity against KRAFTON's own reference
/// modeling code (`Tests/fixtures/raon1-tiny/{mini,nano}/reference.json`), authoritative `'none'`
/// steering alpha (`0.1` vs `0.0`) golden-logit proof, compressed vs expanded MLA equivalence,
/// MXFP8 routed-expert parity, 4-stream 51,200-width DFlash2 + RoPE `theta = 10_000_000` integration,
/// header-only real checkpoint schema verification, and an opt-in real-checkpoint GPU greedy run.
@Suite("Native Raon-1 decoders", .serialized)
struct NativeRaon1Tests {
  struct Fixture {
    let config: Data
    let weights: [String: MLXArray]
    let tokens: [Int]
    let prefix: Int
    let vocabulary: Int
    let full: [Float]
    let steps: [Float]
    let efforts: [String: [Float]]
  }

  static func floats(_ base64: String) -> [Float] {
    let data = Data(base64Encoded: base64) ?? Data()
    return data.withUnsafeBytes { Array($0.bindMemory(to: Float.self)) }
  }

  static func fixture(_ name: String) throws -> Fixture {
    let url = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent()
      .appendingPathComponent("fixtures/raon1-tiny/\(name)/reference.json")
    let json = try #require(try JSONSerialization.jsonObject(with: Data(contentsOf: url)) as? [String: Any])
    var weights: [String: MLXArray] = [:]
    for (key, value) in try #require(json["weights"] as? [String: [String: Any]]) {
      let shape = try #require(value["shape"] as? [Int])
      weights[key] = MLXArray(floats(try #require(value["data"] as? String)), shape)
    }
    var efforts: [String: [Float]] = [:]
    for (key, value) in json["effort_full_logits"] as? [String: String] ?? [:] { efforts[key] = floats(value) }
    return Fixture(
      config: try JSONSerialization.data(withJSONObject: try #require(json["config"])),
      weights: weights,
      tokens: try #require(json["tokens"] as? [Int]),
      prefix: try #require(json["prefix"] as? Int),
      vocabulary: try #require(json["vocab"] as? Int),
      full: floats(try #require(json["full_logits"] as? String)),
      steps: floats(try #require(json["step_logits"] as? String)),
      efforts: efforts)
  }

  static func model(_ fixture: Fixture) throws -> RaonNativeModel {
    let model = RaonNativeModel(try RaonNativeConfiguration.decode(from: fixture.config))
    let weights = model.sanitize(weights: fixture.weights)
    try model.update(parameters: ModuleParameters.unflattened(weights), verify: [.all])
    eval(model)
    return model
  }

  static func maxDifference(_ a: [Float], _ b: [Float]) -> Float {
    zip(a, b).map { abs($0 - $1) }.max() ?? .infinity
  }

  /// Full-sequence logits, then prefix prefill + one-token decode steps through the compressed hybrid cache.
  static func checkParity(_ name: String, tolerance: Float) throws {
    let fixture = try fixture(name)
    let model = try model(fixture)
    let full = model(MLXArray(fixture.tokens.map(Int32.init)).reshaped([1, -1]), cache: nil)
      .asType(.float32)
    eval(full)
    let fullValues = full.reshaped([-1]).asArray(Float.self)
    #expect(fullValues.count == fixture.full.count)
    let fullError = maxDifference(fullValues, fixture.full)
    #expect(fullError < tolerance, "\(name) full-sequence logits differ by \(fullError)")

    let cache = try model.newCache(parameters: nil)
    var steps: [Float] = []
    let prefill = model(MLXArray(fixture.tokens[..<fixture.prefix].map(Int32.init)).reshaped([1, -1]), cache: cache)
    steps += prefill[0, -1].asType(.float32).asArray(Float.self)
    for position in fixture.prefix..<fixture.tokens.count {
      let step = model(MLXArray([Int32(fixture.tokens[position])]).reshaped([1, 1]), cache: cache)
      steps += step[0, -1].asType(.float32).asArray(Float.self)
    }
    let stepError = maxDifference(steps, fixture.steps)
    #expect(steps.count == fixture.steps.count)
    #expect(stepError < tolerance, "\(name) cached decode logits differ by \(stepError)")

    // Verify compressed MLA KV cache geometry: `[1, 1, seq, kvLoraRank]` and `[1, 1, seq, qkRopeHeadDim]`.
    let config = model.configuration
    for (index, layerCache) in cache.enumerated() where !config.isRDALayer(index) {
      let state = layerCache.state
      #expect(state.count == 2)
      #expect(state[0].shape == [1, 1, fixture.tokens.count, config.kvLoraRank])
      #expect(state[1].shape == [1, 1, fixture.tokens.count, config.qkRopeHeadDim])
    }
  }

  @Test func nanoMatchesReferenceOnCPU() throws {
    try Device.withDefaultDevice(.cpu) { try Self.checkParity("nano", tolerance: 2e-4) }
  }

  @Test func miniMatchesReferenceOnCPUIncludingAuthoritativeNoneSteeringGoldenLogits() throws {
    try Device.withDefaultDevice(.cpu) {
      try Self.checkParity("mini", tolerance: 2e-4)
      let fixture = try Self.fixture("mini")
      let model = try Self.model(fixture)
      let configuration = try RaonNativeConfiguration.decode(from: fixture.config)
      #expect(try configuration.steeringCoefficient(effort: nil) == 0.05)
      #expect(try configuration.steeringCoefficient(effort: "none") == 0.1)
      #expect(try configuration.steeringCoefficient(effort: "low") == 0.3)
      #expect(try configuration.steeringCoefficient(effort: "medium") == 0.1)
      #expect(try configuration.steeringCoefficient(effort: "high") == 0.05)
      #expect(try configuration.steeringCoefficient(effort: "xhigh") == 0.02)
      #expect(try configuration.steeringCoefficient(effort: "max") == 0.0)
      #expect(throws: CoreFailure.self) { try configuration.steeringCoefficient(effort: "turbo") }

      let input = MLXArray(fixture.tokens.map(Int32.init)).reshaped([1, -1])
      // Verify task-local RaonSteeringSelection.$alpha matches PyTorch golden logits for `low` (0.3)
      // AND `none` (0.1), without mutating shared `model.steeringAlpha`.
      let defaultAlphaBefore = model.steeringAlpha
      for (effort, expected) in fixture.efforts {
        let alpha = try configuration.steeringCoefficient(effort: effort)
        let logits = RaonSteeringSelection.$alpha.withValue(alpha) {
          model(input, cache: nil).asType(.float32).reshaped([-1]).asArray(Float.self)
        }
        let error = Self.maxDifference(logits, expected)
        #expect(error < 2e-4, "effort \(effort) (alpha=\(alpha)) logits differ by \(error)")
      }
      #expect(model.steeringAlpha == defaultAlphaBefore)

      // Golden-logit conflict proof (`0` vs `0.1` for `none`):
      // Evaluating with alpha = 0.0 diverges massively (> 0.5) from PyTorch's `set_reasoning_effort("none")`,
      // proving authoritatively that `none` resolves to `NO_THINKING_ALPHA = 0.1`, whereas `max` is `0.0`.
      let expectedNone = try #require(fixture.efforts["none"])
      let unsteeredLogits = RaonSteeringSelection.$alpha.withValue(0.0) {
        model(input, cache: nil).asType(.float32).reshaped([-1]).asArray(Float.self)
      }
      let zeroVsNoneError = Self.maxDifference(unsteeredLogits, expectedNone)
      #expect(zeroVsNoneError > 0.5, "alpha=0.0 must diverge from PyTorch effort=none (got \(zeroVsNoneError))")

      // `max` (0.0) skips steering injection and is bit-identical to unsteered execution.
      let maxAlpha = try configuration.steeringCoefficient(effort: "max")
      let maxLogits = RaonSteeringSelection.$alpha.withValue(maxAlpha) {
        model(input, cache: nil).asType(.float32).reshaped([-1]).asArray(Float.self)
      }
      #expect(maxLogits == unsteeredLogits)
      #expect(RaonSteeringSelection.keySuffix(alpha: 0.1) != RaonSteeringSelection.keySuffix(alpha: 0.05))
      #expect(RaonSteeringSelection.keySuffix(alpha: 0.0) == "/raon-steer:0")
    }
  }

  @Test func absorbedAndExpandedMLAAgreeOnCPU() throws {
    try Device.withDefaultDevice(.cpu) {
      for name in ["mini", "nano"] {
        let fixture = try Self.fixture(name)
        let model = try Self.model(fixture)
        let input = MLXArray(fixture.tokens.map(Int32.init)).reshaped([1, -1])
        let expanded = RaonMLA.$forceAbsorbed.withValue(false) {
          model(input, cache: nil).asType(.float32).reshaped([-1]).asArray(Float.self)
        }
        let absorbed = RaonMLA.$forceAbsorbed.withValue(true) {
          model(input, cache: nil).asType(.float32).reshaped([-1]).asArray(Float.self)
        }
        let diff = Self.maxDifference(expanded, absorbed)
        #expect(diff < 1e-4, "\(name) absorbed vs expanded MLA differ by \(diff)")
      }
    }
  }

  @Test func mxfp8RoutedExpertsSanitizeAndMatchReferenceOnCPU() throws {
    try Device.withDefaultDevice(.cpu) {
      let fixture = try Self.fixture("mini")
      var configObj = try #require(
        try JSONSerialization.jsonObject(with: fixture.config) as? [String: Any])
      // Quantize routed experts (`inner=32`, `hidden=64` are both multiples of 32) as MXFP8.
      configObj["moe_intermediate_size"] = 32
      configObj["quantization_config"] = [
        "quant_method": "mxfp8",
        "activation_scheme": "dynamic",
        "weight_block_size": [1, 32],
        "dequantize": false,
      ] as [String: Any]
      let mxfp8ConfigData = try JSONSerialization.data(withJSONObject: configObj)
      let mxfp8Config = try RaonNativeConfiguration.decode(from: mxfp8ConfigData)
      #expect(mxfp8Config.mxfp8Experts)
      #expect(RaonDirectPackedAdmission.isDirectPackedCandidate(family: "raon1_mini", config: configObj))

      let mxfp8Model = RaonNativeModel(mxfp8Config)
      var bf16ConfigObj = configObj
      bf16ConfigObj.removeValue(forKey: "quantization_config")
      let bf16Config = try RaonNativeConfiguration.decode(
        from: try JSONSerialization.data(withJSONObject: bf16ConfigObj))
      let bf16Model = RaonNativeModel(bf16Config)

      MLXRandom.seed(3355)
      var hfMXFP8Weights: [String: MLXArray] = [:]
      var deqBF16Weights: [String: MLXArray] = [:]
      for (key, param) in bf16Model.parameters().flattened() {
        if key.contains(".moe.switch_mlp.") { continue }
        let value = key.hasSuffix("norm.weight") ? MLXArray.ones(param.shape, dtype: .bfloat16)
          : (MLXRandom.normal(param.shape) * 0.05).asType(param.dtype == .float32 ? .float32 : .bfloat16)
        hfMXFP8Weights[key] = value
        deqBF16Weights[key] = value
      }
      for layer in mxfp8Config.firstDenseLayers..<mxfp8Config.layers {
        for expert in 0..<mxfp8Config.experts {
          for (proj, shape) in [
            ("gate_proj", [32, 64]), ("up_proj", [32, 64]), ("down_proj", [64, 32]),
          ] {
            let dense = (MLXRandom.normal(shape) * 0.08).asType(.bfloat16)
            let (packedU32, scalesU8, _) = MLX.quantized(dense, groupSize: 32, bits: 8, mode: .mxfp8)
            let deq = MLX.dequantized(packedU32, scales: scalesU8, biases: nil, groupSize: 32, bits: 8, mode: .mxfp8, dtype: .bfloat16)
            // HF safetensors stores F8_E4M3 as raw uint8 [out, in] + U8 weight_scale_inv [out, in/32].
            let rawF8 = packedU32.view(dtype: .uint8)
            hfMXFP8Weights["model.layers.\(layer).moe.experts.\(expert).\(proj).weight"] = rawF8
            hfMXFP8Weights["model.layers.\(layer).moe.experts.\(expert).\(proj).weight_scale_inv"] = scalesU8
            deqBF16Weights["model.layers.\(layer).moe.experts.\(expert).\(proj).weight"] = deq
          }
        }
      }
      let sanitizedMX = mxfp8Model.sanitize(weights: hfMXFP8Weights)
      #expect(sanitizedMX["model.layers.1.moe.switch_mlp.gate_proj.weight"]?.dtype == .uint32)
      #expect(sanitizedMX["model.layers.1.moe.switch_mlp.gate_proj.weight"]?.shape == [8, 32, 16])
      #expect(sanitizedMX["model.layers.1.moe.switch_mlp.gate_proj.scales"]?.dtype == .uint8)
      #expect(sanitizedMX["model.layers.1.moe.switch_mlp.gate_proj.scales"]?.shape == [8, 32, 2])
      try mxfp8Model.update(parameters: ModuleParameters.unflattened(sanitizedMX), verify: [.all])
      try bf16Model.update(
        parameters: ModuleParameters.unflattened(bf16Model.sanitize(weights: deqBF16Weights)),
        verify: [.all])
      eval(mxfp8Model, bf16Model)

      let input = MLXArray([Int32(5), Int32(17), Int32(42)]).reshaped([1, 3])
      let mxLogits = mxfp8Model(input, cache: nil).asType(.float32).reshaped([-1]).asArray(Float.self)
      let bfLogits = bf16Model(input, cache: nil).asType(.float32).reshaped([-1]).asArray(Float.self)
      #expect(mxLogits.allSatisfy { $0.isFinite })
      let diff = Self.maxDifference(mxLogits, bfLogits)
      #expect(diff < 5e-2, "MXFP8 routed experts differ from dequantized BF16 reference by \(diff)")
    }
  }

  @Test func multiStreamDFlash2Config51200WidthRopeTheta10MAndEndToEndGreedyParityOnCPU() throws {
    // 1. Validate released 28.8B Raon-1-mini 4-stream DFlash2 geometry (`5 × 4 × 2,560 = 51,200`, RoPE 10M).
    let targetShape = NativeDFlashTargetShape(hiddenSize: 2560, layers: 25, vocabularySize: 259_840, streamsPerLayer: 4)
    func releasedDraftJSON(_ edit: (inout [String: Any]) -> Void = { _ in }) throws -> Data {
      var obj: [String: Any] = [
        "architectures": ["DFlash2DraftModel"],
        "model_type": "qwen3",
        "is_causal": false,
        "attention_bias": false,
        "hidden_act": "silu",
        "hidden_size": 2560,
        "intermediate_size": 8192,
        "num_attention_heads": 32,
        "num_key_value_heads": 8,
        "head_dim": 128,
        "num_hidden_layers": 5,
        "num_target_layers": 25,
        "layer_types": Array(repeating: "sliding_attention", count: 5),
        "rms_norm_eps": 1e-6,
        "sliding_window": 2048,
        "use_sliding_window": true,
        "tie_word_embeddings": false,
        "vocab_size": 259_840,
        "rope_parameters": ["rope_theta": 10_000_000, "rope_type": "default"],
        "dflash_config": [
          "block_size": 8,
          "conv_group_size": 16,
          "conv_kernel_size": 2,
          "mask_token_id": 259_200,
          "selector_rank": 256,
          "selector_top_k": 16,
          "target_layer_ids": [1, 6, 11, 16, 21],
          "target_embedding_size": 2560,
          "target_streams_per_layer": 4,
          "target_feature_size": 51_200,
          "swa_window_size": 2048,
          "use_swa": true,
        ] as [String: Any],
      ]
      edit(&obj)
      return try JSONSerialization.data(withJSONObject: obj)
    }

    let parsed = try NativeDFlashDraftConfiguration.parse(try releasedDraftJSON(), target: targetShape)
    #expect(parsed.targetStreamsPerLayer == 4)
    #expect(parsed.featureWidth == 51_200)
    #expect(parsed.slidingWindow == 2048)
    #expect(parsed.ropeTheta == 10_000_000)
    #expect(parsed.targetLayerIDs == [1, 6, 11, 16, 21])
    #expect(parsed.expectedShapes["fc.weight"] == [2560, 51_200])

    // Also allow `dflash_config.swa_window_size` when top-level `sliding_window` is omitted.
    let swaOnly = try NativeDFlashDraftConfiguration.parse(try releasedDraftJSON { obj in
      obj.removeValue(forKey: "sliding_window")
    }, target: targetShape)
    #expect(swaOnly.slidingWindow == 2048)

    // Fail-closed rejections: legacy 1-stream 12,800 width, mismatched feature size, SWA mismatch, missing/bad RoPE.
    #expect(throws: CoreFailure.self) {
      _ = try NativeDFlashDraftConfiguration.parse(try releasedDraftJSON { obj in
        var df = obj["dflash_config"] as! [String: Any]
        df["target_streams_per_layer"] = 1
        df["target_feature_size"] = 12_800
        obj["dflash_config"] = df
      }, target: targetShape)
    }
    #expect(throws: CoreFailure.self) {
      _ = try NativeDFlashDraftConfiguration.parse(try releasedDraftJSON { obj in
        var df = obj["dflash_config"] as! [String: Any]
        df["target_feature_size"] = 12_800
        obj["dflash_config"] = df
      }, target: targetShape)
    }
    #expect(throws: CoreFailure.self) {
      _ = try NativeDFlashDraftConfiguration.parse(try releasedDraftJSON { obj in
        var df = obj["dflash_config"] as! [String: Any]
        df["swa_window_size"] = 1024
        obj["dflash_config"] = df
      }, target: targetShape)
    }
    #expect(throws: CoreFailure.self) {
      _ = try NativeDFlashDraftConfiguration.parse(try releasedDraftJSON { obj in
        obj["rope_parameters"] = ["rope_theta": 0, "rope_type": "default"]
      }, target: targetShape)
    }

    // 2. Pure-CPU end-to-end 4-stream RaonNativeModel + NativeDFlashDraftRuntime (`rope_theta = 10_000_000`):
    // proves RoPE is retained on the drafter AND greedy speculative output matches plain decoding token-for-token.
    try Device.withDefaultDevice(.cpu) {
      let fixture = try Self.fixture("mini")
      let targetModel = try Self.model(fixture)
      let tinyTargetShape = NativeDFlashTargetShape(
        hiddenSize: 64, layers: 5, vocabularySize: 128, streamsPerLayer: 4)
      let tinyDraftObj: [String: Any] = [
        "architectures": ["DFlash2DraftModel"],
        "model_type": "qwen3",
        "is_causal": false,
        "attention_bias": false,
        "hidden_act": "silu",
        "hidden_size": 64,
        "intermediate_size": 96,
        "num_attention_heads": 4,
        "num_key_value_heads": 2,
        "head_dim": 16,
        "num_hidden_layers": 2,
        "num_target_layers": 5,
        "layer_types": ["sliding_attention", "sliding_attention"],
        "rms_norm_eps": 1e-6,
        "sliding_window": 16,
        "use_sliding_window": true,
        "tie_word_embeddings": false,
        "vocab_size": 128,
        "rope_parameters": ["rope_theta": 10_000_000, "rope_type": "default"],
        "dflash_config": [
          "block_size": 4,
          "conv_group_size": 16,
          "conv_kernel_size": 2,
          "mask_token_id": 127,
          "selector_rank": 16,
          "selector_top_k": 4,
          "target_layer_ids": [1, 3],
          "target_embedding_size": 64,
          "target_streams_per_layer": 4,
          "target_feature_size": 512,
          "swa_window_size": 16,
          "use_swa": true,
        ] as [String: Any],
      ]
      let draftConfig = try NativeDFlashDraftConfiguration.parse(
        try JSONSerialization.data(withJSONObject: tinyDraftObj), target: tinyTargetShape)
      #expect(draftConfig.featureWidth == 512)
      #expect(draftConfig.ropeTheta == 10_000_000)

      let draftWeights = try NativeDFlashDraftWeights(
        arrays: NativeDFlashTests.randomWeights(draftConfig, seed: 3355, fanIn: true),
        configuration: draftConfig)

      // Prove RoPE with theta = 10_000_000 is actively retained on the drafter:
      // 1) Reversing committed context rows breaks permutation invariance (NoPE bidirectional
      //    attention over identical rows would be invariant).
      // 2) Changing rope_theta (10_000_000 vs 10_000) on identical weights & features changes
      //    blockHidden, proving `config.ropeTheta` drives `MLXFast.RoPE`.
      let probeCache = try targetModel.newCache(parameters: nil)
      let probeTarget = try NativeDFlashMLXTarget(
        model: targetModel, cache: probeCache, layerIDs: draftConfig.targetLayerIDs)
      MLXRandom.seed(3355)
      let features = MLXRandom.normal([3, draftConfig.featureWidth])
      let reversedFeatures = concatenated([features[2..<3], features[1..<2], features[0..<1]], axis: 0)
      let draftOrdered = NativeDFlashDraftRuntime(weights: draftWeights, fusedKernels: false)
      try draftOrdered.commit(features)
      let hiddenOrdered = draftOrdered.blockHidden(anchor: 5, target: probeTarget).asType(.float32).asArray(Float.self)

      let draftReversed = NativeDFlashDraftRuntime(weights: draftWeights, fusedKernels: false)
      try draftReversed.commit(reversedFeatures)
      let hiddenReversed = draftReversed.blockHidden(anchor: 5, target: probeTarget).asType(.float32).asArray(Float.self)
      let ropeOrderDelta = Self.maxDifference(hiddenOrdered, hiddenReversed)
      #expect(ropeOrderDelta > 1e-2, "Drafter must retain RoPE (permutation delta was \(ropeOrderDelta))")

      var altRopeObj = tinyDraftObj
      altRopeObj["rope_parameters"] = ["rope_theta": 10_000, "rope_type": "default"]
      let altRopeConfig = try NativeDFlashDraftConfiguration.parse(
        try JSONSerialization.data(withJSONObject: altRopeObj), target: tinyTargetShape)
      let altRopeWeights = try NativeDFlashDraftWeights(
        arrays: NativeDFlashTests.randomWeights(altRopeConfig, seed: 3355, fanIn: true),
        configuration: altRopeConfig)
      let draftAltTheta = NativeDFlashDraftRuntime(weights: altRopeWeights, fusedKernels: false)
      try draftAltTheta.commit(features)
      let hiddenAltTheta = draftAltTheta.blockHidden(anchor: 5, target: probeTarget).asType(.float32).asArray(Float.self)
      let ropeThetaDelta = Self.maxDifference(hiddenOrdered, hiddenAltTheta)
      #expect(ropeThetaDelta > 1e-4, "Drafter must apply rope_theta=10_000_000 (theta delta was \(ropeThetaDelta))")

      // Verify exact layer-then-stream packing order for 4-stream taps.
      let tapA = MLXArray((0..<4).flatMap { s in Array(repeating: Float(10 + s), count: 64) }, [1, 1, 4, 64])
      let tapB = MLXArray((0..<4).flatMap { s in Array(repeating: Float(20 + s), count: 64) }, [1, 1, 4, 64])
      let packed = try NativeDFlashDraftRuntime.packTargetFeatures([tapA, tapB], streamsPerLayer: 4, tokenCount: 1)
      #expect(packed.shape == [1, 512])
      #expect(packed[0, 0].item(Float.self) == 10)
      #expect(packed[0, 64].item(Float.self) == 11)
      #expect(packed[0, 256].item(Float.self) == 20)
      #expect(packed[0, 511].item(Float.self) == 23)

      // End-to-end greedy decoding: plain RaonNativeModel vs 4-stream DFlash2 speculative decoding.
      let prompt = [5, 17, 99, 3, 64, 21, 7]
      let generateCount = 12
      let plainCache = try targetModel.newCache(parameters: nil)
      var plainLogits = targetModel(MLXArray(prompt.map(Int32.init), [1, prompt.count]), cache: plainCache)
      var expectedTokens: [Int] = []
      for _ in 0..<generateCount {
        let token = argMax(plainLogits[0, -1], axis: -1).item(Int.self)
        expectedTokens.append(token)
        if expectedTokens.count < generateCount {
          plainLogits = targetModel(MLXArray([Int32(token)], [1, 1]), cache: plainCache)
        }
      }
      eval(plainCache.flatMap { $0.state })

      let specCache = try targetModel.newCache(parameters: nil)
      let specTarget = try NativeDFlashMLXTarget(
        model: targetModel, cache: specCache, layerIDs: draftConfig.targetLayerIDs)
      #expect(specTarget.isHybridTarget)
      let specDrafter = NativeDFlashDraftRuntime(weights: draftWeights, fusedKernels: false)
      var iterator = try NativeDFlashIterator(
        prompt: prompt, target: specTarget, drafter: specDrafter,
        temperature: 0, seed: 3355, maxTokens: generateCount, prefillChunk: 4)
      var speculativeTokens: [Int] = []
      while let token = iterator.next() { speculativeTokens.append(token) }
      #expect(speculativeTokens == expectedTokens)
      let telemetry = try #require(iterator.speculativeDecodingTelemetry)
      #expect(telemetry.rejectedDraftTokenCount > 0)
      #expect(iterator.targetOffset == prompt.count + speculativeTokens.count - 1)
      // Hybrid targets omit capture on a final depth-0 round (remaining == 1), so draftContextLength
      // equals either targetOffset or targetOffset - 1.
      #expect(iterator.draftContextLength == iterator.targetOffset || iterator.draftContextLength == iterator.targetOffset - 1)
      // Rolled-back RDA MambaCache + MLA KVCacheSimple state matches plain decoding!
      for (index, (rolled, plain)) in zip(specCache, plainCache).enumerated() {
        #expect(rolled.offset == plain.offset, "layer \(index) offset mismatch")
        for (slot, (a, b)) in zip(rolled.state, plain.state).enumerated() {
          let err = abs(a.asType(.float32) - b.asType(.float32)).max().item(Float.self)
          #expect(err < 1e-4, "layer \(index) slot \(slot) cache drift \(err)")
        }
      }
    }
  }

  @Test func registersBothRaonModelTypesConventionsAndRequestParsing() async throws {
    await NativePopularModelFamiliesRegistration.registerAll()
    for modelType in ["raon1_nano", "raon1_mini"] {
      #expect(await LLMTypeRegistry.shared.contains(modelType))
      #expect(NativeModelFamilies.registered(modelType))
      #expect(NativeModelFamilies.language.contains(modelType))
      #expect(ChatConventionsRegistry.shared.toolCallFormat(modelId: "KRAFTON/\(modelType)", modelType: modelType) == .qwen35)
      #expect(ChatConventionsRegistry.shared.reasoningConfig(modelId: "KRAFTON/\(modelType)", modelType: modelType) == .thinkTagsWithEnableThinking)
      var resolved = ResolvedModelConfiguration(directory: URL(fileURLWithPath: "/tmp/\(modelType)"))
      let patch = ArchitectureModelPatches.apply(
        to: &resolved, modelType: modelType, singleTokens: ["<|im_end|>", "<|endoftext|>"])
      #expect(patch?.endTokens == ["<|endoftext|>", "<|im_end|>"])
    }

    // Verify LocalAPIRequest preserves all 6 Raon effort levels in `rawReasoningEffort` while
    // retaining legacy `reasoningEffort` compatibility (`xhigh`/`max` -> `high`).
    func parse(_ effort: String) throws -> LocalInferenceRequest {
      let body: [String: Any] = [
        "messages": [["role": "user", "content": "hi"]],
        "reasoning_effort": effort,
      ]
      return try LocalAPIRequest(
        body: try JSONSerialization.data(withJSONObject: body), anthropic: false).inference
    }
    #expect(try parse("none").rawReasoningEffort == "none")
    #expect(try parse("none").thinking == false)
    #expect(try parse("low").rawReasoningEffort == "low")
    #expect(try parse("medium").rawReasoningEffort == "medium")
    #expect(try parse("high").rawReasoningEffort == "high")
    #expect(try parse("xhigh").rawReasoningEffort == "xhigh")
    #expect(try parse("xhigh").reasoningEffort == "high")
    #expect(try parse("max").rawReasoningEffort == "max")
    #expect(try parse("max").reasoningEffort == "high")
    #expect(try parse("max").thinking == true)

    let nano = try RaonNativeConfiguration.decode(from: try Self.fixture("nano").config)
    #expect(nano.rdaLayers == [0, 1, 2])
    #expect(!nano.isRDALayer(3))
    #expect(nano.perLayerEmbeddingDim == 16)
    #expect(try nano.steeringCoefficient(effort: "high") == 0)
    #expect(throws: CoreFailure.self) {
      try RaonNativeConfiguration.decode(from: Data(#"{"model_type":"raon2"}"#.utf8))
    }
  }

  /// Header-only (zero weight bytes loaded into RAM!) schema verification against local pinned
  /// checkpoints under `ORVLET_LOCAL_MODELS_DIR` (`KRAFTON--Raon-1-{mini,nano}`).
  @Test func realPinnedCheckpointsConfigAndSafetensorsHeadersMatchSchemaOnCPU() async throws {
    guard let modelsDir = ProcessInfo.processInfo.environment["ORVLET_LOCAL_MODELS_DIR"],
      !modelsDir.isEmpty
    else {
      return
    }
    let root = URL(fileURLWithPath: modelsDir, isDirectory: true)
    let miniDir = root.appendingPathComponent("KRAFTON--Raon-1-mini", isDirectory: true)
    let nanoDir = root.appendingPathComponent("KRAFTON--Raon-1-nano", isDirectory: true)
    let fm = FileManager.default

    func readSafetensorsHeaders(in directory: URL) throws -> [String: (dtype: String, shape: [Int])] {
      let indexData = try Data(contentsOf: directory.appendingPathComponent("model.safetensors.index.json"))
      let indexObj = try #require(try JSONSerialization.jsonObject(with: indexData) as? [String: Any])
      let weightMap = try #require(indexObj["weight_map"] as? [String: String])
      let shards = Set(weightMap.values).sorted()
      var headers: [String: (dtype: String, shape: [Int])] = [:]
      for shard in shards {
        let handle = try FileHandle(forReadingFrom: directory.appendingPathComponent(shard))
        defer { try? handle.close() }
        let lenData = try #require(try handle.read(upToCount: 8))
        let headerLen = lenData.withUnsafeBytes { $0.load(as: UInt64.self).littleEndian }
        let headerData = try #require(try handle.read(upToCount: Int(headerLen)))
        let headerObj = try #require(try JSONSerialization.jsonObject(with: headerData) as? [String: Any])
        for (key, rawInfo) in headerObj where key != "__metadata__" {
          guard let info = rawInfo as? [String: Any],
            let dtype = info["dtype"] as? String,
            let shape = info["shape"] as? [Int]
          else { continue }
          headers[key] = (dtype, shape)
        }
      }
      return headers
    }

    if fm.fileExists(atPath: miniDir.appendingPathComponent("config.json").path) {
      let data = try Data(contentsOf: miniDir.appendingPathComponent("config.json"))
      let obj = try #require(try JSONSerialization.jsonObject(with: data) as? [String: Any])

      // 1. Both Raon1MiniConfiguration and RaonNativeConfiguration decode the real checkpoint config.
      let contract = try Raon1MiniConfiguration.load(data)
      #expect(contract.compressedKVBytesPerToken == 8_064)
      #expect(contract.fixedRecurrentBytes == 48_844_800)
      #expect(try contract.steering.coefficient(for: "none") == 0.1)
      #expect(try contract.steering.coefficient(for: "max") == 0.0)

      let nativeConfig = try RaonNativeConfiguration.decode(from: data)
      #expect(nativeConfig.layers == 25)
      #expect(nativeConfig.rdaLayers.count == 18)
      #expect(nativeConfig.mlaLayerCount == 7)
      #expect(nativeConfig.mxfp8Experts)
      #expect(try nativeConfig.steeringCoefficient(effort: "none") == 0.1)
      #expect(try nativeConfig.steeringCoefficient(effort: "low") == 0.3)
      #expect(try nativeConfig.steeringCoefficient(effort: "medium") == 0.1)
      #expect(try nativeConfig.steeringCoefficient(effort: "high") == 0.05)
      #expect(try nativeConfig.steeringCoefficient(effort: "xhigh") == 0.02)
      #expect(try nativeConfig.steeringCoefficient(effort: "max") == 0.0)

      // 2. ModelFit KVCacheGeometry & Readiness & DFlash TargetShape & Tool Support.
      let geometry = try KVCacheGeometry(config: obj)
      #expect(geometry.fullAttentionLayers == 7)
      #expect(geometry.stateLayers == 18)
      #expect(geometry.kvBytesPerToken == 8_064)
      #expect(geometry.stateBytesPerLayer == 2_713_600)
      #expect(geometry.cost(.float16).fixedBytes == 48_844_800)
      #expect(geometry.refusesQuantizedKV == true)
      let readiness = await NativeModelReadiness.assess(data, hasProcessor: false)
      #expect(readiness.loader == .language, "Expected direct packed MXFP8 readiness, got: \(readiness.reason)")
      let shape = try NativeDFlashDraftPackage.targetShape(miniDir)
      #expect(shape == NativeDFlashTargetShape(hiddenSize: 2560, layers: 25, vocabularySize: 259_840, streamsPerLayer: 4))
      #expect(NativeModelLoadConfiguration.supportsTools(directory: miniDir, label: "KRAFTON/Raon-1-mini", family: "raon1_mini"))

      // 3. Header-only verification of all 19,439 tensors across all 7 shards!
      let headers = try readSafetensorsHeaders(in: miniDir)
      #expect(headers.count == 19_439)
      #expect(headers["model.embed_tokens.weight"]?.shape == [259_840, 2560])
      #expect(headers["lm_head.weight"]?.shape == [259_840, 2560])
      #expect(headers["model.norm.weight"]?.shape == [2560])
      for layer in [12, 14, 16, 18, 20] {
        let info = try #require(headers["model.layers.\(layer).moe.reasoning_effort_steering"])
        #expect(info.dtype == "F32" && info.shape == [2560])
      }
      // Verify every tensor key maps cleanly to expected shapes (no unexpected or missing tensors).
      var expertGroups: Set<String> = []
      var nonExpertKeys: Set<String> = []
      for (key, info) in headers {
        if let range = key.range(of: ".moe.experts.") {
          let prefix = String(key[..<range.lowerBound])
          let rest = key[range.upperBound...].split(separator: ".", maxSplits: 1)
          #expect(rest.count == 2)
          let suffix = String(rest[1])
          if suffix.hasSuffix(".weight") { #expect(info.dtype == "F8_E4M3") }
          if suffix.hasSuffix(".weight_scale_inv") { #expect(info.dtype == "U8") }
          expertGroups.insert("\(prefix).moe.switch_mlp.\(suffix.replacingOccurrences(of: ".weight_scale_inv", with: ".scales"))")
        } else {
          nonExpertKeys.insert(key)
        }
      }
      // 24 MoE layers × 3 projections × 2 tensors (weight + scales) = 144 stacked banks.
      #expect(expertGroups.count == 24 * 3 * 2)
      #expect(nonExpertKeys.contains("model.layers.0.mlp.gate_proj.weight"))
      #expect(nonExpertKeys.contains("model.layers.3.self_attn.g_proj.weight"))
      #expect(nonExpertKeys.contains("model.layers.0.self_attn.rda_w_proj.weight"))
    }

    if fm.fileExists(atPath: nanoDir.appendingPathComponent("config.json").path) {
      let data = try Data(contentsOf: nanoDir.appendingPathComponent("config.json"))
      let obj = try #require(try JSONSerialization.jsonObject(with: data) as? [String: Any])
      let nativeConfig = try RaonNativeConfiguration.decode(from: data)
      #expect(nativeConfig.layers == 24)
      #expect(nativeConfig.rdaLayers.count == 18)
      #expect(nativeConfig.mlaLayerCount == 6)
      #expect(nativeConfig.perLayerEmbeddingDim == 256)
      #expect(nativeConfig.tieWordEmbeddings)
      #expect(!nativeConfig.mxfp8Experts)

      let geometry = try KVCacheGeometry(config: obj)
      #expect(geometry.fullAttentionLayers == 6)
      #expect(geometry.stateLayers == 18)
      #expect(geometry.kvBytesPerToken == 6_912)
      #expect(geometry.stateBytesPerLayer == 1_085_440)
      #expect(geometry.cost(.float16).fixedBytes == 19_537_920)
      #expect(geometry.refusesQuantizedKV == true)
      let readiness = await NativeModelReadiness.assess(data, hasProcessor: false)
      #expect(readiness.loader == .language, "Expected Raon-1 Nano readiness, got: \(readiness.reason)")
      #expect(NativeModelLoadConfiguration.supportsTools(directory: nanoDir, label: "KRAFTON/Raon-1-nano", family: "raon1_nano"))

      let headers = try readSafetensorsHeaders(in: nanoDir)
      #expect(headers["model.embed_tokens.weight"]?.shape == [259_840, 1536])
      #expect(headers["model.per_layer_inputs.table"]?.shape == [259_840, 6144])
      #expect(headers["model.per_layer_inputs.embedding_projection"]?.shape == [6144, 1536])
      #expect(headers["model.per_layer_inputs.projection_norm.weight"]?.shape == [256])
      #expect(headers["model.layers.0.per_layer_input_gate.gate"]?.shape == [256, 1536])
      #expect(headers["model.layers.3.self_attn.kv_a_proj_with_mqa.weight"]?.shape == [576, 1536])
      #expect(headers["model.layers.0.self_attn.rda_w_proj.weight"]?.shape == [16, 1536])
    }
  }

  /// Opt-in real checkpoint GPU qualification run: greedy token identity against the reference
  /// modeling code's own greedy tokens (`Tests/scripts/raon1_real_greedy.py`).
  @Test func realCheckpointGreedyTokensMatchReference() async throws {
    let environment = ProcessInfo.processInfo.environment
    guard let folder = environment["ORVLET_ENGINE_TEST_RAON1_FOLDER"],
      let referencePath = environment["ORVLET_ENGINE_TEST_RAON1_REFERENCE"]
    else { return }
    let reference = try #require(
      try JSONSerialization.jsonObject(with: Data(contentsOf: URL(fileURLWithPath: referencePath))) as? [String: Any])
    let prompt = try #require(reference["prompt_ids"] as? [Int])
    let expected = try #require(reference["greedy_ids"] as? [Int])
    let effort = reference["effort"] as? String
    let thinking = (reference["enable_thinking"] as? Bool) ?? true
    await NativePopularModelFamiliesRegistration.registerAll()
    let started = Date()
    let container = try await LLMModelFactory.shared.loadContainer(
      from: URL(fileURLWithPath: folder), using: NativeMLXTokenizerLoader())
    let loadSeconds = Date().timeIntervalSince(started)
    let decodeStarted = Date()
    let (tokens, text) = try await container.perform { context in
      let alpha: Float? = {
        guard let raon = context.model as? RaonNativeModel, !raon.configuration.steeringLayers.isEmpty else {
          return nil
        }
        return try? raon.configuration.steeringCoefficient(effort: thinking ? effort : "none")
      }()
      return try RaonSteeringSelection.$alpha.withValue(alpha) {
        let parameters = GenerateParameters(maxTokens: expected.count, temperature: 0)
        var iterator = try TokenIterator(
          input: LMInput(tokens: MLXArray(prompt.map(Int32.init))), model: context.model,
          cache: try context.model.newCache(parameters: parameters), parameters: parameters)
        var tokens: [Int] = []
        while let token = iterator.next() { tokens.append(token) }
        return (tokens, context.tokenizer.decode(tokenIds: tokens))
      }
    }
    let decodeSeconds = Date().timeIntervalSince(decodeStarted)
    let matching = zip(tokens, expected).prefix { $0 == $1 }.count
    if let out = environment["ORVLET_ENGINE_TEST_RAON1_OUT"] {
      let receipt: [String: Any] = [
        "folder": URL(fileURLWithPath: folder).lastPathComponent,
        "reference": URL(fileURLWithPath: referencePath).lastPathComponent,
        "promptTokens": prompt.count, "expected": expected, "native": tokens,
        "matchingPrefix": matching, "identical": tokens == expected, "nativeText": text,
        "referenceText": reference["greedy_text"] as? String ?? "",
        "loadSeconds": loadSeconds, "decodeSeconds": decodeSeconds,
        "device": Device.defaultDevice().description,
        "peakMemoryBytes": MLX.Memory.peakMemory, "activeMemoryBytes": MLX.Memory.activeMemory,
      ]
      try JSONSerialization.data(withJSONObject: receipt, options: [.prettyPrinted, .sortedKeys])
        .write(to: URL(fileURLWithPath: out))
    }
    #expect(tokens == expected, "native \(tokens) vs reference \(expected) (matching prefix \(matching))")
    #expect(!text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
  }
}
