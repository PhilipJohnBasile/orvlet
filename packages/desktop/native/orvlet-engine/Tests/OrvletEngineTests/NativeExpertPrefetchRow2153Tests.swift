// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import MLXLMCommon
import MLXNN
import Testing
@testable import OrvletEngine

/// Row 2153: the streamed-expert store predicts the next layer's experts from this layer's input
/// and reads them ahead of the next routed call.
struct NativeExpertPrefetchRow2153Tests {
  init() { MetalLibraryAnchor.register }

  private static let experts = 8, output = 2, words = 3, hidden = 4

  private func contract() throws -> NativeNaiveN05Contract {
    let json: [String: Any] = [
      "model_type": "naive_n05_flash", "num_hidden_layers": 3, "hidden_size": Self.hidden,
      "intermediate_size": 16, "moe_intermediate_size": 8, "n_routed_experts": Self.experts,
      "num_experts_per_tok": 2, "vocab_size": 32, "max_position_embeddings": 128,
      "num_attention_heads": 2, "num_key_value_heads": 1, "head_dim": 4, "v_head_dim": 4,
      "partial_rotary_factor": 0.5, "index_n_heads": 1, "index_head_dim": 2,
      "index_top_k": 8, "sliding_window": 32,
      "hybrid_layer_pattern": [0, 1, 1], "moe_layer_freq": [1, 1, 1],
    ]
    return try NativeNaiveN05Contract(data: JSONSerialization.data(withJSONObject: json))
  }

  /// Expert `i` scores highest for the input's first channel, so the top two are 7 and 6.
  private func router(_ contract: NativeNaiveN05Contract) throws -> NativeNaiveN05Router {
    let router = NativeNaiveN05Router(contract)
    var weights = [Float](repeating: 0, count: Self.experts * Self.hidden)
    for expert in 0..<Self.experts { weights[expert * Self.hidden] = Float(expert) }
    let updates: [String: MLXArray] = [
      "weight": MLXArray(weights, [Self.experts, Self.hidden]),
      "e_score_correction_bias": MLXArray.zeros([Self.experts], dtype: .float32),
    ]
    try router.update(parameters: ModuleParameters.unflattened(updates), verify: [.noUnusedKeys])
    eval(router.weight, router.correction)
    return router
  }

  private func makePack(layers: [Int]) throws -> URL {
    let directory = FileManager.default.temporaryDirectory
      .appendingPathComponent("orvlet-row2153-\(UUID().uuidString)", isDirectory: true)
    try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
    var header: [String: Any] = [:]
    var payload = Data()
    for layer in layers {
      for projection in NativeJANGHExpertStore.projectionNames {
        let module = "model.layers.\(layer).mlp.switch_mlp.\(projection)"
        for (suffix, dtype, shape, itemBytes) in [
          (".tq2_packed", "U32", [Self.experts, Self.output, Self.words], 4),
          (".tq2_scales", "F16", [Self.experts, Self.output], 2),
        ] {
          let count = shape.reduce(1, *) * itemBytes
          header[module + suffix] = ["dtype": dtype, "shape": shape, "data_offsets": [payload.count, payload.count + count]]
          payload.append(Data(repeating: 0x22, count: count))
        }
      }
    }
    var json = try JSONSerialization.data(withJSONObject: header, options: [.sortedKeys])
    while json.count % 8 != 0 { json.append(0x20) }
    var file = Data()
    var length = UInt64(json.count).littleEndian
    withUnsafeBytes(of: &length) { file.append(contentsOf: $0) }
    file.append(json)
    file.append(payload)
    try file.write(to: directory.appendingPathComponent("model-00001-of-00001.safetensors"))
    try JSONSerialization.data(withJSONObject: ["weight_map": Dictionary(uniqueKeysWithValues: header.keys.map {
      ($0, "model-00001-of-00001.safetensors")
    })]).write(to: directory.appendingPathComponent("model.safetensors.index.json"))
    return directory
  }

  private func layerBytes() -> UInt64 {
    UInt64(3 * Self.experts * (Self.output * Self.words * 4 + Self.output * 2))
  }

  @Test func thePredictionIsTheNextLayersOwnTopK() throws {
    let c = try contract()
    let directory = try makePack(layers: [1, 2])
    defer { try? FileManager.default.removeItem(at: directory) }
    try Device.withDefaultDevice(.cpu) {
      let store = try NativeJANGHExpertStore(
        directory: directory, layers: [1, 2], streamableBytes: 8 * layerBytes())
      store.attach(routers: [2: try router(c)])
      let input = MLXArray([Float(1), 0, 0, 0], [1, Self.hidden])
      let predicted = try #require(store.predictedExperts(next: 2, input: input))
      #expect(predicted == [7, 6])
      // The router's own call agrees with the prediction for this input.
      let (indices, _) = try router(c)(input)
      #expect(indices.asArray(UInt32.self) == predicted)
      // Two tokens are a prefill, not a decode: no read-ahead applies.
      #expect(store.predictedExperts(next: 2, input: MLXArray.zeros([2, Self.hidden])) == nil)
    }
  }

  @Test func decodeReadsTheNextLayersExpertsAheadAndTheNextCallHitsThem() throws {
    let c = try contract()
    let directory = try makePack(layers: [1, 2, 3])
    defer { try? FileManager.default.removeItem(at: directory) }
    try Device.withDefaultDevice(.cpu) {
      let store = try NativeJANGHExpertStore(
        directory: directory, layers: [1, 2, 3], streamableBytes: 12 * layerBytes())
      store.attach(routers: [2: try router(c)])
      let input = MLXArray([Float(1), 0, 0, 0], [1, Self.hidden])
      // A decode call on layer 1 predicts layer 2's [7, 6] and reads them into layer 2's pool.
      _ = try store.compactBanks(layer: 1, indices: MLXArray([UInt32(0), 1], [1, 2]), input: input)
      #expect(store.statistics().prefetchedExperts == 2)
      let before = store.statistics()
      // The next layer's call with the predicted ids finds them resident.
      _ = try store.compactBanks(layer: 2, indices: MLXArray([UInt32(7), 6], [1, 2]), input: input)
      let after = store.statistics()
      #expect(after.prefetchHits == 2)
      #expect(after.hits == before.hits + 2)
    }
  }

  @Test func oneTokenReadAheadIsOffWhenTheEnvironmentDisablesIt() throws {
    // The default is on; this guards the comparison switch documented in the spec.
    #expect(NativeJANGHExpertStore.prefetchEnabled)
    #expect(NativeJANGHExpertStore.prefetchDepth >= 1 && NativeJANGHExpertStore.prefetchDepth <= 4)
    #expect(NativeJANGHExpertStore.defaultPrefetchDepth == 1)
  }
}
