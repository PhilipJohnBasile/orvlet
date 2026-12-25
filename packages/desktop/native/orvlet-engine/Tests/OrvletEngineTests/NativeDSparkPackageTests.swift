// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import MLXLLM
import MLXLMCommon
import MLXNN
import Testing
@testable import OrvletEngine

/// The DSpark checkpoint loader and Qwen3 backbone (specs/orvlet-engine-dspark-speculation-row1583.md,
/// "Checkpoint loader") with a tiny random `Qwen3DSparkModel` package beside the tiny DFlash test target.
@Suite(.serialized) struct NativeDSparkPackageTests {
  init() { MetalLibraryAnchor.register }

  static func config(_ edit: (inout [String: Any]) -> Void = { _ in }) -> Data {
    var object: [String: Any] = [
      "architectures": ["Qwen3DSparkModel"], "model_type": "qwen3", "attention_bias": false, "hidden_act": "silu",
      "hidden_size": 32, "intermediate_size": 48, "num_attention_heads": 4, "num_key_value_heads": 2, "head_dim": 8,
      "num_hidden_layers": 2, "num_target_layers": 4, "target_layer_ids": [0, 2], "rms_norm_eps": 1e-6,
      "rope_parameters": ["rope_theta": 1_000_000, "rope_type": "default"], "tie_word_embeddings": false,
      "vocab_size": 64, "mask_token_id": 63, "markov_rank": 4, "markov_head_type": "vanilla",
      "enable_confidence_head": true, "confidence_head_with_markov": true, "block_size": 4,
      "layer_types": ["full_attention", "full_attention"],
    ]
    edit(&object)
    return try! JSONSerialization.data(withJSONObject: object)
  }

  static func configuration(_ edit: (inout [String: Any]) -> Void = { _ in }, blockSize: Int? = nil) throws
    -> NativeDSparkDraftConfiguration {
    try NativeDSparkDraftConfiguration.parse(config(edit), target: NativeDFlashTests.targetShape, blockSize: blockSize)
  }

  static func randomArrays(_ configuration: NativeDSparkDraftConfiguration, seed: UInt64) -> [String: MLXArray] {
    MLXRandom.seed(seed)
    var arrays: [String: MLXArray] = [:]
    for (name, shape) in configuration.expectedShapes.sorted(by: { $0.key < $1.key }) {
      arrays[name] = name.hasSuffix("norm.weight") ? MLXArray.ones(shape) + MLXRandom.normal(shape) * 0.05
        : MLXRandom.normal(shape) * (1 / Float(shape.last!).squareRoot())
    }
    return arrays
  }

  @Test func configurationIsValidatedStrictly() throws {
    let parsed = try Self.configuration()
    #expect(parsed.blockSize == 4 && parsed.markovRank == 4 && parsed.featureWidth == 64)
    // TorchSpec exports omit block_size: the load's draftTokens supplies it, and must agree otherwise.
    #expect(try Self.configuration({ $0["block_size"] = nil }, blockSize: 7).blockSize == 7)
    #expect(throws: CoreFailure.self) { try Self.configuration({ $0["block_size"] = nil }) }
    #expect(throws: CoreFailure.self) { try Self.configuration(blockSize: 3) }
    let refused: [(String, (inout [String: Any]) -> Void)] = [
      ("vocabulary", { $0["vocab_size"] = 65 }),
      ("hidden", { $0["hidden_size"] = 64 }),
      ("target layers", { $0["num_target_layers"] = 5 }),
      ("last layer named", { $0["target_layer_ids"] = [0, 3] }),
      ("gated markov", { $0["markov_head_type"] = "gated" }),
      ("no confidence", { $0["enable_confidence_head"] = false }),
      ("speculators format", { $0["speculators_model_type"] = "dspark" }),
      ("architecture", { $0["architectures"] = ["DFlashDraftModel"] }),
      ("reduced vocabulary", { $0["draft_vocab_size"] = 32 }),
      ("sliding", { $0["layer_types"] = ["sliding_attention", "full_attention"] }),
    ]
    for (reason, edit) in refused {
      #expect(throws: CoreFailure.self, "\(reason)") { try Self.configuration(edit) }
    }
    #expect(NativeDSparkDraftConfiguration.isDSpark(["architectures": ["Qwen3DSparkModel"]]))
    #expect(!NativeDSparkDraftConfiguration.isDSpark(["architectures": ["DFlash2DraftModel"]]))
  }

