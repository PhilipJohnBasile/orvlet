// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Testing
@testable import OrvletEngine

@Suite struct HybridKVGeometryTests {
  private func configuration(layers: Int, interval: Int) -> [String: Any] {
    ["num_hidden_layers": layers, "num_attention_heads": 8, "num_key_value_heads": 2,
      "hidden_size": 512, "head_dim": 64, "max_position_embeddings": 32768,
      "full_attention_interval": interval, "linear_conv_kernel_dim": 4,
      "linear_num_key_heads": 2, "linear_num_value_heads": 4,
      "linear_key_head_dim": 64, "linear_value_head_dim": 32]
  }

  @Test func partialIntervalRetainsItsRecurrentLayerStorage() throws {
    let geometry = try KVCacheGeometry(config: configuration(layers: 5, interval: 4))
    #expect(geometry.fullAttentionLayers == 1)
    #expect(geometry.stateLayers == 4)
    // Three convolution rows: (2 * 2 * 64 + 4 * 32) 16-bit values each;
    // recurrent state: four 32-by-64 matrices of 32-bit values.
    let stateBytes: UInt64 = 3 * 384 * 2 + 4 * 32 * 64 * 4
    #expect(geometry.stateBytesPerLayer == stateBytes)
    let cost = geometry.cost(.float16)
    #expect(cost.bytesPerToken == 512)
    #expect(cost.fixedBytes == 4 * stateBytes)
    #expect(try cost.bytes(tokens: 0) == 0)
    #expect(try cost.bytes(tokens: 1) == 512 + 4 * stateBytes)
    #expect(try cost.bytes(tokens: 32768) == 32768 * 512 + 4 * stateBytes)
    for precision in KVCachePrecision.allCases {
      #expect(geometry.cost(precision).fixedBytes == 4 * stateBytes)
    }
  }

  @Test func completeIntervalsAndIntervalOneMatchThePinnedLayout() throws {
    let complete = try KVCacheGeometry(config: configuration(layers: 8, interval: 4))
    #expect(complete.fullAttentionLayers == 2)
    #expect(complete.stateLayers == 6)
    #expect(complete.cost(.float16).bytesPerToken == 1024)
    #expect(complete.cost(.float16).fixedBytes == 6 * 35072)
    let allFull = try KVCacheGeometry(config: configuration(layers: 5, interval: 1))
    #expect(allFull.fullAttentionLayers == 5)
    #expect(allFull.stateLayers == 0)
    #expect(allFull.cost(.float16).fixedBytes == 0)
  }

  @Test func explicitLayerTypesTakePrecedenceOverInterval() throws {
    var config = configuration(layers: 5, interval: 4)
    config["layer_types"] = ["full_attention", "linear_attention", "full_attention",
      "linear_attention", "full_attention"]
    let geometry = try KVCacheGeometry(config: config)
    #expect(geometry.fullAttentionLayers == 3)
    #expect(geometry.stateLayers == 2)
    #expect(geometry.cost(.float16).fixedBytes == 2 * 35072)
  }

  @Test func absentOrInvalidStateGeometryKeepsAllFullFallback() throws {
    var missing = configuration(layers: 5, interval: 4)
    missing.removeValue(forKey: "linear_value_head_dim")
    var invalid = configuration(layers: 5, interval: 4)
    invalid["linear_num_value_heads"] = 0
    for config in [missing, invalid] {
      let geometry = try KVCacheGeometry(config: config)
      #expect(geometry.fullAttentionLayers == 5)
      #expect(geometry.stateLayers == 0)
      #expect(geometry.cost(.float16).bytesPerToken == 2560)
      #expect(geometry.cost(.float16).fixedBytes == 0)
    }
  }

  @Test func invalidIntervalsPreserveExistingFallback() throws {
    for interval in [0, -1, 6] {
      let geometry = try KVCacheGeometry(config: configuration(layers: 5, interval: interval))
      #expect(geometry.fullAttentionLayers == 5)
      #expect(geometry.stateLayers == 0)
    }
  }
}
