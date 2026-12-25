// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import MLXLLM
import MLXLMCommon
import MLXNN
import Testing
@testable import OrvletEngine

/// Deterministic in-memory PLE rows for synthetic forwards.
private final class PLETableFixture: NativeQwen4ExpPLESource, @unchecked Sendable {
  let rowCount: Int64
  let rowDimensions: Int
  init(rows: Int64, width: Int) {
    rowCount = rows
    rowDimensions = width
  }
  func gather(_ rows: [Int64]) throws -> [Float] {
    rows.flatMap { row in
      (0..<rowDimensions).map { Float(sin(Double(row) * 0.37 + Double($0) * 0.11)) * 0.5 }
    }
  }
}

@Suite(.serialized)
struct NativeQwen4ExpTests {
  init() { MetalLibraryAnchor.register }

  // A geometry-faithful miniature of the official Qwen3.8-Flash-Next config.
  private func root(text changes: [String: Any] = [:], root rootChanges: [String: Any] = [:],
    removing: [String] = []) -> [String: Any]
  {
    var text: [String: Any] = [
      "model_type": "qwen4_exp_text", "dtype": "float32", "mamba_ssm_dtype": "float32",
      "hidden_size": 64, "num_hidden_layers": 2, "num_attention_heads": 4,
      "num_key_value_heads": 2, "head_dim": 16, "linear_num_key_heads": 2,
      "linear_num_value_heads": 4, "linear_key_head_dim": 32, "linear_value_head_dim": 16,
      "linear_conv_kernel_dim": 4, "num_experts": 8, "num_experts_per_tok": 2,
      "moe_intermediate_size": 32, "shared_expert_intermediate_size": 32,
      "rms_norm_eps": 1e-6, "vocab_size": 64, "max_position_embeddings": 4096,
      "hc_count": 4, "hc_lowrank": 8,
      "layer_types": ["linear_attention", "full_attention"],
      "ple_layer_ids": [1], "ple_embed_dim": 64, "ple_conv_kernel_size": 3, "ngram_size": 3,
      "heads_per_ngram": 2, "ngram_vocab_size_base": 101,
      "make_ngram_vocab_size_divisible_by": 128, "split_ngram_parts": 2, "seed": 1234,
      "indexer_n_heads": 2, "indexer_kv_heads": 1, "indexer_head_dim": 16,
      "indexer_budget": 8, "indexer_compress_ratio": 4, "output_gate_type": "sigmoid",
      "eos_token_id": 7, "mtp_num_hidden_layers": 1,
      "rope_parameters": [
        "rope_type": "default", "rope_theta": 10_000, "partial_rotary_factor": 0.5,
        "mrope_section": [2, 1, 1], "mrope_interleaved": true,
      ],
    ]
    text.merge(changes) { _, new in new }
    for key in removing { text.removeValue(forKey: key) }
    var config: [String: Any] = [
      "model_type": "qwen4_exp", "architectures": ["Qwen4ExpForConditionalGeneration"],
      "tie_word_embeddings": false, "text_config": text,
      "vision_config": ["model_type": "qwen4_exp", "depth": 2, "hidden_size": 32],
    ]
    config.merge(rootChanges) { _, new in new }
    return config
  }

  private func data(_ object: [String: Any]) throws -> Data {
    try JSONSerialization.data(withJSONObject: object, options: [.sortedKeys])
  }

  private func contract(_ object: [String: Any]) throws -> NativeQwen4ExpContract {
    try NativeQwen4ExpContract(data: data(object))
  }

  private func fixtureTables(_ c: NativeQwen4ExpContract) -> [Int: any NativeQwen4ExpPLESource] {
    guard let ple = c.ple else { return [:] }
    var tables: [Int: any NativeQwen4ExpPLESource] = [:]
    for (slot, layer) in ple.decoderLayers.enumerated() {
      let layout = NativeQwen4ExpPLELayout(ple, vocabulary: c.vocabularySize, pleIndex: slot)
      tables[layer] = PLETableFixture(rows: layout.paddedRows, width: ple.rowDimensions)
    }
    return tables
  }

  // MARK: - Contract

  @Test func contractDecodesReviewedGeometry() throws {
    let c = try contract(root())
    #expect(c.namespace == .flat)
    #expect(c.layerKinds == [.linear, .sparse])
    #expect(c.rotaryDimensions == 8)
    #expect(c.ropeTheta == 10_000)
    #expect(c.linear.convolutionWidth == 2 * 2 * 32 + 4 * 16)
    #expect(c.hyperWidth == 256)
    #expect(c.indexer.blockTopK == 2)
    #expect(c.normShift == 1)
    #expect(c.computeType == .float32)
    #expect(c.gateActivation == .sigmoid)
    #expect(c.mtpLayers == 1)
    let ple = try #require(c.ple)
    #expect(ple.decoderLayers == [0])
    #expect(ple.heads == 4)
    #expect(ple.rowDimensions == 16)
    #expect(ple.stateLength == 6)
    #expect(ple.eos == 7)
    let layout = NativeQwen4ExpPLELayout(ple, vocabulary: 64, pleIndex: 0)
    #expect(layout.sizes == [101, 103, 107, 109])
    #expect(layout.offsets == [0, 101, 204, 311])
    #expect(layout.paddedRows == 512)
    // A JANG pack that already applied the norm shift declares it.
    let applied = try contract(root(root: ["jang_config": ["norm_convention": "runtime_plus1_applied"]]))
    #expect(applied.normShift == 0)
    // Null seed keeps the reference default; no PLE layers disable the table.
    #expect(try contract(root(text: ["seed": NSNull()])).ple?.seed == 1234)
    #expect(try contract(root(text: ["ple_layer_ids": [Int]()])).ple == nil)
  }

