// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import MLXLLM
import MLXLMCommon
import MLXNN
import Testing
@testable import OrvletEngine

/// Banded sliding-window prefill (row 2176) and the kernel's causal mode for full-attention prefill (row 2179); see
/// specs/orvlet-engine-flint-prefill-row-2176.md. Small-model tests run anywhere; real-weight tests are opt-in
/// (`ORVLET_ENGINE_TEST_FLINT_FOLDER`).
@Suite(.serialized) struct NativeFlintPrefillRows2176And2179Tests {
  init() { MetalLibraryAnchor.register }

  static func smallModel() throws -> NativeFlintModel {
    MLXRandom.seed(21)
    let data = try NativeFlintArchitectureRow2036Tests.data(["head_dim": 64, "hidden_size": 128, "num_attention_heads": 4,
      "num_key_value_heads": 2, "vocab_size": 256, "num_hidden_layers": 4, "sliding_window": 6, "kv_group_size": 64,
      "moe_intermediate_size": 32, "shared_expert_intermediate_size": 32, "intermediate_size": 64])
    let model = NativeFlintModel(try NativeFlintConfiguration(data: data))
    var randomized: [String: MLXArray] = [:]
    for (key, value) in model.parameters().flattened() {
      guard !key.hasPrefix("model.embed_tokens") else { randomized[key] = value; continue }
      let scale: Float = key.hasSuffix("norm.weight") ? 0 : (key.hasSuffix("gate.weight") ? 0.8 : 0.12)
      randomized[key] = value + MLXRandom.normal(value.shape) * scale
    }
    try model.update(parameters: ModuleParameters.unflattened(randomized), verify: [])
    model.quantizesFullAttentionKV = false
    eval(model)
    return model
  }

  /// Logits of every position when `tokens` are fed in chunks of `chunk`, then three single tokens.
  static func logits(_ model: NativeFlintModel, tokens: [Int32], chunk: Int) throws -> [MLXArray] {
    let cache = try model.newCache(parameters: nil)
    var out: [MLXArray] = []
    var position = 0
    while position < tokens.count {
      let end = min(tokens.count, position + chunk)
      out.append(model(MLXArray(Array(tokens[position..<end]))[.newAxis, .ellipsis], cache: cache)[0].asType(.float32))
      position = end
    }
    for token in [5, 77, 140] as [Int32] { out.append(model(MLXArray([token])[.newAxis, .ellipsis], cache: cache)[0].asType(.float32)) }
    eval(out)
    return out
  }

  @Test func bandedSlidingPrefillMatchesTheDenselyMaskedFormOnASmallModel() throws {
    let model = try Self.smallModel()
    let tokens = (0..<61).map { Int32(($0 * 53 + 7) % 256) }
    for (chunk, block) in [(40, 8), (23, 5), (61, 16), (13, 4)] {
      model.options.bandedWindowPrefill = false
      let dense = try Self.logits(model, tokens: tokens, chunk: chunk)
      model.options.bandedWindowPrefill = true
      model.options.bandBlock = block
      model.options.bandedMinimumQueries = 0
      let banded = try Self.logits(model, tokens: tokens, chunk: chunk)
      for (index, pair) in zip(dense, banded).enumerated() {
        let difference = abs(pair.0 - pair.1).max().item(Float.self)
        #expect(difference <= 1e-3 * max(1, abs(pair.0).max().item(Float.self)), "chunk \(chunk) block \(block) piece \(index): \(difference)")
      }
    }
  }

  @Test func theKernelCausalModeMatchesAnExplicitMaskOnASmallModel() throws {
    let model = try Self.smallModel()
    let tokens = (0..<50).map { Int32(($0 * 37 + 11) % 256) }
    for chunk in [50, 17, 9] {
      model.options.explicitFullMask = true
      let explicit = try Self.logits(model, tokens: tokens, chunk: chunk)
      model.options.explicitFullMask = false
      let causal = try Self.logits(model, tokens: tokens, chunk: chunk)
      for (index, pair) in zip(explicit, causal).enumerated() {
        #expect(abs(pair.0 - pair.1).max().item(Float.self) <= 1e-3, "chunk \(chunk) piece \(index)")
      }
    }
  }

  @Test func fullLayersAskTheKernelForItsCausalMode() throws {
    let cache = KVCacheSimple()
    #expect({ if case .causal = makeAttentionMask(n: 8, cache: cache, windowSize: nil) { return true } else { return false } }())
    _ = cache.update(keys: MLXArray.zeros([1, 1, 8, 4]), values: MLXArray.zeros([1, 1, 8, 4]))
    #expect({ if case .causal = makeAttentionMask(n: 8, cache: cache, windowSize: nil) { return true } else { return false } }(), "with a prefix too")
    let mixed = NativeFlintMixedKVCache(groupSize: 32, keyBits: 8, valueBits: 8)
    #expect({ if case .causal = mixed.makeMask(n: 8, windowSize: nil, returnArray: false) { return true } else { return false } }())
  }

  // MARK: Real weights

