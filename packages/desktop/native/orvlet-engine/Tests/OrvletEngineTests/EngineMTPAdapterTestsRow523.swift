// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import MLXNN
import Testing
@testable import OrvletEngine

@Suite(.serialized) struct EngineMTPAdapterTestsRow523 {
  /// Locates MLX's Metal library when this suite runs in its own test process.
  init() { MetalLibraryAnchor.register }

  private let checkpoint = String(repeating: "a", count: 64)
  private let tokenizer = String(repeating: "b", count: 64)

  private final class TinyLinear: Module {
    @ParameterInfo(key: "weight") var weight: MLXArray
    override init() {
      _weight.wrappedValue = MLXArray([1.0, 2.0, 3.0, 4.0] as [Float]).reshaped(2, 2)
      super.init()
    }
  }

  private final class TinyMTP: Module {
    @ModuleInfo(key: "fc") var fc: TinyLinear
    override init() {
      _fc.wrappedValue = TinyLinear()
      super.init()
    }
  }

  private final class TinyDrafter: Module {
    @ModuleInfo(key: "mtp") var mtp: TinyMTP
    override init() {
      _mtp.wrappedValue = TinyMTP()
      super.init()
    }
  }

  private final class DuplicateDrafter: Module {
    @ModuleInfo(key: "mtp") var mtp: TinyMTP
    @ModuleInfo(key: "mtp.fc") var duplicate: TinyLinear
    override init() {
      _mtp.wrappedValue = TinyMTP()
      _duplicate.wrappedValue = TinyLinear()
      super.init()
    }
  }

  private func flattenedParameters(_ module: Module) -> [String: MLXArray] {
    Dictionary(module.parameters().flattened(), uniquingKeysWith: { first, _ in first })
  }

  private func folder() throws -> URL {
    let root = FileManager.default.temporaryDirectory.appendingPathComponent("orvlet-mtp-adapter-row523-\(UUID().uuidString)", isDirectory: true)
    try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
    return root
  }

  private func writeAdapter(_ root: URL, arrays: [String: MLXArray]? = nil) throws -> EngineResolvedMTPAdapter {
    let directory = root.appendingPathComponent("mtp-test", isDirectory: true)
    try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
    let weights = arrays ?? [
      "mtp.fc.lora_a": MLXArray([1.0, 0.0] as [Float]).reshaped(2, 1),
      "mtp.fc.lora_b": MLXArray([1.0, 0.0] as [Float]).reshaped(1, 2),
    ]
    let weightsURL = directory.appendingPathComponent(EngineResolvedMTPAdapter.weightsName)
    try MLX.save(arrays: weights, url: weightsURL)
    let manifest: [String: Any] = [
      "format": "orvlet.mtp-adapter",
      "version": 1,
      "baseModel": "orvlet/tiny-qwen",
      "modelType": "qwen3_5",
      "mtpDepth": 1,
      "fineTuneType": "mtp-lora",
      "baseCheckpointSHA256": checkpoint,
      "tokenizerSHA256": tokenizer,
      "weightsFile": EngineResolvedMTPAdapter.weightsName,
      "weightsSHA256": try EngineResolvedAdapter.sha256(weightsURL),
      "rank": 1,
      "scale": 2.0,
      "targets": ["mtp.fc"],
    ]
    let data = try JSONSerialization.data(withJSONObject: manifest)
    try data.write(to: directory.appendingPathComponent(EngineResolvedMTPAdapter.manifestName))
    return try EngineResolvedMTPAdapter.resolve("mtp-test", adaptersDirectory: root.path,
      baseModel: "orvlet/tiny-qwen", baseCheckpointSHA256: checkpoint, tokenizerSHA256: tokenizer)
  }

  @Test func appliesOnlyTheCheckedMTPDelta() throws {
    let root = try folder()
    defer { try? FileManager.default.removeItem(at: root) }
    let adapter = try writeAdapter(root)
    let drafter = TinyDrafter()
    // Module updates replace an MLXArray's contents in place, so keep a value copy of the base.
    let live = flattenedParameters(drafter)["mtp.fc.weight"]!
    let base = MLXArray(live.asArray(Float.self), live.shape)
    try adapter.apply(to: drafter)
    let updated = flattenedParameters(drafter)["mtp.fc.weight"]!
    let expected = base + MLXArray([2.0, 0.0, 0.0, 0.0] as [Float]).reshaped(2, 2)
    eval(updated, expected)
    #expect((abs(updated - expected).max().item(Float.self)) < 1e-5)
  }

  @Test func refusesWrongCheckpointAndMalformedAdapterWeights() throws {
    let root = try folder()
    defer { try? FileManager.default.removeItem(at: root) }
    let wrong = try writeAdapter(root)
    #expect(throws: CoreFailure.self) {
      try EngineResolvedMTPAdapter.resolve("mtp-test", adaptersDirectory: root.path,
        baseModel: "orvlet/other", baseCheckpointSHA256: checkpoint, tokenizerSHA256: tokenizer)
    }
    _ = wrong

    let mismatchRoot = try folder()
    defer { try? FileManager.default.removeItem(at: mismatchRoot) }
    let bad = try writeAdapter(mismatchRoot, arrays: [
      "mtp.fc.lora_a": MLXArray([1.0] as [Float]).reshaped(1, 1),
      "mtp.fc.lora_b": MLXArray([0.0, 1.0] as [Float]).reshaped(1, 2),
    ])
    let drafter = TinyDrafter()
    let before = flattenedParameters(drafter)["mtp.fc.weight"]!
    #expect(throws: CoreFailure.self) { try bad.apply(to: drafter) }
    let after = flattenedParameters(drafter)["mtp.fc.weight"]!
    eval(before, after)
    #expect((abs(before - after).max().item(Float.self)) == 0)
  }

  @Test func rejectsDuplicateFlattenedDrafterParameterNames() throws {
    let root = try folder()
    defer { try? FileManager.default.removeItem(at: root) }
    let adapter = try writeAdapter(root)
    let drafter = DuplicateDrafter()
    #expect(drafter.parameters().flattened().filter { $0.0 == "mtp.fc.weight" }.count == 2)
    #expect(throws: CoreFailure.self) { try adapter.apply(to: drafter) }
  }
}
