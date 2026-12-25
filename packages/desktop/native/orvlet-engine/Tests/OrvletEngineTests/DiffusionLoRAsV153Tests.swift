// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import Testing

@testable import OrvletEngine

@Suite(.serialized) struct DiffusionLoRAsV153Tests {
  init() { MetalLibraryAnchor.register }

  @Test func blendsTwoAdaptersAtTheirIndependentScales() throws {
    let folder = try temporaryFolder()
    defer { try? FileManager.default.removeItem(at: folder) }
    let first = try adapter(folder, name: "style", down: [1, 2, 3], up: [2, -1])
    let second = try adapter(folder, name: "light", down: [1, 0, 0], up: [1, 3])
    let selections = try DiffusionLoRAsV153.resolve([
      .init(path: first.path, scale: 0.5), .init(path: second.path, scale: -1),
    ])
    var weights = [
      "transformer_blocks.0.attn.to_q.weight": MLXArray([Float(1.0), 1, 1, 2, 2, 2]).reshaped(2, 3)
    ]

    try DiffusionLoRAsV153.merge(into: &weights, loras: selections, family: .flux)

    #expect(
      weights["transformer_blocks.0.attn.to_q.weight"]!.asArray(Float.self) == [
        1, 3, 4, -1.5, 1, 0.5,
      ])
  }

  @Test func zeroScaleValidatesTheAdapterWithoutChangingTheBaseWeight() throws {
    let folder = try temporaryFolder()
    defer { try? FileManager.default.removeItem(at: folder) }
    let file = try adapter(folder, name: "zero", down: [1, 2], up: [3, 4])
    let selection = try DiffusionLoRAsV153.resolve([.init(path: file.path, scale: 0)])
    let original = MLXArray([Float(5.0), 6, 7, 8]).reshaped(2, 2)
    var weights = ["transformer_blocks.0.attn.to_q.weight": original]

    try DiffusionLoRAsV153.merge(into: &weights, loras: selection, family: .flux)

    #expect(
      weights["transformer_blocks.0.attn.to_q.weight"]!.asArray(Float.self)
        == original.asArray(Float.self))
  }

  @Test func acceptsTheCommonKohyaDenoiserKeySpelling() throws {
    let folder = try temporaryFolder()
    defer { try? FileManager.default.removeItem(at: folder) }
    let file = folder.appendingPathComponent("kohya.safetensors")
    try MLX.save(
      arrays: [
        "lora_unet_down_blocks_0_attentions_0_to_q.lora_down.weight": MLXArray([Float(1.0), 0]).reshaped(
          1, 2),
        "lora_unet_down_blocks_0_attentions_0_to_q.lora_up.weight": MLXArray([Float(2.0)]).reshaped(1, 1),
      ], url: file)
    let selection = try DiffusionLoRAsV153.resolve([.init(path: file.path, scale: 1)])
    var weights = ["down_blocks.0.attentions.0.to_q.weight": MLXArray([Float(1.0), 1]).reshaped(1, 2)]

    try DiffusionLoRAsV153.merge(into: &weights, loras: selection, family: .stableDiffusion)

    #expect(weights["down_blocks.0.attentions.0.to_q.weight"]!.asArray(Float.self) == [3, 1])
  }

  @Test func appliesKohyaAlphaOverRankScaling() throws {
    let folder = try temporaryFolder()
    defer { try? FileManager.default.removeItem(at: folder) }
    let file = folder.appendingPathComponent("alpha.safetensors")
    try MLX.save(
      arrays: [
        "lora_unet_down_blocks_0_attentions_0_to_q.lora_down.weight": MLXArray([Float(1.0), 2, 3, 4])
          .reshaped(2, 2),
        "lora_unet_down_blocks_0_attentions_0_to_q.lora_up.weight": MLXArray([Float(1.0), 0, 0, 1])
          .reshaped(2, 2),
        "lora_unet_down_blocks_0_attentions_0_to_q.alpha": MLXArray([Float(1.0)]),
      ], url: file)
    let selection = try DiffusionLoRAsV153.resolve([.init(path: file.path, scale: 1)])
    var weights = [
      "down_blocks.0.attentions.0.to_q.weight": MLXArray([Float(0.0), 0, 0, 0]).reshaped(2, 2)
    ]

    try DiffusionLoRAsV153.merge(into: &weights, loras: selection, family: .stableDiffusion)

    #expect(
      weights["down_blocks.0.attentions.0.to_q.weight"]!.asArray(Float.self) == [0.5, 1, 1.5, 2])
  }

  @Test func rejectsInvalidSelectionsAndUnsupportedTensors() throws {
    let folder = try temporaryFolder()
    defer { try? FileManager.default.removeItem(at: folder) }
    let valid = try adapter(folder, name: "valid", down: [1], up: [1])
    #expect(throws: (any Error).self) {
      _ = try DiffusionLoRAsV153.resolve((0..<5).map { _ in .init(path: valid.path, scale: 1) })
    }
    #expect(throws: (any Error).self) {
      _ = try DiffusionLoRAsV153.resolve([.init(path: valid.path, scale: .infinity)])
    }
    #expect(throws: (any Error).self) {
      _ = try DiffusionLoRAsV153.resolve([
        .init(path: folder.appendingPathComponent("missing.safetensors").path, scale: 1)
      ])
    }

    let unpaired = folder.appendingPathComponent("unpaired.safetensors")
    try MLX.save(
      arrays: [
        "transformer.transformer_blocks.0.attn.to_q.lora_A.weight": MLXArray([Float(1.0), 2]).reshaped(
          1, 2)
      ], url: unpaired)
    let selection = try DiffusionLoRAsV153.resolve([.init(path: unpaired.path, scale: 1)])
    var weights = ["transformer_blocks.0.attn.to_q.weight": MLXArray([Float(1.0), 1]).reshaped(1, 2)]
    #expect(throws: (any Error).self) {
      try DiffusionLoRAsV153.merge(into: &weights, loras: selection, family: .flux)
    }

    let wrongShape = try adapter(folder, name: "wrong-shape", down: [1, 2, 3], up: [1])
    let wrong = try DiffusionLoRAsV153.resolve([.init(path: wrongShape.path, scale: 1)])
    #expect(throws: (any Error).self) {
      try DiffusionLoRAsV153.merge(into: &weights, loras: wrong, family: .flux)
    }
  }

  @Test func selectionIdentityChangesWhenScaleChanges() throws {
    let folder = try temporaryFolder()
    defer { try? FileManager.default.removeItem(at: folder) }
    let file = try adapter(folder, name: "identity", down: [1], up: [1])
    let single = try DiffusionLoRAsV153.resolve([.init(path: file.path, scale: 1)])
    let half = try DiffusionLoRAsV153.resolve([.init(path: file.path, scale: 0.5)])

    #expect(DiffusionLoRAsV153.variantIdentity(single) != DiffusionLoRAsV153.variantIdentity(half))
  }

  @Test func rejectsScalarDownWithAlphaBeforeReadingDimensionZero() throws {
    let folder = try temporaryFolder()
    defer { try? FileManager.default.removeItem(at: folder) }
    let file = folder.appendingPathComponent("scalar.safetensors")
    try MLX.save(arrays: [
      "transformer.transformer_blocks.0.attn.to_q.lora_A.weight": MLXArray(Float(1)),
      "transformer.transformer_blocks.0.attn.to_q.lora_B.weight": MLXArray([Float(2.0)]).reshaped(1, 1),
      "transformer.transformer_blocks.0.attn.to_q.alpha": MLXArray(Float(1)),
    ], url: file)
    let selected = try DiffusionLoRAsV153.resolve([.init(path: file.path, scale: 1)])
    var weights = ["transformer_blocks.0.attn.to_q.weight": MLXArray([Float(3.0)]).reshaped(1, 1)]
    #expect(throws: (any Error).self) {
      try DiffusionLoRAsV153.merge(into: &weights, loras: selected, family: .flux)
    }
    #expect(weights["transformer_blocks.0.attn.to_q.weight"]!.asArray(Float.self) == [3])
  }

  @Test func materializedHalfPrecisionReplacementsPreserveOrderedBlending() throws {
    let folder = try temporaryFolder()
    defer { try? FileManager.default.removeItem(at: folder) }
    let first = try adapter(folder, name: "first-half", down: [1, 2], up: [2, -1])
    let second = try adapter(folder, name: "second-half", down: [1, 0], up: [1, 3])
    let selected = try DiffusionLoRAsV153.resolve([.init(path: first.path, scale: 0.5), .init(path: second.path, scale: -1)])
    var weights = ["transformer_blocks.0.attn.to_q.weight": MLXArray([Float(1.0), 1, 2, 2]).reshaped(2, 2).asType(.float16)]
    try DiffusionLoRAsV153.merge(into: &weights, loras: selected, family: .flux)
    let result = try #require(weights["transformer_blocks.0.attn.to_q.weight"])
    #expect(result.dtype == .float16)
    #expect(result.asArray(Float.self) == [1, 3, -1.5, 1])
  }

  @Test func cancelledTaskInvokesTheActualMergerAndRefusesBeforeMutation() async throws {
    let folder = try temporaryFolder()
    defer { try? FileManager.default.removeItem(at: folder) }
    let file = try adapter(folder, name: "cancelled", down: [1], up: [1])
    let selected = try DiffusionLoRAsV153.resolve([.init(path: file.path, scale: 1)])
    let task = Task {
      var weights = ["transformer_blocks.0.attn.to_q.weight": MLXArray([Float(3.0)]).reshaped(1, 1)]
      withUnsafeCurrentTask { $0?.cancel() }
      do {
        try DiffusionLoRAsV153.merge(into: &weights, loras: selected, family: .flux)
        return false
      } catch is CancellationError {
        return weights["transformer_blocks.0.attn.to_q.weight"]!.asArray(Float.self) == [3]
      }
    }
    #expect(try await task.value)
  }

  @Test func readsOnlyBoundedMetadataAcrossActualTinyDenoiserShards() throws {
    let folder = try temporaryFolder()
    defer { try? FileManager.default.removeItem(at: folder) }
    let small = try metadataFile(folder, name: "small", header: [
      "norm.weight": ["dtype": "BF16", "shape": [2], "data_offsets": [0, 4]]
    ], payloadBytes: 4)
    let large = try metadataFile(folder, name: "large", header: [
      "linear.weight": ["dtype": "F16", "shape": [2, 3], "data_offsets": [0, 12]],
      "conv.weight": ["dtype": "F32", "shape": [2, 1, 1, 2], "data_offsets": [12, 28]],
    ], payloadBytes: 28)
    #expect(try DiffusionLoRAsV153.largestFloat32WeightBytes(in: [small, large]) == 24)
    // Reading an arbitrary byte payload is unnecessary: zero bytes suffice for geometry admission.
    #expect(try DiffusionLoRAsV153.largestFloat32WeightBytes(in: [small]) == 8)
  }

  @Test func metadataRefusesTruncationOversizeAndMalformedGeometry() throws {
    let folder = try temporaryFolder()
    defer { try? FileManager.default.removeItem(at: folder) }
    let source = folder.appendingPathComponent("geometry.safetensors")
    let good: [String: Any] = ["linear.weight": ["dtype": "F16", "shape": [2, 2], "data_offsets": [0, 8]]]
    #expect(try DiffusionLoRAsV153.largestFloat32WeightBytes(header: good, dataBytes: 8, source: source) == 16)
    let bad: [[String: Any]] = [
      ["linear.weight": ["dtype": "I8", "shape": [2, 2], "data_offsets": [0, 8]]],
      ["linear.weight": ["dtype": "F16", "shape": [true, 2], "data_offsets": [0, 8]]],
      ["linear.weight": ["dtype": "F16", "shape": [0, 2], "data_offsets": [0, 8]]],
      ["linear.weight": ["dtype": "F16", "shape": [2, 2], "data_offsets": [0, true]]],
      ["linear.weight": ["dtype": "F16", "shape": [2, 2], "data_offsets": [1, 9]]],
      ["linear.weight": ["dtype": "F16", "shape": [2, 2], "data_offsets": [0, 7]]],
      ["linear.weight": ["dtype": "F16", "shape": [2, 2], "data_offsets": [0, 9]]],
      ["linear.weight": ["dtype": "F16", "shape": [1_099_511_627_776, 1_099_511_627_776], "data_offsets": [0, 8]]],
      ["linear.weight": ["dtype": "F16", "shape": [2, 2], "data_offsets": [0, 8]],
       "other.weight": ["dtype": "F16", "shape": [2, 2], "data_offsets": [0, 8]]],
    ]
    for header in bad {
      #expect(throws: (any Error).self) {
        _ = try DiffusionLoRAsV153.largestFloat32WeightBytes(header: header, dataBytes: 8, source: source)
      }
    }
    #expect(throws: (any Error).self) {
      _ = try DiffusionLoRAsV153.largestFloat32WeightBytes(header: good, dataBytes: 9, source: source)
    }
    let truncated = folder.appendingPathComponent("truncated.safetensors")
    var bytes = littleEndianPrefix(32); bytes.append(Data([123]))
    try bytes.write(to: truncated)
    #expect(throws: (any Error).self) { _ = try DiffusionLoRAsV153.largestFloat32WeightBytes(in: [truncated]) }
    let oversized = folder.appendingPathComponent("oversized.safetensors")
    try littleEndianPrefix(DiffusionLoRAsV153.maximumHeaderBytes + 1).write(to: oversized)
    #expect(throws: (any Error).self) { _ = try DiffusionLoRAsV153.largestFloat32WeightBytes(in: [oversized]) }
    #expect(throws: (any Error).self) { _ = try DiffusionLoRAsV153.largestFloat32WeightBytes(in: []) }
  }

  @Test func legacyDiffusersAttentionPairsUseTheNormalizedExactTarget() throws {
    let folder = try temporaryFolder()
    defer { try? FileManager.default.removeItem(at: folder) }
    let file = folder.appendingPathComponent("legacy.safetensors")
    let prefix = "unet.down_blocks.0.attentions.0.transformer_blocks.0.attn1.to_out.0"
    try MLX.save(arrays: [
      prefix + ".lora.down.weight": MLXArray([Float(1), 0]).reshaped(1, 2),
      prefix + ".lora.up.weight": MLXArray([Float(2)]).reshaped(1, 1),
    ], url: file)
    let selections = try DiffusionLoRAsV153.resolve([.init(path: file.path, scale: 0.5)])
    let target = "down_blocks.0.attentions.0.transformer_blocks.0.attn1.to_out.weight"
    var weights = [target: MLXArray([Float(1), 1]).reshaped(1, 2)]
    try DiffusionLoRAsV153.merge(into: &weights, loras: selections, family: .stableDiffusion)
    #expect(weights[target]!.asArray(Float.self) == [2, 1])
    var wrongTarget = ["different.weight": MLXArray([Float(1), 1]).reshaped(1, 2)]
    #expect(throws: (any Error).self) {
      try DiffusionLoRAsV153.merge(into: &wrongTarget, loras: selections, family: .stableDiffusion)
    }
  }

  @Test func actualMergerAndComponentLoaderRefuseF64BeforeMLXConstruction() throws {
    let folder = try temporaryFolder()
    defer { try? FileManager.default.removeItem(at: folder) }
    let adapter = try metadataFile(folder, name: "unsupported-adapter", header: [
      "linear.lora_A.weight": ["dtype": "F64", "shape": [1, 1], "data_offsets": [0, 8]],
      "linear.lora_B.weight": ["dtype": "F64", "shape": [1, 1], "data_offsets": [8, 16]],
    ], payloadBytes: 16)
    let selected = try DiffusionLoRAsV153.resolve([.init(path: adapter.path, scale: 1)])
    var weights = ["linear.weight": MLXArray([Float(3)]).reshaped(1, 1)]
    #expect(throws: (any Error).self) {
      try DiffusionLoRAsV153.merge(into: &weights, loras: selected, family: .flux)
    }
    #expect(weights["linear.weight"]!.asArray(Float.self) == [3])
    let base = folder.appendingPathComponent("base")
    try FileManager.default.createDirectory(at: base, withIntermediateDirectories: true)
    _ = try metadataFile(base, name: "diffusion_pytorch_model", header: [
      "linear.weight": ["dtype": "F64", "shape": [2, 2], "data_offsets": [0, 32]],
    ], payloadBytes: 32)
    #expect(throws: (any Error).self) {
      try ImagePipelineLoader.loadWeights(ImageLoRALinearFixture(), directory: base, dtype: .float32)
    }
  }

  private func littleEndianPrefix(_ value: UInt64) -> Data {
    var length = value.littleEndian
    return withUnsafeBytes(of: &length) { Data($0) }
  }

  private func metadataFile(_ folder: URL, name: String, header: [String: Any], payloadBytes: Int) throws -> URL {
    let json = try JSONSerialization.data(withJSONObject: header, options: [.sortedKeys])
    var bytes = littleEndianPrefix(UInt64(json.count)); bytes.append(json)
    bytes.append(Data(repeating: 0, count: payloadBytes))
    let file = folder.appendingPathComponent(name + ".safetensors")
    try bytes.write(to: file)
    return file
  }

  private func adapter(_ folder: URL, name: String, down: [Float], up: [Float]) throws -> URL {
    let file = folder.appendingPathComponent("\(name).safetensors")
    try MLX.save(
      arrays: [
        "transformer.transformer_blocks.0.attn.to_q.lora_A.weight": MLXArray(down).reshaped(
          1, down.count),
        "transformer.transformer_blocks.0.attn.to_q.lora_B.weight": MLXArray(up).reshaped(
          up.count, 1),
      ], url: file)
    return file
  }

  private func temporaryFolder() throws -> URL {
    let folder = FileManager.default.temporaryDirectory.appendingPathComponent(
      "orvlet-diffusion-lora-\(UUID().uuidString)")
    try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
    return folder
  }
}
