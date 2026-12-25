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

/// Opt-in feasibility experiment, not a production predictor or target-model benchmark.
@Suite(.serialized) struct ModelPlanSurrogatePilotRow2760Tests {
  init() { MetalLibraryAnchor.register }

  @Test func declaredDenseGraphCostWithoutCheckpointWeights() throws {
    let env = ProcessInfo.processInfo.environment
    guard let configPath = env["ORVLET_ROW2760_SURROGATE_CONFIG"],
      let output = env["ORVLET_ROW2760_SURROGATE_OUTPUT"] else {
      print("NOT RUN: set ORVLET_ROW2760_SURROGATE_CONFIG and ORVLET_ROW2760_SURROGATE_OUTPUT")
      return
    }
    let url = URL(fileURLWithPath: configPath)
    let meta = try url.resourceValues(forKeys: [.fileSizeKey, .isRegularFileKey, .isSymbolicLinkKey])
    #expect(meta.isRegularFile == true && meta.isSymbolicLink != true)
    #expect((meta.fileSize ?? 0) > 0 && (meta.fileSize ?? Int.max) < 64 * 1024)
    let data = try Data(contentsOf: url)
    let object = try #require(JSONSerialization.jsonObject(with: data) as? [String: Any])
    // Keep this experiment bounded to the exact retained public shape. This is not remote admission.
    #expect(object["model_type"] as? String == "qwen3")
    for (key, value) in ["hidden_size": 1024, "num_hidden_layers": 28, "intermediate_size": 3072,
      "num_attention_heads": 16, "num_key_value_heads": 8, "head_dim": 128, "vocab_size": 151936] {
      try #require(object[key] as? Int == value)
    }
    let quantization = try #require(object["quantization"] as? [String: Any])
    let bits = try #require(quantization["bits"] as? Int)
    try #require([4, 8].contains(bits) && quantization["group_size"] as? Int == 64)
    let config = try JSONDecoder().decode(Qwen3Configuration.self, from: data)
    var runs: [[String: Any]] = []
    for seed: UInt64 in [2760, 2761, 2762] {
      let result = try autoreleasepool { () throws -> [String: Any] in
        MLXRandom.seed(seed)
        let model = Qwen3Model(config)
        model.update(parameters: model.parameters().mapValues { $0.asType(.bfloat16) })
        eval(model)
        quantize(model: model, groupSize: 64, bits: bits, mode: .affine)
        eval(model)
        let weights = model.parameters().flattened().reduce(0) { $0 + $1.1.nbytes }
        let cache = try model.newCache(parameters: nil)
        // Match the qualifying real request's 472 prompt tokens; token values are synthetic.
        let prompt = MLXArray((0..<472).map { Int32(($0 * 7919 + Int(seed)) % 151936) }).reshaped([1, 472])
        eval(model(prompt, cache: cache))
        var token = MLXArray([Int32(7)]).reshaped([1, 1])
        var seconds: [Double] = []
        for index in 0..<68 {
          let start = ContinuousClock.now
          let logits = model(token, cache: cache)
          token = argMax(logits[0, -1], axis: -1).asType(.int32).reshaped([1, 1])
          eval(token)
          let elapsed = start.duration(to: .now)
          let value = Double(elapsed.components.seconds) + Double(elapsed.components.attoseconds) / 1e18
          if index >= 8 { seconds.append(value) }
        }
        let total = seconds.reduce(0, +)
        try #require(total.isFinite && total > 0 && seconds.count == 60)
        return ["seed": seed, "parameterBytes": weights, "promptTokens": 472,
          "warmupDecodeTokens": 8, "timedDecodeTokens": 60, "decodeSeconds": total,
          "tokensPerSecond": 60 / total, "perTokenSeconds": seconds,
          "activeBytesBeforeRelease": Memory.activeMemory, "peakBytes": Memory.peakMemory]
      }
      runs.append(result)
      Memory.clearCache()
    }
    let report: [String: Any] = ["object": "orvlet.model-plan-surrogate-experiment",
      "acceptedPredictor": false, "configSha256": SHA256.hash(data: data).map { String(format: "%02x", $0) }.joined(),
      "dtype": "bfloat16", "quantization": ["bits": bits, "groupSize": 64, "mode": "affine"],
      "chip": EngineBenchmark.chip(), "physicalMemory": ProcessInfo.processInfo.physicalMemory,
      "os": ProcessInfo.processInfo.operatingSystemVersionString,
      "scope": "Seeded public Qwen3 graph forward costs; no target weights, tokenizer, app provider or production receipt writes.",
      "runs": runs, "activeBytesAfterRelease": Memory.activeMemory]
    let bytes = try JSONSerialization.data(withJSONObject: report, options: [.prettyPrinted, .sortedKeys])
    try bytes.write(to: URL(fileURLWithPath: output), options: .atomic)
    print("row2760-surrogate-pilot: \(String(decoding: bytes, as: UTF8.self))")
  }
}
