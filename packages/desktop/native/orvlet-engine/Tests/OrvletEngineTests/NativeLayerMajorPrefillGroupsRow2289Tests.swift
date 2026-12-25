// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import MLXLMCommon
import MLXLLM
import MLXNN
import MLXVLM
import Testing
@testable import OrvletEngine

@Suite(.serialized) struct NativeLayerMajorPrefillGroupsRow2289Tests {
  init() { MetalLibraryAnchor.register }

  private static func makeTempDir() throws -> URL {
    let url = FileManager.default.temporaryDirectory.appendingPathComponent(
      "gemma4-row2289-\(UUID().uuidString)")
    try FileManager.default.createDirectory(at: url, withIntermediateDirectories: true)
    return url
  }

  private static func arrayData<T>(_ array: MLXArray, as type: T.Type) -> Data where T: HasDType {
    array.asArray(type).withUnsafeBytes { Data($0) }
  }

  /// Quantizes every `experts.switch_glu.{gate,up,down}_proj` on `model` in-place to 4-bit affine
  /// `QuantizedSwitchLinear` and writes an aligned streaming pack to `directory`.
  private static func quantizeAndWriteExpertPack(
    on model: Module,
    directory: URL,
    layers: Int,
    experts: Int
  ) throws {
    let named = model.namedModules()
    let byPath = Dictionary(named.map { ($0.0, $0.1) }, uniquingKeysWith: { first, _ in first })
    var tensors: [String: (dtype: String, shape: [Int], bytes: Data)] = [
      "language_model.model.a_norm.weight": ("BF16", [3], Data(repeating: 1, count: 6))
    ]
    var weightMap: [String: String] = [
      "language_model.model.a_norm.weight": "model.safetensors"
    ]

    for layer in 0..<layers {
      let gluPath = "language_model.model.layers.\(layer).experts.switch_glu"
      guard let glu = byPath[gluPath] else {
        throw CoreFailure(code: "invalid_model", message: "Missing \(gluPath)")
      }
      for projection in NativeGemma4ExpertStore.projectionNames {
        let projPath = "\(gluPath).\(projection)"
        guard let dense = byPath[projPath] as? SwitchLinear else {
          throw CoreFailure(code: "invalid_model", message: "Expected SwitchLinear at \(projPath)")
        }
        let bank = QuantizedSwitchLinear(dense, groupSize: 64, bits: 4, mode: .affine)
        let params = Dictionary(uniqueKeysWithValues: bank.parameters().flattened())
        let weight = params["weight"]!, scales = params["scales"]!, biases = params["biases"]!
        eval(weight, scales, biases)
        let base = NativeGemma4ExpertStore.tensorName(layer: layer, projection: projection, suffix: "")
        tensors[base + "weight"] = ("U32", weight.shape, arrayData(weight, as: UInt32.self))
        tensors[base + "scales"] = ("F32", scales.shape, arrayData(scales, as: Float.self))
        tensors[base + "biases"] = ("F32", biases.shape, arrayData(biases, as: Float.self))
        for suffix in NativeGemma4ExpertStore.suffixes {
          weightMap[base + suffix] = "model.safetensors"
        }
        glu.update(modules: ModuleChildren(values: [projection: .value(bank)]))
      }
    }
    eval(model.parameters())
    try NativeModelOptImport.writeSafetensors(
      named: "model.safetensors", tensors: tensors, to: directory)
    let config: [String: Any] = [
      "model_type": "gemma4",
      "text_config": [
        "model_type": "gemma4_text",
        "num_hidden_layers": layers,
        "num_experts": experts,
      ],
      "quantization": ["group_size": 64, "bits": 4, "mode": "affine"],
    ]
    try JSONSerialization.data(withJSONObject: config)
      .write(to: directory.appendingPathComponent("config.json"))
    try JSONSerialization.data(withJSONObject: ["metadata": [:], "weight_map": weightMap])
      .write(to: directory.appendingPathComponent("model.safetensors.index.json"))
  }

