// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import MLXLLM
import MLXLMCommon
import MLXNN
import Testing
@testable import OrvletEngine

/// Flint architecture (specs/orvlet-engine-flint-architecture-row-2036.md). The configuration and structure
/// tests run anywhere; the real-checkpoint test is opt-in and never downloads anything:
/// `ORVLET_ENGINE_TEST_FLINT_FOLDER` is the RecursiveSI/flint 4-bit MLX folder (read-only).
@Suite(.serialized) struct NativeFlintArchitectureRow2036Tests {
  init() { MetalLibraryAnchor.register }

  static func config(_ changes: [String: Any] = [:]) -> [String: Any] {
    var value: [String: Any] = ["model_type": "flint", "hidden_size": 64, "intermediate_size": 96,
      "moe_intermediate_size": 16, "shared_expert_intermediate_size": 24, "num_hidden_layers": 4,
      "num_attention_heads": 4, "num_key_value_heads": 2, "head_dim": 64, "num_experts": 8,
      "num_experts_per_tok": 2, "vocab_size": 128, "sliding_window": 5,
      "layer_types": ["full_attention", "sliding_attention", "sliding_attention", "full_attention"],
      "no_rope_layer_indices": [0, 3], "mlp_only_layers": [0], "rms_norm_eps": 1e-6, "rope_theta": 10000.0,
      "quantization": ["bits": 4, "group_size": 64], "mlx_export": ["embedding_bits": 8, "routed_expert_bits": 4]]
    value.merge(changes) { _, new in new }
    return value
  }
  static func data(_ changes: [String: Any] = [:]) throws -> Data { try JSONSerialization.data(withJSONObject: config(changes)) }

  @Test func invalidGeometryAndUnsupportedMathFailBeforeAllocation() throws {
    let invalid: [[String: Any]] = [["num_experts_per_tok": 9], ["num_key_value_heads": 3], ["head_dim": 15],
      ["layer_types": ["full_attention"]], ["layer_types": ["full_attention", "sliding_attention", "sliding_attention", "linear"]],
      ["mlp_only_layers": [9]], ["no_rope_layer_indices": [-1]], ["hidden_act": "gelu"], ["tie_word_embeddings": true],
      ["scoring_func": "softmax"], ["attention_sink": false], ["rope_parameters": ["rope_type": "yarn"]],
      ["mlx_export": ["embedding_bits": 8, "routed_expert_bits": 5]], ["sliding_window": 0]]
    for changes in invalid {
      let input = try Self.data(changes)
      #expect(throws: CoreFailure.self) { try NativeFlintConfiguration(data: input) }
    }
  }

  @Test func layersSelectDenseOrSparseMlpAndRopeFromTheConfiguration() throws {
    let model = NativeFlintModel(try NativeFlintConfiguration(data: Self.data()))
    let keys = Set(model.parameters().flattened().map(\.0))
    #expect(keys.contains("model.layers.0.mlp.up_proj.weight"))
    #expect(keys.contains("model.layers.1.mlp.switch_mlp.up_proj.weight"))
    #expect(keys.contains("model.layers.1.mlp.shared_expert.up_proj.weight"))
    #expect(keys.contains("model.layers.1.mlp.gate.weight"))
    #expect(keys.contains("model.layers.1.mlp.gate.expert_bias"))
    #expect(!keys.contains("model.layers.0.mlp.switch_mlp.up_proj.weight"))
    #expect(keys.contains("model.layers.2.self_attn.softmax_offset"))
    #expect(keys.contains("model.layers.2.self_attn.q_norm.weight"))
    #expect(keys.contains("lm_head.weight"))
  }

  @Test func cachesFollowTheLayerTypes() throws {
    let model = NativeFlintModel(try NativeFlintConfiguration(data: Self.data()))
    model.quantizesFullAttentionKV = false
    let caches = try model.newCache(parameters: nil)
    #expect(caches.count == 4)
    #expect(caches[0] is KVCacheSimple && caches[3] is KVCacheSimple)
    #expect(caches[1] is RotatingKVCache && caches[2] is RotatingKVCache)
  }

