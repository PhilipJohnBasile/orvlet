// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import MLXLLM
import MLXLMCommon
import Testing
@testable import OrvletEngine

/// Operator opt-in float16 attention for float32 families (specs/orvlet-engine-prism-hadamard-qwen35.md,
/// "Half-precision attention"). Nested in the serialized hybrid-reuse suite: both run the small Qwen3.5
/// network, and two Qwen3.5 networks running at once in one process can deadlock in the pinned
/// runtime's compiled decode path (a compiled helper locked inside another trace).
extension NativeRecurrentPromptCheckpointsTests {
  @Suite(.serialized) struct HalfPrecisionAttention {
    init() { MetalLibraryAnchor.register }

    @Test func storesFloat16GrowsTrimsAndCopiesLikeTheSimpleCache() throws {
      MLXRandom.seed(7)
      let cache = NativeHalfPrecisionKVCache(), reference = KVCacheSimple()
      for count in [300, 1, 1, 37] {
        let keys = MLXRandom.normal([1, 2, count, 64]), values = MLXRandom.normal([1, 2, count, 64])
        let (k, v) = cache.update(keys: keys, values: values)
        let (rk, rv) = reference.update(keys: keys, values: values)
        #expect(k.dtype == .float16 && v.dtype == .float16)
        #expect(k.shape == rk.shape && v.shape == rv.shape)
        #expect(allClose(k.asType(.float32), rk, rtol: 1e-3, atol: 1e-3).item(Bool.self))
        #expect(allClose(v.asType(.float32), rv, rtol: 1e-3, atol: 1e-3).item(Bool.self))
      }
      #expect(cache.offset == 339 && cache.isTrimmable)
      #expect(cache.trim(39) == 39 && cache.offset == 300)
      #expect(cache.state.allSatisfy { $0.dim(2) == 300 && $0.dtype == .float16 })
      let copy = try #require(cache.copy() as? NativeHalfPrecisionKVCache)
      #expect(copy.offset == 300)
      #expect(allClose(copy.state[0], cache.state[0]).item(Bool.self))
      #expect(cache.innerState().count == 2)
    }

    @Test func attentionRunsInFloat16AndReturnsTheQueryDtype() throws {
      MLXRandom.seed(11)
      let queries = MLXRandom.normal([1, 6, 40, 128]), keys = MLXRandom.normal([1, 2, 40, 128])
      let values = MLXRandom.normal([1, 2, 40, 128])
      let scale = Float(1) / Float(128).squareRoot()
      let half = NativeHalfPrecisionKVCache()
      let output = half.updateAndAttend(queries: queries, keys: keys, values: values, scale: scale, mask: .causal)
      let simple = KVCacheSimple()
      let reference = attentionWithCacheUpdate(queries: queries, keys: keys, values: values, cache: simple,
        scale: scale, mask: .causal)
      #expect(output.dtype == .float32 && output.shape == reference.shape)
      let difference = output - reference
      let error = (sqrt(sum(difference * difference)) / sqrt(sum(reference * reference))).item(Float.self)
      #expect(error < 2e-3, "float16 attention stays close to the float32 reference: \(error)")
      #expect(error > 0, "the computation really ran in float16")
      // Through the pinned dispatch, a decode step reaches the cache's own attention.
      let step = attentionWithCacheUpdate(queries: MLXRandom.normal([1, 6, 1, 128]), keys: MLXRandom.normal([1, 2, 1, 128]),
        values: MLXRandom.normal([1, 2, 1, 128]), cache: half, scale: scale, mask: .none)
      #expect(step.dtype == .float32 && half.offset == 41)
    }

    @Test func adapterChangesOnlyAttentionCachesAndKeepsTheFixedSchedule() throws {
      let model = try NativeRecurrentPromptCheckpointsTests.tinyModel()
      let adapter = NativeHalfPrecisionKVModelAdapter(base: model)
      let caches = try adapter.newCache(parameters: nil)
      #expect(caches.map { String(describing: type(of: $0)) } == ["MambaCache", "MambaCache", "MambaCache", "NativeHalfPrecisionKVCache"])
      #expect(NativeRecurrentCheckpoints.recurrentLayers(caches) == [0, 1, 2])
      #expect(NativePromptSchedule.preparesItself(adapter))
      let prefill = NativeRecurrentPromptCheckpointsTests.prefill
      #expect(NativePromptSchedule.forModel(adapter, tokens: 100, prefill: prefill)
        == NativePromptSchedule.forModel(model, tokens: 100, prefill: prefill))
    }

