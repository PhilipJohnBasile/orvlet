// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import MLXLLM
import MLXLMCommon
import MLXNN
import Testing
@testable import OrvletEngine

/// Partial quantization (specs/orvlet-engine-partial-quantization.md): selecting only some entries of
/// a module array must quantize exactly those entries, where MLXNN's root update raises (and its
/// non-throwing `quantize(model:…)` crashes the process through `try!`).
@Suite(.serialized) struct EnginePartialQuantizationTests {
  init() { MetalLibraryAnchor.register }

  private let tinyQwen3 = Data(#"""
    {"model_type":"qwen3","hidden_size":64,"num_hidden_layers":2,"intermediate_size":128,
     "num_attention_heads":2,"num_key_value_heads":1,"head_dim":32,"rms_norm_eps":1e-6,"vocab_size":96,
     "rope_theta":10000,"tie_word_embeddings":true,"max_position_embeddings":512}
    """#.utf8)

  private func tinyModel() async throws -> any LanguageModel {
    MLXRandom.seed(11)
    let model = try await LLMTypeRegistry.shared.createModel(configuration: tinyQwen3, modelType: "qwen3")
    eval(model)
    return model
  }

  /// Array-held leaves whose first entry the group size does not divide.
  final class Stack: Module {
    @ModuleInfo var items: [Linear]
    override init() {
      _items.wrappedValue = [Linear(30, 64), Linear(64, 64), Linear(64, 64)]
      super.init()
    }
  }

  private func leaves(_ model: Module) -> [String: Module] {
    Dictionary(model.leafModules().flattened(), uniquingKeysWith: { first, _ in first })
  }

  @Test func theRootUpdateMLXNNUsesRejectsASelectionThatSkipsTheFirstLayer() async throws {
    let model = try await tinyModel()
    let target = "model.layers.1.self_attn.q_proj"
    let layer = try #require(leaves(model)[target])
    let replacement = try #require(quantizeSingle(layer: layer, groupSize: 64, bits: 4, mode: .affine))
    // The exact tree `MLXNN.quantize(model:…)` hands to the non-throwing `update(modules:)` (a `try!`).
    #expect(throws: (any Error).self) {
      try model.update(modules: ModuleChildren.unflattened([(target, replacement)]), verify: .none)
    }
  }

  @Test func selectingOnlyALaterLayerQuantizesExactlyThatLayer() async throws {
    let model = try await tinyModel()
    let before = leaves(model)
    let count = try EnginePartialQuantization.quantize(model: model, filter: { path, module in
      path.hasPrefix("model.layers.1.") && module is Linear ? (groupSize: 64, bits: 4, mode: .affine) : nil
    })
    let after = leaves(model)
    let selected = before.keys.filter { $0.hasPrefix("model.layers.1.") && before[$0] is Linear }
    #expect(count == selected.count && count > 0)
    for (path, module) in after {
      if selected.contains(path) {
        #expect(module is Quantized, "\(path)")
      } else {
        #expect(module === before[path], "\(path) must stay the same module")
      }
    }
    let logits = model(MLXArray([Int32(1), 5, 9])[.newAxis, .ellipsis], cache: nil)
    #expect(all(isFinite(logits)).item(Bool.self))
  }

  @Test func selectingOnlyTheFirstLayerLeavesLaterLayersUntouched() async throws {
    let model = try await tinyModel()
    let before = leaves(model)
    let count = try EnginePartialQuantization.quantize(model: model, groupSize: 64, bits: 8, mode: .affine) { path, module in
      path.hasPrefix("model.layers.0.mlp.") && module is Linear
    }
    #expect(count == 3)
    let after = leaves(model)
    #expect(after["model.layers.0.mlp.up_proj"] is Quantized)
    #expect(after["model.layers.1.mlp.up_proj"] === before["model.layers.1.mlp.up_proj"])
    #expect(after["model.layers.0.self_attn.q_proj"] === before["model.layers.0.self_attn.q_proj"])
  }

  @Test func arrayHeldLeavesKeepTheirUnselectedNeighbours() throws {
    let stack = Stack()
    eval(stack)
    let before = stack.items
    // `items.0` (30 inputs) is not divisible by 64: the product filters skip it, which MLXNN's single
    // root update cannot express.
    let count = try EnginePartialQuantization.quantize(model: stack, groupSize: 64, bits: 4, mode: .affine) { _, module in
      (module as? Linear).map { $0.weight.dim(-1) % 64 == 0 } ?? false
    }
    #expect(count == 2)
    #expect(stack.items.count == 3)
    #expect(stack.items[0] === before[0])
    #expect(stack.items[1] is Quantized && stack.items[2] is Quantized)
  }

  @Test func theInSituLoaderQuantizesAPartialArrayInsteadOfCrashing() throws {
    let stack = Stack()
    eval(stack)
    let realized = try NativeInSituQuantization.realize(stack, quantization: NativeInSituQuantization(bits: 4), sourceBytes: 0)
    let report = try #require(realized)
    #expect(report.quantizedLayers == 2)
    #expect(!(stack.items[0] is Quantized))
  }

  @Test func aPathThatIsNotALayerIsRefusedWithAnError() throws {
    let stack = Stack()
    let replacement = Linear(64, 64)
    #expect(throws: CoreFailure.self) { try EnginePartialQuantization.replace(in: stack, [("items.7", replacement)]) }
    #expect(throws: CoreFailure.self) { try EnginePartialQuantization.replace(in: stack, [("missing.child", replacement)]) }
  }
}