  @Test func sanitizeReadsPackedBytesAsWordsAndAddsAMissingExpertBias() throws {
    let model = NativeFlintModel(try NativeFlintConfiguration(data: Self.data()))
    let sanitized = model.sanitize(weights: [
      "model.layers.1.self_attn.q_proj.weight": MLXArray.zeros([4, 8], dtype: .uint8),
      "model.layers.1.self_attn.softmax_offset": MLXArray.zeros([4], dtype: .bfloat16),
    ])
    #expect(sanitized["model.layers.1.self_attn.q_proj.weight"]?.dtype == .uint32)
    #expect(sanitized["model.layers.1.self_attn.q_proj.weight"]?.shape == [4, 2])
    #expect(sanitized["model.layers.1.self_attn.softmax_offset"]?.dtype == .float32)
    #expect(sanitized["model.layers.1.mlp.gate.expert_bias"]?.shape == [8])
    #expect(sanitized["model.layers.0.mlp.gate.expert_bias"] == nil)
  }

  @Test func routedMassIsNormalisedOverTheChosenExpertsAndAddsTheSharedExpert() throws {
    let config = try NativeFlintConfiguration(data: Self.data(["hidden_size": 2, "num_experts": 2, "num_experts_per_tok": 2,
      "moe_intermediate_size": 1, "shared_expert_intermediate_size": 1, "num_attention_heads": 1, "num_key_value_heads": 1,
      "head_dim": 64]))
    let block = NativeFlintSparse(config)
    let weights: [String: MLXArray] = [
      "gate.weight": MLXArray([Float(1), 0, 0, 0]).reshaped(2, 2),
      "switch_mlp.gate_proj.weight": MLXArray([Float(1), 0, 1, 0]).reshaped(2, 1, 2),
      "switch_mlp.up_proj.weight": MLXArray([Float(1), 0, 1, 0]).reshaped(2, 1, 2),
      "switch_mlp.down_proj.weight": MLXArray([Float(2), 0, 5, 0]).reshaped(2, 2, 1),
      "shared_expert.gate_proj.weight": MLXArray([Float(1), 0]).reshaped(1, 2),
      "shared_expert.up_proj.weight": MLXArray([Float(1), 0]).reshaped(1, 2),
      "shared_expert.down_proj.weight": MLXArray([Float(3), 0]).reshaped(2, 1),
    ]
    try block.update(parameters: ModuleParameters.unflattened(weights), verify: [])
    let output = block(MLXArray([Float(1), 0]).reshaped(1, 1, 2))
    eval(output)
    // sigmoid(1) = 0.7311 and sigmoid(0) = 0.5 normalise to 0.5936 and 0.4064; silu(1) = 0.7311 feeds every expert.
    let silu = 1 / (1 + Foundation.exp(-1.0))
    let hidden = silu * 1.0
    let share = [1 / (1 + Foundation.exp(-1.0)), 0.5]
    let total = share[0] + share[1]
    let expected = Float((share[0] / total) * 2 * hidden + (share[1] / total) * 5 * hidden + 3 * hidden)
    #expect(abs(output[0, 0, 0].item(Float.self) - expected) < 0.0002)
  }

  @Test func fusedSinkAttentionAtDecodeMatchesAnExplicitSoftmax() throws {
    var lines: [String] = []
    for keyCount in [1, 7, 64, 513, 1500] {
      MLXRandom.seed(UInt64(keyCount))
      let q = MLXRandom.normal([1, 1, 32, 128]).asType(.bfloat16).transposed(0, 2, 1, 3)
      let kBuffer = MLXRandom.normal([1, 4, 2048, 128]).asType(.bfloat16)
      let vBuffer = MLXRandom.normal([1, 4, 2048, 128]).asType(.bfloat16)
      let k = kBuffer[0..., 0..., ..<keyCount, 0...], v = vBuffer[0..., 0..., ..<keyCount, 0...]
      let sinks = (MLXRandom.uniform(low: Float(0), high: Float(10), [32])).asType(.bfloat16)
      let fused = MLXFast.scaledDotProductAttention(queries: q, keys: k, values: v, scale: 0.088388, mask: .none, sinks: sinks)
      let kk = repeated(k, count: 8, axis: 1), vv = repeated(v, count: 8, axis: 1)
      var scores = matmul(q.asType(.float32) * 0.088388, kk.asType(.float32).transposed(0, 1, 3, 2))
      scores = concatenated([scores, broadcast(sinks.asType(.float32).reshaped(1, 32, 1, 1), to: [1, 32, 1, 1])], axis: -1)
      let probabilities = softmax(scores, axis: -1)[.ellipsis, ..<keyCount]
      let reference = matmul(probabilities, vv.asType(.float32))
      let error = abs(fused.asType(.float32) - reference).max().item(Float.self)
      lines.append("N=\(keyCount) maxError=\(error)")
      #expect(error < 0.02, "fused decode attention with sinks must match an explicit softmax at N=\(keyCount)")
    }
    print("FLINT_SINKS \(lines)")
  }

