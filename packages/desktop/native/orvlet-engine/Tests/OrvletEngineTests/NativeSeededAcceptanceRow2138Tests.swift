// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import MLXLLM
import MLXLMCommon
import Testing
@testable import OrvletEngine

/// Row 2138 (specs/dflash2-speculation.md, "Seeded exact acceptance"; and
/// specs/orvlet-engine-dynamic-draft-trees.md, "Sampled tree acceptance"): with temperature 0.6
/// and a fixed seed, block- and tree-drafter replies are byte-identical to plain sampled decoding
/// because acceptance compares against the target's own sample drawn from a (seed, position)-keyed
/// random number. Every test here is deterministic and loads no real weights.
struct NativeSeededAcceptanceRow2138Tests {
  static let seed: UInt64 = 2138

  // MARK: The keyed stream equals the library sampler plain decoding uses

  @Test func keyedDrawsEqualTheLibrarySamplerStream() {
    let settings: [GenerateParameters] = [
      // CategoricalSampler branch of GenerateParameters.sampler().
      GenerateParameters(temperature: 0.6, seed: Self.seed),
      // TopPSampler branch: top-p → min-p → top-k filter order.
      GenerateParameters(temperature: 0.6, topP: 0.9, topK: 5, minP: 0.05, seed: Self.seed),
    ]
    for (index, parameters) in settings.enumerated() {
      let library = parameters.sampler()
      let keyed = NativeSeededAcceptance(parameters: parameters)
      var plainTokens: [Int] = [], keyedTokens: [Int] = []
      for step in 0 ..< 24 {
        // One deterministic logit row per step, as a plain decode would hand its sampler.
        let logits = MLXRandom.normal([1, 16], key: MLXRandom.key(UInt64(900 + step) &+ UInt64(index) &* 97))
        plainTokens.append(library.sample(logits: logits).item(Int.self))
        keyedTokens.append(keyed.sampleNext(logits))
      }
      #expect(keyedTokens == plainTokens, "keyed draw \(index) must equal the library sampler's")
      // Two fresh instances replay the same stream: the draw is a pure function of (seed, position).
      let replay = NativeSeededAcceptance(parameters: parameters)
      for step in 0 ..< 24 {
        let logits = MLXRandom.normal([1, 16], key: MLXRandom.key(UInt64(900 + step) &+ UInt64(index) &* 97))
        #expect(replay.sampleNext(logits) == plainTokens[step])
      }
    }
  }

  @Test func resampleReusesTheKeyedDrawWithoutConsumingAnother() {
    let parameters = GenerateParameters(temperature: 0.6, seed: Self.seed)
    let keyed = NativeSeededAcceptance(parameters: parameters)
    let stream = NativeSeededAcceptance(parameters: parameters)
    let row0 = MLXRandom.normal([1, 16], key: MLXRandom.key(41))
    let row1 = MLXRandom.normal([1, 16], key: MLXRandom.key(42))
    let first = keyed.sampleNext(row0)
    #expect(keyed.resample(0, from: row0) == first, "same key, same logits: same token")
    // Re-deriving the position from different (exact) logits uses the same key, so it stays a
    // pure function of the logits — no RNG state moves.
    let row0Exact = row0 + MLXArray([Float](repeating: 0.25, count: 16)).reshaped(1, 16)
    #expect(keyed.resample(0, from: row0Exact) == keyed.resample(0, from: row0Exact))
    _ = stream.sampleNext(row0)
    let nextStream = stream.sampleNext(row1)
    #expect(keyed.sampleNext(row1) == nextStream, "resample must not shift the emission stream")
  }

  // MARK: The walk calls the target exactly once per visited row

  @Test func treeAcceptWalksEachRowOnceInPathOrder() {
    var tree = NativeDraftTree()
    let root = tree.add(token: 5, parent: nil, logProbability: 0)!
    let a = tree.add(token: 6, parent: root, logProbability: 0)!
    let b = tree.add(token: 7, parent: a, logProbability: 0)!
    _ = tree.add(token: 8, parent: root, logProbability: 0)
    // Slots after depth-then-score ordering: mask slot 0 is the round root (not a node); nodes
    // occupy mask slots 1...: 1 = token 5, 2 = token 6, 3 = token 8, 4 = token 7.
    let layout = tree.layout(count: tree.nodes.count)
    #expect(layout.tokens == [5, 6, 8, 7])
    var calls: [Int] = []
    // The walk: root's row predicts 5 → slot 1; slot 1's row predicts 6 → slot 2; slot 2's row
    // predicts 7 → slot 4; slot 4's row predicts 9 (no child) → stop. Exactly one call per visited
    // row, in path order; the last call supplies the bonus.
    let choices = [0: 5, 1: 6, 2: 7, 4: 9]
    let result = layout.accept { slot -> Int in
      calls.append(slot)
      return choices[slot] ?? 0
    }
    #expect(calls == [0, 1, 2, 4], "one call per visited row, in path order")
    #expect(result.slots == [1, 2, 4])
    #expect(Int(result.bonus) == 9, "the last call's choice is the bonus token")
    // The greedy walk and the closure walk are the same function (one choice per mask slot).
    let greedy = layout.accept(greedy: [5, 6, 7, 9, 9])
    let closure = layout.accept { Int([5, 6, 7, 9, 9][$0]) }
    #expect(greedy.slots == closure.slots && greedy.bonus == closure.bonus)
  }

