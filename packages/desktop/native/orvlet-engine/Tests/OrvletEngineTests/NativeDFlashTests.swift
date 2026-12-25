// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import MLXLLM
import MLXLMCommon
import MLXNN
import MLXVLM
import Testing
@testable import OrvletEngine

/// DFlash 2 speculation (specs/dflash2-speculation.md) with tiny synthetic models; no weights are
/// downloaded.
@Suite(.serialized) struct NativeDFlashTests {
  init() { MetalLibraryAnchor.register }

  @Test func hybridPrefillKeepsOrdinaryTargetForwardBoundaries() throws {
    let target = PrefillRecordingTarget()
    let prompt = Array(repeating: 1, count: 1025)
    let ordinary = try #require(NativePromptSchedule.standard(tokens: prompt.count,
      prefill: .init(stepSize: 512, chunking: .remainder), reservesFinalToken: true))
    var iterator = try NativeDFlashIterator(prompt: prompt, target: target,
      drafter: PoorDrafter(), temperature: 0, seed: 2014, maxTokens: 1, prefillChunk: 512)
    _ = iterator.next()
    #expect(target.forwardSizes == ordinary.chunks,
      "The speculative prompt must use the ordinary target's forward shapes, including its final single row")
    #expect(target.prefillSizes == ordinary.chunks,
      "Every prompt forward must request the features needed by the draft, including a singleton tail")
    #expect(target.offset == prompt.count)
  }

  @Test func pairedTextReuseStaysActiveForTheLanguageLoaderButNotTheVisionContainer() throws {
    // Row 2978: a media-free DFlash 2 turn on a vision-loaded target is routed through the paired text
    // container (the language loader), so prefix reuse stays active; the vision container drops it.
    let reuse = NativePromptReuse()
    let text = try Self.hybridModel()
    #expect(NativeDFlashGeneration.reuse(for: text, reuse: reuse) === reuse,
      "the language loader (paired text container) keeps prefix reuse")
    var textConfig = try #require(try JSONSerialization.jsonObject(with: Data(Self.hybridConfig.utf8)) as? [String: Any])
    textConfig["linear_num_key_heads"] = 16
    textConfig["linear_num_value_heads"] = 16
    textConfig["linear_key_head_dim"] = 128
    textConfig["linear_value_head_dim"] = 128
    let config: [String: Any] = ["model_type": "qwen3_5", "text_config": textConfig,
      "vision_config": ["model_type": "qwen3_vl", "depth": 1, "hidden_size": 32,
        "intermediate_size": 64, "out_hidden_size": 32, "num_heads": 4, "patch_size": 2,
        "spatial_merge_size": 2, "temporal_patch_size": 2, "num_position_embeddings": 16]]
    MLXRandom.seed(2014)
    let vision = MLXVLM.Qwen35(try JSONDecoder().decode(MLXVLM.Qwen35Configuration.self,
      from: JSONSerialization.data(withJSONObject: config)))
    #expect(NativeDFlashGeneration.reuse(for: vision, reuse: reuse) == nil,
      "the vision container drops prefix reuse (its model has no prompt schedule)")
  }

  @Test func identicalEvenTailRetainsActualScheduleBeforePartialLookup() throws {
    let cold = try #require(NativePromptSchedule([513, 512, 1]))
    let fixed = try #require(NativePromptSchedule([512, 512, 1, 1]))
    let later = try #require(NativePromptSchedule([512, 512, 1]))
    let boundary = try #require(NativePromptBoundaryRow(MLXArray.zeros([1, 1, 4]), schedule: cold))
    let retained = try #require(NativeDFlashGeneration.identicalSchedule(
      prefixTokens: 1026, promptTokens: 1026, boundary: boundary))
    #expect(retained == cold)
    #expect(retained != fixed)
    #expect(retained.sharedPrefix(with: later, maximum: 1025) == 0)
    #expect(fixed.sharedPrefix(with: later, maximum: 1025) == 1024)
    #expect(NativeDFlashGeneration.identicalSchedule(
      prefixTokens: 1025, promptTokens: 1026, boundary: boundary) == nil)
  }

  // MARK: Synthetic target and draft

  static let targetConfig = """
    {"hidden_size": 32, "num_hidden_layers": 4, "intermediate_size": 64, "num_attention_heads": 4,
     "rms_norm_eps": 1e-6, "vocab_size": 64, "num_key_value_heads": 2, "rope_theta": 1000000,
     "head_dim": 8, "tie_word_embeddings": false, "max_position_embeddings": 4096}
    """
  static let targetShape = NativeDFlashTargetShape(hiddenSize: 32, layers: 4, vocabularySize: 64)

  static func draftConfig(_ edit: (inout [String: Any]) -> Void = { _ in }) -> Data {
    var object: [String: Any] = [
      "architectures": ["DFlash2DraftModel"], "model_type": "qwen3", "is_causal": false, "attention_bias": false,
      "hidden_act": "silu", "hidden_size": 32, "intermediate_size": 48, "num_attention_heads": 4,
      "num_key_value_heads": 2, "head_dim": 8, "num_hidden_layers": 2, "num_target_layers": 4,
      "layer_types": ["sliding_attention", "sliding_attention"], "rms_norm_eps": 1e-6, "sliding_window": 8,
      "use_sliding_window": true, "tie_word_embeddings": false, "vocab_size": 64,
      "rope_parameters": ["rope_theta": 10000000, "rope_type": "default"],
      "dflash_config": ["block_size": 4, "conv_group_size": 16, "conv_kernel_size": 2, "mask_token_id": 63,
                        "selector_rank": 8, "selector_top_k": 4, "target_layer_ids": [0, 2]],
    ]
    edit(&object)
    return try! JSONSerialization.data(withJSONObject: object)
  }

  /// `fanIn` scales each projection by 1/sqrt(inputs), as trained layers are, and starts each
  /// convolution near identity, so small weight errors stay small instead of compounding through the
  /// multiplicative dynamic convolutions.
  static func randomWeights(_ configuration: NativeDFlashDraftConfiguration, seed: UInt64, fanIn: Bool = false)
    -> [String: MLXArray] {
    MLXRandom.seed(seed)
    var arrays: [String: MLXArray] = [:]
    for (name, shape) in configuration.expectedShapes.sorted(by: { $0.key < $1.key }) {
      let projection = name.hasSuffix(".weight") ? configuration.projections[String(name.dropLast(7))] : nil
      let scale = fanIn ? projection.map { 1 / Float($0.inputs).squareRoot() } ?? 0.3 : 0.3
      arrays[name] = name.hasSuffix("norm.weight") ? MLXArray.ones(shape) : MLXRandom.normal(shape) * scale
      if fanIn, name.hasSuffix("base_kernel") {
        arrays[name] = MLXRandom.normal(shape) * 0.1 + MLXArray([Float(1), 0, 1, 0]).reshaped(2, 2, 1)
      } else if fanIn, name.contains("kernel_projection") {
        arrays[name] = arrays[name]! * 0.1
      }
    }
    return arrays
  }

  static func targetModel() throws -> Qwen3Model {
    MLXRandom.seed(7)
    let model = Qwen3Model(try JSONDecoder().decode(Qwen3Configuration.self, from: Data(targetConfig.utf8)))
    eval(model.parameters())
    return model
  }

  static func plainGreedy(_ model: Qwen3Model, prompt: [Int], count: Int) throws -> [Int] {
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

  // MARK: Greedy identity and rollback

  @Test func greedyOutputMatchesPlainDecodingAndRollsBackCaches() throws {
    let model = try Self.targetModel()
    let prompt = (0 ..< 20).map { ($0 * 7 + 3) % 60 }
    let count = 24
    let expected = try Self.plainGreedy(model, prompt: prompt, count: count)

    let configuration = try NativeDFlashDraftConfiguration.parse(Self.draftConfig(), target: Self.targetShape)
    let weights = try NativeDFlashDraftWeights(arrays: Self.randomWeights(configuration, seed: 11), configuration: configuration)
    let cache = try model.newCache(parameters: nil)
    let target = try NativeDFlashMLXTarget(model: model, cache: cache, layerIDs: configuration.targetLayerIDs)
    let drafter = NativeDFlashDraftRuntime(weights: weights)
    var iterator = try NativeDFlashIterator(prompt: prompt, target: target, drafter: drafter, temperature: 0,
      seed: 1, maxTokens: count, prefillChunk: 7)
    var produced: [Int] = []
    while let token = iterator.next() { produced.append(token) }
    #expect(produced == expected)

    let telemetry = try #require(iterator.speculativeDecodingTelemetry)
    #expect(telemetry.rejectedDraftTokenCount > 0)
    // Between rounds both states hold exactly the verified positions; the last token is pending.
    #expect(iterator.targetOffset == iterator.draftContextLength)
    #expect(iterator.targetOffset == prompt.count + produced.count - 1)
    #expect(drafter.retainedContext == configuration.slidingWindow.map { $0 - 1 })
    // The rolled-back target cache matches a cache that only ever saw the verified tokens.
    let reference = try model.newCache(parameters: nil)
    let verified = prompt + produced.dropLast()
    _ = model(MLXArray(verified.map(Int32.init), [1, verified.count]), cache: reference)
    for (rolled, fresh) in zip(cache, reference) {
      for (a, b) in zip(rolled.state, fresh.state) {
        #expect(a.shape == b.shape)
        // Plain stepwise decoding differs from one batched forward by ~3e-3 here (kernel accumulation
        // order); a stale rejected row or a wrong position differs by whole units.
        #expect(abs(a - b).max().item(Float.self) < 1e-2)
      }
    }
    // The installed capture norms leave ordinary decoding unchanged.
    #expect(try Self.plainGreedy(model, prompt: prompt, count: count) == expected)
  }

  @Test func cancelledRequestStopsWithoutEmitting() async throws {
    let model = try Self.targetModel()
    let configuration = try NativeDFlashDraftConfiguration.parse(Self.draftConfig(), target: Self.targetShape)
    let weights = try NativeDFlashDraftWeights(arrays: Self.randomWeights(configuration, seed: 3), configuration: configuration)
    let box = NativeUncheckedBox(value: (model, weights))
    let task = Task { () -> Int? in
      let (model, weights) = box.value
      let target = try NativeDFlashMLXTarget(model: model, cache: try model.newCache(parameters: nil), layerIDs: [0, 2])
      var iterator = try NativeDFlashIterator(prompt: [1, 2, 3], target: target,
        drafter: NativeDFlashDraftRuntime(weights: weights), temperature: 0, seed: 1, maxTokens: 8)
      withUnsafeCurrentTask { $0?.cancel() }
      return iterator.next()
    }
    #expect(try await task.value == nil)
  }

  // MARK: Lossless sampling

  @Test func sampledAcceptancePreservesTargetDistribution() {
    // One proposal position with a sparse three-candidate q against a six-token target p.
    let p: [Float] = [0.30, 0.05, 0.25, 0.10, 0.20, 0.10]
    let candidates = [4, 1, 2]
    let scores = NativeDFlashProposalScores(candidates: [candidates], unary: [[2.0, 1.2, 0.1]], edges: [[[0.0, 0.3, -0.2]]])
    var random = NativeDFlashRandom(seed: 2026)
    var counts = [Int](repeating: 0, count: p.count)
    let trials = 200_000
    for _ in 0 ..< trials {
      let path = NativeDFlashSelector.walk(scores, temperature: 0.8, uniforms: [random.uniform()])
      let outcome = NativeDFlashAcceptance.sampled(draft: path.tokens, candidates: [candidates],
        proposal: path.probabilities, target: { _ in p }, random: &random)
      counts[outcome.accepted == 1 ? path.tokens[0] : outcome.correction] += 1
    }
    #expect(Self.chiSquare(counts, p) < 20.52)  // df 5, p = 0.001
  }

  @Test func sampledIteratorPreservesTargetJointDistribution() throws {
    // A Markov-chain target and a deliberately poor draft: the joint law of the first three emitted
    // tokens must be the chain's, whatever the draft proposes.
    let transition: [[Float]] = [[0.5, 0.2, 0.2, 0.1], [0.1, 0.6, 0.2, 0.1], [0.25, 0.25, 0.25, 0.25], [0.7, 0.1, 0.1, 0.1]]
    let runs = 3000
    var counts = [Int](repeating: 0, count: 64)
    for run in 0 ..< runs {
      let target = MarkovTarget(transition)
      var iterator = try NativeDFlashIterator(prompt: [2], target: target, drafter: PoorDrafter(), temperature: 1,
        seed: UInt64(run) &* 0x9E37 &+ 17, maxTokens: 3)
      var tokens: [Int] = []
      while let token = iterator.next() { tokens.append(token) }
      try #require(tokens.count == 3)
      counts[tokens[0] * 16 + tokens[1] * 4 + tokens[2]] += 1
      #expect(target.offset == 1 + tokens.count - 1)
    }
    var expected = [Float](repeating: 0, count: 64)
    for a in 0 ..< 4 { for b in 0 ..< 4 { for c in 0 ..< 4 {
      expected[a * 16 + b * 4 + c] = transition[2][a] * transition[a][b] * transition[b][c]
    } } }
    #expect(Self.chiSquare(counts, expected) < 99.6)  // df 63, p = 0.001
  }

  /// The χ² critical value at p = 0.001 (Wilson–Hilferty).
  static func critical(_ df: Int) -> Double {
    let d = Double(Swift.max(df, 1)), z = 3.0902
    return d * pow(1 - 2 / (9 * d) + z * (2 / (9 * d)).squareRoot(), 3)
  }

  /// Two-sample χ² homogeneity statistic for equal sample sizes, with its degrees of freedom.
  static func homogeneity(_ a: [Int], _ b: [Int]) -> (statistic: Double, df: Int) {
    var statistic = 0.0, cells = 0
    for (x, y) in zip(a, b) where x + y > 0 {
      statistic += pow(Double(x - y), 2) / Double(x + y); cells += 1
    }
    return (statistic, cells - 1)
  }

  static let markov: [[Float]] = [[0.5, 0.2, 0.2, 0.1], [0.1, 0.6, 0.2, 0.1], [0.25, 0.25, 0.25, 0.25], [0.7, 0.1, 0.1, 0.1]]

  /// Plain decoding of three tokens after [2] with MLXLMCommon's own sampler and penalty processor.
  static func plainMarkov(_ parameters: GenerateParameters, runs: Int) -> [Int] {
    let sampler = parameters.sampler()
    var counts = [Int](repeating: 0, count: 64)
    for _ in 0 ..< runs {
      var processor = parameters.processor()
      processor?.prompt(MLXArray([Int32(2)]))
      var last = 2, code = 0
      for _ in 0 ..< 3 {
        var logits = MLXArray(markov[last].map { log($0) }).reshaped(1, 4)
        logits = processor?.process(logits: logits) ?? logits
        last = sampler.sample(logits: logits).item(Int.self)
        processor?.didSample(token: MLXArray(Int32(last)))
        code = code * 4 + last
      }
      counts[code] += 1
    }
    return counts
  }

  static func dflashMarkov(_ parameters: GenerateParameters, runs: Int) throws -> [Int] {
    var counts = [Int](repeating: 0, count: 64)
    for run in 0 ..< runs {
      var iterator = try NativeDFlashIterator(prompt: [2], target: MarkovTarget(markov), drafter: PoorDrafter(),
        sampling: NativeDFlashSampling(parameters: parameters), seed: UInt64(run) &* 0x9E37 &+ 101, maxTokens: 3)
      var code = 0, count = 0
      while let token = iterator.next() { code = code * 4 + token; count += 1 }
      try #require(count == 3)
      counts[code] += 1
    }
    return counts
  }

  @Test func processedSamplingMatchesPlainSampling() throws {
    let settings: [(String, GenerateParameters)] = [
      ("top-p", GenerateParameters(temperature: 1, topP: 0.8, seed: 41)),
      ("top-k", GenerateParameters(temperature: 0.9, topK: 2, seed: 42)),
      ("min-p", GenerateParameters(temperature: 1, minP: 0.3, seed: 43)),
      ("repetition", GenerateParameters(temperature: 1, repetitionPenalty: 1.8, seed: 44)),
      ("combined", GenerateParameters(temperature: 1, topP: 0.9, repetitionPenalty: 1.5, presencePenalty: 0.4,
        frequencyPenalty: 0.3, seed: 45)),
    ]
    let runs = 2500
    for (name, parameters) in settings {
      let plain = Self.plainMarkov(parameters, runs: runs)
      let speculative = try Self.dflashMarkov(parameters, runs: runs)
      let (statistic, df) = Self.homogeneity(plain, speculative)
      print("DFlash \(name): chi2 \(statistic) df \(df) critical \(Self.critical(df))")
      #expect(statistic < Self.critical(df), "\(name)")
      // Filtered-out sequences never appear on either path.
      #expect(zip(plain, speculative).allSatisfy { ($0 == 0) == ($1 == 0) || $0 + $1 < 8 }, "\(name) support")
    }
    // Greedy with a penalty is the plain penalized argmax.
    let greedy = GenerateParameters(temperature: 0, repetitionPenalty: 3)
    var processor = greedy.processor()
    processor?.prompt(MLXArray([Int32(2)]))
    var last = 2, expected: [Int] = []
    for _ in 0 ..< 10 {
      let logits = processor!.process(logits: MLXArray(Self.markov[last].map { log($0) }).reshaped(1, 4))
      last = argMax(logits, axis: -1).item(Int.self)
      processor?.didSample(token: MLXArray(Int32(last)))
      expected.append(last)
    }
    var iterator = try NativeDFlashIterator(prompt: [2], target: MarkovTarget(Self.markov), drafter: PoorDrafter(),
      sampling: NativeDFlashSampling(parameters: greedy), seed: 1, maxTokens: 10)
    var produced: [Int] = []
    while let token = iterator.next() { produced.append(token) }
    #expect(produced == expected)
    #expect(Set(expected).count > 1)
  }

  static func chiSquare(_ counts: [Int], _ probabilities: [Float]) -> Double {
    let total = Double(counts.reduce(0, +))
    return zip(counts, probabilities).reduce(0) { sum, pair in
      let expected = total * Double(pair.1)
      return expected > 0 ? sum + pow(Double(pair.0) - expected, 2) / expected : sum
    }
  }

  // MARK: Package refusal

  @Test func refusesUnknownOrMismatchedDraftPackages() throws {
    let refused: [(String, (inout [String: Any]) -> Void)] = [
      ("architectures", { $0["architectures"] = ["DFlashDraftModel"] }),
      ("dflash_config", { $0["dflash_config"] = nil }),
      ("vocab_size", { $0["vocab_size"] = 65 }),
      ("hidden_size", { $0["hidden_size"] = 64 }),
      ("num_target_layers", { $0["num_target_layers"] = 5 }),
      ("conv_kernel_size", { object in
        var dflash = object["dflash_config"] as! [String: Any]; dflash["conv_kernel_size"] = 3; object["dflash_config"] = dflash }),
      ("target_layer_ids", { object in
        var dflash = object["dflash_config"] as! [String: Any]; dflash["target_layer_ids"] = [0, 3]; object["dflash_config"] = dflash }),
      ("sliding_attention", { $0["layer_types"] = ["full_attention", "sliding_attention"] }),
      ("RoPE", { $0["rope_parameters"] = ["rope_theta": 10000000, "rope_type": "yarn"] }),
    ]
    for (reason, edit) in refused {
      #expect {
        _ = try NativeDFlashDraftConfiguration.parse(Self.draftConfig(edit), target: Self.targetShape)
      } throws: { error in
        ((error as? CoreFailure)?.message.contains(reason) ?? false)
          && (error as? CoreFailure)?.code == "unavailable_capability"
      }
    }

    let configuration = try NativeDFlashDraftConfiguration.parse(Self.draftConfig(), target: Self.targetShape)
    var arrays = Self.randomWeights(configuration, seed: 1)
    var unknown = arrays; unknown["layers.0.self_attn.q_proj.scales"] = MLXArray.ones([4])
    var missing = arrays; missing["fc.weight"] = nil
    arrays["norm.weight"] = MLXArray.ones([31])
    for (case_, reason) in [(unknown, "unexpected tensor"), (missing, "missing tensor fc.weight"), (arrays, "has shape")] {
      #expect {
        _ = try NativeDFlashDraftWeights(arrays: case_, configuration: configuration)
      } throws: { ($0 as? CoreFailure)?.message.contains(reason) ?? false }
    }

    // A DFlash 2 package is recognized and never loads as an ordinary autoregressive draft.
    let folder = FileManager.default.temporaryDirectory.appendingPathComponent("dflash-\(UUID().uuidString)")
    try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: folder) }
    try Self.draftConfig().write(to: folder.appendingPathComponent("config.json"))
    #expect(NativeDFlashDraftConfiguration.isPackage(folder))
    try Data(Self.targetConfig.utf8).write(to: folder.appendingPathComponent("config.json"))
    #expect(!NativeDFlashDraftConfiguration.isPackage(folder))

    // A target without a trimmable attention cache is refused.
    let model = try Self.targetModel()
    #expect(throws: CoreFailure.self) {
      _ = try NativeDFlashMLXTarget(model: model, cache: [RotatingKVCache(maxSize: 16)], layerIDs: [0])
    }
    // Recurrent state is accepted only on a reviewed hybrid family, never on an attention-only model.
    #expect(throws: CoreFailure.self) {
      _ = try NativeDFlashMLXTarget(model: model, cache: [KVCacheSimple(), MambaCache(), KVCacheSimple(), KVCacheSimple()],
        layerIDs: [0])
    }
    // A hybrid target must hold only plain attention and Gated-DeltaNet caches.
    let hybrid = try Self.hybridModel()
    #expect(throws: CoreFailure.self) {
      _ = try NativeDFlashMLXTarget(model: hybrid, cache: [MambaCache(), RotatingKVCache(maxSize: 16), MambaCache(), KVCacheSimple()],
        layerIDs: [0])
    }
  }

  // MARK: Quantized drafts and fused kernels

  /// Every projection input (32, 64) divides by the group size 32.
  static func quantizableConfig(_ edit: (inout [String: Any]) -> Void = { _ in }) -> Data {
    draftConfig { object in object["intermediate_size"] = 64; edit(&object) }
  }

  @Test func quantizedDraftMetadataAndTensorsAreValidatedStrictly() throws {
    let accepted = try NativeDFlashDraftConfiguration.parse(Self.quantizableConfig {
      $0["quantization"] = ["group_size": 32, "bits": 4]; $0["quantization_config"] = ["group_size": 32, "bits": 4]
    }, target: Self.targetShape)
    #expect(accepted.quantization == .init(groupSize: 32, bits: 4))
    let refused: [(String, (inout [String: Any]) -> Void)] = [
      ("bits must be 4 or 8", { $0["quantization"] = ["group_size": 32, "bits": 3] }),
      ("mode must be affine", { $0["quantization"] = ["group_size": 32, "bits": 4, "mode": "mxfp4"] }),
      ("unsupported entry", { $0["quantization"] = ["group_size": 32, "bits": 4, "layers.0.mlp.up_proj": ["bits": 8]] }),
      ("does not divide", { $0["quantization"] = ["group_size": 64, "bits": 4] }),
      ("disagree", { $0["quantization"] = ["group_size": 32, "bits": 4]; $0["quantization_config"] = ["group_size": 32, "bits": 8] }),
      ("must be integers", { $0["quantization"] = ["group_size": 32.5, "bits": 4] }),
    ]
    for (reason, edit) in refused {
      #expect {
        _ = try NativeDFlashDraftConfiguration.parse(Self.quantizableConfig(edit), target: Self.targetShape)
      } throws: { ($0 as? CoreFailure)?.message.contains(reason) ?? false }
    }
    let fp = try NativeDFlashDraftConfiguration.parse(Self.quantizableConfig(), target: Self.targetShape)
    let arrays = Self.randomWeights(fp, seed: 4)
    let (packed, configuration) = try NativeDFlashDraftWeights.quantizing(arrays, configuration: fp, bits: 4, groupSize: 32)
    #expect(configuration == accepted)
    _ = try NativeDFlashDraftWeights(arrays: packed, configuration: configuration)
    var floating = packed; floating["fc.weight"] = MLXArray.zeros(packed["fc.weight"]!.shape, dtype: .float32)
    var missing = packed; missing["layers.1.mlp.down_proj.biases"] = nil
    for (case_, reason) in [(arrays, "missing tensor"), (floating, "not stored as uint32"), (missing, "missing tensor layers.1.mlp.down_proj.biases")] {
      #expect {
        _ = try NativeDFlashDraftWeights(arrays: case_, configuration: configuration)
      } throws: { ($0 as? CoreFailure)?.message.contains(reason) ?? false }
    }
  }

  @Test func quantizedAndFusedDraftsAgreeWithTheReference() throws {
    let model = try Self.targetModel()
    let target = try NativeDFlashMLXTarget(model: model, cache: try model.newCache(parameters: nil), layerIDs: [0, 2])
    let fp = try NativeDFlashDraftConfiguration.parse(Self.quantizableConfig(), target: Self.targetShape)
    let arrays = Self.randomWeights(fp, seed: 9, fanIn: true)
    MLXRandom.seed(21)
    let features = MLXRandom.normal([11, fp.featureWidth])
    func drafter(_ weights: NativeDFlashDraftWeights, fused: Bool = true) throws -> NativeDFlashDraftRuntime {
      let runtime = NativeDFlashDraftRuntime(weights: weights, fusedKernels: fused)
      try runtime.commit(features)
      return runtime
    }
    let fpWeights = try NativeDFlashDraftWeights(arrays: arrays, configuration: fp)
    let reference = try drafter(fpWeights, fused: false)
    let fused = try drafter(fpWeights)
    let expected = reference.blockHidden(anchor: 5, target: target)
    func relative(_ a: MLXArray) -> Float {
      (abs(a - expected).max() / abs(expected).max()).item(Float.self)
    }
    // The fused convolution kernel is the reference convolution, up to fp32 rounding.
    #expect(relative(fused.blockHidden(anchor: 5, target: target)) < 1e-4)
    let referenceProposal = try reference.propose(anchor: 5, target: target)
    #expect(try fused.propose(anchor: 5, target: target).candidates == referenceProposal.candidates)
    // Row 2614: scoring only the first positions yields the full pass's first positions: the same
    // candidates, and scores equal up to the head matmul's row-count dependent rounding.
    let full = try fused.propose(anchor: 5, target: target)
    for positions in 1 ..< full.positions {
      let shallow = try fused.propose(anchor: 5, target: target, positions: positions)
      #expect(shallow.positions == positions)
      #expect(shallow.candidates == Array(full.candidates.prefix(positions)))
      // Scores come from head/selector matmuls over `positions` rows instead of the full block,
      // so they differ by row-count-dependent rounding (measured max 1.4e-3 on this machine);
      // candidates above are the exact invariant. The 2e-3 bound keeps that rounding visible
      // without failing on kernel-shape noise.
      for (a, b) in zip(shallow.unary.joined(), full.unary.prefix(positions).joined()) {
        #expect(abs(a - b) <= 2e-3 * Swift.max(1, abs(b)))
      }
      for (a, b) in zip(shallow.edges.joined().joined(), full.edges.prefix(positions).joined().joined()) {
        #expect(abs(a - b) <= 2e-3 * Swift.max(1, abs(b)))
      }
    }

    var timings: [(String, NativeDFlashDraftRuntime)] = [("fp32 generic", reference), ("fp32 fused", fused)]
    for (bits, tolerance) in [(8, Float(0.04)), (4, Float(0.4))] {
      let (packed, configuration) = try NativeDFlashDraftWeights.quantizing(arrays, configuration: fp, bits: bits, groupSize: 32)
      let runtime = try drafter(try NativeDFlashDraftWeights(arrays: packed, configuration: configuration))
      let gap = relative(runtime.blockHidden(anchor: 5, target: target))
      let proposal = try runtime.propose(anchor: 5, target: target)
      let topAgreement = zip(proposal.candidates, referenceProposal.candidates).filter { $0[0] == $1[0] }.count
      print("DFlash \(bits)-bit draft: relative hidden gap \(gap), top-1 agreement \(topAgreement)/\(proposal.positions)")
      #expect(gap < tolerance, "\(bits)-bit")
      if bits == 8 { #expect(topAgreement == proposal.positions) }
      timings.append(("\(bits)-bit fused", runtime))
    }
    // Synthetic shapes are launch-bound: these timings show the path runs, not any real-model speed.
    for (name, runtime) in timings {
      _ = try runtime.propose(anchor: 5, target: target)
      let started = Date()
      for _ in 0 ..< 30 { _ = try runtime.propose(anchor: 5, target: target) }
      print("DFlash propose \(name): \(String(format: "%.3f", Date().timeIntervalSince(started) * 1000 / 30)) ms")
    }
  }

  @Test func fourBitDraftSampledAcceptanceIsLossless() throws {
    let model = try Self.targetModel()
    let prompt = [5, 17, 33, 2]
    let fp = try NativeDFlashDraftConfiguration.parse(Self.quantizableConfig(), target: Self.targetShape)
    let (packed, configuration) = try NativeDFlashDraftWeights.quantizing(Self.randomWeights(fp, seed: 13, fanIn: true),
      configuration: fp, bits: 4, groupSize: 32)
    let weights = try NativeDFlashDraftWeights(arrays: packed, configuration: configuration)
    let parameters = GenerateParameters(temperature: 1, minP: 0.2, seed: 3)

    // The exact law under min-p 0.2 at temperature 1: p renormalized over tokens with p >= 0.2 max p.
    func law(_ tokens: [Int]) throws -> [Float] {
      let logits = model(MLXArray(tokens.map(Int32.init), [1, tokens.count]), cache: try model.newCache(parameters: nil))[0, -1]
        .asType(.float32).asArray(Float.self)
      let maximum = logits.max()!
      let kept = logits.map { $0 - maximum >= log(Float(0.2)) ? exp($0 - maximum) : 0 }
      let sum = kept.reduce(0, +)
      return kept.map { $0 / sum }
    }
    // The first token comes from the prefill; the second is the 4-bit draft's accepted proposal or the
    // target's correction, so its marginal is where acceptance must be exact.
    let first = try law(prompt)
    var second = [Float](repeating: 0, count: 64)
    for (token, p) in first.enumerated() where p > 0 {
      for (next, q) in try law(prompt + [token]).enumerated() { second[next] += p * q }
    }
    var firstCounts = [Int](repeating: 0, count: 64), secondCounts = [Int](repeating: 0, count: 64)
    var accepted = 0
    let runs = 2400
    for run in 0 ..< runs {
      let target = try NativeDFlashMLXTarget(model: model, cache: try model.newCache(parameters: nil), layerIDs: [0, 2])
      var iterator = try NativeDFlashIterator(prompt: prompt, target: target, drafter: NativeDFlashDraftRuntime(weights: weights),
        sampling: NativeDFlashSampling(parameters: parameters), seed: UInt64(run) &+ 7, maxTokens: 3)
      var tokens: [Int] = []
      while let token = iterator.next() { tokens.append(token) }
      // With three tokens the second round drafts one proposal (one token per round is the target's).
      try #require(tokens.count == 3)
      firstCounts[tokens[0]] += 1; secondCounts[tokens[1]] += 1
      accepted += iterator.speculativeDecodingTelemetry?.acceptedDraftTokenCount ?? 0
    }
    for (name, counts, law) in [("first", firstCounts, first), ("second", secondCounts, second)] {
      let cells = law.filter { $0 > 0 }.count, statistic = Self.chiSquare(counts, law)
      print("DFlash 4-bit draft \(name) token: chi2 \(statistic) over \(cells) cells")
      #expect(zip(counts, law).allSatisfy { $1 > 0 || $0 == 0 }, "\(name)")
      #expect(statistic < Self.critical(cells - 1), "\(name)")
    }
    print("DFlash 4-bit draft: accepted \(accepted)/\(runs) proposals")
    #expect(accepted > 0)
  }

  // MARK: Hybrid Gated-DeltaNet target

  /// Layers 0 and 2 are Gated-DeltaNet, 1 and 3 full attention (`full_attention_interval` 2).
  static let hybridConfig = """
    {"model_type": "qwen3_5_text", "hidden_size": 32, "num_hidden_layers": 4, "intermediate_size": 64,
     "num_attention_heads": 4, "num_key_value_heads": 2, "head_dim": 8, "linear_num_value_heads": 2,
     "linear_num_key_heads": 2, "linear_key_head_dim": 32, "linear_value_head_dim": 16,
     "linear_conv_kernel_dim": 4, "rms_norm_eps": 1e-6, "vocab_size": 64, "full_attention_interval": 2,
     "tie_word_embeddings": false, "max_position_embeddings": 4096,
     "rope_parameters": {"rope_theta": 1000000, "partial_rotary_factor": 0.5, "type": "default"}}
    """

  static func hybridModel() throws -> Qwen35TextModel {
    MLXRandom.seed(5)
    let model = Qwen35TextModel(try JSONDecoder().decode(Qwen35TextConfiguration.self, from: Data(hybridConfig.utf8)))
    eval(model.parameters())
    return model
  }

  /// Plain stepwise decoding; returns the tokens and the cache after feeding `prompt + tokens.dropLast()`.
  static func plainHybrid(_ model: Qwen35TextModel, prompt: [Int], count: Int) throws -> (tokens: [Int], cache: [KVCache]) {
    let cache = try model.newCache(parameters: nil)
    var logits = model(MLXArray(prompt.map(Int32.init), [1, prompt.count]), cache: cache)
    var tokens: [Int] = []
    for index in 0 ..< count {
      let token = argMax(logits[0, -1], axis: -1).item(Int.self)
      tokens.append(token)
      if index < count - 1 { logits = model(MLXArray([Int32(token)], [1, 1]), cache: cache) }
    }
    return (tokens, cache)
  }

  static func expectSameState(_ a: [KVCache], _ b: [KVCache], _ note: String) {
    #expect(a.count == b.count)
    for (index, (x, y)) in zip(a, b).enumerated() {
      #expect(x.state.count == y.state.count, "\(note): layer \(index) state count")
      for (p, q) in zip(x.state, y.state) {
        #expect(p.shape == q.shape, "\(note): layer \(index) shape")
        guard p.shape == q.shape else { continue }
        // Relative to each array's scale (recurrent states are ~1e-2, KV rows ~1): batched and
        // stepwise forwards differ by accumulation order, compounding to ~0.5% over this run; a stale
        // rejected row or an unrestored recurrent state differs by the state's own order.
        let scale = Swift.max(abs(q.asType(.float32)).max().item(Float.self), 1e-6)
        let gap = abs(p.asType(.float32) - q.asType(.float32)).max().item(Float.self) / scale
        #expect(gap < 2e-2, "\(note): layer \(index) relative gap \(gap)")
      }
    }
  }

  @Test(arguments: [1, 16, 33]) func visionTargetPreservesPrepareAndRollback(rows: Int) throws {
    var text = try #require(try JSONSerialization.jsonObject(with: Data(Self.hybridConfig.utf8)) as? [String: Any])
    text["linear_num_key_heads"] = 16
    text["linear_num_value_heads"] = 16
    text["linear_key_head_dim"] = 128
    text["linear_value_head_dim"] = 128
    let config: [String: Any] = ["model_type": "qwen3_5", "text_config": text,
      "vision_config": ["model_type": "qwen3_vl", "depth": 1, "hidden_size": 32,
        "intermediate_size": 64, "out_hidden_size": 32, "num_heads": 4, "patch_size": 2,
        "spatial_merge_size": 2, "temporal_patch_size": 2, "num_position_embeddings": 16]]
    MLXRandom.seed(2014)
    let model = MLXVLM.Qwen35(try JSONDecoder().decode(MLXVLM.Qwen35Configuration.self,
      from: JSONSerialization.data(withJSONObject: config)))
    let prompt = (0..<rows).map { 3 + $0 % 20 }
    let parameters = PrefillParameters(stepSize: 16, chunking: .remainder)
    let reference = try model.newCache(parameters: nil)
    let ids = MLXArray(prompt.map(Int32.init), [1, rows])
    let input = LMInput(text: .init(tokens: ids, mask: ones(like: ids).asType(.int8)))
    guard case .logits(var expected) = try model.prepare(input, cache: reference,
      state: nil, prefill: parameters) else { Issue.record("Expected VLM logits"); return }
    let target = try NativeDFlashMLXTarget(model: model, cache: try model.newCache(parameters: nil), layerIDs: [0, 1])
    try target.configurePrefill(input.text, parameters: parameters)
    let schedule = try #require(try NativeDFlashGeneration.targetPromptSchedule(model, tokens: rows, prefill: parameters))
    var offset = 0
    var actual: MLXArray?
    for count in schedule.chunks {
      let output = try target.prefill(Array(prompt[offset..<(offset + count)]))
      #expect(output.features?.dim(0) == count)
      actual = output.logits[-1]
      offset += count
    }
    #expect(abs(try #require(actual) - expected.logits[0, -1]).max().item(Float.self) == 0)
    _ = try target.forward([5, 6, 7])
    try target.rollback(keeping: 1)
    expected = model(.init(tokens: MLXArray([Int32(5)], [1, 1])), cache: reference, state: expected.state)
    let continued = try target.forward([8])
    expected = model(.init(tokens: MLXArray([Int32(8)], [1, 1])), cache: reference, state: expected.state)
    #expect(abs(continued.logits - expected.logits[0]).max().item(Float.self) == 0)
    Self.expectSameState(target.cache, reference, "VLM rollback carries M-RoPE state")
  }

  @Test(arguments: [16, 64]) func draftSetupPreservesPreparedQuantizedGDNSourceViews(rows: Int) throws {
    let config = Self.hybridConfig.replacingOccurrences(of: "\"hidden_size\": 32", with: "\"hidden_size\": 512")
      .replacingOccurrences(of: "\"intermediate_size\": 64", with: "\"intermediate_size\": 1024")
    MLXRandom.seed(5)
    let model = Qwen35TextModel(try JSONDecoder().decode(Qwen35TextConfiguration.self, from: Data(config.utf8)))
    model.update(parameters: model.parameters().mapValues { $0.asType(.bfloat16) })
    quantize(model: model, groupSize: 32, bits: 4, mode: .affine,
      filter: { _, module in module is Linear })
    try model.prepare()
    #expect(model.preparedGDNProjectionSourcePaths.count == 8)
    let sources = Dictionary(model.namedModules().filter {
      $0.0.contains("linear_attn.in_proj_")
    }, uniquingKeysWith: { first, _ in first })
    let prompt = Array(repeating: [3, 9, 4, 7], count: rows / 4).flatMap { $0 }
    let referenceCache = try model.newCache(parameters: nil)
    let reference = model(MLXArray(prompt.map(Int32.init), [1, prompt.count]), cache: referenceCache)
    eval(reference)
    let installed = try MLXRowExactQuantizedMatvec.install(on: model, rows: 8, maximumRows: 32, autotuner: nil)
    #expect(installed != nil, "The regression must exercise installed verifier projections")
    let target = try NativeDFlashMLXTarget(model: model, cache: try model.newCache(parameters: nil), layerIDs: [0, 1])
    let after = Dictionary(model.namedModules(), uniquingKeysWith: { first, _ in first })
    for (path, source) in sources {
      #expect(after[path] === source, "Draft setup must preserve prepared GDN source view \(path)")
    }
    let actual = try target.prefill(prompt)
    #expect(abs(actual.logits - reference[0]).max().item(Float.self) == 0)
  }

  @Test func shortHybridPrefillUsesOrdinaryMath() throws {
    let model = try Self.hybridModel()
    let cache = try model.newCache(parameters: nil)
    let reference = try model.newCache(parameters: nil)
    let target = try NativeDFlashMLXTarget(model: model, cache: cache, layerIDs: [0, 1])
    let tokens = Array(repeating: [3, 9, 4, 7], count: 4).flatMap { $0 }
    let actual = try target.prefill(tokens)
    let expected = model(MLXArray(tokens.map(Int32.init), [1, tokens.count]), cache: reference)
    #expect(abs(actual.logits - expected[0]).max().item(Float.self) == 0)
    for (left, right) in zip(cache, reference) {
      for (a, b) in zip(left.state, right.state) {
        #expect(abs(a - b).max().item(Float.self) == 0)
      }
    }
  }

  @Test func hybridSingletonPrefillCapturesFeaturesWithoutChangingLogits() throws {
    let model = try Self.hybridModel()
    let cache = try model.newCache(parameters: nil)
    let target = try NativeDFlashMLXTarget(model: model, cache: cache, layerIDs: [0, 1])
    let prepared = try target.prefill([9])
    let features = try #require(prepared.features)
    eval(prepared.logits, features)
    #expect(features.dim(0) == 1)
    #expect(target.offset == 1)
    let reference = try model.newCache(parameters: nil)
    let expected = model(MLXArray([Int32(9)], [1, 1]), cache: reference)
    #expect(abs(prepared.logits - expected[0]).max().item(Float.self) == 0)
    Self.expectSameState(cache, reference, "singleton prefill")
    // Warm compiled segments, then reuse their traces: neither call may return a tracer.
    for token in [4, 6, 8] {
      let actual = try target.prefill([token])
      let captured = try #require(actual.features)
      eval(captured)
      #expect(captured.shape == features.shape)
      let plain = model(MLXArray([Int32(token)], [1, 1]), cache: reference)
      #expect(abs(actual.logits - plain[0]).max().item(Float.self) == 0)
      Self.expectSameState(cache, reference, "warm singleton capture")
    }
    #expect(try target.forward([4]).features == nil)
  }

  @Test func hybridTargetGreedyOutputMatchesPlainDecodingAndRestoresRecurrentState() throws {
    let model = try Self.hybridModel()
    let prompt = (0 ..< 13).map { ($0 * 5 + 2) % 60 }
    let count = 22
    let (expected, plainCache) = try Self.plainHybrid(model, prompt: prompt, count: count)
    let verified = prompt + expected.dropLast()

    // Forced rejections: an oracle draft that is right for 0, 1, 2 or all 3 positions in turn,
    // so single-token and multi-token replays and full acceptance all occur.
    do {
      let cache = try model.newCache(parameters: nil)
      let target = try NativeDFlashMLXTarget(model: model, cache: cache, layerIDs: [0, 1])
      let drafter = ScriptedDrafter(sequence: prompt + expected)
      var iterator = try NativeDFlashIterator(prompt: prompt, target: target, drafter: drafter, temperature: 0,
        seed: 1, maxTokens: count, prefillChunk: 5)
      var produced: [Int] = []
      while let token = iterator.next() { produced.append(token) }
      #expect(produced == expected)
      #expect(drafter.wrongAt.contains(0) && drafter.wrongAt.contains(1) && drafter.wrongAt.contains(3))
      let telemetry = try #require(iterator.speculativeDecodingTelemetry)
      #expect(telemetry.rejectedDraftTokenCount > 0 && telemetry.acceptedDraftTokenCount > 0)
      #expect(iterator.targetOffset == verified.count)
      #expect(cache.contains { $0 is MambaCache })
      Self.expectSameState(cache, plainCache, "scripted")
    }

    // The real DFlash 2 draft runtime reads a Gated-DeltaNet and an attention layer's output.
    do {
      let shape = NativeDFlashTargetShape(hiddenSize: 32, layers: 4, vocabularySize: 64)
      let configuration = try NativeDFlashDraftConfiguration.parse(Self.draftConfig { object in
        var dflash = object["dflash_config"] as! [String: Any]; dflash["target_layer_ids"] = [0, 1]; object["dflash_config"] = dflash
      }, target: shape)
      let weights = try NativeDFlashDraftWeights(arrays: Self.randomWeights(configuration, seed: 11), configuration: configuration)
      let cache = try model.newCache(parameters: nil)
      let target = try NativeDFlashMLXTarget(model: model, cache: cache, layerIDs: configuration.targetLayerIDs)
      var iterator = try NativeDFlashIterator(prompt: prompt, target: target, drafter: NativeDFlashDraftRuntime(weights: weights),
        temperature: 0, seed: 1, maxTokens: count, prefillChunk: 7)
      var produced: [Int] = []
      while let token = iterator.next() { produced.append(token) }
      #expect(produced == expected)
      #expect(try #require(iterator.speculativeDecodingTelemetry).rejectedDraftTokenCount > 0)
      Self.expectSameState(cache, plainCache, "draft")
    }

    // Direct rollback: verify a 4-row block, keep k rows, and compare with plain decoding of exactly
    // those rows.
    let block = [9, 40, 3, 17]
    for kept in [1, 2, 3] {
      let cache = try model.newCache(parameters: nil)
      let target = try NativeDFlashMLXTarget(model: model, cache: cache, layerIDs: [0, 1])
      _ = try target.forward(prompt)
      _ = try target.forward(block)
      try target.rollback(keeping: kept)
      #expect(target.offset == prompt.count + kept)
      let reference = try model.newCache(parameters: nil)
      _ = model(MLXArray(prompt.map(Int32.init), [1, prompt.count]), cache: reference)
      for token in block.prefix(kept) { _ = model(MLXArray([Int32(token)], [1, 1]), cache: reference) }
      eval(reference.flatMap { $0.state })
      Self.expectSameState(cache, reference, "kept \(kept)")
    }

    // The installed capture norms leave ordinary decoding unchanged.
    #expect(try Self.plainHybrid(model, prompt: prompt, count: count).tokens == expected)
  }

  /// Row 2978: a kept DFlash prompt resumes on the cold schedule's remaining chunks with the
  /// draft seeded from the retained feature tail, byte-identical to a cold DFlash run.
  @Test(arguments: [26, 1026]) func hybridPromptReuseResumedTurnMatchesColdDFlash(promptCount: Int) throws {
    let model = try Self.hybridModel()
    let shape = NativeDFlashTargetShape(hiddenSize: 32, layers: 4, vocabularySize: 64)
    let configuration = try NativeDFlashDraftConfiguration.parse(Self.draftConfig { object in
      var dflash = object["dflash_config"] as! [String: Any]; dflash["target_layer_ids"] = [0, 1]; object["dflash_config"] = dflash
    }, target: shape)
    let weights = try NativeDFlashDraftWeights(arrays: Self.randomWeights(configuration, seed: 11), configuration: configuration)
    let chunk = promptCount == 1026 ? 512 : 5, count = 14
    let prompt1 = (0 ..< promptCount).map { ($0 * 5 + 2) % 60 }
    let store = NativePromptReuse(), governor = EngineGovernor(observeSystem: false)
    let key = "test/dflash-reuse"

    // One turn through the same take/stage glue NativeDFlashGeneration.run performs.
    func turn(_ prompt: [Int]) throws -> (tokens: [Int], reused: Int) {
      let admission = store.begin(partition: .default)
      let chunks = NativeDFlashIterator.chunkSchedule(tokens: prompt.count, prefillChunk: chunk)
      var retainedSchedule: NativePromptSchedule?
      let drafter = NativeDFlashDraftRuntime(weights: weights)
      var resumed: NativeDFlashResume?
      var inherited: [NativeRecurrentCheckpoints.Checkpoint] = []
      var cache: [KVCache]?
      if let prefix = store.take(admission: admission, key: key, prompt: prompt,
          schedule: NativePromptSchedule(chunks)),
        let kept = prefix.dflash, let window = drafter.reuseWindow {
        let ends = chunks.reduce(into: [Int]()) { $0.append(($0.last ?? 0) + $1) }
        let identical = prefix.tokens == prompt.count && prefix.boundary != nil
        let tailStart = Swift.max(kept.featureStart, prefix.tokens - (window - 1))
        if identical || ends.contains(prefix.tokens) {
          resumed = NativeDFlashResume(prefixTokens: prefix.tokens,
            tailFeatures: kept.features[(tailStart - kept.featureStart) ..< (prefix.tokens - kept.featureStart)],
            tailStart: tailStart,
            boundaryRow: prefix.boundary.map { $0.logits.reshaped(1, $0.logits.dim(2)) })
          retainedSchedule = NativeDFlashGeneration.identicalSchedule(prefixTokens: prefix.tokens,
            promptTokens: prompt.count, boundary: prefix.boundary)
          inherited = prefix.recurrent
          cache = prefix.cache
        }
      }
      let target = try NativeDFlashMLXTarget(model: model,
        cache: cache ?? (try model.newCache(parameters: nil)), layerIDs: configuration.targetLayerIDs)
      #expect(target.isHybridTarget)
      let stage = NativeDFlashPromptStage()
      var iterator = try NativeDFlashIterator(prompt: prompt, target: target, drafter: drafter,
        sampling: NativeDFlashSampling(temperature: 0), seed: 1, maxTokens: count,
        prefillChunk: chunk,
        promptSchedule: retainedSchedule ?? NativePromptSchedule.standard(tokens: prompt.count,
          prefill: .init(stepSize: chunk, chunking: .remainder), reservesFinalToken: true,
          evenTail: promptCount == 1026 && resumed == nil),
        resumed: resumed, stage: stage)
      var produced: [Int] = []
      while let token = iterator.next() { produced.append(token) }
      let layers = try #require(stage.layers)
      let end = try #require(stage.end)
      let features = try #require(stage.features)
      let row = try #require(stage.boundaryRow)
      let checkpoints = NativeRecurrentCheckpoints(layers: layers,
        chunks: Array((inherited + stage.chunks).suffix(NativeRecurrentCheckpoints.retainedChunkCheckpoints)), end: end)
      #expect(checkpoints.rewindToEnd(target.cache))
      let boundary = try #require(NativePromptBoundaryRow(row.reshaped(1, 1, row.dim(1)),
        schedule: NativePromptSchedule(stage.schedule)))
      #expect(store.stage(admission: admission, key: key, prompt: prompt, cache: target.cache,
        boundary: boundary, recurrent: checkpoints,
        dflash: .init(features: features, featureStart: stage.featureStart)))
      #expect(store.commit { tokens, rowBytes in
        try governor.reserveModelMemory(NativeMemoryEstimate(cacheBytes: UInt64(tokens) * 4096, overheadBytes: rowBytes),
          job: UUID().uuidString)
      })
      return (produced, resumed?.prefixTokens ?? 0)
    }

    let turn1 = try turn(prompt1)
    #expect(turn1.reused == 0)
    if promptCount == 1026 {
      let identical = try turn(prompt1)
      #expect(identical.reused == 1026)
      #expect(identical.tokens == turn1.tokens)
      let partial = try turn(Array(prompt1.prefix(1025)))
      #expect(partial.reused == 0, "An identical hit must not relabel cold [513,512,1] as [512,512,1,1]")
      return
    }
    let prompt2 = prompt1 + turn1.tokens + [7, 11, 3]
    let turn2 = try turn(prompt2)
    #expect(turn2.reused > 0, "the appended turn resumes at a kept checkpoint")

    let coldTarget = try NativeDFlashMLXTarget(model: model, cache: try model.newCache(parameters: nil),
      layerIDs: configuration.targetLayerIDs)
    var cold = try NativeDFlashIterator(prompt: prompt2, target: coldTarget,
      drafter: NativeDFlashDraftRuntime(weights: weights), temperature: 0, seed: 1,
      maxTokens: count, prefillChunk: chunk)
    var coldTokens: [Int] = []
    while let token = cold.next() { coldTokens.append(token) }
    #expect(turn2.tokens == coldTokens, "resumed reply equals the cold DFlash reply")

    let turn3 = try turn(prompt2)
    #expect(turn3.reused == prompt2.count, "the identical prompt replays its kept boundary row")
    #expect(turn3.tokens == coldTokens)
  }
}

