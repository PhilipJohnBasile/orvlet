// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import Testing

@testable import OrvletEngine

struct NativeRaon1MiniTests {
  private static let target = """
    {
      "model_type": "raon1_mini", "hidden_size": 2560, "num_hidden_layers": 25,
      "raon_mhc_streams": 4, "max_position_embeddings": 262144, "q_lora_rank": 576,
      "kv_lora_rank": 512, "qk_rope_head_dim": 64, "mla_use_nope": true, "mla_use_output_gate": true,
      "hidden_act": "situ", "activation_situ_beta": 4, "activation_situ_linear_beta": 25,
      "first_k_dense_replace": 1, "moe_layer_freq": 1, "num_experts": 128,
      "num_experts_per_token": 6, "num_shared_experts": 1, "moe_router_activation_func": "sigmoid",
      "moe_renormalize": true,
      "rda_config": {
        "num_heads": 40, "head_dim": 128, "conv_kernel_size": 4, "full_rank_gate": true, "gate_lower_bound": -5,
        "mla_layers": [4,8,12,16,20,24,25], "rda_layers": [1,2,3,5,6,7,9,10,11,13,14,15,17,18,19,21,22,23]
      },
      "reasoning_effort_steering": {
        "alpha": {"low":0.3, "medium":0.1, "high":0.05, "xhigh":0.02, "max":0},
        "default": "high", "layers":[12,14,16,18,20]
      }
    }
    """

  @Test func validatesReleasedGeometryAndPricesCache() throws {
    let config = try Raon1MiniConfiguration.load(Data(Self.target.utf8))
    #expect(config.compressedKVBytesPerToken == 8064)
    #expect(config.fixedRecurrentBytes == 18 * (40 * 128 * 128 * 4 + 3 * 40 * 128 * 3 * 2))
    #expect(try config.cacheBytes(tokens: 262_144) == 2_113_929_216 + UInt64(config.fixedRecurrentBytes))
    #expect(throws: CoreFailure.self) { try config.cacheBytes(tokens: 262_145) }
    let bad = Self.target.replacingOccurrences(of: "\"mla_use_nope\": true", with: "\"mla_use_nope\": false")
    #expect(throws: CoreFailure.self) { try Raon1MiniConfiguration.load(Data(bad.utf8)) }
  }

  @Test func situMatchesScalarFormula() {
    Device.withDefaultDevice(.cpu) {
      let g: Float = 3
      let v: Float = 29
      let output = SiTUActivation.apply(gate: MLXArray(g), value: MLXArray(v)).item(Float.self)
      let expected = (4 * tanh(g / 4) / (1 + exp(-g))) * (25 * tanh(v / 25))
      #expect(abs(output - expected) < 1e-5)
    }
  }

  @Test func rdaSeparatesEraseAndWrite() throws {
    try Device.withDefaultDevice(.cpu) {
      let row = MLXArray([Float(1)], [1, 1])
      let decay = MLXArray.zeros([1, 1], dtype: .float32)
      let (output, memory) = try Raon1MiniRDALayer.step(query: row, key: row, value: row * 4,
        memory: MLXArray([Float(2)], [1, 1, 1]), logDecay: decay,
        beta: MLXArray([Float(0)]), delta: MLXArray([log(Float(3))]))
      // Decayed=2, erase=0.5 and write=0.75. Reusing either gate changes the answer.
      #expect(abs(output.item(Float.self) - 4) < 1e-6)
      #expect(abs(memory.item(Float.self) - 4) < 1e-6)
    }
  }