  // MARK: Byte identity, DFlash2 (block drafter)

  /// A target whose next-token law depends only on the last token (fixture-local, exact rows).
  private struct MarkovChain {
    static let transitions: [[Float]] = [
      [0.55, 0.25, 0.15, 0.05], [0.10, 0.60, 0.20, 0.10], [0.20, 0.15, 0.50, 0.15],
      [0.15, 0.25, 0.25, 0.35],
    ]
    static var logits: [[Float]] { transitions.map { $0.map { log($0) } } }
  }

  private final class MarkovTarget: NativeDFlashTarget {
    let logits = MarkovChain.logits
    var tokens: [Int] = []
    private var lastCount = 0
    var offset: Int { tokens.count }
    func forward(_ input: [Int]) throws -> (logits: MLXArray, features: MLXArray?) {
      tokens += input
      lastCount = input.count
      return (MLXArray(input.flatMap { logits[$0] }, [input.count, 4]), MLXArray.zeros([input.count, 1]))
    }
    // The protocol contract: keep the first `kept` rows of the LAST forward and drop the rest.
    func rollback(keeping kept: Int) throws {
      tokens.removeLast(lastCount - kept)
      lastCount = 0
    }
    func embed(_ tokens: MLXArray) -> MLXArray { tokens }
    func head(_ hidden: MLXArray) -> MLXArray { hidden }
  }

  /// A draft that ignores the target: two candidates per position, wrong often enough that the
  /// seeded acceptance must reject and correct.
  private final class PoorDrafter: NativeDFlashDrafter {
    let blockSize = 4
    private(set) var contextLength = 0
    func commit(_ features: MLXArray) throws { contextLength += features.dim(0) }
    func propose(anchor: Int, target _: NativeDFlashTarget) throws -> NativeDFlashProposalScores {
      let candidates = (0 ..< 3).map { [($0 + anchor + 1) % 4, ($0 + anchor + 3) % 4] }
      return NativeDFlashProposalScores(candidates: candidates,
        unary: [[1.0, 0.2], [0.1, 0.9], [0.5, 0.4]],
        edges: [[[0.0, 0.5]], [[0.3, -0.2], [0.0, 0.8]], [[-0.4, 0.1], [0.6, 0.0]]])
    }
  }

  private func plainMarkov(_ parameters: GenerateParameters, count: Int) -> [Int] {
    let sampler = parameters.sampler()
    var last = 0, tokens: [Int] = []
    for _ in 0 ..< count {
      last = sampler.sample(logits: MLXArray(MarkovChain.logits[last]).reshaped(1, 4)).item(Int.self)
      tokens.append(last)
    }
    return tokens
  }

  @Test func seededDFlashRepliesAreByteIdenticalToPlainSampledDecoding() throws {
    let settings: [GenerateParameters] = [
      GenerateParameters(maxTokens: 40, temperature: 0.6, seed: Self.seed),
      GenerateParameters(maxTokens: 40, temperature: 0.6, topP: 0.85, seed: Self.seed),
    ]
    for parameters in settings {
      let expected = plainMarkov(parameters, count: 40)
      let probe = parameters.sampler()
      let replay = (0 ..< 4).map { _ in
        probe.sample(logits: MLXArray(MarkovChain.logits[0]).reshaped(1, 4)).item(Int.self)
      }
      print("[row2138] plain replay markov[0] x4: \(replay) (expected[2] = \(expected[2]))")
      let keyedAcceptance = NativeSeededAcceptance(parameters: parameters)
      var iterator = try NativeDFlashIterator(prompt: [0], target: MarkovTarget(), drafter: PoorDrafter(),
        sampling: NativeDFlashSampling(parameters: parameters), seed: parameters.seed, maxTokens: 40,
        seeded: keyedAcceptance)
      var produced: [Int] = []
      while let token = iterator.next() { produced.append(token) }
      print("[row2138] dflash draws=\(keyedAcceptance.draws) emitted=\(produced.count) expected=\(expected.count)")
      #expect(produced == expected, "the block drafter must replay plain decoding token for token")
      #expect(Set(expected).count > 1, "the fixture must actually sample")
      let telemetry = try #require(iterator.speculativeDecodingTelemetry)
      #expect(telemetry.draftTokenCount > 0, "the draft must have proposed something")
    }
  }

