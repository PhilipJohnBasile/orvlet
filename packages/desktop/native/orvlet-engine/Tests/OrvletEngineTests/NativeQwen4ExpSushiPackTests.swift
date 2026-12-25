// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import MLXLLM
import MLXLMCommon
import MLXNN
import Testing
@testable import OrvletEngine

/// Constant PLE rows; the real-header check never reads table bytes.
private final class ConstantPLETable: NativeQwen4ExpPLESource, @unchecked Sendable {
  let rowCount: Int64
  let rowDimensions: Int
  init(rows: Int64, width: Int) {
    rowCount = rows
    rowDimensions = width
  }
  func gather(_ rows: [Int64]) throws -> [Float] { [Float](repeating: 0.25, count: rows.count * rowDimensions) }
}

/// The sushi qwen4_exp path: YaRN rotary, the merged bf16 n-gram table, EXL3
/// routed experts in the model, and (opt-in, ORVLET_ENGINE_SUSHI_PACK_HEADERS)
/// the real Sushi-4bpw headers (specs/exl3-sushi-packs.md).
@Suite(.serialized)
struct NativeQwen4ExpSushiPackTests {
  init() { MetalLibraryAnchor.register }

  // MARK: - YaRN

  /// Reference values: transformers 5.15 `_compute_yarn_parameters`
  /// (modeling_rope_utils.py) transcribed in float64 for the Sushi pack's
  /// geometry (head_dim 256 x 0.25, theta 1e7, factor 4, original 262144);
  /// the correction range [14, 22] matches sushi@3fb7c409
  /// `tests/dump_qwen4_yarn_fixtures.py`.
  @Test func yarnSpectrumMatchesTransformersReference() throws {
    let yarn = NativeQwen4ExpContract.Rotary.YaRN(
      factor: 4, originalContext: 262_144, attentionFactor: nil, mscale: nil, mscaleAllDimensions: nil,
      betaFast: 32, betaSlow: 1, truncate: true)
    let rotary = NativeQwen4ExpContract.Rotary(dimensions: 64, theta: 10_000_000, yarn: yarn)
    let inverse = rotary.inverseFrequencies
    #expect(inverse.count == 32)
    let golden: [Int: Double] = [
      0: 1.0, 1: 0.6042963902381328, 13: 0.0014330125702369627, 14: 0.0008659643233600654,
      15: 0.0004742398226801046, 18: 7.217387404309113e-05, 21: 8.759770071179004e-06,
      22: 3.8498163151487305e-06, 23: 2.3264301023242476e-06, 31: 4.137042749857954e-08,
    ]
    for (index, value) in golden {
      #expect(abs(inverse[index] - value) <= 1e-12 * value, "pair \(index): \(inverse[index]) vs \(value)")
    }
    #expect(abs(rotary.attentionFactor - 1.138629436111989) < 1e-12)
    // Untruncated ramp, declared attention factor and the mscale ratio arm.
    let loose = NativeQwen4ExpContract.Rotary(
      dimensions: 64, theta: 10_000_000,
      yarn: .init(
        factor: 4, originalContext: 262_144, attentionFactor: nil, mscale: 1, mscaleAllDimensions: 1,
        betaFast: 32, betaSlow: 1, truncate: false))
    #expect(abs(loose.inverseFrequencies[15] - 0.0004800034895630895) <= 1e-12 * 0.00048)
    #expect(loose.attentionFactor == 1)
    let declared = NativeQwen4ExpContract.Rotary(
      dimensions: 64, theta: 10_000_000,
      yarn: .init(
        factor: 4, originalContext: 262_144, attentionFactor: 1.5, mscale: nil, mscaleAllDimensions: nil,
        betaFast: 32, betaSlow: 1, truncate: true))
    #expect(declared.attentionFactor == 1.5)
    // Default rotary keeps the plain spectrum.
    let plain = NativeQwen4ExpContract.Rotary(dimensions: 64, theta: 10_000_000, yarn: nil)
    #expect(plain.attentionFactor == 1 && plain.inverseFrequencies[1] == 1 / pow(10_000_000, 2.0 / 64))
  }

