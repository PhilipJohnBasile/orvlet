// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import Testing
@testable import OrvletEngine

/// Row 2540: compressed-tensors NVFP4 (`weight_packed`, `weight_global_scale` as a divisor) and per-channel FP8 (one BF16 scale per
/// output row) convert through the same bounded import as ModelOpt checkpoints.
@Suite struct ModelOptCompressedTensorsRow2540Tests {
  static func weights(_ directory: URL, name: String) throws -> Data {
    let header = try NativeModelOptImport.readHeader(directory.appendingPathComponent("model.safetensors"))
    let tensor = try #require(header.tensors[name])
    return try NativeModelOptImport.read(directory: directory, tensor: tensor, header: header)
  }

  @Test func compressedTensorsNVFP4DequantizesLikeTheModelOptLayout() throws {
    let root = FileManager.default.temporaryDirectory.appendingPathComponent("ct-2540-\(UUID().uuidString)")
    defer { try? FileManager.default.removeItem(at: root) }
    // The ModelOpt fixture: global 0.5. The compressed-tensors twin stores the same layer with the inverse global scale 2.0.
    let modelOpt = root.appendingPathComponent("modelopt")
    try ModelOptImportRow2016Tests.checkpoint(at: modelOpt)
    let expected = try NativeModelOptImport.convert(source: modelOpt, output: root.appendingPathComponent("expected"),
      configuration: ModelOptImportRow2016Tests.configuration(groups: ModelOptImportRow2016Tests.nvfp4Group(),
        exclude: ["model.embed_tokens"]), sidecar: nil)
    #expect(expected.nvfp4Layers == 1)

    let source = root.appendingPathComponent("ct")
    try FileManager.default.createDirectory(at: source, withIntermediateDirectories: true)
    var packed = Data()
    for code in 0 ..< 16 { packed.append(UInt8(code | ((15 - code) << 4))) }
    var weights = Data()
    for _ in 0 ..< 2 { weights.append(packed) }
    var global = Float(2)
    let globalData = withUnsafeBytes(of: &global) { Data($0) }
    var inputGlobal = Float(7)
    let inputData = withUnsafeBytes(of: &inputGlobal) { Data($0) }
    try NativeModelOptImport.writeSafetensors(named: "model.safetensors", tensors: [
      "model.layers.0.mlp.up_proj.weight_packed": ("U8", [2, 16], weights),
      "model.layers.0.mlp.up_proj.weight_scale": ("F8_E4M3", [2, 2], Data([0x38, 0x40, 0x38, 0x40])),
      "model.layers.0.mlp.up_proj.weight_global_scale": ("F32", [1], globalData),
      "model.layers.0.mlp.up_proj.input_global_scale": ("F32", [1], inputData),
      "model.embed_tokens.weight": ("BF16", [2], Data([0x00, 0x3F, 0x00, 0xC0])),
    ], to: source)
    let configuration: [String: Any] = ["model_type": "qwen3",
      "quantization_config": ["quant_method": "compressed-tensors", "format": "nvfp4-pack-quantized",
        "config_groups": ["group_0": ["weights": ["num_bits": 4, "type": "float", "group_size": 16]]],
        "ignore": ["model.embed_tokens"]]]
    try JSONSerialization.data(withJSONObject: configuration).write(to: source.appendingPathComponent("config.json"))

    let report = try NativeModelOptImport.convert(source: source, output: root.appendingPathComponent("out"),
      configuration: configuration, sidecar: nil)
    #expect(report.nvfp4Layers == 1)
    #expect(report.withinBound)
    #expect(report.activationScalesDropped == 1)
    let name = "model.layers.0.mlp.up_proj.weight"
    #expect(try Self.weights(root.appendingPathComponent("out"), name: name)
      == Self.weights(root.appendingPathComponent("expected"), name: name))
  }

  @Test func perChannelFP8UsesOneBF16ScalePerRow() throws {
    let root = FileManager.default.temporaryDirectory.appendingPathComponent("ct-fp8-2540-\(UUID().uuidString)")
    defer { try? FileManager.default.removeItem(at: root) }
    let source = root.appendingPathComponent("src")
    try FileManager.default.createDirectory(at: source, withIntermediateDirectories: true)
    // E4M3 codes 0x38 = 1.0 and 0x40 = 2.0; row 0 scaled by 2.0 (BF16 0x4000), row 1 by 0.5 (BF16 0x3F00).
    let codes = Data([0x38, 0x40, 0x38, 0x40, 0x38, 0x40, 0x38, 0x40])
    try NativeModelOptImport.writeSafetensors(named: "model.safetensors", tensors: [
      "model.layers.0.mlp.down_proj.weight": ("F8_E4M3", [2, 4], codes),
      "model.layers.0.mlp.down_proj.weight_scale": ("BF16", [2, 1], Data([0x00, 0x40, 0x00, 0x3F])),
    ], to: source)
    let configuration: [String: Any] = ["model_type": "qwen3",
      "quantization_config": ["quant_method": "compressed-tensors", "format": "float-quantized",
        "config_groups": ["group_0": ["weights": ["num_bits": 8, "type": "float", "strategy": "channel"]]]]]
    try JSONSerialization.data(withJSONObject: configuration).write(to: source.appendingPathComponent("config.json"))
    let report = try NativeModelOptImport.convert(source: source, output: root.appendingPathComponent("out"),
      configuration: configuration, sidecar: nil)
    #expect(report.withinBound)
    let data = try Self.weights(root.appendingPathComponent("out"), name: "model.layers.0.mlp.down_proj.weight")
    let values = stride(from: 0, to: data.count, by: 2).map { index -> Float in
      NativeModelOptImport.bfloat16Value(UInt16(data[index]) | (UInt16(data[index + 1]) << 8))
    }
    #expect(values == [2, 4, 2, 4, 0.5, 1, 0.5, 1])
  }
}
