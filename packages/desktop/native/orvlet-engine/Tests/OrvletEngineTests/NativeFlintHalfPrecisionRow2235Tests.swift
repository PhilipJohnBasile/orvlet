// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import MLXLMCommon
import MLXNN
import Testing
@testable import OrvletEngine

/// fp16 activation overflow guard (specs/orvlet-engine-flint-fp16-row-2235.md). The cast test runs anywhere; the real-weight
/// comparison is opt-in (`ORVLET_ENGINE_TEST_FLINT_FOLDER`).
@Suite(.serialized) struct NativeFlintHalfPrecisionRow2235Tests {
  init() { MetalLibraryAnchor.register }

  @Test func halfPrecisionTensorsLoadAsBfloat16AndTheSinksAsFloat32() throws {
    let model = NativeFlintModel(try NativeFlintConfiguration(data: NativeFlintArchitectureRow2036Tests.data()))
    let out = model.sanitize(weights: [
      "model.layers.1.input_layernorm.weight": MLXArray.ones([64], dtype: .float16),
      "model.layers.1.self_attn.k_norm.weight": MLXArray.ones([64], dtype: .float16),
      "model.layers.1.self_attn.softmax_offset": MLXArray.ones([4], dtype: .float16),
      "model.layers.1.self_attn.q_proj.weight": MLXArray.zeros([4, 8], dtype: .uint32),
    ])
    #expect(out["model.layers.1.input_layernorm.weight"]?.dtype == .bfloat16)
    #expect(out["model.layers.1.self_attn.k_norm.weight"]?.dtype == .bfloat16)
    #expect(out["model.layers.1.self_attn.softmax_offset"]?.dtype == .float32)
    #expect(out["model.layers.1.self_attn.q_proj.weight"]?.dtype == .uint32)
    model.castsHalfPrecisionWeights = false
    #expect(model.sanitize(weights: ["model.layers.1.input_layernorm.weight": MLXArray.ones([64], dtype: .float16)])["model.layers.1.input_layernorm.weight"]?.dtype == .float16)
  }

  /// The real checkpoint with its half-precision tensors as float16: guarded it gives finite logits; unguarded (float16
  /// activations) the same prompts overflow. Reported either way; the guarded result is asserted.
  @Test(.enabled(if: NativeFlintLongContextRow2037Tests.folder != nil), .flintCheckpoint)
  func aFloat16BuildOfTheRealWeightsIsFiniteWithTheGuard() async throws {
    let directory = URL(fileURLWithPath: try #require(NativeFlintLongContextRow2037Tests.folder))
    let configuration = try NativeFlintConfiguration(data: Data(contentsOf: directory.appendingPathComponent("config.json")))
    var tensors: [String: MLXArray] = [:]
    for shard in try FileManager.default.contentsOfDirectory(at: directory, includingPropertiesForKeys: nil)
      .filter({ $0.lastPathComponent.hasPrefix("model-") && $0.pathExtension == "safetensors" }) {
      for (key, value) in try loadArrays(url: shard) { tensors[key] = value.dtype == .bfloat16 ? value.asType(.float16) : value }
    }
    let tokenizer = try await NativeMLXTokenizerLoader().load(from: directory)
    let texts = [
      "<|user|>Write a Python function that merges overlapping intervals and explain its complexity.<|assistant|>",
      "<|user|>Summarize the causes of the French Revolution in three paragraphs.<|assistant|>",
      "def fibonacci(n):\n    if n < 2:\n        return n\n    return fibonacci(n - 1) + fibonacci(n - 2)\n\nfor i in range(30):\n    print(fibonacci(i))\n",
      String(repeating: "The quick brown fox jumps over the lazy dog. 0123456789 !!!! ???? ", count: 40),
      "<|user|>" + String(repeating: "import os, sys, json, re, math, random, itertools, functools\n", count: 60) + "Fix the bug.<|assistant|>",
    ]
    var prompts: [[Int32]] = [[630, 6963, 297, 9865, 332], Array((0..<400).map { Int32(($0 * 7919 + 13) % 100_000 + 200) })]
    for text in texts { prompts.append(tokenizer.encode(text: text, addSpecialTokens: false).map(Int32.init)) }
    var report: [String] = []
    for guarded in [true, false] {
      let model = NativeFlintModel(configuration)
      model.quantizesFullAttentionKV = false
      model.castsHalfPrecisionWeights = guarded
      let prepared = model.sanitize(weights: tensors)
      try model.update(parameters: ModuleParameters.unflattened(prepared), verify: [.all])
      eval(model)
      var finite: [Bool] = []
      for prompt in prompts {
        let cache = try model.newCache(parameters: nil)
        var logits = MLXArray(0)
        var position = 0
        while position < prompt.count {
          let end = min(prompt.count, position + 512)
          logits = model(MLXArray(Array(prompt[position..<end]))[.newAxis, .ellipsis], cache: cache)
          eval(logits)
          position = end
        }
        finite.append(isFinite(logits[0, -1].asType(.float32)).all().item(Bool.self))
      }
      report.append("guarded=\(guarded) finite per prompt \(finite)")
      if guarded { #expect(finite.allSatisfy { $0 }, "the guarded float16 build must give finite logits: \(finite)") }
      else { #expect(finite.contains(false), "the unguarded float16 baseline is expected to overflow on some prompt: \(finite)") }
    }
    print("FLINT_FP16 \(report)")
  }
}
