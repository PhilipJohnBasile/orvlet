// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import MLXLLM
import MLXLMCommon
import MLXNN
import Testing
@testable import OrvletEngine

@Suite(.serialized)
struct NativeNaiveN05ArchitectureTests {
  init() { MetalLibraryAnchor.register }

  private func data(_ changes: [String: Any] = [:]) throws -> Data {
    var config: [String: Any] = [
      "model_type": "naive_n05_flash",
      "num_hidden_layers": 2, "hidden_size": 128, "intermediate_size": 64,
      "moe_intermediate_size": 64, "n_routed_experts": 4, "num_experts_per_tok": 2,
      "vocab_size": 256, "max_position_embeddings": 4096, "sliding_window": 16,
      "num_attention_heads": 2, "num_key_value_heads": 1, "head_dim": 64, "v_head_dim": 32,
      "swa_num_attention_heads": 2, "swa_num_key_value_heads": 2, "swa_head_dim": 64,
      "swa_v_head_dim": 32, "swa_rope_theta": 10000,
      "partial_rotary_factor": 0.5, "attention_value_scale": 0.707,
      "hybrid_layer_pattern": [0, 1], "moe_layer_freq": [0, 1],
      "index_n_heads": 2, "index_head_dim": 32, "index_top_k": 8,
    ]
    config.merge(changes) { _, new in new }
    return try JSONSerialization.data(withJSONObject: config)
  }

  private func oddCubicLevels(bits: Int, alpha: Double, beta: Double) -> [Double] {
    (0..<(1 << bits)).map { index in
      let u = Double(index) - Double((1 << bits) - 1) / 2
      return u * (alpha + beta * u * u)
    }
  }

  private func janghHeader(bits: Int = 2) -> [String: Any] {
    let alpha = 0.893, beta = 0.05065
    return [
      "version": 2, "packing": "lsb-bitstream", "scale_dtype": "float16",
      "codebook_family": "odd-cubic", "rotation": "hadamard32",
      "codebooks": [
        String(bits): [
          "alpha": alpha, "beta": beta,
          "levels": oddCubicLevels(bits: bits, alpha: alpha, beta: beta),
        ]
      ],
    ]
  }

  private func janghQuantization(layer: Int = 1, bits: Int = 2) -> [String: Any] {
    ["model.layers.\(layer).mlp.switch_mlp.gate_proj": [
      "mode": "jangtq2", "bits": bits, "rotation": "hadamard32"
    ],
    "model.layers.\(layer).mlp.switch_mlp.up_proj": [
      "mode": "jangtq2", "bits": bits, "rotation": "hadamard32"
    ],
    "model.layers.\(layer).mlp.switch_mlp.down_proj": [
      "mode": "jangtq2", "bits": bits, "rotation": "hadamard32"
    ]]
  }

  private func janghData(_ changes: [String: Any] = [:], layer: Int = 1, bits: Int = 2) throws
    -> Data
  {
    var config: [String: Any] = [:]
    let plain = try data(["jangtq": janghHeader(bits: bits), "quantization": janghQuantization(layer: layer, bits: bits)])
    config = try JSONSerialization.jsonObject(with: plain) as! [String: Any]
    config.merge(changes) { _, new in new }
    return try JSONSerialization.data(withJSONObject: config)
  }

  @Test func contractDecodesReviewedGeometry() throws {
    let contract = try NativeNaiveN05Contract(data: data())
    #expect(contract.layerCount == 2)
    #expect(contract.attentionKinds == [.sparse, .sliding])
    #expect(contract.routedLayers == [false, true])
    #expect(contract.fullAttention.rotaryDimensions == 32)
    #expect(contract.slidingAttention.rotaryDimensions == 32)
    #expect(contract.fullAttention.hasSink == false)
    #expect(contract.slidingAttention.hasSink == true)
    #expect(contract.window == 16)
    #expect(contract.indexerHeads == 2)
    #expect(contract.indexerTopK == 8)
    #expect(contract.indexerPrecision == .fp8E4M3)
    #expect(contract.routingScale == 1)
    #expect(contract.normalizeRoutes == true)
  }

  @Test func routingScaleZeroResetsToOne() throws {
    let contract = try NativeNaiveN05Contract(data: data(["routed_scaling_factor": 0]))
    #expect(contract.routingScale == 1)
    #expect(contract.routingScaleWasProvided)
    let scaled = try NativeNaiveN05Contract(data: data(["routed_scaling_factor": 2.5]))
    #expect(scaled.routingScale == 2.5)
  }