/// A draft that knows the target's greedy sequence and is wrong at a scripted position each round
/// (0, 1, 2, then none), cycling.
private final class ScriptedDrafter: NativeDFlashDrafter {
  let blockSize = 4
  private(set) var contextLength = 0
  private let sequence: [Int]
  private var round = 0
  private(set) var wrongAt: Set<Int> = []
  init(sequence: [Int]) { self.sequence = sequence }
  func commit(_ features: MLXArray) throws { contextLength += features.dim(0) }
  func propose(anchor: Int, target: NativeDFlashTarget) throws -> NativeDFlashProposalScores {
    let wrong = round % 4
    round += 1
    wrongAt.insert(wrong)
    let candidates = (0 ..< 3).map { position -> [Int] in
      let index = contextLength + 1 + position
      let right = index < sequence.count ? sequence[index] : 0
      let other = (right + 1) % 63
      return position == wrong ? [other, right] : [right, other]
    }
    return NativeDFlashProposalScores(candidates: candidates, unary: Array(repeating: [1, 0], count: 3),
      edges: [[[0, 0]], [[0, 0], [0, 0]], [[0, 0], [0, 0]]])
  }
}

/// A target whose next-token law depends only on the last token.
private final class PrefillRecordingTarget: NativeDFlashTarget {
  let base = MarkovTarget(Array(repeating: [0.7, 0.1, 0.1, 0.1], count: 4))
  var forwardSizes: [Int] = [], prefillSizes: [Int] = []
  var offset: Int { base.offset }
  var isHybridTarget: Bool { true }
  func forward(_ tokens: [Int]) throws -> (logits: MLXArray, features: MLXArray?) {
    forwardSizes.append(tokens.count)
    return try base.forward(tokens)
  }
  func prefill(_ tokens: [Int]) throws -> (logits: MLXArray, features: MLXArray?) {
    prefillSizes.append(tokens.count)
    return try forward(tokens)
  }
  func rollback(keeping kept: Int) throws { try base.rollback(keeping: kept) }
  func embed(_ tokens: MLXArray) -> MLXArray { base.embed(tokens) }
  func head(_ hidden: MLXArray) -> MLXArray { base.head(hidden) }
}

