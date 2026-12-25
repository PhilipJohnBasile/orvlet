// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import CryptoKit
import Foundation
import MLX
import MLXLLM
import MLXLMCommon
import MLXNN
import Testing
@testable import OrvletEngine

/// Prism Hadamard packs (specs/orvlet-engine-prism-hadamard-qwen35.md, "Verification"): transform
/// math, layers against the bundled reference runtime's own outputs, contracts and refusals, and a
/// synthetic pack through admission, the registered constructor and the strict weight loader. No
/// real model is needed.
@Suite(.serialized) struct NativePrismHadamardTests {
  init() { MetalLibraryAnchor.register }

  /// With TF32 on (MLX's default), float32 matmuls with more than one row run at reduced precision
  /// on M5-class GPUs; strict comparisons need `MLX_ENABLE_TF32=0` like the engine process sets.
  static var strictFloat32: Bool { ProcessInfo.processInfo.environment["MLX_ENABLE_TF32"] == "0" }

  // MARK: - Deterministic inputs shared with Tests/scripts/make_prism_hadamard_fixture.py

  static func input(rows: Int, width: Int) -> [Float] {
    (0..<rows).flatMap { r in (0..<width).map { i in Float(((r * 131 + i * 37 + (i * i) % 113) % 1999) - 999) / 256 } }
  }
  static func signs(width: Int) -> [Float] {
    (0..<width).map { i in (i * 7 + (i / 3) * 5 + (i * i) % 11) % 2 == 0 ? 1 : -1 }
  }
  static func codes(rows: Int, width: Int) -> [UInt32] {
    (0..<rows).flatMap { r in (0..<width).map { i in UInt32((r * 5 + i * 3 + (i * i) % 7) % 3) } }
  }
  static func scales(rows: Int, width: Int) -> [Float] {
    (0..<rows).flatMap { r in (0..<(width / 128)).map { g in Float((r * 13 + g * 7) % 61 + 4) / 2048 } }
  }
  /// MLX affine 2-bit packing: element `16w + i` of a row in bits `2i` of word `w`.
  static func pack(_ codes: [UInt32], rows: Int, width: Int) -> [UInt32] {
    var words = [UInt32](repeating: 0, count: rows * width / 16)
    for r in 0..<rows {
      for j in 0..<width { words[r * width / 16 + j / 16] |= codes[r * width + j] << UInt32(2 * (j % 16)) }
    }
    return words
  }

  // MARK: - Float64 references

  static func sylvester(_ values: inout ArraySlice<Double>) {
    var h = 1
    let start = values.startIndex
    while h < values.count {
      var i = 0
      while i < values.count {
        for j in i..<(i + h) {
          let a = values[start + j], b = values[start + j + h]
          values[start + j] = a + b
          values[start + j + h] = a - b
        }
        i += 2 * h
      }
      h *= 2
    }
  }
  /// `(x ⊙ s) H / sqrt(block)` per block, or the inverse `(x H / sqrt(block)) ⊙ s`.
  static func reference(_ row: [Double], signs: [Float], block: Int, inverse: Bool) -> [Double] {
    var values = inverse ? row : zip(row, signs).map { $0 * Double($1) }
    for start in stride(from: 0, to: values.count, by: block) {
      var slice = values[start..<(start + block)]
      sylvester(&slice)
      for j in slice.indices { values[j] = slice[j] / Double(block).squareRoot() }
    }
    return inverse ? zip(values, signs).map { $0 * Double($1) } : values
  }
  static func foldedWeights(codes: [UInt32], scales: [Float], rows: Int, width: Int) -> [[Double]] {
    (0..<rows).map { r in
      (0..<width).map { j in
        let scale = Double(Float16(scales[r * width / 128 + j / 128]))
        return Double(codes[r * width + j]) * scale - scale
      }
    }
  }

  static func floats(_ base64: String) throws -> [Float] {
    let data = try #require(Data(base64Encoded: base64))
    return data.withUnsafeBytes { raw in
      (0..<(data.count / 4)).map { Float(bitPattern: raw.loadUnaligned(fromByteOffset: 4 * $0, as: UInt32.self).littleEndian) }
    }
  }
  static func maxDifference(_ a: [Float], _ b: [Float]) -> Float {
    zip(a, b).map { abs($0 - $1) }.max() ?? 0
  }

  static func linear(rows: Int, width: Int, block: Int) throws -> NativePrismHadamardLinear {
    let layer = NativePrismHadamardLinear(inputDimensions: width, outputDimensions: rows, block: block)
    let scale = MLXArray(scales(rows: rows, width: width), [rows, width / 128]).asType(.float16)
    try layer.update(parameters: ModuleParameters.unflattened([
      "weight": MLXArray(pack(codes(rows: rows, width: width), rows: rows, width: width), [rows, width / 16]),
      "scales": scale, "biases": -scale, "signs": MLXArray(signs(width: width)),
    ]), verify: .all)
    return layer
  }
  static func embedding(rows: Int, width: Int, block: Int) throws -> NativePrismHadamardEmbedding {
    let table = NativePrismHadamardEmbedding(embeddingCount: rows, dimensions: width, block: block)
    let scale = MLXArray(scales(rows: rows, width: width), [rows, width / 128]).asType(.float16)
    try table.update(parameters: ModuleParameters.unflattened([
      "weight": MLXArray(pack(codes(rows: rows, width: width), rows: rows, width: width), [rows, width / 16]),
      "scales": scale, "biases": -scale, "signs": MLXArray(signs(width: width)),
    ]), verify: .all)
    return table
  }

