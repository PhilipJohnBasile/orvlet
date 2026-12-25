// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import MLXLLM
import MLXLMCommon
import Testing
@testable import OrvletEngine

/// Row 2149: NVIDIA-Nemotron-Labs-Dory1.0-4B-BF16 loads through the native Dory model, reasoning
/// effort selects 1/2/4 recurrent loops, and each loop's key/value rows match an independent MLX
/// reference forward within tolerance. The whole suite skips without `ORVLET_ROW2149_DORY_FOLDER`.
@Suite(.serialized) struct NativeDoryModelRow2149Tests {
  init() { MetalLibraryAnchor.register }

  static let folder = ProcessInfo.processInfo.environment["ORVLET_ROW2149_DORY_FOLDER"]
  /// bf16 rounding differs between MLX Swift and the Python reference and compounds over 72 layers x 4
  /// loops; KV rows agree to ~4e-3 and logits (max ~18) to ~0.14, so the logit bound is 0.25.
  static let tolerance: Float = 0.05
  static let logitTolerance: Float = 0.25

  private static func reference() throws -> [String: Any] {
    let url = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent()
      .appendingPathComponent("fixtures/dory-reference-row2149.json")
    return try #require(try JSONSerialization.jsonObject(with: Data(contentsOf: url)) as? [String: Any])
  }

  private static func maxDifference(_ actual: [Float], _ expected: [Float]) -> Float {
    guard actual.count == expected.count else { return .infinity }
    return zip(actual, expected).reduce(0) { max($0, abs($1.0 - $1.1)) }
  }

  @Test func effortSelectsOneTwoAndFourLoops() throws {
    let config: [String: Any] = [
      "model_type": "dory", "hidden_size": 64, "intermediate_size": 128, "num_hidden_layers": 10,
      "num_attention_heads": 4, "num_key_value_heads": 2, "head_dim": 16,
      "vocab_size": 256, "max_position_embeddings": 1024, "n_input_layers": 3, "n_recurrent_layers": 4,
      "n_output_layers": 3, "n_recurrent_loops": 2, "recurrent_kv_cache_mode": "per_loop",
      "sliding_window": 16, "initializer_range": 0.02, "ngpt_alpha_init": 0.05,
      "tie_word_embeddings": false,
      "layer_types": ["sliding_attention", "mlp", "full_attention", "mlp", "sliding_attention",
        "mlp", "full_attention", "mlp", "sliding_attention", "mlp"],
      "rope_parameters": [
        "sliding_attention": ["rope_theta": 10_000, "partial_rotary_factor": 1],
        "full_attention": ["rope_theta": 10_000_000, "partial_rotary_factor": 1],
      ],
    ]
    let parsed = try NativeDoryModelConfiguration(data: JSONSerialization.data(withJSONObject: config))
    #expect(parsed.maximumLoops == 4)
    #expect(parsed.loops(forEffort: "low") == 1)
    #expect(parsed.loops(forEffort: "medium") == 2)
    #expect(parsed.loops(forEffort: "high") == 4)
    #expect(parsed.loops(forEffort: nil) == 2)
    #expect(parsed.loops(forEffort: "none") == 1)
  }

