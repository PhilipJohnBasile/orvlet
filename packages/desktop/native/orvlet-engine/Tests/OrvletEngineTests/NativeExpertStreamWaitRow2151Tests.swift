// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import CryptoKit
import Foundation
import MLX
import MLXLMCommon
import MLXNN
import Testing
@testable import OrvletEngine

/// Row 2151, second clause: the routed-expert store's read-ahead is scheduling only. A decode that
/// waits for the next layer's read-ahead (the event wait on the completion group) must hand each
/// routed call exactly the same bank bytes as the same decode with read-ahead off, so the logits of
/// the two decodes are bitwise equal. Synthetic pack, no model weights.
struct NativeExpertStreamWaitRow2151Tests {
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

  /// A pack whose payload differs per layer, projection and expert, so a slot filled with another
  /// expert's or another layer's bytes changes the hash a routed call consumes.
  private func makePack(layers: [Int]) throws -> URL {
    let directory = FileManager.default.temporaryDirectory
      .appendingPathComponent("orvlet-row2151-\(UUID().uuidString)", isDirectory: true)
    try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
    var header: [String: Any] = [:]
    var payload = Data()
    for layer in layers {
      for (index, projection) in NativeJANGHExpertStore.projectionNames.enumerated() {
        let module = "model.layers.\(layer).mlp.switch_mlp.\(projection)"
        for (suffix, dtype, shape, itemBytes) in [
          (".tq2_packed", "U32", [Self.experts, Self.output, Self.words], 4),
          (".tq2_scales", "F16", [Self.experts, Self.output], 2),
        ] {
          let count = shape.reduce(1, *) * itemBytes
          let seed = UInt8(truncatingIfNeeded: layer * 97 + index * 13 + suffix.count * 7)
          var bytes = Data()
          for item in 0..<count { bytes.append(seed &+ UInt8(truncatingIfNeeded: item * 31)) }
          header[module + suffix] = ["dtype": dtype, "shape": shape,
            "data_offsets": [payload.count, payload.count + count]]
          payload.append(bytes)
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

  /// What one routed call consumes: the slot each expert id maps to and the SHA-256 of every bank
  /// row at those slots. Slot *numbers* may differ between stores (that is the cache's business);
  /// what must be equal is the bytes a routed call reads for each expert position.
  private struct RoutedRead: Equatable {
    var slots: [UInt32]
    var banks: [String]

    static func == (left: RoutedRead, right: RoutedRead) -> Bool { left.banks == right.banks }
  }

  private func decode(_ store: NativeJANGHExpertStore, layer: Int, ids: [UInt32],
    input: MLXArray) throws -> RoutedRead {
    let (remapped, banks) = try store.compactBanks(layer: layer,
      indices: MLXArray(ids, [1, ids.count]), input: input)
    let slots = remapped.asArray(UInt32.self)
    let gathered = [banks.gatePacked, banks.gateScales, banks.upPacked, banks.upScales,
      banks.downPacked, banks.downScales].map { bank in
        take(bank, MLXArray(slots.map(Int32.init)), axis: 0)
      }
    eval(gathered)
    return RoutedRead(slots: slots, banks: gathered.map { bank in
      SHA256.hash(data: bank.asData(access: .noCopy).data).map { String(format: "%02x", $0) }.joined()
    })
  }

  @Test func readAheadDoesNotChangeTheBytesARoutedCallReads() throws {
    let c = try contract()
    let directory = try makePack(layers: [1, 2, 3])
    defer { try? FileManager.default.removeItem(at: directory) }
    try Device.withDefaultDevice(.cpu) {
      let withReadAhead = try NativeJANGHExpertStore(directory: directory, layers: [1, 2, 3],
        streamableBytes: 12 * layerBytes(), prefetch: true)
      let without = try NativeJANGHExpertStore(directory: directory, layers: [1, 2, 3],
        streamableBytes: 12 * layerBytes(), prefetch: false)
      try withReadAhead.attach(routers: [2: router(c), 3: router(c)])
      try without.attach(routers: [2: router(c), 3: router(c)])
      // Two decode tokens through the same three layers: the second layer's experts are read ahead
      // by the first layer's call in the read-ahead store, and read on demand in the other.
      for token in 0..<2 {
        let input = MLXArray([Float(1 + token), Float(token), 0, 0], [1, Self.hidden])
        for layer in [1, 2, 3] {
          let routed = try decode(withReadAhead, layer: layer, ids: [7, 6], input: input)
          let direct = try decode(without, layer: layer, ids: [7, 6], input: input)
          #expect(routed == direct, "layer \(layer), token \(token): slots \(routed.slots) vs \(direct.slots)")
        }
      }
      #expect(withReadAhead.statistics().prefetchHits ?? 0 > 0)
      #expect((without.statistics().prefetchHits ?? 0) == 0)
      // Read-ahead turns predicted misses into hits; it never adds reads.
      #expect(withReadAhead.statistics().misses <= without.statistics().misses)
    }
  }
}