  // MARK: - Transform math

  @Test func transformIsTheOrthonormalSignedSylvesterRotationAndItsInverse() throws {
    for (block, width, rows) in [(1024, 2048, 2), (512, 1536, 1), (128, 384, 3)] {
      let x = Self.input(rows: rows, width: width)
      let s = Self.signs(width: width)
      let array = MLXArray(x, [rows, width])
      let forward = NativePrismHadamardTransform.forward(array, signs: MLXArray(s), block: block)
      let back = NativePrismHadamardTransform.inverse(forward, signs: MLXArray(s), block: block)
      #expect(forward.dtype == .float32 && back.dtype == .float32)
      let forwardValues = forward.asArray(Float.self), backValues = back.asArray(Float.self)
      var worst = 0.0, norm = 0.0
      for r in 0..<rows {
        let row = Array(x[(r * width)..<((r + 1) * width)]).map(Double.init)
        let expected = Self.reference(row, signs: s, block: block, inverse: false)
        for j in 0..<width {
          worst = max(worst, abs(Double(forwardValues[r * width + j]) - expected[j]))
          norm = max(norm, abs(expected[j]))
        }
        // Orthonormal: the rotation keeps the row's length.
        let before = row.map { $0 * $0 }.reduce(0, +)
        let after = forwardValues[(r * width)..<((r + 1) * width)].map { Double($0) * Double($0) }.reduce(0, +)
        #expect(abs(before - after) <= 1e-5 * before, "block \(block): \(before) vs \(after)")
      }
      #expect(worst <= 1e-5 * norm, "block \(block): forward differs from float64 by \(worst)")
      #expect(Self.maxDifference(backValues, x) <= 1e-5, "block \(block): inverse(forward(x)) != x")
      // Half precision: computed in float32, returned in the input's dtype.
      let half = NativePrismHadamardTransform.forward(array.asType(.float16), signs: MLXArray(s), block: block)
      #expect(half.dtype == .float16)
    }
  }