  @Test func contractRefusesUnsupportedVariantsBeforeAllocation() throws {
    let invalid: [[String: Any]] = [
      ["model_type": "llama"],
      ["num_experts_per_tok": 5],
      ["n_shared_experts": 1],
      ["tie_word_embeddings": true],
      ["hidden_act": "gelu"],
      ["attention_projection_layout": "fused"],
      ["scoring_func": "softmax"],
      ["topk_method": "grouped"],
      ["hybrid_layer_pattern": [0]],
      ["moe_layer_freq": [1, 2]],
      ["partial_rotary_factor": 0],
      ["swa_num_key_value_heads": 3],
      ["index_n_kv_heads": 2],
      ["num_hidden_layers": 0],
    ]
    for changes in invalid {
      #expect(throws: CoreFailure.self) { try NativeNaiveN05Contract(data: data(changes)) }
    }
  }

  @Test func janghFormatContractAdmitsOddCubicAndRefusesOthers() throws {
    let contract = try NativeJANGHFormatContract(configuration: janghData())
    #expect(contract.projections.count == 3)
    #expect(contract.codebooks[2]?.alpha == 0.893)

    var broken = try JSONSerialization.jsonObject(with: janghData()) as! [String: Any]
    func refusal(_ mutate: (inout [String: Any]) -> Void) {
      var copy = broken
      mutate(&copy)
      #expect(throws: CoreFailure.self) {
        try NativeJANGHFormatContract(
          configuration: JSONSerialization.data(withJSONObject: copy))
      }
    }
    refusal { $0["jangtq"] = ["version": 1, "packing": "lsb-bitstream",
      "scale_dtype": "float16", "codebook_family": "odd-cubic",
      "rotation": "hadamard32",
      "codebooks": (self.janghHeader()["codebooks"] as! [String: Any])] }
    refusal {
      var header = self.janghHeader()
      header["packing"] = "bitstream"
      $0["jangtq"] = header
    }
    refusal {
      var header = self.janghHeader()
      header["codebook_family"] = "cubic"
      $0["jangtq"] = header
    }
    refusal {
      var header = self.janghHeader()
      header["codebooks"] = [
        "2": ["alpha": 0.893, "beta": 0.05065, "levels": [0.0, 1.0, 2.0, 3.0]]
      ]
      $0["jangtq"] = header
    }
    refusal { $0["quantization"] = ["model.layers.1.mlp.switch_mlp.gate_proj": [
      "mode": "jangtq2", "bits": 2, "rotation": "hadamard32"
    ]] }
  }

  @Test func janghAdmissionRequiresExactRoutedCoverage() async throws {
    await NativeNaiveN05ArchitectureRegistration.register()
    let complete = try janghData()
    let model = try await LLMTypeRegistry.shared.createModel(
      configuration: complete, modelType: "naive_n05_flash")
    let keys = Set(model.parameters().flattened().map(\.0))
    #expect(keys.contains("model.layers.1.mlp.switch_mlp.gate_proj.tq2_packed"))
    #expect(keys.contains("model.layers.1.mlp.switch_mlp.down_proj.tq2_scales"))
    #expect(keys.contains("model.layers.1.mlp.gate.weight"))
    #expect(keys.contains("model.layers.0.mlp.gate_proj.weight"))
    #expect(keys.contains("model.layers.0.self_attn.indexer.wq.weight"))

    let partial = try janghData(layer: 0)
    await #expect(throws: CoreFailure.self) {
      try await LLMTypeRegistry.shared.createModel(
        configuration: partial, modelType: "naive_n05_flash")
    }
  }

  @Test func registrationAndReadinessAcceptOnlyThisFamily() async throws {
    await NativeNaiveN05ArchitectureRegistration.register()
    let accepted = await NativeModelReadiness.assess(try data(), hasProcessor: false)
    #expect(accepted.loader == .language)
    #expect(accepted.canChat)
    let refused = await NativeModelReadiness.assess(
      try data(["model_type": "naive_n05_other"]), hasProcessor: false)
    #expect(refused.loader == nil)
    #expect(refused.reason.contains("does not yet implement"))
    #expect(refused.reason.contains("renaming"))
  }

  @Test func hybridGeometryPricesWindowLayersSeparately() throws {
    let geometry = try KVCacheGeometry(config: try JSONSerialization.jsonObject(with: data()) as! [String: Any])
    #expect(geometry.fullAttentionLayers == 1)
    #expect(geometry.slidingLayers == 1)
    #expect(geometry.slidingWindow == 16)
    #expect(geometry.windowLayerBytesPerToken == 4 * 2 * 64)
    #expect(geometry.layerBytesPerToken == 4 * 1 * 64)
    #expect(geometry.kvBytesPerToken == geometry.layerBytesPerToken)
  }

  // MARK: - Directory preflight

  private func writeFixture(
    directory: URL, shardHeader: [[String: Any]], index: [String: String],
    extraShardTensors: [String: [String: Any]] = [:], legacyTensor: Bool = false
  ) throws {
    var tensors: [String: Any] = [:]
    for entry in shardHeader {
      tensors[entry["name"] as! String] = [
        "dtype": entry["dtype"] as! String,
        "shape": entry["shape"] as! [Int],
        "data_offsets": entry["data_offsets"] as! [Int],
      ]
    }
    for (name, entry) in extraShardTensors { tensors[name] = entry }
    if legacyTensor {
      tensors["model.layers.1.mlp.switch_mlp.gate_proj.weight"] = [
        "dtype": "F16", "shape": [64, 128], "data_offsets": [900_000, 916_384]
      ]
    }
    let header = try JSONSerialization.data(withJSONObject: tensors)
    var bytes = Data()
    var length = UInt64(header.count).littleEndian
    withUnsafeBytes(of: &length) { bytes.append(contentsOf: $0) }
    bytes.append(header)
    try bytes.write(to: directory.appendingPathComponent("model-00001-of-00001.safetensors"))
    let indexData = try JSONSerialization.data(withJSONObject: ["weight_map": index])
    try indexData.write(to: directory.appendingPathComponent("model.safetensors.index.json"))
  }

  private func bankFixture() -> (shard: [[String: Any]], index: [String: String]) {
    func packed(_ role: String, shape: [Int], start: Int) -> [String: Any] {
      let bytes = shape.reduce(4) { $0 * $1 }
      return [
        "name": "model.layers.1.mlp.switch_mlp.\(role).tq2_packed",
        "dtype": "U32", "shape": shape, "data_offsets": [start, start + bytes],
      ]
    }
    func scales(_ role: String, shape: [Int], start: Int) -> [String: Any] {
      let bytes = shape.reduce(2) { $0 * $1 }
      return [
        "name": "model.layers.1.mlp.switch_mlp.\(role).tq2_scales",
        "dtype": "F16", "shape": shape, "data_offsets": [start, start + bytes],
      ]
    }
    let shard = [
      packed("gate_proj", shape: [4, 64, 8], start: 0),
      scales("gate_proj", shape: [4, 64], start: 8192),
      packed("up_proj", shape: [4, 64, 8], start: 8704),
      scales("up_proj", shape: [4, 64], start: 16896),
      packed("down_proj", shape: [4, 128, 4], start: 17408),
      scales("down_proj", shape: [4, 128], start: 25600),
    ]
    var index: [String: String] = [:]
    for entry in shard {
      index[entry["name"] as! String] = "model-00001-of-00001.safetensors"
    }
    return (shard, index)
  }

  @Test func preflightAdmitsExactBanksAndRefusesMismatches() throws {
    let fixture = bankFixture()
    let directory = FileManager.default.temporaryDirectory
      .appendingPathComponent("orvlet-naive-preflight-\(UUID().uuidString)")
    try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: directory) }
    try janghData().write(to: directory.appendingPathComponent("config.json"))
    try writeFixture(
      directory: directory, shardHeader: fixture.shard, index: fixture.index)
    try NativeNaiveN05Preflight.inspect(directory: directory)

    try writeFixture(
      directory: directory, shardHeader: fixture.shard, index: fixture.index,
      legacyTensor: true)
    #expect(throws: CoreFailure.self) {
      try NativeNaiveN05Preflight.inspect(directory: directory)
    }

    var wrong = fixture.shard
    wrong[0] = [
      "name": "model.layers.1.mlp.switch_mlp.gate_proj.tq2_packed",
      "dtype": "F32", "shape": [4, 64, 8], "data_offsets": [0, 8192],
    ]
    try writeFixture(directory: directory, shardHeader: wrong, index: fixture.index)
    #expect(throws: CoreFailure.self) {
      try NativeNaiveN05Preflight.inspect(directory: directory)
    }

    let partial = fixture.shard.dropLast()
    try writeFixture(
      directory: directory, shardHeader: Array(partial), index: fixture.index)
    #expect(throws: CoreFailure.self) {
      try NativeNaiveN05Preflight.inspect(directory: directory)
    }
  }
}