private final class MarkovTarget: NativeDFlashTarget {
  let logits: [[Float]]
  var tokens: [Int] = []
  init(_ transition: [[Float]]) { logits = transition.map { $0.map { log($0) } } }
  var lastCount = 0
  var offset: Int { tokens.count }
  func forward(_ input: [Int]) throws -> (logits: MLXArray, features: MLXArray?) {
    tokens += input
    lastCount = input.count
    return (MLXArray(input.flatMap { logits[$0] }, [input.count, 4]), MLXArray.zeros([input.count, 1]))
  }
  func rollback(keeping kept: Int) throws { tokens.removeLast(lastCount - kept); lastCount = 0 }
  func embed(_ tokens: MLXArray) -> MLXArray { tokens }
  func head(_ hidden: MLXArray) -> MLXArray { hidden }
}

/// A draft that ignores the target: two fixed candidates per position with arbitrary scores.
private final class PoorDrafter: NativeDFlashDrafter {
  let blockSize = 4
  private(set) var contextLength = 0
  func commit(_ features: MLXArray) throws { contextLength += features.dim(0) }
  func propose(anchor: Int, target: NativeDFlashTarget) throws -> NativeDFlashProposalScores {
    let candidates = (0 ..< 3).map { [($0 + anchor + 1) % 4, ($0 + anchor + 3) % 4] }
    return NativeDFlashProposalScores(candidates: candidates, unary: [[1.0, 0.2], [0.1, 0.9], [0.5, 0.4]],
      edges: [[[0.0, 0.5]], [[0.3, -0.2], [0.0, 0.8]], [[-0.4, 0.1], [0.6, 0.0]]])
  }
}
