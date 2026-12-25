// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import Testing
@testable import OrvletEngine

/// ModelOpt NVFP4 / FP8 import (specs/modelopt-checkpoint-import-row-2016.md). The synthetic
/// checkpoint is written here, so the test asserts the declared formats and the bounded error
/// report without a 21.6 GB download.
@Suite struct ModelOptImportRow2016Tests {
  static func configuration(groups: [String: Any], exclude: [String] = []) -> [String: Any] {
    ["model_type": "nemotron_h",
      "quantization_config": ["quant_method": "modelopt", "config_groups": groups,
        "exclude_modules": exclude]]
  }

  static func nvfp4Group() -> [String: Any] {
    ["g": ["weights": ["num_bits": 4, "type": "float", "group_size": 16]]]
  }

  static func fp8Group() -> [String: Any] {
    ["g": ["weights": ["num_bits": 8, "type": "float"]]]
  }

  /// One 2×32 NVFP4 layer whose values are exact in bf16, plus one BF16 tensor.
  static func checkpoint(at directory: URL) throws {
    try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
    // Values 0.5, 1, 1.5, 2, 3, 4, 6 and their negatives: code i in the low nibble, i+8 in the high.
    var packed = Data()
    for code in 0 ..< 16 { packed.append(UInt8(code | ((15 - code) << 4))) }
    // One E4M3 scale per 16 values: two groups per row, so four codes (1.0, 2.0 per row).
    let scales = Data([0x38, 0x40, 0x38, 0x40])
    var weights = Data()
    for _ in 0 ..< 2 { weights.append(packed) }
    var global = Float(0.5)
    let globalData = withUnsafeBytes(of: &global) { Data($0) }
    try NativeModelOptImport.writeSafetensors(named: "model.safetensors", tensors: [
      "model.layers.0.mlp.up_proj.weight": ("U8", [2, 16], weights),
      "model.layers.0.mlp.up_proj.weight_scale": ("F8_E4M3", [2, 2], scales),
      "model.layers.0.mlp.up_proj.weight_scale_2": ("F32", [], globalData),
      "model.embed_tokens.weight": ("BF16", [2], Data([0x00, 0x3F, 0x00, 0xC0])),
    ], to: directory)
    let config = Self.configuration(groups: Self.nvfp4Group(), exclude: ["model.embed_tokens"])
    try JSONSerialization.data(withJSONObject: config).write(to: directory.appendingPathComponent("config.json"))
  }