  // MARK: Real checkpoint

  static var folder: URL? {
    ProcessInfo.processInfo.environment["ORVLET_ENGINE_TEST_FLINT_FOLDER"].map { URL(fileURLWithPath: $0) }
  }

  /// The checkpoint is a bfloat16 mixture of experts whose routing flips on tiny numeric differences: rec's own
  /// engine agrees with its reference on only 46-48 of 48 teacher-forced steps (40 on the worst prompt) when
  /// its prefill is split into chunks of 2 or 3 tokens (specs/orvlet-engine-flint-architecture-row-2036.md,
  /// "Parity measure"). Parity is therefore the teacher-forced top-1 agreement with rec's greedy tokens, which
  /// must stay inside that measured spread, with a free-running count reported next to it.
  @Test(.enabled(if: NativeFlintArchitectureRow2036Tests.folder != nil), .flintCheckpoint)
  func realCheckpointTeacherForcedAgreementStaysInsideRecsOwnNumericSpread() async throws {
    let directory = try #require(Self.folder)
    let fixture = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent()
      .appendingPathComponent("fixtures/flint-greedy-reference.row2036.json")
    let root = try #require(try JSONSerialization.jsonObject(with: Data(contentsOf: fixture)) as? [String: Any])
    let cases = try #require(root["cases"] as? [[String: Any]])
    await NativeQwenArchitectureRegistration.register()
    let container = try await LLMModelFactory.shared.loadContainer(from: directory, using: NativeMLXTokenizerLoader())
    var agreed = 0, total = 0
    var report: [String] = []
    for item in cases {
      let ids = try #require(item["inputIds"] as? [Int])
      let expected = try #require(item["greedy"] as? [Int])
      let top3 = item["top3"] as? [[[Double]]] ?? []
      let (forced, free): ([Int], [Int]) = try await container.perform { context in
        // The reference runs rec's model with ordinary bf16 caches, so the architecture is compared on those.
        (context.model as? NativeFlintModel)?.quantizesFullAttentionKV = false
        func run(teacherForced: Bool) throws -> [Int] {
          let cache = try context.model.newCache(parameters: nil)
          var logits = context.model(LMInput.Text(tokens: MLXArray(ids.map(Int32.init))[.newAxis, .ellipsis]), cache: cache, state: nil).logits
          var out: [Int] = []
          for step in expected.indices {
            let next = argMax(logits[0, -1], axis: -1).item(Int.self)
            out.append(next)
            let feed = teacherForced ? expected[step] : next
            logits = context.model(LMInput.Text(tokens: MLXArray([Int32(feed)])[.newAxis, .ellipsis]), cache: cache, state: nil).logits
          }
          return out
        }
        return (try run(teacherForced: true), try run(teacherForced: false))
      }
      let matches = zip(forced, expected).filter { $0 == $1 }.count
      agreed += matches
      total += expected.count
      let freeDifference = zip(free, expected).enumerated().first { $0.element.0 != $0.element.1 }?.offset
      let misses = forced.indices.filter { forced[$0] != expected[$0] }.map { step -> String in
        let gap = step < top3.count && top3[step].count > 1 ? top3[step][0][1] - top3[step][1][1] : .nan
        return "step \(step) gap \(gap)"
      }
      report.append("\(matches)/\(expected.count) forced; free run \(freeDifference.map { "diverges at \($0)" } ?? "identical"); \(misses)")
      #expect(Double(matches) >= 0.8 * Double(expected.count), "\(report.last ?? "")")
    }
    print("FLINT_PARITY forced \(agreed)/\(total)\n" + report.joined(separator: "\n"))
    #expect(Double(agreed) >= 0.94 * Double(total))
  }

