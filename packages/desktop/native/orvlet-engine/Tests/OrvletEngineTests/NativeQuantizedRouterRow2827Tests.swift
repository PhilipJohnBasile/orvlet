// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import MLXLLM
import MLXLMCommon
import MLXNN
import Testing
@testable import OrvletEngine

/// Row 2827: the engine keeps a 4-bit MoE model's quantized router (`mlp.gate`) quantized. Loads Qwen3.6-35B-A3B, counts the
/// router's resident bytes, swaps every router for its dequantized bf16 expansion, and compares bytes and greedy output.
/// Runs only with `ORVLET_ENGINE_TEST_QWEN36_FOLDER`.
@Suite(.serialized) struct NativeQuantizedRouterRow2827Tests {
  init() { MetalLibraryAnchor.register }

  private func greedy(_ model: any LanguageModel, steps: Int) throws -> [Int32] {
    let cache = try model.newCache(parameters: nil)
    let prompt: [Int32] = (0..<64).map { Int32(2000 + $0 * 7) }
    var out = model(LMInput.Text(tokens: MLXArray(prompt)[.newAxis]), cache: cache, state: nil)
    var tokens: [Int32] = []
    for _ in 0..<steps {
      let next = out.logits[0, -1].argMax().item(Int32.self)
      tokens.append(next)
      out = model(LMInput.Text(tokens: MLXArray([next])[.newAxis]), cache: cache, state: nil)
    }
    return tokens
  }

  @Test func routerStaysQuantizedAndMatchesItsDequantizedExpansion() async throws {
    guard let path = ProcessInfo.processInfo.environment["ORVLET_ENGINE_TEST_QWEN36_FOLDER"] else {
      print("skipped: set ORVLET_ENGINE_TEST_QWEN36_FOLDER"); return
    }
    let selected = try await LocalMLXModel.inspect(URL(fileURLWithPath: path))
    let context = try await LLMModelFactory.shared._load(
      configuration: selected.loadConfiguration.resolved, tokenizerLoader: NativeMLXTokenizerLoader())
    let model = context.model
    guard let module = model as? Module else { print("skipped: not a module"); return }
    let routers = module.namedModules().filter { $0.0.hasSuffix(".mlp.gate") }
    #expect(!routers.isEmpty)
    var quantizedBytes = 0, expandedBytes = 0, quantizedCount = 0
    for (_, router) in routers {
      if let q = router as? QuantizedLinear {
        quantizedCount += 1
        quantizedBytes += q.weight.nbytes + q.scales.nbytes + (q.biases?.nbytes ?? 0)
        expandedBytes += q.weight.dim(0) * q.scales.dim(1) * q.groupSize * 2
      }
    }
    #expect(quantizedCount == routers.count, "every router must stay quantized")
    let quantizedTokens = try greedy(model, steps: 24)
    let before = MLX.GPU.activeMemory
    var swaps: [(String, Module)] = []
    for (name, router) in routers {
      guard let q = router as? QuantizedLinear else { continue }
      let dense = dequantized(q.weight, scales: q.scales, biases: q.biases, groupSize: q.groupSize, bits: q.bits, mode: q.mode)
        .asType(.bfloat16)
      swaps.append((name, Linear(weight: dense, bias: nil)))
    }
    eval(swaps.compactMap { ($0.1 as? Linear)?.weight })
    let modules = Dictionary(module.namedModules(), uniquingKeysWith: { first, _ in first })
    for (name, replacement) in swaps {
      guard let parent = modules[String(name.dropLast(".gate".count))] else { continue }
      parent.update(modules: ModuleChildren(values: ["gate": .value(replacement)]))
    }
    let expandedTokens = try greedy(model, steps: 24)
    print("[row 2827] routers \(routers.count): quantized \(quantizedBytes) B vs bf16 expansion \(expandedBytes) B per decode step "
      + "(saved \(expandedBytes - quantizedBytes) B); greedy identical: \(quantizedTokens == expandedTokens); active before swap \(before)")
    #expect(quantizedTokens == expandedTokens)
    #expect(quantizedBytes < expandedBytes)
  }
}