  @Test func mixedModelOptGroupsAreOneLayout() throws {
    let mixed = Self.configuration(groups: ["a": ["weights": ["num_bits": 8, "type": "float"]],
      "b": ["weights": ["num_bits": 4, "type": "float", "group_size": 16]]])
    let layout = NativeModelOptImport.layout(mixed)
    #expect(layout?.algorithms == [.fp8, .nvfp4])
    #expect(layout?.algorithm == .nvfp4)
    #expect(NativeModelOptImport.layout(Self.configuration(
      groups: ["g": ["weights": ["num_bits": 4, "type": "float", "group_size": 32]]])) == nil)
  }

  @Test func e4m3RoundTripCoversEveryFiniteCode() {
    for code in UInt8(0) ... UInt8(0x7E) {
      let value = NativeModelOptImport.float8(code)
      #expect(NativeModelOptImport.encodeFloat8(value) == code, "code \(code)")
      #expect(NativeModelOptImport.encodeFloat8(-value) == code | 0x80, "negative code \(code)")
    }
    #expect(NativeModelOptImport.encodeFloat8(449) == nil)
    #expect(NativeModelOptImport.float8(0x7F).isNaN)
  }

  @Test func bf16StaysInsideTheDeclaredBound() {
    var generator = SystemRandomNumberGenerator()
    for _ in 0 ..< 4096 {
      let value = Float.random(in: -1000 ... 1000, using: &generator)
      let restored = NativeModelOptImport.bfloat16Value(NativeModelOptImport.bfloat16(value))
      let relative = abs(restored - value) / max(abs(value), NativeModelOptImport.absoluteFloor)
      #expect(relative <= NativeModelOptImport.declaredRelativeBound)
    }
  }

  @Test func conversionIsExactAndDropsScaleTensors() throws {
    let root = FileManager.default.temporaryDirectory.appendingPathComponent("modelopt-2016-\(UUID().uuidString)")
    defer { try? FileManager.default.removeItem(at: root) }
    let source = root.appendingPathComponent("source")
    try Self.checkpoint(at: source)
    let configuration = Self.configuration(groups: Self.nvfp4Group(), exclude: ["model.embed_tokens"])
    let report = try NativeModelOptImport.convert(source: source, output: root.appendingPathComponent("out"),
      configuration: configuration, sidecar: nil)
    #expect(report.nvfp4Layers == 1)
    #expect(report.withinBound)
    #expect(report.layers.first?.maxRelativeError == 0)
    // 0.5 is a power of two, so blockScale * 0.5 stays exactly representable in E4M3.
    #expect(report.exactMLXNVFP4RepackAvailable)
    let output = root.appendingPathComponent("out")
    let header = try NativeModelOptImport.readHeader(output.appendingPathComponent("model.safetensors"))
    #expect(header.tensors["model.layers.0.mlp.up_proj.weight"]?.dtype == "BF16")
    #expect(header.tensors.keys.contains { $0.hasSuffix(".weight_scale") } == false)
    let config = try JSONSerialization.jsonObject(
      with: Data(contentsOf: output.appendingPathComponent("config.json"))) as? [String: Any]
    #expect(config?["quantization_config"] == nil)
  }

  @Test func largePackWritesBoundedShardsAndAnIndex() throws {
    let root = FileManager.default.temporaryDirectory.appendingPathComponent("modelopt-2016-shards-\(UUID().uuidString)")
    defer { try? FileManager.default.removeItem(at: root) }
    let source = root.appendingPathComponent("source")
    try Self.checkpoint(at: source)
    let configuration = Self.configuration(groups: Self.nvfp4Group(), exclude: ["model.embed_tokens"])
    let output = root.appendingPathComponent("out")
    // One byte over the first tensor forces every tensor into its own shard.
    let report = try NativeModelOptImport.convert(source: source, output: output,
      configuration: configuration, sidecar: nil, shardBytesLimit: 1)
    #expect(report.shards >= 2)
    #expect(report.convertedLayers == 1)
    #expect(report.layersOmitted == 0)
    let indexData = try Data(contentsOf: output.appendingPathComponent("model.safetensors.index.json"))
    let index = try JSONSerialization.jsonObject(with: indexData) as? [String: Any]
    let weightMap = index?["weight_map"] as? [String: String] ?? [:]
    #expect(weightMap["model.layers.0.mlp.up_proj.weight"] != nil)
    #expect(Set(weightMap.values).count == report.shards)
    for file in Set(weightMap.values) {
      #expect(FileManager.default.fileExists(atPath: output.appendingPathComponent(file).path))
    }
  }

  @Test func activationAndKVCacheScalesAreDroppedAndCounted() throws {
    let root = FileManager.default.temporaryDirectory.appendingPathComponent("modelopt-2016-scales-\(UUID().uuidString)")
    defer { try? FileManager.default.removeItem(at: root) }
    try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
    let one = Data([0, 0, 0x80, 0x3F])
    try NativeModelOptImport.writeSafetensors(named: "model.safetensors", tensors: [
      "a.proj.weight": ("F8_E4M3", [2, 2], Data(repeating: 0x38, count: 4)),
      "a.proj.weight_scale": ("F32", [], one),
      "a.proj.input_scale": ("F32", [1], one),
      "b.k_proj.weight": ("BF16", [2, 2], Data(repeating: 0, count: 8)),
      "b.k_proj.k_scale": ("F32", [1], one),
    ], to: root)
    let plan = try NativeModelOptImport.plan(directory: root, configuration: Self.configuration(groups: Self.fp8Group()),
      sidecar: nil)
    #expect(plan.layers.count == 1)
    #expect(plan.activationScalesDropped == 1)
    #expect(plan.kvCacheScalesDropped == 1)
    #expect(plan.copyThrough == ["b.k_proj.weight"])
  }

  @Test func pointingTheEngineAtTheCheckpointNamesTheImport() async throws {
    let root = FileManager.default.temporaryDirectory.appendingPathComponent("modelopt-2016-inspect-\(UUID().uuidString)")
    defer { try? FileManager.default.removeItem(at: root) }
    try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
    let config = Self.configuration(groups: Self.nvfp4Group())
    try JSONSerialization.data(withJSONObject: config).write(to: root.appendingPathComponent("config.json"))
    let readiness = await NativeModelReadiness.inspect(root)
    #expect(readiness.canLoad == false)
    #expect(readiness.reason.contains("import-modelopt"))
    #expect(readiness.reason.contains("NVFP4"))
  }

  @Test func bareFP8WeightIsRefusedByName() throws {
    let root = FileManager.default.temporaryDirectory.appendingPathComponent("modelopt-2016-bare-\(UUID().uuidString)")
    defer { try? FileManager.default.removeItem(at: root) }
    try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
    try NativeModelOptImport.writeSafetensors(named: "model.safetensors", tensors: [
      "x.weight": ("F8_E4M3", [2, 2], Data(repeating: 0x38, count: 4)),
    ], to: root)
    #expect(throws: CoreFailure.self) {
      _ = try NativeModelOptImport.plan(directory: root, configuration: Self.configuration(groups: Self.fp8Group()),
        sidecar: nil)
    }
  }
}
