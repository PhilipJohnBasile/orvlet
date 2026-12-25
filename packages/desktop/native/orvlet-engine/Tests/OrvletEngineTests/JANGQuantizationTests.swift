// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import MLXLLM
import MLXLMCommon
import MLXNN
import Testing
@testable import OrvletEngine

@Suite("JANG mixed-precision profiles", .serialized)
struct JANGQuantizationTests {
  init() { MetalLibraryAnchor.register }

  @Test func documentedProfileBitsStayDistinct() {
    let expected: [(EngineJANGQuantizer.Profile, Int, Int, Int)] = [
      (.jang2M, 8, 4, 2),
      (.jang2L, 8, 6, 2),
      (.jang3M, 8, 3, 3),
      (.jang4M, 8, 4, 4),
      (.jang6M, 8, 6, 6),
    ]

    for (profile, attention, embedding, mlp) in expected {
      #expect(profile.attentionBits == attention)
      #expect(profile.embeddingBits == embedding)
      #expect(profile.mlpBits == mlp)
    }
  }

  @Test func modelPathsSelectReviewedLayerGroupsAndKeepRoutingFullPrecision() {
    #expect(EngineJANGQuantizer.kind(for: "model.layers.0.self_attn.q_proj") == .attention)
    #expect(EngineJANGQuantizer.kind(for: "model.embed_tokens") == .embedding)
    #expect(EngineJANGQuantizer.kind(for: "model.layers.0.mlp.experts.gate_proj") == .mlp)
    #expect(EngineJANGQuantizer.kind(for: "model.layers.0.mlp.gate") == nil)
    #expect(EngineJANGQuantizer.kind(for: "model.layers.0.norm") == nil)
  }

  @Test func aKnownProfileMapsEachLayerGroupToItsOwnBitWidth() {
    let profile = EngineJANGQuantizer.Profile.jang2L
    #expect(EngineJANGQuantizer.bits(for: .attention, profile: profile) == 8)
    #expect(EngineJANGQuantizer.bits(for: .embedding, profile: profile) == 6)
    #expect(EngineJANGQuantizer.bits(for: .mlp, profile: profile) == 2)
  }

  @Test func conversionAppliesTheSelectedStandardMLXLayerWidths() async throws {
    let configuration = Data(#"""
      {"model_type":"qwen3","hidden_size":64,"num_hidden_layers":2,"intermediate_size":128,
       "num_attention_heads":2,"num_key_value_heads":1,"head_dim":32,"rms_norm_eps":1e-6,"vocab_size":96,
       "rope_theta":10000,"tie_word_embeddings":true,"max_position_embeddings":512}
      """#.utf8)
    let model = try await LLMTypeRegistry.shared.createModel(configuration: configuration, modelType: "qwen3")
    eval(model)
    let probe = MLXArray([Int32(1), 5, 9, 17])[.newAxis, .ellipsis]
    let before = model(probe, cache: nil)
    eval(before)

    let result = try EngineJANGQuantizer.quantize(model: model, profile: .jang2L)
    let after = model(probe, cache: nil)
    eval(after)
    let quantized = Dictionary(uniqueKeysWithValues: model.leafModules().flattened().compactMap { entry in
      (entry.1 as? any Quantized).map { (entry.0, $0) }
    })

    #expect(!result.layerPlans.isEmpty)
    #expect(result.effectiveBitsPerWeight.isFinite && result.effectiveBitsPerWeight > 0)
    #expect(abs(before - after).max().item(Float.self) > 0)
    #expect(result.layerPlans.allSatisfy { quantized[$0.path]?.bits == $0.bits })
    #expect(quantized.values.allSatisfy { $0.groupSize == EngineJANGQuantizer.groupSize && $0.mode == .affine })
    #expect(result.configuration["bits"] as? Int == 8)
    #expect(result.skippedPaths.allSatisfy { result.configuration[$0] as? Bool == false })
  }
}
