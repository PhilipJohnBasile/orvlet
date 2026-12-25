// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import Testing

@testable import OrvletEngine

struct NativeLongTailLLMRegistryTests {
  private typealias Registry = NativeLongTailLLMRegistry

  @Test func registersAllExactIdentifiers() {
    let types = """
      internlm3 minicpm3 telechat3 youtu_llm klear afm7 mellum exaone olmo nemotron nemotron_nas dbrx
      phi3small phixtral talkie xing4_0 hrm_text k2_horizon raon1_mini
      """.split(whereSeparator: \.isWhitespace).map(String.init)
    #expect(Set(Registry.Family.allCases.map(\.rawValue)) == Set(types))
    for type in types { #expect(Registry.descriptor(for: type)?.family.rawValue == type) }
    #expect(Registry.descriptor(for: "llama") == nil)
    #expect(Registry.descriptor(for: "raon1_mini")?.sharedDecoder == .raon)
  }

  private func configuration(_ type: Registry.Family) throws -> Registry.Configuration {
    let config = """
      {"model_type":"\(type.rawValue)", "hidden_size":8, "num_hidden_layers":2,
      "max_position_embeddings":2048,"vocab_size":64,"num_attention_heads":2,"num_key_value_heads":1,
      "kv_lora_rank":4,"qk_rope_head_dim":2,"num_experts":4,"num_experts_per_tok":2}
      """
    return try Registry.Configuration.loadNormalized(Data(config.utf8))
  }

  @Test func decodesAndPricesIndependentCacheGeometries() throws {
    let dense = try configuration(.internlm3)
    let latent = try configuration(.minicpm3)
    #expect(try Registry.price(schedule: dense.cacheGeometry(), slots: 2, tokens: 8, scalarBytes: 2)
      .variableKVBytes == 256)
    #expect(try Registry.price(schedule: latent.cacheGeometry(), slots: 2, tokens: 8, scalarBytes: 2)
      .variableKVBytes == 192)
    let hybrid = try Registry.price(schedule: [.attention(heads: 1, key: 4, value: 4),
      .recurrent(stateBytes: 1024, historyBytes: 128)], slots: 2, tokens: 8, scalarBytes: 2)
    #expect(hybrid == .init(variableKVBytes: 128, fixedRecurrentBytes: 1152, totalBytes: 1280))
    #expect(throws: CoreFailure.self) {
      try Registry.price(schedule: [.recurrent(stateBytes: .max, historyBytes: 1)], slots: 1, tokens: 8, scalarBytes: 2)
    }
    for type in [Registry.Family.nemotron_nas, .k2_horizon, .hrm_text] {
      let configuration = try configuration(type)
      #expect(throws: CoreFailure.self) { try configuration.cacheGeometry() }
    }
  }

  @Test func sanitizerRejectsCollisionsAndMissingOrUnknownWeights() throws {
    let manifest = ["model.embed_tokens.weight": [16, 8]]
    let aliases = ["token_embd.weight": "model.embed_tokens.weight"]
    #expect(try Registry.sanitize(shapes: ["token_embd.weight": [16, 8]], aliases: aliases, expected: manifest)
      == ["model.embed_tokens.weight": "token_embd.weight"])
    #expect(throws: CoreFailure.self) {
      try Registry.sanitize(shapes: manifest.merging(["token_embd.weight": [16, 8]]) { a, _ in a },
        aliases: aliases, expected: manifest)
    }
    #expect(throws: CoreFailure.self) { try Registry.sanitize(shapes: [:], aliases: aliases, expected: manifest) }
    #expect(throws: CoreFailure.self) {
      try Registry.sanitize(shapes: ["unsupported.weight": [16, 8]], aliases: aliases, expected: manifest)
    }
  }

  @Test func exercisesRepresentativeSharedCPUDecoders() throws {
    try Device.withDefaultDevice(.cpu) {
      let row = MLXArray([Float(1), 2], [1, 2])
      let key = MLXArray([Float(1), 0], [1, 2])
      let value = MLXArray([Float(2), 3], [1, 2])
      let up = MLXArray([Float(1), 3], [1, 2])
      let zero = MLXArray.zeros([2, 2], dtype: .float32)
      let cases: [(Registry.Family, Registry.Decoder, NativeLongTailDecoder, [Float])] = [
        (.internlm3, .groupedQuery, .groupedQuery(key: key, value: value), [3, 5]),
        (.minicpm3, .latentAttention, .latent(cache: MLXArray([Float(2)], [1, 1]), up: up), [3, 8]),
        (.mellum, .routedExperts, .mixture(key: key, value: value, router: up.transposed(),
          experts: [zero], topK: 1), [3, 5]),
        (.nemotron_nas, .explicitSchedule, .groupedQuery(key: key, value: value), [3, 5]),
        (.k2_horizon, .explicitSchedule, .groupedQuery(key: key, value: value), [3, 5]),
        (.hrm_text, .explicitSchedule, .groupedQuery(key: key, value: value), [3, 5]),
      ]
      for (family, contract, decoder, expected) in cases {
        #expect(Registry.descriptor(for: family.rawValue)?.sharedDecoder == contract)
        let actual = try decoder.forward(row).asArray(Float.self)
        #expect(actual == expected)
      }
    }
  }
}