  private static func syntheticConfigJSON(layers: Int = 2, experts: Int = 32) throws -> Data {
    let config: [String: Any] = [
      "model_type": "gemma4",
      "vocab_size": 256,
      "tie_word_embeddings": true,
      "text_config": [
        "model_type": "gemma4_text",
        "vocab_size": 256,
        "hidden_size": 64,
        "num_hidden_layers": layers,
        "intermediate_size": 128,
        "num_attention_heads": 4,
        "num_key_value_heads": 2,
        "num_global_key_value_heads": 1,
        "head_dim": 64,
        "global_head_dim": 64,
        "num_kv_shared_layers": 0,
        "hidden_size_per_layer_input": 0,
        "sliding_window": 32,
        "sliding_window_pattern": 2,
        "max_position_embeddings": 4096,
        "rms_norm_eps": 1e-6,
        "final_logit_softcapping": 30.0,
        "enable_moe_block": true,
        "num_experts": experts,
        "top_k_experts": 8,
        "moe_intermediate_size": 64,
        "attention_k_eq_v": true,
        "layer_types": (0..<layers).map { $0 % 2 == 0 ? "sliding_attention" : "full_attention" },
        "tie_word_embeddings": true,
      ],
      "vision_config": [
        "model_type": "gemma4_vision",
        "num_hidden_layers": 1,
        "hidden_size": 64,
        "intermediate_size": 128,
        "num_attention_heads": 2,
        "num_key_value_heads": 2,
        "head_dim": 32,
        "patch_size": 16,
        "default_output_length": 4,
        "position_embedding_size": 64,
        "pooling_kernel_size": 2,
      ],
    ]
    return try JSONSerialization.data(withJSONObject: config)
  }

  @Test func groupSizeOverridesAnd8KPartitioningFollowContract() throws {
    #expect(NativeLayerMajorPrefillGroups.resolvedGroupSize(environmentValue: nil) == 4)
    #expect(NativeLayerMajorPrefillGroups.resolvedGroupSize(environmentValue: "") == 4)
    #expect(NativeLayerMajorPrefillGroups.resolvedGroupSize(environmentValue: "0") == 1)
    #expect(NativeLayerMajorPrefillGroups.resolvedGroupSize(environmentValue: "1") == 4)
    #expect(NativeLayerMajorPrefillGroups.resolvedGroupSize(environmentValue: "2") == 2)
    #expect(NativeLayerMajorPrefillGroups.resolvedGroupSize(environmentValue: "4") == 4)
    #expect(NativeLayerMajorPrefillGroups.resolvedGroupSize(environmentValue: "8") == 8)
    #expect(NativeLayerMajorPrefillGroups.resolvedGroupSize(environmentValue: "64") == 16)
    #expect(NativeGGUFPerformance().isDefaultExceptGPULayers)
    #expect(!NativeGGUFPerformance(groupedPrefill: true).isDefaultExceptGPULayers)

    let prefill = PrefillParameters(stepSize: 512, chunking: .remainder)
    let g4 = try #require(
      try NativeLayerMajorPrefillGroups.partitionRanges(total: 8192, prefill: prefill, groupSize: 4))
    #expect(g4.prefillCount == 16)
    #expect(g4.groups.count == 4)
    #expect(g4.groups[0].map(\.count) == [512, 512, 512, 512])
    #expect(g4.groups[3].map(\.count) == [512, 512, 512, 511, 1])
    #expect(g4.groups.flatMap { $0 }.reduce(0) { $0 + $1.count } == 8192)