  /// The applied rotation agrees with the pinned mlx-swift-lm `YarnRoPE`
  /// (whose defaults mscale 1 / mscale_all_dim 0 give the same factor).
  @Test func yarnRotationMatchesPinnedMLXYarnRoPE() throws {
    let rotary = NativeQwen4ExpContract.Rotary(
      dimensions: 64, theta: 10_000_000,
      yarn: .init(
        factor: 4, originalContext: 262_144, attentionFactor: nil, mscale: nil, mscaleAllDimensions: nil,
        betaFast: 32, betaSlow: 1, truncate: true))
    let ours = NativeQwen4ExpTextRoPE(rotary)
    let reference = YarnRoPE(
      dimensions: 64, maxPositionEmbeddings: 1_048_576, base: 10_000_000, scalingFactor: 4,
      originalMaxPositionEmbeddings: 262_144)
    let x = MLXRandom.normal([1, 2, 5, 256], key: MLXRandom.key(3))
    // Small offsets only: at ~1e6 positions both F32 angle products differ
    // by the one-ulp period rounding (0.15 at 1e6), not by the spectrum.
    for offset in [0, 1, 7] {
      let a = ours(x, offset: offset), b = reference(x, offset: offset)
      #expect(abs(a - b).max().item(Float.self) < 1e-5, "offset \(offset)")
    }
    // The periods handed to the kernel are the reference spectrum, rounded once.
    let periods = try #require(ours.periods).asArray(Float.self)
    for (period, inverse) in zip(periods, rotary.inverseFrequencies) {
      #expect(abs(Double(period) * inverse - 1) < 1e-7)
    }
    // Unrotated tail dimensions are untouched.
    #expect(abs(ours(x, offset: 7)[.ellipsis, 64...] - x[.ellipsis, 64...]).max().item(Float.self) == 0)
  }

  // MARK: - Synthetic EXL3 + merged table pack

  private func root(_ text: [String: Any] = [:], root extra: [String: Any] = [:]) -> [String: Any] {
    var t: [String: Any] = [
      "model_type": "qwen4_exp_text", "dtype": "float32", "mamba_ssm_dtype": "float32",
      "hidden_size": 128, "num_hidden_layers": 2, "num_attention_heads": 4,
      "num_key_value_heads": 2, "head_dim": 16, "linear_num_key_heads": 2,
      "linear_num_value_heads": 4, "linear_key_head_dim": 32, "linear_value_head_dim": 16,
      "linear_conv_kernel_dim": 4, "num_experts": 4, "num_experts_per_tok": 2,
      "moe_intermediate_size": 128, "shared_expert_intermediate_size": 32,
      "rms_norm_eps": 1e-6, "vocab_size": 64, "max_position_embeddings": 16384,
      "hc_count": 4, "hc_lowrank": 8,
      "layer_types": ["linear_attention", "full_attention"],
      "ple_layer_ids": [1], "ple_embed_dim": 64, "ple_conv_kernel_size": 3, "ngram_size": 3,
      "heads_per_ngram": 2, "ngram_vocab_size_base": 101,
      "make_ngram_vocab_size_divisible_by": 128, "split_ngram_parts": 2, "seed": 1234,
      "indexer_n_heads": 2, "indexer_kv_heads": 1, "indexer_head_dim": 16,
      "indexer_budget": 8, "indexer_compress_ratio": 4, "output_gate_type": "sigmoid",
      "eos_token_id": 7,
      "rope_parameters": [
        "rope_type": "yarn", "rope_theta": 10_000, "partial_rotary_factor": 0.5, "factor": 4.0,
        "original_max_position_embeddings": 4096, "mrope_section": [2, 1, 1], "mrope_interleaved": true,
      ],
    ]
    t.merge(text) { _, new in new }
    var r: [String: Any] = [
      "model_type": "qwen4_exp", "architectures": ["Qwen4ExpForConditionalGeneration"],
      "tie_word_embeddings": false, "text_config": t,
      "expert_quant": ["format": "exl3", "k": 2, "codebook": "mcg", "window": 15, "out_scales": "svh"],
      "ngram_table": ["file": "ngram_table.bin", "bits": 16, "group_size": 0],
    ]
    r.merge(extra) { _, new in new }
    return r
  }

  private func temporaryDirectory() throws -> URL {
    let url = FileManager.default.temporaryDirectory.appendingPathComponent("orvlet-sushi-\(UUID().uuidString)")
    try FileManager.default.createDirectory(at: url, withIntermediateDirectories: true)
    return url
  }

  private func safetensors(_ tensors: [(String, String, [Int], Data)], metadata: [String: String]) -> Data {
    var header: [String: Any] = ["__metadata__": metadata]
    var payload = Data()
    for (name, dtype, shape, bytes) in tensors {
      header[name] = ["dtype": dtype, "shape": shape, "data_offsets": [payload.count, payload.count + bytes.count]]
      payload.append(bytes)
    }
    let json = try! JSONSerialization.data(withJSONObject: header, options: [.sortedKeys])
    var length = UInt64(json.count).littleEndian
    return Data(bytes: &length, count: 8) + json + payload
  }