  static func prompt(_ context: ModelContext, tokens: Int) -> [Int32] {
    let paragraph = (0..<20).map { "Entry \($0): the harbour log lists crates, tides and weather for day \($0 * 7 + 3), with nothing unusual to report." }.joined(separator: " ") + "\n"
    let ids = context.tokenizer.encode(text: paragraph, addSpecialTokens: false).map(Int32.init)
    var out: [Int32] = []
    while out.count < tokens { out += ids }
    return Array(out.prefix(tokens))
  }

  @Test(.enabled(if: NativeFlintLongContextRow2037Tests.folder != nil), .flintCheckpoint)
  func aThirtyTwoKPromptIsFasterBandedAndMatchesTheDenseMask() async throws {
    let directory = URL(fileURLWithPath: try #require(NativeFlintLongContextRow2037Tests.folder))
    await NativeQwenArchitectureRegistration.register()
    let container = try await LLMModelFactory.shared.loadContainer(from: directory, using: NativeMLXTokenizerLoader())
    let (summary, relative, speedup): (String, Float, Double) = try await container.perform { context in
      let model = try #require(context.model as? NativeFlintModel)
      model.quantizesFullAttentionKV = false
      let prompt = Self.prompt(context, tokens: 32_768)
      func prefill(banded: Bool, chunk: Int) throws -> (seconds: Double, logits: MLXArray) {
        model.options.bandedWindowPrefill = banded
        let cache = try model.newCache(parameters: nil)
        var last = MLXArray(0)
        let start = Date()
        var position = 0
        while position < prompt.count {
          let end = min(prompt.count, position + chunk)
          last = model(MLXArray(Array(prompt[position..<end]))[.newAxis, .ellipsis], cache: cache)[0, -1].asType(.float32)
          eval(last)
          eval(cache.flatMap { $0.innerState() })
          position = end
        }
        return (Date().timeIntervalSince(start), last)
      }
      _ = try prefill(banded: true, chunk: 2048)  // warm the kernels
      // Chunks of 2,048 are the Engine's largest: banded stays off there (the fused kernel is as fast). Longer chunks, as a
      // cache-less or single-shot prefill uses, are where the dense mask computes tiles outside the window.
      model.options.bandedMinimumQueries = 2048
      let at2048 = try prefill(banded: true, chunk: 2048)
      model.options.bandedMinimumQueries = 0
      model.options.bandBlock = 512
      let dense = try prefill(banded: false, chunk: 8192), banded = try prefill(banded: true, chunk: 8192)
      let relative = (abs(dense.logits - banded.logits).max() / (abs(dense.logits).max() + 1e-6)).item(Float.self)
      let sameTop = argMax(dense.logits, axis: -1).item(Int.self) == argMax(banded.logits, axis: -1).item(Int.self)
      model.options.bandedMinimumQueries = 2048
      return ("chunk 8192: dense \(String(format: "%.1f", dense.seconds)) s, banded \(String(format: "%.1f", banded.seconds)) s, same top token \(sameTop); chunk 2048 (default threshold keeps dense) \(String(format: "%.1f", at2048.seconds)) s", relative, dense.seconds / banded.seconds)
    }
    print("FLINT_BANDED \(summary), logits relative difference \(relative), speedup \(speedup)")
    #expect(relative < 0.05, "logits differ by \(relative)")
    #expect(speedup > 1.0, "banded prefill must be faster: \(summary)")
  }

  @Test(.enabled(if: NativeFlintLongContextRow2037Tests.folder != nil), .flintCheckpoint)
  func fullLayerPrefillLogitsAreIdenticalWithTheCausalModeAndAnExplicitMask() async throws {
    let directory = URL(fileURLWithPath: try #require(NativeFlintLongContextRow2037Tests.folder))
    await NativeQwenArchitectureRegistration.register()
    let container = try await LLMModelFactory.shared.loadContainer(from: directory, using: NativeMLXTokenizerLoader())
    let (difference, sameTop): (Float, Bool) = try await container.perform { context in
      let model = try #require(context.model as? NativeFlintModel)
      model.quantizesFullAttentionKV = false
      let prompt = Self.prompt(context, tokens: 3000)
      func last(explicit: Bool) throws -> MLXArray {
        model.options.explicitFullMask = explicit
        let cache = try model.newCache(parameters: nil)
        var out = MLXArray(0)
        var position = 0
        while position < prompt.count {
          let end = min(prompt.count, position + 512)
          out = model(MLXArray(Array(prompt[position..<end]))[.newAxis, .ellipsis], cache: cache)[0, -1].asType(.float32)
          eval(out)
          position = end
        }
        return out
      }
      let explicit = try last(explicit: true), causal = try last(explicit: false)
      model.options.explicitFullMask = false
      return (abs(explicit - causal).max().item(Float.self), argMax(explicit, axis: -1).item(Int.self) == argMax(causal, axis: -1).item(Int.self))
    }
    print("FLINT_CAUSAL max logit difference \(difference), same top token \(sameTop)")
    #expect(sameTop && difference < 0.25, "max logit difference \(difference)")
  }
}