  @Test func requestSteeringIsLayerSpecificAndNoneResolvesAuthoritatively() throws {
    let defaultConfig = try Raon1MiniConfiguration.load(Data(Self.target.utf8))
    #expect(try defaultConfig.steering.coefficient(for: nil) == 0.05)
    // Authoritative resolution from KRAFTON's pinned `modeling_raon1_mini.py` (`NO_THINKING_ALPHA = 0.1`):
    // when `config.json` sets `"none": 0` or omits `"none"`, thinking-off applies `0.1`; `"max"` is `0`.
    #expect(try defaultConfig.steering.coefficient(for: "none") == 0.1)
    #expect(try defaultConfig.steering.coefficient(for: "medium") == 0.1)
    #expect(try defaultConfig.steering.coefficient(for: "xhigh") == 0.02)
    #expect(try defaultConfig.steering.coefficient(for: "max") == 0)
    #expect(throws: CoreFailure.self) { try defaultConfig.steering.coefficient(for: "unknown") }
    let customized = Self.target.replacingOccurrences(of: "\"alpha\": {", with: "\"alpha\": {\"none\":0.2,")
    let config = try Raon1MiniConfiguration.load(Data(customized.utf8))
    #expect(try config.steering.coefficient(for: "none") == 0.2)
    try Device.withDefaultDevice(.cpu) {
      let branch = MLXArray([Float(2), 4], [1, 2])
      let direction = MLXArray([Float(10), -10])
      let alpha = try config.steering.coefficient(for: "low")
      #expect(try config.steering.apply(branch, direction: direction, at: 12, alpha: alpha)
        .asArray(Float.self) == [5, 1])
      #expect(try config.steering.apply(branch, direction: direction, at: 13, alpha: alpha)
        .asArray(Float.self) == [2, 4])
      // `max` (alpha == 0) leaves the branch unperturbed.
      let maxAlpha = try config.steering.coefficient(for: "max")
      #expect(try config.steering.apply(branch, direction: direction, at: 12, alpha: maxAlpha)
        .asArray(Float.self) == [2, 4])
    }
  }

  @Test func draftPacksFourStreamsAndKeepsRope() throws {
    let draft = """
      {"architectures":["DFlash2DraftModel"], "rope_parameters":{"rope_type":"default","rope_theta":10000000},
        "dflash_config":{"target_layer_ids":[1,6,11,16,21], "target_embedding_size":2560,
        "target_streams_per_layer":4, "target_feature_size":51200, "swa_window_size":1, "use_swa":true}}
      """
    let config = try Raon1MiniConfiguration.load(Data(Self.target.utf8))
    let contract = try Raon1MiniDFlash2TapContract(configuration: Data(draft.utf8), target: config)
    #expect(contract.featureWidth == 51_200)
    #expect(contract.ropeTheta == 10_000_000)
    #expect(contract.window == 1)
    try Device.withDefaultDevice(.cpu) {
      let taps = contract.layers.map { layer in
        let rows = (0..<8).flatMap { stream in Array(repeating: Float(layer * 10 + stream), count: 2560) }
        return Raon1MiniDFlash2TapContract.Tap(layer: layer, features: MLXArray(rows, [1, 2, 4, 2560]))
      }
      let packed = try contract.packedFeatures(taps)
      #expect(packed.shape == [1, 1, 51_200])
      #expect(packed[0, 0, 0].item(Float.self) == 14)
      #expect(packed[0, 0, 10_240].item(Float.self) == 64)
      #expect(packed[0, 0, 51_199].item(Float.self) == 217)
      #expect(throws: CoreFailure.self) { try contract.packedFeatures(Array(taps.reversed())) }
      let input = MLXArray([Float(1), 0, 0, 0], [1, 1, 1, 4])
      let rotated = try contract.rotateDraft(input, position: 1).asArray(Float.self)
      #expect(abs(rotated[0] - cos(Float(1))) < 1e-5)
      #expect(abs(rotated[2] - sin(Float(1))) < 1e-5)
    }
  }

  @Test func explicitCPUModelFixtureRuns() throws {
    try Device.withDefaultDevice(.cpu) {
      let result = try NativeRaon1MiniModel.syntheticCPUForward()
      #expect(result.shape == [1, 2])
      let values = result.asArray(Float.self)
      #expect(values[0].isFinite && values[0] > 0 && values[1] == 0)
    }
  }
}