  @Test func contractRefusesUnreviewedVariantsBeforeAllocation() throws {
    let text: [[String: Any]] = [
      ["model_type": "qwen3_5_text"],
      ["tie_word_embeddings": true],
      ["rope_parameters": ["rope_type": "llama3", "rope_theta": 10_000, "partial_rotary_factor": 0.5, "factor": 4.0]],
      ["rope_parameters": ["rope_type": "longrope", "rope_theta": 10_000, "partial_rotary_factor": 0.5]],
      ["rope_parameters": ["rope_type": "yarn", "rope_theta": 10_000, "partial_rotary_factor": 0.5]],
      ["rope_parameters": ["rope_type": "yarn", "rope_theta": 10_000, "partial_rotary_factor": 0.5, "factor": 0.5]],
      ["rope_parameters": ["rope_type": "yarn", "rope_theta": 10_000, "partial_rotary_factor": 0.5, "factor": 4.0, "low_freq_factor": 1.0]],
      ["rope_parameters": ["rope_type": "default", "rope_theta": 10_000, "partial_rotary_factor": 0.5, "mrope_section": [3, 1, 1]]],
      ["rope_scaling": ["type": "linear", "factor": 2.0]],
      ["partial_rotary_factor": 0.25],
      ["indexer_kv_heads": 2],
      ["indexer_budget": 10],
      ["indexer_head_dim": 4],
      ["output_gate_type": "gelu"],
      ["hidden_act": "gelu"],
      ["attention_bias": true],
      ["ple_layer_ids": [2]],
      ["ple_layer_ids": [1, 1]],
      ["ple_embed_dim": 30],
      ["ple_storage": ["manifest": "table.json"]],
      ["mamba_ssm_dtype": "bfloat16"],
      ["dtype": "float8"],
      ["layer_types": ["linear_attention"]],
      ["layer_types": ["linear_attention", "sliding_attention"]],
      ["num_experts_per_tok": 9],
      ["num_key_value_heads": 3],
      ["linear_num_value_heads": 3],
      ["hc_count": 1],
      ["weight_format": "mxtq"],
      ["quantization": ["bits": 4, "group_size": 64]],
    ]
    for changes in text {
      #expect(throws: CoreFailure.self) { try contract(root(text: changes)) }
    }
    let removals = [["ple_layer_ids"], ["eos_token_id"], ["model_type"], ["vocab_size"]]
    for keys in removals {
      #expect(throws: CoreFailure.self) { try contract(root(removing: keys)) }
    }
    let roots: [[String: Any]] = [
      ["model_type": "qwen3_5"],
      ["architectures": ["Qwen3_5ForConditionalGeneration"]],
      // Engine-specific packs: malformed EXL3 declarations, unread table
      // widths and table locations.
      ["expert_quant": ["format": "exl3", "k": 4]],
      ["expert_quant": ["format": "awq", "k": 4, "codebook": "mcg"]],
      ["ngram_table": ["file": "ngram_table.bin", "bits": 4, "group_size": 64]],
      ["ngram_table": ["file": "../ngram_table.bin", "bits": 16, "group_size": 0]],
      ["quantization_config": ["quant_method": "fp8"]],
      ["jang_config": ["norm_convention": "mystery"]],
      ["quantization": [
        "bits": 4, "group_size": 64,
        "language_model.layers.0.mlp.gate": ["bits": 8, "group_size": 64],
        "language_model.model.layers.1.mlp.gate": ["bits": 8, "group_size": 64],
      ]],
      ["quantization": ["bits": 4, "group_size": 64, "model.language_model.layers.0.mlp.gate": ["bits": 8, "group_size": 64]]],
    ]
    for changes in roots {
      #expect(throws: CoreFailure.self) { try contract(root(root: changes)) }
    }
  }

  // MARK: - Hashing

