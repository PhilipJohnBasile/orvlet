// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import MLXLLM
import MLXLMCommon
import MLXNN
import Testing
@testable import OrvletEngine

/// Row 2156: Nanbeige as a DFlash 2 target, proved by admitting a synthetic Nanbeige config against
/// a synthetic DFlash 2 draft shape and exercising synthetic dense `LlamaModel` targets end to end.
/// No real Nanbeige or drafter weights are read.
@Suite(.serialized)
struct NativeNanbeigeDFlashRow2156Tests {
  init() { MetalLibraryAnchor.register }
  private func target(_ overrides: [String: Any] = [:]) -> [String: Any] {
    var object: [String: Any] = [
      "model_type": "nanbeige", "architectures": ["NanbeigeForCausalLM"],
      "hidden_size": 64, "num_hidden_layers": 4, "vocab_size": 100,
      "num_attention_heads": 4, "num_key_value_heads": 2, "head_dim": 16,
      "intermediate_size": 128, "rope_theta": 10_000, "sliding_window": 4096,
    ]
    for (key, value) in overrides { object[key] = value }
    return object
  }

  private func draft(
    hidden: Int = 64, layers: Int = 4, vocabulary: Int = 100, block: Int = 8,
    targetLayers: [Int] = [1]
  ) -> NativeDFlashDraftConfiguration {
    NativeDFlashDraftConfiguration(
      layers: 2, hiddenSize: hidden, attentionHeads: 4, kvHeads: 2, headDim: 16,
      intermediateSize: 128, vocabularySize: vocabulary, rmsNormEps: 1e-6, ropeTheta: 10_000,
      slidingWindow: 32, blockSize: block, convGroupSize: 8, maskTokenID: 0,
      selectorRank: 8, selectorTopK: 4, targetLayerIDs: targetLayers, targetLayers: layers)
  }

  @Test func aSyntheticNanbeigeTargetAdmitsItsDFlashDraft() throws {
    let config = try NativeNanbeigeDFlashAdmission.Configuration.parse(target())
    #expect(config.family == .denseLlama)
    #expect(config.shape == NativeDFlashTargetShape(hiddenSize: 64, layers: 4, vocabularySize: 100))
    try NativeNanbeigeDFlashAdmission.admit(target: config, draft: draft())
  }

  @Test func theFamilyProbeNamesQwenAndLlama() {
    #expect(NativeNanbeigeDFlashAdmission.targetFamily(modelType: "nanbeige", architectures: []) == .denseLlama)
    #expect(NativeNanbeigeDFlashAdmission.targetFamily(modelType: "llama", architectures: []) == .denseLlama)
    #expect(NativeNanbeigeDFlashAdmission.targetFamily(modelType: "qwen3", architectures: []) == .qwen)
    #expect(NativeNanbeigeDFlashAdmission.targetFamily(modelType: "qwen3_5", architectures: []) == .qwenHybrid)
    #expect(NativeNanbeigeDFlashAdmission.targetFamily(modelType: "gemma3", architectures: []) == nil)
  }

