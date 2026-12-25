// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import Testing

@testable import OrvletEngine

/// Opt-in large-model qualification for row 1327. The fixture must already be on disk; this test
/// reads it and creates disposable quantized copies without downloading or modifying the source.
@Suite(.serialized) struct LowBitQualificationV153Row1327Tests {
  init() { MetalLibraryAnchor.register }

  private func temporaryFolder() throws -> URL {
    let url = FileManager.default.temporaryDirectory.appendingPathComponent(
      "orvlet-lowbit-row1327-\(UUID().uuidString)", isDirectory: true)
    try FileManager.default.createDirectory(at: url, withIntermediateDirectories: true)
    return url
  }

  private func safetensorsBytes(in folder: URL) throws -> Int64 {
    let files = try FileManager.default.contentsOfDirectory(
      at: folder, includingPropertiesForKeys: nil
    )
    .filter { $0.pathExtension == "safetensors" }
    return try files.reduce(Int64(0)) { total, file in
      let attributes = try FileManager.default.attributesOfItem(
        atPath: file.resolvingSymlinksInPath().path)
      let bytes = (attributes[.size] as? NSNumber)?.int64Value ?? 0
      return total + bytes
    }
  }

  @Test func largeMlxSourceQuantizesLoadsAndAnswersAtLowBitWidths() async throws {
    let environment = ProcessInfo.processInfo.environment
    guard environment["ORVLET_ENGINE_TEST_LOWBIT_QUALIFICATION"] == "1" else {
      print(
        "skipped: set ORVLET_ENGINE_TEST_LOWBIT_QUALIFICATION=1 for the leased large-model gate")
      return
    }
    guard let sourcePath = environment["ORVLET_ENGINE_TEST_LOWBIT_BASE_FOLDER"] else {
      print(
        "skipped: set ORVLET_ENGINE_TEST_LOWBIT_BASE_FOLDER to an existing local MLX chat model")
      return
    }

    let source = URL(fileURLWithPath: sourcePath, isDirectory: true).standardizedFileURL
    let sourceBytes = try safetensorsBytes(in: source)
    #expect(
      sourceBytes >= 4_000_000_000,
      "The qualification source must be a large model, not the 0.6B fixture")