    @Test func hybridReuseStaysExactWithFloat16Attention() throws {
      let model = try NativeRecurrentPromptCheckpointsTests.tinyModel()
      let adapter = NativeHalfPrecisionKVModelAdapter(base: model)
      let first = NativeRecurrentPromptCheckpointsTests.prompt(100, seed: 3)
      let second = Array(first[0..<95]) + (0..<41).map { ($0 * 11 + 5) % 384 }
      let cold = try NativeRecurrentPromptCheckpointsTests.turn(adapter, prompt: second)
      let store = NativePromptReuse(), governor = EngineGovernor(observeSystem: false)
      let earlier = try NativeRecurrentPromptCheckpointsTests.turn(adapter, prompt: first, generate: 200)
      try NativeRecurrentPromptCheckpointsTests.keep(earlier, prompt: first, in: store,
        admission: store.begin(partition: .default), governor: governor)
      let schedule = NativePromptSchedule.forModel(adapter, tokens: second.count, prefill: NativeRecurrentPromptCheckpointsTests.prefill)
      let prefix = try #require(store.take(admission: store.begin(partition: .default), key: "tiny", prompt: second, schedule: schedule))
      #expect(prefix.tokens == 64)
      let warm = try NativeRecurrentPromptCheckpointsTests.turn(adapter, prompt: second, reused: prefix)
      #expect(warm.row == cold.row && warm.tokens == cold.tokens)
    }

    @Test func onlyFloat32LanguageLoadsQualify() throws {
      func geometry(_ type: String) throws -> KVCacheGeometry {
        try KVCacheGeometry(config: ["model_type": type, "text_config": [
          "num_hidden_layers": 64, "num_attention_heads": 24, "num_key_value_heads": 4, "head_dim": 256,
          "hidden_size": 5120, "max_position_embeddings": 262_144, "full_attention_interval": 4,
          "linear_conv_kernel_dim": 4, "linear_num_key_heads": 16, "linear_num_value_heads": 48,
          "linear_key_head_dim": 128, "linear_value_head_dim": 128,
        ] as [String: Any]])
      }
      let prism = try geometry("prism_hadamard_qwen35"), stock = try geometry("qwen3_5")
      func applies(_ requested: Bool = true, loader: NativeModelLoader = .language, geometry: KVCacheGeometry? = nil,
        precision: KVCachePrecision = .float16, mode: NativeKVCacheMode? = nil, paged: Bool = false, slots: Int = 1) -> Bool {
        NativeHalfPrecisionAttention.applies(requested: requested, loader: loader, geometry: geometry ?? prism,
          precision: precision, kvCacheMode: mode, paged: paged, slots: slots)
      }
      #expect(applies())
      #expect(!applies(false), "operator opt-in only")
      #expect(!applies(geometry: stock), "a 16-bit model is not changed")
      #expect(!applies(loader: .vision) && !applies(precision: .int8) && !applies(mode: .turboQuantBalanced))
      #expect(!applies(paged: true) && !applies(slots: 2))
      #expect(NativeHalfPrecisionAttention.requested(["ORVLET_ENGINE_FLOAT16_ATTENTION": "1"]))
      #expect(!NativeHalfPrecisionAttention.requested(["ORVLET_ENGINE_FLOAT16_ATTENTION": "true"]))
      #expect(!NativeHalfPrecisionAttention.requested([:]))
      var half = prism
      half.elementBytes = nil
      #expect(half.kvBytesPerToken * 2 == prism.kvBytesPerToken, "keys and values are priced at 2 bytes")
      #expect(half.stateBytesPerLayer == prism.stateBytesPerLayer, "the recurrent state keeps its float32 price")
    }
  }
}