  @Test func aMixtureOfExpertsCheckpointIsRefusedAsNanbeige() {
    #expect(throws: CoreFailure.self) {
      try NativeNanbeigeDFlashAdmission.Configuration.parse(target(["n_routed_experts": 128]))
    }
  }

  @Test func aNonLlamaModelTypeIsRefused() {
    #expect(throws: CoreFailure.self) {
      try NativeNanbeigeDFlashAdmission.Configuration.parse(target([
        "model_type": "qwen3", "architectures": ["Qwen3ForCausalLM"],
      ]))
    }
  }

  @Test func aHeadDimensionThatDoesNotFillTheHiddenSizeIsRefused() {
    #expect(throws: CoreFailure.self) {
      try NativeNanbeigeDFlashAdmission.Configuration.parse(target(["head_dim": 8]))
    }
  }

  @Test func aDraftOfAnotherWidthIsRefused() throws {
    let config = try NativeNanbeigeDFlashAdmission.Configuration.parse(target())
    #expect(throws: CoreFailure.self) {
      try NativeNanbeigeDFlashAdmission.admit(target: config, draft: draft(hidden: 128))
    }
  }

  @Test func aDraftWithAnotherLayerCountIsRefused() throws {
    let config = try NativeNanbeigeDFlashAdmission.Configuration.parse(target())
    #expect(throws: CoreFailure.self) {
      try NativeNanbeigeDFlashAdmission.admit(target: config, draft: draft(layers: 32))
    }
  }

  @Test func aDraftWithAWrongVocabularyIsRefused() throws {
    let config = try NativeNanbeigeDFlashAdmission.Configuration.parse(target())
    #expect(throws: CoreFailure.self) {
      try NativeNanbeigeDFlashAdmission.admit(target: config, draft: draft(vocabulary: 256))
    }
  }

  @Test func aSixteenRowDraftIsRefusedForADenseLlamaTarget() throws {
    let config = try NativeNanbeigeDFlashAdmission.Configuration.parse(target())
    do {
      try NativeNanbeigeDFlashAdmission.admit(target: config, draft: draft(block: 16))
      Issue.record("a 16-row block was admitted for a dense Llama target")
    } catch let failure as CoreFailure {
      #expect(failure.message.contains("2 to 8 rows"))
    } catch {
      Issue.record("unexpected error \(error)")
    }
  }

  @Test func aCaptureLayerOutsideTheTargetIsRefused() throws {
    let config = try NativeNanbeigeDFlashAdmission.Configuration.parse(target())
    #expect(throws: CoreFailure.self) {
      try NativeNanbeigeDFlashAdmission.admit(target: config, draft: draft(targetLayers: [9]))
    }
  }

  /// The released `kapitsaprime/Nanbeige4.3-33B-DFlash2` config declares three `full_attention`
  /// layers and a null `sliding_window`; its field values are copied here so the parse is exercised
  /// without the 2 GB checkpoint.
  private func releasedDraft() -> [String: Any] {
    [
      "architectures": ["DFlash2DraftModel"], "model_type": "qwen3", "is_causal": false,
      "attention_bias": false, "hidden_act": "silu", "hidden_size": 7168,
      "intermediate_size": 8192, "num_attention_heads": 28, "num_key_value_heads": 4,
      "head_dim": 128, "num_hidden_layers": 3, "num_target_layers": 52,
      "layer_types": ["full_attention", "full_attention", "full_attention"],
      "rms_norm_eps": 1e-5, "sliding_window": NSNull(), "tie_word_embeddings": false,
      "vocab_size": 166912,
      "rope_parameters": ["rope_theta": 120_000_000.0, "rope_type": "default"],
      "dflash_config": ["block_size": 8, "conv_group_size": 16, "conv_kernel_size": 2,
        "mask_token_id": 0, "selector_rank": 128, "selector_top_k": 32,
        "target_layer_ids": [1, 25, 49]],
    ]
  }

  private func releasedTarget() -> [String: Any] {
    [
      "model_type": "llama", "architectures": ["LlamaForCausalLM"], "hidden_size": 7168,
      "num_hidden_layers": 52, "vocab_size": 166912, "num_attention_heads": 56,
      "num_key_value_heads": 8, "head_dim": 128, "intermediate_size": 22016,
      "rope_theta": 120_000_000, "tie_word_embeddings": false,
    ]
  }

  @Test func theReleasedFullAttentionNanbeigeDrafterIsAdmitted() throws {
    let target = try NativeNanbeigeDFlashAdmission.Configuration.parse(releasedTarget())
    let data = try JSONSerialization.data(withJSONObject: releasedDraft())
    let draft = try NativeDFlashDraftConfiguration.parse(data, target: target.shape)
    #expect(draft.slidingWindow == nil)
    #expect(draft.blockSize == 8)
    #expect(draft.targetLayerIDs == [1, 25, 49])
    try NativeNanbeigeDFlashAdmission.admit(target: target, draft: draft)
  }

  @Test func aMixedDraftLayerKindIsRefused() throws {
    var object = releasedDraft()
    object["layer_types"] = ["full_attention", "sliding_attention", "full_attention"]
    let data = try JSONSerialization.data(withJSONObject: object)
    #expect(throws: CoreFailure.self) {
      try NativeDFlashDraftConfiguration.parse(data, target: .init(hiddenSize: 7168, layers: 52, vocabularySize: 166912))
    }
  }

  @Test func aFullAttentionDraftWithAWindowIsRefused() throws {
    var object = releasedDraft()
    object["sliding_window"] = 4096
    let data = try JSONSerialization.data(withJSONObject: object)
    #expect(throws: CoreFailure.self) {
      try NativeDFlashDraftConfiguration.parse(data, target: .init(hiddenSize: 7168, layers: 52, vocabularySize: 166912))
    }
  }

  @Test func theLoaderAdmissionAdmitsTheReleasedPairAndIgnoresQwenTargets() throws {
    let draft = try NativeDFlashDraftConfiguration.parse(
      try JSONSerialization.data(withJSONObject: releasedDraft()),
      target: .init(hiddenSize: 7168, layers: 52, vocabularySize: 166912))
    try NativeNanbeigeDFlashAdmission.check(
      target: try JSONSerialization.data(withJSONObject: releasedTarget()), draft: draft)
    let qwen: [String: Any] = ["model_type": "qwen3", "architectures": ["Qwen3ForCausalLM"],
      "hidden_size": 7168, "num_hidden_layers": 52, "vocab_size": 166912]
    try NativeNanbeigeDFlashAdmission.check(
      target: try JSONSerialization.data(withJSONObject: qwen), draft: draft)
  }

  @Test func lastLayerUnsortedAndEmptyCaptureIDsAreRefused() throws {
    let config = try NativeNanbeigeDFlashAdmission.Configuration.parse(target())
    // Layer 3 is the last layer of a 4-layer model and has no layer 4 input norm.
    #expect(throws: CoreFailure.self) {
      try NativeNanbeigeDFlashAdmission.admit(target: config, draft: draft(targetLayers: [3]))
    }
    #expect(throws: CoreFailure.self) {
      try NativeNanbeigeDFlashAdmission.admit(target: config, draft: draft(targetLayers: [2, 1]))
    }
    #expect(throws: CoreFailure.self) {
      try NativeNanbeigeDFlashAdmission.admit(target: config, draft: draft(targetLayers: []))
    }
    let oneLayer = try NativeNanbeigeDFlashAdmission.Configuration.parse(target(["num_hidden_layers": 1]))
    #expect(throws: CoreFailure.self) {
      try NativeNanbeigeDFlashAdmission.admit(target: oneLayer, draft: draft(layers: 1, targetLayers: [0]))
    }
  }

  @Test func quantizeOnLoadSpecMatchesReleasedNanbeigeAndHonorsOverrides() throws {
    let draft = try NativeDFlashDraftConfiguration.parse(
      try JSONSerialization.data(withJSONObject: releasedDraft()),
      target: .init(hiddenSize: 7168, layers: 52, vocabularySize: 166912))
    let defaultSpec = NativeDFlashDraftWeights.quantizeOnLoadSpec(for: draft, environment: [:], deviceType: .gpu)
    #expect(defaultSpec?.bits == 8)
    #expect(defaultSpec?.groupSize == 64)
    let fourBit = NativeDFlashDraftWeights.quantizeOnLoadSpec(
      for: draft, environment: ["ORVLET_DFLASH_DRAFT_QUANTIZE": "4"], deviceType: .gpu)
    #expect(fourBit?.bits == 4)
    #expect(fourBit?.groupSize == 64)
    let eightBit = NativeDFlashDraftWeights.quantizeOnLoadSpec(
      for: draft, environment: ["ORVLET_DFLASH_DRAFT_QUANTIZE": "8"], deviceType: .gpu)
    #expect(eightBit?.bits == 8)
    #expect(eightBit?.groupSize == 64)
    #expect(NativeDFlashDraftWeights.quantizeOnLoadSpec(
      for: draft, environment: ["ORVLET_DFLASH_DRAFT_QUANTIZE": "off"], deviceType: .gpu) == nil)
    #expect(NativeDFlashDraftWeights.quantizeOnLoadSpec(
      for: draft, environment: [:], deviceType: .cpu) == nil)

    // Tiny unaligned synthetic drafts stay floating point.
    let tiny = self.draft()
    #expect(NativeDFlashDraftWeights.quantizeOnLoadSpec(for: tiny, environment: [:], deviceType: .gpu) == nil)
  }

  // MARK: Synthetic dense LlamaModel + full-attention DFlash 2 end-to-end

  private static func syntheticLlamaModel(
    hidden: Int = 32, layers: Int = 6, intermediate: Int = 64, heads: Int = 4, kvHeads: Int = 2,
    vocab: Int = 64, seed: UInt64 = 2156
  ) throws -> LlamaModel {
    MLXRandom.seed(seed)
    let json: [String: Any] = [
      "model_type": "llama", "hidden_size": hidden, "num_hidden_layers": layers,
      "intermediate_size": intermediate, "num_attention_heads": heads,
      "num_key_value_heads": kvHeads, "head_dim": hidden / heads,
      "rms_norm_eps": 1e-5, "vocab_size": vocab, "rope_theta": 120_000_000.0,
      "tie_word_embeddings": false, "max_position_embeddings": 4096,
    ]
    let config = try JSONDecoder().decode(LlamaConfiguration.self, from: JSONSerialization.data(withJSONObject: json))
    let model = LlamaModel(config)
    eval(model.parameters())
    return model
  }

  private static func syntheticFullAttentionDraftConfig(
    hidden: Int = 32, targetLayers: Int = 6, intermediate: Int = 48, heads: Int = 4, kvHeads: Int = 2,
    vocab: Int = 64, blockSize: Int = 8, targetLayerIDs: [Int] = [0, 2, 4]
  ) throws -> NativeDFlashDraftConfiguration {
    let object: [String: Any] = [
      "architectures": ["DFlash2DraftModel"], "model_type": "qwen3", "is_causal": false,
      "attention_bias": false, "hidden_act": "silu", "hidden_size": hidden,
      "intermediate_size": intermediate, "num_attention_heads": heads,
      "num_key_value_heads": kvHeads, "head_dim": hidden / heads,
      "num_hidden_layers": 2, "num_target_layers": targetLayers,
      "layer_types": ["full_attention", "full_attention"], "rms_norm_eps": 1e-5,
      "sliding_window": NSNull(), "use_sliding_window": false,
      "tie_word_embeddings": false, "vocab_size": vocab,
      "rope_parameters": ["rope_theta": 120_000_000.0, "rope_type": "default"],
      "dflash_config": [
        "block_size": blockSize, "conv_group_size": 16, "conv_kernel_size": 2,
        "mask_token_id": 0, "output_multiplier": 1.0, "selector_rank": 8,
        "selector_top_k": 4, "target_layer_ids": targetLayerIDs, "tap_shift": 0,
      ],
    ]
    return try NativeDFlashDraftConfiguration.parse(
      try JSONSerialization.data(withJSONObject: object),
      target: .init(hiddenSize: hidden, layers: targetLayers, vocabularySize: vocab))
  }

  private static func plainGreedy(_ model: LlamaModel, prompt: [Int], count: Int) throws -> [Int] {
    let cache = try model.newCache(parameters: nil)
    var logits = model(MLXArray(prompt.map(Int32.init), [1, prompt.count]), cache: cache)
    var tokens: [Int] = []
    for _ in 0 ..< count {
      let token = argMax(logits[0, -1], axis: -1).item(Int.self)
      tokens.append(token)
      logits = model(MLXArray([Int32(token)], [1, 1]), cache: cache)
    }
    return tokens
  }

  @Test func syntheticDenseLlamaTargetCapturesThreeTapLayersAndMatchesPlainGreedy() throws {
    let model = try Self.syntheticLlamaModel(hidden: 32, layers: 6, intermediate: 64, heads: 4, kvHeads: 2, vocab: 64)
    let prompt = (0 ..< 19).map { ($0 * 5 + 3) % 60 }
    let count = 24
    let expected = try Self.plainGreedy(model, prompt: prompt, count: count)

    let configuration = try Self.syntheticFullAttentionDraftConfig(
      hidden: 32, targetLayers: 6, intermediate: 48, heads: 4, kvHeads: 2, vocab: 64,
      blockSize: 8, targetLayerIDs: [0, 2, 4])
    let weights = try NativeDFlashDraftWeights(
      arrays: NativeDFlashTests.randomWeights(configuration, seed: 2156, fanIn: true),
      configuration: configuration)
    let cache = try model.newCache(parameters: nil)
    let target = try NativeDFlashMLXTarget(model: model, cache: cache, layerIDs: configuration.targetLayerIDs)
    #expect(target.depthPolicy == NativeDFlashDepthPolicy.denseLlamaRowExact)

    // Verify all 3 tap layers (0, 2, 4) installed NativeDFlashCaptureNorm on layers 1, 3, 5.
    let modules = Dictionary(model.namedModules(), uniquingKeysWith: { first, _ in first })
    for tap in [0, 2, 4] {
      let norm = modules["model.layers.\(tap + 1).input_layernorm"] as? NativeDFlashCaptureNorm
      #expect(norm?.capturedLayer == tap)
    }

    // Verify captured feature width = 3 * 32 = 96.
    let probeCache = try model.newCache(parameters: nil)
    let probeTarget = try NativeDFlashMLXTarget(model: model, cache: probeCache, layerIDs: configuration.targetLayerIDs)
    let (_, probeFeatures) = try probeTarget.prefill([1, 2, 3, 4])
    #expect(probeFeatures?.shape == [4, 96])

    // Full decode with adaptive row-exact depth policy + width histogram telemetry.
    let drafter = NativeDFlashDraftRuntime(weights: weights)
    let widths = NativeDraftWidthSink()
    var iterator = try NativeDFlashIterator(
      prompt: prompt, target: target, drafter: drafter, temperature: 0, seed: 1,
      maxTokens: count, depthPolicy: target.depthPolicy, widthSink: widths)
    var produced: [Int] = []
    while let token = iterator.next() { produced.append(token) }

    #expect(produced == expected)
    #expect(iterator.targetOffset == iterator.draftContextLength)
    #expect(iterator.targetOffset == prompt.count + produced.count - 1)
    #expect(drafter.retainedContext == prompt.count + produced.count - 1)
    #expect(!widths.histogram.isEmpty)

    let telemetry = try #require(iterator.speculativeDecodingTelemetry)
    #expect(telemetry.roundCount > 0)
    #expect(telemetry.draftTokenCount > 0)
    #expect(telemetry.emittedTokenCount == count)

    // Rolled-back KV cache matches fresh reference cache of verified tokens.
    let reference = try model.newCache(parameters: nil)
    let verified = prompt + produced.dropLast()
    _ = model(MLXArray(verified.map(Int32.init), [1, verified.count]), cache: reference)
    for (rolled, fresh) in zip(cache, reference) {
      for (a, b) in zip(rolled.state, fresh.state) {
        #expect(a.shape == b.shape)
        #expect(abs(a - b).max().item(Float.self) < 1e-2)
      }
    }
    // Capture norms leave ordinary plain decoding unchanged.
    #expect(try Self.plainGreedy(model, prompt: prompt, count: count) == expected)
  }

  @Test func syntheticDenseLlamaSeededSamplingMatchesPlainSeededDecoding() throws {
    let model = try Self.syntheticLlamaModel(hidden: 32, layers: 6, intermediate: 64, heads: 4, kvHeads: 2, vocab: 64)
    let prompt = [4, 11, 22, 7, 19, 31, 5, 13]
    let count = 20
    let parameters = GenerateParameters(maxTokens: count, temperature: 0.7, topP: 0.9, seed: 2156)

    // Plain seeded decode using MLXLMCommon's sampler stream (which takes [1, vocab] rows).
    let sampler = parameters.sampler()
    let plainCache = try model.newCache(parameters: nil)
    var logits = model(MLXArray(prompt.map(Int32.init), [1, prompt.count]), cache: plainCache)
    var expected: [Int] = []
    for _ in 0 ..< count {
      let token = sampler.sample(logits: logits[0, -1].reshaped(1, -1)).item(Int.self)
      expected.append(token)
      logits = model(MLXArray([Int32(token)], [1, 1]), cache: plainCache)
    }

    let configuration = try Self.syntheticFullAttentionDraftConfig(
      hidden: 32, targetLayers: 6, intermediate: 48, heads: 4, kvHeads: 2, vocab: 64,
      blockSize: 8, targetLayerIDs: [0, 2, 4])
    let weights = try NativeDFlashDraftWeights(
      arrays: NativeDFlashTests.randomWeights(configuration, seed: 42, fanIn: true),
      configuration: configuration)
    let target = try NativeDFlashMLXTarget(model: model, cache: try model.newCache(parameters: nil),
      layerIDs: configuration.targetLayerIDs)
    var iterator = try NativeDFlashIterator(
      prompt: prompt, target: target, drafter: NativeDFlashDraftRuntime(weights: weights),
      sampling: NativeDFlashSampling(parameters: parameters), seed: parameters.seed,
      maxTokens: count, seeded: NativeSeededAcceptance(parameters: parameters),
      depthPolicy: target.depthPolicy)
    var produced: [Int] = []
    while let token = iterator.next() { produced.append(token) }
    #expect(produced == expected)
  }

  @Test func quantizedDenseLlamaInstallsRowExactMatvecAndMatchesPromptBoundaryPrefill() throws {
    // Nanbeige-aligned 4-bit group_size=64 shapes (all projection inputs divisible by 512).
    let model = try Self.syntheticLlamaModel(
      hidden: 512, layers: 4, intermediate: 1024, heads: 8, kvHeads: 2, vocab: 512, seed: 2156)
    model.update(parameters: model.parameters().mapValues { $0.asType(.bfloat16) })
    quantize(model: model, groupSize: 64, bits: 4, mode: .affine, filter: { _, module in module is Linear })
    eval(model.parameters())

    // Short prompt (< 33 tokens) and chunked prompt (> stepSize) both match NativePromptBoundary.
    let shortPrompt = (0 ..< 17).map { ($0 * 13 + 7) % 500 }
    let count = 16
    let prefill = PrefillParameters(stepSize: 16, chunking: .remainder)
    let schedule = try #require(NativePromptSchedule.forModel(model, tokens: shortPrompt.count, prefill: prefill))

    // Plain baseline via NativePromptBoundary (which applies NativeShortPrefillPad for < 33 rows).
    let plainCache = try model.newCache(parameters: nil)
    let boundary = NativePromptBoundary(model, enabled: true, schedule: schedule)
    let lmInput = LMInput(tokens: MLXArray(shortPrompt.map(Int32.init)))
    guard case .logits(let prepared) = try boundary.prepare(lmInput, cache: plainCache, state: nil, prefill: prefill) else {
      Issue.record("Expected boundary logits"); return
    }
    var expected: [Int] = []
    var stepLogits = prepared.logits
    for step in 0 ..< count {
      let token = argMax(stepLogits[0, -1], axis: -1).item(Int.self)
      expected.append(token)
      if step + 1 < count {
        stepLogits = model(MLXArray([Int32(token)], [1, 1]), cache: plainCache)
      }
    }

    // DFlash target auto-installs MLXRowExactQuantizedMatvec (including lm_head) and selects denseLlamaRowExact.
    let dflashCache = try model.newCache(parameters: nil)
    let target = try NativeDFlashMLXTarget(model: model, cache: dflashCache, layerIDs: [0, 2])
    #expect(target.depthPolicy == NativeDFlashDepthPolicy.denseLlamaRowExact)
    let modules = Dictionary(model.namedModules(), uniquingKeysWith: { first, _ in first })
    #expect(modules["lm_head"] is MLXRowExactQuantizedLinear)
    #expect(modules["model.layers.0.self_attn.q_proj"] is MLXRowExactQuantizedLinear)

    try target.configurePrefill(lmInput.text, parameters: prefill)

    // Oracle drafter that accepts some tokens and rejects others so rollback + telemetry are exercised.
    final class OracleDrafter: NativeDFlashDrafter {
      let blockSize = 8
      private(set) var contextLength = 0
      private let expected: [Int]
      private let promptCount: Int
      private var round = 0
      init(expected: [Int], promptCount: Int) { self.expected = expected; self.promptCount = promptCount }
      func commit(_ features: MLXArray) throws { contextLength += features.dim(0) }
      func propose(anchor: Int, target: NativeDFlashTarget, positions: Int) throws -> NativeDFlashProposalScores {
        let mismatchAt = round % 4  // reject at 0, 1, 2, 3 in rotation
        round += 1
        let candidates = (0 ..< positions).map { pos -> [Int] in
          let idx = contextLength - promptCount + 1 + pos
          let right = (0 ..< expected.count).contains(idx) ? expected[idx] : 1
          let wrong = (right + 1) % 500
          return pos == mismatchAt ? [wrong, right] : [right, wrong]
        }
        let unary = Array(repeating: [Float(2.0), Float(0.0)], count: positions)
        let edges: [[[Float]]] = (0 ..< positions).map { pos in
          pos == 0 ? [[0, 0]] : [[0, 0], [0, 0]]
        }
        return NativeDFlashProposalScores(candidates: candidates, unary: unary, edges: edges)
      }
      func propose(anchor: Int, target: NativeDFlashTarget) throws -> NativeDFlashProposalScores {
        try propose(anchor: anchor, target: target, positions: blockSize - 1)
      }
    }

    let drafter = OracleDrafter(expected: expected, promptCount: shortPrompt.count)
    let telemetryRecorder = NativeDraftTelemetry()
    var iterator = try NativeDFlashIterator(
      prompt: shortPrompt, target: target, drafter: drafter, temperature: 0, seed: 1,
      maxTokens: count, promptSchedule: schedule, depthPolicy: target.depthPolicy)
    var produced: [Int] = []
    while let token = iterator.next() { produced.append(token) }

    #expect(produced == expected, "4-bit quantized dense Llama DFlash must match NativePromptBoundary plain greedy")
    let telemetry = try #require(iterator.speculativeDecodingTelemetry)
    #expect(telemetry.acceptedDraftTokenCount > 0)
    #expect(telemetry.rejectedDraftTokenCount > 0)
    telemetryRecorder.record(telemetry)
    #expect(telemetryRecorder.acceptance != nil)
    #expect(telemetryRecorder.acceptance! > 0 && telemetryRecorder.acceptance! < 1)
    #expect(telemetryRecorder.latestVerification?.acceptedDraftTokenCount == telemetry.acceptedDraftTokenCount)
    #expect(telemetryRecorder.meanProposedTokens != nil)
  }

  @Test func draftPackageLoadValidatesAndQuantizesAlignedBF16DraftAndRefusesMismatch() async throws {
    let root = FileManager.default.temporaryDirectory.appendingPathComponent(
      "orvlet-row2156-pkg-" + UUID().uuidString, isDirectory: true)
    let targetDir = root.appendingPathComponent("target", isDirectory: true)
    let draftDir = root.appendingPathComponent("draft", isDirectory: true)
    let badDraftDir = root.appendingPathComponent("bad-draft", isDirectory: true)
    try FileManager.default.createDirectory(at: targetDir, withIntermediateDirectories: true)
    try FileManager.default.createDirectory(at: draftDir, withIntermediateDirectories: true)
    try FileManager.default.createDirectory(at: badDraftDir, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: root) }

    // Target config: dense Llama with hidden=512 (divisible by 512 -> eligible for af4g64 on-load quant).
    let targetConfig: [String: Any] = [
      "model_type": "llama", "architectures": ["LlamaForCausalLM"],
      "hidden_size": 512, "num_hidden_layers": 4, "vocab_size": 512,
      "num_attention_heads": 8, "num_key_value_heads": 2, "head_dim": 64,
      "intermediate_size": 1024, "rope_theta": 120_000_000.0, "tie_word_embeddings": false,
      "max_position_embeddings": 4096,
    ]
    try JSONSerialization.data(withJSONObject: targetConfig, options: [.sortedKeys])
      .write(to: targetDir.appendingPathComponent("config.json"))
    try Data("{}".utf8).write(to: targetDir.appendingPathComponent("tokenizer.json"))
    try Data("{}".utf8).write(to: targetDir.appendingPathComponent("tokenizer_config.json"))
    try MLX.save(arrays: ["model.norm.weight": MLXArray.ones([512], dtype: .bfloat16)],
      metadata: ["format": "mlx"], url: targetDir.appendingPathComponent("model.safetensors"))

    // Aligned BF16 full-attention DFlash 2 draft package.
    let draftConfig: [String: Any] = [
      "architectures": ["DFlash2DraftModel"], "model_type": "qwen3", "is_causal": false,
      "attention_bias": false, "hidden_act": "silu", "hidden_size": 512,
      "intermediate_size": 512, "num_attention_heads": 8, "num_key_value_heads": 2,
      "head_dim": 64, "num_hidden_layers": 1, "num_target_layers": 4,
      "layer_types": ["full_attention"], "rms_norm_eps": 1e-5,
      "sliding_window": NSNull(), "use_sliding_window": false,
      "tie_word_embeddings": false, "vocab_size": 512,
      "rope_parameters": ["rope_theta": 120_000_000.0, "rope_type": "default"],
      "dflash_config": [
        "block_size": 8, "conv_group_size": 16, "conv_kernel_size": 2,
        "mask_token_id": 0, "output_multiplier": 1.0, "selector_rank": 32,
        "selector_top_k": 8, "target_layer_ids": [0, 2], "tap_shift": 0,
      ],
    ]
    let draftConfigData = try JSONSerialization.data(withJSONObject: draftConfig, options: [.sortedKeys])
    try draftConfigData.write(to: draftDir.appendingPathComponent("config.json"))
    let parsed = try NativeDFlashDraftConfiguration.parse(
      draftConfigData, target: .init(hiddenSize: 512, layers: 4, vocabularySize: 512))
    let bf16Arrays = NativeDFlashTests.randomWeights(parsed, seed: 2156, fanIn: true)
      .mapValues { $0.asType(.bfloat16) }
    try MLX.save(arrays: bf16Arrays, metadata: ["format": "pt"],
      url: draftDir.appendingPathComponent("model.safetensors"))

    // Mismatched vocab draft package.
    var mismatched = draftConfig
    mismatched["vocab_size"] = 256
    try JSONSerialization.data(withJSONObject: mismatched, options: [.sortedKeys])
      .write(to: badDraftDir.appendingPathComponent("config.json"))
    try MLX.save(arrays: ["norm.weight": MLXArray.ones([512], dtype: .bfloat16)],
      metadata: ["format": "pt"], url: badDraftDir.appendingPathComponent("model.safetensors"))

    #expect(HubModelFiles.complete(draftDir))
    #expect(NativeDFlashDraftConfiguration.isPackage(draftDir))

    let targetSelection = try await LocalMLXModel.inspect(targetDir)
    let draftSelection = try await LocalMLXModel.inspectDraftPackage(draftDir)
    let governor = EngineGovernor(observeSystem: false)
    let loaded = try await NativeDFlashDraftPackage.load(draftSelection, id: "nanbeige-synth", main: targetSelection, core: governor)
    #expect(loaded.proposals == 7)
    #expect(loaded.configuration.slidingWindow == nil)
    if Device.defaultDevice().deviceType == .gpu && MLXRowExactQuantizedMatvec.enabled {
      #expect(loaded.configuration.quantization == .init(groupSize: 64, bits: 8))
      #expect(loaded.weights.fc is MLXRowExactQuantizedLinear)
      #expect(loaded.weights.layers[0].qkv is MLXRowExactQuantizedLinear)
      #expect(loaded.weights.layers[0].kv is MLXRowExactQuantizedLinear)
    }

    // Run the loaded (quantized-on-load) full-attention drafter end-to-end against a matching 4-bit
    // dense Llama target and verify 100% token-identical greedy decoding + single-sync propose.
    let llama = try Self.syntheticLlamaModel(
      hidden: 512, layers: 4, intermediate: 1024, heads: 8, kvHeads: 2, vocab: 512, seed: 777)
    llama.update(parameters: llama.parameters().mapValues { $0.asType(.bfloat16) })
    quantize(model: llama, groupSize: 64, bits: 4, mode: .affine, filter: { _, module in module is Linear })
    eval(llama.parameters())
    let prompt = (0 ..< 19).map { ($0 * 7 + 5) % 500 }
    let count = 14
    let plain = try Self.plainGreedy(llama, prompt: prompt, count: count)
    let target = try NativeDFlashMLXTarget(model: llama, cache: try llama.newCache(parameters: nil),
      layerIDs: loaded.configuration.targetLayerIDs)
    let drafter = NativeDFlashDraftRuntime(weights: loaded.weights)
    var iterator = try NativeDFlashIterator(
      prompt: prompt, target: target, drafter: drafter, temperature: 0, seed: 1,
      maxTokens: count, depthPolicy: target.depthPolicy)
    var drafted: [Int] = []
    while let token = iterator.next() { drafted.append(token) }
    #expect(drafted == plain, "quantized-on-load DFlash 2 drafter must remain token-identical to plain greedy")
    #expect(iterator.targetOffset == drafter.contextLength)
    #expect(drafter.retainedContext == prompt.count + drafted.count - 1)

    // Mismatched vocab is honestly refused at load.
    let badSelection = try await LocalMLXModel.inspectDraftPackage(badDraftDir)
    await #expect(throws: CoreFailure.self) {
      _ = try await NativeDFlashDraftPackage.load(badSelection, id: "bad", main: targetSelection, core: governor)
    }
  }

  @Test func singleSyncProposeMatchesExplicitReferenceAndTieBreaksByLowestID() throws {
    let model = try Self.syntheticLlamaModel(hidden: 32, layers: 6, intermediate: 64, heads: 4, kvHeads: 2, vocab: 64)
    let configuration = try Self.syntheticFullAttentionDraftConfig(
      hidden: 32, targetLayers: 6, intermediate: 48, heads: 4, kvHeads: 2, vocab: 64,
      blockSize: 6, targetLayerIDs: [0, 2, 4])
    let weights = try NativeDFlashDraftWeights(
      arrays: NativeDFlashTests.randomWeights(configuration, seed: 99, fanIn: true),
      configuration: configuration)
    let target = try NativeDFlashMLXTarget(model: model, cache: try model.newCache(parameters: nil),
      layerIDs: configuration.targetLayerIDs)
    let (_, features) = try target.prefill([1, 2, 3, 4, 5])
    let drafter = NativeDFlashDraftRuntime(weights: weights)
    try drafter.commit(try #require(features))

    let final = drafter.blockHidden(anchor: 7, target: target)
    let predBook = weights["candidate_selector.predecessor_codebook"].asType(.float32)
    let succBook = weights["candidate_selector.successor_codebook"].asType(.float32)

    for positions in [1, 3, 5] {
      let scores = try drafter.propose(anchor: 7, target: target, positions: positions)
      try scores.validate()
      #expect(scores.positions == positions)
      // Verify exact match against reference computation over the full vocabulary.
      let logits = target.head(final[0..., 1 ... positions])[0].asType(.float32)
      let selector = weights.selector(final[0..., 1 ... positions])[0].asType(.float32)
      eval(logits, selector, predBook, succBook)
      for p in 0 ..< positions {
        let row = logits[p].asArray(Float.self)
        let sorted = row.enumerated().sorted { a, b in a.element != b.element ? a.element > b.element : a.offset < b.offset }
        let expectedIDs = Array(sorted.prefix(configuration.selectorTopK).map(\.offset))
        let expectedUnary = Array(sorted.prefix(configuration.selectorTopK).map(\.element))
        #expect(scores.candidates[p] == expectedIDs)
        for (a, b) in zip(scores.unary[p], expectedUnary) {
          #expect(abs(a - b) <= 1e-4 * Swift.max(1, abs(b)))
        }
        if p == 0 {
          let anchorVec = (predBook[7] * selector[0]).asArray(Float.self)
          for (ci, id) in expectedIDs.enumerated() {
            let succVec = succBook[id].asArray(Float.self)
            let dot = zip(anchorVec, succVec).reduce(Float(0)) { $0 + $1.0 * $1.1 }
            #expect(abs(scores.edges[0][0][ci] - dot) <= 1e-3 * Swift.max(1, abs(dot)))
          }
        } else {
          let prevIDs = scores.candidates[p - 1]
          let selVec = selector[p].asArray(Float.self)
          for (ai, prevID) in prevIDs.enumerated() {
            let prevVec = zip(predBook[prevID].asArray(Float.self), selVec).map(*)
            for (bi, currID) in expectedIDs.enumerated() {
              let succVec = succBook[currID].asArray(Float.self)
              let dot = zip(prevVec, succVec).reduce(Float(0)) { $0 + $1.0 * $1.1 }
              #expect(abs(scores.edges[p][ai][bi] - dot) <= 1e-3 * Swift.max(1, abs(dot)))
            }
          }
        }
      }
    }
  }

  @Test func startupProbeUsesDeterministicFallbackWithoutTokenizer() {
    let ids = NativeDFlashStartupBenchmark.probeTokens(vocabularySize: 166_912, tokenizer: nil)
    #expect(ids.count == NativeDFlashStartupBenchmark.promptTokens)
    #expect(ids.allSatisfy { (0 ..< 166_912).contains($0) })
  }

  @Test func nanbeige43LlamaLoadConfigurationResolvesThinkingSwitchAndXMLToolsWithoutAffectingPlainLlama() throws {
    let root = FileManager.default.temporaryDirectory.appendingPathComponent(
      "orvlet-nanbeige43-conv-" + UUID().uuidString, isDirectory: true)
    let nanbeigeDir = root.appendingPathComponent("local-hash-snapshot", isDirectory: true)
    let llama3Dir = root.appendingPathComponent("meta-llama3", isDirectory: true)
    try FileManager.default.createDirectory(at: nanbeigeDir, withIntermediateDirectories: true)
    try FileManager.default.createDirectory(at: llama3Dir, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: root) }

    // Nanbeige 4.3 reports `model_type: "llama"` with an `<|im_start|>`/`enable_thinking`/`<function=` template.
    let nanbeigeTemplate = """
      {%- set tool_call_format = tool_call_format if tool_call_format is defined else 'xml' -%}
      {%- if tools %}<tools>{{ tools | tojson }}</tools><tool_call><function=demo></function></tool_call>{%- endif -%}
      {%- for message in messages %}<|im_start|>{{ message['role'] }}\n{{ message['content'] }}<|im_end|>\n{%- endfor -%}
      {%- if add_generation_prompt %}<|im_start|>assistant\n{%- if enable_thinking is defined and enable_thinking is false %}<think>\n\n</think>\n\n{%- else %}<think>\n{%- endif %}{%- endif -%}
      """
    try JSONSerialization.data(withJSONObject: ["model_type": "llama", "vocab_size": 166_912])
      .write(to: nanbeigeDir.appendingPathComponent("config.json"))
    try JSONSerialization.data(withJSONObject: ["chat_template": nanbeigeTemplate])
      .write(to: nanbeigeDir.appendingPathComponent("tokenizer_config.json"))

    // Even when loaded from a hash-named directory with a generic label, Nanbeige 4.3 gets switchable
    // `<think>...</think>` reasoning (`enable_thinking: false` when thinking is off/unspecified) and XML tools.
    let loaded = NativeModelLoadConfiguration(directory: nanbeigeDir, label: "local-snapshot", family: "llama")
    #expect(!loaded.requiresReasoning)
    #expect(loaded.supportsTools)
    #expect(loaded.resolved.toolCallFormat == .xmlFunction)
    #expect(loaded.resolved.reasoningConfig?.startDelimiter == "<think>")
    #expect(loaded.resolved.reasoningConfig?.endDelimiter == "</think>")
    #expect(loaded.resolved.reasoningConfig?.implicitEndDelimiters == ["<tool_call>"])

    let modelConfig = ModelConfiguration(
      directory: nanbeigeDir,
      toolCallFormat: loaded.resolved.toolCallFormat,
      reasoningConfig: loaded.resolved.reasoningConfig)
    let defaultContext = try NativeChatInput.thinkingContext(configuration: modelConfig, thinking: nil)
    let offContext = try NativeChatInput.thinkingContext(configuration: modelConfig, thinking: false)
    let onContext = try NativeChatInput.thinkingContext(configuration: modelConfig, thinking: true)
    #expect(defaultContext?["enable_thinking"] as? Bool == false)
    #expect(offContext?["enable_thinking"] as? Bool == false)
    #expect(onContext?["enable_thinking"] as? Bool == true)

    let parsers = EngineParsers.mlx(model: "nanbeige-4.3", configuration: modelConfig,
      directory: nanbeigeDir, supportsTools: loaded.supportsTools)
    #expect(parsers.reasoning?.parser == "think-tags")
    #expect(parsers.reasoning?.switchable == true)
    #expect(parsers.toolCalls.parser == ToolCallFormat.xmlFunction.rawValue)

    // Ordinary Llama 3 checkpoints remain completely untouched.
    let llama3Template = "<|begin_of_text|>{% for message in messages %}<|start_header_id|>{{ message['role'] }}<|end_header_id|>\n\n{{ message['content'] }}<|eot_id|>{% endfor %}"
    try JSONSerialization.data(withJSONObject: ["model_type": "llama", "vocab_size": 128_256])
      .write(to: llama3Dir.appendingPathComponent("config.json"))
    try JSONSerialization.data(withJSONObject: ["chat_template": llama3Template])
      .write(to: llama3Dir.appendingPathComponent("tokenizer_config.json"))
    let plainLlama = NativeModelLoadConfiguration(directory: llama3Dir, label: "meta-llama/Llama-3.1-8B-Instruct", family: "llama")
    #expect(plainLlama.resolved.reasoningConfig == nil)
    #expect(plainLlama.resolved.toolCallFormat == nil)
  }

  @Test func fullAttentionStepAllocatedDraftCacheMatchesSingleCommitReferenceAcrossGrowthBoundaries() throws {
    let model = try Self.syntheticLlamaModel(hidden: 32, layers: 6, intermediate: 64, heads: 4, kvHeads: 2, vocab: 64)
    let configuration = try Self.syntheticFullAttentionDraftConfig(
      hidden: 32, targetLayers: 6, intermediate: 48, heads: 4, kvHeads: 2, vocab: 64,
      blockSize: 8, targetLayerIDs: [0, 2, 4])
    let weights = try NativeDFlashDraftWeights(
      arrays: NativeDFlashTests.randomWeights(configuration, seed: 2026, fanIn: true),
      configuration: configuration)
    let target = try NativeDFlashMLXTarget(model: model, cache: try model.newCache(parameters: nil),
      layerIDs: configuration.targetLayerIDs)

    MLXRandom.seed(314)
    let totalRows = 275
    let allFeatures = MLXRandom.normal([totalRows, configuration.featureWidth])

    // Reference: single 275-row commit followed by blockHidden and propose.
    let reference = NativeDFlashDraftRuntime(weights: weights)
    try reference.commit(allFeatures)
    #expect(reference.contextLength == totalRows)
    #expect(reference.retainedContext == totalRows)
    let expectedHidden = reference.blockHidden(anchor: 11, target: target)
    let expectedProposal = try reference.propose(anchor: 11, target: target)

    // Incremental: commit in uneven chunks crossing the 256-row step boundary, calling blockHidden
    // repeatedly between commits to ensure scratch block K/V writes never corrupt committed rows.
    let incremental = NativeDFlashDraftRuntime(weights: weights)
    var cursor = 0
    for chunkSize in [19, 5, 120, 108, 4, 12, 7] {
      try incremental.commit(allFeatures[cursor ..< (cursor + chunkSize)])
      cursor += chunkSize
      #expect(incremental.contextLength == cursor)
      #expect(incremental.retainedContext == cursor)
      _ = incremental.blockHidden(anchor: cursor % 64, target: target)
      _ = incremental.blockHidden(anchor: (cursor + 3) % 64, target: target)
    }
    #expect(cursor == totalRows)
    let actualHidden = incremental.blockHidden(anchor: 11, target: target)
    let actualProposal = try incremental.propose(anchor: 11, target: target)
    eval(expectedHidden, actualHidden)
    let maxDiff = abs(actualHidden - expectedHidden).max().item(Float.self)
    #expect(maxDiff < 1e-4, "step-allocated full-attention draft KV must equal single-commit reference (diff \(maxDiff))")
    #expect(actualProposal.candidates == expectedProposal.candidates)
  }

  @Test func startupGateMeasuresDecodeWindowAndApprovesFastOracleDrafterOnQuantizedLlama() throws {
    let llama = try Self.syntheticLlamaModel(
      hidden: 512, layers: 4, intermediate: 1024, heads: 8, kvHeads: 2, vocab: 512, seed: 2156)
    llama.update(parameters: llama.parameters().mapValues { $0.asType(.bfloat16) })
    quantize(model: llama, groupSize: 64, bits: 4, mode: .affine, filter: { _, module in module is Linear })
    eval(llama.parameters())

    let draftObject: [String: Any] = [
      "architectures": ["DFlash2DraftModel"], "model_type": "qwen3", "is_causal": false,
      "attention_bias": false, "hidden_act": "silu", "hidden_size": 512,
      "intermediate_size": 512, "num_attention_heads": 8, "num_key_value_heads": 2,
      "head_dim": 64, "num_hidden_layers": 1, "num_target_layers": 4,
      "layer_types": ["full_attention"], "rms_norm_eps": 1e-5,
      "sliding_window": NSNull(), "use_sliding_window": false,
      "tie_word_embeddings": false, "vocab_size": 512,
      "rope_parameters": ["rope_theta": 120_000_000.0, "rope_type": "default"],
      "dflash_config": [
        "block_size": 8, "conv_group_size": 16, "conv_kernel_size": 2,
        "mask_token_id": 0, "output_multiplier": 1.0, "selector_rank": 32,
        "selector_top_k": 8, "target_layer_ids": [0, 2], "tap_shift": 0,
      ],
    ]
    let configuration = try NativeDFlashDraftConfiguration.parse(
      try JSONSerialization.data(withJSONObject: draftObject),
      target: .init(hiddenSize: 512, layers: 4, vocabularySize: 512))

    let prompt = NativeDFlashStartupBenchmark.probeTokens(vocabularySize: 512, tokenizer: nil)
    let expected = try Self.plainGreedy(llama, prompt: prompt, count: NativeDFlashStartupBenchmark.generatedTokens)

    final class FastExactDrafter: NativeDFlashDrafter {
      let blockSize = 8
      private(set) var contextLength = 0
      private let expected: [Int]
      private let promptCount: Int
      init(expected: [Int], promptCount: Int) { self.expected = expected; self.promptCount = promptCount }
      func commit(_ features: MLXArray) throws { contextLength += features.dim(0) }
      func propose(anchor: Int, target: NativeDFlashTarget, positions: Int) throws -> NativeDFlashProposalScores {
        let candidates = (0 ..< positions).map { pos -> [Int] in
          let idx = contextLength - promptCount + 1 + pos
          let right = (0 ..< expected.count).contains(idx) ? expected[idx] : 1
          return [right, (right + 1) % 512]
        }
        let unary = Array(repeating: [Float(4.0), Float(0.0)], count: positions)
        let edges: [[[Float]]] = (0 ..< positions).map { $0 == 0 ? [[0, 0]] : [[0, 0], [0, 0]] }
        return NativeDFlashProposalScores(candidates: candidates, unary: unary, edges: edges)
      }
      func propose(anchor: Int, target: NativeDFlashTarget) throws -> NativeDFlashProposalScores {
        try propose(anchor: anchor, target: target, positions: blockSize - 1)
      }
    }

    let gate = NativeDFlashStartupBenchmark.measure(
      model: llama, configuration: configuration, proposals: 7)
    {
      FastExactDrafter(expected: expected, promptCount: prompt.count)
    }
    #expect(gate.generatedTokens == NativeDFlashStartupBenchmark.generatedTokens)
    #expect(gate.isEnabled, "an accepted 7-proposal drafter on row-exact 4-bit Llama must pass the startup gate: \(gate.reason)")
  }

  @Test func rowExactAttentionCacheZeroCopyBackingMatchesSlicedMultiQuerySDPA() {
    let scale: Float = 1 / Float(128).squareRoot()
    for rows in [2, 5, 8] {
      let key = MLXRandom.key(UInt64(2156 + rows))
      let parts = MLXRandom.split(key: key, into: 5)
      let queries = MLXRandom.normal([1, 56, rows, 128], key: parts[0]).asType(.bfloat16)
      let stepKeys = MLXRandom.normal([1, 8, rows, 128], key: parts[1]).asType(.bfloat16)
      let stepValues = MLXRandom.normal([1, 8, rows, 128], key: parts[2]).asType(.bfloat16)
      let prefixKeys = MLXRandom.normal([1, 8, 43, 128], key: parts[3]).asType(.bfloat16)
      let prefixValues = MLXRandom.normal([1, 8, 43, 128], key: parts[4]).asType(.bfloat16)

      let slicedCache = KVCacheSimple()
      _ = slicedCache.update(keys: prefixKeys, values: prefixValues)
      let (slicedK, slicedV) = slicedCache.update(keys: stepKeys, values: stepValues)
      #expect(slicedCache.innerState()[0].dim(2) == 256, "backing buffer retains spare step capacity")

      let viewCache = KVCacheSimple()
      _ = viewCache.update(keys: prefixKeys, values: prefixValues)
      let view = NativeRowExactAttentionCache(viewCache)
      let zeroCopyOut = view.updateAndAttend(queries: queries, keys: stepKeys, values: stepValues, scale: scale, mask: .causal)

      if let slicedOut = NativeRowExactMultiQuerySDPA.attendCausal(
        queries: queries, keys: slicedK, values: slicedV, prefixLength: 43, scale: scale)
      {
        eval(zeroCopyOut, slicedOut)
        #expect(MLX.all(zeroCopyOut .== slicedOut).item(Bool.self),
          "zero-copy innerState() backing buffer must equal sliced K/V bit for bit at \(rows) rows")
      }
    }
  }
}
