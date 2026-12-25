// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import MLXLLM
import MLXLMCommon
import MLXNN
import Testing
@testable import OrvletEngine

/// Row 1712 (specs/orvlet-engine-recipe-requantization-row-1712.md): per-path recipe quantization,
/// shard-by-shard conversion under a free-disk floor, and the metadata verifier.
/// Real-model checks are gated on `ORVLET_ENGINE_TEST_ROW1712_OUTPUT` (a converted folder to reload)
/// and `ORVLET_ENGINE_TEST_MODEL_HOME` (imatrix collection on mlx-community/Qwen3-0.6B-bf16).
@Suite(.serialized) struct RecipeRequantizationRow1712Tests {
  init() { MetalLibraryAnchor.register }

  static let tinyQwen3 = #"""
    {"model_type":"qwen3","hidden_size":64,"num_hidden_layers":2,"intermediate_size":128,
     "num_attention_heads":2,"num_key_value_heads":1,"head_dim":32,"rms_norm_eps":1e-6,"vocab_size":96,
     "rope_theta":10000,"tie_word_embeddings":true,"max_position_embeddings":512}
    """#

  static let recipeJSON = #"""
    {"default":{"bits":4,"group_size":64},
     "rules":[{"pattern":"model.embed_tokens","bits":8,"group_size":32},
              {"pattern":"model.layers.*.mlp.down_proj","bits":6,"group_size":64},
              {"pattern":"model.layers.1.self_attn.o_proj","keep":true}]}
    """#

  final class Folder {
    let url: URL
    init() throws {
      url = FileManager.default.temporaryDirectory.appendingPathComponent("recipe-1712-\(UUID().uuidString)", isDirectory: true)
      try FileManager.default.createDirectory(at: url, withIntermediateDirectories: true)
    }
    deinit { try? FileManager.default.removeItem(at: url) }
  }

  /// A tiny unquantized Qwen3 checkpoint in two shards plus an index, as a Hub folder would hold it.
  static func writeTinySource(_ folder: URL) async throws {
    let model = try await LLMTypeRegistry.shared.createModel(configuration: Data(tinyQwen3.utf8), modelType: "qwen3")
    eval(model)
    let parameters = Dictionary(uniqueKeysWithValues: model.parameters().flattened().map { ($0.0, $0.1.asType(.float16)) })
    let names = parameters.keys.sorted()
    let split = names.count / 2
    var map: [String: String] = [:]
    for (index, slice) in [names[..<split], names[split...]].enumerated() {
      let file = "model-0000\(index + 1)-of-00002.safetensors"
      try MLX.save(arrays: Dictionary(uniqueKeysWithValues: slice.map { ($0, parameters[$0]!) }), url: folder.appendingPathComponent(file))
      for name in slice { map[name] = file }
    }
    try Data(tinyQwen3.utf8).write(to: folder.appendingPathComponent("config.json"))
    try JSONSerialization.data(withJSONObject: ["metadata": [:], "weight_map": map])
      .write(to: folder.appendingPathComponent("model.safetensors.index.json"))
    try Data("tokenizer placeholder".utf8).write(to: folder.appendingPathComponent("tokenizer_config.json"))
  }

  /// A local folder that behaves like a remote source: each materialize copies (fetches) the file.
  struct FetchingSource: RecipeShardSource {
    let folder: URL
    var isRemote: Bool { true }
    var description: [String: String] { ["fake-remote": folder.path] }
    func files() async throws -> [HubFile] { try await LocalRecipeShardSource(folder: folder).files() }
    func materialize(_ file: HubFile, destination: URL) async throws -> URL {
      try? FileManager.default.removeItem(at: destination)
      try FileManager.default.copyItem(at: folder.appendingPathComponent(file.path), to: destination)
      return destination
    }
  }

  func options(source: URL?, output: URL, recipe: URL, floor: Int64 = 0) -> EngineMLXRecipeQuantizer.Options {
    var options = EngineMLXRecipeQuantizer.Options(recipe: recipe, output: output)
    options.input = source
    options.floorBytes = floor
    return options
  }

  @Test func recipesParseInOrderAndRefuseInvalidRules() throws {
    let recipe = try EngineQuantizationRecipe.parse(Data(Self.recipeJSON.utf8))
    #expect(recipe.choice(for: "model.embed_tokens") == .quantize(.init(bits: 8, groupSize: 32)))
    #expect(recipe.choice(for: "model.layers.17.mlp.down_proj") == .quantize(.init(bits: 6, groupSize: 64)))
    #expect(recipe.choice(for: "model.layers.1.self_attn.o_proj") == .keep)
    #expect(recipe.choice(for: "model.layers.11.self_attn.o_proj") == .quantize(.init(bits: 4, groupSize: 64)), "the whole path must match")
    #expect(recipe.topLevel == .init(bits: 4, groupSize: 64))
    let noDefault = try EngineQuantizationRecipe.parse(Data(#"{"rules":[{"pattern":"*.q_proj","bits":3,"group_size":32}]}"#.utf8))
    #expect(noDefault.choice(for: "model.layers.0.self_attn.q_proj") == .quantize(.init(bits: 3, groupSize: 32)))
    #expect(noDefault.choice(for: "model.layers.0.self_attn.k_proj") == .keep)
    for bad in [#"{"default":{"bits":7,"group_size":64}}"#, #"{"default":{"bits":4,"group_size":48}}"#,
      #"{"rules":[{"pattern":"x","keep":true,"bits":4,"group_size":64}]}"#, #"{"rules":[{"pattern":"","bits":4,"group_size":64}]}"#,
      #"{"rules":[{"pattern":"x","keep":true}]}"#, #"{"default":{"bits":4,"group_size":64},"extra":1}"#, "[]"] {
      #expect(throws: CoreFailure.self, "\(bad)") { try EngineQuantizationRecipe.parse(Data(bad.utf8)) }
    }
    // A matched tensor whose width does not divide is a recipe error, not a silent copy.
    #expect(throws: CoreFailure.self) {
      try recipe.plan(name: "model.layers.0.mlp.down_proj.weight", tensor: .init(dtype: "BF16", shape: [64, 96]))
    }
    #expect(try recipe.plan(name: "model.norm.weight", tensor: .init(dtype: "BF16", shape: [64])) == .copy)
  }

  @Test func aLocalSourceConvertsShardByShardVerifiesAndReloads() async throws {
    let work = try Folder()
    let source = work.url.appendingPathComponent("source", isDirectory: true)
    try FileManager.default.createDirectory(at: source, withIntermediateDirectories: true)
    try await Self.writeTinySource(source)
    let recipe = work.url.appendingPathComponent("recipe.json")
    try Data(Self.recipeJSON.utf8).write(to: recipe)
    let sourceHashes = try FileManager.default.contentsOfDirectory(atPath: source.path).sorted()
      .map { try EngineMLXRecipeQuantizer.sha256(source.appendingPathComponent($0)) }
    let output = work.url.appendingPathComponent("out", isDirectory: true)
    let receipt = try await EngineMLXRecipeQuantizer.convert(options(source: source, output: output, recipe: recipe),
      source: LocalRecipeShardSource(folder: source), freeBytes: EngineMLXRecipeQuantizer.volumeFreeBytes)
    #expect(receipt.verifier.passed && receipt.shards.count == 2)
    #expect(receipt.shards.allSatisfy { !$0.deletedSource })
    #expect(try FileManager.default.contentsOfDirectory(atPath: source.path).sorted()
      .map { try EngineMLXRecipeQuantizer.sha256(source.appendingPathComponent($0)) } == sourceHashes, "a local source is never modified")
    #expect(!FileManager.default.fileExists(atPath: output.path + ".partial"))
    #expect(FileManager.default.fileExists(atPath: output.appendingPathComponent("tokenizer_config.json").path))
    // Predicted bytes equal the written tensor bytes exactly.
    let recipeValue = try EngineQuantizationRecipe.parse(Data(Self.recipeJSON.utf8))
    for record in receipt.shards {
      let predicted = try recipeValue.outputTensorBytes(SafetensorsHeaderInfo.read(source.appendingPathComponent(record.source)))
      let written = try SafetensorsHeaderInfo.read(output.appendingPathComponent(record.output)).tensors.values.reduce(Int64(0)) {
        $0 + Int64($1.shape.reduce(1, *)) * Int64(SafetensorsHeaderInfo.bytes(of: $1.dtype)!)
      }
      #expect(predicted == written, "\(record.source)")
    }
    // The Engine's loader takes the recorded widths: each layer is quantized as the recipe chose.
    let data = try Data(contentsOf: output.appendingPathComponent("config.json"))
    let base = try JSONDecoder().decode(BaseConfiguration.self, from: data)
    let model = try await LLMTypeRegistry.shared.createModel(configuration: data, modelType: "qwen3")
    try await loadWeights(modelDirectory: output, model: model, perLayerQuantization: base.perLayerQuantization)
    let leaves = Dictionary(uniqueKeysWithValues: model.leafModules().flattened())
    #expect((leaves["model.embed_tokens"] as? QuantizedEmbedding)?.bits == 8)
    #expect((leaves["model.embed_tokens"] as? QuantizedEmbedding)?.groupSize == 32)
    #expect((leaves["model.layers.0.mlp.down_proj"] as? QuantizedLinear)?.bits == 6)
    #expect((leaves["model.layers.0.self_attn.q_proj"] as? QuantizedLinear)?.bits == 4)
    #expect(!(leaves["model.layers.1.self_attn.o_proj"] is QuantizedLinear), "keep leaves the layer unquantized")
    let logits = model(MLXArray([1, 2, 3] as [Int32])[.newAxis, .ellipsis], cache: nil)
    #expect(logits.shape == [1, 3, 96])
    #expect(logits.asType(.float32).abs().max().item(Float.self).isFinite)
  }

  @Test func fetchedShardsAreDeletedAndTheFloorStopsBeforeCrossing() async throws {
    let work = try Folder()
    let source = work.url.appendingPathComponent("source", isDirectory: true)
    try FileManager.default.createDirectory(at: source, withIntermediateDirectories: true)
    try await Self.writeTinySource(source)
    let recipe = work.url.appendingPathComponent("recipe.json")
    try Data(Self.recipeJSON.utf8).write(to: recipe)
    let fake = FetchingSource(folder: source)

    // Ample space: every fetched shard is deleted after its group is written.
    let output = work.url.appendingPathComponent("out", isDirectory: true)
    let receipt = try await EngineMLXRecipeQuantizer.convert(options(source: nil, output: output, recipe: recipe), source: fake,
      freeBytes: EngineMLXRecipeQuantizer.volumeFreeBytes)
    #expect(receipt.shards.allSatisfy { $0.deletedSource })
    #expect(!FileManager.default.fileExists(atPath: output.appendingPathComponent(".source").path))

    // A simulated volume: free = capacity − bytes under the run's staging folder.
    let capacity: Int64 = 10_000_000
    func used(_ name: String) -> Int64 {
      var total: Int64 = 0
      let staging = URL(fileURLWithPath: work.url.appendingPathComponent(name).path + ".partial")
      if let items = FileManager.default.enumerator(at: staging, includingPropertiesForKeys: [.fileSizeKey]) {
        for case let item as URL in items { total += Int64((try? item.resourceValues(forKeys: [.fileSizeKey]))?.fileSize ?? 0) }
      }
      return total
    }
    let largest = try FileManager.default.contentsOfDirectory(atPath: source.path).filter { $0.hasSuffix(".safetensors") }.map {
      (try FileManager.default.attributesOfItem(atPath: source.appendingPathComponent($0).path)[.size] as! NSNumber).int64Value
    }.max() ?? 0

    // A floor with room for every group: the run completes and never dips below it.
    var lowest = Int64.max
    let roomy = work.url.appendingPathComponent("roomy", isDirectory: true)
    let fits = try await EngineMLXRecipeQuantizer.convert(options(source: nil, output: roomy, recipe: recipe, floor: capacity - 3_000_000),
      source: fake) { _ in
      let free = capacity - used("roomy")
      lowest = min(lowest, free)
      return free
    }
    #expect(fits.verifier.passed && fits.lowestFreeBytes >= capacity - 3_000_000 && lowest >= capacity - 3_000_000)

    // A floor that leaves room to fetch a shard but not to write its group: the run stops first.
    lowest = Int64.max
    let floor = capacity - EngineMLXRecipeQuantizer.weightSlack - largest / 2
    let tight = work.url.appendingPathComponent("tight", isDirectory: true)
    do {
      _ = try await EngineMLXRecipeQuantizer.convert(options(source: nil, output: tight, recipe: recipe, floor: floor), source: fake) { _ in
        let free = capacity - used("tight")
        lowest = min(lowest, free)
        return free
      }
      Issue.record("the floor must stop the conversion")
    } catch let failure as CoreFailure {
      #expect(failure.code == "insufficient_space", "\(failure.message)")
    }
    #expect(lowest >= floor, "free space never fell below the floor (lowest \(lowest), floor \(floor))")
    #expect(!FileManager.default.fileExists(atPath: tight.path + ".partial") && !FileManager.default.fileExists(atPath: tight.path))
  }

  static func rewriteQuantization(_ folder: URL, _ change: (inout [String: Any]) -> Void) throws {
    let url = folder.appendingPathComponent("config.json")
    var config = try JSONSerialization.jsonObject(with: Data(contentsOf: url)) as! [String: Any]
    var section = config["quantization"] as! [String: Any]
    change(&section)
    config["quantization"] = section
    config["quantization_config"] = section
    try JSONSerialization.data(withJSONObject: config).write(to: url)
  }

  @Test func theVerifierRefusesMetadataThatDisagreesWithPackedShapes() async throws {
    let work = try Folder()
    let source = work.url.appendingPathComponent("source", isDirectory: true)
    try FileManager.default.createDirectory(at: source, withIntermediateDirectories: true)
    try await Self.writeTinySource(source)
    let recipe = work.url.appendingPathComponent("recipe.json")
    try Data(Self.recipeJSON.utf8).write(to: recipe)
    let good = work.url.appendingPathComponent("good", isDirectory: true)
    _ = try await EngineMLXRecipeQuantizer.convert(options(source: source, output: good, recipe: recipe),
      source: LocalRecipeShardSource(folder: source), freeBytes: EngineMLXRecipeQuantizer.volumeFreeBytes)
    #expect(try EngineQuantizationVerifier.verify(folder: good).passed)
    let cases: [(String, (inout [String: Any]) -> Void)] = [
      ("stale bits", { $0["model.layers.0.mlp.down_proj"] = ["bits": 2, "group_size": 64] }),
      ("wrong group", { $0["model.embed_tokens"] = ["bits": 8, "group_size": 64] }),
      ("default applies but disagrees", { $0.removeValue(forKey: "model.layers.0.mlp.down_proj") }),
      ("recorded false", { $0["model.layers.0.self_attn.q_proj"] = false }),
      ("phantom entry", { $0["model.layers.1.self_attn.o_proj"] = ["bits": 4, "group_size": 64] }),
    ]
    for (label, change) in cases {
      let copy = work.url.appendingPathComponent(label.replacingOccurrences(of: " ", with: "-"), isDirectory: true)
      try FileManager.default.copyItem(at: good, to: copy)
      try Self.rewriteQuantization(copy, change)
      let report = try EngineQuantizationVerifier.verify(folder: copy)
      #expect(!report.passed, "\(label)")
      print("[row 1712 verifier] \(label): \(report.mismatches.first ?? "-")")
    }
    // Tensor-side damage: a shard missing a biases tensor, and a packed weight without scales.
    let damaged = work.url.appendingPathComponent("damaged", isDirectory: true)
    try FileManager.default.copyItem(at: good, to: damaged)
    let shard = try #require(try FileManager.default.contentsOfDirectory(atPath: damaged.path).first { $0.hasSuffix(".safetensors") })
    var arrays = try MLX.loadArrays(url: damaged.appendingPathComponent(shard))
    let biases = try #require(arrays.keys.first { $0.hasSuffix(".biases") })
    arrays.removeValue(forKey: biases)
    arrays.removeValue(forKey: String(biases.dropLast(".biases".count)) + ".scales")
    try MLX.save(arrays: arrays, url: damaged.appendingPathComponent(shard))
    let report = try EngineQuantizationVerifier.verify(folder: damaged)
    #expect(!report.passed)
    #expect(report.mismatches.contains { $0.contains("packed but has no scales") }, "\(report.mismatches)")
  }

  @Test func importanceWeightedClippingLowersTheWeightedError() throws {
    let weight = (MLXRandom.normal([64, 256], key: MLXRandom.key(1712)) * 0.05).asType(.bfloat16)
    // A few heavy outliers per row widen the plain min/max range.
    let outliers = which(MLXRandom.uniform(0 ..< 1, [64, 256], key: MLXRandom.key(1713)) .> 0.995, MLXArray(Float(0.6)), MLXArray(Float(0)))
    let skewed = (weight.asType(.float32) + outliers).asType(.bfloat16)
    let importance = MLXRandom.uniform(0 ..< 1, [256], key: MLXRandom.key(1714)).square() * 10
    func weightedError(_ q: MLXArray, _ s: MLXArray, _ b: MLXArray) -> Float {
      let restored = dequantized(q, scales: s, biases: b, groupSize: 64, bits: 3).asType(.float32)
      return (importance * (skewed.asType(.float32) - restored).square()).sum().item(Float.self)
    }
    let plain = MLX.quantized(skewed, groupSize: 64, bits: 3)
    let weighted = EngineImportanceMatrix.quantize(skewed, importance: importance, bits: 3, groupSize: 64)
    let plainError = weightedError(plain.wq, plain.scales, plain.biases!)
    let weightedErrorValue = weightedError(weighted.weight, weighted.scales, weighted.biases)
    print("[row 1712 imatrix] weighted error plain \(plainError) clipped \(weightedErrorValue)")
    #expect(weightedErrorValue <= plainError)
    #expect(weighted.weight.dtype == .uint32 && weighted.scales.shape == plain.scales.shape)
  }

  @Test func importanceIsCollectedFromARealModel() async throws {
    guard let home = ProcessInfo.processInfo.environment["ORVLET_ENGINE_TEST_MODEL_HOME"] else {
      print("skip: set ORVLET_ENGINE_TEST_MODEL_HOME with .orvlet/models/mlx-community--Qwen3-0.6B-bf16"); return
    }
    let model = URL(fileURLWithPath: home).appendingPathComponent(".orvlet/models/mlx-community--Qwen3-0.6B-bf16")
    guard FileManager.default.fileExists(atPath: model.appendingPathComponent("config.json").path) else {
      print("skip: \(model.path) is not installed"); return
    }
    let work = try Folder()
    let calibration = work.url.appendingPathComponent("calibration.txt")
    try Data("The quick brown fox jumps over the lazy dog.\nfunc add(a: Int, b: Int) -> Int { a + b }\nParis is the capital of France.\n".utf8)
      .write(to: calibration)
    let output = work.url.appendingPathComponent("imatrix.safetensors")
    let receipt = try await EngineImportanceMatrix.collect(input: model, calibration: calibration, output: output)
    #expect(receipt.calibrationLines == 3 && receipt.tokens > 10 && receipt.layers > 100)
    let vectors = try MLX.loadArrays(url: output)
    let q = try #require(vectors["model.layers.0.self_attn.q_proj"])
    #expect(q.shape == [1024])
    #expect(q.min().item(Float.self) >= 0 && q.max().item(Float.self) > 0)
  }

  /// Reloads a folder the real acceptance run converted and checks one answer in the Engine.
  @Test func aConvertedFolderReloadsAndAnswersInTheEngine() async throws {
    guard let path = ProcessInfo.processInfo.environment["ORVLET_ENGINE_TEST_ROW1712_OUTPUT"] else {
      print("skip: set ORVLET_ENGINE_TEST_ROW1712_OUTPUT to a converted folder"); return
    }
    let folder = URL(fileURLWithPath: path, isDirectory: true)
    let report = try EngineQuantizationVerifier.verify(folder: folder)
    #expect(report.passed, "\(report.mismatches)")
    var options = EngineOptions()
    options.home = "/nonexistent"
    options.modelsDirectory = folder.deletingLastPathComponent().path
    options.idleUnloadSeconds = 0
    let host = EngineModelHost(governor: EngineGovernor(observeSystem: false), options: options)
    let modelID = "orvlet/\(folder.lastPathComponent)"
    _ = try #require(await host.models(refresh: true).first { $0.id == modelID && $0.kind == "chat" })
    let loaded = try await host.load(modelID, profile: NativeLoadProfile(context: .tokens(2048)))
    let request = LocalInferenceRequest(messages: [.init(role: .user, content: "What is the capital of France? Answer with one word. /no_think")],
      tools: [], toolChoice: .none, parallelTools: false, maxTokens: 24, temperature: 0)
    let answer = try await host.complete(model: modelID, request: request)
    await host.shutdown()
    print("[row 1712 reload] weights \(loaded.model?.weightsBytes ?? 0) answer \(answer.text.debugDescription)")
    if let export = ProcessInfo.processInfo.environment["ORVLET_ENGINE_TEST_ROW1712_EXPORT"] {
      let object: [String: Any] = ["model": modelID, "verifier": ["passed": report.passed, "quantizedTensors": report.quantizedTensors,
        "checkedFiles": report.checkedFiles], "residentWeightBytes": loaded.model?.weightsBytes ?? 0, "answer": answer.text]
      try JSONSerialization.data(withJSONObject: object, options: [.prettyPrinted, .sortedKeys]).write(to: URL(fileURLWithPath: export))
    }
    #expect(answer.text.localizedCaseInsensitiveContains("paris"), "\(answer.text)")
  }
}