  @Test func layersMatchTheBundledReferenceRuntimeFixture() throws {
    let url = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent()
      .appendingPathComponent("fixtures/prism-hadamard-reference.json")
    let fixture = try #require(try JSONSerialization.jsonObject(with: Data(contentsOf: url)) as? [String: Any])
    // The transform runs the same MLX ops in the same order: bit-identical, in both dtypes.
    for entry in try #require(fixture["transforms"] as? [[String: Any]]) {
      let block = try #require(entry["block"] as? Int), width = try #require(entry["width"] as? Int)
      let rows = try #require(entry["rows"] as? Int), dtype = try #require(entry["dtype"] as? String)
      var x = MLXArray(Self.input(rows: rows, width: width), [rows, width])
      if dtype == "float16" { x = x.asType(.float16) }
      let s = MLXArray(Self.signs(width: width))
      let forward = NativePrismHadamardTransform.forward(x, signs: s, block: block).asType(.float32).asArray(Float.self)
      let inverse = NativePrismHadamardTransform.inverse(x, signs: s, block: block).asType(.float32).asArray(Float.self)
      let expectedForward = try Self.floats(try #require(entry["forward"] as? String))
      let expectedInverse = try Self.floats(try #require(entry["inverse"] as? String))
      #expect(forward == expectedForward, "forward \(block)/\(dtype): max diff \(Self.maxDifference(forward, expectedForward))")
      #expect(inverse == expectedInverse, "inverse \(block)/\(dtype): max diff \(Self.maxDifference(inverse, expectedInverse))")
    }
    // The packing is the reference codec's (PQ2_0 transcoded to MLX affine 2-bit words).
    let words = Self.pack(Self.codes(rows: 8, width: 2048), rows: 8, width: 2048)
    let wordBytes = words.withUnsafeBufferPointer { Data(buffer: $0) }
    #expect(SHA256.hash(data: wordBytes).map { String(format: "%02x", $0) }.joined()
      == fixture["linear_weight_sha256"] as? String)
    // The packed linear: the stock quantized matmul after the rotation. The bundled runtime ran a
    // newer MLX (0.32.0, `qmv_wide` for several rows); accumulation order may differ in the last bits.
    let layer = try Self.linear(rows: 8, width: 2048, block: 1024)
    for entry in try #require(fixture["linears"] as? [[String: Any]]) {
      let shape = try #require(entry["input_shape"] as? [Int]), dtype = try #require(entry["dtype"] as? String)
      let count = shape.dropLast().reduce(1, *)
      var x = MLXArray(Self.input(rows: count, width: 2048), shape)
      if dtype == "float16" { x = x.asType(.float16) }
      let y = layer(x)
      #expect(String(describing: y.dtype) == entry["output_dtype"] as? String)
      let actual = y.asType(.float32).asArray(Float.self)
      let expected = try Self.floats(try #require(entry["output"] as? String))
      let scale = expected.map(abs).max() ?? 1
      let tolerance: Float = dtype == "float16" ? 2e-3 * scale : 1e-6 * scale
      let difference = Self.maxDifference(actual, expected)
      #expect(actual.count == expected.count && difference <= tolerance,
        "linear \(shape) \(dtype): max diff \(difference) (tolerance \(tolerance))")
      print("[prism-hadamard] linear \(shape) \(dtype): \(difference == 0 ? "bit-identical" : "max diff \(difference)") to the bundled runtime")
    }
    // The packed embedding: gather, dequantize, float16, inverse rotation.
    let table = try Self.embedding(rows: 6, width: 2048, block: 1024)
    for entry in try #require(fixture["embeddings"] as? [[String: Any]]) {
      let indices = try #require(entry["indices"] as? [Int])
      let y = table(MLXArray(indices.map(Int32.init)))
      #expect(y.dtype == .float16 && y.shape == [indices.count, 2048])
      let actual = y.asType(.float32).asArray(Float.self)
      let expected = try Self.floats(try #require(entry["output"] as? String))
      #expect(actual == expected, "embedding: max diff \(Self.maxDifference(actual, expected))")
    }
  }

  @Test func packedLayersComputeTheUnrotatedWeights() throws {
    let (rows, width, block) = (8, 2048, 1024)
    let s = Self.signs(width: width)
    let folded = Self.foldedWeights(
      codes: Self.codes(rows: rows, width: width), scales: Self.scales(rows: rows, width: width), rows: rows, width: width)
    // W = W' H D: every stored row rotated back.
    let weights = folded.map { Self.reference($0, signs: s, block: block, inverse: true) }
    let x = Self.input(rows: 2, width: width)
    let layer = try Self.linear(rows: rows, width: width, block: block)
    let y = layer(MLXArray(x, [2, width])).asArray(Float.self)
    var worst = 0.0, norm = 0.0
    for r in 0..<2 {
      for o in 0..<rows {
        let expected = (0..<width).reduce(0.0) { $0 + weights[o][$1] * Double(x[r * width + $1]) }
        worst = max(worst, abs(Double(y[r * rows + o]) - expected))
        norm = max(norm, abs(expected))
      }
    }
    #expect(worst <= 1e-5 * norm, "packed linear differs from W x by \(worst) (scale \(norm))")

    let table = try Self.embedding(rows: rows, width: width, block: block)
    let looked = table(MLXArray([Int32(7), 2])).asType(.float32).asArray(Float.self)
    for (slot, row) in [7, 2].enumerated() {
      for j in 0..<width {
        let expected = weights[row][j]
        #expect(abs(Double(looked[slot * width + j]) - expected) <= abs(expected) / 1024 + 1e-6)
      }
    }
    // A tied head multiplies by the unrotated table.
    let logits = table.asLinear(MLXArray(x, [2, width])).asArray(Float.self)
    for r in 0..<2 {
      for o in 0..<rows {
        let expected = (0..<width).reduce(0.0) { $0 + weights[o][$1] * Double(x[r * width + $1]) }
        #expect(abs(Double(logits[r * rows + o]) - expected) <= 1e-5 * norm)
      }
    }
  }

  // MARK: - hadamard.json

  static func manifest(_ change: (inout [String: Any]) -> Void = { _ in }) -> Data {
    var root: [String: Any] = [
      "prism.hadamard.version": 1, "prism.hadamard.block_size": 4,
      "prism.hadamard.transform": "normalized-sylvester-walsh-hadamard",
      "prism.hadamard.axis": "input-last-dimension", "prism.hadamard.sign_mode": "explicit",
      "prism.hadamard.weight_names": ["language_model.lm_head.weight"],
      "prism.hadamard.inverse_weight_names": ["language_model.model.embed_tokens.weight"],
      "prism.hadamard.sign_widths": [8, 4],
      "prism.hadamard.sign_values": [1.0, -1.0, -1.0, 1.0, 1.0, 1.0, -1.0, -1.0, -1.0, 1.0, 1.0, -1.0],
      "prism.hadamard.gdn_v_grouped": true,
    ]
    change(&root)
    return try! JSONSerialization.data(withJSONObject: root)
  }

  @Test func manifestDecodesTheVersionOneContract() throws {
    let manifest = try NativePrismHadamardManifest(data: Self.manifest())
    #expect(manifest.blockSize == 4 && manifest.signWidths == [8, 4])
    #expect(manifest.signs[8] == [1, -1, -1, 1, 1, 1, -1, -1] && manifest.signs[4] == [-1, 1, 1, -1])
    #expect(manifest.weightNames == ["language_model.lm_head.weight"])
    #expect(manifest.inverseWeightNames == ["language_model.model.embed_tokens.weight"])
  }

  @Test func manifestRefusesEveryUnreviewedVariant() {
    let variants: [(String, (inout [String: Any]) -> Void)] = [
      ("version 2", { $0["prism.hadamard.version"] = 2 }),
      ("boolean version", { $0["prism.hadamard.version"] = true }),
      ("other transform", { $0["prism.hadamard.transform"] = "walsh" }),
      ("output axis", { $0["prism.hadamard.axis"] = "output-first-dimension" }),
      ("seeded signs", { $0["prism.hadamard.sign_mode"] = "seeded" }),
      ("block 6", { $0["prism.hadamard.block_size"] = 6 }),
      ("block 16384", { $0["prism.hadamard.block_size"] = 16384 }),
      ("width not a block multiple", { $0["prism.hadamard.sign_widths"] = [8, 6] }),
      ("duplicate width", { $0["prism.hadamard.sign_widths"] = [4, 4, 4] }),
      ("trailing signs", { $0["prism.hadamard.sign_values"] = Array(repeating: 1.0, count: 13) }),
      ("missing signs", { $0["prism.hadamard.sign_values"] = Array(repeating: 1.0, count: 11) }),
      ("sign 0.5", { $0["prism.hadamard.sign_values"] = [0.5] + Array(repeating: 1.0, count: 11) }),
      ("boolean sign", { $0["prism.hadamard.sign_values"] = [true] + Array(repeating: 1.0, count: 11) }),
      ("tiled GDN values", { $0["prism.hadamard.gdn_v_grouped"] = false }),
      ("GDN layout missing", { $0["prism.hadamard.gdn_v_grouped"] = nil }),
      ("overlapping names", { $0["prism.hadamard.inverse_weight_names"] = ["language_model.lm_head.weight"] }),
      ("duplicate name", { $0["prism.hadamard.weight_names"] = ["a.weight", "a.weight"] }),
      ("unknown key", { $0["prism.hadamard.permutation"] = "tiled" }),
    ]
    for (label, change) in variants {
      #expect(throws: CoreFailure.self, "\(label) must be refused") {
        _ = try NativePrismHadamardManifest(data: Self.manifest(change))
      }
    }
  }

  // MARK: - config.json

  typealias Geometry = (hidden: Int, intermediate: Int, vocabulary: Int, layers: Int, heads: Int, kvHeads: Int,
    headDim: Int, keyHeads: Int, valueHeads: Int, keyDim: Int, valueDim: Int, block: Int)

  /// A tiny Qwen3.5 text network: three Gated DeltaNet layers, then one full-attention layer.
  static let tiny: Geometry = (hidden: 256, intermediate: 512, vocabulary: 384, layers: 4, heads: 2, kvHeads: 1,
    headDim: 128, keyHeads: 1, valueHeads: 2, keyDim: 128, valueDim: 128, block: 128)

  /// The same layout at the reviewed pack's transform block (1024) and head widths, small enough for a
  /// unit test: what the fused decode kernels need.
  static let wide: Geometry = (hidden: 1024, intermediate: 2048, vocabulary: 1024, layers: 4, heads: 4, kvHeads: 2,
    headDim: 256, keyHeads: 2, valueHeads: 8, keyDim: 128, valueDim: 128, block: 1024)

  static func tinyPackedPaths(_ tiny: Geometry = tiny) -> [String] {
    var paths = ["lm_head", "model.embed_tokens"]
    for layer in 0..<tiny.layers {
      let p = "model.layers.\(layer)."
      paths += ["mlp.gate_proj", "mlp.up_proj", "mlp.down_proj"].map { p + $0 }
      paths += (layer == 3 ? ["self_attn.q_proj", "self_attn.k_proj", "self_attn.v_proj", "self_attn.o_proj"]
        : ["linear_attn.in_proj_qkv", "linear_attn.in_proj_z", "linear_attn.out_proj"]).map { p + $0 }
    }
    return paths
  }

  static func tinyConfig(_ tiny: Geometry = tiny, _ change: (inout [String: Any]) -> Void = { _ in }) -> [String: Any] {
    let text: [String: Any] = [
      "model_type": "qwen3_5_text", "hidden_size": tiny.hidden, "intermediate_size": tiny.intermediate,
      "vocab_size": tiny.vocabulary, "num_hidden_layers": tiny.layers, "num_attention_heads": tiny.heads,
      "num_key_value_heads": tiny.kvHeads, "head_dim": tiny.headDim, "linear_num_key_heads": tiny.keyHeads,
      "linear_num_value_heads": tiny.valueHeads, "linear_key_head_dim": tiny.keyDim,
      "linear_value_head_dim": tiny.valueDim, "linear_conv_kernel_dim": 4, "full_attention_interval": 4,
      "layer_types": ["linear_attention", "linear_attention", "linear_attention", "full_attention"],
      "attn_output_gate": true, "hidden_act": "silu", "output_gate_type": "swish", "rms_norm_eps": 1e-6,
      "tie_word_embeddings": false, "mtp_num_hidden_layers": 0, "max_position_embeddings": 4096,
      "rope_parameters": ["rope_type": "default", "rope_theta": 10_000_000, "partial_rotary_factor": 0.25,
        "mrope_section": [11, 11, 10], "mrope_interleaved": true] as [String: Any],
    ]
    var root: [String: Any] = [
      "schema_version": 2, "model_type": "prism_hadamard_qwen35", "base_model_type": "qwen3_5",
      "tensor_namespace": "mlx-vlm-qwen3_5", "gdn_activation_layout": "grouped",
      "hadamard_config": "hadamard.json", "requires_runtime": "runtime/artifact.py",
      "components": ["text": true, "vision": false, "mtp": false],
      "quantization": ["bits": 2, "group_size": 128, "mode": "affine"],
      "tie_word_embeddings": false,
      "modules": tinyPackedPaths(tiny).map {
        ["path": $0, "block": tiny.block, "embedding": $0 == "model.embed_tokens", "dtype": "float16"] as [String: Any]
      },
    ]
    root["text_config"] = text
    change(&root)
    return root
  }

  static func data(_ object: [String: Any]) -> Data { try! JSONSerialization.data(withJSONObject: object) }

  @Test func contractMapsEveryPackedModuleToItsGeometry() throws {
    let contract = try NativePrismHadamardQwen35Contract(data: Self.data(Self.tinyConfig()))
    // Head and embedding, 3 MLP projections in each of 4 layers, 3 GDN projections in each of the
    // 3 linear layers and 4 attention projections in the full layer.
    #expect(contract.block == 128 && contract.modules.count == 2 + 12 + 9 + 4)
    #expect(contract.modules.map(\.path) == Self.tinyPackedPaths())
    let shapes = Dictionary(uniqueKeysWithValues: contract.modules.map { ($0.path, [$0.rows, $0.input]) })
    #expect(shapes["lm_head"] == [384, 256] && shapes["model.embed_tokens"] == [384, 256])
    #expect(shapes["model.layers.0.linear_attn.in_proj_qkv"] == [2 * 128 + 2 * 128, 256])
    #expect(shapes["model.layers.0.linear_attn.in_proj_z"] == [256, 256])
    #expect(shapes["model.layers.0.linear_attn.out_proj"] == [256, 256])
    #expect(shapes["model.layers.3.self_attn.q_proj"] == [2 * 2 * 128, 256])
    #expect(shapes["model.layers.3.self_attn.k_proj"] == [128, 256])
    #expect(shapes["model.layers.3.self_attn.o_proj"] == [256, 256])
    #expect(shapes["model.layers.2.mlp.down_proj"] == [256, 512])
    #expect(contract.modules.filter(\.embedding).map(\.path) == ["model.embed_tokens"])
  }

  @Test func contractRefusesEveryUnreviewedLayout() {
    func module(_ path: String, _ change: @escaping ([String: Any]) -> [String: Any]) -> (inout [String: Any]) -> Void {
      { root in
        root["modules"] = (root["modules"] as! [[String: Any]]).map { $0["path"] as? String == path ? change($0) : $0 }
      }
    }
    func text(_ key: String, _ value: Any?) -> (inout [String: Any]) -> Void {
      { root in
        var text = root["text_config"] as! [String: Any]
        text[key] = value
        root["text_config"] = text
      }
    }
    let variants: [(String, (inout [String: Any]) -> Void)] = [
      ("schema 1", { $0["schema_version"] = 1 }),
      ("other base", { $0["base_model_type"] = "qwen3_next" }),
      ("other namespace", { $0["tensor_namespace"] = "mlx-lm-qwen3_5" }),
      ("tiled GDN layout", { $0["gdn_activation_layout"] = "tiled" }),
      ("MTP head", { $0["components"] = ["text": true, "vision": false, "mtp": true] }),
      ("4-bit", { $0["quantization"] = ["bits": 4, "group_size": 128, "mode": "affine"] }),
      ("group 64", { $0["quantization"] = ["bits": 2, "group_size": 64, "mode": "affine"] }),
      ("tied head", { $0["tie_word_embeddings"] = true }),
      ("tied text head", text("tie_word_embeddings", true)),
      ("MTP layers", text("mtp_num_hidden_layers", 1)),
      ("no output gate", text("attn_output_gate", false)),
      ("experts", text("num_experts", 8)),
      ("GELU", text("hidden_act", "gelu")),
      ("other text type", text("model_type", "qwen3_5_moe_text")),
      ("layer schedule", text("layer_types", ["full_attention", "linear_attention", "linear_attention", "full_attention"])),
      ("bfloat16 module", module("lm_head") { var m = $0; m["dtype"] = "bfloat16"; return m }),
      ("unrotated module", module("lm_head") { var m = $0; m["block"] = 0; return m }),
      ("mixed blocks", module("lm_head") { var m = $0; m["block"] = 256; return m }),
      ("embedding flag on the head", module("lm_head") { var m = $0; m["embedding"] = true; return m }),
      ("extra record key", module("lm_head") { var m = $0; m["transposed"] = false; return m }),
      ("missing module", { $0["modules"] = Array(($0["modules"] as! [[String: Any]]).dropLast()) }),
      ("duplicate module", { $0["modules"] = ($0["modules"] as! [[String: Any]]) + [($0["modules"] as! [[String: Any]])[0]] }),
      ("attention projection on a Gated DeltaNet layer", {
        $0["modules"] = ($0["modules"] as! [[String: Any]]) + [["path": "model.layers.0.self_attn.q_proj", "block": 128,
          "embedding": false, "dtype": "float16"]]
      }),
      ("GDN in_proj_a packed", {
        $0["modules"] = ($0["modules"] as! [[String: Any]]) + [["path": "model.layers.0.linear_attn.in_proj_a", "block": 128,
          "embedding": false, "dtype": "float16"]]
      }),
      ("leading-zero layer index", module("model.layers.1.mlp.up_proj") { var m = $0; m["path"] = "model.layers.01.mlp.up_proj"; return m }),
    ]
    for (label, change) in variants {
      #expect(throws: CoreFailure.self, "\(label) must be refused") {
        _ = try NativePrismHadamardQwen35Contract(data: Self.data(Self.tinyConfig(Self.tiny, change)))
      }
    }
  }

  @Test func installReplacesEveryPackedProjectionAndFusionDeclinesThem() throws {
    let data = Self.data(Self.tinyConfig())
    let contract = try NativePrismHadamardQwen35Contract(data: data)
    let model = Qwen35Model(try JSONDecoder().decode(Qwen35Configuration.self, from: data))
    try contract.install(into: model)
    let leaves = Dictionary(model.leafModules().flattened(), uniquingKeysWith: { a, _ in a })
    for module in contract.modules {
      let installed = try #require(leaves["language_model." + module.path], "\(module.path)")
      #expect(module.embedding ? installed is NativePrismHadamardEmbedding : installed is NativePrismHadamardLinear, "\(module.path)")
    }
    // The float GDN gates stay ordinary float layers.
    #expect(!(leaves["language_model.model.layers.0.linear_attn.in_proj_a"] is QuantizedLinear))
    // The four-projection fusion accepts only exact QuantizedLinear layers: these keep their own modules.
    try model.prepare()
    let after = Dictionary(model.leafModules().flattened(), uniquingKeysWith: { a, _ in a })
    for module in contract.modules {
      #expect(after["language_model." + module.path] === leaves["language_model." + module.path], "\(module.path) was replaced")
    }
    #expect(NativePrismHadamard.containsRotatedProjections(model))
    #expect(!NativePrismHadamard.containsRotatedProjections(Qwen35Model(try JSONDecoder().decode(Qwen35Configuration.self, from: data))))
  }

  @Test func registeredConstructorRefusesAModelThatWasNotAdmitted() async throws {
    await NativePrismHadamardRegistration.register()
    #expect(await LLMTypeRegistry.shared.contains("prism_hadamard_qwen35"))
    await #expect(throws: CoreFailure.self) {
      _ = try await LLMTypeRegistry.shared.createModel(
        configuration: Self.data(Self.tinyConfig()), modelType: "prism_hadamard_qwen35")
    }
  }

  @Test func memoryEstimatePricesFloat32Caches() throws {
    func config(_ type: String) -> [String: Any] {
      ["model_type": type, "text_config": [
        "num_hidden_layers": 64, "num_attention_heads": 24, "num_key_value_heads": 4, "head_dim": 256,
        "hidden_size": 5120, "max_position_embeddings": 262_144, "full_attention_interval": 4,
        "linear_conv_kernel_dim": 4, "linear_num_key_heads": 16, "linear_num_value_heads": 48,
        "linear_key_head_dim": 128, "linear_value_head_dim": 128,
      ] as [String: Any]]
    }
    let prism = try KVCacheGeometry(config: config("prism_hadamard_qwen35"))
    let stock = try KVCacheGeometry(config: config("qwen3_5"))
    #expect(prism.fullAttentionLayers == 16 && prism.stateLayers == 48)
    #expect(prism.kvBytesPerToken == 16 * 2 * 4 * 4 * 256 && stock.kvBytesPerToken == 16 * 2 * 4 * 2 * 256)
    #expect(prism.elementBytes == 4 && stock.elementBytes == nil)
    #expect(prism.stateBytesPerLayer == 3 * 10_240 * 4 + 48 * 128 * 128 * 4)
    #expect(stock.stateBytesPerLayer == 3 * 10_240 * 2 + 48 * 128 * 128 * 4)
  }

  // MARK: - A synthetic pack through admission and the strict loader

  /// SplitMix64: deterministic values for the synthetic pack.
  struct Generator {
    var state: UInt64
    mutating func next() -> UInt64 {
      state &+= 0x9E37_79B9_7F4A_7C15
      var z = state
      z = (z ^ (z >> 30)) &* 0xBF58_476D_1CE4_E5B9
      z = (z ^ (z >> 27)) &* 0x94D0_49BB_1331_11EB
      return z ^ (z >> 31)
    }
    mutating func uniform() -> Float { Float(next() >> 40) / Float(1 << 24) }
    mutating func normal(_ scale: Float) -> Float { (uniform() + uniform() + uniform() - 1.5) * 2 * scale }
  }

  struct SyntheticPack {
    let directory: URL
    /// The packed pack's tensors, the matching dense parameters for a stock model, and the config.
    let packed: [String: MLXArray]
    let dense: [String: MLXArray]
    let configuration: Data
  }

  /// `dense: false` skips the float64 unrotated weights (only the dense-model comparison needs them).
  static func syntheticPack(_ geometry: Geometry = tiny, dense wantDense: Bool = true) throws -> SyntheticPack {
    let directory = FileManager.default.temporaryDirectory.appendingPathComponent("orvlet-prism-\(UUID().uuidString)")
    try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
    let configuration = data(tinyConfig(geometry))
    let contract = try NativePrismHadamardQwen35Contract(data: configuration)
    var generator = Generator(state: 0x5EED_2026_1014)
    var widthSigns: [Int: [Float]] = [:]
    for width in Set(contract.modules.map(\.input)).sorted() {
      widthSigns[width] = (0..<width).map { _ in generator.next() & 1 == 0 ? 1 : -1 }
    }
    let stock = Qwen35Model(try JSONDecoder().decode(Qwen35Configuration.self, from: configuration))
    var packed: [String: MLXArray] = [:], dense: [String: MLXArray] = [:]
    let packedPrefixes = Set(contract.modules.map(\.tensorPrefix))
    for (key, value) in stock.parameters().flattened() {
      let prefix = String(key.dropLast(".weight".count))
      guard key.hasSuffix(".weight"), packedPrefixes.contains(prefix) else {
        let count = value.size
        var values: [Float]
        if key.hasSuffix("A_log") { values = (0..<count).map { _ in log(1 + 15 * generator.uniform()) } }
        else if key.hasSuffix("norm.weight") || key.hasSuffix("layernorm.weight") { values = (0..<count).map { _ in 1 + generator.normal(0.1) } }
        else { values = (0..<count).map { _ in generator.normal(0.05) } }
        let array = MLXArray(values, value.shape)
        packed[key] = array
        dense[key] = array
        continue
      }
      let module = try #require(contract.modules.first { $0.tensorPrefix == prefix })
      let (rows, width) = (module.rows, module.input)
      let codes = (0..<(rows * width)).map { _ in UInt32(generator.next() % 3) }
      let scales = (0..<(rows * width / 128)).map { _ in Float(Float16((0.5 + generator.uniform()) / Float(width).squareRoot())) }
      let signs = try #require(widthSigns[width])
      let scaleArray = MLXArray(scales, [rows, width / 128]).asType(.float16)
      packed[prefix + ".weight"] = MLXArray(pack(codes, rows: rows, width: width), [rows, width / 16])
      packed[prefix + ".scales"] = scaleArray
      packed[prefix + ".biases"] = -scaleArray
      packed[prefix + ".signs"] = MLXArray(signs)
      guard wantDense else { continue }
      let unrotated = foldedWeights(codes: codes, scales: scales, rows: rows, width: width)
        .flatMap { reference($0, signs: signs, block: module.block, inverse: true) }.map(Float.init)
      let denseWeight = MLXArray(unrotated, [rows, width])
      dense[key] = module.embedding ? denseWeight.asType(.float16) : denseWeight
    }
    try MLX.save(arrays: packed, metadata: ["format": "mlx"], url: directory.appendingPathComponent("model.safetensors"))
    try configuration.write(to: directory.appendingPathComponent("config.json"))
    let forward = contract.modules.filter { !$0.embedding }.map(\.weightName)
    try manifestData(forward: forward, signs: widthSigns, block: geometry.block)
      .write(to: directory.appendingPathComponent("hadamard.json"))
    return SyntheticPack(directory: directory, packed: packed, dense: dense, configuration: configuration)
  }

  static func manifestData(forward: [String], signs: [Int: [Float]], block: Int = tiny.block) throws -> Data {
    let widths = signs.keys.sorted()
    return try JSONSerialization.data(withJSONObject: [
      "prism.hadamard.version": 1, "prism.hadamard.block_size": block,
      "prism.hadamard.transform": "normalized-sylvester-walsh-hadamard",
      "prism.hadamard.axis": "input-last-dimension", "prism.hadamard.sign_mode": "explicit",
      "prism.hadamard.weight_names": forward,
      "prism.hadamard.inverse_weight_names": ["language_model.model.embed_tokens.weight"],
      "prism.hadamard.sign_widths": widths,
      "prism.hadamard.sign_values": widths.flatMap { signs[$0]!.map(Double.init) },
      "prism.hadamard.gdn_v_grouped": true,
    ] as [String: Any])
  }

  /// The engine's load steps for a language model, minus the tokenizer: admission, the registered
  /// constructor, the factory's quantization pass and strict update, inference preparation.
  static func load(_ directory: URL) async throws -> NativePrismHadamardQwen35Model {
    await NativePrismHadamardRegistration.register()
    return try await NativePrismHadamardPreflight.loading(directory: directory) {
      let data = try Data(contentsOf: directory.appendingPathComponent("config.json"))
      let base = try JSONDecoder().decode(BaseConfiguration.self, from: data)
      let model = try await LLMTypeRegistry.shared.createModel(configuration: data, modelType: base.modelType)
      try await loadWeights(modelDirectory: directory, model: model, perLayerQuantization: base.perLayerQuantization)
      return try #require(model as? NativePrismHadamardQwen35Model)
    }
  }

  @Test func syntheticPackLoadsAndMatchesTheDenseModelInPrefillAndDecode() async throws {
    let pack = try Self.syntheticPack()
    defer { try? FileManager.default.removeItem(at: pack.directory) }
    let prepared = try #require(try NativePrismHadamardPreflight.inspect(directory: pack.directory))
    #expect(prepared.contract.modules.count == Self.tinyPackedPaths().count)
    let model = try await Self.load(pack.directory)
    let reference = Qwen35Model(try JSONDecoder().decode(Qwen35Configuration.self, from: pack.configuration))
    try reference.update(parameters: ModuleParameters.unflattened(pack.dense), verify: .all)
    eval(reference)

    let prompt = MLXArray([Int32(3), 17, 250, 9, 101, 42])[.newAxis, .ellipsis]
    let packedCache = try model.newCache(parameters: nil), denseCache = try reference.newCache(parameters: nil)
    var packedLogits = model(prompt, cache: packedCache)
    var denseLogits = reference(prompt, cache: denseCache)
    let tolerance: Float = Self.strictFloat32 ? 2e-3 : 5e-2
    var worst: Float = 0
    for step in 0..<3 {
      let a = packedLogits[0, -1].asType(.float32), b = denseLogits[0, -1].asType(.float32)
      let difference = abs(a - b).max().item(Float.self)
      worst = max(worst, difference)
      #expect(difference <= tolerance, "step \(step): packed and dense logits differ by \(difference)")
      // Decode on the packed model's own choice (the compiled single-token path).
      let next = argMax(a).item(Int32.self)
      let token = MLXArray([next])[.newAxis, .ellipsis]
      packedLogits = model(token, cache: packedCache)
      denseLogits = reference(token, cache: denseCache)
    }
    print("[prism-hadamard] synthetic pack: max |packed - dense| logit difference \(worst) over prefill and 2 decode steps (TF32 off: \(Self.strictFloat32))")
  }

  @Test func admissionRefusesAPackWhoseFilesDisagree() async throws {
    let pack = try Self.syntheticPack()
    defer { try? FileManager.default.removeItem(at: pack.directory) }
    let safetensors = pack.directory.appendingPathComponent("model.safetensors")
    let manifest = pack.directory.appendingPathComponent("hadamard.json")
    let original = try Data(contentsOf: manifest)

    // A stored sign that differs from hadamard.json.
    var flipped = pack.packed
    let key = "language_model.model.layers.1.mlp.down_proj.signs"
    flipped[key] = -pack.packed[key]!
    try MLX.save(arrays: flipped, metadata: ["format": "mlx"], url: safetensors)
    #expect(throws: CoreFailure.self) { _ = try NativePrismHadamardPreflight.inspect(directory: pack.directory) }

    // A packed tensor with another dtype.
    var widened = pack.packed
    widened["language_model.lm_head.scales"] = pack.packed["language_model.lm_head.scales"]!.asType(.float32)
    try MLX.save(arrays: widened, metadata: ["format": "mlx"], url: safetensors)
    #expect(throws: CoreFailure.self) { _ = try NativePrismHadamardPreflight.inspect(directory: pack.directory) }
    try MLX.save(arrays: pack.packed, metadata: ["format": "mlx"], url: safetensors)
    _ = try #require(try NativePrismHadamardPreflight.inspect(directory: pack.directory))

    // A manifest that leaves a packed module out, or makes the head inverse.
    var root = try #require(try JSONSerialization.jsonObject(with: original) as? [String: Any])
    root["prism.hadamard.weight_names"] = Array((root["prism.hadamard.weight_names"] as! [String]).dropFirst())
    try JSONSerialization.data(withJSONObject: root).write(to: manifest)
    #expect(throws: CoreFailure.self) { _ = try NativePrismHadamardPreflight.inspect(directory: pack.directory) }
    try original.write(to: manifest)

    // Sharded weights are not the reviewed layout.
    let index = pack.directory.appendingPathComponent("model.safetensors.index.json")
    try Data("{\"weight_map\": {}}".utf8).write(to: index)
    #expect(throws: CoreFailure.self) { _ = try NativePrismHadamardPreflight.inspect(directory: pack.directory) }
    try FileManager.default.removeItem(at: index)

    // Another family passes through untouched.
    let other = FileManager.default.temporaryDirectory.appendingPathComponent("orvlet-prism-other-\(UUID().uuidString)")
    try FileManager.default.createDirectory(at: other, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: other) }
    try Data("{\"model_type\": \"qwen3_5\"}".utf8).write(to: other.appendingPathComponent("config.json"))
    #expect(try NativePrismHadamardPreflight.inspect(directory: other) == nil)
  }
}