  private func zeros(_ count: Int) -> Data { Data(count: count) }

  /// Writes config, index, two EXL3 shards per layer and the merged table.
  private func writePack(_ object: [String: Any], at directory: URL) throws {
    try JSONSerialization.data(withJSONObject: object).write(to: directory.appendingPathComponent("config.json"))
    var weightMap: [String: String] = [:]
    let stamp = ["format": "exl3", "k": "2", "codebook": "mcg", "window": "15"]
    for layer in 0..<2 {
      var tensors: [(String, String, [Int], Data)] = []
      for role in ["gate_proj", "up_proj", "down_proj"] {
        let prefix = "language_model.layers.\(layer).mlp.switch_mlp.\(role)"
        tensors += [
          (prefix + ".trellis", "U16", [4, 8, 8, 32], zeros(4 * 8 * 8 * 32 * 2)),
          (prefix + ".suh", "F16", [4, 128], zeros(4 * 128 * 2)),
          (prefix + ".svh", "F16", [4, 128], zeros(4 * 128 * 2)),
        ]
      }
      // One shard per projection, as in the published pack.
      for role in ["gate_proj", "up_proj", "down_proj"] {
        let name = "model-exl3-L0\(layer)-\(role).safetensors"
        let mine = tensors.filter { $0.0.contains(".\(role).") }
        try safetensors(mine, metadata: stamp).write(to: directory.appendingPathComponent(name))
        for tensor in mine { weightMap[tensor.0] = name }
      }
    }
    let index = ["metadata": [:], "weight_map": weightMap] as [String: Any]
    try JSONSerialization.data(withJSONObject: index).write(
      to: directory.appendingPathComponent("model.safetensors.index.json"))
    // 512 padded rows x 16 values; row r column c holds bf16(r + c / 16).
    var rows = Data()
    for row in 0..<512 {
      for column in 0..<16 {
        var bits = UInt16(truncatingIfNeeded: (Float(row) + Float(column) / 16).bitPattern >> 16).littleEndian
        rows.append(Data(bytes: &bits, count: 2))
      }
    }
    try safetensors(
      [("weight", "BF16", [512, 16], rows)],
      metadata: ["format": "mlx-serve-ngram", "bits": "16", "group_size": "0"]
    ).write(to: directory.appendingPathComponent("ngram_table.bin"))
  }