  @Test func withoutASeedTheLosslessSampledRuleIsUnchanged() throws {
    // Unseeded (or greedy) requests never construct the keyed acceptance: the existing lossless
    // sampled rule and greedy rule still produce valid target-distributed sequences.
    let greedy = GenerateParameters(maxTokens: 24, temperature: 0, seed: Self.seed)
    let expected = plainMarkov(greedy, count: 24)
    var iterator = try NativeDFlashIterator(prompt: [0], target: MarkovTarget(), drafter: PoorDrafter(),
      sampling: NativeDFlashSampling(parameters: greedy), seed: greedy.seed, maxTokens: 24)
    var produced: [Int] = []
    while let token = iterator.next() { produced.append(token) }
    #expect(produced == expected, "seeded greedy keeps argmax identity")
  }
}

// MARK: Byte identity, draft tree (tiny random Qwen3 target + EAGLE-3 head, no real weights)

/// The row 1688 fixture pair, restated here so this suite stays self-contained.
enum SeededTreeFixture {
  static let vocabulary = 96
  static let draftVocabulary = 48

  static func target(seed: UInt64 = 2138) throws -> Qwen3Model {
    let json = """
      {"hidden_size":64,"num_hidden_layers":8,"intermediate_size":128,"num_attention_heads":2,
       "num_key_value_heads":1,"head_dim":32,"rms_norm_eps":1e-6,"vocab_size":96,"rope_theta":1000000,
       "tie_word_embeddings":false,"max_position_embeddings":4096}
      """
    MLXRandom.seed(seed)
    let model = Qwen3Model(try JSONDecoder().decode(Qwen3Configuration.self, from: Data(json.utf8)))
    eval(model.parameters())
    model.orvletAuxiliaryHiddenLayers = [2, 4, 5]
    return model
  }

  static func head(seed: UInt64 = 3138) throws -> NativeEagle3Drafter {
    MLXRandom.seed(seed)
    let head = NativeEagle3Drafter(NativeEagle3Configuration(hiddenSize: 64, intermediateSize: 128,
      attentionHeads: 2, kvHeads: 1, headDimension: 32, rmsNormEps: 1e-6, ropeTheta: 1_000_000,
      targetVocabularySize: vocabulary, draftVocabularySize: draftVocabulary, targetHiddenSize: 64,
      normBeforeResidual: true, auxiliaryLayers: [2, 4, 5]))
    eval(head.parameters())
    try head.setDraftToTarget(MLXArray((0 ..< Int32(draftVocabulary)).map { $0 }))
    return head
  }

  static func cheapCosts() -> NativeDraftTreeCostTable {
    NativeDraftTreeCostTable(version: NativeDraftTreeCostTable.currentVersion, chip: "fixture", targetIdentity: "t",
      headIdentity: "h", contexts: [16, 512], verifyWidths: [1, 64], verifyMilliseconds: [[10, 10.5], [10, 10.5]],
      draftWidths: [1, 32], draftMilliseconds: [[0.01, 0.01], [0.01, 0.01]], measuredAt: 0, engineVersion: "test")
  }

  static func plainTokens(_ model: Qwen3Model, prompt: [Int32], parameters: GenerateParameters) throws -> [Int] {
    var iterator = try TokenIterator(input: LMInput(tokens: MLXArray(prompt)), model: model,
      cache: model.newCache(parameters: nil), parameters: parameters)
    var tokens: [Int] = []
    while let token = iterator.next() { tokens.append(token) }
    return tokens
  }
}

extension NativeSeededAcceptanceRow2138Tests {
  @Test func seededTreeRepliesAreByteIdenticalToPlainSampledDecoding() throws {
    let prompt: [Int32] = [3, 7, 11, 5]
    let settings: [GenerateParameters] = [
      GenerateParameters(maxTokens: 48, temperature: 0.6, seed: Self.seed),
      GenerateParameters(maxTokens: 48, temperature: 0.6, topP: 0.9, seed: Self.seed),
    ]
    let model = try SeededTreeFixture.target()
    let head = try SeededTreeFixture.head()
    for parameters in settings {
      let expected = try SeededTreeFixture.plainTokens(model, prompt: prompt, parameters: parameters)
      var tree = try NativeDraftTreeIterator(input: LMInput(tokens: MLXArray(prompt)), model: model, drafter: head,
        cache: try model.newCache(parameters: nil), maxTokens: parameters.maxTokens,
        costs: SeededTreeFixture.cheapCosts(), acceptance: NativeDraftTreeAcceptance(), parameters: parameters)
      var produced: [Int] = []
      while let token = tree.next() { produced.append(token) }
      print("[row2138] tree draws=\(tree.seededDraws) emitted=\(produced.count) rounds=\(tree.rounds.count)")
      #expect(produced == expected, "the tree drafter must replay plain sampled decoding token for token")
      #expect(Set(expected).count > 1, "the fixture must actually sample")
      #expect(tree.rounds.count > 0, "the tree must have run rounds")
    }
  }
}
