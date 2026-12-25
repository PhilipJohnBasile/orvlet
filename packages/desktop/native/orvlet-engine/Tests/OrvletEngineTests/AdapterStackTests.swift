// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import MLXLLM
import MLXLMCommon
import MLXNN
import Testing
@testable import OrvletEngine

/// Stacked adapters (specs/train-and-export.md, "Stacked adapters") on a tiny randomly initialized
/// Qwen3 built in memory; no model files are needed.
@Suite(.serialized) struct AdapterStackTests {
  init() { MetalLibraryAnchor.register }

  private func tinyModel() async throws -> any LanguageModel {
    let model = try await LLMTypeRegistry.shared.createModel(configuration: AdapterTests.tinyQwen3, modelType: "qwen3")
    eval(model)
    return model
  }

  /// Another model with the same base weights as `model`.
  private func clone(_ model: any LanguageModel) async throws -> any LanguageModel {
    let copy = try await tinyModel()
    try copy.update(parameters: model.parameters(), verify: .all)
    eval(copy)
    return copy
  }

  private func folder() throws -> URL {
    let url = FileManager.default.temporaryDirectory.appendingPathComponent("orvlet-adapter-stack-\(UUID().uuidString)", isDirectory: true)
    try FileManager.default.createDirectory(at: url, withIntermediateDirectories: true)
    return url
  }

  /// Writes an adapter (weights, mlx-lm config, Orvlet record). Without `arrays`, random LoRA weights of
  /// the right shapes for the last `numLayers` layers.
  @discardableResult
  private func write(root: URL, id: String, numLayers: Int = 2, rank: Int = 4, fineTuneType: String = "lora",
    arrays given: [String: MLXArray]? = nil) async throws -> [String: MLXArray] {
    let directory = root.appendingPathComponent(id, isDirectory: true)
    try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
    var arrays = given ?? [:]
    if given == nil {
      let source = try await tinyModel()
      let container = try LoRAContainer.from(model: source,
        configuration: LoRAConfiguration(numLayers: numLayers, loraParameters: .init(rank: rank, scale: 10)))
      for (key, value) in container.parameters.flattened() {
        arrays[key] = key.hasSuffix("lora_b") ? MLXRandom.normal(value.shape) * 0.1 : value
      }
    }
    let weights = directory.appendingPathComponent("adapters.safetensors")
    try MLX.save(arrays: arrays, url: weights)
    let configuration: [String: Any] = [
      "fine_tune_type": fineTuneType, "num_layers": numLayers, "lora_parameters": ["rank": rank, "scale": 10.0, "dropout": 0.0],
    ]
    try JSONSerialization.data(withJSONObject: configuration).write(to: directory.appendingPathComponent("adapter_config.json"))
    let record: [String: Any] = [
      "format": "orvlet.adapter", "version": 1, "id": id, "baseModel": "orvlet/tiny",
      "adapterSHA256": try EngineResolvedAdapter.sha256(weights),
    ]
    try JSONSerialization.data(withJSONObject: record).write(to: directory.appendingPathComponent(".orvlet-adapter.json"))
    return arrays
  }

  private func stack(_ root: URL, _ members: [(String, Float)]) throws -> EngineAdapterStack {
    EngineAdapterStack(members: try members.map { .init(adapter: try EngineResolvedAdapter.resolve($0.0, adaptersDirectory: root.path), weight: $0.1) })
  }

  private func logits(_ model: any LanguageModel) -> MLXArray {
    let output = model(MLXArray([Int32(1), 5, 9, 17])[.newAxis, .ellipsis], cache: nil)
    eval(output)
    return output
  }

  private func linear(_ model: any LanguageModel, _ path: String) throws -> Linear {
    try #require(model.namedModules().first { $0.0 == path }?.1 as? Linear, "\(path) is a linear layer")
  }

  /// Equal up to float32 GPU rounding, relative to the values' size (matrix products on the GPU sum
  /// in another order than the reference).
  private func close(_ a: MLXArray, _ b: MLXArray, _ tolerance: Float = 2e-3) -> Bool {
    let difference = abs(a - b).max().item(Float.self)
    let size = max(1, abs(b).max().item(Float.self))
    if difference > tolerance * size { print("difference \(difference) at size \(size)") }
    return difference <= tolerance * size
  }

  @Test func anAdapterAndItsNegativeCancelAndTwoHalvesMakeTheWhole() async throws {
    let root = try folder()
    defer { try? FileManager.default.removeItem(at: root) }
    let arrays = try await write(root: root, id: "tone")
    try await write(root: root, id: "tone-copy", arrays: arrays)

    let base = try await tinyModel()
    let single = try await clone(base)
    let halves = try await clone(base)
    let cancelled = try await clone(base)
    let before = logits(base)
    #expect(close(logits(try await clone(base)), before), "a clone has the base weights")
    try stack(root, [("tone", 1)]).apply(to: single)
    try stack(root, [("tone", 0.5), ("tone-copy", 0.5)]).apply(to: halves)
    try stack(root, [("tone", 1), ("tone-copy", -1)]).apply(to: cancelled)
    #expect(!close(before, logits(single)), "the adapter changes the logits")
    // Whole-model logits pass two layers of random updates, so rounding grows; the layer-level
    // test below checks the arithmetic tightly.
    #expect(close(logits(halves), logits(single), 1e-2), "two halves of one adapter equal the adapter")
    #expect(close(logits(cancelled), before, 1e-2), "an adapter and its negative leave the base model")
  }