  @Test func tensorsAreCheckedByNameAndShape() throws {
    let configuration = try Self.configuration()
    var arrays = Self.randomArrays(configuration, seed: 1)
    _ = try NativeDSparkDraftWeights(arrays: arrays, configuration: configuration)
    var extra = arrays
    extra["lm_head.weight"] = MLXArray.zeros([64, 32])
    #expect(throws: CoreFailure.self) { try NativeDSparkDraftWeights(arrays: extra, configuration: configuration) }
    arrays["markov_head.markov_w2.weight"] = MLXArray.zeros([4, 64])
    #expect(throws: CoreFailure.self) { try NativeDSparkDraftWeights(arrays: arrays, configuration: configuration) }
    arrays.removeValue(forKey: "markov_head.markov_w2.weight")
    #expect(throws: CoreFailure.self) { try NativeDSparkDraftWeights(arrays: arrays, configuration: configuration) }
  }

  /// The backbone's block rows equal a direct reference over the whole context at once (no cache):
  /// context keys and values from fc + hidden_norm, k_norm and RoPE at context positions, block queries
  /// at positions n..n+B-1, attention over all context and the whole block, final norm.
  @Test func backboneMatchesADirectReference() throws {
    let configuration = try Self.configuration()
    let weights = try NativeDSparkDraftWeights(arrays: Self.randomArrays(configuration, seed: 2), configuration: configuration)
    let backbone = NativeDSparkQwen3Backbone(weights: weights)
    MLXRandom.seed(3)
    let features = MLXRandom.normal([9, configuration.featureWidth]).asType(.float32)
    try backbone.commit(features[..<5])
    try backbone.commit(features[5...])
    let anchor = 17
    let cached = backbone.blockHidden(anchor: anchor, rows: 4).asType(.float32)

    func rms(_ x: MLXArray, _ w: MLXArray) -> MLXArray {
      x * rsqrt((x * x).mean(axis: -1, keepDims: true) + 1e-6) * w
    }
    func rope(_ x: MLXArray, _ positions: [Int]) -> MLXArray {  // x [rows, heads, D], non-traditional
      let half = configuration.headDim / 2
      let inverse = (0 ..< half).map { Float(pow(1_000_000.0, -Double(2 * $0) / Double(configuration.headDim))) }
      let angles = MLXArray(positions.flatMap { p in inverse.map { Float(p) * $0 } }, [positions.count, 1, half])
      let a = x[0..., 0..., ..<half], b = x[0..., 0..., half...]
      return concatenated([a * cos(angles) - b * sin(angles), b * cos(angles) + a * sin(angles)], axis: -1)
    }
    let w = { (name: String) in weights[name].asType(.float32) }
    let n = 9, rows = 4, heads = 4, kvHeads = 2, d = 8
    // `shift` moves every position by one: a wrong-position reference must differ clearly, so the
    // tolerance (float32 GPU matmuls may round through TF32) still discriminates the formula.
    func reference(shift: Int) -> MLXArray {
      let context = rms(matmul(features, w("fc.weight").transposed(1, 0)), w("hidden_norm.weight"))
      var h = w("embed_tokens.weight").take(MLXArray([Int32(anchor), 63, 63, 63]), axis: 0)
      for layer in 0 ..< 2 {
        let p = "layers.\(layer)."
        let x = rms(h, w(p + "input_layernorm.weight"))
        let project = { (input: MLXArray, name: String) in matmul(input, w(p + name).transposed(1, 0)) }
        var q = project(x, "self_attn.q_proj.weight").reshaped(rows, heads, d)
        let kAll = concatenated([project(context, "self_attn.k_proj.weight"), project(x, "self_attn.k_proj.weight")], axis: 0)
          .reshaped(n + rows, kvHeads, d)
        let vAll = concatenated([project(context, "self_attn.v_proj.weight"), project(x, "self_attn.v_proj.weight")], axis: 0)
          .reshaped(n + rows, kvHeads, d)
        q = rope(rms(q, w(p + "self_attn.q_norm.weight")), Array((n + shift) ..< (n + rows + shift)))
        let k = rope(rms(kAll, w(p + "self_attn.k_norm.weight")), Array(0 ..< (n + rows)))
        var outputs: [MLXArray] = []
        for head in 0 ..< heads {
          let kv = head / (heads / kvHeads)
          let scores = matmul(q[0..., head, 0...], k[0..., kv, 0...].transposed(1, 0)) / Float(d).squareRoot()
          outputs.append(matmul(softmax(scores, axis: -1), vAll[0..., kv, 0...]))
        }
        h = h + project(stacked(outputs, axis: 1).reshaped(rows, heads * d), "self_attn.o_proj.weight")
        let y = rms(h, w(p + "post_attention_layernorm.weight"))
        h = h + project(silu(project(y, "mlp.gate_proj.weight")) * project(y, "mlp.up_proj.weight"), "mlp.down_proj.weight")
      }
      return rms(h, w("norm.weight"))
    }
    let exact = reference(shift: 0), shifted = reference(shift: 1)
    let scale = Swift.max(Float(1), abs(exact).max().item(Float.self))
    let difference = abs(cached[0] - exact).max().item(Float.self) / scale
    let wrong = abs(cached[0] - shifted).max().item(Float.self) / scale
    #expect(difference < 5e-3, "relative max |cached - reference| = \(difference)")
    #expect(wrong > 10 * difference && wrong > 2e-2, "a one-position shift must be detectable: \(wrong)")
  }

