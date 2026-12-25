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

/// In-situ quantization at load (specs/orvlet-engine-in-situ-quantization-row-1207.md): load
/// settings, checkpoint refusals, layer-by-layer quantization and cancellation against a tiny
/// in-memory model, and (with ORVLET_ISQ_TEST_MODEL) streaming parity, output, memory and source
/// immutability against a real full-precision checkpoint.
@Suite(.serialized) struct InSituQuantizationTests {
  init() { MetalLibraryAnchor.register }

  private let tinyLlama = Data(#"""
    {"model_type":"llama","hidden_size":128,"num_hidden_layers":2,"intermediate_size":256,
     "num_attention_heads":4,"num_key_value_heads":2,"rms_norm_eps":1e-5,"vocab_size":160,
     "rope_theta":10000,"tie_word_embeddings":true,"max_position_embeddings":512}
    """#.utf8)

  private func tinyModel() async throws -> any LanguageModel {
    let model = try await LLMTypeRegistry.shared.createModel(configuration: tinyLlama, modelType: "llama")
    // Fixed weights: the module initializers draw from MLX's global generator, which tests in other
    // suites advance concurrently, so the 4-bit error bound used to depend on test order. Every matrix
    // is redrawn from its own key with the Linear initializer's range; norm weights stay as built.
    let half = model.parameters().flattened().sorted { $0.0 < $1.0 }.enumerated().map { index, entry in
      let (name, value) = entry
      guard value.ndim >= 2 else { return (name, value.asType(.float16)) }
      let bound = 1 / Float(value.dim(-1)).squareRoot()
      let fixed = MLXRandom.uniform(-bound ..< bound, value.shape, key: MLXRandom.key(UInt64(1207 + index)))
      return (name, fixed.asType(.float16))
    }
    try model.update(parameters: ModuleParameters.unflattened(half), verify: .none)
    eval(model)
    return model
  }

  private func params(_ object: [String: Any]) throws -> EngineControl.Params {
    try JSONDecoder().decode(EngineControl.Params.self, from: JSONSerialization.data(withJSONObject: object))
  }

  @Test func loadSettingsAcceptOnlySixteenEightAndFourBits() throws {
    let q4 = try EngineControl.loadProfile(try params(["model": "m", "weightBits": 4]))
    #expect(q4.isq == NativeInSituQuantization(bits: 4))
    #expect(try EngineControl.loadProfile(try params(["model": "m", "weightBits": 8])).isq?.bits == 8)
    #expect(try EngineControl.loadProfile(try params(["model": "m", "weightBits": 16])).isq == nil)
    #expect(try EngineControl.loadProfile(try params(["model": "m"])).isq == nil)
    for bits in [0, 2, 3, 6, 7, 32] {
      #expect(throws: CoreFailure.self) { try EngineControl.loadProfile(try params(["model": "m", "weightBits": bits])) }
    }
    #expect(throws: CoreFailure.self) { try EngineControl.validatePresetLoad(try params(["preset": "p", "weightBits": 4])) }
    let bench = try EngineBenchCommand.parse(["--model", "m", "--weight-bits", "8"])
    #expect(bench.weightBits == 8)
    // Presets carry the choice through the existing preset owner, and reload equality sees it.
    var preset = EngineModelPreset(model: "m", alias: "small")
    preset.weightBits = 4
    #expect(preset.problem == nil && preset.profile.isq == NativeInSituQuantization(bits: 4))
    preset.weightBits = 6
    #expect(preset.problem?.contains("16, 8 or 4") == true)
    #expect(q4 != NativeLoadProfile())
    // A saved profile from before the field existed still decodes.
    let legacy = try JSONDecoder().decode(NativeLoadProfile.self, from: Data(#"{"parallel":2,"prefillChunk":256}"#.utf8))
    #expect(legacy.isq == nil && legacy.parallel == 2 && legacy.prefillChunk == 256)
    #expect(try JSONDecoder().decode(NativeLoadProfile.self, from: try JSONEncoder().encode(q4)).isq == q4.isq)
  }

  /// Paged speculation (row 1272) needs a draft model, which in-situ quantization does not qualify, so
  /// the two are refused together with a message that names both settings, at the control layer and
  /// in the engine's own load-time qualification.
  @Test func pagedKVCacheIsRefusedWithLoadTimeWeightQuantization() throws {
    for bits in [8, 4] {
      do {
        _ = try EngineControl.loadProfile(try params(["model": "t", "draftModel": "d", "pagedKVCache": true, "weightBits": bits]))
        Issue.record("pagedKVCache with weightBits \(bits) must be refused")
      } catch let failure as CoreFailure {
        #expect(failure.code == "invalid_input")
        #expect(failure.message.contains("weight quantization"))
      }
      var profile = NativeLoadProfile()
      profile.draftModel = "d"
      profile.pagedKVCache = true
      profile.isq = NativeInSituQuantization(bits: bits)
      #expect(NativePagedSpeculation.profileProblem(profile)?.contains("weight quantization") == true)
    }
    // The paged cache alone (row 1121, no draft model) is refused with weight quantization too.
    for bits in [8, 4] {
      do {
        _ = try EngineControl.loadProfile(try params(["model": "t", "pagedKVCache": true, "weightBits": bits]))
        Issue.record("pagedKVCache alone with weightBits \(bits) must be refused")
      } catch let failure as CoreFailure {
        #expect(failure.code == "invalid_input")
        #expect(failure.message.contains("weight quantization"))
      }
    }
    let pagedAlone = try EngineControl.loadProfile(try params(["model": "t", "pagedKVCache": true]))
    #expect(pagedAlone.pagedKVCache == true && pagedAlone.isq == nil)
    // weightBits 16 keeps the checkpoint's precision, so paged speculation stays allowed.
    let full = try EngineControl.loadProfile(try params(["model": "t", "draftModel": "d", "pagedKVCache": true, "weightBits": 16]))
    #expect(full.pagedKVCache == true && full.isq == nil)
  }

  /// Writes a checkpoint folder with the given config and one safetensors file of the given tensors.
  private func checkpoint(_ config: [String: Any], tensors: [(String, String, [Int])]) throws -> URL {
    let root = FileManager.default.temporaryDirectory.appendingPathComponent("isq-\(UUID().uuidString)")
    try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
    try JSONSerialization.data(withJSONObject: config).write(to: root.appendingPathComponent("config.json"))
    var header: [String: Any] = ["__metadata__": ["format": "pt"]]
    var offset = 0
    for (name, dtype, shape) in tensors {
      let size = shape.reduce(1, *) * (dtype == "F32" || dtype == "U32" ? 4 : 2)
      header[name] = ["dtype": dtype, "shape": shape, "data_offsets": [offset, offset + size]]
      offset += size
    }
    let json = try JSONSerialization.data(withJSONObject: header)
    var file = Data()
    withUnsafeBytes(of: UInt64(json.count).littleEndian) { file.append(contentsOf: $0) }
    file.append(json)
    file.append(Data(count: offset))
    try file.write(to: root.appendingPathComponent("model.safetensors"))
    return root
  }

  @Test func planEstimatesQuantizedSizeAndRefusesUnsupportedCheckpoints() throws {
    let isq = NativeInSituQuantization(bits: 4)
    let text = try checkpoint(["model_type": "llama"], tensors: [
      ("model.layers.0.mlp.up_proj.weight", "F16", [256, 128]),
      ("model.layers.0.input_layernorm.weight", "BF16", [128]),
      ("model.layers.0.odd.weight", "F16", [8, 100]),
    ])
    defer { try? FileManager.default.removeItem(at: text) }
    let plan = try isq.plan(directory: text)
    #expect(plan.modelType == "llama")
    let matrix: UInt64 = 32_768
    let kept: UInt64 = 128 * 2 + 800 * 2
    #expect(plan.sourceBytes == matrix * 2 + kept)
    // 32768 weights at 4 bits plus one 16-bit scale and bias per 64; the rest keep their size.
    let groups: UInt64 = matrix / 64 * 4
    #expect(plan.estimatedResidentBytes == matrix / 2 + groups + kept)
    #expect(plan.largestTensorBytes == matrix * 2)
    let eightBit: UInt64 = NativeInSituQuantization(bits: 8).estimatedResidentBytesForTest(text)
    #expect(eightBit == matrix + groups + kept)

    func refusal(_ config: [String: Any], _ tensors: [(String, String, [Int])]) throws -> String {
      let root = try checkpoint(config, tensors: tensors)
      defer { try? FileManager.default.removeItem(at: root) }
      do { _ = try isq.plan(directory: root); return "accepted" } catch let failure as CoreFailure {
        #expect(failure.code == "unavailable_capability")
        return failure.message
      }
    }
    let weight = [("w.weight", "F16", [64, 64])]
    // A vision checkpoint is decided by the loader (text-only when its family has a text implementation).
    #expect(try refusal(["model_type": "qwen3_5", "vision_config": [:]], weight) == "accepted")
    #expect(try refusal(["model_type": "llama", "quantization": ["bits": 4, "group_size": 64]], weight).contains("already quantized"))
    #expect(try refusal(["model_type": "llama"], [("w.weight", "U32", [64, 8])]).contains("U32"))
  }

  @Test(arguments: [4, 8]) func quantizesLayerByLayerWithCloseOutput(bits: Int) async throws {
    let model = try await tinyModel()
    let probe = MLXArray([Int32(1), 7, 19, 33, 64, 101, 3, 12])[.newAxis, .ellipsis]
    let reference = model(probe, cache: nil).asType(.float32)
    let source = UInt64(model.parameters().flattened().reduce(0) { $0 + $1.1.nbytes })
    let report = try #require(try NativeInSituQuantization.realize(model,
      quantization: NativeInSituQuantization(bits: bits), sourceBytes: source))
    // 2 layers × 7 projections plus the tied embedding.
    #expect(report.quantizedLayers == 15)
    #expect(report.bits == bits && report.groupSize == 64)
    #expect(report.residentBytes < source)
    #expect(report.unquantizedBytes > 0 && report.unquantizedBytes < report.residentBytes)
    #expect(model.leafModules().flattened().filter { $0.1 is QuantizedLinear }.count == 14)
    let quantized = model(probe, cache: nil).asType(.float32)
    let error = abs(quantized - reference).mean().item(Float.self) / abs(reference).mean().item(Float.self)
    #expect(error.isFinite)
    #expect(error < (bits == 8 ? 0.02 : 0.2))
  }

  @Test func cancellationStopsBetweenLayers() async throws {
    let model = try await tinyModel()
    let box = NativeUncheckedBox(value: model)
    let task = Task {
      withUnsafeCurrentTask { $0?.cancel() }
      return try NativeInSituQuantization.realize(box.value, quantization: NativeInSituQuantization(bits: 4), sourceBytes: 1)
    }
    await #expect(throws: CancellationError.self) { _ = try await task.value }
  }

  /// A small full-precision llama checkpoint on disk: config, 16-bit safetensors, tokenizer files.
  private func diskCheckpoint() async throws -> (root: URL, selection: LocalMLXModel) {
    let root = FileManager.default.temporaryDirectory.appendingPathComponent("isq-ckpt-\(UUID().uuidString)")
    try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
    var config = try #require(try JSONSerialization.jsonObject(with: tinyLlama) as? [String: Any])
    config["torch_dtype"] = "float16"
    config["eos_token_id"] = 2
    try JSONSerialization.data(withJSONObject: config).write(to: root.appendingPathComponent("config.json"))
    try Data(#"{"eos_token_id":[2,3]}"#.utf8).write(to: root.appendingPathComponent("generation_config.json"))
    let model = try await tinyModel()
    try MLX.save(arrays: Dictionary(uniqueKeysWithValues: model.parameters().flattened()), metadata: ["format": "mlx"],
      url: root.appendingPathComponent("model.safetensors"))
    var vocab: [String: Int] = [:]
    for (index, letter) in "abcdefghijklmnopqrstuvwxyz".enumerated() { vocab[String(letter)] = index }
    let tokenizer: [String: Any] = [
      "model": ["type": "BPE", "vocab": vocab, "merges": [String]()] as [String: Any],
      "pre_tokenizer": ["type": "ByteLevel", "add_prefix_space": false] as [String: Any],
      "decoder": ["type": "ByteLevel"], "added_tokens": [[String: Any]](),
    ]
    try JSONSerialization.data(withJSONObject: tokenizer).write(to: root.appendingPathComponent("tokenizer.json"))
    try Data(#"{"tokenizer_class":"GPT2Tokenizer","eos_token":"c"}"#.utf8)
      .write(to: root.appendingPathComponent("tokenizer_config.json"))
    let files = try ["config.json", "generation_config.json", "model.safetensors", "tokenizer.json", "tokenizer_config.json"]
      .map { try LocalMLXModel.fileIdentity(root.appendingPathComponent($0)) }
    let weights = files.first { $0.name == "model.safetensors" }?.size ?? 0
    let selection = LocalMLXModel(directory: root, identity: "isq-fixture", label: "isq-fixture", contextTokens: 512,
      weightsBytes: weights, kvBytesPerToken: 8, files: files, loader: .language,
      loadConfiguration: NativeModelLoadConfiguration(directory: root, label: "isq-fixture", family: "llama"))
    return (root, selection)
  }

  private func logits(_ container: ModelContainer, _ tokens: [Int32]) async -> MLXArray {
    await container.perform { context in
      let logits = context.model(MLXArray(tokens)[.newAxis, .ellipsis], cache: nil).asType(.float32)
      eval(logits)
      return NativeUncheckedBox(value: logits)
    }.value
  }

  /// Runs in the ordinary suite so the two loaders cannot drift: the streaming weight step at 16 bits
  /// must build exactly the model and configuration the ordinary factory load builds from the same files.
  @Test func streamingWeightStepMatchesTheOrdinaryLoaderExactly() async throws {
    let (root, selection) = try await diskCheckpoint()
    defer { try? FileManager.default.removeItem(at: root) }
    let probe: [Int32] = [1, 7, 19, 33, 64, 101, 3, 12, 150, 0]
    let stock = try await EngineVisionLoader.load(selection, loader: .language)
    let (streamed, report) = try await NativeInSituQuantization.load(selection, quantization: nil)
    #expect(report == nil)
    let stockConfiguration = await stock.configuration
    let streamedConfiguration = await streamed.configuration
    #expect(streamedConfiguration.eosTokenIds == stockConfiguration.eosTokenIds)
    #expect(streamedConfiguration.eosTokenIds == [2, 3])
    #expect(streamedConfiguration.extraEOSTokens == stockConfiguration.extraEOSTokens)
    #expect(streamedConfiguration.toolCallFormat == stockConfiguration.toolCallFormat)
    let stockKeys = await stock.perform { Set($0.model.parameters().flattened().map(\.0)) }
    let streamedKeys = await streamed.perform { Set($0.model.parameters().flattened().map(\.0)) }
    #expect(stockKeys == streamedKeys)
    let difference = abs(await logits(streamed, probe) - (await logits(stock, probe))).max().item(Float.self)
    #expect(difference == 0)
    // The hook is task-scoped: a later ordinary load uses the stock weight step again.
    #expect(LLMModelFactory.orvletWeightLoading == nil)
  }

  @Test(arguments: [8, 4]) func streamingLoadQuantizesFromDisk(bits: Int) async throws {
    let (root, selection) = try await diskCheckpoint()
    defer { try? FileManager.default.removeItem(at: root) }
    let probe: [Int32] = [1, 7, 19, 33, 64, 101, 3, 12]
    let reference = await logits(try await EngineVisionLoader.load(selection, loader: .language), probe)
    let (quantized, report) = try await NativeInSituQuantization.load(selection, quantization: NativeInSituQuantization(bits: bits))
    let applied = try #require(report)
    #expect(applied.bits == bits && applied.quantizedLayers == 15)
    #expect(applied.residentBytes < applied.sourceBytes)
    let output = await logits(quantized, probe)
    let error = abs(output - reference).mean().item(Float.self) / abs(reference).mean().item(Float.self)
    #expect(error < (bits == 8 ? 0.02 : 0.2))
    let bytesBefore = try Data(contentsOf: root.appendingPathComponent("model.safetensors"))
    #expect(selection.files.first { $0.name == "model.safetensors" }?.size == UInt64(bytesBefore.count))
  }

  @Test func cancelledStreamingLoadPublishesNothing() async throws {
    let (root, selection) = try await diskCheckpoint()
    defer { try? FileManager.default.removeItem(at: root) }
    let task = Task {
      withUnsafeCurrentTask { $0?.cancel() }
      return try await NativeInSituQuantization.load(selection, quantization: NativeInSituQuantization(bits: 4)).report
    }
    await #expect(throws: CancellationError.self) { _ = try await task.value }
  }

  // MARK: Real full-precision checkpoint

  private static let realModel = ProcessInfo.processInfo.environment["ORVLET_ISQ_TEST_MODEL"]

  private static func sha256(_ urls: [URL]) throws -> [String: String] {
    var result: [String: String] = [:]
    for url in urls {
      let handle = try FileHandle(forReadingFrom: url)
      defer { try? handle.close() }
      var hasher = SHA256()
      while let chunk = try handle.read(upToCount: 8 << 20), !chunk.isEmpty { hasher.update(data: chunk) }
      result[url.lastPathComponent] = hasher.finalize().map { String(format: "%02x", $0) }.joined()
    }
    return result
  }

  /// Loads a real checkpoint through the engine's ordinary MLX loader and through the streaming
  /// loader at 16, 8 and 4 bits; compares configuration, output and memory.
  @Test(.enabled(if: realModel != nil, "set ORVLET_ISQ_TEST_MODEL to a full-precision MLX text model folder"))
  func realCheckpointStreamsQuantizesAndMatchesOutput() async throws {
    let directory = URL(fileURLWithPath: try #require(Self.realModel))
    let selected = try await LocalMLXModel.inspect(directory)
    let weightFiles = try NativeInSituQuantization.weightURLs(directory)
    let hashesBefore = try Self.sha256(weightFiles)
    let prompt = "The capital of France is Paris. The capital of Germany is Berlin. The capital of Italy is"
    var record: [String: Any] = ["model": directory.lastPathComponent, "weightsBytes": selected.weightsBytes]

    struct Run {
      let logits: MLXArray
      let greedy: [Int]
      let configuration: ModelConfiguration
      var info: [String: Any]
    }
    func run(_ label: String, streaming: Bool, bits: Int?) async throws -> Run {
      Stream.gpu.synchronize()
      Memory.clearCache()
      let baseline = Memory.activeMemory
      Memory.peakMemory = 0
      let quantization = bits.map { NativeInSituQuantization(bits: $0) }
      let plan = try (quantization ?? NativeInSituQuantization(bits: 8)).plan(directory: directory)
      let container: ModelContainer
      var info: [String: Any] = ["sourceBytes": plan.sourceBytes, "largestTensorBytes": plan.largestTensorBytes]
      if streaming {
        let (loaded, report) = try await NativeInSituQuantization.load(selected, quantization: quantization)
        container = loaded
        if let report {
          info["report"] = ["bits": report.bits, "groupSize": report.groupSize, "quantizedLayers": report.quantizedLayers,
            "sourceBytes": report.sourceBytes, "residentBytes": report.residentBytes,
            "unquantizedBytes": report.unquantizedBytes, "seconds": report.seconds]
          info["estimatedResidentBytes"] = plan.estimatedResidentBytes
        }
      } else {
        container = try await EngineVisionLoader.load(selected, loader: .language)
      }
      Stream.gpu.synchronize()
      info["loadPeakBytes"] = Memory.peakMemory - baseline
      Memory.clearCache()
      info["residentActiveBytes"] = Memory.activeMemory - baseline
      let result = try await container.perform { context in
        let tokens = context.tokenizer.encode(text: prompt)
        let logits = context.model(MLXArray(tokens.map(Int32.init))[.newAxis, .ellipsis], cache: nil)[0].asType(.float32)
        eval(logits)
        var sequence = tokens
        var greedy: [Int] = []
        for _ in 0..<24 {
          let step = context.model(MLXArray(sequence.map(Int32.init))[.newAxis, .ellipsis], cache: nil)
          let next = step[0, -1].argMax().item(Int.self)
          greedy.append(next)
          sequence.append(next)
        }
        var info: [String: Any] = ["promptTokens": tokens.count, "greedyText": context.tokenizer.decode(tokenIds: greedy)]
        info["quantizedModules"] = context.model.leafModules().flattened().filter { $0.1 is Quantized }.count
        return NativeUncheckedBox(value: (logits, greedy, context.configuration, info))
      }
      info.merge(result.value.3) { _, new in new }
      record[label] = info
      return Run(logits: result.value.0, greedy: result.value.1, configuration: result.value.2, info: info)
    }

    let stock = try await run("stock16", streaming: false, bits: nil)
    let streamed = try await run("streamed16", streaming: true, bits: nil)
    // The streaming loader builds the same model and configuration as the ordinary loader.
    #expect(streamed.configuration.eosTokenIds == stock.configuration.eosTokenIds)
    #expect(streamed.configuration.stopStrings == stock.configuration.stopStrings)
    #expect(streamed.configuration.toolCallFormat == stock.configuration.toolCallFormat)
    #expect(String(describing: streamed.configuration.reasoningConfig) == String(describing: stock.configuration.reasoningConfig))
    #expect(streamed.greedy == stock.greedy)
    let parity = abs(streamed.logits - stock.logits).max().item(Float.self)
    record["streamed16MaxAbsLogitDifference"] = parity
    #expect(parity == 0)
    let stockPeak = try #require(stock.info["loadPeakBytes"] as? Int)

    let referenceProbabilities = softmax(stock.logits, axis: -1)
    let referenceTop = stock.logits.argMax(axis: -1)
    for bits in [8, 4] {
      let quantized = try await run("q\(bits)", streaming: true, bits: bits)
      let logProbabilities = log(softmax(quantized.logits, axis: -1) + 1e-12)
      let kl = (referenceProbabilities * (log(referenceProbabilities + 1e-12) - logProbabilities)).sum(axis: -1).mean()
        .item(Float.self)
      let topAgreement = (quantized.logits.argMax(axis: -1) .== referenceTop).asType(.float32).mean().item(Float.self)
      let matchingPrefix = zip(quantized.greedy, stock.greedy).prefix { $0 == $1 }.count
      var info = quantized.info
      info["meanKLFromFloat16"] = kl
      info["top1AgreementWithFloat16"] = topAgreement
      info["greedyMatchingPrefixTokens"] = matchingPrefix
      record["q\(bits)"] = info
      let report = try #require(info["report"] as? [String: Any])
      let resident = try #require(report["residentBytes"] as? UInt64)
      let peak = try #require(info["loadPeakBytes"] as? Int)
      #expect((info["quantizedModules"] as? Int ?? 0) > 0)
      #expect(resident < selected.weightsBytes / (bits == 8 ? 1 : 2))
      // The complete full-precision weight set is never resident during the quantized load.
      #expect(UInt64(peak) < selected.weightsBytes)
      #expect(peak < stockPeak)
      #expect(kl.isFinite)
      #expect(topAgreement > 0.5)
    }
    #expect(try Self.sha256(weightFiles) == hashesBefore)
    record["sourceHashesUnchanged"] = try Self.sha256(weightFiles) == hashesBefore
    if let output = ProcessInfo.processInfo.environment["ORVLET_ISQ_TEST_OUTPUT"] {
      try JSONSerialization.data(withJSONObject: record, options: [.prettyPrinted, .sortedKeys])
        .write(to: URL(fileURLWithPath: output))
    }
  }
}

extension NativeInSituQuantization {
  fileprivate func estimatedResidentBytesForTest(_ directory: URL) -> UInt64 {
    (try? plan(directory: directory).estimatedResidentBytes) ?? 0
  }
}