  @Test func eachLayerGetsTheBaseOutputPlusEveryAdaptersWeightedUpdate() async throws {
    let root = try folder()
    defer { try? FileManager.default.removeItem(at: root) }
    let deep = try await write(root: root, id: "deep", numLayers: 2, rank: 4)
    let shallow = try await write(root: root, id: "shallow", numLayers: 1, rank: 2)
    let base = try await tinyModel()
    let stacked = try await clone(base)
    try stack(root, [("deep", 1), ("shallow", -0.5)]).apply(to: stacked)

    // A layer both adapters touch, and one only the deep adapter touches (the shallow one adds zeros).
    let both = try #require(shallow.keys.first { $0.hasPrefix("model.layers.1.") && $0.hasSuffix(".lora_a") })
    let only = try #require(deep.keys.first { $0.hasPrefix("model.layers.0.") && $0.hasSuffix(".lora_a") })
    #expect(shallow.keys.allSatisfy { !$0.hasPrefix("model.layers.0.") })
    for key in [both, only] {
      let path = String(key.dropLast(".lora_a".count))
      let x = MLXRandom.normal([3, deep[key]!.shape[0]])
      var expected = try linear(base, path)(x)
      expected = expected + 10 * 1 * matmul(matmul(x, deep[path + ".lora_a"]!), deep[path + ".lora_b"]!)
      if let a = shallow[path + ".lora_a"], let b = shallow[path + ".lora_b"] {
        expected = expected + 10 * -0.5 * matmul(matmul(x, a), b)
      }
      let actual = try linear(stacked, path)(x)
      eval(expected, actual)
      #expect(close(actual, expected), "\(path)")
    }
    // The stacked layers have the summed rank.
    let parameters = Dictionary(uniqueKeysWithValues: stacked.parameters().flattened())
    #expect(parameters[both]?.shape[1] == 6)
  }

  @Test func doraInAStackAndBadStacksAreRefused() async throws {
    let root = try folder()
    defer { try? FileManager.default.removeItem(at: root) }
    try await write(root: root, id: "plain")
    try await write(root: root, id: "magnitude", fineTuneType: "dora")
    let model = try await tinyModel()
    #expect(throws: CoreFailure.self) { try stack(root, [("plain", 1), ("magnitude", 1)]).apply(to: model) }

    func params(_ json: String) throws -> EngineControl.Params { try JSONDecoder().decode(EngineControl.Params.self, from: Data(json.utf8)) }
    let profile = try EngineControl.loadProfile(params(#"{"adapters":[{"id":"plain","weight":0.5},{"id":"other"}]}"#))
    #expect(profile.adapters == [NativeAdapterWeight(id: "plain", weight: 0.5), NativeAdapterWeight(id: "other", weight: 1)])
    for bad in [#"{"adapters":[{"id":"a"},{"id":"a"}]}"#, #"{"adapters":[{"id":"a","weight":5}]}"#, #"{"adapters":[]}"#,
      #"{"adapters":[{"id":"a"},{"id":"b"},{"id":"c"},{"id":"d"},{"id":"e"}]}"#, #"{"adapter":"a","adapters":[{"id":"b"}]}"#,
      #"{"adapters":[{"id":"Bad"}]}"#] {
      #expect(throws: CoreFailure.self, "\(bad)") { try EngineControl.loadProfile(params(bad)) }
    }
    var preset = EngineModelPreset(model: "m")
    preset.adapters = [NativeAdapterWeight(id: "plain"), NativeAdapterWeight(id: "other", weight: -1)]
    #expect(preset.problem == nil && preset.profile.adapters?.count == 2)
    preset.adapter = "plain"
    #expect(preset.problem != nil)
    // A stack-weight change is an adapter-only layer replacement.
    #expect(!EngineModelHost.needsReload(loadedID: "m", loadedProfile: NativeLoadProfile(adapters: [.init(id: "a")]), requestedID: "m",
      requested: NativeLoadProfile(adapters: [.init(id: "a", weight: 0.5)])))
  }
}

/// Row 1107 defence in depth: the engine's own in-place check uses the same 512 MiB bound.
@Suite struct AdapterInPlaceTransitionBoundTests {
  private func stack(_ sizes: [UInt64]) -> EngineAdapterStack {
    EngineAdapterStack(members: sizes.enumerated().map { index, bytes in
      .init(adapter: EngineResolvedAdapter(id: "a\(index)", directory: URL(fileURLWithPath: "/nonexistent"), baseModel: "m",
        fineTuneType: .lora, numLayers: 1, rank: 1, scale: 1, keys: nil, weightsSHA256: String(repeating: "0", count: 64),
        weightsBytes: bytes), weight: 1)
    })
  }

  @Test func inPlaceSwapStaysWithinTheResidentOverhead() {
    let limit = EngineAdapterStack.maximumInPlaceTransitionBytes
    #expect(limit == 512 << 20)
    #expect(EngineModelHost.maximumAdapterTransitionBytes == limit)
    #expect(EngineAdapterStack.inPlaceTransitionFits(currentBytes: 0, next: nil))
    #expect(EngineAdapterStack.inPlaceTransitionFits(currentBytes: 256 << 20, next: stack([256 << 20])))
    #expect(!EngineAdapterStack.inPlaceTransitionFits(currentBytes: 256 << 20, next: stack([256 << 20, 1])))
    #expect(!EngineAdapterStack.inPlaceTransitionFits(currentBytes: limit + 1, next: nil))
    #expect(!EngineAdapterStack.inPlaceTransitionFits(currentBytes: 1, next: stack([UInt64.max])))
    #expect(!EngineModelHost.adapterTransitionFits(current: .success(stack([300 << 20])), next: .success(stack([300 << 20]))))
    #expect(EngineModelHost.adapterTransitionFits(current: .success(nil), next: .success(stack([100 << 20]))))
    #expect(!EngineModelHost.adapterTransitionFits(current: .failure(CoreFailure(code: "x", message: "x")), next: .success(nil)))
  }
}