  /// Goldens from the MIT Osaurus vmlx-swift Qwen4ExpNGramHashTests, computed
  /// there by running the mlx-vlm reference integer helpers.
  @Test func nGramHashMatchesReferenceGoldens() {
    #expect(NativeQwen4ExpNGramHash.splitmix64(0) == 16_294_208_416_658_607_535)
    #expect(NativeQwen4ExpNGramHash.splitmix64(12345) == 2_454_886_589_211_414_944)
    #expect(NativeQwen4ExpNGramHash.layerMultipliers(vocabulary: 152_064, ngram: 4, pleIndex: 0, seed: 42)
      == [27_654_209_115_627, 49_074_646_729_357, 4_153_004_413_633, 4_742_919_160_989])
    #expect(NativeQwen4ExpNGramHash.layerMultipliers(vocabulary: 152_064, ngram: 4, pleIndex: 2, seed: 42)
      == [17_966_118_997_155, 21_276_791_440_793, 47_673_772_944_719, 38_069_068_554_069])
    #expect(NativeQwen4ExpNGramHash.primes(after: 99_999, count: 1) == [100_003])
    #expect(NativeQwen4ExpNGramHash.primes(after: 99_999, count: 5).last == 100_057)
    let wide = NativeQwen4ExpNGramHash.headLayout(heads: 3, pleIndex: 0, base: 100_000)
    #expect(wide.sizes == [100_003, 100_019, 100_043])
    #expect(wide.offsets == [0, 100_003, 200_022])
    #expect(wide.total == 300_065)

    let multipliers = NativeQwen4ExpNGramHash.layerMultipliers(vocabulary: 1000, ngram: 3, pleIndex: 0, seed: 1234)
    #expect(multipliers == [5_159_850_018_220_775, 4_902_196_785_138_501, 6_891_410_296_393_783])
    let layout = NativeQwen4ExpNGramHash.headLayout(heads: 4, pleIndex: 0, base: 101)
    // Prefill from an EOS-filled context with an EOS mid-sequence.
    let rows = NativeQwen4ExpNGramHash.rows(
      history: [[7, 7, 5, 9, 7, 3, 4, 11]], length: 6, multipliers: multipliers,
      sizes: layout.sizes, offsets: layout.offsets, ngram: 3, headsPerNgram: 2, eos: 7)
    #expect(rows == [84, 118, 291, 394, 56, 175, 222, 355, 70, 184, 303, 312,
      33, 159, 204, 416, 59, 101, 259, 377, 9, 110, 281, 416])
    // Decode step with carried context.
    let decode = NativeQwen4ExpNGramHash.rows(
      history: [[4, 11, 12]], length: 1, multipliers: multipliers, sizes: layout.sizes,
      offsets: layout.offsets, ngram: 3, headsPerNgram: 2, eos: 7)
    #expect(decode == [69, 183, 308, 389])
  }

  // MARK: - Weights

  @Test func modelExposesCanonicalCheckpointPaths() throws {
    let c = try contract(root())
    let model = try NativeQwen4ExpModel(c, tables: fixtureTables(c))
    let keys = Set(model.parameters().flattened().map(\.0))
    for key in [
      "language_model.embed_tokens.weight",
      "language_model.layers.0.linear_attn.in_proj_qkv.weight",
      "language_model.layers.0.linear_attn.in_proj_z.weight",
      "language_model.layers.0.linear_attn.in_proj_b.weight",
      "language_model.layers.0.linear_attn.in_proj_a.weight",
      "language_model.layers.0.linear_attn.conv1d.weight",
      "language_model.layers.0.linear_attn.A_log",
      "language_model.layers.0.linear_attn.dt_bias",
      "language_model.layers.0.linear_attn.norm.weight",
      "language_model.layers.0.linear_attn.out_proj.weight",
      "language_model.layers.0.ple.key_proj.weight",
      "language_model.layers.0.ple.value_proj.weight",
      "language_model.layers.0.ple.norm_key.weight",
      "language_model.layers.0.ple.norm_query.weight",
      "language_model.layers.0.ple.norm_conv.weight",
      "language_model.layers.0.ple.conv1d_weight",
      "language_model.layers.1.self_attn.q_proj.weight",
      "language_model.layers.1.self_attn.k_norm.weight",
      "language_model.layers.1.self_attn.indexer.index_qk_proj.weight",
      "language_model.layers.1.self_attn.indexer.q_layernorm.weight",
      "language_model.layers.1.self_attn.indexer.k_layernorm.weight",
      "language_model.layers.1.mlp.gate.weight",
      "language_model.layers.1.mlp.switch_mlp.gate_proj.weight",
      "language_model.layers.1.mlp.switch_mlp.down_proj.weight",
      "language_model.layers.1.mlp.shared_expert.up_proj.weight",
      "language_model.layers.1.mlp.shared_expert_gate.weight",
      "language_model.layers.1.attn_hyper_connection.hc_norm.weight",
      "language_model.layers.1.attn_hyper_connection.input_mix_weight_down.weight",
      "language_model.layers.1.mlp_hyper_connection.block_inject_weight.weight",
      "language_model.hyper_connection_mixer.input_mix_weight_up.weight",
      "lm_head.weight",
    ] {
      #expect(keys.contains(key), "missing \(key)")
    }
    #expect(!keys.contains("language_model.hyper_connection_mixer.block_inject_weight.weight"))
    #expect(!keys.contains("language_model.layers.1.ple.key_proj.weight"))
    #expect(!keys.contains(where: { $0.contains("mtp") || $0.contains("visual") || $0.contains("ngram") }))

    // mlx-vlm conversions name their modules language_model.model.*.
    let nested = try contract(root(root: ["quantization": [
      "bits": 8, "group_size": 64, "language_model.model.layers.0.linear_attn.in_proj_a": ["bits": 8, "group_size": 128],
    ]]))
    #expect(nested.namespace == .nested)
    let nestedKeys = Set(try NativeQwen4ExpModel(nested, tables: fixtureTables(nested)).parameters().flattened().map(\.0))
    #expect(nestedKeys.contains("language_model.model.embed_tokens.weight"))
    #expect(nestedKeys.contains("language_model.model.layers.1.self_attn.indexer.index_qk_proj.weight"))
    #expect(nestedKeys.contains("language_model.lm_head.weight"))
    #expect(!nestedKeys.contains("lm_head.weight"))
  }

  @Test func sanitizeMapsCheckpointSpellingsAndDropsUnbuiltTowers() throws {
    let c = try contract(root())
    let model = try NativeQwen4ExpModel(c, tables: fixtureTables(c))
    let z = { (shape: [Int]) in MLXArray.zeros(shape, dtype: .float32) }
    let gateUp = (0..<(8 * 64 * 64)).map { Float($0) }
    let sanitized = model.sanitize(weights: [
      "model.language_model.embed_tokens.weight": z([64, 64]),
      "language_model.model.layers.0.linear_attn.A_log": z([4]),
      "model.language_model.layers.0.linear_attn.conv1d.weight": z([192, 1, 4]),
      "model.language_model.layers.0.ple.conv1d.weight": z([256, 1, 3]),
      "language_model.layers.0.ple.ple_embedding.key_proj.weight": z([256, 64]),
      "model.language_model.layers.0.ple.ple_embedding.ngram_embedding.shard_0.weight": z([256, 16]),
      "language_model.model.layers.0.ple.ple_embedding.layer_multipliers": z([3]),
      "language_model.layers.0.ple.ngram_heads_offsets": z([4]),
      "model.visual.blocks.0.attn.qkv.weight": z([4]),
      "visual.patch_embed.proj.weight": z([4]),
      "vision_tower.blocks.0.norm.weight": z([4]),
      "mtp.layers.0.mlp.gate.weight": z([4]),
      "model.mtp.fc.weight": z([4]),
      "language_model.mtp.layers.0.self_attn.q_proj.weight": z([4]),
      "language_model.lm_head.weight": z([64, 64]),
      "model.layers.1.mlp.switch_mlp.gate_proj.tq2_packed": MLXArray.zeros([8, 32, 4], dtype: .uint32),
      "model.language_model.layers.1.mlp.experts.gate_up_proj": MLXArray(gateUp, [8, 64, 64]),
      "model.language_model.layers.1.mlp.experts.down_proj": z([8, 64, 32]),
      "unrelated.tensor": z([1]),
    ])
    #expect(sanitized["language_model.embed_tokens.weight"] != nil)
    #expect(sanitized["language_model.layers.0.linear_attn.A_log"] != nil)
    #expect(sanitized["language_model.layers.0.linear_attn.conv1d.weight"]?.shape == [192, 4, 1])
    #expect(sanitized["language_model.layers.0.ple.conv1d_weight"]?.shape == [256, 3])
    #expect(sanitized["language_model.layers.0.ple.key_proj.weight"] != nil)
    #expect(sanitized["lm_head.weight"] != nil)
    #expect(sanitized["language_model.layers.1.mlp.switch_mlp.gate_proj.tq2_packed"] != nil)
    let gate = try #require(sanitized["language_model.layers.1.mlp.switch_mlp.gate_proj.weight"])
    let up = try #require(sanitized["language_model.layers.1.mlp.switch_mlp.up_proj.weight"])
    #expect(gate.shape == [8, 32, 64])
    #expect(up[0, 0, 0].item(Float.self) == 32 * 64)
    #expect(sanitized["language_model.layers.1.mlp.switch_mlp.down_proj.weight"]?.shape == [8, 64, 32])
    #expect(sanitized["unrelated.tensor"] != nil)
    #expect(!sanitized.keys.contains(where: {
      $0.contains("mtp") || $0.contains("visual") || $0.contains("vision_tower")
        || $0.contains("ngram") || $0.contains("multipliers")
    }))
    #expect(sanitized.count == 11)

    let nested = try contract(root(root: ["quantization": [
      "bits": 8, "group_size": 64, "language_model.lm_head": ["bits": 8, "group_size": 128],
    ]]))
    let nestedModel = try NativeQwen4ExpModel(nested, tables: fixtureTables(nested))
    let mapped = nestedModel.sanitize(weights: [
      "model.language_model.layers.0.linear_attn.A_log": z([4]), "lm_head.weight": z([64, 64]),
    ])
    #expect(mapped["language_model.model.layers.0.linear_attn.A_log"] != nil)
    #expect(mapped["language_model.lm_head.weight"] != nil)
  }

  // MARK: - Registration

  @Test func registrationAndReadinessAdmitOnlyThisFamily() async throws {
    await NativeQwen4ExpArchitectureRegistration.register()
    // A vision_config plus processor selects the vision loader (the tower is
    // validated when it loads); without processor files the text loader.
    let accepted = await NativeModelReadiness.assess(try data(root()), hasProcessor: true)
    #expect(accepted.loader == .vision)
    #expect(accepted.canChat)
    #expect(await NativeModelReadiness.assess(try data(root()), hasProcessor: false).loader == .language)
    let refused = await NativeModelReadiness.assess(
      try data(root(root: ["model_type": "qwen4_exp_next"])), hasProcessor: false)
    #expect(refused.loader == nil)

    // A PLE table is file-backed: without an admitted folder the creator refuses.
    let pleData = try data(root())
    await #expect(throws: CoreFailure.self) {
      try await LLMTypeRegistry.shared.createModel(configuration: pleData, modelType: "qwen4_exp")
    }
    let plain = try data(root(text: ["ple_layer_ids": [Int]()]))
    let created = try await LLMTypeRegistry.shared.createModel(configuration: plain, modelType: "qwen4_exp")
    #expect(created is NativeQwen4ExpModel)
    #expect(created.toolCallFormat == .xmlFunction)
    #expect(created.reasoningConfig?.promptStrategy == .templateFlag(key: "enable_thinking", defaultOn: true))

    // With an admitted bundle the same creator builds the PLE model; a bundle
    // admitted for other config bytes is stale and refused.
    let c = try contract(root())
    let bundle = NativeQwen4ExpPreparedBundle(
      configurationDigest: NativeQwen4ExpPreparedBundle.digest(pleData), sidecar: nil,
      tables: fixtureTables(c))
    let built = try await NativeQwen4ExpPreflight.$prepared.withValue(bundle) {
      let model = try await LLMTypeRegistry.shared.createModel(configuration: pleData, modelType: "qwen4_exp")
      return model is NativeQwen4ExpModel
    }
    #expect(built)
    let stale = NativeQwen4ExpPreparedBundle(
      configurationDigest: NativeQwen4ExpPreparedBundle.digest(plain), sidecar: nil, tables: fixtureTables(c))
    #expect(throws: CoreFailure.self) {
      try NativeQwen4ExpModel.make(configuration: pleData, prepared: stale)
    }
  }

  @Test func mediaInputIsRefused() throws {
    let c = try contract(root(text: ["ple_layer_ids": [Int]()]))
    let model = try NativeQwen4ExpModel(c)
    let input = LMInput(
      text: .init(tokens: MLXArray([Int32(1), 2])),
      image: .init(pixels: MLXArray.zeros([1, 3, 4, 4])))
    #expect(throws: CoreFailure.self) {
      _ = try model.prepare(input, cache: try model.newCache(parameters: nil), state: nil, prefill: .init())
    }
  }

  // MARK: - JANGH2 banks

  private func oddCubicLevels(bits: Int, alpha: Double, beta: Double) -> [Double] {
    (0..<(1 << bits)).map { index in
      let u = Double(index) - Double((1 << bits) - 1) / 2
      return u * (alpha + beta * u * u)
    }
  }

  private func janghRoot(layers: [Int] = [0, 1], ple: Bool = false) -> [String: Any] {
    let alpha = 0.893, beta = 0.05065
    var quantization: [String: Any] = ["group_size": 64, "bits": 8]
    for layer in layers {
      for role in ["gate_proj", "up_proj", "down_proj"] {
        quantization["model.layers.\(layer).mlp.switch_mlp.\(role)"] = [
          "mode": "jangtq2", "bits": 2, "rotation": "hadamard32",
        ]
      }
    }
    return root(
      text: ple ? [:] : ["ple_layer_ids": [Int]()],
      root: [
        "quantization": quantization, "quantization_config": quantization,
        "jangtq": [
          "version": 2, "packing": "lsb-bitstream", "scale_dtype": "float16",
          "codebook_family": "odd-cubic", "rotation": "hadamard32",
          "codebooks": ["2": ["alpha": alpha, "beta": beta, "levels": oddCubicLevels(bits: 2, alpha: alpha, beta: beta)]],
        ],
      ])
  }

  @Test func janghBanksMustCoverEveryDecoderLayer() throws {
    let model = try NativeQwen4ExpModel.make(configuration: data(janghRoot()), prepared: nil)
    let keys = Set(model.parameters().flattened().map(\.0))
    #expect(keys.contains("language_model.layers.0.mlp.switch_mlp.gate_proj.tq2_packed"))
    #expect(keys.contains("language_model.layers.1.mlp.switch_mlp.down_proj.tq2_scales"))
    #expect(!keys.contains("language_model.layers.1.mlp.switch_mlp.down_proj.weight"))
    #expect(keys.contains("language_model.layers.1.mlp.shared_expert.gate_proj.weight"))
    #expect(throws: CoreFailure.self) {
      try NativeQwen4ExpModel.make(configuration: data(janghRoot(layers: [1])), prepared: nil)
    }
  }

  // MARK: - Directory preflight

  private struct TensorBytes {
    let name: String
    let dtype: String
    let shape: [Int]
    let bytes: Data
  }

  private func writeSafetensors(_ url: URL, _ tensors: [TensorBytes], payload: Bool = true) throws {
    var header: [String: Any] = [:]
    var body = Data()
    for tensor in tensors {
      header[tensor.name] = [
        "dtype": tensor.dtype, "shape": tensor.shape,
        "data_offsets": [body.count, body.count + tensor.bytes.count],
      ]
      body.append(tensor.bytes)
    }
    var json = try JSONSerialization.data(withJSONObject: header, options: [.sortedKeys])
    while json.count % 8 != 0 { json.append(0x20) }
    var length = UInt64(json.count).littleEndian
    var file = Data(bytes: &length, count: 8)
    file.append(json)
    if payload { file.append(body) }
    try file.write(to: url)
  }

  private func bytes<T>(_ values: [T]) -> Data { values.withUnsafeBytes { Data($0) } }

  /// Two 256-row shards of 16-wide rows: shard 0 MLX affine 4-bit (group 8,
  /// F16 metadata), shard 1 unquantized BF16.
  private func writePLETable(_ directory: URL, rows: Int = 256) throws -> (index: [String: String], expected: (Int64) -> [Float]) {
    let width = 16, groups = 2
    func code(_ r: Int, _ c: Int) -> UInt32 { UInt32((r * 7 + c * 3) % 16) }
    func scale(_ r: Int) -> Float16 { Float16(0.02 + Float(r % 13) * 0.001) }
    func bias(_ g: Int) -> Float16 { Float16(-0.1 + Float(g) * 0.01) }
    var words: [UInt32] = []
    for r in 0..<rows {
      for w in 0..<2 {
        var word: UInt32 = 0
        for i in 0..<8 { word |= code(r, w * 8 + i) << UInt32(4 * i) }
        words.append(word)
      }
    }
    let scales = (0..<rows).flatMap { r in (0..<groups).map { _ in scale(r) } }
    let biases = (0..<rows).flatMap { _ in (0..<groups).map { bias($0) } }
    func bf16(_ r: Int, _ c: Int) -> UInt16 {
      UInt16((Float(r) * 0.01 - 1 + Float(c) * 0.001).bitPattern >> 16)
    }
    let plain = (0..<rows).flatMap { r in (0..<width).map { bf16(r, $0) } }
    let base = "language_model.layers.0.ple.ngram_embedding.shards"
    try writeSafetensors(directory.appendingPathComponent("ple-00001.safetensors"), [
      TensorBytes(name: "\(base).0.weight", dtype: "U32", shape: [rows, 2], bytes: bytes(words)),
      TensorBytes(name: "\(base).0.scales", dtype: "F16", shape: [rows, groups], bytes: bytes(scales)),
      TensorBytes(name: "\(base).0.biases", dtype: "F16", shape: [rows, groups], bytes: bytes(biases)),
      TensorBytes(name: "\(base).1.weight", dtype: "BF16", shape: [rows, width], bytes: bytes(plain)),
    ])
    let index = Dictionary(uniqueKeysWithValues: ["0.weight", "0.scales", "0.biases", "1.weight"].map {
      ("\(base).\($0)", "ple-00001.safetensors")
    })
    let expected: (Int64) -> [Float] = { row in
      let r = Int(row)
      if r < rows {
        return (0..<width).map { c in Float(code(r, c)) * Float(scale(r)) + Float(bias(c / 8)) }
      }
      return (0..<width).map { c in Float(bitPattern: UInt32(bf16(r - rows, c)) << 16) }
    }
    return (index, expected)
  }

  @Test func preflightOpensThePLETableAndValidatesBanks() throws {
    let directory = FileManager.default.temporaryDirectory
      .appendingPathComponent("orvlet-qwen4exp-preflight-\(UUID().uuidString)")
    try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: directory) }
    let table = try writePLETable(directory)
    func writeIndex(_ map: [String: String]) throws {
      try JSONSerialization.data(withJSONObject: ["weight_map": map])
        .write(to: directory.appendingPathComponent("model.safetensors.index.json"))
    }
    let configData = try data(root())
    try configData.write(to: directory.appendingPathComponent("config.json"))
    try writeIndex(table.index)

    let bundle = try #require(try NativeQwen4ExpPreflight.inspect(directory: directory))
    #expect(bundle.configurationDigest == NativeQwen4ExpPreparedBundle.digest(configData))
    let source = try #require(bundle.tables[0])
    #expect(source.rowCount == 512)
    #expect(source.rowDimensions == 16)
    let rows: [Int64] = [0, 5, 255, 256, 300, 511, 5]
    let gathered = try source.gather(rows)
    let expected = rows.flatMap { table.expected($0) }
    #expect(gathered.count == expected.count)
    #expect(zip(gathered, expected).allSatisfy { abs($0 - $1) <= 1e-6 })
    let parallel = (0..<40).map { Int64($0 * 12) }
    #expect(try source.gather(parallel) == parallel.flatMap { table.expected($0) })
    #expect(throws: CoreFailure.self) { try source.gather([512]) }
    // The admitted folder builds the PLE model through the registry creator.
    let model = try NativeQwen4ExpModel.make(configuration: configData, prepared: bundle)
    #expect(model.text.layers[0].ple != nil)

    // Shard coverage and row totals follow the configuration exactly.
    try data(root(text: ["split_ngram_parts": 3])).write(to: directory.appendingPathComponent("config.json"))
    #expect(throws: CoreFailure.self) { try NativeQwen4ExpPreflight.inspect(directory: directory) }
    try data(root(text: ["ngram_vocab_size_base": 401])).write(to: directory.appendingPathComponent("config.json"))
    #expect(throws: CoreFailure.self) { try NativeQwen4ExpPreflight.inspect(directory: directory) }
    try configData.write(to: directory.appendingPathComponent("config.json"))
    var missing = table.index
    missing.removeValue(forKey: "language_model.layers.0.ple.ngram_embedding.shards.0.biases")
    try writeIndex(missing)
    #expect(throws: CoreFailure.self) { try NativeQwen4ExpPreflight.inspect(directory: directory) }
    #expect(NativeQwen4ExpPLEFileTable.isTableTensor("model.language_model.layers.1.ple.ple_embedding.ngram_embedding.shard_7.weight"))
    #expect(NativeQwen4ExpPLEFileTable.isTableTensor("language_model.model.layers.1.ple.ple_embedding.ngram_embedding.shards.7.scales"))
    #expect(!NativeQwen4ExpPLEFileTable.isTableTensor("language_model.layers.1.ple.key_proj.weight"))

    // JANGH2 bank headers are cross-checked against the architecture.
    func banks(gateDType: String) throws {
      var tensors: [TensorBytes] = []
      for layer in 0..<2 {
        for role in ["gate_proj", "up_proj", "down_proj"] {
          let isDown = role == "down_proj"
          let rows = isDown ? 64 : 32, input = isDown ? 32 : 64
          let module = "model.layers.\(layer).mlp.switch_mlp.\(role)"
          tensors.append(TensorBytes(
            name: module + ".tq2_packed", dtype: layer == 0 && role == "gate_proj" ? gateDType : "U32",
            shape: [8, rows, input * 2 / 32], bytes: Data(count: 8 * rows * input * 2 / 8)))
          tensors.append(TensorBytes(
            name: module + ".tq2_scales", dtype: "F16", shape: [8, rows], bytes: Data(count: 8 * rows * 2)))
        }
      }
      try writeSafetensors(directory.appendingPathComponent("model-00001.safetensors"), tensors)
      var map = table.index
      for tensor in tensors { map[tensor.name] = "model-00001.safetensors" }
      try writeIndex(map)
    }
    let janghData = try data(janghRoot(ple: true))
    try janghData.write(to: directory.appendingPathComponent("config.json"))
    try banks(gateDType: "U32")
    let admitted = try #require(try NativeQwen4ExpPreflight.inspect(directory: directory))
    _ = try NativeQwen4ExpModel.make(configuration: janghData, prepared: admitted)
    try banks(gateDType: "F32")
    #expect(throws: CoreFailure.self) { try NativeQwen4ExpPreflight.inspect(directory: directory) }
  }

  // MARK: - Forward

  private func seededWeights(_ model: Module) -> [String: MLXArray] {
    var weights: [String: MLXArray] = [:]
    for (index, (key, tensor)) in model.parameters().flattened().enumerated() {
      if tensor.dtype == .uint32 {
        let words = (0..<tensor.size).map { UInt32(truncatingIfNeeded: ($0 &* 2_654_435_761) ^ (index &* 40_503)) }
        weights[key] = MLXArray(words, tensor.shape)
        continue
      }
      let values = (0..<tensor.size).map { Float(sin(Double(index * 7 + $0) * 0.13)) * 0.08 }
      var array = MLXArray(values, tensor.shape)
      if key.hasSuffix("tq2_scales") { array = abs(array) + 0.02 }
      weights[key] = tensor.dtype == array.dtype ? array : array.asType(tensor.dtype)
    }
    return weights
  }

  private func expectClose(_ got: MLXArray, _ want: MLXArray, tolerance: Float) {
    #expect(got.shape == want.shape)
    let a = got.asType(.float32).asArray(Float.self), b = want.asType(.float32).asArray(Float.self)
    var worst: Float = 0
    var finite = true
    for (x, y) in zip(a, b) {
      finite = finite && x.isFinite
      worst = max(worst, abs(x - y) / max(1, abs(y)))
    }
    #expect(finite)
    #expect(worst <= tolerance, "worst relative error \(worst)")
  }

  @Test func forwardWithCacheContinuationMatchesFullSequence() throws {
    let c = try contract(root())
    let model = try NativeQwen4ExpModel(c, tables: fixtureTables(c))
    try model.update(parameters: ModuleParameters.unflattened(seededWeights(model)), verify: .all)
    // An EOS (7) mid-sequence and at the first chunk boundary exercises PLE
    // segmentation; 24 keys put most queries on the sparse QSA path.
    let ids: [Int32] = [3, 11, 7, 25, 9, 40, 12, 14, 63, 2, 31, 8, 7, 19, 5, 44, 27, 7, 50, 1, 6, 33, 21, 9]
    let full = model(MLXArray(ids).reshaped(1, ids.count), cache: nil)
    eval(full)
    #expect(full.shape == [1, 24, 64])

    let cache = try model.newCache(parameters: nil)
    var outputs: [MLXArray] = []
    var start = 0
    for length in [13, 7] {
      outputs.append(model(MLXArray(Array(ids[start..<(start + length)])).reshaped(1, length), cache: cache))
      eval(outputs.last!)
      start += length
    }
    // Copied caches continue identically, including the derived pooled lane.
    let copied = cache.map { $0.copy() }
    let tail = MLXArray(Array(ids[20...])).reshaped(1, 4)
    let last = model(tail, cache: cache)
    let fromCopy = model(tail, cache: copied)
    eval(last, fromCopy)
    expectClose(fromCopy, last, tolerance: 0)
    outputs.append(last)
    #expect(cache.allSatisfy { $0.offset == 24 })
    expectClose(concatenated(outputs, axis: 1), full, tolerance: 2e-4)

    // Single-token decode matches the full forward too.
    let stepCache = try model.newCache(parameters: nil)
    _ = model(MLXArray(Array(ids[..<23])).reshaped(1, 23), cache: stepCache)
    let step = model(MLXArray([ids[23]]).reshaped(1, 1), cache: stepCache)
    eval(step)
    expectClose(step, full[0..., 23..., 0...], tolerance: 2e-4)

    // Trimming the QSA cache drops the derived lane and keeps the lanes paired.
    let qsa = try #require(cache[1] as? NativeQwen4ExpQSACache)
    #expect(qsa.state.count == 3)
    #expect(qsa.trim(4) == 4)
    #expect(qsa.offset == 20 && qsa.indexCount == 20)
  }

  /// Independent CPU oracle for the QSA selection rule: per query, the top
  /// `blockTopK` complete blocks by summed ReLU scores plus the incomplete
  /// tail; queries with too few complete blocks stay dense-causal.
  @Test func qsaMaskMatchesBruteForceSelection() throws {
    let heads = 2, width = 8, length = 5, past = 18, ratio = 4, topK = 2, keyLength = 23
    let blocks = keyLength / ratio
    let q = (0..<(heads * length * width)).map { Float(sin(Double($0) * 0.71 + 0.3)) }
    let p = (0..<(blocks * width)).map { Float(cos(Double($0) * 0.53 + 0.1)) }
    let mask = try #require(NativeQwen4ExpQSA.selectedTokenMask(
      query: MLXArray(q, [1, heads, length, width]), pooledKeys: MLXArray(p, [1, 1, blocks, width]),
      pastLength: past, compressRatio: ratio, blockTopK: topK, keyLength: keyLength))
    #expect(mask.shape == [1, 1, length, keyLength])
    let got = mask.asArray(Bool.self)
    for t in 0..<length {
      let end = past + t + 1, complete = end / ratio
      var allowed = Set(0..<end)
      if complete > topK {
        let scores = (0..<complete).map { n -> (Int, Float) in
          var total: Float = 0
          for h in 0..<heads {
            var dot: Float = 0
            for d in 0..<width { dot += q[(h * length + t) * width + d] * p[n * width + d] }
            total += max(dot, 0)
          }
          return (n, total)
        }
        let chosen = scores.sorted { $0.1 > $1.1 }.prefix(topK).map(\.0)
        allowed = Set(chosen.flatMap { ($0 * ratio)..<($0 * ratio + ratio) })
          .union((complete * ratio)..<end)
      }
      let row = (0..<keyLength).map { allowed.contains($0) }
      #expect(Array(got[(t * keyLength)..<((t + 1) * keyLength)]) == row, "query \(t)")
    }
    // Below the threshold no mask is built.
    #expect(NativeQwen4ExpQSA.selectedTokenMask(
      query: MLXArray(q, [1, heads, length, width]), pooledKeys: MLXArray(p, [1, 1, blocks, width])[0..., 0..., ..<2, 0...],
      pastLength: past, compressRatio: ratio, blockTopK: topK, keyLength: 8) == nil)
  }

  /// The sparse path changes attention only for queries past the block
  /// threshold, and the PLE table feeds the output.
  @Test func sparseAttentionAndPLEAreLiveInTheForward() throws {
    let ids: [Int32] = [3, 11, 7, 25, 9, 40, 12, 14, 63, 2, 31, 8, 7, 19, 5, 44, 27, 7, 50, 1]
    let tokens = MLXArray(ids).reshaped(1, ids.count)
    let sparse = try contract(root())
    let model = try NativeQwen4ExpModel(sparse, tables: fixtureTables(sparse))
    let weights = seededWeights(model)
    try model.update(parameters: ModuleParameters.unflattened(weights), verify: .all)
    let dense = try contract(root(text: ["indexer_budget": 4096]))
    let denseModel = try NativeQwen4ExpModel(dense, tables: fixtureTables(dense))
    try denseModel.update(parameters: ModuleParameters.unflattened(weights), verify: .all)
    let a = model(tokens, cache: nil), b = denseModel(tokens, cache: nil)
    eval(a, b)
    // Queries ending before 3 complete blocks (positions 0...10) stay dense.
    expectClose(a[0..., ..<11, 0...], b[0..., ..<11, 0...], tolerance: 1e-5)
    let late = abs(a[0..., 11..., 0...] - b[0..., 11..., 0...]).max().item(Float.self)
    #expect(late > 1e-3)
    // Dense chunks over a cached prefix use the bottom-right causal mode.
    let denseCache = try denseModel.newCache(parameters: nil)
    var chunks: [MLXArray] = []
    var start = 0
    for length in [5, 6, 9] {
      chunks.append(denseModel(tokens[0..., start..<(start + length)], cache: denseCache))
      start += length
    }
    expectClose(concatenated(chunks, axis: 1), b, tolerance: 2e-4)

    // Load-time derived norm weights leave the output unchanged, and a later
    // weight update invalidates them.
    try denseModel.prepare()
    let prepared = denseModel(tokens, cache: nil)
    eval(prepared)
    expectClose(prepared, b, tolerance: 0)
    let shifted = weights.mapValues { $0.dtype == .float32 ? $0 * 1.5 : $0 }
    try denseModel.update(parameters: ModuleParameters.unflattened(shifted), verify: .all)
    let fresh = try NativeQwen4ExpModel(dense, tables: fixtureTables(dense))
    try fresh.update(parameters: ModuleParameters.unflattened(shifted), verify: .all)
    let afterUpdate = denseModel(tokens, cache: nil), reference = fresh(tokens, cache: nil)
    eval(afterUpdate, reference)
    expectClose(afterUpdate, reference, tolerance: 0)

    let ple = try #require(sparse.ple)
    let layout = NativeQwen4ExpPLELayout(ple, vocabulary: sparse.vocabularySize, pleIndex: 0)
    final class Zero: NativeQwen4ExpPLESource, @unchecked Sendable {
      let rowCount: Int64, rowDimensions: Int
      init(_ rows: Int64, _ width: Int) { rowCount = rows; rowDimensions = width }
      func gather(_ rows: [Int64]) throws -> [Float] { [Float](repeating: 0, count: rows.count * rowDimensions) }
    }
    let zeroed = try NativeQwen4ExpModel(sparse, tables: [0: Zero(layout.paddedRows, ple.rowDimensions)])
    try zeroed.update(parameters: ModuleParameters.unflattened(weights), verify: .all)
    let c = zeroed(tokens, cache: nil)
    eval(c)
    #expect(abs(a - c).max().item(Float.self) > 1e-3)
  }

  @Test func janghBankForwardAgreesAcrossDecodeAndPrefillPaths() throws {
    let model = try NativeQwen4ExpModel.make(configuration: data(janghRoot()), prepared: nil)
    try model.update(parameters: ModuleParameters.unflattened(seededWeights(model)), verify: .all)
    let ids = (0..<40).map { Int32(($0 * 13 + 5) % 64) }
    // 40 tokens x 2 routes take the batched prefill bank path; the 8-token
    // continuation (16 dispatches) takes the fused decode kernels.
    let full = model(MLXArray(ids).reshaped(1, 40), cache: nil)
    let cache = try model.newCache(parameters: nil)
    let first = model(MLXArray(Array(ids[..<32])).reshaped(1, 32), cache: cache)
    let second = model(MLXArray(Array(ids[32...])).reshaped(1, 8), cache: cache)
    eval(full, first, second)
    expectClose(concatenated([first, second], axis: 1), full, tolerance: 2e-3)
  }

  // MARK: - Memory pricing

  @Test func cacheGeometryPricesIndexerLaneAndPLEState() throws {
    let config = root()
    let geometry = try KVCacheGeometry(config: config)
    #expect(geometry.fullAttentionLayers == 1)
    #expect(geometry.stateLayers == 1)
    #expect(geometry.layerBytesPerToken == 4 * 2 * 16)
    // Raw indexer key (16-bit) plus one derived pooled row per 4 tokens.
    #expect(geometry.compressedPoolBytesPerToken == UInt64(16 * 2 + 16 * 2 / 4))
    // Convolution history (kernel - 1 rows of the 16-bit qkv width) and the
    // F32 recurrent state per value head.
    let convolution: UInt64 = 3 * (2 * 2 * 32 + 4 * 16) * 2
    let recurrent: UInt64 = 4 * 16 * 32 * 4
    let gdn = convolution + recurrent
    // (kernel - 1) * ngram rows of the 16-bit hyper width, plus the int32 history.
    let pleRows: UInt64 = 2 * 3
    let ple: UInt64 = pleRows * 4 * 64 * 2 + 2 * 4
    #expect(geometry.stateBytesPerLayer == gdn + ple)
    #expect(geometry.cost(.float16).fixedBytes == gdn + ple)
    // Other families are unaffected by the branch.
    var other = config
    other["model_type"] = "qwen3_5"
    #expect(try KVCacheGeometry(config: other).compressedPoolBytesPerToken == 0)
  }
}
