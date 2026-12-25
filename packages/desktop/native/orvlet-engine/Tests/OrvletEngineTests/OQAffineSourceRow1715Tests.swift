// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import MLXLLM
import MLXLMCommon
import MLXNN
import Testing
@testable import OrvletEngine

/// Row 1715 (specs/omlx-custom-kernels.md, "Already-quantized affine sources"): `quantize-mlx
/// --oq-level` accepts an MLX affine-quantized source by dequantizing each checked
/// weight/scales/biases triple first, never hands packed codes to the quantizer, and discloses the
/// source quantization in its receipt. The real conversion needs `ORVLET_ENGINE_TEST_MODEL_HOME`
/// with mlx-community/Qwen3-0.6B-4bit under `.orvlet/models` (it prints a skip line otherwise).
@Suite(.serialized) struct OQAffineSourceRow1715Tests {
  init() { MetalLibraryAnchor.register }

  private let tinyQwen3 = Data(#"""
    {"model_type":"qwen3","hidden_size":64,"num_hidden_layers":2,"intermediate_size":128,
     "num_attention_heads":2,"num_key_value_heads":1,"head_dim":32,"rms_norm_eps":1e-6,"vocab_size":96,
     "rope_theta":10000,"tie_word_embeddings":true,"max_position_embeddings":512}
    """#.utf8)

  @Test func declaredSourceQuantizationIsReadAndNonAffineIsRefused() throws {
    #expect(try EngineMLXQuantizeCommand.affineSourceQuantization(["model_type": "qwen3"]) == nil)
    let uniform = try #require(try EngineMLXQuantizeCommand.affineSourceQuantization(
      ["quantization": ["group_size": 64, "bits": 4]]))
    #expect(uniform.mode == "affine" && uniform.bits == 4 && uniform.groupSize == 64 && uniform.perLayerEntries == 0)
    let mixed = try #require(try EngineMLXQuantizeCommand.affineSourceQuantization(
      ["quantization_config": ["group_size": 64, "bits": 4, "mode": "affine", "lm_head": ["group_size": 64, "bits": 8]]]))
    #expect(mixed.perLayerEntries == 1)
    for refused: [String: Any] in [["quantization": ["group_size": 32, "bits": 4, "mode": "mxfp4"]],
      ["quantization": ["bits": 4]], ["quantization": "fp8"],
      ["quantization": ["group_size": 64, "bits": 4, "lm_head": ["group_size": 32, "bits": 4, "mode": "nvfp4"]]]] {
      #expect(throws: CoreFailure.self) { try EngineMLXQuantizeCommand.affineSourceQuantization(refused) }
    }
  }

  @Test func triplesAreCheckedAgainstTheirDeclaredWidthBeforeDequantizing() throws {
    let weight = MLXRandom.normal([16, 128], key: MLXRandom.key(1715)).asType(.bfloat16)
    let (packed, scales, biases) = quantized(weight, groupSize: 64, bits: 4)
    try EngineMLXQuantizeCommand.checkAffineTriple(path: "w", weight: packed, scales: scales, biases: biases, groupSize: 64, bits: 4)
    // The same codes read with a stale config (8 bits, or group 32) and a float tensor posing as codes.
    #expect(throws: CoreFailure.self) {
      try EngineMLXQuantizeCommand.checkAffineTriple(path: "w", weight: packed, scales: scales, biases: biases, groupSize: 64, bits: 8)
    }
    #expect(throws: CoreFailure.self) {
      try EngineMLXQuantizeCommand.checkAffineTriple(path: "w", weight: packed, scales: scales, biases: biases, groupSize: 32, bits: 4)
    }
    #expect(throws: CoreFailure.self) {
      try EngineMLXQuantizeCommand.checkAffineTriple(path: "w", weight: weight, scales: scales, biases: biases, groupSize: 64, bits: 4)
    }
    #expect(throws: CoreFailure.self) {
      try EngineMLXQuantizeCommand.checkAffineTriple(path: "w", weight: packed, scales: scales, biases: nil, groupSize: 64, bits: 4)
    }
  }

  @Test func theOQQuantizerRefusesPackedWeightsAndAcceptsTheDequantizedModel() async throws {
    let model = try await LLMTypeRegistry.shared.createModel(configuration: tinyQwen3, modelType: "qwen3")
    // A 16-bit model, as real checkpoints are (float32 scales would exceed oQ4's byte budget).
    model.update(parameters: model.parameters().mapValues { $0.asType(.float16) })
    eval(model)
    quantize(model: model, groupSize: 64, bits: 4, mode: .affine)
    #expect(model.leafModules().flattened().contains { $0.1 is QuantizedLinear })
    let sequences = (0 ..< 6).map { row in (0 ..< 12).map { Int32(($0 * 7 + row * 5) % 96) } }
    #expect(throws: CoreFailure.self) { try EngineOQQuantizer.quantize(model: model, tokenSequences: sequences, level: .oq4) }
    let restored = try EngineMLXQuantizeCommand.dequantizeAffineLayers(model)
    #expect(!restored.isEmpty)
    try EngineOQQuantizer.replaceModules(in: model, restored)
    #expect(!model.leafModules().flattened().contains { $0.1 is Quantized })
    let result = try EngineOQQuantizer.quantize(model: model, tokenSequences: sequences, level: .oq4)
    #expect(result.quantizedLayers > 0 && result.effectiveBitsPerWeight > 0)
  }

  @Test func anAffineFourBitSourceConvertsReloadsAndAnswers() async throws {
    let environment = ProcessInfo.processInfo.environment
    guard let home = environment["ORVLET_ENGINE_TEST_MODEL_HOME"] else {
      print("skip: set ORVLET_ENGINE_TEST_MODEL_HOME with .orvlet/models/mlx-community--Qwen3-0.6B-4bit"); return
    }
    let source = URL(fileURLWithPath: home).appendingPathComponent(".orvlet/models/mlx-community--Qwen3-0.6B-4bit")
    guard FileManager.default.fileExists(atPath: source.appendingPathComponent("config.json").path) else {
      print("skip: \(source.path) is not installed"); return
    }
    let root = FileManager.default.temporaryDirectory.appendingPathComponent("oq-affine-1715-\(UUID().uuidString)")
    let models = root.appendingPathComponent("models", isDirectory: true)
    try FileManager.default.createDirectory(at: models, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: root) }
    let output = models.appendingPathComponent("qwen3-0.6b-oq4-from-4bit", isDirectory: true)
    let printed = Printed()
    let code = await EngineMLXQuantizeCommand.run(["--input", source.path, "--output", output.path, "--oq-level", "4"]) {
      printed.add($0)
    }
    let line = try #require(printed.all.first)
    #expect(code == 0, "\(line)")
    let receipt = try #require(try JSONSerialization.jsonObject(with: Data(line.utf8)) as? [String: Any])
    let disclosed = try #require(receipt["sourceQuantization"] as? [String: Any], "the receipt says the source was quantized")
    #expect(disclosed["alreadyQuantized"] as? Bool == true)
    #expect(disclosed["mode"] as? String == "affine" && disclosed["bits"] as? Int == 4 && disclosed["groupSize"] as? Int == 64)
    let dequantizedLayers = try #require(disclosed["dequantizedLayers"] as? Int)
    #expect(dequantizedLayers > 0)
    #expect(receipt["oqLevel"] as? String == "4")

    // Every written weight is a valid affine triple again, and the config records oQ's widths.
    let configuration = try #require(try JSONSerialization.jsonObject(
      with: Data(contentsOf: output.appendingPathComponent("config.json"))) as? [String: Any])
    let quantization = try #require(configuration["quantization"] as? [String: Any])
    #expect(quantization["bits"] as? Int == 4 && quantization["group_size"] as? Int == 64)

    var options = EngineOptions()
    options.home = "/nonexistent"
    options.modelsDirectory = models.path
    options.idleUnloadSeconds = 0
    let host = EngineModelHost(governor: EngineGovernor(observeSystem: false), options: options)
    let modelID = "orvlet/qwen3-0.6b-oq4-from-4bit"
    _ = try #require(await host.models(refresh: true).first { $0.id == modelID && $0.kind == "chat" })
    _ = try await host.load(modelID, profile: NativeLoadProfile(context: .tokens(2048)))
    let request = LocalInferenceRequest(messages: [.init(role: .user, content: "What is the capital of France? Answer with one word. /no_think")],
      tools: [], toolChoice: .none, parallelTools: false, maxTokens: 24, temperature: 0)
    let answer = try await host.complete(model: modelID, request: request)
    await host.shutdown()
    print("[row 1715] receipt \(line)")
    print("[row 1715] answer \(answer.text.debugDescription)")
    if let path = environment["ORVLET_ENGINE_TEST_ROW1715_EXPORT"] {
      let report: [String: Any] = ["source": source.path, "receipt": receipt, "answer": answer.text,
        "answerContainsParis": answer.text.localizedCaseInsensitiveContains("paris"), "outputTokens": answer.outputTokens]
      try JSONSerialization.data(withJSONObject: report, options: [.prettyPrinted, .sortedKeys]).write(to: URL(fileURLWithPath: path))
    }
    #expect(answer.text.localizedCaseInsensitiveContains("paris"), "\(answer.text)")
  }
}