    var sourceOptions = EngineOptions()
    sourceOptions.home = environment["ORVLET_ENGINE_TEST_MODEL_HOME"] ?? NSHomeDirectory()
    sourceOptions.idleUnloadSeconds = 0
    let sourceHost = EngineModelHost(
      governor: EngineGovernor(observeSystem: false), options: sourceOptions)
    // The library lists an unquantized MLX folder as "safetensors" (no quantization block in its
    // config, ModelDiscovery.folderEntry) and a quantized one as "mlx"; both load through MLX.
    let sourceEntry = try #require(
      await sourceHost.models().first {
        $0.path == source.path && $0.kind == "chat" && ["mlx", "safetensors"].contains($0.format)
      })
    let sourceLoad = try await sourceHost.load(
      sourceEntry.id, profile: NativeLoadProfile(context: .tokens(2048)))
    let sourceResidentWeightBytes = try #require(sourceLoad.model?.weightsBytes)

    let root = try temporaryFolder()
    defer { try? FileManager.default.removeItem(at: root) }
    let models = root.appendingPathComponent("models", isDirectory: true)
    try FileManager.default.createDirectory(at: models, withIntermediateDirectories: true)

    let checks = [
      (prompt: "What is the capital of France? Answer with one word. /no_think", expected: "paris"),
      (prompt: "What is 17 plus 25? Answer with the integer only. /no_think", expected: "42"),
      (
        prompt:
          "Repeat exactly: north maple silver lantern. Reply with those words only. /no_think",
        expected: "north maple silver lantern"
      ),
    ]
    var sourceChecks = [Bool]()
    var sourceOutputTokens = 0
    for check in checks {
      let request = LocalInferenceRequest(
        messages: [.init(role: .user, content: check.prompt)],
        tools: [], toolChoice: .none, parallelTools: false, maxTokens: 24, temperature: 0)
      let result = try await sourceHost.complete(model: sourceEntry.id, request: request)
      sourceOutputTokens += result.outputTokens
      sourceChecks.append(result.text.localizedCaseInsensitiveContains(check.expected))
    }
    #expect(
      sourceChecks.allSatisfy { $0 },
      "The large source model must pass every fixed check before qualification")
    await sourceHost.shutdown()

    // Arms: "uniform<bits>" is the plain affine quantizer at group size 32 (the qualifying default);
    // "oq<level>" adds the calibrated oQ mixed-precision quantizer (group size 64) for comparison.
    let arms = (environment["ORVLET_ENGINE_TEST_LOWBIT_ARMS"] ?? "uniform3,uniform2")
      .split(separator: ",").map { $0.trimmingCharacters(in: .whitespaces) }.filter { !$0.isEmpty }
    // A bf16/fp16 source stores two bytes per weight; the serialized bits per source weight is the
    // honest whole-artifact width (it includes scales, biases and unquantized norms).
    let sourceWeights = Double(sourceBytes) / 2
    var uniformThreeBitBytes: Int64?
    for arm in arms {
      let isOQ = arm.hasPrefix("oq")
      let setting = String(arm.dropFirst(isOQ ? 2 : 7))
      guard isOQ || arm.hasPrefix("uniform"), !setting.isEmpty else {
        Issue.record("Unknown low-bit arm \(arm); use uniform<bits> or oq<level>")
        continue
      }
      let name = "lowbit-row1327-\(arm.replacingOccurrences(of: ".", with: "_"))"
      let output = models.appendingPathComponent(name, isDirectory: true)
      let printed = Printed()
      let arguments = isOQ
        ? ["--input", source.path, "--output", output.path, "--oq-level", setting]
        : ["--input", source.path, "--output", output.path, "--bits", setting, "--group-size", "32"]
      let exitCode = await EngineMLXQuantizeCommand.run(arguments) { printed.add($0) }
      #expect(exitCode == 0, "The \(arm) quantizer must finish successfully")
      let receiptLine = try #require(printed.all.first, "The quantizer must print its JSON receipt")
      let receipt = try #require(
        try JSONSerialization.jsonObject(with: Data(receiptLine.utf8)) as? [String: Any])
      let outputBytes = try #require(receipt["outputBytes"] as? Int64)
      let quantizedLayers = try #require(receipt["quantizedLayers"] as? Int)
      let bits: Int
      var oqSummary: [String: Any] = [:]
      if isOQ {
        bits = try #require(receipt["baseBits"] as? Int)
        #expect(receipt["oqLevel"] as? String == setting)
        let weightsByBits = try #require(receipt["weightsByBits"] as? [String: Int])
        let quantizedWeights = try #require(receipt["quantizedWeights"] as? Int)
        let baseFraction = Double(weightsByBits[String(bits)] ?? 0) / Double(max(quantizedWeights, 1))
        // A calibrated low-bit artifact counts for its base width only when most of its quantized
        // weights stay at that width.
        #expect(baseFraction > 0.5, "Most \(arm) weights must stay at the \(bits)-bit base width")
        oqSummary = [
          "oqLevel": setting,
          "weightsByBits": weightsByBits,
          "baseBitsWeightFraction": baseFraction,
          "effectiveBitsPerQuantizedWeight": receipt["effectiveBitsPerWeight"] as? Double ?? -1,
          "sensitivityGroups": receipt["sensitivityGroups"] as? Int ?? -1,
        ]
        if let uniformThreeBitBytes {
          #expect(outputBytes < uniformThreeBitBytes,
            "The calibrated \(bits)-bit artifact must be smaller than the uniform 3-bit artifact")
        }
      } else {
        bits = try #require(Int(setting))
        #expect(receipt["bits"] as? Int == bits)
        #expect(receipt["groupSize"] as? Int == 32)
        if bits == 3 { uniformThreeBitBytes = outputBytes }
      }
      #expect(receipt["inputBytes"] as? Int64 == sourceBytes)
      #expect(
        outputBytes < sourceBytes, "The \(arm) artifact must use fewer serialized weight bytes"
      )
      #expect(quantizedLayers > 0)

      var options = EngineOptions()
      options.home = "/nonexistent"
      options.modelsDirectory = models.path
      options.idleUnloadSeconds = 0
      let host = EngineModelHost(governor: EngineGovernor(observeSystem: false), options: options)
      let modelID = "orvlet/\(name)"
      let entry = try #require(
        await host.models(refresh: true).first { $0.id == modelID && $0.kind == "chat" })
      #expect(entry.sizeBytes < sourceBytes)
      let loaded = try await host.load(modelID, profile: NativeLoadProfile(context: .tokens(2048)))
      let residentWeightBytes = try #require(loaded.model?.weightsBytes)
      #expect(residentWeightBytes < UInt64(sourceBytes))
      #expect(residentWeightBytes < sourceResidentWeightBytes)
      var outputTokens = 0
      var answerChecksPassed = [Bool]()
      for check in checks {
        let request = LocalInferenceRequest(
          messages: [.init(role: .user, content: check.prompt)],
          tools: [], toolChoice: .none, parallelTools: false, maxTokens: 24, temperature: 0)
        let result = try await host.complete(model: modelID, request: request)
        outputTokens += result.outputTokens
        answerChecksPassed.append(result.text.localizedCaseInsensitiveContains(check.expected))
      }
      #expect(
        answerChecksPassed.allSatisfy { $0 },
        "The \(arm) model must preserve every fixed answer check")
      var summary: [String: Any] = [
        "arm": arm,
        "bits": bits,
        "groupSize": isOQ ? 64 : 32,
        "serializedBitsPerSourceWeight": Double(outputBytes) * 8 / sourceWeights,
        "sourceWeightBytes": sourceBytes,
        "sourceQuantization": sourceEntry.quantization ?? "unquantized",
        "sourceResidentWeightBytes": sourceResidentWeightBytes,
        "sourceOutputTokens": sourceOutputTokens,
        "sourceAnswerCheckPasses": sourceChecks,
        "outputWeightBytes": outputBytes,
        "residentWeightBytes": residentWeightBytes,
        "quantizedLayers": quantizedLayers,
        "outputTokens": outputTokens,
        "answerCheckPasses": answerChecksPassed,
      ]
      summary.merge(oqSummary) { current, _ in current }
      let data = try JSONSerialization.data(withJSONObject: summary, options: [.sortedKeys])
      print("low-bit row 1327 qualification: \(String(decoding: data, as: UTF8.self))")
      await host.shutdown()
      try? FileManager.default.removeItem(at: output)
    }
  }
}