    let g8 = try #require(
      try NativeLayerMajorPrefillGroups.partitionRanges(total: 8192, prefill: prefill, groupSize: 8))
    #expect(g8.groups.count == 2)
    #expect(g8.groups[0].count == 8)
    #expect(g8.groups[1].count == 9)
    #expect(g8.groups[1].last == (8191..<8192))
  }

  @Test func vlmGemma4LayerMajorGroupsMatchResidentAndUngroupedBitForBitAndReadAtMostOneOverG() throws {
    let rawDir = try Self.makeTempDir()
    let packDir = FileManager.default.temporaryDirectory.appendingPathComponent(
      "gemma4-row2289-pack-\(UUID().uuidString)")
    defer {
      try? FileManager.default.removeItem(at: rawDir)
      try? FileManager.default.removeItem(at: packDir)
    }

    let configData = try Self.syntheticConfigJSON(layers: 2, experts: 32)
    let vlmConfig = try JSONDecoder().decode(MLXVLM.Gemma4Configuration.self, from: configData)

    MLXRandom.seed(2289)
    let residentModel = MLXVLM.Gemma4(vlmConfig)
    try Self.quantizeAndWriteExpertPack(on: residentModel, directory: rawDir, layers: 2, experts: 32)
    _ = try NativeGemma4ExpertPack.build(source: rawDir, destination: packDir)
    let snapshotWeights = ModuleParameters.unflattened(
      Dictionary(uniqueKeysWithValues: residentModel.parameters().flattened()))

    func makeStreamedModel(slots: Int = 16) throws -> (any LanguageModel, NativeGemma4ExpertStore) {
      let m = MLXVLM.Gemma4(vlmConfig)
      quantize(model: m, groupSize: 64, bits: 4) { path, _ in path.contains(".experts.switch_glu.") }
      _ = try m.update(parameters: snapshotWeights, verify: .none)
      eval(m.parameters())
      let store = try NativeGemma4ExpertStore.install(on: m, directory: packDir, initialSlots: slots)
      store.allocatePool()
      return (LabPagedKVModelAdapter(base: m), store)
    }

    let residentWrapped: any LanguageModel = LabPagedKVModelAdapter(base: residentModel)
    // 257 tokens at stepSize 32 -> 8 prefill chunks of 32 + 1 final token, wrapping slidingWindow=32.
    let promptIds = (0..<257).map { Int32(($0 * 19 + 7) % 256) }
    let input = LMInput(tokens: MLXArray(promptIds))
    let decodeInput = LMInput.Text(tokens: MLXArray([Int32(42)]).reshaped(1, 1))
    final class ProgressCollector: @unchecked Sendable {
      var events: [Int] = []
      func append(_ value: Int) { events.append(value) }
    }
    let progressG1 = ProgressCollector()
    let progressG4 = ProgressCollector()

    func runScenario(
      model: any LanguageModel,
      store: NativeGemma4ExpertStore?,
      groupOverride: Int?,
      boundaryEnabled: Bool = true,
      progressSink: (@Sendable (Int) -> Void)? = nil
    ) throws -> (prefillLogits: MLXArray, decodeLogits: MLXArray, prefillBytes: UInt64) {
      try NativeLayerMajorPrefillGroups.$groupSizeOverride.withValue(groupOverride) {
        let cache = try model.newCache(parameters: nil)
        let boundary = NativePromptBoundary(model, enabled: boundaryEnabled)
        var prefill = PrefillParameters(stepSize: 32, chunking: .remainder)
        prefill.progress = { done, _ in progressSink?(done) }
        let prepared = try boundary.prepare(input, cache: cache, state: nil, prefill: prefill)
        guard case .logits(let out) = prepared else {
          throw CoreFailure(code: "provider_failure", message: "Expected .logits")
        }
        eval(out.logits)
        let prefillBytes = store?.statistics().readBytes ?? 0
        let next = boundary(decodeInput, cache: cache, state: nil)
        eval(next.logits)
        return (out.logits, next.logits, prefillBytes)
      }
    }

    let ref = try runScenario(model: residentWrapped, store: nil, groupOverride: 1)
    let (m1, s1) = try makeStreamedModel()
    let g1 = try runScenario(model: m1, store: s1, groupOverride: 1) { progressG1.append($0) }
    let bytesG1 = g1.prefillBytes

    let (m4, s4) = try makeStreamedModel()
    let g4 = try runScenario(model: m4, store: s4, groupOverride: 4) { progressG4.append($0) }
    let bytesG4 = g4.prefillBytes

    let (m8, s8) = try makeStreamedModel()
    let g8 = try runScenario(model: m8, store: s8, groupOverride: 8)
    let bytesG8 = g8.prefillBytes

    // Also verify promptReuse=false (enabled: false) + single-window pool capacity (36 >= 32 experts).
    let (m4Uncached, s4Uncached) = try makeStreamedModel(slots: 36)
    let g4Uncached = try runScenario(
      model: m4Uncached, store: s4Uncached, groupOverride: 4, boundaryEnabled: false)

    #expect(MLX.arrayEqual(ref.prefillLogits, g1.prefillLogits).item(Bool.self))
    #expect(MLX.arrayEqual(ref.prefillLogits, g4.prefillLogits).item(Bool.self))
    #expect(MLX.arrayEqual(ref.prefillLogits, g8.prefillLogits).item(Bool.self))
    #expect(MLX.arrayEqual(ref.prefillLogits, g4Uncached.prefillLogits).item(Bool.self))
    #expect(MLX.arrayEqual(ref.decodeLogits, g1.decodeLogits).item(Bool.self))
    #expect(MLX.arrayEqual(ref.decodeLogits, g4.decodeLogits).item(Bool.self))
    #expect(MLX.arrayEqual(ref.decodeLogits, g8.decodeLogits).item(Bool.self))
    #expect(MLX.arrayEqual(ref.decodeLogits, g4Uncached.decodeLogits).item(Bool.self))

    #expect(progressG1.events == progressG4.events)
    #expect(bytesG1 > 0)
    #expect(bytesG4 * 4 <= bytesG1, "expected G=4 bytes (\(bytesG4)) <= 1/4 of G=1 (\(bytesG1))")
    #expect(bytesG8 * 8 <= bytesG1, "expected G=8 bytes (\(bytesG8)) <= 1/8 of G=1 (\(bytesG1))")
    #expect(g4Uncached.prefillBytes * 4 <= bytesG1)
  }

  @Test func llmGemma4ModelResumeMatchesUngroupedBitForBitAndReadsAtMostOneOverG() throws {
    let rawDir = try Self.makeTempDir()
    let packDir = FileManager.default.temporaryDirectory.appendingPathComponent(
      "gemma4-llm-row2289-pack-\(UUID().uuidString)")
    defer {
      try? FileManager.default.removeItem(at: rawDir)
      try? FileManager.default.removeItem(at: packDir)
    }

    let configData = try Self.syntheticConfigJSON(layers: 2, experts: 32)
    let llmConfig = try JSONDecoder().decode(MLXLLM.Gemma4Configuration.self, from: configData)

    MLXRandom.seed(4478)
    let residentLLM = MLXLLM.Gemma4Model(llmConfig)
    try Self.quantizeAndWriteExpertPack(on: residentLLM, directory: rawDir, layers: 2, experts: 32)
    _ = try NativeGemma4ExpertPack.build(source: rawDir, destination: packDir)
    let snapshotWeights = ModuleParameters.unflattened(
      Dictionary(uniqueKeysWithValues: residentLLM.parameters().flattened()))

    func makeStreamedLLM() throws -> (MLXLLM.Gemma4Model, NativeGemma4ExpertStore) {
      let m = MLXLLM.Gemma4Model(llmConfig)
      quantize(model: m, groupSize: 64, bits: 4) { path, _ in path.contains(".experts.switch_glu.") }
      _ = try m.update(parameters: snapshotWeights, verify: .none)
      eval(m.parameters())
      let store = try NativeGemma4ExpertStore.install(on: m, directory: packDir, initialSlots: 16)
      store.allocatePool()
      return (m, store)
    }

    // 289 tokens at stepSize 36 -> 8 chunks of 36 (>= 33) + 1 final token.
    let promptIds = (0..<289).map { Int32(($0 * 23 + 11) % 256) }
    let input = LMInput(tokens: MLXArray(promptIds))
    let prefill = PrefillParameters(stepSize: 36, chunking: .remainder)

    func runLLM(_ model: any LanguageModel, groupOverride: Int) throws -> MLXArray {
      try NativeLayerMajorPrefillGroups.$groupSizeOverride.withValue(groupOverride) {
        let cache = try model.newCache(parameters: nil)
        let boundary = NativePromptBoundary(model)
        let prepared = try boundary.prepare(input, cache: cache, state: nil, prefill: prefill)
        guard case .logits(let out) = prepared else {
          throw CoreFailure(code: "provider_failure", message: "Expected .logits")
        }
        eval(out.logits)
        return out.logits
      }
    }

    let refLogits = try runLLM(residentLLM, groupOverride: 1)
    let (m1, s1) = try makeStreamedLLM()
    let g1Logits = try runLLM(m1, groupOverride: 1)
    let bytes1 = s1.statistics().readBytes

    let (m4, s4) = try makeStreamedLLM()
    let g4Logits = try runLLM(m4, groupOverride: 4)
    let bytes4 = s4.statistics().readBytes

    #expect(MLX.arrayEqual(refLogits, g1Logits).item(Bool.self))
    #expect(MLX.arrayEqual(refLogits, g4Logits).item(Bool.self))
    #expect(bytes4 * 4 <= bytes1, "expected LLM G=4 bytes (\(bytes4)) <= 1/4 of G=1 (\(bytes1))")
  }
}