  @Test func contractAdmitsTheSushiDeclarationsAndRefusesUnreviewedOnes() throws {
    let c = try NativeQwen4ExpContract(root: root())
    #expect(c.expertQuant?.maxHalfwords == 32 && c.expertQuant?.decode.window == 15)
    #expect(c.ngramTable == .init(file: "ngram_table.bin"))
    #expect(c.rotary.yarn?.originalContext == 4096 && c.rotary.yarn?.factor == 4)
    for bad: [String: Any] in [
      ["ngram_table": ["file": "ngram_table.bin", "bits": 4, "group_size": 64]],
      ["ngram_table": ["file": "/tmp/ngram_table.bin", "bits": 16, "group_size": 0]],
      ["expert_quant": ["format": "exl3", "k": 2, "codebook": "mcg", "window": 15, "out_scales": "su"]],
    ] {
      #expect(throws: CoreFailure.self) { try NativeQwen4ExpContract(root: root(root: bad)) }
    }
    // One merged table cannot serve two PLE slots.
    #expect(throws: CoreFailure.self) {
      try NativeQwen4ExpContract(root: root(["ple_layer_ids": [1, 2], "layer_types": ["linear_attention", "linear_attention"]]))
    }
  }

  @Test func preflightOpensTheMergedTableAndBuildsEXL3Experts() throws {
    let directory = try temporaryDirectory()
    defer { try? FileManager.default.removeItem(at: directory) }
    try writePack(root(), at: directory)
    let bundle = try #require(try NativeQwen4ExpPreflight.inspect(directory: directory))
    #expect(Set(bundle.exl3Banks.keys) == [0, 1])
    #expect(bundle.exl3Banks[0]?.allSatisfy { $0.rate.halfwords == 32 && $0.experts == 4 } == true)
    let table = try #require(bundle.tables[0])
    #expect(table.rowCount == 512 && table.rowDimensions == 16)
    let rows = try table.gather([0, 300, 511])
    for (slot, row) in [0, 300, 511].enumerated() {
      for column in 0..<16 {
        let want = Float(bitPattern: ((Float(row) + Float(column) / 16).bitPattern >> 16) << 16)
        #expect(rows[slot * 16 + column] == want)
      }
    }
    let config = try Data(contentsOf: directory.appendingPathComponent("config.json"))
    let model = try NativeQwen4ExpModel.make(configuration: config, prepared: bundle)
    for layer in model.text.layers {
      #expect(layer.mlp.switchMLP is NativeEXL3RoutedExperts)
    }
    let names = Set(model.parameters().flattened().map(\.0))
    #expect(names.contains("language_model.layers.1.mlp.switch_mlp.down_proj.trellis"))
    let logits = model(MLXArray((0..<12).map { Int32($0 * 5 % 64) }).reshaped(1, 12), cache: nil)
    eval(logits)
    #expect(logits.shape == [1, 12, 64])
    let values = logits.asArray(Float.self)
    #expect(values.allSatisfy { $0.isFinite })
    // Without the admitted folder the EXL3 experts cannot be built.
    #expect(throws: CoreFailure.self) {
      try NativeQwen4ExpModel.make(
        configuration: config,
        prepared: .init(configurationDigest: bundle.configurationDigest, sidecar: nil, tables: bundle.tables))
    }
  }

  @Test func preflightRefusesIncompleteOrInconsistentEXL3Banks() throws {
    let directory = try temporaryDirectory()
    defer { try? FileManager.default.removeItem(at: directory) }
    try writePack(root(), at: directory)
    // A missing layer bank refuses.
    let indexURL = directory.appendingPathComponent("model.safetensors.index.json")
    var index = try #require(try JSONSerialization.jsonObject(with: Data(contentsOf: indexURL)) as? [String: Any])
    var map = try #require(index["weight_map"] as? [String: String])
    for key in map.keys where key.contains("layers.1.mlp.switch_mlp.up_proj") { map.removeValue(forKey: key) }
    index["weight_map"] = map
    try JSONSerialization.data(withJSONObject: index).write(to: indexURL)
    #expect(throws: CoreFailure.self) { try NativeQwen4ExpPreflight.inspect(directory: directory) }
    // A stamp that disagrees with expert_quant refuses.
    try writePack(root(root: ["expert_quant": ["format": "exl3", "k": 2, "codebook": "mul1", "window": 15]]), at: directory)
    #expect(throws: CoreFailure.self) { try NativeQwen4ExpPreflight.inspect(directory: directory) }
  }

  // MARK: - Real Sushi-4bpw headers (opt-in)

  private static let packDirectory = ProcessInfo.processInfo.environment["ORVLET_ENGINE_SUSHI_PACK_HEADERS"]

  private func headerJSON(_ url: URL) throws -> [String: Any] {
    let data = try Data(contentsOf: url)
    let length = Int(data.prefix(8).withUnsafeBytes { UInt64(littleEndian: $0.loadUnaligned(as: UInt64.self)) })
    return try #require(try JSONSerialization.jsonObject(with: data.subdata(in: 8..<(8 + length))) as? [String: Any])
  }

  private func dtype(_ name: String) -> DType {
    switch name {
    case "U32": return .uint32
    case "U16": return .uint16
    case "I32": return .int32
    case "I64": return .int64
    case "F16": return .float16
    case "BF16": return .bfloat16
    case "U8": return .uint8
    default: return .float32
    }
  }

  /// Every shard header of beamster/Qwen3.8-Flash-Next-Sushi-4bpw@f25c0c4a
  /// (fetched by byte range as `<shard>.header`, plus `ngram_table.bin.header`):
  /// readiness accepts the config, the registry builds the model with the
  /// admitted banks, and after sanitize every real tensor maps onto a model
  /// parameter with zero missing and zero unused.
  @Test(.enabled(if: packDirectory != nil))
  func realSushiPackAdmitsBuildsAndMapsEveryTensor() async throws {
    let directory = URL(fileURLWithPath: Self.packDirectory!)
    let config = try Data(contentsOf: directory.appendingPathComponent("config.json"))
    let readiness = await NativeModelReadiness.assess(config, hasProcessor: false)
    #expect(readiness.loader == .language, "\(readiness.reason)")
    let contract = try NativeQwen4ExpContract(data: config)
    let quant = try #require(contract.expertQuant)
    let ple = try #require(contract.ple)
    #expect(ple.decoderLayers == [1] && contract.rotary.yarn != nil)

    let index = try #require(
      try JSONSerialization.jsonObject(with: Data(contentsOf: directory.appendingPathComponent("model.safetensors.index.json")))
        as? [String: Any])
    let weightMap = try #require(index["weight_map"] as? [String: String])
    let banks = try NativeQwen4ExpPreflight.exl3Banks(weightMap: weightMap, quant: quant, contract: contract) {
      (try Data(contentsOf: directory.appendingPathComponent($0 + ".header")), nil)
    }
    #expect(Set(banks.keys) == Set(0..<contract.layerCount))
    #expect(banks.values.joined().allSatisfy { $0.rate.halfwords <= quant.maxHalfwords })

    // The merged table header carries exactly the hashed row geometry.
    let layout = NativeQwen4ExpPLELayout(ple, vocabulary: contract.vocabularySize, pleIndex: 0)
    let table = try headerJSON(directory.appendingPathComponent("ngram_table.bin.header"))
    #expect((table["__metadata__"] as? [String: String]) == ["format": "mlx-serve-ngram", "bits": "16", "group_size": "0"])
    let weight = try #require(table["weight"] as? [String: Any])
    #expect(weight["dtype"] as? String == "BF16")
    #expect(weight["shape"] as? [Int] == [Int(layout.paddedRows), ple.rowDimensions])

    let bundle = NativeQwen4ExpPreparedBundle(
      configurationDigest: NativeQwen4ExpPreparedBundle.digest(config), sidecar: nil,
      tables: [1: ConstantPLETable(rows: layout.paddedRows, width: ple.rowDimensions)], exl3Banks: banks)
    await NativeQwen4ExpArchitectureRegistration.register()
    let registered = try await NativeQwen4ExpPreflight.$prepared.withValue(bundle) {
      try await LLMTypeRegistry.shared.createModel(configuration: config, modelType: "qwen4_exp")
    }
    #expect(registered is NativeQwen4ExpModel)
    // The vision build maps the tower too; text-only drops it.
    let model = try NativeQwen4ExpModel.make(configuration: config, prepared: bundle, vision: true)
    for layer in model.text.layers { #expect(layer.mlp.switchMLP is NativeEXL3RoutedExperts) }

    var shapes: [String: [Int]] = [:]
    var placeholders: [String: MLXArray] = [:]
    for shard in Set(weightMap.values) {
      let header = try headerJSON(directory.appendingPathComponent(shard + ".header"))
      for (name, raw) in header where name != "__metadata__" {
        let entry = try #require(raw as? [String: Any])
        let shape = try #require(entry["shape"] as? [Int])
        #expect(weightMap[name] == shard, "\(name) is not indexed in \(shard)")
        shapes[name] = shape
        placeholders[name] = MLXArray.zeros(shape, dtype: dtype(try #require(entry["dtype"] as? String)))
      }
    }
    #expect(Set(shapes.keys) == Set(weightMap.keys))
    let sanitized = model.sanitize(weights: placeholders)
    let dropped = placeholders.count - sanitized.count
    let expected = Dictionary(uniqueKeysWithValues: model.parameters().flattened().map { ($0.0, $0.1.shape) })
    let supplied = Set(sanitized.keys)
    func quantized(_ key: String) -> Bool {
      key.hasSuffix(".weight") && supplied.contains(String(key.dropLast(7)) + ".scales")
    }
    let missing = expected.keys.filter { !supplied.contains($0) && !quantized($0) }
    let unused = supplied.filter {
      expected[$0] == nil && !$0.hasSuffix(".scales") && !$0.hasSuffix(".biases") && !quantized($0)
    }
    let mismatched = sanitized.filter { key, value in
      !quantized(key) && expected[key].map { $0 != value.shape } ?? false
    }.keys
    #expect(missing.isEmpty, "missing: \(missing.sorted().prefix(8))")
    #expect(unused.isEmpty, "unused: \(unused.sorted().prefix(8))")
    #expect(mismatched.isEmpty, "shape mismatch: \(mismatched.sorted().prefix(8))")
    // Only the MTP head and the PLE hash constants/scale are dropped.
    let droppedNames = placeholders.keys.filter { NativeQwen4ExpModel.isDropped($0, keepsVision: true) }
    #expect(droppedNames.count == dropped)
    #expect(droppedNames.allSatisfy { $0.hasPrefix("language_model.mtp.") || $0.contains(".ple.ple_embedding.") })
    print(
      "sushi pack: \(placeholders.count) tensors, \(dropped) dropped (MTP + PLE constants), "
        + "missing \(missing.count), unused \(unused.count), shape mismatches \(mismatched.count)")
  }
}