  @Test func theRealCheckpointMatchesTheIndependentReferenceAndPerLoopKV() async throws {
    guard let folder = Self.folder else {
      print("skipped: set ORVLET_ROW2149_DORY_FOLDER to the Dory MLX folder"); return
    }
    let selection = try await LocalMLXModel.inspect(URL(fileURLWithPath: folder, isDirectory: true))
    let context = try await LLMModelFactory.shared._load(configuration: selection.loadConfiguration.resolved,
      tokenizerLoader: NativeMLXTokenizerLoader())
    let model = try #require(context.model as? NativeDoryModel, "the Dory checkpoint did not load as NativeDoryModel")
    #expect(model.loops(forEffort: "low") == 1)
    #expect(model.loops(forEffort: "medium") == 2)
    #expect(model.loops(forEffort: "high") == 4)
    let reference = try Self.reference()
    let prompt = try #require(reference["prompt"] as? [Int])
    let loops = try #require(reference["loops"] as? Int)
    let cache = try model.newCache(parameters: nil)
    print("ROW2149 cache: \(cache.count) layers for \(loops) loops (\(model.backbone.recurrentSlots.count) recurrent attention)")
    let logits = NativeDoryLoopSelection.$loops.withValue(loops) {
      model(MLXArray(prompt.map { Int32($0) }).reshaped(1, prompt.count), cache: cache)
    }
    eval(logits)
    let row = logits[0, -1].asType(.float32)
    let top = try #require(reference["logits_top"] as? [[String: Any]])
    var largestLogit: Float = 0
    for item in top {
      let id = try #require(item["id"] as? Int)
      let expected = try #require(item["value"] as? NSNumber).floatValue
      let difference = abs(row[id].item(Float.self) - expected)
      largestLogit = max(largestLogit, difference)
    }
    let expectedMax = try #require(reference["logits_max"] as? NSNumber).floatValue
    print("ROW2149 logits: max=\(row.max().item(Float.self)) reference=\(expectedMax) top32-max-diff=\(largestLogit)")
    #expect(largestLogit < Self.logitTolerance, "top-32 logits differ by \(largestLogit)")
    #expect(abs(row.max().item(Float.self) - expectedMax) < Self.logitTolerance)
    #expect(argMax(row).item(Int.self) == (top.first?["id"] as? Int))

    let kv = try #require(reference["kv"] as? [String: [String: [Double]]])
    var largestKV: Float = 0
    for (key, expected) in kv {
      let parts = key.split(separator: ":").compactMap { Int($0) }
      try #require(parts.count == 2)
      let slot = try #require(model.backbone.recurrentSlots.first { $0.physical == parts[0] })
      let layerCache = try #require(cache[slot.caches[parts[1]]])
      let state = layerCache.state
      try #require(state.count == 2)
      let actualK = state[0][0, 0..., -1, 0...].asType(.float32).asArray(Float.self)
      let actualV = state[1][0, 0..., -1, 0...].asType(.float32).asArray(Float.self)
      let expectedK = try #require(expected["k"]).map { Float($0) }
      let expectedV = try #require(expected["v"]).map { Float($0) }
      largestKV = max(largestKV, Self.maxDifference(actualK, expectedK))
      largestKV = max(largestKV, Self.maxDifference(actualV, expectedV))
    }
    print("ROW2149 per-loop KV: \(kv.count) layer/loop rows, max-diff=\(largestKV)")
    #expect(largestKV < Self.tolerance, "per-loop key/value rows differ by \(largestKV)")
    #expect(cache.allSatisfy { $0.offset == prompt.count })

    // Each loop has its own state: the one-loop and four-loop forwards differ, and every recurrent
    // layer's loop-0 keys differ from its loop-3 keys at the same prompt position.
    let oneLoop = NativeDoryLoopSelection.$loops.withValue(1) {
      model(MLXArray(prompt.map { Int32($0) }).reshaped(1, prompt.count), cache: try! model.newCache(parameters: nil))
    }
    eval(oneLoop)
    let oneRow = oneLoop[0, -1].asType(.float32)
    let difference = (0..<row.dim(0)).map { abs(row[$0].item(Float.self) - oneRow[$0].item(Float.self)) }.max() ?? 0
    #expect(difference > 0.1, "one and four loops must not produce the same row (\(difference))")
    for slot in model.backbone.recurrentSlots {
      let first = cache[slot.caches[0]].state
      let fourth = cache[slot.caches[3]].state
      #expect(first.count == 2 && fourth.count == 2)
      #expect(Self.maxDifference(first[0][0, 0..., -1, 0...].asArray(Float.self),
        fourth[0][0, 0..., -1, 0...].asArray(Float.self)) > 1e-4)
    }
  }
}
