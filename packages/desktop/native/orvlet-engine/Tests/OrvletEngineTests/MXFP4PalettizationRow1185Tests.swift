// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import MLXLLM
import MLXLMCommon
import MLXNN
import Testing
@testable import OrvletEngine

/// Tiny in-memory behavior coverage for MLX's fixed MXFP4 codebook path. A real downloaded-model
/// conversion, saved-folder reload, and generation remain separate acceptance gates.
@Suite(.serialized) struct MXFP4PalettizationRow1185Tests {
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

  @Test func parserKeepsMXFP4SeparateFromAffineAndCalibrationOptions() throws {
    let command = EngineMLXQuantizeCommand.parse
    let palette = try command(["--input", "/tmp/source", "--output", "/tmp/palette", "--mode", "mxfp4"])
    #expect(palette.mxfp4)
    #expect(palette.bits == nil)
    #expect(palette.oqLevel == nil)

    #expect(throws: CoreFailure.self) {
      try command(["--input", "/tmp/source", "--output", "/tmp/bad", "--mode", "mxfp4", "--bits", "4"])
    }
    #expect(throws: CoreFailure.self) {
      try command(["--input", "/tmp/source", "--output", "/tmp/bad", "--mode", "affine"])
    }
  }

  @Test func usesFourBitFP4CodebookAndReducesResidentParameterStorage() async throws {
    let model = try await tinyModel()
    let probe = MLXArray([Int32(1), 5, 9, 17])[.newAxis, .ellipsis]
    let before = model(probe, cache: nil)
    eval(before)
    let beforeBytes = model.parameters().flattened().reduce(0) { $0 + $1.1.nbytes }

    let count = try EngineMXFP4Palettizer.apply(to: model)
    let quantized = model.leafModules().flattened().compactMap { $0.1 as? any Quantized }
    let after = model(probe, cache: nil)
    eval(after)
    let afterBytes = model.parameters().flattened().reduce(0) { $0 + $1.1.nbytes }

    #expect(count > 0)
    #expect(quantized.count == count)
    #expect(quantized.allSatisfy { $0.bits == 4 && $0.groupSize == 32 && $0.mode == .mxfp4 })
    #expect(after.shape == before.shape)
    #expect(abs(before - after).max().item(Float.self) > 0)
    #expect(afterBytes < beforeBytes)
  }
}