  /// Free-running greedy against rec on 24 prompts of 64 tokens, on ordinary and on mixed caches. The model is a bfloat16 mixture
  /// of experts: where rec's own top-2 logit gap is small a different kernel may legitimately pick the other token, and the two
  /// continuations then part for good. So the rule is the one the repository already uses for real checkpoints: the Engine may
  /// part from rec only at a step where rec's top-2 gap is under `tieGap` (1.0 logit; rec's own chunking noise flips gaps up to
  /// 0.88). Any divergence at a larger gap fails.
  @Test(.enabled(if: NativeFlintArchitectureRow2036Tests.folder != nil), .flintCheckpoint)
  func freeRunningGreedyPartsFromRecOnlyAtNearTies() async throws {
    let tieGap = 1.0
    let directory = try #require(Self.folder)
    let fixture = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent()
      .appendingPathComponent("fixtures/flint-stable-reference.row2036.json")
    let root = try #require(try JSONSerialization.jsonObject(with: Data(contentsOf: fixture)) as? [String: Any])
    let cases = try #require(root["cases"] as? [[String: Any]])
    #expect(cases.count == 24)
    await NativeQwenArchitectureRegistration.register()
    let container = try await LLMModelFactory.shared.loadContainer(from: directory, using: NativeMLXTokenizerLoader())
    var report: [String] = []
    for quantized in [false, true] {
      var identical = 0, nearTie = 0, violations = 0
      for item in cases {
        let ids = try #require(item["inputIds"] as? [Int])
        let expected = try #require(item["greedy"] as? [Int])
        let gaps = try #require(item["gaps"] as? [Double])
        let produced: [Int] = try await container.perform { context in
          let model = try #require(context.model as? NativeFlintModel)
          model.quantizesFullAttentionKV = quantized
          let cache = try model.newCache(parameters: nil)
          var logits = model(LMInput.Text(tokens: MLXArray(ids.map(Int32.init))[.newAxis, .ellipsis]), cache: cache, state: nil).logits
          var out: [Int] = []
          for _ in expected {
            let next = argMax(logits[0, -1], axis: -1).item(Int.self)
            out.append(next)
            logits = model(LMInput.Text(tokens: MLXArray([Int32(next)])[.newAxis, .ellipsis]), cache: cache, state: nil).logits
          }
          return out
        }
        guard let at = zip(produced, expected).enumerated().first(where: { $0.element.0 != $0.element.1 })?.offset else { identical += 1; continue }
        if gaps[at] < tieGap { nearTie += 1 } else {
          violations += 1
          report.append("\(quantized ? "mixed" : "plain"): \(item["prompt"] as? String ?? "") parts at \(at) where rec's gap is \(gaps[at])")
        }
      }
      report.append("\(quantized ? "mixed" : "plain") caches: identical \(identical), parted at a near-tie \(nearTie), parted at a larger gap \(violations) of \(cases.count)")
      // Mixed 8-bit caches add their own noise to a reference that used bf16 caches; that is row 2037's measure (teacher-forced).
      if !quantized { #expect(violations == 0, "\(report)") }
    }
    print("FLINT_FREERUN \(report)")
  }

  /// A token computed alone must agree with the same position computed in a batch. With the combine rounded to bfloat16 the
  /// two parted by 12x at layer 46 (the router flipped there); with the float32 combine the largest layer difference
  /// stays under 10 % and layer 46 under 15 %.
  @Test(.enabled(if: NativeFlintArchitectureRow2036Tests.folder != nil), .flintCheckpoint)
  func aSingleTokenStepAgreesWithTheSamePositionInABatch() async throws {
    let directory = try #require(Self.folder)
    await NativeQwenArchitectureRegistration.register()
    let container = try await LLMModelFactory.shared.loadContainer(from: directory, using: NativeMLXTokenizerLoader())
    let relative: [Float] = try await container.perform { context in
      let model = try #require(context.model as? NativeFlintModel)
      model.quantizesFullAttentionKV = false
      let base: [Int32] = [630, 6963, 297, 9865, 332, 12834, 332]
      var batch: [MLXArray] = [], stepped: [MLXArray] = []
      model.layerObserver = { _, h in batch.append(h[0, -1].asType(.float32)) }
      _ = model(MLXArray(base)[.newAxis, .ellipsis], cache: try model.newCache(parameters: nil))
      let cache = try model.newCache(parameters: nil)
      model.layerObserver = nil
      _ = model(MLXArray(Array(base[..<5]))[.newAxis, .ellipsis], cache: cache)
      _ = model(MLXArray([base[5]])[.newAxis, .ellipsis], cache: cache)
      model.layerObserver = { _, h in stepped.append(h[0, -1].asType(.float32)) }
      _ = model(MLXArray([base[6]])[.newAxis, .ellipsis], cache: cache)
      model.layerObserver = nil
      return zip(batch, stepped).map { (abs($0 - $1).max() / (abs($0).max() + 1e-6)).item(Float.self) }
    }
    print("FLINT_CONSISTENCY layer46 \(relative[46]) worst \(relative.max() ?? 0)")
    #expect(relative.count == 49 && (relative.max() ?? 1) < 0.15 && relative[46] < 0.15, "\(relative.max() ?? 0), layer 46 \(relative[46])")
  }
}
