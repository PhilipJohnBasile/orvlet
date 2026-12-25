// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import MLXLLM
import MLXLMCommon
import MLXNN
import Testing
@testable import OrvletEngine

/// Row 2205 mechanisms (specs/dflash2-speculation.md, "Thinking requests" and "Flint targets
/// verify per row"): a Flint verify block through the DFlash target adapter is bitwise the
/// sequential one-token forwards plain decoding runs, the resident kernel suspension balances,
/// and thinking admission refuses every shape that needs in-loop reasoning forcing. The real
/// published pair is proven by NativeFlintDFlash2Row2205RealTests.
@Suite(.serialized)
struct NativeFlintDFlash2Row2205Tests {
  init() { MetalLibraryAnchor.register }

  private static func model(quantizedKV: Bool) throws -> NativeFlintModel {
    let config = try NativeFlintConfiguration(data: NativeFlintArchitectureRow2036Tests.data([
      "head_dim": 64, "hidden_size": 128, "num_attention_heads": 4, "num_key_value_heads": 2,
      "vocab_size": 256, "num_hidden_layers": 4, "sliding_window": 64,
      "moe_intermediate_size": 64, "shared_expert_intermediate_size": 64, "intermediate_size": 128]))
    MLXRandom.seed(2205)
    let model = NativeFlintModel(config)
    model.quantizesFullAttentionKV = quantizedKV
    eval(model.parameters())
    return model
  }

