// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import MLXLLM
import MLXLMCommon
import MLXNN
import Testing
@testable import OrvletEngine

/// oQ's source-level path: validated CLI choices and calibration inference against a tiny in-memory
/// text model. Real model conversion, reload, and generation remain a separate runtime gate.
@Suite(.serialized) struct OQQuantizationTests {
  init() { MetalLibraryAnchor.register }

  private let tinyQwen3 = Data(#"""
    {"model_type":"qwen3","hidden_size":64,"num_hidden_layers":2,"intermediate_size":128,
     "num_attention_heads":2,"num_key_value_heads":1,"head_dim":32,"rms_norm_eps":1e-6,"vocab_size":96,
     "rope_theta":10000,"tie_word_embeddings":true,"max_position_embeddings":512}
    """#.utf8)

  private func tinyModel() async throws -> any LanguageModel {
    let model = try await LLMTypeRegistry.shared.createModel(configuration: tinyQwen3, modelType: "qwen3")
    eval(model)
    return model
  }

  @Test func oQLevelsAreSeparateFromUniformQuantizationArguments() throws {
    let quantize = EngineMLXQuantizeCommand.parse
    let oq = try quantize(["--input", "/tmp/source", "--output", "/tmp/oq4", "--oq-level", "4"])
    #expect(oq.oqLevel == .oq4)
    #expect(oq.bits == nil)
    #expect(oq.groupSize == 64)

    let uniform = try quantize(["--input", "/tmp/source", "--output", "/tmp/q4", "--bits", "4", "--group-size", "32"])
    #expect(uniform.oqLevel == nil)
    #expect(uniform.bits == 4)
    #expect(uniform.groupSize == 32)

    #expect(throws: CoreFailure.self) {
      try quantize(["--input", "/tmp/source", "--output", "/tmp/bad", "--oq-level", "4", "--bits", "4"])
    }
    #expect(throws: CoreFailure.self) {
      try quantize(["--input", "/tmp/source", "--output", "/tmp/bad", "--oq-level", "8"])
    }

    let mxfp4 = try quantize(["--input", "/tmp/source", "--output", "/tmp/mxfp4", "--mode", "mxfp4"])
    #expect(mxfp4.mxfp4)
    #expect(mxfp4.bits == nil)
    let jang = try quantize(["--input", "/tmp/source", "--output", "/tmp/jang", "--jang-profile", "JANG_2L"])
    #expect(jang.jangProfile == .jang2L)
    #expect(jang.bits == nil)
    #expect(throws: CoreFailure.self) {
      try quantize(["--input", "/tmp/source", "--output", "/tmp/bad", "--mode", "mxfp4", "--jang-profile", "JANG_2L"])
    }
    #expect(throws: CoreFailure.self) {
      try quantize(["--input", "/tmp/source", "--output", "/tmp/bad", "--jang-profile", "unknown"])
    }
  }

  @Test func replacingOnlyALaterLayerLeavesEarlierLayersUntouched() async throws {
    let model = try await tinyModel()
    let leaves = Dictionary(model.leafModules().flattened(), uniquingKeysWith: { first, _ in first })
    let target = "model.layers.1.self_attn.q_proj"
    let untouched = "model.layers.0.self_attn.q_proj"
    let original = try #require(leaves[target] as? Linear)
    let replacement = try #require(quantizeSingle(layer: original, groupSize: 64, bits: 4, mode: .affine))
    try EngineOQQuantizer.replaceModules(in: model, [(target, replacement)])
    let after = Dictionary(model.leafModules().flattened(), uniquingKeysWith: { first, _ in first })
    #expect(after[target] is Quantized)
    #expect(after[untouched] === leaves[untouched])
    #expect(throws: CoreFailure.self) { try EngineOQQuantizer.replaceModules(in: model, [("model.layers.0", replacement)]) }
  }

  @Test func float16ModelsCalibrateWithFiniteScores() async throws {
    let model = try await tinyModel()
    let probe = MLXArray([Int32(1), 5, 9, 17])[.newAxis, .ellipsis]
    let baseMaximum = abs(model(probe, cache: nil)[0, -1]).max().item(Float.self)
    // Tied embeddings: scaling them scales the logits (RMSNorm removes the input scale). Aim for
    // logits near 250: their squares are finite in float16, but a vocabulary sum is not, and a 2-bit
    // embedding moves them far enough that a float16 error sum overflows as well (inf/inf).
    let factor = 250 / max(baseMaximum, 1e-3)
    let scaled = model.parameters().flattened().map { key, value in
      (key, (key == "model.embed_tokens.weight" ? value * factor : value).asType(.float16))
    }
    try model.update(parameters: ModuleParameters.unflattened(scaled), verify: .none)
    let logits = model(probe, cache: nil)[0, -1]
    try #require(logits.dtype == .float16)
    try #require(!logits.square().mean().item(Float.self).isFinite, "the fixture must overflow a float16 score")
    let result = try EngineOQQuantizer.quantize(model: model,
      tokenSequences: [[1, 5, 9, 17], [2, 7, 13], [3, 11, 19, 23], [4, 8, 16]], level: .oq2)
    #expect(result.sensitivityGroups > 0 && result.effectiveBitsPerWeight.isFinite)
  }

  @Test func calibrationMeasuresTheModelAndProducesBudgetedMixedPrecisionWeights() async throws {
    let model = try await tinyModel()
    let probe = MLXArray([Int32(1), 5, 9, 17])[.newAxis, .ellipsis]
    let before = model(probe, cache: nil)
    eval(before)

    let result = try EngineOQQuantizer.quantize(model: model,
      tokenSequences: [[1, 5, 9, 17], [2, 7, 13], [3, 11, 19, 23], [4, 8, 16]], level: .oq2)

    let after = model(probe, cache: nil)
    eval(after)
    #expect(result.sensitivityGroups > 0)
    #expect(result.quantizedLayers > 0)
    #expect(result.quantizedWeights > 0)
    #expect(result.effectiveBitsPerWeight <= result.hardCapBitsPerWeight)
    #expect(result.targetBitsPerWeight <= result.hardCapBitsPerWeight)
    #expect(result.perLayerBits.values.allSatisfy { [2, 3, 4, 5, 6, 8].contains($0) })
    #expect(result.weightsByBits.values.reduce(0, +) == result.quantizedWeights)
    let boostedWeights = result.weightsByBits.filter { $0.key != result.level.baseBits }.values.reduce(0, +)
    #expect((result.weightsByBits[result.level.baseBits] ?? 0) + boostedWeights == result.quantizedWeights)
    #expect(abs(before - after).max().item(Float.self) > 0)
    #expect(model.leafModules().flattened().contains { $0.1 is Quantized })
  }
}
