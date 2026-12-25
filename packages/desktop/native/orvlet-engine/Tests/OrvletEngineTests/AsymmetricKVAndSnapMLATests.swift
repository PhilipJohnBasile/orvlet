// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Unit tests for General Asymmetric KV-Cache Quantization and RoPE-Aware MLA KV (SnapMLA)
// (specs/asymmetric-kv-and-snapmla.md).

import CLabGGUF
import Foundation
import MLX
import MLXLLM
import MLXNN
import MLXLMCommon
import Testing
@testable import OrvletEngine

@Suite(.serialized) struct AsymmetricKVTests {
  init() { MetalLibraryAnchor.register }

  @Test func ggufValueModeMatchesBackendCapabilities() {
    for bits in [4, 8, 16] { #expect(lab_gguf_supports_kv_value_mode(Int32(bits), false)) }
    #expect(!lab_gguf_supports_kv_value_mode(3, false))
    for bits in [3, 4] { #expect(!lab_gguf_supports_kv_value_mode(Int32(bits), true)) }
  }

  @Test(.enabled(if: ProcessInfo.processInfo.environment["ORVLET_ENGINE_TEST_ROW3270_GGUF"] != nil))
  func ggufAllocatedBytesSurviveRequestTeardownAndModeIsCheckedAtLoad() async throws {
    let folder = try #require(ProcessInfo.processInfo.environment["ORVLET_ENGINE_TEST_ROW3270_GGUF"])
    let home = FileManager.default.temporaryDirectory.appendingPathComponent("row3270-\(UUID().uuidString)")
    try FileManager.default.createDirectory(at: home, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: home) }
    var options = EngineOptions()
    options.home = home.path
    options.stateDirectory = home.path
    options.libraryFolders = [.init(id: "gguf", path: folder)]
    options.promptReuse = false
    let host = EngineModelHost(governor: EngineGovernor(observeSystem: false), options: options)
    let model = try #require(await host.models().first { $0.format == "gguf" && $0.kind == "chat" }?.id)
    var profile = NativeLoadProfile(context: .tokens(1024))
    profile.kvKeyBits = 8
    profile.kvValueBits = 4
    profile.kvValueMode = .turboQuant
    do {
      _ = try await host.load(model, profile: profile)
      Issue.record("GGUF accepted a value format absent from the pinned backend")
    } catch let failure as CoreFailure {
      #expect(failure.code == "unavailable_capability")
    }
    profile.kvValueMode = .affine
    _ = try await host.load(model, profile: profile)
    _ = try await host.complete(model: model, messages: [.init(role: .user, content: "Count from one.")],
      maxTokens: 3, temperature: 0)
    let status = await host.status()
    let peak = try #require(status.model?.kvPeakResidentBytes)
    #expect(peak > 0)
    #expect(status.memory.kvCacheBytes == 0)
    print("row3270 GGUF sequence memory: peak \(peak) bytes, resident \(status.model?.kvResidentBytes ?? -1) bytes")
    _ = try await host.unload()
  }

  private func params(_ json: String) throws -> EngineControl.Params {
    try JSONDecoder().decode(EngineControl.Params.self, from: Data(json.utf8))
  }

  private func gqaGeometry(layers: Int = 32, attentionHeads: Int = 32, kvHeads: Int = 8, headDim: Int = 128) -> KVCacheGeometry {
    KVCacheGeometry(
      layers: layers, fullAttentionLayers: layers, attentionHeads: attentionHeads,
      kvHeads: kvHeads, headDim: headDim, hiddenSize: attentionHeads * headDim, trainedContextTokens: 131_072)
  }

  @Test func residentAllocationTracksCacheLifetimeAndGrowth() {
    let meter = AsymmetricKVAllocation()
    do {
      let cache = NativeAsymmetricKVCache(precision: .q8kTurbo4v, allocationCounter: meter)
      let data = MLXArray.ones([1, 2, 257, 64], dtype: .float16)
      for _ in 0..<3 { cache.append(keys: data, values: data) }
      #expect(meter.snapshot.resident == cache.allocatedBytes)
      #expect(meter.snapshot.resident > cache.liveBytes)
      cache.state = []
      #expect(meter.snapshot.resident == 0)
    }
    #expect(meter.snapshot.peak > 0)
  }

  @Test func exactAsymmetricKVBytesPerTokenSavesAtLeast45PercentVsFP16() {
    let geometry = gqaGeometry(layers: 32, attentionHeads: 32, kvHeads: 8, headDim: 128)
    let fp16 = geometry.kvBytesPerToken(.fp16)
    #expect(fp16 == geometry.kvBytesPerToken, "FP16 asymmetric pricing matches legacy kvBytesPerToken")
    // 32 layers * 8 kvHeads * 128 dim * 2 bytes * 2 (K+V) = 131_072 B/tok
    #expect(fp16 == 131_072)

    let q8Tq4 = geometry.kvBytesPerToken(.q8kTurbo4v)
    let q8Tq3 = geometry.kvBytesPerToken(.q8kTurbo3v)
    let q8Aff4 = geometry.kvBytesPerToken(.q8kAffine4v)
    let fp16Tq4 = geometry.kvBytesPerToken(.fp16kTurbo4v)

    // Per head (d=128, g=64): K Q8 = 128 + 2*4 = 136 B; V TQ4 = 64 + 2 = 66 B => 202 B/head
    #expect(q8Tq4 == 32 * 8 * 202)
    // Per head (d=128, g=64): K Q8 = 136 B; V TQ3 = 48 + 2 = 50 B => 186 B/head
    #expect(q8Tq3 == 32 * 8 * 186)
    // Per head (d=128, g=64): K Q8 = 136 B; V affine4 = 64 + 8 = 72 B => 208 B/head
    #expect(q8Aff4 == 32 * 8 * 208)

    let savingsQ8Tq4 = 1.0 - Double(q8Tq4) / Double(fp16)
    let savingsQ8Tq3 = 1.0 - Double(q8Tq3) / Double(fp16)
    let savingsQ8Aff4 = 1.0 - Double(q8Aff4) / Double(fp16)

    #expect(savingsQ8Tq4 >= 0.45, "Q8 K + TQ4 V must cut KV memory by >= 45% (got \(savingsQ8Tq4 * 100)%)")
    #expect(savingsQ8Tq3 >= 0.45, "Q8 K + TQ3 V must cut KV memory by >= 45% (got \(savingsQ8Tq3 * 100)%)")
    #expect(savingsQ8Aff4 >= 0.45, "Q8 K + affine 4-bit V must cut KV memory by >= 45% (got \(savingsQ8Aff4 * 100)%)")
    #expect(q8Tq3 < q8Tq4 && q8Tq4 < q8Aff4 && q8Aff4 < fp16Tq4 && fp16Tq4 < fp16)

    let profile = NativeLoadProfile(kvGroupSize: 64, kvKeyBits: 8, kvValueBits: 4, kvValueMode: .turboQuant)
    #expect(geometry.kvBytesPerToken(profile: profile) == q8Tq4)
    #expect(geometry.cost(profile: profile).bytesPerToken < geometry.cost(.float16).bytesPerToken)
  }

  @Test func precisionValidationAndBackwardCompatibleLoadProfileDecoding() throws {
    #expect(AsymmetricKVPrecision.q8kTurbo4v.isValid)
    #expect(AsymmetricKVPrecision.q8kTurbo3v.isValid)
    #expect(AsymmetricKVPrecision.q8kAffine4v.isValid)
    #expect(AsymmetricKVPrecision.fp16kTurbo4v.isValid)

    // Invalid combinations are cleanly rejected.
    #expect(AsymmetricKVPrecision(keyBits: 3, valueBits: 4, valueQuantMode: .turboQuant).problem != nil)
    #expect(AsymmetricKVPrecision(keyBits: 8, valueBits: 2, valueQuantMode: .turboQuant).problem != nil)
    #expect(AsymmetricKVPrecision(keyBits: 8, valueBits: 3, valueQuantMode: .affine).problem != nil)
    #expect(AsymmetricKVPrecision(keyBits: 8, valueBits: 8, valueQuantMode: .turboQuant).problem != nil)
    #expect(AsymmetricKVPrecision(keyBits: 8, valueBits: 4, valueQuantMode: .affine, groupSize: 16).problem != nil)

    // Legacy JSON without new fields decodes identically.
    let legacy = try JSONDecoder().decode(NativeLoadProfile.self, from: Data(#"{"kvPrecision":"int8","kvGroupSize":32}"#.utf8))
    #expect(legacy.kvPrecision == .int8 && legacy.kvGroupSize == 32)
    #expect(legacy.kvKeyBits == nil && legacy.kvValueBits == nil && legacy.kvValueMode == nil)
    #expect(legacy.explicitAsymmetricKVPrecision == nil)
    #expect(legacy.effectiveAsymmetricKVPrecision == AsymmetricKVPrecision(keyBits: 8, valueBits: 8, valueQuantMode: .affine, groupSize: 32))

    // EngineControl validates explicit asymmetric KV and refuses conflict with kvCacheMode.
    let parsed = try EngineControl.loadProfile(params(#"{"kvKeyBits":8,"kvValueBits":3,"kvValueMode":"turbo-quant","kvGroupSize":64}"#))
    #expect(parsed.explicitAsymmetricKVPrecision == .q8kTurbo3v)
    #expect(throws: CoreFailure.self) {
      try EngineControl.loadProfile(params(#"{"kvKeyBits":8,"kvValueBits":4,"kvCacheMode":"turbo-quant-balanced"}"#))
    }
    #expect(throws: CoreFailure.self) {
      try EngineControl.loadProfile(params(#"{"kvKeyBits":8,"kvValueBits":3,"kvValueMode":"affine"}"#))
    }
    #expect(throws: CoreFailure.self) {
      try EngineControl.loadProfile(params(#"{"kvKeyBits":8,"kvValueBits":4,"kvValueMode":"invalid"}"#))
    }
  }

  @Test func asymmetricCacheSupportsAllCombinationsGrowthTrimCopyAndStoredForm() throws {
    let combinations: [AsymmetricKVPrecision] = [
      AsymmetricKVPrecision(keyBits: 16, valueBits: 16, valueQuantMode: .affine, groupSize: 64),
      AsymmetricKVPrecision(keyBits: 16, valueBits: 8, valueQuantMode: .affine, groupSize: 64),
      AsymmetricKVPrecision(keyBits: 16, valueBits: 4, valueQuantMode: .affine, groupSize: 64),
      AsymmetricKVPrecision(keyBits: 16, valueBits: 4, valueQuantMode: .turboQuant, groupSize: 64),
      AsymmetricKVPrecision(keyBits: 16, valueBits: 3, valueQuantMode: .turboQuant, groupSize: 64),
      AsymmetricKVPrecision(keyBits: 8, valueBits: 8, valueQuantMode: .affine, groupSize: 64),
      AsymmetricKVPrecision(keyBits: 8, valueBits: 4, valueQuantMode: .affine, groupSize: 64),
      AsymmetricKVPrecision(keyBits: 8, valueBits: 4, valueQuantMode: .turboQuant, groupSize: 64),
      AsymmetricKVPrecision(keyBits: 8, valueBits: 3, valueQuantMode: .turboQuant, groupSize: 64),
      AsymmetricKVPrecision(keyBits: 4, valueBits: 4, valueQuantMode: .affine, groupSize: 64),
      AsymmetricKVPrecision(keyBits: 4, valueBits: 3, valueQuantMode: .turboQuant, groupSize: 64),
    ]

    MLXRandom.seed(42)
    let k1 = MLXRandom.normal([1, 2, 16, 128]).asType(.float16)
    let v1 = MLXRandom.normal([1, 2, 16, 128]).asType(.float16)
    eval(k1, v1)

    for combo in combinations {
      let cache = NativeAsymmetricKVCache(precision: combo)
      let (outK, outV) = cache.update(keys: k1, values: v1)
      let stored = cache.storedForm(keys: k1, values: v1)
      eval(outK, outV, stored.keys, stored.values)

      #expect(cache.offset == 16)
      #expect(outK.shape == [1, 2, 16, 128])
      #expect(outV.shape == [1, 2, 16, 128])
      // `storedForm` parity helper matches committed cache output exactly.
      let kDiff = max(abs(outK.asType(.float32) - stored.keys.asType(.float32))).item(Float.self)
      let vDiff = max(abs(outV.asType(.float32) - stored.values.asType(.float32))).item(Float.self)
      #expect(kDiff < 1e-5, "\(combo.label): storedForm key mismatch \(kDiff)")
      #expect(vDiff < 1e-5, "\(combo.label): storedForm value mismatch \(vDiff)")

      // Exact live byte accounting matches bytesPerToken * offset.
      let expectedLive = 16 * cache.bytesPerToken(kvHeads: 2, headDim: 128, elementBytes: 2)
      #expect(cache.liveBytes == expectedLive, "\(combo.label): liveBytes \(cache.liveBytes) != expected \(expectedLive)")

      // Trim, copy, and state/metaState serialization round-trip.
      let cloned = try #require(cache.copy() as? NativeAsymmetricKVCache)
      #expect(cloned.offset == 16)
      #expect(cache.trim(6) == 6)
      #expect(cache.offset == 10)
      #expect(cloned.offset == 16, "copy must remain independent after trimming original")

      let restored = NativeAsymmetricKVCache(precision: combo)
      restored.state = cloned.state
      restored.metaState = cloned.metaState
      #expect(restored.offset == 16)
      let restoredHist = restored.dequantizedHistory(dtype: .float16)
      eval(restoredHist.keys, restoredHist.values)
      let rkDiff = max(abs(restoredHist.keys.asType(.float32) - outK.asType(.float32))).item(Float.self)
      let rvDiff = max(abs(restoredHist.values.asType(.float32) - outV.asType(.float32))).item(Float.self)
      #expect(rkDiff == 0 && rvDiff == 0, "\(combo.label): state round-trip mismatch")
    }

    // Geometric growth across multiple capacity doublings (> 256 and > 512 tokens).
    let growing = NativeAsymmetricKVCache(precision: .q8kTurbo4v)
    let chunkA = MLXRandom.normal([1, 2, 180, 128]).asType(.float16)
    let chunkB = MLXRandom.normal([1, 2, 200, 128]).asType(.float16)
    let chunkC = MLXRandom.normal([1, 2, 220, 128]).asType(.float16)
    _ = growing.update(keys: chunkA, values: chunkA)
    _ = growing.update(keys: chunkB, values: chunkB)
    let (allK, allV) = growing.update(keys: chunkC, values: chunkC)
    eval(allK, allV)
    #expect(growing.offset == 600)
    #expect(allK.shape == [1, 2, 600, 128] && allV.shape == [1, 2, 600, 128])
    #expect(growing.liveBytes == 600 * growing.bytesPerToken(kvHeads: 2, headDim: 128))
  }

  @Test func asymmetricQ8KeysPlus3Or4BitValuesStrictlyBeatsSymmetric4BitOnSinkAttention() {
    // Construct a synthetic transformer attention pattern with sharp attention sinks and channel
    // outliers in keys (the failure mode that degrades symmetric 4-bit KV caches on tool/needle turns).
    let heads = 4
    let seqLen = 64
    let headDim = 128
    MLXRandom.seed(1337)

    var kHost = [Float](repeating: 0, count: heads * seqLen * headDim)
    var vHost = [Float](repeating: 0, count: heads * seqLen * headDim)
    var qHost = [Float](repeating: 0, count: heads * headDim)

    var state: UInt64 = 0x1234_5678_9ABC_DEF0
    func nextUnit() -> Float {
      state = state &* 6364136223846793005 &+ 1442695040888963407
      let u = Float((state >> 40) & 0xFFFFFF) / Float(0x1000000)
      return (u * 2.0 - 1.0)
    }

    for h in 0 ..< heads {
      for d in 0 ..< headDim {
        qHost[h * headDim + d] = nextUnit() * (d < 4 ? 0.5 : 0.6)
      }
      for t in 0 ..< seqLen {
        for d in 0 ..< headDim {
          let idx = (h * seqLen + t) * headDim + d
          // Sink tokens (t == 0, 1) and outlier key channels (d == 0, 64) have 40x dynamic range,
          // causing 4-bit affine key quantization to collapse fine-grained non-outlier channels.
          let keyOutlier: Float = (d == 0 || d == 64) ? (t < 2 ? 32.0 : 24.0) : 0.35
          kHost[idx] = nextUnit() * keyOutlier
          // Attended values carry realistic transformer channel outliers (d == 17, 81) alongside
          // normal payload channels, testing both affine and TurboQuant value compression.
          let valScale: Float = (d == 17 || d == 81) ? 14.0 : (t == 37 ? 0.9 : 0.45)
          vHost[idx] = nextUnit() * valScale
        }
        // Moderate alignment on needle token t == 37 so attention splits between sink and needle
        // and subtle key-quantization error directly perturbs the softmax distribution.
        if t == 37 {
          for d in 1 ..< 64 {
            let idx = (h * seqLen + t) * headDim + d
            kHost[idx] = qHost[h * headDim + d] * 0.45
          }
        }
      }
    }

    let queries = MLXArray(qHost, [1, heads, 1, headDim]).asType(.float16)
    let keys = MLXArray(kHost, [1, heads, seqLen, headDim]).asType(.float16)
    let values = MLXArray(vHost, [1, heads, seqLen, headDim]).asType(.float16)
    let scale = Float(1.0 / sqrt(Double(headDim)))

    let refOut = MLXFast.scaledDotProductAttention(
      queries: queries, keys: keys, values: values, scale: scale, mask: .none
    ).asType(.float32)
    eval(refOut)

    func attentionMSE(_ precision: AsymmetricKVPrecision) -> Float {
      let cache = NativeAsymmetricKVCache(precision: precision)
      let (kHat, vHat) = cache.update(keys: keys, values: values)
      let out = MLXFast.scaledDotProductAttention(
        queries: queries, keys: kHat, values: vHat, scale: scale, mask: .none
      ).asType(.float32)
      let diff = out - refOut
      let mse = mean(diff * diff)
      eval(mse)
      return mse.item(Float.self)
    }

    let sym4 = attentionMSE(AsymmetricKVPrecision(keyBits: 4, valueBits: 4, valueQuantMode: .affine, groupSize: 64))
    let q8Aff4 = attentionMSE(.q8kAffine4v)
    let q8Tq4 = attentionMSE(.q8kTurbo4v)
    let q8Tq3 = attentionMSE(.q8kTurbo3v)

    #expect(q8Aff4 < sym4, "Q8 K + affine 4-bit V (\(q8Aff4)) must strictly beat symmetric 4-bit KV (\(sym4))")
    #expect(q8Tq4 < sym4, "Q8 K + TurboQuant 4-bit V (\(q8Tq4)) must strictly beat symmetric 4-bit KV (\(sym4))")
    #expect(q8Tq3 < sym4, "Q8 K + TurboQuant 3-bit V (\(q8Tq3)) must strictly beat symmetric 4-bit KV (\(sym4))")
    #expect(q8Tq4 < q8Aff4, "TurboQuant 4-bit V (\(q8Tq4)) should outperform affine 4-bit V (\(q8Aff4)) on outlier values")
  }
}

@Suite(.serialized) struct SnapMLATests {
  init() { MetalLibraryAnchor.register }

  @Test func glmExplicitLoadSelectsTheFusedCacheConsumer() async throws {
    let config: [String: Any] = [
      "model_type": "glm4_moe_lite", "vocab_size": 32, "hidden_size": 64, "intermediate_size": 64,
      "moe_intermediate_size": 64, "num_hidden_layers": 1, "num_attention_heads": 2, "num_key_value_heads": 2,
      "n_shared_experts": 1, "n_routed_experts": 4, "routed_scaling_factor": 1, "kv_lora_rank": 64,
      "qk_rope_head_dim": 32, "qk_nope_head_dim": 32, "v_head_dim": 32, "num_experts_per_tok": 2,
      "norm_topk_prob": true, "n_group": 1, "topk_group": 1, "first_k_dense_replace": 1,
      "max_position_embeddings": 4096, "rms_norm_eps": 0.00001, "rope_theta": 10000, "attention_bias": false,
    ]
    let data = try JSONSerialization.data(withJSONObject: config)
    let factory = NativeSnapMLAFactory.$requested.withValue(true) { NativeSnapMLAFactory.forLanguageModel(family: "glm4_moe_lite") }
    let model = try await factory.typeRegistry.createModel(configuration: data, modelType: "glm4_moe_lite")
    #expect(model is NativeGLM4MoELiteModel)
    var chatConfig = ModelConfiguration(directory: FileManager.default.temporaryDirectory)
    chatConfig.reasoningConfig = model.reasoningConfig
    let off = try NativeChatInput.thinkingContext(configuration: chatConfig, thinking: false)
    let on = try NativeChatInput.thinkingContext(configuration: chatConfig, thinking: true)
    #expect(off?["enable_thinking"] as? Bool == false)
    #expect(on?["enable_thinking"] as? Bool == true)
    #expect(NativeSnapMLAFactory.forLanguageModel(family: "glm4_moe_lite") === LLMModelFactory.shared)
    let layer = NativeSnapMLACache(kvLoraRank: 64, qkRopeHeadDim: 32, precision: .q8kAffine4v)
    let first = MLXArray([Int32(1), 2]).reshaped(1, 2)
    eval(model(first, cache: [layer]))
    let prefillBytes = layer.allocatedBytes
    eval(model(MLXArray([Int32(3)]).reshaped(1, 1), cache: [layer]))
    #expect(layer.offset == 3 && layer.allocatedBytes > prefillBytes)
  }

  @Test(arguments: [false, true]) func deepseekV3AbsorbedLogitsMatchProjectedAttention(quantized: Bool) throws {
    let config: [String: Any] = [
      "model_type": "deepseek_v3", "vocab_size": 128, "hidden_size": 128, "intermediate_size": 128,
      "moe_intermediate_size": 128, "num_hidden_layers": 2, "num_attention_heads": 2, "num_key_value_heads": 2,
      "routed_scaling_factor": 1, "kv_lora_rank": 64, "q_lora_rank": 64, "qk_rope_head_dim": 32,
      "qk_nope_head_dim": 64, "v_head_dim": 64, "norm_topk_prob": true, "moe_layer_freq": 1,
      "first_k_dense_replace": 2, "max_position_embeddings": 256, "rms_norm_eps": 0.00001,
      "rope_theta": 10000, "attention_bias": false,
    ]
    let geometry = try KVCacheGeometry(config: config)
    let data = try JSONSerialization.data(withJSONObject: config)
    let base = DeepseekV3Model(try JSONDecoder().decode(DeepseekV3Configuration.self, from: data))
    if quantized {
      MLXNN.quantize(model: base, groupSize: 64, bits: 4) { path, _ in path.hasSuffix("kv_b_proj") }
    }
    let model = try #require(NativeDeepseekV3SnapMLAModel(base, geometry: geometry))
    let dense = try base.newCache(parameters: nil)
    let latent = (0..<2).map { _ in NativeSnapMLACache(kvLoraRank: 64, qkRopeHeadDim: 32, precision: .fp16) }
    let adapter = LabAsymmetricKVModelAdapter(base: model, precision: .q8kTurbo4v,
      snapMLAGeometry: (kvLoraRank: 64, qkRopeHeadDim: 32))
    let lowBit = try #require(try adapter.newCache(parameters: nil) as? [NativeSnapMLACache])
    for ids in [[3, 7, 2, 1], [4], [9, 2]] {
      let tokens = MLXArray(ids.map(Int32.init)).reshaped(1, -1)
      let reference = base(tokens, cache: dense)
      let actual = model(tokens, cache: latent)
      #expect(abs(reference - actual).max().item(Float.self) < 0.002)
      let compressed = adapter(tokens, cache: lowBit)
      let relativeRMS = sqrt(square(compressed - reference).sum() / square(reference).sum()).item(Float.self)
      #expect(relativeRMS < 0.15)
    }
    #expect(latent.allSatisfy { $0.offset == 7 })
    #expect(lowBit.allSatisfy { $0.offset == 7 && $0.valueQuantMode == .turboQuant })
  }

  @Test(arguments: [AsymmetricKVPrecision.q8kAffine4v, .q8kTurbo4v, .q8kTurbo3v])
  func deepseekV4UsesSharedRotaryRowsAndPersistsPackedCompressor(precision: AsymmetricKVPrecision) throws {
    let config: [String: Any] = [
      "model_type": "deepseek_v4", "vocab_size": 64, "hidden_size": 64, "num_hidden_layers": 2,
      "num_attention_heads": 2, "num_key_value_heads": 1, "head_dim": 80, "qk_rope_head_dim": 16,
      "q_lora_rank": 16, "o_groups": 2, "o_lora_rank": 8, "n_routed_experts": 4,
      "n_shared_experts": 1, "num_experts_per_tok": 2, "moe_intermediate_size": 16, "num_hash_layers": 0,
      "hc_mult": 2, "hc_sinkhorn_iters": 2, "sliding_window": 8, "compress_ratios": [0, 4],
      "index_n_heads": 2, "index_head_dim": 16, "index_topk": 2, "max_position_embeddings": 128,
    ]
    let geometry = try KVCacheGeometry(config: config)
    #expect(geometry.supports(precision))
    let model = try NativeDeepseekV4Model(NativeDeepseekV4Contract(data: JSONSerialization.data(withJSONObject: config)))
    // Match the native architecture fixture: deterministic, bounded trained-parameter stand-ins.
    var weights: [String: MLXArray] = [:]
    for (index, item) in model.parameters().flattened().sorted(by: { $0.0 < $1.0 }).enumerated() {
      let (name, tensor) = item
      let values = (0..<tensor.size).map { Float(sin(Double(index * 7 + $0) * 0.13)) * 0.08 }
      weights[name] = MLXArray(values).reshaped(tensor.shape).asType(tensor.dtype)
    }
    try model.update(parameters: ModuleParameters.unflattened(weights), verify: .all)
    let counter = AsymmetricKVAllocation()
    let adapter = LabAsymmetricKVModelAdapter(base: model, precision: precision, allocationCounter: counter)
    let layers = try #require(try adapter.newCache(parameters: nil) as? [NativeDeepseekV4Cache])
    let layer = layers[1]
    let snap = try #require(layer.snap)
    let exact = try model.newCache(parameters: nil)
    // Cross the rotating window, the indexer's top-k threshold and two incomplete compressor windows.
    for batch in [[3, 11, 7, 25, 8, 1, 6, 2, 9], [3, 1, 7], [8]] {
      let ids = MLXArray(batch.map(Int32.init)).reshaped(1, -1)
      let reference = model(ids, cache: exact)
      let actual = adapter(ids, cache: layers)
      let difference = abs(actual - reference).max().item(Float.self)
      #expect(difference < 0.02)
    }
    #expect(layers.map(\.offset) == [13, 13])
    #expect(layer.local.state[0].dtype == .uint8)
    #expect(layer.local.state[1].dim(-1) == 16)
    #expect(layer.state[layer.state.count - 6].shape == [1, 3, snap.bytesPerToken])
    #expect(counter.snapshot.resident == layers.flatMap { $0.innerState() }.reduce(0) { $0 + $1.nbytes })

    let layout = try NativeCachePersistenceCodec.layout(layers)
    let encoded = try NativeCachePersistenceCodec.encode(layers, compression: .affine8)
    let restored = try NativeCachePersistenceCodec.decode(encoded.carriers, metadata: encoded.metadata,
      compression: .affine8, expectedLayout: layout)
    let next = MLXArray([Int32(4)]).reshaped(1, 1)
    #expect(abs(adapter(next, cache: layers) - adapter(next, cache: restored)).max().item(Float.self) == 0)
    let activeBytes = (layers.map { $0 as KVCache } + restored).flatMap { $0.innerState() }.reduce(0) { $0 + $1.nbytes }
    #expect(counter.snapshot.resident == activeBytes)

    // The indexer receives its original sequence. SnapMLA preserves the rotary value coordinates bit-for-bit.
    let rows = MLXRandom.normal([1, 4, 80], key: MLXRandom.key(27)).asType(.bfloat16)
    let packed = snap.packV4Row(rows)
    let back = snap.unpackV4Row(packed.latent, rope: packed.rope, dtype: .bfloat16)
    let oracle = NativeSnapMLACache(kvLoraRank: 64, qkRopeHeadDim: 16, precision: precision, ropeDType: .bfloat16)
    let stored = oracle.storedForm(compressedKV: rows[.ellipsis, ..<64], ropeKey: rows[.ellipsis, 64...])
    #expect(MLX.all(back[.ellipsis, ..<64] .== stored.compressedKV).item(Bool.self))
    #expect(MLX.all(back[.ellipsis, 64...] .== rows[.ellipsis, 64...]).item(Bool.self))
    #expect(mean(square(back.asType(.float32) - rows.asType(.float32))).item(Float.self) < 0.08)
  }

  @Test(arguments: [AsymmetricKVPrecision.q8kAffine4v, .q8kTurbo4v])
  func prefillQuantizesOnlyThePrefixUsedByAttention(precision: AsymmetricKVPrecision) {
    let cache = NativeSnapMLACache(kvLoraRank: 512, qkRopeHeadDim: 64, precision: precision)
    var prefixLatent: MLXArray?, prefixRope: MLXArray?
    for block in 0..<2 {
      let q = MLXRandom.normal([1, 2, 16, 576], key: MLXRandom.key(UInt64(block + 4))).asType(.float16)
      let k = MLXRandom.normal([1, 1, 16, 576], key: MLXRandom.key(UInt64(block + 10))).asType(.float16)
      let latent = k[.ellipsis, ..<512], rope = k[.ellipsis, 512...]
      let v = prefixLatent.map { concatenated([$0, latent], axis: -2) } ?? latent
      let r = prefixRope.map { concatenated([$0, rope], axis: -2) } ?? rope
      let expected = MLXFast.scaledDotProductAttention(queries: q, keys: concatenated([v, r], axis: -1),
        values: v, scale: 0.05, mask: .causal)
      let actual = cache.updateAndAttend(queries: q, keys: k, values: latent, scale: 0.05, mask: .causal)
      let error = abs(actual - expected).max().item(Float.self)
      #expect(error <= (block == 0 ? 0 : 0.007))
      let stored = cache.dequantizedLatentHistory(dtype: .float16)
      prefixLatent = stored.compressedKV
      prefixRope = stored.ropeKey
      #expect(abs(stored.compressedKV[.ellipsis, (-16)..., 0...] - latent).max().item(Float.self) > 0.01)
      if block == 0 {
        let legacy = MLXFast.scaledDotProductAttention(queries: q,
          keys: concatenated([stored.compressedKV, stored.ropeKey], axis: -1), values: stored.compressedKV,
          scale: 0.05, mask: .causal)
        #expect(abs(legacy - expected).max().item(Float.self) > 0.01)
      }
    }
  }

  @Test func longHistoryNeedleSurvivesSplitKAndTailMerge() {
    let count = 62_915, rank = 512, rope = 64
    let scale = Float(log(Double(count))) / Float(rank + rope)
    let counter = AsymmetricKVAllocation()
    for precision in [AsymmetricKVPrecision.q8kAffine4v, .q8kTurbo4v] {
      let cache = NativeSnapMLACache(kvLoraRank: rank, qkRopeHeadDim: rope,
        precision: precision, allocationCounter: counter)
      let needle = count - 259
      for start in stride(from: 0, to: count, by: 2048) {
        let length = min(2048, count - start)
        let latent = MLXArray.zeros([1, 1, length, rank], dtype: .float16)
        let phases = MLXArray.zeros([1, 1, length, rope], dtype: .float16)
        if (start..<(start + length)).contains(needle) {
          latent[0, 0, needle - start, 0...] = MLXArray.ones([rank], dtype: .float16)
          phases[0, 0, needle - start, 0...] = MLXArray.ones([rope], dtype: .float16)
        }
        cache.appendLatent(compressedKV: latent, ropeKey: phases)
        eval(cache.innerState())
      }
      let query = MLXArray.ones([1, 20, 1, rank + rope], dtype: .float16)
      let encoded = cache.state.map { $0[.ellipsis, needle..<(needle + 1), 0...] }
      let storedNeedle = NativeSnapMLACache(kvLoraRank: rank, qkRopeHeadDim: rope, precision: precision)
      storedNeedle.state = encoded
      var metadata = cache.metaState
      metadata[0] = "1"
      storedNeedle.metaState = metadata
      let stored = storedNeedle.dequantizedLatentHistory(dtype: .float32).compressedKV
      let output = cache.updateAndAttend(queries: query,
        keys: MLXArray.zeros([1, 1, 1, rope], dtype: .float16),
        values: MLXArray.zeros([1, 1, 1, rank], dtype: .float16), scale: scale, mask: .none)
      // One stored needle competes against exactly count zero logits including the new tail token.
      let odds = exp((stored.sum().item(Float.self) + Float(rope)) * scale) / Float(count)
      let expected = stored * (odds / (1 + odds))
      let error = abs(output.asType(.float32) - expected).max().item(Float.self)
      print("row3270 \(precision.label) needle mass \(odds / (1 + odds)), output mean \(output.asType(.float32).mean().item(Float.self)), max error \(error)")
      #expect(error < 0.01)
      #expect(cache.offset == count + 1)
      #expect(counter.snapshot.resident == cache.allocatedBytes)
      let bytesWithTail = cache.allocatedBytes
      cache.flushTail()
      #expect(cache.allocatedBytes == bytesWithTail)
    }
    #expect(counter.snapshot.resident == 0)
    #expect(counter.snapshot.peak > 0)
  }

  @Test func snapMLAPreservesRoPEWithZeroErrorAndQuantizesLatentCleanly() throws {
    let kvLoraRank = 512
    let qkRopeHeadDim = 64
    MLXRandom.seed(2026)

    for (precision, ropeDType, minCosine) in [
      (AsymmetricKVPrecision.q8kTurbo4v, DType.float16, Float(0.985)),
      (AsymmetricKVPrecision.q8kTurbo3v, DType.float16, Float(0.960)),
      (AsymmetricKVPrecision.q8kAffine4v, DType.bfloat16, Float(0.975)),
      (AsymmetricKVPrecision(keyBits: 8, valueBits: 8, valueQuantMode: .affine, groupSize: 64), DType.float16, Float(0.999)),
    ] {
      let cache = NativeSnapMLACache(
        kvLoraRank: kvLoraRank, qkRopeHeadDim: qkRopeHeadDim, precision: precision, ropeDType: ropeDType)
      let cKV = MLXRandom.normal([1, 1, 24, kvLoraRank]).asType(ropeDType)
      let kPE = MLXRandom.normal([1, 1, 24, qkRopeHeadDim]).asType(ropeDType)
      eval(cKV, kPE)

      let (hatLatent, hatRope) = cache.updateLatent(compressedKV: cKV, ropeKey: kPE)
      eval(hatLatent, hatRope)

      // RoPE slice MUST be bit-exact zero error!
      let ropeError = max(abs(hatRope.asType(.float32) - kPE.asType(.float32))).item(Float.self)
      #expect(ropeError == 0.0, "SnapMLA RoPE preservation must have 0.0 error for \(precision.label), got \(ropeError)")

      // Latent reconstruction quality check (cosine similarity).
      let a = cKV.asType(.float32).reshaped([-1, kvLoraRank])
      let b = hatLatent.asType(.float32).reshaped([-1, kvLoraRank])
      let cosine = mean(sum(a * b, axis: -1) / (sqrt(sum(a * a, axis: -1)) * sqrt(sum(b * b, axis: -1)) + 1e-8))
      eval(cosine)
      #expect(cosine.item(Float.self) >= minCosine, "\(precision.label) latent cosine \(cosine.item(Float.self)) < \(minCosine)")

      // Exact live byte accounting.
      let expectedLive = 24 * NativeSnapMLACache.bytesPerToken(
        kvLoraRank: kvLoraRank, qkRopeHeadDim: qkRopeHeadDim, precision: precision)
      #expect(cache.liveBytes == expectedLive, "SnapMLA liveBytes \(cache.liveBytes) != expected \(expectedLive)")
      #expect(cache.ropeBytesPerToken == qkRopeHeadDim * 2)

      // storedForm parity.
      let stored = cache.storedForm(compressedKV: cKV, ropeKey: kPE)
      eval(stored.compressedKV, stored.ropeKey)
      #expect(max(abs(stored.ropeKey.asType(.float32) - kPE.asType(.float32))).item(Float.self) == 0.0)
      #expect(max(abs(stored.compressedKV.asType(.float32) - hatLatent.asType(.float32))).item(Float.self) < 1e-5)
    }
  }

  @Test func snapMLASupportsConcatenatedKVCacheProtocolGrowthTrimCopyAndModelFitPricing() throws {
    // DeepSeek-V3-like MLA config.
    let config: [String: Any] = [
      "model_type": "deepseek_v3",
      "num_hidden_layers": 61,
      "num_attention_heads": 128,
      "num_key_value_heads": 128,
      "hidden_size": 7168,
      "kv_lora_rank": 512,
      "qk_nope_head_dim": 128,
      "qk_rope_head_dim": 64,
      "v_head_dim": 128,
      "max_position_embeddings": 163_840,
    ]
    let geometry = try KVCacheGeometry(config: config)
    #expect(geometry.latent?.kvLoraRank == 512)
    #expect(geometry.latent?.qkRopeHeadDim == 64)
    #expect(geometry.supports(.q8kTurbo4v))
    #expect(geometry.supports(.q8kTurbo3v))

    let fp16Absorbed = geometry.kvBytesPerToken(.fp16)
    let snapTQ4 = geometry.kvBytesPerToken(.q8kTurbo4v)
    let snapTQ3 = geometry.kvBytesPerToken(.q8kTurbo3v)
    #expect(fp16Absorbed == 61 * (512 + 64) * 2)
    #expect(snapTQ4 == 61 * UInt64(NativeSnapMLACache.bytesPerToken(kvLoraRank: 512, qkRopeHeadDim: 64, precision: .q8kTurbo4v)))
    #expect(snapTQ3 == 61 * UInt64(NativeSnapMLACache.bytesPerToken(kvLoraRank: 512, qkRopeHeadDim: 64, precision: .q8kTurbo3v)))
    #expect(1.0 - Double(snapTQ4) / Double(fp16Absorbed) >= 0.65)
    #expect(1.0 - Double(snapTQ3) / Double(fp16Absorbed) >= 0.70)

    // Concatenated KVCache protocol update across geometric growth boundary + trim + copy + state round-trip.
    let cache = NativeSnapMLACache(kvLoraRank: 512, qkRopeHeadDim: 64, precision: .q8kTurbo4v)
    MLXRandom.seed(7)
    let batch1 = MLXRandom.normal([1, 1, 200, 576]).asType(.float16)
    let batch2 = MLXRandom.normal([1, 1, 180, 576]).asType(.float16)
    eval(batch1, batch2)

    let (k1, _) = cache.update(keys: batch1, values: batch1)
    let (k2, v2) = cache.update(keys: batch2, values: batch2)
    eval(k1, k2, v2)
    #expect(cache.offset == 380)
    #expect(k2.shape == [1, 1, 380, 576] && v2.shape == [1, 1, 380, 576])

    // RoPE tail across both batches must remain bit-exact zero error after capacity growth.
    let expectedRope = concatenated([batch1[.ellipsis, 512 ..< 576], batch2[.ellipsis, 512 ..< 576]], axis: -2)
    let actualRope = k2[.ellipsis, 512 ..< 576]
    eval(expectedRope, actualRope)
    #expect(max(abs(actualRope.asType(.float32) - expectedRope.asType(.float32))).item(Float.self) == 0.0)

    let cloned = try #require(cache.copy() as? NativeSnapMLACache)
    #expect(cache.trim(100) == 100 && cache.offset == 280)
    #expect(cloned.offset == 380)

    let restored = NativeSnapMLACache(kvLoraRank: 512, qkRopeHeadDim: 64, precision: .q8kTurbo4v)
    restored.state = cloned.state
    restored.metaState = cloned.metaState
    #expect(restored.offset == 380)
    let (_, restoredRope) = restored.dequantizedLatentHistory(dtype: .float16)
    eval(restoredRope)
    #expect(max(abs(restoredRope.asType(.float32) - expectedRope.asType(.float32))).item(Float.self) == 0.0)
  }

  @Test func parallelContextFitRefusalSuggestsBothFewerStreamsAndShorterContext() throws {
    let singleCost = KVCacheCost(bytesPerToken: 262_144) // 256 KiB / token / stream
    let parallel = 8
    var totalCost = singleCost
    totalCost.bytesPerToken *= UInt64(parallel)
    let perStreamWorking: UInt64 = 512 << 20
    let totalWorking = perStreamWorking * UInt64(parallel)
    // 64 GiB available: 8 streams x 32,768 tokens = 64 GiB KV + 4 GiB working = 68 GiB -> does not fit,
    // while 4 streams x 32,768 tokens = 32 GiB + 2 GiB = 34 GiB fits!
    let available: UInt64 = 64 * 1024 * 1024 * 1024
    do {
      _ = try NativeContextFit.choose(
        requested: .tokens(32_768),
        trainedTokens: 131_072,
        cache: totalCost,
        workingBytes: totalWorking,
        availableBytes: available,
        parallel: parallel,
        perStreamCache: singleCost,
        perStreamWorkingBytes: perStreamWorking)
      Issue.record("Expected resource_pressure refusal for oversized parallel long context.")
    } catch let failure as CoreFailure {
      #expect(failure.code == "resource_pressure")
      #expect(failure.message.contains("8 parallel streams"))
      #expect(failure.message.contains("fewer streams"))
      #expect(failure.message.contains("shorter context"))
      #expect(failure.message.contains("up to 7 parallel streams at 32768 tokens"))
    }
  }

  @Test func fusedAsymmetricKVDecodeMatchesDequantizedSDPAAllModesAndSplitK() throws {
    let cases: [(precision: AsymmetricKVPrecision, headDim: Int, qHeads: Int, kvHeads: Int, seqLen: Int, dtype: DType)] = [
      (.q8kAffine4v, 128, 8, 2, 96, .float16),
      (.q8kAffine4v, 128, 8, 2, 1500, .bfloat16), // split-K path (>= 1024)
      (.q8kTurbo4v, 128, 8, 2, 96, .float16),
      (.q8kTurbo4v, 128, 16, 4, 1500, .bfloat16), // split-K rotated-space TQ4V
      (.q8kTurbo3v, 128, 8, 2, 96, .float16),
      (.q8kTurbo3v, 128, 8, 2, 1500, .float16), // split-K rotated-space TQ3V
      (AsymmetricKVPrecision(keyBits: 16, valueBits: 4, valueQuantMode: .affine, groupSize: 64), 64, 4, 2, 80, .float16),
      (AsymmetricKVPrecision(keyBits: 16, valueBits: 4, valueQuantMode: .turboQuant, groupSize: 64), 256, 4, 1, 80, .float16),
      (.q8kAffine4v, 256, 12, 2, 1500, .bfloat16), // Qwen3.8-27B geometry: D=256, repeats=6, split-K
      (.q8kTurbo4v, 256, 12, 2, 1500, .bfloat16), // Qwen3.8-27B geometry: D=256, repeats=6, TQ4V split-K
      (AsymmetricKVPrecision(keyBits: 4, valueBits: 4, valueQuantMode: .affine, groupSize: 64), 128, 8, 2, 96, .float16),
    ]

    for (idx, c) in cases.enumerated() {
      MLXRandom.seed(UInt64(900 + idx))
      let histK = MLXRandom.normal([1, c.kvHeads, c.seqLen - 1, c.headDim]).asType(c.dtype)
      let histV = MLXRandom.normal([1, c.kvHeads, c.seqLen - 1, c.headDim]).asType(c.dtype)
      let stepK = MLXRandom.normal([1, c.kvHeads, 1, c.headDim]).asType(c.dtype)
      let stepV = MLXRandom.normal([1, c.kvHeads, 1, c.headDim]).asType(c.dtype)
      let query = MLXRandom.normal([1, c.qHeads, 1, c.headDim]).asType(c.dtype)
      let scale = Float(1.0 / sqrt(Double(c.headDim)))
      eval(histK, histV, stepK, stepV, query)

      let fusedCache = NativeAsymmetricKVCache(precision: c.precision)
      let refCache = NativeAsymmetricKVCache(precision: c.precision)
      fusedCache.append(keys: histK, values: histV)
      refCache.append(keys: histK, values: histV)
      let (qHistK, qHistV) = refCache.dequantizedHistory(dtype: c.dtype)

      NativeAsymmetricKVCache.fusedDecodeEnabled = true
      let fusedOut = fusedCache.updateAndAttend(queries: query, keys: stepK, values: stepV, scale: scale, mask: .none)

      // Exact reference for fused decode with unquantized FP16/BF16 tail: quantized history + exact stepK/stepV.
      let exactTailK = concatenated([qHistK, stepK], axis: 2)
      let exactTailV = concatenated([qHistV, stepV], axis: 2)
      let exactTailRef = MLXFast.scaledDotProductAttention(
        queries: query, keys: exactTailK, values: exactTailV, scale: scale, mask: .none)

      // Also test zero-tail path (when history is empty or flushTail ran before single-step decode with windowSize).
      let zeroTailCache = NativeAsymmetricKVCache(precision: c.precision)
      zeroTailCache.append(keys: histK, values: histV)
      _ = zeroTailCache.makeMask(n: 1, windowSize: c.seqLen, returnArray: false)
      let fusedZeroTailOut = zeroTailCache.updateAndAttend(queries: query, keys: stepK, values: stepV, scale: scale, mask: .none)

      NativeAsymmetricKVCache.fusedDecodeEnabled = false
      let refQuantOut = refCache.updateAndAttend(queries: query, keys: stepK, values: stepV, scale: scale, mask: .none)
      NativeAsymmetricKVCache.fusedDecodeEnabled = true

      eval(fusedOut, exactTailRef, fusedZeroTailOut, refQuantOut)
      let tailDiff = max(abs(fusedOut.asType(.float32) - exactTailRef.asType(.float32))).item(Float.self)
      let zeroTailDiff = max(abs(fusedZeroTailOut.asType(.float32) - refQuantOut.asType(.float32))).item(Float.self)
      let tol: Float = c.dtype == .bfloat16 ? 2.5e-2 : 5e-3
      #expect(
        tailDiff < tol,
        "Fused asymmetric decode (with FP16 tail) mismatch for K\(c.precision.keyBits)/V\(c.precision.valueBits)-\(c.precision.valueQuantMode.rawValue) D=\(c.headDim) T=\(c.seqLen) \(c.dtype): maxDiff=\(tailDiff)")
      #expect(
        zeroTailDiff < tol,
        "Fused asymmetric decode (zero-tail) mismatch for K\(c.precision.keyBits)/V\(c.precision.valueBits)-\(c.precision.valueQuantMode.rawValue) D=\(c.headDim) T=\(c.seqLen) \(c.dtype): maxDiff=\(zeroTailDiff)")
    }

    // Verify rotated-space prefill SDPA (L > 1) matches full dequantized SDPA on TurboQuant 4-bit.
    MLXRandom.seed(1234)
    let preQ = MLXRandom.normal([1, 8, 32, 128]).asType(.float16)
    let preK = MLXRandom.normal([1, 2, 32, 128]).asType(.float16)
    let preV = MLXRandom.normal([1, 2, 32, 128]).asType(.float16)
    eval(preQ, preK, preV)
    let scale = Float(1.0 / sqrt(128.0))
    let cFused = NativeAsymmetricKVCache(precision: .q8kTurbo4v)
    let cRef = NativeAsymmetricKVCache(precision: .q8kTurbo4v)
    NativeAsymmetricKVCache.fusedDecodeEnabled = true
    let outFused = cFused.updateAndAttend(queries: preQ, keys: preK, values: preV, scale: scale, mask: .causal)
    NativeAsymmetricKVCache.fusedDecodeEnabled = false
    let outRef = cRef.updateAndAttend(queries: preQ, keys: preK, values: preV, scale: scale, mask: .causal)
    NativeAsymmetricKVCache.fusedDecodeEnabled = true
    eval(outFused, outRef)
    let preDiff = max(abs(outFused.asType(.float32) - outRef.asType(.float32))).item(Float.self)
    #expect(preDiff < 5e-3, "Rotated-space prefill SDPA mismatch: \(preDiff)")

    // Verify 35 consecutive decode steps with FP16 tail buffer crossing tailCapacity=32 flush
    // boundary match exact SDPA over (quantized history + unquantized tail) and preserve state/trim.
    for prec in [AsymmetricKVPrecision.q8kAffine4v, .q8kTurbo4v, .q8kTurbo3v] {
      MLXRandom.seed(777)
      let baseK = MLXRandom.normal([1, 2, 1100, 128]).asType(.float16)
      let baseV = MLXRandom.normal([1, 2, 1100, 128]).asType(.float16)
      eval(baseK, baseV)
      let c = NativeAsymmetricKVCache(precision: prec)
      c.append(keys: baseK, values: baseV)
      let (qHistK, qHistV) = c.dequantizedHistory(dtype: .float16)
      var exactK = qHistK
      var exactV = qHistV

      for step in 0 ..< 35 {
        let sk = MLXRandom.normal([1, 2, 1, 128]).asType(.float16)
        let sv = MLXRandom.normal([1, 2, 1, 128]).asType(.float16)
        let sq = MLXRandom.normal([1, 8, 1, 128]).asType(.float16)
        eval(sk, sv, sq)
        NativeAsymmetricKVCache.fusedDecodeEnabled = true
        let fused = c.updateAndAttend(queries: sq, keys: sk, values: sv, scale: scale, mask: .none)
        exactK = concatenated([exactK, sk], axis: 2)
        exactV = concatenated([exactV, sv], axis: 2)
        if step == 31 || step == 34 {
          let expected = MLXFast.scaledDotProductAttention(
            queries: sq, keys: exactK, values: exactV, scale: scale, mask: .none)
          eval(fused, expected)
          let diff = max(abs(fused.asType(.float32) - expected.asType(.float32))).item(Float.self)
          // At step 31 the tail is unquantized (exact match); at step 34 tail flushed at 32 so
          // steps 0..31 are quantized while 32..34 are unquantized -> tight tolerance.
          let bound: Float = step == 31 ? 5e-3 : 0.08
          #expect(diff < bound, "Tail LSE merge mismatch at step \(step) for \(prec.valueQuantMode.rawValue): \(diff)")
        }
      }
      #expect(c.offset == 1135)
      let cloned = try #require(c.copy() as? NativeAsymmetricKVCache)
      #expect(cloned.offset == 1135)
      #expect(c.trim(35) == 35 && c.offset == 1100)
    }

    // Verify D=256 (repeats=6, Qwen3.8-27B) higher-occupancy geometry tuning:
    // hpt=2, headChunks=3, tChunks=2 -> nsg=6 simdgroups (192 threads/threadgroup).
    let (d256Geom, d256Splits) = NativeFusedAsymmetricKVAttention.selectGeometry(
      headDim: 256, group: 64, repeats: 6, activeSpan: 1500, batch: 1, kvHeads: 2)
    #expect(d256Geom.hpt == 2)
    #expect(d256Geom.headChunks == 3)
    #expect(d256Geom.tChunks == 2)
    #expect(d256Geom.nsg == 6)
    #expect(d256Geom.splitK == true && d256Splits >= 2)
  }

  @Test func fusedSnapMLADecodeMatchesReferenceAcrossAllModesTailSplitKAndGLM4MoELite() throws {
    let cases: [(precision: AsymmetricKVPrecision, kvLoraRank: Int, qkRopeHeadDim: Int, qHeads: Int, seqLen: Int, dtype: DType)] = [
      // GLM-4.7-Flash geometry: kvLoraRank=512, qkRopeHeadDim=64, repeats=20
      (.q8kAffine4v, 512, 64, 20, 96, .float16),
      (.q8kAffine4v, 512, 64, 20, 1500, .bfloat16), // split-K (>= 1024)
      (AsymmetricKVPrecision(keyBits: 8, valueBits: 8, valueQuantMode: .affine, groupSize: 64), 512, 64, 20, 96, .float16),
      (AsymmetricKVPrecision(keyBits: 8, valueBits: 8, valueQuantMode: .affine, groupSize: 64), 512, 64, 20, 1500, .float16),
      (.q8kTurbo4v, 512, 64, 20, 96, .float16),
      (.q8kTurbo4v, 512, 64, 20, 1500, .bfloat16), // split-K rotated-space TQ4V
      (.q8kTurbo3v, 512, 64, 20, 96, .float16),
      (.q8kTurbo3v, 512, 64, 20, 1500, .float16), // split-K rotated-space TQ3V
      (.q8kTurbo4v, 256, 64, 8, 96, .float16),
    ]

    for (idx, c) in cases.enumerated() {
      MLXRandom.seed(UInt64(4200 + idx))
      let totalDim = c.kvLoraRank + c.qkRopeHeadDim
      let histLatent = MLXRandom.normal([1, 1, c.seqLen - 1, c.kvLoraRank]).asType(c.dtype)
      let histRope = MLXRandom.normal([1, 1, c.seqLen - 1, c.qkRopeHeadDim]).asType(c.dtype)
      let stepLatent = MLXRandom.normal([1, 1, 1, c.kvLoraRank]).asType(c.dtype)
      let stepRope = MLXRandom.normal([1, 1, 1, c.qkRopeHeadDim]).asType(c.dtype)
      let stepKeyConcat = concatenated([stepLatent, stepRope], axis: -1)
      let query = MLXRandom.normal([1, c.qHeads, 1, totalDim]).asType(c.dtype)
      let scale = Float(1.0 / sqrt(Double( 192 + c.qkRopeHeadDim )))
      eval(histLatent, histRope, stepLatent, stepRope, stepKeyConcat, query)

      let fusedCache = NativeSnapMLACache(
        kvLoraRank: c.kvLoraRank, qkRopeHeadDim: c.qkRopeHeadDim, precision: c.precision, ropeDType: c.dtype)
      let refCache = NativeSnapMLACache(
        kvLoraRank: c.kvLoraRank, qkRopeHeadDim: c.qkRopeHeadDim, precision: c.precision, ropeDType: c.dtype)
      fusedCache.appendLatent(compressedKV: histLatent, ropeKey: histRope)
      refCache.appendLatent(compressedKV: histLatent, ropeKey: histRope)
      let (qHistLatent, qHistRope) = refCache.dequantizedLatentHistory(dtype: c.dtype)

      NativeSnapMLACache.fusedDecodeEnabled = true
      let fusedOut = fusedCache.updateAndAttend(
        queries: query, keys: stepKeyConcat, values: stepLatent, scale: scale, mask: .none)

      // Exact reference for fused decode with unquantized FP16/BF16 tail: quantized history + exact step token.
      let exactTailLatent = concatenated([qHistLatent, stepLatent], axis: 2)
      let exactTailRope = concatenated([qHistRope, stepRope], axis: 2)
      let exactTailKeys = concatenated([exactTailLatent, exactTailRope], axis: -1)
      let exactTailRef = MLXFast.scaledDotProductAttention(
        queries: query, keys: exactTailKeys, values: exactTailLatent, scale: scale, mask: .none)

      // Zero-tail path (when makeMask records a windowSize for n=1).
      let zeroTailCache = NativeSnapMLACache(
        kvLoraRank: c.kvLoraRank, qkRopeHeadDim: c.qkRopeHeadDim, precision: c.precision, ropeDType: c.dtype)
      zeroTailCache.appendLatent(compressedKV: histLatent, ropeKey: histRope)
      _ = zeroTailCache.makeMask(n: 1, windowSize: c.seqLen, returnArray: false)
      let fusedZeroTailOut = zeroTailCache.updateAndAttend(
        queries: query, keys: stepKeyConcat, values: stepLatent, scale: scale, mask: .none)

      NativeSnapMLACache.fusedDecodeEnabled = false
      let refQuantOut = refCache.updateAndAttend(
        queries: query, keys: stepKeyConcat, values: stepLatent, scale: scale, mask: .none)
      NativeSnapMLACache.fusedDecodeEnabled = true

      eval(fusedOut, exactTailRef, fusedZeroTailOut, refQuantOut)
      let tailDiff = max(abs(fusedOut.asType(.float32) - exactTailRef.asType(.float32))).item(Float.self)
      let zeroTailDiff = max(abs(fusedZeroTailOut.asType(.float32) - refQuantOut.asType(.float32))).item(Float.self)
      let tol: Float = c.dtype == .bfloat16 ? 2.5e-2 : 5e-3
      #expect(
        tailDiff < tol,
        "Fused SnapMLA decode (with tail) mismatch for V\(c.precision.valueBits)-\(c.precision.valueQuantMode.rawValue) L=\(c.kvLoraRank) R=\(c.qkRopeHeadDim) T=\(c.seqLen) \(c.dtype): maxDiff=\(tailDiff)")
      #expect(
        zeroTailDiff < tol,
        "Fused SnapMLA decode (zero-tail) mismatch for V\(c.precision.valueBits)-\(c.precision.valueQuantMode.rawValue) L=\(c.kvLoraRank) R=\(c.qkRopeHeadDim) T=\(c.seqLen) \(c.dtype): maxDiff=\(zeroTailDiff)")
    }

    // Verify rotated-space SnapMLA prefill SDPA (L_q > 1) matches full dequantized SDPA on TurboQuant 4-bit & 3-bit.
    for prec in [AsymmetricKVPrecision.q8kTurbo4v, .q8kTurbo3v] {
      MLXRandom.seed(5151)
      let preQ = MLXRandom.normal([1, 20, 24, 576]).asType(.float16)
      let preK = MLXRandom.normal([1, 1, 24, 576]).asType(.float16)
      let preV = preK[.ellipsis, ..<512]
      let scale = Float(1.0 / sqrt(256.0))
      eval(preQ, preK, preV)

      let cFused = NativeSnapMLACache(kvLoraRank: 512, qkRopeHeadDim: 64, precision: prec, ropeDType: .float16)
      let cRef = NativeSnapMLACache(kvLoraRank: 512, qkRopeHeadDim: 64, precision: prec, ropeDType: .float16)
      NativeSnapMLACache.fusedDecodeEnabled = true
      let outFused = cFused.updateAndAttend(queries: preQ, keys: preK, values: preV, scale: scale, mask: .causal)
      NativeSnapMLACache.fusedDecodeEnabled = false
      let outRef = cRef.updateAndAttend(queries: preQ, keys: preK, values: preV, scale: scale, mask: .causal)
      NativeSnapMLACache.fusedDecodeEnabled = true
      eval(outFused, outRef)
      let preDiff = max(abs(outFused.asType(.float32) - outRef.asType(.float32))).item(Float.self)
      #expect(preDiff < 5e-3, "SnapMLA rotated-space prefill SDPA mismatch for \(prec.label): \(preDiff)")
    }

    // Verify 35 consecutive SnapMLA decode steps crossing tailCapacity=32 flush boundary.
    for prec in [AsymmetricKVPrecision.q8kAffine4v, .q8kTurbo4v, .q8kTurbo3v] {
      MLXRandom.seed(8888)
      let baseLatent = MLXRandom.normal([1, 1, 1050, 512]).asType(.float16)
      let baseRope = MLXRandom.normal([1, 1, 1050, 64]).asType(.float16)
      let scale = Float(1.0 / sqrt(256.0))
      eval(baseLatent, baseRope)

      let c = NativeSnapMLACache(kvLoraRank: 512, qkRopeHeadDim: 64, precision: prec, ropeDType: .float16)
      c.appendLatent(compressedKV: baseLatent, ropeKey: baseRope)
      let (qHistL, qHistR) = c.dequantizedLatentHistory(dtype: .float16)
      var exactL = qHistL
      var exactR = qHistR

      for step in 0 ..< 35 {
        let sl = MLXRandom.normal([1, 1, 1, 512]).asType(.float16)
        let sr = MLXRandom.normal([1, 1, 1, 64]).asType(.float16)
        let sk = concatenated([sl, sr], axis: -1)
        let sq = MLXRandom.normal([1, 20, 1, 576]).asType(.float16)
        eval(sl, sr, sk, sq)
        NativeSnapMLACache.fusedDecodeEnabled = true
        let fused = c.updateAndAttend(queries: sq, keys: sk, values: sl, scale: scale, mask: .none)
        exactL = concatenated([exactL, sl], axis: 2)
        exactR = concatenated([exactR, sr], axis: 2)
        if step == 31 || step == 34 {
          let exactKeys = concatenated([exactL, exactR], axis: -1)
          let expected = MLXFast.scaledDotProductAttention(
            queries: sq, keys: exactKeys, values: exactL, scale: scale, mask: .none)
          eval(fused, expected)
          let diff = max(abs(fused.asType(.float32) - expected.asType(.float32))).item(Float.self)
          let bound: Float = step == 31 ? 5e-3 : 0.08
          #expect(diff < bound, "SnapMLA tail LSE merge mismatch at step \(step) for \(prec.label): \(diff)")
        }
      }
      #expect(c.offset == 1085)
      let cloned = try #require(c.copy() as? NativeSnapMLACache)
      #expect(cloned.offset == 1085)
      #expect(c.trim(35) == 35 && c.offset == 1050)
    }
  }

  @Test func foscarMultiRowFusedAsymmetricKVAndSnapMLAVerifyMatchesSequentialStepsAndRollsBackCleanly() {
    // 1. FOSCAR multi-row AsymKV verify (L_q = 8) across non-splitK (T=128) & split-K (T=1024),
    // both affine Q8/Q4 and TurboQuant Q8/TQ4, proving row 0 == L_q=1 bit-identically and all 8
    // rows match 8 sequential 1-token steps plus non-flushing rollback!
    let asymCases: [(prec: AsymmetricKVPrecision, seqLen: Int)] = [
      (.q8kAffine4v, 128),
      (.q8kTurbo4v, 1024),
    ]
    for c in asymCases {
      MLXRandom.seed(4050 + UInt64(c.seqLen))
      let histK = MLXRandom.normal([1, 2, c.seqLen, 128]).asType(.float16)
      let histV = MLXRandom.normal([1, 2, c.seqLen, 128]).asType(.float16)
      let priorTailK = MLXRandom.normal([1, 2, 3, 128]).asType(.float16)
      let priorTailV = MLXRandom.normal([1, 2, 3, 128]).asType(.float16)
      let priorTailQ = MLXRandom.normal([1, 8, 3, 128]).asType(.float16)
      let verifyQ = MLXRandom.normal([1, 8, 8, 128]).asType(.float16)
      let verifyK = MLXRandom.normal([1, 2, 8, 128]).asType(.float16)
      let verifyV = MLXRandom.normal([1, 2, 8, 128]).asType(.float16)
      let scale = Float(1.0 / sqrt(128.0))
      eval(histK, histV, priorTailK, priorTailV, priorTailQ, verifyQ, verifyK, verifyV)

      let multiCache = NativeAsymmetricKVCache(precision: c.prec)
      let seqCache = NativeAsymmetricKVCache(precision: c.prec)
      let keptRefCache = NativeAsymmetricKVCache(precision: c.prec)
      multiCache.append(keys: histK, values: histV)
      seqCache.append(keys: histK, values: histV)
      keptRefCache.append(keys: histK, values: histV)

      // Seed 3 prior tokens into the unquantized FP16 tail identically across all three caches.
      for r in 0 ..< 3 {
        let q = priorTailQ[.ellipsis, r ..< (r + 1), 0...]
        let k = priorTailK[.ellipsis, r ..< (r + 1), 0...]
        let v = priorTailV[.ellipsis, r ..< (r + 1), 0...]
        _ = multiCache.updateAndAttend(queries: q, keys: k, values: v, scale: scale, mask: .none)
        _ = seqCache.updateAndAttend(queries: q, keys: k, values: v, scale: scale, mask: .none)
        _ = keptRefCache.updateAndAttend(queries: q, keys: k, values: v, scale: scale, mask: .none)
      }
      #expect(multiCache.quantizedOffset == c.seqLen && multiCache.tailCount == 3)

      // Single-dispatch multi-row FOSCAR verify (L_q = 8).
      NativeAsymmetricKVCache.fusedDecodeEnabled = true
      let multiOut = multiCache.updateAndAttend(
        queries: verifyQ, keys: verifyK, values: verifyV, scale: scale, mask: .causal)
      #expect(multiCache.quantizedOffset == c.seqLen, "FOSCAR verify must keep history un-flushed when tailCount + L_q <= 32")
      #expect(multiCache.tailCount == 11)

      // 8 sequential 1-token fused decode steps on seqCache (and keep first 3 on keptRefCache).
      var seqRows: [MLXArray] = []
      for r in 0 ..< 8 {
        let q = verifyQ[.ellipsis, r ..< (r + 1), 0...]
        let k = verifyK[.ellipsis, r ..< (r + 1), 0...]
        let v = verifyV[.ellipsis, r ..< (r + 1), 0...]
        seqRows.append(seqCache.updateAndAttend(queries: q, keys: k, values: v, scale: scale, mask: .none))
        if r < 3 {
          _ = keptRefCache.updateAndAttend(queries: q, keys: k, values: v, scale: scale, mask: .none)
        }
      }
      let seqOut = concatenated(seqRows, axis: 2)
      eval(multiOut, seqOut)

      let row0Diff = MLX.max(MLX.abs(multiOut[.ellipsis, 0 ..< 1, 0...].asType(.float32) - seqOut[.ellipsis, 0 ..< 1, 0...].asType(.float32))).item(Float.self)
      let allRowsDiff = MLX.max(MLX.abs(multiOut.asType(.float32) - seqOut.asType(.float32))).item(Float.self)
      #expect(row0Diff == 0.0, "FOSCAR AsymKV row 0 must be bit-identical to L_q=1 (\(c.prec.label), T=\(c.seqLen), diff=\(row0Diff))")
      #expect(allRowsDiff <= 1e-3, "FOSCAR AsymKV 8-row verify diverged from sequential 1-token steps (\(c.prec.label), T=\(c.seqLen), diff=\(allRowsDiff))")

      // Roll back 5 rejected speculative rows without flushing; next step must match keptRefCache bit-identically!
      #expect(multiCache.trim(5) == 5)
      #expect(multiCache.quantizedOffset == c.seqLen && multiCache.tailCount == 6)
      let nextQ = MLXRandom.normal([1, 8, 1, 128]).asType(.float16)
      let nextK = MLXRandom.normal([1, 2, 1, 128]).asType(.float16)
      let nextV = MLXRandom.normal([1, 2, 1, 128]).asType(.float16)
      eval(nextQ, nextK, nextV)
      let postRollback = multiCache.updateAndAttend(queries: nextQ, keys: nextK, values: nextV, scale: scale, mask: .none)
      let postRef = keptRefCache.updateAndAttend(queries: nextQ, keys: nextK, values: nextV, scale: scale, mask: .none)
      eval(postRollback, postRef)
      let rollbackDiff = MLX.max(MLX.abs(postRollback.asType(.float32) - postRef.asType(.float32))).item(Float.self)
      #expect(rollbackDiff == 0.0, "Post-rollback FOSCAR AsymKV step must be bit-identical to clean reference (diff=\(rollbackDiff))")
    }

    // 2. FOSCAR multi-row SnapMLA verify (L_q = 8, split-K T = 1024, kvLoraRank = 512, rope = 64, repeats = 20).
    for prec in [AsymmetricKVPrecision.q8kAffine4v, .q8kTurbo4v] {
      MLXRandom.seed(7070)
      let histL = MLXRandom.normal([1, 1, 1024, 512]).asType(.float16)
      let histR = MLXRandom.normal([1, 1, 1024, 64]).asType(.float16)
      let vQ = MLXRandom.normal([1, 20, 8, 576]).asType(.float16)
      let vL = MLXRandom.normal([1, 1, 8, 512]).asType(.float16)
      let vR = MLXRandom.normal([1, 1, 8, 64]).asType(.float16)
      let vK = concatenated([vL, vR], axis: -1)
      let scale = Float(1.0 / sqrt(256.0))
      eval(histL, histR, vQ, vL, vR, vK)

      let multiSnap = NativeSnapMLACache(kvLoraRank: 512, qkRopeHeadDim: 64, precision: prec, ropeDType: .float16)
      let seqSnap = NativeSnapMLACache(kvLoraRank: 512, qkRopeHeadDim: 64, precision: prec, ropeDType: .float16)
      let keptSnap = NativeSnapMLACache(kvLoraRank: 512, qkRopeHeadDim: 64, precision: prec, ropeDType: .float16)
      multiSnap.appendLatent(compressedKV: histL, ropeKey: histR)
      seqSnap.appendLatent(compressedKV: histL, ropeKey: histR)
      keptSnap.appendLatent(compressedKV: histL, ropeKey: histR)

      NativeSnapMLACache.fusedDecodeEnabled = true
      let multiOut = multiSnap.updateAndAttend(queries: vQ, keys: vK, values: vL, scale: scale, mask: .causal)
      #expect(multiSnap.quantizedOffset == 1024 && multiSnap.tailCount == 8)

      var seqRows: [MLXArray] = []
      for r in 0 ..< 8 {
        let q = vQ[.ellipsis, r ..< (r + 1), 0...]
        let k = vK[.ellipsis, r ..< (r + 1), 0...]
        let l = vL[.ellipsis, r ..< (r + 1), 0...]
        seqRows.append(seqSnap.updateAndAttend(queries: q, keys: k, values: l, scale: scale, mask: .none))
        if r < 3 {
          _ = keptSnap.updateAndAttend(queries: q, keys: k, values: l, scale: scale, mask: .none)
        }
      }
      let seqOut = concatenated(seqRows, axis: 2)
      eval(multiOut, seqOut)

      let row0Diff = MLX.max(MLX.abs(multiOut[.ellipsis, 0 ..< 1, 0...].asType(.float32) - seqOut[.ellipsis, 0 ..< 1, 0...].asType(.float32))).item(Float.self)
      let allDiff = MLX.max(MLX.abs(multiOut.asType(.float32) - seqOut.asType(.float32))).item(Float.self)
      #expect(row0Diff == 0.0, "FOSCAR SnapMLA row 0 must be bit-identical to L_q=1 (\(prec.label), diff=\(row0Diff))")
      #expect(allDiff <= 1e-3, "FOSCAR SnapMLA 8-row verify diverged from sequential 1-token steps (\(prec.label), diff=\(allDiff))")

      // Rollback 5 rejected rows without flushing and confirm bit-identical next step.
      #expect(multiSnap.trim(5) == 5 && multiSnap.quantizedOffset == 1024 && multiSnap.tailCount == 3)
      let nQ = MLXRandom.normal([1, 20, 1, 576]).asType(.float16)
      let nL = MLXRandom.normal([1, 1, 1, 512]).asType(.float16)
      let nR = MLXRandom.normal([1, 1, 1, 64]).asType(.float16)
      let nK = concatenated([nL, nR], axis: -1)
      eval(nQ, nL, nR, nK)
      let postRB = multiSnap.updateAndAttend(queries: nQ, keys: nK, values: nL, scale: scale, mask: .none)
      let postRef = keptSnap.updateAndAttend(queries: nQ, keys: nK, values: nL, scale: scale, mask: .none)
      eval(postRB, postRef)
      let rbDiff = MLX.max(MLX.abs(postRB.asType(.float32) - postRef.asType(.float32))).item(Float.self)
      #expect(rbDiff == 0.0, "Post-rollback FOSCAR SnapMLA step must be bit-identical to clean reference (diff=\(rbDiff))")
    }
  }
}