  @Test(arguments: [false, true])
  func aFlintVerifyBlockIsBitwiseTheSequentialOneTokenForwards(quantizedKV: Bool) throws {
    let model = try Self.model(quantizedKV: quantizedKV)
    let prompt = (0 ..< 11).map { ($0 * 31 + 7) % 250 + 1 }
    let block = [41, 97, 12, 208, 63, 150]
    func prefilled() throws -> [KVCache] {
      let cache = try model.newCache(parameters: nil)
      eval(model(MLXArray(prompt.map(Int32.init))[.newAxis, .ellipsis], cache: cache))
      return cache
    }
    let adapterCache = try prefilled()
    let plainCache = try prefilled()
    let adapter = try NativeDFlashMLXTarget(model: model, cache: adapterCache, layerIDs: [0, 2])
    let (logits, features) = try adapter.forward(block)
    #expect(logits.shape == [block.count, 256])
    #expect(features?.shape == [block.count, 2 * 128])
    var plainRows: [[Float]] = []
    for token in block {
      let row = model(MLXArray([Int32(token)])[.newAxis, .ellipsis], cache: plainCache)[0, -1].asType(.float32)
      eval(row)
      plainRows.append(row.asArray(Float.self))
    }
    let adapterRows = logits.asType(.float32).asArray(Float.self)
    for (index, plain) in plainRows.enumerated() {
      #expect(Array(adapterRows[(index * 256) ..< ((index + 1) * 256)]) == plain,
        "row \(index) differs from the one-token forward (quantizedKV=\(quantizedKV))")
    }
    // Rollback to three kept rows leaves both cache sets indistinguishable for the next token.
    try adapter.rollback(keeping: 3)
    let keptPlain = try prefilled()
    for token in block.prefix(3) { eval(model(MLXArray([Int32(token)])[.newAxis, .ellipsis], cache: keptPlain)) }
    let nextAdapter = try adapter.forward([77]).logits[0].asType(.float32)
    let nextPlain = model(MLXArray([Int32(77)])[.newAxis, .ellipsis], cache: keptPlain)[0, -1].asType(.float32)
    eval(nextAdapter, nextPlain)
    #expect(nextAdapter.asArray(Float.self) == nextPlain.asArray(Float.self))
  }

  @Test func megakernelSuspensionBalancesAcrossNestedHolders() throws {
    let model = try Self.model(quantizedKV: false)
    #expect(!model.megakernelSuspended)
    model.suspendMegakernel()
    model.suspendMegakernel()
    model.resumeMegakernel()
    #expect(model.megakernelSuspended)
    model.resumeMegakernel()
    #expect(!model.megakernelSuspended)
    model.resumeMegakernel()
    #expect(!model.megakernelSuspended)
  }

  @Test func theAdapterSuspendsTheKernelForItsLifetime() throws {
    let model = try Self.model(quantizedKV: true)
    #expect(!model.megakernelSuspended)
    do {
      let cache = try model.newCache(parameters: nil)
      let adapter = try NativeDFlashMLXTarget(model: model, cache: cache, layerIDs: [1])
      #expect(model.megakernelSuspended)
      _ = adapter.offset
    }
    #expect(!model.megakernelSuspended)
  }

  private func thinkingRequest() -> LocalInferenceRequest {
    var request = LocalInferenceRequest(messages: [.init(role: .user, content: "hi")], tools: [],
      toolChoice: .none, parallelTools: false, maxTokens: 32, temperature: 0)
    request.thinking = true
    return request
  }

  @Test func thinkingAdmissionAcceptsOnlyUnforcedPlainTextShapes() {
    let plain = thinkingRequest()
    #expect(NativeDFlashGeneration.accepts(plain))
    #expect(!NativeSpeculativeGeneration.acceptsPlainText(plain), "the generic draft path still refuses thinking")
    var budget = plain; budget.thinkingBudget = 128
    #expect(!NativeDFlashGeneration.accepts(budget))
    var reserve = plain; reserve.thinkingReserve = 64
    #expect(!NativeDFlashGeneration.accepts(reserve))
    var loop = plain; loop.reasoningLoop = .stop
    #expect(!NativeDFlashGeneration.accepts(loop))
    var guarded = plain; guarded.loopGuard = true
    #expect(!NativeDFlashGeneration.accepts(guarded))
    var formatted = plain; formatted.responseFormat = .jsonObject
    #expect(!NativeDFlashGeneration.accepts(formatted))
    #expect(!NativeDFlashGeneration.accepts(plain, defaultThinkingBudget: 512))
    var tool = LocalInferenceRequest(messages: [.init(role: .user, content: "hi")],
      tools: [.init(name: "lookup", description: "looks up", parameters: Data("{}".utf8))],
      toolChoice: .auto, parallelTools: false, maxTokens: 32, temperature: 0)
    tool.thinking = true
    #expect(tool.needsToolProtocol)
    #expect(NativeDFlashGeneration.accepts(tool), "unforced tool-protocol thinking is admitted with ToolCallConstraint")
    var forcedTool = tool; forcedTool.thinkingBudget = 128
    #expect(!NativeDFlashGeneration.accepts(forcedTool), "forced tool-protocol thinking stays on the plain path")
    #expect(!NativeDFlashGeneration.accepts(tool, defaultThinkingBudget: 512))
  }

  private static func quantizedFlintModel(layers: Int = 6, hiddenSize: Int = 512, quantizedKV: Bool) throws -> NativeFlintModel {
    let layerTypes = (0..<layers).map { $0 % 3 == 0 ? "full_attention" : "sliding_attention" }
    let noRope = layerTypes.indices.filter { layerTypes[$0] == "full_attention" }
    let config = try NativeFlintConfiguration(data: NativeFlintArchitectureRow2036Tests.data([
      "head_dim": 64, "hidden_size": hiddenSize, "num_attention_heads": 8, "num_key_value_heads": 2,
      "vocab_size": 512, "num_hidden_layers": layers, "sliding_window": 128,
      "layer_types": layerTypes, "no_rope_layer_indices": noRope,
      "mlp_only_layers": [0], "num_experts": 8, "num_experts_per_tok": 2,
      "moe_intermediate_size": 512, "shared_expert_intermediate_size": 512, "intermediate_size": 1024]))
    MLXRandom.seed(2205_4)
    let model = NativeFlintModel(config)
    model.quantizesFullAttentionKV = quantizedKV
    model.update(parameters: model.parameters().mapValues { $0.dtype.isFloatingPoint ? $0.asType(.bfloat16) : $0 })
    eval(model.parameters())
    quantize(model: model, groupSize: 64, bits: 4)
    eval(model.parameters())
    return model
  }

  @Test(arguments: [false, true])
  func quantizedFlintSinglePassVerifyIsBitwiseIdenticalAndActivatesWithoutForceEnable(quantizedKV: Bool) throws {
    let model = try Self.quantizedFlintModel(layers: 6, hiddenSize: 512, quantizedKV: quantizedKV)
    let installReceipt = try #require(try MLXRowExactQuantizedMatvec.install(
      on: model, rows: MLXRowExactQuantizedMatvec.maximumRows, maximumRows: 32, autotuner: nil))
    #expect(installReceipt.unsupported == 0 && installReceipt.layers > 0)

    let prompt = (0..<16).map { ($0 * 41 + 7) % 511 }
    let block = [13, 97, 204, 311, 45, 188, 250, 7]
    func prefilled() throws -> [KVCache] {
      let cache = try model.newCache(parameters: nil)
      _ = MLXRowExactQuantizedMatvec.$isPrefill.withValue(true) {
        model(MLXArray(prompt.map(Int32.init))[.newAxis, .ellipsis], cache: cache)
      }
      eval(cache.flatMap(\.state))
      return cache
    }
    let adapterCache = try prefilled()
    let plainCache = try prefilled()
    let adapter = try NativeDFlashMLXTarget(model: model, cache: adapterCache, layerIDs: [1, 4])
    let (logits, features) = try adapter.forward(block)
    #expect(logits.shape == [block.count, 512])
    #expect(features?.shape == [block.count, 2 * 512])

    var plainRows: [[Float]] = []
    for token in block {
      let row = model(MLXArray([Int32(token)])[.newAxis, .ellipsis], cache: plainCache)[0, -1].asType(.float32)
      eval(row)
      plainRows.append(row.asArray(Float.self))
    }
    let adapterRows = logits.asType(.float32).asArray(Float.self)
    for (index, plain) in plainRows.enumerated() {
      #expect(Array(adapterRows[(index * 512) ..< ((index + 1) * 512)]) == plain,
        "quantized single-pass Flint verify row \(index) diverged from sequential 1-token decode (quantizedKV=\(quantizedKV))")
    }
    // Rollback keeps both caches bitwise identical on subsequent decode steps.
    try adapter.rollback(keeping: 4)
    let keptPlain = try prefilled()
    for token in block.prefix(4) { eval(model(MLXArray([Int32(token)])[.newAxis, .ellipsis], cache: keptPlain)) }
    let nextAdapter = try adapter.forward([99]).logits[0].asType(.float32)
    let nextPlain = model(MLXArray([Int32(99)])[.newAxis, .ellipsis], cache: keptPlain)[0, -1].asType(.float32)
    eval(nextAdapter, nextPlain)
    #expect(nextAdapter.asArray(Float.self) == nextPlain.asArray(Float.self))

    // Prove default product startup-gate activation WITHOUT ORVLET_DFLASH_FORCE_ENABLE when a fast
    // drafter achieves high acceptance on single-pass Flint verify, while a slow drafter is still refused.
    guard quantizedKV else { return }
    let probePrompt = NativeDFlashStartupBenchmark.probeTokens(vocabularySize: 512, tokenizer: nil)
    let refCache = try model.newCache(parameters: nil)
    var refOut = MLXRowExactQuantizedMatvec.$isPrefill.withValue(true) {
      model(LMInput.Text(tokens: MLXArray(probePrompt.map(Int32.init), [1, probePrompt.count])), cache: refCache, state: nil)
    }
    var expectedTokens: [Int] = []
    var current = argMax(refOut.logits[0, -1], axis: -1).item(Int.self)
    expectedTokens.append(current)
    for _ in 1..<24 {
      refOut = model(LMInput.Text(tokens: MLXArray([Int32(current)], [1, 1])), cache: refCache, state: refOut.state)
      current = argMax(refOut.logits[0, -1], axis: -1).item(Int.self)
      expectedTokens.append(current)
    }

    final class SyntheticOracleDrafter: NativeDFlashDrafter {
      let sequence: [Int]
      let promptCount: Int
      let blockSize: Int
      let delaySeconds: TimeInterval
      let mismatch: Bool
      private(set) var contextLength = 0
      init(sequence: [Int], promptCount: Int, blockSize: Int, delaySeconds: TimeInterval = 0, mismatch: Bool = false) {
        self.sequence = sequence
        self.promptCount = promptCount
        self.blockSize = blockSize
        self.delaySeconds = delaySeconds
        self.mismatch = mismatch
      }
      func commit(_ features: MLXArray) throws { contextLength += features.dim(0) }
      func commit(_ features: MLXArray, tokens: [Int]) throws { contextLength += tokens.count }
      func propose(anchor: Int, target: NativeDFlashTarget) throws -> NativeDFlashProposalScores {
        if delaySeconds > 0 { Thread.sleep(forTimeInterval: delaySeconds) }
        // Match the next `blockSize - 1` expected greedy tokens after the current generated offset.
        let anchorIndex = max(0, contextLength - promptCount)
        var proposals: [Int] = []
        for offset in 1..<blockSize {
          let idx = min(anchorIndex + offset, sequence.count - 1)
          let expected = sequence[idx]
          proposals.append(mismatch ? (expected + 1) % 511 : expected)
        }
        return NativeDFlashProposalScores(
          candidates: proposals.map { [$0] },
          unary: proposals.map { _ in [1.0] },
          edges: proposals.map { _ in [[0.0]] })
      }
    }

    let draftConfigJSON = try JSONSerialization.data(withJSONObject: [
      "architectures": ["DFlash2DraftModel"], "model_type": "qwen3", "is_causal": false,
      "attention_bias": false, "hidden_act": "silu", "hidden_size": 512, "intermediate_size": 1024,
      "num_attention_heads": 8, "num_key_value_heads": 2, "head_dim": 64, "num_hidden_layers": 2,
      "num_target_layers": 6, "layer_types": ["sliding_attention", "sliding_attention"],
      "rms_norm_eps": 1e-6, "sliding_window": 128, "use_sliding_window": true,
      "tie_word_embeddings": false, "vocab_size": 512,
      "rope_parameters": ["rope_theta": 10_000, "rope_type": "default"],
      "dflash_config": [
        "block_size": 8, "conv_group_size": 16, "conv_kernel_size": 2,
        "mask_token_id": 511, "selector_rank": 32, "selector_top_k": 8,
        "target_layer_ids": [1, 4],
      ],
    ] as [String: Any])
    let targetShape = NativeDFlashTargetShape(hiddenSize: 512, layers: 6, vocabularySize: 512)
    let draftConfig = try NativeDFlashDraftConfiguration.parse(draftConfigJSON, target: targetShape)

    let fastGate = NativeDFlashStartupBenchmark.measure(
      model: model, configuration: draftConfig, proposals: draftConfig.proposals,
      tokens: 24, sampleCount: 3) {
      SyntheticOracleDrafter(sequence: expectedTokens, promptCount: probePrompt.count, blockSize: draftConfig.blockSize)
    }
    #expect(fastGate.isEnabled,
      "Single-pass Flint verify with fast drafter must clear 1.05x gate without ORVLET_DFLASH_FORCE_ENABLE: \(fastGate.reason)")
    #expect(NativeDFlashAdmission.serves(
      gate: fastGate, harmony: false, returnProgress: false, request: thinkingRequest()),
      "Default Flint thinking request must be served via DFlash2 once startup gate passes")

    let slowGate = NativeDFlashStartupBenchmark.measure(
      model: model, configuration: draftConfig, proposals: draftConfig.proposals,
      tokens: 24, sampleCount: 2) {
      SyntheticOracleDrafter(sequence: expectedTokens, promptCount: probePrompt.count, blockSize: draftConfig.blockSize, delaySeconds: 0.02, mismatch: true)
    }
    #expect(!slowGate.isEnabled, "Safety guard must still disable a genuinely slow drafter: \(slowGate.reason)")
    #expect(!NativeDFlashAdmission.serves(
      gate: slowGate, harmony: false, returnProgress: false, request: thinkingRequest()))
  }
}