  /// A random package drafting for the tiny target: greedy output equals plain decoding, statistics are
  /// recorded per round, and target and backbone stay aligned on verified positions.
  @Test func randomPackageKeepsGreedyIdentityThroughTheIterator() throws {
    let model = try NativeDFlashTests.targetModel()
    let configuration = try Self.configuration()
    let weights = try NativeDSparkDraftWeights(arrays: Self.randomArrays(configuration, seed: 4), configuration: configuration)
    for (index, prompt) in [Array(0 ..< 12).map { ($0 * 5 + 1) % 60 }, Array(0 ..< 21).map { ($0 * 11 + 2) % 60 }].enumerated() {
      let count = 24
      let expected = try NativeDFlashTests.plainGreedy(model, prompt: prompt, count: count)
      let target = try NativeDFlashMLXTarget(model: model, cache: try model.newCache(parameters: nil), layerIDs: [0, 2])
      let sink = NativeDSparkStatisticsSink()
      let estimator = NativeDSparkStepRateEstimator(initial: NativeDSparkTests.flatProfile)
      var iterator = try NativeDSparkIterator(prompt: prompt, target: target,
        backbone: NativeDSparkQwen3Backbone(weights: weights), head: weights.head, profile: NativeDSparkTests.flatProfile,
        maxTokens: count, prefillChunk: 5 + index, estimator: estimator)
      iterator.statisticsSink = sink
      var produced: [Int] = []
      while let token = iterator.next() { produced.append(token) }
      #expect(produced == expected, "prompt \(index)")
      #expect(sink.value.rounds > 0 && sink.value == iterator.statistics)
      #expect(iterator.targetOffset == iterator.backboneContextLength)
      let json = sink.value.json
      #expect(json["method"] as? String == "dspark")
    }
  }

  /// The package's own Markov head drafts with the checkpoint's W1 W2ᵀ bias and reads [h ; W1[x]].
  @Test func markovHeadUsesTheStoredFactorsAsPublished() throws {
    let configuration = try Self.configuration()
    let arrays = Self.randomArrays(configuration, seed: 5)
    let weights = try NativeDSparkDraftWeights(arrays: arrays, configuration: configuration)
    let w1 = arrays["markov_head.markov_w1.weight"]!.asType(.float32)
    let w2 = arrays["markov_head.markov_w2.weight"]!.asType(.float32)
    let expected = matmul(w1[9].reshaped(1, 4), w2.transposed(1, 0)).reshaped(64)
    let difference = abs(weights.head.bias(previous: 9) - expected).max().item(Float.self)
    #expect(difference < 1e-5)
    #expect(weights.head.confidenceWeights.dim(0) == 32 + 4)
  }
}
